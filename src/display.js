'use strict';
/**
 * The display layer: everything above this works in natural screen coordinates.
 *
 * Established on the hardware:
 *
 *   - The unit is mounted horizontally, so the visible surface is 1480x720.
 *   - `direction` selects BOTH the region shape and a rotation: even values use
 *     the landscape region (LcdEdition x 720), odd values the portrait one
 *     (720 x LcdEdition), and each step is 90 degrees.
 *   - Sending a LANDSCAPE frame with an even direction therefore needs no
 *     rotation on our side at all. 0 and 2 differ by 180 degrees, which covers
 *     either way the cooler ends up mounted.
 *   - An image on its own never appears. Selecting the layout is what commits
 *     it, so the image must be in place BEFORE the layout goes out, and the
 *     layout goes out on EVERY frame. Re-sending the config was tested as a
 *     cheaper commit and does not work - the panel keeps the previous frame.
 *   - Committing re-composites the panel. That is not what made it flicker:
 *     beginning the next transfer while it was still compositing was. Frames
 *     are paced upstream (maxFps) rather than committed less often, because
 *     committing less often just freezes the picture.
 *
 * An earlier version rendered portrait and rotated 90 degrees to compensate.
 * That forced a 720x1480 offscreen window, which Windows clamps to the desktop
 * work area - frames came back 722x1105 and arrived letterboxed. Rendering
 * landscape keeps the surface on-screen and removes the rotation entirely.
 */

const jpeg = require('jpeg-js');
const { LcdDevice } = require('./device');
const P = require('./protocol');

/** Visible drawing surface, in the orientation the user sees. */
const WIDTH = P.DEFAULT_SCREEN_HEIGHT; // 1480
const HEIGHT = P.SCREEN_WIDTH; // 720

/** Landscape directions. 2 is 0 rotated 180 degrees. */
const DIRECTION_NORMAL = 0;
const DIRECTION_FLIPPED = 2;

const DEFAULT_QUALITY = 85;

/** Encode a visible-space RGBA frame. No rotation - the panel takes landscape. */
function encodeFrame(rgba, quality = DEFAULT_QUALITY) {
  return jpeg.encode({ data: rgba, width: WIDTH, height: HEIGHT }, quality).data;
}

class LcdDisplay {
  constructor(options = {}) {
    this.device = new LcdDevice(options);
    this.quality = options.quality || DEFAULT_QUALITY;
    this.brightness = P.clampBrightness(options.brightness ?? 100);
    /** Remembered so a brightness or flip change cannot wake a resting panel. */
    this.screenOn = true;
    this.log = options.log || (() => {});
    this.flipped = options.flipped ?? false;
    this.layoutSettleMs = options.layoutSettleMs ?? 0;
    this._configured = false;
    // Layout is selected once per session, not per frame - see showEncoded.
    this._layoutSelected = false;
    /**
     * Whether the panel is composing its own video.
     *
     * null means UNKNOWN, which is the correct state after connecting: the
     * panel keeps whatever media widget it was last given, across an app
     * restart and across a USB re-open. Starting this at `false` assumed image
     * mode instead of establishing it, so after a video had played, a fresh
     * display object never redeclared the widget and the panel ignored every
     * image page we sent - "Page 0/28: no acknowledgement", with the panel
     * itself perfectly healthy.
     */
    this._videoMode = null;
  }

  get width() {
    return WIDTH;
  }

  get height() {
    return HEIGHT;
  }

  get direction() {
    return this.flipped ? DIRECTION_FLIPPED : DIRECTION_NORMAL;
  }

  open() {
    this.device.open();
    return this;
  }

  /** Push display config. Call again when brightness or orientation changes. */
  async configure({
    brightness = this.brightness,
    screenOn = this.screenOn,
    flipped = this.flipped,
  } = {}) {
    this.brightness = P.clampBrightness(brightness);
    this.screenOn = screenOn;
    this.flipped = flipped;
    const ack = await this.device.setConfig({
      screenOn,
      brightness: this.brightness,
      bgMode: 0,
      direction: this.direction,
    });
    this.log(
      `config: screen=${screenOn ? 'on' : 'off'} brightness=${this.brightness} ` +
        `direction=${this.direction} ack=${ack ? 'yes' : 'NO REPLY'}`
    );
    this._configured = true;
    // A direction change alters the region, so the layout must be re-selected.
    this._layoutSelected = false;
  }

