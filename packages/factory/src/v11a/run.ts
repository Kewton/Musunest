// v1.1α の走らせる部分（07-architecture-v1.1a.md §1 の流れ図と表・§1.2〜§1.4・§3。Issue #510）。
//
// 確定した仕様（`plan`。最初の比較では凍結した組の確定した仕様）を入力に取り、planner は流さない。段の順：
//
//   T1 名前の表（T1' を含む）→ J4 助言 → T1'' 表の意味の点検 →（拒否・落ちは T1 の 2 回目）→ 持ち越し →
//   T2 試験の仕様 → B1 書く → 版ごとに［B2 静的チェック → B3 名前の照合 → B3' 宣言の意味の点検 → B4 試験］→
//   B5 直す（⑥）→ B5' 裁定（⑥'）→ B6 棄却のあとの網羅 → … → ⑦ 終わりの判定 → ⑧ 納品物（＋v1.1α の記録）
//
// **合否は v1 と同じコード（`decideOutcome`）が決め、同じ門を通す。** v1 の走らせる部分（`../run.ts`）は
// 変えず、内部の補助（早期停止の合図・段の記録・材料の入れ物）はここに自前で持つ。呼ばないもの：v1 の ①・
// ①'・②・②'・③・⑤a（`runCorrespondence`・`runCorrespondenceRedo`）・申告の仕分け（`runUnwritableTriage`）・
// `bindTests`。LLM は共通の口（`CallGateway`）経由でだけ呼ぶ。
//
// 止まり方（早期停止。`verdict` none・終了コード 1。納品物は作らない）：
//   - `name-table`・`unmet` … T1' に 2 回落ちた
//   - `semantic-check`・`malformed` … T1'' の完全な結果が得られない（形の落ち 2 回・表の SHA の合わない結果・
//     判定の欠落）。点検していない状態で先へ進まない
//   - `carry-over`・`unmet` … 残る要件が 0（全件持ち越し。D15。T1'' のあとなら T2 を呼ばない。B3'・B6 で
//     0 になったときも ⑦ の前に止める）。**持ち越しを導く・除く関数（A1 の `deriveCarryOver`・
//     `pruneForCarryOver` と、ここの `composeCarryOver`）が例外で断ったとき**（残る行・残る試験の参照が除いた
//     行を指す）も同じ段・同じ種類で止め、問題に A1 の固定文を 1 件載せる（例外のまま外へ出さない）
//   - `decl-check`・`malformed` … B3' の完全な結果が得られない（形の落ち 2 回・宣言の SHA の合わない結果・
//     判定の欠落）
//   - そのほかは v1 と同じ（段の失敗の分類をそのまま写す）
//
// 段単位の走り（`runStageRangeV11a`。08-architecture-v1.2.md §8.3・Issue #544）は、同じ回す部分を開始の段と
// 終了の段で切って流す。開始 T2・B1 は凍結した境界の材料（照合済みの checkpoint）から入り、範囲の外の段は呼ばず、
// 終了の段のあとで止まる。境界（T1''／T2・T2／B1）を通るたびにその時点の材料を返し、**B の結果は入れない**。
// ⑦ まで流しても ⑧（納品物）は組まない。範囲を省いた `runGenerationV11a` は今までと同じに振る舞う。
// 範囲を省いた走りでも `collectBoundaries` を渡せば、同じ境界で同じ材料を集めて結果の `boundaries` に返す（`--pipeline v1.2` の
// 走りが checkpoint を書くため。Issue #636）。省けば集めず、結果に欄を置かない。
// 段の走りの結果には、旗 `v12.ids` の走りだけ門と枝の数（`v12Calls`。要約の `v12_calls` と同じ形）を、この走りで T2 を回して
// T2' を通ったときだけ組の数（`testSpec`）を足す。記録に載せるかは呼ぶ側（`--pipeline v1.2` の段の走り）が決める（Issue #637）。
// 同じく旗 `v12.ids` の走りだけ、C2 の回ごとの行（C2 の表・C3 の判定・書き直した要件・採用した回）を `tableRounds` に積み、
// 一気通貫では診断に、段の走りでは入口が `--out` の下の診断に書く（`table-rounds`。行が無ければ欄を持たない。Issue #699）。
// 旗 `v12.ids`・`v12.search-repair` が on の段の走りだけ、探索の出来事の列（版・数え直し・往復を起きた順に 1 本。`searchRepair`）を
// 初版の評価に入るときから積み、⑦ まで届いた走りと、探索に入ったあとで早期停止した走りの両方で返す。時間は段の行を組むときに読んだ
// 時刻だけから組み、時刻を読む回数を足さない。工場の振る舞い（要求・採否・停止・判定・納品物）には使わない（Issue #746）。
//
// 旗（`flags`。08-architecture-v1.2.md §9・Issue #547）：省けば全部 off で、今の v1.1α とバイト列で同じに流れる。
// `flags.ledger` が on なら、性質の台帳の導出（`v12/ledger.ts`）を T1（T1' を含む）・T2（T2' を含む）・評価口（B4・
// B5 の道具・版の再検査）へ渡し、手 2b（Issue #548）から T1''・B1 へも渡す。`recordV12Flags` が真の走り（`--pipeline v1.2`）だけ、
// 要約に実効の旗の組を `v12_flags` で書く（早期停止の要約にも）。`v12_flags` の鍵は公開の鍵（`search-repair` の形。Issue #551）。
//
// `flags.searchRepair` が on なら（手 4a。Issue #551）、B5 のループを探索型にする（`v12/search-repair.ts` の部品）：一番良い版を
// 保ち、違反の数が厳密に減った候補だけを採り、直す段には一番良い版とその失敗だけを渡し、採れない候補が 2 つ続けば空の文脈で
// B1 を 1 回作り直す。候補の評価で生じた B3' の unmarked の持ち越しは候補の内に置き、採ったときだけ確定へ移す（移したら
// 一番良い版をコードの検査だけで数え直す）。最終の版は一番良い版で、納品物に探索の記録（`search-repair.json`）を足す。
// off なら今のループをそのまま通る。
//
// `flags.ids` が on なら（手 3p。Issue #592）、08 §4.1 の呼び出しの枠を置く（`v12/limits.ts`）：生成と判定で共有する実試行の門
// （Plan と同じ `CallGate`。上限 144・締切は今の値）を作り、共通の口と判定の包みの両方に渡す。門が尽きれば生成は `call-limit` で
// 止まる。判定の包みには判定の枝（上限 80）を足し、尽きれば判定を呼ばない（J4 は未判定 `gate`・J2 は `ruled`。本は止めない）。
// 要約には門と枝の上限と使った数を `v12_calls` で書く。off なら門を作らず、今の配線（共通の口の `#calls` を `callCount` に
// 照らす・判定は門に数えない）をそのまま通る。
// 手 3c（Issue #595）から、on の走りの T2 は台帳の型だけで値が決まる試験（既定値・選択肢の集合・アプリ全体と見出しごと × 選択肢の
// 空の集計）をコードが作り（`v12/generated-tests.ts`）、T2 の成果物にその試験 ID の並び（`generated_test_ids`）を足す。
//
// 持ち越し（§1.2）の出どころは 4 つ。T1 の unresolved と T1'' の拒否は A1 の `deriveCarryOver` で導く。
// B3' の文脈なし・点検が尽きるか停滞したあとに残った拒否と、B6 の網羅の落ちは、版の輪の途中で足していく
// ので `composeCarryOver` で重ねる（`deriveCarryOver` は 4 つの出どころを 1 回で受け、B3' の判定を
// 「T1・T1'' のあとに残った全要件」に求める形なので、B6 で除いたあとの版の B3' の結果と組めない）。除く行の
// 規則（その要件だけが所属させる行から参照の閉じを取る）とぶら下がりの検査は A1 と同じ関数（`excludedRowIdsOf`・
// `danglingRowReferences`・`pruneForCarryOver`）で掛ける。
import type { ConfirmedPlan, NormalizedAppSpec } from "@musunest/appspec-schema";
import { sha256Hex, type Diagnostic } from "@musunest/spec-engine";
import { JobBudget, type TokenRates } from "../budget.js";
import type { LlmClient, LlmStructuredRequest, LlmStructuredResponse, LlmToolRequest, LlmToolResponse, MalformedKindCounts, MalformedKindKey } from "../llm.js";
import { MALFORMED_KIND_KEYS } from "../llm.js";
import {
  assembleBundle,
  buildDiagnostics,
  buildRejectedCandidateFiles,
  materialCounts,
  toBundleNatureDiscrepancies,
  toDroppedNonstructuralTests,
  UNEXECUTED,
  type BundleArtifact,
  type BundleMaterialEntry,
  type BundleNatureDiscrepancy,
  type BundleRejectedCandidate,
  type BundleSummary,
  type BundleJudgeUsage,
  type InspectionCount,
  type MaterialKind,
  type RejectedCandidateStage,
} from "../bundle.js";
import { CallGateway, callCountsDelta, createCallGate, type CallCounts, type CallGate, type StageOutputLimits } from "../call.js";
import type { TestSuite } from "../fixed-test.js";
import { createBudgetedJudge, type BudgetedJudge } from "../judge-budget.js";
import { AGENT_LIMITS, type StageEfforts, type StageModels } from "../limits.js";
import { decideOutcome, type Outcome } from "../outcome.js";
import {
  requirementsFromPlan,
  toStageResults,
  type ArbitrationResult,
  type Declaration,
  type DesignResult,
  type Dispute,
  type JudgeMaterials,
  type OverturnedTest,
  type RejectedDispute,
  type RequirementList,
  type RoleNameMapping,
  type StaticCheckResult,
} from "../pipeline.js";
import {
  buildRunRecord,
  buildSummary,
  CallRequestLog,
  makeStageRecord,
  usageDelta,
  UsageMeter,
  type CallRequestUnit,
  type FailureAttribution,
  type FailureKind,
  type RunRecord,
  type StageId,
  type StageOperation,
  type StageRecord,
  type StageStatus,
  type StopReason,
  type UsageSnapshot,
} from "../record.js";
import { countUnresolvedTests, type GenerationInput, type GenerationResult } from "../run.js";
import { runArbitration } from "../stages/arbitrate.js";
import { constraintIdsIn, normalizeConstraintId, type Problem, type RejectedCandidate, type StageFailure, type StageOutcome } from "../stages/prompt.js";
import {
  failureSignature,
  isStagnant,
  runRepairStep,
  type DeclarationRejection,
  type RepairStepCounts,
  type VersionReport,
} from "../stages/repair.js";
import { runStaticCheck } from "../stages/static-check.js";
import type { DroppedNonstructuralTest } from "../stages/test-suite.js";
import type { EvaluationContext } from "../stages/tools.js";
import {
  correspondenceFromTable,
  extraElementsOf,
  markRows,
  requiredValidationsOf,
  sameNameSet,
  selectValidationOf,
  validationWorldOf,
  type RequiredValidation,
} from "./bind-by-id.js";
import {
  buildTableRoundsFile,
  buildV11aArtifacts,
  type BoundaryMaterials,
  type CoverageCheckRecord,
  type DeclCheckVersionRecord,
  type FrozenTestSpec,
  type JudgeAdviceRound,
  type ResumeMaterials,
  type SemanticCheckRound,
  type StageBoundary,
  type StageRange,
  type StageRunOutcome,
  type StageTestSpecCounts,
  type TableRoundRecord,
  type TableRoundRewrite,
  STAGE_VERIFICATION_NOT_RUN_STATIC_CHECK,
  V12_SEARCH_REPAIR_ARTIFACT_NAME,
} from "./bundle-v11a.js";
import {
  danglingRowReferences,
  deriveCarryOver,
  excludedRowIdsOf,
  deriveUnwritableClaims,
  deriveUnwritableForWriter,
  pruneForCarryOver,
  type CarryOver,
  type CarryOverReason,
  type DeclJudgment,
  type PrunedForCarryOver,
  type SemanticJudgment,
  type UnwritableForWriter,
} from "./carry-over.js";
import { identityMappings, toV1 } from "./convert.js";
import { lostCoverage } from "./coverage.js";
import { createV11aEvaluator, type V11aEvaluator } from "./evaluate.js";
import { nameTableSha256, type NameTable, type NameTableRow } from "./names.js";
import { runDeclCheck, type DeclCheckOutput, type DeclLinkedValidations } from "./stages/decl-check.js";
import {
  JUDGE_ADVICE_THRESHOLDS,
  judgeAdviceMarks,
  judgeAdviceQuestionId,
  runJudgeAdvice,
  type JudgeAdviceRecord,
} from "./stages/judge-advice.js";
import {
  NAME_TABLE_ROUNDS,
  runNameTable,
  type NameTableOutcome,
  type NameTablePrevious,
  type SemanticRejection,
} from "./stages/name-table.js";
import {
  composeRecheckJudgments,
  recheckTargetsOf,
  runSemanticCheck,
  semanticCheckTargets,
  semanticShapeRetryBudgetOf,
  type SemanticCheckOutput,
  type SemanticShapeRetryBudget,
} from "./stages/semantic-check.js";
import { runTestSpec, type TestSpecRejectedBundle, type TestSpecValue } from "./stages/test-spec.js";
import { runWriteV11a } from "./stages/write.js";
import { acceptedCarryOverIds, deriveAcceptedParts } from "../v12/accepted-parts.js";
import { ledgerViewOf, resolveV12Flags, toPublicV12Flags, type V12Flags } from "../v12/ledger.js";
import { BOARD_REACH_RULES, type ReachRules } from "../stages/correspondence.js";
import {
  countViolations,
  isStrictlyBetter,
  namedFailuresOf,
  notAdoptedAfter,
  SEARCH_REPAIR_BUDGET,
  stagnationAction,
  type SearchRecountRecord,
  type SearchRepairRecord,
  type SearchVersionOrigin,
  type SearchVersionRecord,
  type SearchRoundRecord,
  type VersionFacts,
  withSearchRounds,
  failureSetSha256,
  type SearchEvent,
  type SearchMergeRefusalClass,
  type SearchRecountEvent,
  type SearchRoundEvent,
  type SearchVersionEvent,
  type StageRowSpan,
  type StageSearchRepairLog,
} from "../v12/search-repair.js";
import { buildRepairDiagnostic, canRepairFields, locateFailures, type RepairDiagnostic } from "../v12/locate.js";
import { V12_CALL_LIMITS, V12_T2_BUNDLE, type V12CallLimits } from "../v12/limits.js";
import { MERGE_REFUSALS, mergeReplacements, runFieldRepair, type MergeRefusal } from "../v12/stages/field-repair.js";
import { VOCABULARY_BUNDLES, type ReferenceCounts } from "../v12/ids.js";
import { isGeneratedTestId } from "../v12/generated-tests.js";
import { runVocabularyBundle } from "../v12/stages/vocabulary.js";
import { MAPPING_ROUNDS, rejectedRequirementIds, runMapping, type MappingOutcome, type MappingPrevious, type MappingRejectedCandidate } from "../v12/stages/mapping.js";
import { buildStopDiagnosticsFile, type StopDiagnostic } from "../v12/stop-diagnostics.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * 段の走りの探索の出来事の列の積み途中の状態（旗 `v12.ids`・`v12.search-repair` が on の段の走りだけ。Issue #746）。閉じていない区間
 * （版の評価・数え直し・往復）は始めた段の行の添字を持ち、止まった走りでは止まった時点の行までを含める
 */
interface SearchLogState {
  readonly events: (Mutable<SearchVersionEvent> | Mutable<SearchRecountEvent> | Mutable<SearchRoundEvent>)[];
  bestSeq: number | null;
  rewritten: boolean;
  /** ⑦ まで届いた走りの止めた理由（探索のループを抜けたときに入れる） */
  stopReason: StopReason | null;
  openEvaluate: { readonly event: Mutable<SearchVersionEvent>; readonly first: number } | null;
  openRecount: { readonly event: Mutable<SearchRecountEvent>; readonly first: number } | null;
  openRound: { readonly event: Mutable<SearchRoundEvent>; readonly first: number; requestDone: boolean } | null;
}

/** マージを断った固定文を、その分類（`MERGE_REFUSALS` の鍵）に写す（文そのものは記録に書かない。Issue #746） */
function mergeRefusalClassOf(refusal: MergeRefusal): SearchMergeRefusalClass {
  const keys = Object.keys(MERGE_REFUSALS) as (keyof typeof MERGE_REFUSALS)[];
  const found: SearchMergeRefusalClass | undefined = keys.find((key) => MERGE_REFUSALS[key] === refusal);
  if (found === undefined) throw new Error("探索の記録：マージを断った固定文が分類に無い（field-repair の固定文の前提が壊れた）");
  return found;
}

/** v1.1α の入力（v1 の `GenerationInput` と同じ形で、確定した仕様を必須にしたもの） */
export interface GenerationInputV11a extends Omit<GenerationInput, "plan"> {
  /** 確定した仕様（全段の正本。planner は流さない） */
  readonly plan: ConfirmedPlan;
  /** v1.2 の旗（省いた名前は off。全部省けば今の v1.1α。Issue #547） */
  readonly flags?: Partial<V12Flags>;
  /** 真なら、要約に実効の旗の組を `v12_flags` で書く（`--pipeline v1.2` の走り。省けば書かない。Issue #547） */
  readonly recordV12Flags?: boolean;
  /**
   * 旗 `v12.ids` の走りの本全体の上限（省いた欄は `V12_CALL_LIMITS`。試験が門・枝を差し替えるときだけ渡す。旗 off の走りは
   * 見ない。Issue #592）
   */
  readonly v12CallLimits?: Partial<V12CallLimits>;
  /**
   * 旗 `v12.ids` の T2 の束を同時に始める数の上限（省けば `V12_T2_BUNDLE.concurrency`。試験が 1 にして順序に依らないことを
   * 確かめるときだけ渡す。旗 off の走りは見ない。Issue #626）
   */
  readonly v12T2Concurrency?: number;
  /**
   * 真なら、段の範囲が無い走りでも境界（T1''／T2・T2／B1）を通った時点の材料を集め、結果の `boundaries` に返す（`--pipeline v1.2`
   * の走りが checkpoint を書くため。省けば集めず、結果に欄を置かない。Issue #636）
   */
  readonly collectBoundaries?: boolean;
  /**
   * 段ごとの effort（`--pipeline v1.2` の `--stage-effort`。Issue #664）。共通の口に渡し、C1・C2・C3・T2（束の口を含む）・B1・B3' の
   * 要求をその段の名前で引いた口で呼ぶ。省けば、どの段の口も今の口と同じ（要求・記録・要約は今と同じ）。
   */
  readonly stageEfforts?: StageEfforts;
  /**
   * 段ごとのモデル（`--pipeline v1.2` の `--stage-model`。Issue #829）。共通の口に渡し、C1・C2・C3・T2（束の口を含む）・
   * B1・B3'・⑥ の要求にその段のモデルを載せ、予約と精算をそのモデルの単価で行う。省けば今の口と同じ。
   */
  readonly stageModels?: StageModels;
  /**
   * 段のモデルの単価の表（モデル → 単価。Issue #829）。`stageModels` で指定したモデルの単価をここから引く。
   * `rates`（走りのモデルの単価）は、段のモデルを指定しない段と、LLM の判定に使う。
   */
  readonly stageModelRates?: Readonly<Record<string, TokenRates>>;
  /**
   * 段の出力の上限の上書きの表（段 → 値。Issue #776）。共通の口（`CallGateway`）と T2 の束ごとの口に渡し、
   * 表にある段の要求の `max_output_tokens` と予算の予約がその値で揃う。省けば今の口と同じ。段のコードは
   * provider を分けない——上書きは共通の口の任意の引数として届く。
   */
  readonly stageOutputLimits?: StageOutputLimits;
  /**
   * 形の誤りの種類を段の記録と要約に残すか（Issue #783）。entry（cli.ts）が `--pipeline v1.2` のときだけ真を渡す。
   * 共通の口（`CallGateway`）と T2 の束ごとの口に渡し、段の名前で引いた口（`forStage`）へも引き継ぐ。
   * **この欄は経路を自分で判断しない**——省けば偽（今の走りと同じ）。
   */
  readonly recordMalformedKinds?: boolean;
}

