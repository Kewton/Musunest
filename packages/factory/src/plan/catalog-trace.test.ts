// 目録の判定の値と、答え由来の要件の系統の根の記録（plan/catalog-trace.ts）の unit テスト
// （Issue #1007）。**偽物の判定で回す。実 API は呼ばない。**
import { describe, expect, it } from "vitest";
import type { Judge, JudgeAnswer, JudgeRequest } from "../judge.js";
import {
  CATALOG_FACETS,
  catalogAppliesQuestionName,
  catalogGateQuestionName,
  catalogQuestionName,
  runCatalog,
  type CatalogRequirement,
} from "./catalog.js";
import {
  ancestorRequirementIdsOf,
  answerLineageOf,
  buildAnswerLineageRow,
  buildAnswerLineageRows,
  buildCatalogTraceRows,
  catalogTargetKey,
} from "./catalog-trace.js";
import { surfaceAnswerLineage, type PlanAnswerClosure, type PlanAnswerClosureIssue } from "./run-plan.js";

const THRESHOLD = 0.6;
const SOURCE = "件数を合計する。一覧を出す。";

const noul = (value: number): JudgeAnswer => ({ kind: "noul", noul: value });

/** 用意した答えだけを返す偽物（答えの無い問いは「不明」を作るため、返さない） */
function judgeWith(answers: Readonly<Record<string, JudgeAnswer>>): Judge {
  return {
    async judge(request: JudgeRequest) {
      const out: Record<string, JudgeAnswer> = {};
      for (const name of Object.keys(request.questions)) {
        const answer = answers[name];
        if (answer !== undefined) out[name] = answer;
      }
      return { answers: out, inputTokens: 0, model: "custom-judge", answeredBy: "fake" };
    },
  };
}

function catalogAnswersFor(
  requirementId: string,
  values: { readonly gate?: number; readonly applies?: number; readonly specified?: number },
): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {};
  if (values.gate !== undefined) answers[catalogGateQuestionName(requirementId)] = noul(values.gate);
  for (const facet of CATALOG_FACETS) {
    if (values.applies !== undefined) {
      answers[catalogAppliesQuestionName(requirementId, facet.id)] = noul(values.applies);
    }
    if (values.specified !== undefined) {
      answers[catalogQuestionName(requirementId, facet.id)] = noul(values.specified);
    }
  }
  return answers;
}

const REQUIREMENTS: readonly CatalogRequirement[] = [
  { id: "R-1", text: "件数を合計する" },
  { id: "R-2", text: "一覧を出す" },
];

/** 閉じた事項 1 つ（Issue #1007 の試験用。既定は主の事項） */
function closureIssue(requirementId: string | null, how: "main" | "also" = "main"): PlanAnswerClosureIssue {
  return { issueId: `OI:${requirementId ?? "none"}`, how, requirementId, facetId: null };
}

/** 答え 1 つぶんの閉じた記録（答え由来の要件 `R:<答えの ID>` を持つ） */
function closure(
  answerId: string,
  requirementId: string | null,
  options: { readonly answerRequirementId?: string | null } = {},
): PlanAnswerClosure {
  return {
    answerId,
    questionId: `Q:${answerId}`,
    revision: 1,
    answerRequirementId: options.answerRequirementId === undefined ? `R:${answerId}` : options.answerRequirementId,
    closed: [closureIssue(requirementId)],
  };
}

/** 主の行と `alsoCloses` の行を明示して、答え 1 つぶんの閉じた記録を組む（Issue #1035） */
function closureWithRows(
  answerId: string,
  rows: readonly { readonly requirementId: string | null; readonly how?: "main" | "also" }[],
): PlanAnswerClosure {
  return {
    answerId,
    questionId: `Q:${answerId}`,
    revision: 1,
    answerRequirementId: `R:${answerId}`,
    closed: rows.map((row, index) => ({
      issueId: `OI:${answerId}:${index}`,
      how: row.how ?? "main",
      requirementId: row.requirementId,
      facetId: null,
    })),
  };
}

