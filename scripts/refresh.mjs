import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, '115资源汇总.html');
const output = join(root, '_site');
const thumbnailDir = join(output, 'thumbnails');
const CONCURRENCY = 6;
const restricted = new Set([401, 403, 407, 429, 451]);

async function check(url) {
  const signal = AbortSignal.timeout(8000);
  try {
    const reply = await fetch(url, { signal });
    const contentType = reply.headers.get('content-type') || '';
    const canScreenshot = reply.ok && /^(text\/html|application\/xhtml\+xml|image\/)/i.test(contentType);
    await reply.body?.cancel();
    return {
      state: reply.ok ? 'up' : restricted.has(reply.status) ? 'limited' : 'down',
      detail: 'HTTP ' + reply.status,
      canScreenshot,
    };
  } catch (error) {
    const code = error.cause?.code;
    const detail = signal.aborted ? '请求超时'
      : ['ENOTFOUND', 'EAI_AGAIN'].includes(code) ? '域名解析失败'
      : '连接失败';
    return { state: 'down', detail, canScreenshot: false };
  }
}

async function screenshot(browser, url, filename) {
  const context = await browser.newContext({
    viewport: { width: 960, height: 720 },
    acceptDownloads: false,
    locale: 'zh-CN',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    const reply = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 12_000 });
    if (!reply || !reply.ok()) return false;
    await page.waitForLoadState('load', { timeout: 1800 }).catch(() => {});
    const title = await page.title();
    if (/^(just a moment|attention required|access denied|verify you are human)/i.test(title)) return false;
    await page.screenshot({ type: 'jpeg', quality: 72, path: filename, timeout: 4500 });
    return true;
  } catch {
    return false;
  } finally {
    await context.close();
  }
}

const page = await readFile(source, 'utf8');
const data = page.match(/<script id="bookmark-data" type="application\/json">([^]*?)<\/script>/);
if (!data) throw new Error('找不到书签数据');
const { bookmarks } = JSON.parse(data[1]);
const grouped = new Map();
for (const { id, url, web } of bookmarks) {
  if (!web || !Number.isSafeInteger(id)) continue;
  const address = new URL(url);
  if (!['https:', 'http:'].includes(address.protocol) || address.username || address.password) continue;
  if (!grouped.has(url)) grouped.set(url, []);
  grouped.get(url).push(id);
}

await mkdir(thumbnailDir, { recursive: true });
await cp(source, join(output, 'index.html'));
await cp(source, join(output, '115资源汇总.html'));
const targets = [...grouped];
const results = {};
let next = 0;
let screenshotCount = 0;
const browser = await chromium.launch({ chromiumSandbox: true });
try {
  async function worker() {
    while (next < targets.length) {
      const [url, ids] = targets[next++];
      const { state, detail, canScreenshot } = await check(url);
      const checkedAt = new Date().toISOString();
      const first = join(thumbnailDir, ids[0] + '.jpg');
      const thumbnail = canScreenshot && await screenshot(browser, url, first);
      if (thumbnail) {
        for (const id of ids.slice(1)) await cp(first, join(thumbnailDir, id + '.jpg'));
        screenshotCount += ids.length;
      }
      for (const id of ids) results[id] = { state, detail, checkedAt, thumbnail };
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
} finally {
  await browser.close();
}
await writeFile(join(output, 'health.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results }), 'utf8');
console.log('已检测 %d 条书签，生成 %d 张网页缩略图。', Object.keys(results).length, screenshotCount);
