import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../apps/api/src/index.js';

const migrations = new URL('../apps/api/migrations/', import.meta.url);
const collectionQuery = 'mediatype:texts AND collection:(gamemagazines OR videogamemagazines)';
const preciseQuery = 'mediatype:texts AND collection:magazine_rack AND title:"Wanted Magazine" AND NOT subject:comics';
const cachedItem = {
  id: 'archive:cached-issue', source: 'archive', sourceId: 'cached-issue', title: 'Wanted Magazine',
  creator: 'Example Press', year: '1950', genre: 'Periodicals', description: 'A saved issue.',
  coverUrl: 'https://archive.org/services/img/cached-issue', sourceUrl: 'https://archive.org/details/cached-issue',
  readerUrl: 'https://archive.org/stream/cached-issue', pageCount: 40, readable: true, access: 'full',
  readerKind: 'ia-bookreader', coverQuality: 5, coverScore: 70,
  metadata: { collection: 'magazine_rack, gamemagazines', date: '1950-11-27' },
};
const liveRecord = {
  identifier: 'fresh-issue', title: 'Fresh Magazine', creator: 'Example Press', date: '1951-11-27',
  subject: ['magazine'], description: 'A newly fetched issue.', collection: ['magazine_rack', 'gamemagazines'],
  imagecount: 40, language: 'English', format: ['Text PDF'],
};
const archiveResponse = (docs = [], total = docs.length) => Response.json({ response: { numFound: total, docs } });

