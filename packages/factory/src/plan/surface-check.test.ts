// P3 の「書けない」の申告を、判定の口で仕分け・裏付け・再点検する（plan/surface-check.ts）の unit テスト
// （04-plan-agent.md §3 P3・05-judge-model.md §3・Issue #432）。
//
// **偽物の判定で回す。実 API は呼ばない。** ここで固定するのは**配線と拒否の条件**である——固定の応答を
// 返す偽物で、どの問いをどの口へ送るか・どの答えを受理しないかを確かめる。**意味の点検の効き目の証明では
// ない**（効き目は §7 のラベル付きの組で測る）。
//   1. 申告 4 件が、受理・落とした・曖昧さへ・未点検に分かれる
//   2. 確信度が閾値未満・不明・裏付けの「書いていない」は、**Luna の別の会話**（落とし先）で再点検する
//   3. 根拠（有限の ID）が取れたときだけ受理し、判定不能なら未点検にする
//   4. 仕分けが未確定の申告を、裏付けだけで通さない
//   5. 診断に、申告の添字・要件 ID・部分・理由・制約 ID・文書の版・段階・分類・adapter・確信度・根拠 ID を残す
import { describe, expect, it } from "vitest";
import {
  HOST_CAPABILITIES,
  HOST_CAPABILITY_FIRST_VIEW,
  VOCABULARY_FACTS,
} from "@musunest/appspec-schema";
import { sha256Hex } from "@musunest/spec-engine";
import { createFakeJudge } from "../judge-fake.js";
import {
  JudgeBudgetExceededError,
  JudgeCallLimitExceededError,
  JudgeDeadlineExceededError,
} from "../judge-budget.js";
import { JevAdapterError } from "../judge-jev.js";
import { LlmJudgeError } from "../judge-llm.js";
import { createFallbackJudge, type Judge, type JudgeAnswer, type JudgeQuestion, type JudgeRequest, type JudgeResponse } from "../judge.js";
import { OpenAiAdapterError, OpenAiIncompleteError } from "../openai.js";
import { SAMPLE_DOCUMENTS } from "../stages/__tests__/prompt.js";
import {
  SUPPORT_QUESTION_PREFIX,
  TRIAGE_QUESTION_PREFIX,
  supportQuestionName,
  triageQuestionName,
} from "../stages/unwritable-triage.js";
import { DEFAULT_PLAN_JUDGE_THRESHOLD } from "./run-plan.js";
import type { PlanSurface, PlanUnwritable } from "./surface.js";
import { callHashMaterial, createCallHash } from "./claim-recorded-judge.js";
import {
  SURFACE_CHECK_VERSION,
  SURFACE_CHECK_VERSIONS,
  SURFACE_RECHECK_EVIDENCE_ASK_V2,
  SURFACE_RECHECK_KIND_ASK_V2,
  SURFACE_RECHECK_NO_EVIDENCE,
  SURFACE_SUPPORT_ASK_V2,
  SURFACE_SUPPORT_QUESTION_PREFIX,
  SURFACE_TRIAGE_ASK_V2,
  SURFACE_TRIAGE_QUESTION_PREFIX,
  classifyJudgeException,
  runSurfaceCheck,
  surfaceRecheckEvidenceQuestionName,
  surfaceRecheckKindQuestionName,
  surfaceSupportQuestionName,
  surfaceTriageQuestionName,
  type SurfaceCheckInput,
  type SurfaceCheckResult,
} from "./surface-check.js";

/** choice の答えを作る（確信度は任意＝不明は undefined） */
const choice = (value: string, confidence?: number): JudgeAnswer => ({
  kind: "choice",
  choice: value,
  probabilities: undefined,
  probability: undefined,
  confidence,
});

/** 問いの `instructions` を写像として読む（object でないときは undefined） */
function instructionsOf(question: JudgeQuestion | undefined): Record<string, unknown> | undefined {
  const instructions = question?.instructions;
  return typeof instructions === "object" ? (instructions as Record<string, unknown>) : undefined;
}

/** Choice の criteria のキー（順に依らず集合として比べる） */
function criteriaKeys(question: JudgeQuestion | undefined): string[] {
  return question !== undefined && question.kind === "choice" ? Object.keys(question.criteria) : [];
}

/** 申告 1 件を作る */
function claim(
  id: string,
  requirementId: string,
  part: string,
  constraintIds: readonly string[],
  reason: string,
  alternative = "代わりの案",
): PlanUnwritable {
  return { id, requirementId, part, constraintIds, reason, alternative };
}

/** P3 の出力（申告の並び。曖昧さの並びは点検に関係しないので空にする） */
function surface(...unwritable: readonly PlanUnwritable[]): PlanSurface {
  return { ambiguities: [], unwritable };
}

/** 要件 ID → 文（再点検の対象のデータ） */
const REQUIREMENTS = new Map([
  ["R-1", "要件 R-1 の文"],
  ["R-2", "要件 R-2 の文"],
]);

/**
 * 主の判定と再点検（Luna）の判定を別々に持つ、要求を記録する偽物。再点検の宛先は**明示的に渡す**
 * （`recheckJudge`。合成した口をもう一度呼ぶと主が答え直すだけなので、主は再点検に使わない）。
 * 既定では再点検も同じ答えを使う（落とし先を指定しない試験は、同じ写像で再点検にも答える）。
 */
function recordingJudge(
  answers: Readonly<Record<string, JudgeAnswer>>,
  recheckAnswers: Readonly<Record<string, JudgeAnswer>> = answers,
): { readonly judge: Judge; readonly recheckJudge: Judge; readonly requests: JudgeRequest[] } {
  const primary = createFakeJudge(answers, { model: "fake-judge" });
  const luna = createFakeJudge(recheckAnswers, { model: "fake-luna" });
  const requests: JudgeRequest[] = [];
  return {
    judge: {
      async judge(request: JudgeRequest) {
        requests.push(request);
        return primary.judge(request);
      },
    },
    recheckJudge: {
      async judge(request: JudgeRequest) {
        requests.push(request);
        return luna.judge(request);
      },
    },
    requests,
  };
}

/** 点検を 1 回回す（閾値は共通の置き場所から取る。既定では落とし先も同じ答えを使う） */
function check(
  output: PlanSurface,
  answers: Readonly<Record<string, JudgeAnswer>>,
  overrides: Partial<SurfaceCheckInput> = {},
) {
  const recording = recordingJudge(answers);
  return {
    requests: recording.requests,
    run: runSurfaceCheck({
      surface: output,
      documents: SAMPLE_DOCUMENTS,
      judge: recording.judge,
      recheckJudge: recording.recheckJudge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
      ...overrides,
    }),
  };
}

/** 語彙の意味の見出し（SAMPLE_DOCUMENTS にある制約 ID）を使った申告 */
const HOLE = claim("U-0", "R-1", "アプリ自体の名前・説明", ["アプリの名前・説明"], "宣言に欄が無い");

/** 申告 1 件を再点検に回す答え（主の仕分けが確信度不明）と、落とし先の答え */
const RECHECK_ACCEPT = {
  [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
  [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
  [surfaceRecheckEvidenceQuestionName(0)]: choice("アプリの名前・説明", 0.9),
};

describe("申告の仕分けと裏付け（04 §3 P3・Issue #432）", () => {
  it("申告 4 件が、受理 1・落とした 1・曖昧さへ 1・未点検 1 に分かれる（未点検は再点検で判定不能）", async () => {
    const hole = claim("U-0", "R-1", "語彙の穴の部分", ["アプリの名前・説明"], "理由 0");
    const notAProblem = claim("U-1", "R-1", "問題ではない部分", ["記録"], "理由 1");
    const ambiguity = claim("U-2", "R-2", "曖昧さの部分", ["合計"], "理由 2");
    const notStated = claim("U-3", "R-2", "書いていない部分", ["記録"], "理由 3");
    const { run } = check(surface(hole, notAProblem, ambiguity, notStated), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.9),
      [surfaceTriageQuestionName(1)]: choice("not-a-problem", 0.8),
      [surfaceTriageQuestionName(2)]: choice("ambiguity", 0.9),
      [surfaceTriageQuestionName(3)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(3)]: choice("not-stated", 0.9),
      // 3 件目（書いていない）は再点検で判定不能 → 未点検
      [surfaceRecheckKindQuestionName(3)]: choice("undecidable", 0.9),
      [surfaceRecheckEvidenceQuestionName(3)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
    });
    const result = await run;

    expect(result.accepted).toEqual([hole]);
    expect(result.dropped).toEqual([
      { index: 1, requirementId: "R-1", part: "問題ではない部分", reason: "理由 1", code: "not-a-problem" },
    ]);
    expect(result.ambiguities).toEqual([
      { index: 2, requirementId: "R-2", part: "曖昧さの部分", reason: "理由 2" },
    ]);
    expect(result.unchecked).toEqual([
      { index: 3, requirementId: "R-2", part: "書いていない部分", code: "unknown" },
    ]);
  });

  it("答えが読めない（unknown）は未点検として残す（再点検へは回さない）", async () => {
    const { run } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("???", 0.9),
    });
    const result = await run;

    expect(result.dropped).toEqual([]);
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "unknown" },
    ]);
  });

  it("裏付けが「反する」なら、落とす（分類つき）", async () => {
    const { run } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("contradicts", 0.9),
    });
    const result = await run;

    expect(result.accepted).toEqual([]);
    expect(result.dropped).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", reason: "宣言に欄が無い", code: "contradicts" },
    ]);
    expect(result.unchecked).toEqual([]);
  });
});

describe("判定への渡し方（05 §3・§4・Issue #376・#432）", () => {
  it("問いの欄に部分・理由・制約 ID と抜粋が載り、state に依頼文が無い", async () => {
    const { run, requests } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.9),
    }, { checkVersion: "v2" });
    await run;

    expect(Object.keys(requests[0]?.questions ?? {})).toEqual(["plan-triage:0"]);
    expect(Object.keys(requests[1]?.questions ?? {})).toEqual(["plan-support:0"]);
    const triageQuestion = requests[0]?.questions[surfaceTriageQuestionName(0)];
    expect(triageQuestion?.instructions).toMatchObject({
      part: "アプリ自体の名前・説明",
      reason: "宣言に欄が無い",
      constraintIds: ["アプリの名前・説明"],
    });
    const instructions = instructionsOf(requests[1]?.questions[surfaceSupportQuestionName(0)]);
    expect(String(instructions?.excerpt)).toContain("アプリ自体の名前や説明を置く欄は無い。");
    expect(String(instructionsOf(triageQuestion)?.ask)).toMatch(/^[\x20-\x7E]+$/);
    expect(String(instructions?.ask)).toMatch(/^[\x20-\x7E]+$/);
    // state には依頼文（原文）を入れない。v2 で載るのは文書と要件の一覧（点検の材料）だけ（Issue #910）
    expect(Object.keys(requests[0]?.state ?? {})).toEqual(["documents", "requirements"]);
    expect(Object.keys(requests[1]?.state ?? {})).toEqual(["documents", "requirements"]);
  });

  it("問いの名前の頭は、Build の仕分け（triage・support）と違う", () => {
    expect(SURFACE_TRIAGE_QUESTION_PREFIX).not.toBe(TRIAGE_QUESTION_PREFIX);
    expect(SURFACE_SUPPORT_QUESTION_PREFIX).not.toBe(SUPPORT_QUESTION_PREFIX);
    expect(surfaceTriageQuestionName(0)).toBe("plan-triage:0");
    expect(surfaceSupportQuestionName(0)).toBe("plan-support:0");
    expect(surfaceTriageQuestionName(0)).not.toBe(triageQuestionName("R-1", 0));
    expect(surfaceSupportQuestionName(0)).not.toBe(supportQuestionName("R-1", 0));
  });

  it("判定の記録に、問いの ID・答え・確信度・答えたモデルの版・adapter を残す", async () => {
    const { run } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.7),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.55),
    });
    const result = await run;

    expect(result.judgments).toEqual([
      { questionId: "plan-triage:0", answer: "vocabulary-hole", confidence: 0.7, model: "fake-judge", answeredBy: "fake" },
      { questionId: "plan-support:0", answer: "supports", confidence: 0.55, model: "fake-judge", answeredBy: "fake" },
    ]);
  });

  it("申告が無ければ、判定を呼ばずに空の結果を返す", async () => {
    const { run, requests } = check(surface(), {});
    const result = await run;

    expect(requests).toEqual([]);
    expect(result).toEqual({
      accepted: [],
      dropped: [],
      ambiguities: [],
      unchecked: [],
      judgments: [],
      diagnostics: [],
    });
  });
});

// ── 再点検（Luna の別の会話）。確信度不明・低確信・書いていないを独立に点検する（Issue #432）──

