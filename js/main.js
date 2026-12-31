// App bootstrap: store, theme, privacy, router, overlays, service worker, backup reminder.
import { LedgerStore } from './store.js';
import * as domain from './domain.js';
import * as reports from './reports_engine.js';
import { applyTheme, DEFAULT_THEME } from './themes.js';
import * as uiHome from './ui_home.js';

const ROUTES = {
  home: { title: '首頁', mod: uiHome },
  accounts: { title: '帳戶', mod: null, load: () => import('./ui_accounts.js') },
  history: { title: '明細', mod: null, load: () => import('./ui_history.js') },
  analysis: { title: '報表', mod: null, load: () => import('./ui_analysis.js') },
};
const THEME_CACHE_KEY = 'bk_mobile_theme_cache';
const BACKUP_REMINDER_MS = 3 * 24 * 60 * 60 * 1000;
const DIRTY_REMINDER_MS = 24 * 60 * 60 * 1000;
const DIRTY_SINCE_KEY = 'bk_sync_dirty_since'; // local-only; never part of the ledger
const MASK = '＊＊＊＊';

const $ = (sel) => document.querySelector(sel);

// ---------------------------------------------------------------- DOM helper
/** h('div', {class:'x', on:{click}, style:{'--c':'red'}, dataset:{}, ...attrs}, ...children) */
export function h(tag, props, ...children) {
  const el = tag.includes(':') || tag === 'svg'
    ? document.createElementNS('http://www.w3.org/2000/svg', tag.replace(/^svg:/, ''))
    : document.createElement(tag);
  const isSvg = el instanceof SVGElement;
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.setAttribute('class', v);
      else if (k === 'text') el.textContent = v;
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === 'style') for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, sv);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'value' && !isSvg) el.value = v;
      else if (k === 'checked' && !isSvg) el.checked = !!v;
      else if (k === 'selected' && !isSvg) el.selected = !!v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  appendChildren(el, children);
  return el;
}
function appendChildren(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) appendChildren(el, c);
    else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

