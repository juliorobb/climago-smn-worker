import test from 'node:test';
import assert from 'node:assert/strict';
import { getAlertLevel, isRelevantForPush, referencedIdentifiers, parseCap, receiveCapAlerts } from './worker.js';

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


function receiverKv() {
  const values = new Map();
  return {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, String(value)); },
    async delete(key) { values.delete(key); },
    async list({prefix = '', limit = 1000} = {}) {
      return { keys: [...values.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(name => ({name})), list_complete: true };
    },
  };
}

function capEnvelope(alert, deliveryId) {
  return {
    schemaVersion: 1, source: 'SMN-CAP', deliveryId,
    sentAt: '2026-12-18T12:00:00.000Z', alert,
  };
}

const receiverAlert = (overrides = {}) => ({
  identifier: 'receiver-alert-1', sender: 'smn.gob.ar',
  sent: '2026-12-18T12:00:00Z', status: 'Actual', msgType: 'Alert',
  references: '', event: 'Tormentas', headline: 'Alerta naranja',
  description: 'Prueba', severity: 'Severe', urgency: 'Immediate',
  certainty: 'Likely', effective: '2026-12-18T11:00:00Z',
  expires: '2026-12-18T18:00:00Z',
  areas: [], parameters: [{name:'SAT_COLOR',value:'Naranja'}],
  ...overrides,
});

async function callReceiver(env, envelope, token = 'unit-test-token') {
  const headers = {'Content-Type':'application/json'};
  if (token !== null) headers.Authorization = 'Bearer ' + token;
  return receiveCapAlerts(new Request('https://push.example.test/internal/cap-alerts', {
    method:'POST', headers, body:JSON.stringify(envelope),
  }), env);
}

test('CAP receiver rejects missing and invalid Bearer tokens', async () => {
  const env = {ALERTS_KV:receiverKv(), PREVIEW_INGEST_TOKEN:'unit-test-token'};
  assert.equal((await callReceiver(env, capEnvelope(receiverAlert(),'a'.repeat(64)), null)).status, 401);
  assert.equal((await callReceiver(env, capEnvelope(receiverAlert(),'a'.repeat(64)), 'wrong-token')).status, 401);
});

test('CAP receiver rejects requests when the shared secret is not configured', async () => {
  const response = await callReceiver({ALERTS_KV:receiverKv()}, capEnvelope(receiverAlert(),'a'.repeat(64)));
  assert.equal(response.status, 503);
});

test('CAP receiver records delivery idempotency and returns duplicate on replay', async () => {
  const kv = receiverKv();
  const env = {ALERTS_KV:kv, PREVIEW_INGEST_TOKEN:'unit-test-token'};
  const envelope = capEnvelope(receiverAlert(), 'a'.repeat(64));
  const first = await callReceiver(env,envelope);
  const second = await callReceiver(env,envelope);
  assert.equal(first.status,200);
  assert.equal((await first.json()).status,'processed');
  assert.equal(second.status,200);
  assert.equal((await second.json()).status,'duplicate');
  assert.ok(await kv.get('cap:alert:receiver-alert-1'));
});

test('CAP Update supersedes every referenced alert and persists the new version', async () => {
  const kv=receiverKv(), env={ALERTS_KV:kv,PREVIEW_INGEST_TOKEN:'unit-test-token'};
  await kv.put('cap:alert:old-alert',JSON.stringify({status:'active'}));
  const update=receiverAlert({
    identifier:'updated-alert',msgType:'Update',
    references:'smn.gob.ar,old-alert,2026-12-18T11:00:00Z',
  });
  const response=await callReceiver(env,capEnvelope(update,'b'.repeat(64)));
  assert.equal(response.status,200);
  assert.equal(JSON.parse(await kv.get('cap:alert:old-alert')).status,'superseded');
  assert.equal(JSON.parse(await kv.get('cap:alert:updated-alert')).status,'active');
});

test('CAP Cancel invalidates referenced alert without attempting Push delivery', async () => {
  const kv=receiverKv(), env={ALERTS_KV:kv,PREVIEW_INGEST_TOKEN:'unit-test-token'};
  await kv.put('cap:alert:old-alert',JSON.stringify({status:'active'}));
  const cancel=receiverAlert({
    identifier:'cancel-alert',msgType:'Cancel',
    references:'smn.gob.ar,old-alert,2026-12-18T11:00:00Z',
    areas:[],parameters:[],
  });
  const response=await callReceiver(env,capEnvelope(cancel,'c'.repeat(64)));
  assert.equal(response.status,200);
  assert.equal(JSON.parse(await kv.get('cap:alert:old-alert')).status,'cancelled');
  assert.equal(await kv.get('cap:alert:cancel-alert'),null);
});
