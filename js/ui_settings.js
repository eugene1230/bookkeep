// Settings & Backup sheet: themes, import, iPhone file backup (Web Share), snapshot rollback, diagnostics.
import * as portable from './portable.js';
import * as ledger from './ledger_engine.js';
import { THEMES, THEME_ORDER, applyTheme, DEFAULT_THEME } from './themes.js';
import { openRecurringManager, recurringRows, pendingItems } from './ui_recurring.js';

const BACKUP_TITLE = '記帳備份';

function countRows(obj, name) {
  if (!obj || typeof obj !== 'object') return 0;
  const src = obj.tables || obj.data || obj;
  const v = src[name] ?? (name === 'recurring_transactions' ? src.recurring : undefined);
  return Array.isArray(v) ? v.length : 0;
}
function fmtTime(s) {
  if (!s) return '—';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return String(s);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

export function createSettingsSheet(app, root, { onClose } = {}) {
  const { h } = app;
  let backupFile = null;
  let backupBuiltRev = null;
  let snapshots = [];
  let importStatus = null; // {ok, text}
  // GitHub backup UI state (passwords live only in memory while the sheet is open).
  let ghConfig = null;
  let ghEditing = false;
  let ghBusy = '';
  let ghMessage = null; // {ok, text}
  const ghForm = { owner: '', repo: '', path: '', token: '', tokenExpiry: '', passphrase: '', confirm: '' };
  let catType = '支出';
  let isOpen = false;
  let swCaches = null; // Cache Storage names (bk-mobile-<hash>) for diagnostics
  let swCachedFiles = null; // cached asset count in the ACTIVE bk-mobile cache only
  let swExpectedFiles = 0; // PRECACHE_ASSETS length reported by the active worker (0 = unknown)
  let swCacheComplete = null; // true / false from the active worker, null when unknown
  let swPrecaching = false;

  // ------------------------------------------------------------ backup blob (pre-built so share() stays in the tap gesture)
  function buildBackupFile() {
    const rev = app.store.revision;
    if (backupFile && backupBuiltRev === rev && rev !== undefined) return backupFile;
    const bundle = portable.serializePortableBundle(app.store.state);
    const text = JSON.stringify(bundle, null, 1);
    const name = `bookkeep_mobile_backup_${stamp()}.json`;
    const type = 'application/json';
    try { backupFile = new File([text], name, { type }); } catch {
      backupFile = new Blob([text], { type });
      backupFile.name = name;
    }
    backupBuiltRev = rev;
    return backupFile;
  }

  async function markBackedUp(how) {
    await app.setPref('last_backup_at', new Date().toISOString());
    await app.setPref('last_backup_method', how);
    app.refreshBanner();
    render();
  }

  function shareBackup() {
    let file;
    try { file = buildBackupFile(); } catch (e) { app.alert('無法建立備份', String(e?.message || e)); return; }
    const canShareFiles = typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
      && file instanceof File && navigator.canShare({ files: [file] });
    if (canShareFiles) {
      // Called synchronously inside the tap handler so iOS keeps the user-activation.
      navigator.share({ files: [file], title: BACKUP_TITLE })
        .then(() => { markBackedUp('share'); app.toast('備份已送出，請確認已存到「檔案」'); })
        .catch((e) => { if (e && e.name !== 'AbortError') downloadBackup(file); });
      return;
    }
    downloadBackup(file);
  }
  function downloadBackup(file) {
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: file.name || `bookkeep_mobile_backup_${stamp()}.json`, style: { display: 'none' } });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
    markBackedUp('download');
    app.toast('已下載備份檔');
  }

  // ------------------------------------------------------------ import
  async function handleImportFile(file) {
    importStatus = null;
    if (!file) return;
    let obj;
    try {
      if (file.size > 200 * 1024 * 1024) throw new Error('檔案過大（超過 200 MB）');
      const text = await file.text();
      obj = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (e) {
      importStatus = { ok: false, text: `讀取失敗：${e instanceof SyntaxError ? 'JSON 格式不正確或檔案不完整' : e.message}` };
      render('import');
      return;
    }
    try {
      if (typeof portable.validatePortableBundle === 'function') portable.validatePortableBundle(obj);
    } catch (e) {
      importStatus = { ok: false, text: `檔案驗證失敗：${e?.message || e}（目前帳本未變更）` };
      render('import');
      return;
    }
    const nTx = countRows(obj, 'transactions');
    const nAcc = countRows(obj, 'accounts');
    const current = app.list('transactions').length;
    const ok = await app.confirm({
      title: '匯入並取代目前帳本？',
      message: `檔案：${file.name}\n交易 ${nTx.toLocaleString('en-US')} 筆、帳戶 ${nAcc} 個。\n\n目前手機帳本（${current.toLocaleString('en-US')} 筆交易）會先自動存成快照，可隨時一鍵復原。`,
      okText: '匯入', danger: current > 0,
    });
    if (!ok) return;
    try {
      await app.store.replaceFromPortable(obj, { saveSnapshot: true });
      importStatus = {
        ok: true,
        text: `匯入完成：交易 ${app.list('transactions').length.toLocaleString('en-US')} 筆、帳戶 ${app.list('accounts').length} 個、證券 ${app.list('securities').length} 檔。`,
      };
      backupFile = null;
      await loadSnapshots();
      app.toast('匯入完成');
      app.rerender();
    } catch (e) {
      console.error(e);
      importStatus = { ok: false, text: `匯入失敗：${e?.message || e}（目前帳本未變更）` };
    }
    render('import');
  }

  // ------------------------------------------------------------ snapshots
  async function loadSnapshots() {
    try {
      const r = await app.store.listSnapshots?.();
      snapshots = (Array.isArray(r) ? r : []).slice().sort((a, b) => String(b.created_at ?? b.createdAt ?? b.id).localeCompare(String(a.created_at ?? a.createdAt ?? a.id))).slice(0, 3);
    } catch (e) { console.error('listSnapshots', e); snapshots = []; }
  }
  async function restore(snap) {
    const ok = await app.confirm({
      title: '還原到此快照？',
      message: `將以 ${fmtTime(snap.created_at ?? snap.createdAt)} 的快照取代目前帳本。`,
      okText: '還原', danger: true,
    });
    if (!ok) return;
    try {
      await app.store.restoreSnapshot(snap.id);
      backupFile = null;
      await loadSnapshots();
      app.toast('已還原快照');
      app.rerender();
      render('snapshots');
    } catch (e) { app.alert('還原失敗', String(e?.message || e)); }
  }

  // ------------------------------------------------------------ open / close
  async function open(section) {
    isOpen = true;
    root.hidden = false;
    app.lockScroll(true);
    render(section);
    await Promise.all([loadSnapshots(), loadGhConfig(), loadSwCaches()]);
    render(section);
    // Pre-build the backup Blob so a later tap can call navigator.share() synchronously.
    setTimeout(() => { try { buildBackupFile(); } catch (e) { console.error(e); } }, 0);
  }
  function close() {
    isOpen = false;
    root.hidden = true;
    root.replaceChildren();
    importStatus = null;
    ghEditing = false;
    ghMessage = null;
    ghForm.token = ''; ghForm.passphrase = ''; ghForm.confirm = '';
    app.lockScroll(false);
    onClose?.();
  }
  /** Post a message to a service worker over a MessageChannel; resolves null on timeout or no reply. */
  function swRequest(target, message, timeoutMs) {
    return new Promise((resolve) => {
      if (!target || typeof MessageChannel === 'undefined') { resolve(null); return; }
      const ch = new MessageChannel();
      const timer = setTimeout(() => { ch.port1.onmessage = null; resolve(null); }, timeoutMs);
      ch.port1.onmessage = (ev) => { clearTimeout(timer); resolve(ev.data || null); };
      try { target.postMessage(message, [ch.port2]); } catch { clearTimeout(timer); resolve(null); }
    });
  }
  function applySwStatus(res) {
    const d = app.diagnostics;
    if (res.version) d.swVersion = res.version;
    if (Number.isFinite(res.expectedCount)) { d.swExpectedCount = res.expectedCount; swExpectedFiles = res.expectedCount; }
    if (Number.isFinite(res.cachedCount)) { d.swCachedCount = res.cachedCount; swCachedFiles = res.cachedCount; }
    swCacheComplete = typeof res.complete === 'boolean' ? res.complete : null;
    d.swCacheComplete = swCacheComplete;
  }
  async function loadSwCaches() {
    try {
      const controller = 'serviceWorker' in navigator ? navigator.serviceWorker.controller : null;
      const res = controller ? await swRequest(controller, { type: 'CACHE_STATUS' }, 1500) : null;
      let keys = [];
      try { if ('caches' in window) keys = (await caches.keys()).filter((k) => k.startsWith('bk-mobile-')); } catch { keys = []; }
      swCaches = keys;
      if (res && res.type === 'CACHE_STATUS') { applySwStatus(res); return; }
      // Fallback (older worker / not yet controlling): inspect only the active version's cache.
      const d = app.diagnostics;
      const active = (d.swVersion && keys.includes(d.swVersion)) ? d.swVersion : keys[keys.length - 1];
      swCachedFiles = active ? (await (await caches.open(active)).keys()).length : 0;
      swExpectedFiles = Number(d.swExpectedCount) || 0;
      swCacheComplete = swExpectedFiles > 0 ? swCachedFiles >= swExpectedFiles : null;
    } catch {
      swCaches = [];
      swCachedFiles = 0;
      swCacheComplete = null;
    }
  }
  function swCacheReady() {
    if (swCacheComplete === true) return true;
    return swCacheComplete !== false && swExpectedFiles > 0 && (swCachedFiles || 0) >= swExpectedFiles;
  }
  async function warmOfflineCache() {
    if (swPrecaching) return;
    if (!('serviceWorker' in navigator)) { app.toast('此瀏覽器不支援離線快取'); return; }
    if (!navigator.onLine) {
      await loadSwCaches();
      render('diag');
      app.toast(swCacheReady()
        ? `目前已離線，離線快取完整（${swCachedFiles} / ${swExpectedFiles} 檔），可離線記帳`
        : '目前離線且快取尚不完整，請連網後再試');
      return;
    }
    swPrecaching = true;
    render('diag');
    try {
      const reg = await navigator.serviceWorker.getRegistration('./') || await navigator.serviceWorker.register('./sw.js', { scope: './' });
      // A new deployment installs into its own version cache; repair below never mixes versions.
      await reg.update().catch(() => {});
      const target = navigator.serviceWorker.controller || reg.active;
      if (!target) {
        await loadSwCaches();
        app.toast('離線快取安裝中，請重新開啟 App 一次');
        return;
      }
      const res = await swRequest(target, { type: 'PRECACHE_NOW' }, 20000);
      if (res && res.ok) {
        applySwStatus(res);
        app.diagnostics.swStatus = '離線快取已啟用';
        const counts = `${res.cachedCount} / ${res.expectedCount} 檔`;
        if (res.complete === false) app.toast(`離線快取仍不完整（${counts}），請稍後再試`);
        else if (Number(res.repairedCount) > 0) app.toast(`已補齊 ${res.repairedCount} 檔（${counts}）`);
        else app.toast(`離線快取已完整就緒（${counts}）`);
      } else if (res && res.error) {
        await loadSwCaches();
        app.toast(`離線快取補齊失敗：${res.error}`);
      } else {
        await loadSwCaches();
        app.toast(swCacheReady()
          ? `離線快取已完整就緒（${swCachedFiles} / ${swExpectedFiles} 檔）`
          : '已觸發快取更新，請重新開啟 App 確認');
      }
      if (reg.waiting) app.toast('有新版本待更新，請點「更新」後重新載入');
    } catch (e) {
      app.toast(`離線預載失敗：${e?.message || e}`);
    } finally {
      swPrecaching = false;
      render('diag');
    }
  }
  /** Re-render while open (called by main.js when the backup status changes). */
  function refresh() { if (isOpen && !root.hidden) render(); }

  // ------------------------------------------------------------ GitHub encrypted backup
  const mgr = () => app.backup || null;
  async function loadGhConfig() {
    try { ghConfig = (await mgr()?.getConfig?.()) || null; } catch (e) { console.error('getConfig', e); ghConfig = null; }
    const configured = !!(ghConfig && (ghConfig.owner || ghConfig.repo));
    if (!ghEditing) {
      ghForm.owner = ghConfig?.owner || '';
      ghForm.repo = ghConfig?.repo || '';
      ghForm.path = ghConfig?.path || app.backupDefaultPath || 'backup/bookkeep.enc.json';
      ghForm.tokenExpiry = ghConfig?.tokenExpiry || '';
    }
    return configured;
  }
  const userTxCount = () => app.list('transactions').length;
  async function ghRun(label, fn) {
    if (ghBusy) return;
    ghBusy = label; ghMessage = null; render();
    try {
      const msg = await fn();
      if (msg) ghMessage = { ok: true, text: msg };
    } catch (e) {
      console.error(e);
      ghMessage = { ok: false, text: String(e?.message || e) };
    } finally {
      ghBusy = '';
      await loadGhConfig();
      app.refreshBanner?.();
      render();
    }
  }
  function askPassphrase(title, message) {
    const input = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', placeholder: '留空則使用本機已儲存的金鑰' });
    return app.modal({
      title, message, body: h('label', { class: 'field' }, h('span', { class: 'field-label', text: '備份加密密碼' }), input),
      actions: [{ label: '取消', value: null }, { label: '繼續', kind: 'primary', onClick: () => true, value: 'ok' }],
    }).then((v) => (v === 'ok' ? { passphrase: input.value } : null));
  }
  async function restoreRemote({ skipConfirm = false, passphrase } = {}) {
    let pass = passphrase;
    if (pass === undefined) {
      const r = await askPassphrase('從遠端還原', '將下載並解密 GitHub 上的備份，取代目前手機帳本（會先自動保存本機快照）。');
      if (!r) return;
      pass = r.passphrase;
    }
    if (!skipConfirm) {
      const ok = await app.confirm({ title: '以遠端備份取代本機帳本？', message: `目前手機帳本 ${userTxCount()} 筆交易會先存成快照，可在「匯入前快照」一鍵復原。`, okText: '還原', danger: true });
      if (!ok) return;
    }
    await ghRun('還原中…', async () => {
      await mgr().restoreFromRemote({ passphrase: pass || undefined });
      backupFile = null;
      await loadSnapshots();
      app.rerender();
      return `已從遠端還原：交易 ${userTxCount().toLocaleString('en-US')} 筆。`;
    });
  }
  async function testAndSave() {
    const f = ghForm;
    const configured = !!(ghConfig && (ghConfig.owner || ghConfig.repo));
    if (!f.owner.trim() || !f.repo.trim()) { ghMessage = { ok: false, text: '請輸入 GitHub 帳號與私人倉庫名稱' }; render(); return; }
    if (!f.token.trim() && !configured) { ghMessage = { ok: false, text: '請輸入 Fine-grained PAT' }; render(); return; }
    if (!f.passphrase && !configured) { ghMessage = { ok: false, text: '請設定備份加密密碼' }; render(); return; }
    if (f.passphrase && f.passphrase.length < 8) { ghMessage = { ok: false, text: '備份加密密碼至少 8 個字元' }; render(); return; }
    if (f.passphrase !== f.confirm) { ghMessage = { ok: false, text: '兩次輸入的加密密碼不一致' }; render(); return; }
    let result = null;
    const passphrase = f.passphrase;
    await ghRun('測試連線中…', async () => {
      result = await mgr().saveConfig({
        owner: f.owner.trim(), repo: f.repo.trim(), path: (f.path || '').trim() || undefined,
        token: f.token.trim() || undefined, tokenExpiry: f.tokenExpiry || '', passphrase: passphrase || undefined,
      });
      ghEditing = false;
      f.token = ''; f.passphrase = ''; f.confirm = '';
      return '連線成功，設定已儲存。之後每次記帳約 30 秒後會自動加密備份。';
    });
    if (result && result.remoteExists && userTxCount() === 0) {
      const ok = await app.confirm({ title: '偵測到遠端已有備份', message: '偵測到遠端已有備份，要直接還原嗎？\n（目前手機沒有交易記錄）', okText: '直接還原', cancelText: '稍後' });
      if (ok) await restoreRemote({ skipConfirm: true, passphrase });
    }
  }
  async function forceLocal() {
    const ok = await app.confirm({
      title: '以本機強制覆蓋遠端？',
      message: '將以手機目前的帳本加密覆蓋 GitHub 上的備份（遠端舊版本仍完整保留在 Git 歷史紀錄中）。如需額外留存本機檔，可先取消並使用「立即備份到檔案」。',
      okText: '強制覆蓋', danger: true,
    });
    if (!ok) return;
    await ghRun('覆蓋中…', async () => { await mgr().backupNow({ force: true }); return '已以本機帳本覆蓋遠端備份。'; });
  }
  const STATE_LABEL = { unconfigured: '未設定', synced: '已同步', dirty: '待上傳', syncing: '備份中…', conflict: '遠端衝突', error: '錯誤' };
  function ghField(label, key, attrs = {}, hint) {
    const input = h('input', { class: 'input', value: ghForm[key], autocomplete: 'off', ...attrs, 'data-gh': key });
    input.addEventListener('input', () => { ghForm[key] = input.value; });
    return h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), input, hint ? h('div', { class: 'hint', style: { 'margin-top': '6px' }, text: hint }) : null);
  }
  function githubGroup() {
    const m = mgr();
    if (!m) {
      return group('github', 'GitHub 私人倉庫自動加密備份', null,
        h('div', { class: 'placeholder', text: '加密備份模組載入中或此瀏覽器不支援（需 iOS 16.4+）。' }));
    }
    let status = {};
    try { status = m.getStatus?.() || {}; } catch { status = {}; }
    const configured = !!(ghConfig && (ghConfig.owner || ghConfig.repo));
    const state = configured ? (status.state || 'dirty') : 'unconfigured';
    // last_backup_at is shared with file backups; only show it as a GitHub time when the last method was github.
    const lastAt = String(app.getPref('last_backup_method', '')) === 'github' ? (status.lastBackupAt || '') : '';
    const expiry = ghConfig?.tokenExpiry || '';
    const daysLeft = expiry ? Math.ceil((Date.parse(`${expiry}T23:59:59`) - Date.now()) / 86400000) : null;
    const children = [
      h('div', { class: 'gh-status-row ios-row' },
        h('span', { class: `status-pill state-${state}`, 'data-state': state, text: STATE_LABEL[state] || state }),
        h('span', { class: 'muted small', text: lastAt ? `上次備份 ${fmtTime(lastAt)}` : '尚未備份到 GitHub' })),
    ];
    if (configured) children.push(kv('倉庫', `${ghConfig.owner}/${ghConfig.repo}`), kv('檔案路徑', ghConfig.path || '—'));
    const statusError = status.lastError || status.error || '';
    if (statusError && state === 'error') children.push(h('p', { class: 'sheet-error', style: { margin: '8px 2px 0' }, text: String(statusError) }));
    if (daysLeft !== null && daysLeft <= 14) {
      children.push(h('div', { class: 'gh-warning', text: daysLeft < 0 ? `⚠️ GitHub Token 已於 ${expiry} 到期，請重新產生並更新設定。` : `⚠️ GitHub Token 將於 ${daysLeft} 天後（${expiry}）到期，請提早更新。` }));
    }
    if (state === 'conflict') {
      children.push(h('div', { class: 'conflict-box', role: 'alert' },
        h('strong', { text: '遠端備份與本機不一致' }),
        h('p', { text: '遠端備份已變更，自動備份已暫停。請選擇要保留的版本。' }),
        h('button', { type: 'button', class: 'btn btn-block', disabled: !!ghBusy, text: '下載遠端還原（先存本機快照）', on: { click: () => restoreRemote() } }),
        h('button', { type: 'button', class: 'btn btn-danger btn-block', style: { 'margin-top': '8px' }, disabled: !!ghBusy, text: '以本機強制覆蓋遠端', on: { click: forceLocal } })));
    }
    if (!configured || ghEditing) {
      children.push(h('div', { class: 'gh-form' },
        ghField('GitHub 帳號／擁有者', 'owner', { type: 'text', autocapitalize: 'off', spellcheck: 'false', placeholder: 'your-name' }),
        ghField('私人倉庫名稱', 'repo', { type: 'text', autocapitalize: 'off', spellcheck: 'false', placeholder: 'bookkeep-backup' }),
        ghField('備份檔案路徑', 'path', { type: 'text', autocapitalize: 'off', spellcheck: 'false' }),
        ghField('Fine-grained PAT', 'token', { type: 'password', placeholder: configured ? '留空沿用已儲存的 Token' : 'github_pat_…' },
          '僅需單一私人倉庫 Contents: Read & Write 權限；Token 只存在這台 iPhone，不會寫入任何備份檔。'),
        ghField('Token 到期日（選填，到期前 14 天提醒）', 'tokenExpiry', { type: 'date' }),
        ghField('備份加密密碼', 'passphrase', { type: 'password', autocomplete: 'new-password', placeholder: configured ? '留空沿用已儲存的金鑰' : '至少 8 個字元' }),
        ghField('確認加密密碼', 'confirm', { type: 'password', autocomplete: 'new-password' }),
        h('div', { class: 'gh-notice', text: '還原遠端備份需要此密碼。裝置解鎖後可自動備份，無獨立 Face ID 鎖定。' }),
        h('div', { class: 'btn-row' },
          configured ? h('button', { type: 'button', class: 'btn', text: '取消', on: { click: () => { ghEditing = false; ghMessage = null; loadGhConfig().then(() => render()); } } }) : null,
          h('button', { type: 'button', class: 'btn btn-primary', disabled: !!ghBusy, text: ghBusy === '測試連線中…' ? ghBusy : '測試並儲存設定', on: { click: testAndSave } }))));
    } else {
      children.push(h('div', { class: 'btn-row', style: { 'margin-top': '10px' } },
        h('button', { type: 'button', class: 'btn btn-primary', disabled: !!ghBusy || state === 'conflict', text: ghBusy || '立即備份', on: { click: () => ghRun('備份中…', async () => { await m.backupNow({ force: false }); return '已完成加密備份。'; }) } }),
        h('button', { type: 'button', class: 'btn', disabled: !!ghBusy, text: '從遠端還原', on: { click: () => restoreRemote() } })));
      children.push(h('div', { class: 'btn-row', style: { 'margin-top': '8px' } },
        h('button', { type: 'button', class: 'btn', text: '編輯設定', on: { click: () => { ghEditing = true; render(); } } }),
        h('button', { type: 'button', class: 'btn btn-danger', text: '清除連線設定', on: { click: async () => {
          const ok = await app.confirm({ title: '清除 GitHub 連線設定？', message: '會刪除本機儲存的 Token 與加密金鑰；GitHub 上已存在的備份不受影響。', okText: '清除', danger: true });
          if (ok) await ghRun('清除中…', async () => { await m.clearConfig(); return '已清除連線設定。'; });
        } } })));
    }
    if (ghMessage) children.push(h('p', { class: ghMessage.ok ? 'income gh-message' : 'sheet-error gh-message', style: { margin: '10px 2px 0', 'white-space': 'pre-line' }, text: ghMessage.text }));
    return group('github', 'GitHub 私人倉庫自動加密備份', '備份在本機加密後才上傳。', ...children);
  }

  // ------------------------------------------------------------ category manager
  function promptText(title, label, placeholder) {
    const input = h('input', { class: 'input', type: 'text', placeholder, autocomplete: 'off' });
    return app.modal({
      title, body: h('label', { class: 'field' }, h('span', { class: 'field-label', text: label }), input),
      actions: [{ label: '取消', value: null }, {
        label: '新增', kind: 'primary', value: 'ok',
        onClick: () => { if (!input.value.trim()) throw new Error(`請輸入${label}`); return true; },
      }],
    }).then((v) => (v === 'ok' ? input.value.trim() : null));
  }
  async function addCat(main, sub = '') {
    try {
      if (typeof ledger.addCategory !== 'function') throw new Error('帳務引擎尚未提供分類管理');
      await ledger.addCategory(app.store, catType, main, sub);
      app.toast(`已新增${sub ? `子分類「${sub}」` : `主分類「${main}」`}`);
    } catch (e) { await app.alert('無法新增分類', String(e?.message || e)); }
    render();
  }
  async function deleteCat(main, sub = '') {
    const ok = await app.confirm({
      title: `刪除${sub ? `子分類「${main} / ${sub}」` : `主分類「${main}」`}？`,
      message: '刪除只影響之後的新增選單，不改動既有歷史交易。', okText: '刪除', danger: true,
    });
    if (!ok) return;
    try {
      if (typeof ledger.deleteCategory !== 'function') throw new Error('帳務引擎尚未提供分類管理');
      await ledger.deleteCategory(app.store, catType, main, sub);
      app.toast('已刪除分類');
    } catch (e) { await app.alert('無法刪除分類', String(e?.message || e)); }
    render();
  }
  function categoryGroup() {
    let mains = [];
    try { mains = ledger.categoriesFor(app.state, catType) || []; } catch (e) { console.error(e); }
    const list = h('div', { class: 'cat-list' });
    for (const main of mains) {
      let subs = [];
      try { subs = ledger.subcategoriesFor(app.state, catType, main) || []; } catch { subs = []; }
      list.appendChild(h('div', { class: 'cat-item ios-row', 'data-main': main },
        h('div', { class: 'cat-head' },
          h('span', { class: 'cat-icon', text: app.categoryIcon(main, catType) }),
          h('span', { class: 'cat-name', text: main }),
          h('button', { type: 'button', class: 'btn btn-sm', text: '＋子分類', on: { click: async () => { const s = await promptText(`新增「${main}」子分類`, '子分類名稱', '例如 宵夜'); if (s) addCat(main, s); } } }),
          h('button', { type: 'button', class: 'icon-btn cat-del', 'aria-label': `刪除主分類 ${main}`, text: '✕', on: { click: () => deleteCat(main) } })),
        subs.length ? h('div', { class: 'cat-subs' }, subs.map((s) => h('span', { class: 'cat-chip', 'data-sub': s },
          h('span', { text: s }),
          h('button', { type: 'button', class: 'cat-chip-del', 'aria-label': `刪除子分類 ${s}`, text: '✕', on: { click: () => deleteCat(main, s) } })))) : null));
    }
    return group('categories', '分類管理', null,
      h('div', { class: 'seg compact' }, ['支出', '收入'].map((t) => h('button', {
        type: 'button', class: `seg-btn${t === catType ? ' active' : ''}`, text: t,
        on: { click: () => { catType = t; render(); } },
      }))),
      mains.length ? list : h('div', { class: 'muted small', text: '尚無分類。' }),
      h('button', { type: 'button', class: 'btn btn-block', style: { 'margin-top': '10px' }, text: '＋ 新增主分類', on: { click: async () => { const m = await promptText(`新增${catType}主分類`, '主分類名稱', '例如 寵物'); if (m) addCat(m); } } }));
  }

  // ------------------------------------------------------------ render
  function kv(k, v) { return h('div', { class: 'kv ios-row' }, h('span', { text: k }), h('span', { class: 'v', text: v })); }
  function group(id, title, desc, ...children) {
    return h('section', { class: 'settings-group ios-group', id: `settings-${id}` },
      h('h3', { text: title }), desc ? h('p', { class: 'small muted', text: desc }) : null, ...children);
  }

  function render(section) {
    const prevScroll = root.querySelector('.sheet-body')?.scrollTop || 0;
    const header = h('header', { class: 'sheet-header' },
      h('span'),
      h('h2', { class: 'sheet-title', text: '設定與備份' }),
      h('button', { type: 'button', class: 'sheet-btn right strong', text: '完成', on: { click: close } }));
    const body = h('div', { class: 'sheet-body' });

    // Themes
    const current = String(app.getPref('mobile_theme', DEFAULT_THEME) || DEFAULT_THEME);
    body.appendChild(group('theme', '外觀主題', null,
      h('div', { class: 'swatch-row' }, THEME_ORDER.map((id) => {
        const t = THEMES[id];
        return h('button', {
          type: 'button', class: `theme-opt${id === current ? ' active' : ''}`, style: { background: t.colors.panel, color: t.colors.text },
          'aria-pressed': id === current ? 'true' : 'false',
          on: { click: async () => { applyTheme(id); try { localStorage.setItem('bk_mobile_theme_cache', id); } catch { /* ignore */ } await app.setPref('mobile_theme', id); render('theme'); } },
        },
        h('span', { class: 'theme-name', text: `${t.name}${id === DEFAULT_THEME ? '（預設）' : ''}` }),
        h('span', { class: 'theme-swatches' }, ['bg', 'accent', 'income', 'expense'].map((k) => h('i', { style: { background: t.colors[k] } }))));
      }))));

    // Backup to Files
    const last = String(app.getPref('last_backup_at', '') || '');
    const txCount = app.list('transactions').length;
    body.appendChild(group('backup', '備份到 iPhone「檔案」', 'JSON 備份不含密碼或金鑰。',
      kv('上次備份', last ? fmtTime(last) : '尚未備份'),
      h('button', { type: 'button', class: 'btn btn-primary btn-block', style: { 'margin-top': '10px' }, text: '立即備份到「檔案」', disabled: !txCount && !app.list('accounts').length, on: { click: shareBackup } })));

    // Import
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
    fileInput.addEventListener('change', () => { const f = fileInput.files?.[0]; fileInput.value = ''; handleImportFile(f); });
    body.appendChild(group('import', '匯入搬家檔／備份檔', '匯入前會自動保存快照。',
      fileInput,
      h('button', { type: 'button', class: 'btn btn-block', text: '選擇 JSON 檔案…', on: { click: () => fileInput.click() } }),
      importStatus ? h('p', { class: importStatus.ok ? 'income' : 'sheet-error', style: { margin: '10px 2px 0', 'white-space': 'pre-line' }, text: importStatus.text }) : null));

    // Snapshots
    body.appendChild(group('snapshots', '匯入前快照', null,
      snapshots.length
        ? snapshots.map((s) => {
          const created = s.created_at ?? s.createdAt ?? s.saved_at;
          const n = s.tx_count ?? s.transaction_count ?? countRows(s.bundle, 'transactions');
          const label = s.reason || s.label || s.note || `匯入前快照${s.revision !== undefined ? `（版本 ${s.revision}）` : ''}`;
          return h('div', { class: 'snapshot-row ios-row' },
            h('div', { class: 'snap-main' },
              h('div', { text: `${fmtTime(created)}` }),
              h('div', { class: 'muted small', text: `${label}${n !== undefined && n !== null ? ` · ${Number(n).toLocaleString('en-US')} 筆交易` : ''}` })),
            h('button', { type: 'button', class: 'btn', text: '還原', on: { click: () => restore(s) } }));
        })
        : h('div', { class: 'muted small', text: '目前沒有快照。' })));

    body.appendChild(githubGroup());

    // Recurring manager entry
    const recRows = recurringRows(app);
    let dueCount = 0;
    try { dueCount = pendingItems(app).length; } catch { dueCount = 0; }
    body.appendChild(group('recurring', '定期交易管理', null,
      kv('規則', `${recRows.filter((r) => Number(r.active ?? 1)).length} 筆啟用 · ${recRows.filter((r) => !Number(r.active ?? 1)).length} 筆暫停${dueCount ? ` · ${dueCount} 筆到期` : ''}`),
      h('button', { type: 'button', class: 'btn btn-block', id: 'settings-open-recurring', style: { 'margin-top': '10px' }, text: '開啟定期交易管理', on: { click: () => openRecurringManager(app) } })));

    body.appendChild(categoryGroup());

    // Diagnostics
    const d = app.diagnostics;
    const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
    const offlineStatus = swCachedFiles === null ? '檢查中'
      : swCacheReady() ? `離線已就緒 (${swCachedFiles}/${swExpectedFiles || swCachedFiles})`
        : '離線快取未完成';
    const diagOpen = section === 'diag' || !!root.querySelector('#diag-details')?.open;
    const details = h('details', { class: 'diag-details', id: 'diag-details', open: diagOpen },
      h('summary', { text: `本機診斷 · ${offlineStatus}` }),
      kv('儲存空間持久化', d.persisted === true ? '✅ 已啟用（不易被系統清除）' : d.persisted === 'unsupported' ? '此瀏覽器不支援' : d.persisted === false ? '⚠️ 未授權，請加入主畫面並定期備份' : '檢查中…'),
      kv('已使用空間', d.usage !== undefined ? `${fmtBytes(d.usage)}${d.quota ? ` / ${fmtBytes(d.quota)}` : ''}` : '—'),
      kv('離線快取（Service Worker）', d.swStatus || '—'),
      kv('離線檔案快取', swCachedFiles === null
        ? '檢查中…'
        : swCacheReady()
          ? `✅ 已就緒（${swCachedFiles} / ${swExpectedFiles || swCachedFiles} 檔）`
          : `⚠️ 尚未完整快取（${swCachedFiles} / ${swExpectedFiles || '?'} 檔，請連網點下方按鈕補齊）`),
      h('div', { class: 'kv ios-row', id: 'diag-sw-version' }, h('span', { text: '快取版本' }),
        h('span', { class: 'v', text: d.swVersion || (swCaches && swCaches.length ? swCaches.join('、') : swCaches ? '尚未快取' : '檢查中…') })),
      kv('網路狀態', navigator.onLine ? '連線中' : '離線'),
      kv('主畫面 App 模式', standalone ? '是' : '否（建議從 Safari「加入主畫面」）'),
      kv('交易筆數', txCount.toLocaleString('en-US')),
      kv('帳戶數', String(app.list('accounts').length)),
      kv('證券數', String(app.list('securities').length)),
      kv('定期規則', String(app.list('recurring_transactions').length || app.list('recurring').length)),
      kv('本機版本號（revision）', String(app.store.revision ?? '—')),
      kv('資料格式', String(portable.PORTABLE_FORMAT || 'bookkeep-portable-v1')),
      h('button', {
        type: 'button', class: 'btn btn-block', id: 'diag-precache-btn', style: { 'margin-top': '10px' },
        disabled: swPrecaching,
        text: swPrecaching ? '預載離線檔案中…' : '檢查並預載離線檔案',
        on: { click: warmOfflineCache },
      }));
    body.appendChild(h('section', { class: 'settings-group ios-group', id: 'settings-diag' }, details));

    body.appendChild(h('p', { class: 'muted small', style: { 'text-align': 'center', margin: '8px 0 0' }, text: '記帳管理 Mobile · 帳本只存在這台 iPhone（IndexedDB）' }));

    root.replaceChildren(header, body);
    if (section) {
      const target = body.querySelector(`#settings-${section}`);
      if (target) {
        requestAnimationFrame(() => {
          const top = target.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
          body.scrollTop = Math.max(0, top - 12);
        });
      }
    } else {
      body.scrollTop = prevScroll;
    }
  }

  return { open, close, refresh };
}