// ---------------------------------------------------------------- helpers
const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const pick = (obj, ...keys) => {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
};
function fmtPlain(value, cur) {
  const c = String(cur || 'TWD').toUpperCase();
  const prec = (c === 'TWD' || c === 'NTD' || c === '') ? 0 : c === 'USD' ? 2 : null;
  const v = num(value);
  const s = prec === null
    ? v.toLocaleString('en-US', { maximumFractionDigits: 8 })
    : v.toLocaleString('en-US', { minimumFractionDigits: Math.abs(v % 1) > 1e-9 ? prec : 0, maximumFractionDigits: prec });
  if (c === 'TWD' || c === 'NTD' || c === '') return `$${s}`;
  if (c === 'USD') return `USD $${s}`;
  return `${c} ${s}`;
}
function formatMoneyRaw(value, cur) {
  try {
    if (typeof domain.formatMoney === 'function') return domain.formatMoney(num(value), cur || domain.BASE_CURRENCY || 'TWD');
  } catch { /* fall through */ }
  return fmtPlain(value, cur);
}
/** Coerce engine outputs (Map, object, array of pairs/objects) into a Map<string, value>. */
function toMap(x, keyNames = ['name', 'key', 'label', 'account', 'category', 'main']) {
  if (!x) return new Map();
  if (x instanceof Map) return x;
  if (Array.isArray(x)) {
    const m = new Map();
    for (const item of x) {
      if (Array.isArray(item)) m.set(String(item[0]), item[1]);
      else if (item && typeof item === 'object') m.set(String(pick(item, ...keyNames) ?? ''), item);
    }
    return m;
  }
  if (typeof x === 'object') return new Map(Object.entries(x));
  return new Map();
}
/** Reduce a balance-like value (number or object) to a native number. */
function valueOf(v, ...keys) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object') return num(pick(v, ...keys, 'balance', 'native', 'value', 'amount', 'total', 'twd'));
  return num(v);
}
function isoNow() { return new Date().toISOString(); }
function todayIso() {
  try { if (typeof domain.todayIso === 'function') return domain.todayIso(); } catch { /* ignore */ }
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function shiftDateIso(iso, days) {
  try { if (typeof domain.shiftDateIso === 'function') return domain.shiftDateIso(iso, days); } catch { /* ignore */ }
  const [y, m, d] = String(iso).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- app context
const store = new LedgerStore();
let balanceCache = { rev: -1, map: new Map() };

export const app = {
  store,
  h,
  domain,
  route: 'home',
  params: {},
  privacy: false,
  diagnostics: { persisted: null, persistSupported: 'storage' in navigator, swStatus: '未註冊', swVersion: '', bootError: '' },
  util: { num, pick, toMap, valueOf, fmtPlain, todayIso, shiftDateIso, isoNow },

  get state() { return store.state || {}; },
  list(name) {
    const s = store.state || {};
    const v = s[name];
    if (Array.isArray(v)) return v;
    if (v instanceof Map) return [...v.values()];
    if (v && typeof v === 'object') return Object.values(v);
    return [];
  },
  accounts() { return this.list('accounts').slice().sort((a, b) => num(a.sort_order) - num(b.sort_order) || num(a.seq) - num(b.seq)); },
  account(name) { return this.list('accounts').find((a) => a.name === name) || null; },
  currencyOf(name) {
    if (!name) return 'TWD';
    if (String(name).startsWith('SEC:')) return '股';
    return (this.account(name)?.currency || 'TWD').toUpperCase();
  },
  rateOf(name) { return num(this.account(name)?.rate) || 1; },
  /** Native balances keyed by account name; cached per store revision. */
  balances() {
    const rev = store.revision ?? -2;
    if (balanceCache.rev === rev && rev !== -2) return balanceCache.map;
    let map = new Map();
    try { map = toMap(reports.computeBalances?.(store.state)); } catch (e) { console.error('computeBalances', e); }
    if (map.has('balances') && !map.has(this.accounts()[0]?.name)) map = toMap(map.get('balances'));
    balanceCache = { rev, map };
    return map;
  },
  balanceOf(name) { return valueOf(this.balances().get(name)); },

  getPref(key, fallback = '') {
    try {
      const v = store.getMeta?.(key, fallback);
      if (v !== undefined && v !== null && typeof v.then !== 'function') return v;
    } catch { /* ignore */ }
    const meta = (store.state || {}).meta;
    if (meta instanceof Map) return meta.has(key) ? meta.get(key) : fallback;
    if (meta && typeof meta === 'object' && key in meta) return meta[key];
    return fallback;
  },
  async setPref(key, value) {
    try { await store.setMeta?.(key, value); } catch (e) { console.error('setMeta', key, e); }
  },

  money(value, cur, { sign = false, mask = true } = {}) {
    if (mask && this.privacy) return MASK;
    const v = num(value);
    const body = formatMoneyRaw(Math.abs(v), cur);
    if (v < 0) return `-${body}`;
    return sign && v > 0 ? `+${body}` : body;
  },
  plainMoney(value, cur) { return formatMoneyRaw(value, cur); },
  maskText(text) { return this.privacy ? MASK : text; },
  categoryIcon(name, type) {
    try { const ic = domain.categoryIcon?.(name, type); if (ic) return ic; } catch { /* ignore */ }
    return type === '收入' ? '💰' : type === '轉帳' ? '🔁' : type === '投資' ? '📈' : '🧾';
  },
  categoryColor(name, parent) {
    try { const c = domain.categoryColor?.(name, parent); if (c) return c; } catch { /* ignore */ }
    return 'var(--accent)';
  },
  accountIcon(acc) {
    if (acc?.icon) return acc.icon;
    try { const ic = domain.accountTypeIcon?.(acc?.account_type); if (ic) return ic; } catch { /* ignore */ }
    return '💰';
  },
  securityLabel(ref) { return String(ref || '').startsWith('SEC:') ? String(ref).slice(4) : String(ref || ''); },

  /** Card-ready display fields for a transaction. */
  txDisplay(tx) {
    const type = tx.type;
    if (type === '轉帳' || type === '投資') {
      const fu = this.currencyOf(tx.from_account);
      const tu = this.currencyOf(tx.to_account);
      const fmtAsset = (v, u) => (u === '股' ? `${num(v).toLocaleString('en-US', { maximumFractionDigits: 8 })} 股` : this.money(v, u, { mask: false }));
      const title = type === '投資'
        ? (String(tx.from_account).startsWith('SEC:') ? `賣出 ${this.securityLabel(tx.from_account)}` : `買入 ${this.securityLabel(tx.to_account)}`)
        : '轉帳';
      return {
        icon: type === '投資' ? '📈' : '🔁',
        color: type === '投資' ? '#F59E0B' : '#94A3B8',
        title,
        account: `${this.securityLabel(tx.from_account)} → ${this.securityLabel(tx.to_account)}`,
        amount: this.privacy ? MASK : (fu === tu ? fmtAsset(tx.out_amount, fu) : `${fmtAsset(tx.out_amount, fu)} → ${fmtAsset(tx.in_amount, tu)}`),
        cls: '',
      };
    }
    const cur = this.currencyOf(tx.account);
    const cat = [tx.main, tx.sub].filter(Boolean).join(' / ') || '未分類';
    return {
      icon: this.categoryIcon(tx.main || '未分類', type),
      color: this.categoryColor(tx.main || '未分類'),
      title: cat,
      account: tx.account || '',
      amount: this.privacy ? MASK : `${type === '支出' ? '-' : '+'}${formatMoneyRaw(num(tx.amount), cur)}`,
      cls: type === '支出' ? 'expense' : 'income',
    };
  },

  // ------------------------------------------------ navigation & rendering
  navigate(route, params = {}) {
    if (!ROUTES[route]) route = 'home';
    const changed = route !== this.route;
    this.route = route;
    this.params = params || {};
    if (location.hash !== `#${route}`) history.replaceState(null, '', `#${route}`);
    renderView({ resetScroll: changed || !!params.resetScroll });
  },
  rerender() { scheduleRender(); },

  // ------------------------------------------------ overlays
  toast,
  modal,
  confirm: confirmDialog,
  alert: alertDialog,
  actionSheet,
  // Synchronous when the sheet is warm so iOS keeps the tap's user-activation (keyboard focus, share()).
  openEntry(prefill) { if (entrySheet) { entrySheet.openNew(prefill); return; } ensureEntrySheet().then((s) => s?.openNew(prefill)); },
  openEdit(tx) { if (entrySheet) { entrySheet.openEdit(tx); return; } ensureEntrySheet().then((s) => s?.openEdit(tx)); },
  openSettings(section) { if (settingsSheet) { settingsSheet.open(section); return; } ensureSettingsSheet().then((s) => s?.open(section)); },
  lockScroll(on) { document.body.classList.toggle('no-scroll', !!on); document.body.classList.toggle('sheet-open', !!on); },
  refreshBanner() { refreshBanner(); },
};

let entrySheet = null;
let entrySheetPromise = null;
let settingsSheet = null;
let settingsSheetPromise = null;
let renderQueued = false;
let pendingWhileSheet = false;

function ensureEntrySheet() {
  if (entrySheet) return Promise.resolve(entrySheet);
  if (!entrySheetPromise) {
    entrySheetPromise = import('./ui_entry.js')
      .then(({ createEntrySheet }) => {
        entrySheet = createEntrySheet(app, $('#entry-sheet'), { onClose: flushPendingRender });
        return entrySheet;
      })
      .catch((err) => {
        entrySheetPromise = null;
        console.error('load ui_entry', err);
        return null;
      });
  }
  return entrySheetPromise;
}

function ensureSettingsSheet() {
  if (settingsSheet) return Promise.resolve(settingsSheet);
  if (!settingsSheetPromise) {
    settingsSheetPromise = import('./ui_settings.js')
      .then(({ createSettingsSheet }) => {
        settingsSheet = createSettingsSheet(app, $('#settings-sheet'), { onClose: flushPendingRender });
        return settingsSheet;
      })
      .catch((err) => {
        settingsSheetPromise = null;
        console.error('load ui_settings', err);
        return null;
      });
  }
  return settingsSheetPromise;
}

async function loadRouteMod(route) {
  const def = ROUTES[route] || ROUTES.home;
  if (def.mod) return def.mod;
  if (!def.promise) {
    def.promise = def.load().then((m) => { def.mod = m; return m; }).catch((err) => { def.promise = null; throw err; });
  }
  return def.promise;
}

function sheetOpen() {
  return !$('#entry-sheet').hidden || !$('#settings-sheet').hidden;
}
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  // setTimeout (not rAF) so a re-render is never starved while frames are throttled.
  setTimeout(() => {
    renderQueued = false;
    if (sheetOpen()) { pendingWhileSheet = true; return; }
    renderView({ resetScroll: false });
  }, 0);
}
export function flushPendingRender() {
  if (pendingWhileSheet) { pendingWhileSheet = false; renderView({ resetScroll: false }); }
  refreshBanner();
}

function renderView({ resetScroll }) {
  const route = ROUTES[app.route] ? app.route : 'home';
  const def = ROUTES[route];
  document.body.classList.toggle('route-home', route === 'home');
  $('#page-title').textContent = def.title;
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.route === route);
  const view = $('#view');
  const y = window.scrollY;
  if (!def.mod) {
    view.replaceChildren(h('div', { class: 'boot-msg', text: '載入中…' }));
    loadRouteMod(route).then(() => {
      if (app.route === route) renderView({ resetScroll });
    }).catch((err) => {
      console.error(err);
      if (app.route === route) {
        view.replaceChildren(h('div', { class: 'card' },
          h('div', { class: 'card-title', text: '此頁面暫時無法顯示' }),
          h('p', { class: 'muted small', text: String(err?.message || err) })));
      }
    });
    return;
  }
  view.replaceChildren();
  try {
    def.mod.render(app, view, app.params);
  } catch (err) {
    console.error(err);
    view.replaceChildren(h('div', { class: 'card' },
      h('div', { class: 'card-title', text: '此頁面暫時無法顯示' }),
      h('p', { class: 'muted small', text: String(err?.message || err) })));
  }
  window.scrollTo(0, resetScroll ? 0 : y);
}

