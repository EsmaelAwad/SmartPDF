import * as pdfjs from "./vendor/pdf.min.mjs";
import {
  extractOutline, buildModel, compute, setEnabled, parsePlan, parseJsonPlan, applyPlan, fmtDur, dayKey, displayName,
} from "./model.js";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", import.meta.url).href;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const now = () => Date.now() / 1000;

async function api(path, body = {}, keepalive = false) {
  const r = await fetch(path, {
    method: "POST", headers: { "X-PDFI": "1", "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive,
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}

const COLORS = { yellow: "#ffe45e", green: "#8be28b", blue: "#7cc4ff", pink: "#ff9ec7" };
const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

const S = {
  settings: { idle: 180, dwell: 5, confirm: 7, zoom: "fit" },
  recent: [], course: null, order: [], books: {}, cur: null, mode: "pdf", scope: "book", metric: "time",
  showHidden: false, stab: "toc", pdf: null, scale: 1, zoom: "fit", gen: 0, indexing: Promise.resolve(),
  annStack: [], noteSort: { by: "page", dir: 1 },
};
const B = () => S.books[S.cur];
const I = (n, cls = "") => `<svg class="i ${cls}"><use href="#i-${n}"/></svg>`;

// ======================================================================= toasts / modal
function toast({ html, ok = false, ms = 0, actions = [], onExpire }) {
  const el = document.createElement("div");
  el.className = "toast" + (ok ? " ok" : "");
  el.innerHTML = ok ? `<div class="msg">${I("check")}<div>${html}</div></div>` : `<div>${html}</div>`;
  let timer = null, closed = false;
  const close = () => { if (closed) return; closed = true; clearTimeout(timer); el.remove(); };
  if (actions.length) {
    const row = document.createElement("div");
    row.className = "row";
    for (const a of actions) {
      const b = document.createElement("button");
      b.className = a.primary ? "primary" : "btn";
      b.textContent = a.label;
      b.onclick = () => { close(); a.fn && a.fn(); };
      row.append(b);
    }
    el.append(row);
  }
  if (ms) {
    if (onExpire) {
      const cd = document.createElement("div");
      cd.className = "cd";
      cd.style.transition = `width ${ms}ms linear`;
      el.append(cd);
      requestAnimationFrame(() => requestAnimationFrame(() => (cd.style.width = "0")));
    }
    timer = setTimeout(() => { const f = !closed; close(); if (f && onExpire) onExpire(); }, ms);
  }
  $("#toasts").append(el);
  return { close, el };
}

function modal({ title, html, buttons }) {
  const m = $("#modal"), box = $(".box", m);
  box.innerHTML = `<h2>${esc(title)}</h2><div class="body">${html}</div><div class="acts"></div>`;
  const close = () => (m.hidden = true);
  for (const b of buttons) {
    const el = document.createElement("button");
    el.className = b.primary ? "primary" : "btn";
    el.textContent = b.label;
    el.onclick = async () => { if (!b.keep) close(); if (b.fn) await b.fn(box); };
    $(".acts", box).append(el);
  }
  m.hidden = false;
  return { close, box };
}

// ======================================================================= course / books
function prep(bk) {
  if (!bk.outline || !bk.numPages) { bk.model = bk.calc = null; return; }
  bk.model = buildModel(bk.outline, bk.numPages);
  if (!bk.expanded) bk.expanded = new Set(bk.model.nodes.filter((n) => n.depth === 0 && !n.isChapter && n.kids.length).map((n) => n.key));
  recalc(bk);
}
const recalc = (bk) => { if (bk.model) bk.calc = compute(bk.model, bk.disabled, bk.pages); };

async function openCourse(path) {
  await flush();
  const d = await api("/api/course/open", { path });
  S.course = d.course;
  S.order = d.books.map((b) => b.id);
  S.books = {};
  for (const b of d.books) { S.books[b.id] = { ...b, disabled: new Set(b.disabled) }; prep(S.books[b.id]); }
  $("#courseName").textContent = S.course.name;
  $("#empty").hidden = true;
  S.cur = null;
  renderBooks();
  const start = S.books[S.course.last_book] ? S.course.last_book : S.order[0];
  await openBook(start);
  S.indexing = indexAll();
  autoApplyPlan(d).catch((e) => toast({ html: esc(e.message), ms: 6000 }));
  refreshRecent();
}

async function ensureOutline(bk, pdf) {
  const numPages = pdf.numPages;
  const outline = await extractOutline(pdf);
  await api("/api/outline", { book: bk.id, numPages, outline });
  bk.outline = outline;
  bk.numPages = numPages;
  prep(bk);
}

async function indexAll() {
  for (const id of S.order) {
    const bk = S.books[id];
    if (bk.outline || id === S.cur) continue;
    try {
      const task = pdfjs.getDocument({ url: `/pdf/${id}` });
      const pdf = await task.promise;
      await ensureOutline(bk, pdf);
      task.destroy();
    } catch (e) { console.warn("index failed", bk.file, e); }
    renderBooks();
    if (S.mode === "insights") renderInsights();
  }
}

function decodeSizes(rle) { const out = []; for (const [w, h, n] of rle) for (let i = 0; i < n; i++) out.push([w, h]); return out; }
async function loadSizes(bk, pdf) {
  if (bk.sizes) { const a = decodeSizes(bk.sizes); if (a.length === pdf.numPages) return a; }
  const out = [];
  for (let i = 1; i <= pdf.numPages; i += 24) {
    $("#loading").textContent = `Preparing layout… ${Math.round((i / pdf.numPages) * 100)}%`;
    const batch = await Promise.all(Array.from({ length: Math.min(24, pdf.numPages - i + 1) }, async (_, k) => {
      const v = (await pdf.getPage(i + k)).getViewport({ scale: 1 });
      return [Math.round(v.width * 100) / 100, Math.round(v.height * 100) / 100];
    }));
    out.push(...batch);
  }
  const rle = [];
  for (const [w, h] of out) {
    const l = rle[rle.length - 1];
    if (l && l[0] === w && l[1] === h) l[2]++; else rle.push([w, h, 1]);
  }
  bk.sizes = rle;
  api("/api/sizes", { book: bk.id, sizes: rle });
  return out;
}

async function openBook(id, at) {
  await flush();
  savePos();
  if (S.backPos && S.backPos.book !== id) clearBack();
  const bk = S.books[id];
  S.cur = id;
  $("#loading").textContent = "Loading…";
  $("#loading").hidden = false;
  resetTracking();
  try {
    if (S.task) { S.task.destroy(); S.task = null; S.pdf = null; }
    S.task = pdfjs.getDocument({ url: `/pdf/${id}` });
    S.pdf = await S.task.promise;
    if (!bk.outline) await ensureOutline(bk, S.pdf);
    bk.numPages = S.pdf.numPages;
    bk.pageSizes = await loadSizes(bk, S.pdf);
  } catch (e) {
    $("#loading").hidden = true;
    toast({ html: `Could not open <b>${esc(bk.file)}</b><br>${esc(e.message)}`, ms: 6000 });
    return;
  }
  $("#loading").hidden = true;
  $("#bookTitle").textContent = displayName(bk.file);
  $("#hud").hidden = S.mode !== "pdf";
  $("#pageTotal").textContent = bk.numPages;
  layout();
  const p = at ? at.page : bk.lastPage || 1;
  goToPage(p, at ? at.frac : bk.lastOff || 0);
  renderBooks(); renderToc(); renderNotes(); updateHud();
  if (S.mode === "insights") renderInsights();
  $("#viewer").focus({ preventScroll: true });
}

// ======================================================================= sidebar: books, toc, notes
function pct(bk) { return bk.calc && bk.calc.sum.tracked ? Math.round((bk.calc.sum.read / bk.calc.sum.tracked) * 100) : 0; }

function renderBooks() {
  $("#books").innerHTML = S.order.map((id) => {
    const bk = S.books[id], s = bk.calc && bk.calc.sum;
    const tip = s ? `${s.read}/${s.tracked} pages · ${s.chaptersDone}/${s.chapters} chapters` : "not indexed yet";
    return `<button class="book ${id === S.cur ? "on" : ""}" data-id="${id}" title="${esc(tip)}">
      <span class="nm">${esc(displayName(bk.file))}</span><div class="bar ${pct(bk) === 100 ? "done" : ""}"><i style="width:${pct(bk)}%"></i></div></button>`;
  }).join("");
}

function nodeStatus(bk, i) {
  const { eff, st } = bk.calc, s = st[i];
  if (eff[i]) return `<span class="st" title="Not tracked">${I("ban", "sm")}</span>`;
  if (s.done) return `<span class="st done" title="Done">${I("check")}</span>`;
  if (s.read > 0) return `<span class="st part" title="${s.read}/${s.tracked} pages">${Math.round((s.read / s.tracked) * 100)}%</span>`;
  return "";
}

function renderToc() {
  const bk = B(), box = $("#toc");
  if (!bk || !bk.model) { box.innerHTML = `<div class="empty-hint">No table of contents</div>`; return; }
  const { nodes } = bk.model, { eff } = bk.calc;
  const out = [];
  (function walk(list) {
    for (const i of list) {
      const n = nodes[i];
      if (!S.showHidden && eff[i]) continue;
      const kids = n.kids.filter((k) => S.showHidden || !eff[k]);
      const open = bk.expanded.has(n.key);
      out.push(`<div class="node ${eff[i] ? "hid" : ""}" data-i="${i}" style="padding-left:${4 + n.depth * 16}px" title="Page ${n.nav}">
        <span class="tw ${open ? "open" : ""}">${kids.length ? I("right", "sm") : ""}</span><span class="ttl">${esc(n.title)}</span>${nodeStatus(bk, i)}</div>`);
      if (kids.length && open) walk(kids);
    }
  })(nodes.filter((n) => n.parent < 0).map((n) => n.i));
  box.innerHTML = out.join("") || `<div class="empty-hint">Everything is hidden. Use the eye to view hidden items.</div>`;
  updateCur(true);
}

let lastCurNode = -1;
function updateCur(force) {
  const bk = B();
  if (!bk || !bk.model) return;
  const i = bk.model.owner[S.curPage || 1];
  if (i === lastCurNode && !force) return;
  lastCurNode = i;
  $$("#toc .node.cur").forEach((e) => e.classList.remove("cur"));
  let j = i, row = null;
  while (j >= 0 && !(row = $(`#toc .node[data-i="${j}"]`))) j = bk.model.nodes[j].parent;
  if (row) { row.classList.add("cur"); row.scrollIntoView({ block: "nearest" }); }
}

function fmtWhen(t) {
  if (!t) return "";
  const d = new Date(t * 1000), k = dayKey(d), hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (k === dayKey()) return `Today ${hm}`;
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (k === dayKey(y)) return `Yesterday ${hm}`;
  return d.toLocaleDateString([], { day: "numeric", month: "short" }) + ` ${hm}`;
}

function renderNotes() {
  const bk = B(), box = $("#notes");
  if (!bk || !bk.anns.length) { box.innerHTML = `<div class="empty-hint">Select text in the PDF to highlight it or add a note</div>`; return; }
  const { by, dir } = S.noteSort;
  const key = by === "date" ? (a) => [a.created || 0, a.id] : (a) => [a.page, a.rects[0] ? a.rects[0].y : 0, a.id];
  const list = bk.anns.slice().sort((a, b) => {
    const x = key(a), y = key(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return (x[i] - y[i]) * dir;
    return 0;
  });
  const sortBtn = (id, label) => `<button data-sort="${id}" class="${by === id ? "on" : ""}">${label}${by === id ? I("down", `sm ${dir > 0 ? "up" : ""}`) : ""}</button>`;
  box.innerHTML = `<div class="notebar"><span class="mute">${list.length} ${list.length === 1 ? "note" : "notes"}</span>
    <div class="seg sm" id="noteSort">${sortBtn("page", "Page")}${sortBtn("date", "Date")}</div></div>` +
    list.map((a) => `
    <div class="note" data-id="${a.id}" style="border-color:${COLORS[a.color] || a.color}">
      <div class="pp"><span>Page ${a.page}</span><span>${fmtWhen(a.created)}</span></div>
      ${a.text ? `<div class="q">${esc(a.text)}</div>` : ""}${a.note ? `<div class="n">${esc(a.note)}</div>` : ""}
      <button class="nd" data-del="${a.id}" title="Remove highlight" aria-label="Remove highlight">${I("x", "sm")}</button></div>`).join("");
}

function setSideTab(t) {
  S.stab = t;
  $$(".stab").forEach((b) => b.classList.toggle("on", b.dataset.stab === t));
  $("#toc").hidden = t !== "toc";
  $("#notes").hidden = t !== "notes";
}

// ======================================================================= PDF layout & rendering
let els = new Map(), list = [], phFor = new Map(), renderQ = [], active = 0;

function refWidth(bk) {
  const cnt = new Map();
  for (const [w] of bk.pageSizes) cnt.set(w, (cnt.get(w) || 0) + 1);
  return [...cnt.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

function computeScale() {
  const bk = B(), avail = Math.min($("#viewer").clientWidth - 48, 1100);
  S.scale = S.zoom === "fit" ? clamp(avail / refWidth(bk), 0.3, 3) : S.zoom;
  $("#zoomLabel").textContent = S.zoom === "fit" ? "Fit" : Math.round(S.scale * 100) + "%";
}

function layout() {
  const bk = B();
  if (!bk || !bk.calc) return;
  if ($("#viewer").hidden) { S.needLayout = true; return; }
  S.gen++;
  renderQ = [];
  computeScale();
  const host = $("#pages"), N = bk.numPages, { tracked, eff } = bk.calc, nodes = bk.model.nodes;
  host.replaceChildren();
  els = new Map(); phFor = new Map(); list = [];
  const rootOf = (p) => { let r = bk.model.owner[p]; while (nodes[r].parent >= 0 && eff[nodes[r].parent]) r = nodes[r].parent; return r; };
  const frag = document.createDocumentFragment();
  for (let p = 1; p <= N;) {
    if (tracked[p] || S.showHidden) {
      const el = document.createElement("div");
      el.className = "page" + (tracked[p] ? "" : " untracked");
      el.dataset.p = p;
      el.style.width = bk.pageSizes[p - 1][0] * S.scale + "px";
      el.style.height = bk.pageSizes[p - 1][1] * S.scale + "px";
      els.set(p, el);
      frag.append(el);
      p++;
    } else {
      const r = rootOf(p);
      let q = p;
      while (q + 1 <= N && !tracked[q + 1] && rootOf(q + 1) === r) q++;
      const el = document.createElement("div");
      el.className = "skip";
      el.dataset.from = p; el.dataset.to = q;
      el.innerHTML = `<b>${esc(nodes[r].title)}</b><br><span>Pages ${p}${q > p ? "–" + q : ""}, not tracked. Click to show hidden items</span>`;
      for (let k = p; k <= q; k++) phFor.set(k, el);
      frag.append(el);
      p = q + 1;
    }
  }
  host.append(frag);
  measure();
  onScroll();
}

function measure() {
  list = [];
  for (const el of $("#pages").children) {
    const ph = el.classList.contains("skip");
    list.push({ el, ph, p: ph ? +el.dataset.from : +el.dataset.p, q: ph ? +el.dataset.to : +el.dataset.p, top: el.offsetTop, h: el.offsetHeight });
  }
}

function entryFor(p) { return list.find((e) => p >= e.p && p <= e.q); }

function goToPage(p, frac = 0, place = 0) {
  if ($("#viewer").hidden) { S.pdfAnchor = { page: p, frac }; return; }
  const e = entryFor(clamp(p, 1, B().numPages)) || list[0];
  if (!e) return;
  const v = $("#viewer");
  v.scrollTop = Math.max(0, e.top + frac * e.h - place * v.clientHeight - 10);
  onScroll();
}

function topAnchor() {
  const st = $("#viewer").scrollTop;
  const e = list.find((x) => x.top + x.h > st + 4) || list[list.length - 1];
  return e ? { page: e.p, frac: e.ph ? 0 : clamp((st - e.top) / e.h, 0, 1) } : { page: 1, frac: 0 };
}

function relayout() {
  if (!B() || !B().calc) return;
  if ($("#viewer").hidden) { S.needLayout = true; return; }
  const a = topAnchor();
  layout();
  goToPage(a.page, a.frac);
}

function firstVisibleIdx(st) {
  let lo = 0, hi = list.length - 1, r = list.length;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (list[m].top + list[m].h > st) { r = m; hi = m - 1; } else lo = m + 1; }
  return r;
}

let scrollQueued = false, posTimer = null;
function onScroll() {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => { scrollQueued = false; afterScroll(); });
}

function afterScroll() {
  const bk = B(), v = $("#viewer");
  if (!bk || !list.length || v.hidden) return;
  const st = v.scrollTop, H = v.clientHeight;
  for (let i = firstVisibleIdx(st - H); i < list.length && list[i].top < st + 2 * H; i++) {
    const e = list[i];
    if (!e.ph && !e.el._st) { e.el._st = 1; renderQ.push(e.p); }
  }
  for (const [p, el] of els) {
    if (el._st && (el.offsetTop + el.offsetHeight < st - 3 * H || el.offsetTop > st + 4 * H)) unrender(el);
  }
  renderQ.sort((a, b) => Math.abs(b - S.curPage) - Math.abs(a - S.curPage));
  pump();
  const i0 = firstVisibleIdx(st + H * 0.3);
  const e = list[Math.min(i0, list.length - 1)];
  const cp = e ? clamp(e.p, 1, bk.numPages) : 1;
  if (cp !== S.curPage) { S.curPage = cp; updateCur(); $("#pageInput").value = cp; }
  clearTimeout(posTimer);
  posTimer = setTimeout(savePos, 1500);
  S.lastActive = Date.now();
}

function unrender(el) {
  el._gen = (el._gen || 0) + 1;
  try { el._task && el._task.cancel(); } catch {}
  try { el._tl && el._tl.cancel(); } catch {}
  el._task = el._tl = null;
  el.replaceChildren();
  el._st = 0;
}

function pump() {
  while (active < 2 && renderQ.length) {
    const p = renderQ.pop(), el = els.get(p);
    if (!el || el._st !== 1) continue;
    active++;
    renderPage(p, el).catch(() => {}).finally(() => { active--; pump(); });
  }
}

async function renderPage(p, el) {
  const gen = (el._gen = (el._gen || 0) + 1), live = () => el._gen === gen && el.isConnected;
  const page = await S.pdf.getPage(p);
  if (!live()) return;
  const s = S.scale, dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vp = page.getViewport({ scale: s }), rvp = page.getViewport({ scale: s * dpr });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(rvp.width); canvas.height = Math.floor(rvp.height);
  const hl = document.createElement("div"); hl.className = "hl";
  const tx = document.createElement("div"); tx.className = "textLayer";
  tx.style.setProperty("--total-scale-factor", s);
  el.append(canvas, hl, tx);
  drawHl(p);
  el._task = page.render({ canvasContext: canvas.getContext("2d"), canvas, viewport: rvp });
  try { await el._task.promise; } catch { return; }
  if (!live()) return;
  el._tl = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: tx, viewport: vp });
  try { await el._tl.render(); } catch { return; }
  if (live()) el._st = 2;
}

function setZoom(z) {
  if (!B() || $("#viewer").hidden) return;
  const a = topAnchor();
  S.zoom = z;
  S.settings.zoom = z;
  api("/api/settings", { zoom: z });
  layout();
  goToPage(a.page, a.frac);
}
function stepZoom(dir) {
  const cur = S.scale;
  const next = dir > 0 ? ZOOMS.find((z) => z > cur + 0.01) : [...ZOOMS].reverse().find((z) => z < cur - 0.01);
  if (next) setZoom(next);
}

function savePos() {
  const bk = B();
  if (!bk || !list.length || !S.course || $("#viewer").hidden) return;
  const a = topAnchor();
  bk.lastPage = a.page; bk.lastOff = a.frac;
  api("/api/pos", { book: bk.id, page: a.page, off: a.frac, course: S.course.id }, true).catch(() => {});
}

// ======================================================================= tracking
const T = { buf: {}, book: null, day: null, dwell: new Map(), snoozed: new Set(), asked: null };
S.lastActive = Date.now();
function resetTracking() { T.dwell.clear(); T.snoozed.clear(); T.asked = null; S.curPage = 0; lastCurNode = -1; }

async function flush() {
  if (!T.book || !Object.keys(T.buf).length) return;
  const body = { book: T.book, day: T.day, pages: T.buf };
  T.buf = {};
  try { await api("/api/tick", body, true); } catch (e) { console.warn(e); }
}

function visiblePages() {
  const v = $("#viewer"), st = v.scrollTop, H = v.clientHeight, out = [];
  for (let i = firstVisibleIdx(st); i < list.length && list[i].top < st + H; i++) {
    const e = list[i];
    if (e.ph) continue;
    const ov = Math.min(e.top + e.h, st + H) - Math.max(e.top, st);
    out.push({ p: e.p, ov, seen: ov >= Math.min(0.3 * e.h, 0.3 * H), end: st + H >= e.top + 0.95 * e.h && st < e.top + e.h });
  }
  return out;
}

function tick() {
  const bk = B();
  if (S.mode !== "pdf" || !bk || !bk.calc || !S.pdf || $("#viewer").hidden) return;
  if (document.hidden || !document.hasFocus() || Date.now() - S.lastActive > S.settings.idle * 1000) return;
  const vis = visiblePages();
  if (!vis.length) return;
  const day = dayKey();
  if (T.book && (T.book !== bk.id || T.day !== day)) flush();
  T.book = bk.id; T.day = day;
  const prim = vis.reduce((a, b) => (b.ov > a.ov ? b : a));
  const rec = bk.pages[prim.p] || (bk.pages[prim.p] = [0, 0]);
  rec[0] += 1;
  T.buf[prim.p] = (T.buf[prim.p] || 0) + 1;
  bk.daily[day] = (bk.daily[day] || 0) + 1;
  const seenNow = new Set();
  for (const v of vis) {
    if (!v.seen) continue;
    seenNow.add(v.p);
    T.dwell.set(v.p, (T.dwell.get(v.p) || 0) + 1);
    const done = bk.pages[v.p] && bk.pages[v.p][1];
    if (v.end && bk.calc.tracked[v.p] && !done && !T.snoozed.has(v.p) && T.asked !== v.p && T.dwell.get(v.p) >= S.settings.dwell) askDone(v.p);
  }
  for (const p of [...T.snoozed]) if (!seenNow.has(p)) T.snoozed.delete(p);
  if (S.tickN++ % 5 === 0) updateHud();
}
S.tickN = 0;

let doneToast = null;
function askDone(p) {
  if (doneToast) { const prev = doneToast; doneToast = null; prev.expire(); }
  T.asked = p;
  const resolved = () => { if (T.asked === p) T.asked = null; };
  const entry = { expire: () => { entry.t.close(); markRead([p]); resolved(); } };
  entry.t = toast({
    html: `Done reading page <b>${p}</b>?`, ms: S.settings.confirm * 1000,
    onExpire: () => { doneToast = null; markRead([p]); resolved(); },
    actions: [
      { label: "Yes", primary: true, fn: () => { doneToast = null; markRead([p]); resolved(); } },
      { label: "Not yet", fn: () => { doneToast = null; T.snoozed.add(p); resolved(); } },
    ],
  });
  doneToast = entry;
}

async function markRead(pages, read = true, quiet = false) {
  const bk = B();
  if (!bk) return;
  const before = new Set(bk.calc.st.map((s, i) => (s.done ? i : -1)).filter((i) => i >= 0));
  const at = now();
  pages = pages.filter((p) => !!(bk.pages[p] && bk.pages[p][1]) !== read);
  if (!pages.length) return;
  for (const p of pages) { const r = bk.pages[p] || (bk.pages[p] = [0, 0]); r[1] = read ? at : 0; }
  api("/api/read", { book: bk.id, pages, read, at }).catch((e) => toast({ html: esc(e.message), ms: 4000 }));
  recalc(bk);
  if (read && !quiet) {
    bk.calc.st.forEach((s, i) => {
      if (s.done && !before.has(i) && bk.model.nodes[i].isChapter)
        toast({ html: `Chapter complete<br><b>${esc(bk.model.nodes[i].title)}</b>`, ok: true, ms: 5000 });
    });
  }
  renderToc(); renderBooks(); updateHud();
}

function updateHud() {
  const bk = B();
  if (!bk || !bk.calc) return;
  const s = bk.calc.sum, today = bk.daily[dayKey()] || 0;
  $("#hudStats").innerHTML = `Read <b>${s.read}</b>/${s.tracked} · <b>${s.left}</b> left · today <b>${fmtDur(today)}</b>`;
  if (document.activeElement !== $("#pageInput")) $("#pageInput").value = S.curPage || 1;
}

// ======================================================================= annotations
function drawHl(p) {
  const el = els.get(p), bk = B();
  if (!el || !bk) return;
  const hl = $(".hl", el);
  if (!hl) return;
  hl.replaceChildren();
  for (const a of bk.anns.filter((x) => x.page === p)) {
    const col = COLORS[a.color] || a.color;
    for (const r of a.rects) {
      const i = document.createElement("i");
      if (a.id === S.flashAnn) i.className = "flash";
      i.style.cssText = `left:${r.x * 100}%;top:${(r.y - r.h * 0.08) * 100}%;width:${r.w * 100}%;height:${r.h * 1.28 * 100}%;background:${col}`;
      hl.append(i);
    }
    if (a.note && a.rects.length) {
      const b = document.createElement("b");
      const r = a.rects[0];
      b.style.cssText = `left:calc(${(r.x + r.w) * 100}% + 2px);top:${r.y * 100}%`;
      b.innerHTML = I("pencil");
      hl.append(b);
    }
  }
}

function selectionRects() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !$("#viewer").contains(sel.anchorNode)) return null;
  const rects = [...sel.getRangeAt(0).getClientRects()];
  const byPage = new Map();
  for (const [p, el] of els) {
    if (el._st !== 2) continue;
    const pr = el.getBoundingClientRect();
    const mine = rects.filter((r) => r.width > 1 && r.height > 3 && r.left >= pr.left - 1 && r.right <= pr.right + 1 && r.top >= pr.top - 1 && r.bottom <= pr.bottom + 1);
    const keep = mine.filter((r, i) => !mine.some((o, j) => j !== i && o.left <= r.left + 0.5 && o.right >= r.right - 0.5 && o.top <= r.top + 0.5 && o.bottom >= r.bottom - 0.5 && (o.width > r.width || o.height > r.height || j < i)));
    if (keep.length) byPage.set(p, keep.map((r) => ({ x: (r.left - pr.left) / pr.width, y: (r.top - pr.top) / pr.height, w: r.width / pr.width, h: r.height / pr.height })));
  }
  return byPage.size ? { byPage, text: sel.toString().replace(/\s+/g, " ").trim() } : null;
}

