// Home: 日/週/月/年 period hero, 未來現金流 (30/60/90), 待處理 (recurring confirm + receivable repayment), recent items.
import * as reports from './reports_engine.js';
import * as ledger from './ledger_engine.js';
import * as rec from './recurring_engine.js';
import { renderLineChart } from './charts.js';
import { confirmRecurringModal, openRecurringManager, pendingItems, parseAmountText, freqLabel } from './ui_recurring.js';

const PERIODS = ['日', '週', '月', '年'];
const CF_DAYS = [30, 60, 90];
const RECEIVABLE = '待收款';
const HOME_PENDING_MAX = 1;
const ui = { mode: '月', offset: 0, currency: '', cfDays: 30, cfCur: 'TWD' };

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function parseIso(s) { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d); }

export function periodRange(mode, offset, todayIsoStr) {
  const t = parseIso(todayIsoStr);
  if (mode === '日') {
    const d = new Date(t.getFullYear(), t.getMonth(), t.getDate() + offset);
    return { start: iso(d), end: iso(d), label: `${d.getMonth() + 1}月${d.getDate()}日${offset === 0 ? '（今天）' : ''}` };
  }
  if (mode === '週') {
    const dow = (t.getDay() + 6) % 7; // Monday = 0
    const s = new Date(t.getFullYear(), t.getMonth(), t.getDate() - dow + offset * 7);
    const e = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 6);
    return { start: iso(s), end: iso(e), label: `${s.getMonth() + 1}/${s.getDate()} – ${e.getMonth() + 1}/${e.getDate()}${offset === 0 ? '（本週）' : ''}` };
  }
  if (mode === '月') {
    const s = new Date(t.getFullYear(), t.getMonth() + offset, 1);
    const e = new Date(s.getFullYear(), s.getMonth() + 1, 0);
    return { start: iso(s), end: iso(e), label: `${s.getFullYear()}年${s.getMonth() + 1}月`, month: `${s.getFullYear()}-${pad(s.getMonth() + 1)}` };
  }
  const y = t.getFullYear() + offset;
  return { start: `${y}-01-01`, end: `${y}-12-31`, label: `${y}年`, year: String(y) };
}

export function reportCurrencyOptions(app) {
  const curs = new Set(['TWD', 'USD']);
  for (const a of app.accounts()) if (a.currency) curs.add(String(a.currency).toUpperCase());
  curs.delete('NTD');
  return [{ value: '', label: '台幣（全部換算）' }, ...[...curs].map((c) => ({ value: c, label: c }))];
}

export function normalizeSummary(r) {
  if (Array.isArray(r)) return { income: Number(r[0]) || 0, expense: Number(r[1]) || 0 };
  if (r && typeof r === 'object') return { income: Number(r.income) || 0, expense: Number(r.expense) || 0 };
  return { income: 0, expense: 0 };
}

export function sortedTransactions(app) {
  return app.list('transactions').slice().sort((a, b) => {
    const da = a.tx_date || ''; const db = b.tx_date || '';
    if (da !== db) return da < db ? 1 : -1;
    return (Number(b.seq) || 0) - (Number(a.seq) || 0);
  });
}

