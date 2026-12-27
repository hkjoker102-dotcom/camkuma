# CamKuma – 劍橋發音閱讀助手

參考 [LingKuma](https://github.com/lingkuma/LingKuma) 的「點字即學」設計，並加入個人化改動的 Chrome 擴充功能（Manifest V3）。

## 與 LingKuma 的差異
1. **發音來自劍橋字典**：點單字後，英式／美式發音音檔與 IPA 音標都直接取自 Cambridge Dictionary（英漢雙語版），並可自動播放。
2. **匯入 PDF**：控制台「PDF 書庫」可匯入／拖曳 PDF，存在瀏覽器 IndexedDB，記錄閱讀進度。
3. **Chrome 開啟 PDF 時也能用**：擴充功能會把 PDF 導向內建的 pdf.js 閱讀器（Chrome 原生 PDF 檢視器不允許擴充功能存取文字），在 PDF 內一樣能點字查詢、標示生字。

## 安裝
1. 開啟 `chrome://extensions`，打開右上角「開發人員模式」。
2. 「載入未封裝項目」→ 選擇本資料夾 `camkuma/`。
3. 要讀取本機 `file://` PDF：在該擴充功能的「詳細資料」開啟「允許存取檔案網址」（或直接用「匯入 PDF」，不需要此設定）。

## 使用
- **點一下單字**：劍橋發音 (UK/US)、音標、釋義、中文翻譯、所在句子與句子翻譯；單字自動加入單字本。
- **拖曳選取**一段文字：顯示翻譯。**Alt+點擊**：連結／按鈕上的字也能查。
- 熟悉度 1–4 會以藍／黃色標示在頁面與 PDF 上，✓ 表示已學會（不再標示）。
- 控制台（擴充功能圖示 → 單字本／設定）：搜尋、篩選、匯出 CSV / Anki TSV、JSON 備份還原，以及設定。
- PDF 閱讀器上方的「Chrome 原生檢視」可暫時改用內建檢視器；設定中可關閉自動導向。

## 結構
```
manifest.json
background.js          Service worker：訊息路由、生字本寫入、PDF 導向
offscreen/             抓取並解析劍橋頁面（需要 DOM）、播放發音音檔
content/core.js        點字查詢、查詢卡片、生字標示（網頁與 PDF 閱讀器共用）
viewer/                pdf.js 閱讀器（URL / 書庫）
dashboard/             書庫、單字本、設定
popup/                 工具列快速開關
lib/                   common.js、pdfdb.js、cambridge-parse.js、pdfjs/（vendored pdfjs-dist 6.5.438）
```

## 注意
- 資料（單字本、PDF）只存在本機瀏覽器；查詢時會向 dictionary.cambridge.org 與 translate.googleapis.com（句子翻譯）發送請求。
- 劍橋字典頁面結構若改版，需更新 `lib/cambridge-parse.js` 的選擇器。
