import { Cell, Guide } from './guide.js';

const BASE_QUAD = [0.16, 0.2, 0.84, 0.2, 0.84, 0.8, 0.16, 0.8];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function drawScene(ctx, w, h, offsetX, offsetY, zoom = 1) {
  ctx.save();
  // Plain contrasting dark wood table.
  const tableGrad = ctx.createLinearGradient(0, 0, w, h);
  tableGrad.addColorStop(0, '#2a211b');
  tableGrad.addColorStop(1, '#19130f');
  ctx.fillStyle = tableGrad;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
  ctx.lineWidth = 2;
  for (let y = 20; y < h; y += 36) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.bezierCurveTo(w * 0.3, y + 6, w * 0.7, y - 6, w, y + 2);
    ctx.stroke();
  }

  const scale = zoom > 1 ? 1 + (zoom - 1) * 0.25 : 1;
  ctx.translate(w / 2 + offsetX * w, h / 2 + offsetY * h);
  ctx.scale(scale, scale);
  ctx.translate(-w / 2, -h / 2);

  const px = BASE_QUAD[0] * w;
  const py = BASE_QUAD[1] * h;
  const pw = (BASE_QUAD[2] - BASE_QUAD[0]) * w;
  const ph = (BASE_QUAD[5] - BASE_QUAD[1]) * h;

  // Paper shadow and white photo border.
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
  ctx.fillRect(px + 6, py + 8, pw, ph);
  ctx.fillStyle = '#f4f1ea';
  ctx.fillRect(px, py, pw, ph);

  const m = Math.round(pw * 0.055);
  const ix = px + m;
  const iy = py + m;
  const iw = pw - 2 * m;
  const ih = ph - 2 * m;

  // Drawn landscape inside the print, no photo files.
  const sky = ctx.createLinearGradient(ix, iy, ix, iy + ih * 0.65);
  sky.addColorStop(0, '#3e7cb1');
  sky.addColorStop(1, '#dbe9f4');
  ctx.fillStyle = sky;
  ctx.fillRect(ix, iy, iw, ih * 0.65);

  ctx.fillStyle = '#ffd166';
  ctx.beginPath();
  ctx.arc(ix + iw * 0.74, iy + ih * 0.24, iw * 0.1, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#4e7a5b';
  ctx.beginPath();
  ctx.moveTo(ix, iy + ih * 0.65);
  ctx.lineTo(ix + iw * 0.34, iy + ih * 0.36);
  ctx.lineTo(ix + iw * 0.68, iy + ih * 0.65);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = '#3b6248';
  ctx.beginPath();
  ctx.moveTo(ix + iw * 0.38, iy + ih * 0.65);
  ctx.lineTo(ix + iw * 0.72, iy + ih * 0.32);
  ctx.lineTo(ix + iw, iy + ih * 0.65);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = '#6b9459';
  ctx.fillRect(ix, iy + ih * 0.63, iw, ih * 0.37);

  // Small house.
  const hx = ix + iw * 0.24;
  const hy = iy + ih * 0.62;
  ctx.fillStyle = '#ede0d4';
  ctx.fillRect(hx, hy, iw * 0.2, ih * 0.16);
  ctx.fillStyle = '#b5493a';
  ctx.beginPath();
  ctx.moveTo(hx - iw * 0.02, hy);
  ctx.lineTo(hx + iw * 0.1, hy - ih * 0.11);
  ctx.lineTo(hx + iw * 0.22, hy);
  ctx.closePath();
  ctx.fill();

  // Moving soft glare reflection across the glossy print.
  const glare = ctx.createRadialGradient(
    ix + iw * (0.45 + offsetX * 2),
    iy + ih * (0.4 + offsetY * 2),
    iw * 0.03,
    ix + iw * (0.45 + offsetX * 2),
    iy + ih * (0.4 + offsetY * 2),
    iw * 0.36,
  );
  glare.addColorStop(0, 'rgba(255, 255, 255, 0.38)');
  glare.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = glare;
  ctx.fillRect(ix, iy, iw, ih);

  ctx.restore();
}

