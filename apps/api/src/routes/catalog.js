import { clean, errorJson, isValidCatalogId, json } from '../http.js';
import { publicItem } from './items.js';
import { sourceAdapter, configuredSourceIds } from '../sources/registry.js';
import { sourceFailure } from '../sources/request.js';
import { measureShelf } from '../audit.js';

const SOURCE_NAMES = Object.freeze({
  archive: 'Internet Archive',
  loc: 'Library of Congress',
  openlibrary: 'Open Library',
  europeana: 'Europeana',
  comicbookplus: 'Comic Book Plus',
  gcd: 'Grand Comics Database',
  dpla: 'Digital Public Library of America'
});
const SOURCE_DEADLINE_MS = 5_000;

function sourceDetailsFor(source, items, total, status, error) {
  const ids = source ? [source] : [...new Set(items.map((item) => sourceKey(item.source)))];
  return Object.fromEntries(ids.map((id) => {
    const count = items.filter((item) => sourceKey(item.source) === id).length;
    return [id, { status, count, total: ids.length === 1 ? Number(total) || count : count, stale: status !== 'ok', ...(error ? { error } : {}) }];
  }));
}

function sourceKey(value) {
  const text = String(value || '').toLowerCase();
  return Object.entries(SOURCE_NAMES).find(([key, label]) => text === key || text === label.toLowerCase())?.[0] || String(value || '');
}

function cacheResponseForRequest(response, request, env) {
  const headers = new Headers(response.headers);
  const origin = request.headers.get('Origin');
  const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (origin && allowed.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'false');
  } else if (!origin) {
    headers.delete('Access-Control-Allow-Origin');
    headers.delete('Access-Control-Allow-Credentials');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function dbItem(row) {
  const source = sourceKey(row.source);
  let metadata = {};
  try { metadata = row.metadata_json ? JSON.parse(row.metadata_json) : {}; } catch { metadata = {}; }
  let availability = {};
  try { availability = row.availability_json ? JSON.parse(row.availability_json) : {}; } catch { availability = {}; }
  return { ...row, source, sourceName: SOURCE_NAMES[source] || row.source, coverUrl: row.cover_url, sourceUrl: row.source_url, readerUrl: row.reader_url, pageCount: row.page_count, issueMonthDay: row.issue_month_day || '', lastSeenAt: row.last_seen_at, readable: Boolean(row.readable), readerKind: row.reader_kind || 'none', coverQuality: Number(row.cover_quality) || 0, coverScore: Number(row.cover_score) || 0, rights: row.rights || '', availability, metadata };
}

function monthDay(value) {
  const text = String(value || '');
  const iso = text.match(/\b\d{4}[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (iso) return `${String(iso[1]).padStart(2, '0')}-${String(iso[2]).padStart(2, '0')}`;
  const named = text.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})/i);
  if (!named) return '';
  const month = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'].indexOf(named[1].toLowerCase()) + 1;
  return `${String(month).padStart(2, '0')}-${String(named[2]).padStart(2, '0')}`;
}

