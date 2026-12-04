'use strict';
/**
 * Electron main process.
 *
 * Two windows:
 *   - an OFFSCREEN window rendering whatever the panel shows. Every painted
 *     frame is encoded and streamed to the LCD.
 *   - a visible CONTROL window: the app's own interface.
 *
 * Content is either an HTML theme or a media file (image, GIF or video).
 * Animation needs no special handling - Chromium repaints as a GIF or video
 * advances, and each paint is a frame.
 *
 * Frame pacing is driven by the panel. A transfer takes tens of milliseconds,
 * and the newest paint is HELD until the panel is ready for it - never queued
 * behind older ones, and never thrown away for arriving early. The panel
 * always shows the newest frame instead of trailing a backlog.
 */

const path = require('path');
const fs = require('fs');
const {
  app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, shell, powerMonitor,
} = require('electron');
const { LcdDisplay, WIDTH, HEIGHT } = require('./display');
const { Sensors } = require('./sensors');
const { LhmLauncher } = require('./lhm-launcher');
const { Settings } = require('./settings');
const { transcodeForPanel, isPlayable, clearCache } = require('./video');
const { Weather, geocode, placeLabel } = require('./weather');
const { MysticLight } = require('./rgb');
const wallpaperEngine = require('./wallpaper-engine');

const THEMES_DIR = path.join(__dirname, '..', 'themes');
const ICON_PATH = path.join(__dirname, '..', 'assets', 'icon.png');

const SENSOR_INTERVAL_MS = 1000;
const STATUS_INTERVAL_MS = 1000;
/** Preview frames are for a human watching a window; a few a second is plenty. */
const PREVIEW_INTERVAL_MS = 500;
/** The preview pane is a few hundred pixels wide; sending full size is waste. */
const PREVIEW_WIDTH = 460;

/**
 * The offscreen surface matches the visible panel exactly (1480x720), so frames
 * need no rotation and the window stays small enough that Windows will not
 * clamp it to the desktop work area.
 */

/**
 * Paint rate for the offscreen window.
 *
 * Two failure modes pull in opposite directions here, and the setting has been
 * wrong in both directions already.
 *
 * TOO HIGH wastes memory. Every paint hands us a full 1480x720x4 bitmap -
 * 4.3MB - so painting at 30fps while sending 2-8 allocated well over 100MB/s
 * of frames that were thrown away. That churn was the memory leak.
 *
 * TOO LOW starves the sender. setFrameRate is a CEILING, not a metronome:
 * Chromium paints when content changes and throttles to this, delivering
 * somewhat fewer. At maxFps+1 = 9, a request for 8fps measured 6-7fps with
 * `dropped=0` - proof the sender was idle waiting for paints rather than
 * pacing them.
 *
 * Twice the send rate is the compromise. It leaves enough margin that a fresh
 * paint is always available when the panel is ready, and it is only safe
 * because paints are now HELD rather than discarded - a surplus paint replaces
 * the pending one instead of being encoded and sent, so the extra cost is
 * allocation alone, not transfers.
 */
function paintRateFor(maxFps) {
  const requested = Math.max(1, Math.round(maxFps));
  return Math.min(30, requested * 2);
}

let display = null;
let offscreen = null;
let control = null;
let tray = null;
let sensors = null;
let weather = null;
let lhmLauncher = null;
/** Motherboard RGB. Stateless enough to build once at load. */
const mysticLight = new MysticLight();
let settings = null;
let sensorTimer = null;
let statusTimer = null;
let watchdogTimer = null;
let quitting = false;

/**
 * Offscreen rendering composites in software. With GPU acceleration on, video
 * frames are decoded into a texture the offscreen path never sees, so <video>
 * arrives black or stuck on the first frame. Disabling it costs some CPU and
 * makes video and GIF playback actually work.
 */
app.disableHardwareAcceleration();

/**
 * While the panel is playing a clip from its own decoder, frame streaming must
 * stop: anything we push would overwrite the video.
 */
let nativeVideoActive = false;
let videoJob = 0;

/**
 * Tail of the upload queue. Only one clip may be on the bulk endpoint at a
 * time - see the note where this is awaited.
 */
let videoUpload = Promise.resolve();

/**
 * Cancels the transcode of a superseded job.
 *
 * Abandoning the promise was not enough: ffmpeg carried on encoding a clip
 * nobody wanted. Clicking through five wallpapers left five encoders
 * competing, one of them still running minutes after being discarded.
 */
let transcodeAbort = null;

/**
 * Why native playback failed, kept until the content changes. Per-frame errors
 * clear on the next good frame, so a fallback to streaming would otherwise be
 * completely silent - which is exactly how a broken ffmpeg path went unnoticed.
 */
let videoError = null;

/** Kept so a freshly loaded theme gets data immediately, not a second later. */
let lastReading = null;

let sending = false;
let framesThisWindow = 0;
let droppedThisWindow = 0;
let lastFrameMs = 0;
let lastFrameBytes = 0;
let lastPreviewAt = 0;
let deviceError = null;
let currentFps = 0;

/** Identical consecutive errors collapse - a failing frame fails at frame rate. */
let lastError = null;
let repeatedErrors = 0;

function logFrameError(message) {
  deviceError = message;
  // noteError does its own collapsing, so repeats cost a counter increment.
  noteError(`Frame send failed: ${message}`, 'panel');
  if (message === lastError) {
    repeatedErrors++;
    if (repeatedErrors % 50 !== 0) return;
    console.error(`Frame send failed (x${repeatedErrors}): ${message}`);
    return;
  }
  lastError = message;
  repeatedErrors = 1;
  console.error(`Frame send failed: ${message}`);
}

// A closed stdout pipe raises EPIPE; unhandled in the main process that becomes
// a modal error dialog. Losing log output must never take the app down.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

/**
 * Append a line to a log file beside the settings.
 *
 * A packaged app launched from a shortcut has no console, so console.error goes
 * nowhere - which is how a broken ffmpeg path silently fell back to streaming
 * with no way to see why. Failures worth diagnosing go here too.
 */
function logToFile(message) {
  try {
    const file = path.join(app.getPath('userData'), 'aio-lcd.log');
    fs.appendFileSync(file, `${new Date().toISOString()}  ${message}\n`);
  } catch {
    // Logging must never be the thing that breaks the app.
  }
}

/**
 * Recent problems, kept in memory so the app can show them.
 *
 * Everything here also goes to the log file, but a log file is only useful to
 * someone who already suspects a problem and knows where to look. Most of the
 * faults in this project announced themselves as "the screen stopped working"
 * with the explanation sitting in a file nobody had reason to open.
 *
 * Capped, and identical consecutive messages collapse into a count: a failing
 * frame fails at frame rate, and a thousand copies of one line is not a
 * history, it is a denial of service on the panel that shows it.
 */
const MAX_ERRORS = 60;
const recentErrors = [];

function noteError(message, source = 'app') {
  const text = String(message || '').split('\n')[0].slice(0, 300);
  if (!text) return;

  const last = recentErrors[recentErrors.length - 1];
  let isNew = true;
  if (last && last.text === text && last.source === source) {
    last.count++;
    last.at = Date.now();
    isNew = false;
  } else {
    recentErrors.push({ at: Date.now(), source, text, count: 1 });
    if (recentErrors.length > MAX_ERRORS) recentErrors.shift();
  }

  // A repeat is worth counting, not worth re-logging or re-sending every time:
  // a frame that fails, fails at frame rate.
  if (isNew) {
    logToFile(`${source}: ${text}`);
    broadcastErrors();
  } else if (last.count % 25 === 0) {
    broadcastErrors();
  }
}

function broadcastErrors() {
  if (control && !control.isDestroyed()) {
    control.webContents.send('errors', recentErrors);
  }
}

