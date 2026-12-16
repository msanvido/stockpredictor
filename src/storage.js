/**
 * Browser-Local IndexedDB Cross-Session Persistence.
 * Persists per-ticker learned model state (Hedge ensemble weights, Adaptive Conformal
 * Calibration intervals/temperature, and recent scored LLM & Ensemble calls) strictly
 * inside the user's browser so learning compounds across reloads and trading days.
 */

const DB_NAME = 'bocpd_predictor_db_v1';
const DB_VERSION = 1;
const STORE_STATE = 'tickerState';
const STORE_HISTORY = 'scoredHistory';

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_STATE)) {
          db.createObjectStore(STORE_STATE, { keyPath: 'symbol' });
        }
        if (!db.objectStoreNames.contains(STORE_HISTORY)) {
          const hist = db.createObjectStore(STORE_HISTORY, { keyPath: 'uid' });
          hist.createIndex('by_symbol', 'symbol', { unique: false });
          hist.createIndex('by_time', 'originTime', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function loadTickerPersistedState(symbol) {
  const sym = (symbol || '').trim().toUpperCase();
  if (!sym) return null;
  const db = await openDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_STATE, 'readonly');
      const req = tx.objectStore(STORE_STATE).get(sym);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveTickerPersistedState(symbol, state) {
  const sym = (symbol || '').trim().toUpperCase();
  if (!sym) return false;
  const db = await openDb();
  if (!db) return false;

  const record = {
    symbol: sym,
    updatedAt: Date.now(),
    hedgeWeights: state?.hedgeWeights || null,
    conformalState: state?.conformalState || null,
    sessionsCount: Number(state?.sessionsCount || 1),
  };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_STATE, 'readwrite');
      tx.objectStore(STORE_STATE).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Persist newly scored Ensemble and LLM calls for a ticker (deduplicated by uid).
 */
export async function saveScoredCalls(symbol, calls) {
  const sym = (symbol || '').trim().toUpperCase();
  if (!sym || !Array.isArray(calls) || calls.length === 0) return 0;
  const db = await openDb();
  if (!db) return 0;

  // Keep only compact, serializable scored calls (Ensemble & LLM)
  const valid = calls
    .filter((p) => p && p.outcome && (p.model === 'Ensemble' || p.model === 'LLM'))
    .slice(-150)
    .map((p) => ({
      uid: `${sym}:${p.model}:${p.horizonKey}:${p.originTime}`,
      symbol: sym,
      model: p.model,
      horizonKey: p.horizonKey,
      originTime: p.originTime,
      targetTime: p.targetTime,
      originPrice: p.originPrice,
      predPrice: p.predPrice,
      actualPrice: p.actualPrice,
      p10Price: p.p10Price,
      p90Price: p.p90Price,
      probUp: p.probUp,
      predDir: p.predDir,
      correct: p.correct,
      outcomeType: p.outcome.outcomeType,
      directionalEdgePct: p.outcome.directionalEdgePct,
      asymLossPct: p.outcome.asymLossPct,
      brier: p.brier ?? null,
      pinballPct: p.pinballPct ?? null,
      savedAt: Date.now(),
    }));

  if (valid.length === 0) return 0;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_HISTORY, 'readwrite');
      const store = tx.objectStore(STORE_HISTORY);
      for (const item of valid) {
        store.put(item);
      }
      tx.oncomplete = () => resolve(valid.length);
      tx.onerror = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
}

export async function loadScoredHistory(symbol, limit = 300) {
  const sym = (symbol || '').trim().toUpperCase();
  if (!sym) return [];
  const db = await openDb();
  if (!db) return [];

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const idx = tx.objectStore(STORE_HISTORY).index('by_symbol');
      const req = idx.getAll(sym);
      req.onsuccess = () => {
        const rows = (req.result || []).sort((a, b) => (b.originTime || 0) - (a.originTime || 0));
        resolve(rows.slice(0, limit));
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function clearPersistedHistory(symbol = null) {
  const db = await openDb();
  if (!db) return false;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE_STATE, STORE_HISTORY], 'readwrite');
      if (!symbol) {
        tx.objectStore(STORE_STATE).clear();
        tx.objectStore(STORE_HISTORY).clear();
      } else {
        const sym = symbol.trim().toUpperCase();
        tx.objectStore(STORE_STATE).delete(sym);
        const idx = tx.objectStore(STORE_HISTORY).index('by_symbol');
        const req = idx.openCursor(sym);
        req.onsuccess = () => {
          const cur = req.result;
          if (cur) {
            cur.delete();
            cur.continue();
          }
        };
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
