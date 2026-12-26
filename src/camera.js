const MAX_PHOTO_SIDE = 4032;

/** Scales down high-megapixel photo capabilities so the longer side is at most 4032 px. */
export function photoSize(caps) {
  const w = caps?.imageWidth?.max;
  const h = caps?.imageHeight?.max;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return {};
  const longer = Math.max(w, h);
  const scale = longer > MAX_PHOTO_SIDE ? MAX_PHOTO_SIDE / longer : 1;
  return {
    imageWidth: Math.round(w * scale),
    imageHeight: Math.round(h * scale),
  };
}

function makeError(code, message, cause) {
  const err = new Error(message, cause ? { cause } : undefined);
  err.code = code;
  return err;
}

function classifyOpenError(err) {
  if (err?.code === 'INSECURE_CONTEXT' || err?.code === 'NO_CAMERA') return err;
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return makeError(
      'PERMISSION_DENIED',
      'Camera permission was refused. Allow camera access in your browser settings and try again.',
      err,
    );
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return makeError('NO_CAMERA', 'No suitable rear camera was found on this device.', err);
  }
  return makeError('CAMERA_OPEN_FAILED', `The camera could not be opened: ${err?.message || err}`, err);
}

function createCanvas(w, h) {
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return new OffscreenCanvas(w, h);
}

function canvasToJpegBlob(canvas, quality) {
  if (typeof canvas.toBlob === 'function') {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode photo'))),
        'image/jpeg',
        quality,
      );
    });
  }
  return canvas.convertToBlob({ type: 'image/jpeg', quality });
}

/**
 * Rear camera wrapper for Safari and modern browsers. Reopens automatically when returning from
 * the background, because mobile browsers drop camera streams while hidden.
 */
export class Camera {
  #video = null;
  #stream = null;
  #track = null;
  #imageCapture = null;
  #photoCaps = null;
  #capabilities = { torch: false, zoom: null };
  #frameCanvas = null;
  #frameCtx = null;
  #photoCanvas = null;
  #photoCtx = null;
  #wantOpen = false;
  #torchOn = false;
  #zoomLevel = null;
  #onReopen;
  #onError;
  #visibilityHandler = null;

  constructor({ onReopen = () => {}, onError = () => {} } = {}) {
    this.#onReopen = onReopen;
    this.#onError = onError;
  }

  get capabilities() {
    return {
      torch: this.#capabilities.torch,
      zoom: this.#capabilities.zoom ? { ...this.#capabilities.zoom } : null,
    };
  }

  get ready() {
    return Boolean(this.#stream && this.#track && this.#track.readyState !== 'ended');
  }

  async open(video) {
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      throw makeError('INSECURE_CONTEXT', 'This page needs HTTPS to use the camera.');
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw makeError('NO_CAMERA', 'No camera is available in this browser.');
    }
    this.#video = video;
    this.#wantOpen = true;
    this.#attachVisibility();
    try {
      await this.#openStream();
    } catch (err) {
      this.#wantOpen = false;
      this.#detachVisibility();
      throw classifyOpenError(err);
    }
    return this.capabilities;
  }