// ---------------------------------------------------------------- toast
function toast(message, { actionLabel, onAction, duration = 3200, id } = {}) {
  const root = $('#toast-root');
  if (id) root.querySelector(`[data-toast-id="${id}"]`)?.remove();
  const el = h('div', { class: 'toast', role: 'status', dataset: id ? { toastId: id } : undefined },
    h('div', { class: 'toast-msg', text: message }));
  let timer = null;
  const close = () => { clearTimeout(timer); el.remove(); };
  if (actionLabel) {
    el.appendChild(h('button', {
      type: 'button', class: 'toast-action', text: actionLabel,
      on: { click: async () => { close(); try { await onAction?.(); } catch (e) { alertDialog('操作失敗', String(e?.message || e)); } } },
    }));
  }
  while (root.children.length >= 3) root.firstElementChild.remove();
  root.appendChild(el);
  if (duration > 0) timer = setTimeout(close, duration);
  return close;
}

// ---------------------------------------------------------------- modal dialogs
const modalStack = [];
function modal({ title, message, body, actions = [{ label: '確定', kind: 'primary' }], dismissible = true, onClose }) {
  const root = $('#modal-root');
  return new Promise((resolve) => {
    const box = h('div', { class: 'modal', role: 'alertdialog', 'aria-modal': 'true' },
      title ? h('h2', { class: 'modal-title', text: title }) : null,
      message ? h('p', { class: 'modal-msg', text: message }) : null,
      body || null);
    const close = (result) => {
      const idx = modalStack.indexOf(layer);
      if (idx >= 0) modalStack.splice(idx, 1);
      layer.remove();
      root.hidden = modalStack.length === 0 && root.children.length === 0;
      onClose?.(result);
      resolve(result);
    };
    const bar = h('div', { class: 'modal-actions' });
    for (const a of actions) {
      bar.appendChild(h('button', {
        type: 'button',
        class: `btn ${a.kind === 'primary' ? 'btn-primary' : a.kind === 'danger' ? 'btn-danger' : ''}`,
        text: a.label,
        on: {
          click: async () => {
            if (a.onClick) {
              try {
                const keep = await a.onClick();
                if (keep === false) return;
              } catch (e) {
                const err = box.querySelector('.sheet-error') || box.insertBefore(h('p', { class: 'sheet-error' }), bar);
                err.textContent = String(e?.message || e);
                return;
              }
            }
            close(a.value !== undefined ? a.value : a.label);
          },
        },
      }));
    }
    if (actions.length) box.appendChild(bar);
    const layer = h('div', { class: 'overlay', style: { position: 'fixed', 'z-index': String(80 + modalStack.length) } }, box);
    layer.addEventListener('click', (e) => { if (e.target === layer && dismissible) close(null); });
    modalStack.push(layer);
    root.hidden = false;
    root.style.background = 'transparent';
    root.style.padding = '0';
    root.appendChild(layer);
    box.querySelector('input, select, textarea')?.focus({ preventScroll: true });
  });
}
function confirmDialog({ title = '請確認', message = '', okText = '確定', cancelText = '取消', danger = false } = {}) {
  return modal({
    title, message, actions: [
      { label: cancelText, value: false },
      { label: okText, kind: danger ? 'danger' : 'primary', value: true },
    ],
  }).then((v) => v === true);
}
function alertDialog(title, message = '') {
  return modal({ title, message, actions: [{ label: '好', kind: 'primary', value: true }] });
}

