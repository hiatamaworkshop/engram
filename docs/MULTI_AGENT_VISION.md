# Multi-Agent Vision — Brain AI, Quantum Nodes, and Fractal Architecture

> 注記（2026-12-19、roadmap の C24）：engram・Sphere・Cairn の関係は https://engram-docs-8tj.pages.dev/engram/ecosystem が正本。この文書の Sphere の記述は当時の設計の記録。Sphere との接続の今の状態は `SPHERE_FEDERATION.md` の冒頭の注記にある。

> 注記（2026-12-10、roadmap の C19）：engram の mycelium 連携は撤去済み。receptor の `mycelium_filter`（`mycelium-cache.ts`・`mycelium-sink.ts`）と、gateway の `POST /mycelium/report`・`myceliumMetrics` の更新は、もうコードに無い。この文書の mycelium の記述は、当時の設計の記録として残している。

> 未来構想ドキュメント。実装済みの receptor/persona/prior-block を基盤に、異種 AI 協調とスケーラブルなオーケストレーションを構想する。

**関連ドキュメント:**
- [RECEPTOR_ARCHITECTURE.md](./RECEPTOR_ARCHITECTURE.md) — 三層ニューロンモデル（実装済み）
- [DATA_COST_PROTOCOL.md](./DATA_COST_PROTOCOL.md) — DCP 設計（実装済み）
- [PERSONA_LOADING_SYSTEM.md](./PERSONA_LOADING_SYSTEM.md) — Experience Package（計画中）

---

## 1. 本来のマルチエージェント

現在「マルチエージェント」と呼ばれているものは同質の LLM 群が役割分担しているだけ。本来のマルチエージェントは異なるドメイン AI の協調。

```
現在:  LLM-A(コード) ←自然言語→ LLM-B(レビュー) ←自然言語→ LLM-C(テスト)
       → 同種の知能が役割を分けているだけ

本来:  自動運転AI ←?→ ロボティクスAI ←?→ 言語AI ←?→ 視覚AI
       → 異種の知能体系の協調。共通言語がない
```

同じ Claude Code を複数ウィンドウで開いて receptor の signal を共有しても、同じドメイン・同じ行動語彙だからノイズが増えるだけ。メッセージパッシングが有意味になるのは **異種ドメイン AI が協調している場面** に限られる。

---

## 2. Emotion Delta が Lingua Franca になる

異種ドメイン AI には共通言語がない。自動運転の制御コマンドとロボティクスのモーターコマンドは相互翻訳できない。しかし **frustration, seeking, confidence, fatigue, flow の 5 軸はドメイン非依存**。

```
自動運転AI:    "frustration +0.3" → 何かに行き詰まった
ロボティクスAI: 何に行き詰まったかは知らない。
                行き詰まっていることは理解できる。
                → 支援行動を取る判断材料になる
```

自然言語ではなく数値。Data Cost Protocol が理想とする native 通信の実現形。

---

## 3. Brain AI — 三層フラクタルアーキテクチャ

### 個体の内部構造がスケールする

receptor の三層ニューロンモデル（A/B/C）がマルチエージェントの外部構造にフラクタル的に再現される。

```
個体内部 (receptor)          マルチエージェント (Brain AI)
─────────────────────        ─────────────────────────────
A層 (Flow Gate)              Brain AI
  観測だけ。介入しない         純粋な観測。判断しない。
  flow 中は全介入を抑制        「全体がどういう状態か」だけを見る

B層 (Emotion Engine)         Dispatcher
  閾値で信号を振り分ける       可能性の配分。Brain の観測を受けて
  動的 baseline で適応         各子 AI に候補指示を割り振る
                               まだ実行されない — 準備状態

C層 (Meta Neuron)            Child AIs
  フィールドを発する           Brain が決定トリガ
  B の閾値を間接調整           → Dispatcher が実行デスパッチ
                               → 各子 AI の状態確定
```

### スケールする理由

- Brain AI は**観測だけ**に専念。最高性能モデルのコストを判断や実行に浪費しない
- Dispatcher は**ルーティングだけ**。ルールベースで十分。LLM すら不要かもしれない
- 子 AI は**自律的に動く**。確定した状態の中で独自に receptor を回す

Brain AI のコストは「観測サイクルの頻度 × 観測1回のコスト」だけ。子 AI が N 体に増えても Brain のコストは線形に増えない — Dispatcher が吸収する。

### Brain AI の視界

```
Brain AI の視界:

  receptor A (コーディング): exploring, seeking+0.35
  receptor B (設計 AI):      deep_work, confidence+0.20
  receptor C (テスト AI):    stuck, frustration+0.40  ← 介入判断
```

Brain AI は各ドメインの receptor から Live Experience Fragment を受け取り:

- **進捗監視** — 各 AI が何をしていて、どういう状態か
- **相関検出** — A の成果が C の行き詰まりを解決するか？B の設計変更が C の原因か？
- **介入判断** — いつ、どの AI に、何を渡すか
- **オーケストレーション** — ドメイン横断の意思決定

### Live Experience Fragment

receptor 発火時に送信するのは感情情報だけではない。Experience Package の部分情報 — 作業の進捗監視に必要なコンテキストを含む。

```
Live Experience Fragment (receptor → Brain AI):
  emotion:     [0.08, 0.35, 0.45, 0.12, 0.60]   // 5軸の現在値
  agentState:  "exploring"                         // 現在の行動状態
  hotPaths:    ["receptor/learn.ts", ...]          // 何を触っているか
  stateFlow:   "idle→exploring→deep_work"         // ここまでの軌跡
  recentArc:   [["A", ...], ["A", ...]]           // 直近の arc points
```

Experience Package の **ストリーミング版** — セッション終了を待たず、発火のたびに部分情報が流れる。Data Cost Protocol compact JSON でそのまま送信。

### 通信は登録メソッドの1つにすぎない

