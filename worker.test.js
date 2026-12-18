import test from 'node:test';
import assert from 'node:assert/strict';
import { getAlertLevel, isRelevantForPush, referencedIdentifiers, currentCapAlerts, parseCap, isValidCapDocument, isExplicitNoAlertsFeed, getAlerts, runCapIngestion, runScheduledAlerts } from './worker.js';

const NOW = Date.parse('2026-11-15T15:00:00Z');
const base = {
  identifier: 'smn-alert-1', status: 'Actual', msgType: 'Alert', scope: 'Public',
  affectsLocation: true, effective: '2026-11-15T14:00:00Z',
  expires: '2026-11-15T18:00:00Z', urgency: 'Expected',
  certainty: 'Likely', severity: 'Severe', headline: 'Tormentas fuertes',
};

test('CAP Severe sin color SAT explícito queda desconocido y no genera Push', () => {
  assert.equal(getAlertLevel(base), 'desconocido');
  assert.equal(isRelevantForPush(base, NOW), false);
});
test('un parámetro CAP explícito fija el color naranja y habilita Push', () => {
  const alert = { ...base, parameters: [{ name: 'SAT_COLOR', value: 'Naranja' }] };
  assert.equal(getAlertLevel(alert), 'naranja');
  assert.equal(isRelevantForPush(alert, NOW), true);
});
test('un parámetro CAP explícito amarillo prevalece sobre CAP Severe', () => {
  const alert = { ...base, parameters: [{ name: 'SAT_NIVEL', value: 'Amarillo' }] };
  assert.equal(getAlertLevel(alert), 'amarillo');
  assert.equal(isRelevantForPush(alert, NOW), false);
});
test('CAP Extreme sin color SAT explícito queda desconocido', () => {
  const alert = { ...base, severity: 'Extreme' };
  assert.equal(getAlertLevel(alert), 'desconocido');
  assert.equal(isRelevantForPush(alert, NOW), false);
});
test('un nivel rojo explícito en el texto oficial permite Push', () => {
  const alert = { ...base, headline: 'Alerta roja por tormentas' };
  assert.equal(getAlertLevel(alert), 'rojo');
  assert.equal(isRelevantForPush(alert, NOW), true);
});
test('el color amarillo explícito prevalece y no genera Push', () => {
  const alert = { ...base, headline: 'Alerta amarilla por tormentas' };
  assert.equal(getAlertLevel(alert), 'amarillo');
  assert.equal(isRelevantForPush(alert, NOW), false);
});
test('CAP Moderate sin color SAT explícito queda desconocido y no genera Push', () => {
  const alert = { ...base, severity: 'Moderate' };
  assert.equal(getAlertLevel(alert), 'desconocido');
  assert.equal(isRelevantForPush(alert, NOW), false);
});
test('no envía avisos fuera de la ubicación', () => {
  assert.equal(isRelevantForPush({ ...base, affectsLocation: false }, NOW), false);
});
test('no envía avisos vencidos o todavía no efectivos', () => {
  assert.equal(isRelevantForPush({ ...base, expires: '2026-11-15T14:59:00Z' }, NOW), false);
  assert.equal(isRelevantForPush({ ...base, effective: '2026-11-15T15:01:00Z' }, NOW), false);
});
test('no envía avisos con certeza posible ni urgencia futura', () => {
  assert.equal(isRelevantForPush({ ...base, certainty: 'Possible' }, NOW), false);
  assert.equal(isRelevantForPush({ ...base, urgency: 'Future' }, NOW), false);
});
test('extrae identificadores de referencias CAP', () => {
  assert.deepEqual(
    referencedIdentifiers('smn.gov.ar,alerta-antigua,2026-11-15T13:00:00Z smn.gov.ar,otra-alerta,2026-11-15T13:10:00Z'),
    ['alerta-antigua', 'otra-alerta']
  );
});

