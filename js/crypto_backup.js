import { serializePortableBundle, validatePortableBundle } from "./portable.js";

export const ENC_FORMAT = "bookkeep-enc-v1";
export const DEFAULT_KDF_ITERATIONS = 310000;
export const MIN_KDF_ITERATIONS = 100000;
export const MAX_KDF_ITERATIONS = 1000000;
export const MAX_CIPHERTEXT_BYTES = 25 * 1024 * 1024;
export const DEFAULT_BACKUP_PATH = "backup/bookkeep.enc.json";

const KDF = "PBKDF2-SHA256";
const credentialsKey = "gh_backup_credentials";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxPlaintext = 200 * 1024 * 1024;
const localMeta = new Set([
  "draft", "last_backup_at", "last_backup_method", "last_synced_sha", "local_revision",
  "storage_persisted", "sync_dirty", "gh_backup_config",
]);

export function bytesToBase64(uint8) {
  const parts = [];
  for (let i = 0; i < uint8.length; i += 24576) {
    parts.push(btoa(String.fromCharCode(...uint8.subarray(i, i + 24576))));
  }
  return parts.join("");
}

export function base64ToBytes(b64) {
  if (typeof b64 !== "string") throw new Error("備份 Base64 格式不正確");
  const clean = b64.replace(/\s/g, "");
  const bytes = new Uint8Array(Math.floor(clean.length * 3 / 4) - (clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0));
  let offset = 0;
  for (let i = 0; i < clean.length; i += 32768) {
    const chunk = clean.slice(i, i + 32768);
    if (i + 32768 < clean.length && chunk.includes("=")) throw new Error("備份 Base64 格式不正確");
    const binary = atob(chunk);
    for (let j = 0; j < binary.length; j++) bytes[offset++] = binary.charCodeAt(j);
  }
  return bytes;
}

async function gzip(bytes, Stream, max) {
  if (typeof Stream !== "function") throw new Error("此瀏覽器不支援 gzip");
  const reader = new Blob([bytes]).stream().pipeThrough(new Stream("gzip")).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new Error("備份資料超過大小上限");
    }
    chunks.push(value);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function gzipCompress(uint8) {
  return gzip(uint8, globalThis.CompressionStream, MAX_CIPHERTEXT_BYTES - 16);
}

export function gzipDecompress(uint8) {
  return gzip(uint8, globalThis.DecompressionStream, maxPlaintext);
}

function checkIterations(iterations) {
  if (!Number.isInteger(iterations) || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
    throw new Error("備份金鑰衍生次數超出允許範圍");
  }
}

export async function deriveAesKey(passphrase, saltBytes, iterations = DEFAULT_KDF_ITERATIONS, extractable = false) {
  checkIterations(iterations);
  if (typeof passphrase !== "string" || !passphrase.length) throw new Error("請輸入備份密碼");
  if (!(saltBytes instanceof Uint8Array) || saltBytes.length !== 16) throw new Error("備份 salt 格式不正確");
  const seed = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations }, seed,
    { name: "AES-GCM", length: 256 }, extractable, ["encrypt", "decrypt"],
  );
}

export function canonicalAad(header) {
  const { format, kdf, iterations, compressed, revision, updated_at } = header;
  return encoder.encode(JSON.stringify({ format, kdf, iterations, compressed, revision, updated_at }));
}

function checkHeader(header) {
  if (header?.format !== ENC_FORMAT || header.kdf !== KDF || typeof header.compressed !== "boolean" ||
      !Number.isSafeInteger(header.revision) || header.revision < 0 ||
      typeof header.updated_at !== "string" || !Number.isFinite(Date.parse(header.updated_at))) {
    throw new Error("加密備份外殼格式不正確");
  }
  checkIterations(header.iterations);
}

function fixedBytes(text, count) {
  if (typeof text !== "string" || text.length !== 4 * Math.ceil(count / 3)) throw new Error("備份 salt 或 IV 格式不正確");
  const value = base64ToBytes(text);
  if (value.length !== count) throw new Error("備份 salt 或 IV 格式不正確");
  return value;
}

