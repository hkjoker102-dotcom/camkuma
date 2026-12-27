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
  if (name === 'review' && window.CamReview && window.CamReview.onTabOpen) window.CamReview.onTabOpen();
}
document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
window.addEventListener('hashchange', () => {
  const name = location.hash.slice(1);
  if (['library', 'vocab', 'review', 'sync', 'settings'].includes(name)) showTab(name);
});
if (['library', 'vocab', 'review', 'sync', 'settings'].includes(location.hash.slice(1))) showTab(location.hash.slice(1));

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
        h('button', { onclick: () => {
          showTab('review');
          window.CamReview && window.CamReview.openForBook('pdf:' + f.id, f.id, f.name, f.pages || 0);
        } }, '🎯 複習本書'),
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
  const lvVal = $('#lvFilter').value;
  let arr = Object.values(vocab);
  if (lvVal !== 'all') arr = arr.filter((v) => (v.level ?? 1) === +lvVal);
  if (q) arr = arr.filter((v) => [
    v.word, v.trans, v.note, v.sentence,
    ...(Array.isArray(v.examples) ? v.examples.map((x) => x.sentence + ' ' + x.translation) : [])
  ].some((s) => s && s.toLowerCase().includes(q)));
  const sort = $('#sort').value;
  if (sort === 'alpha') arr.sort((a, b) => a.word.localeCompare(b.word));
  else if (sort === 'level') arr.sort((a, b) => (a.level ?? 1) - (b.level ?? 1) || b.added - a.added);
  else arr.sort((a, b) => b.added - a.added);
  return arr;
}

function renderVocab() {
  const all = filtered();
  $('#vcount').textContent = Object.keys(vocab).length;
  const body = $('#vbody');
  body.replaceChildren();
  for (const v of all.slice(0, shown)) {
    const curLv = v.level ?? 1;
    const sel = h('select', { onchange: (e) => chrome.runtime.sendMessage({ type: 'vocabSave', word: v.word, patch: { level: +e.target.value } }) },
      CK.LEVELS.map((L) => h('option', { value: L.level, selected: L.level === curLv ? '' : null }, L.label + ' ' + L.title)));
    sel.value = String(curLv);
    const savedEx = Array.isArray(v.examples) ? v.examples.slice(0, 2).map((ex) =>
      h('div', { class: 'saved-ex' }, '📌 ', ex.sentence, ex.translation ? h('div', { class: 'muted' }, ex.translation) : null)
    ) : [];
    body.append(h('tr', { class: 'lv' + curLv },
      h('td', { class: 'w' }, v.word),
      h('td', { class: 'ipa' }, v.ipa ? '/' + v.ipa + '/' : ''),
      h('td', { class: 'zh' }, v.trans || ''),
      h('td', { class: 'ex' },
        v.sentence || '',
        ...savedEx,
        v.note ? h('div', { style: 'margin-top:4px;color:#1d4ed8;' }, '📝 ' + v.note) : null),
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
  const lines = filtered().map((v) => [v.word, `${v.ipa ? '/' + v.ipa + '/ ' : ''}${v.pos || ''}<br>${clean(v.trans)}<br><i>${clean(v.sentence)}</i>${v.note ? '<br>' + clean(v.note) : ''}`]
    .map(clean).join('\t'));
  download('camkuma-anki.tsv', lines.join('\n'), 'text/tab-separated-values');
};
$('#exportJson').onclick = () => download('camkuma-backup.json', JSON.stringify(Object.values(vocab), null, 1), 'application/json');
$('#importJson').addEventListener('change', async (e) => {
  try {
    const raw = JSON.parse(await e.target.files[0].text());
    const items = Array.isArray(raw) ? raw : (raw && raw.vocab ? Object.values(raw.vocab) : null);
    if (!Array.isArray(items)) throw new Error('格式不正確');
    const r = await chrome.runtime.sendMessage({ type: 'vocabImport', items, overwrite: confirm('遇到相同單字時，要以備份檔覆蓋現有資料嗎？') });
    alert(`已匯入 ${r} 筆`);
  } catch (err) { alert('還原失敗：' + err.message); }
  e.target.value = '';
});

/* ---------------- 多裝置同步 ---------------- */
function updateSyncBoxes(mode) {
  $('#webdavBox').hidden = mode !== 'webdav';
  $('#serverBox').hidden = mode !== 'server';
  $('#syncBackup').hidden = mode !== 'webdav';
}

async function loadSyncUi() {
  const s = await CK.getSettings();
  $('#syncMode').value = s.syncMode || 'none';
  $('#webdavUrl').value = s.webdavUrl || '';
  $('#webdavUser').value = s.webdavUser || '';
  $('#webdavPass').value = s.webdavPass || '';
  $('#webdavFile').value = s.webdavFile || 'camkuma-sync.json';
  $('#syncServerUrl').value = s.syncServerUrl || '';
  $('#syncAuto').checked = !!s.syncAuto;
  $('#syncSettings').checked = !!s.syncSettings;
  $('#srvAuthInfo').textContent = s.syncToken ? `已登入：${s.syncUsername || '帳號'}` : '尚未登入';
  if (s.lastSyncAt || s.lastSyncStatus) {
    const t = s.lastSyncAt ? new Date(s.lastSyncAt).toLocaleString() + ' · ' : '';
    $('#syncStatus').textContent = t + (s.lastSyncStatus || '');
  }
  updateSyncBoxes(s.syncMode || 'none');
}

async function saveSyncFields() {
  await CK.setSettings({
    syncMode: $('#syncMode').value,
    webdavUrl: $('#webdavUrl').value.trim(),
    webdavUser: $('#webdavUser').value.trim(),
    webdavPass: $('#webdavPass').value,
    webdavFile: $('#webdavFile').value.trim() || 'camkuma-sync.json',
    syncServerUrl: $('#syncServerUrl').value.trim(),
    syncAuto: $('#syncAuto').checked,
    syncSettings: $('#syncSettings').checked
  });
}

$('#syncMode').addEventListener('change', () => { updateSyncBoxes($('#syncMode').value); saveSyncFields(); });
['#webdavUrl', '#webdavUser', '#webdavPass', '#webdavFile', '#syncServerUrl', '#syncAuto', '#syncSettings'].forEach((id) =>
  $(id).addEventListener('change', saveSyncFields));

$('#srvLogin').onclick = async () => {
  await saveSyncFields();
  $('#srvAuthInfo').textContent = '登入中…';
  const r = await chrome.runtime.sendMessage({
    type: 'serverLogin',
    serverUrl: $('#syncServerUrl').value.trim(),
    username: $('#srvUser').value.trim(),
    password: $('#srvPass').value
  });
  $('#srvAuthInfo').textContent = r && r.error ? ('失敗：' + r.error) : `已登入：${r.username}`;
};

$('#srvRegister').onclick = async () => {
  await saveSyncFields();
  $('#srvAuthInfo').textContent = '註冊中…';
  const r = await chrome.runtime.sendMessage({
    type: 'serverRegister',
    serverUrl: $('#syncServerUrl').value.trim(),
    username: $('#srvUser').value.trim(),
    email: $('#srvEmail').value.trim(),
    password: $('#srvPass').value
  });
  $('#srvAuthInfo').textContent = r && r.error ? ('失敗：' + r.error) : `註冊並登入：${r.username}`;
};

async function runSync(action, label) {
  await saveSyncFields();
  $('#syncStatus').textContent = label + '中…';
  const r = await chrome.runtime.sendMessage({ type: 'syncAction', action });
  if (r && r.error) $('#syncStatus').textContent = '❌ ' + r.error;
  else $('#syncStatus').textContent = '✅ ' + (r.message || '完成');
}

$('#syncTest').onclick = () => runSync('test', '測試連線');
$('#syncMerge').onclick = () => runSync('merge', '智慧雙向合併同步');
$('#syncPush').onclick = () => confirm('確定要用本機生字本覆蓋雲端檔案嗎？') && runSync('push', '上傳覆蓋');
$('#syncPull').onclick = () => confirm('確定要用雲端資料覆蓋本機生字本嗎？') && runSync('pullReplace', '下載覆蓋');
$('#syncBackup').onclick = () => runSync('backup', '上傳備份');

/* ---------------- 一般、AI 與 YouTube 設定 ---------------- */
const form = $('#form');
async function loadSettings() {
  const s = await CK.getSettings();
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else if (el.name === 'disabledHosts') el.value = (s.disabledHosts || []).join('\n');
    else el.value = s[el.name] ?? '';
  }
  $('#extBtns').value = (s.externalButtons || [])
    .map((b) => `${b.name}|${b.url}`).join('\n');
}

let savedTimer = 0;
let formSaveTimer = 0;
function flashSaved(msg) {
  $('#saved').textContent = msg || '已儲存 ✓';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('#saved').textContent = ''; }, 1800);
}

