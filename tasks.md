# tasks.md｜swap-boss-whitebox 工作卡（階段 2 草案，待關卡 B 簽核）

狀態：草案 v1（2026-12-17）。關卡 B 通過前不得派工執行。

## 使用規則

- 執行者必須先讀 `AGENTS.md`、`docs/brief.md`、`docs/gdd.md`、`docs/decisions.md`。
- 「輸入檔案」列出該卡可以新增或修改的檔案；該卡可讀取其他已完成卡片的產出，但不得修改。需要修改清單外的檔案時停下回報。
- 每張卡的驗收至少包含：`npx tsc --noEmit` 無錯、`npm run build` 通過、`npx vitest run` 全綠（含先前卡片的測試）。
- 驗收結果寫進 `logs/<id>.md`，寫完即停。
- 所有數值放 `config/tunables.json`（初值照 `docs/gdd.md` 第 3 節），模擬層只用整數定點數。
- 規格沒寫清楚的地方不准自己補規則，停下寫進 `logs/<id>.md`。

## 已知阻塞

- 本機 `DESKTOP-JFTBB98` 的 `gemini` CLI 不在 PATH（2026-12-17 檢查）。標為「Gemini CLI（主力）」的卡片在主力工具可用前不能派工；改派方式待使用者決定。

---

## M1｜白盒骨架、60Hz 定點模擬與玩家雙換位狀態機

### T-01　專案骨架：Vite + TypeScript + Vitest + 參數檔
- 指派：Qwen4＋pi（雜工）
- 輸入檔案：`package.json`、`package-lock.json`、`tsconfig.json`、`vite.config.ts`、`vitest.config.ts`、`index.html`、`.gitignore`、`config/tunables.json`、`src/main.ts`、`src/sim/.gitkeep`、`src/render/.gitkeep`、`src/debug/.gitkeep`、`tests/.gitkeep`、`tests/tunables.test.ts`、`README.md`、`logs/T-01.md`
- 做什麼：建立 Vite + TypeScript + Vitest 專案與資料夾骨架 `src/sim/`、`src/render/`、`src/debug/`、`tests/`。新增 npm scripts：`dev`、`build`、`test`（`vitest run`）、`typecheck`（`tsc --noEmit`）。建立單一參數檔 `config/tunables.json`，填入 `docs/gdd.md` 第 3、2.2、8 節所有初值（幀數、冷卻、距離、緩衝、血量、次數上限、定點比例 1px = 256 等）；JSON 內以整數幀與整數 px 表示，px/s 速度須換算成每幀定點單位並記錄換算方式。`src/main.ts` 只放一個顯示「白盒骨架」的空白頁。對應 `docs/gdd.md` 第 9.1、9.4 節。
- 驗收方式：`npm install` 後執行 `npm run typecheck`、`npm run build`、`npx vitest run` 全部通過；`tests/tunables.test.ts` 驗證參數檔可載入且所有數值為整數；`npm run dev` 可開啟空白頁。
- 依賴：無
- 狀態：[ ] 待做

