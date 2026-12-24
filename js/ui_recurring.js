// 定期交易管理 full-screen sheet + shared "確認入帳" modal (used by Home 待處理 and the sheet).
import * as rec from './recurring_engine.js';
import * as ledger from './ledger_engine.js';

export const FREQUENCIES = ['每週', '每2週', '每月', '每年'];
const TYPES = ['支出', '收入'];
const RECEIVABLE = '待收款';

export function freqLabel(f) { return f === '每2週' ? '每2週（15日與月底）' : String(f || '每月'); }

/** Lenient amount parser shared by Phase 3 forms (decimal keypads may type "," as the point). */
export function parseAmountText(app, raw, label, { required = true, allowZero = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) {
    if (required) throw new Error(`請輸入${label}`);
    return null;
  }
  let n = NaN;
  try { n = typeof app.domain.parseNumber === 'function' ? app.domain.parseNumber(text) : NaN; } catch { n = NaN; }
  if (!Number.isFinite(n)) {
    const t = /^\d+,\d{1,2}$/.test(text) ? text.replace(',', '.') : text.replace(/[,，\s]/g, '');
    n = Number(t);
  }
  if (!Number.isFinite(n)) throw new Error(`${label}格式不正確`);
  if (n < 0 || (!allowZero && n === 0)) throw new Error(`${label}必須大於 0`);
  return n;
}

export function recurringRows(app) {
  const rows = app.list('recurring_transactions');
  return (rows.length ? rows : app.list('recurring')).slice()
    .sort((a, b) => String(a.next_due || '9999').localeCompare(String(b.next_due || '9999')) || Number(a.seq) - Number(b.seq));
}

/** Active rules whose next_due <= today (engine first; plain filter as a fallback). */
export function pendingItems(app) {
  const today = app.util.todayIso();
  try {
    const r = rec.pendingRecurring?.(app.state, today);
    if (Array.isArray(r)) return r;
  } catch (e) { console.error('pendingRecurring', e); }
  return recurringRows(app).filter((r) => Number(r.active ?? 1) && r.next_due && String(r.next_due) <= today);
}

export function paymentAccounts(app) {
  return app.accounts().filter((a) => !Number(a.hidden) && a.name !== RECEIVABLE && !String(a.name).startsWith('SEC:'));
}

function field(h, label, control, extra) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), control, extra || null);
}
function dateQuick(h, input, items) {
  return h('div', { class: 'chip-row' }, items.map(([label, value]) => h('button', {
    type: 'button', class: 'chip', text: label, on: { click: () => { input.value = value; } },
  })));
}

