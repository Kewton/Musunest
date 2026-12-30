// P3 の洗い出し（plan/surface.ts）の unit テスト（04-plan-agent.md §3 P3・§5・U-P2）。
//
// **偽物の LLM で回す。実 API は呼ばない。** ここで固定したいのは 4 つ。
//   1. 規則とデータを分け、データは要件の一覧だけ・JSON Schema を付ける
//   2. 制約 ID の無い「書けない」は断る（#332 と同じ裏付け）
//   3. 文書に無い制約 ID を使った「書けない」も断る
//   4. 代わりの案（alternative）が無い「書けない」は形で断る
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { JobBudget } from "../budget.js";
import { CallGateway } from "../call.js";
import { maxOutputTokensForEffort } from "../limits.js";
import { ENVELOPE_SCHEMA, envelopeStageFor } from "../schema-envelope.js";
import { COMMON_RULES, PREVIOUS_RESPONSE_DATA_NAME, SHAPE_PROBLEMS_DATA_NAME, serializeJson, type ShapeRejection } from "../stages/prompt.js";
import type { LlmClient, LlmStructuredRequest, LlmStructuredResponse, LlmToolResponse } from "../llm.js";
import {
  REQUIREMENT_LIST,
  SAMPLE_DOCUMENTS,
  createRecordingClient,
  makeGateway,
} from "../stages/__tests__/prompt.js";
import { CATALOG_FACETS } from "./catalog.js";
import { SURFACE_DIFF_SCHEMA_NAME, SURFACE_RELATIONS, SURFACE_RULES, SURFACE_SCHEMA, SURFACE_SCHEMA_NAME, SURFACE_SHOWN_ID_SOURCES, buildSurfaceDiffSchema, checkSurfaceOutput, checkSurfaceTargets, runSurface, surfaceDuplicatedAmbiguityIdsOf, surfaceIdReuseOf, surfaceReusedAmbiguityIdsOf, type PlanSurface, type SurfaceCatalogData, type SurfaceContext, type SurfaceIdReuseRejection, type SurfaceInput, type SurfaceShownIdSource, type SurfaceShownIssueIds, type SurfaceTargetAttempt } from "./surface.js";

/** 正しい応答（未解決の事項 1 件・書けないこと 1 件） */
const SURFACE_OUTPUT = {
  ambiguities: [
    { id: "OI-1", requirementId: "R-1", text: "誰の分を数えるか", critical: true, relation: "new", answerId: null },
  ],
  unwritable: [
    {
      id: "U-1",
      requirementId: "R-2",
      part: "アプリ自体の名前",
      constraintIds: ["アプリの名前・説明"],
      reason: "宣言に欄が無い",
      alternative: "題名を画面の見出しとして置く",
    },
  ],
};

function run(output: unknown) {
  // 形が合わない応答は 1 回だけやり直すので、記録は 2 つ用意する
  const recorded = [
    { kind: "structured" as const, output, usage: undefined },
    { kind: "structured" as const, output, usage: undefined },
  ];
  const recording = createRecordingClient(recorded);
  return {
    recording,
    outcome: runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    }),
  };
}

const sha256OfJson = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface SurfaceScriptStep {
  readonly output?: unknown;
  readonly failWith?: Error;
}

function scriptedSurfaceClient(steps: readonly SurfaceScriptStep[]): {
  readonly client: LlmClient;
  readonly requests: LlmStructuredRequest[];
} {
  const requests: LlmStructuredRequest[] = [];
  let index = 0;
  const client: LlmClient = {
    async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
      requests.push(request);
      const step = steps[index];
      index += 1;
      if (step === undefined) throw new Error("台本が尽きました");
      if (step.failWith !== undefined) throw step.failWith;
      return { output: step.output as T, usage: undefined };
    },
    async callWithTools(): Promise<LlmToolResponse> {
      throw new Error("使わない");
    },
  };
  return { client, requests };
}

const malformedError = (): Error => Object.assign(new Error("形の誤り"), { kind: "malformed" });
const httpError = (status: number): Error => Object.assign(new Error("HTTP の誤り"), { kind: "http", status });

/** `<data name="…">…</data>` の中身を取り出す */
function listDataBlockOf(input: string, name: string): string {
  return input.split(`<data name="${name}">`)[1]?.split("</data>")[0] ?? "";
}

function runListCheck(outputs: readonly unknown[], options: Partial<SurfaceInput> = {}) {
  const recording = createRecordingClient(
    outputs.map((output) => ({ kind: "structured" as const, output, usage: undefined })),
  );
  const gateway = makeGateway(recording.client, { maxAttempts: 1 });
  const shapeRejections: ShapeRejection[] = [];
  const targetAttempts: SurfaceTargetAttempt[] = [];
  const outcome = runSurface({
    list: REQUIREMENT_LIST,
    documents: SAMPLE_DOCUMENTS,
    gateway,
    checkListRequirementIds: true,
    onShapeRejected: (rejection) => shapeRejections.push(rejection),
    onTargetAttempt: (attempt) => targetAttempts.push(attempt),
    ...options,
  });
  return { recording, gateway, shapeRejections, targetAttempts, outcome };
}

describe("P3 の洗い出しが送る要求を観測する（04 §2.2）", () => {
  it("規則とデータが別で、データは要件の一覧だけ・JSON Schema が付く", async () => {
    const { recording, outcome } = run(SURFACE_OUTPUT);
    const result = await outcome;
    expect(result.ok).toBe(true);
    const request = recording.structured[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    expect(request.schemaName).toBe(SURFACE_SCHEMA_NAME);
    expect(request.input).toContain("要件の一覧");
    expect(request.instructions).not.toContain("要件の一覧");
    expect(request.documents).toEqual(SAMPLE_DOCUMENTS.map((document) => `${document.name}\n${document.text}`));
    // データは要件の一覧ただ 1 つ（原文は渡さない。04 §2.2）
    expect(request.input.match(/<data name=/g)).toHaveLength(1);
  });

  it("出力の上限は、自分の段（surface）の値になる（02 §1.5・Issue #399）", async () => {
    const { recording, outcome } = run(SURFACE_OUTPUT);
    await outcome;
    expect(recording.structured[0]?.maxOutputTokens).toBe(maxOutputTokensForEffort("high", "surface"));
  });
});

// ── Issue #419：目録の点検の結果をデータに渡す ─────────────────────────

describe("目録の点検の結果をデータに渡す（04 §3 P3・Issue #419）", () => {
  /** 目録の点検の結果（3 つの欄。値と理由はコードの定数） */
  const CATALOG: SurfaceCatalogData = {
    targets: [{ requirementId: "R-1", facetId: "period", status: "開いている" }],
    openIssues: [
      {
        id: "OI:catalog:R-1:period",
        requirementId: "R-1",
        facetId: "period",
        text: "要件 R-1「タスクを記録できる」について：対象にする期間（いつからいつまでか）",
      },
    ],
    defaults: [
      {
        issueId: "OI:catalog:R-1:current-period",
        requirementId: "R-1",
        facetId: "current-period",
        value: "今の期間を含む",
        reason: "語彙は、期間の条件（within）を書かなければ期間で絞らず、今の期間を含む（語彙の意味 §within）",
      },
    ],
  };

  it("3 つの欄が、別々のデータ（<data name=>）として入る", async () => {
    const recorded = [
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
    ];
    const recording = createRecordingClient(recorded);
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      catalog: CATALOG,
    });
    expect(outcome.ok).toBe(true);
    const request = recording.structured[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    // 要件の一覧 + 3 つの欄で、データは 4 つ
    expect(request.input.match(/<data name=/g)).toHaveLength(4);
    expect(request.input).toContain('<data name="要件の一覧">');
    expect(request.input).toContain('<data name="目録が点検した対象">');
    expect(request.input).toContain('<data name="開いている事項">');
    expect(request.input).toContain('<data name="仮に適用した既定">');
    // 規則の側には、データの名前が入らない（規則とデータを分ける）
    expect(request.instructions).not.toContain("仮に適用した既定");
  });

  it("規則の文に「目録に無いもの」の一律の文が無く、挙げない条件と挙げる条件がある", () => {
    const text = SURFACE_RULES.join("\n");
    // 一律の文（置き換える前の規則）が無い
    expect(text).not.toContain("目録に無いもの");
    // 挙げない条件：同じ要件の同じ決めどころを、開いた事項か仮に適用した既定が覆う
    expect(text).toContain("同じ要件の同じ決めどころ");
    expect(text).toContain("開いている事項");
    expect(text).toContain("仮に適用した既定");
    // 挙げる条件：対象違い・判定不明・矛盾・重大・明示と既定の衝突・書けないこと
    expect(text).toContain("対象の要件が違う");
    expect(text).toContain("判定不明");
    expect(text).toContain("当てはまらない");
    expect(text).toContain("矛盾");
    expect(text).toContain("重大");
    expect(text).toContain("明示");
    expect(text).toContain("書けない");
  });
});

describe("P3 の形の確認", () => {
  it("正しい応答は固定できる", () => {
    const checked = checkSurfaceOutput(SURFACE_OUTPUT);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.ambiguities).toHaveLength(1);
    expect(checked.value.unwritable[0]?.alternative).toBe("題名を画面の見出しとして置く");
  });

  it("代わりの案が無ければ、欄つきで断る（U-P2）", () => {
    const bad = checkSurfaceOutput({
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-2", part: "部分", constraintIds: ["記録"], reason: "理由" },
      ],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.problems.map((problem) => problem.field)).toContain("unwritable[0].alternative");
  });
});

describe("P3 の書けないことの裏付け（04 §3 P3・#332）", () => {
  it("制約 ID の無い書けないことは断る（やり直しても通らなければ unmet）", async () => {
    const output = {
      ambiguities: [],
      unwritable: [
        {
          id: "U-1",
          requirementId: "R-2",
          part: "部分",
          constraintIds: [],
          reason: "理由",
          alternative: "代わり",
        },
      ],
    };
    const { outcome } = run(output);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.problems.some((problem) => problem.field === "unwritable[0].constraintIds")).toBe(true);
    // 分類（コード）も残る（Issue #397）
    expect(result.failure.problems[0]?.code).toBe("constraint-id-missing");
  });

  it("文書に無い制約 ID を使った書けないことも断る", async () => {
    const output = {
      ambiguities: [],
      unwritable: [
        {
          id: "U-1",
          requirementId: "R-2",
          part: "部分",
          constraintIds: ["文書に無い ID"],
          reason: "理由",
          alternative: "代わり",
        },
      ],
    };
    const { outcome } = run(output);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.problems.some((problem) => problem.message.includes("文書に無い制約 ID"))).toBe(true);
    // 分類（コード）も残る（Issue #397）
    expect(result.failure.problems[0]?.code).toBe("constraint-id-unknown");
  });

  it("目印の制約 ID でも、message に値が出ず、field が添字を持つ（Issue #445）", async () => {
    const mark = "MARKER445";
    const output = {
      ambiguities: [],
      unwritable: [
        {
          id: "U-1",
          requirementId: "R-1",
          part: "部分",
          constraintIds: [`未知-${mark}`],
          reason: "理由",
          alternative: "代わり",
        },
      ],
    };
    const result = await run(output).outcome;
    expect(result.ok).toBe(false);
    if (result.ok || result.failure.kind !== "unmet") return;
    expect(result.failure.problems.some((problem) => problem.code === "constraint-id-unknown")).toBe(true);
    expect(result.failure.problems[0]?.field).toBe("unwritable[0].constraintIds");
    expect(JSON.stringify(result.failure.problems)).not.toContain(mark);
  });

  it("文書にある制約 ID（契約の R-… と語彙の ### 見出し）なら通す", async () => {
    const output = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["R-2"], reason: "理由", alternative: "代わり" },
        { id: "U-2", requirementId: "R-2", part: "部分", constraintIds: ["合計"], reason: "理由", alternative: "代わり" },
      ],
    };
    const { outcome } = run(output);
    const result = await outcome;
    expect(result.ok).toBe(true);
  });
});

