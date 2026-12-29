// 質問を組み立てる（plan/questions.ts）の unit テスト（04-plan-agent.md §3 P4・§6）。
//
// **偽物の LLM で回す。実 API は呼ばない。** ここで固定したいのは、コードが形・数・事項との対応・重複を
// 確かめること。断るもの：選択肢が 1 つ・5 つ、推奨が無い、自由入力が無い、同じ事項への 2 問。
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { PLAN_CHOICES_MIN, AGENT_LIMITS, maxOutputTokensForEffort } from "../limits.js";
import type { PlanOpenIssue } from "@musunest/appspec-schema";
import { CallGateway } from "../call.js";
import { JobBudget } from "../budget.js";
import type {
  LlmClient,
  LlmStructuredRequest,
  LlmStructuredResponse,
  LlmToolResponse,
  LlmUsage,
} from "../llm.js";
import { STAGE_ENVELOPE_ENTRIES } from "../schema-envelope.js";
import { SAMPLE_DOCUMENTS, createRecordingClient, makeGateway } from "../stages/__tests__/prompt.js";
import type { ShapeRejection, StageOutcome } from "../stages/prompt.js";
import {
  QUESTIONS_RULES,
  QUESTIONS_SCHEMA,
  QUESTIONS_SCHEMA_NAME,
  alsoClosesOf,
  checkQuestionCoverage,
  checkQuestionLinks,
  checkQuestionSet,
  checkQuestionsOutput,
  questionCoverageDetail,
  runQuestions,
  trimQuestionsToRemaining,
  type PlanChoice,
  type PlanQuestion,
  type PlanQuestionsOutput,
  type PlanRecommended,
  type PlanSourceClosure,
  type QuestionCoverageRejection,
} from "./questions.js";

const OPEN_ISSUES: readonly PlanOpenIssue[] = [
  { id: "OI-1", text: "誰の分を数えるか", critical: true, status: "open" },
  { id: "OI-2", text: "期間をどうするか", critical: false, status: "open" },
];

const choices = (...ids: readonly string[]): readonly PlanChoice[] =>
  ids.map((id) => ({ id, text: `${id} の説明` }));

const RECOMMENDED: PlanRecommended = { choiceId: "c1", reason: "依頼に沿う" };

/** 問い 1 つを作る（既定では正しい形。壊したい欄だけ上書きする） */
interface QuestionOverrides {
  readonly id?: string;
  readonly openIssueId?: string;
  readonly revision?: number;
  readonly text?: string;
  readonly choices?: readonly PlanChoice[];
  readonly recommended?: PlanRecommended | undefined;
  readonly allowFreeText?: boolean | undefined;
  readonly alsoCloses?: readonly string[];
}

function question(overrides: QuestionOverrides = {}, issueId = "OI-1"): PlanQuestion {
  const recommended = "recommended" in overrides ? overrides.recommended : RECOMMENDED;
  const allowFreeText = "allowFreeText" in overrides ? overrides.allowFreeText : true;
  return {
    id: overrides.id ?? "Q-1",
    openIssueId: overrides.openIssueId ?? issueId,
    revision: overrides.revision ?? 1,
    text: overrides.text ?? "どちらにしますか",
    choices: overrides.choices ?? choices("c1", "c2"),
    ...(recommended === undefined ? {} : { recommended }),
    ...(allowFreeText === undefined ? {} : { allowFreeText }),
    ...(overrides.alsoCloses === undefined ? {} : { alsoCloses: overrides.alsoCloses }),
  };
}

// ── Issue #1044 の試験で使う道具（元の題材と抽象的な値を保つ）────────────────────

const SUPPLEMENT_SOURCE = "タスクを記録する。件数を合計する。";
const SUPPLEMENT_ISSUES: readonly PlanOpenIssue[] = [
  { id: "OI-1", text: "重大な事項", critical: true, status: "open" },
  { id: "OI-2", text: "重大でない事項 1", critical: false, status: "open" },
  { id: "OI-3", text: "重大でない事項 2", critical: false, status: "open" },
];

interface QuestionsRunOptions {
  readonly openIssues?: readonly PlanOpenIssue[];
  readonly remaining?: number;
  readonly onShapeRejected?: (rejection: ShapeRejection) => void;
  readonly onCoverageRejected?: (rejection: QuestionCoverageRejection) => void;
}

interface QuestionsRun {
  readonly outcome: StageOutcome<PlanQuestionsOutput>;
  readonly recording: ReturnType<typeof createRecordingClient>;
}

/** 記録した応答の並びで P4 を 1 回呼ぶ */
async function runQuestionsFor(
  outputs: readonly unknown[],
  options: QuestionsRunOptions = {},
): Promise<QuestionsRun> {
  const recording = createRecordingClient(
    outputs.map((output) => ({ kind: "structured" as const, output, usage: undefined })),
  );
  const outcome = await runQuestions({
    source: SUPPLEMENT_SOURCE,
    openIssues: options.openIssues ?? SUPPLEMENT_ISSUES,
    remaining: options.remaining ?? 4,
    revision: 1,
    documents: SAMPLE_DOCUMENTS,
    gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    ...(options.onShapeRejected === undefined ? {} : { onShapeRejected: options.onShapeRejected }),
    ...(options.onCoverageRejected === undefined ? {} : { onCoverageRejected: options.onCoverageRejected }),
  });
  return { outcome, recording };
}

interface ScriptedCall {
  readonly output?: unknown;
  readonly usage?: LlmUsage | undefined;
  readonly failWith?: Error;
  readonly after?: () => void;
}

/** 誤り・時計の進みを含めて応答を台本で返す偽物（要求は記録する） */
function createScriptedClient(calls: readonly ScriptedCall[]): {
  readonly client: LlmClient;
  readonly structured: LlmStructuredRequest[];
} {
  const structured: LlmStructuredRequest[] = [];
  let index = 0;
  const client: LlmClient = {
    async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
      structured.push(request);
      const call = calls[index];
      index += 1;
      if (call === undefined) throw new Error("記録した応答が尽きました");
      if (call.failWith !== undefined) throw call.failWith;
      call.after?.();
      return { output: call.output as T, usage: call.usage };
    },
    async callWithTools(): Promise<LlmToolResponse> {
      throw new Error("道具付きの呼び出しは使わない");
    },
  };
  return { client, structured };
}

/** adapter の形の誤りの例外（Issue #1048 の試験で使う） */
const malformedStructuredError = (): Error => Object.assign(new Error("adapter の形の誤り"), { kind: "malformed" });

/** 時計を差し込める共通の口（締切の試験用。単価は共通の試験の口と同じ） */
function makeTimedGateway(client: LlmClient, deadline: number, now: () => number): CallGateway {
  return new CallGateway({
    client,
    budget: new JobBudget(10),
    rates: { inputPerToken: 0.000001, cachedInputPerToken: 0.0000005, outputPerToken: 0.000002 },
    now,
    deadline,
    maxAttempts: 1,
  });
}

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** 補わない走りの要求・結果・記録の指紋を測る（Issue #1044 の二点測定用） */
async function measureQuestionsRun(
  outputs: readonly unknown[],
  options: QuestionsRunOptions = {},
): Promise<{
  readonly requests: string;
  readonly outcome: string;
  readonly shapeRejections: string;
  readonly coverageRejections: string;
}> {
  const shapeRejections: ShapeRejection[] = [];
  const coverageRejections: QuestionCoverageRejection[] = [];
  const { outcome, recording } = await runQuestionsFor(outputs, {
    ...options,
    onShapeRejected: (rejection) => shapeRejections.push(rejection),
    onCoverageRejected: (rejection) => coverageRejections.push(rejection),
  });
  return {
    requests: sha256(recording.structured),
    outcome: sha256(outcome),
    shapeRejections: sha256(shapeRejections),
    coverageRejections: sha256(coverageRejections),
  };
}

/** 引用の誤りを含む、補う前の 2 回の応答（A1 の形） */
function quoteQuoteMainOutputs(): readonly unknown[] {
  return [
    {
      questions: [question({ id: "Q-1" }, "OI-1")],
      closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }],
    },
    {
      questions: [question({ id: "Q-1" }, "OI-1")],
      closedBySource: [
        { issueId: "OI-2", quote: "タスクを記録する", value: "記録する" },
        { issueId: "OI-3", quote: "依頼文に無い", value: "合計する" },
      ],
    },
  ];
}

