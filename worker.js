/**
 * ClimaGo API Worker (Cloudflare Workers, compatible with Free plan)
 * Routes: ?resource=alerts&lat=-31.4&lon=-64.2
 *         ?resource=radar-snapshot&layer=radars|precip
 *         ?resource=radar-tile (respuesta informativa; el visor oficial se incrusta en la app)
 * Alertas CAP del SMN sin claves privadas. Radar servido mediante visor oficial SMN.
 */
const CAP_FEED = 'https://ssl.smn.gob.ar/CAP/AR.php';
const RAINBOW = 'https://api.rainbow.ai';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', ...extra },
});
const decodeXml = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
function value(xml, tag) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${tag}\\s*>`, 'i');
  const m = xml.match(re);
  return m ? decodeXml(m[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
}
function blocks(xml, tag) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${tag}\\s*>`, 'gi');
  return [...xml.matchAll(re)].map(m => m[1]);
}
export function isExplicitNoAlertsFeed(feed) {
  const source = String(feed || '');
  const text = decodeXml(source)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (text.includes('sin avisos meteorologicos') ||
      text.includes('no se han emitido avisos meteorologicos')) return true;

  // El RSS oficial puede representar “sin avisos” con un canal válido vacío,
  // sin <item>, pero con título institucional y lastBuildDate verificable.
  const normalizedSource = source.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const officialChannel = /<rss\b/i.test(source) &&
    /<channel\b/i.test(source) &&
    /<title>\s*Ultimos Avisos publicados por el Servicio Meteorologico Nacional/i.test(normalizedSource);
  const hasItems = /<item\b/i.test(source);
  const buildDate = source.match(/<(?:lastBuildDate|pubDate)>\s*([^<]+)\s*<\//i)?.[1]?.trim();
  return officialChannel && !hasItems && Boolean(buildDate) && Number.isFinite(Date.parse(buildDate));
}

function extractCapUrls(feed) {
  const candidates = [];
  const attributes = /(?:href|url)[ \t\r\n]*=[ \t\r\n]*["']([^"']+)["']/gi;
  for (const match of feed.matchAll(attributes)) candidates.push(match[1]);

  // Algunos índices publican enlaces como texto o rutas relativas, no como URL absoluta.
  for (const token of feed.split(/[ \t\r\n"'<>]+/)) {
    if (token.toLowerCase().includes('.xml')) candidates.push(token);
  }

  const urls = new Set();
  for (const raw of candidates) {
    try {
      const clean = decodeXml(String(raw).replace(/&amp;/g, '&')).trim().replace(/[),;]+$/, '');
      const parsed = new URL(clean, CAP_FEED);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
          parsed.hostname === 'ssl.smn.gob.ar' &&
          parsed.pathname.toLowerCase().endsWith('.xml')) {
        urls.add(parsed.href);
      }
    } catch {}
  }
  return [...urls];
}

function insidePolygon(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (((yi > lat) !== (yj > lat)) && lon < ((xj - xi) * (lat - yi)) / ((yj - yi) || 1e-12) + xi) inside = !inside;
  }
  return inside;
}
function distanceKm(a, b, c, d) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (c - a) * rad, dLon = (d - b) * rad;
  const q = Math.sin(dLat / 2) ** 2 + Math.cos(a * rad) * Math.cos(c * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(q));
}
function circleRing(lon, lat, radiusKm, steps = 48) {
  const earthRadiusKm = 6371;
  const angularRadius = radiusKm / earthRadiusKm;
  const latRad = lat * Math.PI / 180;
  const points = [];
  for (let i = 0; i <= steps; i++) {
    const bearing = 2 * Math.PI * i / steps;
    const nextLat = Math.asin(
      Math.sin(latRad) * Math.cos(angularRadius) +
      Math.cos(latRad) * Math.sin(angularRadius) * Math.cos(bearing)
    );
    const nextLon = lon * Math.PI / 180 + Math.atan2(
      Math.sin(bearing) * Math.sin(angularRadius) * Math.cos(latRad),
      Math.cos(angularRadius) - Math.sin(latRad) * Math.sin(nextLat)
    );
    points.push([nextLon * 180 / Math.PI, nextLat * 180 / Math.PI]);
  }
  return points;
}
export function isValidCapDocument(xml) {
  const source = String(xml || '');
  if (!/<(?:[\w.-]+:)?alert\b[^>]*>/i.test(source)) return false;
  const [alert] = parseCap(source, 0, 0);
  return Boolean(alert &&
    alert.identifier && alert.sender && alert.sent &&
    alert.status && alert.msgType && alert.scope);
}

