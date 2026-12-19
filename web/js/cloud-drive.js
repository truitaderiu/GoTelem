/**
 * cloud-drive.js — GoTelem Studio v3.0
 * Optional Zero-Knowledge Google Drive sync (`appDataFolder`) using Google Identity Services (OAuth 2.0 in-browser).
 * Modeled directly on Aritmètic's proven sync protocol:
 * - Saves a single private hidden JSON (`gotelem_studio_sync_v1.json`) inside the user's own `appDataFolder`
 *   (completely isolated from Aritmètic's `pissarra_workspace_v2.json` and invisible to other apps).
 * - Syncs custom templates, global style, custom theme, remembered widget layouts, GPS filter defaults & export prefs.
 * - Never uploads private videos or telemetry tracks — only lightweight config JSON (~5–50 KB).
 * - Automatic debounced background push, visibility-change remote check, and safe 3-way conflict modal!
 */

const DEFAULT_GOOGLE_CLIENT_ID = "937960659753-p8gvd4uuif8bbejk6qvu0428tbtt1mvp.apps.googleusercontent.com";
const CUSTOM_CLIENT_ID_KEY = "gotelem_gdrive_client_id";
const DRIVE_APPDATA_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const GOOGLE_SCOPES = `${DRIVE_APPDATA_SCOPE} email profile`;
const CLOUD_FILE_NAME = "gotelem_studio_sync_v1.json";
const AUTH_STORAGE_KEY = "gotelem_gdrive_auth_v1";

const AUTO_SYNC_DEBOUNCE_MS = 2200;
const VISIBILITY_CHECK_THROTTLE_MS = 20000;

const cloudState = {
  accessToken: null,
  expiresAt: 0,
  user: null, // { name, email, picture }
  fileId: null,
  lastCloudModifiedTime: null,
  lastSyncedAt: null,
  localDirtySinceSync: false,
  everConnected: false,

  // Ephemeral UI state
  status: "disconnected", // disconnected | connecting | syncing | synced | pending | expired | error
  errorMessage: "",
  needsScopeConsent: false,
};

let appBridge = null;
let tokenClient = null;
let tokenClientIdUsed = null;
let syncDebounceTimer = null;
let inFlightSync = false;
let queuedPushAfterFlight = false;
let lastVisibilityCheckAt = 0;
let pendingConflictPayload = null;

function getActiveClientId() {
  try {
    const custom = (localStorage.getItem(CUSTOM_CLIENT_ID_KEY) || "").trim();
    if (custom) return custom;
  } catch {}
  return DEFAULT_GOOGLE_CLIENT_ID;
}

function loadStoredAuth() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;

    cloudState.accessToken = parsed.accessToken || null;
    cloudState.expiresAt = Number(parsed.expiresAt || 0);
    cloudState.user = parsed.user || null;
    cloudState.fileId = parsed.fileId || null;
    cloudState.lastCloudModifiedTime = parsed.lastCloudModifiedTime || null;
    cloudState.lastSyncedAt = parsed.lastSyncedAt || null;
    cloudState.localDirtySinceSync = Boolean(parsed.localDirtySinceSync);
    cloudState.everConnected = Boolean(parsed.everConnected);

    if (isTokenValid()) {
      cloudState.status = cloudState.localDirtySinceSync ? "pending" : "synced";
    } else if (cloudState.everConnected) {
      cloudState.accessToken = null;
      cloudState.status = "expired";
    } else {
      cloudState.status = "disconnected";
    }
  } catch {
    cloudState.status = "disconnected";
  }
}

function saveStoredAuth() {
  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify({
      accessToken: cloudState.accessToken,
      expiresAt: cloudState.expiresAt,
      user: cloudState.user,
      fileId: cloudState.fileId,
      lastCloudModifiedTime: cloudState.lastCloudModifiedTime,
      lastSyncedAt: cloudState.lastSyncedAt,
      localDirtySinceSync: cloudState.localDirtySinceSync,
      everConnected: cloudState.everConnected,
    }));
  } catch {}
}

