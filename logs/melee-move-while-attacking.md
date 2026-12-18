# melee-move-while-attacking｜平 A 全速邊走邊跳（GDD v0.10）

- 工作卡 id：melee-move-while-attacking（關卡 C 試玩回饋，2026-12-18）
- 執行者：Claude Code（實作工程師）
- 使用者定案：平 A 改為「全速邊走邊跳，起手與判定中鎖定朝向，後搖與下一段連擊可轉向，保留起手／判定中不可換位」。

## 實際修改的檔案

| 檔案 | 內容 |
| --- | --- |
| `src/sim/player.ts` | 1. 新增 `tryApplyBufferedJump()`：地面跳／土狼跳／蹬牆跳的共用邏輯（不轉換主狀態），Idle／Run／Air 與 MeleeAttack 共用；參數 `turnFacingOnWallJump` 控制蹬牆跳是否轉向。<br>2. 新增 `computePlatformMovement()`：把原 Idle／Run／Air 的水平加減速、重力、可變跳高截斷、貼牆滑落、碰撞、土狼時間賦予與著地重置原封不動抽出；新增 `lockFacing` 參數。<br>3. 狀態機 MeleeAttack：進行中（起手／判定中／後搖）於換位／衝刺取消與預約連段判斷之後消費跳躍緩衝，主狀態維持 MeleeAttack；起手／判定中蹬牆跳不轉向，後搖蹬牆跳照常轉向。接段當幀也可消費跳躍緩衝。<br>4. 移動階段 MeleeAttack：改用 `computePlatformMovement()`，`lockFacing = phase !== 'recovery'`，再依移動後位置生成判定框。<br>5. 發動第 1 段平 A 當幀改為傳遞 `justEndedDash`／`justEndedSwap` 旗標（與一般移動一致）。<br>6. `tickPlayerMoveTimers()`：MeleeAttack 期間土狼時間與蹬牆跳輸入鎖定照常倒數。<br>7. 更新檔頭與函式註解為 v0.10。 |
| `src/sim/melee.ts` | 僅更新檔頭規格依據註解為 v0.10（`startMeleeAttack` 原本就依水平輸入設定朝向，符合「接段當幀依輸入轉向」，未改邏輯）。 |
| `tests/melee.test.ts` | 改寫原「空中平 A 不改變水平速度」測試（規則已被 v0.10 取代），改為與不出手對照組逐幀比對；新增 9 條 v0.10 測試（見下）。 |
| `docs/gdd.md` | 升為 v0.10：變更紀錄、第 2.1 節主狀態表、第 3 節平 A 列、第 10.2 節（空中平 A、平 A 期間移動、平 A 朝向、平 A 取消重申）。 |
| `docs/decisions.md` | 新增 2026-12-18 關卡 C 試玩回饋定案條目。 |
| `logs/melee-move-while-attacking.md` | 本檔（新建）。 |

未修改：`src/sim/step.ts`（無需變動）、`tests/swap-cancel.test.ts`（既有斷言全數通過，無需微調）、`tests/golden/`（黃金重播零變動，未執行 `golden:update`）、`config/tunables.json`（保留使用者未提交的試玩調整，未觸碰）、`src/render/`。

## 設計取捨

1. **抽共用函式而非複製**：MeleeAttack 的移動直接呼叫與 Idle／Run／Air 同一份 `computePlatformMovement()`，保證「完全相同」不會日後走鐘；Idle／Run／Air 的計算順序與結果逐位元不變（3 份黃金重播雜湊零變動可佐證）。
2. **主狀態不變量**：MeleeAttack 分支只做移動，不呼叫 `leave_ground`／`land`／`jump` 等狀態轉換；平 A 期間起跳也不產生轉換日誌，只在自然結束（`melee_end`）或被取消時轉出。
3. **跳躍優先序**：沿用 換位 > 衝刺 > 跳 > 平 A。平 A 進行中先判斷後搖換位／衝刺取消，再判斷跳躍；起手／判定中的換位與衝刺仍只留在 6F 緩衝。緩衝為單格，跳躍不會吃掉換位緩衝（有測試覆蓋）。
4. **朝向**：移動階段依 `melee.phase`（本幀狀態機已更新）決定是否鎖定；進入後搖第 1 幀即依輸入轉向。接段當幀由 `startMeleeAttack()` 依水平輸入設定朝向，其後新一段起手鎖定。判定框在移動之後計算，故跟著玩家位置走。
5. **計時器**：原本 MeleeAttack 期間土狼時間與蹬牆跳鎖定被凍結；為符合「與 Idle／Run／Air 完全相同」，改為照常倒數。

