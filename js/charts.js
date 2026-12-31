// Pure SVG touch charts (fixed viewBox, theme CSS variables, privacy masking, pointer scrub).
const NS = 'http://www.w3.org/2000/svg';
const MASK = '***';
const PALETTE = ['#A78BFA', '#60A5FA', '#34D399', '#F59E0B', '#F472B6', '#22D3EE', '#FB7185', '#A3E635', '#94A3B8'];
const OTHER_COLOR = '#8B8BA3';

function svgEl(tag, attrs = {}, text) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}
function htmlEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}
const fmt = (formatValue, v) => (typeof formatValue === 'function' ? formatValue(v) : Math.round(v).toLocaleString('en-US'));

/** Keep the largest `limit` slices and fold the rest into 其他. */
export function topSlices(items, limit = 6) {
  const sorted = (items || []).filter((i) => Number(i.value) > 0).slice().sort((a, b) => b.value - a.value);
  if (sorted.length <= limit + 1) return sorted;
  const rest = sorted.slice(limit);
  return [...sorted.slice(0, limit), { name: '其他', value: rest.reduce((s, i) => s + i.value, 0), isOther: true, children: rest }];
}

/** Donut: items [{name, value, color?}], center title + total, clickable slices. */
export function renderDonutChart(container, {
  items = [], total, centerTitle = '', formatValue, colorFor, privacyMode = false, onSliceClick,
} = {}) {
  container.replaceChildren();
  const slices = topSlices(items, 6);
  const sum = slices.reduce((s, i) => s + i.value, 0);
  const shownTotal = total ?? sum;
  const size = 220; const c = size / 2; const r = 80; const sw = 30;
  const C = 2 * Math.PI * r;
  const svg = svgEl('svg', { viewBox: `0 0 ${size} ${size}`, class: 'chart-svg donut-svg', role: 'img', 'aria-label': `${centerTitle} 圓餅圖` });
  svg.appendChild(svgEl('circle', { cx: c, cy: c, r, fill: 'none', stroke: 'var(--panel2)', 'stroke-width': sw }));
  let offset = 0;
  slices.forEach((it, i) => {
    const frac = sum > 0 ? it.value / sum : 0;
    if (frac <= 0) return;
    const len = frac * C;
    const color = it.isOther ? OTHER_COLOR : (it.color || colorFor?.(it.name, i) || PALETTE[i % PALETTE.length]);
    it.color = color;
    const arc = svgEl('circle', {
      cx: c, cy: c, r, fill: 'none', stroke: color, 'stroke-width': sw,
      'stroke-dasharray': `${Math.max(0.01, len - (frac < 1 ? 1.5 : 0))} ${C}`,
      'stroke-dashoffset': -offset, transform: `rotate(-90 ${c} ${c})`, class: 'donut-slice',
      tabindex: onSliceClick ? 0 : undefined, role: onSliceClick ? 'button' : undefined,
      'aria-label': `${it.name} ${(frac * 100).toFixed(1)}%`,
    });
    if (onSliceClick) {
      arc.addEventListener('click', () => onSliceClick(it, i));
      arc.addEventListener('keydown', (e) => { if (e.key === 'Enter') onSliceClick(it, i); });
    }
    svg.appendChild(arc);
    offset += len;
  });
  svg.appendChild(svgEl('text', { x: c, y: c - 8, 'text-anchor': 'middle', class: 'chart-center-title' }, centerTitle));
  svg.appendChild(svgEl('text', { x: c, y: c + 18, 'text-anchor': 'middle', class: 'chart-center-value' },
    privacyMode ? MASK : fmt(formatValue, shownTotal)));
  const wrap = htmlEl('div', 'chart chart-donut');
  wrap.appendChild(svg);
  container.appendChild(wrap);
  return { slices };
}

