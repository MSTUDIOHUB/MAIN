export interface PairedCredentials {
  relayOrigin: string;
  roomId: string;
  phoneId: string;
  phoneKeyB64: string;
  phoneAuthToken: string;
  roomEpoch: number;
  pairedAt: number;
}

const DB_NAME = "main-remote-db";
const STORE_NAME = "credentials";
const KEY_NAME = "active";
const LEGACY_KEY = "main.remote.paired.v1";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function transact<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const request = run(tx.objectStore(STORE_NAME));
      // A successful individual request can still be rolled back by its transaction.
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || new Error("配对数据未保存"));
    });
  } finally {
    db.close();
  }
}

export function removeLegacy() {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // In private browsing this storage may be disabled independently of IndexedDB.
  }
}

function validCredentials(value: unknown): value is PairedCredentials {
  if (!value || typeof value !== "object") return false;
  const creds = value as Partial<PairedCredentials>;
  return creds.relayOrigin === location.origin &&
    [creds.roomId, creds.phoneId, creds.phoneKeyB64, creds.phoneAuthToken].every(
      v => typeof v === "string" && v.length > 0,
    ) && Number.isSafeInteger(creds.roomEpoch);
}

export async function saveCredentials(creds: PairedCredentials) {
  removeLegacy();
  await transact("readwrite", store => store.put(creds, KEY_NAME));
}

export async function loadCredentials(): Promise<PairedCredentials | null> {
  let legacy: unknown;
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (raw) legacy = JSON.parse(raw);
  } catch {
    // An unreadable legacy copy must not block opening the canonical store.
  } finally {
    removeLegacy();
  }
  const saved: unknown = await transact("readonly", store => store.get(KEY_NAME));
  if (validCredentials(saved)) return saved;
  if (!validCredentials(legacy)) return null;
  await saveCredentials(legacy);
  return legacy;
}

export async function clearCredentials(phoneId?: string) {
  removeLegacy();
  await transact("readwrite", store => {
    // A revoked, replaced tab must not erase a more recent pairing.
    const current = store.get(KEY_NAME);
    current.onsuccess = () => {
      if (!phoneId || current.result?.phoneId === phoneId) store.delete(KEY_NAME);
    };
    return current;
  });
}
