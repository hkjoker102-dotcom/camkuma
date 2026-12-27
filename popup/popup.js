const $ = (id) => document.getElementById(id);
let hostname = '';

(async () => {
  const s = await CK.getSettings();
  $('enabled').checked = s.enabled;
  $('autoPlay').checked = s.autoPlay;

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url && /^https?:/.test(tab.url)) hostname = new URL(tab.url).hostname;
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
$('autoPlay').onchange = (e) => CK.setSettings({ autoPlay: e.target.checked });
$('site').onchange = async (e) => {
  const s = await CK.getSettings();
  const set = new Set(s.disabledHosts);
  if (e.target.checked) set.delete(hostname); else set.add(hostname);
  CK.setSettings({ disabledHosts: [...set] });
};

const openDash = (hash) => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') + '#' + hash });
  window.close();
};
$('import').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('viewer/viewer.html') }).then(() => window.close());
$('vocab').onclick = () => openDash('vocab');
$('settings').onclick = () => openDash('settings');