// Nothing should be able to die quietly. A packaged app has no console, so
// without this a crash leaves only a frozen panel and no explanation.
process.on('uncaughtException', (err) => {
  noteError(err && err.stack ? err.stack : String(err), 'crash');
});
process.on('unhandledRejection', (reason) => {
  noteError(reason && reason.stack ? reason.stack : String(reason), 'crash');
});

/* ------------------------------------------------------------- watchdog */

/** When a frame last reached the panel. Drives recovery. */
let lastFrameOkAt = Date.now();

/**
 * When the offscreen window last painted anything.
 *
 * Distinguishes "nothing to send" from "cannot send", which the watchdog
 * needs: a still image never repaints, and that is not a fault.
 */
let lastPaintAt = Date.now();

/** Escalation level of the last recovery attempt, reset by a good frame. */
let recoveryStep = 0;
/** When the watchdog last tried to open a missing panel. */
let lastReopenAt = 0;
/** Last device error written to the log, so retries do not repeat themselves. */
let lastDeviceErrorLogged = null;
/** The retry loop announces itself once, not once per attempt. */
let announcedRetrying = false;

const WATCHDOG_INTERVAL_MS = 10000;
/** Longer than any legitimate gap: sensors tick every second. */
const STALL_AFTER_MS = 25000;
/**
 * How often to retry a panel that is not open at all.
 *
 * Slower than the stall check on purpose: opening a USB device that is not
 * there costs more than checking a timestamp, and the fix is usually a human
 * action (closing NexLinq, replugging) rather than anything we can hurry.
 */
const REOPEN_INTERVAL_MS = 30000;

/**
 * Bring the panel back when frames stop.
 *
 * Escalates, because the cheap fix usually works and the expensive one is
 * disruptive: reload the page, then rebuild the render process, then reopen the
 * USB device. Anything that leaves the panel frozen with the app still running
 * is a bug in its own right - a stuck display should heal itself.
 */
async function recover(reason) {
  recoveryStep = Math.min(recoveryStep + 1, 3);
  noteError(`Recovery step ${recoveryStep}: ${reason}`, 'panel');

  try {
    if (recoveryStep === 1) {
      loadContent(); // reload the page; cheapest and fixes a wedged renderer
      return;
    }

    if (recoveryStep === 2) {
      if (offscreen && !offscreen.isDestroyed()) offscreen.destroy();
      offscreen = null;
      createOffscreen();
      return;
    }

    // Last resort: the device itself. Reopening also clears a stuck transfer.
    await reopenDevice('recovery step 3');
  } catch (err) {
    deviceError = err.message;
    noteError(`Recovery step ${recoveryStep} failed: ${err.message}`, 'panel');
  }
}

/**
 * Turn a libusb error into something worth reading.
 *
 * Only one program can hold the panel, and on this machine the other program
 * is usually NexLinq starting itself at boot. "LIBUSB_ERROR_ACCESS" tells the
 * user nothing; naming the likely culprit tells them exactly what to close.
 */
function explainDeviceError(message) {
  if (/ACCESS|BUSY/i.test(message)) {
    return 'Another program is using the panel — close Phanteks NexLinq.';
  }
  if (/NO_DEVICE|not found|NOT_FOUND/i.test(message)) {
    return 'Panel not found — check the internal USB cable.';
  }
  return message;
}

/**
 * Open (or re-open) the panel.
 *
 * Failures are logged only when the message CHANGES. The watchdog calls this
 * every 30 s for as long as the panel is missing, and a line per attempt would
 * be 2,880 identical entries a day - which is not a log, it is a haystack.
 */
async function reopenDevice(reason, { reload = true } = {}) {
  if (display) {
    try {
      display.close();
    } catch { /* already gone */ }
    display = null;
  }

  try {
    const next = new LcdDisplay({ log: logToFile });
    next.open();
    await next.configure({
      brightness: settings.values.brightness,
      flipped: settings.values.flipped,
    });
    display = next;
    // Opening sends screen-on, so the panel is no longer resting.
    asleep = false;
    manualSleepAt = 0;
    deviceError = null;
    lastDeviceErrorLogged = null;
    announcedRetrying = false;
    lastFrameOkAt = Date.now(); // give it a fresh stall window
    setPainting(true);
    // Skipped at startup, where the offscreen window does not exist yet and
    // creating it loads the content anyway.
    if (reload) loadContent();
    logToFile(`device opened (${reason})`);
    return true;
  } catch (err) {
    // Nothing to send to: stop rendering until the panel comes back.
    setPainting(false);
    deviceError = explainDeviceError(err.message.split('\n')[0]);
    if (deviceError !== lastDeviceErrorLogged) {
      lastDeviceErrorLogged = deviceError;
      noteError(`Panel unavailable: ${deviceError}`, 'panel');
    }
    return false;
  }
}

function watchdog() {
  // Native playback is meant to be silent - the panel is doing the work.
  if (nativeVideoActive || asleep) return;

  /*
   * No device at all.
   *
   * This used to return early, which meant the one state where the panel is
   * CERTAINLY dead was the one state the watchdog refused to act on. A failed
   * open at startup, a cable knocked out, NexLinq grabbing the device, waking
   * from sleep - any of them set display to null, and from then on nothing
   * ever tried again. The app sat there looking healthy, reporting fps 0.0,
   * with a frozen panel, until someone restarted it by hand.
   *
   * Retry slowly, and forever: the cause is usually something the user is
   * about to fix (close the other app, plug the cable back in).
   */
  if (!display) {
    if (Date.now() - lastReopenAt < REOPEN_INTERVAL_MS) return;
    lastReopenAt = Date.now();
    // Said once, so the log shows the retry loop exists without a line per
    // attempt. After this the health line carries the device state.
    if (!announcedRetrying) {
      announcedRetrying = true;
      logToFile(`watchdog: panel unavailable, retrying every ${REOPEN_INTERVAL_MS / 1000}s`);
    }
    reopenDevice('watchdog');
    return;
  }

  /*
   * A stall is frames NOT GOING OUT while there are frames to send. It is not
   * simply the absence of frames.
   *
   * Static content produces no paints at all - a still image with widgets off
   * never changes, so Chromium never repaints and there is nothing to send.
   * That is correct behaviour, and treating it as a stall had the watchdog
   * reloading the page every 26 seconds forever, on a panel that was showing
   * exactly what it was asked to.
   *
   * So: only when paints are arriving and frames are not.
   */
  const idle = Date.now() - lastFrameOkAt;
  const paintsArriving = Date.now() - lastPaintAt < STALL_AFTER_MS;
  if (idle > STALL_AFTER_MS && paintsArriving) {
    lastFrameOkAt = Date.now(); // don't retry every tick
    recover(`no frame for ${Math.round(idle / 1000)}s`);
  }
}

/**
 * Pinned to the panel's exact surface so a theme cannot introduce scrollbars or
 * a stray margin that would show as a border on the panel.
 */
const PANEL_CSS = `
  html, body {
    width: ${WIDTH}px !important;
    height: ${HEIGHT}px !important;
    margin: 0 !important;
    padding: 0 !important;
    overflow: hidden !important;
  }
  html { background: #000 !important; }
`;

/* ------------------------------------------------------------------ frames */

/** Warn once rather than every frame when the surface size needs correcting. */
let warnedAboutSize = false;

/**
 * Force a captured frame to exactly WIDTH x HEIGHT.
 *
 * Oversized surfaces are cropped from the top-left, which is lossless and keeps
 * pixels aligned - the page content is already pinned to the panel's size, so
 * the surplus is window padding at the far edges. An undersized surface (the OS
 * clamped the window) is scaled up instead, which is imperfect but far better
 * than a letterboxed frame with black bars.
 */