/** v1.1α の 1 回の生成の結果（v1 の結果に、境界の材料を任意の欄で足したもの。Issue #636） */
export interface GenerationResultV11a extends GenerationResult {
  /** 通った境界の材料（通った順。`collectBoundaries` が真の走りだけ。早期停止で境界に届かなければ空） */
  readonly boundaries?: readonly BoundaryMaterials[];
}

/**
 * 旗 `v12.ids` の T2 の束の要約（`v12_calls.test_spec`。T2 を呼んだ走りだけ。Issue #626）。束の数・同時に始めた数（上限と束の数の
 * 小さいほう）と段全体の計。段全体の usage は全体の計量の前後差、試行・再試行・未着手は束別の計の項目ごとの合計から組む（親の口の
 * 前後差は束の呼び出しで増えないので使わない）
 */
export interface TestSpecBundlesSummary {
  readonly bundles: number;
  readonly concurrency: number;
  readonly total: UsageSnapshot & CallCounts;
}

/**
 * 旗 `v12.ids` の C3 の束の要約（`v12_calls.semantic_check`。C3 を呼んだ走りだけ。Issue #735）。点検の回ごとの束の数と、形のやり直しの
 * 予算（段全体の上限 k・使った数・残り・どの回のどの束〔0 から〕が使ったか）。計量は段の記録（回ごとに 1 つ）にあり、ここでは数えない
 */
export interface SemanticCheckBundlesSummary {
  readonly rounds: readonly { readonly round: number; readonly bundles: number }[];
  readonly shape_retries: {
    readonly limit: number;
    readonly used: number;
    readonly remaining: number;
    readonly by: readonly { readonly round: number; readonly bundle: number }[];
  };
}

/**
 * 旗 `v12.ids` の直す段（道具付き）の 1 回の数（`v12_calls.repair.steps` の 1 行。Issue #665）。数と上限の名前だけ
 * （会話・引数・本文は持たない）。`end` は `done` か記録の失敗の分類
 */
export interface RepairStepSummary {
  readonly responses: number;
  readonly tool_bundles: number;
  readonly tools_executed: number;
  readonly tool_calls_at_start: number;
  readonly tool_calls_at_end: number;
  readonly shape_retries: number;
  readonly limit: { readonly name: string; readonly max: number; readonly actual: number } | null;
  readonly end: "done" | FailureKind;
  /** 印付きの要求に対し、共通の口から成功して受け取った応答の数（Issue #768。受け取らなければ省く） */
  readonly finalize_responses?: number;
  /** 印付きの要求に返った道具の束のうち、実行しなかったもの（Issue #768） */
  readonly finalize_refused_bundles?: number;
}

/** 旗 `v12.ids` の直す段の要約（`v12_calls.repair`。直す段を呼んだ走りだけ。欄だけの直しは含めない。Issue #665） */
export interface RepairStepsSummary {
  readonly steps: readonly RepairStepSummary[];
  readonly total: { readonly responses: number; readonly tools_executed: number };
}

/** 直す段の口の値を、要約の 1 行に写す（列挙した欄だけ。Issue #665） */
function toRepairStepSummary(counts: RepairStepCounts): RepairStepSummary {
  return {
    responses: counts.responses,
    tool_bundles: counts.toolBundles,
    tools_executed: counts.toolsExecuted,
    tool_calls_at_start: counts.toolCallsAtStart,
    tool_calls_at_end: counts.toolCallsAtEnd,
    shape_retries: counts.shapeRetries,
    limit: counts.limit === null ? null : { name: counts.limit.name, max: counts.limit.max, actual: counts.limit.actual },
    end: counts.end === "done" ? "done" : stageFailureToKind({ kind: counts.end }),
    // 印付きの要求の応答を受け取った段だけが持つ（Issue #768。受け取らなければ 0 を出さずに省く）
    ...(counts.finalizeResponses === undefined
      ? {}
      : { finalize_responses: counts.finalizeResponses, finalize_refused_bundles: counts.finalizeRefusedBundles ?? 0 }),
  };
}

/** 呼び出しの計の項目ごとの合計（束別の計を段全体へ足す。Issue #626） */
function sumCallCounts(counts: readonly CallCounts[]): CallCounts {
  const zero: CallCounts = {
    attempts: {
      started: 0,
      responded: 0,
      errors: 0,
      cancelled_deadline: 0,
      cancelled_timeout: 0,
      not_started: { deadline: 0, budget: 0, limit: 0, timeout: 0 },
    },
    retries: { communication: 0, shape: 0, content: 0 },
  };
  const attemptSum = counts.reduce<CallCounts["attempts"]>(
    (sum, item) => ({
      started: sum.started + item.attempts.started,
      responded: sum.responded + item.attempts.responded,
      errors: sum.errors + item.attempts.errors,
      cancelled_deadline: sum.cancelled_deadline + item.attempts.cancelled_deadline,
      cancelled_timeout: sum.cancelled_timeout + item.attempts.cancelled_timeout,
      not_started: {
        deadline: sum.not_started.deadline + item.attempts.not_started.deadline,
        budget: sum.not_started.budget + item.attempts.not_started.budget,
        limit: sum.not_started.limit + item.attempts.not_started.limit,
        timeout: sum.not_started.timeout + item.attempts.not_started.timeout,
      },
    }),
    zero.attempts,
  );
  // 形の誤りの種類ごとの数は、束のどれかが欄を持つときだけ足す（0 でない鍵が無ければ欄を持たない。Issue #783）
  const malformed = sumMalformedCounts(counts.map((item) => item.attempts.malformed));
  return {
    attempts: malformed === undefined ? attemptSum : { ...attemptSum, malformed },
    retries: counts.reduce<CallCounts["retries"]>(
      (sum, item) => ({
        communication: sum.communication + item.retries.communication,
        shape: sum.shape + item.retries.shape,
        content: sum.content + item.retries.content,
      }),
      zero.retries,
    ),
  };
}

/** 形の誤りの種類ごとの数の合計（0 でない鍵が無ければ欄を持たない。Issue #783） */
function sumMalformedCounts(counts: readonly (MalformedKindCounts | undefined)[]): MalformedKindCounts | undefined {
  if (counts.every((item) => item === undefined)) return undefined;
  const total = {} as Record<MalformedKindKey, number>;
  let any = false;
  for (const key of MALFORMED_KIND_KEYS) {
    const sum = counts.reduce((acc, item) => acc + (item?.[key] ?? 0), 0);
    total[key] = sum;
    if (sum !== 0) any = true;
  }
  return any ? (total as MalformedKindCounts) : undefined;
}

/** 全件持ち越しの停止の問題（固定文。値を埋めない） */
export const ALL_CARRIED_PROBLEM: Problem = {
  field: "requirements",
  message: "残る要件が 0 である（全要件を持ち越した）",
};

/**
 * 持ち越しと要件でない文（T1'' が受理した non-requirement）で全件のときの停止の問題（固定文。全要件を持ち越した、とは
 * 別の文。段・種類は全件持ち越しと同じ。Issue #550）
 */
export const ALL_CARRIED_OR_NON_REQUIREMENT_PROBLEM: Problem = {
  field: "requirements",
  message: "残る要件が 0 である（持ち越しと要件でない文で全要件）",
};

/** 残る要件が 0 の停止の問題（要件でない文があれば別の固定文） */
const allCarriedProblemOf = (carry: CarryOver): Problem =>
  (carry.nonRequirements ?? []).length > 0 ? ALL_CARRIED_OR_NON_REQUIREMENT_PROBLEM : ALL_CARRIED_PROBLEM;

/** 早期停止を、段の外へ伝えるための合図（この file の中でだけ使う） */
class RunStop extends Error {
  readonly attribution: FailureAttribution;
  constructor(attribution: FailureAttribution) {
    super(`段 ${attribution.stage} で止まりました（${attribution.kind}）`);
    this.name = "RunStop";
    this.attribution = attribution;
  }
}

