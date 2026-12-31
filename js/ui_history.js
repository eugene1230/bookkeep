// History: debounced search, filters, pagination, tap-to-edit, swipe-left & ⋯ action sheet.
import * as ledger from './ledger_engine.js';
import { txCard, sortedTransactions } from './ui_home.js';

const PAGE_SIZE = 50; // rows per page; 「載入更多」 reveals the next 50
const SORTS = ['日期排序：由新到舊', '日期排序：由舊到新', '金額排序：由小到大', '金額排序：由大到小'];
const TYPES = ['全部', '支出', '收入', '轉帳', '投資'];
const SWIPE_OPEN = 228; // 3 action buttons x 76px
const SWIPE_THRESHOLD = 10;

const currentMonth = () => new Date().toISOString().slice(0, 7);
const ui = {
  query: '', month: null, monthPinned: false, type: '全部', account: '全部', sort: SORTS[0],
  start: '', end: '', visibleLimit: PAGE_SIZE, filterOpen: false,
  reportContext: false, basis: '歸屬月份', currency: '', mainCategory: '', subCategory: '',
};
let openSwipe = null;

function amountTerms(tx) {
  const terms = [];
  for (const key of ['amount', 'out_amount', 'in_amount', 'fee']) {
    const amt = Math.abs(Number(tx[key]) || 0);
    if (amt <= 0) continue;
    if (Number.isInteger(amt)) terms.push(String(amt));
    else terms.push(amt.toFixed(10).replace(/0+$/, '').replace(/\.$/, ''), amt.toFixed(2));
  }
  return terms;
}
function sortValue(tx) {
  if (tx.type === '支出' || tx.type === '收入') return Number(tx.amount) || 0;
  return Number(tx.out_amount) || 0;
}

