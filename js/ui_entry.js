// Full-screen Entry / Edit sheet: 4 modes, top-right 儲存, draft auto-save, dirty-check on cancel.
import * as ledger from './ledger_engine.js';
import * as invest from './investment_engine.js';

const MODES = ['支出', '收入', '轉帳', '投資'];
const LAST_USED_KEY = 'entry_last_used';
const DEFAULT_PROJECT = '無特別專案';
const RECEIVABLE = '待收款';
const isReceivableTransfer = (fa, ta) => fa === RECEIVABLE || ta === RECEIVABLE;

function precisionOf(cur) {
  const c = String(cur || 'TWD').toUpperCase();
  if (c === 'TWD' || c === 'NTD' || c === '') return 0;
  if (c === 'USD') return 2;
  return null;
}
function rawNumText(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return '';
  return String(n);
}

// ------------------------------------------------------------ amount arithmetic (no eval / Function)
const OP_CHARS = { '×': '*', '÷': '/', '＋': '+', '－': '-', '−': '-', '＊': '*', '／': '/', '（': '(', '）': ')' };
const EXPR_CHAR_RE = /[+\-*/×÷＋－−＊／()（）]/;
const PLAIN_NUMBER_RE = /^\s*-?[\d,]*\.?\d*\s*$/;

/** True when the text is an arithmetic expression rather than a plain (optionally negative) number. */
export function isAmountExpr(text) {
  const t = String(text ?? '');
  return EXPR_CHAR_RE.test(t) && !PLAIN_NUMBER_RE.test(t);
}

/** Strip IEEE-754 noise (0.1+0.2) while keeping up to 10 decimals. */
function cleanFloat(v) {
  if (!Number.isFinite(v)) return v;
  const r = Math.round(v * 1e10) / 1e10;
  return Number.isFinite(r) ? Number(r.toPrecision(15)) : v;
}

/**
 * Safe recursive-descent evaluator for + - * / with parentheses and standard precedence.
 * Returns { ok: true, value } or { ok: false, error } (Chinese message). Never uses eval.
 */
