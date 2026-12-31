import {
  BASE_CURRENCY, RECEIVABLE_ACCOUNT_NAME, accountTypeIcon, currencyPrecision, formatMoney, newUid,
  parseDateIso, parseNumber, todayIso, validateAmount,
} from "./domain.js";
import { computeFifoAnalysis, isSecurityRef, securityTicker } from "./investment_engine.js";
import { accountCurrency, accountRate, reportDate, reportEntries } from "./reports_engine.js";

const dust = 1e-10;
const types = ["支出", "收入", "轉帳", "投資"];
const byDay = (a, b) => a.tx_date.localeCompare(b.tx_date) || a.seq - b.seq;
const nextSeq = rows => rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
const nextOrder = rows => rows.reduce((max, row) => Math.max(max, row.sort_order), -1) + 1;
const timestamp = () => new Date().toISOString();
const lastDeletion = new WeakMap();

function findTx(state, uid) {
  const tx = state.transactions.find(row => row.uid === uid);
  if (!tx) throw new Error("找不到這筆交易，請重新整理後再試。");
  return tx;
}

function repayment(tx) {
  return tx.type === "轉帳" && tx.from_account === RECEIVABLE_ACCOUNT_NAME;
}

function source(tx) {
  return tx.type === "支出" && tx.receivable_amount > dust;
}

function linkedPayments(state, key, skip = "") {
  return key ? state.transactions.filter(tx => tx.uid !== skip && repayment(tx) && tx.receivable_key === key) : [];
}

function sourceRate(state, tx) {
  return accountCurrency(state, tx.account) === BASE_CURRENCY ? 1 : accountRate(state, tx.account);
}

function checkOversell(state, transactions) {
  const analysis = computeFifoAnalysis({ ...state, transactions });
  for (const [uid, sale] of Object.entries(analysis.realizedByUid)) {
    if (sale.unmatched_shares > 1e-8) {
      const tx = transactions.find(row => row.uid === uid);
      throw new Error(tx.tx_date + " 的 " + sale.ticker + " 賣出股數超過當時持有股數");
    }
  }
}

