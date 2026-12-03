// Tests for dashboard/static/dashboard.js, run with: node --test tests/
//
// The script is written for a browser, so it is loaded into a sandbox with
// just enough of a fake page for it to start: every element is a stand-in that
// accepts any property or call. The tests then call its functions directly.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = path.join(__dirname, '..', 'dashboard', 'static', 'dashboard.js');

// A minimal classList, so class changes can be checked.
function fakeClassList() {
  const set = new Set();
  return {
    add: (...c) => c.forEach(x => set.add(x)),
    remove: (...c) => c.forEach(x => set.delete(x)),
    toggle: (c, on) => ((on === undefined ? !set.has(c) : on) ? set.add(c) : set.delete(c)),
    contains: c => set.has(c),
    toString: () => [...set].join(' '),
  };
}

function standIn() {
  const target = function () { return standIn(); };
  target.classList = fakeClassList();
  return new Proxy(target, {
    get(t, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'then') return undefined;          // not a promise
      if (key === 'firstChild') return null;         // "empty" element
      if (!(key in t)) t[key] = standIn();
      return t[key];
    },
    set(t, key, value) { t[key] = value; return true; },
  });
}

function loadPage() {
  const elements = {};
  const sandbox = {
    console, Intl, Date, Math, JSON, AbortController, performance, URLSearchParams,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    fetch: () => new Promise(() => {}),              // never answers
    document: {
      body: { dataset: { timezone: 'Europe/Berlin' } },
      getElementById: (id) => (elements[id] = elements[id] || standIn()),
      createElement: () => standIn(),
      createElementNS: () => standIn(),
      createTextNode: () => standIn(),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
  sandbox.window = { addEventListener: () => {}, devicePixelRatio: 1 };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SOURCE, 'utf8'), sandbox, { filename: SOURCE });
  return { page: sandbox, elements };
}

function snapshot(overrides = {}) {
  return Object.assign({
    tracking: {
      reference_id: '50505300 (PPS)', stratum: '1', ref_time: 'Thu Nov 26 03:08:29 2026',
      last_offset: '+0.000000124 seconds', rms_offset: '0.000000212 seconds',
      freq_error: '9.797 ppm fast', residual_freq: '+0.000 ppm', skew: '0.007 ppm',
      root_delay: '0.000000001 seconds', root_dispersion: '0.000026874 seconds',
      update_interval: '16.0 seconds', leap_status: 'Normal',
      last_offset_s: 1.24e-7, rms_offset_s: 2.12e-7, frequency_ppm: 9.797, skew_ppm: 0.007,
    },
    sources: [{ state: 'synced', name: 'PPS', stratum: '0', poll: '4', reach: '377',
                last_rx: '9', last_sample_offset: '+12ns', margin: '±101ns' }],
    sourcestats: [{ name: 'PPS', np: '9', nr: '7', span: '125', freq_skew: '0.016',
                    std_dev: '398ns', offset: '-1ns' }],
    clients: [{ host: '192.168.1.20', ntp: '1234', drops: '5', last_query: '17' }],
    serverstats: { ntp_packets_received: '22', ntp_packets_dropped: '0',
                   command_packets_received: '9194', command_packets_dropped: '0',
                   client_log_records: '0' },
    activity: { 'sources online': '5' },
    gps: { available: true, has_fix: true, fix_since: 1000, fix_since_exact: true,
           last_fix: 1090, fix_mode: '3D', sats_used: 5, sats_visible: 16, best_snr: 27,
           hdop: 0.9, pdop: 1.6, alt: 12.5,
           satellites: [{ prn: 5, el: 45, az: 120, ss: 38, used: true }] },
    cpu_cores: [{ core: 'cpu0', usage: 1.5 }, { core: 'cpu3', usage: 0 }],
    pps_irq: { total: 5307 },
    pps_history: [-4.2e-8, 3.1e-8, -1e-9],
    next_leap: '2027-06-28',
    system: { hostname: 'time', ip: '192.168.1.2', uptime: 'up 2 hours',
              temperature: '41.8°C', memory: '3% of 7821MB', loadavg: '0.1 0.1 0.1',
              timestamp: '2026-11-26 05:20:18 UTC', epoch: 1100, isolated_cpus: '3' },
    health: { status: 'OK', issues: [] },
    visitors: { current: 2, total_unique: 196 },
  }, overrides);
}

test('the script loads against an empty page', () => {
  const { page } = loadPage();
  assert.strictEqual(typeof page.render, 'function');
  assert.strictEqual(typeof page.fetchData, 'function');
});

test('esc neutralises markup', () => {
  const { page } = loadPage();
  assert.strictEqual(page.esc('<img src=x onerror="a(1)">'),
                     '&lt;img src=x onerror=&quot;a(1)&quot;&gt;');
  assert.strictEqual(page.esc("it's & more"), 'it&#39;s &amp; more');
  assert.strictEqual(page.esc(null), '');
  assert.strictEqual(page.esc(42), '42');
});

test('formatDuration', () => {
  const { page } = loadPage();
  assert.strictEqual(page.formatDuration(5), '5s');
  assert.strictEqual(page.formatDuration(125), '2m 5s');
  assert.strictEqual(page.formatDuration(3 * 3600 + 12 * 60 + 9), '3h 12m 9s');
  assert.strictEqual(page.formatDuration(2 * 86400 + 3600), '2d 1h 0m');
  assert.strictEqual(page.formatDuration(-1), '—');
  assert.strictEqual(page.formatDuration(null), '—');
});

test('formatSecondsAsHuman picks the unit', () => {
  const { page } = loadPage();
  assert.strictEqual(page.formatSecondsAsHuman(4.2e-8), '42.0 ns');
  assert.strictEqual(page.formatSecondsAsHuman(-3.5e-6), '-3.50 µs');
  assert.strictEqual(page.formatSecondsAsHuman(0.0123), '12.300 ms');
  assert.strictEqual(page.formatSecondsAsHuman(null), '—');
});

test('reachBits draws eight bits from the octal reach value', () => {
  const { page } = loadPage();
  const all = page.reachBits('377');
  assert.strictEqual((all.match(/reach-bit on/g) || []).length, 8);
  const some = page.reachBits('17');                  // 00001111
  assert.strictEqual((some.match(/reach-bit on/g) || []).length, 4);
  assert.strictEqual((some.match(/reach-bit off/g) || []).length, 4);
  assert.strictEqual(page.reachBits('<b>'), '&lt;b&gt;');   // not a number: escaped text
});