describe("目録の行（Issue #1007）", () => {
  it("初回の行が「点検した要件の数 × 観点の数」だけあり、門・当てはまる・決まっているの値と状態が偽の判定の答えと等しく、欠けた答えは null で 0 と区別される", async () => {
    const judge = judgeWith({
      ...catalogAnswersFor("R-1", { gate: 0.9, applies: 1, specified: 0.2 }),
      // R-2 は門を答えない（null）。当てはまるは editable-by だけ既知の 0（「当てはまらない」）
      [catalogAppliesQuestionName("R-2", "editable-by")]: noul(0),
    });
    const result = await runCatalog({ requirements: REQUIREMENTS, judge, source: SOURCE, threshold: THRESHOLD });
    const rows = buildCatalogTraceRows({
      targets: result.trace ?? [],
      check: 1,
      round: 1,
      opened: new Set(
        result.unspecified.map((facet) => catalogTargetKey(facet.requirementId, facet.facetId)),
      ),
      inherited: new Map(),
    });

    // 要件 2 件 × 観点 6 つ
    expect(rows).toHaveLength(REQUIREMENTS.length * CATALOG_FACETS.length);
    expect(rows.map((row) => row.check)).toEqual(Array(rows.length).fill(1));
    expect(rows.map((row) => row.round)).toEqual(Array(rows.length).fill(1));

    // R-1 はすべて既知の値で、開いている（未指定）→ opened
    const r1 = rows.filter((row) => row.requirementId === "R-1");
    expect(r1).toHaveLength(CATALOG_FACETS.length);
    expect(
      r1.every(
        (row) =>
          row.gate === 0.9 &&
          row.applies === 1 &&
          row.specified === 0.2 &&
          row.status === "開いている" &&
          row.disposition === "opened",
      ),
    ).toBe(true);

    // R-2 の editable-by は既知の 0（null ではない）。指定の答えが無いので決まっているは null
    const zero = rows.find((row) => row.requirementId === "R-2" && row.facetId === "editable-by");
    expect(zero?.gate).toBeNull();
    expect(zero?.applies).toBe(0);
    expect(zero?.applies).not.toBeNull();
    expect(zero?.specified).toBeNull();
    expect(zero?.status).toBe("当てはまらない");

    // 門が欠けた R-2 の集計の観点は「判定不明」で、値は null（0 と区別）
    const unknown = rows.find((row) => row.requirementId === "R-2" && row.facetId === "aggregation");
    expect(unknown?.gate).toBeNull();
    expect(unknown?.applies).toBeNull();
    expect(unknown?.specified).toBeNull();
    expect(unknown?.status).toBe("判定不明");
  });

  it("差分の行で opened・inherited（種類つき）・not-open が分かれ、行の数が点検した要件の数 × 観点の数と等しい", async () => {
    const judge = judgeWith({});
    const result = await runCatalog({
      requirements: [
        { id: "R:A:Q1-1", text: "全員を数える" },
        { id: "R:A:Q1-2", text: "今日の分を数える" },
      ],
      judge,
      source: SOURCE,
      threshold: THRESHOLD,
    });
    const openedKey = catalogTargetKey("R:A:Q1-1", "aggregation");
    const inheritedKey = catalogTargetKey("R:A:Q1-2", "period");
    const rows = buildCatalogTraceRows({
      targets: result.trace ?? [],
      check: 2,
      round: 2,
      opened: new Set([openedKey]),
      inherited: new Map([[inheritedKey, "a"]]),
    });

    expect(rows).toHaveLength(2 * CATALOG_FACETS.length);
    expect(rows.every((row) => row.check === 2 && row.round === 2)).toBe(true);
    expect(rows.filter((row) => row.disposition === "opened").map((row) => row.requirementId)).toEqual([
      "R:A:Q1-1",
    ]);
    const inherited = rows.filter((row) => row.disposition === "inherited");
    expect(inherited).toHaveLength(1);
    expect(inherited[0]).toMatchObject({ requirementId: "R:A:Q1-2", facetId: "period", inheritKind: "a" });
    // 引き継ぎの種類は、引き継いだ行だけが持つ
    expect(rows.filter((row) => row.disposition !== "inherited").every((row) => !("inheritKind" in row))).toBe(true);
    expect(rows.filter((row) => row.disposition === "not-open")).toHaveLength(2 * CATALOG_FACETS.length - 2);
  });

  it("既定を当てなかった行だけが、根拠の祖先の要件 ID を持ち、省いたときはどの行も持たない（Issue #1021）", async () => {
    const judge = judgeWith({});
    const result = await runCatalog({
      requirements: [
        { id: "R:A:Q1-1", text: "全員を数える" },
        { id: "R:A:Q1-2", text: "今日の分を数える" },
      ],
      judge,
      source: SOURCE,
      threshold: THRESHOLD,
    });
    const suppressedKey = catalogTargetKey("R:A:Q1-1", "period");
    const rows = buildCatalogTraceRows({
      targets: result.trace ?? [],
      check: 2,
      round: 2,
      opened: new Set([suppressedKey]),
      inherited: new Map(),
      suppressedByAncestor: new Map([[suppressedKey, "R-1"]]),
    });
    const suppressed = rows.find((row) => row.requirementId === "R:A:Q1-1" && row.facetId === "period");
    expect(suppressed?.defaultAncestorRequirementId).toBe("R-1");
    // 当てなかった行だけが持つ
    expect(rows.filter((row) => row.defaultAncestorRequirementId !== undefined)).toHaveLength(1);
    // 省くと（初回の目録など）どの行も持たない
    const without = buildCatalogTraceRows({
      targets: result.trace ?? [],
      check: 1,
      round: 1,
      opened: new Set(),
      inherited: new Map(),
    });
    expect(without.every((row) => row.defaultAncestorRequirementId === undefined)).toBe(true);
  });
});

