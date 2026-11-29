// Smoke test (read-only): start the MCP server over stdio, list tools, open a document, and call the
// read-only tools. Usage: GOODNOTES_URL=<your document link> node test/smoke.js [page]
// With a page number it also lists that page's items (slow: a few seconds per item).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { writeFileSync } from 'node:fs';

const url = process.env.GOODNOTES_URL;
if (!url) { console.error('set GOODNOTES_URL to a GoodNotes Web document link'); process.exit(1); }
const client = new Client({ name: 'smoke', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.js', import.meta.url).pathname, 'serve'], env: process.env, stderr: 'inherit' }));
const text = r => r.content.find(c => c.type === 'text')?.text;
const call = async (name, args = {}, png) => {
  const t0 = Date.now(), r = await client.callTool({ name, arguments: args });
  const img = r.content.find(c => c.type === 'image');
  if (png && img) writeFileSync(png, Buffer.from(img.data, 'base64'));
  console.log(`${r.isError ? 'FAIL' : 'ok  '} ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s): ${String(text(r)).slice(0, 300)}${png && img ? ` -> ${png}` : ''}`);
  return r;
};
const { tools } = await client.listTools();
console.log(`${tools.length} tools:`, tools.map(t => t.name).join(', '));
await call('goodnotes_open_document', { url });
await call('goodnotes_status');
await call('goodnotes_go_to_page', { page: 1 }, 'smoke-page1.png');
await call('goodnotes_search', { query: 'the' });
await call('goodnotes_read_text', { page: 1 });
await call('goodnotes_native_tool', {});
await call('goodnotes_page_overview', {}, 'smoke-overview.png');
if (process.argv[2]) await call('goodnotes_list_items', { page: Number(process.argv[2]) });
await client.close();
