'use strict';
/**
 * hudlyrics.js - the lyrics on the head-up display, moving as they do in the app (Aref, Dec 1: "the same motion and
 * design that is in the app, without the album cover; and change the size").
 *
 * What the app does on its screen, done by the cluster renderer's GPU so almost nothing is sent while it moves:
 *   - each line's text is drawn once (the app's fonts, rows and translation lines) into a ring of slots in one
 *     one-byte-a-pixel asset on the HUD target; a line is drawn again only when it first comes into view
 *   - an effect layer's shader places the lines and does the rest every frame: the glide to the next line (620 ms,
 *     ease out, each line below starting 45 ms after the one above), the line being sung brightening as the last
 *     one dims (320 ms), the other lines dimmer and blurred by how far they are, the fade at the edges, and the word
 *     light (unsung letters half white, a smooth edge about half a letter wide)
 *   - the renderer plays the timing itself: u_gt (ms since the line changed) and u_sw (how far the light has gone,
 *     in px along the line) are animations with keys from the same word times the app uses (forced alignment, else
 *     its letter estimate), so the light moves at the renderer's frame rate with nothing sent
 * Nothing behind the text: black shows as nothing on a HUD. Steps aside while another app shows on the HUD.
 *
 *   new HudLyrics(log, state, fonts)   state() -> null, or { lines, i, p, playing, mode, size, width, rows, lift, prev }
 *   tick()                             every 100-250 ms
 */
const CR = require('./kit/cluster_render');
const { Canvas } = require('./kit/canvas');

const TARGET_W = 800, TARGET_H = 480, CENTRE_X = 455, TOP_Y = 168;   // the HUD's clear part (as the HUD app's box)
const GLIDE_MS = 620, STAGGER_MS = 45, FADE_MS = 320, SHOW_MS = 300;
const CHAR_MS = 75, LINE_MIN_MS = 500;
const WINDOW = 6;                       // lines the shader knows: the one before the line being sung, it, four after
const MAX_ROWS = 3, MAX_SUBS = 3;
const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const STATUS_MS = 1000;

const FS = [
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform sampler2D u_tex;',
    'uniform vec4 u_box;',      // box w, h, asset w, h
    'uniform vec4 u_l[6];',     // per line: slot y in the asset, block height, top in the song, rows (0: none)
    'uniform vec4 u_g;',        // scroll from, scroll to, anchor y, index of the line being sung (-1: none)
    'uniform vec4 u_m;',        // index of the line before it (-1), row height, light edge width, right to left (1)
    'uniform vec4 u_w;',        // the sung line's row widths (3) and its row count
    'uniform vec2 u_k;',        // blur per line away (px), edge fade scale
    'uniform float u_gt;',      // ms since the line changed (the renderer plays it)
    'uniform float u_sw;',      // the word light, px along the line (the renderer plays it)
    'uniform float u_fade;',    // showing (0-1)
    'const float GLIDE = ' + GLIDE_MS.toFixed(1) + ', STAG = ' + STAGGER_MS.toFixed(1) + ', FADE = ' + FADE_MS.toFixed(1) + ';',
    'const float NEXT_A = 0.4, PAST_A = 0.25, DIM = 0.5;',
    'float eo(float e) { e = clamp(e, 0.0, 1.0); float q = 1.0 - e; return 1.0 - q * q * q; }',
    'float cov(vec2 p) { return texture2D(u_tex, p / u_box.zw).r; }',
    'void main() {',
    '  vec2 px = v_uv * u_box.xy;',
    '  float a = 0.0;',
    '  float fi = eo(u_gt / FADE);',
    '  for (int k = 0; k < 6; k++) {',
    '    vec4 L = u_l[k];',
    '    if (L.y <= 0.0) continue;',
    '    float kk = float(k);',
    '    float lag = max(0.0, kk - max(u_g.w, 0.0));',
    '    float s = u_g.x + (u_g.y - u_g.x) * eo((u_gt - min(lag, 6.0) * STAG) / GLIDE);',
    '    float y = u_g.z + L.z - s;',
    '    float ly = px.y - y;',
    '    if (ly < 0.0 || ly >= L.y || L.w < 0.5) continue;',
    '    float al = (u_g.w >= 0.0 && kk < u_g.w) ? PAST_A : NEXT_A;',
    '    float bl = min(3.6, abs(kk - max(u_g.w, 0.0)) * 1.2) * u_k.x;',
    '    if (kk == u_g.w) { al = NEXT_A + (1.0 - NEXT_A) * fi; bl = 0.0; }',
    '    else if (kk == u_m.x) { al = 1.0 - (1.0 - PAST_A) * fi; bl = 1.2 * u_k.x * fi; }',
    '    al *= clamp(min((y + L.y) / (90.0 * u_k.y), (u_box.y - y) / (140.0 * u_k.y)), 0.0, 1.0);',
    '    vec2 tp = vec2(px.x, L.x + ly);',
    '    float c = cov(tp);',
    '    if (bl > 0.35) c = (c + cov(tp + vec2(bl, 0.0)) + cov(tp - vec2(bl, 0.0)) + cov(tp + vec2(0.0, bl)) + cov(tp - vec2(0.0, bl))) / 5.0;',
    '    if (kk == u_g.w) {',
    '      float row = floor(ly / u_m.y);',
    '      if (row < u_w.w) {',
    '        float rw = row < 0.5 ? u_w.x : (row < 1.5 ? u_w.y : u_w.z);',
    '        float before = row < 0.5 ? 0.0 : (row < 1.5 ? u_w.x : u_w.x + u_w.y);',
    '        float cum = before + (u_m.w > 0.5 ? rw - px.x : px.x);',
    '        float lit = 1.0 - smoothstep(u_sw - u_m.z * 0.5, u_sw + u_m.z * 0.5, cum);',
    '        al *= DIM + (1.0 - DIM) * lit;',
    '      }',
    '    }',
    '    a = max(a, c * al);',
    '  }',
    // soft top and bottom edges (a line gliding out fades, it isn't cut): most of a row tall, smoothstep
    "  float edge = smoothstep(0.0, u_m.y * 0.9, px.y) * smoothstep(u_box.y, u_box.y - u_m.y * 0.9, px.y);",
    '  gl_FragColor = vec4(1.0, 1.0, 1.0, a * u_fade * edge);',
    '}',
].join('\n');

