import { BASE_CURRENCY, RECEIVABLE_ACCOUNT_NAME, monthBounds, shiftDateIso } from "./domain.js";
import { computeFifoAnalysis, investmentSummary, isSecurityRef } from "./investment_engine.js";

const accountIndex = new WeakMap();
const txSeqIndex = new WeakMap();
const balancesCache = new WeakMap();

function accountMap(state) {
  let map = accountIndex.get(state);
  if (!map) {
    map = new Map(state.accounts.map(row => [row.name, row]));
    accountIndex.set(state, map);
  }
  return map;
}

export function transactionsBySeq(state) {
  let sorted = txSeqIndex.get(state);
  if (!sorted) {
    sorted = Object.freeze([...state.transactions].sort((a, b) => a.seq - b.seq));
    txSeqIndex.set(state, sorted);
  }
  return sorted;
}

export function accountRate(state, accountName) {
  return accountMap(state).get(accountName)?.rate || 1;
}

export function accountCurrency(state, accountName) {
  return (accountMap(state).get(accountName)?.currency || BASE_CURRENCY).trim().toUpperCase();
}

const sourceIndex = new WeakMap();

function receivableSource(state, tx) {
  if (!sourceIndex.has(state)) {
    const sources = state.transactions
      .filter(row => row.type === "支出" && row.receivable_key && row.receivable_amount > 1e-10)
      .sort((a, b) => a.seq - b.seq);
    sourceIndex.set(state, new Map(sources.map(row => [row.receivable_key, row])));
  }
  return sourceIndex.get(state).get(tx.receivable_key);
}

function receivableRate(state, tx) {
  return accountCurrency(state, tx.account) === BASE_CURRENCY ? 1 : accountRate(state, tx.account);
}

export function computeBalances(state) {
  const cached = balancesCache.get(state);
  if (cached) return { ...cached };
  const balances = new Map(state.accounts.map(row => [row.name, row.initial ?? 0]));
  const adjustments = (name, amount) => balances.set(name, (balances.get(name) ?? 0) + amount);
  // Desktop accumulates SQLite history in row order.
  for (const tx of transactionsBySeq(state)) {
    const fee = tx.fee ?? 0;
    if (tx.type === "收入" || tx.type === "支出") {
      if (tx.account) adjustments(tx.account, (tx.type === "收入" ? tx.amount : -tx.amount) - fee);
      if (tx.type === "支出" && tx.receivable_amount > 1e-10) {
        adjustments(RECEIVABLE_ACCOUNT_NAME, tx.receivable_amount * receivableRate(state, tx));
      }
    } else if (tx.type === "轉帳") {
      const source = tx.from_account === RECEIVABLE_ACCOUNT_NAME ? receivableSource(state, tx) : null;
      if (tx.from_account) adjustments(tx.from_account, -(tx.out_amount ?? 0) * (source ? receivableRate(state, source) : 1) - fee);
      if (tx.to_account) adjustments(tx.to_account, tx.in_amount ?? 0);
    } else if (tx.type === "投資") {
      if (tx.from_account && !isSecurityRef(tx.from_account)) adjustments(tx.from_account, -(tx.out_amount ?? 0) - fee);
      if (tx.to_account && !isSecurityRef(tx.to_account)) adjustments(tx.to_account, (tx.in_amount ?? 0) - fee);
    }
  }
  const result = Object.fromEntries(balances);
  balancesCache.set(state, result);
  return { ...result };
}

function cardCredits(state, balances) {
  const rows = state.accounts.filter(row => row.account_type === "信用卡" && balances[row.name] > 1e-10)
    .map(row => ({
      account: row.name, currency: accountCurrency(state, row.name),
      amount: balances[row.name], amount_twd: balances[row.name] * (row.rate || 1),
    }))
    .filter(row => row.amount_twd > 1e-10);
  return { total_twd: rows.reduce((sum, row) => sum + row.amount_twd, 0), rows };
}

export function creditCardCreditSummary(state) {
  return cardCredits(state, computeBalances(state));
}

export function computeNetWorthSummary(state) {
  const balances = computeBalances(state);
  const accounts = new Map(state.accounts.map(row => [row.name, row]));
  const investmentMarketValueTwd = investmentSummary(state).market_value_twd;
  let assets = 0;
  let liabilities = 0;
  for (const [name, balance] of Object.entries(balances)) {
    const row = accounts.get(name);
    const value = balance * (row?.rate ?? 1);
    if ((row?.nature === "負債" || row?.account_type === "信用卡") && value < 0) liabilities -= value;
    else assets += value;
  }
  assets += investmentMarketValueTwd;
  return {
    assets, liabilities, net: assets - liabilities, investmentMarketValueTwd, balances,
    cardCreditTwd: cardCredits(state, balances).total_twd,
  };
}

export function assetAllocation(state) {
  const balances = computeBalances(state);
  const grouped = new Map();
  for (const row of state.accounts) {
    if (row.account_type === "信用卡" || row.nature === "負債") continue;
    const value = balances[row.name] * (row.rate ?? 1);
    if (value <= 1e-8) continue;
    const name = row.name === RECEIVABLE_ACCOUNT_NAME ? row.name : row.account_type || "其他資產";
    grouped.set(name, (grouped.get(name) ?? 0) + value);
  }
  const investment = investmentSummary(state).market_value_twd;
  if (investment > 1e-8) grouped.set("投資", (grouped.get("投資") ?? 0) + investment);
  return [...grouped].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value);
}

export function reportDate(tx, basis = "歸屬月份") {
  return basis === "歸屬月份" && tx.type === "支出" && tx.report_month ? tx.report_month + "-01" : tx.tx_date;
}

