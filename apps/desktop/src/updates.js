// The app keeps itself up to date (electron-updater; where from: "publish" in package.json, written into the package as
// resources/app-update.yml). It looks for a newer version at the start and every few hours, downloads it while no match
// has the mouse, and installs it when the app closes, or at once from the notice in the page. Settings, login and the
// place of the window are the profile's: an update does not touch them.
import updater from "electron-updater";

const FIRST = 5000, AGAIN = 4 * 3600 * 1000, BUSY = 5000;

/** `playing()`: a match has the mouse. `changed()`: `state` is new. */
export function startUpdates({ playing, changed, log = console }) {
  const { autoUpdater } = updater, state = { status: "not checked yet", ready: null, error: null };
  const set = (status, more = {}) => { Object.assign(state, { status, ...more }); changed(state); };
  autoUpdater.logger = log;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.on("update-not-available", () => set("up to date"));
  autoUpdater.on("download-progress", (p) => { state.status = `downloading an update, ${Math.round(p.percent)} %`; });
  autoUpdater.on("update-downloaded", (i) => set(`version ${i.version} is ready: it installs when the app closes`, { ready: i.version }));
  // (no internet, GitHub not answering: the next look tries again; the game is not disturbed)
  autoUpdater.on("error", (e) => { if (!state.ready) set("could not look for updates", { error: String(e?.message ?? e).split("\n")[0].slice(0, 200) }); });
  let busy = false;
  const look = async () => {
    if (busy || state.ready) return;
    busy = true;
    try {
      const r = await autoUpdater.checkForUpdates();
      if (r?.isUpdateAvailable) {
        set(`version ${r.updateInfo.version} found`);
        while (playing()) await new Promise((done) => setTimeout(done, BUSY));
        await autoUpdater.downloadUpdate();
      }
    } catch { /* told by "error" */ } finally { busy = false; }
  };
  setTimeout(look, FIRST); setInterval(look, AGAIN);
  /** Closes the app, installs without a window, starts it again. */
  const install = () => autoUpdater.quitAndInstall(true, true);
  return { state, install };
}