export function parseCap(xml, lat, lon) {
  const infos = blocks(xml, 'info');
  const out = [];
  for (const info of (infos.length ? infos : [xml])) {
    const areas = blocks(info, 'area').map(area => {
      const polygons = blocks(area, 'polygon').map(p => p.trim().split(/\s+/).map(pair => {
        const [a, b] = pair.split(',').map(Number);
        return Number.isFinite(a) && Number.isFinite(b) ? [b, a] : null;
      }).filter(Boolean)).filter(ring => ring.length >= 3);

      const circles = blocks(area, 'circle').map(c => {
        const [coords, radius] = c.trim().split(/\s+/);
        const [a, b] = (coords || '').split(',').map(Number);
        return { lat: a, lon: b, radiusKm: Number(radius) };
      }).filter(c => Number.isFinite(c.lat) && Number.isFinite(c.lon) &&
        Number.isFinite(c.radiusKm) && c.radiusKm > 0);

      const affected = polygons.some(ring => insidePolygon(lon, lat, ring)) ||
        circles.some(c => distanceKm(lat, lon, c.lat, c.lon) <= c.radiusKm);

      const rings = [
        ...polygons.map(ring => {
          const closed = ring.map(point => [...point]);
          const first = closed[0], last = closed[closed.length - 1];
          if (first[0] !== last[0] || first[1] !== last[1]) closed.push([...first]);
          return closed;
        }),
        ...circles.map(c => circleRing(c.lon, c.lat, c.radiusKm)),
      ];
      const geometry = rings.length
        ? { type: 'MultiPolygon', coordinates: rings.map(ring => [ring]) }
        : null;

      return { description: value(area, 'areaDesc'), affected, geometry };
    });
    out.push({
      identifier: value(xml, 'identifier'), sender: value(xml, 'sender'), sent: value(xml, 'sent'),
      status: value(xml, 'status'), msgType: value(xml, 'msgType'), scope: value(xml, 'scope'),
      references: value(xml, 'references'),
      event: value(info, 'event'), headline: value(info, 'headline'), description: value(info, 'description'),
      instruction: value(info, 'instruction'), severity: value(info, 'severity'), urgency: value(info, 'urgency'),
      certainty: value(info, 'certainty'), effective: value(info, 'effective'), onset: value(info, 'onset'), expires: value(info, 'expires'),
      // CAP permite parámetros adicionales del emisor. Solo aceptamos color si el
      // propio parámetro identifica inequívocamente nivel/color de alerta.
      parameters: blocks(info, 'parameter').map(parameter => ({
        name: value(parameter, 'valueName'),
        value: value(parameter, 'value'),
      })),
      areas, affectsLocation: areas.some(a => a.affected), source: 'Servicio Meteorológico Nacional',
    });
  }
  return out;
}

function retryAfterSeconds(response, fallback = 60) {
  const raw = response.headers.get('Retry-After');
  if (!raw) return fallback;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(3600, Math.ceil(seconds));
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(3600, Math.max(0, Math.ceil((date - Date.now()) / 1000)));
  return fallback;
}


const CAP_INGEST_STATE_KEY = 'cap:ingest:state';
const CAP_SNAPSHOT_KEY = 'cap:snapshot:current';
const CAP_BATCH_SIZE = 20;
const CAP_SNAPSHOT_MAX_BYTES = 20 * 1024 * 1024;

async function readCapSnapshot(kv) {
  if (!kv) return null;
  const raw = await kv.get(CAP_SNAPSHOT_KEY);
  if (!raw) return null;
  try {
    const snapshot = JSON.parse(raw);
    return snapshot && snapshot.coverageComplete === true && Array.isArray(snapshot.alerts)
      ? snapshot : null;
  } catch { return null; }
}

async function saveCapIngestState(kv, state) {
  await kv.put(CAP_INGEST_STATE_KEY, JSON.stringify(state));
}