/** Local fallback mirroring desktop history search when the engine is unavailable. */
function localSearch(app, f) {
  let rows = sortedTransactions(app);
  const q = f.query.trim().toLowerCase();
  const searchingAllMonths = !!q && !f.monthPinned && !(f.start && f.end);
  if (f.start && f.end) rows = rows.filter((t) => t.tx_date >= f.start && t.tx_date <= f.end);
  else if (f.month && f.month !== '全部' && !searchingAllMonths) rows = rows.filter((t) => String(t.tx_date).startsWith(f.month));
  if (f.type !== '全部') rows = rows.filter((t) => t.type === f.type);
  if (f.account !== '全部') rows = rows.filter((t) => [t.account, t.from_account, t.to_account].includes(f.account));
  if (f.mainCategory) rows = rows.filter((t) => (t.main || '未分類') === f.mainCategory);
  if (f.subCategory) rows = rows.filter((t) => (t.sub || '未分類') === f.subCategory);
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    rows = rows.filter((t) => {
      const hay = [t.tx_date, t.type, t.main, t.sub, t.account, t.from_account, t.to_account, t.note, t.project, t.invoice, t.address, t.report_month, ...amountTerms(t)]
        .join(' ').toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }
  if (f.sort === SORTS[1]) rows.reverse();
  else if (f.sort === SORTS[2]) rows.sort((a, b) => sortValue(a) - sortValue(b));
  else if (f.sort === SORTS[3]) rows.sort((a, b) => sortValue(b) - sortValue(a));
  return { rows, searchingAllMonths };
}

function runSearch(app) {
  const filters = {
    query: ui.query, keyword: ui.query, month: ui.month, monthPinned: ui.monthPinned,
    type: ui.type, account: ui.account, sort: ui.sort, start: ui.start, end: ui.end,
    reportContext: ui.reportContext, reportBasis: ui.basis, currency: ui.currency || null,
    mainCategory: ui.mainCategory, subCategory: ui.subCategory,
  };
  if (typeof ledger.searchHistory === 'function') {
    try {
      const r = ledger.searchHistory(app.state, filters);
      if (Array.isArray(r)) {
        return { rows: r, searchingAllMonths: !!ui.query.trim() && !ui.monthPinned };
      }
      if (r && typeof r === 'object') {
        const rows = r.rows || r.items || r.results || r.transactions || [];
        return { rows, searchingAllMonths: !!(r.searchingAllMonths ?? r.searching_all_months ?? r.allMonths) };
      }
    } catch (e) { console.error('searchHistory', e); }
  }
  return localSearch(app, filters);
}

function applyParams(params) {
  if (!params || params.__consumed) return;
  const keys = ['account', 'type', 'month', 'start', 'end', 'query', 'mainCategory', 'subCategory', 'reportContext'];
  if (!keys.some((k) => params[k])) return;
  ui.query = params.query || '';
  ui.type = params.type || '全部';
  ui.account = params.account || '全部';
  ui.start = params.month ? '' : (params.start || '');
  ui.end = params.month ? '' : (params.end || '');
  ui.month = params.month || '全部';
  ui.monthPinned = !!params.month;
  ui.reportContext = !!params.reportContext;
  ui.basis = params.basis || '歸屬月份';
  ui.currency = params.currency || '';
  ui.mainCategory = params.mainCategory || '';
  ui.subCategory = params.subCategory || '';
  ui.visibleLimit = PAGE_SIZE;
  params.__consumed = true;
}

// ------------------------------------------------------------ actions
async function doDelete(app, tx) {
  try {
    await ledger.deleteTransaction(app.store, tx.uid);
  } catch (e) {
    await app.alert('無法刪除', String(e?.message || e));
    return;
  }
  app.toast('已刪除記錄', {
    actionLabel: '復原', duration: 5000, id: 'undo-delete',
    onAction: async () => { await ledger.addTransaction(app.store, { ...tx }); app.toast('已復原記錄'); },
  });
}
async function doToggleExclude(app, tx) {
  const next = !Number(tx.report_excluded);
  try {
    await ledger.setTransactionReportExcluded(app.store, tx.uid, next);
    app.toast(next ? '已設為整筆不列入報表' : '已恢復計入報表');
  } catch (e) { await app.alert('無法更新', String(e?.message || e)); }
}
function showActions(app, tx) {
  const excluded = !!Number(tx.report_excluded);
  const d = app.txDisplay(tx);
  app.actionSheet({
    title: `${tx.tx_date} · ${d.title} · ${d.amount}`,
    items: [
      { label: '修改交易', onSelect: () => app.openEdit(tx) },
      { label: '複製為新記錄', onSelect: () => app.openEntry(tx) },
      { label: excluded ? '恢復計入報表' : '整筆不列入報表', onSelect: () => doToggleExclude(app, tx) },
      { label: '刪除', danger: true, onSelect: () => doDelete(app, tx) },
    ],
  });
}

// ------------------------------------------------------------ swipe
function closeSwipe() {
  if (openSwipe) {
    openSwipe.style.transform = '';
    openSwipe.dataset.open = '';
    openSwipe.closest('.tx-wrap')?.classList.remove('swiping');
    openSwipe = null;
  }
}
function attachSwipe(card) {
  let sx = 0; let sy = 0; let dx = 0; let mode = ''; let base = 0;
  card.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY; dx = 0; mode = '';
    base = card.dataset.open ? -SWIPE_OPEN : 0;
    if (openSwipe && openSwipe !== card) closeSwipe();
  }, { passive: true });
  card.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    const mx = t.clientX - sx; const my = t.clientY - sy;
    if (!mode) {
      if (Math.abs(mx) > SWIPE_THRESHOLD && Math.abs(mx) > Math.abs(my)) mode = 'h';
      else if (Math.abs(my) > SWIPE_THRESHOLD) mode = 'v';
    }
    if (mode !== 'h') return;
    e.preventDefault();
    dx = mx;
    const x = Math.max(-SWIPE_OPEN - 30, Math.min(0, base + dx));
    card.closest('.tx-wrap')?.classList.toggle('swiping', x < -1);
    card.classList.add('dragging');
    card.style.transform = `translateX(${x}px)`;
  }, { passive: false });
  const end = () => {
    card.classList.remove('dragging');
    if (mode !== 'h') return;
    card.dataset.suppress = '1';
    setTimeout(() => { card.dataset.suppress = ''; }, 350);
    const x = base + dx;
    if (x < -SWIPE_OPEN / 3) {
      card.style.transform = `translateX(${-SWIPE_OPEN}px)`;
      card.dataset.open = '1';
      card.closest('.tx-wrap')?.classList.add('swiping');
      openSwipe = card;
    } else {
      card.style.transform = '';
      card.dataset.open = '';
      card.closest('.tx-wrap')?.classList.remove('swiping');
      if (openSwipe === card) openSwipe = null;
    }
  };
  card.addEventListener('touchend', end);
  card.addEventListener('touchcancel', end);
  // Capture-phase guard: a swipe or a tap on an open card must not open the editor.
  card.addEventListener('click', (e) => {
    if (card.dataset.suppress) { e.stopImmediatePropagation(); e.preventDefault(); return; }
    if (card.dataset.open) { e.stopImmediatePropagation(); e.preventDefault(); closeSwipe(); }
  }, true);
}

function swipeRow(app, tx, hideDate) {
  const { h } = app;
  const excluded = !!Number(tx.report_excluded);
  const more = h('button', {
    type: 'button', class: 'tx-more', 'aria-label': '更多動作', text: '⋯',
    on: { click: (e) => { e.stopPropagation(); closeSwipe(); showActions(app, tx); } },
  });
  const card = txCard(app, tx, { extra: more, hideDate });
  attachSwipe(card);
  const act = (cls, label, fn) => h('button', { type: 'button', class: cls, text: label, on: { click: (e) => { e.stopPropagation(); closeSwipe(); fn(); } } });
  return h('div', { class: 'tx-wrap ios-row' },
    h('div', { class: 'tx-actions' },
      act('act-copy', '複製', () => app.openEntry(tx)),
      act('act-exclude', excluded ? '恢復計入' : '不計報表', () => doToggleExclude(app, tx)),
      act('act-delete', '刪除', () => doDelete(app, tx))),
    card);
}

