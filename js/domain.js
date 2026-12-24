export const BASE_CURRENCY = "TWD";
export const RECEIVABLE_ACCOUNT_NAME = "待收款";
export const SCHEMA_VERSION = 8;
export const PORTABLE_FORMAT = "bookkeep-portable-v1";
export const DEFAULT_CATEGORY_TREE = {
  "支出": [
    [
      "食品酒水",
      [
        "早餐",
        "午餐",
        "晚餐",
        "飲料",
        "採買食物",
        "聚餐",
        "其他"
      ]
    ],
    [
      "居家物業",
      [
        "房租",
        "水電瓦斯",
        "日常用品",
        "家具家電",
        "維修",
        "其他"
      ]
    ],
    [
      "行車交通",
      [
        "大眾運輸",
        "計程車",
        "油費",
        "停車",
        "維修保養",
        "機票",
        "其他"
      ]
    ],
    [
      "交流通訊",
      [
        "手機費",
        "網路費",
        "郵寄",
        "其他"
      ]
    ],
    [
      "休閒娛樂",
      [
        "旅遊",
        "運動",
        "娛樂",
        "影音訂閱",
        "其他"
      ]
    ],
    [
      "進修學習",
      [
        "學費",
        "課程",
        "書籍",
        "文具",
        "其他"
      ]
    ],
    [
      "人情往來",
      [
        "禮物",
        "紅包",
        "聚餐",
        "其他"
      ]
    ],
    [
      "醫療保健",
      [
        "看診",
        "藥品",
        "保健品",
        "其他"
      ]
    ],
    [
      "金融保險",
      [
        "保險",
        "銀行費用",
        "稅費",
        "利息",
        "其他"
      ]
    ],
    [
      "其他雜項",
      [
        "其他"
      ]
    ],
    [
      "未分類",
      []
    ]
  ],
  "收入": [
    [
      "工作收入",
      [
        "薪水收入",
        "獎金",
        "兼職收入",
        "其他"
      ]
    ],
    [
      "其他收入",
      [
        "利息收入",
        "股息收入",
        "現金回饋",
        "其他"
      ]
    ],
    [
      "未分類",
      []
    ]
  ]
};

export const ACCOUNT_TYPE_ICONS = {
  "現金": "💵",
  "銀行": "🏦",
  "信用卡": "💳",
  "電子支付": "📱",
  "證券": "📈",
  "其他": "💰"
};

const CATEGORY_PALETTE = ["#F17C4A","#B3D43B","#68D2D9","#FFB08A","#7DA7F2","#C08BEA","#F0C34A","#65C28E","#E76E8A","#8D9DB6","#42B7A7","#EE6A5B","#77B5E8","#D7A94B","#A67CD6","#5FC18D","#E68CAF","#8AA8D8","#D59064","#A7C957"];

export const CATEGORY_ICONS = {
  "食品酒水": "🍽️",
  "借錢": "✏️",
  "行車交通": "🚗",
  "居家物業": "🏠",
  "交流通訊": "📱",
  "休閒娛樂": "🌴",
  "進修學習": "📕",
  "人情往來": "🎁",
  "醫療保健": "🏥",
  "金融保險": "🪙",
  "其他雜項": "📋",
  "電子發票帶入": "🧾",
  "異常轉帳資料": "❓",
  "工作收入": "🧮",
  "其他收入": "💰",
  "手續費": "💳",
  "轉帳": "🔄",
  "投資": "📈",
  "未分類": "•"
};

export const MAIN_CATEGORY_COLORS = {
  "食品酒水": "#F17C4A",
  "居家物業": "#B3D43B",
  "行車交通": "#68D2D9",
  "交流通訊": "#FFB08A",
  "休閒娛樂": "#42B7A7",
  "進修學習": "#EE6A5B",
  "人情往來": "#77B5E8",
  "醫療保健": "#D59064",
  "金融保險": "#F0C34A",
  "其他雜項": "#8D9DB6",
  "借錢": "#A67CD6",
  "手續費": "#C08BEA",
  "工作收入": "#63A7E8",
  "其他收入": "#65C28E",
  "未分類": "#8D9DB6"
};

export const ASSET_CATEGORY_COLORS = {
  "現金": "#68D2D9",
  "銀行": "#C0C5CE",
  "存款": "#7DA7F2",
  "保險": "#F0C34A",
  "金融保險": "#F0C34A",
  "儲值卡": "#D59064",
  "電子支付": "#E68CAF",
  "投資": "#F17C4A",
  "證券": "#8D9DB6",
  "待收款": "#EE6A5B",
  "其他資產": "#8D9DB6",
  "其他": "#A67CD6",
  "信用卡": "#E56B6F"
};

export function categoryIcon(name) {
  return Object.hasOwn(CATEGORY_ICONS, name) ? CATEGORY_ICONS[name] : "•";
}

export function accountTypeIcon(type) {
  return Object.hasOwn(ACCOUNT_TYPE_ICONS, type) ? ACCOUNT_TYPE_ICONS[type] : "💰";
}