export async function runCapIngestion(env, now = Date.now()) {
  const kv = env.ALERTS_KV;
  if (!kv) throw new Error('Falta el binding KV ALERTS_KV para la ingesta CAP.');
  let state = null;
  try { state = JSON.parse(await kv.get(CAP_INGEST_STATE_KEY) || 'null'); } catch {}
  if (state?.retryAt && now < state.retryAt) {
    return { status: 'waiting-rate-limit', retryAt: state.retryAt, cursor: state.cursor || 0, total: state.urls?.length || 0 };
  }

  if (!state || state.status === 'complete' || state.status === 'failed' || state.status === 'waiting-index' ||
      !Array.isArray(state.urls) || !Array.isArray(state.alerts)) {
    const indexResponse = await fetch(CAP_FEED, {
      headers: { 'User-Agent': 'ClimaGo/1.0' },
      cf: { cacheTtlByStatus: { '200-299': 0, '400-599': 0 } },
      signal: AbortSignal.timeout(15000),
    });
    if (indexResponse.status === 429) {
      const retryAt = now + retryAfterSeconds(indexResponse) * 1000;
      await saveCapIngestState(kv, { status: 'waiting-index', retryAt, cursor: 0, urls: [], alerts: [], failedDocuments: 0, failureReasons: { index_http_429: 1 }, startedAt: new Date(now).toISOString() });
      return { status: 'waiting-rate-limit', retryAt, cursor: 0, total: 0 };
    }
    if (!indexResponse.ok) throw new Error('El índice CAP del SMN respondió HTTP ' + indexResponse.status);
    const feed = await indexResponse.text();
    const urls = extractCapUrls(feed);
    if (!urls.length) {
      if (!isExplicitNoAlertsFeed(feed)) {
        await saveCapIngestState(kv, { status: 'failed', urls: [], alerts: [], cursor: 0, failedDocuments: 0, failureReasons: { index_without_valid_xml: 1 }, startedAt: new Date(now).toISOString() });
        return { status: 'failed', reason: 'index-without-xml-links' };
      }
      const snapshot = {
        source: 'SMN / CAP', generatedAt: new Date(now).toISOString(),
        completedAt: new Date(now).toISOString(), feedItemsFound: 0,
        attemptedDocuments: 0, downloadedDocuments: 0, failedDocuments: 0,
        coverageComplete: true, status: 'complete', alerts: [],
      };
      await kv.put(CAP_SNAPSHOT_KEY, JSON.stringify(snapshot));
      await saveCapIngestState(kv, { status: 'complete', urls: [], alerts: [], cursor: 0, failedDocuments: 0, startedAt: snapshot.generatedAt, completedAt: snapshot.completedAt });
      return { status: 'complete', total: 0, downloaded: 0 };
    }
    state = {
      status: 'running', urls, alerts: [], cursor: 0, downloadedDocuments: 0,
      failedDocuments: 0, failureReasons: {}, startedAt: new Date(now).toISOString(),
    };
    await saveCapIngestState(kv, state);
  }

  const end = Math.min(state.cursor + CAP_BATCH_SIZE, state.urls.length);
  for (let i = state.cursor; i < end; i++) {
    const response = await fetch(state.urls[i], {
      headers: { 'User-Agent': 'ClimaGo/1.0' },
      cf: { cacheTtlByStatus: { '200-299': 0, '400-599': 0 } },
      signal: AbortSignal.timeout(12000),
    }).catch(error => ({ ok: false, status: 0, networkError: error }));
    if (response.status === 429) {
      const retrySeconds = retryAfterSeconds(response);
      state.status = 'waiting';
      state.retryAt = Date.now() + retrySeconds * 1000;
      await saveCapIngestState(kv, state);
      return { status: 'waiting-rate-limit', retryAt: state.retryAt, cursor: state.cursor, total: state.urls.length, downloaded: state.downloadedDocuments };
    }
    if (!response.ok) {
      state.failedDocuments++;
      const reason = response.networkError ? 'network_error' : 'http_' + response.status;
      state.failureReasons[reason] = (state.failureReasons[reason] || 0) + 1;
      state.cursor = i + 1;
      continue;
    }
    const xml = await response.text();
    const parsed = parseCap(xml, 0, 0);
    if (!isValidCapDocument(xml) || !parsed.length) {
      state.failedDocuments++;
      state.failureReasons.invalid_cap_document = (state.failureReasons.invalid_cap_document || 0) + 1;
    } else {
      state.downloadedDocuments++;
      state.alerts.push(...parsed);
    }
    state.cursor = i + 1;
  }

  state.status = 'running';
  delete state.retryAt;
  if (state.cursor < state.urls.length) {
    await saveCapIngestState(kv, state);
    return { status: 'running', cursor: state.cursor, total: state.urls.length, downloaded: state.downloadedDocuments, failed: state.failedDocuments };
  }

  if (state.failedDocuments > 0 || state.downloadedDocuments !== state.urls.length) {
    state.status = 'failed';
    await saveCapIngestState(kv, state);
    return { status: 'failed', cursor: state.cursor, total: state.urls.length, downloaded: state.downloadedDocuments, failed: state.failedDocuments, failureReasons: state.failureReasons };
  }
  const alerts = currentCapAlerts(state.alerts, Date.now());
  // Conservamos los documentos CAP recibidos para transmitir también Update/Cancel.
  // La vista pública consume `alerts` (solo vigentes); el puente CAP→Push consume `records`.
  const snapshot = {
    source: 'SMN / CAP', generatedAt: state.startedAt,
    records: state.alerts,
    completedAt: new Date().toISOString(), feedItemsFound: state.urls.length,
    attemptedDocuments: state.cursor, downloadedDocuments: state.downloadedDocuments,
    failedDocuments: 0, coverageComplete: true, status: 'complete', alerts,
  };
  const serialized = JSON.stringify(snapshot);
  if (new TextEncoder().encode(serialized).byteLength > CAP_SNAPSHOT_MAX_BYTES) {
    state.status = 'failed';
    state.failureReasons.snapshot_too_large = 1;
    await saveCapIngestState(kv, state);
    return { status: 'failed', reason: 'snapshot-too-large' };
  }
  await kv.put(CAP_SNAPSHOT_KEY, serialized);
  state.status = 'complete';
  state.completedAt = snapshot.completedAt;
  await saveCapIngestState(kv, state);
  return { status: 'complete', total: state.urls.length, downloaded: state.downloadedDocuments, alerts: alerts.length };
}