const easeOut = (e) => 1 - Math.pow(1 - Math.max(0, Math.min(1, e)), 3);

class HudLyrics {
    constructor(log, state, font) {
        this.log = log; this.state = state; this.font = font || (() => ({ bold: 'bold', med: 'label' }));
        this.cr = null; this.lay = null; this.slots = []; this.shownI = null; this.glide = null; this.sweep = null;
        this.showing = false; this.others = ''; this.statusAt = 0; this.geoKey = null;
    }

    /* ---------- the renderer ---------- */
    _client() {
        if (this.cr || this.failed) return this.cr;
        const c = CR.loadClient();
        if (c.error) { this.failed = true; this.log.warn('hud lyrics: ' + c.text); return null; }
        this.cr = new c.ClusterRender('aref_carlyrics_hud', c.sock);
        this.cr.on('ready', () => this.log.info('hud lyrics: connected'));
        this.cr.on('refused', (op, r, why) => this.log.warn('hud lyrics: refused ' + op + ': ' + why));
        this.cr.on('layer', (ref, st, why) => { if (ref === this.fx) this.log.info('hud lyrics: layer ' + st + (why ? ' (' + why + ')' : '')); });
        this.cr.on('status', (text) => {
            const apps = {};
            String(text || '').split('\n').forEach((line) => {
                const m = /^layer \d+ \w+ of (\S+) on hud, \w+ z -?\d+: (\w+)/.exec(line);
                if (m && !/^aref_carlyrics/.test(m[1]) && m[2] !== 'hidden') apps[m[1].replace(/_\d+$/, '')] = true;
            });
            const o = Object.keys(apps).sort().join(', ');
            if (o !== this.others) { this.others = o; this.log.info('hud lyrics: ' + (o ? 'stepping aside for ' + o : 'the HUD is free')); }
        });
        this.cr.connect();
        return this.cr;
    }

