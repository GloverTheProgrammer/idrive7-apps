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
const C1 = 'de.bmw.infotainment.climate.Climate';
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
        // the car's climate services (iDrive 7): Climate (automatic seat / steering-wheel heating at a start, per
        // seat) and Climate2 (front temperatures, remote engine start). ClimateMaster (0.1.x) isn't running on this
        // car: "Service unavailable" for every request (Dec 1).
        let c2 = null;
        watch(C1, 'c1', ['statusSeatAutoClimateDR', 'statusSeatAutoClimatePS', 'statusSeatHeatingDR', 'statusSeatHeatingPS']).then((sub) => { if (sub && sub.proxy) cm = sub.proxy; });
        let sw = null;
        watch('de.bmw.body.steeringwheelcomfort.SteeringWheelClimate', 'sw', ['heatingState']).then((sub) => { if (sub && sub.proxy) sw = sub.proxy; });
        watch(C2, 'c2', ['statusAirConditionParkFunctions', 'statusTemperatureInside', 'statusAirConditionDRStatus', 'statusAirConditionPSStatus'])
            .then((sub) => { if (sub && sub.proxy) c2 = sub.proxy; });
        const val = (k) => (vals[k] ? vals[k].v : undefined);
        const car = new Car(ctx, ['speed', 'gear', 'rpm'], { demo: false });
        const tempF = () => Number(settings.get('temp')) || 72;
        const toC = (f) => Math.round((f - 32) * 5 / 9 * 2) / 2;              // the car's steps: 0.5 C
        const showT = (f) => (settings.get('units') === 'C' ? toC(f) + ' C' : f + ' F');
        const level = (k) => Math.max(0, Math.min(3, Number(settings.get(k)) || 0));
        const STAGE = ['STUFE_0', 'STUFE_1', 'STUFE_2', 'STUFE_3'];
        const stageOf = (v) => (typeof v === 'number' ? v : STAGE.indexOf(v));
        const isOn = (v, on) => v === on || v === 1;
        // the car's target temperature byte: half degrees C (44 = 22 C) or whole degrees F, learned from what it reports
        const tempCode = () => {
            const v = val('c2.statusAirConditionDRStatus'), t = v && v.temperatureTargetDRIHKA;
            if (typeof t !== 'number' || t === 0 || t >= 250) return null;
            return t >= 58 ? 'F' : 'C2';
        };

        /* ---------- writing ---------- */
        // the button: stopped; the automatic put-back: in P only (never at a red light)
        const stopped = () => { const d = car.data(); return typeof d.speed === 'number' && d.speed < 1; };
        const parked = () => stopped() && car.data().stage === 'P';
        let busy = false, last = null, toast = null;
        const say = (text, tone) => { toast = { text: text, tone: tone || 'info', until: Date.now() + 6000 }; };
        async function setField(p, field, value) {
            try { await ctx.signals.set(p, field, value, 5000); note('SET ' + field + ' ' + json(value) + ' -> sent'); return true; }
            catch (e) { note('SET ' + field + ' failed: ' + (e && e.message || e)); return false; }
        }
        // a seat's automatic heating as the car keeps it, with only the heater stage, the heater switch and (driver) the
        // steering wheel changed; thresholds and ventilation are sent back as the car reported them
        function seatStruct(side, n, wheelOn) {
            const S = side === 'DR' ? 'DRS' : 'PSS', st = val('c1.statusSeatAutoClimate' + side);
            // all invalid (stage SIGNAL_UNGUELTIG, thresholds 255): this car has no automatic seat heating (Dec 1)
            if (!st || st['statusSeatHeaterStage' + S] === 'SIGNAL_UNGUELTIG' || st['statusSeatHeaterStage' + S] === 15) return null;
            const o = {};
            o['operationSeatHeaterThresholdValue' + S] = st['statusSeatHeaterThresholdValue' + S];
            o['operationSeatVentilationThresholdValue' + S] = st['statusSeatVentilationThresholdValue' + S];
            o['operationSeatVentilationStage' + S] = st['statusSeatVentilationStage' + S];
            o['operationSeatHeaterStage' + S] = STAGE[n] ;
            o['operationSeatVentilationActivation' + S] = st['statusSeatVentilationActivation' + S];
            o['operationSeatHeaterActivation' + S] = n > 0 ? 'SITZHEIZUNGSFUNKTION_AN' : 'SITZHEIZUNGSFUNKTION_AUS';
            if (side === 'DR') {
                o.operationSteeringWheelActivationDRS = wheelOn ? 'LENKRADHEIZUNGSFUNKTION_AN' : 'LENKRADHEIZUNGSFUNKTION_AUS';
                o.operationSteeringWheelHeatingThresholdValueDRS = st.statusSteeringWheelHeatingThresholdValueDRS;
            }
            return o;
        }
        // did the car take it: its own status read back (it reports the new values within a few seconds)
        const took = {
            DR: () => { const s = val('c1.statusSeatAutoClimateDR'); return s && stageOf(s.statusSeatHeaterStageDRS) === level('seat_driver') && isOn(s.statusSeatHeaterActivationDRS, 'SITZHEIZUNGSFUNKTION_AN') === (level('seat_driver') > 0) && isOn(s.statusSteeringWheelActivationDRS, 'LENKRADHEIZUNGSFUNKTION_AN') === (level('wheel') > 0); },
            PS: () => { const s = val('c1.statusSeatAutoClimatePS'); return s && stageOf(s.statusSeatHeaterStagePSS) === level('seat_passenger') && isOn(s.statusSeatHeaterActivationPSS, 'SITZHEIZUNGSFUNKTION_AN') === (level('seat_passenger') > 0); },
            res: () => { const s = val('c2.statusAirConditionParkFunctions'); return s && isOn(s.statusSetupRemoteStart, 'REMOTE_ENGINE_START_EIN') === ((settings.get('res') || 'on') === 'on'); },
            temp: () => { const s = val('c2.statusAirConditionDRStatus'), c = tempCode(); return s && c && s.temperatureTargetDRIHKA === (c === 'F' ? tempF() : Math.round(toC(tempF()) * 2)); },
        };
        async function apply(why) {
            if (busy) return;
            if (!cm || !c2) { say('The climate unit isn\'t connected yet.', 'warn'); note('apply (' + why + '): climate not connected'); return; }
            if (!stopped()) { say('Only while stopped.', 'warn'); return; }
            busy = true;
            const res = settings.get('res') || 'on', f = tempF(), code = tempCode();
            note('apply (' + why + '): ' + f + ' F, seats ' + level('seat_driver') + '/' + level('seat_passenger') + ', wheel ' + level('wheel') + ', remote start ' + res + ', temp code ' + code);
            const tried = [];
            const dr = seatStruct('DR', level('seat_driver'), level('wheel') > 0), ps = seatStruct('PS', level('seat_passenger'));
            if (dr) { await setField(cm, 'seatAutoClimateDR', dr); tried.push('DR'); } else note('automatic seat heating: not on this car (or no status yet); seats and wheel are turned on at the start instead');
            if (ps) { await setField(cm, 'seatAutoClimatePS', ps); tried.push('PS'); }
            if (res !== 'leave') {
                await setField(c2, 'airConditionParkFunctions', { operationParkHeat: 'KEINE_AKTION__S__NICHT_VERFUEGBAR', operationIndependentVentilate: 'KEINE_AKTION__S__NICHT_VERFUEGBAR',
                    operationExtraHeater: 'KEINE_AKTION__S__NICHT_VERFUEGBAR', operationParkAirConditioning: 'KEINE_AKTION__S__NICHT_VERFUEGBAR',
                    operationParkFunctionAutoMode: 'KEINE_AKTION__S__NICHT_VERFUEGBAR', operationRemoteStart: res === 'on' ? 'REMOTE_ENGINE_START_EIN' : 'REMOTE_ENGINE_START_AUS' });
                tried.push('res');
            }
            if (code) {
                const t = code === 'F' ? f : Math.round(toC(f) * 2);
                const K = 'KEINE_AUSWAHL';
                await setField(c2, 'operationAirConditioningFront', { operationOnDR: K, operationOnPS: K, operationAircon: K, operationModeAirConditioningDR: K,
                    operationModeAirConditioningPS: K, operationTemperatureTargetDR: t, operationTemperatureTargetPS: t, operationIntensityDR: K, operationIntensityPS: K,
                    requestAICPIA: 'KEINE_ANFORDERUNG', operationDefrost: K, operationMaximumAirCondition: K, operationManualBlowerLevelDR: K, operationManualBlowerLevelPS: K,
                    operationAirdistributionProgramDR: K, operationAirdistributionProgramPS: K });
                tried.push('temp');
            } else note('temperature: the car hasn\'t reported its target yet, not sent');
            // the car's answer: its status a few seconds later
            await new Promise((ok) => setTimeout(ok, 4000));
            const got = tried.filter((k) => { try { return took[k](); } catch (e) { return false; } });
            note('taken: ' + got.join(', ') + ' of ' + tried.join(', ') + '  now: ' + json({ dr: val('c1.statusSeatAutoClimateDR'), ps: val('c1.statusSeatAutoClimatePS'), park: val('c2.statusAirConditionParkFunctions'), temp: val('c2.statusAirConditionDRStatus') }).slice(0, 900));
            last = { at: Date.now(), ok: got.length, of: tried.length, why: why };
            say(got.length === tried.length ? 'Saved for the next remote start.' : got.length + ' of ' + tried.length + ' taken by the car.', got.length === tried.length ? 'ok' : 'warn');
            busy = false;
        }

        /* ---------- heat at the start: seats and wheel turned on directly when the car starts and it's cold ---------- */
        // (this car has no automatic seat heating; whether apps run during a remote start is logged: 'start seen')
        const KA = 'KEINE_AKTION';
        const insideF = () => { const v = val('c2.statusTemperatureInside'), t = v && v.temperatureInside; return typeof t === 'number' && t < 250 ? t : null; };
        const coldEnough = () => {
            const w = settings.get('heat_when') || 'cold';
            if (w === 'never') return false;
            if (w === 'always') return true;
            const t = insideF(), lim = Number(settings.get('heat_below')) || 60;
            return t !== null && t < lim;             // the car reports the cabin in its units (F here)
        };
        let heatedThisStart = false, wasRunning = false, startSeenAt = 0;
        async function heatNow(why) {
            const dn = level('seat_driver'), pn = level('seat_passenger'), wh = level('wheel') > 0;
            note('heat (' + why + '): inside ' + insideF() + ', seats ' + dn + '/' + pn + ', wheel ' + (wh ? 'on' : 'off'));
            if (cm && (dn || pn)) {
                await setField(cm, 'operationStratificationSeatHeating', {
                    oPStratificationSeatHeaterAICDriver: 255, oPStratificationSeatHeaterAICPassenger: 255, oPStratificationSeatHeaterAICDriverRear: 255, oPStratificationSeatHeaterAICPassengerRear: 255,
                    oPFunctionStageSeatHeaterAICDriver: dn ? STAGE[dn] : KA, oPFunctionStageSeatClimateAICDriver: KA,
                    oPFunctionStageSeatHeaterAICPassenger: pn ? STAGE[pn] : KA, oPFunctionStageSeatClimateAICPassenger: KA,
                    oPFunctionStageSeatHeaterAICDriverRear: KA, oPFunctionStageSeatClimateAICDriverRear: KA,
                    oPFunctionStageSeatHeaterAICPassengerRear: KA, oPFunctionStageSeatClimateAICPassengerRear: KA,
                    oPFunctionStageNeckHeaterAICDriver: KA, oPFunctionStageNeckHeaterAICPassenger: KA,
                    oPFunctionNeckHeaterAICDriver: KA, oPFunctionNeckHeaterAICPassenger: KA, operationSeatHeaterAIC3Tier: KA });
            }
            if (sw && wh) {
                const hs = val('sw.heatingState');
                if (hs && hs.functionalityCoded === false) note('steering wheel heating: not coded on this car');
                else if (!(hs && hs.heating)) {
                    try { const r = await ctx.signals.call(sw, 'requestHeating', { requestor: [0, 0, 0, 0, 0], heating: true }, 5000); note('requestHeating -> ' + json(r)); }
                    catch (e) { note('requestHeating failed: ' + (e && e.message || e)); }
                }
            }
            await new Promise((ok) => setTimeout(ok, 3000));
            note('heat now: driver ' + json(val('c1.statusSeatHeatingDR')) + ', passenger ' + json(val('c1.statusSeatHeatingPS')) + ', wheel ' + json(val('sw.heatingState')));
        }
        // the engine starting (rpm), the app starting with the engine already running: both count as a start
        setInterval(guard('start', () => {
            const d = car.data(), running = (d.rpm || 0) > 300;
            if (running && !wasRunning) {
                startSeenAt = Date.now();
                note('start seen: engine running, ' + (parked() ? 'in P' : 'gear ' + (d.stage || '?')) + ', inside ' + insideF() + ', app up ' + Math.round(process.uptime()) + ' s');
                heatedThisStart = false;
            }
            if (!running && wasRunning) heatedThisStart = false;
            wasRunning = running;
            if (running && !heatedThisStart && Date.now() - startSeenAt > 2000 && (cm || sw)) {
                heatedThisStart = true;
                if (coldEnough()) heatNow('start'); else note('heat: not cold enough (inside ' + insideF() + ', setting ' + (settings.get('heat_when') || 'cold') + ' below ' + (Number(settings.get('heat_below')) || 60) + ')');
            }
        }), 1000);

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

        /* ---------- the screen: a climate panel you set by touch (Apple's dark look, as ETA Bar's) ---------- */
        const fs2 = require('fs'), pack = require('./kit/pack'), fonts = require('./kit/fonts'), FS = require('./kit/fullscreen');
        const F = { bold: 'bold', med: 'label' };
        try {
            const dirs = [path.join(__dirname, 'fonts'), path.join(__dirname, 'data', 'fonts')];
            const src = pack.open(dirs.find((d) => fs2.existsSync(d + '.pack') || fs2.existsSync(d)) || dirs[0]);
            if (fonts.register('sc_bold', src.json('cl_bold.json'))) F.bold = 'sc_bold';
            if (fonts.register('sc_med', src.json('cl_med.json'))) F.med = 'sc_med';
        } catch (e) { log.warn('fonts: ' + e.message); }
        FS.setup(ctx);
        const C = { bg: '#000000', tile: '#1c1c1e', tile2: '#2c2c2e', line: '#3a3a3c', text: '#ffffff', dim: '#98989f', faint: '#636366',
            heat: '#ff9f0a', heat2: '#ff453a', cool: '#64d2ff', blue: '#0a84ff', green: '#30d158' };
        const B = (sz) => ({ font: F.bold, literal: true }), M = { font: F.med, literal: true };
        const TEMPS = (() => { const o = []; for (let t = 62; t <= 84; t += 2) o.push(t); return o; })();
        const setT = (d) => { const i = TEMPS.indexOf(tempF()); const n = TEMPS[Math.max(0, Math.min(TEMPS.length - 1, (i < 0 ? 5 : i) + d))]; settings.set('temp', String(n)); };
        const cycle = (k, max) => settings.set(k, String((level(k) + 1) % (max + 1)));
        const toggle = (k, def) => settings.set(k, !(settings.get(k) === undefined ? def : settings.get(k)));
        let pressedAt = {};
        const press = (k, fn) => () => { pressedAt[k] = Date.now(); fn(); };
        const lit = (k) => Date.now() - (pressedAt[k] || 0) < 180;

        // a seat: backrest, cushion, headrest; heat as three rising waves above it
        function seat(cv, cx, cy, s, n, col) {
            const body = n ? col : C.dim;
            cv.quad([[cx - 18 * s, cy + 22 * s], [cx - 34 * s, cy - 40 * s], [cx - 18 * s, cy - 44 * s], [cx - 2 * s, cy + 18 * s]], body);
            cv.roundRect(cx - 22 * s, cy + 14 * s, 54 * s, 16 * s, 7 * s, body);
            cv.roundRect(cx - 42 * s, cy - 66 * s, 20 * s, 18 * s, 7 * s, body);
            for (let w = 0; w < 3; w++) {
                const x = cx + 6 * s + w * 16 * s, on = w < n, c = on ? col : C.line;
                const pts = []; for (let q = 0; q <= 8; q++) pts.push([x + Math.sin(q / 8 * Math.PI * 2) * 4 * s, cy - 6 * s - q * 5 * s]);
                cv.polyline(pts, 4 * s, c);
            }
        }
        // a steering wheel: rim, three spokes, hub; heat waves over it when on
        function wheel(cv, cx, cy, r, on) {
            const c = on ? C.heat : C.dim;
            cv.arc(cx, cy, r - 9, r, 0, 360, c);
            cv.circle(cx, cy, r * 0.28, c);
            cv.line(cx - r + 6, cy - 2, cx - r * 0.28, cy, 9, c); cv.line(cx + r - 6, cy - 2, cx + r * 0.28, cy, 9, c); cv.line(cx, cy + r * 0.28, cx, cy + r - 6, 9, c);
            if (on) for (let w = -1; w <= 1; w++) {
                const pts = []; for (let q = 0; q <= 8; q++) pts.push([cx + w * 18 + Math.sin(q / 8 * Math.PI * 2) * 3, cy - r - 8 - q * 3]);
                cv.polyline(pts, 4, C.heat);
            }
        }
        function chipSwitch(cv, x, y, on) {
            cv.roundRect(x, y, 76, 44, 22, on ? C.green : C.tile2);
            cv.circle(on ? x + 54 : x + 22, y + 22, 18, '#ffffff');
        }
        function tile(cv, key, x, y, w, h, run) {
            cv.roundRect(x, y, w, h, 26, lit(key) ? C.tile2 : C.tile);
            if (run) FS.button(cv, key, x, y, w, h, press(key, run), { r: 26, slop: 6 });
        }

        ctx.loop('MAIN', 2, guard('main', async () => {
            const cv = ctx.canvas(W, H), A = FS.area(cv);
            cv.fillRect(0, 0, W, H + (cv.extra || 0), C.bg);
            const x0 = A.x + 16, w0 = A.w - 32, y0 = A.y + 8;
            // header: what it is, and whether the car has it
            cv.text('Remote start', x0, y0 + 40, 36, C.text, B());
            let status = 'Not saved yet', sc = C.dim;
            if (!cm) { status = 'Waiting for the climate unit'; sc = C.faint; }
            else if (last && last.ok === last.of) { status = 'Saved ' + new Date(last.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); sc = C.green; }
            else if (last) { status = last.ok + ' of ' + last.of + ' taken by the car'; sc = C.heat; }
            const sw = cv.textWidth(status, 24, M);
            cv.circle(x0 + w0 - sw - 22, y0 + 32, 7, sc);
            cv.text(status, x0 + w0, y0 + 40, 24, C.dim, Object.assign({ align: 'right' }, M));

            // row 1: cabin temperature, both seats, the wheel
            const ty = y0 + 70, th = 250, gap = 16, tw = Math.round((w0 - 3 * gap) * 0.4), sw2 = Math.round((w0 - 3 * gap - tw) / 3);
            tile(cv, 'temp', x0, ty, tw, th, null);
            cv.text('Cabin', x0 + 28, ty + 46, 24, C.dim, M);
            const f = tempF(), frac = (f - 62) / 22, cx = x0 + tw / 2;
            const shown = settings.get('units') === 'C' ? String(toC(f)) : String(f);
            cv.text(shown + '°', cx, ty + 158, 104, C.text, Object.assign({ align: 'center' }, B()));
            cv.rampRect(x0 + 70, ty + 196, tw - 140, 10, 5, [C.cool, '#ffffff', C.heat], 0, tw - 140);
            cv.circle(x0 + 70 + (tw - 140) * frac, ty + 201, 12, '#ffffff');
            [[-1, x0 + 22], [1, x0 + tw - 22 - 72]].forEach((d) => {
                const k = d[0] < 0 ? 'minus' : 'plus', bx = d[1], by = ty + 80;
                cv.circle(bx + 36, by + 36, 36, lit(k) ? C.line : C.tile2);
                cv.line(bx + 22, by + 36, bx + 50, by + 36, 6, C.text);
                if (d[0] > 0) cv.line(bx + 36, by + 22, bx + 36, by + 50, 6, C.text);
                FS.button(cv, k, bx, by, 72, 72, press(k, () => setT(d[0])), { r: 36, slop: 10 });
            });
            [['seat_driver', 'Driver'], ['seat_passenger', 'Passenger']].forEach((sd, i) => {
                const x = x0 + tw + gap + i * (sw2 + gap), n = level(sd[0]);
                tile(cv, sd[0], x, ty, sw2, th, () => cycle(sd[0], 3));
                cv.text(sd[1], x + 26, ty + 46, 24, C.dim, M);
                seat(cv, x + sw2 / 2 - 6, ty + 152, 1.15, n, n >= 3 ? C.heat2 : C.heat);
                cv.text(n ? 'Heat ' + n : 'Off', x + 26, ty + th - 26, 30, n ? C.text : C.dim, B());
            });
            const wx = x0 + tw + gap + 2 * (sw2 + gap), won = level('wheel') > 0;
            tile(cv, 'wheel', wx, ty, sw2, th, () => cycle('wheel', 1));
            cv.text('Steering wheel', wx + 26, ty + 46, 24, C.dim, M);
            wheel(cv, wx + sw2 / 2, ty + 150, 42, won);
            cv.text(won ? 'On' : 'Off', wx + 26, ty + th - 26, 30, won ? C.text : C.dim, B());

            // row 2: when it applies, and save
            const ry = ty + th + gap, rh = 96, bw = 300, hw = Math.round((w0 - bw - 2 * gap) / 2);
            const res = settings.get('res') || 'on', ap = settings.get('apply_on_park') !== false;
            tile(cv, 'res', x0, ry, hw, rh, () => settings.set('res', res === 'on' ? 'off' : 'on'));
            cv.text('Climate on remote start', x0 + 26, ry + 44, 26, C.text, B());
            cv.text(res === 'on' ? 'Runs when you start it from the app' : res === 'off' ? 'Remote start runs no climate' : 'Left as the car has it', x0 + 26, ry + 76, 20, C.dim, M);
            chipSwitch(cv, x0 + hw - 100, ry + 26, res === 'on');
            const hwhen = settings.get('heat_when') || 'cold', below = Number(settings.get('heat_below')) || 60;
            const NEXT = { cold: 'always', always: 'never', never: 'cold' };
            tile(cv, 'heat', x0 + hw + gap, ry, hw, rh, () => settings.set('heat_when', NEXT[hwhen] || 'cold'));
            cv.text('Seats and wheel at the start', x0 + hw + gap + 26, ry + 44, 26, C.text, B());
            cv.text(hwhen === 'cold' ? 'When it\'s below ' + below + '\u00b0 inside' : hwhen === 'always' ? 'Every start' : 'Off', x0 + hw + gap + 26, ry + 76, 20, C.dim, M);
            const pill = hwhen === 'cold' ? 'Cold' : hwhen === 'always' ? 'Always' : 'Never', pw2 = cv.textWidth(pill, 22, B()) + 36;
            cv.roundRect(x0 + 2 * hw + gap - pw2 - 24, ry + 28, pw2, 40, 20, hwhen === 'never' ? C.tile2 : C.heat);
            cv.text(pill, x0 + 2 * hw + gap - pw2 / 2 - 24, ry + 56, 22, hwhen === 'never' ? C.dim : '#000000', Object.assign({ align: 'center' }, B()));
            const sx = x0 + w0 - bw, ok = cm && stopped() && !busy;
            cv.roundRect(sx, ry, bw, rh, rh / 2, lit('save') ? '#409cff' : ok ? C.blue : C.tile2);
            cv.text(busy ? 'Saving…' : 'Save now', sx + bw / 2, ry + 60, 30, ok || busy ? '#ffffff' : C.faint, Object.assign({ align: 'center' }, B()));
            FS.button(cv, 'save', sx, ry, bw, rh, press('save', () => apply('button')), { r: rh / 2 });
            if (toast && Date.now() < toast.until) {
                const tc = toast.tone === 'ok' ? C.green : toast.tone === 'warn' ? C.heat : C.dim;
                cv.text(toast.text, x0 + w0 / 2, ry + rh + 44, 24, tc, Object.assign({ align: 'center' }, M));
            }
            await ui.image('MAIN_GFX', cv);
        }));
    },
});
