// Browser session: either a headless Chrome we launch ourselves (default), or an existing Chrome we attach to.
//
//   GOODNOTES_CDP_URL      attach to a running Chrome (e.g. http://127.0.0.1:9333) instead of launching one
//   GOODNOTES_PROFILE_DIR  where the login is stored (default ~/.goodnotes-web-mcp/profile)
//   GOODNOTES_URL          document to open when the browser starts (a web.goodnotes.com link)
//   GOODNOTES_HEADLESS     set to 0 to show the managed browser window
//   GOODNOTES_DOCUMENT_ID  force the document id (normally detected automatically)
import { chromium } from 'playwright';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { Editor } from './editor.js';

export const VIEWPORT = { width: 1728, height: 940 };
export const profileDir = () => process.env.GOODNOTES_PROFILE_DIR || path.join(os.homedir(), '.goodnotes-web-mcp', 'profile');

function launchOptions(headless) {
  return {
    headless,
    viewport: headless ? VIEWPORT : null,
    args: headless ? [] : [`--window-size=${VIEWPORT.width},${VIEWPORT.height + 90}`],
    ...(process.env.GOODNOTES_BROWSER_CHANNEL !== 'chromium' ? { channel: 'chrome' } : {}),
  };
}

// One-time interactive login: opens a visible window with the managed profile; the user signs in and closes it.
export async function login(url = 'https://web.goodnotes.com/') {
  mkdirSync(profileDir(), { recursive: true });
  const ctx = await chromium.launchPersistentContext(profileDir(), launchOptions(false));
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(url);
  await new Promise(resolve => ctx.on('close', resolve));
}

export class Session {
  constructor({ idleMs = 10 * 60 * 1000 } = {}) {
    this.idleMs = idleMs;
    this.ctx = null; this.browser = null; this.page = null; this.editor = null; this.timer = null;
    this.queue = Promise.resolve();
  }

  // Run fn(editor) exclusively: the browser has one mouse, so operations must not interleave.
  run(fn) {
    const job = this.queue.then(async () => {
      clearTimeout(this.timer);
      try { return await fn(await this.ensure()); }
      finally { this.timer = setTimeout(() => this.close(), this.idleMs); this.timer.unref?.(); }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  async ensure() {
    if (this.page && !this.page.isClosed()) return this.editor;
    const cdp = process.env.GOODNOTES_CDP_URL;
    if (cdp) {
      this.browser = await chromium.connectOverCDP(cdp);
      const pages = this.browser.contexts().flatMap(c => c.pages());
      this.page = pages.find(p => p.url().includes('goodnotes.com'));
      if (!this.page) throw new Error(`no GoodNotes tab in the Chrome at ${cdp}`);
    } else {
      mkdirSync(profileDir(), { recursive: true });
      const headless = process.env.GOODNOTES_HEADLESS !== '0';
      this.ctx = await chromium.launchPersistentContext(profileDir(), launchOptions(headless))
        .catch(e => { throw new Error(`could not start Chrome with profile ${profileDir()}: ${e.message.split('\n')[0]} (is another Chrome using this profile?)`); });
      this.page = this.ctx.pages()[0] || (await this.ctx.newPage());
      if (!headless) await this.page.setViewportSize(VIEWPORT);
      await this.page.goto(process.env.GOODNOTES_URL || 'https://web.goodnotes.com/');
      if (/login|signin|auth/i.test(this.page.url())) throw new Error('not logged in: run `npx goodnotes-web-mcp login` once and sign in');
    }
    this.editor = new Editor(this.page, { documentId: process.env.GOODNOTES_DOCUMENT_ID });
    if (await this.page.evaluate(() => !!window.goodNotesWasmApi?.editor).catch(() => false)) await this.editor.prepare();
    return this.editor;
  }

  async close() {
    clearTimeout(this.timer);
    const { ctx, browser } = this;
    this.ctx = this.browser = this.page = this.editor = null;
    if (ctx) await ctx.close().catch(() => {});
    if (browser) await browser.close().catch(() => {}); // for CDP this only disconnects; the user's Chrome keeps running
  }
}