receptor の本質は変わらない — **発火 → 登録済みメソッド群を実行 → そのドメイン AI の作業を助ける**。Brain AI への通信は特別な通信層ではなく、method resolver + executor にそのまま載る汎用メソッドの1つ。

```
receptor-rules.json (コーディング AI):
  - path_suggest      → ファイル推薦（ドメイン固有）
  - future_probe      → 予測知識供給（ドメイン固有）
  - action_logger     → 行動記録（ドメイン固有）
  - signal_relay      → Brain AI に Live Fragment 送信（汎用通信）
```

`signal_relay` は `path_suggest` と同列。passive scorer がスコアリングし、閾値を超えたら発火し、executor が実行する。通信もまた「発火で駆動される機能」。

---

## 4. 量子ノード — DCP による多層履歴の重ね合わせ

### なぜ今これが成立するか — 三脚構造

量子ノードは以前にも構想された（「情報ノードを量子化したい」）が、何の情報を？誰が観測する？何が嬉しい？が不明で廃案になった。既存 DB で十分だったから。

今回、3つの要素が揃って初めて実装価値が生まれた:

1. **AI の履歴とは何か** → DCP compact array（構造化済み、共通座標系）
2. **誰が観測するか** → Brain AI（異種ドメインの統合観測者）
3. **何が嬉しいか** → 事前集約なしで複数ドメインの相関が浮かぶ

どれか1つでも欠けると成立しない:

```
DCP なし:       履歴が自然言語 → 重ねられない → 既存 DB + 全文検索で十分
Brain AI なし:  観測者がいない → 射影する主体がない → ただの多層ログ
子 AI なし:     重ねる対象がない → 単一履歴 → 普通の時系列 DB で十分
```

既存 DB と違う作法が必要な理由: AI の履歴は構造化された体験データであり、複数ドメインの同時刻の状態を共通座標系で比較する需要がある。

```
SQL:       テーブル結合で比較できるが、スキーマ固定。N ドメイン × M 時刻のクロス結合は爆発する
NoSQL:     柔軟だが、異なるドキュメント構造の時刻対応付けは自前実装
ベクトルDB: 近傍検索はできるが、「同一時刻の異なるレイヤーを並べる」操作がない
```

量子ノードが必要なのは「並べる」操作が主であり「検索する」操作ではないから。検索は Sphere/engram が担う。並べた後の射影は Brain AI が担う。量子ノードはその間の**構造**だけを担う — データの持ち方の定義。

### 古典的アプローチの問題

```
AI-A ログ → 集約 → 解析 → レポート
AI-B ログ → 集約 → 解析 → レポート
AI-C ログ → 集約 → 解析 → レポート
→ 3つのレポートを読み比べる。N × 解析コスト。重い。
```

### 量子ノード案

```
AI-A 履歴 (DCP compact) ──┐
AI-B 履歴 (DCP compact) ──┼→ シャローコピーで重ねる → 1つの量子ノード
AI-C 履歴 (DCP compact) ──┘
→ Brain AI がクエリ角度で射影 → 必要な解釈だけ浮かぶ
→ 解析コストはクエリ時のみ。事前集約不要。
```

DCP だからこそ成立する。スキーマが共通だから構造的に重ね合わせ可能:

```
同一時刻 t=1200 の3ドメインの状態:
  AI-A: ["A", 1200, 0.3,  "stuck",      0.42, ...]  ← コーディング
  AI-B: ["A", 1200, -0.1, "exploring",  0.28, ...]  ← 設計
  AI-C: ["A", 1200, 0.5,  "deep_work",  0.60, ...]  ← テスト
```

自然言語なら重ねられない — フォーマットがバラバラでノイズの山になる。positional array + 共通スキーマだから、同一座標系に並ぶ。

### 量子ノードの構造

```
quantum_node = {
  schema_table: { ... }           // 共有スキーマテーブル（実体は1つ）
  layers: [
    { source: "receptor-A", ref: → AI-A 履歴 },   // シャローコピー（参照のみ）
    { source: "receptor-B", ref: → AI-B 履歴 },
    { source: "receptor-C", ref: → AI-C 履歴 },
  ]
}
```

実体はコピーしない。スキーマテーブルと参照だけ持つ。Brain AI が処理した各レイヤーの解釈結果もスナップショットとして蓄積される。

### クエリによる射影

```
クエリ: 「テスト失敗の原因は？」

Brain AI が量子ノードを射影:
  → layer C (テスト): t=1200 で frustration spike、stuck 状態
  → layer A (コーディング): t=1180 で file_edit、receptor/learn.ts を変更
  → 相関発見: 「A が編集した 20ms 後に C が stuck になった」
  → layer B (設計): t=1200 は deep_work、confidence 高 → 設計側に問題なし

クエリ: 「設計の品質は？」

同じ量子ノードを別角度で射影:
  → layer B が主に浮かぶ
  → layer A, C は背景情報
```

同じデータ、同じノード。クエリの角度で見え方が変わる。これが Sphere ノードの「触る人間によって反応を変える」概念の、Brain AI レベルでの実現。

### DCP がなければ成立しない理由

```
自然言語履歴:  重ねると混沌。スキーマがない。時刻の対応付けが曖昧。
JSON 履歴:     重ねられるが重い。キーが毎行付くから N 倍のコスト。
DCP 履歴:      スキーマ共通、positional array、軽量。重ねてもコスト増は参照分のみ。
```

量子ノードは DCP の軽量性なしには実用的でない。

### 「量子」メタファーの射程

量子力学では観測が状態を確定させる（波動関数の収縮）。量子ノードでは「クエリ角度で見え方が変わる」が、全レイヤーのデータは常に確定している。変わるのは注意の配分であって状態ではない。これは multi-view indexing であって superposition ではない。

ただし、メタファーを本物に近づける方法がある:

