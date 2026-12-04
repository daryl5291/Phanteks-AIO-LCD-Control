'use strict';
/**
 * Determine the correct `direction` value and render size for this panel.
 *
 * getLcdSize keys the region off `direction % 2`:
 *   even -> landscape, LcdEdition x 720  (1480 x 720)
 *   odd  -> portrait,  720 x LcdEdition  (720 x 1480)
 *
 * Sending a portrait image with direction 0 fits it into a landscape region,
 * which is what produced a rotated square instead of a full-height image. Each
 * variant below pairs a direction with the render size that matches it, in a
 * distinct color, so the right combination is identifiable at a glance.
 *
 * SAFETY: only LcdDetail (42), LcdImage (40) and LcdInfo (48) are used, with
 * direction values 0-3 exactly as NexLinq uses them.
 */

const { LcdDevice } = require('./device');
const { buildOrientationPattern } = require('./pattern');
const P = require('./protocol');

const LONG = P.DEFAULT_SCREEN_HEIGHT; // 1480
const SHORT = P.SCREEN_WIDTH; // 720
const HOLD_MS = 8000;

/** Portrait render for odd directions, landscape for even. */
const VARIANTS = [
  { color: 'red', direction: 0, w: LONG, h: SHORT },
  { color: 'green', direction: 1, w: SHORT, h: LONG },
  { color: 'purple', direction: 2, w: LONG, h: SHORT },
  { color: 'orange', direction: 3, w: SHORT, h: LONG },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('Encoding patterns (one per direction)...');
  for (const v of VARIANTS) v.image = buildOrientationPattern(v.w, v.h, v.color);

  const device = new LcdDevice();
  device.open();

  console.log('\nWatch the panel. Each step holds 8 seconds.\n');
  console.log('For each, note THREE things:');
  console.log('  1. is the CIRCLE round, or squashed into an oval?');
  console.log('  2. which way does the BLACK ARROW point?');
  console.log('  3. which corner holds the WHITE SQUARE?\n');

  try {
    for (const [i, v] of VARIANTS.entries()) {
      console.log(
        `[${i + 1}/4] ${v.color.toUpperCase().padEnd(7)} direction=${v.direction}  render ${v.w}x${v.h}`
      );
      try {
        await device.setConfig({
          screenOn: true,
          brightness: 100,
          bgMode: 0,
          direction: v.direction,
        });
        // Image must land before the layout - the layout is what redraws.
        await device.sendImage(v.image, P.BG_SLOT);
        await device.setLayout(P.LAYOUT_FULLSCREEN);
        console.log(`      sent (${v.image.length}B), holding...`);
      } catch (err) {
        console.log(`      FAILED: ${err.message}`);
      }
      await sleep(HOLD_MS);
    }

    console.log('\nDone. Which color filled the whole panel correctly,');
    console.log('and where was the white square in that one?');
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
