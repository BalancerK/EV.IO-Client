// Derives the state-packet schema from ev.io's own decoder, in a bundle file the user already has
// (e.g. renderer-tests/snapshot/bundle.js). Writes protocol facts only (opcode, field path,
// decode kind, nesting); no ev.io code is copied.
//
//   node tools/extract-decoder.ts <bundle.js> [out.json]
//
// The decoder is the function holding the player loop `for(...;244===a[i];)`. It is a generated
// forward scan over the packet body `a` with cursor `i`. Recognised forms:
//   N===a[i]&&(PATH=a[++i],i++)                         set
//   N===a[i]?(PATH=a[++i],i++):PATH++  /  PATH--        absent++ / absent--
//   if(N===a[i]){switch(a[++i]){case 0:...}i++}         vec3 (mode byte selects components)
//   for(...;N===a[i];){var K=a[++i];if(i++,K<0)delete MAP[a[i++]];else{...}}   map (entries)
// Everything else that touches the cursor, or loops, is reported as "other" for a human to read.
import fs from "node:fs";
import * as acorn from "acorn";

type Entry =
  | { kind: "set" | "absent++" | "absent--" | "vec3"; op: number; path: string; components?: Record<number, string[]> }
  | { kind: "map"; op: number; path: string; entries: Entry[] }
  | { kind: "default"; path: string; value: "object" | "array" | "vec3" }
  | { kind: "other"; note: string; source: string };

const [bundlePath, outPath] = process.argv.slice(2);
if (!bundlePath) throw new Error("usage: node tools/extract-decoder.ts <bundle.js> [out.json]");
const source = fs.readFileSync(bundlePath, "utf8");
const ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "script", ranges: true }) as any;
const text = (n: any) => source.slice(n.start, n.end);

// Find `for(...;244===X[Y];)` and its enclosing function.
let decoder: any = null, A = "", I = "";
(function find(node: any, fn: any) {
  if (!node || typeof node.type !== "string" || decoder) return;
  if (/Function/.test(node.type)) fn = node;
  const t = node.type === "ForStatement" ? node.test : null;
  if (t && t.type === "BinaryExpression" && t.operator === "===" && t.left.type === "Literal" && t.left.value === 244 && t.right.type === "MemberExpression" && t.right.computed) {
    decoder = fn; A = t.right.object.name; I = t.right.property.name; return;
  }
  for (const k in node) { const v = node[k]; if (Array.isArray(v)) v.forEach((c) => find(c, fn)); else if (v && typeof v.type === "string") find(v, fn); }
})(ast, null);
if (!decoder) throw new Error("decoder (player loop on 244) not found");

// `N===a[i]` → N
const opTest = (n: any): number | null =>
  n && n.type === "BinaryExpression" && n.operator === "===" && n.left.type === "Literal" && typeof n.left.value === "number" &&
  n.right.type === "MemberExpression" && n.right.computed && n.right.object.name === A && n.right.property.type === "Identifier" && n.right.property.name === I ? n.left.value : null;
const isReadNext = (n: any) => n?.type === "MemberExpression" && n.computed && n.object.name === A && n.property.type === "UpdateExpression" && n.property.prefix && n.property.argument.name === I;
const isAdvance = (n: any) => n?.type === "UpdateExpression" && n.argument.type === "Identifier" && n.argument.name === I;

// Field path as text, with the state root and loop keys normalised: n.fullGameState.players[S].x → players[].x
let keys: string[] = [];
const pathOf = (n: any) => {
  let s = text(n).replace(/^[A-Za-z_$][\w$]*\.fullGameState\./, "").replace(/^[A-Za-z_$][\w$]*\.fullGameState$/, "");
  for (const k of keys) s = s.replaceAll(`[${k}]`, "[]");
  return s;
};
// PATH=a[++i], i++   (as a sequence or parenthesised)
const setPair = (n: any): string | null => {
  if (n?.type !== "SequenceExpression" || n.expressions.length !== 2) return null;
  const [as, adv] = n.expressions;
  return as.type === "AssignmentExpression" && as.operator === "=" && isReadNext(as.right) && isAdvance(adv) ? pathOf(as.left) : null;
};
const touchesCursor = (n: any) => new RegExp(`\\b${A}\\[|\\b${I}\\b`).test(text(n));

