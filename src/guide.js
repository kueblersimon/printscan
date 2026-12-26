export function quadPoints(q) {
  return [
    { x: q[0], y: q[1] },
    { x: q[2], y: q[3] },
    { x: q[4], y: q[5] },
    { x: q[6], y: q[7] },
  ];
}

/** Applies a 3x3 row-major homography. */
export function mapPoint(h, p) {
  const w = h[6] * p.x + h[7] * p.y + h[8];
  return {
    x: (h[0] * p.x + h[1] * p.y + h[2]) / w,
    y: (h[3] * p.x + h[4] * p.y + h[5]) / w,
  };
}

export const Hint = Object.freeze({
  MOVE: "MOVE",
  SLIDE_NOT_TILT: "SLIDE_NOT_TILT",
  HOLD_STILL: "HOLD_STILL",
  LOST: "LOST",
});

/**
 * Decides when the next picture is taken while the user moves the phone from target to target.
 *
 * Coordinates are relative to the preview (0..1, sensor orientation). aspect is width / height
 * and focal the focal length divided by the image width.
 */
export class Guide {
  static REACH = 0.45;
  static CAPTURE_RADIUS = 0.045;
  static MAX_TILT = 5.0;
  static JUMP = 0.12;
  static HOLD_MS = 400;
  static Hint = Hint;

  constructor(quad, aspect, focal) {
    this._aspect = aspect;
    this._focal = focal;
    const q = quad
      ? quadPoints(quad)
      : [
          { x: 0.15, y: 0.15 },
          { x: 0.85, y: 0.15 },
          { x: 0.85, y: 0.85 },
          { x: 0.15, y: 0.85 },
        ];
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
    const cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    /** Points on the print that must be brought to the screen centre, one after another. */
    this.targets = q.map((p) => ({
      x: cx + Guide.REACH * (p.x - cx),
      y: cy + Guide.REACH * (p.y - cy),
    }));
    this._open = [0, 1, 2, 3];
    this._last = null;
    this._lastTime = 0;
    this._speed = 1;
    this._alignedSince = -1;
    this._shown = null;
    this._shownTime = 0;
  }

  /** Index of the current target, or null when all pictures are taken. */
  get current() {
    return this._open.length > 0 ? this._open[0] : null;
  }

  get done() {
    return this._open.length === 0;
  }

  _distance(a, b) {
    return Math.hypot(
      (a.x - b.x) * Math.min(1, this._aspect),
      (a.y - b.y) / Math.max(1, this._aspect),
    );
  }

  /** Keeps the last dot for a moment while the estimate is missing or doubtful. */
  _hold(timeMs) {
    this._alignedSince = -1;
    const s = this._shown;
    if (s !== null && timeMs - this._shownTime < Guide.HOLD_MS) {
      return { dot: s, hint: Hint.MOVE, capture: false };
    }
    this._shown = null;
    this._last = null;
    return { dot: null, hint: Hint.LOST, capture: false };
  }

