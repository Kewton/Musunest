// 語彙の決めどころの目録（plan/catalog.ts）の unit テスト（04-plan-agent.md §3 P3・05-judge-model.md §3・
// Issue #366・#384）。
//
// **偽物の判定で回す。実 API は呼ばない。** ここで固定したいのは 7 つ。
//   1. 「当てはまる」が閾値未満の観点は、「決まっている」が低くても未指定にしない（Issue #366）
//   2. 「当てはまる」が閾値以上で「決まっている」が閾値未満の観点だけを未指定にする（ちょうどは指定と見なす）
//   3. 未指定の観点は、目録の `critical` をそのまま持ち、未解決の事項の文に要件の ID と文が入る
//   4. 要件ごとの門と、要件 × 観点 × 2 問を 1 回の呼び出しで聞く（扇形）
//   5. 要件が無ければ判定を呼ばない
//   6. 集計の門（Issue #384）——門の値が「1 − 閾値」以下なら集計の観点を未解決にせず、閾値以上なら今まで
//      どおり。その間と不明（答えが無い・Noul でない・範囲の外）は門を開けて今までどおり扱う
//   7. 観点の説明と 3 つの問いの文が決めた文と一致する
import { describe, expect, it } from "vitest";
import { createFakeJudge } from "../judge-fake.js";
import type { Judge, JudgeAnswer, JudgeQuestion, JudgeRequest } from "../judge.js";
import {
  CATALOG_AGGREGATION_FACET_IDS,
  CATALOG_FACETS,
  CATALOG_TARGET_STATUSES,
  INHERIT_FACET_KINDS,
  INHERIT_FACET_MISSES,
  ROOT_DEFAULT_CLOSURE_FACET_IDS,
  ROOT_DEFAULT_ROW_KINDS,
  ancestorAnsweredOutcome,
  ancestorDefaultOutcome,
  catalogAppliesQuestionName,
  catalogDefaultOf,
  catalogGateQuestionName,
  catalogOpenIssue,
  catalogQuestionName,
  inheritFacetsForAnswer,
  inheritedFacetAnswerOf,
  rootDefaultClosureOutcome,
  rootDefaultRowKindOf,
  runCatalog,
  type CatalogFacet,
  type FacetDefaultMatch,
  type CatalogRequirement,
  type InheritFacetInput,
  type InheritFacetIssueRow,
  type InheritFacetKind,
  type InheritFacetPrevious,
  type InheritedFacet,
  type RootDefaultClosureInput,
  type RootDefaultClosureRow,
  type RootDefaultRowFacts,
} from "./catalog.js";
import { ancestorRequirementIdsOf, catalogTargetKey } from "./catalog-trace.js";
import type { PlanAnswerClosure } from "./run-plan.js";

/** 答え 1 つぶんの閉じた記録（主の行のみ。実際の閉鎖記録として系統を導くのに使う。Issue #1016 の 6） */
function answerClosure(answerId: string, requirementId: string): PlanAnswerClosure {
  return {
    answerId,
    questionId: `Q:${answerId}`,
    revision: 1,
    answerRequirementId: `R:${answerId}`,
    closed: [{ issueId: `OI:${answerId}`, how: "main", requirementId, facetId: null }],
  };
}

const NOUL_THRESHOLD = 0.6;

/** 依頼文（原文）。「決まっているか」の state に入り、要件の文が決まっているかを判定する材料になる */
const SOURCE = "件数を合計する。一覧を出す。";

/** 集計の観点でない（門によらず当てはまりで決まる）観点の ID を、目録の順で並べたもの */
const OTHER_FACET_IDS = CATALOG_FACETS.filter(
  (facet) => !CATALOG_AGGREGATION_FACET_IDS.has(facet.id),
).map((facet) => facet.id);

/** 観点の英語の説明（Issue #384。決めた文と一致することを確かめる） */
const POINTS: Readonly<Record<string, string>> = {
  aggregation: "what is counted and how it is shown (count records, add up a quantity, average, ...)",
  period: "which time period is covered (from when to when)",
  "current-period": "whether the current period (e.g. this month) is included",
  "counted-state": "which states of records are counted (e.g. only meetings that were actually held)",
  "include-zero": "whether items with zero results are still shown",
  "editable-by": "who may edit or delete the records afterwards",
};

/** 「当てはまるか」の問いの文（Issue #384） */
const APPLIES_QUESTION =
  "Is `point` relevant to building `requirement`, i.e. would the app behave differently depending on how `point` is decided for this requirement?";

/** 「決まっているか」の問いの文（`source` は state の原文の欄の名前。Issue #384） */
const SPECIFIED_QUESTION = "Does `source` or `requirement` already decide `point` for this requirement?";

/** 門の問いの文（Issue #384） */
const GATE_QUESTION =
  "Does `requirement` ask the app to count, add up or otherwise compute a figure from records, or to show such a computed figure?";

const noul = (value: number): JudgeAnswer => ({ kind: "noul", noul: value });

/** 問いの `instructions` を写像として読む（object でないときは undefined） */
function instructionsOf(question: JudgeQuestion | undefined): Record<string, unknown> | undefined {
  const instructions = question?.instructions;
  return typeof instructions === "object" ? (instructions as Record<string, unknown>) : undefined;
}

/**
 * 要件 1 件ぶんの全問に確率を割り当てた答えを作る。**門の値は既定で 1**（閾値以上＝今までどおり）に
 * するので、門を明示しない既存の試験は今までどおりの当てはまり・決まっているで決まる。
 */
function uniformAnswers(
  requirementId: string,
  values: { readonly applies: number; readonly specified: number; readonly gate?: number },
): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {
    [catalogGateQuestionName(requirementId)]: noul(values.gate ?? 1),
  };
  for (const facet of CATALOG_FACETS) {
    answers[catalogAppliesQuestionName(requirementId, facet.id)] = noul(values.applies);
    answers[catalogQuestionName(requirementId, facet.id)] = noul(values.specified);
  }
  return answers;
}

/** 問いの答えを返しつつ、受け取った要求を残す偽物 */
function recordingJudge(answers: Readonly<Record<string, JudgeAnswer>>): {
  readonly judge: Judge;
  readonly requests: JudgeRequest[];
} {
  const inner = createFakeJudge(answers, { model: "fake-judge" });
  const requests: JudgeRequest[] = [];
  return {
    judge: {
      async judge(request: JudgeRequest) {
        requests.push(request);
        return inner.judge(request);
      },
    },
    requests,
  };
}

/**
 * 用意した答えを**そのまま**返す偽物。偽物の判定（`createFakeJudge`）は答えの無い問いを誤りにするので、
 * 「答えが無い」「Noul でない」「範囲の外」を試すにはこちらを使う。
 */
function customJudge(answers: Readonly<Record<string, JudgeAnswer | undefined>>): {
  readonly judge: Judge;
  readonly requests: JudgeRequest[];
} {
  const requests: JudgeRequest[] = [];
  return {
    judge: {
      async judge(request: JudgeRequest) {
        requests.push(request);
        const out: Record<string, JudgeAnswer> = {};
        for (const name of Object.keys(request.questions)) {
          const answer = answers[name];
          if (answer !== undefined) out[name] = answer;
        }
        return { answers: out, inputTokens: 0, model: "custom-judge", answeredBy: "fake" };
      },
    },
    requests,
  };
}

const REQUIREMENTS: readonly CatalogRequirement[] = [
  { id: "R-1", text: "件数を合計する" },
  { id: "R-2", text: "一覧を出す" },
];

/** 要件 1 件ぶんの目録を回す（門の値を指定できる） */
async function runOne(
  values: { readonly applies: number; readonly specified: number; readonly gate?: number },
  threshold = NOUL_THRESHOLD,
): Promise<Awaited<ReturnType<typeof runCatalog>>> {
  const { judge } = recordingJudge(uniformAnswers("R-1", values));
  return runCatalog({
    requirements: [{ id: "R-1", text: "件数を合計する" }],
    judge,
    source: SOURCE,
    threshold,
  });
}