export function txCard(app, tx, { onTap, extra, hideDate = false } = {}) {
  const { h } = app;
  const d = app.txDisplay(tx);
  const note = String(tx.note || '').trim();
  const feeCur = tx.type === '轉帳' ? app.currencyOf(tx.from_account)
    : tx.type === '投資' ? app.currencyOf(String(tx.from_account).startsWith('SEC:') ? tx.to_account : tx.from_account)
    : app.currencyOf(tx.account);
  const activate = () => (onTap ? onTap(tx) : app.openEdit(tx));
  return h('div', {
    role: 'button', tabindex: '0', class: `tx-card${Number(tx.report_excluded) ? ' excluded' : ''}`, style: { '--icon-color': d.color },
    'aria-label': `${d.title} ${d.amount} ${tx.tx_date || ''}`,
    on: {
      click: activate,
      keydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } },
    },
  },
  h('span', { class: 'tx-icon', 'aria-hidden': 'true', text: d.icon }),
  h('span', { class: 'tx-main' },
    h('span', { class: 'tx-line1' },
      h('span', { class: 'tx-title', text: d.title }),
      h('span', { class: `tx-amt ${d.cls}`, text: d.amount })),
    h('span', { class: 'tx-line2' },
      h('span', { class: 'ellipsis', text: [d.account, note].filter(Boolean).join(' · ') || ' ' }),
      Number(tx.fee) > 0 ? h('span', { class: 'tag', text: `手續費 ${app.money(tx.fee, feeCur)}` }) : null,
      tx.report_month && tx.type === '支出' ? h('span', { class: 'tag', text: `歸屬 ${tx.report_month}` }) : null,
      Number(tx.receivable_amount) > 0 ? h('span', { class: 'tag', text: '代墊' }) : null,
      Number(tx.report_excluded) ? h('span', { class: 'tag', text: '不計' }) : null,
      hideDate ? null : h('span', { class: 'num', text: String(tx.tx_date || '').slice(5) }))),
  extra || null);
}

// ------------------------------------------------------------ 未來現金流
const toArr = (v) => (Array.isArray(v) ? v : v instanceof Map ? [...v.values()] : v && typeof v === 'object' ? Object.values(v) : []);
const shortDate = (d) => { const s = String(d || ''); return s.length >= 10 ? `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}` : s; };

/** Normalise futureCashflowByCurrency() output into {CUR: {current, income, expense, projected, points:[{date,value}], events:[]}}. */
export function cashflowByCurrency(app, days) {
  let raw = null;
  try { raw = rec.futureCashflowByCurrency?.(app.state, days, app.util.todayIso()); } catch (e) { console.error('futureCashflowByCurrency', e); return { error: String(e?.message || e), data: {} }; }
  const entries = raw instanceof Map ? [...raw.entries()] : raw && typeof raw === 'object' ? Object.entries(raw) : [];
  const data = {};
  for (const [key, v] of entries) {
    if (!v || typeof v !== 'object') continue;
    const cur = String(v.currency || key).toUpperCase();
    const points = toArr(v.points).map((p) => (Array.isArray(p)
      ? { date: String(p[0]), value: Number(p[1]) || 0 }
      : { date: String(p.date ?? p.day ?? ''), value: Number(p.value ?? p.balance ?? p.running) || 0 }));
    const events = toArr(v.events).map((e) => (Array.isArray(e)
      ? { date: String(e[0]), delta: Number(e[1]) || 0, item: e[2] || {} }
      : { date: String(e.date ?? e.due_date ?? ''), delta: Number(e.delta ?? e.amount) || 0, item: e.item || e }));
    data[cur] = {
      current: Number(v.current) || 0,
      income: Number(v.income ?? v.inflow) || 0,
      expense: Math.abs(Number(v.expense ?? v.outflow) || 0),
      projected: Number(v.projected ?? v.end ?? (points.length ? points[points.length - 1].value : v.current)) || 0,
      points, events,
    };
  }
  return { error: '', data };
}

function openCashflowEventsModal(app, events, cur, days) {
  const { h } = app;
  const body = h('div', { class: 'cf-events-modal' },
    events.map((e) => {
      const it = e.item || {};
      const label = it.label || it.name || [it.main, it.sub].filter(Boolean).join(' / ') || (e.delta >= 0 ? '流入' : '流出');
      return h('div', { class: 'cf-event' },
        h('span', { class: 'num muted', text: shortDate(e.date) }),
        h('span', { class: 'ellipsis', text: label }),
        h('span', { class: `num ${e.delta >= 0 ? 'income' : 'expense'}`, text: app.money(e.delta, cur, { sign: true }) }));
    }));
  return app.modal({ title: `未來 ${days} 天現金流事件（${events.length} 筆）`, body, actions: [{ label: '關閉', kind: 'primary', value: true }] });
}