### T-02　定點數、固定 60Hz 迴圈、世界資料與 AABB 碰撞
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/sim/fixed.ts`、`src/sim/loop.ts`、`src/sim/world.ts`、`src/sim/collision.ts`、`src/sim/rng.ts`、`src/sim/state.ts`、`src/sim/config.ts`、`tests/fixed.test.ts`、`tests/collision.test.ts`、`tests/loop.test.ts`、`logs/T-02.md`
- 做什麼：實作整數定點數工具（1px = 256、px↔定點換算、整數除法與明確取整規則）；60Hz 累加器迴圈，將真實時間切成固定步，模擬步函式本身不接觸真實時間；白盒世界資料（AABB 實心地形、Hazard 區、房間邊界）與自寫 AABB 碰撞解析（軸分離、不穿透）；種子 RNG（模擬層禁用 `Math.random()`）；模擬狀態型別與狀態雜湊函式的骨架；參數檔載入與雜湊。對應 `docs/gdd.md` 第 9.2 節。
- 驗收方式：`npx vitest run` 通過，測試涵蓋：定點換算往返一致、碰撞不穿透、同種子 RNG 序列相同、累加器在不同真實幀間隔下產生相同步數結果；`rg` 檢查 `src/sim/` 內無 `Math.random`、`Date`、`performance`。
- 依賴：T-01
- 狀態：[ ] 待做

### T-03　輸入格式、輸入緩衝與玩家基礎移動狀態機
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/sim/input.ts`、`src/sim/buffer.ts`、`src/sim/player.ts`、`src/sim/step.ts`、`src/sim/log.ts`、`config/tunables.json`、`tests/input-buffer.test.ts`、`tests/player-move.test.ts`、`logs/T-03.md`
- 做什麼：定義每幀輸入位元遮罩（move、jump、dash、attack、place_marker、swap 與方向）；單格輸入緩衝（6F，新輸入覆蓋舊的，同幀優先序 換位 > 衝刺 > 跳 > 平 A）；玩家基礎移動：左右加速、可變高度跳、土狼時間 6F、跳躍緩衝 6F、貼牆滑落與蹬牆跳；`step(state, input, config) → nextState` 純函式與固定每幀更新順序骨架；狀態轉換日誌（幀號、前狀態、後狀態、原因）。本卡只處理 Idle / Run / Air，其他動作留待後續卡片。對應 `docs/gdd.md` 第 2.1、2.2 節輸入緩衝、第 8 節基礎平台移動、第 9.2 節。
- 驗收方式：`npx vitest run` 通過，測試涵蓋：緩衝過期丟棄、新輸入覆蓋舊輸入、同幀優先序、土狼時間第 6F 可跳第 7F 不可跳、跳躍緩衝落地即跳；同一輸入序列跑兩次狀態雜湊相同。
- 依賴：T-02
- 狀態：[ ] 待做

### T-04　三段平 A 與同鍵雙模衝刺
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/sim/melee.ts`、`src/sim/dash.ts`、`src/sim/player.ts`、`src/sim/step.ts`、`src/sim/hitbox.ts`、`config/tunables.json`、`tests/melee.test.ts`、`tests/dash.test.ts`、`logs/T-04.md`
- 做什麼：三段平 A 狀態（起手／判定中／後搖拆開記錄），上劈／下劈，下劈命中回彈並重置空中衝刺次數；Hitbox／Hurtbox 資料結構與 AttackInstanceID（同一招不重複結算）；同鍵雙模衝刺：戰鬥中無敵衝刺就緒就發無敵衝刺並進冷卻，否則一般衝刺；脫戰時永遠無敵衝刺且不進冷卻；一般衝刺空中 1 次；無敵幀用獨立整數計數器，不隨狀態轉換清除；平 A 後搖可被衝刺取消。對應 `docs/gdd.md` 第 2.1、3、8 節。
- 驗收方式：`npx vitest run` 通過，測試涵蓋：平 A 各階段幀數、AttackInstanceID 不重複扣血、雙模衝刺選擇條件、冷卻只在戰鬥中倒數、空中一般衝刺次數、無敵幀計數獨立。
- 依賴：T-03
- 狀態：[ ] 待做

### T-05　放置紀錄點與紀錄點管理
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/sim/marker.ts`、`src/sim/player.ts`、`src/sim/step.ts`、`config/tunables.json`、`tests/marker.test.ts`、`logs/T-05.md`
- 做什麼：獨立按鍵在腳下放置紀錄點；場上最多 2 個，放第 3 個時移除最舊的（FIFO，不論剩餘次數）；每點 `usesLeft = 2`；放置冷卻 3.0s（只在戰鬥中計算，脫戰立即就緒）；放置後搖 15F，可被衝刺或換位取消（換位取消由 T-06 接上）；Hazard 區禁止放點；Dead 時清除全部紀錄點。對應 `docs/gdd.md` 第 3、6 節漏洞 05、第 8 節。
- 驗收方式：`npx vitest run` 通過，測試涵蓋：第 3 個點移除最舊點、放置冷卻、脫戰冷卻重置、後搖可被衝刺取消、Hazard 禁止放點。
- 依賴：T-04
- 狀態：[ ] 待做

