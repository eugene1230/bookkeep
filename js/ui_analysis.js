// 報表: 分類報表 (donut + drill-down) ｜ 收支趨勢 (cashflowSeries bar chart), desktop parity.
import * as reports from './reports_engine.js';
import { reportCurrencyOptions, normalizeSummary } from './ui_home.js';
import { renderDonutChart, renderBarChart, topSlices } from './charts.js';

const COLLAPSE_KEY = 'bk_analysis_chart_collapsed'; // local UI state (does not dirty the backup)
const FALLBACK = ['#A78BFA', '#60A5FA', '#34D399', '#F59E0B', '#F472B6', '#22D3EE', '#FB7185', '#A3E635', '#94A3B8', '#C084FC'];
const DERIVED_MAINS = new Set(['手續費', '投資已實現獲利', '投資已實現虧損']);

const ui = {
  view: '分類報表', currency: '', basis: '歸屬月份',
  txType: '支出', periodMode: '月', value: '', drill: '',
  metric: '支出', gran: '日', trendValue: '',
};

const pad = (n) => String(n).padStart(2, '0');
const nowMonth = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const toIso = (v) => {
  if (v instanceof Date) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  return String(v ?? '').slice(0, 10);
};
function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number);
  return { start: `${ym}-01`, end: `${ym}-${pad(new Date(y, m, 0).getDate())}` };
}
function periodRange(mode, value) {
  return mode === '月' ? monthRange(value) : { start: `${value}-01-01`, end: `${value}-12-31` };
}
function chartCollapsed() { try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; } }
function setChartCollapsed(v) { try { localStorage.setItem(COLLAPSE_KEY, v ? '1' : '0'); } catch { /* ignore */ } }

function months(app, basis) {
  try { const r = reports.reportMonths?.(app.state, basis); if (Array.isArray(r)) return r.map(String); } catch (e) { console.error(e); }
  return [...new Set(app.list('transactions').map((t) => String(t.tx_date || '').slice(0, 7)).filter(Boolean))].sort().reverse();
}
function years(app, basis) {
  try { const r = reports.reportYears?.(app.state, basis); if (Array.isArray(r)) return r.map(String); } catch (e) { console.error(e); }
  return [...new Set(months(app, basis).map((m) => m.slice(0, 4)))].sort().reverse();
}
const withNow = (list, now) => [...new Set([now, ...list])].sort().reverse();

function breakdown(app) {
  try {
    const r = reports.categoryBreakdown?.(app.state, ui.txType, ui.periodMode, ui.value, ui.basis, ui.currency || null, ui.drill || '');
    let items = [];
    if (r && Array.isArray(r.items)) items = r.items.map((x) => ({ name: String(x.name), value: Number(x.value) || 0 }));
    else if (Array.isArray(r) && r.length === 2 && typeof r[0] === 'number') items = Object.entries(r[1] || {}).map(([name, value]) => ({ name, value: Number(value) }));
    else if (r && typeof r === 'object') items = Object.entries(r.totals || {}).map(([name, value]) => ({ name, value: Number(value) }));
    items = items.filter((i) => i.value > 0).sort((a, b) => b.value - a.value);
    return { items, total: items.reduce((s, i) => s + i.value, 0) };
  } catch (e) {
    console.error('categoryBreakdown', e);
    return { items: [], total: 0, error: String(e?.message || e) };
  }
}

/** cashflowSeries with a periodSummary-based fallback until the engine export is available. */
function trendSeries(app) {
  const basis = ui.gran === '日' ? '實際收付' : ui.basis;
  if (typeof reports.cashflowSeries === 'function') {
    try {
      return (reports.cashflowSeries(app.state, ui.metric, ui.gran, ui.trendValue, basis, ui.currency || null) || [])
        .map((r) => ({ ...r, start: toIso(r.start), end: toIso(r.end), value: Number(r.value) || 0 }));
    } catch (e) { console.error('cashflowSeries', e); }
  }
  const buckets = [];
  if (ui.gran === '日') {
    const [y, m] = ui.trendValue.split('-').map(Number);
    for (let d = 1; d <= new Date(y, m, 0).getDate(); d++) { const iso = `${ui.trendValue}-${pad(d)}`; buckets.push({ start: iso, end: iso, label: `${d}日` }); }
  } else {
    for (let m = 1; m <= 12; m++) { const r = monthRange(`${ui.trendValue}-${pad(m)}`); buckets.push({ ...r, label: `${m}月` }); }
  }
  return buckets.map((b) => {
    let s = { income: 0, expense: 0 };
    try { s = normalizeSummary(reports.periodSummary?.(app.state, b.start, b.end, basis, ui.currency || null)); } catch { /* ignore */ }
    return { ...b, value: ui.metric === '收入' ? s.income : ui.metric === '支出' ? s.expense : s.income - s.expense };
  });
}

