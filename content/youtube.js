/* YouTube 字幕增強模組：
 * - 擷取並重組智慧斷句字幕（支援 json3 / xml / vtt 與即時 DOM 備援）
 * - 可選 AI 自動修復無標點字幕
 * - 雙語互動懸浮字幕條 + 可收合時間軸清單
 * - 直接共用 CamKuma core.js 自動藍黃高亮、點字劍橋發音、AI 解析與單詞爆炸 */
(() => {
  if (window.__camkumaYtLoaded) return;
  window.__camkumaYtLoaded = true;

  const CK = globalThis.CK;
  let settings = Object.assign({}, CK.DEFAULTS);
  let currentVid = null;
  let cues = [];                 // [{ startMs, endMs, text, repairedText, tr }]
  let activeIdx = -1;
  let tracks = [];
  let selectedTrackKey = '';
  let drawerOpen = false;
  let hiddenBar = false;
  let pausedByLookup = false;
  let replayEndMs = null;
  let repairing = false;

  let barEl = null, subTextEl = null, subTrEl = null, drawerEl = null, drawerListEl = null, nativeStyleEl = null, toggleBtn = null;
  let lastRenderedKey = '';
  let tickTimer = 0;
  const trCache = new Map();
  let lastDomCaption = '';

  const send = (msg) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
        else resolve(r);
      });
    } catch (e) { resolve({ error: String(e) }); }
  });

  function injectPageScript() {
    if (document.getElementById('camkuma-yt-inj')) return;
    const sc = document.createElement('script');
    sc.id = 'camkuma-yt-inj';
    sc.src = chrome.runtime.getURL('content/yt-injected.js');
    sc.onload = () => sc.remove();
    (document.head || document.documentElement).appendChild(sc);
  }
  injectPageScript();

  chrome.storage.local.get('settings', (r) => {
    settings = Object.assign({}, CK.DEFAULTS, r.settings || {});
    applyNativeCaptionVisibility();
    syncUiState();
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !ch.settings) return;
    settings = Object.assign({}, CK.DEFAULTS, ch.settings.newValue || {});
    applyNativeCaptionVisibility();
    syncUiState();
    renderCurrentCue(true);
  });

  function getVid() {
    if (!location.pathname.startsWith('/watch')) return null;
    return new URLSearchParams(location.search).get('v');
  }

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }

  /* ======================= 字幕解析與智慧斷句 ======================= */
  function decodeEntities(s) {
    return String(s || '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\u200b/g, '');
  }

  function parseJson3(jsonText) {
    let data;
    try { data = JSON.parse(jsonText); } catch (e) { return []; }
    if (!Array.isArray(data?.events)) return [];

    // 拆出詞級／片段級項目，保留時間
    const tokens = [];
    for (const ev of data.events) {
      if (!Array.isArray(ev.segs)) continue;
      const baseMs = Number(ev.tStartMs || 0);
      const durMs = Number(ev.dDurationMs || 2000);
      for (const seg of ev.segs) {
        const raw = decodeEntities(seg.utf8 || '').replace(/\s+/g, ' ');
        if (!raw.trim()) continue;
        const tMs = baseMs + Number(seg.tOffsetMs || 0);
        // 若單一 seg 含多個詞，直接保留為群組或保留時間
        tokens.push({ tMs, endMs: Math.max(tMs + 300, baseMs + durMs), text: raw.trim() });
      }
    }
    if (!tokens.length) return [];

    // 合併成自然句子（遇句末標點、明顯停頓 > 850ms 或達 18 個詞分段）
    const out = [];
    let buf = [];
    let wordCount = 0;
    let segStart = tokens[0].tMs;

    const flush = (endMs) => {
      if (!buf.length) return;
      const text = buf.join(' ').replace(/\s+([,.;!?])/g, '$1').replace(/\s+/g, ' ').trim();
      if (text) out.push({ startMs: segStart, endMs: Math.max(segStart + 600, endMs), text, repairedText: '', tr: '' });
      buf = []; wordCount = 0;
    };

    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (!buf.length) segStart = tk.tMs;
      // 去重：YouTube 滾動字幕偶爾重複上一段最後一詞
      if (buf.length && buf[buf.length - 1] === tk.text) continue;
      buf.push(tk.text);
      wordCount += tk.text.split(/\s+/).length;

      const next = tokens[i + 1];
      const gap = next ? (next.tMs - tk.tMs) : 9999;
      const endsSentence = /[.!?。！？]["'”’)\]]*$/.test(tk.text);
      if (endsSentence || (gap > 1100 && wordCount >= 4) || wordCount >= 18) {
        flush(next ? Math.min(tk.endMs, next.tMs) : tk.endMs);
      }
    }
    flush(tokens[tokens.length - 1].endMs);
    return out;
  }

  function parseXmlOrVtt(text) {
    const out = [];
    if (text.trim().startsWith('<')) {
      const doc = new DOMParser().parseFromString(text, 'text/xml');
      doc.querySelectorAll('text, p').forEach((el) => {
        const start = parseFloat(el.getAttribute('start') || (Number(el.getAttribute('t') || 0) / 1000));
        const dur = parseFloat(el.getAttribute('dur') || (Number(el.getAttribute('d') || 2000) / 1000) || 2);
        const t = decodeEntities(el.textContent).replace(/\s+/g, ' ').trim();
        if (t && !isNaN(start)) {
          out.push({ startMs: start * 1000, endMs: (start + dur) * 1000, text: t, repairedText: '', tr: '' });
        }
      });
      return out;
    }
    // WebVTT 簡易解析
    const blocks = text.split(/\r?\n\r?\n+/);
    const toMs = (ts) => {
      const m = /(?:(\d+):)?(\d+):(\d+)[.,](\d+)/.exec(ts);
      if (!m) return 0;
      return ((+(m[1] || 0) * 3600) + (+m[2] * 60) + (+m[3])) * 1000 + +m[4].padEnd(3, '0').slice(0, 3);
    };
    for (const b of blocks) {
      const lines = b.trim().split(/\r?\n/);
      const idx = lines.findIndex((l) => l.includes('-->'));
      if (idx < 0) continue;
      const [a, c] = lines[idx].split('-->');
      const t = lines.slice(idx + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (t) out.push({ startMs: toMs(a), endMs: toMs(c), text: t, repairedText: '', tr: '' });
    }
    return out;
  }

  function loadCaptionPayload(text) {
    if (!text || !text.trim()) return false;
    let parsed = [];
    if (text.trim().startsWith('{')) parsed = parseJson3(text);
    else parsed = parseXmlOrVtt(text);
    if (!parsed.length) return false;
    cues = parsed;
    activeIdx = -1;
    lastRenderedKey = '';
    buildUi();
    renderDrawer();
    renderCurrentCue(true);
    if (settings.ytAiRepair && settings.aiApiKey) {
      repairCaptionsWithAi();
    }
    return true;
  }

  /* ======================= AI 字幕標點修復 ======================= */
  async function repairCaptionsWithAi() {
    if (repairing || !cues.length) return;
    if (!settings.aiApiKey) {
      alert('請先在 CamKuma 設定填寫 AI API Key，才能使用 AI 修復字幕標點。');
      return;
    }
    repairing = true;
    updateRepairBtn();
    try {
      const BATCH = 35;
      for (let i = 0; i < cues.length; i += BATCH) {
        if (getVid() !== currentVid) break;
        const slice = cues.slice(i, i + BATCH);
        if (slice.every((c) => c.repairedText)) continue;
        // 檢查是否本身已經有完整標點
        const punctCount = slice.filter((c) => /[.!?]/.test(c.text)).length;
        if (punctCount > slice.length * 0.65) {
          slice.forEach((c) => { c.repairedText = c.text; });
          continue;
        }
        const numbered = slice.map((c, j) => `${j}|${c.text}`).join('\n');
        const prompt =
          '以下是自動產生的 YouTube 英文字幕行，缺少標點或大小寫不正確。' +
          '請為每一行補上正確的大小寫、逗號、句號、問號或驚嘆號，但不要刪減或改寫原單字，且必須嚴格保持「編號|修復後文字」逐行對應輸出，不要附加任何說明：\n\n' +
          numbered;
        const res = await send({ type: 'aiChat', messages: [{ role: 'user', content: prompt }], temperature: 0.2, maxTokens: 1600 });
        if (res && res.text) {
          for (const line of res.text.split('\n')) {
            const m = /^(\d+)\s*\|\s*(.+)$/.exec(line.trim());
            if (!m) continue;
            const localIdx = +m[1];
            if (slice[localIdx]) slice[localIdx].repairedText = m[2].trim();
          }
          renderDrawer();
          renderCurrentCue(true);
        }
      }
    } finally {
      repairing = false;
      updateRepairBtn();
    }
  }

  function updateRepairBtn() {
    if (!barEl) return;
    const b = barEl.querySelector('[data-act="repair"]');
    if (b) {
      b.textContent = repairing ? '✨ 修復中…' : '✨ 修標點';
      b.disabled = repairing;
    }
  }

  /* ======================= 攔截與軌道溝通 ======================= */
  document.addEventListener('camkuma_yt_caption_data', (ev) => {
    const d = ev.detail;
    if (!d || !d.text) return;
    if (d.videoId && currentVid && d.videoId !== currentVid) return;
    if (!cues.length) loadCaptionPayload(d.text);
  });

  function queryTracksFromPage() {
    return new Promise((resolve) => {
      const reqId = Math.random().toString(36).slice(2);
      const timer = setTimeout(() => resolve([]), 1500);
      const onRes = (ev) => {
        if (ev.detail && ev.detail.reqId === reqId) {
          document.removeEventListener('camkuma_yt_res_tracks', onRes);
          clearTimeout(timer);
          resolve(ev.detail.tracks || []);
        }
      };
      document.addEventListener('camkuma_yt_res_tracks', onRes);
      document.dispatchEvent(new CustomEvent('camkuma_yt_req_tracks', { detail: { reqId } }));
    });
  }

  function fetchTrackFromPage(baseUrl) {
    return new Promise((resolve) => {
      const reqId = Math.random().toString(36).slice(2);
      const timer = setTimeout(() => resolve({ ok: false }), 6000);
      const onRes = (ev) => {
        if (ev.detail && ev.detail.reqId === reqId) {
          document.removeEventListener('camkuma_yt_res_fetch', onRes);
          clearTimeout(timer);
          resolve(ev.detail);
        }
      };
      document.addEventListener('camkuma_yt_res_fetch', onRes);
      document.dispatchEvent(new CustomEvent('camkuma_yt_req_fetch', { detail: { reqId, baseUrl } }));
    });
  }

  function pickPreferredTrack(list) {
    if (!list.length) return null;
    // 優先選人工英文字幕，其次自動英文字幕，最後任何第一個軌道
    return list.find((t) => /^en/i.test(t.languageCode) && t.kind !== 'asr') ||
      list.find((t) => /^en/i.test(t.languageCode)) ||
      list[0];
  }

  async function initForVideo(vid) {
    currentVid = vid;
    cues = [];
    tracks = [];
    activeIdx = -1;
    lastRenderedKey = '';
    lastDomCaption = '';
    trCache.clear();
    if (!vid || !settings.ytEnabled) {
      destroyUi();
      return;
    }

    buildUi();
    // 稍等播放器初始化取得字幕軌，最多嘗試數次
    for (let attempt = 0; attempt < 8; attempt++) {
      if (getVid() !== vid) return;
      tracks = await queryTracksFromPage();
      if (tracks.length) break;
      await new Promise((r) => setTimeout(r, 700));
    }
    if (getVid() !== vid) return;
    populateTrackSelect();

    if (tracks.length && !cues.length) {
      const chosen = pickPreferredTrack(tracks);
      if (chosen) {
        selectedTrackKey = chosen.languageCode + '|' + chosen.kind;
        const r = await fetchTrackFromPage(chosen.baseUrl);
        if (r && r.ok && r.text) {
          loadCaptionPayload(r.text);
        } else {
          // 觸發一次原生字幕開關讓播放器取得 pot 後再次攔截
          document.dispatchEvent(new CustomEvent('camkuma_yt_kick_cc'));
        }
      }
    }
    startTicker();
  }

  /* ======================= 互動式字幕 UI ======================= */
  const YT_CSS = `
    #camkuma-yt-bar {
      position: absolute; left: 50%; bottom: 58px; transform: translateX(-50%);
      width: min(860px, 94%); z-index: 2147483600;
      background: rgba(15, 18, 26, 0.88); backdrop-filter: blur(10px);
      color: #f8fafc; border-radius: 14px; padding: 10px 16px 12px;
      border: 1px solid rgba(255,255,255,.14); box-shadow: 0 10px 32px rgba(0,0,0,.45);
      font-family: -apple-system, "Segoe UI", "Noto Sans TC", sans-serif;
      text-align: center; pointer-events: auto;
    }
    #camkuma-yt-bar.ck-hidden { display: none !important; }
    #camkuma-yt-ctrl {
      display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 6px;
      margin-bottom: 6px; opacity: .88; font-size: 12px; user-select: none;
    }
    #camkuma-yt-ctrl button, #camkuma-yt-ctrl select {
      background: rgba(255,255,255,.12); color: #e2e8f0; border: 1px solid rgba(255,255,255,.18);
      border-radius: 7px; padding: 2px 8px; cursor: pointer; font-size: 12px; line-height: 1.5;
    }
    #camkuma-yt-ctrl button:hover { background: rgba(255,255,255,.24); color: #fff; }
    #camkuma-yt-ctrl button.on { background: #2563eb; border-color: #60a5fa; color: #fff; }
    #camkuma-yt-sub-text {
      font-size: 20px; font-weight: 600; line-height: 1.48; letter-spacing: .01em;
      user-select: text; cursor: pointer; word-break: break-word;
    }
    #camkuma-yt-sub-tr {
      margin-top: 4px; font-size: 15px; color: #cbd5e1; line-height: 1.4;
    }
    #camkuma-yt-drawer {
      background: #0f172a; color: #f1f5f9; border: 1px solid #334155; border-radius: 12px;
      margin: 10px 0 14px; max-height: 360px; display: none; flex-direction: column; overflow: hidden;
      font-family: -apple-system, "Segoe UI", "Noto Sans TC", sans-serif;
    }
    #camkuma-yt-drawer.open { display: flex; }
    #camkuma-yt-drawer .ck-dh {
      display: flex; align-items: center; justify-content: space-between;
      padding: 8px 12px; background: #1e293b; border-bottom: 1px solid #334155; font-size: 13px; font-weight: 700;
    }
    #camkuma-yt-drawer-list { overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 4px; }
    .camkuma-yt-cue {
      display: flex; gap: 10px; align-items: flex-start; padding: 6px 8px; border-radius: 8px;
      transition: background .15s;
    }
    .camkuma-yt-cue.active { background: rgba(59,130,246,.22); border-left: 3px solid #60a5fa; }
    .camkuma-yt-time {
      flex: none; border: 0; background: rgba(255,255,255,.1); color: #93c5fd; font-size: 12px;
      border-radius: 5px; padding: 2px 6px; cursor: pointer; font-family: monospace;
    }
    .camkuma-yt-time:hover { background: rgba(59,130,246,.4); color: #fff; }
    .camkuma-yt-cue-text { font-size: 14.5px; line-height: 1.5; cursor: pointer; flex: 1; }
    #camkuma-yt-reopen {
      position: fixed; right: 16px; bottom: 20px; z-index: 2147483600;
      background: #1e293b; color: #fff; border: 1px solid #475569; border-radius: 18px;
      padding: 6px 12px; cursor: pointer; font-size: 12.5px; box-shadow: 0 4px 16px rgba(0,0,0,.3);
      display: none;
    }
  `;

  function ensureYtStyles() {
    if (document.getElementById('camkuma-yt-css')) return;
    const st = document.createElement('style');
    st.id = 'camkuma-yt-css';
    st.textContent = YT_CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function applyNativeCaptionVisibility() {
    if (!nativeStyleEl) {
      nativeStyleEl = document.createElement('style');
      nativeStyleEl.id = 'camkuma-yt-native-hide';
      (document.head || document.documentElement).appendChild(nativeStyleEl);
    }
    const shouldHide = settings.ytEnabled && settings.ytHideNative && !hiddenBar && cues.length > 0;
    nativeStyleEl.textContent = shouldHide
      ? '.ytp-caption-window-container { opacity: 0 !important; pointer-events: none !important; }'
      : '';
  }

  function getVideo() {
    return document.querySelector('#movie_player video') || document.querySelector('video');
  }

  function buildUi() {
    if (!settings.ytEnabled) return;
    ensureYtStyles();
    const player = document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
    if (!player) return;

    if (!barEl || !barEl.isConnected) {
      const trackSel = h('select', {
        title: '切換字幕軌道',
        onchange: async (e) => {
          const idx = +e.target.value;
          const tr = tracks[idx];
          if (!tr) return;
          selectedTrackKey = tr.languageCode + '|' + tr.kind;
          cues = [];
          const r = await fetchTrackFromPage(tr.baseUrl);
          if (r && r.ok && r.text) loadCaptionPayload(r.text);
        }
      });

      subTextEl = h('div', { id: 'camkuma-yt-sub-text' }, '');
      subTrEl = h('div', { id: 'camkuma-yt-sub-tr', 'data-camkuma-ignore': '1' }, '');

      const ctrl = h('div', { id: 'camkuma-yt-ctrl', 'data-camkuma-ignore': '1' },
        h('button', { title: '上一句 (J)', onclick: () => jumpCue(-1) }, '◀'),
        h('button', { title: '重播這一句 (R)', onclick: replayCurrent }, '↻'),
        h('button', { title: '下一句 (L)', onclick: () => jumpCue(1) }, '▶'),
        h('button', {
          class: settings.ytAutoPause ? 'on' : '',
          'data-act': 'autopause',
          title: '點字幕單字查字典時自動暫停影片',
          onclick: async () => {
            settings = await CK.setSettings({ ytAutoPause: !settings.ytAutoPause });
            syncUiState();
          }
        }, '⏸ 點字暫停'),
        h('button', {
          class: settings.ytShowBilingual ? 'on' : '',
          'data-act': 'bilingual',
          title: '顯示或隱藏中文翻譯',
          onclick: async () => {
            settings = await CK.setSettings({ ytShowBilingual: !settings.ytShowBilingual });
            syncUiState();
            renderCurrentCue(true);
          }
        }, '譯 雙語'),
        h('button', { 'data-act': 'repair', title: '用 AI 補回英文字幕標點符號', onclick: repairCaptionsWithAi }, '✨ 修標點'),
        h('button', { title: '單詞爆炸：查這句所有生詞', onclick: () => {
          const txt = subTextEl.textContent.trim();
          if (!txt || !window.__camkuma) return;
          const r = document.createRange(); r.selectNodeContents(subTextEl);
          window.__camkuma.explode(txt, r);
        } }, '💥 爆炸'),
        h('button', { title: 'AI 深度解析這句字幕', onclick: () => {
          const txt = subTextEl.textContent.trim();
          if (!txt || !window.__camkuma) return;
          const r = document.createRange(); r.selectNodeContents(subTextEl);
          window.__camkuma.openAiModal('', txt, r);
        } }, '🧠 AI解析'),
        h('button', {
          'data-act': 'drawer',
          title: '開啟／關閉完整字幕時間軸',
          onclick: () => {
            drawerOpen = !drawerOpen;
            if (drawerEl) drawerEl.classList.toggle('open', drawerOpen);
            syncUiState();
          }
        }, '☰ 字幕清單'),
        trackSel,
        h('button', { title: '暫時隱藏字幕條', onclick: () => { hiddenBar = true; syncUiState(); applyNativeCaptionVisibility(); } }, '✕')
      );

      barEl = h('div', { id: 'camkuma-yt-bar' }, ctrl, subTextEl, subTrEl);
      player.appendChild(barEl);

      // 攔截控制列點擊避免誤觸 YouTube 播放切換
      barEl.addEventListener('click', (e) => { e.stopPropagation(); });
      barEl.addEventListener('mousedown', (e) => { e.stopPropagation(); });
    }

    if (!toggleBtn || !toggleBtn.isConnected) {
      toggleBtn = h('button', {
        id: 'camkuma-yt-reopen',
        'data-camkuma-ignore': '1',
        onclick: () => { hiddenBar = false; syncUiState(); applyNativeCaptionVisibility(); }
      }, '🐻 顯示 CamKuma 字幕');
      document.body.appendChild(toggleBtn);
    }

    // 字幕清單面板放在影片下方（#below）頂部
    if (!drawerEl || !drawerEl.isConnected) {
      const below = document.querySelector('#below') || document.querySelector('#primary-inner');
      if (below) {
        drawerListEl = h('div', { id: 'camkuma-yt-drawer-list' });
        drawerEl = h('div', { id: 'camkuma-yt-drawer' },
          h('div', { class: 'ck-dh', 'data-camkuma-ignore': '1' },
            h('span', {}, '🐻 CamKuma 互動字幕清單（點單字直接查劍橋發音，點時間跳轉）'),
            h('button', {
              style: 'background:none;border:0;color:#94a3b8;cursor:pointer;font-size:16px;',
              onclick: () => { drawerOpen = false; drawerEl.classList.remove('open'); syncUiState(); }
            }, '×')),
          drawerListEl);
        below.prepend(drawerEl);
      }
    }

    populateTrackSelect();
    syncUiState();
    applyNativeCaptionVisibility();

    // 註冊點字暫停鉤子
    if (window.__camkuma) {
      window.__camkuma.setVideoPauseHook(() => {
        if (!settings.ytAutoPause) return;
        const v = getVideo();
        if (v && !v.paused) {
          v.pause();
          pausedByLookup = true;
        }
      });
    }
  }

  function populateTrackSelect() {
    if (!barEl) return;
    const sel = barEl.querySelector('select');
    if (!sel) return;
    sel.replaceChildren();
    if (!tracks.length) {
      sel.hidden = true;
      return;
    }
    sel.hidden = false;
    tracks.forEach((t, i) => {
      const label = `${t.name}${t.kind === 'asr' ? ' (自動)' : ''}`;
      const opt = h('option', { value: i }, label);
      if (t.languageCode + '|' + t.kind === selectedTrackKey) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function syncUiState() {
    if (barEl) {
      barEl.classList.toggle('ck-hidden', !settings.ytEnabled || hiddenBar);
      const ap = barEl.querySelector('[data-act="autopause"]');
      const bi = barEl.querySelector('[data-act="bilingual"]');
      const dr = barEl.querySelector('[data-act="drawer"]');
      if (ap) ap.classList.toggle('on', !!settings.ytAutoPause);
      if (bi) bi.classList.toggle('on', !!settings.ytShowBilingual);
      if (dr) dr.classList.toggle('on', drawerOpen);
      if (subTextEl) subTextEl.style.fontSize = (settings.ytFontSize || 20) + 'px';
      if (subTrEl) subTrEl.hidden = !settings.ytShowBilingual;
    }
    if (toggleBtn) toggleBtn.style.display = (settings.ytEnabled && hiddenBar) ? 'block' : 'none';
  }

  function destroyUi() {
    clearInterval(tickTimer); tickTimer = 0;
    if (barEl) { barEl.remove(); barEl = null; }
    if (drawerEl) { drawerEl.remove(); drawerEl = null; }
    if (toggleBtn) { toggleBtn.remove(); toggleBtn = null; }
    applyNativeCaptionVisibility();
  }

  function fmtTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function renderDrawer() {
    if (!drawerListEl) return;
    drawerListEl.replaceChildren();
    cues.forEach((c, idx) => {
      const txt = c.repairedText || c.text;
      drawerListEl.append(h('div', { class: 'camkuma-yt-cue' + (idx === activeIdx ? ' active' : ''), 'data-idx': idx },
        h('button', {
          class: 'camkuma-yt-time',
          'data-camkuma-ignore': '1',
          onclick: () => {
            const v = getVideo();
            if (v) { v.currentTime = c.startMs / 1000; v.play().catch(() => {}); }
          }
        }, fmtTime(c.startMs)),
        h('span', { class: 'camkuma-yt-cue-text' }, txt)
      ));
    });
    window.__camkuma && window.__camkuma.rehighlight(true);
  }

  function findCueIndex(ms) {
    for (let i = 0; i < cues.length; i++) {
      if (ms >= cues[i].startMs && ms <= cues[i].endMs) return i;
    }
    return -1;
  }

  function jumpCue(delta) {
    if (!cues.length) return;
    const v = getVideo();
    if (!v) return;
    const base = activeIdx >= 0 ? activeIdx : 0;
    const next = Math.max(0, Math.min(cues.length - 1, base + delta));
    v.currentTime = cues[next].startMs / 1000 + 0.01;
    renderCurrentCue(true);
  }

  function replayCurrent() {
    if (!cues.length) return;
    const v = getVideo();
    if (!v) return;
    const idx = activeIdx >= 0 ? activeIdx : 0;
    const c = cues[idx];
    if (!c) return;
    replayEndMs = c.endMs;
    v.currentTime = c.startMs / 1000;
    v.play().catch(() => {});
  }

  async function translateCue(text) {
    if (!text) return '';
    if (trCache.has(text)) return trCache.get(text);
    const r = await send({ type: 'translate', text });
    const out = (r && r.text) || '';
    if (out) trCache.set(text, out);
    return out;
  }

  function renderCurrentCue(force) {
    if (!barEl || !subTextEl || !settings.ytEnabled) return;
    const v = getVideo();
    if (!v) return;
    const ms = v.currentTime * 1000;

    if (replayEndMs != null && ms >= replayEndMs) {
      replayEndMs = null;
      v.pause();
    }

    let text = '';
    if (cues.length) {
      const idx = findCueIndex(ms);
      if (idx !== activeIdx || force) {
        activeIdx = idx;
        if (drawerListEl) {
          drawerListEl.querySelectorAll('.camkuma-yt-cue.active').forEach((el) => el.classList.remove('active'));
          if (idx >= 0) {
            const row = drawerListEl.querySelector(`[data-idx="${idx}"]`);
            if (row) {
              row.classList.add('active');
              if (drawerOpen) row.scrollIntoView({ block: 'nearest' });
            }
          }
        }
      }
      if (idx >= 0) text = cues[idx].repairedText || cues[idx].text;
    } else {
      // 即時 DOM 字幕備援
      const nativeSegs = [...document.querySelectorAll('.ytp-caption-segment')];
      const live = nativeSegs.map((s) => s.textContent).join(' ').replace(/\s+/g, ' ').trim();
      if (live) lastDomCaption = live;
      text = live || lastDomCaption;
    }

    const key = (activeIdx >= 0 ? activeIdx + ':' : '') + text;
    if (!force && key === lastRenderedKey) return;
    lastRenderedKey = key;

    subTextEl.textContent = text || (cues.length ? '' : '（開啟影片 CC 字幕後將自動顯示互動雙語字幕）');
    window.__camkuma && window.__camkuma.rehighlight(true);

    if (settings.ytShowBilingual && text) {
      if (trCache.has(text)) {
        subTrEl.textContent = trCache.get(text);
      } else {
        subTrEl.textContent = '';
        translateCue(text).then((tr) => {
          if (lastRenderedKey === key && subTrEl) subTrEl.textContent = tr;
        });
      }
    } else if (subTrEl) {
      subTrEl.textContent = '';
    }
  }

  function startTicker() {
    clearInterval(tickTimer);
    tickTimer = setInterval(() => renderCurrentCue(false), 150);
  }

  // 快捷鍵：J 上一句、L 下一句、R 重播本句
  document.addEventListener('keydown', (e) => {
    if (!settings.ytEnabled || !getVid() || hiddenBar) return;
    if (e.target instanceof Element && e.target.closest('input,textarea,[contenteditable]')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'r' || e.key === 'R') { e.preventDefault(); replayCurrent(); }
    else if (e.key === 'j' || e.key === 'J') { e.preventDefault(); jumpCue(-1); }
    else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); jumpCue(1); }
  });

  // 偵測 YouTube SPA 換頁
  let lastHref = '';
  function checkNav() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const vid = getVid();
    if (vid !== currentVid) {
      initForVideo(vid);
    }
  }
  window.addEventListener('yt-navigate-finish', checkNav);
  setInterval(checkNav, 900);
  checkNav();
})();
