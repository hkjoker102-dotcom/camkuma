/* 共用常數與工具（content script / viewer / dashboard / popup / service worker 皆可載入） */
(function (root) {
  const DEFAULTS = {
    enabled: true,            // 啟用點擊查字
    autoPlay: true,           // 點字後自動播放劍橋發音
    accent: 'us',             // 優先口音：'uk' | 'us'
    dictLang: 'traditional',  // 劍橋雙語字典：'traditional' | 'simplified'
    transLang: 'zh-TW',       // 句子翻譯目標語言
    highlight: true,          // 啟用顏色標示系統
    highlightUnknown: true,   // 自動將未收錄生字標示為藍色（不需先點擊）
    highlightSkipUi: true,    // 網頁按鈕／導覽列略過藍色標示以保持版面整潔
    showFloatingBar: true,    // 顯示頁面右側浮動快捷膠囊
    autoAdd: true,            // 點字時自動加入生字本（level 1 黃色）
    autoHideOnLevel: true,    // 選擇熟悉度後自動關閉查詢卡片
    autoOpenPdf: true,        // 以 Chrome 開啟 PDF 時自動改用 CamKuma 閱讀器
    disabledHosts: [],        // 停用的網站

    // AI 解析設定（OpenAI 相容 API）
    aiBaseUrl: 'https://api.openai.com/v1/chat/completions',
    aiApiKey: '',
    aiModel: 'gpt-4o-mini',
    aiAutoNote: false,        // 查字時自動附帶 AI 語境簡析
    aiPromptNote: '',         // 留空則使用內建預設提示詞
    aiPromptAnalysis: '',     // 留空則使用內建預設提示詞

    // 自訂外部字典按鈕
    externalButtons: [
      { name: 'Cambridge', url: 'https://dictionary.cambridge.org/dictionary/english-chinese-traditional/{word}' },
      { name: 'YouGlish', url: 'https://youglish.com/pronounce/{word}/english' }
    ],

    // YouTube 字幕增強設定
    ytEnabled: true,          // 啟用 YouTube 互動字幕條
    ytAutoPause: true,        // 點擊字幕單字查字典時自動暫停影片
    ytShowBilingual: true,    // 顯示字幕中文翻譯
    ytHideNative: true,       // 隱藏 YouTube 原生字幕避免重疊
    ytAiRepair: false,        // 使用 AI 自動修復無標點英文字幕
    ytFontSize: 20,           // 字幕字體大小 (px)

    // 多裝置同步設定
    syncMode: 'none',         // 'none' | 'webdav' | 'server'
    webdavUrl: '',
    webdavUser: '',
    webdavPass: '',
    webdavFile: 'camkuma-sync.json',
    syncServerUrl: '',
    syncToken: '',
    syncUsername: '',
    syncAuto: false,          // 變更單字後自動合併同步
    syncSettings: false,      // 同步時是否包含一般設定（不含 API Key / 密碼）
    lastSyncAt: 0,
    lastSyncStatus: ''
  };

  // LingKuma / LingQ 色彩體系：未收錄為藍色；1-4 為黃色系；0 (忽略) 與 5 (✓ 已學會) 不標示
  const LEVELS = [
    { level: 0, label: '忽略', key: '`', title: '忽略此字（不標示、不計入學習）[快捷鍵 `]' },
    { level: 1, label: '1', key: '1', title: '新字（深黃）[快捷鍵 1]' },
    { level: 2, label: '2', key: '2', title: '認識一點（黃）[快捷鍵 2]' },
    { level: 3, label: '3', key: '3', title: '熟悉（淺黃）[快捷鍵 3]' },
    { level: 4, label: '4', key: '4', title: '快學會了（底線）[快捷鍵 4]' },
    { level: 5, label: '✓', key: '5', title: '已學會（不標示）[快捷鍵 5]' }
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

  // 是否為應該自動高亮的英文／拉丁字母單字（排除純數字、CJK、過短無意義符號）
  function isTargetWord(w) {
    if (!w || w.length < 2) return false;
    if (!/[A-Za-z]/.test(w)) return false;
    if (/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(w)) return false;
    if (/^\d+(?:[.,\-]\d+)*$/.test(w)) return false;
    return true;
  }

  // 常見英文詞尾還原候選（劍橋查無完全匹配時當備援）
  function lemmaCandidates(word) {
    const w = normalizeWord(word);
    const out = [];
    const add = (x) => { if (x && x.length >= 2 && x !== w && !out.includes(x)) out.push(x); };
    if (w.endsWith('ies') && w.length > 4) add(w.slice(0, -3) + 'y');
    if (w.endsWith('es') && w.length > 3) add(w.slice(0, -2));
    if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) add(w.slice(0, -1));
    if (w.endsWith('ied') && w.length > 4) add(w.slice(0, -3) + 'y');
    if (w.endsWith('ed') && w.length > 3) {
      const stem = w.slice(0, -2);
      add(stem);
      add(stem + 'e');
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) add(stem.slice(0, -1));
    }
    if (w.endsWith('ing') && w.length > 4) {
      const stem = w.slice(0, -3);
      add(stem);
      add(stem + 'e');
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) add(stem.slice(0, -1));
    }
    if (w.endsWith('ly') && w.length > 4) add(w.slice(0, -2));
    return out;
  }

  root.CK = { DEFAULTS, LEVELS, getSettings, setSettings, normalizeWord, isTargetWord, lemmaCandidates };
})(globalThis);