export async function getAlerts(lat, lon, kv) {
  const snapshot = await readCapSnapshot(kv);
  const generatedAt = snapshot?.completedAt || null;
  if (!snapshot) {
    return {
      source: 'SMN / CAP', generatedAt, location: { lat, lon },
      feedItemsFound: 0, attemptedDocuments: 0, downloadedDocuments: 0,
      failedDocuments: 0, coverageComplete: false, rateLimited: false,
      status: 'snapshot-unavailable', alerts: [], activeForLocation: [],
      dataStatus: 'unavailable',
    };
  }
  const alerts = snapshot.alerts.map(alert => {
    const areas = (alert.areas || []).map(area => {
      const polygons = area.geometry?.coordinates || [];
      const affected = polygons.some(polygon => polygon.some(ring => insidePolygon(lon, lat, ring)));
      return { ...area, affected };
    });
    return { ...alert, areas, affectsLocation: areas.some(area => area.affected) };
  });
  const activeForLocation = alerts.filter(alert => alert.affectsLocation);
  return {
    ...snapshot, location: { lat, lon },
    alerts, activeForLocation,
    attemptedDocuments: snapshot.attemptedDocuments,
    downloadedDocuments: snapshot.downloadedDocuments,
    failedDocuments: snapshot.failedDocuments,
    rateLimited: false,
    dataStatus: 'ok',
  };
}


const SUBSCRIPTION_PREFIX = 'subscription:';
const SENT_PREFIX = 'sent:';
const MAX_SUBSCRIPTIONS = 1000;
const MAX_PUSH_HISTORY = 500;

function isAllowedAppOrigin(origin, env) {
  if (!origin) return false;
  if (env.APP_ORIGIN && origin === env.APP_ORIGIN) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' &&
      (parsed.hostname === 'climago.pages.dev' || parsed.hostname.endsWith('.climago.pages.dev'));
  } catch { return false; }
}

