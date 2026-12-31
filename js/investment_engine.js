import { BASE_CURRENCY, RECEIVABLE_ACCOUNT_NAME, monthBounds, parseDateIso, parseNumber, shiftDateIso, todayIso } from "./domain.js";
import { accountCurrency, accountRate } from "./reports_engine.js";

const dust = 1e-10;
const fifoCache = new WeakMap();

export function isSecurityRef(ref) {
  return String(ref ?? "").startsWith("SEC:");
}

export function securityTicker(ref) {
  return isSecurityRef(ref) ? String(ref).slice(4) : String(ref ?? "");
}

export function securityRef(ticker) {
  return "SEC:" + String(ticker).trim();
}

function currencyRate(state, currency) {
  if (currency === BASE_CURRENCY) return 1;
  let latest;
  for (const row of state.market_history) {
    if (row.type.toUpperCase() === "FX" && row.code.toUpperCase() === currency
        && row.quote.toUpperCase() === BASE_CURRENCY && row.value > 0
        && (!latest || row.record_date > latest.record_date
          || (row.record_date === latest.record_date && row.seq > latest.seq))) latest = row;
  }
  return latest?.value ?? state.accounts.find(a => a.currency.toUpperCase() === currency && a.rate > 0)?.rate ?? 1;
}

export function computeFifoAnalysis(state) {
  const cached = fifoCache.get(state);
  if (cached) return cached;
  const positions = new Map();
  const realizedByUid = Object.create(null);
  const targets = new Set(state.securities.map(row => row.ticker));
  const investments = state.transactions.filter(tx => tx.type === "投資");
  for (const tx of [...investments].sort((a, b) => a.seq - b.seq)) {
    for (const ref of [tx.from_account, tx.to_account]) {
      if (isSecurityRef(ref)) targets.add(securityTicker(ref).trim());
    }
  }
  investments.sort((a, b) => a.tx_date.localeCompare(b.tx_date) || a.seq - b.seq);
  for (const tx of investments) {
    const buying = isSecurityRef(tx.to_account);
    if (isSecurityRef(tx.from_account) === buying) continue;
    const ticker = securityTicker(buying ? tx.to_account : tx.from_account).trim();
    if (!ticker) continue;
    if (!positions.has(ticker)) positions.set(ticker, { lots: [], first: 0 });
    const position = positions.get(ticker);
    const cash = buying ? tx.from_account : tx.to_account;
    const rate = accountRate(state, cash);
    const currency = accountCurrency(state, cash);
    if (buying) {
      if (tx.in_amount > 0) {
        position.lots.push({
          buy_date: tx.tx_date, buy_row: -tx.seq, buy_uid: tx.uid,
          buy_currency: currency, buy_rate: rate, shares: tx.in_amount,
          principal_twd: (tx.out_amount ?? 0) * rate, buy_fee_twd: (tx.fee ?? 0) * rate,
        });
      }
      continue;
    }
    const shares = tx.out_amount ?? 0;
    let remaining = shares;
    let principal = 0;
    let principalNative = 0;
    let buyFee = 0;
    while (remaining > dust && position.first < position.lots.length) {
      const lot = position.lots[position.first];
      if (lot.shares <= dust) {
        position.first++;
        continue;
      }
      const take = Math.min(remaining, lot.shares);
      const fraction = take / lot.shares;
      const principalPiece = lot.principal_twd * fraction;
      const feePiece = lot.buy_fee_twd * fraction;
      principal += principalPiece;
      principalNative += principalPiece / (lot.buy_currency === currency ? lot.buy_rate : rate);
      buyFee += feePiece;
      lot.shares -= take;
      lot.principal_twd -= principalPiece;
      lot.buy_fee_twd -= feePiece;
      remaining -= take;
      if (lot.shares <= dust) position.first++;
    }
    const proceeds = (tx.in_amount ?? 0) * rate;
    realizedByUid[tx.uid] = {
      ticker, shares_sold: shares - remaining, unmatched_shares: remaining, proceeds_twd: proceeds,
      principal_cost_twd: principal, allocated_buy_fee_twd: buyFee,
      pnl_twd: proceeds - principal, pnl_native: (tx.in_amount ?? 0) - principalNative,
    };
  }

  const metadata = new Map(state.securities.map(row => [row.ticker, row]));
  const holdings = [];
  for (const ticker of targets) {
    const security = metadata.get(ticker) ?? {};
    if (security.enabled === 0 || security.enabled === false) continue;
    const position = positions.get(ticker);
    if (!position) continue;
    const lots = position.lots.slice(position.first).filter(lot => lot.shares > dust);
    const shares = lots.reduce((sum, lot) => sum + lot.shares, 0);
    if (shares <= dust) continue;
    const currency = security.currency || BASE_CURRENCY;
    const fx = currencyRate(state, currency.toUpperCase());
    const lastPrice = security.last_price ?? 0;
    const cost = lots.reduce((sum, lot) => sum + lot.principal_twd + lot.buy_fee_twd, 0);
    const marketNative = shares * lastPrice;
    const marketTwd = marketNative * fx;
    const pnl = marketTwd - cost;
    holdings.push({
      row: security.seq ?? null, enabled: true, ticker, name: security.name || ticker,
      market: security.market || "", currency, shares, fx_rate: fx, last_price: lastPrice,
      avg_cost: cost / shares / fx, avg_cost_twd: cost / shares,
      total_cost_native: cost / fx, total_cost_twd: cost,
      market_value_native: marketNative, market_value_twd: marketTwd,
      pnl_native: pnl / fx, pnl_twd: pnl, return_pct: cost ? pnl / cost * 100 : 0,
      include_networth: Boolean(security.include_networth ?? true),
      last_update: security.last_update ?? null, source: security.source ?? "",
      lots: lots.map(lot => {
        const lotCost = lot.principal_twd + lot.buy_fee_twd;
        return {
          buy_date: lot.buy_date, buy_row: lot.buy_row, buy_uid: lot.buy_uid, shares: lot.shares,
          total_cost_twd: lotCost, principal_twd: lot.principal_twd, buy_fee_twd: lot.buy_fee_twd,
          avg_cost: lotCost / lot.shares / fx,
        };
      }),
    });
  }
  let market = 0;
  let cost = 0;
  for (const row of holdings) {
    if (!row.include_networth) continue;
    market += row.market_value_twd;
    cost += row.total_cost_twd;
  }
  const pnl = market - cost;
  const summary = {
    market_value_twd: market, total_cost_twd: cost, pnl_twd: pnl,
    return_pct: cost ? pnl / cost * 100 : 0, rows: holdings,
  };
  for (const row of holdings) {
    for (const lot of row.lots) Object.freeze(lot);
    Object.freeze(row.lots);
    Object.freeze(row);
  }
  for (const row of Object.values(realizedByUid)) Object.freeze(row);
  const analysis = Object.freeze({
    holdings: Object.freeze(holdings),
    realizedByUid: Object.freeze(realizedByUid),
    summary: Object.freeze(summary),
  });
  fifoCache.set(state, analysis);
  return analysis;
}

