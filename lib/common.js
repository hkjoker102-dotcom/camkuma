/* 共用常數與工具（content script / viewer / dashboard / popup / service worker 皆可載入） */
(function (root) {
  const DEFAULTS = {
    enabled: true,          // 啟用點擊查字
    autoPlay: true,         // 點字後自動播放劍橋發音
    accent: 'us',           // 優先口音：'uk' | 'us'
    dictLang: 'traditional',// 劍橋雙語字典：'traditional' | 'simplified'
    transLang: 'zh-TW',     // 句子翻譯目標語言
    highlight: true,        // 在頁面上標示生字
    autoAdd: true,          // 點字時自動加入生字本
    autoOpenPdf: true,      // 以 Chrome 開啟 PDF 時自動改用 CamKuma 閱讀器
    disabledHosts: []       // 停用的網站
  };

  const LEVELS = [
    { level: 1, label: '1', title: '新字' },
    { level: 2, label: '2', title: '認識一點' },
    { level: 3, label: '3', title: '熟悉' },
    { level: 4, label: '4', title: '快學會了' },
    { level: 5, label: '✓', title: '已學會（不再標示）' }
  ];

  async function getSettings() {
    const { settings } = await chrome.storage.local.get('settings');
    return Object.assign({}, DEFAULTS, settings || {});
  }

  async function setSettings(patch) {
    const cur = await getSettings();
    const next = Object.assign({}, cur, patch);
    await chrome.storage.local.set({ settings: next });
    return next;
  }

  // 單字正規化：小寫、統一撇號、去除所有格 's
  function normalizeWord(w) {
    return String(w || '')
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/'s$/, '')
      .replace(/^['\-]+|['\-]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  root.CK = { DEFAULTS, LEVELS, getSettings, setSettings, normalizeWord };
})(globalThis);