  async #openStream() {
    this.#stopStream();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'environment',
        width: { ideal: 1920 },
        height: { ideal: 1440 },
      },
      audio: false,
    });
    if (!this.#wantOpen) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }

    this.#stream = stream;
    this.#track = stream.getVideoTracks()[0] || null;
    if (this.#video) {
      this.#video.srcObject = stream;
      if (typeof this.#video.play === 'function') {
        try {
          await this.#video.play();
        } catch {
          // Autoplay may resolve later once metadata arrives.
        }
      }
    }

    const caps = typeof this.#track?.getCapabilities === 'function' ? this.#track.getCapabilities() : {};
    this.#capabilities = {
      torch: Boolean(caps?.torch),
      zoom: caps?.zoom
        ? {
            min: Number(caps.zoom.min),
            max: Number(caps.zoom.max),
            step: Number(caps.zoom.step) || 0.1,
          }
        : null,
    };

    this.#imageCapture = null;
    this.#photoCaps = null;
    if (this.#track && typeof ImageCapture !== 'undefined') {
      try {
        this.#imageCapture = new ImageCapture(this.#track);
        if (typeof this.#imageCapture.getPhotoCapabilities === 'function') {
          this.#photoCaps = await this.#imageCapture.getPhotoCapabilities();
        }
      } catch {
        this.#photoCaps = null;
      }
    }

    if (this.#zoomLevel !== null) await this.zoom(this.#zoomLevel);
    if (this.#torchOn) await this.torch(true);
  }

  async torch(on) {
    this.#torchOn = Boolean(on);
    if (!this.#track || !this.#capabilities.torch) return;
    try {
      await this.#track.applyConstraints({ advanced: [{ torch: this.#torchOn }] });
    } catch {
      // Ignore transient constraint failures when the track is stopping.
    }
  }

  async zoom(z) {
    this.#zoomLevel = z;
    if (!this.#track || !this.#capabilities.zoom) return;
    const { min, max } = this.#capabilities.zoom;
    const clamped = Math.min(max, Math.max(min, z));
    try {
      await this.#track.applyConstraints({ advanced: [{ zoom: clamped }] });
    } catch {
      // Ignore transient constraint failures when the track is stopping.
    }
  }

  /** Scales the current video frame so its longer side is 640 px. */
  frame() {
    const v = this.#video;
    if (!v || !v.videoWidth || !v.videoHeight) return null;
    if (v.readyState !== undefined && v.readyState < 2) return null;
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const w = vw >= vh ? 640 : Math.max(1, Math.round((vw * 640) / vh));
    const h = vh > vw ? 640 : Math.max(1, Math.round((vh * 640) / vw));

    if (!this.#frameCanvas) {
      this.#frameCanvas = createCanvas(w, h);
      this.#frameCtx = this.#frameCanvas.getContext('2d', { willReadFrequently: true });
    } else if (this.#frameCanvas.width !== w || this.#frameCanvas.height !== h) {
      this.#frameCanvas.width = w;
      this.#frameCanvas.height = h;
    }
    this.#frameCtx.drawImage(v, 0, 0, w, h);
    const img = this.#frameCtx.getImageData(0, 0, w, h);
    return { data: img.data, width: w, height: h };
  }

  /** Uses ImageCapture at full resolution when available, otherwise a full-size video frame. */
  async takePhoto() {
    if (this.#imageCapture) {
      try {
        const settings = photoSize(this.#photoCaps);
        const blob = await this.#imageCapture.takePhoto(settings);
        if (blob && blob.size > 0) return blob;
      } catch {
        // Fall back to grabbing a full-size video frame below.
      }
    }

    const v = this.#video;
    if (!v || !v.videoWidth || !v.videoHeight) {
      throw new Error('The camera is not ready');
    }
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    if (!this.#photoCanvas) {
      this.#photoCanvas = createCanvas(vw, vh);
      this.#photoCtx = this.#photoCanvas.getContext('2d');
    } else if (this.#photoCanvas.width !== vw || this.#photoCanvas.height !== vh) {
      this.#photoCanvas.width = vw;
      this.#photoCanvas.height = vh;
    }
    this.#photoCtx.drawImage(v, 0, 0, vw, vh);
    return canvasToJpegBlob(this.#photoCanvas, 0.95);
  }

  close() {
    this.#wantOpen = false;
    this.#detachVisibility();
    this.#stopStream();
    this.#video = null;
  }

  #stopStream() {
    if (this.#stream) {
      for (const t of this.#stream.getTracks()) t.stop();
    }
    if (this.#video) {
      this.#video.srcObject = null;
    }
    this.#stream = null;
    this.#track = null;
    this.#imageCapture = null;
    this.#photoCaps = null;
  }

  #attachVisibility() {
    if (typeof document === 'undefined' || this.#visibilityHandler) return;
    this.#visibilityHandler = () => {
      if (!this.#wantOpen) return;
      if (document.visibilityState === 'hidden') {
        this.#stopStream();
      } else if (document.visibilityState === 'visible' && !this.ready && this.#video) {
        this.#openStream()
          .then(() => this.#onReopen(this.capabilities))
          .catch((err) => this.#onError(classifyOpenError(err)));
      }
    };
    document.addEventListener('visibilitychange', this.#visibilityHandler);
  }

  #detachVisibility() {
    if (typeof document !== 'undefined' && this.#visibilityHandler) {
      document.removeEventListener('visibilitychange', this.#visibilityHandler);
    }
    this.#visibilityHandler = null;
  }
}
