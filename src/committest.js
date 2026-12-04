'use strict';
/**
 * Find a commit that updates the panel WITHOUT flickering.
 *
 * Established so far:
 *   - image alone does not update the screen; something must commit it
 *   - selecting the layout commits, but re-selecting it every frame makes the
 *     panel re-composite, which reads as flickering
 *
 * Each strategy below streams the same animation - a white bar sweeping left to
 * right - so "is it updating?" is obvious at a glance, and any flicker shows up
 * against a flat background.
 *
 * SAFETY: only LcdImage (40), LcdDetail (42) and LcdInfo (48) are used, all with
 * the framing and value ranges NexLinq itself uses.
 */

const jpeg = require('jpeg-js');
const { LcdDevice } = require('./device');
const P = require('./protocol');

const WIDTH = P.DEFAULT_SCREEN_HEIGHT; // 1480
const HEIGHT = P.SCREEN_WIDTH; // 720
const DIRECTION = 0;
const QUALITY = 70;

const FRAMES = 24;
const FRAME_GAP_MS = 120;

const TINTS = {
  red: [170, 40, 40],
  green: [30, 150, 70],
  purple: [110, 55, 170],
  orange: [200, 120, 30],
};

/** Flat tint with a white bar whose position encodes the frame number. */
function frame(tint, step, total) {
  const [tr, tg, tb] = TINTS[tint];
  const data = Buffer.alloc(WIDTH * HEIGHT * 4);
  const barX = Math.floor((step / total) * (WIDTH - 120));

  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const bar = x >= barX && x < barX + 120;
      const i = (y * WIDTH + x) * 4;
      data[i] = bar ? 255 : tr;
      data[i + 1] = bar ? 255 : tg;
      data[i + 2] = bar ? 255 : tb;
      data[i + 3] = 255;
    }
  }
  return jpeg.encode({ data, width: WIDTH, height: HEIGHT }, QUALITY).data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const config = (device) =>
  device.setConfig({ screenOn: true, brightness: 100, bgMode: 0, direction: DIRECTION });

const STRATEGIES = [
  {
    color: 'red',
    label: 'image + layout every frame (baseline - expected to flicker)',
    async send(device, image) {
      await device.sendImage(image, P.BG_SLOT);
      await device.setLayout(P.LAYOUT_FULLSCREEN, 0);
    },
  },
  {
    color: 'green',
    label: 'image + config every frame (lighter commit?)',
    async send(device, image) {
      await device.sendImage(image, P.BG_SLOT);
      await config(device);
    },
  },
  {
    color: 'purple',
    label: 'image only (expected: no update at all)',
    async send(device, image) {
      await device.sendImage(image, P.BG_SLOT);
    },
  },
  {
    color: 'orange',
    label: 'image + layout, paced with a pause after the commit',
    async send(device, image) {
      await device.sendImage(image, P.BG_SLOT);
      await device.setLayout(P.LAYOUT_FULLSCREEN, 0);
      await sleep(160);
    },
  },
];

async function main() {
  console.log('Encoding animation frames...');
  const frames = {};
  for (const s of STRATEGIES) {
    frames[s.color] = Array.from({ length: FRAMES }, (_, i) => frame(s.color, i, FRAMES));
  }

  const device = new LcdDevice();
  device.open();

  console.log('\nEach strategy sweeps a WHITE BAR left to right for a few seconds.');
  console.log('For each color, note TWO things:');
  console.log('  1. does the bar MOVE (is the panel updating at all)?');
  console.log('  2. does the picture FLICKER while it moves?\n');

  try {
    await config(device);
    // The very first commit is what puts an image on screen at all.
    await device.sendImage(frames.red[0], P.BG_SLOT);
    await device.setLayout(P.LAYOUT_FULLSCREEN, 200);

    for (const [i, strategy] of STRATEGIES.entries()) {
      console.log(`[${i + 1}/4] ${strategy.color.toUpperCase().padEnd(7)} ${strategy.label}`);
      const started = Date.now();
      for (let step = 0; step < FRAMES; step++) {
        try {
          await strategy.send(device, frames[strategy.color][step]);
        } catch (err) {
          console.log(`      FAILED: ${err.message}`);
          break;
        }
        await sleep(FRAME_GAP_MS);
      }
      console.log(`      done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      await sleep(700);
    }

    console.log('\nWhich colors MOVED, and which of those were free of flicker?');
  } finally {
    device.close();
  }
}

main()
  .catch((err) => {
    console.error('\nFAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => process.exit(process.exitCode || 0));