## 驗收指令與結果

| 指令 | 結果 |
| --- | --- |
| `npm run typecheck` | 通過（`tsc --noEmit` 無錯誤） |
| `npm run build` | 通過（vite 建置成功，25 modules） |
| `npx vitest run` | 18 檔中 17 檔通過；208 條中 207 條通過、1 條失敗 |
| `git status --short -uall` | 只有 `config/tunables.json`（使用者既有修改）、`docs/decisions.md`、`docs/gdd.md`、`src/sim/melee.ts`、`src/sim/player.ts`、`tests/melee.test.ts`、本 log |

唯一失敗：`tests/tunables.test.ts > tests/fixtures/golden-tunables.json（黃金測試凍結設定） > 與 config/tunables.json 內容一致`。這是**既有、與本次無關**的失敗，原因是使用者試玩時自行修改 `config/tunables.json`（airAccel 64→128、airDecel 32→128、gravity 64→128）尚未同步凍結設定；依指示未修改。

`tests/replay.test.ts`（3 份黃金重播）全數通過，黃金檔零變動。`tests/swap-cancel.test.ts` 16 條全數通過，未修改。

### 新增／改寫的 melee 測試（全部從載入的設定推導幀數與速度，並以「不出手對照組」逐幀比對）

- 改寫：空中下劈期間按住左鍵，位置與速度與一般空中移動完全相同，且 vx 確實改變。
- a) 地面平 A 期間按住右／左，逐幀與不出手完全相同、可達最大跑速、結束轉 Run。
- a) 全速奔跑中出手，整段維持最大跑速。
- b) 起手中起跳＋放開跳鍵截斷，軌跡與不出手相同，整段主狀態維持 MeleeAttack，轉換日誌只有出手與 `melee_end`。
- b) 平 A 中走下平台邊緣，於土狼時間內起跳成功，主狀態維持 MeleeAttack。
- c／d) 起手／判定中按反方向後退：facing 鎖定、判定框在面向側且隨玩家位置移動；後搖第 1 幀依輸入轉向。
- d) 接第 2 段當幀依水平輸入轉向，第 2 段起手／判定中按反向仍鎖定、判定框在左側，後搖第 1 幀轉向。
- 起手中蹬牆跳：vx 推離牆、vy 為蹬牆跳初速、主狀態維持 MeleeAttack、facing 到後搖前維持不變。
- e) 起手／判定中邊走邊按換位只進緩衝，於後搖第 1 幀觸發 `swap_cancel_melee`。
- e) 起手中起跳後於空中按換位，同樣延到後搖第 1 幀觸發。

## 未解決問題（請總指揮確認）

1. **下劈回彈 vs. 可變跳高截斷**：v0.10 平 A 期間照常套用可變跳高截斷。若玩家從起跳一路按住跳鍵、下劈命中回彈（vy = downHitBounceVelocity）後才放開跳鍵，且本次跳躍尚未截斷過，回彈速度會被截斷為 jumpCutVelocity。v0.9 時平 A 期間不做截斷（但平 A 結束後轉 Air 仍可能截斷），規格未明文規定回彈是否受截斷影響。目前依「與 Idle／Run／Air 完全相同」處理，未另加規則；若希望回彈不受截斷，需回寫 GDD 第 10.2 節後再改。
2. **後搖預約連段期間跳躍**：後搖中跳躍與預約連段可並存（緩衝為單格，先按平 A 預約後再按跳仍會起跳），接段後新一段在空中依「空中按住下＝下劈」判定方向。此為既有規則的自然推導，未新增規則，列出供白盒觀察。
