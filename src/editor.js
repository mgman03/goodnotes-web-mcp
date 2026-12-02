// Editor: drives the GoodNotes Web editor in a Playwright page.
//
// Three layers, from most to least direct:
//  1. GoodNotes' own internals, found at runtime:
//     - the Redux store (via React's fiber tree): active document, pages, undo state;
//     - the editor bridge (`editorWasmApi`): moveViewport, goToPage, undo/redo, snapping, text;
//     - GoodNotes' built-in WebMCP tools (add_page, search_content, ...), captured with a stand-in
//       navigator.modelContext, since they normally need a Chrome flag;
//     - the "answer dropped" action of Ask GoodNotes, which uploads an image and inserts it at a point.
//  2. Page coordinates: after moveViewport(rect) the rect's centre sits at the canvas centre, which gives an
//     exact page-point <-> screen-pixel mapping. Selecting an item reports its exact page x, width and top.
//  3. The mouse, only where no internal call exists (moving/resizing existing items), with snapping disabled.
//
// Public coordinates: screen positions are CSS pixels of the latest screenshot; positions on a page are
// page points from the page's top-left; pages are numbered from 1.
import { PNG } from 'pngjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export class GoodNotesError extends Error {}
const fail = m => { throw new GoodNotesError(m); };
const round = v => (v == null || Number.isNaN(v) ? v : +v.toFixed(1));
const rnd = r => r && Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? round(v) : v]));

// Image size from the file header (PNG or JPEG), so we know the aspect ratio before inserting.
export function imageSize(file) {
  const b = readFileSync(file);
  if (b.readUInt32BE(0) === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1], len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
      i += 2 + len;
    }
  }
  fail(`${file}: only PNG and JPEG images are supported`);
}

// Bounding rows/cols of the blue selection outline that appeared between screenshots a and c.
export function outline(a, c) {
  const W = a.width, H = a.height, rows = new Array(H).fill(0), cols = new Array(W).fill(0);
  for (let y = 50; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, R = c.data[i], G = c.data[i + 1], B = c.data[i + 2];
    const changed = Math.abs(a.data[i] - R) + Math.abs(a.data[i + 1] - G) + Math.abs(a.data[i + 2] - B) > 60;
    const selBlue = B > 200 && R < 140 && G > 120 && G < 210; // GoodNotes selection outline/handles
    if (changed && selBlue) { rows[y]++; cols[x]++; }
  }
  const edge = arr => {
    const mx = Math.max(...arr); if (!mx) return [NaN, NaN];
    const idx = arr.map((v, i) => (v >= 0.8 * mx ? i : -1)).filter(i => i >= 0); // the outline's full-length lines, not the handles
    return [idx[0], idx[idx.length - 1]];
  };
  return [...edge(rows), ...edge(cols), H, W];
}

// Clusters of "ink" (text, drawings, coloured boxes; not the white page or its light grid) inside a screen
// region, as candidate items to probe. Cells of `cell` px, joined across 1-cell gaps.
function inkBlobs(png, [x0, y0, x1, y1], skip = [], cell = 4) {
  const W = png.width, d = png.data;
  x0 = Math.max(0, Math.ceil(x0)); y0 = Math.max(0, Math.ceil(y0)); x1 = Math.min(W, Math.floor(x1)); y1 = Math.min(png.height, Math.floor(y1));
  const cols = Math.ceil((x1 - x0) / cell), rows = Math.ceil((y1 - y0) / cell);
  if (cols <= 0 || rows <= 0) return [];
  const on = new Uint8Array(cols * rows), sample = new Int32Array(cols * rows * 2);
  const skipped = (x, y) => skip.some(r => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]);
  // The paper colour is the most common brightness in the region (white, cream, dark...). Ink differs from it
  // clearly; the page's light grid or lines differ only a little.
  const hist = new Uint32Array(256);
  for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) { const i = (y * W + x) * 4; hist[Math.min(d[i], d[i + 1], d[i + 2])]++; }
  const paper = hist.indexOf(Math.max(...hist));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * 4, R = d[i], G = d[i + 1], B = d[i + 2];
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
    if (Math.abs(mn - paper) > 70 || mx - mn > 45) {
      if (skipped(x, y)) continue;
      const c = ((y - y0) / cell | 0) * cols + ((x - x0) / cell | 0);
      if (!on[c]) { on[c] = 1; sample[2 * c] = x; sample[2 * c + 1] = y; }
    }
  }
  const seen = new Uint8Array(cols * rows), out = [];
  for (let s = 0; s < on.length; s++) {
    if (!on[s] || seen[s]) continue;
    const st = [s]; seen[s] = 1; const cells = [];
    while (st.length) {
      const c = st.pop(); cells.push(c);
      const cx = c % cols, cy = c / cols | 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = cx + dx, ny = cy + dy; if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const n = ny * cols + nx; if (on[n] && !seen[n]) { seen[n] = 1; st.push(n); }
      }
    }
    if (cells.length < 3) continue;
    const xs = cells.map(c => c % cols), ys = cells.map(c => c / cols | 0);
    const bx0 = x0 + Math.min(...xs) * cell, by0 = y0 + Math.min(...ys) * cell, bx1 = x0 + (Math.max(...xs) + 1) * cell, by1 = y0 + (Math.max(...ys) + 1) * cell;
    const mx = (bx0 + bx1) / 2, my = (by0 + by1) / 2;
    let best = cells[0], bd = Infinity;
    for (const c of cells) { const dd = (sample[2 * c] - mx) ** 2 + (sample[2 * c + 1] - my) ** 2; if (dd < bd) { bd = dd; best = c; } }
    out.push({ rect: [bx0, by0, bx1, by1], area: cells.length, at: [sample[2 * best], sample[2 * best + 1]] });
  }
  return out.sort((a, b) => b.area - a.area);
}

// Box-filter downscale and crop for page overviews.
function cropScale(png, [x0, y0, x1, y1], tw) {
  x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0)); x1 = Math.min(png.width, Math.round(x1)); y1 = Math.min(png.height, Math.round(y1));
  const sw = x1 - x0, sh = y1 - y0, f = Math.min(1, tw / sw), w = Math.max(1, Math.round(sw * f)), h = Math.max(1, Math.round(sh * f));
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx0 = x0 + Math.floor(x / f), sy0 = y0 + Math.floor(y / f), sx1 = Math.min(x1, x0 + Math.floor((x + 1) / f)), sy1 = Math.min(y1, y0 + Math.floor((y + 1) / f));
    let r = 0, g = 0, b = 0, n = 0;
    for (let yy = sy0; yy < Math.max(sy1, sy0 + 1); yy++) for (let xx = sx0; xx < Math.max(sx1, sx0 + 1); xx++) { const i = (yy * png.width + xx) * 4; r += png.data[i]; g += png.data[i + 1]; b += png.data[i + 2]; n++; }
    const o = (y * w + x) * 4; out.data[o] = r / n; out.data[o + 1] = g / n; out.data[o + 2] = b / n; out.data[o + 3] = 255;
  }
  return out;
}

