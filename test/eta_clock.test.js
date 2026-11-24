'use strict';
// ETA Bar: the arrival time in 24-hour and 12-hour form (route.js arrivalText).
const assert = require('assert');
const R = require('../apps/aref_eta/eta/route');

const at = (h, m) => ({ arrival: { h: h, m: m } });
const cases = [[0, 5, '00:05', '12:05 AM'], [9, 7, '09:07', '9:07 AM'], [12, 30, '12:30', '12:30 PM'],
    [16, 6, '16:06', '4:06 PM'], [23, 59, '23:59', '11:59 PM']];
cases.forEach((c) => {
    assert.strictEqual(R.arrivalText(at(c[0], c[1]), 0, true), c[2]);
    assert.strictEqual(R.arrivalText(at(c[0], c[1]), 0, false), c[3]);
    assert.strictEqual(R.arrivalText(at(c[0], c[1]), 0), c[3]);        // no flag: 12-hour, as before
});
// no arrival from the car: now + time left, in local time
const now = new Date(2026, 10, 24, 15, 25, 0).getTime();
assert.strictEqual(R.arrivalText({ travelSec: 41 * 60 }, now, true), '16:06');
assert.strictEqual(R.arrivalText({ travelSec: 41 * 60 }, now, false), '4:06 PM');
assert.strictEqual(R.arrivalText({}, now, true), null);
console.log('eta clock: ' + (cases.length * 3 + 3) + ' checks passed');