function transactionRow(state, draft, old) {
  const input = { ...old, ...draft };
  const type = String(input.type ?? "").trim();
  if (!types.includes(type)) throw new Error("未知交易類型");
  const tx_date = parseDateIso(draft.tx_date ?? draft.date ?? input.tx_date);
  if (!tx_date) throw new Error("交易日期無效");
  const single = type === "支出" || type === "收入";
  const accounts = new Map(state.accounts.map(account => [account.name, account]));
  const sameType = old?.type === type;
  const account = single ? String(input.account ?? "").trim() : "";
  const from_account = single ? "" : String(input.from_account ?? "").trim();
  const to_account = single ? "" : String(input.to_account ?? "").trim();
  const refs = single ? [account] : [from_account, to_account];
  for (const ref of refs) {
    if (!accounts.has(ref) && !(type === "投資" && isSecurityRef(ref) && securityTicker(ref).trim())) {
      throw new Error("交易帳戶不存在，請重新選擇：" + (ref || "（空白）"));
    }
  }
  if (!single && from_account === to_account) throw new Error("轉入與轉出帳戶不可相同");
  if (type === "投資" && isSecurityRef(from_account) === isSecurityRef(to_account)) {
    throw new Error("投資交易必須包含一個帳戶與一個證券");
  }
  const sameRefs = sameType && old.account === account && old.from_account === from_account && old.to_account === to_account;
  function money(field, label, ref = "") {
    const raw = input[field];
    const value = raw == null || String(raw).trim() === "" ? 0 : parseNumber(raw);
    if (value < 0) throw new Error(label + "不可為負數");
    if (!ref || isSecurityRef(ref) || ref === RECEIVABLE_ACCOUNT_NAME) return value;
    if (sameRefs && old[field] != null && Math.abs(value - old[field]) <= dust) return old[field];
    return validateAmount(raw, accountCurrency(state, ref), { label });
  }
  const amount = single ? money("amount", "金額", account) : money("amount", "金額");
  const feeRef = single ? account : isSecurityRef(from_account) ? to_account : from_account;
  const fee = money("fee", "手續費", feeRef);
  let out_amount = single ? 0 : money("out_amount", "轉出金額", from_account);
  let in_amount = 0;
  const sameCurrency = type === "轉帳" && !refs.includes(RECEIVABLE_ACCOUNT_NAME)
    && accountCurrency(state, from_account) === accountCurrency(state, to_account);
  const retainTransfer = sameCurrency && sameRefs && out_amount === old.out_amount &&
    (input.in_amount === old.in_amount || Number(input.in_amount) === old.in_amount);
  if (!single) {
    in_amount = sameCurrency && !retainTransfer ? out_amount : money("in_amount", "轉入金額", to_account);
    if (out_amount <= 0 || in_amount <= 0) throw new Error("轉入與轉出金額必須大於 0");
  } else if (amount <= 0 && !(sameRefs && old.amount === amount)) {
    throw new Error("交易金額必須大於 0");
  }

  const report_excluded = input.report_excluded ? 1 : 0;
  const receivable_amount = type === "支出" ? money("receivable_amount", "待收款金額", account) : 0;
  // A flag-only report toggle stays independent of the receivable split.
  const report_amount = single && input.report_amount != null && input.report_amount !== ""
    ? money("report_amount", "報表計入金額", account) : null;
  const reportPrincipal = report_amount ?? (receivable_amount && report_excluded ? 0 : amount);
  if (receivable_amount > amount + 1e-8 || (!report_excluded && reportPrincipal + receivable_amount > amount + 1e-8)) {
    throw new Error(type === "支出" ? "自己的消費 + 待收款不可大於交易金額" : "報表計入金額不可大於收入金額");
  }
  if (old && source(old)) {
    const payments = linkedPayments(state, old.receivable_key).sort(byDay);
    if (payments.length) {
      if (type !== "支出") throw new Error("這筆待收款已有收款紀錄，不能改成其他交易類型。");
      if (account !== old.account) throw new Error("這筆待收款已有收款紀錄，不能更改原付款帳戶／幣別。");
      if (tx_date > payments[0].tx_date && tx_date !== old.tx_date) throw new Error("原待收款日期不能晚於已存在的收款日期。");
      const received = payments.reduce((sum, tx) => sum + tx.out_amount, 0);
      if (receivable_amount + 1e-8 < received) throw new Error("新的待收款金額不可低於已收款金額。");
    }
  }
  let receivable_key = "";
  if (receivable_amount > dust) {
    receivable_key = (old && source(old) ? old.receivable_key : "") || String(input.receivable_key || "").trim();
    // An unchanged imported unkeyed source stays eligible for the legacy pool.
    if (!receivable_key && !(old && source(old) && !old.receivable_key)) receivable_key = "r-" + newUid();
    if (receivable_key && state.transactions.some(tx => tx.uid !== old?.uid && source(tx) && tx.receivable_key === receivable_key)) {
      throw new Error("這組待收款識別碼已經存在");
    }
  } else if (type === "轉帳" && from_account === RECEIVABLE_ACCOUNT_NAME) {
    receivable_key = String(old?.receivable_key || input.receivable_key || "").trim();
    if (receivable_key) {
      const original = state.transactions.find(tx => source(tx) && tx.receivable_key === receivable_key);
      const destination = accounts.get(to_account);
      if (!destination || destination.hidden || (destination.nature === "負債" && destination.account_type !== "信用卡")) {
        throw new Error("待收款收款紀錄只能轉入有效的收款／退款帳戶。");
      }
      if (original) {
        if (tx_date < original.tx_date && tx_date !== old?.tx_date) throw new Error("收款日期不能早於原待收款交易日期。");
        const currency = accountCurrency(state, original.account);
        if (out_amount !== old?.out_amount) out_amount = validateAmount(out_amount, currency, { label: "本次收回待收款" });
        if (currency === accountCurrency(state, to_account) && !(sameRefs && out_amount === old.out_amount && in_amount === old.in_amount)) {
          in_amount = out_amount;
        }
        const already = linkedPayments(state, receivable_key, old?.uid).reduce((sum, tx) => sum + tx.out_amount, 0);
        if (already + out_amount > original.receivable_amount + 1e-8) throw new Error("收款總額不可大於原本的待收款金額");
        if (!old && out_amount > receivableStatusMap(state)[original.uid].remaining + 1e-8) {
          throw new Error("本次收款金額不可大於剩餘待收款金額");
        }
      }
    }
  }
  if (old && repayment(old) && old.receivable_key && (type !== "轉帳" || from_account !== RECEIVABLE_ACCOUNT_NAME)) {
    throw new Error("這筆交易是待收款收款紀錄，必須保留轉出帳戶「待收款」。");
  }

  let report_month = type === "支出" ? String(input.report_month ?? "").trim() : "";
  if (/^\d{6}$/.test(report_month)) report_month = report_month.slice(0, 4) + "-" + report_month.slice(4);
  if (report_month && (!/^\d{4}-\d{2}$/.test(report_month) || !parseDateIso(report_month + "-01"))) {
    throw new Error("費用歸屬月份無效，請輸入 YYYYMM");
  }
  const transfer_rate = single ? 1 : retainTransfer ? old.transfer_rate : in_amount / out_amount;
  const updated_at = timestamp();
  return {
    seq: old?.seq ?? nextSeq(state.transactions), uid: old?.uid ?? newUid(), type, tx_date,
    account, from_account, to_account, amount, out_amount, in_amount, transfer_rate, fee,
    main: String(input.main ?? ""), sub: String(input.sub ?? ""), note: String(input.note ?? ""),
    project: String(input.project || "無特別專案"), invoice: String(input.invoice ?? ""), address: String(input.address ?? ""),
    report_excluded, report_amount, report_month, receivable_amount, receivable_key,
    created_at: old?.created_at ?? updated_at, updated_at,
  };
}

