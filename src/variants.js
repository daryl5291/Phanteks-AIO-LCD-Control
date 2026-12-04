'use strict';
/**
 * Work out which command ordering actually makes the panel display a pushed image.
 *
 * Layout 0 turned out to be the boot/logo screen, so selecting it and then
 * pushing an image leaves the logo on screen. Two things are unknown: which
 * layout index composites a full-screen background, and whether the panel
 * re-renders when it receives the image or only when it receives a layout.
 *
 * Each variant paints a different color, so identifying the winner needs only
 * a glance rather than one run per hypothesis.
 *
 * SAFETY: uses only LcdDetail (42), LcdInfo (48) and LcdImage (40) - the same
 * commands, framing and value ranges NexLinq itself sends. No unknown command
 * bytes are probed, and firmware/reset commands are blocked in protocol.js.
 */

const { LcdDevice } = require('./device');
const { buildPattern } = require('./pattern');
const P = require('./protocol');

const WIDTH = P.SCREEN_WIDTH;
const HEIGHT = P.DEFAULT_SCREEN_HEIGHT;
const HOLD_MS = 7000;

const VARIANTS = [
  {
    color: 'red',
    label: 'layout 0, then image  (the ordering already tried - control)',
    run: async (d, img) => {
      await d.setLayout(0);
      await d.sendImage(img);
    },
  },
  {
    color: 'green',
    label: 'image, then layout 0  (panel may only composite on LcdInfo)',
    run: async (d, img) => {
      await d.sendImage(img);
      await d.setLayout(0);
    },
  },
  {
    color: 'purple',
    label: 'layout 8, then image  (8 is what configs.xml was using)',
    run: async (d, img) => {
      await d.setLayout(8);
      await d.sendImage(img);
    },
  },
  {
    color: 'orange',
    label: 'image, then layout 8',
    run: async (d, img) => {
      await d.sendImage(img);
      await d.setLayout(8);
    },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('Encoding test patterns...');
  const images = new Map(
    VARIANTS.map((v) => [v.color, buildPattern(WIDTH, HEIGHT, v.color)])
  );

  const device = new LcdDevice();
  device.open();
  console.log('Device open.\n');
  console.log('Watch the screen. Each step holds for 7 seconds.');
  console.log('Note the COLOR of any step that shows a flat tint with a white');
  console.log('corner square - and note WHICH corner the white square is in.\n');

  try {
    await device.setConfig({ screenOn: true, brightness: 100, bgMode: 0, direction: 0 });

    for (const [i, variant] of VARIANTS.entries()) {
      const image = images.get(variant.color);
      console.log(`[${i + 1}/${VARIANTS.length}] ${variant.color.toUpperCase()} - ${variant.label}`);
      try {
        await variant.run(device, image);
        console.log(`      sent (${image.length}B), holding ${HOLD_MS / 1000}s...`);
      } catch (err) {
        console.log(`      FAILED: ${err.message}`);
      }
      await sleep(HOLD_MS);
    }

    console.log('\nDone. Which color showed up, and where was the white square?');
    console.log('If none appeared, say so - that rules out all four orderings.');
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