// ── 計測で断られた形が通り、門は緩めない（Issue #398）──────────────────

describe("計測で断られた形が通り、門は緩めない（Issue #398）", () => {
  it("実物の ID と記号つきの見出しが通る", async () => {
    const output = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["R-VOCAB-01"], reason: "理由", alternative: "代わり" },
        { id: "U-2", requirementId: "R-1", part: "部分", constraintIds: ["R-TYPE-07"], reason: "理由", alternative: "代わり" },
        { id: "U-3", requirementId: "R-1", part: "部分", constraintIds: ["R-NAME-10"], reason: "理由", alternative: "代わり" },
        { id: "U-4", requirementId: "R-1", part: "部分", constraintIds: ["### computed"], reason: "理由", alternative: "代わり" },
        { id: "U-5", requirementId: "R-1", part: "部分", constraintIds: ["### 宣言の全体"], reason: "理由", alternative: "代わり" },
      ],
    };
    const { outcome } = run(output);
    const result = await outcome;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 申告に残す ID も正規化後である（Issue #398）
    expect(result.value.unwritable[0]?.constraintIds).toEqual(["R-VOCAB-01"]);
    expect(result.value.unwritable[3]?.constraintIds).toEqual(["computed"]);
    expect(result.value.unwritable[4]?.constraintIds).toEqual(["宣言の全体"]);
  });

  it("文書に無い ID と、正規化しても知らない ID は今までどおり断る", async () => {
    for (const id of ["R-999", "### ### computed", "#### nope", "`computed", "computed`"]) {
      const output = {
        ambiguities: [],
        unwritable: [
          { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: [id], reason: "理由", alternative: "代わり" },
        ],
      };
      const result = await run(output).outcome;
      expect(result.ok, id).toBe(false);
      if (result.ok || result.failure.kind !== "unmet") continue;
      expect(result.failure.problems[0]?.code, id).toBe("constraint-id-unknown");
    }
  });

  it("規則の文と断る文言に、記号つき（### ）の例が無い", async () => {
    for (const rule of SURFACE_RULES) expect(rule).not.toContain("### ");
    const output = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: [], reason: "理由", alternative: "代わり" },
      ],
    };
    const result = await run(output).outcome;
    expect(result.ok).toBe(false);
    if (result.ok || result.failure.kind !== "unmet") return;
    for (const problem of result.failure.problems) expect(problem.message).not.toContain("### ");
  });
});

// ── Issue #434：差分の洗い出しに、参照用の文脈を別のデータとして渡す ───────────

describe("差分の洗い出しに、参照用の文脈を別のデータとして渡す（04 §3 P3・Issue #434）", () => {
  /** `<data name="…">…</data>` の中身を取り出す（データの欄ごとに確かめる） */
  const dataBlockOf = (input: string, name: string): string =>
    input.split(`<data name="${name}">`)[1]?.split("</data>")[0] ?? "";

  /** 点検の対象（差分だけ。位置は 0〜0） */
  const DIFF_LIST = {
    requirements: [
      {
        id: "R:A:Q1-1",
        text: "確定した要件の文: 全員で数える\n参考の文脈: 問い Q1-1: 誰の分を数えるか 未解決の事項 OI-1: 誰の分を数えるか",
        quote: "全員で数える",
        position: { start: 0, end: 0 },
      },
    ],
    decisions: [],
    unresolved: [],
  };

  /** 目録の点検の結果（仮適用。3 つの欄の形は既存のまま） */
  const CATALOG: SurfaceCatalogData = {
    targets: [{ requirementId: "R:A:Q1-1", facetId: "period", status: "開いている" }],
    openIssues: [
      {
        id: "OI:catalog:R:A:Q1-1:period",
        requirementId: "R:A:Q1-1",
        facetId: "period",
        text: "要件 R:A:Q1-1 について：対象にする期間（いつからいつまでか）",
      },
    ],
    defaults: [],
  };

  /** 参照用の文脈（点検時点の全要件・既存の決定・了承除外・関係する問いと答え） */
  const CONTEXT: SurfaceContext = {
    requirements: [
      { id: "R-1", text: "タスクを記録できる", origin: "S-1" },
      { id: "R-2", text: "件数を合計できる", origin: "S-2" },
      { id: "R:A:Q1-1", text: "確定した要件の文: 全員で数える", origin: "A:Q1-1" },
    ],
    decisions: [
      {
        id: "D-1",
        subject: "既定で決めた",
        value: "記録の形は 1 行とした",
        reason: "Plan が既定で決めた（確認の画面で直せる）",
      },
    ],
    acceptedUnwritable: [
      {
        part_id: "P:U-0",
        alternative_id: "R:alt:U-0",
        basis: { doc_version: "v1", location: "部分", constraint_id: "記録" },
      },
    ],
    questionsAndAnswers: [
      { questionId: "Q1-1", question: "誰の分を数えるか", answerId: "A:Q1-1", answer: "全員で数える" },
    ],
  };

  /** 1 回まわして、送った要求と結果を返す */
  function runWith(options: { catalog?: SurfaceCatalogData; context?: SurfaceContext }) {
    const recorded = [
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
    ];
    const recording = createRecordingClient(recorded);
    const outcome = runSurface({
      list: DIFF_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      ...options,
    });
    return { recording, outcome };
  }

  it("参照用の文脈を渡すと、全要件・既存の決定・了承除外・関係する問いと答えが別々のデータとして入り、点検の対象は差分だけである", async () => {
    const { recording, outcome } = runWith({ catalog: CATALOG, context: CONTEXT });
    const result = await outcome;
    expect(result.ok).toBe(true);
    const request = recording.structured[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    // 要件の一覧 + 目録の 3 つ + 文脈の 4 つ = 8 つ
    expect(request.input.match(/<data name=/g)).toHaveLength(8);
    expect(request.input).toContain('<data name="点検時点の全要件">');
    expect(request.input).toContain('<data name="既存の決定">');
    expect(request.input).toContain('<data name="了承除外">');
    expect(request.input).toContain('<data name="関係する問いと答え">');
    // 点検の対象（要件の一覧）は、差分の R:A:Q1-1 だけである
    const target = dataBlockOf(request.input, "要件の一覧");
    expect(target).toContain("R:A:Q1-1");
    expect(target).not.toContain("R-1");
    expect(target).not.toContain("R-2");
    // 文脈には、全要件・既存の決定・了承除外・関係する問いと答えが入る
    expect(dataBlockOf(request.input, "点検時点の全要件")).toContain("R-2");
    expect(dataBlockOf(request.input, "既存の決定")).toContain("D-1");
    expect(dataBlockOf(request.input, "了承除外")).toContain("R:alt:U-0");
    expect(dataBlockOf(request.input, "関係する問いと答え")).toContain("A:Q1-1");
    // 代わりの案の採否・合否の目印の文字列は、文脈に入らない
    const contextText = ["点検時点の全要件", "既存の決定", "了承除外", "関係する問いと答え"]
      .map((name) => dataBlockOf(request.input, name))
      .join("\n");
    for (const marker of ["受理", "棄却", "合否", "採否", "accepted", "rejected"]) {
      expect(contextText).not.toContain(marker);
    }
    // 規則の側には、データの名前が入らない（規則とデータを分ける）
    expect(request.instructions).not.toContain("点検時点の全要件");
  });

  it("参照用の文脈を渡さなければ、要求のデータの数は既存のままである", async () => {
    const { recording, outcome } = runWith({ catalog: CATALOG });
    const result = await outcome;
    expect(result.ok).toBe(true);
    const request = recording.structured[0];
    if (request === undefined) return;
    // 要件の一覧 + 目録の 3 つ = 4 つ（文脈の分は増えない）
    expect(request.input.match(/<data name=/g)).toHaveLength(4);
    expect(request.input).not.toContain("点検時点の全要件");
    expect(request.input).not.toContain("関係する問いと答え");
  });
});

// ── Issue #434：応答が指す要件 ID を、点検の対象（その往復の差分）へ照合する ──────

describe("応答が指す要件 ID を、点検の対象（その往復の差分）へ照合する（04 §3 P3・Issue #434）", () => {
  /** 正しい応答を、形の検査を通した `PlanSurface` にする */
  function parsed(): PlanSurface {
    const checked = checkSurfaceOutput(SURFACE_OUTPUT);
    if (!checked.ok) throw new Error("題材の応答が不正です");
    return checked.value;
  }

  it("点検の対象の内側を指す応答は、断らない", () => {
    const target = checkSurfaceTargets(parsed(), new Set(["R-1", "R-2"]));
    expect(target.problems).toEqual([]);
    expect(target.dropped).toEqual([]);
    expect(target.keptUnwritable).toHaveLength(1);
  });

  it("点検の対象に無い要件を指す応答は、欄つきで断る（重複として除くものが無ければ）", () => {
    const target = checkSurfaceTargets(parsed(), new Set(["R:A:Q1-1"]));
    expect(target.problems).toEqual([
      {
        field: "unwritable[0].requirementId",
        code: "requirement-id-unknown",
        message: "点検の対象（その往復の差分）に無い要件を指している",
      },
      {
        field: "ambiguities[0].requirementId",
        code: "requirement-id-unknown",
        message: "点検の対象（その往復の差分）に無い要件を指している",
      },
    ]);
    expect(target.dropped).toEqual([]);
    expect(target.rejected).toHaveLength(2);
    // 誤りの文に、要件 ID の値を入れない（止まった記録に漏らさない）
    for (const problem of target.problems) {
      expect(problem.message).not.toContain("R-1");
      expect(problem.message).not.toContain("R:A:Q1-1");
    }
  });

  it("対象外の「書けない」の申告を、dropClaim が真を返したときだけ重複として除く（曖昧さは除かない）", () => {
    const target = checkSurfaceTargets(parsed(), new Set(["R:A:Q1-1"]), (claim) => claim.requirementId === "R-2");
    // 申告だけが除かれ、曖昧さは断られる
    expect(target.dropped.map((item) => item.index)).toEqual([0]);
    expect(target.dropped[0]?.claim.requirementId).toBe("R-2");
    expect(target.keptUnwritable).toEqual([]);
    expect(target.rejected.map((ref) => ref.kind)).toEqual(["ambiguity"]);
    expect(target.problems.map((problem) => problem.field)).toEqual(["ambiguities[0].requirementId"]);
  });

  it("dropClaim が偽を返す申告は、重複として除かず断る", () => {
    const target = checkSurfaceTargets(parsed(), new Set(["R:A:Q1-1"]), () => false);
    expect(target.dropped).toEqual([]);
    expect(target.problems.map((problem) => problem.field)).toEqual([
      "unwritable[0].requirementId",
      "ambiguities[0].requirementId",
    ]);
  });
});

// ── Issue #434（D2）：制約 ID の正規化は 1 回だけ ─────────────────────────────

describe("制約 ID の正規化は 1 回だけである（Issue #434・D2）", () => {
  it("接頭辞が 1 つ残る既知 ID は通り、保存する値も 1 回だけ外した形になる", async () => {
    // `### action` と `### ### ### action` の見出しを持つ文書 → 制約集合は `action` と `### action`
    const documents = [{ name: "語彙の意味", text: "### action\n説明。\n### ### ### action\n説明。" }];
    const output = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["### ### action"], reason: "理由", alternative: "代わり" },
      ],
    };
    const recorded = [
      { kind: "structured" as const, output, usage: undefined },
      { kind: "structured" as const, output, usage: undefined },
    ];
    const recording = createRecordingClient(recorded);
    const result = await runSurface({
      list: REQUIREMENT_LIST,
      documents,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 保存する値は、1 回だけ外した `### action`（繰り返し外さない）
    expect(result.value.unwritable[0]?.constraintIds).toEqual(["### action"]);
  });
});