function putTransaction(handles, state, tx, old) {
  if (tx.type === "投資" || old?.type === "投資") {
    checkOversell(state, [...state.transactions.filter(row => row.uid !== tx.uid), tx]);
  }
  if (source(tx)) ensureReceivableAccount(handles.accounts, state);
  if (tx.type === "投資") {
    let seq = nextSeq(state.securities);
    let sort_order = nextOrder(state.securities);
    for (const ref of [tx.from_account, tx.to_account].filter(isSecurityRef)) {
      const ticker = securityTicker(ref).trim();
      if (state.securities.some(row => row.ticker === ticker)) continue;
      handles.securities.put({
        ticker, name: ticker, seq: seq++, sort_order: sort_order++, enabled: 1, market: "",
        currency: "", last_price: 0, fx_rate: 1, include_networth: 1, last_update: "", source: "",
      });
    }
  }
  handles.transactions.put(tx);
  return tx;
}

export function ensureReceivableAccount(accounts, state) {
  if (!state.accounts.some(row => row.name === RECEIVABLE_ACCOUNT_NAME)) {
    accounts.put({
      name: RECEIVABLE_ACCOUNT_NAME, seq: nextSeq(state.accounts), sort_order: nextOrder(state.accounts),
      account_type: "其他資產", nature: "資產", currency: BASE_CURRENCY, rate: 1, initial: 0,
      icon: "🤝", hidden: 0, credit_due_day: 0, credit_payment_account: "",
    });
  }
}

export function writeLedgerTransaction(handles, state, draft) {
  return putTransaction(handles, state, transactionRow(state, draft));
}

