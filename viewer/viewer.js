import * as pdfjsLib from '../lib/pdfjs/pdf.min.mjs';

const $ = (id) => document.getElementById(id);
const ext = (p) => chrome.runtime.getURL('lib/pdfjs/' + p);
pdfjsLib.GlobalWorkerOptions.workerSrc = ext('pdf.worker.min.mjs');

const params = new URLSearchParams(location.search);
const srcUrl = params.get('src');
const libId = params.get('id');

const viewerEl = $('viewer'), box = $('pages-box');
let pdf = null, scale = 1.2, fitMode = true;
let pages = [];           // { num, div, gen, rendered, rendering, task, tl }
let dims = [];            // 各頁在 scale=1 時的尺寸
let observer = null;
let meta = null;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function notice(html) { const n = $('notice'); n.innerHTML = html; n.hidden = false; }

/* ------------------------- 載入 ------------------------- */
async function loadBytes() {
  if (libId) {
    meta = await PDFDB.getMeta(libId);
    if (!meta) throw new Error('書庫中找不到這份 PDF（可能已被刪除）');
    const blob = await PDFDB.getBlob(libId);
    $('title').textContent = meta.name;
    document.title = meta.name + ' – CamKuma';
    return await blob.arrayBuffer();
  }
  if (srcUrl) {
    const name = decodeURIComponent((srcUrl.split('?')[0].split('/').pop() || 'document.pdf')).replace(/\.pdf$/i, '');
    $('title').textContent = name;
    document.title = name + ' – CamKuma';
    $('save').hidden = false;
    $('native').hidden = false;
    $('native').href = srcUrl + '#camkuma=native';
    if (/^file:/i.test(srcUrl) && chrome.extension.isAllowedFileSchemeAccess) {
      const ok = await new Promise((r) => chrome.extension.isAllowedFileSchemeAccess(r));
      if (!ok) {
        throw Object.assign(new Error('尚未允許存取本機檔案'), { fileAccess: true });
      }
    }
    const res = await fetch(srcUrl, { credentials: 'include' });
    if (!res.ok) throw new Error('下載 PDF 失敗（HTTP ' + res.status + '）');
    return await res.arrayBuffer();
  }
  return null;
}

async function init() {
  $('home').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  let bytes;
  try {
    bytes = await loadBytes();
  } catch (err) {
    if (err.fileAccess) {
      notice('這是本機檔案。請到 <b>chrome://extensions</b> → CamKuma → 詳細資料，開啟「<b>允許存取檔案網址</b>」後重新整理；' +
        '或直接按上方「匯入 PDF」選擇此檔案。' +
        (srcUrl ? ` 也可以<a href="${esc(srcUrl)}#camkuma=native">改用 Chrome 原生檢視</a>（無法查字）。` : ''));
    } else {
      notice('無法載入 PDF：' + esc(err.message || err) + (srcUrl ? `。<a href="${esc(srcUrl)}#camkuma=native">改用 Chrome 原生檢視</a>` : ''));
    }
    $('title').textContent = '無法載入';
    return;
  }
  if (!bytes) {
    $('title').textContent = '尚未開啟檔案';
    notice('把 PDF 拖曳到這個視窗，或按右上角「匯入 PDF」。匯入的檔案會存進書庫，之後可在控制台重新開啟。');
    return;
  }
  try {
    pdf = await pdfjsLib.getDocument({
      data: new Uint8Array(bytes),
      cMapUrl: ext('cmaps/'), cMapPacked: true,
      standardFontDataUrl: ext('standard_fonts/'),
      wasmUrl: ext('wasm/'), iccUrl: ext('iccs/')
    }).promise;
  } catch (err) {
    notice('這不是有效的 PDF，或檔案已損毀：' + (err.message || err));
    return;
  }
  setupPages();
  if (meta && !meta.pages) PDFDB.updateMeta(libId, { pages: pdf.numPages });
}

