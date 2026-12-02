const { app, BrowserWindow, ipcMain, globalShortcut, session, systemPreferences, shell, nativeTheme, webContents } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const Screenshots = require("electron-screenshots");
const { version: QASK_VERSION } = require("./package.json");

// The npm package id stays lowercase (`qask`), but every user-facing surface
// should read `Qask`. Pin the existing userData path first so changing the
// application name does not orphan provider logins or Qask settings.
let initialUserDataPath = null;
try {
  initialUserDataPath = app.getPath("userData");
} catch (error) {
  console.warn("[app] could not read userData path", error?.message || error);
}
app.setName("Qask");
if (initialUserDataPath) {
  app.setPath("userData", initialUserDataPath);
}
if (process.platform === "win32") {
  app.setAppUserModelId("com.icreator.qask");
}
const {
  inspectAttachmentPath,
  sanitizeAttachmentFileName,
  getAttachmentKindForFileName,
  getAttachmentMimeType,
} = require("./local-data-boundary.cjs");

// ---------------------------------------------------------------------------
// Magpie bridge
//
// Magpie is a local LLM gateway the user runs on this machine. It serves every
// model the user has configured — subscriptions, API keys, local models and
// routing groups — behind one OpenAI-compatible endpoint on loopback.
//
// This bridge is the only place Qask talks to it, and it runs in the main
// process on purpose. Magpie refuses a browser-ish caller: a request carrying
// `Origin: null` (what a file:// renderer sends) is answered 403 by its
// corsGuard, and even a gateway key does not earn CORS headers, so the renderer
// could not read the reply. A request from here carries no Origin at all, which
// magpie's corsGuard explicitly lets through untouched — the same path every
// agent takes.
//
// Magpie's own docs (docs/integrating.md) describe exactly this use: read the
// port from settings.json, never write it, and name the caller with a
// `magpie-<app-id>` key so its Usage page can attribute the calls.
// ---------------------------------------------------------------------------
const MAGPIE_DEFAULT_PORT = 3425;
const MAGPIE_CALLER_KEY = "magpie-qask";
const MAGPIE_SETTINGS_TTL_MS = 5_000;
const MAGPIE_HELLO_TIMEOUT_MS = 2_500;
const MAGPIE_MODELS_TIMEOUT_MS = 10_000;
const MAGPIE_CHAT_TIMEOUT_MS = 15_000;

// Only a loopback magpie is ever dialled: a "port" read from a file the user
// can edit must never turn this bridge into a way to reach another computer.
const MAGPIE_ALLOWED_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

let magpieSettingsCache = null; // { at: number, value: { port, base, reason } }
const magpieRequests = new Map(); // requestId -> AbortController

function magpieConfigDirCandidates() {
  const home = app.getPath("home");
  const dirs = [];
  const xdg = process.env.XDG_CONFIG_HOME;
  if (typeof xdg === "string" && xdg) {
    dirs.push(path.join(xdg, "magpie"));
  }
  // Magpie's docs: ~/.config/magpie, or $XDG_CONFIG_HOME/magpie when set.
  // Windows keeps the same shape under the user's folder.
  dirs.push(path.join(home, ".config", "magpie"));
  return dirs;
}

// readMagpieEndpoint returns where magpie listens, or why it could not be
// found. It reads settings.json only; it never writes.
function readMagpieEndpoint() {
  const now = Date.now();
  if (magpieSettingsCache && now - magpieSettingsCache.at < MAGPIE_SETTINGS_TTL_MS) {
    return magpieSettingsCache.value;
  }
  let value = null;
  for (const dir of magpieConfigDirCandidates()) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(dir, "settings.json"), "utf8");
    } catch (error) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      value = { port: 0, base: "", reason: "settings-unreadable" };
      break;
    }
    const configured = Number(parsed?.port);
    const port = Number.isInteger(configured) && configured >= 1024 && configured <= 65535
      ? configured
      : MAGPIE_DEFAULT_PORT;
    value = { port, base: `http://127.0.0.1:${port}`, reason: "" };
    break;
  }
  if (!value) {
    // settings.json lives where magpie was started with; an address from the
    // environment is still worth trying, but only on loopback.
    const fromEnv = String(process.env.MAGPIE_ADDR || "").trim();
    const match = /^(?:[a-z]+:\/\/)?([^:/]+):(\d{2,5})$/i.exec(fromEnv);
    if (match && MAGPIE_ALLOWED_HOSTNAMES.has(match[1].toLowerCase())) {
      const port = Number(match[2]);
      value = { port, base: `http://127.0.0.1:${port}`, reason: "" };
    } else {
      value = { port: MAGPIE_DEFAULT_PORT, base: `http://127.0.0.1:${MAGPIE_DEFAULT_PORT}`, reason: "no-settings" };
    }
  }
  magpieSettingsCache = { at: now, value };
  return value;
}

