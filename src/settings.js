'use strict';
/**
 * Persisted settings.
 *
 * Stored as JSON in Electron's userData directory, so it survives reinstalls of
 * the app itself. Reads are defensive: a corrupt or partial file falls back to
 * defaults rather than preventing the app from starting, because a settings
 * problem should never leave the panel dark.
 */

const fs = require('fs');
const path = require('path');
const { clampBrightness } = require('./protocol');

const DEFAULTS = {
  /**
   * 'theme' renders a built-in HTML theme, 'media' an image, GIF or video,
   * 'web' somebody else's HTML page from disk - a Wallpaper Engine web
   * wallpaper, which is the same shape as a theme.
   */
  mode: 'theme',
  theme: 'default',

  /** Web wallpaper: a local index.html found by scanning, or picked by hand. */
  web: {
    path: '',
    title: '',
  },

  media: {
    path: '',
    /** 'image' covers stills and GIFs; 'video' uses a <video> element. */
    kind: '',
    fit: 'cover', // cover | contain
    loop: true,
    muted: true,
  },

  /** 'C' or 'F'. Applied by themes at render time. */
  units: 'C',

  /**
   * Look of the panel, applied by every theme rather than baked into each.
   *
   * `accent` drives the --accent custom property the shared stylesheet already
   * uses for gauges, bars and dials, so one value restyles all of them and a
   * new theme inherits it for free.
   */
  appearance: {
    accent: '#35e0d0',
    /** 24-hour clock. Affects every clock widget and theme clock. */
    clock24: false,
  },

  /**
   * Which readouts a theme shows. CPU temperature has no source yet, so a
   * CPU-only profile still shows usage.
   */
  sensors: {
    cpu: true,
    gpu: true,
    memory: true,
    disk: true,
  },

  /**
   * Widgets drawn over the chosen image or video.
   *
   * Costly for animated media: the panel plays video and GIFs from its own
   * decoder, and we cannot draw on frames it renders itself. Enabling this
   * forces those back to frame streaming, which is slower and can flicker.
   * Still images are unaffected - they have no frame rate to lose.
   *
   * `widgets` holds ids from the shared catalogue (themes/_shared/widget-defs.js);
   * order here is the order they appear on screen.
   */
  overlay: {
    enabled: false,
    /**
     * How the row is arranged.
     *
     * 'bar' spans the width and reads left to right; 'rail' stacks down one
     * side. Position and align keep their meanings in both - in a rail,
     * align picks the side and position slides the stack up or down it.
     */
    layout: 'bar', // bar | rail
    position: 'bottom', // top | middle | bottom
    /** Horizontal placement within the row. */
    align: 'left', // left | center | right
    size: 'medium', // small | medium | large
    /**
     * How each readout is drawn.
     *
     * 'ring' and 'arc' need a 0-100 level, which only sensor widgets have -
     * a clock has no percentage to sweep. Those fall back to text so mixing
     * them in a row still works.
     */
    style: 'tiles', // tiles | ring | arc
    widgets: ['clock', 'cpuTemp', 'gpuTemp', 'ram'],
  },

  /**
   * Weather, off by default.
   *
   * The ONLY outbound network access in the app. Sends nothing but the
   * coordinates you looked up - no IP geolocation, which would hand a third
   * party your location without asking. Refreshed every 15 minutes.
   */
  weather: {
    enabled: false,
    place: '',
    latitude: null,
    longitude: null,
  },

  brightness: 100,
  /** JPEG quality for streamed frames. Lower = smaller = higher frame rate. */
  quality: 80,

  /** Rotate the panel 180 degrees, for coolers mounted the other way up. */
  flipped: false,

  /**
   * Frames per second sent to the panel.
   *
   * Committing a frame makes the panel re-composite. Starting the next
   * transfer before that finishes is what causes flickering, so this caps how
   * often frames go out. Lower is steadier; higher is smoother if the panel
   * keeps up.
   */
  maxFps: 8,

  /**
   * LibreHardwareMonitor, the optional source of CPU temperature.
   *
   * The path is remembered only after it has passed the checks in
   * lhm-launcher.js, so a stale or edited settings file cannot turn this into
   * a way to launch an arbitrary program. autoStart raises a UAC prompt at
   * most once per app run - LHM needs ring 0, and that decision stays with
   * the person at the keyboard.
   */
  lhm: {
    autoStart: false,
    path: '',
  },

  /**
   * Rest mode: switch the panel off when you are not there.
   *
   * The panel has a power bit in its config packet, so this genuinely turns
   * the backlight off rather than just showing black - and it stops us
   * streaming frames to a screen nobody is looking at.
   *
   * `followSystem` reads Windows' own display-off timeout so the panel goes
   * dark with the monitors instead of on a second, competing schedule.
   */
  sleep: {
    enabled: true,
    followSystem: true,
    /** Used only when followSystem is off. */
    afterMinutes: 10,
  },

  startMinimised: false,
  autoStart: false,

  /**
   * Saved looks. Each is { id, name, config } where config holds only the keys
   * in PRESET_KEYS - see the note there for why it is a subset.
   */
  presets: [],
};