describe("語彙の決めどころの目録（04 §3 P3・05 §3・Issue #366）", () => {
  it("すべて当てはまり、すべて指定されていれば、未指定は無い", async () => {
    const answers = {
      ...uniformAnswers("R-1", { applies: 1, specified: 1 }),
      ...uniformAnswers("R-2", { applies: 1, specified: 0.9 }),
    };
    const { judge } = recordingJudge(answers);
    const result = await runCatalog({ requirements: REQUIREMENTS, judge, source: SOURCE, threshold: NOUL_THRESHOLD });
    expect(result.unspecified).toEqual([]);
  });

  it("「当てはまる」が閾値未満の観点は、「決まっている」が低くても未指定にしない", async () => {
    const { judge } = recordingJudge(uniformAnswers("R-2", { applies: 0.2, specified: 0 }));
    const result = await runCatalog({
      requirements: [{ id: "R-2", text: "件数を合計する" }],
      judge,
      source: SOURCE,
      threshold: NOUL_THRESHOLD,
    });
    expect(result.unspecified).toEqual([]);
  });

  it("「当てはまる」が閾値以上で「決まっている」が閾値未満の観点だけを未指定にし、目録の critical を持たせる", async () => {
    const result = await runOne({ applies: 1, specified: 0.2 });
    // 目録の順に並ぶ
    expect(result.unspecified.map((facet) => facet.facetId)).toEqual(CATALOG_FACETS.map((facet) => facet.id));
    expect(result.unspecified.every((facet) => facet.requirementId === "R-1")).toBe(true);
    expect(result.unspecified.every((facet) => facet.requirementText === "件数を合計する")).toBe(true);
    expect(result.unspecified.every((facet) => facet.specified === 0.2)).toBe(true);
    // critical は目録から写す
    const aggregation = result.unspecified.find((facet) => facet.facetId === "aggregation");
    expect(aggregation?.critical).toBe(true);
    const period = result.unspecified.find((facet) => facet.facetId === "period");
    expect(period?.critical).toBe(false);
  });

  it("閾値ちょうどは当てはまると指定の両方と見なし、未指定にしない（境目）", async () => {
    const result = await runOne({ applies: NOUL_THRESHOLD, specified: NOUL_THRESHOLD });
    expect(result.unspecified).toEqual([]);
  });

  it("要件ごとの門と、要件 × 観点 × 2 問を 1 回の呼び出しで聞く（扇形）", async () => {
    const answers = {
      ...uniformAnswers("R-1", { applies: 1, specified: 1 }),
      ...uniformAnswers("R-2", { applies: 1, specified: 1 }),
    };
    const { judge, requests } = recordingJudge(answers);
    await runCatalog({ requirements: REQUIREMENTS, judge, source: SOURCE, threshold: NOUL_THRESHOLD });
    expect(requests).toHaveLength(1);
    expect(Object.keys(requests[0]?.questions ?? {})).toHaveLength(
      REQUIREMENTS.length * (CATALOG_FACETS.length * 2 + 1),
    );
    expect(requests[0]?.questions[catalogGateQuestionName("R-1")]).toMatchObject({ kind: "noul" });
    expect(requests[0]?.questions[catalogAppliesQuestionName("R-1", "aggregation")]).toMatchObject({ kind: "noul" });
    expect(requests[0]?.questions[catalogQuestionName("R-1", "aggregation")]).toMatchObject({ kind: "noul" });
    expect(Object.keys(requests[0]?.questions ?? {})).toContain(catalogGateQuestionName("R-2"));
    expect(Object.keys(requests[0]?.questions ?? {})).toContain(catalogAppliesQuestionName("R-2", "editable-by"));
    expect(Object.keys(requests[0]?.questions ?? {})).toContain(catalogQuestionName("R-2", "editable-by"));
  });

  it("「決まっているか」の呼び出しの state に依頼文（原文）を入れる（Issue #376）", async () => {
    const answers = {
      ...uniformAnswers("R-1", { applies: 1, specified: 1 }),
      ...uniformAnswers("R-2", { applies: 1, specified: 1 }),
    };
    const { judge, requests } = recordingJudge(answers);
    await runCatalog({ requirements: REQUIREMENTS, judge, source: SOURCE, threshold: NOUL_THRESHOLD });
    expect(requests[0]?.state).toMatchObject({ source: SOURCE });
  });

  it("問いの instructions は object で、対象の要件の文・観点の英語の説明・英語の問いを載せる（Issue #376）", async () => {
    const answers = {
      ...uniformAnswers("R-1", { applies: 1, specified: 1 }),
      ...uniformAnswers("R-2", { applies: 1, specified: 1 }),
    };
    const { judge, requests } = recordingJudge(answers);
    await runCatalog({ requirements: REQUIREMENTS, judge, source: SOURCE, threshold: NOUL_THRESHOLD });

    const questions = requests[0]?.questions ?? {};
    const applies1 = questions[catalogAppliesQuestionName("R-1", "aggregation")];
    const specified1 = questions[catalogQuestionName("R-1", "aggregation")];
    const specified2 = questions[catalogQuestionName("R-2", "aggregation")];

    // instructions は object（対象の文を問いの中に載せる）
    expect(applies1?.instructions).toBeTypeOf("object");
    expect(specified1?.instructions).toMatchObject({
      requirement: "件数を合計する",
      point: expect.stringContaining("count"),
    });
    // 「当てはまるか」の問いにも、同じ対象の要件の文が入る
    expect(instructionsOf(applies1)?.requirement).toBe("件数を合計する");
    // 問いの文は英語（両方の問いとも）
    expect(instructionsOf(applies1)?.question).toMatch(/^[\x20-\x7E]+$/);
    const questionText = instructionsOf(specified1)?.question;
    expect(typeof questionText).toBe("string");
    expect(String(questionText)).toMatch(/^[\x20-\x7E]+$/);
    // 同じ呼び出しの中の 2 つの問い（R-1 と R-2）で、対象の文が別々になる
    expect(instructionsOf(specified2)).toMatchObject({ requirement: "一覧を出す" });
    expect(instructionsOf(specified1)?.requirement).not.toBe(instructionsOf(specified2)?.requirement);
  });

  it("要件が無ければ、判定を呼ばずに空を返す", async () => {
    const { judge, requests } = recordingJudge({});
    const result = await runCatalog({ requirements: [], judge, source: SOURCE, threshold: NOUL_THRESHOLD });
    expect(requests).toEqual([]);
    expect(result).toEqual({ unspecified: [], judgments: [], reviewed: [] });
  });

  it("判定の記録に、当てはまるかと決まっているかの両方の分を残す", async () => {
    const result = await runOne({ applies: 0.9, specified: 0.3 });
    const forFacet = result.judgments.filter((judgment) => judgment.questionId.endsWith(":aggregation"));
    expect(forFacet).toEqual([
      {
        questionId: catalogAppliesQuestionName("R-1", "aggregation"),
        kind: "applies",
        value: 0.9,
        model: "fake-judge",
        answeredBy: "fake",
      },
      {
        questionId: catalogQuestionName("R-1", "aggregation"),
        kind: "specified",
        value: 0.3,
        model: "fake-judge",
        answeredBy: "fake",
      },
    ]);
  });

  it("未指定の観点は、未解決の事項（open）に写せ、文に要件の ID と文が入る", async () => {
    const result = await runOne({ applies: 1, specified: 0.1 });
    const first = result.unspecified[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(catalogOpenIssue(first)).toEqual({
      id: `OI:${catalogQuestionName("R-1", first.facetId)}`,
      text: `要件 R-1「件数を合計する」について：${first.question}`,
      critical: first.critical,
      status: "open",
    });
  });

  it("観点の一覧に integer と filter-combination が無い（Issue #406）", () => {
    const ids = CATALOG_FACETS.map((facet) => facet.id);
    expect(ids).not.toContain("integer");
    expect(ids).not.toContain("filter-combination");
    // 残るのは、集計の 5 観点と直せる人の 6 つである
    expect(ids).toEqual(["aggregation", "period", "current-period", "counted-state", "include-zero", "editable-by"]);
  });

  it("要件 1 件で、門 1 問と観点 6 × 2 問の 13 問だけを組み、外した 2 観点の問いは組まない（Issue #406）", async () => {
    const { judge, requests } = recordingJudge(uniformAnswers("R-1", { applies: 1, specified: 0 }));
    await runCatalog({
      requirements: [{ id: "R-1", text: "件数を合計する" }],
      judge,
      source: SOURCE,
      threshold: NOUL_THRESHOLD,
    });
    const names = Object.keys(requests[0]?.questions ?? {});
    expect(names).toHaveLength(13);
    expect(names).toContain(catalogGateQuestionName("R-1"));
    expect(names).not.toContain(catalogAppliesQuestionName("R-1", "integer"));
    expect(names).not.toContain(catalogQuestionName("R-1", "integer"));
    expect(names).not.toContain(catalogAppliesQuestionName("R-1", "filter-combination"));
    expect(names).not.toContain(catalogQuestionName("R-1", "filter-combination"));
  });

  it("「決まっていない」の答えでも、外した 2 観点の未解決の事項を作らない（Issue #406）", async () => {
    const result = await runOne({ applies: 1, specified: 0 });
    const issueIds = result.unspecified.map(
      (facet) => `OI:${catalogQuestionName(facet.requirementId, facet.facetId)}`,
    );
    expect(issueIds).not.toContain("OI:catalog:R-1:integer");
    expect(issueIds).not.toContain("OI:catalog:R-1:filter-combination");
    // 未指定になるのは、残る 6 観点だけである
    expect(result.unspecified.map((facet) => facet.facetId)).toEqual(CATALOG_FACETS.map((facet) => facet.id));
  });
});

describe("集計の門（04 §3 P3・Issue #384）", () => {
  it("門の値が「1 − 閾値」以下の要件では、集計の観点を未解決にしない（当てはまり・決まっているによらず）", async () => {
    // 閾値 0.6 のとき、門の値 0.4 以下は「はっきり集計を含まない」
    for (const values of [
      { applies: 1, specified: 0 },
      { applies: 1, specified: 1 },
      { applies: 0, specified: 0 },
    ]) {
      const result = await runOne({ ...values, gate: 0.2 });
      // 当てはまり・決まっているの値によらず、集計の観点は未解決の事項にならない
      expect(result.unspecified.every((facet) => !CATALOG_AGGREGATION_FACET_IDS.has(facet.facetId))).toBe(true);
    }
    // 当てはまり・決まっているでは未指定になる組み合わせでも、集計の観点は外れ、それ以外は今までどおり
    const result = await runOne({ applies: 1, specified: 0, gate: 0.2 });
    expect(result.unspecified.map((facet) => facet.facetId)).toEqual(OTHER_FACET_IDS);
  });

  it("門の値が閾値以上の要件では、今までどおり当てはまり・決まっているで決まる", async () => {
    const result = await runOne({ applies: 1, specified: 0, gate: 0.9 });
    expect(result.unspecified.map((facet) => facet.facetId)).toEqual(CATALOG_FACETS.map((facet) => facet.id));
  });

  it("閾値 0.6 のとき、門の値 0.4 以下は集計の観点を外し、0.4 を超えると今までどおり、0.6 ちょうども今までどおり", async () => {
    const idsOf = async (gate: number) => (await runOne({ applies: 1, specified: 0, gate })).unspecified.map((f) => f.facetId);
    // 0.4 は「1 − 閾値」ちょうど（以下なので外す）
    expect(await idsOf(0.4)).toEqual(OTHER_FACET_IDS);
    expect(await idsOf(0)).toEqual(OTHER_FACET_IDS);
    // 0.4 を超えると門を開けて今までどおり（0.5 は閾値未満でも門は開く）
    expect(await idsOf(0.41)).toEqual(CATALOG_FACETS.map((f) => f.id));
    expect(await idsOf(0.5)).toEqual(CATALOG_FACETS.map((f) => f.id));
    // 閾値ちょうど（0.6）も今までどおり
    expect(await idsOf(0.6)).toEqual(CATALOG_FACETS.map((f) => f.id));
    expect(await idsOf(1)).toEqual(CATALOG_FACETS.map((f) => f.id));
  });

  it("門の答えが無い・Noul でない・範囲の外のときは「不明」として今までどおり扱い、記録で値 0 と区別する", async () => {
    const gateName = catalogGateQuestionName("R-1");
    const allIds = CATALOG_FACETS.map((facet) => facet.id);
    const base = uniformAnswers("R-1", { applies: 1, specified: 0 });
    const run = (answers: Readonly<Record<string, JudgeAnswer | undefined>>) =>
      runCatalog({
        requirements: [{ id: "R-1", text: "件数を合計する" }],
        judge: customJudge(answers).judge,
        source: SOURCE,
        threshold: NOUL_THRESHOLD,
      });

    // 答えが無い
    const missing = { ...base };
    delete missing[gateName];
    const noAnswer = await run(missing);
    expect(noAnswer.unspecified.map((facet) => facet.facetId)).toEqual(allIds);
    expect(noAnswer.judgments.find((judgment) => judgment.kind === "gate")?.value).toBeNull();

    // Noul でない答え
    const scoreAnswer: JudgeAnswer = {
      kind: "score",
      score: 0.5,
      legend: ["a", "b"],
      probabilities: undefined,
      confidence: undefined,
    };
    const notNoul = await run({ ...base, [gateName]: scoreAnswer });
    expect(notNoul.unspecified.map((facet) => facet.facetId)).toEqual(allIds);
    expect(notNoul.judgments.find((judgment) => judgment.kind === "gate")?.value).toBeNull();

    // 範囲の外の値（1 を超える・負）
    const tooBig = await run({ ...base, [gateName]: noul(1.5) });
    expect(tooBig.unspecified.map((facet) => facet.facetId)).toEqual(allIds);
    expect(tooBig.judgments.find((judgment) => judgment.kind === "gate")?.value).toBeNull();
    const negative = await run({ ...base, [gateName]: noul(-0.1) });
    expect(negative.unspecified.map((facet) => facet.facetId)).toEqual(allIds);
    expect(negative.judgments.find((judgment) => judgment.kind === "gate")?.value).toBeNull();

    // 値 0 は「不明」ではなく既知の 0（集計の観点を外す）。記録でも null と区別される
    const zero = await run({ ...base, [gateName]: noul(0) });
    expect(zero.judgments.find((judgment) => judgment.kind === "gate")?.value).toBe(0);
    expect(zero.unspecified.map((facet) => facet.facetId)).toEqual(OTHER_FACET_IDS);
  });

  it("直せる人は、門の値によらず当てはまりで今までどおり決まる", async () => {
    for (const gate of [0, 0.4, 0.5, 0.6, 1]) {
      const result = await runOne({ applies: 1, specified: 0, gate });
      const ids = result.unspecified.map((facet) => facet.facetId);
      // どの門の値でも、直せる人は当てはまり・決まっているで決まる
      expect(ids).toEqual(expect.arrayContaining([...OTHER_FACET_IDS]));
    }
  });

  it("門の問いに対象の要件の文が入り、同じ呼び出しの中で要件ごとに別々になる", async () => {
    const answers = {
      ...uniformAnswers("R-1", { applies: 1, specified: 1 }),
      ...uniformAnswers("R-2", { applies: 1, specified: 1 }),
    };
    const { judge, requests } = recordingJudge(answers);
    await runCatalog({ requirements: REQUIREMENTS, judge, source: SOURCE, threshold: NOUL_THRESHOLD });

    const questions = requests[0]?.questions ?? {};
    const gate1 = questions[catalogGateQuestionName("R-1")];
    const gate2 = questions[catalogGateQuestionName("R-2")];
    expect(instructionsOf(gate1)?.requirement).toBe("件数を合計する");
    expect(instructionsOf(gate2)?.requirement).toBe("一覧を出す");
    expect(instructionsOf(gate1)?.requirement).not.toBe(instructionsOf(gate2)?.requirement);
  });

  it("観点の説明と 3 つの問いの文が決めた文と一致し、「決まっているか」が参照する欄の名前が state の欄の名前と一致する", async () => {
    const { judge, requests } = recordingJudge(uniformAnswers("R-1", { applies: 1, specified: 1 }));
    await runCatalog({
      requirements: [{ id: "R-1", text: "件数を合計する" }],
      judge,
      source: SOURCE,
      threshold: NOUL_THRESHOLD,
    });

    const questions = requests[0]?.questions ?? {};
    const points = Object.fromEntries(CATALOG_FACETS.map((facet) => [facet.id, facet.point]));
    expect(points).toEqual(POINTS);
    expect(instructionsOf(questions[catalogAppliesQuestionName("R-1", "aggregation")])?.question).toBe(
      APPLIES_QUESTION,
    );
    expect(instructionsOf(questions[catalogQuestionName("R-1", "aggregation")])?.question).toBe(SPECIFIED_QUESTION);
    expect(instructionsOf(questions[catalogGateQuestionName("R-1")])?.question).toBe(GATE_QUESTION);
    // 「決まっているか」が参照する欄の名前（`source`）が、state の原文の欄の名前と一致する
    expect(Object.keys(requests[0]?.state ?? {})).toContain("source");
    expect(SPECIFIED_QUESTION).toContain("`source`");
  });

  it("門の判定が、種類 gate として値と一緒に judgments に残る", async () => {
    const result = await runOne({ applies: 1, specified: 0, gate: 0.9 });
    expect(result.judgments.find((judgment) => judgment.kind === "gate")).toEqual({
      questionId: catalogGateQuestionName("R-1"),
      kind: "gate",
      value: 0.9,
      model: "fake-judge",
      answeredBy: "fake",
    });
  });
});

// ── Issue #408：許可の表（観点ごとの既定）────────────────────────────────

describe("許可の表——観点ごとの既定（04 §3「既定で決めてよいものは聞かない」・Issue #408）", () => {
  const facetOf = (id: string): CatalogFacet => {
    const facet = CATALOG_FACETS.find((candidate) => candidate.id === id);
    if (facet === undefined) throw new Error(`観点 ${id} が無い`);
    return facet;
  };

  it("表の行が、観点・対象の要件の条件・適用条件・値・理由を持ち、既定の無い観点（重大・権限）と区別できる", () => {
    // 表を持つ 3 観点：対象の要件の条件・適用条件・値・理由のどれも空でない
    for (const id of ["period", "current-period", "include-zero"]) {
      const def = facetOf(id).default;
      expect(def).toBeDefined();
      if (def === undefined) continue;
      expect(def.target).not.toBe("");
      expect(def.applies).not.toBe("");
      expect(def.value).not.toBe("");
      expect(def.reason).not.toBe("");
      expect(def.match).toBeTypeOf("function");
    }
    // 既定の無い観点（重大な aggregation・counted-state と、権限の editable-by）と区別できる
    expect(facetOf("aggregation").default).toBeUndefined();
    expect(facetOf("counted-state").default).toBeUndefined();
    expect(facetOf("editable-by").default).toBeUndefined();
    // 既定を持つのは、重大でない 3 観点だけである
    const withDefault = CATALOG_FACETS.filter((facet) => facet.default !== undefined).map((facet) => facet.id);
    expect(withDefault).toEqual(["period", "current-period", "include-zero"]);
    // 重大な観点には既定を持たせない（権限は重大でないが既定を持たない）
    expect(CATALOG_FACETS.every((facet) => facet.critical === false || facet.default === undefined)).toBe(true);
  });

  it("適用条件の判定を、合う要件・合わない要件・判定できない要件（閉じない）で対にする", () => {
    const facts = (aggregates: boolean | null) => ({ aggregates });
    for (const id of ["period", "current-period", "include-zero"]) {
      const def = facetOf(id).default;
      if (def === undefined) throw new Error(`観点 ${id} に既定が無い`);
      const match: FacetDefaultMatch = def.match(facts(true));
      expect(match).toBe("match");
      expect(def.match(facts(false))).toBe("no-match");
      // 判定できない（門の答えが無い・Noul でない・範囲の外）ときは閉じない
      expect(def.match(facts(null))).toBe("unknown");
    }
  });

  it("適用条件に合うときだけ値を返し、合わない・判定できない・既定の無い観点は返さない", () => {
    expect(catalogDefaultOf(facetOf("period"), { aggregates: true })).toEqual({
      value: "期間の条件を足さない",
      reason: expect.stringContaining("語彙の意味"),
    });
    expect(catalogDefaultOf(facetOf("period"), { aggregates: false })).toBeUndefined();
    expect(catalogDefaultOf(facetOf("period"), { aggregates: null })).toBeUndefined();
    expect(catalogDefaultOf(facetOf("editable-by"), { aggregates: true })).toBeUndefined();
  });

  it("期間の既定の値が「期間の条件を足さない」で、月の見出しごとの集計を含む要件でも「全期間」にならない", async () => {
    // 月の見出しごとの集計（語彙の意味 §groupby）を含む要件でも、期間の既定は「期間の条件を足さない」
    const { judge } = recordingJudge(uniformAnswers("R-1", { applies: 1, specified: 0, gate: 1 }));
    const result = await runCatalog({
      requirements: [{ id: "R-1", text: "月ごとの件数を合計する" }],
      judge,
      source: "月ごとの件数を合計する。",
      threshold: NOUL_THRESHOLD,
    });
    const period = result.unspecified.find((facet) => facet.facetId === "period");
    expect(period).toBeDefined();
    const applied = catalogDefaultOf(facetOf("period"), { aggregates: true });
    // 語彙は月の見出しごとの集計を既定で直近 6 か月に絞る。だから「全期間」とは書かない
    expect(applied?.value).toBe("期間の条件を足さない");
    expect(applied?.value).not.toBe("全期間");
    expect(applied?.value).not.toContain("全期間");
    // 各観点の値も「全期間」を含まない
    for (const facet of CATALOG_FACETS) {
      expect(facet.default?.value ?? "").not.toContain("全期間");
    }
  });

  it("表の値・理由は、コードの定数で、語彙の意味を根拠に残す", () => {
    // 語彙の意味（§within・§groupby）を根拠にした注釈を、値と理由の両方で確かめられる
    expect(facetOf("period").default?.reason).toContain("語彙の意味");
    expect(facetOf("current-period").default?.reason).toContain("語彙の意味");
    expect(facetOf("include-zero").default?.reason).toContain("語彙の意味");
    // 「今の期間を含む」「0 件の見出しも出す」は、語彙の省略時の振る舞いと一致する
    expect(facetOf("current-period").default?.value).toBe("今の期間を含む");
    expect(facetOf("include-zero").default?.value).toBe("0 件の見出しも出す");
  });
});

// ── Issue #419：目録が点検した対象の一覧 ────────────────────────────────

describe("目録が点検した対象の一覧（04 §3 P3・Issue #419）", () => {
  /** 一覧から 1 つの観点の結果を引く */
  const statusOf = (result: Awaited<ReturnType<typeof runCatalog>>, facetId: string): string | undefined =>
    result.reviewed.find((target) => target.facetId === facetId)?.status;

  it("要件 × 観点で結果を持ち、当てはまらない・決まっている・開いているを区別する", async () => {
    const open = await runOne({ applies: 1, specified: 0.2, gate: 0.9 });
    expect(open.reviewed).toHaveLength(CATALOG_FACETS.length);
    expect(open.reviewed.every((target) => target.requirementId === "R-1")).toBe(true);
    expect(open.reviewed.map((target) => target.facetId)).toEqual(CATALOG_FACETS.map((facet) => facet.id));
    expect(open.reviewed.every((target) => target.status === "開いている")).toBe(true);

    const notApplicable = await runOne({ applies: 0.2, specified: 0 });
    expect(notApplicable.reviewed.every((target) => target.status === "当てはまらない")).toBe(true);

    const decided = await runOne({ applies: 1, specified: 1 });
    expect(decided.reviewed.every((target) => target.status === "決まっている")).toBe(true);
  });

  it("門の閉じと閾値の境界が、既存の未指定の判定と同じ結果になる", async () => {
    // 閾値 0.6 → 門 0.4 は「1 − 閾値」ちょうど（以下なので閉じる）
    const closed = await runOne({ applies: 1, specified: 0, gate: 0.4 });
    for (const facetId of CATALOG_AGGREGATION_FACET_IDS) expect(statusOf(closed, facetId)).toBe("当てはまらない");
    expect(statusOf(closed, "editable-by")).toBe("開いている");
    // 未指定の判定（既存）と同じ——集計の観点は外れ、直せる人は残る
    expect(closed.unspecified.map((facet) => facet.facetId)).toEqual(OTHER_FACET_IDS);

    // 0.41 は境界の外（門を開ける）→ 今までどおり当てはまり・決まりで決まる
    const opened = await runOne({ applies: 1, specified: 0, gate: 0.41 });
    for (const facetId of CATALOG_AGGREGATION_FACET_IDS) expect(statusOf(opened, facetId)).toBe("開いている");
    expect(opened.unspecified.map((facet) => facet.facetId)).toEqual(CATALOG_FACETS.map((facet) => facet.id));
  });

  it("門・当てはまり・決まりの判定の欠け・型違い・範囲外は「判定不明」になり、0 と区別される", async () => {
    const gateName = catalogGateQuestionName("R-1");
    const base = uniformAnswers("R-1", { applies: 1, specified: 0 });
    const run = (answers: Readonly<Record<string, JudgeAnswer | undefined>>) =>
      runCatalog({
        requirements: [{ id: "R-1", text: "件数を合計する" }],
        judge: customJudge(answers).judge,
        source: SOURCE,
        threshold: NOUL_THRESHOLD,
      });

    // 門の答えが無い → 集計の観点は「判定不明」、直せる人は当てはまり・決まりで決まる
    const noGate = { ...base };
    delete noGate[gateName];
    const missingGate = await run(noGate);
    expect(statusOf(missingGate, "aggregation")).toBe("判定不明");
    expect(statusOf(missingGate, "editable-by")).toBe("開いている");

    // 当てはまりが Noul でない → 「判定不明」（値 0 と区別）
    const scoreAnswer: JudgeAnswer = {
      kind: "score",
      score: 0.5,
      legend: ["a", "b"],
      probabilities: undefined,
      confidence: undefined,
    };
    const notNoul = await run({ ...base, [catalogAppliesQuestionName("R-1", "editable-by")]: scoreAnswer });
    expect(statusOf(notNoul, "editable-by")).toBe("判定不明");

    // 値 0（既知の 0）は「当てはまらない」で、判定不明と区別される
    const zero = await run({ ...base, [catalogAppliesQuestionName("R-1", "editable-by")]: noul(0) });
    expect(statusOf(zero, "editable-by")).toBe("当てはまらない");

    // 決まっているの値が範囲の外 → 「判定不明」
    const outOfRange = await run({ ...base, [catalogQuestionName("R-1", "editable-by")]: noul(1.5) });
    expect(statusOf(outOfRange, "editable-by")).toBe("判定不明");
  });

  it("既定で閉じた扱いは一覧に含めない（閉じるのは呼ぶ側）", async () => {
    // 表の既定が当たる要件でも、一覧は「開いている」のままで、既定の値・理由を持たない
    const result = await runOne({ applies: 1, specified: 0, gate: 1 });
    const period = result.reviewed.find((target) => target.facetId === "period");
    expect(period?.status).toBe("開いている");
    expect(Object.keys(period ?? {})).toEqual(["requirementId", "facetId", "status"]);
    // 結果は有限の 4 つだけで、「既定で決まっている」のような値は無い
    expect([...CATALOG_TARGET_STATUSES]).toEqual(["当てはまらない", "決まっている", "開いている", "判定不明"]);
  });
});

// ── Issue #461：答えから生まれた要件が引き継ぐ観点を、純関数で決める ──────────────

/** 引き継ぎの判定の入力（既定は、答えがコード作の目録の事項 1 つを解いた形） */
function inheritInput(overrides: Partial<InheritFacetInput> = {}): InheritFacetInput {
  return {
    answerId: "A:Q1-1",
    issueIds: ["OI:catalog:R-1:aggregation"],
    issues: [{ id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } }],
    catalogFacets: [{ issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" }],
    answerRequirements: [{ id: "R:A:Q1-1", text: "件数を合計できる" }],
    decisions: [],
    defaultClosures: [],
    sourceClosures: [],
    previous: [],
    ...overrides,
  };
}

/** 主が洗い出しの事項で、その対象の要件 R-1 が観点 aggregation を持つ入力（答えで解けた形。Issue #1016） */
function entranceInput(overrides: Partial<InheritFacetInput> = {}): InheritFacetInput {
  return {
    answerId: "A:Q1-1",
    // 集合にはコード作の事項が無い（モデル作の事項だけ）
    issueIds: ["OI-surface"],
    issues: [
      { id: "OI-surface", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
      // 親の要件 R-1 で既定で閉じた行（入口の経路が引く行）
      {
        id: "OI:catalog:R-1:aggregation",
        status: "resolved",
        resolution: { decision_id: "D:default:OI:catalog:R-1:aggregation" },
      },
    ],
    catalogFacets: [{ issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" }],
    answerRequirements: [{ id: "R:A:Q1-1", text: "全員を数える" }],
    decisions: [{ id: "D:default:OI:catalog:R-1:aggregation", value: "全員を数える" }],
    defaultClosures: [
      {
        issueId: "OI:catalog:R-1:aggregation",
        facetId: "aggregation",
        decisionId: "D:default:OI:catalog:R-1:aggregation",
        value: "全員を数える",
      },
    ],
    sourceClosures: [],
    previous: [],
    mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: "R-1" },
    ...overrides,
  };
}

/**
 * 3 段の系統の入力（Issue #1016）。孫の答え A:Q3-1 は、親 R:A:Q2-1 の counted-state を解いた（(a) の親）。
 * 根 R-root の aggregation は答え A:Q0-1 が解いた（B-1 で引き継ぐべき観点）。
 */
function lineageInput(overrides: Partial<InheritFacetInput> = {}): InheritFacetInput {
  return {
    answerId: "A:Q3-1",
    issueIds: ["OI:catalog:R:A:Q2-1:counted-state"],
    catalogFacets: [
      // 孫の答えが解いた親の観点（(a)。親の要件 R:A:Q2-1 を決める）
      { issueId: "OI:catalog:R:A:Q2-1:counted-state", requirementId: "R:A:Q2-1", facetId: "counted-state" },
      // 根の要件 R-root の aggregation（祖先の行）
      { issueId: "OI:catalog:R-root:aggregation", requirementId: "R-root", facetId: "aggregation" },
    ],
    answerRequirements: [
      { id: "R:A:Q3-1", text: "孫の文" },
      { id: "R:A:Q0-1", text: "根の答えの文" },
    ],
    issues: [
      {
        id: "OI:catalog:R:A:Q2-1:counted-state",
        status: "resolved",
        resolution: { answer_id: "A:Q3-1" },
      },
      { id: "OI:catalog:R-root:aggregation", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
    ],
    decisions: [],
    defaultClosures: [],
    sourceClosures: [],
    previous: [],
    // 親 R:A:Q2-1 の上：間 R:A:Q1-1 → 根 R-root（#938 の系統の並びから導いた、親より上の近い順）
    ancestors: ["R:A:Q1-1", "R-root"],
    ...overrides,
  };
}

describe("答えから生まれた要件の引き継ぎ（04 §3 P4・§6 の 1・Issue #461）", () => {
  const NO_MISSES = [
    { kind: "missing", count: 0 },
    { kind: "multiple", count: 0 },
    { kind: "mismatch", count: 0 },
  ] as const;

  it("種類と分類の一覧が有限で、決めた並びである", () => {
    expect([...INHERIT_FACET_KINDS]).toEqual(["a", "b", "c", "d"]);
    expect([...INHERIT_FACET_MISSES]).toEqual(["missing", "multiple", "mismatch"]);
  });

  it("集合の事項がコード作の目録の事項で、1 行・resolved・答えが一致すれば (a) になり、値は答え由来の要件の文と完全に一致する", () => {
    const result = inheritFacetsForAnswer(inheritInput());
    expect(result.facets).toEqual([
      {
        parentRequirementId: "R-1",
        facetId: "aggregation",
        kind: "a",
        basis: "A:Q1-1",
        value: "件数を合計できる",
        sourceIssueId: "OI:catalog:R-1:aggregation",
      },
    ]);
    expect(result.noParent).toBe(0);
    expect(result.multipleParents).toBe(0);
    expect(result.unresolved).toEqual(NO_MISSES);
  });

  it("主がモデル作でも、alsoCloses にコード作の事項があれば親になり (a) になる", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issueIds: ["OI:extra", "OI:catalog:R-1:aggregation"],
        issues: [
          { id: "OI:extra", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
        ],
      }),
    );
    expect(result.facets.map((facet) => facet.kind)).toEqual(["a"]);
    expect(result.facets[0]?.facetId).toBe("aggregation");
    expect(result.noParent).toBe(0);
  });

  it("親の要件で resolved の観点が、答え (b)・依頼文 (b)・既定 (c)・引き継ぎ (d) に分類され、値がそれぞれ一致する", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-1:counted-state", requirementId: "R-1", facetId: "counted-state" },
          { issueId: "OI:catalog:R-1:period", requirementId: "R-1", facetId: "period" },
          { issueId: "OI:catalog:R-1:include-zero", requirementId: "R-1", facetId: "include-zero" },
        ],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:counted-state", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
          { id: "OI:catalog:R-1:period", status: "resolved", resolution: { decision_id: "D:source:OI:catalog:R-1:period" } },
          { id: "OI:catalog:R-1:include-zero", status: "resolved", resolution: { decision_id: "D:default:OI:catalog:R-1:include-zero" } },
          { id: "OI:catalog:R-1:editable-by", status: "resolved", resolution: { decision_id: "D:inherit:OI:catalog:R-1:editable-by" } },
        ],
        answerRequirements: [
          { id: "R:A:Q1-1", text: "件数を合計できる" },
          { id: "R:A:Q0-1", text: "会議を数える" },
        ],
        decisions: [
          { id: "D:source:OI:catalog:R-1:period", value: "期間の条件を足さない" },
          { id: "D:default:OI:catalog:R-1:include-zero", value: "0 件の見出しも出す" },
          { id: "D:inherit:OI:catalog:R-1:editable-by", value: "直せる人は管理者" },
        ],
        sourceClosures: [
          {
            issueId: "OI:catalog:R-1:period",
            decisionId: "D:source:OI:catalog:R-1:period",
            value: "期間の条件を足さない",
          },
        ],
        defaultClosures: [
          {
            issueId: "OI:catalog:R-1:include-zero",
            facetId: "include-zero",
            decisionId: "D:default:OI:catalog:R-1:include-zero",
            value: "0 件の見出しも出す",
          },
        ],
        previous: [
          {
            issueId: "OI:catalog:R-1:editable-by",
            requirementId: "R-1",
            facetId: "editable-by",
            decisionId: "D:inherit:OI:catalog:R-1:editable-by",
            value: "直せる人は管理者",
          },
        ],
      }),
    );
    const byFacet = new Map(result.facets.map((facet) => [facet.facetId, facet]));
    expect(byFacet.get("aggregation")).toMatchObject({ kind: "a", basis: "A:Q1-1", value: "件数を合計できる" });
    expect(byFacet.get("counted-state")).toMatchObject({ kind: "b", basis: "A:Q0-1", value: "会議を数える" });
    expect(byFacet.get("period")).toMatchObject({ kind: "b", basis: "D:source:OI:catalog:R-1:period", value: "期間の条件を足さない" });
    expect(byFacet.get("include-zero")).toMatchObject({ kind: "c", basis: "D:default:OI:catalog:R-1:include-zero", value: "0 件の見出しも出す" });
    expect(byFacet.get("editable-by")).toMatchObject({ kind: "d", basis: "D:inherit:OI:catalog:R-1:editable-by", value: "直せる人は管理者" });
    expect(result.unresolved).toEqual(NO_MISSES);
  });

  it("別の観点が別の答えで解決済みのとき、各観点の値が入れ替わらずそれぞれの答えの値を保つ", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-1:counted-state", requirementId: "R-1", facetId: "counted-state" },
        ],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:counted-state", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
        ],
        answerRequirements: [
          { id: "R:A:Q1-1", text: "合計の文" },
          { id: "R:A:Q0-1", text: "状態の文" },
        ],
      }),
    );
    const byFacet = new Map(result.facets.map((facet) => [facet.facetId, facet]));
    expect(byFacet.get("aggregation")?.value).toBe("合計の文");
    expect(byFacet.get("counted-state")?.value).toBe("状態の文");
    expect(byFacet.get("aggregation")?.value).not.toBe(byFacet.get("counted-state")?.value);
  });

  it("自由入力を選択肢に分類した答えは、値が選択肢の文（要件に入った文）で、自由入力の原文ではない", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({ answerRequirements: [{ id: "R:A:Q1-1", text: "全員を数える" }] }),
    );
    expect(result.facets[0]?.value).toBe("全員を数える");
    expect(result.facets[0]?.value).not.toBe("みんなで数えて");
  });

  it("同じ入力から同じ結果になる", () => {
    const input = inheritInput({
      catalogFacets: [
        { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
        { issueId: "OI:catalog:R-1:period", requirementId: "R-1", facetId: "period" },
      ],
      issues: [
        { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
        { id: "OI:catalog:R-1:period", status: "resolved", resolution: { decision_id: "D:default:OI:catalog:R-1:period" } },
      ],
      decisions: [{ id: "D:default:OI:catalog:R-1:period", value: "期間の条件を足さない" }],
      defaultClosures: [
        {
          issueId: "OI:catalog:R-1:period",
          facetId: "period",
          decisionId: "D:default:OI:catalog:R-1:period",
          value: "期間の条件を足さない",
        },
      ],
    });
    expect(inheritFacetsForAnswer(input)).toEqual(inheritFacetsForAnswer(input));
  });

  it("集合のどこにもコード作の事項が無ければ、引き継がず親なしで報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issueIds: ["OI:extra"],
        issues: [{ id: "OI:extra", status: "resolved", resolution: { answer_id: "A:Q1-1" } }],
        catalogFacets: [],
      }),
    );
    expect(result.facets).toEqual([]);
    expect(result.noParent).toBe(1);
    expect(result.multipleParents).toBe(0);
    expect(result.unresolved).toEqual(NO_MISSES);
  });

  it("alsoCloses が別の要件のコード作の事項を含むなら、(a) だけを引き継ぎ、親が複数として報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issueIds: ["OI:catalog:R-1:aggregation", "OI:catalog:R-2:aggregation"],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-2:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
        ],
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-2:aggregation", requirementId: "R-2", facetId: "aggregation" },
        ],
      }),
    );
    expect(result.facets.map((facet) => facet.kind)).toEqual(["a", "a"]);
    expect(result.facets.map((facet) => facet.parentRequirementId)).toEqual(["R-1", "R-2"]);
    expect(result.multipleParents).toBe(1);
    expect(result.noParent).toBe(0);
    expect(result.unresolved).toEqual(NO_MISSES);
  });

  it("alsoCloses が別の要件の事項を含むなら、系統（祖先）があっても (a) だけで祖先を辿らない", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issueIds: ["OI:catalog:R-1:aggregation", "OI:catalog:R-2:aggregation"],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-2:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          // 祖先の要件 R-root で counted-state が答えで解決済み——辿らなければ引き継がない
          { id: "OI:catalog:R-root:counted-state", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
        ],
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-2:aggregation", requirementId: "R-2", facetId: "aggregation" },
          { issueId: "OI:catalog:R-root:counted-state", requirementId: "R-root", facetId: "counted-state" },
        ],
        answerRequirements: [
          { id: "R:A:Q1-1", text: "全員を数える" },
          { id: "R:A:Q0-1", text: "根の答えの文" },
        ],
        ancestors: ["R-root"],
      }),
    );
    // (a) の 2 件だけ。祖先の counted-state は引き継がない
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["aggregation", "aggregation"]);
    expect(result.multipleParents).toBe(1);
    expect(result.ancestorInherited).toBeUndefined();
  });

  it("親の事項の同じ ID が 2 行なら、引き継がず複数として報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
        ],
      }),
    );
    expect(result.facets).toEqual([]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 1 },
      { kind: "mismatch", count: 0 },
    ]);
    expect(result.noParent).toBe(1);
  });

  it("問いが指した事項の解決が 0 行・別の答えで resolved なら、親にしない（親なし）", () => {
    const zeroRows = inheritFacetsForAnswer(inheritInput({ issues: [] }));
    expect(zeroRows.facets).toEqual([]);
    expect(zeroRows.noParent).toBe(1);
    expect(zeroRows.unresolved).toEqual(NO_MISSES);

    const otherAnswer = inheritFacetsForAnswer(
      inheritInput({
        issues: [{ id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q9-9" } }],
      }),
    );
    expect(otherAnswer.facets).toEqual([]);
    expect(otherAnswer.noParent).toBe(1);
    expect(otherAnswer.unresolved).toEqual(NO_MISSES);
  });

  it("受理一覧に無い答えの ID（R:<答え> が無い）なら、引き継がず欠落として報告する", () => {
    const result = inheritFacetsForAnswer(inheritInput({ answerRequirements: [] }));
    expect(result.facets).toEqual([]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 1 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 0 },
    ]);
    expect(result.noParent).toBe(0);
  });

  it("resolved の行に根拠が無い、または参照先（決定・記録）が無いなら、引き継がず欠落として報告する", () => {
    const noBasis = inheritFacetsForAnswer(
      inheritInput({ issues: [{ id: "OI:catalog:R-1:aggregation", status: "resolved" }] }),
    );
    expect(noBasis.facets).toEqual([]);
    expect(noBasis.unresolved).toEqual([
      { kind: "missing", count: 1 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 0 },
    ]);
    expect(noBasis.noParent).toBe(1);

    const noTarget = inheritFacetsForAnswer(
      inheritInput({
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-1:period", requirementId: "R-1", facetId: "period" },
        ],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:period", status: "resolved", resolution: { decision_id: "D:source:OI:catalog:R-1:period" } },
        ],
        decisions: [{ id: "D:source:OI:catalog:R-1:period", value: "期間の値" }],
        // sourceClosures に無い
      }),
    );
    expect(noTarget.facets.map((facet) => facet.facetId)).toEqual(["aggregation"]);
    expect(noTarget.unresolved).toEqual([
      { kind: "missing", count: 1 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 0 },
    ]);
  });

  it("参照先が 2 つ以上（答えと決定の両方）なら、引き継がず複数として報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issues: [
          {
            id: "OI:catalog:R-1:aggregation",
            status: "resolved",
            resolution: { answer_id: "A:Q1-1", decision_id: "D:default:OI:catalog:R-1:aggregation" },
          },
        ],
      }),
    );
    expect(result.facets).toEqual([]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 1 },
      { kind: "mismatch", count: 0 },
    ]);
  });

  it("記録の観点と対応表の観点が違うなら、引き継がず不一致として報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-1:period", requirementId: "R-1", facetId: "period" },
        ],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:period", status: "resolved", resolution: { decision_id: "D:default:OI:catalog:R-1:period" } },
        ],
        decisions: [{ id: "D:default:OI:catalog:R-1:period", value: "期間の値" }],
        defaultClosures: [
          {
            issueId: "OI:catalog:R-1:period",
            facetId: "counted-state",
            decisionId: "D:default:OI:catalog:R-1:period",
            value: "期間の値",
          },
        ],
      }),
    );
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["aggregation"]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 1 },
    ]);
  });

  it("open の観点・目録が開かなかった観点・対応表に無い観点は、引き継がず件数にも数えない", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issueIds: ["OI:extra", "OI:catalog:R-1:aggregation"],
        issues: [
          { id: "OI:extra", status: "open" },
          { id: "OI:catalog:R-1:aggregation", status: "open" },
        ],
      }),
    );
    expect(result.facets).toEqual([]);
    expect(result.unresolved).toEqual(NO_MISSES);
    expect(result.noParent).toBe(1);
  });

  // ── F1：参照先の件数と、根拠に対応する決定・記録の一致（Issue #461・レビュー指摘 F1）────

  /** (d) の分類を試す入力の土台：親 R-1 の aggregation を答えが解き、editable-by を引き継ぎの表が解いている */
  function inheritInputWithPrevious(overrides: Partial<InheritFacetInput> = {}): InheritFacetInput {
    return inheritInput({
      // editable-by は**引き継ぎの表**だけが持つ（対応表には入れない。実際の runPlan と同じ）
      catalogFacets: [
        { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
      ],
      issues: [
        { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
        {
          id: "OI:catalog:R-1:editable-by",
          status: "resolved",
          resolution: { decision_id: "D:inherit:OI:catalog:R-1:editable-by" },
        },
      ],
      decisions: [{ id: "D:inherit:OI:catalog:R-1:editable-by", value: "直せる人は管理者" }],
      previous: [
        {
          issueId: "OI:catalog:R-1:editable-by",
          requirementId: "R-1",
          facetId: "editable-by",
          decisionId: "D:inherit:OI:catalog:R-1:editable-by",
          value: "直せる人は管理者",
        },
      ],
      ...overrides,
    });
  }

  it("土台：(d) として引き継ぎ、値が decision の値と一致する", () => {
    const result = inheritFacetsForAnswer(inheritInputWithPrevious());
    const editable = result.facets.find((facet) => facet.facetId === "editable-by");
    expect(editable).toMatchObject({ kind: "d", basis: "D:inherit:OI:catalog:R-1:editable-by", value: "直せる人は管理者" });
    expect(result.unresolved).toEqual(NO_MISSES);
  });

  it("同じ決定 ID の 2 行があれば、その観点を引き継がず複数として報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInputWithPrevious({
        decisions: [
          { id: "D:inherit:OI:catalog:R-1:editable-by", value: "直せる人は管理者" },
          { id: "D:inherit:OI:catalog:R-1:editable-by", value: "別の値" },
        ],
      }),
    );
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["aggregation"]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 1 },
      { kind: "mismatch", count: 0 },
    ]);
  });

  it("同じ事項の既定の記録が 2 行あれば、その観点を引き継がず複数として報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-1:include-zero", requirementId: "R-1", facetId: "include-zero" },
        ],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          {
            id: "OI:catalog:R-1:include-zero",
            status: "resolved",
            resolution: { decision_id: "D:default:OI:catalog:R-1:include-zero" },
          },
        ],
        decisions: [{ id: "D:default:OI:catalog:R-1:include-zero", value: "0 件の見出しも出す" }],
        defaultClosures: [
          {
            issueId: "OI:catalog:R-1:include-zero",
            facetId: "include-zero",
            decisionId: "D:default:OI:catalog:R-1:include-zero",
            value: "0 件の見出しも出す",
          },
          {
            issueId: "OI:catalog:R-1:include-zero",
            facetId: "include-zero",
            decisionId: "D:default:OI:catalog:R-1:include-zero",
            value: "0 件の見出しも出す",
          },
        ],
      }),
    );
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["aggregation"]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 1 },
      { kind: "mismatch", count: 0 },
    ]);
  });

  it("行の decision_id を別の実在する決定へ変えると、古い previous.value をその別決定の根拠で d として返さない", () => {
    const result = inheritFacetsForAnswer(
      inheritInputWithPrevious({
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:editable-by", status: "resolved", resolution: { decision_id: "D:other" } },
        ],
        decisions: [
          { id: "D:inherit:OI:catalog:R-1:editable-by", value: "直せる人は管理者" },
          { id: "D:other", value: "別の値" },
        ],
      }),
    );
    // editable-by は引き継がず（不一致）、値も別決定の値で返らない
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["aggregation"]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 1 },
    ]);
  });

  it("previous.decisionId の参照先が欠けていれば、引き継がず欠落として報告する", () => {
    const result = inheritFacetsForAnswer(
      inheritInputWithPrevious({
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-1:editable-by", status: "resolved", resolution: { decision_id: "D:absent" } },
        ],
        decisions: [],
        previous: [
          {
            issueId: "OI:catalog:R-1:editable-by",
            requirementId: "R-1",
            facetId: "editable-by",
            decisionId: "D:absent",
            value: "直せる人は管理者",
          },
        ],
      }),
    );
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["aggregation"]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 1 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 0 },
    ]);
  });

  it("親の別観点を辿る経路でも、同じ事項 ID の対応が 2 つ以上あれば、その観点を引き継がず複数として報告する", () => {
    // 質問が指す事項 M は一意。親の別観点を辿る経路で、同じ事項 X の対応が 2 行（period・counted-state）。
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["M"],
      issues: [
        { id: "M", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "X", status: "resolved", resolution: { answer_id: "A:old" } },
      ],
      catalogFacets: [
        { issueId: "M", requirementId: "R-1", facetId: "aggregation" },
        { issueId: "X", requirementId: "R-1", facetId: "period" },
        { issueId: "X", requirementId: "R-1", facetId: "counted-state" },
      ],
      answerRequirements: [
        { id: "R:A:new", text: "V-new" },
        { id: "R:A:old", text: "V-old" },
      ],
      decisions: [],
      defaultClosures: [],
      sourceClosures: [],
      previous: [],
    });
    // 曖昧な 1 事項の対応から、2 観点を (b) として解決済みと扱わない（(a) の aggregation だけ）
    expect(result.facets).toEqual([
      {
        parentRequirementId: "R-1",
        facetId: "aggregation",
        kind: "a",
        basis: "A:new",
        value: "V-new",
        sourceIssueId: "M",
      },
    ]);
    expect(result.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 1 },
      { kind: "mismatch", count: 0 },
    ]);
  });

  // ── 穴 1：問いの主の事項の対象の要件を入口にする（Issue #1016）──────────────────

  it("穴 1：主が洗い出しの事項でも、その対象の要件の解決済みの観点を、入口の印つきで引き継ぐ", () => {
    const result = inheritFacetsForAnswer(entranceInput());
    expect(result.facets).toEqual([
      {
        parentRequirementId: "R-1",
        facetId: "aggregation",
        kind: "c",
        basis: "D:default:OI:catalog:R-1:aggregation",
        value: "全員を数える",
        sourceIssueId: "OI:catalog:R-1:aggregation",
        entrance: "surface",
      },
    ]);
    expect(result.noParent).toBe(0);
    expect(result.entranceInherited).toBe(1);
  });

  it("穴 1：主の事項の対象の要件から、解決済みの観点が無ければ親なし（入口の走りでも記録を変えない）", () => {
    const result = inheritFacetsForAnswer(
      entranceInput({ defaultClosures: [], decisions: [] }),
    );
    expect(result.facets).toEqual([]);
    expect(result.noParent).toBe(1);
    expect(result.entranceInherited).toBeUndefined();
  });

  it("穴 1：主が contradicts-answer の洗い出しの事項なら、入口にしない（親なし）", () => {
    const result = inheritFacetsForAnswer(
      entranceInput({
        mainIssue: { issueId: "OI-surface", origin: "surface", relation: "contradicts-answer", requirementId: "R-1" },
      }),
    );
    expect(result.facets).toEqual([]);
    expect(result.noParent).toBe(1);
  });

  it("穴 1：主が申告の点検の事項でも、同じく入口として引き継ぐ（印は surface-check）", () => {
    const result = inheritFacetsForAnswer(
      entranceInput({
        mainIssue: { issueId: "OI-surface", origin: "surface-check", requirementId: "R-1" },
      }),
    );
    expect(result.facets.map((facet) => facet.entrance)).toEqual(["surface-check"]);
    expect(result.entranceInherited).toBe(1);
  });

  it("穴 1：この答えで解けていない・対象の要件が引けない主の事項は、入口にしない", () => {
    const notResolved = inheritFacetsForAnswer(
      entranceInput({
        issues: [{ id: "OI-surface", status: "open" }],
      }),
    );
    expect(notResolved.noParent).toBe(1);
    const noRequirement = inheritFacetsForAnswer(
      entranceInput({ mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: null } }),
    );
    expect(noRequirement.noParent).toBe(1);
    const otherAnswer = inheritFacetsForAnswer(
      entranceInput({
        issues: [{ id: "OI-surface", status: "resolved", resolution: { answer_id: "A:Q9-9" } }],
      }),
    );
    expect(otherAnswer.noParent).toBe(1);
  });

  // ── 穴 2：祖先を近い順に辿り、間で止める（Issue #1016）─────────────────────────

  it("穴 2：孫の答えの要件から、根で答えで閉じた観点を、深さ 2 以上の印つきで引き継ぐ", () => {
    const result = inheritFacetsForAnswer(lineageInput());
    const aggregation = result.facets.find((facet) => facet.facetId === "aggregation");
    expect(aggregation).toMatchObject({
      kind: "b",
      basis: "A:Q0-1",
      value: "根の答えの文",
      depth: 3,
    });
    expect(result.ancestorInherited).toBe(1);
    // (a) の親の観点も引き継ぐ（深さ 1 の印は持たない）
    const a = result.facets.find((facet) => facet.facetId === "counted-state");
    expect(a).toMatchObject({ kind: "a", basis: "A:Q3-1" });
    expect(a?.depth).toBeUndefined();
  });

  it("穴 2：(b) の答え・(c) の既定・(d) の引き継ぎを、祖先の行から引く", () => {
    // editable-by は**引き継ぎの表だけ**が持つ（対応表には入れない。実際の runPlan と同じ）
    const input = lineageInput({
      catalogFacets: [
        { issueId: "OI:catalog:R:A:Q2-1:counted-state", requirementId: "R:A:Q2-1", facetId: "counted-state" },
        { issueId: "OI:catalog:R-root:aggregation", requirementId: "R-root", facetId: "aggregation" },
        { issueId: "OI:catalog:R-root:period", requirementId: "R-root", facetId: "period" },
      ],
      issues: [
        {
          id: "OI:catalog:R:A:Q2-1:counted-state",
          status: "resolved",
          resolution: { answer_id: "A:Q3-1" },
        },
        // (b) 答え
        { id: "OI:catalog:R-root:aggregation", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
        // (c) 既定
        { id: "OI:catalog:R-root:period", status: "resolved", resolution: { decision_id: "D:default:OI:catalog:R-root:period" } },
        // (d) 間の答えの要件の引き継ぎ
        {
          id: "OI:catalog:R:A:Q1-1:editable-by",
          status: "resolved",
          resolution: { decision_id: "D:inherit:OI:catalog:R:A:Q1-1:editable-by" },
        },
      ],
      decisions: [
        { id: "D:default:OI:catalog:R-root:period", value: "期間なし" },
        { id: "D:inherit:OI:catalog:R:A:Q1-1:editable-by", value: "管理者" },
      ],
      defaultClosures: [
        {
          issueId: "OI:catalog:R-root:period",
          facetId: "period",
          decisionId: "D:default:OI:catalog:R-root:period",
          value: "期間なし",
        },
      ],
      previous: [
        {
          issueId: "OI:catalog:R:A:Q1-1:editable-by",
          requirementId: "R:A:Q1-1",
          facetId: "editable-by",
          decisionId: "D:inherit:OI:catalog:R:A:Q1-1:editable-by",
          value: "管理者",
        },
      ],
    });
    const result = inheritFacetsForAnswer(input);
    const kinds = new Map(result.facets.map((facet) => [facet.facetId, facet.kind]));
    expect(kinds.get("aggregation")).toBe("b");
    expect(kinds.get("period")).toBe("c");
    expect(kinds.get("editable-by")).toBe("d");
    // 祖先から引いた 1 件ずつが深さを持つ（深さ 2 以上だけを ancestor として数える）
    expect(result.facets.find((facet) => facet.facetId === "aggregation")?.depth).toBe(3);
    expect(result.facets.find((facet) => facet.facetId === "period")?.depth).toBe(3);
    expect(result.facets.find((facet) => facet.facetId === "editable-by")?.depth).toBe(2);
    expect(result.ancestorInherited).toBe(3);
  });

  it("穴 2 の範囲の反例：間の答えの要件の目録が「決まっている」「判定不明」なら、孫で引き継がず止める", () => {
    // 親 R:A:Q2-1（行なし）→ 間 R:A:Q1-1（行なし・目録が決めている）→ 根 R-root（答えで解決済み）
    for (const status of ["決まっている", "判定不明"] as const) {
      const result = inheritFacetsForAnswer(
        lineageInput({
          catalogTargets: [{ requirementId: "R:A:Q1-1", facetId: "aggregation", status }],
        }),
      );
      // 孫で引き継がず、止めた数を 1 に数える。根の観点 aggregation は引き継がない（(a) の counted-state だけ）
      expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
      expect(result.stoppedAtIntermediate).toBe(1);
    }
  });

  it("穴 2：系統が途中で辿れないなら、そこで止まり、引き継がない", () => {
    // 親は (a) の counted-state だけ。祖先 R:A:Q1-1 の aggregation は open（行はあるが解決していない）。
    // さらに上（根 R-root）は系統に無い（`ancestors` に含まれない）ので、辿れない。
    const result = inheritFacetsForAnswer(
      lineageInput({
        catalogFacets: [
          { issueId: "OI:catalog:R:A:Q2-1:counted-state", requirementId: "R:A:Q2-1", facetId: "counted-state" },
          { issueId: "OI:catalog:R:A:Q1-1:aggregation", requirementId: "R:A:Q1-1", facetId: "aggregation" },
        ],
        issues: [
          {
            id: "OI:catalog:R:A:Q2-1:counted-state",
            status: "resolved",
            resolution: { answer_id: "A:Q3-1" },
          },
          { id: "OI:catalog:R:A:Q1-1:aggregation", status: "open" },
        ],
        ancestors: ["R:A:Q1-1"],
      }),
    );
    // 祖先の行は open だが、そこで止まり（より上は無い）、引き継がない。辿れないので止めた数には数えない
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
    expect(result.stoppedAtIntermediate).toBeUndefined();
    expect(result.ancestorInherited).toBeUndefined();
  });

  it("近い方が勝つ：親の要件にその観点の行があれば、祖先に別の値の解決があっても親の行で決まる", () => {
    // 親 R:A:Q2-1 の aggregation は行があり開いている。根 R-root の aggregation は答えで解決済み
    const result = inheritFacetsForAnswer(
      lineageInput({
        catalogFacets: [
          { issueId: "OI:catalog:R:A:Q2-1:counted-state", requirementId: "R:A:Q2-1", facetId: "counted-state" },
          { issueId: "OI:catalog:R:A:Q2-1:aggregation", requirementId: "R:A:Q2-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-root:aggregation", requirementId: "R-root", facetId: "aggregation" },
        ],
        issues: [
          {
            id: "OI:catalog:R:A:Q2-1:counted-state",
            status: "resolved",
            resolution: { answer_id: "A:Q3-1" },
          },
          { id: "OI:catalog:R:A:Q2-1:aggregation", status: "open" },
          { id: "OI:catalog:R-root:aggregation", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
        ],
      }),
    );
    // 親の行が open なら、そこで決める（祖先の解決済みの値は引き継がず、祖先へ進まない）
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
    expect(result.ancestorInherited).toBeUndefined();
  });

  // ── V-1：間の祖先の行が止める観点で、それより上の根の解決を引き継がない（Issue #1018）──────────
  it("V-1：間の祖先の行が「開いている」「根拠が引けない」「不一致」なら、それより上の根の解決を引き継がない", () => {
    const middleIssueId = "OI:catalog:R:A:Q1-1:aggregation";
    const cases: readonly {
      readonly label: string;
      readonly row: {
        readonly id: string;
        readonly status: string;
        readonly resolution?: { readonly answer_id?: string; readonly decision_id?: string; readonly reason?: string };
      };
      readonly decisions?: readonly { readonly id: string; readonly value: string }[];
      readonly defaultClosures?: readonly {
        readonly issueId: string;
        readonly facetId: string;
        readonly decisionId: string;
        readonly value: string;
      }[];
    }[] = [
      // 中間の祖先 R:A:Q1-1 の aggregation が open（行はあるが解決していない）
      { label: "開いている", row: { id: middleIssueId, status: "open" } },
      // resolved だが根拠（answer_id・decision_id）が無い
      { label: "根拠が引けない", row: { id: middleIssueId, status: "resolved" } },
      // resolved で決定を指すが、既定の記録の観点と食い違う（不一致）
      {
        label: "不一致",
        row: { id: middleIssueId, status: "resolved", resolution: { decision_id: "D:mid" } },
        decisions: [{ id: "D:mid", value: "中" }],
        defaultClosures: [{ issueId: middleIssueId, facetId: "period", decisionId: "D:mid", value: "中" }],
      },
    ];
    for (const one of cases) {
      const base = lineageInput();
      const result = inheritFacetsForAnswer({
        ...base,
        // 中間の祖先 R:A:Q1-1 に aggregation の行を足す（根 R-root には別の値の解決がある）
        catalogFacets: [
          ...base.catalogFacets,
          { issueId: middleIssueId, requirementId: "R:A:Q1-1", facetId: "aggregation" },
        ],
        issues: [...base.issues, one.row],
        ...(one.decisions === undefined ? {} : { decisions: one.decisions }),
        ...(one.defaultClosures === undefined ? {} : { defaultClosures: one.defaultClosures }),
      });
      // 中間で止まるので、根 R-root の答え A:Q0-1 の値「根の答えの文」を引き継がない
      expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
      expect(result.facets.some((facet) => facet.value === "根の答えの文")).toBe(false);
      expect(result.ancestorInherited).toBeUndefined();
    }
  });

  // ── V-2：集合に目録の事項があれば、別の決定で閉じていても洗い出しの入口を使わない（Issue #1018）──
  it("V-2：集合に目録の事項があれば（別の決定で閉じていても）入口を使わない——親に解決済みの行が 1 つだけでも", () => {
    // `setHasCatalogEntry` の条件を消すと、集合の目録の事項 M を親にできないまま入口が発火し、親 R-1 の
    // 解決済みの period（1 行だけ）を引き継いでしまう。条件があるので入口は働かず、親なしのまま。
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      // 集合に目録の事項 M（別の決定 D-other で閉じる）と、モデル作の主の事項 OI-surface が両方ある
      issueIds: ["M", "OI-surface"],
      issues: [
        { id: "M", status: "resolved", resolution: { decision_id: "D-other" } },
        { id: "OI-surface", status: "resolved", resolution: { answer_id: "A:new" } },
        // 親 R-1 の period に、解決済みの行が 1 つだけある（入口から引ける解決）
        { id: "OI:catalog:R-1:period", status: "resolved", resolution: { decision_id: "D:def" } },
      ],
      catalogFacets: [
        { issueId: "M", requirementId: "R-1", facetId: "aggregation" },
        { issueId: "OI:catalog:R-1:period", requirementId: "R-1", facetId: "period" },
      ],
      answerRequirements: [{ id: "R:A:new", text: "V-new" }],
      decisions: [
        { id: "D-other", value: "x" },
        { id: "D:def", value: "数える" },
      ],
      defaultClosures: [
        { issueId: "OI:catalog:R-1:period", facetId: "period", decisionId: "D:def", value: "数える" },
      ],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: "R-1" },
    });
    // 集合に目録の事項 M があるので入口は働かず、この答えで解けた目録の事項も無いので親なし
    expect(result.facets).toEqual([]);
    expect(result.noParent).toBe(1);
    expect(result.entranceInherited).toBeUndefined();
  });

  // ── 差し戻し（codex 独立レビュー）で足した試験 ─────────────────────────────

  // 指摘 2：別要件の alsoCloses で親と祖先の系統が食い違う
  it("指摘 2：別々の要件を閉じたら（alsoCloses が別の要件）、(a) に限り祖先を辿らない", () => {
    // 主の目録の事項（要件 R-1 の aggregation）を答えが解き、alsoCloses が別の要件 R-2 の事項も閉じる。
    // 祖先の R-root に解決済みの period があっても、複数要件を閉じたので (a) だけ（祖先は辿らない）。
    const result = inheritFacetsForAnswer(
      inheritInput({
        issueIds: ["OI:catalog:R-1:aggregation", "OI:catalog:R-2:counted-state"],
        issues: [
          { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-2:counted-state", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          { id: "OI:catalog:R-root:period", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
        ],
        catalogFacets: [
          { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
          { issueId: "OI:catalog:R-2:counted-state", requirementId: "R-2", facetId: "counted-state" },
          { issueId: "OI:catalog:R-root:period", requirementId: "R-root", facetId: "period" },
        ],
        answerRequirements: [
          { id: "R:A:Q1-1", text: "全員を数える" },
          { id: "R:A:Q0-1", text: "根の文" },
        ],
        ancestors: ["R-root"],
        closedRequirementIds: ["R-1", "R-2"],
      }),
    );
    // (a) の 2 件だけ・親が複数として報告。祖先の period は深さ 2 で入らない
    expect(result.facets.map((facet) => facet.kind)).toEqual(["a", "a"]);
    expect(result.multipleParents).toBe(1);
    expect(result.ancestorInherited).toBeUndefined();
  });

  // 指摘 3：集合に目録の事項が残っていても洗い出し入口に入る
  it("指摘 3：集合に目録の事項があれば（別の決定で閉じていても）、洗い出しの入口を使わない", () => {
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      // 集合に目録の事項 M（別の決定で閉じる）と、モデル作の主の事項 OI-surface が両方ある
      issueIds: ["M", "OI-surface"],
      issues: [
        { id: "M", status: "resolved", resolution: { decision_id: "D-other" } },
        { id: "OI-surface", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { decision_id: "D:def" } },
      ],
      catalogFacets: [
        { issueId: "M", requirementId: "R-1", facetId: "aggregation" },
        { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
      ],
      answerRequirements: [{ id: "R:A:new", text: "V-new" }],
      decisions: [
        { id: "D-other", value: "x" },
        { id: "D:def", value: "数える" },
      ],
      defaultClosures: [
        { issueId: "OI:catalog:R-1:aggregation", facetId: "aggregation", decisionId: "D:def", value: "数える" },
      ],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: "R-1" },
    });
    // 集合に目録の事項 M があるので入口は働かず、この答えで解けた目録の事項も無いので親なし
    expect(result.facets).toEqual([]);
    expect(result.noParent).toBe(1);
    expect(result.entranceInherited).toBeUndefined();
  });

  // 指摘 4：実際に開かなかった観点を数え、入口の停止を落とす
  it("指摘 4：入口から辿って範囲の判定で止まったら、引き継ぎ 0 件でも止めた数を落とさない", () => {
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI-surface"],
      issues: [{ id: "OI-surface", status: "resolved", resolution: { answer_id: "A:new" } }],
      // 親 R-1 の period の行は**無い**（catalogFacets に無い）。差分の目録がその観点を「決まっている」と判定
      catalogFacets: [],
      answerRequirements: [{ id: "R:A:new", text: "V-new" }],
      decisions: [],
      defaultClosures: [],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: "R-1" },
      // 親 R-1 の period は行が無く、差分の目録が「決まっている」と判定している → 止める（引き継がない）
      catalogTargets: [{ requirementId: "R-1", facetId: "period", status: "決まっている" }],
      openedFacets: ["period"],
    });
    // 入口で 1 件も引き継がず親なしだが、対象の観点で止めた 1 件は残す
    expect(result.facets).toEqual([]);
    expect(result.noParent).toBe(1);
    expect(result.stoppedAtIntermediate).toBe(1);
  });

  it("指摘 4：差分が開かなかった観点は、入口・祖先の件数に数えない（開いた観点だけ）", () => {
    // 親 R-1 の aggregation は既定で閉じる（解決済み）。だが差分の目録は aggregation を開いていない
    const notOpened = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI-surface"],
      issues: [
        { id: "OI-surface", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { decision_id: "D:def" } },
      ],
      catalogFacets: [{ issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" }],
      answerRequirements: [{ id: "R:A:new", text: "V-new" }],
      decisions: [{ id: "D:def", value: "数える" }],
      defaultClosures: [
        { issueId: "OI:catalog:R-1:aggregation", facetId: "aggregation", decisionId: "D:def", value: "数える" },
      ],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: "R-1" },
      // 差分が開いた観点は period だけ（aggregation は開いていない）
      openedFacets: ["period"],
    });
    // aggregation は引き継がない（開いていないので件数にも数えない）→ 引き継ぎ 0・親なし
    expect(notOpened.facets).toEqual([]);
    expect(notOpened.entranceInherited).toBeUndefined();
    expect(notOpened.noParent).toBe(1);
  });

  // 指摘 5：近い曖昧な対応を消して祖先から値を取る
  it("指摘 5：近い要件に曖昧な行（同じ事項 ID の対応が 2 つ以上）があれば、そこで止まり根の解決済みを取らない", () => {
    const result = inheritFacetsForAnswer(
      inheritInput({
        issueIds: ["M"],
        issues: [
          { id: "M", status: "resolved", resolution: { answer_id: "A:Q1-1" } },
          // 近い要件 R:mid は X の行（X は 2 つの対応を持つ＝曖昧）。X 自体は open
          { id: "X", status: "open" },
          // 根 R-root は Y で解決済み
          { id: "Y", status: "resolved", resolution: { answer_id: "A:Q0-1" } },
        ],
        catalogFacets: [
          // 親の観点は aggregation ではなく counted-state（aggregation を (a) で埋めないため）
          { issueId: "M", requirementId: "R-1", facetId: "counted-state" },
          { issueId: "X", requirementId: "R:mid", facetId: "aggregation" },
          { issueId: "X", requirementId: "R:mid", facetId: "period" },
          { issueId: "Y", requirementId: "R-root", facetId: "aggregation" },
        ],
        answerRequirements: [
          { id: "R:A:Q1-1", text: "全員を数える" },
          { id: "R:A:Q0-1", text: "根の文" },
        ],
        ancestors: ["R:mid", "R-root"],
      }),
    );
    // 近い R:mid の aggregation は曖昧（複数）で止まる。根 R-root の解決済みは引き継がず、深さ 2 で入らない
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
    expect(result.ancestorInherited).toBeUndefined();
    // この曖昧は B-1 の探索で見つけたもの。旧 unresolved には足さない（base は祖先を見ない。Review 指摘 4）
    expect(result.unresolved).toEqual(NO_MISSES);
  });

  // 指摘 6：循環・辿れない終端を、実際の閉鎖記録から導いた祖先の並びで試す
  it("指摘 6：実際の閉鎖記録から導いた祖先で、循環を閉じる要件の値を拾わない", () => {
    // 系統: 孫 R:A:1 → 中間 R:A:2 → 循環で R:A:1 に戻る（A:1 の主の要件は R:A:2、A:2 の主の要件は R:A:1）
    const chain = [answerClosure("A:1", "R:A:2"), answerClosure("A:2", "R:A:1")];
    const ancestors = ancestorRequirementIdsOf("R:A:1", chain);
    // 循環の起点 R:A:1 は候補に戻らない（自身を祖先にしない）
    expect(ancestors).toEqual([]);
    // 祖先が空なら、親より上の解決済みの値を引き継がない（実際の遷移で孫は開く）
    const result = inheritFacetsForAnswer({
      answerId: "A:1",
      issueIds: ["OI:catalog:R:A:2:counted-state"],
      issues: [
        { id: "OI:catalog:R:A:2:counted-state", status: "resolved", resolution: { answer_id: "A:1" } },
        // 循環の起点 R:A:1 に aggregation の解決済み（答え）があっても、祖先に入らないので拾わない
        { id: "OI:catalog:R:A:1:aggregation", status: "resolved", resolution: { answer_id: "A:0" } },
      ],
      catalogFacets: [
        { issueId: "OI:catalog:R:A:2:counted-state", requirementId: "R:A:2", facetId: "counted-state" },
        { issueId: "OI:catalog:R:A:1:aggregation", requirementId: "R:A:1", facetId: "aggregation" },
      ],
      answerRequirements: [
        { id: "R:A:1", text: "孫の文" },
        { id: "R:A:0", text: "循環の起点の文" },
      ],
      decisions: [],
      defaultClosures: [],
      sourceClosures: [],
      previous: [],
      ancestors,
    });
    // (a) の counted-state だけ。循環の起点 R:A:1 の解決済みは拾わない
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
    expect(result.ancestorInherited).toBeUndefined();
  });

  // ── 差し戻し 2（codex 差分再確認）で足した試験 ──────────────────────────────

  it("指摘 2（追加）：入口でも、別々の要件を 2 件閉じたら祖先を辿らず（entry の引き継ぎなし）、旧診断は base のまま", () => {
    // 集合は洗い出しの事項 2 件（目録の事項なし）→ 入口。閉じた要件は R-1 と R-2 の 2 つ。
    // 入口の経路も複数要件では B-1 の探索をしない（Review 指摘 2）。親 R-1 に period の既定があっても
    // 引き継がず、旧診断（noParent/unresolved）は base と同じ（Review 指摘 4）。
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI-s1", "OI-s2"],
      issues: [
        { id: "OI-s1", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI-s2", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI:catalog:R-1:period", status: "resolved", resolution: { decision_id: "D:def" } },
      ],
      catalogFacets: [{ issueId: "OI:catalog:R-1:period", requirementId: "R-1", facetId: "period" }],
      answerRequirements: [{ id: "R:A:new", text: "V" }],
      decisions: [{ id: "D:def", value: "P" }],
      defaultClosures: [
        { issueId: "OI:catalog:R-1:period", facetId: "period", decisionId: "D:def", value: "P" },
      ],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-s1", origin: "surface", requirementId: "R-1" },
      closedRequirementIds: ["R-1", "R-2"],
      openedFacets: ["period"],
    });
    expect(result.facets).toEqual([]);
    // base と同じ（入口は親を決めるが何も引き継がず親なし）
    expect(result.noParent).toBe(1);
    expect(result.multipleParents).toBe(0);
    expect(result.unresolved).toEqual(NO_MISSES);
    expect(result.entranceInherited).toBeUndefined();
  });

  it("指摘 4（追加）：開かなかった観点でも、親の根拠欠落は旧どおり unresolved に数える（noParent/件数を変えない）", () => {
    // 親 R:p に aggregation の行（決定 D-noc で解決済みだが閉じた記録が無い＝missing）。差分は何も開かなかった。
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI:catalog:R:p:counted-state"],
      issues: [
        { id: "OI:catalog:R:p:counted-state", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI:catalog:R:p:aggregation", status: "resolved", resolution: { decision_id: "D-noc" } },
      ],
      catalogFacets: [
        { issueId: "OI:catalog:R:p:counted-state", requirementId: "R:p", facetId: "counted-state" },
        { issueId: "OI:catalog:R:p:aggregation", requirementId: "R:p", facetId: "aggregation" },
      ],
      answerRequirements: [{ id: "R:A:new", text: "V" }],
      decisions: [{ id: "D-noc", value: "X" }],
      defaultClosures: [],
      sourceClosures: [],
      previous: [],
      openedFacets: [],
    });
    // base は開かなかった観点も親の行を辿って missing を 1 数える（旧 unresolved を保つ）
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
    expect(result.unresolved).toContainEqual({ kind: "missing", count: 1 });
    // 入口の試行では旧 unresolved を変えない（親なし・missing 0）
    const entranced = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI-surface"],
      issues: [
        { id: "OI-surface", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI:catalog:R-1:aggregation", status: "resolved", resolution: { decision_id: "D-noc" } },
      ],
      catalogFacets: [{ issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" }],
      answerRequirements: [{ id: "R:A:new", text: "V" }],
      decisions: [{ id: "D-noc", value: "X" }],
      defaultClosures: [],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: "R-1" },
      openedFacets: ["aggregation"],
    });
    expect(entranced.noParent).toBe(1);
    expect(entranced.unresolved).toEqual([
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 0 },
    ]);
  });

  it("指摘 4（追加 2）：祖先だけに根拠欠落がある走りは、追加欄がどれも 0 なので旧 unresolved を数えない（base と同じ 0）", () => {
    // 親 R-1 の counted-state をこの答えが解いた（(a)）。祖先 R:root の aggregation は、決定で解決済みだが
    // 閉じた記録が無い（missing）。差分は aggregation を開いたが、引き継ぎ・停止・入口はどれも 0。
    // base は祖先を辿らないので missing は 0。B-1 の探索結果で旧診断を足さない（Review 指摘 4）。
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI:catalog:R-1:counted-state"],
      issues: [
        { id: "OI:catalog:R-1:counted-state", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI:catalog:R:root:aggregation", status: "resolved", resolution: { decision_id: "D-noc" } },
      ],
      catalogFacets: [
        { issueId: "OI:catalog:R-1:counted-state", requirementId: "R-1", facetId: "counted-state" },
        { issueId: "OI:catalog:R:root:aggregation", requirementId: "R:root", facetId: "aggregation" },
      ],
      answerRequirements: [{ id: "R:A:new", text: "V" }],
      decisions: [{ id: "D-noc", value: "X" }],
      defaultClosures: [],
      sourceClosures: [],
      previous: [],
      ancestors: ["R:root"],
      openedFacets: ["aggregation"],
    });
    // (a) だけを引き継ぎ、追加欄はどれも出ない
    expect(result.facets.map((facet) => facet.facetId)).toEqual(["counted-state"]);
    expect(result.ancestorInherited).toBeUndefined();
    expect(result.entranceInherited).toBeUndefined();
    expect(result.stoppedAtIntermediate).toBeUndefined();
    // 旧診断は base と同じ（noParent 0・件数 0・missing は祖先の探索では数えない）
    expect(result.noParent).toBe(0);
    expect(result.multipleParents).toBe(0);
    expect(result.unresolved).toEqual(NO_MISSES);
  });

  it("差分再確認 4：複数の要件を閉じたら、親の (b)〜(d) も適用しない（(a) だけ。主が洗い出し・alsoCloses が別要件の目録）", () => {
    // 主は洗い出しの事項 OI-surface（要件 R:A:Q1-1）。alsoCloses は別の要件 R:A:Q1-2 の目録の事項
    //（aggregation。答えで解く＝(a)）。R:A:Q1-2 には period の既定行（(c)）がある。孫 R:A:Q2-1 が period を
    // 開く。**閉じた要件が 2 つなので (a) だけ**——親の (c) の period を持ち込まない（Review 差分再確認 4）。
    const result = inheritFacetsForAnswer({
      answerId: "A:Q2-1",
      issueIds: ["OI-surface", "OI:catalog:R:A:Q1-2:aggregation"],
      issues: [
        { id: "OI-surface", status: "resolved", resolution: { answer_id: "A:Q2-1" } },
        { id: "OI:catalog:R:A:Q1-2:aggregation", status: "resolved", resolution: { answer_id: "A:Q2-1" } },
        { id: "OI:catalog:R:A:Q1-2:period", status: "resolved", resolution: { decision_id: "D:def:period" } },
      ],
      catalogFacets: [
        { issueId: "OI:catalog:R:A:Q1-2:aggregation", requirementId: "R:A:Q1-2", facetId: "aggregation" },
        { issueId: "OI:catalog:R:A:Q1-2:period", requirementId: "R:A:Q1-2", facetId: "period" },
      ],
      answerRequirements: [{ id: "R:A:Q2-1", text: "孫の答え" }],
      decisions: [{ id: "D:def:period", value: "期間の条件を足さない" }],
      defaultClosures: [
        {
          issueId: "OI:catalog:R:A:Q1-2:period",
          facetId: "period",
          decisionId: "D:def:period",
          value: "期間の条件を足さない",
        },
      ],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-surface", origin: "surface", requirementId: "R:A:Q1-1" },
      closedRequirementIds: ["R:A:Q1-1", "R:A:Q1-2"],
      openedFacets: ["period"],
    });
    // (a) の aggregation だけを引き継ぎ、period は引き継がない（開いたまま既定へ進む）
    expect(result.facets.map((facet) => [facet.facetId, facet.kind])).toEqual([["aggregation", "a"]]);
    // 旧診断は base のまま（入口も祖先も引かないので noParent・multipleParents・件数は 0）
    expect(result.noParent).toBe(0);
    expect(result.multipleParents).toBe(0);
    expect(result.unresolved).toEqual(NO_MISSES);
    expect(result.ancestorInherited).toBeUndefined();
    expect(result.entranceInherited).toBeUndefined();
  });

  it("差分再確認 4（codex の走り）：主が洗い出し・alsoCloses が別要件の目録のとき、閉じた要件が 2 つでも (a) だけ", () => {
    // codex の走り（1 往復目に入口で引き継ぎ・2 往復目に主が洗い出しで別要件の目録を alsoCloses）。
    // 主 OI-diff は洗い出しの事項なので `parentEntries` には入らない（base の 687–721 行）。base は
    // `parentRequirementIds.size === 1`（alsoCloses の R:A:Q1-2 だけ）なので (b)〜(d) を辿り、R:A:Q1-2 の
    // **period の既定 (c) を引き継ぐ**（孫の period が inherited）。HEAD は閉じた要件が 2 つ（R:A:Q1-1・
    // R:A:Q1-2）なので (a) だけにし、period を開いたまま既定へ進める。**この差が受入条件の衝突**（§申告）。
    const result = inheritFacetsForAnswer({
      answerId: "A:Q2-1",
      issueIds: ["OI-diff", "OI:catalog:R:A:Q1-2:editable-by"],
      issues: [
        { id: "OI-diff", status: "resolved", resolution: { answer_id: "A:Q2-1" } },
        { id: "OI:catalog:R:A:Q1-2:editable-by", status: "resolved", resolution: { answer_id: "A:Q2-1" } },
        { id: "OI:catalog:R:A:Q1-2:period", status: "resolved", resolution: { decision_id: "D:def:period" } },
      ],
      catalogFacets: [
        { issueId: "OI:catalog:R:A:Q1-2:editable-by", requirementId: "R:A:Q1-2", facetId: "editable-by" },
        { issueId: "OI:catalog:R:A:Q1-2:period", requirementId: "R:A:Q1-2", facetId: "period" },
      ],
      answerRequirements: [{ id: "R:A:Q2-1", text: "孫の答え" }],
      decisions: [{ id: "D:def:period", value: "期間の条件を足さない" }],
      defaultClosures: [
        {
          issueId: "OI:catalog:R:A:Q1-2:period",
          facetId: "period",
          decisionId: "D:def:period",
          value: "期間の条件を足さない",
        },
      ],
      sourceClosures: [],
      previous: [],
      mainIssue: { issueId: "OI-diff", origin: "surface", relation: "new", requirementId: "R:A:Q1-1" },
      closedRequirementIds: ["R:A:Q1-1", "R:A:Q1-2"],
      openedFacets: ["period"],
    });
    // **引く観点は (a) の 1 件だけ**（period は引かない。base は period を (c) で引いていた）
    expect(result.facets.map((facet) => [facet.facetId, facet.kind])).toEqual([["editable-by", "a"]]);
    // 旧診断：base と同じ件数（noParent 0・multipleParents 0・件数 0）。`65d4fe7` の multipleParents:1 にはしない
    expect(result.noParent).toBe(0);
    expect(result.multipleParents).toBe(0);
    expect(result.unresolved).toEqual(NO_MISSES);
    expect(result.ancestorInherited).toBeUndefined();
    expect(result.entranceInherited).toBeUndefined();
    expect(result.stoppedAtIntermediate).toBeUndefined();
  });

  it("指摘 9（追加）：親の行と祖先の行が混じっても、#461 の親の対応順を保ち、新しい分だけ後ろに載せる", () => {
    // 親 R:p に period（既定=c）と aggregation（引き継ぎ=d）。差分は aggregation→period の順に開いた。
    // 孫の引き継ぎの並びは、開いた目録順ではなく **#461 の親の対応順**（period, aggregation）になる。
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI:catalog:R:p:counted-state"],
      issues: [
        { id: "OI:catalog:R:p:counted-state", status: "resolved", resolution: { answer_id: "A:new" } },
        { id: "OI:catalog:R:p:period", status: "resolved", resolution: { decision_id: "D:def:period" } },
        { id: "OI:catalog:R:p:aggregation", status: "resolved", resolution: { decision_id: "D:prev:agg" } },
      ],
      catalogFacets: [
        { issueId: "OI:catalog:R:p:counted-state", requirementId: "R:p", facetId: "counted-state" },
        { issueId: "OI:catalog:R:p:period", requirementId: "R:p", facetId: "period" },
      ],
      answerRequirements: [{ id: "R:A:new", text: "V" }],
      decisions: [
        { id: "D:def:period", value: "P" },
        { id: "D:prev:agg", value: "G" },
      ],
      defaultClosures: [
        { issueId: "OI:catalog:R:p:period", facetId: "period", decisionId: "D:def:period", value: "P" },
      ],
      sourceClosures: [],
      previous: [
        {
          issueId: "OI:catalog:R:p:aggregation",
          requirementId: "R:p",
          facetId: "aggregation",
          decisionId: "D:prev:agg",
          value: "G",
        },
      ],
      // 差分は aggregation を先に開いた（開いた順で並べ替えない）
      openedFacets: ["aggregation", "period"],
    });
    // base と同じ順（counted-state の (a)、period の (c)、aggregation の (d)）
    expect(result.facets.map((facet) => [facet.facetId, facet.kind])).toEqual([
      ["counted-state", "a"],
      ["period", "c"],
      ["aggregation", "d"],
    ]);
  });

  it("指摘 10（追加）：(a) で解決した観点は、祖先の探索と停止計数から外す", () => {
    // 親 R:p の aggregation をこの答えが解いた（(a)）。差分は aggregation を開き、祖先 R:root は
    // aggregation を「決まっている」と判定している。それでも (a) があるので stop を数えない。
    const result = inheritFacetsForAnswer({
      answerId: "A:new",
      issueIds: ["OI:catalog:R:p:aggregation"],
      issues: [{ id: "OI:catalog:R:p:aggregation", status: "resolved", resolution: { answer_id: "A:new" } }],
      catalogFacets: [{ issueId: "OI:catalog:R:p:aggregation", requirementId: "R:p", facetId: "aggregation" }],
      answerRequirements: [{ id: "R:A:new", text: "V" }],
      decisions: [],
      defaultClosures: [],
      sourceClosures: [],
      previous: [],
      ancestors: ["R:root"],
      catalogTargets: [{ requirementId: "R:root", facetId: "aggregation", status: "決まっている" }],
      openedFacets: ["aggregation"],
    });
    expect(result.facets.map((facet) => [facet.facetId, facet.kind])).toEqual([["aggregation", "a"]]);
    expect(result.stoppedAtIntermediate).toBeUndefined();
  });
});

