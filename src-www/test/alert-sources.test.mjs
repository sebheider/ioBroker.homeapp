import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertSource } from '../src/lib/alertSources.ts';

const alert = (extra) => ({
  id: 'r1',
  name: 'Regel',
  severity: 'warning',
  message: '',
  value: null,
  since: 0,
  view: null,
  room: null,
  ...extra,
});
const devices = [
  { id: 'd1', type: 'sensor', name: 'Außen', room: '', states: { value: 'hm.0.out.TEMPERATURE' }, options: { kind: 'temperature' } },
  { id: 'd2', type: 'thermostat', name: 'Bad', room: '', states: { current: 'hm.0.bath.ACT', humidity: 'hm.0.bath.HUM' }, options: {} },
  { id: 'd3', type: 'sensor', name: 'Haustür', room: '', states: { value: 'zigbee.0.c1.opened' }, options: { kind: 'door' } },
];

test('generated hints and system notifications keep their own source', () => {
  assert.equal(alertSource(alert({ id: 'waste:2026-12-21', source: 'waste' })), 'waste');
  assert.equal(alertSource(alert({ id: 'vent:bad', source: 'ventilation' })), 'ventilation');
  assert.equal(alertSource(alert({ id: 'system:server' })), 'system');
  assert.equal(alertSource(alert({ id: 'system:frigate' })), 'camera');
});

test('the device owning the watched datapoint decides before keywords', () => {
  assert.equal(alertSource(alert({ state: 'zigbee.0.c1.opened', name: 'Fenster?' }), devices), 'door');
  assert.equal(alertSource(alert({ state: 'hm.0.bath.HUM' }), devices), 'humidity');
  assert.equal(alertSource(alert({ state: 'hm.0.bath.ACT' }), devices), 'temperature');
  assert.equal(alertSource(alert({ state: 'hm.0.out.TEMPERATURE', name: 'Frostwarnung' }), devices), 'frost');
});

test('without a device the datapoint id, the name and finally the target page are used', () => {
  assert.equal(alertSource(alert({ state: 'dwd.0.warning.text' })), 'weather');
  assert.equal(alertSource(alert({ state: 'x.0.wz_hum' })), 'humidity');
  assert.equal(alertSource(alert({ state: 'x.0.office.co2' })), 'co2');
  assert.equal(alertSource(alert({ state: 'x.0.y', name: 'Rauchmelder Flur' })), 'smoke');
  assert.equal(alertSource(alert({ state: 'x.0.y', view: 'weather' })), 'weather');
  assert.equal(alertSource(alert({ state: 'x.0.y' })), 'generic');
});