```
Brain AI の指示（視点）によって
  → 登録 AI が自身の状態を確定させる
  → 作業モード、receptor チューニング、Persona レンズが変わる
  → 指示前: 複数のチューニング候補を持つ（重ね合わせ）
  → 指示後: 1つに確定する（収縮）
  → 異なる指示なら異なる確定状態になる（観測依存）
```

動的チューニングレイヤー = Persona の `applyLens()` を外部から注入する口。Brain AI がレンズを選んで渡す — 「観測による状態確定」が実装レベルで成り立つ。

### 投機的チューニング — 実用的な疑似量子

Brain AI の推論中（未決定）に、Dispatcher が決断候補の中間点で子 AI を稼働させておく:

```
Brain 推論中（未決定）:
  Dispatcher が決断候補を列挙
  → 候補 A: confidence 重視チューニング
  → 候補 B: exploration 重視チューニング
  → 候補 C: A と B の中間点チューニング

  子 AI は候補 C（中間点）で稼働しておく
  → Brain が A と決定 → C から A への差分だけ適用（小さい）
  → Brain が B と決定 → C から B への差分だけ適用（小さい）
```

CPU のブランチ予測と同じ — 判断が確定する前に「たぶんこのあたり」で走らせておく。確定後の切り替えコストを最小化する。receptor の fieldAdjustment は数値ベクトルだから中間点の計算は自明。ホットローディングのインフラも既にある。

### 誠実な自己認識: quantum-inspired

「量子ノード」と呼んでいるが、これは量子コンピューティングではない。やっていることは:

- 複数レイヤーへの参照を1オブジェクトに持つ（dict of refs）
- クエリ角度で射影する（multi-view indexing）
- Brain の指示で子 AI の状態を確定させる（遅延確定）
- 未決定中に中間点で稼働させる（投機的実行）

全て古典的な計算。量子力学から借りているのは語彙であり原理ではない。**quantum-inspired design pattern** — 重ね合わせ・射影・観測による収縮のメタファーが設計意図を伝える力を持つから採用している。

純粋な量子的データ構造やプログラミングは、量子コンピューティングの物理層が成熟するまで実現しない。概念として量子的な振る舞いをソフトウェアで模倣することはできるが、それは確率的プログラミングの延長であり、本質的には古典計算の範疇にある。

---

## 5. スキーマテーブル事前保持

Brain AI は複数ドメインの receptor から異なるスキーマのデータを同時に受信する。毎回 `"$S"` を parse するのではなく、起動時にスキーマテーブルを保持する:

```
Brain AI schema_table (メモリ常駐):
  "prior-arc":  ["type","t","valence","state","intensity","fru","seek","conf","fati","flow","link"]
  "live-frag":  ["emotion","state","hotPath","entropy","ts","projectId"]
  "control":    ["command","target"]

ストリーム受信:
  "$S" 行 → schema_table を更新（新スキーマ or バージョン変更時のみ）
  データ行 → 先頭要素で schema_id を引き、即 parse。コストほぼゼロ
  "$V" 行 → 検証プロセスに転送（メイン処理を止めない）
```

HTTP/2 の HPACK（ヘッダテーブル事前共有）と同じ作法。

---

## 6. メッセージングとデータプール

### 2層アーキテクチャ

DCP はデータのエンベロープに徹する。ルーティングと非同期はインフラ層に任せる。

```
高速層:  Queue（宛先明確、即時解決、使い捨て）
蓄積層:  Sphere/Engram（意味検索、代謝、長期参照）
```

DCP はどちらのペイロードにもなれる。載せるインフラが違うだけ。

### Sphere をメッセージプールにしない

Sphere はセマンティック近傍検索が必要な時に使う。宛先が明確で即時解決が必要なメッセージにベクトル検索も代謝も要らない。

高速メッセージングのインフラには Redis Streams や NATS のような軽量キューが適切。判断基準は「このデータに近傍検索の価値があるか」— あれば Sphere、なければ Queue。

### 蓄積パターン: バッファ → セントロイド → Sphere

個別メッセージは Queue で即時解決。Sphere に入るのは通信の痕跡:

```
高速層の N メッセージ
  → バッファ + フィルタリング
  → セントロイド化（期間内の要約ベクトル）
  → Sphere に「通信パターンノード」として投入
  → 「このエージェント群は最近こういう通信をしていた」
```

action_log が「個別ツール呼び出し」を記録し、Experience Package が「セッション全体の体験」を記録するのと同じ構造。

---

## 7. 統合 Receptor — 体験の相関検出

```
自動運転AI → receptor-a → SessionPoint stream ─┐
ロボティクスAI → receptor-b → SessionPoint stream ─┼→ 統合観測層
言語AI → receptor-c → SessionPoint stream ─┤
視覚AI → receptor-d → SessionPoint stream ─┘
                                                    │
                                              ┌─────┴─────┐
                                              │ 相関検出器  │
                                              └─────┬─────┘
                                                    │
                                          システム全体の Prior Block
```

pub/sub に似るが本質が違う。pub/sub はメッセージの配信。これは **体験の相関検出**。

| | pub/sub | 統合 receptor |
|---|---|---|
| 流れるもの | メッセージ（命令・データ） | SessionPoint（体験の点） |
| 目的 | 配信と処理 | 相関と文脈の発見 |
| 購読者が得るもの | 他者の出力 | 他者の体験構造 |
| 時間構造 | イベント単位 | 起伏線（delta 時系列） |

### 異種ドメイン間の共鳴検出

```
t=100: 自動運転AI — stuck (frustration +0.3)
t=102: 視覚AI — seeking 急騰 (+0.4)
t=105: 自動運転AI — exploring (frustration -0.2, confidence +0.15)

→ 相関: 自動運転の行き詰まりと視覚 AI の探索が連動
→ 知見: 視覚 AI の探索が自動運転の突破を支援した
→ メッセージログからは見えない。体験の時間構造を並べて初めて見える
```

### Prior Block の拡張

