// Pure logic: outline extraction, page ownership, progress stats, reading-plan matching.

export const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
const stripPrefix = (s) =>
  clean(s).replace(/^(chapter|part|appendix)\s*([0-9]+|[ivx]+|[a-z])\s*[.:]?\s*/i, "").replace(/^\d+\s*[.:]\s*/, "");

// ---------- outline extraction (needs a pdf.js document) ----------
export async function extractOutline(pdf) {
  const raw = await pdf.getOutline();
  if (!raw) return [];
  async function pageOf(it) {
    try {
      let dest = it.dest;
      if (typeof dest === "string") dest = await pdf.getDestination(dest);
      if (!Array.isArray(dest)) return null;
      const ref = dest[0];
      return typeof ref === "object" ? (await pdf.getPageIndex(ref)) + 1 : ref + 1;
    } catch {
      return null;
    }
  }
  async function walk(items) {
    const out = [];
    for (const it of items) out.push({ t: clean(it.title) || "(untitled)", p: await pageOf(it), c: await walk(it.items || []) });
    return out;
  }
  return walk(raw);
}

// ---------- model ----------
const PART_RE = /^(part\s+([0-9]+|[ivx]+)\b|[ivx]+\s+[a-z])/i;

// `nav` is exactly where the bookmark points (what a browser would do).
export function buildModel(outline, numPages) {
  const nodes = [];
  const first = outline.length ? outline[0].p || 1 : 1;
  if (!outline.length) nodes.push({ key: "all", title: "Entire book", start: 1, nav: 1, depth: 0, parent: -1, kids: [], synthetic: true });
  else if (first > 1) nodes.push({ key: "fm", title: "Front matter", start: 1, nav: 1, depth: 0, parent: -1, kids: [], synthetic: true });
  const base = nodes.length;
  let nav = 1;
  (function add(items, depth, parent, path) {
    items.forEach((it, k) => {
      const idx = nodes.length;
      if (it.p >= 1 && it.p <= numPages) nav = it.p;
      nodes.push({ key: `${path}${k}|${it.t.slice(0, 40)}`, title: it.t, raw: it.p, nav, depth, parent, kids: [] });
      if (parent >= 0) nodes[parent].kids.push(idx);
      add(it.c, depth + 1, idx, `${path}${k}.`);
    });
  })(outline, 0, -1, "");
  // A page belongs to the last bookmark (in page order) that starts at or before it, so a chapter
  // whose bookmark sits out of sequence in the file still owns the pages it points at.
  let prev = 1;
  for (let i = base; i < nodes.length; i++) {
    const r = nodes[i].raw;
    prev = r >= 1 && r <= numPages ? r : prev;
    nodes[i].start = prev;
  }
  nodes.forEach((n, i) => { n.i = i; n.own = []; });
  const order = nodes.map((n) => n.i).sort((a, b) => nodes[a].start - nodes[b].start || a - b);
  const owner = new Array(numPages + 1).fill(0);
  order.forEach((i, k) => {
    const end = k + 1 < order.length ? nodes[order[k + 1]].start - 1 : numPages;
    for (let p = nodes[i].start; p <= end; p++) { nodes[i].own.push(p); owner[p] = i; }
  });
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    n.pages = n.own.slice();
    for (const k of n.kids) n.pages.push(...nodes[k].pages);
    n.pages.sort((a, b) => a - b);
  }
  nodes.forEach((n) => (n.isChapter = false));
  const mark = (n) => { if (!n.synthetic || n.key === "all") n.isChapter = true; };
  for (const n of nodes) {
    if (n.depth !== 0) continue;
    if (PART_RE.test(n.title)) n.kids.forEach((k) => mark(nodes[k]));
    else mark(n);
  }
  return { nodes, owner, numPages };
}

export function compute(model, disabled, pages) {
  const { nodes, owner, numPages } = model;
  const eff = nodes.map((n) => disabled.has(n.key));
  nodes.forEach((n, i) => { if (n.parent >= 0 && eff[n.parent]) eff[i] = true; });
  const tracked = new Array(numPages + 1).fill(false);
  for (let p = 1; p <= numPages; p++) tracked[p] = !eff[owner[p]];
  const isRead = (p) => !!(pages[p] && pages[p][1]);
  const st = nodes.map((n) => {
    let t = 0, r = 0, secs = 0;
    for (const p of n.pages) {
      if (!tracked[p]) continue;
      t++;
      if (isRead(p)) r++;
      secs += pages[p] ? pages[p][0] : 0;
    }
    return { tracked: t, read: r, secs, done: t > 0 && r === t };
  });
  const sum = { tracked: 0, read: 0, secs: 0, chapters: 0, chaptersDone: 0 };
  for (let p = 1; p <= numPages; p++) {
    if (!tracked[p]) continue;
    sum.tracked++;
    if (isRead(p)) sum.read++;
    sum.secs += pages[p] ? pages[p][0] : 0;
  }
  nodes.forEach((n, i) => {
    if (n.isChapter && st[i].tracked > 0) { sum.chapters++; if (st[i].done) sum.chaptersDone++; }
  });
  sum.left = sum.tracked - sum.read;
  return { eff, tracked, st, sum };
}