async function createAnn(color, withNote) {
  const sel = selectionRects(), bk = B();
  if (!sel) return;
  let first = null, firstPage = true;
  const group = [];
  for (const [page, rects] of sel.byPage) {
    const a = { page, color, rects, text: firstPage ? sel.text : "", note: "", created: now() };
    a.id = (await api("/api/ann", { book: bk.id, ...a })).id;
    bk.anns.push(a);
    group.push(a);
    drawHl(page);
    if (!first) first = a;
    firstPage = false;
  }
  S.annStack.push({ book: bk.id, list: group });
  getSelection().removeAllRanges();
  hideSelBar();
  renderNotes();
  if (withNote && first) openNotePop(first, first.rects[0], first.page);
  else toast({ html: "Highlight added", ms: 4000, actions: [{ label: "Undo", fn: undoAnn }] });
}

// ---- remove / undo highlights
async function removeAnns(list, bookId = S.cur) {
  const bk = S.books[bookId];
  for (const a of list) {
    await api("/api/ann/delete", { id: a.id });
    bk.anns = bk.anns.filter((x) => x.id !== a.id);
  }
  if (bookId === S.cur) { new Set(list.map((a) => a.page)).forEach(drawHl); renderNotes(); }
  toast({ html: list.length > 1 ? "Highlights removed" : "Highlight removed", ms: 6000, actions: [{ label: "Undo", fn: () => restoreAnns(list, bookId) }] });
}