test('parsea un documento CAP XML y conserva parámetros SAT explícitos', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
    <identifier>smn-test-001</identifier><sender>smn.gob.ar</sender>
    <sent>2026-11-16T10:00:00-03:00</sent><status>Actual</status>
    <msgType>Alert</msgType><scope>Public</scope>
    <info><event>Tormentas</event><headline>Alerta naranja por tormentas</headline>
      <description>Tormentas fuertes.</description><severity>Severe</severity>
      <urgency>Immediate</urgency><certainty>Likely</certainty>
      <effective>2026-11-16T10:00:00-03:00</effective>
      <expires>2026-11-16T14:00:00-03:00</expires>
      <parameter><valueName>SAT_COLOR</valueName><value>Naranja</value></parameter>
      <area><areaDesc>Córdoba</areaDesc><circle>-31.42,-64.18 25</circle></area>
    </info>
  </alert>`;
  const [alert] = parseCap(xml, -31.42, -64.18);
  assert.equal(alert.identifier, 'smn-test-001');
  assert.equal(alert.status, 'Actual');
  assert.equal(alert.msgType, 'Alert');
  assert.equal(alert.parameters[0].name, 'SAT_COLOR');
  assert.equal(alert.parameters[0].value, 'Naranja');
  assert.equal(alert.affectsLocation, true);
  assert.equal(getAlertLevel(alert), 'naranja');
  assert.equal(isRelevantForPush(alert, Date.parse('2026-11-16T11:00:00-03:00')), true, JSON.stringify(alert));
});

test('no envía Push hasta la fecha más tardía entre effective y onset', () => {
  const alert = {
    ...base,
    effective: '2026-11-15T14:00:00Z',
    onset: '2026-11-15T15:30:00Z',
    parameters: [{ name: 'SAT_COLOR', value: 'Naranja' }],
  };
  assert.equal(isRelevantForPush(alert, Date.parse('2026-11-15T15:00:00Z')), false);
  assert.equal(isRelevantForPush(alert, Date.parse('2026-11-15T15:30:00Z')), true);
});
test('no envía Push si CAP no informa vencimiento verificable', () => {
  const { expires, ...withoutExpiry } = base;
  assert.equal(isRelevantForPush(withoutExpiry, NOW), false);
});

test('CAP Update supersedes the referenced previous alert before Push selection', () => {
  const previous = { ...base, identifier: 'old-alert', msgType: 'Alert' };
  const update = {
    ...base,
    identifier: 'updated-alert',
    msgType: 'Update',
    references: 'smn.gob.ar,old-alert,2026-11-15T13:00:00Z',
  };
  const current = currentCapAlerts([previous, update], NOW);
  assert.deepEqual(current.map(alert => alert.identifier), ['updated-alert']);
});
test('CAP Cancel removes the referenced alert from the active set', () => {
  const previous = { ...base, identifier: 'old-alert', msgType: 'Alert' };
  const cancel = {
    identifier: 'cancel-alert',
    status: 'Actual',
    msgType: 'Cancel',
    scope: 'Public',
    references: 'smn.gob.ar,old-alert,2026-11-15T13:00:00Z',
  };
  assert.deepEqual(currentCapAlerts([previous, cancel], NOW), []);
});

test('recognizes the official SMN CAP feed explicit no-alerts message', () => {
  assert.equal(isExplicitNoAlertsFeed('<html><body>Sin Avisos Meteorologicos</body></html>'), true);
  assert.equal(isExplicitNoAlertsFeed('<p>No se han emitido Avisos Meteorologicos en la REPUBLICA ARGENTINA</p>'), true);
  assert.equal(isExplicitNoAlertsFeed('<rss><channel><item><link>https://ssl.smn.gob.ar/CAP/a.xml</link></item></channel></rss>'), false);
  assert.equal(isExplicitNoAlertsFeed('<html>Servicio no disponible</html>'), false);
});

test('recognizes an empty official SMN RSS channel with a valid build date as no current alerts', () => {
  const emptyOfficialFeed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Ultimos Avisos publicados por el Servicio Meteorologico Nacional (SMN) de Argentina</title><lastBuildDate>Tue, 08 Dec 2026 16:01:35 GMT</lastBuildDate></channel></rss>`;
  assert.equal(isExplicitNoAlertsFeed(emptyOfficialFeed), true);
  const emptyUnofficialFeed = '<rss><channel><title>Noticias</title><lastBuildDate>Tue, 08 Dec 2026 16:01:35 GMT</lastBuildDate></channel></rss>';
  assert.equal(isExplicitNoAlertsFeed(emptyUnofficialFeed), false);
});

