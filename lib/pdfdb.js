/* PDF 書庫：把匯入的 PDF 存在 IndexedDB（meta 與 blob 分開，列表時不必載入大型檔案） */
(function (root) {
  const DB = 'camkuma-pdf', VER = 1;

  function open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('files', { keyPath: 'id' });
        db.createObjectStore('blobs', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function tx(stores, mode, fn) {
    return open().then((db) => new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let result;
      Promise.resolve(fn(t)).then((r) => { result = r; }, reject);
      t.oncomplete = () => { db.close(); resolve(result); };
      t.onerror = () => { db.close(); reject(t.error); };
      t.onabort = () => { db.close(); reject(t.error); };
    }));
  }

  const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

  const PDFDB = {
    async add(file) {
      const id = 'pdf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const meta = { id, name: file.name.replace(/\.pdf$/i, ''), size: file.size, added: Date.now(), lastPage: 1, pages: 0 };
      await tx(['files', 'blobs'], 'readwrite', (t) => {
        t.objectStore('files').put(meta);
        t.objectStore('blobs').put({ id, blob: file });
      });
      return meta;
    },
    list() {
      return tx(['files'], 'readonly', (t) => wrap(t.objectStore('files').getAll()))
        .then((a) => a.sort((x, y) => y.added - x.added));
    },
    getMeta(id) { return tx(['files'], 'readonly', (t) => wrap(t.objectStore('files').get(id))); },
    async getBlob(id) {
      const r = await tx(['blobs'], 'readonly', (t) => wrap(t.objectStore('blobs').get(id)));
      return r && r.blob;
    },
    async updateMeta(id, patch) {
      return tx(['files'], 'readwrite', async (t) => {
        const st = t.objectStore('files');
        const cur = await wrap(st.get(id));
        if (cur) st.put(Object.assign(cur, patch));
      });
    },
    remove(id) {
      return tx(['files', 'blobs'], 'readwrite', (t) => {
        t.objectStore('files').delete(id);
        t.objectStore('blobs').delete(id);
      });
    }
  };

  root.PDFDB = PDFDB;
})(globalThis);