// ── Issue #464：データで見せた事項 ID を使い回した応答を、形の検査で断る ──────────────

describe("データで見せた事項 ID を使い回した応答を、形の検査で断る（04 §3 P3・Issue #464）", () => {
  /** 5 つの提示元すべてに 1 つずつ ID を入れた「見せた ID」（初回・差分・既存の行を兼ねる） */
  const SHOWN: SurfaceShownIssueIds = {
    catalog: ["OI:catalog:R-1:period"],
    defaults: ["OI:catalog:R-1:auto"],
    inherited: ["OI:catalog:R:A:Q1-1:aggregation"],
    decisions: ["OI:catalog:R-1:asked"],
    existing: ["OI:existing:1"],
  };
  /** 提示元ごとの代表 ID */
  const ID_OF_SOURCE: Readonly<Record<SurfaceShownIdSource, string>> = {
    catalog: "OI:catalog:R-1:period",
    defaults: "OI:catalog:R-1:auto",
    inherited: "OI:catalog:R:A:Q1-1:aggregation",
    decisions: "OI:catalog:R-1:asked",
    existing: "OI:existing:1",
  };
  /** 見せた ID を使った応答（未解決の事項 1 件） */
  const reuseOutput = (id: string) => ({
    ambiguities: [{ id, requirementId: "R-1", text: "使い回し", critical: true }],
    unwritable: [],
  });
  /** 見せていない新しい ID の応答 */
  const NEW_OUTPUT = {
    ambiguities: [{ id: "OI:new:1", requirementId: "R-1", text: "新しい事項", critical: true }],
    unwritable: [],
  };

  it("固定の規則に、新しい事項の ID の文が入る", () => {
    const text = SURFACE_RULES.join("\n");
    expect(text).toContain("新しい事項の ID は、データで見せた事項の ID と同じにしない");
    expect(text).toContain("新しい ID");
  });

  it("初回の 2 種・差分の 4 種のどの提示元の ID と一致しても、応答全体を issue-id-reused で断る", () => {
    for (const source of SURFACE_SHOWN_ID_SOURCES) {
      const checked = checkSurfaceOutput(reuseOutput(ID_OF_SOURCE[source]), SHOWN);
      expect(checked.ok, source).toBe(false);
      if (checked.ok) continue;
      expect(
        checked.problems.some(
          (problem) => problem.field === "ambiguities[0].id" && problem.code === "issue-id-reused",
        ),
        source,
      ).toBe(true);
      // 誤りの文に、事項 ID の値を入れない
      for (const problem of checked.problems) expect(problem.message).not.toContain("OI:");
    }
  });

  it("見せていない ID・新しい ID は受理する", () => {
    for (const output of [NEW_OUTPUT, reuseOutput("OI:catalog:R-9:period")]) {
      const checked = checkSurfaceOutput(output, SHOWN);
      expect(checked.ok).toBe(true);
    }
  });

  it("見せた ID を使った応答は、2 回続けば malformed で止まる", async () => {
    const recording = createRecordingClient([
      { kind: "structured" as const, output: reuseOutput("OI:catalog:R-1:period"), usage: undefined },
      { kind: "structured" as const, output: reuseOutput("OI:catalog:R-1:period"), usage: undefined },
    ]);
    const result = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      shownIssueIds: SHOWN,
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.failure.kind !== "malformed") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems.some((problem) => problem.code === "issue-id-reused")).toBe(true);
  });

  it("断ったあとに受理した応答には、制約の検査が掛かる", async () => {
    // 1 回目：使い回しで断る。2 回目：形は正しいが、制約 ID が無い（制約の検査で断る）
    const badConstraint = {
      ambiguities: [],
      unwritable: [{ id: "U-1", requirementId: "R-2", part: "部分", constraintIds: [], reason: "理由", alternative: "代わり" }],
    };
    const recording = createRecordingClient([
      { kind: "structured" as const, output: reuseOutput("OI:catalog:R-1:period"), usage: undefined },
      { kind: "structured" as const, output: badConstraint, usage: undefined },
    ]);
    const result = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      shownIssueIds: SHOWN,
    });
    expect(result.ok).toBe(false);
    if (result.ok || result.failure.kind !== "unmet") return;
    expect(result.failure.problems.some((problem) => problem.code === "constraint-id-missing")).toBe(true);
  });

  it("断った件を、試行ごとに onIdReuse で知らせる（値は入れない）", async () => {
    const rejections: { attempt: number; distinctIds: number; bySource: readonly { source: string; count: number }[] }[] = [];
    const recording = createRecordingClient([
      { kind: "structured" as const, output: reuseOutput("OI:catalog:R-1:period"), usage: undefined },
      { kind: "structured" as const, output: NEW_OUTPUT, usage: undefined },
    ]);
    const result = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      shownIssueIds: SHOWN,
      onIdReuse: (rejection) => rejections.push(rejection),
    });
    expect(result.ok).toBe(true);
    // 1 回目だけ断った（2 回目は受理）
    expect(rejections).toHaveLength(1);
    expect(rejections[0]?.attempt).toBe(1);
    expect(rejections[0]?.distinctIds).toBe(1);
    expect(rejections[0]?.bySource.find((entry) => entry.source === "catalog")?.count).toBe(1);
    expect(rejections[0]?.bySource.find((entry) => entry.source === "defaults")?.count).toBe(0);
    // 値（ID）は渡さない
    expect(JSON.stringify(rejections)).not.toContain("OI:");
  });

  it("同じ ID が複数の提示元に当たるときは、各提示元に数える（合計は異なる数と一致しない）", () => {
    const both = { ...SHOWN, defaults: ["OI:catalog:R-1:period"] };
    const reuse = surfaceIdReuseOf(reuseOutput("OI:catalog:R-1:period"), both);
    expect(reuse.distinctIds).toBe(1);
    expect(reuse.bySource.find((entry) => entry.source === "catalog")?.count).toBe(1);
    expect(reuse.bySource.find((entry) => entry.source === "defaults")?.count).toBe(1);
    // 提示元の合計（2）は、異なる数（1）と一致しない
    expect(reuse.bySource.reduce((total, entry) => total + entry.count, 0)).toBe(2);
  });

  it("提示元 existing の件数も bySource に載る（Issue #887）", () => {
    const reuse = surfaceIdReuseOf(reuseOutput("OI:existing:1"), SHOWN);
    expect(reuse.distinctIds).toBe(1);
    expect(reuse.bySource.find((entry) => entry.source === "existing")?.count).toBe(1);
    // existing は提示元の末尾にある（既存の 4 つの並びを変えない）
    expect(SURFACE_SHOWN_ID_SOURCES.at(-1)).toBe("existing");
  });
});

// ── Issue #887：既存の行の ID をデータで見せ、応答の中の重複を形で断る ──────────────

describe("既存の行の ID をデータで見せ、応答の中の重複を形で断る（04 §3 P3・Issue #887）", () => {
  /** 4 つの提示元が空の「見せた ID」（existing の欄は省く） */
  const SHOWN_EMPTY: SurfaceShownIssueIds = { catalog: [], defaults: [], inherited: [], decisions: [] };

  /** 参照用の文脈（既存の決定 1 つ。塊の位置を見るために使う） */
  const CONTEXT: SurfaceContext = {
    requirements: [{ id: "R-1", text: "タスクを記録できる", origin: "S-1" }],
    decisions: [{ id: "D-1", subject: "既定で決めた", value: "1 行", reason: "既定" }],
    acceptedUnwritable: [],
    questionsAndAnswers: [],
  };

  /** 1 回まわして、送った要求を返す */
  async function inputOf(shown?: SurfaceShownIssueIds): Promise<{ readonly input: string; readonly ok: boolean }> {
    const recording = createRecordingClient([
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
    ]);
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      catalog: {
        targets: [],
        openIssues: [],
        defaults: [],
      },
      context: CONTEXT,
      ...(shown === undefined ? {} : { shownIssueIds: shown }),
    });
    return { input: recording.structured[0]?.input ?? "", ok: outcome.ok };
  }

  it("existing が空なら塊を足さず、要求は変更前と byte で同じ", async () => {
    const bare = await inputOf();
    const empty = await inputOf(SHOWN_EMPTY);
    expect(empty.ok).toBe(true);
    expect(empty.input).toBe(bare.input);
    expect(empty.input).not.toContain("既存の事項の ID");
  });

  it("existing が空でないときだけ、参照用の文脈の後ろに ID の並びだけを足す", async () => {
    const { input, ok } = await inputOf({ ...SHOWN_EMPTY, existing: ["OI:a", "OI:b"] });
    expect(ok).toBe(true);
    // 参照用の文脈の最後（関係する問いと答え）の後ろに置く
    const names = [...input.matchAll(/<data name="([^"]+)">/g)].map((match) => match[1]);
    expect(names.at(-1)).toBe("既存の事項の ID");
    expect(names.at(-2)).toBe("関係する問いと答え");
    // 中身は ID の並びだけである
    const block = input.split(`<data name="既存の事項の ID">`)[1]?.split("</data>")[0] ?? "";
    expect(JSON.parse(block)).toEqual(["OI:a", "OI:b"]);
    // 規則の側には足さない
    expect(SURFACE_RULES.join("\n")).not.toContain("既存の事項の ID");
  });

  it("1 つの応答の中の同じ ID は、issue-id-reused とは別の符号で形の誤りとして断る", () => {
    const duplicated = {
      ambiguities: [
        { id: "OI-same", requirementId: "R-1", text: "ひとつ目", critical: true },
        { id: "OI-same", requirementId: "R-2", text: "ふたつ目", critical: true },
      ],
      unwritable: [],
    };
    const checked = checkSurfaceOutput(duplicated);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(
      checked.problems.some(
        (problem) => problem.field === "ambiguities[1].id" && problem.code === "issue-id-duplicated",
      ),
    ).toBe(true);
    // 使い回しの符号とは混ぜない
    expect(checked.problems.some((problem) => problem.code === "issue-id-reused")).toBe(false);
    // 誤りの文に ID の値を入れない
    for (const problem of checked.problems) expect(problem.message).not.toContain("OI-same");
  });

  it("SURFACE_RULES と P3 の schema は変更前と同じで、既存の行の ID の塊はデータにだけ足す", () => {
    // 上位の欄と必須の欄は変わらない
    expect(Object.keys(SURFACE_SCHEMA.properties)).toEqual(["ambiguities", "unwritable"]);
    expect(SURFACE_SCHEMA.required).toEqual(["ambiguities", "unwritable"]);
    // 未解決の事項と書けない部分の欄も変わらない
    expect(Object.keys(SURFACE_SCHEMA.properties.ambiguities.items.properties)).toEqual([
      "id",
      "requirementId",
      "text",
      "critical",
    ]);
    expect(SURFACE_RULES).toHaveLength(8);
    expect(SURFACE_RULES.join("\n")).not.toContain("既存の事項の ID");
  });
});

// ── Issue #483：差分の洗い出しの要件 ID を、差分からコードで組んだ選択肢（schema の enum）に限る ──────

