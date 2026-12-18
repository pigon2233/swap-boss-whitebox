# swap-boss-whitebox｜雙紀錄點換位・背板 Boss 白盒戰鬥房

TypeScript ＋ Vite ＋ Canvas 2D ＋ Vitest，瀏覽器執行，不使用遊戲引擎（GDD 第 9.1 節）。
規格唯一來源為 `docs/gdd.md`（v0.9）；所有可調參數集中在 `config/tunables.json`。

## 開發指令

| 指令 | 說明 |
| --- | --- |
| `npm install` | 安裝相依套件（只裝在專案本地 `node_modules`） |
| `npm run dev` | 啟動 Vite 開發伺服器 |
| `npm run build` | 類型檢查（`tsc --noEmit`）＋ 建置到 `dist/` |
| `npm test` | 執行 Vitest（`vitest run`） |
| `npm run typecheck` | 只執行 `tsc --noEmit` |
| `npm run golden:update` | 重新產生 `tests/golden/*.golden.json` 黃金重播基準檔 |
| `npm run h1:run` | 執行 H1 批次驗證工具（4 套候選佈局 × 5 原型 × 10 輪＋標準隨機排程，輸出結果表與 H1 判定） |

### H1 批次驗證工具進階選項（T-16）

`npm run h1:run` 讀取 `config/tunables.json` 與 `tests/fixtures/h1-layouts.json`，並使用 `tests/fixtures/h1-script.ts` 固定反應腳本執行確定性模擬（可附帶 `--` 傳遞參數）：

- 預設執行：`npm run h1:run`（`seed = 1000..1009`，共 10 輪）
- 指定起始種子與輪數：`npm run h1:run -- --seed=2026 --rounds=10`
- 輸出完整 JSON 報告：`npm run h1:run -- --json`

## 目錄骨架（T-01）

```
config/tunables.json          單一參數檔（全部初值，見下）
tests/fixtures/golden-tunables.json  黃金測試凍結設定（內容與 tunables.json 相同）
src/main.ts                   入口（目前只顯示空白頁）
src/sim/                      模擬層（純函式；後續工作卡實作）
src/render/                   渲染層（只讀狀態；後續工作卡實作）
src/debug/                    除錯工具（後續工作卡實作）
tests/                        單元測試
```

## 參數換算方式（GDD 第 10 節 → `config/tunables.json`）

所有數值為「初值・待白盒驗證」。換算規則如下：

1. **固定步長 60Hz**：模擬一律以整數幀計數，不使用浮點秒數（GDD 技術鐵則第 9 條）。
   秒數 × 60 = 整數幀。例：2.5s → 150F、0.35s → 21F、3.0s → 180F、0.8s → 48F、1.5s → 90F。
   GDD 已直接標註幀數者（如冷卻 150F、21F、180F）照抄。
2. **整數定點數：1px = 256 單位**（`meta.fixedPointScale = 256`）。
   - 速度（px/幀）× 256 = 單位/幀。例：最大跑速 4 px/幀 → 1024；跳躍 -11 px/幀 → -2816；
     無敵衝刺 15 px/幀（180px ÷ 12F）→ 3840；一般衝刺 16 px/幀（160px ÷ 10F）→ 4096；
     Boss 突進 12 px/幀 → 3072；擊退水平 6 px/幀 → 1536、垂直 -4 px/幀 → -1024；
     下劈回彈 -7 px/幀（-420 px/s ÷ 60）→ -1792。
   - 加速度（px/幀²）× 256 = 單位/幀²。例：重力 0.25 px/幀² → 64；地面加速度 128、地面減速度 256、
     空中加速度 64、空中減速度 32（GDD 第 10.1 節已直接給定點值）。
   - 距離與尺寸（px）一律 × 256 轉為定點單位。例：推擠上限 16px → 4096；抹點震波半徑 200px → 51200；
     玩家碰撞盒 20×40px → 5120×10240；Boss 碰撞盒 64×96px → 16384×24576；
     橫劈判定 68×32px → 17408×8192；上劈／下劈 40×68px → 10240×17408；
     落點陷阱 80×80px → 20480×20480；地板掃擊高度 48px → 12288；連三段突進判定 72×64px → 18432×16384。
3. **座標系**：y 軸向下為正（GDD 第 10 節），因此向上速度為負值（跳躍、蹬牆跳、擊退垂直分量）。
4. **整數除法**：一律向負無限大（floor）取整（GDD 第 10 節）；模擬層嚴禁浮點數。
5. **換算原則**：GDD 第 10 節與前文衝突時以第 10 節為準。例：受擊無敵採第 10.4 節
   「受擊當幀起算 65F（含 20F 硬直）」，而非第 3 節舊版「硬直結束後 45F」，故 `damage.hitInvulnFrames = 65`。

## 黃金測試設定

`tests/fixtures/golden-tunables.json` 為黃金測試凍結設定，內容與 `config/tunables.json` 相同
（GDD 第 10.9 節：黃金測試不讀 `config/tunables.json`，避免使用者調參讓測試變紅）。
`.gitattributes` 規定 `*.json` 與 `tests/golden/**` 使用 `eol=lf`，確保換行不影響設定檔雜湊。