export function investmentSummary(state) {
  return computeFifoAnalysis(state).summary;
}

export function holdingAllocation(state) {
  return investmentSummary(state).rows
    .filter(row => row.include_networth && row.market_value_twd > 1e-8)
    .map(row => ({ name: row.ticker, value: row.market_value_twd }))
    .sort((a, b) => b.value - a.value);
}

function moveMonth(month, offset = 1) {
  const day = new Date(month + "-01T00:00:00Z");
  day.setUTCMonth(day.getUTCMonth() + offset);
  return day.toISOString().slice(0, 7);
}

function growthTargets(mode, earliest, today) {
  const targets = new Map();
  const add = (date, highlight = false) => {
    if (date >= earliest && date <= today) targets.set(date, Boolean(targets.get(date) || highlight));
  };
  if (mode === "日") {
    const start = [earliest, shiftDateIso(today, -29)].sort().at(-1);
    for (let date = start; date <= today; date = shiftDateIso(date, 1)) add(date);
  } else if (mode === "月") {
    const first = moveMonth(today.slice(0, 7), -11);
    const start = [earliest, first + "-01"].sort().at(-1);
    for (let date = start; date <= today; date = shiftDateIso(date, 7)) add(date);
    for (let i = 0; i < 12; i++) add(monthBounds(moveMonth(first, i))[1], true);
    add(today);
  } else {
    for (let month = earliest.slice(0, 7); month <= today.slice(0, 7); month = moveMonth(month)) {
      add(monthBounds(month)[1], month.endsWith("-12"));
    }
    add(today, today.endsWith("-12-31"));
  }
  return [...targets].sort(([a], [b]) => a.localeCompare(b));
}

function portfolioRows(state) {
  return state.market_history.filter(row => row.type.toUpperCase() === "PORTFOLIO" && row.code.toUpperCase() === "TOTAL")
    .sort((a, b) => a.record_date.localeCompare(b.record_date) || a.seq - b.seq);
}

function growthPoints(rows, targets, extra = () => 0) {
  let index = 0;
  let portfolio = 0;
  return targets.map(([date, highlight]) => {
    while (index < rows.length && rows[index].record_date <= date) portfolio = rows[index++].value;
    return { date, highlight, value: extra(date) + portfolio };
  });
}

