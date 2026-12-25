# receptor — 地図

receptor は MCP サーバーの中で動く、エージェントの行動の観測器。Claude Code の hook からツール呼び出しとターンの境目を受け取り、感情の軸に積み上げ、閾値を超えたら発火して、hotmemo やログに提案を出す。動作原理は `docs/RECEPTOR_ARCHITECTURE.md`（`docs/` は gitignore 対象で、新しい文書はローカルにだけある。この文書は以前から git に入っている）。

ファイルは役割ごとのディレクトリに分けてある（roadmap の C9）。下の分類の見出しの括弧の中がディレクトリ。`index.ts`・`scope.ts`・`types.ts`・`data-dir.ts`・`watch-resume.ts` だけが `receptor/` の直下にある。テストは対象のファイルと同じディレクトリに置く。

## 流れ

```
hook (engram-receptor-hook.sh / engram-turn-hook.sh)
  → http.ts ─ hook-payload.ts → normalizer.ts      観測の入口
  → index.ts  ingestEvent()                         状態と中継
      → commander.ts / heatmap.ts                   A: 何をしているか
      → emotion.ts ← ambient.ts ← meta.ts           B: 感情 / C: メタ
      → FireSignal[] → passive.ts                   発火と出力
          → registry.ts → executor → output-router.ts → hotmemo / log / engram
      → action-logger.ts / future-probe.ts          記録と探索
      → session-point.ts / persona-snapshot.ts      セッションをまたぐ体験
```

## ファイル

### 状態と中継（直下）
| ファイル | 役割 |
|---|---|
| `index.ts` | 入口。watch の状態と優先プロジェクトを持ち、イベントをそのプロジェクトのスコープへ渡して各層へ中継する。提示（hotmemo・notify）と体験の層（session point・persona・adoption・labels・pre-neuron）は優先スコープからだけ入れる。外から使う API のほとんどはここから出る（1191 行） |
| `scope.ts` | プロジェクトごとのスコープ（C2）。heatmap・commander・ambient・meta・accumulator・hold・passive の不応期・normalizer と action-logger の直前状態を 1 つずつ持つ。`ScopeTable` が作成・30 分の無通信での破棄・上限 8 の LRU を受け持ち、優先スコープは捨てない |
| `types.ts` | receptor の共有型。engram 本体（`../types.ts`）はここを import しない |
| `data-dir.ts` | 実行時の出力先 `receptor-output/` を決める唯一の場所。`ENGRAM_DATA_DIR` で上書きできる |
| `watch-resume.ts` | 明示の `engram_watch start` のオプション（learn・persona・priorBlock）と、明示に選んだ優先プロジェクトを `watch-options.json` に残す。主インスタンスの起動時と引き継ぎ時の既定の start（`index.ts` の `startDefaultWatch`）が読んで戻す。明示の stop では消さない（C33）。優先プロジェクトが最後に動いた時刻も残し、30 分動いていなければ次の指示のプロジェクトへ移す判定（`index.ts` の `followPrompt`、C40）に使う |

### 観測の入口（`ingest/`）
| ファイル | 役割 |
|---|---|
| `http.ts` | localhost の HTTP 受け口（`/receptor`・`/turn`・`/debug`）。`/turn` は、優先プロジェクトの指示が来たときに保留中の Prior Block を応答で返す（C37）。ポートを取れた主インスタンスだけが portfile を書き、消えたら書き直す。従インスタンスはポートが空くまで確保を試し続け、主が終了したら引き継ぐ |
| `hook-payload.ts` | hook の stdin JSON を `RawHookEvent` にする。エンジンを起こさずにテストできるよう `http.ts` から分けてある |
| `project-tally.ts` | 届いたイベントを、hook の `cwd` から決めたプロジェクトごとに数える（C1）。`engram_watch status` に出すだけで、感情・発火・記録には使わない |
| `normalizer.ts` | ツール名を、フレームワークに依らない `NormalizedEvent` に写す。他のモジュールは生のツール名を見ない |
| `intent.ts` | 利用者の発話から指示の語（stop・continue など）を規則で拾う。埋め込みは使わない |
| `intent-lexicon.json` | `intent.ts` の語彙。英語の正規の語と、他の言語の訳 |