// Runs in the page: hook the object menu, find the Redux store, the editor bridge and GoodNotes' WebMCP tools.
async function install() {
  const w = window, res = {};
  const ev = w.goodNotesWasmEvents?.editor;
  if (ev && !ev.onObjectMenu.__gn) {
    const o = ev.onObjectMenu;
    ev.onObjectMenu = Object.assign((...a) => { w.__gnMenu = a[0]; if (a[0]?.documentId) w.__gnDoc = a[0].documentId; return o.apply(ev, a); }, { __gn: true });
  }
  if (!w.__gnStore) {
    let fiber = null;
    for (const e of document.querySelectorAll('body *')) {
      const k = Object.keys(e).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$'));
      if (k) { fiber = e[k]; break; }
    }
    if (fiber) {
      while (fiber.return) fiber = fiber.return;
      const st = [fiber];
      for (let n = 0; st.length && n < 300000; n++) {
        const f = st.pop(), s = f.memoizedProps?.store;
        if (s?.dispatch && s.getState?.()?.editor) { w.__gnStore = s; break; }
        if (f.sibling) st.push(f.sibling); if (f.child) st.push(f.child);
      }
    }
  }
  res.store = !!w.__gnStore;
  if (w.__gnStore && (!w.__gnApi || !w.__gnTools)) {
    try {
      // The server chunk of the build this page is running. After a GoodNotes release the service worker
      // caches the next build alongside the running one; importing that would give an uninitialised editor.
      let url = null;
      const entries = [...document.scripts].map(s => s.src).filter(u => /\/assets\/index-[\w-]+\.js$/.test(u));
      try {
        for (const k of await caches.keys()) {
          const urls = (await (await caches.open(k)).keys()).map(r => r.url);
          if (!entries.some(e => urls.includes(e))) continue; // a cache of another build
          url = urls.find(u => /\/assets\/server-[\w-]+\.js$/.test(u)) || null;
          if (url) break;
        }
      } catch {}
      for (const e of entries) { // the entry script may also name the chunk directly
        if (url) break;
        const m = (await (await fetch(e)).text()).match(/["'`](\.\/server-[\w-]+\.js)["'`]/);
        if (m) url = new URL(m[1], e).href;
      }
      if (!url) {
        for (const e of performance.getEntriesByType('resource')) {
          if (!/\/assets\/[\w-]+\.js$/.test(e.name)) continue;
          const m = (await (await fetch(e.name)).text()).match(/["'`](\.\/server-[\w-]+\.js)["'`]/);
          if (m) { url = new URL(m[1], e.name).href; break; }
        }
      }
      if (url) {
        const src = await (await fetch(url)).text();
        for (const dep of new Set(src.match(/\.\/startup-index-[\w-]+\.js/g) || [])) {
          const mod = await import(new URL(dep, url).href);
          for (const v of Object.values(mod)) { try { if (v?.instance?.editorWasmApi?.moveViewport) w.__gnApi = v.instance.editorWasmApi; } catch {} }
        }
        const tools = {}, had = 'modelContext' in navigator;
        if (!had) Object.defineProperty(navigator, 'modelContext', { configurable: true, value: { provideContext: ({ tools: ts }) => ts.forEach(t => { tools[t.name] = t; }), registerTool: t => { tools[t.name] = t; }, unregisterTool() {}, clearContext() {} } });
        try { (await import(url)).initializeWebMcp(w.__gnStore); } finally { if (!had) delete navigator.modelContext; }
        if (Object.keys(tools).length) w.__gnTools = tools;
      }
    } catch (e) { res.error = String(e?.message || e); }
  }
  res.api = !!w.__gnApi; res.tools = Object.keys(w.__gnTools || {});
  return res;
}


export class Editor {
  constructor(page, { documentId } = {}) {
    this.p = page;
    this.forcedDoc = documentId;
    this.t = null;          // page<->screen mapping of the current view {page, s, ox, oy}
    this.ptPerPx = 0.24;    // inserted width = image size.width * ptPerPx (a first guess, corrected after each insert)
    // The selection anchor's height = item height + a fixed number of screen px (room for the floating menu).
    // Measured per item type the first time it is needed (calibrateAnchorPad); text boxes have none.
    this.anchorPad = { text: 0 };
    // A text-tool click puts the new box's top-left this many page points up-left of the click. First guess;
    // learned from the first box created (addText checks the result and redoes it if needed).
    this.textOffset = 30.5;
    this.caps = {};
  }

  sleep(ms) { return this.p.waitForTimeout(ms); }

  // ---------- environment ----------
  async prepare() {
    await this.p.waitForFunction(() => window.goodNotesWasmApi?.editor && window.goodNotesWasmEvents?.editor, null, { timeout: 60000 })
      .catch(() => fail('GoodNotes editor did not load. Is a document open, and are you logged in? (run `goodnotes-web-mcp login`)'));
    await this.p.waitForFunction(() => window.__gnStore?.getState?.().editor?.activeDocumentId || !document.querySelector('[class*="paging"]'), null, { timeout: 2000 }).catch(() => {});
    this.caps = await this.p.evaluate(install);
    if (this.caps.store) // on a document URL, wait until the document's pages are loaded
      await this.p.waitForFunction(() => {
        const S = window.__gnStore.getState(), d = S.editor.byDocumentId[S.editor.activeDocumentId];
        return location.pathname.length <= 1 || d?.document?.pages?.length > 0;
      }, null, { timeout: 20000 }).catch(() => {});
    const ok = this.p.getByRole('button', { name: 'Okay' }); if (await ok.count()) await ok.first().click().catch(() => {});
    return this.caps;
  }

  need(what) {
    if (!this.caps[what] || (Array.isArray(this.caps[what]) && !this.caps[what].length))
      fail(`this needs GoodNotes internals that were not found (${what}); GoodNotes Web may have changed. ${this.caps.error || ''}`);
  }

  async documentId() {
    if (this.forcedDoc) return this.forcedDoc;
    return this.p.evaluate(src => {
      const a = window.__gnStore?.getState().editor.activeDocumentId; if (a) return a;
      if (window.__gnDoc) return window.__gnDoc;
      const re = new RegExp(src, 'i');
      const ids = [...new Set(Object.keys(localStorage).map(k => (k.match(re) || [])[0]).filter(Boolean).map(s => s.toLowerCase()))];
      const scaled = ids.filter(id => { try { return goodNotesWasmApi.editor.getDocumentScale(id) !== 1; } catch { return false; } });
      return scaled[0] || ids[0] || null;
    }, UUID.source);
  }

  async doc() { const d = await this.documentId(); if (!d) fail('no document is open'); return d; }

  async scale() { return this.p.evaluate(d => goodNotesWasmApi.editor.getDocumentScale(d), await this.doc()); }

  // Pages of the open document (index from 0) and the current page index.
  async pages() {
    const r = await this.p.evaluate(() => {
      const S = window.__gnStore?.getState(); if (!S) return null;
      const d = S.editor.byDocumentId[S.editor.activeDocumentId];
      return { title: d?.document?.title, current: S.visibleRect.sidebarCurrentPageIndex, pages: (d?.document?.pages || []).map((p, i) => ({ index: i, id: p.id, width: p.width, height: p.height })), canUndo: d?.undoRedo?.canUndo, canRedo: d?.undoRedo?.canRedo };
    });
    if (!r) fail('GoodNotes state not found; is a document open?');
    return r;
  }

  async pageByNumber(n) {
    const { pages } = await this.pages();
    if (!Number.isInteger(n) || n < 1 || n > pages.length) fail(`page ${n} does not exist (the document has ${pages.length} pages)`);
    return pages[n - 1];
  }

  async canvas() {
    return this.p.evaluate(() => {
      const r = document.getElementById('paging-view-content')?.getBoundingClientRect();
      return r && r.width > 10 ? { x: r.x, y: r.y, w: r.width, h: r.height } : { x: 0, y: 48, w: innerWidth, h: innerHeight - 48 };
    });
  }

  viewport() { return this.p.evaluate(() => [innerWidth, innerHeight]); }

  // Toolbar buttons in the top bar (used only by the fallback insert, when the internals are missing).
  toolbar() {
    return this.p.evaluate(() => [...document.querySelectorAll('button')].map(e => e.getBoundingClientRect())
      .filter(r => r.y < 50 && r.width && r.x > innerWidth * 0.3 && r.x < innerWidth * 0.7).map(r => [r.x + r.width / 2, r.y + r.height / 2]));
  }

  // Screen centre of the toolbar button for a tool ('lasso', 'pen', 'text', 'eraser', ...). The buttons have no
  // labels, so the button is found through GoodNotes' state: setting toolbar.tool in the store highlights the
  // button, and the button whose look changed is the one. Works for any toolbar order or layout.
  async toolButton(name) {
    if (this.toolButtons?.[name]) return this.toolButtons[name];
    const r = await this.p.evaluate(async name => {
      const st = window.__gnStore; if (!st) return null;
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const buttons = () => [...document.querySelectorAll('button')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.bottom < innerHeight * 0.2; });
      const set = tool => st.dispatch({ type: 'toolbar/tool_changed', payload: { tool } });
      const orig = st.getState().toolbar?.tool;
      if (orig === name) { set(name === 'pen' ? 'eraser' : 'pen'); await sleep(300); }
      const list = buttons(), before = list.map(e => e.className);
      set(name); await sleep(300);
      // Two buttons swap looks: the old tool's button loses the active look and the new one gains it.
      const after = list.map(e => e.className), ch = list.map((e, i) => i).filter(i => after[i] !== before[i]);
      let hit = ch.filter(i => ch.some(j => j !== i && after[i] === before[j])).map(i => list[i]);
      if (hit.length !== 1 && ch.length) { // otherwise: the changed button with the rarest new look
        const n = i => after.filter(c => c === after[i]).length, best = Math.min(...ch.map(n));
        hit = ch.filter(i => n(i) === best).map(i => list[i]);
      }
      set(orig); await sleep(300); // the editor itself only follows a real click; keep the store consistent
      if (hit.length !== 1) return null;
      const r = hit[0].getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    }, name);
    if (!r) fail(`could not find the toolbar button for the ${name} tool`);
    (this.toolButtons ??= {})[name] = r;
    return r;
  }

  // Select a tool with a real click on its button, and check that the editor switched.
  async selectTool(name) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.p.mouse.click(...(await this.toolButton(name))); await this.sleep(250);
      // with the lasso, the editor reports the selected item's kind (e.g. 'image', 'text') while something is selected
      const now = await this.p.evaluate(() => [goodNotesWasmApi.editor.getSelectedTool(), window.__gnStore?.getState().toolbar?.tool]);
      if (now[0] === name || (name === 'lasso' && now[1] === 'lasso')) { await this.blur(); return; }
      this.toolButtons = null; // layout changed (window resized?): find the buttons again
    }
    fail(`could not select the ${name} tool`);
  }

  blur() { return this.p.evaluate(() => document.activeElement?.blur?.()); }
  lassoTool() { return this.selectTool('lasso'); }
  // Switching to the pen and back clears any selection without touching the canvas (a tap on the canvas could
  // land on an item when zoomed in).
  async deselect() {
    await this.p.keyboard.press('Escape');
    await this.selectTool('pen'); await this.selectTool('lasso'); await this.sleep(100);
  }

  // Screen rectangles of small UI elements floating over the canvas (undo bubble, menus), which are not ink.
  overlays() {
    return this.p.evaluate(() => {
      const layer = document.getElementById('paging-view-content'); if (!layer) return [];
      const L = layer.getBoundingClientRect(), out = [];
      for (const e of document.querySelectorAll('body *')) {
        if (e.tagName === 'CANVAS' || layer.contains(e) || e.contains(layer)) continue;
        const cs = getComputedStyle(e);
        if ((cs.position !== 'fixed' && cs.position !== 'absolute') || cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height || r.width * r.height > 0.25 * L.width * L.height) continue;
        if (r.right <= L.left || r.left >= L.right || r.bottom <= L.top || r.top >= L.bottom) continue;
        out.push([r.left - 4, r.top - 4, r.right + 4, r.bottom + 4]);
      }
      return out;
    });
  }
  async shot() { return PNG.sync.read(await this.p.screenshot({ scale: 'css' })); }

  // Wait until the canvas stops changing (GoodNotes redraws asynchronously), then return a PNG buffer.
  async settle(maxMs = 5000) {
    let prev = await this.p.screenshot({ scale: 'css' });
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      await this.sleep(350);
      const cur = await this.p.screenshot({ scale: 'css' });
      if (cur.equals(prev)) return cur;
      prev = cur;
    }
    return prev;
  }
  screenshot() { return this.settle(); }

  // ---------- page coordinates ----------
  // Scroll so the page rect r (page points) is centred in the view; remember the resulting mapping.
  async showRect(pageNo, r) {
    this.need('api');
    this.lastShown = { pageNo, r };
    const pg = await this.pageByNumber(pageNo), doc = await this.doc();
    const s = await this.scale(), c = await this.canvas();
    const vw = c.w / s, vh = c.h / s; // visible size in points
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const rect = { x: cx - Math.min(r.w, vw) / 2, y: cy - Math.min(r.h, vh) / 2, width: Math.min(r.w, vw), height: Math.min(r.h, vh) };
    await this.p.evaluate(([d, i, rect, same]) => { if (!same) window.__gnApi.goToPage(d, i); }, [doc, pg.index, rect, (await this.pages()).current === pg.index]);
    await this.sleep(300);
    await this.p.evaluate(([d, rect]) => window.__gnApi.moveViewport(d, rect), [doc, rect]);
    await this.sleep(700);
    const s2 = await this.scale();
    this.t = { page: pageNo, s: s2, ox: c.x + c.w / 2 - cx * s2, oy: c.y + c.h / 2 - cy * s2 };
    await this.deselect();
    let png = await this.shot();
    // The view often cannot scroll sideways far enough to centre the rect (page narrower than the window, or
    // the rect near a page edge). Take the horizontal mapping from the page's 1-px grey border on screen.
    this.t.ox = this.pageLeftOnScreen(png, c, pg.width * s2, pg.height * s2) ?? this.t.ox;
    // At the start/end of the document the view cannot scroll far enough to centre the rect: find the page's
    // real top (first page) or bottom (last page) edge on screen and correct the mapping from it.
    const { pages } = await this.pages();
    if (pg.index === 0 || pg.index === pages.length - 1) {
      const W = png.width;
      const xl = Math.max(c.x, this.t.ox + 4), xr = Math.min(c.x + c.w, this.t.ox + pg.width * s2 - 4);
      const inside = y => { // the page is white (with a light grid); the area around it is grey
        let mx = 0; for (let k = 0; k <= 24; k++) { const x = Math.round(xl + (xr - xl) * k / 24), i = (y * W + x) * 4; mx = Math.max(mx, Math.min(png.data[i], png.data[i + 1], png.data[i + 2])); }
        return mx >= 250;
      };
      const ys = [], y0 = Math.ceil(c.y) + 1, y1 = Math.floor(c.y + c.h) - 2;
      for (let y = y0; y <= y1; y++) ys.push(inside(y));
      if (pg.index === pages.length - 1) { // last in->out transition = bottom of the last page
        for (let k = ys.length - 1; k > 0; k--) if (ys[k - 1] && !ys[k]) { if (y0 + k >= this.t.oy + pg.height * s2 - 3) this.t.oy = y0 + k - pg.height * s2; break; }
      } else { // first out->in transition = top of the first page
        for (let k = 1; k < ys.length; k++) if (!ys[k - 1] && ys[k]) { if (y0 + k >= this.t.oy - 3) this.t.oy = y0 + k; break; }
      }
    }
    return this.t;
  }

  // Screen x of the page's left edge, found from its border: grey background (with a soft shadow), a dark line
  // (anti-aliased, so it may be spread over 2-3 px), then the white page. A slide's own frame is light on both
  // sides, so it does not match. Sub-pixel: the line's centre is the darkness-weighted mean of the dip, and the
  // median over many rows is used. Returns null if neither side of the page is visible.
  pageLeftOnScreen(png, c, wPx, hPx) {
    const W = png.width, v = (x, y) => { const i = (y * W + x) * 4; return Math.min(png.data[i], png.data[i + 1], png.data[i + 2]); };
    const y0 = Math.max(c.y + 4, this.t.oy + 8), y1 = Math.min(c.y + c.h - 4, this.t.oy + hPx - 8);
    if (y1 - y0 < 40) return null;
    const rows = Array.from({ length: 30 }, (_, k) => Math.round(y0 + (y1 - y0) * k / 29));
    const x0 = Math.max(7, Math.ceil(c.x)), x1 = Math.min(W - 8, Math.floor(c.x + c.w) - 1);
    // Only relative brightness is used (no fixed colours): a line darker than both sides, a flat area outside,
    // and a flat area inside that is clearly lighter than the outside (the page).
    const flat = (a, b) => Math.abs(a - b) <= 4;
    const centre = (x, y) => { const base = Math.max(v(x - 2, y), v(x + 2, y)); let sw = 0, sx = 0; for (let k = -1; k <= 1; k++) { const w = Math.max(0, base - v(x + k, y)); sw += w; sx += w * (x + k); } return (sw ? sx / sw : x) + 0.5; };
    const Ls = [], Rs = [];
    for (const y of rows) {
      for (let x = x0; x <= x1; x++) {
        const m = v(x, y); if (m > v(x - 1, y) || m > v(x + 1, y)) continue; // local dark dip
        const lo = v(x - 5, y), li = v(x + 4, y);
        if (m < Math.min(lo, li) - 8 && flat(lo, v(x - 6, y)) && flat(li, v(x + 5, y)) && li > lo + 8) Ls.push(centre(x, y));
        const ro = v(x + 5, y), ri = v(x - 4, y);
        if (m < Math.min(ro, ri) - 8 && flat(ro, v(x + 6, y)) && flat(ri, v(x - 5, y)) && ri > ro + 8) Rs.push(centre(x, y));
      }
    }
    const pick = a => { // the most common position (within 1 px), if it is found in most rows
      if (!a.length) return null;
      let best = null, n = 0;
      for (const p of a) { const k = a.filter(q => Math.abs(q - p) <= 1).length; if (k > n) { n = k; best = p; } }
      if (n < rows.length * 0.6) return null;
      const near = a.filter(q => Math.abs(q - best) <= 1).sort((p, q) => p - q);
      return near[near.length >> 1];
    };
    const L = pick(Ls), R = pick(Rs);
    if (L != null && R != null) return (L + R) / 2 - wPx / 2; // both edges: centre-based, the line offsets cancel
    // one edge only: the page starts/ends where the line's dark dip ends (half its visible width inside it)
    if (L != null) return L + 1;
    if (R != null) return R - 1 - wPx;
    return null;
  }

  async showPageTop(pageNo) {
    const pg = await this.pageByNumber(pageNo), s = await this.scale(), c = await this.canvas();
    const vh = c.h / s;
    return this.showRect(pageNo, { x: 0, y: -16 / s, w: pg.width, h: vh });
  }

  toScreen(x, y) { const t = this.t; return [t.ox + x * t.s, t.oy + y * t.s]; }

  // ---------- measuring ----------
  // Select the item at (x,y) and measure it: screen rect from the selection outline, page rect from the editor.
  async selectAt(x, y) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.deselect(); // a leftover selection's floating menu (with Delete) could otherwise catch the click
      await this.p.evaluate(() => { window.__gnMenu = null; });
      const a = await this.shot();
      await this.p.mouse.click(x, y); await this.sleep(900);
      const m = await this.p.evaluate(() => {
        const m = window.__gnMenu; if (!m?.itemIds?.length) return null;
        const opts = [...(m.objectMenuOptions || []).flat(), ...(m.objectContextMenuOptions || []).flat()].map(o => o.option);
        return { ids: m.itemIds, pageId: m.pageId, a: m.anchor, image: opts.includes('cropImage'), text: opts.includes('changeFontSize') };
      });
      if (!m) { if (attempt === 0) continue; return null; }
      const [t, bt, l, r, H, W] = outline(a, await this.shot());
      if (Number.isNaN(t)) continue;
      const sc = await this.scale(), w = m.a.size.width * sc;
      const c = await this.canvas();
      const clipped = bt - t < 6 || t <= c.y + 3 || bt >= c.y + c.h - 3 || l <= c.x + 1 || r >= c.x + c.w - 2;
      if (!clipped && Math.abs((r - l) - w) > 20) continue; // outline disagrees with the editor's width: retry
      const { pages } = await this.pages();
      const pgi = pages.findIndex(p => p.id.toLowerCase() === String(m.pageId).toLowerCase());
      const hPx = bt - t;
      const kind = m.text ? 'text' : m.image ? 'image' : 'other', calibrating = this.anchorPad[kind] == null;
      const pad = await this.anchorPadPx(m, sc, pgi + 1);
      if (calibrating) { // calibration tapped around and deselected: select the item again for the caller
        await this.p.evaluate(() => { window.__gnMenu = null; });
        await this.p.mouse.click(x, y);
        await this.p.waitForFunction(id => window.__gnMenu?.itemIds?.[0] === id, m.ids[0], { timeout: 3000 }).catch(() => fail('could not re-select the item after calibration'));
        await this.sleep(300);
      }
      const pt = { x: m.a.center.x - m.a.size.width / 2, y: m.a.center.y - m.a.size.height / 2, w: m.a.size.width, h: m.a.size.height - pad / sc };
      return {
        id: m.ids[0], ids: m.ids, type: m.image ? 'image' : m.text ? 'text' : 'other', page: pgi + 1,
        x: round((l + r) / 2 - w / 2), y: t + 1, /* centre-based: handles widen the outline symmetrically */ w: round(w), h: hPx, clipped, pt: rnd(pt), widthPt: round(pt.w),
      };
    }
    fail(`could not measure the item at ${x},${y} reliably`);
  }

  // Quick probe: tap (x,y) and read the item's page rectangle from the selection anchor, without screenshots.
  // The anchor's x, width and top are exact; its height includes a fixed number of screen px for the menu.
  async probeAt(x, y) {
    await this.deselect();
    await this.p.evaluate(() => { window.__gnMenu = null; });
    await this.p.mouse.click(x, y);
    const m = await this.p.waitForFunction(() => {
      const m = window.__gnMenu; if (!m?.itemIds?.length || !m.anchor) return null;
      const opts = [...(m.objectMenuOptions || []).flat(), ...(m.objectContextMenuOptions || []).flat()].map(o => o.option);
      return { ids: m.itemIds, pageId: m.pageId, a: m.anchor, image: opts.includes('cropImage'), text: opts.includes('changeFontSize') };
    }, null, { timeout: 1500, polling: 50 }).then(h => h.jsonValue()).catch(() => null);
    if (!m) return null;
    const s = await this.scale(), a = m.a;
    const { pages } = await this.pages();
    const page = pages.findIndex(p => p.id.toLowerCase() === String(m.pageId).toLowerCase()) + 1;
    const pt = { x: a.center.x - a.size.width / 2, y: a.center.y - a.size.height / 2, w: a.size.width, h: a.size.height - (await this.anchorPadPx(m, s, page)) / s };
    return { id: m.ids[0], ids: m.ids, type: m.image ? 'image' : m.text ? 'text' : 'other', page, pt: rnd(pt) };
  }

  // Screen px the anchor adds to an item's height, for this kind of item. Measured once: the same item is tapped
  // at two zoom levels; the anchor's height in points is h + pad/scale, so pad = dH / d(1/scale).
  async anchorPadPx(m, s1, pageNo) {
    const kind = m.text ? 'text' : m.image ? 'image' : 'other';
    if (this.anchorPad[kind] != null) return this.anchorPad[kind];
    const doc = await this.doc(), saved = this.lastShown, a = m.a;
    const s2 = s1 * 1.6;
    try {
      await this.p.evaluate(([d, s]) => window.__gnApi.setDocumentScale(d, s), [doc, s2]); await this.sleep(600);
      await this.showRect(pageNo, { x: a.center.x - 40, y: a.center.y - a.size.height / 2, w: 80, h: 80 });
      await this.deselect(); await this.p.evaluate(() => { window.__gnMenu = null; });
      // tap just below the item's top edge, on its centre line (inside the item whatever its height)
      await this.p.mouse.click(...this.toScreen(a.center.x, a.center.y - a.size.height / 2 + 6 / s1));
      const b = await this.p.waitForFunction(() => window.__gnMenu?.anchor && window.__gnMenu, null, { timeout: 3000, polling: 50 }).then(h => h.jsonValue()).catch(() => null);
      const sb = await this.scale();
      if (!b || b.itemIds[0] !== m.ids[0]) fail('calibration: could not select the same item again');
      const pad = (a.size.height - b.anchor.size.height) / (1 / s1 - 1 / sb);
      if (!(pad > -1 && pad < 400)) fail(`calibration gave an implausible menu padding (${round(pad)} px)`);
      this.anchorPad[kind] = Math.max(0, pad);
    } catch (e) {
      this.anchorPad[kind] = null;
      throw e;
    } finally {
      await this.p.evaluate(([d, s]) => window.__gnApi.setDocumentScale(d, s), [doc, s1]); await this.sleep(600);
      await this.deselect();
      if (saved) await this.showRect(saved.pageNo, saved.r);
    }
    return this.anchorPad[kind];
  }

  async measure(x, y, expectId) {
    const r = await this.selectAt(x, y);
    if (!r) fail(`nothing selected at ${round(x)},${round(y)}`);
    if (expectId && r.id !== expectId) { await this.p.keyboard.press('Escape'); fail(`selected ${r.id}, expected ${expectId}`); }
    return r;
  }

  // ---------- mouse manipulation (only for existing items) ----------
  async drag(x1, y1, x2, y2) {
    const m = this.p.mouse;
    await m.move(x1, y1); await m.down();
    for (let i = 1; i <= 15; i++) { await m.move(x1 + (x2 - x1) * i / 15, y1 + (y2 - y1) * i / 15); await this.sleep(20); }
    await this.sleep(120); await m.up(); await this.sleep(800);
  }

  // Drag the selected item's body; tiny moves are done as overshoot + return so they register.
  async moveBy(r, dx, dy) {
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    if (Math.hypot(dx, dy) < 12) { await this.drag(cx, cy, cx + dx + 40, cy + dy); await this.drag(cx + dx + 40, cy + dy, cx + dx, cy + dy); }
    else await this.drag(cx, cy, cx + dx, cy + dy);
  }

  // Run fn with GoodNotes' snapping (to grid and to other objects) switched off, then restore the user's setting.
  // Uses the editor bridge directly, so the saved preference is never changed.
  async noSnap(fn) {
    if (!this.caps.api) return fn();
    const prev = await this.p.evaluate(() => { const e = window.__gnStore.getState().editor; window.__gnApi.updateSnapToGrid(false); window.__gnApi.updateSnapToObjects(false); return [e.snapToGrid, e.snapToObjects]; });
    try { return await fn(); }
    finally { await this.p.evaluate(([g, o]) => { window.__gnApi.updateSnapToGrid(!!g); window.__gnApi.updateSnapToObjects(!!o); }, prev).catch(() => {}); }
  }

  // Fit the item at (x,y) to screen top-left (tx,ty) and width tw (aspect ratio is locked).
  async fit(x, y, id, tx, ty, tw) {
    return this.noSnap(async () => {
      let r = await this.measure(x, y, id);
      for (let k = 0; k < 3 && Math.abs(r.w - tw) > 2; k++) {
        const th = tw * r.h / r.w;
        if (r.h < 40) fail('item is too thin on screen to resize reliably (its handles overlap); zoom in, or delete it and insert the image again at the right width');
        await this.drag(r.x, r.y, r.x + (r.w - tw), r.y + (r.h - th)); // top-left handle; bottom-right stays
        r = await this.measure(r.x + r.w - tw / 2, r.y + r.h - th / 2, id);
      }
      for (let k = 0; k < 3 && (Math.abs(r.x - tx) > 1.5 || Math.abs(r.y - ty) > 1.5); k++) {
        await this.measure(r.x + r.w / 2, r.y + r.h / 2, id);
        await this.moveBy(r, tx - r.x, ty - r.y);
        r = await this.measure(tx + r.w / 2, ty + r.h / 2, id);
      }
      await this.p.keyboard.press('Escape'); await this.sleep(300);
      return r;
    });
  }

  async remove(x, y, id) {
    await this.measure(x, y, id); await this.blur(); await this.p.keyboard.press('Backspace'); await this.sleep(900);
    const r = await this.selectAt(x, y); await this.p.keyboard.press('Escape');
    if (r && r.id === id) fail(`delete of ${id} did not take effect`);
  }

  // ---------- inserting ----------
  // Insert an image with its top-left at page point (x,y) of page pageNo, w points wide, in one step:
  // GoodNotes' own upload + insert-at-point, with the size set exactly.
  async insertImage(file, pageNo, { x, y, w }) {
    this.need('store'); this.need('api');
    const [pw, ph] = imageSize(file), h = w * ph / pw;
    const ext = path.extname(file).toLowerCase(), mime = ext === '.png' ? 'image/png' : 'image/jpeg';
    const b64 = readFileSync(file).toString('base64');
    let fix = [0, 0]; // correction (page points) when the view could not centre the target (e.g. end of the document)
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.deselect();
      await this.showRect(pageNo, { x: x - 30, y: y - 30, w: w + 60, h: h + 60 });
      const c = await this.canvas(), [sx, sy] = this.toScreen(x + w / 2 - fix[0], y + h / 2 - fix[1]);
      if (sx < c.x || sx > c.x + c.w || sy < c.y || sy > c.y + c.h) fail('could not bring the target position into view');
      const sw = w / this.ptPerPx, sh = h / this.ptPerPx;
      const r = await this.p.evaluate(async ([b64, mime, px, py, sw, sh]) => {
        const w = window, st = w.__gnStore, documentId = st.getState().editor.activeDocumentId;
        if (mime !== 'image/png') {
          const img = new Image(); img.src = `data:${mime};base64,${b64}`; await img.decode();
          const cv = document.createElement('canvas'); cv.width = img.naturalWidth; cv.height = img.naturalHeight;
          cv.getContext('2d').drawImage(img, 0, 0); b64 = cv.toDataURL('image/png').split(',')[1];
        }
        const ed = w.goodNotesWasmApi.editor, orig = ed.addImageAtPosition;
        let called = false;
        ed.addImageAtPosition = (d, img, ax, ay) => { called = true; ed.addImageAtPosition = orig; img.size = { width: sw, height: sh }; return orig(d, img, ax, ay); };
        w.__gnMenu = null;
        st.dispatch({ type: 'ask_goodnotes/answer_dropped', payload: { documentId, item: { type: 'diagramAnswer', answerId: 'goodnotes-web-mcp', content: { base64Image: b64 } }, x: px, y: py } });
        const t0 = Date.now(), wait = () => new Promise(r => setTimeout(r, 100));
        while (!called && Date.now() - t0 < 20000) await wait();
        if (!called) { ed.addImageAtPosition = orig; return { error: 'GoodNotes did not insert the image (the upload failed, or GoodNotes Web changed)' }; }
        while (!w.__gnMenu?.itemIds?.length && Date.now() - t0 < 25000) await wait();
        const m = w.__gnMenu;
        return m?.itemIds?.length ? { id: m.itemIds[0], pageId: m.pageId, a: m.anchor } : { error: 'the image was inserted but not selected afterwards; take a screenshot to check' };
      }, [b64, mime, sx - c.x, sy - c.y, sw, sh]);
      if (r.error) fail(r.error);
      const got = { x: r.a.center.x - r.a.size.width / 2, y: r.a.center.y - r.a.size.height / 2, w: r.a.size.width, h: r.a.size.width * ph / pw };
      const { pages } = await this.pages();
      const gotPage = pages.findIndex(p => p.id.toLowerCase() === String(r.pageId).toLowerCase()) + 1;
      // clamped views are corrected in showRect; any remaining centre error is fixed by one re-insert
      // centre error: the image is centred on the point we passed, so this is the error of the view mapping
      const ex = got.x + got.w / 2 - (x + w / 2), ey = got.y + got.h / 2 - (y + h / 2);
      const badWidth = Math.abs(got.w - w) > 0.5, badPos = gotPage !== pageNo || Math.hypot(ex, ey) > 0.75;
      if (attempt < 2 && (badWidth || badPos)) {
        if (badWidth) this.ptPerPx = got.w / sw; // GoodNotes used another points-per-pixel factor: learn it
        if (gotPage === pageNo) fix = [fix[0] + ex, fix[1] + ey];
        await this.blur(); await this.p.keyboard.press('Backspace'); await this.sleep(900); // delete the selected new image
        continue;
      }
      await this.deselect();
      return { id: r.id, page: gotPage, pt: rnd(got), errorPt: [got.x - x, got.y - y, got.w - w].map(round), attempts: attempt + 1 };
    }
  }

  // Fallback when the internals are missing: the toolbar's image button, then drag into place.
  async insertViaToolbar(file) {
    // the image button: found by name through the store when possible, else the usual 6th toolbar button
    const imageButton = await this.toolButton('image').catch(async () => (await this.toolbar())[5]);
    await this.p.keyboard.press('Escape'); await this.sleep(400);
    await this.p.evaluate(() => { window.__gnMenu = null; });
    const before = await this.shot();
    const [chooser] = await Promise.all([this.p.waitForEvent('filechooser', { timeout: 8000 }), this.p.mouse.click(...imageButton)]);
    await chooser.setFiles(file); await this.sleep(3500); await this.blur();
    const id = await this.p.evaluate(() => window.__gnMenu?.itemIds?.[0]);
    if (!id) fail('insert: the new image did not get selected');
    const [ot, ob, ol, or] = outline(before, await this.shot());
    await this.p.keyboard.press('Escape'); await this.sleep(300);
    const [vw, vh] = await this.viewport();
    return Number.isNaN(ot) ? { id, cx: vw / 2, cy: vh / 2 } : { id, cx: (ol + or) / 2, cy: (ot + ob) / 2 };
  }

  // ---------- public operations (each returns a plain object) ----------
  async open(url) {
    await this.p.goto(url); await this.prepare(); await this.sleep(3000);
    return this.status();
  }

  async status() {
    const info = this.caps.store ? await this.pages().catch(() => null) : null;
    return {
      url: this.p.url(),
      documentId: await this.documentId(),
      title: info?.title,
      page: info ? info.current + 1 : undefined,
      pageCount: info?.pages.length,
      pageSizePt: info?.pages[info.current] ? [round(info.pages[info.current].width), round(info.pages[info.current].height)] : undefined,
      scale: await this.scale().catch(() => null),
      canUndo: info?.canUndo, canRedo: info?.canRedo,
      viewport: await this.viewport(),
      internals: { store: !!this.caps.store, bridge: !!this.caps.api, nativeTools: (this.caps.tools || []).length },
    };
  }

  async goToPage(n, { top = true } = {}) {
    if (this.caps.api) { await this.pageByNumber(n); if (top) await this.showPageTop(n); else await this.p.evaluate(([d, i]) => window.__gnApi.goToPage(d, i), [await this.doc(), n - 1]); }
    else { await this.p.evaluate(n => { location.hash = 'page-' + n; }, n); await this.sleep(2500); }
    return this.status();
  }

  // Show a rectangle of a page (page points); returns the mapping so screen positions can be computed.
  async showArea(pageNo, x, y, w, h) {
    const t = await this.showRect(pageNo, { x, y, w, h });
    return { page: pageNo, scale: +t.s.toFixed(5), screenOfPageOrigin: [round(t.ox), round(t.oy)], note: 'screen = origin + pagePoint * scale' };
  }

  async view({ scrollX = 0, scrollY = 0, zoomSteps = 0, at } = {}) {
    const [ax, ay] = at || (await this.viewport()).map(v => v / 2);
    await this.p.mouse.move(ax, ay);
    if (scrollX || scrollY) { await this.p.mouse.wheel(scrollX, scrollY); await this.sleep(600); }
    for (let i = 0; i < Math.abs(zoomSteps); i++) {
      await this.p.evaluate(([x, y, d]) => document.elementFromPoint(x, y).dispatchEvent(new WheelEvent('wheel', { clientX: x, clientY: y, deltaY: d, ctrlKey: true, bubbles: true, cancelable: true })), [ax, ay, zoomSteps > 0 ? -60 : 60]);
      await this.sleep(40);
    }
    await this.sleep(zoomSteps ? 1500 : 300);
    this.t = null;
    return this.status();
  }

  async itemAt(x, y) {
    await this.lassoTool();
    const r = await this.measure(x, y); await this.p.keyboard.press('Escape');
    return r;
  }

  // The images on a page (and any free-standing ink a tap selects), with exact page-point rectangles. Found by
  // scanning the page for ink and tapping each cluster once (the editor reports the tapped item's rectangle);
  // GoodNotes' own per-type item counts tell whether an image was missed. A tap does not select text boxes.
  async counts(pageNo) {
    const pg = await this.pageByNumber(pageNo), doc = await this.doc();
    return this.p.evaluate(([d, id]) => { try { return window.__gnApi.getClearPageItemCounts(d, id); } catch { return null; } }, [doc, pg.id]);
  }

  async listItems(pageNo, { maxProbes = 120 } = {}) {
    this.need('api');
    const pg = await this.pageByNumber(pageNo);
    await this.lassoTool();
    const s = await this.scale(), c = await this.canvas();
    const stepX = c.w / s - 40 / s, stepY = c.h / s - 40 / s;
    const nx = Math.max(1, Math.ceil(pg.width / stepX)), ny = Math.max(1, Math.ceil(pg.height / stepY));
    const items = new Map(); let probes = 0;
    const [, vh] = await this.viewport();
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const bw = Math.min(stepX, pg.width), bh = Math.min(stepY, pg.height);
      const bx = Math.min(i * stepX, pg.width - bw), by = Math.min(j * stepY, pg.height - bh);
      await this.showRect(pageNo, { x: bx, y: by, w: bw, h: bh });
      const png = PNG.sync.read(await this.settle(3000));
      const [px0, py0] = this.toScreen(bx, by), [px1, py1] = this.toScreen(bx + bw, by + bh);
      const region = [Math.max(px0, c.x + 2), Math.max(py0, c.y + 2), Math.min(px1, c.x + c.w - 2), Math.min(py1, c.y + c.h - 2)];
      const skip = await this.overlays(); // undo bubble etc.
      const known = () => { for (const it of items.values()) { const [a, b] = this.toScreen(it.pt.x, it.pt.y), [e, f] = this.toScreen(it.pt.x + it.pt.w, it.pt.y + it.pt.h); skip.push([a - 2, b - 2, e + 2, f + 2]); } };
      known();
      // Items that touch or overlap form one ink cluster, and one tap finds only one of them: after each pass,
      // mask the items found and look at the remaining ink again, until nothing new turns up.
      const tapped = [];
      for (let pass = 0; pass < 6 && probes <= maxProbes; pass++) {
        let found = 0;
        for (const blob of inkBlobs(png, region, skip)) {
          const [mx, my] = [(blob.rect[0] + blob.rect[2]) / 2, (blob.rect[1] + blob.rect[3]) / 2];
          if (skip.some(r => mx >= r[0] && mx <= r[2] && my >= r[1] && my <= r[3])) continue; // inside an item found meanwhile
          if (tapped.some(([x, y]) => Math.hypot(x - blob.at[0], y - blob.at[1]) < 6)) continue; // tapped before: nothing new there
          if (++probes > maxProbes) break;
          tapped.push(blob.at);
          const r = await this.probeAt(...blob.at);
          if (!r || r.page !== pageNo || items.has(r.id)) continue;
          items.set(r.id, { id: r.id, type: r.type, pt: r.pt }); found++;
          const [a, b] = this.toScreen(r.pt.x, r.pt.y), [e, f] = this.toScreen(r.pt.x + r.pt.w, r.pt.y + r.pt.h); skip.push([a - 2, b - 2, e + 2, f + 2]);
        }
        if (!found) break;
      }
    }
    await this.deselect();
    const expected = await this.counts(pageNo); // after the page was shown: GoodNotes loads page contents lazily
    const list = [...items.values()].sort((a, b) => a.pt.y - b.pt.y || a.pt.x - b.pt.x);
    const images = list.filter(it => it.type === 'image').length;
    const out = { page: pageNo, pageSizePt: [round(pg.width), round(pg.height)], count: list.length, items: list, goodnotesCounts: expected, truncated: probes > maxProbes };
    if (expected?.image != null && images < expected.image) out.warning = `found ${images} of ${expected.image} images`;
    return out;
  }

  async deleteItem(x, y, id) {
    if (!id) fail('the expected item id is required for delete (get it with item_at first)');
    await this.lassoTool(); await this.remove(x, y, id);
    return { deleted: id };
  }

  async moveItem(x, y, dx, dy, id) {
    await this.lassoTool();
    return this.noSnap(async () => {
      const r = await this.measure(x, y, id);
      await this.moveBy(r, dx, dy);
      const n = await this.measure(r.x + r.w / 2 + dx, r.y + r.h / 2 + dy, r.id); await this.p.keyboard.press('Escape');
      return { id: r.id, from: [r.x, r.y], to: [n.x, n.y], pt: n.pt };
    });
  }

  // Move the item at screen (x,y) so its top-left is at page point (leftPt, topPt) on its page.
  async moveItemTo(x, y, id, leftPt, topPt) {
    await this.lassoTool();
    return this.noSnap(async () => {
      let r = await this.measure(x, y, id);
      for (let k = 0; k < 3; k++) {
        const s = await this.scale();
        const dx = leftPt == null ? 0 : (leftPt - r.pt.x) * s, dy = topPt == null ? 0 : (topPt - r.pt.y) * s;
        if (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6) break;
        const c = await this.canvas(), cx = r.x + r.w / 2 + dx, cy = r.y + (r.h || 10) / 2 + dy;
        if (cx < c.x || cx > c.x + c.w || cy < c.y || cy > c.y + c.h) fail('the target position is not in view; use goodnotes_show_area first');
        await this.moveBy(r, dx, dy);
        r = await this.measure(cx, cy, r.id);
      }
      await this.p.keyboard.press('Escape');
      return { id: r.id, pt: r.pt, errorPt: [leftPt == null ? 0 : r.pt.x - leftPt, topPt == null ? 0 : r.pt.y - topPt].map(round) };
    });
  }

  // mode: below | right-of | left-of | replace (relative to the item at screen x,y) | at (page point leftPt,topPt on page).
  async placeImage(file, { mode, x, y, page, leftPt, topPt, widthPt, gapPt = 20, align = 'start', refId } = {}) {
    const modes = ['below', 'right-of', 'left-of', 'replace', 'at'];
    if (!modes.includes(mode)) fail(`unknown mode ${mode} (use ${modes.join(', ')})`);
    if (!this.caps.store || !this.caps.api) return this.placeImageLegacy(file, { mode, x, y, widthPt, gapPt, align, refId });
    const [pw, ph] = imageSize(file), aspect = ph / pw;
    let ref = null, pageNo = page, L, T;
    if (mode !== 'at') {
      await this.lassoTool();
      ref = await this.measure(x, y, refId); await this.p.keyboard.press('Escape');
      pageNo = ref.page;
      if (ref.pt.h == null && (mode === 'below' || align === 'center')) fail('the reference item is cut off at the edge of the view; scroll so it is fully visible (or use goodnotes_show_area)');
    } else {
      if (pageNo == null) pageNo = (await this.pages()).current + 1;
      if (leftPt == null || topPt == null) fail('mode "at" needs left_pt and top_pt (page points)');
    }
    const W = widthPt ?? ref?.pt.w ?? fail('width_pt is required with mode "at"'), H = W * aspect;
    const R = ref?.pt;
    if (mode === 'at') { L = leftPt; T = topPt; }
    if (mode === 'replace') { L = R.x; T = R.y; }
    if (mode === 'below') { T = R.y + R.h + gapPt; L = align === 'center' ? R.x + (R.w - W) / 2 : R.x; }
    if (mode === 'right-of') { L = R.x + R.w + gapPt; T = align === 'center' ? R.y + (R.h - H) / 2 : R.y; }
    if (mode === 'left-of') { L = R.x - gapPt - W; T = align === 'center' ? R.y + (R.h - H) / 2 : R.y; }
    const pg = await this.pageByNumber(pageNo);
    if (L < -0.5 || T < -0.5 || L + W > pg.width + 0.5 || T + H > pg.height + 0.5)
      fail(`the image would not fit on page ${pageNo}: target ${JSON.stringify(rnd({ x: L, y: T, w: W, h: H }))} on a ${round(pg.width)}x${round(pg.height)} pt page`);
    if (mode === 'replace') await this.remove(x, y, ref.id);
    const r = await this.insertImage(file, pageNo, { x: L, y: T, w: W });
    return { ...r, replaced: mode === 'replace' ? ref.id : undefined, ref: ref?.id, target: rnd({ x: L, y: T, w: W, h: H }) };
  }

  async placeImageLegacy(file, { mode, x, y, widthPt, gapPt, align, refId }) {
    if (mode === 'at') fail('mode "at" needs GoodNotes internals that were not found');
    const [pw, ph] = imageSize(file);
    const s = await this.scale(), aspect = ph / pw, gap = gapPt * s;
    await this.lassoTool();
    const ref = await this.measure(x, y, refId); await this.p.keyboard.press('Escape'); await this.sleep(300);
    const tw = widthPt ? widthPt * s : ref.w, th = tw * aspect;
    let tx, ty;
    if (mode === 'replace') { tx = ref.x; ty = ref.y; }
    if (mode === 'below') { ty = ref.y + ref.h + gap; tx = align === 'center' ? ref.x + (ref.w - tw) / 2 : ref.x; }
    if (mode === 'right-of') { tx = ref.x + ref.w + gap; ty = align === 'center' ? ref.y + (ref.h - th) / 2 : ref.y; }
    if (mode === 'left-of') { tx = ref.x - gap - tw; ty = align === 'center' ? ref.y + (ref.h - th) / 2 : ref.y; }
    if (mode === 'replace') await this.remove(x, y, ref.id);
    const n = await this.insertViaToolbar(file);
    const r = await this.fit(n.cx, n.cy, n.id, tx, ty, tw);
    return { id: n.id, legacy: true, got: [r.x, r.y, r.w], widthPt: round(r.w / s) };
  }

  // Place a slide following a row layout: "append" = right of the last item of the page's last row, vertically
  // centred on it; "new_row" = below the last row, at its left edge. A heading-only last row (thin images)
  // always starts a new row under the heading. Falls back to a new row when the image would not fit.
  async placeInLayout(file, { page, layout = 'append', widthPt, gapPt = 20, rowGapPt, items } = {}) {
    const pageNo = page ?? (await this.pages()).current + 1;
    const pg = await this.pageByNumber(pageNo);
    const list = (items || (await this.listItems(pageNo)).items).filter(i => i.type === 'image' && i.pt.h != null);
    const [pw, ph] = imageSize(file), aspect = ph / pw;
    const margin = 36;
    if (!list.length) {
      const W = widthPt ?? Math.min(320, pg.width - 2 * margin);
      return { layout: 'first', ...(await this.insertImage(file, pageNo, { x: margin, y: margin, w: W })) };
    }
    // rows: group by vertical overlap of centres
    const sorted = [...list].sort((a, b) => a.pt.y - b.pt.y), rows = [];
    for (const it of sorted) {
      const c = it.pt.y + it.pt.h / 2, row = rows.find(r => c >= r.top && c <= r.bottom);
      if (row) { row.items.push(it); row.top = Math.min(row.top, it.pt.y); row.bottom = Math.max(row.bottom, it.pt.y + it.pt.h); }
      else rows.push({ items: [it], top: it.pt.y, bottom: it.pt.y + it.pt.h });
    }
    const last = rows.sort((a, b) => a.bottom - b.bottom).at(-1);
    last.items.sort((a, b) => a.pt.x - b.pt.x);
    const heading = last.items.every(i => i.pt.w / i.pt.h > 8);
    const lastItem = last.items.at(-1), content = list.filter(i => i.pt.w / i.pt.h <= 8);
    const W = widthPt ?? (heading ? (content.at(-1)?.pt.w ?? 320) : lastItem.pt.w), H = W * aspect;
    const rg = rowGapPt ?? gapPt;
    let mode = heading ? 'new_row' : layout, L, T;
    if (mode === 'append') {
      L = lastItem.pt.x + lastItem.pt.w + gapPt; T = lastItem.pt.y + (lastItem.pt.h - H) / 2;
      if (L + W > pg.width - 4) mode = 'new_row';
    }
    if (mode === 'new_row') { L = last.items[0].pt.x; T = last.bottom + rg; }
    if (T + H > pg.height) fail(`no room left on page ${pageNo} (the new row would end at ${round(T + H)} pt of ${round(pg.height)}); add a page first`);
    if (T < 0) T = 0;
    const r = await this.insertImage(file, pageNo, { x: L, y: T, w: W });
    return { layout: mode, after: mode === 'append' ? lastItem.id : undefined, rowStart: mode === 'new_row' ? last.items[0].id : undefined, ...r };
  }

  async fitItem(x, y, id, left, top, widthPt) {
    if (!id) fail('the expected item id is required');
    await this.lassoTool();
    const r = await this.fit(x, y, id, left, top, widthPt * (await this.scale()));
    return { id, got: [r.x, r.y, r.w], pt: r.pt };
  }

  // Lasso everything inside a screen rectangle and drag it by (dx,dy). (gx,gy) must lie on a selected item.
  async moveArea([x1, y1, x2, y2], dx, dy, [gx, gy], { dryRun = false } = {}) {
    await this.lassoTool(); await this.deselect();
    await this.p.evaluate(() => { window.__gnMenu = null; });
    const m = this.p.mouse;
    const pts = [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1 + 2]]; // the stroke must START on the page, or it is ignored
    await m.move(...pts[0]); await m.down();
    for (let i = 1; i < pts.length; i++) for (let k = 1; k <= 60; k++) {
      await m.move(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k / 60, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k / 60); await this.sleep(12);
    }
    await this.sleep(150); await m.up(); await this.sleep(800);
    const n = await this.p.evaluate(() => window.__gnMenu?.itemIds?.length || 0);
    if (!n) fail('the lasso selected nothing (does the rectangle start on the page?)');
    if (dryRun) { await this.deselect(); return { selected: n }; }
    return this.noSnap(async () => {
      const ox = Math.abs(dx) < 12 && Math.abs(dy) < 12 ? 30 : 0; // go past the target and come back, so small moves register
      await m.move(gx, gy); await m.down(); await this.sleep(150);
      for (let k = 1; k <= 20; k++) { await m.move(gx + (dx + ox) * k / 20, gy + (dy + ox) * k / 20); await this.sleep(15); }
      for (let k = 1; k <= 10; k++) { await m.move(gx + dx + ox - ox * k / 10, gy + dy + ox - ox * k / 10); await this.sleep(15); }
      await this.sleep(200); await m.up(); await this.sleep(900); await this.deselect();
      return { selected: n, movedBy: [dx, dy] };
    });
  }

  // Centre the item at (x,y) on the reference item at (rx,ry) along an axis ('y' = vertical centres match).
  async align(x, y, rx, ry, { axis = 'y', id } = {}) {
    await this.lassoTool();
    const ref = await this.measure(rx, ry); await this.p.keyboard.press('Escape');
    if (ref.clipped) fail('the reference item is clipped; scroll or zoom first');
    return this.noSnap(async () => {
      const r = await this.measure(x, y, id);
      if (r.clipped) fail('the item is clipped; scroll or zoom first');
      const c = (o, a) => (a === 'y' ? o.y + o.h / 2 : o.x + o.w / 2);
      const d = c(ref, axis) - c(r, axis);
      const [dx, dy] = axis === 'y' ? [0, d] : [d, 0];
      if (Math.abs(d) > 0.6) await this.moveBy(r, dx, dy);
      const n = await this.measure(r.x + r.w / 2 + dx, r.y + r.h / 2 + dy, r.id); await this.p.keyboard.press('Escape');
      return { id: r.id, ref: ref.id, axis, movedPx: round(d), remainingOffsetPx: round(c(ref, axis) - c(n, axis)) };
    });
  }

  async undo(steps = 1) {
    this.need('api');
    const d = await this.doc();
    for (let i = 0; i < steps; i++) {
      if (!(await this.pages()).canUndo) break;
      await this.p.evaluate(d => window.__gnApi.undo(d), d); await this.sleep(600);
    }
    const { canUndo, canRedo } = await this.pages();
    return { canUndo, canRedo };
  }

  async redo(steps = 1) {
    this.need('api');
    const d = await this.doc();
    for (let i = 0; i < steps; i++) {
      if (!(await this.pages()).canRedo) break;
      await this.p.evaluate(d => window.__gnApi.redo(d), d); await this.sleep(600);
    }
    const { canUndo, canRedo } = await this.pages();
    return { canUndo, canRedo };
  }

  // Full-text search over handwriting and PDF text (images are not searchable), without opening the search UI.
  async search(query) {
    const d = await this.doc();
    const r = await this.p.evaluate(async ([q, d]) => {
      const res = await window.goodNotesWasmApi.editor.search(q, d);
      const S = window.__gnStore?.getState(), pages = S?.editor.byDocumentId[d]?.document?.pages || [];
      return { total: (res.numberOfHandwrittenMatches || 0) + (res.numberOfPdfMatches || 0), matches: (res.matches || []).map(m => ({ ...m, page: m.pageIndex != null ? m.pageIndex + 1 : pages.findIndex(p => p.id.toLowerCase() === String(m.pageId || '').toLowerCase()) + 1 || undefined })) };
    }, [query, d]);
    return { query, ...r };
  }

  // Recognised handwriting (with page-point rectangles) and PDF text, per page.
  async readText(pageNo) {
    const d = await this.doc();
    return this.p.evaluate(async ([d, n]) => {
      const all = await window.goodNotesWasmApi.editor.extractAllText(d);
      const pages = window.__gnStore?.getState().editor.byDocumentId[d]?.document?.pages || [];
      const out = pages.map((p, i) => {
        const t = all[p.id] || all[p.id.toUpperCase()] || {};
        return { page: i + 1, pdfText: t.pdfTextNotes || '', handwriting: (t.handwrittenNotesWithRect || []).map(h => ({ text: h.content, rect: h.rect && Object.fromEntries(Object.entries(h.rect).map(([k, v]) => [k, Math.round(v * 10) / 10])) })) };
      });
      return n ? out.filter(p => p.page === n) : out;
    }, [d, pageNo || 0]);
  }

  // Thumbnails of whole pages, tiled into one image. Zooms out temporarily, then returns to the top of the
  // page that was current before.
  async overview(pageNos, { thumbWidth = 360, perRow = 4 } = {}) {
    this.need('api');
    const d = await this.doc(), info = await this.pages(), s0 = await this.scale(), cur = info.current + 1;
    const list = pageNos?.length ? pageNos : info.pages.map((_, i) => i + 1);
    const thumbs = [];
    try {
      for (const n of list) {
        const pg = await this.pageByNumber(n), c = await this.canvas();
        const fit = Math.min((c.w - 30) / pg.width, (c.h - 30) / pg.height);
        await this.p.evaluate(([d, f]) => window.__gnApi.setDocumentScale(d, f), [d, fit]); await this.sleep(500);
        await this.showRect(n, { x: 0, y: 0, w: pg.width, h: pg.height });
        await this.sleep(1500); await this.settle(4000); // images are re-rendered for the new zoom level after a moment
        const [x0, y0] = this.toScreen(0, 0), [x1, y1] = this.toScreen(pg.width, pg.height);
        thumbs.push({ n, png: cropScale(await this.shot(), [x0, y0, x1, y1], thumbWidth) });
      }
    } finally {
      await this.p.evaluate(([d, f]) => window.__gnApi.setDocumentScale(d, f), [d, s0]).catch(() => {});
      await this.sleep(500); await this.showPageTop(cur).catch(() => {});
    }
    const gut = 16, label = 0, cols = Math.min(perRow, thumbs.length), rowsN = Math.ceil(thumbs.length / cols);
    const cellW = Math.max(...thumbs.map(t => t.png.width)), cellH = Math.max(...thumbs.map(t => t.png.height));
    const out = new PNG({ width: cols * cellW + (cols + 1) * gut, height: rowsN * (cellH + label) + (rowsN + 1) * gut });
    out.data.fill(0xd8);
    thumbs.forEach((t, k) => {
      const ox = gut + (k % cols) * (cellW + gut), oy = gut + Math.floor(k / cols) * (cellH + label + gut);
      PNG.bitblt(t.png, out, 0, 0, t.png.width, t.png.height, ox, oy);
    });
    return { pages: thumbs.map(t => t.n), layout: `${cols} per row, in page order`, png: PNG.sync.write(out) };
  }

  // GoodNotes' own built-in tools (add_page, delete_page, duplicate_page, move_page, search_content, ...).
  nativeTools() { return this.p.evaluate(() => Object.values(window.__gnTools || {}).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))); }

  async native(name, args = {}) {
    this.need('tools');
    const r = await this.p.evaluate(async ([n, a]) => {
      const t = window.__gnTools[n]; if (!t) return { error: `unknown GoodNotes tool ${n}` };
      const out = await t.execute(a, {});
      return { text: (out.content || []).map(c => c.text).filter(Boolean).join('\n') };
    }, [name, args]);
    if (r.error) fail(r.error);
    let parsed; try { parsed = JSON.parse(r.text); } catch { parsed = r.text; }
    if (parsed?.success === false) fail(parsed.error || `GoodNotes tool ${name} failed`);
    return parsed;
  }

  async addPage(position = 'after_current') { return this.native('add_page', { position }); }

  // A text box whose top-left corner is exactly at (leftPt, topPt) on the page. Uses GoodNotes' text tool: a
  // click creates a box whose corner is a fixed offset up-left of the click (learned from the boxes made).
  // Lines are separated by "\n". The font is GoodNotes' default (24 pt).
  async addText(pageNo, leftPt, topPt, text) {
    this.need('api');
    if (!text) fail('text is empty');
    const pg = await this.pageByNumber(pageNo);
    if (leftPt < 0 || topPt < 0 || leftPt > pg.width - 20 || topPt > pg.height - 20) fail(`position ${leftPt},${topPt} is outside page ${pageNo}`);
    await this.lassoTool();
    await this.showRect(pageNo, { x: leftPt - 40, y: topPt - 40, w: 500, h: 240 });
    try {
      for (let attempt = 0; ; attempt++) {
        await this.selectTool('text');
        await this.p.evaluate(() => { window.__gnMenu = null; });
        const click = [leftPt + this.textOffset, topPt + this.textOffset];
        await this.p.mouse.click(...this.toScreen(...click)); await this.sleep(800);
        if (!(await this.p.evaluate(() => document.activeElement?.isContentEditable))) fail('no text box opened at that position (is there an item?)');
        await this.p.keyboard.type(String(text), { delay: 10 }); await this.sleep(300);
        await this.p.keyboard.press('Escape');
        const m = await this.p.waitForFunction(() => window.__gnMenu?.anchor && window.__gnMenu, null, { timeout: 3000 }).then(h => h.jsonValue()).catch(() => null);
        if (!m) fail('the text box was not created');
        const a = m.anchor; // text boxes report their real height (no menu padding)
        const pt = rnd({ x: a.center.x - a.size.width / 2, y: a.center.y - a.size.height / 2, w: a.size.width, h: a.size.height });
        const err = Math.max(Math.abs(pt.x - leftPt), Math.abs(pt.y - topPt));
        // learn the click offset from this box; if it was off, undo it and make it again
        this.textOffset = ((click[0] - pt.x) + (click[1] - pt.y)) / 2;
        if (err <= 1 || attempt >= 1) return { id: m.itemIds[0], page: pageNo, pt, errorPt: round(err), attempts: attempt + 1 };
        // remove the misplaced box (still selected): Backspace, checked with GoodNotes' text-box count
        const boxes = async () => (await this.counts(pageNo))?.textbox ?? 0, n = await boxes();
        await this.blur(); await this.p.keyboard.press('Backspace'); await this.sleep(500);
        if (await boxes() >= n) { await this.selectTool('lasso'); await this.undo(1); await this.sleep(300); }
        if (await boxes() >= n) fail(`a text box was created ${round(err)} pt off target and could not be removed (id ${m.itemIds[0]})`);
        await this.showRect(pageNo, { x: leftPt - 40, y: topPt - 40, w: 500, h: 240 });
      }
    } finally {
      await this.lassoTool(); await this.deselect();
    }
  }
}
