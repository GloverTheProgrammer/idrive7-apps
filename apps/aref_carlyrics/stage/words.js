'use strict';
/**
 * words.js - the song's real timing from the owner's homelab, for a song its lyrics pack hasn't heard yet.
 *
 * The homelab finds the version that plays (its length), transcribes it and matches the lyrics (lyric_align.py):
 * how late or early this song's lyrics times are (lineShift), where each line it heard well really starts
 * (lineStarts) and each word's moment (wordTimes), all keyed by the lyrics' own line times (l.k). That takes about
 * a minute, so the song's first play gets it partway in (polled every 10 s); it is saved into the song's lyrics file,
 * so every later play has it from the start. Songs the pack already did come with it (lyrics.js entryOf).
 *
 * Config: <data>/translate.json { host, key } (the same key). No file, offline, or no real length yet: nothing sent.
 * Node 8. Never throws out.
 */
const fs = require('fs');
const path = require('path');

const POLL_MS = 10000, GIVE_UP_MS = 6 * 60000, BUSY_MS = 30000, RETRY_MS = 30 * 60000;

class Words {
    constructor(request, log, dataDir, lyricsDir, diskKey) {
        this.request = request; this.log = log; this.lyricsDir = lyricsDir; this.diskKey = diskKey;
        this.cfgFile = path.join(dataDir, 'translate.json');
        this.done = new WeakSet(); this.failed = new Map(); this.busy = null; this.ver = 0;
    }

    cfg() { try { const c = JSON.parse(fs.readFileSync(this.cfgFile, 'utf8')); return c && c.host && c.key ? c : null; } catch (e) { return null; } }

    /** Each frame: the playing song (with its real length) and its lyrics entry. */
    want(track, entry, online) {
        if (!entry || entry.state !== 'synced' || !entry.lines || this.done.has(entry.lines) || this.busy) return;
        if (entry.aligned) { this.done.add(entry.lines); return; }               // the pack's (or a saved) timing
        const key = track.title + '|' + track.artist;
        if (!track.duration || !online || Date.now() - (this.failed.get(key) || 0) < RETRY_MS) return;
        const c = this.cfg();
        if (!c) return;
        this.busy = this._run(c, track, entry, key).catch((e) => { this.failed.set(key, Date.now()); this.log.warn('words: ' + e.message); })
            .then(() => { this.busy = null; });
    }

    async _run(c, track, entry, key) {
        const lines = entry.lines.filter((l) => l.text);
        const body = JSON.stringify({ title: track.title, artist: track.artist, duration: track.duration,
            lines: lines.map((l) => ({ t: Number(l.k || l.t), text: l.text })) });
        const t0 = Date.now();
        this.log.info('words: asking the homelab for "' + track.title + '"');
        while (Date.now() - t0 < GIVE_UP_MS) {
            const res = await this.request('POST', c.host, '/api/lyrics/words', { 'Content-Type': 'application/json', 'X-Lyrics-Key': c.key }, body);
            if (res.status === 429) { await new Promise((ok) => setTimeout(ok, BUSY_MS)); continue; }   // another song first
            if (res.status !== 200) throw new Error('homelab HTTP ' + res.status);
            const r = JSON.parse(res.body.toString('utf8'));
            if (r.done) {
                this.done.add(entry.lines);
                if (!r.ok) { this.failed.set(key, Date.now()); this.log.info('words: none for "' + track.title + '" (' + (r.note || '') + ')'); return; }
                const n = this._apply(entry, r);
                this.log.info('words: "' + track.title + '" ' + (r.note || '') + ', lines ' + (r.lineShift > 0 ? '+' : '') + (r.lineShift || 0) + ' ms, ' + n + ' with word times, in ' + Math.round((Date.now() - t0) / 1000) + ' s');
                this._save(track, r);
                return;
            }
            await new Promise((ok) => setTimeout(ok, POLL_MS));
        }
        throw new Error('not ready in ' + GIVE_UP_MS / 60000 + ' min');
    }

    /** as lyrics.js entryOf does with a file's timing: on the entry's lines (they move while the song plays) */
    _apply(entry, r) {
        const shift = typeof r.lineShift === 'number' && Math.abs(r.lineShift) < 3000 ? r.lineShift : 0, st = r.lineStarts || {}, wt = r.wordTimes || {};
        let prev = -Infinity, n = 0;
        entry.lines.forEach((l) => {
            const k = l.k || String(l.t);
            l.k = k;
            const w = wt[k];
            if (Array.isArray(w) && w.length === l.text.split(' ').filter(Boolean).length) { l.w = w; n++; }
            const real = typeof st[k] === 'number' ? st[k] : Number(k) + shift;
            l.t = Math.max(real, prev + 50);
            prev = l.t;
        });
        entry.aligned = true;
        this.ver++;
        return n;
    }

    _save(track, r) {
        if (!this.lyricsDir) return;
        try {
            const f = path.join(this.lyricsDir, this.diskKey(track) + '.json');
            const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
            rec.wordTimes = r.wordTimes || {}; rec.lineStarts = r.lineStarts || {};
            if (typeof r.lineShift === 'number') rec.lineShift = r.lineShift;
            rec.wordTimesBy = 'homelab live';
            fs.writeFileSync(f + '.tmp', JSON.stringify(rec)); fs.renameSync(f + '.tmp', f);
        } catch (e) { this.log.warn('words: not saved: ' + (e.code || e.message)); }
    }
}

module.exports = { Words };
