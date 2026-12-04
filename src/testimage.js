'use strict';
/**
 * First write to the display: push a test pattern to the background layer.
 *
 * The pattern is designed to answer questions no descriptor can:
 *   - distinctly colored corners reveal rotation and mirroring
 *   - a vertical gradient reveals which end is "up"
 *   - a centre bar and edge rules reveal scaling and cropping
 *
 * Fully reversible: relaunching NexLinq, or power-cycling, restores the screen.
 */

const jpeg = require('jpeg-js');
const { LcdDevice } = require('./device');
const P = require('./protocol');

const WIDTH = P.SCREEN_WIDTH; // 720
const HEIGHT = P.DEFAULT_SCREEN_HEIGHT; // 1480
const CORNER = 90;
const JPEG_QUALITY = 85;

/** Build a 720x1480 RGBA test pattern. */
function buildPattern(width, height) {
  const data = Buffer.alloc(width * height * 4);
  const put = (x, y, r, g, b) => {
    const i = (y * width + x) * 4;
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  };

  for (let y = 0; y < height; y++) {
    // Vertical gradient: deep blue at the top fading to near-black at the bottom.
    const t = y / (height - 1);
    const bgR = Math.round(10 + 20 * (1 - t));
    const bgG = Math.round(20 + 40 * (1 - t));
    const bgB = Math.round(60 + 120 * (1 - t));

    for (let x = 0; x < width; x++) {
      let [r, g, b] = [bgR, bgG, bgB];

      // 1px white rule around the full perimeter - shows any cropping.
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        [r, g, b] = [255, 255, 255];
      }

      // Corner blocks: TL red, TR green, BL blue, BR white.
      const top = y < CORNER;
      const bottom = y >= height - CORNER;
      const left = x < CORNER;
      const right = x >= width - CORNER;
      if (top && left) [r, g, b] = [230, 40, 40];
      else if (top && right) [r, g, b] = [40, 210, 90];
      else if (bottom && left) [r, g, b] = [50, 110, 255];
      else if (bottom && right) [r, g, b] = [245, 245, 245];

      // Centre bar with a horizontal ramp - shows horizontal orientation.
      const midY = Math.floor(height / 2);
      if (y >= midY - 60 && y < midY + 60) {
        const ramp = Math.round((x / (width - 1)) * 255);
        [r, g, b] = [ramp, Math.round(255 - ramp * 0.6), 200];
      }

      // Quarter-height tick marks down the left edge.
      const quarter = Math.floor(height / 4);
      if (y % quarter < 4 && x < 40) [r, g, b] = [255, 220, 0];

      put(x, y, r, g, b);
    }
  }
  return { data, width, height };
}

async function main() {
  console.log(`Building ${WIDTH}x${HEIGHT} test pattern...`);
  const raw = buildPattern(WIDTH, HEIGHT);
  const encoded = jpeg.encode(raw, JPEG_QUALITY);
  const image = encoded.data;
  console.log(`  JPEG size : ${image.length} bytes`);
  console.log(`  Pages     : ${P.imagePageCount(image)} @ ${P.IMAGE_CHUNK_LEN}B`);

  const device = new LcdDevice();
  console.log('\nOpening device...');
  device.open();

  try {
    console.log('Setting display config (power on, bgMode=image)...');
    const cfgAck = await device.setConfig({ screenOn: true, brightness: 100, bgMode: 0, direction: 0 });
    console.log(cfgAck ? '  config acknowledged' : '  no config ack (continuing)');

    // Order matters: the panel only re-composites when it receives a layout,
    // so the image has to be in place BEFORE the layout is selected.
    console.log("Sending image to background slot 255...");
    const started = Date.now();
    let lastLogged = 0;

    await device.sendImage(image, P.BG_SLOT, (sent, total) => {
      const pct = Math.floor((sent / total) * 100);
      if (pct >= lastLogged + 10 || sent === total) {
        lastLogged = pct;
        process.stdout.write(`\r  ${pct}%  (${sent}/${total} pages)`);
      }
    });

    console.log('\nSelecting layout 1 (single full-screen region)...');
    await device.setLayout(P.LAYOUT_FULLSCREEN);

    const elapsed = Date.now() - started;
    console.log(`\n\nDone in ${elapsed}ms (${(image.length / 1024 / (elapsed / 1000)).toFixed(1)} KB/s).`);
    console.log('Look at the screen. Expected:');
    console.log('  - blue gradient, brightest at the top');
    console.log('  - corners: TL red, TR green, BL blue, BR white');
    console.log('  - a color ramp across the middle');
    console.log('  - a thin white border, and yellow ticks down the left edge');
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
