'use strict';
/**
 * Phanteks LCD6-HD wire protocol.
 *
 * Derived from LibPhanteks.dll (Phanteks NexLinq 1.5.0.0), decompiled with ilspycmd.
 * Reference: LibPhanteks/Lcd6hdMaster.cs, Crc16Modbus.cs, Lcd6hdCmdType.cs
 *
 * The device is driven over TWO interfaces simultaneously:
 *   MI_01 (HID)    - commands, config, handshake, widget/layout setup
 *   MI_00 (WinUSB) - bulk media payloads (JPEG images, video)
 */

const VID = 0x1f3a;
const PID = 0x6502;

/** Bulk endpoints on MI_00. */
const EP_IN = 0x83;
const EP_OUT = 0x04;

/** Bulk packet size is fixed at 512 bytes. */
const BULK_PACKET_SIZE = 512;

/** Page number occupies bytes 9..11 (24-bit BE); payload starts at byte 12. */
const BULK_HEADER_LEN = 12;
const BULK_PAYLOAD_LEN = BULK_PACKET_SIZE - BULK_HEADER_LEN; // 500

/** The device echoes the acknowledged page at bytes 6..8 (24-bit BE). */
const ACK_PAGE_OFFSET = 6;

/** HID report framing: byte 0 is the report ID, byte 1 the command. */
const HID_REPORT_ID = 0x01;
const HID_HEADER_LEN = 11;

/** Screen geometry. `edition` is reported by the device (1480 on this unit). */
const SCREEN_WIDTH = 720;
const DEFAULT_SCREEN_HEIGHT = 1480;

/**
 * Layout 1 is the single full-screen region: getLcdSize returns
 * 720 x LcdEdition for lcdIndex 0 in portrait. Layout 0 is the boot/logo
 * screen, and the higher indices are multi-zone widget layouts that leave
 * a full-screen background only partly visible.
 */
const LAYOUT_FULLSCREEN = 1;
const LAYOUT_LOGO = 0;

/** Lcd6hdCmdType, verbatim from the decompiled enum. */
const Cmd = {
  None: 0,
  DeviceIn: 1,
  DeviceOut: 2,
  UpgradeSuccess: 3,
  Handshake: 33,
  ProductInfo: 34,
  LcdUpgradeStart: 35, // firmware write - never send
  LcdUpgrade: 36, // firmware write - never send
  SnGet: 37,
  SnSet: 38,
  LcdText: 39,
  LcdImage: 40,
  LcdVideo: 41,
  LcdDetail: 42,
  LcdReset: 47,
  LcdInfo: 48,
  LcdFctImage: 49,
  LcdFct: 50,
  LcdVideo_USB: 81,
  LcdFctVideo_USB: 84,
};

/**
 * Commands this project will never send, with the reason each is barred.
 *
 * Bricking the panel realistically requires writing firmware, which is only
 * reachable through 35/36. The other two are destructive rather than fatal, but
 * nothing here needs them either. Displaying images does not require any of them.
 */
const FORBIDDEN_COMMANDS = new Map([
  [Cmd.LcdUpgradeStart, 'begins a firmware write - can brick the panel'],
  [Cmd.LcdUpgrade, 'writes firmware - can brick the panel'],
  [Cmd.SnSet, 'overwrites the unit serial number'],
  [Cmd.LcdReset, 'factory reset - NexLinq sends this with an "mkfs" payload'],
]);

/**
 * Single chokepoint for outbound commands. Every packet builder calls this, so
 * a forbidden command cannot reach the device by any path, including a caller
 * passing one in by mistake.
 */
function assertCommandAllowed(cmd) {
  const reason = FORBIDDEN_COMMANDS.get(cmd);
  if (reason) {
    throw new Error(`Refusing to send command ${cmd}: ${reason}.`);
  }
  return cmd;
}

/**
 * CRC16/Modbus - init 0xFFFF, reflected poly 0xA001.
 * Port of LibPhanteks.Crc16Modbus.Compute.
 */
function crc16Modbus(data) {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
    }
  }
  return crc & 0xffff;
}

/** Append the CRC little-endian, matching ComputeToLittleEndian. */
function withCrc(data) {
  const crc = crc16Modbus(data);
  return Buffer.concat([data, Buffer.from([crc & 0xff, (crc >> 8) & 0xff])]);
}

/** Verify a packet whose final two bytes are its CRC. */
function verifyCrc(packetWithCrc) {
  if (packetWithCrc.length < 2) return false;
  const body = packetWithCrc.subarray(0, packetWithCrc.length - 2);
  const expected = packetWithCrc.readUInt16LE(packetWithCrc.length - 2);
  return crc16Modbus(body) === expected;
}