/* ------------------------- 版面 ------------------------- */
async function setupPages() {
  $('pages').textContent = '/ ' + pdf.numPages;
  $('page').max = pdf.numPages;
  const p1 = await pdf.getPage(1);
  const v1 = p1.getViewport({ scale: 1 });
  dims = Array.from({ length: pdf.numPages + 1 }, () => ({ w: v1.width, h: v1.height }));
  if (fitMode) scale = fitScale();

  observer = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const p = pages[en.target.dataset.n - 1];
      if (en.isIntersecting) renderPage(p); else unrenderPage(p);
    }
  }, { root: viewerEl, rootMargin: '1500px 0px' });

  for (let i = 1; i <= pdf.numPages; i++) {
    const div = document.createElement('div');
    div.className = 'page loading';
    div.dataset.n = i;
    const num = document.createElement('span');
    num.className = 'num'; num.textContent = i;
    div.append(num);
    box.append(div);
    pages.push({ num: i, div, gen: 0, rendered: false, rendering: false, task: null, tl: null });
  }
  layoutAll();
  pages.forEach((p) => observer.observe(p.div));

  // 還原閱讀位置：#page=N 優先，其次書庫記錄
  const m = /page=(\d+)/.exec(location.hash);
  const start = m ? +m[1] : (meta && meta.lastPage) || 1;
  if (start > 1) gotoPage(start);
}

function fitScale() {
  const avail = viewerEl.clientWidth - 40;
  return Math.max(0.3, Math.min(4, avail / dims[1].w));
}

function layoutAll() {
  for (const p of pages) {
    const d = dims[p.num];
    p.div.style.width = d.w * scale + 'px';
    p.div.style.height = d.h * scale + 'px';
  }
  $('zoomLabel').textContent = Math.round(scale * 100) + '%';
}

function currentPage() {
  const top = viewerEl.scrollTop + viewerEl.clientHeight / 3;
  let lo = 0, hi = pages.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pages[mid].div.offsetTop <= top) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

function gotoPage(n) {
  n = Math.max(1, Math.min(pdf.numPages, n | 0));
  viewerEl.scrollTop = pages[n - 1].div.offsetTop - 10;
}

function setScale(s, fit) {
  if (!pdf) return;
  const n = currentPage();
  const p = pages[n - 1];
  const frac = (viewerEl.scrollTop - p.div.offsetTop) / Math.max(1, p.div.offsetHeight);
  fitMode = !!fit;
  scale = Math.max(0.3, Math.min(5, s));
  pages.forEach(unrenderPage);
  layoutAll();
  viewerEl.scrollTop = p.div.offsetTop + frac * p.div.offsetHeight;
  // 觸發可見頁面重新渲染
  pages.forEach((q) => { observer.unobserve(q.div); observer.observe(q.div); });
}

/* ------------------------- 渲染 ------------------------- */
async function renderPage(p) {
  if (p.rendered || p.rendering) return;
  p.rendering = true;
  const gen = ++p.gen;
  try {
    const page = await pdf.getPage(p.num);
    if (gen !== p.gen) return;
    const vp = page.getViewport({ scale });
    dims[p.num] = { w: vp.width / scale, h: vp.height / scale };
    p.div.style.width = vp.width + 'px';
    p.div.style.height = vp.height + 'px';
    p.div.style.setProperty('--scale-factor', scale);
    p.div.style.setProperty('--total-scale-factor', scale);
    p.div.style.setProperty('--user-unit', 1);

    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = vp.width + 'px';
    canvas.style.height = vp.height + 'px';
    const ctx = canvas.getContext('2d');
    const textDiv = document.createElement('div');
    textDiv.className = 'textLayer';
    p.div.prepend(canvas);
    p.div.append(textDiv);
    p.canvas = canvas; p.textDiv = textDiv;

    p.task = page.render({
      canvasContext: ctx, viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null
    });
    p.tl = new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container: textDiv, viewport: vp });
    await Promise.all([p.task.promise, p.tl.render()]);
    if (gen !== p.gen) return;
    p.rendered = true;
    p.div.classList.remove('loading');
    window.__camkuma && window.__camkuma.rehighlight(true);
  } catch (err) {
    if (err && err.name !== 'RenderingCancelledException') console.warn('render page', p.num, err);
  } finally {
    if (gen === p.gen) p.rendering = false;
  }
}