export function assetGrowth(state, mode = "月") {
  const today = todayIso();
  const portfolio = portfolioRows(state);
  const transactions = state.transactions.filter(tx => tx.tx_date)
    .sort((a, b) => a.tx_date.localeCompare(b.tx_date) || a.seq - b.seq);
  const earliest = [today, portfolio[0]?.record_date, transactions[0]?.tx_date].filter(Boolean).sort()[0];
  const balances = new Map(state.accounts.map(row => [row.name, row.initial ?? 0]));
  const rates = new Map(state.accounts.map(row => [row.name, row.rate || 1]));
  const rate = name => rates.get(name) ?? 1;
  const receivableRate = name => accountCurrency(state, name) === BASE_CURRENCY ? 1 : rate(name);
  const sources = new Map([...transactions].sort((a, b) => a.seq - b.seq)
    .filter(tx => tx.type === "支出" && tx.receivable_amount > dust && tx.receivable_key)
    .map(tx => [tx.receivable_key, tx.account]));
  const adjust = (name, delta) => {
    if (name) balances.set(name, (balances.get(name) ?? 0) + delta);
  };
  let index = 0;
  return growthPoints(portfolio, growthTargets(mode, earliest, today), day => {
    while (index < transactions.length && transactions[index].tx_date <= day) {
      const tx = transactions[index++];
      const fee = tx.fee ?? 0;
      if (tx.type === "收入" || tx.type === "支出") {
        adjust(tx.account, (tx.type === "收入" ? tx.amount : -tx.amount) - fee);
        if (tx.type === "支出" && tx.receivable_amount > dust) {
          adjust(RECEIVABLE_ACCOUNT_NAME, tx.receivable_amount * receivableRate(tx.account));
        }
      } else if (tx.type === "轉帳") {
        const account = tx.from_account === RECEIVABLE_ACCOUNT_NAME && sources.get(tx.receivable_key);
        adjust(tx.from_account, -(tx.out_amount ?? 0) * (account ? receivableRate(account) : 1) - fee);
        adjust(tx.to_account, tx.in_amount ?? 0);
      } else if (tx.type === "投資") {
        if (!isSecurityRef(tx.from_account)) adjust(tx.from_account, -(tx.out_amount ?? 0) - fee);
        if (!isSecurityRef(tx.to_account)) adjust(tx.to_account, (tx.in_amount ?? 0) - fee);
      }
    }
    let value = 0;
    for (const [name, balance] of balances) value += balance * rate(name);
    return value;
  });
}

export function investmentGrowth(state, mode = "月") {
  const today = todayIso();
  const rows = portfolioRows(state);
  if (!rows.length) {
    const value = investmentSummary(state).market_value_twd;
    return value > 0 ? [{ date: today, value, highlight: false }] : [];
  }
  const earliest = rows[0].record_date < today ? rows[0].record_date : today;
  return growthPoints(rows, growthTargets(mode, earliest, today));
}

function nextMarketSeq(rows) {
  return rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
}

function blankSecurity(ticker, seq, sort_order) {
  return { ticker, seq, sort_order, enabled: 1, name: ticker, market: "", currency: "", last_price: 0,
    fx_rate: 1, include_networth: 1, last_update: null, source: "" };
}

export async function setSecurityOrder(store, orderedTickers) {
  return store.commit(["securities"], ({ securities }, state) => {
    const metadata = new Map(state.securities.map(row => [row.ticker, row]));
    const targets = new Set(metadata.keys());
    for (const tx of state.transactions) {
      if (tx.type !== "投資") continue;
      for (const ref of [tx.from_account, tx.to_account]) {
        if (isSecurityRef(ref) && securityTicker(ref).trim()) targets.add(securityTicker(ref).trim());
      }
    }
    const tickers = orderedTickers.map(ticker => String(ticker).trim());
    if (targets.size !== tickers.length || new Set(tickers).size !== targets.size || tickers.some(ticker => !targets.has(ticker))) {
      throw new Error("股票清單已變更，請重新開啟排序視窗再試。");
    }
    let seq = nextMarketSeq(state.securities);
    tickers.forEach((ticker, sort_order) => {
      const row = metadata.get(ticker);
      securities.put(row ? { ...row, sort_order } : blankSecurity(ticker, seq++, sort_order));
    });
    return tickers;
  });
}