// ------------------------------------------------------------ confirm (確認入帳)
export function confirmRecurringModal(app, rule, { onDone } = {}) {
  const { h } = app;
  const today = app.util.todayIso();
  const due = String(rule.next_due || today);
  const cur = app.currencyOf(rule.account);
  const date = h('input', { class: 'input', type: 'date', value: due, 'data-rc': 'date' });
  const amount = h('input', { class: 'input', type: 'text', inputmode: 'decimal', value: String(rule.amount ?? ''), autocomplete: 'off', 'data-rc': 'amount' });
  const acctSel = h('select', { class: 'select', 'data-rc': 'account' },
    paymentAccounts(app).map((a) => h('option', { value: a.name, text: `${app.accountIcon(a)} ${a.name}` })));
  if (![...acctSel.options].some((o) => o.value === rule.account)) acctSel.prepend(h('option', { value: rule.account, text: rule.account }));
  acctSel.value = rule.account;
  const note = h('input', { class: 'input', type: 'text', value: String(rule.note || ''), autocomplete: 'off', 'data-rc': 'note' });
  const typeCls = rule.type === '收入' ? 'income' : 'expense';
  const body = h('div', { class: 'rc-confirm' },
    h('div', { class: 'rc-summary' },
      h('span', { class: 'rc-name', text: rule.name || [rule.main, rule.sub].filter(Boolean).join(' / ') || '定期交易' }),
      h('span', { class: `rc-amt ${typeCls}`, text: `${rule.type === '收入' ? '+' : '-'}${app.money(rule.amount, cur)}` })),
    h('div', { class: 'muted small', text: `${freqLabel(rule.frequency)} · 到期 ${due}${rule.main ? ` · ${[rule.main, rule.sub].filter(Boolean).join(' / ')}` : ''}` }),
    field(h, '實際付款日', date, dateQuick(h, date, [['到期日', due], ['今天', today]])),
    h('div', { class: 'field-row' },
      field(h, `金額（${cur}）`, amount),
      field(h, '帳戶', acctSel)),
    field(h, '備註', note),
    rule.type === '支出' ? h('p', { class: 'muted small', style: { margin: '2px 2px 0' }, text: '改用其他付款日時，支出仍歸屬原到期月份。' }) : null);
  return app.modal({
    title: '確認入帳', body,
    actions: [
      { label: '取消', value: false },
      {
        label: '確認入帳', kind: 'primary', onClick: async () => {
          if (!date.value) throw new Error('請選擇付款日期');
          const amt = parseAmountText(app, amount.value, '金額');
          const opts = { expectedNextDue: due };
          if (date.value !== due) opts.paymentDate = date.value; // keeps 支出 report_month on the due month
          if (amt !== Number(rule.amount)) opts.amount = amt;
          if (acctSel.value !== rule.account) opts.account = acctSel.value;
          if (note.value !== String(rule.note || '')) opts.note = note.value;
          await rec.confirmRecurringPayment(app.store, rule.seq, opts);
          const fresh = recurringRows(app).find((r) => Number(r.seq) === Number(rule.seq));
          app.toast(`已入帳「${rule.name || rule.main || '定期交易'}」${fresh?.next_due ? `，下次 ${fresh.next_due}` : ''}`);
          onDone?.();
        },
      },
    ],
  });
}

// ------------------------------------------------------------ add / edit rule
const FORM_FIELDS = ['name', 'type', 'main', 'sub', 'account', 'amount', 'fee', 'frequency', 'next_due', 'note'];

