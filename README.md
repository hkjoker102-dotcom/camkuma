# CamKuma – 劍橋發音閱讀助手

參考 [LingKuma](https://github.com/lingkuma/LingKuma) 設計打造的 Chrome 擴充功能（Manifest V3），整合 **劍橋字典真人發音**、**自動藍黃生熟詞標示**、**PDF 匯入與即時閱讀查字**、**AI 句子解析與單詞爆炸**、**YouTube 互動雙語字幕**，以及 **WebDAV / 自架伺服器多裝置同步**。

## 核心特色
1. **發音來自劍橋字典（英式／美式預設口音）**：點任何單字即顯示 Cambridge Dictionary（英漢雙語）英式 (UK)／美式 (US) 音標與釋義，自動播放所選預設口音；可於彈出視窗、設定頁或查詢卡片點擊 `UK`／`US` 一鍵切換預設口音。
2. **自動藍黃標示系統（免先點擊）＋ 快捷鍵**：
   - **藍色**：網頁、PDF、YouTube 字幕中尚未收錄的英文單字，開啟頁面即自動標示為藍色。
   - **黃色（1–4 級）**：點擊收藏／學習中的單字與多詞片語會轉為黃色（隨熟悉度由深黃轉淺黃與底線）。
   - **無顏色（`忽略` / `✓ 已學會`）**：設為「忽略」或「已學會」後自動移除標示；右側浮動膠囊或 PDF 工具列提供一鍵「✓ 藍字已讀」（附復原）。
   - **熟悉度快捷鍵**：開啟查詢卡片（或滑鼠移到單詞爆炸的單字卡）時可直接按 `` ` ``＝忽略、`1`–`4`＝1–4 級、`5`＝✓ 已學會（在筆記輸入框打字時不觸發）。
3. **匯入 PDF & Chrome 開啟 PDF 即時可用**：
   - 控制台「PDF 書庫」支援選檔或拖曳匯入（存於瀏覽器 IndexedDB，記住閱讀頁碼）。
   - 用 Chrome 開啟線上或本機 PDF 時，自動導向內建 `pdf.js` 閱讀器，一樣有自動藍黃標示、點字劍橋發音、單詞爆炸與 AI 解析。
4. **AI 解析與單詞爆炸**：
   - **✨ AI 語境簡析（推薦筆記）**：根據所在句子分析該詞語境含義，可一鍵填入筆記。
   - **🧠 AI 句子結構解析 + 連續追問**：串流解析語法結構並支援多輪追問；可填任何 OpenAI 相容端點（OpenAI、DeepSeek、OpenRouter、Gemini OpenAI 相容介面、Ollama 等）。
   - **💥 單詞爆炸（`Alt + E`）**：一次列出整句所有未學會單字，附劍橋 IPA、發音鈕與熟悉度調整。
5. **YouTube 字幕增強**：
   - 擷取影片字幕並智慧合併斷句，提供懸浮雙語互動字幕條與可收合時間軸字幕清單。
   - 字幕上的單字自動藍黃標示，點擊單字自動暫停影片並查劍橋發音；支援 `R` 單句重播、`J` / `L` 上下句、及 **✨ AI 修復無標點字幕**。
6. **多裝置同步**：
   - 支援 **WebDAV**（堅果雲、Nextcloud、Alist、NAS）與 **自架同步伺服器（相容 LingKuma Server API）**，含時間戳合併與刪除紀錄同步，並可啟用背景自動同步。

## 安裝
1. 開啟 `chrome://extensions`，打開右上角「開發人員模式」。
2. 點擊「載入未封裝項目」→ 選擇 `camkuma/` 資料夾。
3. 若需直接開啟本機 `file://` PDF：在擴充功能「詳細資料」開啟「允許存取檔案網址」（或直接用「匯入 PDF」）。

## 結構
```
manifest.json
background.js          Service worker：劍橋查詞、AI 串流、同步排程、PDF 導向
offscreen/             解析劍橋頁面與播放劍橋發音音檔
content/core.js        自動藍黃標示、點字卡片、AI 追問視窗、單詞爆炸、浮動膠囊
content/youtube.js     YouTube 互動雙語字幕條、時間軸清單與 AI 標點修復
content/yt-injected.js 注入頁面主環境攔截 YouTube timedtext 與軌道資訊
viewer/                pdf.js 閱讀器（URL / 書庫）
dashboard/             PDF 書庫、單字本（匯出 CSV/Anki/JSON）、多裝置同步、設定
popup/                 工具列快速開關與一鍵同步
lib/                   common.js、sync.js、pdfdb.js、cambridge-parse.js、pdfjs/
```
