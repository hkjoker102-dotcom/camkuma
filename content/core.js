/* CamKuma 核心：自動藍黃標示系統、點字查詢（劍橋發音）、AI 解析追問、單詞爆炸。
 * 同時用於一般網頁（content script）、YouTube 字幕以及 PDF 閱讀器頁面（viewer.html）。 */
(() => {
  if (window.__camkumaLoaded) return;

  // YouTube 會建立空白或播放器輔助 iframe，僅在頂層頁面執行以節省資源
  if (window.self !== window.top) {
    const isYtHost = /(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname);
    let ytAncestor = false;
    try {
      const anc = location.ancestorOrigins;
      if (anc) {
        for (let i = 0; i < anc.length; i++) {
          if (/(^|\.)youtube(?:-nocookie)?\.com$/i.test(new URL(anc[i]).hostname)) { ytAncestor = true; break; }
        }
      }
    } catch (e) {}
    if (isYtHost || ytAncestor) return;
  }

  window.__camkumaLoaded = true;

  const CK = globalThis.CK;
  let settings = Object.assign({}, CK.DEFAULTS);
  let vocab = {};
  let token = 0;
  let host = null, shadow = null, card = null, explodeModal = null, aiModal = null, floatBar = null, toastEl = null;
  let openedAt = 0;
  let currentCardView = null;      // 目前開啟中的單字卡視圖
  let hoveredExplodeItem = null;   // 單詞爆炸視窗內滑鼠所在的單字卡
  let lastHovered = null;          // { clientX, clientY } 給 Alt+E 單詞爆炸使用
  let currentBlueWords = new Set();// 目前頁面上標為藍色的未知單字（供一鍵已讀）
  let videoPauseHook = null;       // YouTube 字幕自動暫停鉤子
  const IS_PDF = document.documentElement.classList.contains('camkuma-pdf');
  const IS_YT = /(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname);

  const send = (msg) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
        else resolve(r);
      });
    } catch (e) { resolve({ error: String(e) }); }
  });

  /* ======================= 設定與生字本同步 ======================= */
  chrome.storage.local.get(['settings', 'vocab'], (r) => {
    settings = Object.assign({}, CK.DEFAULTS, r.settings || {});
    vocab = r.vocab || {};
    syncFloatBar();
    scheduleHighlight(true);
  });

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.settings) {
      settings = Object.assign({}, CK.DEFAULTS, ch.settings.newValue || {});
      syncFloatBar();
      if (!isActive()) closeCard();
    }
    if (ch.vocab) vocab = ch.vocab.newValue || {};
    if (ch.settings || ch.vocab) scheduleHighlight(true);
  });

  function isActive() {
    return settings.enabled && !settings.disabledHosts.includes(location.hostname);
  }

  /* ======================= DOM 工具 ======================= */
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

  // 安全渲染簡易 Markdown（粗體、行內程式碼、換行），絕不使用 innerHTML
  function renderMarkdown(container, text) {
    container.replaceChildren();
    const lines = String(text || '').split('\n');
    lines.forEach((line, idx) => {
      if (idx > 0) container.append(document.createElement('br'));
      const trimmed = line.trim();
      if (/^#{1,3}\s+/.test(trimmed)) {
        const strong = h('div', { class: 'md-h' }, trimmed.replace(/^#{1,3}\s+/, ''));
        container.append(strong);
        return;
      }
      // 切分 **bold** 與 `code`
      const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
      for (const p of parts) {
        if (!p) continue;
        if (p.startsWith('**') && p.endsWith('**') && p.length > 4) {
          container.append(h('b', {}, p.slice(2, -2)));
        } else if (p.startsWith('`') && p.endsWith('`') && p.length > 2) {
          container.append(h('code', {}, p.slice(1, -1)));
        } else {
          container.append(document.createTextNode(p));
        }
      }
    });
  }

  /* ======================= 取得點擊位置的單字 ======================= */
  const WORD_CH = /[\p{L}\p{M}'’\-]/u;

  function caretFromPoint(x, y) {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p && p.offsetNode) return { node: p.offsetNode, offset: p.offset };
    }
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) return { node: r.startContainer, offset: r.startOffset };
    }
    return null;
  }

  function trimEdges(text, s, e) {
    while (s < e && /['’\-]/.test(text[s])) s++;
    while (e > s && /['’\-]/.test(text[e - 1])) e--;
    return [s, e];
  }

  function wordAt(node, offset, x, y) {
    if (!node || node.nodeType !== Node.TEXT_NODE) return null;
    const text = node.data;
    let s = Math.min(offset, text.length), e = s;
    while (s > 0 && WORD_CH.test(text[s - 1])) s--;
    while (e < text.length && WORD_CH.test(text[e])) e++;
    [s, e] = trimEdges(text, s, e);
    if (e - s < 1 || !/\p{L}/u.test(text.slice(s, e))) return null;
    const range = document.createRange();
    range.setStart(node, s); range.setEnd(node, e);
    if (x != null) {
      const hit = [...range.getClientRects()].some((r) =>
        x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 3 && y <= r.bottom + 3);
      if (!hit) return null;
    }
    const word = text.slice(s, e);
    let part = '';
    if (word.includes('-')) {
      let ps = offset - s, pe = ps;
      while (ps > 0 && word[ps - 1] !== '-') ps--;
      while (pe < word.length && word[pe] !== '-') pe++;
      part = word.slice(ps, pe);
    }
    return { node, start: s, end: e, word, part, range };
  }

  /* ======================= 取得所在句子 ======================= */
  function contextBlock(node) {
    let el = node.parentElement;
    if (!el) return document.body;
    const special = el.closest('.textLayer, #camkuma-yt-bar, .camkuma-yt-cue');
    if (special) return special;
    while (el && el !== document.body && el !== document.documentElement) {
      const d = getComputedStyle(el).display;
      if (!d.startsWith('inline') && d !== 'contents') return el;
      el = el.parentElement;
    }
    return document.body;
  }

  function sentenceInfoAround(node, s, e) {
    try {
      const block = contextBlock(node);
      const isPdf = block.classList.contains('textLayer');
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => /^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.parentElement && n.parentElement.tagName)
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
      });
      const segments = []; // { node, startOff, endOff, text }
      let full = '', idx = -1, n;
      while ((n = walker.nextNode())) {
        if (n === node) idx = full.length + s;
        const startOff = full.length;
        full += n.data;
        segments.push({ node: n, startOff, endOff: full.length });
        if (isPdf) full += ' ';
        if (full.length > 30000 && idx >= 0) break;
      }
      if (idx < 0) return { sentence: '', range: null };
      const endIdx = idx + (e - s);
      const winStart = Math.max(0, idx - 500);
      const before = full.slice(winStart, idx);
      const after = full.slice(endIdx, endIdx + 500);
      let startRel = 0;
      const reB = /[.!?。！？]+["'”’)\]]*\s+|\n+/g;
      let m;
      while ((m = reB.exec(before))) startRel = m.index + m[0].length;
      let endRel = after.length;
      const mA = /[.!?。！？]+["'”’)\]]*(?:\s|$)|\n/.exec(after);
      if (mA) endRel = mA.index + mA[0].trimEnd().length;
      const absStart = winStart + startRel;
      const absEnd = endIdx + endRel;
      const sentence = full.slice(absStart, absEnd).replace(/\s+/g, ' ').trim();

      let sentRange = null;
      const firstSeg = segments.find((sg) => sg.endOff > absStart);
      const lastSeg = [...segments].reverse().find((sg) => sg.startOff < absEnd);
      if (firstSeg && lastSeg) {
        try {
          sentRange = document.createRange();
          sentRange.setStart(firstSeg.node, Math.max(0, absStart - firstSeg.startOff));
          sentRange.setEnd(lastSeg.node, Math.min(lastSeg.node.data.length, absEnd - lastSeg.startOff));
        } catch (err2) { sentRange = null; }
      }
      return {
        sentence: sentence.length > 500 ? sentence.slice(0, 500) : sentence,
        range: sentRange
      };
    } catch (err) { return { sentence: '', range: null }; }
  }

  /* ======================= 事件：點擊 / 選取 / 快捷鍵 ======================= */
  const SKIP_SEL = 'a[href],button,input,textarea,select,summary,label,[contenteditable=""],[contenteditable="true"],[role="button"],[role="link"],video,audio';

  function insideOurUi(e) {
    return host && e.composedPath && e.composedPath().includes(host);
  }

  document.addEventListener('mousemove', (e) => {
    lastHovered = { clientX: e.clientX, clientY: e.clientY };
  }, { passive: true });

  document.addEventListener('click', (e) => {
    if (!isActive() || e.button !== 0 || insideOurUi(e)) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    if (t.closest('[data-camkuma-ignore]') && !t.closest('#camkuma-yt-sub-text, .camkuma-yt-cue-text')) return;
    const force = e.altKey;
    if (!force && t.closest(SKIP_SEL)) return;
    const c = caretFromPoint(e.clientX, e.clientY);
    if (!c) return;
    const w = wordAt(c.node, c.offset, e.clientX, e.clientY);
    if (!w) return;
    if (force) { e.preventDefault(); e.stopPropagation(); }
    if (t.closest('#camkuma-yt-bar, #camkuma-yt-drawer') && typeof videoPauseHook === 'function') {
      videoPauseHook('lookup');
    }
    const rect = w.range.getBoundingClientRect();
    const si = sentenceInfoAround(w.node, w.start, w.end);
    lookup({
      text: w.word, part: w.part, rect,
      sentence: si.sentence,
      sentenceRange: si.range,
      source: sourceContext(w.node)
    });
  }, true);

  document.addEventListener('mouseup', (e) => {
    if (!isActive() || insideOurUi(e) || e.button !== 0) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (text.length < 2 || text.length > 300 || !/\p{L}/u.test(text)) return;
      const anchor = e.target instanceof Element && e.target.closest('input,textarea,[contenteditable],[data-camkuma-ignore]');
      if (anchor && !anchor.closest('#camkuma-yt-sub-text, .camkuma-yt-cue-text')) return;
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      let sentence = text;
      let sentenceRange = range;
      if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
        const si = sentenceInfoAround(range.startContainer, range.startOffset, range.endOffset);
        if (si.sentence) { sentence = si.sentence; sentenceRange = si.range || range; }
      }
      if (e.target instanceof Element && e.target.closest('#camkuma-yt-bar, #camkuma-yt-drawer') && typeof videoPauseHook === 'function') {
        videoPauseHook('lookup');
      }
      lookup({ text, rect, sentence, sentenceRange, isSelection: true, source: sourceContext(range.startContainer) });
    }, 10);
  }, true);

  document.addEventListener('mousedown', (e) => {
    if (card && !insideOurUi(e)) closeCard();
  }, true);

  function parseLevelShortcut(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return null;
    if (e.key === '`' || e.code === 'Backquote') return 0;
    if (/^[1-5]$/.test(e.key)) return +e.key;
    const m = /^(?:Digit|Numpad)([1-5])$/.exec(e.code || '');
    return m ? +m[1] : null;
  }

  document.addEventListener('keydown', (e) => {
    const rawTarget = (e.composedPath && e.composedPath()[0]) || e.target;
    const inInput = rawTarget instanceof Element &&
      (rawTarget.closest('input,textarea,select,[contenteditable=""],[contenteditable="true"]') || rawTarget.isContentEditable);

    if (e.key === 'Escape') {
      if (aiModal) closeAiModal();
      else if (explodeModal) closeExplode();
      else closeCard();
      return;
    }
    if (e.altKey && (e.key === 'e' || e.key === 'E') && isActive()) {
      e.preventDefault();
      explodeAtCursor();
      return;
    }
    if (inInput || e.isComposing) return;

    const lvKey = parseLevelShortcut(e);
    if (lvKey !== null && isActive()) {
      if (card && card.isConnected && currentCardView && typeof currentCardView.setLevel === 'function') {
        e.preventDefault();
        e.stopPropagation();
        currentCardView.setLevel(lvKey);
      } else if (explodeModal && explodeModal.isConnected && hoveredExplodeItem && typeof hoveredExplodeItem.setLevel === 'function') {
        e.preventDefault();
        e.stopPropagation();
        hoveredExplodeItem.setLevel(lvKey);
      }
    }
  }, true);

  window.addEventListener('scroll', () => {
    if (card && Date.now() - openedAt > 400) closeCard();
  }, { capture: true, passive: true });

  /* ======================= Shadow DOM UI 樣式 ======================= */
  const CARD_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .card, .modal {
      position: fixed; background: #fff; color: #1f2430; border-radius: 14px;
      box-shadow: 0 14px 44px rgba(0,0,0,.24), 0 0 0 1px rgba(0,0,0,.07);
      font: 14px/1.5 -apple-system, "Segoe UI", "Noto Sans TC", "PingFang TC", sans-serif;
      z-index: 2147483647;
    }
    .card { width: 392px; max-height: min(76vh, 660px); overflow-y: auto; padding: 14px 16px 12px; }
    .row { display: flex; align-items: center; gap: 8px; }
    .head { justify-content: space-between; align-items: flex-start; gap: 8px; }
    .word { font-size: 23px; font-weight: 700; line-height: 1.2; word-break: break-word; }
    .x { border: 0; background: none; font-size: 20px; line-height: 1; cursor: pointer; color: #8a90a0; padding: 2px 6px; border-radius: 6px; }
    .x:hover { background: #f0f2f6; }
    .pos { color: #6b7385; font-size: 12px; margin-left: 6px; font-weight: 500; }
    .prons { display: flex; gap: 14px; flex-wrap: wrap; margin: 8px 0 4px; }
    .pron { display: flex; align-items: center; gap: 6px; }
    .region { font-size: 11px; font-weight: 700; color: #fff; background: #6b7280; border-radius: 4px; padding: 1px 6px; cursor: pointer; border: 0; }
    .region.def { background: #1a73e8; box-shadow: 0 0 0 2px rgba(26,115,232,.25); }
    .region.uk.def { background: #c5221f; box-shadow: 0 0 0 2px rgba(197,34,31,.25); }
    .region:hover { opacity: .9; }
    .def-tag { font-size: 10px; color: #1a73e8; font-weight: 700; }
    .ipa { color: #444b5c; font-family: "Lucida Sans Unicode","DejaVu Sans",sans-serif; font-size: 13px; white-space: nowrap; }
    .spk { border: 0; cursor: pointer; width: 26px; height: 26px; border-radius: 50%; background: #e8f0fe; color: #1a73e8; font-size: 13px; display: inline-grid; place-items: center; }
    .spk:hover { background: #d2e3fc; } .spk:disabled { opacity: .35; cursor: default; }
    .src { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 11px; color: #8a90a0; margin-bottom: 6px; }
    .src a, .ext-btn { color: #1a73e8; text-decoration: none; background: #f1f5fe; padding: 1px 6px; border-radius: 5px; font-size: 11px; }
    .ext-btn:hover { background: #dfeafe; }
    .entry { margin-top: 8px; padding-top: 8px; border-top: 1px dashed #e3e6ee; }
    .entry-h { font-weight: 700; margin-bottom: 4px; }
    .sense { margin: 6px 0; }
    .lv { display: inline-block; font-size: 10px; font-weight: 700; padding: 0 5px; border-radius: 4px; background: #e6f4ea; color: #137333; margin-right: 4px; vertical-align: 1px; }
    .guide { color: #6b7385; font-size: 12px; margin-right: 4px; }
    .def { color: #2b3040; }
    .zh { color: #b3261e; font-weight: 600; margin-top: 1px; }
    .eg { color: #5a6175; font-size: 12.5px; margin: 2px 0 0 10px; padding-left: 8px; border-left: 2px solid #dfe3ec; }
    .eg i { font-style: normal; color: #8a90a0; display: block; }
    .more { border: 0; background: none; color: #1a73e8; cursor: pointer; padding: 2px 0; font-size: 12.5px; }
    .muted { color: #8a90a0; font-size: 13px; }
    .ctx { margin-top: 10px; padding: 8px 10px; background: #f6f8fb; border-radius: 8px; font-size: 13px; }
    .ctx b { background: #fff0a0; border-radius: 3px; padding: 0 2px; }
    .ctx .tr { color: #b3261e; margin-top: 4px; }
    .ctx-acts { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
    .pill-btn { border: 1px solid #d5d9e4; background: #fff; color: #2b3040; border-radius: 7px; padding: 3px 8px; font-size: 12px; cursor: pointer; }
    .pill-btn:hover { background: #edf2fd; border-color: #aac4f5; color: #175bc2; }
    .ai-box { margin-top: 8px; padding: 8px 10px; background: #f4f7ff; border: 1px solid #dce6ff; border-radius: 9px; font-size: 13px; }
    .ai-box-h { display: flex; justify-content: space-between; align-items: center; font-weight: 700; color: #1d4ed8; font-size: 12px; margin-bottom: 4px; }
    .ai-out { color: #1e293b; line-height: 1.55; white-space: normal; word-break: break-word; }
    .levels { display: flex; gap: 5px; margin-top: 10px; align-items: center; flex-wrap: wrap; }
    .levels .lbl { font-size: 12px; color: #6b7385; margin-right: 2px; }
    .lvbtn { min-width: 30px; height: 28px; padding: 0 7px; border-radius: 8px; border: 1px solid #d5d9e4; background: #fff; cursor: pointer; font-weight: 700; color: #3c4257; font-size: 12.5px; }
    .lvbtn:hover { background: #f0f2f6; }
    .lvbtn.on { color: #fff; border-color: transparent; }
    .lvbtn.on[data-l="0"] { background: #64748b; color: #fff; }
    .lvbtn.on[data-l="1"] { background: #eab308; color: #3b2a00; }
    .lvbtn.on[data-l="2"] { background: #facc15; color: #3b2a00; }
    .lvbtn.on[data-l="3"] { background: #fde047; color: #3b2a00; }
    .lvbtn.on[data-l="4"] { background: #fef08a; color: #3b2a00; border: 1px solid #60a5fa; }
    .lvbtn.on[data-l="5"] { background: #22c55e; color: #fff; }
    .lv-hint { font-size: 11px; color: #8a90a0; margin-top: 4px; }
    .del { margin-left: auto; border: 0; background: none; cursor: pointer; color: #b3261e; font-size: 12px; }
    textarea { width: 100%; margin-top: 8px; min-height: 44px; border: 1px solid #d5d9e4; border-radius: 8px; padding: 6px 8px; font: inherit; font-size: 13px; resize: vertical; }
    .spin { color: #8a90a0; padding: 8px 0; }

    /* AI 解析與追問視窗 */
    .ai-win { width: min(460px, 92vw); max-height: 78vh; display: flex; flex-direction: column; right: 24px; bottom: 24px; overflow: hidden; }
    .win-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; background: #f6f8fb; border-bottom: 1px solid #e3e6ee; cursor: move; user-select: none; font-weight: 700; }
    .win-body { padding: 12px 14px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 10px; }
    .ai-sent { padding: 8px 10px; background: #f8fafc; border-left: 3px solid #3b82f6; border-radius: 6px; font-size: 13px; }
    .msg { padding: 8px 10px; border-radius: 10px; font-size: 13.5px; line-height: 1.6; }
    .msg.ai { background: #f4f7ff; border: 1px solid #e0e8ff; }
    .msg.user { background: #eef2f7; align-self: flex-end; max-width: 88%; font-weight: 500; }
    .msg code { background: rgba(0,0,0,.06); padding: 1px 4px; border-radius: 4px; font-size: 12.5px; }
    .md-h { font-weight: 700; color: #1d4ed8; margin-top: 6px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 14px 8px; }
    .chip { border: 1px solid #dbe2f0; background: #f8faff; color: #2563eb; border-radius: 14px; padding: 3px 9px; font-size: 11.5px; cursor: pointer; }
    .chip:hover { background: #e8f0fe; }
    .chat-bar { display: flex; gap: 6px; padding: 10px 14px; border-top: 1px solid #e3e6ee; background: #fff; }
    .chat-bar input { flex: 1; border: 1px solid #d5d9e4; border-radius: 8px; padding: 6px 10px; font: inherit; font-size: 13px; }
    .chat-bar button { border: 0; background: #1a73e8; color: #fff; border-radius: 8px; padding: 6px 12px; cursor: pointer; font: inherit; font-weight: 600; }
    .chat-bar button:disabled { opacity: .5; }

    /* 單詞爆炸視窗 */
    .exp-win { width: min(740px, 94vw); max-height: 82vh; left: 50%; top: 50%; transform: translate(-50%, -50%); display: flex; flex-direction: column; overflow: hidden; }
    .exp-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(215px, 1fr)); gap: 10px; }
    .exp-item { border: 1px solid #e3e6ee; border-radius: 10px; padding: 10px; background: #fff; display: flex; flex-direction: column; gap: 4px; transition: box-shadow .12s; }
    .exp-item:hover { box-shadow: 0 0 0 2px #93c5fd; }
    .exp-item.u { border-left: 4px solid #60a5fa; background: #f8fbff; }
    .exp-item.y { border-left: 4px solid #facc15; background: #fffdf2; }
    .exp-item.k { border-left: 4px solid #22c55e; opacity: .72; }
    .exp-item.ig { border-left: 4px solid #94a3b8; opacity: .65; }
    .exp-w { font-weight: 700; font-size: 15px; cursor: pointer; color: #1f2430; }
    .exp-w:hover { color: #1a73e8; text-decoration: underline; }
    .exp-tr { font-size: 12.5px; color: #b3261e; font-weight: 600; }
    .exp-lv { display: flex; gap: 3px; margin-top: auto; padding-top: 4px; }
    .exp-lv button { flex: 1; border: 1px solid #d5d9e4; background: #fff; border-radius: 6px; padding: 2px 3px; cursor: pointer; font-size: 11px; font-weight: 700; }
    .exp-lv button.on[data-l="0"] { background: #64748b; color: #fff; border-color: transparent; }
    .exp-lv button.on[data-l="1"] { background: #eab308; border-color: transparent; }
    .exp-lv button.on[data-l="2"] { background: #facc15; border-color: transparent; }
    .exp-lv button.on[data-l="3"] { background: #fde047; border-color: transparent; }
    .exp-lv button.on[data-l="4"] { background: #fef08a; border-color: #60a5fa; }
    .exp-lv button.on[data-l="5"] { background: #22c55e; color: #fff; border-color: transparent; }

    /* 右側浮動快捷膠囊 */
    .float {
      position: fixed; right: 14px; bottom: 88px; display: flex; flex-direction: column; gap: 6px;
      background: rgba(255,255,255,.94); backdrop-filter: blur(10px);
      border: 1px solid rgba(0,0,0,.1); border-radius: 22px; padding: 6px;
      box-shadow: 0 6px 22px rgba(0,0,0,.16); z-index: 2147483645;
      font: 13px -apple-system, "Segoe UI", "Noto Sans TC", sans-serif;
    }
    .fbtn {
      width: 34px; height: 34px; border-radius: 50%; border: 0; background: #f4f6fa; cursor: pointer;
      display: grid; place-items: center; font-size: 15px; color: #2b3040; position: relative;
    }
    .fbtn:hover { background: #e8f0fe; color: #1a73e8; }
    .fbtn.on { background: #e8f0fe; color: #1a73e8; }
    .fbtn.know { background: #ecfdf5; color: #15803d; }
    .fbtn.know:hover { background: #d1fae5; }
    .toast {
      position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
      background: #1f2430; color: #fff; padding: 8px 14px; border-radius: 10px;
      box-shadow: 0 8px 24px rgba(0,0,0,.25); font: 13px -apple-system, "Noto Sans TC", sans-serif;
      display: flex; align-items: center; gap: 10px; z-index: 2147483647;
    }
    .toast button { border: 0; background: #60a5fa; color: #0f172a; font-weight: 700; border-radius: 6px; padding: 3px 9px; cursor: pointer; }
  `;

  let sheet = null;
  function getSheet() {
    if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(CARD_CSS); }
    return sheet;
  }

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('camkuma-root');
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;z-index:2147483647;';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.adoptedStyleSheets = [getSheet()];
    (document.body || document.documentElement).appendChild(host);
  }

  function showToast(text, undoFn) {
    ensureHost();
    if (toastEl) toastEl.remove();
    toastEl = h('div', { class: 'toast' }, h('span', {}, text));
    if (undoFn) {
      toastEl.append(h('button', {
        onclick: async () => {
          toastEl && toastEl.remove(); toastEl = null;
          await undoFn();
        }
      }, '復原'));
    }
    shadow.append(toastEl);
    setTimeout(() => { if (toastEl) { toastEl.remove(); toastEl = null; } }, 6000);
  }

  /* ======================= 浮動快捷膠囊 ======================= */
  function syncFloatBar() {
    if (!document.body && !document.documentElement) return;
    if (!settings.showFloatingBar || settings.disabledHosts.includes(location.hostname)) {
      if (floatBar) { floatBar.remove(); floatBar = null; }
      return;
    }
    ensureHost();
    if (floatBar && floatBar.isConnected) {
      const toggleBtn = floatBar.querySelector('[data-act="toggle"]');
      if (toggleBtn) toggleBtn.classList.toggle('on', !!settings.highlight);
      return;
    }
    floatBar = h('div', { class: 'float' },
      h('button', {
        class: 'fbtn' + (settings.highlight ? ' on' : ''),
        'data-act': 'toggle',
        title: '切換藍黃單字標示',
        onclick: async () => {
          const next = await CK.setSettings({ highlight: !settings.highlight });
          settings = next;
          syncFloatBar();
          scheduleHighlight(true);
        }
      }, '🐻'),
      h('button', {
        class: 'fbtn know',
        title: '將目前頁面的藍字全部標記為已學會 ✓',
        onclick: () => markPageBlueKnown()
      }, '✓'),
      h('button', {
        class: 'fbtn',
        title: '單詞爆炸 (Alt+E)：解析目前句子所有生詞',
        onclick: () => explodeAtCursor()
      }, '💥'),
      h('button', {
        class: 'fbtn',
        title: '複習練習：複習本頁／本書／未學會單字',
        onclick: () => openReviewPage()
      }, '🎯'),
      h('button', {
        class: 'fbtn',
        title: '開啟 CamKuma 控制台（書庫 / 單字本 / 同步 / AI）',
        onclick: () => send({ type: 'openDashboard' })
      }, '⚙')
    );
    // 支援上下拖曳調整位置
    let dragging = false, startY = 0, startBottom = 88;
    floatBar.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      startY = e.clientY;
      startBottom = parseFloat(getComputedStyle(floatBar).bottom) || 88;
      dragging = false;
      const move = (ev) => {
        if (Math.abs(ev.clientY - startY) > 6) dragging = true;
        if (dragging) {
          const nb = Math.max(16, Math.min(window.innerHeight - 210, startBottom - (ev.clientY - startY)));
          floatBar.style.bottom = nb + 'px';
        }
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        if (dragging) setTimeout(() => { dragging = false; }, 0);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    shadow.append(floatBar);
  }

  function closeCard() {
    token++;
    currentCardView = null;
    if (card) { card.remove(); card = null; }
  }

  function closeExplode() {
    hoveredExplodeItem = null;
    if (explodeModal) { explodeModal.remove(); explodeModal = null; }
    clearSentenceHighlight();
  }

  function closeAiModal() {
    if (aiModal) { aiModal.remove(); aiModal = null; }
    clearSentenceHighlight();
  }

  function place(rect) {
    if (!card) return;
    const W = 392, margin = 10;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = Math.min(Math.max(margin, rect.left + rect.width / 2 - W / 2), vw - W - margin);
    card.style.left = left + 'px';
    const ch = card.offsetHeight;
    let top = rect.bottom + 10;
    if (top + ch > vh - margin) {
      const above = rect.top - 10 - ch;
      top = above >= margin ? above : Math.max(margin, vh - ch - margin);
    }
    card.style.top = top + 'px';
  }

  function makeDraggable(win, handle) {
    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const r = win.getBoundingClientRect();
      win.style.transform = 'none';
      win.style.right = 'auto';
      win.style.bottom = 'auto';
      win.style.left = r.left + 'px';
      win.style.top = r.top + 'px';
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const move = (ev) => {
        win.style.left = Math.max(4, Math.min(window.innerWidth - r.width - 4, ev.clientX - dx)) + 'px';
        win.style.top = Math.max(4, Math.min(window.innerHeight - 50, ev.clientY - dy)) + 'px';
      };
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  }

  /* ======================= 來源追蹤 (書本 / 頁碼 / 網址) ======================= */
  function sourceContext(node) {
    let el = null;
    if (node) el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    const pageEl = el && el.closest ? el.closest('.page[data-n]') : null;
    let page = pageEl ? Number(pageEl.getAttribute('data-n') || 0) : 0;
    const u = new URL(location.href);
    let srcKey = location.origin + location.pathname;
    if (u.pathname.endsWith('/viewer/viewer.html')) {
      const bid = u.searchParams.get('id');
      const psrc = u.searchParams.get('src');
      if (bid) srcKey = 'pdf:' + bid;
      else if (psrc) srcKey = 'pdfurl:' + psrc.split('#')[0];
      if (!page) {
        const pgInput = document.getElementById('page');
        if (pgInput && Number(pgInput.value) > 0) page = Number(pgInput.value);
      }
    } else if (u.hostname.includes('youtube.com') && u.searchParams.get('v')) {
      srcKey = 'yt:' + u.searchParams.get('v');
    }
    return {
      src: location.href,
      srcKey,
      page: page > 0 ? page : 0,
      title: document.title || srcKey
    };
  }

  function srcFields(ctx) {
    const o = { src: ctx.src, srcKey: ctx.srcKey, title: ctx.title };
    if (ctx.page > 0) o.page = ctx.page;
    return o;
  }

  /* ======================= 查詢流程 ======================= */
  async function lookup(info) {
    const my = ++token;
    openedAt = Date.now();
    const text = info.text.replace(/\s+/g, ' ').trim();
    const key = CK.normalizeWord(text);
    if (!key) return;
    ensureHost();
    if (card) card.remove();
    card = h('div', { class: 'card' });
    shadow.append(card);
    const sent = info.sentence || text;
    const srcCtx = info.source || sourceContext((info.sentenceRange && info.sentenceRange.startContainer) || null);
    const view = {
      info, key, text, my, expanded: false, aiNote: '', aiNoteLoading: false,
      setLevel: async (level) => {
        if (my !== token) return;
        const cur = vocab[key];
        const first = view.dict && view.dict.entries && view.dict.entries[0];
        const pron = first && (first[settings.accent] || first.us || first.uk);
        const s0 = first && first.senses && first.senses[0];
        const extra = cur ? srcFields(srcCtx) : Object.assign({
          sentence: sent,
          ipa: (pron && pron.ipa) || '',
          trans: s0 ? (s0.trans || s0.def) : '',
          pos: (first && first.pos) || ''
        }, srcFields(srcCtx));
        const e = await send({ type: 'vocabSave', word: key, patch: Object.assign({ level }, extra) });
        if (e && !e.error) { vocab[key] = e; scheduleHighlight(true); }
        if (my === token) {
          if (settings.autoHideOnLevel !== false) closeCard();
          else renderCard(view, view.dict);
        }
      }
    };
    currentCardView = view;
    renderCard(view, null);
    place(info.rect);

    // 1) 自動加入生字本（若已存在則保留原本等級並更新出現來源），並立即刷新頁面標示（藍 → 黃）
    if (settings.autoAdd && !vocab[key]) {
      const entry = await send({ type: 'vocabSave', word: key, patch: Object.assign({ level: 1, sentence: info.sentence || '' }, srcFields(srcCtx)) });
      if (entry && !entry.error) {
        vocab[key] = entry;
        scheduleHighlight(true);
      }
    } else if (vocab[key]) {
      const touched = await send({ type: 'vocabSave', word: key, patch: srcFields(srcCtx) });
      if (touched && !touched.error) vocab[key] = touched;
    }
    if (my !== token) return;
    renderCard(view, null);

    // 2) 句子翻譯
    const sentence = info.sentence;
    if (sentence && sentence.toLowerCase() !== key) {
      send({ type: 'translate', text: sentence }).then((r) => {
        if (my !== token) return;
        view.sentenceTr = r && r.text ? r.text : '';
        renderCard(view, view.dict);
      });
    } else if (info.isSelection) {
      send({ type: 'translate', text }).then((r) => {
        if (my !== token) return;
        view.sentenceTr = r && r.text ? r.text : '';
        renderCard(view, view.dict);
      });
    }

    // 3) 若設定開啟「查字時自動附帶 AI 語境簡析」，並行觸發
    if (settings.aiAutoNote && settings.aiApiKey && sentence) {
      fetchAiQuickNote(view);
    }

    // 4) 劍橋字典
    let dict = await send({ type: 'dict', word: key });
    if ((!dict || dict.notFound || dict.error) && info.part && CK.normalizeWord(info.part) !== key) {
      dict = await send({ type: 'dict', word: CK.normalizeWord(info.part) });
    }
    if (my !== token) return;
    view.dict = dict;
    renderCard(view, dict);
    place(info.rect);

    // 5) 寫入音標與釋義至生字本，並播放劍橋發音
    if (dict && dict.entries && dict.entries.length) {
      const first = dict.entries[0];
      const pron = first.us || first.uk;
      const s0 = first.senses[0];
      if (vocab[key]) {
        const updated = await send({
          type: 'vocabSave',
          word: key,
          patch: Object.assign({
            ipa: (pron && pron.ipa) || vocab[key].ipa || '',
            trans: (s0 ? (s0.trans || s0.def) : '') || vocab[key].trans || '',
            pos: first.pos || vocab[key].pos || ''
          }, srcFields(srcCtx))
        });
        if (updated && !updated.error) vocab[key] = updated;
      }
      if (settings.autoPlay) playBest(dict);
    }
  }

  async function fetchAiQuickNote(view) {
    if (view.aiNoteLoading) return;
    view.aiNoteLoading = true;
    view.aiNoteError = '';
    renderCard(view, view.dict);
    const tpl = settings.aiPromptNote ||
      '你是一位精通英文教學的雙語老師。請用繁體中文簡潔說明單字或片語「{word}」在以下句子中的語境含義、詞性與文法用法（約 40–80 字，條列重點即可）：\n句子：{sentence}';
    const prompt = tpl.replace(/\{word\}/g, view.text).replace(/\{sentence\}/g, view.info.sentence || view.text).replace(/\{lang\}/g, settings.transLang || 'zh-TW');
    const res = await send({ type: 'aiChat', messages: [{ role: 'user', content: prompt }], maxTokens: 320 });
    view.aiNoteLoading = false;
    if (res && res.error) view.aiNoteError = res.error;
    else view.aiNote = (res && res.text) || '';
    if (view.my === token) {
      renderCard(view, view.dict);
      place(view.info.rect);
    }
  }

  function bestAudio(dict, accent) {
    const pick = (acc) => {
      for (const e of dict.entries) if (e[acc] && e[acc].audio) return e[acc].audio;
      return '';
    };
    const other = accent === 'uk' ? 'us' : 'uk';
    return pick(accent) || pick(other);
  }
  function playBest(dict) {
    const url = bestAudio(dict, settings.accent);
    if (url) send({ type: 'play', url });
  }

  function highlightIn(sentence, key) {
    const out = [];
    const esc = key.split(' ').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const re = new RegExp(`(^|[^\\p{L}])(${esc}(?:'s|’s|s|es|ed|ing|d)?)(?=$|[^\\p{L}])`, 'iu');
    const m = re.exec(sentence);
    if (!m) return [sentence];
    const s = m.index + m[1].length;
    out.push(sentence.slice(0, s), h('b', {}, m[2]), sentence.slice(s + m[2].length));
    return out;
  }

  function renderCard(view, dict) {
    if (!card) return;
    const { key, text } = view;
    const scrollTop = card.scrollTop;
    card.replaceChildren();

    const first = dict && dict.entries && dict.entries[0];
    const heading = (first && first.hw && first.hw.toLowerCase() === key) ? first.hw : text;
    card.append(h('div', { class: 'row head' },
      h('div', {}, h('span', { class: 'word' }, heading),
        first && first.pos ? h('span', { class: 'pos' }, first.pos) : null),
      h('button', { class: 'x', title: '關閉 (Esc)', onclick: closeCard }, '×')));

    if (!dict) {
      card.append(h('div', { class: 'spin' }, '正在查詢劍橋字典…'));
    } else if (dict.entries && dict.entries.length) {
      const pr = h('div', { class: 'prons' });
      for (const acc of ['uk', 'us']) {
        const e = dict.entries.find((x) => x[acc] && (x[acc].audio || x[acc].ipa));
        if (!e) continue;
        const p = e[acc];
        const isDef = settings.accent === acc;
        pr.append(h('div', { class: 'pron' },
          h('button', {
            class: 'region ' + acc + (isDef ? ' def' : ''),
            title: isDef ? '目前預設英文口音（點擊重播）' : `設為預設${acc === 'uk' ? '英式 (UK)' : '美式 (US)'}口音並播放`,
            onclick: async () => {
              if (!isDef) {
                settings = await CK.setSettings({ accent: acc });
                renderCard(view, view.dict);
                showToast(`預設英文口音：${acc === 'uk' ? '英式 UK' : '美式 US'}`);
              }
              if (p.audio) send({ type: 'play', url: p.audio });
            }
          }, acc.toUpperCase() + (isDef ? ' ★' : '')),
          p.ipa ? h('span', { class: 'ipa' }, '/' + p.ipa + '/') : null,
          h('button', { class: 'spk', title: '播放劍橋發音', disabled: !p.audio,
            onclick: () => p.audio && send({ type: 'play', url: p.audio }) }, '🔊')));
      }
      card.append(pr);

      const srcRow = h('div', { class: 'src' }, '劍橋字典：',
        h('a', { href: dict.url, target: '_blank', rel: 'noopener' }, dict.lemma ? `原形 ${dict.lemma}` : '開啟原頁'));
      for (const b of (settings.externalButtons || [])) {
        if (!b || !b.name || !b.url) continue;
        const href = b.url.replace(/\{word\}/g, encodeURIComponent(heading));
        srcRow.append(h('a', { class: 'ext-btn', href, target: '_blank', rel: 'noopener' }, b.name));
      }
      card.append(srcRow);

      const limit = view.expanded ? 99 : 2;
      let hidden = 0;
      dict.entries.forEach((en, idx) => {
        const box = h('div', { class: 'entry' });
        if (dict.entries.length > 1) {
          box.append(h('div', { class: 'entry-h' }, en.hw || heading, en.pos ? h('span', { class: 'pos' }, en.pos) : null));
        }
        const shown = en.senses.slice(0, view.expanded ? 99 : (idx === 0 ? 3 : limit));
        hidden += en.senses.length - shown.length;
        shown.forEach((s) => {
          const sense = h('div', { class: 'sense' });
          const top = h('div', {});
          if (s.level) top.append(h('span', { class: 'lv' }, s.level));
          if (s.guide) top.append(h('span', { class: 'guide' }, s.guide));
          top.append(h('span', { class: 'def' }, s.def));
          sense.append(top);
          if (s.trans) sense.append(h('div', { class: 'zh' }, s.trans));
          if (view.expanded) {
            s.examples.slice(0, 2).forEach((ex) => sense.append(h('div', { class: 'eg' }, ex.en, ex.zh ? h('i', {}, ex.zh) : null)));
          } else if (s.examples[0]) {
            sense.append(h('div', { class: 'eg' }, s.examples[0].en));
          }
          box.append(sense);
        });
        card.append(box);
      });
      if (hidden > 0 || !view.expanded) {
        card.append(h('button', { class: 'more', onclick: () => { view.expanded = true; renderCard(view, dict); place(view.info.rect); } },
          hidden > 0 ? `顯示全部釋義與例句（還有 ${hidden} 個）` : '顯示例句翻譯'));
      }
    } else {
      card.append(h('div', { class: 'muted' }, dict.error ? '查詢失敗：' + dict.error : '劍橋字典查無此字，以下顯示翻譯：'));
    }

    // 原句、翻譯與快捷動作（收藏例句 / AI 簡析 / AI 追問 / 單詞爆炸）
    const sent = view.info.sentence || text;
    const ctx = h('div', { class: 'ctx' }, highlightIn(sent, key));
    if (view.sentenceTr) ctx.append(h('div', { class: 'tr' }, view.sentenceTr));
    ctx.append(h('div', { class: 'ctx-acts' },
      h('button', { class: 'pill-btn', onclick: () => fetchAiQuickNote(view) }, view.aiNoteLoading ? '✨ 分析中…' : '✨ AI 語境簡析'),
      h('button', { class: 'pill-btn', onclick: () => openAiModal(heading, sent, view.info.sentenceRange) }, '🧠 AI 解析／追問'),
      h('button', { class: 'pill-btn', onclick: () => openExplode(sent, view.info.sentenceRange) }, '💥 單詞爆炸'),
      h('button', {
        class: 'pill-btn',
        onclick: async () => {
          const r = await send({
            type: 'vocabAddExample',
            word: key,
            example: { sentence: sent, translation: view.sentenceTr || '', note: view.aiNote || '', src: location.href }
          });
          if (r && !r.error) { vocab[key] = r; showToast(`已收藏「${key}」例句`); }
        }
      }, '📌 收藏例句')
    ));
    card.append(ctx);

    // AI 語境簡析結果框
    if (view.aiNoteLoading || view.aiNote || view.aiNoteError) {
      const box = h('div', { class: 'ai-box' },
        h('div', { class: 'ai-box-h' }, h('span', {}, '✨ AI 語境推薦筆記'),
          view.aiNote ? h('button', {
            class: 'pill-btn',
            onclick: async () => {
              const cleanAi = view.aiNote.replace(/\*\*([^*]+)\*\*/g, '$1').trim();
              const curNote = (vocab[key] && vocab[key].note) || '';
              const nextNote = curNote ? (curNote + '\n' + cleanAi) : cleanAi;
              const e = await send({ type: 'vocabSave', word: key, patch: { note: nextNote } });
              if (e && !e.error) { vocab[key] = e; renderCard(view, view.dict); showToast('已存入單字筆記'); }
            }
          }, '📝 填入筆記') : null));
      if (view.aiNoteLoading) box.append(h('div', { class: 'muted' }, '正在生成語境解析…'));
      else if (view.aiNoteError) box.append(h('div', { class: 'zh' }, view.aiNoteError));
      else {
        const out = h('div', { class: 'ai-out' });
        renderMarkdown(out, view.aiNote);
        box.append(out);
      }
      card.append(box);
    }

    // 熟悉度（0 忽略 / 1-4 黃色 / 5 ✓ 已知不標示）與快捷鍵提示
    const cur = vocab[key];
    const lv = h('div', { class: 'levels' }, h('span', { class: 'lbl' }, '熟悉度'));
    CK.LEVELS.forEach((L) => lv.append(h('button', {
      class: 'lvbtn' + (cur && cur.level === L.level ? ' on' : ''), 'data-l': L.level, title: L.title,
      onclick: () => view.setLevel(L.level)
    }, L.label)));
    if (cur) {
      lv.append(h('button', { class: 'del', onclick: async () => {
        await send({ type: 'vocabDelete', word: key });
        delete vocab[key];
        scheduleHighlight(true);
        renderCard(view, view.dict);
      } }, '移除'));
    }
    card.append(lv);
    card.append(h('div', { class: 'lv-hint' }, '快捷鍵：` 忽略 · 1-4 學習中 · 5 ✓（點擊 UK/US 可設預設口音）'));

    if (cur) {
      const ta = h('textarea', { placeholder: '我的筆記…' });
      ta.value = cur.note || '';
      ta.addEventListener('change', async () => {
        const e = await send({ type: 'vocabSave', word: key, patch: { note: ta.value } });
        if (e && !e.error) vocab[key] = e;
      });
      ta.addEventListener('keydown', (e) => e.stopPropagation());
      card.append(ta);
    }
    card.scrollTop = scrollTop;
  }

  /* ======================= AI 句子深度解析 + 連續追問視窗 ======================= */
  function openAiModal(word, sentence, sentenceRange) {
    ensureHost();
    if (aiModal) aiModal.remove();
    setSentenceHighlight(sentenceRange);
    const history = [];
    const body = h('div', { class: 'win-body' },
      h('div', { class: 'ai-sent' }, word ? highlightIn(sentence, CK.normalizeWord(word)) : sentence));
    const input = h('input', { type: 'text', placeholder: '繼續追問（例如：為什麼這裡用過去完成式？換個例句）' });
    const sendBtn = h('button', {}, '發送');
    const head = h('div', { class: 'win-head' },
      h('span', {}, '🧠 AI 句子解析與追問'),
      h('button', { class: 'x', onclick: closeAiModal }, '×'));
    const chips = h('div', { class: 'chips' },
      ['這句的文法重點？', '同義替換表達', '換兩個生活例句', '詞組／片語拆解'].map((q) =>
        h('button', { class: 'chip', onclick: () => askFollowUp(q) }, q)));
    const chatBar = h('div', { class: 'chat-bar' }, input, sendBtn);
    aiModal = h('div', { class: 'modal ai-win' }, head, body, chips, chatBar);
    shadow.append(aiModal);
    makeDraggable(aiModal, head);

    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); askFollowUp(input.value); }
    });
    sendBtn.addEventListener('click', () => askFollowUp(input.value));

    function streamToMsg(messages, msgEl) {
      let acc = '';
      sendBtn.disabled = true;
      const port = chrome.runtime.connect({ name: 'camkuma-ai' });
      const reqId = Math.random().toString(36).slice(2);
      return new Promise((resolve) => {
        port.onMessage.addListener((m) => {
          if (m.id !== reqId) return;
          if (m.delta) {
            acc += m.delta;
            renderMarkdown(msgEl, acc);
            body.scrollTop = body.scrollHeight;
          }
          if (m.done) {
            sendBtn.disabled = false;
            try { port.disconnect(); } catch (e) {}
            resolve(m.full || acc);
          }
          if (m.error) {
            sendBtn.disabled = false;
            msgEl.textContent = '⚠️ ' + m.error;
            try { port.disconnect(); } catch (e) {}
            resolve('');
          }
        });
        port.onDisconnect.addListener(() => { sendBtn.disabled = false; resolve(acc); });
        port.postMessage({ type: 'stream', id: reqId, messages, temperature: 0.6 });
      });
    }

    async function askFollowUp(rawQ) {
      const q = String(rawQ || '').trim();
      if (!q || sendBtn.disabled) return;
      input.value = '';
      body.append(h('div', { class: 'msg user' }, q));
      history.push({ role: 'user', content: q });
      const aiMsg = h('div', { class: 'msg ai' }, '思考中…');
      body.append(aiMsg);
      body.scrollTop = body.scrollHeight;
      const reply = await streamToMsg([
        { role: 'system', content: `你是一位語言學習老師，請用繁體中文清晰回答學習者針對這句英文的問題。\n原句：${sentence}${word ? `\n焦點詞彙：${word}` : ''}` },
        ...history
      ], aiMsg);
      if (reply) history.push({ role: 'assistant', content: reply });
    }

    // 首次自動解析完整句子
    const tpl = settings.aiPromptAnalysis ||
      '請用繁體中文深入解析以下英文句子：\n1. 自然流暢的整句翻譯\n2. 句型結構與文法拆解（分塊講解關鍵詞彙、時態、片語與修飾關係）\n3. 重點單字/片語記憶提示\n\n句子：{sentence}';
    const initPrompt = tpl.replace(/\{sentence\}/g, sentence).replace(/\{word\}/g, word || '').replace(/\{lang\}/g, settings.transLang || 'zh-TW');
    history.push({ role: 'user', content: initPrompt });
    const initMsg = h('div', { class: 'msg ai' }, '正在進行 AI 語法與詞彙拆解…');
    body.append(initMsg);
    streamToMsg([{ role: 'system', content: '你是一位精準、易懂的英文學習助教，擅長用繁體中文做結構化句子解析。' }, ...history], initMsg)
      .then((reply) => { if (reply) history.push({ role: 'assistant', content: reply }); });
  }

  /* ======================= 💥 單詞爆炸（Sentence Explosion） ======================= */
  function extractTargetWordsFromSentence(sentence) {
    const seen = new Set();
    const out = [];
    const re = /[A-Za-z]+(?:['’\-][A-Za-z]+)*/g;
    let m;
    while ((m = re.exec(sentence))) {
      const raw = m[0];
      if (!CK.isTargetWord(raw)) continue;
      const key = CK.normalizeWord(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = vocab[key];
      if (entry && (entry.level === 0 || entry.level >= 5)) continue; // 只炸出未學會的藍字 + 黃字(1-4)
      out.push({ raw, key, entry });
    }
    return out;
  }

  function explodeAtCursor() {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const r = sel.getRangeAt(0);
      const txt = sel.toString().replace(/\s+/g, ' ').trim();
      if (txt && /[A-Za-z]/.test(txt)) return openExplode(txt, r);
    }
    if (lastHovered) {
      const c = caretFromPoint(lastHovered.clientX, lastHovered.clientY);
      if (c && c.node && c.node.nodeType === Node.TEXT_NODE) {
        const si = sentenceInfoAround(c.node, c.offset, c.offset);
        if (si.sentence && /[A-Za-z]/.test(si.sentence)) return openExplode(si.sentence, si.range);
      }
    }
    // 備援：取畫面上第一個有英文藍黃字的可見句（或 YouTube 當前字幕）
    const ytCue = document.querySelector('#camkuma-yt-sub-text');
    if (ytCue && ytCue.textContent.trim()) {
      const r = document.createRange(); r.selectNodeContents(ytCue);
      return openExplode(ytCue.textContent.trim(), r);
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (shouldSkipNode(n, false)) continue;
      const p = n.parentElement;
      if (!p) continue;
      const rect = p.getBoundingClientRect();
      if (rect.bottom > 0 && rect.top < window.innerHeight && /[A-Za-z]{2,}/.test(n.data)) {
        const si = sentenceInfoAround(n, 0, Math.min(3, n.data.length));
        if (si.sentence) return openExplode(si.sentence, si.range);
      }
    }
    showToast('請把滑鼠移到英文句子上按 Alt+E，或先選取一段文字');
  }

  async function openExplode(sentence, sentenceRange) {
    ensureHost();
    closeExplode();
    setSentenceHighlight(sentenceRange);
    const srcCtx = sourceContext(sentenceRange && sentenceRange.startContainer);
    const items = extractTargetWordsFromSentence(sentence);
    const trBox = h('div', { class: 'tr', style: 'color:#b3261e;margin-top:4px;' }, '正在翻譯句子…');
    const grid = h('div', { class: 'exp-grid' });
    const head = h('div', { class: 'win-head' },
      h('span', {}, `💥 單詞爆炸（${items.length} 個未學會單字）`),
      h('button', { class: 'x', onclick: closeExplode }, '×'));
    const actions = h('div', { class: 'ctx-acts' },
      h('button', { class: 'pill-btn', onclick: () => openAiModal('', sentence, sentenceRange) }, '🧠 AI 整句解析'),
      items.length ? h('button', {
        class: 'pill-btn',
        onclick: async () => {
          const r = await send({ type: 'vocabBatchLevel', words: items.map((x) => x.key), level: 5, extra: srcFields(srcCtx) });
          if (r && !r.error) {
            for (const x of items) vocab[x.key] = Object.assign(vocab[x.key] || { word: x.key }, { level: 5 });
            scheduleHighlight(true);
            openExplode(sentence, sentenceRange);
            showToast(`已將本句 ${r.changed} 個單字標為已學會 ✓`, async () => {
              await send({ type: 'vocabRestoreSnapshot', prev: r.prev });
              const cur = await chrome.storage.local.get('vocab');
              vocab = cur.vocab || {};
              scheduleHighlight(true);
            });
          }
        }
      }, '✓ 本句生詞全設已學會') : null,
      h('span', { class: 'muted', style: 'font-size:11px;align-self:center;margin-left:auto;' }, '游標移到單字卡可按 ` / 1-5'));

    const body = h('div', { class: 'win-body' },
      h('div', { class: 'ai-sent' }, sentence, trBox, actions),
      items.length ? grid : h('div', { class: 'muted' }, '這句中的所有單字都已經標記為「已學會 ✓」囉！'));

    explodeModal = h('div', { class: 'modal exp-win' }, head, body);
    shadow.append(explodeModal);
    makeDraggable(explodeModal, head);

    send({ type: 'translate', text: sentence }).then((r) => {
      trBox.textContent = (r && r.text) ? r.text : '';
    });

    // 建立單詞卡片並非同步載入劍橋釋義與發音
    const cardEls = items.map((it) => {
      const cur = vocab[it.key];
      const statusCls = !cur ? 'u' : (cur.level === 0 ? 'ig' : (cur.level >= 5 ? 'k' : 'y'));
      const ipaEl = h('span', { class: 'ipa' }, cur && cur.ipa ? '/' + cur.ipa + '/' : '');
      const spkBtn = h('button', { class: 'spk', title: '劍橋發音', disabled: true }, '🔊');
      const trEl = h('div', { class: 'exp-tr' }, (cur && cur.trans) || '查詢劍橋中…');
      const lvRow = h('div', { class: 'exp-lv' });
      const cardEl = h('div', { class: 'exp-item ' + statusCls },
        h('div', { class: 'row', style: 'justify-content:space-between;' },
          h('span', {
            class: 'exp-w',
            onclick: (e) => lookup({ text: it.raw, rect: e.target.getBoundingClientRect(), sentence, sentenceRange, source: srcCtx })
          }, it.raw),
          h('div', { class: 'row', style: 'gap:4px;' }, ipaEl, spkBtn)),
        trEl,
        lvRow);
      async function setItemLevel(lvVal) {
        const c = vocab[it.key];
        const base = c ? srcFields(srcCtx) : Object.assign({ sentence }, srcFields(srcCtx));
        const e = await send({ type: 'vocabSave', word: it.key, patch: Object.assign({ level: lvVal }, base) });
        if (e && !e.error) { vocab[it.key] = e; scheduleHighlight(true); paintLevels(); }
      }
      function paintLevels() {
        const c = vocab[it.key];
        cardEl.className = 'exp-item ' + (!c ? 'u' : (c.level === 0 ? 'ig' : (c.level >= 5 ? 'k' : 'y')));
        lvRow.replaceChildren();
        CK.LEVELS.forEach((L) => lvRow.append(h('button', {
          class: (c && c.level === L.level ? 'on' : ''), 'data-l': L.level, title: L.title,
          onclick: () => setItemLevel(L.level)
        }, L.label)));
      }
      const itemApi = { setLevel: setItemLevel };
      cardEl.addEventListener('mouseenter', () => { hoveredExplodeItem = itemApi; });
      cardEl.addEventListener('mouseleave', () => { if (hoveredExplodeItem === itemApi) hoveredExplodeItem = null; });
      paintLevels();
      grid.append(cardEl);
      return { it, ipaEl, spkBtn, trEl };
    });

    // 限制並發查劍橋字典（每次最多 4 筆）
    let idx = 0;
    async function worker() {
      while (idx < cardEls.length && explodeModal && explodeModal.isConnected) {
        const item = cardEls[idx++];
        const d = await send({ type: 'dict', word: item.it.key });
        if (!explodeModal || !explodeModal.isConnected) return;
        if (d && d.entries && d.entries.length) {
          const en = d.entries[0];
          const pron = en[settings.accent] || en.us || en.uk;
          const audioUrl = bestAudio(d, settings.accent);
          const s0 = en.senses[0];
          if (pron && pron.ipa) item.ipaEl.textContent = '/' + pron.ipa + '/';
          if (audioUrl) {
            item.spkBtn.disabled = false;
            item.spkBtn.onclick = () => send({ type: 'play', url: audioUrl });
          }
          item.trEl.textContent = s0 ? (s0.trans || s0.def) : '';
        } else {
          item.trEl.textContent = (vocab[item.it.key] && vocab[item.it.key].trans) || '（查無釋義）';
        }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  /* ======================= 一鍵將本頁藍字標為已學會 ======================= */
  async function markPageBlueKnown() {
    if (!currentBlueWords.size) {
      applyHighlights();
    }
    const list = [...currentBlueWords];
    if (!list.length) return showToast('目前畫面上沒有未標記的藍字');
    const srcCtx = sourceContext(null);
    const r = await send({ type: 'vocabBatchLevel', words: list, level: 5, extra: srcFields(srcCtx) });
    if (r && !r.error) {
      for (const w of list) vocab[w] = Object.assign(vocab[w] || { word: w }, { level: 5 });
      scheduleHighlight(true);
      showToast(`已將本頁 ${r.changed} 個藍字標為已學會 ✓`, async () => {
        await send({ type: 'vocabRestoreSnapshot', prev: r.prev });
        const cur = await chrome.storage.local.get('vocab');
        vocab = cur.vocab || {};
        scheduleHighlight(true);
      });
    }
  }

  /* ======================= 收集本頁單字並開啟複習 ======================= */
  function collectPageWords() {
    const out = [];
    const seen = new Set();
    if (!document.body) return out;
    let root = document.body;
    const pgInput = document.getElementById('page');
    if (location.pathname.endsWith('/viewer/viewer.html') && pgInput && Number(pgInput.value) > 0) {
      const pgEl = document.querySelector(`.page[data-n="${Number(pgInput.value)}"]`);
      if (pgEl && pgEl.textContent.trim()) root = pgEl;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (shouldSkipNode(n, IS_YT)) continue;
      const p = n.parentElement;
      if (p && p.closest(UI_SKIP_SEL) && !p.closest('#camkuma-yt-bar, #camkuma-yt-drawer')) continue;
      WORD_RE.lastIndex = 0;
      let m;
      while ((m = WORD_RE.exec(n.data))) {
        const raw = m[0];
        if (!CK.isTargetWord(raw)) continue;
        const key = CK.normalizeWord(raw);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const si = sentenceInfoAround(n, m.index, m.index + raw.length);
        out.push({ word: key, raw, sentence: (si && si.sentence) || '' });
        if (out.length >= 250) return out;
      }
    }
    return out;
  }

  async function openReviewPage() {
    const srcCtx = sourceContext(null);
    const pageWords = collectPageWords();
    await send({
      type: 'openReview',
      seed: {
        scope: 'page',
        srcKey: srcCtx.srcKey,
        src: srcCtx.src,
        title: srcCtx.title,
        page: srcCtx.page || 0,
        pageWords
      }
    });
  }

  /* ======================= 自動顏色標示系統（CSS Custom Highlight API） ======================= */
  function isDarkPage() {
    if (IS_PDF) return false;
    if (IS_YT && document.documentElement.hasAttribute('dark')) return true;
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const bg = getComputedStyle(el).backgroundColor;
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(bg);
      if (m && (m[4] === undefined || parseFloat(m[4]) > 0.2)) {
        const lum = 0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3];
        return lum < 110;
      }
    }
    return false;
  }

  function buildHighlightCss() {
    const dark = isDarkPage();
    if (IS_PDF) {
      return `
        ::highlight(camkuma-u){background-color:rgba(130,190,255,.28);}
        ::highlight(camkuma-l1){background-color:rgba(255,214,80,.36);}
        ::highlight(camkuma-l2){background-color:rgba(255,232,125,.32);}
        ::highlight(camkuma-l3){background-color:rgba(255,244,175,.28);}
        ::highlight(camkuma-l4){background-color:rgba(255,248,205,.18);text-decoration:underline;text-decoration-color:rgba(46,112,173,.8);text-decoration-thickness:2px;}
        ::highlight(camkuma-phrase){background-color:rgba(255,220,100,.34);text-decoration:underline;text-decoration-color:rgba(217,119,6,.8);text-decoration-thickness:1.5px;}
        ::highlight(camkuma-sentence){background-color:rgba(149,95,189,.24);}
      `;
    }
    if (dark) {
      return `
        ::highlight(camkuma-u){background-color:rgba(59,130,246,.36);}
        ::highlight(camkuma-l1){background-color:rgba(234,179,8,.42);}
        ::highlight(camkuma-l2){background-color:rgba(234,179,8,.30);}
        ::highlight(camkuma-l3){background-color:rgba(250,204,21,.22);}
        ::highlight(camkuma-l4){text-decoration:underline;text-decoration-color:#60a5fa;text-decoration-thickness:2px;}
        ::highlight(camkuma-phrase){background-color:rgba(245,158,11,.34);text-decoration:underline;text-decoration-color:#fbbf24;text-decoration-thickness:1.5px;}
        ::highlight(camkuma-sentence){background-color:rgba(168,85,247,.32);}
      `;
    }
    return `
      ::highlight(camkuma-u){background-color:rgba(147,197,253,.42);}
      ::highlight(camkuma-l1){background-color:rgba(253,216,85,.54);}
      ::highlight(camkuma-l2){background-color:rgba(254,232,130,.50);}
      ::highlight(camkuma-l3){background-color:rgba(254,243,172,.48);}
      ::highlight(camkuma-l4){background-color:rgba(254,249,205,.25);text-decoration:underline;text-decoration-color:#2e70ad;text-decoration-thickness:2px;}
      ::highlight(camkuma-phrase){background-color:rgba(253,224,71,.46);text-decoration:underline;text-decoration-color:#d97706;text-decoration-thickness:1.5px;}
      ::highlight(camkuma-sentence){background-color:rgba(149,95,189,.24);}
      ::highlight(camkuma-yt-u){background-color:rgba(59,130,246,.42);}
      ::highlight(camkuma-yt-l1){background-color:rgba(234,179,8,.46);}
      ::highlight(camkuma-yt-l2){background-color:rgba(234,179,8,.34);}
      ::highlight(camkuma-yt-l3){background-color:rgba(250,204,21,.25);}
      ::highlight(camkuma-yt-l4){text-decoration:underline;text-decoration-color:#60a5fa;text-decoration-thickness:2px;}
    `;
  }

  let hlSheet = null, hlCssKey = '';
  let hlTimer = 0, lastHlRun = 0, hlRaf = 0;

  function ensureHlStyle() {
    const css = buildHighlightCss();
    if (!hlSheet) {
      try {
        hlSheet = new CSSStyleSheet();
        hlSheet.replaceSync(css);
        hlCssKey = css;
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, hlSheet];
      } catch (e) {
        const st = document.createElement('style');
        st.id = 'camkuma-hl-style';
        st.textContent = css;
        (document.head || document.documentElement).appendChild(st);
        hlSheet = st;
        hlCssKey = css;
      }
      return;
    }
    if (hlCssKey !== css) {
      hlCssKey = css;
      if (hlSheet instanceof CSSStyleSheet) hlSheet.replaceSync(css);
      else hlSheet.textContent = css;
    }
    if (hlSheet instanceof CSSStyleSheet && !document.adoptedStyleSheets.includes(hlSheet)) {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, hlSheet];
    }
  }

  function setSentenceHighlight(range) {
    if (!window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
    ensureHlStyle();
    if (range) {
      const hl = new Highlight(range);
      hl.priority = 3;
      CSS.highlights.set('camkuma-sentence', hl);
    } else {
      CSS.highlights.delete('camkuma-sentence');
    }
  }
  function clearSentenceHighlight() {
    if (window.CSS && CSS.highlights) CSS.highlights.delete('camkuma-sentence');
  }

  // Throttle + trailing 排程：絕不因頁面持續微幅變動而餓死高亮更新
  function scheduleHighlight(immediate) {
    if (immediate) {
      clearTimeout(hlTimer); hlTimer = 0;
      if (!hlRaf) hlRaf = requestAnimationFrame(() => { hlRaf = 0; lastHlRun = Date.now(); applyHighlights(); });
      return;
    }
    const elapsed = Date.now() - lastHlRun;
    if (elapsed >= 180 && !hlRaf && !hlTimer) {
      hlRaf = requestAnimationFrame(() => { hlRaf = 0; lastHlRun = Date.now(); applyHighlights(); });
      return;
    }
    if (!hlTimer) {
      hlTimer = setTimeout(() => {
        hlTimer = 0;
        lastHlRun = Date.now();
        applyHighlights();
      }, Math.max(40, 180 - elapsed));
    }
  }

  const SKIP_TAGS = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|INPUT|SELECT|OPTION|SVG|CANVAS|VIDEO|AUDIO|CODE|PRE|KBD|SAMP|CAMKUMA-ROOT)$/;
  const UI_SKIP_SEL = 'nav,button,[role="button"],[role="tab"],[role="menuitem"],select';
  const YT_ALLOW_SEL = '#camkuma-yt-bar, #camkuma-yt-drawer, .ytp-caption-window-container, ytd-watch-metadata #title, #description-inner, #comments';

  function shouldSkipNode(n, checkYtScope) {
    const p = n.parentElement;
    if (!p || SKIP_TAGS.test(p.tagName)) return true;
    if (!n.data || !/[A-Za-z]/.test(n.data)) return true;
    if (p.closest('[data-camkuma-ignore], [contenteditable="true"], [contenteditable=""], [aria-hidden="true"]')) {
      if (!p.closest('#camkuma-yt-sub-text, .camkuma-yt-cue-text')) return true;
    }
    if (checkYtScope && IS_YT && !p.closest(YT_ALLOW_SEL)) return true;
    return false;
  }

  const WORD_RE = /[A-Za-z]+(?:['’\-][A-Za-z]+)*/g;
  const ALL_HL_NAMES = ['camkuma-u', 'camkuma-l1', 'camkuma-l2', 'camkuma-l3', 'camkuma-l4', 'camkuma-phrase',
    'camkuma-yt-u', 'camkuma-yt-l1', 'camkuma-yt-l2', 'camkuma-yt-l3', 'camkuma-yt-l4'];

  function applyHighlights() {
    if (!window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
    for (const name of ALL_HL_NAMES) CSS.highlights.delete(name);
    currentBlueWords.clear();
    if (!isActive() || !settings.highlight || !document.body) return;

    const knownMap = new Map();
    const phrases = [];
    for (const [k, v] of Object.entries(vocab)) {
      if (k.includes(' ')) {
        if (v.level > 0 && v.level < 5) phrases.push(k);
      } else {
        knownMap.set(k, v.level);
      }
    }

    // 沒有開啟「未收錄藍字」且生字本內也沒有需要標示的詞時才提早結束
    const hasLearning = [...knownMap.values()].some((l) => l > 0 && l < 5) || phrases.length > 0;
    if (!settings.highlightUnknown && !hasLearning) return;

    ensureHlStyle();
    const buckets = {
      u: [], l1: [], l2: [], l3: [], l4: [], phrase: [],
      yt_u: [], yt_l1: [], yt_l2: [], yt_l3: [], yt_l4: []
    };

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => shouldSkipNode(n, true) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    });

    // 多詞組正則
    let phraseRe = null;
    if (phrases.length) {
      const escaped = phrases.slice(0, 200).map((ph) =>
        ph.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
      );
      phraseRe = new RegExp(`(?<![A-Za-z])(?:${escaped.join('|')})(?![A-Za-z])`, 'gi');
    }

    let n, count = 0;
    while ((n = walker.nextNode())) {
      if (++count > 80000) break;
      const data = n.data;
      const p = n.parentElement;
      const inYtDarkBar = IS_YT && !!p.closest('#camkuma-yt-bar');
      const inUiChrome = settings.highlightSkipUi && !inYtDarkBar && !IS_PDF && !!p.closest(UI_SKIP_SEL);

      // 1. 單字（藍色未收錄 + 黃色熟悉度 1-4；0 忽略與 5 已學會不標示）
      WORD_RE.lastIndex = 0;
      let m;
      while ((m = WORD_RE.exec(data))) {
        const raw = m[0];
        if (!CK.isTargetWord(raw)) continue;
        const norm = CK.normalizeWord(raw);
        if (!norm) continue;
        const lv = knownMap.get(norm);
        if (lv === 0 || lv >= 5) continue; // 忽略與已學會 ✓ 不標示

        let bucketKey = '';
        if (lv >= 1 && lv <= 4) {
          bucketKey = (inYtDarkBar ? 'yt_l' : 'l') + lv;
        } else if (settings.highlightUnknown && !inUiChrome) {
          bucketKey = inYtDarkBar ? 'yt_u' : 'u';
          currentBlueWords.add(norm);
        } else {
          continue;
        }
        const r = new Range();
        r.setStart(n, m.index);
        r.setEnd(n, m.index + raw.length);
        buckets[bucketKey].push(r);
      }

      // 2. 多詞片語（文字節點內）
      if (phraseRe && data.includes(' ')) {
        phraseRe.lastIndex = 0;
        let pm;
        while ((pm = phraseRe.exec(data))) {
          const r = new Range();
          r.setStart(n, pm.index);
          r.setEnd(n, pm.index + pm[0].length);
          buckets.phrase.push(r);
        }
      }
    }

    const reg = (name, arr, priority) => {
      if (!arr.length) return;
      const hl = new Highlight(...arr);
      hl.priority = priority;
      CSS.highlights.set(name, hl);
    };
    reg('camkuma-u', buckets.u, 0);
    reg('camkuma-yt-u', buckets.yt_u, 0);
    for (let l = 1; l <= 4; l++) {
      reg('camkuma-l' + l, buckets['l' + l], 1);
      reg('camkuma-yt-l' + l, buckets['yt_l' + l], 1);
    }
    reg('camkuma-phrase', buckets.phrase, 2);
  }

  function observeDom() {
    if (!document.body) return setTimeout(observeDom, 200);
    new MutationObserver((muts) => {
      if (muts.every((m) => (host && m.target === host) || (m.target instanceof Element && m.target.closest('[data-camkuma-ignore]')))) return;
      scheduleHighlight(false);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  observeDom();

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'camkumaCommand') return;
    if (msg.cmd === 'markPageBlueKnown') { markPageBlueKnown().then(() => sendResponse({ ok: true })); return true; }
    if (msg.cmd === 'explodeAtCursor') { explodeAtCursor(); sendResponse({ ok: true }); }
    if (msg.cmd === 'openReviewPage') { openReviewPage().then(() => sendResponse({ ok: true })); return true; }
  });

  window.__camkuma = {
    rehighlight: (imm) => scheduleHighlight(!!imm),
    closeCard,
    lookup,
    explode: openExplode,
    explodeAtCursor,
    openAiModal,
    markPageBlueKnown,
    openReviewPage,
    collectPageWords,
    setVideoPauseHook: (fn) => { videoPauseHook = fn; }
  };
})();
