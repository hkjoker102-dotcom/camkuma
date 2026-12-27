const $ = (s) => document.querySelector(s);
const fmtDate = (t) => new Date(t).toLocaleDateString();
const fmtSize = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';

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

/* ---------------- 分頁 ---------------- */
function showTab(name) {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.id === name));
  if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
}
document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
if (['library', 'vocab', 'settings'].includes(location.hash.slice(1))) showTab(location.hash.slice(1));

/* ---------------- PDF 書庫 ---------------- */
const viewerBase = chrome.runtime.getURL('viewer/viewer.html');

async function renderLibrary() {
  const list = await PDFDB.list();
  const box = $('#pdfList');
  box.replaceChildren();
  $('#pdfEmpty').hidden = list.length > 0;
  for (const f of list) {
    box.append(h('div', { class: 'card' },
      h('div', { class: 'name' }, '📄 ' + f.name),
      h('div', { class: 'meta' }, `${fmtSize(f.size)}${f.pages ? ' · ' + f.pages + ' 頁' : ''} · 讀到第 ${f.lastPage || 1} 頁`),
      h('div', { class: 'meta' }, '匯入於 ' + fmtDate(f.added)),
      h('div', { class: 'acts' },
        h('a', { href: `${viewerBase}?id=${f.id}`, target: '_blank' }, h('button', { class: 'open' }, '開啟閱讀')),
        h('button', { class: 'rm', onclick: async () => {
          if (confirm(`確定要從書庫刪除「${f.name}」嗎？`)) { await PDFDB.remove(f.id); renderLibrary(); }
        } }, '刪除'))));
  }
}

async function importFiles(files) {
  const pdfs = [...files].filter((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
  if (!pdfs.length) return alert('只支援 PDF 檔案。');
  const added = [];
  for (const f of pdfs) added.push(await PDFDB.add(f));
  await renderLibrary();
  if (added.length === 1) window.open(`${viewerBase}?id=${added[0].id}`, '_blank');
}
$('#pdfInput').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });
const dz = $('#dropzone');
dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('over'); importFiles(e.dataTransfer.files); });

/* ---------------- 單字本 ---------------- */
let vocab = {};
let shown = 300;

function filtered() {
  const q = $('#q').value.trim().toLowerCase();
  const lv = +$('#lvFilter').value;
  let arr = Object.values(vocab);
  if (lv) arr = arr.filter((v) => v.level === lv);
  if (q) arr = arr.filter((v) => [v.word, v.trans, v.note, v.sentence].some((s) => s && s.toLowerCase().includes(q)));
  const sort = $('#sort').value;
  if (sort === 'alpha') arr.sort((a, b) => a.word.localeCompare(b.word));
  else if (sort === 'level') arr.sort((a, b) => a.level - b.level || b.added - a.added);
  else arr.sort((a, b) => b.added - a.added);
  return arr;
}

function renderVocab() {
  const all = filtered();
  $('#vcount').textContent = Object.keys(vocab).length;
  const body = $('#vbody');
  body.replaceChildren();
  for (const v of all.slice(0, shown)) {
    const sel = h('select', { onchange: (e) => chrome.runtime.sendMessage({ type: 'vocabSave', word: v.word, patch: { level: +e.target.value } }) },
      CK.LEVELS.map((L) => h('option', { value: L.level, selected: L.level === v.level ? '' : null }, L.label + ' ' + L.title)));
    sel.value = v.level;
    body.append(h('tr', { class: 'lv' + v.level },
      h('td', { class: 'w' }, v.word),
      h('td', { class: 'ipa' }, v.ipa ? '/' + v.ipa + '/' : ''),
      h('td', { class: 'zh' }, v.trans || ''),
      h('td', { class: 'ex' }, v.sentence || '', v.note ? h('div', {}, '📝 ' + v.note) : null),
      h('td', {}, sel),
      h('td', {}, h('button', { class: 'del', title: '刪除', onclick: () => chrome.runtime.sendMessage({ type: 'vocabDelete', word: v.word }) }, '✕'))));
  }
  const more = $('#vmore');
  more.hidden = all.length <= shown;
  if (!more.hidden) {
    more.replaceChildren(`還有 ${all.length - shown} 筆　`, h('button', { onclick: () => { shown += 300; renderVocab(); } }, '顯示更多'));
  }
}

chrome.storage.local.get('vocab', (r) => { vocab = r.vocab || {}; renderVocab(); });
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.vocab) { vocab = ch.vocab.newValue || {}; renderVocab(); }
});
['#q', '#lvFilter', '#sort'].forEach((s) => $(s).addEventListener('input', () => { shown = 300; renderVocab(); }));

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
const csvCell = (s) => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';

$('#exportCsv').onclick = () => {
  const rows = [['word', 'ipa', 'pos', 'translation', 'sentence', 'note', 'level', 'source']];
  filtered().forEach((v) => rows.push([v.word, v.ipa, v.pos, v.trans, v.sentence, v.note, v.level, v.src]));
  download('camkuma-vocab.csv', '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\n'), 'text/csv');
};
$('#exportAnki').onclick = () => {
  const clean = (s) => String(s || '').replace(/[\t\r\n]+/g, ' ');
  const lines = filtered().map((v) => [v.word, `${v.ipa ? '/' + v.ipa + '/ ' : ''}${v.pos || ''}<br>${clean(v.trans)}<br><i>${clean(v.sentence)}</i>`]
    .map(clean).join('\t'));
  download('camkuma-anki.tsv', lines.join('\n'), 'text/tab-separated-values');
};
$('#exportJson').onclick = () => download('camkuma-backup.json', JSON.stringify(Object.values(vocab), null, 1), 'application/json');
$('#importJson').addEventListener('change', async (e) => {
  try {
    const items = JSON.parse(await e.target.files[0].text());
    if (!Array.isArray(items)) throw new Error('格式不正確');
    const r = await chrome.runtime.sendMessage({ type: 'vocabImport', items, overwrite: confirm('遇到相同單字時，要以備份檔覆蓋現有資料嗎？') });
    alert(`已匯入 ${r} 筆`);
  } catch (err) { alert('還原失敗：' + err.message); }
  e.target.value = '';
});

/* ---------------- 設定 ---------------- */
const form = $('#form');
async function loadSettings() {
  const s = await CK.getSettings();
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else if (el.name === 'disabledHosts') el.value = (s.disabledHosts || []).join('\n');
    else el.value = s[el.name];
  }
}
let savedTimer = 0;
form.addEventListener('change', async () => {
  const patch = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') patch[el.name] = el.checked;
    else if (el.name === 'disabledHosts') patch.disabledHosts = el.value.split(/\s+/).map((x) => x.trim()).filter(Boolean);
    else patch[el.name] = el.value;
  }
  await CK.setSettings(patch);
  $('#saved').textContent = '已儲存 ✓';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('#saved').textContent = ''; }, 1500);
});
$('#clearCache').onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: 'clearDictCache' });
  $('#saved').textContent = `已清除 ${r.removed} 筆快取`;
};

loadSettings();
renderLibrary();