export function isTokenValid() {
  return Boolean(
    cloudState.accessToken &&
    cloudState.expiresAt &&
    Date.now() < cloudState.expiresAt - 30000
  );
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeHttpsUrl(urlStr) {
  return typeof urlStr === "string" && /^https:\/\/[^\s"'<>]+$/i.test(urlStr.trim());
}

function formatTimeHuman(isoStr) {
  if (!isoStr) return "—";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "—";
  const now = new Date();
  const sameDay =
    d.getDate() === now.getDate() &&
    d.getMonth() === now.getMonth() &&
    d.getFullYear() === now.getFullYear();
  const timePart = d.toLocaleTimeString("ca-ES", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  if (sameDay) return `avui a les ${timePart}`;
  const datePart = d.toLocaleDateString("ca-ES", { day: "2-digit", month: "short" });
  return `${datePart}, ${timePart}`;
}

// ============================================================================
// 1. Google Identity Services (OAuth 2.0 Token Client)
// ============================================================================
function ensureTokenClient() {
  const cid = getActiveClientId();
  if (tokenClient && tokenClientIdUsed === cid) return tokenClient;
  if (!window.google?.accounts?.oauth2) return null;

  tokenClientIdUsed = cid;
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: cid,
    scope: GOOGLE_SCOPES,
    callback: handleTokenResponse,
    error_callback: (err) => {
      if (err && err.type === "popup_closed") {
        cloudState.status = cloudState.everConnected ? "expired" : "disconnected";
        cloudState.errorMessage = "";
      } else {
        cloudState.status = "error";
        cloudState.errorMessage =
          "No s'ha pogut obrir la finestra d'inici de sessió de Google. Revisa que el navegador no bloquegi finestres emergents i que aquest origen estigui autoritzat a Google Cloud.";
      }
      renderCloudUI();
    },
  });
  return tokenClient;
}

function isRawLoopbackIp() {
  const h = window.location.hostname;
  return h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function getLocalhostSwitchUrl() {
  const portPart = window.location.port ? `:${window.location.port}` : "";
  return `${window.location.protocol}//localhost${portPart}${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function startGoogleSignIn(options = {}) {
  if (window.location.protocol === "file:") {
    cloudState.status = "error";
    cloudState.errorMessage =
      "Google no permet iniciar sessió obrint l'HTML amb file://. Obre GoTelem des de GitHub Pages o http://localhost:8765.";
    renderCloudUI();
    openCloudPopover();
    return;
  }

  if (isRawLoopbackIp()) {
    const localUrl = getLocalhostSwitchUrl();
    cloudState.status = "error";
    cloudState.errorMessage =
      `Google OAuth rebutja la IP ${window.location.hostname} (Error 400: origin_mismatch). Canvia a ${localUrl} per connectar Google Drive.`;
    appBridge?.showToast?.(`Google OAuth requereix localhost (no 127.0.0.1). Clica «Canviar a localhost» al menú de Drive.`);
    renderCloudUI();
    openCloudPopover();
    return;
  }

  const client = ensureTokenClient();
  if (!client) {
    cloudState.status = "error";
    cloudState.errorMessage =
      "Encara no s'ha carregat Google Identity Services. Comprova la connexió a internet i torna-ho a provar.";
    renderCloudUI();
    openCloudPopover();
    return;
  }

  cloudState.status = "connecting";
  cloudState.errorMessage = "";
  cloudState.needsScopeConsent = false;
  renderCloudUI();

  const reqConfig = {};
  if (options.forceConsent) {
    reqConfig.prompt = "consent";
  } else if (options.fastReconnect && cloudState.user?.email) {
    reqConfig.prompt = "";
    reqConfig.hint = cloudState.user.email;
  } else {
    reqConfig.prompt = "select_account";
  }
  client.requestAccessToken(reqConfig);
}

async function handleTokenResponse(resp) {
  if (!resp || resp.error) {
    cloudState.status = "error";
    cloudState.errorMessage = resp?.error === "access_denied"
      ? "Accés cancel·lat o compte no inclòs a «Test users» de Google Cloud Console."
      : `Error d'autenticació de Google (${resp?.error || "desconegut"}).`;
    renderCloudUI();
    return;
  }

  if (
    window.google?.accounts?.oauth2?.hasGrantedAllScopes &&
    !window.google.accounts.oauth2.hasGrantedAllScopes(resp, DRIVE_APPDATA_SCOPE)
  ) {
    cloudState.status = "error";
    cloudState.needsScopeConsent = true;
    cloudState.errorMessage =
      "Cal marcar la casella de permís de Google Drive a la finestra de Google perquè GoTelem pugui desar i llegir les teves plantilles.";
    renderCloudUI();
    openCloudPopover();
    return;
  }

  const expiresInSec = Number(resp.expires_in || 3599);
  cloudState.accessToken = resp.access_token;
  cloudState.expiresAt = Date.now() + Math.max(60, expiresInSec - 60) * 1000;
  cloudState.everConnected = true;
  cloudState.needsScopeConsent = false;
  cloudState.errorMessage = "";
  cloudState.status = "syncing";
  saveStoredAuth();
  renderCloudUI();

  fetchUserProfile().finally(() => renderCloudUI());
  await performSmartSync({ onInitialConnect: true });
}

async function fetchUserProfile() {
  if (!isTokenValid()) return;
  try {
    const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${cloudState.accessToken}` },
    });
    if (!res.ok) return;
    const info = await res.json();
    if (info && (info.email || info.name)) {
      cloudState.user = {
        name: info.name || info.given_name || "Usuari de Google",
        email: info.email || "",
        picture: info.picture || "",
      };
      saveStoredAuth();
    }
  } catch {}
}

function disconnectGoogleDrive(wipeLocalDevice = false) {
  clearTimeout(syncDebounceTimer);
  const tok = cloudState.accessToken;
  if (tok && window.google?.accounts?.oauth2?.revoke) {
    try { window.google.accounts.oauth2.revoke(tok, () => {}); } catch {}
  }

  cloudState.accessToken = null;
  cloudState.expiresAt = 0;
  cloudState.user = null;
  cloudState.fileId = null;
  cloudState.lastCloudModifiedTime = null;
  cloudState.lastSyncedAt = null;
  cloudState.localDirtySinceSync = false;
  cloudState.everConnected = false;
  cloudState.status = "disconnected";
  cloudState.errorMessage = "";
  cloudState.needsScopeConsent = false;

  try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch {}

  if (wipeLocalDevice && appBridge?.resetLocalSyncedData) {
    appBridge.resetLocalSyncedData();
    appBridge.showToast?.("Sessió de Drive tancada i configuració local netejada");
  } else {
    appBridge?.showToast?.("Sessió de Google Drive desconnectada");
  }

  renderCloudUI();
  closeCloudPopover();
}

// ============================================================================
// 2. Google Drive REST API v3 (private appDataFolder)
// ============================================================================
async function driveFetch(url, options = {}) {
  if (!isTokenValid()) {
    const expiredErr = new Error("TOKEN_EXPIRED");
    expiredErr.code = "TOKEN_EXPIRED";
    throw expiredErr;
  }

  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${cloudState.accessToken}`,
      ...(options.headers || {}),
    },
  });

  if (res.status === 401) {
    cloudState.accessToken = null;
    cloudState.expiresAt = 0;
    cloudState.status = "expired";
    saveStoredAuth();
    const err = new Error("Sessió de Google caducada.");
    err.code = "TOKEN_EXPIRED";
    throw err;
  }

  if (!res.ok) {
    let detail = "";
    try {
      const errJson = await res.json();
      detail = errJson?.error?.message || "";
    } catch {}
    const err = new Error(detail || `HTTP ${res.status}`);
    err.status = res.status;
    err.detail = detail;
    throw err;
  }
  return res;
}

