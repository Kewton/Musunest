import { describe, expect, it } from "vitest";
import {
  basePathRedirect,
  guardRequest,
  isAllowedHost,
  isAllowedOrigin,
  parseAllowedOrigins,
  parseBasePath,
  stripBasePath,
  StudioConfigError,
  tokenMatches,
} from "./guard.js";

const PORT = 4318;
const TOKEN = "correct-token";

describe("isAllowedHost", () => {
  it("127.0.0.1 と localhost の当該ポートだけを通す", () => {
    expect(isAllowedHost(`127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(isAllowedHost(`localhost:${PORT}`, PORT)).toBe(true);
  });

  it("別のホスト・別のポート・IPv6・Host 無しは通さない", () => {
    expect(isAllowedHost(`127.0.0.1:${PORT + 1}`, PORT)).toBe(false);
    expect(isAllowedHost("evil.example", PORT)).toBe(false);
    expect(isAllowedHost(`[::1]:${PORT}`, PORT)).toBe(false);
    expect(isAllowedHost(undefined, PORT)).toBe(false);
  });
});

describe("isAllowedOrigin", () => {
  it("同じオリジンだけを通す", () => {
    expect(isAllowedOrigin(`http://127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(isAllowedOrigin(`http://localhost:${PORT}`, PORT)).toBe(true);
    expect(isAllowedOrigin(`http://127.0.0.1:${PORT + 1}`, PORT)).toBe(false);
    expect(isAllowedOrigin("https://evil.example", PORT)).toBe(false);
    expect(isAllowedOrigin(undefined, PORT)).toBe(false);
  });

  it("明示して許した Origin を、今の 2 つに加えて通す", () => {
    expect(isAllowedOrigin("http://127.0.0.1:60301", PORT, ["http://127.0.0.1:60301"])).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:60302", PORT, ["http://127.0.0.1:60301"])).toBe(false);
    expect(isAllowedOrigin("http://localhost:60301", PORT, ["http://127.0.0.1:60301"])).toBe(false);
    expect(
      isAllowedOrigin("http://localhost:60301", PORT, ["http://127.0.0.1:60301", "http://localhost:60301"]),
    ).toBe(true);
    expect(isAllowedOrigin(`http://127.0.0.1:${PORT}`, PORT, [])).toBe(true);
  });
});

describe("tokenMatches", () => {
  it("一致・不一致・長さ違い・空を区別する", () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN, "wrong-token")).toBe(false);
    expect(tokenMatches(TOKEN, "short")).toBe(false);
    expect(tokenMatches(TOKEN, undefined)).toBe(false);
  });
});

describe("guardRequest", () => {
  const host = `127.0.0.1:${PORT}`;

  it("Host が違えば、静的ファイル・HTML・API のどれも 421", () => {
    expect(guardRequest("GET", "/", { host: "evil.example" }, { token: TOKEN, port: PORT })).toBe(421);
    expect(guardRequest("GET", "/app.js", { host: "evil.example" }, { token: TOKEN, port: PORT })).toBe(421);
    expect(guardRequest("GET", "/api/health", { host: "evil.example", "x-studio-token": TOKEN }, { token: TOKEN, port: PORT })).toBe(421);
  });

  it("合言葉の無い・違う /api/ は 403", () => {
    expect(guardRequest("GET", "/api/health", { host }, { token: TOKEN, port: PORT })).toBe(403);
    expect(guardRequest("GET", "/api/health", { host, "x-studio-token": "wrong" }, { token: TOKEN, port: PORT })).toBe(403);
    expect(guardRequest("GET", "/api/health", { host, "x-studio-token": TOKEN }, { token: TOKEN, port: PORT })).toBeNull();
  });

  it("/api/ の外の GET は合言葉を要らない", () => {
    expect(guardRequest("GET", "/", { host }, { token: TOKEN, port: PORT })).toBeNull();
  });

  it("Origin の違う POST・Origin の無い POST は 403", () => {
    const headers = { host, "x-studio-token": TOKEN };
    expect(guardRequest("POST", "/api/health", headers, { token: TOKEN, port: PORT })).toBe(403);
    expect(guardRequest("POST", "/api/health", { ...headers, origin: "https://evil.example" }, { token: TOKEN, port: PORT })).toBe(403);
    expect(guardRequest("POST", "/api/health", { ...headers, origin: `http://127.0.0.1:${PORT}` }, { token: TOKEN, port: PORT })).toBeNull();
  });

  it("明示して許した Origin の POST は通し、それ以外は今までどおり 403", () => {
    const headers = { host, "x-studio-token": TOKEN };
    const context = { token: TOKEN, port: PORT, allowedOrigins: ["http://127.0.0.1:60301"] };
    expect(guardRequest("POST", "/api/health", { ...headers, origin: "http://127.0.0.1:60301" }, context)).toBeNull();
    expect(guardRequest("POST", "/api/health", { ...headers, origin: "http://127.0.0.1:60302" }, context)).toBe(403);
    expect(guardRequest("POST", "/api/health", headers, context)).toBe(403);
  });
});

