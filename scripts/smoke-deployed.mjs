import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

// A cache-busting query is not proof of a deployment: verify its marker and HTML.
const target = new URL(process.env.MAGAZINE_RACK_URL || 'https://esfsfestgfse.github.io/magazine-rack/index.html');
const release = process.env.MAGAZINE_RACK_EXPECTED_SHA || process.env.GITHUB_SHA;
const preview = process.env.SMOKE_LOCAL_HTML === '1';
if (release) target.searchParams.set('release', release);
const timeout = Number(process.env.MAGAZINE_RACK_SMOKE_TIMEOUT_MS || 180_000);
assert.ok(Number.isFinite(timeout) && timeout > 0, 'smoke timeout must be positive');
const artifacts = resolve(process.env.SMOKE_ARTIFACT_DIR || 'artifacts/deployed-smoke');
const digest = (body) => createHash('sha256').update(body.toString().replace(/\r\n/g, '\n')).digest('hex');
const expectedHash = digest(await readFile(new URL('../apps/web/index.html', import.meta.url)));
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined, headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, ...(preview ? { serviceWorkers: 'block' } : {}) });
const blockStorageWrites = process.env.SMOKE_BLOCK_STORAGE_WRITES === '1';
if (blockStorageWrites) await context.addInitScript(() => {
  Storage.prototype.setItem = function() { throw new DOMException('Storage quota exhausted', 'QuotaExceededError'); };
});
const page = await context.newPage();
page.setDefaultTimeout(15_000);
if (preview) await page.route(url => url.origin === target.origin && (url.pathname === target.pathname || url.pathname.endsWith('/index.html')), route => route.fulfill({ contentType: 'text/html', path: resolve('apps/web/index.html') }));
const report = { ok: false, targetUrl: target.href, release, blockStorageWrites, stages: [], pageErrors: [], sourceFailures: [], failures: [] };
page.on('response', async response => {
  const url = new URL(response.url());
  if (url.pathname !== '/api/media' || response.ok()) return;
  try { const body = await response.json(); report.sourceFailures.push({ source: url.searchParams.get('source'), status: response.status(), code: body.error }); } catch {}
});
const startupImages = [];
page.on('request', request => { if (request.resourceType() === 'image') startupImages.push(request.url()); });
page.on('pageerror', (error) => report.pageErrors.push(error.message));
await context.tracing.start({ screenshots: true, snapshots: true });

async function waitForRelease() {
  const deadline = Date.now() + timeout;
  let last = '';
  do {
    try {
      if (release) {
        const markerUrl = new URL('release.json', target);
        markerUrl.searchParams.set('release', release);
        const response = await context.request.get(markerUrl.href, { timeout: 15_000, headers: { 'Cache-Control': 'no-cache' } });
        assert.ok(response.ok(), `release marker returned HTTP ${response.status()}`);
        const marker = await response.json();
        assert.equal(marker.sha, release, 'deployed marker is for another revision');
        assert.equal(marker.entrypoint, 'index.html');
        assert.equal(marker.sha256, expectedHash, 'marker differs from checked-out standalone HTML');
      }
      // Poll only the shell while Pages propagates, avoiding repeated provider fan-out.
      const response = await context.request.get(target.href, { timeout: 15_000, headers: { 'Cache-Control': 'no-cache' } });
      assert.ok(response.ok(), `standalone document returned HTTP ${response.status()}`);
      assert.equal(digest(await response.body()), expectedHash, 'deployed HTML differs from checked-out standalone HTML');
      return;
    } catch (error) {
      last = error.message;
      if (Date.now() >= deadline) break;
      await delay(2_000);
    }
  } while (Date.now() < deadline);
  throw new Error(`Release did not propagate: ${last}`);
}

async function navigate() {
  const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  assert.ok(response?.ok(), 'browser did not receive a successful standalone document');
  assert.equal(digest(await response.body()), expectedHash, 'browser loaded a different standalone document');
  assert.equal(await page.locator('script[type="module"][src]').count(), 0, 'release loaded the modular migration shell');
}

