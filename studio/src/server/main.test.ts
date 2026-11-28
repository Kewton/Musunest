import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BIND_HOST, listen } from "./http.js";
import { configureAllowedOrigins } from "./guard.js";
import { createStudioAppServer, main } from "./main.js";
import { createFakeRunner } from "./runner-fake.js";

const TOKEN = "test-token";
const PRELUDE = "/proxy/musubi-builder";
const COMMANDMATE_ORIGIN = "http://127.0.0.1:60301";

let home: string;
let staticDir: string;
let server: Server | null = null;

interface Response {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

const startApp = async (
  options: { basePath?: string; allowedOrigins?: readonly string[] } = {},
): Promise<number> => {
  const app = createStudioAppServer({
    staticDir,
    token: TOKEN,
    home,
    runner: createFakeRunner(),
    ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
    ...(options.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
    pageValues: { STUDIO_TOKEN: TOKEN },
  });
  server = app.server;
  return listen(app.server, 0);
};

const call = (
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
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
    request.end();
  });

const host = (port: number): string => `${BIND_HOST}:${port}`;

const withEnv = async (env: Record<string, string>, run: () => Promise<void>): Promise<void> => {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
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
  home = mkdtempSync(join(tmpdir(), "musunest-main-"));
  staticDir = mkdtempSync(join(tmpdir(), "musunest-main-client-"));
  writeFileSync(
    join(staticDir, "index.html"),
    '<!doctype html><meta name="studio-token" content="{{STUDIO_TOKEN}}" /><script type="module" src="./assets/index-abc.js"></script>',
  );
  mkdirSync(join(staticDir, "assets"));
  writeFileSync(join(staticDir, "assets", "index-abc.js"), "globalThis.STUDIO = true;");
});

afterEach(async () => {
  configureAllowedOrigins([]);
  if (server !== null) {
    await new Promise<void>((resolveClose) => server?.close(() => resolveClose()));
    server = null;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(staticDir, { recursive: true, force: true });
});

describe("工房のサーバの組み立て", () => {
  it("差し込んだ走らせる役でジョブを始める", () => {
    const runner = createFakeRunner();
    const app = createStudioAppServer({ staticDir: "/virtual/client", token: "t", home, runner });

    const view = app.jobs.start("日付順の一覧を作って");
    expect(view.state).toBe("awaiting-answer");
    expect(runner.starts).toHaveLength(1);
    expect(runner.starts[0]?.request).toBe("日付順の一覧を作って");
  });
});

describe("前置き（Issue #994）", () => {
  it("前置きつきの / は、前置きの無い / と同じ応答を返す", async () => {
    const port = await startApp({ basePath: PRELUDE });
    const direct = await call(port, "/", { headers: { host: host(port) } });
    const prefixed = await call(port, `${PRELUDE}/`, { headers: { host: host(port) } });

    expect(prefixed.status).toBe(200);
    expect(prefixed.headers["content-type"]).toContain("text/html");
    expect(prefixed.body).toBe(direct.body);
    expect(prefixed.body).toContain(`content="${TOKEN}"`);
  });

  it("前置きつきの /api/health は、合言葉つきで前置き無しと同じ JSON を返す", async () => {
    const port = await startApp({ basePath: PRELUDE });
    const headers = { host: host(port), "x-studio-token": TOKEN };
    const direct = await call(port, "/api/health", { headers });
    const prefixed = await call(port, `${PRELUDE}/api/health`, { headers });

    expect(prefixed.status).toBe(200);
    expect(prefixed.body).toBe(direct.body);
    expect(JSON.parse(prefixed.body)).toEqual({ ok: true, service: "@musunest/studio" });
  });

  it("前置きつきの /assets/ は、前置き無しと同じファイルを返す", async () => {
    const port = await startApp({ basePath: PRELUDE });
    const direct = await call(port, "/assets/index-abc.js", { headers: { host: host(port) } });
    const prefixed = await call(port, `${PRELUDE}/assets/index-abc.js`, { headers: { host: host(port) } });

    expect(prefixed.status).toBe(200);
    expect(prefixed.body).toBe(direct.body);
    expect(prefixed.body).toBe("globalThis.STUDIO = true;");
  });

  it("前置きそのものへの GET は、末尾の / つきへ移す", async () => {
    const port = await startApp({ basePath: PRELUDE });
    const response = await call(port, PRELUDE, { headers: { host: host(port) } });

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`${PRELUDE}/`);
  });

  it("前置きの設定があっても、前置きの無い /・/api/・/assets/ は今までどおり返す", async () => {
    const port = await startApp({ basePath: PRELUDE });

    expect((await call(port, "/", { headers: { host: host(port) } })).status).toBe(200);
    expect(
      (await call(port, "/api/health", { headers: { host: host(port), "x-studio-token": TOKEN } })).status,
    ).toBe(200);
    expect((await call(port, "/assets/index-abc.js", { headers: { host: host(port) } })).status).toBe(200);
  });

  it("前置きを設定していなければ、前置きつきの経路は今までどおり 404", async () => {
    const port = await startApp();
    const response = await call(port, `${PRELUDE}/`, { headers: { host: host(port) } });

    expect(response.status).toBe(404);
  });
});