test('usableTimeZone falls back to UTC for unknown zones', () => {
  const { page } = loadPage();
  assert.strictEqual(page.usableTimeZone('Europe/Berlin'), 'Europe/Berlin');
  assert.strictEqual(page.usableTimeZone('Not/AZone'), 'UTC');
});

test('offsets are coloured by size and keep their own style', () => {
  const { page, elements } = loadPage();
  const cls = (seconds) => {
    page.colorizeOffset('text', seconds, 'offset-under-test');
    return String(elements['offset-under-test'].classList);
  };
  elements['offset-under-test'] = undefined;
  page.document.getElementById('offset-under-test').classList.add('val');   // the hero style
  assert.strictEqual(cls(1.24e-7), 'val good');          // 124 ns
  assert.strictEqual(cls(-5e-5), 'val warn');            // 50 us, sign ignored
  assert.strictEqual(cls(0.002), 'val bad');             // 2 ms
  assert.strictEqual(elements['offset-under-test'].textContent, 'text');
});

test('device clock offset from round trips to the server', () => {
  const { page } = loadPage();
  // Device sends at 1000 ms and gets the answer at 1040 ms, so the server
  // read its clock at device time 1020 ms. It read 2.520 s: the device is
  // 1500 ms behind (slow).
  const s = page.clockSample(1000, 1040, 2.52);
  assert.strictEqual(Math.round(s.offsetMs), 1500);
  assert.strictEqual(s.uncertaintyMs, 20);
  const best = page.bestSample([{ offsetMs: 9, uncertaintyMs: 30 }, { offsetMs: 7, uncertaintyMs: 4 },
                                { offsetMs: 8, uncertaintyMs: 12 }]);
  assert.strictEqual(best.offsetMs, 7);
  assert.strictEqual(page.bestSample([]), null);
  assert.strictEqual(page.deviceOffsetText(1500, 20), 'your clock is 1.50 s slow (\u00b120 ms)');
  assert.strictEqual(page.deviceOffsetText(-250, 10), 'your clock is 250 ms fast (\u00b120 ms)');
  assert.strictEqual(page.deviceOffsetText(3, 12), 'your clock is right (to within 20 ms)');
  assert.strictEqual(page.deviceOffsetText(-15, 2), 'your clock is right (to within 20 ms)');
  assert.strictEqual(page.deviceOffsetText(null, null), 'could not compare with your clock');
  assert.strictEqual(page.deviceOffsetText(-7260000, 30), 'your clock is 2h 1m 0s fast (\u00b130 ms)');
});

test('a selected source that stopped answering is shown as silent', () => {
  const { page } = loadPage();
  assert.strictEqual(page.displayState({ state: 'synced', reach: '0' }), 'silent');
  assert.strictEqual(page.displayState({ state: 'synced', reach: '377' }), 'synced');
  assert.strictEqual(page.displayState({ state: 'not combined', reach: '0' }), 'not combined');
  assert.strictEqual(page.secondsText(2.16328e-4), '216.33 \u00b5s');
  assert.strictEqual(page.secondsText(null, '0.1 seconds'), '0.1 seconds');
});

test('fun facts work from numbers and survive a missing offset', () => {
  const { page } = loadPage();
  const withOffset = snapshot();
  for (let i = 0; i < 200; i++) {
    const fact = page.generateFunFact(withOffset);
    assert.ok(!/NaN|undefined|Infinity/.test(fact), fact);
  }
  const unknown = snapshot();
  unknown.tracking = { last_offset: '\u2014', stratum: '\u2014' };   // chrony down
  for (let i = 0; i < 200; i++) {
    const fact = page.generateFunFact(unknown);
    assert.ok(!/NaN|undefined|Infinity/.test(fact), fact);
  }
});

test('render fills the tables and escapes what remote hosts control', () => {
  const { page, elements } = loadPage();
  const data = snapshot({
    sources: [{ state: 'not combined', name: '<img src=x onerror=alert(1)>', stratum: '2',
                poll: '6', reach: '377', last_rx: '12', last_sample_offset: '+1ms',
                margin: '±20ms' }],
  });
  page.render(data);
  const rows = elements['sources-body'].innerHTML;
  assert.ok(rows.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!rows.includes('<img'));
  assert.ok(rows.includes('state-not-combined'));
  assert.ok(elements['clients-body'].innerHTML.includes('192.168.1.20'));
  assert.strictEqual(elements['status-text'].textContent, 'OK: synced and serving time');
  assert.strictEqual(elements['tx-indicator'].textContent, 'Serving time');
  assert.strictEqual(elements['clients-note'].hidden, true);
});

test('render shows faults, lost fixes and the public-viewer note', () => {
  const { page, elements } = loadPage();
  page.render(snapshot({
    health: { status: 'FAULT', issues: ['No synced source'] },
    gps: { available: true, has_fix: false, fix_since: null, fix_since_exact: false,
           last_fix: 800, fix_mode: 'no fix', sats_used: 0, sats_visible: 0, satellites: [] },
    redacted: true,
  }));
  assert.strictEqual(elements['tx-indicator'].textContent, 'Not synced');
  assert.strictEqual(elements['status-issues'].textContent, 'No synced source');
  assert.match(elements['g-fix-age'].textContent, /^no fix for 5m/);   // epoch 1100 - 800
  assert.strictEqual(elements['clients-note'].hidden, false);
  assert.strictEqual(elements['g-pos'].textContent, 'Hidden for public viewers');
});