describe("答え由来の要件の系統の行（Issue #1007）", () => {
  it("主の事項が目録の事項のときも、洗い出しの事項のときも、その対象の要件を親にする", () => {
    const catalogMain = closure("A:Q1-1", "R-1");
    expect(buildAnswerLineageRow({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      answerClosures: [catalogMain],
    })).toEqual({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      parentRequirementId: "R-1",
      rootRequirementId: "R-1",
      depth: 1,
    });

    const surfaceMain = {
      ...closure("A:Q1-1", "R-2"),
      closed: [{ ...closureIssue("R-2"), issueId: "OI-surface-1" }],
    };
    expect(buildAnswerLineageRow({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      answerClosures: [surfaceMain],
    })).toMatchObject({ parentRequirementId: "R-2", rootRequirementId: "R-2", depth: 1 });
  });

  it("主の事項が対象の要件を持たないときは、親も根も null・深さ 0", () => {
    expect(buildAnswerLineageRow({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      answerClosures: [closure("A:Q1-1", null)],
    })).toEqual({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      parentRequirementId: null,
      rootRequirementId: null,
      depth: 0,
    });
  });

  it("3 往復で根まで辿るとき、根は答え由来でない要件で深さは 3", () => {
    const chain = [
      closure("A:1", "R:A:2"),
      closure("A:2", "R:A:3"),
      closure("A:3", "R-1"),
    ];
    expect(buildAnswerLineageRow({ answerId: "A:1", requirementId: "R:A:1", answerClosures: chain })).toEqual({
      answerId: "A:1",
      requirementId: "R:A:1",
      parentRequirementId: "R:A:2",
      rootRequirementId: "R-1",
      depth: 3,
    });
    // 途中の答えも同じ辿り方で、深さが 1 ずつ減る
    expect(buildAnswerLineageRow({ answerId: "A:2", requirementId: "R:A:2", answerClosures: chain })).toMatchObject({
      parentRequirementId: "R:A:3",
      rootRequirementId: "R-1",
      depth: 2,
    });
    expect(buildAnswerLineageRow({ answerId: "A:3", requirementId: "R:A:3", answerClosures: chain })).toMatchObject({
      parentRequirementId: "R-1",
      rootRequirementId: "R-1",
      depth: 1,
    });
  });

  it("同じ記録が循環していても止まり、根は null になる", () => {
    const cycle = [closure("A:1", "R:A:2"), closure("A:2", "R:A:1")];
    const row = buildAnswerLineageRow({ answerId: "A:1", requirementId: "R:A:1", answerClosures: cycle });
    expect(row).toMatchObject({ parentRequirementId: "R:A:2", rootRequirementId: null, depth: 2 });
    // 辿る答えの並びも循環で止まる（2 度たどらない）
    expect(answerLineageOf("R:A:1", cycle)).toEqual(["A:1", "A:2"]);
  });

  it("系統を導く関数が、前の答えとの関係の照合（Issue #938）が使う系統と、同じ入力で同じ答えの並びを返す", () => {
    const chain = [closure("A:1", "R:A:2"), closure("A:2", "R:A:3"), closure("A:3", "R-1")];
    expect(answerLineageOf("R:A:1", chain)).toEqual(surfaceAnswerLineage("R:A:1", chain));
    expect(answerLineageOf("R:A:3", chain)).toEqual(surfaceAnswerLineage("R:A:3", chain));
    const cycle = [closure("A:1", "R:A:2"), closure("A:2", "R:A:1")];
    expect(answerLineageOf("R:A:1", cycle)).toEqual(surfaceAnswerLineage("R:A:1", cycle));
    // 答え由来でない要件は空
    expect(answerLineageOf("R-1", chain)).toEqual(surfaceAnswerLineage("R-1", chain));
  });

  it("祖先の並びが、系統の関数（`surfaceAnswerLineage`）と同じ並びから導かれる（親より上の近い順）", () => {
    const chain = [closure("A:1", "R:A:2"), closure("A:2", "R:A:3"), closure("A:3", "R-1")];
    // 系統の答えの並びは [A:1, A:2, A:3]。各答えの主の要件は [R:A:2, R:A:3, R-1]。
    // 親より上は、その 2 件目から（近い順）
    expect(ancestorRequirementIdsOf("R:A:1", chain)).toEqual(["R:A:3", "R-1"]);
    // 系統の照合（#938）の並びを先頭から 1 つずつ送り、主の要件を引いたものと一致する
    const lineage = surfaceAnswerLineage("R:A:1", chain);
    expect(lineage).toEqual(["A:1", "A:2", "A:3"]);
    // 循環しても止まり、**循環を閉じる要件を候補に戻さない**（Issue #1016 の 6）。
    // `R:A:1 → R:A:2 → R:A:1` の系統の並びは [A:1, A:2] で止まる。最後の答え A:2 の主の要件は R:A:1（辿り始め）
    // ——再訪なので候補に入れず、祖先は空になる（自身を祖先として返さない）。
    const cycle = [closure("A:1", "R:A:2"), closure("A:2", "R:A:1")];
    expect(surfaceAnswerLineage("R:A:1", cycle)).toEqual(["A:1", "A:2"]);
    expect(ancestorRequirementIdsOf("R:A:1", cycle)).toEqual([]);
    // **親の要件 ID も初めから再訪の集合に入れる**（Review 指摘 6）。閉鎖記録 `A1→A2→A3→A2` では、
    // 既に通った親 R:A:2 が祖先列に戻らない（辿り始めだけでは足りない）。
    const revisitParent = [closure("A:1", "R:A:2"), closure("A:2", "R:A:3"), closure("A:3", "R:A:2")];
    expect(surfaceAnswerLineage("R:A:1", revisitParent)).toEqual(["A:1", "A:2", "A:3"]);
    expect(ancestorRequirementIdsOf("R:A:1", revisitParent)).toEqual(["R:A:3"]);
    // 答え由来でない要件は空
    expect(ancestorRequirementIdsOf("R-1", chain)).toEqual([]);
  });

  it("答え由来の要件ごとに 1 行を、受理した答えの順に作る（要件を持たない答えは作らない）", () => {
    const closures = [
      closure("A:1", "R-1"),
      closure("A:2", "R:A:1"),
      closure("A:3", "R-1", { answerRequirementId: null }),
    ];
    expect(buildAnswerLineageRows(closures)).toEqual([
      {
        answerId: "A:1",
        requirementId: "R:A:1",
        parentRequirementId: "R-1",
        rootRequirementId: "R-1",
        depth: 1,
      },
      {
        answerId: "A:2",
        requirementId: "R:A:2",
        parentRequirementId: "R:A:1",
        rootRequirementId: "R-1",
        depth: 2,
      },
    ]);
  });
});

