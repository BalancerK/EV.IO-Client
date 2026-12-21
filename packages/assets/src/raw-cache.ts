// Raw tier of the asset cache: ev.io's files as ev.io serves them, kept in Cache
// Storage on the player's own machine. It is the UI Enhancer's cache (page-socket-hook.js): same
// name, keys and headers, so a file either one downloaded is a hit for the other and nothing is
// stored twice. Usable from workers.
// - key: "https://ev.io" + path (doubled slashes folded, as ev.io asks for both //sites and /sites);
//   only ev.io's game files (/sites/default/files/, /dist/<build>/public/, /all-skins, /billboards);
// - a download is kept only when whole: not HTML, and as long as its Content-Length when not
//   compressed in transit (ev.io's server can drop a connection and still end with a 200);
// - a hit older than 6 h (lists: 30 min) is checked again in the background (conditional request);
// - size cap and pruning stay with the UI Enhancer's page code, which also has the Clear button.

export const RAW_CACHE = "evio-ext-assets-v2";
const REVALIDATE_MS = 6 * 3600 * 1000, REVALIDATE_LIST_MS = 30 * 60 * 1000;
const isList = (key: string) => key.endsWith("/all-skins") || key.endsWith("/billboards");

/** The cache key for an ev.io path, or null when the file is not cached. */
export function rawKey(path: string): string | null {
  let u: URL;
  // a path is joined as text: "//sites/..." would otherwise be read as a host
  try { u = new URL(path.startsWith("/") ? "https://ev.io" + path : path); } catch { return null; }
  if (u.origin !== "https://ev.io") return null;
  const p = u.pathname.replace(/\/{2,}/g, "/");
  if (p.includes("/maps/test/")) return null;
  if (!(p.startsWith("/sites/default/files/") || /^\/dist\/[^/]+\/public\//.test(p) || p === "/all-skins" || p === "/billboards")) return null;
  return "https://ev.io" + p + u.search;
}

/** Whether a download is fit to keep (the UI Enhancer's assetBodyOk). */
export function bodyOk(key: string, size: number, header: (name: string) => string | null): boolean {
  if (!size) return false;
  const type = (header("content-type") ?? "").toLowerCase();
  if (type.includes("text/html")) return false;
  const enc = (header("content-encoding") ?? "").toLowerCase();
  const len = Number(header("content-length"));
  if ((!enc || enc === "identity") && Number.isFinite(len) && len > 0 && len !== size) return false;
  if (/\.(mp3|ogg|wav|m4a)$/i.test(key.split("?")[0]) && !(type.startsWith("audio/") || type.startsWith("application/octet-stream") || type.startsWith("video/ogg"))) return false;
  return true;
}

export interface RawCacheStats { hits: number; misses: number; stored: number }

export class RawCache {
  readonly stats: RawCacheStats = { hits: 0, misses: 0, stored: 0 };
  private readonly cache: Promise<Cache | null>;
  private readonly revalidated = new Set<string>();

  /** fetchUrl: where a key's file is downloaded from (ev.io itself, or the dev viewer's proxy). */
  private readonly fetchUrl: (path: string) => string;
  constructor(fetchUrl: (path: string) => string, enabled = true) {
    this.fetchUrl = fetchUrl;
    this.cache = enabled && typeof caches !== "undefined" ? caches.open(RAW_CACHE).catch(() => null) : Promise.resolve(null);
  }

  /** The file's bytes: from the cache, or downloaded (and then kept). */
  async bytes(path: string): Promise<Uint8Array> {
    const key = rawKey(path), cache = key ? await this.cache : null;
    if (key && cache) {
      const hit = await cache.match(key).catch(() => undefined);
      if (hit) {
        this.stats.hits++;
        this.revalidate(cache, key, path, hit.clone());
        return new Uint8Array(await hit.arrayBuffer());
      }
      this.stats.misses++;
    }
    const res = await fetch(this.fetchUrl(path));
    if (!res.ok) throw new Error(`${res.status} ${path}`);
    const buf = await res.arrayBuffer();
    if (key && cache && res.status === 200 && bodyOk(key, buf.byteLength, (n) => res.headers.get(n))) this.put(cache, key, buf, res.headers);
    return new Uint8Array(buf);
  }

  private put(cache: Cache, key: string, body: ArrayBuffer, from: Headers) {
    const h = new Headers();
    for (const n of ["content-type", "etag", "last-modified"]) { const v = from.get(n); if (v) h.set(n, v); }
    h.set("x-evio-cached-at", String(Date.now()));
    h.set("x-evio-size", String(body.byteLength));
    cache.put(key, new Response(body, { status: 200, headers: h })).then(() => this.stats.stored++, () => {});
  }

  // Once per key per session, 15-30 s later (never during a join's own downloads).
  private revalidate(cache: Cache, key: string, path: string, hit: Response) {
    if (this.revalidated.has(key)) return;
    const at = Number(hit.headers.get("x-evio-cached-at")) || 0;
    if (Date.now() - at < (isList(key) ? REVALIDATE_LIST_MS : REVALIDATE_MS)) return;
    this.revalidated.add(key);
    const headers: Record<string, string> = {};
    const etag = hit.headers.get("etag"), lm = hit.headers.get("last-modified");
    if (etag) headers["If-None-Match"] = etag;
    if (lm) headers["If-Modified-Since"] = lm;
    setTimeout(() => {
      fetch(this.fetchUrl(path), { headers, cache: "no-store" }).then(async (r) => {
        if (r.status === 304) this.put(cache, key, await hit.arrayBuffer(), hit.headers);
        else if (r.status === 200) { const b = await r.arrayBuffer(); if (bodyOk(key, b.byteLength, (n) => r.headers.get(n))) this.put(cache, key, b, r.headers); }
      }).catch(() => {});
    }, 15000 + Math.random() * 15000);
  }
}
