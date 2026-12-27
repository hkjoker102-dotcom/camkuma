importScripts('lib/common.js', 'lib/sync.js');

/* ---------------- Offscreen document ---------------- */
let creatingOffscreen = null;
async function ensureOffscreen() {
  const url = chrome.runtime.getURL('offscreen/offscreen.html');
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
  if (ctx.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url,
      reasons: ['AUDIO_PLAYBACK', 'DOM_PARSER'],
      justification: '解析劍橋字典頁面並播放單字發音'
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function toOffscreen(msg) {
  const payload = Object.assign({ target: 'offscreen' }, msg);
  await ensureOffscreen();
  try {
    return await chrome.runtime.sendMessage(payload);
  } catch (err) {
    if (String(err && err.message || err).includes('Receiving end')) {
      await ensureOffscreen();
      return chrome.runtime.sendMessage(payload);
    }
    throw err;
  }
}

/* ---------------- 劍橋字典查詢（含快取與詞尾還原備援） ---------------- */
async function lookupDict(word) {
  const s = await CK.getSettings();
  const clean = CK.normalizeWord(word);
  if (!clean) return { notFound: true };
  const key = `d:${s.dictLang}:${clean}`;
  const cached = (await chrome.storage.local.get(key))[key];
  if (cached) return cached;

  let data = await toOffscreen({ type: 'cambridge', word: clean, lang: s.dictLang });
  if ((!data || data.notFound) && !clean.includes(' ')) {
    for (const cand of CK.lemmaCandidates(clean)) {
      const alt = await toOffscreen({ type: 'cambridge', word: cand, lang: s.dictLang });
      if (alt && alt.entries && alt.entries.length) {
        data = Object.assign({}, alt, { queried: clean, lemma: cand });
        break;
      }
    }
  }
  if (data && data.entries) await chrome.storage.local.set({ [key]: data });
  return data || { error: 'no response' };
}

/* ---------------- Google 翻譯（句子） ---------------- */
async function translate(text) {
  const s = await CK.getSettings();
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t&tl=' +
    encodeURIComponent(s.transLang) + '&q=' + encodeURIComponent(text);
  const res = await fetch(url);
  if (!res.ok) throw new Error('translate http ' + res.status);
  const j = await res.json();
  return (j[0] || []).map((x) => x[0]).join('');
}

/* ---------------- 生字本（序列化寫入避免多分頁互相覆蓋，並維護刪除墓碑） ---------------- */
let vocabQueue = Promise.resolve();
let autoSyncTimer = null;

function withVocab(fn, options = {}) {
  const p = vocabQueue.then(async () => {
    const { vocab = {}, deletedVocab = {} } = await chrome.storage.local.get(['vocab', 'deletedVocab']);
    const result = await fn(vocab, deletedVocab);
    await chrome.storage.local.set({ vocab, deletedVocab });
    if (!options.skipAutoSync) scheduleAutoSync();
    return result;
  });
  vocabQueue = p.catch(() => {});
  return p;
}

function mergeWordSource(cur, patch, now) {
  if (!patch || (!patch.srcKey && !patch.src)) return;
  const srcUrl = patch.src || cur.src || '';
  const srcKey = patch.srcKey || (srcUrl ? srcUrl.split('#')[0] : '');
  if (!srcKey && !srcUrl) return;
  const page = Number(patch.page) > 0 ? Number(patch.page) : 0;
  const list = Array.isArray(cur.sources) ? cur.sources.slice() : [];
  const tag = srcKey + ':' + (page || '');
  const idx = list.findIndex((s) => s && (String(s.key || '') + ':' + (s.page || '')) === tag);
  const item = {
    key: srcKey,
    title: patch.title || (idx >= 0 ? list[idx].title : '') || cur.title || '',
    url: srcUrl || (idx >= 0 ? list[idx].url : ''),
    seenAt: now
  };
  if (page > 0) item.page = page;
  if (idx >= 0) list.splice(idx, 1);
  list.unshift(item);
  cur.sources = list.slice(0, 20);
  if (srcKey) cur.srcKey = srcKey;
  if (page > 0) cur.page = page;
}

function vocabSave(word, patch) {
  const key = CK.normalizeWord(word);
  if (!key) return Promise.resolve(null);
  return withVocab((vocab, deletedVocab) => {
    const now = Date.now();
    const cur = vocab[key] ? Object.assign({}, vocab[key]) : { word: key, level: 1, added: now };
    const nextT = Math.max(now, Number(cur.updated || cur.added || 0) + 1);
    delete deletedVocab[key];
    const p = Object.assign({}, patch);
    mergeWordSource(cur, p, now);
    vocab[key] = Object.assign(cur, p, { word: key, updated: nextT });
    return vocab[key];
  });
}

function vocabAddExample(word, example) {
  const key = CK.normalizeWord(word);
  if (!key || !example || !example.sentence) return Promise.resolve(null);
  return withVocab((vocab, deletedVocab) => {
    const now = Date.now();
    const cur = vocab[key] ? Object.assign({}, vocab[key]) : { word: key, level: 1, added: now };
    const nextT = Math.max(now, Number(cur.updated || cur.added || 0) + 1);
    delete deletedVocab[key];
    mergeWordSource(cur, example, now);
    const list = Array.isArray(cur.examples) ? cur.examples.slice() : [];
    if (!list.some((x) => x.sentence === example.sentence)) {
      list.unshift({
        sentence: example.sentence,
        translation: example.translation || '',
        note: example.note || '',
        src: example.src || '',
        savedAt: now
      });
    }
    cur.examples = list.slice(0, 30);
    cur.updated = nextT;
    vocab[key] = cur;
    return cur;
  });
}

function vocabBatchLevel(words, level, extra) {
  const lv = Number.isFinite(Number(level)) ? Number(level) : 5;
  return withVocab((vocab, deletedVocab) => {
    const now = Date.now();
    const prev = {};
    let changed = 0;
    for (const raw of words || []) {
      const key = CK.normalizeWord(raw);
      if (!key) continue;
      prev[key] = vocab[key] ? Object.assign({}, vocab[key]) : null;
      delete deletedVocab[key];
      const cur = vocab[key] ? Object.assign({}, vocab[key]) : { word: key, added: now, src: (extra && extra.src) || '', title: (extra && extra.title) || '' };
      if (extra) mergeWordSource(cur, extra, now);
      cur.level = lv;
      cur.updated = Math.max(now, Number(cur.updated || cur.added || 0) + 1);
      vocab[key] = cur;
      changed++;
    }
    return { changed, prev };
  });
}

function vocabReviewResult(word, opts) {
  const key = CK.normalizeWord(word);
  if (!key) return Promise.resolve(null);
  const o = opts || {};
  return withVocab((vocab, deletedVocab) => {
    const now = Date.now();
    const cur = vocab[key] ? Object.assign({}, vocab[key]) : { word: key, level: 1, added: now };
    delete deletedVocab[key];
    cur.reviewCount = Number(cur.reviewCount || 0) + 1;
    if (o.correct === true) cur.correctStreak = Number(cur.correctStreak || 0) + 1;
    else if (o.correct === false) cur.correctStreak = 0;
    cur.lastReviewed = now;
    if (o.level !== undefined && o.level !== null && Number.isFinite(Number(o.level))) {
      cur.level = Number(o.level);
    }
    if (!cur.ipa && o.ipa) cur.ipa = o.ipa;
    if (!cur.trans && o.trans) cur.trans = o.trans;
    if (!cur.pos && o.pos) cur.pos = o.pos;
    if (!cur.sentence && o.sentence) cur.sentence = o.sentence;
    mergeWordSource(cur, o, now);
    cur.updated = Math.max(now, Number(cur.updated || cur.added || 0) + 1);
    vocab[key] = cur;
    return cur;
  });
}

function vocabRestoreSnapshot(prevMap) {
  return withVocab((vocab, deletedVocab) => {
    const now = Date.now();
    for (const [k, oldVal] of Object.entries(prevMap || {})) {
      if (oldVal) {
        delete deletedVocab[k];
        vocab[k] = Object.assign({}, oldVal, { updated: now });
      } else {
        delete vocab[k];
        deletedVocab[k] = now;
      }
    }
    return true;
  });
}

function vocabDelete(word) {
  const key = CK.normalizeWord(word);
  return withVocab((vocab, deletedVocab) => {
    const prevT = (vocab[key] && Number(vocab[key].updated || vocab[key].added)) || 0;
    delete vocab[key];
    if (key) deletedVocab[key] = Math.max(Date.now(), prevT + 1);
    return true;
  });
}

function vocabImport(items, overwrite) {
  return withVocab((vocab, deletedVocab) => {
    let n = 0;
    const now = Date.now();
    for (const it of items) {
      const key = CK.normalizeWord(it.word);
      if (!key) continue;
      if (vocab[key] && !overwrite) continue;
      delete deletedVocab[key];
      vocab[key] = Object.assign({ level: 1, added: now, updated: now }, it, { word: key });
      n++;
    }
    return n;
  });
}

function vocabClear() {
  return withVocab((vocab, deletedVocab) => {
    const now = Date.now();
    for (const k of Object.keys(vocab)) {
      const prevT = Number(vocab[k].updated || vocab[k].added || 0);
      deletedVocab[k] = Math.max(now, prevT + 1);
      delete vocab[k];
    }
    return true;
  });
}

/* ---------------- AI 解析請求（OpenAI 相容介面，支援串流與非串流） ---------------- */
function normalizeAiUrl(raw) {
  const u = String(raw || '').trim();
  if (!u) return '';
  if (/\/chat\/completions\/?$/i.test(u)) return u;
  if (/\/v1\/?$/i.test(u)) return u.replace(/\/+$/, '') + '/chat/completions';
  return u;
}

async function runAiRequest({ messages, stream = false, temperature = 0.7, maxTokens = 1200, onDelta }) {
  const s = await CK.getSettings();
  const url = normalizeAiUrl(s.aiBaseUrl);
  if (!url) throw new Error('尚未設定 AI API Base URL');
  if (!s.aiApiKey && !/localhost|127\.0\.0\.1/.test(url)) {
    throw new Error('尚未填寫 AI API Key，請至 CamKuma 設定填寫');
  }
  const headers = { 'Content-Type': 'application/json' };
  if (s.aiApiKey) headers['Authorization'] = 'Bearer ' + s.aiApiKey.trim();

  const body = {
    model: (s.aiModel || 'gpt-4o-mini').trim(),
    messages,
    temperature,
    stream: !!stream
  };
  if (maxTokens) body.max_tokens = maxTokens;

  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let msg = `HTTP ${res.status}`;
    try {
      const j = JSON.parse(errText);
      if (j.error && j.error.message) msg += ': ' + j.error.message;
      else if (j.message) msg += ': ' + j.message;
    } catch (e) { if (errText) msg += ': ' + errText.slice(0, 200); }
    throw new Error(msg);
  }

  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  if (!stream || (ctype.includes('application/json') && !ctype.includes('text/event-stream'))) {
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content ?? data.choices?.[0]?.text ?? '';
    if (onDelta && content) onDelta(content);
    return content;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        const delta = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content ?? '';
        if (delta) {
          full += delta;
          if (onDelta) onDelta(delta);
        }
      } catch (e) {}
    }
  }
  return full;
}