// ------------------------------------------------------------ render
export function render(app, root, params) {
  const { h } = app;
  if (ui.month === null) ui.month = currentMonth();
  applyParams(params);
  openSwipe = null;

  const listBox = h('div');
  const metaBox = h('div', {
    class: 'result-meta num', role: 'status', style: { 'margin-inline-start': 'auto', 'white-space': 'nowrap' },
  });
  const searchScope = h('span', { class: 'badge', text: '跨月搜尋中', hidden: true });

  // Search
  const input = h('input', {
    class: 'input', type: 'search', placeholder: '搜尋備註、分類、帳戶或金額', value: ui.query,
    enterkeyhint: 'search', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-label': '搜尋明細',
  });
  let timer = null;
  const clearBtn = h('button', { type: 'button', class: 'btn btn-sm', text: '清除', hidden: !ui.query });
  const update = () => { ui.visibleLimit = PAGE_SIZE; renderList(); clearBtn.hidden = !ui.query; };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { ui.query = input.value; update(); }, 250);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); clearTimeout(timer); input.value = ''; ui.query = ''; update(); }
    if (e.key === 'Enter') input.blur();
  });
  clearBtn.addEventListener('click', () => { clearTimeout(timer); input.value = ''; ui.query = ''; update(); });
  root.appendChild(h('div', { class: 'search-bar' },
    h('svg', { class: 'ico search-ico', viewBox: '0 0 24 24', 'aria-hidden': 'true' },
      h('svg:circle', { cx: '11', cy: '11', r: '7' }), h('svg:path', { d: 'm20 20-3.5-3.5' })),
    input, clearBtn));

  // Filters
  const months = [...new Set(app.list('transactions').map((t) => String(t.tx_date || '').slice(0, 7)).filter(Boolean))];
  for (const month of [currentMonth(), ui.month]) {
    if (month !== '全部' && !months.includes(month)) months.push(month);
  }
  months.sort().reverse();
  const mkSelect = (key, label, options, onChange) => {
    const value = ui[key];
    const el = h('select', {
      class: key === 'month' ? 'select chip-select' : 'select',
      'aria-label': label, 'data-filter': key,
    },
      options.map((o) => (typeof o === 'string' ? h('option', { value: o, text: o, selected: o === value }) : h('option', { value: o.value, text: o.label, selected: o.value === value }))));
    el.value = value;
    el.addEventListener('change', () => { ui[key] = el.value; onChange?.(); update(); });
    return el;
  };
  const accountOpts = [{ value: '全部', label: '全部帳戶' }, ...app.accounts().map((a) => ({ value: a.name, label: `${a.name}${Number(a.hidden) ? '（隱藏）' : ''}` }))];
  if (ui.account !== '全部' && !accountOpts.some((o) => o.value === ui.account)) accountOpts.push({ value: ui.account, label: app.securityLabel(ui.account) });
  const monthSelect = mkSelect('month', '月份',
    [{ value: '全部', label: '全部月份' }, ...months],
    () => { ui.monthPinned = true; ui.start = ''; ui.end = ''; });
  const specs = [
    ['type', '類型', TYPES.map((t) => ({ value: t, label: t === '全部' ? '全部類型' : t })), '全部'],
    ['account', '帳戶', accountOpts, '全部'],
    ['sort', '排序', SORTS.map((s) => ({ value: s, label: s.replace('排序：', ' ') })), SORTS[0]],
  ].map(([key, label, options, defaultValue]) => ({ key, defaultValue, select: mkSelect(key, label, options) }));
  const drawer = h('div', { class: 'filter-drawer filter-bar' }, specs.map(({ select }) => select));
  const drawerSlot = h('div', { id: 'history-filter-drawer' });
  const toggle = h('button', {
    type: 'button', class: 'chip', id: 'history-filter-toggle', 'aria-controls': drawerSlot.id,
    on: { click: () => { ui.filterOpen = !ui.filterOpen; syncDrawer(); } },
  });
  const chipBar = h('div', { class: 'chip-bar', id: 'history-chip-bar' }, monthSelect, toggle, metaBox);
  const clearRange = () => { ui.start = ''; ui.end = ''; ui.month = currentMonth(); ui.monthPinned = false; };
  root.append(chipBar, drawerSlot, searchScope, listBox);

  function syncDrawer() {
    if (ui.filterOpen && !drawer.parentNode) drawerSlot.appendChild(drawer);
    else if (!ui.filterOpen) drawer.remove();
    const count = specs.filter(({ key, defaultValue }) => ui[key] !== defaultValue).length;
    toggle.classList.toggle('active', ui.filterOpen || count > 0);
    toggle.setAttribute('aria-expanded', String(ui.filterOpen));
    toggle.textContent = count ? `篩選 (${count})` : '篩選';
  }

  function renderChips() {
    monthSelect.value = ui.month;
    for (const { key, select } of specs) select.value = ui[key];
    syncDrawer();
    chipBar.querySelectorAll('.history-clear-filter').forEach((chip) => chip.remove());
    const addClear = (text, clear) => {
      metaBox.before(h('button', {
        type: 'button', class: 'chip history-clear-filter', text,
        on: { click: () => { clear(); update(); toggle.focus(); } },
      }));
    };
    for (const { key, defaultValue, select } of specs) {
      if (ui[key] !== defaultValue) {
        const label = key === 'account' ? app.securityLabel(ui[key]) : select.selectedOptions[0]?.textContent || ui[key];
        addClear(`${label} ✕`, () => { ui[key] = defaultValue; });
      }
    }
    if (ui.start && ui.end) addClear(`期間 ${ui.start.slice(5)}～${ui.end.slice(5)} ✕`, clearRange);
    if (ui.mainCategory) {
      const catText = ui.subCategory ? `${ui.mainCategory} / ${ui.subCategory}` : ui.mainCategory;
      addClear(`${catText}${ui.currency ? ` · ${ui.currency}` : ''} ✕`, () => {
        ui.mainCategory = ''; ui.subCategory = ''; ui.currency = ''; ui.reportContext = false;
      });
    } else if (ui.reportContext) {
      addClear(`${ui.currency ? `${ui.currency} · ` : ''}${ui.basis} ✕`, () => {
        ui.currency = ''; ui.reportContext = false;
      });
    }
  }

  function renderList() {
    closeSwipe();
    const { rows, searchingAllMonths } = runSearch(app);
    const shown = rows.slice(0, ui.visibleLimit);
    renderChips();
    metaBox.textContent = `共 ${rows.length.toLocaleString('en-US')} 筆`;
    searchScope.hidden = !searchingAllMonths;

    if (!rows.length) {
      const filtered = !!(ui.query || ui.mainCategory || ui.reportContext);
      listBox.replaceChildren(h('div', { class: 'empty' },
        h('div', { text: filtered ? '找不到符合的記錄' : '這段期間沒有記錄' }),
        filtered ? null : h('button', { type: 'button', class: 'btn btn-primary', text: '記一筆', on: { click: () => app.openEntry() } })));
      return;
    }
    const byDate = ui.sort === SORTS[0] || ui.sort === SORTS[1];
    const transactionList = (items) => h('div', { class: 'ios-group tx-list' }, items.map((tx) => swipeRow(app, tx, byDate)));
    const nodes = [];
    if (byDate) {
      const days = new Map();
      for (const tx of shown) {
        if (!days.has(tx.tx_date)) days.set(tx.tx_date, { items: [], count: 0, net: 0, hasCashFlow: false });
        days.get(tx.tx_date).items.push(tx);
      }
      for (const tx of rows) {
        const day = days.get(tx.tx_date);
        if (!day) continue;
        day.count += 1;
        if (tx.type !== '收入' && tx.type !== '支出') continue;
        const amount = (Number(tx.amount) || 0) * app.rateOf(tx.account);
        day.net += tx.type === '收入' ? amount : -amount;
        day.hasCashFlow = true;
      }
      for (const [date, day] of days) {
        const wd = '日一二三四五六'[new Date(`${date}T00:00:00`).getDay()] || '';
        nodes.push(h('section', { class: 'history-day' },
          h('div', { class: 'tx-day' },
            h('span', { text: `${date.slice(5).replace('-', '/')}（${wd}）` }),
            h('span', { class: 'num history-day-net',
              text: day.hasCashFlow ? app.money(day.net, 'TWD', { sign: true }) : `${day.count} 筆`,
            })),
          transactionList(day.items)));
      }
    } else {
      nodes.push(transactionList(shown));
    }
    if (rows.length > shown.length) {
      const remaining = rows.length - shown.length;
      nodes.push(h('button', {
        type: 'button', class: 'btn btn-block history-load-more',
        text: `載入更多（還有 ${remaining.toLocaleString('en-US')} 筆）`,
        on: {
          click: () => {
            const y = window.scrollY;
            ui.visibleLimit += PAGE_SIZE;
            renderList();
            window.scrollTo(0, y); // keep the reading position; new rows appear below
          },
        },
      }));
    }
    listBox.replaceChildren(...nodes);
  }
  renderList();
}