async function restoreAnns(list, bookId) {
  const bk = S.books[bookId];
  for (const a of list) {
    a.id = (await api("/api/ann", { book: bookId, page: a.page, color: a.color, rects: a.rects, text: a.text, note: a.note, created: a.created })).id;
    bk.anns.push(a);
  }
  if (bookId === S.cur) { new Set(list.map((a) => a.page)).forEach(drawHl); renderNotes(); }
}

function undoAnn() {
  while (S.annStack.length) {
    const g = S.annStack.pop(), bk = S.books[g.book];
    const live = g.list.filter((a) => bk.anns.some((x) => x.id === a.id));
    if (live.length) { removeAnns(live, g.book); return; }
  }
}

function annAt(e) {
  const pe = e.target.closest && e.target.closest(".page");
  if (!pe || !B()) return null;
  const p = +pe.dataset.p, pr = pe.getBoundingClientRect(), x = (e.clientX - pr.left) / pr.width, y = (e.clientY - pr.top) / pr.height;
  return B().anns.find((an) => an.page === p && an.rects.some((r) => x >= r.x && x <= r.x + r.w && y >= r.y - r.h * 0.08 && y <= r.y + r.h * 1.2)) || null;
}

function hideSelBar() { $("#selbar").hidden = true; }
function showSelBar(x, y) {
  const bar = $("#selbar");
  bar.innerHTML = Object.entries(COLORS).map(([k, c]) => `<span class="dot" data-c="${k}" style="background:${c}" title="Highlight"></span>`).join("") +
    `<button class="btn" data-note="1">Add note</button>`;
  bar.hidden = false;
  bar.style.left = clamp(x, 8, innerWidth - bar.offsetWidth - 8) + "px";
  bar.style.top = clamp(y + 14, 8, innerHeight - bar.offsetHeight - 8) + "px";
}