async function snapshot() {
  return page.evaluate(() => {
    const today = new Date();
    const targetDay = `${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    return [...document.querySelectorAll('#shelves > .shelf')].map((element) => {
      const id = element.id.replace(/^shelf-/, '');
      const state = shelfState[id] || {};
      const shelf = SHELVES.find((entry) => entry.id === id);
      const docs = state.docs || [];
      const cards = [...element.querySelectorAll('.cover-card[data-item-id]')];
      const identities = cards.map((card) => card.dataset.itemId);
      const issueKeys = cards.map((card) => card.dataset.issueKey);
      const duplicates = (keys) => [...new Set(keys.filter((key, index) => key && keys.indexOf(key) !== index))];
      const newspapers = docs.filter((doc) => shelf?.newspaperOnly || isNewspaperDocument(doc));
      const offDate = newspapers.filter((doc) => {
        // An on-date title must not mask an authoritative wrong issue date.
        const day = recordMonthDay(doc.issueDate) || recordMonthDay(doc.date) || recordMonthDay(doc.title) || recordMonthDay(doc.identifier);
        return !day || day !== targetDay;
      }).map((doc) => ({ id: doc.identifier, issueDate: doc.issueDate || doc.date, title: doc.title }));
      return {
        id, cards: cards.length, rendered: element.querySelectorAll('.cover-card .cover-title').length, docs: docs.length,
        loading: Boolean(state.loading || element.querySelector('.shelf-loading')),
        diagnostic: Boolean(element.querySelector('.shelf-empty.shelf-error')),
        duplicateIds: duplicates(identities), duplicateIssues: duplicates(issueKeys),
        missingIds: identities.filter((key) => !key).length, offDate, targetDay, error: state.error || '',
      };
    });
  });
}

async function checkShelves(stage) {
  try {
    await page.waitForFunction(() => {
      const elements = [...document.querySelectorAll('#shelves > .shelf')];
      return elements.length === 52 && elements.every((element) => {
        const state = shelfState[element.id.replace(/^shelf-/, '')];
        return state && state._kicked && !state._hydrated && !state.loading &&
          !element.querySelector('.shelf-loading') &&
          (element.querySelector('.cover-card .cover-title') || element.querySelector('.shelf-empty.shelf-error'));
      });
    }, null, { timeout, polling: 250 });
  } catch (error) {
    report.stages.push({ stage, shelves: await snapshot() });
    throw new Error(`${stage}: shelves did not settle: ${error.message}`);
  }
  const shelves = await snapshot();
  report.stages.push({ stage, shelves });
  assert.equal(shelves.length, 52, `${stage}: expected 52 shelves`);
  assert.equal(new Set(shelves.map((shelf) => shelf.id)).size, 52, `${stage}: duplicate shelf IDs`);
  assert.deepEqual(shelves.slice(-2).map((shelf) => shelf.id), ['adult-mags', 'adult-comics'], `${stage}: restricted shelves must be last`);
  const violations = shelves.filter((shelf) => shelf.loading || (!shelf.cards && !shelf.diagnostic) ||
    shelf.cards !== shelf.docs || shelf.cards !== shelf.rendered || shelf.duplicateIds.length ||
    shelf.duplicateIssues.length || shelf.missingIds || shelf.offDate.length);
  assert.deepEqual(violations, [], `${stage}: invalid shelf contents (see report.json)`);
  assert.ok(shelves.some((shelf) => shelf.cards > 0), `${stage}: every shelf is empty`);
  const emptyCore = shelves.filter(shelf => ['magazine-rack', 'comics', 'manga', 'trains', 'comicbookplus'].includes(shelf.id) && !shelf.cards);
  assert.deepEqual(emptyCore, [], `${stage}: a core shelf is empty`);
}

async function refreshShelf(id) {
  const requests = [];
  const capture = (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/catalog' && url.searchParams.get('shelf') === id && url.searchParams.get('refresh') === '1') requests.push(url.href);
  };
  page.on('request', capture);
  try {
    await page.locator(`#shelf-${id} .shelf-refresh`).click();
    await page.waitForFunction((shelfId) => {
      const button = document.querySelector(`#shelf-${shelfId} .shelf-refresh`);
      return button && !button.disabled && !button.classList.contains('is-refreshing') && !shelfState[shelfId]?.loading;
    }, id, { timeout, polling: 100 });
    assert.ok(requests.length, `${id}: refresh never issued a catalog request with refresh=1`);
    const error = await page.evaluate((shelfId) => shelfState[shelfId]?.error || '', id);
    assert.equal(error, '', `${id}: forced refresh failed: ${error}`);
    report.stages.push({ stage: `forced-refresh-${id}`, requests: requests.length });
  } finally {
    page.off('request', capture);
  }
}

async function checkDesktop() {
  for (const width of [1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: width === 1280 ? 720 : width === 1920 ? 1080 : 1000 });
    await page.keyboard.press('Control+Home');
    await page.waitForFunction(() => document.scrollingElement.scrollTop < 5);
    const layout = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth, viewport: innerWidth,
      sidebar: document.getElementById('desktop-sidebar').getBoundingClientRect().width,
      firstShelfTop: document.getElementById('shelf-manga').getBoundingClientRect().top,
      coverFit: getComputedStyle(document.querySelector('#shelf-manga img')).objectFit
    }));
    assert.ok(layout.width <= width + 2, `desktop document overflows: ${JSON.stringify(layout)}`);
    assert.equal(layout.sidebar, 224);
    assert.ok(layout.firstShelfTop < 500, 'desktop decoration pushes covers below the first screen');
    assert.equal(layout.coverFit, 'contain', 'desktop covers crop the scanned issue');
    await page.screenshot({ path: resolve(artifacts, `desktop-${width}.png`) });
    report.stages.push({ stage: `desktop-${width}`, layout });
  }
  const track = page.locator('#track-manga');
  await page.locator('#shelf-manga [data-shelf-next]').click();
  await page.waitForFunction(() => document.getElementById('track-manga').scrollLeft > 100);
  await page.locator('#shelf-manga [data-shelf-prev]').click();
  await page.waitForFunction(() => document.getElementById('track-manga').scrollLeft < 5);
  const before = await page.evaluate(() => document.scrollingElement.scrollTop);
  const bounds = await track.boundingBox();
  await page.mouse.move(bounds.x + 150, bounds.y + 80);
  await page.mouse.wheel(0, 600);
  await page.waitForFunction(y => document.scrollingElement.scrollTop > y + 100, before);
  await page.locator('#desktop-shelf-search').fill('train');
  assert.equal(await page.locator('#desktop-shelf-list a:visible').count(), 1);
  await page.locator('#desktop-shelf-list a:visible').click();
  await page.waitForFunction(() => Math.abs(document.getElementById('shelf-trains').getBoundingClientRect().top - 100) < 5);
  report.stages.push({ stage: 'desktop-navigation', arrows: true, wheel: true, lowerShelf: 'trains' });
}