  update(homography, timeMs) {
    const target = this.current;
    if (target === null || homography === null || homography === undefined) {
      return this._hold(timeMs);
    }
    const seen = mapPoint(homography, this.targets[target]);
    // A hand cannot move this fast, so a jump is a tracking error until it lasts.
    if (
      this._shown !== null &&
      this._distance(seen, this._shown) > Guide.JUMP &&
      timeMs - this._shownTime < Guide.HOLD_MS
    ) {
      return this._hold(timeMs);
    }

    const dt = (timeMs - this._lastTime) / 1000;
    if (this._last !== null) {
      if (dt > 0) {
        this._speed = 0.5 * this._speed + 0.5 * (this._distance(seen, this._last) / dt);
      }
    } else {
      this._speed = 1;
    }
    this._last = seen;
    this._lastTime = timeMs;

    // Small movements are smoothed, large ones are followed at once.
    let dot;
    if (this._shown !== null) {
      const a = Math.min(1, Math.max(0.35, this._distance(seen, this._shown) / 0.03));
      dot = {
        x: this._shown.x + a * (seen.x - this._shown.x),
        y: this._shown.y + a * (seen.y - this._shown.y),
      };
    } else {
      dot = seen;
    }
    this._shown = dot;
    this._shownTime = timeMs;

    // Once inside, the dot may drift a little without starting over.
    const off = this._distance(dot, { x: 0.5, y: 0.5 });
    const radius = this._alignedSince < 0 ? Guide.CAPTURE_RADIUS : 1.4 * Guide.CAPTURE_RADIUS;
    if (off > radius) {
      this._alignedSince = -1;
      return { dot, hint: Hint.MOVE, capture: false };
    }
    // Turning the phone instead of sliding it moves the dot but leaves the glare in place.
    // It shows up as perspective change between the two views.
    if (this._focal > 0) {
      const tilt =
        (Math.atan((this._focal * Math.hypot(homography[6], homography[7] * this._aspect)) / homography[8]) * 180) /
        Math.PI;
      if (tilt > Guide.MAX_TILT) {
        return { dot, hint: Hint.SLIDE_NOT_TILT, capture: false };
      }
    }
    if (this._alignedSince < 0) {
      this._alignedSince = timeMs;
    }
    // Wait for a steady hand, but get less strict the longer it takes.
    const waited = (timeMs - this._alignedSince) / 1000;
    return { dot, hint: Hint.HOLD_STILL, capture: this._speed < 0.05 + 0.2 * waited };
  }

  /** Call when the picture for the current target is stored. */
  advance() {
    if (this._open.length > 0) this._open.shift();
    this._last = null;
    this._shown = null;
    this._alignedSince = -1;
  }

  /** Asks for a target once more, after the others. */
  retry(target) {
    if (!this._open.includes(target)) this._open.push(target);
  }
}

export const Cell = Object.freeze({
  UNKNOWN: 0,
  MISSING: 1,
  DONE: 2,
  CLEAN_NOW: 3,
});

const LIVE_MAP_HEAD = 8;

/** Which parts of the print are already photographed without glare, drawn on the live view. */
export class LiveMap {
  /** At most this many photos are taken of one print. */
  static MAX_PHOTOS = 6;
  static MAX_TILT = 20;
  static Cell = Cell;

  constructor(values) {
    this.tracked = values[0] > 0;
    this.useful = values[1] > 0;
    this.capture = values[2] > 0;
    this.done = values[3] > 0;
    this.covered = values[4];
    this.tilt = values[5];
    this.cols = Math.trunc(values[6]);
    this.rows = Math.trunc(values[7]);
    this._values = Array.from(values);
  }

  cell(x, y) {
    return Math.trunc(this._values[LIVE_MAP_HEAD + y * this.cols + x]);
  }

  /** Corner of a cell in the current view. Only valid while tracked. */
  corner(x, y) {
    const i = LIVE_MAP_HEAD + this.cols * this.rows + 2 * (y * (this.cols + 1) + x);
    return { x: this._values[i], y: this._values[i + 1] };
  }

  /** Some part was seen without glare before, but no photo shows it that way. */
  get missing() {
    const n = this.cols * this.rows;
    for (let i = 0; i < n; i++) {
      if (this._values[LIVE_MAP_HEAD + i] === 1) return true;
    }
    return false;
  }
}

/**
 * Steadies the outline in the live view. The same print is followed smoothly. Another outline must
 * be seen for a while before it replaces the current one, and short gaps are bridged.
 */
export class QuadFilter {
  static _HOLD_MS = 600;
  static _FIRST_MS = 100;
  static _SWITCH_MS = 400;

  constructor() {
    this._held = null;
    this._seenAt = 0;
    this._rival = null;
    this._rivalSince = 0;
  }

