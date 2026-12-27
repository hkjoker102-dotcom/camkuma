/* Offscreen document：負責 (1) 抓取並解析劍橋字典頁面（Service Worker 沒有 DOMParser） (2) 播放劍橋發音 */
let audio = null;

async function fetchCambridge(word, lang) {
  const slug = String(word).toLowerCase().trim().replace(/\s+/g, '-');
  const dict = lang === 'simplified' ? 'english-chinese-simplified' : 'english-chinese-traditional';
  const url = `${CamParse.BASE}/dictionary/${dict}/${encodeURIComponent(slug)}`;
  const res = await fetch(url, { credentials: 'omit', redirect: 'follow' });
  if (!res.ok) return { notFound: true, status: res.status };
  const finalPath = new URL(res.url).pathname.replace(/\/+$/, '');
  // 查無此字時劍橋會導回字典首頁
  if (finalPath === `/dictionary/${dict}` || finalPath.startsWith('/spellcheck')) {
    return { notFound: true };
  }
  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const entries = CamParse.parse(doc);
  if (!entries.length) return { notFound: true };
  return { word, url: res.url, entries };
}

async function play(url) {
  if (!url) throw new Error('No audio URL');
  try { if (audio) audio.pause(); } catch (e) {}
  audio = new Audio(url);
  try {
    await audio.play();
    return { ok: true };
  } catch (firstErr) {
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw firstErr;
    const blobUrl = URL.createObjectURL(await res.blob());
    try { if (audio) audio.pause(); } catch (e) {}
    audio = new Audio(blobUrl);
    audio.onended = () => URL.revokeObjectURL(blobUrl);
    await audio.play();
    return { ok: true, blob: true };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;
  if (msg.type === 'cambridge') {
    fetchCambridge(msg.word, msg.lang).then(sendResponse, (e) => sendResponse({ error: String(e) }));
    return true;
  }
  if (msg.type === 'play') {
    play(msg.url).then(sendResponse, (e) => sendResponse({ error: String(e && e.message || e) }));
    return true;
  }
});