describe("差分の洗い出しの schema（enum）を、その往復の差分から組む（04 §3 P3・Issue #483）", () => {
  /** その往復の差分の要件 ID（順どおり・重複なし） */
  const DIFF_IDS = ["R:A:Q1-1", "R:A:Q1-2"] as const;

  /** 試験と同じ単価（`makeGateway` と同じ値。予約の式を独立に組み立てる） */
  const RATES = { inputPerToken: 0.000001, cachedInputPerToken: 0.0000005, outputPerToken: 0.000002 };

  /**
   * 差分の要件 ID を（渡す・渡さないの両方で）1 回まわす。予算は任意で絞れる。**予約の額を読めるように、
   * `JobBudget` と `CallGateway` をここで直接組む**（`makeGateway` は `JobBudget` を返さない）。
   * 応答は usage 不明なので、成功しても予約は精算されず `reservedUsd` に残る（§1.5）。
   */
  function runWith(options: { targetRequirementIds?: readonly [string, ...string[]]; budgetUsd?: number }) {
    const recording = createRecordingClient([
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
    ]);
    const budget = new JobBudget(options.budgetUsd ?? 10);
    const gateway = new CallGateway({
      client: recording.client,
      budget,
      rates: RATES,
      now: () => 0,
      deadline: 60_000,
      maxAttempts: 1,
    });
    const outcome = runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      ...(options.targetRequirementIds === undefined ? {} : { targetRequirementIds: options.targetRequirementIds }),
    });
    return { recording, budget, gateway, outcome };
  }

  /** `<data name="…">…</data>` の中身を取り出す */
  const dataBlockOf = (input: string, name: string): string =>
    input.split(`<data name="${name}">`)[1]?.split("</data>")[0] ?? "";

  /**
   * 差分専用の契約（`requirementId` の `enum`・`description` と、`ambiguities[]` の `relation`・
   * `answerId`・`facetId`）を落とした写し（形の比較に使う。Issue #483・#938・#1051）
   */
  function withoutDiffContract(schema: unknown): unknown {
    const copy = JSON.parse(JSON.stringify(schema)) as {
      properties: Record<
        string,
        {
          items: {
            required?: readonly string[];
            properties: Record<string, Record<string, unknown>>;
          };
        }
      >;
    };
    for (const section of ["ambiguities", "unwritable"]) {
      const field = copy.properties[section]?.items.properties.requirementId;
      if (field !== undefined) {
        delete field.enum;
        delete field.description;
      }
    }
    const ambiguity = copy.properties.ambiguities?.items;
    if (ambiguity !== undefined) {
      delete ambiguity.properties.relation;
      delete ambiguity.properties.answerId;
      delete ambiguity.properties.facetId;
      if (ambiguity.required !== undefined) {
        ambiguity.required = ambiguity.required.filter(
          (name) => name !== "relation" && name !== "answerId" && name !== "facetId",
        );
      }
    }
    return copy;
  }

  /** 組んだ schema の、両方の欄の要件 ID の `enum` を直接読む */
  function enumsOf(built: Record<string, unknown>): {
    readonly ambiguities: readonly string[] | undefined;
    readonly unwritable: readonly string[] | undefined;
  } {
    const properties = built["properties"] as {
      readonly ambiguities: { readonly items: { readonly properties: { readonly requirementId: { readonly enum?: readonly string[] } } } };
      readonly unwritable: { readonly items: { readonly properties: { readonly requirementId: { readonly enum?: readonly string[] } } } };
    };
    return {
      ambiguities: properties.ambiguities.items.properties.requirementId.enum,
      unwritable: properties.unwritable.items.properties.requirementId.enum,
    };
  }

  it("(a) 並びを渡すと、差分専用の名前になり、両方の欄の enum が並びのとおりで、SURFACE_SCHEMA は変わらない", async () => {
    const { recording, outcome } = runWith({ targetRequirementIds: DIFF_IDS });
    expect((await outcome).ok).toBe(true);
    const request = recording.structured[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    expect(request.schemaName).toBe(SURFACE_DIFF_SCHEMA_NAME);
    // 組んだ schema は、純粋な関数の結果に一致する
    expect(request.schema).toEqual(buildSurfaceDiffSchema(DIFF_IDS));
    const schema = request.schema as {
      properties: {
        ambiguities: { items: { properties: { requirementId: { enum: readonly string[] } } } };
        unwritable: { items: { properties: { requirementId: { enum: readonly string[] } } } };
      };
    };
    expect(schema.properties.ambiguities.items.properties.requirementId.enum).toEqual([...DIFF_IDS]);
    expect(schema.properties.unwritable.items.properties.requirementId.enum).toEqual([...DIFF_IDS]);
    // enum と description を除いた schema は、SURFACE_SCHEMA と等しい
    expect(withoutDiffContract(request.schema)).toEqual(withoutDiffContract(SURFACE_SCHEMA));
    // SURFACE_SCHEMA そのものは、呼んだあとも変わらない
    expect(SURFACE_SCHEMA.properties.ambiguities.items.properties.requirementId).toEqual({
      type: "string",
      description: "対象の要件 ID",
    });
    expect(SURFACE_SCHEMA.properties.unwritable.items.properties.requirementId).toEqual({
      type: "string",
      description: "対象の要件 ID",
    });
  });

  it("(a2) 並びに重複があっても、両方の欄の enum は最初の出現の順で一意になる（SURFACE_SCHEMA は不変）", () => {
    // 重複の入力：両方の欄とも、最初の出現の順（R:b → R:a）で一意になる
    const duplicated = enumsOf(buildSurfaceDiffSchema(["R:b", "R:a", "R:b"] as const));
    expect(duplicated.ambiguities).toEqual(["R:b", "R:a"]);
    expect(duplicated.unwritable).toEqual(["R:b", "R:a"]);
    // 並べ替えない（挿入の順のまま）
    expect(duplicated.ambiguities).not.toEqual(["R:a", "R:b"]);
    // 1 件の入力：その 1 件だけ
    const single = enumsOf(buildSurfaceDiffSchema(["R:a"] as const));
    expect(single.ambiguities).toEqual(["R:a"]);
    expect(single.unwritable).toEqual(["R:a"]);
    // enum と description を除いた形は SURFACE_SCHEMA と等しく、SURFACE_SCHEMA は変わらない（enum を持たない）
    expect(withoutDiffContract(buildSurfaceDiffSchema(["R:b", "R:a", "R:b"] as const))).toEqual(
      withoutDiffContract(SURFACE_SCHEMA),
    );
    expect("enum" in SURFACE_SCHEMA.properties.ambiguities.items.properties.requirementId).toBe(false);
    expect("enum" in SURFACE_SCHEMA.properties.unwritable.items.properties.requirementId).toBe(false);
  });

  it("(b) 並びを渡さないと、要求は変更前と等しく、データの塊の数も変わらない", async () => {
    const { recording, outcome } = runWith({});
    expect((await outcome).ok).toBe(true);
    const request = recording.structured[0];
    if (request === undefined) return;
    expect(request.schemaName).toBe(SURFACE_SCHEMA_NAME);
    // schema は SURFACE_SCHEMA そのもの（写しを作らない）
    expect(request.schema).toBe(SURFACE_SCHEMA);
    expect(request.instructions).toBe(COMMON_RULES.join("\n"));
    expect(request.rules).toEqual(SURFACE_RULES);
    expect(request.documents).toEqual(SAMPLE_DOCUMENTS.map((document) => `${document.name}\n${document.text}`));
    expect(request.input).toBe(`<data name="要件の一覧">\n${serializeJson(REQUIREMENT_LIST)}\n</data>`);
    expect(request.maxOutputTokens).toBe(maxOutputTokensForEffort("high", "surface"));
    expect(request.input.match(/<data name=/g)).toHaveLength(1);
  });

  it("(c) 並びを渡すと「出力に許される要件 ID」の塊がちょうど 1 つ増え、instructions・documents・rules は変わらない", async () => {
    const bare = runWith({});
    const withList = runWith({ targetRequirementIds: DIFF_IDS });
    expect((await bare.outcome).ok).toBe(true);
    expect((await withList.outcome).ok).toBe(true);
    const without = bare.recording.structured[0];
    const request = withList.recording.structured[0];
    if (without === undefined || request === undefined) return;
    const names = [...request.input.matchAll(/<data name="([^"]+)">/g)].map((match) => match[1]);
    expect(names.filter((name) => name === "出力に許される要件 ID")).toHaveLength(1);
    // 「要件の一覧」の直後である
    expect(names[0]).toBe("要件の一覧");
    expect(names[1]).toBe("出力に許される要件 ID");
    // JSON として読むと、渡した並びに等しい
    expect(JSON.parse(dataBlockOf(request.input, "出力に許される要件 ID"))).toEqual([...DIFF_IDS]);
    // 渡さないときと、前置きは変わらない
    expect(request.instructions).toBe(without.instructions);
    expect(request.documents).toEqual(without.documents);
    expect(request.rules).toEqual(without.rules);
    expect(request.maxOutputTokens).toBe(without.maxOutputTokens);
  });

  it("(d) 差分専用の名前は封筒から引けず、ENVELOPE_SCHEMA は変わらない", () => {
    expect(envelopeStageFor(SURFACE_DIFF_SCHEMA_NAME)).toBeUndefined();
    expect(JSON.stringify(ENVELOPE_SCHEMA)).not.toContain(SURFACE_DIFF_SCHEMA_NAME);
    // 初回の洗い出しの段は、今までどおり封筒に載っている
    expect(envelopeStageFor(SURFACE_SCHEMA_NAME)?.stage).toBe(SURFACE_SCHEMA_NAME);
    expect(JSON.stringify(ENVELOPE_SCHEMA)).toContain(SURFACE_SCHEMA_NAME);
  });

  it("(d2) 実際に予約された額の前後差が、schema とデータの増分（独立に数えたもの）と一致する", async () => {
    const bare = runWith({});
    const withList = runWith({ targetRequirementIds: DIFF_IDS });
    expect((await bare.outcome).ok).toBe(true);
    expect((await withList.outcome).ok).toBe(true);
    // usage 不明の成功応答なので、予約は精算されず reservedUsd に残る（§1.5）
    const reservedWithout = bare.budget.reservedUsd;
    const reservedWith = withList.budget.reservedUsd;
    // 実際に予約された額は、並びを渡した方が多い
    expect(reservedWith).toBeGreaterThan(reservedWithout);
    // 増分を、schema（の名前・enum・description）とデータの塊（囲みを含む）の文字数から独立に数える
    const schemaDelta =
      JSON.stringify({ name: SURFACE_DIFF_SCHEMA_NAME, schema: buildSurfaceDiffSchema(DIFF_IDS) }).length -
      JSON.stringify({ name: SURFACE_SCHEMA_NAME, schema: SURFACE_SCHEMA }).length;
    const dataDelta = `\n<data name="出力に許される要件 ID">\n${serializeJson(DIFF_IDS)}\n</data>`.length;
    // 予約の差は、その増分に対応する分だけである（同じ文書・同じ出力の上限）
    expect(reservedWith - reservedWithout).toBeCloseTo((schemaDelta + dataDelta) * RATES.inputPerToken, 10);
  });

  it("(d3) 予算が渡さない要求の予約の分しか無ければ、渡した要求は budget で止まり、渡さない要求は 1 回開始して成功する", async () => {
    // 渡さない要求の予約の額を、実際の残り（reservedUsd）から測る
    const measured = runWith({});
    expect((await measured.outcome).ok).toBe(true);
    const reservation = measured.budget.reservedUsd;
    expect(reservation).toBeGreaterThan(0);

    // 対照：同じ残高（予約 = 残高 は通る）で、並びを渡さない方は 1 回開始して成功する
    const control = runWith({ budgetUsd: reservation });
    expect((await control.outcome).ok).toBe(true);
    expect(control.gateway.counts.attempts.started).toBe(1);

    // 本題：並びを渡した方は、同じ残高では予約が通らず budget で止まり、開始は 0
    const limited = runWith({ targetRequirementIds: DIFF_IDS, budgetUsd: reservation });
    const result = await limited.outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("budget");
    expect(limited.gateway.counts.attempts.started).toBe(0);
    expect(limited.gateway.counts.attempts.not_started.budget).toBe(1);
  });
});