```
個体 Prior Block:  「前回の自分」を知っている → 個体の連続性
統合 Prior Block:  「前回のチーム」を知っている → システムの連続性
```

### ボトムアップ種族分類の拡張

```
個体レベル:    delta パターン → 個体の種族（探索型、集中型...）
システムレベル: ドメイン間相関パターン → チームの種族
               「視覚主導型チーム」「言語仲介型チーム」...
```

---

## 8. クロッキング問題

量子ノードの時刻対応付けは自明ではない。各エージェントの時間軸がずれる。

Brain AI の観測サイクルが全 Agent の同期点になる可能性:
- wall clock 方式: 全 Agent が物理時刻で同期
- フィールド時間: Brain AI の観測間隔がクロック（累積作業時間ベース）
- Brain AI サンプリング: 観測が同期点を作る — 時刻対応付けは「Brain AI のサンプリング頻度」に帰着

協調型 AI の課題として残る。

---

## 9. Receptor アダプタ層

### AI Runtime 行動ログ標準の不在

MCP は tool 接続、A2A は agent 間通信を標準化した。しかし **agent の内部行動ログの標準** は誰も定義していない。

```
MCP:  tool 呼び出しの標準 → 存在する
A2A:  agent 間通信の標準 → 存在する
???:  agent 内部行動ログの標準 → 存在しない
```

### アダプタ層を薄いシムとして割り切る

```
アダプタ層:   汚い。ドメイン固有。デベロッパー依存。壊れやすい。
              → しかし薄い。書き捨てられる。
receptor core: 純粋。ドメイン非依存。数理的。不変。
              → 蓄積、delta、SessionPoint、Prior Block
```

標準がないことを弱みではなく **多様性の源泉** と割り切る。

### ドメイン別アダプタ

```
Claude Code:     PostToolUse hook → emotion-profile.json → receptor core
Copilot:         VSCode Extension API (accept/reject) → copilot-profile.json → receptor core
自動運転:        action log adapter → driving-profile.json → receptor core
ロボティクス:    motor log adapter → robotics-profile.json → receptor core
マルチモーダル:  modality adapter → modal-profile.json → receptor core
```

receptor core への入力は最小構造: `{ action, result, timestamp }` 程度。各アダプタはその形に変換するだけ。

### 非 LLM ドメイン: 時間ウィンドウ積分

LLM は tool call という明確な離散イベントがある。他ジャンルの AI は連続的な行動ループで動いており、「1イベント」の境界が自明でない。

```
パターン A: イベント離散化（LLM 向き）
  1 tool call = 1 NormalizedEvent

パターン B: 時間ウィンドウ積分（非 LLM 向き）
  連続行動の t ms ウィンドウを切る
  → ウィンドウ内の信号分布を集計
  → セマンティックラベルを付与
  → 1 NormalizedEvent として emit
```

時間ウィンドウ積分は「非 LLM 向けの将来機能」ではない。LLM receptor のコアに既に複数箇所で採用されている設計パターン（Commander, AmbientEstimator, SessionPoint freq, Future Probe, Heatmap decay, Persona finalize）。非 LLM 展開はウィンドウ幅とラベル体系の差し替えであり、新しいアーキテクチャではない。

### Experience Package のポータビリティ

```
Prior Block:  体験データ。consumer の目的関数に対して中立。どの AI でも自然に読める
Persona:      身体性データ。receptor + emotion-profile に密結合。同一アーキテクチャでないと適用できない
```

**Prior Block は portable、Persona は non-portable** — これが本質。異種 AI は Prior Block だけ取得し、自分の receptor で再解釈する。

---

## 10. Brain AI の通信経路設計

### 2系統の下位経路

Brain AI の直下に2つの系統が存在する:

```
Brain AI
  ├── Receptor 経路（観測・フィールド・レンズ）
  │     感情データの受信、場の調整、レンズ注入
  │     → 推論コスト低。数値処理中心。常時稼働
  │
  └── Method 経路（実務指示・タスク割当）
        具体的な作業指示、成果物の受け渡し
        → 推論コスト高。判断が必要。イベント駆動
```

### 上り経路（子 AI → Brain AI）

```
signal_relay:   receptor 発火連動。DCP compact で Live Fragment を送信
                → Receptor 経路に入る。Brain の観測入力
task_report:    作業完了報告。成果物への参照を含む
                → Method 経路に入る。次のタスク割当の判断材料
escalation:     自力解決不能。Brain に判断を要求
                → 両経路に入る。感情状態（stuck）+ 具体的な問題内容
```

### 下り経路（Brain AI → 子 AI）

```
field_adjust:    ambient baseline をシフト。全子 AI に効く。最軽量
                 → 個体の Meta neuron C がフィールドを発するのと同じ
lens_inject:     特定の子 AI にレンズを差し替え。applyLens() 経由
                 → 状況変化時。翻訳レイヤがレンズ候補からホットローディング
task_assign:     具体的な作業指示。対象の子 AI を指名
                 → Brain の推論が必要。最もコストが高い
resource_share:  他の子 AI の成果物を渡す。Brain が仲介
                 → A の成果を C に渡して行き詰まりを解消する等
```

### 緊急度によるコスト階層

```
日常:      field_adjust（場の維持）        → コスト最小。推論不要
状況変化:  lens_inject（レンズ差し替え）   → 中コスト。レンズ選択の判断
タスク完了: task_assign + resource_share    → 中〜高コスト。次の判断
緊急:      escalation → 直接介入            → 最大コスト。Brain が推論
```

### 翻訳レイヤの役割拡大

翻訳レイヤは入力翻訳（子 AI の独自スキーマ → Brain の統一スキーマ）だけでなく、出力側も担う:

```
入力側:  子 AI の DCP → スキーマ変換 → Brain の統一スキーマ
出力側:  Brain の観測結果 → レンズ候補プールから選択 → ホットローディング
キャッシュ: 過去のレンズ適用結果を保持 → 類似状況で再利用
```