function upsertQuotes(store, history) {
  const rows = [...history];
  const key = row => [row.record_date, row.type, row.code, row.quote].join("\0");
  const positions = new Map(rows.map((row, index) => [key(row), index]));
  let seq = nextMarketSeq(history);
  const put = (quote) => {
    const target = key(quote);
    const index = positions.get(target) ?? rows.length;
    const row = { ...quote, seq: rows[index]?.seq ?? seq++ };
    positions.set(target, index);
    rows[index] = row;
    store.put(row);
    return true;
  };
  return {
    rows,
    put,
    putIfChanged(quote, eps = 1e-9) {
      const existing = rows[positions.get(key(quote))];
      if (existing && Math.abs((existing.value ?? 0) - (quote.value ?? 0)) <= eps
          && Math.abs((existing.cost_twd ?? 0) - (quote.cost_twd ?? 0)) <= eps) {
        return false;
      }
      return put(quote);
    },
  };
}

function savePortfolio(state, quotes, date, now, { ifChanged = false } = {}) {
  const valuation = investmentSummary({ ...state, market_history: quotes.rows });
  const sources = [...new Set(valuation.rows.filter(row => row.include_networth && row.source).map(row => row.source))];
  const row = { record_date: date, type: "PORTFOLIO", code: "TOTAL", quote: BASE_CURRENCY, value: valuation.market_value_twd,
    cost_twd: valuation.total_cost_twd, source: sources.join(" | ").slice(0, 3000), updated_at: now };
  return ifChanged ? quotes.putIfChanged(row, 1e-6) : quotes.put(row);
}

function firstMissingPortfolioDate(rows, minDate, endDate) {
  if (!minDate || !endDate || endDate < minDate) return "";
  const existing = new Set();
  for (const r of rows) {
    if (r.type.toUpperCase() === "PORTFOLIO" && r.code.toUpperCase() === "TOTAL"
        && r.record_date >= minDate && r.record_date <= endDate) {
      existing.add(r.record_date);
    }
  }
  for (let d = minDate; d <= endDate; d = shiftDateIso(d, 1)) {
    if (!existing.has(d)) return d;
  }
  return "";
}

function earliestPortfolioFloor(state) {
  let floor = "";
  for (const tx of state.transactions) {
    if (tx.type === "投資" && tx.tx_date && (!floor || tx.tx_date < floor)) floor = tx.tx_date;
  }
  for (const row of state.market_history) {
    if (row.type.toUpperCase() === "PORTFOLIO" && row.code.toUpperCase() === "TOTAL"
        && row.record_date && (!floor || row.record_date < floor)) {
      floor = row.record_date;
    }
  }
  return floor;
}

