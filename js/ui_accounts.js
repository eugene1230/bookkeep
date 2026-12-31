// Accounts: 帳戶總覽 (net worth, allocation donut, grouped cards, modals) | 投資持股 (summary + holdings).
import * as reports from './reports_engine.js';
import * as ledger from './ledger_engine.js';
import * as invest from './investment_engine.js';
import { renderLineChart, renderDonutChart } from './charts.js';
import { parseAmountText } from './ui_recurring.js';

const SEGMENTS = ['帳戶總覽', '投資持股'];
const SECTION_MODES = ['配置', '趨勢', '收合'];
const GROWTH_MODES = ['日', '月', '年'];
const DEFAULT_TYPE_ORDER = ['現金', '銀行', '電子支付', '信用卡', '證券', '其他'];
const ACCOUNT_TYPES = ['現金', '銀行', '信用卡', '電子支付', '證券', '其他'];
const COMMON_CURRENCIES = ['TWD', 'USD', 'JPY', 'EUR', 'HKD', 'CNY', 'GBP', 'KRW', 'SGD', 'AUD'];
const FALLBACK_COLORS = ['#A78BFA', '#60A5FA', '#34D399', '#F59E0B', '#F472B6', '#22D3EE', '#FB7185', '#A3E635', '#94A3B8'];
const RECEIVABLE = '待收款';
const ui = { seg: '帳戶總覽', assetGran: '月', invGran: '月', fxBusy: false, quoteBusy: false };

// ------------------------------------------------------------ growth curves (step carry-forward from the engine)
/** Normalise assetGrowth()/investmentGrowth() output ([date, value, highlight] tuples or objects) for renderLineChart. */
export function growthPoints(raw, mode) {
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.points) ? raw.points : [];
  return list.map((p) => {
    const date = String(Array.isArray(p) ? p[0] : (p.date ?? p.day ?? p.label ?? ''));
    const value = Number(Array.isArray(p) ? p[1] : (p.value ?? p.total ?? p.net)) || 0;
    const y = date.slice(0, 4); const m = Number(date.slice(5, 7)); const d = Number(date.slice(8, 10));
    const label = date.length >= 10 ? (mode === '年' ? `${y.slice(2)}/${m}` : `${m}/${d}`) : date;
    return { label, value, date };
  });
}