function magpieHeaders(extra = {}) {
  return { authorization: `Bearer ${MAGPIE_CALLER_KEY}`, ...extra };
}

// magpieErrorMessage pulls the message out of the gateway's error shape, which
// is OpenAI's: {error: {message}}. The raw body is never echoed: it can carry
// the upstream vendor's own text.
function magpieErrorMessage(body, status) {
  try {
    const parsed = JSON.parse(body);
    const message = parsed?.error?.message;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch (error) {
    /* not JSON */
  }
  return `magpie answered ${status}`;
}

function magpieNetworkError(error) {
  const name = error?.name || "";
  if (name === "AbortError" || name === "TimeoutError") return "magpie did not answer in time";
  const code = error?.cause?.code || error?.code || "";
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE") return "magpie is not running";
  return "could not reach magpie";
}

async function magpieFetchJson(url, { timeoutMs, init = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || MAGPIE_HELLO_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: magpieHeaders(init.headers),
    });
    const text = await response.text();
    if (!response.ok) {
      return { ok: false, status: response.status, error: magpieErrorMessage(text, response.status) };
    }
    try {
      return { ok: true, status: response.status, data: JSON.parse(text) };
    } catch (error) {
      return { ok: false, status: response.status, error: "magpie answered something that is not JSON" };
    }
  } catch (error) {
    return { ok: false, status: 0, error: magpieNetworkError(error) };
  } finally {
    clearTimeout(timer);
  }
}

// magpieStatus answers whether a running magpie is reachable, and on which
// port. /api/hello identifies it, so another service on the port is reported
// as such rather than being mistaken for a model provider.
async function magpieStatus() {
  const endpoint = readMagpieEndpoint();
  if (!endpoint.base) {
    return { running: false, port: endpoint.port, reason: endpoint.reason || "no-settings" };
  }
  const hello = await magpieFetchJson(`${endpoint.base}/api/hello`, { timeoutMs: MAGPIE_HELLO_TIMEOUT_MS });
  if (!hello.ok) {
    return {
      running: false,
      port: endpoint.port,
      reason: hello.status ? "not-magpie" : "unreachable",
      detail: hello.error,
    };
  }
  if (String(hello.data?.name || "") !== "magpie") {
    return { running: false, port: endpoint.port, reason: "not-magpie" };
  }
  return { running: true, port: endpoint.port, version: String(hello.data?.version || "") };
}

// magpieModels is the catalog every panel's model picker draws from. Magpie
// lists what the user has turned on, routing groups included, so a group the
// user built in magpie's Routing page appears here as one selectable model.
async function magpieModels() {
  const endpoint = readMagpieEndpoint();
  if (!endpoint.base) {
    return { ok: false, models: [], reason: endpoint.reason || "no-settings" };
  }
  const result = await magpieFetchJson(`${endpoint.base}/v1/models`, { timeoutMs: MAGPIE_MODELS_TIMEOUT_MS });
  if (!result.ok) {
    return {
      ok: false,
      models: [],
      reason: result.status === 404 ? "not-magpie" : "unreachable",
      detail: result.error,
    };
  }
  const rows = Array.isArray(result.data?.data) ? result.data.data : [];
  const models = rows
    .map((row) => {
      const id = String(row?.id ?? "");
      return {
        id,
        name: String(row?.display_name || row?.id || ""),
        owner: String(row?.owned_by || ""),
        contextWindow: Number(row?.context_window) || 0,
        maxOutput: Number(row?.max_output_tokens) || 0,
        reasoning: Boolean(row?.reasoning),
        // A routing group is magpie's own; the picker marks it differently.
        isGroup: String(row?.owned_by ?? "") === "magpie" || id.startsWith("group/"),
      };
    })
    .filter((row) => row.id);
  models.sort((left, right) => left.id.localeCompare(right.id));
  return { ok: true, models, port: endpoint.port };
}

// ---------------------------------------------------------------------------
// Streaming chat
//
// The renderer gets one IPC event per chunk so a panel can paint as the text
// arrives, exactly as the web panels stream their own replies. A refusal, an
// abort and a mid-stream failure all end in exactly one `done` event, so a
// panel never waits forever.
// ---------------------------------------------------------------------------
function magpieEmit(sender, requestId, payload) {
  if (!sender || sender.isDestroyed()) return;
  sender.send("magpie:chat-event", { requestId, ...payload });
}

function magpieParseSseChunk(buffer, onEvent) {
  let rest = buffer;
  for (;;) {
    const boundary = rest.indexOf("\n\n");
    if (boundary === -1) return rest;
    const block = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    for (const line of block.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        onEvent(JSON.parse(data));
      } catch (error) {
        /* a keep-alive or a comment: nothing to paint */
      }
    }
  }
}

