import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetAllowedOrigins } from "./guard.js";
import { BIND_HOST, listen } from "./http.js";
import { createStudioAppServer, main } from "./main.js";
import { createFakeRunner, type FakeRunner } from "./runner-fake.js";

const TOKEN = "test-token";
const PRELUDE = "/proxy/musubi-builder";
const COMMANDMATE_ORIGIN = "http://127.0.0.1:60301";

let staticDir: string;
let servers: Server[] = [];
let homes: string[] = [];

interface Response {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

interface Started {
  readonly port: number;
  readonly runner: FakeRunner;
}

const startApp = async (
  options: { basePath?: string; allowedOrigins?: readonly string[] } = {},
): Promise<Started> => {
  const runner = createFakeRunner();
  // サーバーごとに記録の置き場所を分ける（同じ home だと費用の台帳を共有し、2 台目の 201 が
  // 上限に当たりうる。この試験が見たいのは Origin の分離であって予算ではない）。
  const serverHome = mkdtempSync(join(tmpdir(), "musunest-main-home-"));
  homes.push(serverHome);
  const app = createStudioAppServer({
    staticDir,
    token: TOKEN,
    home: serverHome,
    runner,
    ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
    ...(options.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
    pageValues: { STUDIO_TOKEN: TOKEN },
  });
  servers.push(app.server);
  const port = await listen(app.server, 0);
  return { port, runner };
};

const call = (
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> =>
  new Promise((resolveResponse, reject) => {
    const request = httpRequest(
      {
        host: BIND_HOST,
        port,
        path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        response.on("end", () =>
          resolveResponse({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: response.headers,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(options.body);
  });

const host = (port: number): string => `${BIND_HOST}:${port}`;

// 起動の環境を一時的に差し替える。`STUDIO_PORT` は 0（空きポート）にしておく——拒否の試験で
// 万一拒否を通り抜けたとき、既定の 4318 に結び付こうとして EADDRINUSE になり、意図した
// アサーションではなく環境都合で落ちるのを避ける（判定は exitCode で行う）。
const withEnv = async (env: Record<string, string>, run: () => Promise<void>): Promise<void> => {
  const merged: Record<string, string> = { STUDIO_PORT: "0", ...env };
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(merged)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  const savedExitCode = process.exitCode;
  try {
    await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = savedExitCode;
  }
};

beforeEach(() => {
  staticDir = mkdtempSync(join(tmpdir(), "musunest-main-client-"));
  writeFileSync(
    join(staticDir, "index.html"),
    '<!doctype html><meta name="studio-token" content="{{STUDIO_TOKEN}}" /><script type="module" src="./assets/index-abc.js"></script>',
  );
  mkdirSync(join(staticDir, "assets"));
  writeFileSync(join(staticDir, "assets", "index-abc.js"), "globalThis.STUDIO = true;");
});

afterEach(async () => {
  resetAllowedOrigins();
  await Promise.all(
    servers.map((each) => new Promise<void>((resolveClose) => each.close(() => resolveClose()))),
  );
  servers = [];
  for (const each of homes) rmSync(each, { recursive: true, force: true });
  homes = [];
  rmSync(staticDir, { recursive: true, force: true });
});

describe("工房のサーバの組み立て", () => {
  it("差し込んだ走らせる役でジョブを始める", () => {
    const runner = createFakeRunner();
    const home = mkdtempSync(join(tmpdir(), "musunest-main-home-"));
    homes.push(home);
    const app = createStudioAppServer({ staticDir: "/virtual/client", token: "t", home, runner });

    const view = app.jobs.start("日付順の一覧を作って");
    expect(view.state).toBe("awaiting-answer");
    expect(runner.starts).toHaveLength(1);
    expect(runner.starts[0]?.request).toBe("日付順の一覧を作って");
  });
});

describe("前置き（Issue #994）", () => {
  it("前置きつきの / は、前置きの無い / と同じ応答を返す", async () => {
    const { port } = await startApp({ basePath: PRELUDE });
    const direct = await call(port, "/", { headers: { host: host(port) } });
    const prefixed = await call(port, `${PRELUDE}/`, { headers: { host: host(port) } });

    expect(prefixed.status).toBe(200);
    expect(prefixed.headers["content-type"]).toContain("text/html");
    expect(prefixed.body).toBe(direct.body);
    expect(prefixed.body).toContain(`content="${TOKEN}"`);
  });

  it("前置きつきの /api/health は、合言葉つきで前置き無しと同じ JSON を返す", async () => {
    const { port } = await startApp({ basePath: PRELUDE });
    const headers = { host: host(port), "x-studio-token": TOKEN };
    const direct = await call(port, "/api/health", { headers });
    const prefixed = await call(port, `${PRELUDE}/api/health`, { headers });

    expect(prefixed.status).toBe(200);
    expect(prefixed.body).toBe(direct.body);
    expect(JSON.parse(prefixed.body)).toEqual({ ok: true, service: "@musunest/studio" });
  });

  it("前置きつきの /assets/ は、前置き無しと同じファイルを返す", async () => {
    const { port } = await startApp({ basePath: PRELUDE });
    const direct = await call(port, "/assets/index-abc.js", { headers: { host: host(port) } });
    const prefixed = await call(port, `${PRELUDE}/assets/index-abc.js`, { headers: { host: host(port) } });

    expect(prefixed.status).toBe(200);
    expect(prefixed.body).toBe(direct.body);
    expect(prefixed.body).toBe("globalThis.STUDIO = true;");
  });

  it("前置きそのものへの GET は、末尾の / つきへ移す", async () => {
    const { port } = await startApp({ basePath: PRELUDE });
    const response = await call(port, PRELUDE, { headers: { host: host(port) } });

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`${PRELUDE}/`);
  });

  it("前置きの設定があっても、前置きの無い /・/api/・/assets/ は今までどおり返す", async () => {
    const { port } = await startApp({ basePath: PRELUDE });

    expect((await call(port, "/", { headers: { host: host(port) } })).status).toBe(200);
    expect(
      (await call(port, "/api/health", { headers: { host: host(port), "x-studio-token": TOKEN } })).status,
    ).toBe(200);
    expect((await call(port, "/assets/index-abc.js", { headers: { host: host(port) } })).status).toBe(200);
  });

  it("前置きを設定していなければ、前置きつきの経路は今までどおり 404", async () => {
    const { port } = await startApp();
    const response = await call(port, `${PRELUDE}/`, { headers: { host: host(port) } });

    expect(response.status).toBe(404);
  });
});

describe("許す Origin（Issue #994）", () => {
  it("明示して許した Origin の POST は通る", async () => {
    const { port } = await startApp({ allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await call(port, "/api/health", {
      method: "POST",
      headers: { host: host(port), "x-studio-token": TOKEN, origin: COMMANDMATE_ORIGIN },
    });

    expect(response.status).toBe(404);
  });

  it("設定していない Origin・Origin の無い POST は今までどおり 403", async () => {
    const { port } = await startApp({ allowedOrigins: [COMMANDMATE_ORIGIN] });

    const unknown = await call(port, "/api/health", {
      method: "POST",
      headers: { host: host(port), "x-studio-token": TOKEN, origin: "http://127.0.0.1:60302" },
    });
    const none = await call(port, "/api/health", {
      method: "POST",
      headers: { host: host(port), "x-studio-token": TOKEN },
    });

    expect(unknown.status).toBe(403);
    expect(none.status).toBe(403);
  });

  it("前置きの下の POST でも、許した Origin が効く", async () => {
    const { port } = await startApp({ basePath: PRELUDE, allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await call(port, `${PRELUDE}/api/health`, {
      method: "POST",
      headers: { host: host(port), "x-studio-token": TOKEN, origin: COMMANDMATE_ORIGIN },
    });

    expect(response.status).toBe(404);
  });
});

// 推奨 6：前置きつきの実ルート（`routes.ts` を通る `/api/jobs`）で、許可と拒否を固定する。
describe("前置きつきの実ルート（Issue #994）", () => {
  const BODY = '{"request":"一覧を作って"}';

  const postAs = (port: number, path: string, headers: Record<string, string>) =>
    call(port, path, { method: "POST", headers, body: BODY });

  it("許した Origin の依頼は 201 になり、走らせる役が 1 回だけ起動する", async () => {
    const { port, runner } = await startApp({ basePath: PRELUDE, allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await postAs(port, `${PRELUDE}/api/jobs`, {
      host: host(port),
      "x-studio-token": TOKEN,
      origin: COMMANDMATE_ORIGIN,
      "content-type": "application/json",
    });

    expect(response.status).toBe(201);
    expect(runner.starts).toHaveLength(1);
    expect(runner.starts[0]?.request).toBe("一覧を作って");
  });

  it("前置きつきでも、合言葉の欠落は 403", async () => {
    const { port, runner } = await startApp({ basePath: PRELUDE, allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await postAs(port, `${PRELUDE}/api/jobs`, {
      host: host(port),
      origin: COMMANDMATE_ORIGIN,
      "content-type": "application/json",
    });

    expect(response.status).toBe(403);
    expect(runner.starts).toHaveLength(0);
  });

  it("前置きつきでも、Origin の欠落・未登録は 403", async () => {
    const { port, runner } = await startApp({ basePath: PRELUDE, allowedOrigins: [COMMANDMATE_ORIGIN] });
    const none = await postAs(port, `${PRELUDE}/api/jobs`, {
      host: host(port),
      "x-studio-token": TOKEN,
      "content-type": "application/json",
    });
    const unknown = await postAs(port, `${PRELUDE}/api/jobs`, {
      host: host(port),
      "x-studio-token": TOKEN,
      origin: "http://127.0.0.1:60302",
      "content-type": "application/json",
    });

    expect(none.status).toBe(403);
    expect(unknown.status).toBe(403);
    expect(runner.starts).toHaveLength(0);
  });

  it("前置きつきでも、不正な Host は 421", async () => {
    const { port } = await startApp({ basePath: PRELUDE, allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await postAs(port, `${PRELUDE}/api/jobs`, {
      host: "evil.example",
      "x-studio-token": TOKEN,
      origin: COMMANDMATE_ORIGIN,
      "content-type": "application/json",
    });

    expect(response.status).toBe(421);
  });

  it("前置きちょうどへの不正な Host は 421（302 にしない）", async () => {
    const { port } = await startApp({ basePath: PRELUDE });
    const response = await call(port, PRELUDE, { headers: { host: "evil.example" } });

    expect(response.status).toBe(421);
  });

  it("前置きつきの GET /api/jobs も前置き無しと同じ応答を返す", async () => {
    const { port } = await startApp({ basePath: PRELUDE });
    const headers = { host: host(port), "x-studio-token": TOKEN };
    const direct = await call(port, "/api/jobs", { headers });
    const prefixed = await call(port, `${PRELUDE}/api/jobs`, { headers });

    expect(prefixed.status).toBe(direct.status);
    expect(prefixed.body).toBe(direct.body);
  });
});

// 必須 2：同じプロセスに異なる設定のサーバーを 2 つ立て、互いの許可が漏れないこと。
describe("サーバー単位の許可（Issue #994）", () => {
  it("A の許可が B へ漏れず、B の許可が A へ漏れない", async () => {
    const a = await startApp({ allowedOrigins: ["http://127.0.0.1:60301"] });
    const b = await startApp({ allowedOrigins: ["http://127.0.0.1:60302"] });

    const post = (port: number, origin: string) =>
      call(port, "/api/jobs", {
        method: "POST",
        headers: {
          host: host(port),
          "x-studio-token": TOKEN,
          origin,
          "content-type": "application/json",
        },
        body: '{"request":"一覧を作って"}',
      });

    const aOwn = await post(a.port, "http://127.0.0.1:60301");
    const aOther = await post(a.port, "http://127.0.0.1:60302");
    const bOwn = await post(b.port, "http://127.0.0.1:60302");
    const bOther = await post(b.port, "http://127.0.0.1:60301");

    expect(aOwn.status).toBe(201);
    expect(aOther.status).toBe(403);
    expect(bOwn.status).toBe(201);
    expect(bOther.status).toBe(403);
  });

  it("同じサーバーで、静的側と API 側の Origin の判断が一致する", async () => {
    const a = await startApp({ allowedOrigins: ["http://127.0.0.1:60301"] });

    // 静的側：Origin が合えば 403 ではなく 405（POST は静的では許さない）、合わなければ 403
    const staticOk = await call(a.port, "/index.html", {
      method: "POST",
      headers: { host: host(a.port), origin: "http://127.0.0.1:60301" },
    });
    const staticNg = await call(a.port, "/index.html", {
      method: "POST",
      headers: { host: host(a.port), origin: "http://127.0.0.1:60302" },
    });

    expect(staticOk.status).toBe(405);
    expect(staticNg.status).toBe(403);
  });

  it("設定なしのサーバーは、別のサーバーが許した Origin を通さず、先のサーバーの許可も壊さない", async () => {
    const allowedServer = await startApp({ allowedOrigins: [COMMANDMATE_ORIGIN] });
    const plainServer = await startApp();

    const headers = (port: number) => ({
      host: host(port),
      "x-studio-token": TOKEN,
      origin: COMMANDMATE_ORIGIN,
      "content-type": "application/json",
    });

    const plain = await call(plainServer.port, "/api/jobs", {
      method: "POST",
      headers: headers(plainServer.port),
      body: '{"request":"一覧を作って"}',
    });
    const stillAllowed = await call(allowedServer.port, "/api/jobs", {
      method: "POST",
      headers: headers(allowedServer.port),
      body: '{"request":"一覧を作って"}',
    });

    expect(plain.status).toBe(403);
    expect(stillAllowed.status).toBe(201);
  });
});

describe("起動の拒否", () => {
  it("前置きの形が違えば起動を断る（外の host・*・/ で始まらない）", async () => {
    for (const value of ["*", "http://127.0.0.1:60301/x", "proxy/musubi-builder"]) {
      await withEnv({ STUDIO_BASE_PATH: value }, async () => {
        process.exitCode = 0;
        await main();
        expect(process.exitCode).toBe(1);
      });
    }
  });

  it("既存の経路と衝突する前置き（/api・/assets）も起動を断る", async () => {
    for (const value of ["/api", "/api/jobs", "/assets", "/assets/index-x.js"]) {
      await withEnv({ STUDIO_BASE_PATH: value }, async () => {
        process.exitCode = 0;
        await main();
        expect(process.exitCode).toBe(1);
      });
    }
  });

  it("Origin の形が違えば起動を断る（外の host・*）", async () => {
    for (const value of ["*", "http://evil.example:60301"]) {
      await withEnv({ STUDIO_ALLOWED_ORIGINS: value }, async () => {
        process.exitCode = 0;
        await main();
        expect(process.exitCode).toBe(1);
      });
    }
  });

  it("Origin の空項目・:0 も起動を断る", async () => {
    for (const value of [",", "http://127.0.0.1:60301,", "http://127.0.0.1:0"]) {
      await withEnv({ STUDIO_ALLOWED_ORIGINS: value }, async () => {
        process.exitCode = 0;
        await main();
        expect(process.exitCode).toBe(1);
      });
    }
  });
});

// 必須 1：衝突する前置きを断ったうえで、直接の経路が今までどおりであること。
// 断る値は起動前に弾かれる（上の「起動の拒否」が固定する）。ここでは、そうした値を設定できない
// 状態でも、直接の `/`・`/api/health`・`/assets/…` が壊れないことをサーバーで実測する。
describe("前置きを断ったときの直接経路（Issue #994）", () => {
  it("/api・/assets を拒んだあとも、直接の経路は今までどおり返る", async () => {
    for (const value of ["/api", "/assets"]) {
      await withEnv({ STUDIO_BASE_PATH: value }, async () => {
        process.exitCode = 0;
        await main();
        expect(process.exitCode).toBe(1);
      });
    }

    const { port } = await startApp();
    expect((await call(port, "/", { headers: { host: host(port) } })).status).toBe(200);
    expect(
      (await call(port, "/api/health", { headers: { host: host(port), "x-studio-token": TOKEN } })).status,
    ).toBe(200);
    expect((await call(port, "/assets/index-abc.js", { headers: { host: host(port) } })).status).toBe(200);
  });
});
