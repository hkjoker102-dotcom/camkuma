/* 劍橋字典頁面解析（需要 DOM：offscreen document 或 Node + jsdom 測試） */
(function (root) {
  const BASE = 'https://dictionary.cambridge.org';

  function txt(el) {
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  function abs(src) {
    if (!src) return '';
    try { return new URL(src, BASE).href; } catch (e) { return ''; }
  }

  function parsePron(entry, region) {
    const el = entry.querySelector('.' + region + '.dpron-i');
    if (!el) return null;
    const src = el.querySelector('source[type="audio/mpeg"]') || el.querySelector('source') || el.querySelector('audio[src]');
    const rawUrl = (src && src.getAttribute('src')) || el.getAttribute('data-src-mp3') || '';
    return { ipa: txt(el.querySelector('.ipa')), audio: abs(rawUrl) };
  }

  function parseSense(block) {
    const def = block.querySelector('.def');
    // 釋義的中文翻譯在 .def-body 的直接子層；例句的翻譯在 .examp 內
    let trans = '';
    const body = block.querySelector('.def-body');
    if (body) {
      for (const c of body.children) {
        if (c.classList.contains('trans')) { trans = txt(c); break; }
      }
    }
    const examples = [];
    block.querySelectorAll('.examp').forEach((ex) => {
      if (examples.length >= 3) return;
      const en = txt(ex.querySelector('.eg'));
      if (en) examples.push({ en, zh: txt(ex.querySelector('.trans')) });
    });
    return {
      level: txt(block.querySelector('.epp-xref')),
      guide: txt(block.closest('.dsense') && block.closest('.dsense').querySelector('.dsense_h .guideword')),
      gram: txt(block.querySelector('.ddef_h .gram')),
      def: txt(def),
      trans,
      examples
    };
  }

  function parse(doc) {
    const entries = [];
    doc.querySelectorAll('.entry-body__el').forEach((entry) => {
      if (entries.length >= 6) return;
      const hw = txt(entry.querySelector('.headword .hw')) || txt(entry.querySelector('.headword'));
      const pos = txt(entry.querySelector('.posgram .pos')) || txt(entry.querySelector('.pos'));
      const senses = [];
      entry.querySelectorAll('.def-block').forEach((b) => {
        if (b.closest('.phrase-block, .dphrase-block, .pv-block, .idiom-block, .dpv-block')) return;
        const s = parseSense(b);
        if (s.def || s.trans) senses.push(s);
      });
      if (!hw && !senses.length) return;
      entries.push({
        hw, pos,
        uk: parsePron(entry, 'uk'),
        us: parsePron(entry, 'us'),
        senses
      });
    });
    return entries;
  }

  root.CamParse = { parse, BASE };
  if (typeof module !== 'undefined') module.exports = root.CamParse;
})(typeof globalThis !== 'undefined' ? globalThis : this);
