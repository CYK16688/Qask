const { contextBridge, ipcRenderer } = require("electron");
const { webUtils } = require("electron");

contextBridge.exposeInMainWorld("qask", {
  screenshot: {
    take: () => ipcRenderer.send('take-screenshot'),
    onSaved: (callback) => ipcRenderer.on('screenshot-saved', () => callback()),
    onCancelled: (callback) => ipcRenderer.on('screenshot-cancelled', () => callback()),
  },
  theme: {
    set: (mode) => ipcRenderer.invoke("theme:set", mode),
  },
  app: {
    info: () => ipcRenderer.invoke("app:info"),
    openExternal: (url) => ipcRenderer.invoke("app:open-external", url),
    openUserData: () => ipcRenderer.invoke("app:open-user-data"),
    setLaunchAtLogin: (enabled) => ipcRenderer.invoke("app:set-launch-at-login", enabled),
  },
  window: {
    setAlwaysOnTop: (enabled) => ipcRenderer.invoke("window:set-always-on-top", enabled),
  },
  guest: {
    clickKimiSend: (guestId) => ipcRenderer.invoke("guest:click-kimi-send", guestId),
  },
  microphone: {
    requestAccess: () => ipcRenderer.invoke("microphone:request-access"),
    renewAccess: (leaseId) => ipcRenderer.invoke("microphone:renew-access", leaseId),
    releaseAccess: (leaseId) => ipcRenderer.invoke("microphone:release-access", leaseId),
  },
  attachments: {
    inspect: (file) => {
      const filePath = webUtils.getPathForFile(file);
      return ipcRenderer.invoke("attachments:inspect", filePath);
    },
    persist: (payload) => ipcRenderer.invoke("attachments:persist", payload),
    reveal: (fileName) => ipcRenderer.invoke("attachments:reveal", fileName),
    uploadToGuest: (payload) => ipcRenderer.invoke("attachments:upload-to-guest", payload),
  },
  // Magpie is a local LLM gateway. The renderer never holds its address or
  // dials it: the main process resolves the port from magpie's own
  // settings.json and sends the request without an Origin, which is the only
  // shape magpie's gateway answers a non-agent caller in.
  magpie: {
    status: () => ipcRenderer.invoke("magpie:status"),
    models: () => ipcRenderer.invoke("magpie:models"),
    chat: (payload) => ipcRenderer.invoke("magpie:chat", payload),
    cancel: (requestId) => ipcRenderer.invoke("magpie:cancel", requestId),
    // One call per chunk, so a panel paints as the reply streams.
    onChatEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("magpie:chat-event", listener);
      return () => ipcRenderer.removeListener("magpie:chat-event", listener);
    },
  },
  diagnostics: {
    layoutLifecycleTraceEnabled: process.env.QASK_TRACE_LAYOUT_LIFECYCLE === "1",
  },
});
