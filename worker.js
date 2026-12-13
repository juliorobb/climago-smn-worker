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

async function getAlerts(lat, lon) {
  const generatedAt = new Date().toISOString();
  const emptyResult = (extra = {}) => ({
    source: 'SMN / CAP',
    generatedAt,
    location: { lat, lon },
    feedItemsFound: 0,
    attemptedDocuments: 0,
    downloadedDocuments: 0,
    failedDocuments: 0,
    coverageComplete: false,
    rateLimited: false,
    status: 'unavailable',
    alerts: [],
    activeForLocation: [],
    ...extra,
  });

  const feedRequestedAt = new Date().toISOString();
  const feedResponse = await fetch(CAP_FEED, {
    headers: { 'User-Agent': 'ClimaGo/1.0' },
    cf: { cacheTtlByStatus: { '200-299': 600, '400-599': 0 } },
    signal: AbortSignal.timeout(15000),
  });
  if (feedResponse.status === 429) {
    return emptyResult({
      rateLimited: true,
      status: 'temporarily-limited',
      message: 'El SMN limitó temporalmente la consulta del índice CAP.',
      retryAfterSeconds: 60,
    });
  }
  if (!feedResponse.ok) throw new Error('El índice CAP del SMN respondió HTTP ' + feedResponse.status);

  const feedFetchedAt = new Date().toISOString();
  const feedCacheStatus = feedResponse.headers.get('cf-cache-status') || null;
  const feedDateHeader = feedResponse.headers.get('date') || null;
  const feed = await feedResponse.text();
  const urls = extractCapUrls(feed);
  if (!urls.length) {
    if (isExplicitNoAlertsFeed(feed)) {
      return emptyResult({
        coverageComplete: true,
        status: 'complete',
        message: 'El feed oficial RSS CAP del SMN informa que no se han emitido avisos meteorológicos.',
      });
    }
    return emptyResult({
      feedRequestedAt, feedFetchedAt, feedHttpStatus: feedResponse.status,
      feedCacheStatus, feedDateHeader,
      status: 'index-without-xml-links',
      message: 'El índice del SMN respondió, pero no se detectaron enlaces XML CAP válidos ni una confirmación oficial de ausencia de avisos.',
    });
  }

  const results = [];
  let attemptedDocuments = 0;
  let downloadedDocuments = 0;
  let failedDocuments = 0;
  let rateLimited = false;
  const failedDocumentDetails = [];
  const documentFetchDiagnostics = [];

  // Lotes limitados: evita procesar cientos de documentos en serie.
  // El índice puede contener más de 200 XML; dos por vez prolongaba demasiado
  // la consulta interactiva y podía dejar la pantalla esperando varios minutos.
  const batchSize = 12;
  for (let i = 0; i < urls.length; i += batchSize) {
    const batch = await Promise.all(urls.slice(i, i + batchSize).map(async url => {
      attemptedDocuments++;
      const requestedAt = new Date().toISOString();
      const started = Date.now();
      try {
        const r = await fetch(url, {
          headers: { 'User-Agent': 'ClimaGo/1.0' },
          cf: { cacheTtlByStatus: { '200-299': 600, '400-599': 0 } },
          signal: AbortSignal.timeout(10000),
        });
        const durationMs = Date.now() - started;
        const detail = {
          url, requestedAt, completedAt: new Date().toISOString(),
          httpStatus: r.status, durationMs,
          cacheStatus: r.headers.get('cf-cache-status') || null,
          dateHeader: r.headers.get('date') || null,
        };
        if (documentFetchDiagnostics.length < 250) documentFetchDiagnostics.push(detail);
        if (r.status === 429) {
          if (failedDocumentDetails.length < 100) failedDocumentDetails.push({ ...detail, error: 'HTTP 429 rate limited' });
          return { rateLimited: true, alerts: [] };
        }
        if (!r.ok) {
          if (failedDocumentDetails.length < 100) failedDocumentDetails.push({ ...detail, error: 'HTTP ' + r.status });
          return { failed: true, alerts: [] };
        }
        downloadedDocuments++;
        const xml = await r.text();
        try {
          return { alerts: parseCap(xml, lat, lon) };
        } catch (error) {
          if (failedDocumentDetails.length < 100) failedDocumentDetails.push({ ...detail, error: 'CAP parse: ' + String(error?.message || error) });
          return { failed: true, alerts: [] };
        }
      } catch (error) {
        const detail = {
          url, requestedAt, completedAt: new Date().toISOString(),
          durationMs: Date.now() - started,
          error: String(error?.name || 'FetchError') + ': ' + String(error?.message || error),
        };
        if (failedDocumentDetails.length < 100) failedDocumentDetails.push(detail);
        if (documentFetchDiagnostics.length < 250) documentFetchDiagnostics.push(detail);
        return { failed: true, alerts: [] };
      }
    }));

    for (const item of batch) {
      results.push(...item.alerts);
      if (item.failed) failedDocuments++;
      if (item.rateLimited) rateLimited = true;
    }
    // No seguir descargando documentos una vez que el SMN informa HTTP 429.
    if (rateLimited) break;
  }

  const now = Date.now();
  // Los mensajes CAP Cancel contienen referencias al aviso original.
  // Se eliminan del conjunto activo los identificadores cancelados, aunque el
  // documento original siga apareciendo temporalmente en el índice del SMN.
  const unique = currentCapAlerts(results, now);

  const coverageComplete = attemptedDocuments === urls.length &&
    downloadedDocuments === urls.length &&
    failedDocuments === 0 &&
    !rateLimited;

  return {
    source: 'SMN / CAP',
    generatedAt,
    feedRequestedAt, feedFetchedAt, feedHttpStatus: feedResponse.status,
    feedCacheStatus, feedDateHeader,
    location: { lat, lon },
    feedItemsFound: urls.length,
    attemptedDocuments,
    downloadedDocuments,
    failedDocuments,
    failedDocumentDetails,
    documentFetchDiagnostics,
    coverageComplete,
    rateLimited,
    status: coverageComplete ? 'complete' : (rateLimited ? 'partial-rate-limited' : 'partial'),
    alerts: unique,
    activeForLocation: unique.filter(a => a.affectsLocation),
    ...(rateLimited ? { retryAfterSeconds: 60 } : {}),
  };
}