export function addTransaction(store, draft) {
  return store.commit(["transactions", "accounts", "securities"], (handles, state) => {
    const undo = lastDeletion.get(store);
    if (draft.uid && draft.uid === undo?.tx.uid) {
      if (Number(state.meta.local_revision) !== undo.revision) {
        throw new Error("帳本已變更，無法復原這筆刪除");
      }
      return putTransaction(handles, state, undo.tx);
    }
    return writeLedgerTransaction(handles, state, draft);
  });
}

export function updateTransaction(store, uid, patch) {
  return store.commit(["transactions", "accounts", "securities"], (handles, state) => {
    const old = findTx(state, uid);
    return putTransaction(handles, state, transactionRow(state, patch, old), old);
  });
}

export async function deleteTransaction(store, uid) {
  const tx = await store.commit(["transactions"], ({ transactions }, state) => {
    const old = findTx(state, uid);
    if (source(old) && linkedPayments(state, old.receivable_key).length) {
      throw new Error("這筆待收款已有收款紀錄，請先刪除收款紀錄後再刪除原交易。");
    }
    if (old.type === "投資") checkOversell(state, state.transactions.filter(tx => tx.uid !== uid));
    transactions.delete(uid);
    return old;
  });
  lastDeletion.set(store, { tx, revision: store.revision });
  return true;
}

export function setTransactionReportExcluded(store, uid, excluded) {
  return store.commit(["transactions"], ({ transactions }, state) => {
    const tx = { ...findTx(state, uid), report_excluded: excluded ? 1 : 0 };
    transactions.put(tx);
    return tx;
  });
}

export function addAccount(store, data) {
  return store.commit(["accounts"], ({ accounts }, state) => {
    const name = String(data.name ?? "").trim();
    if (!name) throw new Error("帳戶名稱不可空白");
    if (state.accounts.some(row => row.name.toLowerCase() === name.toLowerCase())) throw new Error("帳戶「" + name + "」已經存在");
    const account_type = String(data.account_type || data.type || "其他").trim();
    const nature = account_type === "信用卡" || account_type === "負債" ? "負債" : data.nature || "資產";
    if (!["資產", "負債"].includes(nature)) throw new Error("性質只能是「資產」或「負債」");
    const currency = String(data.currency || BASE_CURRENCY).trim().toUpperCase();
    const rate = currency === BASE_CURRENCY || data.rate == null || data.rate === "" ? 1 : parseNumber(data.rate);
    if (rate <= 0) throw new Error("外幣帳戶的匯率必須大於 0");
    let initial = validateAmount(data.initial, currency, { label: "初始餘額" });
    if (nature === "負債" && initial > 0) initial = -initial;
    const row = {
      seq: nextSeq(state.accounts), sort_order: nextOrder(state.accounts), name, account_type, nature, currency, rate,
      initial, icon: data.icon || accountTypeIcon(account_type), hidden: data.hidden ? 1 : 0,
      credit_due_day: 0, credit_payment_account: "",
    };
    accounts.put(row);
    return row;
  });
}

export function updateAccountOrderAndHidden(store, orderedNames, hiddenSet) {
  return store.commit(["accounts"], ({ accounts }, state) => {
    const nameMap = new Map(state.accounts.map(row => [row.name, row]));
    const hidden = new Set(hiddenSet);
    const systemIndex = state.accounts.findIndex(row => row.name === RECEIVABLE_ACCOUNT_NAME);
    if (systemIndex >= 0 && orderedNames.length === nameMap.size - 1 && !orderedNames.includes(RECEIVABLE_ACCOUNT_NAME)) {
      orderedNames = [...orderedNames];
      orderedNames.splice(systemIndex, 0, RECEIVABLE_ACCOUNT_NAME);
      if (state.accounts[systemIndex].hidden) hidden.add(RECEIVABLE_ACCOUNT_NAME);
    }
    if (orderedNames.length !== nameMap.size || new Set(orderedNames).size !== nameMap.size ||
        orderedNames.some(name => !nameMap.has(name))) {
      throw new Error("帳戶清單已變更，請重新開啟排序視窗再試。");
    }
    if ([...hidden].some(name => !nameMap.has(name))) throw new Error("隱藏帳戶資料不正確。");
    orderedNames.forEach((name, sort_order) => accounts.put({ ...nameMap.get(name), sort_order, hidden: hidden.has(name) ? 1 : 0 }));
    return orderedNames;
  });
}