function ruleFormModal(app, rule, { onDone } = {}) {
  const { h } = app;
  const editing = !!rule;
  const st = {
    type: rule?.type === '收入' ? '收入' : '支出',
    main: rule?.main || '', sub: rule?.sub || '',
  };
  const name = h('input', { class: 'input', type: 'text', value: rule?.name || '', placeholder: '例如 房租、薪水', autocomplete: 'off', 'data-rf': 'name' });
  const accounts = paymentAccounts(app);
  const acctSel = h('select', { class: 'select', 'data-rf': 'account' }, accounts.map((a) => h('option', { value: a.name, text: `${app.accountIcon(a)} ${a.name}` })));
  if (rule?.account && !accounts.some((a) => a.name === rule.account)) acctSel.prepend(h('option', { value: rule.account, text: rule.account }));
  if (rule?.account) acctSel.value = rule.account;
  const mainSel = h('select', { class: 'select', 'data-rf': 'main' });
  const subSel = h('select', { class: 'select', 'data-rf': 'sub' });
  const amount = h('input', { class: 'input', type: 'text', inputmode: 'decimal', value: rule ? String(rule.amount ?? '') : '', placeholder: '0', autocomplete: 'off', 'data-rf': 'amount' });
  const fee = h('input', { class: 'input', type: 'text', inputmode: 'decimal', value: rule && Number(rule.fee) ? String(rule.fee) : '', placeholder: '0', autocomplete: 'off', 'data-rf': 'fee' });
  const freq = h('select', { class: 'select', 'data-rf': 'frequency' }, FREQUENCIES.map((f) => h('option', { value: f, text: freqLabel(f) })));
  freq.value = FREQUENCIES.includes(rule?.frequency) ? rule.frequency : '每月';
  const next = h('input', { class: 'input', type: 'date', value: rule?.next_due || app.util.todayIso(), 'data-rf': 'next_due' });
  const note = h('input', { class: 'input', type: 'text', value: rule?.note || '', autocomplete: 'off', 'data-rf': 'note' });
  const freqHint = h('p', { class: 'muted small', style: { margin: '-4px 2px 8px' } });
  const syncHint = () => {
    freqHint.textContent = freq.value === '每2週' ? '固定於每月 15 日與月底各一次（日期會自動對齊）。'
      : freq.value === '每月' ? '依此日期的「日」每月推進；月底不足時自動截斷。' : '';
    freqHint.hidden = !freqHint.textContent;
  };
  freq.addEventListener('change', syncHint);
  syncHint();

  const catsFor = (type) => { try { return (ledger.categoriesFor?.(app.state, type) || []).map((c) => (typeof c === 'string' ? c : c.main ?? c.name)); } catch { return []; } };
  const subsFor = (type, main) => { try { return (ledger.subcategoriesFor?.(app.state, type, main) || []).map((c) => (typeof c === 'string' ? c : c.sub ?? c.name)); } catch { return []; } };
  const fillSubs = () => {
    const subs = subsFor(st.type, mainSel.value);
    if (st.sub && !subs.includes(st.sub)) subs.unshift(st.sub);
    subSel.replaceChildren(h('option', { value: '', text: '（無子分類）' }), ...subs.map((s) => h('option', { value: s, text: s })));
    subSel.value = subs.includes(st.sub) ? st.sub : '';
  };
  const fillMains = () => {
    const mains = catsFor(st.type);
    if (st.main && !mains.includes(st.main)) mains.unshift(st.main);
    mainSel.replaceChildren(h('option', { value: '', text: '（未分類）' }), ...mains.map((m) => h('option', { value: m, text: m })));
    mainSel.value = mains.includes(st.main) ? st.main : (mains[0] || '');
    fillSubs();
  };
  mainSel.addEventListener('change', () => { st.main = mainSel.value; st.sub = ''; fillSubs(); });
  subSel.addEventListener('change', () => { st.sub = subSel.value; });
  const typeSeg = h('div', { class: 'seg compact', style: { margin: '0 0 10px' } });
  const drawSeg = () => typeSeg.replaceChildren(...TYPES.map((t) => h('button', {
    type: 'button', class: `seg-btn${t === st.type ? ' active' : ''}`, text: t, 'data-rf-type': t,
    on: { click: () => { if (st.type === t) return; st.type = t; st.main = ''; st.sub = ''; drawSeg(); fillMains(); } },
  })));
  drawSeg();
  fillMains();

  const body = h('div', { class: 'rf-form' },
    typeSeg,
    field(h, '名稱', name),
    h('div', { class: 'field-row' }, field(h, '主分類', mainSel), field(h, '子分類', subSel)),
    field(h, '帳戶', acctSel),
    h('div', { class: 'field-row' }, field(h, '金額', amount), field(h, '手續費', fee)),
    h('div', { class: 'field-row' }, field(h, '頻率', freq), field(h, '下次日期', next)),
    freqHint,
    field(h, '備註', note));

  const actions = [{ label: '取消', value: false }];
  if (editing) {
    actions.unshift({
      label: '刪除', kind: 'danger', onClick: async () => {
        const ok = await app.confirm({ title: '刪除定期交易？', message: `「${rule.name || rule.main || '定期交易'}」將被刪除；已入帳的歷史交易不受影響。`, okText: '刪除', danger: true });
        if (!ok) return false;
        await rec.deleteRecurring(app.store, rule.seq);
        app.toast('已刪除定期交易');
        onDone?.();
        return true;
      },
    });
  }
  actions.push({
    label: editing ? '儲存' : '新增', kind: 'primary', onClick: async () => {
      if (!acctSel.value) throw new Error('請先建立帳戶');
      if (!next.value) throw new Error('請選擇下次日期');
      const data = {
        name: name.value.trim(), type: st.type, main: mainSel.value, sub: subSel.value, account: acctSel.value,
        amount: parseAmountText(app, amount.value, '金額'),
        fee: parseAmountText(app, fee.value, '手續費', { required: false, allowZero: true }) ?? 0,
        frequency: freq.value, next_due: next.value, note: note.value.trim(),
      };
      if (!data.name) data.name = [data.main, data.sub].filter(Boolean).join(' / ') || st.type;
      if (editing) {
        const patch = {};
        for (const k of FORM_FIELDS) {
          const before = rule[k] ?? (k === 'fee' || k === 'amount' ? 0 : '');
          if (typeof data[k] === 'number' ? Number(before) !== data[k] : String(before) !== String(data[k])) patch[k] = data[k];
        }
        if (Object.keys(patch).length) await rec.updateRecurring(app.store, rule.seq, patch);
        app.toast(Object.keys(patch).length ? '已更新定期交易' : '沒有變更');
      } else {
        await rec.addRecurring(app.store, data);
        app.toast(`已新增定期交易「${data.name}」`);
      }
      onDone?.();
    },
  });
  return app.modal({ title: editing ? '編輯定期交易' : '新增定期交易', body, actions });
}