const SUBSCRIPTION_PREFIX = 'subscription:';
const SENT_PREFIX = 'sent:';
const MAX_SUBSCRIPTIONS = 1000;
const MAX_PUSH_HISTORY = 500;

const AUTOMATION_TEST_PREFIX = 'automation:test-pending:';
const AUTOMATION_TEST_RESULT_KEY = 'automation:last-test';
const AUTOMATION_TEST_TTL_SECONDS = 24 * 60 * 60;
export function buildAutomationTestAlert(lat, lon, now = Date.now()) {
  const effective = new Date(now - 60000).toISOString();
  const expires = new Date(now + 15 * 60000).toISOString();
  const xml = `<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
    <identifier>climago-automation-test-${now}</identifier>
    <sender>climago-automation-test</sender><sent>${effective}</sent>
    <status>Actual</status><msgType>Alert</msgType><scope>Public</scope>
    <info><event>Prueba automática del sistema de alertas</event>
      <headline>PRUEBA AUTOMÁTICA · ClimaGo</headline>
      <description>Notificación simulada: el proceso programado del Worker llegó a este teléfono. No es una alerta meteorológica oficial.</description>
      <severity>Severe</severity><urgency>Immediate</urgency><certainty>Likely</certainty>
      <effective>${effective}</effective><expires>${expires}</expires>
      <parameter><valueName>SAT_COLOR</valueName><value>Naranja</value></parameter>
      <area><areaDesc>Zona de prueba</areaDesc><circle>${lat},${lon} 25</circle></area>
    </info></alert>`;
  return parseCap(xml, lat, lon)[0];
}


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


async function pushProviderFailure(response, endpoint) {
  let provider = 'desconocido';
  try { provider = new URL(endpoint).hostname; } catch {}
  let detail = '';
  try {
    detail = (await response.clone().text()).replace(/[\\r\\n\\t]+/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 300);
  } catch {}
  return [
    'Proveedor Push: ' + provider,
    'HTTP ' + response.status,
    response.statusText || '',
    detail ? 'Respuesta: ' + detail : '',
  ].filter(Boolean).join(' · ');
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
  if (!response.ok) return jsonForOrigin({ error: 'No se pudo entregar la notificación: ' + await pushProviderFailure(response, record.subscription.endpoint) }, 502, request, env);
  await env.ALERTS_KV.put(testKey, String(Date.now()), { expirationTtl: 300 });
  return jsonForOrigin({ ok: true, status: response.status }, 200, request, env);
}


