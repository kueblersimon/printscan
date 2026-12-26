const WORKER_URL = new URL('./engine-worker.js', import.meta.url);
const WASM_URL = new URL('../dist/scan.wasm', import.meta.url);

async function compileWasm() {
  const response = await fetch(WASM_URL);
  if (!response.ok) {
    throw new Error(`Could not load scan engine (${response.status})`);
  }
  const type = response.headers.get('content-type') || '';
  if (typeof WebAssembly.compileStreaming === 'function' && type.includes('application/wasm')) {
    return WebAssembly.compileStreaming(response);
  }
  const bytes = await response.arrayBuffer();
  return WebAssembly.compile(bytes);
}

function frameTransfer(frame) {
  if (!frame || !frame.data || !frame.data.buffer || frame.data.buffer.byteLength === 0) {
    throw new Error('Invalid or detached frame buffer');
  }
  return [frame.data.buffer];
}

class WorkerSlot {
  #wasmModule;
  #cleanSpills;
  #worker = null;
  #ready = null;
  #nextId = 1;
  #pending = new Map();

  constructor(wasmModule, { cleanSpills = false } = {}) {
    this.#wasmModule = wasmModule;
    this.#cleanSpills = cleanSpills;
  }

  async ensureStarted() {
    if (!this.#worker) {
      this.#start();
    }
    await this.#ready;
  }

  async call(type, payload = {}, transfer = []) {
    await this.ensureStarted();
    return this.#send(type, payload, transfer);
  }

  terminate(reason = 'Engine worker was stopped') {
    this.#failAll(new Error(reason));
  }

  #start() {
    let worker;
    try {
      worker = new Worker(WORKER_URL, { type: 'module' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not start engine worker: ${msg}`);
    }
    this.#worker = worker;

    worker.onmessage = (event) => {
      const { id, result, error } = event.data || {};
      const entry = this.#pending.get(id);
      if (!entry) return;
      this.#pending.delete(id);
      if (error !== undefined) {
        entry.reject(new Error(error));
      } else {
        entry.resolve(result);
      }
    };

    worker.onerror = (event) => {
      const detail = event && event.message ? `: ${event.message}` : '';
      this.#failAll(new Error(`Engine worker failed${detail}`));
    };

    worker.onmessageerror = () => {
      this.#failAll(new Error('Engine worker returned an unreadable message'));
    };

    this.#ready = this.#send('init', {
      wasmModule: this.#wasmModule,
      cleanSpills: this.#cleanSpills,
    }).catch((err) => {
      this.#failAll(err);
      throw err;
    });
  }

  #send(type, payload, transfer = []) {
    if (!this.#worker) {
      return Promise.reject(new Error('Engine worker is not running'));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.#worker.postMessage({ id, type, ...payload }, transfer);
      } catch (err) {
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  #failAll(err) {
    const worker = this.#worker;
    this.#worker = null;
    this.#ready = null;
    const entries = Array.from(this.#pending.values());
    this.#pending.clear();
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // Ignore termination errors.
      }
    }
    for (const entry of entries) {
      entry.reject(err);
    }
  }
}

export async function createEngine() {
  const wasmModule = await compileWasm();
  const live = new WorkerSlot(wasmModule, { cleanSpills: true });
  const check = new WorkerSlot(wasmModule);
  await Promise.all([live.ensureStarted(), check.ensureStarted()]);

  let mergeChain = Promise.resolve();

  return {
    async detect(frame) {
      return live.call('detect', { frame }, frameTransfer(frame));
    },

    async setReference(frame) {
      await live.call('setReference', { frame }, frameTransfer(frame));
    },

    async track(frame) {
      return live.call('track', { frame }, frameTransfer(frame));
    },

    async liveStart(quad, focal, seconds) {
      await live.call('liveStart', { quad: quad ?? null, focal: focal ?? 0, seconds: seconds ?? 0 });
    },

    async liveTrack(frame, seconds, exposure = 0) {
      return live.call('liveTrack', { frame, seconds: seconds ?? 0, exposure: exposure ?? 0 }, frameTransfer(frame));
    },

    async livePhoto() {
      return live.call('livePhoto');
    },

    async liveDrop(n) {
      await live.call('liveDrop', { n });
    },

    async inspect(blob, quad = null) {
      return check.call('inspect', { blob, quad: quad ?? null });
    },

    async merge(scan, photos) {
      const run = mergeChain.then(async () => {
        const slot = new WorkerSlot(wasmModule);
        try {
          return await slot.call('merge', { scan, photos });
        } finally {
          // Each merge gets its own worker so WASM memory returns to the OS afterwards.
          slot.terminate('Merge worker finished');
        }
      });
      mergeChain = run.catch(() => {});
      return run;
    },

    close() {
      live.terminate('Engine closed');
      check.terminate('Engine closed');
    },
  };
}