// ------------------------------------------------------------ manager sheet
let sheetEl = null;
let wasLocked = false;

function sheetRoot() {
  if (!sheetEl || !sheetEl.isConnected) {
    sheetEl = document.getElementById('recurring-sheet');
    if (!sheetEl) {
      sheetEl = document.createElement('section');
      sheetEl.className = 'sheet';
      sheetEl.id = 'recurring-sheet';
      sheetEl.setAttribute('role', 'dialog');
      sheetEl.setAttribute('aria-modal', 'true');
      sheetEl.setAttribute('aria-label', '定期交易管理');
      sheetEl.hidden = true;
      document.body.appendChild(sheetEl);
    }
  }
  return sheetEl;
}

export function isRecurringManagerOpen() { return !!(sheetEl && !sheetEl.hidden); }

export function openRecurringManager(app) {
  const root = sheetRoot();
  wasLocked = document.body.classList.contains('no-scroll');
  root.hidden = false;
  app.lockScroll(true);
  let unsub = null;
  const close = () => {
    root.hidden = true;
    root.replaceChildren();
    unsub?.();
    if (!wasLocked) app.lockScroll(false);
    app.rerender();
  };
  const draw = () => { if (!root.hidden) renderSheet(app, root, close, draw); };
  try { unsub = app.store.subscribe?.(() => setTimeout(draw, 0)) || null; } catch { unsub = null; }
  if (typeof unsub !== 'function') unsub = null;
  draw();
  return close;
}

