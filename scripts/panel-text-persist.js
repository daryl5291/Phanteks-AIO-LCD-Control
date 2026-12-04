'use strict';
/*
 * Does panel-drawn text STAY on screen, or only flash at the commit?
 *
 * The font sweep proved the firmware renders hasText. It did not answer the
 * question that decides whether this is useful: text that persists means
 * readouts can sit over natively-decoded video at full frame rate, updated
 * once a second. Text that only appears for a moment when the layout is
 * selected means every update costs a re-composite, which is the flicker this
 * project spent weeks pacing around.
 *
 * So: set it ONCE, then touch nothing for a minute.
 */
const { LcdDisplay, WIDTH, HEIGHT } = require('../src/display');
const P = require('../src/protocol');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function solid([r, g, b]) {
  const buf = Buffer.alloc(WIDTH * HEIGHT * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
  }
  return buf;
}

(async () => {
  const seconds = Number(process.argv[2] || 60);
  const fontSize = Number(process.argv[3] || 4);

  const d = new LcdDisplay();
  d.open();
  await d.configure({ brightness: 100, screenOn: true });

  console.log('dark background, then the text goes on ONCE and is left alone.');
  await d.show(solid([10, 20, 60]));
  await wait(2000);

  await d.device.setMediaWidget(
    {
      layoutIndex: P.LAYOUT_FULLSCREEN,
      index: 0,
      count: 1,
      mode: 0,
      text: 'PERSIST TEST 1234567890',
      fontSize,
      color1: 0xffffffff,
      color2: 0xff000000,
    },
    300
  );
  await d.device.setLayout(P.LAYOUT_FULLSCREEN);

  console.log(`\ntext set at fontSize ${fontSize}. Nothing else will be sent for ${seconds}s.\n`);
  for (let left = seconds; left > 0; left -= 5) {
    console.log(`  ${left}s to go - is the text still on screen?`);
    await wait(5000);
  }

  d.close();
  console.log('\nDone. Did the text stay up the whole time, or flash and vanish?');
  process.exit(0);
})().catch((e) => {
  console.log('FAILED:', e.message.split('\n')[0]);
  process.exit(1);
});