function visit(node: any, out: Entry[]) {
  if (!node) return;
  switch (node.type) {
    case "BlockStatement": case "Program": node.body.forEach((s: any) => visit(s, out)); return;
    case "ExpressionStatement": visit(node.expression, out); return;
    case "SequenceExpression": node.expressions.forEach((e: any) => visit(e, out)); return;
    case "VariableDeclaration": node.declarations.forEach((d: any) => d.init && visit(d.init, out)); return;
    case "ReturnStatement": if (node.argument) visit(node.argument, out); return;
    case "LogicalExpression": {
      const op = opTest(node.left), p = op !== null && node.operator === "&&" ? setPair(node.right) : null;
      if (p !== null) { out.push({ kind: "set", op: op!, path: p }); return; }
      // default creation: X||(X={}) / X||(X=[]) / X||(X=new Vector3), and `K in MAP||(MAP[K]={})`
      if (node.operator === "||" && !touchesCursor(node)) {
        const as = node.right.type === "AssignmentExpression" ? node.right : null;
        if (as && node.left.type !== "BinaryExpression" && text(node.left) === text(as.left)) {
          const value = as.right.type === "ObjectExpression" ? "object" : as.right.type === "ArrayExpression" ? "array" : as.right.type === "NewExpression" && /Vector3$/.test(text(as.right.callee)) ? "vec3" : null;
          const path = pathOf(as.left);
          if (value && !path.endsWith("[]")) out.push({ kind: "default", path, value });
        }
        return;
      }
      break;
    }
    case "ConditionalExpression": {
      const op = opTest(node.test), p = op !== null ? setPair(node.consequent) : null;
      if (p !== null && node.alternate.type === "UpdateExpression" && pathOf(node.alternate.argument) === p) {
        out.push({ kind: node.alternate.operator === "++" ? "absent++" : "absent--", op: op!, path: p }); return;
      }
      break;
    }
    case "IfStatement": {
      if (node.test.type === "SequenceExpression") {
        node.test.expressions.slice(0, -1).forEach((e: any) => visit(e, out));
        visit({ ...node, test: node.test.expressions.at(-1) }, out); return;
      }
      const op = opTest(node.test), body = node.consequent.type === "BlockStatement" ? node.consequent.body : [node.consequent];
      const sw = body[0]?.type === "SwitchStatement" && isReadNext(body[0].discriminant) ? body[0] : null;
      if (op !== null && sw) {
        const components: Record<number, string[]> = {}; let base = "";
        for (const c of sw.cases) {
          const fields: string[] = [];
          for (const st of c.consequent) {
            const exprs = st.type === "ExpressionStatement" ? (st.expression.type === "SequenceExpression" ? st.expression.expressions : [st.expression]) : [];
            for (const e of exprs) if (e.type === "AssignmentExpression" && isReadNext(e.right)) { const p = pathOf(e.left); base = p.replace(/\.[xyz]$/, ""); fields.push(p.slice(-1)); }
          }
          components[c.test.value] = fields;
        }
        out.push({ kind: "vec3", op, path: base, components }); return;
      }
      if (op === null && !touchesCursor(node.test)) {
        const before = out.length; visit(node.consequent, out); visit(node.alternate, out);
        if (out.slice(before).some((e) => e.kind !== "other")) out.splice(before, 0, { kind: "other", note: "conditional (fields decoded only when true)", source: text(node.test).slice(0, 200) });
        return;
      }
      break;
    }
    case "ForStatement": {
      const op = opTest(node.test);
      if (node.init && (op !== null || touchesCursor(node.init))) visit(node.init, out);
      if (op !== null) {
        const body = node.body.type === "BlockStatement" ? node.body.body : [node.body];
        const decl = body[0]?.type === "VariableDeclaration" ? body[0].declarations[0] : null;
        const key = decl && isReadNext(decl.init) ? decl.id.name : null;
        // if(i++,K<0)delete…;else{…}   or   i++,K<0?delete…:(…)
        const second = body[1]?.type === "ExpressionStatement" ? body[1].expression : null;
        const seqLast = second?.type === "SequenceExpression" ? second.expressions.at(-1) : second;
        const branch = body[1]?.type === "IfStatement" ? body[1] : seqLast?.type === "ConditionalExpression" ? seqLast : null;
        if (key && branch) {
          // the delete branch names the map: delete MAP[a[i++]]
          const del = (branch.consequent.type === "ExpressionStatement" ? branch.consequent.expression : branch.consequent);
          const mapPath = del.type === "UnaryExpression" && del.operator === "delete" ? pathOf(del.argument.object) : "?";
          keys.push(key);
          const entries: Entry[] = []; visit(branch.alternate, entries);
          keys.pop();
          out.push({ kind: "map", op, path: mapPath, entries }); return;
        }
      }
      if (op === null && node.test && !touchesCursor(node.test)) { out.push({ kind: "other", note: "post-loop", source: text(node.test).slice(0, 120) + " :: " + text(node.body).slice(0, 280) }); return; }
      break;
    }
    case "AssignmentExpression": case "UpdateExpression": case "CallExpression": case "UnaryExpression":
      if (!touchesCursor(node)) { out.push({ kind: "other", note: node.type, source: text(node).slice(0, 300) }); return; }
      break;
  }
  out.push({ kind: "other", note: "unrecognised " + node.type, source: text(node).slice(0, 400) });
}