/**
 * What a preset captures.
 *
 * Deliberately the "look" only. Startup behaviour, window state and the preset
 * list itself are properties of the installation rather than of a look, so
 * applying a preset must not silently change whether the app starts with
 * Windows. Weather is included because the place is part of what you set up,
 * but it carries coordinates rather than a live reading.
 */
const PRESET_KEYS = [
  'mode',
  'theme',
  'media',
  'units',
  'sensors',
  'overlay',
  'weather',
  'brightness',
  'quality',
  'flipped',
  'maxFps',
];

/** Deep copy of just the preset-relevant settings. */
function capturePreset(values) {
  const config = {};
  for (const key of PRESET_KEYS) {
    if (values[key] !== undefined) config[key] = values[key];
  }
  return JSON.parse(JSON.stringify(config));
}

/** Deep merge that only accepts keys present in the defaults. */
function merge(defaults, loaded) {
  if (!loaded || typeof loaded !== 'object') return { ...defaults };
  const out = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = loaded[key];
    if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
      out[key] = merge(fallback, value);
    } else if (value === undefined || value === null) {
      out[key] = fallback;
    } else if (fallback === null) {
      // A null default carries no type to enforce. Without this, "optional
      // number" fields (weather coordinates) were discarded on every load,
      // because typeof null is 'object' and never matches a number.
      out[key] = value;
    } else if (typeof value === typeof fallback) {
      out[key] = value;
    } else {
      out[key] = fallback;
    }
  }
  return out;
}

class Settings {
  constructor(userDataDir) {
    this.file = path.join(userDataDir, 'settings.json');
    this.values = { ...DEFAULTS };
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.values = merge(DEFAULTS, JSON.parse(raw));
      // Earlier builds offered up to 255; the vendor range stops at 100.
      this.values.brightness = clampBrightness(this.values.brightness);
    } catch {
      // Missing or unreadable - defaults are already in place.
      this.values = { ...DEFAULTS };
    }
    return this.values;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.values, null, 2));
      return true;
    } catch (err) {
      console.error('Could not save settings:', err.message);
      return false;
    }
  }

  /** Shallow-merge a patch into the current values and persist. */
  update(patch) {
    const presets = this.values.presets || [];
    this.values = merge(DEFAULTS, { ...this.values, ...patch });
    // merge() rebuilds from DEFAULTS, where presets is an empty array; keep the
    // saved list unless the patch is explicitly changing it.
    if (!patch || patch.presets === undefined) this.values.presets = presets;
    this.save();
    return this.values;
  }

  /** Save the current look under a name, replacing one of the same name. */
  savePreset(name) {
    const trimmed = String(name || '').trim().slice(0, 40);
    if (!trimmed) return this.values;

    const preset = {
      id: `p${Date.now().toString(36)}`,
      name: trimmed,
      config: capturePreset(this.values),
    };

    const others = (this.values.presets || []).filter(
      (p) => p.name.toLowerCase() !== trimmed.toLowerCase()
    );
    this.values.presets = [...others, preset];
    this.save();
    return this.values;
  }

  /** Apply a saved preset over the current settings. */
  applyPreset(id) {
    const preset = (this.values.presets || []).find((p) => p.id === id);
    if (!preset) return this.values;
    return this.update(preset.config);
  }

  deletePreset(id) {
    this.values.presets = (this.values.presets || []).filter((p) => p.id !== id);
    this.save();
    return this.values;
  }
}

/** Celsius to the configured unit, with the suffix themes should display. */
function formatTemp(celsius, units) {
  if (celsius == null || !Number.isFinite(celsius)) return { value: null, unit: '°' };
  if (units === 'F') {
    return { value: celsius * 9 / 5 + 32, unit: '°F' };
  }
  return { value: celsius, unit: '°C' };
}

module.exports = { Settings, DEFAULTS, PRESET_KEYS, capturePreset, formatTemp };