describe("parseBasePath", () => {
  it("未設定・空は前置き無し", () => {
    expect(parseBasePath(undefined)).toBe("");
    expect(parseBasePath("")).toBe("");
    expect(parseBasePath("   ")).toBe("");
  });

  it("/ で始まる経路を受け、末尾の / は落とす", () => {
    expect(parseBasePath("/proxy/musubi-builder")).toBe("/proxy/musubi-builder");
    expect(parseBasePath("/proxy/musubi-builder/")).toBe("/proxy/musubi-builder");
    expect(parseBasePath("/p")).toBe("/p");
  });

  it("形の違う値（*・外の host・/ で始まらない・// など）は断る", () => {
    expect(() => parseBasePath("*")).toThrow(StudioConfigError);
    expect(() => parseBasePath("http://127.0.0.1:60301/proxy")).toThrow(StudioConfigError);
    expect(() => parseBasePath("proxy/musubi-builder")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/proxy//musubi-builder")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/proxy/musubi builder")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/proxy/musubi-builder?x=1")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/")).toThrow(StudioConfigError);
  });

  it("既存の経路と衝突する /api・/assets（とその配下）は断る", () => {
    expect(() => parseBasePath("/api")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/api/")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/api/jobs")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/assets")).toThrow(StudioConfigError);
    expect(() => parseBasePath("/assets/index-x.js")).toThrow(StudioConfigError);
  });

  it("衝突しない別名（/apix・/assetsx・/api-docs）は通す", () => {
    expect(parseBasePath("/apix")).toBe("/apix");
    expect(parseBasePath("/assetsx")).toBe("/assetsx");
    expect(parseBasePath("/api-docs")).toBe("/api-docs");
  });
});

describe("parseAllowedOrigins", () => {
  it("未設定・空は許可無し", () => {
    expect(parseAllowedOrigins(undefined)).toEqual([]);
    expect(parseAllowedOrigins("")).toEqual([]);
    expect(parseAllowedOrigins("   ")).toEqual([]);
  });

  it("127.0.0.1 と localhost の http の形を受け、`,` で並べられる", () => {
    expect(parseAllowedOrigins("http://127.0.0.1:60301")).toEqual(["http://127.0.0.1:60301"]);
    expect(parseAllowedOrigins("http://127.0.0.1:60301, http://localhost:60302")).toEqual([
      "http://127.0.0.1:60301",
      "http://localhost:60302",
    ]);
  });

  it("形の違う値（*・外の host・https・port の外）は断る", () => {
    expect(() => parseAllowedOrigins("*")).toThrow(StudioConfigError);
    expect(() => parseAllowedOrigins("https://evil.example")).toThrow(StudioConfigError);
    expect(() => parseAllowedOrigins("http://evil.example:60301")).toThrow(StudioConfigError);
    expect(() => parseAllowedOrigins("http://127.0.0.1:70000")).toThrow(StudioConfigError);
    expect(() => parseAllowedOrigins("http://127.0.0.1")).toThrow(StudioConfigError);
  });

  it("非空の値の中の空項目（`,` だけ・a,,b）と :0 は断る", () => {
    expect(() => parseAllowedOrigins(",")).toThrow(StudioConfigError);
    expect(() => parseAllowedOrigins("http://127.0.0.1:60301,,http://localhost:60302")).toThrow(StudioConfigError);
    expect(() => parseAllowedOrigins("http://127.0.0.1:60301,")).toThrow(StudioConfigError);
    expect(() => parseAllowedOrigins("http://127.0.0.1:0")).toThrow(StudioConfigError);
  });

  it("受理値は URL.origin へ正規化し、重複を除く（ブラウザの Origin と一致する）", () => {
    expect(parseAllowedOrigins("http://127.0.0.1:06030")).toEqual(["http://127.0.0.1:6030"]);
    expect(parseAllowedOrigins("http://127.0.0.1:80")).toEqual(["http://127.0.0.1"]);
    expect(parseAllowedOrigins("HTTP://LOCALHOST:60301")).toEqual(["http://localhost:60301"]);
    expect(parseAllowedOrigins("http://127.0.0.1:6030, http://127.0.0.1:06030")).toEqual([
      "http://127.0.0.1:6030",
    ]);
  });
});

describe("stripBasePath", () => {
  it("前置きで始まる要求だけ外す。問い合わせは残す", () => {
    expect(stripBasePath("/proxy/musubi-builder/", "/proxy/musubi-builder")).toBe("/");
    expect(stripBasePath("/proxy/musubi-builder/assets/a.js", "/proxy/musubi-builder")).toBe("/assets/a.js");
    expect(stripBasePath("/proxy/musubi-builder/api/health?x=1", "/proxy/musubi-builder")).toBe("/api/health?x=1");
    expect(stripBasePath("/proxy/musubi-builder", "/proxy/musubi-builder")).toBe("/");
  });

  it("前置きの無い要求と、前置きに似た別の経路はそのまま", () => {
    expect(stripBasePath("/", "/proxy/musubi-builder")).toBe("/");
    expect(stripBasePath("/api/health", "/proxy/musubi-builder")).toBe("/api/health");
    expect(stripBasePath("/proxy/musubi-builder2/x", "/proxy/musubi-builder")).toBe("/proxy/musubi-builder2/x");
  });

  it("前置きが無ければ何もしない", () => {
    expect(stripBasePath("/api/health", "")).toBe("/api/health");
  });
});

describe("basePathRedirect", () => {
  it("前置きそのものへの GET・HEAD を末尾の / つきへ移す", () => {
    expect(basePathRedirect("GET", "/proxy/musubi-builder", "/proxy/musubi-builder")).toBe("/proxy/musubi-builder/");
    expect(basePathRedirect("HEAD", "/proxy/musubi-builder?x=1", "/proxy/musubi-builder")).toBe("/proxy/musubi-builder/?x=1");
  });

  it("末尾の / つき・前置きの外・GET/HEAD 以外・前置き無しは移さない", () => {
    expect(basePathRedirect("GET", "/proxy/musubi-builder/", "/proxy/musubi-builder")).toBeNull();
    expect(basePathRedirect("GET", "/api/health", "/proxy/musubi-builder")).toBeNull();
    expect(basePathRedirect("POST", "/proxy/musubi-builder", "/proxy/musubi-builder")).toBeNull();
    expect(basePathRedirect("GET", "/proxy/musubi-builder", "")).toBeNull();
  });
});
