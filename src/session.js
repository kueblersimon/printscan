import {
  AutoStart,
  Guide,
  Hint,
  LiveMap,
  MessageFilter,
  QuadFilter,
  mapPoint,
  quadPoints,
} from './guide.js';
import { newId } from './scans.js';

export const Phase = Object.freeze({
  SEEKING: 'SEEKING',
  FIRST_SHOT: 'FIRST_SHOT',
  GUIDING: 'GUIDING',
  SHOT: 'SHOT',
  WAIT_FOR_NEXT: 'WAIT_FOR_NEXT',
});

/** Usual main lens of an iPhone, not measured. */
export const BASE_FOCAL = 0.74;

/** Focal length relative to image width; BASE_FOCAL is for the long side. */
export function focalFor(zoom, width, height) {
  return (BASE_FOCAL * zoom * Math.max(width, height)) / width;
}

/** Photos sharper than this do not need a retake. */
export const WANTED = 0.6;

const QUOTA_MESSAGE = 'The storage of the phone is full. Delete scans or free some space';

function errorText(err) {
  if (err?.name === 'QuotaExceededError') return QUOTA_MESSAGE;
  return err?.message || String(err);
}

function middle(q) {
  const pts = quadPoints(q);
  return {
    x: (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4,
    y: (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4,
  };
}

function allowedZooms(capabilities) {
  const z = capabilities?.zoom;
  if (!z) return [1];
  // Safari counts from the main lens, as the Camera app does. No 5x: iPhones have no such lens for close work.
  const list = [1, 2].filter((v) => v >= z.min && v <= z.max);
  return list.length > 0 ? list : [1];
}

export function instruction(ui, settings) {
  switch (ui.phase) {
    case Phase.FIRST_SHOT:
      return ui.repeating ? 'Not sharp yet. Focusing again, hold still' : 'Hold still';
    case Phase.SHOT:
      return 'Hold still';
    case Phase.GUIDING:
      if (ui.map) {
        if (!ui.map.tracked) return 'Point back at the print';
        if (ui.map.tilt > LiveMap.MAX_TILT) return 'Slide the phone, do not turn it';
        if (ui.map.useful) return 'Good spot. Hold still';
        if (ui.map.covered >= 0.97) return 'Almost done. Slide a little to the side';
        if (ui.map.missing) return 'Red has a reflection. Slide until it turns yellow';
        return 'Slide the phone slowly over the print';
      }
      if (ui.hint === Hint.LOST) return 'Point back at the print';
      if (ui.hint === Hint.SLIDE_NOT_TILT) return 'Slide the phone sideways, keep it level';
      if (ui.hint === Hint.HOLD_STILL) return 'Hold still';
      if (ui.repeating) return 'One shot was blurred. Once more';
      return 'Slide the phone until the ring covers the dot';
    case Phase.SEEKING:
    case Phase.WAIT_FOR_NEXT: {
      if (ui.phase === Phase.WAIT_FOR_NEXT && settings.auto) return 'Recorded. Go to the next print';
      const q = ui.quad;
      if (!q) return 'No print recognised yet. Use a plain, contrasting surface';
      if (AutoStart.area(q) < 0.25) return 'Move closer';
      if (q.some((v) => v < 0.015 || v > 0.985)) return 'Move back until all four corners show';
      if (settings.auto) return 'Print recognised. Hold still';
      return 'Print recognised. Tap to scan';
    }
    default:
      return '';
  }
}

/**
 * Drives the course of a scan: framing, first photo and retake, four dots or live guide,
 * finish and cancel. Takes one preview frame at a time after the engine answers.
 */
export class Session {
  #camera;
  #engine;
  #store;
  #clock;
  #onChange;
  #settings;
  #ui;

  #guide = null;
  #outline = new QuadFilter();
  #message = new MessageFilter();
  #autoStart = new AutoStart();
  #messagePhase = null;
  #lostSince = 0;

  #wantReference = false;
  #live = false;
  #tracking = false;
  #stepping = false;
  #busy = false;
  #saveFailed = false;
  /** Shots in a row that could not be taken. */
  #failures = 0;
  #runId = 0;
  #scanId = null;
  #lastId = '';
  #checks = [];
  #takenTargets = new Set();
  #sharpnessByTarget = new Map();
  #firstQuad = null;
  #firstSharpness = 1;
  #retakes = 0;
  #wanted = WANTED;
  #lastFrame = null;
  #scanZoom = 1;
  #scanFocal = BASE_FOCAL;

  constructor({ camera, engine, store, clock = () => performance.now(), onChange = () => {}, settings = {} }) {
    this.#camera = camera;
    this.#engine = engine;
    this.#store = store;
    this.#clock = clock;
    this.#onChange = onChange;
    this.#settings = {
      zoom: 2,
      removeGlare: true,
      auto: false,
      torch: false,
      top: 0,
      mono: false,
      live: false,
      ...settings,
    };
    this.#ui = {
      phase: Phase.SEEKING,
      quad: null,
      dot: null,
      hint: Hint.MOVE,
      shots: 0,
      text: '',
      zooms: [1],
      ready: false,
      message: null,
      mark: { n: 0, complete: false },
      repeating: false,
      map: null,
    };
    if (this.#camera.ready) {
      this.syncCamera();
    }
  }

  get ui() {
    return { ...this.#ui, mark: { ...this.#ui.mark } };
  }

  get settings() {
    return { ...this.#settings };
  }

  /** Syncs zoom choices and readiness after the camera opens or reopens. */
  syncCamera() {
    const zooms = allowedZooms(this.#camera.capabilities);
    if (!zooms.includes(this.#settings.zoom)) {
      this.#settings = { ...this.#settings, zoom: zooms[zooms.length - 1] };
    }
    if (!this.#camera.capabilities?.torch && this.#settings.torch) {
      this.#settings = { ...this.#settings, torch: false };
    }
    this.#setUi({ ready: Boolean(this.#camera.ready), zooms, message: null });
    this.#applyCameraSettings();
  }

  setReady(ready, message = null) {
    this.#setUi({ ready: Boolean(ready), message });
  }

  async change(update) {
    const old = this.#settings;
    const next = typeof update === 'function' ? update({ ...old }) : { ...old, ...update };
    this.#settings = next;
    if (next.zoom !== old.zoom) {
      await this.#camera.zoom(next.zoom);
      this.#wanted = WANTED;
    }
    if (next.torch !== old.torch) {
      await this.#camera.torch(next.torch);
    }
    this.#refreshText(this.#clock(), false);
    this.#notify();
  }

  /** Shutter: starts a scan, or takes the current shot during guiding without waiting. */
  shutter() {
    if (this.#ui.phase === Phase.SEEKING || this.#ui.phase === Phase.WAIT_FOR_NEXT) {
      return this.start();
    }
    if (this.#ui.phase === Phase.GUIDING) {
      return this.nextShot();
    }
    return Promise.resolve();
  }

  async start() {
    if (!this.#ui.ready || this.#busy) return;
    const run = ++this.#runId;
    this.#busy = true;
    this.#saveFailed = false;
    this.#retakes = 0;
    this.#failures = 0;
    this.#live = this.#settings.live && this.#settings.removeGlare;
    this.#scanZoom = this.#settings.zoom;
    const quad = this.#ui.quad ? this.#ui.quad.slice() : null;
    const id = this.#nextScanId();
    this.#scanId = id;
    this.#guide = null;
    this.#tracking = false;
    this.#takenTargets.clear();
    this.#sharpnessByTarget.clear();
    this.#setUi({
      phase: Phase.FIRST_SHOT,
      shots: 0,
      dot: null,
      message: null,
      repeating: false,
      map: null,
    });

    try {
      let refFrame = this.#camera.frame() ?? this.#lastFrame;
      let blob = await this.#camera.takePhoto();
      if (this.#runId !== run) return;

      const first = await this.#engine.inspect(blob, quad);
      if (this.#runId !== run) return;
      this.#firstSharpness = first.sharpness;

      if (this.#firstSharpness < this.#wanted) {
        this.#setUi({ repeating: true });
        this.#retakes++;
        const refAgain = this.#camera.frame() ?? this.#lastFrame;
        const again = await this.#camera.takePhoto();
        if (this.#runId !== run) return;

        const second = await this.#engine.inspect(again, quad);
        if (this.#runId !== run) return;
        const before = this.#firstSharpness;
        if (second.sharpness > before) {
          blob = again;
          if (refAgain) refFrame = refAgain;
          this.#firstSharpness = second.sharpness;
        }
        // No better the second time: the print itself is soft, so stop asking for more.
        if (this.#firstSharpness < before * 1.1) {
          this.#wanted = Math.min(this.#wanted, this.#firstSharpness * 0.85);
        }
      }

      await this.#store.addPhoto(id, 0, blob);
      if (this.#runId !== run) return;

      this.#firstQuad = quad;
      this.#scanFocal = refFrame
        ? focalFor(this.#scanZoom, refFrame.width, refFrame.height)
        : BASE_FOCAL * this.#scanZoom;
      if (this.#settings.removeGlare) {
        if (refFrame) {
          await this.#initTracking(refFrame, quad, this.#clock());
          if (this.#runId !== run) return;
        } else {
          this.#wantReference = true;
        }
        this.#setUi({ phase: Phase.GUIDING, shots: 1, repeating: false });
        this.#mark(false);
      } else {
        this.#setUi({ shots: 1, repeating: false });
        this.#busy = false;
        await this.finish();
        return;
      }
    } catch (err) {
      if (this.#runId === run) {
        await this.#abort(`The picture could not be taken: ${errorText(err)}`);
      }
    } finally {
      if (this.#runId === run) this.#busy = false;
    }
  }

  async nextShot() {
    const id = this.#scanId;
    if (!id || this.#busy || this.#ui.phase !== Phase.GUIDING) return;
    if (this.#live && this.#ui.shots >= LiveMap.MAX_PHOTOS) return;

    const run = this.#runId;
    this.#busy = true;
    this.#setUi({ phase: Phase.SHOT });

    if (this.#live) {
      await this.#liveShot(id, run);
      return;
    }

    try {
      const target = this.#guide ? this.#guide.current : this.#ui.shots - 1;
      const photoIndex = target + 1;
      const repeat = this.#takenTargets.has(target);
      if (repeat) {
        this.#retakes++;
        const again = await this.#camera.takePhoto();
        if (this.#runId !== run) return;
        const r = await this.#engine.inspect(again, null);
        if (this.#runId !== run) return;
        const prev = this.#sharpnessByTarget.get(target) ?? 0;
        if (r.sharpness > prev) {
          this.#sharpnessByTarget.set(target, r.sharpness);
          await this.#store.addPhoto(id, photoIndex, again);
          if (this.#runId !== run) return;
        }
      } else {
        const blob = await this.#camera.takePhoto();
        if (this.#runId !== run) return;
        await this.#store.addPhoto(id, photoIndex, blob);
        if (this.#runId !== run) return;
        this.#takenTargets.add(target);
        // Inspect in the background while the user moves on. A blurred one is repeated at the end.
        const check = this.#trackCheck(
          this.#engine
            .inspect(blob, null)
            .then((r) => {
              if (this.#runId !== run) return;
              this.#sharpnessByTarget.set(target, r.sharpness);
              if (r.sharpness < 0.7 * this.#firstSharpness && r.sharpness < WANTED) {
                this.#guide?.retry(target);
              }
            })
            .catch(() => {}),
        );
        this.#checks.push(check);
      }

      this.#mark(false);
      let done;
      if (this.#guide) {
        this.#guide.advance();
        done = this.#guide.done;
      } else {
        done = target >= 3;
      }
      this.#failures = 0;
      this.#setUi({
        shots: repeat ? this.#ui.shots : this.#ui.shots + 1,
        phase: Phase.GUIDING,
        message: null,
        dot: null,
        repeating: false,
      });

      if (done) {
        await Promise.allSettled(this.#checks);
        if (this.#runId !== run) return;
        if (!this.#guide || this.#guide.done) {
          this.#busy = false;
          await this.finish();
          return;
        }
        this.#setUi({ repeating: true });
      }
    } catch (err) {
      if (this.#runId === run) await this.#shotFailed(err);
    } finally {
      if (this.#runId === run) this.#busy = false;
    }
  }

  /** One lost shot must not cost the others. The dot is still there, so the next frame tries again. */
  async #shotFailed(err) {
    this.#failures++;
    if (this.#failures < 3) {
      this.#setUi({ phase: Phase.GUIDING, message: 'The camera did not answer. Hold still, trying again' });
      return;
    }
    const text = `The picture could not be taken: ${errorText(err)}`;
    if (this.#ui.shots < 2) {
      await this.#abort(text);
      return;
    }
    this.#busy = false;
    this.#setUi({ phase: Phase.GUIDING });
    await this.finish();
    if (!this.#saveFailed) this.#setUi({ message: `${text}. The shots so far are being merged` });
  }

  async #liveShot(id, run) {
    let photo = -1;
    try {
      const index = this.#ui.shots;
      photo = this.#ui.map?.tracked ? await this.#engine.livePhoto() : -1;
      if (this.#runId !== run) return;

      const blob = await this.#camera.takePhoto();
      if (this.#runId !== run) return;

      await this.#store.addPhoto(id, index, blob);
      if (this.#runId !== run) return;

      this.#mark(false);
      const check = this.#trackCheck(
        this.#engine
          .inspect(blob, null)
          .then(async (r) => {
            if (this.#runId !== run) return;
            if (r.sharpness < 0.7 * this.#firstSharpness && r.sharpness < WANTED && photo >= 0) {
              await this.#engine.liveDrop(photo);
            }
          })
          .catch(() => {}),
      );
      check.then(() => this.#maybeFinishLive(run));
      this.#checks.push(check);
      this.#failures = 0;
      this.#setUi({ shots: index + 1, phase: Phase.GUIDING, message: null });
    } catch (err) {
      if (this.#runId === run) {
        if (photo >= 0) await this.#engine.liveDrop(photo).catch(() => {});
        if (this.#runId === run) await this.#shotFailed(err);
      }
    } finally {
      if (this.#runId === run) this.#busy = false;
    }
  }

  /** Hands the shots taken so far to the background merge. */
  async finish() {
    const id = this.#scanId;
    const shots = this.#ui.shots;
    if (!id || shots === 0 || this.#ui.phase === Phase.SHOT) return;
    const s = this.#settings;
    const mode = this.#live ? `, live ${Math.round((this.#ui.map?.covered ?? 0) * 100)}%` : '';
    const lens = `${this.#retakes} retakes${mode}`;
    try {
      await this.#store.submit({
        id,
        focal: this.#scanFocal,
        turns: (4 - s.top) % 4,
        hint: this.#firstQuad ? this.#firstQuad.slice() : null,
        shots,
        lens,
        mono: s.mono,
      });
    } catch (err) {
      // Keep photos and GUIDING state so the user can retry with Finish now.
      this.#saveFailed = true;
      this.#setUi({
        phase: Phase.GUIDING,
        message: `The scan could not be saved: ${errorText(err)}. Tap Finish now to try again`,
      });
      return;
    }
    this.#runId++;
    this.#scanId = null;
    this.#reset(Phase.WAIT_FOR_NEXT);
    this.#mark(true);
  }

  async cancel() {
    this.#runId++;
    this.#busy = false;
    const id = this.#scanId;
    this.#scanId = null;
    if (id) await this.#store.discard(id);
    this.#reset(Phase.SEEKING);
  }

  /** Processes one preview frame; callers must wait for it before grabbing the next frame. */
  async step() {
    if (this.#stepping) return;
    this.#stepping = true;
    try {
      const frame = this.#camera.frame();
      if (!frame) return;
      this.#lastFrame = frame;
      const now = this.#clock();
      const run = this.#runId;

      if (this.#wantReference) {
        this.#wantReference = false;
        await this.#initTracking(frame, this.#ui.quad, now);
        return;
      }

      const phase = this.#ui.phase;
      let startAuto = false;
      let shootNext = false;
      let completeLive = false;

      if ((phase === Phase.GUIDING || phase === Phase.SHOT) && this.#tracking) {
        if (this.#live) {
          const values = await this.#engine.liveTrack(frame, now / 1000, 0);
          if (this.#runId !== run || !values) return;
          const map = new LiveMap(values);
          this.#setUi({ map }, false);
          if (this.#ui.phase === Phase.GUIDING) {
            const doneChecks = this.#checks.every((c) => c.settled);
            completeLive = !this.#saveFailed && (map.done || this.#ui.shots >= LiveMap.MAX_PHOTOS) && doneChecks;
            shootNext = !this.#saveFailed && !completeLive && map.capture;
          }
        } else {
          const hom = await this.#engine.track(frame);
          if (this.#runId !== run) return;
          if (this.#ui.phase === Phase.GUIDING && this.#guide) {
            const s = this.#guide.update(hom, now);
            this.#setUi({ dot: s.dot, hint: s.hint }, false);
            shootNext = s.capture;
          }
        }
      } else if (phase === Phase.SEEKING || phase === Phase.WAIT_FOR_NEXT) {
        const raw = await this.#engine.detect(frame);
        if (this.#runId !== run) return;
        const quad = this.#outline.update(raw, now);
        if (this.#ui.phase === Phase.WAIT_FOR_NEXT && this.#tracking) {
          // Hands-free mode must not scan the same print twice.
          const hom = await this.#engine.track(frame);
          if (this.#runId !== run) return;
          const center = this.#firstQuad ? middle(this.#firstQuad) : { x: 0.5, y: 0.5 };
          const mapped = hom ? mapPoint(hom, center) : null;
          const same = mapped !== null && Math.hypot(mapped.x - 0.5, mapped.y - 0.5) < 0.35;
          if (same) this.#lostSince = 0;
          else if (this.#lostSince === 0) this.#lostSince = now;
          if (this.#lostSince !== 0 && now - this.#lostSince > 400) {
            this.#setUi({ phase: Phase.SEEKING }, false);
          }
        }
        this.#setUi({ quad }, false);
        const steady = this.#autoStart.update(quad, now);
        startAuto = steady && this.#settings.auto && this.#ui.phase === Phase.SEEKING;
      }

      this.#refreshText(now, false);
      this.#notify();

      if (startAuto && this.#ui.phase === Phase.SEEKING) await this.start();
      else if (completeLive && this.#ui.phase === Phase.GUIDING) await this.finish();
      else if (shootNext && this.#ui.phase === Phase.GUIDING) await this.nextShot();
    } finally {
      this.#stepping = false;
    }
  }

  async #initTracking(frame, quad, now) {
    await this.#engine.setReference(frame);
    const focal = focalFor(this.#scanZoom, frame.width, frame.height);
    this.#scanFocal = focal;
    if (this.#live) {
      await this.#engine.liveStart(quad, focal, now / 1000);
      this.#guide = null;
    } else {
      this.#guide = new Guide(quad, frame.width / frame.height, focal);
    }
    this.#tracking = true;
  }

  async #abort(message) {
    this.#runId++;
    this.#busy = false;
    const id = this.#scanId;
    this.#scanId = null;
    if (id) await this.#store.discard(id);
    this.#reset(Phase.SEEKING);
    this.#setUi({ message });
  }

  #reset(phase) {
    this.#wantReference = false;
    this.#tracking = false;
    this.#saveFailed = false;
    this.#checks = [];
    this.#takenTargets.clear();
    this.#sharpnessByTarget.clear();
    this.#guide = null;
    this.#autoStart.reset();
    this.#outline.reset();
    this.#lostSince = 0;
    this.#setUi({
      phase,
      dot: null,
      quad: null,
      shots: 0,
      message: null,
      repeating: false,
      map: null,
    });
  }

  async #maybeFinishLive(run) {
    if (this.#runId !== run || !this.#live || this.#ui.phase !== Phase.GUIDING || this.#busy || this.#saveFailed) {
      return;
    }
    if (!this.#checks.every((c) => c.settled)) return;
    if (this.#ui.map?.done || this.#ui.shots >= LiveMap.MAX_PHOTOS) {
      await this.finish();
    }
  }

  #trackCheck(promise) {
    const p = promise.finally(() => {
      p.settled = true;
    });
    p.settled = false;
    return p;
  }

  #mark(complete) {
    this.#setUi({ mark: { n: this.#ui.mark.n + 1, complete } });
  }

  #applyCameraSettings() {
    this.#camera.zoom(this.#settings.zoom);
    this.#camera.torch(this.#settings.torch);
  }

  #nextScanId() {
    let t = Date.now();
    let id = newId(new Date(t));
    while (id === this.#lastId) {
      t += 1;
      id = newId(new Date(t));
    }
    this.#lastId = id;
    return id;
  }

  #refreshText(now, notify = true) {
    const urgent = this.#messagePhase !== this.#ui.phase;
    this.#messagePhase = this.#ui.phase;
    const text = this.#message.update(instruction(this.#ui, this.#settings), now, urgent);
    this.#ui = { ...this.#ui, text };
    if (notify) this.#notify();
  }

  #setUi(patch, notify = true) {
    this.#ui = { ...this.#ui, ...patch };
    if (notify) {
      this.#refreshText(this.#clock(), false);
      this.#notify();
    }
  }

  #notify() {
    this.#onChange(this.ui);
  }
}
