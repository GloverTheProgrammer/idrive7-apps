'use strict';
/**
 * HUD - Aref's head-up display in one app (in place of four: woodr's HUD, Warm-Up HUD, Dev HUD and Launch, whose
 * ideas these are; this is its own code). On cluster-render's 'hud' target, one image layer inside the part of the
 * HUD that is clear of BMW's content:
 *   - engine running and the oil below "warm": "Warming up", the oil temperature, and a rev bar whose limit marker
 *     climbs from the cold redline to the warm one as the oil warms; then "Warmed up" for 4 s, once a drive
 *   - stopped (or always, or only in Park: a setting): the Store's install in progress, the network, the battery
 * Settings come back after a reinstall (kit: settings.restore.json from the homelab). Read-only: no requests to any
 * control unit, the Store's socket read only.
 */
const mgu = require('./kit/mgu');
const Car = require('./kit/car');
const CR = require('./kit/cluster_render');
const D = require('./draw');
const { Store } = require('./store');

const SLOT = { x: 220, y: 185 };        // the HUD's clear part (800 x 480 target), as measured by woodr on this car
const READY_MS = 4000, TICK_MS = 250, RPM_STEP = 250, STOP_MS = 1500;   // stopped this long: the info shows
const SLIDE_MS = 450, FRAME_MS = 70;    // the warm-up and the info making room for each other

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const guard = (name, fn) => function () { try { return fn.apply(this, arguments); } catch (e) { log.error('error in ' + name + ': ' + (e && e.stack || e)); return undefined; } };
        const car = new Car(ctx, ['rpm', 'temps', 'speed', 'gear'], { demo: false });
        const store = new Store(log); store.start();
        let battery = null;
        ctx.signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusBattery2: (v) => { const c = v && v.conditionBatteryChargingCondition; if (typeof c === 'number' && c >= 0 && c <= 100) battery = c; },
        }, log).catch((e) => log.warn('battery: ' + e.message));

        // the HUD layer
        let cr = null, ref = null, shownKey = null, visible = false, lastDraw = 0;
        const c = CR.loadClient();
        if (c.error) log.warn('hud: ' + c.text);
        else {
            cr = new c.ClusterRender('aref_hud', c.sock);
            cr.on('ready', () => { log.info('hud: connected'); shownKey = null; });
            cr.on('refused', (op, r, why) => log.warn('hud: refused ' + op + ': ' + why));
            ref = cr.image({ target: 'hud', klass: 'overlay', z: 3, x: SLOT.x, y: SLOT.y, w: D.W, h: D.H, iw: D.W, ih: D.H, sampling: 'bilinear', fps: 15, visible: false });
            cr.connect();
        }

        // this drive's warm-up: 'cold' while warming, 'ready' (until READY_MS), 'done'
        let phase = null, readyAt = 0, previewUntil = 0, stillSince = 0;
        const num = (k, d) => Number(settings.get(k)) || d;
        const temp = (cDeg) => (settings.get('units') === 'C' ? Math.round(cDeg) + ' C' : Math.round(cDeg * 9 / 5 + 32) + ' F');

        function view(now) {
            const d = car.data(), rpm = d.rpm || 0, oil = d.oil;
            const running = rpm > 300;
            if (!running && phase === 'done' && (d.speed || 0) < 1) phase = null;            // a new start warms up again
            const warmAt = num('warm_oil', 80);
            if (settings.get('warmup') !== false && running && typeof oil === 'number') {
                if (oil < warmAt && phase !== 'done') phase = 'cold';
                else if (oil >= warmAt && phase === 'cold') { phase = 'ready'; readyAt = now; log.info('hud: warmed up (oil ' + Math.round(oil) + ' C)'); }
            }
            if (phase === 'ready' && now - readyAt > READY_MS) phase = 'done';
            let top = null;
            if (phase === 'cold') {
                const cold = num('cold_redline', 4500), red = num('redline', 7000);
                const f = Math.max(0, Math.min(1, (oil - 40) / Math.max(1, warmAt - 40)));
                const limit = Math.round((cold + (red - cold) * f) / 100) * 100;
                const r = Math.round(rpm / RPM_STEP) * RPM_STEP;
                top = { kind: 'warm', rpm: r, limit: limit, redline: red, oilText: 'Oil ' + temp(oil), key: 'w' + r + '|' + limit + '|' + Math.round(oil) };
            } else if (phase === 'ready') top = { kind: 'ready', key: 'ready' };
            // Settings > Show the Store, network and battery: when stopped (speed ~0 for STOP_MS: red lights too), only
            // in Park, always, or never. It shows together with the warm-up: the two make room for each other.
            const when = settings.get('info_when') || 'stopped', still = (d.speed || 0) < 1.5;
            if (!still) stillSince = 0; else if (!stillSince) stillSince = now;
            const show = when === 'always' || (when === 'stopped' && still && now - stillSince > STOP_MS) || (when === 'park' && d.stage === 'P' && still);
            let rows = null;
            if (show || now < previewUntil) {
                rows = []; const job = store.job(), n = store.net();
                if (job) rows.push({ label: 'Store', text: job.f !== null ? Math.round(job.f * 100) + '%' : job.phase, f: job.f, tone: 'ok' });
                rows.push(n ? { label: n.kind === 'wifi' ? 'Wi-Fi' : 'Network', text: n.online ? (n.name || 'online') : 'offline', f: null, tone: n.online ? 'ok' : 'off' }
                    : { label: 'Network', text: 'unknown', f: null, tone: 'off' });
                if (battery !== null) rows.push({ label: 'Battery', text: battery + '%', f: battery / 100, tone: battery < 30 ? 'warn' : 'ok' });
            }
            if (!top && !rows) return null;
            return { top: top, rows: rows, key: (top ? top.key : '-') + '|' + (rows ? JSON.stringify(rows) : '-') };
        }

        // the two parts making room for each other: mix eases to 1 while both show, back to 0 when one goes (SLIDE_MS)
        let mix = 0, mixAt = 0, lastTop = null, lastRows = null;
        function step(now, v) {
            const want = v.top && v.rows ? 1 : 0, dt = mixAt ? now - mixAt : 0;
            mixAt = now;
            if (mix !== want) mix = want > mix ? Math.min(want, mix + dt / SLIDE_MS) : Math.max(want, mix - dt / SLIDE_MS);
            // the part leaving stays drawn while the other slides back to full size
            if (v.top) lastTop = v.top; if (v.rows) lastRows = v.rows;
            const top = v.top || (mix > 0 ? lastTop : null), rows = v.rows || (mix > 0 ? lastRows : null);
            return { top: top, rows: rows, mix: mix, moving: mix !== want, key: v.key + '|' + mix.toFixed(2) };
        }

        setInterval(guard('hud', () => {
            if (!cr || !ref) return;
            const now = Date.now(), v0 = view(now);
            if (!v0) { if (visible) { visible = false; cr.set(ref, { visible: false }); shownKey = null; } mix = 0; mixAt = 0; return; }
            const v = step(now, v0);
            // while sliding: every tick (~14 fps); otherwise at most every TICK_MS
            if (v.key !== shownKey && (v.moving || now - lastDraw >= TICK_MS)) {
                lastDraw = now;
                // the renderer takes a Buffer (0.1/0.2 passed the canvas' Uint8Array: "px.copy is not a function", and
                // the layer then showed whatever its memory held: the glitches on Nov 30)
                const d = D.frame(v).d;
                try { cr.pixels(ref, null, Buffer.from(d.buffer, d.byteOffset, d.length)); shownKey = v.key; }
                catch (e) { log.warn('hud: picture not sent: ' + e.message); return; }
            }
            // shown only with a picture of what it should show sent: never an empty or stale layer
            if (!visible && shownKey === v.key) { visible = true; cr.set(ref, { visible: true }); }
        }), FRAME_MS);

        ui.onClick('BTN_PREVIEW', guard('preview', () => { previewUntil = Date.now() + 10000; }));

        // the app's own screen: what the HUD would show now
        ctx.loop('MAIN', 2, guard('main', async () => {
            const cv = ctx.canvas(1600, 520), d = car.data(), n = store.net(), job = store.job();
            cv.fillRect(0, 0, 1600, 520, '#05070a');
            const T = { font: 'bold', literal: true }, L = { font: 'label', literal: true };
            cv.text('HUD', 60, 90, 44, '#ffffff', T);
            const lines = [
                'Engine ' + (d.rpm > 300 ? 'running, ' + Math.round(d.rpm) + ' rpm' : 'off') + (typeof d.oil === 'number' ? ',  oil ' + temp(d.oil) : ''),
                'Warm-up: ' + (phase || 'waiting') + ',  warm at ' + temp(num('warm_oil', 80)),
                'Selector ' + (d.stage || '?') + ',  ' + Math.round(d.speed || 0) + ' km/h',
                'Store: ' + (job ? job.title + ' ' + job.phase + (job.f !== null ? ' ' + Math.round(job.f * 100) + '%' : '') : 'idle'),
                'Network: ' + (n ? (n.online ? 'online' : 'offline') + (n.name ? ' (' + n.name + ')' : '') : 'unknown'),
                'Battery: ' + (battery !== null ? battery + '%' : 'unknown'),
                'HUD layer: ' + (cr ? (visible ? 'showing' : 'hidden') : 'no cluster renderer'),
            ];
            lines.forEach((t, i) => cv.text(t, 60, 160 + i * 46, 28, i === 6 ? '#9aa4b2' : '#e6e9ef', L));
            await ui.image('MAIN_GFX', cv);
        }));
    },
});
