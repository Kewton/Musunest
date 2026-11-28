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
   * 省略したときは、`port` のサーバーが `registerAllowedOrigins` で登録した値を読む（`routes.ts` は
   * 合言葉とポートしか渡さないため、そのポートのサーバーの許可がそのまま効くようにする）。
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

// 明示して許した Origin を、**サーバー（listen しているポート）ごと**に持つ。`routes.ts` は
// 合言葉とポートだけで守りの文脈を作る（この Issue の対象ファイルの外）ため、port からその
// サーバーの値を引けるようにする。プロセス全体で 1 つにすると、同じプロセスで 2 つ目の
// サーバーを作ったときに 1 つ目の許可が上書きされる（#994 のレビューで実測）。
const allowedOriginsByPort = new Map<number, readonly string[]>();

/** あるポートのサーバーが明示して許す Origin を覚える（合成の境界が、実際の listen ポートで呼ぶ） */
export function registerAllowedOrigins(port: number, origins: readonly string[]): void {
  allowedOriginsByPort.set(port, [...origins]);
}

/** 覚えた許可を捨てる（試験の後始末） */
export function resetAllowedOrigins(): void {
  allowedOriginsByPort.clear();
}

/** そのポートのサーバーが明示して許した Origin（無ければ空） */
export function allowedOriginsForPort(port: number): readonly string[] {
  return allowedOriginsByPort.get(port) ?? [];
}

export function isAllowedOrigin(
  origin: string | undefined,
  port: number,
  allowedOrigins: readonly string[] = allowedOriginsForPort(port),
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
 *
 * **既存の経路と衝突する値も断る**（#994 のレビュー）。前置きの先頭の区切りが `api`・`assets`
 * だと、前置きを外した結果が直接の `/api/…`・`/assets/…` と同じ名前になり、直接の経路が壊れる
 * （`/api` を設定すると合言葉の検査より先に `/api` が 302 になる）。`/apix`・`/assetsx` のような
 * 別名は衝突しないので許す。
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
  const firstSegment = normalized.slice(1).split("/")[0] ?? "";
  if (firstSegment === "api" || firstSegment === "assets") {
    throw new StudioConfigError(
      `STUDIO_BASE_PATH に /${firstSegment} は使えません（直接の /${firstSegment}/… の経路と衝突します。例 /proxy/musubi-builder）`,
    );
  }
  return normalized;
}

/**
 * 許す Origin の値を受ける。`,` 区切り。**設定全体が未設定・空のときだけ**追加なし（`[]`）。
 * 各項目は `http://127.0.0.1:<port>` か `http://localhost:<port>` の形だけを受け、ポートは
 * `1..65535` に限る（`:0` は断る）。非空の値の中の空項目（`,` だけ・`a,,b`）も断る。
 *
 * 受理した値は `URL.origin` へ正規化して重複を除く。`:06030` は `:6030` に、`:80` はポート
 * 省略形（`http://127.0.0.1`）になり、ブラウザが送る Origin と一致する。
 */
export function parseAllowedOrigins(raw: string | undefined): readonly string[] {
  const value = raw?.trim() ?? "";
  if (value === "") return [];
  const origins: string[] = [];
  for (const part of value.split(",")) {
    const origin = part.trim().toLowerCase();
    if (origin === "") {
      throw new StudioConfigError(
        "STUDIO_ALLOWED_ORIGINS に空の項目があります（`,` だけで区切らないでください）",
      );
    }
    const match = ALLOWED_ORIGIN_PATTERN.exec(origin);
    const port = match?.[2];
    if (match === null || port === undefined || Number(port) < 1 || Number(port) > 65535) {
      throw new StudioConfigError(
        "STUDIO_ALLOWED_ORIGINS は http://127.0.0.1:<port> か http://localhost:<port> の形にしてください（外の host・*・https・:0 は受けられません）",
      );
    }
    const normalized = new URL(origin).origin;
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  return origins;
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