function rebuildPortfolioSnapshots(state, quotes, startDate, endDate, now) {
  if (!startDate || !endDate || endDate < startDate) return { count: 0, missingTickers: [], missingCurrencies: [] };
  const floor = earliestPortfolioFloor(state);
  if (floor && startDate < floor) startDate = floor;
  if (endDate < startDate) return { count: 0, missingTickers: [], missingCurrencies: [] };

  const securities = new Map();
  for (const row of state.securities) {
    const key = String(row.ticker || "").trim().toUpperCase();
    if (!key) continue;
    securities.set(key, {
      ticker: String(row.ticker || "").trim(),
      currency: String(row.currency || BASE_CURRENCY).trim().toUpperCase() || BASE_CURRENCY,
      include: row.include_networth !== 0 && row.include_networth !== false,
      enabled: row.enabled !== 0 && row.enabled !== false,
    });
  }
  const stockByDay = new Map();
  const fxByDay = new Map();
  const sortedHistory = [...quotes.rows].sort((a, b) => a.record_date.localeCompare(b.record_date) || a.seq - b.seq);
  for (const row of sortedHistory) {
    if (!row.record_date || row.record_date > endDate || !(row.value > 0)) continue;
    const type = row.type.toUpperCase();
    if (type === "STOCK") {
      const key = String(row.code || "").trim().toUpperCase();
      if (!key) continue;
      if (!stockByDay.has(row.record_date)) stockByDay.set(row.record_date, []);
      stockByDay.get(row.record_date).push([key, row.value]);
    } else if (type === "FX" && row.quote.toUpperCase() === BASE_CURRENCY) {
      if (!fxByDay.has(row.record_date)) fxByDay.set(row.record_date, []);
      fxByDay.get(row.record_date).push([row.code.toUpperCase(), row.value]);
    }
  }
  const txByDay = new Map();
  const investments = state.transactions
    .filter(tx => tx.type === "投資" && tx.tx_date && tx.tx_date <= endDate)
    .sort((a, b) => a.tx_date.localeCompare(b.tx_date) || a.seq - b.seq);
  for (const tx of investments) {
    if (!txByDay.has(tx.tx_date)) txByDay.set(tx.tx_date, []);
    txByDay.get(tx.tx_date).push(tx);
  }

  const latestPrice = new Map();
  const latestFx = new Map([[BASE_CURRENCY, 1]]);
  for (const acc of state.accounts) {
    const cur = String(acc.currency || "").toUpperCase();
    if (cur && cur !== BASE_CURRENCY && acc.rate > 0 && !latestFx.has(cur)) latestFx.set(cur, acc.rate);
  }
  for (const sec of state.securities) {
    const cur = String(sec.currency || "").toUpperCase();
    if (cur && cur !== BASE_CURRENCY && sec.fx_rate > 0 && !latestFx.has(cur)) latestFx.set(cur, sec.fx_rate);
  }
  const positions = new Map();

  const applyTrade = (tx) => {
    const buying = isSecurityRef(tx.to_account);
    if (isSecurityRef(tx.from_account) === buying) return;
    const rawTicker = securityTicker(buying ? tx.to_account : tx.from_account).trim();
    const key = rawTicker.toUpperCase();
    if (!key) return;
    if (buying) {
      const cashCur = accountCurrency(state, tx.from_account);
      const fx = cashCur === BASE_CURRENCY ? 1 : (latestFx.get(cashCur) || accountRate(state, tx.from_account));
      const shares = tx.in_amount ?? 0;
      if (shares > 0) {
        if (!positions.has(key)) positions.set(key, []);
        positions.get(key).push({ shares, cost_twd: ((tx.out_amount ?? 0) + (tx.fee ?? 0)) * fx, label: rawTicker });
      }
      return;
    }
    let remaining = Math.max(0, tx.out_amount ?? 0);
    const lots = positions.get(key) || [];
    while (remaining > dust && lots.length) {
      const lot = lots[0];
      if (lot.shares <= dust) { lots.shift(); continue; }
      const take = Math.min(remaining, lot.shares);
      const fraction = take / lot.shares;
      lot.cost_twd -= lot.cost_twd * fraction;
      lot.shares -= take;
      remaining -= take;
      if (lot.shares <= dust) lots.shift();
    }
  };

  const preDates = [...new Set([...stockByDay.keys(), ...fxByDay.keys(), ...txByDay.keys()].filter(d => d < startDate))].sort();
  for (const d of preDates) {
    for (const [cur, val] of fxByDay.get(d) || []) latestFx.set(cur, val);
    for (const [key, val] of stockByDay.get(d) || []) latestPrice.set(key, val);
    for (const tx of txByDay.get(d) || []) applyTrade(tx);
  }

  let count = 0;
  const missingTickers = new Set();
  const missingCurrencies = new Set();
  for (let d = startDate; d <= endDate; d = shiftDateIso(d, 1)) {
    for (const [cur, val] of fxByDay.get(d) || []) latestFx.set(cur, val);
    for (const [key, val] of stockByDay.get(d) || []) latestPrice.set(key, val);
    for (const tx of txByDay.get(d) || []) applyTrade(tx);

    let marketValue = 0;
    let totalCost = 0;
    let activeCount = 0;
    let complete = true;
    for (const [key, lots] of positions) {
      const shares = lots.reduce((sum, lot) => sum + lot.shares, 0);
      if (shares <= dust) continue;
      const sec = securities.get(key);
      if (sec && (!sec.enabled || !sec.include)) continue;
      activeCount += 1;
      const price = latestPrice.get(key);
      const cur = sec?.currency || BASE_CURRENCY;
      const fx = cur === BASE_CURRENCY ? 1 : latestFx.get(cur);
      if (!(price > 0)) {
        missingTickers.add(sec?.ticker || lots[0]?.label || key);
        complete = false;
      }
      if (!(fx > 0)) {
        missingCurrencies.add(cur);
        complete = false;
      }
      if (!complete) continue;
      marketValue += shares * price * fx;
      totalCost += lots.reduce((sum, lot) => sum + Math.max(0, lot.cost_twd), 0);
    }
    if (activeCount === 0 || complete) {
      if (quotes.putIfChanged({
        record_date: d, type: "PORTFOLIO", code: "TOTAL", quote: BASE_CURRENCY,
        value: marketValue, cost_twd: totalCost, source: "historical close reconstruction (FIFO)", updated_at: now,
      }, 1e-6)) count += 1;
    }
  }
  return { count, missingTickers: [...missingTickers], missingCurrencies: [...missingCurrencies] };
}

function positiveQuote(value) {
  if (typeof value !== "number" && typeof value !== "string") throw new Error("報價必須大於 0");
  const number = parseNumber(value);
  if (number <= 0) throw new Error("報價必須大於 0");
  return number;
}

