const REFRESH_S = 5;
// Set by render() from the server's own record of the GPS fix; the ticker
// below only adds the time since that snapshot arrived.
let fixInfo = null;
let lastStatus = null;   // the last /api/status answer, for redrawing
let lastGoodAt = null;   // performance.now() of the last successful poll
let linkLost = false;
let fetching = false;

function reachBits(octal) {
  let dec = parseInt(octal, 8);
  if (isNaN(dec)) return esc(octal);
  let html = '<span class="reach-bits">';
  for (let i = 7; i >= 0; i--) {
    html += `<span class="reach-bit ${(dec >> i) & 1 ? 'on' : 'off'}"></span>`;
  }
  return html + '</span>';
}

// Escape text before it goes into innerHTML. Everything shown comes from
// chronyc/gpsd output, but those include names that remote hosts control.
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

// chrony keeps a source selected for a while after it stops answering; say
// so instead of showing a healthy-looking "synced".
function displayState(src) {
  return src.state === 'synced' && (src.reach === '0' || src.reach === '') ? 'silent' : src.state;
}

function stateClass(state) { return 'state-' + (state || '').replace(/ /g, '-'); }

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = (val === undefined || val === null || val === '') ? '\u2014' : val;
}

// ============================================================================
// Health colours: green, yellow, red. A number is rated only where there is a
// real line between fine and not fine; the rest stay plain, so the colours
// keep their meaning. Yellow and red also get a mark (see the stylesheet), so
// the rating does not depend on telling the colours apart.
// ============================================================================
// 'good' as far as `good`, 'warn' as far as `warn`, 'bad' beyond. Where more
// is better, give the limits the other way round (good above warn).
function rate(value, good, warn) {
  if (typeof value !== 'number' || Number.isNaN(value)) return '';
  if (good <= warn) return value <= good ? 'good' : value <= warn ? 'warn' : 'bad';
  return value >= good ? 'good' : value >= warn ? 'warn' : 'bad';
}

// A time error: under 10 us is good, under 1 ms marginal, more is poor.
function rateOffset(seconds) {
  return typeof seconds === 'number' ? rate(Math.abs(seconds), 1e-5, 1e-3) : '';
}

// Stratum 1 is this server on GPS; 2 or 3 is internet time; anything else
// (0, 16, unknown) is not a usable clock.
function rateStratum(stratum) {
  const n = Number(stratum);
  if (!Number.isInteger(n)) return stratum == null || stratum === '' ? '' : 'bad';
  return n === 1 ? 'good' : n === 2 || n === 3 ? 'warn' : 'bad';
}

function rateFix(mode) {
  return mode === '3D' ? 'good' : mode === '2D' ? 'warn' : mode ? 'bad' : '';
}

// Whether a source agrees with this server's clock: within 10 us, or as close
// as the source's own margin of error allows. Up to three margins away is
// marginal; further is poor.
function rateAgreement(offset, error) {
  if (typeof offset !== 'number') return '';
  const size = Math.abs(offset);
  const margin = typeof error === 'number' ? Math.abs(error) : 0;
  return size < 1e-5 || size <= margin ? 'good' : size <= 3 * margin ? 'warn' : 'bad';
}

const RATING_WORDS = { good: 'Good', warn: 'Marginal', bad: 'Poor' };
// Colour an element by its rating, keeping its other classes.
function setRating(id, level) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('good', 'warn', 'bad');
  if (level) el.classList.add(level);
  el.title = RATING_WORDS[level] || '';
}

// Show an offset as chronyc words it, coloured by its size: under 10 us is
// good, under 1 ms marginal, anything more is poor. `seconds` is the number
// the server sends alongside the text.
function colorizeOffset(text, seconds, id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  if (typeof seconds === 'number') {
    const size = Math.abs(seconds);
    // Keep the element's own classes (the hero number's style); only the
    // good / warn / bad colour changes.
    el.classList.remove('good', 'warn', 'bad');
    el.classList.add(size < 1e-5 ? 'good' : size < 1e-3 ? 'warn' : 'bad');
  }
}

// Seconds as chrony words them, in the unit that suits them: "216.33 µs".
function secondsText(seconds, fallback) {
  return typeof seconds === 'number' ? formatSecondsAsHuman(seconds) : (fallback || '\u2014');
}

function formatDuration(seconds) {
  if (seconds == null || seconds < 0) return '\u2014';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatSecondsAsHuman(s) {
  if (s == null) return '\u2014';
  const abs = Math.abs(s);
  if (abs < 1e-6) return (s * 1e9).toFixed(1) + ' ns';
  if (abs < 1e-3) return (s * 1e6).toFixed(2) + ' \u00b5s';
  if (abs < 1)    return (s * 1e3).toFixed(3) + ' ms';
  return s.toFixed(3) + ' s';
}

// ============================================================================
// Satellites now: one canvas, three ways of looking.
//   sky      the dome overhead: straight up in the centre, the horizon round
//            the edge
//   horizon  the same sky unrolled: compass direction across, height up
//   world    the point on Earth each satellite is over
// Behind the sky and horizon views lies the reception map built up over weeks
// (see skyCellClass), so a satellite can be seen heading for a blocked patch.
// Each satellite has a fading trail of its last two hours and a shape for its
// system, and is linked to its signal bar: point at either to pick it out.
// ============================================================================
const canvas = document.getElementById('skyview-canvas');
const ctx = canvas.getContext('2d');
const SKY_VIEWS = ['sky', 'horizon', 'world'];
let satsCurrent = [];
let satsAnimated = [];
let skyView = 'sky';
let skyDirty = true;         // something changed: draw on the next frame
let hoverPrn = null;         // the satellite pointed at, on the canvas or a bar
let lastTrails = {};         // prn -> [[time, el, az, lat?, lon?], ...]
let lastMarks = [];          // where the last drawing put each satellite
let worldLand = null;        // coastlines for the world view, fetched when first shown
let antenna = null;          // [lat, lon] when this viewer may know it
let antennaNear = null;      // public viewer: the antenna's position, rounded to a few degrees

// Setting canvas.width reallocates and clears the canvas, so do it only when
// the size really changes, and keep the size for drawSky() to reuse.
let canvasW = 0;
let canvasH = 0;
function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const pxW = Math.round(rect.width * dpr);
  const pxH = Math.round(rect.height * dpr);
  canvasW = rect.width;
  canvasH = rect.height;
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  skyDirty = true;
}
window.addEventListener('resize', resizeCanvas);
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(resizeCanvas).observe(canvas);
}

// Text drawn on a canvas: the same system fonts as the rest of the page.
const CANVAS_FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

// Where the plot sits on a canvas of w by h, for each view.
function skyFrame(view, w, h) {
  if (view === 'sky') return { view, cx: w / 2, cy: h / 2, r: Math.min(w, h) / 2 - 28 };
  if (view === 'horizon') return { view, x0: 34, y0: 14, pw: w - 34 - 14, ph: h - 14 - 26 };
  // A globe as large as fits, seen from above `centre` (set by whoever draws).
  return { view, cx: w / 2, cy: h / 2, r: Math.min(w, h) / 2 - 12, centre: [0, 0] };
}

// The globe is the Earth seen from far above `centre` ([lat, lon]): a place's
// position on a disc of radius 1 (x east, y north), and whether it is on the
// near side.
function globePoint(centre, lat, lon) {
  const rad = Math.PI / 180;
  const [p0, p, dl] = [centre[0] * rad, lat * rad, (lon - centre[1]) * rad];
  return { x: Math.cos(p) * Math.sin(dl),
           y: Math.cos(p0) * Math.sin(p) - Math.sin(p0) * Math.cos(p) * Math.cos(dl),
           front: Math.sin(p0) * Math.sin(p) + Math.cos(p0) * Math.cos(p) * Math.cos(dl) >= 0 };
}

// The other way: the place ([lat, lon]) at a point of that disc, or null off it.
function globePlace(centre, x, y) {
  const rad = Math.PI / 180;
  const rho = Math.hypot(x, y);
  if (rho > 1) return null;
  const cosc = Math.sqrt(1 - rho * rho);
  const p0 = centre[0] * rad;
  const lat = Math.asin(Math.max(-1, Math.min(1, cosc * Math.sin(p0) + y * Math.cos(p0))));
  const lon = centre[1] * rad + Math.atan2(x, Math.cos(p0) * cosc - y * Math.sin(p0));
  return [lat / rad, (((lon / rad) % 360) + 540) % 360 - 180];
}

// A satellite's place in a frame, or null when that view cannot show it: the
// sky needs its direction, the map the point on Earth it is over.
function skyPoint(frame, sat) {
  if (frame.view === 'world') {
    if (!sat.ground) return null;
    const g = globePoint(frame.centre, sat.ground[0], sat.ground[1]);
    return g.front ? { x: frame.cx + frame.r * g.x, y: frame.cy - frame.r * g.y } : null;
  }
  if (sat.el == null || sat.az == null) return null;
  const up = Math.max(0, Math.min(90, sat.el)) / 90;
  const az = ((sat.az % 360) + 360) % 360;
  if (frame.view === 'horizon') {
    return { x: frame.x0 + az / 360 * frame.pw, y: frame.y0 + (1 - up) * frame.ph };
  }
  const dist = frame.r * (1 - up);
  const a = az * Math.PI / 180;
  return { x: frame.cx + dist * Math.sin(a), y: frame.cy - dist * Math.cos(a) };
}

// A trail as runs of points to join up. A run ends where the satellite was
// out of sight for a while, and where the line would jump across the picture
// (past north in the horizon view), or it went round the back of the globe.
const TRAIL_GAP_S = 300;
function trailRuns(points, frame) {
  const runs = [];
  let run = [];
  let prev = null;
  const close = () => { if (run.length > 1) runs.push(run); run = []; };
  for (const pt of points) {
    const xy = skyPoint(frame, { el: pt[1], az: pt[2], ground: pt.length >= 5 ? [pt[3], pt[4]] : null });
    if (!xy) { close(); prev = null; continue; }
    if (prev && (pt[0] - prev.t > TRAIL_GAP_S ||
                 (frame.view === 'horizon' && Math.abs(xy.x - prev.x) > frame.pw / 2))) close();
    prev = { x: xy.x, y: xy.y, t: pt[0] };
    run.push(prev);
  }
  close();
  return runs;
}

// One shape per satellite system, so they can be told apart without colour:
// corners on a circle, counted from straight up. GPS (and anything unknown)
// is a plain circle.
const GNSS_SHAPES = {
  GLONASS: { corners: 4, turn: 45 },    // square
  Galileo: { corners: 3, turn: 0 },     // triangle
  BeiDou: { corners: 4, turn: 0 },      // diamond
  QZSS: { corners: 6, turn: 0 },        // hexagon
  SBAS: { corners: 3, turn: 180 },      // triangle, point down
  NavIC: { corners: 5, turn: 0 },       // pentagon
};
const GNSS_ORDER = ['GPS', 'Galileo', 'GLONASS', 'BeiDou', 'QZSS', 'NavIC', 'SBAS'];
function gnssRank(name) {
  const i = GNSS_ORDER.indexOf(name);
  return i < 0 ? GNSS_ORDER.length : i;
}

// The corners of a system's shape around (x, y), or null for a circle. Shapes
// with few corners are drawn a little larger so all look the same size.
function shapeCorners(gnss, x, y, r) {
  const shape = GNSS_SHAPES[gnss];
  if (!shape) return null;
  const grow = shape.corners === 3 ? 1.4 : shape.corners === 4 ? 1.2 : 1.1;
  return Array.from({ length: shape.corners }, (_, i) => {
    const a = (shape.turn + i * 360 / shape.corners) * Math.PI / 180;
    return [x + r * grow * Math.sin(a), y - r * grow * Math.cos(a)];
  });
}

function traceShape(g, gnss, x, y, r) {
  const corners = shapeCorners(gnss, x, y, r);
  g.beginPath();
  if (!corners) { g.arc(x, y, r, 0, 2 * Math.PI); return; }
  corners.forEach(([px, py], i) => (i ? g.lineTo(px, py) : g.moveTo(px, py)));
  g.closePath();
}

// Choose where each satellite's number goes: under its mark if there is
// room, else above, right or left of it, else nowhere. `marks` are
// {id, x, y, r, text}, most important first; returns {id: {x, y}}.
function placeLabels(marks, charW = 6, lineH = 11) {
  const taken = marks.map(m => ({ x0: m.x - m.r - 1, x1: m.x + m.r + 1, y0: m.y - m.r - 1, y1: m.y + m.r + 1 }));
  const placed = {};
  for (const m of marks) {
    const w = String(m.text).length * charW + 2;
    const gap = m.r + 3;
    const spots = [[m.x, m.y + gap + lineH / 2], [m.x, m.y - gap - lineH / 2],
                   [m.x + gap + w / 2, m.y], [m.x - gap - w / 2, m.y]];
    for (const [x, y] of spots) {
      const box = { x0: x - w / 2, x1: x + w / 2, y0: y - lineH / 2, y1: y + lineH / 2 };
      if (taken.some(t => box.x0 < t.x1 && box.x1 > t.x0 && box.y0 < t.y1 && box.y1 > t.y0)) continue;
      taken.push(box);
      placed[m.id] = { x, y };
      break;
    }
  }
  return placed;
}

// The satellite nearest a point, if one is within reach.
function nearestMark(marks, x, y, reach = 16) {
  let best = null;
  let bestD = reach * reach;
  for (const m of marks) {
    const d = (m.x - x) ** 2 + (m.y - y) ** 2;
    if (d <= bestD) { best = m.id; bestD = d; }
  }
  return best;
}

// How the reception map is painted behind the satellites: faint, so the
// satellites stay the subject.
const SKY_CELL_ALPHA = { good: 0.16, weak: 0.24, blocked: 0.26, unknown: 0.08 };
function skyCellFills(colours) {
  return { good: colours.ok, weak: colours.alert, blocked: colours.bad, unknown: colours.muted };
}

function drawSkyBackdrop(frame, colours) {
  const { cx, cy, r } = frame;
  const fill = skyCellFills(colours);
  if (lastSkymap) {
    // Azimuth 0 is north, clockwise; canvas angles start east, so shift by 90.
    for (const c of lastSkymap.cells) {
      const verdict = skyCellClass(c);
      const outer = r * (1 - c.el / 90);
      const inner = r * (1 - Math.min(90, c.el + lastSkymap.el_step) / 90);
      const a0 = (c.az - 90) * Math.PI / 180;
      const a1 = (c.az + lastSkymap.az_step - 90) * Math.PI / 180;
      ctx.beginPath();
      ctx.arc(cx, cy, outer, a0, a1);
      ctx.arc(cx, cy, Math.max(0, inner), a1, a0, true);
      ctx.closePath();
      ctx.globalAlpha = SKY_CELL_ALPHA[verdict];
      ctx.fillStyle = fill[verdict];
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  ctx.strokeStyle = colours.grid;
  ctx.lineWidth = 1;
  for (const elev of [0, 30, 60]) {
    ctx.beginPath();
    ctx.arc(cx, cy, r * (1 - elev / 90), 0, 2 * Math.PI);
    ctx.stroke();
  }
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy);
  ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = colours.muted;
  ctx.font = `600 11px ${CANVAS_FONT}`;
  ctx.fillText('N', cx, cy - r - 12);
  ctx.fillText('S', cx, cy + r + 12);
  ctx.fillText('E', cx + r + 12, cy);
  ctx.fillText('W', cx - r - 12, cy);
  ctx.font = `10px ${CANVAS_FONT}`;
  ctx.fillText('30°', cx + 12, cy - r * 2 / 3 + 8);
  ctx.fillText('60°', cx + 12, cy - r / 3 + 8);
}

function drawHorizonBackdrop(frame, colours) {
  const { x0, y0, pw, ph } = frame;
  const fill = skyCellFills(colours);
  if (lastSkymap) {
    for (const c of lastSkymap.cells) {
      const verdict = skyCellClass(c);
      const top = Math.min(90, c.el + lastSkymap.el_step);
      ctx.globalAlpha = SKY_CELL_ALPHA[verdict];
      ctx.fillStyle = fill[verdict];
      ctx.fillRect(x0 + c.az / 360 * pw, y0 + (1 - top / 90) * ph,
                   lastSkymap.az_step / 360 * pw, (top - c.el) / 90 * ph);
    }
    ctx.globalAlpha = 1;
  }
  ctx.strokeStyle = colours.grid;
  ctx.lineWidth = 1;
  ctx.fillStyle = colours.muted;
  ctx.font = `10px ${CANVAS_FONT}`;
  ctx.textAlign = 'right';
  for (const elev of [0, 30, 60, 90]) {
    const y = y0 + (1 - elev / 90) * ph;
    ctx.setLineDash(elev === 0 ? [] : [3, 4]);
    ctx.beginPath();
    ctx.moveTo(x0, y); ctx.lineTo(x0 + pw, y);
    ctx.stroke();
    ctx.fillText(`${elev}°`, x0 - 6, y);
  }
  ctx.textAlign = 'center';
  ctx.font = `600 11px ${CANVAS_FONT}`;
  ['N', 'E', 'S', 'W', 'N'].forEach((name, i) => {
    const x = x0 + i / 4 * pw;
    ctx.beginPath();
    ctx.moveTo(x, y0); ctx.lineTo(x, y0 + ph);
    ctx.stroke();
    ctx.fillText(name, x, y0 + ph + 14);
  });
  ctx.setLineDash([]);
}

// Land as a grid of yes and no, a quarter of a degree a cell, made once from
// the coastlines: the globe is painted by looking each of its points up in it.
let landGrid = null;
const LAND_W = 1440;
const LAND_H = 720;
function buildLandGrid() {
  if (landGrid || !worldLand || worldLand.length === 0) return;
  const flat = document.createElement('canvas');
  flat.width = LAND_W;
  flat.height = LAND_H;
  const g = flat.getContext('2d');
  g.fillStyle = '#fff';
  g.beginPath();
  for (const ring of worldLand) {
    for (let i = 0; i < ring.length; i += 2) {
      const x = (ring[i] + 180) / 360 * LAND_W;
      const y = (90 - ring[i + 1]) / 180 * LAND_H;
      if (i) g.lineTo(x, y); else g.moveTo(x, y);
    }
    g.closePath();
  }
  g.fill('evenodd');        // a ring inside another is a sea, not land
  const pixels = g.getImageData(0, 0, LAND_W, LAND_H).data;
  landGrid = new Uint8Array(LAND_W * LAND_H);
  for (let i = 0; i < landGrid.length; i++) landGrid[i] = pixels[i * 4 + 3] > 127 ? 1 : 0;
}

// The Earth by day and by night: two maps (longitude across, latitude down)
// made by tools/make_globe_pictures.py, fetched when the World view is first
// shown. Until both have arrived the globe is drawn from the coastlines.
let earth = null;            // { day, night }, each { data, w, h }
function loadEarth() {
  const urls = canvas.dataset ? [canvas.dataset.earthDay, canvas.dataset.earthNight] : [];
  if (typeof Image === 'undefined' || !urls[0] || !urls[1]) return;
  const read = url => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const flat = document.createElement('canvas');
      flat.width = image.naturalWidth;
      flat.height = image.naturalHeight;
      const g = flat.getContext('2d', { willReadFrequently: true });
      g.drawImage(image, 0, 0);
      resolve({ data: g.getImageData(0, 0, flat.width, flat.height).data, w: flat.width, h: flat.height });
    };
    image.onerror = () => reject(new Error('could not load ' + url));
    image.src = url;
  });
  Promise.all(urls.map(read))
    .then(([day, night]) => { earth = { day, night }; skyDirty = true; })
    .catch(e => console.error(e));
}

// How much of the day picture shows where the sun is `sine` high (the sine of
// its height above the horizon): all of it from 6 degrees up, none from 6
// degrees below, and a smooth change through the twilight between.
function dayShare(sine) {
  const t = Math.max(0, Math.min(1, (sine + 0.1) / 0.2));
  return t * t * (3 - 2 * t);
}