function normalise(image) {
  const size = image.getSize();
  if (size.width === WIDTH && size.height === HEIGHT) return image;

  if (!warnedAboutSize) {
    warnedAboutSize = true;
    console.log(
      `Offscreen surface is ${size.width}x${size.height}; normalising to ${WIDTH}x${HEIGHT}.`
    );
  }

  if (size.width >= WIDTH && size.height >= HEIGHT) {
    return image.crop({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
  }
  return image.resize({ width: WIDTH, height: HEIGHT, quality: 'good' });
}

/**
 * When the last frame STARTED, for pacing.
 *
 * Measured from the start, not the end: pacing from the end would add the
 * transfer time on top of the gap, so a 125ms gap plus a 63ms transfer yields
 * 5fps rather than the 8 requested.
 */
let lastSendStartedAt = 0;

/**
 * How long to leave between the START of one frame and the next.
 *
 * The requested rate is a ceiling, not a promise. A frame that takes 160ms to
 * transfer cannot be sent 8 times a second, and asking anyway is precisely
 * what makes the picture flicker: the next transfer begins while the panel is
 * still compositing the last one. So the gap is also floored at the time the
 * last frame actually took, plus a margin for the panel's own redraw.
 *
 * Self-tuning, and it only ever slows things down - a small frame on a quiet
 * theme still runs at the requested rate.
 */
const PANEL_REDRAW_MARGIN = 1.25;

/**
 * A decaying peak of recent frame times, in place of the last one.
 *
 * Pacing off lastFrameMs alone is fine for a still image, whose frames are all
 * much the same size. Video is not: a quiet frame encodes to 45KB in 45ms and
 * a busy one to 145KB in 123ms, so a couple of easy frames would relax the gap
 * right before a heavy frame arrived - and the commit then landed while the
 * panel was still drawing it. That is the flicker, and it showed up only over
 * video because consecutive still frames are near-identical, so the same
 * mis-timed redraw is invisible.
 *
 * Rise instantly, decay slowly: a slow frame widens the gap at once, and it
 * narrows again only after a sustained run of quick ones.
 *
 * 0.98 was chosen by replaying real measured frame times from video with
 * widgets (45-140ms) and counting how often the chosen gap was shorter than
 * the NEXT frame's transfer - i.e. how often a commit would land while the
 * panel was still drawing:
 *
 *   pacing off lastFrameMs   3 of 15
 *   decay 0.94, margin 1.25  2 of 15  @ 6.8fps
 *   decay 0.98, margin 1.25  0 of 15  @ 6.4fps   <- this
 *   decay 1.00, margin 1.25  0 of 15  @ 6.1fps   (never decays, slower for nothing)
 *   decay 0.98, margin 1.40  0 of 15  @ 5.7fps   (over-cautious)
 *
 * So video with widgets settles near 6fps rather than the 8 requested. That is
 * the honest ceiling for frames this size, and the Headroom readout says so.
 */
const FRAME_PEAK_DECAY = 0.98;
let frameTimePeak = 0;

function notePaceFromFrame(ms) {
  frameTimePeak = Math.max(ms, frameTimePeak * FRAME_PEAK_DECAY);
}

/**
 * How long the panel needs AFTER a commit before the next transfer may start.
 *
 * Measured, not guessed. Scaling the transfer time by a margin was the wrong
 * shape entirely: at 8fps the gap works out around 165ms and the picture
 * flickers, at 3fps it is 333ms and does not - yet the transfers themselves
 * take 45-140ms either way. So the binding constraint is not the transfer, it
 * is the panel re-compositing after the layout select, and that cost is
 * roughly constant rather than proportional to frame size.
 *
 * This is also why still images never appeared to flicker at 8fps. The same
 * race was happening; consecutive still frames are near-identical, so a torn
 * update has nothing visible to tear between. Video makes it obvious.
 */
const PANEL_COMPOSITE_MS = 150;

function sendPeriodMs() {
  const requested = 1000 / Math.max(1, settings.values.maxFps);
  // Transfer, then let the panel finish drawing it. Additive, not scaled.
  const achievable = frameTimePeak + PANEL_COMPOSITE_MS;
  return Math.max(requested, achievable);
}

/** What the pacing above actually works out to, for the UI. */
function effectiveFps() {
  const period = sendPeriodMs();
  return period > 0 ? 1000 / period : 0;
}

/**
 * Painting a panel that is not there is pure waste.
 *
 * Every paint hands the main process a 1480x720x4 bitmap - 4.3MB - and when
 * the device is missing onPaint drops it immediately, so there is no transfer
 * to provide backpressure. Frames were being allocated and thrown away at the
 * full paint rate: main-process RSS climbed from 98MB to 323MB in the five
 * minutes the panel was held by NexLinq, with fps=0.0 the whole time.
 */
function setPainting(active) {
  if (!offscreen || offscreen.isDestroyed()) return;
  try {
    if (active) {
      offscreen.webContents.startPainting();
      offscreen.webContents.setFrameRate(paintRateFor(settings.values.maxFps));
    } else {
      offscreen.webContents.stopPainting();
      clearPending(); // nothing to send it to, and holding a bitmap is waste
    }
  } catch {
    // Not worth failing over; the worst case is the churn this avoids.
  }
}

/**
 * The newest painted frame, waiting for its turn. At most one.
 *
 * Paints used to be DROPPED when they arrived before the pacing period had
 * elapsed, which quietly halved the frame rate whenever the two rates did not
 * divide evenly. Painting at maxFps+1 gives a paint every 111ms at 8fps, while
 * the period is 125ms: every single paint landed 14ms early, was thrown away,
 * and the next one arrived at 222ms - one frame per two paints, a hard 4.5fps
 * ceiling no matter what the slider said.
 *
 * Holding the frame instead of discarding it decouples the paint rate from the
 * send rate entirely. Only ever one is kept, so this is still "show the newest
 * frame", not a backlog.
 */
let pendingImage = null;
let pendingTimer = null;

function clearPending() {
  pendingImage = null;
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

function onPaint(_event, _dirty, image) {
  // Recorded before any early return: the watchdog needs to know paints are
  // arriving even when we choose not to send them.
  lastPaintAt = Date.now();

  if (nativeVideoActive || !display) {
    droppedThisWindow++;
    return;
  }
  // Superseding an unsent frame is the intended behaviour, but it is still a
  // dropped frame and the stats should say so.
  if (pendingImage) droppedThisWindow++;
  pendingImage = image;
  scheduleSend();
}

/**
 * Windows timers tick every ~15.6ms, so a setTimeout always fires LATE - and
 * the lateness lands on every single frame, not on average. Waiting the exact
 * remainder turned a 125ms period into ~140ms and held a request for 8fps at a
 * steady 7.0.
 *
 * So a frame within one tick of its slot goes now rather than waiting for a
 * timer that cannot be that precise. The overshoot is bounded by one tick, and
 * the flicker floor in sendPeriodMs is unaffected - that is a much larger
 * number, and it is the one that actually protects the panel.
 */
const TIMER_SLACK_MS = 16;

/** Send the pending frame when the pacing period allows, not before. */
function scheduleSend() {
  if (sending || !pendingImage || pendingTimer) return;

  const wait = sendPeriodMs() - (Date.now() - lastSendStartedAt);
  if (wait <= TIMER_SLACK_MS) {
    void sendPending();
    return;
  }
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    void sendPending();
  }, wait - TIMER_SLACK_MS);
}

async function sendPending() {
  if (sending || !display || !pendingImage) return;

  const image = pendingImage;
  pendingImage = null;

  sending = true;
  const started = Date.now();
  lastSendStartedAt = started;
  try {
    // The frame must be exactly the panel's resolution or it arrives
    // letterboxed. Window sizing is not reliable enough to trust: even with
    // useContentSize the surface comes back a couple of pixels over, and a
    // window taller than the desktop gets clamped outright. So normalise here.
    const source = normalise(image);
    const jpeg = source.toJPEG(settings.values.quality);
    await display.showEncoded(jpeg);

    framesThisWindow++;
    lastFrameMs = Date.now() - started;
    notePaceFromFrame(lastFrameMs);
    lastFrameBytes = jpeg.length;
    deviceError = null;
    lastError = null;
    lastFrameOkAt = Date.now();
    recoveryStep = 0;

    sendPreview(source);
    dumpFrame(jpeg);
  } catch (err) {
    logFrameError(err.message);
  } finally {
    sending = false;
    // A newer paint may have arrived mid-transfer; it is waiting its turn.
    scheduleSend();
  }
}

/**
 * With AIO_LCD_DUMP=1, save the first few frames to userData/frames.
 *
 * The only way to be certain what reached the panel is to look at the bytes we
 * sent. Logs say a frame went out; they cannot say what was drawn on it.
 */
let framesDumped = 0;

function dumpFrame(jpeg) {
  if (!process.env.AIO_LCD_DUMP || framesDumped >= 3) return;
  try {
    const dir = path.join(app.getPath('userData'), 'frames');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `frame-${framesDumped}.jpg`), jpeg);
    framesDumped++;
  } catch {
    // Diagnostics must never break rendering.
  }
}