async function findRemoteConfigFile() {
  const q = `name = '${CLOUD_FILE_NAME}' and trashed = false`;
  const url =
    "https://www.googleapis.com/drive/v3/files" +
    "?spaces=appDataFolder" +
    `&q=${encodeURIComponent(q)}` +
    `&fields=${encodeURIComponent("files(id,name,modifiedTime,size)")}` +
    "&orderBy=modifiedTime%20desc" +
    "&pageSize=5";
  const res = await driveFetch(url);
  const json = await res.json();
  const files = Array.isArray(json.files) ? json.files : [];
  return files[0] || null;
}

async function downloadRemoteConfig(fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const res = await driveFetch(url);
  return res.json();
}

async function uploadConfigToDrive(snapshotObj) {
  const jsonString = JSON.stringify(snapshotObj);

  if (cloudState.fileId) {
    try {
      const patchUrl =
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(cloudState.fileId)}` +
        "?uploadType=media&fields=id,modifiedTime";
      const res = await driveFetch(patchUrl, {
        method: "PATCH",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: jsonString,
      });
      return await res.json();
    } catch (err) {
      if (err.status === 404) cloudState.fileId = null;
      else throw err;
    }
  }

  const existing = await findRemoteConfigFile();
  if (existing?.id) {
    cloudState.fileId = existing.id;
    const patchUrl =
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}` +
      "?uploadType=media&fields=id,modifiedTime";
    const res = await driveFetch(patchUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: jsonString,
    });
    return res.json();
  }

  const metadata = {
    name: CLOUD_FILE_NAME,
    parents: ["appDataFolder"],
    mimeType: "application/json",
  };
  const boundary = `gotelem_sync_${Math.random().toString(36).slice(2, 12)}`;
  const multipartBody =
    `--${boundary}\r\n` +
    "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
    `${jsonString}\r\n` +
    `--${boundary}--`;

  const createUrl = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime";
  const res = await driveFetch(createUrl, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body: multipartBody,
  });
  return res.json();
}

// ============================================================================
// 3. Smart Sync & 3-Way Conflict Resolution
// ============================================================================
function translateDriveError(err) {
  if (!err) return "Error desconegut de sincronització.";
  if (err.code === "TOKEN_EXPIRED") {
    return "La sessió de Google ha caducat. Clica «Reconectar» per continuar sincronitzant.";
  }
  const msg = String(err.detail || err.message || "");
  if (err.status === 403 && /has not been used|disabled|accessNotConfigured/i.test(msg)) {
    return "Falta activar la «Google Drive API» al projecte de Google Cloud Console.";
  }
  if (err.status === 403 && /insufficient|scope|permission/i.test(msg)) {
    cloudState.needsScopeConsent = true;
    return "Falta el permís de Google Drive (appDataFolder). Clica «Donar permís» i marca la casella.";
  }
  return `No s'ha pogut sincronitzar amb Google Drive: ${msg}`;
}