function magpieTextOfDelta(chunk) {
  const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null;
  const delta = choice?.delta;
  if (!delta) return { text: "", reasoning: "" };
  const text = typeof delta.content === "string" ? delta.content : "";
  // Vendors disagree on where reasoning lands; magpie passes both through.
  const reasoning = typeof delta.reasoning_content === "string"
    ? delta.reasoning_content
    : (typeof delta.reasoning === "string" ? delta.reasoning : "");
  return { text, reasoning };
}

async function magpieChat(event, payload) {
  if (!isTrustedShellSender(event)) {
    return { ok: false, reason: "untrusted-sender" };
  }
  const requestId = String(payload?.requestId || "");
  const model = String(payload?.model || "");
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  if (!requestId || !model) {
    return { ok: false, reason: "invalid-request" };
  }
  // Messages come from the renderer, so only the three roles a chat turn can
  // have are forwarded, and only string content.
  const safeMessages = messages
    .filter((message) => message && ["system", "user", "assistant"].includes(message.role))
    .map((message) => ({ role: message.role, content: String(message.content ?? "") }))
    .slice(-60);
  if (!safeMessages.length) {
    return { ok: false, reason: "no-messages" };
  }

  const endpoint = readMagpieEndpoint();
  if (!endpoint.base) {
    magpieEmit(event.sender, requestId, { type: "done", ok: false, reason: "no-settings" });
    return { ok: true, started: false };
  }

  const controller = new AbortController();
  magpieRequests.set(requestId, controller);
  const timeout = setTimeout(() => controller.abort(), MAGPIE_CHAT_TIMEOUT_MS);
  const sender = event.sender;

  (async () => {
    let usage = null;
    try {
      const response = await fetch(`${endpoint.base}/v1/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: magpieHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          model,
          messages: safeMessages,
          stream: true,
          stream_options: { include_usage: true },
        }),
      });

      if (!response.ok) {
        const body = await response.text();
        magpieEmit(sender, requestId, {
          type: "done",
          ok: false,
          reason: "upstream",
          status: response.status,
          message: magpieErrorMessage(body, response.status),
        });
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        magpieEmit(sender, requestId, { type: "done", ok: false, reason: "no-stream" });
        return;
      }
      const decoder = new TextDecoder();
      let buffer = "";
      const paint = (chunk) => {
        if (chunk?.usage) usage = chunk.usage;
        const { text: piece, reasoning } = magpieTextOfDelta(chunk);
        if (piece || reasoning) {
          magpieEmit(sender, requestId, { type: "chunk", text: piece, reasoning });
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = magpieParseSseChunk(buffer, paint);
      }
      if (buffer.trim()) {
        magpieParseSseChunk(`${buffer}\n\n`, paint);
      }
      magpieEmit(sender, requestId, {
        type: "done",
        ok: true,
        usage: usage
          ? {
            prompt: Number(usage.prompt_tokens) || 0,
            completion: Number(usage.completion_tokens) || 0,
            total: Number(usage.total_tokens) || 0,
          }
          : null,
      });
    } catch (error) {
      const aborted = error?.name === "AbortError" || controller.signal.aborted;
      magpieEmit(sender, requestId, {
        type: "done",
        ok: false,
        reason: aborted ? "aborted" : "network",
        message: aborted ? "" : magpieNetworkError(error),
      });
    } finally {
      clearTimeout(timeout);
      magpieRequests.delete(requestId);
    }
  })();

  return { ok: true, started: true };
}

function magpieCancel(requestId) {
  const key = String(requestId || "");
  const controller = magpieRequests.get(key);
  if (!controller) return false;
  magpieRequests.delete(key);
  controller.abort();
  return true;
}

function magpieAbortAll() {
  for (const controller of magpieRequests.values()) controller.abort();
  magpieRequests.clear();
}

// pathToFileURL keeps the trusted-shell URL valid on Windows (`C:\...`),
// where string-concatenated file URLs do not match the renderer frame URL.
const QASK_SHELL_URL = pathToFileURL(path.join(__dirname, "src", "index.html")).toString();
const PROVIDER_PARTITION_PREFIX = "persist:";
const MICROPHONE_LEASE_DURATION_MS = 30_000;
const PROVIDER_ORIGIN_ALLOWLIST = {
  chatgpt: ["https://chat.openai.com", "https://chatgpt.com", "https://auth.openai.com"],
  gemini: ["https://gemini.google.com", "https://accounts.google.com"],
  doubao: ["https://www.doubao.com"],
  claude: ["https://claude.ai", "https://claude.com", "https://accounts.google.com"],
  copilot: ["https://copilot.microsoft.com", "https://login.microsoftonline.com", "https://login.live.com"],
  deepseek: ["https://chat.deepseek.com"],
  kimi: ["https://kimi.moonshot.cn", "https://www.kimi.com"],
};
// Login origins are reachable by navigation but never targets for composer
// injection or attachment upload.
const AUTH_ONLY_ORIGINS = new Set([
  "https://auth.openai.com",
  "https://accounts.google.com",
  "https://login.microsoftonline.com",
  "https://login.live.com",
]);

let mainWindow = null;
let screenshots = null;

let microphoneLease = null;
const providerSessionPolicies = new WeakMap();
const hasSingleInstanceLock = app.requestSingleInstanceLock();
const layoutLifecycleTraceEnabled = process.env.QASK_TRACE_LAYOUT_LIFECYCLE === "1";

function inspectShellAttachmentPath(filePath) {
  return inspectAttachmentPath(filePath, {
    homeDir: app.getPath("home"),
    userDataDir: app.getPath("userData"),
    resolvePath: (value) => fs.realpathSync(value),
    isRegularFile: (value) => fs.statSync(value).isFile(),
  });
}

if (!hasSingleInstanceLock) {
  app.quit();
}

function getProviderIdFromPartition(partition) {
  if (typeof partition !== "string" || !partition.startsWith(PROVIDER_PARTITION_PREFIX)) {
    return null;
  }
  return partition.slice(PROVIDER_PARTITION_PREFIX.length) || null;
}

function createProviderNavigationPolicy(partition, initialUrl) {
  try {
    const url = new URL(initialUrl);
    if (url.protocol !== "https:") return null;
    const providerId = getProviderIdFromPartition(partition);
    if (!providerId) return null;
    const builtInOrigins = PROVIDER_ORIGIN_ALLOWLIST[providerId];
    const allowedOrigins = Array.isArray(builtInOrigins)
      ? builtInOrigins
      : [url.origin];
    if (!allowedOrigins.includes(url.origin)) return null;
    return {
      partition,
      providerId,
      initialOrigin: url.origin,
      allowedOrigins,
      isCustom: !Array.isArray(builtInOrigins),
    };
  } catch {
    return null;
  }
}

function getProviderNavigationPolicy(providerSession) {
  return providerSession ? providerSessionPolicies.get(providerSession) || null : null;
}

function isAllowedProviderUrl(policy, value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && Array.isArray(policy?.allowedOrigins)
      && policy.allowedOrigins.includes(url.origin);
  } catch {
    return false;
  }
}

function isAllowedInjectionUrl(policy, value) {
  if (!isAllowedProviderUrl(policy, value)) return false;
  try {
    return !AUTH_ONLY_ORIGINS.has(new URL(value).origin);
  } catch {
    return false;
  }
}

function isKimiProviderPolicy(policy) {
  return policy?.providerId === "kimi" && policy.isCustom === false;
}

function policiesMatch(existingPolicy, nextPolicy) {
  if (!existingPolicy || !nextPolicy) return false;
  if (existingPolicy.partition !== nextPolicy.partition || existingPolicy.providerId !== nextPolicy.providerId) return false;
  if (existingPolicy.isCustom || nextPolicy.isCustom) {
    return existingPolicy.isCustom === nextPolicy.isCustom
      && existingPolicy.initialOrigin === nextPolicy.initialOrigin;
  }
  return existingPolicy.allowedOrigins.length === nextPolicy.allowedOrigins.length
    && existingPolicy.allowedOrigins.every((origin) => nextPolicy.allowedOrigins.includes(origin));
}

function configureProviderSession(partition, initialUrl) {
  const nextPolicy = createProviderNavigationPolicy(partition, initialUrl);
  if (!nextPolicy) return null;

  const providerSession = session.fromPartition(partition);
  const existingPolicy = getProviderNavigationPolicy(providerSession);
  if (existingPolicy) {
    if (policiesMatch(existingPolicy, nextPolicy)) {
      return providerSession;
    }
    // A custom model can be removed and re-added with a different origin while
    // the process keeps the same partition. Re-point the custom policy instead
    // of permanently refusing to attach; built-in policies stay fixed.
    if (existingPolicy.isCustom && nextPolicy.isCustom) {
      providerSessionPolicies.set(providerSession, nextPolicy);
      return providerSession;
    }
    return null;
  }

  providerSession.setPermissionCheckHandler(() => false);
  providerSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  providerSession.on("will-download", (event) => event.preventDefault());
  providerSessionPolicies.set(providerSession, nextPolicy);
  return providerSession;
}

function hasActiveMicrophoneLease() {
  if (!microphoneLease) {
    return false;
  }
  if (Date.now() >= microphoneLease.expiresAt) {
    microphoneLease = null;
    return false;
  }
  return true;
}

// A recording can legitimately run for two minutes, so a start lease cannot be
// a fixed 30 s window: Chromium re-checks the media permission whenever it
// opens another audio stream, and a lease that silently expires mid-recording
// turns a device change or re-negotiation into a bogus "无法访问麦克风".
// The lease keeps a short window (so an abandoned lease self-heals) but the
// shell renews it while a recording session is live.
function grantMicrophoneLease() {
  const leaseId = randomUUID();
  microphoneLease = {
    id: leaseId,
    expiresAt: Date.now() + MICROPHONE_LEASE_DURATION_MS,
  };
  return leaseId;
}

// Extends only the lease that is currently held, so a stale renderer cannot
// keep the microphone alive after the owning session released it.
function renewMicrophoneLease(leaseId) {
  if (typeof leaseId !== "string" || leaseId !== microphoneLease?.id) {
    return false;
  }
  if (Date.now() >= microphoneLease.expiresAt) {
    return false;
  }
  microphoneLease.expiresAt = Date.now() + MICROPHONE_LEASE_DURATION_MS;
  return true;
}

function revokeMicrophoneLease(leaseId) {
  if (typeof leaseId !== "string" || leaseId !== microphoneLease?.id) {
    return false;
  }
  microphoneLease = null;
  return true;
}

function isTrustedShellWebContents(contents) {
  return !!mainWindow
    && contents === mainWindow.webContents
    && contents.getURL() === QASK_SHELL_URL;
}

function isAudioOnlyShellCheck(contents, permission, details) {
  return isTrustedShellWebContents(contents)
    && permission === "media"
    && details?.isMainFrame
    && details.mediaType === "audio"
    && hasActiveMicrophoneLease();
}

function isAudioOnlyShellRequest(contents, permission, details) {
  return isTrustedShellWebContents(contents)
    && permission === "media"
    && details?.isMainFrame
    && details.mediaTypes?.length === 1
    && details.mediaTypes[0] === "audio"
    && hasActiveMicrophoneLease();
}

function configureShellSession() {
  const shellSession = session.defaultSession;
  shellSession.setPermissionCheckHandler((contents, permission, _origin, details) => (
    isAudioOnlyShellCheck(contents, permission, details)
  ));
  shellSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(isAudioOnlyShellRequest(contents, permission, details));
  });
}

function enforceProviderNavigation(contents) {
  const preventUntrustedNavigation = (event, url) => {
    const policy = getProviderNavigationPolicy(contents.session);
    if (!policy) return;
    if (!isAllowedProviderUrl(policy, url)) {
      event.preventDefault();
    }
  };
  contents.on("will-navigate", (event, url) => {
    preventUntrustedNavigation(event, url);
  });
  contents.on("will-redirect", (event, url) => {
    preventUntrustedNavigation(event, url);
  });
}

function configureShellLifecycleTrace(contents) {
  if (!layoutLifecycleTraceEnabled || contents !== mainWindow?.webContents) return;
  contents.on("console-message", (details) => {
    if (typeof details.message === "string" && details.message.startsWith("[qask-layout-trace]")) {
      console.info(details.message);
    }
  });
}

function configureWebContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  enforceProviderNavigation(contents);

  contents.on("will-attach-webview", (event, webPreferences, params) => {
    if (!mainWindow || contents !== mainWindow.webContents) {
      event.preventDefault();
      return;
    }
    const providerSession = configureProviderSession(params.partition, params.src);
    if (!providerSession) {
      event.preventDefault();
      return;
    }

    delete webPreferences.preload;
    delete webPreferences.preloadURL;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 900,
    minWidth: 1200,
    minHeight: 720,
    title: "Qask",
    autoHideMenuBar: true,
    ...(process.platform === "win32" ? { icon: path.join(__dirname, "assets", "qask.ico") } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: true,
      spellcheck: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  configureShellLifecycleTrace(mainWindow.webContents);

  if (layoutLifecycleTraceEnabled) {
    mainWindow.webContents.openDevTools({ mode: "detach", activate: false });
  }
  mainWindow.loadFile(path.join(__dirname, "src", "index.html"));
  return mainWindow;
}

function isTrustedShellSender(event) {
  return !!mainWindow
    && event.sender === mainWindow.webContents
    && event.senderFrame?.url === QASK_SHELL_URL;
}

function getTrustedGuestProviderPolicy(guest, { injection = false } = {}) {
  if (!guest || guest.isDestroyed()
    || guest.getType() !== "webview"
    || !mainWindow
    || guest.hostWebContents !== mainWindow.webContents) {
    return null;
  }
  const policy = getProviderNavigationPolicy(guest.session);
  if (!policy) return null;
  const currentUrl = guest.getURL();
  const allowed = injection
    ? isAllowedInjectionUrl(policy, currentUrl)
    : isAllowedProviderUrl(policy, currentUrl);
  return allowed ? policy : null;
}

async function requestMicrophoneAccess(event) {
  if (!isTrustedShellSender(event)) {
    return { granted: false, reason: "untrusted-sender" };
  }

  if (process.platform === "darwin") {
    const status = systemPreferences.getMediaAccessStatus("microphone");
    if (status === "denied" || status === "restricted") {
      return { granted: false, reason: status };
    }
    if (status === "not-determined") {
      const granted = await systemPreferences.askForMediaAccess("microphone");
      if (!granted) {
        return { granted: false, reason: "denied" };
      }
    } else if (status !== "granted") {
      return { granted: false, reason: status };
    }
  }

  return { granted: true, leaseId: grantMicrophoneLease() };
}

function createScreenshotCompletionHandler({ handleScreenshot, endCapture, reportError }) {
  let completionInProgress = false;

  return async (event, buffer) => {
    event.preventDefault();
    if (completionInProgress) {
      return;
    }
    completionInProgress = true;
    try {
      handleScreenshot(event, buffer);
    } catch (error) {
      reportError("Unable to save screenshot");
    } finally {
      try {
        await endCapture();
      } catch (error) {
        reportError("Unable to close screenshot overlay");
      }
      completionInProgress = false;
    }
  };
}

function saveScreenshot(buffer) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `Qask-Screenshot-${timestamp}-${randomUUID()}.png`;
  const qaskFolder = path.join(app.getPath("pictures"), "Qask Screenshots");
  fs.mkdirSync(qaskFolder, { recursive: true });
  const filePath = path.join(qaskFolder, fileName);
  fs.writeFileSync(filePath, buffer);
  return filePath;
}

const ATTACHMENT_SAVE_DIR_NAME = "Qask Attachments";
const ATTACHMENT_SAVE_LIMITS = {
  image: 5 * 1024 * 1024,
  audio: 10 * 1024 * 1024,
  document: 10 * 1024 * 1024,
};

function getAttachmentSaveDirectory() {
  return path.join(app.getPath("pictures"), ATTACHMENT_SAVE_DIR_NAME);
}

function toAttachmentBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

// Recordings and pasted images only exist in renderer memory unless Qask writes
// them somewhere the user can pick from a website's own upload dialog. The main
// process is the only writer, and it accepts bytes only from the trusted shell.
function persistShellAttachment(event, payload) {
  if (!isTrustedShellSender(event)) {
    return { saved: false, reason: "untrusted-sender" };
  }
  const kind = payload?.kind;
  const limit = ATTACHMENT_SAVE_LIMITS[kind];
  if (!limit) {
    return { saved: false, reason: "unsupported-kind" };
  }
  const bytes = toAttachmentBytes(payload?.buffer);
  if (!bytes || bytes.length === 0 || bytes.length > limit) {
    return { saved: false, reason: "invalid-size" };
  }
  try {
    const saveDirectory = getAttachmentSaveDirectory();
    fs.mkdirSync(saveDirectory, { recursive: true });
    const safeName = sanitizeAttachmentFileName(payload?.name, kind);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const fileName = `${timestamp}-${randomUUID().slice(0, 8)}-${safeName}`;
    const filePath = path.join(saveDirectory, fileName);
    fs.writeFileSync(filePath, bytes, { flag: "wx" });
    const relativePath = path.relative(app.getPath("home"), filePath).split(path.sep).join("/");
    return {
      saved: true,
      fileName,
      filePath,
      displayPath: `~/${relativePath}`,
    };
  } catch (error) {
    console.error("Unable to save attachment", error?.code || "unknown");
    return { saved: false, reason: "write-failed" };
  }
}

function revealShellAttachment(event, fileName) {
  if (!isTrustedShellSender(event)) {
    return false;
  }
  if (typeof fileName !== "string" || !fileName || path.basename(fileName) !== fileName) {
    return false;
  }
  const saveDirectory = getAttachmentSaveDirectory();
  const filePath = path.join(saveDirectory, fileName);
  if (path.dirname(filePath) !== saveDirectory || !fs.existsSync(filePath)) {
    return false;
  }
  shell.showItemInFolder(filePath);
  return true;
}

app.on("web-contents-created", (_event, contents) => {
  configureWebContents(contents);
});

app.on("second-instance", () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
});

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) {
    return;
  }
  if (process.platform === "darwin" && app.dock) {
    try {
      app.dock.setIcon(path.join(__dirname, "assets", "qask-logo.png"));
    } catch (error) {
      console.warn("[icon] dock icon failed", error?.message || error);
    }
  }
  configureShellSession();
  createMainWindow();

  screenshots = new Screenshots({ singleWindow: true, logger: () => {} });
  screenshots.on("windowCreated", () => {
    globalShortcut.register("Esc", () => {
      if (screenshots.$win?.isFocused()) {
        screenshots.endCapture();
      }
    });
  });
  screenshots.on("windowClosed", () => globalShortcut.unregister("Esc"));

  const handleScreenshot = (_event, buffer) => {
    saveScreenshot(buffer);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("screenshot-saved");
    }
  };
  const completeScreenshot = createScreenshotCompletionHandler({
    handleScreenshot,
    endCapture: () => screenshots.endCapture(),
    reportError: (message) => console.error(message),
  });
  screenshots.on("ok", completeScreenshot);
  screenshots.on("save", completeScreenshot);
  screenshots.on("cancel", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("screenshot-cancelled");
    }
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  magpieAbortAll();
});

const EXTERNAL_LINK_ALLOWLIST = new Set([
  "https://github.com/CYK16688/Qask",
  "https://github.com/CYK16688/Qask/releases",
]);

ipcMain.handle("app:info", (event) => {
  if (!isTrustedShellSender(event)) return { version: null, platform: null };
  return { version: QASK_VERSION, platform: process.platform };
});

ipcMain.handle("app:open-external", async (event, url) => {
  if (!isTrustedShellSender(event)) return false;
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== "https:" || !EXTERNAL_LINK_ALLOWLIST.has(parsed.toString())) return false;
    await shell.openExternal(parsed.toString());
    return true;
  } catch (error) {
    return false;
  }
});

ipcMain.handle("window:set-always-on-top", (event, enabled) => {
  if (!isTrustedShellSender(event) || !mainWindow) return false;
  mainWindow.setAlwaysOnTop(Boolean(enabled));
  return mainWindow.isAlwaysOnTop();
});

ipcMain.handle("app:set-launch-at-login", (event, enabled) => {
  if (!isTrustedShellSender(event)) return false;
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    return Boolean(app.getLoginItemSettings().openAtLogin);
  } catch (error) {
    return false;
  }
});

ipcMain.handle("app:open-user-data", async (event) => {
  if (!isTrustedShellSender(event)) return false;
  try {
    const error = await shell.openPath(app.getPath("userData"));
    return !error;
  } catch (error) {
    return false;
  }
});

ipcMain.handle("theme:set", (event, mode) => {
  if (!isTrustedShellSender(event)) {
    return { mode: null, effective: null };
  }
  nativeTheme.themeSource = mode === "dark" || mode === "light" ? mode : "system";
  return {
    mode: nativeTheme.themeSource,
    effective: nativeTheme.shouldUseDarkColors ? "dark" : "light",
  };
});
ipcMain.handle("microphone:request-access", requestMicrophoneAccess);
ipcMain.handle("microphone:release-access", (event, leaseId) => {
  if (!isTrustedShellSender(event)) {
    return false;
  }
  return revokeMicrophoneLease(leaseId);
});
ipcMain.handle("microphone:renew-access", (event, leaseId) => {
  if (!isTrustedShellSender(event)) {
    return false;
  }
  return renewMicrophoneLease(leaseId);
});
ipcMain.handle("attachments:inspect", (event, filePath) => {
  if (!isTrustedShellSender(event)) {
    return { allowed: false, reason: "untrusted-sender" };
  }
  const inspection = inspectShellAttachmentPath(filePath);
  if (!inspection.allowed) return inspection;
  try {
    const resolvedPath = fs.realpathSync(filePath);
    const attachmentKind = getAttachmentKindForFileName(resolvedPath);
    if (!attachmentKind) {
      return { allowed: false, reason: "unsupported-file-type" };
    }
    return { ...inspection, filePath: resolvedPath, attachmentKind };
  } catch (error) {
    return { allowed: false, reason: "unreadable-path" };
  }
});

ipcMain.handle("guest:click-kimi-send", async (event, guestId) => {
  if (!isTrustedShellSender(event) || !mainWindow) return { ok: false, reason: "untrusted-sender" };
  const guest = webContents.fromId(Number(guestId));
  const policy = getTrustedGuestProviderPolicy(guest, { injection: true });
  if (!isKimiProviderPolicy(policy)) {
    return { ok: false, reason: "untrusted-guest" };
  }
  let attachedByUs = false;
  try {
    if (!guest.debugger.isAttached()) {
      guest.debugger.attach("1.3");
      attachedByUs = true;
    }
    const { result } = await guest.debugger.sendCommand("Runtime.evaluate", {
      expression: `(() => {
        const el = document.querySelector('.send-button-container');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`,
      returnByValue: true,
    });
    const point = result?.value;
    if (!point) return { ok: false, reason: "no-send-control" };
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: "debugger-failed" };
  } finally {
    if (attachedByUs && guest.debugger.isAttached()) guest.debugger.detach();
  }
});

ipcMain.handle("attachments:upload-to-guest", async (event, payload) => {
  if (!isTrustedShellSender(event) || !mainWindow) {
    return { ok: false, reason: "untrusted-sender" };
  }
  const guest = webContents.fromId(Number(payload?.webContentsId));
  if (!getTrustedGuestProviderPolicy(guest, { injection: true })) {
    return { ok: false, reason: "untrusted-guest" };
  }
  const requested = Array.isArray(payload?.filePaths) ? payload.filePaths : [];
  if (requested.length === 0 || requested.length > 5) {
    return { ok: false, reason: "invalid-file-count" };
  }
  const fileEntries = [];
  for (const candidate of requested) {
    if (typeof candidate !== "string" || !candidate) {
      return { ok: false, reason: "invalid-files" };
    }
    if (!inspectShellAttachmentPath(candidate).allowed) {
      return { ok: false, reason: "invalid-files" };
    }
    let resolvedPath;
    try {
      resolvedPath = fs.realpathSync(candidate);
    } catch (error) {
      return { ok: false, reason: "invalid-files" };
    }
    if (!getAttachmentKindForFileName(resolvedPath)) {
      return { ok: false, reason: "unsupported-file-type" };
    }
    fileEntries.push({
      path: resolvedPath,
      type: getAttachmentMimeType(resolvedPath),
    });
  }

  const inputAcceptsFiles = (input) => {
    if (input.disabled) return false;
    if (fileEntries.length > 1 && input.multiple !== true) return false;
    const tokens = String(input.accept || "").split(",").map((token) => token.trim().toLowerCase()).filter(Boolean);
    if (!tokens.length) return true;
    return fileEntries.every((entry) => {
      const suffix = path.extname(entry.path).toLowerCase();
      return tokens.some((token) => (
        token === "*/*"
        || token === entry.type
        || (token.endsWith("/*") && entry.type.startsWith(token.slice(0, -1)))
        || (token.startsWith(".") && token === suffix)
      ));
    });
  };

  let attachedByUs = false;
  try {
    if (!guest.debugger.isAttached()) {
      guest.debugger.attach("1.3");
      attachedByUs = true;
    }
    await guest.debugger.sendCommand("DOM.enable").catch(() => {});
    const { root } = await guest.debugger.sendCommand("DOM.getDocument", { depth: -1 });
    const { nodeIds = [] } = await guest.debugger.sendCommand("DOM.querySelectorAll", {
      nodeId: root.nodeId,
      selector: 'input[type="file"]',
    });
    const { result: inputsResult } = await guest.debugger.sendCommand("Runtime.evaluate", {
      expression: `Array.from(document.querySelectorAll('input[type="file"]')).map((el) => ({ accept: el.accept, multiple: el.multiple, disabled: el.disabled }))`,
      returnByValue: true,
    });
    const inputs = Array.isArray(inputsResult?.value) ? inputsResult.value : [];
    for (let index = 0; index < nodeIds.length; index += 1) {
      if (!inputAcceptsFiles(inputs[index] || {})) continue;
      try {
        await guest.debugger.sendCommand("DOM.setFileInputFiles", {
          files: fileEntries.map((entry) => entry.path),
          nodeId: nodeIds[index],
        });
        return { ok: true, fileCount: fileEntries.length, inputCount: nodeIds.length, inputIndex: index };
      } catch (error) {
        // Try the next compatible input.
      }
    }
    return { ok: false, reason: inputs.length ? "no-compatible-input" : "no-file-input", inputCount: nodeIds.length };
  } catch (error) {
    return { ok: false, reason: "debugger-failed" };
  } finally {
    if (attachedByUs && guest.debugger.isAttached()) guest.debugger.detach();
  }
});
ipcMain.handle("attachments:persist", persistShellAttachment);
ipcMain.handle("attachments:reveal", revealShellAttachment);

ipcMain.on("take-screenshot", (event) => {
  if (!isTrustedShellSender(event) || !screenshots) {
    return;
  }
  screenshots.startCapture().catch(() => {
    console.error("Unable to start screenshot capture");
  });
});

// Magpie bridge IPC. Every handler re-checks the sender, and the bridge never
// accepts a host or a URL from the renderer: it only dials loopback, on the
// port magpie's own settings.json names.
ipcMain.handle("magpie:status", (event) => {
  if (!isTrustedShellSender(event)) return { running: false, reason: "untrusted-sender" };
  return magpieStatus();
});

ipcMain.handle("magpie:models", (event) => {
  if (!isTrustedShellSender(event)) return { ok: false, models: [], reason: "untrusted-sender" };
  return magpieModels();
});

ipcMain.handle("magpie:chat", (event, payload) => magpieChat(event, payload));

ipcMain.handle("magpie:cancel", (event, requestId) => {
  if (!isTrustedShellSender(event)) return false;
  return magpieCancel(requestId);
});