/**
 * Throttled, downscaled copy of the live frame for the control window.
 *
 * Sent at a fraction of panel resolution: the preview pane is only a few
 * hundred pixels wide, so a full-size frame meant a ~185KB base64 string
 * several times a second for no visible benefit. That was a large share of the
 * memory churn while the window was open. Skipped entirely when it is hidden,
 * which is the normal case once the app is in the tray.
 */
function sendPreview(source) {
  if (process.env.AIO_LCD_NO_PREVIEW) return; // for isolating leak sources
  const now = Date.now();
  if (now - lastPreviewAt < PREVIEW_INTERVAL_MS) return;
  if (!control || control.isDestroyed() || !control.isVisible()) return;
  lastPreviewAt = now;

  try {
    const small = source.resize({ width: PREVIEW_WIDTH, quality: 'good' }).toJPEG(55);
    control.webContents.send('preview', `data:image/jpeg;base64,${small.toString('base64')}`);
  } catch {
    // A preview is a convenience; it must never disturb the panel.
  }
}

/* ------------------------------------------------------------------ content */

/** Absolute path of the page the offscreen window should show. */
function contentPage() {
  const { mode, theme, web } = settings.values;

  /*
   * A web wallpaper is somebody else's index.html on disk, loaded into the
   * same offscreen renderer a theme uses - because that is all a theme is.
   * The path is only ever one this app found by scanning Steam's workshop
   * folder or one the user picked, never a URL, so nothing remote is loaded.
   */
  if (mode === 'web' && web && web.path && fs.existsSync(web.path)) {
    return web.path;
  }

  const name = mode === 'media' ? 'media' : theme || 'default';
  const candidate = path.join(THEMES_DIR, name, 'index.html');
  if (fs.existsSync(candidate)) return candidate;
  return path.join(THEMES_DIR, 'default', 'index.html');
}

/** Progress of a transcode/upload, surfaced in the control window. */
let videoStatus = null;

function setVideoStatus(text) {
  videoStatus = text;
  broadcastStatus();
}

/**
 * Apply the current content selection.
 *
 * Video and GIFs take the panel's NATIVE path: transcode to H.264 once, upload,
 * and let the panel play it locally at full rate. That is dramatically better
 * than streaming frames - no per-frame USB cost, no commit, no flicker - so it
 * is worth the one-off conversion.
 *
 * Everything else (themes, still images) streams frames as before.
 */
async function applyContent() {
  const { mode, media } = settings.values;
  const job = ++videoJob; // supersedes any transcode still running

  // Actually stop the previous encoder, rather than just ignoring its result.
  if (transcodeAbort) transcodeAbort.abort();
  const abort = new AbortController();
  transcodeAbort = abort;

  videoError = null;
  // Readouts must be drawn onto frames we render, so they are incompatible
  // with handing playback to the panel's decoder. Overlay therefore forces the
  // streaming path for animated media; stills never used the native path.
  const wantsNative =
    mode === 'media' &&
    media.path &&
    isPlayable(media.path) &&
    !(settings.values.overlay && settings.values.overlay.enabled);
  logToFile(
    `applyContent: mode=${mode} path=${media.path || '(none)'} ` +
      `playable=${media.path ? isPlayable(media.path) : false} ` +
      `overlay=${!!(settings.values.overlay && settings.values.overlay.enabled)} native=${!!wantsNative}`
  );

  if (!wantsNative) {
    nativeVideoActive = false;
    setVideoStatus(null);
    if (!offscreen || offscreen.isDestroyed()) return;
    // The layout commits an image, so a content change needs a fresh commit or
    // the new page would transfer and never be shown.
    if (display) display.invalidateLayout();
    offscreen.loadFile(contentPage());
    return;
  }

  // Stop streaming immediately: any frame we send would overwrite the clip.
  nativeVideoActive = true;

  try {
    setVideoStatus('Converting video…');
    const mp4Path = await transcodeForPanel(
      media.path,
      {
        width: WIDTH,
        height: HEIGHT,
        fit: media.fit,
        cacheBase: app.getPath('userData'),
        signal: abort.signal,
      },
      (progress) => {
        if (job !== videoJob) return;
        setVideoStatus(`Converting video… ${Math.round(progress * 100)}%`);
      }
    );
    if (job !== videoJob) return; // superseded while converting

    const mp4 = fs.readFileSync(mp4Path);
    setVideoStatus('Uploading to panel…');

    if (!display) throw new Error('Panel is not connected.');

    /*
     * Serialise the upload itself.
     *
     * The job checks above only run at await boundaries, so they cannot stop a
     * second upload STARTING while the first is still streaming pages over the
     * bulk endpoint. Two transfers interleaved on one endpoint corrupt the ack
     * sequence: seen in the wild as "Video page 0: device acknowledged page 16
     * instead", followed by LIBUSB_TRANSFER_TIMED_OUT, from nothing worse than
     * picking a clip twice within three seconds.
     *
     * Waiting rather than aborting, because a partially-sent clip is what
     * leaves the panel mid-transfer - the state that previously looked like
     * dead hardware. The superseded job then bails at the check below without
     * committing anything.
     */
    const previousUpload = videoUpload;
    let finishUpload;
    videoUpload = new Promise((resolve) => { finishUpload = resolve; });
    try {
      await previousUpload;
      if (job !== videoJob) return; // superseded while we waited our turn
      await display.playVideo(mp4, (sent, total) => {
        if (job !== videoJob) return;
        setVideoStatus(`Uploading to panel… ${Math.round((sent / total) * 100)}%`);
      });
    } finally {
      finishUpload();
    }
    if (job !== videoJob) return;

    setVideoStatus('Playing on panel');
    console.log(`Native playback started (${(mp4.length / 1048576).toFixed(1)} MB).`);
  } catch (err) {
    console.error('Native video failed:', err.message);
    if (err && err.aborted) return; // superseded on purpose; not a fault
    noteError('Native video failed: ' + err.message, 'video');
    videoError = err.message;
    setVideoStatus(null);
    // Fall back to streaming the file as frames rather than leaving it blank.
    nativeVideoActive = false;
    if (offscreen && !offscreen.isDestroyed()) {
      if (display) display.invalidateLayout();
      offscreen.loadFile(contentPage());
    }
  }
}

/** Kept for callers that just want the current content re-applied. */
function loadContent() {
  applyContent().catch((err) => {
    console.error('applyContent failed:', err.message);
    noteError('Could not apply content: ' + err.message, 'content');
    videoError = err.message;
  });
}

function listThemes() {
  try {
    return fs
      .readdirSync(THEMES_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'media')
      .filter((e) => fs.existsSync(path.join(THEMES_DIR, e.name, 'index.html')))
      .map((e) => e.name);
  } catch {
    return ['default'];
  }
}

