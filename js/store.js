import { DEFAULT_CATEGORY_TREE, PORTABLE_FORMAT, SCHEMA_VERSION, newUid } from "./domain.js";
import { normalizePortableBundle, serializePortableBundle } from "./portable.js";

const schema = {
  transactions: ["uid", "tx_date", "seq", "receivable_key"],
  accounts: ["name", "sort_order"],
  categories: ["key", "seq"],
  projects: ["name", "sort_order"],
  recurring_transactions: ["seq"],
  securities: ["ticker", "sort_order"],
  market_history: ["seq", "record_date"],
  meta: ["key"],
  secrets: ["key"],
  snapshots: ["id"],
};
const tables = Object.keys(schema).filter(name => name !== "snapshots" && name !== "secrets");
const initialized = "category_catalog_initialized";
const LOCAL_ONLY_META_KEYS = new Set([
  "draft", "mobile_theme", "privacy_mode", "accounts_section_mode", "investment_section_mode",
  "last_backup_at", "last_backup_method", "sync_dirty", "local_revision", "last_synced_sha",
  "storage_persisted", "entry_last_used", "gh_backup_config",
]);

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function complete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error("資料庫寫入已取消"));
  });
}

async function read(tx, names = tables) {
  const entries = await Promise.all(names.map(async name => [name, await request(tx.objectStore(name).getAll())]));
  return Object.fromEntries(entries);
}

const TABLE_ORDER = {
  accounts: ["sort_order"],
  projects: ["sort_order"],
  categories: ["tx_type", "main_order", "sub_order"],
  transactions: ["tx_date"],
  recurring_transactions: ["next_due"],
  securities: ["sort_order"],
  market_history: ["record_date"],
};
const DATA_TABLES = Object.keys(TABLE_ORDER);

function cmpField(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTableRow(table, a, b) {
  for (const key of TABLE_ORDER[table]) {
    const cmp = cmpField(a[key] ?? "", b[key] ?? "");
    if (cmp) return cmp;
  }
  return a.seq - b.seq;
}

function freezeRows(rows) {
  for (const row of rows) Object.freeze(row);
  return Object.freeze(rows);
}

function hydrateTable(table, rows) {
  let ordered = true;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (table === "transactions" || table === "recurring_transactions") row.report_amount ??= null;
    if (table === "categories") row.key = [row.tx_type, row.main, row.sub ?? ""].join("\0");
    if (ordered && i && compareTableRow(table, rows[i - 1], row) > 0) ordered = false;
    Object.freeze(row);
  }
  if (!ordered) rows.sort((a, b) => compareTableRow(table, a, b));
  return Object.freeze(rows);
}

function ledgerMeta(rows) {
  const entries = [];
  for (const { key, value } of rows) {
    if (typeof key === "string" && !key.startsWith("secret_")
        && !["__proto__", "constructor", "prototype"].includes(key)) entries.push([key, String(value)]);
  }
  return Object.freeze(Object.fromEntries(entries));
}

function ledgerState(rows) {
  const state = { meta: ledgerMeta(rows.meta) };
  for (const table of DATA_TABLES) state[table] = hydrateTable(table, rows[table]);
  return state;
}

function canonicalizeChanges(handles, current, rows) {
  // Empty tables let the portable validator check only the requested data stores.
  const bundle = { format: PORTABLE_FORMAT, schema_version: SCHEMA_VERSION, meta: {} };
  for (const table of DATA_TABLES) bundle[table] = rows[table] ?? [];
  const normalized = normalizePortableBundle(bundle);
  const next = { ...current, meta: ledgerMeta(rows.meta) };
  for (const table of DATA_TABLES) {
    if (!Object.hasOwn(rows, table)) continue;
    const original = new Map(rows[table].map(row => [row.seq, row]));
    const clean = normalized[table];
    if (table === "categories") {
      for (const row of clean) {
        const old = original.get(row.seq);
        if (old.key !== row.key) handles.categories.delete(old.key);
      }
    }
    for (const row of clean) {
      const old = original.get(row.seq);
      if (Object.keys(old).length !== Object.keys(row).length
          || Object.entries(row).some(([key, value]) => !Object.hasOwn(old, key) || !Object.is(old[key], value))) {
        handles[table].put(row);
      }
    }
    next[table] = freezeRows(clean);
  }
  for (const { key, value, ...extra } of rows.meta) {
    if (typeof key !== "string" || !key) throw new Error("設定資料缺少有效識別欄位");
    if (typeof value !== "string" || Object.keys(extra).length) handles.meta.put({ key, value: String(value) });
  }
  return next;
}

function needsDefaultCategories(rows) {
  return !rows.categories.length && !rows.meta.some(row => row.key === initialized && row.value === "1");
}

