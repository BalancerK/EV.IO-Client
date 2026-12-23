// The HUD's texts in the player's language, as ev.io shows them: read from ev.io's own translations in
// its game file on the page (none are shipped with us), only when the browser is not in English.

/** ev.io's choice of one of its languages for the browser's (1-7-1 translateText); null: English. */
export function pickLanguage(browser: string): string | null {
  const codes = ["en", "vi", "th", "es", "jp-ja", "tr", "id", "zh-tw", "zh-cn", "de", "ru", "fr", "pt", "hi", "ph", "ko", "fi"];
  const alias: [string, string][] = [["tw", "zh-tw"], ["ja", "jp"], ["zh", "zh-cn"], ["zh-hant", "zh-tw"], ["zh-hans", "zh-cn"], ["yue-hant", "zh-tw"], ["yue-hans", "zh-cn"], ["fil", "ph"]];
  const given = browser.toLowerCase();
  const as = alias.find(([l]) => (given.includes(l) || l.includes(given)) && l.length <= given.length)?.[1] ?? given;
  const code = codes.find((c) => c.includes(as) || as.includes(c)) ?? "en";
  return code === "en" ? null : code;
}

/** The given English texts in that language, where ev.io's file has them. */
export function readPhrases(bundle: string, texts: readonly string[], code: string): Record<string, string> {
  const out: Record<string, string> = {}, from = bundle.indexOf("t.translateAllText=t.translateText=void 0"), end = bundle.indexOf("t.translateText=function", from);
  if (from < 0 || end < 0) return out;
  const dict = bundle.slice(from, end), unquote = (s: string) => s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c: string) => (c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16)) : c === "n" ? "\n" : c));
  for (const text of texts) {
    const quoted = `'${text.replace(/'/g, "\\'")}':{`;
    let at = dict.indexOf(quoted), length = quoted.length;
    if (at < 0 && /^\w+$/.test(text)) { at = Math.max(dict.indexOf(`{${text}:{`), dict.indexOf(`,${text}:{`)); length = text.length + 3; }
    if (at < 0) continue;
    const pair = /(?:'([^']+)'|(\w+)):'((?:[^'\\]|\\.)*)'(,?)/y;
    pair.lastIndex = at + length;
    for (let m = pair.exec(dict); m; m = m[4] ? pair.exec(dict) : null) if ((m[1] ?? m[2]) === code) { out[text] = unquote(m[3]); break; }
  }
  return out;
}
