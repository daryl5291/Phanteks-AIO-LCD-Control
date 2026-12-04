'use strict';
/*
 * Does the panel draw text itself?
 *
 * The media widget payload has carried hasText / fontSize / text / two ARGB
 * colors since the beginning and this project has always sent them zeroed.
 * If the firmware renders them, readouts over video stop costing the frame
 * rate: today, switching the overlay on forces every frame to be composited
 * here and streamed at 8fps, because we cannot paint onto frames the panel
 * decodes itself.
 *
 * Shows a plain background, then declares the widget WITH text, holding each
 * step long enough to see. Only ever sends LcdInfo and image data - the same
 * commands normal operation uses.
 */
const { LcdDisplay } = require('../src/display');
const { DEFAULT_HID_REPORT_LENGTH } = require('../src/device');
const P = require('../src/protocol');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (m) => console.log(`  [+${String(Math.round((Date.now() - t0) / 1000)).padStart(2)}s] ${m}`);

/** A flat color frame, so any text the panel draws is unmistakable. */
function solid(width, height, [r, g, b]) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
  }
  return buf;
}

(async () => {
  const d = new LcdDisplay();
  d.open();
  await d.configure({ brightness: 100, screenOn: true });

  const { WIDTH, HEIGHT } = require('../src/display');
  say(`panel ${WIDTH}x${HEIGHT} - showing a dark blue background`);
  await d.show(solid(WIDTH, HEIGHT, [10, 20, 60]));
  await wait(3000);

  /*
   * Sweep the font size.
   *
   * A single size proving nothing is ambiguous: it could mean the firmware
   * ignores hasText, or that this particular size renders at zero pixels. Six
   * of them held fifteen seconds each settles which.
   */
  for (const fontSize of [1, 2, 3, 4, 6, 8]) {
    const label = `FONT ${fontSize} - CPU 62C`;
    say(`text "${label}" at fontSize ${fontSize} - holding 15s`);
    await d.device.setMediaWidget(
      {
        layoutIndex: P.LAYOUT_FULLSCREEN,
        index: 0,
        count: 1,
        mode: 0,
        text: label,
        fontSize,
        color1: 0xffffffff,
        color2: 0xff000000,
      },
      300
    );
    await d.device.setLayout(P.LAYOUT_FULLSCREEN);
    await wait(15000);
  }

  say('clearing text and restoring a plain widget');
  await d.device.setMediaWidget(
    { layoutIndex: P.LAYOUT_FULLSCREEN, index: 0, count: 1, mode: 0 },
    300
  );
  await d.device.setLayout(P.LAYOUT_FULLSCREEN);
  await wait(1500);

  d.close();
  console.log('\nDid any text appear on the panel? Which font sizes, and where?');
  process.exit(0);
})().catch((e) => {
  console.log('FAILED:', e.message.split('\n')[0]);
  process.exit(1);
});
