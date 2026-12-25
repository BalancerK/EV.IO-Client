// The hidden cursor of a locked mouse, held at the window's middle.
//
// With raw mouse movement (unadjustedMovement: what ev.io and our client ask for) Chromium on Windows no longer moves
// the cursor back to the middle, it only keeps it inside the window (render_widget_host_view_event_handler.cc,
// ShouldMoveToCenter; render_widget_host_view_aura.cc, UpdateMouseLockRegion). In full screen that is the whole screen: a
// swipe down or to the side touched its edge and brought up the taskbar. The movement itself comes from the mouse
// (WM_INPUT), not from the cursor, so a cursor that stands still changes nothing in the aim.
import koffi from "koffi";
import { screen } from "electron";

const user32 = koffi.load("user32.dll");
const RECT = koffi.struct("RECT", { left: "int32", top: "int32", right: "int32", bottom: "int32" });
const ClipCursor = user32.func("__stdcall", "ClipCursor", "bool", [koffi.pointer(RECT)]);

/** A small square in the middle of the window's page, in screen pixels. */
export function middleOf(content, toScreen = (r) => r) {
  const r = toScreen(content), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
  return { left: x - 1, top: y - 1, right: x + 2, bottom: y + 2 };
}

/** locked(true | false): the page's mouse lock, as it changes. `pretend` (checks): nothing is done to the user's cursor. */
export function holdCursor(win, pretend = false) {
  let timer = null;
  const state = { held: false, rect: null };
  const clip = (rect) => { state.rect = rect; if (!pretend) ClipCursor(rect); };
  const hold = () => {
    if (win.isDestroyed() || (!pretend && !win.isFocused())) { release(); return; }
    clip(middleOf(win.getContentBounds(), (r) => screen.dipToScreenRect(win, r)));
  };
  const release = () => { if (!timer) return; clearInterval(timer); timer = null; state.held = false; clip(null); };
  // (again and again: Chromium sets its own, larger area whenever the window's size changes)
  const locked = (on) => { if (!on) release(); else if (!timer) { timer = setInterval(hold, 200); state.held = true; hold(); } };
  win.on("blur", release); win.on("close", release); win.webContents.on("render-process-gone", release);
  win.webContents.on("did-start-navigation", (d) => { if (d.isMainFrame && !d.isSameDocument) release(); });
  return { locked, state };
}