function colorFor(app, name, i, parent) {
  try { const c = app.domain.categoryColor?.(name, parent || ''); if (c) return c; } catch { /* ignore */ }
  return FALLBACK[i % FALLBACK.length];
}

// ------------------------------------------------------------ shared controls
function seg(app, key, values, { onChange, labels, cls = 'compact' } = {}) {
  const { h } = app;
  return h('div', { class: `seg ${cls}`, role: 'tablist' }, values.map((v, i) => h('button', {
    type: 'button', class: `seg-btn${ui[key] === v ? ' active' : ''}`, role: 'tab', 'aria-selected': ui[key] === v ? 'true' : 'false',
    text: labels ? labels[i] : v,
    on: { click: () => { if (ui[key] === v) return; ui[key] = v; onChange?.(v); app.rerender(); } },
  })));
}
function select(app, label, value, options, onChange, cls = 'select') {
  const { h } = app;
  const el = h('select', { class: cls, 'aria-label': label },
    options.map((o) => h('option', { value: o.value, text: o.label, selected: o.value === value })));
  el.value = value;
  el.addEventListener('change', () => { onChange(el.value); app.rerender(); });
  return el;
}

/** Compact chips bound to a ui key (not .seg-btn, so they never collide with segmented controls). */
function chips(app, key, values, { onChange, labels } = {}) {
  const { h } = app;
  return values.map((v, i) => h('button', {
    type: 'button', class: `chip chip-sm${ui[key] === v ? ' active' : ''}`, 'aria-pressed': ui[key] === v ? 'true' : 'false',
    'data-chip': key, text: labels ? labels[i] : v,
    on: { click: () => { if (ui[key] === v) return; ui[key] = v; onChange?.(v); app.rerender(); } },
  }));
}
/** ‹ [period select] › · compact mode pill — one row. `list` is sorted newest first. */
function periodBar(app, { list, value, labelOf, onPick, modeSeg }) {
  const { h } = app;
  const idx = list.indexOf(value);
  const step = (d) => { const next = list[idx + d]; if (next !== undefined) { onPick(next); app.rerender(); } };
  const sel = select(app, '期間', value, list.map((v) => ({ value: v, label: labelOf(v) })), onPick, 'select period-select');
  sel.dataset.role = 'period';
  return h('div', { class: 'analysis-period-bar' },
    h('button', { type: 'button', class: 'icon-btn period-step', 'aria-label': '上一期', text: '‹', disabled: idx < 0 || idx >= list.length - 1, on: { click: () => step(1) } }),
    sel,
    h('button', { type: 'button', class: 'icon-btn period-step', 'aria-label': '下一期', text: '›', disabled: idx <= 0, on: { click: () => step(-1) } }),
    modeSeg);
}
function currencySelect(app) {
  return select(app, '報表幣別', ui.currency,
    reportCurrencyOptions(app).map((o) => ({ value: o.value, label: o.value ? o.value : '台幣換算' })),
    (v) => { ui.currency = v; }, 'select cur-select');
}

