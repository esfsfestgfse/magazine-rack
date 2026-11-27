import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const target = new URL(process.env.MAGAZINE_RACK_URL || 'https://esfsfestgfse.github.io/magazine-rack/');
const preview = process.env.PROFILE_LOCAL_HTML === '1';
const artifacts = resolve(process.env.PROFILE_ARTIFACT_DIR || 'artifacts/loading-profile');
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
const page = await context.newPage();
if (preview) await page.route(url => url.origin === target.origin && (url.pathname === target.pathname || url.pathname.endsWith('/index.html')), route => route.fulfill({ contentType: 'text/html', path: resolve('apps/web/index.html') }));
const started = Date.now();
const pending = new Map();
const completed = [];
const failures = [];
const samples = [];
let imageRequests = 0;
let catalogRequests = 0;
const label = value => {
  const url = new URL(value);
  return url.origin + url.pathname + (url.searchParams.has('shelf') ? '?shelf=' + url.searchParams.get('shelf') : '');
};
page.on('request', request => {
  if (request.resourceType() === 'image') imageRequests++;
  if (new URL(request.url()).pathname === '/api/catalog') catalogRequests++;
  pending.set(request, { url: label(request.url()), type: request.resourceType(), start: Date.now() - started });
});
page.on('requestfinished', async request => {
  const entry = pending.get(request);
  pending.delete(request);
  if (!entry) return;
  const response = await request.response();
  completed.push({ ...entry, ms: Date.now() - started - entry.start, status: response?.status(), bytes: Number(await response?.headerValue('content-length')) || 0 });
});
page.on('requestfailed', request => { failures.push({ ...pending.get(request), error: request.failure()?.errorText }); pending.delete(request); });
try {
  await mkdir(artifacts, { recursive: true });
  await page.goto(target.href, { waitUntil: 'domcontentloaded' });
  for (const at of [1000, 3000, 6000, 12000, 25000]) {
    await page.waitForTimeout(Math.max(0, at - (Date.now() - started)));
    const ui = await page.evaluate(() => ({
      cards: document.querySelectorAll('#shelves .cover-card[data-item-id]').length,
      populated: [...document.querySelectorAll('#shelves .shelf')].filter(el => el.querySelector('.cover-card[data-item-id]')).length,
      images: [...document.querySelectorAll('#shelves img')].filter(el => el.complete && el.naturalWidth > 80).length,
      visible: [...document.querySelectorAll('#shelves img')].filter(el => { const r = el.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0 && r.left < innerWidth && r.right > 0; }).map(el => ({ loaded: el.complete && el.naturalWidth > 80, shelf: el.closest('.shelf').id })),
      paints: performance.getEntriesByType('paint').map(e => ({ name: e.name, ms: e.startTime })),
      shelves: typeof shelfState === 'undefined' ? [] : Object.entries(shelfState).filter(([, state]) => state.loading).map(([id]) => id)
    }));
    const sample = { elapsed: Date.now() - started, pending: pending.size, requests: completed.length, imageRequests, catalogRequests, ...ui };
    samples.push(sample);
    console.log(JSON.stringify({ ...sample, visible: { count: ui.visible.length, loaded: ui.visible.filter(img => img.loaded).length } }));
    if (at === 3000) await page.locator('#shelf-manga').scrollIntoViewIfNeeded();
  }
  await page.screenshot({ path: resolve(artifacts, 'desktop.png') });
  const beforeReload = catalogRequests;
  const reloadAt = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);
  const warm = await page.evaluate(() => ({ cards: document.querySelectorAll('#shelves .cover-card[data-item-id]').length, populated: [...document.querySelectorAll('#shelves .shelf')].filter(el => el.querySelector('.cover-card[data-item-id]')).length }));
  warm.elapsed = Date.now() - reloadAt;
  warm.catalogRequests = catalogRequests - beforeReload;
  const report = { target: target.href, preview, samples, warm, slowest: [...completed].sort((a, b) => b.ms - a.ms).slice(0, 12), largest: [...completed].sort((a, b) => b.bytes - a.bytes).slice(0, 5), failures, pending: [...pending.values()] };
  await writeFile(resolve(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ warm, slowest: report.slowest.slice(0, 3), report: resolve(artifacts, 'report.json') }));
} finally { await browser.close(); }