// ---------------------------------------------------------------- action sheet
function actionSheet({ title, items }) {
  const root = $('#action-sheet');
  return new Promise((resolve) => {
    const close = (v) => { root.hidden = true; root.replaceChildren(); resolve(v); };
    const group = h('div', { class: 'action-group' }, title ? h('div', { class: 'action-head', text: title }) : null);
    for (const it of items) {
      group.appendChild(h('button', {
        type: 'button', class: `action-item${it.danger ? ' danger' : ''}`, text: it.label,
        on: { click: () => { close(it.value ?? it.label); it.onSelect?.(); } },
      }));
    }
    const sheet = h('div', { class: 'action-sheet' }, group,
      h('div', { class: 'action-group' },
        h('button', { type: 'button', class: 'action-item cancel', text: '取消', on: { click: () => close(null) } })));
    root.replaceChildren(sheet);
    root.onclick = (e) => { if (e.target === root) close(null); };
    root.hidden = false;
  });
}

// ---------------------------------------------------------------- privacy & theme
function applyPrivacy(on) {
  app.privacy = !!on;
  const btn = $('#privacy-toggle');
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.setAttribute('aria-label', on ? '顯示金額' : '隱藏金額');
}

// ---------------------------------------------------------------- backup reminder banner
function backupStatus() {
  try { return app.backup?.getStatus?.() || null; } catch { return null; }
}
function remoteLastBackupMs(status) {
  const v = status && (status.lastBackupAt || status.last_backup_at || status.lastSyncedAt);
  const ms = v ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : NaN;
}
function showBanner(text, buttonText, onClick, tone = '') {
  const banner = $('#banner');
  banner.className = `banner${tone ? ` banner-${tone}` : ''}`;
  banner.replaceChildren(
    h('span', { class: 'banner-text', text }),
    h('button', { type: 'button', class: 'btn btn-primary', text: buttonText, on: { click: onClick } }));
  banner.hidden = false;
}
function refreshBanner() {
  const banner = $('#banner');
  const status = backupStatus();
  updateSyncDot(status);
  if (status?.state === 'conflict') {
    showBanner('⚠️ GitHub 遠端備份與本機不一致，自動備份已暫停，請選擇處理方式。', '處理', () => app.openSettings('github'), 'danger');
    return;
  }
  const txCount = app.list('transactions').length;
  const last = String(app.getPref('last_backup_at', '') || '');
  const fileMs = last ? Date.parse(last) : NaN;
  const lastMs = Math.max(Number.isFinite(fileMs) ? fileMs : 0, remoteLastBackupMs(status) || 0) || NaN;
  const stale = !Number.isFinite(lastMs) || (Date.now() - lastMs) > BACKUP_REMINDER_MS;
  const dirtySince = Number(localStorage.getItem(DIRTY_SINCE_KEY) || 0);
  const dirtyLong = String(app.getPref('sync_dirty', '0')) === '1' && dirtySince && (Date.now() - dirtySince) > DIRTY_REMINDER_MS
    && status && status.state !== 'unconfigured';
  if (txCount && dirtyLong) {
    showBanner('☁️ 已超過 24 小時有變更尚未上傳到 GitHub 備份。', '立即備份', () => app.openSettings('github'), 'warn');
    return;
  }
  if (!txCount || !stale) { banner.hidden = true; banner.replaceChildren(); return; }
  const text = Number.isFinite(lastMs)
    ? `已超過 3 天未備份（上次 ${new Date(lastMs).toISOString().slice(0, 10)}），建議備份一份。`
    : '帳本尚未備份過，建議存一份到 iPhone「檔案」或設定 GitHub 自動備份。';
  showBanner(`💾 ${text}`, '備份', () => app.openSettings('backup'));
}