/** 要件 × 観点の判定の控え（Issue #1021 の純関数の試験用） */
type AncestorStatusEntry = {
  readonly requirementId: string;
  readonly facetId: string;
  readonly status: "当てはまらない" | "決まっている" | "開いている" | "判定不明";
};

/** 判定の控えをそのまま返す（試験の可読性のためだけの補助） */
function descendantStatuses(entries: readonly AncestorStatusEntry[]): readonly AncestorStatusEntry[] {
  return entries;
}

/** 事項の行がある要件 × 観点をそのまま返す（試験の可読性のためだけの補助） */
function descendantRows(entries: readonly { readonly requirementId: string; readonly facetId: string }[]) {
  return entries;
}

describe("既定を当てる前の系統の確認（04 §3 P3・Issue #1021）", () => {
  const ascendant = [
    { requirementId: "R:mid", facetId: "period", status: "当てはまらない" as const },
    { requirementId: "R:root", facetId: "period", status: "決まっている" as const },
  ];

  it("中間が「当てはまらない」で根が「決まっている」なら、既定を当てない（根の要件 ID）", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid", "R:root"],
        statuses: descendantStatuses(ascendant),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "suppress", ancestorRequirementId: "R:root", stoppedUnknown: 0 });
  });

  it("中間を点検していない場合も、根が「決まっている」なら同じく当てない", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid", "R:root"],
        statuses: descendantStatuses([{ requirementId: "R:root", facetId: "period", status: "決まっている" }]),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "suppress", ancestorRequirementId: "R:root", stoppedUnknown: 0 });
  });

  it("親が「決まっている」（深さ 1）でも同じく当てない", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:parent"],
        statuses: descendantStatuses([{ requirementId: "R:parent", facetId: "period", status: "決まっている" }]),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "suppress", ancestorRequirementId: "R:parent", stoppedUnknown: 0 });
  });

  it("近い要件にその観点の行があれば、上に「決まっている」があっても働かない", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid", "R:root"],
        statuses: descendantStatuses(ascendant),
        rows: descendantRows([{ requirementId: "R:mid", facetId: "period" }]),
      }),
    ).toEqual({ verdict: "none", stoppedUnknown: 0 });
  });

  it("中間が「判定不明」なら働かず、止めた数が 1 になる", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid", "R:root"],
        statuses: descendantStatuses([
          { requirementId: "R:mid", facetId: "period", status: "判定不明" },
          { requirementId: "R:root", facetId: "period", status: "決まっている" },
        ]),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "stopped-unknown", stoppedUnknown: 1 });
  });

  it("行が無く判定が「開いている」なら、上に「決まっている」があっても止める（規則は働かない）", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid", "R:root"],
        statuses: descendantStatuses([
          { requirementId: "R:mid", facetId: "period", status: "開いている" },
          { requirementId: "R:root", facetId: "period", status: "決まっている" },
        ]),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "none", stoppedUnknown: 0 });
  });

  it("系統の終わりでは働かない（当てはまらないだけ・判定が無いだけ）", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid"],
        statuses: descendantStatuses([{ requirementId: "R:mid", facetId: "period", status: "当てはまらない" }]),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "none", stoppedUnknown: 0 });
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: [],
        statuses: descendantStatuses(ascendant),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "none", stoppedUnknown: 0 });
  });

  it("系統が循環していても働かない（同じ要件を 2 度見ない）", () => {
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid", "R:child", "R:root"],
        statuses: descendantStatuses([
          { requirementId: "R:root", facetId: "period", status: "決まっている" },
        ]),
        rows: descendantRows([]),
      }),
    ).toEqual({ verdict: "none", stoppedUnknown: 0 });
  });

  it("行の集合と判定の控えは、要件 × 観点の組で引く（別の観点・別の要件の行では止まらない）", () => {
    // 行があるのは別の観点（同じ要件の aggregation）だけなので、period の判定は根まで届く
    expect(
      ancestorDefaultOutcome({
        requirementId: "R:child",
        facetId: "period",
        lineage: ["R:mid", "R:root"],
        statuses: descendantStatuses(ascendant),
        rows: descendantRows([{ requirementId: "R:mid", facetId: "aggregation" }]),
      }),
    ).toEqual({ verdict: "suppress", ancestorRequirementId: "R:root", stoppedUnknown: 0 });
    // `catalogTargetKey` で作った鍵と、内部の鍵の組み方が一致する（同じ入力で同じ結果）
    expect(catalogTargetKey("R:mid", "aggregation")).toBe("R:mid\u0000aggregation");
  });
});

