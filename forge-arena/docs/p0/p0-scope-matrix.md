# FORGE ARENA P0 スコープ・トレーサビリティマトリクス

**基準仕様書:** `FORGE_ARENA_design_v1.3.md`（2.1節、5節、6節、9節、10.3節、14.1〜14.4節）  
**作成担当:** 独立品質保証（Independent QA）  
**目的:** P0 出口判定において「独立 fixture で検証完了すべき範囲」「部分 probe のみ実施範囲」「P1/P2/P3 以降に依存し P0 未検証と明記すべき範囲」を厳格に分離し、未実施項目の合格偽装を防止する。

---

## 分類凡例

| 分類コード | 意味 | P0 出口判定での扱い |
|---|---|---|
| **P0-COMPLETE** | P0 独立 fixture で検証完了すべき範囲 | 必須ゲート。全件 PASS かつ反例（負例）の FAIL 検出を確認 |
| **P0-PROBE** | P0 で部分 probe のみ実施する範囲 | API 実挙動・数値参照・小規模/合成性能の実測と記録を必須とするが、製品側本試験は後続フェーズで完了 |
| **DEFERRED-P1+** | P1/P2/P3 以降に依存し **P0 未検証と明記すべき範囲** | P0 では「未検証（依存フェーズ明記）」として扱い、決して合格扱いしない |

---

## 1. 物理適合テスト（14.2節: PH01〜PH28）