test('clock decimals go as far as the error bound, bright as far as the round trip', () => {
  const { page } = loadPage();
  assert.strictEqual(page.decimalsFor(85e-9, 3), 7);     // +/-85 ns: the 100 ns place
  assert.strictEqual(page.decimalsFor(100e-9, 3), 7);
  assert.strictEqual(page.decimalsFor(250e-9, 3), 6);    // +/-250 ns: microseconds
  assert.strictEqual(page.decimalsFor(2e-3, 3), 2);
  assert.strictEqual(page.decimalsFor(0.5, 3), 0);
  assert.strictEqual(page.decimalsFor(5, 3), 0);
  assert.strictEqual(page.decimalsFor(1e-12, 3), 9);     // never past nanoseconds
  assert.strictEqual(page.decimalsFor(null, 3), 3);      // unknown: as before
  assert.strictEqual(page.decimalsFor(0, 3), 3);

  let n = 0;
  const spin = () => (n++ % 10);
  // Server good to 100 ns, browser within 2 ms: 2 bright, 1 dim, 4 spinning.
  assert.deepStrictEqual({ ...page.clockDecimals(47, 7, 2, spin) },
                         { bright: '.04', dim: '7', fine: '012\u20093' });
  n = 0;
  assert.deepStrictEqual({ ...page.clockDecimals(347, 9, 3, spin) },
                         { bright: '.347', dim: '', fine: '012\u2009345' });
  // The spread comes from the source the server follows, and only while it answers.
  const pps = { state: 'synced', name: 'PPS', reach: '377' };
  const stats = [{ name: 'NMEA', std_dev_s: 1.2e-3 }, { name: 'PPS', std_dev_s: 5.2e-8 }];
  assert.strictEqual(page.clockSpread([{ state: 'unusable', name: 'NMEA', reach: '377' }, pps], stats), 5.2e-8);
  assert.strictEqual(page.decimalsFor(page.clockSpread([pps], stats), 3), 7);
  assert.strictEqual(page.clockSpread([{ ...pps, reach: '0' }], stats), null);
  assert.strictEqual(page.clockSpread([pps], [{ name: 'PPS', std_dev: '52ns' }]), null);
  assert.strictEqual(page.clockSpread([], []), null);
  // Before the first sync nothing is known; a coarse server shows fewer places.
  assert.deepStrictEqual({ ...page.clockDecimals(347, 3, 0, spin) }, { bright: '.', dim: '347', fine: '' });
  assert.deepStrictEqual({ ...page.clockDecimals(347, 2, 3, spin) }, { bright: '.34', dim: '', fine: '' });
  assert.deepStrictEqual({ ...page.clockDecimals(347, 0, 3, spin) }, { bright: '', dim: '', fine: '' });
});

test('position: hemispheres, no fix, and hidden from public viewers', () => {
  const { page } = loadPage();
  assert.strictEqual(page.positionText({ has_fix: true, lat: 37.4219999, lon: -122.0840575 }, false),
                     '37.42200\u00B0 N, 122.08406\u00B0 W');
  assert.strictEqual(page.positionText({ has_fix: true, lat: -33.8688, lon: 151.2093 }, false),
                     '33.86880\u00B0 S, 151.20930\u00B0 E');
  assert.strictEqual(page.positionText({ has_fix: false, lat: 37.4, lon: -122.1 }, false), '\u2014');
  assert.strictEqual(page.positionText({ has_fix: true, lat: null, lon: null }, false), '\u2014');
  assert.strictEqual(page.positionText({ has_fix: true, lat: 37.4, lon: -122.1 }, true),
                     'Hidden for public viewers');
});

test('time since lock counts from the server record', () => {
  const { page, elements } = loadPage();
  page.render(snapshot());                             // locked since 1000, now 1100
  assert.match(elements['g-fix-age'].textContent, /^1m 4\ds$/);
  const unknownStart = snapshot();
  unknownStart.gps.fix_since_exact = false;
  page.render(unknownStart);
  assert.match(elements['g-fix-age'].textContent, /^> 1m 4\ds$/);
});

test('history charts scale robustly and break lines at gaps', () => {
  const { page } = loadPage();
  const spiky = Array.from({ length: 100 }, (_, i) => (i === 50 ? 1000 : i % 2));
  const plain = page.seriesRange([spiky], false);
  const robust = page.seriesRange([spiky], true);
  assert.ok(plain[1] > 1000);            // the spike sets the scale...
  assert.ok(robust[1] < 2);              // ...unless the axis is robust
  assert.strictEqual(page.seriesRange([[null, null]], true), null);
  const d = page.linePath([1, 2, null, 3, 4], 100, 50, 0, 5, 0);
  assert.strictEqual((d.match(/M/g) || []).length, 2);   // two segments, not one
  assert.deepStrictEqual([...page.minMax([3, null, -1, 7])], [-1, 7]);
  assert.strictEqual(page.minMax([null]), null);
});

test('link, expiry and GPS-lost display', () => {
  const { page, elements } = loadPage();
  assert.strictEqual(page.linkText({ kind: 'Wi-Fi', signal_dbm: -38 }), 'Wi-Fi -38 dBm');
  assert.strictEqual(page.linkText({ kind: 'Ethernet', signal_dbm: null }), 'Ethernet');
  assert.strictEqual(page.linkText(null), '—');

  page.setExpiry('exp', { expires: '2027-01-28', days: 63 }, 'none', 21);
  assert.strictEqual(elements.exp.textContent, '2027-01-28 (63 d)');
  assert.strictEqual(elements.exp.className, 'stat-val good');
  page.setExpiry('exp', { expires: '2026-12-10', days: 14 }, 'none', 21);
  assert.strictEqual(elements.exp.className, 'stat-val warn');
  page.setExpiry('exp', { expires: '2026-11-01', days: -25 }, 'none', 21);
  assert.strictEqual(elements.exp.textContent, '2026-11-01 (expired)');

  page.renderHoldover({ on_gps: true }, 1000);
  assert.strictEqual(elements['holdover-banner'].hidden, true);
  page.renderHoldover({ on_gps: false, since: 900, since_exact: true, last_on_gps: 880,
                        reference: 'A29FC87B (162.159.200.123)', error_bound_s: 0.013 }, 1000);
  assert.strictEqual(elements['holdover-banner'].hidden, false);
  assert.match(elements['holdover-text'].textContent, /on internet time/);
  assert.match(elements['holdover-detail'].textContent, /last on GPS 2m 0s ago.*162\.159\.200\.123.*±13\.000 ms/);
  page.renderHoldover({ on_gps: false, since: 900, since_exact: false, last_on_gps: null,
                        reference: '7F7F0101 ()', error_bound_s: null }, 1000);
  assert.match(elements['holdover-text'].textContent, /free-running/);
  assert.match(elements['holdover-detail'].textContent, /^over 1m 40s without GPS$/);
});