// ── Issue #1043：系統の答えで重大な観点を閉じる（根拠の答えと条件の純粋な関数）─────────────
/** 引き継いだ観点の試験用の入力（Issue #1043） */
function inheritedFacetOf(kind: InheritFacetKind, sourceIssueId: string): InheritedFacet {
  return {
    parentRequirementId: "R-1",
    facetId: "aggregation",
    kind,
    basis: "A:Q1-1",
    value: "全員を数える",
    sourceIssueId,
  };
}

/** 出どころの事項の行の試験用の入力（Issue #1043） */
function sourceRowOf(resolution: InheritFacetIssueRow["resolution"]): InheritFacetIssueRow {
  return {
    id: "OI:source",
    status: "resolved",
    ...(resolution === undefined ? {} : { resolution }),
  };
}

/** それまでの引き継ぎの表の試験用の入力（Issue #1043） */
function previousTableOf(answerId: string | null, decisionId = "D:inherit:OI:source"): InheritFacetPrevious {
  return {
    issueId: "OI:source",
    requirementId: "R:A:Q1-1",
    facetId: "aggregation",
    decisionId,
    value: "全員を数える",
    answerId,
  };
}

describe("引き継いだ観点の根拠の答えを決める（Issue #1043）", () => {
  it("(a) 出どころの事項が答えで解けていれば、その答えを返す", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("a", "OI:source"),
        sourceRow: sourceRowOf({ answer_id: "A:Q1-1" }),
        previous: [],
      }),
    ).toBe("A:Q1-1");
  });

  it("(b) 答えで解けた行は、その答えを返す", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("b", "OI:source"),
        sourceRow: sourceRowOf({ answer_id: "A:Q1-2" }),
        previous: [],
      }),
    ).toBe("A:Q1-2");
  });

  it("(b) 依頼文で閉じた行は、答えではない（null）", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("b", "OI:source"),
        sourceRow: sourceRowOf({ decision_id: "D:source:OI:source", reason: "引用" }),
        previous: [],
      }),
    ).toBeNull();
  });

  it("(c) 既定で閉じた行は、答えではない（null）", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("c", "OI:source"),
        sourceRow: sourceRowOf({ decision_id: "D:default:OI:source", reason: "既定" }),
        previous: [],
      }),
    ).toBeNull();
  });

  it("(d) 答えを持つ行からは、その答えを写す", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("d", "OI:source"),
        sourceRow: sourceRowOf({ decision_id: "D:inherit:OI:source" }),
        previous: [previousTableOf("A:Q1-1")],
      }),
    ).toBe("A:Q1-1");
  });

  it("(d) 答えを持たない行からは、答えではない（null）", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("d", "OI:source"),
        sourceRow: sourceRowOf({ decision_id: "D:inherit:OI:source" }),
        previous: [previousTableOf(null)],
      }),
    ).toBeNull();
  });

  it("#1032 の行（D:ancestor）は、答えではない（null）", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("d", "OI:source"),
        sourceRow: sourceRowOf({ decision_id: "D:ancestor:OI:source" }),
        previous: [previousTableOf(null, "D:ancestor:OI:source")],
      }),
    ).toBeNull();
  });

  it("この規則で閉じた行（D:ancestor）は、答えではない（null）", () => {
    expect(
      inheritedFacetAnswerOf({
        facet: inheritedFacetOf("d", "OI:source"),
        sourceRow: sourceRowOf({ decision_id: "D:ancestor:OI:source" }),
        previous: [previousTableOf(null, "D:ancestor:OI:source")],
      }),
    ).toBeNull();
  });
});