// Where a place is in a map's pixels: the index of its red value.
function mapIndex(map, lat, lon) {
  const column = Math.min(map.w - 1, Math.max(0, Math.floor((lon + 180) / 360 * map.w)));
  const row = Math.min(map.h - 1, Math.max(0, Math.floor((90 - lat) / 180 * map.h)));
  return (row * map.w + column) * 4;
}

// Which pixel of each map shows at each point of the globe's face (-1 off the
// globe). Finding them is the slow part of painting it, and they change only
// with the view, not with the time: kept while the view stays the same.
let globeLookup = { key: '', day: null, night: null };
function globeIndices(centre, size) {
  const key = [centre[0].toFixed(1), centre[1].toFixed(1), size, earth.day.w, earth.night.w].join('|');
  if (globeLookup.key === key) return globeLookup;
  const day = new Int32Array(size * size).fill(-1);
  const night = new Int32Array(size * size);
  for (let py = 0; py < size; py++) {
    const y = 1 - (py + 0.5) / size * 2;
    for (let px = 0; px < size; px++) {
      const place = globePlace(centre, (px + 0.5) / size * 2 - 1, y);
      if (!place) continue;
      day[py * size + px] = mapIndex(earth.day, place[0], place[1]);
      night[py * size + px] = mapIndex(earth.night, place[0], place[1]);
    }
  }
  globeLookup = { key, day, night };
  return globeLookup;
}

// The direction of the sun (overhead at `sun`) along the view's own axes, for
// a globe seen from above `centre`: to the right, up the picture, and out
// towards the viewer. A point of the globe's face at (x, y) is sqrt(1 - x² -
// y²) out, so the sine of the sun's height there is the two multiplied out.
function sunInView(centre, sun) {
  const rad = Math.PI / 180;
  const p0 = centre[0] * rad;
  const ps = sun[0] * rad;
  const dl = (sun[1] - centre[1]) * rad;
  return [Math.cos(ps) * Math.sin(dl),
          Math.cos(p0) * Math.sin(ps) - Math.sin(p0) * Math.cos(ps) * Math.cos(dl),
          Math.sin(p0) * Math.sin(ps) + Math.cos(p0) * Math.cos(ps) * Math.cos(dl)];
}

// Paint the globe's face from the pictures into `pixels` (size by size, four
// values a point): day where the sun is up, the lights where it is not.
function paintEarth(pixels, size, centre, sun) {
  const lookup = globeIndices(centre, size);
  const [sx, sy, sz] = sunInView(centre, sun);
  const day = earth.day.data;
  const night = earth.night.data;
  for (let py = 0; py < size; py++) {
    const y = 1 - (py + 0.5) / size * 2;
    for (let px = 0; px < size; px++) {
      const k = py * size + px;
      const d = lookup.day[k];
      if (d < 0) continue;
      const n = lookup.night[k];
      const x = (px + 0.5) / size * 2 - 1;
      const sunSine = x * sx + y * sy + Math.sqrt(Math.max(0, 1 - x * x - y * y)) * sz;
      // Day, a little brighter the higher the sun. At night the lights are
      // brought up so that towns show at this size: they are the warm
      // points (more red than blue) in a picture that is otherwise blue.
      const share = dayShare(sunSine);
      const lit = share * (0.78 + 0.22 * Math.max(0, sunSine));
      const dark = (1 - share) * (1.1 + Math.max(0, night[n] - night[n + 2]) / 40);
      const i = k * 4;
      pixels[i] = day[d] * lit + night[n] * dark;
      pixels[i + 1] = day[d + 1] * lit + night[n + 1] * dark;
      pixels[i + 2] = day[d + 2] * lit + night[n + 2] * dark;
      pixels[i + 3] = 255;
    }
  }
}

// The colours of what is drawn over the pictures, whatever the page's theme:
// the pictures are dark, so these are the dark theme's.
const ON_EARTH = { text: '#ffffff', muted: '#c5ccd6', ok: '#4cd964', warn: '#ffc83d', accent: '#8ec5ff',
                   surface: '#0b0e13', grid: 'rgba(255, 255, 255, 0.16)', edge: 'rgba(255, 255, 255, 0.4)',
                   halo: 'rgba(0, 0, 0, 0.7)' };

// "#rrggbb" as [r, g, b]; mid grey for anything else.
function hexRgb(colour) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(colour).trim());
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [128, 128, 128];
}

// The globe's face: the Earth by day, and its lights where it is night; or,
// before those pictures arrive, the land's outline with the night side
// darkened. Painted point by point into a small picture that is kept until
// the view, the theme or the time (to ten minutes) changes.
let globeFace = { key: '', picture: null };
function globePicture(frame, colours, sun, when) {
  const size = Math.max(2, Math.min(720, Math.round(frame.r * 2 * Math.min(window.devicePixelRatio || 1, 2))));
  const key = [frame.centre.map(v => v.toFixed(1)), size, colours.muted, Math.floor(when / 600), !!landGrid, !!earth].join('|');
  if (globeFace.key === key) return globeFace.picture;
  const picture = document.createElement('canvas');
  picture.width = size;
  picture.height = size;
  const g = picture.getContext('2d');
  const image = g.createImageData(size, size);
  if (earth) {
    paintEarth(image.data, size, frame.centre, sun);
    g.putImageData(image, 0, 0);
    globeFace = { key, picture };
    return picture;
  }
  const land = hexRgb(colours.muted);
  const rad = Math.PI / 180;
  // The sun's direction as a point on the unit sphere, to tell day from night.
  const sunX = Math.cos(sun[0] * rad) * Math.cos(sun[1] * rad);
  const sunY = Math.cos(sun[0] * rad) * Math.sin(sun[1] * rad);
  const sunZ = Math.sin(sun[0] * rad);
  const NIGHT = 0.28;
  const LAND = 0.3;
  for (let py = 0; py < size; py++) {
    const y = 1 - (py + 0.5) / size * 2;
    for (let px = 0; px < size; px++) {
      const x = (px + 0.5) / size * 2 - 1;
      const place = globePlace(frame.centre, x, y);
      if (!place) continue;
      const lat = place[0] * rad;
      const lon = place[1] * rad;
      const night = Math.cos(lat) * Math.cos(lon) * sunX + Math.cos(lat) * Math.sin(lon) * sunY + Math.sin(lat) * sunZ < 0;
      const column = Math.min(LAND_W - 1, Math.floor((place[1] + 180) / 360 * LAND_W));
      const row = Math.min(LAND_H - 1, Math.floor((90 - place[0]) / 180 * LAND_H));
      const a = landGrid && landGrid[row * LAND_W + column] ? LAND : 0;
      // Black at NIGHT over the land colour at a.
      const shade = night ? NIGHT : 0;
      const alpha = shade + a * (1 - shade);
      if (alpha === 0) continue;
      const keep = a * (1 - shade) / alpha;
      const i = (py * size + px) * 4;
      image.data[i] = land[0] * keep;
      image.data[i + 1] = land[1] * keep;
      image.data[i + 2] = land[2] * keep;
      image.data[i + 3] = alpha * 255;
    }
  }
  g.putImageData(image, 0, 0);
  globeFace = { key, picture };
  return picture;
}

function drawWorldBackdrop(frame, colours, sun, when) {
  const { cx, cy, r } = frame;
  ctx.fillStyle = colours.muted;
  ctx.font = `11px ${CANVAS_FONT}`;
  buildLandGrid();
  ctx.drawImage(globePicture(frame, colours, sun, when), cx - r, cy - r, 2 * r, 2 * r);

  // Lines of latitude and longitude every 30 degrees, where they face us.
  const at = (lat, lon) => {
    const g = globePoint(frame.centre, lat, lon);
    return g.front ? [cx + r * g.x, cy - r * g.y] : null;
  };
  const trace = (points) => {
    let pen = false;
    for (const xy of points) {
      if (!xy) { pen = false; continue; }
      if (pen) ctx.lineTo(xy[0], xy[1]); else ctx.moveTo(xy[0], xy[1]);
      pen = true;
    }
  };
  ctx.strokeStyle = colours.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let lon = -180; lon < 180; lon += 30) {
    trace(Array.from({ length: 61 }, (_, i) => at(-90 + i * 3, lon)));
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    trace(Array.from({ length: 121 }, (_, i) => at(lat, -180 + i * 3)));
  }
  ctx.stroke();
  ctx.strokeStyle = colours.edge;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, 2 * Math.PI);
  ctx.stroke();

  const sunAt = at(sun[0], sun[1]);
  if (sunAt) drawSun(ctx, sunAt[0], sunAt[1], colours);
  if (antenna) {
    const [x, y] = at(antenna[0], antenna[1]) || [cx, cy];
    ctx.strokeStyle = colours.accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, 2 * Math.PI);
    ctx.moveTo(x - 8, y); ctx.lineTo(x + 8, y);
    ctx.moveTo(x, y - 8); ctx.lineTo(x, y + 8);
    ctx.stroke();
  }
}