/** 段の失敗を、記録の失敗の分類に写す（v1 と同じ写し） */
function stageFailureToKind(failure: { readonly kind: StageFailure["kind"] }): FailureKind {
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
 * 段の失敗を、記録の失敗の帰属に写す（v1 と同じ。値の中身は残さない）。`withLimit` が真（旗 `v12.ids` の走り）のときだけ、
 * `callLimit` に上限の名前・上限値・実際の値（`limit`）を足す（偽なら今の形のまま。Issue #665）
 */
function stageFailureAttribution(stage: StageId, failure: StageFailure, withLimit = false): FailureAttribution {
  const kind = stageFailureToKind(failure);
  // 共通の口の HTTP 停止の補足は、**選ばれた失敗そのもの**が運ぶ（Issue #899）。口の「最後に見た
  // status」で代用しない。補足が無ければ欄を持たない（非 HTTP の失敗を HTTP へ読み替えない）。
  const http = failure.http;
  if (withLimit && failure.kind === "callLimit") {
    return {
      stage,
      kind,
      limit: { name: failure.limit, max: failure.max, actual: failure.actual },
      ...(http === undefined ? {} : { http }),
    };
  }
  if (failure.kind === "invalidRequest") return { stage, kind, code: failure.code, ...(http === undefined ? {} : { http }) };
  if (failure.kind === "malformed") {
    // 選ばれた失敗が形の誤りの印を持つときだけ足す（段の検査が落とした malformed〔problems あり〕は印を持たない。Issue #783）
    if (failure.malformedKind !== undefined) {
      return { stage, kind, malformed_kind: failure.malformedKind, ...(http === undefined ? {} : { http }) };
    }
    if (failure.problems.length > 0) {
      return {
        stage,
        kind,
        problems: failure.problems.map((problem) => ({ field: problem.field, message: problem.message })),
        ...(http === undefined ? {} : { http }),
      };
    }
    return { stage, kind, ...(http === undefined ? {} : { http }) };
  }
  if (failure.kind === "unmet" && failure.problems.length > 0) {
    return {
      stage,
      kind,
      problems: failure.problems.map((problem) => ({ field: problem.field, message: problem.message })),
      ...(http === undefined ? {} : { http }),
    };
  }
  return { stage, kind, ...(http === undefined ? {} : { http }) };
}

/** 要約の `assurance` */
function assuranceOf(outcome: Outcome): string {
  if (outcome.result === "pass") return "full";
  if (outcome.result === "partial") return "partial";
  return "none";
}

/** ⑥' の裁定を、重複させずに集める */
function collectArbitration(
  result: ArbitrationResult,
  upheld: string[],
  overturned: OverturnedTest[],
  unresolved: string[],
): void {
  for (const testId of result.upheld) if (!upheld.includes(testId)) upheld.push(testId);
  for (const entry of result.overturned) {
    if (!overturned.some((candidate) => candidate.testId === entry.testId)) overturned.push(entry);
  }
  for (const testId of result.unresolved) if (!unresolved.includes(testId)) unresolved.push(testId);
}

/** 失敗の行き先ごとの件数 */
const countRoutes = (routes: readonly { readonly route: string }[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const route of routes) counts[route.route] = (counts[route.route] ?? 0) + 1;
  return counts;
};

/** 材料の JSON の SHA-256（版の値） */
const materialDigest = (value: unknown): Promise<string> => sha256Hex(JSON.stringify(value));

/** JSON にできない `undefined` を `null` にそろえる */
const jsonValue = (value: unknown): unknown => (value === undefined ? null : value);

/** T1・T2 が断った候補 1 つと、それを出した段の呼び出し（#501 と同じ作法） */
interface RejectedCandidateSlot {
  readonly stage: RejectedCandidateStage;
  readonly operation: StageOperation | null;
  readonly call: number;
  readonly candidate: RejectedCandidate;
  /**
   * 旗 `v12.ids` の T2 の束の形の候補だけ：束の添字（0 から）と束の要件の数（Issue #626）、その要求で書き直した要件の数と保持した
   * 要件の数（Issue #651）。ID の値は持たない
   */
  readonly bundle?: TestSpecRejectedBundle;
}

/**
 * 断った候補の出力行（`BundleRejectedCandidate` に、N-map-04 で捨てた応答の位置を足した形。Issue #980）。`bundle.ts` の
 * `BundleRejectedCandidate` は変えず、旗 `v12.ids` の C2 の形の拒否で非空のときだけ欄を持つ（捨てた件が無い回は欄を持たない）。
 * 書き出す欄の名前は、同じ JSON のほかの欄に合わせて snake_case にする（内部の TypeScript の名前は `droppedResponsePositions` のまま。Issue #1009）
 */
type BundleRejectedCandidateWithDropped = BundleRejectedCandidate & { readonly dropped_response_positions?: readonly number[] };

/** 断った候補に、対象・raw・一覧の SHA-256 と、問題ごとの参照元の SHA-256 を付ける（v1 と同じ形） */
async function toBundleRejectedCandidate(slot: RejectedCandidateSlot): Promise<BundleRejectedCandidateWithDropped> {
  const { candidate } = slot;
  const response = jsonValue(candidate.response);
  const responseSha256 = await materialDigest(response);
  const head = {
    stage: slot.stage,
    operation: slot.operation,
    call: slot.call,
    round: candidate.round,
    attempt: candidate.attempt,
    kind: candidate.kind,
    ...(slot.bundle === undefined ? {} : {
          bundle: {
            index: slot.bundle.index,
            requirements: slot.bundle.requirements,
            rewritten: slot.bundle.rewritten,
            retained: slot.bundle.retained,
          },
        }),
  };
  if (candidate.kind === "shape") {
    // C2 の初回の形のやり直しを落ちた要件だけの書き直しにした回は、書き直した要件と保持した要件の数を足す（ID の値は書かない。Issue #660）
    const rewrite = (candidate as MappingRejectedCandidate).rewrite;
    // N-map-04 で捨てた応答の位置は、非空のときだけ拒否の出力行へ引き継ぐ（捨てた件が無い回は欄を持たない。Issue #980）。
    // 書き出す欄は snake_case にする（内部の名前は camelCase のまま。Issue #1009）
    const droppedResponsePositions = (candidate as MappingRejectedCandidate).droppedResponsePositions;
    return {
      ...head,
      ...(rewrite === undefined ? {} : { rewritten_requirements: rewrite.rewritten, kept_requirements: rewrite.kept }),
      ...(droppedResponsePositions === undefined || droppedResponsePositions.length === 0 ? {} : { dropped_response_positions: droppedResponsePositions }),
      response,
      response_sha256: responseSha256,
      problems: candidate.problems.map((problem) => ({ ...problem, reference_sha256: responseSha256 })),
    };
  }
  const target = jsonValue(candidate.target);
  const targetSha256 = await materialDigest(target);
  return {
    ...head,
    target,
    target_sha256: targetSha256,
    response,
    response_sha256: responseSha256,
    inspection_list: candidate.inspectionList,
    inspection_list_sha256: await materialDigest(candidate.inspectionList),
    problems: candidate.problems.map((problem) => ({
      ...problem,
      reference_sha256: problem.reference === "target" ? targetSha256 : responseSha256,
    })),
  };
}

/**
 * 停滞の署名（v1.1α）。v1 の `failureSignature` の値に、B3' の拒否の**要件 ID と種類**を足す（文言・引用・
 * 値は入れない）。v1 の署名は B3' の拒否を読まないので、拒否だけが変わる版を「同じ落ち」と誤る。v1 の
 * 関数と停滞の回数（`stagnationRepeats`）は変えない。
 */
export function v11aFailureSignature(
  report: VersionReport,
  rejections: readonly { readonly requirementId: string; readonly kind: string }[],
): string {
  const declParts = [...new Set(rejections.map((rejection) => `decl-check:${rejection.requirementId}:${rejection.kind}`))].sort();
  return [failureSignature(report), ...declParts].join("|");
}

/**
 * 一番良い版を数え直すときの静的チェック（旗 `v12.search-repair`。Issue #551）。宣言の原文の SHA-256 が、静的チェックを
 * 掛けた版の SHA-256 と**バイト列で同じときだけ**結果を引き継ぐ。違えば `rerun` で静的チェックを流し直す（引き継がない）。
 */
export async function staticCheckForRecount(
  report: Pick<VersionReport, "declaration" | "declarationSha256" | "staticCheck">,
  rerun: (declaration: Declaration) => Promise<StaticCheckResult>,
): Promise<{ readonly declarationSha256: string; readonly staticCheck: StaticCheckResult; readonly rerun: boolean }> {
  const declarationSha256 = await sha256Hex(report.declaration.source);
  if (declarationSha256 === report.declarationSha256) return { declarationSha256, staticCheck: report.staticCheck, rerun: false };
  return { declarationSha256, staticCheck: await rerun(report.declaration), rerun: true };
}

/**
 * 持ち越しに、版の輪の途中で足す出どころ（B3' の文脈なし・残った拒否、B6 の網羅の落ち）を重ねる（§1.2）。
 * 除く行は A1 と同じ規則（所属させた要件が全部持ち越しの行。共有する行は残す）で導き、残る行の参照が
 * 除いた行を指せば例外で断る（A1 の固定文）。要件の並びは一覧の順、理由は基の理由のあとに足した順。基の要件でない文
 * （`nonRequirements`）はそのまま引き継ぎ、残る要件に入れない（Issue #550）。
 */
export function composeCarryOver(
  list: RequirementList,
  table: NameTable,
  base: CarryOver,
  added: ReadonlyMap<string, readonly CarryOverReason[]>,
  suite?: TestSuite,
): CarryOver {
  const reasons = new Map<string, CarryOverReason[]>(base.entries.map((entry) => [entry.requirementId, [...entry.reasons]]));
  for (const [requirementId, more] of added) reasons.set(requirementId, [...(reasons.get(requirementId) ?? []), ...more]);
  const carried = new Set(reasons.keys());
  const excludedRowIds = excludedRowIdsOf(table, carried, suite);
  if (danglingRowReferences(table, new Set(excludedRowIds)).length > 0) {
    throw new Error("持ち越し：残る行の参照（所属 entity・見出しの元・参照先）が除いた行を指している");
  }
  const ids = list.requirements.map((requirement) => requirement.id);
  const nonRequirements = new Set(base.nonRequirements ?? []);
  const remainingRequirementIds = ids.filter((id) => !carried.has(id) && !nonRequirements.has(id));
  return {
    entries: ids.flatMap((id) => {
      const listed = reasons.get(id);
      return listed === undefined ? [] : [{ requirementId: id, reasons: listed }];
    }),
    excludedRowIds,
    remainingRequirementIds,
    allCarried: remainingRequirementIds.length === 0,
    ...(base.nonRequirements === undefined ? {} : { nonRequirements: base.nonRequirements }),
  };
}

/**
 * 判定の口が無い走りの J4 の記録（`runJudgeAdvice` と同じ対象の問いを、全部「未判定（答えの欠落）」で並べる）。
 * 判定の口が門で拒否された走りと同じ印（未判定）になるので、T1'' のデータ・呼び出しは同じになる（D5）。
 */
export function undeterminedJudgeAdvice(list: RequirementList, table: NameTable): JudgeAdviceRecord {
  const rowIds = new Set(table.rows.map((row) => row.id));
  const unresolved = new Set(
    table.verification.filter((entry) => entry.kind === "unresolved").map((entry) => entry.requirementId),
  );
  const ownershipById = new Map(table.ownership.map((entry) => [entry.requirementId, entry] as const));
  return {
    thresholds: JUDGE_ADVICE_THRESHOLDS,
    requests: list.requirements.flatMap((requirement) => {
      if (unresolved.has(requirement.id)) return [];
      const ids = (ownershipById.get(requirement.id)?.roles ?? []).map((role) => role.id).filter((id) => rowIds.has(id));
      if (ids.length === 0) return [];
      return [
        {
          requirementId: requirement.id,
          adapter: null,
          model: null,
          questions: ids.map((id) => ({
            questionId: judgeAdviceQuestionId(requirement.id, id),
            requirementId: requirement.id,
            id,
            value: null,
            mark: null,
            llmUnknownConfidence: false,
            undetermined: "missing" as const,
          })),
        },
      ];
    }),
  };
}

/** 判定の並びが、対象の要件にちょうど 1 つずつか（欠落・重複・対象の外が無いか） */
function coversExactly(judgments: readonly { readonly requirementId: string }[], targets: readonly string[]): boolean {
  const ids = judgments.map((judgment) => judgment.requirementId);
  return ids.length === targets.length && new Set(ids).size === ids.length && ids.every((id) => targets.includes(id));
}

/**
 * 要る検査の骨組みを、試験の要件 ID で要件ごとに射影する（旗 `v12.ids` の B3' の入力。Issue #795）。検査は骨組みの順、
 * 要件は渡した順。同じ要件の中の同じ検査（entity・name）は 1 つに落とし、複数の要件に共有される検査はそれぞれの要件に
 * 載せ、`conflict` は骨組みの全体で求めた値のまま（要件ごとに求め直さない）。
 */
export function linkedValidationsByRequirement(
  suite: TestSuite,
  requiredValidations: readonly RequiredValidation[],
  requirementOrder: readonly string[],
  table?: NameTable,
  app?: NormalizedAppSpec,
): readonly DeclLinkedValidations[] {
  const verificationById = new Map((table?.verification ?? []).map((entry) => [entry.requirementId, entry] as const));
  const world = app === undefined ? undefined : validationWorldOf(app);
  const testById = new Map(suite.tests.map((test) => [test.id, test] as const));
  /** この宣言で一意に結び付いた検査の名前（候補 0・2 つ以上・競合は null。Issue #801・#1092） */
  const nameOf = (entry: RequiredValidation): string | null => {
    if (verificationById.get(entry.requirementId)?.kind === "validation-expression") {
      if (entry.conflict || world === undefined) return null;
      const selected = selectValidationOf({
        world,
        entity: entry.entity,
        targets: entry.targets,
        requestedName: null,
        allowReferenceFallback: true,
      });
      return selected.kind === "linked" ? selected.name : null;
    }
    // 名前で結ぶ契約のままの種類：対象の行の名前と同じ名前の検査が宣言に在れば、それが結び付く名前。
    // 旗 `v12.ids` の項目の validate の試験は、同じ名前が無ければ式が参照する項目の集合で結ぶ（Issue #1092）。
    // 宣言を渡さない呼び出し（射影の単体）では、対象の名前をそのまま検査の名前として返す
    const name = entry.targets[0];
    if (name === undefined) return null;
    if (world === undefined) return name;
    const kind = entry.testIds.map((testId) => testById.get(testId)?.target.kind).find((targetKind) => targetKind !== undefined);
    const selected = selectValidationOf({
      world,
      entity: entry.entity,
      targets: entry.targets,
      requestedName: name,
      allowReferenceFallback: kind === "field",
    });
    return selected.kind === "linked" ? selected.name : null;
  };
  const requirementOfTest = new Map(suite.tests.map((test) => [test.id, test.target.requirementId] as const));
  const byRequirement = new Map<string, DeclLinkedValidations["validations"][number][]>();
  for (const entry of requiredValidations) {
    const linked = { entity: entry.entity, targets: entry.targets, name: nameOf(entry), conflict: entry.conflict };
    // 共有の検査（同じ行を複数の要件の試験が要求する）は、それぞれの要件に載せる（Issue #795）
    const requirementIds = new Set(
      entry.testIds.flatMap((testId) => {
        const requirementId = requirementOfTest.get(testId);
        return requirementId === undefined ? [] : [requirementId];
      }),
    );
    for (const requirementId of requirementIds) {
      if (!requirementOrder.includes(requirementId)) continue;
      const validations = byRequirement.get(requirementId) ?? [];
      if (
        !validations.some(
          (candidate) =>
            candidate.entity === linked.entity &&
            candidate.name === linked.name &&
            sameNameSet(new Set(candidate.targets), new Set(linked.targets)),
        )
      ) {
        validations.push(linked);
      }
      byRequirement.set(requirementId, validations);
    }
  }
  return requirementOrder.flatMap((requirementId) => {
    const validations = byRequirement.get(requirementId);
    return validations === undefined || validations.length === 0 ? [] : [{ requirementId, validations }];
  });
}

/** 候補の宣言の 1 版 */
interface CandidateDeclaration {
  readonly source: string;
  readonly sha256: string;
  staticCheckPassed: boolean;
}

/** 評価の行（組み立てる間は可変） */
interface MutableEvaluationRow {
  declaration_sha256: string;
  static_check_passed: boolean;
  static_check_diagnostics: number;
  correspondence_misses: InspectionCount;
  test_mismatches: InspectionCount;
  test_unresolved: InspectionCount;
  routes: Record<string, number>;
}

/** 段が受理した材料の 1 つ */
interface MaterialSlot<T> {
  readonly value: T;
  readonly stageIndex: number;
  readonly sha256: string;
}

/** 旗 `v12.ids` の C2 の回ごとの行（組み立てる間は可変。診断にだけ写す。Issue #699） */
interface MutableTableRound {
  readonly round: number;
  ok: TableRoundRecord["ok"];
  table: TableRoundRecord["table"];
  normalized: TableRoundRecord["normalized"];
  readonly rewrite: TableRoundRewrite | null;
  semantic_check: TableRoundRecord["semantic_check"];
}

/** 版の B3' の状態 */
type DeclState =
  | { readonly ran: true; readonly output: DeclCheckOutput }
  | { readonly ran: false; readonly reason: "static-check" | "name-check" | "exhausted" };

/** 1 つの版の結果（④・B3・B3'・B4） */
interface VersionState {
  readonly report: VersionReport;
  readonly decl: DeclState;
  /** この版の B3' の拒否（要件 ID・種類・引用） */
  readonly rejections: readonly DeclarationRejection[];
  /** 確定へ移していない B3' の unmarked（旗 `v12.search-repair` の候補の状態だけ。off は即座に持ち越すので空。Issue #551） */
  readonly unmarked: readonly string[];
}

/** 段単位の走りの入力（08-architecture-v1.2.md §8.3。Issue #544） */
export interface StageRunInputV11a extends GenerationInputV11a {
  readonly range: StageRange;
  /** 開始の段の直前の境界の checkpoint から読んだ材料（開始 T1 では省く。照合は呼ぶ側が済ませる） */
  readonly resume?: ResumeMaterials;
}

/** 回す部分の結果（通常の生成か、段の走りか） */
type CoreResult =
  | { readonly kind: "generation"; readonly result: GenerationResultV11a }
  | { readonly kind: "stage"; readonly result: StageRunOutcome };

/**
 * v1.1α の 1 回の生成を流す（§1）。早期停止では `bundle` を返さない。完走では、合否・記録・要約・
 * 納品物（v1 の成果物＋v1.1α の 7 つの記録）を返す。**合否はコード（`decideOutcome`）が決める。**
 */
export async function runGenerationV11a(input: GenerationInputV11a): Promise<GenerationResultV11a> {
  const core = await runV11a(input, undefined);
  if (core.kind !== "generation") throw new Error("v1.1α：通常の生成が段の走りの結果を返した（回す部分の前提が壊れた）");
  return core.result;
}

/**
 * v1.1α の経路を段の範囲だけ流す（08 §8.3。Issue #544）。段の中身・順・上限・門・合否の規則は通常の生成と
 * 同じ関数で、範囲の外の段は呼ばない。開始 T2・B1 は凍結した境界の材料から入り、終了の段のあとで止まる。
 * **納品物を組まない**（⑦ まで流しても ⑧ を呼ばない）。境界を通るたびに、その材料を返す（B の結果は入れない）。
 */
export async function runStageRangeV11a(input: StageRunInputV11a): Promise<StageRunOutcome> {
  if (input.range.start !== "name-table" && input.resume === undefined) {
    throw new Error("段の走り：開始 T2・B1 には再開の材料が要る");
  }
  if (input.range.start === "write" && input.resume?.testSpec === undefined) {
    throw new Error("段の走り：開始 B1 には試験の組が要る");
  }
  const core = await runV11a(input, { range: input.range, ...(input.resume === undefined ? {} : { resume: input.resume }) });
  if (core.kind !== "stage") throw new Error("v1.1α：段の走りが通常の生成の結果を返した（回す部分の前提が壊れた）");
  return core.result;
}

/** 回す部分（通常の生成は `stage` を省く。省けば今までの振る舞いと同じ） */
async function runV11a(
  input: GenerationInputV11a,
  stageControl: { readonly range: StageRange; readonly resume?: ResumeMaterials } | undefined,
): Promise<CoreResult> {
  const resume = stageControl?.resume;
  // 実効の旗と、旗で選んだ台帳の導出（off なら undefined。段へは渡さない＝今の定数と関数。Issue #547）
  const flags = resolveV12Flags(input.flags);
  const ledger = ledgerViewOf(flags);
  const withLedger = ledger === undefined ? {} : { ledger };
  // 画面からの到達の規則の選択（旗 `v12.ids` の走りだけ。B3 と B4 へ**同じ値**を渡す。Issue #804）
  const reach: ReachRules | undefined = flags.ids ? BOARD_REACH_RULES : undefined;
  const withReach = reach === undefined ? {} : { reach };
  const flagsRecord = input.recordV12Flags === true ? { v12_flags: toPublicV12Flags(flags) } : {};
  const limits = input.limits ?? AGENT_LIMITS;
  const meter = new UsageMeter();
  const budget = new JobBudget(input.budgetUsd);
  // 走りの開始。既存の `duration_secs`・`durationSecs` の基準は、初期化（門・判定の口）の**後**に読む
  // （4a80f4b の位置のまま。Issue #748 のレビュー R2）。観測器には基準を後から渡す
  const observationBase = { startedAt: 0 };
  // 旗 `v12.ids` の**段の走り**だけ、入口の client を使う全部の経路が共有する観測器を置く（一気通貫・ids off は作らない）
  const requestLog = stageControl !== undefined && flags.ids ? new CallRequestLog(() => observationBase.startedAt, input.now) : undefined;
  // 旗 `v12.ids` の走りだけ、生成と判定で共有する実試行の門と判定の枝を置く（off は門を作らない＝今の配線。Issue #592）
  const callLimits: V12CallLimits | undefined = flags.ids ? { ...V12_CALL_LIMITS, ...input.v12CallLimits } : undefined;
  const callGate: CallGate | undefined =
    callLimits === undefined ? undefined : createCallGate({ now: input.now, deadline: input.deadline, limit: callLimits.realAttempts });
  const gateway = new CallGateway({
    client: meter.wrap(input.client),
    budget,
    rates: input.rates,
    now: input.now,
    deadline: input.deadline,
    limits,
    effort: input.effort,
    ...(input.callTimeoutMs === undefined ? {} : { callTimeoutMs: input.callTimeoutMs }),
    ...(callGate === undefined ? {} : { gate: callGate }),
    ...(input.stageEfforts === undefined ? {} : { stageEfforts: input.stageEfforts }),
    ...(input.stageModels === undefined ? {} : { stageModels: input.stageModels }),
    ...(input.stageModelRates === undefined ? {} : { stageModelRates: input.stageModelRates }),
    ...(input.stageOutputLimits === undefined ? {} : { stageOutputLimits: input.stageOutputLimits }),
    ...(input.recordMalformedKinds === true ? { recordMalformedKinds: true } : {}),
    ...(requestLog === undefined ? {} : { observer: requestLog.observer() }),
  });
  // 判定の口（渡されたときだけ）を、この生成の予算に結び付けた包みで包む（v1 と同じ）。J4・J2 に渡す。旗 `v12.ids` の走りは
  // 共有の門と判定の枝も渡す
  const judgeBudget: BudgetedJudge | undefined =
    input.judge === undefined
      ? undefined
      : createBudgetedJudge({
          judge: input.judge,
          budget,
          rates: input.rates,
          ...(callGate === undefined || callLimits === undefined ? {} : { gate: callGate, judgeLimit: callLimits.judgeBranch }),
        });
  // 要約の門と枝の欄（旗 `v12.ids` の走りだけ。判定の口が無い走りの枝は 0 本使った）
  const callsRecord = (): { readonly v12_calls?: unknown } =>
    callGate === undefined || callLimits === undefined
      ? {}
      : {
          v12_calls: {
            real_attempts: { limit: callGate.limit, used: callGate.attempts() },
            judge_branch: { limit: callLimits.judgeBranch, used: judgeBudget?.branch?.used ?? 0 },
            // C3 の回ごとの束の数と形のやり直しの予算（C3 を呼んだ走りだけ。既存の欄は変えずに足す。Issue #735）
            ...(semanticBundleRounds.length === 0 || semanticShapeRetries === undefined
              ? {}
              : {
                  semantic_check: {
                    rounds: semanticBundleRounds.slice(),
                    shape_retries: {
                      limit: semanticShapeRetries.limit,
                      used: semanticShapeRetries.used.length,
                      remaining: semanticShapeRetries.limit - semanticShapeRetries.used.length,
                      by: semanticShapeRetries.used.slice(),
                    },
                  } satisfies SemanticCheckBundlesSummary,
                }),
            // T2 の束の数・同時数・段全体の計（T2 を呼んだ走りだけ。既存の欄は変えずに足す。Issue #626）
            ...(testSpecBundles === undefined ? {} : { test_spec: testSpecBundles }),
            // 直す段（道具付き）の段ごとの数と合計（直す段を呼んだ走りだけ。既存の欄は変えずに足す。Issue #665）
            ...(repairSteps.length === 0
              ? {}
              : {
                  repair: {
                    steps: repairSteps,
                    total: {
                      responses: repairSteps.reduce((sum, step) => sum + step.responses, 0),
                      tools_executed: repairSteps.reduce((sum, step) => sum + step.tools_executed, 0),
                    },
                  } satisfies RepairStepsSummary,
                }),
          },
        };
  // 旗 `v12.ids` の C3 の回ごとの束の数と、2 回の点検で共有する形のやり直しの予算（C3 を呼ぶまで無い。Issue #735）
  const semanticBundleRounds: { readonly round: number; readonly bundles: number }[] = [];
  let semanticShapeRetries: SemanticShapeRetryBudget | undefined;
  // 旗 `v12.ids` の T2 の束の要約（T2 を呼ぶまで無い。Issue #626）
  let testSpecBundles: TestSpecBundlesSummary | undefined;
  // 旗 `v12.ids` の直す段の数（呼んだ順。off は積まない。Issue #665）
  const repairSteps: RepairStepSummary[] = [];
  /** 直す段に足す、旗 `v12.ids` の上限の塊と数の口（off は空＝今の要求と結果。Issue #665） */
  const repairStepIds = (): { readonly stepLimitsData?: true; readonly onCounts?: (counts: RepairStepCounts) => void } =>
    flags.ids ? { stepLimitsData: true, onCounts: (counts) => repairSteps.push(toRepairStepSummary(counts)) } : {};
  /** 段の失敗を記録の失敗の帰属に写す（旗 `v12.ids` の走りだけ上限の名前と数を足す。Issue #665） */
  const attributionOf = (stage: StageId, failure: StageFailure): FailureAttribution =>
    stageFailureAttribution(stage, failure, flags.ids);
  // 既存の所要時間の基準は 4a80f4b の位置（門・判定の口の初期化の後）で読む（Issue #748 のレビュー R2）
  const startedAt = input.now();
  observationBase.startedAt = startedAt;
  const stages: StageRecord[] = [];
  // 段の行ごとの開始と終わりの時刻（`stages` と同じ添字。段の行を組むときに読んだ値をそのまま持つだけで、時刻を読む回数を足さない。
  // 段の走りの探索の出来事の列の時間に使う。Issue #746）
  const stageTimes: { readonly start: number; readonly end: number }[] = [];
  const upheld: string[] = [];
  const overturned: OverturnedTest[] = [];
  const unresolved: string[] = [];
  const disputes: Dispute[] = [];
  const rejected: RejectedDispute[] = [];
  let returnToPlan = false;
  const returnedToPlan: string[] = [];

  const materialStore: {
    design: MaterialSlot<DesignResult> | null;
    testSuite: MaterialSlot<TestSuite> | null;
    mappings: MaterialSlot<readonly RoleNameMapping[]> | null;
    declarations: CandidateDeclaration[];
    evaluations: Map<string, MutableEvaluationRow>;
    staticChecks: Map<string, { readonly passed: boolean; readonly diagnostics: readonly Diagnostic[] }>;
  } = {
    design: null,
    testSuite: null,
    mappings: null,
    declarations: [],
    evaluations: new Map(),
    staticChecks: new Map(),
  };

  // 表を組む段（旗 `v12.ids` の走りは C2 の `mapping`、off は T1 の `name-table`。材料の版の段。Issue #593）
  const tableStage: StageId = flags.ids ? "mapping" : "name-table";

  // 旗 `v12.search-repair` の一番良い版の宣言の SHA-256（材料の状態の宣言の版。off は null のまま＝今の選び方。Issue #551）
  let searchBestSha256: string | null = null;

  // T1・T2 が断った候補（#501 と同じ作法）。断った時点で積む。T1 の通し番号は呼んだ順（初回を 1）。
  // 旗 `v12.ids` の C1・C2 も同じ作法で、断った時点で全部積む（形の試行ごと。C2 の 2 回目が C2' に落ちて初回の表で持ち越す走り・
  // 通った走りも。Issue #608・#657）。通番は C1 が束の番号（1 から）、C2 が呼び出しの回。観測だけで、段の判定・持ち越し・回数には使わない
  const rejectedCandidates: RejectedCandidateSlot[] = [];
  const rejectionSink =
    (stage: RejectedCandidateStage, call: number) =>
    (candidate: RejectedCandidate, bundle?: TestSpecRejectedBundle): void => {
      rejectedCandidates.push({ stage, operation: null, call, candidate, ...(bundle === undefined ? {} : { bundle }) });
    };
  const rejectedCandidateRows = (): Promise<readonly BundleRejectedCandidateWithDropped[]> =>
    Promise.all(rejectedCandidates.map(toBundleRejectedCandidate));
  const acceptSlot = async <T>(value: T, stageIndex: number): Promise<MaterialSlot<T>> => ({
    value,
    stageIndex,
    sha256: await materialDigest(value),
  });

  const lastOkStageIndex = (stage: StageId): number => {
    for (let index = stages.length - 1; index >= 0; index -= 1) {
      const record = stages[index];
      if (record !== undefined && record.stage === stage && record.status === "ok") return index;
    }
    return -1;
  };

  /** 材料ごとの状態（v1 の材料の種類に、v1.1α の段を当てる。設計＝表の写し・対応＝恒等の対応は T1） */
  const materialEntries = (): readonly BundleMaterialEntry[] => {
    const ran = (stage: StageId): boolean => stages.some((record) => record.stage === stage);
    const ok = (stage: StageId): boolean => stages.some((record) => record.stage === stage && record.status === "ok");
    const slot = (material: MaterialKind, value: MaterialSlot<unknown> | null, stage: StageId): BundleMaterialEntry =>
      value === null
        ? { material, state: ran(stage) ? "unaccepted" : "unexecuted" }
        : { material, state: "accepted", version: { stage_index: value.stageIndex, sha256: value.sha256 } };
    const passed = materialStore.declarations.filter((entry) => entry.staticCheckPassed);
    const best = searchBestSha256 === null ? undefined : materialStore.declarations.find((entry) => entry.sha256 === searchBestSha256);
    const declaration = best ?? passed.at(-1) ?? materialStore.declarations.at(-1);
    return [
      slot("design", materialStore.design, tableStage),
      slot("test_suite", materialStore.testSuite, "test-spec"),
      slot("mappings", materialStore.mappings, tableStage),
      {
        material: "declaration",
        state:
          materialStore.declarations.length > 0
            ? "candidate"
            : ran("write") || ran("repair")
              ? "unaccepted"
              : "unexecuted",
        ...(declaration === undefined
          ? {}
          : { version: { sha256: declaration.sha256 }, static_check_passed: declaration.staticCheckPassed }),
      },
      {
        material: "correspondence",
        state: ok("name-check") ? "accepted" : ran("name-check") ? "unaccepted" : "unexecuted",
      },
      { material: "test_run", state: ok("run-tests") ? "accepted" : ran("run-tests") ? "unaccepted" : "unexecuted" },
      {
        material: "evaluation",
        state: ok("static-check") ? "accepted" : ran("static-check") ? "unaccepted" : "unexecuted",
      },
    ];
  };

  const recordDeclaration = (declaration: Declaration, sha256: string, staticCheck: StaticCheckResult): void => {
    materialStore.staticChecks.set(sha256, { passed: staticCheck.passed, diagnostics: staticCheck.diagnostics });
    const existing = materialStore.declarations.find((entry) => entry.sha256 === sha256);
    if (existing === undefined) {
      materialStore.declarations.push({ source: declaration.source, sha256, staticCheckPassed: staticCheck.passed });
    } else {
      existing.staticCheckPassed = staticCheck.passed;
    }
  };

  const evaluationRow = (sha256: string, staticCheck: StaticCheckResult): MutableEvaluationRow => {
    let row = materialStore.evaluations.get(sha256);
    if (row === undefined) {
      row = {
        declaration_sha256: sha256,
        static_check_passed: staticCheck.passed,
        static_check_diagnostics: staticCheck.diagnostics.length,
        correspondence_misses: UNEXECUTED,
        test_mismatches: UNEXECUTED,
        test_unresolved: UNEXECUTED,
        routes: {},
      };
      materialStore.evaluations.set(sha256, row);
    } else {
      row.static_check_passed = staticCheck.passed;
      row.static_check_diagnostics = staticCheck.diagnostics.length;
    }
    return row;
  };

  /** 早期停止の診断（積んだ材料だけから組む。#417 と同じ） */
  const diagnosticsFor = (
    attribution: FailureAttribution,
    record: RunRecord,
    rejectedRows: readonly BundleRejectedCandidate[],
  ): readonly BundleArtifact[] =>
    buildDiagnostics({
      stopped: { stage: attribution.stage, kind: attribution.kind },
      materials: materialEntries(),
      evaluations: [...materialStore.evaluations.values()],
      counts: materialCounts(record.stages),
      ...(materialStore.design === null ? {} : { design: materialStore.design.value }),
      ...(materialStore.testSuite === null ? {} : { testSuite: materialStore.testSuite.value }),
      ...(materialStore.mappings === null ? {} : { mappings: materialStore.mappings.value }),
      ...(materialStore.declarations.length === 0
        ? {}
        : { declarations: materialStore.declarations.map((entry) => ({ sha256: entry.sha256, declaration: entry.source })) }),
      ...(materialStore.staticChecks.size === 0
        ? {}
        : {
            staticChecks: [...materialStore.staticChecks.entries()].map(([sha256, check]) => ({
              declaration_sha256: sha256,
              passed: check.passed,
              diagnostics: check.diagnostics,
            })),
          }),
      ...(rejectedRows.length === 0 ? {} : { rejected: rejectedRows }),
    });

  const meterState = (): { readonly usage: UsageSnapshot; readonly counts: CallCounts } => ({
    usage: meter.snapshot,
    counts: gateway.counts,
  });

  const pushRecord = (
    stage: StageId,
    status: StageStatus,
    before: { readonly usage: UsageSnapshot; readonly counts: CallCounts },
    start: number,
    failureKind: FailureKind | null,
    references?: ReferenceCounts,
  ): { readonly index: number; readonly end: number } => {
    const end = input.now();
    const index = stages.length;
    stageTimes.push({ start, end });
    stages.push(
      makeStageRecord(
        stage,
        status,
        end - start,
        usageDelta(before.usage, meter.snapshot),
        callCountsDelta(before.counts, gateway.counts),
        failureKind,
        null,
        references === undefined
          ? undefined
          : {
              checked: references.checked,
              unknown_ids: references.unknown,
              duplicates: references.duplicate,
              cross_bundle_ids: references.crossBundle,
            },
      ),
    );
    return { index, end };
  };

  /**
   * 値を返す段（コードの段）を回し、所要時間とトークンを記録する。旗 `v12.ids` の段の走りでは、
   * この区間の実試行の行がこの段の行を指す（Issue #748）
   */
  const runStage = async <T>(stage: StageId, fn: () => Promise<T>): Promise<T> => {
    const before = meterState();
    const start = input.now();
    const unit = requestLog?.beginUnit();
    try {
      const value = await fn();
      const record = pushRecord(stage, "ok", before, start, null);
      requestLog?.finishUnit(unit, record.index);
      return value;
    } catch (error) {
      const record = pushRecord(stage, "failed", before, start, error instanceof RunStop ? error.attribution.kind : null);
      requestLog?.finishUnit(unit, record.index);
      throw error;
    }
  };

  /**
   * LLM の段を回す。段の失敗は、記録してから早期停止にする。`spanOf` を渡した段（C3）は、段全体の
   * 開始と終わりを別の欄にも残す（Issue #748）
   */
  const runStageOk = async <T>(
    stage: StageId,
    fn: () => Promise<StageOutcome<T>>,
    spanOf?: { readonly stage: "semantic-check"; readonly round: number },
  ): Promise<T> => {
    const before = meterState();
    const start = input.now();
    const unit = requestLog?.beginUnit();
    const span = requestLog === undefined || spanOf === undefined ? undefined : requestLog.openSpan(spanOf.stage, spanOf.round, start - startedAt);
    let value: T;
    try {
      const outcome = await fn();
      if (!outcome.ok) throw new RunStop(attributionOf(stage, outcome.failure));
      value = outcome.value;
    } catch (error) {
      const record = pushRecord(stage, "failed", before, start, error instanceof RunStop ? error.attribution.kind : null);
      requestLog?.finishUnit(unit, record.index);
      requestLog?.failSpan(span, [record.index]);
      throw error;
    }
    const record = pushRecord(stage, "ok", before, start, null);
    requestLog?.finishUnit(unit, record.index);
    requestLog?.closeSpan(span, [record.index], record.end - startedAt);
    return value;
  };

  /** 持ち越しの段で止める（全件持ち越し・持ち越しの関数が断った）。記録を足して合図を投げる */
  const stopAtCarryOver = (problem: Problem): never => {
    pushRecord("carry-over", "failed", meterState(), input.now(), "unmet");
    throw new RunStop({ stage: "carry-over", kind: "unmet", problems: [{ field: problem.field, message: problem.message }] });
  };
  /** 持ち越しの関数（A1・`composeCarryOver`）を呼び、例外を `carry-over`・`unmet` の停止に写す */
  const carryOverStep = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RunStop) throw error;
      return stopAtCarryOver({
        field: "carry-over",
        message: error instanceof Error ? error.message : "持ち越し：持ち越しを導けない",
      });
    }
  };

  const buildRecord = (failure: FailureAttribution | null): RunRecord =>
    buildRunRecord({
      builder: input.builder,
      model: input.model,
      effort: input.effort,
      prompt_version: input.promptVersion,
      contract_version: input.contractVersion,
      spec_engine_version: input.specEngineVersion,
      factory_version: input.factoryVersion,
      stages: stages.slice(),
      arbitration: { upheld: upheld.length, overturned: overturned.length, undecidable: unresolved.length },
      budget_remaining_usd: budget.remainingUsd,
      budget_reserved_usd: budget.reservedUsd,
      missing_usage_calls: meter.snapshot.missing_usage_calls,
      failure,
    });

  const judgeUsageOf = (): BundleJudgeUsage => ({
    calls_by_adapter: judgeBudget?.callsByAdapter ?? { jev: 0, llm: 0, fake: 0 },
    cost_usd: judgeBudget?.spentUsd ?? 0,
  });

  let natureDiscrepancies: readonly BundleNatureDiscrepancy[] = [];
  const droppedTests: DroppedNonstructuralTest[] = [];
  // 旗 `v12.ids` の C2 の回ごとの行（診断にだけ書く。段の判定・持ち越し・採用した回の選び方には使わない。Issue #699）
  const tableRounds: MutableTableRound[] = [];
  // C2・C3 の形の拒否の診断（診断にだけ書く。checkpoint・プロンプト・段の判定・持ち越し・採用する表には使わない。Issue #898）
  const stopDiagnostics: StopDiagnostic[] = [];
  const onStopDiagnostic = (record: StopDiagnostic): void => {
    stopDiagnostics.push(record);
  };
  // 採用した回（C3 の拒否のあとの 2 回目が C2' に落ちた走りは初回）。止まった走りは null
  let adoptedTableRound: number | null = null;
  /**
   * 回ごとの行（診断への投影）。**止まった走りでは、採用した回が決まっていても全行を `adopted: false` にする**
   * （表を採用した後に T2 などで止まった走りも「止まった走りは全部 false」。一気通貫と段の走りが同じ規則）。
   * 表の採用そのもの・判定・持ち越し・checkpoint は変えない（Issue #699）
   */
  const tableRoundRows = (stopped: boolean): readonly TableRoundRecord[] =>
    tableRounds.map((row) => ({
      round: row.round,
      ok: row.ok,
      table: row.table,
      normalized: row.normalized,
      rewrite: row.rewrite,
      semantic_check: row.semantic_check,
      adopted: !stopped && row.round === adoptedTableRound,
    }));

  const stopResult = async (attribution: FailureAttribution): Promise<GenerationResult> => {
    const outcome: Outcome = { result: "failed", verdict: "none" };
    const record = buildRecord(attribution);
    const droppedSummary = toDroppedNonstructuralTests(droppedTests);
    const summary: BundleSummary = {
      ...buildSummary(record, {
        run_id: input.runId,
        verdict: "none",
        assurance: "none",
        duration_secs: (input.now() - startedAt) / 1000,
        provider_cost_usd: budget.spentUsd,
        stop_class: attribution.kind,
        stopReason: attribution.kind,
        exit_code: 1,
      }),
      judge: judgeUsageOf(),
      nature_discrepancies: natureDiscrepancies,
      ...(droppedSummary === undefined ? {} : { dropped_nonstructural_tests: droppedSummary }),
      ...flagsRecord,
      ...callsRecord(),
    };
    return {
      outcome,
      record,
      summary,
      bundle: null,
      stopped: attribution,
      diagnostics: [
        ...diagnosticsFor(attribution, record, await rejectedCandidateRows()),
        ...buildTableRoundsFile(tableRoundRows(true)),
        ...buildStopDiagnosticsFile(stopDiagnostics),
      ],
    };
  };

  // 段の走りの探索の出来事の列（旗 `v12.ids`・`v12.search-repair` が on の段の走りだけ。探索に入る＝初版の評価に入るまで undefined。
  // 早期停止の catch からも読めるようにここに置く。工場の振る舞いには使わない。Issue #746）
  const searchLogOn = stageControl !== undefined && flags.ids && flags.searchRepair;
  let searchLog: SearchLogState | undefined;
  /** 段の行の添字の区間（`first` から今の行の手前まで。行が無ければ null） */
  const rowsFrom = (first: number): StageRowSpan | null => (first < stages.length ? { first, last: stages.length - 1 } : null);
  /** 区間の時間（最初の行の開始から最後の行の終わりまで。段の行を組んだときに読んだ時刻だけを使う） */
  const spanMs = (span: StageRowSpan | null): number | null => {
    const first = span === null ? undefined : stageTimes[span.first];
    const last = span === null ? undefined : stageTimes[span.last];
    return first === undefined || last === undefined ? null : last.end - first.start;
  };
  /** 閉じていない往復を閉じる（止まらずに閉じたときだけ時間を持つ） */
  const closeSearchRound = (log: SearchLogState, stopped: boolean): void => {
    const open = log.openRound;
    if (open === null) return;
    open.event.rows = rowsFrom(open.first);
    open.event.durationMs = stopped ? null : spanMs(open.event.rows);
    if (stopped && open.event.result.kind === "pending" && !open.requestDone) open.event.result = { kind: "repair-stopped" };
    log.openRound = null;
  };
  /** 出来事の列の写し（止まった走りは閉じていない区間を止まった時点の行までにし、時間・違反・採否を未決のまま残す） */
  const searchLogOf = (stopped: FailureAttribution | null): StageSearchRepairLog | undefined => {
    const log = searchLog;
    if (log === undefined) return undefined;
    if (stopped !== null) {
      if (log.openEvaluate !== null) log.openEvaluate.event.evaluateRows = rowsFrom(log.openEvaluate.first);
      if (log.openRecount !== null) log.openRecount.event.rows = rowsFrom(log.openRecount.first);
      log.openEvaluate = null;
      log.openRecount = null;
    }
    closeSearchRound(log, stopped !== null);
    return {
      events: log.events.map((event): SearchEvent => ({ ...event })),
      bestSeq: log.bestSeq,
      rewritten: log.rewritten,
      stop:
        stopped !== null
          ? { reason: "stopped", stage: stopped.stage, kind: stopped.kind }
          : { reason: log.stopReason ?? "completed", stage: null, kind: null },
    };
  };

  // 段の走り：通った境界の材料（通った順）と、段の走りの結果
  const boundaries: BoundaryMaterials[] = [];
  // この走りで T2 を回し T2' を通った組の数（段の走りの記録の `test_spec`。再開の材料から入った走りは持たない。Issue #637）
  let testSpecCounts: StageTestSpecCounts | undefined;
  const stageOutcome = async (
    stopped: FailureAttribution | null,
    extra: {
      readonly judgeVerdict?: StageRunOutcome["judgeVerdict"];
      readonly finalCarryOver?: StageRunOutcome["finalCarryOver"];
      readonly declaration?: StageRunOutcome["declaration"];
      readonly verification?: StageRunOutcome["verification"];
    } = {},
  ): Promise<CoreResult> => {
    // 断った候補は、一気通貫の診断と同じ形・同じ順で結果に足す（候補が無ければ欄を持たない。Issue #683）
    const rejectedRows = await rejectedCandidateRows();
    return {
      kind: "stage",
      result: {
        stages: buildRecord(stopped).stages,
        stopped,
        boundaries: boundaries.slice(),
        judgeVerdict: extra.judgeVerdict ?? null,
        finalCarryOver: extra.finalCarryOver ?? null,
        returnToPlan,
        costUsd: budget.spentUsd,
        durationSecs: (input.now() - startedAt) / 1000,
        // 旗 `v12.ids` の走りの門と枝の数（要約と同じ形）と T2' を通った組の数（記録に載せるかは呼ぶ側が決める。Issue #637）
        ...(() => {
          const calls = callsRecord().v12_calls;
          return calls === undefined ? {} : { v12Calls: calls };
        })(),
        ...(testSpecCounts === undefined ? {} : { testSpec: testSpecCounts }),
        ...(rejectedRows.length === 0 ? {} : { rejected: rejectedRows }),
        // 旗 `v12.ids` の C2 の回ごとの行（入口が診断に書く。行が無ければ欄を持たない。止まった走りは adopted が全部 false。Issue #699）
        ...(() => {
          const rounds = tableRoundRows(stopped !== null);
          return rounds.length === 0 ? {} : { tableRounds: rounds };
        })(),
        // C2・C3 の形の拒否の診断（入口が診断に書く。記録が無ければ欄を持たない。Issue #898）
        ...(stopDiagnostics.length === 0 ? {} : { stopDiagnostics: stopDiagnostics.slice() }),
        // ⑦ まで流したときだけ、判定した宣言と検証の数（入口が記録とファイルに書く。Issue #687）
        ...(extra.declaration === undefined ? {} : { declaration: extra.declaration }),
        ...(extra.verification === undefined ? {} : { verification: extra.verification }),
        // 探索に入った走りだけ、その時点までの探索の出来事の列（旗 ids・search-repair が on の段の走り。Issue #746）
        ...(() => {
          const log = searchLogOf(stopped);
          return log === undefined ? {} : { searchRepair: log };
        })(),
        // 旗 `v12.ids` の段の走りだけ、実試行の行（開始の順）と段全体の span（⑦ まで届いた走りと早期停止の両方。Issue #748）
        ...(requestLog === undefined ? {} : { requests: requestLog.requests(), stageSpans: requestLog.stageSpans() }),
      },
    };
  };
  /**
   * 範囲の中で境界を通ったか（開始の段の直前の境界は入力であって、この走りでは通らない）。段の範囲が無い走りは、境界の材料を
   * 集めるとき（`collectBoundaries`）だけ両方の境界を通る（Issue #636）
   */
  const crosses = (boundary: StageBoundary): boolean =>
    stageControl === undefined
      ? input.collectBoundaries === true
      : boundary === "t1-t2"
        ? stageControl.range.start === "name-table"
        : stageControl.range.start !== "write";
  /** 通常の生成の結果に、集めた境界の材料を足す（集めない走りは結果をそのまま返す。Issue #636） */
  const withBoundaries = (result: GenerationResult): GenerationResultV11a =>
    input.collectBoundaries === true ? { ...result, boundaries: boundaries.slice() } : result;

  try {
    const list = requirementsFromPlan(input.plan);
    // 計画で了承して除いた部分（C2 の要求・C2' の受理・判定の材料・記録が同じ導出を使う。Issue #841）
    const acceptedParts = deriveAcceptedParts(input.plan);

    // ── T1 → J4 → T1''（中身の 2 回目は回す側＝ここ。§1 の表）──────────────────
    const semanticRounds: SemanticCheckRound[] = [];
    const judgeAdviceRounds: JudgeAdviceRound[] = [];
    let previous: NameTablePrevious | undefined;
    let adopted:
      | {
          readonly table: NameTable;
          readonly tableSha256: string;
          readonly semantic: Pick<SemanticCheckOutput, "tableSha256" | "targets" | "judgments">;
          readonly advice: JudgeAdviceRecord;
        }
      | undefined =
      resume === undefined
        ? undefined
        : { table: resume.table, tableSha256: resume.tableSha256, semantic: resume.semanticCheck, advice: resume.judgeAdvice };
    /**
     * J4 → T1''（C3）を 1 回回す（表を組む段が T1 でも C2 でも同じ関数。旗 `v12.ids` の走りの C3 の表の型は同じ。Issue #593）。
     * 旗 `v12.ids` の C3 の 2 回目は `recheck`（再点検の部分）を渡すと、C3 の対象を部分にし、保つ要件は 1 回目の判定
     * （`previousJudgments`）で合成した結果を返す（Issue #805）。記録（`raw`）は C3 に実際に渡した部分の結果のまま。
     */
    const checkTableRound = async (
      round: number,
      output: { readonly table: NameTable; readonly tableSha256: string },
      recheck?: readonly string[],
      previousJudgments?: readonly SemanticJudgment[],
    ) => {
      // J4（判定の口があるときだけ。予算の包みを渡す。助言であって門ではない。D5）
      const advice =
        judgeBudget === undefined
          ? undeterminedJudgeAdvice(list, output.table)
          : await runJudgeAdvice({ list, table: output.table, judge: judgeBudget });
      judgeAdviceRounds.push({ round, tableSha256: output.tableSha256, record: advice });
      const marks = judgeAdviceMarks(advice);

      // T1''（完全な結果だけを受ける。表の SHA の合わない結果・判定の欠落は形の落ちとして止める）
      const targets = semanticCheckTargets(list, output.table);
      const requested = recheck === undefined ? targets : recheck.filter((id) => targets.includes(id));
      const kept = recheck === undefined ? undefined : targets.filter((id) => !requested.includes(id));
      // 旗 `v12.ids`：束の数を回ごとに残し、形のやり直しの予算は 2 回の点検で 1 つを共有する（Issue #735）。
      // 2 回目の束の数は再点検の部分の数（0 を含む。Issue #805）
      if (flags.ids) {
        semanticShapeRetries ??= semanticShapeRetryBudgetOf(list);
        semanticBundleRounds.push({ round, bundles: Math.ceil(requested.length / V12_T2_BUNDLE.size) });
      }
      const shapeRetries = semanticShapeRetries;
      let raw: SemanticCheckOutput | undefined;
      const semantic = await runStageOk(
        "semantic-check",
        async (): Promise<StageOutcome<SemanticCheckOutput>> => {
          const checked = await runSemanticCheck({
            plan: input.plan,
            list,
            table: output.table,
            advice: marks,
            documents: input.documents,
            gateway: gateway.forStage("semantic-check"),
            ...withLedger,
            onStopDiagnostic,
            // 旗 `v12.ids`：R-sc-02 に構造の検査の読み方を足す（off は渡さない＝今の文のまま。表の targets の有無で推測しない。Issue #732）
            // 旗 `v12.ids`：対象を束に分けて同時に呼び、形のやり直しは 2 回の点検で共有した予算から使う（Issue #735）
            // 旗 `v12.ids` の 2 回目：対象を再点検の部分にし、参照の塊・R-sc-06・R-sc-07 を足す（Issue #805）
            ...(flags.ids && shapeRetries !== undefined
              ? { ids: true, round, shapeRetries, ...(recheck === undefined ? {} : { recheck: requested }) }
              : {}),
          });
          if (!checked.ok) return checked;
          raw = checked.value;
          const problems: Problem[] = [];
          if (checked.value.tableSha256 !== output.tableSha256) {
            problems.push({ field: "tableSha256", message: "表の意味の点検の結果が、採用した表の SHA-256 と合わない" });
          }
          // 再点検の部分を渡した 2 回目は、部分の判定と保つ要件の 1 回目の判定を合成してから完全性を確かめる（Issue #805）
          const composed =
            recheck === undefined
              ? { ok: true as const, value: checked.value.judgments }
              : composeRecheckJudgments(targets, requested, previousJudgments ?? [], checked.value.judgments);
          if (!composed.ok) return { ok: false, failure: { kind: "malformed", attempts: 1, problems: composed.problems } };
          if (!coversExactly(composed.value, targets)) {
            problems.push({ field: "judgments", message: "表の意味の点検の判定が、対象の要件にちょうど 1 つずつでない" });
          }
          return problems.length > 0
            ? { ok: false, failure: { kind: "malformed", attempts: 1, problems } }
            : { ok: true, value: { tableSha256: checked.value.tableSha256, judgments: composed.value, targets } };
        },
        // C3 は各回の段全体の span を別の欄にも残す（Issue #748）
        requestLog === undefined ? undefined : { stage: "semantic-check", round },
      );
      const recorded = raw ?? { tableSha256: semantic.tableSha256, judgments: recheck === undefined ? semantic.judgments : [], targets: requested };
      semanticRounds.push({
        round,
        tableSha256: recorded.tableSha256,
        targets: recorded.targets,
        judgments: recorded.judgments,
        advice: marks,
        // 2 回目だけ、部分の外で 1 回目の判定を保つ要件の並びを持つ（Issue #805）
        ...(kept === undefined ? {} : { keptRequirementIds: kept }),
      });
      const rejections = semantic.judgments.filter(
        (judgment): judgment is SemanticRejection => judgment.verdict === "reject",
      );
      return { semantic, advice, marks, rejections, requested, kept, recorded };
    };

    if (flags.ids && resume === undefined) {
      // ── 旗 `v12.ids`：C1 語彙（3 束。束ごとに 1 記録）→ C2 要件の写像 → J4 → C3（08 §4。Issue #593）──────
      let rows: readonly NameTableRow[] = [];
      for (const [index, bundle] of VOCABULARY_BUNDLES.entries()) {
        const before = meterState();
        const start = input.now();
        const unit = requestLog?.beginUnit();
        let outcome: Awaited<ReturnType<typeof runVocabularyBundle>>;
        try {
          outcome = await runVocabularyBundle({
            bundle,
            plan: input.plan,
            list,
            documents: input.documents,
            gateway: gateway.forStage("vocabulary"),
            rows,
            onRejected: rejectionSink("vocabulary", index + 1),
            ...withLedger,
          });
        } catch (error) {
          const record = pushRecord("vocabulary", "failed", before, start, null);
          requestLog?.finishUnit(unit, record.index);
          throw error;
        }
        if (!outcome.ok) {
          const attribution = attributionOf("vocabulary", outcome.failure);
          const record = pushRecord("vocabulary", "failed", before, start, attribution.kind, outcome.references);
          requestLog?.finishUnit(unit, record.index);
          throw new RunStop(attribution);
        }
        const record = pushRecord("vocabulary", "ok", before, start, null, outcome.references);
        requestLog?.finishUnit(unit, record.index);
        rows = outcome.rows;
      }
      let mappingPrevious: MappingPrevious | undefined;
      let firstRound: typeof adopted;
      for (let round = 1; round <= MAPPING_ROUNDS; round += 1) {
        const retry = mappingPrevious;
        // C2 の 1 回＝1 行（診断にだけ写す。段の判定・持ち越し・採用した回の選び方には使わない。Issue #699）。2 回目は
        // C2 が書き直す要件を、段と同じ公開の関数（`rejectedRequirementIds`）で導く
        const rewrittenIds = retry === undefined ? null : rejectedRequirementIds(list, retry.rejections);
        const tableRound: MutableTableRound = {
          round,
          ok: "failed",
          table: null,
          normalized: null,
          rewrite:
            rewrittenIds === null
              ? null
              : {
                  requirement_ids: rewrittenIds,
                  rewritten: rewrittenIds.length,
                  kept: list.requirements.length - rewrittenIds.length,
                },
          semantic_check: null,
        };
        tableRounds.push(tableRound);
        const before = meterState();
        const start = input.now();
        const unit = requestLog?.beginUnit();
        // C2 の初回（回 1）だけ、段全体の span を別の欄にも残す（Issue #748）
        const span = requestLog !== undefined && round === 1 ? requestLog.openSpan("mapping", round, start - startedAt) : undefined;
        let outcome: MappingOutcome;
        try {
          // C3 の拒否のあとの 2 回目（中身のやり直し）を共通の口へ告げる（この段の記録の再試行に数える）
          if (retry !== undefined) gateway.noteRetry("content");
          outcome = await runMapping({
            plan: input.plan,
            list,
            documents: input.documents,
            gateway: gateway.forStage("mapping"),
            rows,
            ...(retry === undefined ? {} : { previous: retry }),
            ...(acceptedParts.requirements.length === 0 ? {} : { acceptedParts }),
            onRejected: rejectionSink("mapping", round),
            onStopDiagnostic,
            ...withLedger,
          });
        } catch (error) {
          const record = pushRecord("mapping", "failed", before, start, null);
          requestLog?.finishUnit(unit, record.index);
          requestLog?.failSpan(span, [record.index]);
          throw error;
        }
        if (!outcome.ok) {
          tableRound.ok = outcome.failure.kind === "unmet" ? "unmet" : "failed";
          const attribution = attributionOf("mapping", outcome.failure);
          const record = pushRecord("mapping", "failed", before, start, attribution.kind, outcome.references);
          requestLog?.finishUnit(unit, record.index);
          requestLog?.failSpan(span, [record.index]);
          // 2 回目が C2' に落ちても形の再試行は無く、前回の写像のまま拒否の要件を持ち越す（08 §4.1）
          if (retry !== undefined && firstRound !== undefined && outcome.failure.kind === "unmet") {
            adopted = firstRound;
            adoptedTableRound = round - 1;
            break;
          }
          throw new RunStop(attribution);
        }
        const mappingRecord = pushRecord("mapping", "ok", before, start, null, outcome.references);
        requestLog?.finishUnit(unit, mappingRecord.index);
        requestLog?.closeSpan(span, [mappingRecord.index], mappingRecord.end - startedAt);
        const output = outcome.value;
        tableRound.ok = "ok";
        tableRound.table = {
          table_sha256: output.tableSha256,
          rows: output.table.rows,
          ownership: output.table.ownership,
          verification: output.table.verification,
          classification: output.table.classification,
        };
        tableRound.normalized = output.normalized.map((entry) => ({
          requirement_id: entry.requirementId,
          rule: entry.rule,
          target_id: entry.targetId,
          removed_row_ids: entry.removedRowIds,
          ...(entry.removedReasons === undefined ? {} : { removed_reasons: entry.removedReasons }),
          ...(entry.droppedResponses === undefined ? {} : { dropped_responses: entry.droppedResponses }),
        }));
        // 旗 `v12.ids` の C3 の 2 回目は、1 回目の表と 2 回目の表・C2 が書き直した要件から再点検の部分を導き、
        // 部分の外の要件は 1 回目の判定を保つ（Issue #805）。部分が 0 件でも合成は完全になる
        const recheck =
          flags.ids && round > 1 && firstRound !== undefined && rewrittenIds !== null
            ? recheckTargetsOf({
                list,
                previousTable: firstRound.table,
                currentTable: output.table,
                rewrittenRequirementIds: rewrittenIds,
              })
            : undefined;
        const { semantic, advice, marks, rejections, kept, recorded } = await checkTableRound(
          round,
          output,
          recheck,
          firstRound?.semantic.judgments,
        );
        tableRound.semantic_check = {
          table_sha256: recorded.tableSha256,
          targets: recorded.targets,
          judgments: recorded.judgments,
          advice: marks,
          ...(kept === undefined ? {} : { kept_requirement_ids: kept }),
        };
        const checked = { table: output.table, tableSha256: output.tableSha256, semantic, advice };
        // 拒否が残れば、2 回目が未使用なら C2 の 2 回目（前回の写像・拒否・印をデータで。C1 は呼ばない）。使用済みなら持ち越し
        if (rejections.length > 0 && round < MAPPING_ROUNDS) {
          firstRound = checked;
          mappingPrevious = { response: output.response, rejections, advice: marks };
          continue;
        }
        adopted = checked;
        adoptedTableRound = round;
        break;
      }
    } else {
      // 開始 T2・B1 は T1〜T1'' を呼ばない（凍結した表と点検結果から入る）
      const nameTableRounds = resume === undefined ? NAME_TABLE_ROUNDS : 0;
      for (let round = 1; round <= nameTableRounds; round += 1) {
        const call = round;
        const retry = previous;
        const before = meterState();
        const start = input.now();
        let outcome: NameTableOutcome;
        try {
          // 中身のやり直し（T1 の 2 回目）を共通の口へ告げる（この段の記録の再試行に数える）
          if (retry !== undefined) gateway.noteRetry("content");
          outcome = await runNameTable({
            plan: input.plan,
            list,
            documents: input.documents,
            gateway,
            ...(retry === undefined ? {} : { previous: retry }),
            onRejected: rejectionSink("name-table", call),
            ...withLedger,
          });
        } catch (error) {
          pushRecord("name-table", "failed", before, start, null);
          throw error;
        }
        if (!outcome.ok) {
          const attribution = attributionOf("name-table", outcome.failure);
          pushRecord("name-table", "failed", before, start, attribution.kind);
          // T1' の落ち（中身）は 2 回目へ（前回の候補と作り直しの指示をデータで）。それ以外の失敗は止める
          if (outcome.failure.kind === "unmet" && outcome.response !== undefined && round < NAME_TABLE_ROUNDS) {
            previous = { response: outcome.response, problems: outcome.failure.problems, rejections: [], advice: [] };
            continue;
          }
          throw new RunStop(attribution);
        }
        pushRecord("name-table", "ok", before, start, null);
        const output = outcome.value;

        const { semantic, advice, marks, rejections } = await checkTableRound(round, output);
        // 拒否が残れば、2 回目が未使用なら 2 回目（拒否と印をデータで）。使用済みなら持ち越し
        if (rejections.length > 0 && round < NAME_TABLE_ROUNDS) {
          previous = { response: output.response, problems: [], rejections, advice: marks };
          continue;
        }
        adopted = { table: output.table, tableSha256: output.tableSha256, semantic, advice };
        break;
      }
    }
    if (adopted === undefined) throw new Error("名前の表：採用した表が無い（回す部分の前提が壊れた）");
    const table = adopted.table;
    const tableSha256 = adopted.tableSha256;
    const conversion = toV1(table);
    materialStore.design = await acceptSlot(conversion.design, lastOkStageIndex(tableStage));
    materialStore.mappings = await acceptSlot(conversion.mappings, lastOkStageIndex(tableStage));

    // ── 持ち越し（T1 の unresolved・T1'' の拒否。A1）。残る要件が 0 なら T2 を呼ばない（D15）────
    const baseCarry = await carryOverStep(() =>
      deriveCarryOver({
        list,
        table,
        semanticCheck: { tableSha256: adopted.semantic.tableSha256, judgments: adopted.semantic.judgments },
        ...withLedger,
      }),
    );
    const addedCarry = new Map<string, CarryOverReason[]>();
    let carry: CarryOver = baseCarry;
    if (carry.allCarried) stopAtCarryOver(allCarriedProblemOf(carry));
    await carryOverStep(() => pruneForCarryOver(list, table, carry));

    // 段の走り：T1''／T2 の境界（持ち越しを導き、T2 を呼ぶ直前）。終了 T1'' ならここで止める
    const adoptedNow = adopted;
    const boundaryOf = (boundary: StageBoundary, frozen?: FrozenTestSpec): BoundaryMaterials => ({
      boundary,
      table,
      tableSha256,
      semanticCheck: {
        tableSha256: adoptedNow.semantic.tableSha256,
        targets: adoptedNow.semantic.targets,
        judgments: adoptedNow.semantic.judgments,
      },
      judgeAdvice: adoptedNow.advice,
      carryOver: baseCarry,
      ...(frozen === undefined ? {} : { testSpec: frozen }),
    });
    if (crosses("t1-t2")) boundaries.push(boundaryOf("t1-t2"));
    if (stageControl?.range.end === "semantic-check") return stageOutcome(null);

    // ── T2 試験の仕様（除いた一覧と所属で。宣言も名前も見せない）。開始 B1 は凍結した組から入る ────────
    /**
     * 旗 `v12.ids` の T2（束を同時に呼ぶ。Issue #626）。束ごとに、予算・門・締切・時計・単価・effort・timeout を共有した口と、全体の
     * 計量の内側に重ねた束の計量を作り、段の記録を束ごとに 1 つ積む（値はその束の口の計・束の計量・束の開始と終了から組む。
     * 同時に走ると全体の計量と親の口の前後差が混ざるので使わない）
     */
    const runTestSpecBundled = async (
      run: (bundleGateway: (bundle: number) => CallGateway, concurrency: number) => Promise<StageOutcome<TestSpecValue>>,
    ): Promise<TestSpecValue> => {
      const concurrency = input.v12T2Concurrency ?? V12_T2_BUNDLE.concurrency;
      const usageBefore = meter.snapshot;
      // T2 全体の span（束の準備・待ち合わせ・合併・内容の検査を含む。行の外縁とは別。Issue #748）
      const span = requestLog?.openSpan("test-spec", null, input.now() - startedAt);
      const runs: {
        readonly gateway: CallGateway;
        readonly meter: UsageMeter;
        readonly unit: CallRequestUnit | undefined;
        readonly start: number;
        readonly end: () => number;
      }[] = [];
      const bundleGateway = (bundle: number): CallGateway => {
        // 束の計量（T2 は束と全体の 2 つが同じ応答を数える。印を分けて採る。レビュー R1）
        const bundleMeter = new UsageMeter(true);
        // 束の単位（同時に走る束が互いの段の行を指さないよう、全体の単位にはしない。Issue #748）
        const unit = requestLog?.beginBoundUnit();
        const start = input.now();
        // 束の終了＝その束の最後の呼び出しが返った時刻（呼ばなければ開始と同じ）
        let end = start;
        const metered = bundleMeter.wrap(meter.wrap(input.client));
        const timed: LlmClient = {
          callStructured: async <T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> => {
            try {
              return await metered.callStructured<T>(request);
            } finally {
              end = input.now();
            }
          },
          callWithTools: async (request: LlmToolRequest): Promise<LlmToolResponse> => {
            try {
              return await metered.callWithTools(request);
            } finally {
              end = input.now();
            }
          },
        };
        // 束の口も T2 の段の名前で引く（段ごとの effort が無ければ束の口そのもの。Issue #664）
        const bundleGatewayOf = new CallGateway({
          client: timed,
          budget,
          rates: input.rates,
          now: input.now,
          deadline: input.deadline,
          limits,
          effort: input.effort,
          ...(input.callTimeoutMs === undefined ? {} : { callTimeoutMs: input.callTimeoutMs }),
          ...(callGate === undefined ? {} : { gate: callGate }),
          ...(input.stageEfforts === undefined ? {} : { stageEfforts: input.stageEfforts }),
          ...(input.stageModels === undefined ? {} : { stageModels: input.stageModels }),
          ...(input.stageModelRates === undefined ? {} : { stageModelRates: input.stageModelRates }),
          ...(input.stageOutputLimits === undefined ? {} : { stageOutputLimits: input.stageOutputLimits }),
          ...(input.recordMalformedKinds === true ? { recordMalformedKinds: true } : {}),
          ...(requestLog === undefined || unit === undefined ? {} : { observer: requestLog.observer(unit) }),
        }).forStage("test-spec");
        runs[bundle] = { gateway: bundleGatewayOf, meter: bundleMeter, unit, start, end: () => end };
        return bundleGatewayOf;
      };
      /** 束の段の行を束の順に積み、積んだ行の位置を返す（束ごとの単位をその行の位置で閉じる） */
      const settle = (status: StageStatus, failureKind: FailureKind | null): readonly number[] => {
        const indices: number[] = [];
        for (const entry of runs) {
          if (entry === undefined) continue;
          const index = stages.length;
          stageTimes.push({ start: entry.start, end: entry.end() });
          stages.push(makeStageRecord("test-spec", status, entry.end() - entry.start, entry.meter.snapshot, entry.gateway.counts, failureKind));
          requestLog?.finishUnit(entry.unit, index);
          indices.push(index);
        }
        const made = runs.filter((entry): entry is (typeof runs)[number] => entry !== undefined);
        testSpecBundles = {
          bundles: made.length,
          concurrency: Math.min(concurrency, made.length),
          total: { ...usageDelta(usageBefore, meter.snapshot), ...sumCallCounts(made.map((entry) => entry.gateway.counts)) },
        };
        return indices;
      };
      let outcome: StageOutcome<TestSpecValue>;
      try {
        outcome = await run(bundleGateway, concurrency);
      } catch (error) {
        const indices = settle("failed", null);
        requestLog?.failSpan(span, indices);
        throw error;
      }
      if (!outcome.ok) {
        const attribution = attributionOf("test-spec", outcome.failure);
        const indices = settle("failed", attribution.kind);
        requestLog?.failSpan(span, indices);
        throw new RunStop(attribution);
      }
      // T2 の span は、束の準備・合併・内容の検査（`run` の中）を含め、束を記帳する（`settle`）前に閉じる（Issue #748）
      const endedAt = input.now();
      const indices = settle("ok", null);
      requestLog?.closeSpan(span, indices, endedAt - startedAt);
      return outcome.value;
    };
    const runTestSpecStage = async (): Promise<FrozenTestSpec> => {
      const testSpecInput = (): Parameters<typeof runTestSpec>[0] => ({
        plan: input.plan,
        list,
        table,
        carryOver: carry,
        documents: input.documents,
        gateway: gateway.forStage("test-spec"),
        ...(judgeBudget === undefined ? {} : { judge: judgeBudget }),
        onDropped: (dropped) => {
          for (const entry of dropped) droppedTests.push(entry);
        },
        onRejected: rejectionSink("test-spec", 1),
        ...withLedger,
        // 旗 `v12.ids`：台帳の型だけで値が決まる試験をコードが作る（off は渡さない＝今のまま。Issue #595）
        ...(flags.ids ? { ids: true } : {}),
      });
      const value: TestSpecValue = flags.ids
        ? await runTestSpecBundled((bundleGateway, bundleConcurrency) =>
            runTestSpec({ ...testSpecInput(), bundleGateway, bundleConcurrency }),
          )
        : await runStageOk("test-spec", () => runTestSpec(testSpecInput()));
      natureDiscrepancies = toBundleNatureDiscrepancies(value.discrepancies);
      materialStore.testSuite = await acceptSlot(value.suite, lastOkStageIndex("test-spec"));
      testSpecCounts = { tests: value.suite.tests.length, dropped_tests: droppedTests.length, coverage_units: value.coverage.length };
      return value;
    };
    const testSpec: FrozenTestSpec =
      stageControl?.range.start === "write" && resume?.testSpec !== undefined ? resume.testSpec : await runTestSpecStage();
    // 段の走り：T2／B1 の境界（T2' を終え、B1 を始める直前）。終了 T2' ならここで止める
    if (crosses("t2-b1")) boundaries.push(boundaryOf("t2-b1", testSpec));
    if (stageControl?.range.end === "test-spec") return stageOutcome(null);

    // 固定した試験が使う行も残す（持ち越す要件・理由は変わらない。baseCarry と境界の記録は変えない）
    carry = await carryOverStep(() => composeCarryOver(list, table, baseCarry, new Map(), testSpec.suite));

    // ── B1 書く（表の全行・固定した試験）──────────────────────────────────
    // 旗 on で T1'' が受理した要件でない文（`nonRequirements`）は、B1 に渡す要件の一覧から除く（T2・B3'・B6・⑦ と同じく
    // 残る一覧の外。所属 0 行なので表の行は変わらない。Issue #550）。off の一覧は今のまま
    const nonRequirementIds = new Set(ledger === undefined ? [] : (baseCarry.nonRequirements ?? []));
    const writeList: RequirementList =
      nonRequirementIds.size === 0
        ? list
        : { ...list, requirements: list.requirements.filter((requirement) => !nonRequirementIds.has(requirement.id)) };
    /**
     * 旗 `v12.ids` の走りだけ、要る検査の骨組み（その時点の有効な組＝棄却・持ち越しで外した後の組から導く。off は渡さない＝
     * 今の要求。Issue #666）
     */
    const requiredValidationsFor = (suite: TestSuite): { readonly requiredValidations?: readonly RequiredValidation[] } =>
      flags.ids ? { requiredValidations: requiredValidationsOf(table, suite, testSpec.observes) } : {};
    /**
     * 旗 `v12.ids` の走りだけ、その時点の持ち越しと採用した表から「書けないと判断した要件」を導く（Issue #976）。
     * 条件は申告の了承済みでない側と同じ。0 件なら欄を渡さない（今の要求とバイト列で同じ）。初回・作り直し・段の走りの
     * B1 が同じ関数を使う
     */
    const unwritableForWriter = (current: CarryOver): { readonly unwritable?: readonly UnwritableForWriter[] } => {
      if (!flags.ids) return {};
      const found = deriveUnwritableForWriter({
        table,
        documents: input.documents,
        entries: current.entries,
        excludedRowIds: current.excludedRowIds,
        acceptedParts,
      });
      return found.length === 0 ? {} : { unwritable: found };
    };
    // 初回の B1 の時点の有効な組（残る要件の試験。棄却はまだ無い）
    const remainingNow = new Set(carry.remainingRequirementIds);
    const written = await runStageOk("write", () =>
      runWriteV11a({
        list: writeList,
        table,
        suite: testSpec.suite,
        observes: testSpec.observes,
        documents: input.documents,
        gateway: gateway.forStage("write"),
        ...withLedger,
        ...requiredValidationsFor({ tests: testSpec.suite.tests.filter((test) => remainingNow.has(test.target.requirementId)) }),
        ...unwritableForWriter(carry),
      }),
    );

    // ── 版の輪の状態 ─────────────────────────────────────────────────
    const withoutOverturned = (): TestSuite => ({
      ...(testSpec.suite.classifications === undefined ? {} : { classifications: testSpec.suite.classifications }),
      tests: testSpec.suite.tests.filter((test) => !overturned.some((entry) => entry.testId === test.id)),
    });
    let pruned: PrunedForCarryOver = await carryOverStep(() => pruneForCarryOver(list, table, carry, withoutOverturned()));
    // 評価口は T2 で固定した観測する性質の写像を閉包で持つ（作り直すときも同じ写像。Issue #526）
    let evaluator: V11aEvaluator = createV11aEvaluator({
      table,
      excludedRowIds: carry.excludedRowIds,
      observes: testSpec.observes,
      ...withLedger,
      ...withReach,
      ...(flags.ids ? { ids: true } : {}),
    });
    /** いまの評価の文脈（棄却で外した後の組・持ち越しを除いた一覧と所属） */
    const contextNow = (): EvaluationContext => ({
      list: pruned.list,
      suite: pruned.suite ?? { tests: [] },
      correspondences: correspondenceFromTable(pruned.table),
      ownership: pruned.conversion.ownership,
    });
    /** 持ち越しか棄却が変わったら、除く範囲・文脈・評価口を作り直す。全件持ち越しなら止める（D15） */
    const refreshCarry = async (): Promise<void> => {
      carry = await carryOverStep(() => composeCarryOver(list, table, baseCarry, addedCarry, withoutOverturned()));
      if (carry.allCarried) stopAtCarryOver(allCarriedProblemOf(carry));
      pruned = await carryOverStep(() => pruneForCarryOver(list, table, carry, withoutOverturned()));
      evaluator = createV11aEvaluator({
        table,
        excludedRowIds: carry.excludedRowIds,
        observes: testSpec.observes,
        ...withLedger,
        ...withReach,
        ...(flags.ids ? { ids: true } : {}),
      });
    };
    const addCarry = (requirementId: string, reason: CarryOverReason): void => {
      const listed = addedCarry.get(requirementId) ?? [];
      if (!listed.some((entry) => entry.origin === reason.origin && entry.reason === reason.reason)) listed.push(reason);
      addedCarry.set(requirementId, listed);
    };
    const isCarried = (requirementId: string): boolean =>
      carry.entries.some((entry) => entry.requirementId === requirementId);

    let declChecksUsed = 0;
    let declExhausted = 0;
    const declVersions: DeclCheckVersionRecord[] = [];
    const coverageChecks: CoverageCheckRecord[] = [];
    const checkedDeclarationSha256s: string[] = [];

    /**
     * ある版に ④ → B3 → B3'（点検を 1 消費）→ B4 を流す。`deferUnmarked` が真なら（旗 `v12.search-repair`）、B3' の unmarked を
     * 持ち越しへ入れず、版の状態に残す（B4 は確定した文脈で流す。Issue #551）
     */
    const evaluateVersion = async (declaration: Declaration, deferUnmarked = false): Promise<VersionState> => {
      const staticCheck = await runStage("static-check", () => runStaticCheck(declaration));
      const declarationSha256 = await sha256Hex(declaration.source);
      if (!checkedDeclarationSha256s.includes(declarationSha256)) checkedDeclarationSha256s.push(declarationSha256);
      recordDeclaration(declaration, declarationSha256, staticCheck);
      const row = evaluationRow(declarationSha256, staticCheck);
      if (!staticCheck.passed || staticCheck.app === null) {
        return {
          report: {
            declaration,
            declarationSha256,
            staticCheck,
            correspondence: null,
            testRun: null,
            routes: [],
            defectMisses: [],
            redoMisses: [],
          },
          decl: { ran: false, reason: "static-check" },
          rejections: [],
          unmarked: [],
        };
      }
      const app = staticCheck.app;
      const named = await runStage("name-check", async () => evaluator.nameCheck(app, contextNow()));
      const correspondence = { entries: named.entries, misses: named.misses };
      row.correspondence_misses = named.misses.length;

      let decl: DeclState = { ran: false, reason: "name-check" };
      let rejections: readonly DeclarationRejection[] = [];
      let unmarked: readonly string[] = [];
      if (named.misses.length === 0) {
        if (declChecksUsed >= limits.declChecks) {
          // 点検が尽きた版（通常は B5 の前に止めるので来ない）。受理を作らず、点検していない版として扱う
          decl = { ran: false, reason: "exhausted" };
          declExhausted += 1;
        } else {
          declChecksUsed += 1;
          const context = contextNow();
          const targets = context.list.requirements.map((requirement) => requirement.id);
          // 追加の要素の一覧は A1 の関数 1 つが正本（B3' の段も同じ関数・同じ入力で作る。D4）
          const extraElements = extraElementsOf(app, table);
          // 旗 `v12.ids` の走りだけ、その版の時点の有効な組（棄却・持ち越しを外した後の組）から要件ごとの結び付いた検査を
          // 導き、B1・直す段に渡す骨組みと同じ関数・同じ組で渡す（Issue #795）。ids off は欄を渡さない＝今の要求のまま
          const linkedValidations = flags.ids
            ? linkedValidationsByRequirement(
                context.suite,
                requiredValidationsOf(table, context.suite, testSpec.observes),
                targets,
                table,
                app,
              )
            : undefined;
          const output = await runStageOk("decl-check", async (): Promise<StageOutcome<DeclCheckOutput>> => {
            const checked = await runDeclCheck({
              plan: input.plan,
              list: context.list,
              table,
              declaration,
              app,
              documents: input.documents,
              gateway: gateway.forStage("decl-check"),
              ...(linkedValidations === undefined ? {} : { linkedValidations }),
            });
            if (!checked.ok) return checked;
            const problems: Problem[] = [];
            if (checked.value.declarationSha256 !== declarationSha256) {
              problems.push({ field: "declarationSha256", message: "宣言の意味の点検の結果が、点検した宣言の SHA-256 と合わない" });
            }
            const verdictsKnown = checked.value.judgments.every((judgment: DeclJudgment) =>
              ["accept", "reject", "unmarked"].includes(judgment.verdict),
            );
            if (!coversExactly(checked.value.judgments, targets) || !verdictsKnown) {
              problems.push({ field: "judgments", message: "宣言の意味の点検の判定が、対象の要件にちょうど 1 つずつでない" });
            }
            return problems.length > 0 ? { ok: false, failure: { kind: "malformed", attempts: 1, problems } } : checked;
          });
          decl = { ran: true, output };
          declVersions.push({
            declarationSha256,
            targets: output.targets,
            judgments: output.judgments,
            marks: [...markRows(app, table).values()],
            extraElements,
            remainingChecks: limits.declChecks - declChecksUsed,
          });
          rejections = output.judgments.flatMap((judgment) =>
            judgment.verdict === "reject"
              ? [{ requirementId: judgment.requirementId, kind: judgment.kind, quote: judgment.quote }]
              : [],
          );
          // 文脈（該当箇所・参照先）を引き当てられない要件は受理せず持ち越す（旗 `v12.search-repair` は候補の内に置く）
          if (deferUnmarked) {
            unmarked = output.unmarked;
          } else if (output.unmarked.length > 0) {
            for (const requirementId of output.unmarked) addCarry(requirementId, { origin: "decl-check", reason: "unmarked" });
            await refreshCarry();
          }
        }
      }

      const context = contextNow();
      const testRun = await runStage("run-tests", async () => evaluator.runTests(app, context, correspondence));
      row.test_mismatches = testRun.mismatches.length;
      row.test_unresolved = testRun.unresolved.length;
      row.routes = countRoutes(testRun.routes);
      return {
        report: {
          declaration,
          declarationSha256,
          staticCheck,
          correspondence,
          testRun,
          routes: testRun.routes,
          defectMisses: [],
          redoMisses: [],
        },
        decl,
        rejections,
        unmarked,
      };
    };

    const isSettled = (state: VersionState): boolean =>
      state.report.staticCheck.passed &&
      state.report.correspondence !== null &&
      state.report.correspondence.misses.length === 0 &&
      state.decl.ran &&
      state.rejections.length === 0 &&
      state.report.testRun !== null &&
      state.report.testRun.mismatches.length === 0 &&
      state.report.testRun.unresolved.length === 0 &&
      unresolved.length === 0;

    let limitReached = false;
    let stopReason: StopReason = "completed";
    /** 往復（B5）の数（段の走りの検証の数に写す。Issue #687） */
    let roundTrips = 0;
    let stagnant = false;
    /** 最終の版（⑦ の材料・納品物の宣言） */
    let final: VersionState;
    /** 停滞で止めたとき、残った不一致を未解決に数える版 */
    let stalledFrom: VersionState;
    /** 探索の記録（旗 `v12.search-repair` が on の走りだけ） */
    let searchRecord: SearchRepairRecord | undefined;

    if (!flags.searchRepair) {
      let current = await evaluateVersion({ source: written.declaration });
      let lastPassed: VersionState | null = current.report.staticCheck.passed ? current : null;
      let rounds = 0;
      const history: string[] = [v11aFailureSignature(current.report, current.rejections)];

      // B5（⑥）→ 流し直し（④・B3・B3'・B4）→ B5'（⑥'）→ B6 を、上限まで回す
      while (!isSettled(current)) {
        // 停滞：同じ落ち（v1 の署名＋B3' の拒否の要件 ID と種類）が続いたら、それ以上直さない
        if (isStagnant(history, limits.stagnationRepeats)) {
          stagnant = true;
          stopReason = "stagnation";
          break;
        }
        // B5 を回す前に残りの点検を確かめる。0 なら次の版を作らず止める（D16。今の版の拒否・不一致は未解決）
        if (declChecksUsed >= limits.declChecks) {
          declExhausted += 1;
          limitReached = true;
          stopReason = "limit";
          break;
        }
        if (rounds >= limits.repairRoundTrips) {
          limitReached = true;
          stopReason = "limit";
          break;
        }
        rounds += 1;
        roundTrips = rounds;
        const context = contextNow();
        const step = await runStageOk("repair", () =>
          runRepairStep({
            source: input.source,
            list: context.list,
            suite: context.suite,
            current: current.report,
            correspondences: current.report.correspondence?.entries ?? [],
            ...(context.ownership === undefined ? {} : { ownership: context.ownership }),
            documents: input.documents,
            gateway: gateway.forStage("repair"),
            // 道具と版の再検査は、評価口から v1.1α の結び付けと B3 を使う（その時点の文脈で。D11）
            evaluate: evaluator.evaluate,
            ...(current.rejections.length === 0 ? {} : { declRejections: current.rejections }),
            ...repairStepIds(),
            ...requiredValidationsFor(context.suite),
          }),
        );
        for (const dispute of step.disputes) disputes.push(dispute);
        for (const item of step.rejected) rejected.push(item);
        if (step.disputes.length > 0) {
          const overturnedBefore = overturned.length;
          const arbitration = await runStageOk("arbitration", () =>
            runArbitration({
              source: input.source,
              list: context.list,
              suite: context.suite,
              declaration: step.declaration,
              disputes: step.disputes,
              documents: input.documents,
              gateway,
              plan: input.plan,
            }),
          );
          collectArbitration(arbitration, upheld, overturned, unresolved);
          // 確定した仕様そのものと食い違う主張があれば、裁定せず Plan に戻して止める（v1 と同じ）
          if (arbitration.returnToPlan !== undefined && arbitration.returnToPlan.length > 0) {
            returnToPlan = true;
            for (const testId of arbitration.returnToPlan) if (!returnedToPlan.includes(testId)) returnedToPlan.push(testId);
            stopReason = "unresolved";
            break;
          }
          // B6：棄却のたびに、保存した全単位を残った組に掛け直し、単位を失った要件を持ち越す
          if (overturned.length > overturnedBefore) {
            const losses = await runStage("coverage", async () =>
              lostCoverage(testSpec.coverage, {
                suite: withoutOverturned(),
                observes: testSpec.observes,
                natures: testSpec.natures,
              }),
            );
            coverageChecks.push({ overturnedTestIds: overturned.map((entry) => entry.testId), losses });
            for (const loss of losses) addCarry(loss.requirementId, { origin: "coverage", reason: "lost-coverage-units" });
            await refreshCarry();
          }
        }
        const next = await evaluateVersion(step.declaration);
        current = next;
        if (current.report.staticCheck.passed) lastPassed = current;
        history.push(v11aFailureSignature(current.report, current.rejections));
      }
      final = lastPassed ?? current;
      stalledFrom = current;
    } else {
      // ── 探索型の直し（旗 `v12.search-repair`。Issue #551）─────────────────────────
      const versions: SearchVersionRecord[] = [];
      const recounts: SearchRecountRecord[] = [];
      const roundRecords: SearchRoundRecord[] = [];
      const carriedIds = (): ReadonlySet<string> => new Set(carry.entries.map((entry) => entry.requirementId));
      const requirementOfTest = (testId: string): string | null =>
        testSpec.suite.tests.find((test) => test.id === testId)?.target.requirementId ?? null;
      const factsOf = (state: VersionState): VersionFacts => ({
        declarationSha256: state.report.declarationSha256,
        staticCheckPassed: state.report.staticCheck.passed,
        correspondenceMisses: state.report.correspondence?.misses.length ?? 0,
        decl: state.decl.ran
          ? { ran: true, rejections: state.rejections.length, unmarked: state.unmarked.length }
          : { ran: false, reason: state.decl.reason },
        testMismatches: state.report.testRun?.mismatches.length ?? 0,
        testUnresolved: state.report.testRun?.unresolved.length ?? 0,
      });
      const violationsOf = (state: VersionState) => countViolations(factsOf(state));
      /** 版に残った失敗（作り直しに渡す名前付きの失敗と、段の走りの出来事の列の失敗の集合の指紋の材料） */
      const failureSourceOf = (state: VersionState) => ({
        staticCheckPassed: state.report.staticCheck.passed,
        correspondenceMisses: state.report.correspondence?.misses ?? [],
        rejections: state.rejections,
        unmarked: state.unmarked,
        mismatches: state.report.testRun?.mismatches ?? [],
        unresolved: state.report.testRun?.unresolved ?? [],
        requirementOfTest,
      });
      /** 段の走りの出来事の列の失敗の集合の指紋（Issue #746） */
      const fingerprintOf = (state: VersionState): Promise<string> => failureSetSha256(namedFailuresOf(failureSourceOf(state)));
      /**
       * 候補を評価に入れる（④ → B3 → B3' → B4。旗 ids・search-repair の段の走りは、入るときに版の出来事を始め、評価が終われば
       * 違反の数・指紋・評価の時間を入れる。途中で止まれば未決のまま残る。Issue #746）
       */
      const evaluateCandidate = async (
        declaration: Declaration,
        made: { readonly origin: SearchVersionOrigin; readonly round: number; readonly parentSeq: number | null; readonly makeRow: number },
      ): Promise<{ readonly state: VersionState; readonly event: Mutable<SearchVersionEvent> | undefined }> => {
        if (searchLogOn && searchLog === undefined) {
          searchLog = { events: [], bestSeq: null, rewritten: false, stopReason: null, openEvaluate: null, openRecount: null, openRound: null };
        }
        const log = searchLog;
        if (log === undefined) return { state: await evaluateVersion(declaration, true), event: undefined };
        const makeRows: StageRowSpan | null = made.makeRow < 0 ? null : { first: made.makeRow, last: made.makeRow };
        const event: Mutable<SearchVersionEvent> = {
          kind: "version",
          seq: log.events.length,
          origin: made.origin,
          round: made.round,
          declarationSha256: await sha256Hex(declaration.source),
          parentSeq: made.parentSeq,
          comparedSeq: null,
          violations: null,
          failureSetSha256: null,
          adoption: "pending",
          discarded: null,
          makeMs: spanMs(makeRows),
          evaluateMs: null,
          makeRows,
          evaluateRows: null,
        };
        log.events.push(event);
        if (made.origin === "repair" && log.openRound !== null) log.openRound.event.result = { kind: "version", versionSeq: event.seq };
        log.openEvaluate = { event, first: stages.length };
        const state = await evaluateVersion(declaration, true);
        event.evaluateRows = rowsFrom(log.openEvaluate.first);
        event.evaluateMs = spanMs(event.evaluateRows);
        log.openEvaluate = null;
        event.violations = violationsOf(state);
        event.failureSetSha256 = await fingerprintOf(state);
        return { state, event };
      };
      /** 段の走りの出来事の列に数え直しの出来事を始める（列が無ければ何もしない。Issue #746） */
      const beginRecount = (state: VersionState, cause: SearchRecountRecord["cause"]): Mutable<SearchRecountEvent> | undefined => {
        const log = searchLog;
        if (log === undefined) return undefined;
        const event: Mutable<SearchRecountEvent> = {
          kind: "recount",
          seq: log.events.length,
          cause,
          declarationSha256: state.report.declarationSha256,
          beforeSeq: log.bestSeq,
          violations: null,
          failureSetSha256: null,
          rows: null,
        };
        log.events.push(event);
        log.openRecount = { event, first: stages.length };
        return event;
      };
      /** 一番良い版の違反の数を、確定した文脈でコードの検査（B3・B4）だけで数え直す（判定・点検を呼ばない） */
      const recount = async (
        state: VersionState,
        cause: SearchRecountRecord["cause"],
        begun?: Mutable<SearchRecountEvent>,
      ): Promise<VersionState> => {
        const event = begun ?? beginRecount(state, cause);
        // 静的チェックの結果は、宣言のバイト列が同じときだけ引き継ぐ（違えば流し直す）
        const checked = await staticCheckForRecount(state.report, (declaration) =>
          runStage("static-check", async () => runStaticCheck(declaration)),
        );
        const app = checked.staticCheck.app;
        let next: VersionState = checked.rerun
          ? {
              report: {
                ...state.report,
                declarationSha256: checked.declarationSha256,
                staticCheck: checked.staticCheck,
                correspondence: null,
                testRun: null,
                routes: [],
              },
              decl: { ran: false, reason: "static-check" },
              rejections: [],
              unmarked: [],
            }
          : state;
        if (checked.staticCheck.passed && app !== null) {
          const context = contextNow();
          const named = await runStage("name-check", async () => evaluator.nameCheck(app, context));
          const correspondence = { entries: named.entries, misses: named.misses };
          const testRun = await runStage("run-tests", async () => evaluator.runTests(app, context, correspondence));
          const carried = carriedIds();
          next = {
            report: { ...next.report, correspondence, testRun, routes: testRun.routes },
            // 流し直した版は B3' を流していない（不明。fail-closed）
            decl: checked.rerun ? { ran: false, reason: "name-check" } : state.decl,
            // B3' の拒否は、持ち越しになった要件の分を除いて引き継ぐ（呼び出しを足さない）
            rejections: checked.rerun ? [] : state.rejections.filter((rejection) => !carried.has(rejection.requirementId)),
            unmarked: checked.rerun ? [] : state.unmarked.filter((requirementId) => !carried.has(requirementId)),
          };
        }
        recounts.push({ cause, declarationSha256: next.report.declarationSha256, violations: violationsOf(next) });
        if (event !== undefined && searchLog !== undefined && searchLog.openRecount !== null) {
          event.rows = rowsFrom(searchLog.openRecount.first);
          searchLog.openRecount = null;
          event.declarationSha256 = next.report.declarationSha256;
          event.violations = violationsOf(next);
          event.failureSetSha256 = await fingerprintOf(next);
          searchLog.bestSeq = event.seq;
        }
        return next;
      };
      /** 候補を採る：候補の内の unmarked を確定へ移し、文脈が変われば一番良い版を数え直す */
      const commit = async (state: VersionState): Promise<VersionState> => {
        searchBestSha256 = state.report.declarationSha256;
        if (state.unmarked.length === 0) return state;
        // 段の走りの出来事の列は、持ち越しの更新から数え直しの出来事に含める（持ち越しの更新で止まれば数え直しが未決のまま残る）
        const event = beginRecount(state, "adopted");
        for (const requirementId of state.unmarked) addCarry(requirementId, { origin: "decl-check", reason: "unmarked" });
        await refreshCarry();
        return recount(state, "adopted", event);
      };
      const recordVersion = (
        origin: SearchVersionOrigin,
        state: VersionState,
        adopted: boolean,
        event: Mutable<SearchVersionEvent> | undefined,
      ): void => {
        versions.push({
          origin,
          declarationSha256: state.report.declarationSha256,
          violations: violationsOf(state),
          adopted,
          discarded: adopted ? null : { unmarked: [...state.unmarked], rejections: state.rejections.length },
        });
        if (event === undefined || searchLog === undefined) return;
        // 比べた一番良い状態（write は比べる相手が無いので null。採ったときの一番良い状態の更新より前に読む）
        event.comparedSeq = origin === "write" ? null : searchLog.bestSeq;
        event.adoption = adopted ? "adopted" : "not-adopted";
        // B3' を流していない版（静的チェック・名前の照合の落ち・点検の枯渇）の件数は未実施なので 0 にせず null にする
        event.discarded = adopted || !state.decl.ran ? null : { unmarked: state.unmarked.length, rejections: state.rejections.length };
        if (adopted) searchLog.bestSeq = event.seq;
      };

      // B1 の版は比べる相手が無いので一番良い版になる（その unmarked も確定へ移す）
      const first = await evaluateCandidate(
        { source: written.declaration },
        { origin: "write", round: 0, parentSeq: null, makeRow: lastOkStageIndex("write") },
      );
      recordVersion("write", first.state, true, first.event);
      let best = await commit(first.state);
      let rounds = 0;
      let rewritesUsed = 0;
      let notAdopted = 0;
      let rewritten = false;
      /** 候補を一番良い版と同じ確定の文脈の数で比べ、厳密に良ければ採る。採れなければ捨てる（状態は確定へ移さない） */
      const consider = async (
        origin: SearchVersionOrigin,
        evaluated: { readonly state: VersionState; readonly event: Mutable<SearchVersionEvent> | undefined },
      ): Promise<void> => {
        const candidate = evaluated.state;
        const adopted = isStrictlyBetter(violationsOf(candidate), violationsOf(best));
        recordVersion(origin, candidate, adopted, evaluated.event);
        notAdopted = notAdoptedAfter(notAdopted, adopted);
        if (adopted) best = await commit(candidate);
      };
      /** 段の走りの出来事の列の、今の一番良い状態の `seq`（列が無ければ null） */
      const bestSeqNow = (): number | null => searchLog?.bestSeq ?? null;
      /**
       * 修復の 2 つの入口へ渡す、一番良い版の失敗の診断（旗 `v12.ids` と探索がともに on の走りだけ。Issue #761）。**往復ごとに、
       * その時点の一番良い版から作り直す**（宣言の SHA だけで使い回さない。捨てた候補・前の版の失敗を混ぜない）。要らなければ
       * 欄を足さない（ids off の要求は今のまま）
       */
      const repairDiagnosticFor = (state: VersionState, suite: TestSuite): { readonly diagnostic?: RepairDiagnostic } =>
        flags.ids
          ? {
              diagnostic: buildRepairDiagnostic({
                table,
                suite,
                observes: testSpec.observes,
                mismatches: state.report.testRun?.mismatches ?? [],
                unresolved: state.report.testRun?.unresolved ?? [],
                correspondenceMisses: state.report.correspondence?.misses ?? [],
                rejections: state.rejections,
                routes: state.report.routes,
                ...(state.report.testRun?.structural === undefined ? {} : { structural: state.report.testRun.structural }),
              }),
            }
          : {};

      while (!isSettled(best)) {
        if (searchLog !== undefined) closeSearchRound(searchLog, false);
        const action = stagnationAction(notAdopted, rewritesUsed, {
          stagnationRepeats: limits.stagnationRepeats,
          rewrites: SEARCH_REPAIR_BUDGET.rewrites,
        });
        // 作り直しを使い切ったあとの停滞は止める（B1 を呼ばない）
        if (action === "stop") {
          stagnant = true;
          stopReason = "stagnation";
          break;
        }
        // 次の版を作る前に残りの点検を確かめる（D16。今までどおり）
        if (declChecksUsed >= limits.declChecks) {
          declExhausted += 1;
          limitReached = true;
          stopReason = "limit";
          break;
        }
        if (action === "rewrite") {
          // 空の文脈で B1 をもう 1 回（データは最初の B1 と同じ入力と、一番良い版に残った名前付きの失敗の一覧だけ）
          rewritesUsed += 1;
          notAdopted = 0;
          rewritten = true;
          if (searchLog !== undefined) searchLog.rewritten = true;
          const rewriteParent = bestSeqNow();
          const failures = namedFailuresOf(failureSourceOf(best));
          const rewrite = await runStageOk("write", () =>
            runWriteV11a({
              list: writeList,
              table,
              suite: testSpec.suite,
              observes: testSpec.observes,
              documents: input.documents,
              gateway: gateway.forStage("write"),
              ...withLedger,
              rewrite: { failures },
              ...requiredValidationsFor(contextNow().suite),
              ...unwritableForWriter(carry),
            }),
          );
          await consider(
            "rewrite",
            await evaluateCandidate(
              { source: rewrite.declaration },
              { origin: "rewrite", round: rounds, parentSeq: rewriteParent, makeRow: stages.length - 1 },
            ),
          );
          continue;
        }
        if (rounds >= Math.min(limits.repairRoundTrips, SEARCH_REPAIR_BUDGET.repairRoundTrips)) {
          limitReached = true;
          stopReason = "limit";
          break;
        }
        rounds += 1;
        roundTrips = rounds;
        const context = contextNow();
        /** 主張を B5' へ渡し、棄却なら B6（今までどおり）。確定した仕様と食い違えば Plan に戻して止める（真を返す） */
        const arbitrate = async (stepDisputes: readonly Dispute[], declaration: Declaration): Promise<boolean> => {
          if (stepDisputes.length === 0) return false;
          const overturnedBefore = overturned.length;
          const arbitration = await runStageOk("arbitration", () =>
            runArbitration({
              source: input.source,
              list: context.list,
              suite: context.suite,
              declaration,
              disputes: stepDisputes,
              documents: input.documents,
              gateway,
              plan: input.plan,
            }),
          );
          collectArbitration(arbitration, upheld, overturned, unresolved);
          if (arbitration.returnToPlan !== undefined && arbitration.returnToPlan.length > 0) {
            returnToPlan = true;
            for (const testId of arbitration.returnToPlan) if (!returnedToPlan.includes(testId)) returnedToPlan.push(testId);
            stopReason = "unresolved";
            if (searchLog?.openRound != null) searchLog.openRound.event.result = { kind: "return-to-plan" };
            return true;
          }
          // B5' の棄却と B6 の網羅の持ち越しは今までどおり（候補の採否に依らず確定）。文脈が変われば一番良い版を数え直す
          if (overturned.length > overturnedBefore) {
            const losses = await runStage("coverage", async () =>
              lostCoverage(testSpec.coverage, {
                suite: withoutOverturned(),
                observes: testSpec.observes,
                natures: testSpec.natures,
              }),
            );
            coverageChecks.push({ overturnedTestIds: overturned.map((entry) => entry.testId), losses });
            for (const loss of losses) addCarry(loss.requirementId, { origin: "coverage", reason: "lost-coverage-units" });
            await refreshCarry();
            best = await recount(best, "coverage");
          }
          return false;
        };
        // 一番良い版の失敗を宣言の要素の場所に写す（手 4b。Issue #553）。全部写せれば欄だけの直し、場所なしが 1 件でもあれば手 4a の直す手
        const located = locateFailures({
          source: best.report.declaration.source,
          table,
          suite: context.suite,
          staticCheckPassed: best.report.staticCheck.passed,
          diagnostics: best.report.staticCheck.diagnostics,
          correspondenceMisses: best.report.correspondence?.misses ?? [],
          rejections: best.rejections,
          unmarked: best.unmarked,
          mismatches: best.report.testRun?.mismatches ?? [],
          unresolved: best.report.testRun?.unresolved ?? [],
          // 旗 `v12.ids` の走りだけ、観測する性質の写像と、この文脈の組から導いた要る検査の骨組み（追加の場所を作る。Issue #667）
          ...(flags.ids
            ? { ids: { observes: testSpec.observes, requiredValidations: requiredValidationsOf(table, context.suite, testSpec.observes) } }
            : {}),
        });
        /** 往復の記録の追加の場所の数（旗 `v12.ids` の走りだけ欄を持つ。Issue #667） */
        const additionsField = located.additions === undefined ? {} : { additions: located.additions.length };
        // 段の走りの出来事の列に往復の出来事を始める（候補の親はこの時点の一番良い状態。Issue #746）
        const roundParent = bestSeqNow();
        if (searchLog !== undefined) {
          const fields = canRepairFields(located);
          const event: Mutable<SearchRoundEvent> = {
            kind: "round",
            seq: searchLog.events.length,
            round: rounds,
            hand: fields ? "field-repair" : "repair",
            locations: located.locations.length,
            unlocated: fields ? 0 : located.unlocated.length,
            additions: located.additions?.length ?? 0,
            result: { kind: "pending" },
            durationMs: null,
            rows: null,
          };
          searchLog.events.push(event);
          searchLog.openRound = { event, first: stages.length, requestDone: false };
        }
        /** 修復の要求が返ったことを往復の出来事に入れ、作る段の行の添字を返す */
        const requestReturned = (): number => {
          if (searchLog?.openRound != null) searchLog.openRound.requestDone = true;
          return stages.length - 1;
        };
        if (canRepairFields(located)) {
          const answer = await runStageOk("repair", () =>
            runFieldRepair({
              source: input.source,
              list: context.list,
              suite: context.suite,
              declaration: best.report.declaration.source,
              failures: located,
              takenNames: table.rows.map((row) => row.name),
              ...repairDiagnosticFor(best, context.suite),
              documents: input.documents,
              gateway: gateway.forStage("repair"),
            }),
          );
          const fieldRow = requestReturned();
          for (const dispute of answer.disputes) disputes.push(dispute);
          for (const item of answer.rejected) rejected.push(item);
          const merged = mergeReplacements(best.report.declaration.source, answer.replacements, located.spans, located.additions);
          roundRecords.push({
            hand: "field-repair",
            locations: located.locations.length,
            unlocated: 0,
            refused: merged.ok ? null : merged.refusal,
            ...additionsField,
          });
          if (!merged.ok && searchLog?.openRound != null) {
            searchLog.openRound.event.result = { kind: "refused", refusal: mergeRefusalClassOf(merged.refusal) };
          }
          if (await arbitrate(answer.disputes, merged.ok ? { source: merged.source } : best.report.declaration)) break;
          if (merged.ok) {
            await consider(
              "repair",
              await evaluateCandidate({ source: merged.source }, { origin: "repair", round: rounds, parentSeq: roundParent, makeRow: fieldRow }),
            );
          } else {
            // 断ったマージは採れない版に数える（版を作らない）
            notAdopted = notAdoptedAfter(notAdopted, false);
          }
          continue;
        }
        roundRecords.push({
          hand: "repair",
          locations: located.locations.length,
          unlocated: located.unlocated.length,
          refused: null,
          ...additionsField,
        });
        // 直す段の入力の宣言・結果・B3' の拒否は一番良い版のもの
        const step = await runStageOk("repair", () =>
          runRepairStep({
            source: input.source,
            list: context.list,
            suite: context.suite,
            current: best.report,
            correspondences: best.report.correspondence?.entries ?? [],
            ...(context.ownership === undefined ? {} : { ownership: context.ownership }),
            documents: input.documents,
            gateway: gateway.forStage("repair"),
            evaluate: evaluator.evaluate,
            ...(best.rejections.length === 0 ? {} : { declRejections: best.rejections }),
            ...repairStepIds(),
            // 旗 v12.ids の探索 on の全文の直しだけ、最後の答えの枠を取っておく（Issue #768）。欄だけの直し・
            // 探索 off の全文の直し・ids off の走りは今のまま
            ...(flags.ids ? { reserveFinalAnswer: true } : {}),
            ...requiredValidationsFor(context.suite),
          }),
        );
        const repairRow = requestReturned();
        for (const dispute of step.disputes) disputes.push(dispute);
        for (const item of step.rejected) rejected.push(item);
        if (await arbitrate(step.disputes, step.declaration)) break;
        await consider(
          "repair",
          await evaluateCandidate(step.declaration, { origin: "repair", round: rounds, parentSeq: roundParent, makeRow: repairRow }),
        );
      }
      // 段の走りの出来事の列：最後の往復を ⑦ の段の行の前で閉じ、止めた理由を入れる（Issue #746）
      if (searchLog !== undefined) {
        closeSearchRound(searchLog, false);
        searchLog.stopReason = stopReason;
      }
      final = best;
      stalledFrom = best;
      searchRecord = { versions, recounts, bestDeclarationSha256: best.report.declarationSha256, rewritten, rounds: roundRecords };
    }

    // 停滞で止めたら、残った不一致を未解決に数える（v1 と同じ）
    if (stagnant) {
      for (const route of stalledFrom.report.routes) if (!unresolved.includes(route.testId)) unresolved.push(route.testId);
    }
    const stalledCorrespondenceMisses = stagnant ? (final.report.correspondence?.misses.length ?? 0) : 0;

    // 決着しないまま止めたとき：最終版の B3' の拒否は持ち越し（未解決）。B3 を通ったのに点検していない最終版は、
    // 残る要件を全部持ち越す（点検が尽きれば止めて持ち越し。§1 の流れ図）
    if (!isSettled(final)) {
      const final3Passed = final.report.correspondence !== null && final.report.correspondence.misses.length === 0;
      if (final.decl.ran) {
        for (const rejection of final.rejections) {
          if (!isCarried(rejection.requirementId)) addCarry(rejection.requirementId, { origin: "decl-check", reason: rejection.kind });
        }
      } else if (final3Passed && final.decl.reason === "exhausted") {
        for (const requirementId of carry.remainingRequirementIds) {
          addCarry(requirementId, { origin: "decl-check", reason: "unchecked" });
        }
      }
      if (addedCarry.size > 0) await refreshCarry();
    }

    // ⑦ 終わりの判定（v1 と同じコード）。持ち越しは `carriedOver.testSuite` に載せて未解決に数える。
    // 計画で了承して除いた部分だけを根拠にした持ち越し（了承済みの要件）は未解決に数えず、v1 の契約（acceptedUnwritable）で
    // full の妨げから外す（Issue #841。`decideOutcome` は変えない）
    const unresolvedConstraintIds = new Map<string, readonly string[]>();
    for (const entry of table.verification) {
      if (entry.kind === "unresolved") unresolvedConstraintIds.set(entry.requirementId, entry.constraintIds);
    }
    // 申告（#807）と了承済みの持ち越し（#841）は旗 `v12.ids` の走りだけで導く。off・v1.1a は申告 0 件・
    // 了承済み 0 件で base と同じ材料にする（Issue #844）
    const acceptedCarried = flags.ids
      ? acceptedCarryOverIds({
          entries: carry.entries,
          unresolvedConstraintIds,
          basis: acceptedParts.basis,
          documentConstraintIds: constraintIdsIn(input.documents),
          observationIds: new Set((ledger?.unsupportedObservations ?? []).map((entry) => normalizeConstraintId(entry.id))),
        })
      : [];
    const acceptedCarriedSet = new Set(acceptedCarried);
    const carriedIds = carry.entries.map((entry) => entry.requirementId);
    const unresolvedCarriedIds = carriedIds.filter((id) => !acceptedCarriedSet.has(id));
    // 書けない要件の申告（根拠が文書の制約 ID だけの name-table の持ち越しと、了承済みの持ち越し。Issue #807・#847）。
    // 段の走りも同じ材料を使う
    const claims = flags.ids
      ? deriveUnwritableClaims({
          list,
          table,
          documents: input.documents,
          entries: carry.entries,
          acceptedParts,
          acceptedCarried,
        })
      : [];
    const materials: JudgeMaterials = {
      staticCheckPassed: final.report.staticCheck.passed,
      correspondenceMisses: final.report.correspondence === null ? 1 : final.report.correspondence.misses.length,
      testMismatches: final.report.testRun === null ? 1 : final.report.testRun.mismatches.length,
      testUnresolved: countUnresolvedTests(unresolved, final.report.testRun) + stalledCorrespondenceMisses,
      // 申告の数（了承済みの申告を含む）と、そのうちの了承済みの数。2 つの集合は重ならず、数は base と同じ（Issue #847）
      unwritableRequirements: claims.length,
      acceptedUnwritable: acceptedCarried.length,
      limitReached,
      carriedOver: { reverseCheck: [], testSuite: unresolvedCarriedIds },
    };
    const outcome = await runStage("judge", async () => decideOutcome(toStageResults(materials)));
    /** B3' の件数（枯渇・形・拒否）。一気通貫の検証の記録と段の走りの検証の数が同じ数え方 */
    const declCheckCounts = () => ({
      exhausted: declExhausted,
      malformed: stages.filter((record) => record.stage === "decl-check").reduce((sum, record) => sum + record.retries.shape, 0),
      rejected: declVersions.reduce(
        (sum, version) => sum + version.judgments.filter((judgment) => judgment.verdict === "reject").length,
        0,
      ),
    });
    // 段の走り：⑦ の判定を別の名前で返し、納品物（⑧）を組まない。判定した宣言（最終版）と検証の数を足す（B3・C7・未解決は最終版の
    // 実測。最終版が静的チェックに落ちて流していなければ null と理由で、⑦ の材料の代替の 1 を写さない。Issue #687）
    if (stageControl !== undefined) {
      const ran = final.report.testRun !== null && final.report.correspondence !== null;
      return stageOutcome(null, {
        judgeVerdict: outcome.verdict,
        finalCarryOver: carry.entries,
        declaration: {
          source: final.report.declaration.source,
          sha256: final.report.declarationSha256,
          staticCheckPassed: final.report.staticCheck.passed,
        },
        verification: {
          table_sha256: await nameTableSha256(table),
          test_suite_sha256: testSpec.sha256,
          declaration_sha256: final.report.declarationSha256,
          checked_declaration_sha256s: checkedDeclarationSha256s.slice(),
          decl_check: declCheckCounts(),
          b3_misses: ran ? materials.correspondenceMisses : null,
          c7_mismatches: ran ? materials.testMismatches : null,
          unresolved: ran ? materials.testUnresolved : null,
          not_run: ran ? null : STAGE_VERIFICATION_NOT_RUN_STATIC_CHECK,
          stop_reason: stopReason,
          round_trips: roundTrips,
        },
      });
    }
    const failure: FailureAttribution | null =
      outcome.result === "failed"
        ? final.report.staticCheck.passed
          ? { stage: "repair", kind: "unmet" }
          : { stage: "static-check", kind: "incomplete" }
        : null;

    // ⑧ v1.1α の記録を組む（段 `bundle`）。記録と要約を組んでから、納品物に埋め込む
    const extraArtifacts = await runStage("bundle", async () =>
      buildV11aArtifacts({
        nameTable: { table, sha256: tableSha256 },
        semanticCheck: semanticRounds,
        judgeAdvice: judgeAdviceRounds,
        testSpec: {
          suite: testSpec.suite,
          sha256: testSpec.sha256,
          observes: testSpec.observes,
          coverage: testSpec.coverage,
          overturnedTestIds: overturned.map((entry) => entry.testId),
          coverageChecks,
          // 旗 `v12.ids` の走りだけ、コードが作った試験 ID（予約の接頭辞の試験。再開した組でも同じに引ける。Issue #595）
          ...(flags.ids ? { generatedTestIds: testSpec.suite.tests.map((test) => test.id).filter(isGeneratedTestId) } : {}),
          // 旗 `v12.ids` の走りだけ、LLM が書いた場合の数と応答の文字数（段を回した走りだけ。再開した組には無い。#625）
          ...(flags.ids && testSpec.cases !== undefined ? { cases: testSpec.cases } : {}),
          // 旗 `v12.ids` の走りだけ、必要な試験の枠の要約（段を回した走りだけ。再開した組には無い。#653）
          ...(flags.ids && testSpec.frames !== undefined ? { frames: testSpec.frames } : {}),
        },
        declCheck: { limit: limits.declChecks, versions: declVersions },
        carryOver: {
          entries: carry.entries,
          excludedRowIds: carry.excludedRowIds,
          remainingRequirementIds: carry.remainingRequirementIds,
          ...(carry.nonRequirements === undefined ? {} : { nonRequirements: carry.nonRequirements }),
          // 1 件以上あるときだけ欄を足す（0 件の走りの納品物を base とバイト列で同じにする。Issue #841）
          ...(acceptedCarried.length === 0 ? {} : { acceptedRemovals: acceptedCarried }),
          // 申告が 1 件以上の走りだけ、持ち越しの要件ごとに `reported` を足す（0 件は欄を出さない。Issue #807）
          ...(claims.length === 0 ? {} : { reported: claims.map((claim) => claim.requirementId) }),
        },
        verification: {
          tableSha256: await nameTableSha256(table),
          testSuiteSha256: testSpec.sha256,
          declarationSha256: final.report.declarationSha256,
          checkedDeclarationSha256s,
          declCheck: declCheckCounts(),
        },
        ...(searchRecord === undefined ? {} : { searchRepair: searchRecord }),
      }).map((artifact) =>
        // 探索の記録に往復ごとの直す手を足す（旗 on の走りだけ。Issue #553）
        artifact.path === V12_SEARCH_REPAIR_ARTIFACT_NAME && searchRecord?.rounds !== undefined
          ? { ...artifact, text: withSearchRounds(artifact.text, searchRecord.rounds) }
          : artifact,
      ),
    );

    const record = buildRecord(failure);
    const droppedSummary = toDroppedNonstructuralTests(droppedTests);
    const summary: BundleSummary = {
      ...buildSummary(record, {
        run_id: input.runId,
        verdict: outcome.verdict,
        assurance: assuranceOf(outcome),
        duration_secs: (input.now() - startedAt) / 1000,
        provider_cost_usd: budget.spentUsd,
        stop_class: failure === null ? "completed" : failure.kind,
        stopReason,
        exit_code: outcome.result === "failed" ? 1 : 0,
      }),
      judge: judgeUsageOf(),
      nature_discrepancies: natureDiscrepancies,
      ...(droppedSummary === undefined ? {} : { dropped_nonstructural_tests: droppedSummary }),
      ...flagsRecord,
      ...callsRecord(),
    };
    const bundle = await assembleBundle({
      runId: input.runId,
      storageUnit: input.storageUnit,
      artifactLevel: input.artifactLevel ?? "L2",
      declaration: final.report.declaration,
      declarationSha256: final.report.declarationSha256,
      outcome,
      summary,
      requirements: list,
      unwritable: claims,
      triage: [],
      markedRequirements: [],
      dropped: [],
      correspondence: final.report.correspondence,
      testRun: final.report.testRun,
      disputes,
      rejected,
      arbitration: {
        upheld,
        overturned,
        unresolved,
        ...(returnedToPlan.length === 0 ? {} : { returnToPlan: returnedToPlan }),
      },
      builder: input.builder,
      verificationProfile: input.verificationProfile ?? "musunest-factory/l2",
      specEngineVersion: input.specEngineVersion,
      factoryVersion: input.factoryVersion,
      plan: input.plan,
      // v1 の成果物（設計・試験・対応）は A1 の写し（表の v1 の型への写し・固定した組・恒等の対応）
      design: conversion.design,
      testSuite: testSpec.suite,
      mappings: identityMappings(table),
      materials: materialEntries(),
      evaluations: [...materialStore.evaluations.values()],
      extraArtifacts,
    });
    // 診断（断った候補と、旗 `v12.ids` の C2 の回ごとの行）。どちらも納品物・記録・要約に入れない（Issue #501・#699）
    const diagnostics = [
      ...buildRejectedCandidateFiles(await rejectedCandidateRows()),
      ...buildTableRoundsFile(tableRoundRows(false)),
      ...buildStopDiagnosticsFile(stopDiagnostics),
    ];
    return {
      kind: "generation",
      result: withBoundaries({
        outcome,
        record,
        summary,
        bundle,
        stopped: failure,
        diagnostics,
        ...(returnToPlan ? { returnToPlan: true } : {}),
      }),
    };
  } catch (error) {
    if (error instanceof RunStop) {
      return stageControl === undefined
        ? { kind: "generation", result: withBoundaries(await stopResult(error.attribution)) }
        : stageOutcome(error.attribution);
    }
    throw error;
  }
}