  /**
   * Display one frame.
   * @param {Buffer} rgba  WIDTH*HEIGHT*4 bytes in visible orientation
   */
  async show(rgba, onProgress) {
    const expected = WIDTH * HEIGHT * 4;
    if (rgba.length !== expected) {
      throw new Error(
        `Frame is ${rgba.length} bytes; expected ${expected} for ${WIDTH}x${HEIGHT} RGBA.`
      );
    }
    return this.showEncoded(encodeFrame(rgba, this.quality), onProgress);
  }

  /**
   * Display a frame that is already a JPEG at the panel's resolution.
   *
   * The streaming path uses this: Electron's native encoder is far quicker than
   * encoding in JavaScript, and skipping the intermediate pixel buffer took the
   * per-frame cost from roughly 300ms to under 50ms.
   */
  async showEncoded(image, onProgress) {
    if (!this._configured) await this.configure();

    // Leaving video mode is not implicit. playVideo declares a MEDIA widget in
    // mode 1, and the panel keeps composing that clip until the widget is
    // redeclared - so pushing stills at a panel still in video mode does
    // nothing at all.
    //
    // `!== false` rather than truthiness, because null means UNKNOWN and
    // unknown must be established, not assumed. That is the whole bug: after a
    // restart we cannot see what the panel is doing, and guessing "image" left
    // it composing a clip while it silently dropped everything we sent.
    if (this._videoMode !== false) await this.resetMedia();

    await this.device.sendImage(image, P.BG_SLOT, onProgress);

    // An image on its own does not appear: selecting the layout is what commits
    // it. Re-sending the config was tested on hardware and does NOT commit -
    // the panel stayed on the previously committed frame - so the layout is the
    // only option and it goes out every frame.
    //
    // Selecting it makes the panel re-composite. That is not what caused the
    // flickering: starting the next image transfer while the panel was still
    // compositing was. Frames are paced upstream instead of committing less
    // often, since committing less often just freezes the picture.
    this._layoutSelected = true;
    await this.device.setLayout(P.LAYOUT_FULLSCREEN, this.layoutSettleMs);
    return image.length;
  }

  /** Force the layout to be re-selected on the next frame. */
  invalidateLayout() {
    this._layoutSelected = false;
  }

  /**
   * Put the panel back into image mode.
   *
   * mode 0 is "image" in the same LcdInfo widget packet that mode 1 declares
   * video, so redeclaring the widget is how you stop a clip. There is no
   * separate stop command - the widget IS the state.
   */
  async resetMedia() {
    this._videoMode = false;
    this._layoutSelected = false;
    await this.device.setMediaWidget(
      { layoutIndex: P.LAYOUT_FULLSCREEN, index: 0, count: 1, mode: 0 },
      200
    );
  }

  /**
   * Hand a whole H.264 clip to the panel's own decoder.
   *
   * Verified on hardware: plays smoothly at full rate with no USB traffic and
   * no flicker, which frame-streaming cannot match.
   *
   * Order matters. The widget must be declared BEFORE the upload so the panel
   * knows to expect video, and LcdInfo must be re-sent AFTER it to start
   * playback - uploading alone leaves the first frame frozen on screen.
   * NexLinq does the same, waiting 100ms before that second LcdInfo.
   */
  async playVideo(mp4, onProgress) {
    if (!this._configured) await this.configure();

    // Clear any clip already playing before declaring the next one. Uploading
    // over a running video was the other half of "it will not switch after",
    // and unknown counts as "might be playing" - see the note in showEncoded.
    if (this._videoMode !== false) await this.resetMedia();

    const widget = {
      layoutIndex: P.LAYOUT_FULLSCREEN,
      index: 0,
      count: 1,
      mode: 1, // video
    };

    await this.device.setMediaWidget(widget, 200);
    await this.device.sendVideo(mp4, onProgress);

    await new Promise((r) => setTimeout(r, 100));
    await this.device.setMediaWidget(widget, 200);

    // The panel now owns the screen; the next still frame must re-establish
    // background-image mode, which showEncoded does via resetMedia().
    this._videoMode = true;
    this._layoutSelected = false;
    return mp4.length;
  }

  close() {
    this.device.close();
  }
}

module.exports = {
  LcdDisplay,
  encodeFrame,
  WIDTH,
  HEIGHT,
  DIRECTION_NORMAL,
  DIRECTION_FLIPPED,
};
