"use strict";
/**
 * Does rest mode darken this panel?
 *
 * Sets the config packet's screen-off bit for 10s, then clears it.
 *
 * Only ever sends the ordinary config packet - the same one the brightness
 * slider uses.
 */
const { LcdDisplay } = require("../src/display");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (m) => console.log(`  [+${String(Math.round((Date.now() - t0) / 1000)).padStart(2)}s] ${m}`);

(async () => {
  const d = new LcdDisplay();
  d.open();

  await d.configure({ brightness: 100, screenOn: true });
  say("baseline: lit, brightness 100. Watch the panel.");
  await wait(4000);

  say(">>> screen-off bit set. Panel should go DARK for 10s.");
  await d.configure({ screenOn: false });
  await wait(10000);

  await d.configure({ screenOn: true });
  say("screen-off bit cleared. Panel should be lit again.");
  await wait(5000);

  d.close();
  console.log("\ndone - did the panel go dark and come back?");
  // Explicit, because close() fires usbInterface.release() without waiting
  // for its callback: libusb's event thread can outlive the script and keep
  // holding the panel. A script left running this way makes the app report
  // "another program is using the panel - close Phanteks NexLinq", which
  // sends you hunting for a program that is not running.
  process.exit(0);
})().catch((e) => {
  console.log("FAILED:", e.message.split("\n")[0]);
  process.exit(1);
});