function jsonForOrigin(data, status, request, env, extra = {}) {
  const origin = request.headers.get('Origin') || '';
  const allowed = isAllowedAppOrigin(origin, env);
  return json(data, status, {
    ...extra,
    'Access-Control-Allow-Origin': allowed ? origin : 'null',
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
}

function validCoordinates(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) &&
    Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
}

function validSubscription(value) {
  return value && typeof value === 'object' &&
    typeof value.endpoint === 'string' &&
    value.endpoint.startsWith('https://') &&
    value.keys && typeof value.keys.p256dh === 'string' &&
    typeof value.keys.auth === 'string';
}

function isEffectiveNow(alert, now = Date.now()) {
  const starts = [alert.effective, alert.onset]
    .map(value => value ? Date.parse(value) : NaN)
    .filter(Number.isFinite);
  // CAP effective y onset pueden diferir: el aviso no comienza hasta la fecha más tardía.
  return starts.length > 0 && Math.max(...starts) <= now;
}

// Nivel interno ClimaGo: prevalece el color SAT explícito del SMN.
// Si no está escrito, se usa una equivalencia conservadora con CAP severity.
export function getAlertLevel(alert) {
  const colorMap = value => {
    const normalized = String(value || '').trim().toLowerCase();
    if (/^(amarillo|amarilla|yellow)$/.test(normalized)) return 'amarillo';
    if (/^(naranja|orange)$/.test(normalized)) return 'naranja';
    if (/^(rojo|roja|red)$/.test(normalized)) return 'rojo';
    if (/^(verde|green)$/.test(normalized)) return 'verde';
    return null;
  };

  // Primera opción: parámetro CAP del emisor cuyo nombre declara explícitamente
  // que contiene el color o nivel SAT. No inferimos colores desde CAP severity.
  for (const parameter of (Array.isArray(alert.parameters) ? alert.parameters : [])) {
    if (!/(color|colour|nivel|level|alerta|alert)/i.test(String(parameter.name || ''))) continue;
    const color = colorMap(parameter.value);
    if (color) return color;
  }

  // Segunda opción: color escrito explícitamente como nivel en texto oficial.
  const text = [alert.headline, alert.event, alert.description].filter(Boolean).join(' ');
  const explicit = text.match(/(?:alerta|nivel)\s+(rojo|roja|naranja|amarillo|amarilla|verde)/i);
  if (explicit) return colorMap(explicit[1]);

  // CAP severity (Extreme/Severe/Moderate/Minor) no equivale por sí solo
  // al semáforo SAT del SMN. Si el color no está documentado, queda desconocido.
  return 'desconocido';
}

export function referencedIdentifiers(references) {
  return String(references || '').trim().split(/\s+/).filter(Boolean)
    .map(item => item.split(',')[1] || '').filter(Boolean);
}


export function currentCapAlerts(records, now = Date.now()) {
  const list = Array.isArray(records) ? records : [];
  const cancelledIdentifiers = new Set(
    list.filter(alert => String(alert.msgType || '').toLowerCase() === 'cancel')
      .flatMap(alert => referencedIdentifiers(alert.references))
  );
  const updatedIdentifiers = new Set(
    list.filter(alert => String(alert.msgType || '').toLowerCase() === 'update')
      .flatMap(alert => referencedIdentifiers(alert.references))
  );
  const active = list.filter(alert => {
    const identifier = alert.identifier;
    const messageType = String(alert.msgType || '').toLowerCase();
    const status = String(alert.status || '').toLowerCase();
    const expiry = alert.expires ? Date.parse(alert.expires) : NaN;
    return Boolean(identifier) &&
      status === 'actual' &&
      messageType !== 'cancel' &&
      !cancelledIdentifiers.has(identifier) &&
      !updatedIdentifiers.has(identifier) &&
      (!alert.expires || (Number.isFinite(expiry) && expiry >= now));
  });
  const unique = [...new Map(active.map(alert => [alert.identifier, alert])).values()];
  unique.sort((a, b) => Number(b.affectsLocation) - Number(a.affectsLocation));
  return unique;
}

// Solo Naranja/Rojo generan Push. Amarillo permanece visible dentro de ClimaGo.
export function isRelevantForPush(alert, now = Date.now()) {
  const status = String(alert.status || '').toLowerCase();
  const msgType = String(alert.msgType || '').toLowerCase();
  const scope = String(alert.scope || '').toLowerCase();
  const urgency = String(alert.urgency || '').toLowerCase();
  const certainty = String(alert.certainty || '').toLowerCase();
  const expires = Date.parse(alert.expires || '');

  if (status !== 'actual' || !['alert', 'update'].includes(msgType) || scope !== 'public') return false;
  if (!alert.identifier || !alert.affectsLocation || !isEffectiveNow(alert, now)) return false;
  if (!Number.isFinite(expires) || expires <= now) return false;
  if (!['immediate', 'expected'].includes(urgency)) return false;
  if (!['observed', 'likely'].includes(certainty)) return false;
  return ['naranja', 'rojo'].includes(getAlertLevel(alert));
}

async function saveSubscription(request, env) {
  if (!env.ALERTS_KV) return jsonForOrigin({ error: 'El almacenamiento de suscripciones no está configurado.' }, 503, request, env);
  const origin = request.headers.get('Origin') || '';
  if (!isAllowedAppOrigin(origin, env)) return jsonForOrigin({ error: 'Origen no autorizado.' }, 403, request, env);
  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > 12000) return jsonForOrigin({ error: 'Solicitud demasiado grande.' }, 413, request, env);
  let body;
  try { body = await request.json(); } catch { return jsonForOrigin({ error: 'JSON inválido.' }, 400, request, env); }
  const subscription = body?.subscription;
  const lat = Number(body?.lat), lon = Number(body?.lon);
  if (!validSubscription(subscription) || !validCoordinates(lat, lon)) {
    return jsonForOrigin({ error: 'Se requiere una suscripción Push válida y coordenadas lat/lon válidas.' }, 400, request, env);
  }
  const id = await sha256Hex(subscription.endpoint);
  const record = {
    id, subscription, lat, lon,
    locationName: String(body.locationName || 'Ubicación guardada').slice(0, 100),
    updatedAt: new Date().toISOString(),
  };
  await env.ALERTS_KV.put(SUBSCRIPTION_PREFIX + id, JSON.stringify(record));
  return jsonForOrigin({ ok: true, id }, 201, request, env);
}