describe("質問のコードの検査（04 §3 P4・§6 の 3）", () => {
  it("正しい質問の束は通る", () => {
    const problems = checkQuestionSet(
      OPEN_ISSUES.map((issue) => issue.id),
      [question({ id: "Q-1" }, "OI-1"), question({ id: "Q-2", recommended: { choiceId: "c2", reason: "短い" } }, "OI-2")],
    );
    expect(problems).toEqual([]);
  });

  it("選択肢が 1 つなら断る", () => {
    const problems = checkQuestionSet(["OI-1"], [question({ choices: choices("c1") })]);
    expect(problems.map((problem) => problem.code)).toContain("choices-count");
  });

  it("選択肢が 5 つなら断る", () => {
    const problems = checkQuestionSet(["OI-1"], [question({ choices: choices("c1", "c2", "c3", "c4", "c5") })]);
    expect(problems.map((problem) => problem.code)).toContain("choices-count");
  });

  it("選択肢はちょうど下限・上限なら通る（境目）", () => {
    const min = checkQuestionSet(["OI-1"], [question({ choices: choices("c1", "c2") })]);
    expect(min.map((problem) => problem.code)).not.toContain("choices-count");
    const max = checkQuestionSet(
      ["OI-1"],
      [question({ choices: choices("c1", "c2", "c3", "c4") })],
    );
    expect(max.map((problem) => problem.code)).not.toContain("choices-count");
    expect(PLAN_CHOICES_MIN).toBe(2);
    expect(AGENT_LIMITS.planChoices).toBe(4);
  });

  it("推奨が無ければ断る", () => {
    const problems = checkQuestionSet(["OI-1"], [question({ recommended: undefined })]);
    expect(problems.map((problem) => problem.code)).toContain("recommendation");
  });

  it("推奨が選択肢に無ければ断る", () => {
    const problems = checkQuestionSet(["OI-1"], [question({ recommended: { choiceId: "c9", reason: "理由" } })]);
    expect(problems.map((problem) => problem.code)).toContain("recommendation");
  });

  it("自由入力が無ければ断る", () => {
    const problems = checkQuestionSet(["OI-1"], [question({ allowFreeText: false })]);
    expect(problems.map((problem) => problem.code)).toContain("free-text");
  });

  it("同じ事項への 2 問は断る", () => {
    const problems = checkQuestionSet(["OI-1"], [question({ id: "Q-1" }, "OI-1"), question({ id: "Q-2" }, "OI-1")]);
    expect(problems.map((problem) => problem.code)).toContain("duplicate-issue");
  });

  it("未解決の事項に無い ID を指す問いは断る", () => {
    const problems = checkQuestionSet(["OI-1"], [question({}, "OI-9")]);
    expect(problems.map((problem) => problem.code)).toContain("issue-mapping");
  });

  it("問数が上限を超えたら断る", () => {
    const many = Array.from({ length: AGENT_LIMITS.planQuestions + 1 }, (_value, index) =>
      question({ id: `Q-${index}` }, `OI-${index}`),
    );
    const problems = checkQuestionSet(
      many.map((one) => one.openIssueId),
      many,
    );
    expect(problems.map((problem) => problem.code)).toContain("question-count");
  });
});

