# jev-lens

OpenCode V2 のプラグインです。
`websearch-researcher` のツール結果を、Jev の決定確率で絞ります。
対象は `websearch` と `webfetch` です。
検索と取得は組み込みツールのままです。
プラグインは結果だけを差し替えます。

Jev は文章を生成しません。state と typed question を受け取り、確率や選択肢を返す決定モデルです。本プラグインは `jev-1.13-free` を既定で使います。

## 構成

C4 レベル1のコンテキストは次のとおりです。

| 要素 | 種類 | 役割 |
|---|---|---|
| `websearch-researcher` | 利用者 | 検索と取得を実行する。 |
| OpenCode と jev-lens | ソフトウェアシステム | ツール結果を受け取り、Jev で選別する。 |
| 組み込み `websearch` / `webfetch` | 外部システム | 検索結果とページ本文を返す。 |
| OpenCode Zen System One | 外部システム | `jev-1.13-free` の決定を返す。 |

関係は次のとおりです。`websearch-researcher` は OpenCode の組み込みツールを使います。jev-lens は `tool.transform` で組み込みツールの `execute` をラップし、結果を受け取ります。jev-lens は `generate.decisions` を呼びます。OpenCode が Zen の System One へ接続します。

## 動作要件

| 項目 | 要件 |
|---|---|
| OpenCode | V2 `2.2.0` 以降。`2.2.0` で検証済み。 |
| プラグイン API | `tool.transform`、`experimental.generate.decisions` が必要。 |
| 実行環境 | OpenCode の Bun ランタイム。別途 Bun をインストールする必要はない。 |
| 対象エージェント | 既定は `websearch-researcher`。`agents` で変更できる。 |
| ツール権限 | 対象エージェントに `websearch` と `webfetch` の権限が必要。 |
| ネットワーク | OpenCode が Zen の `jev-1.13-free` を呼べること。 |
| モデル | `opencode` プロバイダで `jev-1.13-free` を利用できること。 |
| 認証 | OpenCode のプロバイダ認証に従う。2026-10-30 時点では `jev-1.13-free` に認証は不要。 |
| ログ出力 | 任意。既定では `/tmp/opencode/jev-lens/` に書き込む。書き込めない場合も本体は動作する。 |
| モード | 出力を絞るには `mode: "active"` が必要。既定は `shadow`。 |

本プラグインは 2.2.0 の `generate.decisions` を使います。`2.0.27` にはこの API がないため、動作しません。

`jev-1.13-free` の無料枠が終了した場合、プラグインは有料モデルへ自動で切り替えません。Jev の呼び出しに失敗した場合、プラグインは元の結果を返さず、ツール呼び出しをエラーにします。

## 動作

### websearch

1. 対象エージェントを確認します。
2. 結果数を確認します。
3. 結果が5件未満なら何もしません。
4. 各結果に2つの predicate を付けます。
5. 1つは query への関連性です。
6. もう1つは具体性です。
7. 関連性が `0.50` 以上、かつ具体性が `0.35` 以上の結果を残します。
8. 最大6件、最小2件に調整します。
9. 閾値を超える結果がない場合は、関連性が最も高い1件だけを残します。
10. 結果の順序は検索プロバイダの順序を保ちます。
11. 先頭に `[jev] kept X/Y results.` を付けます。

### webfetch

1. URL が同一セッションの `websearch` 結果に含まれるか確認します。
2. 直接指定された URL は対象外です。
3. 本文が4,000文字未満、または段落が5件未満なら何もしません。
4. 段落ごとに「query に役立つ情報を含むか」を predicate で評価します。
5. 確率が `0.55` 以上の段落を残します。
6. 3件未満なら、`0.40` 以上へ緩めます。
7. それでも3件未満なら、確率の高い順に3件を残します。
8. 最大8件に絞ります。
9. 先頭の本文段落は原則として残します。
10. 見出し階層を保って本文を再構成します。
11. 先頭に `[jev]` ヘッダーを付けます。
12. ヘッダーには `kept X/Y paragraphs` と再取得の案内を含めます。
13. 同じ URL の2回目以降の `webfetch` は全文を返します。

### 分割呼び出し

Jev の1回の呼び出しは、検索16件（32質問）までにします。`webfetch` は32段落、または state が40,000文字を超えない範囲で分割します。分割した呼び出しは並列に実行します。

### 失敗時

Jev の呼び出しに失敗した場合、または回答が欠けている場合、プラグインはツール呼び出しを失敗させます。元の結果へのフォールバックはしません。エラーはログにも残ります。

## 導入

`~/.config/opencode/opencode.json` の `plugins` 配列に要素を追加します。パスは配置先に合わせて変更します。

```jsonc
{
  "plugins": [
    {
      "package": "/root/.config/opencode/plugins/jev-lens",
      "options": {
        "mode": "shadow"
      }
    }
  ]
}
```

設定を変更した後、OpenCode を再起動します。

既定の `mode` は `shadow` です。`shadow` では判定とログだけを行い、ツール出力は変えません。まず `shadow` でログを確認し、問題がなければ `active` にします。

## 設定

