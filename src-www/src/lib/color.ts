/**
 * Colour model of RGB lights (device type "rgb").
 *
 * Adapters expose a colour in very different ways, so the device definition stays generic – the colour
 * comes from one of three sources, chosen by option `colorMode` or, if empty, by the configured datapoints:
 *   - `hsv`: hue (default 0…360°) and optional saturation (default 0…100), e.g. Hue `*.hue` / `*.sat`;
 *     the brightness stays with the brightness datapoint,
 *   - `rgb`: separate red, green and blue datapoints (default 0…255), e.g. Hue `*.r` / `*.g` / `*.b`,
 *   - `combined`: one text datapoint such as "#ff8800", "ff8800", "255,136,0" or "rgb(255,136,0)".
 * Without a brightness datapoint the brightness of an `rgb` / `combined` light is the value of its colour.
 * All functions are pure: they take the device and its values by datapoint key (see `useVals`).
 */
import type { Device, DeviceType } from './types';
import { clamp, toNum } from './format.ts';

export type ColorSource = 'hsv' | 'rgb' | 'combined';
/** Text format of a `combined` colour datapoint. */
export type ColorFormat = 'hex' | 'hexPlain' | 'csv' | 'css';

/** Hue 0…360, saturation and value 0…1. */
export interface Hsv {
  h: number;
  s: number;
  v: number;
}
/** Channels 0…255. */
export interface Rgb {
  r: number;
  g: number;
  b: number;
}

type Vals = Record<string, unknown>;

/** Lights in the sense of the lights page, the overview and "all lights off": plain and RGB lights. */
export const isLightType = (type: DeviceType | string) => type === 'light' || type === 'rgb';

const SOURCES: readonly ColorSource[] = ['hsv', 'rgb', 'combined'];

/** Where the colour of a device comes from; null if it has no colour datapoint. */
export function colorSource(d: Pick<Device, 'states' | 'options'>): ColorSource | null {
  const s = d.states;
  const has: Record<ColorSource, boolean> = { hsv: Boolean(s.hue), rgb: Boolean(s.red || s.green || s.blue), combined: Boolean(s.color) };
  const mode = d.options?.colorMode as ColorSource | undefined;
  if (mode && SOURCES.includes(mode) && has[mode]) return mode;
  return SOURCES.find((m) => has[m]) ?? null;
}

/** Upper end of a configured range (positive number), else the fallback. */
const rangeMax = (v: unknown, fallback: number) => {
  const n = toNum(v, fallback);
  return n > 0 ? n : fallback;
};

/** A fraction (0…1) in a datapoint range 0…max: whole numbers, but fractional for normalised ranges (max ≤ 1). */
export const scaleTo = (fraction: number, max: number) =>
  max <= 1 ? Math.round(fraction * max * 1000) / 1000 : Math.round(fraction * max);

export function hsvToRgb({ h, s, v }: Hsv): Rgb {
  const f = (n: number) => {
    const k = (n + (((h % 360) + 360) % 360) / 60) % 6;
    return Math.round(255 * (v - v * s * clamp(Math.min(k, 4 - k), 0, 1)));
  };
  return { r: f(5), g: f(3), b: f(1) };
}

export function rgbToHsv({ r, g, b }: Rgb): Hsv {
  const [R, G, B] = [r, g, b].map((c) => clamp(c, 0, 255) / 255);
  const max = Math.max(R, G, B);
  const d = max - Math.min(R, G, B);
  let h = 0;
  if (d) {
    if (max === R) h = 60 * (((G - B) / d) % 6);
    else if (max === G) h = 60 * ((B - R) / d + 2);
    else h = 60 * ((R - G) / d + 4);
  }
  return { h: (h + 360) % 360, s: max ? d / max : 0, v: max };
}

/** Reads "#rgb", "#rrggbb", "rrggbb" (also with a trailing white byte), "r,g,b" and "rgb(r,g,b)"; null otherwise. */
export function parseColor(v: unknown): Rgb | null {
  if (typeof v !== 'string') return null;
  const text = v.trim();
  let m = /^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(text);
  if (m) {
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }
  m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(text);
  if (m) {
    const [r, g, b] = m.slice(1).map((c) => parseInt(c + c, 16));
    return { r, g, b };
  }
  m = /^(?:rgba?\()?\s*(\d{1,3}(?:\.\d+)?)\s*[,; ]\s*(\d{1,3}(?:\.\d+)?)\s*[,; ]\s*(\d{1,3}(?:\.\d+)?)\s*(?:[,; ][^)]*)?\)?$/i.exec(text);
  if (m) {
    const [r, g, b] = m.slice(1).map((c) => clamp(Math.round(Number(c)), 0, 255));
    return { r, g, b };
  }
  return null;
}