describe("P4 の形の確認", () => {
  it("正しい応答は固定でき、版（revision）をコードが付ける", () => {
    const checked = checkQuestionsOutput(
      {
        questions: [
          {
            id: "Q-1",
            openIssueId: "OI-1",
            text: "どちらにしますか",
            choices: [
              { id: "c1", text: "こちら" },
              { id: "c2", text: "あちら" },
            ],
            recommended: { choiceId: "c1", reason: "依頼に沿う" },
            allowFreeText: true,
          },
        ],
      },
      3,
      "タスクを記録する。",
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.questions[0]?.revision).toBe(3);
    // 一緒に閉じる一覧が無い問いは、空の配列として扱われる
    expect(alsoClosesOf(checked.value.questions[0] as PlanQuestion)).toEqual([]);
  });

  it("応答の中で質問 ID が重なると、形の確認で duplicate-question-id として断る（Issue #405）", () => {
    const item = (openIssueId: string) => ({
      id: "Q-1",
      openIssueId,
      text: "どちらにしますか",
      choices: [
        { id: "c1", text: "こちら" },
        { id: "c2", text: "あちら" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    });
    const checked = checkQuestionsOutput(
      { questions: [item("OI-1"), item("OI-2")] },
      1,
      "タスクを記録する。",
    );
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    // 重なりの欄は、添字つきの `questions[n].id`。分類は `duplicate-question-id`
    expect(checked.problems).toEqual([
      { field: "questions[1].id", code: "duplicate-question-id", message: "質問 ID が重複している" },
    ]);
  });

  it("質問 ID の重なりは、意味の検査（checkQuestionSet）では二重に数えない（Issue #405）", () => {
    const problems = checkQuestionSet(
      ["OI-1", "OI-2"],
      [question({ id: "Q-1" }, "OI-1"), question({ id: "Q-1" }, "OI-2")],
    );
    // 形の確認が `duplicate-question-id` を出すので、意味の検査は重なりを数えない
    expect(problems.map((problem) => problem.code)).not.toContain("duplicate-question-id");
  });
});

describe("P4 を 1 回呼ぶ（04 §3 P4）", () => {
  const VALID_OUTPUT = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI-1",
        text: "どちらにしますか",
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };

  it("正しい応答は通り、データは依頼文と未解決の事項だけ・JSON Schema が付く", async () => {
    const recording = createRecordingClient([{ kind: "structured", output: VALID_OUTPUT, usage: undefined }]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [OPEN_ISSUES[0] ?? { id: "OI-1", text: "x", critical: true, status: "open" }],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    const request = recording.structured[0];
    expect(request?.schemaName).toBe(QUESTIONS_SCHEMA_NAME);
    expect(request?.input).toContain("依頼文");
    expect(request?.input).toContain("未解決の事項");
    expect(request?.instructions).not.toContain("未解決の事項");
  });

  it("出力の上限は、自分の段（questions）の値になる（02 §1.5・Issue #399）", async () => {
    const recording = createRecordingClient([{ kind: "structured", output: VALID_OUTPUT, usage: undefined }]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [OPEN_ISSUES[0] ?? { id: "OI-1", text: "x", critical: true, status: "open" }],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    expect(recording.structured[0]?.maxOutputTokens).toBe(maxOutputTokensForEffort("high", "questions"));
  });

  it("意味の検査に合わない応答は unmet で断る", async () => {
    const bad = {
      questions: [
        {
          id: "Q-1",
          openIssueId: "OI-1",
          text: "どちらにしますか",
          choices: [{ id: "c1", text: "こちら" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([{ kind: "structured", output: bad, usage: undefined }]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [OPEN_ISSUES[0] ?? { id: "OI-1", text: "x", critical: true, status: "open" }],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("unmet");
    if (outcome.failure.kind !== "unmet") return;
    // 断る理由の分類（コード）が残る（Issue #397）
    expect(outcome.failure.problems.map((problem) => problem.code)).toContain("choices-count");
  });

  it("P4 に渡すデータに、残りの問数が入り、答えの出た事項が入らない", async () => {
    const recording = createRecordingClient([{ kind: "structured", output: VALID_OUTPUT, usage: undefined }]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [
        { id: "OI-3", text: "重大でない事項", critical: false, status: "open" },
        { id: "OI-1", text: "重大な事項", critical: true, status: "open" },
        { id: "OI-2", text: "答えの出た事項", critical: true, status: "resolved" },
      ],
      // 残り 1 問（開いている 2 件が収まらない）——重大な事項への問いだけでよい設定
      remaining: 1,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    const request = recording.structured[0];
    // 残りの問数がデータに入る
    expect(request?.input).toContain('<data name="残りの問数">\n1\n</data>');
    // 答えの出た事項はデータに入らない
    expect(request?.input).not.toContain("OI-2");
    expect(request?.input).not.toContain("答えの出た事項");
    // 重大なものを先に並べる
    expect(request?.input.indexOf("OI-1")).toBeLessThan(request?.input.indexOf("OI-3") ?? -1);
  });

  it("残りの問数が足りるのに重大な事項への問いが欠けた応答は、やり直しになる", async () => {
    // 2 件が残り 4 に収まるので、重大な OI-1 と重大でない OI-2 の両方を覆う必要がある
    const covering = { questions: [question({ id: "Q-1", alsoCloses: ["OI-2"] }, "OI-1")] };
    const missingCritical = { questions: [question({ id: "Q-2" }, "OI-2")] };
    const recording = createRecordingClient([
      { kind: "structured", output: missingCritical, usage: undefined },
      { kind: "structured", output: covering, usage: undefined },
    ]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [...OPEN_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    // 1 回目（重大な事項 OI-1 の問いが無い）でやり直し、2 回目の応答を使う
    expect(recording.structured).toHaveLength(2);
  });

  it("重大な事項への問いが欠けた応答が 2 回続くと段の失敗になる", async () => {
    const missingCritical = { questions: [question({ id: "Q-2" }, "OI-2")] };
    const recording = createRecordingClient([
      { kind: "structured", output: missingCritical, usage: undefined },
      { kind: "structured", output: missingCritical, usage: undefined },
    ]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [...OPEN_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
  });

  it("開いている事項があるのに問いが 0 問の応答も、やり直しになる", async () => {
    // 2 件が残り 4 に収まるので、両方を覆う問いを出す必要がある
    const covering = { questions: [question({ id: "Q-1", alsoCloses: ["OI-2"] }, "OI-1")] };
    const recording = createRecordingClient([
      { kind: "structured", output: { questions: [] }, usage: undefined },
      { kind: "structured", output: covering, usage: undefined },
    ]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [...OPEN_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    expect(recording.structured).toHaveLength(2);
  });

  it("問いが残りの問数を超えたら、重大なものを残して切られる", async () => {
    const issues: readonly PlanOpenIssue[] = [
      { id: "OI-1", text: "重大", critical: true, status: "open" },
      { id: "OI-2", text: "重大でない", critical: false, status: "open" },
      { id: "OI-3", text: "重大でない 2", critical: false, status: "open" },
    ];
    const output = {
      questions: [
        question({ id: "Q-2" }, "OI-2"),
        question({ id: "Q-1" }, "OI-1"),
        question({ id: "Q-3" }, "OI-3"),
      ],
    };
    const recording = createRecordingClient([{ kind: "structured", output, usage: undefined }]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: issues,
      remaining: 1,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // 残り 1 問なので、重大な事項（OI-1）の問いだけが残る（順に切るだけでやり直しはしない）
    expect(outcome.value.questions.map((one) => one.id)).toEqual(["Q-1"]);
    expect(recording.structured).toHaveLength(1);
  });
});

// ── 一緒に閉じる事項（alsoCloses）と、依頼文で閉じる事項（closedBySource）（Issue #370）──

describe("一緒に閉じる事項の一覧（alsoCloses。04 §3 P4・Issue #370）", () => {
  it("一緒に閉じる一覧を持つ問いは受け付けられ、問数には問いの数だけが数えられる", () => {
    const many = Array.from({ length: AGENT_LIMITS.planQuestions }, (_value, index) =>
      question({ id: `Q-${index}`, alsoCloses: [`OI-${index}-a`] }, `OI-${index}`),
    );
    const openIds = many.flatMap((one) => [one.openIssueId, ...alsoClosesOf(one)]);
    const problems = checkQuestionSet(openIds, many);
    // 一緒に閉じる事項は問数に数えない（問いは上限ちょうどの 10 問）
    expect(problems.map((problem) => problem.code)).not.toContain("question-count");
    expect(problems).toEqual([]);
  });

  it("一緒に閉じる一覧が無い質問の型は、空の配列として扱われる", () => {
    expect(alsoClosesOf(question())).toEqual([]);
    expect(alsoClosesOf(question({ alsoCloses: ["OI-2"] }))).toEqual(["OI-2"]);
  });

  it("問いが閉じるすべての ID で切り捨ての重大さを見る（主が重大でなくても、一緒に閉じる事項が重大なら残す）", () => {
    const openIssues: readonly PlanOpenIssue[] = [
      { id: "OI-1", text: "重大でない主", critical: false, status: "open" },
      { id: "OI-2", text: "重大な同義", critical: true, status: "open" },
      { id: "OI-3", text: "重大でない 2", critical: false, status: "open" },
    ];
    const grouped = question({ id: "Q-a", alsoCloses: ["OI-2"] }, "OI-1");
    const other = question({ id: "Q-b" }, "OI-3");
    // 残り 1 問の境界：主は重大でないが、一緒に閉じる事項が重大な Q-a が残る
    const trimmed = trimQuestionsToRemaining([other, grouped], openIssues, 1);
    expect(trimmed.map((one) => one.id)).toEqual(["Q-a"]);
    // 残り 2 問なら両方残る
    expect(trimQuestionsToRemaining([other, grouped], openIssues, 2)).toHaveLength(2);
  });
});

describe("問いと事項のつながりの検査（切り捨ての前。04 §3 P4・Issue #370）", () => {
  const CLOSED: readonly PlanSourceClosure[] = [
    { issueId: "OI-9", quote: "タスクを記録する", value: "記録する" },
  ];

  it("正しいつながりは通る", () => {
    expect(checkQuestionLinks(["OI-1", "OI-2"], [question({ alsoCloses: ["OI-2"] }, "OI-1")])).toEqual([]);
    expect(checkQuestionLinks(["OI-1", "OI-9"], [], CLOSED)).toEqual([]);
  });

  it("無い事項の ID は形の誤りになる", () => {
    expect(checkQuestionLinks(["OI-1"], [question({ alsoCloses: ["OI-9"] })])).not.toEqual([]);
    expect(checkQuestionLinks(["OI-1"], [question({}, "OI-9")])).not.toEqual([]);
  });

  it("すでに閉じた事項（依頼文で閉じる）の ID は形の誤りになる", () => {
    const problems = checkQuestionLinks(
      ["OI-1", "OI-9"],
      [question({ alsoCloses: ["OI-9"] }, "OI-1")],
      CLOSED,
    );
    expect(problems.map((problem) => problem.code)).toContain("also-closes");
  });

  it("同じ一覧の中の重なりは形の誤りになる", () => {
    const problems = checkQuestionLinks(["OI-1", "OI-2"], [question({ alsoCloses: ["OI-2", "OI-2"] }, "OI-1")]);
    expect(problems.map((problem) => problem.code)).toContain("also-closes");
  });

  it("主の ID の再掲は形の誤りになる", () => {
    const problems = checkQuestionLinks(["OI-1"], [question({ alsoCloses: ["OI-1"] }, "OI-1")]);
    expect(problems.map((problem) => problem.code)).toContain("also-closes");
  });

  it("2 か所以上に出る事項は形の誤りになる", () => {
    const problems = checkQuestionLinks(
      ["OI-1", "OI-2"],
      [question({ id: "Q-1", alsoCloses: ["OI-2"] }, "OI-1"), question({ id: "Q-2" }, "OI-2")],
    );
    expect(problems.map((problem) => problem.code)).toContain("duplicate-issue");
  });
});

describe("重大な事項の取りこぼしと、依頼文で閉じる事項（04 §3 P4・Issue #370）", () => {
  const CRITICAL: readonly PlanOpenIssue[] = [
    { id: "OI-1", text: "重大 1", critical: true, status: "open" },
    { id: "OI-2", text: "重大 2", critical: true, status: "open" },
  ];

  it("重大な事項を、問い・一緒に閉じる一覧・依頼文で閉じる一覧のどれかで閉じていれば、取りこぼしにならない", () => {
    // 1 問で 2 件を閉じる（主 + 一緒に閉じる）
    expect(
      checkQuestionCoverage(CRITICAL, 2, [question({ id: "Q-1", alsoCloses: ["OI-2"] }, "OI-1")]),
    ).toEqual([]);
    // 依頼文で閉じる一覧で閉じる（問いは 0 問でもよい）
    const closed: readonly PlanSourceClosure[] = [
      { issueId: "OI-1", quote: "タスクを記録する", value: "記録する" },
      { issueId: "OI-2", quote: "件数を合計する", value: "合計する" },
    ];
    expect(checkQuestionCoverage(CRITICAL, 4, [], closed)).toEqual([]);
    // どれでも閉じていない重大な事項があれば、取りこぼしになる
    expect(checkQuestionCoverage(CRITICAL, 4, [question({ id: "Q-1" }, "OI-1")])).not.toEqual([]);
    // 依頼文で閉じる一覧に無いのに 0 問なら、取りこぼしになる
    expect(checkQuestionCoverage(CRITICAL, 4, [])).not.toEqual([]);
  });
});

// ── 開いている事項が残りの問数に収まるときは全部を覆わせる（Issue #419）──

describe("残りの問数に収まる事項は全部覆わせる（04 §3 P4・Issue #419）", () => {
  const MIX: readonly PlanOpenIssue[] = [
    { id: "OI-1", text: "重大", critical: true, status: "open" },
    { id: "OI-2", text: "重大でない 1", critical: false, status: "open" },
    { id: "OI-3", text: "重大でない 2", critical: false, status: "open" },
  ];

  it("3 件が残り 5 に収まるなら、重大でない事項を聞かない応答は覆いの誤りになる", () => {
    const problems = checkQuestionCoverage(MIX, 5, [question({ id: "Q-1" }, "OI-1")]);
    expect(problems.map((problem) => problem.code)).toContain("question-coverage");
  });

  it("収まるなら、一緒に閉じる事項（alsoCloses）で覆えば通る", () => {
    const problems = checkQuestionCoverage(MIX, 5, [
      question({ id: "Q-1", alsoCloses: ["OI-2", "OI-3"] }, "OI-1"),
    ]);
    expect(problems).toEqual([]);
  });

  it("収まらない（残り 2）なら、重大な事項だけでよい", () => {
    expect(checkQuestionCoverage(MIX, 2, [question({ id: "Q-1" }, "OI-1")])).toEqual([]);
    // 重大な事項が収まるのに覆われていなければ、今までどおり誤りになる
    expect(checkQuestionCoverage(MIX, 2, [question({ id: "Q-2" }, "OI-2")])).not.toEqual([]);
  });

  it("依頼文で閉じた事項を除いた数で判定する（依頼文で閉じた分は聞かなくてよい）", () => {
    const closed: readonly PlanSourceClosure[] = [
      { issueId: "OI-2", quote: "タスクを記録する", value: "記録する" },
      { issueId: "OI-3", quote: "件数を合計する", value: "合計する" },
    ];
    // 依頼文で 2 件閉じれば、残りは重大な 1 件だけ——問い 1 問で収まる
    expect(checkQuestionCoverage(MIX, 5, [question({ id: "Q-1" }, "OI-1")], closed)).toEqual([]);
  });

  it("覆いの誤りは 1 回だけやり直し、2 回続けば段の失敗になる", async () => {
    const asking = { questions: [question({ id: "Q-1" }, "OI-1")] };
    const recording = createRecordingClient([
      { kind: "structured", output: asking, usage: undefined },
      { kind: "structured", output: asking, usage: undefined },
    ]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [...MIX],
      remaining: 5,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.problems.map((problem) => problem.code)).toContain("question-coverage");
    expect(recording.structured).toHaveLength(2);
  });

  it("収まるなら、全部を覆う応答は通る（やり直しは走らない）", async () => {
    const output = { questions: [question({ id: "Q-1", alsoCloses: ["OI-2", "OI-3"] }, "OI-1")] };
    const recording = createRecordingClient([{ kind: "structured", output, usage: undefined }]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [...MIX],
      remaining: 5,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    expect(recording.structured).toHaveLength(1);
  });
});

describe("依頼文で閉じる事項の引用（04 §3 P4・Issue #370）", () => {
  const ISSUE: PlanOpenIssue = { id: "OI-1", text: "誰の分を数えるか", critical: true, status: "open" };

  async function runWith(first: unknown, second: unknown) {
    const recording = createRecordingClient([
      { kind: "structured", output: first, usage: undefined },
      { kind: "structured", output: second, usage: undefined },
    ]);
    const outcome = await runQuestions({
      source: "タスクを記録する。件数を合計する。",
      openIssues: [ISSUE],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    return { outcome, recording };
  }

  it("依頼文に無い引用で閉じた応答は、やり直しになる", async () => {
    const bad = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "依頼文に無い", value: "記録する" }],
    };
    const good = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "タスクを記録する", value: "記録する" }],
    };
    const { outcome, recording } = await runWith(bad, good);
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.closedBySource).toEqual([
      { issueId: "OI-1", quote: "タスクを記録する", value: "記録する" },
    ]);
  });

  it("空の引用で閉じた応答は、やり直しになる", async () => {
    const bad = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "", value: "記録する" }],
    };
    const good = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "件数を合計する", value: "合計する" }],
    };
    const { outcome, recording } = await runWith(bad, good);
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(true);
  });

  it("逐語でない引用は、置き換え（source-closure-quote）と空白の差（source-closure-quote-whitespace）に分けて断り、どちらも受理しない", () => {
    const source = "タスクを記録する。件数を合計する。";
    const item = (quote: string) => ({ issueId: "OI-1", quote, value: "記録する" });

    // 依頼文にそのまま含まれない（置き換え）
    const missing = checkQuestionsOutput({ questions: [], closedBySource: [item("タスクを登録する。")] }, 1, source);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.problems.map((problem) => problem.code)).toEqual(["source-closure-quote"]);

    // 空白の差だけ
    const spaced = checkQuestionsOutput({ questions: [], closedBySource: [item("タスクを 記録する。")] }, 1, source);
    expect(spaced.ok).toBe(false);
    if (spaced.ok) return;
    expect(spaced.problems.map((problem) => problem.code)).toEqual(["source-closure-quote-whitespace"]);

    // 空白だけの引用は、空白差の一致にしない（source-closure-quote）
    const blank = checkQuestionsOutput({ questions: [], closedBySource: [item("   ")] }, 1, source);
    expect(blank.ok).toBe(false);
    if (blank.ok) return;
    expect(blank.problems.map((problem) => problem.code)).toEqual(["source-closure-quote"]);

    // 空文字は今までどおり shape
    const empty = checkQuestionsOutput({ questions: [], closedBySource: [item("")] }, 1, source);
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.problems.map((problem) => problem.code)).toEqual(["shape"]);
  });

  it("逐語でない引用の問題に、引用の値が入らない", () => {
    const source = "タスクを記録する。件数を合計する。";
    const mark = "MARK_QUOTE_JJJ";
    const checked = checkQuestionsOutput(
      { questions: [], closedBySource: [{ issueId: "OI-1", quote: `${mark}する`, value: "記録する" }] },
      1,
      source,
    );
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    // 問題（欄の名前・分類・文）のどこにも、引用の値が入らない
    expect(JSON.stringify(checked.problems)).not.toContain(mark);
    expect(checked.problems.map((problem) => problem.code)).toEqual(["source-closure-quote"]);
  });

  it("依頼文に無い引用は source-closure-quote で、やり直しになる", async () => {
    const bad = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "依頼文に無い", value: "記録する" }],
    };
    const good = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "タスクを記録する", value: "記録する" }],
    };
    const { outcome, recording } = await runWith(bad, good);
    // 逐語の受理の条件は変えない——やり直しになり、2 回目で通る
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(true);
  });

  it("空白の差だけの引用も、今までどおりやり直しになる", async () => {
    const bad = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "タスクを 記録する", value: "記録する" }],
    };
    const good = {
      questions: [],
      closedBySource: [{ issueId: "OI-1", quote: "タスクを記録する", value: "記録する" }],
    };
    const { outcome, recording } = await runWith(bad, good);
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(true);
  });

  it("規則の文に、逐語で引用できない事項は依頼文による解決に含めないことと、許可の表に当てはまる事項はコードが既定で閉じることがある", () => {
    const text = QUESTIONS_RULES.join("\n");
    expect(text).toContain("逐語で引用できない");
    expect(text).toContain("依頼文で閉じる事項");
    expect(text).toContain("許可の表");
    expect(text).toContain("既定で閉じる");
  });

  it("規則の 3 文目が、収まるなら重大でない事項も聞く（か一緒に閉じる）ことと、収まらなければ重大を先にすることを書く", () => {
    const rule = QUESTIONS_RULES[2] ?? "";
    expect(rule).toContain("全部収まる");
    expect(rule).toContain("重大でない事項も聞く");
    expect(rule).toContain("収まらない");
  });
});