| キー | 既定 | 内容 |
|---|---|---|
| `mode` | `shadow` | `shadow` はログのみ、`active` は出力を差し替える。 |
| `provider` | `opencode` | モデルのプロバイダ。 |
| `model` | `jev-1.13-free` | 使用する Jev モデル。 |
| `agents` | `["websearch-researcher"]` | 対象エージェント。 |
| `logPath` | `/tmp/opencode/jev-lens/decisions.jsonl` | 判定ログの出力先。空文字で無効。 |
| `timeoutMs` | `12000` | 1回の Jev 呼び出しのタイムアウト。 |
| `debug` | `false` | `true` でログを stderr にも出す。 |
| `websearch.minResults` | `5` | 判定を始める最小結果数。 |
| `websearch.maxKeep` | `6` | 残す最大件数。 |
| `websearch.minKeep` | `2` | 残す最小件数。 |
| `websearch.minRelevant` | `0.50` | 関連性の閾値。 |
| `websearch.minSubstantive` | `0.35` | 具体性の閾値。 |
| `webfetch.minChars` | `4000` | 判定を始める最小文字数。 |
| `webfetch.maxKeep` | `8` | 残す最大段落数。 |
| `webfetch.minKeep` | `3` | 残す最小段落数。 |
| `webfetch.minProb` | `0.55` | 段落の第1閾値。 |
| `webfetch.floorProb` | `0.40` | 段落の第2閾値。 |
| `webfetch.maxPassages` | `120` | 判定対象にする最大段落数。 |

環境変数は設定より優先されます。既定値は `index.ts:6` の `DEFAULTS` にあります。`JEV_DEBUG` の既定値は `index.ts:270` の `mergeConfig` にあります。

| 変数 | 既定 | 定義 | 内容 |
|---|---|---|---|
| `JEV_MODE` | `shadow` | `DEFAULTS.mode` | `shadow` または `active`。 |
| `JEV_PROVIDER` | `opencode` | `DEFAULTS.provider` | プロバイダ ID。 |
| `JEV_MODEL` | `jev-1.13-free` | `DEFAULTS.model` | モデル ID。 |
| `JEV_AGENTS` | `websearch-researcher` | `DEFAULTS.agents` | 対象エージェントのカンマ区切り。 |
| `JEV_LOG_PATH` | `/tmp/opencode/jev-lens/decisions.jsonl` | `DEFAULTS.logPath` | ログの出力先。 |
| `JEV_DEBUG` | `false` | `mergeConfig` の `debug` | `1` でデバッグログ。 |

## ログ

ログは JSON Lines です。1行に1回の判定を記録します。失敗した呼び出しは `error` を含みます。

```bash
tail -n 5 /tmp/opencode/jev-lens/decisions.jsonl
```

主なフィールドは次のとおりです。

- 入力: `tool`、`agent`、`query`、`candidates`
- 判定: `kept`、`p50`、`p90`、`lowConfidence`
- 実行: `latencyMs`、`calls`、`model`、`billing`
- 状態: `shadow`、`error`
- 候補: `items`（`shadow` のみ）

`shadow` の `items` には候補ごとの判定が入ります。`websearch` は `title`、`url`、`snippet`、`relevant`、`substantive`、`kept` です。`webfetch` は `id`、`heading`、`chars`、`probability`、`kept` です。`kept: false` の候補を見ると、閾値と `maxKeep` のどちらで落ちたかを確認できます。

セッション ID は短いハッシュで記録します。

## 実測

2026-10-30 に OpenCode 2.2.0、Bun 1.4.4 で確認しました。

| 対象 | 結果 |
|---|---|
| `websearch`（`active`） | 10件から6件、333 ms。`[jev] kept 6/10 results.` |
| `websearch`（`shadow`） | 10件のまま、276 ms。ログは `mode: shadow`。 |
| `webfetch`（`active`） | 47段落から8段落、303 ms、2回の判定。 |
| 存在しないモデル | `Model not found: opencode/jev-1.13-missing` でツール呼び出しが失敗。 |

`bun test` は36件すべて成功しました。

数値は1回の実行結果です。ベンチマークではありません。

## 既知の制約

- `jev-1.13-free` は期間限定の無料枠です。提供条件は変更される可能性があります。
- 2026-10-30 時点の `jev-1.13-free` は `billing_source: free` でした。
- 認証と課金は OpenCode のプロバイダ設定に従います。
- `websearch` の結果が5件未満の場合、判定しません。
- `webfetch` は同一セッションの `websearch` 結果にある URL だけを対象にします。
- 直接指定された URL は対象外です。
- 同じ URL の2回目以降の `webfetch` は全文を返します。
- セッションの対応表は2時間で失効します。1セッションあたり最大200 URL です。
- `linkding-researcher` は既定の対象外です。
- リンク集の短い語では、呼び出しごとの判定が不安定になるためです。
- キャッシュはありません。検索と取得のたびに Jev を呼びます。
- Jev が見るのは検索スニペットと段落の抜粋です。ページ全体の文脈は見ません。
- 検索プロバイダが返すスニペットが切り詰められている場合、プラグインは再取得しません。
- 判定が失敗した場合、ツール呼び出しも失敗します。この場合、ログに `error` が残ります。
- Jev の呼び出しは再試行しません。1回失敗したらツール呼び出しを失敗させます。

## 開発

```bash
bun test
bun build index.ts --target=bun --outdir=/tmp/opencode/jev-lens-build
```

構成は次のとおりです。

- `index.ts`: プラグイン本体。ツールのラップ、判定、分割、描画、ログを含みます。
- `test/index.test.ts`: 単体テスト。36件。

本プラグインは 2.2.0 の `experimental.generate.decisions` を使います。
モデルは `{ providerID, id }` で指定します。
`generate.decisions` はサーバー内の API を直接呼びます。
Zen への TCP/TLS 接続は OpenCode のプロバイダ層が管理し、再利用します。
プラグインは `{ id, setup }` を返すだけです。
`@opencode/plugin` は他のプラグインと同じく `2.2.0` を宣言しています。本体はこのパッケージを import しません。

## 注意

本プラグインは非公式です。OpenCode と TypeSafe に提携していません。Jev と検索プロバイダの利用条件を確認してください。検索結果とページ本文の権利は元の提供者に帰属します。