/** Push current settings to the theme so it can restyle without a reload. */
function pushSettings() {
  if (offscreen && !offscreen.isDestroyed()) {
    offscreen.webContents.send('settings', settings.values);
  }
}

/* ------------------------------------------------------------------ windows */

function createOffscreen() {
  offscreen = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    // Size the CONTENT, not the window - otherwise the bitmap comes back
    // a couple of pixels larger than the panel.
    useContentSize: true,
    show: false,
    frame: false,
    webPreferences: {
      offscreen: true,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  offscreen.webContents.setFrameRate(paintRateFor(settings.values.maxFps));
  offscreen.webContents.on('paint', onPaint);

  // The offscreen page has no visible devtools, so surface its console here -
  // a theme that throws would otherwise fail silently and just stop updating.
  offscreen.webContents.on('console-message', (_e, level, message, line, source) => {
    const where = source ? `${source.split(/[\\/]/).pop()}:${line}` : 'theme';
    console.log(`[theme ${where}] ${message}`);
  });
  offscreen.webContents.on('render-process-gone', (_e, details) => {
    console.error('Theme renderer gone:', details.reason);
    if (quitting) return;
    noteError('Render process gone: ' + details.reason, 'renderer');
    recover('render process gone');
  });
  offscreen.webContents.on('unresponsive', () => {
    noteError('Render process unresponsive', 'renderer');
    recover('render process unresponsive');
  });
  offscreen.webContents.on('did-fail-load', (_e, code, description, url) =>
    console.error(`Theme failed to load (${code} ${description}): ${url}`)
  );
  // Re-applied on every navigation so switching themes keeps the rotation.
  offscreen.webContents.on('dom-ready', () => {
    offscreen.webContents.insertCSS(PANEL_CSS);
    pushSettings();
    // Without this the first committed frame is whatever the theme looks like
    // with no data - placeholders - and it would sit there until the next tick.
    if (lastReading) offscreen.webContents.send('sensors', lastReading);
  });

  // A window created while the panel is missing must not start painting into
  // the void - the startup open may already have failed before we got here.
  setPainting(!!display);

  loadContent();
}

function createControlWindow() {
  control = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 900,
    minHeight: 620,
    show: !settings.values.startMinimised,
    backgroundColor: '#0b0e14',
    autoHideMenuBar: true,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'control', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  control.loadFile(path.join(__dirname, 'control', 'index.html'));

  // Closing the window leaves the panel running; quitting is explicit.
  control.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    control.hide();
  });
}

function createTray() {
  if (!fs.existsSync(ICON_PATH)) return;
  const icon = nativeImage.createFromPath(ICON_PATH).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('AIO LCD');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open AIO LCD', click: showControl },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ])
  );
  tray.on('double-click', showControl);
}

function showControl() {
  if (!control || control.isDestroyed()) {
    createControlWindow();
    return;
  }
  control.show();
  control.focus();
}

/* ------------------------------------------------------------------ status */

let statusTicks = 0;

/** "42s of 300s" or "off", for the health line. */
function restThreshold() {
  const after = sleepAfterSec();
  if (after === null) return 'off';
  const idle = idleSeconds();
  return `${idle === null ? '?' : idle}s of ${after}s`;
}

function broadcastStatus() {
  currentFps = framesThisWindow / (STATUS_INTERVAL_MS / 1000);

  // Periodic health line: distinguishes a leak (memory climbing) from a hang
  // (frames stopped) after the app has been left running for hours.
  if (statusTicks % 300 === 0) {
    const mb = (n) => Math.round(n / 1048576);
    const mem = process.memoryUsage();
    logToFile(
      `health: rss=${mb(mem.rss)}MB heap=${mb(mem.heapUsed)}/${mb(mem.heapTotal)}MB ` +
        `ext=${mb(mem.external)}MB fps=${currentFps.toFixed(1)} ` +
        `sinceFrame=${Math.round((Date.now() - lastFrameOkAt) / 1000)}s ` +
        // Without this, "watchdog retrying every 30s and failing" and
        // "watchdog not running at all" look identical in the log: both are
        // silent, because repeated identical errors are collapsed.
        `device=${display ? 'open' : 'unavailable'} ` +
        // Rest mode used to leave no trace until it acted, so a panel that
        // stayed lit all evening produced a log identical to one that had
        // slept and woken. Threshold and current idle together say whether it
        // is working, waiting, or switched off.
        `rest=${asleep ? 'asleep' : 'awake'}/${restThreshold()}`
    );
  }

  // Occasional console line so throughput is visible when run from a terminal.
  if (++statusTicks % 10 === 0) {
    console.log(
      `fps=${currentFps.toFixed(1)} dropped=${droppedThisWindow} ` +
        `frame=${lastFrameMs}ms ${(lastFrameBytes / 1024).toFixed(0)}KB`
    );
  }

  framesThisWindow = 0;
  droppedThisWindow = 0;

  if (!control || control.isDestroyed()) return;
  control.webContents.send('status', {
    connected: !!display,
    device: 'LCD6-HD',
    fps: currentFps.toFixed(1),
    frameKB: (lastFrameBytes / 1024).toFixed(0),
    frameMs: lastFrameMs,
    width: WIDTH,
    height: HEIGHT,
    error: deviceError,
    videoStatus,
    videoError,
    lhmAvailable: lastReading ? lastReading.lhmAvailable === true : false,
    // What the pacing works out to, vs what was asked for. They differ when a
    // frame takes longer than the requested period - which is the flicker case.
    effectiveFps: effectiveFps().toFixed(1),
    hasGpu: lastReading ? !!lastReading.gpu : null,
    requestedFps: settings.values.maxFps,
    asleep,
    lhmState: lhmLauncher ? lhmLauncher.state : 'idle',
    lhmFound: lhmLauncher ? !!lhmLauncher.find(settings.values.lhm.path) : false,
    nativeVideo: nativeVideoActive,
  });
}

/* --------------------------------------------------------------- rest mode */

/**
 * Switch the panel off when nobody is there.
 *
 * The config packet carries a screen-off bit, so this really does darken the
 * backlight rather than painting black - and it stops us streaming frames at a
 * screen nobody is looking at, which is most of the day for a panel inside a
 * case.
 *
 * Idle is measured with powerMonitor.getSystemIdleTime(), the same signal
 * Windows uses for its own display timeout, so "follow the system" lines the
 * two up instead of running a second competing schedule.
 */
let asleep = false;
let sleepTimer = null;
/**
 * While a manual test is running, the idle poll must keep its hands off.
 *
 * Testing rest mode means clicking a button, and clicking a button sets the
 * system idle time to zero - so without this the very next poll would decide
 * the user was back and wake the panel mid-test.
 */
let restTestUntil = 0;
const REST_TEST_MS = 8000;

/**
 * When a manual sleep happened, or 0 if the panel slept on the idle timer.
 *
 * Turning the monitors off is a click, and a click means the system idle time
 * is zero - so the next poll would decide you were back and wake the panel
 * seconds later. A manual sleep therefore records its own timestamp, and the
 * poll only wakes on input that arrives AFTER it.
 */
let manualSleepAt = 0;
/** Covers the click itself, and the delay the shortcut script waits out. */
const MANUAL_SLEEP_GRACE_MS = 3000;
let systemIdleSecCache = { value: null, at: 0 };

/*
 * The panel wakes on the next poll after you touch the mouse, so this is also
 * how far behind your monitors it can be when you sit back down. Fifteen
 * seconds of staring at a dark panel read as broken. Reading the idle time is
 * a trivial syscall and the display timeout behind it is cached, so polling
 * three times as often costs nothing worth measuring.
 */
const SLEEP_POLL_MS = 5000;
const SYSTEM_TIMEOUT_TTL_MS = 10 * 60 * 1000;

/**
 * Windows' own display-off timeout, in seconds. Null when it never turns the
 * display off, or when powercfg cannot be read.
 *
 * Cached: this shells out, and the setting changes about as often as someone
 * opens the power control panel.
 */
