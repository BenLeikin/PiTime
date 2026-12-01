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