async function sendTestPush(request, env) {
  if (!env.ALERTS_KV) return jsonForOrigin({ error: 'El almacenamiento de suscripciones no está configurado.' }, 503, request, env);
  const origin = request.headers.get('Origin') || '';
  if (!isAllowedAppOrigin(origin, env)) return jsonForOrigin({ error: 'Origen no autorizado.' }, 403, request, env);
  let body;
  try { body = await request.json(); } catch { return jsonForOrigin({ error: 'JSON inválido.' }, 400, request, env); }
  if (typeof body?.endpoint !== 'string' || !body.endpoint.startsWith('https://')) return jsonForOrigin({ error: 'Endpoint de suscripción inválido.' }, 400, request, env);
  const id = await sha256Hex(body.endpoint);
  const raw = await env.ALERTS_KV.get(SUBSCRIPTION_PREFIX + id);
  if (!raw) return jsonForOrigin({ error: 'No encontramos esta suscripción guardada. Volvé a activar las notificaciones.' }, 404, request, env);
  let record;
  try { record = JSON.parse(raw); } catch { return jsonForOrigin({ error: 'La suscripción guardada está dañada.' }, 500, request, env); }
  const testKey = 'test:' + id;
  const previous = Number(await env.ALERTS_KV.get(testKey) || 0);
  if (Date.now() - previous < 60000) return jsonForOrigin({ error: 'Esperá un minuto antes de enviar otra prueba.' }, 429, request, env);
  if (!env.VAPID_SERVER_PUBLIC_KEY || !env.VAPID_SERVER_PRIVATE_KEY) return jsonForOrigin({ error: 'Faltan las claves VAPID del Worker.' }, 503, request, env);
  const { buildPushPayload } = await import('@block65/webcrypto-web-push');
  const payload = await buildPushPayload({
    data: JSON.stringify({ title: 'Prueba de notificación · ClimaGo', body: 'La conexión Push de este teléfono está funcionando correctamente.', tag: 'climago-push-test', url: '/?page=alerts' }),
    options: { ttl: 120, urgency: 'high' },
  }, record.subscription, {
    subject: env.VAPID_SUBJECT || 'mailto:soporte@climago.app',
    publicKey: env.VAPID_SERVER_PUBLIC_KEY,
    privateKey: env.VAPID_SERVER_PRIVATE_KEY,
  });
  const response = await fetch(record.subscription.endpoint, payload);
  if (response.status === 404 || response.status === 410) {
    await env.ALERTS_KV.delete(SUBSCRIPTION_PREFIX + id);
    return jsonForOrigin({ error: 'El servicio Push informó que la suscripción venció. Hay que registrarla nuevamente.' }, 410, request, env);
  }
  if (!response.ok) return jsonForOrigin({ error: 'El servicio Push respondió HTTP ' + response.status + '.' }, 502, request, env);
  await env.ALERTS_KV.put(testKey, String(Date.now()), { expirationTtl: 300 });
  return jsonForOrigin({ ok: true, status: response.status }, 200, request, env);
}

async function removeSubscription(request, env) {
  if (!env.ALERTS_KV) return jsonForOrigin({ error: 'El almacenamiento de suscripciones no está configurado.' }, 503, request, env);
  const origin = request.headers.get('Origin') || '';
  if (!isAllowedAppOrigin(origin, env)) return jsonForOrigin({ error: 'Origen no autorizado.' }, 403, request, env);
  let body;
  try { body = await request.json(); } catch { return jsonForOrigin({ error: 'JSON inválido.' }, 400, request, env); }
  if (typeof body?.endpoint !== 'string' || !body.endpoint.startsWith('https://')) {
    return jsonForOrigin({ error: 'Endpoint de suscripción inválido.' }, 400, request, env);
  }
  const id = await sha256Hex(body.endpoint);
  await Promise.all([
    env.ALERTS_KV.delete(SUBSCRIPTION_PREFIX + id),
    env.ALERTS_KV.delete(SENT_PREFIX + id),
  ]);
  return jsonForOrigin({ ok: true }, 200, request, env);
}

async function listSubscriptions(kv) {
  const records = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: SUBSCRIPTION_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys) {
      const raw = await kv.get(key.name);
      if (!raw) continue;
      try { records.push(JSON.parse(raw)); } catch { await kv.delete(key.name); }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && records.length < MAX_SUBSCRIPTIONS);
  return records.slice(0, MAX_SUBSCRIPTIONS);
}

async function sendAlertPush(record, alert, env) {
  const sentKey = SENT_PREFIX + record.id;
  let history = {};
  try { history = JSON.parse(await env.ALERTS_KV.get(sentKey) || '{}'); } catch {}
  if (history[alert.identifier]) return { skipped: true };

  const { buildPushPayload } = await import('@block65/webcrypto-web-push');
  const vapid = {
    subject: env.VAPID_SUBJECT || 'mailto:soporte@climago.app',
    publicKey: env.VAPID_SERVER_PUBLIC_KEY,
    privateKey: env.VAPID_SERVER_PRIVATE_KEY,
  };
  if (!vapid.publicKey || !vapid.privateKey) throw new Error('Faltan las claves VAPID del Worker.');

  const payload = await buildPushPayload({
    data: JSON.stringify({
      title: alert.headline || alert.event || 'Alerta meteorológica',
      body: alert.description || alert.instruction || 'El SMN emitió un aviso para una zona que tenés guardada.',
      tag: 'smn-' + await sha256Hex(alert.identifier).then(x => x.slice(0, 24)),
      url: '/?page=alerts',
      event: alert.event || '',
      severity: alert.severity || 'Unknown',
      expires: alert.expires || null,
    }),
    options: { ttl: 900, urgency: 'high' },
  }, record.subscription, vapid);

  const response = await fetch(record.subscription.endpoint, payload);
  if (response.status === 404 || response.status === 410) {
    await Promise.all([
      env.ALERTS_KV.delete(SUBSCRIPTION_PREFIX + record.id),
      env.ALERTS_KV.delete(sentKey),
    ]);
    return { removed: true, status: response.status };
  }
  if (!response.ok) throw new Error('Push endpoint respondió HTTP ' + response.status);

  history[alert.identifier] = new Date().toISOString();
  const entries = Object.entries(history).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, MAX_PUSH_HISTORY);
  await env.ALERTS_KV.put(sentKey, JSON.stringify(Object.fromEntries(entries)));
  return { sent: true, status: response.status };
}