describe("系統の答えで重大な観点を閉じるかの判定（Issue #1043）", () => {
  const base = {
    requirementId: "R:A:Q3-1",
    facetId: "counted-state",
    lineage: ["R:A:Q2-1", "R:A:Q1-2", "R-8"],
    statuses: [
      { requirementId: "R:A:Q2-1", facetId: "counted-state", status: "決まっている" as const },
      { requirementId: "R:A:Q1-2", facetId: "counted-state", status: "決まっている" as const },
    ],
    rows: [{ requirementId: "R-8", facetId: "counted-state", answerId: "A:Q1-2" }],
    answerRequirementIds: ["R:A:Q2-1", "R:A:Q1-2", "R:A:Q3-1"],
    closedRequirementIds: ["R:A:Q2-1"],
    contradictsAnswer: false,
  };

  it("根の観点に答え、中間が「決まっている」、次の答えの要件で開くなら、近い要件 X と答えを返す", () => {
    expect(ancestorAnsweredOutcome(base)).toEqual({
      verdict: "close",
      nearestRequirementId: "R:A:Q2-1",
      answerId: "A:Q1-2",
    });
  });

  it("(d) の行が答えを持つなら閉じる", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        rows: [{ requirementId: "R-8", facetId: "counted-state", answerId: "A:Q1-2" }],
      }),
    ).toEqual({ verdict: "close", nearestRequirementId: "R:A:Q2-1", answerId: "A:Q1-2" });
  });

  it("(d) の行が答えを持たない（既定から引き継いだ）なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        rows: [{ requirementId: "R-8", facetId: "counted-state", answerId: null }],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("この規則で閉じた行（答えではない）の上では閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        rows: [{ requirementId: "R-8", facetId: "counted-state", answerId: null }],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 2：祖先が依頼文の要件だけ（答えの要件でない）なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        lineage: ["R-8"],
        statuses: [{ requirementId: "R-8", facetId: "counted-state", status: "決まっている" }],
        rows: [],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 2 の変異：依頼文の要件の上に答えの行があっても、答えの要件でなければ閉じない", () => {
    // 依頼文の要件 R-8 が「決まっている」、その上に答えの行（R:A:Q1-2）がある。条件 2 の「答えの要件」を
    // 外すと R-8 を X にして閉じてしまう
    expect(
      ancestorAnsweredOutcome({
        ...base,
        lineage: ["R-8", "R:A:Q1-2"],
        statuses: [{ requirementId: "R-8", facetId: "counted-state", status: "決まっている" }],
        rows: [{ requirementId: "R:A:Q1-2", facetId: "counted-state", answerId: "A:Q1-2" }],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 2：近い要件に行があれば閉じない（先に行）", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        rows: [
          { requirementId: "R:A:Q2-1", facetId: "counted-state", answerId: "A:Q2-1" },
          { requirementId: "R-8", facetId: "counted-state", answerId: "A:Q1-2" },
        ],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 2：間が「判定不明」なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        statuses: [
          { requirementId: "R:A:Q2-1", facetId: "counted-state", status: "判定不明" },
          { requirementId: "R:A:Q1-2", facetId: "counted-state", status: "決まっている" },
        ],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 2：間が「開いている」なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        statuses: [
          { requirementId: "R:A:Q2-1", facetId: "counted-state", status: "開いている" },
          { requirementId: "R:A:Q1-2", facetId: "counted-state", status: "決まっている" },
        ],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 2：「当てはまらない」と未点検は 1 つ上へ進む", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        lineage: ["R:A:Q2-1", "R:A:Q1-2", "R-8"],
        statuses: [
          { requirementId: "R:A:Q2-1", facetId: "counted-state", status: "当てはまらない" },
          { requirementId: "R:A:Q1-2", facetId: "counted-state", status: "決まっている" },
        ],
      }),
    ).toEqual({ verdict: "close", nearestRequirementId: "R:A:Q1-2", answerId: "A:Q1-2" });
  });

  it("条件 3：上の行が答えでない（既定・依頼文・開いている）なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        rows: [{ requirementId: "R-8", facetId: "counted-state", answerId: null }],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 3：間が「判定不明」なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        statuses: [
          { requirementId: "R:A:Q2-1", facetId: "counted-state", status: "決まっている" },
          { requirementId: "R:A:Q1-2", facetId: "counted-state", status: "判定不明" },
        ],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 3：間が「開いている」なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        statuses: [
          { requirementId: "R:A:Q2-1", facetId: "counted-state", status: "決まっている" },
          { requirementId: "R:A:Q1-2", facetId: "counted-state", status: "開いている" },
        ],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 3：間の「決まっている」「当てはまらない」・未点検は上へ進む", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        lineage: ["R:A:Q2-1", "R:A:Q1-2", "R:A:Q1-3", "R-8"],
        statuses: [
          { requirementId: "R:A:Q2-1", facetId: "counted-state", status: "決まっている" },
          { requirementId: "R:A:Q1-2", facetId: "counted-state", status: "当てはまらない" },
          // R:A:Q1-3 は未点検
        ],
      }),
    ).toEqual({ verdict: "close", nearestRequirementId: "R:A:Q2-1", answerId: "A:Q1-2" });
  });

  it("条件 4：答えが 2 つの要件を閉じたら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        closedRequirementIds: ["R:A:Q2-1", "R:A:Q2-2"],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("条件 5：主の事項が contradicts-answer なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        contradictsAnswer: true,
      }),
    ).toEqual({ verdict: "none" });
  });

  it("同じ ID の行が 2 つある（重複）なら閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        rows: [
          { requirementId: "R-8", facetId: "counted-state", answerId: "A:Q1-2" },
          { requirementId: "R-8", facetId: "counted-state", answerId: "A:Q1-2" },
        ],
      }),
    ).toEqual({ verdict: "none" });
  });

  it("系統が循環していても閉じない", () => {
    expect(
      ancestorAnsweredOutcome({
        ...base,
        lineage: ["R:A:Q2-1", "R:A:Q1-2", "R:A:Q2-1", "R-8"],
      }),
    ).toEqual({ verdict: "none" });
  });
});

