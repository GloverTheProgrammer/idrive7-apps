'use strict';
/**
 * store.js - what the Store is doing and the car's connection, from the Store's updater (mgu-updater's socket:
 * /dev/shm/mgu-updater/updater.sock, mode 0660 root:tm_oap_app, readable by every app; robertnisipeanu/mgu-store
 * native/mgu-updater/README.md "The socket"). One JSON object per line; the daemon sends its full state on connect
 * and on every change. Read-only: this sends only its hello, never a request.
 *
 *   const s = new Store(log); s.start();
 *   s.job()  -> { title, phase, f (0-1 or null) } while it installs / downloads, else null
 *   s.net()  -> { online, kind ('wifi' / 'usb' ...), name (the Wi-Fi's) } or null
 */
const net = require('net');
const SOCK = process.env.MGU_UPDATER_SOCK || '/dev/shm/mgu-updater/updater.sock';

class Store {
    constructor(log) { this.log = log; this.state = null; this.busy = null; this.sock = null; this.buf = ''; this.timer = null; }

    start() {
        if (this.sock) return;
        const s = net.connect(SOCK);
        this.sock = s;
        s.on('connect', () => { s.write(JSON.stringify({ type: 'hello', progress: true, client: 'aref_hud' }) + '\n'); });
        s.on('data', (d) => {
            this.buf += d.toString('utf8');
            let i;
            while ((i = this.buf.indexOf('\n')) >= 0) {
                const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
                try {
                    const m = JSON.parse(line);
                    if (m.type === 'state') { this.state = m; this.busy = m.busy || null; }
                    else if (m.type === 'progress') this.busy = m.busy || null;
                } catch (e) { /* a partial or odd line */ }
            }
            if (this.buf.length > 1 << 20) this.buf = '';          // a state that never ends: drop it
        });
        const again = () => { this.sock = null; this.buf = ''; clearTimeout(this.timer); this.timer = setTimeout(() => this.start(), 10000); };
        s.on('error', again); s.on('close', again);
    }

    job() {
        const b = this.busy;
        if (!b || !b.id) return null;
        const c = this.state && (this.state.components || []).find((x) => x.id === b.id);
        const f = b.total > 0 && typeof b.progress === 'number' ? Math.max(0, Math.min(1, b.progress / b.total)) : null;
        return { title: (c && c.title) || b.id, phase: String(b.phase || 'working'), f: f };
    }

    net() {
        const u = this.state && this.state.uplink;
        if (!u) return null;
        const d = u.device || {};
        return { online: u.state === 'online', kind: d.kind || '', name: (u.wifi && u.wifi.ssid) || d.name || '' };
    }
}

module.exports = { Store, SOCK };