/** Write a 24-bit big-endian integer at `offset`. */
function writeUInt24BE(buf, value, offset) {
  buf[offset] = (value >> 16) & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
  buf[offset + 2] = value & 0xff;
}

/** Read a 24-bit big-endian integer at `offset`. */
function readUInt24BE(buf, offset) {
  return (buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2];
}

/**
 * Build one HID command report.
 *
 * Layout (from SetLcdInfo and friends):
 *   [0]     report ID (0x01)
 *   [1]     command
 *   [2]     0x00
 *   [3]     total item count
 *   [4]     item index
 *   [5]     layout index
 *   [6..8]  sequence number, 24-bit BE
 *   [11..]  payload
 */
function buildHidReport(reportLength, { cmd, total = 0, index = 0, layoutIndex = 0, seq = 0, payload }) {
  assertCommandAllowed(cmd);
  const buf = Buffer.alloc(reportLength);
  buf[0] = HID_REPORT_ID;
  buf[1] = cmd;
  buf[2] = 0x00;
  buf[3] = total;
  buf[4] = index;
  buf[5] = layoutIndex;
  writeUInt24BE(buf, seq, 6);
  if (payload && payload.length) {
    const max = reportLength - HID_HEADER_LEN;
    if (payload.length > max) {
      throw new Error(`Payload ${payload.length}B exceeds ${max}B of HID report space.`);
    }
    payload.copy(buf, HID_HEADER_LEN);
  }
  return buf;
}

/**
 * Build one 512-byte bulk media packet carrying `page` of `media`.
 * Payload is sliced at BULK_PAYLOAD_LEN and zero-padded to a full packet.
 */
function buildBulkPacket(media, page) {
  const buf = Buffer.alloc(BULK_PACKET_SIZE);
  writeUInt24BE(buf, page, 9);
  media.copy(buf, BULK_HEADER_LEN, page * BULK_PAYLOAD_LEN, (page + 1) * BULK_PAYLOAD_LEN);
  return buf;
}

/** Total pages needed to transfer `media`. */
const pageCount = (media) => Math.ceil(media.length / BULK_PAYLOAD_LEN);

/** Extract the acknowledged page number from a 512-byte device reply. */
const parseAckPage = (reply) => readUInt24BE(reply, ACK_PAGE_OFFSET);

// ---------------------------------------------------------------------------
// Images (HID channel)
//
// Images do NOT use the bulk pipe - that carries video. Stills are chunked
// across HID reports at a fixed 1012 bytes per page. Reference: WriteImage.
// ---------------------------------------------------------------------------

/** Fixed image chunk size. 12B header + 1012B fits inside a 1025B report. */
const IMAGE_CHUNK_LEN = 1012;
const IMAGE_HEADER_LEN = 12;

/** Slot 255 is the background layer and must be JPEG; other slots are PNG. */
const BG_SLOT = 255;

/** Pages needed to transfer an image. */
const imagePageCount = (image) => Math.ceil(image.length / IMAGE_CHUNK_LEN);

/**
 * Build one HID image page.
 *
 *   [0]      report ID
 *   [1]      LcdImage (40)
 *   [2..5]   total image length, 32-bit BE
 *   [6..8]   page number, 24-bit BE
 *   [9..10]  chunk length + 1, 16-bit BE
 *   [11]     image slot
 *   [12..]   payload
 *
 * The "+1" on the chunk length is what the firmware expects - it counts the
 * slot byte at [11] along with the payload.
 */
function buildImagePacket(reportLength, { image, page, slot = BG_SLOT }) {
  const total = imagePageCount(image);
  if (page >= total) throw new Error(`Page ${page} is past the end (${total} pages).`);

  const start = page * IMAGE_CHUNK_LEN;
  const chunkLen = Math.min(IMAGE_CHUNK_LEN, image.length - start);

  const buf = Buffer.alloc(reportLength);
  buf[0] = HID_REPORT_ID;
  buf[1] = assertCommandAllowed(Cmd.LcdImage);
  buf.writeUInt32BE(image.length, 2);
  writeUInt24BE(buf, page, 6);
  buf.writeUInt16BE(chunkLen + 1, 9);
  buf[11] = slot;
  image.copy(buf, IMAGE_HEADER_LEN, start, start + chunkLen);
  return buf;
}

/** Vendor UI range: NexLinq's UI offers 10-100. */
const BRIGHTNESS_MIN = 10;
const BRIGHTNESS_MAX = 100;

/** Bring a stored or requested brightness into the vendor's range. */
function clampBrightness(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return BRIGHTNESS_MAX;
  return Math.min(BRIGHTNESS_MAX, Math.max(BRIGHTNESS_MIN, Math.round(n)));
}

/** Flags bit 2. SET means the screen is OFF - see buildConfigPacket. */
const FLAG_SCREEN_OFF = 1 << 2;