export async function performSmartSync(opts = {}) {
  if (!appBridge) return;
  if (!isTokenValid()) {
    if (cloudState.everConnected) cloudState.status = "expired";
    renderCloudUI();
    return;
  }
  if (inFlightSync) return;

  inFlightSync = true;
  cloudState.status = "syncing";
  cloudState.errorMessage = "";
  renderCloudUI();

  try {
    const remoteFile = await findRemoteConfigFile();

    // Case 1: No file in Drive yet -> upload current local config & templates
    if (!remoteFile) {
      const snapshot = appBridge.getCloudSnapshot();
      const uploaded = await uploadConfigToDrive(snapshot);
      cloudState.fileId = uploaded.id;
      cloudState.lastCloudModifiedTime = uploaded.modifiedTime || new Date().toISOString();
      cloudState.lastSyncedAt = new Date().toISOString();
      cloudState.localDirtySinceSync = false;
      cloudState.status = "synced";
      saveStoredAuth();
      appBridge.showToast?.("☁️ Configuració i plantilles pujades a Drive!");
      renderCloudUI();
      return;
    }

    cloudState.fileId = remoteFile.id;

    // Fast path when returning to tab and remote file hasn't changed
    if (
      opts.lightCheckOnly &&
      cloudState.lastCloudModifiedTime &&
      remoteFile.modifiedTime === cloudState.lastCloudModifiedTime
    ) {
      cloudState.status = cloudState.localDirtySinceSync ? "pending" : "synced";
      renderCloudUI();
      if (cloudState.localDirtySinceSync) {
        inFlightSync = false;
        await pushLocalToCloudNow(false);
        return;
      }
      return;
    }

    // Case 2: Remote file exists -> download and compare fingerprints
    const cloudData = await downloadRemoteConfig(remoteFile.id);
    const validCloud = cloudData && cloudData.kind === "gotelem_sync";
    if (!validCloud) {
      const snapshot = appBridge.getCloudSnapshot();
      const uploaded = await uploadConfigToDrive(snapshot);
      cloudState.lastCloudModifiedTime = uploaded.modifiedTime || new Date().toISOString();
      cloudState.lastSyncedAt = new Date().toISOString();
      cloudState.localDirtySinceSync = false;
      cloudState.status = "synced";
      saveStoredAuth();
      renderCloudUI();
      return;
    }

    const localFp = appBridge.getSyncFingerprint();
    const cloudFp = appBridge.getSyncFingerprint(cloudData);

    // 2A: Identical
    if (localFp === cloudFp) {
      cloudState.lastCloudModifiedTime = remoteFile.modifiedTime;
      cloudState.lastSyncedAt = new Date().toISOString();
      cloudState.localDirtySinceSync = false;
      cloudState.status = "synced";
      saveStoredAuth();
      if (opts.onInitialConnect) appBridge.showToast?.("☁️ Sincronitzat amb Google Drive");
      renderCloudUI();
      return;
    }

    const localIsUntouched = appBridge.isUntouchedDefaultState();

    // 2B: Fresh device or no local unsynced edits -> pull cleanly from Drive!
    if (localIsUntouched || !cloudState.localDirtySinceSync) {
      await appBridge.applyCloudSnapshot(cloudData, "replace");
      cloudState.lastCloudModifiedTime = remoteFile.modifiedTime;
      cloudState.lastSyncedAt = new Date().toISOString();
      cloudState.localDirtySinceSync = false;
      cloudState.status = "synced";
      saveStoredAuth();
      appBridge.showToast?.("☁️ Plantilles i ajustos carregats del Drive!");
      renderCloudUI();
      return;
    }

    // 2C: Drive unchanged since last sync, only local has edits -> push cleanly!
    if (
      cloudState.lastCloudModifiedTime &&
      remoteFile.modifiedTime === cloudState.lastCloudModifiedTime &&
      cloudState.localDirtySinceSync
    ) {
      const snapshot = appBridge.getCloudSnapshot();
      const uploaded = await uploadConfigToDrive(snapshot);
      cloudState.lastCloudModifiedTime = uploaded.modifiedTime || new Date().toISOString();
      cloudState.lastSyncedAt = new Date().toISOString();
      cloudState.localDirtySinceSync = false;
      cloudState.status = "synced";
      saveStoredAuth();
      appBridge.showToast?.("☁️ Canvis desats al Drive");
      renderCloudUI();
      return;
    }

    // 2D: Real divergence -> open conflict modal without losing anything!
    pendingConflictPayload = { remoteFile, cloudData };
    cloudState.status = "pending";
    renderCloudUI();
    openConflictModal(remoteFile, cloudData);
  } catch (err) {
    cloudState.status = err.code === "TOKEN_EXPIRED" ? "expired" : "error";
    cloudState.errorMessage = translateDriveError(err);
    renderCloudUI();
  } finally {
    inFlightSync = false;
  }
}