describe("未確定の申告を、Luna の別の会話で再点検する（05 §3・Issue #432）", () => {
  it("確信度を返せない正常な LLM の判定でも、証拠つきの独立の点検に届く（落とし先で受理）", async () => {
    const { run, requests } = check(surface(HOLE), RECHECK_ACCEPT);
    const result = await run;

    expect(result.accepted).toEqual([HOLE]);
    // 仕分け（主）と再点検（落とし先）の 2 回だけ
    expect(requests).toHaveLength(2);
    expect(Object.keys(requests[0]?.questions ?? {})).toEqual(["plan-triage:0"]);
    expect(Object.keys(requests[1]?.questions ?? {})).toEqual([
      "plan-recheck-kind:0",
      "plan-recheck-evidence:0",
    ]);
    // 根拠（有限の ID）が診断に残る
    const diagnostic = result.diagnostics[0];
    expect(diagnostic).toMatchObject({
      index: 0,
      requirementId: "R-1",
      stage: "recheck",
      classification: "vocabulary-hole",
      evidenceId: "アプリの名前・説明",
      docVersion: "v1",
    });
  });

  it("再点検は落とし先（Luna）へ行く（同じ口を送り直さない）。問いの欄に要件と候補の節が載る", async () => {
    const primary = createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("vocabulary-hole") }, { model: "fake-primary" });
    const luna = createFakeJudge(
      {
        [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
        [surfaceRecheckEvidenceQuestionName(0)]: choice("アプリの名前・説明", 0.9),
      },
      { model: "fake-luna" },
    );
    const requests: JudgeRequest[] = [];
    const judge: Judge = {
      async judge(request) {
        requests.push(request);
        return primary.judge(request);
      },
    };
    const recheckJudge: Judge = {
      async judge(request) {
        requests.push(request);
        return luna.judge(request);
      },
    };
    const result = await runSurfaceCheck({
      surface: surface(HOLE),
      documents: SAMPLE_DOCUMENTS,
      judge,
      recheckJudge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    // 再点検の答えは落とし先（fake-luna）から来ている（主 fake-primary ではない）
    const recheck = result.judgments.find((judgment) => judgment.questionId === "plan-recheck-kind:0");
    expect(recheck?.model).toBe("fake-luna");
    // 再点検の仕分けの問いに、対象の要件がデータとして載る（生成役の会話は引き継がない）
    const recheckRequest = requests[1];
    expect(recheckRequest?.questions[surfaceRecheckKindQuestionName(0)]?.instructions).toMatchObject({
      requirement: "要件 R-1 の文",
    });
    // 根拠の問いに、候補の節（コードが取り出した本文つき）が載る
    const evidenceInstructions = instructionsOf(recheckRequest?.questions[surfaceRecheckEvidenceQuestionName(0)]);
    expect(JSON.stringify(evidenceInstructions?.candidates)).toContain("アプリの名前・説明");
    expect(result.accepted).toEqual([HOLE]);
  });

  it("落とし先が根拠（none）を返したら、受理せず未点検（根拠不足）にする", async () => {
    const { run } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
    });
    const result = await run;

    expect(result.accepted).toEqual([]);
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "not-stated" },
    ]);
    expect(result.diagnostics[0]).toMatchObject({ stage: "recheck", classification: "not-stated", evidenceId: null });
  });

  it("落とし先が判定不能（undecidable）なら、受理せず未点検にする", async () => {
    const { run } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
      [surfaceRecheckKindQuestionName(0)]: choice("undecidable", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("アプリの名前・説明", 0.9),
    });
    const result = await run;

    expect(result.accepted).toEqual([]);
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "unknown" },
    ]);
  });

  it("確信度不明を数値で補わない（診断の確信度は null のまま）", async () => {
    const { run } = check(surface(HOLE), {
      // 主も落とし先も確信度を返せない（不明）
      [surfaceTriageQuestionName(0)]: choice("not-a-problem"),
      [surfaceRecheckKindQuestionName(0)]: choice("not-a-problem"),
      [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE),
    });
    const result = await run;

    expect(result.dropped).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", reason: "宣言に欄が無い", code: "not-a-problem" },
    ]);
    // 確信度は不明（null）。0 や 0.6 で補わない
    expect(result.diagnostics[0]?.confidence).toBeNull();
  });

  it("仕分けが未確定の申告を、裏付けだけで通さない（裏付けは呼ばない）", async () => {
    const { run, requests } = check(surface(HOLE), {
      // 仕分けは低確信（語彙の穴）——裏付けは高確信 supports でも通してはならない
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", DEFAULT_PLAN_JUDGE_THRESHOLD - 0.1),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
      // 再点検は判定不能
      [surfaceRecheckKindQuestionName(0)]: choice("undecidable", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
    });
    const result = await run;

    // 仕分けが未確定なので、裏付けの問いは送らない
    expect(requests.some((request) => Object.keys(request.questions).includes(surfaceSupportQuestionName(0)))).toBe(false);
    expect(result.accepted).toEqual([]);
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "unknown" },
    ]);
  });

  it("落とし先が束でも聞き直しでも失敗したら、未点検の符号を judge-call-failed にし、受理しない（確認へ進ませない）", async () => {
    const judge = createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("vocabulary-hole") }, { model: "fake-primary" });
    let lunaCalls = 0;
    const recheckJudge: Judge = {
      async judge() {
        lunaCalls += 1;
        throw new Error("落とし先が失敗した");
      },
    };
    const result = await runSurfaceCheck({
      surface: surface(HOLE),
      documents: SAMPLE_DOCUMENTS,
      judge,
      recheckJudge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    expect(result.accepted).toEqual([]);
    // 呼び出しの失敗は、判定が答えた「不明」（unknown）と分けた符号にする（Issue #995）
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "judge-call-failed" },
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "recheck",
      classification: "judge-call-failed",
      adapter: "none",
      evidenceId: null,
    });
    // 束の 1 回 + 申告ごとの聞き直し（申告 1 件なので 1 回）
    expect(lunaCalls).toBe(2);
  });

  it("同じ問いの無限の再試行にしない（再点検は 1 回だけ）", async () => {
    const { run, requests } = check(surface(HOLE), RECHECK_ACCEPT);
    await run;
    // 仕分け 1 回 + 再点検 1 回だけ
    expect(requests).toHaveLength(2);
  });
});

// ── 診断（C）。受理・落とした・途中停止のどれも、申告と判定を結び付ける（Issue #432）──

describe("診断に、申告と点検を結び付けて残す（Issue #432）", () => {
  it("受理した申告の診断に、申告の欄と点検の欄がそろう", async () => {
    const { run } = check(surface(HOLE), RECHECK_ACCEPT);
    const result = await run;

    expect(result.diagnostics).toEqual([
      {
        index: 0,
        requirementId: "R-1",
        part: "アプリ自体の名前・説明",
        reason: "宣言に欄が無い",
        constraintIds: ["アプリの名前・説明"],
        docVersion: "v1",
        stage: "recheck",
        classification: "vocabulary-hole",
        adapter: "fake",
        confidence: 0.9,
        evidenceId: "アプリの名前・説明",
      },
    ]);
  });

  it("落とした申告の診断も残す（受理と同じく、要件 ID・部分・分類を持つ）", async () => {
    const { run } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.9),
    });
    const result = await run;

    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        index: 0,
        requirementId: "R-1",
        part: "アプリ自体の名前・説明",
        stage: "triage",
        classification: "not-a-problem",
        adapter: "fake",
        confidence: 0.9,
        evidenceId: null,
      }),
    ]);
  });
});

// ── 未知の答えは、確信度にかかわらず拒否する（Issue #432）──────────────────────

describe("未知の答えを、確信度で分けない（Issue #432）", () => {
  it("仕分けの未知のラベルは、高確信・低確信・不明のどれでも未点検に残し、再点検へ回さない", async () => {
    for (const confidence of [0.9, DEFAULT_PLAN_JUDGE_THRESHOLD - 0.1, undefined]) {
      const { run, requests } = check(surface(HOLE), {
        [surfaceTriageQuestionName(0)]: choice("???", confidence),
      });
      const result = await run;
      // 有限の選択肢に無い答えは、確信度にかかわらず未点検（受理にも落とすにも転じない）
      expect(result.accepted, String(confidence)).toEqual([]);
      expect(result.dropped, String(confidence)).toEqual([]);
      expect(result.ambiguities, String(confidence)).toEqual([]);
      expect(result.unchecked, String(confidence)).toEqual([
        { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "unknown" },
      ]);
      // 再点検へは回さない（仕分け 1 回だけ）
      expect(requests, String(confidence)).toHaveLength(1);
    }
  });

  it("裏付けの未知のラベルも、高確信・低確信・不明のどれでも未点検に残す（再点検へ回さない）", async () => {
    for (const confidence of [0.9, DEFAULT_PLAN_JUDGE_THRESHOLD - 0.1, undefined]) {
      const { run, requests } = check(surface(HOLE), {
        [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
        [surfaceSupportQuestionName(0)]: choice("???", confidence),
      });
      const result = await run;
      expect(result.accepted, String(confidence)).toEqual([]);
      expect(result.unchecked, String(confidence)).toEqual([
        { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "unknown" },
      ]);
      // 仕分け + 裏付けの 2 回だけ（再点検はしない）
      expect(requests, String(confidence)).toHaveLength(2);
    }
  });
});

// ── Luna の口が無ければ再点検しない（主を再点検に使わない。Issue #432）───────────

describe("再点検の宛先が無いとき（Issue #432）", () => {
  it("Luna の口が無ければ、再点検せず未点検に残す（主を再点検に使わない）", async () => {
    const judge = createFakeJudge({
      // 仕分けは確信度不明（閾値未満）→ 再点検へ回したいが、宛先が無い
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
      // 主が万一再点検に使われたら受理してしまう答えを持たせておく（使われないことを確かめる）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("アプリの名前・説明", 0.9),
    });
    const result = await runSurfaceCheck({
      surface: surface(HOLE),
      documents: SAMPLE_DOCUMENTS,
      judge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    expect(result.accepted).toEqual([]);
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "unknown" },
    ]);
    expect(result.diagnostics[0]).toMatchObject({ stage: "recheck", adapter: "none", evidenceId: null });
  });
});

// ── 最初の判定の予約が失敗しても、全申告の診断が残る（Issue #432）───────────────

describe("最初の判定で止まっても、全申告の診断が残る（Issue #432）", () => {
  it("最初の判定の予約が失敗したら、全申告が未実行の印で報告される", async () => {
    const second = claim("U-1", "R-2", "部分 2", ["記録"], "理由 2");
    const judge: Judge = {
      async judge() {
        throw new JudgeBudgetExceededError(1, 0);
      },
    };
    const progress: { readonly index: number; readonly stage: string; readonly classification: string; readonly docVersion: string }[][] = [];
    await expect(
      runSurfaceCheck({
        surface: surface(HOLE, second),
        documents: SAMPLE_DOCUMENTS,
        judge,
        threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
        requirements: REQUIREMENTS,
        docVersion: "v1",
        onProgress: (partial) =>
          progress.push(
            partial.diagnostics.map((entry) => ({
              index: entry.index,
              stage: entry.stage,
              classification: entry.classification,
              docVersion: entry.docVersion,
            })),
          ),
      }),
    ).rejects.toBeInstanceOf(JudgeBudgetExceededError);

    // 判定を呼ぶ前に、全申告の最小データと未実行の印が報告される（申告が無かった場合と区別できる）
    expect(progress.at(-1)).toEqual([
      { index: 0, stage: "unexecuted", classification: "unexecuted", docVersion: "v1" },
      { index: 1, stage: "unexecuted", classification: "unexecuted", docVersion: "v1" },
    ]);
  });
});

// ── v2：独立点検に要件と文書の全体を渡し、要件が書けるかを問う（Issue #910）──────────────
//
// **偽物の判定で回す。** ここで固定するのは**要求の材料と問いの文と門**である——偽物の答えの緑は、
// 意味の判断の効き目の証明ではない（効き目は窓口が実 Plan で確かめる）。