export function categoryColor(name, parent = "") {
  name ||= "未分類";
  if (!parent && Object.hasOwn(MAIN_CATEGORY_COLORS, name)) return MAIN_CATEGORY_COLORS[name];
  let crc = 0xffffffff;
  const key = parent ? parent + ">" + name : name;
  for (const byte of new TextEncoder().encode(key)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return CATEGORY_PALETTE[((~crc) >>> 0) % CATEGORY_PALETTE.length];
}

export function assetCategoryColor(name) {
  name ||= "其他資產";
  return Object.hasOwn(ASSET_CATEGORY_COLORS, name) ? ASSET_CATEGORY_COLORS[name] : categoryColor(name);
}

function currencyCode(cur) {
  return String(cur || BASE_CURRENCY).trim().toUpperCase() || BASE_CURRENCY;
}

export function currencyPrecision(cur) {
  const code = currencyCode(cur);
  if (code === "TWD" || code === "NTD") return 0;
  return code === "USD" ? 2 : null;
}

function numberText(raw) {
  return String(raw ?? "").replace(/[$\s]/g, "").replaceAll(",", ".");
}

export function parseNumber(raw) {
  const input = numberText(raw);
  const value = Number(input);
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(input) || !Number.isFinite(value)) {
    throw new Error("金額格式不正確，請輸入有效數字");
  }
  return value;
}

export function roundHalfUp(val, decimals) {
  const value = parseNumber(val);
  const [mantissa, exponent = "0"] = Math.abs(value).toString().split("e");
  const [integer, fraction = ""] = mantissa.split(".");
  const digits = integer + fraction;
  const keep = digits.length - fraction.length + Number(exponent) + decimals;
  if (keep < 0) return 0;
  if (keep >= digits.length) return value;
  const rounded = BigInt(digits.slice(0, keep) || "0") + (digits[keep] >= "5" ? 1n : 0n);
  return Math.sign(value) * Number(rounded.toString() + "e" + -decimals);
}

export function normalizeAmount(val, cur) {
  const value = numberText(val) ? parseNumber(val) : 0;
  const precision = currencyPrecision(cur);
  return precision === null ? value : roundHalfUp(value, precision);
}

export function validateAmount(val, cur, opts = {}) {
  const value = numberText(val) ? parseNumber(val) : 0;
  const precision = currencyPrecision(cur);
  if (opts.allowUnchangedLegacy && value === opts.previousValue) return value;
  if (precision !== null && value !== roundHalfUp(value, precision)) {
    const label = opts.label || "金額";
    throw new Error(precision === 0 ? "台幣帳戶的" + label + "只能輸入整數" : "美金帳戶的" + label + "最多只能到小數點後 2 位");
  }
  return value;
}

function groupedFixed(value, decimals) {
  // toFixed rounds the underlying binary float. At exact binary ties Python rounds to even.
  const absolute = Math.abs(value);
  const factor = 10 ** decimals;
  let fixed = absolute.toFixed(decimals);
  if (absolute < 1e21 && Number.isSafeInteger(Math.floor(absolute * factor))
      && absolute * 2 ** (decimals + 1) % 2 === 1) {
    const lower = Math.floor(absolute * factor);
    if (lower % 2 === 0) fixed = (lower / factor).toFixed(decimals);
  }
  const [whole, fraction] = fixed.split(".");
  const magnitude = absolute >= 1e21
    ? new Intl.NumberFormat("en-US", {minimumFractionDigits: decimals, maximumFractionDigits: decimals}).format(absolute)
    : whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction === undefined ? "" : "." + fraction);
  return (value < 0 ? "-" : "") + magnitude;
}

export function formatNum(val, decimals = 0) {
  const value = Number(val) || 0;
  return groupedFixed(value, Math.abs(value - Math.round(value)) < 1e-10 ? 0 : decimals);
}

export function uiCurrency(cur) {
  const code = currencyCode(cur);
  return code === "TWD" || code === "NTD" ? "" : code;
}

function moneyLabel(text, cur) {
  const label = uiCurrency(cur);
  return label === "USD" ? "USD $" + text : label ? label + " " + text : "$" + text;
}

export function formatMoney(val, cur = BASE_CURRENCY) {
  return moneyLabel(formatNum(val, currencyPrecision(cur) === 0 ? 0 : 2), cur);
}

export function formatMoneyFixed(val, cur, decimals = 2) {
  return moneyLabel(groupedFixed(Number(val) || 0, decimals), cur);
}

function iso(year, month, day) {
  return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

export function todayIso() {
  const now = new Date();
  return iso(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

export function parseDateIso(raw) {
  const input = String(raw ?? "").trim();
  const delimited = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/.exec(input);
  let year, month, day;
  if (delimited) [, year, , month, day] = delimited;
  else if (/^\d{8}$/.test(input)) {
    year = input.slice(0, 4);
    month = input.slice(4, 6);
    day = input.slice(6);
  } else if (/^\d{3,4}$/.test(input)) {
    year = todayIso().slice(0, 4);
    month = input.slice(0, 2);
    day = input.slice(2);
  } else return null;
  const result = iso(Number(year), Number(month), Number(day));
  const date = new Date(result + "T00:00:00Z");
  return Number(year) && Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === result ? result : null;
}

export function shiftDateIso(input, days) {
  const value = parseDateIso(input);
  if (!value) return null;
  const date = new Date(value + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function monthBounds(ym) {
  const start = /^\d{4}-\d{2}$/.test(ym) ? parseDateIso(ym + "-01") : null;
  if (!start) return [null, null];
  const date = new Date(start + "T00:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return [start, date.toISOString().slice(0, 10)];
}

export function newUid() {
  return globalThis.crypto.randomUUID();
}