export async function runScheduledAlerts(env) {
  if (!env.ALERTS_KV) throw new Error('Falta el binding KV ALERTS_KV.');
  // La ingesta y normalización CAP no dependen de VAPID ni del estado del Worker Push.
  let ingestion;
  for (let batch = 0; batch < 10; batch++) {
    ingestion = await runCapIngestion(env);
    if (ingestion.status !== 'running') break;
  }
  if (ingestion?.status !== 'complete') {
    console.log('CAP→Push omitido: ingesta global no completa', JSON.stringify(ingestion));
    return { ingestion, pushConfigured: Boolean(env.PUSH_WORKER_URL && env.PREVIEW_INGEST_TOKEN), delivered: 0, failed: 0 };
  }
  if (!env.PUSH_WORKER_URL || !env.PREVIEW_INGEST_TOKEN) {
    return { ingestion, pushConfigured: false, delivered: 0, failed: 0 };
  }

  const snapshot = await readCapSnapshot(env.ALERTS_KV);
  const records = snapshot?.records || snapshot?.alerts || [];
  // currentCapAlerts descarta mensajes Cancel; se reenvían aparte para invalidar
  // el estado previo en Push. Las alertas activas siguen filtradas por lifecycle.
  const alerts = [
    ...currentCapAlerts(records),
    ...records.filter(alert => String(alert.msgType || '').toLowerCase() === 'cancel' &&
      String(alert.status || '').toLowerCase() === 'actual'),
  ];
  const uniqueAlerts = [...new Map(alerts.map(alert => [alert.identifier, alert])).values()];
  let delivered = 0;
  let failed = 0;
  for (const alert of uniqueAlerts) {
    const deliveryId = await sha256Hex([alert.sender, alert.identifier, alert.sent, alert.msgType].join('|'));
    const response = await fetch(env.PUSH_WORKER_URL.replace(/\/$/, '') + '/internal/cap-alerts', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.PREVIEW_INGEST_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        schemaVersion: 1,
        source: 'SMN-CAP',
        deliveryId,
        sentAt: new Date().toISOString(),
        alert,
      }),
      signal: AbortSignal.timeout(15000),
    }).catch(error => ({ ok: false, status: 0, networkError: error }));
    if (!response.ok) {
      failed++;
      console.error('CAP→Push falló', alert.identifier, response.status, response.networkError ? String(response.networkError) : '');
      continue;
    }
    delivered++;
  }
  return { ingestion, pushConfigured: true, delivered, failed };
}

async function officialRadar(q) {
  const viewer = 'https://www.smn.gob.ar/radar/responsiveFrame';
  if (q.resource === 'radar-snapshot') {
    return json({
      provider: 'Servicio Meteorológico Nacional',
      mode: 'official-interactive-viewer',
      viewer,
      note: 'El SMN entrega el radar mediante su visor oficial interactivo; no se dispone aquí de una URL pública y estable de teselas para Leaflet.',
      updatedAt: new Date().toISOString(),
    }, 200, { 'Cache-Control': 'public, max-age=300' });
  }
  return json({
    error: 'No hay un endpoint público de teselas de radar SMN verificado para servir esta solicitud.',
    provider: 'Servicio Meteorológico Nacional',
    viewer,
    use: 'Incrustar el visor oficial SMN en la pantalla Radar de ClimaGo.',
  }, 410);
}