| Gate ID | 試験内容 | P0 分類 | 仕様参照 | P0 での検証範囲・成果物 | 後続フェーズ依存・未検証理由 |
|---|---|---|---|---|---|
| **PH01** | 自由落下（1m、衝突前 0.3s、収束、g=9.5 負例） | **P0-COMPLETE** | 2.1, 3.1, 6.1, 14.2 | Python 独立検算（半陰的 Euler + Rapier TGS-Soft 離散解析解、60/120/240Hz 一次収束、`g=9.5` 負例（`t=0.3s`）：(a) 120Hz `K=1` 離散解析差 `14.183 mm`（`ph01-freefall.test.ts` 実測 / `python-reference-values.json` `14.182563 mm`）、(b) 240Hz `K=1` 半陰的 Euler 離散解析差 `13.991 mm`（`13.990906 mm`）、(c) 240Hz `K=8` TGS-Soft 離散解析差 `13.823 mm`（標準 `g=9.80665` 対 `K=8` 離散参照誤差は `9.17e-4 mm`；`t=1.0s` adapter 負例は `> 150 mm`））＋ Rapier 直接負例テスト | なし（P0 完了対象） |
| **PH02** | 2 剛体・複合剛体の質量・重心・慣性・主軸 | **P0-COMPLETE** | 2.1, 5(#5/#6), 14.2 | Python `eigh` 参照値（L 字・円柱・球・近接固有値、Frobenius $\le 10^{-10}$、$I^{-1}\tau$）＋ 50 組ランダム複合剛体 property テスト＋二重質量計上負例 | なし（P0 完了対象） |
| **PH03** | 固定統合前後の質量・慣性・外部接触形状 | **DEFERRED-P1+** | 5(#4/#6), 14.1, 14.2 | P0 未検証（`assembly` の union-find 統合器が未実装） | **P1/P2**: `packages/assembly` 固定統合と collider 変換実装後に検証 |
| **PH04** | 摩擦斜面（$\theta = \arctan(\sqrt{\mu_a \mu_b}) \pm 2^\circ$） | **P0-COMPLETE** | 2.1, 6.3, 14.2 | Python 12 材質ペア臨界角・静止/滑り加速度参照値＋ Rapier `Multiply` vs `Average` 不一致負例テスト | なし（P0 完了対象） |
| **PH05** | 孤立衝突（$e=0.05$, $e=1.0$, 異質量 3:1, ゼロ運動量） | **P0-COMPLETE** | 2.1, 6.3, 14.2 | Python 解析解（衝突後速度・運動量保存・運動エネルギー散逸 $\Delta K \ge 0$）＋ Rapier 独立衝突 fixture | なし（P0 完了対象） |
| **PH06** | ヒンジ / 直動拘束（横ずれ $\le 2\text{mm}$、限界超過） | **P0-COMPLETE** | 2.1, 3.2, 14.2 | Rapier 直接 revolute / prismatic fixture（通常荷重および質量比 100:1 境界でのアンカー・横ずれ $\le 2\text{mm}$ 検証） | なし（P0 完了対象。S1 実体干渉は PH21/P1-P2） |
| **PH07** | モーター失速（出力仕事 0 でも銅損 > 0、上限遵守） | **DEFERRED-P1+** | 6.2, 14.2 | P0 未検証（電気駆動モデル自体は Python で 6.2 節検算のみ） | **P2**: `sim-core` 駆動・電池会計実装後に検証 |
| **PH08** | モーター孤立系（実変位仕事 vs 運動エネルギー増分・反作用） | **DEFERRED-P1+** | 3.2, 6.2.3, 14.2 | P0 未検証 | **P2**: 駆動ユニット等大反作用・実変位仕事会計実装後に検証 |
| **PH09** | ギア比と無負荷速度・軽量ローター・外力過速度 | **DEFERRED-P1+** | 4, 6.2, 14.2 | P0 未検証 | **P2**: 6.2 節陰的駆動ソルバー実装後に検証 |
| **PH10** | 電池切れ・共有電力予算・枯渇後の惰性 | **DEFERRED-P1+** | 6.2.2, 6.2.5, 14.2 | P0 未検証 | **P2**: 電池残量・2W computer 予約・共有配分実装後に検証 |
| **PH11** | 受動ブレーキ・ばねの散逸性と非逆加速 | **P0-PROBE** | 2.1, 6.2.5, 6.3, 14.2 | **P0 部分 probe**: Rapier `configureMotorModel(ForceBased)` / `configureMotorVelocity` / `setMotorMaxForce` の単位・符号・step 依存性・散逸確認 | **P2**: ばね・ダンパ・坂上保持・高速制動・VM 指令切替を含む本試験 |
| **PH12** | 平地 / 登坂 / 段差での予測整合と参照機体実走 | **DEFERRED-P1+** | 8.2, 13, 14.2 | P0 未検証 | **P3**: コースデータ・Reference Rover 実走実装後に検証 |
| **PH13** | 60/120/240Hz の収束（完走時間・エネルギー 5% 以内） | **DEFERRED-P1+** | 6.1, 14.2 | P0 未検証（単体自由落下の一次収束は PH01 で実施済み） | **P2/P3**: 完成機体の実走・接触系での収束比較 |
| **PH14** | 48 剛体・160 collider 境界安定性・長時間ステップ | **P0-COMPLETE** | 2.1, 8.1, 14.2 | Rapier 最大規模合成 fixture（48 動的剛体・160 collider）での有限値維持・関節非発散・長時間安定性・WASM メモリ計測 | なし（P0 完了対象。実機体 48 剛体構成は P3 で再確認） |
| **PH15** | 120 秒無入力・エネルギー収支（系統的増加検知） | **DEFERRED-P1+** | 6.2.5, 14.2 | P0 未検証 | **P2/P3**: 運動・位置・ばね・電気エネルギー監査実装後に検証 |
| **PH16** | 自己衝突と地形衝突（非接続部品・岩場通り抜け防止） | **DEFERRED-P1+** | 5(#7), 8.2, 14.2 | P0 未検証 | **P1/P2/P3**: ペア限定接触除外とコース障害物実装後に検証 |
| **PH17** | 反転・左右対称・ID 順序・配列置換感度（$\le 0.1$ 点） | **DEFERRED-P1+** | 9, 14.2 | P0 未検証 | **P1/P2/P3**: 正規化・構造順序・採点実装後に検証 |
| **PH18** | スタート整定（360 tick、6cm sag 合法 vs 水平移動/振動不合格） | **DEFERRED-P1+** | 5(#8), 14.2 | P0 未検証 | **P2/P3**: 整定フェーズと初期姿勢配置実装後に検証 |
| **PH19** | 拘束・高速・四象限駆動・坂道後退からの停止→前進 | **P0-PROBE** | 2.1, 6.2.5, 14.2 | **P0 部分 probe**: Rapier 受動ブレーキ API の過速度時散逸・非消失のみ小規模確認 | **P2**: 接地車両制動・壁押し stall・四象限陰的駆動本試験 |
| **PH20** | 電力予算不足時の rollback・checkpoint 復元 | **P0-PROBE** | 2.1, 6.2.4, 14.2 | **P0 部分 probe**: Rapier `takeSnapshot` / `restoreSnapshot` 後の handle 再取得、接触・warm-start・CCD 同一性、p50/p95/p99 計測 | **P2**: 電池予算超過・試行棄却・部分 commit 禁止・B30/B50 枯渇本試験 |
| **PH21** | S1 直動ユニット・質量対称性・6-DOF 有効質量・ばね減衰 | **DEFERRED-P1+** | 3.2, 4, 6.3, 14.2 | P0 未検証 | **P1/P2**: S1 実体形状生成・掃引干渉検査・ばね安定条件実装後に検証 |
| **PH22** | センサー（4 tick contact ラッチ、方位特異点、$\omega \times r$、量子化） | **DEFERRED-P1+** | 3.2, 7, 14.2 | P0 未検証 | **P2**: センサー読み取り・決定論的丸め実装後に検証 |
| **PH23** | コース・境界 1cm/120 tick・動的外形・参照機体完走 | **DEFERRED-P1+** | 8.1, 8.2, 14.2 | P0 未検証 | **P3**: コース進行判定・掃引判定・Reference Rover 完走実装後に検証 |
| **PH24** | 材料共通最小寸法・価格丸め・Pareto 非支配関係 | **DEFERRED-P1+** | 4, 14.2 | P0 未検証 | **P1/P3**: カタログ・予算検証・複数完成機体実走後に検証 |
| **PH25** | 電圧・陰的結合（M400/ratio20/W090、24V/定格・収束） | **P0-PROBE** | 6.2, 14.2 | **P0 部分 probe**: Python 独立検算で M400/ratio20/W090 の 8 動作点（stall〜過速度・逆駆動）の電流区間・ギアブレンド $f$・$W_{\text{gear}} \ge 0$ 参照値を生成 | **P2**: Rapier 結合陰的ソルバー実測と高分解能独立積分との収束比較 |
| **PH26** | バス配分・符号反転・性能（4×M400 2kW/1kW $\lambda$） | **P0-PROBE** | 6.2.2, 13, 14.2 | **P0 部分 probe**: Python 独立検算で Reference Rover 4×M400(ratio10, $u=0.75$, stall) の 2kW($\lambda=1.0$, $P_{\text{cu}}=1381.54\text{W}$) / 1kW($\lambda \approx 0.8499$, $P_{\text{cu}}=997.90\text{W}$)・24 回二分法精度を検証 | **P2**: 複数 actuator 結合ソルバーの収束失敗 0 件と 10.3 節性能予算計測 |
| **PH27** | 競技の識別力・合法ジャンプ・contact-step・耐久 LAB | **DEFERRED-P1+** | 8.2, 8.3, 14.2 | P0 未検証 | **P3**: 3 種以上構造の機体実走・採点校正・600 秒耐久 LAB 実装後に検証 |
| **PH28** | 地形と部門（practice-01 障害・5 コース生成器・継ぎ目・DESIGN/CONTROL） | **P0-PROBE** | 2.1, 6.1, 7.1, 8.2, 14.2 | **P0 部分 probe**: `FIX_INTERNAL_EDGES` 有効/無効の共有頂点 tri-mesh および材質境界別 collider での平面転動継ぎ目（垂直速度・法線・反発）probe | **P3**: 固定練習障害・5 コース PRNG 生成再現性・DESIGN/CONTROL 部門検証 |

---

## 2. 競技・入力・再現性ゲート（14.3節: CF01〜CF14）

| Gate ID | 試験内容 | P0 分類 | 仕様参照 | P0 での検証範囲・成果物 | 後続フェーズ依存・未検証理由 |
|---|---|---|---|---|---|
| **CF01** | 同一ブラウザ / Worker で 10 回実行し完全一致 | **P0-PROBE** | 9, 14.3 | **P0 部分 probe**: Rapier 独立 fixture での同一環境反復ビット一致確認 | **P3**: 完全な機体×コース×ruleset の `stateDigest` 10 回一致 |
| **CF02** | Chrome / Firefox / WebKit・x86_64 / ARM64 横断ビット一致 | **P0-PROBE** | 2.1, 9, 14.3 | **P0 部分 probe**: 利用可能ブラウザでの最小 WASM 起動・P0 fixture 比較（未測定端末/ブラウザは未検証と明記） | **P3/P5**: 全対象ブラウザ・実機（iPad mini 6 / Android）での 9.1 節 checkpoint 列完全一致 |
| **CF03** | 30/60/120FPS・headless・pause/resume・replay で物理不変 | **DEFERRED-P1+** | 1, 6.1, 10.4, 14.3 | P0 未検証 | **P3/P4**: 描画ループ・観戦制御・リプレイ実装後に検証 |
| **CF04** | 採点単調性・完走数優先・タイブレーク推移性・境界 | **DEFERRED-P1+** | 8.3, 14.3 | P0 未検証 | **P3**: 採点式・ランキング比較関数実装後に property test |
| **CF05** | 入力不正拒否（重複キー、深さ/ノード上限、非有限数、過予算、干渉等） | **DEFERRED-P1+** | 3.2, 5, 12, 14.3 | P0 未検証（Rapier 直接の NaN/Infinity 挙動のみ P0 負例テストで確認） | **P1**: bounded JSON parser・Schema・assembly 検証器実装後に検証 |
| **CF06** | 制御 VM（命令数、BigInt $10^{24}$、負の丸め、div0/mod/sqrt/trig、12 関節歩容） | **DEFERRED-P1+** | 7, 14.3 | P0 未検証 | **P1**: `packages/controller-vm` 実装後に検証 |
| **CF07** | 描画値・壁時計が採点に入力されない依存関係検査 | **DEFERRED-P1+** | 1, 6.1, 14.3 | P0 未検証 | **P2/P3/P4**: `sim-core` / `render` 依存境界完成後に検証 |
| **CF08** | 配列順変更・表示名変更で `physicsHash` / `stateDigest` / `score` 一致、Unicode NFC/Bidi | **DEFERRED-P1+** | 3.2, 9, 14.3 | P0 未検証 | **P1/P3**: JCS 正規化・ハッシュ・ID 変更感度試験実装後に検証 |
| **CF09** | コース・catalog・engine 変更でハッシュ変化、別 ruleset 混在禁止 | **DEFERRED-P1+** | 8.4, 9, 14.3 | P0 未検証（`deps.lock.json` / WASM SHA-256 記録は P0 基盤作業） | **P3/P5**: ruleset 管理・ランキング分離実装後に検証 |
| **CF10** | リプレイ欠損・破損・CRC 不正・32MiB 打切り検出とブラウザ再計算 | **DEFERRED-P1+** | 8.4, 9.2, 14.3 | P0 未検証 | **P3/P5**: リプレイ v2 フォーマット・seek table・再計算 UI 実装後に検証 |
| **CF11** | 障害分離（数値異常・入力不正・ホスト異常・通常 DNF、無言成功禁止） | **DEFERRED-P1+** | 9, 12, 14.3 | P0 未検証（P0 負例テストで Rapier の velocity NaN 無言ゼロ化を検知済み→P2 で事前検証必須） | **P2/P3**: `SIM_NUMERICAL_FAILURE` / `VM_ERROR` / `HOST_ABORT` 終端処理実装後に検証 |
| **CF12** | `q`/`-q`、`w=0` 近傍、`-0`、量子化境界、固定コース `seed` 拒否 | **P0-PROBE** | 3.1, 9, 14.3 | **P0 部分 probe**: `q` vs `-q` および `w=0` 近傍の正準化・Rapier 力学一致を P0 property テストで検証済み | **P1/P3**: `-0` 正規化・JCS 量子化境界・固定コース `seed` 引数拒否 |
| **CF13** | 30Hz snapshot→60/120FPS 補間、連続 hinge 累積角、buffer 返却、context loss | **DEFERRED-P1+** | 10.4, 14.3 | P0 未検証 | **P4/P5**: Worker 4-buffer プール・補間レンダラー実装後に検証 |
| **CF14** | オフライン完結（Node/サーバー不要、改変 `verified` 不信用） | **DEFERRED-P1+** | 8.4, 12, 14.3 | P0 未検証 | **P4/P6**: SPEC 配布物・オフライン E2E・IndexedDB 保存実装後に検証 |

---

## 3. UI・性能ゲート（10.3節・14.4節）

| カテゴリ | 試験・予算項目 | P0 分類 | 仕様参照 | P0 での検証範囲 | 後続フェーズ依存・未検証理由 |
|---|---|---|---|---|---|
| **最小ブラウザ起動** | Vite 開発起動 → WebGL 非依存 Worker → 固定 WASM 起動 → 結果 JSON export | **P0-COMPLETE** | 2.1, 14.1 | P0 必須出口条件（最小ブラウザ harness で検証） | なし（P0 完了対象） |
| **P0 物理コア性能計測** | 小規模・48 剛体/160 collider の step・checkpoint/restore p50/p95/p99、WASM メモリ | **P0-PROBE** | 2.1, 10.3 | P0 合成 fixture での基礎計測・暫定選定 ADR 根拠 | **P2/P5**: 陰的駆動・VM・会計込み 1 tick p95 $\le 4\text{ms}$ 計測 |
| **Playwright E2E・画面幅** | Chrome/Firefox/WebKit での import/競技/操作・`360×640`〜PC 横長 5 解像度視覚確認 | **DEFERRED-P1+** | 11, 14.4 | P0 未検証 | **P4/P5**: GARAGE/ARENA/SPEC/HOME/LAB/ANALYSIS/RANKING UI 実装後 |
| **実機モバイル性能・耐久** | iPad mini 6 / Nothing 系 60FPS(代表)・30FPS(最大)、60 秒試走・10 分耐久・20 回再読込 | **DEFERRED-P1+** | 10.3, 14.4 | P0 未検証（実機環境なしでの合格扱いは厳禁） | **P5**: 3D 描画・最適化完了後に実機測定 |
| **配信サイズ・描画予算** | 初期 UI $\le 250\text{KiB}$、初回競技 $\le 3\text{MiB}$、draw calls $\le 100/200$、可視三角形 $\le 100\text{k}/200\text{k}$、管理メモリ $\le 200\text{MiB}$ | **DEFERRED-P1+** | 10.3, 14.4 | P0 未検証（Rapier WASM 単体サイズのみ参考記録） | **P4/P5**: プロダクションビルド・Three.js 描画最適化後に計測 |

---

## 4. P0 独立品質保証で発見された Rapier 0.21.0 技術的知見（P1/P2 実装への必須引継ぎ）

独立 Python 検算および `@dimforge/rapier3d-deterministic@0.21.0` 直接テストにより、設計仕様（5節・6節・9節・14.2節）と実装の整合上、以下の 3 点が必須の注意事項として確認された。

1. **PH01 積分器の離散解析式（TGS ソフトソルバー）:**  
   Rapier 0.21.0 は `numSolverIterations`（既定 4、6.1 節候補 8）の TGS ソフトソルバーを用いるため、自由落下 0.3s の離散位置解は古典的半陰的 Euler の $y_0 - \frac{1}{2}gt^2 - \frac{1}{2}gt\delta t$ ではなく、有効刻み $\delta t_{\text{eff}} = \delta t / N_{\text{solver}}$ に従う $y_0 - \frac{1}{2}gt^2 - \frac{1}{2}gt(\delta t / N_{\text{solver}})$ となる（一次収束は維持され、連続解により近い）。14.2 節 PH01 の規定（「違う積分器は対応する解析式/収束次数を明示」）に従い、暫定選定 ADR およびルールセットにこの解析式を明記すること。
2. **`setAdditionalMassProperties` 後の即時再計算:**  
   Rapier 0.21.0 では `body.setAdditionalMassProperties(...)` を呼んだだけでは次の `world.step()` まで `body.mass()` / `body.principalInertia()` が更新されない。`colliderDesc.setDensity(0)` を設定した上で `body.recomputeMassPropertiesFromColliders()` を明示呼出ししない場合、ステップ前の質量・慣性読み戻しが 0（または collider 由来値のみ）となる。
3. **`NaN` / `Infinity` 入力に対する Rapier の無言サニタイズ:**  
   Rapier 0.21.0 は `setLinvel(NaN/Infinity)` や `addTorque(NaN)` を `world.step()` 内部で **無言で 0 に正規化**する一方、`setTranslation(NaN)` はステップ後も `NaN` のまま残留する。したがって `PhysicsAdapter` はステップ後の有限値検査だけでは不十分であり、9 節 / CF11（「無言の成功禁止」）を満たすために **ステップ前の全入力（力・トルク・速度・姿勢）に対する厳格な有限値ガード**を必須実装とすること。