let noteAnn = null;
function openNotePop(a, rect, page) {
  closeNotePop();
  noteAnn = { a, color: a.color };
  const pop = $("#notepop"), el = els.get(page), pr = el ? el.getBoundingClientRect() : { left: 200, top: 200, width: 300, height: 300 };
  pop.innerHTML = `${a.text ? `<div class="q">${esc(a.text)}</div>` : ""}<textarea placeholder="Add a note…">${esc(a.note || "")}</textarea>
    <div class="row">${Object.entries(COLORS).map(([k, c]) => `<span class="dot" data-c="${k}" style="background:${c}"></span>`).join("")}
    <span class="grow"></span><button class="btn" data-del="1">Delete</button><button class="primary" data-save="1">Save</button></div>`;
  pop.hidden = false;
  pop.style.left = clamp(pr.left + (rect.x + rect.w) * pr.width + 10, 8, innerWidth - 290) + "px";
  pop.style.top = clamp(pr.top + rect.y * pr.height, 8, innerHeight - pop.offsetHeight - 8) + "px";
  $("textarea", pop).focus();
}
async function closeNotePop(save = true) {
  const pop = $("#notepop");
  if (pop.hidden || !noteAnn) { pop.hidden = true; return; }
  const { a, color } = noteAnn, note = $("textarea", pop).value.trim();
  noteAnn = null;
  pop.hidden = true;
  if (save && (note !== (a.note || "") || color !== a.color)) {
    a.note = note; a.color = color;
    await api("/api/ann", { id: a.id, color, note });
    drawHl(a.page); renderNotes();
  }
}