function cashflowCard(app) {
  const { h } = app;
  const { data, error } = cashflowByCurrency(app, ui.cfDays);
  const curs = Object.keys(data).sort((a, b) => (a === 'TWD' ? -1 : b === 'TWD' ? 1 : a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)));
  if (!curs.includes(ui.cfCur)) ui.cfCur = curs[0] || 'TWD';
  const cur = ui.cfCur;
  const cf = data[cur] || { current: 0, income: 0, expense: 0, projected: 0, points: [], events: [] };
  const controls = h('div', { class: 'cf-inline-controls' },
    h('div', { class: 'seg compact cf-days' }, CF_DAYS.map((d) => h('button', {
      type: 'button', class: `seg-btn${d === ui.cfDays ? ' active' : ''}`, text: `${d}天`, 'data-days': String(d),
      'aria-pressed': d === ui.cfDays ? 'true' : 'false',
      on: { click: () => { ui.cfDays = d; app.rerender(); } },
    }))),
    curs.length > 1 ? h('div', { class: 'chip-row cf-curs' }, curs.map((c) => h('button', {
      type: 'button', class: `chip${c === cur ? ' active' : ''}`, text: c === 'TWD' ? '台幣' : c, 'data-cur': c,
      on: { click: () => { ui.cfCur = c; app.rerender(); } },
    }))) : null);
  const card = h('section', { class: 'card cashflow-card home-card', id: 'home-cashflow', 'aria-label': '未來現金流' },
    h('div', { class: 'card-head cf-head' },
      h('div', { class: 'cf-hero' },
        h('div', { class: 'cf-hero-label', text: `${ui.cfDays} 天後預計餘額` }),
        error ? null : h('div', { class: `cf-projected ${cf.projected < 0 ? 'expense' : ''}`, text: app.money(cf.projected, cur) })),
      controls));
  if (error) {
    card.appendChild(h('div', { class: 'sheet-error', text: `現金流計算失敗：${error}` }));
    return card;
  }
  // One calm summary line instead of three grey boxes (each part stays a .stat span).
  const stat = (label, value, cls = '') => h('span', { class: 'stat' },
    h('span', { class: 'stat-label', text: label }), h('span', { class: `stat-value ${cls}`, text: value }));
  card.appendChild(h('div', { class: 'cf-stats' },
    stat('目前', app.money(cf.current, cur)),
    stat('流入', `+${app.money(cf.income, cur)}`, 'income'),
    stat('流出', `-${app.money(cf.expense, cur)}`, 'expense')));
  const chart = h('div', { class: 'cf-chart' });
  card.appendChild(chart);
  renderLineChart(chart, {
    points: cf.points.map((p) => ({ label: shortDate(p.date), value: p.value })),
    color: cf.projected < 0 ? 'var(--expense)' : 'var(--accent)',
    formatValue: (v) => app.money(v, cur, { mask: false }),
    privacyMode: app.privacy,
    height: 180,
    compact: true,
    tightScale: true,
  });
  const events = cf.events.slice().sort((a, b) => a.date.localeCompare(b.date));
  if (events.length) {
    const first = events[0];
    const it = first.item || {};
    const label = it.label || it.name || [it.main, it.sub].filter(Boolean).join(' / ') || (first.delta >= 0 ? '流入' : '流出');
    card.appendChild(h('button', {
      type: 'button', class: 'cf-event-bar',
      on: { click: () => openCashflowEventsModal(app, events, cur, ui.cfDays) },
    },
    h('span', { class: 'num muted', text: shortDate(first.date) }),
    h('span', { class: 'ellipsis', text: label }),
    h('span', { class: `num ${first.delta >= 0 ? 'income' : 'expense'}`, text: app.money(first.delta, cur, { sign: true }) }),
    events.length > 1 ? h('span', { class: 'muted small', text: `共${events.length}筆 ›` }) : null));
  }
  return card;
}