/**
 * Build the display-config report (LcdDetail, cmd 42).
 *
 *   [9..10]  payload length (always 9)
 *   [11]     display mode
 *   [12]     brightness (vendor UI range 10-100)
 *   [13]     direction (rotation)
 *   [14]     background mode - 0 selects the image layer
 *   [15]     flags: bit0 = fahrenheit, bit1 = flipLayout, bit2 = screen OFF
 *   [16..19] background color, A R G B
 *
 * Bit 2 reads the opposite way round to what its vendor name ("power")
 * suggests. NexLinq 1.5.1.2 copies PhLcd.power straight into it
 * (Lcd6hdMaster.SetLcdConfig), and its UI stores power=0 for the ON radio
 * button and power=1 for OFF (lcd6hd.js). Treating 1 as "on" blanked the panel
 * on every open and refresh (seen on firmware 1.0.0.13). Callers therefore
 * say screenOn, and the inversion happens only here.
 */
function buildConfigPacket(
  reportLength,
  {
    mode = 0,
    screenOn = true,
    brightness = 100,
    direction = 0,
    flipLayout = 0,
    celsius = true,
    bgMode = 0,
    bgColor = { a: 255, r: 0, g: 0, b: 0 },
  } = {}
) {
  if (brightness < 0 || brightness > 255) {
    throw new Error(`Brightness ${brightness} is outside 0-255.`);
  }
  const flags = (celsius ? 0 : 1) | (flipLayout << 1) | (screenOn ? 0 : FLAG_SCREEN_OFF);

  const buf = Buffer.alloc(reportLength);
  buf[0] = HID_REPORT_ID;
  buf[1] = assertCommandAllowed(Cmd.LcdDetail);
  buf.writeUInt16BE(9, 9);
  buf[11] = mode;
  buf[12] = brightness;
  buf[13] = direction;
  buf[14] = bgMode;
  buf[15] = flags;
  buf[16] = bgColor.a;
  buf[17] = bgColor.r;
  buf[18] = bgColor.g;
  buf[19] = bgColor.b;
  return buf;
}

/** Read the acknowledged page out of a HID reply (bytes 6..8, 24-bit BE). */
const parseHidAckPage = (reply) => readUInt24BE(reply, 6);

// ---------------------------------------------------------------------------
// Video (bulk channel)
//
// Completely different from the image path. The panel decodes H.264 itself, so
// a whole MP4 is uploaded once and played locally - no per-frame USB cost and
// no commit per frame. Reference: WriteVideo / ReadVideoData.
//
// NexLinq's own transcode (FFmpegConverter.CutVideo):
//   ffmpeg -y -i in -an -vf "...,scale=W:H" -c:v h264_nvenc -b:v {kbps}k -r {fps}
// with fps capped at 30 and bitrate capped at 3000 kb/s.
// ---------------------------------------------------------------------------

/** Bulk writes are one big buffer, not 512-byte packets. */
const VIDEO_PACKET_SIZE = 204800;
const VIDEO_HEADER_LEN = 12;
const VIDEO_CHUNK_LEN = VIDEO_PACKET_SIZE - VIDEO_HEADER_LEN; // 204788

/** Hard ceiling enforced by NexLinq before it will upload. */
const VIDEO_MAX_BYTES = 62914560; // 60 MB

/** Encoder limits the panel is known to accept. */
const VIDEO_MAX_FPS = 30;
const VIDEO_MAX_KBPS = 3000;

const videoPageCount = (video) => Math.ceil(video.length / VIDEO_CHUNK_LEN);

/**
 * Build one bulk video packet.
 *
 *   [0]      0x02              (bulk marker, not a HID report ID)
 *   [1]      81                LcdVideo_USB
 *   [2..5]   total length      32-bit BE
 *   [6..8]   page              24-bit BE
 *   [9..11]  chunk length      24-bit BE
 *   [12..]   payload
 */
function buildVideoPacket(video, page) {
  const total = videoPageCount(video);
  if (page >= total) throw new Error(`Page ${page} is past the end (${total} pages).`);

  const start = page * VIDEO_CHUNK_LEN;
  const chunkLen = Math.min(VIDEO_CHUNK_LEN, video.length - start);

  const buf = Buffer.alloc(VIDEO_PACKET_SIZE);
  buf[0] = 0x02;
  buf[1] = assertCommandAllowed(Cmd.LcdVideo_USB);
  buf.writeUInt32BE(video.length, 2);
  writeUInt24BE(buf, page, 6);
  writeUInt24BE(buf, chunkLen, 9);
  video.copy(buf, VIDEO_HEADER_LEN, start, start + chunkLen);
  return buf;
}