// ── 断る問題の path と message に、事項 ID・選択肢 ID の値を埋めない（§1・P4・Issue #445）──

describe("断る問題の path と message に、事項 ID・選択肢 ID の値を埋めない（§1・P4・Issue #445）", () => {
  const mark = "MARKER445";

  /** 問題の全欄を 1 つの文字列に直列化する（目印の有無を見るため） */
  const text = (problems: readonly { readonly code: string; readonly path: string; readonly message: string }[]): string =>
    problems.map((problem) => `${problem.code} ${problem.path} ${problem.message}`).join("\n");

  it("checkQuestionSet の各検査で、事項 ID・選択肢 ID の値を埋めない", () => {
    const mapping = checkQuestionSet(["OI-1"], [question({ openIssueId: `OI-${mark}` })]);
    const duplicate = checkQuestionSet(
      [`OI-${mark}`],
      [question({ id: "Q-1", openIssueId: `OI-${mark}` }), question({ id: "Q-2", openIssueId: `OI-${mark}` })],
    );
    const recommended = checkQuestionSet(
      [`OI-${mark}`],
      [question({ openIssueId: `OI-${mark}`, recommended: { choiceId: `c-${mark}`, reason: "理由" } })],
    );
    const duplicatedChoice = checkQuestionSet(
      [`OI-${mark}`],
      [question({ openIssueId: `OI-${mark}`, choices: choices(`c-${mark}`, `c-${mark}`) })],
    );
    expect(mapping.map((problem) => problem.code)).toContain("issue-mapping");
    expect(duplicate.map((problem) => problem.code)).toContain("duplicate-issue");
    expect(recommended.map((problem) => problem.code)).toContain("recommendation");
    expect(duplicatedChoice.map((problem) => problem.code)).toContain("shape");
    for (const problems of [mapping, duplicate, recommended, duplicatedChoice]) {
      expect(problems.length).toBeGreaterThan(0);
      expect(text(problems)).not.toContain(mark);
    }
  });

  it("checkQuestionLinks が出す全部の code に、目印の例があり、値を埋めない", () => {
    const closed: readonly PlanSourceClosure[] = [
      { issueId: `OI-${mark}`, quote: "タスクを記録する", value: "記録する" },
    ];
    // 未解決の事項に無い（依頼文で閉じる一覧にも無い）
    const sourceClosure = checkQuestionLinks(["OI-1"], [], closed);
    // 依頼文で閉じる一覧の中で重なる（同じ事項を 2 回）
    const sourceClosureDuplicate = checkQuestionLinks(
      [`OI-${mark}`],
      [],
      [
        { issueId: `OI-${mark}`, quote: "タスクを記録する", value: "記録する" },
        { issueId: `OI-${mark}`, quote: "件数を合計する", value: "合計する" },
      ],
    );
    // 依頼文で閉じる事項と同じ
    const alsoCloses = checkQuestionLinks(
      ["OI-1", `OI-${mark}`],
      [question({ id: "Q-1", openIssueId: "OI-1", alsoCloses: [`OI-${mark}`] })],
      closed,
    );
    // 一緒に閉じる一覧の中で重なる（同じ事項を 2 回）／主の事項を一緒に閉じる一覧に書き直す
    const alsoClosesDuplicate = checkQuestionLinks(
      ["OI-1", `OI-${mark}`],
      [question({ id: "Q-1", openIssueId: "OI-1", alsoCloses: [`OI-${mark}`, `OI-${mark}`] })],
    );
    const alsoClosesMain = checkQuestionLinks(
      [`OI-${mark}`],
      [question({ id: "Q-1", openIssueId: `OI-${mark}`, alsoCloses: [`OI-${mark}`] })],
    );
    // 問いの主の事項が、未解決の事項に無い
    const issueMapping = checkQuestionLinks(["OI-1"], [question({ openIssueId: `OI-${mark}` })]);
    // 主の事項が、別の問いの一緒に閉じる一覧にも載る（個々の一覧では重複しない）
    const duplicate = checkQuestionLinks(
      ["OI-1", `OI-${mark}`],
      [
        question({ id: "Q-1", openIssueId: "OI-1", alsoCloses: [`OI-${mark}`] }),
        question({ id: "Q-2", openIssueId: `OI-${mark}` }),
      ],
    );
    expect(sourceClosure.map((problem) => problem.code)).toContain("source-closure");
    expect(sourceClosureDuplicate.map((problem) => problem.code)).toContain("source-closure");
    expect(alsoCloses.map((problem) => problem.code)).toContain("also-closes");
    expect(alsoClosesDuplicate.map((problem) => problem.code)).toContain("also-closes");
    expect(alsoClosesMain.map((problem) => problem.code)).toContain("also-closes");
    expect(issueMapping.map((problem) => problem.code)).toContain("issue-mapping");
    expect(duplicate.map((problem) => problem.code)).toContain("duplicate-issue");
    for (const problems of [
      sourceClosure,
      sourceClosureDuplicate,
      alsoCloses,
      alsoClosesDuplicate,
      alsoClosesMain,
      issueMapping,
      duplicate,
    ]) {
      expect(problems.length).toBeGreaterThan(0);
      expect(text(problems)).not.toContain(mark);
    }
  });
});