function unrenderPage(p) {
  p.gen++;
  p.rendering = false;
  try { p.task && p.task.cancel(); } catch (e) {}
  try { p.tl && p.tl.cancel(); } catch (e) {}
  p.task = p.tl = null;
  if (p.canvas) { p.canvas.width = p.canvas.height = 0; p.canvas.remove(); p.canvas = null; }
  if (p.textDiv) { p.textDiv.remove(); p.textDiv = null; }
  p.rendered = false;
  p.div.classList.add('loading');
}

/* ------------------------- 控制列 ------------------------- */
let saveTimer = 0;
viewerEl.addEventListener('scroll', () => {
  if (!pdf) return;
  const n = currentPage();
  if (document.activeElement !== $('page')) $('page').value = n;
  if (meta) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => PDFDB.updateMeta(libId, { lastPage: n }), 600);
  }
}, { passive: true });

$('prev').onclick = () => gotoPage(currentPage() - 1);
$('next').onclick = () => gotoPage(currentPage() + 1);
$('page').addEventListener('change', (e) => gotoPage(+e.target.value));
$('zoomIn').onclick = () => setScale(scale * 1.15, false);
$('zoomOut').onclick = () => setScale(scale / 1.15, false);
$('fit').onclick = () => setScale(fitScale(), true);
$('markKnown').onclick = () => window.__camkuma && window.__camkuma.markPageBlueKnown();
$('explodeBtn').onclick = () => window.__camkuma && window.__camkuma.explodeAtCursor();

async function extractPdfPageWords(pageNum) {
  if (!pdf || pageNum < 1 || pageNum > pdf.numPages) return [];
  const p = await pdf.getPage(pageNum);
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
      out.push({ word: key, raw, sentence: s.slice(0, 260) });
      if (out.length >= 250) return out;
    }
  }
  return out;
}

function pdfSourceKey() {
  if (libId) return 'pdf:' + libId;
  if (srcUrl) return 'pdfurl:' + srcUrl.split('#')[0];
  return location.origin + location.pathname;
}

async function openPdfReview(scope) {
  if (!pdf) return;
  const pg = currentPage();
  const pageWords = await extractPdfPageWords(pg);
  await chrome.runtime.sendMessage({
    type: 'openReview',
    seed: {
      scope,
      bookId: libId || '',
      srcKey: pdfSourceKey(),
      src: location.href,
      title: (meta && meta.name) || ($('title') && $('title').textContent) || 'PDF',
      page: pg,
      totalPages: pdf.numPages,
      pageWords
    }
  });
}

$('reviewPage').onclick = () => openPdfReview('page');
$('reviewBook').onclick = () => openPdfReview('book');
window.addEventListener('resize', () => { if (pdf && fitMode) setScale(fitScale(), true); });
viewerEl.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !pdf) return;
  e.preventDefault();
  setScale(scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), false);
}, { passive: false });

/* ------------------------- 匯入 / 存入書庫 ------------------------- */
async function importFile(file) {
  if (!file) return;
  if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) { notice('只支援 PDF 檔案。'); return; }
  const m = await PDFDB.add(file);
  location.href = location.pathname + '?id=' + m.id;
}
$('file').addEventListener('change', (e) => importFile(e.target.files[0]));

let dragDepth = 0;
addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('drop').hidden = false; });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; $('drop').hidden = true;
  importFile(e.dataTransfer.files[0]);
});

$('save').onclick = async () => {
  if (!pdf) return;
  const data = await pdf.getData();
  const name = ($('title').textContent || 'document') + '.pdf';
  const m = await PDFDB.add(new File([data], name, { type: 'application/pdf' }));
  await PDFDB.updateMeta(m.id, { pages: pdf.numPages, lastPage: currentPage() });
  location.href = location.pathname + '?id=' + m.id;
};

init();