export function setCreditCardSettings(store, name, dueDay, paymentAccount = "") {
  return store.commit(["accounts"], ({ accounts }, state) => {
    const card = state.accounts.find(row => row.name === name && row.account_type === "信用卡");
    if (!card) throw new Error("只能設定信用卡帳戶的還款資訊");
    const text = String(dueDay ?? "").trim();
    const credit_due_day = text === "未設定" ? 0 : Number(text);
    if (!Number.isInteger(credit_due_day) || credit_due_day < 0 || credit_due_day > 31) {
      throw new Error("還款日必須是 1～31");
    }
    const credit_payment_account = ["未指定", "依信用卡幣別（未指定）"].includes(paymentAccount) ? "" : paymentAccount;
    if (credit_payment_account && !state.accounts.some(row => row.name === credit_payment_account &&
        !row.hidden && row.nature !== "負債" && ["現金", "銀行", "存款"].includes(row.account_type))) {
      throw new Error("信用卡預設還款帳戶只能選擇現金／銀行／存款帳戶");
    }
    const settings = { credit_due_day, credit_payment_account };
    accounts.put({ ...card, ...settings });
    return settings;
  });
}

function decimalParts(value) {
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { coefficient: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
}

function scaledDecimal({ coefficient, places }, scale) {
  return coefficient * (10n ** BigInt(scale - places));
}

function fromScaled(value, scale) {
  return Number(value.toString() + "e-" + scale);
}

export function receivableStatusMap(state) {
  const sources = state.transactions.filter(source).sort(byDay);
  const linked = new Map();
  const legacy = [];
  const decimals = new Map();
  let scale = 0;
  function collect(value) {
    const parts = decimalParts(value);
    decimals.set(value, parts);
    scale = Math.max(scale, parts.places);
  }
  for (const tx of sources) {
    collect(tx.receivable_amount);
    collect(sourceRate(state, tx));
  }
  for (const tx of state.transactions) {
    if (!repayment(tx) || !(tx.out_amount > dust)) continue;
    collect(tx.out_amount);
    if (!tx.receivable_key) legacy.push(tx.out_amount);
    else {
      if (!linked.has(tx.receivable_key)) linked.set(tx.receivable_key, []);
      linked.get(tx.receivable_key).push(tx);
    }
  }
  // Keep both native money and FX as decimal integers through allocation.
  // A floating-point subtraction just below a half-cent would round differently from SQLite/Python.
  const unit = 10n ** BigInt(scale);
  const scaled = number => scaledDecimal(decimals.get(number), scale);
  let pool = legacy.reduce((sum, amount) => sum + scaled(amount) * unit, 0n);
  return Object.fromEntries(sources.map(tx => {
    const total = tx.receivable_amount;
    const currency = accountCurrency(state, tx.account);
    const rate = sourceRate(state, tx);
    const payments = (linked.get(tx.receivable_key) ?? []).sort(byDay);
    const linkedAmount = payments.reduce((sum, payment) => sum + scaled(payment.out_amount), 0n);
    const totalAmount = scaled(total);
    const rateUnits = scaled(rate);
    const totalTwd = totalAmount * rateUnits;
    const dueTwd = totalAmount > linkedAmount ? (totalAmount - linkedAmount) * rateUnits : 0n;
    const legacyTwd = dueTwd < pool ? dueTwd : pool;
    pool -= legacyTwd;
    const remainingTwd = dueTwd - legacyTwd;
    const receivedTwd = totalTwd - remainingTwd;
    const precision = currencyPrecision(currency);
    const denominator = rateUnits * unit;
    const extraPlaces = Math.max(30, denominator.toString().length - remainingTwd.toString().length + 20);
    let remaining = fromScaled((remainingTwd * 10n ** BigInt(extraPlaces)) / denominator, extraPlaces);
    if (precision !== null) {
      const numerator = remainingTwd * 10n ** BigInt(precision);
      const rounded = numerator / denominator + ((numerator % denominator) * 2n >= denominator ? 1n : 0n);
      remaining = fromScaled(rounded, precision);
    }
    return [tx.uid, {
      source: tx, uid: tx.uid, row: -tx.seq, key: tx.receivable_key || "", currency, rate, total,
      total_twd: fromScaled(totalTwd, scale * 2), linked_received: fromScaled(linkedAmount, scale),
      legacy_received: fromScaled(legacyTwd, scale * 2) / rate,
      received: fromScaled(receivedTwd, scale * 2) / rate, received_twd: fromScaled(receivedTwd, scale * 2),
      remaining, remaining_twd: remaining * rate, payments,
    }];
  }));
}

export async function recordReceivablePayment(store, sourceUid, {
  date = todayIso(), toAccount, amount = null, inAmount = null, fee = 0, note = "",
} = {}) {
  return store.commit(["transactions", "accounts"], ({ transactions, accounts }, state) => {
    const original = findTx(state, sourceUid);
    if (!source(original)) throw new Error("這筆交易沒有待收款");
    const status = receivableStatusMap(state)[sourceUid];
    if (status.remaining <= 0) throw new Error("這筆待收款已經收完");
    const tx_date = parseDateIso(date);
    if (!tx_date || tx_date < original.tx_date) throw new Error("收款日期無效或早於原交易日期");
    const to_account = String(toAccount ?? "").trim();
    const dest = state.accounts.find(row => row.name === to_account);
    if (!dest || dest.hidden || to_account === RECEIVABLE_ACCOUNT_NAME || isSecurityRef(to_account)
        || (dest.nature === "負債" && dest.account_type !== "信用卡")) {
      throw new Error("請選擇收款／退款入帳帳戶（可包含信用卡）");
    }
    const out_amount = amount == null ? status.remaining : validateAmount(amount, status.currency, { label: "本次收回待收款" });
    if (out_amount <= 0) throw new Error("本次收款金額必須大於 0");
    if (out_amount > status.remaining) throw new Error("本次收款不可大於剩餘待收款");
    const currency = accountCurrency(state, to_account);
    const in_amount = currency === status.currency ? out_amount : validateAmount(inAmount, currency, { label: "實際入帳金額" });
    if (in_amount <= 0) throw new Error("請輸入大於 0 的實際入帳金額");
    const paymentFee = fee == null || String(fee).trim() === "" ? 0 : parseNumber(fee);
    if (paymentFee < 0) throw new Error("手續費不可小於 0");
    const receivable_key = original.receivable_key || "r-" + newUid();
    const updated_at = timestamp();
    ensureReceivableAccount(accounts, state);
    if (!original.receivable_key) transactions.put({ ...original, receivable_key, updated_at });
    const description = [original.main, original.sub].filter(Boolean).join(" / ");
    const row = {
      seq: nextSeq(state.transactions), uid: newUid(), type: "轉帳", tx_date, account: "",
      from_account: RECEIVABLE_ACCOUNT_NAME, to_account, amount: 0, out_amount, in_amount,
      transfer_rate: in_amount / out_amount, fee: paymentFee, main: "", sub: "",
      note: note || ("收回待收款" + (description ? "｜" + description : "")),
      project: original.project || "無特別專案", invoice: "", address: "", report_amount: null, report_month: "",
      report_excluded: 0, receivable_amount: 0, receivable_key, created_at: updated_at, updated_at,
    };
    transactions.add(row);
    return row;
  });
}

function plainNumber(value) {
  const [significand, exponent] = String(value).split("e");
  if (exponent === undefined) return significand;
  const [whole, fraction = ""] = significand.split(".");
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  if (point <= 0) return "0." + "0".repeat(-point) + digits;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length);
  return digits.slice(0, point) + "." + digits.slice(point);
}