function systemDisplayTimeoutSec() {
  if (systemIdleSecCache.value !== null && Date.now() - systemIdleSecCache.at < SYSTEM_TIMEOUT_TTL_MS) {
    return systemIdleSecCache.value;
  }
  let seconds = null;
  try {
    const out = require('child_process').execFileSync(
      'powercfg',
      ['/query', 'SCHEME_CURRENT', 'SUB_VIDEO', 'VIDEOIDLE'],
      { encoding: 'utf8', timeout: 4000, windowsHide: true }
    );
    const m = out.match(/Current AC Power Setting Index:\s*(0x[0-9a-f]+)/i);
    if (m) {
      const value = parseInt(m[1], 16);
      // 0 means "never", which is not a timeout we can follow.
      seconds = value > 0 ? value : null;
    }
  } catch {
    seconds = null; // not readable; fall back to the manual setting
  }
  systemIdleSecCache = { value: seconds, at: Date.now() };
  return seconds;
}

/**
 * Seconds since the last keyboard or mouse input, or null if unavailable.
 *
 * The same signal Windows uses to decide when to blank the monitors, which is
 * what makes "follow the system" line the panel up with them rather than
 * running a second, competing schedule.
 */
function idleSeconds() {
  try {
    return powerMonitor.getSystemIdleTime();
  } catch {
    return null; // unavailable on this platform
  }
}

/** Seconds of idleness before the panel sleeps, or null to never sleep. */
function sleepAfterSec() {
  const cfg = settings.values.sleep || {};
  if (!cfg.enabled) return null;
  if (cfg.followSystem) {
    const system = systemDisplayTimeoutSec();
    // If Windows never blanks the display, neither do we.
    return system;
  }
  return Math.max(1, Number(cfg.afterMinutes) || 10) * 60;
}

async function sleepPanel(reason, { manual = false } = {}) {
  if (asleep || !display) return;
  asleep = true;
  manualSleepAt = manual ? Date.now() : 0;
  setPainting(false);
  // Logged before the write rather than after it. A suspend handler gets very
  // little time, and the USB round-trip is the part most likely not to finish
  // - so logging on success meant that the one case worth diagnosing left
  // nothing behind at all, and "rest mode never fired" was indistinguishable
  // from "rest mode fired and the panel ignored it".
  logToFile(`rest: panel off (${reason})`);
  try {
    // The same packet NexLinq sends for its OFF switch: screen-off bit set,
    // brightness left alone.
    await display.configure({ screenOn: false });
  } catch (err) {
    noteError('Could not switch the panel off: ' + err.message, 'panel');
  }
  broadcastStatus();
}

async function wakePanel(reason, { reopen = false } = {}) {
  // `reopen` waking an already-awake app is deliberate: coming back from
  // system sleep we may never have got as far as marking ourselves asleep,
  // and that is exactly the case where the device handle is stale.
  if (!asleep && !reopen) return;
  asleep = false;
  manualSleepAt = 0;
  logToFile(`rest: panel on (${reason})`);
  try {
    if (reopen) {
      // The panel re-enumerates on the USB bus across a system suspend, so the
      // handle we were holding addresses a device that no longer exists.
      // Writing to it fails in ways that read as a dead panel. Opening it
      // again is the only reliable move, and reopenDevice already restores
      // brightness, painting and content.
      await reopenDevice(reason);
    } else if (display) {
      await display.configure({ screenOn: true, brightness: settings.values.brightness });
      // The panel was powered down, so whatever it was composing is gone and
      // the content has to be re-established rather than resumed.
      display.invalidateLayout();
      setPainting(true);
      loadContent();
    }
  } catch (err) {
    noteError('Could not wake the panel: ' + err.message, 'panel');
  }
  broadcastStatus();
}

function checkIdle() {
  if (!display) return;
  if (Date.now() < restTestUntil) return;
  const after = sleepAfterSec();

  if (after === null) {
    // Rest mode off, or the system never blanks: make sure we are not stuck
    // asleep from a previous setting.
    if (asleep) void wakePanel('rest mode disabled');
    return;
  }

  const idle = idleSeconds();
  if (idle === null) return; // leave the panel alone rather than guess

  if (asleep && manualSleepAt) {
    // Asleep because you asked, not because the timer ran out. Ignore the
    // threshold entirely and wait for input that postdates the request.
    const lastInputAt = Date.now() - idle * 1000;
    if (lastInputAt > manualSleepAt + MANUAL_SLEEP_GRACE_MS) void wakePanel('activity');
    return;
  }

  if (!asleep && idle >= after) void sleepPanel(`idle ${idle}s`);
  else if (asleep && idle < after) void wakePanel('activity');
}

function startRestMode() {
  sleepTimer = setInterval(checkIdle, SLEEP_POLL_MS);

  // Stated once at startup so the log answers "was rest mode even on, and what
  // did it decide the threshold was" without anyone having to reason about
  // settings and powercfg after the fact.
  const cfg = settings.values.sleep || {};
  const after = sleepAfterSec();
  logToFile(
    `rest: ${cfg.enabled ? 'enabled' : 'disabled'}, ` +
      `${cfg.followSystem ? 'following system' : `after ${cfg.afterMinutes}min`}, ` +
      `threshold=${after === null ? 'never' : after + 's'}`
  );

  // Sleeping and locking are unambiguous - do not wait for the idle poll.
  powerMonitor.on('suspend', () => void sleepPanel('system suspend'));
  powerMonitor.on('lock-screen', () => void sleepPanel('screen locked'));
  powerMonitor.on('resume', () => void wakePanel('system resume', { reopen: true }));
  powerMonitor.on('unlock-screen', () => void wakePanel('screen unlocked'));
}

/* ------------------------------------------------------------------ sensors */

/**
 * Start LibreHardwareMonitor if CPU temperature is wanted and nothing is
 * answering on loopback.
 *
 * Only fires when the user has asked for it, and the launcher itself caps
 * automatic attempts at one per run - see the note there about why an
 * unattended retry loop against a UAC prompt is not acceptable behaviour.
 */
function maybeAutoStartLhm(reading) {
  if (!lhmLauncher) return;
  if (!settings.values.lhm.autoStart) return;
  if (settings.values.sensors.cpu === false) return;
  if (reading && reading.lhmAvailable) return;
  lhmLauncher.start(settings.values.lhm.path, 'auto').then(rememberLhmPath);
}

/** Keep a path that resolved, so discovery does not run every time. */
function rememberLhmPath(result) {
  if (result && result.ok && result.path && result.path !== settings.values.lhm.path) {
    settings.update({ lhm: { ...settings.values.lhm, path: result.path } });
  }
  return result;
}

async function startSensorLoop() {
  sensors = new Sensors();
  weather = new Weather();
  const tick = async () => {
    try {
      const [raw, current] = await Promise.all([
        sensors.read(),
        weather.read(settings.values.weather),
      ]);
      raw.weather = current;
      const reading = JSON.parse(JSON.stringify(raw));
      lastReading = reading;

      if (reading.lhmAvailable) lhmLauncher.noteAvailable();
      else maybeAutoStartLhm(reading);
      if (offscreen && !offscreen.isDestroyed()) {
        offscreen.webContents.send('sensors', reading);
      }
    } catch (err) {
      console.error('Sensor read failed:', err.message);
    }
  };
  await tick();
  sensorTimer = setInterval(tick, SENSOR_INTERVAL_MS);
}

/* ----------------------------------------------------------------- autostart */

/**
 * A copy of the app that a rebuild will delete.
 *
 * dist\win-unpacked is where `npm run dist` puts its output, and it clears the
 * folder first; running out of node_modules is the `npm start` case. Neither
 * survives, so neither belongs in Windows' Run key.
 */
function isTransientCopy(exe) {
  const lower = exe.toLowerCase();
  return (
    lower.includes('\\dist\\win-unpacked\\') ||
    lower.includes('\\node_modules\\electron\\')
  );
}