export async function pushLocalToCloudNow(forceOverwrite = false) {
  if (!appBridge) return;
  if (!isTokenValid()) {
    if (cloudState.everConnected) cloudState.status = "expired";
    renderCloudUI();
    return;
  }
  if (inFlightSync) {
    queuedPushAfterFlight = true;
    return;
  }

  inFlightSync = true;
  queuedPushAfterFlight = false;
  cloudState.status = "syncing";
  cloudState.errorMessage = "";
  renderCloudUI();

  try {
    if (!forceOverwrite && !cloudState.lastCloudModifiedTime) {
      inFlightSync = false;
      await performSmartSync();
      return;
    }
    const snapshot = appBridge.getCloudSnapshot();
    const uploaded = await uploadConfigToDrive(snapshot);
    cloudState.fileId = uploaded.id || cloudState.fileId;
    cloudState.lastCloudModifiedTime = uploaded.modifiedTime || new Date().toISOString();
    cloudState.lastSyncedAt = new Date().toISOString();
    cloudState.localDirtySinceSync = false;
    cloudState.status = "synced";
    saveStoredAuth();
    if (forceOverwrite) appBridge.showToast?.("☁️ Pujat a Google Drive ✓");
    renderCloudUI();
  } catch (err) {
    cloudState.status = err.code === "TOKEN_EXPIRED" ? "expired" : "error";
    cloudState.errorMessage = translateDriveError(err);
    renderCloudUI();
  } finally {
    inFlightSync = false;
    if (queuedPushAfterFlight && isTokenValid()) {
      queuedPushAfterFlight = false;
      scheduleCloudPush();
    }
  }
}

async function forcePullFromCloud() {
  if (!isTokenValid()) {
    startGoogleSignIn({ fastReconnect: true });
    return;
  }
  if (inFlightSync) return;

  if (
    cloudState.localDirtySinceSync &&
    !appBridge.isUntouchedDefaultState() &&
    !confirm("Tens canvis locals pendents de pujar. Vols substituir les plantilles i ajustos actuals per la versió guardada a Google Drive?")
  ) {
    return;
  }

  inFlightSync = true;
  cloudState.status = "syncing";
  cloudState.errorMessage = "";
  renderCloudUI();

  try {
    const remoteFile = await findRemoteConfigFile();
    if (!remoteFile) {
      appBridge.showToast?.("Encara no hi ha cap còpia guardada al teu Google Drive.");
      cloudState.status = "synced";
      renderCloudUI();
      return;
    }
    const cloudData = await downloadRemoteConfig(remoteFile.id);
    if (cloudData?.kind === "gotelem_sync") {
      await appBridge.applyCloudSnapshot(cloudData, "replace");
      cloudState.fileId = remoteFile.id;
      cloudState.lastCloudModifiedTime = remoteFile.modifiedTime;
      cloudState.lastSyncedAt = new Date().toISOString();
      cloudState.localDirtySinceSync = false;
      cloudState.status = "synced";
      saveStoredAuth();
      appBridge.showToast?.("☁️ Còpia del Drive restaurada!");
    }
    renderCloudUI();
  } catch (err) {
    cloudState.status = err.code === "TOKEN_EXPIRED" ? "expired" : "error";
    cloudState.errorMessage = translateDriveError(err);
    renderCloudUI();
  } finally {
    inFlightSync = false;
  }
}

export function scheduleCloudPush() {
  if (!cloudState.everConnected && !isTokenValid()) return;
  cloudState.localDirtySinceSync = true;
  if (isTokenValid() && cloudState.status !== "syncing") {
    cloudState.status = "pending";
  }
  saveStoredAuth();
  renderCloudUI();

  if (!isTokenValid()) return;
  clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    pushLocalToCloudNow(false);
  }, AUTO_SYNC_DEBOUNCE_MS);
}

// ============================================================================
// 4. Conflict Modal
// ============================================================================
function openConflictModal(remoteFile, cloudData) {
  const modal = document.getElementById("cloudConflictModal");
  if (!modal) return;
  const cloudCount = (cloudData.customPatterns || []).length;
  const localCount = (appBridge.getCloudSnapshot().customPatterns || []).length;

  const cEl = document.getElementById("conflictCloudSummary");
  const lEl = document.getElementById("conflictLocalSummary");
  if (cEl) cEl.textContent = `${cloudCount} plantilla/es custom · Modificat ${formatTimeHuman(remoteFile.modifiedTime)}`;
  if (lEl) lEl.textContent = `${localCount} plantilla/es custom · En aquest navegador`;
  modal.classList.add("open");
}