export async function encryptPortableBundle(bundleObj, passphraseOrKey, {
  revision = 0, updatedAt = new Date().toISOString(), iterations = DEFAULT_KDF_ITERATIONS, saltBytes,
} = {}) {
  validatePortableBundle(bundleObj);
  if (typeof passphraseOrKey !== "string" && !saltBytes) throw new Error("儲存金鑰必須提供原始 salt");
  const salt = saltBytes ?? crypto.getRandomValues(new Uint8Array(16));
  if (!(salt instanceof Uint8Array) || salt.length !== 16) throw new Error("備份 salt 格式不正確");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header = { format: ENC_FORMAT, kdf: KDF, iterations, compressed: typeof globalThis.CompressionStream === "function",
    revision, updated_at: updatedAt };
  checkHeader(header);
  const bytes = encoder.encode(JSON.stringify(bundleObj));
  if (bytes.length > maxPlaintext) throw new Error("備份資料超過大小上限");
  const payload = header.compressed ? await gzipCompress(bytes) : bytes;
  if (payload.length + 16 > MAX_CIPHERTEXT_BYTES) throw new Error("加密備份檔超過大小上限");
  const key = typeof passphraseOrKey === "string" ? await deriveAesKey(passphraseOrKey, salt, iterations) : passphraseOrKey;
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: canonicalAad(header), tagLength: 128 }, key, payload,
  );
  return { ...header, salt_b64: bytesToBase64(salt), iv_b64: bytesToBase64(iv), ciphertext_b64: bytesToBase64(new Uint8Array(ciphertext)) };
}

export async function decryptPortableEnvelope(envelopeObj, passphraseOrKey) {
  checkHeader(envelopeObj);
  let plaintext;
  try {
    const { ciphertext_b64, salt_b64, iv_b64, iterations } = envelopeObj;
    if (typeof ciphertext_b64 !== "string" || ciphertext_b64.length > 4 * Math.ceil(MAX_CIPHERTEXT_BYTES / 3)) {
      throw new Error("加密備份檔超過大小上限");
    }
    const salt = fixedBytes(salt_b64, 16);
    const iv = fixedBytes(iv_b64, 12);
    const ciphertext = base64ToBytes(ciphertext_b64);
    if (ciphertext.length > MAX_CIPHERTEXT_BYTES || ciphertext.length < 16) throw new Error("密文長度不正確");
    const key = typeof passphraseOrKey === "string"
      ? await deriveAesKey(passphraseOrKey, salt, iterations) : passphraseOrKey;
    plaintext = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: canonicalAad(envelopeObj), tagLength: 128 }, key, ciphertext,
    ));
  } catch (error) {
    throw new Error("無法解密備份：請確認密碼，或檢查檔案是否損毀或遭更改", { cause: error });
  }
  try {
    const bundle = JSON.parse(decoder.decode(envelopeObj.compressed ? await gzipDecompress(plaintext) : plaintext));
    validatePortableBundle(bundle);
    return bundle;
  } catch (error) {
    throw new Error("無法讀取加密備份資料：" + error.message, { cause: error });
  }
}

function cloudBundle(bundle) {
  return { ...bundle, meta: Object.fromEntries(Object.entries(bundle.meta).filter(([key]) => !localMeta.has(key))) };
}