function growthCard(app, { id, title, fn, granKey, color }) {
  const { h } = app;
  const mode = ui[granKey];
  const wrap = h('div', { class: 'growth-wrap', id });
  wrap.appendChild(h('div', { class: 'growth-head' },
    h('span', { class: 'muted small', text: title }),
    h('div', { class: 'seg compact growth-seg' }, GROWTH_MODES.map((m) => h('button', {
      type: 'button', class: `seg-btn${m === mode ? ' active' : ''}`, text: m, 'data-gran': m,
      on: { click: () => { ui[granKey] = m; app.rerender(); } },
    })))));
  const chart = h('div', { class: 'growth-chart' });
  wrap.appendChild(chart);
  let points = [];
  try {
    if (typeof fn !== 'function') throw new Error('趨勢計算尚未就緒');
    points = growthPoints(fn(app.state, mode), mode);
  } catch (e) {
    console.error(id, e);
    wrap.appendChild(h('div', { class: 'sheet-error', text: `趨勢計算失敗：${e?.message || e}` }));
    return wrap;
  }
  renderLineChart(chart, { points, color, formatValue: (v) => app.money(v, 'TWD', { mask: false }), privacyMode: app.privacy, tightScale: true });
  const hint = mode === '日' ? '最近 30 天' : mode === '月' ? '最近 12 個月（每週）' : '全部歷史（每月）';
  wrap.appendChild(h('div', { class: 'muted small growth-hint', text: `${hint} · 依已存市值紀錄階梯沿用` }));
  return wrap;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// ------------------------------------------------------------ shared chart helper
/** Crisp SVG donut. items: [{label, value, color}] */
export function donutSvg(app, items, { centerTop = '', centerBottom = '' } = {}) {
  const { h } = app;
  const total = items.reduce((s, i) => s + Math.max(0, i.value), 0);
  const R = 52; const C = 2 * Math.PI * R;
  const svg = h('svg', { viewBox: '0 0 132 132', role: 'img', 'aria-label': '配置圖' });
  svg.appendChild(h('svg:circle', { cx: '66', cy: '66', r: String(R), fill: 'none', stroke: 'var(--panel2)', 'stroke-width': '16' }));
  let offset = 0;
  if (total > 0) {
    for (const it of items) {
      const frac = Math.max(0, it.value) / total;
      if (frac <= 0) continue;
      const len = frac * C;
      svg.appendChild(h('svg:circle', {
        cx: '66', cy: '66', r: String(R), fill: 'none', stroke: it.color, 'stroke-width': '16',
        'stroke-dasharray': `${Math.max(0, len - (frac < 1 ? 1.2 : 0))} ${C}`,
        'stroke-dashoffset': String(-offset), transform: 'rotate(-90 66 66)',
      }));
      offset += len;
    }
  }
  svg.appendChild(h('svg:text', { x: '66', y: '62', 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': '10' }, centerTop));
  svg.appendChild(h('svg:text', { x: '66', y: '78', 'text-anchor': 'middle', fill: 'var(--text)', 'font-size': '13', 'font-weight': '700' }, centerBottom));
  return svg;
}
export function colorFor(app, label, i) {
  try { const c = app.domain.assetCategoryColor?.(label); if (c) return c; } catch { /* ignore */ }
  return FALLBACK_COLORS[i % FALLBACK_COLORS.length];
}

// ------------------------------------------------------------ data normalisation
function netWorth(app) {
  try {
    const r = reports.computeNetWorthSummary?.(app.state);
    if (r) {
      const assets = num(r.assets ?? r.asset_twd ?? r.assetsTwd);
      const liabilities = Math.abs(num(r.liabilities ?? r.liability_twd ?? r.liabilitiesTwd));
      const net = r.net !== undefined || r.net_worth !== undefined || r.netWorth !== undefined ? num(r.net ?? r.net_worth ?? r.netWorth) : assets - liabilities;
      return { assets, liabilities, net, invest: num(r.investmentMarketValueTwd ?? r.investment_market_value_twd), credit: num(r.cardCreditTwd ?? r.card_credit_twd) };
    }
  } catch (e) { console.error('computeNetWorthSummary', e); }
  let assets = 0; let liabilities = 0;
  for (const a of app.accounts()) {
    const twd = app.balanceOf(a.name) * (num(a.rate) || 1);
    if (twd >= 0) assets += twd; else liabilities += -twd;
  }
  return { assets, liabilities, net: assets - liabilities, invest: 0, credit: 0 };
}

function allocation(app) {
  let raw;
  try { raw = reports.assetAllocation?.(app.state); } catch (e) { console.error('assetAllocation', e); }
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.map((x) => (Array.isArray(x)
      ? { label: String(x[0]), value: num(x[1]) }
      : { label: String(x.label ?? x.name ?? x.category ?? x.type ?? x.key ?? ''), value: num(x.value ?? x.twd ?? x.amount ?? x.total ?? x.value_twd) }));
  } else if (raw && typeof raw === 'object') {
    const src = raw.items || raw.slices || raw.categories || raw;
    items = Array.isArray(src) ? src.map((x) => ({ label: String(x.label ?? x.name ?? ''), value: num(x.value ?? x.twd) }))
      : Object.entries(src).filter(([, v]) => typeof v === 'number' || (v && typeof v === 'object')).map(([k, v]) => ({ label: k, value: typeof v === 'number' ? v : num(v.value ?? v.twd) }));
  }
  items = items.filter((i) => i.label && i.value > 0).sort((a, b) => b.value - a.value);
  return items.map((it, i) => ({ ...it, color: colorFor(app, it.label, i) }));
}

function typeOrder(app) {
  let engineOrder = [];
  try {
    const o = ledger.accountTypeOrder;
    const r = typeof o === 'function' ? o(app.state) : o;
    if (Array.isArray(r)) engineOrder = r;
  } catch { /* ignore */ }
  return [...new Set([...DEFAULT_TYPE_ORDER, ...engineOrder])];
}
function visible(app) {
  let list = [];
  try { list = ledger.visibleAccounts?.(app.state) || []; } catch (e) { console.error(e); }
  if (!list.length) list = app.accounts().filter((a) => !Number(a.hidden));
  return list.map((a) => (typeof a === 'string' ? app.account(a) || { name: a } : a)).filter((a) => a && a.name && a.name !== RECEIVABLE);
}

function investmentData(app) {
  let s = null;
  let realizedSum = 0;
  try {
    const fifo = invest.computeFifoAnalysis?.(app.state);
    if (fifo) {
      s = fifo.summary || null;
      if (s && !s.holdings && !s.rows && fifo.holdings) s = { ...s, holdings: fifo.holdings };
      for (const r of Object.values(fifo.realizedByUid || {})) realizedSum += num(r?.pnl_twd);
    }
  } catch (e) { console.error('computeFifoAnalysis', e); }
  if (!s) {
    try { s = invest.investmentSummary?.(app.state); } catch (e) { console.error('investmentSummary', e); }
  }
  const g = (...keys) => { for (const k of keys) if (s && s[k] !== undefined && s[k] !== null) return num(s[k]); return 0; };
  let holdings = s && (s.holdings || s.rows || s.positions);
  if (!holdings) {
    try { holdings = invest.computeFifoAnalysis?.(app.state)?.holdings; } catch (e) { console.error(e); }
  }
  if (holdings && !Array.isArray(holdings)) holdings = Object.entries(holdings).map(([ticker, v]) => ({ ticker, ...v }));
  holdings = (holdings || []).map((x) => {
    const p = (...keys) => { for (const k of keys) if (x[k] !== undefined && x[k] !== null) return x[k]; return undefined; };
    const ticker = String(p('ticker', 'code', 'symbol') || '').replace(/^SEC:/, '');
    const sec = app.list('securities').find((z) => String(z.ticker).toUpperCase() === ticker.toUpperCase()) || {};
    return {
      ticker,
      name: p('name') || sec.name || '',
      currency: String(p('currency') || sec.currency || 'TWD').toUpperCase(),
      shares: num(p('shares', 'qty', 'quantity', 'units')),
      avg: num(p('avg_cost', 'avgCost', 'average_cost', 'avg_price')),
      price: num(p('price', 'last_price', 'lastPrice') ?? sec.last_price),
      mv: num(p('market_value_twd', 'marketValueTwd', 'value_twd', 'market_value')),
      cost: num(p('total_cost_twd', 'cost_twd', 'costTwd', 'cost')),
      pnl: num(p('unrealized_twd', 'unrealizedTwd', 'unrealized_pnl_twd', 'pnl_twd', 'unrealized')),
    };
  }).filter((x) => x.ticker && x.shares > 1e-12);
  const mv = g('market_value_twd', 'marketValueTwd', 'marketValue', 'market_value') || holdings.reduce((t, x) => t + x.mv, 0);
  const cost = g('total_cost_twd', 'cost_twd', 'costTwd', 'cost') || holdings.reduce((t, x) => t + x.cost, 0);
  const pnl = s && (s.pnl_twd ?? s.unrealized_twd ?? s.unrealizedTwd) !== undefined ? g('pnl_twd', 'unrealized_twd', 'unrealizedTwd') : mv - cost;
  const realized = g('realized_twd', 'realizedTwd', 'realized') || realizedSum;
  let ret = s && (s.total_return_pct ?? s.totalReturnPct ?? s.return_pct ?? s.returnPct);
  ret = ret !== undefined && ret !== null ? num(ret) : (cost ? ((pnl + realized) / cost) * 100 : 0);
  return { mv, cost, pnl, realized, ret, holdings };
}

// ------------------------------------------------------------ modals
function addAccountModal(app) {
  const { h } = app;
  const name = h('input', { class: 'input', type: 'text', placeholder: '例如 玉山銀行', autocomplete: 'off' });
  const type = h('select', { class: 'select' }, ACCOUNT_TYPES.map((t) => h('option', { value: t, text: `${app.accountIcon({ account_type: t })} ${t}` })));
  type.value = '銀行';
  const currency = h('input', { class: 'input', type: 'text', list: 'cur-list', value: 'TWD', autocapitalize: 'characters', autocomplete: 'off' });
  const rate = h('input', { class: 'input', type: 'text', inputmode: 'decimal', value: '1' });
  const initial = h('input', { class: 'input', type: 'text', inputmode: 'decimal', placeholder: '0（信用卡欠款請填負數）' });
  const rateField = h('label', { class: 'field', hidden: true }, h('span', { class: 'field-label', text: '匯率（1 單位外幣 = ? 台幣）' }), rate);
  currency.addEventListener('input', () => { rateField.hidden = ['TWD', 'NTD', ''].includes(currency.value.trim().toUpperCase()); });
  const body = h('div', null,
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: '帳戶名稱' }), name),
    h('div', { class: 'field-row' },
      h('label', { class: 'field' }, h('span', { class: 'field-label', text: '類型' }), type),
      h('label', { class: 'field' }, h('span', { class: 'field-label', text: '幣別' }), currency,
        h('datalist', { id: 'cur-list' }, COMMON_CURRENCIES.map((c) => h('option', { value: c }))))),
    rateField,
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: '期初餘額' }), initial));
  app.modal({
    title: '新增帳戶', body,
    actions: [
      { label: '取消', value: false },
      {
        label: '新增', kind: 'primary', onClick: async () => {
          const nm = name.value.trim();
          if (!nm) throw new Error('請輸入帳戶名稱');
          if (nm === RECEIVABLE || nm.startsWith('SEC:')) throw new Error('此名稱為系統保留');
          if (app.account(nm)) throw new Error('已有同名帳戶');
          const cur = currency.value.trim().toUpperCase() || 'TWD';
          const r = ['TWD', 'NTD'].includes(cur) ? 1 : parseFloat(rate.value.replace(/,/g, ''));
          if (!(r > 0)) throw new Error('匯率必須大於 0');
          const initText = initial.value.trim().replace(/,/g, '');
          const init = initText ? Number(initText) : 0;
          if (!Number.isFinite(init)) throw new Error('期初餘額格式不正確');
          const t = type.value;
          await ledger.addAccount(app.store, {
            name: nm, account_type: t, nature: t === '信用卡' ? '負債' : '資產', currency: cur, rate: r,
            initial: init, icon: app.accountIcon({ account_type: t }), hidden: 0, credit_due_day: 0, credit_payment_account: '',
          });
          app.toast(`已新增帳戶「${nm}」`);
        },
      },
    ],
  });
}