// ── Issue #957：網羅の検査に落ちた試行の中身（覆われなかった ID と件数）を残す ────────────

describe("Plan の停止の記録（網羅の中身。Issue #957）", () => {
  const MIX: readonly PlanOpenIssue[] = [
    { id: "OI-1", text: "重大", critical: true, status: "open" },
    { id: "OI-2", text: "重大でない 1", critical: false, status: "open" },
    { id: "OI-3", text: "重大でない 2", critical: false, status: "open" },
  ];

  it("一部が欠けた例は、覆われなかった ID の集合と件数を返す（別の対象の似た文の事項を覆われた側に数えない）", () => {
    // 3 件とも同じ文（似た文）だが、覆いは ID の所属だけで決まる。OI-1 を問い、OI-2 を一緒に閉じる。
    const issues: readonly PlanOpenIssue[] = [
      { id: "OI-1", text: "対象は誰か", critical: true, status: "open" },
      { id: "OI-2", text: "対象は誰か", critical: false, status: "open" },
      { id: "OI-3", text: "対象は誰か", critical: false, status: "open" },
    ];
    const detail = questionCoverageDetail(issues, 5, [
      question({ id: "Q-1", openIssueId: "OI-1", alsoCloses: ["OI-2"] }),
    ]);
    expect(detail.uncoveredIds).toEqual(["OI-3"]);
    expect(detail.openIssues).toBe(3);
    expect(detail.critical).toBe(1);
    expect(detail.questions).toBe(1);
    expect(detail.alsoCloses).toBe(1);
    expect(detail.closedBySource).toBe(0);
    expect(detail.remaining).toBe(5);
    // 検査も同じ 1 件だけを覆いの誤りとして数える（記録と判定がずれない）
    expect(
      checkQuestionCoverage(issues, 5, [question({ id: "Q-1", openIssueId: "OI-1", alsoCloses: ["OI-2"] })]),
    ).toHaveLength(1);
  });

  it("0 問の例は、覆われなかった ID に開いている事項を全部載せ、問い 0 を区別できる", () => {
    const detail = questionCoverageDetail(MIX, 5, []);
    expect(detail.uncoveredIds).toEqual(["OI-1", "OI-2", "OI-3"]);
    expect(detail.questions).toBe(0);
    expect(detail.openIssues).toBe(3);
    expect(detail.critical).toBe(1);
    expect(detail.alsoCloses).toBe(0);
  });

  it("一緒に閉じる事項で覆った例は、その ID を覆われた側に数え、覆われなかった ID だけを残す", () => {
    const detail = questionCoverageDetail(MIX, 5, [
      question({ id: "Q-1", openIssueId: "OI-1", alsoCloses: ["OI-2", "OI-3"] }),
    ]);
    expect(detail.uncoveredIds).toEqual([]);
    expect(detail.alsoCloses).toBe(2);
  });

  it("依頼文で閉じた事項は覆われた側に数え、依頼文で閉じた件数も残す", () => {
    const closed: readonly PlanSourceClosure[] = [{ issueId: "OI-2", quote: "タスクを記録する", value: "記録する" }];
    const detail = questionCoverageDetail(MIX, 5, [question({ id: "Q-1" }, "OI-1")], closed);
    expect(detail.uncoveredIds).toEqual(["OI-3"]);
    expect(detail.closedBySource).toBe(1);
  });

  it("網羅の検査に落ちた試行ごとに、試行の番号つきで onCoverageRejected が中身を渡す（要求・結果は変えない）", async () => {
    const records: QuestionCoverageRejection[] = [];
    const asking = { questions: [question({ id: "Q-1" }, "OI-1")] };
    const recording = createRecordingClient([
      { kind: "structured", output: asking, usage: undefined },
      { kind: "structured", output: asking, usage: undefined },
    ]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [...MIX],
      remaining: 5,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      onCoverageRejected: (rejection) => records.push(rejection),
    });
    expect(outcome.ok).toBe(false);
    // 2 回とも同じ応答なので、2 回とも覆われなかった OI-2・OI-3 を残す
    expect(records.map((record) => record.attempt)).toEqual([1, 2]);
    expect(records.map((record) => record.uncoveredIds)).toEqual([
      ["OI-2", "OI-3"],
      ["OI-2", "OI-3"],
    ]);
    // 形のやり直しの回数・結果は今までどおり（2 回で malformed）
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
  });

  it("形の検査に落ちた応答を、既存の口へそのまま渡す（口の有無で結果が変わらない。Issue #957）", async () => {
    const asking = { questions: [question({ id: "Q-1" }, "OI-1")] };
    const attempts: number[] = [];
    const recording = createRecordingClient([
      { kind: "structured", output: asking, usage: undefined },
      { kind: "structured", output: asking, usage: undefined },
    ]);
    const outcome = await runQuestions({
      source: "タスクを記録する。",
      openIssues: [...MIX],
      remaining: 5,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
      onShapeRejected: (rejection) => attempts.push(rejection.attempt),
    });
    expect(attempts).toEqual([1, 2]);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
  });
});

// ── Issue #1044：引用の誤りで 2 回落ちたとき、取れなかった事項だけを質問に回す ──────────

