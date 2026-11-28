import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

// Exercise the shipped standalone runtime in a real browser. Only the slow,
// external provider boundary is replaced; DOM, snapshots and request state run
// unchanged. These fixtures reproduce reload/refresh regressions without IA.
const webRoot = new URL('../apps/web/', import.meta.url);
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/api/catalog' && new URL(req.url, 'http://localhost').searchParams.get('q') === 'stalled-body') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"items":[');
      setTimeout(() => res.end('],"total":0}'), 1500).unref();
      return;
    }
    const name = path === '/' ? 'index.html' : path.slice(1);
    const body = await readFile(new URL(name, webRoot));
    res.writeHead(200, { 'Content-Type': name.endsWith('.html') ? 'text/html' : name.endsWith('.json') ? 'application/json' : 'text/javascript' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
const failures = [];
let testCount = 0;

async function test(name, run, options = {}) {
  if (process.env.RUNTIME_TEST_FILTER && !name.includes(process.env.RUNTIME_TEST_FILTER)) return;
  testCount++;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const startupErrors = [];
  page.on('pageerror', error => startupErrors.push(error.message));
  if (options.storage) await context.addInitScript(values => {
    Object.entries(values).forEach(([key, value]) => localStorage.setItem(key, value));
  }, options.storage);
  if (options.blockStorage) await context.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Storage is blocked', 'SecurityError'); } });
  });
  if (options.blockWrites) await context.addInitScript(() => {
    Storage.prototype.setItem = function() { throw new DOMException('Storage quota exhausted', 'QuotaExceededError'); };
  });
  await page.route('**/*', async route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    if (route.request().resourceType() === 'image') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#446"/></svg>' });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ response: { docs: [], numFound: 0 }, items: [], total: 0 }) });
  });
  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    assert.deepEqual(startupErrors, [], 'startup must not abort before shelf loading');
    await page.evaluate(() => {
      backgroundShelfToken++;
      if (shelfObserver) shelfObserver.disconnect();
      Object.values(shelfState).forEach(state => {
        state.requestToken++;
        state.controller?.abort();
        state.loading = false;
      });
      window.fixtureDocs = [
        { source: 'ia', identifier: 'nintendo-1', title: 'Nintendo Power #1', date: '1988-07-01', subject: ['magazines'], imagecount: 100, access: 'full' },
        { source: 'ia', identifier: 'nintendo-2', title: 'Nintendo Power #2', date: '1988-09-01', subject: ['magazines'], imagecount: 100, access: 'full' }
      ];
      window.fixtureShelf = SHELVES.find(s => s.id === 'gaming');
      window.originalFetchShelfPage = fetchShelfPage;
      shelfState.gaming = { page: 0, extraQuery: '', queryKey: 'gaming|', total: 0, loading: false, requestToken: 0, controller: null, hasMore: true, seenKeys: {}, docs: [] };
      document.getElementById('track-gaming').innerHTML = '';
      fetchShelfPage = async () => ({ docs: fixtureDocs, numFound: 60 });
    });
    await run(page);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}: ${error.message}`);
  } finally { await context.close(); }
}

try {
  await test('desktop shelf arrows move covers and normal wheel scrolling still moves the page', async page => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(async () => {
      const docs = Array.from({ length: 20 }, (_, i) => ({ ...fixtureDocs[0], identifier: 'nintendo-' + (i + 1), title: 'Nintendo Power #' + (i + 1) }));
      fetchShelfPage = async () => ({ docs, numFound: 20 });
      await loadShelf(fixtureShelf, '', true);
    });
    await page.locator('#shelf-gaming').scrollIntoViewIfNeeded();
    await page.locator('#shelf-gaming [data-shelf-next]').click({ timeout: 1500 });
    await page.waitForFunction(() => document.getElementById('track-gaming').scrollLeft > 100, null, { timeout: 1500 });
    await page.locator('#shelf-gaming [data-shelf-prev]').click();
    await page.waitForFunction(() => document.getElementById('track-gaming').scrollLeft < 5);
    const bounds = await page.locator('#track-gaming').boundingBox();
    const before = await page.evaluate(() => document.scrollingElement.scrollTop);
    await page.mouse.move(bounds.x + 200, Math.min(bounds.y + 80, 900));
    await page.mouse.wheel(0, 600);
    await page.waitForFunction(y => document.scrollingElement.scrollTop > y + 100, before);
    assert.ok(await page.locator('#shelf-gaming [data-shelf-prev]').isDisabled());
  });

  await test('desktop shelf search finds and navigates to a lower rack', async page => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('#desktop-shelf-search').fill('train', { timeout: 1500 });
    assert.equal(await page.locator('#desktop-shelf-list a:visible').count(), 1);
    await page.locator('#desktop-shelf-list a:visible').filter({ hasText: 'Train Magazines' }).click();
    await page.waitForFunction(() => {
      const top = document.getElementById('shelf-trains').getBoundingClientRect().top;
      return top >= 60 && top < 180;
    });
    assert.equal(await page.locator('#desktop-shelf-list a[aria-current="location"]').getAttribute('href'), '#shelf-trains');
  });

  await test('desktop Favorites and Discover reuse the working views and the sidebar hides on phones', async page => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => {
      favorites = [fixtureDocs[0]];
      library = [{ id: 'saved-only', title: 'My saved magazine', status: 'want', source: 'ia', iaId: 'saved-magazine' }];
    });
    await page.locator('[data-desktop-nav="favorites"]').click({ timeout: 1500 });
    assert.equal(await page.locator('#library').evaluate(el => el.classList.contains('active')), true);
    assert.equal(await page.locator('[data-status="favorites"]').evaluate(el => el.classList.contains('active')), true);
    assert.match(await page.locator('#library-grid').innerText(), /Nintendo Power/);
    await page.locator('[data-desktop-nav="library"]').click();
    assert.match(await page.locator('#library-grid').innerText(), /My saved magazine/);
    assert.doesNotMatch(await page.locator('#library-grid').innerText(), /Nintendo Power/);
    await page.locator('.room-primary [data-desktop-nav="discover"]').click();
    assert.equal(await page.locator('#browse').evaluate(el => el.classList.contains('active')), true);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator('#desktop-sidebar').isVisible(), false);
    assert.equal(await page.locator('.bottom-nav').isVisible(), true);
  });

  await test('a short hydrated shelf can load the next page using its arrow', async page => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.evaluate(() => {
      localStorage.setItem(shelfSnapshotKey(fixtureShelf, ''), JSON.stringify({ savedAt: Date.now(), total: 60, docs: fixtureDocs }));
      hydrateShelfSnapshot(fixtureShelf, '');
      fetchShelfPage = async (shelf, page) => ({ docs: fixtureDocs.map((doc, i) => ({ ...doc, identifier: 'nintendo-page-' + page + '-' + i, title: 'Nintendo Power #' + (page * 2 + i) })), numFound: 60 });
    });
    await page.locator('#shelf-gaming [data-shelf-next]').click();
    await page.waitForFunction(() => shelfState.gaming.docs.length === 4);
    assert.ok(await page.locator('#shelf-gaming [data-shelf-next]').isDisabled());
  });

  await test('desktop directory navigation reveals hidden and format-excluded shelves from Saved', async page => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => { prefs.hidden.trains = true; currentFormat = 'paper'; applyRackVisibility(); });
    await page.locator('[data-desktop-nav="library"]').click();
    await page.locator('#desktop-shelf-search').fill('train');
    await page.locator('#desktop-shelf-list a:visible').click();
    await page.waitForFunction(() => document.getElementById('shelf-trains').getBoundingClientRect().top < 180, null, { timeout: 2500 }).catch(async () => { throw new Error(JSON.stringify(await page.evaluate(() => ({ top: document.getElementById('shelf-trains').getBoundingClientRect().top, classes: document.getElementById('shelf-trains').className, format: currentFormat, view: document.querySelector('.view.active')?.id, scroll: document.scrollingElement.scrollTop })))); });
    const result = await page.evaluate(() => ({ view: document.getElementById('browse').classList.contains('active'), hidden: prefs.hidden.trains, matches: shelfMatchesFormat(SHELVES.find(s => s.id === 'trains')), visible: document.getElementById('shelf-trains').getBoundingClientRect().height > 0 }));
    assert.deepEqual(result, { view: true, hidden: false, matches: true, visible: true });
  });

  await test('desktop directory loads a hidden shelf and preserves restricted-last order', async page => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => {
      window.trainLoadCalls = 0;
      fetchShelfPage = async shelf => { if (shelf.id === 'trains') trainLoadCalls++; return { docs: [{ source: 'ia', identifier: 'train-magazine-1', title: 'Trains Magazine #1', subject: ['railroad magazines'], imagecount: 80 }], numFound: 1 }; };
    });
    await page.locator('#desktop-shelf-search').fill('train');
    await page.locator('#desktop-shelf-list a:visible').click();
    await page.waitForFunction(() => trainLoadCalls > 0 && shelfState.trains.docs.length > 0, null, { timeout: 2000 });
    const tail = await page.evaluate(() => [...document.querySelectorAll('#shelves > .shelf:not(.is-hidden-rack):not(.is-filtered-rack)')].slice(-2).map(el => el.id));
    assert.deepEqual(tail, ['shelf-adult-mags', 'shelf-adult-comics']);
  }, { storage: { 'magazine-rack-prefs-v1': '{"wall":false,"hidden":{"trains":true},"pinned":{}}' } });

  await test('desktop and breakpoint layouts keep the document inside the viewport', async page => {
    for (const width of [1099, 1100, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      const result = await page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth, sidebar: getComputedStyle(document.getElementById('desktop-sidebar')).display !== 'none' }));
      assert.ok(result.width <= width + 2, JSON.stringify(result));
      assert.equal(result.sidebar, width >= 1100);
    }
  });

  await test('short desktop windows show the first cover and its access label together', async page => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(async () => {
      fetchShelfPage = async () => ({ docs: [{ source: 'ia', identifier: 'manga-issue-1', title: 'An unusually long Manga series title for the desktop reading room #1', subject: ['manga'], date: '1999-01-01', imagecount: 100 }], numFound: 1 });
      await loadShelf(SHELVES.find(s => s.id === 'manga'), '', true);
      window.scrollTo(0, 0);
    });
    const bottom = await page.locator('#track-manga .desktop-cover-meta').first().evaluate(el => el.getBoundingClientRect().bottom);
    assert.ok(bottom <= 712, `first cover access label is below the short desktop viewport: ${bottom}`);
  });

  await test('an issue can open from the keyboard and PageDown still scrolls after closing it', async page => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => loadShelf(fixtureShelf, '', true));
    await page.locator('#track-gaming .cover-title').first().focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#modal').evaluate(el => el.classList.contains('open')), true);
    await page.locator('#modal-close').click();
    await page.locator('#track-gaming').focus();
    const before = await page.evaluate(() => document.scrollingElement.scrollTop);
    await page.keyboard.press('PageDown');
    await page.waitForFunction(y => document.scrollingElement.scrollTop > y + 100, before);
  });

  await test('keyboard reading returns to the grid and Escape releases page scrolling', async page => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(async () => {
      const shelf = SHELVES.find(s => s.id === 'comicbookplus');
      const doc = { source: 'comicbookplus', identifier: 'comicbookplus:77', title: 'Demo Comics #1', pages: 32, readerKind: 'sequential-images', readable: true, access: 'full', viewerBase: 'https://box01.comicbookplus.com/viewer/aa/aabb' };
      fetchShelfPage = async () => ({ docs: [doc], numFound: 1 });
      await loadShelf(shelf, '', true);
    });
    await page.locator('#shelf-comicbookplus .shelf-see-all').click();
    await page.locator('#issues-grid .cover-title').first().focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('#modal')), true, 'details must receive keyboard focus');
    await page.locator('#detail-read').click();
    await page.frameLocator('#reader-frame').locator('#page-status').waitFor();
    await page.locator('#reader-close').click();
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('#issues-browser.open')), true, 'closing reader must restore visible grid focus');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#issues-browser').evaluate(el => el.classList.contains('open')), false);
    const before = await page.evaluate(() => document.scrollingElement.scrollTop);
    await page.keyboard.press('PageDown');
    await page.waitForFunction(y => document.scrollingElement.scrollTop > y + 100, before);
  });

  for (const [name, options] of [
    ['invalid saved JSON', { storage: { 'magazine-rack-history-v1': '{broken json' } }],
    ['null legacy preferences', { storage: { 'magazine-rack-prefs-v1': 'null' } }],
    ['invalid history entries', { storage: { 'magazine-rack-history-v1': '[null,7,"old"]' } }],
    ['unavailable browser storage', { blockStorage: true }],
    ['a full browser cache', { blockWrites: true }]
  ]) await test('startup survives ' + name, async page => {
    const result = await page.evaluate(async () => {
      await loadShelf(fixtureShelf, '', true);
      return { shelves: document.querySelectorAll('#shelves > .shelf').length, cards: document.querySelectorAll('#track-gaming .cover-card[data-item-id]').length };
    });
    assert.deepEqual(result, { shelves: 52, cards: 2 });
  }, options);

  await test('the catalog deadline covers a response body that stalls after its headers', async page => {
    const result = await page.evaluate(async origin => {
      window.MR_CONFIG.apiBaseUrl = origin;
      FEED_TIMEOUT_MS = 100;
      const result = await Promise.race([
        fetchConnectedShelfPage({ id: 'stalled', query: 'stalled-body' }, 1, '').then(() => 'resolved', () => 'rejected'),
        new Promise(resolve => setTimeout(() => resolve('still waiting'), 700))
      ]);
      return result;
    }, origin);
    assert.equal(result, 'rejected');
  });

  await test('a stalled catalog leaves a retry action instead of a permanent spinner or blank rack', async page => {
    const result = await page.evaluate(async origin => {
      window.MR_CONFIG.apiBaseUrl = origin;
      FEED_TIMEOUT_MS = 100;
      fetchShelfPage = originalFetchShelfPage;
      const outcome = await loadShelf({ ...fixtureShelf, query: 'stalled-body' }, '', true);
      return { reason: outcome.reason, loading: shelfState.gaming.loading, retry: !!document.querySelector('#track-gaming .shelf-retry'), spinner: !!document.querySelector('#track-gaming .shelf-loading') };
    }, origin);
    assert.deepEqual(result, { reason: 'error', loading: false, retry: true, spinner: false });
  });

  await test('offscreen shelves do not download covers until they approach the viewport', async page => {
    const requests = [];
    page.on('request', request => { if (/services\/img\/nintendo-/.test(request.url())) requests.push(request.url()); });
    await page.evaluate(async () => {
      document.getElementById('shelf-gaming').style.marginTop = '20000px';
      await loadShelf(fixtureShelf, '', true);
    });
    await page.waitForTimeout(300);
    assert.equal(requests.length, 0, 'distant cover downloads compete with the visible shelf');
    await page.locator('#shelf-gaming').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll('#track-gaming img')].every(img => img.complete && img.naturalWidth > 80));
    assert.equal(requests.length, 2, 'scrolling must activate both real covers');
  });

  await test('Manga uses the cached Worker without waiting for a stalled secondary feed', async page => {
    const result = await page.evaluate(async () => {
      let workerCalls = 0;
      fetchConnectedShelfPage = async shelf => { workerCalls++; return { docs: [{ source: 'ia', identifier: 'demo-manga', title: 'Demo Manga #1', subject: ['manga'], imagecount: 100 }], numFound: 60 }; };
      fetchShelfPageRaw = async () => new Promise(() => {});
      fetchIaAdvanced = async () => new Promise(() => {});
      const result = await Promise.race([
        fetchMangaAggregatePage(SHELVES.find(s => s.id === 'manga'), 1, '', false),
        new Promise(resolve => setTimeout(() => resolve(null), 300))
      ]);
      return { workerCalls, ids: result?.docs.map(doc => doc.identifier) || [] };
    });
    assert.deepEqual(result, { workerCalls: 1, ids: ['demo-manga'] });
  });

  await test('late Manga feeds enrich the rack and cannot overwrite a newer request', async page => {
    await page.evaluate(async () => {
      fetchShelfPage = originalFetchShelfPage;
      window.finishMangaFeed = null;
      fetchConnectedShelfPage = async () => ({ docs: [{ source: 'ia', identifier: 'fast-manga', title: 'Fast Manga #1', subject: ['manga'], imagecount: 100 }], numFound: 60 });
      fetchShelfPageRaw = async shelf => shelf.source === 'openlibrary' ? new Promise(resolve => { window.finishMangaFeed = resolve; }) : { docs: [], numFound: 0 };
      await loadShelf(SHELVES.find(s => s.id === 'manga'), '', true);
      finishMangaFeed({ docs: [{ source: 'ia', identifier: 'late-manga', title: 'Late Manga #2', subject: ['manga'], imagecount: 100 }], numFound: 60 });
    });
    await page.waitForFunction(() => shelfState.manga.docs.some(doc => doc.identifier === 'late-manga'));
    assert.equal(await page.locator('#track-manga .cover-card[data-item-id]').count(), 2);
    await page.evaluate(async () => {
      await loadShelf(SHELVES.find(s => s.id === 'manga'), 'old query', true);
      const finishOld = finishMangaFeed;
      await loadShelf(SHELVES.find(s => s.id === 'manga'), 'new query', true);
      finishOld({ docs: [{ source: 'ia', identifier: 'obsolete-manga', title: 'Obsolete Manga', subject: ['manga'], imagecount: 100 }], numFound: 60 });
    });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => shelfState.manga.docs.some(doc => doc.identifier === 'obsolete-manga')), false);
  });

  await test('fresh saved shelves render without another automatic provider request', async page => {
    const result = await page.evaluate(async () => {
      const calls = [];
      fetchShelfPage = async shelf => { calls.push(shelf.id); return { docs: [], numFound: 0 }; };
      shelfPriorityList = () => [fixtureShelf];
      localStorage.setItem(shelfSnapshotKey(fixtureShelf, ''), JSON.stringify({ savedAt: Date.now(), total: 60, docs: fixtureDocs }));
      loadAllShelves();
      await new Promise(resolve => setTimeout(resolve, 800));
      backgroundShelfToken++;
      return { calls: calls.filter(id => id === 'gaming').length, cards: document.querySelectorAll('#track-gaming .cover-card[data-item-id]').length, more: !!document.querySelector('#track-gaming [data-loadmore]') };
    });
    assert.deepEqual(result, { calls: 0, cards: 2, more: true });
  });

  await test('restoring an older snapshot removes repeated issues', async page => {
    const count = await page.evaluate(() => {
      localStorage.setItem(shelfSnapshotKey(fixtureShelf, ''), JSON.stringify({ savedAt: Date.now(), total: 60, docs: [fixtureDocs[0], fixtureDocs[0], fixtureDocs[1]] }));
      hydrateShelfSnapshot(fixtureShelf, '');
      return document.querySelectorAll('#track-gaming .cover-card').length;
    });
    assert.equal(count, 2);
  });

  await test('a returning reader can use the last good shelf after a provider outage', async page => {
    const count = await page.evaluate(() => {
      localStorage.setItem(shelfSnapshotKey(fixtureShelf, ''), JSON.stringify({ savedAt: Date.now() - 60 * 24 * 60 * 60 * 1000, total: 60, docs: fixtureDocs }));
      hydrateShelfSnapshot(fixtureShelf, '');
      return document.querySelectorAll('#track-gaming .cover-card').length;
    });
    assert.equal(count, 2);
  });

  await test('refresh replaces a hydrated page without appending duplicate cards', async page => {
    const result = await page.evaluate(async () => {
      localStorage.setItem(shelfSnapshotKey(fixtureShelf, ''), JSON.stringify({ savedAt: Date.now(), total: 60, docs: fixtureDocs }));
      hydrateShelfSnapshot(fixtureShelf, '');
      await loadShelf(fixtureShelf, '', true, true);
      await loadShelf(fixtureShelf, '', true, true);
      return { cards: document.querySelectorAll('#track-gaming .cover-card').length, docs: shelfState.gaming.docs.length };
    });
    assert.deepEqual(result, { cards: 2, docs: 2 });
  });

  await test('a failed refresh preserves cards and restores pagination', async page => {
    const result = await page.evaluate(async () => {
      await loadShelf(fixtureShelf, '', true);
      fetchShelfPage = async () => { throw new Error('Provider HTTP 429'); };
      await loadShelf(fixtureShelf, '', true, true);
      return { cards: document.querySelectorAll('#track-gaming .cover-card').length, more: !!document.querySelector('#track-gaming [data-loadmore]'), loading: shelfState.gaming.loading, total: shelfState.gaming.total };
    });
    assert.deepEqual(result, { cards: 2, more: true, loading: false, total: 60 });
  });

  await test('an empty refresh preserves the last good shelf and reports no update', async page => {
    const result = await page.evaluate(async () => {
      await loadShelf(fixtureShelf, '', true);
      fetchShelfPage = async () => ({ docs: [], numFound: 0 });
      const outcome = await loadShelf(fixtureShelf, '', true, true);
      return { docs: shelfState.gaming.docs.length, cards: document.querySelectorAll('#track-gaming .cover-card').length, ok: outcome?.ok, total: shelfState.gaming.total };
    });
    assert.deepEqual(result, { docs: 2, cards: 2, ok: false, total: 60 });
  });

  await test('newspaper snapshots reject yesterday and retain only the requested day', async page => {
    const result = await page.evaluate(() => {
      const shelf = SHELVES.find(s => s.id === 'newspapers');
      const day = currentNewspaperMonthDay();
      const wrong = day === '01-01' ? '01-02' : '01-01';
      localStorage.setItem(shelfSnapshotKey(shelf, ''), JSON.stringify({ savedAt: Date.now(), total: 100, docs: [
        { source: 'ia', identifier: 'old-paper', title: 'Daily News 1940-' + wrong, date: '1940-' + wrong, imagecount: 8, access: 'full' },
        { source: 'ia', identifier: 'today-paper', title: 'Daily News 1940-' + day, date: '1940-' + day, imagecount: 8, access: 'full' }
      ] }));
      hydrateShelfSnapshot(shelf, '');
      return shelfState.newspapers.docs.map(doc => doc.identifier);
    });
    assert.deepEqual(result, ['today-paper']);
  });

  await test('snapshot round trip retains the sequential reader contract', async page => {
    const result = await page.evaluate(() => {
      const shelf = SHELVES.find(s => s.id === 'comicbookplus');
      const doc = { source: 'comicbookplus', identifier: 'comicbookplus:77', title: 'Demo Comics #1', pages: 32, readerKind: 'sequential-images', readable: true, access: 'full', viewerBase: 'https://box01.comicbookplus.com/viewer/aa/aabb', metadata: { viewerBase: 'https://box01.comicbookplus.com/viewer/aa/aabb', pageCount: 32 } };
      saveShelfSnapshot(shelf, '', { docs: [doc], total: 32 });
      hydrateShelfSnapshot(shelf, '');
      const restored = shelfState.comicbookplus.docs[0];
      return { viewerBase: restored.viewerBase, readerKind: restored.readerKind, readable: restored.readable };
    });
    assert.deepEqual(result, { viewerBase: 'https://box01.comicbookplus.com/viewer/aa/aabb', readerKind: 'sequential-images', readable: true });
  });

  await test('See all opens the issue browser for the clicked shelf', async page => {
    await page.evaluate(() => loadShelf(fixtureShelf, '', true));
    await page.locator('#shelf-gaming .shelf-see-all').click();
    assert.equal(await page.locator('#issues-browser').evaluate(el => el.classList.contains('open')), true);
    assert.equal(await page.locator('#issues-grid .cover-card').count(), 2);
  });

  await test('changing discovery filters cancels an outstanding shelf request', async page => {
    const result = await page.evaluate(async () => {
      let finish;
      fetchShelfPage = async shelf => shelf.id === 'gaming' ? new Promise(resolve => { finish = resolve; }) : { docs: [], numFound: 0 };
      const pending = loadShelf(fixtureShelf, '', true);
      const controller = shelfState.gaming.controller;
      currentSearch = 'new discovery query';
      loadAllShelves();
      const aborted = controller.signal.aborted;
      finish({ docs: fixtureDocs, numFound: 60 });
      const outcome = await pending;
      return { aborted, reason: outcome.reason };
    });
    assert.deepEqual(result, { aborted: true, reason: 'cancelled' });
  });

  await test('the phone reader fits its controls and restores the saved page', async page => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      const doc = { source: 'comicbookplus', identifier: 'comicbookplus:77', title: 'Demo Comics #1', pages: 32, readerKind: 'sequential-images', readable: true, access: 'full', viewerBase: 'https://box01.comicbookplus.com/viewer/aa/aabb' };
      openReader(doc.title, null, null, doc, [doc]);
    });
    const frame = page.frameLocator('#reader-frame');
    await frame.locator('#page-status').waitFor();
    const size = await frame.locator('html').evaluate(el => ({ viewport: window.innerWidth, width: el.scrollWidth }));
    assert.ok(size.width <= size.viewport + 2, `reader overflow: ${size.width}px at ${size.viewport}px`);
    await page.setViewportSize({ width: 320, height: 740 });
    const narrow = await frame.locator('html').evaluate(el => ({ viewport: innerWidth, width: el.scrollWidth }));
    assert.ok(narrow.width <= narrow.viewport + 2, `reader overflow: ${narrow.width}px at ${narrow.viewport}px`);
    await frame.locator('#page-next').click();
    await page.waitForFunction(() => readReaderProgress(readerState.doc)?.page === 2);
    await page.evaluate(() => { const doc = readerState.doc; closeReader(); openReader(doc.title, null, null, doc, [doc]); });
    await page.waitForFunction(() => document.getElementById('reader-frame').contentDocument?.getElementById('page-status')?.textContent === '2 / 31');
    assert.equal(await frame.locator('#page-status').textContent(), '2 / 31');
  });

  await test('phone shelf headers do not create horizontal overflow', async page => {
    await page.setViewportSize({ width: 390, height: 844 });
    const result = await page.evaluate(() => {
      document.querySelectorAll('.shelf-count').forEach(el => { el.textContent = '624,642 available'; });
      return { width: document.body.scrollWidth, viewport: innerWidth, elements: [...document.querySelectorAll('.shelf-header-actions,.shelf-header,.header-row,.hero,.series-hub,.series-feature,.bottom-nav')].map(el => ({ name: el.className, right: el.getBoundingClientRect().right, text: el.textContent.slice(0, 40) })).filter(el => el.right > innerWidth + 2).sort((a, b) => b.right - a.right).slice(0, 8) };
    });
    assert.ok(result.width <= result.viewport + 2, JSON.stringify(result));
  });

  await test('the 320px masthead fits when the condensed display font is unavailable', async page => {
    await page.setViewportSize({ width: 320, height: 740 });
    const result = await page.evaluate(() => {
      document.documentElement.style.setProperty('--display', 'Arial, sans-serif');
      return { width: document.body.scrollWidth, viewport: innerWidth, actions: document.querySelector('.header-actions').getBoundingClientRect().right };
    });
    assert.ok(result.width <= result.viewport + 2, JSON.stringify(result));
  });

  await test('reader recovery messages and long notifications fit a 320px screen', async page => {
    await page.setViewportSize({ width: 320, height: 740 });
    const result = await page.evaluate(() => {
      showToast('Showing saved issues · Comic Book Plus / long series name');
      const doc = { source: 'comicbookplus', identifier: 'comicbookplus:77', title: 'Demo Comics #1', pages: 32, readerKind: 'sequential-images', readable: true, access: 'full', viewerBase: 'https://box01.comicbookplus.com/viewer/aa/aabb' };
      openReader(doc.title, null, null, doc, [doc]);
      setReaderStatus('averylongunbrokenprovideridentifierthatshouldnotpushthereaderoutsideitsviewport');
      return { width: document.body.scrollWidth, viewport: innerWidth, overflow: [...document.querySelectorAll('#reader *,#toast')].filter(el => el.getBoundingClientRect().right > innerWidth + 2).map(el => ({ name: el.id || el.className, right: el.getBoundingClientRect().right })) };
    });
    assert.ok(result.width <= result.viewport + 2, JSON.stringify(result));
  });

  await test('provider issue metadata reaches the shelf without losing taxonomy or dates', async page => {
    await page.route('**/api/catalog?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ total: 1, items: [{ id: 'archive:nintendo-7', source: 'archive', title: 'Nintendo Power', year: '1988', series: 'Nintendo Power', issue: '7', volume: '2', sourceUrl: 'https://archive.org/details/nintendo-7', readerUrl: 'https://archive.org/stream/nintendo-7', readable: true, access: 'full', readerKind: 'ia-bookreader', metadata: { date: '1988-07-01', collection: ['magazine_rack', 'gamemagazines'], subject: ['Nintendo', 'magazines'] } }] }) }));
    const result = await page.evaluate(async () => {
      const { docs } = await fetchConnectedShelfPage(fixtureShelf, 1, '');
      const doc = docs[0];
      return { series: doc.series, issue: doc.issue, volume: doc.volume, issueDate: doc.issueDate, collection: doc.collection, subject: doc.subject };
    });
    assert.deepEqual(result, { series: 'Nintendo Power', issue: '7', volume: '2', issueDate: '1988-07-01', collection: ['magazine_rack', 'gamemagazines'], subject: ['Nintendo', 'magazines'] });
  });

  await test('issue grouping does not turn fragments of normal words into issue numbers', async page => {
    const labels = await page.evaluate(() => ['Superhuman Technology', 'Ancestral Genomes', 'Origin', 'Demo Comics Volume 4'].map(title => issueIdentity({ title }).issueLabel));
    assert.deepEqual(labels, ['', '', '', 'Vol. 4']);
  });
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
if (failures.length) process.exitCode = 1;
console.log(`${testCount - failures.length}/${testCount} standalone shelf regressions passed.`);