// 串流長連線：給 content script 做即時 AI 句子解析 & 連續追問
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'camkuma-ai') return;
  let disconnected = false;
  port.onDisconnect.addListener(() => { disconnected = true; });
  port.onMessage.addListener(async (msg) => {
    if (!msg || msg.type !== 'stream') return;
    try {
      const full = await runAiRequest({
        messages: msg.messages,
        stream: true,
        temperature: msg.temperature ?? 0.6,
        maxTokens: msg.maxTokens ?? 1400,
        onDelta: (delta) => {
          if (!disconnected) port.postMessage({ id: msg.id, delta });
        }
      });
      if (!disconnected) port.postMessage({ id: msg.id, done: true, full });
    } catch (err) {
      if (!disconnected) port.postMessage({ id: msg.id, error: String(err && err.message || err) });
    }
  });
});

/* ---------------- 多裝置同步（WebDAV / 自架伺服器） ---------------- */
function pickSyncableSettings(s) {
  const copy = Object.assign({}, s);
  delete copy.aiApiKey;
  delete copy.webdavPass;
  delete copy.syncToken;
  delete copy.lastSyncAt;
  delete copy.lastSyncStatus;
  return copy;
}

let syncRunning = false;
async function performSync(action) {
  if (syncRunning) throw new Error('同步正在進行中，請稍候');
  syncRunning = true;
  try {
    const s = await CK.getSettings();
    const { vocab = {}, deletedVocab = {} } = await chrome.storage.local.get(['vocab', 'deletedVocab']);
    let resultMsg = '';
    let stats = { total: Object.keys(vocab).length };

    if (s.syncMode === 'webdav') {
      if (action === 'test') {
        const r = await CamSync.davTest(s);
        return Object.assign({ ok: true }, r);
      }
      if (action === 'backup') {
        const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
        const fname = `camkuma-backup-${ts}.json`;
        await CamSync.davUpload(s, {
          format: 'camkuma-sync-v1',
          exportedAt: Date.now(),
          vocab,
          deletedVocab
        }, fname);
        return { ok: true, message: `已上傳備份檔 ${fname}` };
      }
      if (action === 'push') {
        const payload = {
          format: 'camkuma-sync-v1',
          exportedAt: Date.now(),
          vocab,
          deletedVocab,
          settings: s.syncSettings ? pickSyncableSettings(s) : undefined
        };
        await CamSync.davUpload(s, payload);
        resultMsg = `已上傳 ${Object.keys(vocab).length} 個單字至 WebDAV`;
      } else if (action === 'pullReplace') {
        const remote = await CamSync.davDownload(s);
        if (!remote) throw new Error('雲端尚無同步檔案');
        await withVocab((curVocab, curDel) => {
          for (const k of Object.keys(curVocab)) delete curVocab[k];
          for (const k of Object.keys(curDel)) delete curDel[k];
          Object.assign(curVocab, remote.vocab || {});
          Object.assign(curDel, remote.deletedVocab || {});
        }, { skipAutoSync: true });
        if (s.syncSettings && remote.settings) await CK.setSettings(remote.settings);
        stats.total = Object.keys(remote.vocab || {}).length;
        resultMsg = `已從 WebDAV 覆蓋載入 ${stats.total} 個單字`;
      } else {
        // merge
        const remote = await CamSync.davDownload(s);
        const merged = CamSync.mergeDatasets(
          vocab, deletedVocab,
          remote ? remote.vocab : {},
          remote ? remote.deletedVocab : {}
        );
        await withVocab((curVocab, curDel) => {
          for (const k of Object.keys(curVocab)) delete curVocab[k];
          for (const k of Object.keys(curDel)) delete curDel[k];
          Object.assign(curVocab, merged.vocab);
          Object.assign(curDel, merged.deletedVocab);
        }, { skipAutoSync: true });
        const payload = {
          format: 'camkuma-sync-v1',
          exportedAt: Date.now(),
          vocab: merged.vocab,
          deletedVocab: merged.deletedVocab,
          settings: s.syncSettings ? pickSyncableSettings(s) : undefined
        };
        await CamSync.davUpload(s, payload);
        stats.total = Object.keys(merged.vocab).length;
        resultMsg = `已雙向合併並同步 ${stats.total} 個單字`;
      }
    } else if (s.syncMode === 'server') {
      if (action === 'test') {
        return await CamSync.srvTest(s);
      }
      if (action === 'push') {
        await CamSync.srvPushAll(s, vocab, 'replace');
        resultMsg = `已上傳 ${Object.keys(vocab).length} 個單字至同步伺服器`;
      } else if (action === 'pullReplace') {
        const remote = await CamSync.srvPullAll(s);
        await withVocab((curVocab, curDel) => {
          for (const k of Object.keys(curVocab)) delete curVocab[k];
          for (const k of Object.keys(curDel)) delete curDel[k];
          Object.assign(curVocab, remote.vocab);
        }, { skipAutoSync: true });
        stats.total = Object.keys(remote.vocab).length;
        resultMsg = `已從伺服器覆蓋載入 ${stats.total} 個單字`;
      } else {
        const remote = await CamSync.srvPullAll(s);
        const merged = CamSync.mergeDatasets(vocab, deletedVocab, remote.vocab, {});
        await withVocab((curVocab, curDel) => {
          for (const k of Object.keys(curVocab)) delete curVocab[k];
          for (const k of Object.keys(curDel)) delete curDel[k];
          Object.assign(curVocab, merged.vocab);
          Object.assign(curDel, merged.deletedVocab);
        }, { skipAutoSync: true });
        await CamSync.srvPushAll(s, merged.vocab, 'merge');
        stats.total = Object.keys(merged.vocab).length;
        resultMsg = `已與伺服器合併同步 ${stats.total} 個單字`;
      }
    } else {
      throw new Error('尚未選擇同步方式（請至設定選擇 WebDAV 或自架伺服器）');
    }

    await CK.setSettings({ lastSyncAt: Date.now(), lastSyncStatus: resultMsg });
    return Object.assign({ ok: true, message: resultMsg }, stats);
  } catch (err) {
    await CK.setSettings({ lastSyncStatus: '失敗：' + (err && err.message || err) }).catch(() => {});
    throw err;
  } finally {
    syncRunning = false;
  }
}

