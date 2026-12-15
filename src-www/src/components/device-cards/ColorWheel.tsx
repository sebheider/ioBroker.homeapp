/** Colour wheel: hue around the circle, saturation from the white centre to the rim. */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { cssColor, sameColor } from '../../lib/color';
import { clamp } from '../../lib/format';
import { t } from '../../lib/i18n';

type HueSat = { h: number; s: number };

const WHEEL_BG =
  'radial-gradient(circle closest-side, #fff, rgba(255,255,255,0)), conic-gradient(#f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)';

/**
 * Colour wheel of an RGB light. `value` is the current colour of the device (null = unknown); `onCommit`
 * is called while dragging (throttled like the sliders) and once more on release. Arrow keys change the
 * hue (left/right) and the saturation (up/down);
 * Enter or releasing the pointer calls `onDone`.
 */
export function ColorWheel({
  value,
  onCommit,
  onDone,
  size = 168,
  throttleMs = 250,
}: {
  value: HueSat | null;
  onCommit: (c: HueSat) => void;
  /** called once a colour is chosen: pointer released or Enter pressed */
  onDone?: () => void;
  size?: number;
  throttleMs?: number;
}) {
  // colour shown while the user drags or right after; null = follow the device
  const [local, setLocal] = useState<HueSat | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef(0);
  const release = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(release.current), []);
  // hand control back to the device once it reports (about) the chosen colour
  useEffect(() => {
    if (local && sameColor(local, value)) setLocal(null);
  }, [value]);

  const shown = local ?? value ?? { h: 0, s: 0 };
  const send = (c: HueSat, force = false) => {
    const now = Date.now();
    if (force || now - last.current > throttleMs) {
      last.current = now;
      onCommit(c);
    }
  };
  const pick = (e: PointerEvent<HTMLDivElement>): HueSat | null => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return null;
    const dx = e.clientX - (box.left + box.width / 2);
    const dy = e.clientY - (box.top + box.height / 2);
    const h = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
    return { h, s: clamp(Math.hypot(dx, dy) / (box.width / 2), 0, 1) };
  };
  const move = (c: HueSat | null, force = false) => {
    if (!c) return;
    clearTimeout(release.current);
    setLocal(c);
    send(c, force);
    // give the device a moment to report the new colour, then follow it again
    if (force) release.current = setTimeout(() => setLocal(null), 2500);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 15 : 5;
    const delta: Record<string, [number, number]> = {
      ArrowRight: [step, 0],
      ArrowLeft: [-step, 0],
      ArrowUp: [0, step / 100],
      ArrowDown: [0, -step / 100],
    };
    if (e.key === 'Enter' && onDone) {
      e.preventDefault();
      return onDone();
    }
    const d = delta[e.key];
    if (!d) return;
    e.preventDefault();
    move({ h: (shown.h + d[0] + 360) % 360, s: clamp(shown.s + d[1], 0, 1) }, true);
  };

  const rad = (shown.h * Math.PI) / 180;
  const marker: CSSProperties = {
    left: `${50 + 50 * shown.s * Math.sin(rad)}%`,
    top: `${50 - 50 * shown.s * Math.cos(rad)}%`,
    background: cssColor(shown),
  };
  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label={t('devices.colorWheel')}
      aria-valuemin={0}
      aria-valuemax={359}
      aria-valuenow={Math.round(shown.h)}
      aria-valuetext={t('devices.colorWheelValue', { hue: Math.round(shown.h), saturation: Math.round(shown.s * 100) })}
      className="color-wheel relative rounded-full shrink-0 touch-none cursor-crosshair outline-none focus-visible:ring-2 focus-visible:ring-white/70"
      style={{ width: size, height: size, background: WHEEL_BG }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onKey}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        move(pick(e));
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) move(pick(e));
      }}
      onPointerUp={(e) => {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
        move(pick(e), true);
        onDone?.();
      }}
    >
      {(local || value) && (
        <span
          className="absolute w-5 h-5 -ml-2.5 -mt-2.5 rounded-full border-2 border-white pointer-events-none"
          style={{ ...marker, boxShadow: '0 0 0 1px rgba(0,0,0,.35), 0 2px 6px rgba(0,0,0,.4)' }}
        />
      )}
    </div>
  );
}
