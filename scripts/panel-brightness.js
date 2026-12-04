'use strict';
/*
 * Does the panel obey CONFIG commands, as opposed to image commands?
 *
 * It is currently acknowledging frames and drawing none. Brightness is a
 * different command on a different path - no image transfer, no layout commit,
 * no compositing - so this separates "the panel is dead or ignoring us" from
 * "the panel is alive and executing commands but will not re-composite".
 *
 * Watch for the backlight dimming and brightening. Nothing here writes an
 * image, so whatever frame is stuck on screen stays stuck either way.
 */

const { LcdDisplay } = require('../src/display');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const d = new LcdDisplay();
  d.open();
  console.log('opened\n');

  for (const [label, level] of [['DIM', 10], ['BRIGHT', 100], ['DIM', 10], ['NORMAL', 100]]) {
    await d.configure({ brightness: level, flipped: false });
    console.log(`  ${label.padEnd(7)} brightness ${level} sent`);
    await wait(3000);
  }

  d.close();
  console.log('\ndone. Did the backlight change at all?');
  // Explicit, because close() fires usbInterface.release() without waiting
  // for its callback: libusb's event thread can outlive the script and keep
  // holding the panel. A script left running this way makes the app report
  // "another program is using the panel - close Phanteks NexLinq", which
  // sends you hunting for a program that is not running.
  process.exit(0);
})().catch((e) => {
  console.log('FAILED:', e.message.split('\n')[0]);
  process.exit(1);
});
