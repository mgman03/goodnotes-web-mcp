// MCP server (stdio) exposing GoodNotes Web editing tools.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { Session } from './browser.js';
import { GoodNotesError } from './editor.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const SCREEN = 'Screen positions are CSS pixels in the latest screenshot (y < 50 is the toolbar).';
const PAGE = 'Page positions are page points from the top-left of the page; pages are numbered from 1.';

export async function startServer() {
  const session = new Session();
  const server = new McpServer(
    { name: 'goodnotes-web-mcp', version: VERSION },
    {
      instructions: [
        'Edits a GoodNotes notebook through GoodNotes Web; changes sync to the user\'s other devices.',
        'Start with goodnotes_status (or goodnotes_open_document), then goodnotes_go_to_page / goodnotes_screenshot to see the page.',
        'To lay out images, prefer goodnotes_place_in_layout (rows of slides) or goodnotes_place_image: they insert in one step at an exact page position and width.',
        'goodnotes_list_items gives every item on a page with page-point rectangles: use it to plan layouts instead of guessing from screenshots.',
        'Item ids guard targeted or destructive operations (expected_id): pass them whenever you have them.',
        'Undo mistakes with goodnotes_undo. Images are not searchable; handwriting is (goodnotes_search, goodnotes_read_text).',
        'Tools that change the view return a screenshot; screen coordinates from older screenshots are stale after that.',
      ].join('\n'),
    },
  );

  const shotResult = async (ed, data) => ({
    content: [
      { type: 'text', text: JSON.stringify(data) },
      { type: 'image', data: (await ed.screenshot()).toString('base64'), mimeType: 'image/png' },
    ],
  });
  const json = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

  // Wrap a handler: serialise access to the browser, make sure the editor hooks are installed, turn errors into tool errors.
  const tool = (name, description, inputSchema, handler, annotations = {}) =>
    server.registerTool(name, { description, inputSchema, annotations }, async args => {
      try {
        return await session.run(async ed => {
          if (name !== 'goodnotes_open_document') await ed.prepare();
          return handler(ed, args);
        });
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: e instanceof GoodNotesError ? e.message : `${e.name}: ${e.message}` }] };
      }
    });

  const absFile = f => { const p = path.resolve(f); if (!existsSync(p)) throw new GoodNotesError(`file not found: ${p}`); return p; };
  const sx = z.number().describe('screen x (CSS px)'), sy = z.number().describe('screen y (CSS px)');
  const page = z.number().int().min(1);

  tool('goodnotes_open_document', 'Open a GoodNotes Web document by URL (e.g. a https://web.goodnotes.com/... link) and return a screenshot.',
    { url: z.string().url() },
    async (ed, { url }) => shotResult(ed, await ed.open(url)), { openWorldHint: true });

  tool('goodnotes_status', 'Open document, current page, page count and size, zoom scale (screen px per page point), undo state.',
    {}, async ed => json(await ed.status()), { readOnlyHint: true });

  tool('goodnotes_screenshot', `Optionally scroll and/or zoom with the mouse wheel, then return a screenshot (after the canvas finished redrawing). ${SCREEN}`,
    {
      scroll_y: z.number().optional().describe('wheel delta; positive scrolls down'),
      scroll_x: z.number().optional(),
      zoom_steps: z.number().int().min(-8).max(8).optional().describe('positive zooms in, negative zooms out'),
      at_x: z.number().optional().describe('zoom/scroll anchor (default: viewport centre)'),
      at_y: z.number().optional(),
    },
    async (ed, a) => shotResult(ed, await ed.view({ scrollX: a.scroll_x || 0, scrollY: a.scroll_y || 0, zoomSteps: a.zoom_steps || 0, at: a.at_x != null && a.at_y != null ? [a.at_x, a.at_y] : undefined })),
    { readOnlyHint: true });

  tool('goodnotes_go_to_page', 'Show page N, scrolled to its top, and return a screenshot.',
    { page }, async (ed, a) => shotResult(ed, await ed.goToPage(a.page)), { readOnlyHint: true });

  tool('goodnotes_show_area', `Scroll so a rectangle of a page is centred in the view, and return a screenshot plus the mapping screen = origin + pagePoint * scale. ${PAGE}`,
    { page, x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() },
    async (ed, a) => shotResult(ed, await ed.showArea(a.page, a.x, a.y, a.width, a.height)), { readOnlyHint: true });

  tool('goodnotes_item_at', `Identify the item at a screen point: id, type (image/other), page, rectangle on screen and in page points. ${SCREEN}`,
    { x: sx, y: sy }, async (ed, { x, y }) => json(await ed.itemAt(x, y)), { readOnlyHint: true });

  tool('goodnotes_list_items', `List the images on a page with id and exact page-point rectangle, sorted top to bottom, plus GoodNotes' own item counts per type (images, pen/highlighter strokes, ...); a warning is added if an image was missed. Text boxes and handwriting on top of images are only counted, not listed. Takes about a second per image. ${PAGE}`,
    { page: page.optional().describe('default: current page') },
    async (ed, a) => json(await ed.listItems(a.page ?? (await ed.pages()).current + 1)), { readOnlyHint: true });

  tool('goodnotes_place_image',
    `Insert a PNG/JPEG at an exact position and width in one step. Modes: "at" = top-left at page point (left_pt, top_pt) of \`page\`; "below" / "right_of" / "left_of" the item at screen point (x,y); "replace" the item at (x,y) (deletes it, keeps its top-left). ${SCREEN} ${PAGE}`,
    {
      file: z.string().describe('path to a .png or .jpg on this machine'),
      mode: z.enum(['at', 'below', 'right_of', 'left_of', 'replace']),
      x: sx.optional(), y: sy.optional(),
      page: page.optional().describe('for mode "at" (default: current page)'),
      left_pt: z.number().optional(), top_pt: z.number().optional(),
      width_pt: z.number().positive().optional().describe('width in page points (default: the reference item\'s width; required for "at")'),
      gap_pt: z.number().min(0).optional().describe('gap to the reference item in page points (default 20)'),
      align: z.enum(['start', 'center']).optional().describe('below/right_of/left_of: align edges (start) or centres (center)'),
      expected_id: z.string().optional().describe('id of the reference item, to make sure the right one is used'),
    },
    async (ed, a) => {
      if (a.mode !== 'at' && (a.x == null || a.y == null)) throw new GoodNotesError(`mode "${a.mode}" needs the reference item's screen point x, y`);
      return shotResult(ed, await ed.placeImage(absFile(a.file), { mode: a.mode.replace('_', '-'), x: a.x, y: a.y, page: a.page, leftPt: a.left_pt, topPt: a.top_pt, widthPt: a.width_pt, gapPt: a.gap_pt ?? 20, align: a.align, refId: a.expected_id }));
    },
    { destructiveHint: true });

  tool('goodnotes_place_in_layout',
    'Insert an image into a row layout of slides on a page: "append" puts it right of the last item of the lowest row, vertically centred on it (or starts a new row if it would not fit); "new_row" puts it below the lowest row, aligned with that row\'s first item. A row holding only a heading (a thin image) is always followed by a new row. Width defaults to the neighbouring slide\'s width. Lists the page first, so it takes a while on busy pages.',
    {
      file: z.string(), page: page.optional().describe('default: current page'),
      layout: z.enum(['append', 'new_row']).optional(),
      width_pt: z.number().positive().optional(), gap_pt: z.number().min(0).optional().describe('gap between slides (default 20)'),
      row_gap_pt: z.number().min(0).optional().describe('gap between rows (default gap_pt)'),
    },
    async (ed, a) => shotResult(ed, await ed.placeInLayout(absFile(a.file), { page: a.page, layout: a.layout || 'append', widthPt: a.width_pt, gapPt: a.gap_pt ?? 20, rowGapPt: a.row_gap_pt })),
    { destructiveHint: true });

  tool('goodnotes_move_item', `Move the item at screen point (x,y): either by (dx,dy) screen pixels, or so its top-left lands on page point (to_left_pt, to_top_pt) (either may be omitted to keep that coordinate). Snapping is switched off while moving. ${SCREEN}`,
    { x: sx, y: sy, dx: z.number().optional(), dy: z.number().optional(), to_left_pt: z.number().optional(), to_top_pt: z.number().optional(), expected_id: z.string().optional() },
    async (ed, a) => shotResult(ed, a.to_left_pt != null || a.to_top_pt != null
      ? await ed.moveItemTo(a.x, a.y, a.expected_id, a.to_left_pt, a.to_top_pt)
      : await ed.moveItem(a.x, a.y, a.dx || 0, a.dy || 0, a.expected_id)));

  tool('goodnotes_move_area',
    `Lasso everything in a screen rectangle (handwriting, highlights and images) and drag it by (dx,dy), e.g. to make room. The rectangle must start on the page; grab_x/grab_y must be a point on an item inside it. ${SCREEN}`,
    {
      x1: sx, y1: sy, x2: sx, y2: sy, dx: z.number(), dy: z.number(), grab_x: sx, grab_y: sy,
      dry_run: z.boolean().optional().describe('only report how many items the lasso selects'),
    },
    async (ed, a) => shotResult(ed, await ed.moveArea([a.x1, a.y1, a.x2, a.y2], a.dx, a.dy, [a.grab_x, a.grab_y], { dryRun: a.dry_run })));

  tool('goodnotes_align', `Centre the item at (x,y) on the reference item at (ref_x,ref_y) along an axis ("y": same vertical centre). ${SCREEN}`,
    { x: sx, y: sy, ref_x: sx, ref_y: sy, axis: z.enum(['x', 'y']).optional(), expected_id: z.string().optional() },
    async (ed, a) => shotResult(ed, await ed.align(a.x, a.y, a.ref_x, a.ref_y, { axis: a.axis || 'y', id: a.expected_id })));

  tool('goodnotes_resize_item', `Resize and move an existing item so its top-left is at screen (left,top) and it is width_pt page points wide. For images it is usually better to delete and re-insert with goodnotes_place_image. ${SCREEN}`,
    { x: sx, y: sy, expected_id: z.string(), left: sx, top: sy, width_pt: z.number().positive() },
    async (ed, a) => shotResult(ed, await ed.fitItem(a.x, a.y, a.expected_id, a.left, a.top, a.width_pt)));

  tool('goodnotes_delete_item', `Delete the item at (x,y). expected_id is required, so only the intended item is deleted. ${SCREEN}`,
    { x: sx, y: sy, expected_id: z.string() },
    async (ed, a) => shotResult(ed, await ed.deleteItem(a.x, a.y, a.expected_id)), { destructiveHint: true });

  tool('goodnotes_undo', 'Undo the last edit(s) in the open document (GoodNotes\' own undo).',
    { steps: z.number().int().min(1).max(20).optional() },
    async (ed, a) => shotResult(ed, await ed.undo(a.steps || 1)));

  tool('goodnotes_redo', 'Redo edit(s) undone with goodnotes_undo.',
    { steps: z.number().int().min(1).max(20).optional() },
    async (ed, a) => shotResult(ed, await ed.redo(a.steps || 1)));

  tool('goodnotes_search', 'Search the open document\'s handwriting and PDF text (images are not searchable). Returns matches with page and rectangle.',
    { query: z.string().min(1) }, async (ed, a) => json(await ed.search(a.query)), { readOnlyHint: true });

  tool('goodnotes_read_text', 'Recognised handwriting (with page-point rectangles) and PDF text of one page or all pages.',
    { page: page.optional() }, async (ed, a) => json(await ed.readText(a.page)), { readOnlyHint: true });

  tool('goodnotes_page_overview', 'Thumbnails of whole pages (default: all) tiled into one image, to see the layout of the notebook at a glance. Zooms out temporarily, then returns to the top of the current page.',
    { pages: z.array(page).optional() },
    async (ed, a) => {
      const o = await ed.overview(a.pages);
      return { content: [{ type: 'text', text: JSON.stringify({ pages: o.pages, layout: o.layout }) }, { type: 'image', data: o.png.toString('base64'), mimeType: 'image/png' }] };
    }, { readOnlyHint: true });

  tool('goodnotes_add_page', 'Add a page to the open document (GoodNotes\' own add-page).',
    { position: z.enum(['after_current', 'before_current', 'after_last']).optional() },
    async (ed, a) => json(await ed.addPage(a.position || 'after_current')));

  tool('goodnotes_add_text', `Add a text box (a label, caption, note) whose top-left corner is exactly at a page position. Use "\\n" for line breaks. Default GoodNotes font, 24 pt. Returns its id and page rectangle. ${PAGE}`,
    { page: z.number().int().min(1), left_pt: z.number(), top_pt: z.number(), text: z.string().min(1) },
    async (ed, a) => json(await ed.addText(a.page, a.left_pt, a.top_pt, a.text)));

  tool('goodnotes_native_tool',
    'Call one of GoodNotes Web\'s own built-in tools (its WebMCP server), e.g. duplicate_page, move_page, delete_page, add_sticky_note, list_library_items, open_document, create_document. Call without `name` to list them with their input schemas. Some are destructive (delete_page, clear_page, move_to_trash): only use those when the user asked for it.',
    { name: z.string().optional(), args: z.record(z.string(), z.any()).optional() },
    async (ed, a) => json(a.name ? await ed.native(a.name, a.args || {}) : await ed.nativeTools()),
    { destructiveHint: true, openWorldHint: true });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  const shutdown = async () => { await session.close(); process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown); process.stdin.on('close', shutdown);
}