function stableJSON(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJSON).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stableJSON(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function checkedConfig(input) {
  const owner = String(input.owner ?? "").trim();
  const repo = String(input.repo ?? "").trim();
  const path = String(input.path || DEFAULT_BACKUP_PATH).trim();
  const tokenExpiry = String(input.tokenExpiry ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || [".", ".."].includes(repo)) {
    throw new Error("請輸入有效的 GitHub 擁有者及儲存庫名稱");
  }
  if (path.split("/").some(part => !part || part === "." || part === ".." || /[\x00-\x1f\\]/.test(part))) {
    throw new Error("請輸入有效的備份檔案路徑");
  }
  if (tokenExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(tokenExpiry)) throw new Error("權杖到期日格式不正確");
  return { owner, repo, path, tokenExpiry };
}

const online = () => globalThis.navigator?.onLine !== false;
const sameTarget = (a, b) => a && a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.repo.toLowerCase() === b.repo.toLowerCase() && a.path === b.path;

export class GitHubBackupManager {
  constructor(store, { apiBase = "https://api.github.com", fetchImpl = globalThis.fetch.bind(globalThis), debounceMs = 30000 } = {}) {
    this.store = store;
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.debounceMs = debounceMs;
    this.listeners = new Set();
    this.state = null;
    this.lastError = "";
    this.conflictInfo = null;
    this.timer = null;
    this.operation = null;
    let revision = store.revision;
    store.subscribe((_state, current) => {
      if (current === revision) return;
      revision = current;
      this.scheduleDebouncedBackup();
    });
  }

  _config() {
    try {
      const value = JSON.parse(this.store.getMeta("gh_backup_config", "null") || "null");
      return value ? checkedConfig(value) : null;
    } catch {
      return null;
    }
  }

  async _access() {
    const config = this._config();
    const saved = await this.store.getSecret(credentialsKey);
    if (!config || !saved?.token || !saved.key || !sameTarget(saved.config, config)) throw new Error("尚未設定 GitHub 備份");
    return { ...config, ...saved };
  }

  async getConfig() {
    const config = this._config();
    const saved = await this.store.getSecret(credentialsKey);
    const credentials = config && sameTarget(saved?.config, config) ? saved : null;
    return { enabled: Boolean(credentials?.token && credentials.key), owner: config?.owner ?? "", repo: config?.repo ?? "",
      path: config?.path ?? DEFAULT_BACKUP_PATH, tokenExpiry: config?.tokenExpiry ?? "",
      hasToken: Boolean(credentials?.token), hasKey: Boolean(credentials?.key) };
  }

  _contents(access) {
    return "/contents/" + access.path.split("/").map(encodeURIComponent).join("/");
  }

  _request(access, suffix, { headers, ...init } = {}) {
    const url = this.apiBase + "/repos/" + encodeURIComponent(access.owner) + "/" + encodeURIComponent(access.repo) + suffix;
    return this.fetchImpl(url, {
      ...init, redirect: "error",
      headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + access.token,
        "X-GitHub-Api-Version": "2022-11-28", ...headers },
    });
  }

  async _ensurePrivate(access) {
    const repo = await this._request(access, "");
    if (!repo.ok) throw new Error("無法存取 GitHub 儲存庫（HTTP " + repo.status + "）");
    if ((await repo.json()).private !== true) throw new Error("請選擇 GitHub 私人儲存庫");
  }

  _status(state, error = "", conflict = null) {
    this.state = state;
    this.lastError = error;
    this.conflictInfo = conflict;
    for (const listener of this.listeners) {
      try { listener(this.getStatus()); } catch (cause) { console.error(cause); }
    }
  }

  _exclusive(callback) {
    if (this.operation) throw new Error("GitHub 備份作業進行中");
    this.operation = Promise.resolve().then(callback).finally(() => { this.operation = null; });
    return this.operation;
  }

  async saveConfig(input, { skipTest = input.skipTest ?? false } = {}) {
    return this._exclusive(async () => {
      const config = checkedConfig(input);
      const previous = await this.store.getSecret(credentialsKey);
      const old = sameTarget(previous?.config, config) ? previous : null;
      const token = String(input.token ?? "").trim() || old?.token;
      if (!token || /\s/.test(token)) throw new Error("請輸入有效的 GitHub 存取權杖");
      const access = { ...config, token };
      let remoteMeta = { exists: false };
      let header;
      if (!skipTest) {
        await this._ensurePrivate(access);
        remoteMeta = await this._metadata(access);
        if (remoteMeta.exists && input.passphrase) {
          header = await this._download(access, remoteMeta);
          checkHeader(header);
        }
      }
      let keyData = old && { key: old.key, salt_b64: old.salt_b64, iterations: old.iterations };
      if (input.passphrase) {
        const salt = header ? fixedBytes(header.salt_b64, 16)
          : keyData ? fixedBytes(keyData.salt_b64, 16) : crypto.getRandomValues(new Uint8Array(16));
        const iterations = header?.iterations ?? keyData?.iterations ?? DEFAULT_KDF_ITERATIONS;
        const key = await deriveAesKey(input.passphrase, salt, iterations);
        if (old && header && remoteMeta.sha === this.store.getMeta("last_synced_sha")) {
          await decryptPortableEnvelope(header, key);
        }
        keyData = { key, salt_b64: bytesToBase64(salt), iterations };
      }
      if (!keyData?.key) throw new Error("請設定備份密碼");
      await this.store.configureBackup(JSON.stringify(config), { ...keyData, token, config }, {
        resetSync: !old || Boolean(skipTest && input.passphrase),
      });
      if (remoteMeta.exists && remoteMeta.sha !== this.store.getMeta("last_synced_sha")) {
        this._conflict("remote_exists", remoteMeta, header?.revision);
      } else {
        this._status(this.store.getMeta("sync_dirty") === "1" || !remoteMeta.exists ? "dirty" : "synced");
      }
      return { ok: true, remoteExists: remoteMeta.exists, remoteMeta };
    });
  }

  async clearConfig() {
    return this._exclusive(async () => {
      clearTimeout(this.timer);
      await this.store.configureBackup("", null);
      this._status("unconfigured");
    });
  }

  async _metadata(access) {
    const res = await this._request(access, this._contents(access), { headers: { Accept: "application/vnd.github.object+json" } });
    if (res.status === 404) return { exists: false };
    if (!res.ok) throw new Error("無法讀取 GitHub 備份資訊（HTTP " + res.status + "）");
    const data = await res.json();
    if (!data.sha || !Number.isSafeInteger(data.size) || data.size < 0 || (data.type && data.type !== "file")) {
      throw new Error("GitHub 備份路徑必須指向檔案");
    }
    const { sha, size, content, encoding, download_url } = data;
    return { exists: true, sha, size, content, encoding, download_url };
  }

  async fetchRemoteMetadata() {
    return this._metadata(await this._access());
  }

  async _download(access, meta) {
    if (!meta.exists) throw new Error("GitHub 上沒有備份");
    if (meta.size > 100 * 1024 * 1024) throw new Error("GitHub 備份檔超過大小上限");
    if (meta.size <= 1_000_000 && meta.content && meta.encoding === "base64") {
      return JSON.parse(decoder.decode(base64ToBytes(meta.content)));
    }
    const raw = await this._request(access, this._contents(access), { headers: { Accept: "application/vnd.github.raw+json" } }).catch(() => null);
    if (raw?.ok) {
      const envelope = await raw.json().catch(() => null);
      if (envelope?.format === ENC_FORMAT && (await this._metadata(access)).sha === meta.sha) return envelope;
    }
    const blob = await this._request(access, "/git/blobs/" + encodeURIComponent(meta.sha));
    if (!blob.ok) throw new Error("無法下載 GitHub 備份檔（HTTP " + blob.status + "）");
    const data = await blob.json();
    if (data.encoding !== "base64" || (data.sha && data.sha !== meta.sha)) throw new Error("GitHub 備份資料格式不正確");
    return JSON.parse(decoder.decode(base64ToBytes(data.content)));
  }

  async downloadRemoteEnvelope(meta) {
    const access = await this._access();
    return this._download(access, meta ?? await this._metadata(access));
  }

  _conflict(reason, remote, revision = null) {
    const conflict = { status: "conflict", reason, remoteSha: remote.sha ?? "", remoteRevision: revision };
    clearTimeout(this.timer);
    this._status("conflict", "", conflict);
    return conflict;
  }

  async _completeBackup(sha, revision) {
    const clean = await this.store.recordBackupSuccess(revision, {
      last_synced_sha: sha, last_backup_at: new Date().toISOString(), last_backup_method: "github",
    });
    this._status(clean ? "synced" : "dirty");
    if (!clean) this.scheduleDebouncedBackup();
    return { status: clean ? "synced" : "dirty", sha, revision };
  }

  async backupNow({ force = false } = {}) {
    return this._exclusive(async () => {
      clearTimeout(this.timer);
      const revision = Number(this.store.getMeta("local_revision", "0"));
      const bundle = cloudBundle(serializePortableBundle(this.store.state));
      try {
        this._status("syncing");
        const access = await this._access();
        await this._ensurePrivate(access);
        const previousSha = this.store.getMeta("last_synced_sha");
        const remote = await this._metadata(access);
        if (remote.exists && !force && remote.sha !== previousSha) {
          const header = await this._download(access, remote);
          // Device revisions can coincide. Reconcile only an authenticated copy of this ledger.
          if (header.revision === revision) {
            const verified = await decryptPortableEnvelope(header, access.key).catch(() => null);
            if (verified && stableJSON(cloudBundle(verified)) === stableJSON(bundle)) {
              return await this._completeBackup(remote.sha, revision);
            }
          }
          return this._conflict(previousSha ? "sha_mismatch" : "remote_exists", remote, header.revision);
        }
        const envelope = await encryptPortableBundle(bundle, access.key, {
          revision, iterations: access.iterations, saltBytes: fixedBytes(access.salt_b64, 16),
        });
        const body = { message: "Update encrypted Bookkeep backup", content: bytesToBase64(encoder.encode(JSON.stringify(envelope))) };
        if (remote.exists) body.sha = remote.sha;
        const res = await this._request(access, this._contents(access), {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        if (res.status === 409) return this._conflict("sha_mismatch", remote);
        if (res.status === 422) {
          const latest = await this._metadata(access);
          if (latest.sha !== remote.sha) return this._conflict("sha_mismatch", latest);
        }
        if (!res.ok) throw new Error("GitHub 備份上傳失敗（HTTP " + res.status + "）");
        const sha = (await res.json()).content?.sha;
        if (!sha) throw new Error("GitHub 未傳回備份識別碼");
        return await this._completeBackup(sha, revision);
      } catch (error) {
        this._status("error", error.message);
        throw error;
      }
    });
  }

  async restoreFromRemote({ passphrase } = {}) {
    return this._exclusive(async () => {
      clearTimeout(this.timer);
      try {
        const access = await this._access();
        const remote = await this._metadata(access);
        const envelope = await this._download(access, remote);
        checkHeader(envelope);
        const key = passphrase
          ? await deriveAesKey(passphrase, fixedBytes(envelope.salt_b64, 16), envelope.iterations) : access.key;
        const bundle = cloudBundle(await decryptPortableEnvelope(envelope, key));
        await this.store.replaceFromPortable(bundle, {
          saveSnapshot: true, syncMetadata: {
            last_synced_sha: remote.sha, last_backup_at: new Date().toISOString(), last_backup_method: "github",
          },
        });
        if (passphrase) await this.store.setSecret(credentialsKey, {
          key, token: access.token, config: access.config, salt_b64: envelope.salt_b64, iterations: envelope.iterations,
        });
        this._status("synced");
        return { transactions: bundle.transactions.length, accounts: bundle.accounts.length, revision: envelope.revision };
      } catch (error) {
        this._status(this.conflictInfo ? "conflict" : "error", error.message, this.conflictInfo);
        throw error;
      }
    });
  }

  scheduleDebouncedBackup() {
    clearTimeout(this.timer);
    if (!this._config() || !online() || this.state === "conflict" || this.store.getMeta("sync_dirty") !== "1") return;
    if (this.state !== "syncing") this._status("dirty");
    this.timer = setTimeout(() => { this.flushIfDirty().catch(() => {}); }, this.debounceMs);
  }

  async flushIfDirty() {
    if (this.operation || !this._config() || !online() || this.state === "conflict" || this.store.getMeta("sync_dirty") !== "1") return;
    if ((await this.getConfig()).enabled && !this.operation) return this.backupNow();
  }

  getStatus() {
    const config = this._config();
    const expiration = config?.tokenExpiry ? Date.parse(config.tokenExpiry + "T23:59:59") : NaN;
    const state = !config ? "unconfigured" : this.state ?? (this.store.getMeta("sync_dirty") === "1" ? "dirty"
      : this.store.getMeta("last_synced_sha") ? "synced" : "dirty");
    return { state, lastBackupAt: this.store.getMeta("last_backup_at"), lastError: this.lastError,
      conflictInfo: this.conflictInfo, tokenExpiringSoon: expiration <= Date.now() + 7 * 86400000 };
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _pathSuffix(filePath) {
    const clean = String(filePath ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!clean || clean.split("/").some(seg => !seg || seg === "." || seg === "..")) throw new Error("檔案路徑無效");
    return "/contents/" + clean.split("/").map(encodeURIComponent).join("/");
  }

  async readRepoJson(filePath) {
    const access = await this._access();
    const res = await this._request(access, this._pathSuffix(filePath));
    if (res.status === 404) return { exists: false, sha: "", data: null };
    if (!res.ok) throw new Error("無法讀取 GitHub 檔案（HTTP " + res.status + "）");
    const body = await res.json();
    if (!body?.content || body.encoding !== "base64") {
      const raw = await this._request(access, this._pathSuffix(filePath), { headers: { Accept: "application/vnd.github.raw+json" } });
      if (!raw.ok) throw new Error("無法下載 GitHub 檔案（HTTP " + raw.status + "）");
      return { exists: true, sha: String(body.sha || ""), data: await raw.json() };
    }
    const text = new TextDecoder().decode(base64ToBytes(body.content));
    return { exists: true, sha: String(body.sha || ""), data: JSON.parse(text) };
  }

  async writeRepoJson(filePath, dataObj, message = "chore: update bookkeep quotes config") {
    const access = await this._access();
    const suffix = this._pathSuffix(filePath);
    let sha = "";
    const cur = await this._request(access, suffix);
    if (cur.ok) {
      const meta = await cur.json();
      sha = String(meta?.sha || "");
    } else if (cur.status !== 404) {
      throw new Error("無法檢查 GitHub 檔案狀態（HTTP " + cur.status + "）");
    }
    const content = bytesToBase64(new TextEncoder().encode(JSON.stringify(dataObj, null, 2) + "\n"));
    const payload = sha ? { message, content, sha } : { message, content };
    const put = await this._request(access, suffix, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!put.ok) throw new Error("無法寫入 GitHub 檔案（HTTP " + put.status + "）");
    const saved = await put.json();
    return { sha: String(saved?.content?.sha || "") };
  }
}