/** 主の仕分け → 裏付け（書いていない）→ 再点検、の 3 要求をすべて出させる答え */
const ALL_THREE = {
  [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
  [surfaceSupportQuestionName(0)]: choice("not-stated", 0.9),
  [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
  [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
};

/** 一般名の申告（制約 ID 1 つ。要件を書く別の表現が文書の他の節にある型） */
const GENERIC = claim("U-0", "R-1", "参照ごとの件数", ["記録"], "記録の節に参照ごとの件数を数える手段が無い");

/** 申告の制約の節（記録）の**外**にある文書の本文（他の節・他の文書） */
const OUTSIDE_SECTION_TEXTS = [
  "合計の意味の説明。",
  "計算の意味の説明。",
  "アプリ自体の名前や説明を置く欄は無い。",
  "R-NAME-10 集計の where は this を使う。",
  "使ってよい語彙の台帳。",
];

describe("v2：主の 2 問と再点検に、文書の全体と全要件を渡す（Issue #910）", () => {
  it("一般名の申告から組み立てた 3 要求に、申告の節の外の文書の本文と、全要件の id・text が含まれる", async () => {
    const { run, requests } = check(surface(GENERIC), ALL_THREE, { checkVersion: "v2" });
    await run;

    expect(requests.map((request) => Object.keys(request.questions))).toEqual([
      ["plan-triage:0"],
      ["plan-support:0"],
      ["plan-recheck-kind:0", "plan-recheck-evidence:0"],
    ]);
    for (const request of requests) {
      const sent = JSON.stringify(request);
      for (const text of OUTSIDE_SECTION_TEXTS) expect(sent).toContain(JSON.stringify(text).slice(1, -1));
      for (const [id, text] of REQUIREMENTS) {
        expect(sent).toContain(id);
        expect(sent).toContain(text);
      }
      // 材料は、渡した文書の全体（名前と本文）と要件の一覧（id と text）そのもの
      expect(request.state).toEqual({
        documents: SAMPLE_DOCUMENTS.map((document) => ({ name: document.name, text: document.text })),
        requirements: [
          { id: "R-1", text: "要件 R-1 の文" },
          { id: "R-2", text: "要件 R-2 の文" },
        ],
      });
    }
  });

  it("主の 2 問の欄に、対象の要件（id と文）が載る", async () => {
    const { run, requests } = check(surface(GENERIC), ALL_THREE);
    await run;

    for (const [index, name] of [
      [0, surfaceTriageQuestionName(0)],
      [1, surfaceSupportQuestionName(0)],
      [2, surfaceRecheckKindQuestionName(0)],
      [2, surfaceRecheckEvidenceQuestionName(0)],
    ] as const) {
      expect(requests[index]?.questions[name]?.instructions).toMatchObject({
        requirementId: "R-1",
        requirement: "要件 R-1 の文",
      });
    }
  });

  it("同じ文書の組・要件の組なら、申告の制約 ID・部分・要件 ID を変えても材料が変わらない", async () => {
    const other = claim("U-9", "R-2", "別の部分", ["アプリの名前・説明", "R-NAME-10"], "別の理由");
    const a = check(surface(GENERIC), ALL_THREE);
    await a.run;
    const b = check(surface(other), ALL_THREE);
    await b.run;

    expect(a.requests).toHaveLength(3);
    expect(b.requests).toHaveLength(3);
    for (let index = 0; index < 3; index += 1) {
      expect(b.requests[index]?.state).toEqual(a.requests[index]?.state);
    }
  });

  it("材料の要件は、呼ぶ側が渡した一覧だけ（代わりの案の要件・了承除外の印・代わりの案の文は載らない）", async () => {
    const withAlternative = claim("U-0", "R-1", "参照ごとの件数", ["記録"], "理由", "代わりの案の文（採否）");
    const { run, requests } = check(surface(withAlternative), ALL_THREE, {
      requirements: new Map([
        ["R-1", "要件 R-1 の文"],
        ["R:alt:U-7", "前の代わりの案の要件"],
      ]),
      materialRequirements: [{ id: "R-1", text: "要件 R-1 の文" }],
    });
    await run;

    for (const request of requests) {
      const material = JSON.stringify(request.state);
      expect(material).not.toContain("R:alt:");
      expect(material).not.toContain("前の代わりの案の要件");
      expect(material).not.toContain("accepted_removal");
      // 申告の代わりの案（過去の判断）は、問いにも材料にも載らない
      expect(JSON.stringify(request)).not.toContain("代わりの案の文（採否）");
    }
  });

  it("問いは、申告の方法ではなく要件が文書の許すどの表現でも書けないかを問う（文は ASCII）", async () => {
    const { run, requests } = check(surface(GENERIC), ALL_THREE);
    await run;

    const asks = [
      [requests[0]?.questions[surfaceTriageQuestionName(0)], SURFACE_TRIAGE_ASK_V2],
      [requests[1]?.questions[surfaceSupportQuestionName(0)], SURFACE_SUPPORT_ASK_V2],
      [requests[2]?.questions[surfaceRecheckKindQuestionName(0)], SURFACE_RECHECK_KIND_ASK_V2],
      [requests[2]?.questions[surfaceRecheckEvidenceQuestionName(0)], SURFACE_RECHECK_EVIDENCE_ASK_V2],
    ] as const;
    for (const [question, ask] of asks) {
      // 送った問いの文そのものが、対象の要件を、文書の許す表現の**どれでも**書けないかを問う
      const sent = String(instructionsOf(question)?.ask);
      expect(sent).toContain("target requirement");
      expect(sent).toMatch(/any expression the documents (in state )?permit/);
      expect(sent).toMatch(/^[\x20-\x7E]+$/);
      expect(sent).toBe(ask);
    }
  });

  it("答えの有限の集合は前後で同じ（仕分け 3・裏付け 3・再点検 4）。根拠の候補は申告の制約 ID と none だけ", async () => {
    const { run, requests } = check(surface(GENERIC), ALL_THREE);
    await run;

    expect(new Set(criteriaKeys(requests[0]?.questions[surfaceTriageQuestionName(0)]))).toEqual(
      new Set(["ambiguity", "not-a-problem", "vocabulary-hole"]),
    );
    expect(new Set(criteriaKeys(requests[1]?.questions[surfaceSupportQuestionName(0)]))).toEqual(
      new Set(["contradicts", "not-stated", "supports"]),
    );
    expect(new Set(criteriaKeys(requests[2]?.questions[surfaceRecheckKindQuestionName(0)]))).toEqual(
      new Set(["ambiguity", "not-a-problem", "undecidable", "vocabulary-hole"]),
    );
    // 文書の他の節（合計・computed・アプリの名前・説明）は、照らす文脈であって根拠の候補ではない
    expect(new Set(criteriaKeys(requests[2]?.questions[surfaceRecheckEvidenceQuestionName(0)]))).toEqual(
      new Set(["none", "記録"]),
    );
  });

  it("再点検が申告の外の節を根拠に選んでも受理しない（根拠の候補の外は根拠なし）", async () => {
    const { run } = check(surface(GENERIC), {
      ...ALL_THREE,
      [surfaceRecheckEvidenceQuestionName(0)]: choice("合計", 0.9),
    });
    const result = await run;

    expect(result.accepted).toEqual([]);
    expect(result.unchecked).toEqual([{ index: 0, requirementId: "R-1", part: "参照ごとの件数", code: "not-stated" }]);
  });

  it("正しい申告は偽の判定の下で今までどおり受理され、反証された申告は落ちる", async () => {
    const accepted = check(surface(GENERIC), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.9),
    });
    expect((await accepted.run).accepted).toEqual([GENERIC]);

    const refuted = check(surface(GENERIC), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("contradicts", 0.9),
    });
    const result = await refuted.run;
    expect(result.accepted).toEqual([]);
    expect(result.dropped.map((entry) => entry.code)).toEqual(["contradicts"]);
  });

  it("主の supports だけでは、仕分けが未確定の申告を通さない（門は前後で同じ）", async () => {
    const requests: JudgeRequest[] = [];
    const primary = createFakeJudge({
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", DEFAULT_PLAN_JUDGE_THRESHOLD - 0.1),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });
    // 再点検の宛先（Luna）を渡さない
    const result = await runSurfaceCheck({
      surface: surface(GENERIC),
      documents: SAMPLE_DOCUMENTS,
      judge: {
        async judge(request) {
          requests.push(request);
          return primary.judge(request);
        },
      },
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    expect(result.accepted).toEqual([]);
    expect(result.unchecked.map((entry) => entry.code)).toEqual(["unknown"]);
    // 裏付けは呼ばず、再点検の宛先が無いので再試行も足さない（主の 1 回だけ）
    expect(requests).toHaveLength(1);
  });

  it("本番の版は v3（v1・v2・v4 は再生のために残る）", () => {
    expect(SURFACE_CHECK_VERSION).toBe("v3");
    expect(SURFACE_CHECK_VERSIONS).toEqual(["v1", "v2", "v3", "v4"]);
  });
});

describe("v1 の要求は、過去の記録のハッシュが当たる形のまま再生できる（Issue #910）", () => {
  it("checkVersion: v1 の 3 要求は、変更前の要求とハッシュが一致する（state は空）", async () => {
    const { run, requests } = check(surface(HOLE), ALL_THREE, { checkVersion: "v1" });
    await run;

    // 変更前（main・e471996）の点検で同じ申告・文書・要件から組んだ要求のハッシュ
    const hashes = await Promise.all(requests.map((request) => createCallHash(request)));
    expect(hashes).toEqual([
      "79038243148e03195132f2296c2e2f80c62e6761b7f94a978580dbd7f678bbbf",
      "a056b02ac4e2569fd325c5657ce334e57b39ffa5157e833ef945ea5cabd7fde4",
      "5417167c85abd38d0d98fab84970c2b97c2503104c66f5cae1d0d4b446e7e20f",
    ]);
    for (const request of requests) expect(request.state).toEqual({});
  });

  it("v2 の要求は、同じ申告の v1 の要求とハッシュが違う（過去の記録を新しい要求の記録にしない）", async () => {
    const v1 = check(surface(HOLE), ALL_THREE, { checkVersion: "v1" });
    await v1.run;
    const v2 = check(surface(HOLE), ALL_THREE);
    await v2.run;

    const v1Hashes = await Promise.all(v1.requests.map((request) => createCallHash(request)));
    const v2Hashes = await Promise.all(v2.requests.map((request) => createCallHash(request)));
    expect(v2Hashes).toHaveLength(3);
    for (const hash of v2Hashes) expect(v1Hashes).not.toContain(hash);
  });
});

// ── v3：実行環境の能力の定義を、点検の材料にだけ 1 件足す（Issue #953）──────────────────────
//
// **変えるのは材料だけである。** 問いの文・答えの集合・根拠の候補・抜粋・受理の条件・閾値は v2 と同じ。
// 能力の文は事実の材料（データ）で、判定への指示を含まない。

/** 変更前（mainの v2 の材料）の、同じ申告・文書・要件から組んだ 3 要求のハッシュ */
const V2_BASELINE_HASHES = [
  "ef8ea9bcf14c8c13894be4ad4853c28695812537608ddc88f7f2a76dcd8ac35a",
  "01582924145346db1cbc9edc4b60be31fa7311298e574ae8d670cd6a47782398",
  "ae66f093f2f83763e90a7b54be6e344fc66f07c46fe64430a38ccd24880bef98",
];

/** 能力の文の一覧（事実と範囲） */
const CAPABILITY_TEXTS = [
  ...HOST_CAPABILITIES.capabilities.flatMap((capability) => capability.facts),
  ...HOST_CAPABILITIES.capabilities.map((capability) => capability.scope),
];

describe("実行環境の能力と申告の点検：v3 の材料（Issue #953）", () => {
  it("仕分け・裏付け・再点検（2 問）の全要求の材料に、能力の定義が 1 回ずつ載る", async () => {
    const { run, requests } = check(surface(GENERIC), ALL_THREE);
    await run;

    expect(requests.map((request) => Object.keys(request.questions))).toEqual([
      ["plan-triage:0"],
      ["plan-support:0"],
      ["plan-recheck-kind:0", "plan-recheck-evidence:0"],
    ]);
    for (const request of requests) {
      // 材料そのものは v2 のまま（文書の全体と全要件）で、能力の定義が 1 件だけ増える
      expect(request.state).toEqual({
        documents: SAMPLE_DOCUMENTS.map((document) => ({ name: document.name, text: document.text })),
        requirements: [
          { id: "R-1", text: "要件 R-1 の文" },
          { id: "R-2", text: "要件 R-2 の文" },
        ],
        host_capabilities: HOST_CAPABILITIES,
      });
      // 定義は 1 回だけ（問いの数だけ複製しない）
      const sent = JSON.stringify(request.state);
      for (const text of [HOST_CAPABILITY_FIRST_VIEW, ...CAPABILITY_TEXTS]) {
        expect(sent.split(JSON.stringify(text).slice(1, -1)).length - 1).toBe(1);
      }
    }
    // 文書の並びには足さない（抜粋と根拠の候補の取り出し元を汚さない）
    for (const request of requests) {
      const documents = (request.state as { documents?: readonly { name: string; text: string }[] }).documents ?? [];
      const sent = JSON.stringify(documents);
      for (const text of CAPABILITY_TEXTS) expect(sent).not.toContain(text);
    }
  });

  it("v2 を選べば今までどおり（材料に能力が無く、要求のハッシュが変更前と同じ）", async () => {
    const { run, requests } = check(surface(HOLE), ALL_THREE, { checkVersion: "v2" });
    await run;

    expect(await Promise.all(requests.map((request) => createCallHash(request)))).toEqual(V2_BASELINE_HASHES);
    for (const request of requests) {
      expect(Object.keys(request.state)).toEqual(["documents", "requirements"]);
      expect(JSON.stringify(request.state)).not.toContain(HOST_CAPABILITY_FIRST_VIEW);
    }
  });

  it("受理の条件は今までどおり（語彙の穴＋裏付けは受理、問題ではない・反するは落とす、根拠なし・答えなしは未点検）", async () => {
    const accepted = check(surface(GENERIC), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.9),
    }, { checkVersion: "v3" });
    expect((await accepted.run).accepted).toEqual([GENERIC]);

    const notAProblem = check(surface(GENERIC), {
      [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.9),
    }, { checkVersion: "v3" });
    const droppedByTriage = await notAProblem.run;
    expect(droppedByTriage.accepted).toEqual([]);
    expect(droppedByTriage.dropped.map((entry) => [entry.code, entry.requirementId])).toEqual([
      ["not-a-problem", "R-1"],
    ]);

    const contradicting = check(surface(GENERIC), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("contradicts", 0.9),
    }, { checkVersion: "v3" });
    const droppedBySupport = await contradicting.run;
    expect(droppedBySupport.accepted).toEqual([]);
    expect(droppedBySupport.dropped.map((entry) => [entry.code, entry.requirementId])).toEqual([
      ["contradicts", "R-1"],
    ]);

    const noEvidence = check(surface(GENERIC), {
      ...ALL_THREE,
      [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
    }, { checkVersion: "v3" });
    const uncheckedByEvidence = await noEvidence.run;
    expect(uncheckedByEvidence.accepted).toEqual([]);
    expect(uncheckedByEvidence.unchecked.map((entry) => entry.code)).toEqual(["not-stated"]);

    // 答えを用意しない＝判定の呼び出しが例外で返る。束も、申告ごとの聞き直しも失敗するので、
    // 判定が答えた「不明」（unknown）ではなく呼び出しの失敗（judge-call-failed）にする（Issue #1006）
    const unanswered = check(surface(GENERIC), {}, { checkVersion: "v3" });
    const uncheckedByAnswer = await unanswered.run;
    expect(uncheckedByAnswer.accepted).toEqual([]);
    expect(uncheckedByAnswer.unchecked.map((entry) => entry.code)).toEqual(["judge-call-failed"]);
  });

  it("v3 を選んだ要求は、変更前（c5f6337）の同じ申告・文書・要件の要求とハッシュが一致する", async () => {
    const { run, requests } = check(surface(HOLE), ALL_THREE, { checkVersion: "v3" });
    await run;

    // 変更前（c5f6337）のコードが v3 で組んだ同じ 3 要求のハッシュ
    expect(await Promise.all(requests.map((request) => createCallHash(request)))).toEqual([
      "9cf485ebc7e60d4d07c34ec4a3f31cb96c072dad5f50806cd641440b26ce1fac",
      "3c21d6eecb2ad6789baff8a488c430ddce9031da81a84f1c7226d05de1f2dada",
      "10753fb352d53e9d361091b21b8b17006430ce11bcaf7d9dda76b4450fbd61ec",
    ]);
    for (const request of requests) {
      expect(Object.keys(request.state)).toEqual(["documents", "requirements", "host_capabilities"]);
      expect(JSON.stringify(request.state)).not.toContain("vocabulary_facts");
      for (const fact of VOCABULARY_FACTS.facts) {
        expect(JSON.stringify(request)).not.toContain(fact.fact);
        expect(JSON.stringify(request)).not.toContain(fact.id);
      }
    }
  });

  it("裏付けの抜粋と再点検の根拠の候補に、能力が現れない（文書の名前が能力と同じ合成の例でも）", async () => {
    // 文書の名前を能力の ID と同じにしても、抜粋と候補は**制約 ID の節**から取り出す
    const documents = [{ name: HOST_CAPABILITY_FIRST_VIEW, text: "### 記録\n記録の節の説明。" }];
    const { run, requests } = check(surface(GENERIC), ALL_THREE, { checkVersion: "v3", documents });
    await run;

    const support = instructionsOf(requests[1]?.questions[surfaceSupportQuestionName(0)]);
    expect(String(support?.excerpt)).toContain("記録の節の説明");
    for (const text of CAPABILITY_TEXTS) expect(String(support?.excerpt)).not.toContain(text);

    const evidence = requests[2]?.questions[surfaceRecheckEvidenceQuestionName(0)];
    expect(new Set(criteriaKeys(evidence))).toEqual(new Set(["記録", SURFACE_RECHECK_NO_EVIDENCE]));
    const candidates = (instructionsOf(evidence)?.candidates ?? []) as readonly { id: string; section: string }[];
    expect(candidates.map((candidate) => candidate.id)).toEqual(["記録"]);
    for (const text of CAPABILITY_TEXTS) expect(JSON.stringify(candidates)).not.toContain(text);

    // それでも材料には、能力の定義が 1 回だけ載る（同名の文書とは別の欄である）
    expect((requests[0]?.state as { host_capabilities?: unknown } | undefined)?.host_capabilities).toEqual(
      HOST_CAPABILITIES,
    );
    expect(JSON.stringify(requests[0]?.state)).toContain(JSON.stringify(HOST_CAPABILITY_FIRST_VIEW).slice(1, -1));
  });
});

// ── v4：語彙の事実の定義を、点検の材料にだけ 1 件足す（Issue #1059）──────────────────────
//
// **変えるのは材料だけである。** 問いの文・答えの集合・根拠の候補・抜粋・受理の条件・閾値は v3 と同じ。
// 語彙の事実の文は事実の材料（データ）で、判定への指示を含まない。

/** 語彙の事実の定義の文と ID（抜粋・候補に現れないことの確認に使う） */
const VOCABULARY_FACT_TEXTS = VOCABULARY_FACTS.facts.flatMap((fact) => [fact.id, fact.fact, fact.scope]);

describe("語彙の事実と申告の点検：v4 の材料（Issue #1059）", () => {
  it("仕分け・裏付け・再点検（2 問）の全要求の材料に、語彙の事実の定義が 1 回だけ載る", async () => {
    const { run, requests } = check(surface(GENERIC), ALL_THREE, { checkVersion: "v4" });
    await run;

    expect(requests.map((request) => Object.keys(request.questions))).toEqual([
      ["plan-triage:0"],
      ["plan-support:0"],
      ["plan-recheck-kind:0", "plan-recheck-evidence:0"],
    ]);
    for (const request of requests) {
      expect(Object.keys(request.state)).toEqual([
        "documents",
        "requirements",
        "host_capabilities",
        "vocabulary_facts",
      ]);
      expect((request.state as { host_capabilities?: unknown }).host_capabilities).toEqual(HOST_CAPABILITIES);
      expect((request.state as { vocabulary_facts?: unknown }).vocabulary_facts).toEqual(VOCABULARY_FACTS);
      // 定義は 1 回だけ（問いの数だけ複製しない）
      const sent = JSON.stringify(request.state);
      for (const text of VOCABULARY_FACT_TEXTS) {
        expect(sent.split(JSON.stringify(text).slice(1, -1)).length - 1).toBe(1);
      }
      // 文書の並びには足さない（抜粋と根拠の候補の取り出し元を汚さない）
      const documents = (request.state as { documents?: readonly { name: string; text: string }[] }).documents ?? [];
      for (const text of VOCABULARY_FACT_TEXTS) expect(JSON.stringify(documents)).not.toContain(text);
    }
    // 裏付けの抜粋と再点検の根拠の候補に、定義が現れない
    const support = instructionsOf(requests[1]?.questions[surfaceSupportQuestionName(0)]);
    for (const text of VOCABULARY_FACT_TEXTS) expect(String(support?.excerpt)).not.toContain(text);
    const evidence = requests[2]?.questions[surfaceRecheckEvidenceQuestionName(0)];
    const candidates = (instructionsOf(evidence)?.candidates ?? []) as readonly { id: string; section: string }[];
    expect(candidates.map((candidate) => candidate.id)).toEqual(["記録"]);
    for (const text of VOCABULARY_FACT_TEXTS) expect(JSON.stringify(candidates)).not.toContain(text);
  });

  it("v4 の要求は、材料から語彙の事実の定義を外すと v3 の要求とバイト列が同じになる", async () => {
    const v3 = check(surface(HOLE), ALL_THREE, { checkVersion: "v3" });
    await v3.run;
    const v4 = check(surface(HOLE), ALL_THREE, { checkVersion: "v4" });
    await v4.run;
    expect(v3.requests).toHaveLength(3);
    expect(v4.requests).toHaveLength(3);
    for (let index = 0; index < 3; index += 1) {
      const v4Request = v4.requests[index];
      const v3Request = v3.requests[index];
      if (v4Request === undefined || v3Request === undefined) throw new Error("要求が無い");
      const state = v4Request.state as { documents: unknown; requirements: unknown; host_capabilities: unknown };
      const stripped = await createCallHash({
        state: {
          documents: state.documents,
          requirements: state.requirements,
          host_capabilities: state.host_capabilities,
        },
        questions: v4Request.questions,
      });
      expect(stripped).toBe(await createCallHash(v3Request));
    }
    expect(await Promise.all(v4.requests.map((request) => createCallHash(request)))).not.toEqual(
      await Promise.all(v3.requests.map((request) => createCallHash(request))),
    );
  });

  it("v4 でも、偽の判定の下の受理・却下・未点検の決まり方は v3 と同じ", async () => {
    const outcomeOf = async (version: "v3" | "v4", answers: Readonly<Record<string, JudgeAnswer>>) => {
      const result = await check(surface(GENERIC), answers, { checkVersion: version }).run;
      return {
        accepted: result.accepted.map((entry) => entry.id),
        dropped: result.dropped.map((entry) => [entry.index, entry.code]),
        ambiguities: result.ambiguities.map((entry) => entry.index),
        unchecked: result.unchecked.map((entry) => [entry.index, entry.code]),
      };
    };
    const cases = [
      {
        name: "語彙の穴＋裏付けあり",
        answers: {
          [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceSupportQuestionName(0)]: choice("supports", 0.9),
        },
      },
      { name: "問題ではない", answers: { [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.9) } },
      {
        name: "裏付けが反する",
        answers: {
          [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceSupportQuestionName(0)]: choice("contradicts", 0.9),
        },
      },
      {
        name: "根拠なし",
        answers: { ...ALL_THREE, [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9) },
      },
      { name: "答えなし", answers: {} },
    ];
    for (const testCase of cases) {
      expect(await outcomeOf("v4", testCase.answers), testCase.name).toEqual(
        await outcomeOf("v3", testCase.answers),
      );
    }
  });

  it("根拠の候補と抜粋に、語彙の事実も能力も現れない（文書の名前が定義の ID と同じでも）", async () => {
    const documents = [
      { name: VOCABULARY_FACTS.facts[0]?.id ?? "", text: "### 記録\n記録の節の説明。" },
      { name: HOST_CAPABILITY_FIRST_VIEW, text: "### 合計\n合計の節の説明。" },
    ];
    const { run, requests } = check(surface(GENERIC), ALL_THREE, { checkVersion: "v4", documents });
    await run;
    const support = instructionsOf(requests[1]?.questions[surfaceSupportQuestionName(0)]);
    for (const text of VOCABULARY_FACT_TEXTS) {
      expect(String(support?.excerpt)).not.toContain(text);
      expect(JSON.stringify(requests[2]?.questions[surfaceRecheckEvidenceQuestionName(0)])).not.toContain(text);
    }
    expect(new Set(criteriaKeys(requests[2]?.questions[surfaceRecheckEvidenceQuestionName(0)]))).toEqual(
      new Set(["記録", SURFACE_RECHECK_NO_EVIDENCE]),
    );
  });
});

// ── Issue #957：判定の口の例外を、出どころと種類に分けて診断に残す ──────────────

/** いつも同じ例外を投げる偽物（出どころの分類を見る用） */
const throwingJudge = (error: Error): Judge => ({
  async judge() {
    throw error;
  },
});

describe("Plan の停止の記録（例外の分類。Issue #957）", () => {
  it("例外の出どころと種類だけを分類する（Jev・LLM・その他。文と状態コードは持たない）", () => {
    expect(classifyJudgeException(new JevAdapterError("network", "秘密の文", 500))).toEqual({
      origin: "jev",
      kind: "network",
    });
    expect(classifyJudgeException(new JevAdapterError("http", "秘密の文", 503))).toEqual({
      origin: "jev",
      kind: "http",
    });
    expect(classifyJudgeException(new LlmJudgeError("秘密の文"))).toEqual({ origin: "llm", kind: "malformed" });
    expect(classifyJudgeException(new Error("秘密の文"))).toEqual({ origin: "other", kind: "other" });
    // 文・状態コード・URL は残さない
    expect(JSON.stringify([
      classifyJudgeException(new JevAdapterError("http", "秘密の文", 503)),
      classifyJudgeException(new LlmJudgeError("秘密の文")),
      classifyJudgeException(new Error("秘密の文")),
    ])).not.toContain("秘密の文");
  });

  it("仕分けだけが例外になる例は、束の申告ごとに出どころと種類を残し、未点検（judge-call-failed）のままにする", async () => {
    const { run } = check(surface(HOLE), {}, { judge: throwingJudge(new JevAdapterError("network", "秘密の文")) });
    const result = await run;
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "judge-call-failed" },
    ]);
    // 聞き直しの例外（unchecked）と、束の例外（bundle）の両方を残す（Issue #1006）
    expect(result.diagnostics[0]).toMatchObject({
      stage: "triage",
      classification: "judge-call-failed",
      uncheckedOrigin: "jev",
      uncheckedKind: "network",
      bundleFailures: [{ stage: "triage", origin: "jev", kind: "network" }],
    });
  });

  it("裏付けだけが例外になる例は、その束の申告に LLM の adapter の誤りを残す", async () => {
    const primary = createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9) });
    let calls = 0;
    const judge: Judge = {
      async judge(request: JudgeRequest) {
        calls += 1;
        if (Object.keys(request.questions).some((name) => name.startsWith(SURFACE_SUPPORT_QUESTION_PREFIX))) {
          throw new LlmJudgeError("秘密の文");
        }
        return primary.judge(request);
      },
    };
    const { run } = check(surface(HOLE), {}, { judge });
    const result = await run;
    // 仕分け 1 回 + 裏付けの束 1 回 + 申告ごとの聞き直し 1 回（Issue #1006）
    expect(calls).toBe(3);
    expect(result.unchecked.map((entry) => entry.code)).toEqual(["judge-call-failed"]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "support",
      classification: "judge-call-failed",
      uncheckedOrigin: "llm",
      uncheckedKind: "malformed",
      bundleFailures: [{ stage: "support", origin: "llm", kind: "malformed" }],
    });
  });

  it("再点検だけが例外になる例は、落とし先の例外（種類を持たない）を残し、符号は judge-call-failed にする", async () => {
    // 仕分けは確信度不明で再点検へ回す。落とし先（Luna）が種類を持たない例外を投げる
    const { run } = check(surface(HOLE), { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole") }, {
      recheckJudge: throwingJudge(new Error("秘密の文")),
    });
    const result = await run;
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "judge-call-failed" },
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "recheck",
      classification: "judge-call-failed",
      uncheckedOrigin: "other",
      uncheckedKind: "other",
    });
  });

  it("予算の印つきの例外は、今までどおり投げ直されて未点検に化けない", async () => {
    await expect(
      check(surface(HOLE), {}, { judge: throwingJudge(new JudgeBudgetExceededError(1, 0)) }).run,
    ).rejects.toBeInstanceOf(JudgeBudgetExceededError);
  });
});