function reorderModal(app) {
  const { h } = app;
  const rows = app.accounts().filter((a) => a.name !== RECEIVABLE).map((a) => ({ name: a.name, hidden: !!Number(a.hidden), icon: app.accountIcon(a) }));
  const listEl = h('div', { style: { 'max-height': '52vh', 'overflow-y': 'auto', margin: '0 -4px' } });
  const draw = () => {
    listEl.replaceChildren(...rows.map((r, i) => h('div', { class: `reorder-row${r.hidden ? ' is-hidden' : ''}` },
      h('span', { text: r.icon }),
      h('span', { class: 'r-name', text: r.name }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': '上移', text: '↑', disabled: i === 0, on: { click: () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } } }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': '下移', text: '↓', disabled: i === rows.length - 1, on: { click: () => { [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; draw(); } } }),
      h('button', { type: 'button', class: 'btn btn-sm', text: r.hidden ? '顯示' : '隱藏', on: { click: () => { r.hidden = !r.hidden; draw(); } } }))));
  };
  draw();
  app.modal({
    title: '帳戶排序／隱藏', message: '隱藏的帳戶不會出現在總覽與記帳選單，但仍計入餘額與歷史。', body: listEl,
    actions: [
      { label: '取消', value: false },
      {
        label: '儲存', kind: 'primary', onClick: async () => {
          await ledger.updateAccountOrderAndHidden(app.store, rows.map((r) => r.name), new Set(rows.filter((r) => r.hidden).map((r) => r.name)));
          app.toast('已更新帳戶排序');
        },
      },
    ],
  });
}

function creditCardModal(app, preset) {
  const { h } = app;
  const cards = app.accounts().filter((a) => a.account_type === '信用卡');
  if (!cards.length) { app.alert('沒有信用卡帳戶', '請先新增類型為「信用卡」的帳戶。'); return; }
  const cardSel = h('select', { class: 'select' }, cards.map((c) => h('option', { value: c.name, text: c.name })));
  cardSel.value = preset && cards.some((c) => c.name === preset) ? preset : cards[0].name;
  const daySel = h('select', { class: 'select' }, h('option', { value: '0', text: '未設定' }),
    Array.from({ length: 31 }, (_, i) => h('option', { value: String(i + 1), text: `每月 ${i + 1} 日` })));
  // Engine rule: default repayment account must be a visible 現金／銀行／存款 asset account.
  const payOpts = app.accounts().filter((a) => !Number(a.hidden) && a.nature !== '負債' && ['現金', '銀行', '存款'].includes(a.account_type));
  const paySel = h('select', { class: 'select' }, h('option', { value: '', text: '未指定' }), payOpts.map((a) => h('option', { value: a.name, text: a.name })));
  const sync = () => {
    const c = app.account(cardSel.value) || {};
    daySel.value = String(num(c.credit_due_day) || 0);
    paySel.value = c.credit_payment_account || '';
  };
  cardSel.addEventListener('change', sync);
  sync();
  app.modal({
    title: '信用卡還款日設定',
    message: '次月還款日依當月天數自動截斷（例如 31 日在 2 月為 28／29 日）。',
    body: h('div', null,
      h('label', { class: 'field' }, h('span', { class: 'field-label', text: '信用卡' }), cardSel),
      h('label', { class: 'field' }, h('span', { class: 'field-label', text: '次月還款日' }), daySel),
      h('label', { class: 'field' }, h('span', { class: 'field-label', text: '扣款帳戶' }), paySel)),
    actions: [
      { label: '取消', value: false },
      {
        label: '儲存', kind: 'primary', onClick: async () => {
          await ledger.setCreditCardSettings(app.store, cardSel.value, Number(daySel.value), paySel.value);
          app.toast('已更新還款設定');
        },
      },
    ],
  });
}

