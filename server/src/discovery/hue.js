/**
 * Philips Hue (adapter `hue`): the saved scenes of room groups (scene buttons, which the type detector does
 * not know), plus lights and smart plugs the type detector did not take already (discovery.js runs it first).
 * Hue lamps carry no room, so the room is guessed from the lamp name.
 */
import { ENTERTAINMENT, iconFor, objectName, parentOf, sceneIcon, slug } from './names.js';

/** Colour datapoints of a Hue lamp: key of an RGB light, state name, range if the object has none. */
const HUE_COLORS = [
  ['hue', 'hue', 360],
  ['saturation', 'sat', 254],
  ['red', 'r', 255],
  ['green', 'g', 255],
  ['blue', 'b', 255],
];

/**
 * Adds the lights and plugs and collects the scenes of the room groups.
 *
 * @param {import('../discovery.js').DiscoveryContext} ctx
 */
export function discoverHue({ byId, objects, rooms, add, matching, scenes, locale }) {
  // lights and plugs: an "on" switch with a "reachable" sibling; without a level/bri datapoint it is a plug
  const hueOn = matching(/^hue\.\d+\..+\.on$/, (o) => o.role === 'switch.light' && byId.has(`${parentOf(o.id)}.reachable`));
  for (const o of hueOn) {
    const base = parentOf(o.id);
    // the object name is "<lamp name>.on"
    const name = (o.name.split('.').slice(-2, -1)[0] || base.split('.').pop()).trim();
    if (ENTERTAINMENT.test(name)) {
      continue;
    }
    const dimmer = byId.get(`${base}.level`) || byId.get(`${base}.bri`);
    const isPlug = !dimmer;
    const states = { power: o.id };
    // `bri` datapoints range up to 254, `level` up to 100
    const options = dimmer ? { brightnessMax: dimmer.id.endsWith('.bri') ? 254 : 100 } : {};
    if (dimmer) {
      states.brightness = dimmer.id;
    }
    // colour lamps: hue in degrees, saturation up to 254, red/green/blue up to 255 (ranges of the hue adapter)
    for (const [key, state, max] of HUE_COLORS) {
      const c = byId.get(`${base}.${state}`);
      if (c && c.write !== false) {
        states[key] = c.id;
        const option = { hue: 'hueMax', saturation: 'saturationMax', red: 'rgbMax' }[key];
        if (option) {
          options[option] = c.max ?? max;
        }
      }
    }
    const isColor = Boolean(states.hue || states.red);
    add(
      {
        id: `hue_${slug(base.split('.').slice(2).join('_'))}`,
        type: isColor ? 'rgb' : isPlug ? 'switch' : 'light',
        name,
        states,
        options,
        ...(iconFor(name) ? { icon: iconFor(name) } : {}),
      },
      rooms.guess(name),
    );
  }

  // Hue room groups expose their saved scenes as buttons (scene_*)
  const buttons = matching(/^hue\.\d+\..+\.scene_[^.]+$/, (o) => o.role === 'button');
  for (const b of buttons) {
    const base = parentOf(b.id);
    const group = objectName(objects?.get(base)?.common?.name, locale) || base.split('.').pop();
    const label = b.name.replace(/^Scene\s+/i, '');
    const id = `hue_${slug(group)}_${slug(label)}`;
    scenes.push({
      id: scenes.some((scene) => scene.id === id) ? `hue_${slug(base)}_${slug(label)}` : id,
      name: `${group}: ${label}`,
      icon: sceneIcon(label),
      actions: [{ state: b.id, value: true }],
    });
  }
}