async function queueAutomationTest(request, env) {
  if (env.APP_ENV !== 'automation-test') {
    return jsonForOrigin({ error: 'La prueba automática solo está disponible en el entorno aislado.' }, 404, request, env);
  }
  if (!env.ALERTS_KV) return jsonForOrigin({ error: 'El almacenamiento de pruebas no está configurado.' }, 503, request, env);
  const origin = request.headers.get('Origin') || '';
  if (!isAllowedAppOrigin(origin, env)) return jsonForOrigin({ error: 'Origen no autorizado.' }, 403, request, env);
  let body;
  try { body = await request.json(); } catch { return jsonForOrigin({ error: 'JSON inválido.' }, 400, request, env); }
  if (body?.confirm !== 'CLIMAGO_AUTOMATION_TEST') {
    return jsonForOrigin({ error: 'Falta la confirmación explícita de prueba automática.' }, 400, request, env);
  }
  const subscriptions = await listSubscriptions(env.ALERTS_KV);
  const eligible = subscriptions.filter(record =>
    validCoordinates(Number(record.lat), Number(record.lon)) && validSubscription(record.subscription));
  if (!eligible.length) return jsonForOrigin({ error: 'No hay suscripciones válidas en el entorno de pruebas.' }, 404, request, env);
  const queuedAt = new Date().toISOString();
  const existing = await env.ALERTS_KV.get(AUTOMATION_TEST_PREFIX + eligible[0].id);
  if (existing) return jsonForOrigin({ error: 'Ya hay una prueba automática pendiente. Consultá el diagnóstico antes de crear otra.' }, 409, request, env);
  const requestId = 'climago-auto-test-' + Date.now();
  for (const record of eligible) {
    await env.ALERTS_KV.put(AUTOMATION_TEST_PREFIX + record.id, JSON.stringify({
      requestId, queuedAt, expiresAt: Date.now() + AUTOMATION_TEST_TTL_SECONDS * 1000,
    }), { expirationTtl: AUTOMATION_TEST_TTL_SECONDS });
  }
  await env.ALERTS_KV.put(AUTOMATION_TEST_RESULT_KEY, JSON.stringify({
    requestId, status: 'queued', queued: eligible.length, queuedAt,
    expiresAt: new Date(Date.now() + AUTOMATION_TEST_TTL_SECONDS * 1000).toISOString(),
  }), { expirationTtl: 7 * 24 * 60 * 60 });
  return jsonForOrigin({
    ok: true, requestId, queued: eligible.length, queuedAt,
    expiresInSeconds: AUTOMATION_TEST_TTL_SECONDS,
    message: 'Prueba simulada en cola durante 24 horas. El Cron la enviará automáticamente; no es una alerta oficial.',
  }, 202, request, env, { 'Cache-Control': 'no-store' });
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
  if (!response.ok) throw new Error('No se pudo entregar la alerta: ' + await pushProviderFailure(response, record.subscription.endpoint));

  history[alert.identifier] = new Date().toISOString();
  const entries = Object.entries(history).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, MAX_PUSH_HISTORY);
  await env.ALERTS_KV.put(sentKey, JSON.stringify(Object.fromEntries(entries)));
  return { sent: true, status: response.status };
}