function drawSky() {
  // Over the pictures of the Earth the marks keep one set of colours.
  const colours = skyView === 'world' && earth ? { ...palette(), ...ON_EARTH } : palette();
  const w = canvasW;
  const h = canvasH;
  ctx.clearRect(0, 0, w, h);
  lastMarks = [];
  const frame = skyFrame(skyView, w, h);
  if (!(frame.view === 'horizon' ? frame.pw > 0 && frame.ph > 0 : frame.r > 0)) return;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = 1;
  // Now, or the moment being replayed.
  const replaying = replayTime != null;
  const newest = replaying ? replayTime : serverNow().getTime() / 1000;
  const sun = subsolarPoint(newest * 1000);
  if (frame.view === 'sky') drawSkyBackdrop(frame, colours);
  else if (frame.view === 'horizon') drawHorizonBackdrop(frame, colours);
  else {
    // The globe is seen from above the antenna (for public viewers, from
    // above its rounded position) or, failing that, from above the middle of
    // the satellites' ground points.
    const grounds = (replaying ? replaySats : satsAnimated).map(sat => sat.ground).filter(Boolean);
    frame.centre = antenna || antennaNear || (grounds.length
      ? [grounds.reduce((a, g) => a + g[0], 0) / grounds.length, grounds[0][1]] : [0, 0]);
    drawWorldBackdrop(frame, colours, sun, newest);
  }
  // The sun's place in the sky needs the antenna's position.
  if (frame.view !== 'world' && antenna) {
    const where = directionTo(antenna, sun);
    if (where.el > 0) {
      const xy = skyPoint(frame, where);
      drawSun(ctx, xy.x, xy.y, colours);
    }
  }

  // Each satellite and where it is drawn. Satellites in the fix are larger
  // for a stronger signal; the rest are small and grey.
  const marks = [];
  const trails = replaying ? replayTrails : lastTrails;
  for (const sat of (replaying ? replaySats : satsAnimated)) {
    const xy = skyPoint(frame, sat);
    if (!xy) continue;
    const ss = sat.ss || 0;
    marks.push({ id: String(sat.prn), x: xy.x, y: xy.y, r: sat.used ? 4 + Math.min(ss / 12, 4) : 3.5,
                 text: sat.prn, sat });
  }
  lastMarks = marks;

  // Trails: older is fainter. Each ends at the satellite's place now.
  ctx.lineCap = 'round';
  for (const m of marks) {
    const points = trails[m.id];
    if (!points || points.length === 0) continue;
    const here = [points[points.length - 1][0] + 1, m.sat.el, m.sat.az, ...(m.sat.ground || [])];
    const picked = m.id === hoverPrn;
    ctx.strokeStyle = m.sat.used ? colours.ok : colours.muted;
    ctx.lineWidth = picked ? 2.5 : 1.5;
    for (const run of trailRuns([...points, here], frame)) {
      for (let i = 1; i < run.length; i++) {
        const age = Math.max(0, Math.min(1, (newest - run[i].t) / 7200));
        ctx.globalAlpha = Math.min(1, (picked ? 0.45 : 0.1) + 0.5 * (1 - age));
        ctx.beginPath();
        ctx.moveTo(run[i - 1].x, run[i - 1].y);
        ctx.lineTo(run[i].x, run[i].y);
        ctx.stroke();
      }
    }
  }
  ctx.globalAlpha = 1;

  // Marks: unused first, so satellites in the fix lie on top. A ring in the
  // background colour keeps marks that overlap apart.
  const order = marks.slice().sort((a, b) => (a.sat.used ? 1 : 0) - (b.sat.used ? 1 : 0));
  for (const m of order) {
    const ss = m.sat.ss || 0;
    ctx.globalAlpha = m.sat.used || ss > 25 ? 1 : 0.6;
    ctx.fillStyle = m.sat.used ? colours.ok : colours.muted;
    ctx.strokeStyle = colours.surface;
    ctx.lineWidth = 2;
    traceShape(ctx, m.sat.gnss, m.x, m.y, m.r);
    ctx.fill();
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  const picked = marks.find(m => m.id === hoverPrn);
  if (picked) {
    ctx.strokeStyle = colours.text;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(picked.x, picked.y, picked.r + 5, 0, 2 * Math.PI);
    ctx.stroke();
  }

  // Numbers, where there is room: the picked satellite first, then those in
  // the fix, strongest first. In text colour: the mark carries the meaning.
  const rank = m => (m.id === hoverPrn ? 2000 : 0) + (m.sat.used ? 1000 : 0) + (m.sat.ss || 0);
  const places = placeLabels(marks.slice().sort((a, b) => rank(b) - rank(a)));
  ctx.font = `10px ${CANVAS_FONT}`;
  for (const m of marks) {
    const at = places[m.id];
    if (!at) continue;
    if (colours.halo) {
      // Readable over land, sea, ice and night alike.
      ctx.strokeStyle = colours.halo;
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.strokeText(m.text, at.x, at.y);
    }
    ctx.fillStyle = m.sat.used || m.id === hoverPrn ? colours.text : colours.muted;
    ctx.fillText(m.text, at.x, at.y);
  }
  showSkyTip(picked);
}

// ============================================================================
// Which spacecraft is behind a satellite number: /static/satellites.json,
// made by tools/make_satellite_table.py and fetched when a satellite is first
// pointed at. The numbers are handed on when a spacecraft is retired, so the
// table carries the date it was last checked.
// ============================================================================
let satelliteTable = null;   // null: not asked for yet; {}: asked for, or not to be had

function loadSatelliteTable() {
  if (satelliteTable !== null) return;
  satelliteTable = {};
  fetch('/static/satellites.json')
    .then(res => (res.ok ? res.json() : {}))
    .then(table => { satelliteTable = table || {}; skyDirty = true; })
    .catch(e => console.error(e));
}

// A satellite's number in its own system, from the one gpsd gives it: gpsd
// counts SBAS 120 and up as 33 and up, and moves the other systems into
// ranges of their own (BeiDou 201 or 401 up, Galileo 301 up, GLONASS 65 up).
function satelliteNumber(gnss, prn) {
  if (gnss === 'SBAS') return prn < 65 ? prn + 87 : prn;
  if (gnss === 'BeiDou') return prn > 400 ? prn - 400 : prn > 200 ? prn - 200 : prn;
  if (gnss === 'Galileo') return prn > 300 ? prn - 300 : prn;
  if (gnss === 'GLONASS') return prn > 64 ? prn - 64 : prn;
  if (gnss === 'QZSS') return prn < 11 ? prn + 192 : prn;
  return prn;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "launched May 2017 · 9 years ago" from a date like 2017-05-18.
function launchLine(launched, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(launched || '');
  if (!m) return null;
  const then = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const months = Math.floor((now - then) / (30.44 * 86400e3));
  const years = Math.floor((now - then) / (365.25 * 86400e3));
  const ago = months < 1 ? 'this month' : months < 12 ? `${months} month${months === 1 ? '' : 's'} ago`
    : `${years} year${years === 1 ? '' : 's'} ago`;
  return `launched ${MONTHS[+m[2] - 1]} ${m[1]} · ${ago}`;
}

// The lines about the spacecraft a satellite is: its name and when it went
// up. None for a system the table does not cover; a note for a number the
// table does not have, which means a new spacecraft or a table out of date.
function spacecraftLines(table, sat, now) {
  const rows = table && table.satellites && table.satellites[sat.gnss];
  if (!rows) return [];
  const number = satelliteNumber(sat.gnss, sat.prn);
  const row = rows[String(number)];
  if (!row) return [`no name on record (names checked ${table.checked || 'at an unknown date'})`];
  let name = row.called ? `${row.name} “${row.called}”` : row.name;
  if (sat.gnss === 'SBAS') name += ` · ${row.service ? row.service + ' ' : 'number '}${number}`;
  const launched = launchLine(row.launched, now);
  return launched ? [name, launched] : [name];
}

// What is known about the picked satellite, beside it.
function satDescription(sat, table = satelliteTable, now = Date.now()) {
  const ss = sat.ss || 0;
  const lines = [`${sat.gnss && sat.gnss !== 'other' ? sat.gnss + ' ' : 'Satellite '}${sat.prn}`,
                 ...spacecraftLines(table, sat, now),
                 `${sat.used ? 'used in the fix' : 'not used'} · ${ss ? Math.round(ss) + ' dB-Hz' : 'no signal'}`];
  if (sat.el != null && sat.az != null) {
    lines.push(`${Math.round(sat.el)}° up · bearing ${Math.round(((sat.az % 360) + 360) % 360)}°`);
  }
  return lines.join('\n');
}

function showSkyTip(mark) {
  const tip = document.getElementById('sky-tip');
  if (!tip || !tip.style) return;
  if (!mark) { tip.style.display = 'none'; return; }
  tip.textContent = satDescription(mark.sat);
  tip.style.display = 'block';
  const right = mark.x > canvasW * 0.6;
  tip.style.left = right ? '' : `${mark.x + mark.r + 12}px`;
  tip.style.right = right ? `${canvasW - mark.x + mark.r + 12}px` : '';
  const height = 14 + 18 * tip.textContent.split('\n').length;
  tip.style.top = `${Math.max(4, Math.min(canvasH - height, mark.y - 26))}px`;
}

// Pick a satellite (or none): its mark, trail, number and bar stand out.
function pickSat(prn) {
  const id = prn == null ? null : String(prn);
  if (id === hoverPrn) return;
  if (id !== null) loadSatelliteTable();
  hoverPrn = id;
  skyDirty = true;
  document.querySelectorAll('#sat-bars .sat-bar').forEach(bar => {
    bar.classList.toggle('hover', bar.dataset.prn === hoverPrn);
  });
}
canvas.addEventListener('mousemove', (ev) => {
  const rect = canvas.getBoundingClientRect();
  pickSat(nearestMark(lastMarks, ev.clientX - rect.left, ev.clientY - rect.top));
});
canvas.addEventListener('mouseleave', () => pickSat(null));
{
  const bars = document.getElementById('sat-bars');
  bars.addEventListener('mouseover', (ev) => {
    const bar = ev.target && ev.target.closest ? ev.target.closest('.sat-bar') : null;
    pickSat(bar ? bar.dataset.prn : null);
  });
  bars.addEventListener('mouseleave', () => pickSat(null));
}

// The sky changes slowly, so 20 frames a second is plenty for easing the
// satellites to their new places, and nothing is drawn while nothing changes.
// With "reduce motion" set there is no easing.
const REDUCED_MOTION = typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const SKY_FRAME_MS = 50;
let lastSkyDraw = 0;
function animateSats(now) {
  requestAnimationFrame(animateSats);
  if (now - lastSkyDraw < SKY_FRAME_MS) return;
  let moving = false;
  for (let i = 0; i < satsAnimated.length; i++) {
    const sat = satsAnimated[i];
    const target = satsCurrent.find(s => s.prn === sat.prn);
    if (!target) continue;
    if (target.el == null || target.az == null || sat.el == null || sat.az == null) {
      // Position unknown on one side: nothing to ease between.
      sat.el = target.el;
      sat.az = target.az;
    } else {
      const dEl = target.el - sat.el;
      // Take the short way round the compass (359 -> 1 is +2, not -358).
      const dAz = ((target.az - sat.az + 540) % 360) - 180;
      const step = REDUCED_MOTION ? 1 : 0.17;
      if (Math.abs(dEl) > 0.02 || Math.abs(dAz) > 0.02) moving = true;
      sat.el += dEl * step;
      sat.az = (sat.az + dAz * step + 360) % 360;
    }
  }
  if (!moving && !skyDirty) return;
  lastSkyDraw = now;
  skyDirty = false;
  drawSky();
}

function updateSats(newSats) {
  for (const ns of newSats) {
    const existing = satsAnimated.find(s => s.prn === ns.prn);
    if (existing) {
      // Everything but the direction, which is eased, changes at once.
      Object.assign(existing, { ss: ns.ss, used: ns.used, gnss: ns.gnss, ground: ns.ground });
    } else {
      satsAnimated.push({...ns});
    }
  }
  satsAnimated = satsAnimated.filter(s => newSats.find(n => n.prn === s.prn));
  satsCurrent = newSats;
  skyDirty = true;
}

requestAnimationFrame(animateSats);

// Which view is shown, remembered in this browser. The coastlines are only
// fetched when the map is first asked for.
function setSkyView(view) {
  skyView = SKY_VIEWS.includes(view) ? view : 'sky';
  document.querySelectorAll('#sky-view button').forEach(button => {
    const on = button.dataset.view === skyView;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  // The reception map is of the sky: it has no place on the world map.
  const row = document.getElementById('skymap-legend-row');
  if (row) row.hidden = skyView === 'world';
  if (skyView === 'world' && worldLand === null) {
    worldLand = [];
    loadEarth();
    fetch('/static/world.json')
      .then(res => (res.ok ? res.json() : { land: [] }))
      .then(data => { worldLand = data.land || []; landGrid = null; skyDirty = true; })
      .catch(e => console.error(e));
  }
  skyDirty = true;
}
document.querySelectorAll('#sky-view button').forEach(button => {
  button.addEventListener('click', () => {
    setSkyView(button.dataset.view);
    try { localStorage.setItem('sky-view', skyView); } catch (e) { /* private mode */ }
  });
});
{
  let saved = null;
  try { saved = localStorage.getItem('sky-view'); } catch (e) { /* private mode */ }
  setSkyView(saved);
}

// Under the picture: what the colours and shapes mean, with how many
// satellites of each system are in the fix.
function skyLegendItems(satellites) {
  const systems = {};
  for (const s of satellites || []) {
    const name = s.gnss && s.gnss !== 'other' ? s.gnss : 'Other';
    systems[name] = systems[name] || { name, used: 0, seen: 0 };
    systems[name].seen += 1;
    if (s.used) systems[name].used += 1;
  }
  return Object.values(systems).sort((a, b) => gnssRank(a.name) - gnssRank(b.name) || a.name.localeCompare(b.name));
}

function renderSkyLegend(satellites) {
  const legend = document.getElementById('sky-legend');
  if (!legend || !legend.appendChild) return;
  legend.textContent = '';
  const NS = 'http://www.w3.org/2000/svg';
  const mark = (gnss, cls) => {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 14 14');
    svg.setAttribute('class', 'sky-mark ' + cls);
    svg.setAttribute('aria-hidden', 'true');
    const corners = shapeCorners(gnss, 7, 7, 4.2);
    const shape = document.createElementNS(NS, corners ? 'polygon' : 'circle');
    if (corners) shape.setAttribute('points', corners.map(c => c.map(v => v.toFixed(1)).join(',')).join(' '));
    else { shape.setAttribute('cx', 7); shape.setAttribute('cy', 7); shape.setAttribute('r', 4.6); }
    svg.appendChild(shape);
    return svg;
  };
  const item = (node, text) => {
    const span = document.createElement('span');
    span.appendChild(node);
    span.appendChild(document.createTextNode(text));
    legend.appendChild(span);
  };
  item(mark('GPS', 'used'), 'in the fix');
  item(mark('GPS', 'unused'), 'in view, not used');
  for (const system of skyLegendItems(satellites)) {
    item(mark(system.name, 'shape'), `${system.name} ${system.used} of ${system.seen}`);
  }
  const tail = document.createElement('span');
  tail.textContent = 'tails: the last two hours';
  legend.appendChild(tail);
}

function drawSparkline(values) {
  const colours = palette();
  const svg = document.getElementById('pps-spark');
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  if (!values || values.length === 0) {
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('x', '50%');
    text.setAttribute('y', '50%');
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('fill', palette().muted);
    text.setAttribute('class', 'axis-label');
    text.textContent = 'Collecting: chrony makes one PPS sample every poll';
    svg.appendChild(text);
    return;
  }
  const rect = svg.getBoundingClientRect();
  const w = rect.width;
  const h = rect.height;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const padding = 6;
  const usableH = h - 2 * padding;

  for (let i = 1; i < 4; i++) {
    const y = padding + (usableH * i / 4);
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', 0);
    line.setAttribute('x2', w);
    line.setAttribute('y1', y);
    line.setAttribute('y2', y);
    line.setAttribute('stroke', colours.grid);
    line.setAttribute('stroke-dasharray', '2,3');
    svg.appendChild(line);
  }

  if (min < 0 && max > 0) {
    const zeroY = padding + usableH * (max / range);
    const zeroLine = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    zeroLine.setAttribute('x1', 0);
    zeroLine.setAttribute('x2', w);
    zeroLine.setAttribute('y1', zeroY);
    zeroLine.setAttribute('y2', zeroY);
    zeroLine.setAttribute('stroke', colours.muted);
    zeroLine.setAttribute('stroke-dasharray', '4,3');
    zeroLine.setAttribute('opacity', '0.6');
    svg.appendChild(zeroLine);
  }

  const stepX = w / (values.length - 1 || 1);
  let pathStr = `M 0 ${h}`;
  values.forEach((v, i) => {
    const x = i * stepX;
    const y = padding + usableH * (1 - (v - min) / range);
    pathStr += ` L ${x} ${y}`;
  });
  pathStr += ` L ${w} ${h} Z`;

  const fill = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  fill.setAttribute('d', pathStr);
  fill.setAttribute('fill', colours.series1);
  fill.setAttribute('opacity', '0.1');
  svg.appendChild(fill);

  let d = '';
  values.forEach((v, i) => {
    const x = i * stepX;
    const y = padding + usableH * (1 - (v - min) / range);
    d += (i === 0 ? 'M' : 'L') + x + ',' + y + ' ';
  });
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', colours.series1);
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);

  const lastX = (values.length - 1) * stepX;
  const lastY = padding + usableH * (1 - (values[values.length - 1] - min) / range);
  const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  dot.setAttribute('cx', lastX);
  dot.setAttribute('cy', lastY);
  dot.setAttribute('r', '4');
  dot.setAttribute('fill', colours.series1);
  dot.setAttribute('stroke', colours.surface);
  dot.setAttribute('stroke-width', '2');
  svg.appendChild(dot);
}

const TIMEZONES = [
  { city: 'Los Angeles', tz: 'America/Los_Angeles' },
  { city: 'New York',    tz: 'America/New_York' },
  { city: 'London',      tz: 'Europe/London' },
  { city: 'Berlin',      tz: 'Europe/Berlin' },
  { city: 'Tokyo',       tz: 'Asia/Tokyo' },
  { city: 'Sydney',      tz: 'Australia/Sydney' },
  { city: 'UTC',         tz: 'UTC' },
];

// ============================================================================
// The server's time. Every clock on the page shows it, not the viewer's own
// device clock (which may be wrong: that is why people run time servers).
// A few quick requests to /api/time, keeping the one with the shortest round
// trip, give the offset between the two clocks, good to about half that
// round trip - the way an NTP client measures it.
// ============================================================================
const timeSync = { offsetMs: null, uncertaintyMs: null };
const TIME_SYNC_SAMPLES = 5;
const TIME_SYNC_EVERY_MS = 60 * 1000;
const DEVICE_CLOCK_FLOOR_MS = 20;

// One measurement from {sent, received} (device ms) and the server's time (s).
function clockSample(sentMs, receivedMs, serverSeconds) {
  const roundTrip = receivedMs - sentMs;
  return { offsetMs: serverSeconds * 1000 - (sentMs + receivedMs) / 2,
           uncertaintyMs: roundTrip / 2 };
}

// Of several measurements, the one with the shortest round trip.
function bestSample(samples) {
  return samples.reduce((best, s) => (best == null || s.uncertaintyMs < best.uncertaintyMs ? s : best), null);
}

async function syncWithServer() {
  const samples = [];
  for (let i = 0; i < TIME_SYNC_SAMPLES; i++) {
    try {
      // performance.now() times the round trip; Date.now() only anchors it.
      const t0 = performance.now();
      const wall0 = Date.now();
      const res = await fetch('/api/time', { cache: 'no-store' });
      const body = await res.json();
      const t1 = performance.now();
      if (res.ok && typeof body.now === 'number') {
        samples.push(clockSample(wall0, wall0 + (t1 - t0), body.now));
      }
    } catch (e) { /* skip this one */ }
  }
  const best = bestSample(samples);
  if (best) {
    timeSync.offsetMs = best.offsetMs;
    timeSync.uncertaintyMs = best.uncertaintyMs;
  }
  showDeviceOffset();
}

// Server time as a Date: the device clock corrected by the measured offset.
function serverNow() {
  return new Date(Date.now() + (timeSync.offsetMs || 0));
}

function describeMs(ms) {
  const a = Math.abs(ms);
  if (a < 1000) return `${Math.round(a)} ms`;
  if (a < 120000) return `${(a / 1000).toFixed(a < 10000 ? 2 : 1)} s`;
  return formatDuration(a / 1000);
}

// "Your device is 1.23 s fast" - or in sync, when the difference is within
// what the measurement can tell.
function deviceOffsetText(offsetMs, uncertaintyMs) {
  if (offsetMs == null) return 'could not compare with your clock';
  // Browsers round their clocks and timers (some by up to 100 ms for
  // privacy), so differences under 20 ms are not worth reporting.
  const margin = Math.max(uncertaintyMs, DEVICE_CLOCK_FLOOR_MS);
  if (Math.abs(offsetMs) <= margin) return `your clock is right (to within ${describeMs(margin)})`;
  // offsetMs is server minus device: positive means the device is behind.
  return `your clock is ${describeMs(offsetMs)} ${offsetMs > 0 ? 'slow' : 'fast'} (\u00b1${describeMs(margin)})`;
}

function showDeviceOffset() {
  const tile = document.getElementById('sum-device');
  if (tile) {
    const o = timeSync.offsetMs;
    const margin = Math.max(timeSync.uncertaintyMs || 0, DEVICE_CLOCK_FLOOR_MS);
    tile.textContent = o == null ? '\u2014' : Math.abs(o) <= margin ? 'right'
      : `${describeMs(o)} ${o > 0 ? 'slow' : 'fast'}`;
    tile.classList.remove('good', 'warn', 'bad');
    if (o != null) tile.classList.add(Math.abs(o) <= margin ? 'good' : Math.abs(o) < 1000 ? 'warn' : 'bad');
    setText('sum-device-sub', o == null ? 'compared with this server' : `\u00b1${describeMs(margin)}, compared with this server`);
  }
  const el = document.getElementById('lt-device');
  if (!el) return;
  el.textContent = deviceOffsetText(timeSync.offsetMs, timeSync.uncertaintyMs);
  const wrong = timeSync.offsetMs != null &&
    Math.abs(timeSync.offsetMs) > Math.max(timeSync.uncertaintyMs, DEVICE_CLOCK_FLOOR_MS) + 500;
  el.className = 'lt-device' + (wrong ? ' off' : '');
}

function updateWorldClock() {
  const wc = document.getElementById('world-clock');
  const now = serverNow();
  wc.innerHTML = TIMEZONES.map(t => {
    const time = now.toLocaleTimeString('en-US', { timeZone: t.tz, hour12: false });
    const date = now.toLocaleDateString('en-US', { timeZone: t.tz, month: 'short', day: 'numeric' });
    return `<div class="tz-cell">
      <div class="city">${t.city}</div>
      <div class="time">${time}</div>
      <div class="date">${date}</div>
    </div>`;
  }).join('');
  renderTimeScales();
}
setInterval(updateWorldClock, 1000);

// Header clock in the server's own time zone - sub-second precision, smooth
// update via rAF. Browser Date.now() is millisecond-resolution at best (timer
// precision is intentionally reduced by browsers), so 3 decimal places is the
// honest ceiling.
// The server puts its IANA zone name on <body>; fall back to UTC if the
// browser does not know it.
function usableTimeZone(name) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return name;
  } catch (e) {
    return 'UTC';
  }
}
const SERVER_TZ = usableTimeZone(document.body.dataset.timezone || 'UTC');
const _ltHms = document.getElementById('lt-hms');
const _ltMs = document.getElementById('lt-ms');
const _ltDate = document.getElementById('lt-date');
const _ltZone = document.getElementById('lt-zone');
const _ltHmsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: SERVER_TZ,
  hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit'
});
const _ltDateFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: SERVER_TZ,
  weekday: 'short', month: 'short', day: '2-digit', year: 'numeric'
});
const _ltZoneFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: SERVER_TZ, timeZoneName: 'short'
});
function zoneNamePart(format, d) {
  const p = format.formatToParts(d).find(x => x.type === 'timeZoneName');
  return p ? p.value : '';
}
function _ltGetAbbrev(d) {
  return zoneNamePart(_ltZoneFmt, d) || SERVER_TZ;
}
// Label like "Pacific Time"; older browsers lack 'longGeneric', so fall back
// to the zone's city ("Los Angeles").
(function labelZone() {
  let name = '';
  try {
    name = zoneNamePart(new Intl.DateTimeFormat('en-US', {
      timeZone: SERVER_TZ, timeZoneName: 'longGeneric' }), new Date());
  } catch (e) { /* fall through */ }
  if (!name) name = SERVER_TZ.split('/').pop().replace(/_/g, ' ');
  document.getElementById('lt-name').textContent = name;
})();
// How many decimals of a second a clock good to +/- `seconds` justifies: the
// last one shown is the first whose place is at least that big. +/-85 ns
// gives 7 (the 100 ns place), +/-2 ms gives 2. `fallback` when unknown.
function decimalsFor(seconds, fallback) {
  if (typeof seconds !== 'number' || !(seconds > 0)) return fallback;
  return Math.max(0, Math.min(9, Math.floor(-Math.log10(seconds) + 1e-9)));
}

// The clock's decimals, split by what they are worth. `ms` is the server
// time's milliseconds; `shown` decimals are justified by how tightly the
// server holds its clock (clockSpread) and `known` of those by this browser's
// round trip to the server.
// Places past the milliseconds change faster than a browser can measure, so
// they come from `spin` (a function giving a digit) purely for show.
function clockDecimals(ms, shown, known, spin) {
  const digits = String(ms).padStart(3, '0');
  const coarse = Math.min(3, shown);
  const bright = Math.min(known, coarse);
  let fine = '';
  for (let i = 3; i < shown; i++) {
    if (i > 3 && i % 3 === 0) fine += '\u2009';
    fine += spin();
  }
  return { bright: coarse ? '.' + digits.slice(0, bright) : '',
           dim: digits.slice(bright, coarse), fine };
}

// How tightly the server's clock is held to the source it follows: the
// spread (standard deviation, seconds) of that source's recent readings, or
// null while it follows none. For the GPS pulse this is tens of nanoseconds.
function clockSpread(sources, sourcestats) {
  const synced = (sources || []).find(src => displayState(src) === 'synced');
  const stats = synced && (sourcestats || []).find(r => r.name === synced.name);
  return stats && typeof stats.std_dev_s === 'number' ? stats.std_dev_s : null;
}

// Set from each status snapshot: clockSpread() of it.
let clockSpreadS = null;
const _ltMsDim = document.getElementById('lt-ms-dim');
const _ltFine = document.getElementById('lt-fine');
const spinDigit = () => Math.floor(Math.random() * 10);

function updateHeaderClock() {
  const now = serverNow();
  // toLocaleTimeString with fractionalSecondDigits respects the timezone correctly,
  // and we render hh:mm:ss separately from ms to keep the ms in its own color.
  const hms = _ltHmsFmt.format(now).replace(/^24/, '00'); // normalize midnight
  if (_ltHms.textContent !== hms) _ltHms.textContent = hms;
  // With "reduce motion" set, no spinning digits past the milliseconds.
  const shown = Math.min(decimalsFor(clockSpreadS, 3), REDUCED_MOTION ? 3 : 9);
  const known = timeSync.uncertaintyMs == null ? 0 : decimalsFor(timeSync.uncertaintyMs / 1000, 0);
  const parts = clockDecimals(now.getMilliseconds(), shown, known, spinDigit);
  _ltMs.textContent = parts.bright;
  _ltMsDim.textContent = parts.dim;
  _ltFine.textContent = parts.fine;
  updateFace(hms, now.getMilliseconds());
  // Date and zone change infrequently. Update them once a second is plenty.
  if (!window._ltLastSec || window._ltLastSec !== hms) {
    window._ltLastSec = hms;
    _ltDate.textContent = _ltDateFmt.format(now);
    _ltZone.textContent = _ltGetAbbrev(now);
  }
  requestAnimationFrame(updateHeaderClock);
}
requestAnimationFrame(updateHeaderClock);

function updateFixAge() {
  const el = document.getElementById('g-fix-age');
  if (!el) return;
  if (!fixInfo || linkLost) {
    el.textContent = '\u2014';
    el.className = 'stat-val';
    return;
  }
  const sinceFetch = (performance.now() - fixInfo.fetchedAt) / 1000;
  if (fixInfo.lockedS != null) {
    // "> " when the fix was already there the first time the server looked.
    el.textContent = (fixInfo.exact ? '' : '> ') + formatDuration(fixInfo.lockedS + sinceFetch);
    el.className = 'stat-val good';
  } else if (fixInfo.lostS != null) {
    el.textContent = 'no fix for ' + formatDuration(fixInfo.lostS + sinceFetch);
    el.className = 'stat-val bad';
  } else {
    el.textContent = 'no fix';
    el.className = 'stat-val bad';
  }
}

// When polls fail, say so where the status is, and how old the data is.
function showLinkLost() {
  linkLost = true;
  const banner = document.getElementById('status-banner');
  banner.classList.remove('ok', 'degraded');
  banner.classList.add('fault');
  setText('status-text', 'Connection lost');
  setText('status-issues', lastGoodAt == null
    ? 'no data received yet'
    : 'showing data from ' + formatDuration((performance.now() - lastGoodAt) / 1000) + ' ago');
  const tx = document.getElementById('tx-indicator');
  tx.textContent = 'No connection';
  tx.classList.add('down');
  updateFixAge();
}

setInterval(() => {
  if (linkLost) showLinkLost(); else updateFixAge();
}, 1000);