function fixture(t, { readFault, withDb = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const waits = [];
  const requests = [];
  const releases = [];
  const logs = [];
  const providerRequests = [];
  const edgeEntries = new Map();
  let catalogReads = 0;
  let provider = () => archiveResponse();
  let rejectCacheReads = false;
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const originalError = console.error;
  console.error = (message) => logs.push(message);
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'archive.org', 'this test must not fan out to unrelated providers');
    assert.equal(url.pathname, '/advancedsearch.php');
    providerRequests.push(url);
    return provider(url);
  };
  globalThis.caches = { default: {
    async match(request) {
      if (rejectCacheReads) throw new Error('manual refresh must bypass cache lookup');
      return edgeEntries.get(request.url)?.clone();
    },
    async put(request, response) { edgeEntries.set(request.url, response.clone()); },
  } };
  const db = {
    prepare(sql) {
      const statement = (args = []) => ({
        bind(...values) { return statement(values); },
        async all() {
          if (sql.includes('FROM catalog_items')) readFault?.(++catalogReads);
          return { results: sqlite.prepare(sql).all(...args) };
        },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
        async run() { sqlite.prepare(sql).run(...args); return { success: true }; },
      });
      return statement();
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        for (const statement of statements) await statement.run();
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
      return statements.map(() => ({ success: true }));
    },
  };
  const env = { ENVIRONMENT: 'production', ALLOWED_ORIGIN: 'https://reader.example', ...(withDb ? { DB: db } : {}) };
  const ctx = { waitUntil(promise) { waits.push(promise); } };
  const api = {
    sqlite, waits, logs, providerRequests, edgeEntries,
    provider(fn) { provider = fn; },
    rejectCacheReads(value) { rejectCacheReads = value; },
    blockProvider() {
      let release;
      const pending = new Promise((resolve) => { release = resolve; });
      releases.push(() => release(archiveResponse()));
      provider = () => pending.then((response) => response.clone());
    },
    request(params) {
      const promise = worker.fetch(new Request(`https://api.example/api/catalog?${new URLSearchParams({ source: 'archive', ...params })}`), env, ctx);
      requests.push(promise);
      return promise;
    },
    async immediate(params) {
      const response = await Promise.race([api.request(params), new Promise((resolve) => setImmediate(() => resolve(null)))]);
      assert.ok(response, 'saved content must return while the provider is still pending');
      return response.json();
    },
    seedItem(item = cachedItem, collections = ['magazine_rack', 'gamemagazines']) {
      sqlite.prepare(`INSERT INTO catalog_items (id, source, source_id, title, creator, year, genre, description, cover_url, source_url, reader_url, page_count, metadata_json, first_seen_at, last_seen_at, access, readable, reader_kind, cover_quality, cover_score, issue_month_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(item.id, item.source, item.sourceId, item.title, item.creator, item.year, item.genre, item.description, item.coverUrl, item.sourceUrl, item.readerUrl, item.pageCount, JSON.stringify(item.metadata), '2026-01-01', '2026-01-01', item.access, Number(item.readable), item.readerKind, item.coverQuality, item.coverScore, '11-27');
      for (const collection of collections) sqlite.prepare('INSERT INTO catalog_collections VALUES (?, ?, ?, ?, ?)').run(item.id, collection, collection, '2026-01-01', '2026-01-01');
    },
    seedSnapshot({ shelf = 'wanted', source = 'archive', q = preciseQuery, page = 1, newspaper_month_day = '', total = 12000, items = [cachedItem] } = {}) {
      // Seed the existing on-disk format, including its historical truncated key.
      const key = [shelf, source, page, newspaper_month_day, q].join('|').slice(0, 900);
      sqlite.prepare('INSERT INTO shelf_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(key, shelf, source, page, q, newspaper_month_day || null, total, JSON.stringify(items), 'ok', null, '2026-01-01');
    },
    async drain() { await Promise.all(waits.splice(0)); },
  };
  t.after(async () => {
    for (const release of releases) release();
    await Promise.allSettled(requests);
    await api.drain();
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
    console.error = originalError;
    sqlite.close();
  });
  return api;
}

test('collection members return before a pending provider, without unrelated catalog rows', async (t) => {
  const f = fixture(t);
  f.seedItem();
  f.seedItem({ ...cachedItem, id: 'archive:unrelated', sourceId: 'unrelated', title: 'Unrelated Book' }, ['books']);
  f.blockProvider();
  const body = await f.immediate({ q: collectionQuery });
  assert.deepEqual(body.items.map((item) => item.id), ['archive:cached-issue']);
  assert.equal(body.total, 1);
  assert.equal(body.stale, true);
  assert.equal(body.partial, true);
  assert.equal(body.refresh, 'background');
});

test('an exact named snapshot restores complex query results and the provider population immediately', async (t) => {
  const f = fixture(t);
  f.seedSnapshot();
  f.blockProvider();
  const body = await f.immediate({ shelf: 'wanted', q: preciseQuery });
  assert.deepEqual(body.items.map((item) => item.id), ['archive:cached-issue']);
  assert.equal(body.total, 12000);
  assert.equal(body.sourceDetails.archive.status, 'degraded');
});

test('an edge cache failure still serves the exact saved shelf', async (t) => {
  const f = fixture(t);
  f.seedSnapshot();
  f.rejectCacheReads(true);
  f.blockProvider();
  const body = await f.immediate({ shelf: 'wanted', q: preciseQuery });
  assert.equal(body.error, undefined, 'cache lookup failure must not become an internal_error');
  assert.deepEqual(body.items.map(item => item.id), ['archive:cached-issue']);
  assert.equal(body.total, 12000);
});

for (const query of [
  preciseQuery,
  'collection:magazine_rack AND NOT collection:gamemagazines',
  'collection:magazine_rack AND collection:missing',
  'collection:(magazine_rack OR game*)',
  'collection:magazine_rack AND language:French',
]) {
  test(`an empty provider cannot broaden unsupported local query: ${query}`, async (t) => {
    const f = fixture(t);
    f.seedItem();
    const body = await (await f.request({ q: query, refresh: '1' })).json();
    assert.deepEqual(body.items, [], 'collection membership alone does not satisfy the full query');
    assert.equal(body.total, 0);
  });
}

test('manual refresh bypasses saved content and edge cache, and saves the precise live result', async (t) => {
  const f = fixture(t);
  f.seedSnapshot();
  f.seedItem();
  f.rejectCacheReads(true);
  f.provider(() => archiveResponse([liveRecord], 40000));
  const response = await f.request({ shelf: 'wanted', q: preciseQuery, refresh: '1' });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.items[0].title, 'Fresh Magazine');
  assert.equal(body.total, 40000);
  assert.equal(body.sourceDetails.archive.status, 'ok');
  assert.equal(body.stale, false);
  assert.equal(body.partial, false);
  assert.equal(f.providerRequests.length, 1);
  assert.equal(f.providerRequests[0].searchParams.get('q'), `(${preciseQuery}) AND mediatype:texts`);
  await f.drain();
  assert.equal(f.edgeEntries.size, 0, 'manual refresh must not populate a refresh-specific edge entry');
  f.rejectCacheReads(false);
  f.blockProvider();
  const saved = await f.immediate({ shelf: 'wanted', q: preciseQuery });
  assert.equal(saved.items[0].title, 'Fresh Magazine');
  assert.equal(saved.total, 40000);
});

test('empty manual refresh preserves named content and population with truthful degraded status', async (t) => {
  const f = fixture(t);
  f.seedSnapshot();
  const body = await (await f.request({ shelf: 'wanted', q: preciseQuery, refresh: '1' })).json();
  assert.equal(body.items[0]?.id, 'archive:cached-issue');
  assert.equal(body.total, 12000);
  assert.equal(body.stale, true);
  assert.equal(body.partial, true);
  assert.equal(body.sourceDetails.archive.status, 'degraded');
  await f.drain();
  assert.equal(f.sqlite.prepare('SELECT fetched_at FROM shelf_snapshots').get().fetched_at, '2026-01-01', 'an empty refresh must not advance the saved content timestamp');
  assert.equal(f.sqlite.prepare('SELECT status FROM source_health').get().status, 'degraded');
});

test('empty manual refresh preserves normalized D1 members without reporting provider success', async (t) => {
  const f = fixture(t);
  f.seedItem();
  const body = await (await f.request({ q: collectionQuery, refresh: '1' })).json();
  assert.equal(body.items[0]?.id, 'archive:cached-issue');
  assert.equal(body.stale, true);
  assert.equal(body.partial, true);
  assert.equal(body.sourceDetails.archive.status, 'degraded');
  await f.drain();
  assert.equal(f.sqlite.prepare('SELECT last_seen_at FROM catalog_items').get().last_seen_at, '2026-01-01');
});

test('a failed second D1 read cannot turn a known saved fallback into HTTP 500', async (t) => {
  const f = fixture(t, { readFault(attempt) { if (attempt > 1) throw new Error('D1 temporarily unavailable'); } });
  f.seedItem();
  f.provider(() => new Response('provider unavailable', { status: 403 }));
  const response = await f.request({ q: collectionQuery, refresh: '1' });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.items[0]?.id, 'archive:cached-issue');
  assert.equal(body.sourceDetails.archive.status, 'unavailable');
  assert.equal(body.partial, true);
});

test('D1 and provider failures return an unavailable result instead of an internal error or fake success', async (t) => {
  const f = fixture(t, { readFault() { throw new Error('D1 unavailable'); } });
  f.provider(() => new Response('provider unavailable', { status: 403 }));
  const response = await f.request({ q: collectionQuery, refresh: '1' });
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.deepEqual(body.items, []);
  assert.equal(body.sourceDetails.archive.status, 'unavailable');
  assert.equal(body.partial, true);
});

test('background empty refresh keeps the good named snapshot and records degraded health', async (t) => {
  const f = fixture(t);
  f.seedSnapshot({ q: 'Wanted' });
  f.seedItem();
  const body = await (await f.request({ shelf: 'wanted', q: 'Wanted' })).json();
  assert.equal(body.total, 12000);
  await f.drain();
  const snapshot = f.sqlite.prepare('SELECT * FROM shelf_snapshots').get();
  assert.equal(snapshot.total, 12000);
  assert.equal(snapshot.fetched_at, '2026-01-01');
  assert.equal(f.sqlite.prepare('SELECT status FROM source_health').get().status, 'degraded');
});

test('a named snapshot cannot bleed into another query, page, date, or genre', async (t) => {
  const f = fixture(t);
  const longQuery = `${preciseQuery} AND title:(${Array(95).fill('magazine').join(' OR ')})`;
  f.seedSnapshot({ q: longQuery });
  for (const change of [
    { q: `${longQuery} AND subject:science` }, { page: '2' }, { newspaper_month_day: '11-28' }, { genre: 'Science' },
  ]) {
    const body = await (await f.request({ shelf: 'wanted', q: longQuery, ...change })).json();
    assert.deepEqual(body.items, [], JSON.stringify(change));
  }
});

test('legacy degraded snapshots cannot replay a previously broadened fallback for a fielded query', async (t) => {
  const f = fixture(t);
  f.seedSnapshot();
  f.sqlite.exec("UPDATE shelf_snapshots SET status = 'degraded'");
  const body = await (await f.request({ shelf: 'wanted', q: preciseQuery, refresh: '1' })).json();
  assert.deepEqual(body.items, [], 'old degraded snapshots could contain an unsafe collection-only fallback');
});

test('an empty live page retains the provider population when no saved page exists', async (t) => {
  const f = fixture(t);
  f.provider(() => archiveResponse([], 800));
  const body = await (await f.request({ q: preciseQuery, page: '2', refresh: '1' })).json();
  assert.deepEqual(body.items, []);
  assert.equal(body.total, 800);
  assert.equal(body.partial, false);
});

test('a healthy background refresh saves a new exact snapshot and its large population', async (t) => {
  const f = fixture(t);
  f.seedItem();
  f.provider(() => archiveResponse([liveRecord], 40000));
  const first = await (await f.request({ shelf: 'games', q: collectionQuery })).json();
  assert.equal(first.items[0].id, 'archive:cached-issue');
  await f.drain();
  f.blockProvider();
  const next = await f.immediate({ shelf: 'games', q: collectionQuery });
  assert.equal(next.items[0].title, 'Fresh Magazine');
  assert.equal(next.total, 40000, 'the saved provider total must win over the normalized row count');
});

test('a provider deadline on manual refresh preserves the saved page as unavailable', async (t) => {
  const f = fixture(t);
  f.seedSnapshot();
  f.blockProvider();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = f.request({ shelf: 'wanted', q: preciseQuery, refresh: '1' });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5000);
  const response = await pending;
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.items[0].id, 'archive:cached-issue');
  assert.equal(body.total, 12000);
  assert.equal(body.sourceDetails.archive.status, 'unavailable');
  assert.equal(body.partial, true);
});

test('a malformed named snapshot cannot prevent precise normalized fallback', async (t) => {
  const f = fixture(t);
  f.seedSnapshot({ q: collectionQuery });
  f.seedItem();
  f.sqlite.exec("UPDATE shelf_snapshots SET items_json = '{bad json'");
  f.blockProvider();
  const body = await f.immediate({ shelf: 'wanted', q: collectionQuery });
  assert.equal(body.items[0].id, 'archive:cached-issue');
  assert.equal(body.total, 1);
  assert.ok(f.logs.some((message) => JSON.parse(message).message === 'catalog_snapshot_read_failed'));
});

test('a real zero-match provider result remains healthy when no saved content exists', async (t) => {
  const f = fixture(t, { withDb: false });
  const response = await f.request({ q: 'no matches', refresh: '1' });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.items, []);
  assert.equal(body.total, 0);
  assert.equal(body.partial, false);
  assert.equal(body.stale, false);
  assert.equal(body.sourceDetails.archive.status, 'ok');
});