// ── Issue #484：照合を check の中へ移し、対象外の参照を形のやり直しへ返す ───────────────

describe("照合を check の中へ移し、対象外の参照を形のやり直しへ返す（04 §3 P3・Issue #484）", () => {
  /** その往復の差分の要件 ID（点検の対象） */
  const DIFF_IDS = ["R:A:Q1-1"] as const;
  /** `<data name="…">…</data>` の中身を取り出す（データの欄ごとに確かめる） */
  const dataBlockOf = (input: string, name: string): string =>
    input.split(`<data name="${name}">`)[1]?.split("</data>")[0] ?? "";
  /** 対象外の要件 ID を指す未解決の事項 1 件 */
  const OUT_OF_SCOPE = {
    ambiguities: [
      { id: "OI-x", requirementId: "R-1", text: "対象外の事項", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [],
  };
  /** 点検の対象の内側を指す未解決の事項 1 件 */
  const IN_SCOPE = {
    ambiguities: [
      { id: "OI-y", requirementId: "R:A:Q1-1", text: "対象内の事項", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [],
  };
  /** 対象外の要件 ID を指す「書けない」の申告 1 件 */
  const OUT_OF_SCOPE_CLAIM = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };
  /** 形で落ちる応答（代わりの案が無い） */
  const BAD_SHAPE = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R:A:Q1-1", part: "部分", constraintIds: ["記録"], reason: "理由" },
    ],
  };
  /** 点検の対象の内側だが、文書に無い制約 ID を使う申告 */
  const BAD_CONSTRAINT = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R:A:Q1-1", part: "部分", constraintIds: ["文書に無い ID"], reason: "理由", alternative: "代案" },
    ],
  };
  /** 対象外の参照と制約の誤り（空の制約）が同居する応答 */
  const MIXED_CONSTRAINT = {
    ambiguities: [
      { id: "OI-o", requirementId: "R-1", text: "対象外の事項", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [
      { id: "U-1", requirementId: "R:A:Q1-1", part: "部分", constraintIds: [], reason: "理由", alternative: "代案" },
    ],
  };

  /** 照合を渡して 1 回まわす（記録・共通の口・試行の結果を返す） */
  function runTarget(outputs: readonly unknown[], options: Partial<SurfaceInput> = {}) {
    const recorded = outputs.map((output) => ({ kind: "structured" as const, output, usage: undefined }));
    const recording = createRecordingClient(recorded);
    const gateway = makeGateway(recording.client, { maxAttempts: 1 });
    const attempts: SurfaceTargetAttempt[] = [];
    const outcome = runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      onTargetAttempt: (attempt) => attempts.push(attempt),
      ...options,
    });
    return { recording, gateway, attempts, outcome };
  }

  it("(a) 1 試行目が対象外、2 試行目が対象内なら、やり直し 1 回で成功し、2 試行目の input に前回の応答と問題の塊が入る", async () => {
    const { recording, gateway, outcome } = runTarget([OUT_OF_SCOPE, IN_SCOPE]);
    const result = await outcome;
    expect(result.ok).toBe(true);
    // 呼び出しは 2、形のやり直しの告知は 1（新しい呼び出しの枠を作らない）
    expect(recording.structured).toHaveLength(2);
    expect(gateway.counts.attempts.started).toBe(2);
    expect(gateway.counts.retries.shape).toBe(1);
    const first = recording.structured[0];
    const second = recording.structured[1];
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) return;
    // 前回の問題の塊：欄・分類・今の固定文（値を入れない）
    const problemsBlock = dataBlockOf(second.input, SHAPE_PROBLEMS_DATA_NAME);
    expect(JSON.parse(problemsBlock)).toEqual([
      {
        field: "ambiguities[0].requirementId",
        code: "requirement-id-unknown",
        message: "点検の対象（その往復の差分）に無い要件を指している",
      },
    ]);
    // 誤りの文と欄に、要件 ID の値を入れない
    expect(problemsBlock).not.toContain("R-1");
    expect(problemsBlock).not.toContain("R:A:Q1-1");
    // #479 の前回の応答の塊があり、JSON として読むと 1 試行目の output と等しい
    expect(JSON.parse(dataBlockOf(second.input, PREVIOUS_RESPONSE_DATA_NAME))).toEqual(OUT_OF_SCOPE);
    // 前置き（instructions・documents・rules・schema）は 1 試行目と等しい
    expect(second.instructions).toBe(first.instructions);
    expect(second.documents).toEqual(first.documents);
    expect(second.rules).toEqual(first.rules);
    expect(second.schema).toEqual(first.schema);
  });

  it("(b) 2 試行とも対象外を指すと、unmet・試行 2・最後の試行の問題（requirement-id-unknown）で終わり、呼び出しは 2 のまま", async () => {
    const { gateway, outcome } = runTarget([OUT_OF_SCOPE, OUT_OF_SCOPE]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems).toEqual([
      {
        field: "ambiguities[0].requirementId",
        code: "requirement-id-unknown",
        message: "点検の対象（その往復の差分）に無い要件を指している",
      },
    ]);
    expect(gateway.counts.attempts.started).toBe(2);
  });

  it("(c) 1 試行目が照合で、2 試行目が形の検査で落ちると、malformed・試行 2（前の試行の対象の誤りで上書きしない）", async () => {
    const { outcome } = runTarget([OUT_OF_SCOPE, BAD_SHAPE]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("malformed");
    if (result.failure.kind !== "malformed") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems.some((problem) => problem.field === "unwritable[0].alternative")).toBe(true);
    expect(result.failure.problems.some((problem) => problem.code === "requirement-id-unknown")).toBe(false);
  });

  it("(c2) 1 試行目が事項 ID の使い回し、2 試行目が対象外を指すと、unmet・試行 2・やり直しの告知 1・呼び出し 2（追加の開始なし）", async () => {
    const SHOWN: SurfaceShownIssueIds = { catalog: ["OI:shown"], defaults: [], inherited: [], decisions: [] };
    const REUSE = {
      ambiguities: [
        { id: "OI:shown", requirementId: "R:A:Q1-1", text: "使い回し", critical: true, relation: "new", answerId: null },
      ],
      unwritable: [],
    };
    const { gateway, outcome } = runTarget([REUSE, OUT_OF_SCOPE], { shownIssueIds: SHOWN });
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems.some((problem) => problem.code === "requirement-id-unknown")).toBe(true);
    expect(gateway.counts.retries.shape).toBe(1);
    expect(gateway.counts.attempts.started).toBe(2);
  });

  it("(c3) 1 試行目が対象の照合で落ち、2 試行目の呼び出しを adapter が malformed で返すと、adapter の malformed のまま終わる", async () => {
    let calls = 0;
    const client: LlmClient = {
      async callStructured<T>() {
        calls += 1;
        if (calls === 1) return { output: OUT_OF_SCOPE as T, usage: undefined };
        throw Object.assign(new Error("adapter の形の誤り"), { kind: "malformed" });
      },
      async callWithTools() {
        throw new Error("使わない");
      },
    };
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(client, { maxAttempts: 1 }),
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    // adapter の malformed は problems を持たない（対象の誤りに写さない）
    expect(outcome.failure.problems).toEqual([]);
  });

  it("(d) 対象外の申告が受理済みの再申告なら 1 試行目で通り（呼び出し 1）、除かれる。見分けない再申告は断る", async () => {
    // 重複として除く（1 試行目で通る）
    const dropped = runTarget([OUT_OF_SCOPE_CLAIM], { dropClaim: () => true });
    const droppedResult = await dropped.outcome;
    expect(droppedResult.ok).toBe(true);
    expect(dropped.recording.structured).toHaveLength(1);
    if (droppedResult.ok) expect(droppedResult.value.unwritable).toEqual([]);
    // 重複と認めない（対象外として断り、やり直しの 2 回目も同じなら unmet）
    const rejected = runTarget([OUT_OF_SCOPE_CLAIM, OUT_OF_SCOPE_CLAIM], { dropClaim: () => false });
    const rejectedResult = await rejected.outcome;
    expect(rejectedResult.ok).toBe(false);
    if (rejectedResult.ok) return;
    expect(rejectedResult.failure.kind).toBe("unmet");
    if (rejectedResult.failure.kind !== "unmet") return;
    expect(rejectedResult.failure.problems.some((problem) => problem.code === "requirement-id-unknown")).toBe(true);
  });

  it("(e) 照合を通り、制約の裏付けで落ちる応答は、今のとおり unmet・constraint-id-unknown で、呼び出しは増えない", async () => {
    const { gateway, outcome } = runTarget([BAD_CONSTRAINT]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(1);
    expect(result.failure.problems).toEqual([
      { field: "unwritable[0].constraintIds", code: "constraint-id-unknown", message: "文書に無い制約 ID である" },
    ]);
    expect(gateway.counts.attempts.started).toBe(1);
  });

  it("(e2) 対象外の参照と制約の誤りが同居すると、1 試行目で unmet・制約の誤りで止まり、呼び出しは 1（参照のやり直しへ回さない）", async () => {
    const { gateway, outcome } = runTarget([MIXED_CONSTRAINT]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.problems.some((problem) => problem.code === "constraint-id-missing")).toBe(true);
    expect(result.failure.problems.some((problem) => problem.code === "requirement-id-unknown")).toBe(false);
    expect(gateway.counts.attempts.started).toBe(1);
  });

  it("(f) 結果の口は、check が実行された試行（形で落ちた試行を含む）だけに、試行の番号と結果つきで呼ばれる", async () => {
    // 形で落ちて、やり直しで受理
    const shapeThenOk = runTarget([BAD_SHAPE, IN_SCOPE]);
    expect((await shapeThenOk.outcome).ok).toBe(true);
    expect(shapeThenOk.attempts.map((attempt) => [attempt.attempt, attempt.result])).toEqual([
      [1, "shape"],
      [2, "accepted"],
    ]);
    expect(shapeThenOk.attempts[0]?.target).toBeUndefined();
    expect(shapeThenOk.attempts[1]?.target).toBeDefined();

    // 対象の照合で落ちて、やり直しで受理
    const targetThenOk = runTarget([OUT_OF_SCOPE, IN_SCOPE]);
    expect((await targetThenOk.outcome).ok).toBe(true);
    expect(targetThenOk.attempts.map((attempt) => [attempt.attempt, attempt.result])).toEqual([
      [1, "target"],
      [2, "accepted"],
    ]);

    // check に届かなかった試行（2 試行目を adapter が malformed で返す）には行を作らない
    let calls = 0;
    const client: LlmClient = {
      async callStructured<T>() {
        calls += 1;
        if (calls === 1) return { output: OUT_OF_SCOPE as T, usage: undefined };
        throw Object.assign(new Error("adapter の形の誤り"), { kind: "malformed" });
      },
      async callWithTools() {
        throw new Error("使わない");
      },
    };
    const attempts: SurfaceTargetAttempt[] = [];
    const notReached = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(client, { maxAttempts: 1 }),
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      onTargetAttempt: (attempt) => attempts.push(attempt),
    });
    expect(notReached.ok).toBe(false);
    if (!notReached.ok) expect(notReached.failure.kind).toBe("malformed");
    expect(attempts.map((attempt) => attempt.attempt)).toEqual([1]);

    // 始めなかった試行（予算が無い）には行を作らない
    const notStarted = runTarget([OUT_OF_SCOPE], { gateway: makeGateway(createRecordingClient([]).client, { budgetUsd: 0, maxAttempts: 1 }) });
    const notStartedResult = await notStarted.outcome;
    expect(notStartedResult.ok).toBe(false);
    if (!notStartedResult.ok) expect(notStartedResult.failure.kind).toBe("budget");
    expect(notStarted.attempts).toEqual([]);
  });

  it("(g) 照合を渡さないと、要求・呼び出しの数・結果は今のまま", async () => {
    const recorded = [
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
    ];
    const recording = createRecordingClient(recorded);
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    // 呼び出しは 1 回で、データの塊は要件の一覧だけ（要求は変更前と同じ）
    expect(recording.structured).toHaveLength(1);
    expect(recording.structured[0]?.input.match(/<data name=/g)).toHaveLength(1);
    expect(recording.structured[0]?.input).not.toContain(SHAPE_PROBLEMS_DATA_NAME);
  });
});