test('CAP lifecycle and Push selection work together: superseded and cancelled alerts never reach delivery', () => {
  const oldAlert = {
    ...base, identifier: 'old-push-alert', msgType: 'Alert',
    references: undefined,
  };
  const updatedAlert = {
    ...base, identifier: 'new-push-alert', msgType: 'Update',
    references: 'smn.gob.ar,old-push-alert,2026-11-15T13:00:00Z',
    parameters: [{ name: 'SAT_COLOR', value: 'Naranja' }],
  };
  const currentAfterUpdate = currentCapAlerts([oldAlert, updatedAlert], NOW);
  assert.deepEqual(currentAfterUpdate.map(alert => alert.identifier), ['new-push-alert']);
  assert.deepEqual(currentAfterUpdate.filter(alert => isRelevantForPush(alert, NOW)).map(alert => alert.identifier), ['new-push-alert']);

  const cancel = {
    identifier: 'cancel-push-alert', status: 'Actual', msgType: 'Cancel', scope: 'Public',
    references: 'smn.gob.ar,new-push-alert,2026-11-15T14:00:00Z',
  };
  const currentAfterCancel = currentCapAlerts([oldAlert, updatedAlert, cancel], NOW);
  assert.deepEqual(currentAfterCancel.filter(alert => isRelevantForPush(alert, NOW)), []);
});

test('expired CAP alert is excluded before Push eligibility is evaluated', () => {
  const expired = {
    ...base, identifier: 'expired-push-alert',
    parameters: [{ name: 'SAT_COLOR', value: 'Naranja' }],
    expires: '2026-11-15T14:59:00Z',
  };
  const current = currentCapAlerts([expired], NOW);
  assert.deepEqual(current, []);
  assert.equal(isRelevantForPush(expired, NOW), false);
});


const capXml = (id = 'smn-fixture') => {
  const now = Date.now();
  const sent = new Date(now - 60000).toISOString();
  const expires = new Date(now + 86400000).toISOString();
  return `<?xml version="1.0"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>${id}</identifier><sender>smn.gob.ar</sender>
  <sent>${sent}</sent><status>Actual</status>
  <msgType>Alert</msgType><scope>Public</scope>
  <info><event>Tormentas</event><headline>Alerta naranja</headline>
    <effective>${sent}</effective><expires>${expires}</expires>
    <urgency>Expected</urgency><certainty>Likely</certainty>
    <parameter><valueName>SAT_COLOR</valueName><value>Naranja</value></parameter>
    <area><areaDesc>Córdoba</areaDesc><polygon>-32,-65 -31,-65 -31,-64 -32,-64 -32,-65</polygon></area>
  </info>
</alert>`;
};

function memoryKv() {
  const values = new Map();
  return {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, String(value)); },
    async delete(key) { values.delete(key); },
    async list({prefix = '', limit = 1000} = {}) {
      const keys = [...values.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(name => ({name}));
      return {keys, list_complete: true, cursor: undefined};
    },
    values,
  };
}

