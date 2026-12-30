// Plan を 1 回流す口（04-plan-agent.md §2・§3・§6・§8。Issue #363）。
//
// P1〜P6（要件にする・逆照合・洗い出し・目録の点検・質問・答えの反映・照合と確定）を順に回し、
// **確定した仕様**まで進める。**端末にもファイルにも縛られない**——答える役（利用者）は口
// （`PlanResponder`）として外から差し込む。端末・ファイル・評価の利用者役は、この口の実装として外側に置く。
//
// 流れ：P1 要件にする・P2 逆照合（`runReverseCheckLoop`）→ P3 目録の点検（`runCatalog`）と洗い出し
// （`runSurface`）→ P4 質問（`runQuestions`）→ 往復の関数（`nextPlanStep`）で次の一歩を決める →
// 答える役の口で答えを受け取り P5 で反映する（`runAnswers`）→ …（上限は往復をまたいで数える）→
// P6 照合と確定（`runConfirm`）。**目録の点検は洗い出しより先に回す**——点検した対象・開いている事項・
// 仮に適用した既定を洗い出しに渡し、同じ決めどころの重複を抑える（Issue #419）。既定の確定は今までどおり
// 洗い出しの後（各往復の P4 の前）である。
//
// 結果は 3 つの形である：**確定した**（`checkConfirmedPlan` を通った仕様）／**確定できない**（残った
// 重大な未解決の事項）／**止まった**（予算・締切・段の失敗・答える役が「やめる」）。
//
// LLM の呼び出しは生成と同じ共通の口（`CallGateway`）を通す。判定の口は #359 の予算の包み
// （`createBudgetedJudge`）で包む。**使った額（USD）と段ごとの記録**（生成の段の記録と同じ形）を結果に
// 入れ、呼ぶ側が Build に残りの予算（`remainingUsd`）を渡せるようにする。
//
// **実 API は呼ばない。** 差し込まれた `LlmClient`・`Judge`・`PlanResponder` だけを使い、鍵もファイルも
// 環境変数も扱わない（CLAUDE.md の不変条件）。
import {
  PLAN_SPEC_SCHEMA_VERSION,
  checkConfirmedPlan,
  type ConfirmedPlan,
  type PlanAcceptedUnwritable,
  type PlanAnswerInput,
  type PlanChange,
  type PlanDecision,
  type PlanInput,
  type PlanOpenIssue,
  type PlanPart,
  type PlanProblem,
  type PlanQuestionInput,
  type PlanRequirement,
  type PlanSourceInput,
} from "@musunest/appspec-schema";
import { JobBudget, type TokenRates } from "../budget.js";
import type { BundleJudgeUsage } from "../bundle.js";
import {
  CallGateway,
  callCountsDelta,
  categorizeCallError,
  createCallGate,
  sanitizeHttpStatus,
  type AttemptCounts,
  type CallCounts,
  type RetryCounts,
  type StageOutputLimits,
} from "../call.js";
import type { Judge, JudgeAttemptSource } from "../judge.js";
import { JudgeBudgetExceededError, JudgeCallLimitExceededError, JudgeDeadlineExceededError, createBudgetedJudge, type BudgetedJudge } from "../judge-budget.js";
import { JevAdapterError } from "../judge-jev.js";
import { AGENT_LIMITS, type AgentLimits, type LimitName } from "../limits.js";
import type { LlmClient } from "../llm.js";
import { requirementTextWithQuestionContext, type RequirementList, type ReverseCheckMiss, type SourceRange } from "../pipeline.js";
import { UsageMeter, usageDelta, type FailureKind, type StageStatus, type UsageSnapshot } from "../record.js";
import type { PromptDocument, ShapeRejection, StageFailure, StageOutcome } from "../stages/prompt.js";
import { normalizeConstraintId } from "../stages/prompt.js";
import {
  emptyReverseCheckDiagnosis,
  overlappingSentences,
  runReverseCheckLoopWithOperation,
  splitSourceSentences,
  type ReverseCheckDiagnosis,
  type ReverseCheckOperation,
  type ReverseCheckTrace,
} from "../stages/reverse-check.js";
import { runAnswers, validateAnswer, type ClassifiedAnswer, type PlanAnswerDraft } from "./answers.js";
import {
  CATALOG_FACETS,
  INHERIT_FACET_KINDS,
  INHERIT_FACET_MISSES,
  ancestorAnsweredOutcome,
  ancestorDefaultOutcome,
  catalogDefaultOf,
  catalogGateQuestionName,
  catalogOpenIssue,
  inheritFacetsForAnswer,
  inheritedFacetAnswerOf,
  rootDefaultClosureOutcome,
  rootDefaultRowKindOf,
  runCatalog,
  type AncestorAnsweredRow,
  type CatalogRequirement,
  type CatalogResult,
  type CatalogRowRef,
  type CatalogTargetStatus,
  type InheritFacetCatalogTarget,
  type InheritFacetKind,
  type InheritFacetMainIssue,
  type InheritFacetMissKind,
  type InheritFacetPrevious,
  type InheritedFacet,
  type RootDefaultAnswerClosedRow,
  type RootDefaultClosureOutcome,
  type RootDefaultClosureRow,
  type UnspecifiedFacet,
} from "./catalog.js";
import {
  ancestorRequirementIdsOf,
  buildAnswerLineageRow,
  buildAnswerLineageRows,
  buildCatalogTraceRows,
  catalogTargetKey,
  surfaceAnswerLineage,
  type CatalogTrace,
  type CatalogTraceDisposition,
  type CatalogTraceRow,
} from "./catalog-trace.js";
import { runConfirm, type ConfirmProblem, type ConfirmSentenceCoverage } from "./confirm.js";
import { alsoClosesOf, assignQuestionIds, runQuestions, type PlanQuestion, type PlanSourceClosure, type QuestionCoverageRejection } from "./questions.js";
import {
  nextPlanStep,
  remainingPlanBudget,
  type PlanConfirmationAncestorClosure,
  type PlanConfirmationView,
  type PlanRemaining,
  type PlanTurn,
} from "./session.js";
import { SURFACE_RELATIONS, SURFACE_SHOWN_ID_SOURCES, runSurface, surfaceDuplicatedAmbiguityIdsOf, surfaceReusedAmbiguityIdsOf, type PlanSurface, type PlanUnwritable, type SurfaceCatalogData, type SurfaceContext, type SurfaceContextQuestionAnswer, type SurfaceIdReuseRejection, type SurfaceOutOfScopeRef, type SurfaceRelation, type SurfaceShownIdSource, type SurfaceShownIssueIds, type SurfaceTargetAttempt, type SurfaceTargetAttemptResult } from "./surface.js";
import {
  PLAN_OPEN_ISSUE_ORIGINS,
  PLAN_OPEN_ISSUE_SOURCES,
  classifyOpenIssueConflict,
  detectOpenIssueCollisions,
  resolveTargetOf,
  surfaceCheckOpenIssueId,
  type PlanOpenIssueConflictAttributionCount,
  type PlanOpenIssueConflicts,
  type PlanOpenIssueOrigin,
  type PlanOpenIssueRowAttribution,
  type PlanOpenIssueSource,
} from "./open-issues.js";
import {
  classifyJudgeException,
  runSurfaceCheck,
  type SurfaceCheckExceptionOrigin,
  type SurfaceCheckRequirement,
  type SurfaceClaimDiagnostic,
  type SurfaceJudgment,
  type SurfaceUncheckedClaim,
} from "./surface-check.js";

export type { PlanOpenIssueConflicts, PlanOpenIssueSource } from "./open-issues.js";
// 系統の導出は `catalog-trace.ts` に置く（Issue #1007）。既存の import 元を変えないよう、ここからも再輸出する。
export { surfaceAnswerLineage } from "./catalog-trace.js";

/** Plan の段（記録の `stage` に使う。生成の段とは別の一覧である） */
export const PLAN_STAGE_IDS = [
  "requirements", // P1 要件にする・P2 逆照合（`runReverseCheckLoop`）
  "catalog", // P3 目録の点検（`runCatalog`）
  "surface", // P3 洗い出し（`runSurface`）
  "surface-check", // P3 の「書けない」の申告を判定の口で点検する（`runSurfaceCheck`。Issue #432）。Plan は仕分けと裏付けを飛ばし、独立の再点検 1 回で決める（Issue #1050）
  "questions", // P4 質問を組み立てる（`runQuestions`）
  "answers", // P5 答えを反映する（`runAnswers`）
  "confirm", // P6 照合と確定（`runConfirm`）
] as const;
export type PlanStageId = (typeof PLAN_STAGE_IDS)[number];

/**
 * 判定の確率の閾値の既定（これ**未満**を未指定・未解決と見なす）。生成の
 * `UNWRITABLE_CONFIDENCE_THRESHOLD` と同じ側へ倒す。
 */
export const DEFAULT_PLAN_JUDGE_THRESHOLD = 0.6;

/**
 * Plan の段ごとの記録（生成の段の記録＝`StageRecord` と同じ形）。列挙した欄だけを持つ。
 * `stage` だけが生成の段の名前ではなく、Plan の段の名前（`PlanStageId`）である。
 */
export interface PlanStageRecord {
  readonly stage: PlanStageId;
  readonly status: StageStatus;
  readonly duration_ms: number;
  readonly calls: number;
  readonly missing_usage_calls: number;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  /** 呼び出しの試行の開始・応答・誤り・打ち切り・未着手の数（Issue #446） */
  readonly attempts: AttemptCounts;
  /**
   * 通信・形・中身の再試行の数（欄ごとの意味は `RetryCounts` の注記に同じ——通信は共通の口が実際に
   * 始めた再送の数、形・中身は検査に落ちてやり直しを決めた数。Issue #446・#478）
   */
  readonly retries: RetryCounts;
  readonly failure_kind: FailureKind | null;
}

/**
 * 段の失敗の診断に載せる、問題の分類の有限の一覧（Issue #397）。**`other` 以外は、既存の分類
 * （質問の段・答え・P6 の照合・確定した仕様の検査・上限）を保持する対応表である**——発生側が付けた
 * 分類がこの一覧にあればそれを残し、無ければ `other` にする。
 */
export const PLAN_DIAGNOSIS_CODES = [
  /** 形（欄の欠け・型違い・知らない値。質問・答え・確定した仕様の形） */
  "shape",
  // 引用（P1 要件にする・P2 逆照合）
  "quote-not-found",
  "position-mismatch",
  "uncovered-source",
  // 制約 ID の裏付け（P3 洗い出し）
  "constraint-id-missing",
  "constraint-id-unknown",
  // 洗い出しが指す要件 ID が、渡した要件の一覧（初回）か点検の対象（その往復の差分）に無い（Issue #434・#1058）
  "requirement-id-unknown",
  // P3 が、データで見せた事項 ID を新しい事項の ID に使った（形の検査で断る。Issue #464）
  "issue-id-reused",
  // P3 の 1 つの応答の中で、同じ事項 ID の未解決の事項を 2 つ以上挙げた（形の誤り。Issue #887）
  "issue-id-duplicated",
  // P3 の「書けない」の申告の点検（Issue #432）。未点検の分類（低確信・書いていない・読めない）
  "not-stated",
  "low-confidence",
  "unknown",
  // 再点検の呼び出しが（申告ごとの聞き直しでも）例外で返った（Issue #995）。判定が答えた「不明」
  // （`unknown`）と分ける——こちらは機械の側の失敗で、依頼や言葉の不足ではない
  "judge-call-failed",
  // 質問（P4）
  "question-count",
  "choices-count",
  "recommendation",
  "free-text",
  "issue-mapping",
  "duplicate-issue",
  "duplicate-question-id",
  "also-closes",
  "source-closure",
  // 依頼文で閉じる事項の引用（Issue #408。逐語でない引用の診断。どちらも形の誤りとして断る）
  "source-closure-quote",
  "source-closure-quote-whitespace",
  "question-coverage",
  // 答え（P5）
  "unknown-question",
  "unknown-choice",
  "stale-revision",
  "free-text-length",
  // P6 照合
  "uncovered-answer",
  "origin-not-answer",
  // 確定した仕様の検査（#331 の `checkPlan`）
  "unknown_reference",
  "accepted_outside_parts",
  "accepted_not_removal",
  "resolution_without_basis",
  "open_issue",
  "open_critical",
  "confirmation_expired",
  // API が返した誤りの種類（`invalidRequest.code`。既知の値だけ残す）
  "invalid_json_schema",
  "invalid_request_error",
  // 打ち切りの理由（`incomplete.reason`。既知の値だけ残す）
  "max_output_tokens",
  "content_filter",
  // 上限の種類
  "limit-request-text",
  "limit-declaration-bytes",
  "limit-call-count",
  "limit-tool-calls",
  "limit-plan-questions",
  "limit-plan-round-trips",
  "limit-other",
  // 往復の制御（`cannot-confirm` の `source: session`）
  "question-limit",
  "round-trip-limit",
  "critical-no-question",
  // 同じ ID の開いている事項の行が 2 つ以上ある（問いを出す前に止める。Issue #460）
  "duplicate-open-issue",
  // 上限のあとに重大でない事項だけが残った（既定の無い観点・自由文など。Issue #408）
  "noncritical-without-default",
  // 一覧に無いもの
  "other",
] as const;

/** 診断の問題の分類の集合（`other` にするかの判定に使う） */
const DIAGNOSIS_CODES: ReadonlySet<string> = new Set(PLAN_DIAGNOSIS_CODES);

/**
 * 診断の欄の名前を、**既知の欄と配列の位置から組み直す**（Issue #397）。生の path を写して加工しない。
 * `name[0].field` の形の各段の名前を既知の一覧（`KNOWN_FIELD_NAMES`）と照らし、無い名前は `*` に伏せる。
 * **出力に由来する ID・原文・答えの文字列は、欄の名前に入らない。**
 */
const KNOWN_FIELD_NAMES: ReadonlySet<string> = new Set([
  // Plan の仕様の欄
  "schema_version",
  "plan_id",
  "revision",
  "vocabulary_version",
  "inputs",
  "requirements",
  "open_issues",
  "decisions",
  "accepted_unwritable",
  "ambiguities",
  "requirementId",
  "confirmation",
  "sha256",
  "confirmed_at",
  "confirmed_by",
  // 入出力の欄
  "source",
  "framing",
  "unresolved",
  "questions",
  "closedBySource",
  "uncovered",
  // 要素の欄
  "id",
  "unwritable",
  "text",
  "quote",
  "position",
  "start",
  "end",
  "kind",
  "critical",
  "status",
  "value",
  "reason",
  "origin",
  "input_id",
  "change",
  "answer_id",
  "from_requirement_id",
  "question_id",
  "choice_id",
  "choices",
  "recommended",
  "choiceId",
  "allowFreeText",
  "alsoCloses",
  "openIssueId",
  "issueId",
  "parts",
  "part_id",
  "alternative_id",
  "disposition",
  "basis",
  "doc_version",
  "location",
  "constraint_id",
  "resolution",
  "decision_id",
  "constraintIds",
  "part",
  "alternative",
  // 診断の欄
  "limit",
  "invalidRequest",
  "incomplete",
  "code",
]);

/** 1 つの段の名前（`name[0][1]` の形）を、既知の欄と配列の位置から組み直す */
function safeFieldSegment(segment: string): string {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)?((?:\[\d+\]|\[\*\])*)$/.exec(segment);
  if (match === null) return "*";
  const name = match[1];
  const indices = match[2] ?? "";
  if (name === undefined || name === "") return indices === "" ? "*" : indices;
  return KNOWN_FIELD_NAMES.has(name) ? `${name}${indices}` : "*";
}

/** 診断の欄の名前を組み直す（`rawPath` に由来する値を持ち込まない） */
export function planDiagnosisField(rawPath: string): string {
  if (rawPath === "") return "";
  return rawPath.split(".").map(safeFieldSegment).join(".");
}

/** 分類を有限の一覧に写す（一覧に無いものは `other`） */
export function planDiagnosisCode(code: string | undefined): string {
  return code !== undefined && DIAGNOSIS_CODES.has(code) ? code : "other";
}

/** 上限の名前を、診断の分類に写す */
function limitDiagnosisCode(limit: LimitName): string {
  switch (limit) {
    case "requestTextChars":
      return "limit-request-text";
    case "declarationBytes":
      return "limit-declaration-bytes";
    case "callCount":
      return "limit-call-count";
    case "toolCalls":
      return "limit-tool-calls";
    case "planQuestions":
      return "limit-plan-questions";
    case "planRoundTrips":
      return "limit-plan-round-trips";
    default:
      return "limit-other";
  }
}

/** API が返した誤りの種類を、既知の一覧に写す（知らない値は `other`） */
function apiDiagnosisCode(code: string): string {
  return code === "invalid_json_schema" || code === "invalid_request_error" ? code : "other";
}

/** 打ち切りの理由を、既知の一覧に写す（知らない値は `other`） */
function incompleteDiagnosisCode(reason: string): string {
  return reason === "max_output_tokens" || reason === "content_filter" ? reason : "other";
}

/**
 * 段の失敗から、**値の中身を含まない**診断（欄の名前と分類）を取り出す（Issue #397）。生の `message`・
 * API の誤りの種類・打ち切りの理由はそのまま転記せず、有限の一覧に写す（一覧に無い値は `other`）。
 */
function diagnoseStageFailure(failure: StageFailure): readonly PlanFailureProblem[] {
  switch (failure.kind) {
    case "malformed":
    case "unmet":
      return failure.problems.map((problem) => ({
        field: planDiagnosisField(problem.field),
        code: planDiagnosisCode(problem.code),
      }));
    case "limit":
      return [{ field: "limit", code: limitDiagnosisCode(failure.limit) }];
    case "callLimit":
      return [{ field: "limit", code: limitDiagnosisCode(failure.limit) }];
    case "invalidRequest":
      return [{ field: "invalidRequest.code", code: apiDiagnosisCode(failure.code) }];
    case "incomplete":
      return [{ field: "incomplete.reason", code: incompleteDiagnosisCode(failure.reason) }];
    default:
      return [];
  }
}

/** 段の失敗の診断（欄の名前と分類。値の中身を含まない。Issue #397） */
export interface PlanFailureProblem {
  readonly field: string;
  readonly code: string;
}

/** P1/P2 のどの呼び出しで止まったか（有限の値。Issue #397・#917） */
export const PLAN_OPERATIONS = [
  "requirements",
  "reverse-check",
  "requirements-redo",
  "reverse-check-redo",
  // 引用の修復と、その後の照らし直し（Issue #917。Plan の経路だけ）
  "quote-repair",
  "reverse-check-repair",
] as const;
export type PlanOperation = (typeof PLAN_OPERATIONS)[number];

/** 早く止まった帰属（どの段の・どの種類の失敗か。P1/P2 ではどの呼び出しかも持つ） */
export interface PlanFailure {
  readonly stage: PlanStageId;
  readonly kind: FailureKind;
  /** 段の失敗の診断（形が合わない・コードの検査に合わない・上限・要求の誤り・打ち切り。Issue #397） */
  readonly problems?: readonly PlanFailureProblem[];
  /** P1/P2 で、どの呼び出しで止まったか（有限の値。Issue #397） */
  readonly operation?: PlanOperation;
}

/** 確定できなかった理由の出どころ（有限の 5 つ。Issue #397・#432） */
export const CANNOT_CONFIRM_SOURCES = [
  /** P6 の覆いの問題（覆われていない原文・使われていない答え） */
  "confirm",
  /** P6 の中の仕様の検査と、外側の確定した仕様の検査 */
  "plan-check",
  /** 逆照合で落ちが残った */
  "reverse-check",
  /** P3 の「書けない」の申告に未点検が残った（Issue #432） */
  "surface-check",
  /** 往復の制御（質問数の上限・往復数の上限・重大な事項があるのに問いが無い） */
  "session",
] as const;
export type CannotConfirmSource = (typeof CANNOT_CONFIRM_SOURCES)[number];

/** 確定できなかった理由 1 つ（**値の中身を含まない**。欄の名前はコードが組み、分類は有限の一覧。Issue #397） */
export interface CannotConfirmReason {
  readonly source: CannotConfirmSource;
  readonly code: string;
  readonly path: string;
  /**
   * 申告の点検で確定できなかったときの、**点検の番号**（1 始まり。初回が 1）。同じ問いの名前・局所の
   * 申告の添字が点検ごとに繰り返すので、どの点検かを一意に引けるようにする（Issue #434）。申告の点検
   * 以外の理由には付かない。
   */
  readonly check?: number;
}

/** 止まった理由（`declined` は答える役が「やめる」と言ったとき。それ以外は失敗の分類） */
export type PlanStopReason = "declined" | FailureKind;

/** 既定で閉じた事項 1 つ（Issue #408）。事項 ID・観点 ID・値を持つ（値はコードの定数なので記録してよい） */
export interface PlanDefaultClosure {
  /** 既定で閉じた未解決の事項の ID */
  readonly issueId: string;
  /** 当てた観点の ID */
  readonly facetId: string;
  /** 観点の定数の値（コードの定数だけ） */
  readonly value: string;
}

/**
 * 系統の祖先の文で決まっていると判定した事項 1 つ（Issue #1032）。事項 ID・観点 ID・根拠の祖先の要件 ID を
 * 持つ。**値（文）は持たない**——値と理由はコードが定めた文である。
 */
export interface PlanAncestorClosure {
  /** 系統の祖先の文で閉じた事項の ID */
  readonly issueId: string;
  /** 当てないと決めた観点の ID */
  readonly facetId: string;
  /** 根拠の祖先の要件 ID */
  readonly ancestorRequirementId: string;
  /** この規則で閉じたときだけ、条件 3 の答えの ID を持つ（#1032 の行には足さない。Issue #1043） */
  readonly answerId?: string;
}

/**
 * 系統の祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じた事項 1 つ（Issue #1051）。
 * 事項 ID・観点 ID・既定で閉じた行の要件 ID・既にある決定の ID・洗い出しが重大と付けたかを持つ。
 * **値（文）は持たない**——新しい決定も値も作らない。
 */
export interface PlanRootDefaultClosure {
  /** この規則で閉じた事項の ID */
  readonly issueId: string;
  /** 観点の ID */
  readonly facetId: string;
  /** 既定で閉じた行の要件 ID */
  readonly defaultRequirementId: string;
  /** 既にある既定の決定の ID */
  readonly decisionId: string;
  /** 洗い出しが重大と付けたか */
  readonly critical: boolean;
}

/**
 * 点検 1 回ぶんの判定の記録（Issue #432・#434）。**点検の番号**（1 始まり。初回が 1）を添える——同じ問いの
 * 名前（`plan-triage:0` など）が点検ごとに繰り返すので、どの点検の判定かを一意に引けるようにする。
 */
export interface PlanSurfaceJudgment extends SurfaceJudgment {
  /** 点検の番号（1 始まり。初回が 1、各差分で増える） */
  readonly check: number;
}

/**
 * 点検 1 回ぶんの診断（Issue #432・#434）。**点検の番号**を添える——申告の添字（`index`）は点検ごとに
 * 0 から振られるので、どの点検の申告かを一意に引けるようにする。
 */
export interface PlanSurfaceCheckDiagnostic extends SurfaceClaimDiagnostic {
  /** 点検の番号（1 始まり。初回が 1、各差分で増える） */
  readonly check: number;
}

/**
 * P3 の「書けない」の申告の点検の記録（Issue #432・#434）。**件数（受理・落とした・曖昧さへ・未点検）と、
 * 判定の記録（問いの ID・答え・確信度・モデルの版・adapter・**点検の番号**）**を持つ——申告の部分の文・
 * 理由・制約 ID の値は入れない（`02-failure-modes.md` §1）。**初回と各往復の差分の点検を連結**したもので、
 * 判定は `check` でどの点検かに一意に引ける。確定・確定できない・止まったの 3 つの結果に共通で、申告 0 件
 * なら件数も 0、記録も空である。
 */
export interface PlanSurfaceCheckSummary {
  /** 受理した申告（語彙の穴で裏付けが取れたもの）の件数 */
  readonly accepted: number;
  /** 落とした申告（問題ではない・裏付けが反する）の件数 */
  readonly dropped: number;
  /** 曖昧さと判定した申告（開いている事項に写した）の件数 */
  readonly ambiguity: number;
  /** 未点検の申告（裏付けが書いていない・確信度が閾値未満・答えが読めない）の件数 */
  readonly unchecked: number;
  /** 判定の記録（仕分けと裏付けの両方。点検の番号つき） */
  readonly judgments: readonly PlanSurfaceJudgment[];
  /**
   * 点検の段が最後まで終えたか（Issue #432）。`false` は、仕分けの途中で止まった（判定の予算が尽きた）などで
   * **全部の申告を点検し終えていない**ことを示す——申告 0 件（`accepted`・`dropped`・`ambiguity`・`unchecked`
   * がすべて 0・`judgments` も空）と区別する。**すべての点検が終えたときだけ真**である。
   */
  readonly completed: boolean;
}

/**
 * 対象外の参照の分類（有限。**モデルに選ばせず**、内部の対応でコードが決める。値は入れない。Issue #434）。
 *
 *   - `source` … 原文（`sourceInputs`）に由来する要件への参照
 *   - `previous-answer` … 前の往復の答えに由来する要件への参照
 *   - `alternative` … 了承除外の代わりの案（`accepted_unwritable.alternative_id`）への参照
 *   - `unknown` … 存在しない要件 ID
 *   - `unclassified` … 存在するが、内部の対応から分類できない（既知・分類不明）
 */
export const DIFF_OUT_OF_SCOPE_KINDS = [
  "source",
  "previous-answer",
  "alternative",
  "unknown",
  "unclassified",
] as const;
export type DiffOutOfScopeKind = (typeof DIFF_OUT_OF_SCOPE_KINDS)[number];

/** 分類別の件数（申告／曖昧さ別。Issue #434） */
export interface PlanDiffOutOfScopeKindCount {
  readonly kind: DiffOutOfScopeKind;
  readonly claims: number;
  readonly ambiguities: number;
}

/**
 * 差分点検 1 回の、**対象外の参照の記録**（Issue #434）。**値は持たず、件数と分類と添字だけ**である。
 * 原応答で対象外だった件数・コードが重複として除いた件数・重複と認めず断った件数を区別して持つ。
 */
export interface PlanDiffOutOfScopeRecord {
  /**
   * **形が正しい応答を走査したか**（Issue #434）。`false` は、応答の形が合わずに対象外の走査に届かなかった
   * ことを示す——件数の 0 が「未照合」なのか「真に 0 件」なのかを区別する。
   */
  readonly scanned: boolean;
  /** 原応答で対象外だった「書けない」の申告の件数 */
  readonly claims: number;
  /** 原応答で対象外だった未解決の事項の件数 */
  readonly ambiguities: number;
  /** コードが重複として除いた件数（申告だけ） */
  readonly deduped: number;
  /** 重複と認めず断った「書けない」の申告の件数 */
  readonly rejectedClaims: number;
  /** 断った未解決の事項の件数（曖昧さは重複と認めない） */
  readonly rejectedAmbiguities: number;
  /** 対象外の参照の分類別の件数 */
  readonly kinds: readonly PlanDiffOutOfScopeKindCount[];
  /**
   * 重複として除いた申告の、**原応答での添字**（数値だけ）。**フィルター後の F1 の添字と同一だと
   * 推測させない**——原応答と F1 の対応を、この数値だけで追えるようにする。
   */
  readonly dedupedIndexes: readonly number[];
}

/**
 * 引き継いだ観点の件数（種類ごと・観点 ID ごと。Issue #461）。**値・事項 ID・要件 ID・文・答えは
 * 入れない**——有限の種類と観点 ID と件数だけである。
 */
export interface PlanInheritedFacetCount {
  readonly kind: InheritFacetKind;
  readonly facetId: string;
  readonly count: number;
}

/** 根拠が引けず引き継がなかった件数（分類別。Issue #461） */
export interface PlanInheritMissCount {
  readonly kind: InheritFacetMissKind;
  readonly count: number;
}

/**
 * 差分点検で新しく開いた事項の出どころの種類（有限。Issue #461）。差分の点検が開く事項の出どころは、
 * 目録（`runCatalog`）・洗い出し（`runSurface`）・申告の点検（`runSurfaceCheck`）の 3 つである。
 */
export const PLAN_DIFF_OPEN_ISSUE_SOURCES = ["catalog", "surface", "surface-check"] as const;
export type PlanDiffOpenIssueSource = (typeof PLAN_DIFF_OPEN_ISSUE_SOURCES)[number];

/** 出どころ別の、開いた事項の件数（Issue #461） */
export interface PlanDiffOpenIssueSourceCount {
  readonly source: PlanDiffOpenIssueSource;
  readonly count: number;
}

/**
 * 差分点検 1 回の、**引き継ぎの記録**（Issue #461）。**値を持たず、件数と有限の分類だけ**である——
 * 引き継いだ件数（種類ごと・観点 ID ごと）・親なしの件数・親が複数で (a) だけにした件数・根拠が引けず
 * 引き継がなかった件数（分類ごと）・新しく開いた事項の出どころ別の件数を持つ。事項 ID・要件 ID・文・
 * 答えは入れない。
 */
export interface PlanInheritRecord {
  readonly facets: readonly PlanInheritedFacetCount[];
  readonly noParent: number;
  readonly multipleParents: number;
  readonly unresolved: readonly PlanInheritMissCount[];
  readonly openBySource: readonly PlanDiffOpenIssueSourceCount[];
  /** 祖先から引き継いだ件数（1 以上のときだけ欄を出す。Issue #1016） */
  readonly ancestorInherited?: number;
  /** 洗い出しの入口から引き継いだ件数（1 以上のときだけ欄を出す。Issue #1016） */
  readonly entranceInherited?: number;
  /** 間の答えの要件の目録が「決まっている」「判定不明」で辿るのを止めた件数（1 以上のときだけ。Issue #1016） */
  readonly stoppedAtIntermediate?: number;
  /** 系統の祖先が「決まっている」ので既定を当てなかった件数（1 以上のときだけ欄を出す。Issue #1021） */
  readonly defaultsNotApplied?: number;
  /** 系統の祖先の判定が「判定不明」で止め、今までどおり既定を当てた件数（1 以上のときだけ。Issue #1021） */
  readonly defaultsStoppedUnknown?: number;
}

/**
 * 差分点検 1 回の記録（Issue #434）。**値を持たず、件数だけ**である——点検した対象（その往復で増えた
 * 要件）の件数と、そこで新しく開いた事項・了承除外に加えた件数、対象外の参照の記録。往復ごとに 1 件積む。
 */
export interface PlanDiffReviewRecord {
  /** 何往復目の P5 のあとの点検か（1 始まり） */
  readonly round: number;
  /** 点検した差分の要件の件数 */
  readonly added: number;
  /** 新しく開いた事項の件数（目録・洗い出し・申告の点検の曖昧さの合計） */
  readonly openIssues: number;
  /** 了承除外（`accepted_unwritable`）に加えた件数 */
  readonly acceptedUnwritable: number;
  /** 対象外の参照の記録（値なし） */
  readonly outOfScope: PlanDiffOutOfScopeRecord;
  /** 引き継いだ観点の記録（件数と有限の分類だけ。Issue #461） */
  readonly inherit: PlanInheritRecord;
}

/**
 * 提示元ごとの、使い回しで断った ID の数（**値は入れない**。Issue #464）
 */
export interface PlanSurfaceIdReuseSourceCount {
  readonly source: SurfaceShownIdSource;
  readonly count: number;
}