// ======================================================================= insights
const weekAgo = () => { const d = new Date(); d.setDate(d.getDate() - 6); return dayKey(d); };

function bookStats(bk) {
  const s = bk.calc ? bk.calc.sum : null, today = dayKey(), wk = weekAgo();
  let time = 0, todayT = 0, weekT = 0, last = 0, paceSecs = 0, paceN = 0;
  for (const [d, v] of Object.entries(bk.daily)) { time += v; if (d === today) todayT = v; if (d >= wk) weekT += v; }
  for (const [p, r] of Object.entries(bk.pages)) {
    if (r[1] > last) last = r[1];
    if (bk.calc && r[1] && r[0] > 0 && bk.calc.tracked[p]) { paceSecs += r[0]; paceN++; }
  }
  return { time, today: todayT, week: weekT, last, paceSecs, paceN, read: s ? s.read : 0, tracked: s ? s.tracked : 0, left: s ? s.left : 0, ch: s ? s.chapters : 0, chDone: s ? s.chaptersDone : 0 };
}

function aggregate(books) {
  const a = { time: 0, today: 0, week: 0, last: 0, paceSecs: 0, paceN: 0, read: 0, tracked: 0, left: 0, ch: 0, chDone: 0 };
  for (const b of books) { const s = bookStats(b); for (const k in a) a[k] = k === "last" ? Math.max(a[k], s[k]) : a[k] + s[k]; }
  a.pace = a.paceN >= 3 ? a.paceSecs / a.paceN : null;
  a.eta = a.pace != null ? a.pace * a.left : null;
  return a;
}

const card = (l, v, sub = "") => `<div class="card"><div class="l">${l}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
const bar = (p) => `<div class="bar ${p === 100 ? "done" : ""}"><i style="width:${p}%"></i></div>`;
const fmtLast = (t) => {
  if (!t) return "—";
  const k = dayKey(new Date(t * 1000));
  if (k === dayKey()) return "Today";
  const y = new Date(); y.setDate(y.getDate() - 1);
  return k === dayKey(y) ? "Yesterday" : k;
};

function niceMax(v) {
  const p = Math.pow(10, Math.floor(Math.log10(v))), n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

function chartSvg(books) {
  const days = [];
  for (let i = 29; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); days.push(dayKey(d)); }
  const val = Object.fromEntries(days.map((d) => [d, 0]));
  for (const b of books) {
    if (S.metric === "time") for (const d of days) val[d] += (b.daily[d] || 0) / 60;
    else for (const r of Object.values(b.pages)) if (r[1]) { const d = dayKey(new Date(r[1] * 1000)); if (d in val) val[d]++; }
  }
  const top = niceMax(Math.max(S.metric === "time" ? 10 : 4, ...Object.values(val)));
  const W = 1000, H = 280, L = 40, B = 28, T = 8, pw = W - L, ph = H - B - T, slot = pw / 30, bw = 20;
  const unit = S.metric === "time" ? "m" : "";
  let g = "";
  for (let k = 0; k <= 4; k++) {
    const y = T + ph - (ph * k) / 4;
    g += `<line x1="${L}" x2="${W}" y1="${y}" y2="${y}" stroke="rgba(237,237,237,.08)"/><text x="${L - 8}" y="${y + 4}" fill="#85858b" font-size="11" text-anchor="end">${Math.round((top * k) / 4)}${k ? unit : ""}</text>`;
  }
  days.forEach((d, i) => {
    const v = val[d], h = (v / top) * ph, x = L + i * slot + (slot - bw) / 2;
    const label = S.metric === "time" ? fmtDur(v * 60) : `${v} pages`;
    const fill = d === dayKey() ? "#e5a94d" : "rgba(237,237,237,.3)";
    g += `<g><title>${d}: ${label}</title><rect x="${L + i * slot}" y="${T}" width="${slot}" height="${ph}" fill="transparent"/>`;
    if (v > 0) g += `<rect x="${x}" y="${T + ph - Math.max(h, 3)}" width="${bw}" height="${Math.max(h, 3)}" rx="4" fill="${fill}"/>`;
    if (i % 5 === 4 || i === 0) g += `<text x="${x + bw / 2}" y="${H - 8}" fill="#85858b" font-size="11" text-anchor="middle">${d.slice(5)}</text>`;
    g += `</g>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}">${g}</svg>`;
}

function renderInsights() {
  const root = $("#insights");
  if (!S.course) { root.innerHTML = ""; return; }
  const bk = B(), course = S.scope === "course" || !bk;
  const books = course ? S.order.map((id) => S.books[id]) : [bk];
  const a = aggregate(books);
  const title = course ? S.course.name : displayName(bk.file);
  const days = Math.max(1, Object.keys(Object.assign({}, ...books.map((b) => b.daily))).length);
  const done = a.tracked ? Math.round((a.read / a.tracked) * 100) : 0;
  let h = `<div class="ins"><div class="head">
    <div><h2>${esc(title)}</h2><div class="sub">${course ? `${books.length} books` : "This book"}, tracked pages only. Last read: ${fmtLast(a.last).toLowerCase()}</div></div>
    <div class="seg" id="scopeSeg"><button data-scope="book" class="${!course ? "on" : ""}">This book</button><button data-scope="course" class="${course ? "on" : ""}">Whole course</button></div></div>`;
  h += `<div class="stats">
    ${card("Time spent", fmtDur(a.time), `${fmtDur(a.today)} today`)}
    ${card("Last 7 days", fmtDur(a.week), `${fmtDur(a.week / 7)} a day`)}
    ${card("Pace", a.pace != null ? (a.pace / 60).toFixed(1) : "—", "min per page")}
    ${card("Time left", a.eta != null ? fmtDur(a.eta) : "—", "at your pace")}
    ${card("Pages read", a.read, `of ${a.tracked}`)}
    ${card("Pages left", a.left, `${done}% done`)}
    ${card("Chapters done", a.chDone, `of ${a.ch}`)}
    ${card("Days read", days, "with any time logged")}</div>`;
  h += `<h3>Last 30 days</h3><div class="chart"><div class="top"><span class="cap">${S.metric === "time" ? "Minutes read per day" : "Pages finished per day"}</span>
    <div class="seg" id="metricSeg"><button data-metric="time" class="${S.metric === "time" ? "on" : ""}">Time</button><button data-metric="pages" class="${S.metric === "pages" ? "on" : ""}">Pages</button></div></div>${chartSvg(books)}</div>`;
  if (course) {
    h += `<h3>Books</h3><table class="t"><thead><tr><th>Book</th><th class="pg">Progress</th><th class="num">Read</th><th class="num">Left</th><th class="num">Chapters</th><th class="num">Time</th><th class="num">Time left</th></tr></thead><tbody>`;
    for (const b of books) {
      const s = bookStats(b), ag = aggregate([b]), p = s.tracked ? Math.round((s.read / s.tracked) * 100) : 0;
      h += `<tr data-book="${b.id}"><td>${esc(displayName(b.file))}</td><td class="pg">${b.calc ? bar(p) : `<span class="chip">Indexing</span>`}</td>
        <td class="num">${b.calc ? `${s.read}/${s.tracked}` : "—"}</td><td class="num">${b.calc ? s.left : "—"}</td><td class="num">${b.calc ? `${s.chDone}/${s.ch}` : "—"}</td>
        <td class="num">${fmtDur(s.time)}</td><td class="num">${b.calc && s.tracked && !s.left ? "Done" : ag.eta != null ? fmtDur(ag.eta) : "—"}</td></tr>`;
    }
    h += `</tbody></table>`;
  } else if (bk.calc) {
    const { nodes } = bk.model, { st, eff } = bk.calc;
    h += `<h3>Chapters</h3><table class="t"><thead><tr><th>Chapter</th><th class="pg">Progress</th><th class="num">Pages</th><th class="num">Time</th><th>Status</th></tr></thead><tbody>`;
    let rows = 0;
    nodes.forEach((n, i) => {
      if (!n.isChapter || (eff[i] && !S.showHidden)) return;
      rows++;
      const s = st[i], p = s.tracked ? Math.round((s.read / s.tracked) * 100) : 0;
      const chip = eff[i] ? `<span class="chip">Skipped</span>` : s.done ? `<span class="chip done">Done</span>` : s.read ? `<span class="chip prog">${p}%</span>` : `<span class="chip">Not started</span>`;
      h += `<tr data-goto="${n.nav}" class="${eff[i] ? "skipped" : ""}"><td>${esc(n.title)}</td><td class="pg">${bar(p)}</td>
        <td class="num">${eff[i] ? "—" : `${s.read}/${s.tracked}`}</td><td class="num">${fmtDur(s.secs)}</td><td>${chip}</td></tr>`;
    });
    if (!rows) h += `<tr><td colspan="5" class="empty-hint">Nothing tracked in this book</td></tr>`;
    h += `</tbody></table>`;
  }
  root.innerHTML = h + `</div>`;
}

