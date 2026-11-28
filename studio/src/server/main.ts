import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFactoryRunner } from "./factory-runner.js";
import {
  basePathRedirect,
  createToken,
  headerValue,
  isAllowedHost,
  parseAllowedOrigins,
  parseBasePath,
  registerAllowedOrigins,
  stripBasePath,
  StudioConfigError,
} from "./guard.js";
import { resolveStudioHome } from "./home.js";
import { BIND_HOST, DEFAULT_PORT, createRequestHandler, listen } from "./http.js";
import { Jobs } from "./jobs.js";
import { createStudioPublisher, type StudioPublisher } from "./publish.js";
import { handleApiRequest } from "./routes.js";
import type { Runner } from "./runner.js";

// 工房の起動。環境ファイルはこのコードではなく、`pnpm start` の `node --env-file-if-exists` が読む。
const here = dirname(fileURLToPath(import.meta.url));
const staticDir = resolve(here, "../client");

const parsePort = (value: string | undefined): number => {
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_PORT;
};

export interface StudioAppOptions {
  readonly staticDir: string;
  readonly token: string;
  readonly pageValues?: Record<string, string>;
  /** 記録の置き場所（リポジトリの外） */
  readonly home: string;
  /** いまの時刻（試験は固定する） */
  readonly now?: () => number;
  /** 走らせる役（既定は子プロセスで工場を走らせる本物。試験は偽物を差し込む） */
  readonly runner?: Runner;
  /** 起動時の環境（子へ渡す変数の allowlist に使う。既定は `process.env`） */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 公開の口（既定は子プロセスで publish-bundle を起こす本物。試験は偽物を差し込む） */
  readonly publisher?: StudioPublisher;
  /** 前置き（`STUDIO_BASE_PATH` を正規化したもの。既定は前置き無し） */
  readonly basePath?: string;
  /** 明示して許した Origin（`STUDIO_ALLOWED_ORIGINS` を正規化したもの） */
  readonly allowedOrigins?: readonly string[];
}

export interface StudioApp {
  readonly server: Server;
  readonly jobs: Jobs;
}

/**
 * `/api/jobs`・`/api/budget` の口を足した工房のサーバを作る（`node:http` だけ）。
 * 合言葉・Host・Origin の守りは `http.ts` の静的ファイルの扱いと、`routes.ts` の API の扱いの
 * 両方で同じものを使う。走らせる役の既定は、工場を子プロセスで走らせる本物である。
 */
export function createStudioAppServer(options: StudioAppOptions): StudioApp {
  const env = options.env ?? process.env;
  const runner =
    options.runner ??
    createFactoryRunner({ home: options.home, env });
  const jobs = new Jobs({
    home: options.home,
    runner,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const publisher = options.publisher ?? createStudioPublisher({ home: options.home, env });
  const basePath = options.basePath ?? "";
  const allowedOrigins = options.allowedOrigins ?? [];

  let staticHandler: ((request: IncomingMessage, response: ServerResponse) => void) | null = null;

  const server = createServer((request, response) => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : DEFAULT_PORT;

    // 前置きは、合成するここで一度だけ外す（`routes.ts` の `isApiPath` は前置きを知らない）。
    // 前置きそのものへの到来だけは、末尾の `/` つきへ移す（移さないと、画面の相対の参照が
    // 1 つ上の階層を指す）。移すかどうかも Host の照合の内側で決める（違う Host は今までどおり 421）。
    const rawUrl = request.url ?? "/";
    const redirect = basePathRedirect(request.method ?? "GET", rawUrl, basePath);
    if (redirect !== null && isAllowedHost(headerValue(request.headers, "host"), port)) {
      response.writeHead(302, { location: redirect, "cache-control": "no-store" });
      response.end();
      return;
    }
    request.url = stripBasePath(rawUrl, basePath);

    if (staticHandler === null) {
      // ここでは前置きを外し終えているので、`basePath` は渡さない（二度外さない）。
      staticHandler = createRequestHandler({
        staticDir: options.staticDir,
        token: options.token,
        pageValues: options.pageValues ?? {},
        port,
        allowedOrigins,
      });
    }
    const fallback = staticHandler;
    void handleApiRequest(request, response, { jobs, token: options.token, port, publisher })
      .then((handled) => {
        if (!handled) fallback(request, response);
      })
      .catch(() => {
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          response.end("Internal Server Error");
        } else {
          response.destroy();
        }
      });
  });

  // `routes.ts` は合言葉とポートだけで守りの文脈を作る（この Issue の対象ファイルの外）。
  // そのため、明示して許した Origin を**実際に listen しているポート**に結び付けて覚える。
  // プロセス全体で 1 つにすると、同じプロセスで 2 つ目のサーバーを作ったときに 1 つ目の許可が
  // 上書きされる（#994 のレビューで実測）。listen が済んでから、そのサーバーのポートで登録する。
  server.on("listening", () => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address !== null ? address.port : DEFAULT_PORT;
    registerAllowedOrigins(listeningPort, allowedOrigins);
  });

  return { server, jobs };
}

export async function main(): Promise<void> {
  let home: string;
  try {
    home = resolveStudioHome();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  let basePath: string;
  let allowedOrigins: readonly string[];
  try {
    basePath = parseBasePath(process.env.STUDIO_BASE_PATH);
    allowedOrigins = parseAllowedOrigins(process.env.STUDIO_ALLOWED_ORIGINS);
  } catch (error) {
    if (!(error instanceof StudioConfigError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
    return;
  }

  const token = createToken();
  const { server } = createStudioAppServer({
    staticDir,
    token,
    home,
    basePath,
    allowedOrigins,
    pageValues: {
      STUDIO_TOKEN: token,
      STUDIO_STAGING_ORIGIN: process.env.STUDIO_STAGING_ORIGIN ?? "",
    },
  });
  const port = await listen(server, parsePort(process.env.STUDIO_PORT));
  console.log(`studio: http://${BIND_HOST}:${port} を開いてください（localhost が ::1 に解決される環境がある）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