/**
 * 使い回しで断った応答 1 つぶんの記録（**値は入れない**。Issue #464）。点検の**版**（初回 1、差分で増える）
 * と**試行**（1・2）ごとに、**応答の数**・断った ID の**異なる数**・**提示元ごとの ID の数**を持つ。
 * 1 回断って成功・2 回断って `malformed`・断ったあとの呼び出しの失敗や上限の停止のどの終わり方でも残る。
 * **1 つの ID が複数の提示元に当たるとき（目録の開いている事項と仮の既定など）は、各提示元に数える**
 * ——`bySource` の合計は `distinctIds` と一致しないことがある。
 */
export interface PlanSurfaceIdReuseEntry {
  /** 点検の版（初回 1、差分で増える） */
  readonly check: number;
  /** この点検での試行（1 始まり。2 回まで） */
  readonly attempt: number;
  /** この試行で受けた応答の数（この実装では常に 1） */
  readonly responses: number;
  /** 断った ID の異なる数 */
  readonly distinctIds: number;
  /** 提示元ごとの、断った ID の数（同じ ID が複数の提示元に当たれば各提示元に数える） */
  readonly bySource: readonly PlanSurfaceIdReuseSourceCount[];
}

/**
 * 照合まで届いた試行 1 つぶんの記録（**値（要件 ID・事項 ID・文）は入れない**。Issue #484）。点検の
 * **版**（初回 1、差分で増える）と**試行**（1・2）ごとに、試行の結果（形で不成立／対象の照合で不成立／
 * 受理）と、断った申告の数・事項の数・分類別の件数を持つ。**形の不成立も記録する**——件数 0 の行は、
 * 照合に届かなかったこと（未照合）を表す。共通の口の `check` が実行された試行ごとに 1 行で、`check` に
 * 届かなかった試行と未着手の試行には行を作らない（既存の段の失敗と実試行の記録で区別する）。
 */
export interface PlanSurfaceTargetAttempt {
  /** 点検の版（初回 1、差分で増える） */
  readonly check: number;
  /** この点検での試行（1 始まり。2 回まで） */
  readonly attempt: number;
  /** 試行の結果（形で不成立／対象の照合で不成立／受理） */
  readonly result: SurfaceTargetAttemptResult;
  /** 断った「書けない」の申告の件数 */
  readonly rejectedClaims: number;
  /** 断った未解決の事項の件数 */
  readonly rejectedAmbiguities: number;
  /** 断った参照の分類別の件数（`DIFF_OUT_OF_SCOPE_KINDS`。存在しない ID の `unknown` と実在の分類を分ける） */
  readonly kinds: readonly PlanDiffOutOfScopeKindCount[];
}

/**
 * 往復 1 つの終わり方（有限の 2 つ。Issue #488）。**次の一歩の判定まで進んだ行**か、**途中で止まった行**
 * かを示す。
 */
export const PLAN_ISSUE_FLOW_ENDS = [
  /** 次の一歩の判定（`nextPlanStep`）まで進んだ */
  "judged",
  /** 判定の前に途中で止まった（段の失敗・予算・締切・差分点検の確定不能など） */
  "stopped",
] as const;
export type PlanIssueFlowEnd = (typeof PLAN_ISSUE_FLOW_ENDS)[number];

/** 由来別の、新しく開いた事項の件数（Issue #488） */
export interface PlanIssueFlowOriginCount {
  readonly origin: PlanOpenIssueOrigin;
  readonly count: number;
}

/**
 * 往復 1 つで**新しく open として足した事項の件数**（Issue #488）。合計・初回の点検で開いた件数・差分の
 * 点検で開いた件数・由来別の件数を持つ。**追加時から resolved の引き継ぎはここに入れない**（別の件数）。
 */
export interface PlanIssueFlowOpened {
  readonly total: number;
  /** 初回の点検（版 1）で開いた件数 */
  readonly initial: number;
  /** 差分の点検（版 2 以降）で開いた件数 */
  readonly diff: number;
  readonly byOrigin: readonly PlanIssueFlowOriginCount[];
}

/** 往復 1 つで**実際に open から resolved へ変えた事項の件数**（閉じ方の別。Issue #488） */
export interface PlanIssueFlowClosed {
  readonly total: number;
  /** 問いの主の事項として閉じた件数 */
  readonly answerMain: number;
  /** 問いの「一緒に閉じる」事項として閉じた件数 */
  readonly alsoCloses: number;
  /** 依頼文の引用で閉じた件数 */
  readonly source: number;
  /** 許可の表の既定で閉じた件数 */
  readonly default: number;
  /** 系統の祖先の文で決まっていると判定して閉じた件数（1 以上のときだけ欄を出す。Issue #1032） */
  readonly ancestor?: number;
}

/** 終了時の、開いている事項の件数（重大・重大でない別。Issue #488） */
export interface PlanIssueFlowOpenCounts {
  readonly critical: number;
  readonly nonCritical: number;
}

/**
 * 前の答えとの関係の、系統の照合の結果（有限の 3 値。Issue #938）。`not-applicable` は `new`・`unclear`
 * の行（系統を照らさない）。`passed` は `answerId` が行の要件の答えの系統（その答え自身と祖先）に入る、
 * `failed` は入らない（落ちた行もそのまま受ける。やり直しに回さない）である。
 */
export const SURFACE_RELATION_CHECKS = ["passed", "failed", "not-applicable"] as const;
export type SurfaceRelationCheck = (typeof SURFACE_RELATION_CHECKS)[number];

/** 関係ごとの、差分の洗い出しが受理した行の件数（Issue #938） */
export interface PlanIssueFlowRelationCount {
  readonly relation: SurfaceRelation;
  readonly count: number;
}

/**
 * 差分の洗い出しが受理した行 1 つぶんの、前の答えとの関係の記録（Issue #938）。**値（事項の文）を含む**
 * ——呼ぶ側が別ファイル（`plan-surface-relation-trace.json`）にだけ書き、`plan-record.json` には写さない。
 */
export interface PlanSurfaceRelationTrace {
  /** その行を受理した往復の版 */
  readonly revision: number;
  /** 事項の ID */
  readonly issueId: string;
  /** 対象の要件の ID */
  readonly requirementId: string;
  /** 観点の ID（無ければ `null`。Issue #1051） */
  readonly facetId: string | null;
  /** 前の答えとの関係（4 値） */
  readonly relation: SurfaceRelation;
  /** 関係の相手にした答えの ID（無ければ `null`） */
  readonly answerId: string | null;
  /** 系統の照合の結果（通った／落ちた／対象外） */
  readonly check: SurfaceRelationCheck;
  /** 事項の文（申告の当たり外れを人が読むため。plan-record には入れない） */
  readonly text: string;
  /** 重大か（効いたかの確認に使う） */
  readonly critical: boolean;
}

/**
 * 往復 1 つぶんの事項の流れ（Issue #488）。版（初回 1、差分で増える）ごとに、開始時の開いている件数・
 * 新しく開いた件数（由来・初回／差分別）・実際に閉じた件数（閉じ方の別）・追加時から resolved の引き継ぎ・
 * 終了時の開いている件数（重大・重大でない別）・終わり方（判定済み／途中停止）を持つ。**事項 ID・要件 ID・
 * 文・答えは入れない**。終了時の開いている件数＝開始時の件数＋新しく開いた件数−実際に閉じた件数である。
 */
export interface PlanIssueFlowRecord {
  readonly revision: number;
  readonly startOpen: number;
  readonly opened: PlanIssueFlowOpened;
  readonly closed: PlanIssueFlowClosed;
  /** 追加時から resolved の引き継ぎの件数（開閉の収支には含めない） */
  readonly inheritedResolved: number;
  readonly endOpen: PlanIssueFlowOpenCounts;
  readonly end: PlanIssueFlowEnd;
  /**
   * 差分の洗い出しが受理した行の、前の答えとの関係ごとの件数（4 値。Issue #938）。差分の点検を回した
   * 往復だけ数える（回していない往復はすべて 0）。**文は入れない**。
   */
  readonly relations: readonly PlanIssueFlowRelationCount[];
  /** `same-as-answer`・`contradicts-answer` のうち、系統の照合で落ちた件数（Issue #938） */
  readonly relationCheckFailed: number;
}

/**
 * 終わりに残った事項の、対象の要件の種類（有限。**`DIFF_OUT_OF_SCOPE_KINDS` と同じ考え方**に、コードが
 * 対応を持たない `none` を足したもの。Issue #488）。**値・ID は入れない**。
 */
export const PLAN_REMAINING_REQUIREMENT_KINDS = [
  /** 原文に由来する要件 */
  "source",
  /** 前の往復の答えに由来する要件 */
  "previous-answer",
  /** 了承除外の代わりの案の要件 */
  "alternative",
  /** 存在しない要件 ID */
  "unknown",
  /** 存在するが、分類できない */
  "unclassified",
  /** コードが対象の要件の対応を持たない */
  "none",
] as const;
export type PlanRemainingRequirementKind = (typeof PLAN_REMAINING_REQUIREMENT_KINDS)[number];

/**
 * 終わりに残った（開いている）事項 1 つぶんの記録（Issue #488・#930）。由来・開いた往復の版・重大か・
 * 対象の要件の種類・目録の観点 ID（目録の行だけ）に、事項 ID と対象の要件 ID を足す（#930）。**文は入れない**。
 * 要件 ID はコードが持つ対応（目録・洗い出し・申告の点検）から引き、引けなければ `null` である——ID の字面や
 * 文から補わない。
 */
export interface PlanRemainingOpenIssue {
  readonly origin: PlanOpenIssueOrigin;
  /** その行を開いた往復の版 */
  readonly revision: number;
  readonly critical: boolean;
  readonly requirementKind: PlanRemainingRequirementKind;
  /** 目録の行なら観点 ID（目録の一覧から引いた値だけ。それ以外は `null`） */
  readonly facetId: string | null;
  /** 事項の ID（Issue #930） */
  readonly issueId: string;
  /** 対象の要件の ID（コードの対応から引く。引けなければ `null`。Issue #930） */
  readonly requirementId: string | null;
}

/** 形の検査に落ちた試行の問題 1 つ（欄と符号だけ。固定の文は残さない。Issue #957） */
export interface PlanShapeRetryProblem {
  readonly field: string;
  readonly code: string;
}

/** 使い回した事項 ID と、その ID をデータで見せた提示元の分類（Issue #957） */
export interface PlanShapeRetryReusedId {
  readonly id: string;
  readonly sources: readonly SurfaceShownIdSource[];
}

/**
 * 形の検査に落ちた試行 1 つぶんの記録（Issue #957）。**形に落ちた応答を受け取る既存の口**
 * （`onShapeRejected`）から組み、要求・試行の回数・結果は変えない。段・点検の番号（初回か、何回目の差分
 * か）・往復の番号・試行の番号と、問題の欄と符号の並びを持つ。洗い出しでは、その試行で使い回した ID
 * （提示元の分類つき）と、応答の中で重複した ID も添える。**本文・事項の文・要件の文は入れない。**
 */
export interface PlanShapeRetryEntry {
  readonly stage: "surface" | "questions";
  /** 点検の番号（洗い出しは初回 1・差分で増える。問いは呼び出しごとに 1 から） */
  readonly check: number;
  /** 往復の番号（そのときの仕様の版） */
  readonly round: number;
  /** 形の試行の番号（1 始まり。2 回まで） */
  readonly attempt: number;
  readonly problems: readonly PlanShapeRetryProblem[];
  /** 使い回した事項 ID（洗い出しだけ。提示元の分類つき） */
  readonly reusedIds?: readonly PlanShapeRetryReusedId[];
  /** 1 つの応答の中で重複した事項 ID（洗い出しだけ） */
  readonly duplicatedIds?: readonly string[];
}

/**
 * 問いの段の網羅の検査に落ちた試行 1 つぶんの記録（Issue #957）。**覆われなかった事項の ID の集合と、
 * そのときの件数**を持つ——問いが 0 問だったかは `questions` が 0 かで分かる。事項の文・要件の ID は
 * 入れない。往復の番号（そのときの仕様の版）と試行の番号を添える。
 */
export interface PlanQuestionCoverageMiss extends QuestionCoverageRejection {
  /** 往復の番号（そのときの仕様の版） */
  readonly round: number;
}

/**
 * 確定せずに終わった走りの、**止まった時点の一覧**（Issue #957）。要件の一覧（ID・本文・種類・出どころ・
 * 変更・部分）・決定・了承除外・開いている事項を持つ。Plan だけの結果（`plan-result.json`）の新しい欄に
 * だけ書き、`plan-record.json` には写さない。**要件の一覧が 1 度も組まれていない走り（P1・P2 で止まった）
 * と確定した走りは `null`。**
 */
export interface PlanUnfinished {
  readonly requirements: readonly PlanRequirement[];
  readonly decisions: readonly PlanDecision[];
  readonly acceptedUnwritable: readonly PlanAcceptedUnwritable[];
  readonly openIssues: readonly PlanOpenIssue[];
}

/**
 * 判定の主が落ちて落とし先へ切り替わった理由（Issue #1049）。段・出どころ・種類・状態コードと件数だけを持ち、
 * 例外の文・応答の本文・URL・鍵は持たない。同じ組は最初に出た順の 1 行にまとめる。
 */
export interface PlanJudgePrimaryFallback {
  readonly stage: PlanStageId;
  readonly origin: SurfaceCheckExceptionOrigin;
  readonly kind: string;
  readonly status: number | null;
  readonly count: number;
}

/** 3 つの結果に共通する記録（使った額・残りの額・段ごとの記録・判定の呼び出し） */
export interface PlanResultBase {
  /** 段ごとの記録（生成の段の記録と同じ形） */
  readonly stages: readonly PlanStageRecord[];
  /** 使った額（USD。LLM と判定の費用を合わせたもの） */
  readonly spentUsd: number;
  /** 残りの予算（USD。呼ぶ側が Build に渡す） */
  readonly remainingUsd: number;
  /** 判定の呼び出しの数（答えた adapter ごと）と費用（USD） */
  readonly judge: BundleJudgeUsage;
  /**
   * 判定の主が落ちて落とし先へ切り替わった理由（1 件以上のときだけ欄を出す。Issue #1049）。確定・確定できない・
   * 止まったの 3 つの結果に共通で、段ごとに出どころ・種類・状態コードの同じ組を 1 行にまとめる。
   */
  readonly judgePrimaryFallbacks?: readonly PlanJudgePrimaryFallback[];
  /**
   * 判定の包みの台帳（名乗りごとの実試行の数。jev・llm・fake・unknown の 4 欄。1 件以上のときだけ欄を出す。Issue #1049）。
   */
  readonly judgeAttemptsByAdapter?: Readonly<Record<JudgeAttemptSource, number>>;
  /** 依頼文で閉じた事項（往復の記録に残す。04 §3 P4・Issue #370） */
  readonly closedBySource: readonly PlanSourceClosure[];
  /** 許可の表の既定で閉じた事項（04 §3・Issue #408） */
  readonly closedByDefault: readonly PlanDefaultClosure[];
  /**
   * 系統の祖先の文で決まっていると判定して閉じた事項（1 以上のときだけ欄を出す。Issue #1032）。**値（文）は
   * 持たない**——事項 ID・観点 ID・根拠の祖先の要件 ID だけである。
   */
  readonly closedByAncestor?: readonly PlanAncestorClosure[];
  /**
   * 系統の祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じた事項（1 以上のときだけ欄を
   * 出す。Issue #1051）。`closedByAncestor` の直後に置く。**値（文）は持たない**——新しい決定も値も
   * 作らず、既にある既定の決定の ID を持つ。
   */
  readonly closedByRootDefault?: readonly PlanRootDefaultClosure[];
  /**
   * P1/P2 の往復ごとの逆照合の落ちの内訳（種類ごと・出どころごと。Issue #430）。確定・確定できない・
   * 止まったの 3 つの結果に共通で、P1/P2 で止まったときは、止まるまでに得た往復の分だけを持つ。
   * **値は件数だけ**である（落ちの文言・引用・位置は入れない。`02-failure-modes.md` §1）。
   */
  readonly requirementsDiagnosis: ReverseCheckDiagnosis;
  /**
   * P1/P2 の逆照合の往復ごとの診断（一覧の全体・その SHA-256・会話の生の範囲と行き先・コードの落ち。
   * Issue #919）。確定・確定できない・止まったの 3 つの結果に共通で、途中で止まったときは終えた往復の分だけを
   * 持つ。**判定・やり直し・持ち越し・P3 以降の入力には使わない**。`plan-record.json` には写さず、呼ぶ側
   * （`cli.ts`）が別の診断ファイルに書く。
   */
  readonly reverseCheckTrace?: ReverseCheckTrace;
  /**
   * P3 の「書けない」の申告の点検の記録（受理・落とした・曖昧さへ・未点検の件数と、判定の記録。Issue #432）。
   * 値（申告の部分の文・理由・制約 ID）は入れない。**往復の記録（`plan-record.json`）に載せる要約**である。
   */
  readonly surfaceCheck: PlanSurfaceCheckSummary;
  /**
   * P3 の申告 1 件ずつの診断（申告の添字・要件 ID・部分・理由・制約 ID・文書の版と、点検の段階・分類・
   * adapter・確信度・根拠 ID。Issue #432）。**受理・落とした・途中停止のどれも**残す——呼ぶ側（`cli.ts`）が
   * 別の診断ファイルに書く。`plan-record.json`（`surfaceCheck`）には入れない。
   */
  readonly surfaceCheckDiagnostics: readonly PlanSurfaceCheckDiagnostic[];
  /**
   * 差分点検（各往復の P5 のあと、その往復で増えた要件だけを掛けた目録・洗い出し・申告の点検）の記録
   * （Issue #434）。往復ごとに 1 件。**値を持たず件数だけ**である。増えた要件が 0 件の往復では積まない。
   */
  readonly diffReviews: readonly PlanDiffReviewRecord[];
  /**
   * 同じ ID の開いている事項の行の衝突の記録（**値を持たず件数と有限の分類だけ**。Issue #460）。衝突した
   * ID の件数・衝突した行の件数（既存の出どころ × 追加の出どころの組ごと）・解決の対象が 0 行だった件数・
   * 衝突を検出した往復の版を持つ。事項 ID・要件 ID・文・答えは入れない。
   */
  readonly openIssueConflicts: PlanOpenIssueConflicts;
  /**
   * 使い回しで断った応答の記録（版・試行・応答の数・異なる数・提示元ごとの数。**値は入れない**。
   * Issue #464）。確定・確定できない・止まったの 3 つの結果に共通で、断った件が無ければ空である。断った
   * あとに確定・停止したときも、**最終の失敗の欄（`failure`）とは別**に、ここへ残す。
   */
  readonly surfaceIdReuse: readonly PlanSurfaceIdReuseEntry[];
  /**
   * 照合まで届いた試行 1 つずつの記録（版・試行・結果・断った申告の数・事項の数・分類別の件数。**値は
   * 入れない**。Issue #484）。照合を渡した点検（差分の洗い出し）の、共通の口の `check` が実行された
   * 試行ごとに 1 行を残す。照合を渡した点検が無ければ空である。
   */
  readonly surfaceTargetAttempts: readonly PlanSurfaceTargetAttempt[];
  /**
   * 差分の洗い出しが受理した行 1 つずつの、前の答えとの関係の記録（Issue #938）。往復の版・事項の ID・
   * 対象の要件 ID・関係・答えの ID・系統の照合の結果・事項の文・重大かを持つ。**値（事項の文）を含むので、
   * `plan-record.json` には写さない**——呼ぶ側（`cli.ts`）が別のファイル（`plan-surface-relation-trace.json`）に
   * だけ書く。行き先（開く・閉じる）は変えない。
   */
  readonly surfaceRelationTrace: readonly PlanSurfaceRelationTrace[];
  /**
   * 往復ごとの事項の流れ（版ごとの、開いた・閉じた・残りの件数。Issue #488）。確定・確定できない・止まった
   * の 3 つの結果に共通で、途中で止まった行も観測済みの分を残す。**値は入れず、件数と有限の分類だけ**。
   */
  readonly issueFlow: readonly PlanIssueFlowRecord[];
  /**
   * 終わりに残った（開いている）事項 1 つずつの記録（由来・開いた往復の版・重大か・対象の要件の種類・
   * 目録の観点 ID・事項 ID・対象の要件 ID。Issue #488・#930）。**文は入れない**——事項の文・答えの文・
   * 要件の文は含まない。
   */
  readonly remainingOpenIssues: readonly PlanRemainingOpenIssue[];
  /**
   * 受理した答え 1 つずつの、閉じた事項の記録（Issue #930）。答えの ID・問いの ID・答えた往復の版・
   * 答え由来の要件 ID と、主の事項・`alsoCloses` のうち閉じた行（事項 ID・閉じ方・対象の要件 ID・観点 ID）
   * を持つ。**文は入れない**。閉じる対象が見つからなかった ID は `closed` に入れない。
   */
  readonly answerClosures: readonly PlanAnswerClosure[];
  /**
   * P6 の文ごとの覆いの記録（文番号と覆いの分類。Issue #488）。**P6 まで届かなければ空の並び**である。
   * 値（原文の文・引用・ID）は入れない。
   */
  readonly confirmCoverage: readonly ConfirmSentenceCoverage[];
  /**
   * 形の検査に落ちた試行 1 つずつの記録（段・点検・往復・試行の番号と、問題の欄・符号。Issue #957）。
   * **形に 1 度も落ちなかった走りは空の並び**で、`shapeRetryUnobserved` と対で「未実行」と区別する。
   * 洗い出しでは、使い回した・重複した事項 ID も添える（ID は Plan の記録に載せてよい）。
   */
  readonly shapeRetries: readonly PlanShapeRetryEntry[];
  /**
   * 形の検査に**届かなかった**段（Issue #957）。段が ok で返ったか、形に落ちた応答を受け取った
   * （`onShapeRejected` が 1 度でも呼ばれた）ときだけ「観測した」と数える——応答の前に門（予算・締切・
   * 呼び出しの上限）や通信で終わった段は、形に落ちなかった 0 件ではなく未観測としてここに入る。
   * 段に届かなかった走り（P1・P2 で止まったなど）もここに入る。
   */
  readonly shapeRetryUnobserved: readonly ("surface" | "questions")[];
  /**
   * 問いの段の網羅の検査に落ちた試行 1 つずつの記録（覆われなかった ID と件数。Issue #957）。
   * **覆いの検査に 1 度も落ちなかった走りは空の並び**である。
   */
  readonly questionCoverageMisses: readonly PlanQuestionCoverageMiss[];
  /**
   * 確定せずに終わった走りの、止まった時点の一覧（Issue #957）。要件の一覧が 1 度も組まれていない走り
   * （P1・P2 で止まった）と確定した走りは `null`。**Plan だけの結果にだけ書き、`plan-record.json` には
   * 写さない**（要件・事項の本文を持つ）。
   */
  readonly unfinished?: PlanUnfinished | null;
  /**
   * 目録の判定の値と、答え由来の要件の系統の根の記録（Issue #1007）。**値（要件の文・問い・答え・事項の文）
   * を持たず、ID・観点 ID・数・有限の分類だけ**である。確定・確定できない・止まったの 3 つの結果に共通で、
   * 途中で止まった走りもそこまでの行を持つ。**`plan-record.json`・`plan-result.json` には写さない**——
   * 呼ぶ側（`cli.ts`）が別のファイル（`plan-catalog-trace.json`）にだけ書く。
   */
  readonly catalogTrace?: CatalogTrace;
  /**
   * 差分点検が目録と洗い出しへ**渡した入力**の写し（Issue #1008）。差分点検 1 回ごとに 1 行（往復の版・
   * 点検の版・目録へ渡した要件の一覧・洗い出しへ渡したデータ・その時点の事項の索引）。**渡した値のまま**で、
   * 欄の名前も付け替えない——探針がそのまま段の関数へ渡すためである。**値（要件の文・問い・答え・事項の文）
   * を含む**ので、`plan-record.json`・`plan-result.json` には写さない——呼ぶ側（`cli.ts`）が別のファイル
   * （`plan-diff-input-trace.json`）にだけ書く。差分点検が無い走りは空の並び、途中で止まった走りはそこまで
   * の写しを持つ。
   */
  readonly diffInputTrace?: readonly PlanDiffInputTrace[];
}

/** 依頼文で閉じた事項から作る `decisions` の ID の頭（確認の画面が「依頼文で決めたこと」を見分ける） */
export const SOURCE_CLOSURE_DECISION_PREFIX = "D:source:" as const;

/** その `decisions` が、依頼文で閉じた事項から作られたものか */
export function isSourceClosureDecision(decision: PlanDecision): boolean {
  return decision.id.startsWith(SOURCE_CLOSURE_DECISION_PREFIX);
}

/** 許可の表の既定で閉じた事項から作る `decisions` の ID の頭（決定の ID は安定した形。Issue #408） */
export const DEFAULT_DECISION_PREFIX = "D:default:" as const;

/** 既定で閉じた事項の決定の ID（`D:default:<事項 ID>`。事項 ID から安定して決まる） */
export function defaultDecisionId(issueId: string): string {
  return `${DEFAULT_DECISION_PREFIX}${issueId}`;
}

/**
 * 系統の祖先の文で決まっていると判定して閉じた事項から作る `decisions` の ID の頭
 * （`D:ancestor:<事項 ID>`。Issue #1032）。
 */
export const ANCESTOR_DECISION_PREFIX = "D:ancestor:" as const;

/** 系統の祖先の文で閉じた事項の決定の ID（事項 ID から安定して決まる。Issue #1032） */
export function ancestorDecisionId(issueId: string): string {
  return `${ANCESTOR_DECISION_PREFIX}${issueId}`;
}

/** その `decisions` が、系統の祖先の文で閉じた事項から作られたものか（Issue #1032） */
export function isAncestorClosureDecision(decision: PlanDecision): boolean {
  return decision.id.startsWith(ANCESTOR_DECISION_PREFIX);
}

/**
 * 系統の祖先の文で閉じた決定の値（**コードが定めた文だけ**。依頼文・答えの本文・要件の文は入れない。
 * Issue #1032）。
 */
export function ancestorDecisionValue(ancestorRequirementId: string): string {
  return `依頼文と祖先の要件 ${ancestorRequirementId} の文で決まっているとおり`;
}

/**
 * 系統の祖先の文で閉じた決定の理由（**コードが定めた文だけ**。Issue #1032）。目録へ渡す要件の文には
 * 問いの文脈が含まれるので、そのことを文に書く（O-n4）。
 */
export function ancestorDecisionReason(ancestorRequirementId: string, facetId: string): string {
  return `目録が系統の祖先の要件 ${ancestorRequirementId} の上で、依頼文と要件の文（問いの文脈を含む）からこの観点を「決まっている」と判定した（観点: ${facetId}）`;
}

/** 引き継いだ観点の決定の ID の頭（`D:inherit:<事項 ID>`。Issue #461） */
export const INHERIT_DECISION_PREFIX = "D:inherit:" as const;

/** 引き継いだ観点の決定の理由に置く固定文（親の事項 ID を添える。Issue #461） */
export const INHERIT_DECISION_REASON = "答えが解いた観点（親の要件で決まっている）を引き継いだ" as const;

/** Plan を 1 回流した結果（3 つの形） */
export type PlanResult =
  | ({ readonly kind: "confirmed"; readonly plan: ConfirmedPlan } & PlanResultBase)
  | ({
      readonly kind: "cannot-confirm";
      readonly openIssues: readonly PlanOpenIssue[];
      /** 確定できなかった理由（全件。値の中身を含まない。Issue #397） */
      readonly reasons: readonly CannotConfirmReason[];
    } & PlanResultBase)
  | ({ readonly kind: "stopped"; readonly reason: PlanStopReason; readonly failure: PlanFailure | null } & PlanResultBase);

/**
 * 照合に渡す、事項 1 つの文脈（04 §9・Issue #444）。観点（`facetId`）と参照先の要件（`requirement`）は、
 * **無ければ明示的に `null`** である——ID の字面（`OI:catalog:` などの接頭辞）や問いの文の印象から補わない。
 */
export interface PlanAnswerIssueContext {
  readonly id: string;
  readonly text: string;
  /** コードが目録から作った事項だけが持つ観点の ID（無ければ `null`） */
  readonly facetId: string | null;
  /** その事項が指す要件（ID と文）。その時点の一覧から引く（無ければ `null`） */
  readonly requirement: { readonly id: string; readonly text: string } | null;
}

/**
 * 答えが事項を閉じたときの閉じ方（2 つ。Issue #930）。`main` は問いの主の事項、`also` は「一緒に閉じる」事項。
 */
export const PLAN_ANSWER_CLOSURE_HOWS = ["main", "also"] as const;
export type PlanAnswerClosureHow = (typeof PLAN_ANSWER_CLOSURE_HOWS)[number];

/**
 * 答えが閉じた事項 1 つぶんの記録（**文は入れない**。Issue #930）。事項 ID・閉じ方・対象の要件 ID・目録の
 * 観点 ID（目録の行だけ）を持つ。要件 ID はコードが持つ対応から引き、引けなければ `null` である。
 */
export interface PlanAnswerClosureIssue {
  readonly issueId: string;
  readonly how: PlanAnswerClosureHow;
  readonly requirementId: string | null;
  readonly facetId: string | null;
}

/**
 * 受理した答え 1 つぶんの、閉じた事項の記録（**文は入れない**。Issue #930）。答えの ID・問いの ID・答えた
 * 往復の版・答え由来の要件 ID（`R:<答えの ID>` が一覧にあればその ID。無ければ `null`）と、閉じた事項の並び
 * （主の事項と `alsoCloses` のうち、**閉じる対象が見つかった行だけ**）を持つ。
 */
export interface PlanAnswerClosure {
  readonly answerId: string;
  readonly questionId: string;
  /** 答えた往復の版 */
  readonly revision: number;
  readonly answerRequirementId: string | null;
  readonly closed: readonly PlanAnswerClosureIssue[];
}

/**
 * 差分の洗い出しが申告した関係を、行の要件の答えの系統と照らす（Issue #938。**形の検査の後の、コードの
 * 照合**——新しい呼び出しも、やり直しも作らない）。`same-as-answer`・`contradicts-answer` だけが対象で、
 * `answerId` が系統（`R:X` の `X` 自身と祖先）に入れば `passed`、入らなければ `failed`。`new`・`unclear`
 * は `not-applicable`。**落ちた行もそのまま受ける**（行き先は変えない）。
 */
export function checkSurfaceAnswerLineage(input: {
  readonly requirementId: string;
  readonly relation: SurfaceRelation;
  readonly answerId: string | null;
  readonly answerClosures: readonly PlanAnswerClosure[];
}): SurfaceRelationCheck {
  if (input.relation !== "same-as-answer" && input.relation !== "contradicts-answer") return "not-applicable";
  if (input.answerId === null) return "failed";
  return surfaceAnswerLineage(input.requirementId, input.answerClosures).includes(input.answerId)
    ? "passed"
    : "failed";
}

// ── 差分点検が目録と洗い出しへ渡した入力の写し（Issue #1008）──────────────────────────
//
// 探針の入力を作るため、差分点検が**実際に渡した値**を、渡した値のまま残す（記録だけの直し。判定と
// LLM・判定へ送る要求は変えない）。**欄の名前を付け替えない**——探針がそのまま段の関数へ渡すためである。
// 写しは JSON にできる値だけにする（関数・`undefined` を入れない）。**新しく作るファイル
// `plan-diff-input-trace.json` にだけ書き、既存の記録には写さない。**

