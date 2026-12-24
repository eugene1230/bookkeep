import { PORTABLE_FORMAT, SCHEMA_VERSION, parseDateIso } from "./domain.js";

export { PORTABLE_FORMAT };

const columns = {
  accounts: "seq account_type nature name currency rate initial icon sort_order hidden credit_due_day credit_payment_account",
  projects: "seq name sort_order",
  categories: "seq tx_type main sub main_order sub_order",
  transactions: "seq uid tx_date type main sub account from_account to_account amount out_amount transfer_rate in_amount fee project invoice note address report_excluded report_amount receivable_amount receivable_key created_at updated_at report_month",
  recurring_transactions: "seq name type main sub account amount fee note frequency next_due active report_excluded report_amount receivable_amount created_at updated_at anchor_day",
  securities: "seq ticker enabled name market currency last_price fx_rate include_networth last_update source sort_order",
  market_history: "seq record_date type code quote value cost_twd source updated_at",
};

const keyOf = {
  accounts: row => row.name,
  projects: row => row.name,
  categories: row => [row.tx_type, row.main, row.sub ?? ""].join("\0"),
  transactions: row => row.uid,
  recurring_transactions: row => row.seq,
  securities: row => row.ticker,
  market_history: row => row.seq,
};

const amounts = {
  accounts: ["rate"],
  transactions: ["amount", "out_amount", "in_amount", "transfer_rate", "fee", "report_amount", "receivable_amount"],
  recurring_transactions: ["amount", "fee", "report_amount", "receivable_amount"],
  securities: ["last_price", "fx_rate"],
  market_history: ["value", "cost_twd"],
};

const order = {
  accounts: ["sort_order"],
  projects: ["sort_order"],
  categories: ["tx_type", "main_order", "sub_order"],
  transactions: ["tx_date"],
  recurring_transactions: ["next_due"],
  securities: ["sort_order"],
  market_history: ["record_date"],
};

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sorted(table, rows) {
  return rows.sort((a, b) => {
    for (const key of order[table]) {
      const cmp = compare(a[key] ?? "", b[key] ?? "");
      if (cmp) return cmp;
    }
    return a.seq - b.seq;
  });
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validatePortableBundle(obj) {
  if (!record(obj) || obj.format !== PORTABLE_FORMAT) throw new Error("手機搬家檔格式不正確");
  if (!Number.isInteger(obj.schema_version) || obj.schema_version < 1 || obj.schema_version > SCHEMA_VERSION) {
    throw new Error("不支援此帳本資料版本");
  }
  if (!record(obj.meta)) throw new Error("手機搬家檔缺少設定資料（meta）");
  for (const table of Object.keys(columns)) {
    if (!Array.isArray(obj[table])) throw new Error("手機搬家檔缺少資料表（" + table + "）");
    const keys = new Set();
    const sequences = new Set();
    for (const row of obj[table]) {
      if (!record(row) || !Number.isSafeInteger(row.seq) || row.seq < 1) {
        throw new Error(table + " 資料序號不正確");
      }
      const key = keyOf[table](row);
      if ((typeof key !== "string" && !Number.isSafeInteger(key)) || key === "") {
        throw new Error(table + " 缺少識別欄位");
      }
      const uniqueKey = table === "accounts" || table === "securities" ? String(key).toLowerCase() : key;
      if (keys.has(uniqueKey) || sequences.has(row.seq)) throw new Error(table + " 有重複識別欄位或序號");
      keys.add(uniqueKey);
      sequences.add(row.seq);
      if (table === "transactions") {
        if (!["收入", "支出", "轉帳", "投資"].includes(row.type)) throw new Error("交易類型不正確");
        if (!parseDateIso(row.tx_date) || parseDateIso(row.tx_date) !== row.tx_date) throw new Error("交易日期不正確");
        if (!Number.isFinite(row.amount)) throw new Error("交易缺少有效金額");
      }
      if (table === "categories" && (!["收入", "支出"].includes(row.tx_type) || !row.main)) {
        throw new Error("分類資料不正確");
      }
      for (const field of amounts[table] ?? []) {
        const amount = row[field];
        if (amount == null && (field === "report_amount" || amount === undefined)) continue;
        if (!Number.isFinite(amount) || amount < 0) throw new Error(table + " 的金額不正確（" + field + "）");
      }
      if (table === "accounts" && !Number.isFinite(row.initial ?? 0)) throw new Error("帳戶初始金額不正確");
    }
  }
  return obj;
}

function canonicalRows(table, rows, withKeys) {
  const fields = columns[table].split(" ");
  return sorted(table, rows.map(row => {
    const clean = Object.fromEntries(fields.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]));
    if (table === "transactions" || table === "recurring_transactions") clean.report_amount ??= null;
    if (table === "categories" && withKeys) clean.key = keyOf.categories(row);
    return clean;
  }));
}

function cleanMeta(meta) {
  return Object.fromEntries(Object.entries(meta ?? {})
    .filter(([key]) => !key.startsWith("secret_"))
    .map(([key, value]) => [key, String(value)]));
}

export function normalizePortableBundle(obj) {
  validatePortableBundle(obj);
  const state = Object.fromEntries(Object.keys(columns).map(table => [table, canonicalRows(table, obj[table], true)]));
  return { ...state, meta: cleanMeta(obj.meta) };
}

export function serializePortableBundle(state) {
  const tables = Object.fromEntries(Object.keys(columns).map(table => [table, canonicalRows(table, state[table], false)]));
  return { format: PORTABLE_FORMAT, schema_version: SCHEMA_VERSION, ...tables, meta: cleanMeta(state.meta) };
}