### 感情と判定（`sense/`。A: 流れ / B: 感情 / C: メタ）
| ファイル | 役割 |
|---|---|
| `commander.ts` | A。時間窓の中のツール呼び出しを数え、パターン（探索・実装・試行錯誤など）に分ける |
| `heatmap.ts` | A。ファイルへのアクセスを木で持ち、葉ごとに 6 軸の指標を持つ。古さの判定（pre-neuron）の材料 |
| `shadow-index-config.ts` | `heatmap.ts` と pre-neuron の古さの判定の調整値 |
| `emotion.ts` | B。イベントごとの小さな衝撃を感情の軸に積み、時間で減衰させる。閾値を超えたら `FireSignal` を出す |
| `ambient.ts` | 軸ごとの基準線を EMA で追い、実効の閾値を動かす |
| `meta.ts` | C。B の発火の履歴を FIFO で見てエージェントの状態を決め、`ambient.ts` に補正を返す。自分では発火しない |
| `profile.ts` | `emotion-profile.json` を読む。数値の調整値の唯一の出どころ |
| `emotion-profile.json` | 感情の軸・減衰・閾値などの調整値 |
| `delta.ts` | 感度の補正。開発者が作る calibrated と、この環境で学ぶ learned の 2 つを足す |
| `receptor-calibrated.json` | calibrated の補正値。`calibrate.ts` が書き、コミットする |
| `learn.ts` | 発火の頻度から learned の補正を学ぶ（LLM を使わない）。`engram_watch start` の `learn: true` で有効 |

### 発火と出力（`dispatch/`）
| ファイル | 役割 |
|---|---|
| `passive.ts` | `FireSignal[]` を受け、`receptor-rules.json` の method を採点し、method の `mode`（`auto` は自動実行・`notify` は提案として溜める・`background`）で振り分ける |
| `receptor-rules.json` | method の定義（どの信号で、何を、どこへ出すか） |
| `registry.ts` | ツール名 → executor の表と、method の実行 |
| `service-loader.ts` | `executor-services.json` を読んで外部の executor を登録する。同じツールが実行中なら次の実行を飛ばす（`runExclusive`）。heatmap の上位パスから `query` を作って引数に足す（`buildCallArgs`） |
| `executor-services.json` | 外部 MCP サーバーの executor の定義。いまは登録なし（mycelium は C19 で外した） |
| `mcp-executor.ts` | 外部 MCP サーバーを子プロセスで起動し、接続を使い回してツールを呼ぶ |
| `output-router.ts` | executor の結果を、宣言された出力先（hotmemo・engram・log など）へ送る |
| `subsystem-fifo.ts` | executor の結果を 1 行ずつ溜めるリングバッファ。hotmemo には未表示の分だけ出す |

### 記録と探索（`record/`）
| ファイル | 役割 |
|---|---|
| `action-logger.ts` | 状態の遷移などの要点を、意味のラベルとして埋め込み、Qdrant の `action_log` に書く |
| `future-probe.ts` | 知識を先に出す。直近 10 分の失敗があれば `failure-recall.ts` で引いた知識を先頭に、続けて最近の `action_log` の重心の近くの engram の知識と、Facade が設定されていればリモートを出す。同じノードは watch の 1 回の start から stop までに 1 回だけ。`action_log` は結果に出さない（C29） |
| `failure-recall.ts` | ツールの失敗（エラー本文と失敗したコマンド）から、同じ問題についての engram の知識を 0 件か 1 件選ぶ。珍しい識別子の一致で候補を絞り、embedding の近さで並べる。`git-commit` のノードと `action_log` は返さない（C28）。エラー本文はスコープのメモリ（`scope.lastFailure`）にだけ持ち、記録・Sphere・Facade には出さない。並べるために、ローカルの gateway の `/embed` には送る |
| `adoption.ts` | 出した提案を、次の K 個のツール呼び出しでエージェントが使ったかを判定し、JSONL に記録する（学習には使わない） |
| `prior-uptake.ts` | watch の start のあと最初の K 個のツール呼び出しが、前回のセッションの hot path に当たったかを、priorBlock を付けたかどうかと合わせて JSONL に記録する（学習には使わない。C22）。既定の start の Prior Block は優先プロジェクトの次の提示で届くので、窓はそこから数える（C34）。数えるのは受け取ったセッションのイベントだけ（C36）。指示の hook で届けたときは hook の `session_id`、engram の応答や start の応答で届けたときは、運んだツール呼び出し（`engram_*`、start なら `engram_watch`）の hook イベントの `session_id` で決め、そのイベント自身は数えない。決まらないまま終わった窓は undecidable で理由を残す |
| `labels.ts` | 発火した窓を標本として残す。人が後で `label.ts` で誤差の向きを付ける |

