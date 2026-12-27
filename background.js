importScripts('lib/common.js');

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
  await ensureOffscreen();
  return chrome.runtime.sendMessage(Object.assign({ target: 'offscreen' }, msg));
}

/* ---------------- 劍橋字典查詢（含快取） ---------------- */
async function lookupDict(word) {
  const s = await CK.getSettings();
  const key = `d:${s.dictLang}:${word.toLowerCase()}`;
  const cached = (await chrome.storage.local.get(key))[key];
  if (cached) return cached;
  const data = await toOffscreen({ type: 'cambridge', word, lang: s.dictLang });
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

/* ---------------- 生字本（序列化寫入避免多分頁互相覆蓋） ---------------- */
let vocabQueue = Promise.resolve();
function withVocab(fn) {
  const p = vocabQueue.then(async () => {
    const { vocab = {} } = await chrome.storage.local.get('vocab');
    const result = await fn(vocab);
    await chrome.storage.local.set({ vocab });
    return result;
  });
  vocabQueue = p.catch(() => {});
  return p;
}

function vocabSave(word, patch) {
  const key = CK.normalizeWord(word);
  if (!key) return Promise.resolve(null);
  return withVocab((vocab) => {
    const now = Date.now();
    const cur = vocab[key] || { word: key, level: 1, added: now };
    vocab[key] = Object.assign(cur, patch, { updated: now });
    return vocab[key];
  });
}

function vocabDelete(word) {
  const key = CK.normalizeWord(word);
  return withVocab((vocab) => { delete vocab[key]; return true; });
}

function vocabImport(items, overwrite) {
  return withVocab((vocab) => {
    let n = 0;
    for (const it of items) {
      const key = CK.normalizeWord(it.word);
      if (!key) continue;
      if (vocab[key] && !overwrite) continue;
      vocab[key] = Object.assign({ level: 1, added: Date.now() }, it, { word: key });
      n++;
    }
    return n;
  });
}

/* ---------------- 訊息路由 ---------------- */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;
  const run = async () => {
    switch (msg.type) {
      case 'dict': return lookupDict(msg.word);
      case 'translate': return { text: await translate(msg.text) };
      case 'play': await toOffscreen({ type: 'play', url: msg.url }); return { ok: true };
      case 'vocabSave': return vocabSave(msg.word, msg.patch || {});
      case 'vocabDelete': return vocabDelete(msg.word);
      case 'vocabImport': return vocabImport(msg.items || [], !!msg.overwrite);
      case 'clearDictCache': {
        const all = await chrome.storage.local.get(null);
        const keys = Object.keys(all).filter((k) => k.startsWith('d:'));
        await chrome.storage.local.remove(keys);
        return { removed: keys.length };
      }
    }
  };
  run().then(sendResponse, (e) => sendResponse({ error: String(e && e.message || e) }));
  return true;
});

/* ---------------- 以 CamKuma 閱讀器開啟 PDF ---------------- */
// 為什麼要這樣做：Chrome 內建 PDF 檢視器是獨立的外掛頁面，內容腳本無法讀取其中的文字，
// 因此把 PDF 導向我們用 pdf.js 做的閱讀器，才能在 PDF 裡點字查詢。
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

// 網址沒有 .pdf 結尾、但回應標頭是 application/pdf 的情況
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
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});