function render(d) {
  const { tracking: t, sources, sourcestats, clients, serverstats: ss, activity,
          gps, cpu_cores, pps_irq, pps_history, system: s, health } = d;

  setText('h-hostname', s.hostname);
  setText('h-ip', s.ip);
  setText('h-link', linkText(s.link));
  setText('h-uptime', s.uptime);
  setText('h-temp', s.temperature);
  setText('h-ts', s.timestamp);

  // Fun fact rotation - throttled independent of data refresh
  if (!window._lastFactTime || Date.now() - window._lastFactTime > 15000) {
    document.getElementById('fun-fact-text').innerHTML = generateFunFact(d);
    window._lastFactTime = Date.now();
  }

  const banner = document.getElementById('status-banner');
  banner.classList.remove('ok', 'degraded', 'fault');
  if (health.status === 'OK') {
    banner.classList.add('ok');
    setText('status-text', 'OK: synced and serving time');
  } else if (health.status === 'DEGRADED') {
    banner.classList.add('degraded');
    setText('status-text', 'Degraded');
  } else {
    banner.classList.add('fault');
    setText('status-text', 'Fault');
  }
  // Not setText: with nothing to report the line is empty, not a dash.
  document.getElementById('status-issues').textContent = health.issues.join(' \u00b7 ');

  if (gps.satellites) {
    antenna = typeof gps.lat === 'number' && typeof gps.lon === 'number' ? [gps.lat, gps.lon] : null;
    antennaNear = Array.isArray(gps.near) ? gps.near : null;
    updateSats(gps.satellites);
    // While the last day is being replayed, the bars and legend show that moment.
    if (replayTime == null) {
      renderSatBars(gps.satellites);
      renderSkyLegend(gps.satellites);
    }
    canvas.setAttribute('aria-label', `${gps.sats_used || 0} of ${gps.sats_visible || 0} satellites in view are used in the fix. ` +
      'The signal bars below list each one.');
    setText('skyview-meta', `${gps.sats_used || 0} used \u00b7 ${gps.sats_visible || 0} visible`);
  }

  setText('g-fix', gps.fix_mode);
  setText('g-sats', `${gps.sats_used || 0} / ${gps.sats_visible || 0}`);
  setText('g-snr', gps.best_snr || '\u2014');
  setText('g-hdop', gps.hdop != null ? gps.hdop.toFixed(2) : '\u2014');
  setText('g-pdop', gps.pdop != null ? gps.pdop.toFixed(2) : '\u2014');
  setText('g-pos', positionText(gps, d.redacted));
  setText('g-alt', gps.alt != null ? gps.alt.toFixed(1) + ' m' : '\u2014');
  // The server reports a problem below 4 satellites; 6 leaves some to spare.
  // Signal: the same lines as the key under the bars (35 good, 25 marginal).
  setRating('g-fix', rateFix(gps.fix_mode));
  setRating('g-sats', rate(gps.sats_used || 0, 6, 4));
  setRating('g-snr', gps.best_snr ? rate(gps.best_snr, 35, 25) : '');
  setRating('g-hdop', rate(gps.hdop, 2, 5));
  setRating('g-pdop', rate(gps.pdop, 3, 6));

  // Durations are worked out against the server's clock (s.epoch), so a wrong
  // clock on the viewer's machine does not change them.
  fixInfo = {
    lockedS: gps.has_fix && gps.fix_since != null ? s.epoch - gps.fix_since : null,
    exact: !!gps.fix_since_exact,
    lostS: gps.last_fix != null ? s.epoch - gps.last_fix : null,
    fetchedAt: performance.now(),
  };
  updateFixAge();

  const tx = document.getElementById('tx-indicator');
  tx.textContent = health.status === 'FAULT' ? 'Not synced' : 'Serving time';
  tx.classList.toggle('down', health.status === 'FAULT');

  colorizeOffset(secondsText(t.last_offset_s, t.last_offset), t.last_offset_s, 'h-sys-offset');
  setText('h-rms-offset', 'RMS ' + secondsText(t.rms_offset_s, t.rms_offset).replace(/^-/, ''));
  setText('h-stratum', t.stratum);
  setRating('h-stratum', rateStratum(t.stratum));
  const bound = d.sync && typeof d.sync.error_bound_s === 'number' ? d.sync.error_bound_s : null;
  setText('sum-bound', bound != null ? '\u00b1' + formatSecondsAsHuman(bound) : '\u2014');
  // On GPS the bound is microseconds; on internet time, milliseconds.
  setRating('sum-bound', rate(bound, 1e-3, 0.1));
  // The header clock shows decimals down to this.
  clockSpreadS = clockSpread(sources, sourcestats);
  updateTabStatus(health.status, s.hostname);
  setText('h-leap', 'Leap ' + t.leap_status);
  setText('h-freq', t.freq_error);
  setText('h-skew', t.skew);
  setRating('h-skew', rate(t.skew_ppm, 0.1, 1));

  setText('t-refid', t.reference_id);
  setText('t-reftime', t.ref_time);
  setText('t-interval', typeof t.update_interval_s === 'number'
    ? `${t.update_interval_s.toFixed(1)} s` : t.update_interval);
  setText('t-rootdelay', secondsText(t.root_delay_s, t.root_delay));
  setText('t-rootdisp', secondsText(t.root_dispersion_s, t.root_dispersion));
  setText('t-residfreq', t.residual_freq);
  const actStr = Object.entries(activity).map(([k, v]) => `${v} ${k}`).join(' \u00b7 ');
  setText('t-activity', actStr || '\u2014');

  setText('s-host', s.hostname);
  setText('s-ip', s.ip);
  setText('s-temp', s.temperature);
  setText('s-mem', s.memory);
  setText('s-load', s.loadavg);
  setText('s-uptime', s.uptime);
  setText('s-isolated', s.isolated_cpus);
  // A Pi slows itself down at 80 C. Load is rated against the number of cores.
  const cores = (cpu_cores && cpu_cores.length) || 1;
  setRating('s-temp', rate(s.temperature_c, 70, 80));
  setRating('s-mem', rate(parseFloat(s.memory), 80, 90));
  setRating('s-load', rate(parseFloat(s.loadavg), cores, 2 * cores));
  const ex = d.expiries || {};
  setExpiry('s-leap', ex.leap_table, d.next_leap || 'unknown', 30);
  setExpiry('s-cert', ex.nts_cert, 'no NTS certificate', 21);
  renderHoldover(d.sync, d.system.epoch);

  const ccDiv = document.getElementById('cpu-cores');
  const isolatedSet = new Set();
  if (s.isolated_cpus && s.isolated_cpus !== 'none' && s.isolated_cpus !== '\u2014') {
    s.isolated_cpus.split(',').forEach(part => {
      if (part.includes('-')) {
        const [a, b] = part.split('-').map(Number);
        for (let i = a; i <= b; i++) isolatedSet.add('cpu' + i);
      } else {
        isolatedSet.add('cpu' + part.trim());
      }
    });
  }
  ccDiv.innerHTML = cpu_cores.map(c => {
    const isIso = isolatedSet.has(c.core);
    return `<div class="core-bar">
      <span class="label ${isIso ? 'isolated' : ''}"${isIso ? ' title="Isolated core"' : ''}>${c.core.toUpperCase()}</span>
      <div class="track"><div class="fill ${isIso ? 'isolated' : ''}" style="width:${c.usage}%"></div></div>
      <span class="pct">${c.usage}%</span>
    </div>`;
  }).join('') + (isolatedSet.size > 0 ? '<div class="core-note"><span class="swatch"></span>isolated core</div>' : '');

  taiMinusUtc = typeof d.tai_minus_utc === 'number' ? d.tai_minus_utc : null;
  leapStatus = t.leap_status || '';
  renderClientInsights(d);
  renderUseCard(d);

  setText('ss-rx', Number(ss.ntp_packets_received).toLocaleString());
  setText('ss-drop', ss.ntp_packets_dropped);
  setText('ss-cmd-rx', Number(ss.command_packets_received).toLocaleString());
  setText('ss-cmd-drop', ss.command_packets_dropped);
  setText('ss-clog', ss.client_log_records);

  if (pps_history && pps_history.length > 0) {
    drawSparkline(pps_history);
    const min = Math.min(...pps_history);
    const max = Math.max(...pps_history);
    setText('pps-min', formatSecondsAsHuman(min));
    setText('pps-max', formatSecondsAsHuman(max));
    setText('pps-range', formatSecondsAsHuman(max - min));
    setRating('pps-range', rateOffset(max - min));
    setText('pps-count', pps_history.length);
  } else {
    drawSparkline([]);
    setText('pps-min', '\u2014');
    setText('pps-max', '\u2014');
    setText('pps-range', '\u2014');
    setRating('pps-range', '');
    setText('pps-count', '0');
  }
  setText('pps-irq', pps_irq.total ? pps_irq.total.toLocaleString() : '\u2014');

  const sb = document.getElementById('sources-body');
  if (sources.length === 0) {
    sb.innerHTML = '<tr><td colspan="9" class="empty">No sources</td></tr>';
  } else {
    sb.innerHTML = sources.map(src => {
      return `
      <tr>
        <td><span class="state-badge ${esc(stateClass(displayState(src)))}">${esc(displayState(src))}</span></td>
        <td>${esc(src.name)}</td>
        <td>${esc(src.stratum)}</td>
        <td>${esc(src.poll)}</td>
        <td>${reachBits(src.reach)}</td>
        <td>${esc(src.last_rx)}</td>
        <td>${esc(src.last_sample_offset)}</td>
        <td>${esc(src.margin)}</td>
        <td>${offsetBar(src.offset_s, src.error_s)}</td>
      </tr>`;
    }).join('');
  }

  const stb = document.getElementById('stats-body');
  if (sourcestats.length === 0) {
    stb.innerHTML = '<tr><td colspan="6" class="empty">No stats</td></tr>';
  } else {
    stb.innerHTML = sourcestats.map(r => `
      <tr>
        <td>${esc(r.name)}</td>
        <td>${esc(r.np)} / ${esc(r.nr)}</td>
        <td>${esc(r.span)}</td>
        <td>${esc(r.freq_skew)}</td>
        <td>${esc(r.std_dev)}</td>
        <td>${esc(r.offset)}</td>
      </tr>`).join('');
  }

  const cb = document.getElementById('clients-body');
  const view = clientsView(clients);
  if (view.total === 0) {
    cb.innerHTML = '<tr><td colspan="4" class="empty">No clients yet</td></tr>';
  } else {
    cb.innerHTML = view.sorted.map(c => `
      <tr>
        <td>${esc(c.host)}</td>
        <td>${esc(c.ntp)}</td>
        <td>${esc(c.drops)}</td>
        <td>${esc(c.last_query)}</td>
      </tr>`).join('');
  }
  const perHour = lastHistory && lastHistory.fields.ntp_requests
    ? lastValue(lastHistory.fields.ntp_requests) : null;
  setText('clients-summary', view.total === 0 ? 'No clients yet'
    : `${view.total} client${view.total === 1 ? '' : 's'} seen, ${view.recent} in the last hour` +
      (perHour != null ? ` \u00b7 about ${Math.round(perHour * 60).toLocaleString()} requests an hour` : ''));
  document.getElementById('clients-note').hidden = !d.redacted;

  if (d.visitors) {
    setText('visitor-current', d.visitors.current);
    setText('visitor-total', d.visitors.total_unique.toLocaleString());
  }
}


// "Ethernet" or "Wi-Fi -38 dBm": what carries this server's traffic, which decides
// whether clients get microseconds or milliseconds.
function linkText(link) {
  if (!link || link.kind === 'none') return '\u2014';
  return link.signal_dbm != null ? `${link.kind} ${Math.round(link.signal_dbm)} dBm` : link.kind;
}

// Show an expiry date with the days left, coloured once it is close.
function setExpiry(id, item, fallback, warnDays) {
  const el = document.getElementById(id);
  if (!el) return;
  if (!item) { el.textContent = fallback; el.className = 'stat-val'; return; }
  const days = item.days;
  el.textContent = days < 0 ? `${item.expires} (expired)` : `${item.expires} (${days} d)`;
  el.className = 'stat-val ' + (days < 0 ? 'bad' : days < warnDays ? 'warn' : 'good');
}

// While the clock is not disciplined by GPS, say since when, what it uses
// instead, and how far off chrony says it could be.
function renderHoldover(sync, serverNow) {
  const banner = document.getElementById('holdover-banner');
  if (!sync || sync.on_gps !== false) { banner.hidden = true; return; }
  banner.hidden = false;
  const ref = sync.reference || '';
  // Still naming PPS (or nothing) as the reference means no other source has
  // taken over: the clock is coasting on its own.
  const freeRunning = !ref || ref.includes('()') || ref.includes('(PPS)');
  // The snapshot's clock reading is taken a moment before the sync state, so
  // clamp at zero rather than show a negative duration.
  const lost = sync.last_on_gps != null ? Math.max(0, serverNow - sync.last_on_gps) : null;
  setText('holdover-text', freeRunning ? 'GPS lost: free-running' : 'GPS lost: on internet time');
  const parts = [];
  if (lost != null) parts.push(`last on GPS ${formatDuration(lost)} ago`);
  else if (sync.since != null) parts.push(`${sync.since_exact ? '' : 'over '}${formatDuration(Math.max(0, serverNow - sync.since))} without GPS`);
  if (!freeRunning) parts.push(`now using ${ref}`);
  else if (ref.includes('(PPS)')) parts.push('no pulses arriving; chrony has not switched source yet');
  if (sync.error_bound_s != null) parts.push(`error bound \u00b1${formatSecondsAsHuman(sync.error_bound_s).replace(/^-/, '')}`);
  setText('holdover-detail', parts.join(' \u00b7 '));
}

function generateFunFact(d) {
  // Facts are checked statements. The ones that use live numbers are only
  // offered when those numbers mean something (on GPS, data available).
  const t = d.tracking || {};
  const g = d.gps || {};
  const hasOffset = typeof t.last_offset_s === 'number';
  const seconds = hasOffset ? Math.abs(t.last_offset_s) : null;
  const offsetText = hasOffset ? esc(formatSecondsAsHuman(seconds)) : '';
  const onGps = d.sync ? d.sync.on_gps : t.stratum === '1';
  const sats = g.sats_used || 0;
  const visible = g.sats_visible || 0;
  const ntpRx = parseInt(d.serverstats && d.serverstats.ntp_packets_received, 10) || 0;
  const freq = typeof t.frequency_ppm === 'number' ? t.frequency_ppm : null;
  const ppsTotal = (d.pps_irq && d.pps_irq.total) || 0;
  const hl = v => `<span class="hl">${v}</span>`;
  const amber = hl;
  const meters = m => (m < 0.001 ? (m * 1000).toFixed(2) + ' mm'
    : m < 1 ? (m * 100).toFixed(1) + ' cm' : m < 1000 ? m.toFixed(1) + ' m' : (m / 1000).toFixed(2) + ' km');
  const times = v => Math.round(v).toLocaleString() + '×';

  const live = [];
  if (hasOffset && seconds > 0) {
    live.push(
      `In ${hl(offsetText)}, this server's last correction, light travels ${amber(meters(seconds * 299792458))}.`,
      `A signal in copper or optical fibre covers about two thirds of light's speed: ${amber(meters(seconds * 2e8))} in this server's last correction of ${hl(offsetText)}.`,
      `A blink takes about 100 ms, ${amber(times(0.1 / seconds))} longer than this server's last correction of ${hl(offsetText)}.`,
      `One frame of a 24 fps film lasts 41.7 ms, ${amber(times(0.0417 / seconds))} longer than this server's last correction.`,
    );
  }
  if (onGps && visible > 0) {
    live.push(`Right now ${hl(`${sats} of ${visible}`)} satellites in view are used to discipline this clock, each about ${amber('20,200 km')} up, moving at about ${amber('14,000 km/h')}.`);
  }
  if (freq != null) {
    live.push(`This Pi's crystal runs ${hl(Math.abs(freq).toFixed(2) + ' ppm ' + (freq > 0 ? 'fast' : 'slow'))}: left alone it would gain or lose ${amber((Math.abs(freq) * 86.4).toFixed(0) + ' ms')} a day. chrony measures that against GPS and cancels it.`);
  }
  if (ppsTotal > 0) live.push(`The GPS has sent ${hl(ppsTotal.toLocaleString())} timing pulses since this Pi booted. It sends them only while it has a fix.`);
  if (ntpRx > 0) live.push(`chrony has answered ${hl(ntpRx.toLocaleString())} NTP requests since it last started.`);

  const fixed = [
    `One second is defined as ${hl('9,192,631,770')} oscillations of a caesium-133 atom, a definition in use since ${amber('1967')}.`,
    `GPS satellite clocks run about ${hl('38 microseconds a day')} fast compared with clocks on the ground, from relativity. The system corrects for it; without that, positions would drift by roughly ${amber('10 km a day')}.`,
    `GPS time began at midnight on ${hl('6 January 1980')} and has no leap seconds, so it is now ${amber('18 seconds')} ahead of UTC.`,
    `International Atomic Time has no leap seconds either: ${hl('UTC = TAI − 37 s')} today.`,
    `There have been ${hl('27 leap seconds')} since 1972, all of them positive. The last was on ${amber('31 December 2016')}, and in 2022 metrologists voted to stop adding them by 2035.`,
    `A position needs at least ${hl('4 satellites')}: three for position and a fourth to solve for the receiver's own clock error.`,
    `GPS signals reach the ground at around ${hl('−130 dBm')}, below the background noise. Receivers dig them out by correlating with each satellite's known code.`,
    `GPS satellites are about ${hl('20,200 km')} up; their signals take about ${amber('67 ms')} to arrive.`,
    `One cycle of the GPS L1 carrier (${hl('1575.42 MHz')}) lasts ${amber('0.63 ns')}.`,
    `An NTP timestamp has ${hl('32 bits')} of seconds since 1900 and ${hl('32 bits')} of fraction, a resolution of about ${amber('233 picoseconds')}.`,
    `NTP's 32-bit seconds count wraps around in ${hl('February 2036')}; NTP software handles it by working out which 136-year era it is in.`,
    `An NTP request is a ${hl('48-byte')} packet, ${amber('76 bytes')} with its UDP and IPv4 headers.`,
    `The first NTP specification, ${hl('RFC 958')}, was published in ${amber('1985')}. The current version, NTPv4, is ${hl('RFC 5905')} (2010).`,
    `NTS (Network Time Security, ${hl('RFC 8915')}) lets a client check that the time really came from this server and was not altered on the way.`,
    `Stratum counts steps from a reference clock: GPS is stratum 0, a server disciplined directly by it is ${hl('stratum 1')}, its clients are stratum 2.`,
    `Without a pulse-per-second signal, timing from GPS's serial NMEA messages is good to milliseconds at best. ${hl('PPS')} brings it to around a microsecond or better.`,
    `Quartz crystals change rate with temperature, typically by ${hl('a fraction of a ppm per \u00b0C')}. The Frequency and Temperature chart below shows this Pi's.`,
    `Time runs slower lower down: optical clocks can measure the difference between two heights ${hl('one metre')} apart.`,
    `The best optical atomic clocks would drift by ${hl('less than a second')} over the age of the universe.`,
    `The day is getting longer by about ${hl('1.7 ms per century')} on average as tides slow the Earth's spin.`,
    `John Harrison's H4 marine timekeeper lost only about ${hl('5 seconds')} on its 81-day trial voyage to Jamaica in 1761–62.`,
    `Before 1967 the second was defined as ${hl('1/86,400')} of a mean solar day; the Earth's rotation proved too irregular.`,
    `Great Britain's railways adopted a single "railway time" from the ${hl('1840s')}; before that each town kept its own local time.`,
    `Greenwich was chosen as the prime meridian in ${hl('1884')}. UTC, kept by atomic clocks, became the world's time standard in ${amber('1972')}.`,
    `EU financial rules (MiFID II) require the fastest trading systems to timestamp to within ${hl('100 microseconds')} of UTC.`,
    `chrony was written by ${hl('Richard Curnow')} in the late 1990s for machines on intermittent dial-up connections; it is now the default on many Linux distributions.`,
  ];
  const facts = live.concat(fixed);
  return facts[Math.floor(Math.random() * facts.length)];
}