Dispatcher（セクション3の B層対応）とほぼ同一の機能。フラクタル構造が通信設計にまで及ぶ。

### 未解決: 経路の統合 or 分離

Receptor 経路と Method 経路を物理的に分離するか、単一チャネルでメッセージタイプで分岐するか。これは実装時の判断。概念的には分離が明確だが、実装コストとの兼ね合い。

---

## 11. 設計の優先順位

```
今やること:        receptor core の堅牢化
待つこと:          アダプタの標準化（業界が動くまで）
必要な時にやること: 個別アダプタの実装（薄いシム）
```

同じパターンがスケールで繰り返される時、それは偶然ではなく構造的に正しい。個体の三層構造がマルチエージェントの三層構造にフラクタル的に再現される — これが設計の正しさの証拠。

---

## 12. Graph Engineering 潮流に対する位置づけ

> 2026-08-03 外部サーベイ読解メモ。出典: *Graph Engineering — Anthropic / Karpathy Loop*（Karpathy の autoresearch → AgentHub と Anthropic の Building Effective Agents → Dynamic Workflows → KG Cookbook を1本に繋いだ独立系統合ノート。公式文書ではない）
>
> 2026-08-04 一次資料照合により出自を追記（§12.0）。同日、別系統の一次資料（Stanford / MSR / Anthropic 本体）を追記（§12.2）。

### 12.0 用語の出自 — 「Anthropic の graph engineering 論文」は存在しない

一次資料を当たった結果:

- **"graph engineering" は Anthropic 発の用語ではない。** 起点は Peter Steinberger の 2026-07-18 の投稿。Anthropic はこの名称の分野も製品も発表していない（Turingpost 検証記事が明言）。Anthropic 自身の路線は coded orchestration（Claude が JS を書いて subagent を調整する）で別方向。
- **「Anthropic のシニアエンジニアが PDF を投下した」は伝言ゲーム。** 引用ごとにページ数（12 / 15）、タイトル（"Graph Engineering" / "Graph Engineering and Agent Memory"）、段階数（5段 Extract→Resolve→Assemble→Query→Repeat / 4段 Extract→Store→Retrieve→Evolve）が食い違う。同一文書なら一致するはずのものが一致しない。
- **実在する一次資料は Claude Cookbook の *Knowledge graph construction with Claude* のみ。** 内容は文書→グラフの4段パイプライン（Extract=Haiku / Resolve=Sonnet / Assemble=NetworkX MultiDiGraph / Query=部分グラフ直列化）に限定され、5プレーン分離もスウォームも登場しない。
- バイラル版が「業界が graph に収束している」根拠として束ねた三社は誤り。GraphRAG は RAG の一種であって代替ではなく、DSPy は LM プログラムの最適化であってナレッジグラフではない。よく引かれる「精度18%向上・コスト85%削減」も産業図面の狭い研究1本が出典。

**結論として、以下で「外部文書」と呼ぶものは二次創作の統合ノートであり、上流にこれ以上の「本家」は無い。** ただし §12 の技術的論点（永続前提・誤マージ・発火の欠落）は一次資料でも同様に成立する ―― 下記 §12.1 参照。

### 外部が収束しつつある形

到達目標が一文で定義されている ―― **「重要な出力はすべて、目的・計画・成果物・出典・グラフ経路・評価者の判断・有界な実行記録に遡れること」**。中核主張は「ボトルネックは次のモデル呼び出しではなく、記憶と評価をどこに置くかである」。

提示される参照アーキテクチャは5プレーン分離（control / execution / artifact / **graph** / evaluation）。engram はこのうち graph plane に相当する。

### 採用する知見

| 知見 | engram での意味 |
|---|---|
| commit DAG と knowledge graph を collapse するな | 「何が変わったか」= git、「何が事実か」= engram。現在の分担がそのまま正解 |
| グラフを新しい context dump にするな（1〜2ホップ、トークン予算内でシリアライズ） | mycelium の選別と同じ問題意識 |
| 圧縮率の高さは善ではない。**誤マージは全 traversal を汚染する** | dedup 閾値 0.92 に直撃。Phase 3 キャッシュ push の「未解決の観察事項」と同一の危険 |
| エージェントがいるという理由でグラフを入れるな | 適用範囲の自制 |

### 12.1 一次資料（Cookbook）照合で分かったこと

統合ノートではなく Cookbook 本体を確認した結果、engram に効く事実が3点。

**1. 忘却の欠落は二次創作の抜けではなく、上流にも無い。** Cookbook には剪定・減衰・グラフサイズ上限・矛盾する事実の解決が**一切ない**。永続前提は統合ノート著者の脚色ではなく、一次資料そのものの性質。§12 の代謝に関する主張はここで補強される。

**2. ⚠️ engram の dedup は2段設計の安い方だけを動かしている。** Cookbook の entity resolution は **blocking（同姓・トークン重複・埋め込み類似度などの安価な信号で候補を50〜100件に絞る）→ モデルによる裁定** の2段構成。engram は類似度 0.92 で切って**そのままマージする** ―― 絞り込み用の信号を最終判断に使っている。裁定段が無いので**誤マージは原理的に検出されない**。Phase 3 キャッシュ push の「未解決の観察事項」はこの構造から出ている。

なお誤マージ自体は Cookbook も未解決と認めている ―― 「"Gemini 12" が説明文の重複で "Project Gemini" に畳み込まれうる。目視確認する価値がある」。認めた上で機構的な手当ては無い。上流でも解けていない。

**3. 🔍 サイレント消失 ―― 持ち帰る価値のある失敗形。** Cookbook の注意書き:

> どのクラスタにも入らなかった生の名前は `alias_to_canonical` にエントリが無いため、**グラフから静かに消える**。本番の resolver は未マッチ名を単一要素クラスタにフォールバックさせ、何も失わないようにすべき。