### セッションをまたぐ体験（`experience/`）
| ファイル | 役割 |
|---|---|
| `session-point.ts` | すべての発火を SessionPoint として記録する（良いものも悪いものも） |
| `persona-snapshot.ts` | 良い信号のときだけ状態を写し、セッションの終わりに Persona（成功した行動の統計）にまとめる |
| `persona-prior.ts` | 前のセッションの Persona を `sphere-ready.jsonl` から読み、受容器の初期状態に入れる（レンズの差し替え）。Prior Block も組み立てる |
| `experience-package.ts` | Persona（感度）と Prior Block（体験の経過）を 1 つの包みとして保存・読み込みする |
| `sphere-shaper.ts` | 重心のデータから識別できる情報を除き、Sphere に出す形にして Facade へ送る（失敗したら JSONL） |
| `sphere-capsule.ts` | Sphere の提出形式の型（sphere-original からの写し） |
| `project-meta.json` | Sphere への振り分けに使うプロジェクトの情報（techStack・domain・facadeUrl） |

### 開発用の道具（`dev/`。MCP サーバーは読み込まない）
| ファイル | 役割 |
|---|---|
| `calibrate.ts` | `calibration-scenarios.json` を感情エンジンに通し、calibrated の補正値を計算する。`npx tsx src/receptor/dev/calibrate.ts` |
| `calibration-scenarios.json` | 較正のシナリオと期待値 |
| `simulate.ts` | 時刻を進めながら合成イベントを流すシミュレーター。`npx tsx src/receptor/dev/simulate.ts [scenario]` |
| `simulate-env.ts` | シミュレーターを本番から切り離す。ネットワークを塞ぎ、データを一時ディレクトリに向ける。`ENGRAM_SIM_LIVE=1` で切り離さない |
| `label.ts` | `labels.ts` の標本に人がラベルを付ける CLI |
| `replay-failures.ts` | 過去の会話ログ（`~/.claude/projects`）の失敗を `failure-recall.ts` に流し直し、提示の件数と、失敗と知識の組を出す。失敗の時点より前の知識だけを探す。Qdrant と gateway が要る（読むだけ）。`npx tsx src/receptor/dev/replay-failures.ts [--jsonl <file>]` |
| `test-probe.ts` | future-probe から sphere-shaper までを手で確かめるスクリプト。Qdrant と gateway が要る |

## 外から使う公開 API

receptor の外から import しているのは次の 3 ファイルだけ。

| 使う側 | receptor のファイル | 使うもの |
|---|---|---|
| `src/index.ts` | `index.ts` | `setWatch`・`formatState`・`registerExecutor`・`loadExternalServices`・`routeOutput`・`registerSink`・`setLastPushNodeId`・`recordEngramWeights` |
| `src/index.ts` | `ingest/http.ts` | `startReceptorHttp`・`isReceptorPrimary`・`stopReceptorHttp` |
| `src/index.ts` | `dispatch/mcp-executor.ts` | `closeAllMcpClients` |
| `src/index.ts` | `dispatch/output-router.ts` | 型 `OutputConfig` |
| `src/hot-memo.ts` | `index.ts` | `drainRecommendationsDcp`・`formatSubsystemDcp` |
| `src/hot-memo.ts` | `record/adoption.ts` | `setDeliveryCarrier` |
| `src/pre-neuron/staleness-detector.ts` | `types.ts`・`sense/heatmap.ts`・`sense/shadow-index-config.ts` | 型 `HeatNode`・`AgentState`・`PathHeatmap`、`shadowIndexConfig` |