export function rawAmountTerms(tx) {
  return ["amount", "out_amount", "in_amount", "fee"].flatMap(key => {
    const value = Math.abs(Number(tx[key]));
    if (!Number.isFinite(value) || !value) return [];
    return Number.isInteger(value) ? [plainNumber(value)] : [plainNumber(value), value.toFixed(2)];
  });
}

export function searchHistory(state, filters = {}) {
  const {
    month = "全部", monthPinned = false, rangeStart = filters.start, rangeEnd = filters.end,
    type = "全部", account = "全部", needle = filters.query ?? filters.keyword ?? "",
    sort = "", reportContext = false, reportBasis = "歸屬月份", currency = null,
    mainCategory = "", subCategory = "",
  } = filters;
  const term = String(needle).trim().toLowerCase();
  const range = Boolean(rangeStart && rangeEnd);
  const searchingAllMonths = Boolean(term && !monthPinned && !range && !reportContext);
  const currencyFilter = currency === "NTD" ? BASE_CURRENCY : currency === "全部" || currency === "全部（折合 NTD）" ? null : currency;
  const selectedAccount = account && account !== "全部" ? account : null;
  const sources = new Map(state.transactions.filter(tx => source(tx) && tx.receivable_key).map(tx => [tx.receivable_key, tx]));
  const realized = reportContext ? computeFifoAnalysis(state).realizedByUid : null;
  const securities = new Map(state.securities.map(row => [row.ticker, row]));
  const displayName = name => isSecurityRef(name) ? securities.get(securityTicker(name))?.name || securityTicker(name) : name;
  const cashAccount = tx => (tx.type === "支出" || tx.type === "收入") ? tx.account
    : repayment(tx) && sources.has(tx.receivable_key) ? sources.get(tx.receivable_key).account
      : isSecurityRef(tx.from_account) ? tx.to_account : tx.from_account;
  const rows = [];
  for (const tx of [...state.transactions].sort((a, b) => a.seq - b.seq)) {
    const day = reportDate(tx, reportContext ? reportBasis : "實際收付");
    if (range ? day < rangeStart || day > rangeEnd : !searchingAllMonths && month && month !== "全部" && !day.startsWith(month)) continue;
    const cash = cashAccount(tx);
    if (currencyFilter && accountCurrency(state, cash) !== currencyFilter) continue;
    if (selectedAccount && ![tx.account, tx.from_account, tx.to_account].includes(selectedAccount)) continue;
    const anyType = !type || type === "全部";
    const entries = reportContext
      ? reportEntries(state, tx, realized, currency).filter(entry =>
          (anyType || entry[0] === type) &&
          (!mainCategory || entry[1] === mainCategory) &&
          (!subCategory || entry[2] === subCategory))
      : [];
    if (reportContext ? !entries.length : !anyType && tx.type !== type) continue;
    if (term) {
      const cross = tx.type === "轉帳" || tx.type === "投資";
      const displayAmount = cross
        ? [tx.from_account, tx.to_account].map((name, side) => {
          const amount = side ? tx.in_amount : tx.out_amount;
          return isSecurityRef(name) ? String(amount) + " 股" : formatMoney(amount, accountCurrency(state, name));
        }).join(" → ")
        : formatMoney(tx.amount, accountCurrency(state, cash));
      const searchable = [cross ? tx.type : tx.main, cross ? "" : tx.sub,
        tx.account, displayName(tx.from_account), displayName(tx.to_account), tx.note, displayAmount,
        tx.fee ? formatMoney(tx.fee, accountCurrency(state, repayment(tx) ? tx.from_account : cash)) : "",
        ...rawAmountTerms(tx)].join(" ").toLowerCase();
      if (!searchable.includes(term)) continue;
    }
    rows.push(reportContext ? { ...tx, _report_entries: entries } : tx);
  }
  const amount = tx => {
    const cash = cashAccount(tx);
    const single = tx.type === "收入" || tx.type === "支出";
    const value = single ? tx.amount : isSecurityRef(tx.from_account) ? tx.in_amount : tx.out_amount;
    const original = repayment(tx) && sources.get(tx.receivable_key);
    const rate = original ? sourceRate(state, original) : accountRate(state, cash);
    return Math.abs(value * rate / (currencyFilter ? accountRate(state, cash) : 1));
  };
  rows.sort((a, b) => {
    if (["日期排序：由舊到新", "date-asc", "oldest"].includes(sort)) return a.tx_date.localeCompare(b.tx_date) || b.seq - a.seq;
    if (["金額排序：由小到大", "amount-asc"].includes(sort)) return amount(a) - amount(b) || a.tx_date.localeCompare(b.tx_date);
    if (["金額排序：由大到小", "amount-desc"].includes(sort)) return amount(b) - amount(a) || b.tx_date.localeCompare(a.tx_date);
    return byDay(b, a);
  });
  return { rows, searchingAllMonths, totalCount: rows.length };
}

