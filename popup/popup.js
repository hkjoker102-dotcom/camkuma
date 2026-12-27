const $ = (id) => document.getElementById(id);
let hostname = '';
let activeTabId = null;

function paintAccent(acc) {
  $('accUs').classList.toggle('on', acc !== 'uk');
  $('accUk').classList.toggle('on', acc === 'uk');
}

(async () => {
  const s = await CK.getSettings();
  $('enabled').checked = s.enabled;
  $('highlightUnknown').checked = s.highlightUnknown;
  $('autoPlay').checked = s.autoPlay;
  $('ytEnabled').checked = s.ytEnabled;
  paintAccent(s.accent);
  if (s.syncMode === 'none') $('syncBtn').hidden = true;

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      activeTabId = tab.id;
      if (tab.url && /^https?:/.test(tab.url)) hostname = new URL(tab.url).hostname;
    }
  } catch (e) {}
  if (hostname) {
    $('host').textContent = hostname;
    $('site').checked = !s.disabledHosts.includes(hostname);
  } else {
    $('site').parentElement.hidden = true;
  }

  const { vocab = {} } = await chrome.storage.local.get('vocab');
  $('count').textContent = Object.keys(vocab).length;
})();

$('enabled').onchange = (e) => CK.setSettings({ enabled: e.target.checked });
$('highlightUnknown').onchange = (e) => CK.setSettings({ highlightUnknown: e.target.checked });
$('autoPlay').onchange = (e) => CK.setSettings({ autoPlay: e.target.checked });
$('ytEnabled').onchange = (e) => CK.setSettings({ ytEnabled: e.target.checked });
$('accUs').onclick = () => { paintAccent('us'); CK.setSettings({ accent: 'us' }); };
$('accUk').onclick = () => { paintAccent('uk'); CK.setSettings({ accent: 'uk' }); };
$('site').onchange = async (e) => {
  const s = await CK.getSettings();
  const set = new Set(s.disabledHosts);
  if (e.target.checked) set.delete(hostname); else set.add(hostname);
  CK.setSettings({ disabledHosts: [...set] });
};

$('markKnown').onclick = async () => {
  if (!activeTabId) return;
  try { await chrome.tabs.sendMessage(activeTabId, { type: 'camkumaCommand', cmd: 'markPageBlueKnown' }); } catch (e) {}
  window.close();
};
$('explode').onclick = async () => {
  if (!activeTabId) return;
  try { await chrome.tabs.sendMessage(activeTabId, { type: 'camkumaCommand', cmd: 'explodeAtCursor' }); } catch (e) {}
  window.close();
};
$('reviewPage').onclick = async () => {
  let sent = false;
  if (activeTabId) {
    try {
      await chrome.tabs.sendMessage(activeTabId, { type: 'camkumaCommand', cmd: 'openReviewPage' });
      sent = true;
    } catch (e) {}
  }
  if (!sent) await chrome.runtime.sendMessage({ type: 'openReview', seed: { scope: 'unlearned' } });
  window.close();
};
$('reviewAll').onclick = async () => {
  await chrome.runtime.sendMessage({ type: 'openReview', seed: { scope: 'unlearned' } });
  window.close();
};

$('syncBtn').onclick = () => {
  $('status').textContent = '同步中…';
  chrome.runtime.sendMessage({ type: 'syncAction', action: 'merge' }, (r) => {
    $('status').textContent = r && r.error ? ('同步失敗：' + r.error) : (r && r.message) || '同步完成';
    chrome.storage.local.get('vocab', (d) => { $('count').textContent = Object.keys(d.vocab || {}).length; });
  });
};

const openDash = (hash) => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') + '#' + hash });
  window.close();
};
$('import').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('viewer/viewer.html') }).then(() => window.close());
$('vocab').onclick = () => openDash('vocab');
$('settings').onclick = () => openDash('settings');