function scheduleAutoSync() {
  clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(async () => {
    const s = await CK.getSettings();
    if (s.syncAuto && s.syncMode !== 'none') {
      performSync('merge').catch((e) => console.warn('CamKuma auto sync failed:', e));
    }
  }, 6000);
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'camkuma-auto-sync') return;
  const s = await CK.getSettings();
  if (s.syncAuto && s.syncMode !== 'none') {
    performSync('merge').catch(() => {});
  }
});

/* ---------------- 訊息路由 ---------------- */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;
  const run = async () => {
    switch (msg.type) {
      case 'dict': return lookupDict(msg.word);
      case 'translate': return { text: await translate(msg.text) };
      case 'play': return toOffscreen({ type: 'play', url: msg.url });
      case 'vocabSave': return vocabSave(msg.word, msg.patch || {});
      case 'vocabAddExample': return vocabAddExample(msg.word, msg.example);
      case 'vocabBatchLevel': return vocabBatchLevel(msg.words, msg.level, msg.extra);
      case 'vocabReviewResult': return vocabReviewResult(msg.word, msg.result || msg);
      case 'vocabRestoreSnapshot': return vocabRestoreSnapshot(msg.prev);
      case 'vocabDelete': return vocabDelete(msg.word);
      case 'vocabImport': return vocabImport(msg.items || [], !!msg.overwrite);
      case 'vocabClear': return vocabClear();
      case 'clearDictCache': {
        const all = await chrome.storage.local.get(null);
        const keys = Object.keys(all).filter((k) => k.startsWith('d:'));
        await chrome.storage.local.remove(keys);
        return { removed: keys.length };
      }
      case 'aiChat': {
        const text = await runAiRequest({
          messages: msg.messages,
          stream: false,
          temperature: msg.temperature ?? 0.5,
          maxTokens: msg.maxTokens ?? 1000
        });
        return { text };
      }
      case 'aiTest': {
        const text = await runAiRequest({
          messages: [{ role: 'user', content: 'Reply with OK only.' }],
          stream: false,
          temperature: 0,
          maxTokens: 20
        });
        return { ok: true, reply: text };
      }
      case 'syncAction': return performSync(msg.action || 'merge');
      case 'serverLogin': {
        const r = await CamSync.srvLogin(msg.serverUrl, msg.username, msg.password);
        await CK.setSettings({
          syncMode: 'server',
          syncServerUrl: msg.serverUrl,
          syncToken: r.token,
          syncUsername: r.username
        });
        return { ok: true, username: r.username };
      }
      case 'serverRegister': {
        const r = await CamSync.srvRegister(msg.serverUrl, msg.username, msg.email, msg.password);
        await CK.setSettings({
          syncMode: 'server',
          syncServerUrl: msg.serverUrl,
          syncToken: r.token,
          syncUsername: r.username
        });
        return { ok: true, username: r.username };
      }
      case 'openDashboard': {
        const url = chrome.runtime.getURL('dashboard/dashboard.html') + (msg.hash ? '#' + msg.hash : '');
        await chrome.tabs.create({ url });
        return { ok: true };
      }
      case 'openReview': {
        const base = chrome.runtime.getURL('dashboard/dashboard.html');
        const url = base + '#review';
        const allTabs = await chrome.tabs.query({});
        const matches = allTabs
          .filter((t) => t.url && t.url.startsWith(base))
          .sort((a, b) => ((b.url === url ? 1 : 0) - (a.url === url ? 1 : 0))
            || ((b.lastAccessed || 0) - (a.lastAccessed || 0))
            || ((b.id || 0) - (a.id || 0)));
        const existingTab = matches[0] || null;
        const seed = Object.assign({ createdAt: Date.now() }, msg.seed || {});
        if (existingTab) seed.targetTabId = existingTab.id;
        await chrome.storage.local.set({ reviewSeed: seed });
        if (existingTab) {
          await chrome.tabs.update(existingTab.id, { url, active: true });
          if (existingTab.windowId >= 0) await chrome.windows.update(existingTab.windowId, { focused: true }).catch(() => {});
          chrome.runtime.sendMessage({ cmd: 'loadReviewSeed', targetTabId: existingTab.id }).catch(() => {});
        } else {
          await chrome.tabs.create({ url });
        }
        return { ok: true };
      }
      case 'ytFetchText': {
        const res = await fetch(msg.url, { credentials: 'include' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return { text: await res.text() };
      }
    }
  };
  run().then(sendResponse, (e) => sendResponse({ error: String(e && e.message || e) }));
  return true;
});