export async function updateSecurityPrice(store, ticker, { price, name, currency, market, date = todayIso() }) {
  const value = positiveQuote(price);
  const record_date = parseDateIso(date);
  ticker = String(ticker ?? "").trim();
  if (!ticker || !record_date) throw new Error("證券代碼或報價日期無效");
  return store.commit(["securities", "market_history"], (handles, state) => {
    const saved = state.securities.find(row => row.ticker.toUpperCase() === ticker.toUpperCase());
    const order = state.securities.reduce((max, row) => Math.max(max, row.sort_order), -1) + 1;
    const old = saved ?? blankSecurity(ticker, nextMarketSeq(state.securities), order);
    if (old.last_update?.slice(0, 10) > record_date) throw new Error("報價日期早於現有行情");
    const code = String(currency || old.currency || BASE_CURRENCY).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) throw new Error("報價幣別無效");
    const now = new Date().toISOString();
    const row = { ...old, name: String(name || old.name || ticker), currency: code, market: String(market ?? old.market),
      last_price: value, last_update: record_date + (record_date === todayIso() ? now.slice(10) : "T00:00:00"), source: "manual",
      fx_rate: currencyRate(state, code) };
    handles.securities.put(row);
    const quotes = upsertQuotes(handles.market_history, state.market_history);
    quotes.put({ record_date, type: "STOCK", code: row.ticker, quote: code, value, cost_twd: 0, source: "manual", updated_at: now });
    const securities = saved ? state.securities.map(item => item === saved ? row : item) : [...state.securities, row];
    const today = todayIso();
    const nextState = { ...state, securities };
    if (record_date < today) {
      rebuildPortfolioSnapshots(nextState, quotes, record_date, shiftDateIso(today, -1), now);
    }
    savePortfolio(nextState, quotes, today, now);
    return row;
  });
}

export async function fetchFrankfurterFx(currencies, { fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "https://api.frankfurter.dev" } = {}) {
  const base = baseUrl.replace(/\/+$/, "");
  const targets = [...new Set([...currencies].map(cur => String(cur ?? "").trim().toUpperCase()))]
    .filter(cur => cur !== BASE_CURRENCY && cur !== "NTD");
  const results = await Promise.all(targets.map(async target => {
    try {
      if (!/^[A-Z]{3}$/.test(target)) throw new Error("匯率幣別無效");
      let url = base + "/v2/rate/" + target + "/TWD";
      let response = await fetchImpl(url);
      if (response.status === 404 || response.status === 405) {
        url = base + "/v1/latest?base=" + target + "&symbols=TWD";
        response = await fetchImpl(url);
      }
      if (!response.ok) throw new Error("HTTP " + response.status);
      const data = await response.json();
      const rate = positiveQuote(data.rate ?? data.rates?.TWD);
      const date = parseDateIso(data.date);
      if (!date || date !== data.date) throw new Error("報價日期無效");
      return { target, quote: { rate, date, source: url } };
    } catch (error) {
      return { target, error: error.message };
    }
  }));
  return { rates: Object.fromEntries(results.filter(row => row.quote).map(row => [row.target, row.quote])),
    errors: results.filter(row => !row.quote) };
}

