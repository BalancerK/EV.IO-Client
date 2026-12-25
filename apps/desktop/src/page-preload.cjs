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

  // a newer version is downloaded (main.js): a small notice, never while the mouse is locked in a match
  let version = null, later = false, notice = null;
  const show = () => {
    const on = !!version && !later && !document.pointerLockElement && !!document.body;
    if (!on) { notice?.remove(); notice = null; return; }
    if (notice?.isConnected) return;
    notice = document.createElement("div"); notice.id = "evio-client-update";
    const root = notice.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      div { position: fixed; left: 16px; bottom: 16px; z-index: 2147483647; box-sizing: border-box; width: 300px; padding: 12px 14px; border-radius: 8px;
        background: #11161d; color: #e8edf2; border: 1px solid #2c3743; font: 14px/1.4 system-ui, sans-serif; box-shadow: 0 6px 24px #0008; }
      p { margin: 0 0 10px; } small { display: block; color: #9aa7b4; font-size: 12px; margin-top: 2px; }
      button { font: inherit; border: 0; border-radius: 6px; padding: 6px 12px; margin-right: 8px; cursor: pointer; background: #2b3642; color: #e8edf2; }
      button.now { background: #2f81f7; color: #fff; } button:focus-visible { outline: 2px solid #9ecbff; outline-offset: 2px; }
      </style><div role="status"><p>Update <b></b> is ready<small>It installs by itself when you close the app. Restarting now closes a lobby you host.</small></p><button class="now">Restart now</button><button class="later">Later</button></div>`;
    root.querySelector("b").textContent = version;
    root.querySelector(".now").addEventListener("click", (e) => { if (e.isTrusted) ipcRenderer.send("update-now"); });
    root.querySelector(".later").addEventListener("click", () => { later = true; show(); });
    document.body.append(notice);
  };
  ipcRenderer.on("update-ready", (_e, v) => { version = String(v); show(); });
  document.addEventListener("pointerlockchange", show);
}