// ------------------------------------------------------------ render
function inlineStats(app, stats) {
  const { h } = app;
  return h('div', { class: 'inline-stats' }, stats.map(([label, value, tone = '', sign = false]) =>
    h('div', { class: 'inline-stat' },
      h('div', { class: 'stat-label', text: label }),
      h('div', { class: `stat-value ${tone}`, text: app.money(value, 'TWD', { sign }) }))));
}

function renderOverview(app, root) {
  const { h } = app;
  const nw = netWorth(app);
  const accounts = visible(app);
  root.appendChild(h('section', { class: 'hero' },
    h('div', { class: 'card-head' },
      h('div', { class: 'hero-label', text: '淨資產' }),
      h('button', {
        type: 'button', class: 'chip', id: 'accounts-manage', text: '管理 ⋯', style: { 'min-height': '44px' },
        on: { click: () => app.actionSheet({
          title: '管理帳戶',
          items: [
            { label: '新增帳戶', onSelect: () => addAccountModal(app) },
            { label: '帳戶排序／隱藏', onSelect: () => reorderModal(app) },
            ...(!accounts.some((a) => a.account_type === '信用卡') && app.accounts().some((a) => a.account_type === '信用卡')
              ? [{ label: '信用卡還款日設定', onSelect: () => creditCardModal(app) }] : []),
          ],
        }) },
      })),
    h('div', { class: `hero-value ${nw.net < 0 ? 'expense' : ''}`, text: app.money(nw.net, 'TWD') }),
    inlineStats(app, [['資產', nw.assets, 'income'], ['負債', nw.liabilities, 'expense'], ['投資', nw.invest]])));

  // Collapsible chart card
  let mode = String(app.getPref('accounts_section_mode', '配置') || '配置');
  if (!SECTION_MODES.includes(mode)) mode = '配置';
  const chart = h('section', { class: 'card', id: 'asset-chart' });
  const head = h('div', { class: 'card-head', style: { 'margin-bottom': mode === '收合' ? '0' : '10px' } },
    h('h3', { class: 'card-title', text: mode === '趨勢' ? '淨資產趨勢' : '資產配置' }),
    h('div', { class: 'seg compact section-seg' }, SECTION_MODES.map((m) => h('button', {
      type: 'button', class: `seg-btn${m === mode ? ' active' : ''}`, text: m, 'data-mode': m,
      on: { click: async () => { await app.setPref('accounts_section_mode', m); app.rerender(); } },
    }))));
  chart.appendChild(head);
  if (mode === '配置') {
    const items = allocation(app);
    if (!items.length) chart.appendChild(h('div', { class: 'empty', text: '尚無正值資產可顯示配置' }));
    else {
      const total = items.reduce((s, i) => s + i.value, 0);
      chart.appendChild(h('div', { class: 'donut-wrap' },
        donutSvg(app, items, { centerTop: '總資產', centerBottom: app.privacy ? '＊＊＊' : compact(total) }),
        h('div', { class: 'legend' }, items.slice(0, 7).map((it) => h('div', { class: 'legend-item' },
          h('span', { class: 'legend-dot', style: { background: it.color } }),
          h('span', { class: 'ellipsis', text: it.label }),
          h('span', { class: 'num', text: `${((it.value / total) * 100).toFixed(1)}%` }))))));
    }
  } else if (mode === '趨勢') {
    if (nw.credit) chart.appendChild(h('div', { class: 'muted small', text: `卡片溢繳 ${app.money(nw.credit, 'TWD')}` }));
    chart.appendChild(growthCard(app, { id: 'asset-trend', title: '淨資產趨勢', fn: invest.assetGrowth, granKey: 'assetGran', color: 'var(--accent)' }));
  }
  root.appendChild(chart);

  if (!accounts.length) {
    root.appendChild(h('div', { class: 'card empty' },
      h('div', { text: '尚未建立任何帳戶' }),
      h('button', { type: 'button', class: 'btn', text: '匯入搬家檔', on: { click: () => app.openSettings('import') } })));
    return;
  }
  const order = typeOrder(app);
  const groups = new Map();
  for (const a of accounts) {
    const t = a.account_type || '其他';
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(a);
  }
  const sortedTypes = [...groups.keys()].sort((x, y) => {
    const ix = order.indexOf(x); const iy = order.indexOf(y);
    return (ix < 0 ? 99 : ix) - (iy < 0 ? 99 : iy);
  });
  sortedTypes.forEach((t, gi) => {
    const list = groups.get(t);
    const subtotal = list.reduce((s, a) => s + app.balanceOf(a.name) * (num(a.rate) || 1), 0);
    const color = colorFor(app, t, gi);
    root.appendChild(h('div', { class: 'acct-group' },
      h('div', { class: 'acct-group-head' },
        h('span', { text: `${app.accountIcon({ account_type: t })} ${t}` }),
        t === '信用卡' ? h('button', {
          type: 'button', class: 'chip', id: 'accounts-credit-settings', text: '還款日', style: { 'min-height': '44px' },
          on: { click: () => creditCardModal(app) },
        }) : null,
        h('span', { class: 'num', text: app.money(subtotal, 'TWD') })),
      h('div', { class: 'ios-group acct-list' }, list.map((a) => accountCard(app, a, color)))));
  });

  const recv = app.balanceOf(RECEIVABLE);
  if (Math.abs(recv) > 1e-9) {
    root.appendChild(h('div', { class: 'acct-group' },
      h('div', { class: 'acct-group-head' }, h('span', { text: '🧾 待收款' }),
        h('button', { type: 'button', class: 'card-link', text: '到首頁收款 ›', on: { click: () => app.navigate('home', { resetScroll: true }) } })),
      h('div', { class: 'ios-group acct-list' }, accountCard(app, { name: RECEIVABLE, account_type: '待收款', currency: 'TWD', rate: 1, icon: '🧾' }, '#F59E0B'))));
  }
}