// ------------------------------------------------------------ 待處理
export function openReceivables(app) {
  let map;
  try { map = app.util.toMap(ledger.receivableStatusMap?.(app.state)); } catch (e) { console.error('receivableStatusMap', e); return []; }
  const out = [];
  for (const v of map.values()) {
    if (v && typeof v === 'object' && Number(v.remaining) > 1e-9 && v.source) out.push(v);
  }
  return out.sort((a, b) => String(a.source.tx_date || '').localeCompare(String(b.source.tx_date || '')) || Number(a.source.seq) - Number(b.source.seq));
}

export function receivableDestinations(app) {
  return app.accounts().filter((a) => !Number(a.hidden) && a.name !== RECEIVABLE && !String(a.name).startsWith('SEC:'));
}

function amountText(v) {
  const n = Number(v) || 0;
  return String(Math.round(n * 1e8) / 1e8);
}

export function repaymentModal(app, status) {
  const { h } = app;
  const src = status.source;
  const srcCur = String(status.currency || app.currencyOf(src.account)).toUpperCase();
  const today = app.util.todayIso();
  const title = [src.main, src.sub].filter(Boolean).join(' / ') || '代墊款';
  const date = h('input', { class: 'input', type: 'date', value: today < String(src.tx_date || '') ? String(src.tx_date) : today, min: String(src.tx_date || ''), 'data-rp': 'date' });
  const dests = receivableDestinations(app);
  const destSel = h('select', { class: 'select', 'data-rp': 'account' }, dests.map((a) => h('option', { value: a.name, text: `${app.accountIcon(a)} ${a.name}${a.account_type === '信用卡' ? '（信用卡）' : ''}` })));
  if (dests.some((a) => a.name === src.account)) destSel.value = src.account;
  const fullText = amountText(status.remaining);
  const amount = h('input', { class: 'input', type: 'text', inputmode: 'decimal', value: fullText, autocomplete: 'off', 'data-rp': 'amount' });
  const inAmount = h('input', { class: 'input', type: 'text', inputmode: 'decimal', autocomplete: 'off', 'data-rp': 'in-amount' });
  const note = h('input', { class: 'input', type: 'text', placeholder: '預設：收回待收款', autocomplete: 'off', 'data-rp': 'note' });
  const inLabel = h('span', { class: 'field-label' });
  const inField = h('label', { class: 'field' }, inLabel, inAmount);
  let inTouched = false;
  inAmount.addEventListener('input', () => { inTouched = true; });
  const estimate = () => {
    const dc = app.currencyOf(destSel.value);
    let amt = NaN;
    try { amt = parseAmountText(app, amount.value, '金額'); } catch { amt = NaN; }
    const destRate = ['TWD', 'NTD'].includes(dc) ? 1 : app.rateOf(destSel.value);
    const v = (amt * (Number(status.rate) || 1)) / (destRate || 1);
    if (!Number.isFinite(v) || v <= 0) return '';
    const p = ['TWD', 'NTD', 'JPY', 'KRW'].includes(dc) ? 0 : dc === 'USD' ? 2 : 4;
    return String(Math.round(v * 10 ** p) / 10 ** p);
  };
  const syncDest = () => {
    const dc = app.currencyOf(destSel.value);
    inField.hidden = dc === srcCur;
    inLabel.textContent = `實際入帳金額（${dc}，已依目前匯率預估）`;
    if (!inField.hidden && !inTouched) inAmount.value = estimate();
  };
  destSel.addEventListener('change', () => { inTouched = false; syncDest(); });
  amount.addEventListener('input', syncDest);
  syncDest();
  const body = h('div', { class: 'rp-form' },
    h('div', { class: 'rc-summary' },
      h('span', { class: 'rc-name', text: title }),
      h('span', { class: 'rc-amt', text: app.money(status.remaining, srcCur) })),
    h('div', { class: 'muted small', text: `${src.tx_date || ''} · ${src.account || ''} · 已收 ${app.money(status.received, srcCur)} / 共 ${app.money(status.total, srcCur)}` }),
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: '收款日期' }), date),
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: '入帳帳戶（可選信用卡）' }), destSel),
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: `本次收回（${srcCur}，預設全額）` }), amount,
      h('div', { class: 'chip-row' },
        h('button', { type: 'button', class: 'chip', text: '全額', on: { click: () => { amount.value = fullText; } } }),
        h('button', { type: 'button', class: 'chip', text: '一半', on: { click: () => { amount.value = amountText(Number(status.remaining) / 2); } } }))),
    inField,
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: '備註（選填）' }), note));
  return app.modal({
    title: '收款', body,
    actions: [
      { label: '取消', value: false },
      {
        label: '確認收款', kind: 'primary', onClick: async () => {
          if (!dests.length) throw new Error('沒有可入帳的帳戶');
          if (!date.value) throw new Error('請選擇收款日期');
          if (src.tx_date && date.value < String(src.tx_date)) throw new Error('收款日期不可早於原交易日期');
          const amt = parseAmountText(app, amount.value, '本次收回金額');
          if (amt > Number(status.remaining) + 1e-9) throw new Error('本次收款不可大於剩餘待收款');
          const opts = { date: date.value, toAccount: destSel.value };
          if (amount.value.trim() !== fullText) opts.amount = amt;
          if (!inField.hidden) opts.inAmount = parseAmountText(app, inAmount.value, '實際入帳金額');
          if (note.value.trim()) opts.note = note.value.trim();
          await ledger.recordReceivablePayment(app.store, src.uid, opts);
          const after = openReceivables(app).find((s) => s.uid === src.uid);
          app.toast(after ? `已收款，剩餘 ${app.money(after.remaining, srcCur)}` : `已收齊「${title}」`);
        },
      },
    ],
  });
}