// ============================================================================
// Colours. The page's colours are CSS variables (they change with the light
// and dark themes); drawings read them from there instead of hard-coding them.
// ============================================================================
function palette() {
  const css = window.getComputedStyle ? getComputedStyle(document.documentElement) : null;
  const v = (name, fallback) => {
    const value = css && css.getPropertyValue(name);
    return value && String(value).trim() ? String(value).trim() : fallback;
  };
  return {
    accent: v('--accent', '#1f5fc4'), ok: v('--ok', '#177a3a'), warn: v('--warn', '#8f6200'),
    alert: v('--alert', '#b54708'), bad: v('--bad', '#c62828'),
    // Chart lines, used in this order.
    series1: v('--series-1', '#2a78d6'), series2: v('--series-2', '#eb6834'), series3: v('--series-3', '#1baf7a'),
    text: v('--text', '#24292f'), muted: v('--muted', '#5b6573'), grid: v('--grid', 'rgba(91,101,115,0.22)'),
    surface: v('--surface', '#ffffff'),
    // The globe's outline, and what goes round its labels: over the pictures
    // of the Earth these differ (see ON_EARTH).
    edge: v('--muted', '#5b6573'), halo: null,
  };
}

// ============================================================================
// History charts: /api/history returns averages over equal time buckets; the
// charts are drawn as plain SVG so the page needs no chart library.
// ============================================================================
const SVG_NS = 'http://www.w3.org/2000/svg';
const HISTORY_REFRESH_MS = 5 * 60 * 1000;
let historyRange = '24h';
// What each chart last drew, for the crosshair readout: id -> {series, times}.
const chartData = {};

function svgEl(name, attrs) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

// The lowest and highest non-null value across several series, or null.
// With `robust`, the 2nd and 98th percentiles instead, so one spike (a
// restart, a moment off GPS) does not flatten everything else into a line;
// values beyond them are drawn at the edge.
function seriesRange(lists, robust) {
  const all = [];
  for (const values of lists) for (const v of values) if (v != null) all.push(v);
  if (all.length === 0) return null;
  all.sort((a, b) => a - b);
  const pick = q => all[Math.min(all.length - 1, Math.floor(q * all.length))];
  let lo = robust && all.length >= 20 ? pick(0.02) : all[0];
  let hi = robust && all.length >= 20 ? pick(0.98) : all[all.length - 1];
  if (lo === hi) { lo -= 1e-9 + Math.abs(lo) * 0.05; hi += 1e-9 + Math.abs(hi) * 0.05; }
  const margin = (hi - lo) * 0.08;
  return [lo - margin, hi + margin];
}

// SVG path for one series, broken wherever a bucket has no data.
function linePath(values, w, h, lo, hi, pad) {
  const stepX = values.length > 1 ? w / (values.length - 1) : w;
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    const x = (i * stepX).toFixed(1);
    const clipped = Math.min(hi, Math.max(lo, v));
    const y = (pad + (h - 2 * pad) * (1 - (clipped - lo) / (hi - lo))).toFixed(1);
    d += (pen ? 'L' : 'M') + x + ',' + y + ' ';
    pen = true;
  });
  return d;
}

// The plain lowest and highest values of one series, for its legend.
function minMax(values) {
  const known = values.filter(v => v != null);
  return known.length ? [Math.min(...known), Math.max(...known)] : null;
}

function lastValue(values) {
  for (let i = values.length - 1; i >= 0; i--) if (values[i] != null) return values[i];
  return null;
}

// Index of the first bucket where any of the lists has a value, or -1.
function firstDataIndex(lists) {
  let first = -1;
  for (const values of lists) {
    const i = values.findIndex(v => v != null);
    if (i >= 0 && (first < 0 || i < first)) first = i;
  }
  return first;
}

// Draw a chart of up to a few series. Each series: {values, color, label,
// format, axis, robust, minSpan}. Series on the same axis ('left' or 'right')
// share a scale; `robust` scales that axis to the 2nd-98th percentile, and
// `minSpan` is the least range of values the axis covers. The top and bottom
// of each axis are labelled; `times` (epoch seconds per bucket) feed the
// crosshair readout.
function drawHistoryChart(id, series, times) {
  const svg = document.getElementById(id);
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  const rect = svg.getBoundingClientRect();
  const w = rect.width || 600;
  const h = rect.height || 120;
  const pad = 8;
  const colours = palette();
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  for (let i = 1; i < 4; i++) {
    const y = pad + (h - 2 * pad) * i / 4;
    svg.appendChild(svgEl('line', { x1: 0, x2: w, y1: y, y2: y,
      stroke: colours.grid, 'stroke-dasharray': '2,3' }));
  }
  const legend = document.getElementById(id + '-legend');
  legend.textContent = '';
  let drew = false;
  const described = [];
  for (const axis of ['left', 'right']) {
    const group = series.filter(s => (s.axis || 'left') === axis);
    const range = seriesRange(group.map(s => s.values), group.some(s => s.robust));
    if (!range) continue;
    // A minimum height, so that noise far below what matters is not
    // stretched to fill the chart.
    const minSpan = Math.max(0, ...group.map(s => s.minSpan || 0));
    if (range[1] - range[0] < minSpan) {
      const mid = (range[0] + range[1]) / 2;
      range[0] = mid - minSpan / 2;
      range[1] = mid + minSpan / 2;
    }
    for (const s of group) {
      svg.appendChild(svgEl('path', { d: linePath(s.values, w, h, range[0], range[1], pad),
        fill: 'none', stroke: s.color, 'stroke-width': 1.4, 'vector-effect': 'non-scaling-stroke' }));
      drew = true;
    }
    // Value labels at the top and bottom of this axis, in its first series' units.
    const fmt = group[0].format;
    const anchor = axis === 'left' ? 'start' : 'end';
    const x = axis === 'left' ? 3 : w - 3;
    for (const [value, y] of [[range[1], pad + 9], [range[0], h - pad - 2]]) {
      svg.appendChild(svgEl('text', { x, y, 'text-anchor': anchor, class: 'axis-label',
        fill: group.length === 1 ? group[0].color : colours.muted })).textContent = fmt(value);
    }
  }
  for (const s of series) {
    const item = document.createElement('span');
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = s.color;
    item.appendChild(swatch);
    const now = lastValue(s.values);
    const range = minMax(s.values);
    item.appendChild(document.createTextNode(
      `${s.label} ${now == null ? '—' : s.format(now)}` +
      (range ? ` (${s.format(range[0])} – ${s.format(range[1])})` : '')));
    legend.appendChild(item);
    if (now != null) described.push(`${s.label} now ${s.format(now)}`);
  }
  if (!drew) {
    svg.appendChild(svgEl('text', { x: '50%', y: '50%', 'text-anchor': 'middle',
      fill: colours.muted, class: 'axis-label' }))
      .textContent = 'No data yet: one sample is recorded each minute';
  }
  const title = (svg.closest('.history-panel') || {}).querySelector;
  const name = title ? svg.closest('.history-panel').querySelector('.history-title').textContent : id;
  svg.setAttribute('aria-label', `${name} chart. ${described.join('; ') || 'No data yet'}.`);
  chartData[id] = { series, times: times || [] };
}

// Health as a coloured band: one block per bucket, empty where nothing was recorded.
function drawHealthBand(id, values, times) {
  const svg = document.getElementById(id);
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  const rect = svg.getBoundingClientRect();
  const w = rect.width || 600;
  const h = rect.height || 22;
  const colours = palette();
  const healthColours = [colours.ok, colours.warn, colours.bad];   // OK, DEGRADED, FAULT
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const bw = w / Math.max(1, values.length);
  const time = [0, 0, 0];
  values.forEach((v, i) => {
    if (v == null) return;
    time[v] += 1;
    svg.appendChild(svgEl('rect', { x: (i * bw).toFixed(2), y: 0,
      width: (bw + 0.6).toFixed(2), height: h, fill: healthColours[v], opacity: 0.9 }));
  });
  const recorded = time[0] + time[1] + time[2];
  const legend = document.getElementById(id + '-legend');
  const names = ['OK', 'Degraded', 'Fault'];
  legend.textContent = '';
  if (recorded === 0) legend.textContent = 'no data yet';
  else names.forEach((name, i) => {
    const item = document.createElement('span');
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = healthColours[i];
    item.appendChild(swatch);
    item.appendChild(document.createTextNode(`${name} ${Math.round(100 * time[i] / recorded)}%`));
    legend.appendChild(item);
  });
  svg.setAttribute('aria-label', 'Health over time: ' + (recorded === 0 ? 'no data yet'
    : names.map((name, i) => `${name} ${Math.round(100 * time[i] / recorded)}%`).join(', ')));
  chartData[id] = { series: [{ values, label: 'health', format: v => names[v] || '—' }], times: times || [] };
}

function renderSummary(sum, range) {
  const el = document.getElementById('hist-summary');
  if (!sum || sum.on_gps_pct == null) { el.textContent = 'no history recorded yet'; return; }
  const pct = sum.on_gps_pct;
  const cls = pct >= 99.9 ? 'good' : pct >= 99 ? 'warn' : 'bad';
  el.textContent = '';
  const strong = document.createElement('span');
  strong.className = cls;
  strong.textContent = `On GPS ${pct.toFixed(pct >= 99.95 || pct < 10 ? 1 : 2)}%`;
  el.appendChild(strong);
  el.appendChild(document.createTextNode(' · ' + outagesText(sum, range)));
}

function outagesText(sum, range) {
  const rest = [];
  rest.push(sum.outages === 0 ? 'no outages'
    : `${sum.outages} outage${sum.outages === 1 ? '' : 's'}, longest ${formatDuration(sum.longest_outage_s)}`);
  if (sum.ongoing_outage_since != null) rest.push('one is ongoing');
  if (range) rest.push(`over ${formatDuration(sum.minutes_recorded * 60)} recorded in the last ${range}`);
  return rest.join(' · ');
}

// Daily frequency at a fixed temperature: what is left moves only as the
// crystal ages. Plotted as points per day with the trend in the legend.
function renderAgeing(a) {
  const daily = (a && a.daily) || [];
  drawHistoryChart('hist-ageing', [
    { values: daily.map(d => d[1]), color: palette().series1, label: `at ${a ? a.reference_c : 40} °C`,
      format: v => v.toFixed(3) + ' ppm', minSpan: 0.05 },
  ], daily.map(d => d[0]));
  const legend = document.getElementById('hist-ageing-legend');
  const note = document.createElement('span');
  if (!a || daily.length < 3) {
    note.textContent = `needs 3 days on GPS (${daily.length} so far)`;
  } else {
    note.textContent = `trend ${a.trend_ppm_per_month >= 0 ? '+' : ''}${a.trend_ppm_per_month.toFixed(3)} ppm/month` +
      ` · temperature effect ${a.temp_coeff_ppm_per_c.toFixed(3)} ppm/°C`;
  }
  legend.appendChild(note);
}

// Time labels for the x axis, in the server's zone: clock times for a day or
// less, dates for longer.
function timeLabel(epochSeconds, spanSeconds) {
  const d = new Date(epochSeconds * 1000);
  const opts = spanSeconds <= 2 * 86400
    ? { timeZone: SERVER_TZ, hour: '2-digit', minute: '2-digit', hour12: false }
    : { timeZone: SERVER_TZ, month: 'short', day: 'numeric' };
  return new Intl.DateTimeFormat('en-US', opts).format(d);
}

function renderTimeAxis(times) {
  const axis = document.getElementById('hist-axis');
  axis.textContent = '';
  if (times.length < 2) return;
  const span = times[times.length - 1] - times[0];
  // Up to five labels, without repeats when there are only a few points.
  const shown = [];
  for (let k = 0; k <= 4; k++) {
    const text = timeLabel(times[Math.round(k * (times.length - 1) / 4)], span);
    if (shown[shown.length - 1] !== text) shown.push(text);
  }
  for (const text of shown) {
    const label = document.createElement('span');
    label.textContent = text;
    axis.appendChild(label);
  }
}

function renderHistory(h) {
  const f = h.fields;
  const colours = palette();
  // While the history is shorter than the range, start the charts at the
  // first sample instead of squeezing everything into the right-hand edge.
  const names = Object.keys(f);
  const first = Math.max(0, firstDataIndex(names.map(n => f[n])));
  const cut = values => (values || []).slice(first);
  const times = cut(f.health.map((_, i) => h.start + (i + 0.5) * h.step));
  const ns = v => formatSecondsAsHuman(v);
  drawHistoryChart('hist-offset', [
    { values: cut(f.pps_offset_s), color: colours.series1, label: 'PPS', format: ns, robust: true },
    { values: cut(f.last_offset_s), color: colours.series2, label: 'clock correction', format: ns,
      axis: 'right', robust: true },
  ], times);
  drawHistoryChart('hist-freq', [
    { values: cut(f.frequency_ppm), color: colours.series1, label: 'frequency', format: v => v.toFixed(3) + ' ppm' },
    { values: cut(f.temperature_c), color: colours.series2, label: 'CPU', format: v => v.toFixed(1) + ' °C', axis: 'right' },
  ], times);
  drawHistoryChart('hist-gps', [
    { values: cut(f.sats_used), color: colours.series1, label: 'satellites used', format: v => v.toFixed(1) },
    { values: cut(f.best_snr), color: colours.series2, label: 'best signal', format: v => v.toFixed(0) + ' dB-Hz', axis: 'right' },
  ], times);
  // Traffic: the history stores counts per minute; show them per hour.
  const perHour = values => cut(values).map(v => (v == null ? null : v * 60));
  const count = v => Math.round(v).toLocaleString() + '/h';
  drawHistoryChart('hist-traffic', [
    { values: perHour(f.ntp_requests), color: colours.series1, label: 'requests', format: count },
    { values: perHour(f.nts_requests), color: colours.series3, label: 'NTS', format: count },
    { values: perHour(f.ntp_dropped), color: colours.series2, label: 'dropped', format: count },
  ], times);
  renderAgeing(h.ageing);
  drawHealthBand('hist-health', cut(f.health), times);
  renderSummary(h.summary, h.range);
  renderTimeAxis(times);
  const shown = times.length * h.step;
  setText('hist-note', `${first > 0 ? `${formatDuration(shown)} recorded so far, of ` : ''}${h.range}` +
    ` · each point averages ${formatDuration(h.step)} · point at a chart for values`);
}

