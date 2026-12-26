import { Camera } from './camera.js';
import { openDb, keepStorage } from './db.js';
import { AutoStart, Cell, Hint, LiveMap, quadPoints } from './guide.js';
import { ScanStore, Status, problems } from './scans.js';
import { Phase, Session } from './session.js';

// Shown in the report. Raise it with every published change.
const VERSION = '1.4.2 web 3';
const ACCENT = '#F2C14E';
const FOUND = '#5BD99A';
const SETTINGS_KEY = 'printscan.settings';

const isDemo = new URLSearchParams(location.search).has('demo');

function $(id) {
  return document.getElementById(id);
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveSettings(s) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // Storage may be disabled in private mode.
  }
}

function lensLabel(z) {
  return `${z}x`;
}

function turnedPt(p, turns) {
  const t = ((turns % 4) + 4) % 4;
  if (t === 1) return { x: 1 - p.y, y: p.x };
  if (t === 2) return { x: 1 - p.x, y: 1 - p.y };
  if (t === 3) return { x: p.y, y: 1 - p.x };
  return { x: p.x, y: p.y };
}

function outcome(s) {
  const wrong = problems(s);
  if (s.status === Status.FAILED) {
    return { text: 'Scan failed. Please scan this print again', warn: true };
  }
  if (wrong.length > 0) {
    return { text: `${wrong[0]}. Tap to check, or scan it again`, warn: true };
  }
  return { text: `Good scan, ${((s.width * s.height) / 1e6).toFixed(1)} MP`, warn: false };
}

function describe(s) {
  switch (s.status) {
    case Status.QUEUED:
      return 'Waiting';
    case Status.WORKING:
      return `Merging ${s.shots} shots`;
    case Status.FAILED:
      return `Failed: ${s.error || 'Unknown error'}`;
    case Status.DONE: {
      const mp = ((s.width * s.height) / 1e6).toFixed(1);
      let first = `${s.width} x ${s.height} (${mp} MP)`;
      if (s.shots > 1) {
        first += `, ${s.merged} of ${s.shots} shots merged, glare repaired on ${Math.round(s.repaired * 100)}%`;
      }
      first += `, ${s.seconds.toFixed(1)} s`;
      const lines = [first];
      if (s.lens) lines.push(s.lens);
      const metrics = [];
      if (s.sharpness > 0) metrics.push(`Sharpness ${Math.round(s.sharpness * 100)}`);
      if (s.match > 0) metrics.push(`alignment ${Math.round(s.match * 100)}`);
      if (s.glareLeft > 0) metrics.push(`glare left on ${(s.glareLeft * 100).toFixed(1)}%`);
      if (metrics.length > 0) lines.push(metrics.join(', '));
      if (s.scale > 1.01) lines.push(`${s.scale.toFixed(1)}x finer thanks to closer shots`);
      return lines.join('\n');
    }
    default:
      return '';
  }
}

function loadImage(blob) {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode image'));
    };
    img.src = url;
  });
}

async function resolveEngine() {
  if (isDemo) {
    const { createDemo } = await import('./demo.js');
    return createDemo();
  }
  try {
    const mod = await import('./engine.js');
    const engine = mod.createEngine ? await mod.createEngine() : mod.engine ?? mod;
    return { camera: null, engine };
  } catch {
    return { camera: null, engine: null };
  }
}