describe("引用の誤りで 2 回落ちたとき、取れなかった事項だけを質問に回す（Issue #1044）", () => {
  it("引用 → 引用：引用の誤りを外して残し、覆われていない事項だけを質問に回して通る", async () => {
    const { outcome, recording } = await runQuestionsFor([
      ...quoteQuoteMainOutputs(),
      { questions: [question({ id: "Q-1", text: "補った問い" }, "OI-3")] },
    ]);
    expect(outcome.ok).toBe(true);
    expect(recording.structured).toHaveLength(3);
    if (!outcome.ok) return;
    expect(outcome.value.closedBySource).toEqual([
      { issueId: "OI-2", quote: "タスクを記録する", value: "記録する" },
    ]);
    expect(outcome.value.questions).toEqual([
      { ...question({ id: "Q-1" }, "OI-1"), alsoCloses: [] },
      { ...question({ id: "Q1-1", text: "補った問い" }, "OI-3"), alsoCloses: [] },
    ]);
  });

  it("引用 → 網羅：1 回目が引用・2 回目が網羅の誤りでも、引用の誤りを手掛かりに補って通る", async () => {
    const { outcome, recording } = await runQuestionsFor([
      {
        questions: [question({ id: "Q-1" }, "OI-1")],
        closedBySource: [{ issueId: "OI-3", quote: "依頼文に無い", value: "合計する" }],
      },
      { questions: [question({ id: "Q-1" }, "OI-1")] },
      { questions: [question({ id: "Q-2", alsoCloses: ["OI-3"] }, "OI-2")] },
    ]);
    expect(outcome.ok).toBe(true);
    expect(recording.structured).toHaveLength(3);
    if (!outcome.ok) return;
    expect(outcome.value.closedBySource).toEqual([]);
    expect(outcome.value.questions).toEqual([
      { ...question({ id: "Q-1" }, "OI-1"), alsoCloses: [] },
      { ...question({ id: "Q1-1", alsoCloses: ["OI-3"] }, "OI-2") },
    ]);
  });

  it("網羅 → 引用：1 回目が網羅・2 回目が引用の誤りでも、逐語の閉鎖を残して補って通る", async () => {
    const { outcome, recording } = await runQuestionsFor([
      { questions: [question({ id: "Q-1" }, "OI-1")] },
      {
        questions: [question({ id: "Q-1" }, "OI-1")],
        closedBySource: [
          { issueId: "OI-2", quote: "タスクを記録する", value: "記録する" },
          { issueId: "OI-3", quote: "依頼文に無い", value: "合計する" },
        ],
      },
      { questions: [question({ id: "Q-3" }, "OI-3")] },
    ]);
    expect(outcome.ok).toBe(true);
    expect(recording.structured).toHaveLength(3);
    if (!outcome.ok) return;
    expect(outcome.value.closedBySource).toEqual([
      { issueId: "OI-2", quote: "タスクを記録する", value: "記録する" },
    ]);
    expect(outcome.value.questions).toEqual([
      { ...question({ id: "Q-1" }, "OI-1"), alsoCloses: [] },
      { ...question({ id: "Q1-1" }, "OI-3"), alsoCloses: [] },
    ]);
  });

  it("補う呼び出しの要求：未解決の事項は覆われていないものだけ、残りの問数は引いた数、schema は別名で依頼文で閉じる欄を持たず、rules は 2 要素を除いた並び", async () => {
    const { outcome, recording } = await runQuestionsFor([
      ...quoteQuoteMainOutputs(),
      { questions: [question({ id: "Q-1", text: "補った問い" }, "OI-3")] },
    ]);
    expect(outcome.ok).toBe(true);
    const first = recording.structured[0];
    const supplement = recording.structured[2];
    expect(first?.schemaName).toBe(QUESTIONS_SCHEMA_NAME);
    expect(supplement?.schemaName).not.toBe(QUESTIONS_SCHEMA_NAME);
    expect(supplement?.schemaName).toBe("plan-questions-supplement");
    expect(STAGE_ENVELOPE_ENTRIES.every((entry) => entry.stage !== supplement?.schemaName)).toBe(true);
    const schema = supplement?.schema as {
      readonly required: readonly string[];
      readonly properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(["questions"]);
    expect(Object.keys(schema.properties)).toEqual(["questions"]);
    expect(schema.properties).not.toHaveProperty("closedBySource");
    expect(schema.properties["questions"]).toEqual(QUESTIONS_SCHEMA.properties.questions);
    expect(supplement?.rules).toEqual(QUESTIONS_RULES.filter((rule) => !rule.includes("closedBySource")));
    expect(supplement?.rules).toHaveLength(QUESTIONS_RULES.length - 2);
    expect(supplement?.rules?.at(-1)).toContain("許可の表");
    expect(supplement?.maxOutputTokens).toBe(maxOutputTokensForEffort("high", "questions"));
    const input = supplement?.input ?? "";
    expect(input.match(/<data name="[^"]+">/g)).toEqual([
      '<data name="依頼文">',
      '<data name="残りの問数">',
      '<data name="未解決の事項">',
    ]);
    expect(input).toContain('<data name="残りの問数">\n3\n</data>');
    expect(input).toContain('"id": "OI-3"');
    expect(input).not.toContain("OI-1");
    expect(input).not.toContain("OI-2");
  });

  it("補った問いの ID が残した問いと重なる応答でも、合わせた結果の ID は一意になる", async () => {
    const { outcome } = await runQuestionsFor([
      ...quoteQuoteMainOutputs(),
      { questions: [question({ id: "Q-1", text: "補った問い" }, "OI-3")] },
    ]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const ids = outcome.value.questions.map((one) => one.id);
    expect(ids).toEqual(["Q-1", "Q1-1"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("網羅 → 網羅：引用の誤りが無いので補う呼び出しを行わず、今の失敗のまま止まる", async () => {
    const { outcome, recording } = await runQuestionsFor([
      { questions: [question({ id: "Q-1" }, "OI-1")] },
      { questions: [question({ id: "Q-1" }, "OI-1")] },
    ]);
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(outcome.failure.problems.map((problem) => problem.code)).toContain("question-coverage");
  });

  it("引用の誤りに存在しない事項が混ざる応答は、補わず今の失敗のまま止まる", async () => {
    const { outcome, recording } = await runQuestionsFor([
      { questions: [], closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }] },
      {
        questions: [question({ id: "Q-1" }, "OI-1"), question({ id: "Q-9" }, "OI-9")],
        closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }],
      },
    ]);
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
  });

  it("引用の誤りに選択肢の数の誤りが混ざる応答は、補わず今の失敗のまま止まる", async () => {
    const { outcome, recording } = await runQuestionsFor([
      { questions: [], closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }] },
      {
        questions: [question({ id: "Q-1", choices: choices("c1") }, "OI-1")],
        closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }],
      },
    ]);
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
  });

  it("残した問いで残りの問数を使い切っている応答は、補わず今の失敗のまま止まる", async () => {
    const issues: readonly PlanOpenIssue[] = [
      { id: "OI-1", text: "重大 1", critical: true, status: "open" },
      { id: "OI-2", text: "重大 2", critical: true, status: "open" },
      { id: "OI-3", text: "重大でない", critical: false, status: "open" },
    ];
    const { outcome, recording } = await runQuestionsFor(
      [
        { questions: [], closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }] },
        {
          questions: [question({ id: "Q-1" }, "OI-1"), question({ id: "Q-2" }, "OI-3")],
          closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }],
        },
      ],
      { openIssues: issues, remaining: 2 },
    );
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
  });

  it("引用の誤りを外すと覆われていない事項が 0 件になる応答は、補わず今の失敗のまま止まる", async () => {
    const issues: readonly PlanOpenIssue[] = [
      { id: "OI-1", text: "重大な事項", critical: true, status: "open" },
    ];
    const { outcome, recording } = await runQuestionsFor(
      [
        { questions: [], closedBySource: [{ issueId: "OI-1", quote: "依頼文に無い", value: "記録する" }] },
        {
          questions: [question({ id: "Q-1" }, "OI-1")],
          closedBySource: [{ issueId: "OI-1", quote: "依頼文に無い", value: "記録する" }],
        },
      ],
      { openIssues: issues, remaining: 4 },
    );
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
  });

  it("1 回目が引用の誤り、2 回目が adapter の形の誤りなら、補わず今の失敗のまま止まる", async () => {
    const malformed = Object.assign(new Error("adapter の形の誤り"), { kind: "malformed" });
    const scripted = createScriptedClient([
      {
        output: { questions: [], closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }] },
        usage: undefined,
      },
      { failWith: malformed },
    ]);
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: [...SUPPLEMENT_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(scripted.client, { maxAttempts: 1 }),
    });
    expect(scripted.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(1);
    expect(outcome.failure.problems).toEqual([]);
  });

  it("補う呼び出しが検査に 2 回落ちたら補う前の失敗で止まり、落ちは番号 3・4 で 2 つの口へ届く", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const coverageRejections: QuestionCoverageRejection[] = [];
    const { outcome, recording } = await runQuestionsFor(
      [...quoteQuoteMainOutputs(), { questions: [] }, { questions: [] }],
      {
        onShapeRejected: (rejection) => shapeRejections.push(rejection),
        onCoverageRejected: (rejection) => coverageRejections.push(rejection),
      },
    );
    expect(recording.structured).toHaveLength(4);
    expect(outcome).toEqual({
      ok: false,
      failure: {
        kind: "malformed",
        attempts: 2,
        problems: [
          {
            field: "closedBySource[1].quote",
            code: "source-closure-quote",
            message: "引用が依頼文にそのまま（逐語で）含まれていない",
          },
        ],
      },
    });
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1, 2, 3, 4]);
    expect(coverageRejections.map((rejection) => rejection.attempt)).toEqual([3, 4]);
    expect(coverageRejections.map((rejection) => rejection.uncoveredIds)).toEqual([["OI-3"], ["OI-3"]]);
  });

  it("合わせた結果が検査に落ちたら補う前の失敗で止まり、合わせた結果の落ちを口へ渡さない", async () => {
    const issues: readonly PlanOpenIssue[] = [
      { id: "OI-C1", text: "重大 1", critical: true, status: "open" },
      { id: "OI-C2", text: "重大 2", critical: true, status: "open" },
      { id: "OI-C3", text: "重大 3", critical: true, status: "open" },
      { id: "OI-C4", text: "重大 4", critical: true, status: "open" },
      { id: "OI-N1", text: "重大でない 1", critical: false, status: "open" },
      { id: "OI-N2", text: "重大でない 2", critical: false, status: "open" },
      { id: "OI-N3", text: "重大でない 3", critical: false, status: "open" },
    ];
    const main = {
      questions: [question({ id: "Q-1" }, "OI-C1"), question({ id: "Q-2" }, "OI-N1")],
      closedBySource: [{ issueId: "OI-N2", quote: "依頼文に無い", value: "記録する" }],
    };
    const shapeRejections: ShapeRejection[] = [];
    const coverageRejections: QuestionCoverageRejection[] = [];
    const { outcome, recording } = await runQuestionsFor(
      [main, main, { questions: [question({ id: "Q-3" }, "OI-C2")] }],
      {
        openIssues: issues,
        remaining: 4,
        onShapeRejected: (rejection) => shapeRejections.push(rejection),
        onCoverageRejected: (rejection) => coverageRejections.push(rejection),
      },
    );
    expect(recording.structured).toHaveLength(3);
    expect(outcome).toEqual({
      ok: false,
      failure: {
        kind: "malformed",
        attempts: 2,
        problems: [
          {
            field: "closedBySource[0].quote",
            code: "source-closure-quote",
            message: "引用が依頼文にそのまま（逐語で）含まれていない",
          },
        ],
      },
    });
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1, 2]);
    expect(coverageRejections).toEqual([]);
  });

  it("補う呼び出しが予算に触れたら、予算の停止で止まる", async () => {
    const [first, second] = quoteQuoteMainOutputs();
    const recording = createRecordingClient([
      { kind: "structured", output: first, usage: undefined },
      {
        kind: "structured",
        output: second,
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 500_000_000, reasoningTokens: 0 },
      },
    ]);
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: [...SUPPLEMENT_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1, budgetUsd: 1 }),
    });
    expect(recording.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("budget");
  });

  it("補う呼び出しが締切に触れたら、締切の停止で止まる", async () => {
    let nowMs = 0;
    const [first, second] = quoteQuoteMainOutputs();
    const scripted = createScriptedClient([
      { output: first, usage: undefined },
      {
        output: second,
        usage: undefined,
        after: () => {
          nowMs = 1000;
        },
      },
    ]);
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: [...SUPPLEMENT_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeTimedGateway(scripted.client, 1000, () => nowMs),
    });
    expect(scripted.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("deadline");
  });

  it("補う呼び出しの応答に依頼文で閉じる欄があれば、引用が逐語でも受理しない", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const supplementWithClosed = {
      questions: [question({ id: "Q-2" }, "OI-3")],
      closedBySource: [{ issueId: "OI-3", quote: "件数を合計する", value: "合計する" }],
    };
    const { outcome, recording } = await runQuestionsFor(
      [...quoteQuoteMainOutputs(), supplementWithClosed, supplementWithClosed],
      { onShapeRejected: (rejection) => shapeRejections.push(rejection) },
    );
    expect(recording.structured).toHaveLength(4);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1, 2, 3, 4]);
    expect(shapeRejections[2]?.problems).toEqual([
      {
        field: "closedBySource",
        code: "shape",
        message: "補う呼び出しの応答は「依頼文で閉じる事項」の欄を持たない",
      },
    ]);
  });

  it("補う呼び出しの応答が渡した残りの問数を超えたら受理せず、切り捨てない", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const tooMany = {
      questions: [
        question({ id: "Q-a" }, "OI-2"),
        question({ id: "Q-b" }, "OI-2"),
        question({ id: "Q-c" }, "OI-2"),
      ],
    };
    const { outcome, recording } = await runQuestionsFor(
      [
        { questions: [], closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }] },
        {
          questions: [question({ id: "Q-1" }, "OI-1")],
          closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }],
        },
        tooMany,
        tooMany,
      ],
      { remaining: 3, onShapeRejected: (rejection) => shapeRejections.push(rejection) },
    );
    expect(recording.structured).toHaveLength(4);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1, 2, 3, 4]);
    expect(shapeRejections[2]?.problems.map((problem) => problem.code)).toContain("question-count");
  });

  it("補う呼び出しの応答が渡した事項の外を指すと、つながりの検査に落ちて補う前の失敗で止まる", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const wrongIssue = { questions: [question({ id: "Q-2" }, "OI-1")] };
    const { outcome, recording } = await runQuestionsFor(
      [...quoteQuoteMainOutputs(), wrongIssue, wrongIssue],
      { onShapeRejected: (rejection) => shapeRejections.push(rejection) },
    );
    expect(recording.structured).toHaveLength(4);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(outcome.failure.problems.map((problem) => problem.code)).toEqual(["source-closure-quote"]);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([1, 2, 3, 4]);
    expect(shapeRejections[2]?.problems.map((problem) => problem.code)).toContain("issue-mapping");
  });

  it("補う呼び出しで adapter が形の誤りを返したら、補う前の失敗で止まる", async () => {
    const [first, second] = quoteQuoteMainOutputs();
    const scripted = createScriptedClient([
      { output: first, usage: undefined },
      { output: second, usage: undefined },
      { failWith: Object.assign(new Error("adapter の形の誤り"), { kind: "malformed" }) },
    ]);
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: [...SUPPLEMENT_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(scripted.client, { maxAttempts: 1 }),
    });
    expect(scripted.structured).toHaveLength(3);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(outcome.failure.problems.map((problem) => problem.code)).toEqual(["source-closure-quote"]);
  });

  it("合わせた結果の選択肢の数が誤りなら、補う前の失敗で止まる", async () => {
    const { outcome, recording } = await runQuestionsFor([
      ...quoteQuoteMainOutputs(),
      { questions: [question({ choices: choices("c1") }, "OI-3")] },
    ]);
    expect(recording.structured).toHaveLength(3);
    expect(outcome).toEqual({
      ok: false,
      failure: {
        kind: "malformed",
        attempts: 2,
        problems: [
          {
            field: "closedBySource[1].quote",
            code: "source-closure-quote",
            message: "引用が依頼文にそのまま（逐語で）含まれていない",
          },
        ],
      },
    });
  });

  it("残した問いが逐語で閉じた事項を一緒に閉じようとするなら、つながりの検査で補わず今の失敗のまま止まる", async () => {
    const { outcome, recording } = await runQuestionsFor([
      {
        questions: [question({ id: "Q-1", alsoCloses: ["OI-2"] }, "OI-1")],
        closedBySource: [{ issueId: "OI-3", quote: "依頼文に無い", value: "合計する" }],
      },
      {
        questions: [question({ id: "Q-1", alsoCloses: ["OI-2"] }, "OI-1")],
        closedBySource: [
          { issueId: "OI-2", quote: "タスクを記録する", value: "記録する" },
          { issueId: "OI-3", quote: "依頼文に無い", value: "合計する" },
        ],
      },
      { questions: [question({ id: "Q-2" }, "OI-3")] },
    ]);
    expect(recording.structured).toHaveLength(2);
    expect(outcome).toEqual({
      ok: false,
      failure: {
        kind: "malformed",
        attempts: 2,
        problems: [
          {
            field: "closedBySource[1].quote",
            code: "source-closure-quote",
            message: "引用が依頼文にそのまま（逐語で）含まれていない",
          },
        ],
      },
    });
  });
});

