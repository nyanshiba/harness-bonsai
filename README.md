# harness-bonsai

OpenCode v2 用ハーネス設定集。寝ている間にブレイクスルーが起きて、過去のものとなる可能性は大いにあり、既にカビが生えているかもしれない。だから俺がそうしたように、 Twitter の素晴らしい方々をヲチして、 arXiv や AlphaXiv の AI 研究論文に基づいて盆栽するんだぞ。気まぐれで覗いてしまっただけなら、果報は寝て待て。

ハーネス？何それおいしいの？な方は [ハーネス設計入門](https://speakerdeck.com/kinopeee/hanesu-sekkei-nyuumon-kontekisuto-no-tsugi) と [Chase 本人のハーネス論](https://x.com/hwchase17/status/2042978500567609738) を参照すべし。起床後も必要な知識だからね。

ここでは導入目的・動作環境の構築・反映方法のみを扱う。エージェント向けの実装契約とエビデンスは `README_for_agents.md` を参照。

## 導入目的

全部は入れなくてよい。目的別に 4 群に分けたが、Fowler だけは目的というよりは強制のための手段。  

### 文体矯正

| 何のため | 何を使う |
|---|---|
| 尊敬語寄りの丁寧語で書かせることで、日本語が苦手なモデルの回答・文書もマシになるかも。そのほか独特の見出しやCoT漏れ、ドキュメントの追記癖(コンテキスト次第)をやめさせる。 [ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd/blob/main/skills/i-have-adhd/SKILL.md) の書く箇条書きでは、指示追従性の低い私のAttention機構は靡かないので、端的ではあるが説明をさせる。 AGENTS.md だと無視されたので、毎ターン hook して教育教育教育。 | `plugins/personality` |
| Anti slop hook。 personality があったら要らんかも。 | `plugins/writing-hints`, `skills/cat-writing`, `dsh-trim-cot-leakage` |
| チャッピー, 大学教授の講評, 陰謀論反転パロディでロールプレイング。こんなのに tokenmaxxing したせいで地球温暖化が進行。 | `skills/chappy-style`, `review-style`, `conspiracy-style` |

### Chase 派 Harness — コンテキスト整備による性能向上

正直、 Chase 的な Harness 、つまり記憶の管理をするつもりがなければモデルプロバイダ謹製ハーネスでリセットを正座待機したり、チャッピーや検索に居るジェミニと喋ればいいと思うよ。

| 何のため | 何を使う |
|---|---|
| デフォルトの [system prompt](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/runner/prompt/system.txt) ~~[(旧版)](https://github.com/anomalyco/opencode/tree/dev/packages/opencode/src/session/prompt/)~~ 及び [plan モード指示](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/plugin/plan.ts), [tool guidance](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/system-prompt.ts) の [モデル固有の指示](https://github.com/anomalyco/opencode/tree/dev/packages/core/src/plugin/system-prompt) や繰り返し表現を削除して、機能を維持したままコスト削減 | `agents/plan`, `build`, `build-auto` |
| ビルトインツールの websearch や webfetch 、ブックマークやタブを蓄積した [nyanshiba/workers/linkding-mcp](https://github.com/nyanshiba/workers/tree/main/linkding-mcp) での裏取り調査。ヒューリスティクス・引き際は [MaryCache/imozuru](https://github.com/MaryCache/imozuru/blob/main/skills/imozuru/SKILL.md) を参考にした。プロンプトインジェクションへのワンクッション、コンテキスト希釈防止やコンテキストウィンドウの都合で subagent に委任するが、トータルコストは増すかも。 | `AGENTS.md`, `opencode.json` の permissions, `agents/websearch-researcher`, `linkding-researcher`, `commands/grounding`, `skills/linkding-search`, `surveyor` |
| 俺の体調は本人でなく [trenerok/oura-mcp-server](https://github.com/trenerok/oura-mcp-server) でスマートリングに訊け。 | `health/opencode.json` |
| セッションに別のプロジェクト(作業ディレクトリ)の skill やコンテキストを読ませ、触らせる。ビルトインの `opencode_session_move` が agents 用、 `/move` (`ctx.session.move`) はユーザー用。 | `plugins/session-move` |
| 別のセッションの文脈・動機を取得して、 Surrogation されまくった手の施しようのない Slop を、文体がキモいだけの修正可能な Slop に。現在のハーネスは電脳でもアミュスフィアでもないので、並列化で言外に意図を読み取ったり、アバターが不意に涙を流してしまうことで家族仲を円滑にすることはないよ。 | `plugins/handoff`, `skills/motive-salvage` |
| 会話のコンテキストを**ユーザーのプロンプト付き**で [Cloudflare Temporary Accounts](https://blog.cloudflare.com/ja-jp/temporary-accounts/) で公開。真意を隠して出力だけ公開するから Slop って言われんだよ。 | `skills/publish-cot` |

### Fowler 派 Harness — 機械的介入による信頼性向上

AGENTS.md に書いたのに○○しやがった(してくれなかった)！を仕組みで解決。

| 何のため | 何を使う |
|---|---|
| 各 agents のガードレール | `opencode.json` の permissions |
| `opencode2 service restart` 実行を阻止 | `plugins/service-guard` |
| Webfetch エラーハンドリング。ハルシネーションで回答せず、セキュリティ担当者(俺)に訊いてポリシー解除を待つ | `plugins/tool-hints` |
| ジェネリック Grok 。引用や、ツリーの任意の位置の URL が 1 件あれば、全ポストを網羅的に取得。 NAT セッション数は x.com と cdn.syndication.twimg.com の 2 つだけ。 | `plugins/x-thread` |
| [Spotify shunt](https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90) の事例を参考にしたトークン節約 PoC 。 subagents *-researcher のコーディング版。 | `plugins/delegate-guard`, `agents/bulk-reader`, `commands/bulk-read` |

### HITL から HOOTL へ

| 何のため | 何を使う |
|---|---|
| LLM に全幅の信頼を置き、生身は移動, 仕事, 料理, 風呂などに勤しむ。娯楽しながらや安眠は難しいかも。 Codex でいうところのフルアクセス | `opencode.json の build-auto permissions` |
| 同じディレクトリ・ファイルについて何度も ask される煩わしさを1回にする | `plugins/ask-once` |
| websearch, webfetch の混乱防止 | `plugins/jev-lens` |
| [@am09_21](https://x.com/am09_21/status/2097596822134968603) の 2. を参考に、人間とAIを分離し、外側は人間が査読するだけにして定期実行と採否判定を自動化する。ぶっちゃけそんなネタないし 1. をやるべきだったかも。 | `agents/feed-triage`, `commands/feed-triage`, `cli.json` の loop plugin |
| Web 表示の E2E テストの自動化 | `playwright/opencode.json` |

### 具体的なユースケース

- ggrks や Meat Proxy 対応  
プロジェクト `~/plan` で新規セッション -> agents/plan を選択 -> `@chappy-style <くだらない内容> って確か linkding にあったと思うんだ。証拠が乏しかったら websearch で grounding してね。` -> plugins/personality が自動で適用される -> GPT-4o みたいなノリで回答 -> agents/build に切り替え -> `@publish-cot` -> `https://repo.random.workers[.]dev/report` で公開 -> 結果を相手に Meat Proxy し、諦めてやる気を出してもらう
- 永遠の思春期対応  
(このツイートやばいな。とはいえ俺の主張も一辺倒ではあるんだよなぁ) -> `https://x[.]com/user/status/XXXXX ○○なのかリサーチして結論付けよ。` -> subagents websearch-researcher が呼ばれる -> 回答が俺より辛辣だったので、 AI の責任で `@publish-cot` してネットのおもちゃに

もっと有益な用途があったはずだが、何だっけ……。

## 構成

> [!IMPORTANT]
> 盆栽を始める前に、先に動作環境の構築とサービスの起動確認まで済ませること。

- `~/`
  - [`.agents/skills/`](https://github.com/nyanshiba/skills) — OpenCode 以外でも使える skills のグローバル設定。再起動不要で反映。 `opencode.json` の permissions (`~/.agents/skills/**` と `~/*/.agents/skills/**` の allow) で全 agents に参照を許可。
  - `.config/opencode/` — グローバル設定
    - `AGENTS.md` — 以下ファイル監視で即時反映。
    - `agents/` — エージェントモード固有の system prompt だけ Markdown に。ユーザーが選ぶ primary エージェントなのか subagent 専用か、 permissions などは `opencode.json` で一元管理。
    - `commands/` — 
    - `opencode.json` — plugins の適用 (絶対パスなので環境に合わせて), agents, providers, permissions, mcp 設定。特に providers はクラウド LLM 乞食必見。
      ```sh
      # 反映
      opencode2 reload
      ```
    - `plugins/` — OpenCode 固有のサーバープラグイン。サーバー側で動くため TUI・Web・API の全クライアントから有効になる (`@opencode/plugin/tui` の CLI プラグインとは別物で、ここには置かない)。動作には、各ディレクトリで依存関係のインストール `bun install` が必須 (`npm install` でもよい)。ハードリンクが効くよう、全 plugins で同じバージョンに揃えることを推奨。
      ```sh
      export PATH="$HOME/.bun/bin:$PATH"
      for d in ~/.config/opencode/plugins/*/; do (cd "$d" && bun install); done
      ```

      故障時の切り分けは以下である。
      - `active` にならない → `~/.local/share/opencode/log/opencode.log` で `failed to load plugin` を検索。`cause` に理由が出る
      - チャット送信後に止まる → 同ログで `Failed to drain Session` を検索。`Schema validation failed` ならフックの注入形状不良、課金系ならプロバイダー側の問題でプラグイン無関係
      - 1件ずつ外して再起動→疎通確認で特定する
    - `service.json` — [出先で OpenCode を使う](#動作環境の構築)
  - `health/opencode.json` — 医学文献を漁る用の MCP が色々、スマートリング
  - `llama/opencode.json` — ローカルLLM llama.cpp への OpenAI 互換 provider 定義。`websearch` は許可制。接続先は利用者側の endpoint に書き換える
- `/home/playwright/`
  - `playwright/opencode.json` — headless Chromium によるテスト・全文取得。  
    `--isolated` root では `--no-sandbox` になってしまうので非特権ユーザ。  
    `--browser chromium` Firefox は専用フォークのため不採用。  
    `--headless` `chromium-headless` のみ最小導入した (`--setopt=install_weak_deps=False`、133パッケージ)。
- `/etc/` — 主に IPv6 環境向けのネットワーク調整。反映:
    ```sh
    sysctl --system
    systemctl restart systemd-networkd
    ```
  - `sysctl.d/rfc8981.conf` — TEMP_VALID_LIFETIME 短縮と TCP パフォーマンスチューニング
  - `systemd/network/eth0.network.d/rfc7217.conf` 通常の webfetch は一時アドレスから行い、 [nyanshiba/warp-router で NAT66 される prefix](https://github.com/nyanshiba/warp-router/blob/main/radvd.conf) は固定アドレスで接続する。

### リポジトリの取得

既定ブランチが `opencode2` のため `-b` を明示する。

```sh
git clone -b opencode2 https://github.com/nyanshiba/harness-bonsai.git ~/harness-bonsai
git clone https://github.com/nyanshiba/skills.git ~/skills
```

## 動作確認環境

- Fedora 44 以降の root シェル (確認済みは Container Image、`systemd` 259、`dnf5`)。`systemd-networkd` が `eth0.network` を管理している
- 外向き HTTPS が可能である (GitHub・bun シェルスクリプト・npm レジストリに到達できる)
- `bun` 1.4.2、`git` 2.55.0、`opencode` v2.0.20 (別ホストの v2.0.14 でも同一構成で動作)
- リポジトリ `opencode2` ブランチ、コミット `d43eb7c`
- `skills` リポジトリ `main` ブランチ、コミット `228a8bf`

## 動作環境の構築

### 基礎パッケージ

```sh
dnf install -y git unzip rsync
```

`curl` と `xz` は Fedora Container Image に同梱されている。欠ける場合は `dnf install -y curl xz` を追加する。

### bun

```sh
curl -fsSL https://bun.com/install | bash
export PATH="$HOME/.bun/bin:$PATH"
bun --version
```

`bun.com` が公式ドメインである (`bun.sh` は旧別名。Windows のみ `bun.sh/install.ps1` 表記が残るためそちらを使う)。

`~/.bash_profile` に PATH が追加されるため、次回ログイン以降は `export` 不要である。

### opencode

`@opencode/cli@v2.2.0` 以降では、 `bun install -g` の postinstall が 4 variant (`x64`, `x64-musl`, `x64-baseline`, `x64-baseline-musl`) すべてインストールしてしまい、容量は 1GB 弱。

| 環境 | variant |
|---|---|
| Linux x64, glibc, AVX2 あり | `@opencode/cli-linux-x64` |
| Linux x64, glibc, AVX2 なし | `@opencode/cli-linux-x64-baseline` |
| Linux x64, musl | `@opencode/cli-linux-x64-musl` |
| Linux x64, musl, AVX2 なし | `@opencode/cli-linux-x64-baseline-musl` |
| Linux arm64 | `@opencode/cli-linux-arm64` |

Linux x64 (glibc, AVX2) なら下記があればよい。
```sh
export PATH="$HOME/.bun/bin:$PATH"
bun install -g --omit=optional --trust @opencode/cli @opencode/cli-linux-x64
opencode --version

# 更新
bun update -g --omit=optional --trust @opencode/cli @opencode/cli-linux-x64
```

`opencode` と `opencode2` は同一バイナリへのリンクである。どちらで起動してもよい。

### サービスの起動と確認

```sh
export PATH="$HOME/.bun/bin:$PATH"
opencode2 service start
opencode service status
cat ~/.config/opencode/service.json
```

初回起動時に `service.json` が自動生成される。
```json
{
  "password": "opencode",
  "hostname": "0.0.0.0"
}

```
LANや出先からアクセスするために OpenTunnel `opencode pair --remote` 相当を自前で用意するとき、同一ホストで `cloudflared tunnel` (`tunnel run`、`--url` を含む) を動かす場合は、既定の localhost のままでよい。  
LAN内でのルーティングや cloudflared Connector モード、 [Workers VPC via Mesh](https://github.com/nyanshiba/workers/tree/main/opencode) からの接続は `0.0.0.0` で LISTEN する必要がある。  
cf. https://opencode.ai/v2/docs/cli/web/#configure

[OpenCode App](https://x.com/thdxr/status/2108624901108375854) もこれら通常の L3 routing を介した接続に対応している。

### Web UIの使い方

Web UIではブラウザのLocalStorageに保存される設定があり、以下はキャッシュ削除時に都度再設定が必要。
- `opencode2 models` にあるモデルが Web UI で選べない: ドロップダウンメニューのモデルを管理からトグルで有効化
- `/agents` が選べない: 設定 -> 環境設定でエージェントを表示
- 設定 -> 環境設定 -> タイムラインの詳細のオススメはグループ全て無効、折り畳む全て有効

## 付録 移植メモ

他ハーネスへの持ち運び用の分類である。共通規格から移す順序で使う。

- 共通規格 (Markdown指示文・SKILL・MCP定義として移植可能) — `AGENTS.md`、`agents/build`, `build-auto`, `feed-triage`、`commands/grounding`、`skills` 全部
- opencode 固有 (`@opencode/plugin` の hook・permission・API形状に依存) — `opencode.json` 本体、`plugins` 全部
- 両義 (本文は共通・配線が固有) — `opencode.json` 内 MCP 定義、`agents/plan`, `bulk-reader`, `websearch-researcher`, `linkding-researcher`、`commands/bulk-read`, `feed-triage`