async function fetchHistory() {
  try {
    const res = await fetch('/api/history?range=' + encodeURIComponent(historyRange),
                            { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const h = await res.json();
    lastHistory = h;
    renderHistory(h);
    if (h.range === '24h') useDayHistory(h);
  } catch (e) {
    setText('hist-note', 'history unavailable');
    console.error(e);
  }
}
let lastHistory = null;

// The "On GPS (24 h)" tile always uses the last 24 hours, whatever range the
// charts show.
async function fetchDaySummary() {
  if (historyRange === '24h') return;   // fetchHistory already covers it
  try {
    const res = await fetch('/api/history?range=24h', { cache: 'no-store' });
    if (res.ok) useDayHistory(await res.json());
  } catch (e) { /* the tile keeps its last value */ }
}

function updateGpsTile(sum) {
  const el = document.getElementById('sum-ongps');
  if (!el) return;
  if (!sum || sum.on_gps_pct == null) {
    el.textContent = '—';
    setText('sum-outages', 'no history yet');
    return;
  }
  const pct = sum.on_gps_pct;
  el.textContent = `${pct.toFixed(pct >= 99.95 || pct < 10 ? 1 : 2)}%`;
  el.classList.remove('good', 'warn', 'bad');
  el.classList.add(rate(pct, 99.9, 99));
  setText('sum-outages', outagesText(sum, null));
}

document.querySelectorAll('#history-range button').forEach(button => {
  button.addEventListener('click', () => {
    historyRange = button.dataset.range;
    document.querySelectorAll('#history-range button').forEach(b => {
      b.classList.toggle('active', b === button);
      b.setAttribute('aria-pressed', b === button ? 'true' : 'false');
    });
    fetchHistory();
  });
});

// Crosshair: pointing at any history chart shows the time and that chart's
// values there.
function chartReadout(id, fraction) {
  const data = chartData[id];
  if (!data) return null;
  const n = Math.max(...data.series.map(s => s.values.length), 0);
  if (n === 0) return null;
  const i = Math.min(n - 1, Math.max(0, Math.round(fraction * (n - 1))));
  const lines = data.series.map(s => `${s.label}: ${s.values[i] == null ? '—' : s.format(s.values[i])}`);
  const t = data.times[i];
  const when = t != null ? new Intl.DateTimeFormat('en-US', {
    timeZone: SERVER_TZ, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(t * 1000)) : '';
  return { index: i, text: [when].concat(lines).filter(Boolean).join('\n') };
}

document.querySelectorAll('.chart-box').forEach(box => {
  const svg = box.querySelector('svg');
  const line = document.createElement('div');
  line.className = 'crosshair';
  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  box.appendChild(line);
  box.appendChild(tip);
  const hide = () => { line.style.display = 'none'; tip.style.display = 'none'; };
  box.addEventListener('mouseleave', hide);
  box.addEventListener('mousemove', ev => {
    const r = box.getBoundingClientRect();
    const fraction = (ev.clientX - r.left) / r.width;
    const out = chartReadout(svg.id, fraction);
    if (!out) { hide(); return; }
    line.style.display = 'block';
    line.style.left = `${fraction * 100}%`;
    tip.style.display = 'block';
    tip.textContent = out.text;
    tip.style.left = fraction > 0.6 ? '' : `${fraction * 100 + 2}%`;
    tip.style.right = fraction > 0.6 ? `${(1 - fraction) * 100 + 2}%` : '';
  });
});

// ============================================================================
// Signal bars: one per satellite, sorted by number, height for signal strength.
// ============================================================================
// The antenna's position, to 5 decimals (about a metre). Public viewers get
// no coordinates from the server (redact() in chrony_dashboard.py), so say so
// rather than show a dash that looks like a missing fix.
function positionText(gps, redacted) {
  if (redacted) return 'Hidden for public viewers';
  if (!gps || !gps.has_fix || gps.lat == null || gps.lon == null) return '\u2014';
  const lat = `${Math.abs(gps.lat).toFixed(5)}\u00B0 ${gps.lat < 0 ? 'S' : 'N'}`;
  const lon = `${Math.abs(gps.lon).toFixed(5)}\u00B0 ${gps.lon < 0 ? 'W' : 'E'}`;
  return `${lat}, ${lon}`;
}

function satBarsHtml(satellites) {
  if (!satellites || satellites.length === 0) return '<div class="empty">no satellites listed</div>';
  // Grouped by system, then by number.
  const order = (a, b) => gnssRank(a.gnss) - gnssRank(b.gnss) || (a.prn || 0) - (b.prn || 0);
  return satellites.slice().sort(order).map(s => {
    const ss = Math.max(0, s.ss || 0);
    const pct = Math.min(100, (ss / 50) * 100);
    const cls = (s.used ? 'used' : ss >= 25 ? 'heard' : ss > 0 ? 'weak' : 'silent') +
      (String(s.prn) === hoverPrn ? ' hover' : '');
    const system = s.gnss && s.gnss !== 'other' ? ` (${esc(s.gnss)})` : '';
    return `<div class="sat-bar ${cls}" title="Satellite ${esc(s.prn)}${system}: ${ss ? ss + ' dB-Hz' : 'no signal'}${s.used ? ', used in the fix' : ''}" data-prn="${esc(s.prn)}">` +
      `<div class="sat-track"><div class="sat-ss">${ss ? Math.round(ss) : ''}</div>` +
      `<div class="sat-fill" style="height:${pct.toFixed(0)}%"></div></div>` +
      `<div class="sat-prn">${esc(s.prn)}</div></div>`;
  }).join('');
}

function renderSatBars(satellites) {
  const el = document.getElementById('sat-bars');
  if (!el) return;
  el.innerHTML = satBarsHtml(satellites);
  const heard = (satellites || []).filter(s => (s.ss || 0) > 0).length;
  el.setAttribute('aria-label', `${heard} of ${(satellites || []).length} satellites have a signal`);
}

// ============================================================================
// Sky visibility map, from /api/skymap: where satellites are heard over days.
// ============================================================================
const SKYMAP_REFRESH_MS = 10 * 60 * 1000;
let lastSkymap = null;

// A cell's verdict: blocked (passed through but rarely heard), weak, good,
// or too few passes to tell.
function skyCellClass(cell) {
  if (cell.passes < 30) return 'unknown';
  if (cell.heard_pct < 20) return 'blocked';
  if ((cell.mean_snr || 0) < 25) return 'weak';
  return 'good';
}

// Compass directions (8 sectors) where most of the low sky (10-45 degrees
// up) is blocked: walls, roofs and windows block an antenna's view low down
// first. Below 10 degrees satellites are often lost anyway.
function blockedDirections(cells) {
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const tally = names.map(() => ({ blocked: 0, known: 0 }));
  for (const c of cells) {
    if (c.el < 10 || c.el >= 45) continue;
    const verdict = skyCellClass(c);
    if (verdict === 'unknown') continue;
    const sector = Math.round(((c.az + 5) % 360) / 45) % 8;
    tally[sector].known += 1;
    if (verdict === 'blocked') tally[sector].blocked += 1;
  }
  return names.filter((_, i) => tally[i].known >= 2 && tally[i].blocked / tally[i].known >= 0.5);
}

// The key to the reception map painted behind the sky, and which directions
// it shows as blocked.
function renderSkymapLegend(map) {
  const legend = document.getElementById('skymap-legend');
  if (!legend || !map) return;
  const fill = skyCellFills(palette());
  legend.textContent = '';
  for (const [cls, label] of [['good', 'heard well'], ['weak', 'weak'], ['blocked', 'blocked'], ['unknown', 'not enough passes yet']]) {
    const item = document.createElement('span');
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = fill[cls];
    item.appendChild(swatch);
    item.appendChild(document.createTextNode(label));
    legend.appendChild(item);
  }
  const blocked = blockedDirections(map.cells);
  const note = document.createElement('span');
  note.textContent = map.cells.length === 0 ? 'collecting: satellites are counted once a minute'
    : blocked.length ? `mostly blocked towards ${blocked.join(', ')}` : 'no blocked direction found';
  legend.appendChild(note);
  skyDirty = true;
}

// The antenna score now, and what it was a week ago if the record goes back that far.
function antennaScoreText(map, nowSeconds) {
  if (!map || map.score == null) return 'collecting';
  const before = (map.scores || []).filter(([day]) => day <= nowSeconds - 7 * 86400).pop();
  return `${Math.round(map.score)} of 100` + (before ? ` (${Math.round(before[1])} a week ago)` : '');
}

function renderAntennaScore(map) {
  setText('g-score', antennaScoreText(map, serverNow().getTime() / 1000));
  setRating('g-score', map && map.score != null ? rate(map.score, 75, 50) : '');
}

async function fetchSkymap() {
  try {
    const res = await fetch('/api/skymap', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    lastSkymap = await res.json();
    renderSkymapLegend(lastSkymap);
    renderAntennaScore(lastSkymap);
  } catch (e) {
    console.error(e);
  }
}

// ============================================================================
// Offsets as a picture: where each source puts the time, on a scale that is
// even in powers of ten (1 ns ... 100 ms each side), with its error margin.
// ============================================================================
function offsetPosition(seconds) {
  const lo = 1e-9;
  const decades = 8;   // 1 ns to 100 ms
  const size = Math.min(decades, Math.max(0, Math.log10(Math.max(Math.abs(seconds), lo) / lo)));
  return 50 + Math.sign(seconds) * (size / decades) * 50;   // percent across the bar
}

function offsetBar(offset, error) {
  if (typeof offset !== 'number') return '';
  const x = offsetPosition(offset);
  const lo = typeof error === 'number' ? offsetPosition(offset - error) : x;
  const hi = typeof error === 'number' ? offsetPosition(offset + error) : x;
  const cls = rateAgreement(offset, error);
  return `<svg class="offset-bar" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true">` +
    `<line class="zero" x1="50" x2="50" y1="0" y2="12"></line>` +
    `<line class="margin" x1="${Math.min(lo, hi).toFixed(1)}" x2="${Math.max(lo, hi).toFixed(1)}" y1="6" y2="6"></line>` +
    `<circle class="dot ${cls}" cx="${x.toFixed(1)}" cy="6" r="2.6"></circle></svg>`;
}

// ============================================================================
// Clients: a one-line summary, and the list sorted by most recent request.
// ============================================================================
function clientsView(clients) {
  const real = (clients || []).filter(c => c.host !== '127.0.0.1' && c.host !== '::1');
  const sorted = real.slice().sort((a, b) => (a.last_s == null ? Infinity : a.last_s) - (b.last_s == null ? Infinity : b.last_s));
  const recent = real.filter(c => c.last_s != null && c.last_s < 3600).length;
  return { sorted, total: real.length, recent };
}

// Each satellite's trail, refreshed every minute.
const TRAILS_REFRESH_MS = 60 * 1000;
async function fetchTrails() {
  try {
    const res = await fetch('/api/trails', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const trails = {};
    for (const t of (await res.json()).trails || []) trails[String(t.prn)] = t.points;
    lastTrails = trails;
    skyDirty = true;
  } catch (e) {
    console.error(e);
  }
}

// ============================================================================
// The browser tab: a coloured dot and the status in the title, so the
// server's state shows from another tab.
// ============================================================================
// Search engines run this page too, and would index "● OK · host" as its
// title and a coloured dot as its icon. They keep the page's own.
function isCrawler(userAgent) {
  return /bot|crawl|spider|slurp|preview/i.test(userAgent || '');
}
let lastTabStatus = null;
function updateTabStatus(status, host) {
  const label = status || 'NO LINK';
  if (isCrawler(typeof navigator === 'undefined' ? '' : navigator.userAgent)) return;
  if (label === lastTabStatus) return;
  lastTabStatus = label;
  const words = { OK: 'OK', DEGRADED: 'Degraded', FAULT: 'Fault' }[label] || 'No connection';
  document.title = `● ${words} · ${host || 'Time Server'}`;
  const colours = palette();
  const colour = label === 'OK' ? colours.ok : label === 'DEGRADED' ? colours.warn : colours.bad;
  try {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const g = c.getContext('2d');
    g.fillStyle = colour;
    g.beginPath();
    g.arc(16, 16, 13, 0, 2 * Math.PI);
    g.fill();
    const link = document.getElementById('favicon');
    if (link) {
      link.type = 'image/png';
      link.href = c.toDataURL('image/png');
    }
  } catch (e) { /* no canvas: the title still says it */ }
}

// ============================================================================
// Wall display (?display): only the clock, the status and the key numbers.
// ============================================================================
const DISPLAY_MODE = new URLSearchParams(window.location ? window.location.search : '').has('display');
if (DISPLAY_MODE && document.body.classList) document.body.classList.add('display-mode');

// Open/closed state of the collapsible sections, remembered per browser.
document.querySelectorAll('details.collapsible').forEach(d => {
  const key = 'details:' + d.id;
  try { if (localStorage.getItem(key) === 'open') d.open = true; } catch (e) { /* private mode */ }
  d.addEventListener('toggle', () => {
    try { localStorage.setItem(key, d.open ? 'open' : 'closed'); } catch (e) { /* ignore */ }
    if (d.open) { skyDirty = true; if (lastHistory) renderHistory(lastHistory); renderStability(lastStability); }
  });
});

// ============================================================================
// Colour theme: the device's own setting ("auto") unless the viewer picks
// light or dark with the switch in the header. The choice is kept in this
// browser; theme.js applies it before the page is first painted.
// ============================================================================
const THEME_KEY = 'theme';
function themeChoice(stored) {
  return stored === 'light' || stored === 'dark' ? stored : 'auto';
}

// Drawings take their colours from the theme, so draw them again.
function redrawForTheme() {
  lastTabStatus = null;
  renderSkymapLegend(lastSkymap);
  skyDirty = true;
  renderStability(lastStability);
  if (lastDay) renderForecast(lastDay);
  if (lastHistory) renderHistory(lastHistory);
  if (lastStatus) render(lastStatus);
}

function applyTheme(choice) {
  const root = document.documentElement;
  if (!root) return;
  if (choice === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
  document.querySelectorAll('#theme-switch button').forEach(button => {
    const on = button.dataset.themeChoice === choice;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

let savedTheme = null;
try { savedTheme = localStorage.getItem(THEME_KEY); } catch (e) { /* private mode */ }
applyTheme(themeChoice(savedTheme));
document.querySelectorAll('#theme-switch button').forEach(button => {
  button.addEventListener('click', () => {
    const choice = themeChoice(button.dataset.themeChoice);
    try {
      if (choice === 'auto') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, choice);
    } catch (e) { /* private mode: the choice lasts until the page is closed */ }
    applyTheme(choice);
    redrawForTheme();
  });
});
if (window.matchMedia) {
  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  if (scheme.addEventListener) scheme.addEventListener('change', redrawForTheme);
}

// ============================================================================
// Clock stability: /api/stability, which the server works out from the
// minute-by-minute history every ten minutes.
// ============================================================================
const STABILITY_REFRESH_MS = 10 * 60 * 1000;
let lastStability = null;

// A span of seconds for an axis or a readout: "1 min", "17 min", "4.6 h".
function spanText(seconds) {
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86400) return `${+(seconds / 3600).toFixed(1)} h`;
  return `${+(seconds / 86400).toFixed(1)} d`;
}

// A very small ratio as people write them: 1.4\u00d710\u207b\u2079.
function ratioText(value) {
  const [mantissa, exponent] = value.toExponential(1).split('e');
  const raised = [...String(Number(exponent))].map(c => (c === '-' ? '\u207b'
    : '\u2070\u00b9\u00b2\u00b3\u2074\u2075\u2076\u2077\u2078\u2079'[Number(c)])).join('');
  return `${mantissa}\u00d710${raised}`;
}

// Empty an SVG chart and size its drawing space to the space it has on the page.
function startChart(id, fallbackHeight) {
  const svg = document.getElementById(id);
  if (!svg) return null;
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  const rect = svg.getBoundingClientRect();
  const w = rect.width || 600;
  const h = rect.height || fallbackHeight;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  return { svg, w, h };
}

function chartMessage(chart, colours, text) {
  chart.svg.appendChild(svgEl('text', { x: '50%', y: '50%', 'text-anchor': 'middle',
    fill: colours.muted, class: 'axis-label' })).textContent = text;
}

// Allan deviation: one point per averaging time, each twice the last, on
// logarithmic scales both ways (a straight falling line is a steady clock).
function drawAdev(adev) {
  const colours = palette();
  const chart = startChart('adev-chart', 200);
  if (!chart) return;
  const { svg, w, h } = chart;
  chartData['adev-chart'] = null;
  if (!adev || adev.length < 2) {
    chartMessage(chart, colours, 'Collecting: this needs a few hours on GPS');
    return;
  }
  const top = 10;
  const bottom = h - 22;
  const devs = adev.map(p => p[1]);
  const lo = Math.floor(Math.log10(Math.min(...devs)));
  const hi = Math.ceil(Math.log10(Math.max(...devs)));
  const y = v => top + (bottom - top) * (1 - (Math.log10(v) - lo) / ((hi - lo) || 1));
  const x = i => 6 + (w - 12) * i / (adev.length - 1);
  for (let decade = lo; decade <= hi; decade++) {
    const gy = y(10 ** decade);
    svg.appendChild(svgEl('line', { x1: 0, x2: w, y1: gy, y2: gy, stroke: colours.grid }));
    svg.appendChild(svgEl('text', { x: 3, y: gy - 3, fill: colours.muted, class: 'axis-label' }))
      .textContent = ratioText(10 ** decade);
  }
  adev.forEach((p, i) => {
    if (i % 2 && i !== adev.length - 1) return;
    svg.appendChild(svgEl('text', { x: x(i), y: h - 6, fill: colours.muted, class: 'axis-label',
      'text-anchor': i === 0 ? 'start' : i === adev.length - 1 ? 'end' : 'middle' }))
      .textContent = spanText(p[0]);
  });
  svg.appendChild(svgEl('path', { d: adev.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' '),
    fill: 'none', stroke: colours.series1, 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  adev.forEach((p, i) => svg.appendChild(svgEl('circle', { cx: x(i), cy: y(p[1]), r: 3.5,
    fill: colours.series1, stroke: colours.surface, 'stroke-width': 2 })));
  chartData['adev-chart'] = { times: [], series: [
    { label: 'averaged over', values: adev.map(p => p[0]), format: spanText },
    { label: 'deviation', values: devs, format: ratioText }] };
  svg.setAttribute('aria-label', 'Allan deviation of the clock against GPS: ' +
    adev.filter((_, i) => i % 3 === 0).map(p => `${ratioText(p[1])} over ${spanText(p[0])}`).join(', '));
}

// How the last day's PPS offsets are spread: a tall narrow hump is a steady clock.
function drawSpread(hist) {
  const colours = palette();
  const chart = startChart('hist-chart', 130);
  if (!chart) return;
  const { svg, w, h } = chart;
  chartData['hist-chart'] = null;
  if (!hist) {
    chartMessage(chart, colours, 'Collecting: this needs half an hour on GPS');
    return;
  }
  const bottom = h - 18;
  const n = hist.counts.length;
  const most = Math.max(...hist.counts, 1);
  const bw = w / n;
  hist.counts.forEach((count, i) => {
    const bh = (bottom - 6) * count / most;
    svg.appendChild(svgEl('rect', { x: (i * bw + 1).toFixed(1), y: (bottom - bh).toFixed(1),
      width: Math.max(1, bw - 2).toFixed(1), height: bh.toFixed(1), rx: 1.5, fill: colours.series1 }));
  });
  svg.appendChild(svgEl('line', { x1: 0, x2: w, y1: bottom, y2: bottom, stroke: colours.grid }));
  if (hist.lo < 0 && hist.hi > 0) {
    const zero = w * (0 - hist.lo) / (hist.hi - hist.lo);
    svg.appendChild(svgEl('line', { x1: zero, x2: zero, y1: 4, y2: bottom, stroke: colours.muted,
      'stroke-dasharray': '3,3' }));
    svg.appendChild(svgEl('text', { x: zero, y: h - 4, 'text-anchor': 'middle', fill: colours.muted,
      class: 'axis-label' })).textContent = '0';
  }
  for (const [value, at, anchor] of [[hist.lo, 2, 'start'], [hist.hi, w - 2, 'end']]) {
    svg.appendChild(svgEl('text', { x: at, y: h - 4, 'text-anchor': anchor, fill: colours.muted,
      class: 'axis-label' })).textContent = formatSecondsAsHuman(value);
  }
  const centres = hist.counts.map((_, i) => hist.lo + (i + 0.5) * (hist.hi - hist.lo) / n);
  chartData['hist-chart'] = { times: [], series: [
    { label: 'offset', values: centres, format: formatSecondsAsHuman },
    { label: 'minutes', values: hist.counts, format: v => String(v) }] };
  svg.setAttribute('aria-label', `Spread of ${hist.n} PPS offsets over the last day: ` +
    `95% within ${formatSecondsAsHuman(hist.p95_abs)}`);
}

// The crystal's frequency against temperature, with the line fitted to it.
function drawTempFit(temp) {
  const colours = palette();
  const chart = startChart('temp-chart', 130);
  if (!chart) return;
  const { svg, w, h } = chart;
  if (!temp || !temp.points || temp.points.length < 3) {
    chartMessage(chart, colours, 'Collecting: this needs the temperature to change');
    return;
  }
  const xs = temp.points.map(p => p[0]);
  const ys = temp.points.map(p => p[1]);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
  const px = v => 8 + (w - 16) * (v - x0) / ((x1 - x0) || 1);
  const py = v => 8 + (h - 30) * (1 - (v - y0) / ((y1 - y0) || 1));
  for (const p of temp.points) {
    svg.appendChild(svgEl('circle', { cx: px(p[0]).toFixed(1), cy: py(p[1]).toFixed(1), r: 2,
      fill: colours.series1, opacity: 0.45 }));
  }
  if (temp.crystal_ppm_per_c != null) {
    const line = v => temp.intercept_ppm + temp.crystal_ppm_per_c * v;
    svg.appendChild(svgEl('line', { x1: px(x0), y1: py(line(x0)), x2: px(x1), y2: py(line(x1)),
      stroke: colours.series2, 'stroke-width': 2 }));
  }
  for (const [text, at, anchor] of [[`${x0.toFixed(1)} °C`, 2, 'start'], [`${x1.toFixed(1)} °C`, w - 2, 'end']]) {
    svg.appendChild(svgEl('text', { x: at, y: h - 4, 'text-anchor': anchor, fill: colours.muted,
      class: 'axis-label' })).textContent = text;
  }
  svg.appendChild(svgEl('text', { x: w - 2, y: 12, 'text-anchor': 'end', fill: colours.muted,
    class: 'axis-label' })).textContent = `${y0.toFixed(3)} to ${y1.toFixed(3)} ppm`;
  svg.setAttribute('aria-label', `Crystal frequency against temperature, ${temp.n} minutes: ` +
    `${temp.crystal_ppm_per_c} ppm per degree`);
}

// "typically 12 us, up to 40 us" for one span of the holdover forecast.
function holdoverText(entry) {
  if (!entry) return 'not enough history yet';
  return `typically ${formatSecondsAsHuman(entry.typical_s)}, up to ${formatSecondsAsHuman(entry.bad_s)}`;
}

function renderStability(st) {
  if (!st) return;
  drawAdev(st.adev);
  drawSpread(st.histogram);
  drawTempFit(st.temperature);
  const adev = st.adev || [];
  setText('adev-note', adev.length < 2 ? 'How steady the clock is against GPS, by how long it is averaged over.'
    : `${ratioText(adev[0][1])} over ${spanText(adev[0][0])}, ${ratioText(adev[adev.length - 1][1])} over ` +
      `${spanText(adev[adev.length - 1][0])}. From ${st.minutes.toLocaleString()} minutes on GPS in the last week` +
      (st.left_out ? `; ${st.left_out} readings far outside the rest (restarts, clock steps) are left out.` : '.'));
  const hold = Object.fromEntries((st.holdover || []).map(e => [e.after_s, e]));
  setText('hold-1h', holdoverText(hold[3600]));
  setText('hold-6h', holdoverText(hold[21600]));
  setText('hold-24h', holdoverText(hold[86400]));
  setText('hold-note', (st.holdover || []).length === 0
    ? 'This needs a few hours of history on GPS.'
    : 'How far the clock would be off. Worked out by freezing the frequency at many moments in the last ' +
      'three days and seeing where the clock would have gone, with today\'s temperature compensation ' +
      'throughout; "up to" leaves out the worst 5%.');
  const hist = st.histogram;
  setText('spread-rms', hist ? formatSecondsAsHuman(hist.rms) : null);
  setRating('spread-rms', hist ? rateOffset(hist.rms) : '');
  setText('spread-p95', hist ? '±' + formatSecondsAsHuman(hist.p95_abs) : null);
  const temp = st.temperature;
  const slope = v => `${v >= 0 ? '+' : ''}${v.toFixed(3)} ppm/°C`;
  setText('temp-slope', temp && temp.crystal_ppm_per_c != null ? slope(temp.crystal_ppm_per_c) : null);
  const left = temp ? temp.left_ppm_per_c : null;
  setText('temp-left', !temp ? null : !temp.compensated ? 'compensation is off'
    : left == null ? null : slope(left));
  setRating('temp-left', temp && temp.compensated && left != null ? rate(Math.abs(left), 0.02, 0.05) : '');
}

async function fetchStability() {
  try {
    const res = await fetch('/api/stability', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    lastStability = await res.json();
    renderStability(lastStability);
  } catch (e) {
    console.error(e);
  }
}

// ============================================================================
// Sky forecast. GPS satellites come back to the same place in the sky 3 min
// 56 s earlier each day, so the last 24 hours, moved on by a day less that,
// are the next 24. No orbit data needed.
// ============================================================================
const SIDEREAL_DAY_S = 86164;
function skyForecast(h) {
  const used = h && h.fields && h.fields.sats_used;
  if (!used || used.filter(v => v != null).length < 10) return null;
  const times = used.map((_, i) => h.start + (i + 0.5) * h.step + SIDEREAL_DAY_S);
  let low = null;
  let high = null;
  used.forEach((value, i) => {
    if (value == null) return;
    if (!low || value < low.value) low = { value, at: times[i] };
    if (!high || value > high.value) high = { value, at: times[i] };
  });
  return { times, values: used, low, high };
}

let lastDay = null;       // the last 24 hours of history, whatever range the charts show
function renderForecast(h) {
  const forecast = skyForecast(h);
  const axis = document.getElementById('forecast-axis');
  if (!forecast) {
    drawHistoryChart('forecast-chart', [], []);
    setText('forecast-note', 'This needs a day of history.');
    if (axis) axis.textContent = '';
    return;
  }
  drawHistoryChart('forecast-chart', [
    { values: forecast.values, color: palette().series1, label: 'satellites expected in the fix',
      format: v => v.toFixed(0), minSpan: 4 }], forecast.times);
  if (axis && axis.appendChild) {
    axis.textContent = '';
    for (let i = 0; i <= 4; i++) {
      const span = document.createElement('span');
      const t = forecast.times[Math.round(i / 4 * (forecast.times.length - 1))];
      span.textContent = i === 0 ? 'now' : timeLabel(t, 86400);
      axis.appendChild(span);
    }
  }
  setText('forecast-note', `Fewest: about ${Math.round(forecast.low.value)} around ${timeLabel(forecast.low.at, 86400)}. ` +
    `Most: about ${Math.round(forecast.high.value)} around ${timeLabel(forecast.high.at, 86400)}.`);
}

// What the last day's history is used for, whichever fetch brought it.
function useDayHistory(h) {
  lastDay = h;
  updateGpsTile(h.summary);
  renderForecast(h);
  const f = h.fields || {};
  const sum = list => (list || []).reduce((a, v) => a + (v || 0), 0);
  const all = sum(f.ntp_requests);
  setText('cl-nts', all > 0 ? `${(100 * sum(f.nts_requests) / all).toFixed(all > 0 && sum(f.nts_requests) / all < 0.1 ? 1 : 0)}%` : null);
}

// ============================================================================
// Replay: the sky over the last day, from /api/replay (fetched when the
// slider is first moved). The slider's right-hand end is now.
// ============================================================================
const REPLAY_STEPS = 360;
let replay = null;          // /api/replay's satellites
let replayTime = null;      // the moment shown (epoch seconds), or null for now
let replaySats = [];
let replayTrails = {};
let replayTimer = null;

// Where each satellite was at time t: its last recorded point, if recent.
function replaySatsAt(satellites, t, reach = 300) {
  const out = [];
  for (const s of satellites) {
    let best = null;
    for (const pt of s.points) {
      if (pt[0] > t) break;
      best = pt;
    }
    if (!best || t - best[0] > reach) continue;
    out.push({ prn: s.prn, gnss: s.gnss, el: best[1], az: best[2], ss: best[3], used: !!best[4],
               ground: best.length >= 7 ? [best[5], best[6]] : undefined });
  }
  return out;
}

// What there is to replay: from the oldest recorded point, a day back at
// most, to now. The record starts when the dashboard first ran this version
// (or after a power cut), so at first it is short.
function replaySpan(satellites, now) {
  let oldest = now;
  for (const s of satellites || []) {
    if (s.points.length && s.points[0][0] < oldest) oldest = s.points[0][0];
  }
  return { start: Math.max(oldest, now - 86400), end: now };
}

// A satellite's tail as it was at time t: the two hours before.
function replayTail(points, t) {
  return points.filter(pt => pt[0] <= t && pt[0] >= t - 7200)
    .map(pt => [pt[0], pt[1], pt[2], ...(pt.length >= 7 ? [pt[5], pt[6]] : [])]);
}

// A replay step is four minutes: seconds would only make the label flicker.
function hoursAndMinutes(seconds) {
  const minutes = Math.max(0, Math.round(seconds / 60));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// The legend lists the satellite systems in view, so during a replay it
// gains and loses a line, and the picture above it would resize each time.
// While replaying it keeps the greatest height it has needed.
let legendHeld = 0;
function holdLegendHeight(hold) {
  const legend = document.getElementById('sky-legend');
  if (!legend || !legend.style) return;
  legend.style.minHeight = '';
  legendHeld = hold ? Math.max(legendHeld, legend.offsetHeight || 0) : 0;
  if (legendHeld) legend.style.minHeight = legendHeld + 'px';
}

function showReplay(position) {
  const slider = document.getElementById('replay-slider');
  const now = serverNow().getTime() / 1000;
  const span = replaySpan(replay, now);
  const recorded = span.end - span.start;
  // The slider covers what is recorded, its right-hand end being now.
  const live = position >= REPLAY_STEPS || !replay || recorded < 240;
  replayTime = live ? null : span.start + position / REPLAY_STEPS * recorded;
  if (slider) slider.value = live ? REPLAY_STEPS : position;
  // Kept in the row while unused, so the slider is the same length either way.
  document.getElementById('replay-live').classList.toggle('unused', replayTime == null);
  if (replayTime == null) {
    setText('replay-label', replay && recorded < 240 ? 'now (nothing recorded to replay yet)'
      : replay ? `now \u00b7 ${hoursAndMinutes(recorded)} recorded` : 'now');
    holdLegendHeight(false);
    if (lastStatus && lastStatus.gps && lastStatus.gps.satellites) {
      renderSatBars(lastStatus.gps.satellites);
      renderSkyLegend(lastStatus.gps.satellites);
    }
  } else {
    replaySats = replaySatsAt(replay, replayTime);
    replayTrails = {};
    for (const s of replay) replayTrails[String(s.prn)] = replayTail(s.points, replayTime);
    setText('replay-label', `${timeLabel(replayTime, 86400)} · ${hoursAndMinutes(now - replayTime)} ago`);
    renderSatBars(replaySats);
    renderSkyLegend(replaySats);
    holdLegendHeight(true);
  }
  skyDirty = true;
}

async function loadReplay() {
  if (replay) return true;
  try {
    const res = await fetch('/api/replay', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    replay = (await res.json()).satellites || [];
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
}

function stopReplayPlay() {
  if (replayTimer != null) clearInterval(replayTimer);
  replayTimer = null;
  setText('replay-play', '▶');
}

document.getElementById('replay-slider').addEventListener('input', async (ev) => {
  stopReplayPlay();
  const position = Number(ev.target.value);
  if (await loadReplay()) showReplay(position);
});
document.getElementById('replay-live').addEventListener('click', () => { stopReplayPlay(); showReplay(REPLAY_STEPS); });
document.getElementById('replay-play').addEventListener('click', async () => {
  if (replayTimer != null) { stopReplayPlay(); return; }
  replay = null;                       // play from fresh data each time
  if (!(await loadReplay())) return;
  let position = replayTime == null ? 0 : Number(document.getElementById('replay-slider').value);
  const now = serverNow().getTime() / 1000;
  if (now - replaySpan(replay, now).start < 240) {
    showReplay(REPLAY_STEPS);          // nothing to play yet: the label says so
    return;
  }
  setText('replay-play', '■');
  replayTimer = setInterval(() => {
    position += 1;
    showReplay(position);
    if (position >= REPLAY_STEPS) stopReplayPlay();
  }, 120);
});

// ============================================================================
// The sun: where it is overhead, from the time alone, for the day and night
// sides of the globe and the sun's place in the sky. Good to a fraction of a
// degree, which is plenty for a picture.
// ============================================================================
function subsolarPoint(ms) {
  const rad = Math.PI / 180;
  const days = ms / 86400000 - 10957.5;                  // since 1 Jan 2000, 12:00
  const anomaly = (357.528 + 0.9856003 * days) * rad;
  const lambda = (280.46 + 0.9856474 * days + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * rad;
  const tilt = (23.439 - 0.0000004 * days) * rad;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(lambda)) / rad;
  const ascension = Math.atan2(Math.cos(tilt) * Math.sin(lambda), Math.cos(lambda)) / rad;
  const greenwich = 280.46061837 + 360.98564736629 * days;     // sidereal time at Greenwich
  return [declination, (((ascension - greenwich) % 360) + 540) % 360 - 180];
}

// The direction of something far away that is overhead at `over`, seen from
// `from` (both [lat, lon]): how high it is and its compass bearing.
function directionTo(from, over) {
  const rad = Math.PI / 180;
  const [lat1, lat2] = [from[0] * rad, over[0] * rad];
  const dLon = (over[1] - from[1]) * rad;
  const cosAway = Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const bearing = Math.atan2(Math.sin(dLon) * Math.cos(lat2),
    Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon));
  return { el: 90 - Math.acos(Math.max(-1, Math.min(1, cosAway))) / rad, az: (bearing / rad + 360) % 360 };
}

function drawSun(g, x, y, colours) {
  g.fillStyle = colours.warn;
  g.strokeStyle = colours.warn;
  g.lineWidth = 1.5;
  g.beginPath();
  g.arc(x, y, 4, 0, 2 * Math.PI);
  g.fill();
  g.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    g.moveTo(x + 6.5 * Math.cos(a), y + 6.5 * Math.sin(a));
    g.lineTo(x + 9 * Math.cos(a), y + 9 * Math.sin(a));
  }
  g.stroke();
}

// ============================================================================
// Time scales: the same instant as different clocks count it.
// ============================================================================
const GPS_EPOCH_MS = Date.UTC(1980, 0, 6);
function timeScales(ms, taiMinusUtc) {
  const clock = (t) => new Date(t).toISOString().slice(11, 19);
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const tai = taiMinusUtc == null ? null : ms + taiMinusUtc * 1000;
  const gps = taiMinusUtc == null ? null : ms + (taiMinusUtc - 19) * 1000;
  const gpsSeconds = gps == null ? null : Math.floor((gps - GPS_EPOCH_MS) / 1000);
  const week = gpsSeconds == null ? null : Math.floor(gpsSeconds / 604800);
  const yearStart = Date.UTC(new Date(ms).getUTCFullYear(), 0, 1);
  return [
    { name: 'UTC', value: clock(ms), sub: day(ms) },
    { name: 'TAI', value: tai == null ? '—' : clock(tai), sub: taiMinusUtc == null ? '' : `UTC + ${taiMinusUtc} s` },
    { name: 'GPS time', value: gps == null ? '—' : clock(gps), sub: taiMinusUtc == null ? '' : `UTC + ${taiMinusUtc - 19} s` },
    { name: 'GPS week', value: week == null ? '—' : String(week), sub: week == null ? '' : `second ${(gpsSeconds % 604800).toLocaleString('en-US')}` },
    { name: 'Unix time', value: String(Math.floor(ms / 1000)), sub: 'seconds since 1970' },
    { name: 'Modified Julian date', value: (ms / 86400000 + 40587).toFixed(5), sub: 'days' },
    { name: 'Day of year', value: String(Math.floor((ms - yearStart) / 86400000) + 1), sub: String(new Date(ms).getUTCFullYear()) },
  ];
}

// GPS broadcasts its week number in 10 bits, so it starts again every 1024
// weeks; receivers have to work out which round it is.
function nextGpsRollover(ms) {
  const week = Math.floor((ms - GPS_EPOCH_MS) / (7 * 86400000));
  return new Date(GPS_EPOCH_MS + (Math.floor(week / 1024) + 1) * 1024 * 7 * 86400000);
}

let taiMinusUtc = null;
let leapStatus = '';
function renderTimeScales() {
  const el = document.getElementById('time-scales');
  if (!el) return;
  const ms = serverNow().getTime();
  el.innerHTML = timeScales(ms, taiMinusUtc).map(s => `<div class="tz-cell">
      <div class="city">${esc(s.name)}</div>
      <div class="time">${esc(s.value)}</div>
      <div class="date">${esc(s.sub)}</div>
    </div>`).join('');
  const rollover = nextGpsRollover(ms).toISOString().slice(0, 10);
  setText('time-scales-note', (taiMinusUtc == null ? '' :
    `${taiMinusUtc - 10} leap seconds have been added to UTC since 1972, so TAI is ${taiMinusUtc} s ahead of it ` +
    `and GPS time ${taiMinusUtc - 19} s. `) +
    (leapStatus ? `Leap second pending: ${leapStatus === 'Normal' ? 'none' : leapStatus.toLowerCase()}. ` : '') +
    `The GPS week counter next starts again on ${rollover}.`);
}

// ============================================================================
// Clients: how busy the server is and who asks most.
// ============================================================================
let lastRequests = null;      // { count, at } from the poll before
let requestRate = null;
// Requests a second between two polls, smoothed so one burst does not jump it.
function nextRequestRate(previous, count, atMs, smoothed) {
  if (!previous || !(atMs > previous.at) || count < previous.count) return smoothed;
  const rate = (count - previous.count) / ((atMs - previous.at) / 1000);
  return smoothed == null ? rate : smoothed + 0.3 * (rate - smoothed);
}

function busiestClients(clients, limit = 3) {
  return (clients || []).filter(c => c.host !== '127.0.0.1' && c.host !== '::1' && Number(c.ntp) > 0)
    .sort((a, b) => Number(b.ntp) - Number(a.ntp)).slice(0, limit);
}

function renderClientInsights(d) {
  const count = Number(d.serverstats && d.serverstats.ntp_packets_received);
  if (Number.isFinite(count)) {
    const at = performance.now();
    requestRate = nextRequestRate(lastRequests, count, at, requestRate);
    lastRequests = { count, at };
  }
  setText('cl-rate', requestRate == null ? null : requestRate < 10 ? requestRate.toFixed(2) : requestRate.toFixed(0));
  const busiest = busiestClients(d.clients);
  setText('cl-busiest', busiest.length === 0 ? null
    : busiest.map(c => `${c.host} (${Number(c.ntp).toLocaleString()})`).join(' · '));
}

// ============================================================================
// Use this server: the lines to paste into a client. Shown when the site has
// named the server (--ntp-name), or by its address to viewers on its network.
// ============================================================================
function setupLines(name, nts) {
  return [
    { system: 'chrony', line: `server ${name} iburst${nts ? ' nts' : ''}`, where: 'in /etc/chrony/chrony.conf, then restart chrony' },
    { system: 'systemd-timesyncd', line: `NTP=${name}`, where: 'under [Time] in /etc/systemd/timesyncd.conf' },
    { system: 'Windows', line: `w32tm /config /manualpeerlist:"${name}" /syncfromflags:manual /update`, where: 'in a command prompt run as administrator' },
    { system: 'macOS', line: `sudo systemsetup -setnetworktimeserver ${name}`, where: 'in Terminal' },
    { system: 'Routers and other devices', line: name, where: 'as the NTP or time server in their settings' },
  ];
}

let useCardKey = null;
function renderUseCard(d) {
  const card = document.getElementById('use-card');
  if (!card) return;
  const ip = d.system && d.system.ip && d.system.ip !== '—' ? d.system.ip : null;
  const name = d.ntp_name || (d.redacted ? null : ip);
  const nts = !!(d.ntp_name && d.expiries && d.expiries.nts_cert);
  card.hidden = !name;
  const key = `${name}|${nts}`;
  if (!name || key === useCardKey) return;
  useCardKey = key;
  setText('use-note', d.ntp_name
    ? (nts ? 'NTS (authenticated time) is available under this name; the chrony line below uses it.' : 'Point a device at this server with one of these.')
    : 'For devices on this network. Point one at this server with one of these.');
  const box = document.getElementById('use-lines');
  box.textContent = '';
  for (const item of setupLines(name, nts)) {
    const row = document.createElement('div');
    row.className = 'use-row';
    const system = document.createElement('span');
    system.className = 'use-system';
    system.textContent = item.system;
    const code = document.createElement('code');
    code.textContent = item.line;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copy';
    copy.addEventListener('click', () => {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(item.line).then(() => {
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
      }).catch(() => {});
    });
    const where = document.createElement('span');
    where.className = 'use-where';
    where.textContent = item.where;
    row.append(system, code, copy, where);
    box.appendChild(row);
  }
}

// ============================================================================
// Wall display faces (?display, or ?display=analogue, flip, binary).
// ============================================================================
const FACES = ['digital', 'analogue', 'flip', 'binary'];
let face = 'digital';

// Where the three hands point, in degrees clockwise from 12. The second hand
// sweeps: it uses the milliseconds too.
function handAngles(hours, minutes, seconds, ms) {
  const s = seconds + ms / 1000;
  const m = minutes + s / 60;
  return { hour: ((hours % 12) + m / 60) * 30, minute: m * 6, second: s * 6 };
}

// "14:07:09" as six columns of four lights, most significant at the top:
// each digit in binary.
function binaryColumns(hms) {
  return hms.replace(/:/g, '').split('').map(digit => [8, 4, 2, 1].map(bit => (Number(digit) & bit) !== 0));
}

function buildFace() {
  const el = document.getElementById('face');
  if (!el) return;
  el.hidden = face === 'digital';
  document.body.classList.toggle('face-other', face !== 'digital');
  el.className = 'face face-' + face;
  if (face === 'analogue') {
    const marks = Array.from({ length: 60 }, (_, i) => {
      const a = i * 6 * Math.PI / 180;
      const inner = i % 5 === 0 ? 82 : 90;
      return `<line class="${i % 5 === 0 ? 'hour-mark' : 'mark'}" x1="${(100 + inner * Math.sin(a)).toFixed(1)}" y1="${(100 - inner * Math.cos(a)).toFixed(1)}" x2="${(100 + 95 * Math.sin(a)).toFixed(1)}" y2="${(100 - 95 * Math.cos(a)).toFixed(1)}"></line>`;
    }).join('');
    el.innerHTML = `<svg viewBox="0 0 200 200" role="img" aria-label="Analogue clock">` +
      `<circle class="dial" cx="100" cy="100" r="98"></circle>${marks}` +
      `<line class="hand hour" id="hand-hour" x1="100" y1="100" x2="100" y2="48"></line>` +
      `<line class="hand minute" id="hand-minute" x1="100" y1="100" x2="100" y2="20"></line>` +
      `<line class="hand second" id="hand-second" x1="100" y1="118" x2="100" y2="14"></line>` +
      `<circle class="hub" cx="100" cy="100" r="4"></circle></svg>`;
  } else if (face === 'flip') {
    el.innerHTML = [0, 1, 2].map(g => `<span class="flip-pair"><span class="flip-card" id="flip-${g * 2}">0</span>` +
      `<span class="flip-card" id="flip-${g * 2 + 1}">0</span></span>`).join('');
  } else if (face === 'binary') {
    el.innerHTML = Array.from({ length: 6 }, (_, c) => `<span class="bin-col${c % 2 === 0 && c ? ' gap' : ''}">` +
      [0, 1, 2, 3].map(r => `<span class="bin-dot" id="bin-${c}-${r}"></span>`).join('') + '</span>').join('');
  } else {
    el.textContent = '';
  }
}

let faceShown = '';
function updateFace(hms, ms) {
  if (face === 'digital') return;
  if (face === 'analogue') {
    const [h, m, s] = hms.split(':').map(Number);
    const angles = handAngles(h, m, s, REDUCED_MOTION ? 0 : ms);
    for (const hand of ['hour', 'minute', 'second']) {
      const el = document.getElementById('hand-' + hand);
      if (el) el.setAttribute('transform', `rotate(${angles[hand].toFixed(2)} 100 100)`);
    }
    return;
  }
  if (hms === faceShown) return;
  faceShown = hms;
  if (face === 'flip') {
    hms.replace(/:/g, '').split('').forEach((digit, i) => setText('flip-' + i, digit));
  } else {
    binaryColumns(hms).forEach((column, c) => column.forEach((on, r) => {
      const dot = document.getElementById(`bin-${c}-${r}`);
      if (dot) dot.classList.toggle('on', on);
    }));
  }
}

function setFace(name) {
  face = FACES.includes(name) ? name : 'digital';
  faceShown = '';
  buildFace();
  document.querySelectorAll('#face-switch button').forEach(b => {
    const on = b.dataset.face === face;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
if (DISPLAY_MODE) {
  let wanted = new URLSearchParams(window.location ? window.location.search : '').get('display');
  if (!FACES.includes(wanted)) {
    try { wanted = localStorage.getItem('face'); } catch (e) { /* private mode */ }
  }
  setFace(wanted);
  document.querySelectorAll('#face-switch button').forEach(button => {
    button.addEventListener('click', () => {
      setFace(button.dataset.face);
      try { localStorage.setItem('face', face); } catch (e) { /* private mode */ }
    });
  });
}

// ============================================================================
// Tooltip system: definitions for every labeled metric on the dashboard.
// Add or edit entries here, then attachTooltips() picks them up automatically.
// ============================================================================
const GLOSSARY = {
  // Clock stability
  'Allan deviation (against GPS)': 'The standard measure of how steady a clock is: how much its rate differs between one stretch of time and the next, for stretches of each length along the bottom. Lower is steadier. Here it is the server\'s clock measured against the GPS pulse, from one reading a minute over the last week. A line falling steadily to the right is a clock held firmly to GPS: its errors do not build up.',
  'If GPS were lost now': 'Without GPS the clock keeps the rate it last had and slowly drifts. This says how far, from how the clock\'s rate actually wandered over the last three days.',
  'After 1 hour': 'How far off the clock would be an hour after losing GPS: the usual case, and a bad one (95% of cases are better).',
  'After 6 hours': 'How far off the clock would be six hours after losing GPS: the usual case, and a bad one (95% of cases are better).',
  'After a day': 'How far off the clock would be a day after losing GPS: the usual case, and a bad one (95% of cases are better).',
  'PPS offset spread (24 h)': 'How the last day\'s readings of the GPS pulse against the clock are spread. A tall narrow hump centred on zero is a steady clock; a wide or lopsided one means jitter or something pulling it. The widest half-percent on each side is left off.',
  'Typical size (RMS)': 'The usual size of the last day\'s PPS offsets (root mean square). Green under 10 µs, yellow under 1 ms, red above.',
  '95% within': 'Nineteen readings in twenty over the last day were closer to zero than this.',
  'Crystal against temperature': 'Each dot is a minute: the crystal\'s own rate error against temperature, with the line that fits it. chrony\'s temperature compensation cancels this slope.',
  "Crystal's temperature effect": 'How much the crystal\'s rate changes per degree, fitted to the last three days.',
  'Left after compensation': 'The slope still in chrony\'s frequency after its temperature compensation. Near zero means the compensation fits. Green under 0.02 ppm/°C, yellow under 0.05; above that, refit it with tools/fit_tempcomp.py.',

  // Satellites: forecast, score
  'Sky forecast (next 24 h)': 'How many satellites the fix should have over the next day. GPS satellites return to the same place in the sky 3 minutes 56 seconds earlier each day, so this is the last 24 hours moved on by that much. Other systems repeat less often, so with them it is rougher.',
  'Antenna score': 'How much of what passes overhead the antenna hears, out of 100: the share of satellites more than 10° up that have a signal, a weak one counting as part. It follows the last week or so, so moving the antenna shows within days. Green from 75, yellow from 50.',

  // Clients and setup
  'Requests per second': 'NTP requests answered each second, averaged over the last few polls.',
  'Using NTS (24 h)': 'The share of the last day\'s requests that were NTS-authenticated.',
  'Busiest clients': 'The clients that have asked most since chrony started, with their request counts.',
  'Use this server': 'Lines to paste into a device so it takes its time from this server.',

  // Time
  'Time scales': 'The same instant on different clocks. UTC is civil time. TAI is atomic time, never adjusted. GPS time was set equal to UTC in 1980 and has had no leap seconds since. Unix time counts seconds since 1970, the Modified Julian date days since 17 November 1858.',
  // Header meta
  'Status': '"Serving time" means chrony has a synchronised source and is serving time. "Not synced" means it has none. "No connection" means this page cannot reach the dashboard server, so everything shown is old.',
  'Theme': 'Light or dark colours. Auto follows your device\'s setting. Your choice is remembered in this browser.',
  // Status tiles
  'Server offset': 'The last correction chrony made to the server\'s clock against its reference (GPS while it is locked). RMS below it is the typical size of recent corrections. Under 10 µs is excellent.',
  'Error bound': 'The most the server\'s clock could be off, by chrony\'s own accounting: the error built up since its reference (root dispersion) plus half the round trip to that reference (root delay). Microseconds on GPS; milliseconds on internet time. Green under 1 ms, yellow under 100 ms, red above.',
  'On GPS (24 h)': 'Share of the last 24 hours the server was disciplined by GPS (stratum 1), from the history recorded each minute, with the number of outages and the longest. Minutes when nothing was recorded count neither way.',
  'Your clock': 'How far your device\'s clock is from this server\'s, measured by your browser over the network: the server\'s time is read several times and the reading with the shortest round trip is kept. Differences under 20 ms are within what a browser can measure.',

  // GPS
  'Satellites now': 'The satellites the receiver lists right now, three ways. Sky: the dome overhead, straight up in the centre and the horizon round the edge. Horizon: the same sky unrolled, compass direction across and height up. World: the Earth seen from above the antenna, with the point each satellite is over, daylight where it is day and city lights where it is night (for public viewers the antenna is not marked and the points are placed to within a few hundred kilometres, so they do not give its position away). Green marks are used in the fix, larger for a stronger signal; grey ones are only in view. The shape tells the satellite system. Each has a tail showing its last two hours. Point at a mark or a signal bar to pick one satellite out and see which spacecraft it is and when it was launched. The slider and play button under the picture replay what has been recorded, up to the last day; its right-hand end is now.',
  'Signal strength': 'Signal strength of each satellite in dB-Hz, labelled with its number. Above about 35 is good, around 25 is marginal, below 20 is usually too weak to use. Green bars are satellites in the fix.',
  'Sky visibility (last weeks)': 'The colours behind the Sky and Horizon views: where in the sky satellites are heard, built up over days: each minute every satellite the receiver lists is counted in a 10° patch of sky. Green: heard well. Amber: heard weakly. Red: satellites pass but are almost never heard, so something blocks the antenna\'s view. Grey: not enough passes yet. Older counts fade by half each week.',

  // Network and details
  'Agreement': 'Where each source puts the time compared with this server\'s clock: the dot is its offset, the line its error margin. The scale is even in powers of ten (centre 0, halfway out 10 µs, edge 100 ms) so nanoseconds and milliseconds fit on one bar. Green: within 10 µs, or as close as the source\'s own margin allows. Yellow: up to three margins away. Red: further.',
  'Skew': 'How uncertain chrony\'s estimate of the crystal\'s rate error is, in ppm. Small means chrony knows the rate well; it grows after a restart or when the reference changes. Green under 0.1 ppm, yellow under 1 ppm, red above.',
  'Data collected': 'When the server collected the data shown on this page (UTC). It refreshes every few seconds.',


  // GPS receiver
  'Fix mode': '3D means latitude, longitude, and altitude are all being computed. 2D means altitude is unavailable. No Fix means the receiver cannot solve a position. Green for 3D, yellow for 2D, red for none.',
  'Satellites used / visible': 'Used: satellites actively being used in the time/position solution. Visible: total satellites the receiver can see in the sky. Green with 6 or more used, yellow with 4 or 5, red below 4 (too few for a dependable fix).',
  'Best SNR (dB-Hz)': 'Signal-to-noise ratio of the strongest satellite signal. Higher is better. Green from 35 dB-Hz, yellow from 25, red below.',
  'HDOP': 'Horizontal Dilution of Precision. A geometric quality factor for the horizontal position fix. Lower is better. Green up to 2, yellow up to 5, red above.',
  'PDOP': 'Position Dilution of Precision. Combines horizontal and vertical geometry. Lower means the satellites are well-distributed for an accurate 3D fix. Green up to 3, yellow up to 6, red above.',
  'Position': 'Where the antenna is, as the GPS works it out (latitude, longitude). Shown only to viewers on the local network, so the public page gives away no more than the part of the world the server is in.',
  'Altitude': 'Height above mean sea level as the GPS reports it. Less accurate than the horizontal position because of the satellites\' geometry.',
  'Fix held for': 'How long the receiver has held a fix without a break, as tracked by this dashboard (checked every 10 seconds, and picked up from its history after a restart). A leading ">" means the fix goes back further than the dashboard\'s record, so the true figure is longer.',

  // Offset / Stratum / Frequency
  'NTP stratum': 'Stratum number assigned to packets your server sends out. Lower means closer to the time source. 1 is the lowest a server can advertise. Green at 1 (on GPS), yellow at 2 or 3 (on internet time), red otherwise.',
  'Crystal rate error': 'How fast or slow the Pi\'s own crystal runs, in parts per million, before correction. A few ppm is normal: chrony measures it against GPS and cancels it, so the served time is not affected.',

  // PPS card
  'PPS offset (recent samples)': 'A sparkline of recent Pulse-Per-Second samples from the GPS receiver. Tighter clustering means more stable hardware timing.',
  'Min': 'Smallest (most negative or zero) sample value in the recent PPS history.',
  'Max': 'Largest sample value in the recent PPS history.',
  'Range': 'Difference between Min and Max. A small range indicates a stable PPS source. Green under 10 µs, yellow under 1 ms, red above.',
  'Sample count': 'Number of recent PPS samples included in this view.',
  'PPS interrupts': 'Total count of PPS hardware interrupts received since boot. The GPS sends pulses only while it has a fix.',

  // History
  'History': 'One sample is recorded every minute and kept for 30 days. Each point on a chart is the average over a slice of the chosen range; gaps mean nothing was recorded (the dashboard or the Pi was down).',
  'Clock offset': 'PPS: how far each GPS pulse was from the system clock. Clock correction: the adjustment chrony made at each update. Both should hover around zero.',
  'Frequency and temperature': 'How fast the uncorrected crystal runs (chrony cancels this) next to the CPU temperature. The frequency follows temperature; this is what temperature compensation removes.',
  'GPS reception': 'Satellites in the fix and the strongest signal among them. A falling signal warns of a lost fix before it happens.',
  'Health': 'The dashboard status over time: green OK, amber degraded, red fault.',
  'Client traffic': 'NTP requests per hour, how many were NTS-authenticated, and how many were dropped by the rate limits or access rules.',
  'Crystal ageing (last 30 days)': 'Each point is one day: the clock crystal\'s frequency error, corrected to a fixed temperature using the temperature effect measured from the same data. What is left changes slowly as the crystal ages; the trend is how fast.',
  'Link': 'The network interface carrying this server\'s traffic: Ethernet (the cable), or Wi-Fi with its signal strength. Over Ethernet clients get time good to tens of microseconds; over Wi-Fi, to milliseconds.',
  'NTS certificate': 'When the TLS certificate used for NTS (authenticated time) expires. It must be renewed before then; the status turns to degraded three weeks ahead.',

  // Tracking detail
  'Tracking': 'Detailed metrics from "chronyc tracking" describing your synchronization state.',
  'Reference ID': 'Identifier of the time source chrony is currently using. For GPS this is typically a refclock name like "GPS" or "PPS".',
  'Reference time (UTC)': 'The UTC timestamp of the most recent measurement from the reference clock.',
  'Update interval': 'How often chrony updates its estimate of the system clock, in seconds.',
  'Root delay': 'Total round-trip network delay to the stratum 0 reference. For GPS-disciplined clocks this is effectively zero.',
  'Root dispersion': 'Accumulated maximum error estimate up the stratum chain. Bounds how wrong your time could plausibly be.',
  'Residual frequency': 'The portion of frequency error chrony has not yet corrected. Approaches zero as the loop converges.',
  'Activity': 'Counts of NTP sources by state: online, offline, burst-in-progress, etc.',

  // Hardware
  'Hardware': 'System-level metrics about the machine running chrony.',
  'Hostname': 'The machine name as reported by the kernel.',
  'IP address': 'Primary network interface IP address.',
  'CPU temperature': 'Current CPU package temperature. Higher temperatures can affect oscillator stability. Green under 70 °C, yellow under 80 °C, red from 80 °C, where a Pi slows itself down.',
  'Memory': 'RAM usage on the server. Green under 80%, yellow under 90%, red above.',
  'Load average': 'System load over 1, 5, and 15 minute windows. Green while the one-minute figure is below the number of cores, yellow up to twice that, red above.',
  'Uptime': 'How long the OS has been running since the last boot.',
  'Isolated cores': 'CPU cores reserved via isolcpus for time-critical tasks, kept off the general scheduler.',
  'Leap data expiry': 'Date by which the current leap-second table will need updating. Stale leap data can introduce errors.',

  // CPU
  'CPU use per core': 'Per-core CPU usage. Spikes on isolated cores can affect timestamping precision.',

  // NTP service
  'NTP service': 'Aggregate counts of NTP and command packets handled by chrony since startup.',
  'NTP packets received': 'Total NTP queries answered since chrony started.',
  'NTP packets dropped': 'NTP queries refused due to rate limiting, access control, or malformed packets.',
  'Command packets received': 'chronyc administrative commands received over the local socket.',
  'Command packets dropped': 'Administrative commands rejected, usually due to permission rules.',
  'Client log records dropped': 'Per-client tracking entries that overflowed the log buffer. High values may indicate many distinct clients.',

  // Cards / section titles
  'GPS receiver': 'Live status of the GPS receiver and the satellites it can see.',
  "This server's time around the world": 'The server\'s clock shown in other time zones. It is the server\'s time, corrected for the network delay to your browser, not your device\'s clock.',
  'Time sources': 'List of upstream time references chrony is comparing against. For a stratum 1 server, refclocks (GPS, PPS) appear here.',
  'Source statistics': 'Long-term statistics for each source: sample counts, frequency, offset, and standard deviation.',
  'Clients': 'Devices currently being served NTP time by this node.',

  // Time Sources table headers
  'State': 'synced: the source chrony follows. silent: still selected but no longer answering. combined / not combined: used, or only compared. unreachable, unusable, false ticker, too variable: not trusted right now. noselect: configured never to be followed (NMEA here only numbers the PPS pulses).',
  'Source': 'Hostname, IP, or refclock identifier of the time source.',
  'Stratum': 'Stratum level reported by this source.',
  'Poll': 'log2 of the polling interval in seconds. A poll of 6 means querying every 64 seconds.',
  'Reach': 'Octal value tracking the last 8 polls. 377 (octal) means all 8 recent polls succeeded.',
  'Last Rx': 'Time since the last sample from this source: seconds, or minutes (m), hours (h), days (d).',
  'Offset': 'Measured time difference between your clock and this source.',
  'Margin': 'Estimated error margin on the last measurement.',

  // Source stats table headers
  'Samples (NP/NR)': 'Number of points used (NP) and runs (NR) in the regression analysis for this source.',
  'Span': 'Time span covered by the samples used in the regression, in seconds.',
  'Frequency skew': 'Estimated uncertainty in the frequency estimate, in ppm.',
  'Std dev': 'Standard deviation of the measurements, indicating consistency.',

  // Clients table headers
  'Client': 'Hostname or IP of the connecting NTP client.',
  'NTP requests': 'Total queries received from this client.',
  'Drops': 'Queries from this client that were dropped (e.g., rate-limited).',
  'Last query': 'Time since the last query from this client.',
};

let _tipPop = null;
function _ensureTipPop() {
  if (!_tipPop) {
    _tipPop = document.createElement('div');
    _tipPop.className = 'tip-pop';
    document.body.appendChild(_tipPop);
  }
  return _tipPop;
}

function _showTip(target, label, text) {
  const pop = _ensureTipPop();
  pop.innerHTML = `<span class="tip-title">${label}</span>${text}`;
  pop.classList.add('visible');
  // Position after render so we know its size
  requestAnimationFrame(() => {
    const r = target.getBoundingClientRect();
    const popR = pop.getBoundingClientRect();
    const margin = 8;
    let left = r.left;
    let top = r.bottom + margin;
    // Flip below->above if it would overflow the viewport bottom
    if (top + popR.height > window.innerHeight - 8) {
      top = r.top - popR.height - margin;
    }
    // Clamp horizontally
    if (left + popR.width > window.innerWidth - 8) {
      left = window.innerWidth - popR.width - 8;
    }
    if (left < 8) left = 8;
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  });
}

function _hideTip() {
  if (_tipPop) _tipPop.classList.remove('visible');
}

function attachTooltips(root) {
  root = root || document;
  // Selectors covering every kind of label that should be hoverable
  const selectors = ['.stat-key', '.card-title', '.header-meta dt', 'th', '.hero-stat .lbl',
                     '.history-title', '.tile-label', '.skyview-header .title', '[data-tip-key]'];
  const nodes = root.querySelectorAll(selectors.join(','));
  nodes.forEach(el => {
    if (el.dataset.tipBound) return;
    // An element can name its explanation (data-tip-key) when its text
    // changes or carries extra words; otherwise its text is the key, without
    // any leading symbol.
    const text = el.dataset.tipKey || (el.textContent || '').trim().replace(/^[^A-Za-z0-9]+/, '');
    if (!text) return;
    const def = GLOSSARY[text];
    if (!def) return;
    el.setAttribute('data-tip', '1');
    el.dataset.tipBound = '1';
    el.addEventListener('mouseenter', () => _showTip(el, text, def));
    el.addEventListener('mouseleave', _hideTip);
    el.addEventListener('focus', () => _showTip(el, text, def));
    el.addEventListener('blur', _hideTip);
    // Tap support for touch devices: tap the label to toggle the tooltip
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const pop = _ensureTipPop();
      const isVisibleForThis = pop.classList.contains('visible') && pop.dataset.owner === el.dataset.tipBound + el.textContent;
      if (isVisibleForThis) {
        _hideTip();
      } else {
        pop.dataset.owner = el.dataset.tipBound + el.textContent;
        _showTip(el, text, def);
      }
    });
    el.tabIndex = 0;
  });
}

// Dismiss any visible tooltip when tapping/clicking elsewhere
document.addEventListener('click', _hideTip);

async function fetchData() {
  if (fetching) return;  // the previous poll has not finished; do not pile up
  fetching = true;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10000);
  try {
    const res = await fetch('/api/status', { signal: abort.signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const first = document.body.classList.contains('loading');
    document.body.classList.remove('loading');
    if (first) { requestAnimationFrame(resizeCanvas); }
    linkLost = false;
    lastStatus = data;
    render(data);
    lastGoodAt = performance.now();
    attachTooltips();
  } catch (e) {
    showLinkLost();
    updateTabStatus('NO LINK', document.getElementById('h-hostname').textContent);
    console.error(e);
  } finally {
    clearTimeout(timer);
    fetching = false;
  }
}

updateWorldClock();
attachTooltips();
syncWithServer();
setInterval(syncWithServer, TIME_SYNC_EVERY_MS);
fetchData();
setInterval(fetchData, REFRESH_S * 1000);
fetchHistory();
setInterval(fetchHistory, HISTORY_REFRESH_MS);
fetchDaySummary();
setInterval(fetchDaySummary, HISTORY_REFRESH_MS);
fetchSkymap();
setInterval(fetchSkymap, SKYMAP_REFRESH_MS);
fetchTrails();
setInterval(fetchTrails, TRAILS_REFRESH_MS);
fetchStability();
setInterval(fetchStability, STABILITY_REFRESH_MS);