function compact(v) {
  const a = Math.abs(v);
  if (a >= 1e8) return `${(v / 1e8).toFixed(2)}億`;
  if (a >= 1e4) return `${(v / 1e4).toFixed(a >= 1e6 ? 0 : 1)}萬`;
  return Math.round(v).toLocaleString('en-US');
}

function accountCard(app, a, color) {
  const { h } = app;
  const cur = String(a.currency || 'TWD').toUpperCase();
  const bal = app.balanceOf(a.name);
  const isCard = a.account_type === '信用卡';
  let amtText = app.money(bal, cur);
  let amtCls = bal < 0 ? 'expense' : '';
  let label = '';
  if (isCard) {
    if (bal < -1e-9) { label = '欠款'; amtText = app.money(-bal, cur); amtCls = 'expense'; }
    else if (bal > 1e-9) { label = 'Credit／溢繳'; amtCls = 'income'; }
    else label = '無欠款';
  }
  const subs = [];
  if (cur !== 'TWD' && cur !== 'NTD') subs.push(`${cur} · ≈ ${app.money(bal * (num(a.rate) || 1), 'TWD')}`);
  if (isCard) {
    const due = num(a.credit_due_day);
    subs.push(due ? `次月 ${due} 日還款${a.credit_payment_account ? ` · ${a.credit_payment_account}` : ''}` : '未設定還款日');
  }
  return h('button', {
    type: 'button', class: 'acct-card ios-row', style: { '--icon-color': color },
    on: { click: () => app.navigate('history', { account: a.name, resetScroll: true }) },
  },
  h('span', { class: 'acct-icon', text: app.accountIcon(a) }),
  h('span', { class: 'acct-main' },
    h('span', { class: 'acct-name', style: { display: 'block' }, text: a.name }),
    subs.length ? h('span', { class: 'acct-sub', style: { display: 'block' }, text: subs.join(' · ') }) : null),
  h('span', { class: `acct-amt ${amtCls}` },
    label ? h('span', { class: 'acct-amt-sub', text: label }) : null,
    amtText));
}

// ------------------------------------------------------------ investment actions
const BASE_CURRENCIES = new Set(['TWD', 'NTD', '']);
const fmtNum = (v, digits = 6) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString('en-US', { maximumFractionDigits: digits }) : '—');

function securitiesSorted(app) {
  return app.list('securities').slice().sort((a, b) => num(a.sort_order) - num(b.sort_order) || num(a.seq) - num(b.seq) || String(a.ticker).localeCompare(String(b.ticker)));
}

/** Non-TWD currencies used by visible accounts and held securities. */
export function heldForeignCurrencies(app, holdings) {
  const set = new Set();
  for (const a of app.accounts()) {
    const c = String(a.currency || 'TWD').toUpperCase();
    if (!BASE_CURRENCIES.has(c) && a.name !== RECEIVABLE && !Number(a.hidden)) set.add(c);
  }
  for (const x of holdings) if (!BASE_CURRENCIES.has(x.currency)) set.add(x.currency);
  return [...set].sort();
}

async function updateFx(app, holdings) {
  const currencies = heldForeignCurrencies(app, holdings);
  if (!currencies.length) { app.toast('目前沒有外幣帳戶或外幣持股，不需更新匯率'); return; }
  if (navigator.onLine === false) { app.alert('目前離線', '請連線後再更新匯率；現有匯率維持不變。'); return; }
  if (typeof invest.fetchFrankfurterFx !== 'function' || typeof invest.applyFxRates !== 'function') { app.alert('無法更新匯率', '匯率模組尚未就緒。'); return; }
  ui.fxBusy = true; app.rerender();
  try {
    // Engine contract: { rates: {USD: {rate, date, source}}, errors: [{target, error}] }.
    const res = await invest.fetchFrankfurterFx(currencies, {});
    const rateOf = (q) => Number(q && typeof q === 'object' ? q.rate : q);
    const valid = Object.fromEntries(Object.entries(res?.rates || {}).filter(([, q]) => rateOf(q) > 0));
    const errors = Array.isArray(res?.errors) ? res.errors : [];
    const failed = [...new Set([
      ...errors.map((e) => `${String(e?.target ?? e).toUpperCase()}${e?.error ? `（${e.error}）` : ''}`),
      ...currencies.filter((c) => !(c in valid) && !errors.some((e) => String(e?.target).toUpperCase() === c)),
    ])];
    if (!Object.keys(valid).length) {
      app.alert('匯率更新失敗', `無法取得最新匯率：${failed.join('、') || currencies.join('、')}\n現有匯率維持不變。`);
      return;
    }
    const applied = await invest.applyFxRates(app.store, valid);
    const count = Number(applied?.updatedCount ?? 0);
    const failText = failed.length ? `；失敗：${failed.join('、')}` : '';
    if (!count) {
      app.toast(`匯率沒有更新（已有相同或更新日期的報價）${failText}`, { duration: 4200 });
      return;
    }
    const detail = Object.entries(valid).map(([c, q]) => `${c} ${fmtNum(rateOf(q), 4)}`).join('、');
    app.toast(`已更新 ${count} 項匯率（${detail}）${failText}`, { duration: 4200 });
  } catch (e) {
    app.alert('匯率更新失敗', `${String(e?.message || e)}\n現有匯率維持不變。`);
  } finally {
    ui.fxBusy = false; app.rerender();
  }
}

