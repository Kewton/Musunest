// Plan を 1 回流す口（plan/run-plan.ts）の unit テスト（04-plan-agent.md §2・§3・§6・§8・Issue #363）。
//
// **偽物の LLM・偽物の判定・偽物の答える役で回す。実 API は呼ばない。** ここで固定したいのは 7 つ。
//   1. 答える役が答えて、確定した仕様（`checkConfirmedPlan` が誤り 0・確認の SHA-256 が仕様と一致）まで進む
//   2. 「全部推奨で進める」で、推奨で閉じて確認に進む
//   3. 質問は往復をまたいで 10 問・3 往復を超えない。上限のあとも重大な未解決の事項が残れば「確定できない」
//   4. 確認で「やめる」なら「止まった」になり、確定した仕様を返さない
//   5. 予算が尽きると「止まった」になる。使った額に LLM と判定の費用が入る
//   6. 段ごとの記録が結果に入る
//   7. 判定の包みが、共有の門を Jev の内部の再送へ届ける（Issue #469）
import { describe, expect, it, vi } from "vitest";
import { checkConfirmedPlan, HOST_CAPABILITIES, isConfirmationValid, planDigest, type ConfirmedPlan, type PlanAcceptedUnwritable, type PlanOpenIssue, type PlanPart, type PlanRequirement } from "@musunest/appspec-schema";
import { sha256Hex } from "@musunest/spec-engine";
import { buildCatalogTraceDiagnostic, buildDiffInputTraceDiagnostic, buildPlanCliRecord, buildPlanOnlyResult, buildSurfaceCheckDiagnostic, buildSurfaceRelationTraceDiagnostic, createPlanTranscript, planStopReasonLine, writeConfirmationBody } from "../cli-plan.js";
import { createFakeJudge } from "../judge-fake.js";
import { DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS } from "../judge-llm.js";
import { JEV_RATES, JobBudget } from "../budget.js";
import { estimateJudgeMaxCostUsd } from "../judge-budget.js";
import type { Judge, JudgeAnswer, JudgeRequest, JudgeResponse } from "../judge.js";
import { createJevJudge, DEFAULT_JEV_MAX_ATTEMPTS, JevAdapterError, type JevFetch } from "../judge-jev.js";
import { JudgeBudgetExceededError, JudgeCallLimitExceededError } from "../judge-budget.js";
import { OpenAiAdapterError } from "../openai.js";
import { AGENT_LIMITS } from "../limits.js";
import type {
  LlmClient,
  LlmStructuredRequest,
  LlmStructuredResponse,
  LlmToolRequest,
  LlmToolResponse,
  LlmUsage,
} from "../llm.js";
import type { RecordedCall } from "../llm-fake.js";
import {
  DEFAULT_PLAN_JUDGE_THRESHOLD,
  acceptedUnwritableIdsOf,
  ancestorDecisionReason,
  ancestorDecisionValue,
  buildPlanDiffInputTrace,
  checkSurfaceAnswerLineage,
  diffChangeKey,
  isAcceptedUnwritableDuplicate,
  planDiagnosisCode,
  planDiagnosisField,
  runDiffCatalogFromTrace,
  runDiffSurfaceFromTrace,
  runPlan,
  selectDiffRequirements,
  sessionCannotConfirmReason,
  surfaceAnswerLineage,
  withPlanDiffInputSurface,
  type AcceptedClaimSnapshot,
  type PlanAnswerClosure,
  type PlanAnswerRequest,
  type PlanDiffInputTrace,
  type PlanResponder,
  type PlanResult,
  type PlanRunInput,
} from "./run-plan.js";
import { QUESTIONS_SCHEMA_NAME, type PlanQuestion } from "./questions.js";
import type { PlanAnswerDraft } from "./answers.js";
import type { PlanConfirmationView, PlanTurn } from "./session.js";
import {
  CATALOG_FACETS,
  catalogAppliesQuestionName,
  catalogGateQuestionName,
  catalogQuestionName,
  type InheritFacetInput,
  type InheritFacetResult,
} from "./catalog.js";
// 入口が実際に発火したことを、引き継ぎの判定の関数（`inheritFacetsForAnswer`）の呼び出しの実物で確かめる
import * as catalogModule from "./catalog.js";
import { confirmQuestionName } from "./confirm.js";
// P6 の照合の入力（`runConfirm` が受け取るもの）を、要求の実物で確かめるために包む（Issue #1016）
import * as planConfirmModule from "./confirm.js";
import { freeTextQuestionName } from "./answers.js";
import { SURFACE_DIFF_SCHEMA_NAME, SURFACE_SCHEMA, SURFACE_SCHEMA_NAME } from "./surface.js";
import {
  createScriptPlanResponder,
  parsePlanScript,
  PLAN_SCRIPT_SCHEMA,
  type PlanScript,
  type PlanScriptMatch,
} from "./script-responder.js";
import { createCallHash } from "./claim-recorded-judge.js";
import {
  SURFACE_RECHECK_NO_EVIDENCE,
  SURFACE_SUPPORT_QUESTION_PREFIX,
  SURFACE_TRIAGE_QUESTION_PREFIX,
  surfaceRecheckEvidenceQuestionName,
  surfaceRecheckKindQuestionName,
  surfaceSupportQuestionName,
  surfaceTriageQuestionName,
} from "./surface-check.js";
import * as surfaceCheckModule from "./surface-check.js";
import {
  createRecordingClient,
  REQUIREMENT_LIST_OUTPUT,
  REVERSE_CHECK_OUTPUT,
  SAMPLE_DOCUMENTS,
  SOURCE_TEXT,
  makeGateway,
} from "../stages/__tests__/prompt.js";
import {
  REVERSE_CHECK_FINDING_DETAILS_KEY,
  REVERSE_CHECK_MEANING_RULE_DEFINITIONS,
  REVERSE_CHECK_RULES,
  REVERSE_CHECK_SCHEMA,
  REVERSE_CHECK_SCHEMA_NAME,
  runReverseCheckLoop,
} from "../stages/reverse-check.js";
import { FINDING_CHECK_SCHEMA_NAME } from "../stages/finding-check.js";
import {
  REQUIREMENTS_CONDITION_RULE_DEFINITIONS,
  REQUIREMENTS_RULES,
  REQUIREMENTS_SCHEMA_NAME,
  REQUIREMENT_QUOTE_REPAIR_SCHEMA_NAME,
} from "../stages/requirements.js";
import { USAGE, structured as rawStructured } from "../__tests__/run.js";

/**
 * 差分の洗い出しの応答に、必須の 2 欄（`relation`・`answerId`。Issue #938）が無ければ足す。**録画の形を
 * 変えずに、今までの偽の応答をそのまま流すため**の試験側の補助である（各試験が明示した欄は変えない）。
 * 関係は `unclear`・答えは `null` にする——系統の照合は「対象外」になり、行き先は変わらない。
 * **変更前の応答（2 欄の無いもの）を流す試験は、この補助を通さず `rawStructured` を使う。**
 */
function withSurfaceRelations(output: unknown): unknown {
  if (typeof output !== "object" || output === null) return output;
  const record = output as Record<string, unknown>;
  const ambiguities = record["ambiguities"];
  if (!Array.isArray(ambiguities)) return output;
  return {
    ...record,
    ambiguities: ambiguities.map((row) => {
      if (typeof row !== "object" || row === null) return row;
      const item = row as Record<string, unknown>;
      if ("relation" in item && "answerId" in item) return item;
      return { relation: "unclear", answerId: null, ...item };
    }),
  };
}

function structured(output: unknown, usage: LlmUsage | undefined = USAGE): RecordedCall {
  return rawStructured(withSurfaceRelations(output), usage);
}

/** 初回の洗い出しの要求だけを抜き出す（schema の名前で見分ける。Issue #1058） */
function initialSurfaceRequests(recording: ReturnType<typeof createRecordingClient>) {
  return recording.structured.filter((request) => request.schemaName === SURFACE_SCHEMA_NAME);
}

/** 条件を本文へ残す原則の 4 文（Issue #964。順序も見る） */
const CONDITION_RULE_TEXTS = REQUIREMENTS_CONDITION_RULE_DEFINITIONS.map((definition) => definition.text);

/**
 * 比較用の要求。**Plan の P1 の規則の並びから、Issue #964 の 4 文だけを取り除く**——この Issue が
 * 意図して変える唯一の差であり、ほかの要求・ほかの差はそのまま比べる（既存の期待は変えない）。
 * **除く前に、7 文の後ろにちょうど 4 文がこの順であることを確かめる**（形のやり直しを含む、既存の
 * 筋書きのすべての P1 の要求で固定する。Issue #964 の推奨 1）。
 */
function withoutConditionRules(request: LlmStructuredRequest): LlmStructuredRequest {
  if (request.schemaName !== REQUIREMENTS_SCHEMA_NAME || request.rules === undefined) return request;
  expect(request.rules.slice(0, REQUIREMENTS_RULES.length)).toEqual([...REQUIREMENTS_RULES]);
  expect(request.rules.slice(REQUIREMENTS_RULES.length)).toEqual(CONDITION_RULE_TEXTS);
  return { ...request, rules: request.rules.slice(0, REQUIREMENTS_RULES.length) };
}

/** 申告の独立点検の要求か（問いの名前の頭で見分ける。Issue #953） */
function isClaimCheckRequest(request: JudgeRequest): boolean {
  return Object.keys(request.questions).some(
    (name) => name.startsWith("plan-triage:") || name.startsWith("plan-support:") || name.startsWith("plan-recheck-"),
  );
}

/**
 * 差分の洗い出しの要求から `facetId` の欄と必須の 1 語を除いた写し（Issue #1051）。
 * 変更前に採った固定値と照らすために使う。差分の洗い出し以外の要求は、そのまま返す。
 */
function stripDiffFacetId(request: unknown): unknown {
  if (typeof request !== "object" || request === null) return request;
  if ((request as { schemaName?: unknown }).schemaName !== SURFACE_DIFF_SCHEMA_NAME) return request;
  const copy = JSON.parse(JSON.stringify(request)) as {
    schema?: {
      properties?: {
        ambiguities?: {
          items?: { required?: string[]; properties?: Record<string, unknown> };
        };
      };
    };
  };
  const items = copy.schema?.properties?.ambiguities?.items;
  if (items?.properties !== undefined) delete items.properties["facetId"];
  if (items?.required !== undefined) items.required = items.required.filter((name) => name !== "facetId");
  return copy;
}

const RATES = { inputPerToken: 0.000001, cachedInputPerToken: 0.0000005, outputPerToken: 0.000002 };

/** 確かめ役の「missing」の答え（指摘を保つ。Issue #967 の試験で使う） */
const FINDING_MISSING = { verdict: "missing", requirement_ids: [], reason: "条件の欠落として保つ" };
/** 確かめ役の「carried」の答え（Issue #967 の試験で使う。要件 ID は一覧に実在させる） */
const findingCarried = (requirementId: string) => ({
  verdict: "carried",
  requirement_ids: [requirementId],
  reason: "本文に表されている",
});

const noul = (value: number): JudgeAnswer => ({ kind: "noul", noul: value });

/** choice の答えを作る（確信度は任意） */
function choice(value: string, confidence?: number): JudgeAnswer {
  return { kind: "choice", choice: value, probabilities: undefined, probability: undefined, confidence };
}

/**
 * 目録の問い（要件ごとの門 + 要件 × 観点 × 2 問）すべてに「当てはまる・決まっている」を返す答え
 * （未指定の観点を作らない）。門にも答える（Issue #384）。
 */
function catalogAnswers(): Record<string, JudgeAnswer> {
  return catalogAnswersFor(["R-1", "R-2"]);
}

/** 指定した要件の目録の問い（門 + 要件 × 観点 × 2 問）すべてに「当てはまる・決まっている」を返す */
function catalogAnswersFor(requirementIds: readonly string[]): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {};
  for (const requirementId of requirementIds) {
    answers[catalogGateQuestionName(requirementId)] = noul(1);
    for (const facet of CATALOG_FACETS) {
      answers[catalogAppliesQuestionName(requirementId, facet.id)] = noul(1);
      answers[catalogQuestionName(requirementId, facet.id)] = noul(1);
    }
  }
  return answers;
}

/**
 * 目録の答え（Issue #408）。指定した要件の、指定した観点だけを「決まっていない」にし、ほかは
 * 「決まっている」にする。門は既定で「集計を含む」（1）。
 */
function catalogUnspecifiedFor(
  unspecified: Readonly<Record<string, readonly string[]>>,
  requirementIds: readonly string[] = ["R-1", "R-2"],
): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {};
  for (const requirementId of requirementIds) {
    answers[catalogGateQuestionName(requirementId)] = noul(1);
    const open = new Set(unspecified[requirementId] ?? []);
    for (const facet of CATALOG_FACETS) {
      answers[catalogAppliesQuestionName(requirementId, facet.id)] = noul(1);
      answers[catalogQuestionName(requirementId, facet.id)] = noul(open.has(facet.id) ? 0 : 1);
    }
  }
  return answers;
}

/** 未解決の事項 1 つへの正しい P4 の答え（選択肢 2 つ・推奨・自由入力） */
function questionsFor(issueId: string, id = "Q-1"): { readonly questions: readonly unknown[] } {
  return {
    questions: [
      {
        id,
        openIssueId: issueId,
        text: "どうしますか",
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };
}

/** 覆いの問い（原文の文と、答え）に「覆われている」を返す答え */
function coverAnswers(answerId: string): Record<string, JudgeAnswer> {
  return {
    [confirmQuestionName("S-1")]: noul(0.95),
    [confirmQuestionName("S-2")]: noul(0.95),
    [confirmQuestionName(answerId)]: noul(0.9),
  };
}

/** 複数の答えの覆いの問いに「覆われている」を返す答え */
function coverAnswersFor(answerIds: readonly string[]): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {
    [confirmQuestionName("S-1")]: noul(0.95),
    [confirmQuestionName("S-2")]: noul(0.95),
  };
  for (const answerId of answerIds) answers[confirmQuestionName(answerId)] = noul(0.9);
  return answers;
}

/** 目録に無い曖昧さ 10 件（すべて重大）を返す P3 の答え（上限のちょうど内側） */
const TEN_ISSUES_SURFACE = {
  ambiguities: Array.from({ length: 10 }, (_value, index) => ({
    id: `OI-${index + 1}`,
    requirementId: "R-1",
    text: `曖昧 ${index + 1}`,
    critical: true,
  })),
  unwritable: [],
};

/** 10 件の重大な事項に 1 問ずつ（選択肢 2 つ・推奨・自由入力）を返す P4 の答え */
const TEN_QUESTIONS = {
  questions: Array.from({ length: 10 }, (_value, index) => ({
    id: `Q-${index + 1}`,
    openIssueId: `OI-${index + 1}`,
    text: `問い ${index + 1}`,
    choices: [
      { id: "c1", text: "こちら" },
      { id: "c2", text: "あちら" },
    ],
    recommended: { choiceId: "c1", reason: "依頼に沿う" },
    allowFreeText: true,
  })),
};

/** 開いている事項があるのに 0 問を返す P4 の答え（やり直しの対象） */
const ZERO_QUESTIONS = { questions: [] };

/** 目録に無い曖昧さ 1 件（重大）を返す P3 の答え */
const SURFACE_OUTPUT = {
  ambiguities: [{ id: "OI-extra", requirementId: "R-1", text: "誰の分を数えるか", critical: true }],
  unwritable: [],
};

/** 曖昧さ 0 件の P3 の答え */
const SURFACE_OUTPUT_CLEAR = { ambiguities: [], unwritable: [] };

/** 対象外の参照が無いときの、差分点検の記録の `outOfScope`（Issue #434） */
const NO_OUT_OF_SCOPE = {
  scanned: true,
  claims: 0,
  ambiguities: 0,
  deduped: 0,
  rejectedClaims: 0,
  rejectedAmbiguities: 0,
  kinds: [
    { kind: "source", claims: 0, ambiguities: 0 },
    { kind: "previous-answer", claims: 0, ambiguities: 0 },
    { kind: "alternative", claims: 0, ambiguities: 0 },
    { kind: "unknown", claims: 0, ambiguities: 0 },
    { kind: "unclassified", claims: 0, ambiguities: 0 },
  ],
  dedupedIndexes: [],
};

/** 差分点検の記録の `outOfScope` を、指定した件数だけ変えて作る（Issue #434） */
function diffOutOfScope(
  overrides: {
    scanned?: boolean;
    claims?: number;
    ambiguities?: number;
    deduped?: number;
    rejectedClaims?: number;
    rejectedAmbiguities?: number;
    kinds?: Partial<Record<string, { claims?: number; ambiguities?: number }>>;
    dedupedIndexes?: readonly number[];
  } = {},
) {
  return {
    scanned: overrides.scanned ?? true,
    claims: overrides.claims ?? 0,
    ambiguities: overrides.ambiguities ?? 0,
    deduped: overrides.deduped ?? 0,
    rejectedClaims: overrides.rejectedClaims ?? 0,
    rejectedAmbiguities: overrides.rejectedAmbiguities ?? 0,
    kinds: NO_OUT_OF_SCOPE.kinds.map((entry) => {
      const extra = overrides.kinds?.[entry.kind];
      return extra === undefined ? entry : { ...entry, ...extra };
    }),
    dedupedIndexes: overrides.dedupedIndexes ?? [],
  };
}

/** 差分点検の記録の `inherit`（引き継ぎの件数。Issue #461）を、指定した件数で作る */
function inheritRecord(
  overrides: {
    facets?: readonly { readonly kind: string; readonly facetId: string; readonly count: number }[];
    noParent?: number;
    multipleParents?: number;
    unresolved?: Partial<Record<"missing" | "multiple" | "mismatch", number>>;
    openBySource?: Partial<Record<"catalog" | "surface" | "surface-check", number>>;
  } = {},
) {
  return {
    facets: overrides.facets ?? [],
    noParent: overrides.noParent ?? 0,
    multipleParents: overrides.multipleParents ?? 0,
    unresolved: (["missing", "multiple", "mismatch"] as const).map((kind) => ({
      kind,
      count: overrides.unresolved?.[kind] ?? 0,
    })),
    openBySource: (["catalog", "surface", "surface-check"] as const).map((source) => ({
      source,
      count: overrides.openBySource?.[source] ?? 0,
    })),
  };
}

/** 差分の洗い出しの関係ごとの件数（Issue #938。既定はすべて 0） */
function relationCounts(
  overrides: Partial<Record<"new" | "same-as-answer" | "contradicts-answer" | "unclear", number>> = {},
) {
  return (["new", "same-as-answer", "contradicts-answer", "unclear"] as const).map((relation) => ({
    relation,
    count: overrides[relation] ?? 0,
  }));
}

/** 使い回しで断った件の「提示元ごとの数」（Issue #464・#887。既定はすべて 0） */
function idReuseBySource(
  overrides: Partial<Record<"catalog" | "defaults" | "inherited" | "decisions" | "existing", number>> = {},
) {
  return (["catalog", "defaults", "inherited", "decisions", "existing"] as const).map((source) => ({
    source,
    count: overrides[source] ?? 0,
  }));
}

/** P4 の答え（未解決の事項 OI-extra 1 つに、選択肢 2 つ・推奨 1 つ・自由入力） */
const QUESTIONS_OUTPUT = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI-extra",
      text: "誰の分を数えるか",
      choices: [
        { id: "c1", text: "全員" },
        { id: "c2", text: "自分のみ" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
  ],
};

/** 同じことを聞く重大な事項 2 件を返す P3 の答え（Issue #370） */
const SAME_ISSUES_SURFACE = {
  ambiguities: [
    { id: "OI-a", requirementId: "R-1", text: "誰の分を数えるか", critical: true },
    { id: "OI-b", requirementId: "R-1", text: "誰の分を数えるか（同じ問い）", critical: true },
  ],
  unwritable: [],
};

/** 2 件の事項を 1 問で閉じる P4 の答え（主の OI-a と、一緒に閉じる OI-b。Issue #370） */
const GROUPED_QUESTIONS = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI-a",
      alsoCloses: ["OI-b"],
      text: "誰の分を数えますか",
      choices: [
        { id: "c1", text: "全員" },
        { id: "c2", text: "自分のみ" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
  ],
};

/** 矛盾のあとの往復で使う P4 の答え（OI-a・OI-b と、矛盾から生まれた事項の 2 問） */
const GROUPED_QUESTIONS_AFTER_CONTRADICTION = {
  questions: [
    ...GROUPED_QUESTIONS.questions,
    {
      id: "Q-2",
      openIssueId: "OI:contradiction:A:Q1-1",
      alsoCloses: [],
      text: "前の答えを保ちますか",
      choices: [
        { id: "keep", text: "保つ" },
        { id: "use-new", text: "新しい答えを使う" },
      ],
      recommended: { choiceId: "keep", reason: "前の答えを保つ" },
      allowFreeText: true,
    },
  ],
};

/** 依頼文で決まっている事項 1 件を返す P3 の答え（Issue #370） */
const SOURCE_CLOSURE_SURFACE = {
  ambiguities: [{ id: "OI-c", requirementId: "R-1", text: "誰の分を数えるか", critical: true }],
  unwritable: [],
};

/** 依頼文の引用で、唯一の事項を聞かずに閉じる P4 の答え（Issue #370） */
const SOURCE_CLOSURE_QUESTIONS = {
  questions: [],
  closedBySource: [{ issueId: "OI-c", quote: "タスクを記録する", value: "記録する内容を 1 行にする" }],
};

/** 依頼の枠の文を 1 文持つ原文（枠の文は要件にしない。Issue #372） */
const FRAMING_SOURCE = "アプリを作ってください。タスクを記録する。件数を合計する。";

/** 原文から引用の位置を求める（枠の文の試験のため） */
function spanOf(source: string, quote: string): { readonly start: number; readonly end: number } {
  const start = source.indexOf(quote);
  return { start, end: start + quote.length };
}

/** 枠の文を持つ ① の答え（枠の文は framing に入れ、要件にはしない。Issue #372） */
const FRAMING_REQUIREMENT_LIST_OUTPUT = {
  requirements: [
    {
      id: "R-1",
      text: "タスクを記録できる",
      quote: "タスクを記録する",
      position: spanOf(FRAMING_SOURCE, "タスクを記録する"),
    },
    {
      id: "R-2",
      text: "件数を合計できる",
      quote: "件数を合計する",
      position: spanOf(FRAMING_SOURCE, "件数を合計する"),
    },
  ],
  framing: [{ quote: "アプリを作ってください", position: spanOf(FRAMING_SOURCE, "アプリを作ってください") }],
  decisions: ["記録の形は 1 行とした"],
  unresolved: [],
};

function makePlanInput(
  client: LlmClient,
  judge: Judge,
  responder: PlanResponder,
  overrides: Partial<PlanRunInput> = {},
): PlanRunInput {
  return {
    source: SOURCE_TEXT,
    documents: SAMPLE_DOCUMENTS,
    client,
    judge,
    responder,
    budgetUsd: 10,
    rates: RATES,
    now: () => 0,
    deadline: 60_000,
    effort: "low",
    planId: "plan-1",
    vocabularyVersion: "v1",
    confirmedBy: "tester",
    ...overrides,
  };
}

/**
 * 問い 1 つに答える下書きを組む（答えの ID は**コードが組み直す**前提で、受け取った問いから組む。
 * Issue #405）。`id` は固定値にして、組み直しが効いていることを観測できるようにする。
 */
function answerTo(question: PlanQuestion | undefined, choiceId = "c1"): PlanAnswerDraft {
  return { id: "A-1", questionId: question?.id ?? "", revision: question?.revision ?? 1, choiceId };
}

describe("Plan を 1 回流す（04 §2・§3・§6・§8）", () => {
  it("偽物の答える役が答えて、確定した仕様まで進む", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      // 差分点検（その往復で増えた要件だけ）の P3 の応答（Issue #434）
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer(request) {
        // 質問 ID はコードが `Q<版>-<n>` に組み直す。答えの ID もコードが組み直す（Issue #405）
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // 差分点検の目録の答え（増えた要件 R:A:Q1-1。Issue #434）
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 確定した仕様は `checkConfirmedPlan` を通り、確認の SHA-256 が仕様と一致する（§4）
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    expect(await isConfirmationValid(result.plan)).toBe(true);
    expect(result.plan.confirmation.sha256).toMatch(/^[0-9a-f]{64}$/);
    // 答えから増えた要件が、組み直した答えの ID を出どころにしている
    const added = result.plan.requirements.find((requirement) => requirement.id === "R:A:Q1-1");
    expect(added?.origin.input_id).toBe("A:Q1-1");
    // 段ごとの記録が結果に入る（生成の段の記録と同じ形）。**目録の段が洗い出しより前**（Issue #419）。
    // **申告 0 件でも surface-check の段は `surface` の次に `ok` で残る**（Issue #432）。
    // **往復のあとに、差分点検の catalog・surface・surface-check が並ぶ**（Issue #434）
    expect(result.stages.map((stage) => stage.stage)).toEqual([
      "requirements",
      "catalog",
      "surface",
      "surface-check",
      "questions",
      "answers",
      "catalog",
      "surface",
      "surface-check",
      "confirm",
    ]);
    // 差分点検の記録（往復 1・増えた要件 1 件。Issue #434）
    expect(result.diffReviews).toEqual([{ round: 1, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) }]);
    // 申告 0 件なので、判定は呼ばれず、surface-check の段も `ok` である
    expect(result.stages.find((stage) => stage.stage === "surface-check")?.status).toBe("ok");
    expect(result.stages.every((stage) => typeof stage.duration_ms === "number")).toBe(true);
    // 使った額に LLM の費用が入る
    expect(result.spentUsd).toBeGreaterThan(0);
    // 答える役が受け取った残りは、上限の内側である
    expect(result.remainingUsd).toBeGreaterThan(0);
  });

  it("「全部推奨で進める」で、推奨で閉じて確認に進む", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 未解決の事項は、推奨で閉じている
    const resolved = result.plan.open_issues.find((issue) => issue.id === "OI-extra");
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.resolution?.answer_id).toBe("A:Q1-1");
    // 推奨の選択肢（c1）を選んだ答えが、入力に残る
    const answer = result.plan.inputs.find((input) => input.kind === "answer" && input.id === "A:Q1-1");
    expect(answer?.kind === "answer" ? answer.choice_id : undefined).toBe("c1");
  });

  it("質問は往復をまたいで上限を超えず、重大な未解決の事項が残れば「確定できない」になる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge(catalogAnswers());

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 重大な未解決の事項が残っている
    expect(result.openIssues.map((issue) => issue.id)).toEqual(["OI-extra"]);
    // 往復は 3 回まで（4 回目の質問は出さない）
    expect(asked).toHaveLength(AGENT_LIMITS.planRoundTrips);
    expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(AGENT_LIMITS.planRoundTrips);
    // 合わせて 10 問まで（出した問いはその内側）
    const totalAsked = asked.reduce((total, request) => total + request.questions.length, 0);
    expect(totalAsked).toBeLessThanOrEqual(AGENT_LIMITS.planQuestions);
    // 残りは往復ごとに減り、上限の内側である
    expect(asked.map((request) => request.remaining.roundTrips)).toEqual([3, 2, 1]);
    expect(asked.every((request) => request.remaining.questions <= AGENT_LIMITS.planQuestions)).toBe(true);
  });

  it("確認で「やめる」なら「止まった」になり、確定した仕様を返さない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "stop";
      },
    };
    const judge = createFakeJudge(catalogAnswers());

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("declined");
    expect(result.failure).toBeNull();
    // 確定した仕様を返さない（`kind` が `confirmed` ではない）
    expect("plan" in result).toBe(false);
  });

  it("予算が尽きると「止まった」になる。使った額に LLM と判定の費用が入る", async () => {
    // 判定が返す usage を大きくして、目録の点検のあとで予算を使い切る（LLM と判定の両方を使う）
    const hugeUsage: LlmUsage = {
      inputTokens: 1_000,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const hugeJudge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        const answers: Record<string, JudgeAnswer> = {};
        for (const name of Object.keys(request.questions)) answers[name] = noul(1);
        return { answers, inputTokens: 1_000, usage: hugeUsage, model: "judge", answeredBy: "llm" };
      },
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, hugeJudge, responder, { budgetUsd: 1 }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("budget");
    // 判定の費用が入る
    expect(result.judge.cost_usd).toBeGreaterThan(0);
    // 使った額は、判定の費用より大きい（LLM の費用も入っている）
    expect(result.spentUsd).toBeGreaterThan(result.judge.cost_usd);
    // 予算を使い切っている（残りが無い）
    expect(result.remainingUsd).toBeLessThanOrEqual(0);
  });

  it("重大な事項が 10 件以下なら、偽物の答える役が推奨で答えて確定まで進む", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(TEN_ISSUES_SURFACE),
      structured(TEN_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(Array.from({ length: 10 }, (_value, index) => `R:A:Q1-${index + 1}`)),
      ...coverAnswersFor(Array.from({ length: 10 }, (_value, index) => `A:Q1-${index + 1}`)),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 10 件の重大な事項が、すべて推奨で閉じている（1 問も取りこぼさない）
    expect(result.plan.open_issues.every((issue) => issue.status === "resolved")).toBe(true);
    // 10 問ぶんの答えが入力に残る（残りの問数 10 の内側で、重大なものをすべて聞く）
    expect(result.plan.inputs.filter((input) => input.kind === "answer")).toHaveLength(10);
  });

  it("開いている事項があるのに P4 が 0 問を返したとき、やり直しになり、黙って「確定できない」にならない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(ZERO_QUESTIONS),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    // 0 問の応答で「確定できない」にせず、やり直して問いを出し、確定まで進む
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-extra")?.status).toBe("resolved");
  });

  // ── 同じことを聞く事項を 1 問でまとめて閉じる（Issue #370）──────────────

  it("同じことを聞く重大な事項 2 件が 1 問で閉じ、通常の答えの道で 2 件が同じ答えを指して確定まで進む", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SAME_ISSUES_SURFACE),
      structured(GROUPED_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const issues = result.plan.open_issues.filter((issue) => issue.id === "OI-a" || issue.id === "OI-b");
    expect(issues).toHaveLength(2);
    // 2 件とも、同じ（組み直した）答えの ID で閉じている
    expect(issues.map((issue) => issue.resolution?.answer_id)).toEqual(["A:Q1-1", "A:Q1-1"]);
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("同じことを聞く重大な事項 2 件が 1 問で閉じ、「全部推奨で進める」の道でも 2 件が同じ答えを指して確定まで進む", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SAME_ISSUES_SURFACE),
      structured(GROUPED_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const issues = result.plan.open_issues.filter((issue) => issue.id === "OI-a" || issue.id === "OI-b");
    expect(issues.map((issue) => issue.resolution?.answer_id)).toEqual(["A:Q1-1", "A:Q1-1"]);
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("答えが矛盾して問いが閉じないとき、一緒に閉じる一覧の事項も開いたまま", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SAME_ISSUES_SURFACE),
      structured(GROUPED_QUESTIONS),
      structured(GROUPED_QUESTIONS_AFTER_CONTRADICTION),
      structured(GROUPED_QUESTIONS_AFTER_CONTRADICTION),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        if (round === 1) {
          const question = request.questions[0];
          return {
            kind: "answers",
            answers: [
              {
                id: "A-1",
                questionId: question?.id ?? "",
                revision: question?.revision ?? 1,
                freeText: "全員で数える",
              },
            ],
          };
        }
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [freeTextQuestionName("A:Q1-1")]: {
        kind: "choice",
        choice: "contradiction",
        probabilities: undefined,
        probability: undefined,
        confidence: 0.9,
      },
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    const openIds = result.openIssues.map((issue) => issue.id);
    // 矛盾で閉じなかったので、主の OI-a も一緒に閉じる OI-b も開いたまま
    expect(openIds).toContain("OI-a");
    expect(openIds).toContain("OI-b");
    // 矛盾の再質問のような重大な事項は既定では閉じず、理由も今までの上限の分類を保つ（Issue #408）
    expect(result.closedByDefault).toEqual([]);
    expect(result.reasons).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
  });

  // ── 依頼文で決まっている事項を、聞かずに閉じる（Issue #370）──────────────

  /** 依頼文で唯一の事項を閉じる流れを 1 回まわす（答える役が呼ばれた回数も返す） */
  async function runSourceClosure(): Promise<{ result: Awaited<ReturnType<typeof runPlan>>; answerCalls: number }> {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SOURCE_CLOSURE_SURFACE),
      structured(SOURCE_CLOSURE_QUESTIONS),
    ]);
    let answerCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    return { result, answerCalls };
  }

  it("依頼文で閉じた事項が decisions に入り、事項の解決の根拠がその ID を指し、checkConfirmedPlan の誤りが 0", async () => {
    const { result } = await runSourceClosure();

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const issue = result.plan.open_issues.find((one) => one.id === "OI-c");
    expect(issue?.status).toBe("resolved");
    const decisionId = issue?.resolution?.decision_id;
    expect(decisionId).toBeDefined();
    const decision = result.plan.decisions.find((one) => one.id === decisionId);
    expect(decision?.value).toBe("記録する内容を 1 行にする");
    expect(decision?.reason).toBe("タスクを記録する");
    expect(result.closedBySource).toEqual([
      { issueId: "OI-c", quote: "タスクを記録する", value: "記録する内容を 1 行にする" },
    ]);
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("開いている事項がすべて依頼文で閉じたとき、答える役が呼ばれず、問数と往復が 0 のまま確認に進む", async () => {
    const { result, answerCalls } = await runSourceClosure();

    expect(result.kind).toBe("confirmed");
    // 答える役は 1 度も呼ばれない（問いを 0 問で確認に進む）
    expect(answerCalls).toBe(0);
    // 答えの段は 1 度も走らない（問数を消費しない）
    expect(result.stages.filter((stage) => stage.stage === "answers")).toHaveLength(0);
    if (result.kind !== "confirmed") return;
    expect(result.plan.open_issues.every((issue) => issue.status === "resolved")).toBe(true);
  });

  it("runPlan に渡した原文が、目録の点検の「決まっているか」の state に届く（Issue #376）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const inner = createFakeJudge({
      ...catalogAnswers(),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
    });
    const requests: JudgeRequest[] = [];
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        requests.push(request);
        return inner.judge(request);
      },
    };

    await runPlan(makePlanInput(recording.client, judge, responder));

    const catalogRequest = requests.find((request) =>
      Object.keys(request.questions).includes(catalogQuestionName("R-1", "aggregation")),
    );
    // 原文が、目録の点検の state に届く
    expect(catalogRequest?.state).toMatchObject({ source: SOURCE_TEXT });
    // 対象の要件の文が、問いの欄に入る
    const specified = catalogRequest?.questions[catalogQuestionName("R-1", "aggregation")];
    expect(specified?.instructions).toMatchObject({ requirement: "タスクを記録できる" });
  });

  // ── 依頼の枠の文を要件にしない（Issue #372）───────────────────────────

  it("枠の文を持つ依頼文で、枠の文を要件にしないまま P6 の照合を通って確定し、確定した仕様に framing も枠の要件も入らない", async () => {
    const recording = createRecordingClient([
      structured(FRAMING_REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [confirmQuestionName("S-1")]: noul(0.9),
      [confirmQuestionName("S-2")]: noul(0.95),
      [confirmQuestionName("S-3")]: noul(0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder, { source: FRAMING_SOURCE }));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 枠の文は要件にしないので、要件は R-1・R-2 のまま（枠の要件が増えない）
    expect(result.plan.requirements.map((requirement) => requirement.id)).toEqual(["R-1", "R-2"]);
    // 確定した仕様に framing は入らない（`@musunest/appspec-schema` の型を変えない）
    expect(Object.keys(result.plan)).not.toContain("framing");
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  // ── 要件の位置をコードが引用から求める（Issue #382）────────────────────

  it("位置がずれた（引用は正しい）要件の偽物の応答で、Plan が確定し、確定した仕様の要件の出どころが正しい位置を指す", async () => {
    const shifted = {
      ...REQUIREMENT_LIST_OUTPUT,
      requirements: REQUIREMENT_LIST_OUTPUT.requirements.map((requirement) => ({
        ...requirement,
        position: { start: requirement.position.start + 1, end: requirement.position.end + 1 },
      })),
    };
    const recording = createRecordingClient([
      structured(shifted),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 出どころが、直した位置の指す原文の文（S-1・S-2）を指す
    expect(result.plan.requirements.find((requirement) => requirement.id === "R-1")?.origin.input_id).toBe("S-1");
    expect(result.plan.requirements.find((requirement) => requirement.id === "R-2")?.origin.input_id).toBe("S-2");
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("原文に無い引用（言い換え）の要件が残ると、Plan が確定しない", async () => {
    const paraphrase = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: "タスクを登録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge(catalogAnswers());

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    // 引用の落ちが残ったまま確定しない
    expect(result.kind).not.toBe("confirmed");
    if (result.kind !== "cannot-confirm") return;
    expect(result.openIssues.some((issue) => issue.text.includes("原文に見つからない"))).toBe(true);
  });
});

// ── Issue #397：Plan が止まった理由を、値を含めずに記録と入口の出力に残す ──────────

const ANSWER_NONE: PlanResponder = {
  async answer() {
    return { kind: "answers", answers: [] };
  },
  async confirm() {
    return "build";
  },
};

const ALL_RECOMMENDED: PlanResponder = {
  async answer() {
    return { kind: "all-recommended" };
  },
  async confirm() {
    return "build";
  },
};

/** api の誤りを模す（種類だけを持つ。本文は残さない） */
function invalidRequestError(code: string, message = "要求が不正です"): Error {
  return Object.assign(new Error(message), { kind: "invalidRequest", code });
}

/** 未完了の応答を模す（理由だけを持つ） */
function incompleteError(reason: string): Error {
  return Object.assign(new Error("応答が完了していません"), { kind: "incomplete", reason, usage: undefined });
}

/** `failAt` 回目の構造化出力の呼び出しでだけ誤りを投げる偽物の呼び出し */
function clientThrowingAt(
  recorded: readonly RecordedCall[],
  failAt: number,
  makeError: () => Error,
): LlmClient {
  const inner = createRecordingClient(recorded);
  let calls = 0;
  return {
    async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
      calls += 1;
      if (calls === failAt) throw makeError();
      return inner.client.callStructured<T>(request);
    },
    async callWithTools(request: LlmToolRequest): Promise<LlmToolResponse> {
      return inner.client.callWithTools(request);
    },
  };
}

/** 3 文の原文（R-1・R-2 が最初の 2 文だけを覆う） */
const THREE_SOURCE = "タスクを記録する。件数を合計する。印を出す。";
const THREE_REQUIREMENTS = {
  requirements: [
    { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する。", position: { start: 0, end: 9 } },
    { id: "R-2", text: "件数を合計できる", quote: "件数を合計する。", position: { start: 9, end: 17 } },
  ],
  framing: [],
  decisions: [],
  unresolved: [],
};

describe("Plan が止まった理由を、値を含めずに残す（Issue #397）", () => {
  it("P3 で文書に無い制約 ID・空の制約 ID で止まると、failure.problems に添字つきの欄と分類が残る", async () => {
    const badSurface = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["文書に無い ID"], reason: "理由", alternative: "代案" },
        { id: "U-2", requirementId: "R-2", part: "部分", constraintIds: [], reason: "理由", alternative: "代案" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(badSurface),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toEqual([
      { field: "unwritable[0].constraintIds", code: "constraint-id-unknown" },
      { field: "unwritable[1].constraintIds", code: "constraint-id-missing" },
    ]);
  });

  it("P4 の形の誤りで止まると、分類が残る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured({ questions: "並びでない" }),
      structured({ questions: "並びでない" }),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("questions");
    expect(result.failure?.kind).toBe("malformed");
    expect(result.failure?.problems).toEqual([{ field: "questions", code: "shape" }]);
  });

  it("P2 のやり直し後に覆われていない原文が残ると、目録・P3・P4 を呼ばずに cannot-confirm になる（Issue #440）", async () => {
    // 3 文の原文のうち、要件が前の 2 文だけを覆う（最後の 1 文がコードの落ちとして残る）
    const recording = createRecordingClient([
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    let answerCalls = 0;
    let confirmCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        confirmCalls += 1;
        return "build";
      },
    };

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge(catalogAnswers()), responder, { source: THREE_SOURCE }),
    );

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 理由は引用の落ちと同じ写し方で、覆われていない原文の落ちとして残る
    expect(result.reasons).toEqual([{ source: "reverse-check", code: "uncovered-source", path: "source[*]" }]);
    expect(result.openIssues).toEqual([]);
    // 目録・P3・P4 は呼ばれない（段の記録に無い）
    const stageIds = result.stages.map((stage) => stage.stage);
    expect(stageIds).not.toContain("catalog");
    expect(stageIds).not.toContain("surface");
    expect(stageIds).not.toContain("questions");
    // 答える役も確認の役も呼ばれない
    expect(answerCalls).toBe(0);
    expect(confirmCalls).toBe(0);
    // 往復の記録の内訳（G1a）に、覆われていない原文の件数（コードが見つけた分）が残る
    expect(result.requirementsDiagnosis.rounds).toHaveLength(2);
    expect(result.requirementsDiagnosis.unmet).toEqual({
      quoteNotFound: 0,
      positionMismatch: 0,
      uncoveredSource: { code: 1, conversation: 0 },
    });
  });

  it("会話が挙げた覆われていない原文だけがやり直し後も残っても、cannot-confirm になる（Issue #440）", async () => {
    // 要件が原文の 2 文を位置で覆うので、コードの落ちは無い
    const coveredList = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    // 会話が挙げた、覆われていない部分（コードの落ちとは重ならない）
    const conversation = { uncovered: [{ start: 0, end: 8 }] };
    const recording = createRecordingClient([
      structured(coveredList),
      structured(conversation),
      // 確かめ役が保つので、指摘は残り、今までどおり止まる（Issue #967）
      structured(FINDING_MISSING),
      structured(coveredList),
      structured(conversation),
      structured(FINDING_MISSING),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "reverse-check", code: "uncovered-source", path: "source[*]" }]);
    expect(result.openIssues).toEqual([]);
    expect(result.stages.map((stage) => stage.stage)).not.toContain("catalog");
    // コードの分は 0、会話が挙げた分だけが残る（案 A）
    expect(result.requirementsDiagnosis.unmet).toEqual({
      quoteNotFound: 0,
      positionMismatch: 0,
      uncoveredSource: { code: 0, conversation: 1 },
    });
  });

  it("残りの問数に収まる重大でない事項を聞かない応答は、覆いの検査でやり直し、2 回続けば段の失敗になる（Issue #419）", async () => {
    const surface = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "問い a", critical: true },
        { id: "OI-b", requirementId: "R-1", text: "問い b", critical: false },
      ],
      unwritable: [],
    };
    // 重大な OI-a は聞くが、残り 10 問に収まる重大でない OI-b を聞かない応答
    const questions = {
      questions: [
        {
          id: "Q-a",
          openIssueId: "OI-a",
          text: "問い a",
          choices: [
            { id: "c1", text: "こちら" },
            { id: "c2", text: "あちら" },
          ],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questions),
      // やり直しも同じ応答 → 2 回続くので段の失敗
      structured(questions),
    ]);

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({ ...catalogAnswers(), ...coverAnswers("A:Q1-1") }), ALL_RECOMMENDED),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("questions");
    expect(result.failure?.kind).toBe("malformed");
    expect(result.failure?.problems).toEqual([{ field: "questions", code: "question-coverage" }]);
  });

  it("残りの問数に全事項が収まらない設定で、重大でない事項だけが残れば cannot-confirm（noncritical-without-default）になり、P6 を呼ばない（Issue #408・#419）", async () => {
    // 開いている事項 11 件（すべて重大でない）が、残りの問数 10 に収まらない
    const surface = {
      ambiguities: Array.from({ length: 11 }, (_value, index) => ({
        id: `OI-${index + 1}`,
        requirementId: "R-1",
        text: `問い ${index + 1}`,
        critical: false,
      })),
      unwritable: [],
    };
    // P4 は残りの問数の範囲で 10 件を聞く（覆いは収まらないので重大だけでよい）
    const questions = {
      questions: Array.from({ length: 10 }, (_value, index) => ({
        id: `Q-${index + 1}`,
        openIssueId: `OI-${index + 1}`,
        text: `問い ${index + 1}`,
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      })),
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questions),
    ]);

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) }), ANSWER_NONE),
    );

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 重大でない事項だけが既定の無いまま残った
    expect(result.reasons).toEqual([{ source: "session", code: "noncritical-without-default", path: "open_issues" }]);
    // P6（confirm の段）を呼ばない
    expect(result.stages.some((stage) => stage.stage === "confirm")).toBe(false);
  });

  it("重大な事項が残れば、既存の上限の分類を保つ（noncritical-without-default に置き換えない）", async () => {
    const surface = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "問い a", critical: true },
        { id: "OI-b", requirementId: "R-1", text: "問い b", critical: false },
      ],
      unwritable: [],
    };
    // 重大な OI-a と重大でない OI-b の両方を聞く（残り 10 問に収まるので全部を覆う。Issue #419）。
    // 答える役は答えないので、どちらも閉じずに上限まで往復して残る
    const questions = {
      questions: [
        {
          id: "Q-a",
          openIssueId: "OI-a",
          text: "問い a",
          choices: [
            { id: "c1", text: "こちら" },
            { id: "c2", text: "あちら" },
          ],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
        {
          id: "Q-b",
          openIssueId: "OI-b",
          text: "問い b",
          choices: [
            { id: "c1", text: "こちら" },
            { id: "c2", text: "あちら" },
          ],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questions),
      structured(questions),
      structured(questions),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 重大な事項が残っているので、理由の分類は今までの上限の分類（往復の上限）のまま
    expect(result.reasons).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
    expect(result.openIssues.map((issue) => issue.id)).toContain("OI-a");
    // P6（confirm の段）を呼ばない
    expect(result.stages.some((stage) => stage.stage === "confirm")).toBe(false);
  });

  it("逆照合の落ちは source: reverse-check として残る", async () => {
    const paraphrase = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: "タスクを登録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
      // 来歴だけの落ちなので Plan の経路は引用の修復を通る（Issue #917）。同じ引用を返して直さない
      structured({ repairs: [{ index: 0, quote: "タスクを登録する", position: { start: 0, end: 8 } }] }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([
      { source: "reverse-check", code: "quote-not-found", path: "requirements[*].quote" },
    ]);
  });

  it("往復の制御の落ちは source: session として、reverse-check と区別できる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
  });

  it("往復の制御の理由は、質問数の上限・往復数の上限・重大な事項があるのに問いが無い・重大でない事項だけ、で区別できる", () => {
    const question = (id: string) => ({
      id,
      openIssueId: "OI",
      revision: 1,
      text: "問い",
      choices: [
        { id: "c1", text: "こちら" },
        { id: "c2", text: "あちら" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    });
    const turnWith = (count: number): PlanTurn => ({
      questions: Array.from({ length: count }, (_value, index) => question(`Q-${index}`)),
      answers: [],
    });
    const critical: PlanOpenIssue = { id: "OI", text: "重大な事項", critical: true, status: "open" };
    const noncritical: PlanOpenIssue = { id: "OI", text: "重大でない事項", critical: false, status: "open" };
    expect(sessionCannotConfirmReason([turnWith(AGENT_LIMITS.planQuestions)], [critical]).code).toBe(
      "question-limit",
    );
    expect(
      sessionCannotConfirmReason([turnWith(1), turnWith(1), turnWith(1)], [critical]).code,
    ).toBe("round-trip-limit");
    expect(sessionCannotConfirmReason([turnWith(1)], [critical]).code).toBe("critical-no-question");
    expect(sessionCannotConfirmReason([turnWith(1)], [critical]).source).toBe("session");
    // 残った事項が重大でないものだけなら `noncritical-without-default`（Issue #408）
    expect(sessionCannotConfirmReason([turnWith(1)], [noncritical]).code).toBe("noncritical-without-default");
    // 重大な事項が 1 つでも混ざれば、今までの分類を保つ
    expect(sessionCannotConfirmReason([turnWith(1)], [critical, noncritical]).code).toBe("critical-no-question");
  });

  it("P1/P2 の各呼び出しで止まると、operation と有限の分類が残る", async () => {
    // 要件にする（依頼文が長すぎる＝打ち切り）
    const long = "あ".repeat(AGENT_LIMITS.requestTextChars + 1);
    const limitRun = await runPlan(
      makePlanInput(createRecordingClient([]).client, createFakeJudge({}), ANSWER_NONE, { source: long }),
    );
    expect(limitRun.kind).toBe("stopped");
    if (limitRun.kind === "stopped") {
      expect(limitRun.failure).toEqual({
        stage: "requirements",
        kind: "limit",
        problems: [{ field: "limit", code: "limit-request-text" }],
        operation: "requirements",
      });
    }

    // 逆照合（① は通り、①' で要求の誤り）
    const reverseCheck = await runPlan(
      makePlanInput(
        clientThrowingAt([structured(REQUIREMENT_LIST_OUTPUT)], 2, () => invalidRequestError("invalid_json_schema")),
        createFakeJudge({}),
        ANSWER_NONE,
      ),
    );
    expect(reverseCheck.kind).toBe("stopped");
    if (reverseCheck.kind === "stopped") {
      expect(reverseCheck.failure?.operation).toBe("reverse-check");
      expect(reverseCheck.failure?.problems).toEqual([
        { field: "invalidRequest.code", code: "invalid_json_schema" },
      ]);
    }

    // 要件にするのやり直し（①' で落ちが出て、① の 2 回目で要求の誤り）
    const redo = await runPlan(
      makePlanInput(
        clientThrowingAt([structured(THREE_REQUIREMENTS), structured(REVERSE_CHECK_OUTPUT)], 3, () =>
          invalidRequestError("invalid_json_schema"),
        ),
        createFakeJudge({}),
        ANSWER_NONE,
        { source: THREE_SOURCE },
      ),
    );
    expect(redo.kind).toBe("stopped");
    if (redo.kind === "stopped") expect(redo.failure?.operation).toBe("requirements-redo");

    // 逆照合のやり直し（①' の 2 回目で要求の誤り）
    const redoReverse = await runPlan(
      makePlanInput(
        clientThrowingAt(
          [structured(THREE_REQUIREMENTS), structured(REVERSE_CHECK_OUTPUT), structured(THREE_REQUIREMENTS)],
          4,
          () => invalidRequestError("invalid_json_schema"),
        ),
        createFakeJudge({}),
        ANSWER_NONE,
        { source: THREE_SOURCE },
      ),
    );
    expect(redoReverse.kind).toBe("stopped");
    if (redoReverse.kind === "stopped") expect(redoReverse.failure?.operation).toBe("reverse-check-redo");
  });

  it("一覧に無い分類・API の誤りの種類・打ち切りの理由は other になる", async () => {
    expect(planDiagnosisCode("知らない分類")).toBe("other");
    expect(planDiagnosisCode("shape")).toBe("shape");
    expect(planDiagnosisCode(undefined)).toBe("other");

    const unknownApi = await runPlan(
      makePlanInput(
        clientThrowingAt([], 1, () => invalidRequestError("知らない_api_code")),
        createFakeJudge({}),
        ANSWER_NONE,
      ),
    );
    expect(unknownApi.kind).toBe("stopped");
    if (unknownApi.kind === "stopped") {
      expect(unknownApi.failure?.problems).toEqual([{ field: "invalidRequest.code", code: "other" }]);
    }

    const unknownReason = await runPlan(
      makePlanInput(
        clientThrowingAt([], 1, () => incompleteError("知らない_reason")),
        createFakeJudge({}),
        ANSWER_NONE,
      ),
    );
    expect(unknownReason.kind).toBe("stopped");
    if (unknownReason.kind === "stopped") {
      expect(unknownReason.failure).toEqual({
        stage: "requirements",
        kind: "incomplete",
        problems: [{ field: "incomplete.reason", code: "other" }],
        operation: "requirements",
      });
    }
  });

  it("値が漏れない：API の誤りの種類と生の文は、診断と止まった理由の行に出ない", async () => {
    const apiMark = "MARK_API_CODE_QQQ";
    const messageMark = "MARK_MESSAGE_WWW";
    const result = await runPlan(
      makePlanInput(
        clientThrowingAt([], 1, () => invalidRequestError(apiMark, messageMark)),
        createFakeJudge({}),
        ANSWER_NONE,
      ),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(JSON.stringify(result.failure)).not.toContain(apiMark);
    expect(JSON.stringify(result.failure)).not.toContain(messageMark);
    expect(planStopReasonLine(result)).not.toContain(apiMark);
    expect(planStopReasonLine(result)).toContain("other");
  });

  it("値が漏れない：モデルの出力の ID は理由に出ないが、既存の欄（未解決の事項）は値を残す", async () => {
    const quoteMark = "MARK_QUOTE_ZZZ";
    const paraphrase = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: `${quoteMark}する`, position: { start: 0, end: quoteMark.length + 2 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
      // 来歴だけの落ちなので Plan の経路は引用の修復を通る（Issue #917）。同じ引用を返して直さない
      structured({ repairs: [{ index: 0, quote: `${quoteMark}する`, position: { start: 0, end: quoteMark.length + 2 } }] }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(JSON.stringify(result.reasons)).not.toContain(quoteMark);
    expect(planStopReasonLine(result)).not.toContain(quoteMark);
    // 既存の欄（未解決の事項の文）は、今までどおり値を残す
    expect(JSON.stringify(result.openIssues)).toContain(quoteMark);
  });

  it("値が漏れない：生の path は既知の欄と配列の位置から組み直される", () => {
    const pathMark = "MARK_PATH_EEE";
    expect(planDiagnosisField(`inputs.${pathMark}`)).not.toContain(pathMark);
    expect(planDiagnosisField(`inputs.${pathMark}`)).toBe("inputs.*");
    expect(planDiagnosisField("unwritable[0].constraintIds")).toBe("unwritable[0].constraintIds");
    expect(planDiagnosisField("open_issues[2].status")).toBe("open_issues[2].status");
  });

  it("値が漏れない：確定した仕様には、原文の目印が今までどおり残る", async () => {
    const sourceMark = "MARK_SOURCE_XYZ";
    const leakSource = `タスクを記録する。件数を合計する。${sourceMark}を出す。`;
    const s1 = "タスクを記録する。";
    const s2 = "件数を合計する。";
    const s3 = `${sourceMark}を出す。`;
    const pos = (quote: string) => {
      const start = leakSource.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const leakList = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: s1, position: pos(s1) },
        { id: "R-2", text: "合計できる", quote: s2, position: pos(s2) },
        { id: "R-3", text: "印を出せる", quote: s3, position: pos(s3) },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(leakList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswersFor(["R-1", "R-2", "R-3"]),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
      [confirmQuestionName("S-3")]: noul(0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE, { source: leakSource }));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 確定した仕様（既存の保存が認められた欄）には、原文の目印が残る
    expect(JSON.stringify(result.plan)).toContain(sourceMark);
    expect(planStopReasonLine(result)).toBe("");
  });
});

// ── 制約 ID の正規化（確認の前・SHA を計算する前。Issue #398）──────────────────

/** P3 の申告（書けない）に、記号つきの見出しを制約 ID として使う */
const SURFACE_UNWRITABLE_SYMBOL = {
  ambiguities: [],
  unwritable: [
    {
      id: "U-1",
      requirementId: "R-2",
      part: "補助の値の並べ替え",
      constraintIds: ["### computed"],
      reason: "宣言に欄が無い",
      alternative: "題名を画面の見出しとして置く",
    },
  ],
};

/** 確定した Plan の根拠の ID だけを差し替え、SHA を計算し直す（保存されていた Plan を模す） */
async function withConstraintId(plan: ConfirmedPlan, id: string): Promise<ConfirmedPlan> {
  const accepted_unwritable = plan.accepted_unwritable.map((entry) => ({
    ...entry,
    basis: { ...entry.basis, constraint_id: id },
  }));
  const sha256 = await planDigest({ ...plan, accepted_unwritable });
  return { ...plan, accepted_unwritable, confirmation: { ...plan.confirmation, sha256 } };
}

/** 記号つきの見出しを根拠にした Plan を、確認まで進めて返す */
async function planWithSymbolConstraint(): Promise<{
  readonly result: PlanResult;
  readonly views: readonly PlanConfirmationView[];
}> {
  const recording = createRecordingClient([
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(SURFACE_UNWRITABLE_SYMBOL),
  ]);
  const views: PlanConfirmationView[] = [];
  const responder: PlanResponder = {
    async answer() {
      return { kind: "answers", answers: [] };
    },
    async confirm(view) {
      views.push(view);
      return "build";
    },
  };
  const judge = createFakeJudge({
    ...catalogAnswers(),
    ...coverAnswersFor([]),
    // 申告 1 件を、語彙の穴で裏付けありと点検する（Issue #432。点検の答えを足すだけで緑）
    [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
    [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
  });
  const result = await runPlan(makePlanInput(recording.client, judge, responder));
  return { result, views };
}

describe("制約 ID の正規化（確認の前・SHA を計算する前。Issue #398）", () => {
  it("P3 の申告の根拠と、確認の役が受け取る根拠が、正規化後の ID になる", async () => {
    const { result, views } = await planWithSymbolConstraint();
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 確定した Plan の根拠は正規化後（### computed → computed）
    expect(result.plan.accepted_unwritable[0]?.basis.constraint_id).toBe("computed");
    // 確認の役が受け取る根拠も正規化後
    expect(views[0]?.unwritable[0]?.basis.constraint_id).toBe("computed");
    // 確定した同じ Plan が、確定した仕様の検査を通り、内容と SHA が一致する（Build へ渡るもの）
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    expect(await isConfirmationValid(result.plan)).toBe(true);
    expect(result.plan.confirmation.sha256).toBe(await planDigest(result.plan));
  });

  it("確定済みの記号つきの ID を持つ Plan を読み込んでも、元の内容と保存した内容を書き換えない", async () => {
    const { result } = await planWithSymbolConstraint();
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 「保存されていた」Plan（記号つきの ID と、それに合う SHA）を作る
    const saved = await withConstraintId(result.plan, "### computed");
    const before = JSON.stringify(saved);
    expect(await checkConfirmedPlan(saved)).toEqual([]);
    expect(await isConfirmationValid(saved)).toBe(true);
    // 読み込んでも書き換えない（元の内容も、保存した内容も）
    expect(JSON.stringify(saved)).toBe(before);
  });

  it("確認のあとに ID を変えた Plan は、確認が失効する", async () => {
    const { result } = await planWithSymbolConstraint();
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const saved = await withConstraintId(result.plan, "### computed");
    // 確認のあとに ID だけを変える（SHA は計算し直さない）
    const changed: ConfirmedPlan = {
      ...saved,
      accepted_unwritable: saved.accepted_unwritable.map((entry) => ({
        ...entry,
        basis: { ...entry.basis, constraint_id: "computed" },
      })),
    };
    expect(await isConfirmationValid(saved)).toBe(true);
    expect(await isConfirmationValid(changed)).toBe(false);
    expect(await checkConfirmedPlan(changed)).toEqual([
      {
        code: "confirmation_expired",
        path: "confirmation.sha256",
        message: "仕様の SHA-256 と一致しない（確認が失効している）",
      },
    ]);
  });
});

// ── Issue #405：質問 ID と答えの ID を往復をまたいで一意にする ──────────────────

/** 重大 1 件・重大でない 1 件を返す P3 の答え（2 往復させる） */
const SURFACE_MIX = {
  ambiguities: [
    { id: "OI-1", requirementId: "R-1", text: "誰の分を数えるか", critical: true },
    { id: "OI-2", requirementId: "R-1", text: "いつの分を数えるか", critical: false },
  ],
  unwritable: [],
};

/** 未解決の事項 1 つへの P4 の答え（2 往復とも LLM が同じ `id` を返す） */
const questionFor = (openIssueId: string) => ({
  id: "Q-1",
  openIssueId,
  text: "どうしますか",
  choices: [
    { id: "c1", text: "こちら" },
    { id: "c2", text: "あちら" },
  ],
  recommended: { choiceId: "c1", reason: "依頼に沿う" },
  allowFreeText: true,
});

/**
 * 1 往復目の P4 の答え。**残り 10 問に収まるので、重大な OI-1 と重大でない OI-2 の両方を聞く**
 * （Issue #419 の覆いの検査）。ID は LLM が別々の `Q-1`・`Q-2` を返し、コードが `Q<版>-<n>` に組み直す。
 */
const ROUND_1_QUESTION = {
  questions: [
    { ...questionFor("OI-1"), id: "Q-1" },
    { ...questionFor("OI-2"), id: "Q-2" },
  ],
};
const ROUND_2_QUESTION = { questions: [questionFor("OI-2")] };

describe("質問 ID と答えの ID を往復をまたいで一意にする（Issue #405）", () => {
  it("答えの ID が空なら、質問 ID と版と選択肢が正しくても採られない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        if (round === 1) {
          const question = request.questions[0];
          // 質問 ID・版・選択肢は正しいが、答えの ID が空 ——採られない（質問 ID と版と選択肢が正しくても）
          return {
            kind: "answers",
            answers: [{ id: "", questionId: question?.id ?? "", revision: question?.revision ?? 1, choiceId: "c1" }],
          };
        }
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswers("A:Q2-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(round).toBe(2);
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const answerIds = result.plan.inputs.filter((input) => input.kind === "answer").map((input) => input.id);
    // 空の ID の答えは、入力・要件・事項の解決に入らない。次の往復の推奨の答えだけが残る
    expect(answerIds).toEqual(["A:Q2-1"]);
    expect(result.plan.requirements.map((requirement) => requirement.id)).not.toContain("R:A:Q1-1");
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-extra")?.resolution?.answer_id).toBe("A:Q2-1");
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("2 往復とも同じ質問 ID と答えの ID でも、ID が重ならず、組み直した ID で確定する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(ROUND_2_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        // 2 往復とも、答える役は同じ答えの ID（A-1）を返す。コードが組み直す（Issue #405）
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    // 質問 ID が `Q<版>-<n>`（1 往復目は `Q1-1`・`Q1-2`、2 往復目は `Q2-1`）。往復をまたいで重ならない
    expect(asked.map((request) => request.questions.map((question) => question.id))).toEqual([
      ["Q1-1", "Q1-2"],
      ["Q2-1"],
    ]);
    const questionIds = result.plan.inputs.filter((input) => input.kind === "question").map((input) => input.id);
    const answerIds = result.plan.inputs.filter((input) => input.kind === "answer").map((input) => input.id);
    expect(questionIds).toEqual(["Q1-1", "Q1-2", "Q2-1"]);
    expect(answerIds).toEqual(["A:Q1-1", "A:Q2-1"]);
    // 答えの ID・解決の根拠・`R:A:…` の要件が、同じ組み直した ID を指す
    const requirementIds = result.plan.requirements.map((requirement) => requirement.id);
    expect(requirementIds).toContain("R:A:Q1-1");
    expect(requirementIds).toContain("R:A:Q2-1");
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-1")?.resolution?.answer_id).toBe("A:Q1-1");
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-2")?.resolution?.answer_id).toBe("A:Q2-1");
    // 答える役に渡った問いの数と、確定した仕様の問いの数が一致する（黙って捨てる分岐が無い）
    const askedTotal = asked.reduce((total, request) => total + request.questions.length, 0);
    expect(questionIds).toHaveLength(askedTotal);
  });

  it("2 往復目に、古い質問 ID と古い版の答えを返しても、どちらも要件にならない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(ROUND_2_QUESTION),
      structured(ROUND_2_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        const question = request.questions[0];
        if (round === 1) {
          return { kind: "answers", answers: [answerTo(question)] };
        }
        if (round === 2) {
          return {
            kind: "answers",
            answers: [
              // 1 往復目の質問 ID を指す答え
              { id: "A-1", questionId: "Q1-1", revision: 2, choiceId: "c1" },
              // 現在の質問 ID に古い版を付けた答え
              { id: "A-2", questionId: question?.id ?? "", revision: 1, choiceId: "c1" },
            ],
          };
        }
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q3-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    // 古い質問 ID・古い版の答えは、どちらも入力・要件・解決の根拠にならない
    const answerIds = result.plan.inputs.filter((input) => input.kind === "answer").map((input) => input.id);
    expect(answerIds).toEqual(["A:Q1-1", "A:Q3-1"]);
    expect(result.plan.requirements.map((requirement) => requirement.id)).not.toContain("R:A:Q2-1");
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-2")?.resolution?.answer_id).toBe("A:Q3-1");
  });

  it("同じ質問に 2 つの答えを返すと、どちらも採られず、事項が開いたまま残る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        const question = request.questions[0];
        if (round === 1) {
          return {
            kind: "answers",
            answers: [
              { id: "A-1", questionId: question?.id ?? "", revision: question?.revision ?? 1, choiceId: "c1" },
              { id: "A-2", questionId: question?.id ?? "", revision: question?.revision ?? 1, choiceId: "c2" },
            ],
          };
        }
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswers("A:Q2-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const answerIds = result.plan.inputs.filter((input) => input.kind === "answer").map((input) => input.id);
    // 同じ質問への 2 つの答えは、どちらも採られない。次の往復の推奨の答えだけが残る
    expect(answerIds).toEqual(["A:Q2-1"]);
    expect(result.plan.requirements.map((requirement) => requirement.id)).not.toContain("R:A:Q1-1");
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-extra")?.resolution?.answer_id).toBe("A:Q2-1");
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("同じ応答の中で質問 ID が重なると、1 回やり直し、2 回続くと malformed で止まり、ID の値が残らない", async () => {
    const mark = "MARK_DUP_QQQ";
    const questionOf = (text: string) => ({
      id: `Q-${mark}`,
      openIssueId: "OI-extra",
      text,
      choices: [
        { id: "c1", text: "こちら" },
        { id: "c2", text: "あちら" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    });
    const duplicated = { questions: [questionOf("問い a"), questionOf("問い b")] };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(duplicated),
      structured(duplicated),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure).toEqual({
      stage: "questions",
      kind: "malformed",
      problems: [{ field: "questions[1].id", code: "duplicate-question-id" }],
    });
    // 目印を含む重複 ID の文字列が、失敗の記録と停止の行のどこにも無い
    expect(JSON.stringify(result)).not.toContain(mark);
    expect(planStopReasonLine(result)).not.toContain(mark);
    expect(planStopReasonLine(result)).toContain("duplicate-question-id");
  });
});

// ── Issue #408：許可の表の既定で、未指定の事項を最初の往復から閉じる ──────────────

describe("許可の表の既定で、未指定の事項を最初の往復から閉じる（04 §3・Issue #408）", () => {
  it("表の観点がすべて適用条件に合うと、P4 も答える役も 0 回で既定で閉じ、確認の役の下書きと確定した仕様が一致する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    let answerCalls = 0;
    const views: PlanConfirmationView[] = [];
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm(view) {
        views.push(view);
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period", "current-period", "include-zero"] }),
      ...coverAnswersFor([]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // P4 も答える役も 0 回（`questions` の段の記録が無い）
    expect(answerCalls).toBe(0);
    expect(result.stages.some((stage) => stage.stage === "questions")).toBe(false);
    // decisions に `D:default:` の決定が並ぶ
    const defaults = result.plan.decisions.filter((decision) => decision.id.startsWith("D:default:"));
    expect(defaults.map((decision) => decision.id)).toEqual([
      "D:default:OI:catalog:R-1:period",
      "D:default:OI:catalog:R-1:current-period",
      "D:default:OI:catalog:R-1:include-zero",
    ]);
    // 事項が `resolution.decision_id` で解決する
    for (const decision of defaults) {
      const issueId = decision.id.slice("D:default:".length);
      const issue = result.plan.open_issues.find((candidate) => candidate.id === issueId);
      expect(issue?.status).toBe("resolved");
      expect(issue?.resolution?.decision_id).toBe(decision.id);
    }
    // 確定した仕様の検査の誤りが 0
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    expect(await isConfirmationValid(result.plan)).toBe(true);
    // 確認の役が受け取った下書きの decisions・open_issues と、確定した仕様のそれが一致する
    expect(views[0]?.plan.decisions).toEqual(result.plan.decisions);
    expect(views[0]?.plan.open_issues).toEqual(result.plan.open_issues);
    expect(views[0]?.closedByDefault.map((decision) => decision.id)).toEqual(defaults.map((one) => one.id));
    // 既定で閉じた事項の記録（事項 ID・観点 ID・値）
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
      { issueId: "OI:catalog:R-1:current-period", facetId: "current-period", value: "今の期間を含む" },
      { issueId: "OI:catalog:R-1:include-zero", facetId: "include-zero", value: "0 件の見出しも出す" },
    ]);
    // 既定を当てた仕様が Build に渡る（決定の文が、確定した仕様の decisions に入る）
    expect(result.plan.decisions.map((decision) => decision.subject)).toContain(defaults[0]?.subject);
    // 確認のあとに決定の値を変えた仕様は確認が失効する
    const changed: ConfirmedPlan = {
      ...result.plan,
      decisions: result.plan.decisions.map((decision) =>
        decision.id === "D:default:OI:catalog:R-1:period" ? { ...decision, value: "変えた値" } : decision,
      ),
    };
    expect(await isConfirmationValid(changed)).toBe(false);
    expect(await checkConfirmedPlan(changed)).toEqual([
      {
        code: "confirmation_expired",
        path: "confirmation.sha256",
        message: "仕様の SHA-256 と一致しない（確認が失効している）",
      },
    ]);
  });

  it("重大な事項と表の事項が混ざると、表の事項だけが既定で閉じ、P4 の入力に重大な事項だけが渡る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation", "period"] }),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswersFor(["A:Q1-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // P4 に渡った事項は、重大な aggregation だけ（表の period は既定で閉じている）
    expect(asked[0]?.questions.map((question) => question.openIssueId)).toEqual(["OI:catalog:R-1:aggregation"]);
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    // 既定で閉じた分は問数・往復を消費しない（出した問いは重大な 1 問だけ）
    expect(result.plan.inputs.filter((input) => input.kind === "question")).toHaveLength(1);
    const usedQuestions = asked.reduce((total, request) => total + request.questions.length, 0);
    expect(usedQuestions).toBe(1);
  });

  it("表の外の事項（権限・P3 の自由文・P1 の未解決）は既定では閉じず、問数が残れば P4 を呼ぶ", async () => {
    const listWithUnresolved = { ...REQUIREMENT_LIST_OUTPUT, unresolved: ["P1 の未解決"] };
    const surface = {
      ambiguities: [{ id: "OI-p3", requirementId: "R-1", text: "自由文の事項", critical: false }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(listWithUnresolved),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured({
        questions: [
          ...(questionsFor("OI:catalog:R-1:editable-by", "Q-1").questions as readonly object[]),
          ...(questionsFor("OI:unresolved:1", "Q-2").questions as readonly object[]),
          ...(questionsFor("OI-p3", "Q-3").questions as readonly object[]),
        ],
      }),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["editable-by"] }),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q1-2", "R:A:Q1-3"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2", "A:Q1-3"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    // 表の外の事項は既定では閉じない
    expect(result.closedByDefault).toEqual([]);
    // 問数が残っているので P4 を呼ぶ
    expect(asked.length).toBeGreaterThan(0);
  });

  it("上限で残る事項が重大でないものだけなら cannot-confirm（source: session・noncritical-without-default）で、P6 を呼ばない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R-1:editable-by")),
      structured(questionsFor("OI:catalog:R-1:editable-by")),
      structured(questionsFor("OI:catalog:R-1:editable-by")),
    ]);
    const responder: PlanResponder = ANSWER_NONE;
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["editable-by"] }),
      ...coverAnswersFor([]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "session", code: "noncritical-without-default", path: "open_issues" }]);
    expect(result.closedByDefault).toEqual([]);
    expect(result.stages.some((stage) => stage.stage === "confirm")).toBe(false);
  });

  it("モデルが同じ形（OI:catalog:）の ID を作った事項は、既定の対象にならない", async () => {
    const surface = {
      ambiguities: [{ id: "OI:catalog:R-1:period", requirementId: "R-1", text: "モデルが作った事項", critical: false }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questionsFor("OI:catalog:R-1:period")),
      structured(questionsFor("OI:catalog:R-1:period")),
      structured(questionsFor("OI:catalog:R-1:period")),
    ]);
    // 目録の答えはすべて「決まっている」（コードが作った事項は無い）
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.closedByDefault).toEqual([]);
    // 事項は開いたままである
    expect(result.openIssues.map((issue) => issue.id)).toContain("OI:catalog:R-1:period");
  });

  it("コードが作った事項と同じ ID を使い回した応答は、行を足す前に C1 で断られ、2 回続けば malformed で止まる（Issue #464）", async () => {
    const surface = {
      ambiguities: [{ id: "OI:catalog:R-1:period", requirementId: "R-1", text: "重複した事項", critical: false }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      // やり直しの 2 回目も同じ応答（使い回しのまま）→ malformed
      structured(surface),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...coverAnswersFor([]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    // 段の失敗は malformed で、分類は issue-id-reused
    expect(result.failure?.kind).toBe("malformed");
    expect(result.failure?.problems?.some((problem) => problem.code === "issue-id-reused")).toBe(true);
    // 断った件の記録（版 1・試行 1 と 2）。同じ ID が目録と仮の既定の両方に当たる
    expect(result.surfaceIdReuse).toEqual([
      { check: 1, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ catalog: 1, defaults: 1 }) },
      { check: 1, attempt: 2, responses: 1, distinctIds: 1, bySource: idReuseBySource({ catalog: 1, defaults: 1 }) },
    ]);
    // 行を足す前に断るので、P4 は呼ばない（衝突の停止にも至らない）
    expect(result.stages.some((stage) => stage.stage === "questions")).toBe(false);
    expect(result.openIssueConflicts.ids).toBe(0);
  });

  it("「全部推奨」でも、残りの問数に収まる重大でない事項を聞かない応答は、覆いの検査でやり直し、2 回続けば段の失敗になる（Issue #419）", async () => {
    const surface = {
      ambiguities: [
        { id: "OI-c", requirementId: "R-1", text: "重大な事項", critical: true },
        { id: "OI-n", requirementId: "R-1", text: "重大でない事項", critical: false },
      ],
      unwritable: [],
    };
    // P4 は重大な OI-c だけを聞き、残り 10 問に収まる重大でない OI-n を聞かない（やり直しも同じ）
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questionsFor("OI-c")),
      structured(questionsFor("OI-c")),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...coverAnswersFor(["A:Q1-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("questions");
    expect(result.failure?.kind).toBe("malformed");
    expect(result.failure?.problems).toEqual([{ field: "questions", code: "question-coverage" }]);
  });

  it("残りの問数に全事項が収まらない設定では、「全部推奨」でも未質問の表の外の事項を閉じない（Issue #408・#419）", async () => {
    // 重大 10 件 + 表の外の重大でない 1 件 = 11 件。残り 10 問に収まらないので、重大だけを求めればよい
    const surface = {
      ambiguities: [
        ...Array.from({ length: 10 }, (_value, index) => ({
          id: `OI-${index + 1}`,
          requirementId: "R-1",
          text: `重大 ${index + 1}`,
          critical: true,
        })),
        { id: "OI-n", requirementId: "R-1", text: "表の外の重大でない事項", critical: false },
      ],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(TEN_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...catalogAnswersFor(Array.from({ length: 10 }, (_value, index) => `R:A:Q1-${index + 1}`)),
      ...coverAnswersFor(Array.from({ length: 10 }, (_value, index) => `A:Q1-${index + 1}`)),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 推奨で答えた重大 10 件だけが閉じ、未質問の表の外の事項（OI-n）は閉じない
    expect(result.openIssues.map((issue) => issue.id)).toEqual(["OI-n"]);
    // 表の事項（period）は既定で閉じている
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    // 表の外の事項が残るので確定しない
    expect(result.reasons).toEqual([{ source: "session", code: "noncritical-without-default", path: "open_issues" }]);
  });

  it("問数 10・往復 3 の境界で、既定の閉じ方が上限を消費しない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(TEN_ISSUES_SURFACE),
      structured(TEN_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = ALL_RECOMMENDED;
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...catalogAnswersFor(Array.from({ length: 10 }, (_value, index) => `R:A:Q1-${index + 1}`)),
      ...coverAnswersFor(Array.from({ length: 10 }, (_value, index) => `A:Q1-${index + 1}`)),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 既定で閉じた分（period）は問数を消費しない
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    // 重大な 10 件はそのまま 10 問で聞く（既定の分を足した 11 問にはしない）
    expect(result.plan.inputs.filter((input) => input.kind === "question")).toHaveLength(AGENT_LIMITS.planQuestions);
    expect(result.plan.open_issues.every((issue) => issue.status === "resolved")).toBe(true);
  });
});

// ── Issue #447：P4 の形のやり直しに、前回の問題をデータで渡す ─────────────────

describe("P4 の形のやり直しに、前回の問題をデータで渡す（Issue #447）", () => {
  /** `<data name="…">…</data>` の中身を取り出す（データの欄ごとに確かめる） */
  const dataBlockOf = (input: string, name: string): string =>
    input.split(`<data name="${name}">`)[1]?.split("</data>")[0] ?? "";

  it("P4 が覆いの検査に 1 回落ちて 2 回目で通る走りでは、2 つ目の P4 の要求だけが塊を持ち、分類が question-coverage である", async () => {
    const surface = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "問い a", critical: true },
        { id: "OI-b", requirementId: "R-1", text: "問い b", critical: false },
      ],
      unwritable: [],
    };
    // 2 回目の応答は、重大な OI-a と、残り 10 問に収まる重大でない OI-b の両方を覆う
    const both = {
      questions: [
        ...(questionsFor("OI-a", "Q-1").questions as readonly object[]),
        ...(questionsFor("OI-b", "Q-2").questions as readonly object[]),
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      // P4 の 1 回目は重大な OI-a だけを聞き、収まるのに覆わない OI-b が残る（覆いの検査に落ちる）
      structured(questionsFor("OI-a", "Q-1")),
      structured(both),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q1-2"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    // 2 回目の応答が覆いの検査を通り、走りは確定まで進む（P4 の 2 回落ちの停止にはならない）
    expect(result.kind).toBe("confirmed");
    const p4 = recording.structured.filter((request) => request.schemaName === QUESTIONS_SCHEMA_NAME);
    expect(p4).toHaveLength(2);
    expect(p4[0]?.input).not.toContain("前回の形の問題");
    expect(p4[1]?.input).toContain("前回の形の問題");
    // 塊には、前回の問題の分類（question-coverage）が入る
    const problems = JSON.parse(dataBlockOf(p4[1]?.input ?? "", "前回の形の問題")) as readonly {
      readonly field: string;
      readonly code?: string;
    }[];
    expect(problems.some((problem) => problem.field === "questions" && problem.code === "question-coverage")).toBe(true);
    // 塊を持つ要求は、走り全体で 2 つ目の P4 の要求だけである
    expect(recording.structured.filter((request) => request.input.includes("前回の形の問題"))).toHaveLength(1);
  });
});

// ── Issue #419：目録の点検を P3 の前に回し、点検の結果を P3 に渡す ─────────────

describe("目録の点検を P3 の前に回し、点検の結果を P3 に渡す（04 §3 P3・Issue #419）", () => {
  /** `<data name="…">…</data>` の中身を取り出す（データの欄ごとに確かめる） */
  const dataBlockOf = (input: string, name: string): string =>
    input.split(`<data name="${name}">`)[1]?.split("</data>")[0] ?? "";

  it("P3 の要求のデータに、目録が点検した対象・開いている事項・仮に適用した既定が入り、値・理由はコードの定数で、依頼文の目印が入らない", async () => {
    const mark = "MARK_SOURCE_P3";
    const source = `${mark}する。件数を合計する。`;
    const pos = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: `${mark}する`, position: pos(`${mark}する`) },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: pos("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    // period を未指定にする → 既定が当たる（仮適用。まだ閉じない）
    const judge = createFakeJudge({ ...catalogUnspecifiedFor({ "R-1": ["period"] }), ...coverAnswersFor([]) });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE, { source }));

    expect(result.kind).toBe("confirmed");
    // 目録の段が P3 の段より前（段の記録）
    expect(result.stages.map((stage) => stage.stage).slice(0, 3)).toEqual(["requirements", "catalog", "surface"]);
    const request = recording.structured[2];
    expect(request).toBeDefined();
    if (request === undefined) return;
    const input = request.input;
    // 3 つの欄が別々の `<data name=` で入る
    expect(input).toContain('<data name="目録が点検した対象">');
    expect(input).toContain('<data name="開いている事項">');
    expect(input).toContain('<data name="仮に適用した既定">');
    // 開いている事項（コードが目録から作った事項）
    expect(dataBlockOf(input, "開いている事項")).toContain("OI:catalog:R-1:period");
    // 仮に適用した既定（値・理由はコードの定数）
    const defaults = dataBlockOf(input, "仮に適用した既定");
    expect(defaults).toContain("期間の条件を足さない");
    expect(defaults).toContain("語彙の意味");
    expect(defaults).toContain("OI:catalog:R-1:period");
    // 3 つの新しい欄に、依頼文の目印が入らない（依頼文・答えの本文を渡さない）
    for (const name of ["目録が点検した対象", "開いている事項", "仮に適用した既定"]) {
      expect(dataBlockOf(input, name)).not.toContain(mark);
    }
  });

  it("偽物の P3 が、仮に適用した既定と同じ決めどころの自由文の事項を返しても、閉じず・落とさず、開いた事項として P4 に渡る", async () => {
    // 目録は period を未指定にする（既定は仮適用）。P3 は同じ決めどころ（期間）を自由文で挙げる
    const surface = {
      ambiguities: [{ id: "OI-free", requirementId: "R-1", text: "期間のことを決めたい", critical: false }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questionsFor("OI-free")),
      structured(questionsFor("OI-free")),
      structured(questionsFor("OI-free")),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({ ...catalogUnspecifiedFor({ "R-1": ["period"] }), ...coverAnswersFor([]) });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 自由文の事項（OI-free）は、既定と決めどころが同じでも、コードが閉じない・落とさない
    expect(result.openIssues.map((issue) => issue.id)).toContain("OI-free");
    // 開いた事項として P4 に渡る（自動で閉じない）
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0]?.questions.map((question) => question.openIssueId)).toContain("OI-free");
    // 目録が作った period の事項だけが、既定で確定して閉じている
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
  });

  it("目録の門が判定不明の要件と、当てはまらないと判定した要件で、P3 の重大な事項が開いたまま残れば確定しない", async () => {
    // R-1: 門の答えが範囲の外（不明）→ 集計の観点は判定不明。R-2: 当てはまりを閾値未満（当てはまらない）
    const answers: Record<string, JudgeAnswer> = {
      [catalogGateQuestionName("R-1")]: noul(1.5),
      [catalogGateQuestionName("R-2")]: noul(1),
    };
    for (const facet of CATALOG_FACETS) {
      answers[catalogAppliesQuestionName("R-1", facet.id)] = noul(1);
      answers[catalogQuestionName("R-1", facet.id)] = noul(1);
      answers[catalogAppliesQuestionName("R-2", facet.id)] = noul(0.1);
      answers[catalogQuestionName("R-2", facet.id)] = noul(0);
    }
    const surface = {
      ambiguities: [{ id: "OI-crit", requirementId: "R-1", text: "重大な曖昧さ", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questionsFor("OI-crit")),
      structured(questionsFor("OI-crit")),
      structured(questionsFor("OI-crit")),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(answers), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 重大な事項 OI-crit が開いたまま残る（目録の一覧は抑制の根拠にしない）
    expect(result.openIssues.map((issue) => issue.id)).toContain("OI-crit");
    // 一覧では、R-1 の集計の観点が「判定不明」、R-2 の観点が「当てはまらない」
    const request = recording.structured[2];
    const targets = dataBlockOf(request?.input ?? "", "目録が点検した対象");
    expect(targets).toContain("判定不明");
    expect(targets).toContain("当てはまらない");
  });
});

// ── Issue #430：P1/P2 の往復ごとの落ちの内訳を結果に残す ─────────────────

/** 落ち 0 件の内訳（Issue #430） */
const ZERO_MISS_COUNTS = { quoteNotFound: 0, positionMismatch: 0, uncoveredSource: { code: 0, conversation: 0 } };

/** 条件の指摘の件数が 0 のときの記録（Issue #948） */
const ZERO_CONDITION_COUNTS = {
  rawCount: 0,
  matched: 0,
  unbound: 0,
  missing: 0,
  invalid: 0,
  kinds: {
    target: 0,
    negation: 0,
    exception: 0,
    time: 0,
    deadline: 0,
    quantity: 0,
    scope: 0,
    wording: 0,
    "shared-modifier": 0,
    "reference-source": 0,
    other: 0,
    unclear: 0,
  },
};
const ZERO_CONDITION_FINDINGS = {
  whole: ZERO_CONDITION_COUNTS,
  remaining: ZERO_CONDITION_COUNTS,
  other: ZERO_CONDITION_COUNTS,
  orphans: 0,
};

describe("P1/P2 の往復ごとの落ちの内訳を結果に残す（Issue #430）", () => {
  it("確定した結果にも内訳があり、落ちが無ければ往復 1 つで全部 0 になる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    // 落ちが無いので、往復は 1 つだけ、種類ごと・出どころごとに全部 0（Issue #430）
    expect(result.requirementsDiagnosis).toEqual({
      rounds: [
        {
          misses: ZERO_MISS_COUNTS,
          droppedBlankMisses: 0,
          sentenceCount: 2,
          requirementCount: 2,
          sentences: [
            { sentence: 1, requirements: [1], framing: false },
            { sentence: 2, requirements: [2], framing: false },
          ],
          missEntries: [],
          fix: "initial",
          conditionFindings: ZERO_CONDITION_FINDINGS,
        },
      ],
      redone: false,
      unmet: ZERO_MISS_COUNTS,
    });
  });

  it("確定できない結果（逆照合の落ち）でも、往復ごとの内訳と unmet の内訳が残る", async () => {
    const paraphrase = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: "タスクを登録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
      // 来歴だけの落ちなので Plan の経路は引用の修復を通る（Issue #917）。直らない引用を返す
      structured({ repairs: [{ index: 0, quote: "タスクを登録する", position: { start: 0, end: 8 } }] }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    // 往復 2（初回 + 修復）。修復後の往復 2 の内訳と unmet の内訳が一致する（Issue #917 で全体の作り直しを
    // 通らない——`redone` は false、`repaired` が真）
    expect(result.requirementsDiagnosis.redone).toBe(false);
    expect(result.requirementsDiagnosis.rounds).toHaveLength(2);
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual(["initial", "quote-repair"]);
    expect(result.requirementsDiagnosis.rounds[1]?.misses).toEqual(result.requirementsDiagnosis.unmet);
    expect(result.requirementsDiagnosis.unmet).toEqual({
      quoteNotFound: 1,
      positionMismatch: 0,
      uncoveredSource: { code: 0, conversation: 0 },
    });
  });

  it("確定できない結果（P2 の覆いの落ち）でも、往復ごとの内訳が残る", async () => {
    const recording = createRecordingClient([
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source: THREE_SOURCE }),
    );

    expect(result.kind).toBe("cannot-confirm");
    // 覆われていない原文の文（コードが見つけた分）が、やり直し後も残っている
    expect(result.requirementsDiagnosis.unmet).toEqual({
      quoteNotFound: 0,
      positionMismatch: 0,
      uncoveredSource: { code: 1, conversation: 0 },
    });
  });

  it("止まった結果では、止まるまでに終えた往復の分だけの内訳がある", async () => {
    // ① で止まる → 往復は 0
    const atRequirements = await runPlan(
      makePlanInput(clientThrowingAt([], 1, () => invalidRequestError("invalid_json_schema")), createFakeJudge({}), ANSWER_NONE),
    );
    expect(atRequirements.kind).toBe("stopped");
    expect(atRequirements.requirementsDiagnosis.rounds).toEqual([]);

    // ①' で止まる → 往復は 0（初回の逆照合が終わっていない）
    const atReverseCheck = await runPlan(
      makePlanInput(
        clientThrowingAt([structured(REQUIREMENT_LIST_OUTPUT)], 2, () => invalidRequestError("invalid_json_schema")),
        createFakeJudge({}),
        ANSWER_NONE,
      ),
    );
    expect(atReverseCheck.kind).toBe("stopped");
    expect(atReverseCheck.requirementsDiagnosis.rounds).toEqual([]);

    // ① のやり直しで止まる → 往復 1（初回の逆照合まで終えた）
    const atRedo = await runPlan(
      makePlanInput(
        clientThrowingAt([structured(THREE_REQUIREMENTS), structured(REVERSE_CHECK_OUTPUT)], 3, () =>
          invalidRequestError("invalid_json_schema"),
        ),
        createFakeJudge({}),
        ANSWER_NONE,
        { source: THREE_SOURCE },
      ),
    );
    expect(atRedo.kind).toBe("stopped");
    expect(atRedo.requirementsDiagnosis.rounds).toHaveLength(1);
    // ① のやり直し**自体**が失敗したので、やり直しは終えていない（Issue #430 の直し）
    expect(atRedo.requirementsDiagnosis.redone).toBe(false);

    // ①' のやり直しで止まる → 往復 1。① のやり直しは成功しているので、やり直しは終えている
    const atRedoReverse = await runPlan(
      makePlanInput(
        clientThrowingAt(
          [structured(THREE_REQUIREMENTS), structured(REVERSE_CHECK_OUTPUT), structured(THREE_REQUIREMENTS)],
          4,
          () => invalidRequestError("invalid_json_schema"),
        ),
        createFakeJudge({}),
        ANSWER_NONE,
        { source: THREE_SOURCE },
      ),
    );
    expect(atRedoReverse.kind).toBe("stopped");
    expect(atRedoReverse.requirementsDiagnosis.rounds).toHaveLength(1);
    expect(atRedoReverse.requirementsDiagnosis.redone).toBe(true);
    expect(atRedoReverse.requirementsDiagnosis.unmet).toEqual(ZERO_MISS_COUNTS);
  });

  it("確定した結果にも、逆照合の往復ごとの診断を残す（Issue #919）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    const trace = result.reverseCheckTrace;
    expect(trace).toBeDefined();
    // 原文は複写せず、SHA-256 と長さだけを持つ
    expect(trace?.sourceSha256).toBe(await sha256Hex(SOURCE_TEXT));
    expect(trace?.sourceLength).toBe(SOURCE_TEXT.length);
    // 往復は 1 つ（初回）。一覧の全体・会話の生の範囲・コードの落ちが載る
    expect(trace?.rounds.map((round) => round.fix)).toEqual(["initial"]);
    expect(trace?.rounds[0]?.list).toEqual({
      requirements: REQUIREMENT_LIST_OUTPUT.requirements,
      framing: [],
      decisions: REQUIREMENT_LIST_OUTPUT.decisions,
      unresolved: REQUIREMENT_LIST_OUTPUT.unresolved,
    });
    expect(typeof trace?.rounds[0]?.listSha256).toBe("string");
    expect(trace?.rounds[0]?.reported).toEqual([]);
    expect(trace?.rounds[0]?.codeMisses).toEqual([]);
  });

  it("止まった結果でも、止まるまでに終えた往復の分の診断を残す（Issue #919）", async () => {
    const stopped = await runPlan(
      makePlanInput(
        clientThrowingAt(
          [structured(THREE_REQUIREMENTS), structured(REVERSE_CHECK_OUTPUT), structured(THREE_REQUIREMENTS)],
          4,
          () => invalidRequestError("invalid_json_schema"),
        ),
        createFakeJudge({}),
        ANSWER_NONE,
        { source: THREE_SOURCE },
      ),
    );
    expect(stopped.kind).toBe("stopped");
    // 初回の往復だけを終えている（やり直しの逆照合で止まった）
    expect(stopped.reverseCheckTrace?.rounds.map((round) => round.fix)).toEqual(["initial"]);
    expect(stopped.reverseCheckTrace?.sourceSha256).toBe(await sha256Hex(THREE_SOURCE));
    expect(stopped.reverseCheckTrace?.sourceLength).toBe(THREE_SOURCE.length);
  });
});

// ── Issue #432：P3 の「書けない」の申告を、確認の前に判定の口で独立に点検する ─────────

/** 語彙の穴で裏付けあり・問題ではない・曖昧さ、の 3 件の申告（制約 ID は文書に実在する） */
const SURFACE_THREE_CLAIMS = {
  ambiguities: [],
  unwritable: [
    { id: "U-0", requirementId: "R-1", part: "部分 0", constraintIds: ["アプリの名前・説明"], reason: "理由 0", alternative: "代案 0" },
    { id: "U-1", requirementId: "R-2", part: "部分 1", constraintIds: ["記録"], reason: "理由 1", alternative: "代案 1" },
    { id: "U-2", requirementId: "R-1", part: "部分 2", constraintIds: ["合計"], reason: "理由 2", alternative: "代案 2" },
  ],
};

describe("P3 の「書けない」の申告を判定の口で点検する（04 §3 P3・Issue #432）", () => {
  it("受理した申告だけが了承除外と代わりの案になり、落とした要件はそのまま残り、曖昧さは重大な事項として P4 に渡る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE_CLAIMS),
      structured(questionsFor("OI:surface-check:1:2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswersFor(["A:Q1-1"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
      [surfaceTriageQuestionName(1)]: choice("not-a-problem", 0.8),
      [surfaceTriageQuestionName(2)]: choice("ambiguity", 0.9),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 受理した申告（U-0）だけが了承除外と代わりの案になる
    expect(result.plan.accepted_unwritable).toHaveLength(1);
    expect(result.plan.accepted_unwritable[0]?.part_id).toBe("P:U-0");
    expect(result.plan.accepted_unwritable[0]?.alternative_id).toBe("R:alt:U-0");
    expect(result.plan.requirements.map((requirement) => requirement.id)).toContain("R:alt:U-0");
    // 落とした申告（U-1）の要件（R-2）はそのまま残る（部分が付かない）
    expect(result.plan.requirements.find((requirement) => requirement.id === "R-2")?.parts).toEqual([]);
    // 曖昧さと判定した申告（U-2）が、重大な開いている事項として P4 に渡って閉じる
    expect(asked[0]?.questions.map((question) => question.openIssueId)).toEqual(["OI:surface-check:1:2"]);
    expect(result.plan.open_issues.find((issue) => issue.id === "OI:surface-check:1:2")?.status).toBe("resolved");
    // 確定した仕様の検査の誤りが 0
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    // 件数の記録（受理 1・落とした 1・曖昧さへ 1・未点検 0）
    expect(result.surfaceCheck.accepted).toBe(1);
    expect(result.surfaceCheck.dropped).toBe(1);
    expect(result.surfaceCheck.ambiguity).toBe(1);
    expect(result.surfaceCheck.unchecked).toBe(0);
  });

  it("未点検が残れば、P4 も答える役も呼ばれず、理由に値（部分の文・制約 ID）を含めずに確定できない", async () => {
    const mark = "MARK_SURFACE_CLAIM";
    const surface = {
      ambiguities: [],
      unwritable: [
        {
          id: "U-1",
          requirementId: "R-1",
          part: `${mark}の部分`,
          constraintIds: ["記録"],
          reason: `${mark}の理由`,
          alternative: `${mark}の代案`,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
    ]);
    let answerCalls = 0;
    let confirmCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        confirmCalls += 1;
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("not-stated", 0.9),
    });
    // 「書いていない」を再点検（Luna）に回すが、根拠が取れない → 未点検（根拠不足）のまま
    const recheckJudge = createFakeJudge({
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder, { recheckJudge }));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 理由は有限の分類と、添字つきの欄の名前と点検の番号だけ（値の中身を含まない。Issue #432・#434）
    expect(result.reasons).toEqual([
      { source: "surface-check", code: "not-stated", path: "unwritable[0]", check: 1 },
    ]);
    // 部分の文・理由・制約 ID の文字列が、理由にも停止の行にも出ない
    expect(JSON.stringify(result.reasons)).not.toContain(mark);
    expect(planStopReasonLine(result)).not.toContain(mark);
    expect(planStopReasonLine(result)).toContain("not-stated");
    // P4 も答える役も呼ばれない
    expect(answerCalls).toBe(0);
    expect(confirmCalls).toBe(0);
    // surface-check の段は走った（`ok`）が、questions・confirm の段は無い
    expect(result.stages.some((stage) => stage.stage === "surface-check")).toBe(true);
    expect(result.stages.some((stage) => stage.stage === "questions")).toBe(false);
    expect(result.stages.some((stage) => stage.stage === "confirm")).toBe(false);
    // 件数の記録（未点検 1）
    expect(result.surfaceCheck.unchecked).toBe(1);
    expect(result.surfaceCheck.accepted).toBe(0);
  });

  it("判定の予算が尽きると、段 surface-check が failed（budget）で止まり、申告が通らない", async () => {
    // surface の段の応答に、予算を使い切る巨大な usage を付ける（判定の予約は呼ぶ前に見るので、
    // 目録の判定を通したあと、surface-check の判定の予約が残高を超えて止まる）
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const surface = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface, hugeUsage),
    ]);
    const judge = createFakeJudge(catalogAnswers());

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE, { budgetUsd: 1 }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("budget");
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("budget");
    // 段 surface-check が failed（budget）で記録される
    expect(result.stages.find((stage) => stage.stage === "surface-check")?.status).toBe("failed");
    expect(result.stages.find((stage) => stage.stage === "surface-check")?.failure_kind).toBe("budget");
    // 申告が通らない（受理 0）
    expect(result.surfaceCheck.accepted).toBe(0);
    // 最初の判定の予約が失敗しても、全申告が未実行の印で診断に残る（Issue #432。申告 0 件と区別できる）
    expect(result.surfaceCheckDiagnostics).toEqual([
      expect.objectContaining({
        index: 0,
        requirementId: "R-1",
        stage: "unexecuted",
        classification: "unexecuted",
        docVersion: "v1",
      }),
    ]);
  });

  it("仕分けの確信度が閾値未満なら、落とさず（not-a-problem でも）未点検にして確定させない", async () => {
    const surface = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
    ]);
    let answerCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // not-a-problem でも、仕分けの確信度が閾値未満 → 落とさず再点検へ回す
      [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.1),
    });

    // 再点検の口を渡さない（仕分けの段の確かめを残す。再点検へ回った申告は未点検になる）
    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "surface-check", code: "unknown", path: "unwritable[0]", check: 1 }]);
    // P4 も答える役も呼ばれない
    expect(answerCalls).toBe(0);
    expect(result.stages.some((stage) => stage.stage === "questions")).toBe(false);
    expect(result.surfaceCheck.dropped).toBe(0);
    expect(result.surfaceCheck.unchecked).toBe(1);
  });

  it("仕分けのあと裏付けの予算が尽きても、仕分けまでに得た分類と判定が結果に残る（completed は false）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    // 申告 2 件：1 件目は「問題ではない」で落ち、2 件目は語彙の穴で裏付けへ進む（そこで予算が尽きる）
    const surface = {
      ambiguities: [],
      unwritable: [
        { id: "U-0", requirementId: "R-1", part: "部分 0", constraintIds: ["記録"], reason: "理由 0", alternative: "代案 0" },
        { id: "U-1", requirementId: "R-2", part: "部分 1", constraintIds: ["合計"], reason: "理由 1", alternative: "代案 1" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
    ]);
    // 仕分けの判定は答えつつ、巨大な usage（LLM の adapter）で予算を使い切る → 裏付けの予約が失敗する
    const triageAnswers: Record<string, JudgeAnswer> = {
      [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.9),
      [surfaceTriageQuestionName(1)]: choice("vocabulary-hole", 0.9),
    };
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        const answers: Record<string, JudgeAnswer> = {};
        let triage = false;
        for (const name of Object.keys(request.questions)) {
          if (name.startsWith("plan-triage:")) triage = true;
          answers[name] = triageAnswers[name] ?? choice("supports", 0.9);
        }
        // 仕分けの呼び出しだけ巨大な usage（LLM の adapter）で予算を使い切る → 裏付けの予約が失敗する
        return triage
          ? { answers, inputTokens: 0, usage: hugeUsage, model: "judge", answeredBy: "llm" }
          : { answers, inputTokens: 0, model: "judge", answeredBy: "fake" };
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE, { budgetUsd: 1 }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("budget");
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("budget");
    // 途中までの記録が結果に残る（全件 0 と区別できる）
    expect(result.surfaceCheck.completed).toBe(false);
    expect(result.surfaceCheck.dropped).toBe(1);
    expect(result.surfaceCheck.judgments).toHaveLength(2);
    expect(result.surfaceCheck.judgments.map((judgment) => judgment.answer)).toEqual([
      "not-a-problem",
      "vocabulary-hole",
    ]);
    // 受理はまだ 0（裏付けに届いていない）
    expect(result.surfaceCheck.accepted).toBe(0);
  });
});

// ── 判定も、生成と共有する締切・総呼び出し数の門を通る（Issue #432）─────────────

describe("判定も、生成と共有する締切・総呼び出し数の門を通る（Issue #432）", () => {
  /** 仕分けが確信度不明（閾値未満）で、再点検へ回る 1 件の申告を持つ P3 の出力 */
  const SURFACE_RECHECK_ONE = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };

  it("再点検の間に締切を越えたら、確認へ進まず deadline で止まる", async () => {
    let clock = 0;
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_RECHECK_ONE),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // 仕分けは確信度不明 → 再点検へ
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
    });
    // 再点検の間に時計が進み、締切を越える
    const recheckJudge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        clock = 2_000;
        return createFakeJudge({
          [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
        }).judge(request);
      },
    };

    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_NONE, { deadline: 1_000, now: () => clock, recheckJudge }),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("deadline");
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("deadline");
  });

  it("生成で呼び出し上限に達したら、再点検を開始せず call-limit で止まる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_RECHECK_ONE),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
    });
    // 再点検の口を渡す（合算の上限が「実際に再点検できる口」に掛かることを確かめる）
    let recheckCalls = 0;
    const recheckJudge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        recheckCalls += 1;
        return createFakeJudge({
          [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
        }).judge(request);
      },
    };

    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_NONE, {
        limits: { ...AGENT_LIMITS, callCount: 4 },
        recheckJudge,
      }),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("call-limit");
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("call-limit");
    // 再点検の前に上限に達しているので、再点検は開始していない（判定の行も無い）
    expect(result.surfaceCheck.judgments.map((judgment) => judgment.questionId)).toEqual([]);
    expect(recheckCalls).toBe(0);
    expect(result.surfaceCheck.accepted).toBe(0);
    // 再点検の前に止まったので、申告は「未実行」で残り、完了の印は偽（Issue #1050）
    expect(result.surfaceCheck.completed).toBe(false);
    expect(result.surfaceCheckDiagnostics).toEqual([
      expect.objectContaining({ index: 0, stage: "unexecuted", classification: "unexecuted" }),
    ]);
  });

  it("生成の再試行も、判定と合算した上限に掛かる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
    ]);
    const base = recording.client;
    // 生成側の実呼び出しの 4 回目（P4 の最初の問いの呼び出し）で、やり直してよい誤りを返す
    let calls = 0;
    const client: LlmClient = {
      callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        calls += 1;
        if (calls === 4) return Promise.reject(Object.assign(new Error("通信の誤り"), { kind: "network" }));
        return base.callStructured<T>(request);
      },
      callWithTools: (request: LlmToolRequest): Promise<LlmToolResponse> => base.callWithTools(request),
    };
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers("A:Q1-1") });
    const responder: PlanResponder = {
      async answer() {
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(
      makePlanInput(client, judge, responder, { limits: { ...AGENT_LIMITS, callCount: 5 } }),
    );

    // 合算の上限（5）に達しているので、生成の再試行は開始できない → 段 questions が call-limit で止まる
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("call-limit");
    expect(result.failure?.stage).toBe("questions");
    expect(result.failure?.kind).toBe("call-limit");
    // 実際に試した生成の呼び出しは 4 回（再試行は開始していない）
    expect(calls).toBe(4);
  });

  it("P6 の判定が締切を越えて返ったら、confirmed を返さず deadline で止まる", async () => {
    let clock = 0;
    const deadline = 1_000;
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const base = createFakeJudge({
      ...catalogAnswers(),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
    });
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        // P6 の覆いの判定で、**締切を越えて**返る（遅い応答）
        if (Object.keys(request.questions).some((name) => name.startsWith("cover:"))) clock = deadline + 1;
        return base.judge(request);
      },
    };
    const responder: PlanResponder = {
      async answer() {
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(
      makePlanInput(recording.client, judge, responder, { now: () => clock, deadline }),
    );

    // 遅い応答を成功にしない——締切後に confirmed を返さない
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("deadline");
    expect(result.failure?.stage).toBe("confirm");
    expect(result.failure?.kind).toBe("deadline");
  });

  it("総呼び出し数の上限ちょうどで正常に終わったら、上限の停止にせず確定を返す", async () => {
    // 生成 3 回（要件・逆照合・P3）＋目録判定 1 回＋P6 判定 1 回 = 合計 5。上限も 5（ちょうど）
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
    });

    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_NONE, { limits: { ...AGENT_LIMITS, callCount: 5 } }),
    );

    // 上限ちょうどで終わった Plan を、上限の停止と誤って報告しない（締切も過ぎていない）
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("落とし先（Luna）の口が無い入力では、主（Jev）を再点検に使わず、低確信を受理しない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_RECHECK_ONE),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // 仕分けは低確信（語彙の穴）→ 再点検へ回したい
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.1),
      // 主が万一再点検に使われたら受理してしまう答えを持たせておく（使われないことを確かめる）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });

    // recheckJudge を渡さない（落とし先が無い）
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.surfaceCheck.accepted).toBe(0);
    expect(result.reasons).toEqual([{ source: "surface-check", code: "unknown", path: "unwritable[0]", check: 1 }]);
  });
});

// ── Issue #995：再点検の呼び出しが例外で返ったら、申告ごとに 1 回聞き直し、なお失敗すれば
//    judge-call-failed で止まる ──────────────────────────────────────────────────

describe("再点検の呼び出しの失敗を、judge-call-failed で止める（Issue #995）", () => {
  /** 仕分けが確信度不明で再点検へ回る 1 件の申告を持つ P3 の出力 */
  const ONE_PENDING = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };

  it("再点検の束も聞き直しも例外なら、cannot-confirm の理由に judge-call-failed が載る（unknown と混ぜない）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(ONE_PENDING),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
    });
    let lunaCalls = 0;
    const recheckJudge: Judge = {
      async judge() {
        lunaCalls += 1;
        throw new Error("落とし先が失敗した");
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE, { recheckJudge }));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 理由の符号は新しい符号そのもの（`planDiagnosisCode` が `other` に落とさない）
    expect(result.reasons).toEqual([
      { source: "surface-check", code: "judge-call-failed", path: "unwritable[0]", check: 1 },
    ]);
    // 段は走って止まってはいない（判定の失敗は段の失敗にしない）。P4 へは進まない
    expect(result.stages.some((stage) => stage.stage === "surface-check")).toBe(true);
    expect(result.surfaceCheck.unchecked).toBe(1);
    expect(result.surfaceCheck.accepted).toBe(0);
    // 束 1 回 + 申告ごとの聞き直し（申告 1 件なので 1 回）
    expect(lunaCalls).toBe(2);
  });

  it("束が例外でも聞き直しで答えが返れば、受理して確定まで進む（一時的な失敗で止めない）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(ONE_PENDING),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
    });
    let lunaCalls = 0;
    const recheckJudge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        lunaCalls += 1;
        if (lunaCalls === 1) throw new Error("束の失敗");
        return createFakeJudge(
          {
            [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
            [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
          },
          { model: "fake-luna" },
        ).judge(request);
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED, { recheckJudge }));

    // 受理して了承除外に加わる（申告の失敗で止めない）
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.surfaceCheck.accepted).toBe(1);
    expect(result.surfaceCheck.unchecked).toBe(0);
    expect(lunaCalls).toBe(2);
  });

  it("束が例外で返らないなら、聞き直さず今までどおり 1 回だけ呼ぶ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(ONE_PENDING),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
    });
    let lunaCalls = 0;
    const recheckJudge = createFakeJudge({
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    const counting: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        lunaCalls += 1;
        return recheckJudge.judge(request);
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED, { recheckJudge: counting }));

    expect(result.kind).toBe("confirmed");
    expect(lunaCalls).toBe(1);
  });

  it("個別の聞き直しの途中で予算が尽きても、1 件目に得た judge-call-failed がジョブの診断に残る", async () => {
    // 申告 2 件。束は例外、1 件目の聞き直しは adapter の timeout、2 件目で予算の停止（投げ直す）
    const TWO_PENDING = {
      ambiguities: [],
      unwritable: [
        { id: "U-0", requirementId: "R-1", part: "部分 0", constraintIds: ["記録"], reason: "理由 0", alternative: "代案 0" },
        { id: "U-1", requirementId: "R-1", part: "部分 1", constraintIds: ["記録"], reason: "理由 1", alternative: "代案 1" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(TWO_PENDING),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
      [surfaceTriageQuestionName(1)]: choice("vocabulary-hole"),
    });
    const recheckJudge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        const names = Object.keys(request.questions);
        // 束は例外
        if (names.length > 2) throw new Error("束の失敗");
        // 1 件目は adapter の timeout（llm/timeout）→ judge-call-failed の診断になる
        if (names.some((name) => name.endsWith(":0"))) throw new OpenAiAdapterError("timeout", "秘密の文");
        // 2 件目の聞き直しで予算の停止
        throw new JudgeBudgetExceededError(1, 0);
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE, { recheckJudge }));

    // 停止例外は今までどおり段の失敗（budget）として止まる
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("budget");
    expect(result.failure?.stage).toBe("surface-check");
    // 1 件目に得た診断がジョブの診断に残る（進捗を 1 件ごとに渡す修正。Issue #995 の直し・指摘 2）。
    // 2 件目は停止で診断が更新されないので、仕分けの段階のまま残る。
    expect(result.surfaceCheckDiagnostics[0]).toMatchObject({
      index: 0,
      stage: "recheck",
      classification: "judge-call-failed",
      uncheckedOrigin: "llm",
      uncheckedKind: "timeout",
    });
    // 件数も途中までの記録が残る（未実行の 0 件と区別できる）
    expect(result.surfaceCheck.completed).toBe(false);
    expect(result.surfaceCheck.unchecked).toBe(1);
  });
});

// ── Issue #1006：仕分けと裏付けの呼び出しが例外で返ったら、申告ごとに 1 回聞き直し、
//    なお失敗すれば judge-call-failed で止まる ──────────────────────────────────────

describe("仕分け・裏付けの呼び出しの失敗を、judge-call-failed で止める（Issue #1006）", () => {
  /** 1 件の申告を持つ P3 の出力 */
  const ONE = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };

  it("仕分けの束も聞き直しも例外なら、cannot-confirm の理由に judge-call-failed が載る（stage triage）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(ONE),
    ]);
    // 目録の問いには答え、仕分けの問いだけ例外にする（束も、申告ごとの聞き直しも失敗する）
    const base = createFakeJudge({ ...catalogAnswers() });
    let triageCalls = 0;
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (Object.keys(request.questions).some((name) => name.startsWith(SURFACE_TRIAGE_QUESTION_PREFIX))) {
          triageCalls += 1;
          throw new Error("仕分けの失敗");
        }
        return base.judge(request);
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 理由の符号は判定の「不明」ではなく、呼び出しの失敗そのもの
    expect(result.reasons).toEqual([
      { source: "surface-check", code: "judge-call-failed", path: "unwritable[0]", check: 1 },
    ]);
    expect(result.surfaceCheck.unchecked).toBe(1);
    expect(result.surfaceCheckDiagnostics[0]).toMatchObject({
      stage: "triage",
      classification: "judge-call-failed",
      adapter: "none",
      uncheckedOrigin: "other",
      uncheckedKind: "other",
      bundleFailures: [{ stage: "triage", origin: "other", kind: "other" }],
    });
    // 束 1 回 + 申告ごとの聞き直し 1 回
    expect(triageCalls).toBe(2);
  });

  it("裏付けの束も聞き直しも例外なら、cannot-confirm の理由に judge-call-failed が載る（stage support）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(ONE),
    ]);
    // 目録と仕分けには答え、裏付けの問いだけ例外にする
    const base = createFakeJudge({
      ...catalogAnswers(),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
    });
    let supportCalls = 0;
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (Object.keys(request.questions).some((name) => name.startsWith(SURFACE_SUPPORT_QUESTION_PREFIX))) {
          supportCalls += 1;
          throw new Error("裏付けの失敗");
        }
        return base.judge(request);
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([
      { source: "surface-check", code: "judge-call-failed", path: "unwritable[0]", check: 1 },
    ]);
    expect(result.surfaceCheck.unchecked).toBe(1);
    expect(result.surfaceCheckDiagnostics[0]).toMatchObject({
      stage: "support",
      classification: "judge-call-failed",
      adapter: "none",
      uncheckedOrigin: "other",
      uncheckedKind: "other",
      bundleFailures: [{ stage: "support", origin: "other", kind: "other" }],
    });
    // 裏付けの束 1 回 + 申告ごとの聞き直し 1 回
    expect(supportCalls).toBe(2);
  });
});

// ── 要件にする段のやり直しが、次の呼び出しの前に始まらないときの記録（Issue #478）──────
//
// P1（要件にする）の 1 回目の応答が形に落ちると、段はやり直しを決めて告げる（`noteRetry("shape")`）。
// そのあと 2 回目の呼び出しの前に締切が尽きると、やり直しの数だけが 1 になり、実開始は初回の 1 のまま
// 止まる。段の記録（`requirements`）で、その未着手のやり直しを固定する。

describe("要件にする段のやり直しが、次の呼び出しの前に始まらないときの記録（Issue #478）", () => {
  it("1 回目の応答が形に落ち、2 回目の前に締切が尽きると、stopped（deadline）で、段の記録が形 1・開始 1・未着手（締切）1 になる", async () => {
    let clock = 0;
    const recording = createRecordingClient([structured({ requirements: "だめ" })]);
    const base = recording.client;
    let calls = 0;
    const client: LlmClient = {
      callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        calls += 1;
        const pending = base.callStructured<T>(request);
        // 1 回目の応答のあと、締切を越える——2 回目の開始は門（締切）で断られる
        if (calls === 1) clock = 1_001;
        return pending;
      },
      callWithTools: (request: LlmToolRequest): Promise<LlmToolResponse> => base.callWithTools(request),
    };

    const result = await runPlan(
      makePlanInput(client, createFakeJudge({}), ANSWER_NONE, { now: () => clock, deadline: 1_000 }),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("deadline");
    const requirements = result.stages.find((stage) => stage.stage === "requirements");
    expect(requirements?.status).toBe("failed");
    expect(requirements?.failure_kind).toBe("deadline");
    // 初回は始まって応答があり、形に落ちてやり直しを決めたが、2 回目は締切で始まらない
    expect(requirements?.attempts).toEqual({
      started: 1,
      responded: 1,
      errors: 0,
      cancelled_deadline: 0,
      cancelled_timeout: 0,
      not_started: { deadline: 1, budget: 0, limit: 0, timeout: 0 },
    });
    expect(requirements?.retries).toEqual({ communication: 0, shape: 1, content: 0 });
  });
});

// ── 判定の包みが、共有の門を Jev の内部の再送へ届ける（04 §2・Issue #469）────────────
//
// 実経路では、Jev の adapter は**作るときに門を渡さず**、門は `runPlan` の中で作られる。包み
// （`createBudgetedJudge`）が門を**要求**に載せるので、Jev が 429・529 のあと内部で再送する各回も、
// 生成と共有する門の回数に入る。生成 2（P1・P2）のあとに目録の判定（P3）で Jev を呼ぶ経路で、
// (a) 上限に達したら fetch が上限を越えないこと、(b) 余裕があれば再送が 1 回だけ通ることを固定する。

/** 差し込む `fetch` が状態コードの列を返す、Jev の adapter（門は作るときに渡さない。実経路と同じ） */
function jevFetch(statuses: readonly number[]): { readonly fetch: JevFetch; readonly calls: () => number } {
  let calls = 0;
  const fetchImpl: JevFetch = async (_url, init) => {
    calls += 1;
    const status = statuses[calls - 1] ?? 200;
    if (status !== 200) {
      return new Response(JSON.stringify({ error: "busy" }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    // 目録の問いはすべて Noul なので、「はい」を返せば未指定の観点を作らない
    const body = JSON.parse(String(init.body)) as { questions: Record<string, { type: string }> };
    const answers: Record<string, unknown> = {};
    for (const [name, question] of Object.entries(body.questions)) {
      answers[name] = question.type === "noul" ? { noul: 1 } : { choice: "a", probabilities: { a: 1 } };
    }
    return new Response(JSON.stringify({ model: "jev-1.13.0", usage: { input_tokens: 10 }, answers }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetchImpl, calls: () => calls };
}

describe("判定の包みが、共有の門を Jev の内部の再送へ届ける（04 §2・Issue #469）", () => {
  it("(a) 生成 2＋Jev の初回 1 のあと 429 なら、門が上限に達して fetch 1・再送 0・後段 0 で call-limit に止まる", async () => {
    const recording = createRecordingClient([structured(REQUIREMENT_LIST_OUTPUT), structured(REVERSE_CHECK_OUTPUT)]);
    const jev = jevFetch([429, 429, 429, 429]);
    const judge = createJevJudge({ apiKey: "k", fetch: jev.fetch, maxAttempts: 4, sleep: async () => {} });

    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_NONE, { limits: { ...AGENT_LIMITS, callCount: 3 } }),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("call-limit");
    // 生成 2（P1・P2）＋ Jev の初回 1 で上限（3）に達し、再送は門が断る → Jev の実呼び出しは 1 回だけ
    expect(jev.calls()).toBe(1);
    expect(recording.structured).toHaveLength(2);
    // 後段の段は走らない
    expect(result.stages.map((stage) => stage.stage)).not.toContain("surface");
  });

  it("(b) 429 のあと 200 の組で上限 4 なら、生成 2＋初回 1＋再送 1＝4 で、次の実試行が 0", async () => {
    const recording = createRecordingClient([structured(REQUIREMENT_LIST_OUTPUT), structured(REVERSE_CHECK_OUTPUT)]);
    const jev = jevFetch([429, 200]);
    const judge = createJevJudge({ apiKey: "k", fetch: jev.fetch, maxAttempts: 4, sleep: async () => {} });

    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_NONE, { limits: { ...AGENT_LIMITS, callCount: 4 } }),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("call-limit");
    // Jev の初回（429）＋合法な再送 1（200）＝ fetch 2。門に余裕があるので再送は通る
    expect(jev.calls()).toBe(2);
    // 生成は P1・P2 の 2 回だけ。上限（4）に達したので、次の実試行（洗い出し）は 0
    expect(recording.structured).toHaveLength(2);
  });
});

// ── Issue #434：P5 で増えた要件を、確認の前に差分点検に掛ける ──────────────────

/** `<data name="…">…</data>` の中身を取り出す（データの欄ごとに確かめる） */
const dataBlockOf = (input: string, name: string): string =>
  input.split(`<data name="${name}">`)[1]?.split("</data>")[0] ?? "";

/** 差分点検の洗い出しが返す、重大な事項 1 件（差分の要件に由来する） */
const DIFF_CRITICAL = {
  ambiguities: [{ id: "OI-diff", requirementId: "R:A:Q1-1", text: "差分で開いた重大な事項", critical: true }],
  unwritable: [],
};

/** 差分点検の申告の点検へ回す、書けない申告 1 件（差分の要件に由来する。制約 ID は文書に実在する） */
const DIFF_UNWRITABLE = {
  ambiguities: [],
  unwritable: [
    { id: "U-0", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
  ],
};

describe("差分点検：その往復で増えた要件だけを点検し、文脈は参照用に渡す（04 §3 P3・Issue #434）", () => {
  it("答えで増えた要件だけが目録・洗い出しの対象になり、別の問いに由来する既存要件と決定は文脈に見え、段の記録に 2 回目の 3 段が並ぶ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(ROUND_2_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const requests: JudgeRequest[] = [];
    const inner = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        requests.push(request);
        return inner.judge(request);
      },
    };
    const responder: PlanResponder = {
      async answer(request) {
        // 各往復とも、提示された最初の問いだけに答える（1 往復目は OI-1、2 往復目は OI-2）
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;

    // 1 往復目の差分点検の目録は、増えた要件 R:A:Q1-1 だけを問いの名前にする（既存の R-1 は対象にしない）
    const first = requests.find((request) => Object.keys(request.questions).includes(catalogGateQuestionName("R:A:Q1-1")));
    expect(first).toBeDefined();
    expect(Object.keys(first?.questions ?? {})).toContain(catalogGateQuestionName("R:A:Q1-1"));
    expect(Object.keys(first?.questions ?? {})).not.toContain(catalogGateQuestionName("R-1"));

    // 2 往復目の差分点検の目録は R:A:Q2-1 だけ（前の往復で増えた R:A:Q1-1 を点検し直さない）
    const second = requests
      .filter((request) => Object.keys(request.questions).includes(catalogGateQuestionName("R:A:Q2-1")))
      .at(-1);
    expect(second).toBeDefined();
    expect(Object.keys(second?.questions ?? {})).not.toContain(catalogGateQuestionName("R:A:Q1-1"));

    // 洗い出しは初回 + 差分 2 回。2 回目の差分の要求では、対象（要件の一覧）は R:A:Q2-1 だけである。
    // 拾う条件は「初回の名前か差分専用の名前」に広げる（差分区間は差分専用の名前を使う。Issue #483）。
    const surfaceRequests = recording.structured.filter(
      (request) => request.schemaName === SURFACE_SCHEMA_NAME || request.schemaName === SURFACE_DIFF_SCHEMA_NAME,
    );
    expect(surfaceRequests).toHaveLength(3);
    const secondDiff = surfaceRequests[2];
    const target = dataBlockOf(secondDiff?.input ?? "", "要件の一覧");
    expect(target).toContain("R:A:Q2-1");
    expect(target).not.toContain("R:A:Q1-1");
    // 参照用の文脈には、別の問いに由来する既存要件（R:A:Q1-1）と、既存の決定（D-1）が見える
    const contextAll = dataBlockOf(secondDiff?.input ?? "", "点検時点の全要件");
    expect(contextAll).toContain("R:A:Q1-1");
    expect(contextAll).toContain("R-1");
    const contextDecisions = dataBlockOf(secondDiff?.input ?? "", "既存の決定");
    expect(contextDecisions).toContain("D-1");
    // 関係する問いと答えのデータがある
    expect(dataBlockOf(secondDiff?.input ?? "", "関係する問いと答え")).toContain("A:Q2-1");
    // 了承除外はまだ無い
    expect(dataBlockOf(secondDiff?.input ?? "", "了承除外").trim()).toBe("[]");

    // 段の記録に、2 回目の catalog・surface・surface-check が往復のあとに並ぶ
    expect(result.stages.map((stage) => stage.stage)).toEqual([
      "requirements",
      "catalog",
      "surface",
      "surface-check",
      "questions",
      "answers",
      "catalog",
      "surface",
      "surface-check",
      "questions",
      "answers",
      "catalog",
      "surface",
      "surface-check",
      "confirm",
    ]);
    // 差分点検の記録（往復ごとに 1 件。値ではなく件数）
    expect(result.diffReviews).toEqual([
      { round: 1, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) },
      { round: 2, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) },
    ]);
  });

  it("増えた要件が 0 件の往復では、差分点検の段を呼ばない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        if (round === 1) {
          // 答えの ID が空 → 採られず、要件が増えない
          return {
            kind: "answers",
            answers: [
              { id: "", questionId: request.questions[0]?.id ?? "", revision: request.questions[0]?.revision ?? 1, choiceId: "c1" },
            ],
          };
        }
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswers("A:Q2-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    // 差分点検は 2 往復目でだけ走る（1 往復目は増えた要件が 0 件）
    expect(result.diffReviews).toEqual([{ round: 2, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) }]);
    // 目録の段は初回と 2 往復目でだけ（1 往復目の分は無い）
    expect(result.stages.filter((stage) => stage.stage === "catalog")).toHaveLength(2);
  });
});

// ── Issue #483：差分の洗い出しの enum を、その往復の差分から組む ──────────────────

describe("差分点検：差分の洗い出しの enum は、その往復の差分の要件 ID だけである（04 §3 P3・Issue #483）", () => {
  /** 要求の schema の、要件 ID の欄の `enum` を読む（差分専用の schema だけが持つ） */
  function enumOf(request: LlmStructuredRequest | undefined): readonly string[] | undefined {
    const schema = request?.schema as
      | { properties?: { ambiguities?: { items?: { properties?: { requirementId?: { enum?: readonly string[] } } } } } }
      | undefined;
    return schema?.properties?.ambiguities?.items?.properties?.requirementId?.enum;
  }

  it("初回は SURFACE_SCHEMA のまま、差分の各往復は、その往復の差分の要件 ID だけを enum に持つ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(ROUND_2_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");

    const surfaceRequests = recording.structured.filter(
      (request) => request.schemaName === SURFACE_SCHEMA_NAME || request.schemaName === SURFACE_DIFF_SCHEMA_NAME,
    );
    expect(surfaceRequests).toHaveLength(3);
    // 初回の洗い出しは、SURFACE_SCHEMA_NAME と SURFACE_SCHEMA のままで、enum を持たない
    expect(surfaceRequests[0]?.schemaName).toBe(SURFACE_SCHEMA_NAME);
    expect(surfaceRequests[0]?.schema).toBe(SURFACE_SCHEMA);
    expect(enumOf(surfaceRequests[0])).toBeUndefined();
    // 1 往復目の差分は、差分専用の名前で、その往復の差分（R:A:Q1-1）だけを enum に持つ
    expect(surfaceRequests[1]?.schemaName).toBe(SURFACE_DIFF_SCHEMA_NAME);
    expect(enumOf(surfaceRequests[1])).toEqual(["R:A:Q1-1"]);
    // 2 往復目は、その往復の差分（R:A:Q2-1）だけで、1 往復目の差分の ID を含まない
    expect(surfaceRequests[2]?.schemaName).toBe(SURFACE_DIFF_SCHEMA_NAME);
    expect(enumOf(surfaceRequests[2])).toEqual(["R:A:Q2-1"]);
  });
});

describe("差分点検：新しく開いた重大な事項を、同じ上限の中で扱う（04 §3 P3・Issue #434）", () => {
  it("差分の洗い出しが返した重大な事項は、残りの問数に収まれば次の往復で聞かれて確定する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(DIFF_CRITICAL),
      structured(questionsFor("OI-diff")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 2 往復目に、差分で開いた重大な事項が聞かれる
    expect(asked).toHaveLength(2);
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual(["OI-diff"]);
    // 差分点検の記録（1 往復目で事項 1 件を開き、2 往復目の答えでも 1 件増えた）
    expect(result.diffReviews).toEqual([
      { round: 1, added: 1, openIssues: 1, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1, openBySource: { surface: 1 } }) },
      { round: 2, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) },
    ]);
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-diff")?.status).toBe("resolved");
  });

  it("差分の洗い出しが返した重大な事項が残りの問数に収まらなければ、確定できない（session）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(TEN_ISSUES_SURFACE),
      structured(TEN_QUESTIONS),
      structured(DIFF_CRITICAL),
    ]);
    const responder: PlanResponder = ALL_RECOMMENDED;
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(Array.from({ length: 10 }, (_value, index) => `R:A:Q1-${index + 1}`)),
      ...coverAnswersFor(Array.from({ length: 10 }, (_value, index) => `A:Q1-${index + 1}`)),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 問数の上限に触れたので、残った重大な事項を聞けない
    expect(result.reasons).toEqual([{ source: "session", code: "question-limit", path: "open_issues" }]);
    expect(result.openIssues.map((issue) => issue.id)).toContain("OI-diff");
    // P6 を呼ばない
    expect(result.stages.some((stage) => stage.stage === "confirm")).toBe(false);
  });

  it("別の問いから増えた要件どうしの矛盾が重大な事項として返れば、未解決のまま確定しない", async () => {
    const contradiction = {
      ambiguities: [{ id: "OI-contra", requirementId: "R:A:Q2-1", text: "差分の要件どうしの矛盾", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(ROUND_2_QUESTION),
      structured(contradiction),
      structured(questionsFor("OI-contra")),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        if (round === 3) {
          // 3 往復目は答えない → 矛盾の事項が未解決のまま残る
          return { kind: "answers", answers: [] };
        }
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 矛盾の事項が開いたまま残る（聞いても答えが無いので未解決）
    expect(result.openIssues.map((issue) => issue.id)).toContain("OI-contra");
    expect(result.reasons).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
  });
});

describe("差分点検：目録の未指定の観点が、既定の適用と上限に載る（04 §3・Issue #434）", () => {
  it("差分の目録が返した重大でない観点は、適用条件に合えば次の既定の適用で閉じ、問数を消費しない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = ALL_RECOMMENDED;
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // #1021 の規則を働かせない（根 R-1 の period を「当てはまらない」にする。既存の期待を変えない）
      [catalogAppliesQuestionName("R-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 差分の目録が開いた period は、非重大で適用条件に合うので既定で閉じる（問数を消費しない）
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R:A:Q1-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    expect(result.diffReviews).toEqual([{ round: 1, added: 1, openIssues: 1, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1, openBySource: { catalog: 1 } }) }]);
    // 2 往復目は無い（既定で閉じたので問いを出さない）
    expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(1);
  });

  it("差分の目録が返した重大な観点は、既定では閉じず、次の往復で聞いて確定する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R:A:Q1-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 重大な観点は、2 往復目に聞かれる
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual([
      "OI:catalog:R:A:Q1-1:aggregation",
    ]);
    expect(result.closedByDefault).toEqual([]);
  });
});

describe("差分点検：書けない申告を、確認の前に点検する（04 §3 P3・Issue #434）", () => {
  it("点検で受理された申告だけが了承除外と代わりの案になり、確認の SHA がその仕様から計算される", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(DIFF_UNWRITABLE),
    ]);
    const responder: PlanResponder = ALL_RECOMMENDED;
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 受理した申告が、了承除外と代わりの案になる
    expect(result.plan.accepted_unwritable).toHaveLength(1);
    expect(result.plan.accepted_unwritable[0]?.part_id).toBe("P:U-0");
    expect(result.plan.accepted_unwritable[0]?.alternative_id).toBe("R:alt:U-0");
    expect(result.plan.requirements.map((requirement) => requirement.id)).toContain("R:alt:U-0");
    // 確認の SHA が、点検後の仕様から計算される
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    expect(await isConfirmationValid(result.plan)).toBe(true);
    expect(result.plan.confirmation.sha256).toBe(await planDigest(result.plan));
    // 差分点検の記録に、了承除外に加えた件数が残る
    expect(result.diffReviews).toEqual([{ round: 1, added: 1, openIssues: 0, acceptedUnwritable: 1, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) }]);
    // 差分の点検の受理が、結果の要約にも積まれる（初回は申告 0 件なので、合計 1 件。Issue #434）
    expect(result.surfaceCheck.accepted).toBe(1);
    expect(result.surfaceCheck.completed).toBe(true);
    expect(result.surfaceCheck.judgments.map((judgment) => judgment.questionId)).toEqual([
      "plan-triage:0",
      "plan-support:0",
    ]);
  });

  it("差分の申告の点検が未点検なら、確認も呼ばずに確定できない（surface-check）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(DIFF_UNWRITABLE),
    ]);
    let confirmCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        confirmCalls += 1;
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      // 裏付けが「書いていない」→ 落とし先（Luna）が無いので未点検
      [surfaceSupportQuestionName(0)]: choice("not-stated", 0.9),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 差分点検は 2 回目の点検（初回は申告 0 件）なので、点検の番号は 2
    expect(result.reasons).toEqual([{ source: "surface-check", code: "unknown", path: "unwritable[0]", check: 2 }]);
    // 未点検が、結果の要約にも積まれる（0 件に見せない。Issue #434）
    expect(result.surfaceCheck.unchecked).toBe(1);
    expect(result.surfaceCheck.accepted).toBe(0);
    expect(result.surfaceCheck.completed).toBe(true);
    // 確認も P6 も呼ばない
    expect(confirmCalls).toBe(0);
    expect(result.stages.some((stage) => stage.stage === "confirm")).toBe(false);
  });
});

describe("差分点検：「全部推奨」の後の新しい束と、上限（04 §3・Issue #434）", () => {
  it("全部推奨の後に差分点検で重大な事項が増えると、残枠があれば 2 往復目に質問し、それまでの答えと消費した問数が保たれる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(DIFF_CRITICAL),
      structured(questionsFor("OI-diff")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(asked).toHaveLength(2);
    // 2 往復目に、差分で開いた事項が聞かれる
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual(["OI-diff"]);
    // 消費した問数が保たれ、残りが減っている（1 問答えた後の 2 往復目）
    expect(asked[1]?.remaining.questions).toBeLessThan(asked[0]?.remaining.questions ?? Infinity);
    // それまでの答えは保たれる
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-extra")?.resolution?.answer_id).toBe("A:Q1-1");
  });

  it("全部推奨の後に差分点検で重大な事項が増え、残枠が無ければ、確認も Build も呼ばない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(TEN_ISSUES_SURFACE),
      structured(TEN_QUESTIONS),
      structured(DIFF_CRITICAL),
    ]);
    let confirmCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        return { kind: "all-recommended" };
      },
      async confirm() {
        confirmCalls += 1;
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(Array.from({ length: 10 }, (_value, index) => `R:A:Q1-${index + 1}`)),
      ...coverAnswersFor(Array.from({ length: 10 }, (_value, index) => `A:Q1-${index + 1}`)),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    expect(confirmCalls).toBe(0);
    expect(result.stages.some((stage) => stage.stage === "confirm")).toBe(false);
  });
});

// ── Issue #434：応答が指す要件 ID を、この往復の差分の集合へ照合する ─────────────

describe("差分点検：応答が指す要件 ID を、この往復の差分の集合へ照合する（04 §3 P3・Issue #434）", () => {
  it("参照用に渡しただけの既存の要件を指す申告は、受理せず確定させない", async () => {
    const badDiff = {
      ambiguities: [{ id: "OI-bad", requirementId: "R-1", text: "既存の要件を指す", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      // 1 試行目が対象の照合で落ち、2 試行目（やり直し）も同じ誤りを返す（Issue #484）
      structured(badDiff),
      structured(badDiff),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toEqual([
      { field: "ambiguities[0].requirementId", code: "requirement-id-unknown" },
    ]);
    // 誤りの文に要件 ID の値を入れない
    expect(JSON.stringify(result.failure)).not.toContain("R-1");
  });

  it("前の往復の要件を指す申告は、受理せず確定させない（停止した往復も記録に数える）", async () => {
    const badDiff = {
      ambiguities: [{ id: "OI-bad", requirementId: "R:A:Q1-1", text: "前の往復の要件を指す", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(ROUND_2_QUESTION),
      // 2 往復目の差分の洗い出し：1 試行目と 2 試行目（やり直し）の両方が対象外を指す（Issue #484）
      structured(badDiff),
      structured(badDiff),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toEqual([
      { field: "ambiguities[0].requirementId", code: "requirement-id-unknown" },
    ]);
    expect(JSON.stringify(result.failure)).not.toContain("R:A:Q1-1");
    // 停止した往復（2 往復目）も、差分点検の記録に数えられる（Issue #434）
    // 2 往復目の対象外の参照（前の往復の要件 R:A:Q1-1 を指す未解決の事項）が、分類つきで残る
    expect(result.diffReviews).toEqual([
      { round: 1, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) },
      {
        round: 2,
        added: 1,
        openIssues: 0,
        acceptedUnwritable: 0,
        outOfScope: diffOutOfScope({
          ambiguities: 1,
          rejectedAmbiguities: 1,
          kinds: { "previous-answer": { ambiguities: 1 } },
        }),
        inherit: inheritRecord({ noParent: 1 }),
      },
    ]);
    expect(round).toBe(2);
  });
});

// ── Issue #483：enum を掛けても、制約 ID の裏付けと申告の意味の点検を省かない ────────

describe("差分点検：enum のあとも、制約 ID の裏付けと申告の点検を掛ける（04 §3 P3・Issue #483）", () => {
  it("対象内の要件 ID を指しても、文書に無い制約 ID を根拠にした申告は constraint-id-unknown で止まる", async () => {
    const unknownConstraint = {
      ambiguities: [],
      unwritable: [
        {
          id: "U-0",
          requirementId: "R:A:Q1-1",
          part: "差分の部分",
          constraintIds: ["文書に無い ID"],
          reason: "理由",
          alternative: "代案",
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(unknownConstraint),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toEqual([
      { field: "unwritable[0].constraintIds", code: "constraint-id-unknown" },
    ]);
  });

  it("対象内の要件 ID を指す申告でも、偽物の判定が裏付けを認めなければ、了承除外に入れない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(DIFF_UNWRITABLE),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      // 抜粋が主張に反する → 落とす（了承除外にしない。意味の独立の点検が働く）
      [surfaceSupportQuestionName(0)]: choice("contradicts", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.plan.accepted_unwritable).toEqual([]);
    expect(result.plan.requirements.map((requirement) => requirement.id)).not.toContain("R:alt:U-0");
    expect(result.surfaceCheck.dropped).toBe(1);
    expect(result.surfaceCheck.accepted).toBe(0);
  });
});

// ── Issue #434：差分点検でも、途中停止の進捗を残す ───────────────────────────

/** 差分の洗い出しが返す、書けない申告 2 件（差分の要件に由来する。制約 ID は文書に実在する） */
const DIFF_TWO_CLAIMS = {
  ambiguities: [],
  unwritable: [
    { id: "U-0", requirementId: "R:A:Q1-1", part: "部分 0", constraintIds: ["記録"], reason: "理由 0", alternative: "代案 0" },
    { id: "U-1", requirementId: "R:A:Q1-1", part: "部分 1", constraintIds: ["合計"], reason: "理由 1", alternative: "代案 1" },
  ],
};

describe("差分点検：途中停止でも進捗を残す（04 §3 P3・Issue #432・#434）", () => {
  it("差分の点検の最初の予約が失敗しても、件数と未実行の診断が残る（completed は false）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      // 差分の洗い出しの応答で予算を使い切る → 差分の申告の点検の最初の予約が失敗する
      structured(DIFF_UNWRITABLE, hugeUsage),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED, { budgetUsd: 1 }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("budget");
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("budget");
    // 差分の点検の記録（開始時に積む）と、未実行の診断が残る
    expect(result.surfaceCheck.completed).toBe(false);
    expect(result.surfaceCheck.accepted).toBe(0);
    expect(result.surfaceCheckDiagnostics).toEqual([
      expect.objectContaining({ index: 0, requirementId: "R:A:Q1-1", stage: "unexecuted", classification: "unexecuted" }),
    ]);
    expect(result.diffReviews).toEqual([{ round: 1, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) }]);
  });

  it("差分の点検の裏付けが途中で止まっても、仕分けまでの分類と判定が残る（completed は false）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(DIFF_TWO_CLAIMS),
    ]);
    const inner = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const triageAnswers: Record<string, JudgeAnswer> = {
      [surfaceTriageQuestionName(0)]: choice("not-a-problem", 0.9),
      [surfaceTriageQuestionName(1)]: choice("vocabulary-hole", 0.9),
    };
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        const hasTriage = Object.keys(request.questions).some((name) => name.startsWith("plan-triage:"));
        if (!hasTriage) return inner.judge(request);
        const answers: Record<string, JudgeAnswer> = {};
        for (const name of Object.keys(request.questions)) answers[name] = triageAnswers[name] ?? choice("supports", 0.9);
        // 仕分けの呼び出しだけ巨大な usage で予算を使い切る → 裏付けの予約が失敗する
        return { answers, inputTokens: 0, usage: hugeUsage, model: "judge", answeredBy: "llm" };
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED, { budgetUsd: 1 }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("budget");
    expect(result.failure?.stage).toBe("surface-check");
    // 仕分けまでに得た分類と判定が残る（全件 0 と区別できる）
    expect(result.surfaceCheck.completed).toBe(false);
    expect(result.surfaceCheck.dropped).toBe(1);
    expect(result.surfaceCheck.accepted).toBe(0);
    expect(result.surfaceCheck.judgments).toHaveLength(2);
    expect(result.surfaceCheckDiagnostics.map((claim) => claim.classification)).toEqual([
      "not-a-problem",
      "vocabulary-hole",
    ]);
    expect(result.diffReviews).toEqual([{ round: 1, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) }]);
  });
});

// ── Issue #434：差分の対象の選択（変更・削除の参照の解決）────────────────────

describe("差分の対象の選択：変更・削除は元の要件を引く（Issue #434）", () => {
  /** 要件 1 つを手で作る（`change` は任意） */
  function requirement(id: string, change?: PlanRequirement["change"]): PlanRequirement {
    return {
      id,
      text: id,
      kind: "constraining",
      origin: { input_id: "A:1", quote: id },
      ...(change === undefined ? {} : { change }),
      parts: [],
    };
  }

  it("added は対象、changed・removed は元の要件を引ければ対象、引けなければ unresolved", () => {
    const original = requirement("R-1");
    const added = requirement("R:A:Q1-1", { kind: "added", answer_id: "A:Q1-1" });
    // 同じ要件の変更（元は R-1）と、削除（元は R-1）
    const changed = requirement("R:A:Q1-2", { kind: "changed", from_requirement_id: "R-1", answer_id: "A:Q1-2" });
    const removed = requirement("R:A:Q1-3", { kind: "removed", from_requirement_id: "R-1", answer_id: "A:Q1-3" });
    // 分割の、増えた分（added）と、元の要件の変更（changed）
    const splitAdded = requirement("R:A:Q1-4", { kind: "added", answer_id: "A:Q1-4" });

    const all = [original, added, changed, removed, splitAdded];
    const selection = selectDiffRequirements(all, new Set());
    expect(selection.kind).toBe("targets");
    if (selection.kind !== "targets") return;
    // 変更を持たない要件は対象にしない。増えた・変わった・消えた分が対象になる
    expect(selection.targets.map((r) => r.id)).toEqual(["R:A:Q1-1", "R:A:Q1-2", "R:A:Q1-3", "R:A:Q1-4"]);

    // 既に点検した要件は、change を持っていても対象にしない（点検済みは ID ではなく変更の鍵で数える）
    const reviewedKeys = new Set([diffChangeKey(added) ?? ""]);
    const reviewed = selectDiffRequirements(all, reviewedKeys);
    if (reviewed.kind === "targets") {
      expect(reviewed.targets.map((r) => r.id)).toEqual(["R:A:Q1-2", "R:A:Q1-3", "R:A:Q1-4"]);
    }

    // 元の要件を解決できない changed・removed は、確定させない側に倒す
    const unknownFrom = requirement("R:A:Q1-5", { kind: "changed", from_requirement_id: "R-999", answer_id: "A:Q1-5" });
    expect(selectDiffRequirements([original, unknownFrom], new Set()).kind).toBe("unresolved");
    const noFrom = requirement("R:A:Q1-6", { kind: "removed", answer_id: "A:Q1-6" });
    expect(selectDiffRequirements([original, noFrom], new Set()).kind).toBe("unresolved");

    // 変更が無ければ、対象は空である
    expect(selectDiffRequirements([original], new Set())).toEqual({ kind: "targets", targets: [] });
  });

  it("同じ ID の要件でも、後の答えによる変更・削除は対象にする（ID だけで除外しない）", () => {
    const original = requirement("R-1");
    const added = requirement("R:A:Q1-1", { kind: "added", answer_id: "A:Q1-1" });
    // 先に added を点検済みにする
    const reviewedKeys = new Set([diffChangeKey(added) ?? ""]);

    // 同じ ID の、後の答えによる変更——鍵が変わるので対象になる
    const laterChanged = requirement("R:A:Q1-1", { kind: "changed", from_requirement_id: "R-1", answer_id: "A:Q1-2" });
    const selChanged = selectDiffRequirements([original, added, laterChanged], reviewedKeys);
    if (selChanged.kind === "targets") expect(selChanged.targets.map((r) => r.id)).toEqual(["R:A:Q1-1"]);

    // 同じ ID の、後の答えによる削除
    const laterRemoved = requirement("R:A:Q1-1", { kind: "removed", from_requirement_id: "R-1", answer_id: "A:Q1-3" });
    const selRemoved = selectDiffRequirements([original, added, laterRemoved], reviewedKeys);
    if (selRemoved.kind === "targets") expect(selRemoved.targets.map((r) => r.id)).toEqual(["R:A:Q1-1"]);

    // 同じ ID・同じ変更・同じ答えは、点検済みとして除外する（同じ変更を繰り返さない）
    const same = requirement("R:A:Q1-1", { kind: "added", answer_id: "A:Q1-1" });
    const selSame = selectDiffRequirements([original, same], reviewedKeys);
    if (selSame.kind === "targets") expect(selSame.targets).toEqual([]);

    // 同じ ID の後の変更でも、元の参照が解決できなければ確定させない
    const laterUnknown = requirement("R:A:Q1-1", { kind: "changed", from_requirement_id: "R-999", answer_id: "A:Q1-9" });
    expect(selectDiffRequirements([original, added, laterUnknown], reviewedKeys).kind).toBe("unresolved");
  });
});

// ── Issue #434：点検の番号で、判定・診断・停止理由を一意に引く ─────────────────

describe("差分点検：点検の番号で、判定・診断・停止理由を一意に引く（Issue #434）", () => {
  /** 問い 1 つを手で作る（ID は LLM 由来で、コードが `Q<版>-<n>` に組み直す） */
  function questionOf(openIssueId: string, id: string) {
    return {
      id,
      openIssueId,
      text: "どうしますか",
      choices: [
        { id: "c1", text: "こちら" },
        { id: "c2", text: "あちら" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    };
  }
  /** 初回の洗い出し：曖昧さ 3 件（3 往復に分ける）と、書けない申告 1 件（添字 0） */
  const ISSUES = {
    ambiguities: [
      { id: "OI-1", requirementId: "R-1", text: "曖昧 1", critical: true },
      { id: "OI-2", requirementId: "R-1", text: "曖昧 2", critical: true },
      { id: "OI-3", requirementId: "R-1", text: "曖昧 3", critical: true },
    ],
    unwritable: [
      { id: "U-0", requirementId: "R-1", part: "初回の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };
  /** 差分の洗い出し：書けない申告 1 件（添字 0） */
  const diffClaim = (requirementId: string, id: string) => ({
    ambiguities: [],
    unwritable: [{ id, requirementId, part: "差分の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" }],
  });

  it("初回と複数の差分が同じ添字 0 を使っても、点検の番号で一意に引ける（申告 0 件の点検と途中停止を挟む）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      // 初回の洗い出し（点検 1 の申告。添字 0）
      structured(ISSUES),
      structured({ questions: [questionOf("OI-1", "Q-1"), questionOf("OI-2", "Q-2"), questionOf("OI-3", "Q-3")] }),
      // 1 往復目の差分（点検 2。申告 0 件）
      structured(SURFACE_OUTPUT_CLEAR),
      structured({ questions: [questionOf("OI-2", "Q-1"), questionOf("OI-3", "Q-2")] }),
      // 2 往復目の差分（点検 3。添字 0 の申告）
      structured(diffClaim("R:A:Q2-1", "U-1")),
      structured({ questions: [questionOf("OI-3", "Q-1")] }),
      // 3 往復目の差分（点検 4。予算を使い切って、最初の予約が失敗して止まる）
      structured(diffClaim("R:A:Q3-1", "U-2"), hugeUsage),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1", "R:A:Q3-1"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });
    const responder: PlanResponder = {
      async answer(request) {
        // 各往復、提示された最初の問いだけに答える（1 往復に 1 要件ずつ増やす）
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, responder, { budgetUsd: 1 }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("budget");
    // 判定は、点検の番号（1=初回、3=2 往復目の差分）つき。同じ問いの名前（添字 0）が点検で区別できる
    expect(result.surfaceCheck.judgments.map((judgment) => [judgment.check, judgment.questionId])).toEqual([
      [1, "plan-triage:0"],
      [1, "plan-support:0"],
      [3, "plan-triage:0"],
      [3, "plan-support:0"],
    ]);
    // 診断も点検の番号つき。申告 0 件の点検（2）は空、途中停止の点検（4）は未実行
    expect(result.surfaceCheckDiagnostics.map((claim) => [claim.check, claim.index, claim.classification])).toEqual([
      [1, 0, "supports"],
      [3, 0, "supports"],
      [4, 0, "unexecuted"],
    ]);
    expect(result.surfaceCheck.judgments.some((judgment) => judgment.check === 2)).toBe(false);
    expect(result.surfaceCheck.completed).toBe(false);
    // 差分点検の記録は往復ごとに 3 件（停止した往復も数える）
    expect(result.diffReviews).toEqual([
      { round: 1, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) },
      { round: 2, added: 1, openIssues: 0, acceptedUnwritable: 1, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) },
      { round: 3, added: 1, openIssues: 0, acceptedUnwritable: 0, outOfScope: NO_OUT_OF_SCOPE, inherit: inheritRecord({ noParent: 1 }) },
    ]);
  });
});

// ── Issue #434・§3：受理済み申告の再申告だけを重複として除く（A）と、その記録（B）────────

/** 初回に受理される「書けない」の申告（R-1 の部分。制約 ID は 2 つとも文書に実在する） */
const ACCEPTED_CLAIM = {
  id: "U-0",
  requirementId: "R-1",
  part: "初回の部分",
  constraintIds: ["記録", "合計"] as readonly string[],
  reason: "理由",
  alternative: "代案",
};

/** 初回の洗い出し：曖昧さ 1 件（往復を作る）と、受理される「書けない」の申告 1 件 */
const BASE_SURFACE = {
  ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }],
  unwritable: [ACCEPTED_CLAIM],
};

/** 受理済みの申告の再申告（申告 ID はモデル作なので変えてある——正本にしないことの確認） */
function duplicateClaim(overrides: Partial<typeof ACCEPTED_CLAIM> = {}): typeof ACCEPTED_CLAIM {
  return { ...ACCEPTED_CLAIM, id: "U-dup", ...overrides };
}

describe("差分点検・§3：受理済み申告の正確な再申告だけを重複として除く（Issue #434）", () => {
  /**
   * 初回で U-0 を受理させ、1 往復目で R:A:Q1-1 を増やしたあとの差分点検に、与えた応答を返す。
   *
   * **差分の応答の台本は既定で 1 本だけ**である（Issue #484 の「やること 7」）。対象の照合だけで落ちる
   * 負例（やり直しの 2 試行目が起きる組）だけが、呼ぶ側で `retry: true` を立てて同じ応答をもう 1 本足す。
   * 受理される応答、制約の誤りで止まる組（D1）は 2 試行目を始めないので、台本を増やさない——増やすと、
   * 制約の誤りを誤ってやり直す実装でも期待が通ってしまう。
   */
  async function runSingleDiff(
    diffOutput: unknown,
    extraJudge: Record<string, JudgeAnswer> = {},
    options: { readonly retry?: boolean } = {},
  ): Promise<PlanResult> {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(BASE_SURFACE),
      structured(questionsFor("OI-1")),
      structured(diffOutput),
      ...(options.retry === true ? [structured(diffOutput)] : []),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
      ...extraJudge,
    });
    return runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));
  }

  it("正確な再申告だけを除く（了承除外・代案・要件は増減しない）", async () => {
    const result = await runSingleDiff({ ambiguities: [], unwritable: [duplicateClaim()] });

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 重複を除いたので、了承除外・代わりの案は初回のぶんだけ（増減しない）
    expect(result.plan.accepted_unwritable.map((entry) => entry.part_id)).toEqual(["P:U-0"]);
    const ids = result.plan.requirements.map((requirement) => requirement.id);
    expect(ids).toContain("R:alt:U-0");
    expect(ids).not.toContain("R:alt:U-dup");
    // 記録：原応答で対象外 1 件（申告）、コードで除いた 1 件、分類は原文（source）
    expect(result.diffReviews).toEqual([
      {
        round: 1,
        added: 1,
        openIssues: 0,
        acceptedUnwritable: 0,
        outOfScope: diffOutOfScope({
          claims: 1,
          deduped: 1,
          kinds: { source: { claims: 1 } },
          dedupedIndexes: [0],
        }),
        inherit: inheritRecord({ noParent: 1 }),
      },
    ]);
  });

  it("正確な再申告と、対象内の申告・重大な事項が混在しても、再申告だけを除き、対象内は F1、重大事項は次の質問へ進む", async () => {
    const inScope = { id: "U-9", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "差分の理由", alternative: "差分の代案" };
    const mixed = {
      ambiguities: [{ id: "OI-new", requirementId: "R:A:Q1-1", text: "新しい曖昧", critical: true }],
      unwritable: [duplicateClaim(), inScope],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(BASE_SURFACE),
      structured(questionsFor("OI-1")),
      structured(mixed),
      structured(questionsFor("OI-new")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 再申告だけを除き、対象内の申告は F1 に掛かって受理される（了承除外は初回＋対象内の 2 件）
    expect(result.plan.accepted_unwritable.map((entry) => entry.part_id)).toEqual(["P:U-0", "P:U-9"]);
    expect(result.plan.requirements.map((requirement) => requirement.id)).not.toContain("R:alt:U-dup");
    // 重大な事項は、次の往復で聞かれて閉じる
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual(["OI-new"]);
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-new")?.status).toBe("resolved");
    // 記録：1 往復目は対象外 1 件（申告）を除き、重大事項 1 件を開いた
    expect(result.diffReviews[0]).toEqual({
      round: 1,
      added: 1,
      openIssues: 1,
      acceptedUnwritable: 1,
      outOfScope: diffOutOfScope({ claims: 1, deduped: 1, kinds: { source: { claims: 1 } }, dedupedIndexes: [0] }),
      inherit: inheritRecord({ noParent: 1, openBySource: { surface: 1 } }),
    });
  });

  it("部分文・要件・理由・代案が違えば、重複と認めず止める（完全一致を広げない）", async () => {
    const cases: { readonly name: string; readonly claim: typeof ACCEPTED_CLAIM }[] = [
      { name: "部分文が別", claim: duplicateClaim({ part: "別の部分" }) },
      { name: "部分文の拡張", claim: duplicateClaim({ part: "初回の部分です" }) },
      { name: "要件が別", claim: duplicateClaim({ requirementId: "R-2" }) },
      { name: "理由が違う", claim: duplicateClaim({ reason: "別の理由" }) },
      { name: "代案が違う", claim: duplicateClaim({ alternative: "別の代案" }) },
    ];
    for (const { name, claim } of cases) {
      // 対象の照合だけで落ちる負例。やり直し（2 試行目）にも同じ応答を返す（Issue #484）
      const result = await runSingleDiff({ ambiguities: [], unwritable: [claim] }, {}, { retry: true });
      expect(result.kind, name).toBe("stopped");
      if (result.kind !== "stopped") continue;
      expect(result.failure?.stage, name).toBe("surface");
      expect(result.failure?.kind, name).toBe("unmet");
      // 重複と認めず、対象外 1 件を断った（除いていない）
      const out = result.diffReviews[0]?.outOfScope;
      expect(out?.deduped, name).toBe(0);
      expect(out?.rejectedClaims, name).toBe(1);
    }
  });

  it("制約集合は、並び替えだけの同じ全集合を除ける（追加・欠落・空・未知は断る）", async () => {
    // 正例：並び替えだけ
    const reordered = await runSingleDiff({ ambiguities: [], unwritable: [duplicateClaim({ constraintIds: ["合計", "記録"] })] });
    expect(reordered.kind).toBe("confirmed");
    expect(reordered.diffReviews[0]?.outOfScope.deduped).toBe(1);

    // 負例（対象の照合だけで断る）：追加・欠落。制約の裏付けは通るが、受理済みの再申告とは認めない集合なので
    // 対象外として断り、やり直し（2 試行目）へ回る。台本は呼ぶ側で 2 本目を明示して足す（Issue #484）
    const targetNegatives: { readonly name: string; readonly constraintIds: readonly string[] }[] = [
      { name: "追加", constraintIds: ["記録", "合計", "アプリの名前・説明"] },
      { name: "欠落", constraintIds: ["記録"] },
    ];
    for (const { name, constraintIds } of targetNegatives) {
      const result = await runSingleDiff(
        { ambiguities: [], unwritable: [duplicateClaim({ constraintIds })] },
        {},
        { retry: true },
      );
      expect(result.kind, name).toBe("stopped");
      if (result.kind !== "stopped") continue;
      expect(result.failure?.kind, name).toBe("unmet");
      expect(result.diffReviews[0]?.outOfScope.deduped, name).toBe(0);
      // 対象の照合で落ちた試行が 2 行（やり直しへ回った）
      expect(result.surfaceTargetAttempts.map((attempt) => attempt.result), name).toEqual(["target", "target"]);
    }

    // 負例（制約の裏付けで断る）：空・未知。対象の照合へ回さず、1 試行目で制約の誤りとして止まる
    // ——やり直しの台本は**足さない**（足すと、誤ってやり直す実装でも期待が通ってしまう。Issue #484）
    const constraintNegatives: { readonly name: string; readonly constraintIds: readonly string[] }[] = [
      { name: "空", constraintIds: [] },
      { name: "未知", constraintIds: ["文書に無い ID"] },
    ];
    for (const { name, constraintIds } of constraintNegatives) {
      const result = await runSingleDiff({ ambiguities: [], unwritable: [duplicateClaim({ constraintIds })] });
      expect(result.kind, name).toBe("stopped");
      if (result.kind !== "stopped") continue;
      expect(result.failure?.kind, name).toBe("unmet");
      expect(result.surfaceTargetAttempts.map((attempt) => attempt.result), name).toEqual(["accepted"]);
      expect(result.diffReviews[0]?.outOfScope.deduped, name).toBe(0);
    }
  });

  it("曖昧さは重複と認めない（要件・文・critical が違っても、対象外なら止める）", async () => {
    // 見せた既存の ID（OI-1）は使わない——Issue #887 で、既存の事項の ID を使った応答は形で断られる。
    const ambiguities = [
      { id: "OI-diff", requirementId: "R-2", text: "曖昧", critical: true },
      { id: "OI-diff", requirementId: "R-1", text: "別の文", critical: true },
      { id: "OI-diff", requirementId: "R-1", text: "曖昧", critical: false },
      { id: "OI-diff-2", requirementId: "R-1", text: "新しい要件と矛盾する", critical: true },
    ];
    for (const ambiguity of ambiguities) {
      // 対象の照合だけで断る負例。やり直し（2 試行目）にも同じ応答を返す（Issue #484）
      const result = await runSingleDiff({ ambiguities: [ambiguity], unwritable: [] }, {}, { retry: true });
      expect(result.kind, `${ambiguity.requirementId}/${ambiguity.critical}`).toBe("stopped");
      if (result.kind !== "stopped") continue;
      expect(result.failure?.stage).toBe("surface");
      expect(result.failure?.kind).toBe("unmet");
      // 除かず、断った（分類は内部の対応で決まる。R-1 は原文、R-2 も原文）
      expect(result.diffReviews[0]?.outOfScope.deduped).toBe(0);
      expect(result.diffReviews[0]?.outOfScope.rejectedAmbiguities).toBe(1);
      expect(result.diffReviews[0]?.outOfScope.kinds.some((entry) => entry.ambiguities > 0)).toBe(true);
    }
  });

  it("正確な重複と、対象外の未知が同時にあるときは、後者で段ごと止め、識別した重複件数も残す", async () => {
    const unknown = { id: "U-x", requirementId: "R:unknown", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" };
    // 対象外の未知で断る負例。やり直し（2 試行目）にも同じ応答を返す（Issue #484）
    const result = await runSingleDiff({ ambiguities: [], unwritable: [duplicateClaim(), unknown] }, {}, { retry: true });

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    // 原応答で対象外 2 件（申告）・除いた 1 件・断った 1 件。分類は原文 1・未知 1
    expect(result.diffReviews[0]?.outOfScope).toEqual(
      diffOutOfScope({
        claims: 2,
        deduped: 1,
        rejectedClaims: 1,
        kinds: { source: { claims: 1 }, unknown: { claims: 1 } },
        dedupedIndexes: [0],
      }),
    );
    // 誤りの文に、要件 ID の値を入れない
    expect(JSON.stringify(result.failure)).not.toContain("R:unknown");
  });

  it("対象内の申告は、受理済みの形に似ていても差分の点検を飛ばさない（F1 に掛ける）", async () => {
    // 対象内（R:A:Q1-1）の申告は、対象外の照合をせず、従来どおり F1 に掛ける
    const inScope = { id: "U-dup", requirementId: "R:A:Q1-1", part: "初回の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" };
    const result = await runSingleDiff({ ambiguities: [], unwritable: [inScope] });

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 従来の F1（仕分け・裏付け）に掛かり、受理されて了承除外が増える
    expect(result.plan.accepted_unwritable.map((entry) => entry.part_id)).toEqual(["P:U-0", "P:U-dup"]);
    expect(result.diffReviews[0]?.outOfScope).toEqual(NO_OUT_OF_SCOPE);
  });

  it("制約検査で止まっても、対象外の集合・分類と、識別済みの重複件数を保存する（D1）", async () => {
    // 空の制約を持つ申告（存在しない要件を指す）と、対象外の曖昧さを、正確な再申告に混ぜる
    const empty = { id: "U-empty", requirementId: "R:unknown", part: "部分", constraintIds: [], reason: "理由", alternative: "代案" };
    const outAmbiguity = { id: "OI-old", requirementId: "R-1", text: "古い曖昧", critical: true };
    const result = await runSingleDiff({ ambiguities: [outAmbiguity], unwritable: [duplicateClaim(), empty] });

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    // 空の制約は、形と現文書の検査で断る（除外で隠さない）
    expect(result.failure?.problems).toEqual([{ field: "unwritable[1].constraintIds", code: "constraint-id-missing" }]);
    // 止まっても、対象外の集合・分類と、識別済みの重複件数（原添字つき）は残る
    expect(result.diffReviews[0]?.outOfScope).toEqual(
      diffOutOfScope({
        scanned: true,
        claims: 2,
        ambiguities: 1,
        deduped: 1,
        rejectedClaims: 1,
        rejectedAmbiguities: 1,
        kinds: { source: { claims: 1, ambiguities: 1 }, unknown: { claims: 1 } },
        dedupedIndexes: [0],
      }),
    );
    // 制約の誤りで止まる組は参照のやり直しへ回さない——差分の surface 段の実開始は 1・形のやり直し 0・
    // 照合の通知 1 行だけ（台本も増やさない）。誤ってやり直す実装なら、台本が尽きて種別が変わり落ちる
    const lastSurface = [...result.stages].reverse().find((stage) => stage.stage === "surface");
    expect(lastSurface?.attempts.started).toBe(1);
    expect(lastSurface?.retries.shape).toBe(0);
    expect(result.surfaceTargetAttempts.map((attempt) => [attempt.attempt, attempt.result])).toEqual([[1, "accepted"]]);
  });

  it("正規化しても接頭辞が残る既知 ID の再申告は、別の集合なので重複と認めず止める（D2）", async () => {
    const documents = [{ name: "語彙の意味", text: "### action\n説明。\n### ### ### action\n説明。" }];
    const accepted = { id: "U-0", requirementId: "R-1", part: "初回の部分", constraintIds: ["action"], reason: "理由", alternative: "代案" };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }], unwritable: [accepted] }),
      structured(questionsFor("OI-1")),
      // 1 回の正規化で `### action` になる（元の集合 `action` とは別の、実在する集合）
      // 1 試行目が対象の照合で落ち、2 試行目（やり直し）にも同じ応答を返す（Issue #484）
      structured({ ambiguities: [], unwritable: [{ ...accepted, id: "U-dup", constraintIds: ["### ### action"] }] }),
      structured({ ambiguities: [], unwritable: [{ ...accepted, id: "U-dup", constraintIds: ["### ### action"] }] }),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED, { documents }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    // 2 試行目まで参照のやり直しへ回り、対象外の停止（unmet・requirement-id-unknown）で止まる（Issue #484）
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems?.some((problem) => problem.code === "requirement-id-unknown")).toBe(true);
    // 二重に正規化しないので、`### action` と `action` を同一視せず、重複ではなく却下になる
    expect(result.diffReviews[0]?.outOfScope.deduped).toBe(0);
    expect(result.diffReviews[0]?.outOfScope.rejectedClaims).toBe(1);
  });
});

describe("差分点検・§3：重複と認めない構造の条件（Issue #434）", () => {
  /** 要件 1 つを手で作る */
  function requirement(id: string, parts: readonly PlanPart[] = []): PlanRequirement {
    return { id, text: id, kind: "constraining", origin: { input_id: "S-1", quote: id }, parts };
  }
  const acceptedPart: PlanPart = { id: "P:U-0", text: "初回の部分", disposition: "accepted_removal" };
  const entry: PlanAcceptedUnwritable = {
    part_id: "P:U-0",
    alternative_id: "R:alt:U-0",
    basis: { doc_version: "v1", location: "初回の部分", constraint_id: "記録" },
  };
  const snapshot: AcceptedClaimSnapshot = {
    requirementId: "R-1",
    partId: "P:U-0",
    part: "初回の部分",
    reason: "理由",
    alternative: "代案",
    alternativeId: "R:alt:U-0",
    constraintIds: ["記録"],
    requirementText: "R-1",
    changeKey: undefined,
    docVersion: "v1",
  };
  const claim = { id: "U-dup", requirementId: "R-1", part: "初回の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" };
  const base = {
    claim,
    requirements: [requirement("R-1", [acceptedPart]), requirement("R:alt:U-0")],
    acceptedUnwritable: [entry],
    snapshots: [snapshot],
    docVersion: "v1",
  };

  it("すべて揃えば、重複と認める", () => {
    expect(isAcceptedUnwritableDuplicate(base)).toBe(true);
  });

  it("parts だけ accepted_removal（了承除外の対応が無い）は重複と認めない", () => {
    expect(isAcceptedUnwritableDuplicate({ ...base, acceptedUnwritable: [] })).toBe(false);
  });

  it("受理した元申告の控えが無ければ重複と認めない", () => {
    expect(isAcceptedUnwritableDuplicate({ ...base, snapshots: [] })).toBe(false);
  });

  it("part_id に了承除外が複数対応すれば重複と認めない", () => {
    expect(isAcceptedUnwritableDuplicate({ ...base, acceptedUnwritable: [entry, entry] })).toBe(false);
  });

  it("対応する代案が存在しなければ重複と認めない", () => {
    expect(isAcceptedUnwritableDuplicate({ ...base, requirements: [requirement("R-1", [acceptedPart])] })).toBe(false);
  });

  it("要件の文が受理時から変わっていれば重複と認めない", () => {
    const changed: PlanRequirement = { ...requirement("R-1", [acceptedPart]), text: "変わった文" };
    expect(isAcceptedUnwritableDuplicate({ ...base, requirements: [changed, requirement("R:alt:U-0")] })).toBe(false);
  });

  it("別の要件が同じ part_id を持てば、重複と認めない（D3）", () => {
    const other = requirement("R-other", [{ id: "P:U-0", text: "別の文", disposition: "accepted_removal" }]);
    expect(isAcceptedUnwritableDuplicate({ ...base, requirements: [...base.requirements, other] })).toBe(false);
  });

  it("同じ要件の中に同じ part_id・別の文があれば、重複と認めない（D3）", () => {
    const r1 = requirement("R-1", [acceptedPart, { id: "P:U-0", text: "別の文", disposition: "accepted_removal" }]);
    expect(isAcceptedUnwritableDuplicate({ ...base, requirements: [r1, requirement("R:alt:U-0")] })).toBe(false);
  });

  it("受理した控えの対応（part_id・代わりの案の ID）が入れ替わっていれば、重複と認めない（D3）", () => {
    expect(isAcceptedUnwritableDuplicate({ ...base, snapshots: [{ ...snapshot, partId: "P:other" }] })).toBe(false);
    expect(isAcceptedUnwritableDuplicate({ ...base, snapshots: [{ ...snapshot, alternativeId: "R:alt:other" }] })).toBe(false);
  });

  it("制約集合は、1 回だけ正規化した値をそのまま比べる（接頭辞が残る別集合は同一視しない。D2）", () => {
    // 別の集合（`action` と `### action`）→ 重複と認めない
    expect(
      isAcceptedUnwritableDuplicate({
        ...base,
        snapshots: [{ ...snapshot, constraintIds: ["action"] }],
        claim: { ...claim, constraintIds: ["### action"] },
      }),
    ).toBe(false);
    // どちらも `### action`（正規化後に接頭辞が残る既知 ID）→ 同じ集合なので重複と認める
    expect(
      isAcceptedUnwritableDuplicate({
        ...base,
        snapshots: [{ ...snapshot, constraintIds: ["### action"] }],
        claim: { ...claim, constraintIds: ["### action"] },
      }),
    ).toBe(true);
    // どちらも `action` → 重複と認める
    expect(
      isAcceptedUnwritableDuplicate({
        ...base,
        snapshots: [{ ...snapshot, constraintIds: ["action"] }],
        claim: { ...claim, constraintIds: ["action"] },
      }),
    ).toBe(true);
  });
});

// ── Issue #460：同じ ID の開いている事項の行を畳まず、衝突は問いの前に有限の理由で止める ──────────

describe("同じ ID の開いている事項の行を畳まず、衝突は問いの前に有限の理由で止める（Issue #460）", () => {
  it("新しい分類 duplicate-open-issue は、有限の一覧にあり other に消えない", () => {
    expect(planDiagnosisCode("duplicate-open-issue")).toBe("duplicate-open-issue");
    expect(planDiagnosisCode("知らない分類")).toBe("other");
  });

  /** 同じことを聞く 2 件（OI-a・OI-b）と、別の 1 件（OI-x）を返す P3 の答え */
  const GROUPED_SURFACE_THREE = {
    ambiguities: [
      { id: "OI-a", requirementId: "R-1", text: "同じ問い 1", critical: true },
      { id: "OI-b", requirementId: "R-1", text: "同じ問い 2", critical: true },
      { id: "OI-x", requirementId: "R-2", text: "別の問い", critical: true },
    ],
    unwritable: [],
  };
  /** OI-a と OI-b を 1 問で閉じ、OI-x を別の 1 問で聞く P4 の答え */
  const GROUPED_QUESTIONS_TWO = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI-a",
        alsoCloses: ["OI-b"],
        text: "まとめて聞く",
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
      {
        id: "Q-2",
        openIssueId: "OI-x",
        text: "別に聞く",
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };

  async function runGroupedTwo(responder: PlanResponder): Promise<PlanResult> {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(GROUPED_SURFACE_THREE),
      structured(GROUPED_QUESTIONS_TWO),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q1-2"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2"]),
    });
    return runPlan(makePlanInput(recording.client, judge, responder));
  }

  it("主の事項と alsoCloses が同じ答えの ID で閉じ、他の行には触れない（通常の答えと全部推奨の両方）", async () => {
    const normal: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    for (const responder of [normal, ALL_RECOMMENDED]) {
      const result = await runGroupedTwo(responder);
      expect(result.kind).toBe("confirmed");
      if (result.kind !== "confirmed") continue;
      // 主の OI-a と一緒に閉じる OI-b が、同じ（組み直した）答えの ID で閉じる
      expect(result.plan.open_issues.find((issue) => issue.id === "OI-a")?.resolution?.answer_id).toBe("A:Q1-1");
      expect(result.plan.open_issues.find((issue) => issue.id === "OI-b")?.resolution?.answer_id).toBe("A:Q1-1");
      // 別の行（OI-x）は、別の問いの答えで閉じる（一緒に閉じる一覧に触れられない）
      expect(result.plan.open_issues.find((issue) => issue.id === "OI-x")?.resolution?.answer_id).toBe("A:Q1-2");
      // 同じ ID の行を増やしていない
      expect(result.plan.open_issues.filter((issue) => issue.id === "OI-a")).toHaveLength(1);
      expect(result.openIssueConflicts).toEqual({ ids: 0, rows: [], attribution: [], emptyTargets: 0, round: null });
      expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    }
  });

  /** 4 件の重大な曖昧さ（OI-1〜OI-4）を返す P3 の答え */
  const SURFACE_FOUR = {
    ambiguities: Array.from({ length: 4 }, (_value, index) => ({
      id: `OI-${index + 1}`,
      requirementId: "R-1",
      text: `曖昧 ${index + 1}`,
      critical: true,
    })),
    unwritable: [],
  };
  /** 4 件の事項に 1 問ずつ（LLM の id はコードが組み直す） */
  const QUESTIONS_FOUR = {
    questions: Array.from({ length: 4 }, (_value, index) => ({
      id: `Q-${index + 1}`,
      openIssueId: `OI-${index + 1}`,
      text: `問い ${index + 1}`,
      choices: [
        { id: "c1", text: "こちら" },
        { id: "c2", text: "あちら" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    })),
  };

  it("不受理の答え（質問に無い・選択肢に無い・古い版・長すぎる自由入力）は何も解決せず、事項は開いたまま次の往復に回る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_FOUR),
      // 1 往復目：4 件に問いを出す。答えはどれも不受理（下の responder）
      structured(QUESTIONS_FOUR),
      // 2 往復目：まだ開いている 4 件に、もう一度問いを出す
      structured(QUESTIONS_FOUR),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q2-1", "R:A:Q2-2", "R:A:Q2-3", "R:A:Q2-4"]),
      ...coverAnswersFor(["A:Q2-1", "A:Q2-2", "A:Q2-3", "A:Q2-4"]),
    });
    const asked: PlanAnswerRequest[] = [];
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        round += 1;
        if (round === 1) {
          // 質問に無い・選択肢に無い・古い版・長すぎる自由入力（どれも要件にならない）
          return {
            kind: "answers",
            answers: [
              { id: "A-1", questionId: "Q1-1", revision: 1, choiceId: "cX" },
              { id: "A-2", questionId: "Q1-2", revision: 0, choiceId: "c1" },
              { id: "A-3", questionId: "Q99-9", revision: 1, choiceId: "c1" },
              { id: "A-4", questionId: "Q1-4", revision: 1, freeText: "長すぎる自由入力" },
            ],
          };
        }
        return { kind: "all-recommended" };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, responder, { freeTextMax: 4 }));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 1 往復目で何も解決せず、同じ 4 件が 2 往復目にも聞かれる（開いたまま次の往復に回る）
    expect(asked).toHaveLength(2);
    expect(asked[0]?.questions.map((question) => question.openIssueId)).toEqual(["OI-1", "OI-2", "OI-3", "OI-4"]);
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual(["OI-1", "OI-2", "OI-3", "OI-4"]);
    // 入力・要件・resolution のどれも、不受理の答えからは増えていない
    expect(result.plan.inputs.filter((input) => input.kind === "answer").map((input) => input.id)).toEqual([
      "A:Q2-1",
      "A:Q2-2",
      "A:Q2-3",
      "A:Q2-4",
    ]);
    expect(result.plan.requirements.map((requirement) => requirement.id)).toEqual([
      "R-1",
      "R-2",
      "R:A:Q2-1",
      "R:A:Q2-2",
      "R:A:Q2-3",
      "R:A:Q2-4",
    ]);
    const recordText = JSON.stringify(result.plan);
    expect(recordText).not.toContain("A-1");
    expect(recordText).not.toContain("Q99-9");
    // 解決の根拠は、2 往復目の受理された答えだけを指す
    for (const [index, id] of ["OI-1", "OI-2", "OI-3", "OI-4"].entries()) {
      expect(result.plan.open_issues.find((issue) => issue.id === id)?.resolution?.answer_id).toBe(`A:Q2-${index + 1}`);
    }
  });

  /** 与えた P3 の応答を 2 回（やり直しまで）返して 1 回流す */
  async function runSurfaceTwice(surface: unknown): Promise<PlanResult> {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(surface),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    return runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));
  }

  it("同一応答内の同じ ID の 2 件は、形の誤り（issue-id-duplicated）で断られ、2 回続けば malformed で止まる（Issue #887）", async () => {
    const sameContent = {
      ambiguities: [
        { id: "OI-dup", requirementId: "R-1", text: "同じ文", critical: true },
        { id: "OI-dup", requirementId: "R-1", text: "同じ文", critical: true },
      ],
      unwritable: [],
    };
    const differentRequirement = {
      ambiguities: [
        { id: "OI-dup", requirementId: "R-1", text: "同じ文", critical: true },
        { id: "OI-dup", requirementId: "R-2", text: "同じ文", critical: true },
      ],
      unwritable: [],
    };
    for (const surface of [sameContent, differentRequirement]) {
      const result = await runSurfaceTwice(surface);
      // 行を足す前（形の検査）に断るので、duplicate-open-issue の停止には至らない
      expect(result.kind).toBe("stopped");
      if (result.kind !== "stopped") continue;
      expect(result.failure?.stage).toBe("surface");
      expect(result.failure?.kind).toBe("malformed");
      expect(result.failure?.problems?.some((problem) => problem.code === "issue-id-duplicated")).toBe(true);
      expect(result.openIssueConflicts.ids).toBe(0);
      expect(result.closedByDefault).toEqual([]);
      expect(result.stages.some((stage) => stage.stage === "questions")).toBe(false);
    }
  });

  it("入力の要件の ID が重複して目録が同じ ID の行を 2 行作ると、既定の決定が 0 件のまま duplicate-open-issue で止まる", async () => {
    const duplicateRequirementList = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する", position: { start: 0, end: 8 } },
        { id: "R-1", text: "件数を合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(duplicateRequirementList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }, ["R-1"]),
      ...coverAnswersFor([]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 既定の決定は 0 件のまま（目録の行が 2 つあるので既定の対象にしない）
    expect(result.closedByDefault).toEqual([]);
    expect(result.reasons).toEqual([{ source: "session", code: "duplicate-open-issue", path: "open_issues" }]);
    expect(result.openIssueConflicts.ids).toBe(1);
    expect(result.openIssueConflicts.rows).toEqual([{ existing: "catalog", added: "catalog", count: 1 }]);
    expect(result.stages.some((stage) => stage.stage === "questions")).toBe(false);
    // 同じ「点検の版・要件 ID・観点 ID」の行が 2 行あり、登録も 2 件ある。**先頭行だけを更新せず**、
    // 登録 1 件につき未反映の一致行を 1 行ずつ消費して、2 行とも opened にする（Issue #1007）
    const periodRows = result.catalogTrace?.catalog.filter(
      (row) => row.check === 1 && row.requirementId === "R-1" && row.facetId === "period",
    );
    expect(periodRows).toHaveLength(2);
    expect(periodRows?.every((row) => row.disposition === "opened")).toBe(true);
  });

  it("差分の点検が往復ごとに作る申告点検の曖昧さの ID は衝突せず、既定で閉じる事項も変わらない", async () => {
    const initialSurface = {
      ambiguities: [],
      unwritable: [
        { id: "U-0", requirementId: "R-1", part: "初回の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
      ],
    };
    const diffSurface = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(initialSurface),
      // 1 往復目：点検 1 の曖昧さ（添字 0）への問い
      structured(questionsFor("OI:surface-check:1:0")),
      // 1 往復目の差分点検：点検 2 の曖昧さ（同じ添字 0）
      structured(diffSurface),
      // 2 往復目：点検 2 の曖昧さへの問い
      structured(questionsFor("OI:surface-check:2:0")),
      // 2 往復目の差分点検：もう開かない
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
      [surfaceTriageQuestionName(0)]: choice("ambiguity", 0.9),
    });
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 初回（点検 1）と差分（点検 2）が同じ添字 0 を使っても、ID が衝突しない
    expect(
      result.plan.open_issues.map((issue) => issue.id).filter((id) => id.startsWith("OI:surface-check:")),
    ).toEqual(["OI:surface-check:1:0", "OI:surface-check:2:0"]);
    for (const id of ["OI:surface-check:1:0", "OI:surface-check:2:0"]) {
      expect(result.plan.open_issues.find((issue) => issue.id === id)?.status).toBe("resolved");
    }
    // 既定で閉じた事項は、目録の既定のまま（ID の形を変えても変わらない）
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    expect(result.openIssueConflicts).toEqual({ ids: 0, rows: [], attribution: [], emptyTargets: 0, round: null });
  });
});

// ── Issue #461：答えから生まれた要件が、答えが解いた観点と親で決まった観点を引き継ぐ ──────

/** 親の目録の重大な観点 OI:catalog:R-1:aggregation に答える P4（選択肢の文が要件の値になる） */
const INHERIT_QUESTIONS = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI:catalog:R-1:aggregation",
      text: "どう数えますか",
      choices: [
        { id: "c1", text: "全員を数える" },
        { id: "c2", text: "自分のみ数える" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
  ],
};

/** 主がモデル作・`alsoCloses` にコード作の目録の事項がある P4（選択肢の文が要件の値になる） */
const INHERIT_GROUPED_QUESTIONS = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI-extra",
      alsoCloses: ["OI:catalog:R-1:aggregation"],
      text: "どう数えますか",
      choices: [
        { id: "c1", text: "全員を数える" },
        { id: "c2", text: "自分のみ数える" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
  ],
};

/** 親の目録の観点 2 つ（aggregation・counted-state）に 1 問ずつ答える P4 */
const INHERIT_QUESTIONS_TWO = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI:catalog:R-1:aggregation",
      text: "どう数えますか",
      choices: [
        { id: "c1", text: "全員を数える" },
        { id: "c2", text: "自分のみ数える" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
    {
      id: "Q-2",
      openIssueId: "OI:catalog:R-1:counted-state",
      text: "どの状態を数えますか",
      choices: [
        { id: "c1", text: "実施した会議だけ数える" },
        { id: "c2", text: "予定も数える" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
  ],
};

/** 別々の要件のコード作の事項（R-1 と R-2）を 1 問で閉じる P4 */
const INHERIT_TWO_REQUIREMENT_QUESTIONS = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI:catalog:R-1:aggregation",
      alsoCloses: ["OI:catalog:R-2:aggregation"],
      text: "どう数えますか",
      choices: [
        { id: "c1", text: "全員を数える" },
        { id: "c2", text: "自分のみ数える" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
  ],
};

/** 提示された問いに、すべて最初の選択肢で答える答える役 */
const ANSWER_FIRST: PlanResponder = {
  async answer(request) {
    return { kind: "answers", answers: request.questions.map((question) => answerTo(question, "c1")) };
  },
  async confirm() {
    return "build";
  },
};

describe("差分点検：答えから生まれた要件が、答えの解いた観点を引き継ぐ（04 §3 P4・§6 の 1・Issue #461）", () => {
  /** 親の目録の観点に答え、差分の目録が同じ観点を未指定と返す 1 往復の流れを組む */
  async function runInherit(judgeAnswers: Record<string, JudgeAnswer>, responder: PlanResponder = ANSWER_FIRST) {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({ ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }), ...judgeAnswers });
    return runPlan(makePlanInput(recording.client, judge, responder));
  }

  it("親の目録の重大な観点に答えると、差分の目録が同じ観点を未指定と返しても開かず、questions の段が 1 回のまま確定する（通常の答えと全部推奨の両方）", async () => {
    for (const responder of [ANSWER_FIRST, ALL_RECOMMENDED]) {
      const result = await runInherit(
        {
          ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
          ...coverAnswers("A:Q1-1"),
        },
        responder,
      );
      expect(result.kind).toBe("confirmed");
      if (result.kind !== "confirmed") continue;
      // questions の段は 1 回だけ（差分の観点を開き直して聞かない）
      expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(1);
      // 確定した仕様に、引き継いだ観点が resolved で載り、根拠が D:inherit: の決定である
      const inherited = result.plan.open_issues.find((issue) => issue.id === "OI:catalog:R:A:Q1-1:aggregation");
      expect(inherited?.status).toBe("resolved");
      const decisionId = inherited?.resolution?.decision_id ?? "";
      expect(decisionId).toBe("D:inherit:OI:catalog:R:A:Q1-1:aggregation");
      expect(result.plan.decisions.find((decision) => decision.id === decisionId)?.value).toBe("全員を数える");
      // 根拠の決定の理由に、親の事項の ID が入る
      expect(result.plan.decisions.find((decision) => decision.id === decisionId)?.reason).toContain(
        "OI:catalog:R-1:aggregation",
      );
      // 既定では閉じていない
      expect(result.closedByDefault).toEqual([]);
      // 確定した仕様の検査を通る
      expect(await checkConfirmedPlan(result.plan)).toEqual([]);
      // 引き継ぎの記録（種類 a・観点 aggregation・親なしは 0）
      expect(result.diffReviews[0]?.inherit).toMatchObject({
        facets: [{ kind: "a", facetId: "aggregation", count: 1 }],
        noParent: 0,
        multipleParents: 0,
        openBySource: [
          { source: "catalog", count: 0 },
          { source: "surface", count: 0 },
          { source: "surface-check", count: 0 },
        ],
      });
    }
  });

  it("主がモデル作の事項で、alsoCloses にコード作の目録の事項がある問いに答えても、同じく引き継ぐ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(INHERIT_GROUPED_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(1);
    expect(result.plan.open_issues.find((issue) => issue.id === "OI:catalog:R:A:Q1-1:aggregation")?.status).toBe(
      "resolved",
    );
    expect(result.diffReviews[0]?.inherit).toMatchObject({
      facets: [{ kind: "a", facetId: "aggregation", count: 1 }],
      noParent: 0,
    });
  });

  it("親で別の観点が答え・既定で解決済みなら、その観点も開かず、値がそれぞれ元の値と一致する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_QUESTIONS_TWO),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation", "counted-state", "period"] }),
      ...catalogUnspecifiedFor(
        {
          "R:A:Q1-1": ["aggregation", "counted-state", "period"],
          "R:A:Q1-2": ["aggregation", "counted-state", "period"],
        },
        ["R:A:Q1-1", "R:A:Q1-2"],
      ),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(1);
    const valueOf = (id: string): string | undefined =>
      result.plan.decisions.find((decision) => decision.id === id)?.value;
    // (a) 答えが解いた観点
    expect(valueOf("D:inherit:OI:catalog:R:A:Q1-1:aggregation")).toBe("全員を数える");
    expect(valueOf("D:inherit:OI:catalog:R:A:Q1-2:counted-state")).toBe("実施した会議だけ数える");
    // (b) 別の答えで解けた観点（値が入れ替わらない）
    expect(valueOf("D:inherit:OI:catalog:R:A:Q1-1:counted-state")).toBe("実施した会議だけ数える");
    expect(valueOf("D:inherit:OI:catalog:R:A:Q1-2:aggregation")).toBe("全員を数える");
    // (c) 既定で解けた観点
    expect(valueOf("D:inherit:OI:catalog:R:A:Q1-1:period")).toBe("期間の条件を足さない");
    expect(valueOf("D:inherit:OI:catalog:R:A:Q1-2:period")).toBe("期間の条件を足さない");
    // 既定で閉じた事項は、初回の 1 件のままで増えない
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
  });

  it("親の目録が開かなかった観点は開いて次の往復で聞き、親が答え由来なら親の引き継ぎ（d）も引き継ぐ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：差分的に開いた counted-state に問いを出す
      structured(questionsFor("OI:catalog:R:A:Q1-1:counted-state")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation", "counted-state"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["aggregation", "counted-state"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 1 往復目で counted-state を開いて、2 往復目に聞く
    expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(2);
    // 1 往復目：aggregation は引き継ぎ、counted-state は開く
    expect(result.diffReviews[0]?.inherit).toEqual(
      inheritRecord({ facets: [{ kind: "a", facetId: "aggregation", count: 1 }], openBySource: { catalog: 1 } }),
    );
    // 2 往復目：counted-state は (a)、親が引き継いだ aggregation は (d) として引き継ぐ
    expect(result.diffReviews[1]?.inherit.facets).toEqual([
      { kind: "a", facetId: "counted-state", count: 1 },
      { kind: "d", facetId: "aggregation", count: 1 },
    ]);
    const valueOf = (id: string): string | undefined =>
      result.plan.decisions.find((decision) => decision.id === id)?.value;
    expect(valueOf("D:inherit:OI:catalog:R:A:Q1-1:aggregation")).toBe("全員を数える");
    expect(valueOf("D:inherit:OI:catalog:R:A:Q2-1:aggregation")).toBe("全員を数える");
    expect(valueOf("D:inherit:OI:catalog:R:A:Q2-1:counted-state")).toBe("こちら");
  });

  it("集合にコード作の事項が無い問い（モデル作の曖昧さだけ）に答えても、引き継がず従来どおり開く", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R:A:Q1-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question, "c1")) };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({}, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 親なしなので、差分の目録が返した重大な観点は開かれ、次の往復で聞かれる
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual(["OI:catalog:R:A:Q1-1:aggregation"]);
    expect(result.diffReviews[0]?.inherit).toMatchObject({ noParent: 1, facets: [] });
  });

  it("alsoCloses が 2 要件のコード作の事項を含むなら、(a) だけを引き継ぎ、親が複数として報告する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_TWO_REQUIREMENT_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"], "R-2": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.diffReviews[0]?.inherit).toMatchObject({
      facets: [{ kind: "a", facetId: "aggregation", count: 1 }],
      multipleParents: 1,
      noParent: 0,
    });
  });

  it("受理されなかった答えでは何も引き継がず、入力・要件・決定のどれも増えない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_QUESTIONS),
      // 1 往復目は受け付けられない → 新しい要件が増えないので差分点検を呼ばない
      structured(INHERIT_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        const question = request.questions[0];
        if (round === 1) {
          // 選択肢に無い答え → 受理されない
          return { kind: "answers", answers: [{ id: "A-1", questionId: question?.id ?? "", revision: question?.revision ?? 1, choiceId: "cX" }] };
        }
        return { kind: "answers", answers: request.questions.map((one) => answerTo(one, "c1")) };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["aggregation"] }, ["R:A:Q2-1"]),
      ...coverAnswers("A:Q2-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 受理されなかった 1 往復目は、差分点検の記録を積まない（増えた要件が無い）
    expect(result.diffReviews.map((review) => review.round)).toEqual([2]);
    // 入力・要件は、受理された 2 往復目の分だけ
    expect(result.plan.inputs.filter((input) => input.kind === "answer").map((input) => input.id)).toEqual(["A:Q2-1"]);
    expect(result.plan.requirements.map((requirement) => requirement.id)).toEqual(["R-1", "R-2", "R:A:Q2-1"]);
    // 受理されなかった答えの ID は、どこにも残らない
    expect(JSON.stringify(result.plan)).not.toContain("A-1");
  });

  it("P3 が引き継いだ事項と同じ ID を行として返す応答は、C1（issue-id-reused）で断られ、2 回続けば malformed で止まる", async () => {
    const sameIdAmbiguity = {
      ambiguities: [
        { id: "OI:catalog:R:A:Q1-1:aggregation", requirementId: "R:A:Q1-1", text: "同じ ID の曖昧さ", critical: true },
      ],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_QUESTIONS),
      // 差分の洗い出し：引き継いだ事項と同じ ID を返す（1 回目・やり直しの 2 回目とも）
      structured(sameIdAmbiguity),
      structured(sameIdAmbiguity),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.kind).toBe("malformed");
    expect(result.failure?.problems?.some((problem) => problem.code === "issue-id-reused")).toBe(true);
    // 断った件の記録が新しい欄に残る（版 2・試行 1 と 2）。提示元は「今回の引き継ぎ」
    expect(result.surfaceIdReuse).toEqual([
      { check: 2, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ inherited: 1 }) },
      { check: 2, attempt: 2, responses: 1, distinctIds: 1, bySource: idReuseBySource({ inherited: 1 }) },
    ]);
    // 断った応答からは、行が足されない（引き継いだ行も足されない）
    expect(result.openIssueConflicts.ids).toBe(0);
  });

  it("答えで閉じた P3 の事項の ID を差分の P3 が使い回すと、形で断られ、2 回続けば段の失敗で止まる（duplicate-open-issue にはならない。Issue #887）", async () => {
    // 初回の P3 が OI-extra を開き、答えで閉じる。差分の P3 が、データで見せた OI-extra を再び返す
    const sameId = {
      ambiguities: [{ id: "OI-extra", requirementId: "R:A:Q1-1", text: "同じ ID", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      // 1 回目・やり直しの 2 回目とも、既存の行と同じ ID を返す
      structured(sameId),
      structured(sameId),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    // 既存のやり直し（2 回）の上限どおり、P3 の段の失敗で止まる
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("malformed");
    expect(result.failure?.problems?.some((problem) => problem.code === "issue-id-reused")).toBe(true);
    // 断った件は、版 2・試行 1 と 2 の両方に、提示元 existing として残る
    expect(result.surfaceIdReuse).toEqual([
      { check: 2, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ existing: 1 }) },
      { check: 2, attempt: 2, responses: 1, distinctIds: 1, bySource: idReuseBySource({ existing: 1 }) },
    ]);
    // 行を足す前に断るので、duplicate-open-issue の衝突には至らない
    expect(result.openIssueConflicts.ids).toBe(0);
  });

  it("引き継ぎの前後で、判定の問いの数と目録の呼び出しの回数が変わらない", async () => {
    const run = async (diffUnspecifiedForChild: Record<string, readonly string[]>): Promise<{
      readonly judgeCalls: number;
      readonly catalogCalls: number;
      readonly questions: number;
    }> => {
      const recording = createRecordingClient([
        structured(REQUIREMENT_LIST_OUTPUT),
        structured(REVERSE_CHECK_OUTPUT),
        structured(SURFACE_OUTPUT_CLEAR),
        structured(INHERIT_QUESTIONS),
        structured(SURFACE_OUTPUT_CLEAR),
      ]);
      const requests: JudgeRequest[] = [];
      const inner = createFakeJudge({
        ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
        ...catalogUnspecifiedFor(diffUnspecifiedForChild, ["R:A:Q1-1"]),
        ...coverAnswers("A:Q1-1"),
      });
      const judge: Judge = {
        async judge(request: JudgeRequest): Promise<JudgeResponse> {
          requests.push(request);
          return inner.judge(request);
        },
      };
      const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
      expect(result.kind).toBe("confirmed");
      return {
        judgeCalls: requests.length,
        catalogCalls: result.stages.filter((stage) => stage.stage === "catalog").length,
        questions: result.stages.filter((stage) => stage.stage === "questions").length,
      };
    };
    // 引き継ぐ場合と、差分の目録が同じ観点を未指定と返さない場合で、呼び出しの数は変わらない
    const inherited = await run({ "R:A:Q1-1": ["aggregation"] });
    const notObserved = await run({ "R:A:Q1-1": [] });
    expect(inherited).toEqual(notObserved);
  });

  // ── B-1 で観点を 1 つも引き継がない走りは、要求の列と記録が変更前（base 9312a53）とバイト列で同じ ──
  //
  // 完了条件の要。2 つの走りを回し、LLM へ送る要求の列（目録・覆い・P6 を含む）の SHA-256 と、記録
  // （plan-record）・CLI の書き出し（plan-catalog-trace）の SHA-256 が、この Issue の変更前の値と一致する
  // ことを名指しで固定する。値は base 9312a53 の製品コードで採った実測である。
  /**
   * 走り 1 本を回す。**生成と判定の要求を、種別付きで 1 つの列に呼び出し順で積む**（Issue #1016 の 8）。
   * 生成の列の後ろに判定の列を連結すると、型をまたぐ呼び出し順の入れ替わりを検出できない——同じ列に
   * `llm`／`judge` の種別を付けて順に積み、その並びのハッシュを base から採って固定する。
   */
  async function runForByteEquality(input: {
    readonly recording: ReturnType<typeof createRecordingClient>;
    readonly judge: Judge;
  }): Promise<{
    readonly kind: PlanResult["kind"];
    readonly calls: readonly { readonly kind: "llm" | "judge"; readonly sha: string }[];
    /** 差分の洗い出しの要求から `facetId` の欄と必須の 1 語を除いた写しの SHA-256 の列（Issue #1051） */
    readonly callsWithoutFacetId: readonly { readonly kind: "llm" | "judge"; readonly sha: string }[];
    readonly record: string;
    readonly trace: string;
    readonly inherit: Record<string, unknown>;
    readonly inheritCalls: readonly {
      readonly input: InheritFacetInput;
      readonly result: InheritFacetResult;
    }[];
  }> {
    // 1 つの列に、生成（llm）と判定（judge）の要求を呼び出し順に積む
    const calls: { kind: "llm" | "judge"; request: unknown }[] = [];
    const innerClient = input.recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callWithTools(request);
      },
    };
    const inner = input.judge;
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        calls.push({ kind: "judge", request });
        return inner.judge(request);
      },
    };
    // 引き継ぎの判定の関数を包み、入口の材料と結果を控える（入口が発火したかを名指しする）
    const inheritSpy = vi.spyOn(catalogModule, "inheritFacetsForAnswer");
    const result = await runPlan(makePlanInput(client, judge, ANSWER_FIRST));
    const inheritCalls = inheritSpy.mock.calls.map((call) => ({
      input: call[0] as InheritFacetInput,
      result: inheritSpy.mock.results[inheritSpy.mock.calls.indexOf(call)]?.value as InheritFacetResult,
    }));
    inheritSpy.mockRestore();
    // 種別と要求の中身を、呼び出し順のまま 1 つずつハッシュにする
    const ordered = await Promise.all(
      calls.map(async (call) => ({ kind: call.kind, sha: await sha256Hex(JSON.stringify([call.kind, call.request])) })),
    );
    const orderedWithoutFacetId = await Promise.all(
      calls.map(async (call) => ({
        kind: call.kind,
        sha: await sha256Hex(JSON.stringify([call.kind, stripDiffFacetId(call.request)])),
      })),
    );
    const record = buildPlanCliRecord({ result, transcript: createPlanTranscript(), budgetUsd: 10, planId: "plan-1" });
    const trace = buildCatalogTraceDiagnostic({ result, planId: "plan-1" });
    return {
      kind: result.kind,
      calls: ordered,
      callsWithoutFacetId: orderedWithoutFacetId,
      record: await sha256Hex(JSON.stringify(record)),
      trace: await sha256Hex(JSON.stringify(trace)),
      inherit: (result.diffReviews[0]?.inherit ?? {}) as Record<string, unknown>,
      inheritCalls,
    };
  }

  it("(i) 目録の事項が入口で親の行だけで決まる走り（引き継ぎ 0 の既存経路）は、要求の列と記録が base 9312a53 とバイト列で同じ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      // 目録の親の事項（R-1 の aggregation）に答える。差分の目録も同じ観点を未指定と返す
      structured(questionsFor("OI:catalog:R-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const measured = await runForByteEquality({ recording, judge });
    expect(measured.kind).toBe("confirmed");
    // この走りは**入口（洗い出し・申告の点検の主の事項）を通らない**——引き継ぎの判定に渡った主の事項は
    // 目録の事項（既存の (a) 経路）だけで、その結果は (a) の 1 件である（入口が発火していないことを名指し）
    const calls = measured.inheritCalls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input.mainIssue?.origin).toBe("catalog");
    expect(calls[0]?.result.facets.map((facet) => facet.kind)).toEqual(["a"]);
    // B-1 の 3 欄はどれも 0（欄を出さない）
    expect(measured.inherit).not.toHaveProperty("entranceInherited");
    expect(measured.inherit).not.toHaveProperty("ancestorInherited");
    expect(measured.inherit).not.toHaveProperty("stoppedAtIntermediate");
    // **LLM と判定を合わせた呼び出し順**の列（種別つき。生成の後ろに判定を連結しない。Issue #1016 の 8）。
    // 種別の並びもとこも base 9312a53 と一致する。型をまたぐ呼び出し順の入れ替わりもここで検出する。
    expect(measured.calls.map((call) => call.kind)).toEqual(["llm", "llm", "judge", "llm", "llm", "judge", "llm", "judge"]);
    expect(measured.calls.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "17e8410612bfd83040a6fb9089b9b1d539e480769f59ac7d53d42d68b2980216",
      "e805a528d69fc078c0c01c9f99da7ade8f38e8a028f14f768bc07053d14c2e94",
      "6eb8ee84faa665604e9aaee913ce01b4efa4e32104f6ef1cac549c66261b90a6",
      "9911e328e1ec220842f2fd521b1a45ebaf13db17beb54e8f4a041bf7df18435f",
      "36691ace06d26852b353af2656aaa1cf3b77c58e1c51ac8157c3291dec9e2133",
    ]);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(measured.callsWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "17e8410612bfd83040a6fb9089b9b1d539e480769f59ac7d53d42d68b2980216",
      "e805a528d69fc078c0c01c9f99da7ade8f38e8a028f14f768bc07053d14c2e94",
      "6eb8ee84faa665604e9aaee913ce01b4efa4e32104f6ef1cac549c66261b90a6",
      "0315d0a0100d6ed49e1f60b123ef2b5f080de930ddbd77657fbe988158cf3d2b",
      "36691ace06d26852b353af2656aaa1cf3b77c58e1c51ac8157c3291dec9e2133",
    ]);
    expect(measured.record).toBe("eacca424230175edc4a71be86c0a44b4f987d1d831c79d1ef3c51f4a28407cec");
    expect(measured.trace).toBe("ad8e0abc3f19f8a6fc154cbf401d1a328f64aceb56e7ca77aa8ecb244a0b7800");
  });

  it("(ii) 洗い出しが入口でも引き継ぐものが無い走りは、要求の列と記録が base 9312a53 とバイト列で同じ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      // 洗い出しの事項 1 件（対象の要件は R-1）。入口の主の事項になるが、R-1 に解決済みの観点が無い
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      // 初回の目録はすべて決まっている（R-1 に解決済みの観点が無い）。差分の目録も何も開かない
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const measured = await runForByteEquality({ recording, judge });
    expect(measured.kind).toBe("confirmed");
    // **入口が実際に発火した**ことを、引き継ぎの判定に渡った材料で名指しする——主の事項は洗い出し
    // （`origin: surface`）の事項で、対象の要件 R-1 が引け、関係は `contradicts-answer` でない。だが R-1 に
    // 解決済みの観点が無いので、入口は親を決めるが何も引き継がず `noParent: 1` で返る（入口で引継ぎ 0）。
    const calls = measured.inheritCalls;
    expect(calls).toHaveLength(1);
    const entranceCall = calls[0];
    expect(entranceCall?.input.mainIssue?.origin).toBe("surface");
    expect(entranceCall?.input.mainIssue?.requirementId).toBe("R-1");
    expect(entranceCall?.input.mainIssue?.relation).not.toBe("contradicts-answer");
    // 集合に目録の事項が無い（入口の分岐に入る条件）
    expect(entranceCall?.input.issueIds).toEqual(["OI-extra"]);
    expect(entranceCall?.result.noParent).toBe(1);
    expect(entranceCall?.result.facets).toEqual([]);
    // **正の対照**：同じ入口の材料に、R-1 で解決済みの観点（既定で閉じた行）を差し込むと、入口が親 R-1 を
    // 引き当てて引き継ぐ（`entrance` の印つき・`entranceInherited: 1`）。これが「入口の分岐に入った」ことの
    // 直接の証拠である（差し込まなければ何も引き継がない＝上の結果）。出力が同一の 2 経路（入口で引継ぎ 0 と
    // 親なし）を、入口を通した場合だけがこの正の対照で引き継ぐことで切り分ける。
    const { openedFacets: _opened, closedRequirementIds: _closed, ...pureInput } = entranceCall!.input;
    void _opened;
    void _closed;
    const entranced = catalogModule.inheritFacetsForAnswer({
      ...pureInput,
      issues: [
        ...entranceCall!.input.issues,
        {
          id: "OI:catalog:R-1:aggregation",
          status: "resolved",
          resolution: { decision_id: "D:default:OI:catalog:R-1:aggregation" },
        },
      ],
      catalogFacets: [
        ...entranceCall!.input.catalogFacets,
        { issueId: "OI:catalog:R-1:aggregation", requirementId: "R-1", facetId: "aggregation" },
      ],
      decisions: [...entranceCall!.input.decisions, { id: "D:default:OI:catalog:R-1:aggregation", value: "数える" }],
      defaultClosures: [
        ...entranceCall!.input.defaultClosures,
        {
          issueId: "OI:catalog:R-1:aggregation",
          facetId: "aggregation",
          decisionId: "D:default:OI:catalog:R-1:aggregation",
          value: "数える",
        },
      ],
    });
    expect(entranced.entranceInherited).toBe(1);
    expect(entranced.facets).toEqual([
      expect.objectContaining({ parentRequirementId: "R-1", facetId: "aggregation", entrance: "surface" }),
    ]);
    // 入口で引継ぎ 0 なので、B-1 の 3 欄はどれも 0（欄を出さない）
    expect(measured.inherit).not.toHaveProperty("entranceInherited");
    expect(measured.inherit).not.toHaveProperty("ancestorInherited");
    expect(measured.inherit).not.toHaveProperty("stoppedAtIntermediate");
    // **LLM と判定を合わせた呼び出し順**の列（種別つき。Issue #1016 の 8）。base 9312a53 と一致
    expect(measured.calls.map((call) => call.kind)).toEqual(["llm", "llm", "judge", "llm", "llm", "judge", "llm", "judge"]);
    expect(measured.calls.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "5224f5d1e3622a7c9f8975904de3ac3dabdeae85b0834afb6b77cd6e217abfc2",
      "27363dd87e4c3aebffd0b223436af193efda5c52d1f2bc1c2f7395408c3efbb1",
      "e932a6d2ae36c45bb5698d9b3dd6d7f0e95598bc4d4fb20e4bdd6ecad9feffee",
      "36691ace06d26852b353af2656aaa1cf3b77c58e1c51ac8157c3291dec9e2133",
    ]);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(measured.callsWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "5224f5d1e3622a7c9f8975904de3ac3dabdeae85b0834afb6b77cd6e217abfc2",
      "27363dd87e4c3aebffd0b223436af193efda5c52d1f2bc1c2f7395408c3efbb1",
      "2f3358656feeeb71534c61db9bffb6e556f9c82b0747df25524da4dc2b2be452",
      "36691ace06d26852b353af2656aaa1cf3b77c58e1c51ac8157c3291dec9e2133",
    ]);
    expect(measured.record).toBe("6d0ebc59e53e5c75bbb408a15838f605d0abcdf6ddee8243c264f39179064736");
    expect(measured.trace).toBe("e23853e00937c809c4d9e69ddec4041dac02c767790711cd9ea232db27d03a49");
  });

  it("P6 の照合の入力（runConfirm が受け取る decisions）に、引き継いだ決定が実際に載る", async () => {
    const spy = vi.spyOn(planConfirmModule, "runConfirm");
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    // `mockRestore` は呼び出しの記録も消すので、復元する前に写す
    const confirmCalls = spy.mock.calls.map((call) => call[0]);
    spy.mockRestore();
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // P6 は 1 回だけ呼ばれ、その入力の decisions に、引き継いだ観点の根拠の決定が載る
    expect(confirmCalls).toHaveLength(1);
    const confirmInput = confirmCalls[0];
    const decisionIds = (confirmInput?.decisions ?? []).map((decision) => decision.id);
    expect(decisionIds).toContain("D:inherit:OI:catalog:R:A:Q1-1:aggregation");
    // 確定した仕様に resolved で載ることも、同じ走りで確かめる
    expect(result.plan.open_issues.find((issue) => issue.id === "OI:catalog:R:A:Q1-1:aggregation")?.status).toBe("resolved");
  });

  it("門その 2（B-1 の入口の経路）：洗い出しの入口から引き継いだ決定が、P6 の照合の入力と確定仕様に載る", async () => {
    // #461 の (a) ではなく、#1016 の入口（洗い出しの主の事項 OI-extra の対象の要件 R-1）から引き継ぐ走り。
    // 決定の理由に親の事項 OI:catalog:R-1:aggregation が入り、P6 の decisions と確定仕様に載ることを確かめる。
    const spy = vi.spyOn(planConfirmModule, "runConfirm");
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(ENTRANCE_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor(
        { "R:A:Q1-1": ["aggregation"], "R:A:Q1-2": ["aggregation"] },
        ["R:A:Q1-1", "R:A:Q1-2"],
      ),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    const confirmCalls = spy.mock.calls.map((call) => call[0]);
    spy.mockRestore();
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // P6 の入力の decisions に、入口から引き継いだ R:A:Q1-2 の決定があり、理由に親の事項 ID が入る
    const confirmInput = confirmCalls[0];
    const inheritedDecision = (confirmInput?.decisions ?? []).find(
      (decision) => decision.id === "D:inherit:OI:catalog:R:A:Q1-2:aggregation",
    );
    expect(inheritedDecision).toBeDefined();
    expect(inheritedDecision?.reason).toContain("OI:catalog:R-1:aggregation");
    // 確定した仕様にも resolved で載る（P3 の参照用文脈・P6 の照合から見える）
    expect(result.plan.open_issues.find((issue) => issue.id === "OI:catalog:R:A:Q1-2:aggregation")?.status).toBe(
      "resolved",
    );
  });

  it("指摘 1：前の往復で目録が「決まっている」「判定不明」と判定した観点を、次の往復の孫の走査へ渡す（往復をまたいで控える）", async () => {
    // 2 往復を回し、2 往復目の inheritFacetsForAnswer に渡る catalogTargets に、1 往復目で判定した
    // R:A:Q1-1 の状態が含まれること（今の差分の trace だけでは届かない）を、呼び出しの実物で確かめる。
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：差分で開いた counted-state に問いを出す
      structured(questionsFor("OI:catalog:R:A:Q1-1:counted-state")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["counted-state"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const spy = vi.spyOn(catalogModule, "inheritFacetsForAnswer");
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    const inputs = spy.mock.calls.map((call) => call[0] as InheritFacetInput);
    spy.mockRestore();
    expect(result.kind).toBe("confirmed");
    // 2 往復目（A:Q2-1）の入力に、1 往復目の R:A:Q1-1 の判定（aggregation は「決まっている」）が含まれる
    const second = inputs.find((input) => input.answerId === "A:Q2-1");
    expect(second).toBeDefined();
    const targets = second?.catalogTargets ?? [];
    expect(targets).toContainEqual({ requirementId: "R:A:Q1-1", facetId: "aggregation", status: "決まっている" });
    // 1 往復目の入力にも R:A:Q1-1 の判定がある（その場で控えた）
    const first = inputs.find((input) => input.answerId === "A:Q1-1");
    expect(first?.catalogTargets).toContainEqual({
      requirementId: "R:A:Q1-1",
      facetId: "aggregation",
      status: "決まっている",
    });
  });

  it("指摘 1（実経路）：前の往復の判定で孫が止まり、引き継がない（2 往復・値の注入でない）", async () => {
    // 1 往復目の差分の目録が中間 R:A:Q1-1 の aggregation を「決まっている」と判定する。2 往復目に
    // 孫 R:A:Q2-1 が aggregation を開くが、前の往復の判定で親（中間）で止まり、引き継がない。
    // 新しい規則（Issue #1043）が働き、孫の aggregation は D:ancestor で閉じる（3 往復目に問わない）。
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：孫が開く counted-state に問いを出す
      structured(questionsFor("OI:catalog:R:A:Q1-1:counted-state")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      // 中間 R:A:Q1-1 は counted-state だけ未指定（aggregation は「決まっている」）
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["counted-state"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["aggregation"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 2 往復目の差分点検で、孫の aggregation を引き継がず止めた（前の往復の判定が届いている）
    expect(result.diffReviews[1]?.inherit.stoppedAtIntermediate).toBe(1);
    expect(result.diffReviews[1]?.inherit.ancestorInherited).toBeUndefined();
    // 孫の aggregation は引き継がれていない（新しい規則で D:ancestor で閉じる）
    expect(result.plan.open_issues.some((issue) => issue.id === "OI:catalog:R:A:Q2-1:aggregation")).toBe(true);
    expect(
      result.plan.open_issues.find((issue) => issue.id === "OI:catalog:R:A:Q2-1:aggregation")?.status,
    ).toBe("resolved");
    // 新しい規則（Issue #1043）：中間 R:A:Q1-1 を X、根 R-1 の答え A:Q1-1 を根拠にして D:ancestor で閉じる
    expect(result.closedByAncestor).toEqual([
      {
        issueId: "OI:catalog:R:A:Q2-1:aggregation",
        facetId: "aggregation",
        ancestorRequirementId: "R:A:Q1-1",
        answerId: "A:Q1-1",
      },
    ]);
  });

  /** 別々の要件の洗い出しの事項（R-1・R-2）を、1 問（alsoCloses）で閉じる偽応答 */
  const SURFACE_TWO_REQUIREMENTS = {
    ambiguities: [
      { id: "OI-a", requirementId: "R-1", text: "数をどう出すか", critical: true },
      { id: "OI-b", requirementId: "R-2", text: "丸め方をどうするか", critical: true },
    ],
    unwritable: [],
  };
  const ONE_QUESTION_TWO_REQUIREMENTS = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI-a",
        alsoCloses: ["OI-b"],
        text: "まとめて数えますか",
        choices: [{ id: "c1", text: "件数" }, { id: "c2", text: "合計" }],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };

  it("指摘 4（実経路）：別々の要件を 1 問で閉じた走りは、追加欄がどれも 0 なので旧診断・記録が base 9312a53 と同じ", async () => {
    // 洗い出しの事項 2 件（R-1・R-2）を 1 問（alsoCloses）で閉じる。答えは R-1 を主に R-2 も閉じるので、
    // 閉じた要件は 2 つ——B-1 の探索はしない（Review 指摘 2）。追加欄はどれも 0 なので、旧診断
    // （noParent・multipleParents・unresolved）も記録の SHA-256 も base と同じになる（Review 指摘 4）。
    // `65d4fe7` では入口の複数親の検査を飛ばして noParent: 0・multipleParents: 1 になり、記録の SHA が
    // 変わっていた（二点測定で確認）。
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_TWO_REQUIREMENTS),
      structured(ONE_QUESTION_TWO_REQUIREMENTS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const measured = await runForByteEquality({ recording, judge });
    expect(measured.kind).toBe("confirmed");
    // 追加欄はどれも 0（欄を出さない）
    expect(measured.inherit).not.toHaveProperty("entranceInherited");
    expect(measured.inherit).not.toHaveProperty("ancestorInherited");
    expect(measured.inherit).not.toHaveProperty("stoppedAtIntermediate");
    // 旧診断は base と同じ（入口は親を決めるが何も引き継がず親なし。multipleParents も 0・件数 0）
    expect(measured.inherit).toMatchObject({
      noParent: 1,
      multipleParents: 0,
      unresolved: [
        { kind: "missing", count: 0 },
        { kind: "multiple", count: 0 },
        { kind: "mismatch", count: 0 },
      ],
    });
    // LLM と判定を合わせた呼び出し順の列と記録が、base 9312a53 とバイト列で同じ
    expect(measured.calls.map((call) => call.kind)).toEqual(["llm", "llm", "judge", "llm", "llm", "judge", "llm", "judge"]);
    expect(measured.calls.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "62dd8c08e0e8f282ac05cc0665ba313a514e3babc2786452a5f08e0bc5f60458",
      "439570456120ecc18826e9ce22ce6af08d532cdf0916de0a4c06dda914e6a8a2",
      "c0de892d356a4ec099d698bffdb96408f9bdf29b79f0e534511844808c14f4fc",
      "b1fcf1eb848fb730d6df24ae71c2e6991d3fb6cc240f12e1bb307215c873c34b",
    ]);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(measured.callsWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "62dd8c08e0e8f282ac05cc0665ba313a514e3babc2786452a5f08e0bc5f60458",
      "439570456120ecc18826e9ce22ce6af08d532cdf0916de0a4c06dda914e6a8a2",
      "6fab465e5898ed6970efc4c09943f8551082d59c6f813d9d1b1a950d2e47efc5",
      "b1fcf1eb848fb730d6df24ae71c2e6991d3fb6cc240f12e1bb307215c873c34b",
    ]);
    expect(measured.record).toBe("0b684a3a78fc8b5e3b67c653227fc3bbd9cedd6cd104037eaf033181dc23babb");
  });

  /** 複数の要件を閉じる走り（主が洗い出し R-1、alsoCloses が別要件 R-2 の目録の事項）を 2 往復流す */
  const TWO_ROUND_MULTI_REQUIREMENT = (): ReturnType<typeof createRecordingClient> =>
    createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      // 1 往復目 P3：洗い出し OI-extra（R-1 critical）と、目録 R-2 の aggregation（critical）を開く
      structured({ ambiguities: [{ id: "OI-extra", requirementId: "R-1", text: "ほかに何を数えるか", critical: true }], unwritable: [] }),
      // 1 往復目 P4：開いている 2 件（OI-extra・目録 R-2 aggregation）を覆う
      structured({
        questions: [
          { id: "Q-1", openIssueId: "OI-extra", text: "どうしますか", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "x" }, allowFreeText: true },
          { id: "Q-2", openIssueId: "OI:catalog:R-2:aggregation", text: "どう数えますか", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "x" }, allowFreeText: true },
        ],
      }),
      // 1 往復目の差分 P3：R:A:Q1-1 の critical な事項を開く
      structured({ ambiguities: [{ id: "OI-diff", requirementId: "R:A:Q1-1", text: "差分の問い", critical: true, relation: "new", answerId: "A:Q1-1" }], unwritable: [] }),
      // 2 往復目 P4：主 OI-diff（surface・R:A:Q1-1）＋ alsoCloses 目録 R:A:Q1-2 の editable-by（別の要件）
      structured({
        questions: [
          { id: "Q-1", openIssueId: "OI-diff", alsoCloses: ["OI:catalog:R:A:Q1-2:editable-by"], text: "まとめて", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "x" }, allowFreeText: true },
        ],
      }),
      // 2 往復目の差分 P3：孫 R:A:Q2-1 の period を開く（引き継がないので既定へ進む）
      structured(SURFACE_OUTPUT_CLEAR),
    ]);

  it("差分再確認 4（実経路）：複数の要件を閉じたら、alsoCloses 側の親の (c) を持ち込まず、孫の period は opened のまま・P3 要求が変わらない", async () => {
    // `e160cf4` では suppressAncestors が祖先の走査だけを止めていたので、2 往復目に alsoCloses 側の親
    //（別要件 R:A:Q1-2）の (d) の period を孫 R:A:Q2-1 へ持ち込み、inherited になって P3 要求も変わった
    //（Review 差分再確認 4）。複数要件を閉じたら親の (b)〜(d) も適用しない（(a) だけ）。
    const recording = TWO_ROUND_MULTI_REQUIREMENT();
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor(
        { "R-2": ["aggregation", "period"], "R:A:Q1-1": ["period"], "R:A:Q1-2": ["editable-by", "period"], "R:A:Q2-1": ["period"] },
        ["R-1", "R-2", "R:A:Q1-1", "R:A:Q1-2", "R:A:Q2-1"],
      ),
      // #1021 の規則を働かせない（根 R-1 の period を「当てはまらない」にする）。この入力は初回の
      // 洗い出しの要求（目録が点検した対象）に載るため、初回の洗い出しの呼び出し 1 本の SHA が変わる
      //（`0f650631…`→`8cbfcb1c…`）。ほかの呼び出し・kind・記録・引き継ぎは base 9312a53 と同じ。
      [catalogAppliesQuestionName("R-1", "period")]: noul(0),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2", "A:Q2-1"]),
    });
    const measured = await runForByteEquality({ recording, judge });
    expect(measured.kind).toBe("confirmed");
    // 2 往復目（R:A:Q2-1）の引き継ぎは (a) の 1 件だけ——period は引き継がず、差分が開いたまま既定へ進む
    const second = measured.inheritCalls.find((call) => call.input.answerId === "A:Q2-1");
    expect(second?.input.closedRequirementIds).toEqual(["R:A:Q1-1", "R:A:Q1-2"]);
    expect(second?.result.facets.map((facet) => [facet.facetId, facet.kind])).toEqual([["editable-by", "a"]]);
    expect(measured.inherit).not.toHaveProperty("ancestorInherited");
    expect(measured.inherit).not.toHaveProperty("entranceInherited");
    expect(measured.inherit).not.toHaveProperty("stoppedAtIntermediate");
    // **P3 要求の SHA-256**：`e160cf4`（period を持ち込んでいた）は `a0cda09a…`、`65d4fe7`（持ち込まない）は
    // `0be67efe…`。直した HEAD は `65d4fe7` と同じ `0be67efe…`（差分再確認 4 で戻した）。
    expect(measured.calls.map((call) => call.kind)).toEqual([
      "llm", "llm", "judge", "llm", "llm", "judge", "llm", "llm", "judge", "llm", "judge",
    ]);
    expect(measured.calls.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "8cbfcb1cc1ae935428602676fc816ed106a462afcd9a632c8c83f6d0b3d961f2",
      "74181639df592661393705068dbfe3a5f78effa09f089f680ba2610b092a60f8",
      "d19c9738885b7aca76127f0344785c2caa0fe083b37eed5c939985449c2a7370",
      "5b4ed45caae25d9daa9d637c7eb70d852a5328e4af02a6f41148be361c668d37",
      "55bc89f14fe998fc915071a02876dc1534fb4a128b4bb2e8c557bfc385c9c483",
      "c77c16aeba74c6c25fe0b572b932bddfb904dc264e713fe3b362e3195c655a21",
      "c0b8e5eac42ce53a8ecc5a38995733157adb7f7eed03292362ee7eab0b099529",
      "63da05a98c4bac15ac3f3987306973f107d8705f36449816a39385cdb459184c",
    ]);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(measured.callsWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "8cbfcb1cc1ae935428602676fc816ed106a462afcd9a632c8c83f6d0b3d961f2",
      "74181639df592661393705068dbfe3a5f78effa09f089f680ba2610b092a60f8",
      "d19c9738885b7aca76127f0344785c2caa0fe083b37eed5c939985449c2a7370",
      "e88022bae25913fa4472659c14bcc6276cc804fad321df60f728afa4bd6748b1",
      "55bc89f14fe998fc915071a02876dc1534fb4a128b4bb2e8c557bfc385c9c483",
      "c77c16aeba74c6c25fe0b572b932bddfb904dc264e713fe3b362e3195c655a21",
      "0be67efe8d2cba47c362f2b11de9637316df2977cfbd32c167bb8ffc5382ced0",
      "63da05a98c4bac15ac3f3987306973f107d8705f36449816a39385cdb459184c",
    ]);
    // 孫の period は resolved（既定で閉じた）。inherited ではない
    expect(measured.inheritCalls.find((call) => call.input.answerId === "A:Q2-1")?.result.facets).toHaveLength(1);
  });

  it("差分再確認 4（codex の走り・実経路）：1 往復目に入口で引き継ぎ、2 往復目に主が洗い出しで別要件の目録を alsoCloses でも、孫の period は opened・(a) だけ", async () => {
    // codex が示した走り: 1 往復目に B-1 の入口で 1 件（R-1 の period）を引き継ぎ、2 往復目に洗い出しの事項
    // OI-diff（R:A:Q1-1）を主に、別要件の目録 R:A:Q1-2 の editable-by を alsoCloses に入れる。差分で孫
    // R:A:Q2-1 の period を開く。**HEAD は孫の period を opened（既定へ）にし、(a) だけを引く**。
    // base は alsoCloses 側の (c) の period を孫へ引き継ぐ（inherited）。この差が受入条件の衝突（§申告）。
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      // 1 往復目 P3：洗い出し OI-extra（R-1 critical）と目録 R-2 aggregation（critical）
      structured({ ambiguities: [{ id: "OI-extra", requirementId: "R-1", text: "ほかに何を数えるか", critical: true }], unwritable: [] }),
      // 1 往復目 P4：開いている 2 件を覆う（R-1 の period は既定で閉じ、入口の引き継ぎになる）
      structured({
        questions: [
          { id: "Q-1", openIssueId: "OI-extra", text: "どうしますか", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "x" }, allowFreeText: true },
          { id: "Q-2", openIssueId: "OI:catalog:R-2:aggregation", text: "どう数えますか", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "x" }, allowFreeText: true },
        ],
      }),
      // 1 往復目の差分 P3：R:A:Q1-1 の critical な事項を開く
      structured({ ambiguities: [{ id: "OI-diff", requirementId: "R:A:Q1-1", text: "差分の問い", critical: true, relation: "new", answerId: "A:Q1-1" }], unwritable: [] }),
      // 2 往復目 P4：主 OI-diff（surface R:A:Q1-1）＋ alsoCloses 目録 R:A:Q1-2 editable-by（別の要件）
      structured({
        questions: [
          { id: "Q-1", openIssueId: "OI-diff", alsoCloses: ["OI:catalog:R:A:Q1-2:editable-by"], text: "まとめて", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "x" }, allowFreeText: true },
        ],
      }),
      // 2 往復目の差分 P3：孫 R:A:Q2-1 の period を開く
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor(
        { "R-1": ["period"], "R-2": ["aggregation", "period"], "R:A:Q1-1": ["period"], "R:A:Q1-2": ["editable-by", "period"], "R:A:Q2-1": ["period"] },
        ["R-1", "R-2", "R:A:Q1-1", "R:A:Q1-2", "R:A:Q2-1"],
      ),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2", "A:Q2-1"]),
    });
    const measured = await runForByteEquality({ recording, judge });
    expect(measured.kind).toBe("confirmed");
    const calls = measured.inheritCalls;
    // 1 往復目：入口から period を 1 件引き継ぐ（entrance の印つき）
    const firstCall = calls.find((call) => call.input.answerId === "A:Q1-1");
    expect(firstCall?.result.facets.map((facet) => [facet.facetId, facet.kind, facet.entrance ?? null])).toEqual([
      ["period", "c", "surface"],
    ]);
    expect(firstCall?.result.entranceInherited).toBe(1);
    // 2 往復目：閉じた要件は 2 つ（R:A:Q1-1・R:A:Q1-2）。(a) の editable-by だけを引き、period は引かない
    const secondCall = calls.find((call) => call.input.answerId === "A:Q2-1");
    expect(secondCall?.input.closedRequirementIds).toEqual(["R:A:Q1-1", "R:A:Q1-2"]);
    expect(secondCall?.result.facets.map((facet) => [facet.facetId, facet.kind])).toEqual([["editable-by", "a"]]);
    expect(secondCall?.result.multipleParents).toBe(0);
    expect(secondCall?.result.noParent).toBe(0);
    // **孫の period は opened（既定 D:default:）**。base は D:inherit: で引いていた（この差が衝突。§申告）
    const hashes = await Promise.all(
      recording.structured
        .filter((request) => request.schemaName === SURFACE_SCHEMA_NAME || request.schemaName === SURFACE_DIFF_SCHEMA_NAME)
        .map((request) => sha256Hex(JSON.stringify(request.input))),
    );
    // 2 往復目の差分 P3 要求の SHA-256（HEAD の実測。base は `65dcfd7c…` で異なる＝衝突）
    expect(hashes[2]).toBe("040ccd5d3c76397212c67dac625c9eb15648bf344ec6beea0d02bc7c1dc1d081");
    // 呼び出し順の列（種別つき）と記録も HEAD の実測で固定
    expect(measured.calls.map((call) => call.kind)).toEqual([
      "llm", "llm", "judge", "llm", "llm", "judge", "llm", "llm", "judge", "llm", "judge",
    ]);
    expect(measured.record).toBe("d8f2d2bdf18a4e1ad254294cbf69859622abf203568ab6cd7be1da7a5c60129e");
    // 追加欄（祖先・停止）は 0 のまま。入口だけ 1（全往復で 0 ではない＝バイト列一致の対象外。§申告）
    expect(measured.inherit.entranceInherited).toBe(1);
    expect(measured.inherit).not.toHaveProperty("ancestorInherited");
    expect(measured.inherit).not.toHaveProperty("stoppedAtIntermediate");
  });

  it("今回引き継ぐ決定が、当該差分の P3 の参照用文脈（既存の決定）にも入る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    // 差分の P3（2 回目の洗い出し）の要求を取る。拾う条件は「初回の名前か差分専用の名前」に広げる（Issue #483）
    const surfaceRequests = recording.structured.filter(
      (request) => request.schemaName === SURFACE_SCHEMA_NAME || request.schemaName === SURFACE_DIFF_SCHEMA_NAME,
    );
    expect(surfaceRequests).toHaveLength(2);
    const diffRequest = surfaceRequests[1];
    // 子の決定（D:inherit:）と、元の解決の値が、参照用文脈に入る
    const decisionsBlock = dataBlockOf(diffRequest?.input ?? "", "既存の決定");
    expect(decisionsBlock).toContain("D:inherit:OI:catalog:R:A:Q1-1:aggregation");
    expect(decisionsBlock).toContain("全員を数える");
    // 点検の対象・実際に開く事項・仮の既定の構成は Issue 指定のまま（引き継ぐ観点は開く事項に入らない）
    expect(dataBlockOf(diffRequest?.input ?? "", "要件の一覧")).toContain("R:A:Q1-1");
    expect(dataBlockOf(diffRequest?.input ?? "", "開いている事項").trim()).toBe("[]");
    expect(dataBlockOf(diffRequest?.input ?? "", "仮に適用した既定").trim()).toBe("[]");
  });

  // ── 穴 1：主が洗い出しの事項でも、その対象の要件を入口にして引き継ぐ（Issue #1016）──────────
  //
  // R-1 の aggregation に P4 で答え（(a) の親）、モデル作の洗い出しの事項 OI-extra（対象の要件は R-1）にも
  // 同じ往復で答える。差分の目録が R:A:Q1-1・R:A:Q1-2 の aggregation を未指定と返す。R:A:Q1-1 は目録の
  // 事項（親）から、R:A:Q1-2 は洗い出しの入口（OI-extra の対象の要件 R-1）から引き継ぐ。

  /** 目録の親の事項（R-1 の aggregation）と、モデル作の洗い出しの事項 OI-extra の 2 問 */
  const ENTRANCE_QUESTIONS = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI:catalog:R-1:aggregation",
        text: "どう数えますか",
        choices: [{ id: "c1", text: "全員を数える" }, { id: "c2", text: "自分のみ数える" }],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
      {
        id: "Q-2",
        openIssueId: "OI-extra",
        text: "ほかに何を数えますか",
        choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };

  it("穴 1：主が洗い出しの事項でも、その対象の要件で解決済みの観点を入口から引き継ぎ、開かずに印を持つ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(ENTRANCE_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor(
        { "R:A:Q1-1": ["aggregation"], "R:A:Q1-2": ["aggregation"] },
        ["R:A:Q1-1", "R:A:Q1-2"],
      ),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 問いの段は 1 回のまま（entry から引き継いだ R:A:Q1-2 の aggregation を開き直さない）
    expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(1);
    // 記録：入口から 1 件・親なし 0
    expect(result.diffReviews[0]?.inherit).toMatchObject({ entranceInherited: 1, noParent: 0 });
    // R:A:Q1-2（入口）の引き継ぎは resolved、根拠の決定の理由に親の事項の ID が入る
    const inherited = result.plan.open_issues.find((issue) => issue.id === "OI:catalog:R:A:Q1-2:aggregation");
    expect(inherited?.status).toBe("resolved");
    expect(result.plan.decisions.find((decision) => decision.id === inherited?.resolution?.decision_id)?.reason).toContain(
      "OI:catalog:R-1:aggregation",
    );
    // 引き継いだ観点は、開いた事項・既定の閉じの対象に入らない
    expect(result.closedByDefault).toEqual([]);
    // 目録の行に、引き継ぎの種類が載り、入口の印が付く（祖先ではないので深さは付かない）
    const traceRow = result.catalogTrace?.catalog.find(
      (row) => row.requirementId === "R:A:Q1-2" && row.facetId === "aggregation",
    );
    expect(traceRow).toMatchObject({ disposition: "inherited", inheritKind: "b", inheritEntrance: "surface" });
    expect(traceRow?.inheritDepth).toBeUndefined();
  });

  // ── V-3：run-plan が差分の開いた観点（openedFacets）を引き継ぎへ渡す配線（Issue #1018）──────────
  it("V-3：実経路で、差分が開かなかった観点は入口から引かない（openedFacets を渡さないと noParent が変わる）", async () => {
    // 洗い出しの事項 OI-extra（対象の要件 R-1）に答え、入口の主の事項になる。親 R-1 の period は既定で
    // 閉じた行（入口から引ける解決）だが、差分の目録は R:A:Q1-1 の period を開かない（何も未指定としない）。
    // だから入口は period を引かず、親なし（noParent 1）になる——`openedFacets` を渡さないと、行のある
    // 観点すべてを対象にして period を引き継ぎ、`noParent` が 0 に変わる。
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      // 初回の目録：R-1 の period（重大でない）を未指定にし、既定で閉じる（入口が引ける解決）
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      // 差分の目録：R:A:Q1-1 は何も開かない
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const spy = vi.spyOn(catalogModule, "inheritFacetsForAnswer");
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    const inputs = spy.mock.calls.map((call) => call[0] as InheritFacetInput);
    spy.mockRestore();

    expect(result.kind).toBe("confirmed");
    // 入口は period を引かず、親なし（noParent 1）になる——`openedFacets` を渡さないと period を引き継ぎ、
    // この値が 0 に変わる（差分が開かなかった観点を入口から引かない）。**旧診断の差を先に固定する**
    expect(result.diffReviews[0]?.inherit.noParent).toBe(1);
    expect(result.diffReviews[0]?.inherit).not.toHaveProperty("entranceInherited");
    // 入口が発火した（主の事項は洗い出しで、対象の要件 R-1 が引ける）ことを、渡った材料で名指しする
    const entranceCall = inputs.find((input) => input.answerId === "A:Q1-1");
    expect(entranceCall?.mainIssue?.origin).toBe("surface");
    expect(entranceCall?.mainIssue?.requirementId).toBe("R-1");
    // 差分が開いた観点は無い（空の並びが渡る）——渡さないと上の noParent が変わる
    expect(entranceCall?.openedFacets).toEqual([]);
    // 親 R-1 の period は既定で閉じている（入口から引ける解決が実際にある）
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
  });

  it("門：B-1 が引き継いだ同じ往復で、差分の洗い出しが食い違う事項（contradicts-answer）を返したら、その事項は今までどおり開いて問いになる", async () => {
    // 差分の洗い出しが、R:A:Q1-2 と食い違う事項を返す（relation: contradicts-answer）。引き継ぎは差分の
    // 目録が開いた観点を開かないことにするだけなので、洗い出しの事項は開いたまま残る。
    const contradiction = {
      ambiguities: [
        {
          id: "OI:contra",
          requirementId: "R:A:Q1-2",
          text: "別の数え方をする",
          critical: true,
          relation: "contradicts-answer",
          answerId: "A:Q1-2",
        },
      ],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(ENTRANCE_QUESTIONS),
      structured(contradiction),
      // 2 往復目：食い違う事項に問いを出す
      structured(questionsFor("OI:contra")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor(
        { "R:A:Q1-1": ["aggregation"], "R:A:Q1-2": ["aggregation"] },
        ["R:A:Q1-1", "R:A:Q1-2"],
      ),
      // 2 往復目の答えで増えた要件は、差分の目録が何も開かない（問いの段を 2 回に保つ）
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 食い違う事項は今までどおり開き、2 往復目に問いになる
    expect(result.stages.filter((stage) => stage.stage === "questions")).toHaveLength(2);
    expect(result.plan.open_issues.find((issue) => issue.id === "OI:contra")?.status).toBe("resolved");
    // 引き継いだ決定は、確定した仕様に resolved で残る（P6 の照合の入力に入る）
    expect(result.plan.open_issues.find((issue) => issue.id === "OI:catalog:R:A:Q1-2:aggregation")?.status).toBe(
      "resolved",
    );
  });
});

// ── Issue #464：データで見せた事項 ID を使い回した応答を、行を足す前に断る ──────────────

describe("データで見せた事項 ID を使い回した応答を、行を足す前に断り、断った件を記録に残す（04 §3 P3・Issue #464）", () => {
  /** 問いに最初の選択肢で答える答える役（答えの ID はコードが組み直す） */
  const ANSWER_FIRST_INLINE: PlanResponder = {
    async answer(request) {
      return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
    },
    async confirm() {
      return "build";
    },
  };

  it("初回：使い回しの応答を 1 回断り、受理した 2 回目で進む。断った応答から行は足されず、既存の行は変わらない", async () => {
    const reuse = {
      ambiguities: [{ id: "OI:catalog:R-1:period", requirementId: "R-1", text: "使い回し", critical: false }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(reuse),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({ ...catalogUnspecifiedFor({ "R-1": ["period"] }), ...coverAnswersFor([]) });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 断った応答の事項（「使い回し」）は、行として足されない
    expect(result.plan.open_issues.some((issue) => issue.text === "使い回し")).toBe(false);
    // 既存の行（目録の period）は変わらない（既定で閉じる）
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    // 断った件の記録（版 1・試行 1）。同じ ID が目録と仮の既定の両方に当たるので、両方に数える
    expect(result.surfaceIdReuse).toEqual([
      { check: 1, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ catalog: 1, defaults: 1 }) },
    ]);
    // 2 回目の応答は受理され、洗い出しの段は成功する
    expect(result.stages.find((stage) => stage.stage === "surface")?.status).toBe("ok");
  });

  it("差分：使い回しの応答を 1 回断り、受理した 2 回目で進む。断った応答から行は足されない", async () => {
    const diffReuse = {
      ambiguities: [
        { id: "OI:catalog:R-1:period", requirementId: "R:A:Q1-1", text: "使い回し", critical: true },
      ],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(diffReuse),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST_INLINE));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 断った応答の事項は、行として足されない
    expect(result.plan.open_issues.some((issue) => issue.text === "使い回し")).toBe(false);
    // 断った件の記録（版 2・試行 1）。提示元は「決定に結ばれた既存の事項」（既定で閉じた行）
    expect(result.surfaceIdReuse).toEqual([
      { check: 2, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ decisions: 1 }) },
    ]);
  });

  it("差分：断ったあとに受理した応答にも、点検の対象の検査が掛かる（対象外なら unmet で止まる）", async () => {
    const diffReuse = {
      ambiguities: [
        { id: "OI:catalog:R-1:period", requirementId: "R:A:Q1-1", text: "使い回し", critical: true },
      ],
      unwritable: [],
    };
    const outOfScope = {
      ambiguities: [{ id: "OI:new:x", requirementId: "R-9", text: "対象外", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(diffReuse),
      structured(outOfScope),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST_INLINE));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    // 最終の失敗は unmet（点検の対象の検査）。使い回しに置き換えない
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems?.some((problem) => problem.code === "requirement-id-unknown")).toBe(true);
    // 断った履歴は、最終の失敗の欄とは別の欄に残る
    expect(result.surfaceIdReuse).toEqual([
      { check: 2, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ decisions: 1 }) },
    ]);
  });
});

// ── Issue #887：Plan の洗い出し（P3）に既存の事項の ID をすべて見せ、使い回しを断る ──────

describe("Plan の洗い出し（P3）に既存の事項の ID をすべて見せ、使い回しを断る（04 §3 P3・Issue #887）", () => {
  /** 問いに最初の選択肢で答える答える役（答えの ID はコードが組み直す） */
  const ANSWER_FIRST_INLINE: PlanResponder = {
    async answer(request) {
      return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
    },
    async confirm() {
      return "build";
    },
  };

  /** 差分の P3 が受ける、新しい ID の重大な事項 */
  const NEW_DIFF = {
    ambiguities: [{ id: "OI:new:1", requirementId: "R:A:Q1-1", text: "新しい事項", critical: true }],
    unwritable: [],
  };

  it("初回に答えで閉じた P3 の事項と同じ ID を差分の P3 が付けると、1 回目の応答は断られ、2 回目の別の ID で先へ進む", async () => {
    // 差分の P3 の 1 回目：答えで閉じた OI-extra と同じ ID を新しい事項に付ける
    const reuseClosed = {
      ambiguities: [{ id: "OI-extra", requirementId: "R:A:Q1-1", text: "使い回し", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(reuseClosed),
      structured(NEW_DIFF),
      structured(questionsFor("OI:new:1")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST_INLINE));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 断った応答の事項は行にならず、2 回目の新しい ID の事項だけが開いた
    expect(result.plan.open_issues.some((issue) => issue.text === "使い回し")).toBe(false);
    expect(result.plan.open_issues.map((issue) => issue.id)).toContain("OI:new:1");
    // 断った件は、版 2・試行 1 に、提示元 existing（答えで閉じた既存の行）として残る
    expect(result.surfaceIdReuse).toEqual([
      { check: 2, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ existing: 1 }) },
    ]);
    // duplicate-open-issue の衝突には至らない
    expect(result.openIssueConflicts.ids).toBe(0);
  });

  it("前の版から開いたままの P3 の事項の ID を使い回した場合も、同じく断られて先へ進む", async () => {
    // 初回の P3 は 2 件を開く。答えは OI-extra だけを閉じ、OI-keep は開いたまま残す
    const initialTwo = {
      ambiguities: [
        { id: "OI-extra", requirementId: "R-1", text: "答えで閉じる事項", critical: true },
        { id: "OI-keep", requirementId: "R-1", text: "開いたままの事項", critical: true },
      ],
      unwritable: [],
    };
    // 差分の P3 の 1 回目：開いたままの OI-keep と同じ ID を新しい事項に付ける
    const reuseOpen = {
      ambiguities: [{ id: "OI-keep", requirementId: "R:A:Q1-1", text: "使い回し", critical: true }],
      unwritable: [],
    };
    const firstQuestions = {
      questions: [
        ...(questionsFor("OI-extra", "Q-1").questions as readonly object[]),
        ...(questionsFor("OI-keep", "Q-2").questions as readonly object[]),
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(initialTwo),
      structured(firstQuestions),
      structured(reuseOpen),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI-keep")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    // 1 往復目は OI-extra だけに答え、OI-keep は開いたまま残す
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        if (round === 1) {
          const first = request.questions.find((question) => question.openIssueId === "OI-extra");
          return { kind: "answers", answers: first === undefined ? [] : [answerTo(first)] };
        }
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 断った応答の事項は行にならない（OI-keep は 1 行だけのまま）
    expect(result.plan.open_issues.filter((issue) => issue.id === "OI-keep")).toHaveLength(1);
    expect(result.plan.open_issues.some((issue) => issue.text === "使い回し")).toBe(false);
    // 断った件は、版 2・試行 1 に、提示元 existing（前の版から開いたままの行）として残る
    expect(result.surfaceIdReuse).toEqual([
      { check: 2, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ existing: 1 }) },
    ]);
    expect(result.openIssueConflicts.ids).toBe(0);
  });

  it("差分の P3 の要求のデータに、既存の事項の ID があり、答えで閉じた事項と初回の未解決の行の ID を含む", async () => {
    const listWithUnresolved = { ...REQUIREMENT_LIST_OUTPUT, unresolved: ["P1 の未解決"] };
    const questions = {
      questions: [
        ...(questionsFor("OI-extra", "Q-1").questions as readonly object[]),
        ...(questionsFor("OI:unresolved:1", "Q-2").questions as readonly object[]),
      ],
    };
    const recording = createRecordingClient([
      structured(listWithUnresolved),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questions),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q1-2"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST_INLINE));

    expect(result.kind).toBe("confirmed");
    const surfaceRequests = recording.structured.filter(
      (request) => request.schemaName === SURFACE_SCHEMA_NAME || request.schemaName === SURFACE_DIFF_SCHEMA_NAME,
    );
    expect(surfaceRequests).toHaveLength(2);
    const diffRequest = surfaceRequests[1];
    const existing = JSON.parse(dataBlockOf(diffRequest?.input ?? "", "既存の事項の ID")) as readonly string[];
    // 答えで閉じた P3 の事項（OI-extra）と、初回の要件化の未解決の行（OI:unresolved:1）
    expect(existing).toContain("OI-extra");
    expect(existing).toContain("OI:unresolved:1");
    // 塊は ID の並びだけで、文は入らない
    expect(dataBlockOf(diffRequest?.input ?? "", "既存の事項の ID")).not.toContain("誰の分を数えるか");
  });
});

// ── Plan の段の記録に、試行の終端と再試行の数が入る（Issue #446）──────────────

describe("Plan の段の記録に、試行の終端と再試行の数が入る（Issue #446）", () => {
  it("P4 の形の再試行は、questions 段の retries.shape に 1 と数える", async () => {
    const questionOf = (text: string) => ({
      id: "Q-dup",
      openIssueId: "OI-extra",
      text,
      choices: [
        { id: "c1", text: "こちら" },
        { id: "c2", text: "あちら" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    });
    const duplicated = { questions: [questionOf("a"), questionOf("b")] };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(duplicated), // 1 回目の形の誤り（質問 ID の重複）
      structured(QUESTIONS_OUTPUT), // 2 回目で通る
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    const questions = result.stages.find((stage) => stage.stage === "questions");
    expect(questions).toMatchObject({
      status: "ok",
      calls: 2,
      retries: { communication: 0, shape: 1, content: 0 },
    });
  });

  it("Plan の段が呼んでいる途中で締切に触れると、開始 1・応答 0・締切の打ち切り 1", async () => {
    const hanging: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        return new Promise<never>(() => {
          request.signal?.addEventListener("abort", () => {});
        });
      },
      async callWithTools(): Promise<LlmToolResponse> {
        return Promise.reject(new Error("使わない"));
      },
    };
    const responder: PlanResponder = {
      async answer() {
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(
      makePlanInput(hanging, createFakeJudge({}), responder, { now: () => 60_000 - 1, deadline: 60_000 }),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("deadline");
    const requirements = result.stages.find((stage) => stage.stage === "requirements");
    expect(requirements).toMatchObject({
      status: "failed",
      calls: 0,
      failure_kind: "deadline",
      attempts: { started: 1, responded: 0, errors: 0, cancelled_deadline: 1, cancelled_timeout: 0 },
    });
  });
});

// ── 台本の答える役（04 §9・Issue #444）────────────────────────────
//
// 台本（`musunest-eval/plan-script/v1`）の答える役で、推奨と違う答えが確定した仕様に入ること、束の一部に
// だけ答えた往復で答えた事項だけ閉じて残りが次の往復で聞き直され、上限で確定できないこと、照合の文脈に
// 目録以外の事項と再質問に観点が欠けた値・要件の参照が渡ることを固定する。**実 API は呼ばない。**

/** 項目に `basis` が無ければ補う（当て方の試験の関心ではない。形の検査は `script-responder.test.ts` が試す） */
function withScriptBasis(entry: unknown): unknown {
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    if (record["basis"] === undefined) return { ...record, basis: "basis" };
  }
  return entry;
}

/** v1 の台本を、項目から組み立てる（形の検査を通す） */
function scriptOf(entries: readonly unknown[]): PlanScript {
  const parsed = parsePlanScript(
    JSON.stringify({ schema: PLAN_SCRIPT_SCHEMA, subject: "X", version: 1, entries: entries.map(withScriptBasis) }),
  );
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

/** 別々の事項 2 件（重大。目録以外。Issue #444） */
const SPLIT_SURFACE = {
  ambiguities: [
    { id: "OI-a", requirementId: "R-1", text: "数え方", critical: true },
    { id: "OI-b", requirementId: "R-2", text: "丸め方", critical: true },
  ],
  unwritable: [],
};

/** 事項 2 件に 1 問ずつ（別々の問い）を返す P4 の答え（Issue #444） */
const SPLIT_QUESTIONS = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI-a",
      text: "どう数えますか",
      choices: [
        { id: "c1", text: "件数" },
        { id: "c2", text: "合計" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
    {
      id: "Q-2",
      openIssueId: "OI-b",
      text: "どう丸めますか",
      choices: [
        { id: "c1", text: "切り捨て" },
        { id: "c2", text: "四捨五入" },
      ],
      recommended: { choiceId: "c1", reason: "素直" },
      allowFreeText: true,
    },
  ],
};

/** 残った事項 OI-b にだけ問いを返す P4 の答え（Issue #444） */
const SPLIT_QUESTION_B = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI-b",
      text: "どう丸めますか",
      choices: [
        { id: "c1", text: "切り捨て" },
        { id: "c2", text: "四捨五入" },
      ],
      recommended: { choiceId: "c1", reason: "素直" },
      allowFreeText: true,
    },
  ],
};

describe("台本の答える役（04 §9・Issue #444）", () => {
  it("推奨と違う答えが、確定した仕様に入る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      // 答えから増えた要件の差分点検（Issue #434）
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    // 台本に無い（SURFACE_OUTPUT の事項の文に当たる）項目を 1 件だけ置く。推奨（c1）と違う c2 を選ぶ
    const script = scriptOf([{ id: "E1", facet: null, keys: ["誰の分"], answer: { choose: ["自分のみ"] } }]);
    const matches: PlanScriptMatch[] = [];
    const responder = createScriptPlanResponder(script, {
      match: (match) => matches.push(match),
      confirmation: () => {},
    });
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 推奨（c1）と違う c2 が、そのまま確定した仕様に入る
    const answer = result.plan.inputs.find((input) => input.kind === "answer" && input.id === "A:Q1-1");
    expect(answer?.kind === "answer" ? answer.choice_id : undefined).toBe("c2");
    expect(result.plan.requirements.find((requirement) => requirement.id === "R:A:Q1-1")?.text).toBe("自分のみ");
    // 事項は、その答えで閉じる
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-extra")?.resolution?.answer_id).toBe("A:Q1-1");
    // 照合の記録は answered（コードが振った質問 ID・往復の版・状態・項目の添字）
    expect(matches).toEqual([
      {
        questionId: "Q1-1",
        revision: 1,
        state: "answered",
        entryIndex: 0,
        diagnosis: {
          keysOnlyEntries: 1,
          facetRejectedEntries: 0,
          relaxed: false,
          requirementTextNeeded: 0,
          v1State: "answered",
        },
      },
    ]);
  });

  it("照合の文脈に、目録以外の事項と再質問に観点が欠けた値・要件の参照が渡る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SAME_ISSUES_SURFACE),
      structured(GROUPED_QUESTIONS),
      structured(GROUPED_QUESTIONS_AFTER_CONTRADICTION),
      structured(GROUPED_QUESTIONS_AFTER_CONTRADICTION),
    ]);
    const asked: PlanAnswerRequest[] = [];
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        round += 1;
        if (round === 1) {
          const question = request.questions[0];
          return {
            kind: "answers",
            answers: [
              { id: "A-1", questionId: question?.id ?? "", revision: question?.revision ?? 1, freeText: "全員で数える" },
            ],
          };
        }
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [freeTextQuestionName("A:Q1-1")]: {
        kind: "choice",
        choice: "contradiction",
        probabilities: undefined,
        probability: undefined,
        confidence: 0.9,
      },
    });

    await runPlan(makePlanInput(recording.client, judge, responder));

    // 1 往復目：主の事項は P3 の洗い出し（目録以外）——観点は欠けた値、参照先の要件は R-1
    expect(asked[0]?.revision).toBe(1);
    expect(asked[0]?.issues[0]?.question.id).toBe("Q1-1");
    expect(asked[0]?.issues[0]?.main).toEqual({
      id: "OI-a",
      text: "誰の分を数えるか",
      facetId: null,
      requirement: { id: "R-1", text: "タスクを記録できる" },
    });

    // 2 往復目：矛盾から組み立てた再質問——観点も参照先の要件も欠けた値
    const context = asked[1]?.issues.find((entry) => entry.question.openIssueId === "OI:contradiction:A:Q1-1");
    expect(context).toBeDefined();
    expect(context?.main).toEqual({
      id: "OI:contradiction:A:Q1-1",
      text: expect.any(String),
      facetId: null,
      requirement: null,
    });
  });

  it("束の一部にだけ答えた往復で、答えた事項だけ閉じ、残りが次の往復で聞き直され、上限で確定できない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SPLIT_SURFACE),
      structured(SPLIT_QUESTIONS),
      // 答えから増えた要件の差分点検（P4 は毎回妥当な問いを返す固定入力）
      structured(SURFACE_OUTPUT_CLEAR),
      structured(SPLIT_QUESTION_B),
      structured(SPLIT_QUESTION_B),
    ]);
    // OI-a の事項（「数え方」）にだけ当たる項目。OI-b（「丸め方」）には当たらない
    const script = scriptOf([{ id: "E1", facet: null, keys: ["数え"], answer: { choose: ["件数"] } }]);
    const matches: PlanScriptMatch[] = [];
    const responder = createScriptPlanResponder(script, {
      match: (match) => matches.push(match),
      confirmation: () => {},
    });
    const judge = createFakeJudge({ ...catalogAnswers(), ...catalogAnswersFor(["R:A:Q1-1"]) });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 答えた OI-a だけが閉じ、OI-b は開いたまま次々と聞き直され、往復の上限で確定できない
    expect(result.openIssues.map((issue) => issue.id)).toEqual(["OI-b"]);
    expect(result.reasons).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
    // 1 往復目の OI-a の問いは答え、OI-b と、その後の聞き直しは答えない（all-recommended は返さない）
    expect(matches.map((match) => match.state)).toEqual(["answered", "unknown", "unknown", "unknown"]);
  });

  it("台本に無い問いは開いたまま残り、上限で確定できない（all-recommended を返さない）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
    ]);
    const script = scriptOf([{ id: "E1", facet: null, keys: ["該当しない語"], answer: { choose: ["全員"] } }]);
    const responder = createScriptPlanResponder(script);
    const judge = createFakeJudge(catalogAnswers());

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    // 推奨で埋めていれば OI-extra が閉じて確定するはずである。確定しないことが all-recommended を返さない証拠
    expect(result.kind).toBe("cannot-confirm");
  });
});

// ── Issue #484：差分の洗い出しの対象外の参照を、形のやり直し（最大 2 試行）へ返す ──────────

describe("差分点検：対象外の参照を形のやり直しへ返し、試行ごとの結果を残す（04 §3 P3・Issue #484）", () => {
  /** 分類別の件数の並び（断った参照だけ。既定はすべて 0） */
  const KIND_ORDER = ["source", "previous-answer", "alternative", "unknown", "unclassified"] as const;
  function targetKinds(
    overrides: Partial<Record<(typeof KIND_ORDER)[number], { claims?: number; ambiguities?: number }>> = {},
  ) {
    return KIND_ORDER.map((kind) => ({
      kind,
      claims: overrides[kind]?.claims ?? 0,
      ambiguities: overrides[kind]?.ambiguities ?? 0,
    }));
  }
  /** 原文の要件を指す未解決の事項 1 件（対象外） */
  const badDiff = {
    ambiguities: [{ id: "OI-bad", requirementId: "R-1", text: "原文を指す", critical: true }],
    unwritable: [],
  };
  /** 点検の対象の内側だけで作った応答（対象の照合を通る） */
  const goodDiff = { ambiguities: [], unwritable: [] };
  /** 形で落ちる応答（代わりの案が無い） */
  const badShape = {
    ambiguities: [],
    unwritable: [{ id: "U-1", requirementId: "R:A:Q1-1", part: "部分", constraintIds: ["記録"], reason: "理由" }],
  };

  /** 初回に OI-extra を開き、全部推奨で R:A:Q1-1 を増やしたあとの差分の洗い出しに、与えた応答を返す */
  async function runDiffScenario(
    diffOutputs: readonly unknown[],
    overrides: Partial<PlanRunInput> = {},
  ): Promise<PlanResult> {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      ...diffOutputs.map((output) => structured(output)),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    return runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED, overrides));
  }

  it("(h) 1 試行目が原文の要件を指し、2 試行目が対象内なら、止まらずに進み、記録は 2 試行目だけで数える", async () => {
    const result = await runDiffScenario([badDiff, goodDiff]);

    expect(result.kind).toBe("confirmed");
    // 差分点検の記録の outOfScope は、2 試行目の照合だけで数える（断った数 0）
    expect(result.diffReviews[0]?.outOfScope).toEqual(NO_OUT_OF_SCOPE);
    // 新しい欄：試行 1（対象の照合で不成立・分類 source の件数 1）と試行 2（受理）
    expect(result.surfaceTargetAttempts).toEqual([
      {
        check: 2,
        attempt: 1,
        result: "target",
        rejectedClaims: 0,
        rejectedAmbiguities: 1,
        kinds: targetKinds({ source: { ambiguities: 1 } }),
      },
      { check: 2, attempt: 2, result: "accepted", rejectedClaims: 0, rejectedAmbiguities: 0, kinds: targetKinds() },
    ]);
    // 行に値（要件 ID・事項 ID・文）が出ない
    const text = JSON.stringify(result.surfaceTargetAttempts);
    expect(text).not.toContain("R-1");
    expect(text).not.toContain("OI-");
    expect(text).not.toContain("原文を指す");
  });

  it("(i) 2 試行とも対象外を指すと、今の負例と同じ止まり方で、新しい欄に 2 行が分かれて残る", async () => {
    const result = await runDiffScenario([badDiff, badDiff]);

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toEqual([
      { field: "ambiguities[0].requirementId", code: "requirement-id-unknown" },
    ]);
    // 差分点検の記録も、2 試行目の照合だけで数える（原文の曖昧さ 1）
    expect(result.diffReviews[0]?.outOfScope).toEqual(
      diffOutOfScope({ ambiguities: 1, rejectedAmbiguities: 1, kinds: { source: { ambiguities: 1 } } }),
    );
    expect(result.surfaceTargetAttempts).toEqual([
      {
        check: 2,
        attempt: 1,
        result: "target",
        rejectedClaims: 0,
        rejectedAmbiguities: 1,
        kinds: targetKinds({ source: { ambiguities: 1 } }),
      },
      {
        check: 2,
        attempt: 2,
        result: "target",
        rejectedClaims: 0,
        rejectedAmbiguities: 1,
        kinds: targetKinds({ source: { ambiguities: 1 } }),
      },
    ]);
  });

  it("(j) 呼び出しの上限が 1 試行目までで尽きると、2 試行目を始めず、上限の種類で止まる。新しい欄は 1 行だけ", async () => {
    // 対照：上限を十分に取って最後まで回し、実際の呼び出しの総数を測る。最後の呼び出しが 2 試行目である
    // ——共通の門は、生成の呼び出しと判定の呼び出しを**同じ 1 つの数**で数える（Issue #432）
    const control = await runDiffScenario([badDiff, badDiff]);
    const judgeCalls = Object.values(control.judge.calls_by_adapter).reduce((sum, calls) => sum + calls, 0);
    const total = control.stages.reduce((sum, stage) => sum + stage.calls, 0) + judgeCalls;
    expect(total).toBeGreaterThan(1);

    // 拒否→成功：新しい欄は [対象で不成立, 受理]
    const ok = await runDiffScenario([badDiff, goodDiff]);
    expect(ok.kind).toBe("confirmed");
    expect(ok.surfaceTargetAttempts.map((attempt) => attempt.result)).toEqual(["target", "accepted"]);

    // 拒否→形で不成立：新しい欄は [対象で不成立, 形で不成立]、段の失敗は malformed
    const shaped = await runDiffScenario([badDiff, badShape]);
    expect(shaped.kind).toBe("stopped");
    if (shaped.kind === "stopped") expect(shaped.failure?.kind).toBe("malformed");
    expect(shaped.surfaceTargetAttempts.map((attempt) => attempt.result)).toEqual(["target", "shape"]);

    // 拒否→未着手：上限を 1 試行目までで尽きるようにして、2 試行目を始めない
    const limited = await runDiffScenario([badDiff, badDiff], {
      limits: { ...AGENT_LIMITS, callCount: total - 1 },
    });
    expect(limited.kind).toBe("stopped");
    if (limited.kind !== "stopped") return;
    expect(limited.failure?.stage).toBe("surface");
    expect(limited.failure?.kind).toBe("call-limit");
    // 新しい欄は試行 1 の 1 行だけ（拒否→未着手）
    expect(limited.surfaceTargetAttempts.map((attempt) => attempt.attempt)).toEqual([1]);
    expect(limited.surfaceTargetAttempts[0]?.result).toBe("target");
    // 2 試行目は始めていない（追加の開始 0）
    const lastSurface = [...limited.stages].reverse().find((stage) => stage.stage === "surface");
    expect(lastSurface?.attempts.started).toBe(1);
    expect(lastSurface?.attempts.not_started.limit).toBe(1);
  });
});

// ── 複数の文にまたがる引用の、原文の文との対応を P2 から P6 まで保つ（Issue #487）──

describe("複数の文にまたがる引用の対応を、P2 から P6 まで保つ（Issue #487）", () => {
  /** 理由に原文の文・要件 ID が混ざらないことを見るための印 */
  const MARK = "MARK487";
  /** P1 が 2 文にまたがる引用の要件 1 つを返す一覧（原文は既定の `SOURCE_TEXT`） */
  const SPANNING_LIST = {
    requirements: [
      {
        id: "R-1",
        text: "記録して合計できる",
        quote: "タスクを記録する。件数を合計する。",
        position: { start: 0, end: 17 },
      },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };

  it("(h) P1 が 2 文にまたがる引用の要件を返し、P2 の落ちが 0 の組で、Plan は確定し、要件の数と出どころは P1 のまま", async () => {
    const recording = createRecordingClient([
      structured(SPANNING_LIST),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({ ...catalogAnswersFor(["R-1"]), ...coverAnswersFor([]) });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 要件の数は P1 の一覧と同じ（水増ししない）
    expect(result.plan.requirements.map((requirement) => requirement.id)).toEqual(["R-1"]);
    // 出どころは最初の文の入力である
    expect(result.plan.requirements[0]?.origin.input_id).toBe("S-1");
  });

  /** 枠でも要件でもない 3 文目の文が残る、印つきの 3 文の原文 */
  const RC_SOURCE = `${MARK}Aを記録する。${MARK}Bを合計する。${MARK}Cを出す。`;
  /** 前の 2 文だけを覆う一覧（3 文目がコードの落ちとして残る） */
  const RC_PARTIAL = {
    requirements: [
      { id: `R-${MARK}`, text: "記録できる", quote: `${MARK}Aを記録する。`, position: spanOf(RC_SOURCE, `${MARK}Aを記録する。`) },
      { id: "R-2", text: "合計できる", quote: `${MARK}Bを合計する。`, position: spanOf(RC_SOURCE, `${MARK}Bを合計する。`) },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };

  it("(i) どの引用とも重ならず枠でもない文が P2 のやり直し後にも 1 文残る組は、cannot-confirm になり、理由に値が出ない", async () => {
    const recording = createRecordingClient([
      structured(RC_PARTIAL),
      structured(REVERSE_CHECK_OUTPUT),
      structured(RC_PARTIAL),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    let answerCalls = 0;
    let confirmCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        confirmCalls += 1;
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), responder, { source: RC_SOURCE }));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "reverse-check", code: "uncovered-source", path: "source[*]" }]);
    // 目録・P3 以降は実行されない
    const stageIds = result.stages.map((stage) => stage.stage);
    expect(stageIds).not.toContain("catalog");
    expect(stageIds).not.toContain("surface");
    expect(stageIds).not.toContain("questions");
    expect(answerCalls).toBe(0);
    expect(confirmCalls).toBe(0);
    // 理由に、原文の文・要件 ID が出ない（Issue #445）
    const text = JSON.stringify(result.reasons);
    expect(text).not.toContain(MARK);
    expect(text).not.toContain("R-2");
  });

  /** 全ての文に引用が重なる、印つきの 2 文の原文 */
  const RC2_SOURCE = `${MARK}Dを記録する。${MARK}Eを合計する。`;
  /** 両方の文を覆う一覧（コードの落ちは 0） */
  const RC_ALL_COVERED = {
    requirements: [
      { id: "R-1", text: "記録できる", quote: `${MARK}Dを記録する。`, position: spanOf(RC2_SOURCE, `${MARK}Dを記録する。`) },
      { id: "R-2", text: "合計できる", quote: `${MARK}Eを合計する。`, position: spanOf(RC2_SOURCE, `${MARK}Eを合計する。`) },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };
  /** 会話が挙げる、覆われていない部分（コードの落ちとは重ならない） */
  const RC_CONVERSATION = { uncovered: [{ start: 0, end: `${MARK}Dを記録する。`.length }] };

  it("(i2) 全ての文に引用が重なる組でも、P2 の会話の申告がやり直し後に残れば、今のとおり P2 で確定を拒否する", async () => {
    const recording = createRecordingClient([
      structured(RC_ALL_COVERED),
      structured(RC_CONVERSATION),
      structured(FINDING_MISSING),
      structured(RC_ALL_COVERED),
      structured(RC_CONVERSATION),
      structured(FINDING_MISSING),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source: RC2_SOURCE }));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "reverse-check", code: "uncovered-source", path: "source[*]" }]);
    expect(result.stages.map((stage) => stage.stage)).not.toContain("catalog");
  });

  /** 3 文の原文（初回は第 3 文が未対応になる） */
  const REDO_SOURCE = "タスクを記録する。件数を合計する。印を出す。";
  /** 初回の一覧（第 3 文がどの引用とも重ならない） */
  const REDO_INITIAL = {
    requirements: [
      { id: "R-1", text: "記録できる", quote: "タスクを記録する。", position: spanOf(REDO_SOURCE, "タスクを記録する。") },
      { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: spanOf(REDO_SOURCE, "件数を合計する。") },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };
  /** やり直し後の一覧（要件 2 が第 2・第 3 文を引用する） */
  const REDO_FINAL = {
    requirements: [
      { id: "R-1", text: "記録できる", quote: "タスクを記録する。", position: spanOf(REDO_SOURCE, "タスクを記録する。") },
      {
        id: "R-2",
        text: "合計して印を出せる",
        quote: "件数を合計する。印を出す。",
        position: spanOf(REDO_SOURCE, "件数を合計する。印を出す。"),
      },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };

  it("(j) 初回は第 3 文が未対応でやり直しとなり、やり直し後の一覧で確定し、最終一覧の対応が運ばれる", async () => {
    const recording = createRecordingClient([
      structured(REDO_INITIAL),
      structured(REVERSE_CHECK_OUTPUT),
      structured(REDO_FINAL),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswersFor(["R-1", "R-2"]),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
      [confirmQuestionName("S-3")]: noul(0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE, { source: REDO_SOURCE }));

    // 初回の対応（要件 2 → S-2 だけ）を使うと第 3 文の覆いが取れない。最終一覧の対応が運ばれるので確定する
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.plan.requirements.map((requirement) => requirement.id)).toEqual(["R-1", "R-2"]);
    expect(result.plan.requirements[0]?.origin.input_id).toBe("S-1");
    expect(result.plan.requirements[1]?.origin.input_id).toBe("S-2");
  });

  /**
   * 比較元 `6621f7b` で、この試験と同じ固定の入力・偽物の LLM・偽物の判定・時計から `runPlan` を流して
   * 得た plan と SHA-256（一時 worktree をリポジトリの外に作り、そこで同じ組を流して採った値）。
   * **変更前の期待値**として固定し、変更後の結果と比べる——現行の plan から SHA を再計算するだけでは、
   * 要件の本文などが変わって SHA が変わる回帰を見逃す。
   */
  const BASELINE_PLAN_487: ConfirmedPlan = {
    schema_version: "musunest.plan-spec/v1",
    plan_id: "plan-1",
    revision: 1,
    vocabulary_version: "v1",
    inputs: [
      { id: "S-1", kind: "source", text: "タスクを記録する。" },
      { id: "S-2", kind: "source", text: "件数を合計する。" },
    ],
    requirements: [
      {
        id: "R-1",
        text: "タスクを記録できる",
        kind: "existence",
        origin: { input_id: "S-1", quote: "タスクを記録する" },
        parts: [],
      },
      {
        id: "R-2",
        text: "件数を合計できる",
        kind: "existence",
        origin: { input_id: "S-2", quote: "件数を合計する" },
        parts: [],
      },
    ],
    open_issues: [],
    decisions: [
      {
        id: "D-1",
        subject: "既定で決めた",
        value: "記録の形は 1 行とした",
        reason: "Plan が既定で決めた（確認の画面で直せる）",
      },
    ],
    accepted_unwritable: [],
    confirmation: {
      sha256: "8618ab7f4fd38bad45a522cde43b56998bc42af7871f80d54580c26d776347c3",
      confirmed_at: "1970-01-01T00:00:00.000Z",
      confirmed_by: "tester",
    },
  };

  it("(k) 既存の確定する組の plan と SHA-256 は、比較元 6621f7b と同じ（対応は仕様に混ざらない）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 比較元（変更前）で得た plan 全体と SHA-256 に一致する（余分な undefined の欄も見逃さない）
    expect(result.plan).toStrictEqual(BASELINE_PLAN_487);
    expect(result.plan.confirmation.sha256).toBe(BASELINE_PLAN_487.confirmation.sha256);
    // 仕様は §4 の欄だけからなる。対応（内部の写像）は混ざらない
    expect(JSON.stringify(result.plan)).not.toContain("sourceCorrespondence");
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    expect(await isConfirmationValid(result.plan)).toBe(true);
    expect(result.plan.confirmation.sha256).toBe(await planDigest(result.plan));
  });
});

// ── 往復ごとの事項の流れと、終わりに残った事項（Issue #488）────────────────────

describe("往復ごとの事項の流れと、終わりに残った事項（Issue #488）", () => {
  /** 重大な事項 3 件（うち OI-c は依頼文の引用で閉じる）を返す P3 の答え */
  const SURFACE_GROUP3 = {
    ambiguities: [
      { id: "OI-a", requirementId: "R-1", text: "誰の分を数えるか", critical: true },
      { id: "OI-b", requirementId: "R-1", text: "誰の分を数えるか（同じ問い）", critical: true },
      { id: "OI-c", requirementId: "R-2", text: "依頼文で決まる事項", critical: true },
    ],
    unwritable: [],
  };
  /** 主の OI-a と、一緒に閉じる OI-b の 1 問。OI-c は依頼文の引用で閉じる */
  const P4_GROUPED_SOURCE = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI-a",
        alsoCloses: ["OI-b"],
        text: "誰の分を数えますか",
        choices: [
          { id: "c1", text: "全員" },
          { id: "c2", text: "自分のみ" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
    closedBySource: [{ issueId: "OI-c", quote: "タスクを記録する", value: "記録する内容を 1 行にする" }],
  };

  it("(f) 2 往復の組で、往復ごとの行全体と件数の収支が合い、終わりに残った事項が空になる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_GROUP3),
      structured(P4_GROUPED_SOURCE),
      // 2 往復目の差分の洗い出し（新しい曖昧さは無い）
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      // 初回の目録：R-1 の period だけ未指定（重大でないので既定で閉じる）
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      // 差分の目録：増えた要件の period だけ未指定（こちらも既定で閉じる）
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswersFor(["A:Q1-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("confirmed");
    expect(result.issueFlow).toEqual([
      {
        revision: 1,
        startOpen: 0,
        opened: {
          total: 4,
          initial: 4,
          diff: 0,
          byOrigin: [
            { origin: "catalog", count: 1 },
            { origin: "surface", count: 3 },
          ],
        },
        closed: { total: 2, answerMain: 0, alsoCloses: 0, source: 1, default: 1 },
        inheritedResolved: 0,
        endOpen: { critical: 2, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
      {
        revision: 2,
        startOpen: 2,
        // 洗い出しの事項 OI-a の答えなので、主の要件 R-1 で既定で閉じた period を引き継ぐ（B-1 が働く
        // 経路。Issue #1016）。差分の目録の period は開き直さないので、開く件数も既定の閉じる件数も 0。
        opened: { total: 0, initial: 0, diff: 0, byOrigin: [] },
        closed: { total: 2, answerMain: 1, alsoCloses: 1, source: 0, default: 0 },
        inheritedResolved: 1,
        endOpen: { critical: 0, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
    ]);
    // 件数の収支が合う：終了時の開いている件数＝開始時＋開いた−閉じた
    for (const row of result.issueFlow) {
      const end = row.endOpen.critical + row.endOpen.nonCritical;
      expect(end, `revision ${row.revision}`).toBe(row.startOpen + row.opened.total - row.closed.total);
    }
    // すべて閉じたので、終わりに残った事項は無い
    expect(result.remainingOpenIssues).toEqual([]);
    // P6 まで届いたので、文ごとの覆いも残る（値は入れない）
    expect(result.confirmCoverage.map((row) => row.coverage)).toEqual(["origin", "origin"]);
  });

  /** 予算を使い切る usage（裏付けの予約を失敗させる） */
  const BUDGET_USAGE: LlmUsage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 10_000_000,
    reasoningTokens: 0,
  };
  /** 行の収支が合うことを確かめる（終了時の開いている件数＝開始時＋開いた−閉じた） */
  function expectBalanced(result: PlanResult): void {
    for (const row of result.issueFlow) {
      expect(
        row.endOpen.critical + row.endOpen.nonCritical,
        `revision ${row.revision}`,
      ).toBe(row.startOpen + row.opened.total - row.closed.total);
    }
  }

  it("(f) 引き継ぎで最初から解決済みの行は、開いた件数に入れず、別の件数に数える", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(INHERIT_GROUPED_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    expect(result.issueFlow).toEqual([
      {
        revision: 1,
        startOpen: 0,
        opened: {
          total: 2,
          initial: 2,
          diff: 0,
          byOrigin: [
            { origin: "catalog", count: 1 },
            { origin: "surface", count: 1 },
          ],
        },
        closed: { total: 0, answerMain: 0, alsoCloses: 0, source: 0, default: 0 },
        inheritedResolved: 0,
        endOpen: { critical: 2, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
      {
        revision: 2,
        startOpen: 2,
        opened: { total: 0, initial: 0, diff: 0, byOrigin: [] },
        closed: { total: 2, answerMain: 1, alsoCloses: 1, source: 0, default: 0 },
        // 引き継ぎで最初から resolved の行は、開閉の収支に含めず別の件数にする
        inheritedResolved: 1,
        endOpen: { critical: 0, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
    ]);
    expectBalanced(result);
    expect(result.remainingOpenIssues).toEqual([]);
  });

  it("(f) 閉じる件数が 0 の往復があっても、開閉の収支と終わりに残った事項の行数が合う", async () => {
    // 1 往復目は何も答えず（閉じる件数 0）、2 往復目で答えて閉じる
    let answers = 0;
    const responder: PlanResponder = {
      async answer(request) {
        answers += 1;
        return answers === 1
          ? { kind: "answers", answers: [] }
          : { kind: "answers", answers: [answerTo(request.questions[0], "c1")] };
      },
      async confirm() {
        return "build";
      },
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("confirmed");
    expect(result.issueFlow).toEqual([
      {
        revision: 1,
        startOpen: 0,
        opened: { total: 1, initial: 1, diff: 0, byOrigin: [{ origin: "surface", count: 1 }] },
        closed: { total: 0, answerMain: 0, alsoCloses: 0, source: 0, default: 0 },
        inheritedResolved: 0,
        endOpen: { critical: 1, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
      // 1 往復目に答えが無く、2 往復目の版も何も閉じない
      {
        revision: 2,
        startOpen: 1,
        opened: { total: 0, initial: 0, diff: 0, byOrigin: [] },
        closed: { total: 0, answerMain: 0, alsoCloses: 0, source: 0, default: 0 },
        inheritedResolved: 0,
        endOpen: { critical: 1, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
      {
        revision: 3,
        startOpen: 1,
        opened: { total: 0, initial: 0, diff: 0, byOrigin: [] },
        closed: { total: 1, answerMain: 1, alsoCloses: 0, source: 0, default: 0 },
        inheritedResolved: 0,
        endOpen: { critical: 0, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
    ]);
    expectBalanced(result);
    expect(result.remainingOpenIssues).toEqual([]);
  });

  it("(f) 答えの反映後に差分点検で予算停止しても、収支が合い、終わりに残った事項が空になる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      // 差分の洗い出しの応答で予算を使い切る → 差分の申告の点検の最初の予約が失敗して止まる
      structured(DIFF_UNWRITABLE, BUDGET_USAGE),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED, { budgetUsd: 1 }));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    // 終端まで確かめる（止めた段と失敗の種類）
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("budget");
    expect(result.issueFlow).toEqual([
      {
        revision: 1,
        startOpen: 0,
        opened: { total: 1, initial: 1, diff: 0, byOrigin: [{ origin: "surface", count: 1 }] },
        closed: { total: 0, answerMain: 0, alsoCloses: 0, source: 0, default: 0 },
        inheritedResolved: 0,
        endOpen: { critical: 1, nonCritical: 0 },
        end: "judged",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
      {
        revision: 2,
        startOpen: 1,
        opened: { total: 0, initial: 0, diff: 0, byOrigin: [] },
        closed: { total: 1, answerMain: 1, alsoCloses: 0, source: 0, default: 0 },
        inheritedResolved: 0,
        endOpen: { critical: 0, nonCritical: 0 },
        // 停止した行も、観測済みの分を残し、終わり方を「途中停止」で示す
        end: "stopped",
        relations: relationCounts(),
        relationCheckFailed: 0,
      },
    ]);
    expectBalanced(result);
    expect(result.remainingOpenIssues).toEqual([]);
  });

  it("(g)(i) 往復の上限で確定できないとき、終わりに残った事項が番号・由来・分類だけを持ち、値が出ない", async () => {
    const surface = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "問い a", critical: true },
        { id: "OI-b", requirementId: "R-1", text: "問い b", critical: false },
      ],
      unwritable: [],
    };
    const questions = {
      questions: [
        { id: "Q-a", openIssueId: "OI-a", text: "問い a", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "依頼に沿う" }, allowFreeText: true },
        { id: "Q-b", openIssueId: "OI-b", text: "問い b", choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }], recommended: { choiceId: "c1", reason: "依頼に沿う" }, allowFreeText: true },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(questions),
      structured(questions),
      structured(questions),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 往復の上限で確定できない
    expect(result.reasons).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
    // 終わりに残った事項 1 つずつに、由来・開いた往復の版・重大か・対象の要件の種類が入る
    expect(result.remainingOpenIssues).toEqual([
      {
        origin: "surface",
        revision: 1,
        critical: true,
        requirementKind: "source",
        facetId: null,
        issueId: "OI-a",
        requirementId: "R-1",
      },
      {
        origin: "surface",
        revision: 1,
        critical: false,
        requirementKind: "source",
        facetId: null,
        issueId: "OI-b",
        requirementId: "R-1",
      },
    ]);
    // 行の数は、開いている事項の数と等しい
    expect(result.remainingOpenIssues).toHaveLength(result.openIssues.length);
    expectBalanced(result);
    expect(result.confirmCoverage).toEqual([]);
    // 事項の流れと P6 の覆いには、事項 ID・要件 ID・文が出ない（Issue #488）
    const flowText = JSON.stringify({ issueFlow: result.issueFlow, confirmCoverage: result.confirmCoverage });
    expect(flowText).not.toContain("OI-a");
    expect(flowText).not.toContain("OI-b");
    expect(flowText).not.toContain("R-1");
    expect(flowText).not.toContain("問い");
    // 残った事項には ID を残すが、文は入れない（Issue #930）
    const remainingText = JSON.stringify(result.remainingOpenIssues);
    expect(remainingText).toContain("OI-a");
    expect(remainingText).toContain("R-1");
    expect(remainingText).not.toContain("問い");
    // 止まり方・理由は、欄を足す前と等しい
    expect(result.openIssues.map((issue) => issue.id).sort()).toEqual(["OI-a", "OI-b"]);
  });

  it("(h) P2 で止まる組では、往復の診断は止まるまでの分を持ち、P6 の欄は空の並びになる", async () => {
    const paraphrase = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: "タスクを登録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
      // 来歴だけの落ちなので Plan の経路は引用の修復を通る（Issue #917）。直らない引用を返す
      structured({ repairs: [{ index: 0, quote: "タスクを登録する", position: { start: 0, end: 8 } }] }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    // 往復の診断は、止まるまでの分（初回＋修復の 2）を持つ（Issue #917）
    expect(result.requirementsDiagnosis.rounds).toHaveLength(2);
    expect(result.requirementsDiagnosis.redone).toBe(false);
    // P6 まで届かないので、P6 の欄は空の並び
    expect(result.confirmCoverage).toEqual([]);
  });

  it("(指摘3) 矛盾から作る事項は、答えの反映の途中でも、開いた版をその版で記録する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SAME_ISSUES_SURFACE),
      structured(GROUPED_QUESTIONS),
      structured(GROUPED_QUESTIONS_AFTER_CONTRADICTION),
      structured(GROUPED_QUESTIONS_AFTER_CONTRADICTION),
    ]);
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        if (round === 1) {
          const question = request.questions[0];
          return {
            kind: "answers",
            answers: [
              { id: "A-1", questionId: question?.id ?? "", revision: question?.revision ?? 1, freeText: "全員で数える" },
            ],
          };
        }
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        return "build";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [freeTextQuestionName("A:Q1-1")]: {
        kind: "choice",
        choice: "contradiction",
        probabilities: undefined,
        probability: undefined,
        confidence: 0.9,
      },
    });

    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 矛盾の事項は、答えの反映の途中（仕様の `revision` はまだ 1）に開くが、事項の流れの版（2）で記録する
    expect(result.remainingOpenIssues).toEqual([
      {
        origin: "surface",
        revision: 1,
        critical: true,
        requirementKind: "source",
        facetId: null,
        issueId: "OI-a",
        requirementId: "R-1",
      },
      {
        origin: "surface",
        revision: 1,
        critical: true,
        requirementKind: "source",
        facetId: null,
        issueId: "OI-b",
        requirementId: "R-1",
      },
      {
        origin: "contradiction",
        revision: 2,
        critical: true,
        requirementKind: "none",
        facetId: null,
        issueId: "OI:contradiction:A:Q1-1",
        requirementId: null,
      },
    ]);
    // 開いたのは版 2 の行（由来 contradiction・件数 1 の差分）である
    const row2 = result.issueFlow.find((row) => row.revision === 2);
    expect(row2?.opened).toEqual({
      total: 1,
      initial: 0,
      diff: 1,
      byOrigin: [{ origin: "contradiction", count: 1 }],
    });
    // 終わりに残った事項の行数は、開いている事項の数と一致する
    expect(result.remainingOpenIssues).toHaveLength(result.openIssues.length);
    expectBalanced(result);
  });

  it("(指摘4) P2 の引用の落ちで返す未解決事項が、残りの一覧と流れの件数にも載る", async () => {
    const paraphrase = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: "タスクを登録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "合計できる", quote: "件数を数える", position: { start: 9, end: 16 } },
      ],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
      // 来歴だけの落ちなので Plan の経路は引用の修復を通る（Issue #917）。直らない引用を返す
      structured({
        repairs: [
          { index: 0, quote: "タスクを登録する", position: { start: 0, end: 8 } },
          { index: 1, quote: "件数を数える", position: { start: 9, end: 16 } },
        ],
      }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    // 返す未解決事項（引用の落ち 2 件）が、残りの一覧と流れの残数で一致する
    expect(result.openIssues.map((issue) => issue.id)).toEqual(["OI:reverse:1", "OI:reverse:2"]);
    expect(result.remainingOpenIssues).toEqual([
      {
        origin: "unresolved",
        revision: 1,
        critical: true,
        requirementKind: "none",
        facetId: null,
        issueId: "OI:reverse:1",
        requirementId: null,
      },
      {
        origin: "unresolved",
        revision: 1,
        critical: true,
        requirementKind: "none",
        facetId: null,
        issueId: "OI:reverse:2",
        requirementId: null,
      },
    ]);
    const last = result.issueFlow.at(-1);
    expect((last?.endOpen.critical ?? 0) + (last?.endOpen.nonCritical ?? 0)).toBe(result.openIssues.length);
    expect(result.remainingOpenIssues).toHaveLength(result.openIssues.length);
    expectBalanced(result);
  });
});


// ── 残った事項と、答えが閉じた事項に ID を残す（Issue #930）────────────────────────────
//
// **振る舞いは変えない**——記録に ID を写すだけである。ここで固定するのは、残った事項の `issueId` と
// `requirementId`（目録・洗い出し・申告の点検・P1 の未解決の 4 通り）と、答えごとの `answerClosures`
// （主の事項・`alsoCloses` の ID と、答え由来の要件 ID）である。文は入れない。

describe("残った事項と、答えが閉じた事項に ID を残す（Issue #930）", () => {
  it("(残る1) 目録の事項が残ると、issue_id と目録の対応の要件 ID を残す", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
    ]);
    // 目録：R-1 の aggregation（重大・既定なし）だけ未指定
    const judge = createFakeJudge(catalogUnspecifiedFor({ "R-1": ["aggregation"] }));

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.remainingOpenIssues).toEqual([
      {
        origin: "catalog",
        revision: 1,
        critical: true,
        requirementKind: "source",
        facetId: "aggregation",
        issueId: "OI:catalog:R-1:aggregation",
        requirementId: "R-1",
      },
    ]);
  });

  it("(残る2) 洗い出しの事項が残ると、issue_id と洗い出しの対応の要件 ID を残す", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(questionsFor("OI-extra")),
      structured(questionsFor("OI-extra")),
    ]);
    const judge = createFakeJudge(catalogAnswers());

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.remainingOpenIssues).toEqual([
      {
        origin: "surface",
        revision: 1,
        critical: true,
        requirementKind: "source",
        facetId: null,
        issueId: "OI-extra",
        requirementId: "R-1",
      },
    ]);
  });

  it("(残る3) 申告の点検から曖昧さへ戻した事項が残ると、issue_id と申告の対応の要件 ID を残す", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE_CLAIMS),
      structured(questionsFor("OI:surface-check:1:2")),
      structured(questionsFor("OI:surface-check:1:2")),
      structured(questionsFor("OI:surface-check:1:2")),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
      [surfaceTriageQuestionName(1)]: choice("not-a-problem", 0.8),
      // U-2（要件 R-1）を曖昧さへ戻す
      [surfaceTriageQuestionName(2)]: choice("ambiguity", 0.9),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.remainingOpenIssues).toEqual([
      {
        origin: "surface-check",
        revision: 1,
        critical: true,
        requirementKind: "source",
        facetId: null,
        issueId: "OI:surface-check:1:2",
        requirementId: "R-1",
      },
    ]);
  });

  it("(残る4) P1 の未解決メモの事項は、対象の要件を持たないので requirement_id が null になる", async () => {
    const paraphrase = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: "タスクを登録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "合計できる", quote: "件数を数える", position: { start: 9, end: 16 } },
      ],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(paraphrase),
      structured(REVERSE_CHECK_OUTPUT),
      structured({
        repairs: [
          { index: 0, quote: "タスクを登録する", position: { start: 0, end: 8 } },
          { index: 1, quote: "件数を数える", position: { start: 9, end: 16 } },
        ],
      }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE));

    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.remainingOpenIssues).toEqual([
      {
        origin: "unresolved",
        revision: 1,
        critical: true,
        requirementKind: "none",
        facetId: null,
        issueId: "OI:reverse:1",
        requirementId: null,
      },
      {
        origin: "unresolved",
        revision: 1,
        critical: true,
        requirementKind: "none",
        facetId: null,
        issueId: "OI:reverse:2",
        requirementId: null,
      },
    ]);
  });

  it("(答え) 2 往復の答えごとに answer_closures を残し、主・一緒に閉じる行に ID を入れる", async () => {
    const surface = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "誰の分を数えるか", critical: true },
        { id: "OI-b", requirementId: "R-1", text: "誰の分を数えるか（同じ問い）", critical: true },
        { id: "OI-c", requirementId: "R-2", text: "依頼文で決まる事項", critical: true },
      ],
      unwritable: [],
    };
    const firstQuestions = {
      questions: [
        {
          id: "Q-1",
          openIssueId: "OI-a",
          alsoCloses: ["OI-b"],
          text: "誰の分を数えますか",
          choices: [
            { id: "c1", text: "全員" },
            { id: "c2", text: "自分のみ" },
          ],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
      closedBySource: [{ issueId: "OI-c", quote: "タスクを記録する", value: "記録する内容を 1 行にする" }],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(firstQuestions),
      // 1 往復目のあとの差分の洗い出し（新しい曖昧さは無い）
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目の問い（差分の目録が開いた重大な観点）
      structured(questionsFor("OI:catalog:R:A:Q1-1:aggregation")),
      // 2 往復目の答えのあとの差分の洗い出し（新しい曖昧さは無い）
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("confirmed");
    expect(result.answerClosures).toEqual([
      {
        answerId: "A:Q1-1",
        questionId: "Q1-1",
        revision: 1,
        answerRequirementId: "R:A:Q1-1",
        closed: [
          { issueId: "OI-a", how: "main", requirementId: "R-1", facetId: null },
          { issueId: "OI-b", how: "also", requirementId: "R-1", facetId: null },
        ],
      },
      {
        answerId: "A:Q2-1",
        questionId: "Q2-1",
        revision: 2,
        answerRequirementId: "R:A:Q2-1",
        closed: [
          {
            issueId: "OI:catalog:R:A:Q1-1:aggregation",
            how: "main",
            requirementId: "R:A:Q1-1",
            facetId: "aggregation",
          },
        ],
      },
    ]);
    // 答えの文（問い・選択肢）と要件の文は入らない（ID だけ）
    const text = JSON.stringify(result.answerClosures);
    expect(text).not.toContain("誰の分を数えますか");
    expect(text).not.toContain("全員");
    expect(text).not.toContain("依頼に沿う");
  });
});


// ── Issue #910：申告の独立点検に、初回と差分の両方で文書の全体と今の全要件を渡す ──────────────
//
// 偽物の判定で、**点検へ送った要求の材料**だけを確かめる（意味の判断の効き目の証明ではない）。

describe("申告の独立点検の材料（Issue #910）", () => {
  it("初回と差分の点検の両方に、文書の全体と今の全要件（id・text）を渡し、代わりの案の要件・了承除外の印・過去の判断は渡さない", async () => {
    const inScope = { id: "U-9", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "差分の理由", alternative: "差分の代案" };
    const mixed = {
      ambiguities: [{ id: "OI-new", requirementId: "R:A:Q1-1", text: "新しい曖昧", critical: true }],
      unwritable: [inScope],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(BASE_SURFACE),
      structured(questionsFor("OI-1")),
      structured(mixed),
      structured(questionsFor("OI-new")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const fake = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });
    const requests: JudgeRequest[] = [];
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        requests.push(request);
        return fake.judge(request);
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 初回の U-0 と差分の U-9 が受理される（偽の判定の下で今までどおり）
    expect(result.plan.accepted_unwritable.map((entry) => entry.part_id)).toEqual(["P:U-0", "P:U-9"]);
    const checks = requests.filter((request) =>
      Object.keys(request.questions).some((name) => name.startsWith("plan-triage:") || name.startsWith("plan-support:")),
    );
    // 初回（仕分け・裏付け）と差分（仕分け・裏付け）の 4 要求
    expect(checks.map((request) => Object.keys(request.questions))).toEqual([
      ["plan-triage:0"],
      ["plan-support:0"],
      ["plan-triage:0"],
      ["plan-support:0"],
    ]);
    const documents = SAMPLE_DOCUMENTS.map((document) => ({ name: document.name, text: document.text }));
    const materialIds = checks.map((request) =>
      ((request.state as { requirements?: readonly { id: string; text: string }[] }).requirements ?? []).map((entry) => entry.id),
    );
    // 初回：P1 の全要件
    expect(materialIds[0]).toEqual(REQUIREMENT_LIST_OUTPUT.requirements.map((requirement) => requirement.id));
    expect(materialIds[1]).toEqual(materialIds[0]);
    // 差分：**その時点の**全要件（答え由来の要件を含む）。代わりの案の要件（R:alt:U-0）は渡さない
    expect(materialIds[2]).toEqual([...REQUIREMENT_LIST_OUTPUT.requirements.map((requirement) => requirement.id), "R:A:Q1-1"]);
    expect(materialIds[3]).toEqual(materialIds[2]);
    for (const request of checks) {
      expect((request.state as { documents?: unknown }).documents).toEqual(documents);
      const material = JSON.stringify(request.state);
      expect(material).not.toContain("R:alt:");
      expect(material).not.toContain("accepted_removal");
      // 過去の判断（代わりの案の文）は材料に載らない
      expect(material).not.toContain("代案");
      expect(Object.keys(request.state)).toEqual(["documents", "requirements", "host_capabilities"]);
      // 能力の定義は 1 件だけ（Issue #953。v3 の材料）
      expect((request.state as { host_capabilities?: unknown }).host_capabilities).toEqual(HOST_CAPABILITIES);
    }
    // 要件の文は id と text だけ（出典・部分は載せない）
    const diffState = (checks[2]?.state ?? {}) as { requirements?: readonly Record<string, unknown>[] };
    const firstRequirement = diffState.requirements?.[0];
    expect(Object.keys(firstRequirement ?? {})).toEqual(["id", "text"]);
  });

  it("実行環境の能力と申告の点検：v3 は生成の段の要求を変えず、申告の点検の材料だけを 1 件変える", async () => {
    // 変更前（main）の、同じ台本・同じ偽物・同じ入力で流した要求のハッシュ。生成の段（P1・P2・洗い出し・
    // 問い）の要求は byte で変わらず、申告の点検の要求だけが材料の 1 件の分だけ違う（Issue #953）。
    const GENERATION_BASELINE_HASHES = [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "78670ff27a5ea04437f65452b148a79106455ed69625832c734beb914d282906",
      "4e6497f6673d150d133d2ccae7bc0bc065e45d0942eb50c6f598f145c436d062",
      "996a02511bdce29ec82f95eddae789222dba99544516fa38f8ad3734feb6e7b1",
      "1aabacb735b1a7b3818db0d32c05736f43fed69807710878461d6ba3b1e169dc",
    ];
    const OTHER_JUDGE_BASELINE_HASHES = [
      "4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709",
      "e89caa55d556cdb3d1c49f12ff915b2d41b32bff7983165615708a342001f438",
      "232abd47429151ff6d392cc3ec8427a15158ca83d1e77693e0112dfa12dced91",
      "b07b48e154b29a96761744237b03cf7be93443bfd5b8f12785f07b00e1b73651",
    ];
    const CLAIM_BASELINE_HASHES = [
      "110973c913f84fe692787584ee278d0d4db4885c31d35cb588e91d60c77176e2",
      "9432020ae011f60ddb616329f67aaa991c9d68b916ebbcc9c2182fd89c2bd6dd",
      "5ab11643fda8d46eeba52e7b373aa8b9ba3f0126c5f742829f75cbac9e4b371b",
      "25457faa212129e5e9a48f654ffea3195194bd51decb7778042550d0f4f6940b",
    ];

    const inScope = { id: "U-9", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "差分の理由", alternative: "差分の代案" };
    const mixed = {
      ambiguities: [{ id: "OI-new", requirementId: "R:A:Q1-1", text: "新しい曖昧", critical: true }],
      unwritable: [inScope],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(BASE_SURFACE),
      structured(questionsFor("OI-1")),
      structured(mixed),
      structured(questionsFor("OI-new")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const fake = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });
    const requests: JudgeRequest[] = [];
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        requests.push(request);
        return fake.judge(request);
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    // 生成の段の要求（P1・P2・初回と差分の洗い出し・問い）は、byte で変更前と同じ。
    // P1 の規則の並びだけは、Issue #964 の 4 文を除いて比べる（この Issue が意図して変える唯一の差）
    const generationHashes = await Promise.all(
      recording.structured.map((request) => sha256Hex(JSON.stringify(withoutConditionRules(request)))),
    );
    expect(generationHashes).toEqual(GENERATION_BASELINE_HASHES);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    const generationHashesWithoutFacetId = await Promise.all(
      recording.structured.map((request) =>
        sha256Hex(JSON.stringify(withoutConditionRules(stripDiffFacetId(request) as LlmStructuredRequest))),
      ),
    );
    expect(generationHashesWithoutFacetId[4]).toBe("5596044f077180528319c6ce5b23978e018bce8ae37335043b2844603ba56bca");
    expect(generationHashesWithoutFacetId[6]).toBe("d342964d46d3d1d50a78af0e4e9078b18618dcd5a2f716900da3d72f225a1231");

    const checks = requests.filter(isClaimCheckRequest);
    // 初回の点検（仕分け・裏付け）と差分の点検（仕分け・裏付け）の 4 要求
    expect(checks.map((request) => Object.keys(request.questions))).toEqual([
      ["plan-triage:0"],
      ["plan-support:0"],
      ["plan-triage:0"],
      ["plan-support:0"],
    ]);
    // 申告の点検以外の判定の要求（目録・覆い）は、byte で変更前と同じ
    expect(await Promise.all(requests.filter((request) => !isClaimCheckRequest(request)).map((request) => createCallHash(request)))).toEqual(
      OTHER_JUDGE_BASELINE_HASHES,
    );
    // 点検の要求は、材料から能力の定義を外すと変更前のハッシュに戻る（差は 1 件の材料だけ）
    const stripped = await Promise.all(
      checks.map((request) => {
        const state = request.state as { documents: unknown; requirements: unknown };
        // 能力の定義の欄だけを外す（残る材料は v2 と同じ形・同じ順）
        return createCallHash({ state: { documents: state.documents, requirements: state.requirements }, questions: request.questions });
      }),
    );
    expect(stripped).toEqual(CLAIM_BASELINE_HASHES);
    for (const request of checks) {
      expect(Object.keys(request.state)).toEqual(["documents", "requirements", "host_capabilities"]);
      expect((request.state as { host_capabilities?: unknown }).host_capabilities).toEqual(HOST_CAPABILITIES);
    }
    // 申告は偽の判定の下で今までどおり受理される（点検の結論は変わらない）
    expect(result.kind).toBe("confirmed");
  });

  it("申告の点検：Plan の再点検の要求は、比較の入口の再点検 1 回だけ（v3）の要求と同じバイト列", async () => {
    const claimOnR1 = {
      ambiguities: [],
      unwritable: [
        { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(claimOnR1),
    ]);
    const recheckRequests: JudgeRequest[] = [];
    const recheckInner = createFakeJudge(
      {
        [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
        [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
      },
      { model: "fake-luna" },
    );
    const recheckJudge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        recheckRequests.push(request);
        return recheckInner.judge(request);
      },
    };
    const result = await runPlan(
      makePlanInput(
        recording.client,
        createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) }),
        ANSWER_NONE,
        { recheckJudge },
      ),
    );

    expect(result.kind).toBe("confirmed");
    expect(recheckRequests).toHaveLength(1);
    const request = recheckRequests[0];
    if (request === undefined) throw new Error("要求が無い");
    expect(Object.keys(request.questions)).toEqual(["plan-recheck-kind:0", "plan-recheck-evidence:0"]);
    expect(Object.keys(request.state)).toEqual(["documents", "requirements", "host_capabilities"]);
    expect((request.state as { requirements?: unknown }).requirements).toEqual([
      { id: "R-1", text: "タスクを記録できる" },
      { id: "R-2", text: "件数を合計できる" },
    ]);
    expect(JSON.stringify(request.state)).not.toContain("vocabulary_facts");
    // 比較の入口（cli-claims.test.ts）の同じ固定値と照らす
    expect(await createCallHash(request)).toBe(
      "a84d216f51009305d8d51390e047bbac1e29ab08c4c9039ccf4fb403d03e53e4",
    );
  });
});

// ── Issue #917：来歴だけの落ちは引用の修復で直し、ほかの要件を保つ ─────────────────

describe("Plan の経路の引用の修復（Issue #917）", () => {
  /** 同じ句が 2 か所ある原文（位置の不一致の修復の題材） */
  const REPAIR_SOURCE = "印を出す。印を出す。件数を合計する。";
  /** 原文の開始位置から引用の範囲を作る */
  const repairSpanOf = (quote: string, from = 0): { readonly start: number; readonly end: number } => {
    const start = REPAIR_SOURCE.indexOf(quote, from);
    return { start, end: start + quote.length };
  };

  it("位置の不一致だけの初回の落ちでは、2 回目の呼び出しが引用の修復で、指されていない候補と枠・decisions・unresolved が前と同じ", async () => {
    // R-1 の引用「印を出す。」は原文に 2 か所あり、位置が 1 か所に決まらない（コードの落ち）
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: repairSpanOf("件数を合計する。") },
      ],
      framing: [{ quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }],
      decisions: ["記録の形は 1 行とした"],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      // 2 回目の呼び出しは引用の修復（R-1 の引用を前後を含めて 1 か所に決まる形にする）
      structured({ repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] }),
      // 修復の後の P2（P3 より手前で止まる組なので、ここまでの記録で足りる）
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE, { source: REPAIR_SOURCE }),
    );

    // 2 回目の呼び出しは引用の修復で、要件の本文を出させる欄が無い
    const repairRequest = recording.structured[2];
    expect(repairRequest?.schemaName).toBe("requirement-quote-repair");
    const schema = repairRequest?.schema as {
      readonly properties: { readonly repairs: { readonly items: { readonly properties: Record<string, unknown> } } };
    };
    expect(new Set(Object.keys(schema.properties))).toEqual(new Set(["repairs"]));
    expect(new Set(Object.keys(schema.properties.repairs.items.properties))).toEqual(new Set(["index", "position", "quote"]));
    // 修復の要求のデータに、前の一覧・対象の番号・対象の落ちが載り、指されていない候補もそのまま渡る
    expect(repairRequest?.input).toContain("前回の要件の一覧");
    expect(repairRequest?.input).toContain("直す対象の番号");
    expect(repairRequest?.input).toContain("件数を合計する。");
    expect(repairRequest?.input).toContain("記録の形は 1 行とした");
    // 往復の診断に、直し方（有限の値）が載り、引用・位置の値は載らない
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual(["initial", "quote-repair"]);
    const diagnosisText = JSON.stringify(result.requirementsDiagnosis);
    expect(diagnosisText).not.toContain("印を出す");
    // 全体の作り直しはしていない
    expect(result.requirementsDiagnosis.redone).toBe(false);
  });

  it("修復の応答が対象外の番号を含む・番号が重複する・対象の番号が欠けるときは形の誤りとして扱い、確定しない", async () => {
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: repairSpanOf("件数を合計する。") },
      ],
      decisions: [],
      unresolved: [],
    };
    const cases: readonly { readonly label: string; readonly repairs: ReadingOnlyRepair[] }[] = [
      // 対象外の番号（1）を含む
      { label: "out-of-target", repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }, { index: 1, quote: "件数を合計する。", position: repairSpanOf("件数を合計する。") }] },
      // 番号が重複する（0 が 2 つ）
      { label: "duplicated", repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }, { index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] },
      // 対象の番号（0）が欠ける
      { label: "missing", repairs: [] },
    ];
    for (const one of cases) {
      const recording = createRecordingClient([
        structured(list),
        structured(REVERSE_CHECK_OUTPUT),
        structured({ repairs: one.repairs }),
        structured({ repairs: one.repairs }),
      ]);
      const result = await runPlan(makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source: REPAIR_SOURCE }));
      expect(result.kind, one.label).toBe("stopped");
      if (result.kind !== "stopped") continue;
      expect(result.failure?.operation, one.label).toBe("quote-repair");
      expect(result.failure?.kind, one.label).toBe("malformed");
    }
  });

  it("修復を当てた一覧も、P2 の会話とコードの全体で照らし直す（門の省略が無い）", async () => {
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: repairSpanOf("件数を合計する。") },
      ],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] }),
      // 修復の後の P2 が、覆われていない部分を申告する（門を省いていれば、この落ちは出ない）
      structured({ uncovered: [{ start: 0, end: 3 }] }),
      structured(FINDING_MISSING),
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source: REPAIR_SOURCE }),
    );
    // 修復の後の P2 が動いた（2 回目の照らし直しが記録に載る）
    expect(recording.structured[3]?.schemaName).toBe("reverse-check");
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toContain("quote-repair");
  });
});

/** 修復の応答の形だけを持つ読み取り用の型（試験の表を組むため） */
interface ReadingOnlyRepair {
  readonly index: number;
  readonly quote: string;
  readonly position: { readonly start: number; readonly end: number };
}

// ── Issue #942：Plan の経路で、作り直しが壊した引用と位置を前の値に戻す ────────────

describe("Plan の経路で、作り直しが壊した引用と位置を前の値に戻す（Issue #942）", () => {
  /**
   * 4 文の原文。1・2 文目が同じ句で、**前後を含めた引用だけが 1 か所に決まる**。
   *   1 文目（0-5）／2 文目（5-10）／3 文目（10-18）／4 文目（18-24）
   */
  const KEEP_SOURCE = "印を出す。印を出す。件数を合計する。印を数える。";
  const sourceSpanOf = (quote: string, from = 0): { readonly start: number; readonly end: number } => {
    const start = KEEP_SOURCE.indexOf(quote, from);
    return { start, end: start + quote.length };
  };
  /** 作り直しの前の一覧（R-1 の引用は前後を含めて 1 か所に決まる。4 文目が覆われていない） */
  const beforeList = {
    requirements: [
      { id: "R-1", text: "印を出せる", quote: "印を出す。印を出す。", position: sourceSpanOf("印を出す。印を出す。") },
      { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: sourceSpanOf("件数を合計する。") },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };
  /**
   * 作り直しの後の一覧（4 文すべてを覆うが、R-1 の引用を 2 か所に決まらない短い語へ縮め、位置が引用と
   * 合わない）。位置 1-20 は 4 文すべてに重なる。
   */
  const shrunkList = {
    requirements: [
      { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 20 } },
      { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: sourceSpanOf("件数を合計する。") },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };

  it("作り直しが有効な引用を縮めた要件が、P2 に渡る一覧で前の引用と位置に戻り、呼び出しの列が 4 回になる", async () => {
    const recording = createRecordingClient([
      structured(beforeList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(shrunkList),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source: KEEP_SOURCE }),
    );
    // 偽の gateway の呼び出しの列（変更前は修復と 3 つ目の P2 が続いていた）
    expect(recording.structured.map((request) => request.schemaName)).toEqual([
      "requirement-list",
      "reverse-check",
      "requirement-list",
      "reverse-check",
    ]);
    // 2 回目の P2（作り直しの後）に渡る一覧では、R-1 が前の引用と位置に戻っている
    const p2Input = recording.structured[3]?.input ?? "";
    expect(p2Input).toContain('"quote": "印を出す。印を出す。"');
    expect(p2Input).toContain('"start": 0,\n        "end": 10');
    // 往復は initial → whole-redo の 2 つで、作り直しは先の 1 回だけ
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual(["initial", "whole-redo"]);
    expect(result.requirementsDiagnosis.redone).toBe(true);
    // 戻したことで 4 文目が覆われなくなり、落ちとして点検されて問いの前に止まる（門を強める側）
    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons.map((reason) => reason.code)).toEqual(["uncovered-source"]);
    // plan-record の診断には、戻した通し番号と件数が出て、ID・引用・原文の文字列は現れない
    expect(result.requirementsDiagnosis.rounds[1]?.restored).toEqual({ count: 1, requirements: [1] });
    const diagnosisText = JSON.stringify(result.requirementsDiagnosis);
    expect(diagnosisText).not.toContain("印を出す");
    expect(diagnosisText).not.toContain("R-1");
    // trace には、戻した要件の ID と、戻す前の引用・位置が出る
    expect(result.reverseCheckTrace?.rounds[1]?.restored).toEqual([
      { id: "R-1", requirement: 1, quote: "印を出す。", position: { start: 1, end: 20 } },
    ]);
    // 戻さない往復（初回）には欄が無い
    expect(result.reverseCheckTrace?.rounds[0]?.restored).toBeUndefined();
  });

  it("広げた引用（後の引用が前の部分文字列でない）では戻さず、呼び出しの列が変更前と同じになる", async () => {
    // 作り直しが、原文に無い引用へ広げようとして写し損ねた（前の引用の部分文字列でもない）。
    // 位置は 4 文すべてを覆うので、落ちは来歴だけになり、修復の経路へ進む
    const widened = {
      ...shrunkList,
      requirements: shrunkList.requirements.map((requirement) =>
        requirement.id === "R-1"
          ? { ...requirement, quote: "印を出す。件数を数える。", position: { start: 0, end: 24 } }
          : requirement,
      ),
    };
    const recording = createRecordingClient([
      structured(beforeList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(widened),
      structured(REVERSE_CHECK_OUTPUT),
      // 作り直しの後の来歴だけの落ちは、今までどおり引用の修復へ進む（ここでも直らずに残る）
      structured({ repairs: [{ index: 0, quote: "印を出す。件数を数える。", position: { start: 0, end: 24 } }] }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source: KEEP_SOURCE }),
    );
    expect(recording.structured.map((request) => request.schemaName)).toEqual([
      "requirement-list",
      "reverse-check",
      "requirement-list",
      "reverse-check",
      "requirement-quote-repair",
      "reverse-check",
    ]);
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual([
      "initial",
      "whole-redo",
      "quote-repair",
    ]);
    // 戻していない（診断と trace に戻した件数が出ない）
    for (const round of result.requirementsDiagnosis.rounds) expect(round.restored).toBeUndefined();
    for (const round of result.reverseCheckTrace?.rounds ?? []) expect(round.restored).toBeUndefined();
  });
});

// ── Issue #925：Plan の経路の P2 に、対応の意味の基準を足す ─────────────────

/** 原文の開始位置から引用の範囲を作る（Issue #925 の試験で使う） */
const meaningSpanOf = (source: string, quote: string, from = 0): { readonly start: number; readonly end: number } => {
  const start = source.indexOf(quote, from);
  return { start, end: start + quote.length };
};
/** P2 の要求か（schema の名前で見る。Issue #925 の試験で使う） */
const isMeaningReverseCheck = (request: { readonly schemaName: string } | undefined): boolean =>
  request?.schemaName === REVERSE_CHECK_SCHEMA_NAME;
/** 要求の規則（無ければ空。Issue #925 の試験で使う） */
const meaningRulesOf = (request: { readonly rules?: readonly string[] } | undefined): readonly string[] =>
  request?.rules ?? [];

describe("Plan の経路の P2 の要求に、対応の意味の基準が入る（Issue #925）", () => {
  /** 意味の基準の 4 文（定義の `text`）。規則の ID は文に入れない */
  const MEANING_TEXTS = REVERSE_CHECK_MEANING_RULE_DEFINITIONS.map((definition) => definition.text);
  it("(a) 初回・全体の作り直しの後・引用の修復の後の 3 つの P2 の要求に、4 文が既存の 3 文の後ろに入る", async () => {
    // 初回が来歴だけ（引用が 2 か所）→ 修復 → 修復の後の P2 が覆いを含む → 作り直し → P2。
    // 偽の応答で 3 つの往復（initial・quote-repair・whole-redo）を通す
    const source = "印を出す。印を出す。件数を合計する。";
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: meaningSpanOf(source, "件数を合計する。") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const redone = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。印を出す。", position: { start: 0, end: 10 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: meaningSpanOf(source, "件数を合計する。") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] }),
      structured({ uncovered: [{ start: 0, end: 3 }] }),
      structured(FINDING_MISSING),
      structured(redone),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE, { source }),
    );

    // 3 つの往復が、どれも P2（reverse-check）である
    const reverseRequests = recording.structured.filter(isMeaningReverseCheck);
    expect(reverseRequests).toHaveLength(3);
    for (const request of reverseRequests) {
      expect(meaningRulesOf(request).slice(0, REVERSE_CHECK_RULES.length)).toEqual([...REVERSE_CHECK_RULES]);
      expect(meaningRulesOf(request).slice(REVERSE_CHECK_RULES.length)).toEqual(MEANING_TEXTS);
    }
    // 往復の並びは、初回・修復の後・作り直しの後である
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual([
      "initial",
      "quote-repair",
      "whole-redo",
    ]);
  });

  it("(b) Build の経路（旗を渡さない）の P2 の要求は 3 文のままで、意味の基準は入らない", async () => {
    const recording = createRecordingClient([structured(REQUIREMENT_LIST_OUTPUT), structured(REVERSE_CHECK_OUTPUT)]);
    const outcome = await runReverseCheckLoop({
      source: SOURCE_TEXT,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    const request = recording.structured[1];
    expect(isMeaningReverseCheck(request)).toBe(true);
    expect(meaningRulesOf(request)).toEqual([...REVERSE_CHECK_RULES]);
    expect(meaningRulesOf(request).some((rule) => MEANING_TEXTS.includes(rule))).toBe(false);
  });
});

// ── Issue #964：Plan の P1 に、条件を本文へ残す原則を足す ─────────────────

describe("Plan の経路の P1 の要求に、条件を本文へ残す原則が入る（Issue #964）", () => {
  /** 条件の原則の 4 文（定義の `text`）。規則の ID は文に入れない */
  const CONDITION_TEXTS = REQUIREMENTS_CONDITION_RULE_DEFINITIONS.map((definition) => definition.text);

  it("(a) 初回と全体の作り直しの 2 つの P1 の要求に 4 文が既存の 7 文の後ろに入り、引用の修復には入らない", async () => {
    // 初回が来歴だけ（引用が 2 か所）→ 修復 → 修復の後の P2 が覆いを含む → 作り直し → P2。
    // 偽の応答で 2 つの P1（initial・whole-redo）と 1 つの引用の修復を通す
    const source = "印を出す。印を出す。件数を合計する。";
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: meaningSpanOf(source, "件数を合計する。") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const redone = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。印を出す。", position: { start: 0, end: 10 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: meaningSpanOf(source, "件数を合計する。") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] }),
      structured({ uncovered: [{ start: 0, end: 3 }] }),
      structured(FINDING_MISSING),
      structured(redone),
      structured(REVERSE_CHECK_OUTPUT),
    ]);

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE, { source }),
    );

    // 2 つの P1（初回・全体の作り直し）の要求に、4 文が既存の 7 文の後ろに入る
    const requirementRequests = recording.structured.filter(
      (request) => request.schemaName === REQUIREMENTS_SCHEMA_NAME,
    );
    expect(requirementRequests).toHaveLength(2);
    for (const request of requirementRequests) {
      expect(meaningRulesOf(request).slice(0, REQUIREMENTS_RULES.length)).toEqual([...REQUIREMENTS_RULES]);
      expect(meaningRulesOf(request).slice(REQUIREMENTS_RULES.length)).toEqual(CONDITION_TEXTS);
    }
    // 引用の修復の要求には入らない（本文を変えない役のまま）
    const repairRequests = recording.structured.filter(
      (request) => request.schemaName === REQUIREMENT_QUOTE_REPAIR_SCHEMA_NAME,
    );
    expect(repairRequests).toHaveLength(1);
    for (const request of repairRequests) {
      expect(meaningRulesOf(request).some((rule) => CONDITION_TEXTS.includes(rule))).toBe(false);
    }
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual([
      "initial",
      "quote-repair",
      "whole-redo",
    ]);
  });

  it("(b) Build の経路（旗を渡さない）の P1 の要求は、既存の 7 文だけになる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const outcome = await runReverseCheckLoop({
      source: SOURCE_TEXT,
      documents: SAMPLE_DOCUMENTS,
      gateway: makeGateway(recording.client, { maxAttempts: 1 }),
    });
    expect(outcome.ok).toBe(true);
    const request = recording.structured[0];
    expect(meaningRulesOf(request)).toEqual([...REQUIREMENTS_RULES]);
    expect(meaningRulesOf(request).some((rule) => CONDITION_TEXTS.includes(rule))).toBe(false);
  });
});

// ── Issue #967：Plan の経路で、P2 の会話の指摘を 3 回確かめて外す ────────────

describe("Plan の経路で、P2 の会話の指摘を 3 回確かめて外す（Issue #967）", () => {
  /** 3 文の原文（すべての文を下の一覧が覆う） */
  const FC_SOURCE = "タスクを記録する。件数を合計する。印を出す。";
  const FC_LIST = {
    requirements: [
      { id: "R-1", text: "記録できる", quote: "タスクを記録する。", position: { start: 0, end: 9 } },
      {
        id: "R-2",
        text: "合計して印を出せる",
        quote: "件数を合計する。印を出す。",
        position: { start: 9, end: 24 },
      },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };

  it("確かめ役が 3 回とも carried を返すと、作り直しを呼ばず、問いの前に止まらない", async () => {
    const recording = createRecordingClient([
      // 3 文すべてを覆う一覧（コードの落ちは無い）
      structured(FC_LIST),
      // 会話の指摘 1 件（覆われている文の中）
      structured({ uncovered: [{ start: 0, end: 9 }] }),
      structured(findingCarried("R-2")),
      structured(findingCarried("R-2")),
      structured(findingCarried("R-2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswersFor(["R-1", "R-2"]),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
      [confirmQuestionName("S-3")]: noul(0.95),
    });
    let answerCalls = 0;
    let confirmCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        confirmCalls += 1;
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recording.client, judge, responder, { source: FC_SOURCE }));

    // 問いの前に止まらない
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 作り直し（2 回目の P1）も、2 回目の P2 も呼ばない
    expect(recording.structured.filter((request) => request.schemaName === REQUIREMENTS_SCHEMA_NAME)).toHaveLength(1);
    expect(recording.structured.filter((request) => request.schemaName === REVERSE_CHECK_SCHEMA_NAME)).toHaveLength(1);
    // 確かめ役は 3 回（同じ指摘に 3 回の一致）
    expect(recording.structured.filter((request) => request.schemaName === FINDING_CHECK_SCHEMA_NAME)).toHaveLength(3);
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual(["initial"]);
    expect(result.requirementsDiagnosis.findingCheck).toEqual({ excluded: 1, unchecked: 0, attempts: 3 });
    expect(result.reverseCheckTrace?.findingChecks).toHaveLength(1);
    expect(result.reverseCheckTrace?.findingChecks?.[0]).toMatchObject({ phase: "redo", excluded: true });
    expect(result.reverseCheckTrace?.findingChecks?.[0]?.trials).toHaveLength(3);
    expect(answerCalls).toBe(0);
    expect(confirmCalls).toBe(1);
  });

  it("確かめは総呼び出しの上限に数えない（数えれば requirements で止まる台本）", async () => {
    const recording = createRecordingClient([
      structured(FC_LIST),
      structured({ uncovered: [{ start: 0, end: 9 }] }),
      structured(findingCarried("R-2")),
      structured(findingCarried("R-2")),
      structured(findingCarried("R-2")),
    ]);
    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE, {
        source: FC_SOURCE,
        // P1・P2 の 2 回と目録の 1 回で使い切る。確かめの 3 回を数えれば requirements で止まる
        limits: { ...AGENT_LIMITS, callCount: 3 },
      }),
    );
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    // 確かめは別の口なので、requirements は通り、その次の LLM の段で門に当たる
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("call-limit");
    expect(result.stages.find((stage) => stage.stage === "requirements")?.status).toBe("ok");
    expect(recording.structured.filter((request) => request.schemaName === REQUIREMENTS_SCHEMA_NAME)).toHaveLength(1);
    expect(recording.structured.filter((request) => request.schemaName === FINDING_CHECK_SCHEMA_NAME)).toHaveLength(3);
  });

  it("確かめ役も締切を通り、確かめの途中で過ぎると保って次の段で止まる", async () => {
    const recording = createRecordingClient([
      structured(FC_LIST),
      structured({ uncovered: [{ start: 0, end: 9 }] }),
    ]);
    let expired = false;
    const base = recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        const response = await base.callStructured<T>(request);
        // P2 の応答の直後に締切を過ぎる（次の確かめ役の実試行の直前）
        if (request.schemaName === REVERSE_CHECK_SCHEMA_NAME) expired = true;
        return response;
      },
      callWithTools: (request) => base.callWithTools(request),
    };
    const result = await runPlan(
      makePlanInput(client, createFakeJudge({}), ANSWER_NONE, {
        source: FC_SOURCE,
        deadline: 10_000,
        now: () => (expired ? 20_000 : 0),
      }),
    );
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    // 確かめ役は締切で保ち、次の作り直しで今までどおり止まる
    expect(result.failure?.kind).toBe("deadline");
    expect(result.failure?.operation).toBe("requirements-redo");
    const entry = result.reverseCheckTrace?.findingChecks?.[0];
    expect(entry).toMatchObject({ excluded: false, uncheckedReason: "deadline" });
    expect(entry?.trials[0]).toMatchObject({ failure: "deadline", kept: true });
  });

  it("会話の指摘の無い本は、旗の有無で全要求・呼び出し列・診断が同じ", async () => {
    const script = () => [
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
    ];
    const normalRecording = createRecordingClient(script());
    const normal = await runPlan(
      makePlanInput(normalRecording.client, createFakeJudge({}), ANSWER_NONE, { source: THREE_SOURCE }),
    );
    expect(normal.kind).toBe("cannot-confirm");

    vi.resetModules();
    vi.doMock("./run-plan.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./run-plan.js")>();
      return {
        ...actual,
        // 旗を外した写し（会話の指摘が無い本では、要求・結果・診断が変わらない）
        PLAN_REVERSE_CHECK_SELECTIONS: { ...actual.PLAN_REVERSE_CHECK_SELECTIONS, findingCheck: false },
      };
    });
    try {
      const mutated = await import("./run-plan.js");
      const mutatedRecording = createRecordingClient(script());
      const result = await mutated.runPlan(
        makePlanInput(mutatedRecording.client, createFakeJudge({}), ANSWER_NONE, { source: THREE_SOURCE }),
      );
      expect(JSON.stringify(mutatedRecording.structured)).toBe(JSON.stringify(normalRecording.structured));
      expect(result.kind).toBe(normal.kind);
      expect(result.requirementsDiagnosis).toEqual(normal.requirementsDiagnosis);
      expect(result.reverseCheckTrace).toEqual(normal.reverseCheckTrace);
    } finally {
      vi.doUnmock("./run-plan.js");
      vi.resetModules();
    }
  });
});

// ── Issue #938：差分の洗い出しに前の答えとの関係と答えの ID を足し、答えの系統を照らす ──────────

/** 答えの閉じた記録（主の行だけを、親の要件 ID つきで組む。Issue #938） */
function closure(answerId: string, requirementId: string | null, how: "main" | "also" = "main"): PlanAnswerClosure {
  return {
    answerId,
    questionId: `Q:${answerId}`,
    revision: 1,
    answerRequirementId: `R:${answerId}`,
    closed: [{ issueId: `OI:${answerId}`, how, requirementId, facetId: null }],
  };
}

/** 結果に残った事項の ID と重大の値（開いた順。Issue #938 の前後比較に使う） */
function remainingOf(result: PlanResult) {
  return result.remainingOpenIssues.map((issue) => [issue.issueId, issue.critical] as const);
}

/** 差分の洗い出しの要求を除いた、LLM の要求のバイト列（Issue #938 の前後比較に使う） */
function requestsOf(recording: ReturnType<typeof createRecordingClient>): readonly string[] {
  return recording.structured
    .filter((request) => request.schemaName !== SURFACE_DIFF_SCHEMA_NAME)
    .map((request) => JSON.stringify(request));
}

describe("答えの系統の照合（04 §3 P3・Issue #938）", () => {

  /** X=A:3 → 親 A:2 → 祖父 A:1 → R:1（そこで止まる） */
  const CHAIN: readonly PlanAnswerClosure[] = [
    closure("A:3", "R:A:2"),
    closure("A:2", "R:A:1"),
    closure("A:1", "R:1"),
  ];

  it("answerId が X 自身・親・祖父の答えなら「通った」", () => {
    expect(surfaceAnswerLineage("R:A:3", CHAIN)).toEqual(["A:3", "A:2", "A:1", "1"]);
    for (const answerId of ["A:3", "A:2", "A:1"]) {
      expect(
        checkSurfaceAnswerLineage({
          requirementId: "R:A:3",
          relation: "same-as-answer",
          answerId,
          answerClosures: CHAIN,
        }),
        answerId,
      ).toBe("passed");
    }
  });

  it("系統の外の答え・答えの ID が null・要件が R:X でないときは「落ちた」", () => {
    expect(
      checkSurfaceAnswerLineage({
        requirementId: "R:A:3",
        relation: "contradicts-answer",
        answerId: "A:9",
        answerClosures: CHAIN,
      }),
    ).toBe("failed");
    expect(
      checkSurfaceAnswerLineage({
        requirementId: "R:A:3",
        relation: "same-as-answer",
        answerId: null,
        answerClosures: CHAIN,
      }),
    ).toBe("failed");
    expect(
      checkSurfaceAnswerLineage({
        requirementId: "R-1",
        relation: "same-as-answer",
        answerId: "A:1",
        answerClosures: CHAIN,
      }),
    ).toBe("failed");
  });

  it("主の行が複数（別の対象を一緒に閉じた答え）なら、そこで辿るのをやめて「落ちた」", () => {
    const multiple: readonly PlanAnswerClosure[] = [
      {
        ...closure("A:3", "R:A:2"),
        closed: [
          { issueId: "OI:1", how: "main", requirementId: "R:A:2", facetId: null },
          { issueId: "OI:2", how: "main", requirementId: "R:A:1", facetId: null },
        ],
      },
      closure("A:2", "R:A:1"),
    ];
    expect(surfaceAnswerLineage("R:A:3", multiple)).toEqual(["A:3"]);
    expect(
      checkSurfaceAnswerLineage({
        requirementId: "R:A:3",
        relation: "same-as-answer",
        answerId: "A:2",
        answerClosures: multiple,
      }),
    ).toBe("failed");
    expect(
      checkSurfaceAnswerLineage({
        requirementId: "R:A:3",
        relation: "same-as-answer",
        answerId: "A:3",
        answerClosures: multiple,
      }),
    ).toBe("passed");
  });

  it("対象の要件 ID が null の親を経る答えは「落ちた」", () => {
    const nullParent: readonly PlanAnswerClosure[] = [closure("A:3", null), closure("A:2", "R:A:1")];
    expect(surfaceAnswerLineage("R:A:3", nullParent)).toEqual(["A:3"]);
    expect(
      checkSurfaceAnswerLineage({
        requirementId: "R:A:3",
        relation: "contradicts-answer",
        answerId: "A:2",
        answerClosures: nullParent,
      }),
    ).toBe("failed");
  });

  it("new・unclear は「対象外」", () => {
    for (const relation of ["new", "unclear"] as const) {
      expect(
        checkSurfaceAnswerLineage({
          requirementId: "R:A:3",
          relation,
          answerId: null,
          answerClosures: CHAIN,
        }),
        relation,
      ).toBe("not-applicable");
    }
  });
});

/** 差分の洗い出しの行（対象は R:A:Q1-1。critical は既定で false。Issue #938） */
function relationRow(
  id: string,
  relation: "new" | "same-as-answer" | "contradicts-answer" | "unclear",
  answerId: string | null,
) {
  return { id, requirementId: "R:A:Q1-1", text: `${id} の事項の文`, critical: false, relation, answerId };
}

describe("差分の洗い出しの関係を、件数と trace に残す（04 §3 P3・Issue #938）", () => {

  /** 4 値の関係を混ぜた差分の応答（A:Q2-1 はまだ存在しない系統の外の答え） */
  const MIXED_DIFF = {
    ambiguities: [
      relationRow("OI-rel-new", "new", null),
      relationRow("OI-rel-same", "same-as-answer", "A:Q1-1"),
      relationRow("OI-rel-out", "contradicts-answer", "A:Q2-1"),
      relationRow("OI-rel-unclear", "unclear", null),
    ],
    unwritable: [],
  };

  /** 同じ応答の行から、関係と答えの ID だけを中立（unclear・null）にしたもの（振る舞いの比較の基準） */
  const NEUTRAL_DIFF = {
    ambiguities: MIXED_DIFF.ambiguities.map((row) => ({ ...row, relation: "unclear" as const, answerId: null })),
    unwritable: [],
  };

  /** 2 往復目の P4 の応答（OI-2 と、差分で開いた 4 件をすべて覆う） */
  const RELATION_ROUND_2_QUESTIONS = {
    questions: ["OI-2", "OI-rel-new", "OI-rel-same", "OI-rel-out", "OI-rel-unclear"].map((openIssueId) => ({
      ...questionFor(openIssueId),
      id: `Q-${openIssueId}`,
    })),
  };

  /** 答える役（各往復の最初の問いだけに答える） */
  const responder: PlanResponder = {
    async answer(request) {
      return { kind: "answers", answers: [answerTo(request.questions[0])] };
    },
    async confirm() {
      return "build";
    },
  };

  /**
   * 2 往復の差分点検を通す（往復の上限を 2 にして、2 回目の差分の後に確定できない側で止める）。
   * 1 往復目は OI-1 に答え、2 往復目は OI-2 に答える——どちらの往復でも、その答えが R:A:Qn-1 を増やす。
   */
  async function runRelationFlow(diffOutput: unknown) {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(diffOutput),
      structured(RELATION_ROUND_2_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judgeRequests: JudgeRequest[] = [];
    const inner = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        judgeRequests.push(request);
        return inner.judge(request);
      },
    };
    const result = await runPlan(
      makePlanInput(recording.client, judge, responder, {
        limits: { ...AGENT_LIMITS, planRoundTrips: 2 },
      }),
    );
    return { result, recording, judgeRequests };
  }

  it("2 往復の差分の往復に、関係ごとの件数と照合で落ちた件数が出て、受理した行ごとの trace が残る（文は trace だけ）", async () => {
    const { result } = await runRelationFlow(MIXED_DIFF);

    // 往復の版 2（1 往復目の P5 のあとの差分点検）に、4 値の件数と照合で落ちた 1 件が載る
    const row = result.issueFlow.find((entry) => entry.revision === 2);
    expect(row).toBeDefined();
    expect(row?.relations).toEqual([
      { relation: "new", count: 1 },
      { relation: "same-as-answer", count: 1 },
      { relation: "contradicts-answer", count: 1 },
      { relation: "unclear", count: 1 },
    ]);
    expect(row?.relationCheckFailed).toBe(1);
    // 2 往復目の差分（版 3）は、関係の行が無いので 0 件
    const last = result.issueFlow.at(-1);
    expect(last?.revision).toBe(3);
    expect(last?.relations).toEqual(relationCounts());
    expect(last?.relationCheckFailed).toBe(0);

    // 受理した行ごとの欄（往復の版・事項の ID・対象の要件 ID・関係・答えの ID・照合の結果・文・重大か）
    expect(result.surfaceRelationTrace).toEqual([
      {
        revision: 2,
        issueId: "OI-rel-new",
        requirementId: "R:A:Q1-1",
        facetId: null,
        relation: "new",
        answerId: null,
        check: "not-applicable",
        text: "OI-rel-new の事項の文",
        critical: false,
      },
      {
        revision: 2,
        issueId: "OI-rel-same",
        requirementId: "R:A:Q1-1",
        facetId: null,
        relation: "same-as-answer",
        answerId: "A:Q1-1",
        check: "passed",
        text: "OI-rel-same の事項の文",
        critical: false,
      },
      {
        revision: 2,
        issueId: "OI-rel-out",
        requirementId: "R:A:Q1-1",
        facetId: null,
        relation: "contradicts-answer",
        answerId: "A:Q2-1",
        check: "failed",
        text: "OI-rel-out の事項の文",
        critical: false,
      },
      {
        revision: 2,
        issueId: "OI-rel-unclear",
        requirementId: "R:A:Q1-1",
        facetId: null,
        relation: "unclear",
        answerId: null,
        check: "not-applicable",
        text: "OI-rel-unclear の事項の文",
        critical: false,
      },
    ]);
    // 行き先は変えない——関係によらず、4 件とも開いたまま残る
    const flowOpen = last?.endOpen;
    expect(flowOpen).toEqual({ critical: 0, nonCritical: 4 });
  });

  it("関係と答えの ID を足しても、段・回数・開いた事項・P4/P5/P6 の要求は変わらない", async () => {
    const neutral = await runRelationFlow(NEUTRAL_DIFF);
    const mixed = await runRelationFlow(MIXED_DIFF);
    // 結果と、段と回数の列
    expect(mixed.result.kind).toBe(neutral.result.kind);
    expect(mixed.result.stages.map((stage) => [stage.stage, stage.status, stage.calls])).toEqual(
      neutral.result.stages.map((stage) => [stage.stage, stage.status, stage.calls]),
    );
    // 開いた事項の ID と重大の値（差分の行は同じ ID・同じ critical で開く）
    expect(remainingOf(mixed.result)).toEqual(remainingOf(neutral.result));
    expect(remainingOf(mixed.result)).toEqual([
      ["OI-rel-new", false],
      ["OI-rel-same", false],
      ["OI-rel-out", false],
      ["OI-rel-unclear", false],
    ]);
    // P4（質問の組み立て）などの要求は、差分の洗い出しの要求を除いてバイト列で同じ
    expect(requestsOf(mixed.recording)).toEqual(requestsOf(neutral.recording));
    // P5・P6 の判定の要求も同じ
    expect(mixed.judgeRequests.map((request) => JSON.stringify(request))).toEqual(
      neutral.judgeRequests.map((request) => JSON.stringify(request)),
    );
  });

  it("見せた ID と同じ ID の行は、関係が same-as-answer でも今までどおり断られる", async () => {
    const reuse = {
      ambiguities: [
        {
          id: "OI-extra",
          requirementId: "R:A:Q1-1",
          text: "使い回しの事項",
          critical: true,
          relation: "same-as-answer",
          answerId: "A:Q1-1",
        },
      ],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(reuse),
      structured(reuse),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, responder));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.kind).toBe("malformed");
    expect(result.failure?.problems?.some((problem) => problem.code === "issue-id-reused")).toBe(true);
    // 断った記録も今までどおり（版 2・試行 1 と 2）
    expect(result.surfaceIdReuse).toEqual([
      { check: 2, attempt: 1, responses: 1, distinctIds: 1, bySource: idReuseBySource({ existing: 1 }) },
      { check: 2, attempt: 2, responses: 1, distinctIds: 1, bySource: idReuseBySource({ existing: 1 }) },
    ]);
    // 関係の trace には、断った行を載せない（受理していない）
    expect(result.surfaceRelationTrace).toEqual([]);
  });
});

// ── Issue #948：Plan の逆照合に条件の指摘の契約と記録を足す（段 1・行き先は変えない）──

/** 宣言した変更の記録を除いた、Plan の結果（Issue #948 の前後比較に使う） */
const planConditionCoreOf = (result: Awaited<ReturnType<typeof runPlan>>) => ({
  kind: result.kind,
  stages: result.stages.map((stage) => stage.stage),
  ...(result.kind === "cannot-confirm"
    ? { reasons: result.reasons.map((reason) => reason.code) }
    : {}),
});

/** 条件の指摘の詳細だけを差し替えて Plan を 1 回回す（Issue #948 の試験で使う） */
async function runPlanConditionRecord(missingKind: string) {
  const source = "印を出す。印を出す。件数を合計する。";
  const list = {
    requirements: [
      { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
      { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: { start: 10, end: 19 } },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };
  const redone = {
    requirements: [
      { id: "R-1", text: "印を出せる", quote: "印を出す。印を出す。", position: { start: 0, end: 10 } },
      { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: { start: 10, end: 19 } },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };
  const recording = createRecordingClient([
    structured(list),
    structured({ uncovered: [], findingDetails: [] }),
    structured({ repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] }),
    structured({
      uncovered: [{ start: 0, end: 3 }],
      findingDetails: [{ uncoveredIndex: 0, missingKind, requirementIds: ["R-1"] }],
    }),
    structured(FINDING_MISSING),
    structured(redone),
    // 作り直しの後も覆いが残り、問いの前に止まる（P3 以降へ進まない）
    structured({ uncovered: [{ start: 0, end: 3 }], findingDetails: [] }),
    structured(FINDING_MISSING),
  ]);
  const result = await runPlan(
    makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source }),
  );
  return { recording, result };
}

describe("T2条件指摘の記録", () => {
  it("Plan の 3 つの P2 が派生 schema を選び、trace と診断に種類と対象を記録し、確定へ進めない", async () => {
    // 初回が来歴だけ（引用が 2 か所）→ 修復 → 修復の後が覆いを含む → 作り直し → P2 も覆いを含む（止まる）
    const source = "印を出す。印を出す。件数を合計する。";
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: { start: 10, end: 19 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const redone = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。印を出す。", position: { start: 0, end: 10 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: { start: 10, end: 19 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured({ uncovered: [], findingDetails: [] }),
      structured({ repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] }),
      structured({
        uncovered: [{ start: 0, end: 3 }],
        findingDetails: [{ uncoveredIndex: 0, missingKind: "time", requirementIds: ["R-1"] }],
      }),
      structured(FINDING_MISSING),
      structured(redone),
      structured({
        uncovered: [{ start: 0, end: 3 }],
        findingDetails: [{ uncoveredIndex: 0, missingKind: "negation", requirementIds: ["R-1"] }],
      }),
      structured(FINDING_MISSING),
    ]);

    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source }),
    );

    // 3 つの P2 はどれも派生 schema（findingDetails）を選び、既存の uncovered の定義は変えない
    const reverseRequests = recording.structured.filter(
      (request) => request.schemaName === REVERSE_CHECK_SCHEMA_NAME,
    );
    expect(reverseRequests).toHaveLength(3);
    for (const request of reverseRequests) {
      const schema = request.schema as {
        readonly required: readonly string[];
        readonly properties: Record<string, unknown>;
      };
      expect(schema.required).toContain(REVERSE_CHECK_FINDING_DETAILS_KEY);
      expect(schema.properties["uncovered"]).toBe(REVERSE_CHECK_SCHEMA.properties.uncovered);
      // 段が渡すほかの欄は、既存の P2 の要求のまま
      expect(request.schemaName).toBe(REVERSE_CHECK_SCHEMA_NAME);
      expect(request.rules?.slice(0, REVERSE_CHECK_RULES.length)).toEqual([...REVERSE_CHECK_RULES]);
    }
    // 既存の schema の実体は書き換えない
    expect(REVERSE_CHECK_SCHEMA.required).toEqual(["uncovered"]);

    // 3 つの往復（初回・引用の修復・全体の作り直し）に、件数の診断と trace の記録が付く
    expect(result.requirementsDiagnosis.rounds.map((round) => round.fix)).toEqual([
      "initial",
      "quote-repair",
      "whole-redo",
    ]);
    for (const round of result.requirementsDiagnosis.rounds) expect(round.conditionFindings).toBeDefined();
    for (const round of result.reverseCheckTrace?.rounds ?? []) expect(round.conditionFindings).toBeDefined();
    expect(result.requirementsDiagnosis.rounds[1]?.conditionFindings?.whole).toMatchObject({
      rawCount: 1,
      matched: 1,
    });
    expect(result.reverseCheckTrace?.rounds[1]?.conditionFindings?.rows[0]).toMatchObject({
      index: 0,
      kind: "time",
      requirementIds: ["R-1"],
      match: "matched",
    });
    expect(result.reverseCheckTrace?.rounds[2]?.conditionFindings?.rows[0]).toMatchObject({
      kind: "negation",
      requirementIds: ["R-1"],
      match: "matched",
    });

    // 記録が matched でも、会話の不足指摘は残り、確定へ進まない
    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons.map((reason) => reason.code)).toContain("uncovered-source");
  });

  it("詳細を変えても、P1 のやり直しのデータと結果は同じ（追加の記録だけが変わる）", async () => {
    const first = await runPlanConditionRecord("time");
    const second = await runPlanConditionRecord("unknown-kind-value");
    // 呼び出しの列（要求のバイト列）は同じ
    expect(first.recording.structured.map((request) => JSON.stringify(request))).toEqual(
      second.recording.structured.map((request) => JSON.stringify(request)),
    );
    // 追加の記録を除く結果は同じ
    expect(planConditionCoreOf(first.result)).toEqual(planConditionCoreOf(second.result));
  });
});

// ── Plan の要求は今までどおり（Issue #956）─────────────────────────────
//
// Plan だけが立てる逆照合の選択を 1 つの定数へまとめた。**要求・呼び出し列・結果は 1 文字も変えない**。
// ここは、定数化の前の main（030d8f5）で同じ台本から取った要求の SHA-256 を固定する——定数の値が
// 変われば、この試験が赤くなる。
describe("Plan の要求は今までどおり（Issue #956）", () => {
  it("requirements の段の要求の SHA-256 が、変更前の main と同じ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const result = await runPlan(
      makePlanInput(
        recording.client,
        createFakeJudge({}),
        {
          async answer() {
            return { kind: "answers", answers: [] };
          },
          async confirm() {
            return "build";
          },
        },
        { source: `${SOURCE_TEXT}色を選ぶ。` },
      ),
    );
    expect(result.kind).toBe("cannot-confirm");
    // P1 の規則の並びから Issue #964 の 4 文だけを除いて比べる（ほかの要求は byte で同じ）
    const hashes = await Promise.all(
      recording.structured.map((request) => sha256Hex(JSON.stringify(withoutConditionRules(request)))),
    );
    expect(hashes).toEqual([
      "c5a76bd24dda3fddc117a9ae3f96ec72a0e46de80cf08a85c2e5cb42f1ee6a3f",
      "bf6918ddefa153205fce738f4701fe84777cb480b053b0c473ef846ee4dbcb59",
      "8308c20dd46f2bc6c6648ae7b96debb5982c5b61160d56ac0073f24c233f16ec",
      "bf6918ddefa153205fce738f4701fe84777cb480b053b0c473ef846ee4dbcb59",
    ]);
  });
});

// ── Issue #957：Plan が止まった・やり直した理由を、記録だけで追えるようにする ──────────────
//
// ここで固定するのは**記録**である——要求・やり直しの回数・停止・確定は変えない。値の差で前（新しい欄の無い
// 実装）が赤・後が緑になる。既存の「今までどおり」は別の試験群が担保する。

describe("Plan の停止の記録（Issue #957）", () => {
  const CONFIRM: PlanResponder = {
    async answer() {
      return { kind: "answers", answers: [] };
    },
    async confirm() {
      return "build";
    },
  };

  it("形のやり直しを残す：初回で落ちてやり直しで通る例は、試行ごとの行が段・点検・往復・試行の番号つきで残る", async () => {
    // 1 回目は形が合わない（unwritable が並びでない）。2 回目は通る
    const bad = { ambiguities: [], unwritable: "並びでない" };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(bad),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) }), CONFIRM),
    );
    expect(result.kind).toBe("confirmed");
    expect(result.shapeRetries).toEqual([
      { stage: "surface", check: 1, round: 1, attempt: 1, problems: [{ field: "unwritable", code: "shape" }] },
    ]);
    // 形に届かなかった段（問いは 1 度も呼ばれていない）は未観測として区別する
    expect(result.shapeRetryUnobserved).toEqual(["questions"]);
    // 確定した走りは、確定しなかった一覧を残さない
    expect(result.unfinished).toBeNull();
    // 要求は 4 回（形のやり直しを含む）で、記録を足しても変わらない
    expect(recording.structured).toHaveLength(4);

    // Plan の記録にも、同じ行が番号つきで載る
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.shape_retries).toEqual([
      {
        stage: "surface",
        check: 1,
        round: 1,
        attempt: 1,
        problems: [{ field: "unwritable", code: "shape" }],
      },
    ]);
    expect(record.shape_retry_unobserved).toEqual(["questions"]);
  });

  it("形のやり直しを残す：2 回とも落ちて止まる例は、2 試行とも残り、確定しなかった一覧を持つ", async () => {
    const bad = { ambiguities: [], unwritable: "並びでない" };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(bad),
      structured(bad),
    ]);
    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("malformed");
    expect(result.shapeRetries.map((entry) => entry.attempt)).toEqual([1, 2]);
    expect(result.shapeRetries.every((entry) => entry.stage === "surface")).toBe(true);
    // 止まった時点の要件・決定・了承除外・開いている事項（Issue #957）
    expect(result.unfinished).not.toBeNull();
    expect(result.unfinished?.requirements.map((requirement) => requirement.id)).toEqual(["R-1", "R-2"]);
    expect(result.unfinished?.decisions.map((decision) => decision.id)).toEqual(["D-1"]);
    expect(result.unfinished?.acceptedUnwritable).toEqual([]);
    expect(result.unfinished?.openIssues).toEqual([]);
  });

  it("形のやり直しを残す：初回とやり直しで符号が違う例（形 → 網羅）も、試行ごとに残る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured({ questions: "並びでない" }),
      structured(ZERO_QUESTIONS),
    ]);
    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("questions");
    expect(result.shapeRetries.map((entry) => [entry.stage, entry.attempt, entry.problems.map((problem) => problem.code)])).toEqual([
      ["questions", 1, ["shape"]],
      ["questions", 2, ["question-coverage"]],
    ]);
    // 2 回目の要求は、前回の応答と前回の問題をデータとして受け取る（今までどおり。Issue #447・#479）
    const retry = recording.structured.at(-1);
    expect(retry?.input).toContain("前回の応答");
    expect(retry?.input).toContain("前回の形の問題");
  });

  it("網羅の中身：一部が欠けた例は、覆われなかった ID の集合と件数を残す", async () => {
    const surface = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "問い a", critical: true },
        { id: "OI-b", requirementId: "R-1", text: "問い b", critical: false },
      ],
      unwritable: [],
    };
    // 重大な OI-a だけを聞き、残り 10 問に収まる重大でない OI-b を聞かない（覆いの誤り）
    const partial = {
      questions: [
        {
          id: "Q-a",
          openIssueId: "OI-a",
          text: "問い a",
          choices: [
            { id: "c1", text: "こちら" },
            { id: "c2", text: "あちら" },
          ],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
      structured(partial),
      structured(partial),
    ]);
    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));
    expect(result.kind).toBe("stopped");
    expect(result.questionCoverageMisses).toHaveLength(2);
    expect(result.questionCoverageMisses[0]).toEqual({
      round: 1,
      attempt: 1,
      uncoveredIds: ["OI-b"],
      openIssues: 2,
      critical: 1,
      questions: 1,
      alsoCloses: 0,
      closedBySource: 0,
      remaining: 10,
    });
    expect(result.questionCoverageMisses[1]?.attempt).toBe(2);
  });

  it("網羅の中身：0 問の例を、一部が欠けた例と区別できる（questions が 0）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(ZERO_QUESTIONS),
      structured(ZERO_QUESTIONS),
    ]);
    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));
    expect(result.kind).toBe("stopped");
    const miss = result.questionCoverageMisses[0];
    expect(miss?.uncoveredIds).toEqual(["OI-extra"]);
    expect(miss?.questions).toBe(0);
    expect(miss?.openIssues).toBe(1);
    expect(miss?.critical).toBe(1);
  });

  it("使い回しの中身：1 つの応答で 2 つの ID を使い回す例は、ID の集合と提示元の分類が残り、件数の記録と合う", async () => {
    const [first, second] = CATALOG_FACETS;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) return;
    const shownIds = [`OI:catalog:R-1:${first.id}`, `OI:catalog:R-1:${second.id}`];
    const reuse = {
      ambiguities: shownIds.map((id) => ({ id, requirementId: "R-1", text: "使い回し", critical: true })),
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(reuse),
      structured(reuse),
    ]);
    const judge = createFakeJudge(catalogUnspecifiedFor({ "R-1": [first.id, second.id] }));
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));
    expect(result.kind).toBe("stopped");
    // 試行ごとの行に、使い回した ID と提示元の分類が入る
    expect(result.shapeRetries).toHaveLength(2);
    // 既定を持つ観点（period）は、catalog と defaults の両方で見せているので、提示元を 2 つ並べる
    expect(result.shapeRetries[0]?.reusedIds).toEqual([
      { id: shownIds[0], sources: ["catalog"] },
      { id: shownIds[1], sources: ["catalog", "defaults"] },
    ]);
    // 既存の件数の記録と合う（異なる数 2・提示元 catalog に 2・defaults に 1）
    expect(result.surfaceIdReuse.map((entry) => entry.distinctIds)).toEqual([2, 2]);
    for (const entry of result.surfaceIdReuse) {
      expect(entry.bySource.find((source) => source.source === "catalog")?.count).toBe(2);
      expect(entry.bySource.find((source) => source.source === "defaults")?.count).toBe(1);
    }
  });

  it("使い回しの中身：応答の中の重複の例は、重複した ID の集合が残る", async () => {
    const duplicate = {
      ambiguities: [
        { id: "OI:dup", requirementId: "R-1", text: "重複 1", critical: true },
        { id: "OI:dup", requirementId: "R-1", text: "重複 2", critical: true },
      ],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(duplicate),
      structured(duplicate),
    ]);
    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));
    expect(result.kind).toBe("stopped");
    expect(result.shapeRetries[0]?.duplicatedIds).toEqual(["OI:dup"]);
    expect(result.shapeRetries[0]?.problems.some((problem) => problem.code === "issue-id-duplicated")).toBe(true);
  });

  it("確定しなかった一覧：申告の点検の停止では、止まった時点の要件・決定・了承除外・開いている事項を持つ", async () => {
    const surface = {
      ambiguities: [{ id: "OI-open", requirementId: "R-1", text: "開いた事項", critical: true }],
      unwritable: [
        {
          id: "U-1",
          requirementId: "R-1",
          part: "部分",
          constraintIds: ["記録"],
          reason: "理由",
          alternative: "代案",
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
    ]);
    // 目録には当てはまる・決まっていると答え、申告の点検（仕分け）には答えを返さない——申告は未点検に残る
    const judge: Judge = {
      async judge(request: JudgeRequest) {
        const answers: Record<string, JudgeAnswer> = {};
        for (const name of Object.keys(request.questions)) {
          if (name.startsWith("plan-triage:") || name.startsWith("plan-support:") || name.startsWith("plan-recheck-")) {
            continue;
          }
          answers[name] = noul(1);
        }
        return { answers, inputTokens: 0, model: "fake-judge", answeredBy: "fake" };
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));
    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons.some((reason) => reason.source === "surface-check")).toBe(true);
    expect(result.unfinished).not.toBeNull();
    expect(result.unfinished?.requirements.map((requirement) => requirement.id)).toEqual(["R-1", "R-2"]);
    expect(result.unfinished?.decisions.map((decision) => decision.id)).toEqual(["D-1"]);
    expect(result.unfinished?.acceptedUnwritable).toEqual([]);
    expect(result.unfinished?.openIssues.length ?? 0).toBeGreaterThan(0);
  });

  it("確定しなかった一覧：P1・P2 で止まった例は null で、形の段は未観測になる", async () => {
    const recording = createRecordingClient([
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
      structured(THREE_REQUIREMENTS),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const result = await runPlan(
      makePlanInput(recording.client, createFakeJudge({}), ANSWER_NONE, { source: THREE_SOURCE }),
    );
    expect(result.kind).toBe("cannot-confirm");
    expect(result.unfinished).toBeNull();
    expect(result.shapeRetries).toEqual([]);
    expect(result.shapeRetryUnobserved).toEqual(["surface", "questions"]);
  });

  it("確定しなかった一覧：答えの後の上限（往復の上限）でも、止まった時点の一覧を持つ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(QUESTIONS_OUTPUT),
    ]);
    const result = await runPlan(makePlanInput(recording.client, createFakeJudge(catalogAnswers()), ANSWER_NONE));
    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
    expect(result.unfinished).not.toBeNull();
    expect(result.unfinished?.requirements.map((requirement) => requirement.id)).toEqual(["R-1", "R-2"]);
    expect(result.unfinished?.openIssues.map((issue) => issue.id)).toContain("OI-extra");
  });
});

// ── Issue #957（直し）：未観測の線と、止まった時点の一覧 ─────────────────────────

describe("Plan の停止の記録（直し）", () => {
  it("応答の前に通信で終わった段は、形に落ちなかった 0 件ではなく未観測として残す", async () => {
    // 洗い出しの最初の呼び出し（3 回目）から通信で失敗する。段は応答を 1 つも受け取らない
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
    ]);
    let calls = 0;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        calls += 1;
        if (calls >= 3) throw new OpenAiAdapterError("network", "通信で終わった");
        return recording.client.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest): Promise<LlmToolResponse> {
        return recording.client.callWithTools(request);
      },
    };
    const result = await runPlan(makePlanInput(client, createFakeJudge(catalogAnswers()), ANSWER_NONE));
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.shapeRetries).toEqual([]);
    // 応答を受け取っていないので、形に落ちなかった 0 件ではなく未観測である
    expect(result.shapeRetryUnobserved).toEqual(["surface", "questions"]);
  });

  it("確定しなかった一覧は、答えで要件が増えた後の止まった時点を写す（P2 の時点ではない）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      // その往復で増えた要件だけの差分点検（Issue #434）
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const responder: PlanResponder = {
      async answer(request) {
        return { kind: "answers", answers: [answerTo(request.questions[0])] };
      },
      async confirm() {
        return "stop";
      },
    };
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("declined");
    // 答えから増えた要件（R:A:Q1-1）も、止まった時点の一覧に入る
    expect(result.unfinished?.requirements.map((requirement) => requirement.id)).toEqual([
      "R-1",
      "R-2",
      "R:A:Q1-1",
    ]);
  });
});

// ── Issue #957：行き先は今までどおり ───────────────────────────────────────────
//
// 新しい記録（形のやり直し・例外の分類・確定しなかった一覧）を足しても、**送る要求・呼び出し列・結果・
// 停止**は変わらない。base（main = 190f550）の別 worktree で実測した要求の列（SHA-256）と結果を固定し、
// 変更前の実装でもこの試験が緑になることを確かめた。**新しい欄は結果の比較に使わない**——追加の記録だけを
// 別の試験群が確かめる。新しい export も import しない。

/** base（main = 190f550）の別 worktree で実測した、要求の列・結果・確定した仕様（Issue #957） */
const BASE_190F550: Readonly<Record<string, {
  readonly requests: readonly string[];
  /** 判定の口が受け取った要求（state・questions）を直列化した SHA-256 の列（Issue #957 の低-6） */
  readonly judgeRequests: readonly string[];
  readonly kind: string;
  readonly stop: string | readonly string[] | null;
  readonly failure: { readonly stage: string; readonly kind: string; readonly problems: readonly string[] } | null;
  readonly judgeCalls: number;
  /** 確定した走りだけが仕様を持つ（確定しなければ `null`） */
  readonly plan: ConfirmedPlan | null;
  /** 確定した仕様の SHA-256（`planDigest` の値。確定しなければ `null`） */
  readonly planSha256: string | null;
}>> = {
  "retry-pass": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "d318520ef12389e288ee80ddf40b85eb417812cbda8868757db8f1e386c012a3",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709","af100b2b8fc4021a21aa7a7627d3241e868ff418709449a29c3ec74ab8edd584"],
    kind: "confirmed",
    stop: null,
    failure: null,
    judgeCalls: 2,
    plan: {
      "schema_version": "musunest.plan-spec/v1",
      "plan_id": "plan-1",
      "revision": 1,
      "vocabulary_version": "v1",
      "inputs": [
        {
          "id": "S-1",
          "kind": "source",
          "text": "タスクを記録する。"
        },
        {
          "id": "S-2",
          "kind": "source",
          "text": "件数を合計する。"
        }
      ],
      "requirements": [
        {
          "id": "R-1",
          "text": "タスクを記録できる",
          "kind": "existence",
          "origin": {
            "input_id": "S-1",
            "quote": "タスクを記録する"
          },
          "parts": []
        },
        {
          "id": "R-2",
          "text": "件数を合計できる",
          "kind": "existence",
          "origin": {
            "input_id": "S-2",
            "quote": "件数を合計する"
          },
          "parts": []
        }
      ],
      "open_issues": [],
      "decisions": [
        {
          "id": "D-1",
          "subject": "既定で決めた",
          "value": "記録の形は 1 行とした",
          "reason": "Plan が既定で決めた（確認の画面で直せる）"
        }
      ],
      "accepted_unwritable": [],
      "confirmation": {
        "sha256": "8618ab7f4fd38bad45a522cde43b56998bc42af7871f80d54580c26d776347c3",
        "confirmed_at": "1970-01-01T00:00:00.000Z",
        "confirmed_by": "tester"
      }
    },
    planSha256: "8618ab7f4fd38bad45a522cde43b56998bc42af7871f80d54580c26d776347c3",
  },
  "retry-stop": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "d318520ef12389e288ee80ddf40b85eb417812cbda8868757db8f1e386c012a3",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709"],
    kind: "stopped",
    stop: "malformed",
    failure: { stage: "surface", kind: "malformed", problems: ["unwritable:shape"] },
    judgeCalls: 1,
    plan: null,
    planSha256: null,
  },
  "codes-differ": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "46fe0f5e7dc9d95502abbaa9a76512b25930dd1309b2c9b7e923baf7dd25fe0e",
      "767bb16491a7803798109575cb59e057dd4b5619092a20e7663bbe2fc6a41f95",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709"],
    kind: "stopped",
    stop: "malformed",
    failure: { stage: "questions", kind: "malformed", problems: ["questions:question-coverage"] },
    judgeCalls: 1,
    plan: null,
    planSha256: null,
  },
  "partial-coverage": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "48932294ba40ac3570d387bf157e806ad3dc5ffa661db7015c547a1cfb948e4f",
      "3ee36267a3ef3119dd1df203d44167c2936612d1d178a1b6e6e23a2fffb85605",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709"],
    kind: "stopped",
    stop: "malformed",
    failure: { stage: "questions", kind: "malformed", problems: ["questions:question-coverage"] },
    judgeCalls: 1,
    plan: null,
    planSha256: null,
  },
  "zero-questions": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "46fe0f5e7dc9d95502abbaa9a76512b25930dd1309b2c9b7e923baf7dd25fe0e",
      "8df7c60b131d2fe46a655fc70b0c0ad0cbc04dafdd1bc3b88553ec77beae653d",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709"],
    kind: "stopped",
    stop: "malformed",
    failure: { stage: "questions", kind: "malformed", problems: ["questions:question-coverage"] },
    judgeCalls: 1,
    plan: null,
    planSha256: null,
  },
  "id-reuse": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "028762f4c545a599ad768afa9b00f4996f3b1925ea254ade35889867485403f2",
      "e318eddd9e8d45777764253afa3395488a5c20257cb1f38e8f21a435e287f5c7",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709"],
    kind: "stopped",
    stop: "malformed",
    failure: { stage: "surface", kind: "malformed", problems: ["ambiguities[0].id:issue-id-reused", "ambiguities[1].id:issue-id-reused"] },
    judgeCalls: 1,
    plan: null,
    planSha256: null,
  },
  "duplicate": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "04fe1816b08c0aaee8a66bf97089f3f130b232571949020a147a56bf0a15a200",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709"],
    kind: "stopped",
    stop: "malformed",
    failure: { stage: "surface", kind: "malformed", problems: ["ambiguities[1].id:issue-id-duplicated"] },
    judgeCalls: 1,
    plan: null,
    planSha256: null,
  },
  "surface-check-stop": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709","ba6320ab7e9ba530250fd780268893302dfcf8e12e0bfaf831ea9e055a948f1d"],
    kind: "cannot-confirm",
    stop: ["surface-check:unknown:unwritable[0]"],
    failure: null,
    judgeCalls: 2,
    plan: null,
    planSha256: null,
  },
  "p1p2-stop": {
    requests: [
      "d3c965aa3564db009fa70a825e81530cbb0e65a2bed501b84fb6c9103c0ec86d",
      "3fdef92fb5189226ffe014fe0d8793c79b8074b574f24d143ecfcb7a9e93e852",
      "5a59db0024255f5094e7b82ceb0b0e16de5086f1d003804934bd8493749927d5",
      "3fdef92fb5189226ffe014fe0d8793c79b8074b574f24d143ecfcb7a9e93e852",
    ],
    judgeRequests: [],
    kind: "cannot-confirm",
    stop: ["reverse-check:uncovered-source:source[*]"],
    failure: null,
    judgeCalls: 0,
    plan: null,
    planSha256: null,
  },
  "round-trip-limit": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
      "46fe0f5e7dc9d95502abbaa9a76512b25930dd1309b2c9b7e923baf7dd25fe0e",
      "098a4c938e9a0cd6b7f6586e9394078151c3c7c7e34e3137087a7730ce29c1f4",
      "ac1ead87efda4883b7e0a5b646f0a70cbefc536720a1633db76c84f4a99a390a",
    ],
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709"],
    kind: "cannot-confirm",
    stop: ["session:round-trip-limit:open_issues"],
    failure: null,
    judgeCalls: 1,
    plan: null,
    planSha256: null,
  },
  "judge-throw": {
    requests: [
      "60f2aaefcd7efbb4e27a1a48d6517ec17034e68a13991fb45528d54cae464209",
      "7268b00da8ac7e18ebffe675491a91777c339958ff940cad84a431de024dcf65",
      "0d299f38666a704cc52837b487f24903f783a6cd593896fa4b2d29f025a0f5fe",
    ],
    // Issue #1006：束が例外で返ったので、申告ごとの聞き直し（同じ 1 問なので同じハッシュ）が 1 回増える
    judgeRequests: ["4e1a5ac8cfe50393f710192670d8348fc452c86234ac12fbc41076b935ef8709","ba6320ab7e9ba530250fd780268893302dfcf8e12e0bfaf831ea9e055a948f1d","ba6320ab7e9ba530250fd780268893302dfcf8e12e0bfaf831ea9e055a948f1d"],
    kind: "cannot-confirm",
    // 例外で未点検にした符号は、判定の「不明」ではなく呼び出しの失敗（Issue #1006）
    stop: ["surface-check:judge-call-failed:unwritable[0]"],
    failure: null,
    judgeCalls: 3,
    plan: null,
    planSha256: null,
  },
};
/** 結果の、変更前からある欄だけを取り出す（新しい欄は比べない。Issue #957） */
const planStopOf = (result: PlanResult): string | readonly string[] | null =>
  result.kind === "stopped"
    ? result.reason
    : result.kind === "cannot-confirm"
      ? result.reasons.map((reason) => `${reason.source}:${reason.code}:${reason.path}`)
      : null;
const planFailureOf = (
  result: PlanResult,
): { readonly stage: string; readonly kind: string; readonly problems: readonly string[] } | null =>
  result.kind === "stopped" && result.failure !== null
    ? {
        stage: result.failure.stage,
        kind: result.failure.kind,
        problems: (result.failure.problems ?? []).map((problem) => `${problem.field}:${problem.code}`),
      }
    : null;

describe("行き先は今までどおり（Issue #957）", () => {
  const CONFIRM: PlanResponder = {
    async answer() {
      return { kind: "answers", answers: [] };
    },
    async confirm() {
      return "build";
    },
  };

  /** 目録には答え、申告の点検（仕分け・裏付け・再点検）には答えを返さない判定（未点検で止まる例） */
  const checkStopJudge: Judge = {
    async judge(request: JudgeRequest) {
      const answers: Record<string, JudgeAnswer> = {};
      for (const name of Object.keys(request.questions)) {
        if (name.startsWith("plan-triage:") || name.startsWith("plan-support:") || name.startsWith("plan-recheck-")) {
          continue;
        }
        answers[name] = noul(1);
      }
      return { answers, inputTokens: 0, model: "fake-judge", answeredBy: "fake" };
    },
  };

  /** 目録には答え、申告の点検（仕分け）で例外を投げる判定（`safeJudge` の例外の経路） */
  const throwingCheckJudge: Judge = {
    async judge(request: JudgeRequest) {
      if (Object.keys(request.questions).some((name) => name.startsWith("plan-triage:"))) {
        throw new OpenAiAdapterError("network", "通信で終わった");
      }
      const answers: Record<string, JudgeAnswer> = {};
      for (const name of Object.keys(request.questions)) answers[name] = noul(1);
      return { answers, inputTokens: 0, model: "fake-judge", answeredBy: "fake" };
    },
  };

  const partialSurface = {
    ambiguities: [
      { id: "OI-a", requirementId: "R-1", text: "問い a", critical: true },
      { id: "OI-b", requirementId: "R-1", text: "問い b", critical: false },
    ],
    unwritable: [],
  };
  const partialQuestions = {
    questions: [
      {
        id: "Q-a",
        openIssueId: "OI-a",
        text: "問い a",
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };
  const checkStopSurface = {
    ambiguities: [{ id: "OI-open", requirementId: "R-1", text: "開いた事項", critical: true }],
    unwritable: [
      {
        id: "U-1",
        requirementId: "R-1",
        part: "部分",
        constraintIds: ["記録"],
        reason: "理由",
        alternative: "代案",
      },
    ],
  };

  it("11 の例で、要求の列・判定の要求・結果・停止・失敗の分類・呼び出し数が base（190f550）と同じ", async () => {
    const [first, second] = CATALOG_FACETS;
    if (first === undefined || second === undefined) throw new Error("目録の観点が 2 件未満");
    const shownIds = [`OI:catalog:R-1:${first.id}`, `OI:catalog:R-1:${second.id}`];
    const reuse = {
      ambiguities: shownIds.map((id) => ({ id, requirementId: "R-1", text: "使い回し", critical: true })),
      unwritable: [],
    };
    const duplicate = {
      ambiguities: [
        { id: "OI:dup", requirementId: "R-1", text: "重複 1", critical: true },
        { id: "OI:dup", requirementId: "R-1", text: "重複 2", critical: true },
      ],
      unwritable: [],
    };
    const bad = { ambiguities: [], unwritable: "並びでない" };

    const cases: readonly {
      readonly name: string;
      readonly make: () => {
        readonly recording: ReturnType<typeof createRecordingClient>;
        readonly judge: Judge;
        readonly responder: PlanResponder;
        readonly overrides?: Partial<PlanRunInput>;
      };
    }[] = [
      {
        name: "retry-pass",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(bad),
            structured(SURFACE_OUTPUT_CLEAR),
          ]),
          judge: createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) }),
          responder: CONFIRM,
        }),
      },
      {
        name: "retry-stop",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(bad),
            structured(bad),
          ]),
          judge: createFakeJudge(catalogAnswers()),
          responder: ANSWER_NONE,
        }),
      },
      {
        name: "codes-differ",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(SURFACE_OUTPUT),
            structured({ questions: "並びでない" }),
            structured(ZERO_QUESTIONS),
          ]),
          judge: createFakeJudge(catalogAnswers()),
          responder: ANSWER_NONE,
        }),
      },
      {
        name: "partial-coverage",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(partialSurface),
            structured(partialQuestions),
            structured(partialQuestions),
          ]),
          judge: createFakeJudge(catalogAnswers()),
          responder: ANSWER_NONE,
        }),
      },
      {
        name: "zero-questions",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(SURFACE_OUTPUT),
            structured(ZERO_QUESTIONS),
            structured(ZERO_QUESTIONS),
          ]),
          judge: createFakeJudge(catalogAnswers()),
          responder: ANSWER_NONE,
        }),
      },
      {
        name: "id-reuse",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(reuse),
            structured(reuse),
          ]),
          judge: createFakeJudge(catalogUnspecifiedFor({ "R-1": [first.id, second.id] })),
          responder: ANSWER_NONE,
        }),
      },
      {
        name: "duplicate",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(duplicate),
            structured(duplicate),
          ]),
          judge: createFakeJudge(catalogAnswers()),
          responder: ANSWER_NONE,
        }),
      },
      {
        name: "surface-check-stop",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(checkStopSurface),
          ]),
          judge: checkStopJudge,
          responder: ANSWER_NONE,
        }),
      },
      {
        // 判定の口が例外を投げて judge-call-failed で止まる経路（`safeJudge` の例外。Issue #957 の低-6。
        // Issue #1006 で申告ごとの聞き直し 1 回と、符号の分離を足した）
        name: "judge-throw",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(checkStopSurface),
          ]),
          judge: throwingCheckJudge,
          responder: ANSWER_NONE,
        }),
      },
      {
        name: "p1p2-stop",
        make: () => ({
          recording: createRecordingClient([
            structured(THREE_REQUIREMENTS),
            structured(REVERSE_CHECK_OUTPUT),
            structured(THREE_REQUIREMENTS),
            structured(REVERSE_CHECK_OUTPUT),
          ]),
          judge: createFakeJudge({}),
          responder: ANSWER_NONE,
          overrides: { source: THREE_SOURCE },
        }),
      },
      {
        name: "round-trip-limit",
        make: () => ({
          recording: createRecordingClient([
            structured(REQUIREMENT_LIST_OUTPUT),
            structured(REVERSE_CHECK_OUTPUT),
            structured(SURFACE_OUTPUT),
            structured(QUESTIONS_OUTPUT),
            structured(QUESTIONS_OUTPUT),
            structured(QUESTIONS_OUTPUT),
          ]),
          judge: createFakeJudge(catalogAnswers()),
          responder: ANSWER_NONE,
        }),
      },
    ];

    for (const c of cases) {
      const base = BASE_190F550[c.name];
      expect(base, c.name).toBeDefined();
      if (base === undefined) continue;
      const { recording, judge, responder, overrides } = c.make();
      let judgeCalls = 0;
      // 判定の口が受け取った要求（state・questions）も直列化して比べる（Issue #957 の低-6）。
      // 門・合図・再送の通知は実行の都合で決まるので、要求の中身（state・questions）だけを写す。
      const judgeRequests: string[] = [];
      const countingJudge: Judge = {
        async judge(request: JudgeRequest) {
          judgeCalls += 1;
          judgeRequests.push(await sha256Hex(JSON.stringify({ state: request.state, questions: request.questions })));
          return judge.judge(request);
        },
      };
      const result = await runPlan(makePlanInput(recording.client, countingJudge, responder, overrides ?? {}));
      // 偽の client が受け取った要求の列（形のやり直しの要求を含む）を、直列化して比べる。
      // P1 の規則の並びだけは、Issue #964 の 4 文を除いて比べる（この Issue が意図して変える唯一の差）
      const requests = await Promise.all(
        recording.structured.map((request) => sha256Hex(JSON.stringify(withoutConditionRules(request)))),
      );
      expect(requests, c.name).toEqual(base.requests);
      expect(judgeRequests, c.name).toEqual(base.judgeRequests);
      // 追加の記録を除く結果・停止・失敗の分類・呼び出し数
      expect(result.kind, c.name).toBe(base.kind);
      expect(planStopOf(result), c.name).toEqual(base.stop);
      expect(planFailureOf(result), c.name).toEqual(base.failure);
      expect(recording.structured.length, c.name).toBe(base.requests.length);
      expect(judgeCalls, c.name).toBe(base.judgeCalls);
      // 確定した仕様と SHA（確定した走りだけ。確定しなければ仕様が無い）
      if (result.kind === "confirmed") {
        expect(base.plan, c.name).not.toBeNull();
        expect(result.plan, c.name).toEqual(base.plan);
        expect(await planDigest(result.plan), c.name).toBe(base.planSha256);
        // 仕様の確認の SHA も、同じ値である
        expect(result.plan.confirmation.sha256, c.name).toBe(base.planSha256);
      } else {
        expect(base.plan, c.name).toBeNull();
        expect(base.planSha256, c.name).toBeNull();
        expect((result as { readonly plan?: unknown }).plan, c.name).toBeUndefined();
      }
    }
  });
});

// ── Issue #1007：目録の判定の値と、答え由来の要件の系統の根を、結果に残す ──────────────
//
// **記録だけ**の直しである。目録の行は、初回と差分の点検のたびに「要件 × 観点」で積み、事項として開いた
// （`opened`）・親の観点を引き継いで開かなかった（`inherited`。種類つき）・開かなかった（`not-open`）を分ける。
// 系統の行は、受理した答えごとに、親の要件 ID と根の要件 ID・深さを持つ。**要求と既存の記録は変えない**。

/** 目録の行の鍵（broadcast しない。試験だけの小さな道具） */
const catalogKey = (requirementId: string, facetId: string): string => `${requirementId}\u0000${facetId}`;

describe("目録の判定の値と、答え由来の要件の系統の根を、結果に残す（04 §7・Issue #1007）", () => {
  it("初回と差分の目録の行が、点検した要件 × 観点の数だけ積まれ、系統の行が親と根を持つ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("confirmed");
    const trace = result.catalogTrace;
    expect(trace).toBeDefined();
    if (trace === undefined) return;
    // 初回 2 要件 × 6 観点、差分 1 要件 × 6 観点（点検の版は初回 1・差分 2、往復の版も 1・2）
    expect(trace.catalog).toHaveLength(2 * CATALOG_FACETS.length + CATALOG_FACETS.length);
    expect(trace.catalog.slice(0, 2 * CATALOG_FACETS.length).every((row) => row.check === 1 && row.round === 1)).toBe(true);
    expect(trace.catalog.slice(2 * CATALOG_FACETS.length).every((row) => row.check === 2 && row.round === 2)).toBe(true);
    // 偽の判定はすべて「決まっている」なので、開いた観点は無い
    expect(trace.catalog.every((row) => row.disposition === "not-open")).toBe(true);
    // 受理した答え A:Q1-1 の系統は、主の事項（洗い出しの OI-extra）の対象の要件 R-1 を親とし、それが根である
    expect(trace.lineage).toEqual([
      {
        answerId: "A:Q1-1",
        requirementId: "R:A:Q1-1",
        parentRequirementId: "R-1",
        rootRequirementId: "R-1",
        depth: 1,
      },
    ]);
  });

  it("差分の行で opened・inherited（種類つき）・not-open が分かれる", async () => {
    // 親 R-1 の aggregation に答え、差分の目録が子 R:A:Q1-1 の同じ観点を未指定と返す → 引き継ぐ（a）
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(INHERIT_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    const trace = result.catalogTrace;
    if (trace === undefined) throw new Error("catalogTrace が無い");
    // 初回の R-1 の aggregation は開いた
    const opened = trace.catalog.find(
      (row) => row.check === 1 && row.requirementId === "R-1" && row.facetId === "aggregation",
    );
    expect(opened?.disposition).toBe("opened");
    // 差分の R:A:Q1-1 の aggregation は、親の観点を引き継いで開かなかった（種類 a）
    const inherited = trace.catalog.find(
      (row) => row.check === 2 && row.requirementId === "R:A:Q1-1" && row.facetId === "aggregation",
    );
    expect(inherited).toMatchObject({ disposition: "inherited", inheritKind: "a" });
    // 差分の行は、その往復で点検した 1 要件 × 6 観点だけ
    expect(trace.catalog.filter((row) => row.check === 2)).toHaveLength(CATALOG_FACETS.length);
    expect(
      trace.catalog.filter((row) => row.check === 2 && row.facetId !== "aggregation").every(
        (row) => row.disposition === "not-open",
      ),
    ).toBe(true);
  });

  it("差分の目録が開いた観点は opened になり、その答えの系統は親を辿って根に届く（深さ 2）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R:A:Q1-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogAnswersFor(["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    const trace = result.catalogTrace;
    if (trace === undefined) throw new Error("catalogTrace が無い");
    const opened = trace.catalog.find(
      (row) => row.check === 2 && row.requirementId === "R:A:Q1-1" && row.facetId === "aggregation",
    );
    expect(opened?.disposition).toBe("opened");
    // A:Q2-1 は、目録の事項（対象 R:A:Q1-1）に答えた答えである。親は R:A:Q1-1、根は R-1、深さ 2
    expect(trace.lineage).toEqual([
      {
        answerId: "A:Q1-1",
        requirementId: "R:A:Q1-1",
        parentRequirementId: "R-1",
        rootRequirementId: "R-1",
        depth: 1,
      },
      {
        answerId: "A:Q2-1",
        requirementId: "R:A:Q2-1",
        parentRequirementId: "R:A:Q1-1",
        rootRequirementId: "R-1",
        depth: 2,
      },
    ]);
    // 行の鍵が要件 ID と観点 ID で一意である（同じ ID の行を畳んでいない）
    expect(new Set(trace.catalog.map((row) => catalogKey(row.requirementId, row.facetId))).size).toBe(
      new Set(trace.catalog.map((row) => `${row.check}\u0000${catalogKey(row.requirementId, row.facetId)}`)).size,
    );
  });

  it("段の失敗で途中停止した走りも、そこまでの目録の行を持つ（系統は無い）", async () => {
    // P1・P2 のあとの洗い出しで台本が尽きる（段の失敗）。目録はその前に終えている
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers() });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("stopped");
    const trace = result.catalogTrace;
    if (trace === undefined) throw new Error("catalogTrace が無い");
    expect(trace.catalog).toHaveLength(2 * CATALOG_FACETS.length);
    expect(trace.catalog.every((row) => row.check === 1 && row.round === 1)).toBe(true);
    expect(trace.catalog.every((row) => row.disposition === "not-open")).toBe(true);
    expect(trace.lineage).toEqual([]);
  });

  it("初回の洗い出しで止まると、目録の行は残り、事項を登録していないので扱いは not-open のまま", async () => {
    // 目録は R-1 の aggregation を未指定と判定するが、洗い出しの応答が無い（段の失敗）
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const judge = createFakeJudge({ ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }) });

    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));

    expect(result.kind).toBe("stopped");
    const trace = result.catalogTrace;
    if (trace === undefined) throw new Error("catalogTrace が無い");
    expect(trace.catalog).toHaveLength(2 * CATALOG_FACETS.length);
    // 未指定だった行も、事項の登録に届いていないので `opened` にしない
    const aggregation = trace.catalog.find(
      (row) => row.check === 1 && row.requirementId === "R-1" && row.facetId === "aggregation",
    );
    expect(aggregation?.status).toBe("開いている");
    expect(aggregation?.disposition).toBe("not-open");
    expect(trace.catalog.every((row) => row.disposition === "not-open")).toBe(true);
  });

  it("差分の洗い出しで止まると、引き継ぎ候補の行は not-open のまま残り、初回の反映済みの行は opened になる", async () => {
    // 初回は R-1 の aggregation を開いて答え、差分は子 R:A:Q1-1 の同じ観点を引き継ぐ候補にする。
    // そのあとの差分の洗い出しの応答が無い（段の失敗）
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor("OI:catalog:R-1:aggregation")),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("stopped");
    const trace = result.catalogTrace;
    if (trace === undefined) throw new Error("catalogTrace が無い");
    // 初回は洗い出しが成功して事項を登録したので、開いた観点は opened
    const initial = trace.catalog.find(
      (row) => row.check === 1 && row.requirementId === "R-1" && row.facetId === "aggregation",
    );
    expect(initial?.disposition).toBe("opened");
    // 差分は、引き継ぎの候補があっても、反映に届いていないので inherited にせず not-open のまま
    const diff = trace.catalog.find(
      (row) => row.check === 2 && row.requirementId === "R:A:Q1-1" && row.facetId === "aggregation",
    );
    expect(diff?.status).toBe("開いている");
    expect(diff?.disposition).toBe("not-open");
    expect(diff === undefined || !("inheritKind" in diff)).toBe(true);
    expect(trace.catalog.filter((row) => row.check === 2)).toHaveLength(CATALOG_FACETS.length);
  });
});

// ── Issue #1008：差分点検が目録と洗い出しへ渡した入力を、別の記録に写して残す ─────────────
//
// **記録だけ**の直しである。差分点検 1 回ごとに、目録へ渡した要件・洗い出しへ渡したデータ・その時点の事項の
// 索引を、**渡した値のまま**残す。探針が、記録した状態から差分点検の 2 つの呼び出し（目録・洗い出し）だけを
// 流して比べられるようにするためである。**LLM と判定へ送る要求と、今ある記録は変えない。**

/** 差分点検が 2 往復走る組（2 往復目にも差分が増える。Issue #434 の筋書きと同じ） */
const DIFF_TRACE_TWO_ROUNDS = [
  structured(REQUIREMENT_LIST_OUTPUT),
  structured(REVERSE_CHECK_OUTPUT),
  structured(SURFACE_MIX),
  structured(ROUND_1_QUESTION),
  structured(SURFACE_OUTPUT_CLEAR),
  structured(ROUND_2_QUESTION),
  structured(SURFACE_OUTPUT_CLEAR),
] as const;

/** 差分点検が 2 往復走る偽物の判定（Issue #434 の筋書きと同じ） */
function diffTraceTwoRoundsJudge(): Judge {
  return createFakeJudge({
    ...catalogAnswers(),
    ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
    ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
  });
}

/** 各往復とも、提示された最初の問いだけに答える答える役 */
const ANSWER_FIRST_EACH_ROUND: PlanResponder = {
  async answer(request) {
    return { kind: "answers", answers: [answerTo(request.questions[0])] };
  },
  async confirm() {
    return "build";
  },
};

/** 要求を記録する判定（内側の偽物へ委ねる） */
function recordingJudge(inner: Judge): { readonly judge: Judge; readonly requests: readonly JudgeRequest[] } {
  const requests: JudgeRequest[] = [];
  return {
    requests,
    judge: {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        requests.push(request);
        return inner.judge(request);
      },
    },
  };
}

/**
 * 走りの判定の口へ渡った要求から、**予算の包みが足す実行の道具**（`signal`・`gate`・`onRetryStarted`）を
 * 落として、段が組んだ中身（問い・state）だけで比べる。探針が記録から再現するのは段の組んだ要求である。
 */
const withoutWrapper = (request: JudgeRequest): JudgeRequest => {
  const { signal: _signal, gate: _gate, onRetryStarted: _onRetryStarted, ...rest } = request as JudgeRequest & {
    readonly gate?: unknown;
    readonly onRetryStarted?: unknown;
  };
  return rest;
};

/** 構造化の要求の門の合図（`signal`）を落として中身だけで比べる */
const withoutStructuredSignal = ({ signal: _signal, ...rest }: LlmStructuredRequest): LlmStructuredRequest => rest;

/** ある事項 ID の集合を目録の門の問いに持つ要求か（往復の順に拾うため） */
function isCatalogRequestFor(request: JudgeRequest, requirementIds: ReadonlySet<string>): boolean {
  return Object.keys(request.questions).some((name) => {
    if (!name.startsWith("catalog-gate:")) return false;
    return requirementIds.has(name.slice("catalog-gate:".length));
  });
}

describe("差分点検が目録と洗い出しへ渡した入力を、別の記録に写して残す（04 §3 P3・Issue #1008）", () => {
  it("2 往復の差分点検の写しが往復ごとに積まれ、渡した要件・洗い出しのデータを渡した値のまま持つ", async () => {
    const recording = createRecordingClient([...DIFF_TRACE_TWO_ROUNDS]);
    const result = await runPlan(makePlanInput(recording.client, diffTraceTwoRoundsJudge(), ANSWER_FIRST_EACH_ROUND));

    expect(result.kind).toBe("confirmed");
    const trace = result.diffInputTrace;
    expect(trace).toBeDefined();
    if (trace === undefined) return;
    // 差分点検は 2 往復（往復の版 2・3、点検の版 2・3。初回の目録が点検 1）
    expect(trace.map((row) => row.round)).toEqual([2, 3]);
    expect(trace.map((row) => row.check)).toEqual([2, 3]);
    // 1 往復目の目録は、その往復で増えた要件 R:A:Q1-1 だけを渡す
    expect(trace[0]?.catalogRequirements.map((requirement) => requirement.id)).toEqual(["R:A:Q1-1"]);
    // 洗い出しの点検の対象も、その往復の差分だけ（確定した走りなので洗い出しの入力を持つ）
    const firstSurface = trace[0]?.surface;
    expect(firstSurface).toBeDefined();
    expect(firstSurface?.list.requirements.map((requirement) => requirement.id)).toEqual(["R:A:Q1-1"]);
    expect(firstSurface?.targetRequirementIds).toEqual(["R:A:Q1-1"]);
    // 2 往復目は R:A:Q2-1 だけ（前の往復の要件を点検し直さない）
    expect(trace[1]?.catalogRequirements.map((requirement) => requirement.id)).toEqual(["R:A:Q2-1"]);
    expect(trace[1]?.surface?.list.requirements.map((requirement) => requirement.id)).toEqual(["R:A:Q2-1"]);
    // 参照用の文脈は、洗い出しへ渡した値のまま（全要件・決定・了承除外・問いと答え）
    const context = firstSurface?.context;
    expect(context).toBeDefined();
    expect(context?.requirements.map((requirement) => requirement.id)).toEqual(
      expect.arrayContaining(["R-1", "R-2", "R:A:Q1-1"]),
    );
    expect(context?.questionsAndAnswers.map((entry) => entry.answerId)).toEqual(["A:Q1-1"]);
    // 事項の索引は、差分点検の入口の時点の（ID・状態・由来・対象の要件 ID・観点 ID）。値（文）は持たない
    for (const row of trace.flatMap((entry) => entry.issues)) {
      expect(typeof row.issueId).toBe("string");
      expect(["open", "resolved"]).toContain(row.status);
      expect(typeof row.origin).toBe("string");
      expect(row.requirementId === null || typeof row.requirementId === "string").toBe(true);
      expect(row.facetId === null || typeof row.facetId === "string").toBe(true);
      expect(row).not.toHaveProperty("text");
    }
  });

  it("写しから同じ要求を再現できる：走りの差分の目録の要求と、写しから同じ口で直接呼んだ要求がバイト列で同じ", async () => {
    const recording = createRecordingClient([...DIFF_TRACE_TWO_ROUNDS]);
    const innerJudge = diffTraceTwoRoundsJudge();
    const runJudge = recordingJudge(innerJudge);
    const result = await runPlan(makePlanInput(recording.client, runJudge.judge, ANSWER_FIRST_EACH_ROUND));
    expect(result.kind).toBe("confirmed");
    const trace = result.diffInputTrace ?? [];
    expect(trace).toHaveLength(2);

    // 走りの中で送った差分の目録の要求を、往復の順に拾う（同じ要件 ID の集合で見分ける）
    for (const entry of trace) {
      const ids = new Set(entry.catalogRequirements.map((requirement) => requirement.id));
      const recorded = runJudge.requests.filter((request) => isCatalogRequestFor(request, ids)).at(-1);
      expect(recorded).toBeDefined();
      if (recorded === undefined) continue;

      // 写しから目録の段を**同じ口**で直接呼び、要求を記録する
      const replay = recordingJudge(innerJudge);
      await runDiffCatalogFromTrace({
        trace: entry,
        judge: replay.judge,
        source: SOURCE_TEXT,
        threshold: DEFAULT_PLAN_JUDGE_THRESHOLD,
      });
      expect(replay.requests).toHaveLength(1);
      // 走りの要求と、問い・state がバイト列で同じ（同じ要求を再現できた）
      expect(withoutWrapper(replay.requests[0] as JudgeRequest)).toEqual(withoutWrapper(recorded));
    }
  });

  it("写しから洗い出しの段を同じ口で直接呼ぶと、走りの差分の洗い出しの要求列（再試行まで含む）と同じになる", async () => {
    // 差分の洗い出しが、対象外（既存の要件 R-1）を指す応答を返し、再試行でも同じ誤りを返す組（Issue #484 の台本）。
    // 実走は 1 回目（対象の照合で落ちる）・2 回目（やり直し。同じく落ちる）の 2 要求を送る。
    const badDiff = {
      ambiguities: [{ id: "OI-bad", requirementId: "R-1", text: "既存の要件を指す", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      // 差分の洗い出し：1 試行目と 2 試行目（やり直し）の両方が対象外を指す（Issue #484）
      structured(badDiff),
      structured(badDiff),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ALL_RECOMMENDED));
    expect(result.kind).toBe("stopped");
    const trace = result.diffInputTrace ?? [];
    expect(trace).toHaveLength(1);
    const entry = trace[0] as PlanDiffInputTrace;
    expect(entry.surface).toBeDefined();

    // 走りの中で送った差分の洗い出しの要求列（再試行まで。初回の洗い出しは除く）
    const runSurfaceRequests = recording.structured
      .filter((request) => request.schemaName === SURFACE_DIFF_SCHEMA_NAME)
      .map((request) => JSON.stringify(withoutStructuredSignal(request)));
    // 実走は 2 要求（1 回目・やり直し）。どちらも対象外を指すので停止する
    expect(runSurfaceRequests).toHaveLength(2);

    // 写しから**同じ誤りを返す**偽の client で洗い出しを再現する。実走と同じ照合・再申告除外が掛かるので、
    // 対象外を受理せず、同じく 2 要求（1 回目・やり直し）を送る
    const replayRecording = createRecordingClient([structured(badDiff), structured(badDiff)]);
    const gateway = makeGateway(replayRecording.client);
    const documents = makePlanInput(recording.client, judge, ALL_RECOMMENDED).documents;
    const replay = await runDiffSurfaceFromTrace({ trace: entry, documents, gateway });
    // 再現側も対象の照合で止まる（対象外を受理しない）
    expect(replay.ok).toBe(false);
    // 要求列（再試行まで含む）が、走りの列と**バイト列で同じ**
    const replayRequests = replayRecording.structured.map((request) =>
      JSON.stringify(withoutStructuredSignal(request)),
    );
    expect(replayRequests).toEqual(runSurfaceRequests);
  });

  it("写しを JSON の文字列にして読み戻しても、深く等しい", async () => {
    const recording = createRecordingClient([...DIFF_TRACE_TWO_ROUNDS]);
    const result = await runPlan(makePlanInput(recording.client, diffTraceTwoRoundsJudge(), ANSWER_FIRST_EACH_ROUND));
    expect(result.kind).toBe("confirmed");
    const trace = result.diffInputTrace ?? [];
    expect(trace.length).toBeGreaterThan(0);
    // 関数・undefined を含まない（JSON で往復して深く等しい）
    expect(JSON.parse(JSON.stringify(trace))).toEqual(trace);
  });

  it("事項の索引が差分点検の入口の時点の状態を持ち、後の往復で閉じた事項も「開いている」のまま残る", async () => {
    const recording = createRecordingClient([...DIFF_TRACE_TWO_ROUNDS]);
    const result = await runPlan(makePlanInput(recording.client, diffTraceTwoRoundsJudge(), ANSWER_FIRST_EACH_ROUND));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const trace = result.diffInputTrace ?? [];
    expect(trace).toHaveLength(2);

    // 1 往復目の入口で開いていた事項のうち、2 往復目の入口では閉じているものを 1 つ選び、
    // 1 往復目の索引が「開いている」のまま（深い写し）であることを確かめる。
    const firstIndex = trace[0]?.issues ?? [];
    const secondIndex = trace[1]?.issues ?? [];
    const openedInFirst = firstIndex.filter((row) => row.status === "open");
    expect(openedInFirst.length).toBeGreaterThan(0);
    // 2 往復目の索引で resolved になっている事項のうち、1 往復目の索引で開いていたものがある
    const closedBetween = secondIndex.filter((row) => {
      if (row.status !== "resolved") return false;
      const before = firstIndex.find((entry) => entry.issueId === row.issueId);
      return before?.status === "open";
    });
    expect(closedBetween.length).toBeGreaterThan(0);
    // その ID は 1 往復目の索引では開いている（後の往復で閉じても、写しは開いたまま）
    for (const closed of closedBetween) {
      const before = firstIndex.find((entry) => entry.issueId === closed.issueId);
      expect(before?.status).toBe("open");
    }
    // 走りの後（確定した仕様）では、その事項は閉じている（写しが入口の時点であることの裏取り）
    for (const closed of closedBetween) {
      const live = result.plan.open_issues.find((issue) => issue.id === closed.issueId);
      if (live !== undefined) expect(live.status).toBe("resolved");
    }
  });

  it("要件が依頼全体を引用していても、依頼全文は写しに現れない（再申告除外の材料から origin.quote を除く）", async () => {
    // R-1 の引用を**依頼全文**にする（要件 1 件が依頼全体を引用する台本）。前の実装は再申告除外の材料に
    // 全要件の origin.quote を写していたので、依頼全文が新しいファイルに入っていた（codex の実測）。
    const wholeQuoteList = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: SOURCE_TEXT, position: { start: 0, end: SOURCE_TEXT.length } },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      decisions: ["記録の形は 1 行とした"],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(wholeQuoteList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(ROUND_2_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const result = await runPlan(makePlanInput(recording.client, diffTraceTwoRoundsJudge(), ANSWER_FIRST_EACH_ROUND));
    expect(result.kind).toBe("confirmed");
    const trace = result.diffInputTrace ?? [];
    expect(trace.length).toBeGreaterThan(0);

    // 再申告除外の材料に、全要件が入る（R-1 を含む）——ただし origin.quote は写さない
    const recheckRequirements = trace.flatMap((entry) => entry.recheck.requirements);
    expect(recheckRequirements.some((requirement) => requirement.id === "R-1")).toBe(true);
    for (const requirement of recheckRequirements) {
      expect(requirement).not.toHaveProperty("origin");
      expect(requirement).not.toHaveProperty("kind");
    }
    // **依頼全文（R-1 の引用）は、写しのどこにも現れない**
    const traceText = JSON.stringify(trace);
    expect(traceText).not.toContain(SOURCE_TEXT);
    // 再申告除外の材料には、原引用（`quote`）の欄そのものが無い
    expect(JSON.stringify(recheckRequirements)).not.toContain('"quote"');
    // 再申告除外の判定に要る欄（ID・要件の文・部分・変更）は残る
    const r1 = recheckRequirements.find((requirement) => requirement.id === "R-1");
    expect(r1?.text).toBe("タスクを記録できる");
    expect(Array.isArray(r1?.parts)).toBe(true);
  });

  it("差分の目録で止まった走りでも、写しの行・目録の入力・索引は残り、洗い出しの入力は無い", async () => {
    // 差分の目録の判定の直前に、呼び出しの上限で止まる（差分の目録へ要件一覧を渡した後、洗い出しの直前）。
    // 目録へ渡す要件の一覧と入口の事項索引・再申告除外の材料は、**目録を呼ぶ前**に写してあるので残る。
    const innerJudge = diffTraceTwoRoundsJudge();
    let calls = 0;
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        // 差分の目録の呼び出し（初回の目録ではない）で止める。初回の目録は R-1・R-2 を問いに持つ。
        const isDiffCatalog =
          Object.keys(request.questions).some((name) => name.startsWith("catalog-gate:")) &&
          !Object.keys(request.questions).some((name) => name === catalogGateQuestionName("R-1"));
        if (isDiffCatalog) throw new JudgeCallLimitExceededError(0);
        calls += 1;
        return innerJudge.judge(request);
      },
    };
    const recording = createRecordingClient([...DIFF_TRACE_TWO_ROUNDS]);

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST_EACH_ROUND));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("catalog");
    expect(result.failure?.kind).toBe("call-limit");
    const trace = result.diffInputTrace ?? [];
    // 差分点検 1 回ぶんの行は残る（既存の差分点検の記録が 1 件なのと一致する）
    expect(result.diffReviews).toHaveLength(1);
    expect(trace).toHaveLength(1);
    const entry = trace[0] as PlanDiffInputTrace;
    expect(entry.check).toBe(2);
    // 目録へ渡した要件の一覧と、入口の事項索引を持つ
    expect(entry.catalogRequirements.map((requirement) => requirement.id)).toEqual(["R:A:Q1-1"]);
    expect(entry.issues.length).toBeGreaterThan(0);
    // 洗い出しへは届いていないので、洗い出しの入力は無い
    expect(entry.surface).toBeUndefined();
    // 呼び出しは差分の目録で止まった（内部の ask は増えていない）
    expect(calls).toBeGreaterThan(0);
  });

  it("差分点検が無い走りは空の並び、途中で止まった走りはそこまでの写しを持つ", async () => {
    // 差分点検が無い（初回の洗い出しが曖昧さ 0 件・問い 0 問で確定する）
    const clean = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const cleanResult = await runPlan(
      makePlanInput(clean.client, createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) }), ALL_RECOMMENDED),
    );
    expect(cleanResult.kind).toBe("confirmed");
    expect(cleanResult.diffInputTrace).toEqual([]);

    // 途中で止まる（2 往復目の差分の洗い出しで台本が尽きる）。1 往復目の写しは残る
    const stoppedRecording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_MIX),
      structured(ROUND_1_QUESTION),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目の差分の洗い出しの応答が無い（段の失敗）
    ]);
    const stoppedResult = await runPlan(
      makePlanInput(stoppedRecording.client, diffTraceTwoRoundsJudge(), ANSWER_FIRST_EACH_ROUND),
    );
    expect(stoppedResult.kind).toBe("stopped");
    const stoppedTrace = stoppedResult.diffInputTrace ?? [];
    // 1 往復目の差分点検の写しは残り、2 往復目（問いの段で台本が尽きて止まる）には届いていない
    expect(stoppedTrace).toHaveLength(1);
    expect(stoppedTrace[0]?.round).toBe(2);
    expect(stoppedTrace[0]?.check).toBe(2);
    expect(stoppedTrace[0]?.catalogRequirements.map((requirement) => requirement.id)).toEqual(["R:A:Q1-1"]);
  });

  it("写しは値を含む（要件の文）が、plan-record.json の組み立てには写さない欄である", async () => {
    const recording = createRecordingClient([...DIFF_TRACE_TWO_ROUNDS]);
    const result = await runPlan(makePlanInput(recording.client, diffTraceTwoRoundsJudge(), ANSWER_FIRST_EACH_ROUND));
    expect(result.kind).toBe("confirmed");
    const trace = result.diffInputTrace ?? [];
    // 要件の文が写しに**入っている**（探針がそのまま段へ渡せる）
    const traceText = JSON.stringify(trace);
    const diffRequirement = result.kind === "confirmed"
      ? result.plan.requirements.find((requirement) => trace.some((entry) => entry.catalogRequirements.some((one) => one.id === requirement.id)))
      : undefined;
    expect(diffRequirement).toBeDefined();
    if (diffRequirement !== undefined) expect(traceText).toContain(diffRequirement.text);
    // 既存の記録（`plan-record.json` の組み立て）には、この欄を写さない
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(JSON.stringify(record)).not.toContain("diffInputTrace");
    expect(JSON.stringify(record)).not.toContain("plan-diff-input-trace");
  });
});

// ── Issue #1008：差分点検の入力の写しを組む純粋な関数 ───────────────────────────

describe("差分点検の入力の写しを組む（Issue #1008）", () => {
  it("入口の写しに洗い出しの入力を足し、深い写しを作る。元を後から変えても写しは変わらない（JSON で往復して深く等しい）", () => {
    const catalogRequirements = [{ id: "R:A:Q1-1", text: "全員を数える" }];
    const issues = [
      { issueId: "OI-1", status: "open", origin: "surface" as const, requirementId: "R-1", facetId: null },
    ];
    const requirement = {
      id: "R:A:Q1-1",
      text: "全員を数える",
      kind: "existence" as const,
      origin: { input_id: "A:Q1-1", quote: "全員" },
      parts: [],
    };
    const head = buildPlanDiffInputTrace({
      round: 2,
      check: 2,
      catalogRequirements,
      issues,
      recheck: { requirements: [requirement], acceptedUnwritable: [], snapshots: [], docVersion: "v1" },
    });
    // 目録で止まった走りは洗い出しの入力を持たない
    expect(head.surface).toBeUndefined();

    const trace = withPlanDiffInputSurface(head, {
      list: {
        requirements: [{ id: "R:A:Q1-1", text: "全員を数える", quote: "全員", position: { start: 0, end: 2 } }],
        decisions: [],
        unresolved: [],
      },
      catalog: { targets: [], openIssues: [], defaults: [] },
      targetRequirementIds: ["R:A:Q1-1"],
      shownIssueIds: { catalog: [], defaults: [], inherited: [], decisions: [] },
    });

    // 写しは値をそのまま持つ
    expect(trace.catalogRequirements).toEqual([{ id: "R:A:Q1-1", text: "全員を数える" }]);
    expect(trace.surface?.list.requirements[0]?.text).toBe("全員を数える");
    expect(trace.issues[0]?.issueId).toBe("OI-1");
    expect(trace.recheck.requirements[0]?.id).toBe("R:A:Q1-1");
    // 深い写し——元を後から変えても写しは変わらない
    catalogRequirements[0]!.text = "書き換え";
    issues[0]!.status = "resolved";
    requirement.text = "書き換え";
    expect(trace.catalogRequirements[0]?.text).toBe("全員を数える");
    expect(trace.issues[0]?.status).toBe("open");
    expect(trace.recheck.requirements[0]?.text).toBe("全員を数える");
    // JSON で往復して深く等しい（関数・undefined を含まない）
    expect(JSON.parse(JSON.stringify(trace))).toEqual(trace);
  });
});

// ── Issue #1021：既定を当てる前に系統の祖先を見る ─────────────────────────────
describe("差分点検：既定を当てる前に系統の祖先を見る（Issue #1021）", () => {
  /** 子の要件に開く、目録に無い曖昧さ（対象の要件は子） */
  const SURFACE_CHILD = {
    ambiguities: [{ id: "OI-child", requirementId: "R:A:Q1-1", text: "子の曖昧さ", critical: true }],
    unwritable: [],
  };
  const PERIOD_ISSUE = "OI:catalog:R:A:Q2-1:period";

  /** 生成と判定の要求を、種別つきで 1 つの列に呼び出し順で積み、記録と trace の SHA-256 を測る */
  async function measureByteEquality(input: {
    readonly recording: ReturnType<typeof createRecordingClient>;
    readonly judge: Judge;
  }): Promise<{
    readonly kind: PlanResult["kind"];
    readonly calls: readonly { readonly kind: "llm" | "judge"; readonly sha: string }[];
    /** 差分の洗い出しの要求から `facetId` の欄と必須の 1 語を除いた写しの SHA-256 の列（Issue #1051） */
    readonly callsWithoutFacetId: readonly { readonly kind: "llm" | "judge"; readonly sha: string }[];
    readonly record: string;
    readonly trace: string;
    readonly inherit: Record<string, unknown>;
  }> {
    const calls: { kind: "llm" | "judge"; request: unknown }[] = [];
    const innerClient = input.recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callWithTools(request);
      },
    };
    const inner = input.judge;
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        calls.push({ kind: "judge", request });
        return inner.judge(request);
      },
    };
    const result = await runPlan(makePlanInput(client, judge, ANSWER_FIRST));
    const ordered = await Promise.all(
      calls.map(async (call) => ({ kind: call.kind, sha: await sha256Hex(JSON.stringify([call.kind, call.request])) })),
    );
    const orderedWithoutFacetId = await Promise.all(
      calls.map(async (call) => ({
        kind: call.kind,
        sha: await sha256Hex(JSON.stringify([call.kind, stripDiffFacetId(call.request)])),
      })),
    );
    const record = buildPlanCliRecord({ result, transcript: createPlanTranscript(), budgetUsd: 10, planId: "plan-1" });
    const trace = buildCatalogTraceDiagnostic({ result, planId: "plan-1" });
    return {
      kind: result.kind,
      calls: ordered,
      callsWithoutFacetId: orderedWithoutFacetId,
      record: await sha256Hex(JSON.stringify(record)),
      trace: await sha256Hex(JSON.stringify(trace)),
      inherit: (result.diffReviews[0]?.inherit ?? {}) as Record<string, unknown>,
    };
  }

  /**
   * 根 R-1 → 子 R:A:Q1-1 → 孫 R:A:Q2-1 の 2〜3 往復を組む。初回の目録は根 R-1 の period を
   * 「決まっている」と判定する（`rootPeriod` を渡すと差し替える）。中間 R:A:Q1-1 の period は
   * `childPeriod`（0 は「当てはまらない」、"unknown" は「判定不明」）。孫の差分の目録が period を開く。
   * `answerPeriod` が真なら、孫の period を 3 往復目に P4 で答える。
   */
  async function runGrandchild(input: {
    readonly rootPeriod: number;
    readonly childPeriod: number | "unknown";
    readonly answerPeriod: boolean;
  }): Promise<{
    readonly result: PlanResult;
    readonly asked: readonly PlanAnswerRequest[];
    readonly inputs: readonly InheritFacetInput[];
  }> {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_CHILD),
      structured(questionsFor("OI-child")),
      structured(SURFACE_OUTPUT_CLEAR),
      ...(input.answerPeriod
        ? [structured(questionsFor(PERIOD_ISSUE)), structured(SURFACE_OUTPUT_CLEAR)]
        : []),
    ]);
    const childAnswers: Record<string, JudgeAnswer> = catalogUnspecifiedFor({}, ["R:A:Q1-1"]);
    if (input.childPeriod === "unknown") {
      // 0〜1 の外の Noul は status を「判定不明」にする（noulValue は 2 を返すが、決まっているは 1 なので開かない）
      childAnswers[catalogAppliesQuestionName("R:A:Q1-1", "period")] = noul(2);
    } else {
      childAnswers[catalogAppliesQuestionName("R:A:Q1-1", "period")] = noul(input.childPeriod);
    }
    const answers: Record<string, JudgeAnswer> = {
      ...catalogAnswers(),
      // 根 R-1 の period の判定を差し替える（1 は「決まっている」・0 は「当てはまらない」）
      [catalogAppliesQuestionName("R-1", "period")]: noul(input.rootPeriod),
      ...childAnswers,
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["period"] }, ["R:A:Q2-1"]),
      ...(input.answerPeriod ? catalogUnspecifiedFor({}, ["R:A:Q3-1"]) : {}),
      ...coverAnswersFor(input.answerPeriod ? ["A:Q1-1", "A:Q2-1", "A:Q3-1"] : ["A:Q1-1", "A:Q2-1"]),
    };
    const judge = createFakeJudge(answers);
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const spy = vi.spyOn(catalogModule, "inheritFacetsForAnswer");
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    const inputs = spy.mock.calls.map((call) => call[0] as InheritFacetInput);
    spy.mockRestore();
    return { result, asked, inputs };
  }

  it("根が「決まっている」・中間が「当てはまらない」なら、孫で既定を当てずに開いたまま P4 へ渡す（D:default を作らない）", async () => {
    const { result, asked, inputs } = await runGrandchild({
      rootPeriod: 1,
      childPeriod: 0,
      answerPeriod: true,
    });
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 既定の決定を作らず、系統の祖先の文を指す D:ancestor の決定で閉じる（3 往復目に聞かない。Issue #1032）
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${PERIOD_ISSUE}`)).toBe(false);
    expect(result.closedByDefault).toEqual([]);
    expect(asked.flatMap((round) => round.questions.map((question) => question.openIssueId))).not.toContain(PERIOD_ISSUE);
    expect(result.plan.open_issues.find((issue) => issue.id === PERIOD_ISSUE)?.resolution).toEqual({
      decision_id: `D:ancestor:${PERIOD_ISSUE}`,
      reason: ancestorDecisionReason("R-1", "period"),
    });
    // 当てなかった件数を、事項を開いた差分点検の記録に出す（判定不明で止めた件数は出さない）
    expect(result.diffReviews[1]?.inherit.defaultsNotApplied).toBe(1);
    expect(result.diffReviews[1]?.inherit.defaultsStoppedUnknown).toBeUndefined();
    // 差分の洗い出しへ渡す仮の既定にも、実際に閉じる D:ancestor と同じ定めた文の値と理由で載る（Issue #1032）
    expect(
      result.diffInputTrace?.[1]?.surface?.catalog.defaults.find(
        (entry) => entry.requirementId === "R:A:Q2-1" && entry.facetId === "period",
      ),
    ).toEqual({
      issueId: PERIOD_ISSUE,
      requirementId: "R:A:Q2-1",
      facetId: "period",
      value: ancestorDecisionValue("R-1"),
      reason: ancestorDecisionReason("R-1", "period"),
    });
    expect(
      result.diffInputTrace?.[1]?.surface?.catalog.openIssues.some((entry) => entry.id === PERIOD_ISSUE) ?? false,
    ).toBe(true);
    // 目録の行に、当てなかった根拠の祖先の要件 ID を持つ
    expect(
      result.catalogTrace?.catalog.find(
        (row) => row.requirementId === "R:A:Q2-1" && row.facetId === "period",
      )?.defaultAncestorRequirementId,
    ).toBe("R-1");
    // B-1 の控えは差分だけのまま——初回の根 R-1 の判定は入らず、止めた数も変わらない
    const second = inputs.find((input) => input.answerId === "A:Q2-1");
    expect(second?.catalogTargets?.some((target) => target.requirementId === "R-1")).toBe(false);
    expect(
      second?.catalogTargets?.some(
        (target) => target.requirementId === "R:A:Q1-1" && target.facetId === "period" && target.status === "当てはまらない",
      ),
    ).toBe(true);
    expect(result.diffReviews[1]?.inherit.stoppedAtIntermediate).toBeUndefined();
    // 記録と CLI の書き出しにも、該当する欄だけが出る
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.diff_reviews[1]?.inherit.defaults_not_applied).toBe(1);
    expect(record.diff_reviews[1]?.inherit.defaults_stopped_unknown).toBeUndefined();
    const trace = buildCatalogTraceDiagnostic({ result, planId: "plan-1" });
    const row = trace.catalog.find((entry) => entry.requirement_id === "R:A:Q2-1" && entry.facet_id === "period");
    expect(row?.default_ancestor_requirement_id).toBe("R-1");
    // 結果の新しい欄（事項 ID・観点 ID・祖先の要件 ID。値は持たない）と、CLI の記録の最上位の欄
    expect(result.closedByAncestor).toEqual([
      { issueId: PERIOD_ISSUE, facetId: "period", ancestorRequirementId: "R-1" },
    ]);
    expect(record.closed_by_ancestor).toEqual([
      { issue_id: PERIOD_ISSUE, facet_id: "period", ancestor_requirement_id: "R-1" },
    ]);
    expect(record.closed_by_default).toEqual([]);
    // 事項の流れ：既定ではなく ancestor の件数として数え、total に含めて収支を保つ（Issue #1032）
    const flowRow = result.issueFlow.find((one) => one.closed.ancestor === 1);
    expect(flowRow).toBeDefined();
    expect(flowRow?.closed.default).toBe(0);
    expect(flowRow!.startOpen + flowRow!.opened.total - flowRow!.closed.total).toBe(
      flowRow!.endOpen.critical + flowRow!.endOpen.nonCritical,
    );
    expect(record.issue_flow.find((one) => one.closed.ancestor === 1)?.closed.ancestor).toBe(1);
  });

  it("同じ形で根が「当てはまらない」なら、今までどおり D:default で閉じる（対照）", async () => {
    const { result } = await runGrandchild({ rootPeriod: 0, childPeriod: 0, answerPeriod: false });
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.closedByDefault).toEqual([
      { issueId: PERIOD_ISSUE, facetId: "period", value: "期間の条件を足さない" },
    ]);
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${PERIOD_ISSUE}`)).toBe(true);
    // 規則は働かないので、新しい欄は出さない
    expect(result.diffReviews[1]?.inherit.defaultsNotApplied).toBeUndefined();
    expect(result.diffReviews[1]?.inherit.defaultsStoppedUnknown).toBeUndefined();
    expect(
      result.catalogTrace?.catalog.find(
        (row) => row.requirementId === "R:A:Q2-1" && row.facetId === "period",
      )?.defaultAncestorRequirementId,
    ).toBeUndefined();
  });

  it("中間が「決まっている」形でも、根拠を中間の要件にして D:ancestor で閉じ、問いを作らない（Issue #1032）", async () => {
    const { result, asked } = await runGrandchild({ rootPeriod: 1, childPeriod: 1, answerPeriod: false });
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 近い中間の要件が「決まっている」ので、根拠の祖先は中間の要件 ID になる
    expect(result.closedByAncestor).toEqual([
      { issueId: PERIOD_ISSUE, facetId: "period", ancestorRequirementId: "R:A:Q1-1" },
    ]);
    expect(result.plan.decisions.find((decision) => decision.id === `D:ancestor:${PERIOD_ISSUE}`)).toEqual({
      id: `D:ancestor:${PERIOD_ISSUE}`,
      subject: expect.any(String),
      value: ancestorDecisionValue("R:A:Q1-1"),
      reason: ancestorDecisionReason("R:A:Q1-1", "period"),
    });
    expect(result.closedByDefault).toEqual([]);
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${PERIOD_ISSUE}`)).toBe(false);
    // 問いを作らない（3 往復目に period を聞かない）
    expect(asked.flatMap((round) => round.questions.map((question) => question.openIssueId))).not.toContain(PERIOD_ISSUE);
    expect(result.diffReviews[1]?.inherit.defaultsNotApplied).toBe(1);
  });

  it("中間が「判定不明」なら規則は働かず、今までどおり既定を当てて、止めた数を 1 と数える", async () => {
    const { result } = await runGrandchild({ rootPeriod: 1, childPeriod: "unknown", answerPeriod: false });
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 既定で閉じる（規則は働かない）
    expect(result.closedByDefault).toEqual([
      { issueId: PERIOD_ISSUE, facetId: "period", value: "期間の条件を足さない" },
    ]);
    // 判定不明で止めた件数を 1 と数え、当てなかった件数は出さない
    expect(result.diffReviews[1]?.inherit.defaultsStoppedUnknown).toBe(1);
    expect(result.diffReviews[1]?.inherit.defaultsNotApplied).toBeUndefined();
    // B-1 の止めた数も 1（差分の控えだけを見る。初期の判定は入らない）
    expect(result.diffReviews[1]?.inherit.stoppedAtIntermediate).toBe(1);
    // 目録の行は、根拠の祖先を持たない（既定を当てたので）
    expect(
      result.catalogTrace?.catalog.find(
        (row) => row.requirementId === "R:A:Q2-1" && row.facetId === "period",
      )?.defaultAncestorRequirementId,
    ).toBeUndefined();
    // 洗い出しに見せた仮の既定と、実際に当てる既定は同じ（どちらも載る）
    expect(
      result.diffInputTrace?.[1]?.surface?.catalog.defaults.some(
        (entry) => entry.requirementId === "R:A:Q2-1" && entry.facetId === "period",
      ) ?? false,
    ).toBe(true);
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.diff_reviews[1]?.inherit.defaults_stopped_unknown).toBe(1);
    expect(record.diff_reviews[1]?.inherit.defaults_not_applied).toBeUndefined();
  });

  it("規則が 1 度も働かない走り（既定がある観点が子で開き祖先に「決まっている」が無い）は、要求の列と記録が base とバイト列で同じ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // 根 R-1 の period を「当てはまらない」にする——規則は働かない
      [catalogAppliesQuestionName("R-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const measured = await measureByteEquality({ recording, judge });
    expect(measured.kind).toBe("confirmed");
    expect(measured.inherit).not.toHaveProperty("defaultsNotApplied");
    expect(measured.inherit).not.toHaveProperty("defaultsStoppedUnknown");
    // 修正前の要求の列（種別つき）と記録・CLI の書き出しの SHA-256（実測。規則を外しても同じ値）
    expect(measured.calls.map((call) => call.kind)).toEqual(["llm", "llm", "judge", "llm", "llm", "judge", "llm", "judge"]);
    expect(measured.calls.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "98838a1148e5a7c458ac87c77f97ed7c354665de0a43666c31c8dfa6fddaddd4",
      "5224f5d1e3622a7c9f8975904de3ac3dabdeae85b0834afb6b77cd6e217abfc2",
      "28f4f0ced04922ca130b7e9843b1a7ab7f9a6d82bfb160e40e38e63eff171e74",
      "a15ab02d816fbe4d9f1b154b8200e008e1070d14714c1ec9bb03700d9b738a62",
      "fc13d8d4968cad30e103ae1be8266830059c50771299873a21637467ad754f6e",
    ]);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(measured.callsWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "98838a1148e5a7c458ac87c77f97ed7c354665de0a43666c31c8dfa6fddaddd4",
      "5224f5d1e3622a7c9f8975904de3ac3dabdeae85b0834afb6b77cd6e217abfc2",
      "28f4f0ced04922ca130b7e9843b1a7ab7f9a6d82bfb160e40e38e63eff171e74",
      "2900acd88e34d4d11655f86f08f6b5606aaae12816e7dc4fe8b6bbfb6a0b9666",
      "fc13d8d4968cad30e103ae1be8266830059c50771299873a21637467ad754f6e",
    ]);
    expect(measured.record).toBe("8dc96c003bc344853103267e0d230f971f9906b57a91ec5bbb8c6f71b94195d5");
    expect(measured.trace).toBe("438aac11be88aec5c261cdc0f8121681fb34be0a1f03d7804e5278ef6c063d0a");
  });
});

// ── Issue #1032：系統の祖先の文で決まっている観点を、問わずに D:ancestor で閉じる ───────────
describe("系統の祖先の文で閉じた観点を、孫の B-1 が (d) として引き継ぐ（Issue #1032）", () => {
  const PERIOD_ISSUE = "OI:catalog:R:A:Q2-1:period";
  const INHERITED_PERIOD_ISSUE = "OI:catalog:R:A:Q3-1:period";
  // 中間 R:A:Q1-1 に開く、目録に無い曖昧さ
  const SURFACE_CHILD = {
    ambiguities: [{ id: "OI-child", requirementId: "R:A:Q1-1", text: "子の曖昧さ", critical: true }],
    unwritable: [],
  };
  // D:ancestor で閉じた要件 R:A:Q2-1 の上に開く、別の曖昧さ（3 往復目に聞く）
  const SURFACE_SECOND = {
    ambiguities: [{ id: "OI-child2", requirementId: "R:A:Q2-1", text: "孫の別の曖昧さ", critical: true }],
    unwritable: [],
  };

  it("4 代目で同じ観点が開くと、B-1 が kind (d) で同じ値を引き継ぎ、D:default も問いも作らず unresolved を増やさない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_CHILD),
      structured(questionsFor("OI-child")),
      structured(SURFACE_SECOND),
      structured(questionsFor("OI-child2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // 中間 R:A:Q1-1 の period は「当てはまらない」（根 R-1 は「決まっている」のまま）
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0),
      // 孫 R:A:Q2-1 と 4 代目 R:A:Q3-1 は period を開く
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["period"] }, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q3-1": ["period"] }, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const spy = vi.spyOn(catalogModule, "inheritFacetsForAnswer");
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    const inputs = spy.mock.calls.map((call) => call[0] as InheritFacetInput);
    spy.mockRestore();

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 孫で period は D:ancestor で閉じる（根拠は根 R-1）
    expect(result.closedByAncestor).toEqual([
      { issueId: PERIOD_ISSUE, facetId: "period", ancestorRequirementId: "R-1" },
    ]);
    expect(result.closedByDefault).toEqual([]);
    // 3 往復目は別の事項を聞き、period は D:ancestor で閉じたので B-1 が (d) で引き継ぐ
    expect(asked[2]?.questions.map((question) => question.openIssueId)).toEqual(["OI-child2"]);
    expect(result.diffReviews[2]?.inherit.facets).toContainEqual({ kind: "d", facetId: "period", count: 1 });
    // unresolved の multiple・missing・mismatch は増えない
    for (const count of result.diffReviews[2]?.inherit.unresolved ?? []) expect(count.count).toBe(0);
    // B-1 に渡す catalogFacets から、D:ancestor で閉じた事項を除いている（残すと multiple で (d) に届かない）
    const third = inputs.find((input) => input.answerId === "A:Q3-1");
    expect(third?.catalogFacets?.some((entry) => entry.issueId === PERIOD_ISSUE)).toBe(false);
    // 4 代目の period は問いでも D:default でもなく、B-1 の (d) の決定で閉じる
    expect(asked.flatMap((round) => round.questions.map((question) => question.openIssueId))).not.toContain(
      INHERITED_PERIOD_ISSUE,
    );
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${INHERITED_PERIOD_ISSUE}`)).toBe(false);
    const inherited = result.plan.decisions.find((decision) => decision.id === `D:inherit:${INHERITED_PERIOD_ISSUE}`);
    expect(inherited?.value).toBe(ancestorDecisionValue("R-1"));
    expect(result.plan.open_issues.find((issue) => issue.id === INHERITED_PERIOD_ISSUE)?.resolution).toEqual({
      decision_id: `D:inherit:${INHERITED_PERIOD_ISSUE}`,
      reason: expect.any(String),
    });
  });
});

// ── Issue #1032：W202D のレビューで緑のまま残った変異（M9・M8）を、値の差で赤にする ───────────
describe("既定を当てる前の行の集合の変異（M9・M8）を殺す（Issue #1032）", () => {
  const SURFACE_CONTRADICTS = {
    ambiguities: [
      {
        id: "OI-child",
        requirementId: "R:A:Q1-1",
        text: "差し戻しの事項",
        critical: true,
        relation: "contradicts-answer",
        answerId: "A:Q1-1",
      },
    ],
    unwritable: [],
  };

  it("M9：中間に目録の行があれば、判定不明でも規則は止まり、止めた数を出さない", async () => {
    // 中間 R:A:Q1-1 の period は「判定不明」のまま開く（applies が 0〜1 の外）。門は 1 なので既定は当たる。
    // 根 R-1 の period は「当てはまらない」——孫の period は中間の行で止まり、判定不明には進まない。
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_CONTRADICTS),
      structured(questionsFor("OI-child")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [catalogAppliesQuestionName("R-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(2),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["period"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST_EACH_ROUND));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 中間の行（catalogIssueFacets）で規則が止まるので、判定不明で止めた数は出ない
    expect(result.diffReviews[1]?.inherit.defaultsStoppedUnknown).toBeUndefined();
    expect(result.diffReviews[1]?.inherit.defaultsNotApplied).toBeUndefined();
    // 既定で閉じる（規則は働かない）
    expect(result.closedByAncestor).toBeUndefined();
    expect(result.plan.decisions.some((decision) => decision.id === "D:ancestor:OI:catalog:R:A:Q2-1:period")).toBe(
      false,
    );
  });

  it("M8：引き継いだ行があれば、判定不明でも規則は止まり、止めた数を出さない", async () => {
    // 根 R-1 の period は既定で閉じ、答え A:Q1-1 のあと B-1 が (c) として R:A:Q1-1 へ引き継ぐ。
    // 中間 R:A:Q1-1 の period は「判定不明」——孫 R:A:Q2-1 の period は、引き継いだ行で止まる。
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_CONTRADICTS),
      structured(questionsFor("OI-child")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(2),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["period"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST_EACH_ROUND));
    expect(result.kind).toBe("confirmed");
    // B-1 が (c) として中間へ引き継いでいる（引き継いだ行が中間にある）
    expect(result.diffReviews[0]?.inherit.facets).toContainEqual({ kind: "c", facetId: "period", count: 1 });
    // 引き継いだ行で規則が止まるので、判定不明で止めた数は出ない
    expect(result.diffReviews[1]?.inherit.defaultsStoppedUnknown).toBeUndefined();
    expect(result.diffReviews[1]?.inherit.defaultsNotApplied).toBeUndefined();
    expect(result.closedByAncestor).toBeUndefined();
  });
});

// ── Issue #1035：主の事項に要件が無いとき、alsoCloses の要件が 1 つに定まれば系統の親にする ──────
/** 主の事項と `alsoCloses` を指定して、問い 1 つぶんの P4 の応答を組む（Issue #1035） */
function questionClosing(
  mainIssueId: string,
  alsoCloses: readonly string[],
  id = "Q-1",
): { readonly questions: readonly unknown[] } {
  return {
    questions: [
      {
        id,
        openIssueId: mainIssueId,
        ...(alsoCloses.length === 0 ? {} : { alsoCloses }),
        text: "どうしますか",
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };
}

describe("主の事項に要件が無いとき、alsoCloses の要件が 1 つに定まれば系統の親にする（Issue #1035）", () => {
  /** 1 往復目の答えの主が未解決の事項（要件なし）。`alsoCloses` が洗い出しの事項（根 R-1 など）を指す */
  const UNRESOLVED_ID = "OI:unresolved:1";
  const CHILD_PERIOD_ISSUE = "OI:catalog:R:A:Q1-1:period";
  const GRANDCHILD_PERIOD_ISSUE = "OI:catalog:R:A:Q2-1:period";
  /** 主が未解決の事項の入った要件の一覧（この 1 件が `OI:unresolved:1` になる） */
  const REQUIREMENT_LIST_WITH_UNRESOLVED = {
    ...REQUIREMENT_LIST_OUTPUT,
    unresolved: ["数える対象を決めていない"],
  };
  /** 根 R-1 と R-2 に、洗い出しの事項を 1 件ずつ開く P3 の応答 */
  const SURFACE_TWO_REQUIREMENTS = {
    ambiguities: [
      { id: "OI-a", requirementId: "R-1", text: "根 R-1 の曖昧さ", critical: true },
      { id: "OI-b", requirementId: "R-2", text: "根 R-2 の曖昧さ", critical: true },
    ],
    unwritable: [],
  };

  /** 生成と判定の要求を、種別つきで 1 つの列に呼び出し順で積み、記録と trace の SHA-256 を測る */
  async function measureByteEquality(input: {
    readonly recording: ReturnType<typeof createRecordingClient>;
    readonly judge: Judge;
  }): Promise<{
    readonly kind: PlanResult["kind"];
    readonly calls: readonly { readonly kind: "llm" | "judge"; readonly sha: string }[];
    /** 差分の洗い出しの要求から `facetId` の欄と必須の 1 語を除いた写しの SHA-256 の列（Issue #1051） */
    readonly callsWithoutFacetId: readonly { readonly kind: "llm" | "judge"; readonly sha: string }[];
    readonly record: string;
    readonly trace: string;
    readonly lineage: readonly { readonly answerId: string; readonly parent: string | null }[];
  }> {
    const calls: { kind: "llm" | "judge"; request: unknown }[] = [];
    const innerClient = input.recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callWithTools(request);
      },
    };
    const inner = input.judge;
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        calls.push({ kind: "judge", request });
        return inner.judge(request);
      },
    };
    const result = await runPlan(makePlanInput(client, judge, ANSWER_FIRST));
    const ordered = await Promise.all(
      calls.map(async (call) => ({ kind: call.kind, sha: await sha256Hex(JSON.stringify([call.kind, call.request])) })),
    );
    const orderedWithoutFacetId = await Promise.all(
      calls.map(async (call) => ({
        kind: call.kind,
        sha: await sha256Hex(JSON.stringify([call.kind, stripDiffFacetId(call.request)])),
      })),
    );
    const record = buildPlanCliRecord({ result, transcript: createPlanTranscript(), budgetUsd: 10, planId: "plan-1" });
    const trace = buildCatalogTraceDiagnostic({ result, planId: "plan-1" });
    return {
      kind: result.kind,
      calls: ordered,
      callsWithoutFacetId: orderedWithoutFacetId,
      record: await sha256Hex(JSON.stringify(record)),
      trace: await sha256Hex(JSON.stringify(trace)),
      lineage:
        result.kind === "confirmed"
          ? (result.catalogTrace?.lineage ?? []).map((row) => ({ answerId: row.answerId, parent: row.parentRequirementId }))
          : [],
    };
  }

  it("主が未解決で also が根 R-1 の 1 件なら、根の period が決まっているので D:ancestor で閉じ、D:default を作らない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_WITH_UNRESOLVED),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionClosing(UNRESOLVED_ID, ["OI-extra"])),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // 答えの要件 R:A:Q1-1 は period を開く（門は集計を含む＝既定がある）
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 既定を作らず、系統の祖先（also の要件 R-1）を指す D:ancestor で閉じる
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${CHILD_PERIOD_ISSUE}`)).toBe(false);
    expect(result.closedByDefault).toEqual([]);
    expect(result.plan.open_issues.find((issue) => issue.id === CHILD_PERIOD_ISSUE)?.resolution).toEqual({
      decision_id: `D:ancestor:${CHILD_PERIOD_ISSUE}`,
      reason: ancestorDecisionReason("R-1", "period"),
    });
    expect(result.closedByAncestor).toEqual([
      { issueId: CHILD_PERIOD_ISSUE, facetId: "period", ancestorRequirementId: "R-1" },
    ]);
    // 系統の行：答えの親が also の要件 R-1（主の事項は要件を持たない）
    expect(
      result.catalogTrace?.lineage.find((row) => row.requirementId === "R:A:Q1-1")?.parentRequirementId,
    ).toBe("R-1");
  });

  it("also から親を取った答えの子孫で、根 R-1 に行がある観点を B-1 が深さ 2 で引き継ぎ、unresolved を増やさない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_WITH_UNRESOLVED),
      structured(REVERSE_CHECK_OUTPUT),
      // 初回 P3：根 R-1 の洗い出しの事項（also の対象）
      structured(SURFACE_OUTPUT),
      // 1 往復目 P4：主が未解決・also が R-1 の洗い出しの事項
      structured(questionClosing(UNRESOLVED_ID, ["OI-extra"])),
      // 1 往復目の差分 P3：増えた要件 R:A:Q1-1 に新しい曖昧さは無い
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目 P4：X（R:A:Q1-1）の上の目録の事項（critical な aggregation）
      structured(questionClosing("OI:catalog:R:A:Q1-1:aggregation", [])),
      // 2 往復目の差分 P3
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      // 根 R-1 は period を開く（1 往復目に既定で閉じ、行が残る）・R-2 は指定済み
      ...catalogUnspecifiedFor({ "R-1": ["period"] }, ["R-1", "R-2"]),
      // 答え X の要件 R:A:Q1-1 は aggregation（critical）を開き、period は「当てはまらない」
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0),
      // 2 往復目の答え D の要件 R:A:Q2-1 は period を開く
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["period"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // B-1 が深さ 2（根 R-1 の既定の値）で period を引き継ぐ
    expect(result.catalogTrace?.catalog.find(
      (row) => row.requirementId === "R:A:Q2-1" && row.facetId === "period",
    )?.inheritDepth).toBe(2);
    expect(result.diffReviews[1]?.inherit.facets).toContainEqual({ kind: "c", facetId: "period", count: 1 });
    expect(result.diffReviews[1]?.inherit.ancestorInherited).toBe(1);
    // unresolved の multiple・missing・mismatch は増えない
    for (const count of result.diffReviews[1]?.inherit.unresolved ?? []) expect(count.count).toBe(0);
    // 引き継いだので、2 往復目の period は既定でも問いでも閉じない
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${GRANDCHILD_PERIOD_ISSUE}`)).toBe(false);
  });

  it("also が 2 つの要件にまたがるなら、今までどおり D:default で閉じる（対照）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_WITH_UNRESOLVED),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_TWO_REQUIREMENTS),
      structured(questionClosing(UNRESOLVED_ID, ["OI-a", "OI-b"])),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.closedByDefault).toEqual([
      { issueId: CHILD_PERIOD_ISSUE, facetId: "period", value: "期間の条件を足さない" },
    ]);
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${CHILD_PERIOD_ISSUE}`)).toBe(true);
    expect(result.closedByAncestor).toBeUndefined();
  });

  it("also が無ければ、今までどおり D:default で閉じる（対照）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_WITH_UNRESOLVED),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionClosing(UNRESOLVED_ID, [])),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.closedByDefault).toEqual([
      { issueId: CHILD_PERIOD_ISSUE, facetId: "period", value: "期間の条件を足さない" },
    ]);
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${CHILD_PERIOD_ISSUE}`)).toBe(true);
    expect(result.closedByAncestor).toBeUndefined();
    expect(result.catalogTrace?.lineage.find((row) => row.requirementId === "R:A:Q1-1")?.parentRequirementId).toBeNull();
  });

  it("主が要件を持ち、also が別の要件なら、今までどおり主の要件を親にする（要求の列・記録・trace の SHA を固定）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_TWO_REQUIREMENTS),
      structured(questionClosing("OI-a", ["OI-b"])),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const measured = await measureByteEquality({ recording, judge });
    expect(measured.kind).toBe("confirmed");
    // 主の要件 R-1 を親にする（also の R-2 ではない）
    expect(measured.lineage.find((row) => row.answerId === "A:Q1-1")?.parent).toBe("R-1");
    // 修正前（30e9099）の要求の列（種別つき）と記録・CLI の書き出しの SHA-256
    expect(measured.calls.map((call) => call.kind)).toEqual([
      "llm",
      "llm",
      "judge",
      "llm",
      "llm",
      "judge",
      "llm",
      "judge",
    ]);
    expect(measured.calls.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "8902a064e45f9b22f7270b2cbb7383c7e648ede17c9244bbb612907a656d372c",
      "89db1ea8fd787847bbd71f2537d90442729de0b6cb37e414a2dfe1fc6044477b",
      "3c971b1473a34d19cd3c9f15998396191b51d9e9859b605b5dc0515b435c8a95",
      "36691ace06d26852b353af2656aaa1cf3b77c58e1c51ac8157c3291dec9e2133",
    ]);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(measured.callsWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "8902a064e45f9b22f7270b2cbb7383c7e648ede17c9244bbb612907a656d372c",
      "89db1ea8fd787847bbd71f2537d90442729de0b6cb37e414a2dfe1fc6044477b",
      "801926bf5df95e25200022b4a3ede8e99394533df515d75b90aa27c29b2e9988",
      "36691ace06d26852b353af2656aaa1cf3b77c58e1c51ac8157c3291dec9e2133",
    ]);
    expect(measured.record).toBe("0b684a3a78fc8b5e3b67c653227fc3bbd9cedd6cd104037eaf033181dc23babb");
    expect(measured.trace).toBe("74f92f99e38ce276bf8b8bf70d4ac67c109dc034cb79f8dd3e4d46d7e16bfd9b");
  });
});

// ── Issue #1043：系統の答えで重大な観点を閉じる ─────────────────────────────────
describe("系統の答えで重大な観点を閉じる（Issue #1043）", () => {
  const ROOT_COUNTED_ISSUE = "OI:catalog:R-1:counted-state";
  const CHILD_AGGREGATION_ISSUE = "OI:catalog:R:A:Q1-1:aggregation";
  const COUNTED_ISSUE = "OI:catalog:R:A:Q2-1:counted-state";
  const SURFACE_CHILD2 = {
    ambiguities: [{ id: "OI-child2", requirementId: "R:A:Q2-1", text: "孫の別の曖昧さ", critical: true }],
    unwritable: [],
  };
  const TWO_QUESTIONS = {
    questions: [
      {
        id: "Q-1",
        openIssueId: ROOT_COUNTED_ISSUE,
        text: "どの状態を数えますか",
        choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
      {
        id: "Q-2",
        openIssueId: "OI-extra",
        text: "どうしますか",
        choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };

  it("根の観点に答え、中間が「決まっている」、次の答えの要件で目録が開くなら、問いを増やさず D:ancestor で閉じる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      // 1 往復目：R-1 の counted-state に答える
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 の aggregation に答える
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const views: PlanConfirmationView[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm(view) {
        views.push(view);
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 問いは 2 往復・2 問（counted-state は 3 往復目に聞かない）
    expect(asked).toHaveLength(2);
    expect(asked.flatMap((round) => round.questions.map((question) => question.openIssueId))).toEqual([
      ROOT_COUNTED_ISSUE,
      CHILD_AGGREGATION_ISSUE,
    ]);
    // 決定・resolved の行
    expect(result.plan.decisions.find((decision) => decision.id === `D:ancestor:${COUNTED_ISSUE}`)).toEqual({
      id: `D:ancestor:${COUNTED_ISSUE}`,
      subject: expect.any(String),
      value: ancestorDecisionValue("R:A:Q1-1"),
      reason: ancestorDecisionReason("R:A:Q1-1", "counted-state"),
    });
    expect(result.plan.open_issues.find((issue) => issue.id === COUNTED_ISSUE)?.resolution).toEqual({
      decision_id: `D:ancestor:${COUNTED_ISSUE}`,
      reason: ancestorDecisionReason("R:A:Q1-1", "counted-state"),
    });
    // closedByAncestor に answer_id が出る
    expect(result.closedByAncestor).toEqual([
      {
        issueId: COUNTED_ISSUE,
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q1-1",
        answerId: "A:Q1-1",
      },
    ]);
    // 洗い出しの文脈に決定が載る
    expect(
      result.diffInputTrace?.[1]?.surface?.context?.decisions.some(
        (decision) => decision.id === `D:ancestor:${COUNTED_ISSUE}`,
      ) ?? false,
    ).toBe(true);
    // 確認の view に祖先の閉鎖が載る（X と答えの要件が同じなので answerRequirementId は無い）
    expect(views[0]?.ancestorClosures).toEqual([
      {
        decisionId: `D:ancestor:${COUNTED_ISSUE}`,
        requirementId: "R:A:Q2-1",
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q1-1",
      },
    ]);
    // CLI の確認の本文に D:ancestor の決定の値が出る
    const lines: string[] = [];
    writeConfirmationBody((line) => lines.push(line), views[0] as PlanConfirmationView);
    expect(lines.some((line) => line.includes(ancestorDecisionValue("R:A:Q1-1")))).toBe(true);
    // CLI の記録に closed_by_ancestor の answer_id が出る
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.closed_by_ancestor).toEqual([
      {
        issue_id: COUNTED_ISSUE,
        facet_id: "counted-state",
        ancestor_requirement_id: "R:A:Q1-1",
        answer_id: "A:Q1-1",
      },
    ]);
    // 事項の流れの収支が合う（inherited_resolved に数え、closed.ancestor には数えない）
    const flowRow = result.issueFlow.find((row) => row.revision === 3);
    expect(flowRow).toBeDefined();
    expect(flowRow!.startOpen + flowRow!.opened.total - flowRow!.closed.total).toBe(
      flowRow!.endOpen.critical + flowRow!.endOpen.nonCritical,
    );
    expect(flowRow!.closed.ancestor).toBeUndefined();
    expect(flowRow!.inheritedResolved).toBe(1);
    // 目録の trace では、この規則で閉じた観点の扱いは `not-open` のまま（`inherited` にしない。Issue #1043）
    const traceRow = result.catalogTrace?.catalog.find(
      (row) => row.requirementId === "R:A:Q2-1" && row.facetId === "counted-state",
    );
    expect(traceRow).toBeDefined();
    expect(traceRow?.disposition).toBe("not-open");
    // trace の `inherited` の行数との差は、`answer_id` のある行の数と等しい（本文やること 3）
    const inheritedTraceRows =
      result.catalogTrace?.catalog.filter((row) => row.disposition === "inherited").length ?? 0;
    const answerIdRows = (record.closed_by_ancestor ?? []).filter((row) => row.answer_id !== undefined).length;
    expect(flowRow!.inheritedResolved - inheritedTraceRows).toBe(answerIdRows);
  });

  it("3 往復目の答えの後に開く形（m202g P9-r3）でも、問いを増やさず D:ancestor で閉じる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      // 1 往復目：R-1 の counted-state に答える
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 の aggregation に答える
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      // 2 往復目の差分の洗い出し：R:A:Q2-1 に別の曖昧さを開く
      structured(SURFACE_CHILD2),
      // 3 往復目：R:A:Q2-1 の別の曖昧さに答える
      structured(questionsFor("OI-child2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q3-1": ["counted-state"] }, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const views: PlanConfirmationView[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm(view) {
        views.push(view);
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 3 往復・3 問（counted-state は 4 往復目に聞かない）
    expect(asked).toHaveLength(3);
    expect(asked.flatMap((round) => round.questions.map((question) => question.openIssueId))).toEqual([
      ROOT_COUNTED_ISSUE,
      CHILD_AGGREGATION_ISSUE,
      "OI-child2",
    ]);
    // X は R:A:Q2-1、答えの要件は R:A:Q1-1（違うので answerRequirementId を持つ）
    expect(result.closedByAncestor).toEqual([
      {
        issueId: "OI:catalog:R:A:Q3-1:counted-state",
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q2-1",
        answerId: "A:Q1-1",
      },
    ]);
    expect(views[0]?.ancestorClosures).toEqual([
      {
        decisionId: "D:ancestor:OI:catalog:R:A:Q3-1:counted-state",
        requirementId: "R:A:Q3-1",
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q2-1",
        answerRequirementId: "R:A:Q1-1",
      },
    ]);
  });

  it("根を alsoCloses で閉じた形でも、孫の重大な観点を D:ancestor で閉じる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      // 1 往復目：主 OI-extra、alsoCloses で R-1 の counted-state を閉じる
      structured({
        questions: [
          {
            id: "Q-1",
            openIssueId: "OI-extra",
            alsoCloses: [ROOT_COUNTED_ISSUE],
            text: "どうしますか",
            choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
            recommended: { choiceId: "c1", reason: "依頼に沿う" },
            allowFreeText: true,
          },
        ],
      }),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 の aggregation に答える
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.closedByAncestor).toEqual([
      {
        issueId: COUNTED_ISSUE,
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q1-1",
        answerId: "A:Q1-1",
      },
    ]);
  });

  it("(a) で引き継いだ行の上でも、孫の重大な観点を D:ancestor で閉じる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      // 1 往復目：R-1 の counted-state に答える
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 の aggregation に答える
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_CHILD2),
      // 3 往復目：R:A:Q2-1 の別の曖昧さに答える
      structured(questionsFor("OI-child2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      // R:A:Q1-1 は counted-state を開き、B-1 が (a) で R-1 から引き継ぐ。aggregation は開く
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["counted-state", "aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q3-1": ["counted-state"] }, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // R:A:Q1-1 の counted-state は (a) で引き継いでいる
    expect(result.diffReviews[0]?.inherit.facets).toContainEqual({ kind: "a", facetId: "counted-state", count: 1 });
    // 孫 R:A:Q3-1 の counted-state は、R:A:Q1-1 の (a) の行（答え A:Q1-1）を根拠に D:ancestor で閉じる
    expect(result.closedByAncestor).toEqual([
      {
        issueId: "OI:catalog:R:A:Q3-1:counted-state",
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q2-1",
        answerId: "A:Q1-1",
      },
    ]);
  });

  it("答えの (b) で引き継いだ行の上でも、孫の重大な観点を D:ancestor で閉じる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      // 1 往復目：R-1 の counted-state と OI-extra に答える（A:Q1-1・A:Q1-2）
      structured(TWO_QUESTIONS),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-2 の aggregation に答える
      structured(questionsFor("OI:catalog:R:A:Q1-2:aggregation")),
      structured(SURFACE_CHILD2),
      // 3 往復目：R:A:Q2-1 の別の曖昧さに答える
      structured(questionsFor("OI-child2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      // R:A:Q1-1 はすべて「決まっている」
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      // R:A:Q1-2 は counted-state（B-1 が (b) で R-1 から引き継ぐ）と aggregation（開く）
      ...catalogUnspecifiedFor({ "R:A:Q1-2": ["counted-state", "aggregation"] }, ["R:A:Q1-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q3-1": ["counted-state"] }, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q1-2", "A:Q2-1", "A:Q3-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // R:A:Q1-2 の counted-state は (b) で引き継いでいる
    expect(result.diffReviews[0]?.inherit.facets).toContainEqual({ kind: "b", facetId: "counted-state", count: 1 });
    // 孫 R:A:Q3-1 の counted-state は、R:A:Q1-2 の (b) の行（答え A:Q1-1）を根拠に D:ancestor で閉じる
    expect(result.closedByAncestor).toEqual([
      {
        issueId: "OI:catalog:R:A:Q3-1:counted-state",
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q2-1",
        answerId: "A:Q1-1",
      },
    ]);
  });

  it("依頼文の (b) で引き継いだ行の上では閉じない（今までどおり開く）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      // 1 往復目：R-1 の counted-state を依頼文で閉じ、OI-extra に答える
      structured({
        questions: [
          {
            id: "Q-1",
            openIssueId: "OI-extra",
            text: "どうしますか",
            choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
            recommended: { choiceId: "c1", reason: "依頼に沿う" },
            allowFreeText: true,
          },
        ],
        closedBySource: [{ issueId: ROOT_COUNTED_ISSUE, quote: "タスクを記録する", value: "記録する内容を 1 行にする" }],
      }),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 の aggregation に答える
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_CHILD2),
      // 3 往復目：R:A:Q2-1 の別の曖昧さに答える
      structured(questionsFor("OI-child2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      // R:A:Q1-1 は counted-state（B-1 が依頼文の (b) で R-1 から引き継ぐ）と aggregation（開く）
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["counted-state", "aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q3-1": ["counted-state"] }, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    // 閉じないので、3 往復目の後に counted-state が開いたまま残り、往復の上限で確定できない
    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.closedByAncestor).toBeUndefined();
    expect(
      result.unfinished?.decisions.some((decision) => decision.id === "D:ancestor:OI:catalog:R:A:Q3-1:counted-state") ??
        false,
    ).toBe(false);
    expect(result.openIssues.some((issue) => issue.id === "OI:catalog:R:A:Q3-1:counted-state")).toBe(true);
  });

  it("閉じた要件の子で同じ観点が開いたら、(d) で引き継ぎ、unresolved を増やさない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      // 1 往復目：R-1 の counted-state に答える
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 の aggregation に答える
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      // 2 往復目の差分の洗い出し：R:A:Q2-1 に別の曖昧さを開く
      structured(SURFACE_CHILD2),
      // 3 往復目：R:A:Q2-1 の別の曖昧さに答える
      structured(questionsFor("OI-child2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      // 2 往復目：R:A:Q2-1 の counted-state は新しい規則で D:ancestor で閉じる
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      // 3 往復目：子 R:A:Q3-1 が同じ counted-state を開く → B-1 が (d) で引き継ぐ
      ...catalogUnspecifiedFor({ "R:A:Q3-1": ["counted-state"] }, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 2 往復目で R:A:Q2-1 の counted-state を D:ancestor で閉じる
    expect(result.closedByAncestor).toEqual([
      {
        issueId: COUNTED_ISSUE,
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q1-1",
        answerId: "A:Q1-1",
      },
    ]);
    // 3 往復目：子 R:A:Q3-1 の counted-state は (d) で引き継ぐ（新しい規則は働かない）
    expect(result.diffReviews[2]?.inherit.facets).toContainEqual({ kind: "d", facetId: "counted-state", count: 1 });
    for (const count of result.diffReviews[2]?.inherit.unresolved ?? []) expect(count.count).toBe(0);
    expect(result.closedByAncestor).toHaveLength(1);
  });

  it("この規則で閉じた行は「答えではない」を持ち、孫の (d) に写る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_CHILD2),
      structured(questionsFor("OI-child2")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q3-1": ["counted-state"] }, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const spy = vi.spyOn(catalogModule, "inheritedFacetAnswerOf");
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    const calls = spy.mock.calls.map((call) => call[0] as Parameters<typeof catalogModule.inheritedFacetAnswerOf>[0]);
    spy.mockRestore();
    expect(result.kind).toBe("confirmed");
    // 孫の (d) の引き継ぎの入力（それまでの表）で、この規則で閉じた行の answerId が null（答えではない）
    const grandchild = calls.find((input) => input.facet.sourceIssueId === COUNTED_ISSUE);
    expect(grandchild).toBeDefined();
    expect(grandchild?.previous.find((row) => row.issueId === COUNTED_ISSUE)?.answerId).toBeNull();
  });

  it("閉じた往復の見せた ID では、その事項が decisions だけに入る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    const shown = result.diffInputTrace?.[1]?.surface?.shownIssueIds;
    expect(shown?.decisions).toContain(COUNTED_ISSUE);
    expect(shown?.catalog).not.toContain(COUNTED_ISSUE);
    expect(shown?.defaults).not.toContain(COUNTED_ISSUE);
    expect(shown?.inherited).not.toContain(COUNTED_ISSUE);
    expect(shown?.existing ?? []).not.toContain(COUNTED_ISSUE);
  });

  it("閉じるはずの往復で洗い出しが止まった走りでは、closed_by_ancestor に answer_id の行が出ない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      // 2 往復目の差分の洗い出しが形で止まる（2 回とも形に落ちる）
      structured({}),
      structured({}),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("stopped");
    expect(result.closedByAncestor).toBeUndefined();
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.closed_by_ancestor).toBeUndefined();
  });

  it("閉じた往復で洗い出しが contradicts-answer を返したら、その事項が開いて問いになる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      // 2 往復目の差分の洗い出し：閉じた要件に contradicts-answer の曖昧さを返す
      structured({
        ambiguities: [
          {
            id: "OI-contra",
            requirementId: "R:A:Q2-1",
            text: "前の答えと食い違う",
            critical: true,
            relation: "contradicts-answer",
            answerId: "A:Q1-1",
          },
        ],
        unwritable: [],
      }),
      // 3 往復目：その事項に答える
      structured(questionsFor("OI-contra")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 閉じた要件の counted-state は D:ancestor で閉じ、contradicts-answer の事項は開いて問いになる
    expect(result.closedByAncestor).toEqual([
      {
        issueId: COUNTED_ISSUE,
        facetId: "counted-state",
        ancestorRequirementId: "R:A:Q1-1",
        answerId: "A:Q1-1",
      },
    ]);
    expect(asked[2]?.questions.map((question) => question.openIssueId)).toEqual(["OI-contra"]);
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-contra")?.status).toBe("resolved");
  });

  it("祖先が依頼文の要件だけ（m202d P1-r1・d2 P4-r3 の形）なら閉じない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 が開いた aggregation に答える
      structured(questionsFor("OI:catalog:R:A:Q1-1:aggregation")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 祖先が依頼文の要件 R-1 だけなので、R:A:Q1-1 の aggregation は閉じずに問いになる
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual([
      "OI:catalog:R:A:Q1-1:aggregation",
    ]);
    expect(result.closedByAncestor).toBeUndefined();
  });

  it("間が「判定不明」なら閉じない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      // 3 往復目：判定不明で閉じなかった counted-state に答える
      structured(questionsFor(COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      // 中間 R:A:Q1-1 の counted-state を「判定不明」にする（applies が 0〜1 の外）
      [catalogAppliesQuestionName("R:A:Q1-1", "counted-state")]: noul(2),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 判定不明で止まるので、counted-state は閉じずに 3 往復目に問いになる
    expect(asked[2]?.questions.map((question) => question.openIssueId)).toEqual([COUNTED_ISSUE]);
    expect(result.closedByAncestor).toBeUndefined();
  });

  it("答えが 2 つの要件を閉じたら閉じない", async () => {
    const surfaceTwo = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "数をどう出すか", critical: true },
        { id: "OI-b", requirementId: "R-2", text: "丸め方をどうするか", critical: true },
      ],
      unwritable: [],
    };
    const oneQuestionTwo = {
      questions: [
        {
          id: "Q-1",
          openIssueId: "OI-a",
          alsoCloses: ["OI-b"],
          text: "まとめて数えますか",
          choices: [{ id: "c1", text: "件数" }, { id: "c2", text: "合計" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surfaceTwo),
      structured(oneQuestionTwo),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 が開いた counted-state に答える
      structured(questionsFor("OI:catalog:R:A:Q1-1:counted-state")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["counted-state"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 2 つの要件を閉じたので、新しい規則は働かず、counted-state は問いになる
    expect(asked[1]?.questions.map((question) => question.openIssueId)).toEqual([
      "OI:catalog:R:A:Q1-1:counted-state",
    ]);
    expect(result.closedByAncestor).toBeUndefined();
  });

  it("主の事項が contradicts-answer なら閉じない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_COUNTED_ISSUE)),
      // 1 往復目の差分の洗い出し：R:A:Q1-1 に contradicts-answer の曖昧さを開く
      structured({
        ambiguities: [
          {
            id: "OI-contra",
            requirementId: "R:A:Q1-1",
            text: "前の答えと食い違う",
            critical: true,
            relation: "contradicts-answer",
            answerId: "A:Q1-1",
          },
        ],
        unwritable: [],
      }),
      // 2 往復目：その事項に答える
      structured(questionsFor("OI-contra")),
      structured(SURFACE_OUTPUT_CLEAR),
      // 3 往復目：閉じなかった counted-state に答える
      structured(questionsFor(COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 主の事項が contradicts-answer なので、counted-state は閉じずに 3 往復目に問いになる
    expect(asked[2]?.questions.map((question) => question.openIssueId)).toEqual([COUNTED_ISSUE]);
    expect(result.closedByAncestor).toBeUndefined();
  });

  it("上の行が依頼文で閉じたなら閉じない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      // 1 往復目：R-1 の counted-state を依頼文で閉じ、OI-extra に答える
      structured({
        questions: [
          {
            id: "Q-1",
            openIssueId: "OI-extra",
            text: "どうしますか",
            choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
            recommended: { choiceId: "c1", reason: "依頼に沿う" },
            allowFreeText: true,
          },
        ],
        closedBySource: [{ issueId: ROOT_COUNTED_ISSUE, quote: "タスクを記録する", value: "記録する内容を 1 行にする" }],
      }),
      structured(SURFACE_OUTPUT_CLEAR),
      // 2 往復目：R:A:Q1-1 の aggregation に答える
      structured(questionsFor(CHILD_AGGREGATION_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
      // 3 往復目：閉じなかった counted-state に答える
      structured(questionsFor(COUNTED_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["aggregation"] }, ["R:A:Q1-1"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["counted-state"] }, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const responder: PlanResponder = {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 上の行が依頼文で閉じているので、counted-state は閉じずに 3 往復目に問いになる
    expect(asked[2]?.questions.map((question) => question.openIssueId)).toEqual([COUNTED_ISSUE]);
    expect(result.closedByAncestor).toBeUndefined();
  });

  it("上の行が開いているなら閉じない", async () => {
    const twoQuestions = {
      questions: [
        {
          id: "Q-1",
          openIssueId: ROOT_COUNTED_ISSUE,
          text: "どの状態を数えますか",
          choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
        {
          id: "Q-2",
          openIssueId: "OI-extra",
          text: "どうしますか",
          choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const round2Questions = {
      questions: [
        {
          id: "Q-1",
          openIssueId: ROOT_COUNTED_ISSUE,
          text: "どの状態を数えますか",
          choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
        {
          id: "Q-2",
          openIssueId: "OI:catalog:R:A:Q1-2:aggregation",
          text: "どう数えますか",
          choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const round3Questions = {
      questions: [
        {
          id: "Q-1",
          openIssueId: ROOT_COUNTED_ISSUE,
          text: "どの状態を数えますか",
          choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
        {
          id: "Q-2",
          openIssueId: "OI:catalog:R:A:Q2-2:counted-state",
          text: "どの状態を数えますか",
          choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(twoQuestions),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(round2Questions),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(round3Questions),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...catalogUnspecifiedFor({ "R:A:Q1-2": ["aggregation"] }, ["R:A:Q1-2"]),
      ...catalogUnspecifiedFor({ "R:A:Q2-2": ["counted-state"] }, ["R:A:Q2-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1", "R:A:Q3-2"]),
      ...coverAnswersFor(["A:Q1-2", "A:Q2-2", "A:Q3-1", "A:Q3-2"]),
    });
    let round = 0;
    const responder: PlanResponder = {
      async answer(request) {
        round += 1;
        if (round === 1 || round === 2) {
          // 1 問目（ROOT_COUNTED_ISSUE）は断られる選択肢、2 問目は c1
          return {
            kind: "answers",
            answers: [
              {
                id: "A-1",
                questionId: request.questions[0]?.id ?? "",
                revision: request.questions[0]?.revision ?? 1,
                choiceId: "cX",
              },
              answerTo(request.questions[1]),
            ],
          };
        }
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 上の行（R-1 の counted-state）が開いたままなので、counted-state は閉じない
    expect(result.closedByAncestor).toBeUndefined();
    expect(result.plan.decisions.some((decision) => decision.id === "D:ancestor:OI:catalog:R:A:Q2-2:counted-state")).toBe(
      false,
    );
  });
});

// ── Issue #1047：受理した「書けない」の申告の部分 ID と代わりの案の ID を、コードで一意にする ──────────

/** 受理した申告の 1 対 1 の対応（部分・代わりの案・了承除外・受理した控え）を確かめる（Issue #1047） */
function expectAcceptedUnwritableOneToOne(
  result: PlanResult,
  expected: readonly { readonly partId: string; readonly alternativeId: string }[],
): void {
  expect(result.kind).toBe("confirmed");
  if (result.kind !== "confirmed") return;
  expect(
    result.plan.accepted_unwritable.map((entry) => ({
      partId: entry.part_id,
      alternativeId: entry.alternative_id,
    })),
  ).toEqual(expected);
  const parts = result.plan.requirements.flatMap((requirement) =>
    requirement.parts
      .filter((part) => part.disposition === "accepted_removal")
      .map((part) => part.id),
  );
  expect(parts).toEqual(expected.map((entry) => entry.partId));
  const requirementIds = result.plan.requirements.map((requirement) => requirement.id);
  expect(requirementIds.filter((id) => expected.some((entry) => entry.alternativeId === id))).toEqual(
    expected.map((entry) => entry.alternativeId),
  );
  const traceRows = result.diffInputTrace ?? [];
  const last = traceRows[traceRows.length - 1];
  expect(last).toBeDefined();
  const snapshots = last?.recheck.snapshots ?? [];
  expect(
    snapshots.map((snapshot) => ({
      partId: snapshot.partId,
      alternativeId: snapshot.alternativeId,
    })),
  ).toEqual(expected);
}

describe("受理した「書けない」の申告の部分 ID と代わりの案の ID を、コードで一意にする（Issue #1047）", () => {
  it("ID が重ならない走り（初回と差分の双方で申告が 1 件ずつ受理される）は、要求の列・結果・記録・CLI の書き出し・確定した仕様の SHA-256 が 35fedb2 とバイト列で同じ", async () => {
    const initialClaim = {
      id: "U-0",
      requirementId: "R-1",
      part: "初回の部分",
      constraintIds: ["記録"],
      reason: "理由",
      alternative: "代案",
    };
    const diffClaim = {
      id: "U-9",
      requirementId: "R:A:Q1-1",
      part: "差分の部分",
      constraintIds: ["記録"],
      reason: "理由",
      alternative: "代案",
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }], unwritable: [initialClaim] }),
      structured(questionsFor("OI-1")),
      structured({ ambiguities: [], unwritable: [diffClaim] }),
    ]);
    const innerJudge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });
    // 生成（llm）と判定（judge）の要求を、種別付きで 1 つの列に呼び出し順で積む（Issue #1016 の 8 と同じ）
    const calls: { kind: "llm" | "judge"; request: unknown }[] = [];
    const innerClient = recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callWithTools(request);
      },
    };
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        calls.push({ kind: "judge", request });
        return innerJudge.judge(request);
      },
    };

    const result = await runPlan(makePlanInput(client, judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 初回と差分で、それぞれ別の ID の申告が 1 件ずつ受理された（規則が 1 度も働かない走り）
    expect(
      result.plan.accepted_unwritable.map((entry) => ({ partId: entry.part_id, alternativeId: entry.alternative_id })),
    ).toEqual([
      { partId: "P:U-0", alternativeId: "R:alt:U-0" },
      { partId: "P:U-9", alternativeId: "R:alt:U-9" },
    ]);
    const ordered = await Promise.all(
      calls.map(async (call) => ({ kind: call.kind, sha: await sha256Hex(JSON.stringify([call.kind, call.request])) })),
    );
    const orderedWithoutFacetId = await Promise.all(
      calls.map(async (call) => ({
        kind: call.kind,
        sha: await sha256Hex(JSON.stringify([call.kind, stripDiffFacetId(call.request)])),
      })),
    );
    const record = buildPlanCliRecord({ result, transcript: createPlanTranscript(), budgetUsd: 10, planId: "plan-1" });
    const surfaceCheckRecord = buildSurfaceCheckDiagnostic({ result, planId: "plan-1" });
    const diffInputTrace = buildDiffInputTraceDiagnostic({ result, planId: "plan-1" });
    const catalogTrace = buildCatalogTraceDiagnostic({ result, planId: "plan-1" });
    expect(ordered.map((call) => call.kind)).toEqual([
      "llm",
      "llm",
      "judge",
      "llm",
      "judge",
      "judge",
      "llm",
      "judge",
      "llm",
      "judge",
      "judge",
      "judge",
    ]);
    expect(ordered.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "4eae7a58cb906d2aaf796c5fcc439052a1fc903359dbec772777b2715018dcfc",
      "3a83ee3a5e089f5700ee0dcfbcd3d7f414389267f89441581c6ced9976bafa10",
      "ee06509d7ea099d80f83221cc0aa252df01279cfb1e4a15bdae68356a9622dc1",
      "7547d5bb6cf12e1dc9733aeb99dbb27abbc90337a03a9ccbd4d37cbec8041224",
      "8075f055409f7f328d051aea48a2c25f736a3b27cf662d49fe8892292998dbf4",
      "5bf4a6fb75a5709c4035f9ffe644f1ca4816a79bf336db61c002026890d89886",
      "2a1d6d62a9783703597bf02f406b8014e4a0a9c163d0e694c39907d862403002",
      "e5d257b815c07fe70af8cf944a8f3f9476e7f2ac1f4429c55acd67cda64a4ea1",
    ]);
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(orderedWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "4eae7a58cb906d2aaf796c5fcc439052a1fc903359dbec772777b2715018dcfc",
      "3a83ee3a5e089f5700ee0dcfbcd3d7f414389267f89441581c6ced9976bafa10",
      "ee06509d7ea099d80f83221cc0aa252df01279cfb1e4a15bdae68356a9622dc1",
      "7547d5bb6cf12e1dc9733aeb99dbb27abbc90337a03a9ccbd4d37cbec8041224",
      "7e4398269b69ef2ee5386068971d654bc1c039f9286468e3296318ee8b6febdd",
      "5bf4a6fb75a5709c4035f9ffe644f1ca4816a79bf336db61c002026890d89886",
      "2a1d6d62a9783703597bf02f406b8014e4a0a9c163d0e694c39907d862403002",
      "e5d257b815c07fe70af8cf944a8f3f9476e7f2ac1f4429c55acd67cda64a4ea1",
    ]);
    expect(await sha256Hex(JSON.stringify(result))).toBe("82648dc701c1527ef69af35c348dfbb79b44b9c31b4bb8ef6e428e59ead4d22d");
    expect(await sha256Hex(JSON.stringify(record))).toBe("c8a6e655c653add1d9bd6743a72e45be5bd722dfd42cc96234a8bb91058d0b24");
    expect(await sha256Hex(JSON.stringify(surfaceCheckRecord))).toBe(
      "ec20c7b972a55796ce4e844e0e36c0c2f8f60254c29773fdefe8937039dec9d3",
    );
    expect(await sha256Hex(JSON.stringify(diffInputTrace))).toBe("a76d494330bd186ddaddee489e779bc55d2e468b126a7f961fda743583c663aa");
    expect(await sha256Hex(JSON.stringify(catalogTrace))).toBe("e23853e00937c809c4d9e69ddec4041dac02c767790711cd9ea232db27d03a49");
    expect(result.plan.confirmation.sha256).toBe("ea5ff2c1b3edb9b0f92bdea18fb2d881d32ca05427e2cf67dfffec09630fb696");
    expect(result.plan.confirmation.sha256).toBe(await planDigest(result.plan));
  });

  /** 初回と差分で申告が 1 件ずつ受理される走り（ID は同じ）の台本 */
  function recordingSameIdAcrossRounds(): ReturnType<typeof createRecordingClient> {
    const initialClaim = {
      id: "U-2",
      requirementId: "R-1",
      part: "初回の部分",
      constraintIds: ["記録"],
      reason: "理由",
      alternative: "代案",
    };
    const diffClaim = {
      id: "U-2",
      requirementId: "R:A:Q1-1",
      part: "差分の部分",
      constraintIds: ["記録"],
      reason: "理由",
      alternative: "代案",
    };
    return createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }], unwritable: [initialClaim] }),
      structured(questionsFor("OI-1")),
      structured({ ambiguities: [{ id: "OI-diff", requirementId: "R:A:Q1-1", text: "差分の曖昧", critical: true }], unwritable: [diffClaim] }),
      structured(questionsFor("OI-diff")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
  }

  it("ID の組を決める純粋な関数：未使用ならそのまま・片方でも使用済みなら両方に #2・#2 の片方だけが使用済みでも #3 へ進む", () => {
    const empty = { claimId: "U-2", usedPartIds: new Set<string>(), usedRequirementIds: new Set<string>() };
    expect(acceptedUnwritableIdsOf(empty)).toEqual({ partId: "P:U-2", alternativeId: "R:alt:U-2" });
    // 関係の無い使用済みの ID は影響しない
    expect(
      acceptedUnwritableIdsOf({
        ...empty,
        usedPartIds: new Set(["P:U-3"]),
        usedRequirementIds: new Set(["R:alt:U-3"]),
      }),
    ).toEqual({ partId: "P:U-2", alternativeId: "R:alt:U-2" });
    // 部分だけ・要件だけ・両方が使用済みの 3 つの形でも、両方に #2 が付く
    for (const used of [
      { usedPartIds: new Set(["P:U-2"]), usedRequirementIds: new Set<string>() },
      { usedPartIds: new Set<string>(), usedRequirementIds: new Set(["R:alt:U-2"]) },
      { usedPartIds: new Set(["P:U-2"]), usedRequirementIds: new Set(["R:alt:U-2"]) },
    ]) {
      expect(acceptedUnwritableIdsOf({ claimId: "U-2", ...used })).toEqual({
        partId: "P:U-2#2",
        alternativeId: "R:alt:U-2#2",
      });
    }
    // #2 の片方だけが使用済みでも、両方が未使用になる最小の番号（#3）へ進む
    expect(
      acceptedUnwritableIdsOf({
        claimId: "U-2",
        usedPartIds: new Set(["P:U-2", "P:U-2#2"]),
        usedRequirementIds: new Set(["R:alt:U-2"]),
      }),
    ).toEqual({ partId: "P:U-2#3", alternativeId: "R:alt:U-2#3" });
    expect(
      acceptedUnwritableIdsOf({
        claimId: "U-2",
        usedPartIds: new Set(["P:U-2"]),
        usedRequirementIds: new Set(["R:alt:U-2", "R:alt:U-2#2"]),
      }),
    ).toEqual({ partId: "P:U-2#3", alternativeId: "R:alt:U-2#3" });
    // コードが付けた番号つきの ID と同じ字面を、後の往復の申告が返しても重ならない
    expect(
      acceptedUnwritableIdsOf({
        claimId: "U-2#2",
        usedPartIds: new Set(["P:U-2", "P:U-2#2"]),
        usedRequirementIds: new Set(["R:alt:U-2", "R:alt:U-2#2"]),
      }),
    ).toEqual({ partId: "P:U-2#2#2", alternativeId: "R:alt:U-2#2#2" });
  });

  it("初回と差分の申告が同じ ID でも、コードが決めた別の ID で確定し、部分・代わりの案・了承除外・控えが 1 対 1 で対応する", async () => {
    const recording = recordingSameIdAcrossRounds();
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expectAcceptedUnwritableOneToOne(result, [
      { partId: "P:U-2", alternativeId: "R:alt:U-2" },
      { partId: "P:U-2#2", alternativeId: "R:alt:U-2#2" },
    ]);
    if (result.kind !== "confirmed") return;
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("1 つの応答の中で 2 件が同じ ID（別々の要件）でも、コードが決めた別の ID で確定し、4 か所が 1 対 1 で対応する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({
        ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }],
        unwritable: [
          { id: "U-2", requirementId: "R-1", part: "部分 A", constraintIds: ["記録"], reason: "理由 A", alternative: "代案 A" },
          { id: "U-2", requirementId: "R-2", part: "部分 B", constraintIds: ["記録"], reason: "理由 B", alternative: "代案 B" },
        ],
      }),
      structured(questionsFor("OI-1")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceTriageQuestionName(1)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
      [surfaceSupportQuestionName(1)]: choice("supports", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expectAcceptedUnwritableOneToOne(result, [
      { partId: "P:U-2", alternativeId: "R:alt:U-2" },
      { partId: "P:U-2#2", alternativeId: "R:alt:U-2#2" },
    ]);
    if (result.kind !== "confirmed") return;
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("1 つの応答の中で 2 件が同じ ID（同じ要件の別の部分）でも、コードが決めた別の ID で確定し、4 か所が 1 対 1 で対応する", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({
        ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }],
        unwritable: [
          { id: "U-2", requirementId: "R-1", part: "部分 A", constraintIds: ["記録"], reason: "理由 A", alternative: "代案 A" },
          { id: "U-2", requirementId: "R-1", part: "部分 B", constraintIds: ["記録"], reason: "理由 B", alternative: "代案 B" },
        ],
      }),
      structured(questionsFor("OI-1")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceTriageQuestionName(1)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
      [surfaceSupportQuestionName(1)]: choice("supports", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expectAcceptedUnwritableOneToOne(result, [
      { partId: "P:U-2", alternativeId: "R:alt:U-2" },
      { partId: "P:U-2#2", alternativeId: "R:alt:U-2#2" },
    ]);
    if (result.kind !== "confirmed") return;
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("ID が重なった走りで、さらに後の往復に受理した 2 件を字句どおり出し直すと、2 件とも重複として除かれ、件数は増えず confirmed", async () => {
    const initialClaim = {
      id: "U-2",
      requirementId: "R-1",
      part: "初回の部分",
      constraintIds: ["記録"],
      reason: "理由",
      alternative: "代案",
    };
    const diffClaim = {
      id: "U-2",
      requirementId: "R:A:Q1-1",
      part: "差分の部分",
      constraintIds: ["記録"],
      reason: "理由",
      alternative: "代案",
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }], unwritable: [initialClaim] }),
      structured(questionsFor("OI-1")),
      structured({ ambiguities: [{ id: "OI-diff", requirementId: "R:A:Q1-1", text: "差分の曖昧", critical: true }], unwritable: [diffClaim] }),
      structured(questionsFor("OI-diff")),
      // 2 往復目の差分の対象は R:A:Q2-1。2 件とも対象外の要件を指すまま、字句どおり出し直す
      structured({ ambiguities: [], unwritable: [initialClaim, diffClaim] }),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1", "R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });

    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));

    expectAcceptedUnwritableOneToOne(result, [
      { partId: "P:U-2", alternativeId: "R:alt:U-2" },
      { partId: "P:U-2#2", alternativeId: "R:alt:U-2#2" },
    ]);
    if (result.kind !== "confirmed") return;
    expect(result.diffReviews).toHaveLength(2);
    expect(result.diffReviews[1]?.outOfScope).toEqual(
      diffOutOfScope({
        claims: 2,
        deduped: 2,
        kinds: { source: { claims: 1 }, "previous-answer": { claims: 1 } },
        dedupedIndexes: [0, 1],
      }),
    );
    expect(result.plan.accepted_unwritable).toHaveLength(2);
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });
});

// ── Issue #1049：判定の主が落ちて切り替わった理由と、読めない応答の種類を残す ────────────────

/** 申告（書けない）1 件を持つ P3 の応答（制約 ID は文書に実在する） */
const SURFACE_ONE_UNWRITABLE_1049 = {
  ambiguities: [],
  unwritable: [
    { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
  ],
};

/** P1/P2 と表面の応答を組んだ台本（表面の応答を差し替えて使う） */
function recordingOfRequirementsAndSurface(surface: unknown): ReturnType<typeof createRecordingClient> {
  return createRecordingClient([
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(surface),
  ]);
}

/** 偽の LLM の判定（名乗りは llm。答えた adapter も llm にする） */
function fakeLlmJudge(answers: Readonly<Record<string, JudgeAnswer>>): Judge {
  const inner = createFakeJudge(answers, { model: "fake-llm" });
  return {
    source: "llm",
    async judge(request: JudgeRequest): Promise<JudgeResponse> {
      const response = await inner.judge(request);
      return { ...response, answeredBy: "llm" };
    },
  };
}

/** 主（偽の Jev）と落とし先（偽の LLM）を合成した判定の口 */
function judgeWithFallback(primary: Judge, fallback: Judge): Judge {
  return { judge: primary.judge, primary, fallback };
}

/**
 * 決めた条件の問いでだけ例外を返す主（偽の Jev）。ほかの問いは `base` が答える（答えた adapter は jev にする）。
 * 例外を投げた回数も数える。
 */
function throwingPrimary(
  shouldThrow: (request: JudgeRequest) => boolean,
  makeError: () => Error,
  base: Judge,
): { readonly judge: Judge; readonly thrown: () => number } {
  let thrown = 0;
  return {
    thrown: () => thrown,
    judge: {
      source: "jev",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (shouldThrow(request)) {
          thrown += 1;
          throw makeError();
        }
        const response = await base.judge(request);
        return { ...response, answeredBy: "jev" };
      },
    },
  };
}

/** 目録の問いか（問いの名前の頭が `catalog`） */
function isCatalogRequest(request: JudgeRequest): boolean {
  return Object.keys(request.questions).some((name) => name.startsWith("catalog"));
}

/** 確認（P6 の覆い）の問いか（問いの名前の頭が `cover:`） */
function isConfirmCoverRequest(request: JudgeRequest): boolean {
  return Object.keys(request.questions).some((name) => name.startsWith("cover:"));
}

/** 切り替えも読めない応答も無い走りの CLIO の条件（指紋の材料。Issue #1049） */
const FINGERPRINT_1049_CONDITIONS = {
  model: "gpt-6-luna",
  effort: "high",
  budget_usd: 10,
  deadline_ms: 60_000,
  timeout_ms: null,
  vocabulary_version: "v1",
  prompt_version: "p1",
  contract_version: "c1",
  factory_version: "f1",
  spec_engine_version: "s1",
};

describe("判定の主が落ちて切り替わった理由と、読めない応答の種類を残す（Issue #1049）", () => {
  it("目録でだけ主が 422 で落ちると、catalog の 1 行だけが出て、件数が主の呼ばれた回数に等しい", async () => {
    const MARK = "MARK_JEV_FALLBACK_422";
    const recording = recordingOfRequirementsAndSurface(SURFACE_OUTPUT_CLEAR);
    const base = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    const primary = throwingPrimary(
      isCatalogRequest,
      () => new JevAdapterError("invalidRequest", MARK, 422),
      base,
    );
    const fallback = fakeLlmJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });

    const result = await runPlan(
      makePlanInput(recording.client, judgeWithFallback(primary.judge, fallback), ANSWER_NONE),
    );

    expect(result.kind).toBe("confirmed");
    // 偽の Jev は目録の問いで呼ばれた回数だけ落ちた
    expect(primary.thrown()).toBeGreaterThan(0);
    expect(result.judgePrimaryFallbacks).toEqual([
      { stage: "catalog", origin: "jev", kind: "invalidRequest", status: 422, count: primary.thrown() },
    ]);
    // 申告の点検の行は出ない（Plan は再点検の口へ直接行き、主の Jev を呼ばない。Issue #1050）
    expect(result.judgePrimaryFallbacks?.some((row) => row.stage === "surface-check")).toBe(false);
    // 台帳をそのまま写す（4 欄、この順）
    expect(Object.keys(result.judgeAttemptsByAdapter ?? {})).toEqual(["jev", "llm", "fake", "unknown"]);
    expect(result.judgeAttemptsByAdapter?.llm).toBe(primary.thrown());
    // 例外の文に入れた目印は、結果にも記録にも出ない
    expect(JSON.stringify(result)).not.toContain(MARK);
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.judge_primary_fallbacks).toEqual([
      { stage: "catalog", origin: "jev", kind: "invalidRequest", status: 422, count: primary.thrown() },
    ]);
    expect(record.judge_attempts_by_adapter).toEqual(result.judgeAttemptsByAdapter);
    expect(JSON.stringify(record)).not.toContain(MARK);
  });

  it("目録と確認で主が落ちると、段ごとに別の行になる", async () => {
    const recording = recordingOfRequirementsAndSurface(SURFACE_ONE_UNWRITABLE_1049);
    const base = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    let catalogThrown = 0;
    let confirmThrown = 0;
    const primary: Judge = {
      source: "jev",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (isCatalogRequest(request)) {
          catalogThrown += 1;
          throw new JevAdapterError("invalidRequest", "目録で落ちた", 422);
        }
        if (isConfirmCoverRequest(request)) {
          confirmThrown += 1;
          throw new JevAdapterError("invalidRequest", "確認で落ちた", 422);
        }
        const response = await base.judge(request);
        return { ...response, answeredBy: "jev" };
      },
    };
    const fallback = fakeLlmJudge({
      ...catalogAnswers(),
      ...coverAnswersFor([]),
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });

    const result = await runPlan(makePlanInput(recording.client, judgeWithFallback(primary, fallback), ANSWER_NONE));

    expect(result.kind).toBe("confirmed");
    expect(catalogThrown).toBeGreaterThan(0);
    expect(confirmThrown).toBeGreaterThan(0);
    expect(result.judgePrimaryFallbacks).toEqual([
      { stage: "catalog", origin: "jev", kind: "invalidRequest", status: 422, count: catalogThrown },
      { stage: "confirm", origin: "jev", kind: "invalidRequest", status: 422, count: confirmThrown },
    ]);
  });

  it("確定できない走りにも行が出る", async () => {
    const recording = recordingOfRequirementsAndSurface(SURFACE_ONE_UNWRITABLE_1049);
    const base = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    const primary = throwingPrimary(
      isCatalogRequest,
      () => new JevAdapterError("invalidRequest", "要求が不正です", 422),
      base,
    );
    const fallback = fakeLlmJudge({
      ...catalogAnswers(),
      ...coverAnswersFor([]),
      // 再点検が根拠を取れない答えを返す → 未点検で確定できない
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
    });

    const result = await runPlan(
      makePlanInput(recording.client, judgeWithFallback(primary.judge, fallback), ANSWER_NONE),
    );

    expect(result.kind).toBe("cannot-confirm");
    expect(result.judgePrimaryFallbacks).toEqual([
      { stage: "catalog", origin: "jev", kind: "invalidRequest", status: 422, count: primary.thrown() },
    ]);
  });

  it("状態コードは出どころに応じて読み、整えられない値と分類できない例外は null にする", async () => {
    const variants: readonly {
      readonly name: string;
      readonly makeError: () => Error;
      readonly origin: string;
      readonly kind: string;
      readonly status: number | null;
    }[] = [
      { name: "Jev の通信", makeError: () => new JevAdapterError("network", "通信"), origin: "jev", kind: "network", status: null },
      { name: "Jev の打ち切り", makeError: () => new JevAdapterError("timeout", "打ち切り"), origin: "jev", kind: "timeout", status: null },
      { name: "Jev の形の誤り", makeError: () => new JevAdapterError("malformed", "形"), origin: "jev", kind: "malformed", status: null },
      { name: "Jev の 0 の状態コード", makeError: () => new JevAdapterError("http", "HTTP", 0), origin: "jev", kind: "http", status: null },
      { name: "Jev の整数でない状態コード", makeError: () => new JevAdapterError("http", "HTTP", 422.5), origin: "jev", kind: "http", status: null },
      { name: "LLM の通信", makeError: () => new OpenAiAdapterError("network", "通信"), origin: "llm", kind: "network", status: null },
      { name: "LLM の打ち切り", makeError: () => new OpenAiAdapterError("timeout", "打ち切り"), origin: "llm", kind: "timeout", status: null },
      { name: "LLM の形の誤り", makeError: () => new OpenAiAdapterError("malformed", "形"), origin: "llm", kind: "malformed", status: null },
      { name: "LLM の HTTP", makeError: () => new OpenAiAdapterError("http", "HTTP", 503), origin: "llm", kind: "http", status: 503 },
      {
        name: "数の status を持つ普通の Error",
        makeError: () => Object.assign(new Error("分類できない"), { status: 422 }),
        origin: "other",
        kind: "other",
        status: null,
      },
    ];
    for (const variant of variants) {
      const recording = recordingOfRequirementsAndSurface(SURFACE_OUTPUT_CLEAR);
      const base = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
      const primary = throwingPrimary(isCatalogRequest, variant.makeError, base);
      const fallback = fakeLlmJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });

      const result = await runPlan(
        makePlanInput(recording.client, judgeWithFallback(primary.judge, fallback), ANSWER_NONE),
      );

      expect(result.kind, variant.name).toBe("confirmed");
      expect(result.judgePrimaryFallbacks, variant.name).toEqual([
        { stage: "catalog", origin: variant.origin, kind: variant.kind, status: variant.status, count: 1 },
      ]);
    }
  });

  it("混み合い（429）が Jev の試行の上限 4 回続くと、unavailable・429・件数 1 の行と jev の実試行 4 になる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    let calls = 0;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        calls += 1;
        // 洗い出し（3 回目の生成）で止まる。目録の判定（Jev）のあと、後段へ進まない
        if (calls >= 3) throw new OpenAiAdapterError("malformed", "形の誤り", undefined, undefined, "schema");
        return recording.client.callStructured<T>(request);
      },
      callWithTools: (request: LlmToolRequest): Promise<LlmToolResponse> => recording.client.callWithTools(request),
    };
    let fetchCalls = 0;
    const fetchImpl: JevFetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ error: "busy" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    };
    const jev = createJevJudge({ apiKey: "k", fetch: fetchImpl, sleep: async () => {} });
    const fallback = fakeLlmJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });

    const result = await runPlan(makePlanInput(client, judgeWithFallback(jev, fallback), ANSWER_NONE));

    expect(DEFAULT_JEV_MAX_ATTEMPTS).toBe(4);
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("malformed");
    expect(fetchCalls).toBe(DEFAULT_JEV_MAX_ATTEMPTS);
    expect(result.judgePrimaryFallbacks).toEqual([
      { stage: "catalog", origin: "jev", kind: "unavailable", status: 429, count: 1 },
    ]);
    expect(result.judgeAttemptsByAdapter?.jev).toBe(DEFAULT_JEV_MAX_ATTEMPTS);
  });

  it("形の誤りの印を返すと、要件の一覧の段の記録に種類と数が出る。印の無い形の誤りは other", async () => {
    const zero = { "no-body": 0, "not-json": 0, envelope: 0, "wrong-stage": 0, schema: 0, other: 0 };
    for (const mark of ["schema", undefined] as const) {
      const client: LlmClient = {
        async callStructured<T>(): Promise<LlmStructuredResponse<T>> {
          throw new OpenAiAdapterError("malformed", "形の誤り", undefined, undefined, mark);
        },
        async callWithTools(): Promise<LlmToolResponse> {
          throw new Error("道具の呼び出しは使わない");
        },
      };
      const result = await runPlan(makePlanInput(client, createFakeJudge({}), ANSWER_NONE));

      expect(result.kind).toBe("stopped");
      if (result.kind !== "stopped") continue;
      expect(result.failure?.stage).toBe("requirements");
      expect(result.failure?.kind).toBe("malformed");
      const requirements = result.stages.find((stage) => stage.stage === "requirements");
      expect(requirements?.attempts.malformed).toEqual({
        ...zero,
        ...(mark === undefined ? { other: 1 } : { schema: 1 }),
      });
    }
  });

  it("切り替えも読めない応答も無い走りは、要求の列・結果・記録・CLI の書き出しが f301d10 とバイト列で同じで、新しい欄の名前が出ない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const innerJudge = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    const calls: { kind: "llm" | "judge"; request: unknown }[] = [];
    const innerClient = recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callWithTools(request);
      },
    };
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        calls.push({ kind: "judge", request });
        return innerJudge.judge(request);
      },
    };

    const result = await runPlan(makePlanInput(client, judge, ANSWER_NONE));

    expect(result.kind).toBe("confirmed");
    // 新しい欄は 0 件なので名前も出ない（結果）
    expect(result).not.toHaveProperty("judgePrimaryFallbacks");
    expect(result).not.toHaveProperty("judgeAttemptsByAdapter");
    expect(JSON.stringify(result)).not.toContain("judgePrimaryFallbacks");
    expect(JSON.stringify(result)).not.toContain("judgeAttemptsByAdapter");
    // 段の attempts にも malformed の欄が無い
    for (const stage of result.stages) expect(stage.attempts).not.toHaveProperty("malformed");
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record).not.toHaveProperty("judge_primary_fallbacks");
    expect(record).not.toHaveProperty("judge_attempts_by_adapter");
    expect(JSON.stringify(record)).not.toContain("judge_primary_fallbacks");
    expect(JSON.stringify(record)).not.toContain("judge_attempts_by_adapter");
    const planOnly = buildPlanOnlyResult({
      result,
      planSha256: result.kind === "confirmed" ? await planDigest(result.plan) : null,
      sourceSha256: await sha256Hex(SOURCE_TEXT),
      conditions: FINGERPRINT_1049_CONDITIONS,
    });
    const ordered = await Promise.all(
      calls.map(async (call) => ({ kind: call.kind, sha: await sha256Hex(JSON.stringify([call.kind, call.request])) })),
    );
    // 指紋は f301d10 で採った値（Issue #1049）
    expect(ordered.map((call) => call.kind)).toEqual(["llm", "llm", "judge", "llm", "judge"]);
    expect(ordered.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "63a82148a8cec9a15d15201f7012d806e753412d4aa109240cc6c35648c3abb1",
    ]);
    expect(await sha256Hex(JSON.stringify(result))).toBe(
      "a4eaf485205ae0030d6e1c7c5d977049fe8c105ef0519fb7b74b69b8ec40f054",
    );
    expect(await sha256Hex(JSON.stringify(record))).toBe(
      "3a483f92aa3384d303eb460644cbedbec8c8a6263b7d5940eeb78666f7f4f5cf",
    );
    expect(await sha256Hex(JSON.stringify(planOnly))).toBe(
      "21ca83f46d3d6a9c3945e2415cb3cf81d5ac9378b48b29569231b1d39b833d15",
    );
  });

  it("呼び出しの上限で止まった走りにも行が出て、生成の開始数と実試行の合計が 24 になる", async () => {
    const claims = Array.from({ length: 4 }, (_value, index) => ({
      id: `U-${index}`,
      requirementId: index < 2 ? "R-1" : "R-2",
      part: `部分 ${index}`,
      constraintIds: ["記録"],
      reason: `理由 ${index}`,
      alternative: `代案 ${index}`,
    }));
    const questionOf = (issueId: string, id: string) => questionsFor(issueId, id).questions[0];
    const recorded = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({
        ambiguities: [
          { id: "OI-a1", requirementId: "R-1", text: "曖昧 1", critical: true },
          { id: "OI-a2", requirementId: "R-1", text: "曖昧 2", critical: true },
          { id: "OI-a3", requirementId: "R-1", text: "曖昧 3", critical: true },
        ],
        unwritable: claims,
      }),
      // 1 往復目の問い（3 件）
      structured({ questions: [questionOf("OI-a1", "Q-1"), questionOf("OI-a2", "Q-2"), questionOf("OI-a3", "Q-3")] }),
      // 1 往復目の差分の洗い出し（申告 1 件。Plan は再点検 1 回で決めるので、判定の実試行が 1 増える）
      structured({
        ambiguities: [],
        unwritable: [
          { id: "U-diff", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
        ],
      }),
      // 2 往復目の問い（残った 2 件）
      structured({ questions: [questionOf("OI-a2", "Q-1"), questionOf("OI-a3", "Q-2")] }),
      // 2 往復目の差分の洗い出し
      structured(SURFACE_OUTPUT_CLEAR),
      // 3 往復目の問い（残った 1 件）
      structured({ questions: [questionOf("OI-a3", "Q-1")] }),
    ]);
    let jevCalls = 0;
    const primary: Judge = {
      source: "jev",
      async judge(): Promise<JudgeResponse> {
        jevCalls += 1;
        throw new JevAdapterError("invalidRequest", "要求が不正です", 422);
      },
    };
    const fallback: Judge = {
      source: "llm",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        const answers: Record<string, JudgeAnswer> = {};
        for (const [name, question] of Object.entries(request.questions)) {
          if (name.startsWith("plan-triage:")) answers[name] = choice("vocabulary-hole", 0.9);
          else if (name.startsWith("plan-support:")) answers[name] = choice("supports", 0.95);
          else if (name.startsWith("plan-recheck-kind:")) answers[name] = choice("vocabulary-hole", 0.9);
          else if (name.startsWith("plan-recheck-evidence:")) answers[name] = choice("記録", 0.9);
          else if (name.startsWith(`${freeTextQuestionName("")}`)) answers[name] = choice("new-requirement", 0.9);
          else if (question.kind === "noul") answers[name] = noul(1);
          else if (question.kind === "choice") answers[name] = choice("c1", 0.9);
        }
        return { answers, inputTokens: 0, model: "fake-llm", answeredBy: "llm" };
      },
    };
    // 毎回、提示された最初の問いだけに自由入力で答える（残りの事項を開いたままにする）
    const responder: PlanResponder = {
      async answer(request) {
        const question = request.questions[0];
        return {
          kind: "answers",
          answers: [
            { id: "A-1", questionId: question?.id ?? "", revision: question?.revision ?? 1, freeText: "全員で数える" },
          ],
        };
      },
      async confirm() {
        return "build";
      },
    };

    const result = await runPlan(makePlanInput(recorded.client, judgeWithFallback(primary, fallback), responder));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("call-limit");
    expect(jevCalls).toBeGreaterThan(0);
    expect(result.judgePrimaryFallbacks?.length).toBeGreaterThan(0);
    expect(result.judgeAttemptsByAdapter).toBeDefined();
    // 段の開始（と予算・timeout の未着手）と判定の実試行の合計が、上限の 24 に等しい
    const generation = result.stages.reduce(
      (total, stage) =>
        total +
        stage.attempts.started +
        stage.attempts.not_started.budget +
        stage.attempts.not_started.timeout,
      0,
    );
    const judge = Object.values(result.judgeAttemptsByAdapter ?? {}).reduce((total, value) => total + value, 0);
    expect(generation + judge).toBe(AGENT_LIMITS.callCount);
  });
});

// ── Issue #1050：Plan は申告の点検の仕分けと裏付けを飛ばし、独立の再点検 1 回で決める ──────────

describe("Plan は申告の点検の仕分けと裏付けを飛ばし、独立の再点検 1 回で決める（Issue #1050）", () => {
  /** 初回の洗い出しの申告 1 件（制約 ID は文書に実在する） */
  const CLAIM_ON_R1 = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };
  /** 差分の洗い出しの申告 1 件（差分の要件に由来する） */
  const CLAIM_ON_ANSWER = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };

  /**
   * 主（偽の Jev）と落とし先（偽の LLM）を合成した口。**申告の点検の要求に限って**、主は adapter の
   * 誤り（422）を投げ、落とし先は確信度なしで答える。申告の点検の要求の実試行を口ごとに数える。
   */
  function compositeForClaimCheck() {
    const base = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswersFor(["A:Q1-1"]),
    });
    const thrownPrimary = throwingPrimary(
      isClaimCheckRequest,
      () => new JevAdapterError("invalidRequest", "申告の点検で落ちた", 422),
      base,
    );
    let primaryClaimAttempts = 0;
    const primary: Judge = {
      source: "jev",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (isClaimCheckRequest(request)) primaryClaimAttempts += 1;
        return thrownPrimary.judge.judge(request);
      },
    };
    const fallbackInner = fakeLlmJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswersFor(["A:Q1-1"]),
      // 確信度なしで答える（仕分けも再点検も）
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole"),
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole"),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録"),
    });
    let fallbackClaimAttempts = 0;
    const fallback: Judge = {
      source: "llm",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (isClaimCheckRequest(request)) fallbackClaimAttempts += 1;
        return fallbackInner.judge(request);
      },
    };
    return {
      judge: judgeWithFallback(primary, fallback),
      primaryClaimAttempts: () => primaryClaimAttempts,
      fallbackClaimAttempts: () => fallbackClaimAttempts,
      claimAttempts: () => primaryClaimAttempts + fallbackClaimAttempts,
    };
  }

  it("初回の点検は再点検 1 回だけで、主の Jev は呼ばれず、切り替えの行も 0 行", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(CLAIM_ON_R1),
    ]);
    const composite = compositeForClaimCheck();

    const result = await runPlan(makePlanInput(recording.client, composite.judge, ANSWER_NONE));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.plan.accepted_unwritable).toHaveLength(1);
    // 申告のある点検 1 回の実試行は 1（再点検の 1 回だけ）。主の Jev は呼ばれない
    expect(composite.claimAttempts()).toBe(1);
    expect(composite.primaryClaimAttempts()).toBe(0);
    expect(composite.fallbackClaimAttempts()).toBe(1);
    // 主が落ちて切り替わった行は 0 行（surface-check の切り替えの行も出ない）
    expect(result.judgePrimaryFallbacks ?? []).toEqual([]);
  });

  it("差分の点検も再点検 1 回だけで、主の Jev は呼ばれず、切り替えの行も 0 行", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }], unwritable: [] }),
      structured(questionsFor("OI-1")),
      structured(CLAIM_ON_ANSWER),
    ]);
    const composite = compositeForClaimCheck();

    const result = await runPlan(makePlanInput(recording.client, composite.judge, ANSWER_FIRST));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.plan.accepted_unwritable).toHaveLength(1);
    // 差分の点検 1 回の実試行は 1（再点検の 1 回だけ）。主の Jev は呼ばれない
    expect(composite.claimAttempts()).toBe(1);
    expect(composite.primaryClaimAttempts()).toBe(0);
    expect(composite.fallbackClaimAttempts()).toBe(1);
    expect(result.judgePrimaryFallbacks ?? []).toEqual([]);
  });

  it("残りの呼び出しが 1 のときは再点検の口が 1 回呼ばれ、その後段 surface-check が call-limit で止まる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(CLAIM_ON_R1),
    ]);
    const judge = createFakeJudge(catalogAnswers());
    const recheckInner = createFakeJudge({
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    let recheckCalls = 0;
    const recheckJudge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        recheckCalls += 1;
        return recheckInner.judge(request);
      },
    };

    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_NONE, {
        limits: { ...AGENT_LIMITS, callCount: 5 },
        recheckJudge,
      }),
    );

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.reason).toBe("call-limit");
    expect(result.failure?.stage).toBe("surface-check");
    expect(result.failure?.kind).toBe("call-limit");
    // 残りの 1 回を再点検が使い、その後の門で止まる
    expect(recheckCalls).toBe(1);
    // 往復の記録の申告の点検には再点検の判定の行が残り、完了の印は偽
    expect(result.surfaceCheck.completed).toBe(false);
    expect(result.surfaceCheck.judgments.map((judgment) => judgment.questionId)).toEqual([
      "plan-recheck-kind:0",
      "plan-recheck-evidence:0",
    ]);
    expect(result.surfaceCheck.accepted).toBe(1);
  });
});

// ── Issue #1051：祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じる ────────────
describe("祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じる（Issue #1051）", () => {
  const ROOT_AGGREGATION = "OI:catalog:R-1:aggregation";
  const CHILD_ISSUE = "OI-child";
  const PERIOD_DEFAULT = "D:default:OI:catalog:R-1:period";
  const INCLUDE_ZERO_DEFAULT = "D:default:OI:catalog:R-1:include-zero";

  /** 答える役（質問にすべて推奨を答えて確定へ進む）。聞いた問いの束を全部控える */
  function captureResponder(asked: PlanAnswerRequest[]): PlanResponder {
    return {
      async answer(request) {
        asked.push(request);
        return { kind: "answers", answers: request.questions.map((question) => answerTo(question)) };
      },
      async confirm() {
        return "build";
      },
    };
  }

  /**
   * 1 往復の走り：R-1 の aggregation に答えて子 R:A:Q1-1 を作り、その差分の洗い出しが 1 件を返す。
   * 返った事項が閉じれば、そのまま確認へ進む。
   */
  async function runOneRound(input: {
    readonly row: Record<string, unknown>;
    readonly initialUnspecified: readonly string[];
    readonly targetAnswers?: Record<string, JudgeAnswer>;
  }) {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_AGGREGATION)),
      structured({ ambiguities: [input.row], unwritable: [] }),
    ]);
    const targetAnswers = input.targetAnswers ?? {};
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": input.initialUnspecified }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      ...targetAnswers,
      ...coverAnswers("A:Q1-1"),
    });
    const asked: PlanAnswerRequest[] = [];
    const result = await runPlan(makePlanInput(recording.client, judge, captureResponder(asked)));
    return { result, asked, recording };
  }

  /**
   * 1 往復 + 子の事項を聞く走り：差分の洗い出しの 1 件が閉じないなら、次の往復でその事項を聞き、
   * 答えて R:A:Q2-1 を作り、差分の洗い出しが空で確定する。
   */
  async function runChildAsked(input: {
    readonly row: Record<string, unknown>;
    readonly initialUnspecified: readonly string[];
    readonly targetAnswers?: Record<string, JudgeAnswer>;
  }) {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_AGGREGATION)),
      structured({ ambiguities: [input.row], unwritable: [] }),
      structured(questionsFor(CHILD_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const targetAnswers = input.targetAnswers ?? {};
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": input.initialUnspecified }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      ...targetAnswers,
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const result = await runPlan(makePlanInput(recording.client, judge, captureResponder(asked)));
    return { result, asked, recording };
  }

  it("最初の要件の期間が既定で閉じ、子の要件で同じ観点が new・重大で挙がると、1 往復で確定し、根拠は最初の要件の既定の決定（記録・確認の検査も通る）", async () => {
    const { result, asked } = await runOneRound({
      row: {
        id: CHILD_ISSUE,
        requirementId: "R:A:Q1-1",
        text: "子の期間の問い",
        critical: true,
        relation: "new",
        answerId: null,
        facetId: "period",
      },
      initialUnspecified: ["aggregation", "period"],
      targetAnswers: { [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0) },
    });

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 子の事項は聞かずに閉じ、1 往復（R-1 の aggregation だけ）で確定した
    expect(asked).toHaveLength(1);
    expect(asked[0]?.questions.map((question) => question.openIssueId)).toEqual([ROOT_AGGREGATION]);
    expect(result.plan.open_issues.some((issue) => issue.id === CHILD_ISSUE)).toBe(true);
    expect(result.plan.open_issues.find((issue) => issue.id === CHILD_ISSUE)?.status).toBe("resolved");
    // 根拠は最初の要件の既定の決定（既にある決定。新しい決定も値も作らない）
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    expect(result.closedByRootDefault).toEqual([
      {
        issueId: CHILD_ISSUE,
        facetId: "period",
        defaultRequirementId: "R-1",
        decisionId: PERIOD_DEFAULT,
        critical: true,
      },
    ]);
    const rootDecision = result.plan.decisions.find((decision) => decision.id === PERIOD_DEFAULT);
    expect(rootDecision).toBeDefined();
    expect(result.plan.decisions.some((decision) => decision.id === `D:default:${CHILD_ISSUE}`)).toBe(false);
    expect(result.plan.open_issues.find((issue) => issue.id === CHILD_ISSUE)?.resolution).toEqual({
      decision_id: PERIOD_DEFAULT,
      reason: rootDecision?.reason,
    });
    // 閉じた走りの仕様が、確認の検査と仕様の検査を通る
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
    expect(await isConfirmationValid(result.plan)).toBe(true);
    expect(result.plan.confirmation.sha256).toBe(await planDigest(result.plan));
    // 事項の流れ：閉じた行は inherited_resolved に数え、収支が合う
    const flow = result.issueFlow.find((row) => row.revision === 2);
    expect(flow).toBeDefined();
    expect(flow?.inheritedResolved).toBe(1);
    expect(flow?.opened.total).toBe(0);
    expect(flow?.closed.total).toBe(1);
    expect(flow!.startOpen + flow!.opened.total - flow!.closed.total).toBe(
      flow!.endOpen.critical + flow!.endOpen.nonCritical,
    );
    // 差分点検の開いた数からも引く（洗い出しの 1 件が閉じたので 0）
    expect(result.diffReviews[0]?.openIssues).toBe(0);
    expect(result.diffReviews[0]?.inherit.openBySource.find((entry) => entry.source === "surface")?.count).toBe(0);
    // 記録（CLI）：閉じたときだけ欄が出て、欄の順は closed_by_ancestor の直後
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.closed_by_root_default).toEqual([
      {
        issue_id: CHILD_ISSUE,
        facet_id: "period",
        default_requirement_id: "R-1",
        decision_id: PERIOD_DEFAULT,
        critical: true,
      },
    ]);
    expect(record.closed_by_default).toEqual([
      { issue_id: "OI:catalog:R-1:period", facet_id: "period", value: "期間の条件を足さない" },
    ]);
    const recordFlow = record.issue_flow.find((row) => row.revision === 2);
    expect(recordFlow?.inherited_resolved).toBe(1);
    expect(recordFlow!.start_open + recordFlow!.opened.total - recordFlow!.closed.total).toBe(
      recordFlow!.end_open.critical + recordFlow!.end_open.non_critical,
    );
    expect(record.diff_reviews[0]?.open_issues).toBe(0);
    expect(
      record.diff_reviews[0]?.inherit.open_by_source.find((entry) => entry.source === "surface")?.count,
    ).toBe(0);
  });

  it("0 件の観点で、間に「当てはまらない」の答えの要件が 1 つあっても、同じく既定で閉じる", async () => {
    const middleIssue = "OI-mid-zero";
    const childIssue = "OI-child-zero";
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_AGGREGATION)),
      structured({
        ambiguities: [
          {
            id: middleIssue,
            requirementId: "R:A:Q1-1",
            text: "間の答えの要件の問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: null,
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(middleIssue)),
      structured({
        ambiguities: [
          {
            id: childIssue,
            requirementId: "R:A:Q2-1",
            text: "0 件の問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: "include-zero",
          },
        ],
        unwritable: [],
      }),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation", "include-zero"] }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "include-zero")]: noul(0),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      [catalogAppliesQuestionName("R:A:Q2-1", "include-zero")]: noul(0),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const result = await runPlan(makePlanInput(recording.client, judge, captureResponder(asked)));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(asked.flatMap((request) => request.questions.map((question) => question.openIssueId))).not.toContain(
      childIssue,
    );
    // 間の答えの要件 R:A:Q1-1 の include-zero は「当てはまらない」で、その上で根 R-1 の既定で閉じる
    expect(
      result.catalogTrace?.catalog.find((row) => row.requirementId === "R:A:Q1-1" && row.facetId === "include-zero")
        ?.status,
    ).toBe("当てはまらない");
    expect(result.closedByRootDefault).toEqual([
      {
        issueId: childIssue,
        facetId: "include-zero",
        defaultRequirementId: "R-1",
        decisionId: INCLUDE_ZERO_DEFAULT,
        critical: true,
      },
    ]);
    const rootDecision = result.plan.decisions.find((decision) => decision.id === INCLUDE_ZERO_DEFAULT);
    expect(result.plan.open_issues.find((issue) => issue.id === childIssue)?.resolution).toEqual({
      decision_id: INCLUDE_ZERO_DEFAULT,
      reason: rootDecision?.reason,
    });
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("contradicts-answer・unclear・null・数え方/数える状態/直せる人の観点では、今までどおり問いになる", async () => {
    const cases: readonly { readonly label: string; readonly row: Record<string, unknown>; readonly initial: readonly string[] }[] = [
      {
        label: "contradicts-answer",
        row: {
          id: CHILD_ISSUE,
          requirementId: "R:A:Q1-1",
          text: "食い違う問い",
          critical: true,
          relation: "contradicts-answer",
          answerId: "A:Q1-1",
          facetId: "period",
        },
        initial: ["aggregation", "period"],
      },
      {
        label: "unclear",
        row: {
          id: CHILD_ISSUE,
          requirementId: "R:A:Q1-1",
          text: "決められない問い",
          critical: true,
          relation: "unclear",
          answerId: null,
          facetId: "period",
        },
        initial: ["aggregation", "period"],
      },
      {
        label: "facetId null",
        row: {
          id: CHILD_ISSUE,
          requirementId: "R:A:Q1-1",
          text: "観点の無い問い",
          critical: true,
          relation: "new",
          answerId: null,
          facetId: null,
        },
        initial: ["aggregation", "period"],
      },
      {
        label: "数え方の観点",
        row: {
          id: CHILD_ISSUE,
          requirementId: "R:A:Q1-1",
          text: "数え方の問い",
          critical: true,
          relation: "new",
          answerId: null,
          facetId: "aggregation",
        },
        initial: ["aggregation"],
      },
      {
        label: "数える状態の観点",
        row: {
          id: CHILD_ISSUE,
          requirementId: "R:A:Q1-1",
          text: "数える状態の問い",
          critical: true,
          relation: "new",
          answerId: null,
          facetId: "counted-state",
        },
        initial: ["aggregation"],
      },
      {
        label: "直せる人の観点",
        row: {
          id: CHILD_ISSUE,
          requirementId: "R:A:Q1-1",
          text: "直せる人の問い",
          critical: true,
          relation: "new",
          answerId: null,
          facetId: "editable-by",
        },
        initial: ["aggregation"],
      },
    ];
    for (const testCase of cases) {
      const { result, asked } = await runChildAsked({
        row: testCase.row,
        initialUnspecified: testCase.initial,
        targetAnswers: {
          [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0),
          [catalogAppliesQuestionName("R:A:Q1-1", "include-zero")]: noul(0),
        },
      });
      expect(result.kind, testCase.label).toBe("confirmed");
      // 閉じずに次の往復で問いに出る
      const second = asked[1];
      expect(
        second?.questions.some((question) => question.openIssueId === CHILD_ISSUE),
        testCase.label,
      ).toBe(true);
      expect(result.closedByRootDefault, testCase.label).toBeUndefined();
      const record = buildPlanCliRecord({
        result,
        transcript: createPlanTranscript(),
        budgetUsd: 10,
        planId: "plan-1",
      });
      expect(record, testCase.label).not.toHaveProperty("closed_by_root_default");
    }
  });

  it("前の往復で利用者がその観点に答えていれば、閉じない", async () => {
    const firstIssue = "OI-period-1";
    const secondIssue = "OI-period-2";
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_AGGREGATION)),
      structured({
        ambiguities: [
          {
            id: firstIssue,
            requirementId: "R:A:Q1-1",
            text: "1 つ目の期間の問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: "period",
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(firstIssue)),
      structured({
        ambiguities: [
          {
            id: secondIssue,
            requirementId: "R:A:Q2-1",
            text: "2 つ目の期間の問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: "period",
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(secondIssue)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation", "period"] }, ["R-1", "R-2"]),
      // R:A:Q1-1 では period が「決まっている」なので、1 つ目の問いは閉じずに残る
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      // R:A:Q2-1 では period を「当てはまらない」にする（祖先の答えの行で止まることを見る）
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      [catalogAppliesQuestionName("R:A:Q2-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const result = await runPlan(makePlanInput(recording.client, judge, captureResponder(asked)));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const askedIds = asked.flatMap((request) => request.questions.map((question) => question.openIssueId));
    expect(askedIds).toContain(firstIssue);
    expect(askedIds).toContain(secondIssue);
    expect(result.closedByRootDefault).toBeUndefined();
    // 1 つ目の問いは A:Q2-1、2 つ目は A:Q3-1 で閉じている（答えの行として残る）
    expect(result.plan.open_issues.find((issue) => issue.id === firstIssue)?.resolution).toEqual({
      answer_id: "A:Q2-1",
    });
    expect(result.plan.open_issues.find((issue) => issue.id === secondIssue)?.resolution).toEqual({
      answer_id: "A:Q3-1",
    });
  });

  it("初回の洗い出しの行（観点なし）に利用者が答え、その答えの要件の上で同じ観点が same-as-answer で挙がると、閉じずに問いになる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured({
        ambiguities: [
          {
            id: CHILD_ISSUE,
            requirementId: "R:A:Q1-1",
            text: "同じ観点の問い",
            critical: true,
            relation: "same-as-answer",
            answerId: "A:Q1-1",
            facetId: "period",
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(CHILD_ISSUE)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const result = await runPlan(makePlanInput(recording.client, judge, captureResponder(asked)));

    expect(result.kind).toBe("confirmed");
    const second = asked[1];
    expect(second?.questions.some((question) => question.openIssueId === CHILD_ISSUE)).toBe(true);
    expect(result.closedByRootDefault).toBeUndefined();
    // 根 R-1 の既定の行はあるが、初回の洗い出しの行（観点なし）を閉じた答えなので閉じない
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
  });

  it("対象の要件の判定が「決まっている」なら、閉じずに問いになる", async () => {
    const { result, asked } = await runChildAsked({
      row: {
        id: CHILD_ISSUE,
        requirementId: "R:A:Q1-1",
        text: "判定が決まっている問い",
        critical: true,
        relation: "new",
        answerId: null,
        facetId: "period",
      },
      initialUnspecified: ["aggregation", "period"],
    });
    expect(result.kind).toBe("confirmed");
    expect(asked[1]?.questions.some((question) => question.openIssueId === CHILD_ISSUE)).toBe(true);
    expect(result.closedByRootDefault).toBeUndefined();
    expect(
      result.catalogTrace?.catalog.find(
        (row) => row.requirementId === "R:A:Q1-1" && row.facetId === "period",
      )?.status,
    ).toBe("決まっている");
  });

  it("洗い出しの行が重大でないときも、条件に合わなければ、既定で閉じずに今までどおり問いになる", async () => {
    const { result, asked } = await runChildAsked({
      row: {
        id: CHILD_ISSUE,
        requirementId: "R:A:Q1-1",
        text: "重大でない問い",
        critical: false,
        relation: "unclear",
        answerId: null,
        facetId: "period",
      },
      initialUnspecified: ["aggregation", "period"],
      targetAnswers: { [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0) },
    });
    expect(result.kind).toBe("confirmed");
    expect(asked[1]?.questions.some((question) => question.openIssueId === CHILD_ISSUE)).toBe(true);
    expect(result.closedByRootDefault).toBeUndefined();
    // 答える役の文脈に、洗い出しの行の観点を載せない（`catalogIssueFacets` は目録の行だけ）
    const second = asked[1];
    const childIndex = second?.questions.findIndex((question) => question.openIssueId === CHILD_ISSUE) ?? -1;
    const childContext = childIndex >= 0 ? second?.issues[childIndex]?.main : undefined;
    expect(childContext?.facetId).toBeNull();
    expect(childContext?.requirement?.id).toBe("R:A:Q1-1");
    // 差分点検の入力の写しの事項索引にも載せない
    expect(result.diffInputTrace?.[1]?.issues.find((row) => row.issueId === CHILD_ISSUE)?.facetId).toBeNull();
  });

  it("対象の要件そのものに同じ観点の目録の行（仮の既定）があれば、既定で閉じずに問いになる", async () => {
    const middleIssue = "OI-mid";
    const childIssue = "OI-child";
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_AGGREGATION)),
      structured({
        ambiguities: [
          {
            id: middleIssue,
            requirementId: "R:A:Q1-1",
            text: "間の問い",
            critical: true,
            relation: "contradicts-answer",
            answerId: "A:Q1-1",
            facetId: null,
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(middleIssue)),
      structured({
        ambiguities: [
          {
            id: childIssue,
            requirementId: "R:A:Q2-1",
            text: "対象の要件に目録の行がある問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: "period",
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(childIssue)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation", "period"] }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0),
      // 対象の要件 R:A:Q2-1 の目録が period を開く（仮の既定の行を持つ）
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["period"] }, ["R:A:Q2-1"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const result = await runPlan(makePlanInput(recording.client, judge, captureResponder(asked)));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(asked).toHaveLength(3);
    const askedIds = asked.flatMap((request) => request.questions.map((question) => question.openIssueId));
    expect(askedIds).toContain(middleIssue);
    expect(askedIds).toContain(childIssue);
    // 根 R-1 の既定の行はあるが、対象の要件 R:A:Q2-1 に同じ観点の目録の行があるので閉じない
    expect(result.closedByRootDefault).toBeUndefined();
    expect(result.closedByDefault).toEqual([
      { issueId: "OI:catalog:R-1:period", facetId: "period", value: "期間の条件を足さない" },
      { issueId: "OI:catalog:R:A:Q2-1:period", facetId: "period", value: "期間の条件を足さない" },
    ]);
    expect(result.plan.open_issues.find((issue) => issue.id === childIssue)?.resolution).toEqual({
      answer_id: "A:Q3-1",
    });
  });

  it("3 往復目の後に開いた事項がこの型だけなら、上限で止まらず確定する", async () => {
    const firstIssue = "OI-mid-1";
    const secondIssue = "OI-mid-2";
    const finalIssue = "OI-child-3";
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_AGGREGATION)),
      structured({
        ambiguities: [
          {
            id: firstIssue,
            requirementId: "R:A:Q1-1",
            text: "1 往復目の問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: null,
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(firstIssue)),
      structured({
        ambiguities: [
          {
            id: secondIssue,
            requirementId: "R:A:Q2-1",
            text: "2 往復目の問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: null,
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(secondIssue)),
      structured({
        ambiguities: [
          {
            id: finalIssue,
            requirementId: "R:A:Q3-1",
            text: "3 往復目のあとの問い",
            critical: true,
            relation: "new",
            answerId: null,
            facetId: "period",
          },
        ],
        unwritable: [],
      }),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation", "period"] }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      [catalogAppliesQuestionName("R:A:Q2-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({}, ["R:A:Q3-1"]),
      [catalogAppliesQuestionName("R:A:Q3-1", "period")]: noul(0),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const asked: PlanAnswerRequest[] = [];
    const result = await runPlan(makePlanInput(recording.client, judge, captureResponder(asked)));

    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 3 往復（上限ちょうど）で、4 往復目を開かずに確定した
    expect(asked).toHaveLength(3);
    expect(asked.flatMap((request) => request.questions.map((question) => question.openIssueId))).not.toContain(
      finalIssue,
    );
    expect(result.closedByRootDefault).toEqual([
      {
        issueId: finalIssue,
        facetId: "period",
        defaultRequirementId: "R-1",
        decisionId: PERIOD_DEFAULT,
        critical: true,
      },
    ]);
    expect(result.diffReviews).toHaveLength(3);
    expect(result.diffReviews[2]?.openIssues).toBe(0);
    expect(await checkConfirmedPlan(result.plan)).toEqual([]);
  });

  it("差分の洗い出しを呼ばない走りは、要求の列・結果・記録が bdb2c87 とバイト列で同じ", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const innerJudge = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    const calls: { kind: "llm" | "judge"; request: unknown }[] = [];
    const innerClient = recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callWithTools(request);
      },
    };
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        calls.push({ kind: "judge", request });
        return innerJudge.judge(request);
      },
    };
    const result = await runPlan(makePlanInput(client, judge, ANSWER_NONE));
    expect(result.kind).toBe("confirmed");
    // 差分の洗い出しを 1 度も呼ばない
    expect(
      calls.some(
        (call) =>
          call.kind === "llm" &&
          (call.request as LlmStructuredRequest).schemaName === SURFACE_DIFF_SCHEMA_NAME,
      ),
    ).toBe(false);
    const ordered = await Promise.all(
      calls.map(async (call) => ({ kind: call.kind, sha: await sha256Hex(JSON.stringify([call.kind, call.request])) })),
    );
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(ordered.map((call) => call.kind)).toEqual(["llm", "llm", "judge", "llm", "judge"]);
    // bdb2c87 の製品コードで同じ台本から採った実測（Issue #1051）
    expect(ordered.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "d53656099965ee19ddd3dbc4a351a711a037662361aaa0f74e09cd41043b3dab",
      "63a82148a8cec9a15d15201f7012d806e753412d4aa109240cc6c35648c3abb1",
    ]);
    expect(await sha256Hex(JSON.stringify(result))).toBe("a4eaf485205ae0030d6e1c7c5d977049fe8c105ef0519fb7b74b69b8ec40f054");
    expect(await sha256Hex(JSON.stringify(record))).toBe("3a483f92aa3384d303eb460644cbedbec8c8a6263b7d5940eeb78666f7f4f5cf");
  });

  it("差分の洗い出しを呼ぶが規則が働かない走りは、要求の schema と洗い出しの行の trace の facet_id だけが bdb2c87 と変わる", async () => {
    const askedIssue = "OI-child";
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
      structured(questionsFor(ROOT_AGGREGATION)),
      structured({
        ambiguities: [
          {
            id: askedIssue,
            requirementId: "R:A:Q1-1",
            text: "規則が働かない問い",
            critical: true,
            relation: "contradicts-answer",
            answerId: "A:Q1-1",
            facetId: "period",
          },
        ],
        unwritable: [],
      }),
      structured(questionsFor(askedIssue)),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const innerJudge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation", "period"] }, ["R-1", "R-2"]),
      ...catalogUnspecifiedFor({}, ["R:A:Q1-1"]),
      [catalogAppliesQuestionName("R:A:Q1-1", "period")]: noul(0),
      ...catalogUnspecifiedFor({}, ["R:A:Q2-1"]),
      ...coverAnswersFor(["A:Q1-1", "A:Q2-1"]),
    });
    const calls: { kind: "llm" | "judge"; request: unknown }[] = [];
    const innerClient = recording.client;
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest) {
        calls.push({ kind: "llm", request });
        return innerClient.callWithTools(request);
      },
    };
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        calls.push({ kind: "judge", request });
        return innerJudge.judge(request);
      },
    };
    const result = await runPlan(makePlanInput(client, judge, captureResponder([])));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(result.closedByRootDefault).toBeUndefined();
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、bdb2c87 とバイト列で同じ
    const ordered = await Promise.all(
      calls.map(async (call) => ({
        kind: call.kind,
        sha: await sha256Hex(JSON.stringify([call.kind, call.request])),
      })),
    );
    const orderedWithoutFacetId = await Promise.all(
      calls.map(async (call) => ({
        kind: call.kind,
        sha: await sha256Hex(JSON.stringify([call.kind, stripDiffFacetId(call.request)])),
      })),
    );
    expect(orderedWithoutFacetId.map((call) => call.kind)).toEqual(ordered.map((call) => call.kind));
    // bdb2c87 の製品コードで同じ台本から採った実測（Issue #1051）
    expect(orderedWithoutFacetId.map((call) => call.sha)).toEqual([
      "9e3f5515032c19bb0e25312b21843828c431347f4bf3749e4be7fe97e65e1474",
      "514843d364d0edaa6c1c4bf198b4e1e24a7c1174c895e86c87c3df104b29db45",
      "c07e083f2ad6a1bccb2291266862b43b6bafb87b8930b23d0ba97f4c0b42fac0",
      "8e6ad669b3e5222cedc2312ea7301b08033000645d70a18c219e8dad97d482a8",
      "e805a528d69fc078c0c01c9f99da7ade8f38e8a028f14f768bc07053d14c2e94",
      "6eb8ee84faa665604e9aaee913ce01b4efa4e32104f6ef1cac549c66261b90a6",
      "7410387613c8c441df7512ad07752cc4567d1ad74ff7e760fc1849f38eb22d8a",
      "fec30b933d5063af9389cb953727ab7852aaf640e933b64dcb9afd4ed119477b",
      "e2744e1aca106c4f9b68416eaac966f168050b872f653036e678c3f1d1a431ea",
      "7ecbd18e7ea7582cc00d4974d1511870108462de137e3f628ad6c40676843fe3",
      "4451695f4dc7681acb304b4130f3c240433bb2ec233584e5a9614fb3905ef05b",
    ]);
    // 変わったのは差分の洗い出しの要求だけ
    const changedIndexes = ordered.flatMap((call, index) =>
      call.sha === orderedWithoutFacetId[index]?.sha ? [] : [index],
    );
    expect(changedIndexes.length).toBeGreaterThan(0);
    for (const index of changedIndexes) {
      expect(calls[index]?.kind).toBe("llm");
      expect((calls[index]?.request as LlmStructuredRequest | undefined)?.schemaName).toBe(
        SURFACE_DIFF_SCHEMA_NAME,
      );
    }
    // 往復の記録・目録の判定・差分点検の入力の写し・確定した仕様の SHA-256 は bdb2c87 と同じ
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    const catalogTrace = buildCatalogTraceDiagnostic({ result, planId: "plan-1" });
    const diffInputTrace = buildDiffInputTraceDiagnostic({ result, planId: "plan-1" });
    expect(await sha256Hex(JSON.stringify(record))).toBe("6693f67873b51d72e50f25222b6680d998a166fdbac7ad88b51cdb426f279dbe");
    expect(await sha256Hex(JSON.stringify(catalogTrace))).toBe("3f4b31edbc2d3908da755906d620e267aa8b72f7db7eb0e77be921fe2ce8c027");
    expect(await sha256Hex(JSON.stringify(diffInputTrace))).toBe("a7bf0e5f7801732c00e13b67dd84910d8a2c76cc471ddce69fa9a13dd7e340fa");
    expect(result.plan.confirmation.sha256).toBe("174eeaaceed83e10879fd59884c965c7abdf6d674838f35d1284c9245164feb7");
    // 結果は、洗い出しの行の trace の facet_id を除いて bdb2c87 と同じ
    const resultWithoutTraceFacetId = JSON.parse(JSON.stringify(result)) as {
      surfaceRelationTrace?: { facetId?: string | null }[];
    };
    for (const row of resultWithoutTraceFacetId.surfaceRelationTrace ?? []) delete row.facetId;
    expect(await sha256Hex(JSON.stringify(resultWithoutTraceFacetId))).toBe(
      "ed83ce0fd55aad37c793fe871f113a1775c54596133226510fdcec4e076cc720",
    );
    // 洗い出しの行の trace は、facet_id の 1 欄（値は period）を足しただけ
    const relationTrace = buildSurfaceRelationTraceDiagnostic({ result, planId: "plan-1" });
    const traceWithoutFacetId = {
      ...relationTrace,
      rows: relationTrace.rows.map((row) => {
        const copy: Record<string, unknown> = { ...row };
        delete copy["facet_id"];
        return copy;
      }),
    };
    expect(await sha256Hex(JSON.stringify(traceWithoutFacetId))).toBe("7cd20ffc9b990d16ed987a2d44265048f4f2003e8f4dca3255fd9313bc4b6295");
    expect(relationTrace.rows.map((row) => [row.issue_id, row.facet_id])).toEqual([
      [askedIssue, "period"],
    ]);
  });
});

// ── Issue #1058：初回の洗い出しでも、応答が指す要件 ID を要件の一覧へ照合する ──────────

describe("初回の洗い出しでも、応答が指す要件 ID を要件の一覧へ照合する（Issue #1058）", () => {
  /** 要件の一覧に無い要件 ID を指す「書けない」の申告 */
  const UNKNOWN_CLAIM = {
    id: "U-1",
    requirementId: "R-11",
    part: "部分 1",
    constraintIds: ["記録"],
    reason: "理由 1",
    alternative: "代案 1",
  };
  /** 要件の一覧に在る要件 ID を指す「書けない」の申告 */
  const KNOWN_CLAIM = { ...UNKNOWN_CLAIM, requirementId: "R-1" };
  /** 要件の一覧に無い要件 ID を指す未解決の事項 */
  const UNKNOWN_AMBIGUITY = { id: "OI-1", requirementId: "R-11", text: "未解決", critical: true };
  /** 要件の一覧に在る要件 ID を指す未解決の事項 */
  const KNOWN_AMBIGUITY = { ...UNKNOWN_AMBIGUITY, requirementId: "R-1" };
  const LIST_MESSAGE = "要件の一覧に無い要件を指している";

  it("1. 初回の 1 回目が一覧に無い ID の申告、2 回目が正しい ID：呼び出し 2 回で進み、申告が点検に届く", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [], unwritable: [UNKNOWN_CLAIM] }),
      structured({ ambiguities: [], unwritable: [KNOWN_CLAIM] }),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswersFor([]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("supports", 0.95),
    });
    const spy = vi.spyOn(surfaceCheckModule, "runSurfaceCheck");
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));
    const reviewedSurfaces = spy.mock.calls.map((call) => call[0].surface);
    spy.mockRestore();
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    // 初回の洗い出しの要求は 2 回（1 回目のやり直し）
    expect(initialSurfaceRequests(recording)).toHaveLength(2);
    // 2 回目の申告が点検に届いた
    expect(reviewedSurfaces).toHaveLength(1);
    expect(reviewedSurfaces[0]?.unwritable.map((claim) => claim.requirementId)).toEqual(["R-1"]);
    // 受理した申告が了承除外になる
    expect(result.plan.accepted_unwritable.map((entry) => entry.part_id)).toEqual(["P:U-1"]);
    // 断った試行は shape_retries に残り、surface_target_attempts には足さない
    expect(result.shapeRetries).toEqual([
      {
        stage: "surface",
        check: 1,
        round: 1,
        attempt: 1,
        problems: [{ field: "unwritable[0].requirementId", code: "requirement-id-unknown" }],
      },
    ]);
    expect(result.surfaceTargetAttempts).toEqual([]);
  });

  it("2. 2 回とも一覧に無い：unmet・requirement-id-unknown で止まり、申告の点検を呼ばない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [], unwritable: [UNKNOWN_CLAIM] }),
      structured({ ambiguities: [], unwritable: [UNKNOWN_CLAIM] }),
    ]);
    let answerCalls = 0;
    let confirmCalls = 0;
    const responder: PlanResponder = {
      async answer() {
        answerCalls += 1;
        return { kind: "answers", answers: [] };
      },
      async confirm() {
        confirmCalls += 1;
        return "build";
      },
    };
    const judge = createFakeJudge({ ...catalogAnswers() });
    const spy = vi.spyOn(surfaceCheckModule, "runSurfaceCheck");
    const result = await runPlan(makePlanInput(recording.client, judge, responder));
    const reviewCalls = spy.mock.calls.length;
    spy.mockRestore();
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toContainEqual({
      field: "unwritable[0].requirementId",
      code: "requirement-id-unknown",
    });
    expect(initialSurfaceRequests(recording)).toHaveLength(2);
    expect(reviewCalls).toBe(0);
    expect(answerCalls).toBe(0);
    expect(confirmCalls).toBe(0);
    expect(result.shapeRetries.map((row) => [row.check, row.attempt])).toEqual([
      [1, 1],
      [1, 2],
    ]);
    expect(result.surfaceTargetAttempts).toEqual([]);
    // 聞き直しの文は初回のもの（ID の値を入れない）
    const secondInput = initialSurfaceRequests(recording)[1]?.input ?? "";
    const problemsBlock = secondInput.split('<data name="前回の形の問題">')[1]?.split("</data>")[0] ?? "";
    expect(problemsBlock).toContain(LIST_MESSAGE);
    expect(problemsBlock).not.toContain("R-11");
  });

  it("3. 未解決の事項の要件 ID でも、1 回目が一覧に無く 2 回目が正しい ID：呼び出し 2 回で進み点検に届く", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [UNKNOWN_AMBIGUITY], unwritable: [] }),
      structured({ ambiguities: [KNOWN_AMBIGUITY], unwritable: [] }),
      structured(questionsFor("OI-1")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    expect(initialSurfaceRequests(recording)).toHaveLength(2);
    expect(result.plan.open_issues.find((issue) => issue.id === "OI-1")?.status).toBe("resolved");
    // 断った試行は shape_retries に残り、surface_target_attempts には初回の分を足さない
    expect(result.shapeRetries.map((row) => [row.stage, row.check, row.attempt])).toEqual([["surface", 1, 1]]);
    expect(result.surfaceTargetAttempts.map((row) => row.check)).not.toContain(1);
    expect(result.surfaceTargetAttempts.every((row) => row.check === 2)).toBe(true);
  });

  it("3. 未解決の事項の要件 ID でも、2 回とも一覧に無い：unmet・requirement-id-unknown で止まる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({ ambiguities: [UNKNOWN_AMBIGUITY], unwritable: [] }),
      structured({ ambiguities: [UNKNOWN_AMBIGUITY], unwritable: [] }),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers() });
    const spy = vi.spyOn(surfaceCheckModule, "runSurfaceCheck");
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));
    const reviewCalls = spy.mock.calls.length;
    spy.mockRestore();
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toContainEqual({
      field: "ambiguities[0].requirementId",
      code: "requirement-id-unknown",
    });
    expect(initialSurfaceRequests(recording)).toHaveLength(2);
    expect(reviewCalls).toBe(0);
  });

  it("4. 制約 ID の誤りと同時なら、呼び出し 1 回で、制約の誤りで止まる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured({
        ambiguities: [],
        unwritable: [
          {
            id: "U-1",
            requirementId: "R-11",
            part: "部分 1",
            constraintIds: [],
            reason: "理由 1",
            alternative: "代案 1",
          },
        ],
      }),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers() });
    const spy = vi.spyOn(surfaceCheckModule, "runSurfaceCheck");
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));
    const reviewCalls = spy.mock.calls.length;
    spy.mockRestore();
    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    expect(result.failure?.stage).toBe("surface");
    expect(result.failure?.kind).toBe("unmet");
    expect(result.failure?.problems).toContainEqual({
      field: "unwritable[0].constraintIds",
      code: "constraint-id-missing",
    });
    expect(result.failure?.problems?.some((problem) => problem.code === "requirement-id-unknown")).toBe(false);
    expect(initialSurfaceRequests(recording)).toHaveLength(1);
    expect(reviewCalls).toBe(0);
    expect(result.shapeRetries).toEqual([]);
    expect(result.surfaceTargetAttempts).toEqual([]);
  });

  it("5. 写す関数：初回で一覧に無い ID の受理済みの申告が届いたら、1 件も写さず cannot-confirm（plan-check・unknown_reference）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    const accepted = [
      { id: "U-1", requirementId: "R-1", part: "部分 1", constraintIds: ["記録"], reason: "理由 1", alternative: "代案 1" },
      { id: "U-2", requirementId: "R-404", part: "部分 2", constraintIds: ["記録"], reason: "理由 2", alternative: "代案 2" },
    ];
    const spy = vi.spyOn(surfaceCheckModule, "runSurfaceCheck").mockResolvedValue({
      accepted,
      dropped: [],
      ambiguities: [],
      unchecked: [],
      judgments: [],
      diagnostics: [],
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_NONE));
    spy.mockRestore();
    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "plan-check", code: "unknown_reference", path: "requirements" }]);
    // 1 件目（R-1）も含めて、1 件も写さない
    const unfinished = result.unfinished;
    expect(unfinished?.requirements.map((requirement) => requirement.id)).toEqual(["R-1", "R-2"]);
    expect(unfinished?.requirements.every((requirement) => (requirement.parts ?? []).length === 0)).toBe(true);
    expect(unfinished?.acceptedUnwritable).toEqual([]);
  });

  it("5. 写す関数：差分でも一覧に無い ID の受理済みの申告が届いたら、1 件も写さず cannot-confirm", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT),
      structured(questionsFor("OI-extra")),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogAnswersFor(["R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
    });
    const accepted = [
      { id: "U-1", requirementId: "R-1", part: "部分 1", constraintIds: ["記録"], reason: "理由 1", alternative: "代案 1" },
      { id: "U-2", requirementId: "R-404", part: "部分 2", constraintIds: ["記録"], reason: "理由 2", alternative: "代案 2" },
    ];
    let calls = 0;
    const spy = vi.spyOn(surfaceCheckModule, "runSurfaceCheck").mockImplementation(async () => {
      calls += 1;
      return {
        accepted: calls === 2 ? accepted : [],
        dropped: [],
        ambiguities: [],
        unchecked: [],
        judgments: [],
        diagnostics: [],
      };
    });
    const result = await runPlan(makePlanInput(recording.client, judge, ANSWER_FIRST));
    spy.mockRestore();
    expect(result.kind).toBe("cannot-confirm");
    if (result.kind !== "cannot-confirm") return;
    expect(result.reasons).toEqual([{ source: "plan-check", code: "unknown_reference", path: "requirements" }]);
    expect(result.diffReviews[0]?.acceptedUnwritable).toBe(0);
    // 差分で増えた R:A:Q1-1 も含め、1 件も写さない（1 件目の R-1 の申告も写さない）
    const unfinished = result.unfinished;
    expect(unfinished?.requirements.every((requirement) => (requirement.parts ?? []).length === 0)).toBe(true);
    expect(unfinished?.requirements.some((requirement) => requirement.id.startsWith("R:alt:"))).toBe(false);
    expect(unfinished?.acceptedUnwritable).toEqual([]);
  });
});



// ── Issue #1060：Plan の段の上限の上書きと、判定の上限の予約 ─────────────────────

describe("Plan の段の上限の上書きと、判定の上限の予約（Issue #1060）", () => {
  const FC_SOURCE = "タスクを記録する。件数を合計する。印を出す。";
  const FC_LIST = {
    requirements: [
      { id: "R-1", text: "記録できる", quote: "タスクを記録する。", position: { start: 0, end: 9 } },
      {
        id: "R-2",
        text: "合計して印を出せる",
        quote: "件数を合計する。印を出す。",
        position: { start: 9, end: 24 },
      },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };
  it("段の上限の表を渡すと、要件・逆照合・洗い出し・質問の要求の上限が表の値になり、確かめ役は 8,192 のまま", async () => {
    const recording = createRecordingClient([
      structured(FC_LIST),
      structured({ uncovered: [{ start: 0, end: 9 }] }),
      structured(findingCarried("R-2")),
      structured(findingCarried("R-2")),
      structured(findingCarried("R-2")),
      structured(SURFACE_OUTPUT),
      structured(QUESTIONS_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswersFor(["R-1", "R-2", "R:A:Q1-1"]),
      ...coverAnswers("A:Q1-1"),
      [confirmQuestionName("S-3")]: noul(0.95),
    });
    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_FIRST, {
        source: FC_SOURCE,
        stageOutputLimits: {
          surface: 65_536,
          questions: 65_536,
          requirements: 65_536,
          "reverse-check": 32_768,
        },
      }),
    );
    expect(result.kind).toBe("confirmed");
    const requestsOfSchema = (schemaName: string) =>
      recording.structured.filter((request) => request.schemaName === schemaName);
    expect(requestsOfSchema(REQUIREMENTS_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOfSchema(REQUIREMENTS_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    expect(requestsOfSchema(REVERSE_CHECK_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOfSchema(REVERSE_CHECK_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(32_768);
    expect(requestsOfSchema(SURFACE_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOfSchema(SURFACE_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    for (const request of requestsOfSchema(SURFACE_DIFF_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    expect(requestsOfSchema(QUESTIONS_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOfSchema(QUESTIONS_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    // 確かめ役の上限は表に含めず、8,192 のまま
    expect(requestsOfSchema(FINDING_CHECK_SCHEMA_NAME)).toHaveLength(3);
    for (const request of requestsOfSchema(FINDING_CHECK_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(8_192);
  });

  it("judgeMaxOutputTokens を渡すと、判定の予約の額がその上限から計算した値になる", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_OUTPUT_CLEAR),
    ]);
    const judgeRequests: JudgeRequest[] = [];
    const inner = createFakeJudge({ ...catalogAnswers(), ...coverAnswersFor([]) });
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        judgeRequests.push(request);
        return inner.judge(request);
      },
    };
    const reserves: number[] = [];
    const originalReserve = JobBudget.prototype.reserve;
    const spy = vi.spyOn(JobBudget.prototype, "reserve").mockImplementation(function (this: JobBudget, maxCostUsd: number) {
      reserves.push(maxCostUsd);
      return originalReserve.call(this, maxCostUsd);
    });
    const result = await runPlan(
      makePlanInput(recording.client, judge, ANSWER_NONE, { judgeMaxOutputTokens: 16_384 }),
    );
    spy.mockRestore();
    expect(result.kind).toBe("confirmed");
    const firstRequest = judgeRequests[0];
    expect(firstRequest).toBeDefined();
    if (firstRequest === undefined) return;
    // 予約は包みが付ける signal・gate・onRetryStarted を足す前の要求の長さで計算する
    const { signal: _signal, gate: _gate, onRetryStarted: _onRetryStarted, ...baseRequest } = firstRequest;
    const expected = estimateJudgeMaxCostUsd({
      request: baseRequest,
      rates: RATES,
      jevRates: JEV_RATES,
      maxOutputTokens: 16_384,
    });
    const expectedDefault = estimateJudgeMaxCostUsd({
      request: baseRequest,
      rates: RATES,
      jevRates: JEV_RATES,
      maxOutputTokens: DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS,
    });
    expect(expected).not.toBe(expectedDefault);
    expect(reserves.some((value) => Math.abs(value - expected) < 1e-12)).toBe(true);
    expect(reserves.some((value) => Math.abs(value - expectedDefault) < 1e-12)).toBe(false);
  });

  it("確かめ役の口にも callTimeoutMs が渡り、確かめの呼び出しがその待ち時間で timeout になる（Issue #1066）", async () => {
    vi.useFakeTimers();
    try {
      const recording = createRecordingClient([
        structured(FC_LIST),
        structured({ uncovered: [{ start: 0, end: 9 }] }),
      ]);
      let findingCheckCalls = 0;
      let onStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        onStarted = resolve;
      });
      const base = recording.client;
      const client: LlmClient = {
        async callStructured<T>(request: LlmStructuredRequest) {
          if (request.schemaName === FINDING_CHECK_SCHEMA_NAME) {
            findingCheckCalls += 1;
            if (findingCheckCalls === 1) onStarted();
            // 1,000ms 後に carried を返す。確かめ役の口の待ち時間が短ければ、その前に打ち切られる
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => resolve(), 1_000);
              request.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                },
                { once: true },
              );
            });
            return { output: findingCarried("R-2") as T, usage: undefined };
          }
          return base.callStructured<T>(request);
        },
        callWithTools: (request: LlmToolRequest) => base.callWithTools(request),
      };
      const promise = runPlan(
        makePlanInput(client, createFakeJudge({}), ANSWER_NONE, {
          source: FC_SOURCE,
          callTimeoutMs: 100,
          limits: { ...AGENT_LIMITS, callCount: 2 },
        }),
      );
      await started;
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await promise;
      expect(result.kind).toBe("stopped");
      const entry = result.reverseCheckTrace?.findingChecks?.[0];
      expect(entry?.trials[0]?.failure).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});
