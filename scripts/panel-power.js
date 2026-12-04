"use strict";
/* Does the screen-off bit really darken the panel? Off for 6s, then back on. */
const { LcdDisplay } = require("../src/display");
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const d = new LcdDisplay(); d.open();
  await d.configure({ brightness: 100, flipped: false });
  console.log("panel on, normal brightness - holding 3s");
  await wait(3000);
  await d.configure({ screenOn: false });
  console.log("POWER OFF sent - panel should go dark for 6s");
  await wait(6000);
  await d.configure({ screenOn: true });
  d.invalidateLayout();
  console.log("POWER ON sent - panel should light again");
  await wait(3000);
  d.close();
  console.log("done");
  // Explicit, because close() fires usbInterface.release() without waiting
  // for its callback: libusb's event thread can outlive the script and keep
  // holding the panel. A script left running this way makes the app report
  // "another program is using the panel - close Phanteks NexLinq", which
  // sends you hunting for a program that is not running.
  process.exit(0);
})().catch(e => { console.log("FAILED:", e.message.split("\n")[0]); process.exit(1); });
