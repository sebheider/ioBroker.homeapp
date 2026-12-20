/**
 * Where a notification comes from (temperature, weather, waste, door, …), so the notification list can
 * show a matching symbol. Derived from the generated hint type, the configured device that owns the
 * watched datapoint, keywords in the datapoint id / rule name and finally the target page.
 * Pure functions, tested with node:test.
 */
import type { ActiveAlert, Device } from './types';

export type AlertSource =
  | 'system'
  | 'camera'
  | 'waste'
  | 'ventilation'
  | 'weather'
  | 'frost'
  | 'temperature'
  | 'humidity'
  | 'co2'
  | 'smoke'
  | 'water'
  | 'door'
  | 'window'
  | 'motion'
  | 'presence'
  | 'battery'
  | 'power'
  | 'light'
  | 'blind'
  | 'mower'
  | 'printer'
  | 'generic';

/** Datapoints of weather adapters (warnings of DWD, Unwetterzentrale, …) always count as weather. */
const WEATHER_ADAPTER =
  /^(dwd|unwetterzentrale|daswetter|weatherunderground|openweathermap|accuweather|brightsky|nina|netatmo|ecowitt|weatherflow|pirate-weather)\./i;

/** Keywords in the datapoint id or the rule name, most specific first. */
const KEYWORDS: [AlertSource, RegExp][] = [
  ['smoke', /smoke|rauch/],
  ['water', /leak|leck|flood|wassermelder|überschwemm/],
  ['co2', /co2|co₂|carbon|kohlendioxid/],
  ['humidity', /humid|feucht|(^|[._\s-])hum([._\s-]|$)/],
  ['frost', /frost|glätte|glatteis|\bfrozen|\bfreez/],
  ['temperature', /temp|hitze|\bheat/],
  ['waste', /müll|muell|abfall|waste|tonne/],
  ['weather', /weather|wetter|wind|sturm|storm|gewitter|thunder|hagel|hail|regen|rain|schnee|snow|\buv\b/],
  ['window', /window|fenster/],
  ['door', /door|tür|tuer|garage|(^|[._\s-])tor([._\s-]|$)|gate/],
  ['motion', /motion|bewegung|(^|[._\s-])pir([._\s-]|$)/],
  ['presence', /presence|anwesen|occupancy/],
  ['battery', /batter|lowbat|low_bat|akku/],
  ['mower', /mower|mäh|maeh/],
  ['printer', /printer|drucker|bambu|octoprint|klipper/],
  ['camera', /camera|kamera|frigate|surveillance/],
  ['light', /light|licht|lamp/],
  ['power', /power|leistung|watt|strom|energ|verbrauch|kwh/],
];

/** Fallback per target page. */
const BY_VIEW: Record<string, AlertSource> = {
  weather: 'weather',
  climate: 'temperature',
  energy: 'power',
  lights: 'light',
  cameras: 'camera',
  mower: 'mower',
  printer: 'printer',
};

/** Sensor kinds (see SENSOR_KINDS in deviceTypes.ts) that map to a source; `generic` falls through. */
const BY_SENSOR_KIND: Record<string, AlertSource> = {
  temperature: 'temperature',
  humidity: 'humidity',
  co2: 'co2',
  power: 'power',
  energy: 'power',
  lux: 'weather',
  pressure: 'weather',
  wind: 'weather',
  rain: 'weather',
  battery: 'battery',
  motion: 'motion',
  presence: 'presence',
  door: 'door',
  window: 'window',
  smoke: 'smoke',
  water: 'water',
};

/** Source derived from the configured device that uses the datapoint `state`. */
function fromDevice(state: string, devices: readonly Device[]): AlertSource | null {
  for (const d of devices) {
    const key = Object.keys(d.states ?? {}).find((k) => d.states[k] === state);
    if (!key) continue;
    switch (d.type) {
      case 'sensor':
        return BY_SENSOR_KIND[d.options?.kind as string] ?? null;
      case 'thermostat':
      case 'climate':
      case 'heatpump':
        return /hum/i.test(key) ? 'humidity' : /power|energy/i.test(key) && d.type === 'heatpump' ? 'power' : 'temperature';
      case 'light':
      case 'rgb':
        return 'light';
      case 'switch':
        return 'power';
      case 'blind':
        return 'blind';
      case 'mower':
        return 'mower';
    }
  }
  return null;
}

/** Source of a notification; `devices` are the configured devices (may be empty for restricted users). */
export function alertSource(a: ActiveAlert, devices: readonly Device[] = []): AlertSource {
  if (a.id.startsWith('system:')) return a.id === 'system:surveillance' || a.id === 'system:frigate' ? 'camera' : 'system';
  if (a.source === 'waste' || a.source === 'ventilation') return a.source;
  const state = a.state ?? '';
  if (WEATHER_ADAPTER.test(state)) return 'weather';
  const text = `${state} ${a.name}`.toLowerCase();
  const keyword = KEYWORDS.find(([, re]) => re.test(text))?.[0] ?? null;
  const device = state ? fromDevice(state, devices) : null;
  // a temperature datapoint named "Frost…" gets the frost symbol
  if (device === 'temperature' && keyword === 'frost') return 'frost';
  return device ?? keyword ?? BY_VIEW[a.view ?? ''] ?? 'generic';
}