async function runPreviewConnectionProbe(env) {
  if (env.APP_ENV !== 'preview') return json({ error: 'No encontrado.' }, 404, { 'Cache-Control': 'no-store' });
  if (!env.PUSH_WORKER_URL || !env.PREVIEW_INGEST_TOKEN) {
    return json({ error: 'Falta la configuración CAP→Push de Preview.' }, 503, { 'Cache-Control': 'no-store' });
  }

  // Cancel sintético sin referencias: comprueba URL, autenticación, contrato e idempotencia
  // sin generar notificaciones ni modificar alertas reales.
  const alert = {
    identifier: 'urn:climago:preview-connection-probe',
    sender: 'climago-preview@climago.app',
    sent: '2026-12-18T00:00:00.000Z',
    status: 'Actual',
    msgType: 'Cancel',
    scope: 'Public',
    references: '',
    areas: [],
    parameters: [],
  };
  const deliveryId = await sha256Hex([alert.sender, alert.identifier, alert.sent, alert.msgType].join('|'));
  const response = await fetch(env.PUSH_WORKER_URL.replace(/\/$/, '') + '/internal/cap-alerts', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.PREVIEW_INGEST_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      schemaVersion: 1,
      source: 'SMN-CAP',
      deliveryId,
      sentAt: new Date().toISOString(),
      alert,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const responseText = await response.text();
  let result = null;
  try { result = JSON.parse(responseText); } catch {}
  return json({
    ok: response.ok,
    httpStatus: response.status,
    receiver: result,
    receiverBody: result ? undefined : responseText.slice(0, 1000),
    probe: 'synthetic-cancel-without-references',
    pushNotificationSent: false,
  }, response.ok ? 200 : 502, { 'Cache-Control': 'no-store' });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), q = Object.fromEntries(url.searchParams.entries());
    if (request.method === 'OPTIONS') {
      const origin = request.headers.get('Origin') || '';
      const allowed = isAllowedAppOrigin(origin, env);
      return new Response(null, { status: 204, headers: {
        'Access-Control-Allow-Origin': allowed ? origin : 'null',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Vary': 'Origin',
      }});
    }

    try {
      if (url.pathname === '/internal/preview-connection-probe' && request.method === 'POST') return await runPreviewConnectionProbe(env);
      if (url.pathname === '/internal/preview-connection-probe') return json({ error: 'Método no permitido.' }, 405, { 'Cache-Control': 'no-store' });
      if (q.resource === 'push-public-key' && request.method === 'GET') {
        if (!env.VAPID_SERVER_PUBLIC_KEY) return json({ error: 'La clave pública VAPID todavía no está configurada.' }, 503);
        return jsonForOrigin({ publicKey: env.VAPID_SERVER_PUBLIC_KEY }, 200, request, env, { 'Cache-Control': 'public, max-age=3600' });
      }
      if (q.resource === 'subscribe' && request.method === 'POST') return await saveSubscription(request, env);
      if (q.resource === 'unsubscribe' && request.method === 'POST') return await removeSubscription(request, env);
      if (q.resource === 'push-test' && request.method === 'POST') return await sendTestPush(request, env);
      if (request.method !== 'GET') return json({ error: 'Método no permitido.' }, 405);

      if (q.resource === 'ingest' && request.method === 'GET') {
        const supplied = request.headers.get('Authorization') || '';
        if (!env.INGEST_TOKEN || supplied !== 'Bearer ' + env.INGEST_TOKEN) {
          return json({ error: 'No autorizado.' }, 401, { 'Cache-Control': 'no-store' });
        }
        const result = await runCapIngestion(env);
        return json(result, 200, { 'Cache-Control': 'no-store' });
      }

      if (q.resource === 'health') return json({
        ok: true, service: 'ClimaGo API', time: new Date().toISOString(),
        pushStorageConfigured: Boolean(env.ALERTS_KV),
        pushKeysConfigured: Boolean(env.VAPID_SERVER_PUBLIC_KEY && env.VAPID_SERVER_PRIVATE_KEY),
      }, 200, { 'Cache-Control': 'no-store' });

      if (q.resource === 'alerts') {
        const origin = request.headers.get('Origin') || '';
        if (!isAllowedAppOrigin(origin, env)) {
          return jsonForOrigin({ error: 'Origen no autorizado.' }, 403, request, env, { 'Cache-Control': 'no-store' });
        }
        const lat = Number(q.lat), lon = Number(q.lon);
        if (!validCoordinates(lat, lon)) return jsonForOrigin({ error: 'Coordenadas lat/lon inválidas.' }, 400, request, env);
        const data = await getAlerts(lat, lon, env.ALERTS_KV);
        const dataStatus = data.coverageComplete ? 'ok' :
          data.rateLimited ? 'rate_limited' :
          data.status === 'unavailable' || data.status === 'snapshot-unavailable' || data.status === 'index-without-xml-links' ? 'unavailable' : 'partial';
        const cap = {
          ...data, dataStatus,
          diagnostics: {
            documentsFound: data.feedItemsFound || 0,
            documentsAttempted: data.attemptedDocuments || 0,
            documentsDownloaded: data.downloadedDocuments || 0,
            documentsFailed: data.failedDocuments || 0,
            coverageComplete: data.coverageComplete === true,
          },
        };
        const ttl = data.coverageComplete ? 120 : 60;
        return jsonForOrigin({ cap, testedAt: data.generatedAt, location: data.location }, 200, request, env, {
          'Cache-Control': 'no-store',
          ...(data.retryAfterSeconds ? { 'Retry-After': String(data.retryAfterSeconds) } : {}),
        });
      }
      if (q.resource === 'radar-snapshot' || q.resource === 'radar-tile') return await officialRadar(q);
      return json({ error: 'Recurso no reconocido. Usá resource=health, alerts, radar-snapshot, radar-tile o push-public-key.' }, 404);
    } catch (e) {
      console.error('ClimaGo Worker error:', e);
      return json({ error: 'No se pudo completar la solicitud.', detail: String(e?.message || e) }, 502, { 'Cache-Control': 'no-store' });
    }
  },

  async scheduled(controller, env) {
    try {
      const result = await runScheduledAlerts(env);
      console.log('ClimaGo Push schedule completado:', JSON.stringify({
        cron: controller.cron, scheduledTime: controller.scheduledTime, ...result,
      }));
    } catch (error) {
      console.error('ClimaGo Push schedule falló:', String(error?.stack || error));
      throw error;
    }
  },
};