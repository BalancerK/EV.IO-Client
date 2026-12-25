// In the extension's service worker, before its code: the two browser calls Electron does not have (main.js, calls).
const { contextBridge, ipcRenderer } = require("electron");
const invoke = (name, url) => ipcRenderer.invoke(name, url);
contextBridge.executeInMainWorld({
  func: (invoke) => {
    const chrome = globalThis.chrome;
    if (!chrome?.runtime) return;
    const set = (o, k, v) => Object.defineProperty(o, k, { configurable: true, writable: true, value: v });
    set(chrome, "offscreen", { createDocument: (o) => invoke("offscreen-open", o.url), closeDocument: () => invoke("offscreen-close") });
    set(chrome.runtime, "getContexts", async () => (await invoke("offscreen-exists")) ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : []);
    if (!chrome.tabs) set(chrome, "tabs", {});
    set(chrome.tabs, "create", (o) => invoke("tab-open", o.url));
  },
  args: [invoke],
});