### T-06　4F 換位與換位取消規則
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/sim/swap.ts`、`src/sim/player.ts`、`src/sim/marker.ts`、`src/sim/step.ts`、`config/tunables.json`、`tests/swap.test.ts`、`logs/T-06.md`
- 做什麼：完整實作 `docs/gdd.md` 第 2.2 節：目標選擇（搖桿方向指向的點優先，無方向選最新的點）；玩家與點交換座標；保留完整速度、朝向不變；可發動狀態排除 HurtStun、Dead、平 A 起手、平 A 判定中；平 A 起手／判定中與 HurtStun 中按下的換位只進緩衝，於後搖第一幀或硬直結束幀檢查；4F 傳送第 1–2 幀受擊框在原位、第 3–4 幀在目標點；第 3 幀 16px 8 向推擠，仍卡牆則取消（點不變、不消耗 usesLeft、不計 8F 間隔）；期間暫停重力、凍結速度，第 5 幀還原；成功換位 usesLeft -1，歸零銷毀；兩次成功換位間隔至少 8F；無敵衝刺中換位結束衝刺但保留剩餘無敵幀；傳送途中受擊照扣血、不中斷，硬直從第 5 幀開始；傳送中 HP 歸零跑完 4F 後進 Dead；死亡與受擊硬直狀態一併實作（硬直 20F、之後無敵 45F）。
- 驗收方式：`npx vitest run` 通過，`tests/swap.test.ts` 至少涵蓋：第 2.2 節每一列規則各一個測試、平 A 起手前段按換位因緩衝過期不觸發、後搖取消、硬直結束緩衝發動、卡牆取消不消耗次數、FIFO 點與 usesLeft 歸零銷毀、8F 間隔、傳送中受擊延後硬直。
- 依賴：T-05
- 狀態：[ ] 待做

### T-07　白盒房間、Canvas 2D 渲染、鍵盤輸入與就緒提示
- 指派：Qwen4＋pi（雜工）
- 輸入檔案：`src/render/canvas.ts`、`src/render/scene.ts`、`src/render/input-keyboard.ts`、`src/render/indicators.ts`、`src/main.ts`、`index.html`、`src/sim/world.ts`、`config/tunables.json`、`tests/world-layout.test.ts`、`logs/T-07.md`
- 做什麼：建立白盒房間：平地＋2 座不同高度平台＋1 面牆（`docs/gdd.md` 第 7.1 節）；鍵盤對應到輸入位元遮罩，渲染層負責取樣，模擬層只收遮罩；Canvas 2D 以純色塊繪製地形、玩家、紀錄點與剩餘次數；無敵衝刺就緒提示用顏色區分（白盒不做音效）；固定 60Hz 累加器接入畫面更新；渲染只讀狀態不回寫。對應 `docs/gdd.md` 第 3 節就緒提示、第 9.1 節。
- 驗收方式：`npm run build` 通過；`npm run dev` 開啟後可用鍵盤移動、跳躍、衝刺、平 A、放點、換位；`rg` 檢查 `src/render/` 不寫入模擬狀態；`tests/world-layout.test.ts` 驗證房間含 2 座不同高度平台與 1 面牆。
- 依賴：T-06
- 狀態：[ ] 待做

---

## M2｜五招木樁 Boss、除錯疊層、確定性重播與 H1–H3 遙測

### T-08　資料驅動的五招原型木樁 Boss
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/sim/boss/boss.ts`、`src/sim/boss/moves.ts`、`src/sim/boss/scheduler.ts`、`src/sim/step.ts`、`src/sim/hitbox.ts`、`config/tunables.json`、`tests/boss.test.ts`、`src/render/scene.ts`、`logs/T-08.md`
- 做什麼：BossMove 資料結構（telegraph、active、recovery、hitboxes、markerEffect），5 招數值放參數檔；實作第 5 節 5 個原型：全場地板掃擊、連三段突進、抹點震波、落點陷阱、大招收招硬直；排程用固定＋帶權重隨機序列，隨機只走種子 RNG；玩家受擊、Boss 受平 A 傷害與玩家／Boss 血量結算（初值 5 格／2 格）；渲染層補上 Boss 與預兆的色塊顯示。對應 `docs/gdd.md` 第 5、8 節。
- 驗收方式：`npx vitest run` 通過，測試涵蓋：每招預兆 → 判定 → 收招的幀數、抹點震波清除紀錄點、落點陷阱只在被標記的點判定、同種子排程序列相同、平 A 對 Boss 扣血。
- 依賴：T-07
- 狀態：[ ] 待做

