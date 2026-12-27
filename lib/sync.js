/* 多裝置同步模組：支援 WebDAV 與 LingKuma 自架同步伺服器協議 */
(function (root) {
  function utf8B64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function cleanUrl(u) {
    return String(u || '').trim().replace(/\/+$/, '');
  }

  function joinUrl(base, file) {
    const b = cleanUrl(base);
    const f = String(file || 'camkuma-sync.json').replace(/^\/+/, '');
    return b + '/' + f.split('/').map(encodeURIComponent).join('/');
  }

  /* ======================= 合併演算法（含刪除墓碑） ======================= */
  function mergeDatasets(localVocab, localDeleted, remoteVocab, remoteDeleted) {
    const mergedVocab = {};
    const mergedDeleted = Object.assign({}, localDeleted || {}, remoteDeleted || {});

    // 刪除紀錄也取最新時間
    for (const k of Object.keys(mergedDeleted)) {
      mergedDeleted[k] = Math.max(
        Number((localDeleted && localDeleted[k]) || 0),
        Number((remoteDeleted && remoteDeleted[k]) || 0)
      );
    }

    const allKeys = new Set([
      ...Object.keys(localVocab || {}),
      ...Object.keys(remoteVocab || {})
    ]);

    for (const k of allKeys) {
      const a = localVocab && localVocab[k];
      const b = remoteVocab && remoteVocab[k];
      const delAt = mergedDeleted[k] || 0;

      let chosen = null;
      if (a && b) {
        const ua = Number(a.updated || a.added || 0);
        const ub = Number(b.updated || b.added || 0);
        const newer = ua >= ub ? a : b;
        const older = ua >= ub ? b : a;
        // 合併欄位：等級與筆記以較新者為主，補充缺漏的音標／例句／詞性並合併收藏例句與來源出處
        const exMap = new Map();
        for (const list of [older.examples, newer.examples]) {
          if (!Array.isArray(list)) continue;
          for (const ex of list) {
            if (ex && ex.sentence) exMap.set(ex.sentence, ex);
          }
        }
        const srcMap = new Map();
        for (const list of [older.sources, newer.sources]) {
          if (!Array.isArray(list)) continue;
          for (const s of list) {
            if (s && s.key) srcMap.set(s.key + ':' + (s.page || ''), s);
          }
        }
        chosen = Object.assign({}, older, newer, {
          word: k,
          added: Math.min(Number(a.added || Date.now()), Number(b.added || Date.now())),
          updated: Math.max(ua, ub),
          reviewCount: Math.max(Number(a.reviewCount || 0), Number(b.reviewCount || 0)),
          lastReviewed: Math.max(Number(a.lastReviewed || 0), Number(b.lastReviewed || 0))
        });
        if (exMap.size) chosen.examples = [...exMap.values()].slice(0, 20);
        if (srcMap.size) chosen.sources = [...srcMap.values()].slice(0, 20);
      } else {
        chosen = Object.assign({}, a || b, { word: k });
      }

      const chosenTime = Number(chosen.updated || chosen.added || 0);
      if (delAt > chosenTime) {
        continue; // 刪除時間較晚，維持刪除
      }
      if (delAt) delete mergedDeleted[k];
      mergedVocab[k] = chosen;
    }

    return { vocab: mergedVocab, deletedVocab: mergedDeleted };
  }

  /* ======================= WebDAV 客戶端 ======================= */
  function davHeaders(user, pass, extra) {
    const h = Object.assign({}, extra || {});
    if (user || pass) h['Authorization'] = 'Basic ' + utf8B64((user || '') + ':' + (pass || ''));
    return h;
  }

  async function ensureDavDir(baseUrl, user, pass) {
    const u = new URL(cleanUrl(baseUrl) + '/');
    const parts = u.pathname.split('/').filter(Boolean);
    let cur = u.origin;
    for (const seg of parts) {
      cur += '/' + seg;
      try {
        const res = await fetch(cur + '/', {
          method: 'MKCOL',
          headers: davHeaders(user, pass)
        });
        // 201 Created, 405 Already exists, 301/403/409 可能已在父層存在
        if (!res.ok && ![405, 301, 403, 409].includes(res.status)) {
          // 忽略非致命目錄狀態，交給後續 PUT/GET 判斷
        }
      } catch (e) {}
    }
  }

  async function davTest(cfg) {
    const base = cleanUrl(cfg.webdavUrl);
    if (!base) throw new Error('請填寫 WebDAV 伺服器網址');
    const res = await fetch(base + '/', {
      method: 'PROPFIND',
      headers: davHeaders(cfg.webdavUser, cfg.webdavPass, { Depth: '0' })
    });
    if (res.status === 401 || res.status === 403) throw new Error('WebDAV 帳號或密碼錯誤（HTTP ' + res.status + '）');
    if (res.status === 404) {
      await ensureDavDir(base, cfg.webdavUser, cfg.webdavPass);
      const retry = await fetch(base + '/', {
        method: 'PROPFIND',
        headers: davHeaders(cfg.webdavUser, cfg.webdavPass, { Depth: '0' })
      });
      if (!retry.ok && retry.status !== 207) throw new Error('WebDAV 目錄不存在或無權建立（HTTP ' + retry.status + '）');
      return { ok: true, created: true };
    }
    if (!res.ok && res.status !== 207 && res.status !== 405) {
      throw new Error('WebDAV 連線失敗（HTTP ' + res.status + '）');
    }
    return { ok: true };
  }

  async function davDownload(cfg, fileOverride) {
    const target = joinUrl(cfg.webdavUrl, fileOverride || cfg.webdavFile || 'camkuma-sync.json');
    const res = await fetch(target, {
      method: 'GET',
      headers: davHeaders(cfg.webdavUser, cfg.webdavPass, { 'Cache-Control': 'no-cache' })
    });
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) throw new Error('WebDAV 驗證失敗（HTTP ' + res.status + '）');
    if (!res.ok) throw new Error('WebDAV 下載失敗（HTTP ' + res.status + '）');
    const text = await res.text();
    if (!text.trim()) return null;
    const data = JSON.parse(text);
    // 相容純陣列備份或完整格式
    if (Array.isArray(data)) {
      const vocab = {};
      for (const it of data) if (it && it.word) vocab[it.word.toLowerCase()] = it;
      return { vocab, deletedVocab: {} };
    }
    return {
      vocab: data.vocab || {},
      deletedVocab: data.deletedVocab || {},
      settings: data.settings || null,
      exportedAt: data.exportedAt || 0
    };
  }

  async function davUpload(cfg, payload, fileOverride) {
    const base = cleanUrl(cfg.webdavUrl);
    if (!base) throw new Error('請填寫 WebDAV 伺服器網址');
    await ensureDavDir(base, cfg.webdavUser, cfg.webdavPass);
    const target = joinUrl(base, fileOverride || cfg.webdavFile || 'camkuma-sync.json');
    const res = await fetch(target, {
      method: 'PUT',
      headers: davHeaders(cfg.webdavUser, cfg.webdavPass, { 'Content-Type': 'application/json; charset=utf-8' }),
      body: JSON.stringify(payload)
    });
    if (res.status === 401 || res.status === 403) throw new Error('WebDAV 驗證失敗（HTTP ' + res.status + '）');
    if (!res.ok) throw new Error('WebDAV 上傳失敗（HTTP ' + res.status + '）');
    return { ok: true, target };
  }

  /* ======================= 自架 / LingKuma 相容同步伺服器 ======================= */
  async function srvFetch(baseUrl, path, token, opts) {
    const base = cleanUrl(baseUrl);
    if (!base) throw new Error('請填寫同步伺服器網址');
    const headers = Object.assign({ 'Content-Type': 'application/json' }, (opts && opts.headers) || {});
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const res = await fetch(base + path, Object.assign({}, opts || {}, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
    return data;
  }

  async function srvLogin(baseUrl, username, password) {
    const data = await srvFetch(baseUrl, '/api/auth/login', '', {
      method: 'POST',
      body: JSON.stringify({ username, password })
    });
    const token = data.token || (data.data && data.data.token) || '';
    if (!token) throw new Error('伺服器未回傳 Token');
    return { token, username, dataServer: data.data && data.data.dataServer };
  }

  async function srvRegister(baseUrl, username, email, password) {
    const data = await srvFetch(baseUrl, '/api/auth/register', '', {
      method: 'POST',
      body: JSON.stringify({ username, email, password })
    });
    const token = data.token || (data.data && data.data.token) || '';
    if (!token) throw new Error('註冊成功但未回傳 Token');
    return { token, username, dataServer: data.data && data.data.dataServer };
  }

  function toServerWord(v) {
    const examples = Array.isArray(v.examples) && v.examples.length
      ? v.examples
      : (v.sentence ? [{ sentence: v.sentence, translation: v.sentenceTr || '', url: v.src || '' }] : []);
    return {
      word: v.word,
      term: v.word,
      status: String(v.level ?? 1),
      language: 'en',
      translations: [v.trans, v.note ? ('[筆記] ' + v.note) : ''].filter(Boolean),
      sentences: examples,
      isCustom: v.word.includes(' '),
      ipa: v.ipa || '',
      pos: v.pos || '',
      updatedAt: new Date(v.updated || v.added || Date.now()).toISOString()
    };
  }

  function fromServerWord(sw) {
    const word = String(sw.word || sw.term || '').toLowerCase().trim();
    if (!word) return null;
    let trans = '';
    let note = '';
    if (Array.isArray(sw.translations)) {
      const notes = [];
      const defs = [];
      for (const t of sw.translations) {
        if (String(t).startsWith('[筆記] ')) notes.push(String(t).slice(5));
        else defs.push(t);
      }
      trans = defs.join('; ');
      note = notes.join('\n');
    }
    const s0 = Array.isArray(sw.sentences) && sw.sentences[0];
    const stNum = Number(sw.status);
    return {
      word,
      level: Number.isFinite(stNum) ? Math.min(5, Math.max(0, stNum)) : 1,
      ipa: sw.ipa || '',
      pos: sw.pos || '',
      trans,
      note,
      sentence: (s0 && s0.sentence) || '',
      src: (s0 && s0.url) || '',
      examples: Array.isArray(sw.sentences) ? sw.sentences : undefined,
      added: sw.createdAt ? new Date(sw.createdAt).getTime() : Date.now(),
      updated: sw.updatedAt ? new Date(sw.updatedAt).getTime() : Date.now()
    };
  }

  async function srvTest(cfg) {
    const res = await srvFetch(cfg.syncServerUrl, '/api/auth/me', cfg.syncToken, { method: 'GET' });
    return { ok: true, user: res.data || res };
  }

  async function srvPullAll(cfg) {
    const vocab = {};
    let page = 1;
    while (true) {
      const res = await srvFetch(cfg.syncServerUrl, `/api/words?page=${page}&limit=500`, cfg.syncToken, { method: 'GET' });
      const items = res.data || res.words || [];
      for (const sw of items) {
        const v = fromServerWord(sw);
        if (v) vocab[v.word] = v;
      }
      const hasMore = (res.pagination && page < res.pagination.pages) || (items.length === 500);
      if (!hasMore || page > 50) break;
      page++;
    }
    return { vocab, deletedVocab: {} };
  }

  async function srvPushAll(cfg, vocab, mode) {
    const list = Object.values(vocab || {}).map(toServerWord);
    const BATCH = 400;
    for (let i = 0; i < Math.max(1, list.length); i += BATCH) {
      const chunk = list.slice(i, i + BATCH);
      await srvFetch(cfg.syncServerUrl, '/api/words/batch-sync', cfg.syncToken, {
        method: 'POST',
        body: JSON.stringify({
          words: chunk,
          mode: mode || 'merge',
          clearFirst: mode === 'replace' && i === 0
        })
      });
    }
    return { ok: true, count: list.length };
  }

  root.CamSync = {
    mergeDatasets,
    davTest, davDownload, davUpload,
    srvLogin, srvRegister, srvTest, srvPullAll, srvPushAll
  };
})(globalThis);
