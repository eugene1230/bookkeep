import { BASE_CURRENCY, RECEIVABLE_ACCOUNT_NAME, monthBounds, normalizeAmount, parseDateIso,
  shiftDateIso, todayIso, validateAmount } from "./domain.js";
import { ensureReceivableAccount, writeLedgerTransaction } from "./ledger_engine.js";
import { accountCurrency, accountRate, computeBalances, transactionsBySeq } from "./reports_engine.js";

function shiftMonth(month, offset) {
  const date = new Date(month + "-01T00:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

function checkedDate(value) {
  const iso = parseDateIso(value);
  if (!iso) throw new Error("定期交易日期無效");
  return iso;
}

function clampedDay(month, day) {
  return month + "-" + String(Math.min(Math.max(1, day), Number(monthBounds(month)[1].slice(8)))).padStart(2, "0");
}

export function normalizeSemimonthlyDue(iso) {
  const day = checkedDate(iso);
  const month = day.slice(0, 7);
  return Number(day.slice(8)) <= 15 ? month + "-15" : monthBounds(month)[1];
}

export function advanceRecurringDate(iso, frequency, anchorDay = 0) {
  const day = checkedDate(iso);
  const month = day.slice(0, 7);
  if (frequency === "每週") return shiftDateIso(day, 7);
  if (frequency === "每2週") return normalizeSemimonthlyDue(day).endsWith("-15")
    ? monthBounds(month)[1] : shiftMonth(month, 1) + "-15";
  if (frequency === "每年") return clampedDay(shiftMonth(month, 12), Number(day.slice(8)));
  const anchor = Number(anchorDay);
  return clampedDay(shiftMonth(month, 1), anchor >= 1 && anchor <= 31 ? Math.trunc(anchor) : Number(day.slice(8)));
}

const due = row => row.frequency === "每2週" ? normalizeSemimonthlyDue(row.next_due) : checkedDate(row.next_due);
const byDue = (a, b) => a.next_due.localeCompare(b.next_due) || a.seq - b.seq;

export function pendingRecurring(state, today = todayIso()) {
  return state.recurring_transactions.filter(row => Number(row.active))
    .map(row => ({ ...row, next_due: due(row) })).filter(row => row.next_due <= today).sort(byDue);
}

function getRule(state, seq) {
  const row = state.recurring_transactions.find(rule => rule.seq === Number(seq));
  if (!row) throw new Error("找不到定期交易，可能已被刪除");
  return row;
}

function saveRule(handles, state, data, old) {
  const input = { ...old, ...data };
  const type = input.type || "支出";
  if (!["支出", "收入"].includes(type)) throw new Error("定期交易目前支援支出或收入");
  const frequency = input.frequency || "每月";
  if (!["每週", "每2週", "每月", "每年"].includes(frequency)) throw new Error("定期頻率不正確");
  const next_due = due({ ...input, frequency });
  const sameSchedule = old && frequency === old.frequency && next_due === due(old);
  const anchor_day = frequency === "每月" ? (sameSchedule && old.anchor_day) || Number(next_due.slice(8)) : 0;
  const account = String(input.account ?? "").trim();
  if (!state.accounts.some(row => row.name === account) || account === RECEIVABLE_ACCOUNT_NAME) throw new Error("請選擇一般付款／收款帳戶");
  const currency = accountCurrency(state, account);
  const amount = validateAmount(input.amount, currency);
  const fee = validateAmount(input.fee, currency, { label: "手續費" });
  if (amount <= 0) throw new Error("金額必須大於 0");
  if (fee < 0) throw new Error("手續費不可小於 0");
  const ordinary = old && !old.report_excluded && !old.receivable_amount &&
    (old.report_amount == null || old.report_amount === old.amount);
  const exclude = Boolean(Number(input.report_excluded));
  const report = ordinary && !Object.hasOwn(data, "report_amount") ? null : input.report_amount;
  const report_amount = exclude ? 0 : report == null || report === "" ? amount : validateAmount(report, currency);
  const receivable_amount = !exclude && type === "支出" ? validateAmount(input.receivable_amount, currency) : 0;
  if (report_amount < 0 || receivable_amount < 0 || report_amount + receivable_amount > amount + 1e-8) {
    throw new Error("報表計入金額與待收款合計不可超過交易金額");
  }
  const updated_at = new Date().toISOString();
  const row = {
    seq: old?.seq ?? state.recurring_transactions.reduce((max, item) => Math.max(max, item.seq), 0) + 1,
    name: String(input.name ?? "").trim(), type, main: String(input.main ?? ""), sub: String(input.sub ?? ""), account,
    amount, fee, note: String(input.note ?? ""), frequency, next_due, active: old?.active ?? 1,
    report_excluded: Number(exclude), report_amount, receivable_amount, anchor_day, updated_at,
    created_at: old?.created_at ?? updated_at,
  };
  if (receivable_amount > 1e-10) ensureReceivableAccount(handles.accounts, state);
  handles.recurring_transactions.put(row);
  return row;
}

export async function addRecurring(store, data) {
  return store.commit(["recurring_transactions", "accounts"], (handles, state) => saveRule(handles, state, data));
}

export async function updateRecurring(store, seq, patch) {
  return store.commit(["recurring_transactions", "accounts"], (handles, state) => saveRule(handles, state, patch, getRule(state, seq)));
}

export async function deleteRecurring(store, seq) {
  return store.commit(["recurring_transactions"], ({ recurring_transactions }) => {
    recurring_transactions.delete(Number(seq));
  });
}

export async function toggleRecurringActive(store, seq, active) {
  return store.commit(["recurring_transactions"], ({ recurring_transactions }, state) => {
    const row = { ...getRule(state, seq), active: Number(Boolean(active)), updated_at: new Date().toISOString() };
    recurring_transactions.put(row);
    return row;
  });
}

export async function confirmRecurringPayment(store, seq, { expectedNextDue, paymentDate, amount, fee, account, note } = {}) {
  const expected = checkedDate(expectedNextDue ?? due(getRule(store.state, seq)));
  return store.commit(["recurring_transactions", "transactions", "accounts"], (handles, state) => {
    const row = getRule(state, seq);
    const nextDue = due(row);
    if (!row.active) throw new Error("定期交易已刪除或停用，請重新整理");
    if (nextDue !== expected) throw new Error("這一期已處理或排程已變更，請重新整理後再確認");
    const tx_date = paymentDate == null ? nextDue : checkedDate(paymentDate);
    const savedAmount = amount ?? row.amount;
    const ordinary = !row.report_excluded && !row.receivable_amount && (row.report_amount == null || row.report_amount === row.amount);
    const tx = writeLedgerTransaction(handles, state, {
      type: row.type, tx_date, main: row.main, sub: row.sub, account: account ?? row.account,
      amount: savedAmount, fee: fee ?? row.fee, note: note ?? row.note, report_excluded: row.report_excluded,
      report_amount: ordinary ? savedAmount : row.report_amount, receivable_amount: row.receivable_amount,
      report_month: row.type === "支出" && paymentDate != null ? nextDue.slice(0, 7) : "",
    });
    const recurring = { ...row, next_due: advanceRecurringDate(nextDue, row.frequency, row.anchor_day), updated_at: new Date().toISOString() };
    handles.recurring_transactions.put(recurring);
    return { tx, recurring };
  });
}

function occurrences(state, end) {
  const rows = [];
  for (const row of state.recurring_transactions) {
    if (!Number(row.active)) continue;
    let day = due(row);
    for (let count = 0; day <= end && count < 400; count++) {
      rows.push({ ...row, next_due: due(row), due_date: day });
      day = advanceRecurringDate(day, row.frequency, row.anchor_day);
    }
  }
  return rows.sort((a, b) => a.due_date.localeCompare(b.due_date) || a.seq - b.seq);
}

const liquid = row => row.nature !== "負債" && ["現金", "銀行", "存款"].includes(row.account_type);
const cardSpend = row => row.type === "支出" ? row.amount + (row.fee ?? 0) : -Math.max(0, row.amount - (row.fee ?? 0));
const comparison = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function cardActivityByMonth(state, cards, recurring, today) {
  const byCard = new Map(cards.map(card => [card.name, { activity: new Map(), payments: new Map() }]));
  function add(card, date, spend, payment = 0) {
    const key = date.slice(0, 7);
    card.activity.set(key, (card.activity.get(key) ?? 0) + spend);
    card.payments.set(key, (card.payments.get(key) ?? 0) + payment);
  }
  if (!byCard.size) return byCard;
  for (const tx of transactionsBySeq(state)) {
    const date = tx.tx_date;
    if (!date || date > today) continue;
    if (tx.type === "支出" || tx.type === "收入") {
      const card = byCard.get(tx.account);
      if (!card) continue;
      const spend = cardSpend(tx);
      if (Math.abs(spend) > 1e-12) add(card, date, spend);
    } else if (tx.type === "轉帳" || tx.type === "投資") {
      const from = byCard.get(tx.from_account);
      const to = byCard.get(tx.to_account);
      const spend = (tx.out_amount ?? 0) + (tx.fee ?? 0);
      const payment = tx.in_amount ?? 0;
      if (from && from === to) {
        if (Math.abs(spend) > 1e-12 || payment > 1e-12) add(from, date, spend, payment);
      } else {
        if (from && Math.abs(spend) > 1e-12) add(from, date, spend);
        if (to && payment > 1e-12) add(to, date, 0, payment);
      }
    }
  }
  for (const row of recurring) {
    const card = byCard.get(row.account);
    if (card) add(card, row.due_date, cardSpend(row));
  }
  return byCard;
}

function cardBills(state, card, { activity, payments }, today, end, cashAccounts) {
  const lastMonth = shiftMonth(end.slice(0, 7), -1);
  const firstMonth = [...activity.keys(), lastMonth].sort()[0];
  let credit = Math.max(0, card.initial ?? 0);
  let legacy = Math.max(0, -(card.initial ?? 0));
  const bills = [];
  function applyPayment(value) {
    if (value <= 1e-12) return;
    const legacyApplied = Math.min(legacy, value);
    legacy -= legacyApplied;
    value -= legacyApplied;
    for (const bill of bills) {
      if (value <= 1e-12) break;
      const used = Math.min(bill.remaining, value);
      bill.remaining -= used;
      value -= used;
    }
    if (value > 1e-12) credit += value;
  }
  let month = firstMonth;
  for (let i = 0; i < 240 && month <= lastMonth; i++, month = shiftMonth(month, 1)) {
    applyPayment(payments.get(month) ?? 0);
    let uncovered = activity.get(month) ?? 0;
    if (uncovered < -1e-12) {
      applyPayment(-uncovered);
      continue;
    }
    const applied = Math.min(credit, Math.max(0, uncovered));
    credit -= applied;
    uncovered -= applied;
    if (uncovered > 1e-8) bills.push({
      due_date: clampedDay(shiftMonth(month, 1), card.credit_due_day),
      statement_year: Number(month.slice(0, 4)), statement_month: Number(month.slice(5)), remaining: uncovered,
    });
  }

  const payment_account = cashAccounts.has(card.credit_payment_account) ? card.credit_payment_account : "";
  const card_currency = accountCurrency(state, card.name);
  const currency = payment_account ? accountCurrency(state, payment_account) : card_currency;
  const rate = name => accountCurrency(state, name) === BASE_CURRENCY ? 1 : accountRate(state, name);
  function event(bill, card_amount) {
    const converted = currency === card_currency ? card_amount : card_amount * rate(card.name) / rate(payment_account);
    return { account: card.name, currency, card_currency, payment_account, due_date: bill.due_date,
      statement_year: bill.statement_year, statement_month: bill.statement_month, card_amount, amount: normalizeAmount(converted, currency) };
  }
  const open = bills.filter(bill => bill.remaining > 1e-8);
  const overdue = open.filter(bill => bill.due_date < today);
  const result = open.filter(bill => bill.due_date >= today && bill.due_date <= end).map(bill => ({
    ...event(bill, bill.remaining), kind: "credit_card", label: card.name + " " + bill.statement_month + "月帳單",
  }));
  if (overdue.length) result.unshift({
    ...event(overdue.at(-1), overdue.reduce((sum, bill) => sum + bill.remaining, 0)),
    kind: "credit_card_overdue", due_date: today, original_due_date: overdue[0].due_date,
    overdue_count: overdue.length, label: card.name + " 已到期帳單",
  });
  return result;
}

export function futureCashflowByCurrency(state, days = 30, today = todayIso()) {
  today = checkedDate(today);
  const end = shiftDateIso(today, Math.trunc(days));
  const recurring = occurrences(state, end);
  const cashAccounts = new Set(state.accounts.filter(liquid).map(row => row.name));
  const balances = computeBalances(state);
  const totals = new Map([["TWD", 0], ["USD", 0]]);
  const eventsByCurrency = new Map();
  function addEvent(currency, date, delta, item) {
    if (!totals.has(currency)) totals.set(currency, 0);
    if (!eventsByCurrency.has(currency)) eventsByCurrency.set(currency, []);
    eventsByCurrency.get(currency).push({ ...item, date, delta, item });
  }
  for (const name of cashAccounts) {
    const currency = accountCurrency(state, name);
    totals.set(currency, (totals.get(currency) ?? 0) + (balances[name] ?? 0));
  }
  for (const row of recurring) {
    if (!cashAccounts.has(row.account)) continue;
    const delta = row.type === "收入" ? row.amount - (row.fee ?? 0) : -cardSpend(row);
    addEvent(accountCurrency(state, row.account), row.due_date < today ? today : row.due_date, delta, row);
  }
  const cards = state.accounts.filter(row => row.account_type === "信用卡" && row.credit_due_day > 0);
  const cardActivity = cardActivityByMonth(state, cards, recurring, today);
  const bills = cards.flatMap(card => cardBills(state, card, cardActivity.get(card.name), today, end, cashAccounts))
    .sort((a, b) => comparison(a.due_date, b.due_date) || comparison(a.account, b.account)
      || a.statement_year - b.statement_year || a.statement_month - b.statement_month);
  for (const bill of bills) addEvent(bill.currency, bill.due_date, -bill.amount, bill);

  return Object.fromEntries([...totals.keys()].sort().map(currency => {
    const current = totals.get(currency);
    const events = (eventsByCurrency.get(currency) ?? []).sort((a, b) => comparison(a.date, b.date));
    const daily = new Map();
    let income = 0;
    let expense = 0;
    for (const { date, delta } of events) {
      daily.set(date, (daily.get(date) ?? 0) + delta);
      if (delta >= 0) income += delta;
      else expense -= delta;
    }
    let running = current;
    const points = [];
    for (let day = today; day <= end; day = shiftDateIso(day, 1)) {
      running += daily.get(day) ?? 0;
      points.push({ date: day, value: running });
    }
    return [currency, { currency, current, income, expense, projected: running, points, events }];
  }));
}