// ── Issue #1044：補う条件に当たらない走りは、要求・結果・記録が変更前とバイト列で同じ ──

describe("補う条件に当たらない走りは、要求の列・結果・記録が af21547 とバイト列で同じ（Issue #1044）", () => {
  it("成功・引用→逐語・網羅→網羅・引用→引用（補わない）の 4 本の指紋が固定の値と等しい", async () => {
    const single: readonly PlanOpenIssue[] = [
      { id: "OI-1", text: "重大な事項", critical: true, status: "open" },
    ];
    const measured = {
      success: await measureQuestionsRun(
        [{ questions: [question({ id: "Q-1" }, "OI-1")] }],
        { openIssues: single, remaining: 4 },
      ),
      quoteThenGood: await measureQuestionsRun(
        [
          {
            questions: [],
            closedBySource: [{ issueId: "OI-1", quote: "依頼文に無い", value: "記録する" }],
          },
          {
            questions: [],
            closedBySource: [{ issueId: "OI-1", quote: "タスクを記録する", value: "記録する" }],
          },
        ],
        { openIssues: single, remaining: 4 },
      ),
      coverageTwice: await measureQuestionsRun([
        { questions: [question({ id: "Q-1" }, "OI-1")] },
        { questions: [question({ id: "Q-1" }, "OI-1")] },
      ]),
      quoteNoUncovered: await measureQuestionsRun(
        [
          { questions: [], closedBySource: [{ issueId: "OI-1", quote: "依頼文に無い", value: "記録する" }] },
          {
            questions: [question({ id: "Q-1" }, "OI-1")],
            closedBySource: [{ issueId: "OI-1", quote: "依頼文に無い", value: "記録する" }],
          },
        ],
        { openIssues: single, remaining: 4 },
      ),
    };
    expect(measured).toEqual({
      success: {
        requests: "2947f3ca2cd428665d3e92ba12bb59a33486973ee280680ced8df5a2a3c2be16",
        outcome: "2a3c78e4c11123201bb354e3784fdd23cd1e1ffc15787fe822562660b706da37",
        shapeRejections: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
        coverageRejections: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      },
      quoteThenGood: {
        requests: "51963c46e347139ce632b207bc99a858322292791b170a184fe21faecdfb6750",
        outcome: "c22bac3308a4d41f4c93c4e670363ba463313283b9a645eaf2b808269aa9a634",
        shapeRejections: "51bc644cf40956c4cd0d4b5b28e1b11b5f2cbb1d10d3ffc900b7bd217c5367c2",
        coverageRejections: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      },
      coverageTwice: {
        requests: "caf7d718ff0acfccb83f0f2a06d071965a20de7f5316dea57da2683ba3d1e0ea",
        outcome: "749b06e250aeec713e36c91f53d9a3a5c8293dcc790bfff754a4579829577412",
        shapeRejections: "9184e3e1ea924045b2dc4027b736df3a37e3eb41b2e201e0b5f0d2a06d9f130f",
        coverageRejections: "f951725f2a5b56f493422eeece1f13fb54e8402a9c0e7ec0efb7410f825c4793",
      },
      quoteNoUncovered: {
        requests: "51963c46e347139ce632b207bc99a858322292791b170a184fe21faecdfb6750",
        outcome: "a1bc82e68683a2db4276abcd6287c043d7cf67ed41d01742c4cdcd775fde3583",
        shapeRejections: "fac8c24bda6132f80d049474da1a93fc38f2c9d18c5a0784cb81aff71f6c5c86",
        coverageRejections: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      },
    });
  });
});