/**
 * 差分点検の入口で控えた、事項の索引の 1 行（Issue #1008）。**値（事項の文）は持たない**——ID・状態・
 * 由来・対象の要件 ID・観点 ID だけである。コードが対応を持たない欄は `null` にする。
 */
export interface PlanDiffInputIssueRow {
  /** 事項 ID */
  readonly issueId: string;
  /** 状態（`open`・`resolved`） */
  readonly status: string;
  /** 由来（有限。`unresolved`・`surface`・`catalog`・`surface-check`・`contradiction`・`inherit`） */
  readonly origin: PlanOpenIssueOrigin;
  /** 対象の要件 ID（コードが対応を持たなければ `null`） */
  readonly requirementId: string | null;
  /** 目録の観点 ID（目録の行だけ。無ければ `null`） */
  readonly facetId: string | null;
}

/** 洗い出しへ渡したデータ一式（渡した値のまま。Issue #1008） */
export interface PlanDiffInputSurface {
  /** 点検の対象の一覧（`runSurface` の `list`） */
  readonly list: RequirementList;
  /** 目録の点検の結果（`runSurface` の `catalog`） */
  readonly catalog: SurfaceCatalogData;
  /** 参照用の文脈（`runSurface` の `context`。初回の経路は無いので省く） */
  readonly context?: SurfaceContext;
  /** 出力に許す要件 ID（`runSurface` の `targetRequirementIds`） */
  readonly targetRequirementIds: readonly string[];
  /** データで見せた事項 ID（`runSurface` の `shownIssueIds`） */
  readonly shownIssueIds: SurfaceShownIssueIds;
}

/**
 * 受理した申告の控え 1 つ（**JSON にできる値だけ**。Issue #1008）。`changeKey` は無いとき `null` にする
 * ——JSON に `undefined` を入れないためである。`runDiffSurfaceFromTrace` が実走と同じ再申告除外を
 * 組み立てるのに使う。
 */
export interface PlanDiffInputRecheckClaim {
  readonly requirementId: string;
  readonly partId: string;
  readonly part: string;
  readonly reason: string;
  readonly alternative: string;
  readonly alternativeId: string;
  readonly constraintIds: readonly string[];
  readonly requirementText: string;
  /** 変更の版（無ければ `null`） */
  readonly changeKey: string | null;
  readonly docVersion: string;
}

/**
 * 差分点検の入口の時点の、**再申告除外の判定に要る要件の写し**（**JSON にできる値だけ**。Issue #1008）。
 * `isAcceptedUnwritableDuplicate` と `diffChangeKey` が読む欄だけを持つ——`id`・要件の文・部分・変更の情報
 * である。**`origin.quote`（原文の引用）は写さない**——要件 1 件が依頼全体を引用することがあり、依頼文を
 * 新しいファイルへ持ち込むためである（`origin` と `kind` は再申告除外の判定に使わない）。
 */
export interface PlanDiffInputRecheckRequirement {
  readonly id: string;
  /** 要件の文（`snapshot.requirementText` と照らす） */
  readonly text: string;
  readonly parts: readonly PlanPart[];
  /** 変更の情報（`diffChangeKey` と照らす。無ければ省く） */
  readonly change?: PlanChange;
}

/**
 * 差分点検の入口の時点の、**再申告除外の判定材料**（**JSON にできる値だけ**。Issue #1008）。実走の
 * `dropClaim`（`isAcceptedUnwritableDuplicate`）を、写しから同じように組み立てるために持つ。値（要件の
 * 文・部分の文）を含むが、**新しいファイルにだけ書く**。**原文の引用（`origin.quote`）と依頼文は写さない。**
 */
export interface PlanDiffInputRecheck {
  /** 差分点検の入口の時点の全要件（再申告の判定に要る欄だけ） */
  readonly requirements: readonly PlanDiffInputRecheckRequirement[];
  /** その時点の了承除外 */
  readonly acceptedUnwritable: readonly PlanAcceptedUnwritable[];
  /** 受理した申告の控え */
  readonly snapshots: readonly PlanDiffInputRecheckClaim[];
  /** 文書（語彙）の版 */
  readonly docVersion: string;
}

/** 差分点検 1 回ごとの写し（Issue #1008） */
export interface PlanDiffInputTrace {
  /** 往復の版（そのときの仕様の `revision`） */
  readonly round: number;
  /** 点検の版（初回の目録が 1。差分で増える。洗い出しの記録の版と同じ数え方） */
  readonly check: number;
  /** 目録へ渡した要件の一覧（ID と文。渡した値のまま） */
  readonly catalogRequirements: readonly CatalogRequirement[];
  /** 差分点検の入口の時点の事項の索引（深い写し。後の往復で閉じても書き換わらない） */
  readonly issues: readonly PlanDiffInputIssueRow[];
  /** 再申告除外の判定材料（差分点検の入口の時点） */
  readonly recheck: PlanDiffInputRecheck;
  /**
   * 洗い出しへ渡したデータ（渡した値のまま）。**洗い出しの入力が用意できた時点で足す**——目録で止まった
   * 走りは持たない（`undefined`）。
   */
  readonly surface?: PlanDiffInputSurface;
}

/**
 * 差分点検の入口（目録を呼ぶ**前**）の写しを組む（**純粋な関数**。Issue #1008）。渡すのは、走りの中で
 * 段へ渡す値そのものである——ここで組み直さない。**JSON にできる値だけ**を深い写しにする。洗い出しの
 * 入力は、用意できた時点で `withPlanDiffInputSurface` で同じ行に足す。
 */
export function buildPlanDiffInputTrace(input: {
  readonly round: number;
  readonly check: number;
  readonly catalogRequirements: readonly CatalogRequirement[];
  readonly issues: readonly PlanDiffInputIssueRow[];
  readonly recheck: PlanDiffInputRecheck;
}): PlanDiffInputTrace {
  return {
    round: input.round,
    check: input.check,
    catalogRequirements: input.catalogRequirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text,
    })),
    issues: input.issues.map((row) => ({
      issueId: row.issueId,
      status: row.status,
      origin: row.origin,
      requirementId: row.requirementId,
      facetId: row.facetId,
    })),
    recheck: copyDiffRecheck(input.recheck),
  };
}

/**
 * 差分点検の写しに、**洗い出しへ渡すデータ**を足す（**純粋な関数**。Issue #1008）。洗い出しの入力が
 * 用意できた時点で呼ぶ。渡した値のまま（欄の名前も付け替えない）を深い写しにする。
 */
export function withPlanDiffInputSurface(
  trace: PlanDiffInputTrace,
  surface: {
    readonly list: RequirementList;
    readonly catalog: SurfaceCatalogData;
    readonly context?: SurfaceContext;
    readonly targetRequirementIds: readonly string[];
    readonly shownIssueIds: SurfaceShownIssueIds;
  },
): PlanDiffInputTrace {
  return {
    ...trace,
    surface: {
      list: copyDiffRequirementList(surface.list),
      catalog: copyDiffCatalogData(surface.catalog),
      ...(surface.context === undefined ? {} : { context: copyDiffContext(surface.context) }),
      targetRequirementIds: surface.targetRequirementIds.slice(),
      shownIssueIds: copyDiffShownIssueIds(surface.shownIssueIds),
    },
  };
}

/** 再申告除外の判定材料の深い写し（**JSON にできる値だけ**。Issue #1008） */
function copyDiffRecheck(recheck: PlanDiffInputRecheck): PlanDiffInputRecheck {
  return {
    requirements: recheck.requirements.map((requirement) => narrowDiffRequirementFields(requirement)),
    acceptedUnwritable: recheck.acceptedUnwritable.map(copyDiffAcceptedUnwritable),
    snapshots: recheck.snapshots.map((snapshot) => ({
      requirementId: snapshot.requirementId,
      partId: snapshot.partId,
      part: snapshot.part,
      reason: snapshot.reason,
      alternative: snapshot.alternative,
      alternativeId: snapshot.alternativeId,
      constraintIds: snapshot.constraintIds.slice(),
      requirementText: snapshot.requirementText,
      changeKey: snapshot.changeKey === null ? null : snapshot.changeKey,
      docVersion: snapshot.docVersion,
    })),
    docVersion: recheck.docVersion,
  };
}

/**
 * 要件から再申告除外の判定に要る欄だけを取り出す（Issue #1008）。**`origin` と `kind` は写さない**——
 * 再申告除外の判定に使わず、`origin.quote` が依頼文を持ち込むためである。`undefined` の欄は持たない。
 */
function narrowDiffRequirementFields(requirement: {
  readonly id: string;
  readonly text: string;
  readonly parts: readonly PlanPart[];
  readonly change?: PlanChange;
}): PlanDiffInputRecheckRequirement {
  const change = requirement.change;
  return {
    id: requirement.id,
    text: requirement.text,
    parts: requirement.parts.map((part) => ({
      id: part.id,
      text: part.text,
      disposition: part.disposition,
      ...(part.alternative_id === undefined ? {} : { alternative_id: part.alternative_id }),
    })),
    ...(change === undefined
      ? {}
      : {
          change: {
            kind: change.kind,
            ...(change.from_requirement_id === undefined ? {} : { from_requirement_id: change.from_requirement_id }),
            answer_id: change.answer_id,
          },
        }),
  };
}

/** 了承除外の深い写し（Issue #1008） */
function copyDiffAcceptedUnwritable(entry: PlanAcceptedUnwritable): PlanAcceptedUnwritable {
  return {
    part_id: entry.part_id,
    alternative_id: entry.alternative_id,
    basis: {
      doc_version: entry.basis.doc_version,
      location: entry.basis.location,
      constraint_id: entry.basis.constraint_id,
    },
  };
}

/** 要件の一覧の深い写し（Issue #1008） */
function copyDiffRequirementList(list: RequirementList): RequirementList {
  return {
    requirements: list.requirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text,
      quote: requirement.quote,
      position: { start: requirement.position.start, end: requirement.position.end },
      ...(requirement.parts === undefined
        ? {}
        : {
            parts: requirement.parts.map((part) => ({
              id: part.id,
              text: part.text,
              disposition: part.disposition,
            })),
          }),
    })),
    ...(list.framing === undefined
      ? {}
      : {
          framing: list.framing.map((frame) => ({
            quote: frame.quote,
            position: { start: frame.position.start, end: frame.position.end },
          })),
        }),
    decisions: list.decisions.slice(),
    unresolved: list.unresolved.slice(),
    ...(list.positionCorrections === undefined ? {} : { positionCorrections: list.positionCorrections }),
  };
}

/** 目録の点検の結果の深い写し（Issue #1008） */
function copyDiffCatalogData(catalog: SurfaceCatalogData): SurfaceCatalogData {
  return {
    targets: catalog.targets.map((target) => ({
      requirementId: target.requirementId,
      facetId: target.facetId,
      status: target.status,
    })),
    openIssues: catalog.openIssues.map((issue) => ({
      id: issue.id,
      requirementId: issue.requirementId,
      facetId: issue.facetId,
      text: issue.text,
    })),
    defaults: catalog.defaults.map((entry) => ({
      issueId: entry.issueId,
      requirementId: entry.requirementId,
      facetId: entry.facetId,
      value: entry.value,
      reason: entry.reason,
    })),
  };
}

/** 参照用の文脈の深い写し（Issue #1008） */
function copyDiffContext(context: SurfaceContext): SurfaceContext {
  return {
    requirements: context.requirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text,
      origin: requirement.origin,
    })),
    decisions: context.decisions.map((decision) => ({
      id: decision.id,
      subject: decision.subject,
      value: decision.value,
      reason: decision.reason,
    })),
    acceptedUnwritable: context.acceptedUnwritable.map((entry) => ({
      part_id: entry.part_id,
      alternative_id: entry.alternative_id,
      basis: {
        doc_version: entry.basis.doc_version,
        location: entry.basis.location,
        constraint_id: entry.basis.constraint_id,
      },
    })),
    questionsAndAnswers: context.questionsAndAnswers.map((entry) => ({
      questionId: entry.questionId,
      question: entry.question,
      answerId: entry.answerId,
      answer: entry.answer,
    })),
  };
}

/** データで見せた事項 ID の深い写し（Issue #1008） */
function copyDiffShownIssueIds(shown: SurfaceShownIssueIds): SurfaceShownIssueIds {
  return {
    catalog: shown.catalog.slice(),
    defaults: shown.defaults.slice(),
    inherited: shown.inherited.slice(),
    decisions: shown.decisions.slice(),
    ...(shown.existing === undefined ? {} : { existing: shown.existing.slice() }),
  };
}

/**
 * 差分点検の**写し**から、目録の段（`runCatalog`）をそのまま呼ぶ（Issue #1008）。探針が記録した入力から
 * 同じ要求を再現できるかを、走りと同じ組み立てで確かめるための入口である。渡す口（判定・client）は呼ぶ側が
 * 用意する——**この関数は判定の中身を決めない**。
 */
export async function runDiffCatalogFromTrace(input: {
  readonly trace: PlanDiffInputTrace;
  readonly judge: Judge;
  readonly source: string;
  readonly threshold: number;
}): Promise<CatalogResult> {
  return runCatalog({
    requirements: input.trace.catalogRequirements,
    judge: input.judge,
    source: input.source,
    threshold: input.threshold,
  });
}

/**
 * 差分点検の**写し**から、洗い出しの段（`runSurface`）をそのまま呼ぶ（Issue #1008）。渡した値のまま
 * （欄の名前も付け替えない）を `runSurface` の入力に写し、**実走と同じ照合と再申告除外**を掛ける——
 * `targetRequirementIds` と `dropClaim` を渡すので、`runSurface` の `check` の中で
 * `checkSurfaceTargets` が走る（Issue #484）。文書・client は呼ぶ側が用意する。
 */
export async function runDiffSurfaceFromTrace(input: {
  readonly trace: PlanDiffInputTrace;
  readonly documents: readonly PromptDocument[];
  readonly gateway: CallGateway;
}): Promise<StageOutcome<PlanSurface>> {
  const surface = input.trace.surface;
  if (surface === undefined) throw new Error("差分点検の写しに洗い出しの入力がありません（目録で止まった走り）");
  const targetIds = asTargetRequirementIds(surface.targetRequirementIds);
  const dropClaim = acceptedDuplicateClaimOf(input.trace.recheck);
  return runSurface({
    list: surface.list,
    documents: input.documents,
    gateway: input.gateway,
    catalog: surface.catalog,
    ...(surface.context === undefined ? {} : { context: surface.context }),
    ...(targetIds === undefined ? {} : { targetRequirementIds: targetIds }),
    dropClaim,
    shownIssueIds: surface.shownIssueIds,
  });
}

/**
 * 再申告除外の判定材料（JSON にできる値だけ）から、実走と同じ `dropClaim` を組み立てる（Issue #1008）。
 * **純粋な関数 `isAcceptedUnwritableDuplicate` をそのまま使う**——写しの中の値だけで判定する。写しには
 * `origin`・`kind` が無い（依頼文を持ち込まないため）ので、判定に使わない欄は空の値で補う。
 */
function acceptedDuplicateClaimOf(recheck: PlanDiffInputRecheck): (claim: PlanUnwritable) => boolean {
  const requirements: readonly PlanRequirement[] = recheck.requirements.map((requirement) => ({
    id: requirement.id,
    text: requirement.text,
    // 判定に使わない欄。`origin` の引用は空にする（依頼文を写しへ持ち込まない）
    kind: "existence",
    origin: { input_id: "", quote: "" },
    ...(requirement.change === undefined ? {} : { change: requirement.change }),
    parts: requirement.parts,
  }));
  const snapshots: readonly AcceptedClaimSnapshot[] = recheck.snapshots.map((snapshot) => ({
    ...snapshot,
    changeKey: snapshot.changeKey === null ? undefined : snapshot.changeKey,
  }));
  return (claim: PlanUnwritable): boolean =>
    isAcceptedUnwritableDuplicate({
      claim,
      requirements,
      acceptedUnwritable: recheck.acceptedUnwritable,
      snapshots,
      docVersion: recheck.docVersion,
    });
}

/** 出力に許す要件 ID の並びを、`runSurface` の型（空でない並び）へ写す（空なら省く） */
function asTargetRequirementIds(ids: readonly string[]): readonly [string, ...string[]] | undefined {
  const [first, ...rest] = ids;
  return first === undefined ? undefined : [first, ...rest];
}

/** 問い 1 つぶんの照合の文脈（Issue #444）。`main` は主の事項、`alsoCloses` は一緒に閉じる事項 */
export interface PlanAnswerQuestionContext {
  /** 照合の対象の問い（問いの版は `question.revision`） */
  readonly question: PlanQuestion;
  readonly main: PlanAnswerIssueContext;
  readonly alsoCloses: readonly PlanAnswerIssueContext[];
}

/**
 * 答える役に渡す、質問の束と残り（04 §9・Issue #444）。**照合に要る文脈と版**まで広げた——いまの Plan の
 * 版（`revision`）と、問いごとの事項の文脈（主の事項・一緒に閉じる事項・観点・参照先の要件）である。
 * **新しい LLM の呼び出しは足さない**——今の Plan の状態から読める値だけを渡す。
 */
export interface PlanAnswerRequest {
  readonly questions: readonly PlanQuestion[];
  readonly remaining: PlanRemaining;
  /** いまの Plan の版（問いの版と照合して、古い版の問いを断る） */
  readonly revision: number;
  /** 問いごとの照合の文脈（`questions` と同じ並び・同じ長さ） */
  readonly issues: readonly PlanAnswerQuestionContext[];
}

/** 答える役の答え（問いごとの答え、または「全部推奨で進める」） */
export type PlanAnswerOutcome =
  | { readonly kind: "answers"; readonly answers: readonly PlanAnswerDraft[] }
  | { readonly kind: "all-recommended" };

/** 確認の画面への答え（「これで作る」か「やめる」） */
export type PlanConfirmOutcome = "build" | "stop";

/**
 * 答える役の口（port。04 §2・§7）。端末・ファイル・評価の利用者役は、この口の実装として**外側**に置く。
 *
 *   - `answer` … 質問の束と残り（質問の数・往復の数）を受け取り、答えか「全部推奨で進める」を返す
 *   - `confirm` … 確認の画面に出すもの（元の依頼との差分・書けないことと代わりの案）を受け取り、
 *     「これで作る」か「やめる」を返す
 */
export interface PlanResponder {
  answer(request: PlanAnswerRequest): Promise<PlanAnswerOutcome>;
  confirm(view: PlanConfirmationView): Promise<PlanConfirmOutcome>;
}

/** `runPlan` が受け取るもの（端末にもファイルにも縛られない） */
export interface PlanRunInput {
  /** 依頼文（原文） */
  readonly source: string;
  /** 信頼する文書（契約・語彙の意味・語彙の台帳）。呼ぶ側が文字列で渡す */
  readonly documents: readonly PromptDocument[];
  /** 素の LLM の呼び出し（adapter）。**この file は鍵も環境変数も触らない** */
  readonly client: LlmClient;
  /** 判定の口（Jev・LLM・偽物。試験は偽物を差し込む） */
  readonly judge: Judge;
  /**
   * **再点検専用の Luna の口**（Issue #432）。渡すと、これを同じ Plan 予算で包み、P3 の未確定の申告の
   * 再点検の宛先にする。渡さなければ `judge.fallback` を使い、それも無ければ再点検しない（未点検に残す）
   * ——合成した口をもう一度呼ぶと主（Jev）が答え直すだけなので、主を再点検には使わない。
   */
  readonly recheckJudge?: Judge;
  /** 答える役の口（端末・ファイル・評価の利用者役は外側に置く） */
  readonly responder: PlanResponder;
  /** Plan の費用の上限（USD。呼ぶ側が Plan と Build で分けて渡す。§8） */
  readonly budgetUsd: number;
  /** トークンの単価（コードに埋め込まない） */
  readonly rates: TokenRates;
  /** いまの時刻（ミリ秒）。時計は差し込む（試験は固定する） */
  readonly now: () => number;
  /** 締切（ミリ秒。この時刻で打ち切る） */
  readonly deadline: number;
  /** 推論の effort（段の出力の上限と、呼び出しごとの timeout の基準を決める） */
  readonly effort: string;
  /** 仕様の ID（`plan_id`） */
  readonly planId: string;
  /** P3 が照らした文書（語彙）の版（`vocabulary_version`） */
  readonly vocabularyVersion: string;
  /** 確認した人（`confirmed_by`） */
  readonly confirmedBy: string;
  /** 上限（既定は `AGENT_LIMITS`） */
  readonly limits?: AgentLimits;
  /** 呼び出し 1 回ごとの timeout の基準（ミリ秒）。指定しなければ effort から出す */
  readonly callTimeoutMs?: number;
  /** 判定の確率の閾値（既定は `DEFAULT_PLAN_JUDGE_THRESHOLD`） */
  readonly judgeThreshold?: number;
  /** 自由入力の長さの上限（既定は `AGENT_LIMITS.planFreeTextChars`） */
  readonly freeTextMax?: number;
  /** 判定の呼び出しの出力の上界（予約に使う。既定は判定の adapter の既定） */
  readonly judgeMaxOutputTokens?: number;
  /**
   * 段の出力の上限の上書きの表（段 → 値。Issue #1060）。**共通の口の任意の引数**として渡す——段の
   * コードに provider やモデルの分岐を足さない。表に無い段は今の値のまま（確かめ役は 8,192 のまま）。
   */
  readonly stageOutputLimits?: StageOutputLimits;
}

/**
 * Plan の経路だけが立てる逆照合の選択（Issue #956）。**Plan と探針が同じものを使う**——探針の側へ
 * 値を写すと、Plan が選択を足したときに古い写しを送る。値は今までの Plan の経路と同じである。
 */
export interface PlanReverseCheckSelections {
  /** 落ちが来歴だけのときは、全体の作り直しではなく引用の修復を使う（Issue #917） */
  readonly quoteRepair: true;
  /** 対応の意味の基準を 3 つの P2 すべてに足す（Issue #925） */
  readonly meaningRule: true;
  /** 全体の作り直しの後、有効な引用と位置を前の一覧の値に戻す（Issue #942） */
  readonly keepValidProvenance: true;
  /** 条件の指摘の詳細を求める派生 schema を 3 つの P2 すべてに使う（Issue #948） */
  readonly observeConditionFindings: true;
  /** 条件を本文へ残す原則を、初回と全体の作り直しの 2 つの P1 に足す（Issue #964） */
  readonly conditionRule: true;
  /** P2 の会話の指摘を、別の呼び出しで 1 件ずつ最大 3 回確かめる（Issue #967） */
  readonly findingCheck: true;
}

/**
 * Plan と探針が共有する逆照合の選択（Issue #956）。値は Plan の経路のものである。
 * **値は Plan と探針で同時にだけ変える**——探針の p1・loop・修復の byte 一致の試験が見る。
 */
export const PLAN_REVERSE_CHECK_SELECTIONS: PlanReverseCheckSelections = {
  quoteRepair: true,
  meaningRule: true,
  keepValidProvenance: true,
  observeConditionFindings: true,
  conditionRule: true,
  findingCheck: true,
};

/** 早く止まる合図（`runPlan` の中だけで使う） */
class PlanStop extends Error {
  readonly failure: PlanFailure;
  constructor(failure: PlanFailure) {
    super(`段 ${failure.stage} で止まりました（${failure.kind}）`);
    this.name = "PlanStop";
    this.failure = failure;
  }
}

/**
 * 同じ ID の open の行が 2 つ以上あるのに解決しようとした合図（Issue #460）。問いを出す前の衝突の停止で
 * 先に止まる設計なので、ここへ来るのは不変条件の破れである。同じ理由（`duplicate-open-issue`）で止める。
 */
class PlanOpenIssueConflictStop extends Error {
  constructor() {
    super("同じ ID の開いている事項が 2 つ以上あります");
    this.name = "PlanOpenIssueConflictStop";
  }
}

/** 段の失敗を、記録の失敗の分類に写す（run.ts と同じ扱い） */
function stageFailureToKind(failure: StageFailure): FailureKind {
  switch (failure.kind) {
    case "limit":
      return "limit";
    case "deadline":
      return "deadline";
    case "budget":
      return "budget";
    case "callLimit":
      return "call-limit";
    case "timeout":
      return "timeout";
    case "network":
      return "network";
    case "http":
      return "http";
    case "balance":
      return "balance";
    case "malformed":
      return "malformed";
    case "refused":
      return "refused";
    case "toolArguments":
      return "tool-arguments";
    case "invalidRequest":
      return "invalid-request";
    case "incomplete":
      return "incomplete";
    case "unknown":
      return "unknown";
    case "unmet":
      return "unmet";
  }
}

/**
 * 段の失敗を、記録の帰属（`PlanFailure`）に写す（Issue #397）。段の失敗の診断（欄の名前と分類。
 * **値の中身を含まない**）と、P1/P2 のときだけどの呼び出しか（`operation`）を付ける。
 */
function planFailureOf(
  stage: PlanStageId,
  failure: StageFailure,
  operation?: ReverseCheckOperation,
): PlanFailure {
  const problems = diagnoseStageFailure(failure);
  return {
    stage,
    kind: stageFailureToKind(failure),
    ...(problems.length === 0 ? {} : { problems }),
    ...(operation === undefined ? {} : { operation }),
  };
}

/** 質問を、確定した仕様の入力（`PlanQuestionInput`）に写す */
function toQuestionInput(question: PlanQuestion): PlanQuestionInput {
  const recommended = question.recommended ?? { choiceId: question.choices[0]?.id ?? "", reason: "" };
  return {
    id: question.id,
    kind: "question",
    open_issue_id: question.openIssueId,
    text: question.text,
    choices: question.choices.map((choice) => ({ id: choice.id, text: choice.text })),
    recommended: { choice_id: recommended.choiceId, reason: recommended.reason },
  };
}

/** 答え 1 つを、確定した仕様の入力（`PlanAnswerInput`）に写す。選択肢か自由入力のちょうど一方を持つ */
function toAnswerInput(answer: PlanAnswerDraft): PlanAnswerInput | undefined {
  if (answer.choiceId !== undefined) {
    return { id: answer.id, kind: "answer", question_id: answer.questionId, choice_id: answer.choiceId };
  }
  if (answer.freeText !== undefined && answer.freeText !== "") {
    return { id: answer.id, kind: "answer", question_id: answer.questionId, free_text: answer.freeText };
  }
  return undefined;
}

/** 答えから増えた要件（「足した」の関係と、答えの出どころを持つ） */
function answerRequirement(answerId: string, text: string): PlanRequirement {
  return {
    id: `R:${answerId}`,
    text,
    kind: "constraining",
    origin: { input_id: answerId, quote: text },
    change: { kind: "added", answer_id: answerId },
    parts: [],
  };
}

/** 答えが指す要件の文（選択肢に当たるなら選択肢の文、そうでなければ自由入力） */
function requirementTextOf(answer: ClassifiedAnswer, question: PlanQuestion): string {
  if (answer.choiceId !== undefined) {
    const choice = question.choices.find((candidate) => candidate.id === answer.choiceId);
    if (choice !== undefined) return choice.text;
  }
  return answer.freeText ?? question.text;
}

/** 差分の点検の対象の選択の結果（Issue #434） */
export type PlanDiffSelection =
  | { readonly kind: "targets"; readonly targets: readonly PlanRequirement[] }
  /** 変更・削除が指す元の要件を解決できなかった（確定させない側に倒す） */
  | { readonly kind: "unresolved" };

/**
 * 要件の `change` を、**点検済みを数える鍵**に写す（Issue #434）。ID だけでは、同じ ID の要件が後の
 * 答えで変更・削除されても「点検済み」と見なされてしまう——**答えと変更の関係**（変更の種類・答えの ID・
 * 元の要件の ID）まで含めて区別する。`change` を持たない要件は `undefined`（点検の対象にならない）。
 */
export function diffChangeKey(requirement: PlanRequirement): string | undefined {
  const change = requirement.change;
  if (change === undefined) return undefined;
  const from = change.from_requirement_id ?? "";
  return `${requirement.id}\u0000${change.kind}\u0000${change.answer_id}\u0000${from}`;
}

/**
 * **その往復で増えた・変わった要件**を選ぶ（Issue #434）。点検の対象にするのは、まだ点検していない
 * `change` 付きの要件だけである。**点検済みは ID ではなく `diffChangeKey` で数える**——同じ ID の要件が
 * 後の答えで変更・削除されると、鍵が変わるので、また対象になる。
 *
 *   - `added` … その要件自身を対象にする
 *   - `changed`・`removed` … **元の要件 ID（`change.from_requirement_id`）を引く**。引けても引けなくても
 *     その要件自身を対象にするが、**引けない（欄が無い・知らない ID）ときは `unresolved`** にして、
 *     呼ぶ側が確定させない側に倒す（点検の対象を勝手に作らない）
 *
 * **同じ入力からは同じ結果になる純粋な関数**である。
 */
export function selectDiffRequirements(
  requirements: readonly PlanRequirement[],
  reviewedKeys: ReadonlySet<string>,
): PlanDiffSelection {
  const known = new Set(requirements.map((requirement) => requirement.id));
  const targets: PlanRequirement[] = [];
  for (const requirement of requirements) {
    const change = requirement.change;
    if (change === undefined) continue;
    const key = diffChangeKey(requirement);
    if (key !== undefined && reviewedKeys.has(key)) continue;
    if (change.kind !== "added") {
      const from = change.from_requirement_id;
      if (typeof from !== "string" || from === "" || !known.has(from)) return { kind: "unresolved" };
    }
    targets.push(requirement);
  }
  return { kind: "targets", targets };
}

/** 差分点検 1 回の記録の、書き込み用の中身（Issue #434）。結果に写すときに分類別に組み直す */
interface MutableDiffReview {
  round: number;
  added: number;
  openIssues: number;
  acceptedUnwritable: number;
  scanned: boolean;
  claims: number;
  ambiguities: number;
  deduped: number;
  rejectedClaims: number;
  rejectedAmbiguities: number;
  kinds: Map<DiffOutOfScopeKind, { claims: number; ambiguities: number }>;
  dedupedIndexes: number[];
  /** 引き継いだ観点の件数（種類 × 観点 ID。Issue #461） */
  inheritKinds: Map<string, number>;
  inheritNoParent: number;
  inheritMultipleParents: number;
  inheritMisses: Map<InheritFacetMissKind, number>;
  /** 祖先から引き継いだ件数・洗い出しの入口から引き継いだ件数・辿るのを止めた件数（Issue #1016） */
  inheritAncestor: number;
  inheritEntrance: number;
  inheritStopped: number;
  /** 既定を当てなかった件数・判定不明で止めた件数（Issue #1021） */
  defaultsNotApplied: number;
  defaultsStoppedUnknown: number;
  openBySource: Map<PlanDiffOpenIssueSource, number>;
}