// ------------------------------------------------------------ scrub support (bar + line)
function attachScrub(svg, { count, xAt, width, height, readout, describe, onTap }) {
  const line = svgEl('line', { x1: 0, x2: 0, y1: 4, y2: height - 22, class: 'chart-crosshair', visibility: 'hidden' });
  svg.appendChild(line);
  let start = null; let moved = false; let active = -1; let idleTimer = null;
  // The readout floats over the chart and stays hidden until the user scrubs.
  const idleLater = (ms = 1600) => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      readout.hidden = true; readout.classList.remove('active'); readout.classList.add('is-idle');
      line.setAttribute('visibility', 'hidden');
      svg.dispatchEvent(new CustomEvent('scrubend'));
    }, ms);
  };
  const indexFromEvent = (e) => {
    const rect = svg.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * width;
    let best = 0; let bestD = Infinity;
    for (let i = 0; i < count; i++) { const d = Math.abs(xAt(i) - x); if (d < bestD) { bestD = d; best = i; } }
    return best;
  };
  const show = (i) => {
    active = i;
    const x = xAt(i);
    line.setAttribute('x1', x); line.setAttribute('x2', x);
    line.setAttribute('visibility', 'visible');
    clearTimeout(idleTimer);
    readout.textContent = describe(i);
    readout.hidden = false;
    readout.classList.remove('is-idle');
    readout.classList.add('active');
    svg.dispatchEvent(new CustomEvent('scrub', { detail: { index: i } }));
  };
  svg.addEventListener('pointerdown', (e) => {
    if (!count) return;
    start = { x: e.clientX, y: e.clientY }; moved = false;
    show(indexFromEvent(e));
  });
  svg.addEventListener('pointermove', (e) => {
    if (!count) return;
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) moved = true;
    if (start || e.pointerType === 'mouse') show(indexFromEvent(e));
  });
  svg.addEventListener('pointerup', (e) => {
    if (start && !moved && onTap && count) onTap(indexFromEvent(e));
    start = null;
    if (count) idleLater();
  });
  svg.addEventListener('pointercancel', () => { start = null; if (count) idleLater(); });
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { start = null; if (count) idleLater(400); } });
  return { show, get active() { return active; } };
}

function xLabelIndices(n, want = 5) {
  if (n <= want) return [...Array(n).keys()];
  const out = new Set();
  for (let k = 0; k < want; k++) out.add(Math.round((k * (n - 1)) / (want - 1)));
  return [...out];
}

function chartShell(container, cls, emptyText, hasData) {
  container.replaceChildren();
  const wrap = htmlEl('div', `chart ${cls}`);
  // Idle: hidden (no reserved height). Empty: shows the empty text inline.
  const readout = htmlEl('div', `chart-readout${hasData ? ' is-idle' : ' is-empty'}`, hasData ? '' : emptyText);
  readout.setAttribute('aria-live', 'polite');
  readout.hidden = hasData;
  wrap.appendChild(readout);
  container.appendChild(wrap);
  return { wrap, readout };
}

/** Bar chart: series [{label, value, start?, end?}], positive & negative bars, scrub crosshair. */
export function renderBarChart(container, {
  series = [], color = 'var(--accent)', negativeColor = 'var(--expense)', formatValue, privacyMode = false, onBarClick,
} = {}) {
  const W = 360; const H = 180; const top = 12; const bottom = 24; const left = 4; const right = 4;
  const n = series.length;
  const { wrap, readout } = chartShell(container, 'chart-bar', '沒有資料', n > 0);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart-svg scrub-svg', role: 'img', 'aria-label': '長條圖' });
  const vals = series.map((s) => Number(s.value) || 0);
  const max = Math.max(0, ...vals); const min = Math.min(0, ...vals);
  const span = max - min || 1;
  const plotH = H - top - bottom;
  const y = (v) => top + ((max - v) / span) * plotH;
  const zeroY = y(0);
  const slot = (W - left - right) / Math.max(1, n);
  const barW = Math.max(2, Math.min(28, slot * 0.68));
  const xAt = (i) => left + slot * (i + 0.5);
  svg.appendChild(svgEl('line', { x1: left, x2: W - right, y1: zeroY, y2: zeroY, class: 'chart-axis' }));
  if (max > 0) svg.appendChild(svgEl('line', { x1: left, x2: W - right, y1: top, y2: top, class: 'chart-grid' }));
  if (min < 0) svg.appendChild(svgEl('line', { x1: left, x2: W - right, y1: H - bottom, y2: H - bottom, class: 'chart-grid' }));
  const bars = [];
  series.forEach((s, i) => {
    const v = vals[i];
    const y1 = Math.min(y(v), zeroY); const h = Math.max(v === 0 ? 0 : 1.5, Math.abs(y(v) - zeroY));
    const rect = svgEl('rect', {
      x: xAt(i) - barW / 2, y: y1, width: barW, height: h, rx: Math.min(4, barW / 3),
      fill: v < 0 ? negativeColor : color, class: 'chart-bar-rect',
    });
    bars.push(rect);
    svg.appendChild(rect);
  });
  for (const i of xLabelIndices(n, 5)) {
    svg.appendChild(svgEl('text', { x: xAt(i), y: H - 7, 'text-anchor': 'middle', class: 'chart-label' }, series[i].label));
  }
  if (n) {
    svg.appendChild(svgEl('text', { x: W - right, y: top - 2, 'text-anchor': 'end', class: 'chart-label' }, privacyMode ? MASK : fmt(formatValue, max)));
  }
  wrap.appendChild(svg);
  const scrub = attachScrub(svg, {
    count: n, xAt, width: W, height: H, readout,
    describe: (i) => `${series[i].label} · ${privacyMode ? MASK : fmt(formatValue, vals[i])}`,
    onTap: onBarClick ? (i) => onBarClick(series[i], i) : null,
  });
  svg.addEventListener('scrub', (e) => bars.forEach((b, i) => b.classList.toggle('dim', i !== e.detail.index)));
  svg.addEventListener('scrubend', () => bars.forEach((b) => b.classList.remove('dim')));
  return { svg, scrub };
}

