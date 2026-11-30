'use strict';
/**
 * draw.js - the HUD picture (W x H, RGBA; black and clear show nothing on the head-up display, so everything is
 * drawn bright on nothing). Pure: what to show in, pixels out.
 *
 *   warm({ rpm, limit, redline, oilText })   the rev bar while the engine warms: the limit marker climbs with the oil
 *   ready()                                  "Warmed up", once
 *   parked(rows)                             rows: [{ label, text, f (0-1 bar or null), tone ('ok' | 'warn' | 'off') }]
 */
const { Canvas } = require('./kit/canvas');

const W = 470, H = 133;            // the part of the HUD clear of BMW's own content in every view (measured on a G20/G22)
const C = { white: '#ffffff', dim: '#ffffffaa', track: '#ffffff40', green: '#22c55e', amber: '#f59e0b', red: '#ef4444' };
const B = { font: 'bold' }, M = { font: 'label' };

function canvas() { return new Canvas(W, H); }

/** The rev bar: 0 to the warm redline; filled to rpm, amber in the last 15 % before the limit, red past it. */
function warm(o) {
    const cv = canvas(), x = 20, w = W - 40, y = 78, h = 16, max = Math.max(o.redline, 1000);
    cv.text('Warming up', x, 40, 30, C.white, B);
    cv.text(o.oilText || '', W - 20, 40, 26, C.dim, Object.assign({ align: 'right' }, M));
    cv.roundRect(x, y, w, h, h / 2, C.track);
    const f = Math.max(0, Math.min(1, o.rpm / max)), lim = Math.max(0, Math.min(1, o.limit / max));
    const col = o.rpm > o.limit ? C.red : o.rpm > o.limit * 0.85 ? C.amber : C.green;
    if (f > 0) cv.roundRect(x, y, Math.max(h, w * f), h, h / 2, col);
    // the limit for now: a bright tick and its number under it
    const lx = x + w * lim;
    cv.roundRect(lx - 2, y - 8, 4, h + 16, 2, C.white);
    cv.text(Math.round(o.limit / 100) / 10 + 'k', Math.max(x + 20, Math.min(W - 40, lx)), y + h + 30, 20, C.dim, Object.assign({ align: 'center' }, M));
    return cv;
}

function ready() {
    const cv = canvas();
    cv.circle(W / 2 - 92, H / 2, 18, C.green);
    cv.line(W / 2 - 101, H / 2 + 1, W / 2 - 94, H / 2 + 8, 4, '#000000');
    cv.line(W / 2 - 94, H / 2 + 8, W / 2 - 82, H / 2 - 7, 4, '#000000');
    cv.text('Warmed up', W / 2 - 62, H / 2 + 11, 32, C.white, B);
    return cv;
}

function parked(rows) {
    const cv = canvas(), rh = 42;
    rows.slice(0, 3).forEach((r, i) => {
        const y = 12 + i * rh, base = y + 28;
        const tone = r.tone === 'warn' ? C.amber : r.tone === 'off' ? C.dim : C.green;
        cv.circle(26, y + 19, 6, tone);
        cv.text(r.label, 44, base, 22, C.dim, M);
        if (r.f !== null && r.f !== undefined) {
            const bx = 190, bw = 180;
            cv.roundRect(bx, y + 14, bw, 10, 5, C.track);
            if (r.f > 0) cv.roundRect(bx, y + 14, Math.max(10, bw * r.f), 10, 5, C.white);
            cv.text(r.text, W - 16, base, 22, C.white, Object.assign({ align: 'right' }, B));
        } else cv.text(r.text, W - 16, base, 22, C.white, Object.assign({ align: 'right' }, B));
    });
    return cv;
}

module.exports = { warm, ready, parked, W, H };