// ------------------------------------------------------------ 分類報表
function renderCategory(app, root) {
  const { h } = app;
  const mList = withNow(months(app, ui.basis), nowMonth());
  const yList = withNow(years(app, ui.basis), nowMonth().slice(0, 4));
  if (ui.periodMode === '月' && !/^\d{4}-\d{2}$/.test(ui.value)) ui.value = mList.includes(nowMonth()) ? nowMonth() : mList[0];
  if (ui.periodMode === '年' && !/^\d{4}$/.test(ui.value)) ui.value = yList[0];
  root.appendChild(periodBar(app, {
    list: ui.periodMode === '月' ? mList : yList, value: ui.value,
    labelOf: (v) => (ui.periodMode === '月' ? v : `${v} 年`),
    onPick: (v) => { ui.value = v; ui.drill = ''; },
    modeSeg: seg(app, 'periodMode', ['月', '年'], { onChange: () => { ui.value = ''; ui.drill = ''; }, cls: 'compact pill-seg' }),
  }));
  root.appendChild(h('div', { class: 'chip-bar analysis-chips' },
    ...chips(app, 'txType', ['支出', '收入'], { onChange: () => { ui.drill = ''; } }),
    h('span', { class: 'chip-sep', 'aria-hidden': 'true' }),
    ...chips(app, 'basis', ['歸屬月份', '實際收付'], { onChange: () => { ui.drill = ''; } }),
    currencySelect(app)));

  const dispCur = ui.currency || 'TWD';
  const { items, total, error } = breakdown(app);
  const range = periodRange(ui.periodMode, ui.value);
  const collapsed = chartCollapsed();
  const card = h('section', { class: 'card analysis-card' });
  card.appendChild(h('div', { class: 'card-head' },
    ui.drill
      ? h('button', { type: 'button', class: 'card-link', text: '← 回主分類', on: { click: () => { ui.drill = ''; app.rerender(); } } })
      : h('h3', { class: 'card-title', text: `${ui.txType}分類` }),
    h('button', {
      type: 'button', class: 'chip chart-toggle', text: collapsed ? '顯示圖表' : '收合圖表', 'aria-expanded': collapsed ? 'false' : 'true',
      on: { click: () => { setChartCollapsed(!collapsed); app.rerender(); } },
    })));
  card.appendChild(h('div', { class: 'analysis-subhead' },
    h('span', { text: ui.drill ? `${ui.drill} → 子分類` : `${ui.periodMode === '月' ? ui.value : `${ui.value} 年`}・${ui.basis}` }),
    h('span', { class: `money ${ui.txType === '支出' ? 'expense' : 'income'}`, text: app.money(total, dispCur) })));
  if (error) card.appendChild(h('p', { class: 'sheet-error', text: `計算失敗：${error}` }));

  if (!items.length) {
    card.appendChild(h('div', { class: 'empty', text: '這段期間沒有資料' }));
    root.appendChild(card);
    return;
  }
  const colored = items.map((it, i) => ({ ...it, color: colorFor(app, it.name, i, ui.drill) }));
  const open = (it) => {
    if (it.isOther) return;
    if (!ui.drill && !DERIVED_MAINS.has(it.name)) { ui.drill = it.name; app.rerender(); return; }
    const main = ui.drill || it.name;
    const sub = ui.drill ? it.name : '';
    const query = DERIVED_MAINS.has(main) ? '' : sub && sub !== '未分類' ? `${main} ${sub}` : main;
    app.navigate('history', {
      ...(ui.periodMode === '月' ? { month: ui.value } : { start: range.start, end: range.end }),
      type: DERIVED_MAINS.has(main) ? '' : ui.txType, query, basis: ui.basis, currency: ui.currency, resetScroll: true,
    });
  };
  if (!collapsed) {
    const chartBox = h('div', { class: 'chart-box' });
    renderDonutChart(chartBox, {
      items: colored, total, centerTitle: ui.drill || ui.txType,
      formatValue: (v) => app.plainMoney(v, dispCur), privacyMode: app.privacy,
      colorFor: (name, i) => colored.find((c) => c.name === name)?.color || FALLBACK[i % FALLBACK.length],
      onSliceClick: open,
    });
    card.appendChild(chartBox);
  }
  const list = h('div', { class: 'bar-list' });
  const max = colored[0].value;
  for (const it of colored) {
    const pct = total ? (it.value / total) * 100 : 0;
    list.appendChild(h('button', { type: 'button', class: 'bar-row', on: { click: () => open(it) } },
      h('span', { class: 'bar-icon', text: app.categoryIcon(ui.drill || it.name, ui.txType) }),
      h('span', { class: 'bar-label', text: it.name }),
      h('span', { class: 'bar-val' }, app.money(it.value, dispCur), h('span', { class: 'muted small', text: ` ${pct.toFixed(1)}%` })),
      h('span', { class: 'bar-track' }, h('span', { class: 'bar-fill', style: { display: 'block', width: `${Math.max(2, (it.value / max) * 100)}%`, background: it.color } }))));
  }
  card.appendChild(list);
  if (topSlices(colored, 6).some((s) => s.isOther)) card.appendChild(h('div', { class: 'hint', style: { margin: '6px 2px 0' }, text: '圖表顯示前 6 大分類，其餘合併為「其他」。' }));
  card.appendChild(h('div', { class: 'hint', style: { margin: '8px 2px 0' }, text: ui.drill ? '點子分類查看對應明細。' : '點主分類查看子分類。' }));
  root.appendChild(card);
}

