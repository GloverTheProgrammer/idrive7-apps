'use strict';
/**
 * Start Climate: what remote engine start warms or cools (Aref, Nov 30: set the remote start temperature, how hot
 * both seats get, and the steering wheel).
 *
 * How the car does it: BMW's climate unit (ClimateMaster) keeps "last used" settings (LUM) for temperature, seat
 * heating and steering-wheel heating; a start, remote start included, brings them back. Each of its requests has a
 * saveLUM flag, so this app sends the chosen values as the saved ones, and turns "climate on remote engine start"
 * on (requestParkingFunctionsRES). Because a drive changes the saved values (heating the seat on the way home), the
 * app puts its own back every time the car is parked (Settings > Put these back every time I park).
 *
 * Writes only those four ClimateMaster requests: temperature, seat heating (driver / passenger), steering-wheel
 * heating, remote-start climate on/off. No engine command; nothing while moving. Every request and the car's answer
 * goes to startclimate.log in the data folder (the homelab collects it).
 * Node 8 only. Every callback goes through guard().
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const Car = require('./kit/car');

const W = 1600, H = 520;
const LOG_MAX = 256 * 1024;
const CM = 'de.bmw.infotainment.climate.climatemaster.ClimateMaster';
const C2 = 'de.bmw.infotainment.climate.Climate2';
const ZONE = { DRIVER: 1, PASSENGER: 2 };
const PARK_HOLD_MS = 4000;            // parked (P or stopped) this long before the settings go back

mgu.run({
    async start(ctx) {
        const { ui, log, settings } = ctx;
        const guard = (name, fn) => function () {
            try { return fn.apply(this, arguments); } catch (e) { log.error('error in ' + name + ': ' + (e && e.stack || e)); return undefined; }
        };
        const FILE = path.join(ctx.dataDir, 'startclimate.log');
        const json = (v) => { try { return JSON.stringify(v); } catch (e) { return String(v); } };
        const write = (line) => {
            try {
                try { if (fs.statSync(FILE).size > LOG_MAX) fs.renameSync(FILE, FILE + '.1'); } catch (e) { /* none yet */ }
                fs.appendFileSync(FILE, new Date().toISOString() + ' ' + line + '\n');
            } catch (e) { /* full disk */ }
        };
        const note = (line) => { write(line); try { log.info(line); } catch (e) { /* */ } };
        note('start ' + (() => { try { return require('./kit/app-spec.json').version; } catch (e) { return 'dev'; } })());

        /* ---------- reading ---------- */
        const vals = {};
        let cm = null;
        const put = (k, v) => { const s = json(v); if (vals[k] && vals[k].s === s) return; vals[k] = { v: v, s: s }; write(k + ' = ' + s.slice(0, 600)); };
        const watch = (iface, tag, fields) => {
            const h = {};
            fields.forEach((f) => { h[f] = guard(tag + '.' + f, (v) => put(tag + '.' + f, v)); });
            return ctx.signals.watch(iface, '1', h, log, { pollMs: 15000 }).then((sub) => {
                note('subscribed ' + tag + ': ' + (sub.available ? 'available' : 'not available') + (sub.error ? ' (' + sub.error + ')' : ''));
                return sub;
            }, (e) => { note('subscribe ' + tag + ' failed: ' + e.message); return null; });
        };
        watch(CM, 'cm', ['statusTemperature', 'statusSeatClimateHeating', 'statusSteeringWheelHeating', 'parkingFunctionsRES',
            'statusAvailableParkingFunctionsRES', 'statusAvailableTemperature', 'statusAvailableSeatClimate', 'statusAvailableSteeringWheelHeating'])
            .then((sub) => { if (sub && sub.proxy) cm = sub.proxy; });
        watch(C2, 'c2', ['statusAirConditionParkFunctions', 'statusTemperatureInside']);
        const val = (k) => (vals[k] ? vals[k].v : undefined);
        const car = new Car(ctx, ['speed', 'gear'], { demo: false });

        // the client group the climate unit gives priority to (its availability fields name it), else 0
        const group = () => {
            for (const k of ['cm.statusAvailableTemperature', 'cm.statusAvailableSeatClimate', 'cm.statusAvailableSteeringWheelHeating']) {
                const v = val(k), id = v && v.priorityClientID;
                if (typeof id === 'number' && id > 0 && id < 256) return id;
            }
            return 0;
        };
        const tempF = () => Number(settings.get('temp')) || 72;
        const toC = (f) => Math.round((f - 32) * 5 / 9 * 2) / 2;              // the car's steps: 0.5 C
        const showT = (f) => (settings.get('units') === 'C' ? toC(f) + ' C' : f + ' F');
        const level = (k) => Math.max(0, Math.min(3, Number(settings.get(k)) || 0));

        /* ---------- writing ---------- */
        // the button: stopped; the automatic put-back: in P only (never at a red light)
        const stopped = () => { const d = car.data(); return typeof d.speed === 'number' && d.speed < 1; };
        const parked = () => stopped() && car.data().stage === 'P';
        let busy = false, last = null, toast = null;
        const say = (text, tone) => { toast = { text: text, tone: tone || 'info', until: Date.now() + 6000 }; };
        // the climate unit answers Accepted per zone: IS_ACCEPTED (1) or NO_CHANGES (0, already so) are fine; the
        // NOT_ACCEPTED_* reasons (low priority, manual mode, min / max, defrost, fog) are logged by name
        const OK = { IS_ACCEPTED: 1, NO_CHANGES: 1, 1: 1, 0: 1 };
        const accepted = (r) => {
            const a = r && r.acceptance !== undefined ? r.acceptance : r && r.accepted !== undefined ? r.accepted : r;
            const list = (Array.isArray(a) ? a : [a]).map((x) => (x && x.accepted !== undefined ? x.accepted : x));
            return list.length > 0 && list.every((x) => OK[x] === 1);
        };
        async function send(method, params) {
            try {
                const r = await ctx.signals.call(cm, method, params, 5000);
                const ok = accepted(r);
                note(method + ' ' + json(params) + ' -> ' + json(r) + (ok ? '' : '  (not accepted)'));
                return ok;
            } catch (e) { note(method + ' failed: ' + (e && e.message || e)); return false; }
        }
        async function apply(why) {
            if (busy) return;
            if (!cm) { say('The climate unit isn\'t connected yet.', 'warn'); note('apply (' + why + '): no climate unit'); return; }
            if (!stopped()) { say('Only while stopped.', 'warn'); return; }
            busy = true;
            const g = group(), res = settings.get('res') || 'on', f = tempF();
            note('apply (' + why + '): ' + f + ' F, seats ' + level('seat_driver') + '/' + level('seat_passenger') + ', wheel ' + level('wheel') + ', remote start ' + res + ', group ' + g);
            const results = [];
            results.push(await send('requestTemperature', { clientGroupId: g, temperatureAbsolute: { targetTemperature: toC(f), operationZone: ZONE.DRIVER, saveLUM: true } }));
            results.push(await send('requestTemperature', { clientGroupId: g, temperatureAbsolute: { targetTemperature: toC(f), operationZone: ZONE.PASSENGER, saveLUM: true } }));
            results.push(await send('requestSeatClimateSeatHeating', { clientGroupId: g, seatClimateHeating: { configuredIntensityLevel: level('seat_driver'), operationZone: ZONE.DRIVER, saveLUM: true } }));
            results.push(await send('requestSeatClimateSeatHeating', { clientGroupId: g, seatClimateHeating: { configuredIntensityLevel: level('seat_passenger'), operationZone: ZONE.PASSENGER, saveLUM: true } }));
            results.push(await send('requestSteeringWheelHeating', { clientGroupId: g, steeringWheelHeating: level('wheel') ? 1 : 0, saveLUM: true }));
            if (res !== 'leave') results.push(await send('requestParkingFunctionsRES', { clientGroupId: g, remoteEngineStartEnabled: res === 'on' }));
            const ok = results.filter(Boolean).length;
            last = { at: Date.now(), ok: ok, of: results.length, why: why };
            say(ok === results.length ? 'Saved for the next remote start.' : ok + ' of ' + results.length + ' settings taken. See the log.', ok === results.length ? 'ok' : 'warn');
            busy = false;
        }

        // every park: the settings go back once the car has been parked PARK_HOLD_MS (a drive changed them)
        let parkedSince = 0, appliedThisPark = false;
        setInterval(guard('park', () => {
            if (!parked()) { parkedSince = 0; appliedThisPark = false; return; }
            if (!parkedSince) parkedSince = Date.now();
            if (!appliedThisPark && settings.get('apply_on_park') !== false && cm && Date.now() - parkedSince > PARK_HOLD_MS) {
                appliedThisPark = true;
                apply('parked');
            }
        }), 1000);
        ui.onClick('BTN_SAVE', guard('save', () => { apply('button'); }));

        /* ---------- the screen ---------- */
        const T = { font: 'bold', literal: true }, L = { font: 'label', literal: true };
        ctx.loop('MAIN', 2, guard('main', async () => {
            const cv = ctx.canvas(W, H);
            cv.fillRect(0, 0, W, H, '#05070a');
            cv.text('Remote start climate', 60, 80, 40, '#ffffff', T);
            const tiles = [
                ['Cabin', showT(tempF())],
                ['Driver seat', level('seat_driver') ? 'Heat ' + level('seat_driver') : 'Off'],
                ['Passenger seat', level('seat_passenger') ? 'Heat ' + level('seat_passenger') : 'Off'],
                ['Steering wheel', level('wheel') ? 'On' : 'Off'],
            ];
            tiles.forEach((t, i) => {
                const x = 60 + i * 370, y = 120;
                cv.roundRect(x, y, 350, 150, 22, '#14181f');
                cv.text(t[0], x + 26, y + 48, 24, '#98a2b3', L);
                cv.text(t[1], x + 26, y + 112, 46, '#ffffff', T);
            });
            const now = val('cm.statusTemperature'), seat = val('cm.statusSeatClimateHeating'), wheel = val('cm.statusSteeringWheelHeating');
            const lines = [
                'Car now: ' + (now && typeof now.targetTemperature === 'number' ? now.targetTemperature + ' C set' : 'temperature unknown') +
                    (seat ? ',  seat heat ' + seat.configuredIntensityLevel : '') + (wheel ? ',  wheel ' + (wheel.configuredIntensityLevel ? 'on' : 'off') : ''),
                'Remote start climate: ' + (val('cm.parkingFunctionsRES') === true ? 'on' : val('cm.parkingFunctionsRES') === false ? 'off' : 'unknown'),
                (settings.get('apply_on_park') !== false ? 'Put back every time you park.' : 'Saved only when you press Save.') +
                    (last ? '  Last saved ' + new Date(last.at).toLocaleTimeString() + ': ' + last.ok + ' of ' + last.of + ' taken.' : ''),
                cm ? (stopped() ? 'Stopped: Save works now.' : 'Driving: saves when you shift to P.') : 'Waiting for the climate unit.',
            ];
            lines.forEach((t, i) => cv.text(t, 60, 330 + i * 42, 26, i === 3 ? '#98a2b3' : '#e6e9ef', L));
            if (toast && Date.now() < toast.until) {
                const c = toast.tone === 'ok' ? '#22c55e' : toast.tone === 'warn' ? '#f59e0b' : '#e6e9ef';
                cv.text(toast.text, W - 60, 80, 28, c, Object.assign({ align: 'right' }, L));
            }
            await ui.image('MAIN_GFX', cv);
        }));
    },
});