function ruleRow(app, r, { due, redraw }) {
  const { h } = app;
  const cur = app.currencyOf(r.account);
  const active = !!Number(r.active ?? 1);
  const toggle = h('input', {
    type: 'checkbox', class: 'rec-toggle', role: 'switch', 'aria-label': `${active ? '暫停' : '啟用'}「${r.name || '定期交易'}」`,
  });
  toggle.checked = active;
  const toggleWrap = h('label', { class: 'switch', on: { click: (e) => e.stopPropagation() } }, toggle, h('span'));
  toggle.addEventListener('change', async () => {
    try {
      await rec.toggleRecurringActive(app.store, r.seq, toggle.checked);
      app.toast(toggle.checked ? `已啟用「${r.name || '定期交易'}」` : `已暫停「${r.name || '定期交易'}」`);
    } catch (e) { toggle.checked = !toggle.checked; app.alert('更新失敗', String(e?.message || e)); }
    redraw();
  });
  const edit = () => ruleFormModal(app, r, { onDone: redraw });
  return h('div', {
    class: `rec-row${active ? '' : ' paused'}${due ? ' due' : ''}`, 'data-seq': String(r.seq), role: 'button', tabindex: '0',
    on: { click: edit, keydown: (e) => { if (e.key === 'Enter') edit(); } },
  },
  h('div', { class: 'rec-main' },
    h('div', { class: 'rec-line1' },
      h('span', { class: 'rec-name ellipsis', text: r.name || [r.main, r.sub].filter(Boolean).join(' / ') || '定期交易' }),
      h('span', { class: `rec-amt ${r.type === '收入' ? 'income' : 'expense'}`, text: `${r.type === '收入' ? '+' : '-'}${app.money(r.amount, cur)}` })),
    h('div', { class: 'rec-line2' },
      h('span', { class: 'ellipsis', text: `${freqLabel(r.frequency)} · ${r.account || '—'}` }),
      h('span', { class: `rec-due${due ? ' accent' : ''}`, text: active ? `下次 ${r.next_due || '—'}` : '已暫停' }))),
  h('div', { class: 'rec-side' },
    due && active ? h('button', {
      type: 'button', class: 'btn btn-sm btn-primary rec-confirm', text: '確認入帳',
      on: { click: (e) => { e.stopPropagation(); confirmRecurringModal(app, r, { onDone: redraw }); } },
    }) : null,
    toggleWrap));
}

function renderSheet(app, root, close, redraw) {
  const { h } = app;
  const prev = root.querySelector('.sheet-body')?.scrollTop || 0;
  const rows = recurringRows(app);
  const dueSeqs = new Set(pendingItems(app).map((r) => Number(r.seq)));
  const activeRows = rows.filter((r) => Number(r.active ?? 1));
  const paused = rows.filter((r) => !Number(r.active ?? 1));
  const header = h('header', { class: 'sheet-header' },
    h('button', { type: 'button', class: 'sheet-btn', text: '完成', on: { click: close } }),
    h('h2', { class: 'sheet-title', text: '定期交易管理' }),
    h('button', { type: 'button', class: 'sheet-btn right strong', id: 'rec-add', text: '＋ 新增', on: { click: () => ruleFormModal(app, null, { onDone: redraw }) } }));
  const body = h('div', { class: 'sheet-body' });
  if (!rows.length) {
    body.appendChild(h('div', { class: 'card empty' },
      h('div', { text: '還沒有定期交易' }),
      h('div', { class: 'small', text: '房租、薪水、訂閱等固定收支，到期時可在首頁一鍵確認入帳。' }),
      h('div', { class: 'btn-row', style: { 'justify-content': 'center', 'margin-top': '12px' } },
        h('button', { type: 'button', class: 'btn btn-primary', text: '新增定期交易', on: { click: () => ruleFormModal(app, null, { onDone: redraw }) } }))));
  } else {
    const due = activeRows.filter((r) => dueSeqs.has(Number(r.seq)));
    const upcoming = activeRows.filter((r) => !dueSeqs.has(Number(r.seq)));
    const section = (id, title, list, isDue) => (list.length ? h('section', { class: 'settings-group rec-group', id: `rec-${id}` },
      h('h3', { text: `${title}（${list.length}）` }),
      h('div', { class: 'rec-list' }, list.map((r) => ruleRow(app, r, { due: isDue, redraw })))) : null);
    for (const el of [section('due', '到期待確認', due, true), section('active', '啟用中', upcoming, false), section('paused', '已暫停', paused, false)]) {
      if (el) body.appendChild(el);
    }
    body.appendChild(h('p', { class: 'muted small', style: { 'text-align': 'center', margin: '4px 0 0' }, text: '點選規則可編輯或刪除；右側開關可暫停／啟用。' }));
  }
  root.replaceChildren(header, body);
  body.scrollTop = prev;
}