// ------------------------------------------------------------ 收支趨勢
function renderTrend(app, root) {
  const { h } = app;
  const basis = ui.gran === '日' ? '實際收付' : ui.basis;
  const mList = withNow(months(app, basis), nowMonth());
  const yList = withNow(years(app, basis), nowMonth().slice(0, 4));
  if (ui.gran === '日' && !/^\d{4}-\d{2}$/.test(ui.trendValue)) ui.trendValue = mList.includes(nowMonth()) ? nowMonth() : mList[0];
  if (ui.gran === '月' && !/^\d{4}$/.test(ui.trendValue)) ui.trendValue = yList[0];
  root.appendChild(periodBar(app, {
    list: ui.gran === '日' ? mList : yList, value: ui.trendValue,
    labelOf: (v) => (ui.gran === '日' ? v : `${v} 年`),
    onPick: (v) => { ui.trendValue = v; },
    modeSeg: seg(app, 'gran', ['日', '月'], { onChange: () => { ui.trendValue = ''; }, cls: 'compact pill-seg' }),
  }));
  root.appendChild(h('div', { class: 'chip-bar analysis-chips' },
    seg(app, 'metric', ['支出', '收入', '結餘'], { cls: 'compact metric-seg' }),
    ui.gran === '月' ? h('span', { class: 'chip-sep', 'aria-hidden': 'true' }) : null,
    ...(ui.gran === '月' ? chips(app, 'basis', ['歸屬月份', '實際收付']) : []),
    currencySelect(app)));

  const dispCur = ui.currency || 'TWD';
  const series = trendSeries(app);
  const total = series.reduce((s, r) => s + r.value, 0);
  const toHistory = (row) => app.navigate('history', {
    start: row.start, end: row.end, type: ui.metric === '結餘' ? '' : ui.metric, basis, currency: ui.currency, resetScroll: true,
  });
  const card = h('section', { class: 'card analysis-card' });
  card.appendChild(h('div', { class: 'card-head' },
    h('h3', { class: 'card-title', text: `${ui.metric}趨勢` }),
    h('span', { class: `money ${ui.metric === '收入' ? 'income' : ui.metric === '支出' ? 'expense' : total < 0 ? 'expense' : ''}`, style: { 'font-weight': '700' }, text: app.money(total, dispCur) })));
  card.appendChild(h('div', { class: 'analysis-subhead' },
    h('span', { text: `${ui.gran === '日' ? `${ui.trendValue} 每日` : `${ui.trendValue} 年每月`}・${basis}` })));
  const chartBox = h('div', { class: 'chart-box' });
  renderBarChart(chartBox, {
    series,
    color: ui.metric === '收入' ? 'var(--income)' : ui.metric === '支出' ? 'var(--expense)' : 'var(--accent)',
    negativeColor: 'var(--expense)',
    formatValue: (v) => app.plainMoney(v, dispCur), privacyMode: app.privacy,
    onBarClick: (row) => toHistory(row),
  });
  card.appendChild(chartBox);
  const rows = series.filter((r) => Math.abs(r.value) > 1e-9);
  if (!rows.length) card.appendChild(h('div', { class: 'empty', text: '這段期間沒有資料' }));
  else {
    const list = h('div', { class: 'period-list' });
    for (const r of (ui.gran === '日' ? rows.slice().reverse() : rows)) {
      list.appendChild(h('button', { type: 'button', class: 'period-row', on: { click: () => toHistory(r) } },
        h('span', { class: 'period-row-label', text: ui.gran === '日' ? r.start.slice(5) : r.label }),
        h('span', { class: `money ${r.value < 0 ? 'expense' : ''}`, text: app.money(r.value, dispCur) }),
        h('span', { class: 'muted', 'aria-hidden': 'true', text: '›' })));
    }
    card.appendChild(list);
  }
  root.appendChild(card);
}

export function render(app, root) {
  const { h } = app;
  root.appendChild(seg(app, 'view', ['分類報表', '收支趨勢'], { cls: 'analysis-view-seg' }));

  if (ui.view === '分類報表') renderCategory(app, root);
  else renderTrend(app, root);
}