/**
 * Build an LcdInfo report describing a single full-screen MEDIA widget.
 *
 * Video is not a background: it is widget type 3 with mode 1. Layout 1 index 0
 * is the full-screen region (1480x720 in landscape), which is the geometry
 * NexLinq calls widgetType 4.
 *
 * Payload (from SetLcdInfo, the `widget == 3` branch):
 *   [0]      widget    3 = media
 *   [1]      mode      1 = video, 0 = image. 255-mode signals "no media"
 *   [2]      position
 *   [3]      hasText
 *   [4]      fontSize
 *   [5]      text length, [6..] text (max 50)
 *   [66..69] color 1 ARGB, [70..73] color 2 ARGB
 */
function buildMediaWidgetPacket(
  reportLength,
  {
    layoutIndex = 1,
    index = 0,
    count = 1,
    mode = 1,
    /*
     * Text drawn by the PANEL, not by us.
     *
     * The payload has carried these fields all along and we have always sent
     * them zeroed. If the firmware draws them over its own video playback,
     * readouts stop costing the frame rate: today, switching the overlay on
     * forces every frame through us at 8fps because we cannot paint on frames
     * the panel decodes itself.
     *
     * 50 characters is the payload's limit.
     */
    text = '',
    fontSize = 0,
    position = 0,
    color1 = 0,
    color2 = 0,
  } = {}
) {
  const buf = Buffer.alloc(reportLength);
  buf[0] = HID_REPORT_ID;
  buf[1] = assertCommandAllowed(Cmd.LcdInfo);
  buf[2] = 0;
  buf[3] = count;
  buf[4] = index;
  buf[5] = layoutIndex;
  writeUInt24BE(buf, 0, 6); // sequence

  const payload = HID_HEADER_LEN;
  buf[payload + 0] = 3; // media widget
  buf[payload + 1] = mode; // 1 = video
  buf[payload + 2] = position;

  const label = String(text || '').slice(0, 50);
  buf[payload + 3] = label ? 1 : 0; // hasText
  buf[payload + 4] = fontSize;
  buf[payload + 5] = label.length;
  if (label) buf.write(label, payload + 6, 'latin1');

  // ARGB, and only consulted when the widget draws text. Guarded because the
  // report length is a constructor option: a caller passing a short one would
  // otherwise throw from deep inside Buffer rather than simply omitting them.
  if (payload + 74 <= buf.length) {
    buf.writeUInt32BE(color1 >>> 0, payload + 66);
    buf.writeUInt32BE(color2 >>> 0, payload + 70);
  }
  return buf;
}

/**
 * Build the layout-select report (LcdInfo, cmd 48).
 *
 * The panel will not render a pushed image until a layout has been selected -
 * this is what tells it what to composite. Layout 0 is the special "background
 * only, no widgets" case, which is what a full-screen custom frame wants.
 *
 *   [3] item count   [4] item index   [5] layout index
 *
 * Reference: SetLcdInfo, the `layoutIndex == 0` branch. Unlike most commands
 * this one is not acknowledged, so callers should not wait for a reply.
 */
function buildLayoutPacket(reportLength, layoutIndex = 0) {
  const buf = Buffer.alloc(reportLength);
  buf[0] = HID_REPORT_ID;
  buf[1] = assertCommandAllowed(Cmd.LcdInfo);
  buf[2] = 0;
  buf[3] = 1;
  buf[4] = 0;
  buf[5] = layoutIndex;
  return buf;
}

module.exports = {
  VID,
  PID,
  EP_IN,
  EP_OUT,
  BULK_PACKET_SIZE,
  BULK_HEADER_LEN,
  BULK_PAYLOAD_LEN,
  HID_REPORT_ID,
  HID_HEADER_LEN,
  SCREEN_WIDTH,
  DEFAULT_SCREEN_HEIGHT,
  LAYOUT_FULLSCREEN,
  LAYOUT_LOGO,
  Cmd,
  FORBIDDEN_COMMANDS,
  assertCommandAllowed,
  crc16Modbus,
  withCrc,
  verifyCrc,
  writeUInt24BE,
  readUInt24BE,
  buildHidReport,
  buildBulkPacket,
  pageCount,
  parseAckPage,
  IMAGE_CHUNK_LEN,
  IMAGE_HEADER_LEN,
  BG_SLOT,
  imagePageCount,
  buildImagePacket,
  buildConfigPacket,
  BRIGHTNESS_MIN,
  BRIGHTNESS_MAX,
  clampBrightness,
  FLAG_SCREEN_OFF,
  buildLayoutPacket,
  parseHidAckPage,
  VIDEO_PACKET_SIZE,
  VIDEO_CHUNK_LEN,
  VIDEO_MAX_BYTES,
  VIDEO_MAX_FPS,
  VIDEO_MAX_KBPS,
  videoPageCount,
  buildVideoPacket,
  buildMediaWidgetPacket,
};