// ======================================================================= tracking decisions (enable/disable), plan import
async function saveDisabled(bk) {
  await api("/api/disabled", { book: bk.id, keys: [...bk.disabled] });
  recalc(bk);
}

async function toggleTracking(i, enable) {
  const bk = B();
  setEnabled(bk.model, bk.disabled, i, enable);
  await saveDisabled(bk);
  renderToc(); renderBooks(); relayout(); updateHud();
  if (S.mode === "insights") renderInsights();
}

function showCtx(e, i) {
  const bk = B(), n = bk.model.nodes[i], eff = bk.calc.eff[i], st = bk.calc.st[i];
  const items = [];
  if (eff) items.push(["Enable tracking", () => toggleTracking(i, true)]);
  else items.push(["Disable tracking", () => toggleTracking(i, false)]);
  if (!eff && st.tracked) {
    items.push(null);
    if (st.read < st.tracked) items.push(["Mark as read", () => markRead(n.pages.filter((p) => bk.calc.tracked[p]), true, true)]);
    if (st.read > 0) items.push(["Mark as unread", () => markRead(n.pages.filter((p) => bk.calc.tracked[p]), false)]);
  }
  showMenu(e, items);
}

function showMenu(e, items) {
  const m = $("#ctx");
  m.innerHTML = items.map((it, k) => (it ? `<button data-k="${k}">${esc(it[0])}</button>` : `<div class="sep"></div>`)).join("");
  m.hidden = false;
  m.style.left = Math.min(e.clientX, innerWidth - m.offsetWidth - 8) + "px";
  m.style.top = Math.min(e.clientY, innerHeight - m.offsetHeight - 8) + "px";
  m.onclick = (ev) => { const b = ev.target.closest("button"); if (b) { m.hidden = true; items[+b.dataset.k][1](); } };
}

function confirmReset(ids, label) {
  modal({
    title: "Reset progress?",
    html: `<p>This clears <b>pages read</b>, <b>chapters done</b> and <b>time spent</b> for <b>${esc(label)}</b>.<br>
      Your notes/highlights and the tracking choices (hidden chapters) are kept. This can't be undone.</p>`,
    buttons: [{ label: "Cancel" }, {
      label: "Reset progress", primary: true, fn: async () => {
        await flush();
        if (ids.length === 1) await api("/api/reset", { book: ids[0] });
        else await api("/api/reset", { course: S.course.id });
        for (const id of ids) { const bk = S.books[id]; bk.pages = {}; bk.daily = {}; bk.lastPage = 1; bk.lastOff = 0; recalc(bk); }
        if (ids.includes(S.cur)) { T.buf = {}; T.dwell.clear(); T.snoozed.clear(); clearBack(); goToPage(1); }
        renderBooks(); renderToc(); updateHud();
        if (S.mode === "insights") renderInsights();
        toast({ html: "Progress reset", ok: true, ms: 3000 });
      },
    }],
  });
}

// ---- jumping with a way back
function curAnchor() { return S.mode === "pdf" ? topAnchor() : S.pdfAnchor || { page: 1, frac: 0 }; }
function clearBack() { S.backPos = null; $("#backBtn").hidden = true; }
function jumpTo(page, frac = 0, place = 0, flashId = null) {
  if (!S.backPos) {
    S.backPos = { book: S.cur, ...curAnchor() };
    $("#backLabel").textContent = `Back to page ${S.backPos.page}`;
  }
  $("#backBtn").hidden = false;
  setMode("pdf");
  goToPage(page, frac, place);
  if (flashId) {
    S.flashAnn = flashId;
    const a = B().anns.find((x) => x.id === flashId);
    drawHl(page);
    setTimeout(() => { if (S.flashAnn === flashId) { S.flashAnn = null; drawHl(page); } }, 2600);
    return a;
  }
}
function goBack() {
  const b = S.backPos;
  clearBack();
  if (b && b.book === S.cur) goToPage(b.page, b.frac);
}