// ---------------------------------------------------------------- sync status dot (header gear)
const DOT_LABEL = { unconfigured: '未設定 GitHub 備份', synced: '已同步', dirty: '待上傳', syncing: '備份中', conflict: '遠端衝突', error: '備份錯誤' };
function updateSyncDot(status = backupStatus()) {
  const btn = $('#settings-btn');
  if (!btn) return;
  let dot = btn.querySelector('.sync-dot');
  if (!dot) { dot = h('span', { class: 'sync-dot', 'aria-hidden': 'true' }); btn.appendChild(dot); }
  const state = status?.state || 'unconfigured';
  dot.dataset.state = state;
  btn.setAttribute('aria-label', `設定與備份（${DOT_LABEL[state] || state}）`);
}

// ---------------------------------------------------------------- GitHub encrypted auto-backup
const QUOTES_AUTO_SYNC_KEY = 'bk_quotes_auto_sync_at_v2';
const QUOTES_AUTO_SYNC_MS = 2 * 60 * 60 * 1000;
let quotesSyncInFlight = false;

async function maybeAutoSyncQuotes() {
  if (quotesSyncInFlight || navigator.onLine === false || !app.backup?.getConfig) return;
  try {
    const last = Number(localStorage.getItem(QUOTES_AUTO_SYNC_KEY) || 0);
    if (Number.isFinite(last) && Date.now() - last < QUOTES_AUTO_SYNC_MS) return;
  } catch { /* ignore */ }
  const hasInvest = app.list('securities').length > 0 || app.list('transactions').some((tx) => tx.type === '投資');
  if (!hasInvest) return;
  quotesSyncInFlight = true;
  try {
    const cfg = await app.backup.getConfig();
    if (!cfg?.enabled) return;
    const mod = await loadRouteMod('accounts');
    const ok = await mod?.autoSyncGithubQuotes?.(app);
    if (ok) {
      try { localStorage.setItem(QUOTES_AUTO_SYNC_KEY, String(Date.now())); } catch { /* ignore */ }
    }
  } catch { /* quiet background sync */ } finally {
    quotesSyncInFlight = false;
  }
}