/** 往復 1 つぶんの事項の流れの、書き込み用の中身（Issue #488）。結果に写すときに分類別に組み直す */
interface MutableIssueFlowRow {
  revision: number;
  startOpen: number;
  openedTotal: number;
  openedInitial: number;
  openedDiff: number;
  openedByOrigin: Map<PlanOpenIssueOrigin, number>;
  closedAnswerMain: number;
  closedAlsoCloses: number;
  closedSource: number;
  closedDefault: number;
  /** 系統の祖先の文で決まっていると判定して閉じた件数（Issue #1032） */
  closedAncestor: number;
  inheritedResolved: number;
  endOpen: PlanIssueFlowOpenCounts | null;
  end: PlanIssueFlowEnd | null;
  /** 差分の洗い出しが受理した行の、関係ごとの件数（Issue #938） */
  relations: Map<SurfaceRelation, number>;
  /** 系統の照合で落ちた件数（Issue #938） */
  relationCheckFailed: number;
}

/** 受理した申告 1 つぶんの控え（重複の照合に使う。Issue #434） */
export interface AcceptedClaimSnapshot {
  readonly requirementId: string;
  /** 受理して要件に付けた部分の ID（現在の対応と一致することの証明に使う） */
  readonly partId: string;
  readonly part: string;
  readonly reason: string;
  readonly alternative: string;
  /** 受理して作った代わりの案の要件 ID（現在の対応と一致することの証明に使う） */
  readonly alternativeId: string;
  /**
   * 受理した時点の制約 ID。**保存用に 1 回だけ正規化した値**である（`runSurface` が返す値。呼ぶ側は
   * もう正規化しない。Issue #434・D2）。
   */
  readonly constraintIds: readonly string[];
  /** 受理した時点の要件の文（変わっていないことの確認） */
  readonly requirementText: string;
  /** 受理した時点の変更の版（`diffChangeKey`。変わっていないことの確認） */
  readonly changeKey: string | undefined;
  /** 受理した時点の文書（語彙）の版 */
  readonly docVersion: string;
}

/**
 * 受理した「書けない」の申告を、部分の ID と代わりの案の要件 ID に写す（Issue #1047）。元の申告 ID から
 * `P:<ID>` と `R:alt:<ID>` を組み、**どちらも未使用ならそのまま**返す。片方でも使用済みなら、`#2`・`#3`… を
 * 順に試し、両方が未使用になる最小の番号を両方の後ろに付ける。**純粋な関数**である。
 */
export function acceptedUnwritableIdsOf(input: {
  readonly claimId: string;
  readonly usedPartIds: ReadonlySet<string>;
  readonly usedRequirementIds: ReadonlySet<string>;
}): { readonly partId: string; readonly alternativeId: string } {
  const basePartId = `P:${input.claimId}`;
  const baseAlternativeId = `R:alt:${input.claimId}`;
  if (!input.usedPartIds.has(basePartId) && !input.usedRequirementIds.has(baseAlternativeId)) {
    return { partId: basePartId, alternativeId: baseAlternativeId };
  }
  for (let suffix = 2; ; suffix += 1) {
    const partId = `${basePartId}#${suffix}`;
    const alternativeId = `${baseAlternativeId}#${suffix}`;
    if (!input.usedPartIds.has(partId) && !input.usedRequirementIds.has(alternativeId)) {
      return { partId, alternativeId };
    }
  }
}

/**
 * 対象外の「書けない」の申告が、**受理済みの申告の正確な再申告**か（§3 の 2・3。Issue #434）。
 * 完全一致を部分一致・空白除去・意味の推測へ広げない。部分 ID の接頭辞やモデル作の申告 ID を正本にせず、
 * `parts` と `accepted_unwritable` の実際の参照で引く。**純粋な関数**である。
 *
 * `claim.constraintIds` は**保存用に 1 回だけ正規化した値**として受け取る（もう正規化しない。D2）。
 * 正規化は一般の文字列で冪等でないため、二重に正規化すると別の既知集合を同一視してしまう。
 */
export function isAcceptedUnwritableDuplicate(input: {
  readonly claim: PlanUnwritable;
  readonly requirements: readonly PlanRequirement[];
  readonly acceptedUnwritable: readonly PlanAcceptedUnwritable[];
  readonly snapshots: readonly AcceptedClaimSnapshot[];
  readonly docVersion: string;
}): boolean {
  const { claim, requirements, acceptedUnwritable, snapshots, docVersion } = input;
  // §3 の 2：現在存在する一意な要件を指し、同じ部分文が accepted_removal の部分に完全一致し、
  // その part_id に受理済みの了承除外が一意に対応し、対応する代案も存在すること
  const matches = requirements.filter((requirement) => requirement.id === claim.requirementId);
  if (matches.length !== 1) return false;
  const requirement = matches[0];
  if (requirement === undefined) return false;
  const parts = requirement.parts.filter(
    (part) => part.disposition === "accepted_removal" && part.text === claim.part,
  );
  if (parts.length !== 1) return false;
  const part = parts[0];
  if (part === undefined) return false;
  // §3 の 2（D3）：**全要件**を通じて当該 part_id の出現が一意で、それが対象要件の当該部分であること。
  // ほかの要件・別の部分が同じ part_id を持つなら、重複と認めない。
  const sameIdParts = requirements.flatMap((one) => one.parts.filter((candidate) => candidate.id === part.id));
  if (sameIdParts.length !== 1) return false;
  const entries = acceptedUnwritable.filter((entry) => entry.part_id === part.id);
  if (entries.length !== 1) return false;
  const entry = entries[0];
  if (entry === undefined) return false;
  if (requirements.filter((one) => one.id === entry.alternative_id).length !== 1) return false;
  // §3 の 3：受理した元の申告と、部分文・理由・代案は完全一致、要件 ID は一致、制約集合は同値。
  // **受理した控えの対応（part_id・代わりの案の ID）が、現在の了承除外の対応と一致する**こと（D3）。
  const snapshot = snapshots.find(
    (one) =>
      one.requirementId === claim.requirementId &&
      one.partId === part.id &&
      one.part === claim.part &&
      one.reason === claim.reason &&
      one.alternative === claim.alternative &&
      one.alternativeId === entry.alternative_id &&
      sameStringSet(one.constraintIds, claim.constraintIds),
  );
  if (snapshot === undefined) return false;
  // 受理時から、要件の内容・変更の版と、文書の版が変わっていないこと
  if (snapshot.docVersion !== docVersion) return false;
  if (snapshot.requirementText !== requirement.text) return false;
  if (snapshot.changeKey !== diffChangeKey(requirement)) return false;
  return true;
}

/** 文字列の集合が等しいか（順序と重複は無視。空・追加・欠落は等しくない。Issue #434） */
function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

/** 差分点検の記録を、結果の形（分類別の件数を組み直す）に写す（Issue #434） */
function finalizeDiffReview(review: MutableDiffReview): PlanDiffReviewRecord {
  return {
    round: review.round,
    added: review.added,
    openIssues: review.openIssues,
    acceptedUnwritable: review.acceptedUnwritable,
    outOfScope: {
      scanned: review.scanned,
      claims: review.claims,
      ambiguities: review.ambiguities,
      deduped: review.deduped,
      rejectedClaims: review.rejectedClaims,
      rejectedAmbiguities: review.rejectedAmbiguities,
      kinds: DIFF_OUT_OF_SCOPE_KINDS.map((kind) => ({
        kind,
        claims: review.kinds.get(kind)?.claims ?? 0,
        ambiguities: review.kinds.get(kind)?.ambiguities ?? 0,
      })),
      dedupedIndexes: review.dedupedIndexes.slice(),
    },
    // 引き継ぎの記録を、有限の分類ごとに組み直す（種類と観点 ID の順で決まる。Issue #461）
    inherit: {
      facets: INHERIT_FACET_KINDS.flatMap((kind) =>
        [...review.inheritKinds.keys()]
          .filter((key) => key.startsWith(`${kind}\u0000`))
          .map((key) => key.slice(kind.length + 1))
          .sort()
          .map((facetId) => ({
            kind,
            facetId,
            count: review.inheritKinds.get(`${kind}\u0000${facetId}`) ?? 0,
          })),
      ),
      noParent: review.inheritNoParent,
      multipleParents: review.inheritMultipleParents,
      unresolved: INHERIT_FACET_MISSES.map((kind) => ({
        kind,
        count: review.inheritMisses.get(kind) ?? 0,
      })),
      openBySource: PLAN_DIFF_OPEN_ISSUE_SOURCES.map((source) => ({
        source,
        count: review.openBySource.get(source) ?? 0,
      })),
      // 新しい欄は、該当するときだけ出す（0 件の走りの記録を変更前と同じにする。Issue #1016）
      ...(review.inheritAncestor === 0 ? {} : { ancestorInherited: review.inheritAncestor }),
      ...(review.inheritEntrance === 0 ? {} : { entranceInherited: review.inheritEntrance }),
      ...(review.inheritStopped === 0 ? {} : { stoppedAtIntermediate: review.inheritStopped }),
      ...(review.defaultsNotApplied === 0 ? {} : { defaultsNotApplied: review.defaultsNotApplied }),
      ...(review.defaultsStoppedUnknown === 0 ? {} : { defaultsStoppedUnknown: review.defaultsStoppedUnknown }),
    },
  };
}

/**
 * 答える役から受け取った答えの ID を、コードが組み直す（`A:<組み直した質問 ID>`。Issue #405）。
 *
 * **現在の束にある質問を指し、版が現在のもの**の答えだけを組み直す。質問 ID・版・選択肢 ID は補正しない
 * （合わない答えは今までどおり P5 の検査で断る）。組み直す前に、既存の `validateAnswer` で検査し、
 * **問題の無いものだけ**組み直す——空の答えの ID など、不合格の答えは補正せずそのまま渡し、既存の検査の
 * 順と分類で断らせ、判定・入力・要件・事項の解決に採らせない。同じ質問に 2 つ以上の答えが来たら、
 * **黙って 1 つを選ばず**、その質問の答えを全部断る（要件にせず、事項は開いたまま）。
 */
function rebuildAnswerIds(
  questions: readonly PlanQuestion[],
  answers: readonly PlanAnswerDraft[],
  revision: number,
  freeTextMax: number | undefined,
): readonly PlanAnswerDraft[] {
  const countByQuestion = new Map<string, number>();
  for (const answer of answers) {
    countByQuestion.set(answer.questionId, (countByQuestion.get(answer.questionId) ?? 0) + 1);
  }
  const rebuilt: PlanAnswerDraft[] = [];
  for (const answer of answers) {
    if ((countByQuestion.get(answer.questionId) ?? 0) > 1) continue;
    const problems = validateAnswer({
      questions,
      revision,
      answer,
      ...(freeTextMax === undefined ? {} : { freeTextMax }),
    });
    rebuilt.push(problems.length > 0 ? answer : { ...answer, id: `A:${answer.questionId}` });
  }
  return rebuilt;
}

/**
 * 逆照合で残った**引用にまつわる落ち**（引用が原文に無い・位置が 1 か所に決まらない。Issue #382）。
 * これが残ったまま Plan を確定させない——`run.ts` が同じ落ちを未達として数えるのと揃える。
 */
function quoteMissesOf(misses: readonly ReverseCheckMiss[]): readonly ReverseCheckMiss[] {
  return misses.filter((miss) => miss.kind === "quote-not-found" || miss.kind === "position-mismatch");
}

/** 逆照合の落ちを、確定できなかった理由（`source: reverse-check`）に写す（Issue #397） */
function reverseCheckReasons(misses: readonly ReverseCheckMiss[]): readonly CannotConfirmReason[] {
  return misses.map((miss) => ({
    source: "reverse-check" as const,
    code: planDiagnosisCode(miss.kind),
    path:
      miss.kind === "uncovered-source"
        ? "source[*]"
        : `requirements[*].${miss.kind === "quote-not-found" ? "quote" : "position"}`,
  }));
}

/**
 * P3 の「書けない」の申告の点検で未点検が残ったことを、確定できなかった理由（`source: surface-check`）に
 * 写す（Issue #432・#434）。**値の中身（部分の文・理由・制約 ID）を含まない**——`path` は添字つきの欄の名前
 * （`unwritable[<番号>]`）をコードが組み、`code` は有限の分類（`not-stated`・`low-confidence`・`unknown`）。
 * **点検の番号**（`check`。1 始まり）も添えて、どの点検の申告かを一意に引けるようにする。
 */
function surfaceCheckReasons(
  unchecked: readonly SurfaceUncheckedClaim[],
  check: number,
): readonly CannotConfirmReason[] {
  return unchecked.map((claim) => ({
    source: "surface-check" as const,
    code: planDiagnosisCode(claim.code),
    path: `unwritable[${claim.index}]`,
    check,
  }));
}

/** P6 の覆いの問題を、確定できなかった理由（`source: confirm`）に写す（Issue #397） */
function confirmReasons(problems: readonly ConfirmProblem[]): readonly CannotConfirmReason[] {
  return problems.map((problem) => ({
    source: "confirm" as const,
    code: planDiagnosisCode(problem.code),
    path: planDiagnosisField(problem.path),
  }));
}

/**
 * 確定した仕様の検査の問題を、確定できなかった理由（`source: plan-check`）に写す（Issue #397）。
 * **P6 の中の検査（`planProblems`）と外側の検査（`checkConfirmedPlan`）の重なりだけ**を、同じ
 * `source`・`code`・`path` の組で 1 件にまとめる（`path` が違えば別件として残す）。
 */
