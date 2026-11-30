#!/usr/bin/env node
// goodnotes-web-mcp: MCP server + command-line interface for editing GoodNotes Web.
const HELP = `goodnotes-web-mcp <command>

  (no command) | serve        run the MCP server on stdio
  login [url]                 open a browser window once to sign in to GoodNotes (login is saved)

Editing from the command line (same operations as the MCP tools).
Screen points (x,y) are CSS px of the current view; page points (pt) are measured from the page's top-left.
  status
  open <url> [--out f.png]
  page <n> [--out f.png]                       show page n from its top
  show <page> <x,y,w,h> [--out f.png]          centre a page rectangle (pt) in the view
  view [--scroll dy] [--scrollx dx] [--zoom steps] [--at x,y] [--out f.png]
  at <x,y>                                     id, type, page and rectangles of the item there
  list [page]                                  every item on a page with its page rectangle
  place <image> --at page,left,top --width pt
  place <image> --below x,y | --right-of x,y | --left-of x,y | --replace x,y
                [--width pt] [--gap pt] [--align start|center] [--id refId] [--out f.png]
  layout <image> [--page n] [--new-row] [--width pt] [--gap pt] [--row-gap pt]
  move <x,y> --by dx,dy | --to left,top (pt) [--id id]
  move-area <x1,y1,x2,y2> --by dx,dy --grab x,y [--dry]
  align <x,y> --to x,y [--axis x|y] [--id id]
  resize <x,y> --id id --left-top x,y --width pt
  delete <x,y> --id id
  undo [steps] | redo [steps]
  search <text> | text [page]
  label <page,left,top> <text...>              text box with its top-left at a page position (pt)
  overview [pages...] --out f.png
  add-page [after_current|before_current|after_last]
  native [name] [json-args]                    GoodNotes' own built-in tools (no name: list them)

Environment: GOODNOTES_URL, GOODNOTES_CDP_URL, GOODNOTES_PROFILE_DIR, GOODNOTES_HEADLESS=0, GOODNOTES_DOCUMENT_ID
Note: the CLI starts and stops its own headless browser per command unless GOODNOTES_CDP_URL is set,
so for multi-step work either use the MCP server or attach to a running Chrome.`;

const argv = process.argv.slice(2);
const cmd = argv.shift() || 'serve';
const opt = {}, pos = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
  else pos.push(argv[i]);
}
const nums = s => String(s).split(',').map(Number);

if (cmd === 'serve') {
  const { startServer } = await import('./server.js');
  await startServer();
} else if (cmd === 'login') {
  const { login, profileDir } = await import('./browser.js');
  console.error(`Opening a browser with profile ${profileDir()}. Sign in to GoodNotes, then close the window.`);
  await login(pos[0]);
  console.error('Saved.');
} else if (cmd === 'help' || opt.help) {
  console.log(HELP);
} else {
  const { Session } = await import('./browser.js');
  const { writeFileSync } = await import('node:fs');
  const session = new Session();
  const shot = async ed => { if (opt.out) writeFileSync(opt.out, await ed.screenshot()); };
  const after = async (ed, r) => { await shot(ed); return r; };
  try {
    const result = await session.run(async ed => {
      if (cmd !== 'open') await ed.prepare();
      switch (cmd) {
        case 'status': return ed.status();
        case 'open': return after(ed, await ed.open(pos[0]));
        case 'page': return after(ed, await ed.goToPage(Number(pos[0])));
        case 'show': { const [x, y, w, h] = nums(pos[1]); return after(ed, await ed.showArea(Number(pos[0]), x, y, w, h)); }
        case 'view': return after(ed, await ed.view({ scrollX: Number(opt.scrollx || 0), scrollY: Number(opt.scroll || 0), zoomSteps: Number(opt.zoom || 0), at: opt.at ? nums(opt.at) : undefined }));
        case 'at': return ed.itemAt(...nums(pos[0]));
        case 'list': return ed.listItems(pos[0] ? Number(pos[0]) : (await ed.pages()).current + 1);
        case 'place': {
          const width = opt.width ? Number(opt.width) : undefined, gapPt = Number(opt.gap ?? 20);
          if (opt.at) { const [page, left, top] = nums(opt.at); return after(ed, await ed.placeImage(pos[0], { mode: 'at', page, leftPt: left, topPt: top, widthPt: width })); }
          const mode = ['below', 'right-of', 'left-of', 'replace'].find(k => opt[k]);
          if (!mode) throw new Error('need one of --at/--below/--right-of/--left-of/--replace');
          const [x, y] = nums(opt[mode]);
          return after(ed, await ed.placeImage(pos[0], { mode, x, y, widthPt: width, gapPt, align: opt.align, refId: opt.id }));
        }
        case 'layout': return after(ed, await ed.placeInLayout(pos[0], { page: opt.page ? Number(opt.page) : undefined, layout: opt['new-row'] ? 'new_row' : 'append', widthPt: opt.width ? Number(opt.width) : undefined, gapPt: Number(opt.gap ?? 20), rowGapPt: opt['row-gap'] ? Number(opt['row-gap']) : undefined }));
        case 'move': {
          if (opt.to) { const [l, t] = nums(opt.to); return ed.moveItemTo(...nums(pos[0]), opt.id, Number.isNaN(l) ? undefined : l, Number.isNaN(t) ? undefined : t); }
          const [dx, dy] = nums(opt.by); return ed.moveItem(...nums(pos[0]), dx, dy, opt.id);
        }
        case 'move-area': { const [dx, dy] = nums(opt.by); return ed.moveArea(nums(pos[0]), dx, dy, nums(opt.grab), { dryRun: !!opt.dry }); }
        case 'align': return ed.align(...nums(pos[0]), ...nums(opt.to), { axis: opt.axis || 'y', id: opt.id });
        case 'resize': return ed.fitItem(...nums(pos[0]), opt.id, ...nums(opt['left-top']), Number(opt.width));
        case 'delete': return ed.deleteItem(...nums(pos[0]), opt.id);
        case 'undo': return ed.undo(Number(pos[0] || 1));
        case 'redo': return ed.redo(Number(pos[0] || 1));
        case 'label': { const [pg, l, t] = nums(pos[0]); return ed.addText(pg, l, t, pos.slice(1).join(' ').replace(/\\n/g, '\n')); }
        case 'search': return ed.search(pos.join(' '));
        case 'text': return ed.readText(pos[0] ? Number(pos[0]) : undefined);
        case 'overview': {
          const o = await ed.overview(pos.map(Number));
          if (opt.out) writeFileSync(opt.out, o.png);
          return { pages: o.pages, layout: o.layout, out: opt.out || '(use --out to save the image)' };
        }
        case 'add-page': return ed.addPage(pos[0] || 'after_current');
        case 'native': return pos[0] ? ed.native(pos[0], pos[1] ? JSON.parse(pos[1]) : {}) : (await ed.nativeTools()).map(t => `${t.name}: ${t.description}`);
        default: throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
      }
    });
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, Array.isArray(result) ? 1 : 0));
  } catch (e) {
    console.error('ERROR:', e.message); process.exitCode = 1;
  } finally {
    await session.close();
  }
}
