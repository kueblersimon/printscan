export const Status = Object.freeze({
  QUEUED: 'QUEUED',
  WORKING: 'WORKING',
  DONE: 'DONE',
  FAILED: 'FAILED',
});

/** Below this sharpness a picture counts as out of focus. */
export const SOFT = 0.5;

const STATUS_VALUES = new Set(Object.values(Status));

const SCAN_DEFAULTS = Object.freeze({
  id: '',
  status: Status.QUEUED,
  focal: 0,
  turns: 1,
  hint: null,
  quad: null,
  usedQuad: null,
  outlineFound: true,
  width: 0,
  height: 0,
  shots: 1,
  merged: 0,
  repaired: 0,
  seconds: 0,
  error: null,
  lens: '',
  editable: true,
  revision: 0,
  attempts: 0,
  reduced: false,
  sharpness: 0,
  match: 0,
  glareLeft: 0,
  scale: 1,
  mono: false,
});

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

export function newId(date = new Date()) {
  const d = date;
  return (
    `${pad(d.getFullYear(), 4)}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_` +
    `${pad(d.getMilliseconds(), 3)}`
  );
}

export function makeScan(fields = {}) {
  return { ...SCAN_DEFAULTS, ...fields };
}

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function int(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

function bool(v, fallback = false) {
  return typeof v === 'boolean' ? v : fallback;
}

function str(v, fallback = null) {
  return typeof v === 'string' ? v : fallback;
}

function quad(v) {
  if (!Array.isArray(v)) return null;
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] !== 'number' || !Number.isFinite(v[i])) return null;
  }
  return v.slice();
}

/** Tolerates missing and wrong fields, so scans of older and newer versions are never lost. */
export function readScan(record) {
  try {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return makeScan({ status: Status.FAILED });
    }
    return {
      ...record,
      id: str(record.id, ''),
      status: STATUS_VALUES.has(record.status) ? record.status : Status.FAILED,
      focal: num(record.focal, 0),
      turns: int(record.turns, 1),
      hint: quad(record.hint),
      quad: quad(record.quad),
      usedQuad: quad(record.usedQuad),
      outlineFound: bool(record.outlineFound, true),
      width: int(record.width, 0),
      height: int(record.height, 0),
      shots: int(record.shots, 1),
      merged: int(record.merged, 0),
      repaired: num(record.repaired, 0),
      seconds: num(record.seconds, 0),
      error: str(record.error, null),
      lens: str(record.lens, ''),
      editable: bool(record.editable, true),
      revision: int(record.revision, 0),
      attempts: int(record.attempts, 0),
      reduced: bool(record.reduced, false),
      sharpness: num(record.sharpness, 0),
      match: num(record.match, 0),
      glareLeft: num(record.glareLeft, 0),
      scale: num(record.scale, 1),
      mono: bool(record.mono, false),
    };
  } catch {
    return makeScan({ status: Status.FAILED });
  }
}

/** What may be wrong with a finished scan, most serious first. Empty = good. */
export function problems(s) {
  const list = [];
  if (s.status === Status.FAILED) list.push('The scan failed');
  if (s.status !== Status.DONE) return list;
  if (s.sharpness > 0 && s.sharpness < SOFT) list.push('The picture looks soft');
  if (s.shots > 2 && s.merged < s.shots - 1) list.push(`Only ${s.merged} of ${s.shots} shots matched`);
  if (s.match > 0 && s.match < 0.75) list.push('The shots do not line up well');
  if (s.glareLeft > 0.005) list.push('Some glare is left');
  if (!s.outlineFound) list.push('The edges were not found, so please crop it');
  if (s.reduced) list.push('Made smaller, because the phone ran out of memory');
  return list;
}

function byIdDesc(a, b) {
  if (b.id > a.id) return 1;
  if (b.id < a.id) return -1;
  return 0;
}