/* ---------------- 以 CamKuma 閱讀器開啟 PDF ---------------- */
const NATIVE_FLAG = 'camkuma=native';
const PDF_URL_RE = /^(?:https?|file|ftp):\/\/[^#?]*\.pdf(?:[?#]|$)/i;
const bypass = new Set();

function viewerUrl(src) {
  const hashIdx = src.indexOf('#');
  const base = hashIdx >= 0 ? src.slice(0, hashIdx) : src;
  const hash = hashIdx >= 0 ? src.slice(hashIdx) : '';
  return chrome.runtime.getURL('viewer/viewer.html') + '?src=' + encodeURIComponent(base) + hash;
}

function stripHash(u) { const i = u.indexOf('#'); return i >= 0 ? u.slice(0, i) : u; }

async function redirectToViewer(tabId, url) {
  const s = await CK.getSettings();
  if (!s.autoOpenPdf) return;
  chrome.tabs.update(tabId, { url: viewerUrl(url) }).catch(() => {});
}

chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId !== 0) return;
  if (d.url.includes(NATIVE_FLAG)) { bypass.add(d.tabId + '|' + stripHash(d.url)); return; }
  if (PDF_URL_RE.test(d.url)) redirectToViewer(d.tabId, d.url);
});

chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (d.type !== 'main_frame' || d.statusCode >= 400) return;
  if (PDF_URL_RE.test(d.url) || d.url.includes(NATIVE_FLAG)) return;
  if (bypass.has(d.tabId + '|' + stripHash(d.url))) return;
  const h = (d.responseHeaders || []).reduce((o, x) => { o[x.name.toLowerCase()] = x.value || ''; return o; }, {});
  const type = (h['content-type'] || '').toLowerCase();
  if (!/^application\/(x-)?pdf/.test(type)) return;
  if (/attachment/i.test(h['content-disposition'] || '')) return;
  redirectToViewer(d.tabId, d.url);
}, { urls: ['<all_urls>'], types: ['main_frame'] }, ['responseHeaders']);

chrome.runtime.onInstalled.addListener(async (details) => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({ settings: CK.DEFAULTS });
  chrome.alarms.create('camkuma-auto-sync', { periodInMinutes: 15 });
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('camkuma-auto-sync', { periodInMinutes: 15 });
});
