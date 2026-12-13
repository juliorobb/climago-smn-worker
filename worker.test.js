import test from 'node:test';
import assert from 'node:assert/strict';
import { getAlertLevel, isRelevantForPush, referencedIdentifiers, currentCapAlerts, parseCap, isValidCapDocument, isExplicitNoAlertsFeed, getAlerts } from './worker.js';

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

test('getAlerts contabiliza HTTP 429 como fallo de documento y conserva rateLimited', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async url => {
    calls++;
    if (calls === 1) {
      return new Response('<html><a href="/CAP/test-alert.xml">CAP</a></html>', {
        status: 200, headers: { 'Content-Type': 'text/html' },
      });
    }
    return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '125' } });
  };
  try {
    const result = await getAlerts(-31.42, -64.18);
    assert.equal(calls, 2);
    assert.equal(result.feedItemsFound, 1);
    assert.equal(result.attemptedDocuments, 1);
    assert.equal(result.downloadedDocuments, 0);
    assert.equal(result.failedDocuments, 1);
    assert.deepEqual(result.failureReasons, { http_429: 1 });
    assert.equal(result.rateLimited, true);
    assert.equal(result.coverageComplete, false);
    assert.equal(result.status, 'partial-rate-limited');
    assert.equal(result.retryAfterSeconds, 125);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getAlerts conserva la causa técnica de errores de red sin exponer URLs', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response('<rss><channel><item><link>https://ssl.smn.gob.ar/CAP/test-alert.xml</link></item></channel></rss>', {status:200});
    }
    const cause = Object.assign(new Error('connection reset'), {code:'ECONNRESET'});
    throw new TypeError('fetch failed https://ssl.smn.gob.ar/CAP/private-alert.xml?token=secret', {cause});
  };
  try {
    const result = await getAlerts(-31.42, -64.18);
    assert.equal(result.failedDocuments, 1);
    assert.deepEqual(result.failureReasons, {network_error:1});
    assert.deepEqual(result.failureDiagnostics, {
      'TypeError|Error|ECONNRESET|fetch failed [url]': 1,
    });
    assert.equal(JSON.stringify(result.failureDiagnostics).includes('secret'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getAlerts respeta Retry-After cuando el índice CAP responde HTTP 429', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response('Rate limited', {
      status: 429,
      headers: { 'Retry-After': '125' },
    });
  };
  try {
    const result = await getAlerts(-31.42, -64.18);
    assert.equal(calls, 1);
    assert.equal(result.feedItemsFound, 0);
    assert.equal(result.attemptedDocuments, 0);
    assert.equal(result.downloadedDocuments, 0);
    assert.equal(result.failedDocuments, 0);
    assert.equal(result.rateLimited, true);
    assert.equal(result.coverageComplete, false);
    assert.equal(result.status, 'temporarily-limited');
    assert.equal(result.retryAfterSeconds, 125);
    assert.deepEqual(result.alerts, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('un índice sin enlaces XML ni confirmación oficial nunca se interpreta como catálogo vacío', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html><body>Error temporal</body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  });
  try {
    const result = await getAlerts(-31.42, -64.18);
    assert.equal(result.coverageComplete, false);
    assert.equal(result.status, 'index-without-xml-links');
    assert.equal(result.alerts.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('valida la estructura mínima de un documento CAP y rechaza HTML con HTTP 200', () => {
  const valid = `<?xml version="1.0"?>
  <alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
    <identifier>smn-valid-001</identifier><sender>smn.gob.ar</sender>
    <sent>2026-11-16T10:00:00-03:00</sent><status>Actual</status>
    <msgType>Alert</msgType><scope>Public</scope>
    <info><event>Tormentas</event><headline>Alerta naranja</headline></info>
  </alert>`;
  assert.equal(isValidCapDocument(valid), true);
  assert.equal(isValidCapDocument('<html><body>Servicio no disponible</body></html>'), false);
  assert.equal(isValidCapDocument('<alert><identifier>sin campos mínimos</identifier></alert>'), false);
});

test('un documento HTTP 200 que no es CAP cuenta como fallo y nunca completa cobertura', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response('<html><a href="/CAP/not-cap.xml">CAP</a></html>', {status:200});
    return new Response('<html><body>Gateway error</body></html>', {status:200});
  };
  try {
    const result = await getAlerts(-31.42, -64.18);
    assert.equal(result.feedItemsFound, 1);
    assert.equal(result.attemptedDocuments, 1);
    assert.equal(result.downloadedDocuments, 0);
    assert.equal(result.failedDocuments, 1);
    assert.deepEqual(result.failureReasons, {invalid_cap_document:1});
    assert.equal(result.coverageComplete, false);
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.alerts, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
