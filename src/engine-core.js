const decoder = new TextDecoder();

/** Wraps an initialized Emscripten scan module with plain JS methods (no browser globals). */
export function createCore(mod) {
  if (!mod || typeof mod._scan_create !== 'function') {
    throw new Error('Invalid scan WASM module');
  }

  let session = mod._scan_create();
  if (!session) {
    throw new Error('Could not create scan session');
  }

  function readCString(ptr) {
    if (!ptr) return '';
    const u8 = mod.HEAPU8;
    let end = ptr;
    while (u8[end] !== 0) end++;
    return decoder.decode(u8.subarray(ptr, end));
  }

  function lastError(fallback = 'Scan engine error') {
    return readCString(mod._scan_last_error()) || fallback;
  }

  function alloc(bytes) {
    const ptr = mod._malloc(Math.max(1, bytes));
    if (!ptr) throw new Error('Out of WASM memory');
    return ptr;
  }

  function allocQuad(quad) {
    if (quad == null) return { ptr: 0, has: 0 };
    if (!Array.isArray(quad) && !ArrayBuffer.isView(quad)) {
      throw new Error('Quad must be an array of 8 numbers or null');
    }
    if (quad.length !== 8) {
      throw new Error('Quad must have 8 numbers');
    }
    const ptr = alloc(8 * 4);
    const base = ptr >> 2;
    const f32 = mod.HEAPF32;
    for (let i = 0; i < 8; i++) f32[base + i] = quad[i];
    return { ptr, has: 1 };
  }

  function allocFrame(frame) {
    if (!frame || !frame.data || !(frame.width > 0) || !(frame.height > 0)) {
      throw new Error('Invalid frame');
    }
    const byteLen = frame.width * frame.height * 4;
    if (frame.data.byteLength < byteLen) {
      throw new Error('Frame buffer is smaller than width * height * 4');
    }
    const ptr = alloc(byteLen);
    const src = new Uint8Array(frame.data.buffer, frame.data.byteOffset, byteLen);
    mod.HEAPU8.set(src, ptr);
    return ptr;
  }

  function ensureOpen() {
    if (!session) throw new Error('Scan session is closed');
  }

  return {
    detect(frame) {
      ensureOpen();
      let inPtr = 0;
      let outPtr = 0;
      try {
        inPtr = allocFrame(frame);
        outPtr = alloc(8 * 4);
        const rc = mod._scan_detect(inPtr, frame.width, frame.height, outPtr);
        if (rc < 0) throw new Error(lastError());
        if (rc === 0) return null;
        const base = outPtr >> 2;
        return Array.from(mod.HEAPF32.subarray(base, base + 8));
      } finally {
        if (outPtr) mod._free(outPtr);
        if (inPtr) mod._free(inPtr);
      }
    },

    setReference(frame) {
      ensureOpen();
      let inPtr = 0;
      try {
        inPtr = allocFrame(frame);
        const rc = mod._scan_set_reference(session, inPtr, frame.width, frame.height);
        if (rc < 0) throw new Error(lastError());
      } finally {
        if (inPtr) mod._free(inPtr);
      }
    },

    track(frame) {
      ensureOpen();
      let inPtr = 0;
      let outPtr = 0;
      try {
        inPtr = allocFrame(frame);
        outPtr = alloc(9 * 4);
        const rc = mod._scan_track(session, inPtr, frame.width, frame.height, outPtr);
        if (rc < 0) throw new Error(lastError());
        if (rc === 0) return null;
        const base = outPtr >> 2;
        return Array.from(mod.HEAPF32.subarray(base, base + 9));
      } finally {
        if (outPtr) mod._free(outPtr);
        if (inPtr) mod._free(inPtr);
      }
    },

    liveStart(quad, focal = 0, seconds = 0) {
      ensureOpen();
      let quadAlloc = { ptr: 0, has: 0 };
      try {
        quadAlloc = allocQuad(quad ?? null);
        const rc = mod._scan_live_start(session, quadAlloc.ptr, quadAlloc.has, focal ?? 0, seconds ?? 0);
        if (rc < 0) throw new Error(lastError());
      } finally {
        if (quadAlloc.ptr) mod._free(quadAlloc.ptr);
      }
    },

    liveTrack(frame, seconds = 0, exposure = 0) {
      ensureOpen();
      let inPtr = 0;
      let outPtrPtr = 0;
      try {
        inPtr = allocFrame(frame);
        outPtrPtr = alloc(4);
        const len = mod._scan_live_track(session, inPtr, frame.width, frame.height, seconds ?? 0, exposure ?? 0, outPtrPtr);
        if (len < 0) throw new Error(lastError());
        const outPtr = mod.HEAP32[outPtrPtr >> 2];
        const base = outPtr >> 2;
        return Array.from(mod.HEAPF32.subarray(base, base + len));
      } finally {
        if (outPtrPtr) mod._free(outPtrPtr);
        if (inPtr) mod._free(inPtr);
      }
    },

    livePhoto() {
      ensureOpen();
      const rc = mod._scan_live_photo(session);
      if (rc < 0) throw new Error(lastError());
      return rc;
    },

    liveDrop(n) {
      ensureOpen();
      const rc = mod._scan_live_drop(session, n);
      if (rc < 0) throw new Error(lastError());
    },

    inspect(bytes, quad = null) {
      ensureOpen();
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
        throw new Error('cannot read the photo');
      }
      let outPtr = 0;
      let quadAlloc = { ptr: 0, has: 0 };
      let bytesPtr = 0;
      let transferred = false;
      try {
        outPtr = alloc(3 * 4);
        quadAlloc = allocQuad(quad ?? null);
        // Allocate compressed bytes last; _scan_inspect takes ownership and frees them right after decode.
        bytesPtr = alloc(bytes.byteLength);
        mod.HEAPU8.set(bytes, bytesPtr);
        transferred = true;
        const rc = mod._scan_inspect(bytesPtr, bytes.byteLength, quadAlloc.ptr, quadAlloc.has, outPtr);
        if (rc < 0) throw new Error(lastError());
        const base = outPtr >> 2;
        const f32 = mod.HEAPF32;
        return {
          sharpness: f32[base],
          x: f32[base + 1],
          y: f32[base + 2],
        };
      } finally {
        if (!transferred && bytesPtr) mod._free(bytesPtr);
        if (quadAlloc.ptr) mod._free(quadAlloc.ptr);
        if (outPtr) mod._free(outPtr);
      }
    },

    merge(scan, count, photo, spill) {
      ensureOpen();
      if (!(count > 0)) throw new Error('no photos');
      if (typeof photo !== 'function') throw new Error('photo callback is required');
      if (!spill || typeof spill.write !== 'function' || typeof spill.read !== 'function') {
        throw new Error('spill {write, read} is required');
      }

      const opts = scan || {};
      let quadAlloc = { ptr: 0, has: 0 };
      let hintAlloc = { ptr: 0, has: 0 };
      let metaPtr = 0;
      let hasQuadPtr = 0;
      let jpegPtrPtr = 0;
      let jpegLenPtr = 0;
      let jpegPtr = 0;

      mod._scanHandlers = {
        photo,
        spillWrite: spill.write,
        spillRead: spill.read,
        error: '',
      };

      try {
        quadAlloc = allocQuad(opts.quad ?? null);
        hintAlloc = allocQuad(opts.hint ?? null);
        metaPtr = alloc(17 * 4);
        hasQuadPtr = alloc(4);
        jpegPtrPtr = alloc(4);
        jpegLenPtr = alloc(4);
        mod.HEAP32[jpegPtrPtr >> 2] = 0;
        mod.HEAP32[jpegLenPtr >> 2] = 0;

        const maxSide = Number.isFinite(opts.maxSide) && opts.maxSide > 0 ? Math.trunc(opts.maxSide) : 0;
        const rc = mod._scan_merge(
          count,
          quadAlloc.ptr,
          quadAlloc.has,
          hintAlloc.ptr,
          hintAlloc.has,
          opts.focal ?? 0,
          opts.turns ?? 0,
          opts.mono ? 1 : 0,
          maxSide,
          metaPtr,
          hasQuadPtr,
          jpegPtrPtr,
          jpegLenPtr,
        );
        if (rc < 0) throw new Error(lastError());

        const f32 = mod.HEAPF32;
        const i32 = mod.HEAP32;
        const base = metaPtr >> 2;
        const hasUsedQuad = i32[hasQuadPtr >> 2] !== 0;
        jpegPtr = i32[jpegPtrPtr >> 2];
        const jpegLen = i32[jpegLenPtr >> 2];
        const jpeg = mod.HEAPU8.slice(jpegPtr, jpegPtr + jpegLen);

        return {
          jpeg,
          width: Math.round(f32[base]),
          height: Math.round(f32[base + 1]),
          merged: Math.round(f32[base + 2]),
          outlineFound: f32[base + 3] !== 0,
          repaired: f32[base + 4],
          sharpness: f32[base + 5],
          match: f32[base + 6],
          glareLeft: f32[base + 7],
          scale: f32[base + 8],
          usedQuad: hasUsedQuad ? Array.from(f32.subarray(base + 9, base + 17)) : null,
        };
      } finally {
        mod._scanHandlers = null;
        if (jpegPtr) mod._free(jpegPtr);
        if (jpegLenPtr) mod._free(jpegLenPtr);
        if (jpegPtrPtr) mod._free(jpegPtrPtr);
        if (hasQuadPtr) mod._free(hasQuadPtr);
        if (metaPtr) mod._free(metaPtr);
        if (hintAlloc.ptr) mod._free(hintAlloc.ptr);
        if (quadAlloc.ptr) mod._free(quadAlloc.ptr);
      }
    },

    encodeJpeg(frame, quality = 95) {
      ensureOpen();
      let inPtr = 0;
      let outPtrPtr = 0;
      let jpegPtr = 0;
      try {
        inPtr = allocFrame(frame);
        outPtrPtr = alloc(4);
        mod.HEAP32[outPtrPtr >> 2] = 0;
        const len = mod._scan_encode_jpeg(inPtr, frame.width, frame.height, quality, outPtrPtr);
        if (len < 0) throw new Error(lastError());
        jpegPtr = mod.HEAP32[outPtrPtr >> 2];
        return mod.HEAPU8.slice(jpegPtr, jpegPtr + len);
      } finally {
        if (jpegPtr) mod._free(jpegPtr);
        if (outPtrPtr) mod._free(outPtrPtr);
        if (inPtr) mod._free(inPtr);
      }
    },

    heapMB() {
      return mod.HEAPU8.byteLength / (1024 * 1024);
    },

    close() {
      if (session) {
        mod._scan_destroy(session);
        session = 0;
      }
    },
  };
}
