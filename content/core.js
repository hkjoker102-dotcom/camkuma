/* CamKuma 核心：點字查詢、劍橋發音、生字標示。
 * 同時用於一般網頁（content script）與 PDF 閱讀器頁面（viewer.html）。 */
(() => {
  if (window.__camkumaLoaded) return;
  window.__camkumaLoaded = true;

  const CK = globalThis.CK;
  let settings = Object.assign({}, CK.DEFAULTS);
  let vocab = {};
  let token = 0;               // 避免舊查詢結果覆蓋新查詢
  let host = null, shadow = null, card = null;
  let openedAt = 0;

  const send = (msg) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
        else resolve(r);
      });
    } catch (e) { resolve({ error: String(e) }); } // 擴充功能被重新載入後舊腳本會丟例外
  });

  /* ======================= 設定與生字本同步 ======================= */
  chrome.storage.local.get(['settings', 'vocab'], (r) => {
    settings = Object.assign({}, CK.DEFAULTS, r.settings || {});
    vocab = r.vocab || {};
    scheduleHighlight();
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.settings) settings = Object.assign({}, CK.DEFAULTS, ch.settings.newValue || {});
    if (ch.vocab) vocab = ch.vocab.newValue || {};
    if (ch.settings || ch.vocab) scheduleHighlight();
    if (ch.settings && !isActive()) closeCard();
  });

  function isActive() {
    return settings.enabled && !settings.disabledHosts.includes(location.hostname);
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
    // 確認滑鼠真的點在單字上，而不是空白處
    if (x != null) {
      const hit = [...range.getClientRects()].some((r) =>
        x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2);
      if (!hit) return null;
    }
    const word = text.slice(s, e);
    // 連字號單字：記錄點擊到的片段，查不到整個字時可以退回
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
    const tl = el.closest('.textLayer');
    if (tl) return tl;
    while (el && el !== document.body && el !== document.documentElement) {
      const d = getComputedStyle(el).display;
      if (!d.startsWith('inline') && d !== 'contents') return el;
      el = el.parentElement;
    }
    return document.body;
  }

  function sentenceAround(node, s, e) {
    try {
      const block = contextBlock(node);
      const isPdf = block.classList.contains('textLayer');
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => /^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.parentElement && n.parentElement.tagName)
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
      });
      let full = '', idx = -1, n;
      while ((n = walker.nextNode())) {
        if (n === node) idx = full.length + s;
        full += n.data + (isPdf ? ' ' : '');
        if (full.length > 30000 && idx >= 0) break;
      }
      if (idx < 0) return '';
      const endIdx = idx + (e - s);
      const before = full.slice(Math.max(0, idx - 500), idx);
      const after = full.slice(endIdx, endIdx + 500);
      let start = 0;
      const reB = /[.!?。！？]+["'”’)\]]*\s+|\n+/g;
      let m;
      while ((m = reB.exec(before))) start = m.index + m[0].length;
      let end = after.length;
      const mA = /[.!?。！？]+["'”’)\]]*(?:\s|$)|\n/.exec(after);
      if (mA) end = mA.index + mA[0].trimEnd().length;
      const sentence = (before.slice(start) + full.slice(idx, endIdx) + after.slice(0, end))
        .replace(/\s+/g, ' ').trim();
      return sentence.length > 500 ? sentence.slice(0, 500) : sentence;
    } catch (err) { return ''; }
  }

  /* ======================= 事件：點擊 / 選取 ======================= */
  const SKIP_SEL = 'a[href],button,input,textarea,select,summary,label,[contenteditable=""],[contenteditable="true"],[role="button"],[role="link"],video,audio';

  function insideOurUi(e) {
    return host && e.composedPath && e.composedPath().includes(host);
  }

  document.addEventListener('click', (e) => {
    if (!isActive() || e.button !== 0 || insideOurUi(e)) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return; // 交給 mouseup 處理選取
    const t = e.target;
    if (!(t instanceof Element)) return;
    const force = e.altKey; // Alt+點擊：連結、按鈕上的字也能查
    if (!force && t.closest(SKIP_SEL)) return;
    const c = caretFromPoint(e.clientX, e.clientY);
    if (!c) return;
    const w = wordAt(c.node, c.offset, e.clientX, e.clientY);
    if (!w) return;
    if (force) { e.preventDefault(); e.stopPropagation(); }
    const rect = w.range.getBoundingClientRect();
    lookup({
      text: w.word, part: w.part, rect,
      sentence: sentenceAround(w.node, w.start, w.end)
    });
  }, true);

  document.addEventListener('mouseup', (e) => {
    if (!isActive() || insideOurUi(e) || e.button !== 0) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (text.length < 2 || text.length > 300 || !/\p{L}/u.test(text)) return;
      const anchor = e.target instanceof Element && e.target.closest('input,textarea,[contenteditable]');
      if (anchor) return;
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      let sentence = text;
      if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
        sentence = sentenceAround(range.startContainer, range.startOffset, range.endOffset) || text;
      }
      lookup({ text, rect, sentence, isSelection: true });
    }, 10);
  }, true);

  document.addEventListener('mousedown', (e) => {
    if (card && !insideOurUi(e)) closeCard();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCard(); }, true);
  window.addEventListener('scroll', () => {
    if (card && Date.now() - openedAt > 400) closeCard();
  }, { capture: true, passive: true });

  /* ======================= 彈出卡片 UI ======================= */
  const CARD_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .card { position: fixed; width: 372px; max-height: min(72vh, 620px); overflow-y: auto;
      background: #fff; color: #1f2430; border-radius: 14px; padding: 14px 16px 12px;
      box-shadow: 0 10px 40px rgba(0,0,0,.22), 0 0 0 1px rgba(0,0,0,.06);
      font: 14px/1.5 -apple-system, "Segoe UI", "Noto Sans TC", "PingFang TC", sans-serif; z-index: 2147483647; }
    .row { display: flex; align-items: center; gap: 8px; }
    .head { justify-content: space-between; align-items: flex-start; }
    .word { font-size: 24px; font-weight: 700; line-height: 1.2; word-break: break-word; }
    .x { border: 0; background: none; font-size: 20px; line-height: 1; cursor: pointer; color: #8a90a0; padding: 2px 6px; border-radius: 6px; }
    .x:hover { background: #f0f2f6; }
    .pos { color: #6b7385; font-size: 12px; margin-left: 6px; font-weight: 500; }
    .prons { display: flex; gap: 14px; flex-wrap: wrap; margin: 8px 0 4px; }
    .pron { display: flex; align-items: center; gap: 6px; }
    .region { font-size: 11px; font-weight: 700; color: #fff; background: #1a73e8; border-radius: 4px; padding: 0 5px; }
    .region.uk { background: #c5221f; }
    .ipa { color: #444b5c; font-family: "Lucida Sans Unicode","DejaVu Sans",sans-serif; font-size: 13px; }
    .spk { border: 0; cursor: pointer; width: 26px; height: 26px; border-radius: 50%; background: #e8f0fe; color: #1a73e8; font-size: 13px; }
    .spk:hover { background: #d2e3fc; } .spk:disabled { opacity: .35; cursor: default; }
    .src { font-size: 11px; color: #8a90a0; margin-bottom: 6px; }
    .src a { color: #1a73e8; text-decoration: none; }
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
    .ctx b { background: #fff2a8; border-radius: 3px; padding: 0 1px; }
    .ctx .tr { color: #b3261e; margin-top: 4px; }
    .levels { display: flex; gap: 6px; margin-top: 12px; align-items: center; }
    .levels .lbl { font-size: 12px; color: #6b7385; margin-right: 2px; }
    .lvbtn { width: 32px; height: 28px; border-radius: 8px; border: 1px solid #d5d9e4; background: #fff; cursor: pointer; font-weight: 700; color: #3c4257; }
    .lvbtn:hover { background: #f0f2f6; }
    .lvbtn.on { color: #fff; border-color: transparent; }
    .lvbtn.on[data-l="1"] { background: #4285f4; } .lvbtn.on[data-l="2"] { background: #f2b600; color:#3a2d00; }
    .lvbtn.on[data-l="3"] { background: #f5c94a; color:#3a2d00; } .lvbtn.on[data-l="4"] { background: #e8d58a; color:#3a2d00; }
    .lvbtn.on[data-l="5"] { background: #34a853; }
    .del { margin-left: auto; border: 0; background: none; cursor: pointer; color: #b3261e; font-size: 12px; }
    textarea { width: 100%; margin-top: 8px; min-height: 44px; border: 1px solid #d5d9e4; border-radius: 8px; padding: 6px 8px; font: inherit; font-size: 13px; resize: vertical; }
    .spin { color: #8a90a0; padding: 8px 0; }
  `;
  let sheet = null;
  function getSheet() {
    if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(CARD_CSS); }
    return sheet;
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

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('camkuma-root');
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;z-index:2147483647;';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.adoptedStyleSheets = [getSheet()];
    (document.body || document.documentElement).appendChild(host);
  }

  function closeCard() {
    token++;
    if (card) { card.remove(); card = null; }
  }

  function place(rect) {
    const W = 372, margin = 10;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = Math.min(Math.max(margin, rect.left + rect.width / 2 - W / 2), vw - W - margin);
    card.style.left = left + 'px';
    const h = card.offsetHeight;
    let top = rect.bottom + 10;
    if (top + h > vh - margin) {
      const above = rect.top - 10 - h;
      top = above >= margin ? above : Math.max(margin, vh - h - margin);
    }
    card.style.top = top + 'px';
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
    const view = { info, key, text, my, expanded: false };
    renderCard(view, null);
    place(info.rect);

    // 1) 自動加入生字本（若已存在則保留原本的等級）
    if (settings.autoAdd && !vocab[key]) {
      const entry = await send({ type: 'vocabSave', word: key, patch: { level: 1, sentence: info.sentence || '', src: location.href, title: document.title } });
      if (entry && !entry.error) vocab[key] = entry;
    }
    if (my !== token) return;
    renderCard(view, null);

    // 2) 句子翻譯（非同步）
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

    // 3) 劍橋字典
    let dict = await send({ type: 'dict', word: key });
    if ((!dict || dict.notFound || dict.error) && info.part && CK.normalizeWord(info.part) !== key) {
      dict = await send({ type: 'dict', word: CK.normalizeWord(info.part) });
    }
    if (my !== token) return;
    view.dict = dict;
    renderCard(view, dict);
    place(info.rect);

    // 4) 儲存音標 / 中文釋義到生字本，並自動播放劍橋發音
    if (dict && dict.entries && dict.entries.length) {
      const first = dict.entries[0];
      const pron = first.us || first.uk;
      const s0 = first.senses[0];
      if (vocab[key]) {
        send({ type: 'vocabSave', word: key, patch: { ipa: (pron && pron.ipa) || '', trans: s0 ? (s0.trans || s0.def) : '', pos: first.pos } });
      }
      if (settings.autoPlay) playBest(dict);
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
      // 發音（全部來自劍橋）
      const pr = h('div', { class: 'prons' });
      for (const acc of ['uk', 'us']) {
        const e = dict.entries.find((x) => x[acc] && (x[acc].audio || x[acc].ipa));
        if (!e) continue;
        const p = e[acc];
        pr.append(h('div', { class: 'pron' },
          h('span', { class: 'region ' + acc }, acc.toUpperCase()),
          p.ipa ? h('span', { class: 'ipa' }, '/' + p.ipa + '/') : null,
          h('button', { class: 'spk', title: '播放劍橋發音', disabled: !p.audio,
            onclick: () => p.audio && send({ type: 'play', url: p.audio }) }, '🔊')));
      }
      card.append(pr);
      card.append(h('div', { class: 'src' }, '發音與釋義：',
        h('a', { href: dict.url, target: '_blank', rel: 'noopener' }, 'Cambridge Dictionary')));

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
      card.append(h('div', { class: 'muted' }, dict.error ? '查詢失敗：' + dict.error : '劍橋字典查無此字，下方為翻譯：'));
      if (!view.sentenceTr && !view.info.sentence) card.append(h('div', { class: 'spin' }, ''));
    }

    // 原句與翻譯
    if (view.info.sentence || view.sentenceTr) {
      const ctx = h('div', { class: 'ctx' }, highlightIn(view.info.sentence || text, key));
      if (view.sentenceTr) ctx.append(h('div', { class: 'tr' }, view.sentenceTr));
      card.append(ctx);
    }

    // 等級 / 筆記
    const cur = vocab[key];
    const lv = h('div', { class: 'levels' }, h('span', { class: 'lbl' }, '熟悉度'));
    CK.LEVELS.forEach((L) => lv.append(h('button', {
      class: 'lvbtn' + (cur && cur.level === L.level ? ' on' : ''), 'data-l': L.level, title: L.title,
      onclick: async () => {
        const e = await send({ type: 'vocabSave', word: key, patch: Object.assign({ level: L.level },
          cur ? {} : { sentence: view.info.sentence || '', src: location.href, title: document.title }) });
        if (e && !e.error) vocab[key] = e;
        renderCard(view, view.dict);
      } }, L.label)));
    if (cur) {
      lv.append(h('button', { class: 'del', onclick: async () => {
        await send({ type: 'vocabDelete', word: key });
        delete vocab[key];
        renderCard(view, view.dict);
      } }, '移除'));
    }
    card.append(lv);

    if (cur) {
      const ta = h('textarea', { placeholder: '我的筆記…' });
      ta.value = cur.note || '';
      ta.addEventListener('change', () => send({ type: 'vocabSave', word: key, patch: { note: ta.value } }));
      ta.addEventListener('keydown', (e) => e.stopPropagation());
      card.append(ta);
    }
    card.scrollTop = scrollTop;
  }

  /* ======================= 生字標示（CSS Custom Highlight API，不修改頁面 DOM） ======================= */
  const HL_CSS = `
    ::highlight(camkuma-l1){background-color:rgba(66,133,244,.30);}
    ::highlight(camkuma-l2){background-color:rgba(255,193,7,.50);}
    ::highlight(camkuma-l3){background-color:rgba(255,213,79,.40);}
    ::highlight(camkuma-l4){background-color:rgba(255,236,153,.45);}
  `;
  let hlSheet = null, hlTimer = 0;

  function installHlStyle() {
    if (hlSheet) return;
    try {
      hlSheet = new CSSStyleSheet();
      hlSheet.replaceSync(HL_CSS);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, hlSheet];
    } catch (e) {
      const st = document.createElement('style');
      st.textContent = HL_CSS;
      (document.head || document.documentElement).appendChild(st);
      hlSheet = st;
    }
  }

  function scheduleHighlight() {
    clearTimeout(hlTimer);
    hlTimer = setTimeout(applyHighlights, 250);
  }

  const WORD_RE = /[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*/gu;
  function applyHighlights() {
    if (!window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
    for (let l = 1; l <= 4; l++) CSS.highlights.delete('camkuma-l' + l);
    if (!isActive() || !settings.highlight || !document.body) return;
    const keys = new Map();
    for (const [k, v] of Object.entries(vocab)) if (v.level < 5 && !k.includes(' ')) keys.set(k, v.level);
    if (!keys.size) return;
    installHlStyle();
    const ranges = { 1: [], 2: [], 3: [], 4: [] };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const p = n.parentElement;
        if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|CAMKUMA-ROOT)$/.test(p.tagName)) return NodeFilter.FILTER_REJECT;
        return n.data.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    let n, count = 0;
    while ((n = walker.nextNode())) {
      if (++count > 60000) break;
      WORD_RE.lastIndex = 0;
      let m;
      const data = n.data;
      while ((m = WORD_RE.exec(data))) {
        const lvl = keys.get(CK.normalizeWord(m[0]));
        if (!lvl) continue;
        const r = new Range();
        r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
        ranges[lvl].push(r);
      }
    }
    for (let l = 1; l <= 4; l++) if (ranges[l].length) CSS.highlights.set('camkuma-l' + l, new Highlight(...ranges[l]));
  }

  function observeDom() {
    if (!document.body) return setTimeout(observeDom, 200);
    new MutationObserver((muts) => {
      if (muts.every((m) => host && m.target === host)) return;
      scheduleHighlight();
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  observeDom();

  window.__camkuma = { rehighlight: scheduleHighlight, closeCard };
})();
