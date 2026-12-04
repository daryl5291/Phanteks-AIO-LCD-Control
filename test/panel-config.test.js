'use strict';
// Software only: no USB or HID handle is ever opened.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('../src/protocol');
const { LcdDisplay } = require('../src/display');
const { Settings } = require('../src/settings');

const config = (options) => P.buildConfigPacket(1025, options);
const FLAGS = 15;
const BRIGHTNESS = 12;

/** A display whose device records config packets instead of sending them. */
function fakeDisplay(options) {
  const display = new LcdDisplay(options);
  const sent = [];
  display.device.setConfig = async (c) => {
    sent.push(config(c));
    return Buffer.from([1, P.Cmd.LcdDetail]);
  };
  return { display, sent };
}

test('screen on leaves flags bit 2 clear, as NexLinq sends power=0', () => {
  assert.strictEqual(config({})[FLAGS], 0x00);
  assert.strictEqual(config({ screenOn: true })[FLAGS], 0x00);
});

test('screen off sets flags bit 2, as NexLinq sends power=1', () => {
  assert.strictEqual(config({ screenOn: false })[FLAGS], 0x04);
});

test('the other flag bits are unaffected', () => {
  assert.strictEqual(config({ celsius: false, flipLayout: 1 })[FLAGS], 0x03);
});

test('the rest of the packet matches the vendor layout', () => {
  const buf = config({ brightness: 100, direction: 2 });
  assert.deepStrictEqual(
    [...buf.subarray(0, 20)],
    [1, 42, 0, 0, 0, 0, 0, 0, 0, 0, 9, 0, 100, 2, 0, 0, 255, 0, 0, 0]
  );
});

test('brightness is clamped to the vendor range', () => {
  assert.strictEqual(P.clampBrightness(255), 100);
  assert.strictEqual(P.clampBrightness(0), 10);
  assert.strictEqual(P.clampBrightness(55), 55);
  assert.strictEqual(P.clampBrightness('x'), 100);
});

test('opening configuration turns the screen on and never exceeds 100', async () => {
  const { display, sent } = fakeDisplay();
  await display.configure({ brightness: 255 });
  assert.strictEqual(sent[0][FLAGS], 0x00);
  assert.strictEqual(sent[0][BRIGHTNESS], 100);
});

test('rest then wake: off keeps brightness, settings changes do not wake', async () => {
  const { display, sent } = fakeDisplay({ brightness: 60 });
  await display.configure({ screenOn: false });
  await display.configure({ brightness: 40 }); // slider moved while resting
  await display.configure({ screenOn: true });
  assert.deepStrictEqual(sent.map((b) => b[FLAGS]), [0x04, 0x04, 0x00]);
  assert.deepStrictEqual(sent.map((b) => b[BRIGHTNESS]), [60, 40, 40]);
});

test('configuration is logged, including a missing acknowledgement', async () => {
  const lines = [];
  const { display } = fakeDisplay({ log: (l) => lines.push(l) });
  await display.configure();
  display.device.setConfig = async () => null;
  await display.configure({ screenOn: false });
  assert.match(lines[0], /screen=on brightness=100 .*ack=yes/);
  assert.match(lines[1], /screen=off .*ack=NO REPLY/);
});

test('a saved brightness of 255 loads as 100', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ brightness: 255 }));
  assert.strictEqual(new Settings(dir).load().brightness, 100);
});

test('firmware-writing and destructive commands stay refused', () => {
  for (const cmd of [35, 36, 38, 47]) {
    assert.throws(() => P.assertCommandAllowed(cmd), /Refusing/);
  }
});