// ── Issue #1051：祖先で既定が閉じた観点は、答えの要件の上で聞き直さず既定で閉じる ────────────

/** 全部そろう入力で返る、見つけた既定の決定の結果（Issue #1051） */
function expectedRootDefaultFor(facetId: string) {
  return {
    decisionId: `D:default:OI:catalog:R-1:${facetId}`,
    requirementId: "R-1",
    value: `既定の値:${facetId}`,
  };
}

describe("祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じるかの判定（Issue #1051）", () => {
  const REQUIREMENT_ID = "R:A:Q1-1";
  const ANSWER_ID = "A:Q1-1";

  /** 対象の要件 × 観点と、系統の親 × 観点の既定で閉じた行を持つ、全部そろう入力を作る */
  function inputFor(
    facetId: string,
    overrides: Partial<RootDefaultClosureInput> = {},
  ): RootDefaultClosureInput {
    return {
      requirementId: REQUIREMENT_ID,
      facetId,
      relation: "new",
      answerId: ANSWER_ID,
      closedRequirementIds: ["R-1"],
      lineage: ["R-1"],
      statuses: [{ requirementId: REQUIREMENT_ID, facetId, status: "当てはまらない" }],
      rows: [
        {
          requirementId: "R-1",
          facetId,
          kind: "closed-by-default",
          decisionId: `D:default:OI:catalog:R-1:${facetId}`,
          value: `既定の値:${facetId}`,
        },
      ],
      answerClosedRows: [],
      relationCheckFailed: false,
      ...overrides,
    };
  }

  it("条件 1：3 つの観点（期間・今の期間・0 件）は、目録の一覧の「既定があり、重大でない」と一致する", () => {
    expect([...ROOT_DEFAULT_CLOSURE_FACET_IDS]).toEqual([
      "period",
      "current-period",
      "include-zero",
    ]);
    const defaultNonCritical = CATALOG_FACETS.filter(
      (facet) => facet.default !== undefined && !facet.critical,
    ).map((facet) => facet.id);
    expect(defaultNonCritical).toEqual([...ROOT_DEFAULT_CLOSURE_FACET_IDS]);
    for (const facetId of ROOT_DEFAULT_CLOSURE_FACET_IDS) {
      expect(rootDefaultClosureOutcome(inputFor(facetId))).toEqual(expectedRootDefaultFor(facetId));
    }
    for (const facetId of ["aggregation", "counted-state", "editable-by"]) {
      expect(rootDefaultClosureOutcome(inputFor(facetId))).toBeUndefined();
    }
  });

  it("全部そろうと、見つけた既定の決定の ID を返す（親が既定）", () => {
    expect(rootDefaultClosureOutcome(inputFor("period"))).toEqual(expectedRootDefaultFor("period"));
  });

  it("間に「当てはまらない」・未点検があると 1 つ上へ進み、親の既定の決定を返す", () => {
    const withNoApply = inputFor("period", {
      lineage: ["R:A:Q1-2", "R-1"],
      statuses: [
        { requirementId: REQUIREMENT_ID, facetId: "period", status: "当てはまらない" },
        { requirementId: "R:A:Q1-2", facetId: "period", status: "当てはまらない" },
      ],
    });
    expect(rootDefaultClosureOutcome(withNoApply)).toEqual(expectedRootDefaultFor("period"));
    const withUnchecked = inputFor("period", { lineage: ["R:A:Q1-2", "R-1"], statuses: [] });
    expect(rootDefaultClosureOutcome(withUnchecked)).toEqual(expectedRootDefaultFor("period"));
  });

  it("間に引き継いだ行・この規則で閉じた行があると 1 つ上へ進み、親の既定の決定を返す", () => {
    for (const kind of ["inherit", "closed-by-root-default"] as const) {
      const withAdvance = inputFor("period", {
        lineage: ["R:A:Q1-2", "R-1"],
        rows: [
          { requirementId: "R:A:Q1-2", facetId: "period", kind },
          ...inputFor("period").rows,
        ],
      });
      expect(rootDefaultClosureOutcome(withAdvance)).toEqual(expectedRootDefaultFor("period"));
    }
  });

  it("条件 2：contradicts-answer・unclear は閉じない", () => {
    for (const relation of ["contradicts-answer", "unclear"] as const) {
      expect(rootDefaultClosureOutcome(inputFor("period", { relation }))).toBeUndefined();
    }
  });

  it("条件 3：答えの要件でない・その答えが閉じた要件が 2 つ以上なら閉じない", () => {
    expect(rootDefaultClosureOutcome(inputFor("period", { answerId: null }))).toBeUndefined();
    expect(
      rootDefaultClosureOutcome(inputFor("period", { closedRequirementIds: ["R-1", "R-2"] })),
    ).toBeUndefined();
  });

  it("条件 4：最初に見つかる行が既定でない・行が無く判定が止めるなら閉じない", () => {
    for (const kind of [
      "closed-by-ancestor",
      "closed-by-source",
      "closed-by-answer",
      "open",
    ] as const) {
      const stopped = inputFor("period");
      expect(
        rootDefaultClosureOutcome({
          ...stopped,
          rows: [{ requirementId: "R-1", facetId: "period", kind }],
        }),
      ).toBeUndefined();
    }
    for (const status of ["決まっている", "判定不明", "開いている"] as const) {
      const noRow = inputFor("period", {
        rows: [],
        statuses: [
          { requirementId: REQUIREMENT_ID, facetId: "period", status: "当てはまらない" },
          { requirementId: "R-1", facetId: "period", status },
        ],
      });
      expect(rootDefaultClosureOutcome(noRow)).toBeUndefined();
    }
  });

  it("間の「決まっている」「判定不明」・答えで閉じた行・祖先/依頼文/開いた行で止まる（段の途中）", () => {
    for (const status of ["決まっている", "判定不明", "開いている"] as const) {
      const stopped = inputFor("period", {
        lineage: ["R:A:Q1-2", "R-1"],
        statuses: [
          { requirementId: REQUIREMENT_ID, facetId: "period", status: "当てはまらない" },
          { requirementId: "R:A:Q1-2", facetId: "period", status },
        ],
      });
      expect(rootDefaultClosureOutcome(stopped)).toBeUndefined();
    }
    for (const kind of [
      "closed-by-ancestor",
      "closed-by-source",
      "closed-by-answer",
      "open",
    ] as const) {
      const stopped = inputFor("period", {
        lineage: ["R:A:Q1-2", "R-1"],
        rows: [
          { requirementId: "R:A:Q1-2", facetId: "period", kind },
          ...inputFor("period").rows,
        ],
      });
      expect(rootDefaultClosureOutcome(stopped)).toBeUndefined();
    }
  });

  it("同じ要件 × 観点に行が 2 つ以上あれば止まる（ID を問わない）", () => {
    const duplicated = inputFor("period", {
      rows: [...inputFor("period").rows, ...inputFor("period").rows],
    });
    expect(rootDefaultClosureOutcome(duplicated)).toBeUndefined();
    const duplicatedIntermediate = inputFor("period", {
      lineage: ["R:A:Q1-2", "R-1"],
      rows: [
        { requirementId: "R:A:Q1-2", facetId: "period", kind: "inherit" },
        { requirementId: "R:A:Q1-2", facetId: "period", kind: "closed-by-root-default" },
        ...inputFor("period").rows,
      ],
    });
    expect(rootDefaultClosureOutcome(duplicatedIntermediate)).toBeUndefined();
  });

  it("条件 5：same-as-answer で系統の照合が failed なら閉じない", () => {
    expect(
      rootDefaultClosureOutcome(inputFor("period", { relation: "same-as-answer" })),
    ).toEqual(expectedRootDefaultFor("period"));
    expect(
      rootDefaultClosureOutcome(
        inputFor("period", { relation: "same-as-answer", relationCheckFailed: true }),
      ),
    ).toBeUndefined();
  });

  it("条件 5：same-as-answer で答えが閉じた行に観点なし・同じ観点があれば閉じない", () => {
    const same = inputFor("period", { relation: "same-as-answer" });
    expect(
      rootDefaultClosureOutcome({
        ...same,
        answerClosedRows: [{ requirementId: "R:A:Q1-2", facetId: null }],
      }),
    ).toBeUndefined();
    expect(
      rootDefaultClosureOutcome({
        ...same,
        answerClosedRows: [{ requirementId: "R:A:Q1-2", facetId: "period" }],
      }),
    ).toBeUndefined();
    expect(
      rootDefaultClosureOutcome({
        ...same,
        answerClosedRows: [{ requirementId: "R:A:Q1-2", facetId: "include-zero" }],
      }),
    ).toEqual(expectedRootDefaultFor("period"));
  });

  it("条件 6：対象の要件そのものの判定が「決まっている」「判定不明」なら閉じない", () => {
    for (const status of ["決まっている", "判定不明"] as const) {
      expect(
        rootDefaultClosureOutcome(
          inputFor("period", {
            statuses: [{ requirementId: REQUIREMENT_ID, facetId: "period", status }],
          }),
        ),
      ).toBeUndefined();
    }
    expect(
      rootDefaultClosureOutcome(
        inputFor("period", {
          statuses: [{ requirementId: REQUIREMENT_ID, facetId: "period", status: "開いている" }],
        }),
      ),
    ).toEqual(expectedRootDefaultFor("period"));
  });

  it("対象の要件そのものの行：この往復の B-1 が引き継いだ値が既定と同じなら閉じる", () => {
    const withSameInherit = inputFor("period");
    expect(
      rootDefaultClosureOutcome({
        ...withSameInherit,
        rows: [
          ...withSameInherit.rows,
          {
            requirementId: REQUIREMENT_ID,
            facetId: "period",
            kind: "inherit",
            inheritedThisRound: true,
            inheritedAnswerId: null,
            rowValue: "既定の値:period",
          },
        ],
      }),
    ).toEqual(expectedRootDefaultFor("period"));
  });

  it("対象の要件そのものの行：値が違う・答えの引き継ぎ・この往復でない・ほかの種類なら閉じない", () => {
    const base = inputFor("period");
    const targetRow = (row: Partial<RootDefaultClosureRow>): RootDefaultClosureRow => ({
      requirementId: REQUIREMENT_ID,
      facetId: "period",
      kind: "inherit",
      inheritedThisRound: true,
      inheritedAnswerId: null,
      rowValue: "既定の値:period",
      ...row,
    });
    const cases: readonly RootDefaultClosureRow[][] = [
      [targetRow({ rowValue: "違う値" })],
      [targetRow({ inheritedAnswerId: "A:Q1-1" })],
      [targetRow({ kind: "closed-by-answer" })],
      [targetRow({ inheritedThisRound: false })],
      [
        {
          requirementId: REQUIREMENT_ID,
          facetId: "period",
          kind: "inherit",
          inheritedAnswerId: null,
          rowValue: "既定の値:period",
        },
      ],
      [{ requirementId: REQUIREMENT_ID, facetId: "period", kind: "open" }],
      [targetRow({ kind: "closed-by-ancestor" })],
      [targetRow({ kind: "closed-by-source" })],
      [
        {
          requirementId: REQUIREMENT_ID,
          facetId: "period",
          kind: "closed-by-default",
          decisionId: "D:default:OI:catalog:R:A:Q1-1:period",
          value: "既定の値:period",
        },
      ],
      [targetRow({}), targetRow({})],
    ];
    for (const targetRows of cases) {
      expect(
        rootDefaultClosureOutcome({ ...base, rows: [...base.rows, ...targetRows] }),
      ).toBeUndefined();
    }
  });

  it("系統が循環・対象の要件自身を系統に含むなら閉じない", () => {
    expect(
      rootDefaultClosureOutcome(inputFor("period", { lineage: [REQUIREMENT_ID, "R-1"] })),
    ).toBeUndefined();
    expect(
      rootDefaultClosureOutcome(
        inputFor("period", {
          lineage: ["R:A:Q1-2", "R:A:Q1-2", "R-1"],
          rows: [
            { requirementId: "R-1", facetId: "period", kind: "closed-by-default", decisionId: "D-1", value: "v" },
          ],
        }),
      ),
    ).toBeUndefined();
  });

  it("行の分け方：6 つの種類の順で 1 つに分ける（ID の字面・文は読まない）", () => {
    const allFalse: RootDefaultRowFacts = {
      closedByAncestor: false,
      closedBySource: false,
      closedByAnswer: false,
      closedByDefault: false,
      inherited: false,
      closedByRootDefault: false,
    };
    expect(rootDefaultRowKindOf(allFalse)).toBe("open");
    expect(rootDefaultRowKindOf({ ...allFalse, closedByRootDefault: true })).toBe("closed-by-root-default");
    expect(rootDefaultRowKindOf({ ...allFalse, inherited: true, closedByRootDefault: true })).toBe("inherit");
    expect(rootDefaultRowKindOf({ ...allFalse, closedByDefault: true, inherited: true })).toBe("closed-by-default");
    expect(
      rootDefaultRowKindOf({
        ...allFalse,
        closedByAnswer: true,
        closedByDefault: true,
      }),
    ).toBe("closed-by-answer");
    expect(
      rootDefaultRowKindOf({
        ...allFalse,
        closedBySource: true,
        closedByAnswer: true,
      }),
    ).toBe("closed-by-source");
    expect(
      rootDefaultRowKindOf({
        ...allFalse,
        closedByAncestor: true,
        closedBySource: true,
        closedByDefault: true,
      }),
    ).toBe("closed-by-ancestor");
    expect(ROOT_DEFAULT_ROW_KINDS).toEqual([
      "closed-by-ancestor",
      "closed-by-source",
      "closed-by-answer",
      "closed-by-default",
      "inherit",
      "closed-by-root-default",
      "open",
    ]);
  });
});