// ── Issue #1048：聞き直しが 1 度も働かない走りは、要求・結果・記録が 35fedb2 とバイト列で同じ ──

describe("聞き直しが働かない走りは、要求の列・結果・記録の口の呼び出しが 35fedb2 とバイト列で同じ（Issue #1048）", () => {
  it("質問の段（検査落ち → 正常）の指紋が、35fedb2 の実測と等しい", async () => {
    const measured = await measureQuestionsRun([
      { questions: [] },
      {
        questions: [
          question({ id: "Q-1" }, "OI-1"),
          question({ id: "Q-2" }, "OI-2"),
          question({ id: "Q-3" }, "OI-3"),
        ],
      },
    ]);
    expect(measured).toEqual({
      requests: "534512e611d34989282f9ce92343f81dbea428beafc4d2d76623000a1df21d00",
      outcome: "9445ab1e3e6c7887546598070c029c80c2fe0b50cada0da4b476f9b87599b42a",
      shapeRejections: "a5efa294ec4ff9a8eb8e70be4ae4ddf1354981f8ea93546e71aa2bd3d2d6813c",
      coverageRejections: "c16b11a6e19572418c31b3f7c855792a25c6896bcedad7552b8950398bc77a68",
    });
  });
});

// ── Issue #1048：質問の段で、adapter の形の誤り（読めない応答）を 1 回聞き直す ──

describe("質問の段で、構造化出力が読めないときに 1 回だけ聞き直す（Issue #1048）", () => {
  const VALID_ALL = {
    questions: [
      question({ id: "Q-1" }, "OI-1"),
      question({ id: "Q-2" }, "OI-2"),
      question({ id: "Q-3" }, "OI-3"),
    ],
  };
  const QUOTE_ERROR = {
    questions: [question({ id: "Q-1" }, "OI-1")],
    closedBySource: [{ issueId: "OI-2", quote: "依頼文に無い", value: "記録する" }],
  };
  const COVERAGE_MISS = {
    questions: [question({ id: "Q-1" }, "OI-1")],
  };

  it("読めない → 正常で通り、要求は 2 本でバイト列が同じ、形のやり直しは 1", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const coverageRejections: QuestionCoverageRejection[] = [];
    const scripted = createScriptedClient([{ failWith: malformedStructuredError() }, { output: VALID_ALL, usage: undefined }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: [...SUPPLEMENT_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
      onCoverageRejected: (rejection) => coverageRejections.push(rejection),
    });
    expect(outcome.ok).toBe(true);
    expect(scripted.structured).toHaveLength(2);
    expect(JSON.stringify(scripted.structured[1])).toBe(JSON.stringify(scripted.structured[0]));
    expect(gateway.retryCounts.shape).toBe(1);
    expect(shapeRejections).toEqual([]);
    expect(coverageRejections).toEqual([]);
  });

  it("読めない → 引用の誤りなら、補う呼び出しをせず malformed・試行 2 で止まる", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const scripted = createScriptedClient([{ failWith: malformedStructuredError() }, { output: QUOTE_ERROR, usage: undefined }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: [...SUPPLEMENT_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
    });
    expect(scripted.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(outcome.failure.problems.map((problem) => problem.code)).toEqual(["source-closure-quote"]);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([2]);
    expect(gateway.retryCounts.shape).toBe(1);
  });

  it("読めない → 網羅の落ちなら、形の記録と網羅の記録の番号がどちらも 2", async () => {
    const shapeRejections: ShapeRejection[] = [];
    const coverageRejections: QuestionCoverageRejection[] = [];
    const scripted = createScriptedClient([{ failWith: malformedStructuredError() }, { output: COVERAGE_MISS, usage: undefined }]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: [...SUPPLEMENT_ISSUES],
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway,
      onShapeRejected: (rejection) => shapeRejections.push(rejection),
      onCoverageRejected: (rejection) => coverageRejections.push(rejection),
    });
    expect(scripted.structured).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.attempts).toBe(2);
    expect(shapeRejections.map((rejection) => rejection.attempt)).toEqual([2]);
    expect(coverageRejections.map((rejection) => rejection.attempt)).toEqual([2]);
    expect(gateway.retryCounts.shape).toBe(1);
  });

  it("読めない → 正常だが意味の検査に落ちるなら、unmet・試行は 1 のまま（決め打ちの 1 は変えない）", async () => {
    const single: readonly PlanOpenIssue[] = [
      { id: "OI-1", text: "重大な事項", critical: true, status: "open" },
    ];
    const missingRecommended = {
      questions: [
        {
          id: "Q-1",
          openIssueId: "OI-1",
          text: "どちらにしますか",
          choices: choices("c1", "c2"),
          allowFreeText: true,
          alsoCloses: [],
        },
      ],
      closedBySource: [],
    };
    const scripted = createScriptedClient([
      { failWith: malformedStructuredError() },
      { output: missingRecommended, usage: undefined },
    ]);
    const gateway = makeGateway(scripted.client, { maxAttempts: 1 });
    const outcome = await runQuestions({
      source: SUPPLEMENT_SOURCE,
      openIssues: single,
      remaining: 4,
      revision: 1,
      documents: SAMPLE_DOCUMENTS,
      gateway,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("unmet");
    if (outcome.failure.kind !== "unmet") return;
    expect(outcome.failure.attempts).toBe(1);
    expect(outcome.failure.problems.map((problem) => problem.code)).toContain("recommendation");
    expect(scripted.structured).toHaveLength(2);
  });
});