export function reportMonths(state, basis = "歸屬月份") {
  return [...new Set(state.transactions.map(tx => reportDate(tx, basis)?.slice(0, 7)).filter(Boolean))].sort().reverse();
}

export function reportYears(state, basis = "歸屬月份") {
  return [...new Set(reportMonths(state, basis).map(month => month.slice(0, 4)))];
}

function selectedCurrency(currency) {
  if (!currency || currency === "全部" || currency === "全部（折合 NTD）") return null;
  return currency === "NTD" ? BASE_CURRENCY : currency;
}

function cashAccount(state, tx) {
  if (tx.type === "收入" || tx.type === "支出") return tx.account;
  if (tx.from_account === RECEIVABLE_ACCOUNT_NAME) {
    const source = receivableSource(state, tx);
    if (source) return source.account;
  }
  return isSecurityRef(tx.from_account) ? tx.to_account : tx.from_account;
}

export function reportEntries(state, tx, realizedByUid, currency = null) {
  if (tx.report_excluded) return [];
  const cur = selectedCurrency(currency);
  const cash = cashAccount(state, tx);
  if (cur && accountCurrency(state, cash) !== cur) return [];
  const divisor = cur ? accountRate(state, cash) : 1;
  const main = tx.main || "未分類";
  const sub = tx.sub || "未分類";
  const principal = (tx.report_amount ?? tx.amount ?? 0) * accountRate(state, tx.account);
  const feeAccount = tx.type === "轉帳" ? tx.from_account : cash;
  const fee = (tx.fee ?? 0) * accountRate(state, feeAccount);
  const entries = [];
  if (tx.type === "收入") {
    const net = principal - fee;
    entries.push(net >= 0 ? ["收入", main, sub, net] : ["支出", "手續費", "收入手續費", -net]);
  } else {
    if (tx.type === "支出") entries.push(["支出", main, sub, principal]);
    if (fee) entries.push(["支出", "手續費", tx.type + "手續費", fee]);
    const realized = tx.type === "投資" && realizedByUid?.[tx.uid];
    if (realized) {
      const pnl = cur ? realized.pnl_native * divisor : realized.pnl_twd;
      entries.push(pnl >= 0
        ? ["收入", "投資已實現獲利", realized.ticker || "投資", pnl]
        : ["支出", "投資已實現虧損", realized.ticker || "投資", -pnl]);
    }
  }
  return entries.filter(entry => entry[3] > 0).map(([type, category, child, amount]) => [type, category, child, amount / divisor]);
}

function* periodEntries(state, startIso, endIso, basis, currency) {
  const { realizedByUid } = computeFifoAnalysis(state);
  for (const tx of [...state.transactions].sort((a, b) => a.seq - b.seq)) {
    const day = reportDate(tx, basis);
    if (day && startIso <= day && day <= endIso) yield* reportEntries(state, tx, realizedByUid, currency);
  }
}

export function periodSummary(state, startIso, endIso, basis = "實際收付", currency = null) {
  let income = 0;
  let expense = 0;
  for (const [type, , , amount] of periodEntries(state, startIso, endIso, basis, currency)) {
    if (type === "收入") income += amount;
    else expense += amount;
  }
  return { income, expense, balance: income - expense };
}

export function categoryBreakdown(state, txType, periodMode, periodValue, basis = "歸屬月份", currency = null, drillMain = "") {
  if (!periodValue) return { total: 0, items: [] };
  const [start, end] = periodMode === "月" || periodMode === "month"
    ? monthBounds(periodValue) : [periodValue + "-01-01", periodValue + "-12-31"];
  const grouped = new Map();
  for (const [type, main, sub, amount] of periodEntries(state, start, end, basis, currency)) {
    if (type !== txType || (drillMain && main !== drillMain)) continue;
    const name = drillMain ? sub : main;
    grouped.set(name, (grouped.get(name) ?? 0) + amount);
  }
  const total = [...grouped.values()].reduce((sum, value) => sum + value, 0);
  const items = [...grouped].map(([name, value]) => ({ name, value, pct: value / total * 100 }))
    .sort((a, b) => b.value - a.value);
  return { total, items };
}

export function cashflowSeries(state, metric, granularity, periodValue, basis = "實際收付", currency = null) {
  if (!periodValue) return [];
  const daily = granularity === "日";
  const [start, end] = daily ? monthBounds(periodValue) : [periodValue + "-01-01", periodValue + "-12-31"];
  if (!start || !end) return [];
  const buckets = Array.from({ length: daily ? Number(end.slice(8)) : 12 }, () => ({ income: 0, expense: 0 }));
  const { realizedByUid } = computeFifoAnalysis(state);
  for (const tx of [...state.transactions].sort((a, b) => a.seq - b.seq)) {
    const day = reportDate(tx, basis);
    if (!day || day < start || day > end) continue;
    const bucket = buckets[Number(day.slice(daily ? 8 : 5, daily ? 10 : 7)) - 1];
    for (const [type, , , value] of reportEntries(state, tx, realizedByUid, currency)) {
      if (type === "收入") bucket.income += value;
      else bucket.expense += value;
    }
  }
  return buckets.map(({ income, expense }, index) => {
    const label = index + 1;
    const from = daily ? shiftDateIso(start, index) : null;
    const bounds = daily ? [from, from] : monthBounds(periodValue + "-" + String(label).padStart(2, "0"));
    return {
      start: bounds[0], end: bounds[1], label: label + (daily ? "日" : "月"),
      value: metric === "收入" ? income : metric === "支出" ? expense : income - expense,
    };
  });
}