export function createDemo() {
  const state = {
    mode: 'seeking',
    offsetX: 0,
    offsetY: 0,
    zoom: 1,
    torch: false,
    refTime: 0,
    stepStart: 0,
    targetIdx: 0,
    targets: new Guide(BASE_QUAD, 480 / 640, 0.74).targets,
    liveStartSec: 0,
    livePhotos: 0,
    lastShotSec: 0,
    dropped: new Set(),
  };

  function updateOffset(nowMs) {
    const t = nowMs / 1000;
    if (state.mode === 'seeking') {
      state.offsetX = 0.015 * Math.sin(t * 0.7);
      state.offsetY = 0.012 * Math.cos(t * 0.5);
    } else if (state.mode === 'guide') {
      const target = state.targets[Math.min(state.targetIdx, 3)];
      const goalX = 0.5 - target.x;
      const goalY = 0.5 - target.y;
      const p = Math.min(1, (nowMs - state.stepStart) / 900);
      const ease = p * p * (3 - 2 * p);
      state.offsetX = goalX * ease;
      state.offsetY = goalY * ease;
    } else if (state.mode === 'live') {
      state.offsetX = 0.06 * Math.sin(t * 1.1);
      state.offsetY = 0.06 * Math.cos(t * 0.9);
    }
  }

  let canvas = null;
  let ctx = null;
  let demoCanvas = null;
  let demoCtx = null;
  let videoEl = null;
  let rafId = 0;
  let openFlag = false;

  function renderPreview() {
    if (!openFlag || !demoCtx) return;
    updateOffset(performance.now());
    drawScene(demoCtx, demoCanvas.width, demoCanvas.height, state.offsetX, state.offsetY, state.zoom);
    rafId = requestAnimationFrame(renderPreview);
  }

  const camera = {
    get capabilities() {
      return { torch: true, zoom: { min: 1, max: 5, step: 0.1 } };
    },
    get ready() {
      return openFlag;
    },
    async open(video) {
      videoEl = video;
      if (video) {
        video.hidden = true;
        demoCanvas = video.parentElement?.querySelector('#demo-canvas') || null;
      }
      if (!demoCanvas && typeof document !== 'undefined') {
        demoCanvas = document.createElement('canvas');
      }
      if (demoCanvas) {
        demoCanvas.hidden = false;
        demoCanvas.width = 480;
        demoCanvas.height = 640;
        demoCtx = demoCanvas.getContext('2d', { willReadFrequently: true });
      }
      openFlag = true;
      renderPreview();
      return this.capabilities;
    },
    async torch(on) {
      state.torch = Boolean(on);
    },
    async zoom(z) {
      state.zoom = Math.min(5, Math.max(1, z));
    },
    frame() {
      if (!openFlag) return null;
      updateOffset(performance.now());
      if (demoCtx) {
        drawScene(demoCtx, demoCanvas.width, demoCanvas.height, state.offsetX, state.offsetY, state.zoom);
        const img = demoCtx.getImageData(0, 0, demoCanvas.width, demoCanvas.height);
        return { data: img.data, width: demoCanvas.width, height: demoCanvas.height };
      }
      return { data: new Uint8ClampedArray(480 * 640 * 4), width: 480, height: 640 };
    },
    async takePhoto() {
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.width = 960;
        canvas.height = 1280;
        ctx = canvas.getContext('2d');
      }
      drawScene(ctx, canvas.width, canvas.height, state.offsetX, state.offsetY, state.zoom);
      return new Promise((resolve, reject) => {
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode demo photo'))),
          'image/jpeg',
          0.95,
        );
      });
    },
    close() {
      openFlag = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      if (demoCanvas) demoCanvas.hidden = true;
      if (videoEl) videoEl.hidden = false;
    },
  };

  const cols = 4;
  const rows = 3;

  const engine = {
    async detect() {
      updateOffset(performance.now());
      const out = new Array(8);
      for (let i = 0; i < 4; i++) {
        out[2 * i] = BASE_QUAD[2 * i] + state.offsetX;
        out[2 * i + 1] = BASE_QUAD[2 * i + 1] + state.offsetY;
      }
      return out;
    },
    async setReference() {
      state.mode = 'guide';
      state.refTime = performance.now();
      state.stepStart = state.refTime;
      state.targetIdx = 0;
    },
    async track() {
      updateOffset(performance.now());
      return [1, 0, state.offsetX, 0, 1, state.offsetY, 0, 0, 1];
    },
    async liveStart(quad, focal, seconds) {
      state.mode = 'live';
      state.liveStartSec = seconds;
      state.lastShotSec = seconds;
      state.livePhotos = 0;
      state.dropped.clear();
    },
    async liveTrack(frame, seconds) {
      const elapsed = Math.max(0, seconds - state.liveStartSec);
      const total = cols * rows;
      const swept = Math.min(total, Math.floor((elapsed / 4.5) * total));
      const done = state.livePhotos >= 4 || elapsed >= 5.5 ? 1 : 0;
      const covered = done ? 1 : Math.min(1, swept / total);
      const capture = !done && seconds - state.lastShotSec >= 1.1 ? 1 : 0;
      if (capture) state.lastShotSec = seconds;

      const values = [1, capture ? 1 : 0, capture, done, covered, 2, cols, rows];
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const idx = y * cols + x;
          if (done || idx < swept - 1) values.push(Cell.DONE);
          else if (idx === swept - 1 || idx === swept) values.push(Cell.CLEAN_NOW);
          else if (idx === swept + 1) values.push(Cell.MISSING);
          else values.push(Cell.UNKNOWN);
        }
      }
      const left = BASE_QUAD[0] + state.offsetX;
      const top = BASE_QUAD[1] + state.offsetY;
      const w = BASE_QUAD[2] - BASE_QUAD[0];
      const h = BASE_QUAD[5] - BASE_QUAD[1];
      for (let y = 0; y <= rows; y++) {
        for (let x = 0; x <= cols; x++) {
          values.push(left + (x / cols) * w, top + (y / rows) * h);
        }
      }
      return values;
    },
    async livePhoto() {
      return state.livePhotos++;
    },
    async liveDrop(n) {
      state.dropped.add(n);
    },
    async inspect() {
      if (state.mode === 'guide') {
        state.targetIdx = Math.min(3, state.targetIdx + 1);
        state.stepStart = performance.now();
      }
      return { sharpness: 0.88, x: 0.5, y: 0.5 };
    },
    async merge(scan, photos) {
      await delay(1000);
      state.mode = 'seeking';
      return {
        result: photos[0],
        debug: null,
        width: 960,
        height: 1280,
        merged: photos.length,
        outlineFound: true,
        repaired: scan.shots > 1 ? 0.28 : 0,
        sharpness: 0.88,
        match: scan.shots > 1 ? 0.96 : 0,
        glareLeft: 0,
        scale: 1,
        usedQuad: scan.hint ?? BASE_QUAD.slice(),
      };
    },
  };

  return { camera, engine };
}