describe("許す Origin（Issue #994）", () => {
  it("明示して許した Origin の POST は通る", async () => {
    const port = await startApp({ allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await call(port, "/api/health", {
      method: "POST",
      headers: { host: host(port), "x-studio-token": TOKEN, origin: COMMANDMATE_ORIGIN },
    });

    expect(response.status).toBe(404);
  });

  it("設定していない Origin・Origin の無い POST は今までどおり 403", async () => {
    const port = await startApp({ allowedOrigins: [COMMANDMATE_ORIGIN] });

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
    const port = await startApp({ basePath: PRELUDE, allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await call(port, `${PRELUDE}/api/health`, {
      method: "POST",
      headers: { host: host(port), "x-studio-token": TOKEN, origin: COMMANDMATE_ORIGIN },
    });

    expect(response.status).toBe(404);
  });

  it("実際の依頼の POST も、許した Origin なら 403 で止めない（routes.ts の守りにも効く）", async () => {
    const port = await startApp({ allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await call(port, "/api/jobs", {
      method: "POST",
      headers: {
        host: host(port),
        "x-studio-token": TOKEN,
        origin: COMMANDMATE_ORIGIN,
        "content-type": "application/json",
      },
    });
    // 本文が空なので 400。403 ではないこと（Origin の検査を通ったこと）を見る
    expect(response.status).not.toBe(403);
  });

  it("前置きの下の依頼の POST も、許した Origin なら 403 で止めない", async () => {
    const port = await startApp({ basePath: PRELUDE, allowedOrigins: [COMMANDMATE_ORIGIN] });
    const response = await call(port, `${PRELUDE}/api/jobs`, {
      method: "POST",
      headers: {
        host: host(port),
        "x-studio-token": TOKEN,
        origin: COMMANDMATE_ORIGIN,
        "content-type": "application/json",
      },
    });

    expect(response.status).not.toBe(403);
  });

  it("前置きの下の GET /api/jobs も前置き無しと同じ応答を返す", async () => {
    const port = await startApp({ basePath: PRELUDE });
    const headers = { host: host(port), "x-studio-token": TOKEN };
    const direct = await call(port, "/api/jobs", { headers });
    const prefixed = await call(port, `${PRELUDE}/api/jobs`, { headers });

    expect(prefixed.status).toBe(direct.status);
    expect(prefixed.body).toBe(direct.body);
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

  it("Origin の形が違えば起動を断る（外の host・*）", async () => {
    for (const value of ["*", "http://evil.example:60301"]) {
      await withEnv({ STUDIO_ALLOWED_ORIGINS: value }, async () => {
        process.exitCode = 0;
        await main();
        expect(process.exitCode).toBe(1);
      });
    }
  });
});