function pendingRowEl(app, item) {
  const { h } = app;
  if (item.kind === 'recurring') {
    const r = item.data;
    const cur = app.currencyOf(r.account);
    return h('div', { class: 'pending-row', 'data-kind': 'recurring', 'data-seq': String(r.seq) },
      h('span', { class: 'pending-icon', 'aria-hidden': 'true', text: '🔁' }),
      h('span', { class: 'pending-main' },
        h('span', { class: 'pending-title ellipsis', text: r.name || [r.main, r.sub].filter(Boolean).join(' / ') || '定期交易' }),
        h('span', { class: 'pending-sub ellipsis', text: `到期 ${r.next_due || '—'} · ${freqLabel(r.frequency)} · ${r.account || ''}` })),
      h('span', { class: `pending-amt ${r.type === '收入' ? 'income' : 'expense'}`, text: `${r.type === '收入' ? '+' : '-'}${app.money(r.amount, cur)}` }),
      h('button', { type: 'button', class: 'btn btn-sm btn-primary pending-confirm', text: '確認', on: { click: () => confirmRecurringModal(app, r) } }));
  }
  const s = item.data;
  const src = s.source;
  return h('div', { class: 'pending-row', 'data-kind': 'receivable', 'data-uid': String(src.uid) },
    h('span', { class: 'pending-icon', 'aria-hidden': 'true', text: '🧾' }),
    h('span', { class: 'pending-main' },
      h('span', { class: 'pending-title ellipsis', text: `代墊 · ${[src.main, src.sub].filter(Boolean).join(' / ') || '未分類'}` }),
      h('span', { class: 'pending-sub ellipsis', text: `${src.tx_date || ''} · ${src.account || ''}${Number(s.received) > 1e-9 ? ` · 已收 ${app.money(s.received, s.currency)}` : ''}` })),
    h('span', { class: 'pending-amt', text: app.money(s.remaining, s.currency) }),
    h('button', { type: 'button', class: 'btn btn-sm pending-collect', text: '收款', on: { click: () => repaymentModal(app, s) } }));
}

