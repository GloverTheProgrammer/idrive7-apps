'use strict';
/**
 * draw.js - the HUD picture (W x H, RGBA; black and clear show nothing on the head-up display, so everything is
 * drawn bright on nothing). Pure: what to show in, pixels out.
 *
 *   frame({ top, rows, mix })
 *     top   the engine part or null: { kind: 'warm', rpm, limit, redline, oilText } (the rev bar while the engine
 *           warms: the limit marker climbs with the oil) or { kind: 'ready' } ("Warmed up", once)
 *     rows  the info or null: [{ label, text, f (0-1 bar or null), tone ('ok' | 'warn' | 'off') }]
 *     mix   0-1: how far the two have made room for each other (0: the top alone, full size; 1: the top moved up
 *           and made smaller, the info as one line of chips under it). The app eases it, so they slide.
 *   warm(o), ready(), parked(rows)   the single views (frame with only one part)
 */
const { Canvas, withAlpha } = require('./kit/canvas');

const W = 470, H = 133;            // the part of the HUD clear of BMW's own content in every view (measured on a G20/G22)
const C = { white: '#ffffff', dim: '#ffffffaa', track: '#ffffff40', green: '#22c55e', amber: '#f59e0b', red: '#ef4444' };
const B = { font: 'bold' }, M = { font: 'label' };
/** the app's own fonts (Inter) once registered */
function setFonts(bold, med) { B.font = bold; M.font = med; }
const lerp = (a, b, t) => a + (b - a) * t;
const A = (c, a) => withAlpha(c, a * (c.length === 9 ? parseInt(c.slice(7), 16) / 255 : 1));
const tone = (t) => (t === 'warn' ? C.amber : t === 'off' ? C.dim : C.green);

/** The rev bar part; t: 0 full size, 1 small at the top (to make room for the info). */
function drawWarm(cv, o, t) {
    const x = 20, w = W - 40, max = Math.max(o.redline, 1000);
    const ty = lerp(40, 26, t), ts = lerp(30, 22, t), y = lerp(78, 40, t), h = lerp(16, 10, t);
    cv.text('Warming up', x, ty, ts, C.white, B);
    cv.text(o.oilText || '', W - 20, ty, lerp(26, 20, t), C.dim, Object.assign({ align: 'right' }, M));
    cv.roundRect(x, y, w, h, h / 2, C.track);
    const f = Math.max(0, Math.min(1, o.rpm / max)), lim = Math.max(0, Math.min(1, o.limit / max));
    const col = o.rpm > o.limit ? C.red : o.rpm > o.limit * 0.85 ? C.amber : C.green;
    if (f > 0) cv.roundRect(x, y, Math.max(h, w * f), h, h / 2, col);
    // the limit for now: a bright tick and its number (the number only at full size: no room under it otherwise)
    const lx = x + w * lim, tk = lerp(8, 5, t);
    cv.roundRect(lx - 2, y - tk, 4, h + 2 * tk, 2, C.white);
    if (t < 0.4) cv.text(Math.round(o.limit / 100) / 10 + 'k', Math.max(x + 20, Math.min(W - 40, lx)), y + h + 30, 20, A(C.dim, 1 - t / 0.4), Object.assign({ align: 'center' }, M));
}

function drawReady(cv, t) {
    const cy = lerp(H / 2, 30, t), s = lerp(1, 0.72, t), cx = W / 2 - lerp(0, 40, t);
    cv.circle(cx - 92 * s, cy, 18 * s, C.green);
    cv.line(cx - 101 * s, cy + 1 * s, cx - 94 * s, cy + 8 * s, 4 * s, '#000000');
    cv.line(cx - 94 * s, cy + 8 * s, cx - 82 * s, cy - 7 * s, 4 * s, '#000000');
    cv.text('Warmed up', cx - 62 * s, cy + 11 * s, 32 * s, C.white, B);
}

/** The info as full rows (alone on the HUD). */
function drawRows(cv, rows, a, dy) {
    const rh = 42;
    rows.slice(0, 3).forEach((r, i) => {
        const y = 12 + i * rh + dy, base = y + 28;
        cv.circle(26, y + 19, 6, A(tone(r.tone), a));
        cv.text(r.label, 44, base, 22, A(C.dim, a), M);
        if (r.f !== null && r.f !== undefined) {
            const bx = 190, bw = 180;
            cv.roundRect(bx, y + 14, bw, 10, 5, A(C.track, a));
            if (r.f > 0) cv.roundRect(bx, y + 14, Math.max(10, bw * r.f), 10, 5, A(C.white, a));
        }
        cv.text(r.text, W - 16, base, 22, A(C.white, a), Object.assign({ align: 'right' }, B));
    });
}

/** The info as one line of chips under the engine part (a: opacity, dy: slide offset). */
function drawChips(cv, rows, a, dy) {
    const list = rows.slice(0, 3), n = list.length, gap = 8, cw = (W - 24 - gap * (n - 1)) / n, y = 78 + dy, ch = 44;
    list.forEach((r, i) => {
        const x = 12 + i * (cw + gap);
        cv.roundRect(x, y, cw, ch, 12, A('#ffffff', 0.12 * a));
        cv.circle(x + 14, y + 15, 5, A(tone(r.tone), a));
        cv.text(r.label, x + 26, y + 19, 16, A(C.dim, a), M);
        // the value: shortened to fit its chip
        let t = String(r.text), size = 18;
        while (t.length > 3 && cv.textWidth(t, size, B) > cw - 20) t = t.slice(0, -2) + '…';
        cv.text(t, x + 12, y + 35, size, A(C.white, a), B);
        if (r.f !== null && r.f !== undefined && r.f > 0) cv.roundRect(x + 12, y + ch - 5, Math.max(4, (cw - 24) * r.f), 3, 1.5, A(C.white, a * 0.8));
    });
}

function frame(o) {
    const cv = new Canvas(W, H), t = Math.max(0, Math.min(1, o.mix || 0)), e = t * t * (3 - 2 * t);
    if (o.top && o.top.kind === 'warm') drawWarm(cv, o.top, e);
    else if (o.top && o.top.kind === 'ready') drawReady(cv, e);
    if (o.rows && o.rows.length) {
        if (o.top) { if (e > 0.02) drawChips(cv, o.rows, e, (1 - e) * 40); }
        else drawRows(cv, o.rows, 1, 0);
    }
    return cv;
}

const warm = (o) => frame({ top: Object.assign({ kind: 'warm' }, o) });
const ready = () => frame({ top: { kind: 'ready' } });
const parked = (rows) => frame({ rows: rows });

module.exports = { frame, warm, ready, parked, setFonts, W, H };