// ── Issue #957（直し）：LLM 側の例外の分類。LLM の判定は LlmClient の例外を包まずに投げる ──────────────

describe("Plan の停止の記録（直し）", () => {
  it("LLM 側の時間切れ・http・未完了を、既存の分類で llm の種類として残す（状態コード・文は残さない）", () => {
    expect(classifyJudgeException(new OpenAiAdapterError("timeout", "秘密の文"))).toEqual({
      origin: "llm",
      kind: "timeout",
    });
    expect(classifyJudgeException(new OpenAiAdapterError("http", "秘密の文", 503))).toEqual({
      origin: "llm",
      kind: "http",
    });
    expect(classifyJudgeException(new OpenAiIncompleteError("max_output_tokens", undefined, "秘密の文"))).toEqual({
      origin: "llm",
      kind: "incomplete",
    });
    expect(classifyJudgeException(new OpenAiAdapterError("malformed", "秘密の文"))).toEqual({
      origin: "llm",
      kind: "malformed",
    });
    // 種類を持たない例外は今までどおり
    expect(classifyJudgeException(new Error("秘密の文"))).toEqual({ origin: "other", kind: "other" });
    // 文・状態コードは残さない
    const text = JSON.stringify([
      classifyJudgeException(new OpenAiAdapterError("http", "秘密の文", 503)),
      classifyJudgeException(new OpenAiIncompleteError("max_output_tokens", undefined, "秘密の文")),
    ]);
    expect(text).not.toContain("秘密の文");
    expect(text).not.toContain("503");
    expect(text).not.toContain("max_output_tokens");
  });

  it("再点検が LLM 側の時間切れで答えたときは、出どころ llm・種類 timeout を残し、符号は judge-call-failed にする", async () => {
    const { run } = check(surface(HOLE), { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole") }, {
      recheckJudge: throwingJudge(new OpenAiAdapterError("timeout", "秘密の文")),
    });
    const result = await run;
    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "アプリ自体の名前・説明", code: "judge-call-failed" },
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "recheck",
      classification: "judge-call-failed",
      uncheckedOrigin: "llm",
      uncheckedKind: "timeout",
    });
    expect(JSON.stringify(result.diagnostics)).not.toContain("秘密の文");
  });

  it("落とし先（LLM）が HTTP の誤りで終わったときは、最後に受け取った例外の種類を残す", async () => {
    const judge = createFallbackJudge({
      primary: throwingJudge(new JevAdapterError("unavailable", "主の文")),
      fallback: throwingJudge(new OpenAiAdapterError("http", "落とし先の文", 503)),
    });
    const { run } = check(surface(HOLE), {}, { judge });
    const result = await run;
    expect(result.unchecked.map((entry) => entry.code)).toEqual(["judge-call-failed"]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "triage",
      classification: "judge-call-failed",
      uncheckedOrigin: "llm",
      uncheckedKind: "http",
      bundleFailures: [{ stage: "triage", origin: "llm", kind: "http" }],
    });
    const text = JSON.stringify(result.diagnostics);
    expect(text).not.toContain("主の文");
    expect(text).not.toContain("落とし先の文");
    expect(text).not.toContain("503");
  });
});

