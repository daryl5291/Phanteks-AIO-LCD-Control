'use strict';
/**
 * One question, one answer: does re-sending the CONFIG commit a new image?
 *
 * An image alone never appears on the panel. Selecting the layout definitely
 * commits it but re-composites, which flickers on a stream. If the config
 * commits instead, the app can stream smoothly.
 *
 * This alternates two solid full-screen colors, committing only with config.
 * If the panel alternates, config commits. If it freezes on the first color,
 * it does not. Nothing subtle to judge.
 *
 * SAFETY: uses only LcdImage (40), LcdDetail (42) and LcdInfo (48), with the
 * framing and value ranges NexLinq itself uses.
 */

const jpeg = require('jpeg-js');
const { LcdDevice } = require('./device');
const P = require('./protocol');

const WIDTH = P.DEFAULT_SCREEN_HEIGHT; // 1480
const HEIGHT = P.SCREEN_WIDTH; // 720
const DIRECTION = 0;
const SWAPS = 8;
const HOLD_MS = 1200;

function solid(r, g, b) {
  const data = Buffer.alloc(WIDTH * HEIGHT * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return jpeg.encode({ data, width: WIDTH, height: HEIGHT }, 70).data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const config = (device) =>
  device.setConfig({ screenOn: true, brightness: 100, bgMode: 0, direction: DIRECTION });

async function main() {
  console.log('Encoding two solid colors...');
  const colors = [
    { name: 'RED', image: solid(210, 30, 30) },
    { name: 'BLUE', image: solid(30, 70, 220) },
  ];

  const device = new LcdDevice();
  device.open();

  try {
    // Establish background-image mode with a layout commit, once.
    await config(device);
    await device.sendImage(colors[0].image, P.BG_SLOT);
    await device.setLayout(P.LAYOUT_FULLSCREEN, 200);
    console.log('\nPanel should now be RED (committed with the layout).');
    await sleep(1500);

    // Deliberately END ON BLUE. The final state is then decisive on its own:
    // no one has to watch it happen, and the answer survives walking away.
    console.log('\nNow sending BLUE, committed with CONFIG only...');
    await device.sendImage(colors[1].image, P.BG_SLOT);
    await config(device);
    await sleep(1500);

    console.log('\n=== Look at the panel now ===');
    console.log('  BLUE -> config commits. Streaming will be smooth.');
    console.log('  RED  -> config does NOT commit; only the layout does.');
    console.log('\nIt stays on that color until something else is sent.');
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