export function evaluateAmountExpr(text, { allowZero = false } = {}) {
  const src = String(text ?? '').replace(/[×÷＋－−＊／（）]/g, (c) => OP_CHARS[c]).replace(/\s+/g, '');
  if (!src) return { ok: false, error: '請輸入金額' };
  const tokens = [];
  const re = /(\d[\d,]*(?:\.\d*)?|\.\d+)|([+\-*/()])/y;
  let pos = 0;
  while (pos < src.length) {
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) return { ok: false, error: '算式格式不正確' };
    if (m[1] !== undefined) {
      // "12,5" from a comma-decimal keypad is a decimal; other commas are thousands separators.
      const raw = /^\d+,\d{1,2}$/.test(m[1]) ? m[1].replace(',', '.') : m[1].replace(/,/g, '');
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false, error: '算式格式不正確' };
      tokens.push({ t: 'n', v: n });
    } else tokens.push({ t: m[2] });
    pos = re.lastIndex;
  }
  let i = 0;
  const fail = (msg) => { const e = new Error(msg); e.calc = true; throw e; };
  const peek = () => tokens[i]?.t;
  function factor(depth) {
    if (depth > 64) fail('算式過於複雜');
    const tok = tokens[i];
    if (!tok) fail('算式未完成');
    if (tok.t === '+' || tok.t === '-') { i += 1; const v = factor(depth + 1); return tok.t === '-' ? -v : v; }
    if (tok.t === 'n') { i += 1; return tok.v; }
    if (tok.t === '(') {
      i += 1;
      const v = expr(depth + 1);
      if (peek() !== ')') fail('括號不成對');
      i += 1;
      return v;
    }
    return fail('算式格式不正確');
  }
  function term(depth) {
    let v = factor(depth);
    while (peek() === '*' || peek() === '/') {
      const op = tokens[i].t;
      i += 1;
      const r = factor(depth);
      if (op === '/' && r === 0) fail('除數不可為 0');
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function expr(depth) {
    let v = term(depth);
    while (peek() === '+' || peek() === '-') {
      const op = tokens[i].t;
      i += 1;
      const r = term(depth);
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  let value;
  try {
    value = expr(0);
    if (i < tokens.length) fail(peek() === ')' ? '括號不成對' : '算式格式不正確');
  } catch (e) {
    if (e && e.calc) return { ok: false, error: e.message };
    throw e;
  }
  if (!Number.isFinite(value)) return { ok: false, error: '算式結果無效' };
  value = cleanFloat(value);
  if (value < 0 || (!allowZero && value === 0)) return { ok: false, error: '算式結果必須大於 0' };
  return { ok: true, value };
}

export function createEntrySheet(app, root, { onClose } = {}) {
  const { h, util } = app;
  let form = null;
  let editing = null; // original tx when editing
  let initial = '';
  let draftTimer = null;
  let saving = false;
  // On-demand calculator keypad: 'amount' while the hero amount is active, otherwise null (hidden).
  let keypadTarget = null;
  let calc = null; // live refs of the current amount hero (rebuilt by render)
  let keypadEl = null;
  let advOpen = false;
  const touchUI = () => {
    try { return !!(window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0); } catch { return false; }
  };

  // ------------------------------------------------------------ data helpers
  const names = (arr) => (arr || []).map((x) => (typeof x === 'string' ? x : x?.name ?? x?.main ?? x?.sub ?? '')).filter(Boolean);

  function accountChoices(includeName) {
    let list = [];
    try { list = ledger.visibleAccounts?.(app.state) || []; } catch (e) { console.error(e); }
    if (!list.length) list = app.accounts().filter((a) => !Number(a.hidden));
    let out = list.map((a) => (typeof a === 'string' ? app.account(a) || { name: a } : a))
      .filter((a) => a && a.name && a.name !== RECEIVABLE);
    for (const extra of [].concat(includeName || [])) {
      if (extra && !String(extra).startsWith('SEC:') && !out.some((a) => a.name === extra)) {
        out = out.concat(app.account(extra) || { name: extra });
      }
    }
    return out;
  }
  function mains(type) {
    try {
      const r = names(ledger.categoriesFor?.(app.state, type));
      if (r.length) return r;
    } catch (e) { console.error(e); }
    const fromState = [...new Set(app.list('categories').filter((c) => c.tx_type === type).sort((a, b) => (a.main_order ?? 0) - (b.main_order ?? 0)).map((c) => c.main))];
    if (fromState.length) return fromState;
    const tree = app.domain.DEFAULT_CATEGORY_TREE?.[type] || [];
    return tree.map((x) => (Array.isArray(x) ? x[0] : x?.main || x)).filter(Boolean);
  }
  function subs(type, main) {
    if (!main) return [];
    try {
      const r = names(ledger.subcategoriesFor?.(app.state, type, main));
      if (r.length) return r;
    } catch (e) { console.error(e); }
    const fromState = app.list('categories').filter((c) => c.tx_type === type && c.main === main && c.sub)
      .sort((a, b) => (a.sub_order ?? 0) - (b.sub_order ?? 0)).map((c) => c.sub);
    if (fromState.length) return [...new Set(fromState)];
    const tree = app.domain.DEFAULT_CATEGORY_TREE?.[type] || [];
    const hit = tree.find((x) => (Array.isArray(x) ? x[0] : x?.main) === main);
    return hit ? (Array.isArray(hit) ? hit[1] : hit.subs || hit.children || []) : [];
  }
  function tickers() {
    return app.list('securities').slice().sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)).map((s) => s.ticker).filter(Boolean);
  }
  const secRef = (t) => {
    try { if (typeof invest.securityRef === 'function') return invest.securityRef(t); } catch { /* ignore */ }
    return `SEC:${String(t).trim().toUpperCase()}`;
  };
  const isSec = (ref) => {
    try { if (typeof invest.isSecurityRef === 'function') return !!invest.isSecurityRef(ref); } catch { /* ignore */ }
    return String(ref || '').startsWith('SEC:');
  };
  const tickerOf = (ref) => {
    try { if (typeof invest.securityTicker === 'function') return invest.securityTicker(ref); } catch { /* ignore */ }
    return String(ref || '').replace(/^SEC:/, '');
  };

  function loadLastUsed() {
    try {
      const v = JSON.parse(app.getPref(LAST_USED_KEY, '') || '{}');
      return v && typeof v === 'object' ? v : {};
    } catch { return {}; }
  }
  /** Next value of the last-used memory, or null when it would not change (skips a DB commit). */
  function nextLastUsed() {
    const mem = loadLastUsed();
    const pickDef = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
    if (form.mode === '支出' || form.mode === '收入') mem[form.mode] = pickDef({ account: form.account, main: form.main, sub: form.sub });
    else if (form.mode === '轉帳') mem['轉帳'] = pickDef({ from: form.from_account, to: form.to_account });
    else mem['投資'] = pickDef({ cash: form.cash_account, ticker: form.ticker });
    const text = JSON.stringify(mem);
    return text === String(app.getPref(LAST_USED_KEY, '') || '') ? null : text;
  }

  function applyLastUsed(mode) {
    const mem = loadLastUsed()[mode] || {};
    const accts = accountChoices().map((a) => a.name);
    const valid = (n) => (n && accts.includes(n) ? n : '');
    if (mode === '支出' || mode === '收入') {
      form.account = valid(mem.account) || form.account || accts[0] || '';
      const ms = mains(mode);
      form.main = ms.includes(mem.main) ? mem.main : (ms[0] || '');
      const ss = subs(mode, form.main);
      form.sub = ss.includes(mem.sub) ? mem.sub : '';
    } else if (mode === '轉帳') {
      form.from_account = valid(mem.from) || form.from_account || accts[0] || '';
      form.to_account = valid(mem.to) || accts.find((n) => n !== form.from_account) || '';
    } else {
      form.cash_account = valid(mem.cash) || form.cash_account || accts[0] || '';
      form.ticker = mem.ticker || form.ticker || tickers()[0] || '';
    }
  }

  function blankForm(mode = '支出') {
    return {
      mode, tx_date: util.todayIso(), amount: '', in_amount: '', fee: '', report_month: '', note: '',
      account: '', main: '', sub: '', from_account: '', to_account: '',
      inv_dir: '買入', cash_account: '', ticker: '', shares: '',
      split: false, own_amount: '', report_excluded: false, project: DEFAULT_PROJECT,
    };
  }

  function formFromTx(tx, { copy = false } = {}) {
    const f = blankForm(MODES.includes(tx.type) ? tx.type : '支出');
    f.tx_date = copy ? util.todayIso() : (tx.tx_date || tx.date || util.todayIso());
    f.note = tx.note || '';
    f.fee = rawNumText(tx.fee);
    f.project = tx.project || DEFAULT_PROJECT;
    f.report_month = copy ? '' : (tx.report_month || '');
    f.report_excluded = !!Number(tx.report_excluded);
    if (f.mode === '支出' || f.mode === '收入') {
      f.account = tx.account || '';
      f.main = tx.main || '';
      f.sub = tx.sub || '';
      f.amount = rawNumText(tx.amount);
      const recv = Number(tx.receivable_amount) || 0;
      if (f.mode === '支出' && recv > 0 && !f.report_excluded) {
        f.split = true;
        f.own_amount = tx.report_amount === null || tx.report_amount === undefined ? '' : String(Number(tx.report_amount));
      }
    } else if (f.mode === '轉帳') {
      f.from_account = tx.from_account || '';
      f.to_account = tx.to_account || '';
      f.amount = rawNumText(tx.out_amount);
      f.in_amount = rawNumText(tx.in_amount);
    } else {
      const selling = isSec(tx.from_account);
      f.inv_dir = selling ? '賣出' : '買入';
      f.cash_account = selling ? tx.to_account : tx.from_account;
      f.ticker = tickerOf(selling ? tx.from_account : tx.to_account);
      f.amount = rawNumText(selling ? tx.in_amount : tx.out_amount);
      f.shares = rawNumText(selling ? tx.out_amount : tx.in_amount);
    }
    return f;
  }

  // ------------------------------------------------------------ number parsing
  /** Round an arithmetic result to the account currency (TWD integer, USD 2dp, others untouched). */
  function exprResult(text, cur, { allowZero = false } = {}) {
    const r = evaluateAmountExpr(text, { allowZero });
    if (!r.ok) return r;
    const value = cur ? cleanFloat(roundTo(r.value, cur)) : r.value;
    if (value < 0 || (!allowZero && value === 0)) return { ok: false, error: '算式結果必須大於 0' };
    return { ok: true, value };
  }
  function parseAmount(raw, label, { required = true, allowZero = false, cur } = {}) {
    const text = String(raw ?? '').trim();
    if (!text) {
      if (required) throw new Error(`請輸入${label}`);
      return 0;
    }
    if (isAmountExpr(text)) {
      const r = exprResult(text, cur, { allowZero: allowZero || !required });
      if (!r.ok) throw new Error(`${label}：${r.error}`);
      return r.value;
    }
    let n;
    try {
      n = typeof app.domain.parseNumber === 'function' ? app.domain.parseNumber(text) : NaN;
    } catch { n = NaN; }
    if (!Number.isFinite(n)) {
      // Decimal keypads in some locales type "," as the decimal point.
      const t = /^\d+,\d{1,2}$/.test(text) ? text.replace(',', '.') : text.replace(/,/g, '');
      n = Number(t);
    }
    if (!Number.isFinite(n)) throw new Error(`${label}格式不正確`);
    if (n < 0 || (!allowZero && required && n === 0)) throw new Error(`${label}必須大於 0`);
    return n;
  }
  function checkPrecision(value, cur, label, originalValue) {
    if (originalValue !== undefined && value === Number(originalValue)) return; // untouched legacy precision
    const p = precisionOf(cur);
    if (p === null) return;
    const scaled = value * 10 ** p;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-7) {
      throw new Error(p === 0 ? `台幣帳戶的${label}只能輸入整數` : `美金帳戶的${label}最多只能到小數點後 2 位`);
    }
  }
  function roundTo(value, cur) {
    const p = precisionOf(cur);
    if (p === null) return value;
    const f = 10 ** p;
    return Math.sign(value) * Math.round(Math.abs(value) * f + 1e-9) / f;
  }

  // ------------------------------------------------------------ build draft
  function buildDraft(f = form) {
    const date = String(f.tx_date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('請選擇交易日期');
    const orig = editing || {};
    const fee = parseAmount(f.fee, '手續費', { required: false, allowZero: true });
    const base = { tx_date: date, note: String(f.note || '').trim(), project: f.project || DEFAULT_PROJECT, fee };

    if (f.mode === '支出' || f.mode === '收入') {
      if (!f.account) throw new Error('請選帳戶');
      if (!f.main) throw new Error('請選主分類');
      const cur = app.currencyOf(f.account);
      const amount = parseAmount(f.amount, '金額', { cur });
      checkPrecision(amount, cur, '金額', orig.type === f.mode ? orig.amount : undefined);
      checkPrecision(fee, app.currencyOf(f.account), '手續費', orig.fee);
      const excluded = !!f.report_excluded;
      let reportAmount = amount;
      let receivable = 0;
      if (f.mode === '支出' && f.split && !excluded) {
        const own = parseAmount(f.own_amount, '自己的金額', { required: true, allowZero: true, cur });
        if (own < 0 || own > amount) throw new Error('自己的金額必須介於 0 與交易總額之間');
        checkPrecision(own, cur, '自己的金額', orig.report_amount ?? undefined);
        reportAmount = own;
        receivable = roundTo(amount - own, cur);
      }
      if (f.report_month && !/^\d{4}-\d{2}$/.test(f.report_month)) throw new Error('費用歸屬月份格式請用 YYYY-MM');
      return {
        ...base, type: f.mode, main: f.main, sub: f.sub || '', account: f.account,
        from_account: '', to_account: '', amount, out_amount: 0, in_amount: 0,
        report_excluded: excluded ? 1 : 0,
        report_amount: excluded ? 0 : reportAmount,
        receivable_amount: receivable,
        report_month: f.mode === '支出' ? (f.report_month || '') : '',
      };
    }
    if (f.mode === '轉帳') {
      const fa = f.from_account; const ta = f.to_account;
      if (!fa || !ta || fa === ta) throw new Error('請選擇兩個不同的轉出／轉入帳戶');
      const fc = app.currencyOf(fa); const tc = app.currencyOf(ta);
      const recvLeg = isReceivableTransfer(fa, ta);
      const out = parseAmount(f.amount, '轉出金額', { cur: recvLeg ? undefined : fc });
      // 待收款 repayments take their native currency from the linked source inside the engine:
      // never force 1:1 here and leave precision checks to the engine.
      const sameCur = fc === tc && !recvLeg;
      if (!recvLeg) checkPrecision(out, fc, '轉出金額', orig.type === '轉帳' ? orig.out_amount : undefined);
      const inn = sameCur ? out : parseAmount(f.in_amount, '轉入金額', { cur: recvLeg ? undefined : tc });
      if (!sameCur && !recvLeg) checkPrecision(inn, tc, '轉入金額', orig.type === '轉帳' ? orig.in_amount : undefined);
      if (!recvLeg) checkPrecision(fee, fc, '手續費', orig.fee);
      return {
        ...base, type: '轉帳', main: '', sub: '', account: '', from_account: fa, to_account: ta,
        amount: 0, out_amount: out, in_amount: inn, report_excluded: editing ? Number(orig.report_excluded) || 0 : 0,
        report_amount: null, receivable_amount: 0, report_month: '',
      };
    }
    // 投資
    const typed = String(f.ticker || '').trim();
    // Reuse an existing security's exact spelling (desktop tickers are case-insensitive).
    const ticker = tickers().find((t) => t.toUpperCase() === typed.toUpperCase()) || typed.toUpperCase();
    if (!f.cash_account) throw new Error('請選現金帳戶');
    if (!ticker) throw new Error('請輸入股票代號');
    const ccur = app.currencyOf(f.cash_account);
    const cash = parseAmount(f.amount, f.inv_dir === '買入' ? '投入金額' : '賣出所得', { cur: ccur });
    const shares = parseAmount(f.shares, '股數');
    const origCash = orig.type === '投資' ? (isSec(orig.from_account) ? orig.in_amount : orig.out_amount) : undefined;
    checkPrecision(cash, ccur, '金額', origCash);
    checkPrecision(fee, ccur, '手續費', orig.fee);
    const ref = secRef(ticker);
    const buying = f.inv_dir === '買入';
    return {
      ...base, type: '投資', main: '', sub: '', account: '',
      from_account: buying ? f.cash_account : ref,
      to_account: buying ? ref : f.cash_account,
      amount: 0, out_amount: buying ? cash : shares, in_amount: buying ? shares : cash,
      report_excluded: editing ? Number(orig.report_excluded) || 0 : 0,
      report_amount: null, receivable_amount: 0, report_month: '',
    };
  }

  /**
   * Edit patch: only fields whose form-derived value differs from what the untouched original
   * form derives. Omitted fields keep the stored value inside the engine ({...old, ...patch}),
   * so a note-only edit never flips report_amount null<->number, never re-rounds legacy
   * high-precision amounts and never rewrites an excluded receivable split.
   */
  function buildEditPatch() {
    const next = buildDraft(form);
    let baseline = null;
    try { baseline = buildDraft(formFromTx(editing)); } catch { baseline = null; }
    const patch = {};
    for (const [k, v] of Object.entries(next)) {
      if (baseline && Object.is(baseline[k], v)) continue;
      if (!baseline && Object.is(editing[k], v)) continue;
      patch[k] = v;
    }
    if (!baseline && 'report_amount' in patch && editing.report_amount === null
        && !('amount' in patch) && !('receivable_amount' in patch) && !('report_excluded' in patch)
        && patch.report_amount === editing.amount) {
      delete patch.report_amount; // null already means "same as amount"
    }
    if ('type' in patch) Object.assign(patch, next); // a type change rewrites the whole row
    return patch;
  }

  // ------------------------------------------------------------ draft persistence
  const snapshot = () => JSON.stringify(form);
  function isDirty() { return !root.hidden && !!form && snapshot() !== initial; }
  // Each meta write is a full IDB commit, so drafts are debounced and only written when they change.
  let lastDraftForm = '';
  function scheduleDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      if (!form || root.hidden) return;
      const snap = snapshot();
      if (!isDirty()) {
        if (lastDraftForm || app.getPref('draft', '')) { lastDraftForm = ''; app.setPref('draft', ''); }
        return;
      }
      if (snap === lastDraftForm) return;
      lastDraftForm = snap;
      app.setPref('draft', JSON.stringify({ v: 1, form, editUid: editing?.uid || '', savedAt: util.isoNow() }));
    }, 700);
  }
  async function clearDraft() {
    clearTimeout(draftTimer);
    lastDraftForm = '';
    if (app.getPref('draft', '')) await app.setPref('draft', '');
  }
  /**
   * After a successful save: last-used memory + draft clear in ONE non-blocking meta commit
   * (the draft is only touched when one exists), so saving costs a single blocking DB commit.
   */
  function persistAfterSave() {
    clearTimeout(draftTimer);
    const hadDraft = !!lastDraftForm || !!app.getPref('draft', '');
    lastDraftForm = '';
    const entries = {};
    const mem = nextLastUsed();
    if (mem !== null) entries[LAST_USED_KEY] = mem;
    if (hadDraft) entries.draft = '';
    if (!Object.keys(entries).length) return;
    const store = app.store;
    const p = typeof store?.setMetaBatch === 'function'
      ? store.setMetaBatch(entries)
      : Promise.all(Object.entries(entries).map(([k, v]) => app.setPref(k, v)));
    Promise.resolve(p).catch((e) => console.error('save prefs', e));
  }

  // ------------------------------------------------------------ open / close
  function show(f, tx, { keypad = null } = {}) {
    form = f;
    editing = tx || null;
    initial = snapshot();
    keypadTarget = keypad;
    advOpen = false;
    root.hidden = false;
    app.lockScroll(true);
    render();
  }
  function openNew(prefillTx) {
    let f;
    if (prefillTx && typeof prefillTx === 'object' && (prefillTx.type || prefillTx.uid)) {
      f = formFromTx(prefillTx, { copy: true });
    } else {
      f = blankForm(typeof prefillTx === 'string' && MODES.includes(prefillTx) ? prefillTx : '支出');
      form = f;
      applyLastUsed(f.mode);
      if (prefillTx && typeof prefillTx === 'object' && prefillTx.account) f.account = prefillTx.account;
    }
    show(f, null, { keypad: 'amount' });
    // Synchronous (no timer / rAF): when the sheet is warm this still runs inside the ＋ tap.
    // Touch devices use the built-in keypad (no native keyboard); desktop keeps a typeable focus.
    if (!prefillTx || !prefillTx.type) focusAmount();
  }
  function focusAmount() {
    const input = root.querySelector('.amount-input');
    if (!input || touchUI()) return;
    try { input.focus({ preventScroll: true }); } catch { input.focus(); }
  }
  function openEdit(tx) {
    if (!tx) return;
    show(formFromTx(tx), tx, { keypad: null });
  }
  async function close({ discardDraft = true } = {}) {
    if (discardDraft) await clearDraft();
    root.hidden = true;
    root.replaceChildren();
    root.classList.remove('calc-open');
    form = null; editing = null; initial = ''; keypadTarget = null; calc = null; keypadEl = null;
    app.lockScroll(false);
    onClose?.();
  }
  async function cancel() {
    if (isDirty()) {
      const ok = await app.confirm({
        title: '放棄這筆記錄？', message: '你有尚未儲存的變更，取消後將不會保存。',
        okText: '放棄變更', cancelText: '繼續編輯', danger: true,
      });
      if (!ok) return;
    }
    await close();
  }

  async function offerDraftRestore(raw) {
    let data;
    try { data = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { data = null; }
    if (!data || !data.form) { await app.setPref('draft', ''); return; }
    const tx = data.editUid ? app.list('transactions').find((t) => t.uid === data.editUid) : null;
    const ok = await app.confirm({
      title: '找到未完成的記錄',
      message: `上次${tx ? '編輯' : '新增'}的內容尚未儲存${data.savedAt ? `（${String(data.savedAt).slice(0, 16).replace('T', ' ')}）` : ''}，要繼續嗎？`,
      okText: '繼續編輯', cancelText: '捨棄',
    });
    if (!ok) { await app.setPref('draft', ''); return; }
    if (data.editUid && !tx) { await app.setPref('draft', ''); app.toast('原交易已不存在，草稿已捨棄'); return; }
    const base = tx ? formFromTx(tx) : blankForm();
    show({ ...base }, tx);
    form = { ...base, ...data.form };
    render();
    scheduleDraft();
  }

  // ------------------------------------------------------------ save / delete
  /** 儲存並再記一筆: keep mode, date, accounts and category; clear the per-entry values. */
  function resetForNext() {
    form = {
      ...form,
      amount: '', in_amount: '', fee: '', note: '', shares: '', own_amount: '', split: false,
      report_month: '', report_excluded: false,
    };
    editing = null;
    initial = snapshot();
    keypadTarget = 'amount';
    render();
    focusAmount();
  }
  async function save({ again = false } = {}) {
    if (saving) return;
    let draft;
    try { draft = editing ? buildEditPatch() : buildDraft(); } catch (e) { showError(e.message); return; }
    saving = true;
    setSaveBusy(true);
    try {
      if (editing) {
        if (typeof ledger.updateTransaction !== 'function') throw new Error('帳務引擎尚未提供 updateTransaction');
        await ledger.updateTransaction(app.store, editing.uid, draft);
      } else {
        if (typeof ledger.addTransaction !== 'function') throw new Error('帳務引擎尚未提供 addTransaction');
        await ledger.addTransaction(app.store, draft);
      }
      persistAfterSave();
      const wasEdit = !!editing;
      if (again && !wasEdit) {
        saving = false;
        resetForNext();
        app.toast('已儲存，請繼續記下一筆', { id: 'entry-saved' });
        return;
      }
      await close({ discardDraft: false });
      app.toast(wasEdit ? '已更新記錄' : '已記一筆');
    } catch (e) {
      console.error(e);
      showError(String(e?.message || e));
    } finally {
      saving = false;
      setSaveBusy(false);
    }
  }
  async function removeEditing() {
    if (!editing) return;
    const ok = await app.confirm({ title: '刪除這筆記錄？', message: '刪除後可在 5 秒內復原。', okText: '刪除', danger: true });
    if (!ok) return;
    const tx = editing;
    try {
      await ledger.deleteTransaction(app.store, tx.uid);
    } catch (e) {
      await app.alert('無法刪除', String(e?.message || e));
      return;
    }
    await close();
    app.toast('已刪除記錄', {
      actionLabel: '復原', duration: 5000,
      onAction: async () => { await ledger.addTransaction(app.store, { ...tx }); app.toast('已復原'); },
    });
  }

  // ------------------------------------------------------------ rendering
  function showError(msg) {
    const box = root.querySelector('.sheet-error');
    if (!box) return;
    box.textContent = msg;
    box.hidden = !msg;
    if (msg) box.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  function setSaveBusy(b) {
    const btn = root.querySelector('[data-act="save"]');
    if (btn) { btn.disabled = b; btn.textContent = b ? '儲存中…' : '儲存'; }
    const more = root.querySelector('#entry-save-more');
    if (more) more.disabled = b;
    for (const k of root.querySelectorAll('.calc-keypad [data-calc="OK"], .calc-keypad [data-calc="SAVE_MORE"]')) k.disabled = b;
  }
  function bindInput(el, key, { rerender = false, transform } = {}) {
    const handler = () => {
      form[key] = el.type === 'checkbox' ? el.checked : (transform ? transform(el.value) : el.value);
      showError('');
      scheduleDraft();
      if (rerender) render();
    };
    el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'date' || el.type === 'month' ? 'change' : 'input', handler);
    return el;
  }
  const field = (label, control, hint) => h('label', { class: 'field' },
    h('span', { class: 'field-label', text: label }), control, hint ? h('div', { class: 'hint', text: hint }) : null);
  function select(key, options, { rerender = false, placeholder } = {}) {
    const el = h('select', { class: 'select' });
    if (placeholder !== undefined) el.appendChild(h('option', { value: '', text: placeholder }));
    for (const o of options) {
      const value = typeof o === 'string' ? o : o.value;
      const label = typeof o === 'string' ? o : o.label;
      el.appendChild(h('option', { value, text: label, selected: value === form[key] }));
    }
    if (form[key] && !options.some((o) => (typeof o === 'string' ? o : o.value) === form[key])) {
      el.appendChild(h('option', { value: form[key], text: `${form[key]}（已停用）`, selected: true }));
    }
    el.value = form[key] || '';
    return bindInput(el, key, { rerender });
  }
  function amountInput(key, placeholder, cls = '') {
    const el = h('input', {
      class: `input ${cls}`, type: 'text', inputmode: 'decimal', autocomplete: 'off', enterkeyhint: 'done',
      placeholder: placeholder || '0', value: form[key] || '',
    });
    return bindInput(el, key, { transform: (v) => v.replace(/[^\d.,+\-*/×÷＋－−＊／()（）\s]/g, '') });
  }
  /**
   * Hero amount: big borderless centred input + currency tag + live "= result" line.
   * Touch devices never raise the native keyboard (readOnly + inputmode=none): the docked
   * .calc-keypad edits the value. Desktop keeps the input directly typeable.
   */
  function amountField(label, cur, curTag = cur) {
    const input = amountInput('amount', '0', 'amount-input');
    input.id = 'entry-amount';
    input.setAttribute('aria-label', label);
    const touch = touchUI();
    if (touch) { input.readOnly = true; input.inputMode = 'none'; input.setAttribute('inputmode', 'none'); }
    const preview = h('span', { class: 'calc-preview', 'aria-live': 'polite', hidden: true });
    const updatePreview = () => {
      const text = String(form?.amount ?? '');
      if (!isAmountExpr(text)) { preview.hidden = true; preview.textContent = ''; preview.classList.remove('error'); return; }
      const r = exprResult(text, cur);
      preview.hidden = false;
      preview.classList.toggle('error', !r.ok);
      preview.textContent = r.ok ? `= ${r.value.toLocaleString('en-US', { maximumFractionDigits: 10 })}` : r.error;
    };
    const setAmount = (value) => {
      input.value = value;
      form.amount = value;
      showError('');
      scheduleDraft();
      updatePreview();
      syncKeypad();
    };
    /** Replace an arithmetic expression by its clean result. Returns false when it is invalid. */
    const evaluateNow = ({ report = false } = {}) => {
      const text = String(form?.amount ?? '');
      if (!isAmountExpr(text)) return true;
      const r = exprResult(text, cur);
      if (!r.ok) { if (report) showError(`金額：${r.error}`); updatePreview(); return false; }
      setAmount(String(r.value));
      return true;
    };
    input.addEventListener('input', () => { updatePreview(); syncKeypad(); });
    input.addEventListener('blur', () => { if (!touch && form && !root.hidden && input.isConnected) evaluateNow(); });
    // Physical keyboards still work while the input is read-only (touch laptops / iPad keyboards).
    input.addEventListener('keydown', (e) => {
      if (!input.readOnly || e.metaKey || e.ctrlKey || e.altKey) return;
      const ops = { '+': '+', '-': '-', '*': '*', x: '*', X: '*', '/': '/' };
      if (/^[0-9.]$/.test(e.key) || ops[e.key]) { e.preventDefault(); calcInsert(ops[e.key] || e.key); }
      else if (e.key === 'Backspace') { e.preventDefault(); calcBackspace(); }
      else if (e.key === 'Enter' || e.key === '=') { e.preventDefault(); evaluateNow({ report: true }); }
    });
    const tag = String(curTag || 'TWD').toUpperCase();
    const hero = h('div', { class: 'field amount-field amount-hero', 'data-calc-target': 'amount' },
      h('span', { class: 'amount-label' }, h('span', { class: 'amount-label-text', text: label })),
      h('div', { class: 'amount-hero-row' },
        h('span', { class: 'amount-cur', text: tag }),
        input,
        h('span', { class: 'amount-cur amount-cur-ghost', 'aria-hidden': 'true', text: tag })),
      preview);
    calc = { input, hero, preview, label, updatePreview, setAmount, evaluateNow };
    updatePreview();
    return hero;
  }

  // ------------------------------------------------------------ calculator keypad
  const OP_KEYS = new Set(['+', '-', '*', '/']);
  function calcInsert(text) {
    if (!calc) return;
    const { input } = calc;
    const v = input.value;
    let start = v.length; let end = v.length;
    if (!input.readOnly && document.activeElement === input && Number.isInteger(input.selectionStart)) {
      start = input.selectionStart; end = input.selectionEnd;
    }
    // Typing an operator right after another operator replaces it (12+ then × → 12*).
    if (OP_KEYS.has(text) && start === end && start === v.length && v.length && OP_KEYS.has(v.slice(-1)) && v !== '-') {
      start -= 1;
    }
    const next = v.slice(0, start) + text + v.slice(end);
    calc.setAmount(next);
    if (!input.readOnly && document.activeElement === input) {
      try { input.setSelectionRange(start + text.length, start + text.length); } catch { /* ignore */ }
    }
  }
  function calcBackspace() {
    if (!calc) return;
    const { input } = calc;
    const v = input.value;
    let start = v.length; let end = v.length;
    if (!input.readOnly && document.activeElement === input && Number.isInteger(input.selectionStart)) {
      start = input.selectionStart; end = input.selectionEnd;
    }
    if (start === end) { if (!start) return; start -= 1; }
    calc.setAmount(v.slice(0, start) + v.slice(end));
    if (!input.readOnly && document.activeElement === input) {
      try { input.setSelectionRange(start, start); } catch { /* ignore */ }
    }
  }
  /** Refresh the action key: ＝ while the amount is an expression, else 儲存 / 完成. */
  function syncKeypad() {
    if (!keypadEl) return;
    const act = keypadEl.querySelector('.calc-primary');
    if (!act) return;
    const expr = isAmountExpr(String(form?.amount ?? ''));
    act.dataset.calc = expr ? '=' : 'OK';
    act.textContent = expr ? '＝' : (editing ? '完成' : '儲存');
    act.setAttribute('aria-label', expr ? '計算結果' : (editing ? '完成並收起鍵盤' : '儲存'));
    act.disabled = !expr && !editing && saving;
  }
  function applyKeypad() {
    const open = !!keypadTarget && !!calc && !!keypadEl;
    if (keypadEl) keypadEl.hidden = !open;
    root.classList.toggle('calc-open', open);
    calc?.hero.classList.toggle('is-active', open);
    syncKeypad();
  }
  function setKeypad(target) {
    const next = target && calc && calc.input.isConnected ? target : null;
    if (next === keypadTarget) { applyKeypad(); return; }
    if (!next && calc) calc.evaluateNow(); // tidy a finished expression when the keypad goes away
    keypadTarget = next;
    applyKeypad();
  }
  function handleCalc(act) {
    if (!calc) return;
    if (/^[0-9]$/.test(act) || act === '.') calcInsert(act);
    else if (OP_KEYS.has(act)) calcInsert(act);
    else if (act === 'BS') calcBackspace();
    else if (act === 'C') calc.setAmount('');
    else if (act === '=') calc.evaluateNow({ report: true });
    else if (act === 'HIDE') setKeypad(null);
    else if (act === 'OK') {
      if (editing) { if (calc.evaluateNow({ report: true })) setKeypad(null); } else save();
    } else if (act === 'SAVE_MORE') save({ again: true });
  }
  function buildKeypad() {
    const key = (text, act, cls = '', aria) => h('button', {
      type: 'button', class: `calc-key${cls ? ` ${cls}` : ''}`, 'data-calc': act, tabindex: '-1', 'aria-label': aria || text, text,
    });
    const op = (text, act, aria) => key(text, act, 'calc-op', aria);
    const pad = h('div', { class: 'calc-keypad', id: 'entry-calc-keypad', role: 'group', 'aria-label': '計算機鍵盤', hidden: true },
      h('div', { class: 'calc-topbar' },
        h('span', { class: 'calc-title', text: `${calc?.label || '金額'}計算` }),
        h('button', { type: 'button', class: 'calc-top-btn', 'data-calc': 'C', tabindex: '-1', text: '清空' }),
        h('button', { type: 'button', class: 'calc-top-btn', 'data-calc': 'HIDE', tabindex: '-1', 'aria-label': '收起鍵盤', text: '收起 ⌄' })),
      key('7', '7'), key('8', '8'), key('9', '9'), op('÷', '/', '除'),
      key('4', '4'), key('5', '5'), key('6', '6'), op('×', '*', '乘'),
      key('1', '1'), key('2', '2'), key('3', '3'), op('−', '-', '減'),
      key('.', '.', '', '小數點'), key('0', '0'), key('⌫', 'BS', 'calc-bs', '刪除'), op('＋', '+', '加'),
      editing
        ? key('收起鍵盤', 'HIDE', 'calc-action calc-secondary')
        : key('儲存並再記一筆', 'SAVE_MORE', 'calc-action calc-secondary calc-save-more'),
      key('儲存', 'OK', 'calc-action calc-primary calc-eq'));
    // Keep focus in the amount input on desktop (the input never blurs while tapping keys).
    pad.addEventListener('mousedown', (e) => e.preventDefault());
    pad.addEventListener('click', (e) => {
      const b = e.target.closest('[data-calc]');
      if (!b || b.disabled || !pad.contains(b)) return;
      const act = b.dataset.calc;
      handleCalc(act);
      if (act !== 'HIDE' && act !== 'OK' && act !== 'SAVE_MORE' && calc?.input.isConnected && !calc.input.readOnly) {
        try { calc.input.focus({ preventScroll: true }); } catch { calc.input.focus(); }
      }
    });
    return pad;
  }
  const acctOption = (a) => ({ value: a.name, label: `${a.icon || app.accountIcon(a)} ${a.name}${a.currency && String(a.currency).toUpperCase() !== 'TWD' ? `（${String(a.currency).toUpperCase()}）` : ''}` });

  function switchMode(mode) {
    if (mode === form.mode) return;
    const carry = { tx_date: form.tx_date, amount: form.amount, fee: form.fee, report_month: form.report_month, note: form.note };
    form.mode = mode;
    Object.assign(form, carry);
    applyLastUsed(mode);
    scheduleDraft();
    render();
  }

  function render() {
    if (!form) return;
    const f = form;
    const scrollTop = root.querySelector('.sheet-body')?.scrollTop || 0;
    calc = null;
    const header = h('header', { class: 'sheet-header' },
      h('button', { type: 'button', class: 'sheet-btn left', text: '取消', on: { click: cancel } }),
      h('h2', { class: 'sheet-title', text: editing ? '編輯記錄' : '記一筆' }),
      h('button', { type: 'button', class: 'sheet-btn right strong', 'data-act': 'save', text: '儲存', on: { click: () => save() } }));

    const body = h('div', { class: 'sheet-body entry-body' });
    body.appendChild(h('div', { class: 'seg accent-seg entry-mode-seg', role: 'tablist' },
      MODES.map((m) => h('button', {
        type: 'button', class: `seg-btn${m === f.mode ? ' active' : ''}`, role: 'tab', 'aria-selected': m === f.mode ? 'true' : 'false',
        text: m, on: { click: () => switchMode(m) },
      }))));

    const accts = accountChoices([editing?.account, editing?.from_account, editing?.to_account, f.account, f.from_account, f.to_account, f.cash_account].filter(Boolean));
    const acctOpts = accts.map(acctOption);
    const ctl = (el) => { el.classList.add('ios-control'); return el; };
    const row = (label, control, { cls = '', hidden = false } = {}) => h('label', { class: `ios-row${cls ? ` ${cls}` : ''}`, hidden },
      h('span', { class: 'ios-label', text: label }), ctl(control));

    // Date row: 日期 · 今天 / 昨天 · compact native date input
    const today = util.todayIso();
    const yesterday = util.shiftDateIso(today, -1);
    const dateInput = ctl(bindInput(h('input', { class: 'input', type: 'date', value: f.tx_date, required: true, 'aria-label': '日期' }), 'tx_date', { rerender: false }));
    const chipToday = h('button', { type: 'button', class: 'chip chip-sm', text: '今天' });
    const chipYesterday = h('button', { type: 'button', class: 'chip chip-sm', text: '昨天' });
    const syncDateChips = () => {
      chipToday.classList.toggle('active', form?.tx_date === today);
      chipYesterday.classList.toggle('active', form?.tx_date === yesterday);
    };
    const setDate = (iso) => { form.tx_date = iso; dateInput.value = iso; showError(''); scheduleDraft(); syncDateChips(); };
    chipToday.addEventListener('click', () => setDate(today));
    chipYesterday.addEventListener('click', () => setDate(yesterday));
    dateInput.addEventListener('change', syncDateChips);
    syncDateChips();
    const dateRow = h('div', { class: 'ios-row date-row' },
      h('span', { class: 'ios-label', text: '日期' }),
      h('span', { class: 'date-chips' }, chipToday, chipYesterday),
      dateInput);
    const noteRow = row('備註', bindInput(h('input', {
      class: 'input', type: 'text', placeholder: '（選填）', value: f.note || '', enterkeyhint: 'done', autocomplete: 'off', 'aria-label': '備註',
    }), 'note'), { cls: 'note-row' });

    const group = h('div', { class: 'ios-group entry-group' });
    let hint = null;
    if (f.mode === '支出' || f.mode === '收入') {
      const cur = app.currencyOf(f.account);
      body.appendChild(amountField('金額', cur));
      body.appendChild(h('p', { class: 'sheet-error', hidden: true }));
      const ms = mains(f.mode);
      const ss = subs(f.mode, f.main);
      const mainSel = select('main', ms.map((m) => ({ value: m, label: `${app.categoryIcon(m, f.mode)} ${m}` })), { placeholder: '選擇主分類' });
      mainSel.addEventListener('change', () => { form.sub = ''; render(); });
      group.append(
        dateRow,
        row('帳戶', select('account', acctOpts, { rerender: true, placeholder: accts.length ? undefined : '請先新增帳戶' }), { cls: 'account-row' }),
        row('主分類', mainSel, { cls: 'main-row' }),
        row('子分類', select('sub', ss, { placeholder: ss.length ? '（不指定）' : '（無）' }), { cls: 'sub-row', hidden: !ss.length && !f.sub }),
        noteRow);
    } else if (f.mode === '轉帳') {
      const fc = app.currencyOf(f.from_account); const tc = app.currencyOf(f.to_account);
      body.appendChild(amountField('轉出金額', isReceivableTransfer(f.from_account, f.to_account) ? undefined : fc, fc));
      body.appendChild(h('p', { class: 'sheet-error', hidden: true }));
      group.append(
        dateRow,
        row('轉出帳戶', select('from_account', acctOpts, { rerender: true, placeholder: '選擇' })),
        row('轉入帳戶', select('to_account', acctOpts, { rerender: true, placeholder: '選擇' })));
      if (f.from_account && f.to_account && isReceivableTransfer(f.from_account, f.to_account)) {
        group.append(row('轉入金額', amountInput('in_amount', '0')));
        hint = '待收款收款：幣別依原代墊交易，由帳務引擎換算；同幣別時自動 1:1。';
      } else if (f.from_account && f.to_account && fc !== tc) {
        group.append(row(`轉入金額（${tc}）`, amountInput('in_amount', '0')));
        hint = '跨幣別轉帳：請輸入實際入帳金額，各依帳戶匯率入帳。';
      } else if (f.from_account && f.to_account) {
        hint = '同幣別轉帳 1:1 入帳。';
      }
      group.append(noteRow);
    } else {
      const ccur = app.currencyOf(f.cash_account);
      body.appendChild(h('div', { class: 'seg compact inv-dir-seg' }, ['買入', '賣出'].map((d) => h('button', {
        type: 'button', class: `seg-btn${f.inv_dir === d ? ' active' : ''}`, text: d,
        on: { click: () => { form.inv_dir = d; scheduleDraft(); render(); } },
      }))));
      body.appendChild(amountField(f.inv_dir === '買入' ? '投入金額' : '賣出所得', ccur));
      body.appendChild(h('p', { class: 'sheet-error', hidden: true }));
      const listId = 'ticker-list';
      const tickerInput = bindInput(h('input', {
        class: 'input', type: 'text', list: listId, autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false',
        placeholder: '例如 0050、VT', value: f.ticker || '', 'aria-label': '股票代號',
      }), 'ticker');
      const tickerRow = row('股票代號', tickerInput);
      tickerRow.appendChild(h('datalist', { id: listId }, tickers().map((t) => h('option', { value: t }))));
      group.append(
        dateRow,
        tickerRow,
        row('股數', amountInput('shares', '0')),
        row('現金帳戶', select('cash_account', acctOpts, { rerender: true, placeholder: '選擇' })),
        noteRow);
      hint = '買入成本含手續費；賣出已實現損益依 FIFO 計算（不含手續費）。';
    }
    body.appendChild(group);
    if (hint) body.appendChild(h('div', { class: 'hint entry-hint', text: hint }));

    // 更多選項 (collapsed unless something non-default is set)
    const adv = h('details', { class: 'advanced' });
    const hasAdvanced = !!(f.fee || f.report_month || f.split || f.report_excluded || (f.project && f.project !== DEFAULT_PROJECT));
    adv.open = advOpen || hasAdvanced;
    adv.addEventListener('toggle', () => { advOpen = adv.open; });
    const advBody = h('div', { class: 'adv-body' });
    const feeCur = f.mode === '轉帳' ? app.currencyOf(f.from_account) : f.mode === '投資' ? app.currencyOf(f.cash_account) : app.currencyOf(f.account);
    advBody.appendChild(field(`手續費${feeCur !== 'TWD' ? `（${feeCur}）` : ''}`, amountInput('fee', '0'),
      f.mode === '收入' ? '收入手續費會自收入淨額扣除。' : f.mode === '轉帳' ? '由轉出帳戶支付，計入支出「手續費」。' : null));
    if (f.mode === '支出') {
      const monthInput = bindInput(h('input', { class: 'input', type: 'month', value: f.report_month || '', placeholder: 'YYYY-MM' }), 'report_month');
      advBody.appendChild(field('費用歸屬月份', monthInput, '留空為付款當月；例如 12 月刷卡繳 1 月房租可歸屬 1 月。'));
      if (f.report_month) {
        advBody.appendChild(h('button', { type: 'button', class: 'btn btn-sm', text: '清除歸屬月份', style: { 'margin-top': '-6px', 'margin-bottom': '12px' }, on: { click: () => { form.report_month = ''; scheduleDraft(); render(); } } }));
      }
      const splitSwitch = bindInput(h('input', { type: 'checkbox', checked: f.split, disabled: f.report_excluded }), 'split', { rerender: true });
      advBody.appendChild(h('label', { class: 'check-row' }, h('span', { text: '有代墊／報銷（拆出待收款）' }), h('span', { class: 'switch' }, splitSwitch, h('span'))));
      if (f.split && !f.report_excluded) {
        const cur = app.currencyOf(f.account);
        let recvText = '—';
        try {
          const total = parseAmount(f.amount, '金額', { required: false, allowZero: true });
          const own = parseAmount(f.own_amount, '自己的金額', { required: false, allowZero: true });
          if (total && own <= total) recvText = app.plainMoney(roundTo(total - own, cur), cur);
        } catch { /* ignore */ }
        const ownInput = amountInput('own_amount', '0');
        ownInput.addEventListener('input', () => {
          const out = root.querySelector('[data-recv]');
          if (!out) return;
          try {
            const total = parseAmount(form.amount, '金額', { required: false, allowZero: true });
            const own = parseAmount(form.own_amount, '自己的金額', { required: false, allowZero: true });
            out.textContent = total && own <= total ? app.plainMoney(roundTo(total - own, cur), cur) : '—';
          } catch { out.textContent = '—'; }
        });
        advBody.appendChild(h('div', { class: 'field-row' },
          field('自己的金額（計入報表）', ownInput),
          h('div', { class: 'field' }, h('span', { class: 'field-label', text: '待收款金額' }),
            h('div', { class: 'input money', 'data-recv': '', text: recvText, style: { display: 'flex', 'align-items': 'center' } }))));
      }
    }
    if (f.mode === '支出' || f.mode === '收入') {
      const exSwitch = bindInput(h('input', { type: 'checkbox', checked: f.report_excluded }), 'report_excluded', { rerender: true });
      advBody.appendChild(h('label', { class: 'check-row' }, h('span', { text: '整筆不列入報表' }), h('span', { class: 'switch' }, exSwitch, h('span'))));
    }
    advBody.appendChild(field('專案', bindInput(h('input', {
      class: 'input', type: 'text', placeholder: DEFAULT_PROJECT, autocomplete: 'off', enterkeyhint: 'done',
      value: f.project && f.project !== DEFAULT_PROJECT ? f.project : '',
    }), 'project', { transform: (v) => (String(v).trim() ? v : DEFAULT_PROJECT) })));
    adv.append(h('summary', null,
      h('span', { text: '更多選項' }),
      h('span', { class: 'adv-summary-meta', text: hasAdvanced ? '已設定' : `手續費${f.mode === '支出' ? '、歸屬月份、代墊' : ''}` })), advBody);
    body.appendChild(adv);

    if (!editing) {
      // Always reachable, even after the keypad is dismissed (the keypad copy has no id).
      body.appendChild(h('button', {
        type: 'button', class: 'btn btn-block entry-save-more', id: 'entry-save-more', text: '儲存並再記一筆',
        on: { click: () => save({ again: true }) },
      }));
    }

    if (editing) {
      if (editing.receivable_key || Number(editing.receivable_amount) > 0) {
        body.appendChild(h('div', { class: 'hint', text: '此筆含待收款資料：已有沖回時，日期／帳戶／金額受保護且無法刪除。' }));
      }
      body.appendChild(h('div', { class: 'btn-row entry-edit-actions' },
        h('button', { type: 'button', class: 'btn', text: '複製為新記錄', on: { click: async () => {
          if (isDirty() && !(await app.confirm({ title: '放棄目前變更？', message: '複製前不會儲存目前的修改。', okText: '複製', danger: true }))) return;
          const src = editing; await close(); openNew(src);
        } } }),
        h('button', { type: 'button', class: 'btn btn-danger', text: '刪除', on: { click: removeEditing } })));
    }

    keypadEl = buildKeypad();
    root.replaceChildren(header, body, keypadEl);
    applyKeypad();
    body.scrollTop = scrollTop;
  }

  // Keypad lifecycle: the amount hero opens it; any other field / control closes it at once.
  const OTHER_CONTROL = 'input, select, textarea, button, summary, label, a, [role="button"], [role="tab"]';
  root.addEventListener('pointerdown', (e) => {
    if (!form) return;
    const t = e.target instanceof Element ? e.target : null;
    if (!t || t.closest('.calc-keypad')) return;
    if (t.closest('.amount-hero')) { setKeypad('amount'); return; }
    if (keypadTarget && t.closest(OTHER_CONTROL)) setKeypad(null);
  });
  root.addEventListener('focusin', (e) => {
    if (!form) return;
    const t = e.target;
    if (!(t instanceof Element) || t.closest('.calc-keypad')) return;
    if (t.classList.contains('amount-input')) { setKeypad('amount'); return; }
    if (keypadTarget && t.matches('input, select, textarea, button, summary')) setKeypad(null);
    // iOS: keep the focused field visible above the keyboard.
    if (t.matches('input, select, textarea')) setTimeout(() => { if (t.isConnected) t.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 300);
  });

  return { openNew, openEdit, isDirty, offerDraftRestore, close, cancel };
}
