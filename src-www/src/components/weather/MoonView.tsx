/**
 * Zoomed moon of the weather page: a click on the moon of the hero symbol opens it full screen in a night
 * sky, with phase, illumination and the dates of the next full and new moon.
 */
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';
import { MoonScene } from '../WeatherIcon';
import { moonAge, moonAppearance, moonPhase, moonPhaseName, nextMoonPhase } from '../../lib/moon';
import { useStore } from '../../lib/store';
import { useMedia, useNow } from '../../lib/hooks';
import { num } from '../../lib/format';
import { intlLocale, t } from '../../lib/i18n';

const day = (ts: number) =>
  new Intl.DateTimeFormat(intlLocale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(
    ts,
  );

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl bg-white/5 border border-white/10 px-3 py-2 min-w-0">
      <div className="text-[0.7rem] leading-tight text-slate-400">{label}</div>
      <div className="text-sm font-semibold tabular-nums text-slate-100">{value}</div>
    </div>
  );
}

function MoonStage({ onClose }: { onClose: () => void }) {
  const reducedMotion = useMedia('(prefers-reduced-motion: reduce)');
  const latitude = useStore((s) => s.config?.weather?.latitude);
  const longitude = useStore((s) => s.config?.weather?.longitude);
  const now = useNow(60_000);
  const { illuminated } = moonAppearance(now, latitude, longitude);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeRef.current();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <motion.div
      className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-6 p-6 overflow-auto cursor-zoom-out"
      style={{ background: 'radial-gradient(ellipse at 50% 40%, #16213d 0%, #0a1020 55%, #03060d 100%)' }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reducedMotion ? 0.12 : 0.35 }}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t(moonPhaseName(moonPhase(now)))}
    >
      <button
        type="button"
        className="btn btn-icon absolute top-4 right-4 !text-slate-200"
        onClick={onClose}
        aria-label={t('common.close')}
      >
        <X size={18} />
      </button>
      <motion.div
        style={{ width: 'min(82vw, 58dvh, 30rem)', aspectRatio: '1' }}
        initial={{ scale: reducedMotion ? 1 : 0.3, opacity: 0, rotate: reducedMotion ? 0 : -12 }}
        animate={{ scale: 1, opacity: 1, rotate: 0 }}
        exit={{ scale: reducedMotion ? 1 : 0.3, opacity: 0 }}
        transition={reducedMotion ? { duration: 0.12 } : { type: 'spring', stiffness: 120, damping: 16 }}
      >
        <MoonScene />
      </motion.div>
      <motion.div
        className="flex flex-col items-center gap-4 w-full max-w-md text-center"
        initial={{ opacity: 0, y: reducedMotion ? 0 : 16 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0 }}
        transition={{ delay: reducedMotion ? 0 : 0.25, duration: 0.4 }}
      >
        <div>
          <div className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">{t(moonPhaseName(moonPhase(now)))}</div>
          <div className="text-sm text-slate-400 mt-1">{t('moon.illuminatedValue', { value: num(illuminated * 100, 0) })}</div>
        </div>
        <div className="grid grid-cols-3 gap-2 w-full text-left">
          <Fact label={t('moon.age')} value={t('moon.ageValue', { value: num(moonAge(now), 1) })} />
          <Fact label={t('moon.nextFullMoon')} value={day(nextMoonPhase(now, 0.5))} />
          <Fact label={t('moon.nextNewMoon')} value={day(nextMoonPhase(now, 0))} />
        </div>
      </motion.div>
    </motion.div>
  );
}

/** Full-screen moon while `open`; portaled to the body so the glass card (backdrop filter) does not clip it. */
export function MoonView({ open, onClose }: { open: boolean; onClose: () => void }) {
  return createPortal(<AnimatePresence>{open && <MoonStage onClose={onClose} />}</AnimatePresence>, document.body);
}