async function runScheduledAlerts(env) {
  if (!env.ALERTS_KV) throw new Error('Falta el binding KV ALERTS_KV.');
  if (!env.VAPID_SERVER_PUBLIC_KEY || !env.VAPID_SERVER_PRIVATE_KEY) throw new Error('Faltan las claves VAPID.');
  const subscriptions = await listSubscriptions(env.ALERTS_KV);
  const diagnostics = {
    subscriptions: subscriptions.length, locations: 0, sent: 0,
    capQueries: [], pushErrors: [], automationTest: { queued: 0, sent: 0, failed: 0, expired: 0 },
  };

  // La prueba simulada se procesa dentro del Cron real, con el mismo constructor
  // de payload, suscripción, VAPID y proveedor Push que una alerta oficial.
  for (const record of subscriptions) {
    const pendingKey = AUTOMATION_TEST_PREFIX + record.id;
    const raw = await env.ALERTS_KV.get(pendingKey);
    if (!raw) continue;
    diagnostics.automationTest.queued++;
    try {
      const pending = JSON.parse(raw);
      if (Number(pending.expiresAt) < Date.now()) {
        diagnostics.automationTest.expired++;
        await env.ALERTS_KV.delete(pendingKey);
        continue;
      }
      const alert = buildAutomationTestAlert(Number(record.lat), Number(record.lon));
      if (!alert || !isRelevantForPush(alert)) throw new Error('La alerta CAP simulada no superó el filtro de ubicación, vigencia y nivel.');
      const outcome = await sendAlertPush(record, alert, env);
      if (outcome.sent) diagnostics.automationTest.sent++;
      await env.ALERTS_KV.put(AUTOMATION_TEST_RESULT_KEY, JSON.stringify({
        requestId: pending.requestId, status: outcome.sent ? 'sent' : 'failed',
        queuedAt: pending.queuedAt, processedAt: new Date().toISOString(),
        subscriptions: 1, sent: outcome.sent ? 1 : 0,
        providerHttpStatus: outcome.status || null,
      }), { expirationTtl: 7 * 24 * 60 * 60 });
      await env.ALERTS_KV.delete(pendingKey);
    } catch (error) {
      diagnostics.automationTest.failed++;
      const message = String(error?.message || error);
      diagnostics.pushErrors.push({ subscriptionId: record.id, phase: 'automation-test', error: message });
      await env.ALERTS_KV.put(AUTOMATION_TEST_RESULT_KEY, JSON.stringify({
        requestId: (() => { try { return JSON.parse(raw).requestId; } catch { return null; } })(),
        status: 'failed', processedAt: new Date().toISOString(),
        subscriptions: 1, sent: 0, error: message,
      }), { expirationTtl: 7 * 24 * 60 * 60 });
      await env.ALERTS_KV.delete(pendingKey);
    }
  }

  // Una sola consulta CAP por ubicación única, aunque haya varios teléfonos suscriptos allí.
  const locations = new Map();
  for (const record of subscriptions) {
    if (!validCoordinates(Number(record.lat), Number(record.lon)) || !validSubscription(record.subscription)) continue;
    const key = Number(record.lat).toFixed(5) + ',' + Number(record.lon).toFixed(5);
    if (!locations.has(key)) locations.set(key, { lat: Number(record.lat), lon: Number(record.lon), records: [] });
    locations.get(key).records.push(record);
  }
  diagnostics.locations = locations.size;

  for (const location of locations.values()) {
    const locationDiagnostic = {
      lat: location.lat, lon: location.lon,
      feedItemsFound: 0, attemptedDocuments: 0, downloadedDocuments: 0,
      failedDocuments: 0, coverageComplete: false, status: 'not-queried',
      activeForLocation: 0, selectedForPush: 0, sent: 0, skippedReason: null,
    };
    try {
      const result = await getAlerts(location.lat, location.lon);
      Object.assign(locationDiagnostic, {
        feedItemsFound: result.feedItemsFound || 0,
        attemptedDocuments: result.attemptedDocuments || 0,
        downloadedDocuments: result.downloadedDocuments || 0,
        failedDocuments: result.failedDocuments || 0,
        coverageComplete: result.coverageComplete === true,
        status: result.status,
        activeForLocation: result.activeForLocation?.length || 0,
      });
      if (!result.coverageComplete) {
        locationDiagnostic.skippedReason = 'CAP catalog incompleto o no verificable';
        diagnostics.capQueries.push(locationDiagnostic);
        continue;
      }
      const active = result.activeForLocation.filter(alert => isRelevantForPush(alert));
      locationDiagnostic.selectedForPush = active.length;
      for (const record of location.records) {
        for (const alert of active) {
          try {
            const outcome = await sendAlertPush(record, alert, env);
            if (outcome.sent) {
              diagnostics.sent++;
              locationDiagnostic.sent++;
            }
          } catch (error) {
            diagnostics.pushErrors.push({
              subscriptionId: record.id, alertIdentifier: alert.identifier,
              phase: 'official-alert', error: String(error?.message || error),
            });
          }
        }
      }
      if (!active.length) locationDiagnostic.skippedReason = 'No hay alertas vigentes elegibles para Push en esta ubicación';
    } catch (error) {
      locationDiagnostic.status = 'error';
      locationDiagnostic.skippedReason = String(error?.message || error);
    }
    diagnostics.capQueries.push(locationDiagnostic);
  }
  return diagnostics;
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
      if (q.resource === 'push-public-key' && request.method === 'GET') {
        if (!env.VAPID_SERVER_PUBLIC_KEY) return json({ error: 'La clave pública VAPID todavía no está configurada.' }, 503);
        return jsonForOrigin({ publicKey: env.VAPID_SERVER_PUBLIC_KEY }, 200, request, env, { 'Cache-Control': 'public, max-age=3600' });
      }
      if (q.resource === 'subscribe' && request.method === 'POST') return await saveSubscription(request, env);
      if (q.resource === 'unsubscribe' && request.method === 'POST') return await removeSubscription(request, env);
      if (q.resource === 'push-test' && request.method === 'POST') return await sendTestPush(request, env);
      if (q.resource === 'automation-test-queue' && request.method === 'POST') return await queueAutomationTest(request, env);
      if (request.method !== 'GET') return json({ error: 'Método no permitido.' }, 405);

      if (q.resource === 'health') {
        let lastScheduled = null, automationTest = null;
        if (env.ALERTS_KV) {
          try {
            const raw = await env.ALERTS_KV.get('automation:last-scheduled');
            if (raw) lastScheduled = JSON.parse(raw);
            const testRaw = await env.ALERTS_KV.get(AUTOMATION_TEST_RESULT_KEY);
            if (testRaw) automationTest = JSON.parse(testRaw);
          } catch {}
        }
        return json({
          ok: true, service: 'ClimaGo API', time: new Date().toISOString(),
          pushStorageConfigured: Boolean(env.ALERTS_KV),
          pushKeysConfigured: Boolean(env.VAPID_SERVER_PUBLIC_KEY && env.VAPID_SERVER_PRIVATE_KEY),
          lastScheduled, automationTest,
        }, 200, { 'Cache-Control': 'no-store' });
      }

      if (q.resource === 'alerts') {
        const origin = request.headers.get('Origin') || '';
        if (!isAllowedAppOrigin(origin, env)) {
          return jsonForOrigin({ error: 'Origen no autorizado.' }, 403, request, env, { 'Cache-Control': 'no-store' });
        }
        const lat = Number(q.lat), lon = Number(q.lon);
        if (!validCoordinates(lat, lon)) return jsonForOrigin({ error: 'Coordenadas lat/lon inválidas.' }, 400, request, env);
        const data = await getAlerts(lat, lon);
        const dataStatus = data.coverageComplete ? 'ok' :
          data.rateLimited ? 'rate_limited' :
          data.status === 'unavailable' || data.status === 'index-without-xml-links' ? 'unavailable' : 'partial';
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
      return json({ error: 'Recurso no reconocido. Usá resource=health, alerts, radar-snapshot, radar-tile, push-public-key o automation-test-queue.' }, 404);
    } catch (e) {
      console.error('ClimaGo Worker error:', e);
      return json({ error: 'No se pudo completar la solicitud.', detail: String(e?.message || e) }, 502, { 'Cache-Control': 'no-store' });
    }
  },

  async scheduled(controller, env) {
    const startedAt = new Date().toISOString();
    try {
      const result = await runScheduledAlerts(env);
      const diagnostic = {
        status: 'success', cron: controller.cron,
        scheduledTime: controller.scheduledTime, startedAt,
        completedAt: new Date().toISOString(), ...result,
      };
      if (env.ALERTS_KV) {
        await env.ALERTS_KV.put('automation:last-scheduled', JSON.stringify(diagnostic), { expirationTtl: 604800 });
      }
      console.log('ClimaGo Push schedule completado:', JSON.stringify(diagnostic));
    } catch (error) {
      const diagnostic = {
        status: 'error', cron: controller.cron,
        scheduledTime: controller.scheduledTime, startedAt,
        completedAt: new Date().toISOString(),
        error: String(error?.message || error),
      };
      try {
        if (env.ALERTS_KV) await env.ALERTS_KV.put('automation:last-scheduled', JSON.stringify(diagnostic), { expirationTtl: 604800 });
      } catch (storageError) {
        console.error('No se pudo guardar el diagnóstico del Cron:', String(storageError));
      }
      console.error('ClimaGo Push schedule falló:', String(error?.stack || error));
      throw error;
    }
  },
};