/**
 * Where autostart should point.
 *
 * setLoginItemSettings registers whichever copy is running, and during
 * development that is almost always the build folder - so one tick of the
 * checkbox pinned the Run key to dist\win-unpacked, the next `npm run dist`
 * deleted it, and the app quietly stopped coming back. Nothing was running, so
 * nothing turned the panel off, and rest mode took the blame for it.
 */
function autoStartExe() {
  if (!isTransientCopy(process.execPath)) return process.execPath;
  const installed = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'AIO LCD',
    'AIO LCD.exe'
  );
  return fs.existsSync(installed) ? installed : process.execPath;
}

/**
 * Register or clear the login item, and say in the log where it points.
 *
 * Re-asserted on every start rather than only when the checkbox changes, so a
 * Run key left pointing at a deleted build folder heals itself as soon as a
 * copy that will still exist tomorrow gets run.
 */
function applyAutoStart(reason) {
  try {
    if (!settings.values.autoStart) {
      app.setLoginItemSettings({ openAtLogin: false });
      return;
    }
    const exe = autoStartExe();
    app.setLoginItemSettings({ openAtLogin: true, path: exe, args: [] });
    logToFile(`autostart: ${exe} (${reason})`);
    if (isTransientCopy(exe)) {
      noteError(
        'Start with Windows points at a build folder that the next rebuild will delete. ' +
          'Install the app, then turn the setting on again from the installed copy.',
        'app'
      );
    }
  } catch (err) {
    noteError('Could not set start with Windows: ' + err.message, 'app');
  }
}

/* ------------------------------------------------------------------ settings */

/** Apply a settings change, reloading or reconfiguring only what changed. */
async function applySettings(before, after) {
  const contentChanged =
    before.mode !== after.mode ||
    before.theme !== after.theme ||
    before.media.path !== after.media.path ||
    before.media.fit !== after.media.fit ||
    before.media.loop !== after.media.loop;

  if (contentChanged) loadContent();
  else pushSettings();

  if (before.maxFps !== after.maxFps && offscreen && !offscreen.isDestroyed()) {
    offscreen.webContents.setFrameRate(paintRateFor(after.maxFps));
  }

  if ((before.brightness !== after.brightness || before.flipped !== after.flipped) && display) {
    try {
      await display.configure({
        brightness: after.brightness,
        flipped: after.flipped,
      });
    } catch (err) {
      logFrameError(err.message);
    }
  }

  if (before.autoStart !== after.autoStart) {
    applyAutoStart('setting changed');
  }
}

