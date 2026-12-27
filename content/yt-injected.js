/* 注入 YouTube 頁面主環境：攔截 timedtext 字幕請求並讀取播放器字幕軌資訊 */
(() => {
  if (window.__camkumaYtInjected) return;
  window.__camkumaYtInjected = true;

  let lastVideoId = null;
  const capturedUrls = [];
  const capturedData = new Map();

  function getVid() {
    try { return new URLSearchParams(location.search).get('v'); } catch (e) { return null; }
  }

  function resetIfChanged() {
    const v = getVid();
    if (v && v !== lastVideoId) {
      lastVideoId = v;
      capturedUrls.length = 0;
      capturedData.clear();
    }
  }

  function emit(name, detail) {
    document.dispatchEvent(new CustomEvent(name, { detail }));
  }

  function handleTimedtext(url, bodyText) {
    resetIfChanged();
    if (!url || !url.includes('/api/timedtext')) return;
    if (!capturedUrls.includes(url)) capturedUrls.push(url);
    if (bodyText && bodyText.trim()) {
      capturedData.set(url, bodyText);
      emit('camkuma_yt_caption_data', { videoId: getVid(), url, text: bodyText });
    }
  }

  // Hook fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function (...args) {
      const res = await origFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || res.url;
        if (reqUrl && reqUrl.includes('/api/timedtext')) {
          res.clone().text().then((txt) => handleTimedtext(reqUrl, txt)).catch(() => {});
        }
      } catch (e) {}
      return res;
    };
  }

  // Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__ckUrl = typeof url === 'string' ? url : '';
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this.__ckUrl && this.__ckUrl.includes('/api/timedtext')) {
      this.addEventListener('load', () => {
        try {
          const text = typeof this.responseText === 'string' ? this.responseText : '';
          handleTimedtext(this.responseURL || this.__ckUrl, text);
        } catch (e) {}
      });
    }
    return origSend.apply(this, arguments);
  };

  function getPlayer() {
    return document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
  }

  function getTracks() {
    resetIfChanged();
    const player = getPlayer();
    const pr = (player && typeof player.getPlayerResponse === 'function' && player.getPlayerResponse()) ||
      window.ytInitialPlayerResponse || null;
    const raw = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return raw.map((t, i) => ({
      index: i,
      baseUrl: t.baseUrl || '',
      languageCode: t.languageCode || '',
      kind: t.kind || '',
      vssId: t.vssId || '',
      name: t.name?.simpleText || t.name?.runs?.map((r) => r.text).join('') || t.languageCode || '字幕'
    }));
  }

  function buildTrackUrl(baseUrl) {
    const u = new URL(baseUrl, location.origin);
    u.searchParams.set('fmt', 'json3');
    // 盡可能補上播放器實際請求使用的 pot / 裝置參數，避免伺服器回傳空字串
    for (let i = capturedUrls.length - 1; i >= 0; i--) {
      try {
        const ref = new URL(capturedUrls[i], location.origin);
        const pot = ref.searchParams.get('pot');
        if (pot && !u.searchParams.get('pot')) {
          u.searchParams.set('pot', pot);
          u.searchParams.set('potc', ref.searchParams.get('potc') || '1');
        }
        for (const k of ['c', 'cver', 'cbr', 'cbrver', 'cplatform', 'cos', 'cosver']) {
          const val = ref.searchParams.get(k);
          if (val && !u.searchParams.get(k)) u.searchParams.set(k, val);
        }
        if (pot) break;
      } catch (e) {}
    }
    return u.toString();
  }

  // 回應內容腳本的軌道查詢與下載請求
  document.addEventListener('camkuma_yt_req_tracks', (ev) => {
    const reqId = ev.detail && ev.detail.reqId;
    emit('camkuma_yt_res_tracks', { reqId, videoId: getVid(), tracks: getTracks(), cachedCount: capturedData.size });
  });

  document.addEventListener('camkuma_yt_req_fetch', async (ev) => {
    const { reqId, baseUrl } = ev.detail || {};
    try {
      // 若快取裡已經有相同 lang/kind 的有效內容，直接用
      for (const [u, txt] of capturedData.entries()) {
        try {
          const cu = new URL(u, location.origin);
          const tu = new URL(baseUrl, location.origin);
          if (cu.searchParams.get('lang') === tu.searchParams.get('lang') &&
              (cu.searchParams.get('kind') || '') === (tu.searchParams.get('kind') || '') &&
              txt.trim().startsWith('{')) {
            emit('camkuma_yt_res_fetch', { reqId, ok: true, text: txt, url: u });
            return;
          }
        } catch (e) {}
      }
      const target = buildTrackUrl(baseUrl);
      const res = await origFetch(target, { credentials: 'include' });
      const text = await res.text();
      if (text && text.trim()) {
        capturedData.set(target, text);
        emit('camkuma_yt_res_fetch', { reqId, ok: true, text, url: target });
      } else {
        emit('camkuma_yt_res_fetch', { reqId, ok: false, error: 'empty' });
      }
    } catch (e) {
      emit('camkuma_yt_res_fetch', { reqId, ok: false, error: String(e) });
    }
  });

  // 切換 YouTube 原生字幕開關一次以觸發播放器自動帶 pot 載入字幕
  document.addEventListener('camkuma_yt_kick_cc', () => {
    const btn = document.querySelector('.ytp-subtitles-button');
    if (btn && btn.getAttribute('aria-pressed') === 'false') {
      btn.click();
    }
  });
})();