async function saveFormSettings() {
  const patch = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') patch[el.name] = el.checked;
    else if (el.type === 'number') patch[el.name] = Number(el.value) || 20;
    else if (el.name === 'disabledHosts') patch.disabledHosts = el.value.split(/\s+/).map((x) => x.trim()).filter(Boolean);
    else patch[el.name] = el.value.trim ? el.value.trim() : el.value;
  }
  patch.externalButtons = $('#extBtns').value.split('\n').map((line) => {
    const idx = line.indexOf('|');
    if (idx <= 0) return null;
    return { name: line.slice(0, idx).trim(), url: line.slice(idx + 1).trim() };
  }).filter(Boolean);

  await CK.setSettings(patch);
  flashSaved('已儲存 ✓');
}

form.addEventListener('change', saveFormSettings);
form.addEventListener('input', () => {
  clearTimeout(formSaveTimer);
  formSaveTimer = setTimeout(saveFormSettings, 350);
});

$('#testAi').onclick = async () => {
  await saveFormSettings();
  $('#aiTestResult').textContent = '測試中…';
  const r = await chrome.runtime.sendMessage({ type: 'aiTest' });
  $('#aiTestResult').textContent = r && r.error ? ('❌ ' + r.error) : ('✅ 連線成功：' + (r.reply || 'OK'));
};

$('#clearCache').onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: 'clearDictCache' });
  flashSaved(`已清除 ${r.removed} 筆快取`);
};
$('#clearVocab').onclick = async () => {
  if (!confirm('確定要清空本機所有單字嗎？此動作無法復原（建議先備份 JSON）。')) return;
  await chrome.runtime.sendMessage({ type: 'vocabClear' });
  flashSaved('已清空單字本');
};

loadSettings();
loadSyncUi();
renderLibrary();
