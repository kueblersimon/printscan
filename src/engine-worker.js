import createScanModule from '../dist/scan.mjs';
import { createCore } from './engine-core.js';

const SPILL_NAMES = [
  'printscan-spill-0.bin',
  'printscan-spill-1.bin',
  'printscan-spill-2.bin',
  'printscan-spill-3.bin',
];
const BLOCK_SIZE = 1024 * 1024;

let core = null;
let queue = Promise.resolve();

function readBlobSync(blob) {
  const reader = new FileReaderSync();
  return new Uint8Array(reader.readAsArrayBuffer(blob));
}

function createMemorySpill() {
  const blocks = [];
  return {
    write(offset, bytes) {
      let pos = 0;
      while (pos < bytes.length) {
        const at = offset + pos;
        const idx = Math.floor(at / BLOCK_SIZE);
        const inBlock = at - idx * BLOCK_SIZE;
        const take = Math.min(bytes.length - pos, BLOCK_SIZE - inBlock);
        let block = blocks[idx];
        if (!block) {
          block = new Uint8Array(BLOCK_SIZE);
          blocks[idx] = block;
        }
        block.set(bytes.subarray(pos, pos + take), inBlock);
        pos += take;
      }
    },
    read(offset, bytes) {
      let pos = 0;
      while (pos < bytes.length) {
        const at = offset + pos;
        const idx = Math.floor(at / BLOCK_SIZE);
        const inBlock = at - idx * BLOCK_SIZE;
        const take = Math.min(bytes.length - pos, BLOCK_SIZE - inBlock);
        const block = blocks[idx];
        if (!block) {
          bytes.fill(0, pos, pos + take);
        } else {
          bytes.set(block.subarray(inBlock, inBlock + take), pos);
        }
        pos += take;
      }
    },
    async close() {
      blocks.length = 0;
    },
  };
}

// Fixed names avoid root.entries(), which older Safari versions do not support.
async function cleanOldSpills(root) {
  if (!root) return;
  for (const name of SPILL_NAMES) {
    try {
      await root.removeEntry(name);
    } catch {
      // Missing, locked by another active page, or restricted context.
    }
  }
}

async function openSpill() {
  try {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      return createMemorySpill();
    }
    const root = await navigator.storage.getDirectory();
    await cleanOldSpills(root);

    for (const name of SPILL_NAMES) {
      let fileHandle;
      try {
        fileHandle = await root.getFileHandle(name, { create: true });
      } catch {
        continue;
      }
      if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        try {
          await root.removeEntry(name);
        } catch {
          // Best-effort cleanup.
        }
        return createMemorySpill();
      }
      let handle;
      try {
        handle = await fileHandle.createSyncAccessHandle();
      } catch {
        // Locked by another active page; try the next slot.
        continue;
      }
      return {
        write(offset, bytes) {
          let written = 0;
          while (written < bytes.length) {
            const n = handle.write(bytes.subarray(written), { at: offset + written });
            if (n <= 0) throw new Error('Failed to write spill file');
            written += n;
          }
        },
        read(offset, bytes) {
          let read = 0;
          while (read < bytes.length) {
            const n = handle.read(bytes.subarray(read), { at: offset + read });
            if (n <= 0) throw new Error('Failed to read spill file');
            read += n;
          }
        },
        async close() {
          try {
            handle.close();
          } catch {
            // Ignore close errors during teardown.
          }
          try {
            await root.removeEntry(name);
          } catch {
            // Ignore cleanup errors.
          }
        },
      };
    }
    return createMemorySpill();
  } catch {
    return createMemorySpill();
  }
}

async function initWorker({ wasmModule, cleanSpills }) {
  let rejectInstantiate;
  const instantiateFailed = new Promise((_, reject) => {
    rejectInstantiate = reject;
  });
  const mod = await Promise.race([
    createScanModule({
      instantiateWasm(imports, receiveInstance) {
        WebAssembly.instantiate(wasmModule, imports).then(
          (instance) => receiveInstance(instance, wasmModule),
          (err) => rejectInstantiate(err),
        );
        return {};
      },
    }),
    instantiateFailed,
  ]);
  core = createCore(mod);
  if (cleanSpills && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    try {
      const root = await navigator.storage.getDirectory();
      await cleanOldSpills(root);
    } catch {
      // Private browsing mode or storage unavailable.
    }
  }
}

async function runMerge({ scan, photos }) {
  const spill = await openSpill();
  try {
    const r = core.merge(scan, photos.length, (i) => readBlobSync(photos[i]), spill);
    return {
      result: new Blob([r.jpeg], { type: 'image/jpeg' }),
      debug: null,
      width: r.width,
      height: r.height,
      merged: r.merged,
      outlineFound: r.outlineFound,
      repaired: r.repaired,
      sharpness: r.sharpness,
      match: r.match,
      glareLeft: r.glareLeft,
      scale: r.scale,
      usedQuad: r.usedQuad,
    };
  } finally {
    await spill.close();
  }
}

async function dispatch(msg) {
  const { type } = msg;
  if (type === 'init') {
    await initWorker(msg);
    return null;
  }
  if (!core) {
    throw new Error('Engine worker is not initialized');
  }
  switch (type) {
    case 'detect':
      return core.detect(msg.frame);
    case 'setReference':
      core.setReference(msg.frame);
      return null;
    case 'track':
      return core.track(msg.frame);
    case 'liveStart':
      core.liveStart(msg.quad, msg.focal, msg.seconds);
      return null;
    case 'liveTrack':
      return core.liveTrack(msg.frame, msg.seconds, msg.exposure);
    case 'livePhoto':
      return core.livePhoto();
    case 'liveDrop':
      core.liveDrop(msg.n);
      return null;
    case 'inspect':
      return core.inspect(readBlobSync(msg.blob), msg.quad);
    case 'merge':
      return await runMerge(msg);
    default:
      throw new Error(`Unknown engine message: ${type}`);
  }
}

self.onmessage = (event) => {
  const msg = event.data;
  queue = queue.then(async () => {
    try {
      const result = await dispatch(msg);
      self.postMessage({ id: msg.id, result });
    } catch (err) {
      const message = err instanceof Error ? (err.message || String(err)) : String(err);
      self.postMessage({ id: msg.id, error: message });
    }
  });
};