async function boot() {
  const screens = {
    camera: $('screen-camera'),
    list: $('screen-list'),
    scan: $('screen-scan'),
    crop: $('screen-crop'),
    info: $('screen-info'),
  };

  let activeScreen = 'camera';
  let activeScanId = null;
  let scans = [];
  let session = null;
  let camera = null;
  let loopRunning = false;
  let lastMarkN = 0;
  let markTimer = 0;
  let outcomeTimer = 0;
  let knownFinished = new Set();
  let outcomeScanId = null;

  const urlCache = new Map();

  function resultKey(s) {
    return `${s.id}:${s.revision}`;
  }

  async function getResultUrl(db, scan) {
    const key = resultKey(scan);
    const cached = urlCache.get(key);
    if (cached) return cached;
    const rec = await db.result(scan.id);
    if (!rec?.result) return null;
    const url = URL.createObjectURL(rec.result);
    urlCache.set(key, url);
    return url;
  }

  function pruneUrls(currentScans) {
    const valid = new Set(currentScans.filter((s) => s.revision > 0).map(resultKey));
    for (const [key, url] of urlCache) {
      if (!valid.has(key)) {
        URL.revokeObjectURL(url);
        urlCache.delete(key);
      }
    }
  }

  let lastPreviewW = 0;
  let lastPreviewH = 0;

  function previewAspectRatio() {
    const video = $('preview-video');
    if (video && !video.hidden && video.videoWidth > 0 && video.videoHeight > 0) {
      return video.videoWidth / video.videoHeight;
    }
    const demo = $('demo-canvas');
    if (demo && !demo.hidden && demo.width > 0 && demo.height > 0) {
      return demo.width / demo.height;
    }
    return 3 / 4;
  }

  function fitPreview() {
    const screen = screens.camera;
    const stage = screen?.querySelector('.preview-stage');
    if (!screen || !stage || screen.hidden) return;
    const style = getComputedStyle(screen);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const topH = screen.querySelector('.top-bar')?.offsetHeight || 0;
    const midH = screen.querySelector('.mid-controls')?.offsetHeight || 0;
    const botH = screen.querySelector('.bottom-bar')?.offsetHeight || 0;
    const availW = screen.clientWidth - padX;
    const availH = screen.clientHeight - padY - topH - midH - botH;
    if (availW <= 0 || availH <= 0) return;

    const ratio = previewAspectRatio();
    const w = Math.max(1, Math.floor(availW / availH > ratio ? availH * ratio : availW));
    const h = Math.max(1, Math.floor(availW / availH > ratio ? availH : availW / ratio));
    if (w !== lastPreviewW || h !== lastPreviewH) {
      lastPreviewW = w;
      lastPreviewH = h;
      stage.style.width = `${w}px`;
      stage.style.height = `${h}px`;
      stage.style.maxHeight = 'none';
      stage.style.aspectRatio = 'auto';
    }
  }

  function showScreen(name) {
    activeScreen = name;
    for (const [k, el] of Object.entries(screens)) {
      el.hidden = k !== name;
    }
    if (name === 'camera') {
      fitPreview();
      if (session) renderCamera();
    }
  }

  const db = await openDb(isDemo ? 'printscan-demo' : 'printscan');
  keepStorage();

  const loaded = await resolveEngine();
  const engine = loaded.engine;
  camera = loaded.camera || new Camera({
    onReopen: () => {
      session?.syncCamera();
      startLoop();
    },
    onError: (err) => {
      stopLoop();
      session?.setReady(false);
      showStartGate(err?.message || 'Camera error', true);
    },
  });

  const store = new ScanStore({
    db,
    merge: (scan, photos) => {
      if (!engine) return Promise.reject(new Error('The scan engine is missing'));
      return engine.merge(scan, photos);
    },
    onChange: (next) => {
      scans = next;
      pruneUrls(next);
      checkOutcome(next);
      renderScansWidgets();
      if (activeScreen === 'list') renderList();
      if (activeScreen === 'scan') renderScanView();
    },
  });

  await store.open();
  knownFinished = new Set(
    store.scans.filter((s) => s.status === Status.DONE || s.status === Status.FAILED).map(resultKey),
  );

  session = new Session({
    camera,
    engine: engine || {},
    store,
    settings: loadSettings(),
    onChange: () => {
      saveSettings(session.settings);
      renderCamera();
    },
  });

  const startGate = $('start-gate');
  const startMsg = $('start-message');
  const btnStart = $('btn-start');

  function showStartGate(text, isError = false) {
    startGate.hidden = false;
    startMsg.textContent = text;
    startMsg.classList.toggle('error', isError);
    btnStart.disabled = false;
  }

  if (!isDemo && !engine) {
    showStartGate('The scan engine is missing', true);
    btnStart.hidden = true;
  } else if (!isDemo && typeof window !== 'undefined' && window.isSecureContext === false) {
    showStartGate('This page needs HTTPS to use the camera.', true);
    btnStart.hidden = true;
  } else if (isDemo) {
    btnStart.textContent = 'Start demo';
  }

  function syncPreviewLayout() {
    fitPreview();
    if (session) drawOverlay(session.ui);
  }

  const videoEl = $('preview-video');
  videoEl.addEventListener('loadedmetadata', syncPreviewLayout);
  videoEl.addEventListener('resize', syncPreviewLayout);
  window.addEventListener('resize', syncPreviewLayout);
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(syncPreviewLayout).observe(screens.camera);
  }

  async function startCamera() {
    btnStart.disabled = true;
    try {
      await camera.open($('preview-video'));
      startGate.hidden = true;
      session.syncCamera();
      renderCamera();
      startLoop();
    } catch (err) {
      showStartGate(err?.message || 'The camera could not be opened.', true);
    }
  }

  /** Slowest and usual time for one preview frame, in ms. */
  const stepTimes = [];

  function report() {
    const t = stepTimes.slice().sort((a, b) => a - b);
    const last = scans[0];
    return [
      `PrintScan for the browser ${VERSION}`,
      navigator.userAgent,
      `Home Screen ${navigator.standalone}, window ${window.innerWidth}x${window.innerHeight}`,
      `Settings ${JSON.stringify(session.settings)}`,
      `Can ${JSON.stringify(camera.capabilities)}`,
      `Camera ${JSON.stringify(camera.settings ?? null, (k, v) => (/Id$/.test(k) ? undefined : v))}`,
      `Frames ${t.length}: usual ${Math.round(t[t.length >> 1] ?? 0)} ms, slowest ${Math.round(t[t.length - 1] ?? 0)} ms`,
      last ? `Last scan ${last.status} ${last.width}x${last.height}, ${last.merged} of ${last.shots}, ${last.lens}, ${last.error ?? 'no error'}` : 'No scans',
      ...(camera.events ?? []),
    ].join('\n');
  }

  function stopLoop() {
    loopRunning = false;
  }

  function startLoop() {
    if (loopRunning) return;
    loopRunning = true;
    (async () => {
      while (loopRunning) {
        if (activeScreen === 'camera') {
          const start = performance.now();
          await session.step();
          stepTimes.push(performance.now() - start);
          if (stepTimes.length > 200) stepTimes.shift();
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    })();
  }

  btnStart.addEventListener('click', startCamera);

  $('toggle-glare').addEventListener('click', () => {
    session.change((s) => ({ ...s, removeGlare: !s.removeGlare }));
  });
  $('toggle-auto').addEventListener('click', () => {
    session.change((s) => ({ ...s, auto: !s.auto }));
  });
  $('toggle-torch').addEventListener('click', () => {
    session.change((s) => ({ ...s, torch: !s.torch }));
  });
  $('toggle-live').addEventListener('click', () => {
    session.change((s) => ({ ...s, live: !s.live }));
  });
  $('toggle-mono').addEventListener('click', () => {
    session.change((s) => ({ ...s, mono: !s.mono }));
  });
  $('btn-top').addEventListener('click', () => {
    session.change((s) => ({ ...s, top: (s.top + 1) % 4 }));
  });
  $('btn-shutter').addEventListener('click', () => {
    session.shutter();
  });
  $('btn-cancel').addEventListener('click', () => {
    session.cancel();
  });
  $('btn-finish').addEventListener('click', () => {
    session.finish();
  });

  $('btn-info').addEventListener('click', () => {
    $('report-text').textContent = report();
    showScreen('info');
  });
  $('btn-report').addEventListener('click', async () => {
    const text = report();
    try {
      if (navigator.share) await navigator.share({ text });
      else await navigator.clipboard.writeText(text);
    } catch {
      // Closed by the user. The text can still be selected.
    }
  });
  $('btn-info-close').addEventListener('click', () => showScreen('camera'));

  $('btn-scans').addEventListener('click', () => {
    showScreen('list');
    renderList();
  });
  $('btn-list-back').addEventListener('click', () => showScreen('camera'));

  $('outcome-banner').addEventListener('click', () => {
    if (!outcomeScanId) return;
    openScan(outcomeScanId);
  });

  function renderCamera() {
    const ui = session.ui;
    const s = session.settings;
    const busy = ui.phase === Phase.GUIDING || ui.phase === Phase.SHOT || ui.phase === Phase.FIRST_SHOT;

    $('toggle-glare').classList.toggle('active', s.removeGlare);
    $('toggle-glare').disabled = busy;
    $('toggle-auto').classList.toggle('active', s.auto);
    $('toggle-auto').disabled = busy;
    $('toggle-torch').hidden = !camera.capabilities?.torch;
    $('toggle-torch').classList.toggle('active', s.torch);
    $('toggle-torch').disabled = busy;
    $('btn-info').disabled = busy;

    $('busy-controls').hidden = !busy;
    $('idle-controls').hidden = busy;
    $('btn-finish').disabled = !(ui.phase === Phase.GUIDING && (ui.shots > 1 || Boolean(ui.message)));

    $('toggle-live').classList.toggle('active', s.live);
    $('toggle-live').disabled = !s.removeGlare;
    $('toggle-mono').classList.toggle('active', s.mono);

    const zoomRow = $('zoom-row');
    zoomRow.hidden = ui.zooms.length <= 1;
    if (ui.zooms.length > 1) {
      zoomRow.replaceChildren(
        ...ui.zooms.map((z) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `chip${s.zoom === z ? ' active' : ''}`;
          b.textContent = lensLabel(z);
          b.addEventListener('click', () => session.change((cur) => ({ ...cur, zoom: z })));
          return b;
        }),
      );
    }

    const statusText = ui.message || ui.text;
    const pill = $('status-pill');
    pill.textContent = statusText;
    pill.hidden = !statusText || !startGate.hidden;

    const liveStatus = $('live-status');
    const dotsRow = $('progress-dots');
    if (ui.map) {
      liveStatus.hidden = false;
      liveStatus.textContent = `${Math.round(ui.map.covered * 100)}% recorded, ${ui.shots} photos`;
      dotsRow.hidden = true;
    } else if (busy && s.removeGlare && !s.live) {
      liveStatus.hidden = true;
      dotsRow.hidden = false;
      const dots = dotsRow.children;
      for (let i = 0; i < dots.length; i++) {
        dots[i].classList.toggle('done', i < ui.shots);
      }
    } else {
      liveStatus.hidden = true;
      dotsRow.hidden = true;
    }

    if (ui.mark.n !== lastMarkN) {
      lastMarkN = ui.mark.n;
      const cm = $('checkmark');
      const label = $('checkmark-label');
      cm.hidden = false;
      cm.classList.toggle('complete', ui.mark.complete);
      label.hidden = !ui.mark.complete;
      clearTimeout(markTimer);
      markTimer = setTimeout(() => {
        cm.hidden = true;
      }, ui.mark.complete ? 1400 : 550);
    }

    $('btn-scans').disabled = busy;
    $('btn-top').disabled = busy;
    const shutter = $('btn-shutter');
    shutter.disabled = !ui.ready;
    shutter.classList.toggle('busy', ui.phase === Phase.FIRST_SHOT || ui.phase === Phase.SHOT);

    const arrow = $('top-arrow');
    arrow.className = `top-arrow rot-${((s.top % 4) + 4) % 4}`;

    $('outcome-banner').hidden = $('outcome-banner').hidden || busy;
    fitPreview();
    drawOverlay(ui);
  }

  function drawOverlay(ui) {
    const canvas = $('overlay-canvas');
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.max(1, Math.round(rect.width * dpr));
    const ch = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);

    const at = (p) => ({ x: p.x * cw, y: p.y * ch });
    const seeking =
      ui.phase === Phase.SEEKING || ui.phase === Phase.WAIT_FOR_NEXT || ui.phase === Phase.FIRST_SHOT;

    if (ui.quad && seeking) {
      const pts = quadPoints(ui.quad).map(at);
      const framed = AutoStart.framed(ui.quad);
      const color = framed ? FOUND : '#FFFFFF';
      ctx.save();
      ctx.beginPath();
      pts.forEach((o, i) => (i === 0 ? ctx.moveTo(o.x, o.y) : ctx.lineTo(o.x, o.y)));
      ctx.closePath();
      ctx.fillStyle = framed ? 'rgba(91, 217, 154, 0.15)' : 'rgba(255, 255, 255, 0.15)';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 4 * dpr;
      ctx.stroke();
      ctx.fillStyle = color;
      for (const o of pts) {
        ctx.beginPath();
        ctx.arc(o.x, o.y, 7 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    if (ui.map) {
      if (ui.map.tracked) drawLiveMap(ctx, ui.map, at);
    } else if (ui.phase === Phase.GUIDING || ui.phase === Phase.SHOT) {
      const aligned = ui.phase === Phase.SHOT || ui.hint === Hint.HOLD_STILL;
      const color = aligned ? ACCENT : '#FFFFFF';
      const cx = cw / 2;
      const cy = ch / 2;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 4 * dpr;
      ctx.beginPath();
      ctx.arc(cx, cy, 30 * dpr, 0, Math.PI * 2);
      ctx.stroke();
      if (ui.dot) {
        const o = at(ui.dot);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
        ctx.lineWidth = 2 * dpr;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(o.x, o.y);
        ctx.stroke();

        ctx.fillStyle = 'rgba(0, 0, 0, 0.4)';
        ctx.beginPath();
        ctx.arc(o.x, o.y, 19 * dpr, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(o.x, o.y, 16 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  function drawLiveMap(ctx, map, at) {
    const corners = [];
    for (let y = 0; y <= map.rows; y++) {
      const row = [];
      for (let x = 0; x <= map.cols; x++) {
        row.push(at(map.corner(x, y)));
      }
      corners.push(row);
    }
    const styles = new Map([
      [Cell.UNKNOWN, 'rgba(255, 255, 255, 0.22)'],
      [Cell.DONE, 'rgba(31, 199, 118, 0.34)'],
      [Cell.MISSING, 'rgba(255, 59, 48, 0.50)'],
      [Cell.CLEAN_NOW, 'rgba(255, 194, 26, 0.50)'],
    ]);
    for (const [cellType, fill] of styles) {
      ctx.fillStyle = fill;
      ctx.beginPath();
      for (let y = 0; y < map.rows; y++) {
        for (let x = 0; x < map.cols; x++) {
          if (map.cell(x, y) !== cellType) continue;
          const a = corners[y][x];
          const b = corners[y][x + 1];
          const c = corners[y + 1][x + 1];
          const d = corners[y + 1][x];
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.lineTo(c.x, c.y);
          ctx.lineTo(d.x, d.y);
          ctx.closePath();
        }
      }
      ctx.fill();
    }
  }

  async function renderScansWidgets() {
    const newest = scans.find((s) => s.status === Status.DONE);
    const waiting = scans.filter((s) => s.status === Status.QUEUED || s.status === Status.WORKING).length;
    const thumb = $('scans-thumb');
    const label = $('scans-label');
    const badge = $('scans-badge');

    if (newest) {
      const url = await getResultUrl(db, newest);
      if (url) {
        thumb.src = url;
        thumb.hidden = false;
        label.hidden = true;
      }
    } else {
      thumb.hidden = true;
      label.hidden = waiting > 0;
    }
    badge.hidden = waiting === 0;
    if (waiting > 0) badge.textContent = String(waiting);
  }

  async function checkOutcome(current) {
    const finished = new Set(
      current.filter((s) => s.status === Status.DONE || s.status === Status.FAILED).map(resultKey),
    );
    const fresh = current.find((s) => finished.has(resultKey(s)) && !knownFinished.has(resultKey(s)));
    knownFinished = finished;
    if (!fresh) return;

    const info = outcome(fresh);
    outcomeScanId = fresh.id;
    const banner = $('outcome-banner');
    const thumb = $('outcome-thumb');
    $('outcome-text').textContent = info.text;
    banner.classList.toggle('warn', info.warn);
    if (fresh.status === Status.DONE) {
      const url = await getResultUrl(db, fresh);
      if (url) {
        thumb.src = url;
        thumb.hidden = false;
      } else {
        thumb.hidden = true;
      }
    } else {
      thumb.hidden = true;
    }
    const ui = session?.ui;
    const busy = Boolean(
      ui && (ui.phase === Phase.GUIDING || ui.phase === Phase.SHOT || ui.phase === Phase.FIRST_SHOT),
    );
    banner.hidden = busy;
    clearTimeout(outcomeTimer);
    outcomeTimer = setTimeout(() => {
      banner.hidden = true;
    }, info.warn ? 7000 : 3500);
  }

  function renderList() {
    $('list-title').textContent = `${scans.length} ${scans.length === 1 ? 'scan' : 'scans'}`;
    $('list-safari-hint').hidden = navigator.standalone !== false;
    $('list-empty').hidden = scans.length > 0;
    const grid = $('scan-grid');
    grid.replaceChildren(
      ...scans.map((s) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'scan-tile';
        btn.addEventListener('click', () => openScan(s.id));

        if (s.revision > 0) {
          const img = document.createElement('img');
          img.className = 'scan-tile-img';
          img.alt = 'Scan thumbnail';
          btn.appendChild(img);
          getResultUrl(db, s).then((url) => {
            if (url) img.src = url;
          });
        }

        if (s.status === Status.WORKING) {
          const spin = document.createElement('div');
          spin.className = 'spinner';
          btn.appendChild(spin);
        } else if (s.status === Status.QUEUED) {
          const txt = document.createElement('span');
          txt.className = 'scan-tile-state';
          txt.textContent = 'Waiting';
          btn.appendChild(txt);
        } else if (s.status === Status.FAILED) {
          const txt = document.createElement('span');
          txt.className = 'scan-tile-state failed';
          txt.textContent = 'Failed';
          btn.appendChild(txt);
        } else if (s.status === Status.DONE && problems(s).length > 0) {
          const flag = document.createElement('span');
          flag.className = 'scan-tile-check';
          flag.textContent = s.outlineFound ? 'Check' : 'Check crop';
          btn.appendChild(flag);
        }

        return btn;
      }),
    );
  }

  function openScan(id) {
    activeScanId = id;
    $('scan-image').classList.remove('zoomed');
    $('delete-dialog').hidden = true;
    showScreen('scan');
    renderScanView();
  }

  async function renderScanView() {
    const scan = scans.find((s) => s.id === activeScanId);
    if (!scan) {
      showScreen('list');
      renderList();
      return;
    }

    const img = $('scan-image');
    const spinner = $('scan-spinner');
    spinner.hidden = !(scan.status === Status.WORKING || scan.status === Status.QUEUED);
    if (scan.revision > 0) {
      const url = await getResultUrl(db, scan);
      if (url && activeScanId === scan.id) {
        img.src = url;
        img.hidden = false;
      }
    } else {
      img.hidden = true;
    }

    const wrong = problems(scan);
    const probEl = $('scan-problems');
    probEl.hidden = wrong.length === 0;
    probEl.textContent = wrong.length > 0 ? `${wrong.join('. ')}.` : '';

    $('scan-describe').textContent = describe(scan);
    $('btn-scan-share').disabled = scan.status !== Status.DONE;
    $('btn-rotate').disabled = !scan.editable;
    $('btn-crop').disabled = !scan.editable;
    $('btn-mono').disabled = !scan.editable;
    $('btn-mono').textContent = scan.mono ? 'Colour' : 'B&W';
    $('btn-redo').disabled = !(scan.editable && scan.status === Status.DONE);
    $('scan-readonly-note').hidden = scan.editable;
  }

  $('btn-scan-back').addEventListener('click', () => {
    showScreen('list');
    renderList();
  });

  $('scan-image').addEventListener('click', () => {
    $('scan-image').classList.toggle('zoomed');
  });

  $('btn-scan-share').addEventListener('click', async () => {
    const scan = scans.find((s) => s.id === activeScanId);
    if (!scan) return;
    const rec = await db.result(scan.id);
    if (!rec?.result) return;
    const file = new File([rec.result], `PrintScan_${scan.id}.jpg`, { type: 'image/jpeg' });
    if (navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
      try {
        await navigator.share({ files: [file] });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    const url = URL.createObjectURL(rec.result);
    const a = document.createElement('a');
    a.href = url;
    a.download = `PrintScan_${scan.id}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('btn-rotate').addEventListener('click', () => {
    if (!activeScanId) return;
    store.redo(activeScanId, (s) => ({
      turns: (s.turns + 1) % 4,
      quad: s.quad ?? (s.outlineFound ? s.usedQuad : null),
    }));
  });

  $('btn-mono').addEventListener('click', () => {
    if (!activeScanId) return;
    store.redo(activeScanId, (s) => ({
      mono: !s.mono,
      quad: s.quad ?? (s.outlineFound ? s.usedQuad : null),
    }));
  });

  $('btn-redo').addEventListener('click', () => {
    if (!activeScanId) return;
    store.redo(activeScanId, (s) => ({
      quad: s.quad ?? (s.outlineFound ? s.usedQuad : null),
    }));
  });

  $('btn-delete').addEventListener('click', () => {
    $('delete-dialog').hidden = false;
  });
  $('btn-delete-keep').addEventListener('click', () => {
    $('delete-dialog').hidden = true;
  });
  $('btn-delete-confirm').addEventListener('click', async () => {
    $('delete-dialog').hidden = true;
    const id = activeScanId;
    activeScanId = null;
    if (id) await store.remove(id);
    showScreen('list');
    renderList();
  });

  // Crop screen state.
  let cropCorners = [];
  let cropActive = -1;
  let cropTurns = 0;
  let cropImgCanvas = null;
  let cropLastPt = null;

  function drawCrop() {
    const canvas = $('crop-canvas');
    if (!cropImgCanvas) return;
    const ctx = canvas.getContext('2d');
    const cw = canvas.width;
    const ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(cropImgCanvas, 0, 0, cw, ch);

    const pts = cropCorners.map((p) => ({ x: p.x * cw, y: p.y * ch }));
    ctx.save();
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    pts.forEach((o, i) => (i === 0 ? ctx.moveTo(o.x, o.y) : ctx.lineTo(o.x, o.y)));
    ctx.closePath();
    ctx.stroke();

    pts.forEach((o, i) => {
      ctx.beginPath();
      ctx.arc(o.x, o.y, i === cropActive ? 7 : 13, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.stroke();
    });

    if (cropActive >= 0) {
      // Loupe in the opposite half of the picture, matching Android.
      const r = Math.min(cw, ch) * 0.17;
      const cx = cw / 2;
      const cy = pts[cropActive].y > ch / 2 ? r + 8 : ch - r - 8;
      const src = r / 3;
      const ax = cropCorners[cropActive].x * cropImgCanvas.width;
      const ay = cropCorners[cropActive].y * cropImgCanvas.height;
      const srcCanvas = src * (cropImgCanvas.width / cw);

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = '#000000';
      ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
      ctx.drawImage(
        cropImgCanvas,
        ax - srcCanvas,
        ay - srcCanvas,
        2 * srcCanvas,
        2 * srcCanvas,
        cx - r,
        cy - r,
        2 * r,
        2 * r,
      );
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - r, cy);
      ctx.lineTo(cx + r, cy);
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx, cy + r);
      ctx.stroke();
      ctx.restore();

      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  $('btn-crop').addEventListener('click', async () => {
    const scan = scans.find((s) => s.id === activeScanId);
    if (!scan) return;
    const photos = await db.photos(scan.id);
    if (photos.length === 0) return;

    const img = await loadImage(photos[0]);
    cropTurns = ((scan.turns % 4) + 4) % 4;
    const swapped = cropTurns % 2 === 1;
    const rw = swapped ? img.naturalHeight : img.naturalWidth;
    const rh = swapped ? img.naturalWidth : img.naturalHeight;
    const scale = Math.min(1, 1200 / Math.max(rw, rh));
    const cw = Math.max(1, Math.round(rw * scale));
    const ch = Math.max(1, Math.round(rh * scale));

    cropImgCanvas = document.createElement('canvas');
    cropImgCanvas.width = cw;
    cropImgCanvas.height = ch;
    const ictx = cropImgCanvas.getContext('2d');
    ictx.save();
    ictx.translate(cw / 2, ch / 2);
    ictx.rotate((cropTurns * Math.PI) / 2);
    const dw = swapped ? ch : cw;
    const dh = swapped ? cw : ch;
    ictx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
    ictx.restore();

    const canvas = $('crop-canvas');
    canvas.width = cw;
    canvas.height = ch;

    const startQuad =
      scan.quad ?? (scan.outlineFound ? scan.usedQuad : null) ?? [0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9];
    cropCorners = quadPoints(startQuad).map((p) => turnedPt(p, cropTurns));
    cropActive = -1;
    showScreen('crop');
    drawCrop();
  });

  const cropCanvas = $('crop-canvas');
  cropCanvas.addEventListener('pointerdown', (e) => {
    if (cropCorners.length !== 4) return;
    const rect = cropCanvas.getBoundingClientRect();
    const px = (e.clientX - rect.left) / rect.width;
    const py = (e.clientY - rect.top) / rect.height;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < 4; i++) {
      const d = Math.hypot(cropCorners[i].x - px, cropCorners[i].y - py);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    cropActive = best;
    cropLastPt = { x: e.clientX, y: e.clientY };
    cropCanvas.setPointerCapture(e.pointerId);
    drawCrop();
  });

  cropCanvas.addEventListener('pointermove', (e) => {
    if (cropActive < 0 || !cropLastPt) return;
    const rect = cropCanvas.getBoundingClientRect();
    const dx = e.clientX - cropLastPt.x;
    const dy = e.clientY - cropLastPt.y;
    cropLastPt = { x: e.clientX, y: e.clientY };
    // Half speed, so that a fingertip can place a corner precisely.
    const nx = Math.min(1, Math.max(0, cropCorners[cropActive].x + (0.5 * dx) / rect.width));
    const ny = Math.min(1, Math.max(0, cropCorners[cropActive].y + (0.5 * dy) / rect.height));
    cropCorners[cropActive] = { x: nx, y: ny };
    drawCrop();
  });

  function endCropDrag() {
    if (cropActive < 0) return;
    cropActive = -1;
    cropLastPt = null;
    drawCrop();
  }

  cropCanvas.addEventListener('pointerup', endCropDrag);
  cropCanvas.addEventListener('pointercancel', endCropDrag);

  $('btn-crop-cancel').addEventListener('click', () => {
    showScreen('scan');
    renderScanView();
  });

  $('btn-crop-apply').addEventListener('click', async () => {
    if (!activeScanId) return;
    const quad = cropCorners.map((p) => turnedPt(p, -cropTurns)).flatMap((p) => [p.x, p.y]);
    await store.redo(activeScanId, () => ({ quad }));
    showScreen('scan');
    renderScanView();
  });

  fitPreview();
  renderCamera();
  renderScansWidgets();
}

boot();