async function initBackup() {
  try {
    const mod = await import('./crypto_backup.js');
    if (typeof mod.GitHubBackupManager !== 'function') throw new Error('GitHubBackupManager missing');
    app.backup = new mod.GitHubBackupManager(store);
    app.backupDefaultPath = mod.DEFAULT_BACKUP_PATH || 'backup/bookkeep.enc.json';
    app.backup.subscribe?.(() => { refreshBanner(); settingsSheet?.refresh?.(); });
  } catch (e) {
    console.warn('GitHub backup unavailable:', e?.message || e);
    app.backup = null;
    return;
  }
  const flush = () => { try { app.backup?.flushIfDirty?.(); } catch (e) { console.error(e); } };
  window.addEventListener('online', () => {
    if (String(app.getPref('sync_dirty', '0')) === '1') app.backup?.scheduleDebouncedBackup?.();
    maybeAutoSyncQuotes();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
    else if (document.visibilityState === 'visible') maybeAutoSyncQuotes();
  });
  window.addEventListener('pagehide', flush);
  onStoreChange();
  refreshBanner();
  maybeAutoSyncQuotes();
}
function onStoreChange() {
  const dirty = String(app.getPref('sync_dirty', '0')) === '1';
  try {
    if (dirty && !localStorage.getItem(DIRTY_SINCE_KEY)) localStorage.setItem(DIRTY_SINCE_KEY, String(Date.now()));
    if (!dirty) localStorage.removeItem(DIRTY_SINCE_KEY);
  } catch { /* ignore */ }
  if (dirty) { try { app.backup?.scheduleDebouncedBackup?.(); } catch (e) { console.error(e); } }
}