**同一性解決が「マージ先が見つからない」を「捨てる」に落とす**という形。cairn の検知機構の議論と同じ層 ―― **判定不能を負の判定に潰すな**。receptor の `extractExitCode` で interrupted を失敗に潰していたのと構造が同じ。engram 側で ingest の dedup 判定が失敗したとき何が起きるかは未確認（要調査）。

**4. 四不変条件は Cookbook に無い。** 下記の四不変条件は統合ノート著者の創作であり、Anthropic の一次資料には存在しない。したがって「不採用」は Anthropic の推奨に反する判断ではなく、二次創作の要求水準を採らないという話。

### 採用しない ―― engram の思想的相違

外部文書（統合ノート著者）は「グラフ書き込みの四不変条件」を要求する:

1. すべての claim は出典を持つか inference と明記される
2. すべての artifact は生成 run とバージョンを持つ
3. すべての evaluation は rubric を識別する
4. superseded なオブジェクトも参照可能であり続ける

**engram はこれを採らない。知識は軽量であってよい。**

全追跡可能性は目的ではない。四不変条件が要求する provenance の重量（run_id、version、rubric、supersedes チェーン）は、監査可能性と引き換えにノード1件あたりのコストを跳ね上げる。engram の設計目標は監査ではなく **想起** であり、想起のコストは軽さに比例する。

さらに、外部文書は**忘却をほぼ論じていない**（無限成長への言及は §IX.C の半文のみ）。永続を前提に provenance を積み上げるグラフは、品質と無関係に検索精度が沈む。engram は逆に、pull されない知識は負の重みへ減衰し TTL で死ぬ ―― **永続性ではなく新陳代謝の側を先に作った**。四不変条件は「消えないグラフ」の前提の上でのみ整合する要求であり、代謝するグラフには移植できない。

### 外部文書に存在しない engram 固有の賭け

- **代謝**: 重み経済（weight ≥ 2 かつ hitCount ≥ 3 で昇格、届かなければ TTL 消滅）。外部の評価指標層に「保存したノードが再想起されたか」を測る軸が無い。
- **発火**: 外部はすべて orchestrator-pull 前提で、エージェントが *いつ* 引くかを一度も論じていない。receptor（検知して受容体側から引く）は対応概念が存在しない領域。誰も引かないグラフは内容の質と無関係に死んでいる。

### 整備してよい範囲

軽量性を壊さずに触れるのは以下:

- `engram_flag` 時のコメント（なぜ古いのかの一行）
- 上書きの作法（既存ノードを更新するのか、新規で立てて古い方を flag するのかの判断基準）

これらは形式的な supersedes エッジではなく、**運用規約**として整備する。

観察: 優秀なエージェントほど、明示的な仕組みが無くても矛盾に気づいて修正提案をしてくる。上書き整合性の相当部分がエージェント側の配慮で吸収されている ―― 形式的な不変条件を機構として持つ必要性を、この事実が実際に下げている。仕組みで縛る前に、この非対称性がどこまで効くかを観察する。

### 12.2 別系統の一次資料 ―― Stanford / MSR / Anthropic 本体

§12.0 の統合ノートとは無関係に、実在する一次資料の束を確認した。

| 資料 | 実体 |
|---|---|
| *Agent Memory: Characterization and System Implications of Stateful Long-Horizon Workloads* | arXiv **2606.06448**（2026-06-04）。エージェントメモリの系統的なシステム計測としては初 |
| *PlugMem: A Task-Agnostic Plugin Memory Module for LLM Agents* | arXiv **2603.03296**（2026-02-06）。UIUC 主導 + MSR 共著（Galley / C. Wang / J. Gao） |
| *Built-in memory for Claude Managed Agents* | claude.com 公式ブログ（2026-04-23）。**Anthropic 一次資料** |

⚠️ **ただし "Memento" は名前衝突しており、二次資料は混ぜている。** MSR の Memento（arXiv 2604.09852, *Teaching LLMs to Manage Their Own Context*）は**エージェントメモリの論文ではない** ―― 単一生成パス内で思考ブロックを要約に潰し KV キャッシュを物理的に flush する、vLLM 層のサービング最適化。B200 / 4,290 tok/s の数字はここから出ている。エージェントメモリの Memento は別論文（arXiv 2508.16153, Zhou et al., 2025-08、M-MDP + case bank）。二次資料が「Stanford と Memento のハードウェア設定」として H100 と B200 を並べているのは、**問題設定の違う論文からハードウェアの枠組みを借りている**。§12.0 と同じ癖 ―― 名前が一致するものを寄せ集めて1本の物語にする。今回は個々の出典が本物な分、混線に気づきにくい。

なお 2606.06448 は arXiv ページに所属記載が無い。著者に Tambe / Weissman（Stanford EE）、Verhelst / Geens（KU Leuven）がおり、Stanford 主導の複数機関と理解している。

#### 1. 支配的なコストは書き込み側 ―― engram の設計を実測が支持している

> 支配的なコストはクエリ時のサービングではなく **construction（書き込み）**。

- LLM 仲介系では、**構築だけのエネルギーが 300 クエリ分のクエリ時エネルギー合計を超える**
- end-to-end エネルギーが系統間で **26.7 倍**、正解1件あたりエネルギーで **47 倍**の幅
- セッションあたり構築時間が **5 桁**の幅（BM25 の 10⁻³ 秒 〜 Mem0/MIRIX の 10 秒超）
- 計測環境は H100 80GB HBM3 ×1 + Xeon 8480C ×6（SLURM ジョブ隔離）

**engram の書き込みパスは embedding 1 回**。この軸の最安端にいる。LLM 抽出を一度も入れなかったことが、計測されると最大の勝ち要素として出てくる。逆に §12.1 の Cookbook 型（Haiku で抽出 → Sonnet で裁定）は 5 桁のうち上端に張り付く ―― **dedup に裁定段を足すという §12.1-2 の改善案には、ここで測られたコストが乗る**。安易に足す判断はできない。