export function setEnabled(model, disabled, idx, enable) {
  const { nodes } = model;
  if (!enable) { disabled.add(nodes[idx].key); return; }
  const clear = (i) => { disabled.delete(nodes[i].key); nodes[i].kids.forEach(clear); };
  clear(idx);
  let cur = idx;
  while (nodes[cur].parent >= 0) {
    const par = nodes[cur].parent;
    if (disabled.has(nodes[par].key)) {
      disabled.delete(nodes[par].key);
      nodes[par].kids.forEach((s) => { if (s !== cur) disabled.add(nodes[s].key); });
    }
    cur = par;
  }
}

// ---------- reading plan (book_chapters.txt) ----------
const STOP = new Set(["the", "a", "an", "of", "and", "with", "to", "in", "for", "your", "into", "on"]);
const toks = (s) => stripPrefix(s).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !STOP.has(t));
const tokEq = (a, b) => a === b || (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5));
function similarity(a, b) {
  const A = toks(a), B = toks(b);
  if (!A.length || !B.length) return 0;
  const used = new Set();
  let m = 0;
  for (const x of A) {
    const j = B.findIndex((y, k) => !used.has(k) && tokEq(x, y));
    if (j >= 0) { used.add(j); m++; }
  }
  return (2 * m) / (A.length + B.length);
}

export function parsePlan(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s*[.)]\s*([^:]+?)\s*:\s*(.*)$/);
    if (!m) continue;
    const rest = m[3];
    const chapters = [];
    const re = /\bch(?:apter)?\.?\s*(\d+)\s*\(([^)]+)\)/gi;
    let c;
    while ((c = re.exec(rest))) chapters.push({ n: +c[1], title: c[2].trim() });
    let mode = "some";
    if (!chapters.length) mode = /read\s+all/i.test(rest) ? "all" : /optional|reference|skip/i.test(rest) ? "none" : "all";
    else if (/read\s+all/i.test(rest)) mode = "all";
    out.push({ num: +m[1], name: m[2], mode, chapters, match: (file) => new RegExp(`^\\s*${+m[1]}\\s*[.)]`).test(file) });
  }
  return out;
}

const norm = (s) => clean(s).toLowerCase().replace(/[\s.:;,]+$/g, "");

// reading-plan.json: { "books": [ { "book": "<start of file name>", "read": "all" | [] | ["exact TOC title", ...] } ] }
export function parseJsonPlan(obj) {
  if (!obj || !Array.isArray(obj.books)) throw new Error('reading-plan.json needs a "books" list');
  return obj.books.map((b, i) => {
    if (!b.book) throw new Error(`books[${i}] has no "book" name`);
    const read = b.read;
    const mode = read === "all" ? "all" : Array.isArray(read) && read.length ? "some" : "none";
    const sel = norm(b.book);
    return {
      name: b.book, mode, exact: true, chapters: (Array.isArray(read) ? read : []).map((t) => ({ title: t })),
      match: (file) => norm(file).startsWith(sel),
    };
  });
}

// Returns { disabled:Set(keys), unmatched:[titles], matched:[titles] }
export function applyPlan(model, entry) {
  const { nodes } = model;
  if (entry.mode === "all") return { disabled: new Set(), unmatched: [], matched: [] };
  if (entry.mode === "none") return { disabled: new Set(nodes.filter((n) => n.depth === 0).map((n) => n.key)), unmatched: [], matched: [] };
  const wanted = new Set(), anc = new Set(), unmatched = [], matched = [];
  const numOf = (t) => { const m = clean(t).match(/^(?:chapter\s+)?(\d+)\s*[.:]/i); return m ? +m[1] : null; };
  for (const ch of entry.chapters) {
    let best = -1, bs = 0;
    nodes.forEach((n, i) => {
      if (entry.exact) {
        if (norm(n.title) === norm(ch.title) && bs < 1) { bs = 1; best = i; }
        return;
      }
      if (n.depth > 1 || n.synthetic) return;
      let s = similarity(ch.title, n.title);
      if (s >= 0.5 && s < 0.8 && numOf(n.title) === ch.n) s = 0.8; // same chapter number, reworded title
      if (s > bs + 1e-9) { bs = s; best = i; }
    });
    if (best >= 0 && bs >= 0.75) {
      wanted.add(best); matched.push(ch.title);
      for (let p = nodes[best].parent; p >= 0; p = nodes[p].parent) anc.add(p);
    } else unmatched.push(ch.title);
  }
  const disabled = new Set();
  const roots = nodes.filter((n) => n.parent < 0).map((n) => n.i);
  const rec = (i) => {
    if (wanted.has(i)) return;
    if (anc.has(i)) { nodes[i].kids.forEach(rec); return; }
    disabled.add(nodes[i].key);
  };
  roots.forEach(rec);
  return { disabled, unmatched, matched };
}

// ---------- formatting ----------
export function fmtDur(s) {
  s = Math.round(s || 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

export const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function displayName(file) {
  return file.replace(/\.pdf$/i, "").replace(/\s*\((?:[^)]*z-?lib[^)]*)\)/gi, "").replace(/_/g, " ").trim();
}