function openAllPendingModal(app, allItems) {
  const { h } = app;
  const body = h('div', { class: 'pending-list pending-modal-list' }, allItems.map((it) => pendingRowEl(app, it)));
  return app.modal({ title: `全部待處理（${allItems.length} 筆）`, body, actions: [{ label: '關閉', kind: 'primary', value: true }] });
}

function pendingCard(app) {
  const { h } = app;
  let due = [];
  try { due = pendingItems(app); } catch (e) { console.error(e); }
  const recv = openReceivables(app);
  const allItems = [
    ...due.map((data) => ({ kind: 'recurring', data })),
    ...recv.map((data) => ({ kind: 'receivable', data })),
  ];
  const card = h('section', { class: `card pending-card home-card${allItems.length ? '' : ' is-empty'}`, id: 'home-pending' },
    h('div', { class: 'card-head' },
      h('h3', { class: 'card-title', text: `待處理${allItems.length ? `（${allItems.length}）` : ''}` }),
      allItems.length ? null : h('span', { class: 'muted small pending-empty ellipsis', text: '目前沒有待處理項目' }),
      h('div', { class: 'pending-head-actions' },
        allItems.length > HOME_PENDING_MAX ? h('button', {
          type: 'button', class: 'card-link pending-more', text: `全部 ${allItems.length} 筆 ›`,
          on: { click: () => openAllPendingModal(app, allItems) },
        }) : null,
        h('button', { type: 'button', class: 'btn btn-sm btn-quiet', id: 'open-recurring', text: '定期管理', on: { click: () => openRecurringManager(app) } }))));
  if (!allItems.length) return card;
  // Show only the top 1 urgent item inline on Home so the single-screen layout
  // never overflows on any iPhone (remaining items open in the 全部 modal).
  const shown = allItems.slice(0, HOME_PENDING_MAX);
  card.appendChild(h('div', { class: 'pending-list' }, shown.map((it) => pendingRowEl(app, it))));
  return card;
}