async function checkMobile(label) {
  const metrics = await page.evaluate(() => {
    const nav = document.querySelector('.bottom-nav');
    const rect = nav?.getBoundingClientRect();
    const style = nav && getComputedStyle(nav);
    return {
      viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
      bottomNavVisible: Boolean(rect?.width && rect?.height && rect.top < innerHeight && rect.bottom > 0 && style.display !== 'none' && style.visibility !== 'hidden'),
      reader: document.getElementById('reader').classList.contains('open'),
      headerWidth: document.querySelector('.reader-header')?.getBoundingClientRect().width,
      overflowElements: [...document.querySelectorAll('#reader *,#toast,.shelf-header-actions')].filter(el => el.getBoundingClientRect().right > innerWidth + 2 && el.getClientRects().length).slice(0, 12).map(el => ({ name: el.id || el.className, right: el.getBoundingClientRect().right, width: el.getBoundingClientRect().width })),
    };
  });
  report.stages.push({ stage: label, mobile: metrics });
  assert.ok(Math.max(metrics.document, metrics.body) <= metrics.viewport + 2, `${label}: horizontal overflow: ${JSON.stringify(metrics)}`);
  if (!metrics.reader) assert.ok(metrics.bottomNavVisible, `${label}: mobile navigation is not visible`);
  if (metrics.reader) {
    assert.ok(metrics.headerWidth <= metrics.viewport + 2, `${label}: reader header overflows`);
    const overflow = await page.frameLocator('#reader-frame').locator('html').evaluate((html) => ({ width: innerWidth, scroll: html.scrollWidth }));
    assert.ok(overflow.scroll <= overflow.width + 2, `${label}: embedded reader overflows: ${JSON.stringify(overflow)}`);
  }
}