// ---------------------------------------------------------------- storage persistence
async function requestPersistence() {
  const d = app.diagnostics;
  if (!navigator.storage) { d.persisted = 'unsupported'; return; }
  try {
    let persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    if (!persisted && navigator.storage.persist) persisted = await navigator.storage.persist();
    d.persisted = !!persisted;
  } catch (e) {
    d.persisted = false;
    d.persistError = String(e?.message || e);
  }
  try {
    if (navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      d.usage = est.usage; d.quota = est.quota;
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- service worker (user-confirmed update)
let swRefreshing = false;
let swManualUpdate = false;
let swReloading = false;
const SW_RELOAD_FALLBACK_MS = 3000;
function reloadOnce() {
  if (swReloading) return;
  swReloading = true;
  location.reload();
}
function hasUnsavedEntry() {
  return !!(entrySheet?.isDirty() || app.getPref('draft', ''));
}
function syncSwDiagnostics(data) {
  if (!data || typeof data !== 'object') return;
  const d = app.diagnostics;
  if (data.version) d.swVersion = data.version;
  if (Number.isFinite(data.expectedCount)) d.swExpectedCount = data.expectedCount;
  if (Number.isFinite(data.cachedCount)) d.swCachedCount = data.cachedCount;
  if (typeof data.complete === 'boolean') d.swCacheComplete = data.complete;
}
function promptSwUpdate(reg) {
  const worker = reg.waiting;
  if (!worker) return;
  app.diagnostics.swStatus = '有新版本待更新';
  toast('有新版本，點此更新', {
    id: 'sw-update', duration: 0, actionLabel: '更新',
    onAction: async () => {
      if (entrySheet?.isDirty()) {
        await alertDialog('尚有未儲存的記錄', '請先儲存或取消正在編輯的記錄，再更新 App。');
        promptSwUpdate(reg);
        return;
      }
      swRefreshing = true;
      swManualUpdate = true;
      worker.postMessage('SKIP_WAITING');
      // iOS Safari occasionally never fires controllerchange after SKIP_WAITING.
      setTimeout(reloadOnce, SW_RELOAD_FALLBACK_MS);
    },
  });
}
/** The new worker already took control silently, but the user started typing: never drop it. */
function promptSwReload() {
  app.diagnostics.swStatus = '新版本已就緒，重新載入後生效';
  toast('新版本已就緒，儲存記錄後點此重新載入', {
    id: 'sw-update', duration: 0, actionLabel: '重新載入',
    onAction: async () => {
      if (entrySheet?.isDirty()) {
        await alertDialog('尚有未儲存的記錄', '請先儲存或取消正在編輯的記錄，再重新載入 App。');
        promptSwReload();
        return;
      }
      reloadOnce();
    },
  });
}
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) { app.diagnostics.swStatus = '此瀏覽器不支援'; return; }
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    app.diagnostics.swStatus = '需 HTTPS 才能離線';
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    app.diagnostics.swStatus = navigator.serviceWorker.controller ? '離線快取已啟用' : '首次安裝中（重新開啟後可離線）';
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      app.diagnostics.swStatus = '離線快取已啟用';
      if (!swRefreshing) { navigator.serviceWorker.controller?.postMessage('GET_VERSION'); return; }
      if (!swManualUpdate && hasUnsavedEntry()) {
        // Silent cold-start switch, but the user already began an entry: prompt instead of reloading.
        swRefreshing = false;
        navigator.serviceWorker.controller?.postMessage('GET_VERSION');
        promptSwReload();
        return;
      }
      reloadOnce();
    });
    navigator.serviceWorker.addEventListener('message', (e) => {
      const type = e.data && e.data.type;
      if (type === 'VERSION' || type === 'CACHE_STATUS' || type === 'PRECACHE_RESULT') syncSwDiagnostics(e.data);
    });
    navigator.serviceWorker.controller?.postMessage('GET_VERSION');
    navigator.serviceWorker.controller?.postMessage({ type: 'CACHE_STATUS' });
    if (reg.waiting && navigator.serviceWorker.controller) {
      // Cold start with a waiting worker: switch silently only when no draft is pending.
      if (!hasUnsavedEntry()) {
        swRefreshing = true;
        swManualUpdate = false;
        reg.waiting.postMessage('SKIP_WAITING');
        setTimeout(reloadOnce, SW_RELOAD_FALLBACK_MS);
        return;
      }
      promptSwUpdate(reg);
    }
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed') {
          if (navigator.serviceWorker.controller) promptSwUpdate(reg);
          else app.diagnostics.swStatus = '離線快取已啟用';
        }
      });
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  } catch (e) {
    app.diagnostics.swStatus = `註冊失敗：${e?.message || e}`;
  }
}

