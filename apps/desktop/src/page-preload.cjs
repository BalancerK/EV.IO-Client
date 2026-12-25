// In ev.io's page, before its code.
const { ipcRenderer } = require("electron");
if (location.origin === "https://ev.io" && window === window.top) {
  try {
    // our client is on from the first start (in a browser it is a setting, off by default). Switched off in ev.io's
    // Settings menu, it stays off.
    if (localStorage.getItem("evioWebGPU") === null) localStorage.setItem("evioWebGPU", "1");
    // "Unlimited FPS" in the UI Enhancer's settings: the app starts again if it runs with the other one (main.js)
    ipcRenderer.send("uncapped", localStorage.getItem("evioDesktopUncapped") === "1");
  } catch { /* storage blocked */ }
  const lock = () => ipcRenderer.send("mouse-lock", !!document.pointerLockElement);
  document.addEventListener("pointerlockchange", lock);
  // (back from another window with the mouse still locked)
  window.addEventListener("focus", lock);
}