function collectionTokens(query) {
  // Only translate a complete expression whose semantics D1 can reproduce.
  // Extracting tokens from a larger query loses NOT, AND, and other fields.
  const match = String(query || '').trim().match(/^(?:mediatype:texts\s+AND\s+)?collection:(\([^()]+\)|"[^"]+"|[a-z0-9_.-]+)(?:\s+AND\s+mediatype:texts)?$/i);
  if (!match) return [];
  const expression = match[1].replace(/^\((.*)\)$/, '$1');
  const tokens = expression.split(/\s+OR\s+/i).map((token) => token.trim().replace(/^"([^"]+)"$/, '$1').toLowerCase());
  if (tokens.length > 12 || tokens.some((token) => !/^[a-z0-9][a-z0-9_.-]*$/.test(token))) return [];
  return [...new Set(tokens)];
}

async function persist(env, items) {
  if (!env.DB || !items.length) return;
  const timestamp = new Date().toISOString();
  const catalogStatements = items.slice(0, 90).map((item) => env.DB.prepare(`INSERT INTO catalog_items (id, source, source_id, title, series_title, issue_number, volume_number, creator, year, issue_month_day, genre, description, cover_url, source_url, reader_url, page_count, metadata_json, first_seen_at, last_seen_at, access, readable, reader_kind, cover_quality, cover_score, availability_json, rights, access_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET source=excluded.source, title=excluded.title, series_title=excluded.series_title, issue_number=excluded.issue_number, volume_number=excluded.volume_number, creator=excluded.creator, year=excluded.year, issue_month_day=excluded.issue_month_day, genre=excluded.genre, description=excluded.description, cover_url=excluded.cover_url, source_url=excluded.source_url, reader_url=excluded.reader_url, page_count=excluded.page_count, metadata_json=excluded.metadata_json, last_seen_at=excluded.last_seen_at, access=excluded.access, readable=excluded.readable, reader_kind=excluded.reader_kind, cover_quality=excluded.cover_quality, cover_score=excluded.cover_score, availability_json=excluded.availability_json, rights=excluded.rights, access_checked_at=excluded.access_checked_at`).bind(item.id, item.source, item.sourceId, item.title, item.series || '', item.issue || '', item.volume || '', item.creator, item.year, monthDay(item.metadata?.date || item.year || item.title), item.genre, item.description, item.coverUrl, item.sourceUrl, item.readerUrl, item.pageCount, JSON.stringify(item.metadata || {}), timestamp, timestamp, item.access || 'catalog', item.readable === true ? 1 : 0, item.readerKind || 'none', Number(item.coverQuality) || 0, Number(item.coverScore) || 0, JSON.stringify(item.availability || {}), item.rights || '', item.accessCheckedAt || timestamp));
  const collectionStatements = items.slice(0, 90).flatMap((item) => {
    const raw = item.metadata?.collection;
    const collections = Array.isArray(raw) ? raw : String(raw || '').split(',');
    return collections.map((collection) => String(collection).trim().toLowerCase()).filter(Boolean).slice(0, 40).map((collection) => env.DB.prepare(`INSERT INTO catalog_collections (item_id, collection_id, collection_label, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(item_id, collection_id) DO UPDATE SET collection_label=excluded.collection_label, last_seen_at=excluded.last_seen_at`).bind(item.id, collection, collection, timestamp, timestamp));
  });
  await env.DB.batch([...catalogStatements, ...collectionStatements]);
}

function snapshotKey(shelfId, source, query, page, newspaperMonthDay, genre) {
  return JSON.stringify([shelfId, source || 'all', page, newspaperMonthDay || '', query, genre || '']);
}

async function persistSnapshot(env, { shelfId, source, query, genre, page, newspaperMonthDay, items, total, status = 'ok', error = '' }) {
  if (!env.DB || !shelfId) return;
  await env.DB.prepare(`INSERT INTO shelf_snapshots (snapshot_key, shelf_id, source, page, query, newspaper_month_day, total, items_json, status, error, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(snapshot_key) DO UPDATE SET total=excluded.total, items_json=excluded.items_json, status=excluded.status, error=excluded.error, fetched_at=excluded.fetched_at`).bind(snapshotKey(shelfId, source, query, page, newspaperMonthDay, genre), shelfId, source || 'all', page, query, newspaperMonthDay || null, Number(total) || 0, JSON.stringify(items || []), status, error || null, new Date().toISOString()).run();
}

async function storedSnapshot(env, shelfId, source, query, genre, page, newspaperMonthDay) {
  if (!env.DB || !shelfId) return { items: [], total: 0 };
  const key = snapshotKey(shelfId, source, query, page, newspaperMonthDay, genre);
  // Existing single-source, unfiltered snapshots are safe to reuse, but their
  // truncated keys still require checking every stored query dimension.
  const legacyKey = source && !genre ? [shelfId, source, page, newspaperMonthDay || '', query].join('|').slice(0, 900) : key;
  const row = await env.DB.prepare(`SELECT items_json, total FROM shelf_snapshots WHERE snapshot_key IN (?, ?) AND status = 'ok' AND shelf_id = ? AND source = ? AND page = ? AND query = ? AND COALESCE(newspaper_month_day, '') = ? ORDER BY fetched_at DESC LIMIT 1`).bind(key, legacyKey, shelfId, source || 'all', page, query, newspaperMonthDay || '').first();
  if (!row) return { items: [], total: 0 };
  const parsed = JSON.parse(row.items_json);
  const items = Array.isArray(parsed) ? parsed.filter((item) => item && isValidCatalogId(item.id) && item.title && (!source || sourceKey(item.source) === source)).slice(0, 30) : [];
  return { items, total: Math.max(Number(row.total) || 0, items.length) };
}

async function persistSourceHealth(env, source, detail) {
  if (!env.DB || !source) return;
  await env.DB.prepare(`INSERT INTO source_health (source, status, total, item_count, error, checked_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source) DO UPDATE SET status=excluded.status, total=excluded.total, item_count=excluded.item_count, error=excluded.error, checked_at=excluded.checked_at`).bind(source, detail.status || 'unknown', Number(detail.total) || 0, Number(detail.count) || 0, detail.error || (detail.errors || []).join('; ') || null, new Date().toISOString()).run();
}

async function persistShelfAudit(env, { shelfId, source, page, items, total, status }) {
  if (!env.DB || !shelfId) return;
  const audit = measureShelf(items, total, status);
  const measuredAt = new Date().toISOString();
  const auditKey = `${shelfId}|${source || 'archive'}|${page}`.slice(0, 240);
  await env.DB.prepare(`INSERT INTO shelf_audits (audit_key, shelf_id, source, page, population, sample_count, readable_count, cover_count, duplicate_count, readable_rate, cover_rate, status, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(audit_key) DO UPDATE SET population=excluded.population, sample_count=excluded.sample_count, readable_count=excluded.readable_count, cover_count=excluded.cover_count, duplicate_count=excluded.duplicate_count, readable_rate=excluded.readable_rate, cover_rate=excluded.cover_rate, status=excluded.status, measured_at=excluded.measured_at`).bind(auditKey, shelfId, source || 'archive', page, audit.population, audit.sampleCount, audit.readableCount, audit.coverCount, audit.duplicateCount, audit.readableRate, audit.coverRate, audit.status, measuredAt).run();
}

async function stored(env, query, genre, page, source, newspaperMonthDay) {
  if (!env.DB) return { items: [], total: 0 };
  const fieldedQuery = /(?:\b[a-z][a-z0-9_-]*:|[()[\]"]|\b(?:AND|OR|NOT)\b)/i.test(String(query || ''));
  const tokens = collectionTokens(query);
  // A Lucene shelf expression is not a title search. Do not feed the full
  // expression into SQLite LIKE (it can exceed SQLite's pattern complexity
  // limit), and do not return an unfiltered snapshot for unsupported fields.
  if (fieldedQuery && (!tokens.length || source !== 'archive')) return { items: [], total: 0 };
  const textQuery = fieldedQuery ? '' : query;
  const like = `%${textQuery}%`; const offset = (page - 1) * 30; const sourceName = SOURCE_NAMES[source] || source || '';
  const sourceClause = source ? ' AND (lower(source) = lower(?) OR lower(source) = lower(?))' : " AND lower(source) NOT IN ('gcd', 'grand comics database')";
  const dateClause = source === 'archive' && /^\d{2}-\d{2}$/.test(String(newspaperMonthDay || '')) ? ' AND issue_month_day = ?' : '';
  const collectionClauseParts = tokens.map(() => 'EXISTS (SELECT 1 FROM catalog_collections cc WHERE cc.item_id = catalog_items.id AND cc.collection_id = ?)');
  const collectionClause = collectionClauseParts.length ? ` AND (${collectionClauseParts.join(' OR ')})` : '';
  const collectionValues = tokens;
  const dateValues = dateClause ? [newspaperMonthDay] : [];
  const baseValues = source ? [textQuery, like, like, like, genre, genre, ...collectionValues, ...dateValues, source, sourceName] : [textQuery, like, like, like, genre, genre, ...collectionValues, ...dateValues];
  const values = [...baseValues, offset];
  const countValues = baseValues;
  const readableClause = ' AND readable = 1';
  const where = ` WHERE (? = '' OR title LIKE ? OR creator LIKE ? OR description LIKE ?) AND (? = '' OR lower(genre) = lower(?))${readableClause}${collectionClause}${dateClause}${sourceClause}`;
  const select = `SELECT id, source, source_id, title, series_title, issue_number, volume_number, creator, year, issue_month_day, genre, description, cover_url, source_url, reader_url, page_count, metadata_json, last_seen_at, access, readable, reader_kind, cover_quality, cover_score, availability_json, rights, access_checked_at FROM catalog_items`;
  const result = await env.DB.prepare(`${select}${where} ORDER BY cover_score DESC, cover_quality DESC, last_seen_at DESC LIMIT 30 OFFSET ?`).bind(...values).all();
  const count = await env.DB.prepare(`SELECT COUNT(*) AS total FROM catalog_items${where}`).bind(...countValues).first();
  return { items: (result.results || []).map(dbItem), total: Number(count?.total) || 0 };
}

async function refreshLiveSnapshot(env, query, genre, page, source, newspaperMonthDay) {
  const sourceIds = source ? [source] : configuredSourceIds();
  const responses = await Promise.allSettled(sourceIds.map(async (id) => {
    let timer;
    try {
      return await Promise.race([
        sourceAdapter(id)({ query, genre, page, newspaperMonthDay }, env),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('source_timeout')), SOURCE_DEADLINE_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }));
  const items = responses.flatMap((result) => result.status === 'fulfilled' ? result.value.items || [] : []);
  const total = responses.reduce((sum, result) => sum + (result.status === 'fulfilled' ? Number(result.value?.total) || 0 : 0), 0);
  return { items, responses, total, sourceIds };
}

function liveSourceDetails(sourceIds, responses, savedItems) {
  return Object.fromEntries(sourceIds.map((id, index) => {
    const result = responses[index];
    if (result.status === 'rejected') return [id, { status: 'unavailable', count: 0, total: 0, error: sourceFailure(result.reason).code }];
    const value = result.value || {};
    const count = Array.isArray(value.items) ? value.items.length : 0;
    const preservingEmpty = !count && savedItems.some((item) => sourceKey(item.source) === id);
    return [id, {
      status: value.partial || preservingEmpty ? 'degraded' : 'ok', count, total: Number(value.total) || 0,
      stale: value.stale === true || preservingEmpty,
      errors: Array.isArray(value.errors) ? value.errors.slice(0, 8) : [],
      ...(preservingEmpty ? { error: 'empty_provider_response' } : {}),
    }];
  }));
}

export async function handleCatalogSearch(request, env, ctx, requestId) {
  const url = new URL(request.url); const query = clean(url.searchParams.get('q'), 1800); const genre = clean(url.searchParams.get('genre'), 80); const source = clean(url.searchParams.get('source'), 30).toLowerCase(); const shelfId = clean(url.searchParams.get('shelf'), 80); const page = Math.max(1, Math.min(100, Number(url.searchParams.get('page')) || 1)); const newspaperMonthDay = clean(url.searchParams.get('newspaper_month_day'), 5);
  const forceRefresh = url.searchParams.get('refresh') === '1';
  if (newspaperMonthDay && !/^\d{2}-\d{2}$/.test(newspaperMonthDay)) return errorJson(request, env, 'invalid_newspaper_month_day', 400, requestId);
  if (source && !sourceAdapter(source)) return errorJson(request, env, 'invalid_source', 400, requestId);
  // Ignore the client's minute cache-buster so the Worker cache can absorb
  // repeated shelf loads. CORS is applied after the cache lookup, allowing a
  // successful smoke-test or another allowed origin to warm the same public
  // catalog response for the Pages app during an upstream outage.
  const cacheKeyUrl = new URL(request.url);
  cacheKeyUrl.searchParams.delete('_');
  // Bump this when the cache response contract or shelf taxonomy changes so
  // an older degraded edge response cannot survive a deployment.
  cacheKeyUrl.searchParams.set('__cache_version', 'taxonomy-v3');
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });
  let cached = null;
  if (!forceRefresh && cache) {
    try { cached = await cache.match(cacheKey); }
    catch (error) { console.error(JSON.stringify({ message: 'catalog_edge_cache_read_failed', requestId, error: error instanceof Error ? error.message : String(error) })); }
  }
  if (cached) return cacheResponseForRequest(cached, request, env);

  // Return the last known-good shelf immediately. Provider refreshes happen
  // after the response so a 429, timeout, or provider error cannot blank it.
  let firstStored = { items: [], total: 0 };
  try { firstStored = await storedSnapshot(env, shelfId, source, query, genre, page, newspaperMonthDay); }
  catch (error) { console.error(JSON.stringify({ message: 'catalog_snapshot_read_failed', requestId, error: error instanceof Error ? error.message : String(error) })); }
  if (!firstStored.items.length) {
    try { firstStored = await stored(env, query, genre, page, source, newspaperMonthDay); }
    catch (error) { console.error(JSON.stringify({ message: 'catalog_stored_read_failed', requestId, error: error instanceof Error ? error.message : String(error) })); }
  }
  if (firstStored.items.length && !forceRefresh) {
    const sourceDetails = sourceDetailsFor(source, firstStored.items, firstStored.total, 'degraded', 'serving_cached_snapshot');
    const staleResponse = json(request, env, {
      items: firstStored.items.map(publicItem), total: firstStored.total, totalIsEstimate: true, page, pageSize: 30,
      sources: Object.fromEntries(Object.keys(sourceDetails).map((id) => [id, 'stale'])),
      sourceDetails,
      stale: true, partial: true, refresh: 'background'
    }, { requestId, cacheControl: 'public, max-age=20, stale-while-revalidate=300' });
    ctx.waitUntil(refreshLiveSnapshot(env, query, genre, page, source, newspaperMonthDay).then(async (refresh) => {
      const details = liveSourceDetails(refresh.sourceIds, refresh.responses, firstStored.items);
      await persist(env, refresh.items).catch((error) => {
        console.error(JSON.stringify({ message: 'catalog_persist_failed', requestId, error: error instanceof Error ? error.message : String(error) }));
      });
      await Promise.all(Object.entries(details).map(([id, detail]) => persistSourceHealth(env, id, detail).catch(() => {})));
      if (shelfId && refresh.items.length && Object.values(details).every((detail) => detail.status === 'ok' && !detail.stale)) await persistSnapshot(env, { shelfId, source, query, genre, page, newspaperMonthDay, items: refresh.items, total: refresh.total, status: 'ok' });
    }).catch((error) => {
      console.error(JSON.stringify({ message: 'catalog_background_refresh_failed', requestId, error: error instanceof Error ? error.message : String(error) }));
    }));
    ctx.waitUntil(persistShelfAudit(env, { shelfId, source, page, items: firstStored.items, total: firstStored.total, status: 'degraded' }).catch(() => {}));
    return staleResponse;
  }

  const refresh = await refreshLiveSnapshot(env, query, genre, page, source, newspaperMonthDay);
  const { sourceIds, responses, items: liveItems } = refresh;
  const sourceDetails = liveSourceDetails(sourceIds, responses, firstStored.items);
  const failed = Object.values(sourceDetails).filter((detail) => detail.status !== 'ok').length;
  let items = liveItems;
  let total = refresh.total;
  let storedFallback = { items: [], total: 0 };
  // A provider outage must not erase the last good records from D1. Merge
  // stored records whenever a live response is partial, while keeping live
  // records first so a recovered source wins naturally.
  if (failed > 0 || !items.length) {
    // Reuse the guarded read: a second D1 failure must not discard good data.
    storedFallback = firstStored;
    const seen = new Set(items.map((item) => item.id));
    items = [...items, ...storedFallback.items.filter((item) => !seen.has(item.id) && sourceDetails[sourceKey(item.source)]?.status !== 'ok')].slice(0, 30);
    if (!liveItems.length) total = Math.max(total, storedFallback.total);
    else total = Math.max(total, storedFallback.total, items.length);
  }
  // Persist only observations from the provider, keeping cached timestamps honest.
  ctx.waitUntil(persist(env, liveItems).catch((error) => {
    console.error(JSON.stringify({ message: 'catalog_persist_failed', requestId, error: error instanceof Error ? error.message : String(error) }));
  }));
  const sourceStatuses = Object.fromEntries(Object.entries(sourceDetails).map(([id, detail]) => [id, detail.status === 'ok' ? 'ok' : 'unavailable']));
  const stale = Object.values(sourceDetails).some((detail) => detail.status !== 'ok' || detail.stale) || Boolean(storedFallback.items.length);
  const response = json(request, env, {
    items: items.map(publicItem),
    total,
    totalIsEstimate: sourceIds.length > 1 || failed > 0,
    page,
    pageSize: 30,
    sources: sourceStatuses,
    sourceDetails,
    stale,
    partial: failed > 0,
  }, { requestId, status: !items.length && failed === sourceIds.length ? 503 : 200, cacheControl: stale ? 'no-store' : 'public, max-age=120, stale-while-revalidate=600' });
  ctx.waitUntil(Promise.all(Object.entries(sourceDetails).map(([id, detail]) => persistSourceHealth(env, id, detail).catch(() => {}))));
  if (shelfId) ctx.waitUntil(persistShelfAudit(env, { shelfId, source, page, items, total, status: stale ? 'degraded' : (items.length ? 'ok' : 'unavailable') }).catch(() => {}));
  if (shelfId && liveItems.length && !stale) ctx.waitUntil(persistSnapshot(env, { shelfId, source, query, genre, page, newspaperMonthDay, items: liveItems, total, status: 'ok' }).catch(() => {}));
  if (cache && !forceRefresh && !failed && !stale) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()).catch((error) => {
      console.error(JSON.stringify({ message: 'catalog_cache_put_failed', requestId, error: error instanceof Error ? error.message : String(error) }));
    }));
  }
  return response;
}
