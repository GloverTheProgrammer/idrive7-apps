'use strict';
/**
 * hudlyrics.js - the line being sung on the head-up display (Aref, Dec 1: "just put transparent lyrics on the HUD").
 *
 * One layer on cluster-render's 'hud' target, in the part of the HUD that is clear of BMW's own content (the same
 * 470 x 133 box the HUD app uses). Nothing behind the text: black shows as nothing on a HUD. The line being sung in
 * white (one or two rows, smaller when long, centred), under it the line's translation when Translation
 * is on, else the next line, dimmer. A new picture only when the line changes.
 *
 * It steps aside while another app shows on the HUD (the HUD app's warm-up and info, Maps on cluster's HUD map):
 * the renderer's status lists every app's HUD layers.
 *
 *   new HudLyrics(log, state)   state() -> null (nothing to show) or { lines, i, sub }
 *   tick()                      every 250 ms
 */
const CR = require('./kit/cluster_render');
const { Canvas } = require('./kit/canvas');

const BOX = { x: 220, y: 185, w: 470, h: 133 };
const STATUS_MS = 1000;

class HudLyrics {
    constructor(log, state, font) {
        this.log = log; this.state = state; this.font = font || (() => ({ bold: 'bold', med: 'label' }));
        this.cr = null; this.ref = null; this.key = null; this.visible = false; this.others = ''; this.statusAt = 0;
    }

    _start() {
        if (this.cr || this.failed) return;
        const c = CR.loadClient();
        if (c.error) { this.failed = true; this.log.warn('hud lyrics: ' + c.text); return; }
        this.cr = new c.ClusterRender('aref_carlyrics_hud', c.sock);
        this.cr.on('ready', () => { this.key = null; this.visible = false; });
        this.cr.on('refused', (op, r, why) => this.log.warn('hud lyrics: refused ' + op + ': ' + why));
        this.cr.on('status', (text) => {
            const apps = {};
            String(text || '').split('\n').forEach((line) => {
                const m = /^layer \d+ \w+ of (\S+) on hud, \w+ z -?\d+: (\w+)/.exec(line);
                if (m && !/^aref_carlyrics/.test(m[1]) && m[2] !== 'hidden') apps[m[1].replace(/_\d+$/, '')] = true;
            });
            const o = Object.keys(apps).sort().join(', ');
            if (o !== this.others) { this.others = o; this.log.info('hud lyrics: ' + (o ? 'stepping aside for ' + o : 'the HUD is free')); }
        });
        this.ref = this.cr.image({ target: 'hud', klass: 'overlay', z: 2, x: BOX.x, y: BOX.y, w: BOX.w, h: BOX.h, iw: BOX.w, ih: BOX.h,
            sampling: 'bilinear', fps: 4, visible: false });
        this.cr.connect();
    }

    _hide() { if (this.visible && this.cr) { this.visible = false; try { this.cr.set(this.ref, { visible: false }); } catch (e) { /* */ } } }

    stop() { this._hide(); this.key = null; }

    tick() {
        const s = this.state();
        if (!s) { this.stop(); return; }
        this._start();
        if (!this.cr || !this.ref) return;
        const now = Date.now();
        if (now - this.statusAt > STATUS_MS && this.cr.status) { this.statusAt = now; try { this.cr.status(); } catch (e) { /* next */ } }
        const line = s.i >= 0 && s.lines[s.i] ? String(s.lines[s.i].text || '').trim() : '';
        if (!line || this.others) { this._hide(); return; }
        const key = line + '|' + (s.sub || '');
        if (key !== this.key) {
            const d = this._draw(line, s.sub || '').d;
            try { this.cr.pixels(this.ref, null, Buffer.from(d.buffer, d.byteOffset, d.length)); this.key = key; }
            catch (e) { this.log.warn('hud lyrics: picture not sent: ' + e.message); return; }
        }
        if (!this.visible && this.key === key) { this.visible = true; this.cr.set(this.ref, { visible: true }); }
    }

    /** The line in up to two rows at the largest size that fits (30 down to 20 px), the sub line under it. */
    _draw(line, sub) {
        const cv = new Canvas(BOX.w, BOX.h), F = this.font(), B = { font: F.bold, literal: true }, M = { font: F.med, literal: true };
        const W = BOX.w - 16;
        let size = 30, rows = [line];
        for (; size >= 20; size -= 2) {
            rows = wrap(cv, line, size, B, W);
            if (rows.length <= 2) break;
        }
        rows = rows.slice(0, 2);
        const lh = Math.round(size * 1.18), subSize = 20, total = rows.length * lh + (sub ? subSize * 1.3 : 0);
        let y = Math.round((BOX.h - total) / 2 + size * 0.95);
        rows.forEach((r) => { draw(cv, r, y, size, '#ffffff', B); y += lh; });
        if (sub) draw(cv, fit(cv, sub, subSize, M, W), y - lh + size * 0.35 + subSize * 1.3, subSize, '#ffffffa0', M);
        return cv;
    }
}

/** Centred, as BMW's own HUD content is (Arabic too: it reads from the right within the row either way). */
function draw(cv, text, y, size, c, o) {
    cv.text(text, BOX.w / 2, y, size, c, Object.assign({ align: 'center' }, o));
}

function wrap(cv, text, size, o, W) {
    const words = text.split(/\s+/), rows = [];
    let cur = '';
    words.forEach((w) => {
        const t = cur ? cur + ' ' + w : w;
        if (!cur || cv.textWidth(t, size, o) <= W) cur = t; else { rows.push(cur); cur = w; }
    });
    if (cur) rows.push(cur);
    return rows;
}

function fit(cv, text, size, o, W) {
    let t = text;
    while (t.length > 4 && cv.textWidth(t, size, o) > W) t = t.slice(0, -2);
    return t === text ? t : t.replace(/\s+\S*$/, '') + '…';
}

module.exports = { HudLyrics, BOX };
