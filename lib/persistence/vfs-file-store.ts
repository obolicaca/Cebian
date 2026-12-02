import type FS from '@isomorphic-git/lightning-fs';

// Keep each IndexedDB value comfortably below Chromium's serialization limit.
const CHUNK_BYTES = 16 * 1024 * 1024;

interface ChunkedFile {
  size: number;
}

function chunkKeys(inode: number): IDBKeyRange {
  return IDBKeyRange.bound([inode, 0], [inode, Number.MAX_SAFE_INTEGER]);
}

/** LightningFS inode storage using its existing database and record keys. */
export class VfsFileStore implements FS.IDB {
  private connection: Promise<IDBDatabase> | undefined;
  private readonly storeName: string;

  constructor(private readonly name: string) {
    this.storeName = `${name}_files`;
  }

  private open(): Promise<IDBDatabase> {
    return this.connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.name);
      request.onupgradeneeded = () => request.result.createObjectStore(this.storeName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      this.connection = undefined;
      throw error;
    });
  }

  private async transact<T>(
    mode: IDBTransactionMode,
    query: (store: IDBObjectStore) => () => T,
  ): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.storeName, mode);
      let result: () => T;
      try {
        result = query(tx.objectStore(this.storeName));
      } catch (error) {
        tx.abort();
        reject(error);
        return;
      }
      tx.oncomplete = () => {
        try {
          resolve(result());
        } catch (error) {
          reject(error);
        }
      };
      tx.onabort = () => reject(tx.error ?? new Error('VFS storage transaction aborted'));
      tx.onerror = (event) => reject((event.target as IDBRequest).error ?? tx.error);
    });
  }

  loadSuperblock(): Promise<FS.SuperBlock> {
    return this.transact('readonly', (store) => {
      const request: IDBRequest<FS.SuperBlock> = store.get('!root');
      return () => request.result;
    });
  }

  async saveSuperblock(superblock: FS.SuperBlock | Uint8Array): Promise<void> {
    await this.transact('readwrite', (store) => {
      store.put(superblock, '!root');
      return () => undefined;
    });
  }

  readFile(inode: number): Promise<Uint8Array> {
    return this.transact('readonly', (store) => {
      let bytes: Uint8Array;
      let missingChunk = false;
      const request: IDBRequest<Uint8Array | ChunkedFile> = store.get(inode);
      request.onsuccess = () => {
        const entry = request.result;
        if (!entry || entry instanceof Uint8Array) {
          bytes = entry;
          return;
        }
        bytes = new Uint8Array(entry.size);
        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
          const chunk: IDBRequest<Uint8Array | undefined> = store.get([inode, offset / CHUNK_BYTES]);
          chunk.onsuccess = () => {
            const data = chunk.result;
            const size = Math.min(CHUNK_BYTES, bytes.byteLength - offset);
            if (data?.byteLength !== size) missingChunk = true;
            else bytes.set(data, offset);
          };
        }
      };
      return () => {
        if (missingChunk) throw new Error('Incomplete VFS file');
        return bytes;
      };
    });
  }

  async writeFile(inode: number, data: Uint8Array): Promise<void> {
    await this.transact('readwrite', (store) => {
      store.delete(chunkKeys(inode));
      if (data.byteLength <= CHUNK_BYTES) {
        store.put(data, inode);
      } else {
        const entry: ChunkedFile = { size: data.byteLength };
        store.put(entry, inode);
        for (let offset = 0; offset < data.byteLength; offset += CHUNK_BYTES) {
          // Copy each range so IndexedDB does not serialize the full backing buffer.
          store.put(data.slice(offset, offset + CHUNK_BYTES), [inode, offset / CHUNK_BYTES]);
        }
      }
      return () => undefined;
    });
  }

  async unlink(inode: number): Promise<void> {
    await this.transact('readwrite', (store) => {
      store.delete(inode);
      store.delete(chunkKeys(inode));
      return () => undefined;
    });
  }

  async wipe(): Promise<void> {
    await this.transact('readwrite', (store) => {
      store.clear();
      return () => undefined;
    });
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    (await connection)?.close();
  }
}