function writeLedger(tx, state) {
  for (const name of tables) {
    const store = tx.objectStore(name);
    store.clear();
    const rows = name === "meta"
      ? Object.entries(state.meta).map(([key, value]) => ({ key, value }))
      : state[name];
    for (const row of rows) store.put(row);
  }
}

function snapshotOrder(a, b) {
  return b.revision - a.revision || b.created_at.localeCompare(a.created_at);
}

export class LedgerStore {
  constructor() {
    this.db = null;
    this.state = { ...Object.fromEntries(tables.map(name => [name, []])), meta: {} };
    this.revision = 0;
    this.listeners = new Set();
    this.pending = Promise.resolve();
    this.loaded = false;
  }

  async open() {
    if (!this.db) {
      this.opening ??= this._open();
      try {
        await this.opening;
      } finally {
        this.opening = null;
      }
    }
    return this;
  }

  async _open() {
    const req = indexedDB.open("bookkeep_mobile_v1", 1);
    req.onupgradeneeded = () => {
      for (const [name, [keyPath, ...indexes]] of Object.entries(schema)) {
        const store = req.result.createObjectStore(name, { keyPath });
        for (const index of indexes) store.createIndex(index, index);
      }
    };
    this.db = await request(req);
    this.db.onversionchange = () => {
      this.db.close();
      this.db = null;
    };
  }

  _enqueue(work) {
    const result = this.pending.then(work);
    this.pending = result.catch(() => {});
    return result;
  }