export async function autoSyncGithubQuotes(app) {
  const holdings = invest.investmentSummary(app.store.state).rows;
  if (!holdings.length) return false;
  return syncGithubQuotes(app, holdings, { silent: true });
}

async function syncGithubQuotes(app, holdings, { triggerRefresh = false, silent = false } = {}) {
  if (!holdings.length) { if (!silent) app.toast('目前沒有持股'); return false; }
  if (navigator.onLine === false) { if (!silent) app.alert('目前離線', '請連線後再更新股價；現有股價維持不變。'); return false; }
  const cfg = await app.backup?.getConfig?.().catch(() => null);
  if (!cfg?.enabled || typeof app.backup?.readRepoJson !== 'function') {
    if (!silent) app.alert('尚未綁定 GitHub 私人倉庫', '請先到右上角「⚙ 設定與備份」綁定你的私人倉庫（bookkeep-backup），即可自動拉取排程抓好的股價。');
    return false;
  }
  if (ui.quoteBusy) return false;
  if (!silent) { ui.quoteBusy = true; app.rerender(); }
  try {
    const wanted = [...new Set(holdings.map((h) => String(h.ticker || '').trim()).filter(Boolean))];
    let triggered = false;
    if (!silent) {
      const curTickers = await app.backup.readRepoJson('quotes/tickers.json');
      const existingList = Array.isArray(curTickers?.data?.tickers) ? curTickers.data.tickers
        : Array.isArray(curTickers?.data) ? curTickers.data : [];
      const norm = (arr) => [...new Set(arr.map((x) => String(x || '').trim().toUpperCase()).filter(Boolean))].sort().join(',');
      if (!curTickers.exists || norm(existingList) !== norm(wanted) || triggerRefresh) {
        await app.backup.writeRepoJson('quotes/tickers.json', {
          tickers: wanted,
          requested_at: new Date().toISOString(),
        }, 'chore: sync bookkeep held tickers');
        triggered = true;
      }
      if (triggerRefresh) {
        app.toast('已通知 GitHub 私人倉庫重抓股價，約 20 秒後再點「自動抓股價」即可匯入', { duration: 5000 });
        return true;
      }
    }
    const latest = await app.backup.readRepoJson('quotes/latest.json');
    if (!latest.exists || !latest.data?.quotes) {
      if (!silent) {
        app.alert(
          triggered ? '已送出持股清單' : '尚無遠端報價檔',
          triggered
            ? `已將目前 ${wanted.length} 檔持股同步到私人倉庫（quotes/tickers.json）。\n若已完成 Actions 腳本設定，約 20 秒後再點一次「自動抓股價」即可匯入最新價格！`
            : '私人倉庫中尚未找到 quotes/latest.json，請確認已上傳 .github/workflows/update_quotes.yml 與 quotes/fetch_quotes.py。',
        );
      }
      return false;
    }
    let fxApplied = 0;
    let fxHistory = 0;
    if (latest.data.fx && Object.keys(latest.data.fx).length) {
      const fxRes = await invest.applyFxRates(app.store, latest.data.fx);
      fxApplied = Number(fxRes?.updatedCount || 0);
      fxHistory = Number(fxRes?.historyCount || 0);
    }
    const applied = await invest.applyStockQuotes(app.store, latest.data.quotes);
    const stockHistory = Number(applied?.historyCount || 0);
    const rebuiltCount = Math.max(Number(applied?.rebuiltCount || 0), fxApplied ? 0 : 0);
    const hasHistory = Object.values(latest.data.quotes).some((q) => Array.isArray(q?.history) && q.history.length > 1);
    const missingHist = Array.isArray(applied?.missingTickers) ? applied.missingTickers : [];
    const stamp = String(latest.data.updated_at || '').slice(0, 10);
    const errs = Array.isArray(latest.data.errors) ? latest.data.errors : [];
    const errText = errs.length ? `；未取得 ${errs.length} 檔` : '';
    const missText = missingHist.length ? `；缺歷史價 ${missingHist.join('、')}` : '';
    const noHistText = !hasHistory ? '（遠端僅含單日價格，請確認私人倉庫 fetch_quotes.py 已更新）' : '';
    const trigText = triggered ? '（已同步新持股清單，約 20 秒後可再點一次取新價）' : '';
    if (!applied.updatedCount && !fxApplied && !stockHistory && !fxHistory && !rebuiltCount) {
      if (!silent) {
        app.toast(`股價已是最新（遠端更新 ${stamp || '—'}）${errText}${missText}${noHistText}${trigText}`, {
          duration: 4800,
          actionLabel: '請求重抓',
          onAction: () => syncGithubQuotes(app, holdings, { triggerRefresh: true }),
        });
      }
      return hasHistory && !missingHist.length;
    }
    const parts = [];
    if (applied.updatedCount) parts.push(`${applied.updatedCount} 檔股價`);
    if (stockHistory > applied.updatedCount) parts.push(`補齊 ${stockHistory} 筆歷史收盤`);
    if (rebuiltCount) parts.push(`補建 ${rebuiltCount} 日市值`);
    if (fxApplied) parts.push(`${fxApplied} 項匯率`);
    else if (fxHistory) parts.push(`補齊 ${fxHistory} 筆歷史匯率`);
    if (silent) {
      app.toast(`已自動同步 ${parts.join('、')}${stamp ? `（${stamp}）` : ''}${missText}`, { duration: 3600 });
      return hasHistory && !missingHist.length;
    }
    app.toast(`已更新 ${parts.join('、')}${stamp ? `（${stamp}）` : ''}${errText}${missText}${noHistText}${trigText}`, {
      duration: 4800,
      actionLabel: '請求重抓',
      onAction: () => syncGithubQuotes(app, holdings, { triggerRefresh: true }),
    });
    return hasHistory && !missingHist.length;
  } catch (e) {
    if (!silent) app.alert('自動抓股價失敗', `${String(e?.message || e)}\n現有股價維持不變。`);
    return false;
  } finally {
    if (!silent) { ui.quoteBusy = false; app.rerender(); }
  }
}