// ---------------------------------------------------------------- boot
function warmSecondaryModules() {
  ensureEntrySheet();
  ensureSettingsSheet();
  loadRouteMod('accounts').catch(() => {});
  loadRouteMod('history').catch(() => {});
  loadRouteMod('analysis').catch(() => {});
}

async function boot() {
  let cachedTheme = DEFAULT_THEME;
  try { cachedTheme = localStorage.getItem(THEME_CACHE_KEY) || DEFAULT_THEME; } catch { /* ignore */ }
  applyTheme(cachedTheme);
  try {
    await store.open();
    if (typeof store.loadAll === 'function') await store.loadAll();
  } catch (err) {
    console.error(err);
    app.diagnostics.bootError = String(err?.message || err);
    $('#view').replaceChildren(h('div', { class: 'card' },
      h('div', { class: 'card-title', text: '無法開啟本機帳本' }),
      h('p', { class: 'muted small', text: `${app.diagnostics.bootError}\n請確認未使用「私密瀏覽」，並允許網站資料儲存。` })));
    return;
  }

  const savedTheme = app.getPref('mobile_theme', DEFAULT_THEME) || DEFAULT_THEME;
  if (savedTheme !== cachedTheme) applyTheme(savedTheme);
  try { localStorage.setItem(THEME_CACHE_KEY, savedTheme); } catch { /* ignore */ }
  applyPrivacy(String(app.getPref('privacy_mode', '0')) === '1');

  // Tabs are wired only after the ledger is loaded so a mid-boot tap never renders an empty-state flash.
  for (const t of document.querySelectorAll('.tab')) {
    t.addEventListener('click', () => app.navigate(t.dataset.route, { resetScroll: true }));
  }
  $('#add-btn').addEventListener('click', () => app.openEntry());
  $('#settings-btn').addEventListener('click', () => app.openSettings());
  $('#privacy-toggle').addEventListener('click', async () => {
    applyPrivacy(!app.privacy);
    renderView({ resetScroll: false });
    await app.setPref('privacy_mode', app.privacy ? '1' : '0');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const as = $('#action-sheet');
    if (!as.hidden) { as.querySelector('.action-item.cancel')?.click(); return; }
    if (modalStack.length) { modalStack[modalStack.length - 1].click(); }
  });
  window.addEventListener('hashchange', () => {
    const r = location.hash.slice(1);
    if (ROUTES[r] && r !== app.route) app.navigate(r, { resetScroll: true });
  });

  try { store.subscribe?.(() => { balanceCache.rev = -1; scheduleRender(); onStoreChange(); refreshBanner(); }); } catch (e) { console.error(e); }

  const initial = location.hash.slice(1);
  app.navigate(ROUTES[initial] ? initial : 'home', { resetScroll: true });
  refreshBanner();

  // Resume an unsaved draft left by an unexpected close.
  const draft = app.getPref('draft', '');
  if (draft) ensureEntrySheet().then((s) => s?.offerDraftRestore?.(draft));

  // Defer background housekeeping & non-Home bundles until after the first Home frame paints.
  const afterPaint = () => {
    requestPersistence();
    registerServiceWorker();
    initBackup();
    warmSecondaryModules();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(afterPaint, 0));
  else setTimeout(afterPaint, 0);
}

boot().catch((err) => {
  console.error(err);
  const view = document.getElementById('view');
  if (view) view.textContent = `啟動失敗：${err?.message || err}`;
});