// ── Issue #938：差分の洗い出しに、前の答えとの関係と答えの ID を足す ──────────────────

/** 差分専用の schema の、`ambiguities[]` の行の契約を読む（Issue #938） */
function ambiguityContract(schema: unknown): {
  readonly required: readonly string[];
  readonly properties: Record<string, Record<string, unknown>>;
} {
  const built = schema as {
    properties: {
      ambiguities: { items: { required: readonly string[]; properties: Record<string, Record<string, unknown>> } };
    };
  };
  return built.properties.ambiguities.items;
}

describe("差分の洗い出しに、前の答えとの関係と答えの ID を足す（04 §3 P3・Issue #938）", () => {
  const DIFF_IDS = ["R:A:Q1-1"] as const;

  it("(a) ambiguities[] の行に relation（4 値）と answerId（string|null）が必須で入り、unwritable[] と初回の schema は変わらない", () => {
    const contract = ambiguityContract(buildSurfaceDiffSchema(DIFF_IDS, ["A:Q1-1", "A:Q1-2"]));
    expect(contract.required).toEqual(["id", "requirementId", "text", "critical", "relation", "answerId", "facetId"]);
    expect(contract.properties.relation).toEqual({
      type: "string",
      enum: [...SURFACE_RELATIONS],
      description: expect.any(String),
    });
    expect(contract.properties.answerId).toMatchObject({
      type: ["string", "null"],
      enum: ["A:Q1-1", "A:Q1-2", null],
      description: expect.any(String),
    });
    // 書けない部分の契約は変えない
    const unwritable = (buildSurfaceDiffSchema(DIFF_IDS, ["A:Q1-1"]) as {
      properties: { unwritable: { items: { required: readonly string[]; properties: Record<string, unknown> } } };
    }).properties.unwritable.items;
    expect(unwritable.required).toEqual(["id", "requirementId", "part", "constraintIds", "reason", "alternative"]);
    expect(Object.keys(unwritable.properties)).toEqual([
      "id",
      "requirementId",
      "part",
      "constraintIds",
      "reason",
      "alternative",
    ]);
    // 初回の schema は 1 文字も変えない（relation・answerId を持たない）
    expect(Object.keys(SURFACE_SCHEMA.properties.ambiguities.items.properties)).toEqual([
      "id",
      "requirementId",
      "text",
      "critical",
    ]);
    expect(SURFACE_SCHEMA.properties.ambiguities.items.required).toEqual(["id", "requirementId", "text", "critical"]);
    expect("relation" in SURFACE_SCHEMA.properties.ambiguities.items.properties).toBe(false);
    expect("answerId" in SURFACE_SCHEMA.properties.ambiguities.items.properties).toBe(false);
  });

  it("(b) 答えが 0 件の往復は、answerId の enum が [null] になる（重複は最初の出現の順で一意）", () => {
    expect(ambiguityContract(buildSurfaceDiffSchema(DIFF_IDS)).properties.answerId).toMatchObject({ enum: [null] });
    expect(
      ambiguityContract(buildSurfaceDiffSchema(DIFF_IDS, ["A:Q1-1", "A:Q1-1"])).properties.answerId,
    ).toMatchObject({ enum: ["A:Q1-1", null] });
  });

  it("(c) 要求の規則とデータは変わらず、schema だけが変わる（答えの ID はデータの塊を増やさない）", async () => {
    const context: SurfaceContext = {
      requirements: [{ id: "R-1", text: "タスクを記録できる", origin: "S-1" }],
      decisions: [],
      acceptedUnwritable: [],
      questionsAndAnswers: [
        { questionId: "Q1-1", question: "誰の分を数えるか", answerId: "A:Q1-1", answer: "全員" },
      ],
    };
    const recording = createRecordingClient([
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
      { kind: "structured" as const, output: SURFACE_OUTPUT, usage: undefined },
    ]);
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      targetRequirementIds: ["R-1"],
      context,
    });
    expect(outcome.ok).toBe(true);
    const request = recording.structured[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    expect(request.schemaName).toBe(SURFACE_DIFF_SCHEMA_NAME);
    // 答えの ID は schema の enum にだけ入り、データの塊は増えない（規則・文書・前置きも変えない）
    expect(ambiguityContract(request.schema).properties.answerId).toMatchObject({
      enum: ["A:Q1-1", null],
    });
    const names = [...request.input.matchAll(/<data name="([^"]+)">/g)].map((match) => match[1]);
    expect(names).toEqual([
      "要件の一覧",
      "出力に許される要件 ID",
      "点検時点の全要件",
      "既存の決定",
      "了承除外",
      "関係する問いと答え",
    ]);
    expect(request.rules).toEqual(SURFACE_RULES);
    expect(request.documents).toEqual(SAMPLE_DOCUMENTS.map((document) => `${document.name}\n${document.text}`));
    expect(request.instructions).toBe(COMMON_RULES.join("\n"));
  });

  it("(d) relation か answerId が無い差分の応答は、形の誤りとして既存のやり直しに回る（新しいやり直しは足さない）", async () => {
    const noRelation = {
      ambiguities: [{ id: "OI-x", requirementId: "R-1", text: "関係の無い事項", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      { kind: "structured" as const, output: noRelation, usage: undefined },
      { kind: "structured" as const, output: noRelation, usage: undefined },
    ]);
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      targetRequirementIds: ["R-1"],
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.problems.map((problem) => problem.field)).toEqual([
      "ambiguities[0].relation",
      "ambiguities[0].answerId",
    ]);
  });
});

// ── Issue #957：使い回し・応答の中の重複した ID の中身を残す ─────────────────────

const ambiguity = (id: string) => ({ id, requirementId: "R-1", text: "新しい事項", critical: true });

describe("Plan の停止の記録（使い回しの中身。Issue #957）", () => {
  const SHOWN: SurfaceShownIssueIds = {
    catalog: ["OI:catalog:1"],
    defaults: ["OI:default:1"],
    inherited: [],
    decisions: [],
    existing: ["OI:existing:1"],
  };

  it("1 つの応答で 2 つの ID を使い回す例は、ID の集合と提示元の分類を返し、件数の記録と合う", () => {
    const output = { ambiguities: [ambiguity("OI:catalog:1"), ambiguity("OI:existing:1"), ambiguity("OI:new:1")], unwritable: [] };
    const detail = surfaceReusedAmbiguityIdsOf(output, SHOWN);
    expect(detail).toEqual([
      { id: "OI:catalog:1", sources: ["catalog"] },
      { id: "OI:existing:1", sources: ["existing"] },
    ]);
    // 既存の件数の記録（異なる数・提示元ごとの数）と合う
    const counts = surfaceIdReuseOf(output, SHOWN);
    expect(counts.distinctIds).toBe(detail.length);
    for (const source of SURFACE_SHOWN_ID_SOURCES) {
      expect(counts.bySource.find((entry) => entry.source === source)?.count).toBe(
        detail.filter((entry) => entry.sources.includes(source)).length,
      );
    }
  });

  it("同じ ID が複数の提示元に当たるときは、提示元をすべて並べる（件数の合計と合う）", () => {
    const both = { ...SHOWN, defaults: ["OI:catalog:1"] };
    const output = { ambiguities: [ambiguity("OI:catalog:1")], unwritable: [] };
    const detail = surfaceReusedAmbiguityIdsOf(output, both);
    expect(detail).toEqual([{ id: "OI:catalog:1", sources: ["catalog", "defaults"] }]);
    const counts = surfaceIdReuseOf(output, both);
    expect(counts.bySource.reduce((total, entry) => total + entry.count, 0)).toBe(2);
  });

  it("応答の中の重複の例は、重複した ID の集合を返す", () => {
    const output = {
      ambiguities: [ambiguity("OI:new:1"), ambiguity("OI:new:2"), ambiguity("OI:new:1"), ambiguity("OI:new:2")],
      unwritable: [],
    };
    expect(surfaceDuplicatedAmbiguityIdsOf(output)).toEqual(["OI:new:1", "OI:new:2"]);
    // 使い回し（見せた ID）とは別の集合である
    expect(surfaceReusedAmbiguityIdsOf(output, SHOWN)).toEqual([]);
  });

  it("形に落ちた応答を、既存の口へそのまま渡す（口の有無で要求・回数・結果が変わらない）", async () => {
    const reuse = {
      ambiguities: [{ id: "OI:catalog:1", requirementId: "R-1", text: "使い回し", critical: true }],
      unwritable: [],
    };
    const fresh = { ambiguities: [ambiguity("OI:new:1")], unwritable: [] };
    const recording = createRecordingClient([
      { kind: "structured" as const, output: reuse, usage: undefined },
      { kind: "structured" as const, output: fresh, usage: undefined },
    ]);
    const rejections: { readonly attempt: number; readonly codes: readonly (string | undefined)[] }[] = [];
    const result = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      shownIssueIds: SHOWN,
      onShapeRejected: (rejection) =>
        rejections.push({ attempt: rejection.attempt, codes: rejection.problems.map((problem) => problem.code) }),
    });
    expect(result.ok).toBe(true);
    expect(rejections).toEqual([{ attempt: 1, codes: ["issue-id-reused"] }]);
    // 要求は 2 回（1 回目のやり直し）で、口の有無では変わらない
    expect(recording.structured).toHaveLength(2);
  });
});

// ── Issue #1048：聞き直しが 1 度も働かない走りは、要求・結果・記録が 35fedb2 とバイト列で同じ ──