export async function applyFxRates(store, fxRates) {
  const rates = new Map();
  for (const [code, quote] of Object.entries(fxRates ?? {})) {
    const currency = code.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency) || currency === BASE_CURRENCY || currency === "NTD") continue;
    const hasHistory = Array.isArray(quote?.history);
    const barMap = new Map();
    const rawBars = hasHistory ? quote.history : [];
    for (const bar of [...rawBars, { date: quote?.date, rate: quote?.rate }]) {
      const date = parseDateIso(bar?.date);
      if (!date || date !== bar?.date) continue;
      try { barMap.set(date, positiveQuote(bar.rate)); } catch { /* Invalid quote. */ }
    }
    if (!barMap.size) continue;
    const bars = [...barMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, rate]) => ({ date, rate }));
    rates.set(currency, { hasHistory, bars, latest: bars[bars.length - 1], source: String(quote?.source ?? "") });
  }
  if (!rates.size) return { updatedCount: 0, historyCount: 0 };
  const noUpdates = new Error("沒有可更新的匯率");
  try {
    return await store.commit(["accounts", "securities", "market_history"], (handles, state) => {
      const now = new Date().toISOString();
      const today = todayIso();
      const quotes = upsertQuotes(handles.market_history, state.market_history);
      let historyCount = 0;
      let earliestChanged = "";
      let minHistoryBarDate = "";
      const spotUpdates = new Map();
      let updatedCount = 0;

      for (const [code, entry] of rates) {
        let maxExistingDate = "";
        for (const row of state.market_history) {
          if (row.type.toUpperCase() === "FX" && row.code.toUpperCase() === code
              && row.quote.toUpperCase() === BASE_CURRENCY && row.record_date > maxExistingDate) {
            maxExistingDate = row.record_date;
          }
        }
        if (!entry.hasHistory && maxExistingDate && entry.latest.date < maxExistingDate) continue;
        let currencyHistoryChanged = false;
        for (const bar of entry.bars) {
          if (!entry.hasHistory && maxExistingDate && bar.date < maxExistingDate) continue;
          if (entry.hasHistory && (!minHistoryBarDate || bar.date < minHistoryBarDate)) minHistoryBarDate = bar.date;
          if (quotes.putIfChanged({ record_date: bar.date, type: "FX", code, quote: BASE_CURRENCY,
            value: bar.rate, cost_twd: 0, source: entry.source, updated_at: now })) {
            historyCount += 1;
            currencyHistoryChanged = true;
            if (!earliestChanged || bar.date < earliestChanged) earliestChanged = bar.date;
          }
        }
        if (!maxExistingDate || entry.latest.date >= maxExistingDate) {
          spotUpdates.set(code, entry.latest);
          if (currencyHistoryChanged
              || state.accounts.some(a => a.currency?.toUpperCase() === code && Math.abs((a.rate || 0) - entry.latest.rate) > 1e-9)
              || state.securities.some(s => s.currency?.toUpperCase() === code && Math.abs((s.fx_rate || 0) - entry.latest.rate) > 1e-9)) {
            updatedCount += 1;
          }
        }
      }
      const yesterday = shiftDateIso(today, -1);
      const floor = earliestPortfolioFloor(state);
      const repairBase = minHistoryBarDate && floor ? (minHistoryBarDate > floor ? minHistoryBarDate : floor) : "";
      const missingDate = repairBase && repairBase <= yesterday ? firstMissingPortfolioDate(quotes.rows, repairBase, yesterday) : "";
      const rebuildStart = [earliestChanged, missingDate].filter(Boolean).sort()[0] || "";
      if (!updatedCount && !historyCount && !rebuildStart) throw noUpdates;
      const accounts = state.accounts.map(row => {
        const quote = spotUpdates.get(row.currency?.toUpperCase());
        if (!quote) return row;
        const account = { ...row, rate: quote.rate };
        handles.accounts.put(account);
        return account;
      });
      const securities = state.securities.map(row => {
        const quote = spotUpdates.get(row.currency?.toUpperCase());
        if (!quote) return row;
        const security = { ...row, fx_rate: quote.rate };
        handles.securities.put(security);
        return security;
      });
      const nextState = { ...state, accounts, securities };
      let rebuiltCount = 0;
      if (rebuildStart && rebuildStart < today) {
        rebuiltCount = rebuildPortfolioSnapshots(nextState, quotes, rebuildStart, yesterday, now).count;
      }
      const todayChanged = savePortfolio(nextState, quotes, today, now, { ifChanged: true });
      if (!updatedCount && !historyCount && !rebuiltCount && !todayChanged) throw noUpdates;
      return { updatedCount, historyCount, rebuiltCount };
    });
  } catch (error) {
    if (error === noUpdates) return { updatedCount: 0, historyCount: 0, rebuiltCount: 0 };
    throw error;
  }
}