export function visibleAccounts(state) {
  return state.accounts.filter(row => !row.hidden);
}

export function accountTypeOrder(state) {
  return [...new Set(state.accounts.map(row => row.account_type || "其他"))];
}

export function categoriesFor(state, txType) {
  return [...new Set(state.categories.filter(row => row.tx_type === txType).map(row => row.main))];
}

export function subcategoriesFor(state, txType, main) {
  return state.categories.filter(row => row.tx_type === txType && row.main === main && row.sub).map(row => row.sub);
}

function categoryFields(type, main, sub) {
  const tx_type = String(type ?? "").trim();
  main = String(main ?? "").trim();
  sub = String(sub ?? "").trim();
  if (!["支出", "收入"].includes(tx_type)) throw new Error("分類類型只能是支出或收入");
  if (!main) throw new Error("主分類不可空白");
  if ([...main].length > 40 || [...sub].length > 40 || main.includes("\0") || sub.includes("\0")) {
    throw new Error("分類名稱無效，請輸入最多 40 個字");
  }
  return { tx_type, main, sub, key: [tx_type, main, sub].join("\0") };
}

export async function addCategory(store, txType, main, sub = "") {
  const fields = categoryFields(txType, main, sub);
  return store.commit(["categories"], ({ categories, meta }, state) => {
    const siblings = state.categories.filter(row => row.tx_type === fields.tx_type);
    const group = siblings.filter(row => row.main === fields.main);
    const hasMain = group.some(row => !row.sub);
    if (group.some(row => row.sub === fields.sub)) throw new Error("這個分類已存在");
    const main_order = group.length ? Math.min(...group.map(row => row.main_order))
      : siblings.reduce((max, row) => Math.max(max, row.main_order), -1) + 1;
    let seq = nextSeq(state.categories);
    if (fields.sub && !hasMain) {
      categories.add({ ...categoryFields(fields.tx_type, fields.main, ""), main_order, sub_order: 0, seq: seq++ });
    }
    const sub_order = fields.sub ? group.reduce((max, row) => Math.max(max, row.sub_order), 0) + 1 : 0;
    const row = { ...fields, main_order, sub_order, seq };
    categories.add(row);
    meta.put({ key: "category_catalog_initialized", value: "1" });
    return row;
  });
}

export async function deleteCategory(store, txType, main, sub = "") {
  const fields = categoryFields(txType, main, sub);
  return store.commit(["categories"], ({ categories, meta }, state) => {
    for (const row of state.categories) {
      if (row.tx_type === fields.tx_type && row.main === fields.main && (!fields.sub || fields.sub === row.sub)) {
        categories.delete(row.key);
      }
    }
    meta.put({ key: "category_catalog_initialized", value: "1" });
  });
}