describe("聞き直しが働かない走りは、要求の列・結果・記録の口の呼び出しが 35fedb2 とバイト列で同じ（Issue #1048）", () => {
  const DIFF_IDS = ["R:A:Q1-1"] as const;
  const SHOWN: SurfaceShownIssueIds = {
    catalog: ["OI:shown"],
    defaults: [],
    inherited: [],
    decisions: [],
    existing: [],
  };
  /** 代わりの案が無く形で落ちる応答（初回） */
  const BAD_SHAPE = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由" },
    ],
  };
  /** 見せた ID を使い回して形で落ちる応答（差分） */
  const REUSE_DIFF = {
    ambiguities: [
      { id: "OI:shown", requirementId: "R:A:Q1-1", text: "使い回し", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [],
  };
  /** 点検の対象の内側を指す応答（差分） */
  const IN_SCOPE_DIFF = {
    ambiguities: [
      { id: "OI:new:1", requirementId: "R:A:Q1-1", text: "対象内の事項", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [],
  };

  async function measureSurfaceRun(
    outputs: readonly unknown[],
    options: Partial<SurfaceInput> = {},
  ): Promise<{
    readonly requests: string;
    readonly outcome: string;
    readonly shapeRejections: string;
    readonly idReuse: string;
    readonly targetAttempts: string;
  }> {
    const recording = createRecordingClient(
      outputs.map((output) => ({ kind: "structured" as const, output, usage: undefined })),
    );
    const shapeRejections: unknown[] = [];
    const idReuse: unknown[] = [];
    const targetAttempts: SurfaceTargetAttempt[] = [];
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
      onIdReuse: (rejection) => idReuse.push(rejection),
      onTargetAttempt: (attempt) => targetAttempts.push(attempt),
      ...options,
    });
    return {
      requests: sha256OfJson(recording.structured),
      outcome: sha256OfJson(outcome),
      shapeRejections: sha256OfJson(shapeRejections),
      idReuse: sha256OfJson(idReuse),
      targetAttempts: sha256OfJson(targetAttempts),
    };
  }

  it("初回の洗い出し（検査落ち → 正常）の指紋が、35fedb2 の実測と等しい", async () => {
    const measured = await measureSurfaceRun([BAD_SHAPE, SURFACE_OUTPUT]);
    expect(measured).toEqual({
      requests: "519b3ee64779df01fe720e294613293ac2c2bc3e6d9373e370f2d6a95d9622f8",
      outcome: "7bf3063d86088c5322a42b50d294bfa68f08f19a8399b87bb0cbfd913109c389",
      shapeRejections: "0ec8e4ea918f5819136da5bf65ef46f81a324389bdfb684c0a216ed105321150",
      idReuse: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      targetAttempts: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
    });
  });

  it("差分の洗い出し（検査落ち → 正常）の指紋が、35fedb2 の実測と等しい", async () => {
    const measured = await measureSurfaceRun([REUSE_DIFF, IN_SCOPE_DIFF], {
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      shownIssueIds: SHOWN,
    });
    expect(measured).toEqual({
      // 要求は差分の洗い出しの schema に facetId の欄と必須の 1 語が入る分だけ変わる（Issue #1051）
      requests: "3fe9ab0bcfc229fa7e98d0a587454fc9b417995466e0a2f4e0d314fde9d7c651",
      outcome: "2a67d14ca1a7eaf53760af2bd393c67fdd7f057ad822fce8026ac5ba9a186e61",
      shapeRejections: "fc5b1ace153c21345b33833e7146c7b9751d9897d6aaec6e6cf428e089198e9f",
      idReuse: "c21e50332242d49ab7fcd4a3898d013679dbab75d75bdeabb1478f42844421b1",
      targetAttempts: "5cb41cf8f03278aceb7c9b51192a8004b8e76e74cfad5cfbbc0dbad4179a5264",
    });
  });

  it("差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しの SHA-256 が、元の固定値と同じ（Issue #1051）", async () => {
    const recording = createRecordingClient(
      [REUSE_DIFF, IN_SCOPE_DIFF].map((output) => ({ kind: "structured" as const, output, usage: undefined })),
    );
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      shownIssueIds: SHOWN,
    });
    expect(outcome.ok).toBe(true);
    const withoutFacetId = recording.structured.map((request) => {
      const copy = JSON.parse(JSON.stringify(request)) as {
        schema?: {
          properties?: {
            ambiguities?: { items?: { required?: string[]; properties?: Record<string, unknown> } };
          };
        };
      };
      const items = copy.schema?.properties?.ambiguities?.items;
      if (items?.properties !== undefined) delete items.properties["facetId"];
      if (items?.required !== undefined) items.required = items.required.filter((name) => name !== "facetId");
      return copy;
    });
    expect(sha256OfJson(withoutFacetId)).toBe("5b24503c833963d7d0d4f2440f60aad1f851d883c912c011d0ee9d68117483ee");
  });
});

// ── Issue #1048：洗い出しの段で、adapter の形の誤り（読めない応答）を 1 回聞き直す ──