    /** The layer and its asset for this size and width (made again when they change). */
    _geometry(g) {
        const key = [g.size, g.width, g.rowsShown, g.lift, g.slotH, g.S].join('|');
        if (key === this.geoKey) return;
        const cr = this.cr;
        if (this.fx) { try { cr.drop(this.fx); } catch (e) { /* */ } }
        if (this.asset) { try { cr.drop(this.asset); } catch (e) { /* */ } }
        this.geoKey = key; this.slots = []; this.shownI = null; this.showing = false;
        const x = Math.max(0, Math.round(CENTRE_X - g.width / 2)), y = Math.max(0, Math.min(TARGET_H - g.boxH, TOP_Y + g.lift));
        this.asset = cr.asset({ target: 'hud', format: 'r8', w: g.width, h: g.S * g.slotH, sampling: 'bilinear' });
        this.fx = cr.effect({ target: 'hud', klass: 'overlay', z: 2, x: x, y: y, w: Math.min(g.width, TARGET_W - x), h: g.boxH, fs: FS, visible: false });
        cr.bind(this.fx, 'u_tex', this.asset);
        cr.uniform(this.fx, 'u_box', [g.width, g.boxH, g.width, g.S * g.slotH]);
        cr.uniform(this.fx, 'u_k', [g.size / 50, g.size / 50]);
        cr.uniform(this.fx, 'u_fade', [0]);
        this.log.info('hud lyrics: ' + g.width + 'x' + g.boxH + ' at ' + x + ',' + y + ', text ' + g.size + ' px, ' + g.S + ' slots');
    }

    /* ---------- the song's layout (as the app's: rows, translation lines, gaps) ---------- */
    _layout(s) {
        const key = [s.lines.length, s.lines[0] && s.lines[0].t, s.size, s.width, s.mode, s.trv].join('|');
        if (this.lay && this.lay.key === key && this.lay.lines === s.lines) return this.lay;
        const F = this.font(), cv = new Canvas(8, 8), B = { font: F.bold, literal: true }, M = { font: F.med, literal: true };
        const size = s.size, lh = Math.round(size * 1.2), gap = Math.round(size * 0.48);
        const sub = Math.round(size * 0.56), slh = Math.round(sub * 1.3), pad = Math.round(size * 0.22);
        const W = s.width - 16;
        let y = 0;
        const blocks = s.lines.map((l) => {
            const rows = l.text ? wrap(cv, l.text, size, B, W, MAX_ROWS) : [];
            const subs = [];
            if (rows.length && (s.mode === 'ro' || s.mode === 'both') && l.ro) wrap(cv, l.ro, sub, M, W, 2).forEach((r) => subs.push(r));
            if (rows.length && (s.mode === 'en' || s.mode === 'both') && l.tr) wrap(cv, l.tr, sub, M, W, 2).forEach((r) => subs.push(r));
            const h = (rows.length ? rows.length * lh : lh) + (subs.length ? pad + subs.length * slh : 0);
            const b = { rows: rows, subs: subs.slice(0, MAX_SUBS), top: y, h: h, line: l };
            y += h + gap;
            return b;
        });
        const slotH = MAX_ROWS * lh + pad + MAX_SUBS * slh + 4;
        const S = Math.max(WINDOW + 2, Math.min(12, Math.floor(2048 / slotH)));
        this.lay = { key: key, lines: s.lines, blocks: blocks, size: size, lh: lh, sub: sub, slh: slh, pad: pad, slotH: slotH, S: S, cv: cv, B: B, M: M };
        this.slots = [];      // a new song or size: every slot drawn again
        return this.lay;
    }

    /** Line j's text into its slot (j % S), drawn once while it stays there. */
    _slot(j) {
        const L = this.lay, k = j % L.S;
        if (this.slots[k] === j) return k;
        const b = L.blocks[j], cv = new Canvas(this.geo.width, L.slotH), lh = L.lh;
        if (b) {
            b.rows.forEach((r, n) => cv.text(r, 8, n * lh + Math.round(L.size * 0.8), L.size, '#ffffff', L.B));
            const y0 = b.rows.length * lh + L.pad;
            b.subs.forEach((r, n) => cv.text(r, 8, y0 + n * L.slh + Math.round(L.sub * 0.8), L.sub, '#ffffffb8', L.M));
        }
        const d = cv.d, n = this.geo.width * L.slotH, px = Buffer.alloc(n);
        for (let q = 0; q < n; q++) px[q] = d[q * 4 + 3];
        this.cr.pixels(this.asset, [{ x: 0, y: k * L.slotH, w: this.geo.width, h: L.slotH }], px);
        this.slots[k] = j;
        return k;
    }

