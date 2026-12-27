(() => {
  const $ = (s) => document.querySelector(s);
  const rv = (s) => document.querySelector('#review ' + s);

  const FALLBACK_DISTRACTORS = [
    'n. 建築物；構造',
    'v. 考慮；認為',
    'adj. 顯著的；明顯的',
    'v. 建立；設立',
    'n. 環境；周遭狀況',
    'adj. 持續的；穩定的',
    'v. 決定；判定',
    'n. 資源；財力',
    'v. 分析；研究',
    'adj. 複雜的；錯綜的',
    'v. 獲得；取得',
    'n. 影響；效果',
    'v. 促進；提倡',
    'adj. 臨時的；暫時的',
    'n. 策略；方針',
    'v. 解釋；闡明',
    'adj. 必要的；關鍵的',
    'n. 觀點；視角',
    'v. 維持；保持',
    'adj. 有效的；起作用的'
  ];

  let vocab = {};
  let settings = Object.assign({}, CK.DEFAULTS);
  let pdfBooks = [];
  let activeSeed = null;
  let pdfDocCache = new Map();
  let pdfPageCache = new Map();
  let pdfjsPromise = null;
  let poolCandidates = [];
  let scanSeq = 0;

  // 練習工作階段狀態
  let session = null;

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v != null && v !== false) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }

  function getLevel(v) {
    return v && Number.isFinite(Number(v.level)) ? Number(v.level) : null;
  }

  function levelLabel(lv) {
    if (lv == null) return '未收藏';
    const found = CK.LEVELS.find((x) => x.level === lv);
    return found ? found.title : String(lv);
  }

  function send(msg) {
    return chrome.runtime.sendMessage(msg);
  }

  async function getPdfJs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(chrome.runtime.getURL('lib/pdfjs/pdf.min.mjs')).then((mod) => {
        mod.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdfjs/pdf.worker.min.mjs');
        return mod;
      });
    }
    return pdfjsPromise;
  }

  async function extractPdfPageWordsFromBook(bookId, pageNum) {
    const cacheKey = `${bookId}:${pageNum}`;
    if (pdfPageCache.has(cacheKey)) return pdfPageCache.get(cacheKey);
    let doc = pdfDocCache.get(bookId);
    if (!doc) {
      const blob = await PDFDB.getBlob(bookId);
      if (!blob) return [];
      const pdfjsLib = await getPdfJs();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      doc = await pdfjsLib.getDocument({ data: bytes }).promise;
      pdfDocCache.set(bookId, doc);
    }
    if (pageNum < 1 || pageNum > doc.numPages) return [];
    const p = await doc.getPage(pageNum);
    const tc = await p.getTextContent();
    const text = (tc.items || []).map((it) => (it.str || '') + (it.hasEOL ? '\n' : ' ')).join('');
    const sents = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const out = [];
    const seen = new Set();
    const re = /[A-Za-z]+(?:['’\-][A-Za-z]+)*/g;
    for (const s of sents) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(s))) {
        const raw = m[0];
        if (!CK.isTargetWord(raw)) continue;
        const key = CK.normalizeWord(raw);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ word: key, raw, sentence: s.slice(0, 260), page: pageNum });
        if (out.length >= 250) {
          pdfPageCache.set(cacheKey, out);
          return out;
        }
      }
    }
    pdfPageCache.set(cacheKey, out);
    return out;
  }

  function parsePageSpec(spec) {
    const pages = new Set();
    for (const part of String(spec || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
      const m = /^(\d+)\s*[-–~]\s*(\d+)$/.exec(part);
      if (m) {
        const a = Math.min(+m[1], +m[2]);
        const b = Math.min(Math.max(+m[1], +m[2]), a + 50);
        for (let p = a; p <= b; p++) if (p > 0) pages.add(p);
      } else if (/^\d+$/.test(part) && +part > 0) {
        pages.add(+part);
      }
    }
    return pages;
  }

  function wordMatchesSource(entry, srcKey) {
    if (!entry || !srcKey) return false;
    if (entry.srcKey === srcKey) return true;
    if (Array.isArray(entry.sources) && entry.sources.some((s) => s && s.key === srcKey)) return true;
    const legacy = entry.src ? entry.src.split('#')[0] : '';
    if (legacy === srcKey) return true;
    if (srcKey.startsWith('pdf:') && entry.src && entry.src.includes('id=' + srcKey.slice(4))) return true;
    return false;
  }

  function wordMatchesPages(entry, srcKey, pageSet) {
    if (!entry || !pageSet || !pageSet.size) return false;
    if (Array.isArray(entry.sources)) {
      for (const s of entry.sources) {
        if (!s) continue;
        const okKey = !srcKey || s.key === srcKey || (srcKey.startsWith('pdf:') && s.url && s.url.includes('id=' + srcKey.slice(4)));
        if (okKey && s.page && pageSet.has(Number(s.page))) return true;
      }
    }
    if (entry.page && pageSet.has(Number(entry.page))) {
      if (!srcKey || wordMatchesSource(entry, srcKey)) return true;
    }
    return false;
  }

  function formatSourceLabel(item) {
    if (item.bookName) return `📕 ${item.bookName}${item.pages ? ' (' + item.pages + ' 頁)' : ''}`;
    if (item.key.startsWith('yt:')) return `🎬 YouTube · ${item.title || item.key}`;
    if (item.key.startsWith('pdfurl:')) return `📄 ${item.title || item.key.slice(7)}`;
    if (item.key.startsWith('pdf:')) return `📕 ${item.title || item.key}`;
    return `🌐 ${item.title || item.key}`;
  }

  function buildSourceCatalog() {
    const map = new Map();
    for (const b of pdfBooks) {
      const k = 'pdf:' + b.id;
      map.set(k, { key: k, bookId: b.id, bookName: b.name, title: b.name, pages: b.pages || 0, count: 0 });
    }
    for (const v of Object.values(vocab)) {
      const srcs = Array.isArray(v.sources) && v.sources.length
        ? v.sources
        : (v.srcKey || v.src ? [{ key: v.srcKey || (v.src ? v.src.split('#')[0] : ''), title: v.title || '', page: v.page || 0 }] : []);
      const seenHere = new Set();
      for (const s of srcs) {
        let k = s && s.key;
        if (!k) continue;
        if (k.includes('/viewer/viewer.html') && v.src && v.src.includes('id=')) {
          const m = /[?&]id=([^&#]+)/.exec(v.src);
          if (m) k = 'pdf:' + m[1];
        }
        if (seenHere.has(k)) continue;
        seenHere.add(k);
        if (!map.has(k)) map.set(k, { key: k, bookId: k.startsWith('pdf:') ? k.slice(4) : '', title: s.title || v.title || k, count: 0 });
        map.get(k).count++;
      }
    }
    if (activeSeed && activeSeed.srcKey) {
      const k = activeSeed.srcKey;
      if (!map.has(k)) {
        map.set(k, {
          key: k,
          bookId: activeSeed.bookId || (k.startsWith('pdf:') ? k.slice(4) : ''),
          bookName: activeSeed.bookId ? activeSeed.title : '',
          title: activeSeed.title || k,
          pages: activeSeed.totalPages || 0,
          count: 0
        });
      } else if (activeSeed.totalPages && !map.get(k).pages) {
        map.get(k).pages = activeSeed.totalPages;
      }
    }
    return [...map.values()];
  }

  function populateSources() {
    const sel = $('#rvSource');
    if (!sel) return;
    const prev = sel.value;
    const list = buildSourceCatalog();
    sel.replaceChildren();
    sel.append(h('option', { value: '' }, '（全部來源）'));
    for (const item of list) {
      const label = formatSourceLabel(item) + (item.count ? ` — ${item.count} 詞` : '');
      sel.append(h('option', { value: item.key, 'data-book-id': item.bookId || '', 'data-pages': item.pages || 0, 'data-title': item.bookName || item.title || item.key }, label));
    }
    if (activeSeed && activeSeed.srcKey && [...sel.options].some((o) => o.value === activeSeed.srcKey)) {
      sel.value = activeSeed.srcKey;
    } else if (prev && [...sel.options].some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }

  function syncScopeUi() {
    const scope = $('#rvScope').value;
    const srcKey = $('#rvSource').value;
    $('#rvSourceRow').hidden = (scope === 'unlearned' || scope === 'all');
    $('#rvPageRow').hidden = (scope !== 'page' && !(scope === 'source' && srcKey.startsWith('pdf')));
    const opt = $('#rvSource').selectedOptions[0];
    const pages = opt ? Number(opt.getAttribute('data-pages') || 0) : 0;
    $('#rvPageHint').textContent = pages ? `共 ${pages} 頁（例：2 或 1-3）` : '可填單頁（如 3）或範圍（如 1-5）';
  }

  function selectedLevels() {
    const set = new Set();
    document.querySelectorAll('#rvLevels input[type="checkbox"]:checked').forEach((c) => set.add(Number(c.value)));
    return set;
  }

  function paintAccentButtons() {
    if ($('#rvAccentUs')) $('#rvAccentUs').classList.toggle('on', settings.accent !== 'uk');
    if ($('#rvAccentUk')) $('#rvAccentUk').classList.toggle('on', settings.accent === 'uk');
  }

  function sortCandidates(arr, order) {
    const list = arr.slice();
    if (order === 'shuffle') {
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
      return list;
    }
    if (order === 'recent') {
      return list.sort((a, b) => (b.entry?.updated || b.entry?.added || 0) - (a.entry?.updated || a.entry?.added || 0));
    }
    // due: 優先未熟 (1 -> 4)、較少複習或較久未複習、未收藏藍字排後
    return list.sort((a, b) => {
      const la = a.level == null ? 9 : (a.level >= 5 ? 8 : a.level);
      const lb = b.level == null ? 9 : (b.level >= 5 ? 8 : b.level);
      const sa = (a.entry?.reviewCount || 0) * 2 + la;
      const sb = (b.entry?.reviewCount || 0) * 2 + lb;
      if (sa !== sb) return sa - sb;
      return (a.entry?.lastReviewed || 0) - (b.entry?.lastReviewed || 0);
    });
  }

  async function recomputeCandidates() {
    const seq = ++scanSeq;
    const scope = $('#rvScope').value;
    const srcKey = $('#rvSource').value;
    const pageSpec = $('#rvPageInput').value.trim();
    const pageSet = parsePageSpec(pageSpec);
    const levels = selectedLevels();
    const includeBlue = $('#rvIncludeBlue').checked;
    const order = $('#rvOrder').value;

    const matchMap = new Map();
    const seedSentenceMap = new Map();

    // 1) 若從網頁 / PDF 帶入頁面單字，且範圍與頁碼吻合
    const seedMatchesScope = activeSeed && activeSeed.pageWords && activeSeed.pageWords.length &&
      (!srcKey || srcKey === activeSeed.srcKey) &&
      (!pageSet.size || !activeSeed.page || pageSet.has(Number(activeSeed.page)));
    if (seedMatchesScope) {
      for (const pw of activeSeed.pageWords) {
        if (pw && pw.word && pw.sentence && !seedSentenceMap.has(pw.word)) seedSentenceMap.set(pw.word, pw.sentence);
      }
    }

    // 2) 若選定 PDF 書庫書本且填寫頁碼，或整本書無已存單字，直接解析該 PDF 指定頁面
    const opt = $('#rvSource').selectedOptions[0];
    const bookId = (opt && opt.getAttribute('data-book-id')) || (srcKey.startsWith('pdf:') ? srcKey.slice(4) : '');
    const scannedPageWords = new Map(); // key -> { word, sentence, page }
    if ((scope === 'page' || (scope === 'source' && pageSet.size > 0)) && bookId) {
      const targetPages = pageSet.size ? [...pageSet] : (activeSeed && activeSeed.page ? [Number(activeSeed.page)] : [1]);
      $('#rvMatchInfo').textContent = '正在分析 PDF 頁面單字…';
      for (const pNum of targetPages.slice(0, 12)) {
        try {
          const words = await extractPdfPageWordsFromBook(bookId, pNum);
          if (seq !== scanSeq) return;
          for (const w of words) {
            if (!scannedPageWords.has(w.word)) scannedPageWords.set(w.word, w);
          }
        } catch (err) {
          console.warn('PDF parse page error', pNum, err);
        }
      }
    } else if (seedMatchesScope) {
      for (const pw of activeSeed.pageWords) {
        if (pw && pw.word && !scannedPageWords.has(pw.word)) {
          scannedPageWords.set(pw.word, { word: pw.word, sentence: pw.sentence || '', page: activeSeed.page || 0 });
        }
      }
    }

    // 3) 從已收藏 vocab 篩選
    for (const [k, v] of Object.entries(vocab)) {
      const lv = getLevel(v);
      if (lv === 0) continue; // 忽略的字不進入預設複習
      if (scope === 'unlearned' && (lv == null || lv < 1 || lv >= 5)) continue;
      if (scope !== 'unlearned' && !levels.has(lv)) continue;

      if (scope === 'source') {
        if (srcKey && !wordMatchesSource(v, srcKey)) continue;
        if (pageSet.size) {
          const hit = wordMatchesPages(v, srcKey, pageSet) || scannedPageWords.has(k);
          if (!hit) continue;
        }
      } else if (scope === 'page') {
        if (srcKey && !wordMatchesSource(v, srcKey) && !scannedPageWords.has(k)) continue;
        const hit = scannedPageWords.has(k) || (pageSet.size ? wordMatchesPages(v, srcKey, pageSet) : false);
        if (!hit) continue;
      }

      const sc = scannedPageWords.get(k);
      matchMap.set(k, {
        word: k,
        entry: v,
        level: lv,
        sentence: (sc && sc.sentence) || v.sentence || seedSentenceMap.get(k) || '',
        page: (sc && sc.page) || v.page || (activeSeed && activeSeed.page) || 0,
        srcKey: srcKey || v.srcKey || (activeSeed && activeSeed.srcKey) || '',
        title: (opt && opt.getAttribute('data-title')) || v.title || (activeSeed && activeSeed.title) || ''
      });
    }

    // 4) 若為頁面／頁碼範圍，額外統計並可選擇納入未收藏藍字
    let blueCount = 0;
    const blueCandidates = [];
    if (scannedPageWords.size > 0 && (scope === 'page' || scope === 'source')) {
      for (const [k, sc] of scannedPageWords.entries()) {
        if (vocab[k]) continue;
        blueCount++;
        if (includeBlue) {
          blueCandidates.push({
            word: k,
            entry: null,
            level: null,
            sentence: sc.sentence || '',
            page: sc.page || (activeSeed && activeSeed.page) || 0,
            srcKey: srcKey || (activeSeed && activeSeed.srcKey) || '',
            title: (activeSeed && activeSeed.title) || ''
          });
        }
      }
    }

    if (includeBlue) {
      for (const b of blueCandidates) matchMap.set(b.word, b);
    }

    if (seq !== scanSeq) return;
    const savedCount = [...matchMap.values()].filter((x) => x.entry != null).length;
    poolCandidates = sortCandidates([...matchMap.values()], order);
    renderSetupPreview(savedCount, blueCount);
  }

  function renderSetupPreview(savedCount, blueCount) {
    const total = poolCandidates.length;
    const blueNote = blueCount > 0 ? `（該頁另有 ${blueCount} 個未收藏藍字）` : '';
    $('#rvMatchInfo').textContent = `符合條件：共 ${total} 個單字（已收藏 ${savedCount} 個）${blueNote}`;
    $('#rvStartBtn').disabled = total === 0;

    const box = $('#rvPreview');
    box.replaceChildren();
    if (!total) {
      box.append(h('span', { class: 'muted small' }, blueCount > 0
        ? '目前設定沒有已收藏單字，勾選上方「包含本頁未收藏藍字」即可直接練習本頁新字！'
        : '沒有符合此範圍的單字，請放寬頁碼／來源或先閱讀並查幾個單字。'));
      return;
    }
    for (const item of poolCandidates.slice(0, 24)) {
      const lvCls = item.level == null ? 'lv-u' : (item.level >= 5 ? 'lv-k' : 'lv-y');
      const pgTxt = item.page ? ` p.${item.page}` : '';
      box.append(h('span', { class: 'rv-chip ' + lvCls, title: (item.entry && item.entry.trans) || '未收藏藍字' },
        item.word,
        pgTxt ? h('small', {}, pgTxt) : null));
    }
    if (total > 24) {
      box.append(h('span', { class: 'muted small', style: 'align-self:center;' }, `…還有 ${total - 24} 個`));
    }
  }

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function blankOutWord(sentence, word) {
    if (!sentence || !word) return null;
    const parts = [word];
    if (word.length >= 4 && /[ey]$/.test(word)) parts.push(word.slice(0, -1));
    const alt = parts.map(escapeRe).join('|');
    const re = new RegExp(`(^|[^A-Za-z])((?:${alt})(?:'s|’s|ies|ied|ing|es|ed|er|est|ly|s|d)?)(?=$|[^A-Za-z])`, 'i');
    const m = re.exec(sentence);
    if (!m) return null;
    const start = m.index + m[1].length;
    const matched = m[2];
    const masked = sentence.slice(0, start) + '______' + sentence.slice(start + matched.length);
    return { masked, matched };
  }

  async function ensureDict(item) {
    if (item.dictPromise) return item.dictPromise;
    item.dictPromise = (async () => {
      try {
        const d = await send({ type: 'dict', word: item.word });
        item.dict = d && !d.error && !d.notFound ? d : null;
      } catch (e) {
        item.dict = null;
      }
      const first = item.dict && item.dict.entries && item.dict.entries[0];
      if (first) {
        const ukAudio = item.dict.entries.find((x) => x.uk && x.uk.audio)?.uk?.audio || '';
        const usAudio = item.dict.entries.find((x) => x.us && x.us.audio)?.us?.audio || '';
        const ukIpa = item.dict.entries.find((x) => x.uk && x.uk.ipa)?.uk?.ipa || '';
        const usIpa = item.dict.entries.find((x) => x.us && x.us.ipa)?.us?.ipa || '';
        item.ukAudio = ukAudio;
        item.usAudio = usAudio;
        item.ukIpa = ukIpa;
        item.usIpa = usIpa;
        item.pos = item.pos || (item.entry && item.entry.pos) || first.pos || '';
        const s0 = first.senses && first.senses[0];
        if (s0) {
          item.dictTrans = s0.trans || s0.def || '';
          item.dictDef = s0.def || '';
          item.senses = first.senses.slice(0, 3);
        }
      }
      item.ipa = item.ipa || (settings.accent === 'uk' ? (item.ukIpa || item.usIpa) : (item.usIpa || item.ukIpa)) || (item.entry && item.entry.ipa) || '';
      item.trans = (item.entry && item.entry.trans) || item.dictTrans || item.dictDef || '';
      // 找最合適的例句
      const candSents = [];
      if (item.sentence) candSents.push(item.sentence);
      if (item.entry && item.entry.sentence) candSents.push(item.entry.sentence);
      if (item.entry && Array.isArray(item.entry.examples)) {
        for (const ex of item.entry.examples) if (ex && ex.sentence) candSents.push(ex.sentence);
      }
      if (item.senses) {
        for (const s of item.senses) {
          for (const ex of (s.examples || [])) if (ex && ex.en) candSents.push(ex.en);
        }
      }
      item.bestSentence = candSents.find((s) => s.split(/\s+/).length >= 3 && blankOutWord(s, item.word)) || candSents[0] || '';
      return item;
    })();
    return item.dictPromise;
  }

  function audioFor(item, acc) {
    const a = acc || settings.accent;
    return a === 'uk' ? (item.ukAudio || item.usAudio) : (item.usAudio || item.ukAudio);
  }

  function ipaFor(item, acc) {
    const a = acc || settings.accent;
    return a === 'uk' ? (item.ukIpa || item.usIpa || item.ipa) : (item.usIpa || item.ukIpa || item.ipa);
  }

  let rvAudio = null;
  let rvBlobUrl = '';
  let rvStatusEl = null;
  let playGen = 0;

  function cleanupBlob() {
    if (rvBlobUrl) {
      try { URL.revokeObjectURL(rvBlobUrl); } catch (e) {}
      rvBlobUrl = '';
    }
  }

  function speakTts(word, acc) {
    try {
      if (typeof window.speechSynthesis === 'undefined' || !word) return false;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(word);
      u.lang = acc === 'uk' ? 'en-GB' : 'en-US';
      u.rate = 0.92;
      window.speechSynthesis.speak(u);
      return true;
    } catch (e) {
      return false;
    }
  }

  async function tryPlayAudioUrl(url, gen) {
    if (!url) return false;
    try {
      if (!rvAudio) rvAudio = new Audio();
      rvAudio.pause();
      cleanupBlob();
      rvAudio.src = url;
      rvAudio.currentTime = 0;
      await rvAudio.play();
      return gen === playGen;
    } catch (e1) {
      if (gen !== playGen || (e1 && e1.name === 'AbortError')) return false;
      try {
        const res = await fetch(url, { credentials: 'omit' });
        if (gen !== playGen) return false;
        if (res.ok) {
          const blob = await res.blob();
          if (gen !== playGen) return false;
          rvBlobUrl = URL.createObjectURL(blob);
          if (!rvAudio) rvAudio = new Audio();
          rvAudio.pause();
          rvAudio.src = rvBlobUrl;
          rvAudio.currentTime = 0;
          await rvAudio.play();
          return gen === playGen;
        }
      } catch (e2) {}
    }
    if (gen !== playGen) return false;
    try {
      const res = await send({ type: 'play', url });
      if (res && res.ok && !res.error) return true;
    } catch (e3) {}
    return false;
  }

  async function playItemAudio(item, acc, statusNode) {
    if (!item) return false;
    const gen = ++playGen;
    const targetAcc = acc || settings.accent || 'us';
    const url = audioFor(item, targetAcc);
    const box = statusNode || rvStatusEl;
    const accName = targetAcc === 'uk' ? '英式 (UK)' : '美式 (US)';
    if (box) {
      box.hidden = false;
      box.textContent = url ? `🔊 正在播放劍橋${accName}發音…` : `🔊 正在以系統語音朗讀 (${accName})…`;
    }
    let ok = false;
    let modeUsed = '';
    if (url) {
      ok = await tryPlayAudioUrl(url, gen);
      if (gen !== playGen) return false;
      if (ok) modeUsed = 'cambridge';
    }
    if (!ok) {
      if (speakTts(item.word, targetAcc)) {
        ok = true;
        modeUsed = 'tts';
      }
    }
    item._playCount = (item._playCount || 0) + (ok ? 1 : 0);
    if (box && gen === playGen) {
      box.dataset.played = String(Number(box.dataset.played || 0) + (ok ? 1 : 0));
      box.dataset.lastMode = modeUsed || 'none';
      box.textContent = modeUsed === 'cambridge'
        ? `🔊 已播放劍橋${accName}發音`
        : (modeUsed === 'tts'
          ? `🔊 無劍橋音檔或無法連線，已改用瀏覽器語音朗讀 (${accName})`
          : `⚠️ 無法播放發音（可點擊「💡 提示音標／中文」查看單字資訊）`);
    }
    return ok;
  }

  function chooseModeForItem(item, chosenMode) {
    if (chosenMode !== 'mix') return chosenMode;
    const modes = ['flash', 'mc', 'listen'];
    if (item.bestSentence && blankOutWord(item.bestSentence, item.word)) modes.push('cloze');
    return modes[session.index % modes.length];
  }

  function pickDistractors(targetItem) {
    const targetTrans = (targetItem.trans || '').trim();
    const out = [];
    const used = new Set([targetTrans.toLowerCase()]);
    // 先從使用者單字庫與目前候選抽干擾項
    const allEntries = Object.values(vocab).concat(poolCandidates.map((c) => c.entry).filter(Boolean));
    for (let i = allEntries.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [allEntries[i], allEntries[j]] = [allEntries[j], allEntries[i]];
    }
    for (const v of allEntries) {
      if (!v || v.word === targetItem.word) continue;
      const t = (v.trans || '').trim();
      if (!t || used.has(t.toLowerCase())) continue;
      used.add(t.toLowerCase());
      out.push(t);
      if (out.length >= 3) break;
    }
    if (out.length < 3) {
      const fb = FALLBACK_DISTRACTORS.slice().sort(() => Math.random() - 0.5);
      for (const f of fb) {
        if (!used.has(f.toLowerCase())) {
          used.add(f.toLowerCase());
          out.push(f);
          if (out.length >= 3) break;
        }
      }
    }
    return out;
  }

  async function recordReview(item, { correct, explicitLevel }) {
    if (item.recorded) return;
    item.recorded = true;
    const oldLv = item.level == null ? 1 : item.level;
    let nextLv = explicitLevel;
    if (nextLv === undefined) {
      if (correct === true && session.autoLevel && oldLv >= 1 && oldLv < 5) {
        nextLv = Math.min(5, oldLv + 1);
      } else if (item.level == null && correct === true) {
        nextLv = 2;
      } else if (item.level == null) {
        nextLv = 1;
      }
    }
    const payload = {
      correct,
      level: nextLv,
      ipa: ipaFor(item) || '',
      trans: item.trans || '',
      pos: item.pos || '',
      sentence: item.bestSentence || item.sentence || '',
      srcKey: item.srcKey || (activeSeed && activeSeed.srcKey) || '',
      title: item.title || (activeSeed && activeSeed.title) || '',
      page: item.page || 0,
      src: (item.entry && item.entry.src) || (activeSeed && activeSeed.src) || ''
    };
    const saved = await send({ type: 'vocabReviewResult', word: item.word, result: payload });
    if (saved && !saved.error) {
      vocab[item.word] = saved;
      item.entry = saved;
      item.newLevel = saved.level;
    }
    item.correct = correct;
    if (correct === true && (item.newLevel || oldLv) > oldLv) session.leveledUp++;
    session.results.push(item);
  }

  async function startSession(customList) {
    const rawList = customList || poolCandidates;
    if (!rawList.length) return;
    const limitVal = $('#rvLimit').value;
    const limit = limitVal === 'all' ? rawList.length : Math.min(rawList.length, Number(limitVal) || 20);
    const items = rawList.slice(0, limit).map((x) => ({
      word: x.word,
      entry: x.entry ? Object.assign({}, x.entry) : (vocab[x.word] ? Object.assign({}, vocab[x.word]) : null),
      level: x.entry ? getLevel(x.entry) : x.level,
      sentence: x.sentence || '',
      page: x.page || 0,
      srcKey: x.srcKey || '',
      title: x.title || ''
    }));
    const scopeText = $('#rvScope').selectedOptions[0].textContent;
    const srcText = !$('#rvSourceRow').hidden && $('#rvSource').value
      ? $('#rvSource').selectedOptions[0].textContent.replace(/\s—\s\d+\s詞$/, '')
      : '';
    const pgText = !$('#rvPageRow').hidden && $('#rvPageInput').value.trim()
      ? `第 ${$('#rvPageInput').value.trim()} 頁` : '';
    session = {
      items,
      index: 0,
      mode: $('#rvMode').value,
      autoLevel: $('#rvAutoLevel').checked,
      results: [],
      leveledUp: 0,
      answered: false,
      flipped: false,
      scopeLabel: [srcText || scopeText, pgText].filter(Boolean).join(' · ')
    };
    $('#rvSetup').hidden = true;
    $('#rvSummary').hidden = true;
    $('#rvStage').hidden = false;
    renderCurrentCard();
  }

  function advanceCard() {
    if (!session) return;
    if (session.index + 1 >= session.items.length) {
      finishSession();
    } else {
      session.index++;
      session.answered = false;
      session.flipped = false;
      renderCurrentCard();
    }
  }

  async function renderCurrentCard() {
    const area = $('#rvCardArea');
    if (!session || !area) return;
    const item = session.items[session.index];
    const total = session.items.length;
    $('#rvProgressText').textContent = `${session.index + 1} / ${total}`;
    $('#rvBarFill').style.width = `${Math.round(((session.index) / total) * 100)}%`;
    $('#rvScopeBadge').textContent = session.scopeLabel;

    area.replaceChildren(h('div', { class: 'muted center', style: 'padding:40px 0;' }, `正在載入「${item.word}」劍橋字典資料…`));

    await ensureDict(item);
    // 背景預載下一題
    if (session.items[session.index + 1]) ensureDict(session.items[session.index + 1]);
    if (!session || session.items[session.index] !== item) return;

    const qMode = chooseModeForItem(item, session.mode);
    item.activeMode = qMode;
    const modeNames = { flash: '🃏 閃卡回想', mc: '🎯 四選一釋義', listen: '🎧 聽力拼寫', cloze: '✍️ 例句填空' };
    $('#rvModeBadge').textContent = modeNames[qMode] || qMode;

    rvStatusEl = null;
    area.replaceChildren();
    if (qMode === 'flash') renderFlashCard(area, item);
    else if (qMode === 'mc') renderMcCard(area, item);
    else if (qMode === 'listen') renderListenCard(area, item);
    else renderClozeCard(area, item);
  }

  function audioButtonRow(item) {
    const ukUrl = audioFor(item, 'uk');
    const usUrl = audioFor(item, 'us');
    const ipa = ipaFor(item);
    return h('div', { class: 'rv-audio-row' },
      ipa ? h('span', { class: 'ipa' }, '/' + ipa + '/') : null,
      item.pos ? h('span', { class: 'pos' }, item.pos) : null,
      ukUrl ? h('button', { type: 'button', class: 'rv-spk' + (settings.accent === 'uk' ? ' def' : ''), onclick: () => playItemAudio(item, 'uk') }, '🇬🇧 UK 🔊') : null,
      usUrl ? h('button', { type: 'button', class: 'rv-spk' + (settings.accent !== 'uk' ? ' def' : ''), onclick: () => playItemAudio(item, 'us') }, '🇺🇸 US 🔊') : null,
      (!ukUrl && !usUrl) ? h('span', { class: 'muted small' }, '（無劍橋音檔）') : null
    );
  }

  function levelQuickBar(item, onPick) {
    const row = h('div', { class: 'rv-lv-row' }, h('span', { class: 'muted small' }, '設定熟悉度：'));
    const curLv = item.newLevel !== undefined ? item.newLevel : item.level;
    for (const L of CK.LEVELS) {
      row.append(h('button', {
        type: 'button',
        class: 'lvbtn' + (curLv === L.level ? ' on' : ''),
        'data-l': L.level,
        title: L.title,
        onclick: () => onPick(L.level)
      }, L.label));
    }
    return row;
  }

  function renderFlashCard(area, item) {
    session.flipped = false;
    $('#rvKeyHint').textContent = '快捷鍵：Space 顯示答案 · ` 忽略 · 1-4 調整等級 · 5 已學會 ✓ · R 播音';
    const card = h('div', { class: 'rv-card' });
    const front = h('div', { class: 'rv-front' },
      h('div', { class: 'rv-meta-line' },
        h('span', { class: 'rv-pill' }, levelLabel(item.level)),
        item.page ? h('span', { class: 'rv-pill' }, `第 ${item.page} 頁`) : null),
      h('div', { class: 'rv-word' }, item.word),
      audioButtonRow(item),
      item.bestSentence ? h('div', { class: 'rv-sent' }, item.bestSentence) : null,
      h('div', { class: 'rv-actions', style: 'margin-top:18px;' },
        h('button', { type: 'button', id: 'rvRevealBtn', class: 'primary', onclick: reveal }, '顯示答案 (Space)')));

    const back = h('div', { class: 'rv-back', hidden: true },
      h('div', { class: 'rv-trans' }, item.trans || '（暫無中文釋義）'),
      item.senses && item.senses.length
        ? h('div', { class: 'rv-senses' }, item.senses.map((s) =>
            h('div', { class: 'rv-sense' },
              h('div', {}, s.guide ? h('b', {}, `[${s.guide}] `) : null, s.def || ''),
              s.trans ? h('div', { class: 'muted small' }, s.trans) : null)))
        : null,
      levelQuickBar(item, async (lv) => {
        await recordReview(item, { correct: lv >= 3, explicitLevel: lv });
        advanceCard();
      }),
      h('div', { class: 'rv-actions', style: 'margin-top:12px;' },
        h('button', { type: 'button', class: 'danger-soft', onclick: async () => { await recordReview(item, { correct: false }); advanceCard(); } }, '😕 還不熟 (需多練)'),
        h('button', { type: 'button', class: 'ok-soft', onclick: async () => { await recordReview(item, { correct: true }); advanceCard(); } }, '👍 記得這個詞 (+1)')));

    function reveal() {
      if (session.flipped) return;
      session.flipped = true;
      back.hidden = false;
      $('#rvRevealBtn').hidden = true;
      playItemAudio(item);
    }
    session.reveal = reveal;
    session.rateLevel = async (lv) => {
      if (!session.flipped) reveal();
      await recordReview(item, { correct: lv >= 3, explicitLevel: lv });
      advanceCard();
    };

    card.append(front, back);
    area.append(card);
    if (settings.autoPlay) playItemAudio(item);
  }

  function renderMcCard(area, item) {
    $('#rvKeyHint').textContent = '快捷鍵：1-4 選擇答案 · Enter / Space 下一題 · R 播音';
    const correctTrans = (item.trans || '').trim() || `（${item.word}）`;
    const distractors = pickDistractors(item);
    const options = [{ text: correctTrans, ok: true }, ...distractors.map((t) => ({ text: t, ok: false }))];
    for (let i = options.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [options[i], options[j]] = [options[j], options[i]];
    }

    const card = h('div', { class: 'rv-card' });
    const fb = h('div', { class: 'rv-feedback', hidden: true });
    const nextBtn = h('button', { type: 'button', class: 'primary', hidden: true, onclick: advanceCard }, '下一題 (Enter)');
    const optEls = [];

    const grid = h('div', { class: 'rv-mc-grid' });
    options.forEach((opt, idx) => {
      const btn = h('button', {
        type: 'button',
        class: 'rv-mc-opt',
        'data-idx': String(idx),
        'data-ok': opt.ok ? '1' : '0',
        onclick: () => choose(idx)
      }, h('span', { class: 'rv-mc-num' }, String(idx + 1)), h('span', {}, opt.text));
      optEls.push(btn);
      grid.append(btn);
    });

    async function choose(idx) {
      if (session.answered) return;
      session.answered = true;
      const picked = options[idx];
      optEls.forEach((b, i) => {
        b.disabled = true;
        if (options[i].ok) b.classList.add('correct');
        else if (i === idx && !picked.ok) b.classList.add('wrong');
      });
      fb.hidden = false;
      fb.textContent = picked.ok ? `✅ 正確！${item.word}：${correctTrans}` : `❌ 正解是「${correctTrans}」`;
      fb.className = 'rv-feedback ' + (picked.ok ? 'ok' : 'bad');
      await recordReview(item, { correct: picked.ok });
      nextBtn.hidden = false;
      playItemAudio(item);
    }

    session.pickOption = choose;
    card.append(
      h('div', { class: 'rv-meta-line' },
        h('span', { class: 'rv-pill' }, levelLabel(item.level)),
        item.page ? h('span', { class: 'rv-pill' }, `第 ${item.page} 頁`) : null),
      h('div', { class: 'rv-word' }, item.word),
      audioButtonRow(item),
      item.bestSentence ? h('div', { class: 'rv-sent' }, item.bestSentence) : null,
      grid,
      fb,
      h('div', { class: 'rv-actions', style: 'margin-top:14px;' }, nextBtn)
    );
    area.append(card);
    if (settings.autoPlay) playItemAudio(item);
  }

  function renderListenCard(area, item) {
    $('#rvKeyHint').textContent = '快捷鍵：Enter 送出／下一題 · Alt+R 重播發音';
    const card = h('div', { class: 'rv-card' });
    const mainAcc = settings.accent === 'uk' ? 'uk' : 'us';
    const altAcc = mainAcc === 'uk' ? 'us' : 'uk';
    const hasAudio = !!audioFor(item);
    const statusEl = h('div', { id: 'rvListenStatus', class: 'rv-audio-status small' });
    rvStatusEl = statusEl;
    const hintEl = h('div', { class: 'muted', style: 'margin:6px 0;', hidden: hasAudio },
      `${ipaFor(item) ? '/' + ipaFor(item) + '/ · ' : ''}${item.trans || ''}${hasAudio ? '' : '（無劍橋音檔，改用系統語音）'}`);
    const input = h('input', { type: 'text', class: 'rv-input', placeholder: '請聽發音後輸入完整英文單字…', autocomplete: 'off', spellcheck: 'false' });
    const submitBtn = h('button', { type: 'button', class: 'primary', onclick: check }, '送出檢查');
    const hintBtn = h('button', { type: 'button', onclick: () => { hintEl.hidden = !hintEl.hidden; } }, '💡 提示音標／中文');
    const fb = h('div', { class: 'rv-feedback', hidden: true });
    const nextBtn = h('button', { type: 'button', class: 'primary', hidden: true, onclick: advanceCard }, '下一題 (Enter)');

    const playBtn = h('button', {
      type: 'button',
      id: 'rvListenPlay',
      class: 'rv-big-spk',
      onclick: () => {
        playBtn.classList.add('playing');
        setTimeout(() => playBtn.classList.remove('playing'), 350);
        playItemAudio(item, mainAcc, statusEl);
      }
    }, `🔊 播放${mainAcc === 'uk' ? '英式 (UK)' : '美式 (US)'}發音`);

    const altBtn = h('button', {
      type: 'button',
      id: 'rvListenAlt',
      onclick: () => {
        altBtn.classList.add('playing');
        setTimeout(() => altBtn.classList.remove('playing'), 350);
        playItemAudio(item, altAcc, statusEl);
      }
    }, altAcc === 'uk' ? '改聽 UK' : '改聽 US');

    async function check() {
      if (session.answered) return advanceCard();
      const val = CK.normalizeWord(input.value);
      if (!val) return input.focus();
      session.answered = true;
      input.disabled = true;
      submitBtn.hidden = true;
      hintEl.hidden = false;
      const ok = val === CK.normalizeWord(item.word);
      fb.hidden = false;
      fb.className = 'rv-feedback ' + (ok ? 'ok' : 'bad');
      fb.textContent = ok
        ? `✅ 拼對了！${item.word}（${item.trans || ''}）`
        : `❌ 你輸入「${input.value.trim()}」，正確拼法是「${item.word}」`;
      await recordReview(item, { correct: ok });
      nextBtn.hidden = false;
      nextBtn.focus();
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); check(); }
    });

    card.append(
      h('div', { class: 'rv-meta-line' },
        h('span', { class: 'rv-pill' }, levelLabel(item.level)),
        item.page ? h('span', { class: 'rv-pill' }, `第 ${item.page} 頁`) : null),
      h('div', { class: 'row', style: 'justify-content:center;gap:10px;margin:10px 0;' }, playBtn, altBtn),
      statusEl,
      hintEl,
      h('div', { class: 'row', style: 'justify-content:center;margin-top:12px;' }, input),
      h('div', { class: 'rv-actions', style: 'margin-top:12px;' }, hintBtn, submitBtn, nextBtn),
      fb
    );
    area.append(card);
    setTimeout(() => input.focus(), 20);
    // 出題時自動播放一次單字發音（不受一般頁面自動發音開關限制）
    if (!item._listenAutoPlayed) {
      item._listenAutoPlayed = true;
      playItemAudio(item, mainAcc, statusEl);
    }
  }

  function renderClozeCard(area, item) {
    $('#rvKeyHint').textContent = '快捷鍵：Enter 送出／下一題 · R 播音';
    const b = blankOutWord(item.bestSentence, item.word);
    const card = h('div', { class: 'rv-card' });
    const input = h('input', { type: 'text', class: 'rv-input', placeholder: '輸入空格內的單字…', autocomplete: 'off', spellcheck: 'false' });
    const submitBtn = h('button', { type: 'button', class: 'primary', onclick: check }, '送出檢查');
    const fb = h('div', { class: 'rv-feedback', hidden: true });
    const nextBtn = h('button', { type: 'button', class: 'primary', hidden: true, onclick: advanceCard }, '下一題 (Enter)');
    const letterHint = h('div', { class: 'muted small', hidden: true }, `首字提示：${item.word[0]}___（共 ${item.word.length} 個字母）`);

    async function check() {
      if (session.answered) return advanceCard();
      const raw = input.value.trim();
      const val = CK.normalizeWord(raw);
      if (!val) return input.focus();
      session.answered = true;
      input.disabled = true;
      submitBtn.hidden = true;
      const expectedInflected = b ? b.matched.toLowerCase() : item.word;
      const ok = val === CK.normalizeWord(item.word) || raw.toLowerCase() === expectedInflected || val === CK.normalizeWord(expectedInflected);
      fb.hidden = false;
      fb.className = 'rv-feedback ' + (ok ? 'ok' : 'bad');
      fb.textContent = ok
        ? `✅ 正確！完整單字：${expectedInflected}${expectedInflected !== item.word ? '（原形 ' + item.word + '）' : ''}`
        : `❌ 正確答案是「${expectedInflected}」（原形 ${item.word}）`;
      await recordReview(item, { correct: ok });
      playItemAudio(item);
      nextBtn.hidden = false;
      nextBtn.focus();
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); check(); }
    });

    card.append(
      h('div', { class: 'rv-meta-line' },
        h('span', { class: 'rv-pill' }, levelLabel(item.level)),
        item.page ? h('span', { class: 'rv-pill' }, `第 ${item.page} 頁`) : null),
      b
        ? h('div', { class: 'rv-sent rv-cloze-sent' }, b.masked)
        : h('div', { class: 'rv-sent' }, '請依釋義拼寫目標單字'),
      h('div', { class: 'muted', style: 'margin:8px 0;' }, `釋義：${item.trans || '（點播發音協助記憶）'}`),
      letterHint,
      h('div', { class: 'row', style: 'justify-content:center;margin-top:12px;' }, input),
      h('div', { class: 'rv-actions', style: 'margin-top:12px;' },
        h('button', { type: 'button', onclick: () => { letterHint.hidden = false; } }, '💡 首字提示'),
        audioFor(item) ? h('button', { type: 'button', onclick: () => playItemAudio(item) }, '🔊 聽發音') : null,
        submitBtn,
        nextBtn),
      fb
    );
    area.append(card);
    setTimeout(() => input.focus(), 20);
  }

  function finishSession() {
    if (!session) return;
    $('#rvBarFill').style.width = '100%';
    $('#rvStage').hidden = true;
    $('#rvSummary').hidden = false;

    const total = session.results.length;
    const okCount = session.results.filter((x) => x.correct === true).length;
    const wrongList = session.results.filter((x) => x.correct === false);
    const pct = total ? Math.round((okCount / total) * 100) : 0;

    $('#rvSummaryStats').textContent = `完成 ${total} 題 · 正確 ${okCount} 題（${pct}%）· 熟悉度升級 ${session.leveledUp} 個`;
    $('#rvRetryWrong').hidden = wrongList.length === 0;
    $('#rvRetryWrong').onclick = () => startSession(wrongList);

    const listBox = $('#rvSummaryList');
    listBox.replaceChildren();
    for (const r of session.results) {
      const lv = r.entry ? r.entry.level : r.level;
      const row = h('div', { class: 'rv-sum-row' },
        h('span', { class: 'rv-sum-mark' }, r.correct ? '✅' : '❌'),
        h('div', { class: 'rv-sum-info' },
          h('b', {}, r.word), ' ',
          h('span', { class: 'muted small' }, r.trans || '')),
        h('div', { class: 'rv-sum-lv' }, CK.LEVELS.map((L) => h('button', {
          type: 'button',
          class: 'lvbtn' + (lv === L.level ? ' on' : ''),
          'data-l': L.level,
          onclick: async (ev) => {
            const saved = await send({ type: 'vocabSave', word: r.word, patch: { level: L.level } });
            if (saved && !saved.error) {
              vocab[r.word] = saved;
              r.entry = saved;
              row.querySelectorAll('.lvbtn').forEach((b) => b.classList.toggle('on', Number(b.dataset.l) === L.level));
            }
          }
        }, L.label))));
      listBox.append(row);
    }
    session.done = true;
  }

  function quitToSetup() {
    session = null;
    $('#rvStage').hidden = true;
    $('#rvSummary').hidden = true;
    $('#rvSetup').hidden = false;
    recomputeCandidates();
  }

  async function applySeed(seed) {
    if (!seed) return;
    activeSeed = seed;
    pdfBooks = await PDFDB.list();
    populateSources();

    const banner = $('#rvSeedNote');
    if (seed.title || seed.srcKey || seed.page) {
      banner.hidden = false;
      $('#rvSeedText').textContent = `目前鎖定：${seed.title || seed.srcKey || '目前頁面'}${seed.page ? ' · 第 ' + seed.page + ' 頁' : ''}`;
    } else {
      banner.hidden = true;
    }

    if (seed.scope === 'page') {
      $('#rvScope').value = 'page';
      if (seed.srcKey && [...$('#rvSource').options].some((o) => o.value === seed.srcKey)) $('#rvSource').value = seed.srcKey;
      $('#rvPageInput').value = seed.page ? String(seed.page) : '';
    } else if (seed.scope === 'book' || seed.scope === 'source') {
      $('#rvScope').value = 'source';
      if (seed.srcKey && [...$('#rvSource').options].some((o) => o.value === seed.srcKey)) $('#rvSource').value = seed.srcKey;
      $('#rvPageInput').value = '';
    } else {
      $('#rvScope').value = 'unlearned';
      $('#rvPageInput').value = '';
    }
    syncScopeUi();
    await recomputeCandidates();

    // 若特定頁／本頁沒有已收藏的學習單字，但該頁有藍字，自動勾選「包含未收藏藍字」讓練習立即可用
    const savedCount = poolCandidates.filter((x) => x.entry != null).length;
    if (seed.scope === 'book' && savedCount === 0 && seed.bookId && !$('#rvPageInput').value.trim()) {
      $('#rvPageInput').value = seed.page ? String(seed.page) : '1';
      $('#rvIncludeBlue').checked = true;
      await recomputeCandidates();
    } else if ((seed.scope === 'page' || seed.scope === 'book') && savedCount === 0 && !$('#rvIncludeBlue').checked) {
      $('#rvIncludeBlue').checked = true;
      await recomputeCandidates();
    }
  }

  let lastSeedAt = 0;
  let seedLock = Promise.resolve();
  let myTabIdPromise = null;
  function getMyTabId() {
    if (!myTabIdPromise) {
      myTabIdPromise = (chrome.tabs && chrome.tabs.getCurrent
        ? chrome.tabs.getCurrent().then((t) => (t && t.id) || 0).catch(() => 0)
        : Promise.resolve(0));
    }
    return myTabIdPromise;
  }

  function checkStoredSeed(activateTab) {
    seedLock = seedLock.then(async () => {
      const [data, myTabId] = await Promise.all([
        chrome.storage.local.get(['reviewSeed', 'vocab']),
        getMyTabId()
      ]);
      if (data.vocab) vocab = data.vocab;
      const seed = data.reviewSeed;
      if (!seed) return;
      if (seed.targetTabId && myTabId && seed.targetTabId !== myTabId) return;
      if (seed.createdAt && seed.createdAt === lastSeedAt) return;
      lastSeedAt = seed.createdAt || Date.now();
      await chrome.storage.local.remove('reviewSeed');
      if (activateTab && (!$('#review') || !$('#review').classList.contains('on'))) {
        const btn = document.querySelector('nav button[data-tab="review"]');
        if (btn) btn.click();
      }
      await applySeed(seed);
    });
    return seedLock;
  }

  function bindUi() {
    if (!$('#review')) return;
    $('#rvScope').addEventListener('change', () => {
      const val = $('#rvScope').value;
      if (val === 'all') {
        document.querySelectorAll('#rvLevels input[type="checkbox"]').forEach((c) => { c.checked = true; });
      } else if (val === 'unlearned') {
        document.querySelectorAll('#rvLevels input[type="checkbox"]').forEach((c) => { c.checked = Number(c.value) !== 5; });
      }
      syncScopeUi();
      recomputeCandidates();
    });
    $('#rvSource').addEventListener('change', () => { syncScopeUi(); recomputeCandidates(); });
    $('#rvPageInput').addEventListener('input', recomputeCandidates);
    $('#rvLevels').addEventListener('change', recomputeCandidates);
    $('#rvIncludeBlue').addEventListener('change', recomputeCandidates);
    $('#rvOrder').addEventListener('change', recomputeCandidates);

    $('#rvStartBtn').addEventListener('click', () => startSession());
    $('#rvQuitBtn').addEventListener('click', quitToSetup);
    $('#rvBackSetupBtn').addEventListener('click', quitToSetup);
    $('#rvRestartBtn').addEventListener('click', () => {
      recomputeCandidates().then(() => startSession());
    });
    $('#rvClearSeed').addEventListener('click', () => {
      activeSeed = null;
      $('#rvSeedNote').hidden = true;
      $('#rvScope').value = 'unlearned';
      $('#rvSource').value = '';
      $('#rvPageInput').value = '';
      syncScopeUi();
      recomputeCandidates();
    });
    if ($('#rvAccentUs')) $('#rvAccentUs').addEventListener('click', async () => {
      settings = await CK.setSettings({ accent: 'us' });
      paintAccentButtons();
    });
    if ($('#rvAccentUk')) $('#rvAccentUk').addEventListener('click', async () => {
      settings = await CK.setSettings({ accent: 'uk' });
      paintAccentButtons();
    });

    document.addEventListener('keydown', (e) => {
      const tabOn = $('#review') && $('#review').classList.contains('on');
      if (!tabOn || !session || $('#rvStage').hidden) return;
      const item = session.items[session.index];
      if (!item) return;
      if (e.altKey && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        playItemAudio(item);
        return;
      }
      const t = e.target;
      const inInput = t instanceof Element && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
      if (inInput) return;

      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        playItemAudio(item);
        return;
      }
      if (item.activeMode === 'flash') {
        if (e.code === 'Space') {
          e.preventDefault();
          if (!session.flipped && session.reveal) session.reveal();
          else recordReview(item, { correct: true }).then(advanceCard);
          return;
        }
        if (e.key === '`' || e.code === 'Backquote') { e.preventDefault(); session.rateLevel && session.rateLevel(0); return; }
        if (/^[1-5]$/.test(e.key)) { e.preventDefault(); session.rateLevel && session.rateLevel(Number(e.key)); return; }
      } else if (item.activeMode === 'mc') {
        if (!session.answered && /^[1-4]$/.test(e.key)) {
          e.preventDefault();
          session.pickOption && session.pickOption(Number(e.key) - 1);
          return;
        }
        if (session.answered && (e.key === 'Enter' || e.code === 'Space')) {
          e.preventDefault();
          advanceCard();
        }
      }
    });
  }

  async function init() {
    bindUi();
    const [d, s, books] = await Promise.all([
      chrome.storage.local.get(['vocab', 'reviewSeed']),
      CK.getSettings(),
      PDFDB.list().catch(() => [])
    ]);
    vocab = d.vocab || {};
    settings = s;
    pdfBooks = books;
    paintAccentButtons();
    populateSources();
    syncScopeUi();
    if (d.reviewSeed && location.hash === '#review') {
      await checkStoredSeed(false);
    } else {
      await recomputeCandidates();
    }
  }

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.vocab) {
      vocab = ch.vocab.newValue || {};
      if ($('#review') && $('#review').classList.contains('on') && !$('#rvSetup').hidden) {
        populateSources();
        recomputeCandidates();
      }
    }
    if (ch.settings && ch.settings.newValue) {
      settings = Object.assign({}, CK.DEFAULTS, ch.settings.newValue);
      paintAccentButtons();
    }
    if (ch.reviewSeed && ch.reviewSeed.newValue && $('#review') && $('#review').classList.contains('on')) {
      checkStoredSeed(false);
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.cmd === 'loadReviewSeed') checkStoredSeed(true);
  });

  window.CamReview = {
    onTabOpen: async () => {
      pdfBooks = await PDFDB.list().catch(() => []);
      populateSources();
      syncScopeUi();
      await checkStoredSeed(false);
      if (!session || session.done) await recomputeCandidates();
    },
    openForBook: async (srcKey, bookId, title, totalPages) => {
      await applySeed({ scope: 'book', srcKey, bookId, title, totalPages });
    }
  };

  init();
})();