function sameQuad(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Keeps scans in IndexedDB and merges them one after another, so the next print can be
 * photographed immediately. Unfinished work continues when the page is opened again.
 */
export class ScanStore {
  #db;
  #merge;
  #onChange;
  #keepOriginals;
  #scans = [];
  #queue = [];
  #draining = false;
  #idleResolvers = [];
  #pruneChain = Promise.resolve();

  constructor({ db, merge, onChange = () => {}, keepOriginals = 30 }) {
    this.#db = db;
    this.#merge = merge;
    this.#onChange = onChange;
    this.#keepOriginals = keepOriginals;
  }

  /** Newest first. */
  get scans() {
    return this.#scans.slice();
  }

  async open() {
    const records = await this.#db.all();
    const knownIds = new Set();
    const loaded = [];
    for (const rec of records) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      if (typeof rec.id !== 'string' || !rec.id) continue;
      knownIds.add(rec.id);
      let scan = readScan(rec);
      if (scan.status === Status.WORKING && scan.attempts >= 2) {
        scan = {
          ...scan,
          status: Status.FAILED,
          error: 'The phone closed the page while merging. The photos are kept.',
        };
        try {
          await this.#db.putScan(scan);
        } catch {
          // Keep going even if persisting the failure fails.
        }
      }
      loaded.push(scan);
    }
    loaded.sort(byIdDesc);
    this.#scans = loaded;
    this.#notify();

    // Remove leftover photos from abandoned captures older than one hour.
    try {
      if (typeof this.#db.photoIds === 'function') {
        const cutoff = newId(new Date(Date.now() - 60 * 60 * 1000));
        const ids = await this.#db.photoIds();
        for (const id of ids) {
          if (!knownIds.has(id) && id < cutoff) {
            await this.#db.deletePhotos(id);
          }
        }
      }
    } catch {
      // Cleanup failure must not stop open().
    }

    // Re-queue unfinished work oldest first.
    const unfinished = loaded
      .filter((s) => s.status === Status.QUEUED || s.status === Status.WORKING)
      .reverse();
    for (const s of unfinished) {
      this.#enqueue(s.id);
    }
  }

  async addPhoto(id, index, blob) {
    await this.#db.putPhoto(id, index, blob);
  }

  async discard(id) {
    const had = this.#find(id) !== undefined;
    if (had) {
      this.#scans = this.#scans.filter((s) => s.id !== id);
      this.#notify();
    }
    await this.#db.deleteScan(id);
  }

  async submit(scan) {
    const s = makeScan(scan);
    await this.#db.putScan(s);
    this.#scans = [s, ...this.#scans.filter((x) => x.id !== s.id)].sort(byIdDesc);
    this.#notify();
    this.#enqueue(s.id);
    this.#schedulePrune();
  }

  /** Crops or rotates again from the original shots. */
  async redo(id, change) {
    const current = this.#find(id);
    if (!current || !current.editable) return;
    await this.#edit(id, (s) => ({
      ...s,
      ...change(s),
      status: Status.QUEUED,
      error: null,
      attempts: 0,
      reduced: false,
    }));
    this.#enqueue(id);
  }

  async remove(id) {
    if (!this.#find(id)) return;
    this.#scans = this.#scans.filter((s) => s.id !== id);
    this.#notify();
    await this.#db.deleteScan(id);
  }

  idle() {
    if (!this.#draining && this.#queue.length === 0) {
      return this.#pruneChain;
    }
    return new Promise((resolve) => {
      this.#idleResolvers.push(resolve);
    });
  }

  #find(id) {
    return this.#scans.find((s) => s.id === id);
  }

  #notify() {
    this.#onChange(this.scans);
  }

  async #edit(id, change) {
    let updated = null;
    this.#scans = this.#scans.map((s) => {
      if (s.id !== id) return s;
      updated = change(s);
      return updated;
    });
    if (!updated) return null;
    this.#notify();
    await this.#db.putScan(updated);
    return updated;
  }

  #enqueue(id) {
    if (!this.#queue.includes(id)) {
      this.#queue.push(id);
    }
    if (!this.#draining) {
      this.#drain();
    }
  }

  async #drain() {
    this.#draining = true;
    try {
      while (this.#queue.length > 0) {
        const id = this.#queue.shift();
        try {
          await this.#process(id);
        } catch (err) {
          await this.#fail(id, err);
        }
      }
      await this.#pruneChain;
    } finally {
      this.#draining = false;
      const resolvers = this.#idleResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
  }

  async #fail(id, err) {
    if (!this.#find(id)) return;
    const error = err instanceof Error ? (err.message || String(err)) : String(err);
    try {
      await this.#edit(id, (s) => ({ ...s, status: Status.FAILED, error, attempts: 0 }));
    } catch {
      // Storage may be full; keep draining the queue.
    }
  }

  async #process(id) {
    const scan = this.#find(id);
    if (!scan) return;
    if (scan.status !== Status.QUEUED && scan.status !== Status.WORKING) return; // Queued twice.

    // Shrink photos after a browser crash so the retry fits in memory.
    const maxSide = scan.attempts > 0 ? 2800 : 0;
    await this.#edit(id, (s) => ({ ...s, status: Status.WORKING, attempts: s.attempts + 1 }));
    const start = performance.now();
    const photos = await this.#db.photos(id);
    if (!this.#find(id)) {
      await this.#db.deleteScan(id);
      return;
    }
    if (photos.length === 0) {
      throw new Error('The photos are missing');
    }

    const r = await this.#merge(maxSide > 0 ? { ...scan, maxSide } : scan, photos);
    if (!this.#find(id)) { // Deleted meanwhile.
      await this.#db.deleteScan(id);
      return;
    }

    // Store the new result before updating the scan, so an older result stays on failure.
    await this.#db.putResult(id, { result: r.result, debug: r.debug });

    if (!this.#find(id)) {
      await this.#db.deleteScan(id);
      return;
    }

    let changed = false;
    const updated = await this.#edit(id, (s) => {
      changed = !sameQuad(s.quad, scan.quad) || s.turns !== scan.turns || s.mono !== scan.mono;
      return {
        ...s,
        status: changed ? Status.QUEUED : Status.DONE,
        error: null,
        attempts: 0,
        reduced: maxSide > 0,
        width: r.width,
        height: r.height,
        merged: r.merged,
        outlineFound: Boolean(r.outlineFound),
        repaired: r.repaired,
        sharpness: r.sharpness,
        match: scan.shots > 1 ? r.match : 0,
        glareLeft: r.glareLeft,
        scale: r.scale,
        usedQuad: r.usedQuad ?? null,
        seconds: (performance.now() - start) / 1000,
        revision: s.revision + 1,
      };
    });
    if (!updated) return;

    if (changed) {
      this.#enqueue(id);
    } else {
      this.#schedulePrune();
    }
  }

  #schedulePrune() {
    this.#pruneChain = this.#pruneChain.then(() => this.#prune()).catch(() => {});
  }

  /** Original shots take a lot of space. Keep them for recent scans only. */
  async #prune() {
    const victims = this.#scans
      .slice(this.#keepOriginals)
      .filter((s) => s.editable && s.status === Status.DONE);
    for (const s of victims) {
      const cur = this.#find(s.id);
      if (!cur || !cur.editable || cur.status !== Status.DONE) continue;
      await this.#edit(s.id, (c) => ({ ...c, editable: false }));
      await this.#db.deletePhotos(s.id);
    }
  }
}