let gradSeq = 0;

/** Line chart: points [{label, value}], gradient area fill + scrub crosshair (Phase 2 & Phase 3 growth curves). */
export function renderLineChart(container, {
  points = [], color = 'var(--accent)', formatValue, privacyMode = false, height = 180, compact = false, tightScale = false,
} = {}) {
  const W = 360; const H = Math.max(76, Number(height) || 180); const top = compact ? 14 : 16; const bottom = compact ? 22 : 24; const left = 6; const right = 6;
  const n = points.length;
  const { wrap, readout } = chartShell(container, compact ? 'chart-line chart-compact' : 'chart-line', '沒有資料', n > 0);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart-svg scrub-svg', role: 'img', 'aria-label': '折線圖' });
  const vals = points.map((p) => Number(p.value) || 0);
  const rawMax = n ? Math.max(...vals) : 0;
  const rawMin = n ? Math.min(...vals) : 0;
  let max = Math.max(rawMax, 0);
  let min = Math.min(rawMin, 0);
  let baseVal = 0;
  if (tightScale && n > 0 && rawMin > 0) {
    const diff = rawMax - rawMin;
    const pad = diff > 1e-6 ? diff : Math.max(1, rawMax * 0.08);
    min = Math.max(0, rawMin - pad * 0.35);
    max = rawMax + pad * 0.2;
    baseVal = min;
  }
  const span = max - min || 1;
  const y = (v) => top + ((max - v) / span) * (H - top - bottom);
  const xAt = (i) => (n <= 1 ? W / 2 : left + ((W - left - right) * i) / (n - 1));
  const baseY = y(baseVal);
  const gradId = `bk-area-grad-${++gradSeq}`;
  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' });
  grad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': '0.26' }));
  grad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': color, 'stop-opacity': '0.02' }));
  defs.appendChild(grad);
  svg.appendChild(defs);
  svg.appendChild(svgEl('line', { x1: left, x2: W - right, y1: baseY, y2: baseY, class: 'chart-axis' }));
  if (n) {
    const pts = vals.map((v, i) => `${xAt(i).toFixed(1)},${y(v).toFixed(1)}`);
    svg.appendChild(svgEl('polygon', {
      points: `${xAt(0)},${baseY.toFixed(1)} ${pts.join(' ')} ${xAt(n - 1)},${baseY.toFixed(1)}`,
      fill: `url(#${gradId})`,
    }));
    svg.appendChild(svgEl('polyline', { points: pts.join(' '), fill: 'none', stroke: color, class: 'chart-line-path' }));
    for (const i of xLabelIndices(n, 5)) {
      svg.appendChild(svgEl('text', { x: Math.min(W - 18, Math.max(18, xAt(i))), y: H - 6, 'text-anchor': 'middle', class: 'chart-label' }, points[i].label));
    }
    svg.appendChild(svgEl('text', { x: W - right, y: top - 3, 'text-anchor': 'end', class: 'chart-label' }, privacyMode ? MASK : fmt(formatValue, rawMax)));
    if (tightScale && rawMin > 0 && rawMax !== rawMin) {
      svg.appendChild(svgEl('text', { x: W - right, y: baseY - 4, 'text-anchor': 'end', class: 'chart-label' }, privacyMode ? MASK : fmt(formatValue, rawMin)));
    }
  }
  const dot = svgEl('circle', { r: 4.5, fill: color, class: 'chart-dot', visibility: 'hidden' });
  svg.appendChild(dot);
  wrap.appendChild(svg);
  const scrub = attachScrub(svg, {
    count: n, xAt, width: W, height: H, readout,
    describe: (i) => `${points[i].label} · ${privacyMode ? MASK : fmt(formatValue, vals[i])}`,
  });
  svg.addEventListener('scrub', (e) => {
    const i = e.detail.index;
    dot.setAttribute('cx', xAt(i)); dot.setAttribute('cy', y(vals[i])); dot.setAttribute('visibility', 'visible');
  });
  svg.addEventListener('scrubend', () => dot.setAttribute('visibility', 'hidden'));
  return { svg, scrub };
}