const schema: Entry[] = [];
visit(decoder.body, schema);
const count = (es: Entry[]): Record<string, number> => es.reduce((c: any, e) => { c[e.kind] = (c[e.kind] || 0) + 1; if (e.kind === "map") for (const [k, v] of Object.entries(count(e.entries))) c[k] = (c[k] || 0) + v; return c; }, {});
// Clean schema: paths relative to their container (view, fullGameState, or the map entry).
const rel = (path: string, base: string) => (base && path.startsWith(base + "[].") ? path.slice(base.length + 3) : path);
function clean(es: Entry[], base: string): any[] {
  const out: any[] = [];
  for (const e of es) {
    if (e.kind === "other") { if (/post-loop/.test(e.note) && /eventAge>=5/.test(e.source)) out.at(-1).ageOut = 5; continue; }
    if (e.kind === "default") { const path = rel(e.path, base); if (!base && (path === "" || /^[a-z]$/.test(path))) continue; if (!seenDefault(out, path)) out.push({ kind: "default", path: rootless(path), value: e.value, ...(isView(path) && !base ? { root: "view" } : {}) }); continue; }
    const path = rel(e.path, base), item: any = { op: e.op, kind: e.kind, path: rootless(path) };
    if (!base && isView(path)) item.root = "view";
    if (e.kind === "map") item.entries = clean(e.entries, e.path);
    out.push(item);
  }
  return out;
}
const isView = (p: string) => /^[A-Za-z_$][\w$]*\./.test(p) && !/^(events|players|roomParams|teamScores|projectiles|weaponSpawns)\b/.test(p) && /^[a-z]\./.test(p);
const rootless = (p: string) => (/^[a-z]\./.test(p) ? p.slice(2) : p);
const seenDefault = (out: any[], path: string) => out.some((x) => x.kind === "default" && x.path === rootless(path));
const vectorModes = (() => { for (const e of (function* all(es: Entry[]): any { for (const x of es) { yield x; if (x.kind === "map") yield* all(x.entries); } })(schema)) if (e.kind === "vec3") return e.components; })();
const clean171 = { build: "1-7-1", generatedBy: "tools/extract-decoder.ts", note: "Each packet is applied onto a clone of the previous state view; maps with ageOut drop an entry once its eventAge, incremented once per packet after the map is read, reaches that value.", vectorModes, schema: clean(schema, "") };
if (process.argv[4]) fs.writeFileSync(process.argv[4], JSON.stringify(clean171, null, 1) + "\n");
const result = { source: bundlePath.split(/[\\/]/).pop(), decoderAt: decoder.start, array: A, cursor: I, counts: count(schema), schema };
if (outPath) fs.writeFileSync(outPath, JSON.stringify(result, null, 1));
console.log(JSON.stringify({ decoderAt: result.decoderAt, counts: result.counts }));