    /* ---------- the word light's keys (the app's sungWords timing) ---------- */
    _words(b, lines, i) {
        const L = this.lay, sp = L.cv.textWidth(' ', L.size, L.B);
        let c = 0, start = 0;
        const rowsW = [], words = [];
        b.rows.forEach((row) => {
            const rtl = RTL.test(row);
            let x = 0;
            const ws = row.split(' ').filter(Boolean).map((w) => { const ww = L.cv.textWidth(w, L.size, L.B), o = { w: w, x: x, width: ww, c0: c, c1: c + w.length }; x += ww + sp; c += w.length + 1; return o; });
            const rowW = Math.max(0, x - sp);
            // the shader's measure along a row: from the left edge (+ the 8 px inset), or from the row's right end
            ws.forEach((o) => { o.cum = start + (rtl ? rowW - o.x - o.width : o.x + 8); words.push(o); });
            rowsW.push(rowW + 8); start += rowW + 8;      // + the 8 px the rows are drawn in from the edge
            this.rtl = rtl;
        });
        const t0 = lines[i].t, next = lines[i + 1] ? lines[i + 1].t : t0 + 8000;
        const dur = Math.max(LINE_MIN_MS, Math.min(next - t0 - 100, c * CHAR_MS + LINE_MIN_MS));
        const wt = lines[i].w, pts = [];
        if (wt && wt.length === words.length) {
            words.forEach((o, k) => {
                const end = k + 1 < wt.length ? wt[k + 1] : Math.min(next, wt[k] + o.w.length * CHAR_MS + 250);
                pts.push([wt[k], o.cum], [Math.max(wt[k] + 60, end), o.cum + o.width]);
            });
        } else {
            words.forEach((o) => { pts.push([t0 + dur * o.c0 / Math.max(1, c), o.cum], [t0 + dur * o.c1 / Math.max(1, c), o.cum + o.width]); });
        }
        return { pts: pts, rows: rowsW, total: start + 8 };
    }

    /** u_sw from song time p: the value now and the keys from here on (times from now). */
    _sweepKeys(wd, p) {
        const at = (t) => {
            if (!wd.pts.length || t <= wd.pts[0][0]) return 0;
            for (let q = 1; q < wd.pts.length; q++) {
                const A = wd.pts[q - 1], Bp = wd.pts[q];
                if (t <= Bp[0]) return A[1] + (Bp[1] - A[1]) * (Bp[0] > A[0] ? (t - A[0]) / (Bp[0] - A[0]) : 1);
            }
            return wd.pts[wd.pts.length - 1][1] + 40;
        };
        const keys = [[0, at(p)]];
        wd.pts.forEach((pt) => { const dt = Math.round(pt[0] - p); if (dt > keys[keys.length - 1][0]) keys.push([dt, pt[1]]); });
        return { now: at(p), keys: keys, end: wd.pts.length ? wd.pts[wd.pts.length - 1][1] + 40 : 0 };
    }

    /* ---------- every tick ---------- */
    stop() {
        if (this.cr && this.fx && this.showing) {
            this.showing = false;
            this.cr.animate(this.fx, { property: 'uniform', name: 'u_fade', keys: [[0, 1], [SHOW_MS, 0]] });
            this.cr.uniform(this.fx, 'u_fade', [0]);
            clearTimeout(this.hideT);
            this.hideT = setTimeout(() => { if (!this.showing && this.cr && this.fx) this.cr.set(this.fx, { visible: false }); }, SHOW_MS + 50);
        }
    }