export async function applyStockQuotes(store, stockQuotes) {
  const incoming = new Map();
  for (const [rawTicker, quote] of Object.entries(stockQuotes ?? {})) {
    const ticker = String(quote?.ticker || rawTicker || "").trim();
    if (!ticker) continue;
    const hasHistory = Array.isArray(quote?.history);
    const barMap = new Map();
    const rawBars = hasHistory ? quote.history : [];
    for (const bar of [...rawBars, { date: quote?.date, price: quote?.price }]) {
      const recordDate = parseDateIso(bar?.date);
      if (!recordDate || recordDate !== bar?.date) continue;
      try { barMap.set(recordDate, positiveQuote(bar.price)); } catch { /* Skip invalid bar. */ }
    }
    if (!barMap.size) continue;
    const bars = [...barMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, price]) => ({ date, price }));
    const currency = String(quote?.currency || "").trim().toUpperCase();
    incoming.set(ticker.toUpperCase(), {
      ticker,
      hasHistory,
      bars,
      latest: bars[bars.length - 1],
      currency: /^[A-Z]{3}$/.test(currency) ? (currency === "NTD" ? BASE_CURRENCY : currency) : "",
      market: String(quote?.market || "").trim(),
      source: String(quote?.source || "github-quotes").trim(),
    });
  }
  if (!incoming.size) return { updatedCount: 0, updatedTickers: [], historyCount: 0, rebuiltCount: 0, missingTickers: [], skippedCount: 0 };
  const noUpdates = new Error("沒有可更新的股價");
  try {
    return await store.commit(["securities", "market_history"], (handles, state) => {
      const now = new Date().toISOString();
      const today = todayIso();
      const quotes = upsertQuotes(handles.market_history, state.market_history);
      let nextSeq = nextMarketSeq(state.securities);
      let nextOrder = state.securities.reduce((max, row) => Math.max(max, row.sort_order), -1) + 1;
      const byUpper = new Map(state.securities.map((row) => [row.ticker.toUpperCase(), row]));
      const nextSecurities = [...state.securities];
      const updatedTickers = [];
      let historyCount = 0;
      let earliestChanged = "";
      let minHistoryBarDate = "";
      let skippedCount = 0;

      for (const [, q] of incoming) {
        const old = byUpper.get(q.ticker.toUpperCase());
        const oldDate = old?.last_update ? old.last_update.slice(0, 10) : "";
        if (!q.hasHistory && oldDate > q.latest.date) {
          skippedCount += 1;
          continue;
        }
        const code = q.currency || old?.currency || BASE_CURRENCY;
        const base = old ?? blankSecurity(q.ticker, nextSeq++, nextOrder++);
        for (const bar of q.bars) {
          if (!q.hasHistory && oldDate > bar.date) continue;
          if (q.hasHistory && (!minHistoryBarDate || bar.date < minHistoryBarDate)) minHistoryBarDate = bar.date;
          if (quotes.putIfChanged({ record_date: bar.date, type: "STOCK", code: base.ticker, quote: code,
            value: bar.price, cost_twd: 0, source: q.source, updated_at: now })) {
            historyCount += 1;
            if (!earliestChanged || bar.date < earliestChanged) earliestChanged = bar.date;
          }
        }
        if (oldDate > q.latest.date) {
          skippedCount += 1;
          continue;
        }
        const priceChanged = !old || Math.abs((old.last_price || 0) - q.latest.price) > 1e-9;
        const dateNewer = !old?.last_update || old.last_update.slice(0, 10) < q.latest.date;
        const metaChanged = !old || old.currency !== code || (q.market && old.market !== q.market);
        if (priceChanged || dateNewer || metaChanged) {
          const updated = {
            ...base,
            currency: code,
            market: q.market || base.market,
            last_price: q.latest.price,
            last_update: q.latest.date + (q.latest.date === today ? now.slice(10) : "T00:00:00"),
            source: q.source,
            fx_rate: currencyRate(state, code),
          };
          handles.securities.put(updated);
          if (old) {
            const idx = nextSecurities.indexOf(old);
            if (idx >= 0) nextSecurities[idx] = updated;
          } else {
            nextSecurities.push(updated);
          }
          updatedTickers.push(updated.ticker);
        }
      }
      const nextState = { ...state, securities: nextSecurities };
      const yesterday = shiftDateIso(today, -1);
      const floor = earliestPortfolioFloor(nextState);
      const repairBase = minHistoryBarDate && floor ? (minHistoryBarDate > floor ? minHistoryBarDate : floor) : "";
      const missingDate = repairBase && repairBase <= yesterday ? firstMissingPortfolioDate(quotes.rows, repairBase, yesterday) : "";
      const rebuildStart = [earliestChanged, missingDate].filter(Boolean).sort()[0] || "";
      if (!updatedTickers.length && !historyCount && !rebuildStart) throw noUpdates;
      let rebuilt = { count: 0, missingTickers: [], missingCurrencies: [] };
      if (rebuildStart && rebuildStart < today) {
        rebuilt = rebuildPortfolioSnapshots(nextState, quotes, rebuildStart, yesterday, now);
      }
      const todayChanged = savePortfolio(nextState, quotes, today, now, { ifChanged: true });
      if (!updatedTickers.length && !historyCount && !rebuilt.count && !todayChanged) throw noUpdates;
      return {
        updatedCount: updatedTickers.length,
        updatedTickers,
        historyCount,
        rebuiltCount: rebuilt.count,
        missingTickers: rebuilt.missingTickers,
        skippedCount,
      };
    });
  } catch (error) {
    if (error === noUpdates) return { updatedCount: 0, updatedTickers: [], historyCount: 0, rebuiltCount: 0, missingTickers: [], skippedCount: incoming.size };
    throw error;
  }
}