function registerIpc() {
  ipcMain.handle('settings:get', () => settings.values);

  ipcMain.handle('settings:update', async (_event, patch) => {
    const before = JSON.parse(JSON.stringify(settings.values));
    const after = settings.update(patch);
    await applySettings(before, after);
    return after;
  });

  ipcMain.handle('themes:list', () => listThemes());

  /*
   * Start LibreHardwareMonitor on request. Always a deliberate act - either
   * this button, or the auto-start setting the user turned on themselves.
   */
  ipcMain.handle('lhm:start', async () => {
    const result = await lhmLauncher.start(settings.values.lhm.path, 'manual');
    rememberLhmPath(result);
    broadcastStatus();
    return result;
  });

  /*
   * Let the user point at their own copy.
   *
   * The dialog is the security boundary: the path comes from a person
   * choosing a file, never from anything the app read. It is still validated
   * before it is stored, so a picked file that is not really LHM is refused
   * rather than remembered.
   */
  ipcMain.handle('lhm:locate', async () => {
    const picked = await dialog.showOpenDialog(control, {
      title: 'Find LibreHardwareMonitor',
      properties: ['openFile'],
      filters: [{ name: 'LibreHardwareMonitor', extensions: ['exe'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, reason: 'cancelled' };

    lhmLauncher.forget();
    const valid = lhmLauncher.find(picked.filePaths[0]);
    if (!valid) {
      return {
        ok: false,
        reason:
          'That does not look like LibreHardwareMonitor. Pick LibreHardwareMonitor.exe ' +
          'from the folder you extracted or installed it to.',
      };
    }

    settings.update({ lhm: { ...settings.values.lhm, path: valid } });
    broadcastStatus();
    return { ok: true, path: valid };
  });

  /**
   * Put the panel to sleep for a few seconds, then wake it.
   *
   * Rest mode is otherwise unobservable without sitting still for the whole
   * display timeout and hoping - which is how it shipped with nobody able to
   * say whether it had ever worked. This makes the answer a button press.
   */
  ipcMain.handle('sleep:test', async () => {
    if (!display) return { ok: false, reason: deviceError || 'The panel is not open.' };
    restTestUntil = Date.now() + REST_TEST_MS + 2000;
    try {
      await sleepPanel('test');
      await new Promise((resolve) => setTimeout(resolve, REST_TEST_MS));
      await wakePanel('test finished');
      return { ok: true, seconds: Math.round(REST_TEST_MS / 1000) };
    } catch (err) {
      return { ok: false, reason: err.message };
    } finally {
      restTestUntil = 0;
    }
  });

  /*
   * Force the current content back onto the panel.
   *
   * Useful when the panel is showing something stale - it was holding another
   * app's picture, a transfer was interrupted, or the layout never committed.
   * Reopening the device is deliberately included: it is the difference
   * between "resend" and "make the screen right", and it is what the user
   * actually wants from a button like this.
   */
  ipcMain.handle('panel:refresh', async () => {
    if (!display) {
      const ok = await reopenDevice('manual refresh');
      broadcastStatus();
      return { ok, reason: ok ? null : deviceError };
    }
    try {
      // Put the panel back into image mode before reloading. Without this a
      // refresh while a clip was playing did nothing at all: the panel was
      // still composing its own video and ignored everything we sent, which
      // is exactly the "refresh should fix it but doesn't" case.
      nativeVideoActive = false;
      videoJob++; // abandon any transcode still in flight
      await display.resetMedia();
      display.invalidateLayout();
    } catch (err) {
      noteError('Refresh failed: ' + err.message, 'panel');
    }
    clearPending();
    lastSendStartedAt = 0; // let the next paint through immediately
    videoError = null;
    loadContent();
    return { ok: true };
  });

  /*
   * Drop every cached transcode and re-apply.
   *
   * Clips are cached by content and settings, so re-encoding is normally
   * pointless - but a transcode interrupted partway leaves a file that looks
   * valid and plays badly, and nothing else can tell the app to try again.
   */
  ipcMain.handle('panel:clearCache', async () => {
    let result = { removed: 0, bytes: 0 };
    try {
      result = clearCache(app.getPath('userData'));
      logToFile(`cleared video cache: ${result.removed} files, ${Math.round(result.bytes / 1048576)} MB`);
    } catch (err) {
      noteError('Clear cache failed: ' + err.message, 'video');
      return { ok: false, reason: err.message };
    }
    if (display) {
      try {
        nativeVideoActive = false;
        videoJob++;
        await display.resetMedia();
      } catch { /* not fatal */ }
    }
    videoError = null;
    loadContent();
    return { ok: true, ...result };
  });

  /*
   * Motherboard RGB. Reads are reliable; writes are attempted honestly and
   * their refusal is reported rather than hidden - see src/rgb.js.
   */
  ipcMain.handle('rgb:read', () => mysticLight.read());
  ipcMain.handle('rgb:setMode', (_event, mode) => {
    const result = mysticLight.setMode(mode);
    if (!result.ok) noteError(`RGB: ${result.error}`, 'rgb');
    return result;
  });

  ipcMain.handle('rgb:apply', (_event, hex, zone) => {
    const only = zone === 'all' || zone == null ? null : Number(zone);
    const result = mysticLight.apply(hex, Number.isFinite(only) ? only : null);
    if (!result.ok) noteError(`RGB: ${result.error}`, 'rgb');
    return result;
  });

  /*
   * Wallpaper Engine's subscribed wallpapers, read straight from Steam's
   * workshop folder. Read-only; nothing is written to Steam's directories and
   * Wallpaper Engine itself is never launched or talked to.
   */
  ipcMain.handle('we:list', () => {
    try {
      return { ok: true, installed: wallpaperEngine.installed(), items: wallpaperEngine.list() };
    } catch (err) {
      noteError('Wallpaper Engine scan failed: ' + err.message, 'wallpaper');
      return { ok: false, error: err.message, items: [] };
    }
  });

  /**
   * Put a wallpaper on the panel.
   *
   * Video goes through the ordinary media path so it gets native playback;
   * web becomes mode 'web', which loads the page in the offscreen renderer.
   * The path is checked against the scan rather than trusted from the
   * renderer - the control window should not be able to name an arbitrary
   * file for the main process to load.
   */
  ipcMain.handle('we:apply', async (_event, id) => {
    const item = wallpaperEngine.list().find((w) => w.id === id);
    if (!item) return { ok: false, error: 'That wallpaper is no longer there.' };
    if (!item.supported) return { ok: false, error: item.why || 'Not supported.' };

    const before = JSON.parse(JSON.stringify(settings.values));
    const after =
      item.kind === 'web'
        ? settings.update({ mode: 'web', web: { path: item.file, title: item.title } })
        : settings.update({
            mode: 'media',
            media: { ...settings.values.media, path: item.file },
          });

    await applySettings(before, after);
    return { ok: true, kind: item.kind, title: item.title };
  });

  /* Recent problems, for the App tab. */
  ipcMain.handle('errors:list', () => recentErrors);
  ipcMain.handle('errors:clear', () => {
    recentErrors.length = 0;
    broadcastErrors();
    return true;
  });
  /** Open the full log, for anything the in-app list has aged out of. */
  ipcMain.handle('errors:openLog', async () => {
    const file = path.join(app.getPath('userData'), 'aio-lcd.log');
    if (!fs.existsSync(file)) return { ok: false, error: 'No log file yet.' };
    const err = await shell.openPath(file);
    return err ? { ok: false, error: err } : { ok: true, path: file };
  });

  ipcMain.handle('presets:save', (_event, name) => settings.savePreset(name));
  ipcMain.handle('presets:delete', (_event, id) => settings.deletePreset(id));

  // Applying a preset changes real settings, so it must run the same
  // side-effects as any other change: reload content, re-send brightness.
  ipcMain.handle('presets:apply', async (_event, id) => {
    const before = JSON.parse(JSON.stringify(settings.values));
    const after = settings.applyPreset(id);
    await applySettings(before, after);
    return after;
  });

  // Resolve a typed place name to coordinates. Nothing is sent anywhere until
  // the user asks for this, and only the query itself goes out.
  ipcMain.handle('weather:search', async (_event, query) => {
    try {
      const results = await geocode(query);
      return results.map((r) => ({ ...r, label: placeLabel(r) }));
    } catch (err) {
      noteError('Weather lookup failed: ' + err.message, 'weather');
      return [];
    }
  });

  ipcMain.handle('media:pick', async () => {
    const result = await dialog.showOpenDialog(control, {
      title: 'Choose an image, GIF or video',
      properties: ['openFile'],
      filters: [
        { name: 'Media', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'mp4', 'webm', 'mkv', 'mov', 'm4v'] },
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
        { name: 'Video', extensions: ['mp4', 'webm', 'mkv', 'mov', 'm4v'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('panel-size', () => ({ width: WIDTH, height: HEIGHT }));
  ipcMain.handle('window:hide', () => control && control.hide());
  ipcMain.handle('app:quit', () => app.quit());
}

/* ------------------------------------------------------------------ startup */

// A second copy would fight the first for the USB interface.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  /**
   * A second launch is normally "show me the window", but it is also how
   * anything else on the machine can talk to the running app.
   *
   * "Monitors off" scripts broadcast WM_SYSCOMMAND/SC_MONITORPOWER, which
   * darkens the displays without touching the system idle time - so the panel
   * had no way to know it had happened and sat there lit next to four black
   * monitors. Launching the app again with --sleep says so directly.
   */
  app.on('second-instance', (_event, argv) => {
    if (handleCommand(argv)) return;
    showControl();
  });

  app.whenReady().then(async () => {
    settings = new Settings(app.getPath('userData'));
    settings.load();
    logToFile('started; settings=' + settings.file);

    // shell.openPath rather than spawn: LHM requires elevation, and only
    // ShellExecute can raise the UAC prompt. See lhm-launcher.js.
    lhmLauncher = new LhmLauncher({
      openPath: (p) => shell.openPath(p),
      log: logToFile,
    });

    registerIpc();
    createControlWindow();
    createTray();

    // Failure here is not fatal: the UI stays up, the error is logged, and
    // the watchdog keeps retrying until the panel appears. It used to fail
    // silently to the console only, which is why an hour of a dead panel left
    // nothing in the log to explain it.
    await reopenDevice('startup', { reload: false });

    createOffscreen();
    await startSensorLoop();
    statusTimer = setInterval(broadcastStatus, STATUS_INTERVAL_MS);
    watchdogTimer = setInterval(watchdog, WATCHDOG_INTERVAL_MS);
    startRestMode();
    applyAutoStart('startup');

    // Started BY the "monitors off" shortcut rather than merely told by it:
    // autostart should mean this is rare, but coming up bright next to four
    // black monitors is exactly the thing being fixed.
    handleCommand(process.argv);
  });
}

/** Set while the panel is being turned back up so the deferred quit runs once. */
let restoringForQuit = false;

/**
 * Act on --sleep / --wake in a command line. True if one was handled.
 *
 * Kept to switches that only move the panel between rest and awake: this is
 * reachable by anything that can start a process as this user, so it is not a
 * place to accept a file path or a URL.
 */
function handleCommand(argv) {
  if (!Array.isArray(argv)) return false;
  if (argv.includes('--sleep')) {
    void sleepPanel('monitors off', { manual: true });
    return true;
  }
  if (argv.includes('--wake')) {
    void wakePanel('requested');
    return true;
  }
  return false;
}

function shutdown() {
  // Logged so a clean exit is distinguishable from a kill or a crash: an
  // abrupt end to the health lines with no 'stopped' after it did not quit.
  if (!quitting) logToFile('stopped; clean shutdown');
  quitting = true;
  clearPending();
  if (sensorTimer) clearInterval(sensorTimer);
  if (statusTimer) clearInterval(statusTimer);
  if (watchdogTimer) clearInterval(watchdogTimer);
  if (sleepTimer) clearInterval(sleepTimer);
  if (display) {
    try {
      display.close();
    } catch { /* already closed */ }
    display = null;
  }
}

/**
 * Quitting while the panel is asleep must not leave it dark.
 *
 * Rest mode sets the panel's screen-off bit, so a panel put
 * to sleep and then abandoned stays black until something turns it back up.
 * The app would do that at next login, but "my screen went black and stayed
 * black" is not a thing to leave sitting until then.
 *
 * The quit is deferred, not cancelled: the restore races a short timer, so a
 * panel that has stopped answering delays shutdown by a moment instead of
 * preventing it.
 */
app.on('before-quit', (event) => {
  if (!asleep || !display || restoringForQuit) {
    shutdown();
    return;
  }
  event.preventDefault();
  restoringForQuit = true;
  const restore = wakePanel('quitting').catch(() => {});
  const giveUp = new Promise((resolve) => setTimeout(resolve, 1500));
  Promise.race([restore, giveUp]).then(() => {
    shutdown();
    app.quit();
  });
});
// Closing the control window hides it; the app lives in the tray.
app.on('window-all-closed', () => {});
process.on('SIGINT', () => app.quit());