    tick() {
        const s = this.state();
        if (!s || !s.lines || !s.lines.length) { this.stop(); return; }
        if (!this._client()) return;
        const now = Date.now();
        if (now - this.statusAt > STATUS_MS && this.cr.status) { this.statusAt = now; try { this.cr.status(); } catch (e) { /* next */ } }
        if (this.others) { this.stop(); return; }
        const L = this._layout(s);
        const rowsShown = s.rows || 3;
        const boxH = Math.min(TARGET_H, Math.round(L.lh * (rowsShown + 0.9) + (s.mode !== 'off' ? L.slh : 0)));
        this.geo = { size: L.size, width: s.width, rowsShown: rowsShown, lift: s.lift || 0, slotH: L.slotH, S: L.S, boxH: boxH };
        this._geometry(this.geo);
        const i = s.i, cr = this.cr, fx = this.fx;
        const ws = Math.max(0, i - 1);
        if (i !== this.shownI || this.layKey !== L.key) {
            // where the lines are now (the glide so far), and where they go
            const g = this.glide, target = L.blocks[Math.max(0, i)] ? L.blocks[Math.max(0, i)].top : 0;
            const shown = g && this.layKey === L.key ? g.from + (g.to - g.from) * easeOut((now - g.at) / GLIDE_MS) : target;
            this.glide = { from: shown, to: target, at: now, prev: this.shownI };
            this.shownI = i; this.layKey = L.key;
            const ul = [];
            for (let k = 0; k < WINDOW; k++) {
                const j = ws + k, b = L.blocks[j];
                if (!b) { ul.push(0, 0, 0, 0); continue; }
                ul.push(this._slot(j) * L.slotH, b.h, b.top, b.rows.length);
            }
            const ci = i >= 0 ? i - ws : -1, pi = this.glide.prev !== null && this.glide.prev >= ws && this.glide.prev < ws + WINDOW ? this.glide.prev - ws : -1;
            const anchor = Math.round(boxH * 0.22);
            const cur = i >= 0 ? L.blocks[i] : null;
            this.wd = cur && cur.rows.length ? this._words(cur, s.lines, i) : null;
            const rw = this.wd ? this.wd.rows : [0, 0, 0];
            cr.uniform(fx, 'u_l', ul, { type: 'vec4' });
            cr.uniform(fx, 'u_g', [this.glide.from, this.glide.to, anchor, ci]);
            cr.uniform(fx, 'u_m', [pi, L.lh, Math.max(12, Math.round(L.size * 0.6)), this.rtl ? 1 : 0]);
            cr.uniform(fx, 'u_w', [rw[0] || 0, rw[1] || 0, rw[2] || 0, cur ? cur.rows.length : 0]);
            const T = GLIDE_MS + 6 * STAGGER_MS + FADE_MS;
            cr.uniform(fx, 'u_gt', [T]);
            if (this.gtAnim) cr.stop(fx, this.gtAnim);
            this.gtAnim = cr.animate(fx, { property: 'uniform', name: 'u_gt', keys: [[0, 0], [T, T]] });
            this.sweep = null;                      // the light starts again for this line
        }
        // the word light: keys from now, again when play / pause or the clock jumps
        if (this.wd) {
            const sw = this.sweep, drift = sw ? Math.abs((s.p - sw.p) - (now - sw.at)) : 0;
            if (!sw || sw.playing !== s.playing || drift > 250) {
                const k = this._sweepKeys(this.wd, s.p);
                if (this.swAnim) { cr.stop(fx, this.swAnim); this.swAnim = 0; }
                cr.uniform(fx, 'u_sw', [s.playing ? k.end : k.now]);
                if (s.playing && k.keys.length > 1) this.swAnim = cr.animate(fx, { property: 'uniform', name: 'u_sw', keys: k.keys });
                this.sweep = { p: s.p, at: now, playing: s.playing };
            }
        } else if (this.sweep !== false) { if (this.swAnim) { cr.stop(fx, this.swAnim); this.swAnim = 0; } cr.uniform(fx, 'u_sw', [0]); this.sweep = false; }
        if (!this.showing) {
            this.showing = true;
            clearTimeout(this.hideT);
            cr.set(fx, { visible: true });
            cr.animate(fx, { property: 'uniform', name: 'u_fade', keys: [[0, 0], [SHOW_MS, 1]] });
            cr.uniform(fx, 'u_fade', [1]);
        }
    }
}

function wrap(cv, text, size, o, W, max) {
    const words = String(text).split(/\s+/).filter(Boolean), rows = [];
    let cur = '';
    words.forEach((w) => {
        const t = cur ? cur + ' ' + w : w;
        if (!cur || cv.textWidth(t, size, o) <= W) cur = t; else { rows.push(cur); cur = w; }
    });
    if (cur) rows.push(cur);
    if (rows.length > max) { const keep = rows.slice(0, max); keep[max - 1] = keep[max - 1] + ' ' + rows.slice(max).join(' '); return keep; }
    return rows;
}

module.exports = { HudLyrics, FS };
