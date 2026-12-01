'use strict';
/**
 * maphud.js - Maps on cluster to the HUD while another app's cluster theme is up (Aref, Dec 1: the Rally cluster in
 * Sport covers the map; the map should go to the HUD then and come back after).
 *
 * Maps on cluster (robertn's waze-on-cluster, 0.9.0+) takes where its map shows on its render control socket:
 * {"cmd":"cluster"|"hud","on":"0"|"1"}, one JSON object a line, and answers {"ev":"status", "cluster", "hud", ...}.
 * The same switches as its own Show on row (patchd keeps them for the next start). What the map showed before the
 * theme came is kept in strip.json (cfg.mapHudPrev), so a restart in the middle still puts it back.
 *
 *   tick(themeOn)   every second: themeOn = another app's layers on the panel (strip's renderer status)
 */
const net = require('net');

const SOCK = '/dev/shm/waze-on-cluster/ctl.sock';
const ON_MS = 1200, OFF_MS = 2500, RETRY_MS = 5000;

class MapHud {
    constructor(ctx, cfg, save, note) {
        this.ctx = ctx; this.cfg = cfg; this.save = save; this.note = note;
        this.sock = null; this.buf = ''; this.st = null; this.since = 0; this.was = null; this.nextTry = 0;
    }

    enabled() { return this.ctx.settings.get('map_hud_theme') !== false; }

    _connect() {
        if (this.sock || Date.now() < this.nextTry) return;
        this.nextTry = Date.now() + RETRY_MS;
        const s = net.createConnection(SOCK);
        this.sock = s;
        s.setEncoding('utf8');
        s.on('data', (d) => {
            this.buf += d;
            let i;
            while ((i = this.buf.indexOf('\n')) >= 0) {
                const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
                try { const m = JSON.parse(line); if (m && m.ev === 'status') this.st = m; } catch (e) { /* not ours */ }
            }
        });
        s.on('error', (e) => { if (!this.warned) { this.warned = true; this.note('map to HUD: Maps on cluster not reachable (' + (e.code || e.message) + ')'); } });
        s.on('close', () => { this.sock = null; this.buf = ''; });
    }

    _send(o) {
        this._connect();
        if (!this.sock) return false;
        try { this.sock.write(JSON.stringify(o) + '\n'); return true; } catch (e) { return false; }
    }

    _where() {
        const st = this.st || {}, said = (v) => v === 0 || v === 1 || v === '0' || v === '1';
        return { cluster: said(st.cluster) ? Number(st.cluster) : 1, hud: said(st.hud) ? Number(st.hud) : 0 };
    }

    tick(themeOn) {
        const now = Date.now(), prev = this.cfg.mapHudPrev;
        const want = this.enabled() && themeOn;
        if (want !== this.was) { this.was = want; this.since = now; }
        if (this.enabled() || prev) this._connect();
        // the theme up long enough: the map goes to the HUD (once; what it was is kept)
        if (want && !prev && now - this.since >= ON_MS) {
            const w = this._where();
            if (w.hud === 1 && w.cluster === 0) return;            // already only on the HUD: nothing to do or undo
            if (this._send({ cmd: 'hud', on: '1' }) && this._send({ cmd: 'cluster', on: '0' })) {
                this.cfg.mapHudPrev = w; this.save();
                this.note('map to HUD: another app\'s cluster is up (map was cluster ' + w.cluster + ', HUD ' + w.hud + ')');
            }
        }
        // the theme gone (or the setting turned off): the map back to where it was
        if (prev && !want && now - this.since >= OFF_MS) {
            if (this._send({ cmd: 'cluster', on: String(prev.cluster) }) && this._send({ cmd: 'hud', on: String(prev.hud) })) {
                delete this.cfg.mapHudPrev; this.save();
                this.note('map back: cluster ' + prev.cluster + ', HUD ' + prev.hud);
            }
        }
    }
}

module.exports = { MapHud };