async function exerciseReader() {
  const card = page.locator('#shelf-comicbookplus .cover-card[data-item-id]').first();
  const expected = await card.getAttribute('data-item-id');
  assert.ok(expected, 'Comic Book Plus has no issue to read');
  const title = await card.locator('.cover-title').textContent();
  await card.click();
  assert.equal(await page.locator('#modal.open .detail-title').textContent(), title, 'card selected the wrong detail record');
  await page.locator('#detail-read').click();
  await page.locator('#reader.open').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => String(readerState.doc.identifier || readerState.doc.id)), expected, 'reader opened a different issue');
  const frame = page.frameLocator('#reader-frame');
  async function assertScanAvailable() {
    if (await frame.locator('#page-image').evaluate(img => img.complete && img.naturalWidth > 0)) return;
    const src = await frame.locator('#page-image').getAttribute('src');
    try {
      const response = await context.request.get(src, { timeout: 10_000 });
      const body = await response.json();
      report.sourceFailures.push({ source: 'comicbookplus', status: response.status(), code: body.error });
    } catch (error) { report.sourceFailures.push({ source: 'comicbookplus', code: error.message }); }
    throw new Error(`Live comic scan unavailable: ${JSON.stringify(report.sourceFailures.slice(-3))}`);
  }
  let readingFailure = null;
  let beforeStatus = '';
  let current = 0;
  let total = 0;
  try {
  await frame.locator('#page-image').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const image = document.getElementById('reader-frame').contentDocument?.getElementById('page-image');
    return (image?.complete && image.naturalWidth > 0) || document.getElementById('reader-frame').contentDocument?.querySelector('#page-message.show');
  }, null, { timeout: 30_000 });
  await assertScanAvailable();
  assert.equal(await frame.locator('#page-title').textContent(), title, 'embedded reader selected the wrong title');
  const before = await frame.locator('#page-image').getAttribute('src');
  beforeStatus = await frame.locator('#page-status').textContent();
  [current, total] = beforeStatus.split('/').map(Number);
  assert.ok(total > 1 && current < total, 'selected comic exposes no next scan page');
  await frame.locator('#page-next').click();
  await page.waitForFunction(({ source, next }) => {
    const doc = document.getElementById('reader-frame').contentDocument;
    const image = doc?.getElementById('page-image');
    return doc?.querySelector('#page-message.show') || (image?.getAttribute('src') !== source && image?.complete && image.naturalWidth > 0 &&
      Number(doc.getElementById('page-status').textContent.split('/')[0]) === next);
  }, { source: before, next: current + 1 }, { timeout: 30_000 });
  await assertScanAvailable();
  } catch (error) { readingFailure = error; }
  await checkMobile('mobile-reader-390');
  await page.setViewportSize({ width: 320, height: 740 });
  await checkMobile('mobile-reader-320');
  // Header controls select issues; the embedded control above turns scan pages.
  const direction = await page.locator('#reader-next').isEnabled() ? 1 : -1;
  const nextId = await page.evaluate((delta) => readerState.queue[readerState.queueIndex + delta]?.identifier, direction);
  assert.ok(nextId && nextId !== expected, 'reader has no distinct adjacent issue');
  await page.locator(direction === 1 ? '#reader-next' : '#reader-prev').click();
  await page.waitForFunction((id) => readerState.doc.identifier === id && document.getElementById('reader-frame').getAttribute('srcdoc')?.includes('page-image'), nextId);
  report.stages.push({ stage: 'reader-actions', selected: expected, reading: readingFailure ? 'failed' : 'verified', pageBefore: beforeStatus, pageAfter: readingFailure ? null : `${current + 1} / ${total}`, adjacent: nextId });
  await page.locator('#reader-close').click();
  await page.locator('#reader.open').waitFor({ state: 'hidden' });
  await checkMobile('mobile-browse-320');
  if (readingFailure) throw readingFailure;
}

