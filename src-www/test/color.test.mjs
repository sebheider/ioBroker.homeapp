import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  colorDims,
  colorLit,
  colorSource,
  colorSwitches,
  colorWrites,
  detectFormat,
  hsvToRgb,
  offWrites,
  parseColor,
  readColor,
  rgbToHsv,
} from '../src/lib/color.ts';

const rgbLight = (states, options = {}) => ({ type: 'rgb', states, options });
const ids = (keys) => Object.fromEntries(keys.map((k) => [k, `x.${k}`]));

test('the colour source follows the datapoints (hue before r/g/b before text), the option overrides it', () => {
  assert.equal(colorSource(rgbLight(ids(['hue', 'red', 'green', 'blue', 'color']))), 'hsv');
  assert.equal(colorSource(rgbLight(ids(['red', 'green', 'blue', 'color']))), 'rgb');
  assert.equal(colorSource(rgbLight(ids(['color']))), 'combined');
  assert.equal(colorSource(rgbLight(ids(['power']))), null);
  assert.equal(colorSource(rgbLight(ids(['hue', 'red', 'green', 'blue']), { colorMode: 'rgb' })), 'rgb');
  // a mode without its datapoints falls back to the automatic choice
  assert.equal(colorSource(rgbLight(ids(['hue']), { colorMode: 'combined' })), 'hsv');
});

test('colour texts of different adapters are read and written back in their own format', () => {
  const orange = { r: 255, g: 136, b: 0 };
  for (const text of ['#ff8800', 'FF8800', '#ff8800ff', '255,136,0', '255, 136, 0', 'rgb(255,136,0)', 'rgba(255, 136, 0, 1)'])
    assert.deepEqual(parseColor(text), orange, text);
  assert.deepEqual(parseColor('#f80'), orange);
  for (const bad of ['', 'red', 42, null, '#ff88']) assert.equal(parseColor(bad), null, String(bad));
  assert.deepEqual(['#ff8800', 'ff8800', '255,136,0', 'rgb(255,136,0)', undefined].map(detectFormat), [
    'hex',
    'hexPlain',
    'csv',
    'css',
    'hex',
  ]);
  const d = rgbLight({ color: 'x.color' });
  const red = { h: 0, s: 1, v: 1 };
  assert.deepEqual(colorWrites(d, red, { color: '10,20,30' }), [['x.color', '255,0,0']]);
  assert.deepEqual(colorWrites(d, red, { color: 'aabbcc' }), [['x.color', 'ff0000']]);
  assert.deepEqual(colorWrites({ ...d, options: { colorFormat: 'css' } }, red, { color: '#000000' }), [['x.color', 'rgb(255,0,0)']]);
});

test('hsv <-> rgb round trip', () => {
  for (const rgb of [
    { r: 255, g: 0, b: 0 },
    { r: 0, g: 255, b: 0 },
    { r: 12, g: 34, b: 200 },
    { r: 255, g: 255, b: 255 },
    { r: 0, g: 0, b: 0 },
  ])
    assert.deepEqual(hsvToRgb(rgbToHsv(rgb)), rgb);
  assert.deepEqual(rgbToHsv({ r: 0, g: 0, b: 255 }), { h: 240, s: 1, v: 1 });
});

test('hue lights: degrees and saturation in their configured ranges, brightness untouched', () => {
  const hue = rgbLight(ids(['power', 'brightness', 'hue', 'saturation']));
  assert.deepEqual(readColor(hue, { hue: 120, saturation: 50 }), { h: 120, s: 0.5, v: 1 });
  assert.equal(readColor(hue, {}), null, 'unknown until the hue has a value');
  assert.deepEqual(colorWrites(hue, { h: 240, s: 0.25, v: 0.3 }), [
    ['x.hue', 240],
    ['x.saturation', 25],
  ]);
  const wide = rgbLight(ids(['hue', 'saturation']), { hueMax: 65535, saturationMax: 254 });
  assert.deepEqual(readColor(wide, { hue: 65535 / 2, saturation: 254 }), { h: 180, s: 1, v: 1 });
  assert.deepEqual(colorWrites(wide, { h: 90, s: 0.5, v: 1 }), [
    ['x.hue', 16384],
    ['x.saturation', 127],
  ]);
  // without a saturation datapoint only the hue is written
  assert.deepEqual(colorWrites(rgbLight(ids(['hue'])), { h: 10, s: 0.2, v: 1 }), [['x.hue', 10]]);
});