function closeConflictModal() {
  document.getElementById("cloudConflictModal")?.classList.remove("open");
}

async function resolveConflict(choice) {
  const payload = pendingConflictPayload;
  pendingConflictPayload = null;
  closeConflictModal();
  if (!payload) return;

  try {
    if (choice === "cloud") {
      await appBridge.applyCloudSnapshot(payload.cloudData, "replace");
      cloudState.fileId = payload.remoteFile.id;
      cloudState.lastCloudModifiedTime = payload.remoteFile.modifiedTime;
      cloudState.lastSyncedAt = new Date().toISOString();
      cloudState.localDirtySinceSync = false;
      cloudState.status = "synced";
      saveStoredAuth();
      appBridge.showToast?.("☁️ Versió del Drive aplicada");
      renderCloudUI();
      return;
    }

    if (choice === "local") {
      cloudState.fileId = payload.remoteFile.id;
      await pushLocalToCloudNow(true);
      return;
    }

    if (choice === "merge") {
      cloudState.fileId = payload.remoteFile.id;
      await appBridge.applyCloudSnapshot(payload.cloudData, "merge");
      await pushLocalToCloudNow(true);
      appBridge.showToast?.("☁️ Plantilles combinades i sincronitzades!");
    }
  } catch (err) {
    cloudState.status = err?.code === "TOKEN_EXPIRED" ? "expired" : "error";
    cloudState.errorMessage = translateDriveError(err);
    renderCloudUI();
  }
}

// ============================================================================
// 5. Topbar Button & Popover UI
// ============================================================================
export function openCloudPopover() {
  document.getElementById("dataExportDropdown")?.classList.remove("open");
  document.getElementById("cloudPopover")?.classList.add("open");
  renderCloudUI();
}

export function closeCloudPopover() {
  document.getElementById("cloudPopover")?.classList.remove("open");
}

function googleIconSvg() {
  return `<svg width="15" height="15" viewBox="0 0 48 48" aria-hidden="true" style="flex-shrink:0;">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
  </svg>`;
}