function openPriceModal(app, holdings) {
  const { h } = app;
  if (!holdings.length) { app.toast('目前沒有持股'); return; }
  const today = app.util.todayIso();
  const inputs = [];
  const rows = holdings.map((x) => {
    const input = h('input', {
      class: 'input price-input', type: 'text', inputmode: 'decimal', autocomplete: 'off', 'data-ticker': x.ticker,
      placeholder: x.price ? fmtNum(x.price, 6) : '輸入現價', 'aria-label': `${x.ticker} 現價`,
    });
    inputs.push({ x, input });
    return h('div', { class: 'price-row' },
      h('div', { class: 'price-meta' },
        h('div', { class: 'price-ticker ellipsis', text: `${x.ticker}${x.name && x.name !== x.ticker ? ` ${x.name}` : ''}` }),
        h('div', { class: 'muted small', text: `目前 ${x.price ? fmtNum(x.price, 6) : '—'} ${x.currency}` })),
      input);
  });
  const date = h('input', { class: 'input', type: 'date', value: today, max: today, 'data-price-date': '1' });
  const body = h('div', { class: 'price-form' },
    h('div', { class: 'price-list' }, rows),
    h('label', { class: 'field', style: { 'margin-top': '10px' } }, h('span', { class: 'field-label', text: '報價日期' }), date));
  app.modal({
    title: '更新股價', message: '只需填寫要更新的持股；留空表示不變。', body,
    actions: [
      { label: '取消', value: false },
      {
        label: '儲存', kind: 'primary', onClick: async () => {
          if (typeof invest.updateSecurityPrice !== 'function') throw new Error('股價模組尚未就緒');
          const edits = [];
          for (const { x, input } of inputs) {
            if (!input.value.trim()) continue;
            const price = parseAmountText(app, input.value, `${x.ticker} 現價`);
            if (price !== x.price) edits.push({ x, price });
          }
          if (!edits.length) { app.toast('沒有變更'); return true; }
          for (const { x, price } of edits) {
            await invest.updateSecurityPrice(app.store, x.ticker, { price, currency: x.currency, date: date.value || today });
          }
          app.toast(`已更新 ${edits.length} 檔股價`);
          return true;
        },
      },
    ],
  });
}

function openOrderModal(app, holdings) {
  const { h } = app;
  const held = new Set(holdings.map((x) => x.ticker.toUpperCase()));
  // setSecurityOrder needs every known ticker: saved securities + any SEC: ref in investment transactions.
  const rows = securitiesSorted(app).map((s) => ({ ticker: String(s.ticker).trim(), name: s.name || '', held: held.has(String(s.ticker).trim().toUpperCase()) }));
  const known = new Set(rows.map((r) => r.ticker));
  for (const tx of app.list('transactions')) {
    if (tx.type !== '投資') continue;
    for (const ref of [tx.from_account, tx.to_account]) {
      const t = String(ref || '').startsWith('SEC:') ? String(ref).slice(4).trim() : '';
      if (t && !known.has(t)) { known.add(t); rows.push({ ticker: t, name: '', held: held.has(t.toUpperCase()) }); }
    }
  }
  rows.sort((a, b) => Number(b.held) - Number(a.held)); // stable: keeps saved order inside each group
  if (rows.length < 2) { app.toast('持股少於 2 檔，不需排序'); return; }
  const listEl = h('div', { class: 'reorder-list' });
  const draw = () => {
    listEl.replaceChildren(...rows.map((r, i) => h('div', { class: `reorder-row${r.held ? '' : ' is-hidden'}`, 'data-ticker': r.ticker },
      h('span', { class: 'r-name', text: `${r.ticker}${r.name && r.name !== r.ticker ? ` ${r.name}` : ''}${r.held ? '' : '（未持有）'}` }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': `上移 ${r.ticker}`, text: '↑', disabled: i === 0, on: { click: () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } } }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': `下移 ${r.ticker}`, text: '↓', disabled: i === rows.length - 1, on: { click: () => { [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; draw(); } } }))));
  };
  draw();
  app.modal({
    title: '持股排序', message: '調整持股清單與配置圖的顯示順序。', body: listEl,
    actions: [
      { label: '取消', value: false },
      {
        label: '儲存', kind: 'primary', onClick: async () => {
          if (typeof invest.setSecurityOrder !== 'function') throw new Error('排序模組尚未就緒');
          await invest.setSecurityOrder(app.store, rows.map((r) => r.ticker));
          app.toast('已更新持股排序');
        },
      },
    ],
  });
}

function sortHoldings(app, holdings) {
  const order = new Map(securitiesSorted(app).map((s, i) => [String(s.ticker).toUpperCase(), i]));
  return holdings.slice().sort((a, b) => {
    const ia = order.has(a.ticker.toUpperCase()) ? order.get(a.ticker.toUpperCase()) : 1e9;
    const ib = order.has(b.ticker.toUpperCase()) ? order.get(b.ticker.toUpperCase()) : 1e9;
    return ia - ib || b.mv - a.mv;
  });
}