## 依存の向き

- receptor から外へは、`index.ts` が pre-neuron を 2 つ import するのと（`detectStaleness`・`formatPreNeuronStatus`）、`index.ts` と `ingest/project-tally.ts` が engram 本体の `../project-id.ts`（projectId の決め方。依存の無い葉）を import するだけ。
- 状態を持つ関数のモジュール（`emotion.ts` の hold、`passive.ts` の不応期、`normalizer.ts`、`action-logger.ts`）は、状態を引数で受け取る。省くと各モジュールの既定の状態を使う（テストと開発用の道具のため）。
- pre-neuron は receptor を import し返す（上の表）。receptor と pre-neuron は互いに依存している。
- receptor の中の循環：`index.ts` ⇄ `ingest/http.ts`（`index.ts` は `stopReceptorHttp` を、`http.ts` は `ingestEvent` などを使う）。`dispatch/registry.ts` → `index.ts` は型だけ。
- `index.ts` は 20 を超えるファイルを直接 import する。残りの多くは、`http.ts`・`service-loader.ts`・`emotion.ts` などを通して間接に届く。葉の側にあるのは `types.ts`・`data-dir.ts`・`profile.ts`。
- 開発用の道具は `index.ts`・`passive.ts` などを import するが、MCP サーバーからは import されない。

## ファイルの位置に依存するもの

ファイルを動かすときに壊れるもの。C9 でディレクトリに分けたとき、下のものを合わせて直した。

- **`data-dir.ts`**：自分の位置から出力先を決める。`dist/receptor/` で動けば `dist/receptor-output/`、`src/receptor/` から tsx で動いても同じ `dist/receptor-output/` を指す（親が `src` かで見分ける）。そのため `receptor/` の直下から動かさない。
- **`dispatch/mcp-executor.ts` の `configDir()`**：自分のディレクトリを基準に、`dispatch/executor-services.json` の相対 `cwd` を解く。`dist/receptor/dispatch/` と `src/receptor/dispatch/` は深さが同じなので、どちらから動いても同じ場所を指す。`mcp-executor.ts` と `executor-services.json` の深さが変わると、登録した相対パスも変わる。
- **JSON の読み方は 2 通りある**：import された JSON（`dispatch/receptor-rules.json`・`experience/project-meta.json` など 7 つ）は、tsc が `dist/receptor/` の同じ位置にコピーする。`fs` で `import.meta.dirname` から読む JSON は、別の誰かが import していなければコピーされない。新しい JSON は import で読む。
  - `experience/persona-snapshot.ts`・`experience/session-point.ts` は `../sense/emotion-profile.json` を `fs` で読む。`sense/profile.ts` が import しているので、コピーされて動いている。
  - `index.ts` は以前 `experience/project-meta.json` を `fs` で読んでいて、`dist/` に無かった（C10 で import に替えた）。
  - `dev/calibrate.ts` は `../sense/receptor-calibrated.json` を書く（tsx で動かすので `src` 側）。
- **`package.json` の `files`**：`dist/receptor/**/*.json` で npm に含める。
- **シミュレーター**：`dev/simulate.ts` は最初に `dev/simulate-env.ts` を import する。ESM は import の順に評価するので、receptor のモジュールが読み込み時に環境変数を読む前に、切り離しの設定が済む。import の順番を変えると、シミュレーターが本番の Qdrant・gateway・データに書く。
- **`ingest/http.test.ts`**：自分の位置から 4 つ上がってリポジトリの `hooks/` を見つける。
- **hook**：`hooks/engram-receptor-hook.sh` と `engram-turn-hook.sh` は `~/.engram/receptor.<pid>.port` を読む。書くのは `ingest/http.ts`。