// Native picker; if this Python has no tkinter, ask for the path as text instead
async function pickPath(kind, question, initial) {
  try {
    return (await api("/api/pick", { kind, initial })).path;
  } catch (e) {
    if (e.message !== "NO_DIALOG") throw e;
    const p = prompt(question);
    return p ? p.trim().replace(/^["']|["']$/g, "") : "";
  }
}

async function importPlan() {
  if (!S.course) { toast({ html: "Open a course first", ms: 3000 }); return; }
  const path = await pickPath("file", "Full path of the reading plan (.json or .txt)", S.course.path);
  if (!path) return;
  const { text } = await api("/api/read-text", { path });
  await previewPlan(text);
}

async function previewPlan(text) {
  let entries;
  try { entries = text.trim().startsWith("{") ? parseJsonPlan(JSON.parse(text)) : parsePlan(text); }
  catch (e) { toast({ html: esc(e.message), ms: 5000 }); return; }
  if (!entries.length) { toast({ html: "No reading plan found in that file", ms: 4000 }); return; }
  $("#loading").textContent = "Reading tables of contents…";
  $("#loading").hidden = false;
  await S.indexing;
  $("#loading").hidden = true;
  const jobs = planJobs(entries);
  modal({
    title: "Apply reading plan?",
    html: `<p>This replaces which parts are tracked for the books below. Reading progress is kept.</p><ul class="plan">${planList(jobs)}</ul>`,
    buttons: [{ label: "Cancel" }, {
      label: "Apply", primary: true, fn: async () => {
        await commitJobs(jobs);
        toast({ html: "Reading plan applied", ok: true, ms: 3000 });
      },
    }],
  });
}

function planJobs(entries) {
  return entries.map((e) => {
    const bk = S.order.map((id) => S.books[id]).find((b) => e.match(b.file));
    if (!bk || !bk.model) return { e, bk: null };
    const r = applyPlan(bk.model, e);
    return { e, bk, r, tracked: compute(bk.model, r.disabled, bk.pages).sum };
  });
}

function planList(jobs) {
  return jobs.map((j) => j.bk
    ? `<li><b>${esc(displayName(j.bk.file))}</b> — ${j.e.mode === "none" ? "reference only, not tracked" : j.e.mode === "all" ? "everything" : `${j.tracked.tracked} of ${j.bk.numPages} pages`}${j.r.unmatched.length ? `<div class="un">Not found in the table of contents: ${j.r.unmatched.map(esc).join(", ")}</div>` : ""}</li>`
    : `<li class="un">${esc(j.e.name)} — no matching book in this course</li>`).join("");
}

async function commitJobs(jobs) {
  for (const j of jobs) if (j.bk) { j.bk.disabled = j.r.disabled; await saveDisabled(j.bk); }
  renderBooks(); renderToc(); relayout(); updateHud();
  if (S.mode === "insights") renderInsights();
}

// reading-plan.json in the course folder is applied whenever its content changes
async function autoApplyPlan(d) {
  if (d.planError) { toast({ html: esc(d.planError), ms: 7000 }); return; }
  if (!d.plan || d.planHash === d.course.plan_hash) return;
  await S.indexing;
  let jobs;
  try { jobs = planJobs(parseJsonPlan(d.plan)); } catch (e) { toast({ html: esc(e.message), ms: 7000 }); return; }
  await commitJobs(jobs);
  await api("/api/plan-applied", { course: d.course.id, hash: d.planHash });
  S.course.plan_hash = d.planHash;
  if (jobs.some((j) => !j.bk || j.r.unmatched.length))
    modal({ title: "Reading plan loaded with warnings", html: `<ul class="plan">${planList(jobs)}</ul>`, buttons: [{ label: "Close", primary: true }] });
  else toast({ html: "Reading plan applied from reading-plan.json", ok: true, ms: 4000 });
}

function settingsDialog() {
  const s = S.settings;
  modal({
    title: "Settings",
    html: `<label>Stop counting time after inactivity (seconds)<input type="number" id="s_idle" min="20" value="${s.idle}"></label>
      <label>Minimum seconds on a page before "Done reading?" appears<input type="number" id="s_dwell" min="0" value="${s.dwell}"></label>
      <label>Seconds before the prompt auto-confirms<input type="number" id="s_conf" min="2" value="${s.confirm}"></label>`,
    buttons: [{ label: "Cancel" }, {
      label: "Save", primary: true, fn: (box) => {
        s.idle = clamp(+$("#s_idle", box).value || 180, 20, 3600);
        s.dwell = clamp(+$("#s_dwell", box).value || 0, 0, 600);
        s.confirm = clamp(+$("#s_conf", box).value || 7, 2, 60);
        api("/api/settings", { idle: s.idle, dwell: s.dwell, confirm: s.confirm });
      },
    }],
  });
}

// ======================================================================= mode, chrome, events
function setMode(m) {
  if (m === S.mode) return;
  const v = $("#viewer");
  if (S.mode === "pdf") { savePos(); S.pdfScroll = v.scrollTop; S.pdfAnchor = list.length ? topAnchor() : S.pdfAnchor; }
  S.mode = m;
  $$(".tab").forEach((t) => t.classList.toggle("on", t.dataset.mode === m));
  v.hidden = m !== "pdf";
  $("#insights").hidden = m !== "insights";
  $("#hud").hidden = m !== "pdf" || !B();
  if (m === "insights") renderInsights();
  else {
    if (S.needLayout) { S.needLayout = false; layout(); const a = S.pdfAnchor || { page: 1, frac: 0 }; goToPage(a.page, a.frac); }
    else { v.scrollTop = S.pdfScroll || 0; afterScroll(); }
    v.focus({ preventScroll: true });
  }
}

function toggleSide(force) {
  const side = $("#side");
  const collapsed = force === undefined ? !side.classList.contains("collapsed") : force;
  side.classList.toggle("collapsed", collapsed);
  setTimeout(() => (S.mode === "pdf" && S.zoom === "fit" ? relayout() : 0), 220);
}

function refreshRecent() {
  api("/api/state").then((d) => { S.recent = d.courses; fillRecent(); }).catch(() => {});
}
function fillRecent() {
  const html = S.recent.map((c) => `<button data-recent="${esc(c.path)}" title="${esc(c.path)}">${esc(c.name)}</button>`).join("");
  $("#recentList").innerHTML = html || `<div class="hint">None yet</div>`;
  $("#emptyRecent").innerHTML = S.recent.length ? `<div class="hint">Recent</div>${html}` : "";
}

async function pickCourse() {
  try {
    const path = await pickPath("folder", "Full path of your course folder (a folder with PDFs)");
    if (path) await openCourse(path);
  } catch (e) { toast({ html: esc(e.message), ms: 5000 }); }
}

async function act(name, arg) {
  $("#menuOpen").classList.remove("open");
  try {
    if (name === "open-course") await pickCourse();
    else if (name === "import-plan") await importPlan();
    else if (name === "settings") settingsDialog();
    else if (name === "recent") await openCourse(arg);
  } catch (e) { toast({ html: esc(e.message), ms: 5000 }); }
}

function wire() {
  // headless top bar
  const bar = $("#topbar");
  let hideT = null;
  const keepOpen = () => $("#menuOpen").classList.contains("open") || !$("#modal").hidden;
  document.addEventListener("mousemove", (e) => {
    if (e.clientY <= 6) { clearTimeout(hideT); bar.classList.add("show"); }
    else if (e.clientY > 56 && bar.classList.contains("show") && !keepOpen()) { clearTimeout(hideT); hideT = setTimeout(() => !keepOpen() && bar.classList.remove("show"), 350); }
    S.lastActive = Date.now();
  });
  document.addEventListener("mouseleave", () => !keepOpen() && bar.classList.remove("show"));
  $("#btnOpen").onclick = () => $("#menuOpen").classList.toggle("open");
  $("#btnSide").onclick = () => toggleSide();
  $$(".tab").forEach((t) => (t.onclick = () => setMode(t.dataset.mode)));
  $("#zoomIn").onclick = () => stepZoom(1);
  $("#zoomOut").onclick = () => stepZoom(-1);
  $("#zoomLabel").onclick = () => setZoom("fit");

  document.addEventListener("click", (e) => {
    const a = e.target.closest("[data-act]");
    if (a) return act(a.dataset.act);
    const r = e.target.closest("[data-recent]");
    if (r) return act("recent", r.dataset.recent);
    if (!e.target.closest("#menuOpen")) $("#menuOpen").classList.remove("open");
    if (!e.target.closest("#ctx")) $("#ctx").hidden = true;
    if (!e.target.closest("#notepop") && !$("#notepop").hidden) closeNotePop();
    if (!e.target.closest("#selbar") && !e.target.closest("#viewer")) hideSelBar();
  });

  // side panel
  $("#booksHead").onclick = () => $("#booksBox").classList.toggle("shut");
  $("#books").onclick = (e) => { const b = e.target.closest(".book"); if (b && b.dataset.id !== S.cur) openBook(b.dataset.id); };
  $$(".stab").forEach((b) => (b.onclick = () => setSideTab(b.dataset.stab)));
  $("#btnHidden").onclick = () => {
    S.showHidden = !S.showHidden;
    $("#btnHidden").classList.toggle("on", S.showHidden);
    $("#btnHidden").innerHTML = I(S.showHidden ? "eye-off" : "eye");
    renderToc(); relayout();
    if (S.mode === "insights") renderInsights();
  };
  $("#btnCollapse").onclick = () => { const bk = B(); if (bk && bk.expanded) { bk.expanded.clear(); renderToc(); } };
  $("#toc").addEventListener("click", (e) => {
    const row = e.target.closest(".node");
    if (!row) return;
    const bk = B(), n = bk.model.nodes[+row.dataset.i];
    if (e.target.closest(".tw")) {
      if (!n.kids.length) return;
      bk.expanded.has(n.key) ? bk.expanded.delete(n.key) : bk.expanded.add(n.key);
      renderToc();
    } else { jumpTo(n.nav); }
  });
  $("#toc").addEventListener("dblclick", (e) => {
    const row = e.target.closest(".node");
    if (!row) return;
    const bk = B(), n = bk.model.nodes[+row.dataset.i];
    if (n.kids.length) { bk.expanded.has(n.key) ? bk.expanded.delete(n.key) : bk.expanded.add(n.key); renderToc(); }
  });
  $("#toc").addEventListener("contextmenu", (e) => {
    const row = e.target.closest(".node");
    if (!row) return;
    e.preventDefault();
    showCtx(e, +row.dataset.i);
  });
  $("#notes").onclick = (e) => {
    const sb = e.target.closest("[data-sort]");
    if (sb) {
      const by = sb.dataset.sort;
      S.noteSort = by === S.noteSort.by ? { by, dir: -S.noteSort.dir } : { by, dir: by === "date" ? -1 : 1 };
      api("/api/settings", { noteSort: S.noteSort });
      renderNotes();
      return;
    }
    const del = e.target.closest("[data-del]");
    if (del) { const a = B().anns.find((x) => x.id === +del.dataset.del); if (a) removeAnns([a]); return; }
    const n = e.target.closest(".note");
    if (!n) return;
    const a = B().anns.find((x) => x.id === +n.dataset.id);
    jumpTo(a.page, a.rects[0].y, 0.3, a.id);
  };
  $("#backBtn").addEventListener("click", (e) => { if (e.target.closest(".x")) clearBack(); else goBack(); });
  $("#books").addEventListener("contextmenu", (e) => {
    const b = e.target.closest(".book");
    if (!b) return;
    e.preventDefault();
    const bk = S.books[b.dataset.id];
    showMenu(e, [
      ["Reset progress for this PDF…", () => confirmReset([bk.id], displayName(bk.file))],
      ["Reset progress for entire course…", () => confirmReset(S.order, S.course.name)],
    ]);
  });
  $("#booksHead").addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (S.course) showMenu(e, [["Reset progress for entire course…", () => confirmReset(S.order, S.course.name)]]);
  });

  // viewer
  const v = $("#viewer");
  v.addEventListener("scroll", onScroll, { passive: true });
  v.addEventListener("wheel", (e) => {
    S.lastActive = Date.now();
    if (!e.ctrlKey) return;
    e.preventDefault();
    const t = Date.now();
    if (t - (S.wheelT || 0) > 90) { S.wheelT = t; stepZoom(e.deltaY < 0 ? 1 : -1); }
  }, { passive: false });
  $("#pages").addEventListener("click", (e) => {
    const sk = e.target.closest(".skip");
    if (sk) { $("#btnHidden").click(); return; }
  });
  v.addEventListener("mouseup", (e) => {
    setTimeout(() => {
      const sel = selectionRects();
      if (sel) { showSelBar(e.clientX, e.clientY); return; }
      hideSelBar();
      if (getSelection().toString()) return;
      const a = annAt(e);
      if (a) openNotePop(a, a.rects[0], a.page);
    }, 10);
  });
  v.addEventListener("contextmenu", (e) => {
    const a = annAt(e);
    if (!a) return;
    e.preventDefault();
    showMenu(e, [["Edit note…", () => openNotePop(a, a.rects[0], a.page)], ["Remove highlight", () => removeAnns([a])]]);
  });
  $("#selbar").addEventListener("mousedown", (e) => e.preventDefault());
  $("#selbar").addEventListener("click", (e) => {
    const d = e.target.closest(".dot"), n = e.target.closest("[data-note]");
    if (d) createAnn(d.dataset.c, false); else if (n) createAnn("yellow", true);
  });
  $("#notepop").addEventListener("click", (e) => {
    const d = e.target.closest(".dot");
    if (d && noteAnn) { noteAnn.color = d.dataset.c; $$("#notepop .dot").forEach((x) => (x.style.outline = x === d ? "2px solid #fff" : "none")); }
    if (e.target.closest("[data-save]")) closeNotePop();
    if (e.target.closest("[data-del]") && noteAnn) {
      const { a } = noteAnn;
      noteAnn = null; $("#notepop").hidden = true;
      removeAnns([a]);
    }
  });

  // insights interactions
  $("#insights").addEventListener("click", async (e) => {
    const sc = e.target.closest("[data-scope]"), mt = e.target.closest("[data-metric]"), bk = e.target.closest("[data-book]"), go = e.target.closest("[data-goto]");
    if (sc) { S.scope = sc.dataset.scope; renderInsights(); }
    else if (mt) { S.metric = mt.dataset.metric; renderInsights(); }
    else if (bk) { S.scope = "book"; await openBook(bk.dataset.book); renderInsights(); }
    else if (go) { setMode("pdf"); goToPage(+go.dataset.goto); }
  });

  // page jump
  $("#pageInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { goToPage(+e.target.value || 1); $("#viewer").focus(); }
    e.stopPropagation();
  });

  document.addEventListener("keydown", (e) => {
    if (e.target.matches("textarea,input")) { if (e.key === "Escape") { closeNotePop(); } return; }
    if (e.ctrlKey && e.key.toLowerCase() === "b") { e.preventDefault(); toggleSide(); }
    else if (e.ctrlKey && (e.key === "=" || e.key === "+")) { e.preventDefault(); stepZoom(1); }
    else if (e.ctrlKey && (e.key === "-" || e.key === "_")) { e.preventDefault(); stepZoom(-1); }
    else if (e.ctrlKey && e.key === "0") { e.preventDefault(); setZoom("fit"); }
    else if (e.ctrlKey && e.key.toLowerCase() === "g") { e.preventDefault(); $("#pageInput").focus(); $("#pageInput").select(); }
    else if (e.ctrlKey && e.key.toLowerCase() === "z") { e.preventDefault(); undoAnn(); }
    else if (e.altKey && e.key === "ArrowLeft" && S.backPos) { e.preventDefault(); goBack(); }
    else if (e.altKey && e.key === "1") setMode("pdf");
    else if (e.altKey && e.key === "2") setMode("insights");
    else if (e.key === "Escape") { $("#ctx").hidden = true; hideSelBar(); closeNotePop(); $("#menuOpen").classList.remove("open"); if (!$("#modal").hidden) $("#modal").hidden = true; }
    S.lastActive = Date.now();
  });
  for (const ev of ["mousedown", "keydown", "touchstart"]) document.addEventListener(ev, () => (S.lastActive = Date.now()), { passive: true });

  let rt = null;
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => S.zoom === "fit" && relayout(), 200); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) { flush(); savePos(); } });
  addEventListener("pagehide", () => { flush(); savePos(); });
  setInterval(tick, 1000);
  setInterval(flush, 10000);
}

async function boot() {
  wire();
  try {
    const st = await api("/api/state");
    Object.assign(S.settings, st.settings);
    S.zoom = S.settings.zoom || "fit";
    S.recent = st.courses;
    if (st.settings.noteSort) S.noteSort = st.settings.noteSort;
    fillRecent();
    if (st.courses.length) await openCourse(st.courses[0].path);
  } catch (e) { toast({ html: esc(e.message), ms: 5000 }); }
}
boot();
