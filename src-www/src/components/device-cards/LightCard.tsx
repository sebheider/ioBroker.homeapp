/** Device card of lights and RGB lights (on/off, dimmer, colour swatches, colour picker). */
import { useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { isOn } from '../../lib/store';
import type { Device } from '../../lib/types';
import { glowLevel } from '../../lib/iconFx';
import { clamp, toNum } from '../../lib/format';
import {
  colorDims,
  colorLit,
  colorSource,
  colorSwitches,
  colorWrites,
  cssColor,
  offWrites,
  parseColor,
  readColor,
  rgbToHsv,
  sameColor,
  scaleTo,
  type Hsv,
} from '../../lib/color';
import { Modal, Slider, Toggle } from '../ui';
import { useVals, useSet, Head } from './shared';
import { ColorWheel } from './ColorWheel';
import { t } from '../../lib/i18n';

const SWATCHES = ['#ffd9a0', '#fff4e0', '#ffffff', '#ff8a3d', '#ff5d73', '#a78bfa', '#38bdf8', '#34d399'];

/**
 * Light card. Supports on/off, brightness (dimmer), optional colour swatches and dimmer-only devices;
 * RGB lights (type "rgb") get a colour button that opens a dialog with colour wheel, swatches and optional white
 * channel (see lib/color.ts); the chosen colour tints the lamp icon.
 */
export function LightCard({ d }: { d: Device }) {
  const v = useVals(d);
  const set = useSet();
  const [open, setOpen] = useState(false);
  const isRgb = d.type === 'rgb';
  const max = toNum(d.options.brightnessMax, 100);
  const rgbMax = toNum(d.options.rgbMax, 255) || 255;
  const current = isRgb ? readColor(d, v) : null;
  // RGB lights without on/off and brightness datapoint: the colour switches and dims them
  const viaColor = colorSwitches(d);
  // last lit colour: dark lights are dimmed up and re-coloured in it
  const lastLit = useRef<Hsv>({ h: 0, s: 0, v: 1 });
  if (current && current.v > 0.004) lastLit.current = current;
  // colour and white channel while such a light was last on, restored when it is switched on again
  const lastOn = useRef<{ color: Hsv; white: number } | null>(null);
  const hasDim = Boolean(d.states.brightness) || viaColor;
  // Dimmer-only devices (e.g. Homematic dimmers) have no on/off datapoint: "on" means brightness > 0
  const hasPower = Boolean(d.states.power);
  // RGB lights with a colour but neither switch nor dimmer (e.g. only hue/saturation) count as on
  const on = hasPower ? isOn(v.power) : viaColor ? colorLit(d, v) : d.states.brightness || !isRgb ? toNum(v.brightness) > 0 : true;
  if (viaColor && on) lastOn.current = { color: current ?? { h: 0, s: 0, v: 0 }, white: toNum(v.white) };
  const bri = viaColor ? Math.round((current?.v ?? 0) * 100) : Math.round((toNum(v.brightness) / max) * 100);
  const write = (pairs: [string, unknown][]) => pairs.forEach(([id, val]) => set(id, val));
  const toggle = (x: boolean) => {
    if (hasPower) set(d.states.power, x);
    else if (viaColor && !x) write(offWrites(d, v));
    else if (viaColor) {
      const last = lastOn.current ?? { color: lastLit.current, white: 0 };
      write(colorWrites(d, last.color, v));
      if (d.states.white && last.white > 0) set(d.states.white, last.white);
    } else if (d.states.brightness) set(d.states.brightness, x ? max : 0);
  };
  // Scales a 0-100 % slider value to the device range; ranges of 0..1 must stay fractional
  const scale = (p: number) => (max <= 1 ? (Math.round(p) / 100) * max : Math.round((p / 100) * max));
  const setBrightness = (p: number) => {
    // black has no hue: a dark light is dimmed up in its last lit colour
    if (viaColor) return write(colorWrites(d, { ...(current && current.v > 0.004 ? current : lastLit.current), v: p / 100 }, v));
    set(d.states.brightness, scale(p));
    // dimming up a light that is off also switches it on
    if (hasPower && !on && p > 0) set(d.states.power, true);
  };
  // a new colour keeps the brightness its colour encodes (rgb / text without brightness datapoint; full value if dark)
  const setColor = (c: { h: number; s: number }) => {
    const value = colorDims(d) ? (current && current.v > 0.004 ? current.v : lastLit.current.v || 1) : 1;
    write(colorWrites(d, { ...c, v: value }, v));
    if (hasPower && !on) set(d.states.power, true);
  };
  const legacy = !isRgb && typeof v.color === 'string' && /^#[0-9a-f]{6}$/i.test(v.color) ? v.color : null;
  const color = isRgb ? (current ? cssColor(current) : null) : legacy;
  const canToggle = !isRgb || hasPower || hasDim;
  // RGB lights keep the size of a plain light tile: colours are chosen in a dialog behind one button
  const picker = isRgb && Boolean(colorSource(d) || d.states.white);
  // the light cone of the tile follows the brightness (full for lights without dimmer)
  const tone = {
    ['--tone' as string]: on && color ? color : undefined,
    ['--level' as string]: hasDim ? clamp(bri, 0, 100) / 100 : 1,
  } as CSSProperties;
  return (
    <div className={`glass tile tone-light p-4 flex flex-col gap-3 ${on ? 'active' : ''}`} style={tone}>
      <div className={canToggle ? 'cursor-pointer' : undefined} onClick={() => canToggle && toggle(!on)}>
        <Head
          d={d}
          icon="light"
          on={on}
          glow={on ? glowLevel(hasDim ? bri : null) : undefined}
          sub={on && hasDim ? `${bri} %` : on ? t('devices.on') : t('devices.off')}
          right={
            picker || canToggle ? (
              <div className="flex items-center gap-2">
                {picker && (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-label={t('devices.colorPick')}
                    title={t('devices.colorPick')}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpen(true);
                    }}
                    className="color-pick grid place-items-center w-8 h-8 rounded-full shrink-0 transition-transform hover:scale-110"
                    style={{ background: 'conic-gradient(#f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)' }}
                  >
                    <span className="w-4 h-4 rounded-full border-2 border-[var(--card)]" style={{ background: color ?? 'var(--card)' }} />
                  </button>
                )}
                {canToggle && <Toggle checked={on} onChange={toggle} label={d.name} />}
              </div>
            ) : undefined
          }
        />
      </div>
      {hasDim && (
        <div className={`transition-all duration-300 ${on ? 'opacity-100' : 'opacity-40'}`}>
          <Slider value={bri} label={t('common.brightness')} onCommit={setBrightness} />
        </div>
      )}
      {!isRgb && d.states.color && on && (
        <div className="flex gap-2 flex-wrap">
          {SWATCHES.map((c) => (
            <button
              type="button"
              key={c}
              aria-label={t('devices.colorColor', { color: c })}
              onClick={() => set(d.states.color, c)}
              className="color-swatch w-7 h-7 rounded-full border-2 transition-transform hover:scale-110"
              style={{ background: c, borderColor: color?.toLowerCase() === c ? '#fff' : 'transparent' }}
            />
          ))}
        </div>
      )}
      {picker &&
        createPortal(
          <Modal open={open} onClose={() => setOpen(false)} title={d.name}>
            <div className="flex flex-col items-center gap-5">
              {colorSource(d) && (
                <>
                  <ColorWheel value={current} onCommit={setColor} onDone={() => setOpen(false)} size={224} />
                  <div className="flex gap-2 flex-wrap justify-center">
                    {SWATCHES.map((c) => {
                      const hsv = rgbToHsv(parseColor(c)!);
                      return (
                        <button
                          type="button"
                          key={c}
                          aria-label={t('devices.colorColor', { color: c })}
                          onClick={() => {
                            setColor(hsv);
                            setOpen(false);
                          }}
                          className="color-swatch w-8 h-8 rounded-full border-2 transition-transform hover:scale-110"
                          style={{ background: c, borderColor: sameColor(current, hsv) ? '#fff' : 'transparent' }}
                        />
                      );
                    })}
                  </div>
                </>
              )}
              {d.states.white && (
                <div className="w-full">
                  <Slider
                    value={Math.round((toNum(v.white) / rgbMax) * 100)}
                    label={t('devices.colorWhite')}
                    onCommit={(p) => set(d.states.white, scaleTo(p / 100, rgbMax))}
                  />
                </div>
              )}
            </div>
          </Modal>,
          document.body,
        )}
    </div>
  );
}