/** Format of an existing colour text (to write back in the same form); "#rrggbb" if unknown. */
export function detectFormat(v: unknown): ColorFormat {
  if (typeof v !== 'string') return 'hex';
  const text = v.trim();
  if (/^rgba?\(/i.test(text)) return 'css';
  if (/^\d/.test(text) && /[,; ]/.test(text)) return 'csv';
  if (/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(text)) return 'hexPlain';
  return 'hex';
}

export function formatColor({ r, g, b }: Rgb, format: ColorFormat): string {
  const hex = [r, g, b].map((c) => clamp(Math.round(c), 0, 255).toString(16).padStart(2, '0')).join('');
  if (format === 'hexPlain') return hex;
  if (format === 'csv') return `${r},${g},${b}`;
  if (format === 'css') return `rgb(${r},${g},${b})`;
  return `#${hex}`;
}

/** The current colour of a device (value 1 for `hsv`, whose brightness is a datapoint of its own); null if unknown. */
export function readColor(d: Pick<Device, 'states' | 'options'>, vals: Vals): Hsv | null {
  const o = d.options ?? {};
  switch (colorSource(d)) {
    case 'hsv': {
      if (vals.hue == null || vals.hue === '') return null;
      const h = (toNum(vals.hue) / rangeMax(o.hueMax, 360)) * 360;
      const s = d.states.saturation ? toNum(vals.saturation) / rangeMax(o.saturationMax, 100) : 1;
      return { h: ((h % 360) + 360) % 360, s: clamp(s, 0, 1), v: 1 };
    }
    case 'rgb': {
      if ([vals.red, vals.green, vals.blue].every((c) => c == null || c === '')) return null;
      const max = rangeMax(o.rgbMax, 255);
      const c = (v: unknown) => clamp((toNum(v) / max) * 255, 0, 255);
      return rgbToHsv({ r: c(vals.red), g: c(vals.green), b: c(vals.blue) });
    }
    case 'combined': {
      const rgb = parseColor(vals.color);
      return rgb ? rgbToHsv(rgb) : null;
    }
    default:
      return null;
  }
}

/**
 * The writes (datapoint id, value) that set a colour. `v` (0…1) only matters for `rgb` / `combined`; hue
 * and saturation of `hsv` lights are written without touching their brightness.
 */
export function colorWrites(d: Pick<Device, 'states' | 'options'>, color: Hsv, vals: Vals = {}): [string, unknown][] {
  const o = d.options ?? {};
  const s = d.states;
  switch (colorSource(d)) {
    case 'hsv': {
      const out: [string, unknown][] = [[s.hue, scaleTo(color.h / 360, rangeMax(o.hueMax, 360))]];
      if (s.saturation) out.push([s.saturation, scaleTo(clamp(color.s, 0, 1), rangeMax(o.saturationMax, 100))]);
      return out;
    }
    case 'rgb': {
      const max = rangeMax(o.rgbMax, 255);
      const rgb = hsvToRgb(color);
      const ch = (c: number) => (max === 255 ? c : scaleTo(c / 255, max));
      return (
        [
          [s.red, ch(rgb.r)],
          [s.green, ch(rgb.g)],
          [s.blue, ch(rgb.b)],
        ] as [string, unknown][]
      ).filter(([id]) => id);
    }
    case 'combined':
      return [[s.color, formatColor(hsvToRgb(color), (o.colorFormat as ColorFormat) || detectFormat(vals.color))]];
    default:
      return [];
  }
}

/** Whether a colour (with its value) encodes the brightness: `rgb` / `combined` lights without brightness datapoint. */
export const colorDims = (d: Pick<Device, 'type' | 'states' | 'options'>) =>
  d.type === 'rgb' && !d.states.brightness && (colorSource(d) === 'rgb' || colorSource(d) === 'combined');

/**
 * Whether the colour itself switches the light: `rgb` / `combined` lights without on/off and brightness
 * datapoint are off while their colour is black and are dimmed through the value of the colour.
 */
export const colorSwitches = (d: Pick<Device, 'type' | 'states' | 'options'>) => !d.states.power && colorDims(d);

/** Whether such a light is lit: its colour is not black or its white channel (RGBW) is above zero. */
export const colorLit = (d: Pick<Device, 'states' | 'options'>, vals: Vals) =>
  (readColor(d, vals)?.v ?? 0) > 0.004 || (Boolean(d.states.white) && toNum(vals.white) > 0);

/** The writes that switch such a light off: black in its colour format and, for RGBW lights, white 0. */
export function offWrites(d: Pick<Device, 'states' | 'options'>, vals: Vals): [string, unknown][] {
  const out = colorWrites(d, { ...(readColor(d, vals) ?? { h: 0, s: 0 }), v: 0 }, vals);
  if (d.states.white) out.push([d.states.white, 0]);
  return out;
}

/** CSS colour of a hue/saturation at full value (for the card tone and the wheel marker). */
export const cssColor = ({ h, s }: Pick<Hsv, 'h' | 's'>) => formatColor(hsvToRgb({ h, s, v: 1 }), 'hex');

/** Whether two colours have (about) the same hue and saturation – devices round what they store. */
export const sameColor = (a: Pick<Hsv, 'h' | 's'> | null | undefined, b: Pick<Hsv, 'h' | 's'> | null | undefined) =>
  Boolean(a && b) && Math.abs(a!.s - b!.s) < 0.03 && (Math.max(a!.s, b!.s) < 0.03 || Math.abs(((a!.h - b!.h + 540) % 360) - 180) < 3);
