// Files handed to Pocket by the OS share sheet are written here by the service
// worker. The page picks them up once, then clears the store.
const DB_NAME = 'pocket-share';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('incoming');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function takeSharedFiles(): Promise<File[]> {
  const db = await open();
  try {
    const transaction = db.transaction('incoming', 'readwrite');
    const store = transaction.objectStore('incoming');
    const values = await new Promise<unknown[]>((resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    store.clear();
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    return values.filter((value): value is File => value instanceof File);
  } finally {
    db.close();
  }
}
