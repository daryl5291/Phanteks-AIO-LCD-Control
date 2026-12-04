'use strict';
/**
 * Try the panel's NATIVE video path.
 *
 * Instead of streaming JPEG frames over USB (one acknowledged 1012-byte packet
 * at a time, which caps us around 15fps), this uploads a whole H.264 MP4 once
 * and lets the panel decode and play it locally - no per-frame cost, no commit,
 * no flicker.
 *
 * Sequence, from LibPhanteks + LibFFmpeg:
 *   1. LcdDetail  (42) - display config
 *   2. LcdInfo    (48) - describe a full-screen MEDIA widget (widget 3, mode 1)
 *   3. LcdVideo_USB (81) - upload the MP4 over bulk in 204788-byte chunks
 *
 * Usage: node src/videotest.js <file.mp4>
 *
 * SAFETY: only commands NexLinq itself sends, with its framing. Firmware and
 * reset commands are blocked in protocol.js.
 */

const fs = require('fs');
const path = require('path');
const { LcdDevice } = require('./device');
const P = require('./protocol');

const DIRECTION = 0;

async function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) {
    console.error('Usage: node src/videotest.js <file.mp4>');
    process.exitCode = 1;
    return;
  }

  const video = fs.readFileSync(file);
  console.log(`Video : ${path.basename(file)}`);
  console.log(`Size  : ${(video.length / 1024).toFixed(0)} KB`);
  console.log(`Pages : ${P.videoPageCount(video)} @ ${P.VIDEO_CHUNK_LEN} bytes`);

  const device = new LcdDevice();
  device.open();

  try {
    console.log('\nConfiguring display...');
    await device.setConfig({ screenOn: true, brightness: 100, bgMode: 0, direction: DIRECTION });

    console.log('Declaring a full-screen media widget (layout 1, widget 3, mode 1)...');
    await device.setMediaWidget({ layoutIndex: P.LAYOUT_FULLSCREEN, index: 0, count: 1, mode: 1 });

    console.log('Uploading video over the bulk pipe...');
    const started = Date.now();
    let logged = 0;

    await device.sendVideo(video, (sent, total) => {
      const pct = Math.floor((sent / total) * 100);
      if (pct >= logged + 10 || sent === total) {
        logged = pct;
        process.stdout.write(`\r  ${pct}%  (${sent}/${total} pages)`);
      }
    });

    const secs = (Date.now() - started) / 1000;
    console.log(
      `\n\nUploaded in ${secs.toFixed(1)}s ` +
        `(${(video.length / 1024 / secs).toFixed(0)} KB/s).`
    );

    // Re-send the widget description to start playback. CheckLcdVideo does the
    // same once the upload finishes - Task.Delay(100), SetLcdInfo, Delay(200) -
    // so LcdInfo commits a video exactly as it commits an image.
    await new Promise((r) => setTimeout(r, 100));
    console.log('Committing (re-sending LcdInfo) to start playback...');
    await device.setMediaWidget(
      { layoutIndex: P.LAYOUT_FULLSCREEN, index: 0, count: 1, mode: 1 },
      200
    );
    console.log('\nWatch the panel: the clip should be playing on its own now,');
    console.log('with nothing further being sent over USB.');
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