test('signal bars: one per satellite, sorted, classed by use and strength', () => {
  const { page } = loadPage();
  const html = page.satBarsHtml([
    { prn: 27, ss: 20, used: true }, { prn: 4, ss: 30, used: false },
    { prn: 9, ss: 0, used: false }, { prn: 16, ss: 14, used: false },
  ]);
  const order = [...html.matchAll(/sat-prn">(\d+)</g)].map(m => Number(m[1]));
  assert.deepStrictEqual(order, [4, 9, 16, 27]);
  assert.match(html, /sat-bar heard" title="Satellite 4: 30 dB-Hz"/);
  assert.match(html, /sat-bar silent" title="Satellite 9: no signal"/);
  assert.match(html, /sat-bar weak" title="Satellite 16: 14 dB-Hz"/);
  assert.match(html, /sat-bar used" title="Satellite 27: 20 dB-Hz, used in the fix"/);
  assert.match(page.satBarsHtml([]), /no satellites listed/);
  assert.match(page.satBarsHtml([{ prn: '<b>', ss: 30 }]), /&lt;b&gt;/);
});

test('sky map verdicts and blocked directions', () => {
  const { page } = loadPage();
  assert.strictEqual(page.skyCellClass({ passes: 10, heard_pct: 0 }), 'unknown');
  assert.strictEqual(page.skyCellClass({ passes: 100, heard_pct: 5 }), 'blocked');
  assert.strictEqual(page.skyCellClass({ passes: 100, heard_pct: 90, mean_snr: 20 }), 'weak');
  assert.strictEqual(page.skyCellClass({ passes: 100, heard_pct: 90, mean_snr: 38 }), 'good');
  const cells = [];
  for (let az = 0; az < 360; az += 10) {
    for (let el = 10; el < 90; el += 10) {
      // Low sky blocked towards W and NW; high sky clear everywhere.
      const blocked = az >= 250 && az < 320 && el < 45;
      cells.push({ az, el, passes: 200, heard_pct: blocked ? 2 : 95, mean_snr: 35 });
    }
  }
  assert.deepStrictEqual([...page.blockedDirections(cells)], ['W', 'NW']);
});

test('offset bars place offsets on a powers-of-ten scale', () => {
  const { page } = loadPage();
  assert.strictEqual(page.offsetPosition(0), 50);
  assert.strictEqual(page.offsetPosition(1e-9), 50);
  assert.strictEqual(page.offsetPosition(1e-1), 100);       // 100 ms: the right edge
  assert.strictEqual(page.offsetPosition(-1e-1), 0);
  assert.strictEqual(page.offsetPosition(1e-5), 75);        // 10 us: half way out
  assert.ok(page.offsetPosition(5) <= 100);                 // beyond the scale: clamped
  assert.match(page.offsetBar(1.2e-8, 1e-7), /dot good/);
  // 2 ms off with a 20 ms margin agrees; with a 300 us margin it does not.
  assert.match(page.offsetBar(-0.002, 0.02), /dot good/);
  assert.match(page.offsetBar(-0.002, 0.0003), /dot bad/);
  assert.strictEqual(page.offsetBar(null), '');
});

test('clients are sorted by last request and localhost is left out', () => {
  const { page } = loadPage();
  const view = page.clientsView([
    { host: '127.0.0.1', last_s: 1 }, { host: '10.0.0.5', last_s: 900 },
    { host: '10.0.0.6', last_s: 30 }, { host: '10.0.0.7', last_s: 7200 }, { host: '::1', last_s: 2 },
  ]);
  assert.deepStrictEqual(view.sorted.map(c => c.host), ['10.0.0.6', '10.0.0.5', '10.0.0.7']);
  assert.strictEqual(view.total, 3);
  assert.strictEqual(view.recent, 2);
});

test('history starts at the first sample and labels time in the server zone', () => {
  const { page } = loadPage();
  assert.strictEqual(page.firstDataIndex([[null, null, 3, 4], [null, 1, null, null]]), 1);
  assert.strictEqual(page.firstDataIndex([[null], [null]]), -1);
  // 12:00 UTC is 13:00 in Berlin (the test page's zone) in winter.
  assert.strictEqual(page.timeLabel(Date.UTC(2026, 10, 26, 12, 0) / 1000, 3600), '13:00');
  assert.strictEqual(page.timeLabel(Date.UTC(2026, 10, 26, 12, 0) / 1000, 7 * 86400), 'Nov 26');
});

test('theme: only light and dark are choices, anything else follows the device', () => {
  const { page } = loadPage();
  assert.strictEqual(page.themeChoice('light'), 'light');
  assert.strictEqual(page.themeChoice('dark'), 'dark');
  for (const stored of [null, undefined, '', 'auto', 'sepia']) {
    assert.strictEqual(page.themeChoice(stored), 'auto');
  }
  // Drawings take their colours from the theme; every one has a fallback.
  const colours = page.palette();
  for (const name of ['accent', 'ok', 'warn', 'alert', 'bad', 'series1', 'series2', 'series3',
                      'text', 'muted', 'grid', 'surface']) {
    assert.ok(colours[name], name);
  }
});

test('health ratings: green, yellow, red only where there is a line to draw', () => {
  const { page } = loadPage();
  // Lower is better (HDOP: 2 and 5).
  assert.deepStrictEqual([0.9, 2, 3.1, 5, 7].map(v => page.rate(v, 2, 5)),
    ['good', 'good', 'warn', 'warn', 'bad']);
  // Higher is better (signal: 35 and 25).
  assert.deepStrictEqual([42, 35, 30, 25, 12].map(v => page.rate(v, 35, 25)),
    ['good', 'good', 'warn', 'warn', 'bad']);
  // Nothing to rate: no colour.
  for (const v of [null, undefined, NaN, '3']) assert.strictEqual(page.rate(v, 2, 5), '');

  assert.deepStrictEqual(['1', '2', '3', '0', '16', '\u2014'].map(page.rateStratum),
    ['good', 'warn', 'warn', 'bad', 'bad', 'bad']);
  assert.strictEqual(page.rateStratum(undefined), '');
  assert.deepStrictEqual(['3D', '2D', 'No Fix', ''].map(page.rateFix), ['good', 'warn', 'bad', '']);
  assert.deepStrictEqual([1e-7, -5e-5, 0.002, null].map(page.rateOffset), ['good', 'warn', 'bad', '']);

  // Sources: the GPS pulse 100 ns off is good whatever its margin; an internet
  // source 2 ms off is good if its own margin is 20 ms, not if it is 300 us.
  assert.strictEqual(page.rateAgreement(-1e-7, 3.8e-8), 'good');
  assert.strictEqual(page.rateAgreement(0.002, 0.02), 'good');
  assert.strictEqual(page.rateAgreement(0.002, 0.001), 'warn');
  assert.strictEqual(page.rateAgreement(0.002, 0.0003), 'bad');
  assert.strictEqual(page.rateAgreement(undefined, 0.02), '');
});

test('render rates the statistics it shows', () => {
  const { page, elements } = loadPage();
  const cls = id => String(elements[id].classList);
  page.render(snapshot());
  assert.strictEqual(cls('h-stratum'), 'good');
  assert.strictEqual(elements['h-stratum'].title, 'Good');
  const worse = snapshot();
  worse.tracking.stratum = '3';
  worse.tracking.skew_ppm = 4;
  worse.gps = Object.assign({}, worse.gps, { fix_mode: '2D', sats_used: 3, best_snr: 28, hdop: 6.2, pdop: 2 });
  worse.system = Object.assign({}, worse.system, { temperature_c: 83, memory: '85.0% of 7821MB', loadavg: '0.10 0.20 0.30' });
  page.render(worse);
  assert.strictEqual(cls('h-stratum'), 'warn');
  assert.strictEqual(elements['h-stratum'].title, 'Marginal');
  assert.strictEqual(cls('h-skew'), 'bad');
  assert.strictEqual(cls('g-fix'), 'warn');
  assert.strictEqual(cls('g-sats'), 'bad');
  assert.strictEqual(cls('g-snr'), 'warn');
  assert.strictEqual(cls('g-hdop'), 'bad');
  assert.strictEqual(cls('g-pdop'), 'good');
  assert.strictEqual(cls('s-temp'), 'bad');
  assert.strictEqual(cls('s-mem'), 'warn');
  assert.strictEqual(cls('s-load'), 'good');
});

test('every colour the script asks for is one the palette has', () => {
  // A drawing given a colour name the palette lacks is drawn with no colour:
  // the line is simply not there.
  const { page } = loadPage();
  const source = fs.readFileSync(SOURCE, 'utf8');
  const have = Object.keys(page.palette());
  const asked = new Set([...source.matchAll(/\b(?:colours|palette\(\))\.([A-Za-z0-9_]+)/g)].map(m => m[1]));
  assert.ok(asked.size > 5);
  assert.deepStrictEqual([...asked].filter(name => !have.includes(name)), []);
});

test('satellites: where each view puts them', () => {
  const { page } = loadPage();
  const sat = { el: 30, az: 90, ground: [10, -120] };
  // Sky: straight up is the centre, the horizon the edge, evenly spaced.
  const sky = page.skyFrame('sky', 400, 360);
  assert.deepStrictEqual({ ...page.skyPoint(sky, { el: 90, az: 0 }) }, { x: 200, y: 180 });
  const east = page.skyPoint(sky, sat);
  assert.ok(Math.abs(east.x - (200 + sky.r * 2 / 3)) < 1e-9 && Math.abs(east.y - 180) < 1e-9);
  assert.ok(Math.abs(page.skyPoint(sky, { el: 0, az: 180 }).y - (180 + sky.r)) < 1e-9);
  // Horizon: north at both edges, south in the middle, the ground at the bottom.
  const hz = page.skyFrame('horizon', 400, 360);
  assert.strictEqual(page.skyPoint(hz, { el: 0, az: 0 }).x, hz.x0);
  assert.strictEqual(page.skyPoint(hz, { el: 0, az: 180 }).x, hz.x0 + hz.pw / 2);
  assert.strictEqual(page.skyPoint(hz, { el: 0, az: 0 }).y, hz.y0 + hz.ph);
  assert.strictEqual(page.skyPoint(hz, { el: 90, az: 0 }).y, hz.y0);
  assert.strictEqual(page.skyPoint(hz, { el: 10, az: 360 }).x, hz.x0);          // 360 is north again
  // World: a globe seen from above its centre, as large as fits.
  const world = page.skyFrame('world', 400, 360);
  assert.deepStrictEqual([world.cx, world.cy, world.r], [200, 180, 168]);
  world.centre = [10, -120];
  assert.deepStrictEqual({ ...page.skyPoint(world, sat) }, { x: 200, y: 180 });   // straight below: the middle
  const northOf = page.skyPoint(world, { ground: [40, -120] });
  assert.ok(Math.abs(northOf.x - 200) < 1e-9 && Math.abs(northOf.y - (180 - 168 * 0.5)) < 1e-9);   // 30 degrees north: half way up
  assert.ok(page.skyPoint(world, { ground: [10, -60] }).x > 200);                 // east is to the right
  assert.strictEqual(page.skyPoint(world, { ground: [-10, 60] }), null);          // the far side cannot be seen
  // A place on the globe's face and the point it is drawn at go both ways.
  const there = page.globePoint([34, -118], 51.5, -0.1);
  const back = page.globePlace([34, -118], there.x, there.y);
  assert.ok(there.front && Math.abs(back[0] - 51.5) < 1e-9 && Math.abs(back[1] - (-0.1)) < 1e-9);
  assert.strictEqual(page.globePlace([34, -118], 0.8, 0.8), null);                // off the disc
  // Each view shows only what it can place.
  assert.strictEqual(page.skyPoint(world, { el: 30, az: 90 }), null);
  assert.strictEqual(page.skyPoint(sky, { ground: [10, -120] }), null);
});

test('satellites: trails break at gaps and where the line would jump across', () => {
  const { page } = loadPage();
  const hz = page.skyFrame('horizon', 400, 360);
  // Passing north: bearing 350 then 10 would draw a line across the whole strip.
  const north = [[0, 40, 340], [120, 40, 350], [240, 40, 10], [360, 40, 20]];
  assert.deepStrictEqual([...page.trailRuns(north, hz).map(r => r.length)], [2, 2]);
  // In the dome view the same pass is one unbroken line.
  assert.deepStrictEqual([...page.trailRuns(north, page.skyFrame('sky', 400, 360)).map(r => r.length)], [4]);
  // Out of sight for ten minutes: two lines, not one across the gap.
  const gap = [[0, 10, 100], [120, 11, 101], [900, 20, 110], [1020, 21, 111]];
  assert.deepStrictEqual([...page.trailRuns(gap, hz).map(r => r.length)], [2, 2]);
  // The globe has no edge to jump across at the date line; a trail ends
  // where the satellite goes round the back, and it needs ground points.
  const world = page.skyFrame('world', 400, 360);
  world.centre = [10, 175];
  const dateline = [[0, 40, 0, 10, 170], [120, 40, 0, 10, 178], [240, 40, 0, 10, -175], [360, 40, 0, 10, -60]];
  assert.deepStrictEqual([...page.trailRuns(dateline, world).map(r => r.length)], [3]);
  assert.deepStrictEqual([...page.trailRuns(north, world)], []);
});

test('satellites: shapes, numbers and picking', () => {
  const { page } = loadPage();
  // GPS and unknown systems are circles; the others have corners.
  assert.strictEqual(page.shapeCorners('GPS', 0, 0, 5), null);
  assert.strictEqual(page.shapeCorners('other', 0, 0, 5), null);
  assert.strictEqual(page.shapeCorners('Galileo', 0, 0, 5).length, 3);
  assert.strictEqual(page.shapeCorners('GLONASS', 0, 0, 5).length, 4);
  assert.strictEqual(page.shapeCorners('QZSS', 0, 0, 5).length, 6);
  const up = page.shapeCorners('Galileo', 10, 10, 5)[0];
  const down = page.shapeCorners('SBAS', 10, 10, 5)[0];
  assert.ok(up[1] < 10 && down[1] > 10);                 // one points up, one down

  // Two marks side by side: the first takes the spot below, and no number is
  // drawn over a mark or another number.
  const marks = [{ id: 'a', x: 100, y: 100, r: 5, text: '12' }, { id: 'b', x: 104, y: 112, r: 5, text: '7' },
                 { id: 'c', x: 300, y: 100, r: 5, text: '31' }];
  const placed = page.placeLabels(marks);
  assert.deepStrictEqual({ ...placed.c }, { x: 300, y: 113.5 });        // room below: goes there
  assert.ok(placed.a && placed.a.y < 100);                              // b is below it: goes above
  assert.ok(placed.b);
  const crowd = Array.from({ length: 30 }, (_, i) => ({ id: String(i), x: 100 + (i % 6) * 4, y: 100 + Math.floor(i / 6) * 4, r: 5, text: '88' }));
  assert.ok(Object.keys(page.placeLabels(crowd)).length < 30);          // no room for all: some go without

  assert.strictEqual(page.nearestMark(marks, 103, 103), 'a');
  assert.strictEqual(page.nearestMark(marks, 200, 200), null);

  // The legend counts each system, GPS first, augmentation satellites last.
  const items = page.skyLegendItems([
    { gnss: 'SBAS', used: false }, { gnss: 'GPS', used: true }, { gnss: 'GPS', used: false },
    { gnss: 'Galileo', used: true }, { gnss: 'other', used: false }]);
  assert.deepStrictEqual([...items].map(i => `${i.name} ${i.used}/${i.seen}`),
    ['GPS 1/2', 'Galileo 1/1', 'SBAS 0/1', 'Other 0/1']);

  // Bars are grouped by system and carry the number the picture is linked by.
  const html = page.satBarsHtml([{ prn: 301, gnss: 'Galileo', ss: 30 }, { prn: 46, gnss: 'SBAS', ss: 0 }, { prn: 9, gnss: 'GPS', ss: 40, used: true }]);
  assert.deepStrictEqual([...html.matchAll(/data-prn="(\d+)"/g)].map(m => m[1]), ['9', '301', '46']);
  assert.match(html, /title="Satellite 9 \(GPS\): 40 dB-Hz, used in the fix"/);
  assert.match(page.satDescription({ prn: 9, gnss: 'GPS', ss: 40.2, used: true, el: 33.6, az: 211.2 }),
    /^GPS 9\nused in the fix \u00b7 40 dB-Hz\n34\u00b0 up \u00b7 bearing 211\u00b0$/);
});

test('satellite names: the spacecraft behind a number', () => {
  const { page } = loadPage();
  // gpsd's numbers, as each system's own.
  assert.strictEqual(page.satelliteNumber('GPS', 13), 13);
  assert.strictEqual(page.satelliteNumber('SBAS', 46), 133);
  assert.strictEqual(page.satelliteNumber('SBAS', 133), 133);
  assert.strictEqual(page.satelliteNumber('QZSS', 194), 194);
  assert.strictEqual(page.satelliteNumber('BeiDou', 419), 19);
  assert.strictEqual(page.satelliteNumber('BeiDou', 219), 19);
  assert.strictEqual(page.satelliteNumber('Galileo', 311), 11);
  assert.strictEqual(page.satelliteNumber('GLONASS', 70), 6);

  const now = Date.UTC(2026, 11, 3);
  assert.strictEqual(page.launchLine('2017-05-18', now), 'launched May 2017 \u00b7 9 years ago');
  assert.strictEqual(page.launchLine('2025-12-01', now), 'launched Dec 2025 \u00b7 1 year ago');
  assert.strictEqual(page.launchLine('2026-04-21', now), 'launched Apr 2026 \u00b7 7 months ago');
  assert.strictEqual(page.launchLine('2026-11-20', now), 'launched Nov 2026 \u00b7 this month');
  assert.strictEqual(page.launchLine('', now), null);

  const table = { checked: '2026-12-03', satellites: {
    GPS: { 1: { name: 'GPS III-7', called: 'Sally Ride', launched: '2024-12-17' }, 22: { name: 'GPS IIR-5' } },
    SBAS: { 133: { name: 'SES-15', service: 'WAAS', launched: '2017-05-18' } } } };
  const lines = sat => [...page.spacecraftLines(table, sat, now)];
  assert.deepStrictEqual(lines({ prn: 1, gnss: 'GPS' }), ['GPS III-7 \u201cSally Ride\u201d', 'launched Dec 2024 \u00b7 1 year ago']);
  assert.deepStrictEqual(lines({ prn: 22, gnss: 'GPS' }), ['GPS IIR-5']);
  assert.deepStrictEqual(lines({ prn: 46, gnss: 'SBAS' }), ['SES-15 \u00b7 WAAS 133', 'launched May 2017 \u00b7 9 years ago']);
  // A number the table lacks is said, with the table's date; a system it lacks is not.
  assert.deepStrictEqual(lines({ prn: 51, gnss: 'SBAS' }), ['no name on record (names checked 2026-12-03)']);
  assert.deepStrictEqual(lines({ prn: 311, gnss: 'Galileo' }), []);
  assert.deepStrictEqual([...page.spacecraftLines(null, { prn: 1, gnss: 'GPS' }, now)], []);
  assert.deepStrictEqual([...page.spacecraftLines({}, { prn: 1, gnss: 'GPS' }, now)], []);

  assert.strictEqual(page.satDescription({ prn: 1, gnss: 'GPS', ss: 40.2, used: true, el: 33.6, az: 211.2 }, table, now),
    'GPS 1\nGPS III-7 \u201cSally Ride\u201d\nlaunched Dec 2024 \u00b7 1 year ago\nused in the fix \u00b7 40 dB-Hz\n34\u00b0 up \u00b7 bearing 211\u00b0');
});

test('globe from the pictures: day, twilight, night', () => {
  const { page } = loadPage();
  // All day from 6 degrees up, all night from 6 degrees below, even between.
  assert.strictEqual(page.dayShare(0.5), 1);
  assert.strictEqual(page.dayShare(0.1), 1);
  assert.strictEqual(page.dayShare(-0.1), 0);
  assert.strictEqual(page.dayShare(-0.7), 0);
  assert.strictEqual(page.dayShare(0), 0.5);
  assert.ok(page.dayShare(0.05) > 0.5 && page.dayShare(0.05) < 1);

  // A map's pixel for a place: longitude across from 180 W, latitude down from the north pole.
  const map = { w: 360, h: 180 };
  assert.strictEqual(page.mapIndex(map, 89.5, -179.5), 0);
  assert.strictEqual(page.mapIndex(map, 89.5, -178.5), 4);
  assert.strictEqual(page.mapIndex(map, 0.5, 0.5), (89 * 360 + 180) * 4);
  assert.strictEqual(page.mapIndex(map, -90, 180), (179 * 360 + 359) * 4);   // the last pixel, not past it

  // The sun's height worked out along the view's axes is the same as from each place's latitude and longitude.
  const rad = Math.PI / 180;
  for (const [centre, sun] of [[[35, -120], [-22, 40]], [[-60, 10], [23, -170]], [[0, 0], [0, 90]]]) {
    const [sx, sy, sz] = page.sunInView(centre, sun);
    for (const [x, y] of [[0, 0], [0.5, 0.3], [-0.7, 0.6], [0.1, -0.95]]) {
      const [lat, lon] = page.globePlace(centre, x, y);
      const direct = Math.sin(lat * rad) * Math.sin(sun[0] * rad)
        + Math.cos(lat * rad) * Math.cos(sun[0] * rad) * Math.cos((lon - sun[1]) * rad);
      assert.ok(Math.abs(x * sx + y * sy + Math.sqrt(1 - x * x - y * y) * sz - direct) < 1e-9);
    }
  }
});

test('sun: overhead point and direction from the antenna', () => {
  const { page } = loadPage();
  // The March equinox of 2026 (20 March, 14:46 UTC): the sun is over the equator.
  const [lat, lon] = page.subsolarPoint(Date.UTC(2026, 2, 20, 14, 46));
  assert.ok(Math.abs(lat) < 0.3, `declination ${lat}`);
  assert.ok(Math.abs(lon - (-39.6)) < 1.5, `longitude ${lon}`);        // 12:00 minus 14:46, less 7.4 min
  // The June solstice: 23.4 degrees north. At 12:00 UTC it is near Greenwich's meridian.
  const june = page.subsolarPoint(Date.UTC(2026, 5, 21, 12, 0));
  assert.ok(Math.abs(june[0] - 23.44) < 0.1 && Math.abs(june[1]) < 1.5);
  // Seen from right under it the sun is overhead; a quarter of the way round, on the horizon.
  assert.ok(page.directionTo([10, 20], [10, 20]).el > 89.99);
  const east = page.directionTo([0, 0], [0, 90]);
  assert.ok(Math.abs(east.el) < 1e-6 && Math.abs(east.az - 90) < 1e-6);
  const north = page.directionTo([40, -100], [60, -100]);
  assert.ok(Math.abs(north.el - 70) < 1e-6 && Math.abs(north.az) < 1e-6);
  assert.deepStrictEqual([...page.hexRgb('#1f5fc4')], [31, 95, 196]);
  assert.deepStrictEqual([...page.hexRgb('rgba(1,2,3,0.5)')], [128, 128, 128]);
});

test('sky forecast: yesterday moved on by a sidereal day', () => {
  const { page } = loadPage();
  const used = Array.from({ length: 360 }, (_, i) => 8 + (i === 100 ? -3 : 0) + (i === 200 ? 4 : 0));
  const forecast = page.skyForecast({ start: 1000, step: 240, fields: { sats_used: used } });
  assert.strictEqual(forecast.times[0], 1000 + 120 + 86164);
  assert.deepStrictEqual({ ...forecast.low }, { value: 5, at: 1000 + 100.5 * 240 + 86164 });
  assert.strictEqual(forecast.high.value, 12);
  assert.strictEqual(page.skyForecast({ start: 0, step: 240, fields: { sats_used: [8, null, 9] } }), null);
  assert.strictEqual(page.skyForecast(null), null);
});

test('replay: where satellites were, and their tails then', () => {
  const { page } = loadPage();
  const sats = [
    { prn: 7, gnss: 'GPS', points: [[1000, 40, 180, 38, 1, -3.2, -122.2], [1240, 41, 181, 0, 0, -3.0, -122.0]] },
    { prn: 9, gnss: 'GPS', points: [[100, 10, 20, 30, 1]] }];
  const at = page.replaySatsAt(sats, 1100);
  assert.strictEqual(at.length, 1);                                // 9 was last seen too long before
  assert.deepStrictEqual({ ...at[0], ground: [...at[0].ground] },
    { prn: 7, gnss: 'GPS', el: 40, az: 180, ss: 38, used: true, ground: [-3.2, -122.2] });
  assert.strictEqual(page.replaySatsAt(sats, 1300)[0].used, false);
  assert.strictEqual(page.replaySatsAt(sats, 900).length, 0);       // before its first point
  assert.strictEqual(page.replaySatsAt(sats, 150)[0].ground, undefined);
  assert.deepStrictEqual(page.replayTail(sats[0].points, 1100).map(p => [...p]), [[1000, 40, 180, -3.2, -122.2]]);
  assert.strictEqual(page.replayTail(sats[0].points, 1240 + 7300).length, 0);
  // The slider covers what is recorded: from the oldest point, a day back at most.
  assert.deepStrictEqual({ ...page.replaySpan(sats, 2000) }, { start: 100, end: 2000 });
  assert.deepStrictEqual({ ...page.replaySpan(sats, 100 + 3 * 86400) }, { start: 100 + 2 * 86400, end: 100 + 3 * 86400 });
  assert.deepStrictEqual({ ...page.replaySpan([], 2000) }, { start: 2000, end: 2000 });
  // The label has no seconds: they would change its width at every step.
  assert.strictEqual(page.hoursAndMinutes(7 * 3600 + 21 * 60 + 4), '7h 21m');
  assert.strictEqual(page.hoursAndMinutes(3600), '1h 0m');
  assert.strictEqual(page.hoursAndMinutes(59 * 60 + 20), '59m');
  assert.strictEqual(page.hoursAndMinutes(-5), '0m');
});

test('time scales, GPS week rollover and the antenna score line', () => {
  const { page } = loadPage();
  const ms = Date.UTC(2026, 11, 1, 17, 0, 0);
  const scales = Object.fromEntries([...page.timeScales(ms, 37)].map(s => [s.name, s]));
  assert.strictEqual(scales.UTC.value, '17:00:00');
  assert.strictEqual(scales.TAI.value, '17:00:37');
  assert.strictEqual(scales['GPS time'].value, '17:00:18');
  assert.strictEqual(scales['GPS week'].value, '2447');             // 1 Dec 2026 is in GPS week 2447
  assert.strictEqual(scales['Unix time'].value, String(ms / 1000));
  assert.strictEqual(scales['Modified Julian date'].value, '61375.70833');
  assert.strictEqual(scales['Day of year'].value, '335');
  assert.strictEqual(page.timeScales(ms, null)[1].value, '\u2014');   // no leap table: TAI unknown
  assert.strictEqual(page.nextGpsRollover(ms).toISOString().slice(0, 10), '2038-11-21');
  assert.strictEqual(page.antennaScoreText({ score: 78.4, scores: [[0, 64.2], [8 * 86400, 70]] }, 9 * 86400), '78 of 100 (64 a week ago)');
  assert.strictEqual(page.antennaScoreText({ score: 78.4, scores: [] }, 0), '78 of 100');
  assert.strictEqual(page.antennaScoreText({ score: null }, 0), 'collecting');
});

test('clients: request rate, busiest, and the lines to paste', () => {
  const { page } = loadPage();
  assert.strictEqual(page.nextRequestRate(null, 100, 5000, null), null);              // nothing to compare with
  assert.strictEqual(page.nextRequestRate({ count: 100, at: 0 }, 150, 5000, null), 10);
  assert.strictEqual(page.nextRequestRate({ count: 100, at: 0 }, 150, 5000, 20), 17);  // eased towards 10
  assert.strictEqual(page.nextRequestRate({ count: 100, at: 0 }, 5, 5000, 20), 20);    // chrony restarted
  const busy = page.busiestClients([{ host: '127.0.0.1', ntp: '999' }, { host: 'a', ntp: '5' },
    { host: 'b', ntp: '50' }, { host: 'c', ntp: '0' }, { host: 'd', ntp: '7' }, { host: 'e', ntp: '6' }]);
  assert.deepStrictEqual([...busy].map(c => c.host), ['b', 'd', 'e']);
  const lines = [...page.setupLines('time.example.org', true)];
  assert.strictEqual(lines[0].line, 'server time.example.org iburst nts');
  assert.strictEqual(page.setupLines('10.0.0.16', false)[0].line, 'server 10.0.0.16 iburst');
  assert.match(lines[2].line, /manualpeerlist:"time.example.org"/);
});

test('search engines keep the page\'s own title and icon', () => {
  const { page } = loadPage();
  for (const agent of ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; bingbot/2.0)', 'DuckDuckBot/1.1', 'Twitterbot/1.0',
    'Mozilla/5.0 (compatible; YandexBot/3.0)', 'Baiduspider']) {
    assert.strictEqual(page.isCrawler(agent), true, agent);
  }
  for (const agent of ['Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    '', undefined]) {
    assert.strictEqual(page.isCrawler(agent), false, String(agent));
  }
});

test('clock faces and small formats', () => {
  const { page } = loadPage();
  assert.deepStrictEqual({ ...page.handAngles(3, 0, 0, 0) }, { hour: 90, minute: 0, second: 0 });
  assert.deepStrictEqual({ ...page.handAngles(18, 30, 15, 500) }, { hour: 180 + 15.129166666666666, minute: 181.55, second: 93 });
  assert.deepStrictEqual([...page.binaryColumns('19:05:37')].map(c => [...c].map(Number).join('')),
    ['0001', '1001', '0000', '0101', '0011', '0111']);
  assert.strictEqual(page.ratioText(1.42e-9), '1.4\u00d710\u207b\u2079');
  assert.strictEqual(page.ratioText(3e-12), '3.0\u00d710\u207b\u00b9\u00b2');
  assert.strictEqual(page.spanText(60), '1 min');
  assert.strictEqual(page.spanText(16560), '4.6 h');
  assert.strictEqual(page.holdoverText({ typical_s: 1.2e-5, bad_s: 4e-5 }), 'typically 12.00 \u00b5s, up to 40.00 \u00b5s');
});
