import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

// 手元の工房の守り（studio-s1.md §8）。
//   - Host は 127.0.0.1 / localhost の当該ポートだけ。違えば全部の要求（HTML・静的ファイルを含む）を 421。
//     DNS rebinding で画面の合言葉が抜けないように、API だけに掛けない。
//   - `/api/` は起動ごとの合言葉のヘッダが一致しないと 403。
//   - POST は Origin が同じでなければ 403。Origin の無い POST も 403。
//
// 前置き（Issue #994）は、CommandMate の外部アプリの口（`/proxy/<名前>/`）の下で開くためのものである。
//   - `STUDIO_BASE_PATH` の前置きで始まる要求だけ、前置きを外して今の経路で捌く（`stripBasePath`）。
//     前置きの無い要求はそのまま通す（直接 `127.0.0.1:<port>` で開く使い方を壊さない）。
//   - `STUDIO_ALLOWED_ORIGINS` の Origin は、POST の Origin の検査で今の 2 つに加えて許す。
// どちらの値も形が違えば起動を断る（`StudioConfigError`）。
export const TOKEN_HEADER = "x-studio-token";
export const API_PREFIX = "/api/";
export const ALLOWED_HOSTS = ["127.0.0.1", "localhost"] as const;

/**
 * 前置きの形。`/` で始まり、英数字・`-`・`_`・`/` だけの区切り。`//` や末尾の `/` は正規化する。
 * 外の host（`http://…`）・`*`・`/` で始まらない値は当たらない。
 */
const BASE_PATH_PATTERN = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

/** 許す Origin の形。`http://127.0.0.1:<port>` か `http://localhost:<port>` だけ。 */
const ALLOWED_ORIGIN_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):([0-9]{1,5})$/;

export interface GuardContext {
  token: string;
  port: number;
  /**
   * 明示的に許した Origin（`STUDIO_ALLOWED_ORIGINS`）。
   * 省略したときは、起動時に `configureAllowedOrigins` で入れた値を読む（`routes.ts` が
   * 合言葉とポートしか渡さないため、そちらからも同じ許可が効くようにする）。
   */
  allowedOrigins?: readonly string[];
}

export type GuardFailure = 403 | 421;

/** 設定の値の形が違うとき。起動を断る合図（`main` が exit code 1 にする） */
export class StudioConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioConfigError";
  }
}

export function createToken(): string {
  return randomBytes(32).toString("hex");
}

export function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const actual = host.toLowerCase();
  return ALLOWED_HOSTS.some((allowed) => actual === `${allowed}:${port}`);
}

// 起動時に一度だけ入れる、明示して許した Origin。`routes.ts` は合言葉とポートだけで
// 守りの文脈を作る（この Issue の対象ファイルの外）ため、そこからも同じ許可が効くよう
// プロセス全体の既定にする。`main.ts` が起動時に一度だけ設定する。
let configuredAllowedOrigins: readonly string[] = [];

/** 明示して許す Origin を、プロセス全体の既定にする（起動時に一度だけ） */
export function configureAllowedOrigins(origins: readonly string[]): void {
  configuredAllowedOrigins = [...origins];
}

export function isAllowedOrigin(
  origin: string | undefined,
  port: number,
  allowedOrigins: readonly string[] = configuredAllowedOrigins,
): boolean {
  if (!origin) return false;
  const actual = origin.toLowerCase();
  if (ALLOWED_HOSTS.some((allowed) => actual === `http://${allowed}:${port}`)) return true;
  return allowedOrigins.some((allowed) => actual === allowed);
}

/** URL を経路と（`?` を含む）問い合わせに分ける */
const splitUrl = (url: string): readonly [string, string] => {
  const index = url.indexOf("?");
  return index === -1 ? [url, ""] : [url.slice(0, index), url.slice(index)];
};

/**
 * 前置きの値を受ける。未設定・空なら `""`（前置き無し）。
 * `/` で始まり英数字・`-`・`_`・`/` だけの形以外（`*`・外の host・`/` で始まらない値）は断る。
 * 末尾の `/` は落とす（`/proxy/musubi-builder/` → `/proxy/musubi-builder`）。
 */
export function parseBasePath(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (value === "") return "";
  const normalized = value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
  if (!BASE_PATH_PATTERN.test(normalized)) {
    throw new StudioConfigError(
      "STUDIO_BASE_PATH は / で始まり、英数字・-・_・/ だけの経路にしてください（例 /proxy/musubi-builder）",
    );
  }
  return normalized;
}

/**
 * 許す Origin の値を受ける。`,` 区切り。未設定・空なら `[]`。
 * `http://127.0.0.1:<port>` か `http://localhost:<port>` の形以外（外の host・`*`・https）は断る。
 */
export function parseAllowedOrigins(raw: string | undefined): readonly string[] {
  const value = raw?.trim() ?? "";
  if (value === "") return [];
  return value.split(",").flatMap((part) => {
    const origin = part.trim().toLowerCase();
    if (origin === "") return [];
    const match = ALLOWED_ORIGIN_PATTERN.exec(origin);
    const port = match?.[2];
    if (match === null || port === undefined || Number(port) > 65535) {
      throw new StudioConfigError(
        "STUDIO_ALLOWED_ORIGINS は http://127.0.0.1:<port> か http://localhost:<port> の形にしてください（外の host・*・https は受けられません）",
      );
    }
    return [origin];
  });
}

/**
 * 前置きで始まる要求だけ、前置きを外して今の経路にする。
 * 前置きの無い要求はそのまま返す（直接 `127.0.0.1:<port>` で開く使い方を壊さない）。
 * 前置きと同じで後に続かない要求（`/proxy/name`）は `/` にする。
 */
export function stripBasePath(url: string, basePath: string): string {
  if (basePath === "") return url;
  const [path, search] = splitUrl(url);
  if (path === basePath) return `/${search}`;
  if (path.startsWith(`${basePath}/`)) return `${path.slice(basePath.length)}${search}`;
  return url;
}

/**
 * 前置きそのもの（末尾の `/` 無し）への GET/HEAD を、末尾の `/` つきへ移す。
 * 移さないと、画面の相対の参照が 1 つ上の階層を指してしまう。移す先が無ければ `null`。
 */
export function basePathRedirect(method: string, url: string, basePath: string): string | null {
  if (basePath === "") return null;
  if (method !== "GET" && method !== "HEAD") return null;
  const [path, search] = splitUrl(url);
  if (path !== basePath) return null;
  return `${basePath}/${search}`;
}

export function tokenMatches(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function pathname(url: string): string {
  return url.split("?")[0] ?? "/";
}

export function guardRequest(method: string, url: string, headers: IncomingHttpHeaders, context: GuardContext): GuardFailure | null {
  if (!isAllowedHost(headerValue(headers, "host"), context.port)) return 421;

  const path = pathname(url);
  if (path === "/api" || path.startsWith(API_PREFIX)) {
    if (!tokenMatches(context.token, headerValue(headers, TOKEN_HEADER))) return 403;
  }

  if (method === "POST" && !isAllowedOrigin(headerValue(headers, "origin"), context.port, context.allowedOrigins)) return 403;

  return null;
}