### T-09　除錯疊層、逐幀前進／慢動作、瀏覽器即時調參
- 指派：Qwen4＋pi（雜工）
- 輸入檔案：`src/debug/overlay.ts`、`src/debug/frame-control.ts`、`src/debug/tuner.ts`、`src/main.ts`、`src/render/canvas.ts`、`tests/tuner.test.ts`、`logs/T-09.md`
- 做什麼：除錯疊層顯示目前狀態、狀態幀計數、無敵幀計數、換位間隔計數、每個紀錄點 usesLeft、輸入緩衝內容、幀號；除錯鍵：暫停、逐幀前進、慢動作；瀏覽器內調參面板直接修改參數並立即生效，不需重啟，並可匯出目前參數為 JSON。模擬層不因此改變純函式介面。對應 `docs/gdd.md` 第 9.4 節。
- 驗收方式：`npm run build` 通過；手動檢查疊層六項資訊皆顯示、逐幀前進可逐幀看到 4F 傳送的受擊框位置、改冷卻後不重啟即生效；`tests/tuner.test.ts` 驗證調參後設定雜湊改變且模擬使用新值。
- 依賴：T-08
- 狀態：[ ] 待做

### T-10　輸入錄製、確定性重播、黃金雜湊測試與狀態轉換日誌
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/debug/recorder.ts`、`src/sim/replay.ts`、`src/sim/hash.ts`、`src/sim/log.ts`、`src/debug/overlay.ts`、`tests/golden/`、`tests/replay.test.ts`、`package.json`、`logs/T-10.md`
- 做什麼：錄製格式為每幀輸入位元遮罩清單＋設定檔雜湊＋隨機種子；重播以錄製輸入驅動模擬，逐幀計算狀態雜湊；黃金測試：固定輸入腳本產生的逐幀雜湊存成 `tests/golden/`，比對不一致即失敗；同一紀錄重播兩次狀態日誌逐行一致；提供重播與錄製的除錯操作。對應 `docs/gdd.md` 第 9.2、9.4 節。
- 驗收方式：`npx vitest run` 通過，包含黃金雜湊測試與「同紀錄重播兩次雜湊一致」測試；手動錄一段操作、重播，畫面與日誌相同。
- 依賴：T-09
- 狀態：[ ] 待做

### T-11　H1–H3 遙測匯出
- 指派：Gemini CLI（主力）
- 輸入檔案：`src/debug/telemetry.ts`、`src/sim/telemetry-events.ts`、`src/sim/step.ts`、`src/debug/overlay.ts`、`tools/h1-runner.ts`、`tests/telemetry.test.ts`、`package.json`、`logs/T-11.md`
- 做什麼：記錄第 7.3 節遙測項目：換位總次數與各來源狀態換位次數（含從平 A 後搖、無敵衝刺中、硬直結束後緩衝發動）、無敵／一般衝刺次數、每招吃招次數與連鎖吃招次數、每招成功迴避方法（無敵衝刺、換位、一般衝刺、走位、其他）、血量與傷害結算；H3 客觀值：換位輸入到傳送完成的幀數；H1 批次工具：依候選佈點對 5 個原型各跑 N = 10 次並輸出結果表（玩家操作以指定輸入腳本或重播紀錄驅動）；遙測不得影響模擬結果。
- 驗收方式：`npx vitest run` 通過，測試涵蓋：開啟遙測前後同一輸入的逐幀狀態雜湊相同、各來源換位計數正確、H2 換位迴避占比計算正確；H1 批次工具可輸出結果表。
- 依賴：T-10
- 狀態：[ ] 待做

---

## 依賴關係

T-01 → T-02 → T-03 → T-04 → T-05 → T-06 → T-07 → T-08 → T-09 → T-10 → T-11

## 白盒之後（不在本批工作卡）

- 使用者實玩與調參，判定 H1–H3。
- 引擎決策點。
- M3 正式 Boss、M4 多房間與能力門。