function planCheckReasons(problems: readonly PlanProblem[]): readonly CannotConfirmReason[] {
  const seen = new Set<string>();
  const reasons: CannotConfirmReason[] = [];
  for (const problem of problems) {
    const code = planDiagnosisCode(problem.code);
    const path = planDiagnosisField(problem.path);
    const key = `${code}\0${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reasons.push({ source: "plan-check", code, path });
  }
  return reasons;
}

/**
 * 往復の制御で確定できなかった理由（`source: session`）を、有限の `code` で区別する（Issue #397・#408）。
 * 残った事項が**重大でないものだけ**なら `noncritical-without-default`（既定の無い観点・自由文など。
 * 既定で閉じられないまま上限に触れた）。重大な事項が残れば、質問の数の上限・往復の数の上限・
 * 重大な事項があるのに問いが無い、を今までどおり分ける。**重大な事項の理由を非重大の分類に置き換えない。**
 */
export function sessionCannotConfirmReason(
  turns: readonly PlanTurn[],
  openIssues: readonly PlanOpenIssue[],
): CannotConfirmReason {
  const open = openIssues.filter((issue) => issue.status === "open");
  if (open.length > 0 && open.every((issue) => !issue.critical)) {
    return { source: "session", code: "noncritical-without-default", path: "open_issues" };
  }
  const remaining = remainingPlanBudget(turns);
  const code =
    remaining.questions <= 0
      ? "question-limit"
      : remaining.roundTrips <= 0
        ? "round-trip-limit"
        : "critical-no-question";
  return { source: "session", code, path: "open_issues" };
}

/**
 * Plan を 1 回流す（04 §2・§3・§6・§8）。
 *
 * 段を決まった順に回し、答える役の口が答えたら答えを反映し、往復の上限（合わせて 10 問・3 往復）まで
 * 進める。上限のあとも重大な未解決の事項が残れば「確定できない」、確認で「やめる」なら「止まった」、
 * 予算・締切・段の失敗でも「止まった」を返す。**確定した仕様は `checkConfirmedPlan` を通ったものだけ**を
 * 「確定した」として返す。
 */
export async function runPlan(input: PlanRunInput): Promise<PlanResult> {
  const limits = input.limits ?? AGENT_LIMITS;
  const threshold = input.judgeThreshold ?? DEFAULT_PLAN_JUDGE_THRESHOLD;
  const meter = new UsageMeter();
  const budget = new JobBudget(input.budgetUsd);
  // 生成と判定で共有する実試行の門（Issue #432）。生成の呼び出し・その再試行・判定の呼び出し・Jev→Luna の
  // 切り替え・独立した再点検が、**同じ 1 つの数**で締切と総呼び出し数に掛かる。
  const gate = createCallGate({ now: input.now, deadline: input.deadline, limit: limits.callCount });
  const wrappedClient = meter.wrap(input.client);
  const gateway = new CallGateway({
    client: wrappedClient,
    budget,
    rates: input.rates,
    now: input.now,
    deadline: input.deadline,
    limits,
    effort: input.effort,
    gate,
    // 形の誤りの種類を段の記録に残す（Issue #783・#1049）。確かめ役の口（findingCheckGateway）には渡さない
    recordMalformedKinds: true,
    ...(input.callTimeoutMs === undefined ? {} : { callTimeoutMs: input.callTimeoutMs }),
    ...(input.stageOutputLimits === undefined ? {} : { stageOutputLimits: input.stageOutputLimits }),
  });
  // 確かめ役の口（Issue #967）。**総呼び出しの門を持たない**——確かめの試行は `findingCheckAttempts` で
  // 別に数え、総呼び出し（24）には数えない（所有者の決定）。予算・締切・単価・effort は Plan の口と同じ。
  const findingCheckGateway = new CallGateway({
    client: wrappedClient,
    budget,
    rates: input.rates,
    now: input.now,
    deadline: input.deadline,
    limits,
    effort: input.effort,
    ...(input.callTimeoutMs === undefined ? {} : { callTimeoutMs: input.callTimeoutMs }),
    ...(input.stageOutputLimits === undefined ? {} : { stageOutputLimits: input.stageOutputLimits }),
  });
  // 判定の主が落ちて落とし先へ切り替わった理由（Issue #1049）。同じ組は最初に出た順の 1 行にまとめる。
  const judgePrimaryFallbacks: {
    stage: PlanStageId;
    origin: SurfaceCheckExceptionOrigin;
    kind: string;
    status: number | null;
    count: number;
  }[] = [];
  // 判定を呼ぶ 2 つの段の関数（runStage・runStageOutcome）が、いま回している段を持つ（Issue #1049）。
  const activeStages: PlanStageId[] = [];
  const recordPrimaryFallback = (error: unknown): void => {
    try {
      const stage = activeStages[activeStages.length - 1];
      if (stage === undefined) return;
      const classified = classifyJudgeException(error);
      const status =
        classified.origin === "jev"
          ? error instanceof JevAdapterError
            ? sanitizeHttpStatus(error.status)
            : null
          : classified.origin === "llm"
            ? sanitizeHttpStatus(categorizeCallError(error).status)
            : null;
      const existing = judgePrimaryFallbacks.find(
        (row) =>
          row.stage === stage &&
          row.origin === classified.origin &&
          row.kind === classified.kind &&
          row.status === status,
      );
      if (existing === undefined) {
        judgePrimaryFallbacks.push({
          stage,
          origin: classified.origin,
          kind: classified.kind,
          status,
          count: 1,
        });
      } else {
        existing.count += 1;
      }
    } catch {
      // 記録のために切り替えを止めない（Issue #1049）
    }
  };
  // 判定の口を、**この Plan の予算に結び付けた包み**で包む（#359）。判定の費用も、段の呼び出しと同じ
  // 予算で予約・精算する。予約できなければ判定を呼ばずに `JudgeBudgetExceededError` になる（止まる）。
  // **締切と総呼び出し数の門**（生成と同じ `gate`）も掛け、実試行の直前に照らす（Issue #432）。落とし先
  // （Luna）は**明示の `recheckJudge`** を優先し、無ければ `judge.fallback` を使う（主を再点検に使わない）。
  const judgeBudget: BudgetedJudge = createBudgetedJudge({
    judge: input.judge,
    budget,
    rates: input.rates,
    ...(input.judgeMaxOutputTokens === undefined ? {} : { maxOutputTokens: input.judgeMaxOutputTokens }),
    ...(input.recheckJudge === undefined ? {} : { recheck: input.recheckJudge }),
    gate,
    onPrimaryFallback: recordPrimaryFallback,
  });
  const stages: PlanStageRecord[] = [];
  // 依頼文で閉じた事項（往復の記録に残す。04 §3 P4・Issue #370）
  const closedBySource: PlanSourceClosure[] = [];
  // 許可の表の既定で閉じた事項（Issue #408）
  const closedByDefaults: PlanDefaultClosure[] = [];
  // 系統の祖先の文で決まっていると判定して閉じた事項（Issue #1032）
  const closedByAncestors: PlanAncestorClosure[] = [];
  // 系統の祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じた事項（Issue #1051）
  const closedByRootDefaults: PlanRootDefaultClosure[] = [];
  // この規則で閉じた行の ID（系統の行の分け方で 1 つ上へ進むのに使う。Issue #1051）
  const rootDefaultClosedIssueIds = new Set<string>();
  // P1/P2 の往復ごとの逆照合の落ちの内訳（Issue #430）。止まったときは、止まるまでに得た分だけになる。
  let requirementsDiagnosis: ReverseCheckDiagnosis = emptyReverseCheckDiagnosis();
  // P1/P2 の逆照合の往復ごとの診断（Issue #919）。止まったときも、止まるまでに終えた往復の分を持つ。
  let reverseCheckTrace: ReverseCheckTrace | undefined;
  // P3 の「書けない」の申告の点検の記録（Issue #432・#434）。**点検 1 回ごとに 1 件積む**——初回と、
  // 各往復の差分の点検である。途中停止・未点検でも、そこまでに終えた分類・判定・診断を残す
  // （成功や 0 件に見せない）。申告 0 件でも点検は 1 件積み、`completed` を真にする。
  const surfaceChecks: {
    accepted: number;
    dropped: number;
    ambiguity: number;
    unchecked: number;
    judgments: readonly SurfaceJudgment[];
    diagnostics: readonly SurfaceClaimDiagnostic[];
    completed: boolean;
  }[] = [];
  /** 点検ごとの記録を、結果の要約（件数と判定の記録）に合わせる（Issue #432・#434） */
  const aggregateSurfaceCheck = (): PlanSurfaceCheckSummary => {
    if (surfaceChecks.length === 0) {
      return { accepted: 0, dropped: 0, ambiguity: 0, unchecked: 0, judgments: [], completed: false };
    }
    return {
      accepted: surfaceChecks.reduce((total, check) => total + check.accepted, 0),
      dropped: surfaceChecks.reduce((total, check) => total + check.dropped, 0),
      ambiguity: surfaceChecks.reduce((total, check) => total + check.ambiguity, 0),
      unchecked: surfaceChecks.reduce((total, check) => total + check.unchecked, 0),
      // 判定に点検の番号（1 始まり）を添える——同じ問いの名前が点検ごとに繰り返すので、一意に引ける（Issue #434）
      judgments: surfaceChecks.flatMap((check, index) =>
        check.judgments.map((judgment) => ({ ...judgment, check: index + 1 })),
      ),
      // すべての点検が最後まで終えたときだけ `true`（途中停止・未点検を成功に見せない）
      completed: surfaceChecks.every((check) => check.completed),
    };
  };
  /** 点検ごとの診断を、1 本の並びにまとめる（受理・落とした・途中停止のどれも。点検の番号つき。Issue #432・#434） */
  const aggregateSurfaceCheckDiagnostics = (): readonly PlanSurfaceCheckDiagnostic[] =>
    surfaceChecks.flatMap((check, index) =>
      check.diagnostics.map((diagnostic) => ({ ...diagnostic, check: index + 1 })),
    );
  // コードが目録から作った事項の対応（事項 ID → 未指定の観点）と、要件ごとの門の判定（Issue #408）
  const catalogIssueFacets = new Map<string, UnspecifiedFacet>();
  const aggregatesByRequirement = new Map<string, boolean | null>();
  // P3 の洗い出しの事項の対応（事項 ID → 生成時の要件 ID。Issue #444）。P3 の事項は観点を持たず、
  // 開いている事項に写すときに要件 ID が落ちるので、**runPlan が別に対応を保持**して答える役へ渡す。
  const surfaceIssueRequirements = new Map<string, string>();
  // 洗い出しの行の観点の ID（事項 ID → 観点 ID、無ければ `null`。Issue #1051）。**新しい対応にだけ
  // 控える**——`catalogIssueFacets`・`inheritedFacetTable`・#1021 の行の集合・B-1 の材料・答える役の
  // 文脈には入れない。
  const surfaceIssueFacets = new Map<string, string | null>();
  // 差分点検で点検済みの**変更の鍵**（要件 ID だけでなく、変更の種類・答えの ID・元の要件 ID も含む。
  // 同じ ID の後の変更・削除を取りこぼさない。Issue #434）
  const reviewedDiffKeys = new Set<string>();
  // 差分点検 1 回ずつの記録（値を持たず件数だけ。Issue #434）
  const diffReviews: MutableDiffReview[] = [];
  // 受理した「書けない」の申告の控え（重複の照合に使う。Issue #434）
  const acceptedClaimSnapshots: AcceptedClaimSnapshot[] = [];
  // 答えの ID → 問いが指した事項の ID の集合（主の事項と `alsoCloses`。引き継ぎの判定に使う。Issue #461）
  const answerIssueIds = new Map<string, readonly string[]>();
  // 答えの ID → 問いの主の事項の、引き継ぎの入口の材料（出どころ・関係・対象の要件。Issue #1016）
  const answerMainIssues = new Map<string, InheritFacetMainIssue>();
  // 洗い出しの事項の ID → 前の答えとの関係（入口で `contradicts-answer` を外すのに使う。Issue #1016）
  const surfaceIssueRelations = new Map<string, SurfaceRelation>();
  // 答え由来の要件（ID は `R:<答えの ID>`。引き継ぎの判定に使う。Issue #461）
  const answerDerivedRequirements: { id: string; text: string }[] = [];
  // 既定・依頼文で閉じた事項の、**実際に作った決定の ID**（引き継ぎの分類に使う。Issue #461）
  const closureDecisionIds = new Map<string, string>();
  // それまでの引き継ぎの表（事項 ID → 要件 ID・観点 ID・決定 ID・値・根拠の答え。Issue #461・#1043）
  const inheritedFacetTable = new Map<
    string,
    { requirementId: string; facetId: string; decisionId: string; value: string; answerId: string | null }
  >();

  // ── 開いている事項の行と、その出どころ・由来・衝突の記録（Issue #460・#464）────────────
  // `openIssues`・`openIssueSources`・`openIssueOrigins`・`openIssueCreatedIn` は**同じ長さ**である（行を
  // 畳まない・並べ替えない。状態の書き換えは index で行うので、対応もずれない）。
  const openIssues: PlanOpenIssue[] = [];
  const openIssueSources: PlanOpenIssueSource[] = [];
  // 行の**由来**（目録の通常の行と引き継ぎの行を分ける。ID の接頭辞や文から推測しない。Issue #464）
  const openIssueOrigins: PlanOpenIssueOrigin[] = [];
  // その行を作った版（`revision`）。衝突の検出時に「今回か以前か」を決める（Issue #464）
  const openIssueCreatedIn: number[] = [];
  // その行を開いた**事項の流れの版**（`issueFlow` の行の版。Issue #488）。矛盾の事項を答えの反映の途中で
  // 足すとき、仕様の `revision` はまだ古いので、流れの版を別に控える（衝突の版の意味は変えない）。
  const openIssueFlowRevision: number[] = [];
  // 仕様の版（往復ごとに上がる）。衝突を検出した版の記録にも使う（Issue #460）
  let revision = 1;
  // 衝突の記録（値ではなく件数だけ。事項 ID は集合の大きさにしか使わない。Issue #460）
  const conflictIds = new Set<string>();
  const conflictRows = new Map<string, number>();
  // 衝突した 2 行の帰属（由来・状態・今回か以前か）の組ごとの件数（Issue #464）。順序に依存しない鍵で数える
  const conflictAttribution = new Map<string, { attribution: PlanOpenIssueConflictAttributionCount; order: string }>();
  let emptyResolveTargets = 0;
  let conflictRound: number | null = null;
  /** 使い回しで断った応答の記録（値は入れない。Issue #464） */
  const surfaceIdReuse: PlanSurfaceIdReuseEntry[] = [];
  /** 照合まで届いた試行 1 つずつの記録（値は入れない。Issue #484） */
  const surfaceTargetAttempts: PlanSurfaceTargetAttempt[] = [];
  /** 差分の洗い出しが受理した行の、前の答えとの関係の記録（値（事項の文）を含む。Issue #938） */
  const surfaceRelationTrace: PlanSurfaceRelationTrace[] = [];
  /** 目録の点検のたびの行（判定の値と扱い。値は入れない。Issue #1007） */
  const catalogTraceRows: CatalogTraceRow[] = [];
  /**
   * 差分点検が目録と洗い出しへ渡した入力の写し（Issue #1008）。差分点検 1 回ごとに 1 行を積む。**渡した
   * 値のまま**で、深い写しにする（後の往復で事項の文が変わっても、写しは変わらない）。差分点検が無い走りは
   * 空の並び、途中で止まった走りはそこまでの写しを持つ。
   */
  const diffInputTraceRows: PlanDiffInputTrace[] = [];
  /**
   * 扱いを反映済みの目録の行の添字（Issue #1007）。同じ「点検の版・要件 ID・観点 ID」の行が複数ある
   * （要件 ID が重複した入力）とき、**登録 1 件につき未反映の一致行を 1 行ずつ**消費するために持つ。
   */
  const reflectedCatalogTraceRows = new Set<number>();
  /**
   * 目録の行の扱いを、**実際の事項の登録・引き継ぎの反映に合わせて**更新する（Issue #1007）。
   * 目録を点検した時点では、事項はまだ開いていない（初回・差分とも、洗い出しが成功した後に登録する）ので、
   * 行は `not-open` で積む。登録・引き継ぎを反映した直後に、その版の行だけを `opened`／`inherited`
   * （種類つき）へ変える。**洗い出しで止まった版の行は `not-open` のまま**残る。
   */
  const reflectCatalogTrace = (
    check: number,
    facets: readonly {
      readonly requirementId: string;
      readonly facetId: string;
      readonly inheritKind?: InheritFacetKind;
      readonly inheritDepth?: number;
      readonly inheritEntrance?: string;
    }[],
    disposition: CatalogTraceDisposition,
  ): void => {
    for (const facet of facets) {
      // 一致する行のうち、**まだ反映していない先頭の 1 行**を消費する。同じ ID の行が複数あるとき、
      // 登録 1 件につき 1 行ずつ更新する（先頭行だけを毎回更新しない）。
      const index = catalogTraceRows.findIndex(
        (row, candidate) =>
          !reflectedCatalogTraceRows.has(candidate) &&
          row.check === check &&
          row.requirementId === facet.requirementId &&
          row.facetId === facet.facetId,
      );
      if (index < 0) continue;
      reflectedCatalogTraceRows.add(index);
      const row = catalogTraceRows[index] as CatalogTraceRow;
      catalogTraceRows[index] = {
        ...row,
        disposition,
        ...(facet.inheritKind === undefined ? {} : { inheritKind: facet.inheritKind }),
        ...(facet.inheritDepth === undefined ? {} : { inheritDepth: facet.inheritDepth }),
        ...(facet.inheritEntrance === undefined ? {} : { inheritEntrance: facet.inheritEntrance }),
      };
    }
  };
  /** 形の検査に落ちた試行の記録（段・点検・往復・試行と、問題の欄・符号。Issue #957） */
  const shapeRetries: PlanShapeRetryEntry[] = [];
  /** 形の検査に届いた段（届かなかった段は「未観測」として残す。Issue #957） */
  const shapeObserved = new Set<"surface" | "questions">();
  /** 問いの段の網羅の検査に落ちた試行の記録（覆われなかった ID と件数。Issue #957） */
  const questionCoverageMisses: PlanQuestionCoverageMiss[] = [];
  /** 確定せずに終わった走りの、止まった時点の一覧の元（Issue #957）。P1/P2 の間は `null` */
  let planStateForUnfinished:
    | {
        readonly requirements: readonly PlanRequirement[];
        readonly decisions: readonly PlanDecision[];
        readonly acceptedUnwritable: readonly PlanAcceptedUnwritable[];
      }
    | null = null;

  // ── 往復ごとの事項の流れの記録（件数と有限の分類だけ。Issue #488）────────────────
  const issueFlowRows: MutableIssueFlowRow[] = [];
  // 受理した答えごとの、閉じた事項の記録（ID だけ。文は入れない。Issue #930）
  const answerClosures: PlanAnswerClosure[] = [];
  /**
   * 目録の判定の値を控える表（要件 × 観点 → 判定の状態。Issue #1016 の 1）。差分点検の目録を呼ぶたびに
   * 上書きし、**往復をまたいで持ち越す**——前の往復で「決まっている」「判定不明」と判定した観点を、後の
   * 往復の孫の走査が止められるようにするためである（今の差分の `CatalogResult.trace` だけでは届かない）。
   */
  const catalogStatusByTarget = new Map<string, CatalogTargetStatus>();
  /**
   * 既定を当てる前の系統の確認に使う、目録の判定の控え（要件 × 観点 → 判定の状態。Issue #1021）。
   * **初回の目録と差分の目録の両方**からその場で控える（書き出した記録は読み直さない）。B-1 に渡す
   * `catalogStatusByTarget`（差分だけ）とは別に持つ——初回の判定を足しても B-1 の止めた数を変えない。
   */
  const defaultAncestorStatusByTarget = new Map<string, CatalogTargetStatus>();
  /**
   * 既定を当てないと決めた観点の控え（要件 × 観点 → 根拠の祖先の要件 ID。Issue #1021）。差分点検で 1 回だけ
   * 決めて控え、`applyDefaults` と仮の既定はこの控えを引く（往復ごとに数え直さない）。
   */
  const defaultSuppressedByTarget = new Map<string, string>();
  let currentIssueFlow: MutableIssueFlowRow | null = null;
  /** いま開いている事項の件数（重大・重大でない別） */
  const openIssueCounts = (): PlanIssueFlowOpenCounts => {
    let critical = 0;
    let nonCritical = 0;
    for (const issue of openIssues) {
      if (issue.status !== "open") continue;
      if (issue.critical) critical += 1;
      else nonCritical += 1;
    }
    return { critical, nonCritical };
  };
  /** 事項の流れの 1 行を始める（開始時の開いている件数を控える） */
  const beginIssueFlow = (version: number): void => {
    currentIssueFlow = {
      revision: version,
      startOpen: openIssues.filter((issue) => issue.status === "open").length,
      openedTotal: 0,
      openedInitial: 0,
      openedDiff: 0,
      openedByOrigin: new Map(),
      closedAnswerMain: 0,
      closedAlsoCloses: 0,
      closedSource: 0,
      closedDefault: 0,
      closedAncestor: 0,
      inheritedResolved: 0,
      endOpen: null,
      end: null,
      relations: new Map(),
      relationCheckFailed: 0,
    };
    issueFlowRows.push(currentIssueFlow);
  };
  /** 事項の流れの 1 行を終える（終了時の件数と、終わり方を控える。二重に閉じない） */
  const endIssueFlow = (end: PlanIssueFlowEnd): void => {
    if (currentIssueFlow === null || currentIssueFlow.end !== null) return;
    currentIssueFlow.endOpen = openIssueCounts();
    currentIssueFlow.end = end;
  };
  /**
   * 終わりに残った（開いている）事項 1 つずつの記録（値は入れない。Issue #488）。由来・開いた往復の版・
   * 重大か・対象の要件の種類・目録の観点 ID（目録の行だけ）と、事項 ID・対象の要件 ID（Issue #930）を持つ。
   */
  const buildRemainingOpenIssues = (): readonly PlanRemainingOpenIssue[] =>
    openIssues.flatMap((issue, index) => {
      if (issue.status !== "open") return [];
      const facet = catalogIssueFacets.get(issue.id);
      const requirementId = facet?.requirementId ?? surfaceIssueRequirements.get(issue.id);
      return [
        {
          origin: openIssueOrigins[index] ?? openIssueSources[index] ?? "unresolved",
          revision: openIssueFlowRevision[index] ?? openIssueCreatedIn[index] ?? 1,
          critical: issue.critical,
          requirementKind: classifyRemainingRequirementKind(requirementId),
          facetId: facet?.facetId ?? null,
          issueId: issue.id,
          requirementId: requirementId ?? null,
        },
      ];
    });
  /** 往復ごとの流れを、結果の形（由来別の件数を組み直す）に写す（Issue #488） */
  const buildIssueFlow = (): readonly PlanIssueFlowRecord[] =>
    issueFlowRows.map((row) => ({
      revision: row.revision,
      startOpen: row.startOpen,
      opened: {
        total: row.openedTotal,
        initial: row.openedInitial,
        diff: row.openedDiff,
        byOrigin: PLAN_OPEN_ISSUE_ORIGINS.flatMap((origin) => {
          const count = row.openedByOrigin.get(origin) ?? 0;
          return count === 0 ? [] : [{ origin, count }];
        }),
      },
      closed: {
        total:
          row.closedAnswerMain +
          row.closedAlsoCloses +
          row.closedSource +
          row.closedDefault +
          row.closedAncestor,
        answerMain: row.closedAnswerMain,
        alsoCloses: row.closedAlsoCloses,
        source: row.closedSource,
        default: row.closedDefault,
        // 系統の祖先の文で閉じた件数は、該当するときだけ出す（Issue #1032）
        ...(row.closedAncestor === 0 ? {} : { ancestor: row.closedAncestor }),
      },
      inheritedResolved: row.inheritedResolved,
      endOpen: row.endOpen ?? { critical: 0, nonCritical: 0 },
      end: row.end ?? "stopped",
      // 関係ごとの件数は有限の 4 値の順で並べる（0 件も載せる。Issue #938）
      relations: SURFACE_RELATIONS.map((relation) => ({
        relation,
        count: row.relations.get(relation) ?? 0,
      })),
      relationCheckFailed: row.relationCheckFailed,
    }));
  /**
   * 対象の要件の種類を分類する（Issue #488）。要件の対応（`requirements`・`sourceInputs`・`answerInputs`・
   * `acceptedUnwritable`）を組んだ後で差し替える。差し替える前は `none`。
   */
  let classifyRemainingRequirementKind: (
    requirementId: string | undefined,
  ) => PlanRemainingRequirementKind = () => "none";
  /** P6 の文ごとの覆いの記録（P6 まで届かなければ空。Issue #488） */
  let confirmCoverage: readonly ConfirmSentenceCoverage[] = [];

  /** 帰属の組を、足した順によらない数え上げの鍵にする（Issue #464） */
  const attributionKeyOf = (group: { first: PlanOpenIssueRowAttribution; second: PlanOpenIssueRowAttribution }): string =>
    `${group.first.origin}\u0000${group.first.status}\u0000${group.first.current ? 1 : 0}\u0000${group.second.origin}\u0000${group.second.status}\u0000${group.second.current ? 1 : 0}`;
  /**
   * 衝突した ID を記録する（出どころの組と、帰属の組のそれぞれで件数を数える。Issue #460・#464）。
   * 帰属の組は**足した順によらない**（`classifyOpenIssueConflict` が由来の並びで正規化する）——通常の
   * 目録の行どうしの衝突と、通常の目録の行と引き継ぎの行の衝突は、別の組になる。
   */
  const recordConflict = (
    existingIndex: number,
    added: { readonly source: PlanOpenIssueSource; readonly origin: PlanOpenIssueOrigin; readonly status: "open" | "resolved" },
    id: string,
  ): void => {
    conflictIds.add(id);
    const existingSource = openIssueSources[existingIndex] ?? "unresolved";
    const key = `${existingSource}\u0000${added.source}`;
    conflictRows.set(key, (conflictRows.get(key) ?? 0) + 1);
    if (conflictRound === null) conflictRound = revision;
    const existing: PlanOpenIssueRowAttribution = {
      origin: openIssueOrigins[existingIndex] ?? existingSource,
      status: openIssues[existingIndex]?.status ?? "open",
      current: (openIssueCreatedIn[existingIndex] ?? -1) === revision,
    };
    const group = classifyOpenIssueConflict(existing, {
      origin: added.origin,
      status: added.status,
      current: true,
    });
    const groupKey = attributionKeyOf(group);
    const found = conflictAttribution.get(groupKey);
    if (found === undefined) {
      conflictAttribution.set(groupKey, {
        attribution: { first: group.first, second: group.second, count: 1 },
        order: groupKey,
      });
    } else {
      conflictAttribution.set(groupKey, {
        attribution: { ...found.attribution, count: found.attribution.count + 1 },
        order: groupKey,
      });
    }
  };
  /**
   * 開いている事項に行を 1 つ足す（Issue #460・#464）。**渡された形のまま足す**——畳まない・ID を
   * 振り直さない。同じ ID の行（状態を問わない）が既にあれば、衝突として記録する（止めるのは呼ぶ側）。
   * 出どころと由来は記録の分類にだけ使う。`origin` を省くと出どころと同じ由来にする。
   */
  const addOpenIssue = (issue: PlanOpenIssue, source: PlanOpenIssueSource, origin?: PlanOpenIssueOrigin): void => {
    const collision = detectOpenIssueCollisions([...openIssues, issue]).find(
      (candidate) => candidate.addedIndex === openIssues.length,
    );
    if (collision !== undefined) {
      recordConflict(collision.existingIndex, { source, origin: origin ?? source, status: issue.status }, issue.id);
    }
    openIssues.push(issue);
    openIssueSources.push(source);
    openIssueOrigins.push(origin ?? source);
    openIssueCreatedIn.push(revision);
    // 事項の流れの版（開いた行の版）を控える（Issue #488）。差し替えの前は仕様の `revision` と同じ
    openIssueFlowRevision.push(currentIssueFlow?.revision ?? revision);
    // 事項の流れに、開いた件数（由来・初回／差分別）か、追加時から resolved の引き継ぎを数える（Issue #488）
    if (currentIssueFlow !== null) {
      if (issue.status === "open") {
        currentIssueFlow.openedTotal += 1;
        if (currentIssueFlow.revision === 1) currentIssueFlow.openedInitial += 1;
        else currentIssueFlow.openedDiff += 1;
        const key = origin ?? source;
        currentIssueFlow.openedByOrigin.set(key, (currentIssueFlow.openedByOrigin.get(key) ?? 0) + 1);
      } else {
        currentIssueFlow.inheritedResolved += 1;
      }
    }
  };
  /**
   * P3 に**データで見せた**事項 ID のうち、`existing`（ほかの 4 つの提示元に入らない既存の行の ID。
   * **状態を問わない**）を組む（Issue #887）。呼ぶ側が構造化した対応から作る——ID の接頭辞や文は解析
   * しない。4 つの提示元のどれかが覆う ID は `existing` に入れない（同じ ID を 2 か所で見せない）。
   */
  const existingShownIssueIds = (covered: {
    readonly catalog: readonly string[];
    readonly defaults: readonly string[];
    readonly inherited: readonly string[];
    readonly decisions: readonly string[];
  }): readonly string[] => {
    const shown = new Set<string>();
    for (const source of SURFACE_SHOWN_ID_SOURCES) {
      if (source === "existing") continue;
      for (const id of covered[source]) shown.add(id);
    }
    return openIssues.flatMap((issue) => (shown.has(issue.id) ? [] : [issue.id]));
  };
  /**
   * 差分点検の**入口の時点**の事項の索引を組む（Issue #1008）。事項 ID・状態・由来・対象の要件 ID・観点 ID
   * だけを写し、値（事項の文）は入れない。コードが対応を持たない欄は `null` にする——ID の字面や文から
   * 推測しない。**深い写し**（行と ID を作り直す）なので、後の往復で事項を閉じても索引は変わらない。
   */
  const diffInputIssueIndex = (): readonly PlanDiffInputIssueRow[] =>
    openIssues.map((issue, index) => {
      const facet = catalogIssueFacets.get(issue.id);
      const requirementId = facet?.requirementId ?? surfaceIssueRequirements.get(issue.id);
      return {
        issueId: issue.id,
        status: issue.status,
        origin: openIssueOrigins[index] ?? openIssueSources[index] ?? "unresolved",
        requirementId: requirementId ?? null,
        facetId: facet?.facetId ?? null,
      };
    });
  /**
   * 使い回しで断った応答を、点検の版（`check`）と試行ごとに記録する（Issue #464）。記録は**値を持たない**
   * ——件数と提示元の分類だけである。断ったあとに確定・停止しても、結果の別の欄に残る。
   */
  const recordIdReuse = (check: number, rejection: SurfaceIdReuseRejection): void => {
    surfaceIdReuse.push({
      check,
      attempt: rejection.attempt,
      responses: 1,
      distinctIds: rejection.distinctIds,
      bySource: rejection.bySource.map((entry) => ({ source: entry.source, count: entry.count })),
    });
  };
  /**
   * 形の検査に落ちた試行を 1 行残す（Issue #957）。**既存の口（`onShapeRejected`）から受け取った raw の
   * 応答と問題**だけを使い、要求・回数・結果には触れない。洗い出しでは、`shown` を渡されたときに限り、
   * 使い回した ID（提示元の分類つき）と応答の中の重複 ID を添える——**件数の記録（`surface_id_reuse`）と
   * 同じ集合**である。
   */
  const recordShapeRetry = (
    stage: "surface" | "questions",
    check: number,
    round: number,
    rejection: ShapeRejection,
    shown?: SurfaceShownIssueIds,
  ): void => {
    const problems = rejection.problems.map((problem) => ({
      field: problem.field,
      code: problem.code ?? "shape",
    }));
    const reusedIds = shown === undefined ? [] : surfaceReusedAmbiguityIdsOf(rejection.output, shown);
    const duplicatedIds = stage === "surface" ? surfaceDuplicatedAmbiguityIdsOf(rejection.output) : [];
    shapeRetries.push({
      stage,
      check,
      round,
      attempt: rejection.attempt,
      problems,
      ...(reusedIds.length === 0 ? {} : { reusedIds }),
      ...(duplicatedIds.length === 0 ? {} : { duplicatedIds }),
    });
  };
  /** 衝突の記録を、結果の形（組ごとの件数を組み直す）に写す（Issue #460・#464） */
  const buildOpenIssueConflicts = (): PlanOpenIssueConflicts => ({
    ids: conflictIds.size,
    rows: PLAN_OPEN_ISSUE_SOURCES.flatMap((existing) =>
      PLAN_OPEN_ISSUE_SOURCES.flatMap((added) => {
        const count = conflictRows.get(`${existing}\u0000${added}`) ?? 0;
        return count === 0 ? [] : [{ existing, added, count }];
      }),
    ),
    // 帰属の組は、足した順によらない鍵の順で決める（記録の並びを安定させる）
    attribution: [...conflictAttribution.values()]
      .sort((left, right) => (left.order < right.order ? -1 : left.order > right.order ? 1 : 0))
      .map((entry) => entry.attribution),
    emptyTargets: emptyResolveTargets,
    round: conflictRound,
  });

  /** 段の前後で取る計（usage と、共通の口の試行の終端。Issue #446） */
  const meterState = (): { readonly usage: UsageSnapshot; readonly counts: CallCounts } => ({
    usage: meter.snapshot,
    counts: gateway.counts,
  });

  const pushRecord = (
    stage: PlanStageId,
    status: StageStatus,
    before: { readonly usage: UsageSnapshot; readonly counts: CallCounts },
    start: number,
    failureKind: FailureKind | null,
  ): void => {
    const delta = usageDelta(before.usage, meter.snapshot);
    const counts = callCountsDelta(before.counts, gateway.counts);
    stages.push({
      stage,
      status,
      duration_ms: input.now() - start,
      calls: delta.calls,
      missing_usage_calls: delta.missing_usage_calls,
      input_tokens: delta.input_tokens,
      cached_input_tokens: delta.cached_input_tokens,
      cache_write_tokens: delta.cache_write_tokens,
      output_tokens: delta.output_tokens,
      reasoning_tokens: delta.reasoning_tokens,
      attempts: counts.attempts,
      retries: counts.retries,
      failure_kind: failureKind,
    });
  };

  /** 値を返す段（目録の点検・答えの反映・照合と確定）を回し、所要時間とトークンを記録する */
  const runStage = async <T>(stage: PlanStageId, fn: () => Promise<T>): Promise<T> => {
    const before = meterState();
    const start = input.now();
    activeStages.push(stage);
    try {
      const value = await fn();
      pushRecord(stage, "ok", before, start, null);
      return value;
    } catch (error) {
      if (error instanceof PlanStop) {
        pushRecord(stage, "failed", before, start, error.failure.kind);
        throw error;
      }
      if (error instanceof JudgeBudgetExceededError) {
        pushRecord(stage, "failed", before, start, "budget");
        throw new PlanStop({ stage, kind: "budget" });
      }
      if (error instanceof JudgeDeadlineExceededError) {
        pushRecord(stage, "failed", before, start, "deadline");
        throw new PlanStop({ stage, kind: "deadline" });
      }
      if (error instanceof JudgeCallLimitExceededError) {
        pushRecord(stage, "failed", before, start, "call-limit");
        throw new PlanStop({ stage, kind: "call-limit" });
      }
      pushRecord(stage, "failed", before, start, "unknown");
      throw error;
    } finally {
      activeStages.pop();
    }
  };

  /**
   * LLM の段を回す。**段の失敗は、記録してから早期停止にする**（止めた段と理由、診断を残す）。
   * P1/P2 の呼び出しは、どの呼び出しで止まったか（`operation`）も付ける（Issue #397）。
   */
  const runStageOutcome = async <T>(
    stage: PlanStageId,
    fn: () => Promise<StageOutcome<T> | { readonly ok: false; readonly failure: StageFailure; readonly operation: ReverseCheckOperation }>,
  ): Promise<T> => {
    const before = meterState();
    const start = input.now();
    let value: T;
    activeStages.push(stage);
    try {
      const outcome = await fn();
      if (!outcome.ok) {
        const operation = "operation" in outcome ? outcome.operation : undefined;
        throw new PlanStop(planFailureOf(stage, outcome.failure, operation));
      }
      value = outcome.value;
    } catch (error) {
      if (error instanceof PlanStop) {
        pushRecord(stage, "failed", before, start, error.failure.kind);
        throw error;
      }
      if (error instanceof JudgeBudgetExceededError) {
        pushRecord(stage, "failed", before, start, "budget");
        throw new PlanStop({ stage, kind: "budget" });
      }
      if (error instanceof JudgeDeadlineExceededError) {
        pushRecord(stage, "failed", before, start, "deadline");
        throw new PlanStop({ stage, kind: "deadline" });
      }
      if (error instanceof JudgeCallLimitExceededError) {
        pushRecord(stage, "failed", before, start, "call-limit");
        throw new PlanStop({ stage, kind: "call-limit" });
      }
      pushRecord(stage, "failed", before, start, "unknown");
      throw error;
    } finally {
      activeStages.pop();
    }
    pushRecord(stage, "ok", before, start, null);
    return value;
  };

  /**
   * **次の実試行を始めてよいか**の門（Issue #432）。判定の実呼び出しの直前（判定の口の包み）と同じ基準で、
   * 段の外（再点検のあと・確認へ渡す前）でも照らす——締切を過ぎていれば `deadline`、総呼び出し数の上限に
   * **達していれば** `call-limit`（これから 1 回始めるので、`attempts >= limit` で拒む）。
   */
  const checkGate = (stage: PlanStageId): void => {
    if (gate.now() >= gate.deadline) throw new PlanStop({ stage, kind: "deadline" });
    if (gate.attempts() >= gate.limit) throw new PlanStop({ stage, kind: "call-limit" });
  };

  /**
   * **終わった時点で上限の内か**の門（Issue #432）。もう実試行を始めない場所（確定を返す前）で使う。
   * 締切の検査は残す——仕様の検査の間に締切を越えても `confirmed` を返さない。総呼び出し数は、共通の
   * 上限検査（`checkLimit`。`actual > max` を超過とする）と同じく **`attempts > limit` を超過**とする——
   * **上限ちょうどで正常に終わった Plan を、上限の停止と誤って報告しない。**
   */
  const checkGateAtEnd = (stage: PlanStageId): void => {
    if (gate.now() >= gate.deadline) throw new PlanStop({ stage, kind: "deadline" });
    if (gate.attempts() > gate.limit) throw new PlanStop({ stage, kind: "call-limit" });
  };

  /**
   * 目録の門の判定（要件 ID → 集計を含むか）を、既定の適用条件の事実として組む（Issue #408・#434）。
   * 門の答えが無い・Noul でない・範囲の外は `null`（判定できない＝閉じない）。問いの名前は、要件 ID と
   * 同じ組み立て（`catalogGateQuestionName`）で引き直す——事項 ID の接頭辞は解析しない。初回と差分で
   * 同じ関数を使う。
   */
  const recordAggregates = (reviewed: CatalogResult): void => {
    for (const facet of reviewed.unspecified) {
      if (aggregatesByRequirement.has(facet.requirementId)) continue;
      const gateName = catalogGateQuestionName(facet.requirementId);
      const judgment = reviewed.judgments.find(
        (candidate) => candidate.kind === "gate" && candidate.questionId === gateName,
      );
      const value = judgment?.value ?? null;
      aggregatesByRequirement.set(facet.requirementId, value === null ? null : value > 1 - threshold);
    }
  };

  /** 未指定の観点に、許可の表の既定が当たるときだけ値と理由を返す（仮適用と確定の両方で使う。Issue #419） */
  const defaultFor = (facet: UnspecifiedFacet): { readonly value: string; readonly reason: string } | undefined => {
    const catalogFacet = CATALOG_FACETS.find((candidate) => candidate.id === facet.facetId);
    if (catalogFacet === undefined) return undefined;
    return catalogDefaultOf(catalogFacet, {
      aggregates: aggregatesByRequirement.get(facet.requirementId) ?? null,
    });
  };

  /**
   * 目録の点検の結果から、P3 に渡す 3 つのデータを組む（Issue #419・#434）。**初回と差分で同じ関数**を
   * 使う——点検した対象・開いている事項・仮に適用した既定を、点検した分だけ組む（`reviewed.reviewed` は
   * 点検した要件の分だけになる）。値と理由はコードの定数（`defaultFor` の返す値と、表の理由）だけを
   * 使う。系統の祖先が「決まっている」と判定した観点は、既定の代わりに `D:ancestor` の決定と同じ定めた文で
   * 載せる（Issue #1032）。依頼文・答えの本文は渡さない。
   */
  const buildCatalogData = (reviewed: CatalogResult): SurfaceCatalogData => ({
    targets: reviewed.reviewed,
    openIssues: reviewed.unspecified.map((facet) => {
      const issue = catalogOpenIssue(facet);
      return { id: issue.id, requirementId: facet.requirementId, facetId: facet.facetId, text: issue.text };
    }),
    defaults: reviewed.unspecified.flatMap((facet) => {
      // 重大な事項は既定の対象にしない（Issue #408）
      if (facet.critical) return [];
      // 系統の祖先が「決まっている」と判定した観点は、既定の代わりに、実際に閉じる `D:ancestor` の決定と
      // 同じ控えから、同じ定めた文の値と理由で仮の既定に載せる（Issue #1032）
      const suppressedAncestor = defaultSuppressedByTarget.get(
        catalogTargetKey(facet.requirementId, facet.facetId),
      );
      if (suppressedAncestor !== undefined) {
        if (defaultFor(facet) === undefined) return [];
        return [
          {
            issueId: catalogOpenIssue(facet).id,
            requirementId: facet.requirementId,
            facetId: facet.facetId,
            value: ancestorDecisionValue(suppressedAncestor),
            reason: ancestorDecisionReason(suppressedAncestor, facet.facetId),
          },
        ];
      }
      const applied = defaultFor(facet);
      if (applied === undefined) return [];
      return [
        {
          issueId: catalogOpenIssue(facet).id,
          requirementId: facet.requirementId,
          facetId: facet.facetId,
          value: applied.value,
          reason: applied.reason,
        },
      ];
    }),
  });

  const resultBase = (includeUnfinished = true): PlanResultBase => {
    // 途中で止まった行も観測済みの分を残す（判定まで進んだ行は既に閉じてある。Issue #488）
    endIssueFlow("stopped");
    // 確定せずに終わった走りの、止まった時点の一覧（Issue #957）。要件の一覧が組まれる前（P1・P2）と
    // 確定した走り（`includeUnfinished === false`）は `null` である。
    const unfinished: PlanUnfinished | null =
      includeUnfinished && planStateForUnfinished !== null
        ? {
            requirements: planStateForUnfinished.requirements.slice(),
            decisions: planStateForUnfinished.decisions.slice(),
            acceptedUnwritable: planStateForUnfinished.acceptedUnwritable.slice(),
            openIssues: openIssues.filter((issue) => issue.status === "open").slice(),
          }
        : null;
    return {
      stages: stages.slice(),
      spentUsd: budget.spentUsd,
      remainingUsd: budget.remainingUsd,
      judge: { calls_by_adapter: judgeBudget.callsByAdapter, cost_usd: judgeBudget.spentUsd },
      // 判定の主が落ちて切り替わった理由と実試行の内訳は、1 件以上あるときだけ欄を出す（Issue #1049）
      ...(judgePrimaryFallbacks.length === 0
        ? {}
        : {
            judgePrimaryFallbacks: judgePrimaryFallbacks.map((row) => ({
              stage: row.stage,
              origin: row.origin,
              kind: row.kind,
              status: row.status,
              count: row.count,
            })),
            judgeAttemptsByAdapter: { ...judgeBudget.attemptsByAdapter },
          }),
      closedBySource: closedBySource.slice(),
      closedByDefault: closedByDefaults.slice(),
      // 系統の祖先の文で閉じた事項は、該当するときだけ欄を出す（Issue #1032）
      ...(closedByAncestors.length === 0 ? {} : { closedByAncestor: closedByAncestors.slice() }),
      // 系統の祖先で既定が閉じた観点を、聞き直さず既定で閉じた事項は、該当するときだけ欄を出す（Issue #1051）
      ...(closedByRootDefaults.length === 0 ? {} : { closedByRootDefault: closedByRootDefaults.slice() }),
      requirementsDiagnosis,
      ...(reverseCheckTrace === undefined ? {} : { reverseCheckTrace }),
      surfaceCheck: aggregateSurfaceCheck(),
      surfaceCheckDiagnostics: aggregateSurfaceCheckDiagnostics(),
      diffReviews: diffReviews.map(finalizeDiffReview),
      openIssueConflicts: buildOpenIssueConflicts(),
      surfaceIdReuse: surfaceIdReuse.slice(),
      surfaceTargetAttempts: surfaceTargetAttempts.slice(),
      surfaceRelationTrace: surfaceRelationTrace.slice(),
      issueFlow: buildIssueFlow(),
      remainingOpenIssues: buildRemainingOpenIssues(),
      answerClosures: answerClosures.slice(),
      confirmCoverage: confirmCoverage.slice(),
      shapeRetries: shapeRetries.slice(),
      // 形の検査に届かなかった段だけを、固定の段の順で残す（未実行と、落ちなかった 0 件を区別する）
      shapeRetryUnobserved: (["surface", "questions"] as const).filter((stage) => !shapeObserved.has(stage)),
      questionCoverageMisses: questionCoverageMisses.slice(),
      unfinished,
      // 目録の判定の値と、答え由来の要件の系統（Issue #1007）。途中で止まった走りも、そこまでの行を持つ。
      catalogTrace: {
        catalog: catalogTraceRows.slice(),
        lineage: buildAnswerLineageRows(answerClosures),
      },
      // 差分点検が目録と洗い出しへ渡した入力の写し（Issue #1008）。差分点検が無い走りは空の並び、
      // 途中で止まった走りはそこまでの写しを持つ。
      diffInputTrace: diffInputTraceRows.slice(),
    };
  };

  /**
   * 同じ ID の開いている事項の行の衝突で確定できない結果（Issue #460）。**値の中身を含まない**——理由は
   * 有限の分類（`session`・`duplicate-open-issue`）と欄の名前だけである。開いている事項は既存の
   * `cannot-confirm` と同じ形（開いている重大な事項）で載せる。`try` の外にも置けるよう、ここで組む。
   */
  const openIssueConflictResult = (): PlanResult => ({
    kind: "cannot-confirm",
    openIssues: openIssues.filter((issue) => issue.status === "open" && issue.critical),
    reasons: [{ source: "session", code: "duplicate-open-issue", path: "open_issues" }],
    ...resultBase(),
  });

  try {
    // ── P1 要件にする・P2 逆照合（① → ①'。落ちがあれば ① を 1 回だけやり直す）────────────
    const reverse = await runStageOutcome("requirements", async () => {
      const outcome = await runReverseCheckLoopWithOperation({
        source: input.source,
        documents: input.documents,
        gateway,
        // Plan の経路だけの逆照合の選択（引用の修復・意味の基準・有効な来歴の保持・条件の指摘の観測・
        // 指摘の確かめ。Issue #917・#925・#942・#948・#967）。探針と同じ定数を使う（Issue #956）。
        ...PLAN_REVERSE_CHECK_SELECTIONS,
        findingCheckGateway,
      });
      // 止まったときも、止まるまでに終えた往復の分を結果へ残す（Issue #430・#919）
      requirementsDiagnosis = outcome.ok ? outcome.value.diagnosis : outcome.diagnosis;
      reverseCheckTrace = outcome.ok ? outcome.value.trace : outcome.trace;
      return outcome;
    });
    const list = reverse.list;
    // P1 の枠の文の範囲。**P6 の照合に渡し、枠の範囲も覆われていると数える**（Issue #372）。枠の文は
    // 要件にしないので、そのままでは原文が覆われていないと見なされて確定できない。
    const framing: SourceRange[] = (list.framing ?? []).map((entry) => entry.position);

    // ── 入力（原文）と、原文を覆う要件を組む ──────────────────────────────
    // 原文を文に切り、文ごとに 1 つの `source` の入力を作る（`checkSourceCoverage` が文と入力の本文を
    // 突き合わせるので、本文は文そのものにする）。要件の出どころは、その位置を覆う文の入力にする。
    const sentences = splitSourceSentences(input.source);
    const sourceInputs: PlanSourceInput[] = sentences.map((range, index) => ({
      id: `S-${index + 1}`,
      kind: "source",
      text: input.source.slice(range.start, range.end),
    }));
    const sourceInputFor = (position: SourceRange): string | undefined => {
      const covering =
        sentences.find((range) => range.start < position.end && position.start < range.end) ??
        sentences.find((range) => range.start <= position.start && position.start < range.end);
      if (covering !== undefined) return sourceInputs[sentences.indexOf(covering)]?.id;
      return sourceInputs[0]?.id;
    };
    // 要件 ID → その要件の引用と**重なる原文の文の入力 ID の並び**の対応（Issue #487）。**P2 を終えた
    // 一覧（`list`）から 1 回だけ**組み、P6 へ運ぶ——対応の持ち主はここ 1 つである（別の箇所で組み直さ
    // ない）。重なりの定義は P2 の構造上の覆いと同じ（`overlappingSentences`）。**どの文とも重ならない
    // 要件の並びは空**にする（`S-1` へ寄せない）——寄せた文を覆いの根拠に増やさないためである。
    const sourceInputIdByStart = new Map(sentences.map((range, index) => [range.start, sourceInputs[index]?.id] as const));
    const sourceCorrespondence = new Map<string, readonly string[]>();
    for (const requirement of list.requirements) {
      const inputIds = overlappingSentences(input.source, requirement.position)
        .map((range) => sourceInputIdByStart.get(range.start))
        .filter((id): id is string => id !== undefined);
      sourceCorrespondence.set(requirement.id, inputIds);
    }

    const questionInputs: PlanQuestionInput[] = [];
    const answerInputs: PlanAnswerInput[] = [];
    const requirements: PlanRequirement[] = list.requirements.flatMap((requirement) => {
      const inputId = sourceInputFor(requirement.position);
      if (inputId === undefined) return [];
      return [
        {
          id: requirement.id,
          text: requirement.text,
          kind: "existence" as const,
          origin: { input_id: inputId, quote: requirement.quote },
          parts: [],
        },
      ];
    });
    const decisions: PlanDecision[] = list.decisions.map((decision, index) => ({
      id: `D-${index + 1}`,
      subject: "既定で決めた",
      value: decision,
      reason: "Plan が既定で決めた（確認の画面で直せる）",
    }));
    // 了承して除く部分（受理した申告を写す先。Issue #434）。事項の流れの分類にも使うので早めに置く（#488）
    const acceptedUnwritable: PlanAcceptedUnwritable[] = [];
    /**
     * 申告の点検へ材料として渡す要件の一覧（id と text だけ。Issue #910）。**代わりの案の要件**（了承除外の
     * 写し先）は過去の判断なので外す——了承除外の表の写し先で見分け、要件 ID の字面（`R:alt:`）では選ばない。
     * 了承除外の印（部分の `disposition`）・出典・過去の判断は写さない。呼ぶたびに今の要件から組み立てる。
     */
    const surfaceCheckMaterialRequirements = (): readonly SurfaceCheckRequirement[] => {
      const alternatives = new Set(acceptedUnwritable.map((entry) => entry.alternative_id));
      return requirements
        .filter((requirement) => !alternatives.has(requirement.id))
        .map((requirement) => ({ id: requirement.id, text: requirement.text }));
    };
    /**
     * 対象の要件の種類を、コードの対応から分類する（Issue #488）。`DIFF_OUT_OF_SCOPE_KINDS` と同じ考え方に、
     * 対応を持たない `none` を足す。要件 ID の字面からは推測しない。
     */
    classifyRemainingRequirementKind = (requirementId) => {
      if (requirementId === undefined) return "none";
      const matches = requirements.filter((requirement) => requirement.id === requirementId);
      if (matches.length === 0) return "unknown";
      if (matches.length !== 1) return "unclassified";
      if (acceptedUnwritable.some((entry) => entry.alternative_id === requirementId)) return "alternative";
      const requirement = matches[0];
      if (requirement === undefined) return "unclassified";
      const inputId = requirement.origin.input_id;
      if (sourceInputs.some((source) => source.id === inputId)) return "source";
      if (answerInputs.some((answer) => answer.id === inputId)) return "previous-answer";
      return "unclassified";
    };
    // 事項の流れの版 1（初回の点検から最初の次の一歩の判定まで）を始める（Issue #488）
    beginIssueFlow(1);
    for (const [index, text] of list.unresolved.entries()) {
      addOpenIssue(
        { id: `OI:unresolved:${index + 1}`, text, critical: true, status: "open" },
        "unresolved",
      );
    }

    // P1 の逆照合で、引用が原文に無い・1 か所に決まらない要件が残っていれば、Plan を確定させない
    // （Issue #382）。`run.ts` は同じ落ちを未達として数える（⑦ の合否）。ここでも同じ扱いにする。
    const quoteMisses = quoteMissesOf(reverse.unmet);
    if (quoteMisses.length > 0) {
      const missIssues: PlanOpenIssue[] = quoteMisses.map((miss, index) => ({
        id: `OI:reverse:${index + 1}`,
        text: miss.detail,
        critical: true,
        status: "open",
      }));
      // 返す一覧（`critical`＋引用の落ち）は今までどおりに組み、その**後に**、同じ行を診断の追跡へも積む
      // ——最後に残った事項の一覧と流れの件数に、実際に返す未解決事項を載せる（Issue #488）。由来は
      // 要件化まわりの未解決とする（有限の値。新しい由来は足せない）。結果・理由・止め方は変えない。
      const critical = openIssues.filter((issue) => issue.status === "open" && issue.critical);
      for (const missIssue of missIssues) addOpenIssue(missIssue, "unresolved");
      return {
        kind: "cannot-confirm",
        openIssues: [...critical, ...missIssues],
        reasons: reverseCheckReasons(quoteMisses),
        ...resultBase(),
      };
    }

    // 覆われていない原文の落ち（**コードが見つけた分も、会話が挙げた分も**）がやり直し後も残っていれば、
    // 目録・P3・P4 を呼ばずに確定させない（Issue #440）。P6 の照合でも同じ原文が覆われていないと数えられ、
    // P3〜P6 の費用を使ってから止まる経路を、P2 で早く止める。理由は引用の落ちと同じ写し方
    // （`reverseCheckReasons`）で組み、開いている事項は足さない——値（原文の断片・位置）を持ち込まない。
    const uncoveredMisses = reverse.unmet.filter((miss) => miss.kind === "uncovered-source");
    if (uncoveredMisses.length > 0) {
      return {
        kind: "cannot-confirm",
        openIssues: [],
        reasons: reverseCheckReasons(uncoveredMisses),
        ...resultBase(),
      };
    }

    // P1/P2 を抜けたので、要件の一覧・決定・了承除外が組まれた。以後に止まった走りは、この時点の一覧を
    // 「確定しなかった走りの一覧」に残す（Issue #957）。P1/P2 で止まった走りは `null` のままである。
    planStateForUnfinished = { requirements, decisions, acceptedUnwritable };

    // ── P3 目録の点検（語彙の決めどころ）。**P3 の洗い出しより先に回す**（Issue #419）────────
    const catalog = await runStage("catalog", () =>
      runCatalog({
        requirements: list.requirements.map((requirement) => ({ id: requirement.id, text: requirement.text })),
        judge: judgeBudget,
        source: input.source,
        threshold,
      }),
    );
    // 目録の門の判定を、既定の適用条件の事実として組む（Issue #408・#434。初回と差分で同じ関数）。
    recordAggregates(catalog);
    // 初回の判定も、既定を当てる前の系統の確認の控えに足す（Issue #1021）。B-1 の控えには足さない。
    for (const target of catalog.trace ?? []) {
      defaultAncestorStatusByTarget.set(catalogTargetKey(target.requirementId, target.facetId), target.status);
    }
    // 初回の目録の行を残す（Issue #1007）。点検の版は初回が 1（洗い出しの記録の版と同じ数え方）、往復の版は
    // そのときの `revision`。**事項はまだ開いていない**ので、扱いはすべて `not-open` で積み、洗い出しが
    // 成功して事項を登録した直後に `opened` へ変える。
    const initialCatalogCheck = surfaceChecks.length + 1;
    catalogTraceRows.push(
      ...buildCatalogTraceRows({
        targets: catalog.trace ?? [],
        check: initialCatalogCheck,
        round: revision,
        opened: new Set(),
        inherited: new Map(),
      }),
    );
    // P3 に渡す 3 つのデータを組む（Issue #419。初回と差分で同じ関数）。**ここでは決定も閉じた記録も
    // 作らない**——仮適用である。
    const catalogData: SurfaceCatalogData = buildCatalogData(catalog);

    // ── P3 洗い出し（目録に無い曖昧さ）──────────────────────────────
    // 初回に**データで見せた**事項 ID の集合（目録の開いている事項と、仮に適用した既定の 2 種と、既存の
    // 行）。呼ぶ側が構造化した対応から作る——文や ID の接頭辞の解析では作らない（Issue #464・#887）。
    const initialShownSources = {
      catalog: catalogData.openIssues.map((issue) => issue.id),
      defaults: catalogData.defaults.map((entry) => entry.issueId),
      inherited: [] as readonly string[],
      decisions: [] as readonly string[],
    };
    const initialShownIds: SurfaceShownIssueIds = {
      ...initialShownSources,
      existing: existingShownIssueIds(initialShownSources),
    };
    const surface = await runStageOutcome("surface", () =>
      runSurface({
        list,
        documents: input.documents,
        gateway,
        catalog: catalogData,
        shownIssueIds: initialShownIds,
        // 初回の洗い出しでも、応答が指す要件 ID を一覧の要件へ照合する（Issue #1058）。差分の対象の入力は
        // 渡さない（渡すと schema とデータが変わる）。
        checkListRequirementIds: true,
        onIdReuse: (rejection) => recordIdReuse(1, rejection),
        // 形に落ちた試行を、点検 1・そのときの往復・試行の番号つきで残す（Issue #957）。形に落ちた応答を
        // 受け取った段は観測済みである（応答の前に門・通信で終わった段と区別する）
        onShapeRejected: (rejection) => {
          shapeObserved.add("surface");
          recordShapeRetry("surface", 1, revision, rejection, initialShownIds);
        },
      }),
    );
    // 段が ok で返った段も観測済みにする（応答の前に門・通信で終わった段は未観測のまま）
    shapeObserved.add("surface");
    for (const ambiguity of surface.ambiguities) {
      addOpenIssue(
        {
          id: ambiguity.id,
          text: ambiguity.text,
          critical: ambiguity.critical,
          status: "open",
        },
        "surface",
      );
      // 生成時の要件 ID を、答える役へ渡すために対応を残す（Issue #444）
      surfaceIssueRequirements.set(ambiguity.id, ambiguity.requirementId);
      // 洗い出しの行の観点の ID は、新しい対応にだけ控える（Issue #1051）
      surfaceIssueFacets.set(ambiguity.id, ambiguity.facetId ?? null);
      // 前の答えとの関係を、入口の判定に使うため控える（Issue #1016）
      if (ambiguity.relation !== undefined) surfaceIssueRelations.set(ambiguity.id, ambiguity.relation);
    }
    // コードが目録から作った事項を、開いている事項に足す（04 §3・Issue #408）。**ID の接頭辞は解析
    // しない**——モデルが同じ形（`OI:catalog:`）の ID を作っても、この対応には入らないので既定の対象に
    // ならない（後で `applyDefaults` が重複として弾く）。
    for (const facet of catalog.unspecified) {
      const issue = catalogOpenIssue(facet);
      addOpenIssue(issue, "catalog");
      catalogIssueFacets.set(issue.id, facet);
    }
    // 事項を実際に登録したので、初回の目録の行の扱いを `opened` にする（Issue #1007）。洗い出しで止まった
    // 走りはここへ来ないので、行は `not-open` のまま残る。
    reflectCatalogTrace(initialCatalogCheck, catalog.unspecified, "opened");

    // ── surface-check（P3 の「書けない」の申告を、確認の前に判定の口で点検する。Issue #432）──
    // 申告 1 件ずつを点検し、**裏付けの取れた語彙の穴だけ**を了承除外の候補にする。判定は助言で
    // あり、点検は申告を減らす・止める方向にだけ効く。申告が 0 件なら判定を呼ばず、段を `ok` で残す
    // （`runSurfaceCheck` が早期に返す）。判定の予算が尽きれば、既存どおり段 `surface-check` の失敗
    // （`budget`）で止まる（`runStage` が `JudgeBudgetExceededError` を握る）。
    // **仕分けと裏付けは飛ばし（`skipTriage`。Issue #1050）、独立の再点検 1 回で決める**——#910 のあと
    // 仕分けの Jev が 1 件も答えず、落とし先の LLM は確信度を返さないため、仕分けの答えは使われない
    // （所有者の決定 2026-12-26）。再点検の口が無いときは、指定があっても今の動きのままである。
    // 点検 1 回ぶんの記録を、開始時に積む（途中停止でも件数が残る。Issue #434）
    surfaceChecks.push({ accepted: 0, dropped: 0, ambiguity: 0, unchecked: 0, judgments: [], diagnostics: [], completed: false });
    const initialCheckIndex = surfaceChecks.length - 1;
    const surfaceCheck = await runStage("surface-check", async () => {
      const value = await runSurfaceCheck({
        surface,
        documents: input.documents,
        judge: judgeBudget,
        // 再点検の宛先（Luna）は、同じ予算で包んだ落とし先だけを使う（主を再点検に使わない。Issue #432）
        ...(judgeBudget.fallback === undefined ? {} : { recheckJudge: judgeBudget.fallback }),
        // 仕分けと裏付けを飛ばし、全部の申告を番号の順でそのまま再点検へ渡す（Issue #1050）
        skipTriage: true,
        threshold,
        // 対象の要件の文（再点検の対象のデータ。Issue #432）
        requirements: new Map(requirements.map((requirement) => [requirement.id, requirement.text])),
        // 点検の材料（全要件の id・text。代わりの案の要件は外す。Issue #910）。文書は `documents` の全体
        materialRequirements: surfaceCheckMaterialRequirements(),
        docVersion: input.vocabularyVersion,
        // 段の途中までに得た分類・判定・診断を、続く裏付けや再点検の予算が尽きても残す（Issue #432）。
        // 段が止まっても途中までの記録が結果と診断ファイルに載る（`completed` は false のまま）。
        onProgress: (partial) => {
          surfaceChecks[initialCheckIndex] = {
            accepted: partial.accepted.length,
            dropped: partial.dropped.length,
            ambiguity: partial.ambiguities.length,
            unchecked: partial.unchecked.length,
            judgments: partial.judgments,
            diagnostics: partial.diagnostics,
            completed: false,
          };
        },
      });
      // 再点検のあとにも、生成と共有する締切・総呼び出し数の門を守る（Issue #432）
      checkGate("surface-check");
      return value;
    });
    surfaceChecks[initialCheckIndex] = {
      accepted: surfaceCheck.accepted.length,
      dropped: surfaceCheck.dropped.length,
      ambiguity: surfaceCheck.ambiguities.length,
      unchecked: surfaceCheck.unchecked.length,
      judgments: surfaceCheck.judgments,
      diagnostics: surfaceCheck.diagnostics,
      completed: true,
    };
    // 曖昧さと判定された申告（了承除外になるはずだった部分）は、**重大な**開いている事項にして P4 に渡す。
    // 聞かずに落とさない。
    for (const claim of surfaceCheck.ambiguities) {
      const id = surfaceCheckOpenIssueId(initialCheckIndex + 1, claim.index);
      addOpenIssue(
        {
          id,
          text: claim.part,
          critical: true,
          status: "open",
        },
        "surface-check",
      );
      // P3 の申告の対象の要件 ID を、答える役へ渡すために対応を残す（Issue #444）
      surfaceIssueRequirements.set(id, claim.requirementId);
    }
    // 未点検が 1 件でも残れば、P4・確認に進まず「確定できない」。理由は値の中身を含まない（Issue #432）。
    if (surfaceCheck.unchecked.length > 0) {
      return {
        kind: "cannot-confirm",
        openIssues: openIssues.filter((issue) => issue.status === "open" && issue.critical),
        reasons: surfaceCheckReasons(surfaceCheck.unchecked, initialCheckIndex + 1),
        ...resultBase(),
      };
    }

    /**
     * 受理した申告を、了承して除く部分（`accepted_unwritable`）に写す（§4・U-P2。Issue #434 で初回と
     * 差分の共通の関数に切り出した）。代わりの案の要件を足し、加えた件数を返す。
     * **1 件も写す前に、全部の申告の要件 ID が要件の一覧に在ることを確かめる**（Issue #1058）。1 件でも
     * 見つからなければ何も写さず `unknown-reference` を返し、呼ぶ側が `cannot-confirm` にする——黙って
     * 飛ばす形を残さない。例外は投げない。
     */
    const applyAcceptedUnwritable = (
      items: readonly PlanUnwritable[],
    ): { readonly kind: "applied"; readonly added: number } | { readonly kind: "unknown-reference" } => {
      const requirementIds = new Set(requirements.map((requirement) => requirement.id));
      if (items.some((item) => !requirementIds.has(item.requirementId))) return { kind: "unknown-reference" };
      // コードが ID の組を決めるための使用済みの集合（Issue #1047）。**Plan の全部の要件**の ID と部分 ID
      // （確認の検査は部分 ID の重複を要件をまたいで断る）・了承除外の表・受理した控えから組み、1 件写す
      // ごとに足す。
      const usedPartIds = new Set<string>();
      const usedRequirementIds = new Set<string>();
      for (const requirement of requirements) {
        usedRequirementIds.add(requirement.id);
        for (const part of requirement.parts) usedPartIds.add(part.id);
      }
      for (const entry of acceptedUnwritable) {
        usedPartIds.add(entry.part_id);
        usedRequirementIds.add(entry.alternative_id);
      }
      for (const snapshot of acceptedClaimSnapshots) {
        usedPartIds.add(snapshot.partId);
        usedRequirementIds.add(snapshot.alternativeId);
      }
      let added = 0;
      for (const item of items) {
        const index = requirements.findIndex((requirement) => requirement.id === item.requirementId);
        // 先頭で全部の要件 ID が一覧に在ることを確かめているので、ここで見つからないことはない
        const target = requirements[index] as PlanRequirement;
        const { partId, alternativeId } = acceptedUnwritableIdsOf({
          claimId: item.id,
          usedPartIds,
          usedRequirementIds,
        });
        const part: PlanPart = { id: partId, text: item.part, disposition: "accepted_removal" };
        requirements[index] = { ...target, parts: [...target.parts, part] };
        requirements.push({
          id: alternativeId,
          text: item.alternative,
          kind: "existence",
          origin: { input_id: target.origin.input_id, quote: item.alternative },
          parts: [],
        });
        usedPartIds.add(part.id);
        usedRequirementIds.add(alternativeId);
        acceptedUnwritable.push({
          part_id: part.id,
          alternative_id: alternativeId,
          basis: {
            doc_version: input.vocabularyVersion,
            location: item.part,
            // 根拠の ID は**確認の前・SHA を計算する前**に正規化する（Issue #398）。
            // 確定済みの Plan を読み込むときに書き換えない（読み込みの側では正規化しない）。
            constraint_id: normalizeConstraintId(item.constraintIds[0] ?? ""),
          },
        });
        // 受理した申告の控えを残す（対象外の再申告を、安全に証明できる重複としてだけ除く。Issue #434・D3）
        acceptedClaimSnapshots.push({
          requirementId: item.requirementId,
          partId: part.id,
          part: item.part,
          reason: item.reason,
          alternative: item.alternative,
          alternativeId,
          constraintIds: item.constraintIds.slice(),
          requirementText: target.text,
          changeKey: diffChangeKey(target),
          docVersion: input.vocabularyVersion,
        });
        added += 1;
      }
      return { kind: "applied", added };
    };

    // 受理した申告（語彙の穴で裏付けが取れたもの）だけを、了承して除く部分（`accepted_unwritable`）に写す
    // （§4・U-P2）。落とした申告・曖昧さと判定した申告の要件は**そのまま残す**（Build が書く）。代わりの案は、
    // 宣言で書ける近い形を 1 つ出したものなので、要件として残し、部分から代わりの案の ID で指す。
    // **初回と差分で同じ関数**を使う（Issue #434）。要件の一覧に無い ID の申告が届いたら、1 件も写さずに
    // 確定できない（Issue #1058。差分の対象が引けないときの先例と同じ理由の形）。
    if (applyAcceptedUnwritable(surfaceCheck.accepted).kind === "unknown-reference") {
      return {
        kind: "cannot-confirm",
        openIssues: openIssues.filter((issue) => issue.status === "open" && issue.critical),
        reasons: [{ source: "plan-check", code: "unknown_reference", path: "requirements" }],
        ...resultBase(),
      };
    }

    // ── 往復（P4 質問 → 次の一歩 → P5 答えの反映）────────────────────────
    const turns: PlanTurn[] = [];
    const priorAnswers: ClassifiedAnswer[] = [];
    const askedQuestionIds = new Set<string>();
    let followUpQuestions: readonly PlanQuestion[] = [];
    /** 既定で決めたこと（確認の画面が「既定で決めたこと」を出すための並び。Issue #408） */
    const defaultDecisions: PlanDecision[] = [];
    /** 系統の祖先の文で閉じた事項（確認の画面に渡す並び。Issue #1036） */
    const ancestorClosures: PlanConfirmationAncestorClosure[] = [];

    const planDraft = () => ({
      schema_version: PLAN_SPEC_SCHEMA_VERSION,
      plan_id: input.planId,
      revision,
      vocabulary_version: input.vocabularyVersion,
      inputs: [...sourceInputs, ...questionInputs, ...answerInputs] as readonly PlanInput[],
      requirements: requirements as readonly PlanRequirement[],
      open_issues: openIssues as readonly PlanOpenIssue[],
      decisions,
      accepted_unwritable: acceptedUnwritable,
    });
    const confirmationView = (): PlanConfirmationView => ({
      plan: planDraft(),
      diff: requirements.flatMap((requirement): readonly PlanChange[] =>
        requirement.change === undefined ? [] : [requirement.change],
      ),
      unwritable: acceptedUnwritable,
      // 既定で決めたこと（ID の接頭辞では見分けない。下書きの並びから出す。Issue #408）
      closedByDefault: defaultDecisions.slice(),
      // 系統の祖先の文で閉じた事項は、該当するときだけ欄を出す（Issue #1036）
      ...(ancestorClosures.length === 0 ? {} : { ancestorClosures: ancestorClosures.slice() }),
    });

    /**
     * 解決の対象（同じ ID の open の行）を 1 つに取る（Issue #460）。open の行がちょうど 1 行ならその位置を
     * 返す。0 行なら何も閉じず件数を記録して `undefined`。2 行以上なら ID だけで閉じず（畳まない・
     * まとめて閉じない）、問いを出す前の停止で先に止まる設計だが、到達したら不変条件の破れとして同じ理由で
     * 止める（`undefined` を返さずに投げる）。
     */
    const resolveTargetIndex = (issueId: string): number | undefined => {
      const target = resolveTargetOf(openIssues, issueId);
      if (target.kind === "none") {
        emptyResolveTargets += 1;
        return undefined;
      }
      if (target.kind === "multiple") throw new PlanOpenIssueConflictStop();
      return target.index;
    };

    const resolveIssue = (
      issueId: string,
      answerId: string,
      kind: "main" | "also-closes",
    ): PlanAnswerClosureIssue | undefined => {
      const index = resolveTargetIndex(issueId);
      const issue = index === undefined ? undefined : openIssues[index];
      if (index === undefined || issue === undefined) return undefined;
      openIssues[index] = { ...issue, status: "resolved", resolution: { answer_id: answerId } };
      // 事項の流れに、閉じ方の別（主の事項／一緒に閉じる事項）で数える（Issue #488）
      if (currentIssueFlow !== null) {
        if (kind === "main") currentIssueFlow.closedAnswerMain += 1;
        else currentIssueFlow.closedAlsoCloses += 1;
      }
      // 閉じた行の ID を、コードが持つ対応から写す（文は取らない。Issue #930）
      const facet = catalogIssueFacets.get(issueId);
      return {
        issueId,
        how: kind === "main" ? "main" : "also",
        requirementId: facet?.requirementId ?? surfaceIssueRequirements.get(issueId) ?? null,
        facetId: facet?.facetId ?? null,
      };
    };

    /** 問いの主の事項と、一緒に閉じる事項（`alsoCloses`）を、同じ答えの ID で閉じる（04 §3 P4） */
    const resolveQuestionIssues = (question: PlanQuestion, answerId: string): void => {
      const closed: PlanAnswerClosureIssue[] = [];
      const main = resolveIssue(question.openIssueId, answerId, "main");
      if (main !== undefined) closed.push(main);
      for (const id of alsoClosesOf(question)) {
        const entry = resolveIssue(id, answerId, "also-closes");
        if (entry !== undefined) closed.push(entry);
      }
      // 受理した答えごとに、閉じた行（対象が見つかった行だけ）を残す（Issue #930）
      const answerRequirementId = `R:${answerId}`;
      answerClosures.push({
        answerId,
        questionId: question.id,
        revision,
        answerRequirementId: requirements.some((requirement) => requirement.id === answerRequirementId)
          ? answerRequirementId
          : null,
        closed,
      });
    };

    /**
     * 答えの、問いが指した事項の集合（主の事項と `alsoCloses`）と、答え由来の要件を控える（Issue #461）。
     * 引き継ぎの判定は、この控えと、目録の対応・決定・閉じた記録だけを使う。
     */
    const recordAnswerContext = (answerId: string, question: PlanQuestion, requirementText: string): void => {
      answerIssueIds.set(answerId, [question.openIssueId, ...alsoClosesOf(question)]);
      answerDerivedRequirements.push({ id: `R:${answerId}`, text: requirementText });
      // 入口の材料（問いの主の事項の出どころ・関係・対象の要件。Issue #1016）。出どころと関係は記録から写す
      const mainIndex = openIssues.findIndex((issue) => issue.id === question.openIssueId);
      const mainIssue = mainIndex < 0 ? undefined : openIssues[mainIndex];
      if (mainIssue !== undefined) {
        const origin = openIssueOrigins[mainIndex] ?? openIssueSources[mainIndex] ?? "unresolved";
        const relation = surfaceIssueRelations.get(question.openIssueId);
        // 対象の要件 ID は、この答えの閉じた記録の主の行から写す（引けなければ null）
        const mainRow = answerClosures
          .find((closure) => closure.answerId === answerId)
          ?.closed.find((row) => row.how === "main");
        answerMainIssues.set(answerId, {
          issueId: question.openIssueId,
          origin,
          ...(relation === undefined ? {} : { relation }),
          requirementId: mainRow?.requirementId ?? null,
        });
        // 入口の材料を残す（Issue #1016）
      }
    };

    /** 依頼文で閉じた事項を、聞かずに決めたこと（`decisions`）にして閉じる（04 §3 P4・Issue #370） */
    const applySourceClosure = (closure: PlanSourceClosure): void => {
      const index = resolveTargetIndex(closure.issueId);
      const issue = index === undefined ? undefined : openIssues[index];
      if (index === undefined || issue === undefined) return;
      const decisionId = `${SOURCE_CLOSURE_DECISION_PREFIX}${closure.issueId}`;
      decisions.push({
        id: decisionId,
        subject: issue.text,
        value: closure.value,
        reason: closure.quote,
      });
      closureDecisionIds.set(closure.issueId, decisionId);
      openIssues[index] = {
        ...issue,
        status: "resolved",
        resolution: { decision_id: decisionId, reason: closure.quote },
      };
      // 事項の流れに、依頼文で閉じた件数を数える（Issue #488）
      if (currentIssueFlow !== null) currentIssueFlow.closedSource += 1;
    };

    /**
     * 許可の表の既定で、未指定の事項のうち適用条件に合う**重大でない**ものを閉じる（04 §3「既定で
     * 決めてよいものは聞かない」・Issue #408）。**最初の往復を含め、各往復で P4 の要否を決める前に**
     * 呼ぶ。閉じた事項は P4 の材料に含めず、問数・往復も消費しない。
     *
     * 系統の祖先が「決まっている」と判定した観点（`defaultSuppressedByTarget`）は、既定を当てずに
     * `D:ancestor` の決定で閉じる（Issue #1032）。対象は、**コードが目録から作った事項**（`catalogIssueFacets`）
     * だけである。モデルが同じ形（`OI:catalog:`）の ID を作った事項・重複した ID の事項・重大な事項は対象に
     * しない。適用条件は、目録の判定の結果（要件ごとの門の判定）だけを見る。**表の外の事項（権限・自由文・
     * 矛盾の再質問・P1 の未解決）は閉じない。**
     */
    const applyDefaults = (): void => {
      const counts = new Map<string, number>();
      for (const issue of openIssues) counts.set(issue.id, (counts.get(issue.id) ?? 0) + 1);
      for (const [issueId, facet] of catalogIssueFacets) {
        // 重複した ID は既定の対象にしない（同じ ID の事項が 2 つ以上ある）
        if ((counts.get(issueId) ?? 0) !== 1) continue;
        const index = openIssues.findIndex((issue) => issue.id === issueId && issue.status === "open");
        const issue = openIssues[index];
        // 重大な事項は既定の対象にしない
        if (issue === undefined || issue.critical) continue;
        const applied = defaultFor(facet);
        // 表に無い観点・適用条件に合わない（no-match）・判定できない（unknown）は閉じない
        if (applied === undefined) continue;
        // 系統の祖先が「決まっている」と判定した観点は、既定を当てずに `D:ancestor` の決定で閉じる
        // （依頼文と祖先の要件の文を指す。Issue #1032）
        const suppressedAncestor = defaultSuppressedByTarget.get(
          catalogTargetKey(facet.requirementId, facet.facetId),
        );
        if (suppressedAncestor !== undefined) {
          const decisionId = ancestorDecisionId(issueId);
          const value = ancestorDecisionValue(suppressedAncestor);
          const reason = ancestorDecisionReason(suppressedAncestor, facet.facetId);
          decisions.push({ id: decisionId, subject: issue.text, value, reason });
          openIssues[index] = { ...issue, status: "resolved", resolution: { decision_id: decisionId, reason } };
          closedByAncestors.push({ issueId, facetId: facet.facetId, ancestorRequirementId: suppressedAncestor });
          ancestorClosures.push({
            decisionId,
            requirementId: facet.requirementId,
            facetId: facet.facetId,
            ancestorRequirementId: suppressedAncestor,
          });
          // 孫で B-1 が (d) として引き継げるよう、引き継ぎの表に足す（Issue #1032）
          inheritedFacetTable.set(issueId, {
            requirementId: facet.requirementId,
            facetId: facet.facetId,
            decisionId,
            value,
            // D:ancestor の行は「答えではない」（値が答えの値ではなく、定めた文のため。Issue #1043）
            answerId: null,
          });
          // 事項の流れに、系統の祖先の文で閉じた件数を数える（`total` に含める。Issue #1032）
          if (currentIssueFlow !== null) currentIssueFlow.closedAncestor += 1;
          continue;
        }
        const decisionId = defaultDecisionId(issueId);
        const reason = `${applied.reason}（観点: ${facet.facetId}）`;
        const decision: PlanDecision = { id: decisionId, subject: issue.text, value: applied.value, reason };
        decisions.push(decision);
        defaultDecisions.push(decision);
        openIssues[index] = { ...issue, status: "resolved", resolution: { decision_id: decisionId, reason } };
        closedByDefaults.push({ issueId, facetId: facet.facetId, value: applied.value });
        closureDecisionIds.set(issueId, decisionId);
        // 事項の流れに、既定で閉じた件数を数える（Issue #488）
        if (currentIssueFlow !== null) currentIssueFlow.closedDefault += 1;
      }
    };

    /** 参照用の文脈に載せる、関係する問いと答え（差分の判定に要る文脈。Issue #434） */
    const relatedQuestionsAndAnswers = (
      allInputs: readonly PlanInput[],
    ): readonly SurfaceContextQuestionAnswer[] => {
      const questionMap = new Map(
        allInputs
          .filter((one): one is PlanQuestionInput => one.kind === "question")
          .map((question) => [question.id, question]),
      );
      const entries: SurfaceContextQuestionAnswer[] = [];
      for (const answer of allInputs) {
        if (answer.kind !== "answer") continue;
        const question = questionMap.get(answer.question_id);
        if (question === undefined) continue;
        const answerText =
          answer.choice_id !== undefined
            ? question.choices.find((choice) => choice.id === answer.choice_id)?.text ?? answer.choice_id
            : answer.free_text ?? "";
        entries.push({ questionId: question.id, question: question.text, answerId: answer.id, answer: answerText });
      }
      return entries;
    };

    /**
     * その往復の P5 のあと（「全部推奨で進める」の道を含む）、**その往復で増えた・変わった要件だけ**を
     * 目録・洗い出し・申告の点検に掛ける（Issue #434）。対象は `selectDiffRequirements` で選ぶ
     * （`changed`・`removed` は元の要件 ID を引く。引けなければ確定させない側に倒す）。判定に要る文脈
     * （点検時点の全要件・既存の決定・了承除外・関係する問いと答え）は**参照用のデータ**として渡し、
     * 応答が指す要件 ID は**この往復の差分の集合**へ照合する。新しく開いた事項・了承除外は、既存の既定の
     * 適用と P4 の流れに載る（`turns` に積んだあとに呼ぶ）。未点検の申告が残れば「確定できない」を返す。
     * **対象が 0 件なら、どの段も呼ばず `undefined`**。
     */
    const reviewAddedRequirements = async (): Promise<PlanResult | undefined> => {
      const unreviewedChanges = requirements.filter((requirement) => {
        const key = diffChangeKey(requirement);
        return key !== undefined && !reviewedDiffKeys.has(key);
      });
      if (unreviewedChanges.length === 0) return undefined;
      // 差分点検 1 回ぶんの記録を、**開始時に積む**——途中で止まった往復も数えられる（Issue #434）
      const reviewRecord: MutableDiffReview = {
        round: turns.length,
        added: unreviewedChanges.length,
        openIssues: 0,
        acceptedUnwritable: 0,
        // 形が正しい応答を走査できたときだけ真にする（未照合と真の 0 件を区別する。D1）
        scanned: false,
        claims: 0,
        ambiguities: 0,
        deduped: 0,
        rejectedClaims: 0,
        rejectedAmbiguities: 0,
        kinds: new Map(),
        dedupedIndexes: [],
        inheritKinds: new Map(),
        inheritNoParent: 0,
        inheritMultipleParents: 0,
        inheritMisses: new Map(),
        inheritAncestor: 0,
        inheritEntrance: 0,
        inheritStopped: 0,
        defaultsNotApplied: 0,
        defaultsStoppedUnknown: 0,
        openBySource: new Map(),
      };
      diffReviews.push(reviewRecord);

      // 対象（この往復で増えた・変わった要件）を選ぶ。変更・削除が指す元の要件を解決できなければ、
      // 勝手に点検の対象を作らず、確定させない側に倒す（Issue #434）
      const selection = selectDiffRequirements(requirements, reviewedDiffKeys);
      if (selection.kind === "unresolved") {
        return {
          kind: "cannot-confirm",
          openIssues: openIssues.filter((issue) => issue.status === "open" && issue.critical),
          reasons: [{ source: "plan-check", code: "unknown_reference", path: "requirements" }],
          ...resultBase(),
        };
      }
      const diff = selection.targets;
      for (const requirement of diff) {
        const key = diffChangeKey(requirement);
        if (key !== undefined) reviewedDiffKeys.add(key);
      }
      // この往復の差分の要件 ID（**最初の出現の順・重複なし**。Issue #483・#484）。**持ち主はこの 1 つの
      // 並び**である——照合の集合・データの塊・差分の洗い出しの schema の `enum` のすべてを、ここから
      // 組む（別の箇所で組み直さない。`enum` に重複を残さない）。**行（`diff`）は畳まない**——一意に
      // するのは ID の値だけである。対象が 0 件ならこの経路へ来ないので、空でない並びになる。
      const [firstDiffId, ...restDiffIds] = [...new Set(diff.map((requirement) => requirement.id))];
      if (firstDiffId === undefined) return undefined;
      const diffRequirementIds: readonly [string, ...string[]] = [firstDiffId, ...restDiffIds];

      /** 対象外の参照を、内部の対応で有限の分類に写す（Issue #434。モデルに選ばせない） */
      const classifyOutOfScope = (requirementId: string): DiffOutOfScopeKind => {
        const matches = requirements.filter((requirement) => requirement.id === requirementId);
        // 存在しない ID と、存在するが分類できない ID を混同しない（§3）
        if (matches.length === 0) return "unknown";
        if (matches.length !== 1) return "unclassified";
        // 代案（accepted_unwritable の参照）を先に見る——代案の origin は元の要件から継承される（§3）
        if (acceptedUnwritable.some((entry) => entry.alternative_id === requirementId)) return "alternative";
        const requirement = matches[0];
        if (requirement === undefined) return "unclassified";
        const inputId = requirement.origin.input_id;
        if (sourceInputs.some((source) => source.id === inputId)) return "source";
        if (answerInputs.some((answer) => answer.id === inputId)) return "previous-answer";
        return "unclassified";
      };
      /** 対象外の参照 1 つを、分類別の件数（写し）に数える（Issue #434・#484） */
      const countKind = (
        kinds: Map<DiffOutOfScopeKind, { claims: number; ambiguities: number }>,
        kind: DiffOutOfScopeKind,
        ref: SurfaceOutOfScopeRef,
      ): void => {
        const current = kinds.get(kind) ?? { claims: 0, ambiguities: 0 };
        if (ref.kind === "claim") current.claims += 1;
        else current.ambiguities += 1;
        kinds.set(kind, current);
      };
      /**
       * 対象外の「書けない」の申告が、**受理済みの申告の正確な再申告**か（§3 の 2・3。Issue #434）。
       * 判定は純粋な関数 `isAcceptedUnwritableDuplicate` が行う。
       */
      const isAcceptedDuplicateClaim = (claim: PlanUnwritable): boolean =>
        isAcceptedUnwritableDuplicate({
          claim,
          requirements,
          acceptedUnwritable,
          snapshots: acceptedClaimSnapshots,
          docVersion: input.vocabularyVersion,
        });

      const inputsNow: readonly PlanInput[] = [...sourceInputs, ...questionInputs, ...answerInputs];
      const textOf = (requirement: PlanRequirement): string =>
        requirementTextWithQuestionContext(requirement, inputsNow, openIssues);

      // ── 差分の目録（対象は差分だけ。Issue #434）────────────────────────
      const diffCatalogRequirements: readonly CatalogRequirement[] = diff.map((requirement) => ({
        id: requirement.id,
        text: textOf(requirement),
      }));
      // この往復の点検の版（初回 1 に続く番号。`surfaceChecks` は初回の分だけ積んである）
      const diffCheckNumber = surfaceChecks.length + 1;
      // 差分点検が目録と洗い出しへ**渡した入力**の写し（Issue #1008）。**目録を呼ぶ前**に、渡す要件の一覧と
      // 入口の事項索引・再申告除外の材料を写して 1 行積む——目録が上限などで止まっても、行と目録の入力・索引は
      // 残る。洗い出しの入力は、用意できた時点で同じ行に足す（`withPlanDiffInputSurface`）。
      const diffInputTraceIndex = diffInputTraceRows.length;
      diffInputTraceRows.push(
        buildPlanDiffInputTrace({
          round: revision,
          check: diffCheckNumber,
          catalogRequirements: diffCatalogRequirements,
          issues: diffInputIssueIndex(),
          recheck: {
            requirements,
            acceptedUnwritable,
            snapshots: acceptedClaimSnapshots.map((snapshot) => ({
              requirementId: snapshot.requirementId,
              partId: snapshot.partId,
              part: snapshot.part,
              reason: snapshot.reason,
              alternative: snapshot.alternative,
              alternativeId: snapshot.alternativeId,
              constraintIds: snapshot.constraintIds.slice(),
              requirementText: snapshot.requirementText,
              changeKey: snapshot.changeKey === undefined ? null : snapshot.changeKey,
              docVersion: snapshot.docVersion,
            })),
            docVersion: input.vocabularyVersion,
          },
        }),
      );
      const diffCatalog = await runStage("catalog", () =>
        runCatalog({
          requirements: diffCatalogRequirements,
          judge: judgeBudget,
          source: input.source,
          threshold,
        }),
      );
      recordAggregates(diffCatalog);

      // ── 引き継ぐ観点を決める（Issue #461）──────────────────────────────
      // 答えから生まれた要件について、その答えが解いた観点と、親の要件で答え・依頼文・既定・引き継ぎで
      // 決まっている観点を、コードが持つ対応と一意に引けた根拠だけで引き継ぐ。引き継いだ観点は、開いた
      // 事項として足さず・既定の対応にも入れず・P4 に渡さない（答え直後の連鎖を止める）。根拠が引けない
      // 観点は今までどおり開く（分類と件数だけ記録に残す）。
      const appliedInheritance: { facet: InheritedFacet; diffFacet: UnspecifiedFacet }[] = [];
      const inheritedSkip = new Set<string>();
      const inheritanceMisses = new Map<InheritFacetMissKind, number>();
      const inheritanceKinds = new Map<string, number>();
      let inheritanceNoParent = 0;
      let inheritanceMultipleParents = 0;
      let inheritanceEntrance = 0;
      let inheritanceAncestor = 0;
      let inheritanceStopped = 0;
      // `D:ancestor` で閉じた事項の ID（B-1 に渡す `catalogFacets` からだけ除く。Issue #1032）
      const ancestorClosedIssueIds = new Set(closedByAncestors.map((closure) => closure.issueId));
      // 目録の判定を**往復をまたいで**控える（Issue #1016 の 1）。今の差分の判定で上書きし、前の往復の
      // 「決まっている」「判定不明」も後の往復の孫の走査へ届ける。書き出した記録は読み直さない（その場で控える）。
      for (const target of diffCatalog.trace ?? []) {
        const key = catalogTargetKey(target.requirementId, target.facetId);
        catalogStatusByTarget.set(key, target.status);
        // 既定を当てる前の系統の確認の控えにも、同じ差分の判定を足す（Issue #1021。B-1 の控えとは別）
        defaultAncestorStatusByTarget.set(key, target.status);
      }
      const diffStatusTargets: readonly InheritFacetCatalogTarget[] = [...catalogStatusByTarget.entries()].map(
        ([key, status]) => {
          const [requirementId, facetId] = key.split("\u0000");
          return { requirementId: requirementId as string, facetId: facetId as string, status };
        },
      );
      // 答え由来の要件ごとの、系統の並び（親を先頭に近い順。Issue #1021）。既定を当てる前の確認に使う。
      // 答えの ID と、その答えが閉じた要件の ID も添える（Issue #1043 の条件 4・5 に使う）。
      const answerRequirementLineage = new Map<
        string,
        {
          readonly lineage: readonly string[];
          readonly answerId: string;
          readonly closedRequirementIds: readonly string[];
        }
      >();
      for (const requirement of diff) {
        const change = requirement.change;
        if (change === undefined || change.kind !== "added") continue;
        const answerId = change.answer_id;
        // 答えから生まれた要件（`R:<答えの ID>`）だけを対象にする
        if (requirement.id !== `R:${answerId}`) continue;
        // この答えが閉じた行の要件 ID（主と `alsoCloses`。複数要件を閉じたときは (a) に限る。Issue #1016 の 2）
        const closedRequirementIds = [
          ...new Set(
            answerClosures
              .filter((closure) => closure.answerId === answerId)
              .flatMap((closure) => closure.closed.map((row) => row.requirementId))
              .filter((id): id is string => id !== null),
          ),
        ];
        // この往復の差分の目録が、この答え由来の要件の上で**開いた観点**（Issue #1016 の 4）
        const openedFacets = diffCatalog.unspecified
          .filter((facet) => facet.requirementId === requirement.id)
          .map((facet) => facet.facetId);
        // 系統の並び（親を先頭に近い順。Issue #1021）。親は系統の行の親（#1007 と同じ関数）、その上は
        // `ancestorRequirementIdsOf`（#1016 と同じ関数）——辿り方を新しく作らない。
        const parentRequirementId = buildAnswerLineageRow({
          answerId,
          requirementId: requirement.id,
          answerClosures,
        }).parentRequirementId;
        const ancestors = ancestorRequirementIdsOf(requirement.id, answerClosures);
        // 答えが 2 つ以上の要件を閉じたとき（主と `alsoCloses` が別の要件）は、系統の親の選び方が 1 つに
        // 定まらない（B-1 の #1016 と同じ理由）。**根拠の祖先を 1 つに選べない**ので、どの祖先の文を指す
        // 決定にするかを決められない——規則を働かせない（Issue #1032）。
        if (closedRequirementIds.length <= 1) {
          answerRequirementLineage.set(requirement.id, {
            lineage: parentRequirementId === null ? ancestors : [parentRequirementId, ...ancestors],
            answerId,
            closedRequirementIds,
          });
        }
        const result = inheritFacetsForAnswer({
          answerId,
          issueIds: answerIssueIds.get(answerId) ?? [],
          issues: openIssues.map((issue) => ({
            id: issue.id,
            status: issue.status,
            ...(issue.resolution === undefined ? {} : { resolution: issue.resolution }),
          })),
          // `D:ancestor` で閉じた事項は、B-1 に渡す `catalogFacets` からだけ除く（`catalogIssueFacets` からは
          // 除かない）。除かないと同じ事項 ID が `catalogFacets` と `previous` の両方から届き、B-1 は
          // `multiple` に数えて (d) に届かない（Issue #1032）。
          catalogFacets: [...catalogIssueFacets.entries()]
            .filter(([issueId]) => !ancestorClosedIssueIds.has(issueId))
            .map(([issueId, facet]) => ({
              issueId,
              requirementId: facet.requirementId,
              facetId: facet.facetId,
            })),
          answerRequirements: answerDerivedRequirements.slice(),
          decisions: decisions.map((decision) => ({ id: decision.id, value: decision.value })),
          defaultClosures: closedByDefaults.map((closure) => ({
            issueId: closure.issueId,
            facetId: closure.facetId,
            decisionId: closureDecisionIds.get(closure.issueId) ?? "",
            value: closure.value,
          })),
          sourceClosures: closedBySource.map((closure) => ({
            issueId: closure.issueId,
            decisionId: closureDecisionIds.get(closure.issueId) ?? "",
            value: closure.value,
          })),
          previous: [...inheritedFacetTable.entries()].map(([issueId, entry]) => ({
            issueId,
            requirementId: entry.requirementId,
            facetId: entry.facetId,
            decisionId: entry.decisionId,
            value: entry.value,
            answerId: entry.answerId,
          })),
          // 穴 1 の入口と、穴 2 の祖先（系統の関数の並びそのもの。Issue #1016）
          ...(answerMainIssues.get(answerId) === undefined ? {} : { mainIssue: answerMainIssues.get(answerId) as InheritFacetMainIssue }),
          ancestors,
          catalogTargets: diffStatusTargets,
          openedFacets,
          closedRequirementIds,
        });
        inheritanceNoParent += result.noParent;
        inheritanceMultipleParents += result.multipleParents;
        for (const miss of result.unresolved) {
          inheritanceMisses.set(miss.kind, (inheritanceMisses.get(miss.kind) ?? 0) + miss.count);
        }
        // 入口・祖先の件数と止めた件数は、**差分が実際に開いた観点へ適用したとき**だけ数える
        // （`openedFacets` に限って数えた結果を受け取る。開かなかった観点を引き継ぎに数えない。Issue #1016 の 4）
        for (const facet of result.facets) {
          const key = `${requirement.id}\u0000${facet.facetId}`;
          if (inheritedSkip.has(key)) continue;
          // 目録が開かなかった観点は、引き継ぐ対象（開き直す事項）が無い
          const diffFacet = diffCatalog.unspecified.find(
            (candidate) => candidate.requirementId === requirement.id && candidate.facetId === facet.facetId,
          );
          if (diffFacet === undefined) continue;
          inheritedSkip.add(key);
          appliedInheritance.push({ facet, diffFacet });
          if (facet.entrance !== undefined) inheritanceEntrance += 1;
          if (facet.depth !== undefined && facet.depth >= 2) inheritanceAncestor += 1;
          inheritanceKinds.set(
            `${facet.kind}\u0000${facet.facetId}`,
            (inheritanceKinds.get(`${facet.kind}\u0000${facet.facetId}`) ?? 0) + 1,
          );
        }
        // 止めた件数は、差分が開いた観点ごとに数える（引き継ぎ 0 件の観点も残す。Issue #1016 の 4）
        inheritanceStopped += result.stoppedAtIntermediate ?? 0;
      }
      for (const [kind, count] of inheritanceMisses) {
        reviewRecord.inheritMisses.set(kind, (reviewRecord.inheritMisses.get(kind) ?? 0) + count);
      }
      for (const [key, count] of inheritanceKinds) {
        reviewRecord.inheritKinds.set(key, (reviewRecord.inheritKinds.get(key) ?? 0) + count);
      }
      reviewRecord.inheritNoParent += inheritanceNoParent;
      reviewRecord.inheritMultipleParents += inheritanceMultipleParents;
      reviewRecord.inheritEntrance += inheritanceEntrance;
      reviewRecord.inheritAncestor += inheritanceAncestor;
      reviewRecord.inheritStopped += inheritanceStopped;
      const effectiveUnspecifiedBeforeAncestorAnswered = diffCatalog.unspecified.filter(
        (facet) => !inheritedSkip.has(`${facet.requirementId}\u0000${facet.facetId}`),
      );
      // ── 既定を当てる前に系統の祖先を見る（Issue #1021）────────────────────────────
      // この往復で開く観点（引き継いだ観点は除く）のうち、既定があるものについて 1 回だけ判定し、控える。
      // 「当てない」を返した観点は、`applyDefaults` が `D:ancestor` の決定で閉じ、仮の既定
      // （`buildCatalogData`）は同じ定めた文で載せる——どちらもこの控えを引く（往復ごとに数え直さない。
      // Issue #1032）。
      const defaultStatuses: readonly InheritFacetCatalogTarget[] = [...defaultAncestorStatusByTarget.entries()].map(
        ([key, status]) => {
          const [requirementId, facetId] = key.split("\u0000");
          return { requirementId: requirementId as string, facetId: facetId as string, status };
        },
      );
      // 「その観点の事項の行がある」は、目録の事項と引き継いだ観点の表の両方から作る（Issue #1021）
      const defaultRows: readonly CatalogRowRef[] = [
        ...[...catalogIssueFacets.values()].map((facet) => ({
          requirementId: facet.requirementId,
          facetId: facet.facetId,
        })),
        ...[...inheritedFacetTable.values()].map((entry) => ({
          requirementId: entry.requirementId,
          facetId: entry.facetId,
        })),
      ];
      // ── 系統の答えで重大な観点を閉じる（Issue #1043）──────────────────────────────
      // B-1 の後・洗い出しの前に 1 回だけ判定し、閉じる観点を `effectiveUnspecified` から外す。目録の
      // 開いた事項として洗い出しに見せない。決定は #1032 の関数をそのまま使う（祖先は X）。
      const ancestorAnsweredSkip = new Set<string>();
      const ancestorAnsweredClosures: {
        readonly facet: UnspecifiedFacet;
        readonly issue: { readonly id: string; readonly text: string; readonly critical: boolean; readonly status: "open" };
        readonly decisionId: string;
        readonly value: string;
        readonly reason: string;
        readonly decision: PlanDecision;
        readonly nearestRequirementId: string;
        readonly answerId: string;
        readonly answerRequirementId: string | null;
      }[] = [];
      /**
       * 系統の行の答えの根拠を組む（Issue #1043）。同じ ID の行が 2 つ以上あれば数えない行（`answerId: null`）。
       * 答えで解けた目録の行は `resolution.answer_id`、引き継いだ行は表の `answerId` を写す。
       */
      const buildAncestorAnsweredRows = (): readonly AncestorAnsweredRow[] => {
        const idCounts = new Map<string, number>();
        for (const issue of openIssues) idCounts.set(issue.id, (idCounts.get(issue.id) ?? 0) + 1);
        const rows: AncestorAnsweredRow[] = [];
        for (const issue of openIssues) {
          const facet = catalogIssueFacets.get(issue.id);
          const inherited = inheritedFacetTable.get(issue.id);
          const requirementId = facet?.requirementId ?? inherited?.requirementId;
          const facetId = facet?.facetId ?? inherited?.facetId;
          if (requirementId === undefined || facetId === undefined) continue;
          const duplicated = (idCounts.get(issue.id) ?? 0) > 1;
          let answerId: string | null = null;
          if (!duplicated) {
            if (issue.status === "resolved" && issue.resolution?.answer_id !== undefined) {
              answerId = issue.resolution.answer_id;
            } else if (inherited !== undefined) {
              answerId = inherited.answerId;
            }
          }
          rows.push({ requirementId, facetId, answerId });
        }
        return rows;
      };
      const answeredRows = buildAncestorAnsweredRows();
      const answerRequirementIds = answerDerivedRequirements.map((requirement) => requirement.id);
      for (const [requirementId, { lineage, answerId, closedRequirementIds }] of answerRequirementLineage) {
        const contradictsAnswer = answerMainIssues.get(answerId)?.relation === "contradicts-answer";
        for (const facet of effectiveUnspecifiedBeforeAncestorAnswered) {
          if (facet.requirementId !== requirementId) continue;
          if (!facet.critical) continue;
          const outcome = ancestorAnsweredOutcome({
            requirementId,
            facetId: facet.facetId,
            lineage,
            statuses: defaultStatuses,
            rows: answeredRows,
            answerRequirementIds,
            closedRequirementIds,
            contradictsAnswer,
          });
          if (outcome.verdict !== "close") continue;
          const nearestRequirementId = outcome.nearestRequirementId as string;
          const answerIdOfRow = outcome.answerId as string;
          const key = catalogTargetKey(facet.requirementId, facet.facetId);
          ancestorAnsweredSkip.add(key);
          const issue = catalogOpenIssue(facet);
          const decisionId = ancestorDecisionId(issue.id);
          const value = ancestorDecisionValue(nearestRequirementId);
          const reason = ancestorDecisionReason(nearestRequirementId, facet.facetId);
          const decision: PlanDecision = { id: decisionId, subject: issue.text, value, reason };
          // 条件 3 の答えの要件は、答えの閉じた記録から渡す（組み立てない）
          const answerRequirementId =
            answerClosures.find((closure) => closure.answerId === answerIdOfRow)?.answerRequirementId ?? null;
          ancestorAnsweredClosures.push({
            facet,
            issue,
            decisionId,
            value,
            reason,
            decision,
            nearestRequirementId,
            answerId: answerIdOfRow,
            answerRequirementId,
          });
        }
      }
      const effectiveUnspecified = effectiveUnspecifiedBeforeAncestorAnswered.filter(
        (facet) => !ancestorAnsweredSkip.has(`${facet.requirementId}\u0000${facet.facetId}`),
      );
      for (const [requirementId, { lineage }] of answerRequirementLineage) {
        for (const facet of effectiveUnspecified) {
          if (facet.requirementId !== requirementId) continue;
          // 重大な観点は既定を当てない（別の規則 `ancestorAnsweredOutcome` が扱う。Issue #1043）。
          // 既定の無い観点も、そもそも既定を当てない
          if (facet.critical) continue;
          if (defaultFor(facet) === undefined) continue;
          const key = catalogTargetKey(facet.requirementId, facet.facetId);
          const outcome = ancestorDefaultOutcome({
            requirementId,
            facetId: facet.facetId,
            lineage,
            statuses: defaultStatuses,
            rows: defaultRows,
          });
          if (outcome.verdict === "suppress") {
            defaultSuppressedByTarget.set(key, outcome.ancestorRequirementId as string);
            reviewRecord.defaultsNotApplied += 1;
          } else if (outcome.verdict === "stopped-unknown") {
            reviewRecord.defaultsStoppedUnknown += outcome.stoppedUnknown;
          }
        }
      }
      const diffCatalogData = buildCatalogData({ ...diffCatalog, unspecified: effectiveUnspecified });

      // 差分の目録の行を残す（Issue #1007）。点検の版は、この往復の洗い出しの記録と同じ数え方
      // （`surfaceChecks.length + 1`）。**事項の登録と引き継ぎの反映は、洗い出しが成功した後**なので、
      // 扱いはすべて `not-open` で積み、反映した直後に `opened`／`inherited`（種類つき）へ変える。
      const diffCatalogCheck = surfaceChecks.length + 1;
      catalogTraceRows.push(
        ...buildCatalogTraceRows({
          targets: diffCatalog.trace ?? [],
          check: diffCatalogCheck,
          round: revision,
          opened: new Set(),
          inherited: new Map(),
          // 既定を当てなかった行にだけ、根拠の祖先の要件 ID を持たせる（Issue #1021）
          suppressedByAncestor: defaultSuppressedByTarget,
        }),
      );

      // 引き継いだ観点の**根拠の決定**を、この往復の P3 の参照用文脈にも載せる（Issue #461・F2）。
      // 決定の実体（事項の文・値・理由）はここで組み、diff の点検が終わってから `decisions` と
      // `openIssues` に足す——**この往復の P3 には参照用の文脈として渡す**（決定そのものはここで 1 つに組む）。
      // 根拠の答え（Issue #1043）は、それまでの表の写しから純粋な関数で決める。
      const previousTableSnapshot: readonly InheritFacetPrevious[] = [...inheritedFacetTable.entries()].map(
        ([issueId, entry]) => ({
          issueId,
          requirementId: entry.requirementId,
          facetId: entry.facetId,
          decisionId: entry.decisionId,
          value: entry.value,
          answerId: entry.answerId,
        }),
      );
      const inheritDecisions = appliedInheritance.map(({ facet, diffFacet }) => {
        const issue = catalogOpenIssue(diffFacet);
        const decisionId = `${INHERIT_DECISION_PREFIX}${issue.id}`;
        const reason = `${INHERIT_DECISION_REASON}（親の事項: ${facet.sourceIssueId}）`;
        const decision: PlanDecision = { id: decisionId, subject: issue.text, value: facet.value, reason };
        const sourceRow = openIssues.find((candidate) => candidate.id === facet.sourceIssueId);
        const answerId = inheritedFacetAnswerOf({
          facet,
          sourceRow:
            sourceRow === undefined
              ? undefined
              : {
                  id: sourceRow.id,
                  status: sourceRow.status,
                  ...(sourceRow.resolution === undefined ? {} : { resolution: sourceRow.resolution }),
                },
          previous: previousTableSnapshot,
        });
        return { facet, diffFacet, issue, decisionId, reason, decision, answerId };
      });

      // ── 差分の洗い出し（対象は差分だけ。文脈は参照用のデータで渡す。Issue #434）────
      const diffList: RequirementList = {
        requirements: diff.map((requirement) => ({
          id: requirement.id,
          text: textOf(requirement),
          quote: requirement.origin.quote,
          // 位置は無いので、確定した仕様を正本にするときと同じ（0〜0）扱いにする（Issue #434）
          position: { start: 0, end: 0 },
          parts: requirement.parts.map((part) => ({
            id: part.id,
            text: part.text,
            disposition: part.disposition,
          })),
        })),
        decisions: [],
        unresolved: [],
      };
      const context: SurfaceContext = {
        requirements: requirements.map((requirement) => ({
          id: requirement.id,
          text: textOf(requirement),
          origin: requirement.origin.input_id,
        })),
        decisions: [
          ...decisions,
          ...inheritDecisions.map((entry) => entry.decision),
          ...ancestorAnsweredClosures.map((entry) => entry.decision),
        ],
        acceptedUnwritable: acceptedUnwritable.slice(),
        questionsAndAnswers: relatedQuestionsAndAnswers(inputsNow),
      };
      // この往復の P3 に**データで見せた**事項 ID の集合（4 種。Issue #464）。呼ぶ側が構造化した対応から
      // 作る——文や ID の接頭辞の解析では作らない。目録の開いている事項・仮の既定・今回の引き継ぎ・
      // 参照用の文脈の既存の決定に `resolution.decision_id` で結ばれた既存の事項である。
      const decisionIdsInContext = new Set(context.decisions.map((decision) => decision.id));
      const diffShownSources = {
        catalog: diffCatalogData.openIssues.map((issue) => issue.id),
        defaults: diffCatalogData.defaults.map((entry) => entry.issueId),
        inherited: inheritDecisions.map((entry) => entry.issue.id),
        decisions: [
          ...openIssues.flatMap((issue) => {
            const decisionId = issue.resolution?.decision_id;
            return decisionId !== undefined && decisionIdsInContext.has(decisionId) ? [issue.id] : [];
          }),
          // この規則で閉じる事項は、まだ登録していないので明示で足す（提示元は `decisions` だけ。Issue #1043）
          ...ancestorAnsweredClosures.map((entry) => entry.issue.id),
        ],
      };
      // 上の 4 つの提示元に入らない既存の行（答えで閉じた P3 の事項・前の版から開いたままの事項・
      // 初回の要件化の未解決の行など。状態を問わない。Issue #887）
      const diffShownIds: SurfaceShownIssueIds = {
        ...diffShownSources,
        existing: existingShownIssueIds(diffShownSources),
      };
      // 洗い出しへ渡すデータが揃ったので、差分点検の写し（入口で積んだ行）に足す（Issue #1008）。目録で
      // 止まった走りはここへ来ないので、洗い出しの入力を持たない（`surface` が無い）まま残る。
      diffInputTraceRows[diffInputTraceIndex] = withPlanDiffInputSurface(
        diffInputTraceRows[diffInputTraceIndex] as PlanDiffInputTrace,
        {
          list: diffList,
          catalog: diffCatalogData,
          context,
          targetRequirementIds: diffRequirementIds,
          shownIssueIds: diffShownIds,
        },
      );
      // 対象外の照合と記録は、**形が正しい応答**について、制約 ID の裏付けの検査より前に済ませる
      // ——制約検査で失敗を返すときも、対象外の集合・分類・識別済みの件数を記録に残す（D1）。対象外の
      // 「書けない」の申告は、**受理済みの申告の正確な再申告だけ**を重複として除く（曖昧さは除かない。
      // §3 の 5）。**照合は `runSurface` の `check` の中で掛かる**（Issue #484）——試行ごとの結果を
      // `onTargetAttempt` で受け、対象外の集合・分類は**最後に照合まで届いた試行**の写しで数える。
      const recordTargetAttempt = (attempt: SurfaceTargetAttempt): void => {
        const target = attempt.target;
        if (target !== undefined) {
          // 対象外の集合・分類・重複の原添字を、**この試行の写しで置き換える**（試行をまたいで足さない）
          reviewRecord.kinds = new Map();
          reviewRecord.rejectedClaims = 0;
          reviewRecord.rejectedAmbiguities = 0;
          reviewRecord.deduped = 0;
          reviewRecord.dedupedIndexes = [];
          for (const ref of target.rejected) {
            const requirementId = ref.kind === "claim" ? ref.claim.requirementId : ref.ambiguity.requirementId;
            countKind(reviewRecord.kinds, classifyOutOfScope(requirementId), ref);
            if (ref.kind === "claim") reviewRecord.rejectedClaims += 1;
            else reviewRecord.rejectedAmbiguities += 1;
          }
          for (const item of target.dropped) {
            countKind(
              reviewRecord.kinds,
              classifyOutOfScope(item.claim.requirementId),
              { kind: "claim", index: item.index, claim: item.claim },
            );
            reviewRecord.deduped += 1;
            reviewRecord.dedupedIndexes.push(item.index);
          }
          reviewRecord.claims = target.dropped.length + reviewRecord.rejectedClaims;
          reviewRecord.ambiguities = reviewRecord.rejectedAmbiguities;
          reviewRecord.scanned = true;
        }
        // 結果の新しい欄に 1 行を残す（形の不成立も記録する。**値は入れない**。Issue #484）。分類別の
        // 件数は、**断った参照**だけを数える（存在しない ID の `unknown` と実在の分類を分けたまま）。
        const rowKinds = new Map<DiffOutOfScopeKind, { claims: number; ambiguities: number }>();
        if (target !== undefined) {
          for (const ref of target.rejected) {
            const requirementId = ref.kind === "claim" ? ref.claim.requirementId : ref.ambiguity.requirementId;
            countKind(rowKinds, classifyOutOfScope(requirementId), ref);
          }
        }
        surfaceTargetAttempts.push({
          check: diffCheckNumber,
          attempt: attempt.attempt,
          result: attempt.result,
          rejectedClaims: target === undefined ? 0 : target.rejected.filter((ref) => ref.kind === "claim").length,
          rejectedAmbiguities: target === undefined ? 0 : target.rejected.filter((ref) => ref.kind === "ambiguity").length,
          kinds: DIFF_OUT_OF_SCOPE_KINDS.map((kind) => ({
            kind,
            claims: rowKinds.get(kind)?.claims ?? 0,
            ambiguities: rowKinds.get(kind)?.ambiguities ?? 0,
          })),
        });
      };
      // 差分の洗い出しは、照合（対象の集合）と、正確な再申告を見分ける関数を**渡す**（Issue #484）。
      // 形の検査の `check` の中で照合が掛かり、対象の照合だけで落ちた試行は既存の形のやり直しへ返る
      // （2 回続けば `unmet`・`requirement-id-unknown`。制約の誤りは今までどおり制約の停止で優先する）。
      const diffSurface = await runStageOutcome("surface", () =>
        runSurface({
          list: diffList,
          documents: input.documents,
          gateway,
          catalog: diffCatalogData,
          context,
          // その往復の差分の要件 ID を、**照合に使うのと同じ並び**から渡す（Issue #483・#484）
          targetRequirementIds: diffRequirementIds,
          dropClaim: (claim) => isAcceptedDuplicateClaim(claim),
          onTargetAttempt: recordTargetAttempt,
          shownIssueIds: diffShownIds,
          onIdReuse: (rejection) => recordIdReuse(diffCheckNumber, rejection),
          // 形に落ちた試行を、この差分の点検の番号・往復・試行の番号つきで残す（Issue #957）
          onShapeRejected: (rejection) => {
            shapeObserved.add("surface");
            recordShapeRetry("surface", diffCheckNumber, revision, rejection, diffShownIds);
          },
        }),
      );
      // ── 前の答えとの関係を、コードが答えの系統と照らして記録する（Issue #938）────────────
      // 形の検査の後に行う。**新しい呼び出しも、やり直しも作らない**——落ちた行もそのまま受け、行き先は
      // 変えない（すべて今までどおり開く）。件数は `issue_flow` の、この往復の行に数える。
      const relationTrace: PlanSurfaceRelationTrace[] = diffSurface.ambiguities.map((ambiguity) => {
        const relation = ambiguity.relation ?? "unclear";
        const answerId = ambiguity.answerId ?? null;
        return {
          revision: currentIssueFlow?.revision ?? revision,
          issueId: ambiguity.id,
          requirementId: ambiguity.requirementId,
          facetId: ambiguity.facetId ?? null,
          relation,
          answerId,
          check: checkSurfaceAnswerLineage({
            requirementId: ambiguity.requirementId,
            relation,
            answerId,
            answerClosures,
          }),
          text: ambiguity.text,
          critical: ambiguity.critical,
        };
      });
      surfaceRelationTrace.push(...relationTrace);
      if (currentIssueFlow !== null) {
        for (const row of relationTrace) {
          currentIssueFlow.relations.set(row.relation, (currentIssueFlow.relations.get(row.relation) ?? 0) + 1);
          if (row.check === "failed") currentIssueFlow.relationCheckFailed += 1;
        }
      }
      // ── 系統の祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じる（Issue #1051）──────
      // 行の種類はコードが持つ対応だけから決める。**どの行も、応答を受け取った時点の状態で判定する**——
      // 同じ応答のほかの洗い出しの行は数えず、並び順で結果を変えない。
      const closedBySourceIds = new Set(closedBySource.map((closure) => closure.issueId));
      const closedByDefaultIds = new Set(closedByDefaults.map((closure) => closure.issueId));
      const defaultValueByIssue = new Map(
        closedByDefaults.map((closure) => [closure.issueId, closure.value] as const),
      );
      const closedByAncestorIds = new Set(closedByAncestors.map((closure) => closure.issueId));
      /** 答えが閉じた行の観点 ID（コードが持つ対応から引く。持たない行は `null`。Issue #1051） */
      const closedRowFacetOf = (issueId: string): string | null => {
        const catalogFacet = catalogIssueFacets.get(issueId);
        if (catalogFacet !== undefined) return catalogFacet.facetId;
        if (surfaceIssueFacets.has(issueId)) return surfaceIssueFacets.get(issueId) ?? null;
        const inherited = inheritedFacetTable.get(issueId);
        if (inherited !== undefined) return inherited.facetId;
        return null;
      };
      // いまの openIssues の行を、系統の行の種類に分ける（深い対応は持たない。Issue #1051）
      const rootDefaultBaseRows: RootDefaultClosureRow[] = [];
      for (const issue of openIssues) {
        const catalogFacet = catalogIssueFacets.get(issue.id);
        const inheritedEntry = inheritedFacetTable.get(issue.id);
        let requirementId: string | undefined;
        let facetId: string | null = null;
        if (catalogFacet !== undefined) {
          requirementId = catalogFacet.requirementId;
          facetId = catalogFacet.facetId;
        } else if (surfaceIssueFacets.has(issue.id)) {
          requirementId = surfaceIssueRequirements.get(issue.id);
          facetId = surfaceIssueFacets.get(issue.id) ?? null;
        } else if (inheritedEntry !== undefined) {
          requirementId = inheritedEntry.requirementId;
          facetId = inheritedEntry.facetId;
        }
        if (requirementId === undefined || facetId === null) continue;
        const inheritedAnswerId = inheritedEntry?.answerId ?? null;
        const kind = rootDefaultRowKindOf({
          closedByAncestor: closedByAncestorIds.has(issue.id),
          closedBySource: closedBySourceIds.has(issue.id),
          closedByAnswer: issue.resolution?.answer_id !== undefined || inheritedAnswerId !== null,
          closedByDefault: closedByDefaultIds.has(issue.id),
          inherited: inheritedEntry !== undefined,
          closedByRootDefault: rootDefaultClosedIssueIds.has(issue.id),
        });
        rootDefaultBaseRows.push({
          requirementId,
          facetId,
          kind,
          ...(kind === "closed-by-default" && closureDecisionIds.has(issue.id)
            ? { decisionId: closureDecisionIds.get(issue.id) as string }
            : {}),
          ...(kind === "closed-by-default" && defaultValueByIssue.has(issue.id)
            ? { value: defaultValueByIssue.get(issue.id) as string }
            : {}),
        });
      }
      /** 対象の要件そのものの行（この往復の目録の開いた行・仮の既定・#1043 の行・B-1 の行。Issue #1051） */
      const targetRootDefaultRows = (requirementId: string, facetId: string): RootDefaultClosureRow[] => {
        const rows: RootDefaultClosureRow[] = [];
        const opened = effectiveUnspecified.some(
          (facet) => facet.requirementId === requirementId && facet.facetId === facetId,
        );
        if (opened) rows.push({ requirementId, facetId, kind: "open" });
        if (!opened && defaultSuppressedByTarget.has(catalogTargetKey(requirementId, facetId))) {
          rows.push({ requirementId, facetId, kind: "open" });
        }
        if (
          ancestorAnsweredClosures.some(
            (closure) => closure.facet.requirementId === requirementId && closure.facet.facetId === facetId,
          )
        ) {
          rows.push({ requirementId, facetId, kind: "closed-by-ancestor" });
        }
        for (const entry of inheritDecisions) {
          if (entry.diffFacet.requirementId !== requirementId || entry.diffFacet.facetId !== facetId) continue;
          const kind = rootDefaultRowKindOf({
            closedByAncestor: false,
            closedBySource: false,
            closedByAnswer: entry.answerId !== null,
            closedByDefault: false,
            inherited: true,
            closedByRootDefault: false,
          });
          rows.push({
            requirementId,
            facetId,
            kind,
            inheritedThisRound: true,
            inheritedAnswerId: entry.answerId,
            rowValue: entry.facet.value,
          });
        }
        return rows;
      };
      const rootDefaultOutcomes: readonly (RootDefaultClosureOutcome | undefined)[] = diffSurface.ambiguities.map(
        (ambiguity, index) => {
          const facetId = ambiguity.facetId ?? null;
          if (facetId === null) return undefined;
          const lineageEntry = answerRequirementLineage.get(ambiguity.requirementId);
          if (lineageEntry === undefined) return undefined;
          const relation = ambiguity.relation ?? "unclear";
          const answerClosedRows: readonly RootDefaultAnswerClosedRow[] =
            relation === "same-as-answer" && ambiguity.answerId !== null && ambiguity.answerId !== undefined
              ? answerClosures
                  .find((closure) => closure.answerId === ambiguity.answerId)
                  ?.closed.map((row) => ({
                    requirementId: row.requirementId,
                    facetId: closedRowFacetOf(row.issueId),
                  })) ?? []
              : [];
          const outcome = rootDefaultClosureOutcome({
            requirementId: ambiguity.requirementId,
            facetId,
            relation,
            answerId: lineageEntry.answerId,
            closedRequirementIds: lineageEntry.closedRequirementIds,
            lineage: lineageEntry.lineage,
            statuses: defaultStatuses,
            rows: [...rootDefaultBaseRows, ...targetRootDefaultRows(ambiguity.requirementId, facetId)],
            answerClosedRows,
            relationCheckFailed: relationTrace[index]?.check === "failed",
          });
          if (outcome === undefined) return undefined;
          // 既にある既定の決定のときだけ閉じる（新しい決定も値も作らない）
          if (!decisions.some((decision) => decision.id === outcome.decisionId)) return undefined;
          return outcome;
        },
      );
      const rootDefaultClosedCount = rootDefaultOutcomes.filter((outcome) => outcome !== undefined).length;
      reviewRecord.openIssues =
        diffSurface.ambiguities.length - rootDefaultClosedCount + effectiveUnspecified.length;
      reviewRecord.openBySource.set("catalog", effectiveUnspecified.length);
      reviewRecord.openBySource.set("surface", diffSurface.ambiguities.length - rootDefaultClosedCount);
      for (const [index, ambiguity] of diffSurface.ambiguities.entries()) {
        const outcome = rootDefaultOutcomes[index];
        // 生成時の要件 ID を、答える役へ渡すために対応を残す（Issue #444）
        surfaceIssueRequirements.set(ambiguity.id, ambiguity.requirementId);
        // 洗い出しの行の観点の ID は、新しい対応にだけ控える（Issue #1051）
        surfaceIssueFacets.set(ambiguity.id, ambiguity.facetId ?? null);
        // 前の答えとの関係を、入口の判定に使うため控える（Issue #1016）
        if (ambiguity.relation !== undefined) surfaceIssueRelations.set(ambiguity.id, ambiguity.relation);
        if (outcome !== undefined) {
          const decision = decisions.find((candidate) => candidate.id === outcome.decisionId);
          if (decision !== undefined) {
            // 最初から閉じた行として足す。根拠は既にある既定の決定の ID、理由はその決定の reason を写す
            addOpenIssue(
              {
                id: ambiguity.id,
                text: ambiguity.text,
                critical: ambiguity.critical,
                status: "resolved",
                resolution: { decision_id: outcome.decisionId, reason: decision.reason },
              },
              "surface",
            );
            rootDefaultClosedIssueIds.add(ambiguity.id);
            closedByRootDefaults.push({
              issueId: ambiguity.id,
              facetId: ambiguity.facetId as string,
              defaultRequirementId: outcome.requirementId,
              decisionId: outcome.decisionId,
              critical: ambiguity.critical,
            });
            continue;
          }
        }
        addOpenIssue({ id: ambiguity.id, text: ambiguity.text, critical: ambiguity.critical, status: "open" }, "surface");
      }
      // コードが目録から作った事項を、開いている事項に足す（`catalogIssueFacets` にも入れて既定の対象にする）。
      // **引き継いだ観点はここに入れない**——開いた事項として足さず、既定の対応にも入れない（Issue #461）。
      for (const facet of effectiveUnspecified) {
        const issue = catalogOpenIssue(facet);
        addOpenIssue(issue, "catalog");
        catalogIssueFacets.set(issue.id, facet);
      }
      // 開いた事項を実際に登録したので、差分の目録の行の扱いを `opened` にする（Issue #1007）。
      reflectCatalogTrace(diffCatalogCheck, effectiveUnspecified, "opened");
      // 引き継いだ観点を、確定した仕様に**根拠つきで**残す（既定・依頼文で閉じる処理と同じ型。Issue #461）。
      // 根拠の決定を 1 つ作り（値は元の解決の値そのもの）、事項を状態 resolved で足す。行を足す経路
      // （`addOpenIssue`）を通すので、同じ ID の行が既にあれば畳まず、#460 の衝突として記録される。
      for (const { facet, diffFacet, issue, decisionId, reason, decision, answerId } of inheritDecisions) {
        decisions.push(decision);
        inheritedFacetTable.set(issue.id, {
          requirementId: diffFacet.requirementId,
          facetId: facet.facetId,
          decisionId,
          value: facet.value,
          answerId,
        });
        addOpenIssue({ ...issue, status: "resolved", resolution: { decision_id: decisionId, reason } }, "catalog", "inherit");
      }
      // 系統の答えで閉じた重大な観点を、引き継ぎと同じく由来 `inherit` の resolved の行として足す（Issue #1043）。
      // `catalogIssueFacets` には入れない。決定・閉じた記録・確認の画面の並びは、洗い出しが成功した後で積む。
      for (const {
        facet,
        issue,
        decisionId,
        value,
        reason,
        decision,
        nearestRequirementId,
        answerId,
        answerRequirementId,
      } of ancestorAnsweredClosures) {
        decisions.push(decision);
        inheritedFacetTable.set(issue.id, {
          requirementId: facet.requirementId,
          facetId: facet.facetId,
          decisionId,
          value,
          // この規則で閉じた行は「答えではない」（値が答えの値ではなく、定めた文のため。Issue #1043）
          answerId: null,
        });
        addOpenIssue({ ...issue, status: "resolved", resolution: { decision_id: decisionId, reason } }, "catalog", "inherit");
        closedByAncestors.push({
          issueId: issue.id,
          facetId: facet.facetId,
          ancestorRequirementId: nearestRequirementId,
          answerId,
        });
        ancestorClosures.push({
          decisionId,
          requirementId: facet.requirementId,
          facetId: facet.facetId,
          ancestorRequirementId: nearestRequirementId,
          ...(answerRequirementId !== null && answerRequirementId !== nearestRequirementId
            ? { answerRequirementId }
            : {}),
        });
      }
      // 引き継ぎを実際に反映したので、差分の目録の行の扱いを `inherited`（種類つき）にする（Issue #1007）。
      reflectCatalogTrace(
        diffCatalogCheck,
        inheritDecisions.map(({ facet, diffFacet }) => ({
          requirementId: diffFacet.requirementId,
          facetId: facet.facetId,
          inheritKind: facet.kind,
          ...(facet.depth === undefined ? {} : { inheritDepth: facet.depth }),
          ...(facet.entrance === undefined ? {} : { inheritEntrance: facet.entrance }),
        })),
        "inherited",
      );

      // ── 差分の申告の点検（F1 と同じ条件・同じ規則で掛ける。Issue #432・#434）──────
      // 初回と同じく、仕分けと裏付けは飛ばし（`skipTriage`。Issue #1050）、独立の再点検 1 回で決める。
      // 点検 1 回ぶんの記録を、開始時に積む（途中停止でも件数・診断が残る。Issue #434）
      surfaceChecks.push({ accepted: 0, dropped: 0, ambiguity: 0, unchecked: 0, judgments: [], diagnostics: [], completed: false });
      const diffCheckIndex = surfaceChecks.length - 1;
      const diffSurfaceCheck = await runStage("surface-check", async () => {
        const value = await runSurfaceCheck({
          surface: diffSurface,
          documents: input.documents,
          judge: judgeBudget,
          ...(judgeBudget.fallback === undefined ? {} : { recheckJudge: judgeBudget.fallback }),
          // 仕分けと裏付けを飛ばし、全部の申告を番号の順でそのまま再点検へ渡す（Issue #1050）
          skipTriage: true,
          threshold,
          requirements: new Map(requirements.map((requirement) => [requirement.id, requirement.text])),
          // 差分の点検にも、**その時点の**全要件を新しく渡す（代わりの案の要件は外す。Issue #910）
          materialRequirements: surfaceCheckMaterialRequirements(),
          docVersion: input.vocabularyVersion,
          // 段の途中までに得た分類・判定・診断を、裏付けや再点検の予算が尽きても残す（Issue #432・#434）
          onProgress: (partial) => {
            surfaceChecks[diffCheckIndex] = {
              accepted: partial.accepted.length,
              dropped: partial.dropped.length,
              ambiguity: partial.ambiguities.length,
              unchecked: partial.unchecked.length,
              judgments: partial.judgments,
              diagnostics: partial.diagnostics,
              completed: false,
            };
          },
        });
        checkGate("surface-check");
        return value;
      });
      surfaceChecks[diffCheckIndex] = {
        accepted: diffSurfaceCheck.accepted.length,
        dropped: diffSurfaceCheck.dropped.length,
        ambiguity: diffSurfaceCheck.ambiguities.length,
        unchecked: diffSurfaceCheck.unchecked.length,
        judgments: diffSurfaceCheck.judgments,
        diagnostics: diffSurfaceCheck.diagnostics,
        completed: true,
      };
      reviewRecord.openIssues += diffSurfaceCheck.ambiguities.length;
      reviewRecord.openBySource.set("surface-check", diffSurfaceCheck.ambiguities.length);
      // 曖昧さと判定された申告は、**重大な**開いている事項にして P4 に渡す（聞かずに落とさない）
      for (const claim of diffSurfaceCheck.ambiguities) {
        const id = surfaceCheckOpenIssueId(diffCheckIndex + 1, claim.index);
        addOpenIssue(
          {
            id,
            text: claim.part,
            critical: true,
            status: "open",
          },
          "surface-check",
        );
        // P3 の申告の対象の要件 ID を、答える役へ渡すために対応を残す（Issue #444）
        surfaceIssueRequirements.set(id, claim.requirementId);
      }
      // 未点検が残れば確定できない（理由は値の中身を含まない。点検の番号つき。Issue #432・#434）
      if (diffSurfaceCheck.unchecked.length > 0) {
        return {
          kind: "cannot-confirm",
          openIssues: openIssues.filter((issue) => issue.status === "open" && issue.critical),
          reasons: surfaceCheckReasons(diffSurfaceCheck.unchecked, diffCheckIndex + 1),
          ...resultBase(),
        };
      }
      // 受理した申告だけを了承除外と代わりの案にする。要件の一覧に無い ID の申告が届いたら、1 件も写さずに
      // 確定できない（Issue #1058。差分の対象が引けないときの先例と同じ理由の形）。
      const applied = applyAcceptedUnwritable(diffSurfaceCheck.accepted);
      if (applied.kind === "unknown-reference") {
        return {
          kind: "cannot-confirm",
          openIssues: openIssues.filter((issue) => issue.status === "open" && issue.critical),
          reasons: [{ source: "plan-check", code: "unknown_reference", path: "requirements" }],
          ...resultBase(),
        };
      }
      reviewRecord.acceptedUnwritable = applied.added;
      return undefined;
    };

    /**
     * 照合に渡す、事項 1 つの文脈を組む（04 §9・Issue #444）。観点は**コードが目録から作った事項**だけが
     * 持ち、参照先の要件はその時点の一覧から引く。どちらも無ければ `null`——ID の字面では補わない。
     */
    const answerIssueContext = (issueId: string): PlanAnswerIssueContext => {
      const issue = openIssues.find((candidate) => candidate.id === issueId);
      const facet = catalogIssueFacets.get(issueId);
      const requirementId = facet?.requirementId ?? surfaceIssueRequirements.get(issueId);
      const requirement =
        requirementId === undefined ? undefined : requirements.find((candidate) => candidate.id === requirementId);
      return {
        id: issueId,
        text: issue?.text ?? "",
        facetId: facet?.facetId ?? null,
        requirement: requirement === undefined ? null : { id: requirement.id, text: requirement.text },
      };
    };

    /** 問い 1 つぶんの照合の文脈（主の事項と、一緒に閉じる事項。Issue #444） */
    const answerQuestionContext = (question: PlanQuestion): PlanAnswerQuestionContext => ({
      question,
      main: answerIssueContext(question.openIssueId),
      alsoCloses: alsoClosesOf(question).map((id) => answerIssueContext(id)),
    });

    // 問いの段の点検の番号（呼び出しごとに 1 から）。形のやり直しと網羅の中身を、この番号で残す（Issue #957）
    let questionCheck = 0;
    for (;;) {
      // 同じ ID の行の衝突は、**既定の適用と P4 を行う前に**有限の理由で止める（Issue #460）。同じ ID の
      // 行が 2 つある仕様は確定に至らないので、早く止めても失うものは無い。
      if (conflictIds.size > 0) return openIssueConflictResult();
      // 表の既定で閉じるのは、**P4 の要否を決める前**（最初の往復を含む。Issue #408）
      applyDefaults();
      const open = openIssues.filter((issue) => issue.status === "open");
      const preRemaining = remainingPlanBudget(turns);
      // 「全部推奨で進める」は**そのとき提示した束への答え**であり、走り全体のラッチにしない（Issue #434）。
      // 差分点検で新しい事項が開いた場合は、それまでの答えと消費した問数を保ったまま、新しい束を作る。
      const willAsk = open.length > 0 && preRemaining.questions > 0 && preRemaining.roundTrips > 0;

      let questions: readonly PlanQuestion[] = [];
      if (willAsk) {
        questionCheck += 1;
        const checkNumber = questionCheck;
        const generated = await runStageOutcome("questions", () =>
          runQuestions({
            source: input.source,
            openIssues: open,
            remaining: preRemaining.questions,
            revision,
            documents: input.documents,
            gateway,
            // 形に落ちた試行と網羅の検査に落ちた試行の中身を、点検・往復・試行の番号つきで残す（Issue #957）。
            // 形に落ちた応答を受け取った段は観測済みである
            onShapeRejected: (rejection) => {
              shapeObserved.add("questions");
              recordShapeRetry("questions", checkNumber, revision, rejection);
            },
            onCoverageRejected: (rejection) =>
              questionCoverageMisses.push({ round: revision, ...rejection }),
          }),
        );
        // 段が ok で返った段も観測済みにする（応答の前に門・通信で終わった段は未観測のまま）
        shapeObserved.add("questions");
        // 依頼文で決まっている事項は、**次の一歩を決める前に**反映する（聞かずに閉じる。04 §3 P4）
        for (const closure of generated.closedBySource) {
          closedBySource.push(closure);
          applySourceClosure(closure);
        }
        // 前の往復の矛盾から組み立てた問い（まだ未解決の事項に対応するものだけ）を足す（§6 の 7）。
        // 通常の問いの ID は、コードが `Q<版>-<n>` に組み直す（LLM の ID は仕様の ID にしない。Issue #405）。
        // 矛盾の再質問は、すでに答えの ID から組んであるのでその形のまま（`n` に数えない）
        const openIds = new Set(openIssues.map((issue) => issue.id));
        const carried = followUpQuestions.filter((question) => openIds.has(question.openIssueId));
        questions = [...assignQuestionIds(generated.questions, revision), ...carried];
      }

      // 確認の画面に出す下書きは、依頼文で閉じた分を反映した**後**に組む（閉じた事項を載せるため）
      const view = confirmationView();
      const step = nextPlanStep({
        source: input.source,
        turns,
        openIssues,
        questions,
        view,
      });
      // この版の事項の流れは、次の一歩の判定まで進んだ（Issue #488）
      endIssueFlow("judged");
      if (step.kind === "cannot-confirm") {
        return {
          kind: "cannot-confirm",
          openIssues: step.openIssues,
          reasons: [sessionCannotConfirmReason(turns, openIssues)],
          ...resultBase(),
        };
      }
      if (step.kind === "confirm") {
        // 確認へ渡す前にも、生成と共有する締切・総呼び出し数の門を守る（Issue #432）
        checkGate("confirm");
        const decision = await input.responder.confirm(view);
        if (decision === "stop") {
          return { kind: "stopped", reason: "declined", failure: null, ...resultBase() };
        }
        break;
      }

      // 次の版の事項の流れを始める（直前の答えの反映から差分点検・既定と原文の閉鎖を経て次の判定まで。
      // Issue #488）。答えの反映で閉じる件数と、差分点検で開く件数が、この行に入る。
      beginIssueFlow(revision + 1);

      // ── 質問を出す（P4）。残りの問数の範囲だけを出す ────────────────────
      const asked = step.questions;
      for (const question of asked) {
        if (askedQuestionIds.has(question.id)) {
          // 一意化のあとで重なりは起きない。起きたら**黙って捨てず**、段の失敗として止める（Issue #405）
          throw new PlanStop({ stage: "questions", kind: "unknown" });
        }
        askedQuestionIds.add(question.id);
        questionInputs.push(toQuestionInput(question));
      }

      const answer = await input.responder.answer({
        questions: asked,
        remaining: step.remaining,
        revision,
        issues: asked.map(answerQuestionContext),
      });

      if (answer.kind === "all-recommended") {
        // 「全部推奨で進める」——提示した問いをすべて推奨で閉じ、次の往復（差分点検で開いた事項があれば）
        // へ進む（§2・Issue #434）。新しい事項まで推奨を採ったことにしない。
        const drafts: PlanAnswerDraft[] = [];
        for (const question of asked) {
          const recommended = question.recommended;
          if (recommended === undefined) continue;
          const answerId = `A:${question.id}`;
          answerInputs.push({
            id: answerId,
            kind: "answer",
            question_id: question.id,
            choice_id: recommended.choiceId,
          });
          const choice = question.choices.find((candidate) => candidate.id === recommended.choiceId);
          const requirementText = choice?.text ?? recommended.reason;
          requirements.push(answerRequirement(answerId, requirementText));
          resolveQuestionIssues(question, answerId);
          recordAnswerContext(answerId, question, requirementText);
          drafts.push({ id: answerId, questionId: question.id, revision, choiceId: recommended.choiceId });
        }
        turns.push({ questions: asked, answers: drafts });
        revision += 1;
        // その往復で増えた要件だけを差分点検する（Issue #434）
        const stopped = await reviewAddedRequirements();
        if (stopped !== undefined) return stopped;
        continue;
      }

      // ── 答えを反映する（P5）。コードで断った答えは要件にしない。ID は組み直したものを使う ──────
      const rebuiltAnswers = rebuildAnswerIds(asked, answer.answers, revision, input.freeTextMax);
      const answerResult = await runStage("answers", () =>
        runAnswers({
          questions: asked,
          answers: rebuiltAnswers,
          revision,
          source: input.source,
          priorAnswers,
          judge: judgeBudget,
          ...(input.freeTextMax === undefined ? {} : { freeTextMax: input.freeTextMax }),
        }),
      );
      const byId = new Map(rebuiltAnswers.map((draft) => [draft.id, draft]));
      for (const accepted of answerResult.accepted) {
        const draft = byId.get(accepted.answerId);
        const question = asked.find((candidate) => candidate.id === accepted.questionId);
        if (draft === undefined || question === undefined) continue;
        const text = requirementTextOf(accepted, question);
        if (text === "") continue;
        const answerInput = toAnswerInput(draft);
        if (answerInput === undefined) continue;
        answerInputs.push(answerInput);
        requirements.push(answerRequirement(draft.id, text));
        resolveQuestionIssues(question, draft.id);
        recordAnswerContext(draft.id, question, text);
        priorAnswers.push(accepted);
      }
      // 矛盾から組み立てた問いを、次の往復に回す（§6 の 7）。対応する未解決の事項を開いておく
      for (const followUp of answerResult.followUpQuestions) {
        if (!openIssues.some((issue) => issue.id === followUp.openIssueId)) {
          addOpenIssue(
            { id: followUp.openIssueId, text: followUp.text, critical: true, status: "open" },
            "contradiction",
          );
        }
      }
      followUpQuestions = answerResult.followUpQuestions;
      turns.push({ questions: asked, answers: rebuiltAnswers });
      revision += 1;
      // その往復で増えた要件だけを差分点検する（Issue #434）
      const stopped = await reviewAddedRequirements();
      if (stopped !== undefined) return stopped;
    }

    // ── P6 照合と確定。**`checkConfirmedPlan` を通ったものだけ**を「確定した」として返す ──────
    const confirmed = await runStage("confirm", () =>
      runConfirm({
        planId: input.planId,
        revision,
        vocabularyVersion: input.vocabularyVersion,
        source: input.source,
        framing,
        sourceCorrespondence,
        inputs: [...sourceInputs, ...questionInputs, ...answerInputs],
        requirements,
        openIssues,
        decisions,
        acceptedUnwritable,
        confirmedBy: input.confirmedBy,
        confirmedAt: new Date(input.now()).toISOString(),
        judge: judgeBudget,
        threshold,
      }),
    );
    const problems = await checkConfirmedPlan(confirmed.plan);
    // P6 の文ごとの覆いの記録を、結果に残す（Issue #488）。確定できなかった場合も、P6 まで届いた分を残す
    confirmCoverage = confirmed.coverage;
    if (!confirmed.confirmed || problems.length > 0) {
      // 確定できなかった理由を全件残す（P6 の覆い・確定した仕様の検査。値の中身は含めない。Issue #397）。
      // `planProblems`（P6 の中の検査）と `problems`（外側の検査）の重なりは、同じ source・code・path
      // の組で 1 件にまとめる（`path` が違えば別件）。
      return {
        kind: "cannot-confirm",
        openIssues: openIssues.filter((issue) => issue.status === "open" && issue.critical),
        reasons: [
          ...confirmReasons(confirmed.problems),
          ...planCheckReasons([...confirmed.planProblems, ...problems]),
        ],
        ...resultBase(),
      };
    }
    // **確定を返す前にも**、生成と共有する締切の門を守る（Issue #432）。P6 の判定が締切を越えて返る経路は
    // 包みが止めるが、仕様の検査の間にも時計は進む——締切後に `confirmed` を返さないよう、ここでも照らす。
    // 総呼び出し数は「終わった時点で上限の内か」で見る（上限ちょうどで正常に終わった Plan を、上限の停止と
    // 誤って報告しない。次の試行を始めてよいかの判定とは別）。
    checkGateAtEnd("confirm");
    // 確定した走りは、確定しなかった一覧を残さない（`null`。Issue #957）
    return { kind: "confirmed", plan: confirmed.plan, ...resultBase(false) };
  } catch (error) {
    // 同じ ID の open の行が 2 つ以上あるのに解決しようとした（不変条件の破れ。Issue #460）。
    // 問いを出す前の衝突の停止と同じ理由で止める。
    if (error instanceof PlanOpenIssueConflictStop) return openIssueConflictResult();
    if (error instanceof PlanStop) {
      return { kind: "stopped", reason: error.failure.kind, failure: error.failure, ...resultBase() };
    }
    throw error;
  }
}