test('normalised ranges (0…1) are written as fractions', () => {
  const hsv = rgbLight(ids(['hue', 'saturation']), { hueMax: 1, saturationMax: 1 });
  assert.deepEqual(colorWrites(hsv, { h: 120, s: 0.4, v: 1 }), [
    ['x.hue', 0.333],
    ['x.saturation', 0.4],
  ]);
  const rgb = rgbLight(ids(['red', 'green', 'blue']), { rgbMax: 1 });
  assert.deepEqual(colorWrites(rgb, { h: 0, s: 0.5, v: 1 }), [
    ['x.red', 1],
    ['x.green', 0.502],
    ['x.blue', 0.502],
  ]);
});

test('separate channels are scaled to their range', () => {
  const d = rgbLight(ids(['red', 'green', 'blue']), { rgbMax: 100 });
  assert.deepEqual(colorWrites(d, { h: 0, s: 1, v: 0.5 }), [
    ['x.red', 50],
    ['x.green', 0],
    ['x.blue', 0],
  ]);
  const read = readColor(d, { red: 0, green: 100, blue: 0 });
  assert.deepEqual([Math.round(read.h), read.s, read.v], [120, 1, 1]);
});

test('RGB lights without switch and dimmer are switched by their colour', () => {
  const d = rgbLight(ids(['red', 'green', 'blue']));
  assert.equal(colorSwitches(d), true);
  assert.equal(colorLit(d, { red: 0, green: 0, blue: 0 }), false);
  assert.equal(colorLit(d, { red: 0, green: 3, blue: 0 }), true);
  assert.equal(colorSwitches(rgbLight(ids(['power', 'red', 'green', 'blue']))), false);
  assert.equal(colorSwitches(rgbLight(ids(['hue', 'saturation']))), false, 'hue alone cannot be off');
  assert.equal(colorSwitches({ type: 'light', states: ids(['color']), options: {} }), false);
});

test('RGBW lights: a lit white channel counts as on and is switched off with the colour', () => {
  const d = rgbLight(ids(['red', 'green', 'blue', 'white']));
  assert.equal(colorLit(d, { red: 0, green: 0, blue: 0, white: 40 }), true);
  assert.deepEqual(offWrites(d, { red: 0, green: 0, blue: 0, white: 40 }), [
    ['x.red', 0],
    ['x.green', 0],
    ['x.blue', 0],
    ['x.white', 0],
  ]);
  assert.deepEqual(offWrites(rgbLight(ids(['color'])), { color: '10,20,30' }), [['x.color', '0,0,0']]);
  // the colour encodes the brightness also with an on/off datapoint, not with a dimmer
  assert.equal(colorDims(rgbLight(ids(['power', 'color']))), true);
  assert.equal(colorDims(rgbLight(ids(['brightness', 'color']))), false);
  assert.equal(colorDims(rgbLight(ids(['hue']))), false);
});

test('the editor shows and saves only the datapoints of the chosen colour control', async () => {
  const { isShown, withoutHidden, DEVICE_TYPES } = await import('../src/lib/deviceTypes.ts');
  const field = (key) => DEVICE_TYPES.rgb.fields.find((f) => f.key === key);
  // discovered lamp without a choice: the colour source the app uses (hue/saturation first)
  const lamp = {
    type: 'rgb',
    states: { power: 'p', hue: 'h', saturation: 's', red: 'r', green: 'g', blue: 'b', color: 'c' },
    options: { hueMax: 360, rgbMax: 255 },
  };
  assert.equal(isShown(lamp, field('hue')), true);
  assert.equal(isShown(lamp, field('red')), false);
  assert.equal(isShown(lamp, field('power')), true);
  assert.deepEqual(withoutHidden(lamp), {
    type: 'rgb',
    states: { power: 'p', hue: 'h', saturation: 's' },
    options: { hueMax: 360, colorMode: 'hsv' },
  });
  const rgb = withoutHidden({ ...lamp, options: { ...lamp.options, colorMode: 'rgb' } });
  assert.deepEqual(rgb.states, { power: 'p', red: 'r', green: 'g', blue: 'b' });
  assert.deepEqual(rgb.options, { colorMode: 'rgb', rgbMax: 255 });
  // the white channel keeps the shared red/green/blue range in the other colour controls
  const rgbw = { ...lamp, states: { ...lamp.states, white: 'w' } };
  assert.equal(
    isShown(
      rgbw,
      DEVICE_TYPES.rgb.options.find((o) => o.key === 'rgbMax'),
    ),
    true,
  );
  assert.deepEqual(withoutHidden(rgbw).options, { hueMax: 360, rgbMax: 255, colorMode: 'hsv' });
  // other types are not touched
  const light = { type: 'light', states: { power: 'p', color: 'c' }, options: {} };
  assert.deepEqual(withoutHidden(light), light);
});