try {
  await mkdir(artifacts, { recursive: true });
  if (!preview) await waitForRelease();
  await navigate();
  await checkShelves('cold-load');
  assert.ok(startupImages.length <= 80, `startup downloaded ${startupImages.length} images before browsing; distant shelves must not compete with visible covers`);
  await page.locator('#shelf-manga').scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const visible = [...document.querySelectorAll('#shelves img')].filter(img => {
      const rect = img.getBoundingClientRect();
      return rect.top < innerHeight && rect.bottom > 0 && rect.left < innerWidth && rect.right > 0;
    });
    return visible.length >= 4 && visible.every(img => img.complete && img.naturalWidth >= 80);
  }, null, { timeout: 20_000 });
  report.stages.push({ stage: 'visible-covers', startupImageRequests: startupImages.length, loaded: true });
  await page.screenshot({ path: resolve(artifacts, 'desktop-covers.png') });
  await checkDesktop();
  const saved = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('mr:shelf-snapshot:') && JSON.parse(localStorage.getItem(key))?.docs?.length));
  if (blockStorageWrites) assert.equal(saved.length, 0, 'the blocked-storage scenario unexpectedly persisted a snapshot');
  else assert.ok(saved.length > 0, 'cold load did not persist shelf snapshots');
  // Reuse the same context: exercise actual saved issues plus background refresh.
  await page.setViewportSize({ width: 390, height: 844 });
  await navigate();
  await checkShelves(blockStorageWrites ? 'reload-without-writable-storage' : 'cache-restore-and-refresh');
  await refreshShelf('newspapers');
  await refreshShelf('comicbookplus');
  await checkShelves('after-forced-refresh');
  await checkMobile('mobile-browse-390');
  await exerciseReader();
  assert.deepEqual(report.pageErrors, [], 'uncaught browser errors (see report.json)');
  report.ok = true;
} catch (error) {
  report.failures.push(error.stack || error.message);
  process.exitCode = 1;
  await page.screenshot({ path: resolve(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
} finally {
  await context.tracing.stop(report.ok ? {} : { path: resolve(artifacts, 'trace.zip') }).catch(() => {});
  await writeFile(resolve(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, stages: report.stages.map(entry => entry.shelves ? {
    stage: entry.stage,
    shelfCount: entry.shelves.length,
    populated: entry.shelves.filter(shelf => shelf.cards > 0).length,
    cards: entry.shelves.reduce((sum, shelf) => sum + shelf.cards, 0),
    empty: entry.shelves.filter(shelf => !shelf.cards).map(shelf => shelf.id),
    invalid: entry.shelves.filter(shelf => shelf.loading || shelf.offDate.length || shelf.duplicateIds.length || shelf.duplicateIssues.length).map(shelf => shelf.id)
  } : entry) }, null, 2));
  await browser.close();
}