  _publish(state) {
    this.state = Object.freeze(state);
    this.loaded = true;
    this.revision = Number(state.meta.local_revision) || 0;
    for (const listener of this.listeners) {
      try {
        listener(this.state, this.revision);
      } catch (error) {
        console.error(error);
      }
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async loadAll() {
    return this._enqueue(async () => {
      await this.open();
      // Fast path: readonly transaction avoids WebKit IndexedDB write lock & fsync on every launch.
      const roTx = this.db.transaction(tables, "readonly");
      let rows = await read(roTx);
      if (needsDefaultCategories(rows)) {
        const rwTx = this.db.transaction(tables, "readwrite");
        const finished = complete(rwTx);
        finished.catch(() => {});
        try {
          rows = await read(rwTx);
          if (needsDefaultCategories(rows)) {
            const categories = rwTx.objectStore("categories");
            let seq = 0;
            for (const [tx_type, mains] of Object.entries(DEFAULT_CATEGORY_TREE)) {
              mains.forEach(([main, subs], main_order) => {
                for (const [sub_order, sub] of ["", ...subs].entries()) {
                  const row = { key: [tx_type, main, sub].join("\0"), seq: ++seq, tx_type, main, sub, main_order, sub_order };
                  categories.put(row);
                  rows.categories.push(row);
                }
              });
            }
            const marker = { key: initialized, value: "1" };
            rwTx.objectStore("meta").put(marker);
            rows.meta = rows.meta.filter(row => row.key !== initialized);
            rows.meta.push(marker);
          }
          await finished;
        } catch (error) {
          try { rwTx.abort(); } catch { /* Already settled. */ }
          await finished.catch(() => {});
          throw error;
        }
      }
      this._publish(ledgerState(rows));
      return this.state;
    });
  }

  async _write(names, mutate, { markDirty = true } = {}) {
    return this._enqueue(async () => {
      await this.open();
      // Include all ledger stores so the state used for validation and publishing is consistent.
      const tx = this.db.transaction([...new Set([...tables, ...names])], "readwrite");
      const finished = complete(tx);
      finished.catch(() => {});
      const handles = Object.fromEntries([...new Set([...names, "meta"])].map(name => [name, tx.objectStore(name)]));
      try {
        const metaRows = await request(handles.meta.getAll());
        const meta = ledgerMeta(metaRows);
        const persistedRevision = Number(meta.local_revision) || 0;
        const current = this.loaded && persistedRevision === this.revision
          ? { ...this.state, meta }
          : ledgerState({ ...await read(tx, tables.filter(name => name !== "meta")), meta: metaRows });
        const result = mutate(handles, current, tx);
        if (result && typeof result.then === "function") {
          throw new Error("資料庫異動函式必須同步排入寫入");
        }
        if (markDirty) {
          const baseline = Math.max(this.revision, persistedRevision);
          handles.meta.put({ key: "local_revision", value: String(baseline + 1) });
          handles.meta.put({ key: "sync_dirty", value: "1" });
        }
        const changed = tables.filter(name => Object.hasOwn(handles, name));
        const next = canonicalizeChanges(handles, current, await read(tx, changed));
        await finished;
        this._publish(next);
        return result;
      } catch (error) {
        try { tx.abort(); } catch { /* Already settled. */ }
        await finished.catch(() => {});
        throw error;
      }
    });
  }

  // mutateFn receives the requested IDB object stores, the current ledger, and the transaction.
  async commit(storeNames, mutateFn) {
    return this._write(storeNames, mutateFn);
  }

  async replaceFromPortable(bundleObj, { saveSnapshot = true, syncMetadata = null } = {}) {
    const replacement = normalizePortableBundle(bundleObj);
    return this._write(saveSnapshot ? [...tables, "snapshots"] : tables, (handles, current, tx) => {
      if (saveSnapshot) {
        const snapshot = {
          id: newUid(),
          created_at: new Date().toISOString(),
          revision: Number(current.meta.local_revision) || 0,
          bundle: serializePortableBundle(current),
        };
        const all = handles.snapshots.getAll();
        all.onsuccess = () => {
          for (const old of all.result.sort(snapshotOrder).slice(2)) handles.snapshots.delete(old.id);
          handles.snapshots.put(snapshot);
        };
      }
      const meta = { ...replacement.meta, [initialized]: "1" };
      for (const key of ["gh_backup_config", "last_synced_sha"]) {
        delete meta[key];
        if (Object.hasOwn(current.meta, key)) meta[key] = current.meta[key];
      }
      if (syncMetadata) Object.assign(meta, syncMetadata, {
        local_revision: String((Number(current.meta.local_revision) || 0) + 1), sync_dirty: "0",
      });
      writeLedger(tx, { ...replacement, meta });
    }, { markDirty: !syncMetadata });
  }

  async listSnapshots() {
    await this.open();
    const tx = this.db.transaction("snapshots");
    return (await request(tx.objectStore("snapshots").getAll())).sort(snapshotOrder);
  }

  async restoreSnapshot(id) {
    await this.open();
    const snapshot = await request(this.db.transaction("snapshots").objectStore("snapshots").get(id));
    if (!snapshot) throw new Error("找不到指定的帳本快照");
    return this.replaceFromPortable(snapshot.bundle, { saveSnapshot: false });
  }

  getMeta(key, fallback = "") {
    return Object.hasOwn(this.state.meta, key) ? this.state.meta[key] : fallback;
  }

  // Portable v1 retains non-secret meta, including drafts and backup bookkeeping.
  // Metadata-only writes leave the ledger revision and automatic backup state alone.
  async setMeta(key, value, { markDirty = true } = {}) {
    return this._write(["meta"], ({ meta }) => {
      meta.put({ key, value: String(value) });
    }, { markDirty: markDirty && !LOCAL_ONLY_META_KEYS.has(key) });
  }

  async setMetaBatch(entries, { markDirty = true } = {}) {
    const updates = (Array.isArray(entries) ? entries : Object.entries(entries))
      .filter(([, value]) => value !== undefined);
    if (!updates.length) return;
    return this._write(["meta"], ({ meta }) => {
      for (const [key, value] of updates) {
        if (value === null) meta.delete(key);
        else meta.put({ key, value: String(value) });
      }
    }, { markDirty: markDirty && updates.some(([key]) => !LOCAL_ONLY_META_KEYS.has(key)) });
  }

  async recordBackupSuccess(expectedRevision, metadata) {
    return this._write(["meta"], ({ meta }, current) => {
      for (const [key, value] of Object.entries(metadata)) meta.put({ key, value: String(value) });
      const clean = Number(current.meta.local_revision || 0) === expectedRevision;
      if (clean) meta.put({ key: "sync_dirty", value: "0" });
      return clean;
    }, { markDirty: false });
  }

  async getSecret(key) {
    await this.open();
    const row = await request(this.db.transaction("secrets").objectStore("secrets").get(key));
    return row?.value ?? null;
  }

  async setSecret(key, value) {
    await this._changeSecrets(store => store.put({ key, value }));
  }

  async deleteSecret(key) {
    await this._changeSecrets(store => store.delete(key));
  }

  async _changeSecrets(change) {
    await this.open();
    const tx = this.db.transaction("secrets", "readwrite");
    const finished = complete(tx);
    finished.catch(() => {});
    change(tx.objectStore("secrets"));
    await finished;
  }

  async configureBackup(config, credentials, { resetSync = false } = {}) {
    return this._write(["secrets", "meta"], ({ secrets, meta }, current) => {
      meta.put({ key: "gh_backup_config", value: config });
      if (resetSync || !credentials || !current.meta.gh_backup_config) meta.delete("last_synced_sha");
      if (credentials) secrets.put({ key: "gh_backup_credentials", value: credentials });
      else secrets.delete("gh_backup_credentials");
    }, { markDirty: false });
  }

  nextSeq(storeName) {
    return this.state[storeName].reduce((max, row) => Math.max(max, row.seq), 0) + 1;
  }
}