分類の4軸と engram の位置:

| 軸 | engram |
|---|---|
| Construction | embedding のみ、LLM 抽出なし ―― 最安端 |
| Storage | vector 単一（KG / hybrid を取らない） |
| Retrieval | top-k + relevance floor 0.2 |
| Mutability | append-only / consolidating / **mutating** のうち mutating + TTL |

⚠️ **Mutability 軸に「消える」が無い。** 3値はいずれも更新の話であって削除の話ではない。engram の digestor（TTL による自然消滅）はこの分類に入る箱が無い ―― 「削除ロジックは必須」という主張は、初のシステム計測論文の枠組みからも**まだ外れている**。

10 の推奨のうち3件が現在の実装に直撃する:

- **#3「construction はバックグラウンドスループットワークロードとして扱え」** → digestor
- **#4「構築パイプラインは重複入力での再利用を活用せよ」** → Phase 3 の mycelium キャッシュ（`pointCount` 一致で実行スキップ）そのもの
- **#9「長寿命エージェントのメモリ選定は baseline footprint と成長勾配の両方を評価せよ」** → 代謝

#### 2. PlugMem ―― エッジを持つ側の最新形

「knowledge-centric memory graph」で propositional（〜である）と prescriptive（〜せよ）を明示的に表現する。GraphRAG との差分を「アクセス単位をエンティティやテキストチャンクではなく**知識**にした」と主張。engram の三点（エッジを持つな / 点を繋ぐのはエージェント / 削除必須）と真逆の立場。

🔍 ただし**勝敗の指標が持ち帰る価値のあるもの**: information density ―― 消費したコンテキストあたりの効用。engram の weight / hitCount は「役に立ったか」を測っているが、**コンテキスト消費側を測っていない**。同じトークン予算での比較ができない。未着手として記録する。

#### 3. Anthropic 本体の答えは「ファイルシステム」だった

Managed Agents の built-in memory は **vector でも graph でもなくファイルシステム**にマウントされる。理由は「Claude が bash とコード実行という既に得意なものをそのまま使えるから」。

そして **忘却・剪定・期限の記述が一切無い。** 代わりにあるのは audit log、バージョン rollback、redact、scoped permission ―― **永続と追跡可能性の側**。

これで3例目になる:

1. Cookbook の KG 構築 ―― 剪定・減衰・上限なし（§12.1-1）
2. 統合ノートの四不変条件 ―― superseded も参照可能であり続ける（§12 採用しない）
3. Managed Agents memory ―― 忘却なし、rollback あり

**上流は一貫して代謝を作っていない。** 消さずに全部残して監査で辻褄を合わせる方向に賭けている。これは顧客の違いだと考える ―― 監査対象の企業エージェントは消してはいけない、個人の開発補助は溜まると死ぬ。engram が後者に特化しているのは正しいが、**四不変条件の方向性自体は本家の製品に実際に出ている**（§12.1-4 の「二次創作だから不採用は軽い判断」は、この分だけ割り引く必要がある）。

#### 4. 🔍 ギャップの正体 ―― インデックスがクエリと同じ空間にあるか

「外部ストレージ自体がエージェントメモリである」は正しいが、厳密には**「外部ストレージ + それを自力で辿れるモデル」**。Anthropic は第二項を自社で用意できるからあの簡潔さで済んでいる。ブログの "latest Claude models are enhanced at using file system-based memory" は、**ファイルシステムの使い方をモデルの重みに焼き込んだ**と言っている。

- ファイルシステムのインデックスは**パス階層** ―― 人間が設計した名前空間。完全アドレッシング（path → bytes）と逐次走査のみ
- ベクタストアのインデックスは**埋め込み** ―― モデルが考えているのと同じ空間。近似アドレッシング（意図 → 関連）

エージェントメモリが要求するのは後者。Anthropic の答えが成立するのは Claude が自分で妥当な名前空間を設計して辿れるから ―― **モデルがインデックスを供給している**。ストレージ側が AI 最適化されていない分を、読み出し時にモデル能力で埋めている。

したがって**コストは消えていない、書き込みから読み出しに移動している**。§12.2-1 の枠組みで言えば construction ≒ 0 だが retrieval が「エージェントのターン数」になる。engram の recall は embedding 1 回 + ベクタ検索 1 回で、答えがツール結果として返る。

さらに ―― ファイルシステムは「見に行こうと決める」ことを要求する。これは**召喚**（cairn の語彙）。Anthropic は訓練で埋められるから召喚でよい。engram は埋められないので、SessionStart フックと pull への相乗りで**経路指定**にしている。

#### 5. ⚠️ 機構の必要量はモデル能力の関数である ―― 2層目の観測

§12「整備してよい範囲」で、上書き整合性の相当部分がエージェント側の配慮で吸収されている、と書いた。同型の現象がストレージ層でもう一度出た（§12.2-4）。2 回目なので偶然ではなく法則の側として扱う。

**実務的な帰結: engram の機構は、使われうる最良のモデルではなく最悪のモデルに合わせて設計されるべき。** Anthropic は最良を仮定できる立場にあるが engram は違う。「優秀なエージェントならやってくれる」を設計の前提に置けない。

#### 6. ⚠️ 正直な負け ―― ファイルシステムは engram の盲点をネイティブに解く

engram の唯一の構造的盲点 ―― **埋め込みは方向と否定を表現できない**ので、既存ノードを訂正するノードはその最近傍になり、訂正が重複と区別できず dedup（0.92）に飲まれうる（§12.1-2 と同根） ―― は、ファイルシステムでは問題ですらない。訂正は `edit file` であり曖昧さがない。しかも履歴が残り rollback できる。

**Anthropic の設計は、engram が構造的に苦手な一点をネイティブに解いている。** engram は flag + 上書き作法という運用規約で埋めるしかない。ここは負けとして明記しておく。