// ── Issue #1035：主の事項に要件が無いとき、alsoCloses の要件が 1 つに定まれば系統の親にする ──────
describe("主の事項に要件が無いとき、alsoCloses の要件が 1 つに定まれば系統の親にする（Issue #1035）", () => {
  it("主の要件が null で、also の要件が 1 つなら、その要件を親にして根と深さ 1 を組む", () => {
    const closures = [
      closureWithRows("A:Q1-1", [{ requirementId: null }, { requirementId: "R-1", how: "also" }]),
    ];
    expect(
      buildAnswerLineageRow({ answerId: "A:Q1-1", requirementId: "R:A:Q1-1", answerClosures: closures }),
    ).toEqual({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      parentRequirementId: "R-1",
      rootRequirementId: "R-1",
      depth: 1,
    });
  });

  it("also が 2 つの別の要件なら、親も根も null・深さ 0（決めない）", () => {
    const closures = [
      closureWithRows("A:Q1-1", [
        { requirementId: null },
        { requirementId: "R-1", how: "also" },
        { requirementId: "R-2", how: "also" },
      ]),
    ];
    expect(
      buildAnswerLineageRow({ answerId: "A:Q1-1", requirementId: "R:A:Q1-1", answerClosures: closures }),
    ).toEqual({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      parentRequirementId: null,
      rootRequirementId: null,
      depth: 0,
    });
  });

  it("also の行に同じ要件が重複しても、null を除いた集合が 1 つなら、その要件を親にする", () => {
    // 主の行は要件を持たず、also の行の要件は [null, R-1, R-1]（重複。null を除くと R-1 だけ）
    const closures = [
      closureWithRows("A:Q1-1", [
        { requirementId: null },
        { requirementId: null, how: "also" },
        { requirementId: "R-1", how: "also" },
        { requirementId: "R-1", how: "also" },
      ]),
    ];
    expect(
      buildAnswerLineageRow({ answerId: "A:Q1-1", requirementId: "R:A:Q1-1", answerClosures: closures }),
    ).toMatchObject({ parentRequirementId: "R-1", rootRequirementId: "R-1", depth: 1 });
  });

  it("also の行に null が複数あっても、null を除いた集合が 1 つなら、その要件を親にする", () => {
    // 主の行は要件を持たず、also の行の要件は [null, null, R-1]（null を除くと R-1 だけ）
    const closures = [
      closureWithRows("A:Q1-1", [
        { requirementId: null },
        { requirementId: null, how: "also" },
        { requirementId: null, how: "also" },
        { requirementId: "R-1", how: "also" },
      ]),
    ];
    expect(
      buildAnswerLineageRow({ answerId: "A:Q1-1", requirementId: "R:A:Q1-1", answerClosures: closures }),
    ).toMatchObject({ parentRequirementId: "R-1", rootRequirementId: "R-1", depth: 1 });
  });

  it("also が無ければ、今までどおり親も根も null・深さ 0", () => {
    expect(
      buildAnswerLineageRow({
        answerId: "A:Q1-1",
        requirementId: "R:A:Q1-1",
        answerClosures: [closure("A:Q1-1", null)],
      }),
    ).toEqual({
      answerId: "A:Q1-1",
      requirementId: "R:A:Q1-1",
      parentRequirementId: null,
      rootRequirementId: null,
      depth: 0,
    });
  });

  it("主の要件があり、also が別の要件なら、今までどおり主の要件を親にする", () => {
    const closures = [
      closureWithRows("A:Q1-1", [
        { requirementId: "R-1" },
        { requirementId: "R-2", how: "also" },
      ]),
    ];
    expect(
      buildAnswerLineageRow({ answerId: "A:Q1-1", requirementId: "R:A:Q1-1", answerClosures: closures }),
    ).toMatchObject({ parentRequirementId: "R-1", rootRequirementId: "R-1", depth: 1 });
  });

  it("also の要件が答え由来なら、系統がその答えへ伸び、祖先の並びがその主の要件を指す", () => {
    const closures = [
      closureWithRows("A:Q1-1", [{ requirementId: null }, { requirementId: "R:Y", how: "also" }]),
      closure("Y", "R-1"),
    ];
    expect(surfaceAnswerLineage("R:A:Q1-1", closures)).toEqual(["A:Q1-1", "Y"]);
    expect(ancestorRequirementIdsOf("R:A:Q1-1", closures)).toEqual(["R-1"]);
    // 系統の行も、also の答えの主の要件を親にして深さ 2 になる
    expect(
      buildAnswerLineageRow({ answerId: "A:Q1-1", requirementId: "R:A:Q1-1", answerClosures: closures }),
    ).toMatchObject({ parentRequirementId: "R:Y", rootRequirementId: "R-1", depth: 2 });
  });

  it("子孫では、also から親を取った答えまで辿り、根はその also の要件・深さ 2 になる", () => {
    const closures = [
      // 子孫 D の主は R:X。X の主は要件を持たず、also が P（R-1）
      closureWithRows("D", [{ requirementId: "R:X" }]),
      closureWithRows("X", [{ requirementId: null }, { requirementId: "R-1", how: "also" }]),
    ];
    expect(
      buildAnswerLineageRow({ answerId: "D", requirementId: "R:D", answerClosures: closures }),
    ).toEqual({
      answerId: "D",
      requirementId: "R:D",
      parentRequirementId: "R:X",
      rootRequirementId: "R-1",
      depth: 2,
    });
    expect(ancestorRequirementIdsOf("R:D", closures)).toEqual(["R-1"]);
  });
});
