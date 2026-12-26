function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function writeTx(idb, stores, fn) {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(stores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    fn(tx);
  });
}

function photoRange(id) {
  return IDBKeyRange.bound([id, -Infinity], [id, Infinity]);
}

function isConnectionLost(err) {
  if (!err) return false;
  if (err.name === 'InvalidStateError' || err.name === 'UnknownError') return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return msg.includes('Connection to Indexed Database server lost');
}

function openConnection(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const idb = req.result;
      if (!idb.objectStoreNames.contains('scans')) {
        idb.createObjectStore('scans', { keyPath: 'id' });
      }
      if (!idb.objectStoreNames.contains('photos')) {
        idb.createObjectStore('photos', { keyPath: ['id', 'index'] });
      }
      if (!idb.objectStoreNames.contains('results')) {
        idb.createObjectStore('results', { keyPath: 'id' });
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const idb = req.result;
      idb.onversionchange = () => idb.close();
      resolve(idb);
    };
  });
}

async function packBlob(blob) {
  if (!blob) return null;
  return { data: await blob.arrayBuffer(), type: blob.type || 'image/jpeg' };
}

function unpackBlob(entry) {
  if (!entry) return null;
  if (entry instanceof Blob) return entry;
  return new Blob([entry.data], { type: entry.type });
}

export async function openDb(name = 'printscan') {
  let idb = await openConnection(name);
  let reopening = null;

  function reopen() {
    if (!reopening) {
      reopening = openConnection(name).then(
        (next) => {
          idb = next;
          reopening = null;
          return next;
        },
        (err) => {
          reopening = null;
          throw err;
        },
      );
    }
    return reopening;
  }

  // Safari can drop the IndexedDB connection while the page is in the background.
  async function run(fn) {
    try {
      return await fn(idb);
    } catch (err) {
      if (!isConnectionLost(err)) throw err;
      try {
        idb.close();
      } catch {
        // Already closed.
      }
      const next = await reopen();
      return await fn(next);
    }
  }

  return {
    all() {
      return run((db) => {
        const tx = db.transaction(['scans'], 'readonly');
        return reqToPromise(tx.objectStore('scans').getAll());
      });
    },
    putScan(scan) {
      return run((db) =>
        writeTx(db, ['scans'], (tx) => {
          tx.objectStore('scans').put(scan);
        }),
      );
    },
    async putPhoto(id, index, blob) {
      // Read before opening the transaction so it cannot auto-commit while awaiting.
      const { data, type } = await packBlob(blob);
      return run((db) =>
        writeTx(db, ['photos'], (tx) => {
          tx.objectStore('photos').put({ id, index, type, data });
        }),
      );
    },
    async photos(id) {
      const rows = await run((db) => {
        const tx = db.transaction(['photos'], 'readonly');
        return reqToPromise(tx.objectStore('photos').getAll(photoRange(id)));
      });
      rows.sort((a, b) => a.index - b.index);
      return rows.map((r) => new Blob([r.data], { type: r.type }));
    },
    photoIds() {
      return run(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(['photos'], 'readonly');
            const req = tx.objectStore('photos').openKeyCursor();
            const ids = [];
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor) {
                resolve(ids);
                return;
              }
              const [id, index] = cursor.key;
              if (ids[ids.length - 1] !== id) ids.push(id);
              if (index === Infinity) {
                cursor.continue();
              } else {
                cursor.continue([id, Infinity]);
              }
            };
            req.onerror = () => reject(req.error);
          }),
      );
    },
    async putResult(id, { result, debug }) {
      const packedResult = await packBlob(result);
      const packedDebug = await packBlob(debug);
      return run((db) =>
        writeTx(db, ['results'], (tx) => {
          tx.objectStore('results').put({ id, result: packedResult, debug: packedDebug });
        }),
      );
    },
    async result(id) {
      const row = await run((db) => {
        const tx = db.transaction(['results'], 'readonly');
        return reqToPromise(tx.objectStore('results').get(id));
      });
      return row ? { result: unpackBlob(row.result), debug: unpackBlob(row.debug) } : null;
    },
    deletePhotos(id) {
      return run((db) =>
        writeTx(db, ['photos'], (tx) => {
          tx.objectStore('photos').delete(photoRange(id));
        }),
      );
    },
    deleteScan(id) {
      return run((db) =>
        writeTx(db, ['scans', 'photos', 'results'], (tx) => {
          tx.objectStore('scans').delete(id);
          tx.objectStore('photos').delete(photoRange(id));
          tx.objectStore('results').delete(id);
        }),
      );
    },
  };
}

export async function keepStorage() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      return Boolean(await navigator.storage.persist());
    }
  } catch {
    // Storage persistence may be unavailable or denied in restricted contexts.
  }
  return false;
}