// ── Issue #995：再点検の束が例外で返ったら、申告ごとに 1 回だけ聞き直す ────────────────
//
// 束で聞くので、1 回の失敗が束の全部の申告を未点検にしていた。**機械の側の失敗**（未完了・時間切れ・
// 通信）を、判定が答えた「不明」と同じ符号に混ぜないため、申告ごとの聞き直しと、分けた符号を持つ。

/** 再点検の宛先（Luna）を、呼び出しごとに差し替えられる偽物 */
function scriptedLuna(handler: (request: JudgeRequest, call: number) => Promise<JudgeResponse>) {
  const calls: JudgeRequest[] = [];
  const judge: Judge = {
    async judge(request) {
      calls.push(request);
      return handler(request, calls.length);
    },
  };
  return { judge, calls };
}

describe("再点検の束が例外で返ったときの聞き直しと符号（Issue #995）", () => {
  /** 申告 2 件（両方とも仕分けが確信度不明で、裏付けまで行かずに再点検へ回る） */
  const TWO_PENDING = surface(
    claim("U-0", "R-1", "部分 0", ["記録"], "理由 0"),
    claim("U-1", "R-2", "部分 1", ["合計"], "理由 1"),
  );

  /** 再点検の答え（受理する側。申告ごとに根拠を変える） */
  function recheckAccept(index: number, constraintId: string): Record<string, JudgeAnswer> {
    return {
      [surfaceRecheckKindQuestionName(index)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(index)]: choice(constraintId, 0.9),
    };
  }

  it("束が例外で返っても、申告ごとに 1 回ずつ聞き直し、答えが返った申告は通常どおり受理する", async () => {
    // 1 回目（束）は例外、2 回目以降（申告ごとの聞き直し）は答えを返す
    const luna = scriptedLuna(async (request, call) => {
      if (call === 1) throw new Error("束の失敗");
      const answers = { ...recheckAccept(0, "記録"), ...recheckAccept(1, "合計") };
      return createFakeJudge(answers, { model: "fake-luna" }).judge(request);
    });
    const primary = createFakeJudge(
      { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"), [surfaceTriageQuestionName(1)]: choice("vocabulary-hole") },
      { model: "fake-primary" },
    );
    const result = await runSurfaceCheck({
      surface: TWO_PENDING,
      documents: SAMPLE_DOCUMENTS,
      judge: primary,
      recheckJudge: luna.judge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    // 束の 1 回 + 申告ごとの聞き直し（申告 2 件なので 2 回 = 3 回。聞き直しは 1 件 1 回で、
    // 聞き直しの数は申告の数を上限にする）
    expect(luna.calls).toHaveLength(3);
    // 聞き直しは申告ごとに分かれている（1 件目の問いだけ・2 件目の問いだけ）
    expect(Object.keys(luna.calls[1]?.questions ?? {})).toEqual([
      "plan-recheck-kind:0",
      "plan-recheck-evidence:0",
    ]);
    expect(Object.keys(luna.calls[2]?.questions ?? {})).toEqual([
      "plan-recheck-kind:1",
      "plan-recheck-evidence:1",
    ]);
    // 両方とも答えが返ったので受理される
    expect(result.accepted).toEqual([...TWO_PENDING.unwritable]);
    expect(result.unchecked).toEqual([]);
    // 中断した束の失敗で未点検にせず、診断は受理の段階（recheck）で残る
    expect(result.diagnostics.every((entry) => entry.classification === "vocabulary-hole")).toBe(true);
  });

  it("聞き直しでも例外の申告だけが judge-call-failed で、答えが返った申告は受理される（同じ束で分かれる）", async () => {
    // 束は例外。聞き直しでは 1 件目だけ答え、2 件目は再び例外
    const luna = scriptedLuna(async (request, call) => {
      if (call === 1) throw new Error("束の失敗");
      const names = Object.keys(request.questions);
      if (names.some((name) => name.endsWith(":0"))) {
        return createFakeJudge(recheckAccept(0, "記録"), { model: "fake-luna" }).judge(request);
      }
      throw new Error("聞き直しでも失敗");
    });
    const primary = createFakeJudge(
      { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"), [surfaceTriageQuestionName(1)]: choice("vocabulary-hole") },
      { model: "fake-primary" },
    );
    const result = await runSurfaceCheck({
      surface: TWO_PENDING,
      documents: SAMPLE_DOCUMENTS,
      judge: primary,
      recheckJudge: luna.judge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    // 束 1 回 + 申告 2 件の聞き直し（失敗した申告を繰り返さない）
    expect(luna.calls).toHaveLength(3);
    expect(result.accepted.map((entry) => entry.id)).toEqual(["U-0"]);
    expect(result.unchecked).toEqual([
      { index: 1, requirementId: "R-2", part: "部分 1", code: "judge-call-failed" },
    ]);
    expect(result.diagnostics[1]).toMatchObject({
      stage: "recheck",
      classification: "judge-call-failed",
      adapter: "none",
    });
  });

  it("判定が「不明」と答えた申告は、今までどおり unknown（judge-call-failed と混ぜない）", async () => {
    // 束は例外、聞き直しでは 1 件目が undecidable（判定の不明）、2 件目は例外
    const luna = scriptedLuna(async (request, call) => {
      if (call === 1) throw new Error("束の失敗");
      const names = Object.keys(request.questions);
      if (names.some((name) => name.endsWith(":0"))) {
        return createFakeJudge(
          {
            [surfaceRecheckKindQuestionName(0)]: choice("undecidable", 0.9),
            [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
          },
          { model: "fake-luna" },
        ).judge(request);
      }
      throw new Error("聞き直しでも失敗");
    });
    const primary = createFakeJudge(
      { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"), [surfaceTriageQuestionName(1)]: choice("vocabulary-hole") },
      { model: "fake-primary" },
    );
    const result = await runSurfaceCheck({
      surface: TWO_PENDING,
      documents: SAMPLE_DOCUMENTS,
      judge: primary,
      recheckJudge: luna.judge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    expect(result.unchecked).toEqual([
      { index: 0, requirementId: "R-1", part: "部分 0", code: "unknown" },
      { index: 1, requirementId: "R-2", part: "部分 1", code: "judge-call-failed" },
    ]);
  });

  it("束が例外で返らないなら、聞き直さず今までどおり 1 回だけ呼ぶ", async () => {
    const luna = scriptedLuna((request) =>
      createFakeJudge(
        { ...recheckAccept(0, "記録"), ...recheckAccept(1, "合計") },
        { model: "fake-luna" },
      ).judge(request),
    );
    const primary = createFakeJudge(
      { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"), [surfaceTriageQuestionName(1)]: choice("vocabulary-hole") },
      { model: "fake-primary" },
    );
    const result = await runSurfaceCheck({
      surface: TWO_PENDING,
      documents: SAMPLE_DOCUMENTS,
      judge: primary,
      recheckJudge: luna.judge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    // 束の 1 回だけ（聞き直しは起きない）
    expect(luna.calls).toHaveLength(1);
    expect(result.accepted).toHaveLength(2);
    expect(result.unchecked).toEqual([]);
  });

  it("束が例外で返らない場合の送信順は今までどおり（分類を全部並べてから、根拠を全部並べる）", async () => {
    // 2 件の束のキーの順が「分類0・分類1・根拠0・根拠1」になる（Issue #995 の直し・指摘 1）。
    // 送信順は判定の adapter の JSON の入力と応答 schema に使われるので、例外が起きないときは変えない。
    const luna = scriptedLuna((request) =>
      createFakeJudge(
        { ...recheckAccept(0, "記録"), ...recheckAccept(1, "合計") },
        { model: "fake-luna" },
      ).judge(request),
    );
    const primary = createFakeJudge(
      { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"), [surfaceTriageQuestionName(1)]: choice("vocabulary-hole") },
      { model: "fake-primary" },
    );
    const result = await runSurfaceCheck({
      surface: TWO_PENDING,
      documents: SAMPLE_DOCUMENTS,
      judge: primary,
      recheckJudge: luna.judge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    expect(luna.calls).toHaveLength(1);
    expect(Object.keys(luna.calls[0]?.questions ?? {})).toEqual([
      "plan-recheck-kind:0",
      "plan-recheck-kind:1",
      "plan-recheck-evidence:0",
      "plan-recheck-evidence:1",
    ]);
    expect(result.accepted).toHaveLength(2);
  });

  it("聞き直しで受理・却下・根拠なし・不明が混じっても、それぞれの通常の扱いに分かれる", async () => {
    // 4 件：受理（語彙の穴＋根拠）・却下（not-a-problem）・根拠なし（語彙の穴＋none）・不明（undecidable）
    const four = surface(
      claim("U-0", "R-1", "受理 部分", ["記録"], "理由 0"),
      claim("U-1", "R-1", "却下 部分", ["記録"], "理由 1"),
      claim("U-2", "R-2", "根拠なし 部分", ["合計"], "理由 2"),
      claim("U-3", "R-2", "不明 部分", ["合計"], "理由 3"),
    );
    /** 申告ごとの答え（束は例外で返すので、聞き直しだけが使われる） */
    const perClaim: readonly Record<string, JudgeAnswer>[] = [
      recheckAccept(0, "記録"),
      { [surfaceRecheckKindQuestionName(1)]: choice("not-a-problem", 0.9), [surfaceRecheckEvidenceQuestionName(1)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9) },
      { [surfaceRecheckKindQuestionName(2)]: choice("vocabulary-hole", 0.9), [surfaceRecheckEvidenceQuestionName(2)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9) },
      { [surfaceRecheckKindQuestionName(3)]: choice("undecidable", 0.9), [surfaceRecheckEvidenceQuestionName(3)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9) },
    ];
    const luna = scriptedLuna(async (request, call) => {
      if (call === 1) throw new Error("束の失敗");
      const answers = perClaim[call - 2];
      if (answers === undefined) throw new Error("想定外の呼び出し");
      return createFakeJudge(answers, { model: "fake-luna" }).judge(request);
    });
    const primary = createFakeJudge(
      Object.fromEntries(
        [0, 1, 2, 3].map((index) => [surfaceTriageQuestionName(index), choice("vocabulary-hole")]),
      ),
      { model: "fake-primary" },
    );
    const result = await runSurfaceCheck({
      surface: four,
      documents: SAMPLE_DOCUMENTS,
      judge: primary,
      recheckJudge: luna.judge,
      threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      requirements: REQUIREMENTS,
      docVersion: "v1",
    });

    // 束 1 回 + 4 件の聞き直し
    expect(luna.calls).toHaveLength(5);
    expect(result.accepted.map((entry) => entry.id)).toEqual(["U-0"]);
    expect(result.dropped).toEqual([
      { index: 1, requirementId: "R-1", part: "却下 部分", reason: "理由 1", code: "not-a-problem" },
    ]);
    expect(result.unchecked).toEqual([
      { index: 2, requirementId: "R-2", part: "根拠なし 部分", code: "not-stated" },
      { index: 3, requirementId: "R-2", part: "不明 部分", code: "unknown" },
    ]);
  });

  // 聞き直しの途中で門が止まっても、そこまでの診断を進捗に残す（Issue #995 の直し・指摘 2）。
  // 停止の種類（予算・締切・総呼び出し数・stop の印）は今までどおり投げ直す。
  const gateStops: readonly (readonly [string, () => Error, (error: Error) => boolean])[] = [
    ["予算", () => new JudgeBudgetExceededError(1, 0), (error) => error instanceof JudgeBudgetExceededError],
    ["締切", () => new JudgeDeadlineExceededError(), (error) => error instanceof JudgeDeadlineExceededError],
    ["総呼び出し数", () => new JudgeCallLimitExceededError(0), (error) => error instanceof JudgeCallLimitExceededError],
    ["stop の印", () => Object.assign(new Error("止めます"), { stop: true }), (error) => (error as { stop?: unknown }).stop === true],
  ];

  it.each(gateStops)(
    "個別の聞き直しの途中で%sで止まっても、直前までの診断が最後の進捗に残る",
    async (_label, makeError, isSameStop) => {
      // 束は例外。1 件目は adapter の timeout（llm/timeout）、2 件目で門の停止を投げる
      const luna = scriptedLuna(async (request, call) => {
        if (call === 1) throw new Error("束の失敗");
        const names = Object.keys(request.questions);
        if (names.some((name) => name.endsWith(":0"))) throw new OpenAiAdapterError("timeout", "秘密の文");
        throw makeError();
      });
      const primary = createFakeJudge(
        { [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"), [surfaceTriageQuestionName(1)]: choice("vocabulary-hole") },
        { model: "fake-primary" },
      );
      const progress: SurfaceCheckResult[] = [];

      // 停止例外は今までどおり投げ直す
      let thrown: Error | undefined;
      try {
        await runSurfaceCheck({
          surface: TWO_PENDING,
          documents: SAMPLE_DOCUMENTS,
          judge: primary,
          recheckJudge: luna.judge,
          threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
          requirements: REQUIREMENTS,
          docVersion: "v1",
          onProgress: (partial) => progress.push(partial),
        });
      } catch (error) {
        thrown = error as Error;
      }
      expect(thrown).toBeDefined();
      expect(isSameStop(thrown as Error)).toBe(true);

      // 最後の進捗に、1 件目の結果（judge-call-failed・llm・timeout）が残る
      const last = progress.at(-1);
      expect(last?.unchecked).toEqual([
        { index: 0, requirementId: "R-1", part: "部分 0", code: "judge-call-failed" },
      ]);
      expect(last?.diagnostics[0]).toMatchObject({
        stage: "recheck",
        classification: "judge-call-failed",
        uncheckedOrigin: "llm",
        uncheckedKind: "timeout",
      });
    },
  );
});

// ── Issue #1006：仕分けと裏付けの束も、例外で返ったら申告ごとに 1 回だけ聞き直す ──────────
//
// #995 は再点検の段だけを分けた。仕分けと裏付けにも同じ形を足す——束の 1 回の失敗で全申告を
// 「判定の不明」（unknown）にせず、**機械の側の失敗**（judge-call-failed）として分ける。束が例外で
// 返った申告には、束の失敗と例外の出どころ・種類（救われた印）を診断に残す。

/** 点検の入力（既定は本体の本番と同じ閾値・要件・文書） */
function input(
  output: PlanSurface,
  judge: Judge,
  overrides: Partial<SurfaceCheckInput> = {},
): SurfaceCheckInput {
  return {
    surface: output,
    documents: SAMPLE_DOCUMENTS,
    judge,
    threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
    requirements: REQUIREMENTS,
    docVersion: "v1",
    ...overrides,
  };
}

/** 聞き直しの途中で止まる門（予算・締切・総呼び出し数・stop の印）。投げ直すことを確かめる */
const GATE_STOPS: readonly (readonly [string, () => Error, (error: Error) => boolean])[] = [
  ["予算", () => new JudgeBudgetExceededError(1, 0), (error) => error instanceof JudgeBudgetExceededError],
  ["締切", () => new JudgeDeadlineExceededError(), (error) => error instanceof JudgeDeadlineExceededError],
  ["総呼び出し数", () => new JudgeCallLimitExceededError(0), (error) => error instanceof JudgeCallLimitExceededError],
  ["stop の印", () => Object.assign(new Error("止めます"), { stop: true }), (error) => (error as { stop?: unknown }).stop === true],
];

describe("仕分けの束が例外で返ったときの聞き直しと符号（Issue #1006）", () => {
  /** 申告 2 件（仕分けだけで分かれる答えを使うので、裏付けは呼ばない） */
  const TWO = surface(
    claim("U-0", "R-1", "部分 0", ["記録"], "理由 0"),
    claim("U-1", "R-2", "部分 1", ["合計"], "理由 1"),
  );

  it("束が例外で返っても、申告ごとに 1 回ずつ聞き直し、答えが返った申告は通常どおりに分かれる", async () => {
    const judge = scriptedLuna(async (request, call) => {
      if (call === 1) throw new Error("束の失敗");
      const names = Object.keys(request.questions);
      // 聞き直しは、その申告の仕分けの問い 1 つだけである
      if (names.length !== 1) throw new Error("聞き直しは 1 問でなければならない");
      if (names[0] === surfaceTriageQuestionName(0)) {
        return createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.9) }).judge(request);
      }
      return createFakeJudge({ [surfaceTriageQuestionName(1)]: choice("ambiguity", 0.9) }).judge(request);
    });
    const result = await runSurfaceCheck(input(TWO, judge.judge));

    // 呼び出しの回数＝束 1＋申告の数 2
    expect(judge.calls).toHaveLength(3);
    expect(Object.keys(judge.calls[1]?.questions ?? {})).toEqual([surfaceTriageQuestionName(0)]);
    expect(Object.keys(judge.calls[2]?.questions ?? {})).toEqual([surfaceTriageQuestionName(1)]);
    // 答えが返った申告は通常どおり（落とす・曖昧さへ）
    expect(result.dropped.map((entry) => [entry.index, entry.code])).toEqual([[0, "not-a-problem"]]);
    expect(result.ambiguities.map((entry) => entry.index)).toEqual([1]);
    expect(result.unchecked).toEqual([]);
    // 束が例外で返った申告には、救われた印（束の例外）が付く
    expect(result.diagnostics[0]).toMatchObject({
      classification: "not-a-problem",
      bundleFailures: [{ stage: "triage", origin: "other", kind: "other" }],
    });
    expect(result.diagnostics[1]).toMatchObject({
      classification: "ambiguity",
      bundleFailures: [{ stage: "triage", origin: "other", kind: "other" }],
    });
  });

  it("聞き直しでも例外の申告だけが judge-call-failed（stage triage）で、答えが返った申告は通常どおりに分かれる", async () => {
    const judge = scriptedLuna(async (request, call) => {
      if (call === 1) throw new Error("束の失敗");
      if (Object.keys(request.questions)[0] === surfaceTriageQuestionName(0)) {
        return createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.9) }).judge(request);
      }
      throw new Error("聞き直しでも失敗");
    });
    const result = await runSurfaceCheck(input(TWO, judge.judge));

    expect(judge.calls).toHaveLength(3);
    expect(result.dropped.map((entry) => entry.index)).toEqual([0]);
    expect(result.unchecked).toEqual([
      { index: 1, requirementId: "R-2", part: "部分 1", code: "judge-call-failed" },
    ]);
    // 救われた申告（1 件目）は、束の例外だけを持つ（未点検の例外は付かない）
    expect(result.diagnostics[0]).toMatchObject({
      classification: "not-a-problem",
      bundleFailures: [{ stage: "triage", origin: "other", kind: "other" }],
    });
    expect(result.diagnostics[0]).not.toHaveProperty("uncheckedOrigin");
    expect(result.diagnostics[1]).toMatchObject({
      stage: "triage",
      classification: "judge-call-failed",
      adapter: "none",
      uncheckedOrigin: "other",
      uncheckedKind: "other",
      bundleFailures: [{ stage: "triage", origin: "other", kind: "other" }],
    });
  });

  it.each(GATE_STOPS)(
    "聞き直しの途中で%sで止まっても、そこまでの診断が最後の進捗に残る",
    async (_label, makeError, isSameStop) => {
      // 束は例外。1 件目は adapter の timeout（llm/timeout）、2 件目で門の停止を投げる
      const judge = scriptedLuna(async (request, call) => {
        if (call === 1) throw new Error("束の失敗");
        if (Object.keys(request.questions)[0] === surfaceTriageQuestionName(0)) {
          throw new OpenAiAdapterError("timeout", "秘密の文");
        }
        throw makeError();
      });
      const progress: SurfaceCheckResult[] = [];

      let thrown: Error | undefined;
      try {
        await runSurfaceCheck(input(TWO, judge.judge, { onProgress: (partial) => progress.push(partial) }));
      } catch (error) {
        thrown = error as Error;
      }
      // 停止例外は今までどおり投げ直す（未点検に化けさせない）
      expect(thrown).toBeDefined();
      expect(isSameStop(thrown as Error)).toBe(true);

      // 最後の進捗に、1 件目の結果（judge-call-failed・llm/timeout）が残る
      const last = progress.at(-1);
      expect(last?.unchecked).toEqual([
        { index: 0, requirementId: "R-1", part: "部分 0", code: "judge-call-failed" },
      ]);
      expect(last?.diagnostics[0]).toMatchObject({
        stage: "triage",
        classification: "judge-call-failed",
        // 聞き直しの例外は llm/timeout、束の例外は種類を持たない other/other
        uncheckedOrigin: "llm",
        uncheckedKind: "timeout",
        bundleFailures: [{ stage: "triage", origin: "other", kind: "other" }],
      });
    },
  );
});

describe("裏付けの束が例外で返ったときの聞き直しと符号（Issue #1006）", () => {
  /** 申告 2 件（どちらも仕分けで語彙の穴になり、裏付けの束へ回る） */
  const TWO_HOLES = surface(
    claim("U-0", "R-1", "部分 0", ["記録"], "理由 0"),
    claim("U-1", "R-2", "部分 1", ["合計"], "理由 1"),
  );
  const triageAnswers: Readonly<Record<string, JudgeAnswer>> = {
    [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
    [surfaceTriageQuestionName(1)]: choice("vocabulary-hole", 0.9),
  };

  it("束が例外で返っても、申告ごとに 1 回ずつ聞き直し、答えが返った申告は通常どおりに分かれる", async () => {
    const judge = scriptedLuna(async (request, call) => {
      const names = Object.keys(request.questions);
      if (call === 1) return createFakeJudge(triageAnswers).judge(request);
      if (call === 2) throw new Error("裏付けの束の失敗");
      if (names.length !== 1) throw new Error("聞き直しは 1 問でなければならない");
      if (names[0] === surfaceSupportQuestionName(0)) {
        return createFakeJudge({ [surfaceSupportQuestionName(0)]: choice("supports", 0.9) }).judge(request);
      }
      return createFakeJudge({ [surfaceSupportQuestionName(1)]: choice("contradicts", 0.9) }).judge(request);
    });
    const result = await runSurfaceCheck(input(TWO_HOLES, judge.judge));

    // 仕分けの束 1 + 裏付けの束 1 + 申告ごとの聞き直し 2
    expect(judge.calls).toHaveLength(4);
    expect(Object.keys(judge.calls[1]?.questions ?? {})).toEqual([
      surfaceSupportQuestionName(0),
      surfaceSupportQuestionName(1),
    ]);
    expect(Object.keys(judge.calls[2]?.questions ?? {})).toEqual([surfaceSupportQuestionName(0)]);
    expect(Object.keys(judge.calls[3]?.questions ?? {})).toEqual([surfaceSupportQuestionName(1)]);
    // 答えが返った申告は通常どおり（受理・落とす）
    expect(result.accepted.map((entry) => entry.id)).toEqual(["U-0"]);
    expect(result.dropped.map((entry) => [entry.index, entry.code])).toEqual([[1, "contradicts"]]);
    expect(result.unchecked).toEqual([]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "support",
      classification: "supports",
      bundleFailures: [{ stage: "support", origin: "other", kind: "other" }],
    });
  });

  it("聞き直しでも例外の申告だけが judge-call-failed（stage support）で、答えが返った申告は受理される", async () => {
    const judge = scriptedLuna(async (request, call) => {
      const names = Object.keys(request.questions);
      if (call === 1) return createFakeJudge(triageAnswers).judge(request);
      if (call === 2) throw new Error("裏付けの束の失敗");
      if (names[0] === surfaceSupportQuestionName(0)) {
        return createFakeJudge({ [surfaceSupportQuestionName(0)]: choice("supports", 0.9) }).judge(request);
      }
      throw new Error("聞き直しでも失敗");
    });
    const result = await runSurfaceCheck(input(TWO_HOLES, judge.judge));

    expect(judge.calls).toHaveLength(4);
    expect(result.accepted.map((entry) => entry.id)).toEqual(["U-0"]);
    expect(result.unchecked).toEqual([
      { index: 1, requirementId: "R-2", part: "部分 1", code: "judge-call-failed" },
    ]);
    // 救われた申告（1 件目）は、束の例外だけを持つ
    expect(result.diagnostics[0]).toMatchObject({
      stage: "support",
      classification: "supports",
      bundleFailures: [{ stage: "support", origin: "other", kind: "other" }],
    });
    expect(result.diagnostics[0]).not.toHaveProperty("uncheckedOrigin");
    expect(result.diagnostics[1]).toMatchObject({
      stage: "support",
      classification: "judge-call-failed",
      adapter: "none",
      uncheckedOrigin: "other",
      uncheckedKind: "other",
      bundleFailures: [{ stage: "support", origin: "other", kind: "other" }],
    });
  });

  it.each(GATE_STOPS)(
    "聞き直しの途中で%sで止まっても、そこまでの診断が最後の進捗に残る",
    async (_label, makeError, isSameStop) => {
      // 仕分けは成功。裏付けの束は例外。1 件目は adapter の timeout、2 件目で門の停止を投げる
      const judge = scriptedLuna(async (request, call) => {
        if (call === 1) return createFakeJudge(triageAnswers).judge(request);
        if (call === 2) throw new Error("裏付けの束の失敗");
        if (Object.keys(request.questions)[0] === surfaceSupportQuestionName(0)) {
          throw new OpenAiAdapterError("timeout", "秘密の文");
        }
        throw makeError();
      });
      const progress: SurfaceCheckResult[] = [];

      let thrown: Error | undefined;
      try {
        await runSurfaceCheck(input(TWO_HOLES, judge.judge, { onProgress: (partial) => progress.push(partial) }));
      } catch (error) {
        thrown = error as Error;
      }
      expect(thrown).toBeDefined();
      expect(isSameStop(thrown as Error)).toBe(true);

      const last = progress.at(-1);
      expect(last?.unchecked).toEqual([
        { index: 0, requirementId: "R-1", part: "部分 0", code: "judge-call-failed" },
      ]);
      expect(last?.diagnostics[0]).toMatchObject({
        stage: "support",
        classification: "judge-call-failed",
        // 聞き直しの例外は llm/timeout、束の例外は種類を持たない other/other
        uncheckedOrigin: "llm",
        uncheckedKind: "timeout",
        bundleFailures: [{ stage: "support", origin: "other", kind: "other" }],
      });
    },
  );
});

describe("束が例外で返った申告の診断に残す、救われた印（Issue #1006）", () => {
  it("束が例外で返らない経路の診断には、束の失敗の欄が無い", async () => {
    const { run } = check(surface(HOLE), {
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.9),
    });
    const result = await run;

    expect(result.accepted).toEqual([HOLE]);
    expect(result.diagnostics[0]).not.toHaveProperty("bundleFailures");
  });

  it("仕分けの印は、裏付けの束が成功した後の診断にも残る", async () => {
    // 仕分けの束は例外、聞き直しで語彙の穴。そのまま裏付けへ進み、裏付けは答える（段を進むと診断が置き換わる）
    const judge = scriptedLuna(async (request, call) => {
      if (call === 1) throw new OpenAiAdapterError("timeout", "秘密の文");
      if (Object.keys(request.questions)[0] === surfaceTriageQuestionName(0)) {
        return createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9) }).judge(request);
      }
      return createFakeJudge({ [surfaceSupportQuestionName(0)]: choice("supports", 0.9) }).judge(request);
    });
    const result = await runSurfaceCheck(input(surface(HOLE), judge.judge));

    expect(result.accepted).toEqual([HOLE]);
    // 最後の診断は裏付けの段だが、仕分けの束の失敗（救われた印）を持ち越している
    expect(result.diagnostics[0]).toMatchObject({
      stage: "support",
      classification: "supports",
      bundleFailures: [{ stage: "triage", origin: "llm", kind: "timeout" }],
    });
    expect(result.diagnostics[0]).not.toHaveProperty("uncheckedOrigin");
  });

  it("裏付けの印は、再点検の束が成功した後の診断にも残る", async () => {
    // 仕分けは答える。裏付けの束は例外、聞き直しは「書いていない」→ 再点検へ。再点検の束は答える
    const primary = scriptedLuna(async (request, call) => {
      if (call === 1) {
        return createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9) }).judge(request);
      }
      if (call === 2) throw new OpenAiAdapterError("timeout", "秘密の文");
      return createFakeJudge({ [surfaceSupportQuestionName(0)]: choice("not-stated", 0.9) }).judge(request);
    });
    const luna = scriptedLuna((request) =>
      createFakeJudge(
        {
          [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceRecheckEvidenceQuestionName(0)]: choice("アプリの名前・説明", 0.9),
        },
        { model: "fake-luna" },
      ).judge(request),
    );
    const result = await runSurfaceCheck(
      input(surface(HOLE), primary.judge, { recheckJudge: luna.judge }),
    );

    expect(primary.calls).toHaveLength(3);
    expect(luna.calls).toHaveLength(1);
    expect(result.accepted).toEqual([HOLE]);
    // 最後の診断は再点検の段だが、裏付けの束の失敗（救われた印）を持ち越している
    expect(result.diagnostics[0]).toMatchObject({
      stage: "recheck",
      classification: "vocabulary-hole",
      bundleFailures: [{ stage: "support", origin: "llm", kind: "timeout" }],
    });
    expect(result.diagnostics[0]).not.toHaveProperty("uncheckedOrigin");
  });

  it("2 段の束が両方失敗したら、失敗した段を両方とも並べる", async () => {
    // 仕分けの束（jev/network）と裏付けの束（llm/timeout）が両方例外。それぞれの聞き直しで受理される
    const judge = scriptedLuna(async (request, call) => {
      if (call === 1) throw new JevAdapterError("network", "秘密の文");
      if (call === 2) {
        return createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9) }).judge(request);
      }
      if (call === 3) throw new OpenAiAdapterError("timeout", "秘密の文");
      return createFakeJudge({ [surfaceSupportQuestionName(0)]: choice("supports", 0.9) }).judge(request);
    });
    const result = await runSurfaceCheck(input(surface(HOLE), judge.judge));

    expect(judge.calls).toHaveLength(4);
    expect(result.accepted).toEqual([HOLE]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "support",
      classification: "supports",
      bundleFailures: [
        { stage: "triage", origin: "jev", kind: "network" },
        { stage: "support", origin: "llm", kind: "timeout" },
      ],
    });
  });

  it("再点検の束が例外でも、聞き直しで答えが返れば、束の失敗の印を残す（3 段目）", async () => {
    // 仕分けは確信度不明で再点検へ回す。再点検の束は例外、申告ごとの聞き直しは答える
    const primary = createFakeJudge({ [surfaceTriageQuestionName(0)]: choice("vocabulary-hole") }, { model: "fake-primary" });
    const luna = scriptedLuna(async (request, call) => {
      if (call === 1) throw new OpenAiAdapterError("timeout", "秘密の文");
      return createFakeJudge(
        {
          [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceRecheckEvidenceQuestionName(0)]: choice("アプリの名前・説明", 0.9),
        },
        { model: "fake-luna" },
      ).judge(request);
    });
    const result = await runSurfaceCheck(
      input(surface(HOLE), primary, { recheckJudge: luna.judge }),
    );

    expect(luna.calls).toHaveLength(2);
    expect(result.accepted).toEqual([HOLE]);
    expect(result.diagnostics[0]).toMatchObject({
      stage: "recheck",
      classification: "vocabulary-hole",
      bundleFailures: [{ stage: "recheck", origin: "llm", kind: "timeout" }],
    });
    // 答えが返ったので、未点検の例外の欄は持たない
    expect(result.diagnostics[0]).not.toHaveProperty("uncheckedOrigin");
  });
});

describe("束が例外で返らない経路の要求と記録は変更前とバイト列で同じ（Issue #1006）", () => {
  it("仕分け・裏付け・再点検の要求と、点検の記録のハッシュが変わらない", async () => {
    // 3 段すべてを 1 回ずつ通す（仕分けで受理・落とす・再点検へ、裏付けで受理、再点検で受理）。
    // 要求は `callHashMaterial`（state と questions。合図は含めない）で写し、記録は結果の全体を写す。
    const three = surface(
      claim("U-0", "R-1", "部分 0", ["記録"], "理由 0"),
      claim("U-1", "R-2", "部分 1", ["合計"], "理由 1"),
      claim("U-2", "R-2", "部分 2", ["合計"], "理由 2"),
    );
    const { run, requests } = check(
      three,
      {
        [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
        [surfaceSupportQuestionName(0)]: choice("supports", 0.9),
        [surfaceTriageQuestionName(1)]: choice("not-a-problem", 0.9),
        [surfaceTriageQuestionName(2)]: choice("vocabulary-hole"),
        [surfaceRecheckKindQuestionName(2)]: choice("vocabulary-hole", 0.9),
        [surfaceRecheckEvidenceQuestionName(2)]: choice("合計", 0.9),
      },
      { checkVersion: SURFACE_CHECK_VERSION },
    );
    const result = await run;

    const bytes = JSON.stringify({ requests: requests.map(callHashMaterial), result });
    expect(await sha256Hex(bytes)).toBe("a0421a2c3d6393f0f37684e1306406d3a120e81bf91e0aa373936c26fa021e5b");
  });
});

// ── Issue #1050：仕分けと裏付けを飛ばし、独立の再点検 1 回で決める ─────────────────────

describe("仕分けと裏付けを飛ばす指定（skipTriage。Issue #1050）", () => {
  /** 制約 ID が 2 つの申告と、要件の表に無い要件 ID の申告（2 件） */
  const CLAIM_0 = claim("U-0", "R-1", "部分 0", ["記録", "合計"], "理由 0", "代案 0");
  const CLAIM_1 = claim("U-1", "R-9", "部分 1", ["記録"], "理由 1", "代案 1");
  const TWO_CLAIMS = surface(CLAIM_0, CLAIM_1);
  const CLAIMS = [CLAIM_0, CLAIM_1] as const;

  /** 2 件ぶんの再点検の答え（分類は両方とも同じ、根拠も両方とも同じ） */
  function recheckAnswersOf(kind: string, evidence: string): Record<string, JudgeAnswer> {
    return {
      [surfaceRecheckKindQuestionName(0)]: choice(kind, 0.9),
      [surfaceRecheckKindQuestionName(1)]: choice(kind, 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice(evidence, 0.9),
      [surfaceRecheckEvidenceQuestionName(1)]: choice(evidence, 0.9),
    };
  }

  /** 再点検の口（Luna）の要求を記録する偽物 */
  function lunaOf(answers: Readonly<Record<string, JudgeAnswer>>) {
    return scriptedLuna(async (request) => createFakeJudge(answers, { model: "fake-luna" }).judge(request));
  }

  /** 指定なし・指定ありのどちらでも、再点検の要求が同じになる仕分けの答え（確信度なしで全部返す） */
  const TRIAGE_NO_CONFIDENCE: Record<string, JudgeAnswer> = {
    [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
    [surfaceTriageQuestionName(1)]: choice("vocabulary-hole"),
  };

  it("指定ありで申告 2 件：主の口は 0 回、再点検の口は 1 回。問いは、全申告の分類、全申告の根拠の順", async () => {
    let primaryCalls = 0;
    const primary: Judge = {
      async judge() {
        primaryCalls += 1;
        throw new Error("主の口は呼ばれない");
      },
    };
    const luna = lunaOf(recheckAnswersOf("vocabulary-hole", "記録"));
    const result = await runSurfaceCheck(
      input(TWO_CLAIMS, primary, { recheckJudge: luna.judge, skipTriage: true }),
    );

    expect(primaryCalls).toBe(0);
    expect(luna.calls).toHaveLength(1);
    expect(Object.keys(luna.calls[0]?.questions ?? {})).toEqual([
      surfaceRecheckKindQuestionName(0),
      surfaceRecheckKindQuestionName(1),
      surfaceRecheckEvidenceQuestionName(0),
      surfaceRecheckEvidenceQuestionName(1),
    ]);
    expect(result.accepted).toEqual([CLAIM_0, CLAIM_1]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.stage)).toEqual(["recheck", "recheck"]);
  });

  it("同じ申告で、指定なし（仕分けが確信度なしで全部返る）と指定ありの再点検の要求が、バイト列で同じ", async () => {
    const answers = recheckAnswersOf("vocabulary-hole", "記録");
    const runWith = async (skipTriage: boolean) => {
      const luna = lunaOf(answers);
      const primary = skipTriage
        ? throwingJudge(new Error("主の口は呼ばれない"))
        : createFakeJudge(TRIAGE_NO_CONFIDENCE, { model: "fake-primary" });
      const result = await runSurfaceCheck(
        input(TWO_CLAIMS, primary, { recheckJudge: luna.judge, ...(skipTriage ? { skipTriage: true } : {}) }),
      );
      return { result, requests: luna.calls };
    };

    const without = await runWith(false);
    const withSkip = await runWith(true);

    expect(without.requests).toHaveLength(1);
    expect(withSkip.requests).toHaveLength(1);
    expect(JSON.stringify({ state: withSkip.requests[0]?.state, questions: withSkip.requests[0]?.questions })).toBe(
      JSON.stringify({ state: without.requests[0]?.state, questions: without.requests[0]?.questions }),
    );
    expect(withSkip.result.accepted).toEqual(without.result.accepted);
    expect(withSkip.result.dropped).toEqual(without.result.dropped);
    expect(withSkip.result.ambiguities).toEqual(without.result.ambiguities);
    expect(withSkip.result.unchecked).toEqual(without.result.unchecked);
    expect(withSkip.result.diagnostics).toEqual(without.result.diagnostics);
  });

  it("指定なし（仕分けが確信度なしで全部返る）と指定ありで、受理・却下・曖昧さ・未点検と診断が同じ（答えの全部の組）", async () => {
    const cases = [
      { name: "語彙の穴＋根拠あり", kind: "vocabulary-hole", evidence: "記録" },
      { name: "語彙の穴＋根拠なし", kind: "vocabulary-hole", evidence: SURFACE_RECHECK_NO_EVIDENCE },
      { name: "問題ではない", kind: "not-a-problem", evidence: "記録" },
      { name: "曖昧さ", kind: "ambiguity", evidence: "記録" },
      { name: "判定不能", kind: "undecidable", evidence: "記録" },
      { name: "読めない答え", kind: "???", evidence: "記録" },
    ] as const;
    const runWith = async (skipTriage: boolean, answers: Readonly<Record<string, JudgeAnswer>>) => {
      const luna = lunaOf(answers);
      const primary = skipTriage
        ? throwingJudge(new Error("主の口は呼ばれない"))
        : createFakeJudge(TRIAGE_NO_CONFIDENCE, { model: "fake-primary" });
      return runSurfaceCheck(
        input(TWO_CLAIMS, primary, { recheckJudge: luna.judge, ...(skipTriage ? { skipTriage: true } : {}) }),
      );
    };
    const recheckIds = [
      surfaceRecheckKindQuestionName(0),
      surfaceRecheckEvidenceQuestionName(0),
      surfaceRecheckKindQuestionName(1),
      surfaceRecheckEvidenceQuestionName(1),
    ];

    for (const testCase of cases) {
      const without = await runWith(false, recheckAnswersOf(testCase.kind, testCase.evidence));
      const withSkip = await runWith(true, recheckAnswersOf(testCase.kind, testCase.evidence));

      // 受理・却下・曖昧さ・未点検の中身と診断は、2 つで同じ
      expect(withSkip.accepted, testCase.name).toEqual(without.accepted);
      expect(withSkip.dropped, testCase.name).toEqual(without.dropped);
      expect(withSkip.ambiguities, testCase.name).toEqual(without.ambiguities);
      expect(withSkip.unchecked, testCase.name).toEqual(without.unchecked);
      expect(withSkip.diagnostics, testCase.name).toEqual(without.diagnostics);
      // 違うのは判定の行の仕分けの分だけ
      expect(withSkip.judgments.map((judgment) => judgment.questionId), testCase.name).toEqual(recheckIds);
      expect(without.judgments.map((judgment) => judgment.questionId), testCase.name).toEqual([
        surfaceTriageQuestionName(0),
        surfaceTriageQuestionName(1),
        ...recheckIds,
      ]);

      // 受理の規則は前後で同じ（根拠なしの分類だけで受理しない）
      if (testCase.kind === "vocabulary-hole" && testCase.evidence !== SURFACE_RECHECK_NO_EVIDENCE) {
        expect(withSkip.accepted, testCase.name).toEqual([CLAIM_0, CLAIM_1]);
        expect(withSkip.unchecked, testCase.name).toEqual([]);
      } else if (testCase.kind === "vocabulary-hole") {
        expect(withSkip.accepted, testCase.name).toEqual([]);
        expect(withSkip.unchecked, testCase.name).toEqual(
          CLAIMS.map((entry, index) => ({
            index,
            requirementId: entry.requirementId,
            part: entry.part,
            code: "not-stated",
          })),
        );
      } else if (testCase.kind === "not-a-problem") {
        expect(withSkip.accepted, testCase.name).toEqual([]);
        expect(withSkip.dropped, testCase.name).toEqual(
          CLAIMS.map((entry, index) => ({
            index,
            requirementId: entry.requirementId,
            part: entry.part,
            reason: entry.reason,
            code: "not-a-problem",
          })),
        );
      } else if (testCase.kind === "ambiguity") {
        expect(withSkip.accepted, testCase.name).toEqual([]);
        expect(withSkip.ambiguities, testCase.name).toEqual(
          CLAIMS.map((entry, index) => ({
            index,
            requirementId: entry.requirementId,
            part: entry.part,
            reason: entry.reason,
          })),
        );
      } else {
        expect(withSkip.accepted, testCase.name).toEqual([]);
        expect(withSkip.unchecked, testCase.name).toEqual(
          CLAIMS.map((entry, index) => ({
            index,
            requirementId: entry.requirementId,
            part: entry.part,
            code: "unknown",
          })),
        );
      }
    }
  });

  it("再点検の束が例外なら申告ごとに 1 回だけ聞き直し、それも例外なら未点検（呼び出しの失敗）", async () => {
    // 束（申告 2 件ぶんの 4 問）も、申告ごとの聞き直し（2 問）も例外
    const luna = scriptedLuna(async () => {
      throw new Error("再点検が失敗した");
    });
    const result = await runSurfaceCheck(
      input(TWO_CLAIMS, throwingJudge(new Error("主の口は呼ばれない")), {
        recheckJudge: luna.judge,
        skipTriage: true,
      }),
    );

    expect(luna.calls).toHaveLength(3);
    expect(luna.calls.map((request) => Object.keys(request.questions).length)).toEqual([4, 2, 2]);
    expect(result.unchecked).toEqual(
      CLAIMS.map((entry, index) => ({
        index,
        requirementId: entry.requirementId,
        part: entry.part,
        code: "judge-call-failed",
      })),
    );
    expect(result.diagnostics.map((diagnostic) => diagnostic.stage)).toEqual(["recheck", "recheck"]);
    expect(result.diagnostics[0]).toMatchObject({
      classification: "judge-call-failed",
      uncheckedOrigin: "other",
      uncheckedKind: "other",
      bundleFailures: [{ stage: "recheck", origin: "other", kind: "other" }],
    });
    expect(result.accepted).toEqual([]);
  });

  it("聞き直しの途中で門が止まったら、まだ聞いていない申告は「未実行」のまま残る", async () => {
    const luna = scriptedLuna(async (request, call) => {
      if (call === 1) throw new Error("束の失敗");
      const names = Object.keys(request.questions);
      if (names.includes(surfaceRecheckKindQuestionName(0))) {
        return createFakeJudge(recheckAnswersOf("vocabulary-hole", "記録"), { model: "fake-luna" }).judge(request);
      }
      throw new JudgeBudgetExceededError(1, 0);
    });
    const progress: SurfaceCheckResult[] = [];
    let thrown: unknown;
    try {
      await runSurfaceCheck(
        input(TWO_CLAIMS, throwingJudge(new Error("主の口は呼ばれない")), {
          recheckJudge: luna.judge,
          skipTriage: true,
          onProgress: (partial) => progress.push(partial),
        }),
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(JudgeBudgetExceededError);
    const last = progress.at(-1);
    expect(last?.accepted).toEqual([CLAIM_0]);
    expect(last?.diagnostics[0]).toMatchObject({
      index: 0,
      stage: "recheck",
      classification: "vocabulary-hole",
      evidenceId: "記録",
    });
    expect(last?.diagnostics[1]).toMatchObject({
      index: 1,
      stage: "unexecuted",
      classification: "unexecuted",
    });
  });

  it("再点検の口が無ければ、指定ありでも今と同じ要求と結果", async () => {
    const runWith = async (skipTriage: boolean) => {
      const inner = createFakeJudge(
        {
          [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
          [surfaceTriageQuestionName(1)]: choice("not-a-problem", 0.9),
        },
        { model: "fake-primary" },
      );
      const requests: JudgeRequest[] = [];
      const judge: Judge = {
        async judge(request) {
          requests.push(request);
          return inner.judge(request);
        },
      };
      const result = await runSurfaceCheck(
        input(TWO_CLAIMS, judge, skipTriage ? { skipTriage: true } : {}),
      );
      return { result, requests };
    };

    const without = await runWith(false);
    const withSkip = await runWith(true);

    expect(withSkip.requests).toEqual(without.requests);
    expect(withSkip.result).toEqual(without.result);
    expect(withSkip.result.accepted).toEqual([CLAIM_0]);
    expect(withSkip.result.dropped).toHaveLength(1);
  });
});
