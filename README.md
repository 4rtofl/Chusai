# Chusai

main と衝突した PR のブランチに main を取り込み、衝突を Claude Code に解かせて push する GitHub Actions です。4rtofl の Gasho と GashoPlugins で使います。

PR を並べて出すと、先に main に入った PR と衝突します。Chusai は、人が手を付ける前にそれを解いておきます。解けなかったときは、PR に Request changes のレビューを出して担当に知らせます。

## 動き

| きっかけ | 見る PR |
|---|---|
| 毎朝 4 時ごろ（`schedule`） | 開いている PR すべて |
| PR にラベル `chusai:run` を付けた | その PR だけ |
| main への push（PR のマージ）。[examples/chusai.yml](examples/chusai.yml) では使わない | 開いている PR すべて |
| PR を開いた・push した・Draft を外した・base を main に付け替えた。同じく使わない | その PR だけ |
| 入力 `pull-request` を渡した呼び出し（下の「[ほかのリポジトリの PR を指して呼ぶ](#ほかのリポジトリの-pr-を指して呼ぶ)」） | 渡した PR だけ |

main への push のたびに動かすと、同じ PR の衝突を 1 日に何度も解き、その回数だけ費用がかかります。そのため examples では 1 日 1 回にし、急ぐ PR だけラベル `chusai:run` で動かします。ラベルは、Chusai が動き始めると外します。もう一度動かすには、付け直します。

どのきっかけでも、main と衝突している PR だけを対象にします。次の PR は対象にしません。

- main と衝突していない。取り込みも検証もしない。衝突しないのに main と合わせると壊れる変更は、その PR の CI か main の CI で見つける
- Draft（ラベル `chusai:run` を付けたときは、対象にする）
- ラベル `chusai:skip` が付いている（ラベルの名前は設定で変えられる）
- fork からの PR（App のトークンで push できず、シークレットも渡らない）
- base が main（既定のブランチ）ではない

衝突しているかどうかは、GitHub の API の `mergeable` で見ます。GitHub がまだ計算しているとき（`null`）は、合わせて 30 秒まで待って読み直します。それでも分からなければ対象にし、実際に取り込んで確かめます（衝突しなければ、検証も push もせずに終わります）。

ランナーを待つ回数を減らすため、job はきっかけで分け方を変えています。

- **毎朝の実行・main への push**：job `select` が対象の PR を選び、PR ごとの job `resolve` に分かれます。
- **PR がきっかけ・PR を指した呼び出し**：job `resolve` の 1 つだけです。その中で、対象かどうかを GitHub から読み直して決め、対象でなければ checkout の前に成功で終わります。PR がきっかけのとき、Draft の PR、base が main でない PR、base を変えない編集（題・本文）では、job は動きません。

App の秘密鍵か Claude の認証が渡らないとき（fork からの PR など）は、どちらでも notice を出して成功で終わります。

PR ごとに、次の順で進みます。

1. PR のブランチに main を `git merge --no-commit` する。
2. 衝突を Claude Code に解かせる。
3. Claude Code は、ファイルの編集・`git add`・読むだけの git コマンド・導入先の入れるコマンドと検証のコマンドだけを使えます。commit・push・ネットワークへの接続はできません。最後に「解消した」か「人の判断が要る」を返します。
4. Chusai が、衝突の印が残っていないかを見てマージコミットを作り、入れるコマンドと検証のコマンドを流し直します。落ちたコマンドは 1 回だけ流し直し、2 回目に通れば通ったものとして扱います（同じコミットでも通ったり落ちたりするテストがあるため）。流し直したことはコメントに書きます。
5. すべて通ったら、App の名前（`chusai[bot]` のような `<App の slug>[bot]`）で PR のブランチへ push し、何をしたかを PR にコメントします。force push はしません。その間に人が push していたら、push は拒否されて何もせずに終わります（次の回か、ラベル `chusai:run` でもう一度動きます）。

### 解けなかったとき

push せず、PR にコメントを書き、Request changes のレビューを出します。

| 何が起きたか | コメントの印 | 次の回 |
|---|---|---|
| Claude Code が決められなかった・費用や時間の上限まで解消し終わらなかった・検証が通らなかった | `chusai state=needs-human` | PR のブランチが変わるか、ラベル `chusai:run` を付けるまで、Claude Code を呼ばない（同じ衝突で何度も費用がかからないように） |
| Chusai の側が落ちた（Claude API のエラーや利用の上限、Claude Code が起動しない、push が権限などで拒否された） | `chusai state=failed` | もう一度試す。job は失敗にする |

- レビューには、衝突したファイルと、判断してほしい点か落ちたわけを書きます。同じ head に同じ種類のレビューは 1 回しか出しません。人が取り下げたあとも同じです（衝突がいったん無くなり、同じ head でまた衝突したときは、出し直します）。
- 衝突が無くなったら（人が直した、main が変わった、次の回で Chusai が解けた）、Chusai は自分のレビューを取り下げ、コメントを「衝突は無くなりました」に書き換えます。ほかの人や bot のレビューには触りません。push では変更依頼が外れないためです。
- 取り下げは、Draft の PR と `chusai:skip` の付いた PR でも行います。対象を選ぶときに API だけで行うので、PR ごとの job は増えません。人が衝突を直したあとすぐに取り下げるには、ラベル `chusai:run` を付けます。付けなければ、次の朝の実行で取り下げます。

PR へのコメントは 1 件だけで、次の実行で書き換えます。

Claude Code に渡す解き方は [prompts/resolve.md](prompts/resolve.md) です。同じ仕事の旧版と新版がぶつかっていないかを先に見極め、base・PR・main の 3 点を読んで決め、両側が足した行が残っているかを機械で照合します。

## 導入

### 1. GitHub App を作る（Org で 1 回）

Org の Settings → Developer settings → GitHub Apps → New GitHub App で作ります。

- Webhook：Active のチェックを外す
- Repository permissions：

  | 権限 | 理由 |
  |---|---|
  | Contents: Read and write | PR のブランチへ push する |
  | Pull requests: Read and write | PR の一覧を読み、コメントを書き、Request changes のレビューを出して取り下げる |
  | Workflows: Read and write | main が `.github/workflows/` を変えたあとの取り込みは、その変更を含む push になる。この権限が無いと拒否される |

  前は Checks: Read-only も使っていました。今は使わないので、付いたままでも、外してもかまいません。
- main のルールセットかブランチ保護で、レビューを取り下げられる人を絞っている（ルールセットなら `dismissal_restriction`）リポジトリでは、App をその中に入れる。入れないと、Chusai は自分のレビューも取り下げられない
- 作ったあと、秘密鍵（private key）を生成して、導入するリポジトリにインストールする。秘密鍵は、App の設定の左のメニューの「Credentials」→「Key pairs」の「New key」で作る（General のページには無い）。ダウンロードされる `.pem` のファイルは二度とダウンロードできない
- 「Client secrets」は使わない

`GITHUB_TOKEN` で push すると、その push で始まる PR のワークフローが走りません。App のトークンで push するので、Chusai の push のあとも導入先の CI が普段どおり走ります。

### 2. App のシークレットを登録する（Org で 1 回）

Org の Settings → Secrets and variables → Actions → Secrets で登録し、Repository access を導入するリポジトリに絞ります。

| 名前 | 中身 |
|---|---|
| `CHUSAI_APP_ID` | App の ID |
| `CHUSAI_APP_PRIVATE_KEY` | App の秘密鍵（.pem の中身） |

### 3. Claude の認証を用意する

Workload Identity Federation（WIF）を使います。GitHub Actions が発行する OIDC トークンを、Claude API の短い期限のトークンに交換するので、API キーをシークレットに置かずに済みます。GitHub の OIDC トークンは約 5 分で切れるので、Chusai は Claude Code が動いている間、4 分ごとにトークンのファイルを書き直します。

**Claude Console で（組織の admin が 1 回）**

1. Settings → Workload identity → **Connect workload** → **GitHub Actions** を選ぶ（uiux-auto-reviewer の発行元とサービスアカウントがあれば、それを使える）。
2. Chusai 用のルールを作る。uiux-auto-reviewer のルールは `event_name: pull_request` に絞ってあり、`schedule` と `pull_request_target` で動く Chusai には使えません。

   | 項目 | 値 |
   |---|---|
   | `subject_prefix` | `repo:4rtofl@338377614/*`（4rtofl の数値 ID。`gh api orgs/4rtofl -q .id` で調べる） |
   | `audience` | `https://api.anthropic.com` |
   | `claims` | `job_workflow_ref`: `4rtofl/Chusai/.github/workflows/resolve.yml@refs/heads/main` |
   | `oauth_scope` | `workspace:developer` |
   | `token_lifetime_seconds` | `600` |

   `job_workflow_ref` で、このリポジトリの再利用ワークフローから動くジョブだけに絞ります。`event_name` は `schedule` と `pull_request_target` の両方なので指定しません。
3. ワークスペースに月の利用上限を設定する（下の「費用」）。
4. ルール ID（`fdrl_...`）を控える。組織 ID・サービスアカウント ID・ワークスペース ID は uiux-auto-reviewer と同じ値を使えます。

**GitHub で**

導入するリポジトリの Settings → Secrets and variables → Actions → **Variables** に登録します。どれも秘密ではありません。

| 名前 | 中身 |
|---|---|
| `CHUSAI_ANTHROPIC_FEDERATION_RULE_ID` | Chusai 用のルール ID（`fdrl_...`）。`ANTHROPIC_FEDERATION_RULE_ID` は uiux-auto-reviewer が使っているので別の名前にする |
| `ANTHROPIC_ORGANIZATION_ID` | 組織 ID |
| `ANTHROPIC_SERVICE_ACCOUNT_ID` | サービスアカウント ID（`svac_...`、省略可） |
| `ANTHROPIC_WORKSPACE_ID` | ワークスペース ID（`wrkspc_...`、ルールが複数のワークスペースにまたがるときは必須） |

**API キーで動かす場合**

WIF を使わないなら、`CHUSAI_ANTHROPIC_FEDERATION_RULE_ID` を登録せず、シークレット `CHUSAI_ANTHROPIC_API_KEY` に API キーを入れます。両方あるときは WIF を使います。

**sigw を通す場合**

[sigw](https://github.com/4rtofl/si-gateway) を通すと、誰のクレジットを何に使ったかが sigw に記録され、月の上限額も sigw キーで決められます。

1. sigw の Web UI の「キー」で、Chusai 用の sigw キー（`sgk_…`）を発行する。Anthropic の API キーを入れ、使えるモデルに `claude-opus-5-5` を含め、月の上限額を決める
2. 「設定」で個人トークン（`sgu_…`）を発行する。sigw は、この個人トークンの持ち主が使ったものとして記録する
3. シークレット `CHUSAI_ANTHROPIC_API_KEY` に `sgk_….sgu_…`（2 つを `.` でつないだ文字列）を入れ、呼び出し用のワークフローで `anthropic-base-url: https://si.sigw.4rtofl.org/anthropic` を渡す。WIF の Variables（`CHUSAI_ANTHROPIC_FEDERATION_RULE_ID`）は登録しない

複数の sigw キーを登録してランダムに使い分けることもできます。

1. シークレットを `CHUSAI_ANTHROPIC_API_KEY_<任意の名前>`（例: `CHUSAI_ANTHROPIC_API_KEY_1`、`CHUSAI_ANTHROPIC_API_KEY_TOTOSUKI`）で登録する。既存の `CHUSAI_ANTHROPIC_API_KEY` もそのまま候補に入る
2. 呼び出し用のワークフロー（`.github/workflows/chusai.yml`）の `secrets:` を `secrets: inherit` にする。`resolve.yml` は `CHUSAI_APP_ID`・`CHUSAI_APP_PRIVATE_KEY`・`CHUSAI_ANTHROPIC_API_KEY`・`CHUSAI_ANTHROPIC_API_KEY_*` だけを取り出し、ほかのシークレットは渡さない
3. Chusai 本体は環境変数 `ANTHROPIC_API_KEY` と `ANTHROPIC_API_KEY_*` をすべて読み込み、実行ごとにランダムな順に並べ替えて使う。月の上限（429）や認証エラーなどの API エラーで失敗したら、マージを最初の衝突状態に戻し、残りのキーで順にやり直す

API キーは選んだ 1 本だけを Claude Code に渡し、使わないほかのキーや Chusai が流す入れるコマンドと検証のコマンドには渡しません。ただし、Claude Code が流すコマンド（PR のテストなど）からは、その回に選んだ 1 本だけ読めます。fork からの PR は、ラベル `chusai:run`（シークレットが渡る `pull_request_target` で動く）を付けても checkout の前に外すので、読めるのはリポジトリに書き込める人のコードだけです。

### 4. 導入するリポジトリに置くもの

- `.github/workflows/chusai.yml`：[examples/chusai.yml](examples/chusai.yml) をコピーします。最初は `dry-run: true` のままにし、job summary で何をするはずだったかを読んでから外します。
- ラベル `chusai:run`：`gh label create chusai:run --description "main との衝突を Chusai がすぐに解く"` で作ります。
- `.github/chusai.json`（任意）：入れるコマンドと検証のコマンドです（下記）。無ければ既定値を使います。

`npm ci` に GitHub Packages が要るリポジトリ（GashoPlugins）は、`permissions` に `packages: read` を足し、`registry-url: https://npm.pkg.github.com` と `registry-scope: "@4rtoflow"` を渡します。

設定ファイルは、PR のブランチではなく main の最新から読みます。PR の中で、自分のマージを push させるかどうかを決めるコマンドを書き換えられないようにするためです。

### ほかのリポジトリの PR を指して呼ぶ

`resolve.yml` に `repository` と `pull-request` を渡すと、呼んだ側の出来事が何であっても、渡した PR の 1 件だけを扱います。Gasho.Epic の workflow から、各リポジトリの PR の衝突を解くために使います。

```yaml
jobs:
  chusai:
    uses: 4rtofl/Chusai/.github/workflows/resolve.yml@main
    with:
      repository: 4rtofl/Gasho.GPUI
      pull-request: 123
      anthropic-base-url: https://si.sigw.4rtofl.org/anthropic
    secrets:
      anthropic-api-key: ${{ secrets.CHUSAI_ANTHROPIC_API_KEY }}
      app-id: ${{ secrets.CHUSAI_APP_ID }}
      app-private-key: ${{ secrets.CHUSAI_APP_PRIVATE_KEY }}
```

| 入力 | 型 | 意味 |
|---|---|---|
| `repository` | string | `owner/name`。省くと、呼んだ側のリポジトリ。渡すときは `pull-request` も要る |
| `pull-request` | number | PR の番号。文字列になりうる値は `${{ fromJSON(...) }}` で渡す |

- checkout・`.github/chusai.json`・既定のブランチ・App のトークンは、渡したリポジトリのものになります。App がそのリポジトリにインストールされている必要があります。
- 対象にしない PR（衝突していない、Draft、`chusai:skip` など）は、指して呼んでも取り込みません。
- `npm ci` が使うトークン（`NODE_AUTH_TOKEN`）は、呼んだ側の job のものです。GitHub Packages が要るリポジトリの PR を指すときは、呼ぶ側に `packages: read` と、そのパッケージを読む権限が要ります。
- 同じ PR の新しい実行が前の実行を止めるのは、呼んだ側のリポジトリが同じときだけです。渡したリポジトリの `chusai.yml` の実行と重なると、どちらも Claude Code を呼び、あとの push は拒否されます。

### 設定（`.github/chusai.json`）

```json
{
  "install": ["npm ci"],
  "verify": ["npm run typecheck", "npm test", "npm run web:build"]
}
```

| キー | 意味 | 既定値 |
|---|---|---|
| `install` | 検証の前に流すコマンド | `["npm ci"]` |
| `verify` | push の前にすべて通す必要があるコマンド（1 つ以上） | `["npm run typecheck", "npm test"]` |
| `lockfile` | lockfile を作り直すコマンド。lockfile が衝突したとき、Claude Code は手で直さずにこれを流す。無いなら `null` | `npm install --package-lock-only --ignore-scripts --no-audit --no-fund` |
| `skipLabel` | このラベルが付いた PR には取り込まない | `chusai:skip` |
| `maxBudgetUsd` | 1 回の解消で Claude Code が使ってよい費用の上限（ドル） | `5` |
| `claudeTimeoutMinutes` | Claude Code を止めるまでの時間（分） | `30` |
| `commandTimeoutMinutes` | 入れるコマンドと検証のコマンドを 1 つずつ止めるまでの時間（分） | `20` |

## 動かしたあとに起きること

- **承認が外れる。** main のルールセットで `dismiss_stale_reviews_on_push` が有効なら、Chusai の push で承認が外れ、もう一度承認が要ります。
- **手元のブランチの push が拒否される。** Chusai が push したあと、手元で取り込まずに push すると拒否されます。`git pull` で取り込んでから push してください。force push で Chusai の commit を消さないでください。
- **PR のワークフローが走り直す。** Chusai の push で、CI や uiux-auto-reviewer が走ります。
- **毎朝、衝突している PR の数だけジョブが走る。** 同時に 4 本までです（`max-parallel` で変えられる）。衝突している PR が無ければ、選ぶジョブの 1 つだけで終わります。
- **変更依頼がマージを止める。** 解けなかった PR には、Chusai の Request changes が付きます。衝突を解いて push したあと、ラベル `chusai:run` を付けるとすぐに、付けなければ次の朝の実行で、Chusai が取り下げます。

## 費用

モデルは `claude-opus-5-5` です（入力 $4、出力 $20、キャッシュの読み込み $0.20／100 万トークン）。1 回の解消で $1〜2 ほどの見込みで、実際の値はコメントと job summary の末尾に出ます。設定の `maxBudgetUsd` を超えると Claude Code は止まり、Chusai は push せずに、コメントと Request changes のレビューで知らせます。

## 手元で試す

PR に書き込まずに、解消して検証するところまでを手元で流せます。**Chusai はワークスペースで checkout とマージをするので、専用の clone を使ってください。** Claude Code は PATH にある `claude` を、そのログインのまま使います（手元の設定とフックは読みません）。PATH の `claude` が古いときは、`--claude ~/.local/bin/claude` のように指定します。

```sh
git clone https://github.com/4rtofl/Gasho.git /tmp/chusai-gasho
CHUSAI_GITHUB_TOKEN=$(gh auth token) node src/main.ts resolve --repo 4rtofl/Gasho --pr 261 --workspace /tmp/chusai-gasho --dry-run
# 対象になる PR の一覧（--dry-run を付けないと、残っている変更依頼の取り下げもする）
CHUSAI_GITHUB_TOKEN=$(gh auth token) node src/main.ts select --repo 4rtofl/Gasho --dry-run
```

結果（解消の差分、書くはずだったコメントとレビュー）は標準出力に出ます。

## 開発

```sh
npm ci
npm run typecheck
npm test
```

Node.js 24 で、TypeScript をビルドせずにそのまま実行します。実行時の依存はありません。テストは、手元に作った git のリポジトリで、偽の Claude Code と偽の GitHub を使って、取り込みから push までを流します。