  update(quad, timeMs) {
    const now = this._held;
    if (quad === null || quad === undefined) {
      this._rival = null;
      if (now !== null && timeMs - this._seenAt > QuadFilter._HOLD_MS) {
        this._held = null;
      }
      return this._held ? this._held.slice() : null;
    }
    if (now !== null && this._samePrint(now, quad)) {
      let step = 0;
      for (let i = 0; i < 8; i++) {
        step = Math.max(step, Math.abs(quad[i] - now[i]));
      }
      const a = Math.min(1, Math.max(0.25, step / 0.04));
      const next = new Array(8);
      for (let i = 0; i < 8; i++) {
        next[i] = now[i] + a * (quad[i] - now[i]);
      }
      this._held = next;
      this._seenAt = timeMs;
      this._rival = null;
      return this._held.slice();
    }
    const r = this._rival;
    if (r === null || !this._samePrint(r, quad)) {
      this._rivalSince = timeMs;
    }
    this._rival = Array.from(quad);
    const waitMs = now === null ? QuadFilter._FIRST_MS : QuadFilter._SWITCH_MS;
    if (timeMs - this._rivalSince >= waitMs) {
      this._held = Array.from(quad);
      this._seenAt = timeMs;
      this._rival = null;
    } else if (now !== null && timeMs - this._seenAt > QuadFilter._HOLD_MS) {
      this._held = null;
    }
    return this._held ? this._held.slice() : null;
  }

  reset() {
    this._held = null;
    this._rival = null;
  }

  /** All corners moved by about the same small amount: the phone moved, not the choice of outline. */
  _samePrint(a, b) {
    const dx = [0, 1, 2, 3].map((i) => b[2 * i] - a[2 * i]);
    const dy = [0, 1, 2, 3].map((i) => b[2 * i + 1] - a[2 * i + 1]);
    const mx = (dx[0] + dx[1] + dx[2] + dx[3]) / 4;
    const my = (dy[0] + dy[1] + dy[2] + dy[3]) / 4;
    return Math.hypot(mx, my) < 0.15 && [0, 1, 2, 3].every((i) => Math.hypot(dx[i] - mx, dy[i] - my) < 0.035);
  }
}

/** Keeps a message long enough to be read. An urgent one appears at once. */
export class MessageFilter {
  constructor(minimumMs = 1000, settleMs = 250) {
    this._minimumMs = minimumMs;
    this._settleMs = settleMs;
    this._shown = "";
    this._shownAt = 0;
    this._next = "";
    this._nextAt = 0;
  }

  update(wanted, timeMs, urgent = false) {
    if (wanted !== this._next) {
      this._next = wanted;
      this._nextAt = timeMs;
    }
    if (
      this._shown.length === 0 ||
      urgent ||
      (wanted !== this._shown && timeMs - this._shownAt >= this._minimumMs && timeMs - this._nextAt >= this._settleMs)
    ) {
      if (this._shown !== wanted) this._shownAt = timeMs;
      this._shown = wanted;
    }
    return this._shown;
  }
}

/** Reports when a print has been lying still in view, for the hands-free mode. */
export class AutoStart {
  constructor() {
    this._last = null;
    this._since = 0;
  }

  update(quad, timeMs) {
    const prev = this._last;
    this._last = quad !== null && quad !== undefined ? Array.from(quad) : null;
    if (
      quad === null ||
      quad === undefined ||
      prev === null ||
      !AutoStart.framed(quad) ||
      quad.some((v, i) => Math.abs(v - prev[i]) > 0.02)
    ) {
      this._since = timeMs;
      return false;
    }
    return timeMs - this._since > 700;
  }

  reset() {
    this._last = null;
  }

  static area(q) {
    const p = quadPoints(q);
    let sum = 0;
    for (let i = 0; i < 4; i++) {
      const a = p[i];
      const b = p[(i + 1) % 4];
      sum += a.x * b.y - b.x * a.y;
    }
    return Math.abs(sum / 2);
  }

  /** Fully visible and large enough to be worth scanning. */
  static framed(q) {
    return q.every((v) => v >= 0.015 && v <= 0.985) && AutoStart.area(q) > 0.25;
  }
}