export function render(app, root) {
  const { h } = app;
  const range = periodRange(ui.mode, ui.offset, app.util.todayIso());
  const basis = ui.mode === '月' || ui.mode === '年' ? '歸屬月份' : '實際收付';
  const dispCur = ui.currency || 'TWD';
  let sum = { income: 0, expense: 0 };
  let err = '';
  try {
    sum = normalizeSummary(reports.periodSummary?.(app.state, range.start, range.end, basis, ui.currency || null));
  } catch (e) { err = String(e?.message || e); console.error(e); }
  const balance = sum.income - sum.expense;

  const wrap = h('div', { class: 'home-screen' });

  // ONE compact row: ‹ period ▾ ›  ·  currency pill. The period label opens a 日/週/月/年 popover.
  const pop = h('div', { class: 'period-pop', role: 'dialog', 'aria-label': '期間單位', hidden: true },
    h('div', { class: 'seg compact period-mode-seg', role: 'tablist' }, PERIODS.map((p) => h('button', {
      type: 'button', class: `seg-btn${p === ui.mode ? ' active' : ''}`, role: 'tab', 'aria-selected': p === ui.mode ? 'true' : 'false', text: p,
      'data-period': p,
      on: { click: () => { ui.mode = p; ui.offset = 0; app.rerender(); } },
    }))),
    ui.offset !== 0 ? h('button', {
      type: 'button', class: 'btn btn-sm btn-quiet period-reset', text: '回到本期',
      on: { click: () => { ui.offset = 0; app.rerender(); } },
    }) : null);
  let closePop = null;
  const setPop = (open) => {
    pop.hidden = !open;
    labelBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (closePop) { document.removeEventListener('pointerdown', closePop, true); closePop = null; }
    if (open) {
      closePop = (e) => { if (!pop.isConnected || (!pop.contains(e.target) && !labelBtn.contains(e.target))) setPop(false); };
      document.addEventListener('pointerdown', closePop, true);
    }
  };
  const labelBtn = h('button', {
    type: 'button', class: 'period-label', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-label': `${range.label}（切換日／週／月／年）`,
    on: { click: () => setPop(pop.hidden) },
  }, h('span', { class: 'period-label-text ellipsis', text: range.label }), h('span', { class: 'period-caret', 'aria-hidden': 'true', text: '▾' }));
  const multiCurrency = !!ui.currency || app.accounts().some((a) => a.currency && !['TWD', 'NTD'].includes(String(a.currency).toUpperCase()));
  let curSel = null;
  if (multiCurrency) {
    curSel = h('select', { class: 'select cur-select', 'aria-label': '報表幣別' },
      reportCurrencyOptions(app).map((o) => h('option', { value: o.value, text: o.value ? o.value : '台幣換算', selected: o.value === ui.currency })));
    curSel.value = ui.currency;
    curSel.addEventListener('change', () => { ui.currency = curSel.value; app.rerender(); });
  }
  wrap.appendChild(h('div', { class: 'home-topbar' },
    h('div', { class: 'home-period' },
      h('button', { type: 'button', class: 'icon-btn period-step', 'aria-label': '上一期', text: '‹', on: { click: () => { ui.offset -= 1; app.rerender(); } } }),
      labelBtn,
      h('button', { type: 'button', class: 'icon-btn period-step', 'aria-label': '下一期', text: '›', on: { click: () => { ui.offset += 1; app.rerender(); } } })),
    curSel,
    pop));

  // Clean single-screen Hero
  const toHistory = (type) => app.navigate('history', { type, start: range.start, end: range.end, month: range.month || '', reportContext: true, basis, currency: ui.currency, resetScroll: true });
  wrap.appendChild(h('section', { class: 'hero home-hero' },
    h('div', { class: 'home-hero-top' },
      h('span', { class: 'hero-label', text: `${ui.mode === '日' ? '本日' : ui.mode === '週' ? '本週' : ui.mode === '月' ? '本月' : '本年'}結餘${ui.currency ? `（${ui.currency}）` : ''}` }),
      h('span', { class: 'hero-sub', text: basis === '歸屬月份' ? '依歸屬月份' : '依實際收付' })),
    h('div', { class: `hero-value ${balance < 0 ? 'expense' : ''}`, text: app.money(balance, dispCur) }),
    err ? h('div', { class: 'sheet-error', text: `計算失敗：${err}` }) : null,
    h('div', { class: 'inline-stats' },
      h('button', { type: 'button', class: 'stat inline-stat', 'data-stat': 'income', on: { click: () => toHistory('收入') } },
        h('span', { class: 'stat-label', text: '收入' }), h('span', { class: 'stat-value income', text: app.money(sum.income, dispCur) })),
      h('button', { type: 'button', class: 'stat inline-stat', 'data-stat': 'expense', on: { click: () => toHistory('支出') } },
        h('span', { class: 'stat-label', text: '支出' }), h('span', { class: 'stat-value expense', text: app.money(sum.expense, dispCur) })))));

  // When brand-new empty ledger, show compact 1-line import shortcut instead of pushing down the screen.
  if (!app.list('transactions').length) {
    wrap.appendChild(h('div', { class: 'card home-card home-empty-bar' },
      h('span', { class: 'small muted ellipsis', text: '尚無記錄，點下方「＋」記帳或匯入搬家檔' }),
      h('button', { type: 'button', class: 'btn btn-sm btn-primary', text: '匯入搬家檔', on: { click: () => app.openSettings('import') } })));
  }

  wrap.appendChild(cashflowCard(app));
  wrap.appendChild(pendingCard(app));
  root.appendChild(wrap);
}