#### 7. 代謝 ―― 動機と帰結を分ける

**動機は思想由来。** メモリとはそういうものだ、という見方から来ている。ここは「こちらが正しい」と主張しない。

**帰結は測れる。** 推奨 #9 の「成長勾配」がその軸になる。ファイルシステムの勾配は正で上限がなく、その対処は「エージェントが自分で整理する」（またモデル能力）と企業による redact（手動）。engram の勾配は**誰も何もしなくても負になりうる**。これは思想の差ではなく構造の差であり、この一点だけは主張してよい。

### 12.3 Dreaming の登場 ―― 「代謝の有無」は差別化でなくなった

> 2026-08-04 追記。一次資料: Code with Claude（2026-05-06）で発表された Claude Dreaming（Managed Agents 向け research preview）。アイドル時間にモデル推論で過去セッションを見直し、stale なメモの剪定・重複のマージ・矛盾の解決を行う、スケジュールされた memory consolidation。

#### §12.2-3 の訂正

「上流は一貫して代謝を作っていない」は、4/23 のブログ時点の記述としては正しかったが、**5/6 の Dreaming 発表で部分的に反証された**。上流も代謝を作り始めている。「忘却なし」3例の並びは「忘却なし → 忘却を後付けし始めた」に修正する。

ただし差は消えたのではなく、**在り処が明確になった**。両者とも「眠り」を持つ今、違いは基質:

| | Dreaming | digestor |
|---|---|---|
| 剪定・統合の主体 | **LLM 推論**（アイドル時、数分〜数十分/run） | **算術**（減衰式・TTL・昇格閾値、バッチ tick） |
| 矛盾の解決 | できる（モデルが読んで判断） | できない（埋め込みは否定を表現できない） |
| コスト | §12.2-1 の construction コストそのもの。アイドル時間に移しただけで消えていない | ほぼゼロ |
| 裁定の根拠 | モデルの判断 | 使用実績（recall されたか） |

**Dreaming の登場で「代謝があること」はもう差別化ではない。** 差別化は基質（算術 vs 推論）とコスト、そして読み出し側（§12.3-3）に移る。

#### 1. dedup 裁定問題は三つ巴になった

| 立場 | 裁定 | コスト |
|---|---|---|
| Cookbook | inline LLM 裁定（blocking → モデル） | 構築時、最大 |
| Anthropic Dreaming | **idle-time LLM 裁定** | 同コストをアイドル時間へ移動 |
| engram | **裁定しない** ―― 閾値を上げて両方生かし、recall が決める | ゼロ |

engram の路線の実測根拠（2026-08-04、dedup-log 導入時）: ja の否定文は既存 summary と 0.9221 でマージされ（穴）、英語の否定文は 0.7958 で残り、**英語の語順違い同義文すら 0.92 未満**で別ノードになる。english-only 環境の 0.92 は「ほぼ同文」しか吸収していない ―― 閾値を上げれば境界例は「黙って上書き」から「両方残して競争」に移り、**使用が裁定する**。dedup-log の分布蓄積によりこの賭けは反証可能になった。

正直な留保: 想起裁定が測るのは「どちらが正しいか」ではなく「**どちらが役に立つか**」。誤った知識が便利なことはある。Dreaming の LLM 裁定はここで勝つ。engram は english-only + flag 運用 + superseded marker で縁取るが、消してはいない。

#### 2. 実装精度の自己評価 ―― 負の信号を捨てる癖

engram の思想はラチェット（使用が裁定者）だが、**ラチェットは保持する信号の質でしか動かない**。実装を精査した結果、同型の欠陥が6件:

1. receptor が `interrupted` を exit 130 に潰していた
2. session-recall hook の unreachable 分岐が degraded 分岐より無口
3. `engram_pull` 結果ゼロ分岐が hotmemo を出していなかった
4. recall の足切り落ちスコアを捨てていた（→ recall-log で観測化）
5. dedup の判定スコアを捨てていた（→ dedup-log で観測化）
6. digestor の死亡通知が console.log のみで未集計（→ digest-log で観測化）

**「失敗・否定・判定不能の経路は、成功経路より出力が弱い」という一貫した癖。** 裁定者に証拠を渡さないラチェットを作っていた ―― 思想は正しかったが、実装は思想の前提を裏切っていた、が正確な採点。観測の三点セット（recall-log = 検索 / dedup-log = 誕生 / digest-log = 死・昇格・降格）でライフサイクル全遷移が可視化され、盲目の数値（昇格閾値 weight≥2/hits≥3、TTL 6h、fixed 半減期 60日、bump 0.35、dedup 0.92、weak 0.5）を実測で置き換える土台ができた。

#### 3. 読み出し側は依然として空白地帯

Dreaming は**書き込み側**（consolidation）であり、digestor と同じ層にいる。Stanford の10推奨も PlugMem も Dreaming も、**「エージェントはいつ引くべきか」を論じていない**。読み出し側の発火は業界のどこもカバーしていない ―― receptor の対応概念は依然として存在しない（§12「外部文書に存在しない engram 固有の賭け」の発火の項は Dreaming 後も有効）。

Anthropic の解は予測できる: filesystem memory と同じく、pull すべき場面で pull する習慣を**モデルに焼き込む**。「機構の必要量はモデル能力の関数」（§12.2-5）の3例目。焼き込める者に機構は要らず、焼き込めない engram は外在化された発火機構を作る ―― **最悪のモデルに合わせて設計する**という指針は receptor にこそ当てはまる。

観測の階層で言えば、recall-log が見るのは「引いたが弱かった」。receptor が本当に測りたいのは「**引くべきだったのに引かなかった**」―― 発火しなかった発火。これは誰も測れておらず、engram もまだ測れていない。次の観測フロンティア。

---

*言語を appreciate し過ぎている。しかし一応人間なので、橋は残しておく。*