describe("洗い出しの段で、構造化出力が読めないときに 1 回だけ聞き直す（Issue #1048）", () => {
  const DIFF_IDS = ["R:A:Q1-1"] as const;
  const SHOWN: SurfaceShownIssueIds = {
    catalog: ["OI:shown"],
    defaults: [],
    inherited: [],
    decisions: [],
    existing: [],
  };
  const REUSE = {
    ambiguities: [
      { id: "OI:shown", requirementId: "R:A:Q1-1", text: "使い回し", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [],
  };
  const OUT_OF_SCOPE = {
    ambiguities: [
      { id: "OI-x", requirementId: "R-1", text: "対象外の事項", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [],
  };
  const IN_SCOPE = {
    ambiguities: [
      { id: "OI:new:1", requirementId: "R:A:Q1-1", text: "対象内の事項", critical: true, relation: "new", answerId: null },
    ],
    unwritable: [],
  };
  const BAD_CONSTRAINT = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R:A:Q1-1", part: "部分", constraintIds: ["文書に無い ID"], reason: "理由", alternative: "代案" },
    ],
  };

  it("初回の洗い出し：読めない → 正常で通り、要求は 2 本でバイト列が同じ、形のやり直しは 1", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const scripted = scriptedSurfaceClient([{ failWith: malformedError() }, { output: SURFACE_OUTPUT }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
    });
    expect(outcome.ok).toBe(true);
    expect(scripted.requests).toHaveLength(2);
    expect(JSON.stringify(scripted.requests[1])).toBe(JSON.stringify(scripted.requests[0]));
    expect(gateway.retryCounts.shape).toBe(1);
    expect(shapeRejections).toEqual([]);
  });

  it("差分の洗い出し：読めない → 正常で通り、要求は 2 本でバイト列が同じ", async () => {
    const targetAttempts: SurfaceTargetAttempt[] = [];
    const scripted = scriptedSurfaceClient([{ failWith: malformedError() }, { output: IN_SCOPE }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      shownIssueIds: SHOWN,
      onTargetAttempt: (attempt) => targetAttempts.push(attempt),
    });
    expect(outcome.ok).toBe(true);
    expect(scripted.requests).toHaveLength(2);
    expect(JSON.stringify(scripted.requests[1])).toBe(JSON.stringify(scripted.requests[0]));
    expect(gateway.retryCounts.shape).toBe(1);
    expect(targetAttempts.map((attempt) => [attempt.attempt, attempt.result])).toEqual([[2, "accepted"]]);
  });

  it("差分の洗い出し：読めない → 対象の照合に落ちると unmet・試行 2、照合と形の記録の番号は 2", async () => {
    const targetAttempts: SurfaceTargetAttempt[] = [];
    const shapeRejections: ShapeRejection[] = [];
    const scripted = scriptedSurfaceClient([{ failWith: malformedError() }, { output: OUT_OF_SCOPE }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      onTargetAttempt: (attempt) => targetAttempts.push(attempt),
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("unmet");
    if (outcome.failure.kind !== "unmet") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(outcome.failure.problems.map((problem) => problem.code)).toEqual(["requirement-id-unknown"]);
    expect(targetAttempts.map((attempt) => [attempt.attempt, attempt.result])).toEqual([[2, "target"]]);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([2]);
    expect(scripted.requests).toHaveLength(2);
    expect(gateway.retryCounts.shape).toBe(1);
  });

  it("差分の洗い出し：読めない → 事項 ID の使い回しで落ちると、記録の番号がどれも 2、失敗は malformed・試行 2", async () => {
    const idReuses: SurfaceIdReuseRejection[] = [];
    const targetAttempts: SurfaceTargetAttempt[] = [];
    const shapeRejections: ShapeRejection[] = [];
    const scripted = scriptedSurfaceClient([{ failWith: malformedError() }, { output: REUSE }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      shownIssueIds: SHOWN,
      onIdReuse: (rejection) => idReuses.push(rejection),
      onTargetAttempt: (attempt) => targetAttempts.push(attempt),
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(outcome.failure.problems.some((problem) => problem.code === "issue-id-reused")).toBe(true);
    expect(idReuses.map((reuse) => reuse.attempt)).toEqual([2]);
    expect(targetAttempts.map((attempt) => [attempt.attempt, attempt.result])).toEqual([[2, "shape"]]);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([2]);
    expect(scripted.requests).toHaveLength(2);
  });

  it("差分の洗い出し：読めない → 受理したが制約の裏付けが不成立なら、unmet・試行 2・照合の記録の番号は 2", async () => {
    const targetAttempts: SurfaceTargetAttempt[] = [];
    const scripted = scriptedSurfaceClient([{ failWith: malformedError() }, { output: BAD_CONSTRAINT }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      onTargetAttempt: (attempt) => targetAttempts.push(attempt),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("unmet");
    if (outcome.failure.kind !== "unmet") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(outcome.failure.problems.map((problem) => problem.code)).toEqual(["constraint-id-unknown"]);
    expect(targetAttempts.map((attempt) => [attempt.attempt, attempt.result])).toEqual([[2, "accepted"]]);
    expect(scripted.requests).toHaveLength(2);
  });

  it("1 回目の中で 5xx の再送があってから読めず、2 回目が使い回しで落ちると、番号は 2 のまま（開始の数の 3 にならない）", async () => {
    const idReuses: SurfaceIdReuseRejection[] = [];
    const shapeRejections: ShapeRejection[] = [];
    const scripted = scriptedSurfaceClient([
      { failWith: httpError(503) },
      { failWith: malformedError() },
      { output: REUSE },
    ]);
    // 通信の再送を許す既定の maxAttempts（2）で回す（timeout を伸ばせるだけの締切を置く）
    const gateway = makeGateway(scripted.client, { deadline: 10_000_000 });
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      targetRequirementIds: DIFF_IDS,
      dropClaim: () => false,
      shownIssueIds: SHOWN,
      onIdReuse: (rejection) => idReuses.push(rejection),
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    // 実開始は 3（5xx・形の誤り・使い回し）だが、段の試行の番号は 2
    expect(gateway.counts.attempts.started).toBe(3);
    expect(idReuses.map((reuse) => reuse.attempt)).toEqual([2]);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([2]);
    expect(scripted.requests).toHaveLength(3);
  });

  it("初回の洗い出し：読めない → 正常だが制約の裏付けが不成立なら、unmet・試行は 1 のまま（決め打ちの 1 は変えない）", async () => {
    const constraintFail = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["文書に無い ID"], reason: "理由", alternative: "代案" },
      ],
    };
    const scripted = scriptedSurfaceClient([{ failWith: malformedError() }, { output: constraintFail }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("unmet");
    if (outcome.failure.kind !== "unmet") return;
    expect(outcome.failure.attempts).toBe(1);
    expect(outcome.failure.problems.map((problem) => problem.code)).toEqual(["constraint-id-unknown"]);
    expect(scripted.requests).toHaveLength(2);
  });
});

// ── Issue #1051：差分の洗い出しに観点の ID を足す ───────────────────────────────

describe("差分の洗い出しに観点の ID を足す（Issue #1051）", () => {
  const DIFF_IDS = ["R:A:Q1-1"] as const;
  const FACET_IDS = CATALOG_FACETS.map((facet) => facet.id);
  const FACET_DESCRIPTION =
    "この事項の決めどころと同じ観点の ID。別のことも聞くとき・どれとも決められないときは null。観点は " +
    CATALOG_FACETS.map((facet) => `${facet.id}：${facet.question}`).join("／");

  it("差分だけに facetId が最後の必須欄として入り、値は目録の 6 つと null。初回の schema と規則の文は変わらない", () => {
    const contract = ambiguityContract(buildSurfaceDiffSchema(DIFF_IDS));
    expect(contract.required).toEqual([
      "id",
      "requirementId",
      "text",
      "critical",
      "relation",
      "answerId",
      "facetId",
    ]);
    expect(Object.keys(contract.properties)).toEqual([
      "id",
      "requirementId",
      "text",
      "critical",
      "relation",
      "answerId",
      "facetId",
    ]);
    expect(contract.properties["facetId"]).toEqual({
      type: ["string", "null"],
      enum: [...FACET_IDS, null],
      description: FACET_DESCRIPTION,
    });
    // 初回の schema は facetId を持たず、規則の文も変わらない
    expect(SURFACE_SCHEMA.properties.ambiguities.items.required).toEqual([
      "id",
      "requirementId",
      "text",
      "critical",
    ]);
    expect(Object.keys(SURFACE_SCHEMA.properties.ambiguities.items.properties)).toEqual([
      "id",
      "requirementId",
      "text",
      "critical",
    ]);
    expect("facetId" in SURFACE_SCHEMA.properties.ambiguities.items.properties).toBe(false);
    expect(SURFACE_RULES).toHaveLength(8);
    expect(SURFACE_RULES.join("\n")).not.toContain("facetId");
    expect(SURFACE_RULES.join("\n")).not.toContain("観点の ID");
  });

  it("欄が無い・知らない値・null は、どれも null として通り、要求は増えない", async () => {
    const rows = [
      { id: "OI-missing", requirementId: "R:A:Q1-1", text: "欄が無い", critical: true, relation: "new", answerId: null },
      {
        id: "OI-unknown",
        requirementId: "R:A:Q1-1",
        text: "知らない値",
        critical: true,
        relation: "new",
        answerId: null,
        facetId: "unknown-facet",
      },
      {
        id: "OI-null",
        requirementId: "R:A:Q1-1",
        text: "null",
        critical: true,
        relation: "new",
        answerId: null,
        facetId: null,
      },
      {
        id: "OI-known",
        requirementId: "R:A:Q1-1",
        text: "知っている値",
        critical: true,
        relation: "new",
        answerId: null,
        facetId: "include-zero",
      },
    ];
    for (const row of rows) {
      const recording = createRecordingClient([
        { kind: "structured" as const, output: { ambiguities: [row], unwritable: [] }, usage: undefined },
      ]);
      const outcome = await runSurface({
        list: REQUIREMENT_LIST,
        documents: SAMPLE_DOCUMENTS,
        gateway: makeGateway(recording.client, { maxAttempts: 1 }),
        targetRequirementIds: DIFF_IDS,
      });
      expect(outcome.ok, row.id).toBe(true);
      // 形のやり直しを増やさない（要求は 1 本）
      expect(recording.structured, row.id).toHaveLength(1);
      if (!outcome.ok) continue;
      const parsedAmbiguity = outcome.value.ambiguities[0];
      if (row.id === "OI-known") {
        expect(parsedAmbiguity?.facetId).toBe("include-zero");
      } else {
        // 欄が無いときは持たせない（扱いは null）。知らない値・null は null にする
        expect(parsedAmbiguity?.facetId ?? null, row.id).toBeNull();
      }
    }
  });
});

// ── Issue #1058：初回の洗い出しでも、応答が指す要件 ID を要件の一覧へ照合する ──────────

describe("初回の洗い出しでも、応答が指す要件 ID を要件の一覧へ照合する（Issue #1058）", () => {
  /** 要件の一覧に無い要件 ID を指す「書けない」の申告 */
  const UNKNOWN_CLAIM = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R-11", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };
  /** 要件の一覧に在る要件 ID を指す「書けない」の申告 */
  const KNOWN_CLAIM = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };
  /** 要件の一覧に無い要件 ID を指す未解決の事項 */
  const UNKNOWN_AMBIGUITY = {
    ambiguities: [{ id: "OI-1", requirementId: "R-11", text: "未解決", critical: true }],
    unwritable: [],
  };
  /** 要件の一覧に在る要件 ID を指す未解決の事項 */
  const KNOWN_AMBIGUITY = {
    ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "未解決", critical: true }],
    unwritable: [],
  };
  /** 代わりの案が無く形で落ちる応答 */
  const BAD_SHAPE = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由" },
    ],
  };
  /** 要件の一覧に無い ID と、空の制約 ID（制約の誤り）が同居する申告 */
  const MIXED_CONSTRAINT = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R-11", part: "部分", constraintIds: [], reason: "理由", alternative: "代案" },
    ],
  };
  const LIST_MESSAGE = "要件の一覧に無い要件を指している";

  it("要件の一覧に無い ID の申告は、一覧に無い要件を指していると聞き直し、2 回目が正しければ通る", async () => {
    const { recording, gateway, shapeRejections, targetAttempts, outcome } = runListCheck([
      UNKNOWN_CLAIM,
      KNOWN_CLAIM,
    ]);
    const result = await outcome;
    expect(result.ok).toBe(true);
    expect(recording.structured).toHaveLength(2);
    expect(gateway.counts.attempts.started).toBe(2);
    expect(gateway.counts.retries.shape).toBe(1);
    const second = recording.structured[1];
    expect(second).toBeDefined();
    if (second === undefined) return;
    const problemsBlock = listDataBlockOf(second.input, SHAPE_PROBLEMS_DATA_NAME);
    expect(JSON.parse(problemsBlock)).toEqual([
      { field: "unwritable[0].requirementId", code: "requirement-id-unknown", message: LIST_MESSAGE },
    ]);
    // 誤りの文に、要件 ID の値を入れない
    expect(problemsBlock).not.toContain("R-11");
    expect(JSON.parse(listDataBlockOf(second.input, PREVIOUS_RESPONSE_DATA_NAME))).toEqual(UNKNOWN_CLAIM);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1]);
    // 差分の照合の口（surface_target_attempts）には足さない
    expect(targetAttempts).toEqual([]);
  });

  it("2 回とも一覧に無い ID の申告なら、unmet・試行 2・最後の試行の問題で終わる", async () => {
    const { gateway, shapeRejections, targetAttempts, outcome } = runListCheck([UNKNOWN_CLAIM, UNKNOWN_CLAIM]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems).toEqual([
      { field: "unwritable[0].requirementId", code: "requirement-id-unknown", message: LIST_MESSAGE },
    ]);
    expect(gateway.counts.attempts.started).toBe(2);
    expect(gateway.counts.retries.shape).toBe(1);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1, 2]);
    expect(targetAttempts).toEqual([]);
  });

  it("未解決の事項の要件 ID でも、1 回目が一覧に無く 2 回目が正しければ通る", async () => {
    const { recording, shapeRejections, outcome } = runListCheck([UNKNOWN_AMBIGUITY, KNOWN_AMBIGUITY]);
    const result = await outcome;
    expect(result.ok).toBe(true);
    expect(recording.structured).toHaveLength(2);
    const problems = JSON.parse(listDataBlockOf(recording.structured[1]?.input ?? "", SHAPE_PROBLEMS_DATA_NAME));
    expect(problems).toEqual([
      { field: "ambiguities[0].requirementId", code: "requirement-id-unknown", message: LIST_MESSAGE },
    ]);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1]);
  });

  it("未解決の事項の要件 ID でも、2 回とも一覧に無ければ unmet・試行 2 で終わる", async () => {
    const { outcome } = runListCheck([UNKNOWN_AMBIGUITY, UNKNOWN_AMBIGUITY]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems).toEqual([
      { field: "ambiguities[0].requirementId", code: "requirement-id-unknown", message: LIST_MESSAGE },
    ]);
  });

  it("一覧に無い ID と制約の誤りが同居すると、1 回で unmet・制約の誤りで止まる", async () => {
    const { gateway, shapeRejections, outcome } = runListCheck([MIXED_CONSTRAINT]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(1);
    expect(result.failure.problems.map((problem) => problem.code)).toEqual(["constraint-id-missing"]);
    expect(result.failure.problems.some((problem) => problem.code === "requirement-id-unknown")).toBe(false);
    expect(gateway.counts.attempts.started).toBe(1);
    expect(shapeRejections).toEqual([]);
  });

  it("1 試行目が一覧に無く 2 試行目が形で落ちると、malformed・試行 2（最後の試行で決まる）", async () => {
    const { outcome } = runListCheck([UNKNOWN_CLAIM, BAD_SHAPE]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("malformed");
    if (result.failure.kind !== "malformed") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems.some((problem) => problem.field === "unwritable[0].alternative")).toBe(true);
    expect(result.failure.problems.some((problem) => problem.code === "requirement-id-unknown")).toBe(false);
  });

  it("1 試行目が形で落ち 2 試行目が一覧に無い ID なら、unmet・試行 2（最後の試行で決まる。Issue #1060）", async () => {
    const { outcome } = runListCheck([BAD_SHAPE, UNKNOWN_CLAIM]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems).toEqual([
      { field: "unwritable[0].requirementId", code: "requirement-id-unknown", message: LIST_MESSAGE },
    ]);
  });

  it("1 試行目が一覧に無い ID で 2 試行目が制約の誤りなら、unmet・試行 2・制約の誤り（最後の試行で決まる。Issue #1060）", async () => {
    const { outcome } = runListCheck([UNKNOWN_CLAIM, MIXED_CONSTRAINT]);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe("unmet");
    if (result.failure.kind !== "unmet") return;
    expect(result.failure.attempts).toBe(2);
    expect(result.failure.problems.map((problem) => problem.code)).toEqual(["constraint-id-missing"]);
    expect(result.failure.problems.some((problem) => problem.code === "requirement-id-unknown")).toBe(false);
  });

  it("新しい入力を渡さなければ、一覧に無い ID でも照合せず 1 回で通る（既存の経路を変えない）", async () => {
    const recording = createRecordingClient([
      { kind: "structured" as const, output: UNKNOWN_CLAIM, usage: undefined },
    ]);
    const shapeRejections: ShapeRejection[] = [];
    const outcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
    });
    expect(outcome.ok).toBe(true);
    expect(recording.structured).toHaveLength(1);
    expect(shapeRejections).toEqual([]);
  });

  it("新しい入力を渡しても、1 回目の要求はバイト列で変わらない（schema・データを足さない）", async () => {
    const bare = createRecordingClient([
      { kind: "structured" as const, output: KNOWN_CLAIM, usage: undefined },
    ]);
    const checked = createRecordingClient([
      { kind: "structured" as const, output: KNOWN_CLAIM, usage: undefined },
    ]);
    const baseOutcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(bare.client, { maxAttempts: 1 }),
    });
    const checkedOutcome = await runSurface({
      list: REQUIREMENT_LIST,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(checked.client, { maxAttempts: 1 }),
      checkListRequirementIds: true,
    });
    expect(baseOutcome.ok).toBe(true);
    expect(checkedOutcome.ok).toBe(true);
    expect(JSON.stringify(checked.structured[0])).toBe(JSON.stringify(bare.structured[0]));
    expect(checked.structured[0]?.schemaName).toBe(SURFACE_SCHEMA_NAME);
    expect(checked.structured[0]?.schema).toBe(SURFACE_SCHEMA);
  });

  it("checkSurfaceTargets の 4 つ目の引数で文だけを差し替え、符号は requirement-id-unknown のまま", () => {
    const checked = checkSurfaceOutput(UNKNOWN_CLAIM);
    if (!checked.ok) throw new Error("題材の応答が不正です");
    const target = checkSurfaceTargets(checked.value, new Set(["R-1"]), undefined, LIST_MESSAGE);
    expect(target.problems).toEqual([
      { field: "unwritable[0].requirementId", code: "requirement-id-unknown", message: LIST_MESSAGE },
    ]);
  });
});