function renderInvestments(app, root) {
  const { h } = app;
  const d = investmentData(app);
  const holdings = sortHoldings(app, d.holdings);
  root.appendChild(h('section', { class: 'hero' },
    h('div', { class: 'card-head' },
      h('div', { class: 'hero-label', text: '投資市值' }),
      h('div', { class: `hero-sub ${d.ret >= 0 ? 'income' : 'expense'}`, text: app.maskText(`總報酬率 ${d.ret >= 0 ? '+' : ''}${d.ret.toFixed(2)}%`) })),
    h('div', { class: 'hero-value', id: 'invest-mv', text: app.money(d.mv, 'TWD') }),
    inlineStats(app, [
      ['未實現', d.pnl, d.pnl >= 0 ? 'income' : 'expense', true],
      ['已實現', d.realized, d.realized >= 0 ? 'income' : 'expense', true],
      ['成本', d.cost],
    ])));

  root.appendChild(h('div', { class: 'chip-bar' },
    h('button', { type: 'button', class: 'chip active', id: 'invest-auto-quotes', text: ui.quoteBusy ? '同步中…' : '自動抓股價', disabled: ui.quoteBusy, on: { click: () => syncGithubQuotes(app, holdings) } }),
    h('button', { type: 'button', class: 'chip', id: 'invest-fx', text: ui.fxBusy ? '更新中…' : '更新匯率', disabled: ui.fxBusy, on: { click: () => updateFx(app, holdings) } }),
    h('button', {
      type: 'button', class: 'chip', id: 'invest-more', text: '更多 ⋯',
      on: { click: () => app.actionSheet({
        title: '持股管理',
        items: [
          { label: '手動更新股價', onSelect: () => openPriceModal(app, holdings) },
          { label: '持股排序', onSelect: () => openOrderModal(app, holdings) },
        ],
      }) },
    })));

  // Collapsible chart: 配置 / 趨勢 / 收合
  let mode = String(app.getPref('investment_section_mode', '配置') || '配置');
  if (!SECTION_MODES.includes(mode)) mode = '配置';
  const chart = h('section', { class: 'card', id: 'invest-chart' },
    h('div', { class: 'card-head', style: { 'margin-bottom': mode === '收合' ? '0' : '10px' } },
      h('h3', { class: 'card-title', text: mode === '趨勢' ? '市值趨勢' : '持股配置' }),
      h('div', { class: 'seg compact section-seg' }, SECTION_MODES.map((m) => h('button', {
        type: 'button', class: `seg-btn${m === mode ? ' active' : ''}`, text: m, 'data-mode': m,
        on: { click: async () => { await app.setPref('investment_section_mode', m); app.rerender(); } },
      })))));
  if (mode === '配置') {
    let items = [];
    try { items = invest.holdingAllocation?.(app.state) || []; } catch (e) { console.error('holdingAllocation', e); }
    if (!items.length) chart.appendChild(h('div', { class: 'empty', text: '尚無持股市值可顯示配置' }));
    else {
      const total = items.reduce((s, i) => s + num(i.value), 0);
      const holder = h('div', { class: 'donut-holder' });
      const { slices } = renderDonutChart(holder, {
        items: items.map((i) => ({ name: i.name, value: num(i.value) })), total, centerTitle: '投資市值',
        formatValue: compact, colorFor: (name, i) => colorFor(app, name, i), privacyMode: app.privacy,
      });
      chart.appendChild(h('div', { class: 'donut-wrap invest-donut' }, holder,
        h('div', { class: 'legend' }, slices.map((it) => h('div', { class: 'legend-item' },
          h('span', { class: 'legend-dot', style: { background: it.color } }),
          h('span', { class: 'ellipsis', text: it.name }),
          h('span', { class: 'num', text: `${total ? ((it.value / total) * 100).toFixed(1) : '0.0'}%` }))))));
    }
  } else if (mode === '趨勢') {
    chart.appendChild(growthCard(app, { id: 'invest-trend', title: '投資市值趨勢', fn: invest.investmentGrowth, granKey: 'invGran', color: '#F59E0B' }));
  }
  root.appendChild(chart);

  const card = h('section', { class: 'acct-group' },
    h('h3', { class: 'acct-group-head', text: `持股（${holdings.length}）` }));
  if (!holdings.length) {
    card.appendChild(h('div', { class: 'empty', text: '目前沒有持股。可在「＋」選擇「投資」記錄買入。' }));
  } else {
    const list = h('div', { class: 'ios-group acct-list holding-list' });
    holdings.forEach((x, i) => {
      const pct = x.cost ? (x.pnl / x.cost) * 100 : 0;
      list.appendChild(h('button', {
        type: 'button', class: 'ios-row acct-card holding-card', 'data-ticker': x.ticker, style: { '--icon-color': colorFor(app, x.ticker, i) },
        on: { click: () => app.navigate('history', { account: `SEC:${x.ticker}`, resetScroll: true }) },
      },
      h('span', { class: 'acct-main' },
        h('span', { class: 'acct-name', style: { display: 'block' }, text: `${x.ticker}${x.name && x.name !== x.ticker ? ` ${x.name}` : ''}` }),
        h('span', { class: 'acct-sub', style: { display: 'block' }, text: app.maskText(`${fmtNum(x.shares)} 股 · 均價 ${x.avg ? fmtNum(x.avg, 4) : '—'} · 現價 ${x.price ? fmtNum(x.price, 4) : '—'}${x.currency !== 'TWD' ? ` ${x.currency}` : ''}`) })),
      h('span', { class: 'acct-amt' },
        h('span', { class: 'holding-mv', text: app.money(x.mv, 'TWD') }),
        h('span', { class: `acct-amt-sub ${x.pnl >= 0 ? 'income' : 'expense'}`, text: app.privacy ? '＊＊＊' : `${x.pnl >= 0 ? '+' : ''}${pct.toFixed(2)}%` }))));
    });
    card.appendChild(list);
  }
  root.appendChild(card);
}

export function render(app, root, params) {
  const { h } = app;
  if (params && params.segment && SEGMENTS.includes(params.segment)) ui.seg = params.segment;
  root.appendChild(h('div', { class: 'seg' }, SEGMENTS.map((s) => h('button', {
    type: 'button', class: `seg-btn${s === ui.seg ? ' active' : ''}`, text: s,
    on: { click: () => { ui.seg = s; app.rerender(); } },
  }))));
  if (ui.seg === '投資持股') renderInvestments(app, root);
  else renderOverview(app, root);
}