function renderCloudUI() {
  const btn = document.getElementById("btnCloudDrive");
  const body = document.getElementById("cloudPopoverBody");
  if (!btn || !body) return;

  let dotClass = "offline";
  let label = "Drive";
  let title = "Sincronitza opcionalment les teves plantilles i ajustos al teu Google Drive personal";

  if (cloudState.status === "synced") {
    dotClass = "online";
    label = "Drive ✓";
    title = `Sincronitzat amb Google Drive (${cloudState.user?.email || "connectat"})`;
  } else if (cloudState.status === "syncing" || cloudState.status === "connecting") {
    dotClass = "syncing";
    label = "Sync…";
    title = "Sincronitzant configuració amb Google Drive…";
  } else if (cloudState.status === "pending") {
    dotClass = "pending";
    label = "Drive ·";
    title = "Canvis pendents de pujar a Google Drive";
  } else if (cloudState.status === "expired") {
    dotClass = "expired";
    label = "Reconectar";
    title = "Sessió de Google en pausa. Clica per tornar a connectar.";
  } else if (cloudState.status === "error") {
    dotClass = "error";
    label = "Drive !";
    title = cloudState.errorMessage || "Error de sincronització amb Google Drive";
  }

  btn.title = title;
  btn.innerHTML = `<span class="cloud-status-dot ${dotClass}"></span><span>☁️ ${escapeHtml(label)}</span>`;

  const isFileProtocol = window.location.protocol === "file:";
  const fileWarnHtml = isFileProtocol
    ? `<div class="cloud-alert warn"><strong>⚠️ Obert amb <code>file://</code></strong><br/>Inicia GoTelem des de GitHub Pages o <code>http://localhost:8765</code> per connectar Google Drive.</div>`
    : "";
  const loopbackWarnHtml = isRawLoopbackIp()
    ? `<div class="cloud-alert warn"><strong>⚠️ Obert amb IP <code>${escapeHtml(window.location.hostname)}</code></strong><br/>Google OAuth bloqueja <code>127.0.0.1</code> (<code>Error 400: origin_mismatch</code>). Obre GoTelem a <code>localhost</code> perquè funcioni.<div style="margin-top:6px;"><button type="button" class="btn btn-primary btn-sm" id="btnSwitchToLocalhost" style="width:100%;">🔀 Canviar a ${escapeHtml(getLocalhostSwitchUrl())}</button></div></div>`
    : "";
  const errorHtml = cloudState.errorMessage
    ? `<div class="cloud-alert error">${escapeHtml(cloudState.errorMessage)}</div>`
    : "";

  const snap = appBridge?.getCloudSnapshot?.();
  const tplCnt = snap?.customPatterns?.length || 0;
  const remCnt = Object.keys(snap?.rememberedWidgets || {}).length;

  // View A: Connected
  if (isTokenValid()) {
    const userName = cloudState.user?.name || "Compte de Google";
    const userEmail = cloudState.user?.email || "Sessió activa";
    const initial = (userName[0] || "G").toUpperCase();
    const safePic = cloudState.user?.picture && isSafeHttpsUrl(cloudState.user.picture) ? cloudState.user.picture.trim() : "";
    const avatarHtml = safePic
      ? `<img src="${escapeHtml(safePic)}" alt="" class="cloud-avatar-img" referrerpolicy="no-referrer" />`
      : `<div class="cloud-avatar-fallback">${escapeHtml(initial)}</div>`;

    let syncBadge = "🟢 Sincronitzat al núvol";
    if (cloudState.status === "syncing") syncBadge = "🔄 Sincronitzant ara mateix…";
    else if (cloudState.status === "pending") syncBadge = "⏳ Canvis pendents de sincronitzar…";
    else if (cloudState.status === "error") syncBadge = "⚠️ Error en l'últim intent";

    body.innerHTML = `
      ${errorHtml}
      <div class="cloud-user-card">
        ${avatarHtml}
        <div class="cloud-user-meta">
          <div class="cloud-user-name">${escapeHtml(userName)}</div>
          <div class="cloud-user-email">${escapeHtml(userEmail)}</div>
        </div>
      </div>

      <div class="cloud-sync-status-box">
        <div class="cloud-sync-headline">${syncBadge}</div>
        <div class="cloud-sync-sub">Última còpia: <strong>${escapeHtml(formatTimeHuman(cloudState.lastSyncedAt))}</strong></div>
        <div class="cloud-sync-sub" style="margin-top:3px;">${tplCnt} plantilles custom · ${remCnt} posicions recordades · ajustos globals</div>
      </div>

      <button class="btn btn-primary" style="width:100%;" id="btnCloudSyncNow" ${inFlightSync ? "disabled" : ""}>
        🔄 Sincronitzar ara
      </button>

      <div class="cloud-dual-btns">
        <button class="btn btn-sm" id="btnCloudForcePull" title="Descarregar la còpia guardada a Google Drive">📥 Baixar del Drive</button>
        <button class="btn btn-sm" id="btnCloudForcePush" title="Pujar les plantilles i ajustos actuals">📤 Forçar pujada</button>
      </div>

      <div class="cloud-logout-section">
        <button class="cloud-text-btn" id="btnCloudDisconnectOnly">🚪 Desconnectar Drive (mantenir còpia local)</button>
        <button class="cloud-text-btn danger" id="btnCloudDisconnectAndWipe" title="Ideal si estàs en un ordinador compartit">🧹 Tancar sessió i netejar aquest dispositiu</button>
      </div>
    `;

    body.querySelector("#btnCloudSyncNow")?.addEventListener("click", () => performSmartSync());
    body.querySelector("#btnCloudForcePull")?.addEventListener("click", () => forcePullFromCloud());
    body.querySelector("#btnCloudForcePush")?.addEventListener("click", () => pushLocalToCloudNow(true));
    body.querySelector("#btnCloudDisconnectOnly")?.addEventListener("click", () => disconnectGoogleDrive(false));
    body.querySelector("#btnCloudDisconnectAndWipe")?.addEventListener("click", () => {
      if (confirm("Es tancarà la sessió i s'esborraran les teves plantilles i preferències d'aquest navegador (quedaran intactes al teu Google Drive). Vols continuar?")) {
        disconnectGoogleDrive(true);
      }
    });
    return;
  }

  // View B: Expired session (1-click fast reconnect)
  if (cloudState.everConnected && cloudState.status === "expired") {
    const emailTxt = cloudState.user?.email || "el teu compte de Google";
    body.innerHTML = `
      ${fileWarnHtml}
      ${loopbackWarnHtml}
      ${errorHtml}
      <p class="cloud-desc">
        La sessió temporal amb <strong>${escapeHtml(emailTxt)}</strong> ha finalitzat per seguretat.
        ${cloudState.localDirtySinceSync ? "<br/><strong>Tens canvis locals pendents de pujar!</strong>" : ""}
      </p>
      <button class="google-signin-btn" id="btnCloudFastReconnect">
        ${googleIconSvg()}
        <span>Tornar a connectar Drive</span>
      </button>
      <div class="cloud-logout-section" style="margin-top:6px;">
        <button class="cloud-text-btn" id="btnCloudSwitchAccount">Canviar de compte de Google</button>
        <button class="cloud-text-btn danger" id="btnCloudForgetDevice">Desvincular aquest dispositiu</button>
      </div>
    `;
    body.querySelector("#btnSwitchToLocalhost")?.addEventListener("click", () => { window.location.href = getLocalhostSwitchUrl(); });
    body.querySelector("#btnCloudFastReconnect")?.addEventListener("click", () => startGoogleSignIn({ fastReconnect: true }));
    body.querySelector("#btnCloudSwitchAccount")?.addEventListener("click", () => startGoogleSignIn({ fastReconnect: false }));
    body.querySelector("#btnCloudForgetDevice")?.addEventListener("click", () => disconnectGoogleDrive(false));
    return;
  }

  // View C: Disconnected
  const customCid = (() => { try { return localStorage.getItem(CUSTOM_CLIENT_ID_KEY) || ""; } catch { return ""; } })();
  body.innerHTML = `
    ${fileWarnHtml}
    ${loopbackWarnHtml}
    ${errorHtml}
    <p class="cloud-desc">
      Opcional: connecta el teu <strong>Google Drive</strong> personal per sincronitzar automàticament les teves <b>plantilles custom</b>, tema personalitzat, posicions de widgets i preferències entre ordinadors (PC ↔ Mac).
    </p>
    <div class="cloud-privacy-note">
      🔒 <strong>100% privat i gratuït:</strong> es desa un únic JSON lleuger (<code>gotelem_studio_sync_v1.json</code>) dins la carpeta oculta <code>appDataFolder</code> del teu Drive. Els vídeos MP4 mai es pugen!
    </div>
    <button class="google-signin-btn" id="btnCloudSignIn" ${cloudState.status === "connecting" ? "disabled" : ""}>
      ${googleIconSvg()}
      <span>${
        cloudState.status === "connecting"
          ? "Obrint Google…"
          : cloudState.needsScopeConsent
            ? "Donar permís a Google Drive"
            : "Iniciar sessió amb Google"
      }</span>
    </button>
    <details class="adv-details" style="margin-top:10px;">
      <summary>OAuth Client ID personalitzat (opcional)</summary>
      <div style="font-size:10.5px;color:var(--text-muted);margin:6px 0;">Deixa buit per usar el Client ID per defecte de GoTelem/GitHub Pages.</div>
      <div style="display:flex;gap:5px;">
        <input type="text" id="inpCustomGdriveCid" placeholder="...apps.googleusercontent.com" value="${escapeHtml(customCid)}" style="flex:1;min-width:0;font-size:10.5px;" />
        <button class="btn btn-sm" id="btnSaveGdriveCid">Desar</button>
      </div>
    </details>
  `;

  body.querySelector("#btnSwitchToLocalhost")?.addEventListener("click", () => {
    window.location.href = getLocalhostSwitchUrl();
  });
  body.querySelector("#btnCloudSignIn")?.addEventListener("click", () => {
    startGoogleSignIn({ forceConsent: cloudState.needsScopeConsent });
  });
  body.querySelector("#btnSaveGdriveCid")?.addEventListener("click", () => {
    const val = (body.querySelector("#inpCustomGdriveCid")?.value || "").trim();
    try {
      if (val) localStorage.setItem(CUSTOM_CLIENT_ID_KEY, val);
      else localStorage.removeItem(CUSTOM_CLIENT_ID_KEY);
    } catch {}
    tokenClient = null;
    tokenClientIdUsed = null;
    appBridge?.showToast?.(val ? "OAuth Client ID personalitzat desat" : "OAuth Client ID restablert per defecte");
    renderCloudUI();
  });
}

