# 手元の工房（studio）

所有者が手元で「依頼 → 質問 → 確認 → 作る → 結果 → 公開」を触るための、配らない workspace の一員である。
この Issue（#864）は骨組みだけを置く。サーバは `node:http` だけで 127.0.0.1 に bind し、束ねた画面を返す。
設計と決定は [`workspace/mvp/m2/studio-s1.md`](../workspace/mvp/m2/studio-s1.md)。

## 開く

```bash
pnpm install
pnpm --filter @musunest/studio build
pnpm --filter @musunest/studio start
```

起動すると `http://127.0.0.1:4318` と表示される。**`localhost` ではなく `127.0.0.1` で開く**
（`localhost` が `::1` に解決される環境があり、サーバは 127.0.0.1 にしか bind しない）。
ポートは `STUDIO_PORT` で変えられる。

```bash
STUDIO_PORT=4500 pnpm --filter @musunest/studio start
```

`pnpm start` は `node --env-file-if-exists=../.env` で環境ファイルを読む。
**工房のコード自身は環境ファイルを開かない。**

## CommandMate の外部アプリとして開く

工房を CommandMate の外部アプリの口（`http://127.0.0.1:60301/proxy/<名前>/`）の下でも開ける（Issue #994）。
口は経路を削らずにそのまま工房へ渡し、工房の画面は静的ファイルと API を相対の経路で読むため、
同じ束が直接開いたときと口の下で開いたときの両方で動く。

CommandMate 側（所有者が画面で登録する）:

| 項目 | 値 |
|---|---|
| 名前 | `musubi-builder` |
| 前置き | `musubi-builder`（口は `/proxy/musubi-builder/` になる） |
| 宛先 | `localhost:4318`（工房の既定のポート。`STUDIO_PORT` を変えたときは合わせる） |

工房側は、前置きと、口の画面の Origin を環境変数で受ける。

```bash
STUDIO_BASE_PATH=/proxy/musubi-builder \
STUDIO_ALLOWED_ORIGINS=http://127.0.0.1:60301 \
pnpm --filter @musunest/studio start
```

| 変数 | 意味 |
|---|---|
| `STUDIO_BASE_PATH` | 前置き。`/` で始まり、英数字・`-`・`_`・`/` だけの経路（例 `/proxy/musubi-builder`）。この前置きで始まる要求は前置きを外して今の経路で捌く。前置きの無い要求（直接 `127.0.0.1:<port>` で開く使い方）は今までどおり通る |
| `STUDIO_ALLOWED_ORIGINS` | POST の Origin の検査で、今の 2 つ（`http://127.0.0.1:<port>`・`http://localhost:<port>`）に加えて許す Origin。`,` 区切り。`http://127.0.0.1:<port>` か `http://localhost:<port>` の形だけ |

どちらの値も形が違えば（外の host・`*`・`/` で始まらない前置き・https など）**起動を断る**。
**2 つとも設定していなければ、今までの振る舞いのまま**である。合言葉（`x-studio-token`）・Host・
Origin の 3 つの守りは外さない。足すのは前置きを外すことと、明示した Origin の許可だけである。

## 画面と口

- `GET /` … 束ねた画面（`dist/client/index.html`）。起動ごとの合言葉を HTML に埋める
- `GET /api/health` … `{ ok: true, service: "@musunest/studio" }`
- `POST /api/jobs/:id/approve` … partial の結果に所有者の了承を記録する（本文の `manifestSha256` が、いまの納品物の SHA と一致するときだけ）
- `POST /api/jobs/:id/publish` … 結果を staging の `studio-<YYYYMMDDHHmmss>` へ公開する

`/api/` の要求には合言葉のヘッダ `x-studio-token` が要る。合言葉は `index.html` の
`<meta name="studio-token">` に入っている。

## 公開（staging）

公開は必ず門（`packages/control-plane/src/bundle-publish.ts` の `publishBundle`）を通す。工房は Cloudflare の
adapter も門の判定も持たず、手元の公開の入口 `infra/scripts/publish-bundle.ts` を**子プロセス**で呼ぶだけである。

- 公開先は staging に固定する。インスタンスは `studio-<YYYYMMDDHHmmss>` だけ（画面から決めさせない）
- 利用者のアプリとして出す（`--user-app`）。partial は、画面が見せた manifest の SHA に一致する了承の記録があるときだけ `--approval` を渡す
- 子へ渡す環境は `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID`・`CLOUDFLARE_ACCOUNT_ID_PROD` と実行に要る最小のものだけ。LLM の鍵は渡さない
- 子の出力は 32 桁の 16 進・`workers.dev`・URL を伏せてから保存する。`/api/` の応答・記録・標準出力にオリジンは出さない
- 同じジョブの 2 回目の公開は 409。production の Account ID が渡ると、子を起こす前に断る

**工房はリポジトリの checkout の中から起動する**（公開の子が `infra/scripts` の入口を `tsx` で起こすため。
依存の向きの照合の外の結び付きである）。

## 守り

- **127.0.0.1 にだけ bind する。** 0.0.0.0 は使わない
- **Host の照合は全部の要求に掛ける。** `127.0.0.1:<port>` と `localhost:<port>` 以外は、
  `/api/` も `GET /`（HTML）も静的ファイルも **421**
- **合言葉が無い・違う `/api/` は 403。** 起動ごとに乱数で作る
- **POST は Origin が同じでなければ 403。** Origin の無い POST も 403
- 外部へ通信しない。WebSocket を使わない

## 記録の置き場所

走りの記録はリポジトリの外に置く。既定はホームの下の `.musunest-studio`。

| 変数 | 意味 |
|---|---|
| `STUDIO_HOME` | 記録の置き場所（既定 `~/.musunest-studio`） |
| `STUDIO_PORT` | listen するポート（既定 `4318`） |
| `STUDIO_STAGING_ORIGIN` | 画面の HTML に埋める staging のオリジン（`/api/` の応答・記録・標準出力には出さない） |
| `STUDIO_BASE_PATH` | 口の下で開くときの前置き（上の「CommandMate の外部アプリとして開く」） |
| `STUDIO_ALLOWED_ORIGINS` | 口の画面の Origin を POST で許す（同上） |

`STUDIO_HOME` がリポジトリの中を指すときは、起動を断る（`.gitignore` は触らない）。

## 検証

```bash
pnpm --filter @musunest/studio test       # サーバ（node）と画面（jsdom）
pnpm --filter @musunest/studio typecheck
pnpm --filter @musunest/studio lint
pnpm --filter @musunest/studio build
```

依存の向きは `studio → factory, control-plane, appspec-schema` だけ（`infra/scripts/dep-graph.mjs` が正本）。