test('la ingesta global procesa por lotes y no publica snapshots parciales', async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKv();
  const urls = Array.from({length: 21}, (_, i) => `<a href="/CAP/doc-${i}.xml">doc</a>`).join('');
  let xmlCalls = 0;
  globalThis.fetch = async url => {
    if (String(url).includes('AR.php')) return new Response('<html>' + urls + '</html>');
    xmlCalls++;
    return new Response(capXml('doc-' + xmlCalls), {status: 200});
  };
  try {
    const first = await runCapIngestion({ALERTS_KV: kv});
    assert.equal(first.status, 'running');
    assert.equal(first.cursor, 20);
    assert.equal(await kv.get('cap:snapshot:current'), null);
    const second = await runCapIngestion({ALERTS_KV: kv});
    assert.equal(second.status, 'complete');
    assert.equal(second.total, 21);
    assert.equal(second.downloaded, 21);
    const snapshot = JSON.parse(await kv.get('cap:snapshot:current'));
    assert.equal(snapshot.coverageComplete, true);
    assert.equal(snapshot.feedItemsFound, 21);
    assert.equal(snapshot.alerts.length, 21);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('un HTTP 429 pausa el cursor y reanuda el mismo documento después de Retry-After', async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKv();
  let xmlCalls = 0;
  globalThis.fetch = async url => {
    if (String(url).includes('AR.php')) return new Response('<a href="/CAP/one.xml">one</a>');
    xmlCalls++;
    if (xmlCalls === 1) return new Response('Rate limited', {status:429, headers:{'Retry-After':'2'}});
    return new Response(capXml('after-retry'), {status:200});
  };
  try {
    const first = await runCapIngestion({ALERTS_KV:kv});
    assert.equal(first.status, 'waiting-rate-limit');
    assert.equal(first.cursor, 0);
    assert.equal(await kv.get('cap:snapshot:current'), null);
    const early = await runCapIngestion({ALERTS_KV:kv}, Date.now() + 1000);
    assert.equal(early.status, 'waiting-rate-limit');
    assert.equal(xmlCalls, 1);
    const resumed = await runCapIngestion({ALERTS_KV:kv}, Date.now() + 3000);
    assert.equal(resumed.status, 'complete');
    assert.equal(xmlCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('un fallo de un XML impide publicar el catálogo como completo', async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKv();
  globalThis.fetch = async url => {
    if (String(url).includes('AR.php')) return new Response('<a href="/CAP/bad.xml">bad</a>');
    return new Response('<html>gateway</html>', {status:200});
  };
  try {
    const result = await runCapIngestion({ALERTS_KV:kv});
    assert.equal(result.status, 'failed');
    assert.equal(await kv.get('cap:snapshot:current'), null);
    const state = JSON.parse(await kv.get('cap:ingest:state'));
    assert.equal(state.failedDocuments, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('la consulta de alertas filtra por geometría del snapshot sin consultar al SMN', async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKv();
  const [alert] = parseCap(capXml('cordoba-alert'), -31.42, -64.18);
  await kv.put('cap:snapshot:current', JSON.stringify({
    source:'SMN / CAP', generatedAt:'2026-12-13T10:00:00Z',
    completedAt:'2026-12-13T10:01:00Z', feedItemsFound:1,
    attemptedDocuments:1, downloadedDocuments:1, failedDocuments:0,
    coverageComplete:true, status:'complete', alerts:[alert],
  }));
  globalThis.fetch = async () => { throw new Error('La consulta no debe llamar al SMN'); };
  try {
    const result = await getAlerts(-31.42, -64.18, kv);
    assert.equal(result.coverageComplete, true);
    assert.equal(result.activeForLocation.length, 1);
    assert.equal(result.activeForLocation[0].identifier, 'cordoba-alert');
    const outside = await getAlerts(-34.60, -58.38, kv);
    assert.equal(outside.activeForLocation.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('CAP se procesa y se reenvía al Worker Push sin claves VAPID; la entrega se deduplica en el receptor', async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKv();
  const now = Date.now();
  const iso = value => new Date(value).toISOString();
  const identifier = 'smn-e2e-' + now;
  const xml = `<?xml version="1.0"?>
  <alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
    <identifier>${identifier}</identifier><sender>smn.gob.ar</sender>
    <sent>${iso(now)}</sent><status>Actual</status><msgType>Alert</msgType><scope>Public</scope>
    <info><event>Tormentas</event><headline>Alerta naranja por tormentas</headline>
      <description>Prueba automatizada del circuito ClimaGo.</description>
      <severity>Severe</severity><urgency>Immediate</urgency><certainty>Likely</certainty>
      <effective>${iso(now-60000)}</effective><expires>${iso(now+3600000)}</expires>
      <parameter><valueName>SAT_COLOR</valueName><value>Naranja</value></parameter>
      <area><areaDesc>Córdoba</areaDesc><polygon>-32,-65 -31,-65 -31,-64 -32,-64 -32,-65</polygon></area>
    </info>
  </alert>`;
  let pushRequests = 0;
  const receivedDeliveries = new Set();
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.includes('AR.php')) return new Response('<html>' + Array.from({length:41}, (_, i) => '<a href="/CAP/e2e-'+i+'.xml">doc</a>').join('') + '</html>');
    if (/\/CAP\/e2e-\d+\.xml$/.test(target)) return new Response(xml, {status:200});
    if (target === 'https://push.example.test/internal/cap-alerts') {
      pushRequests++;
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer test-token');
      const envelope = JSON.parse(options.body);
      assert.equal(envelope.schemaVersion, 1);
      assert.equal(envelope.source, 'SMN-CAP');
      if (receivedDeliveries.has(envelope.deliveryId)) return new Response(JSON.stringify({status:'duplicate'}), {status:200});
      receivedDeliveries.add(envelope.deliveryId);
      return new Response(JSON.stringify({status:'processed'}), {status:200});
    }
    throw new Error('Solicitud inesperada en la prueba E2E: '+target);
  };
  try {
    const env = {
      ALERTS_KV:kv,
      PUSH_WORKER_URL:'https://push.example.test',
      PREVIEW_INGEST_TOKEN:'test-token',
    };
    const result = await runScheduledAlerts(env);
    assert.equal(result.ingestion.status, 'complete');
    assert.equal(result.ingestion.downloaded, 41);
    assert.equal(result.pushConfigured, true);
    assert.equal(result.delivered, 1);
    assert.equal(result.failed, 0);
    assert.equal(pushRequests, 1);
    const second = await runScheduledAlerts(env);
    assert.equal(second.ingestion.status, 'complete');
    assert.equal(second.ingestion.downloaded, 41);
    assert.equal(second.delivered, 1);
    assert.equal(pushRequests, 2);
    assert.equal(receivedDeliveries.size, 1, 'el receptor debe reconocer la entrega repetida');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('CAP Cancel is forwarded even though it is excluded from the active alert snapshot', async () => {
  const originalFetch=globalThis.fetch, kv=memoryKv();
  const alertXml=capXml('alert-to-cancel');
  const cancelXml=`<?xml version="1.0"?>
  <alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
    <identifier>cancel-message</identifier><sender>smn.gob.ar</sender>
    <sent>2026-12-18T12:05:00Z</sent><status>Actual</status>
    <msgType>Cancel</msgType><scope>Public</scope>
    <references>smn.gob.ar,alert-to-cancel,2026-12-18T12:00:00Z</references>
  </alert>`;
  let received=[];
  globalThis.fetch=async (url,options={})=>{
    const target=String(url);
    if(target.includes('AR.php')) return new Response('<a href="/CAP/alert.xml">a</a><a href="/CAP/cancel.xml">c</a>');
    if(target.endsWith('/CAP/alert.xml')) return new Response(alertXml);
    if(target.endsWith('/CAP/cancel.xml')) return new Response(cancelXml);
    if(target==='https://push.example.test/internal/cap-alerts'){
      received.push(JSON.parse(options.body).alert.msgType);
      return new Response('{"status":"processed"}',{status:200});
    }
    throw new Error('Solicitud inesperada: '+target);
  };
  try{
    const result=await runScheduledAlerts({ALERTS_KV:kv,PUSH_WORKER_URL:'https://push.example.test',PREVIEW_INGEST_TOKEN:'test-token'});
    assert.equal(result.ingestion.status,'complete');
    assert.deepEqual(received,['Cancel']);
    assert.equal(result.delivered,1);
  }finally{globalThis.fetch=originalFetch;}
});