export function initCloudDrive(bridge) {
  appBridge = bridge;
  loadStoredAuth();

  const btn = document.getElementById("btnCloudDrive");
  const popover = document.getElementById("cloudPopover");
  const closeBtn = document.getElementById("btnCloudClose");

  btn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (popover?.classList.contains("open")) closeCloudPopover();
    else openCloudPopover();
  });

  closeBtn?.addEventListener("click", closeCloudPopover);

  document.addEventListener("click", (ev) => {
    if (!popover || !popover.classList.contains("open")) return;
    const group = document.getElementById("cloudToolbarGroup");
    if (group && !group.contains(ev.target)) closeCloudPopover();
  });

  document.getElementById("btnConflictUseCloud")?.addEventListener("click", () => resolveConflict("cloud"));
  document.getElementById("btnConflictUseLocal")?.addEventListener("click", () => resolveConflict("local"));
  document.getElementById("btnConflictMerge")?.addEventListener("click", () => resolveConflict("merge"));
  document.getElementById("btnCloseConflictModal")?.addEventListener("click", closeConflictModal);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (!isTokenValid() || inFlightSync) return;
    const now = Date.now();
    if (now - lastVisibilityCheckAt < VISIBILITY_CHECK_THROTTLE_MS) return;
    lastVisibilityCheckAt = now;
    performSmartSync({ lightCheckOnly: true });
  });

  renderCloudUI();

  if (isTokenValid()) {
    performSmartSync();
  }
}
