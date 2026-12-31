// Plan → Build の手元の入口（cli-plan.ts・cli.ts）の unit テスト（04-plan-agent.md §7・Issue #336）。
//
// **偽物の LLM・偽物の判定・偽物の端末で回す。本物の API も本物の端末も触らない。** ここで固定したいのは
// 4 つ（Issue #336 の完了条件）。
//   1. 偽物の端末で、番号・「推奨で決める」・自由入力を受け取って、確定まで進む
//   2. 答えのファイルの形で、足りない質問を推奨で埋めて確定する
//   3. 確定した仕様が生成の `plan` に渡り、Build の予算が全体から Plan の使った額を引いた残りになる
//   4. 確定できないときは Build を流さず、0 でない終了コードになる
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkConfirmedPlan, planDigest, type ConfirmedPlan } from "@musunest/appspec-schema";
import {
  API_KEY_ENV,
  CONTRACT_VERSION,
  EXIT_OK,
  EXIT_RETURN_TO_PLAN,
  EXIT_RUN_FAILED,
  EXIT_USAGE,
  DEFAULT_RATES,
  FACTORY_VERSION,
  JEV_API_KEY_ENV,
  OLLAMA_API_KEY_ENV,
  OPENROUTER_API_KEY_ENV,
  OPENROUTER_RATES,
  PROMPT_VERSION,
  SPEC_ENGINE_VERSION,
  TERRA_RATES,
  VOCABULARY_VERSION,
  parseCliArguments,
  runCli,
} from "./cli.js";
import { JEV_RATES, JobBudget, costOfUsageUsd, type TokenRates } from "./budget.js";
import { estimateJudgeMaxCostUsd } from "./judge-budget.js";
import { AGENT_LIMITS, type AgentLimits } from "./limits.js";
import * as runModule from "./run.js";
import * as planRunModule from "./plan/run-plan.js";
import { BUNDLE_MANIFEST_FILE, VERIFICATION_FILE } from "./bundle.js";
import {
  AUTO_BUILD_LINE,
  BUILD_CLI_RECORD_FILE,
  BUILD_CLI_RECORD_SCHEMA,
  FREE_TEXT_INPUT,
  PLAN_CLI_RECORD_FILE,
  PLAN_CLI_RECORD_SCHEMA,
  PLAN_ONLY_RESULT_FILE,
  PLAN_ONLY_RESULT_SCHEMA,
  PLAN_REVERSE_CHECK_TRACE_FILE,
  PLAN_REVERSE_CHECK_TRACE_SCHEMA,
  PLAN_CATALOG_TRACE_FILE,
  PLAN_SURFACE_CHECK_FILE,
  PLAN_SURFACE_RELATION_TRACE_FILE,
  PLAN_SURFACE_RELATION_TRACE_SCHEMA,
  PLAN_FILE_ERROR_SCHEMA,
  PLAN_FILE_REJECT_SCHEMA,
  RECOMMENDED_INPUT,
  buildBuildCliRecord,
  buildPlanCliRecord,
  buildPlanOnlyResult,
  buildSurfaceCheckDiagnostic,
  buildSurfaceRelationTraceDiagnostic,
  createAnswersFilePlanResponder,
  createInteractivePlanResponder,
  createPlanTranscript,
  parsePlanAnswers,
  parsePlanFile,
  sha256Hex,
  validatePlanFile,
  writeConfirmationBody,
  type Terminal,
} from "./cli-plan.js";
import { createFakeJudge } from "./judge-fake.js";
import type { Judge, JudgeAnswer, JudgeRequest, JudgeResponse } from "./judge.js";
import { JevAdapterError } from "./judge-jev.js";
import { createLlmJudge, DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS } from "./judge-llm.js";
import { OpenAiAdapterError, DEFAULT_OPENAI_MODEL } from "./openai.js";
import { DEFAULT_OLLAMA_MODEL } from "./ollama.js";
import { DEFAULT_OPENROUTER_MODEL } from "./openrouter.js";
import { REQUIREMENTS_SCHEMA_NAME } from "./stages/requirements.js";
import { REVERSE_CHECK_SCHEMA_NAME } from "./stages/reverse-check.js";
import { SURFACE_DIFF_SCHEMA_NAME, SURFACE_SCHEMA_NAME } from "./plan/surface.js";
import { QUESTIONS_SCHEMA_NAME } from "./plan/questions.js";
import type {
  LlmClient,
  LlmStructuredRequest,
  LlmStructuredResponse,
  LlmToolRequest,
  LlmToolResponse,
  LlmUsage,
} from "./llm.js";
import type { RecordedCall } from "./llm-fake.js";
import {
  CATALOG_FACETS,
  catalogAppliesQuestionName,
  catalogGateQuestionName,
  catalogQuestionName,
} from "./plan/catalog.js";
import { confirmQuestionName } from "./plan/confirm.js";
import { freeTextQuestionName } from "./plan/answers.js";
import type { PlanQuestion } from "./plan/questions.js";
import type { PlanAnswerRequest, PlanResult } from "./plan/run-plan.js";
import type { PlanConfirmationView, PlanRemaining } from "./plan/session.js";
import {
  SURFACE_RECHECK_NO_EVIDENCE,
  surfaceRecheckEvidenceQuestionName,
  surfaceRecheckKindQuestionName,
  surfaceSupportQuestionName,
  surfaceTriageQuestionName,
} from "./plan/surface-check.js";
import {
  createRecordingClient,
  REQUIREMENT_LIST_OUTPUT,
  REVERSE_CHECK_OUTPUT,
  SAMPLE_DOCUMENTS,
  SOURCE_TEXT,
} from "./stages/__tests__/prompt.js";
import { ATTEMPT_KEYS, RETRY_KEYS } from "./record.js";
import {
  CONFIRMED_PLAN,
  CONFIRMED_PLAN_ACCEPTED,
  recordedRun,
  recordedRunFromPlan,
  structured as rawStructured,
  USAGE as RECORDED_USAGE,
} from "./__tests__/run.js";

/**
 * 差分の洗い出しの応答に、必須の 2 欄（`relation`・`answerId`。Issue #938）が無ければ足す（run-plan の
 * 試験と同じ補助）。各試験が明示した欄は変えない。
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

function structured(output: unknown, usage: LlmUsage | undefined = RECORDED_USAGE): RecordedCall {
  return rawStructured(withSurfaceRelations(output), usage);
}

/**
 * 差分の洗い出しの要求から `facetId` の欄と必須の 1 語を除いた写し（Issue #1051）。
 * 変更前に採った固定値と照らすために使う。
 */
function stripDiffFacetId(request: unknown): unknown {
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
  if (items?.properties === undefined || !("facetId" in items.properties)) return request;
  delete items.properties["facetId"];
  if (items.required !== undefined) items.required = items.required.filter((name) => name !== "facetId");
  return copy;
}

/** 確かめ役の「missing」の答え（指摘を保つ。Issue #967 の試験で使う） */
const FINDING_MISSING = { verdict: "missing", requirement_ids: [], reason: "条件の欠落として保つ" };

interface NodeFs {
  mkdtemp(prefix: string): Promise<string>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  writeFile(path: string, data: string, encoding: "utf8"): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  rm(path: string, options: { recursive: true; force: true }): Promise<void>;
}

interface NodeOs {
  tmpdir(): string;
}

const importUntyped = (specifier: string) => import(/* @vite-ignore */ specifier);
const fs = (await importUntyped("node:fs/promises")) as NodeFs;
const os = (await importUntyped("node:os")) as NodeOs;

let directory = "";

beforeAll(async () => {
  directory = await fs.mkdtemp(`${os.tmpdir()}/factory-cli-plan-`);
});

afterAll(async () => {
  if (directory !== "") await fs.rm(directory, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── 題材（偽物の LLM に再生させる応答・偽物の判定の答え・偽物の端末）────────────

const noul = (value: number): JudgeAnswer => ({ kind: "noul", noul: value });

/** choice の答えを作る（確信度は任意） */
function choice(value: string, confidence?: number): JudgeAnswer {
  return { kind: "choice", choice: value, probabilities: undefined, probability: undefined, confidence };
}

/**
 * 目録の問い（要件ごとの門 + 要件 × 観点 × 2 問）すべてに「当てはまる・決まっている」を返す答え
 * （未指定の観点を作らない）。門にも答える（Issue #384）。**差分点検で増える要件の ID も含める**
 * （Issue #434。余分な答えは無害）。
 */
function catalogAnswers(): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {};
  for (const requirementId of ["R-1", "R-2", "R:A:Q1-1", "R:A:Q1-2", "R:A:Q1-3", "R:A:Q2-1"]) {
    answers[catalogGateQuestionName(requirementId)] = noul(1);
    for (const facet of CATALOG_FACETS) {
      answers[catalogAppliesQuestionName(requirementId, facet.id)] = noul(1);
      answers[catalogQuestionName(requirementId, facet.id)] = noul(1);
    }
  }
  return answers;
}

/** 覆いの問い（原文の文と、答え）に「覆われている」を返す答え */
function coverAnswers(answerIds: readonly string[]): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {
    [confirmQuestionName("S-1")]: noul(0.95),
    [confirmQuestionName("S-2")]: noul(0.95),
  };
  for (const answerId of answerIds) answers[confirmQuestionName(answerId)] = noul(0.9);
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

/** 未解決の事項 1 つへの問い（Issue #1016 の深さ試験の偽応答用） */
function inheritedQuestion(openIssueId: string): { readonly questions: readonly unknown[] } {
  return {
    questions: [
      {
        id: "Q-1",
        openIssueId,
        text: "どうしますか",
        choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };
}

/**
 * 目録の答えを、当てはまらない（`noApply`）も指定できる形で組む（Issue #1016 の 7 の深さ試験用）。
 * `unspec` は「決まっていない」、`noApply` は「当てはまらない」にする。
 */
function catalogAnswersWithNoApply(
  spec: Readonly<Record<string, { readonly unspec?: readonly string[]; readonly noApply?: readonly string[] }>>,
  ids: readonly string[],
): Record<string, JudgeAnswer> {
  const answers: Record<string, JudgeAnswer> = {};
  for (const id of ids) {
    answers[catalogGateQuestionName(id)] = noul(1);
    const open = new Set(spec[id]?.unspec ?? []);
    const noApply = new Set(spec[id]?.noApply ?? []);
    for (const facet of CATALOG_FACETS) {
      answers[catalogAppliesQuestionName(id, facet.id)] = noul(noApply.has(facet.id) ? 0 : 1);
      answers[catalogQuestionName(id, facet.id)] = noul(open.has(facet.id) ? 0 : 1);
    }
  }
  return answers;
}

/** 曖昧さ 0 件の P3 の答え */
const SURFACE_CLEAR = { ambiguities: [], unwritable: [] };

/** 対象外の参照が無いときの、差分点検の記録の `out_of_scope`（Issue #434） */
const NO_CLI_OUT_OF_SCOPE = {
  scanned: true,
  claims: 0,
  ambiguities: 0,
  deduped: 0,
  rejected_claims: 0,
  rejected_ambiguities: 0,
  kinds: [
    { kind: "source", claims: 0, ambiguities: 0 },
    { kind: "previous-answer", claims: 0, ambiguities: 0 },
    { kind: "alternative", claims: 0, ambiguities: 0 },
    { kind: "unknown", claims: 0, ambiguities: 0 },
    { kind: "unclassified", claims: 0, ambiguities: 0 },
  ],
  deduped_indexes: [],
};

/** 差分点検の記録の `inherit`（引き継ぎの件数。Issue #461）を、指定した件数で作る */
function cliInherit(
  overrides: {
    no_parent?: number;
    multiple_parents?: number;
    open_by_source?: Partial<Record<"catalog" | "surface" | "surface-check", number>>;
  } = {},
) {
  return {
    facets: [],
    no_parent: overrides.no_parent ?? 0,
    multiple_parents: overrides.multiple_parents ?? 0,
    unresolved: [
      { kind: "missing", count: 0 },
      { kind: "multiple", count: 0 },
      { kind: "mismatch", count: 0 },
    ],
    open_by_source: (["catalog", "surface", "surface-check"] as const).map((source) => ({
      source,
      count: overrides.open_by_source?.[source] ?? 0,
    })),
  };
}

/** 差分点検の記録の inherit の項だけを差し替えた結果を作る（新しい欄の出し方を見る。Issue #1016） */
function withInherit(result: PlanResult, overrides: Record<string, number>): PlanResult {
  const rows = result.diffReviews;
  const first = rows[0];
  if (first === undefined) throw new Error("diffReviews[0] が無い");
  return {
    ...result,
    diffReviews: [{ ...first, inherit: { ...first.inherit, ...overrides } }, ...rows.slice(1)],
  };
}

/** 目録に無い曖昧さ 3 件（重大）。3 問を出し、番号・推奨・自由入力を試せるようにする */
const SURFACE_THREE = {
  ambiguities: [
    { id: "OI-1", requirementId: "R-1", text: "誰の分を数えるか", critical: true },
    { id: "OI-2", requirementId: "R-1", text: "いつの分を数えるか", critical: true },
    { id: "OI-3", requirementId: "R-2", text: "合計の丸め方", critical: true },
  ],
  unwritable: [],
};

/** P4 の答え（未解決の事項 3 つに、選択肢 2 つ・推奨 1 つ・自由入力） */
const QUESTIONS_THREE = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI-1",
      text: "誰の分を数えますか",
      choices: [
        { id: "c1", text: "全員" },
        { id: "c2", text: "自分のみ" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    },
    {
      id: "Q-2",
      openIssueId: "OI-2",
      text: "いつの分を数えますか",
      choices: [
        { id: "c1", text: "今日" },
        { id: "c2", text: "今週" },
      ],
      recommended: { choiceId: "c2", reason: "広く見る" },
      allowFreeText: true,
    },
    {
      id: "Q-3",
      openIssueId: "OI-3",
      text: "合計はどう丸めますか",
      choices: [
        { id: "c1", text: "切り捨て" },
        { id: "c2", text: "四捨五入" },
      ],
      recommended: { choiceId: "c1", reason: "素直" },
      allowFreeText: true,
    },
  ],
};

/** Plan の 4 段と、確定した仕様から流す Build の記録をつないだもの */
function planThenBuildRecording(): ReturnType<typeof createRecordingClient> {
  return createRecordingClient([
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(SURFACE_THREE),
    structured(QUESTIONS_THREE),
    // 差分点検（その往復で増えた要件だけ）の P3 の応答（Issue #434）
    structured(SURFACE_CLEAR),
    ...recordedRunFromPlan(),
  ]);
}

/** 同じことを聞く重大な事項 2 件（Issue #370） */
const GROUPED_SURFACE_TWO = {
  ambiguities: [
    { id: "OI-1", requirementId: "R-1", text: "誰の分を数えるか", critical: true },
    { id: "OI-2", requirementId: "R-1", text: "誰の分を数えるか（同じ問い）", critical: true },
  ],
  unwritable: [],
};

/** 2 件を 1 問で閉じる P4 の答え（主の OI-1 と、一緒に閉じる OI-2。Issue #370） */
const GROUPED_QUESTIONS_ONE = {
  questions: [
    {
      id: "Q-1",
      openIssueId: "OI-1",
      alsoCloses: ["OI-2"],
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

/** 依頼文で決まっている事項 1 件（Issue #370） */
const SOURCE_CLOSURE_SURFACE_ONE = {
  ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "誰の分を数えるか", critical: true }],
  unwritable: [],
};

/** 依頼文の引用で、唯一の事項を聞かずに閉じる P4 の答え（Issue #370） */
const SOURCE_CLOSURE_ONE = {
  questions: [],
  closedBySource: [{ issueId: "OI-1", quote: "タスクを記録する", value: "記録する内容を 1 行にする" }],
};

/** 実在のファイルに書く依存（鍵と文書は偽物、ファイルだけ本物） */
const realFileDeps = () => ({
  readFile: async () => SOURCE_TEXT,
  writeFile: async (path: string, text: string) => {
    await fs.writeFile(path, text, "utf8");
  },
  makeDirectory: async (path: string) => {
    await fs.mkdir(path, { recursive: true });
  },
});

/** 偽物の端末（決めた順に 1 行ずつ返し、出した行を残す） */
interface FakeTerminal extends Terminal {
  readonly out: readonly string[];
}

function fakeTerminal(lines: readonly string[]): FakeTerminal {
  const queue = [...lines];
  const out: string[] = [];
  return {
    out,
    write: (line: string) => {
      out.push(line);
    },
    readLine: async () => queue.shift(),
  };
}

/**
 * 答える役へ渡す要求を組む（対話の形と答えのファイルの形は、照合の文脈は使わない。Issue #444）。
 * 台本の形の試験は `plan/script-responder.test.ts` が行う。
 */
function answerRequest(questions: readonly PlanQuestion[], remaining: PlanRemaining): PlanAnswerRequest {
  return {
    questions,
    remaining,
    revision: 1,
    issues: questions.map((question) => ({
      question,
      main: { id: question.openIssueId, text: "", facetId: null, requirement: null },
      alsoCloses: [],
    })),
  };
}

interface PlanCliRecordShape {
  readonly schema_version: string;
  readonly outcome: string;
  readonly confirmation: string | null;
  /** 台本の照合の記録（`--script` のときだけ。Issue #444） */
  readonly script?: {
    readonly sha256: string;
    readonly matcher: string;
    readonly matches: readonly {
      readonly question_id: string;
      readonly revision: number;
      readonly state: string;
      readonly entry_index: number | null;
      readonly diagnosis: {
        readonly keys_only_entries: number;
        readonly facet_rejected_entries: number;
        readonly relaxed: boolean;
        readonly requirement_text_needed: number;
        readonly v1_state: string;
      };
    }[];
  };
  readonly rounds: readonly {
    readonly questions: readonly {
      readonly id: string;
      readonly open_issue_id: string;
      readonly revision: number;
      readonly also_closes: readonly string[];
    }[];
    readonly answers: readonly {
      readonly id: string;
      readonly question_id: string;
      readonly choice_id: string | null;
      readonly free_text: string | null;
    }[];
    readonly all_recommended: boolean;
  }[];
  readonly closed_by_source: readonly {
    readonly issue_id: string;
    readonly quote: string;
    readonly value: string;
  }[];
  /** 既定で閉じた事項（事項 ID・観点 ID・値。Issue #408） */
  readonly closed_by_default: readonly {
    readonly issue_id: string;
    readonly facet_id: string;
    readonly value: string;
  }[];
  /** P1/P2 の往復ごとの逆照合の落ちの内訳（種類ごと・出どころごと。Issue #430） */
  readonly requirements_diagnosis: {
    readonly rounds: readonly {
      readonly misses: {
        readonly quote_not_found: number;
        readonly position_mismatch: number;
        readonly uncovered_source: { readonly code: number; readonly conversation: number };
      };
      readonly dropped_blank_misses: number;
      /** 文ごとの覆い（Issue #488） */
      readonly sentence_count: number;
      readonly requirement_count: number;
      readonly sentences: readonly {
        readonly sentence: number;
        readonly requirements: readonly number[];
        readonly framing: boolean;
      }[];
      readonly miss_entries: readonly {
        readonly kind: string;
        readonly found_by: string;
        readonly sentences: readonly number[];
        readonly requirements: readonly number[];
        readonly framing_overlap: boolean;
      }[];
      /** この往復を照らした一覧を、どの直し方で作ったか（有限の値。Issue #917） */
      readonly fix: string;
      /** 作り直しで前の引用と位置へ戻した要件の件数と通し番号（戻したときだけ。Issue #942） */
      readonly restored?: {
        readonly count: number;
        readonly requirements: readonly number[];
      };
      /** 条件の指摘の件数（Plan の往復だけ。件数だけ。Issue #948） */
      readonly condition_findings?: {
        readonly whole: {
          readonly raw_count: number;
          readonly matched: number;
          readonly unbound: number;
          readonly missing: number;
          readonly invalid: number;
          readonly kinds: Readonly<Record<string, number>>;
        };
        readonly remaining: {
          readonly raw_count: number;
          readonly matched: number;
          readonly unbound: number;
          readonly missing: number;
          readonly invalid: number;
        };
        readonly other: {
          readonly raw_count: number;
          readonly matched: number;
          readonly unbound: number;
          readonly missing: number;
          readonly invalid: number;
        };
        readonly orphans: number;
      };
    }[];
    readonly redone: boolean;
    readonly unmet: {
      readonly quote_not_found: number;
      readonly position_mismatch: number;
      readonly uncovered_source: { readonly code: number; readonly conversation: number };
    };
    /** 確かめの件数（確かめた指摘があるときだけ。Issue #967） */
    readonly finding_check?: { readonly excluded: number; readonly unchecked: number; readonly attempts: number };
  };
  /** P3 の「書けない」の申告の点検（件数と判定の記録。Issue #432） */
  readonly surface_check: {
    readonly accepted: number;
    readonly dropped: number;
    readonly ambiguity: number;
    readonly unchecked: number;
    readonly completed: boolean;
    readonly judgments: readonly {
      readonly check: number;
      readonly question_id: string;
      readonly answer: string;
      readonly confidence: number | null;
      readonly model: string;
      readonly answered_by: string;
    }[];
  };
  /** 差分点検（各往復の P5 のあと）の記録。値ではなく件数だけ（Issue #434） */
  readonly diff_reviews: readonly {
    readonly round: number;
    readonly added: number;
    readonly open_issues: number;
    readonly accepted_unwritable: number;
    readonly out_of_scope: {
      readonly scanned: boolean;
      readonly claims: number;
      readonly ambiguities: number;
      readonly deduped: number;
      readonly rejected_claims: number;
      readonly rejected_ambiguities: number;
      readonly kinds: readonly { readonly kind: string; readonly claims: number; readonly ambiguities: number }[];
      readonly deduped_indexes: readonly number[];
    };
    /** 引き継いだ観点の記録（件数と有限の分類だけ。Issue #461） */
    readonly inherit: {
      readonly facets: readonly { readonly kind: string; readonly facet_id: string; readonly count: number }[];
      readonly no_parent: number;
      readonly multiple_parents: number;
      readonly unresolved: readonly { readonly kind: string; readonly count: number }[];
      readonly open_by_source: readonly { readonly source: string; readonly count: number }[];
    };
  }[];
  /** 同じ ID の開いている事項の行の衝突の記録（件数と分類と版だけ。Issue #460・#464） */
  readonly open_issue_conflicts: {
    readonly ids: number;
    readonly rows: readonly { readonly existing: string; readonly added: string; readonly count: number }[];
    readonly attribution: readonly {
      readonly first: { readonly origin: string; readonly status: string; readonly current: boolean };
      readonly second: { readonly origin: string; readonly status: string; readonly current: boolean };
      readonly count: number;
    }[];
    readonly empty_targets: number;
    readonly round: number | null;
  };
  /** 使い回しで断った応答の記録（版・試行・応答の数・異なる数・提示元ごとの数。値は入れない。Issue #464） */
  readonly surface_id_reuse: readonly {
    readonly check: number;
    readonly attempt: number;
    readonly responses: number;
    readonly distinct_ids: number;
    readonly by_source: readonly { readonly source: string; readonly count: number }[];
  }[];
  /** 照合まで届いた試行 1 つずつの記録（版・試行・結果・件数・分類。値は入れない。Issue #484） */
  readonly surface_target_attempts: readonly {
    readonly check: number;
    readonly attempt: number;
    readonly result: string;
    readonly rejected_claims: number;
    readonly rejected_ambiguities: number;
    readonly kinds: readonly { readonly kind: string; readonly claims: number; readonly ambiguities: number }[];
  }[];
  /** 往復ごとの事項の流れ（件数と有限の分類だけ。Issue #488） */
  readonly issue_flow: readonly {
    readonly revision: number;
    readonly start_open: number;
    readonly opened: {
      readonly total: number;
      readonly initial: number;
      readonly diff: number;
      readonly by_origin: readonly { readonly origin: string; readonly count: number }[];
    };
    readonly closed: {
      readonly total: number;
      readonly answer_main: number;
      readonly also_closes: number;
      readonly source: number;
      readonly default: number;
    };
    readonly inherited_resolved: number;
    readonly end_open: { readonly critical: number; readonly non_critical: number };
    readonly end: string;
    /** 差分の洗い出しの関係ごとの件数（Issue #938） */
    readonly relations: readonly { readonly relation: string; readonly count: number }[];
    /** 系統の照合で落ちた件数（Issue #938） */
    readonly relation_check_failed: number;
  }[];
  /** 終わりに残った（開いている）事項 1 つずつ（ID を含む。文は入れない。Issue #488・#930） */
  readonly remaining_open_issues: readonly {
    readonly origin: string;
    readonly revision: number;
    readonly critical: boolean;
    readonly requirement_kind: string;
    readonly facet_id: string | null;
    readonly issue_id: string;
    readonly requirement_id: string | null;
  }[];
  /** 受理した答えごとの、閉じた事項（ID だけ。文は入れない。Issue #930） */
  readonly answer_closures: readonly {
    readonly answer_id: string;
    readonly question_id: string;
    readonly revision: number;
    readonly answer_requirement_id: string | null;
    readonly closed: readonly {
      readonly issue_id: string;
      readonly how: string;
      readonly requirement_id: string | null;
      readonly facet_id: string | null;
    }[];
  }[];
  /** P6 の文ごとの覆い（文番号と分類。値は入れない。Issue #488） */
  readonly confirm_coverage: readonly {
    readonly sentence: number;
    readonly coverage: string;
    readonly correspondence: string;
    readonly meets_threshold: boolean | null;
  }[];
  readonly spent_usd: number;
  readonly remaining_usd: number;
  readonly budget_usd: number;
  /** 段ごとの記録（試行の終端と再試行の数を含む。Issue #446） */
  readonly stages: readonly {
    readonly stage: string;
    readonly attempts: object;
    readonly retries: object;
  }[];
  /** 判定の主が落ちて切り替わった理由（1 件以上あるときだけ。Issue #1049） */
  readonly judge_primary_fallbacks?: readonly {
    readonly stage: string;
    readonly origin: string;
    readonly kind: string;
    readonly status: number | null;
    readonly count: number;
  }[];
  /** 判定の実試行の内訳（jev・llm・fake・unknown の順。1 件以上あるときだけ。Issue #1049） */
  readonly judge_attempts_by_adapter?: Readonly<Record<string, number>>;
  /** 段の失敗の診断（止まったときだけ。Issue #397） */
  readonly failure?: {
    readonly stage: string;
    readonly kind: string;
    readonly problems?: readonly { readonly field: string; readonly code: string }[];
    readonly operation?: string;
  } | null;
  /** 確定できなかった理由（確定できないときだけ。Issue #397） */
  readonly cannot_confirm?: readonly {
    readonly source: string;
    readonly code: string;
    readonly path: string;
  }[];
}

async function readPlanRecord(dir: string): Promise<PlanCliRecordShape> {
  return JSON.parse(await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8")) as PlanCliRecordShape;
}

/** 別ファイルの診断（`plan-surface-check.json`。Issue #432） */
interface PlanSurfaceCheckShape {
  readonly schema_version: string;
  readonly plan_id: string;
  readonly claims: readonly {
    readonly check: number;
    readonly index: number;
    readonly requirement_id: string;
    readonly part: string;
    readonly reason: string;
    readonly constraint_ids: readonly string[];
    readonly doc_version: string;
    readonly stage: string;
    readonly classification: string;
    readonly adapter: string;
    readonly confidence: number | null;
    readonly evidence_id: string | null;
    readonly unchecked_origin?: string;
    readonly unchecked_kind?: string;
    readonly bundle_failures?: readonly {
      readonly stage: string;
      readonly origin: string;
      readonly kind: string;
    }[];
  }[];
}

async function readSurfaceCheck(dir: string): Promise<PlanSurfaceCheckShape> {
  return JSON.parse(await fs.readFile(`${dir}/${PLAN_SURFACE_CHECK_FILE}`, "utf8")) as PlanSurfaceCheckShape;
}

// ── 引数の読み取り（--plan・--answers）─────────────────────────────

describe("--plan・--answers の読み取り（04 §7・Issue #336）", () => {
  it("--plan を付けると plan が真になる（--plan 無しの今の使い方は変わらない）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
    });
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--plan"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      plan: true,
    });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan", "--answers", "answers.json"]),
    ).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      plan: true,
      answersFile: "answers.json",
    });
  });

  it("--answers は --plan と一緒でなければ誤り", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--answers", "answers.json"])).toEqual({
      error: "--answers は --plan と一緒に指定してください",
    });
  });

  it("--script を付けると scriptFile が入り、--plan と一緒でなければ誤り、--answers とは同時に指定できない（Issue #444）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--plan", "--script", "script.json"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      plan: true,
      scriptFile: "script.json",
    });
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--script", "script.json"])).toEqual({
      error: "--script は --plan と一緒に指定してください",
    });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan", "--answers", "a.json", "--script", "s.json"]),
    ).toEqual({ error: "--script と --answers は同時に指定できません" });
  });
});

// ── 答えのファイルの読取り ───────────────────────────────────────

describe("答えのファイルの読取り（04 §7）", () => {
  it("質問 ID → 選択肢 ID か自由入力の写像を読む", () => {
    expect(parsePlanAnswers('{"Q-1":"c1","Q-2":{"freeText":"全員で数える"}}')).toEqual({
      "Q-1": { choiceId: "c1" },
      "Q-2": { freeText: "全員で数える" },
    });
  });

  it("JSON でない・選択肢 ID と自由入力の両方を持つ・空の選択肢は誤り", () => {
    expect(parsePlanAnswers("ない")).toEqual({ error: "答えのファイルが JSON として読めません" });
    expect(parsePlanAnswers('{"Q-1":{"choiceId":"c1","freeText":"x"}}')).toEqual({
      error: "Q-1: 選択肢 ID（choiceId）か自由入力（freeText）のちょうど一方を書いてください",
    });
    expect(parsePlanAnswers('{"Q-1":""}')).toEqual({ error: "Q-1: 選択肢 ID が空です" });
  });
});

// ── 答える役の 2 つの形（単体。偽物の端末で確かめる）────────────────

describe("答える役の 2 つの形（04 §7）", () => {
  it("対話の形は、番号・推奨で決める・自由入力を答えに写す", async () => {
    const transcript = createPlanTranscript();
    const terminal = fakeTerminal(["1", RECOMMENDED_INPUT, FREE_TEXT_INPUT, "全員で数える"]);
    const responder = createInteractivePlanResponder(terminal, transcript);
    const questions = [
      { id: "Q-1", openIssueId: "OI-1", revision: 1, text: "?", choices: [{ id: "c1", text: "A" }, { id: "c2", text: "B" }], recommended: { choiceId: "c2", reason: "r" }, allowFreeText: true },
      { id: "Q-2", openIssueId: "OI-2", revision: 1, text: "?", choices: [{ id: "c1", text: "A" }, { id: "c2", text: "B" }], recommended: { choiceId: "c2", reason: "r" }, allowFreeText: true },
      { id: "Q-3", openIssueId: "OI-3", revision: 1, text: "?", choices: [{ id: "c1", text: "A" }, { id: "c2", text: "B" }], recommended: { choiceId: "c1", reason: "r" }, allowFreeText: true },
    ];

    const outcome = await responder.answer(answerRequest(questions, { questions: 7, roundTrips: 2 }));

    expect(outcome).toEqual({
      kind: "answers",
      answers: [
        { id: "A:Q-1", questionId: "Q-1", revision: 1, choiceId: "c1" },
        { id: "A:Q-2", questionId: "Q-2", revision: 1, choiceId: "c2" },
        { id: "A:Q-3", questionId: "Q-3", revision: 1, freeText: "全員で数える" },
      ],
    });
    // 画面には推奨の印と「推奨で決める」が出ている
    expect(terminal.out.some((line) => line.includes("（推奨）"))).toBe(true);
    expect(terminal.out.some((line) => line.includes(RECOMMENDED_INPUT))).toBe(true);
  });

  it("答えのファイルの形は、組み直した質問 ID の鍵で答え、足りない質問を推奨で埋める", async () => {
    const transcript = createPlanTranscript();
    const responder = createAnswersFilePlanResponder({ "Q1-1": { choiceId: "c2" } }, transcript);
    const questions = [
      { id: "Q1-1", openIssueId: "OI-1", revision: 1, text: "?", choices: [{ id: "c1", text: "A" }, { id: "c2", text: "B" }], recommended: { choiceId: "c1", reason: "r" }, allowFreeText: true },
      { id: "Q1-2", openIssueId: "OI-2", revision: 1, text: "?", choices: [{ id: "c1", text: "A" }, { id: "c2", text: "B" }], recommended: { choiceId: "c2", reason: "r" }, allowFreeText: true },
    ];

    const outcome = await responder.answer(answerRequest(questions, { questions: 8, roundTrips: 2 }));

    expect(outcome).toEqual({
      kind: "answers",
      answers: [
        { id: "A:Q1-1", questionId: "Q1-1", revision: 1, choiceId: "c2" },
        { id: "A:Q1-2", questionId: "Q1-2", revision: 1, choiceId: "c2" },
      ],
    });
    // 確認は自動で「これで作る」
    expect(await responder.confirm({ plan: { schema_version: "x", plan_id: "p", revision: 1, vocabulary_version: "v1", inputs: [], requirements: [], open_issues: [], decisions: [], accepted_unwritable: [] }, diff: [], unwritable: [], closedByDefault: [] })).toBe("build");
    expect(transcript.confirmation).toBe("build");
  });

  it("答えのファイルの鍵は、組み直した質問 ID と一致するときだけ使われ、LLM 由来の古い鍵は変換されずに推奨で埋まる（Issue #405）", async () => {
    const transcript = createPlanTranscript();
    // 古い鍵（LLM 由来の ID）は自動で変換しない——現在の質問 ID（Q1-1）と一致しないので、無いものとして推奨で埋める
    const responder = createAnswersFilePlanResponder({ "Q-1": { choiceId: "c1" } }, transcript);
    const questions = [
      { id: "Q1-1", openIssueId: "OI-1", revision: 1, text: "?", choices: [{ id: "c1", text: "A" }, { id: "c2", text: "B" }], recommended: { choiceId: "c2", reason: "r" }, allowFreeText: true },
    ];

    const outcome = await responder.answer(answerRequest(questions, { questions: 8, roundTrips: 2 }));

    expect(outcome).toEqual({
      kind: "answers",
      answers: [{ id: "A:Q1-1", questionId: "Q1-1", revision: 1, choiceId: "c2" }],
    });
  });
});

// ── 端末から確定まで（番号・推奨で決める・自由入力）──────────────────

describe("偽物の端末で、番号・推奨で決める・自由入力を受け取って確定まで進む（04 §2・§7）", () => {
  it("3 問に答えて確定し、確定した仕様が Build に渡る", async () => {
    const recording = planThenBuildRecording();
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]),
      [freeTextQuestionName("A:Q1-3")]: {
        kind: "choice",
        choice: "new-requirement",
        probabilities: undefined,
        probability: undefined,
        confidence: 0.9,
      },
    });
    const terminal = fakeTerminal(["1", RECOMMENDED_INPUT, FREE_TEXT_INPUT, "全員で数える", "これで作る"]);
    const dir = `${directory}/interactive`;
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      terminal,
      log: () => {},
    });

    // 確定した仕様が生成の入力（plan）として渡る＝Plan が確定して Build が始まった
    expect(spy).toHaveBeenCalledTimes(1);
    const call = spy.mock.calls[0]?.[0];
    expect(call?.plan).toBeDefined();
    expect(call?.plan?.plan_id).toBe("local-plan-0");

    // 往復の記録が --out に置かれ、3 つの答え（番号・推奨・自由入力）が残る
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    expect(record.confirmation).toBe("build");
    const answers = record.rounds.flatMap((round) => round.answers);
    expect(answers.map((answer) => answer.choice_id ?? answer.free_text)).toEqual(["c1", "c2", "全員で数える"]);
  });
});

// ── 答えのファイルの形で確定まで ────────────────────────────────

describe("答えのファイルの形で、足りない質問を推奨で埋めて確定する（04 §7）", () => {
  it("1 問だけ答えて、残りは推奨で埋めて確定し、Build の予算は全体から Plan の使った額を引いた残りになる", async () => {
    const recording = planThenBuildRecording();
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]),
    });
    const dir = `${directory}/answers`;
    const answersPath = "answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--budget", "0.3"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({ "Q1-1": { choiceId: "c1" } }) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // 答えた Q-1（c1）と、推奨で埋めた Q-2（c2）・Q-3（c1）
    const answers = record.rounds.flatMap((round) => round.answers);
    expect(answers.map((answer) => answer.choice_id)).toEqual(["c1", "c2", "c1"]);
    // 確定したときは failure・cannot_confirm の欄が無い（Issue #397）
    expect(record.failure).toBeUndefined();
    expect(record.cannot_confirm).toBeUndefined();

    // 確定した仕様が生成の plan に渡り、予算が「全体（0.3）− Plan の使った額」になる
    expect(spy).toHaveBeenCalledTimes(1);
    const call = spy.mock.calls[0]?.[0];
    expect(call?.plan).toBeDefined();
    expect(call?.budgetUsd).toBeCloseTo(record.remaining_usd, 10);
    expect(call?.budgetUsd).toBeCloseTo(0.3 - record.spent_usd, 10);
  });
});

// ── 答えのファイルの形でも、確認の内容を log に出す（04 §7・Issue #419）──────

describe("答えのファイルの形でも、確認の内容を log に出す（04 §7・Issue #419）", () => {
  /** 計測の道具（評価の外側）と同じ抽出：JSON として読める行を `schema_version` で絞って最後を取る */
  function extractFromLog(lines: readonly string[]): {
    readonly summary: Record<string, unknown> | null;
    readonly planCost: Record<string, unknown> | null;
  } {
    const parsed = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((value): value is Record<string, unknown> => value !== null);
    return {
      summary: parsed.filter((value) => value.schema_version === "commandagent.headless-summary/v1").at(-1) ?? null,
      planCost: parsed.filter((value) => value.schema_version === "musunest-factory/plan-build-cost/v1").at(-1) ?? null,
    };
  }

  it("確認の内容と「自動で これで作る」を出し、対話の問いは出さず、要約と費用の行は JSON として読め、確認の行は読めない", async () => {
    const MARK = "MARK_SOURCE_FILE";
    const markedSource = `${MARK}する。件数を合計する。`;
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = markedSource.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const markedList = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: `${MARK}する`, position: spanOf(`${MARK}する`) },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(markedList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]),
    });
    const dir = `${directory}/answers-file-log`;
    const answersPath = "log-answers.json";
    const lines: string[] = [];

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({ "Q1-1": { choiceId: "c1" } }) : markedSource),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });

    const text = lines.join("\n");
    // 確認の内容（差分・書けないこと・既定で決めたこと）の見出しと、自動の 1 行が出る
    expect(text).toContain("元の依頼からの差分");
    expect(text).toContain("書けないこと");
    expect(text).toContain("既定で決めたこと（観点・値・理由）");
    expect(text).toContain(AUTO_BUILD_LINE);
    // 対話の「はい・いいえ」の問いは出ない
    expect(text).not.toContain("これで作る [y/n]");
    // 既定の値・理由に、依頼文の目印が出ない
    const defaultLines = lines.filter(
      (line) => line.includes("期間の条件を足さない") || line.includes("理由:"),
    );
    expect(defaultLines.join("\n")).not.toContain(MARK);

    // 確認の行は JSON として読めない（抽出の経路を壊さない）
    for (const line of lines) {
      if (
        line.includes("元の依頼") ||
        line.includes("書けないこと") ||
        line.includes("既定で決めたこと") ||
        line === AUTO_BUILD_LINE
      ) {
        expect(() => JSON.parse(line)).toThrow();
      }
    }
    // 計測の道具と同じ抽出で、要約の行の stop_reason・exit_code と、費用の行の合計が読める
    const { summary, planCost } = extractFromLog(lines);
    expect(summary?.stop_reason).toBeDefined();
    expect(typeof summary?.exit_code).toBe("number");
    expect(typeof planCost?.total_usd).toBe("number");
    expect(planCost?.total_usd).toBeGreaterThanOrEqual(0);
  });
});

// ── 確定できないとき ─────────────────────────────────────────────

describe("確定できないときは Build を流さず、0 でない終了コードになる（04 §2・§7）", () => {
  it("答えがどれも受け付けられなければ、上限まで往復して確定できない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      structured(QUESTIONS_THREE),
      structured(QUESTIONS_THREE),
    ]);
    const judge = createFakeJudge(catalogAnswers());
    const dir = `${directory}/cannot-confirm`;
    const answersPath = "bad-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");
    const lines: string[] = [];
    // 答えにも目印を入れる（往復の記録には残るが、診断と理由の行には出ない。Issue #397）
    const answerMark = "MARK_ANSWER_FREE";

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) =>
        path === answersPath
          ? JSON.stringify({
              // 1 往復目は目印つきの選択肢、2・3 往復目は存在しない選択肢——どれも採られない（Issue #405）
              "Q1-1": { choiceId: answerMark },
              "Q1-2": { choiceId: "nope" },
              "Q1-3": { choiceId: "nope" },
              "Q2-1": { choiceId: "nope" },
              "Q2-2": { choiceId: "nope" },
              "Q2-3": { choiceId: "nope" },
              "Q3-1": { choiceId: "nope" },
              "Q3-2": { choiceId: "nope" },
              "Q3-3": { choiceId: "nope" },
            })
          : SOURCE_TEXT,
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    // Build は流さない
    expect(spy).not.toHaveBeenCalled();
    // 往復の記録は残る（確定していない）
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    // 確定できなかった理由が記録に残る（Issue #397）
    expect(record.cannot_confirm).toEqual([{ source: "session", code: "round-trip-limit", path: "open_issues" }]);
    expect(record.failure).toBeUndefined();
    // 止まった理由の行に、分類（先頭の数件）が出る
    expect(lines.some((line) => line.includes("round-trip-limit"))).toBe(true);
    // 値が漏れない：答えの目印は、往復の記録には残るが、診断と理由の行には出ない
    expect(JSON.stringify(record.rounds)).toContain(answerMark);
    expect(JSON.stringify(record.cannot_confirm)).not.toContain(answerMark);
    expect(lines.join("\n")).not.toContain(answerMark);
  });

  it("段の失敗で止まると、plan-record に failure が入り、理由の行に分類が出る（Issue #397）", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured({ questions: "並びでない" }),
      structured({ questions: "並びでない" }),
    ]);
    const judge = createFakeJudge(catalogAnswers());
    const dir = `${directory}/stopped`;
    const answersPath = "empty-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("questions");
    expect(record.failure?.kind).toBe("malformed");
    expect(record.failure?.problems).toEqual([{ field: "questions", code: "shape" }]);
    expect(record.cannot_confirm).toBeUndefined();
    // 止まった理由の行に、分類が出る（値の中身は出ない）
    expect(lines.some((line) => line.includes("malformed") && line.includes("shape"))).toBe(true);
  });
});

// ── 一緒に閉じた事項と、依頼文で閉じた事項の記録（Issue #370）────────────

describe("往復の記録に、一緒に閉じた事項と依頼文で閉じた事項が残る（04 §3 P4・Issue #370）", () => {
  it("答えのファイルの形で、問いの一緒に閉じた事項の ID が記録に残る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(GROUPED_SURFACE_TWO),
      structured(GROUPED_QUESTIONS_ONE),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers(["A:Q1-1"]) });
    const dir = `${directory}/grouped-record`;
    const answersPath = "grouped-answers.json";

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) =>
        path === answersPath ? JSON.stringify({ "Q1-1": { choiceId: "c1" } }) : SOURCE_TEXT,
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // 問いごとの、一緒に閉じた事項の ID が残る
    expect(record.rounds[0]?.questions[0]?.also_closes).toEqual(["OI-2"]);
    // 依頼文で閉じた事項は無い
    expect(record.closed_by_source).toEqual([]);
  });

  it("対話の形で、依頼文で決めたことが確認の画面に出て、記録にも残る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SOURCE_CLOSURE_SURFACE_ONE),
      structured(SOURCE_CLOSURE_ONE),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers([]) });
    const dir = `${directory}/source-closure`;
    const terminal = fakeTerminal(["これで作る"]);
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      terminal,
      log: () => {},
    });

    // 確認の画面に、依頼文で決めたこと（事項・決めた中身・引用）が出る
    expect(
      terminal.out.some(
        (line) => line.includes("記録する内容を 1 行にする") && line.includes("タスクを記録する"),
      ),
    ).toBe(true);

    // 往復の記録に、依頼文で閉じた事項（ID・引用・決めた中身）が残る
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    expect(record.closed_by_source).toEqual([
      { issue_id: "OI-1", quote: "タスクを記録する", value: "記録する内容を 1 行にする" },
    ]);
    // 問いは 0 問（一緒に閉じた事項も無い）
    expect(record.rounds).toEqual([]);
    // 確定したので Build が流れる
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

// ── 上限を上げても、Plan のあとの Build の予算と締切の扱いは変わらない（Issue #399）──

describe("上限を上げても、Plan のあとの Build の予算と締切の扱いは変わらない（Issue #399）", () => {
  /** usage の欠けた構造化出力の記録（精算されず、予約が残る側） */
  const withoutUsage = (output: unknown) => ({ kind: "structured" as const, output, usage: undefined });

  it("Plan で usage の欠けた呼び出しがあると、Build の予算は「全体 − 使った額 − 残る予約」になる", async () => {
    const recording = createRecordingClient([
      withoutUsage(REQUIREMENT_LIST_OUTPUT),
      withoutUsage(REVERSE_CHECK_OUTPUT),
      withoutUsage(SURFACE_THREE),
      withoutUsage(QUESTIONS_THREE),
      // 差分点検（増えた要件）の P3 の応答（Issue #434）。usage の欠けた呼び出しの数え方を試す
      withoutUsage(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]) });
    const dir = `${directory}/reserved-budget`;
    const answersPath = "reserved-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--budget", "0.3"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({ "Q1-1": { choiceId: "c1" } }) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // usage が欠けた呼び出しは精算されないので、使った額は 0、予約だけが残る
    expect(record.spent_usd).toBe(0);
    expect(record.remaining_usd).toBeLessThan(record.budget_usd);
    // Build に渡る予算は、残高そのもの（全体 − 使った額 − 残る予約）
    expect(spy).toHaveBeenCalledTimes(1);
    const call = spy.mock.calls[0]?.[0];
    expect(call?.budgetUsd).toBeCloseTo(record.remaining_usd, 12);
    expect(call?.budgetUsd).toBeLessThan(record.budget_usd - record.spent_usd);
  });

  it("Plan に時間を使ったあとの Build が、締切を取り直さない", async () => {
    const recording = planThenBuildRecording();
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]) });
    const dir = `${directory}/deadline`;
    const answersPath = "deadline-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");
    let clock = 0;
    // 呼ぶたびに時計を進める偽物（Plan が時間を使うことを模す）
    const tickingClient: LlmClient = {
      callStructured: (request) => {
        clock += 1_000;
        return recording.client.callStructured(request);
      },
      callWithTools: (request) => {
        clock += 1_000;
        return recording.client.callWithTools(request);
      },
    };

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--deadline", "10"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({ "Q1-1": { choiceId: "c1" } }) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => tickingClient,
      makeLlmJudge: () => judge,
      now: () => clock,
      log: () => {},
    });

    // Plan に時間を使った（時計が進んだ）
    expect(clock).toBeGreaterThan(0);
    const call = spy.mock.calls[0]?.[0];
    // 締切は入口で 1 度だけ決めた値（開始 0 + 10 分）のまま——Build が取り直さない
    expect(call?.deadline).toBe(600_000);
  });
});

// ── 質問 ID と答えの ID を往復をまたいで一意にする（Issue #405）──────────────────

describe("往復をまたいで質問 ID が重ならない（Issue #405）", () => {
  /** 重大な事項 1 件の P3 の答え */
  const SURFACE_ONE = {
    ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "誰の分を数えるか", critical: true }],
    unwritable: [],
  };

  /** 未解決の事項 1 つへの P4 の答え（2 往復とも LLM が同じ `id`（Q-1）を返す） */
  const QUESTIONS_ONE = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI-1",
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

  it("対話の形で 2 往復を答えて確定し、記録の問いに版が載り、確定した仕様が Build に渡る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_ONE),
      structured(QUESTIONS_ONE),
      // 1 往復目は運用の指示で要件が増えない（差分点検の段は呼ばれない）
      structured(QUESTIONS_ONE),
      // 2 往復目で増えた要件の差分点検（Issue #434）
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q2-1"]),
      // 1 往復目の自由入力は運用の指示——要件にせず、事項を開いたまま残す（3 往復目に進ませない）
      [freeTextQuestionName("A:Q1-1")]: {
        kind: "choice",
        choice: "operational",
        probabilities: undefined,
        probability: undefined,
        confidence: 0.9,
      },
    });
    const dir = `${directory}/two-rounds`;
    const terminal = fakeTerminal([FREE_TEXT_INPUT, "運用で決める", "1", "これで作る"]);
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      terminal,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // 2 往復になり、問いの ID が往復をまたいで重ならない（1 往復目は Q1-1、2 往復目は Q2-1）
    expect(record.rounds.map((round) => round.questions.map((question) => question.id))).toEqual([
      ["Q1-1"],
      ["Q2-1"],
    ]);
    // 記録に版（revision）が載る
    expect(record.rounds.map((round) => round.questions.map((question) => question.revision))).toEqual([
      [1],
      [2],
    ]);
    // 答える役に渡った問いの数と、往復の記録の問いの数が一致する（黙って捨てる分岐が無い）
    const recordedQuestions = record.rounds.flatMap((round) => round.questions);
    const planQuestions = (spy.mock.calls[0]?.[0]?.plan?.inputs ?? []).filter(
      (input) => input.kind === "question",
    );
    expect(recordedQuestions).toHaveLength(planQuestions.length);
    // 対話の形で 2 往復を答えて確定し、確定した仕様が Build に渡る
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]?.plan?.plan_id).toBe("local-plan-0");
  });

  it("目印を含む重複 ID の応答で止まると、記録と停止の行に添字と分類だけが残り、ID の値と message が無い", async () => {
    const mark = "MARK_DUP_QQQ";
    const questionOf = (text: string) => ({
      id: `Q-${mark}`,
      openIssueId: "OI-1",
      text,
      choices: [
        { id: "c1", text: "全員" },
        { id: "c2", text: "自分のみ" },
      ],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    });
    const duplicated = { questions: [questionOf("問い a"), questionOf("問い b")] };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(duplicated),
      structured(duplicated),
    ]);
    const judge = createFakeJudge(catalogAnswers());
    const dir = `${directory}/duplicate-question-id`;
    const answersPath = "empty-answers.json";
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.problems).toEqual([{ field: "questions[1].id", code: "duplicate-question-id" }]);
    // 目印を含む重複 ID の値と、問題の message が、記録と停止の行のどこにも無い
    const recordText = JSON.stringify(record);
    expect(recordText).not.toContain(mark);
    expect(recordText).not.toContain("message");
    expect(lines.join("\n")).not.toContain(mark);
    expect(lines.join("\n")).toContain("duplicate-question-id");
  });
});

// ── 既定で決めたことの表示と記録（04 §3・Issue #408）───────────────────────

describe("既定で決めたことを、依頼文で決めたことと別の見出しで出し、記録に残す（04 §3・Issue #408）", () => {
  const MARK = "MARK_SOURCE_ZZZ";
  /** 依頼文の目印を含む 2 文。要件はそのまま引用する */
  const markedSource = `${MARK}する。件数を合計する。`;
  const spanOf = (quote: string) => {
    const start = markedSource.indexOf(quote);
    return { start, end: start + quote.length };
  };
  const markedList = {
    requirements: [
      { id: "R-1", text: "印を出せる", quote: `${MARK}する`, position: spanOf(`${MARK}する`) },
      { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };

  it("対話の形で、既定で決めたことが別の見出しで出て、P4 を呼ばずに確定し、記録の closed_by_default に残り、Build に渡る", async () => {
    const recording = createRecordingClient([
      structured(markedList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period", "current-period", "include-zero"] }),
      ...coverAnswers([]),
    });
    const dir = `${directory}/closed-by-default`;
    const terminal = fakeTerminal(["これで作る"]);
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      readFile: async () => markedSource,
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      terminal,
      log: () => {},
    });

    // 既定で決めたことが、依頼文で決めたことと別の見出しで出る
    expect(terminal.out.some((line) => line.includes("既定で決めたこと（観点・値・理由）"))).toBe(true);
    // 既定の値・理由に、依頼文の目印の文字列が出ない
    const defaultLines = terminal.out.filter((line) => line.includes("期間の条件を足さない") || line.includes("理由:"));
    expect(defaultLines.join("\n")).not.toContain(MARK);

    // 往復の記録：P4 を 1 回も呼ばず（rounds が空）、closed_by_default に事項 ID・観点 ID・値が残る
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    expect(record.rounds).toEqual([]);
    expect(record.closed_by_default).toEqual([
      { issue_id: "OI:catalog:R-1:period", facet_id: "period", value: "期間の条件を足さない" },
      { issue_id: "OI:catalog:R-1:current-period", facet_id: "current-period", value: "今の期間を含む" },
      { issue_id: "OI:catalog:R-1:include-zero", facet_id: "include-zero", value: "0 件の見出しも出す" },
    ]);
    // 既定の値に目印が出ない
    expect(JSON.stringify(record.closed_by_default)).not.toContain(MARK);

    // 既定を当てた仕様が Build に渡る
    expect(spy).toHaveBeenCalledTimes(1);
    const plan = spy.mock.calls[0]?.[0]?.plan;
    expect(plan).toBeDefined();
    const decisions = (plan?.decisions ?? []).map((decision) => decision.id);
    expect(decisions).toContain("D:default:OI:catalog:R-1:period");
  });

  it("確認で「やめる」なら、既定で決めていても Build を呼ばない", async () => {
    const recording = createRecordingClient([
      structured(markedList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["period"] }),
      ...coverAnswers([]),
    });
    const dir = `${directory}/closed-by-default-stop`;
    const terminal = fakeTerminal(["やめる"]);
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      readFile: async () => markedSource,
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      terminal,
      log: () => {},
    });

    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.confirmation).toBe("stop");
  });
});

// ── P1/P2 の往復ごとの内訳を plan-record に残す（Issue #430）────────────────

describe("P1/P2 の往復ごとの内訳を plan-record に残す（Issue #430）", () => {
  it("requirements_diagnosis に往復の数・種類・出どころの件数が残り、依頼文の目印が出ず、schema_version は変わらない", async () => {
    const mark = "MARK_SOURCE_DIAG";
    const source = `${mark}する。件数を合計する。`;
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    // R-2 は引用が原文に無く、位置も退避しているので、コードの落ち（引用なし・覆われない原文）を作る
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: `${mark}する`, position: spanOf(`${mark}する`) },
        { id: "R-2", text: "合計できる", quote: "件数を数える", position: { start: 0, end: 0 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    // 会話が挙げた、覆われていない部分（コードの落ちとは重ならない）
    const conversation = { uncovered: [{ start: 0, end: 2 }] };
    const recording = createRecordingClient([
      structured(list),
      structured(conversation),
      // 確かめ役が保つので、指摘は残る（Issue #967）。コードの落ちが残るので停止の前は確かめない
      structured(FINDING_MISSING),
      // 引用の不在のあとに覆いの落ちも残るので、Plan の経路は全体の作り直しへ進む（Issue #917）
      structured(list),
      structured(conversation),
    ]);
    const dir = `${directory}/requirements-diagnosis`;
    const answersPath = "diagnosis-answers.json";
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const record = await readPlanRecord(dir);
    // 引用の落ちが残るので、確定できない
    expect(record.outcome).toBe("cannot-confirm");
    // 版の文字列は今までどおり
    expect(record.schema_version).toBe(PLAN_CLI_RECORD_SCHEMA);
    // Issue #446：plan-record の stages に、段ごとの試行の終端と再試行の数が入る
    expect(record.stages.length).toBeGreaterThan(0);
    for (const stage of record.stages) {
      expect(Object.keys(stage.attempts).sort(), stage.stage).toEqual([...ATTEMPT_KEYS].sort());
      expect(Object.keys(stage.retries).sort(), stage.stage).toEqual([...RETRY_KEYS].sort());
    }
    // 往復は 2（初回 + やり直し）。種類ごと・出どころごとの件数が結果と一致する
    const expected = {
      quote_not_found: 1,
      position_mismatch: 0,
      uncovered_source: { code: 1, conversation: 1 },
    };
    // 条件の指摘の件数（Issue #948）。会話の指摘 1 件には詳細が無く、missing として数える
    const zeroKinds = {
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
    };
    const conditionFindings = {
      whole: { raw_count: 1, matched: 0, unbound: 0, missing: 1, invalid: 0, kinds: zeroKinds },
      remaining: { raw_count: 1, matched: 0, unbound: 0, missing: 1, invalid: 0, kinds: zeroKinds },
      other: { raw_count: 0, matched: 0, unbound: 0, missing: 0, invalid: 0, kinds: zeroKinds },
      orphans: 0,
    };
    // 文ごとの覆いと指摘の行（番号と有限の分類だけ。Issue #488）
    const expectedRound = {
      misses: expected,
      dropped_blank_misses: 0,
      sentence_count: 2,
      requirement_count: 2,
      sentences: [
        { sentence: 1, requirements: [1], framing: false },
        { sentence: 2, requirements: [], framing: false },
      ],
      miss_entries: [
        { kind: "quote-not-found", found_by: "code", sentences: [], requirements: [2], framing_overlap: false },
        { kind: "uncovered-source", found_by: "code", sentences: [2], requirements: [], framing_overlap: false },
        { kind: "uncovered-source", found_by: "conversation", sentences: [1], requirements: [1], framing_overlap: false },
      ],
      condition_findings: conditionFindings,
    };
    expect(record.requirements_diagnosis).toEqual({
      rounds: [
        { ...expectedRound, fix: "initial" },
        { ...expectedRound, fix: "whole-redo" },
      ],
      redone: true,
      unmet: expected,
      // 作り直しの前の確かめ 1 回。保ったので外した数は 0（Issue #967）
      finding_check: { excluded: 0, unchecked: 0, attempts: 1 },
    });
    // 値（依頼文の目印・原文の断片・位置）は、内訳にも記録のどこにも出ない
    expect(JSON.stringify(record.requirements_diagnosis)).not.toContain(mark);
    expect(JSON.stringify(record.requirements_diagnosis)).not.toContain("件数を");
    expect(JSON.stringify(record)).not.toContain(mark);
    expect(lines.join("\n")).not.toContain(mark);
  });
});

// ── P2 の覆いの落ちで止まった本を plan-record に残す（Issue #440）────────────

describe("覆われていない原文がやり直し後も残って止まった本を plan-record に残す（Issue #440）", () => {
  it("plan-record に cannot_confirm の理由と内訳が残り、依頼文の目印が出ず、Build を流さない", async () => {
    const mark = "MARK_UNCOVERED_SRC";
    // 3 文の原文。要件が前の 2 文を覆い、最後の 1 文が覆われていない（コードの落ち）
    const source = `${mark}を記録する。件数を合計する。印を出す。`;
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: `${mark}を記録する。`, position: spanOf(`${mark}を記録する。`) },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: spanOf("件数を合計する。") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const dir = `${directory}/uncovered-source-stop`;
    const answersPath = "uncovered-source-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: (line) => lines.push(line),
    });

    // Build を流さず、終了コードは 0 でない
    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    // 確定できない理由（値の中身を含まない）
    expect(record.cannot_confirm).toEqual([
      { source: "reverse-check", code: "uncovered-source", path: "source[*]" },
    ]);
    expect(record.failure).toBeUndefined();
    // 往復の記録の内訳（G1a）に、覆われていない原文の件数が残る
    expect(record.requirements_diagnosis.unmet).toEqual({
      quote_not_found: 0,
      position_mismatch: 0,
      uncovered_source: { code: 1, conversation: 0 },
    });
    // 値（依頼文の目印・原文の断片）は、理由・内訳・記録のどこにも出ない
    expect(JSON.stringify(record)).not.toContain(mark);
    expect(lines.join("\n")).not.toContain(mark);
  });
});

// ── 止まったときの内訳も plan-record に写る（Issue #430 の直し）──────────────

describe("止まったときの内訳も plan-record に写る（Issue #430 の直し）", () => {
  /** `failAt` 回目の構造化出力の呼び出しでだけ要求の誤りを投げる偽物の呼び出し */
  function clientThrowingAt(recorded: readonly RecordedCall[], failAt: number): LlmClient {
    const inner = createRecordingClient(recorded);
    let calls = 0;
    return {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        calls += 1;
        if (calls === failAt) {
          throw Object.assign(new Error("要求が不正です"), { kind: "invalidRequest", code: "invalid_json_schema" });
        }
        return inner.client.callStructured<T>(request);
      },
      async callWithTools(request: LlmToolRequest): Promise<LlmToolResponse> {
        return inner.client.callWithTools(request);
      },
    };
  }

  it("① のやり直しが成功したあと ①' で止まると、記録の redone が true になる", async () => {
    // 引用の落ちと覆いの落ちを作る一覧（やり直しが走る）
    const list = {
      requirements: [
        { id: "R-1", text: "記録できる", quote: "タスクを記録する", position: { start: 0, end: 8 } },
        { id: "R-2", text: "合計できる", quote: "件数を数える", position: { start: 0, end: 0 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const conversation = { uncovered: [{ start: 0, end: 2 }] };
    // 1: ①／2: ①'（落ちを作る）／3: 確かめ（保つ）／4: ① のやり直し／5: ①' のやり直しで要求の誤り
    const client = clientThrowingAt(
      [structured(list), structured(conversation), structured(FINDING_MISSING), structured(list)],
      5,
    );
    const dir = `${directory}/stopped-diagnosis`;
    const answersPath = "stopped-diagnosis-answers.json";
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.operation).toBe("reverse-check-redo");
    // ① のやり直しは成功しているので、止まった記録でも redone は true（Issue #430 の直し）
    expect(record.requirements_diagnosis.redone).toBe(true);
    expect(record.requirements_diagnosis.rounds).toHaveLength(1);
    // 止まったので、やり直し後に残った落ちの内訳は 0 のまま
    expect(record.requirements_diagnosis.unmet).toEqual({
      quote_not_found: 0,
      position_mismatch: 0,
      uncovered_source: { code: 0, conversation: 0 },
    });
    expect(lines.some((line) => line.includes("reverse-check-redo"))).toBe(true);
  });
});

// ── P3 の「書けない」の申告の点検を plan-record に残す（Issue #432）──────────────

describe("P3 の申告の点検を plan-record.json の surface_check に残す（Issue #432）", () => {
  /** 語彙の穴の申告 1 件（制約 ID は文書に実在する） */
  const SURFACE_ONE_CLAIM = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };

  it("受理された申告の件数と判定の記録が残り、Build に進む", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_ONE_CLAIM),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers([]),
      // Plan は仕分けと裏付けを飛ばし、再点検 1 回で決める（Issue #1050）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    const dir = `${directory}/surface-check`;
    const answersPath = "surface-check-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // 件数（受理 1・落とした 0・曖昧さへ 0・未点検 0）
    expect(record.surface_check.accepted).toBe(1);
    expect(record.surface_check.dropped).toBe(0);
    expect(record.surface_check.ambiguity).toBe(0);
    expect(record.surface_check.unchecked).toBe(0);
    // 最後まで点検し終えている
    expect(record.surface_check.completed).toBe(true);
    // 判定の記録（再点検の分類・根拠の 2 問。点検の番号・問いの ID・答え・確信度・モデルの版・adapter）
    expect(record.surface_check.judgments).toEqual([
      { check: 1, question_id: "plan-recheck-kind:0", answer: "vocabulary-hole", confidence: 0.9, model: "fake-judge", answered_by: "fake" },
      { check: 1, question_id: "plan-recheck-evidence:0", answer: "記録", confidence: 0.9, model: "fake-judge", answered_by: "fake" },
    ]);
    // 別ファイルの診断（`plan-surface-check.json`）に、申告 1 件の対応が残る
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.schema_version).toBe("musunest-factory/plan-surface-check/v1");
    expect(diagnostic.claims).toEqual([
      {
        check: 1,
        index: 0,
        requirement_id: "R-1",
        part: "部分",
        reason: "理由",
        constraint_ids: ["記録"],
        doc_version: "v1",
        stage: "recheck",
        classification: "vocabulary-hole",
        adapter: "fake",
        confidence: 0.9,
        evidence_id: "記録",
      },
    ]);
    // 確定したので Build が流れる
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("再点検の束が例外でも、聞き直しで答えが返れば確定し、診断に救われた印（束の例外）が残る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_ONE_CLAIM),
      ...recordedRunFromPlan(),
    ]);
    const answering = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers([]),
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    // 再点検の束（1 回目）だけ例外で返し、申告ごとの聞き直し（2 回目）は答える（Issue #1006・#1050）
    let recheckCalls = 0;
    const judge: Judge = {
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (Object.keys(request.questions).some((name) => name.startsWith("plan-recheck-"))) {
          recheckCalls += 1;
          if (recheckCalls === 1) throw new OpenAiAdapterError("timeout", "秘密の文");
        }
        return answering.judge(request);
      },
    };
    const dir = `${directory}/surface-check-retried`;
    const answersPath = "surface-check-retried-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    // 一時的な失敗で止めず、聞き直しで受理事項として確定まで進む
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    expect(record.surface_check.accepted).toBe(1);
    expect(record.surface_check.unchecked).toBe(0);
    expect(recheckCalls).toBe(2);
    // 診断ファイルには、束の例外の段・出どころ・種類（救われた印）が残る
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.claims[0]).toMatchObject({
      index: 0,
      stage: "recheck",
      classification: "vocabulary-hole",
      evidence_id: "記録",
      bundle_failures: [{ stage: "recheck", origin: "llm", kind: "timeout" }],
    });
    // 答えが返ったので、未点検の例外の欄は持たない。文も載らない
    expect(diagnostic.claims[0]).not.toHaveProperty("unchecked_origin");
    expect(diagnostic.claims[0]).not.toHaveProperty("unchecked_kind");
    expect(JSON.stringify(diagnostic)).not.toContain("秘密の文");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("未点検が残れば、Build を呼ばず終了コードが 0 でなく、cannot_confirm に surface-check の理由が残る", async () => {
    const MARK = "MARK_SURFACE_ZZZ";
    const surface = {
      ambiguities: [],
      unwritable: [
        {
          id: "U-0",
          requirementId: "R-1",
          part: `${MARK}の部分`,
          constraintIds: ["記録"],
          reason: `${MARK}の理由`,
          alternative: `${MARK}の代案`,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // 裏付けが「書いていない」→ 未点検
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceSupportQuestionName(0)]: choice("not-stated", 0.9),
      // 再点検（Luna）も根拠が取れない → 未点検（根拠不足）のまま
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice(SURFACE_RECHECK_NO_EVIDENCE, 0.9),
    });
    const dir = `${directory}/surface-check-unchecked`;
    const answersPath = "surface-check-unchecked-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });

    // Build を呼ばず、終了コードは 0 でない
    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    // 確定できない理由に、surface-check の理由（点検の番号つき）が残る
    expect(record.cannot_confirm).toEqual([
      { source: "surface-check", code: "not-stated", path: "unwritable[0]", check: 1 },
    ]);
    expect(record.surface_check.unchecked).toBe(1);
    // 値（部分の文・理由・制約 ID）は、理由にも停止の行にも出ない
    expect(JSON.stringify(record.cannot_confirm)).not.toContain(MARK);
    expect(lines.join("\n")).not.toContain(MARK);
    expect(lines.some((line) => line.includes("not-stated"))).toBe(true);
  });

  it("再点検の前に予算が尽きると、申告は「未実行」のまま残る（completed は false）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const surface = {
      ambiguities: [],
      unwritable: [
        { id: "U-0", requirementId: "R-1", part: "部分 0", constraintIds: ["記録"], reason: "理由 0", alternative: "代案 0" },
        { id: "U-1", requirementId: "R-2", part: "部分 1", constraintIds: ["合計"], reason: "理由 1", alternative: "代案 1" },
      ],
    };
    // 洗い出しの応答で予算を使い切る → 再点検の予約が失敗する
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface, hugeUsage),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers([]) });
    const dir = `${directory}/surface-check-partial`;
    const answersPath = "surface-check-partial-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--budget", "1"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("surface-check");
    expect(record.failure?.kind).toBe("budget");
    // 再点検の前に止まったので、件数も判定の行も空で、完了の印は偽（Issue #1050）
    expect(record.surface_check.completed).toBe(false);
    expect(record.surface_check.accepted).toBe(0);
    expect(record.surface_check.dropped).toBe(0);
    expect(record.surface_check.judgments).toEqual([]);
    // 途中停止でも、申告 1 件ずつの診断が別ファイルに残る（どちらも「未実行」）
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.claims).toEqual([
      expect.objectContaining({ index: 0, stage: "unexecuted", classification: "unexecuted" }),
      expect.objectContaining({ index: 1, stage: "unexecuted", classification: "unexecuted" }),
    ]);
  });

  it("最初の判定の予約が失敗しても、診断ファイルに全申告が未実行で残る（申告 0 件と区別できる）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const surface = {
      ambiguities: [],
      unwritable: [
        { id: "U-0", requirementId: "R-1", part: "部分 0", constraintIds: ["記録"], reason: "理由 0", alternative: "代案 0" },
        { id: "U-1", requirementId: "R-2", part: "部分 1", constraintIds: ["合計"], reason: "理由 1", alternative: "代案 1" },
      ],
    };
    // surface の応答で予算を使い切る → surface-check の最初の判定の予約が失敗する
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surface, hugeUsage),
    ]);
    const judge = createFakeJudge(catalogAnswers());
    const dir = `${directory}/surface-check-unexecuted`;
    const answersPath = "surface-check-unexecuted-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--budget", "1"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("surface-check");
    expect(record.failure?.kind).toBe("budget");
    // 全申告が「未実行」で別ファイルに残る（申告が無かった場合と区別できる）
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.claims).toEqual([
      expect.objectContaining({ index: 0, requirement_id: "R-1", stage: "unexecuted", classification: "unexecuted", doc_version: "v1" }),
      expect.objectContaining({ index: 1, requirement_id: "R-2", stage: "unexecuted", classification: "unexecuted", doc_version: "v1" }),
    ]);
  });
});

// ── Issue #434：差分点検の記録と、2 往復目に差分の事項が聞かれる道 ───────────────

describe("差分点検の記録を残し、答えのファイルの形で 2 往復目に差分の事項が聞かれる（04 §7・Issue #434）", () => {
  /** 差分点検の洗い出しが返す、重大な事項 1 件（差分の要件に由来する） */
  const DIFF_CRITICAL = {
    ambiguities: [{ id: "OI-diff", requirementId: "R:A:Q1-1", text: "差分で開いた重大な事項", critical: true }],
    unwritable: [],
  };
  /** 2 往復目に聞く、差分の事項への問い（ID はコードが組み直す） */
  const QUESTIONS_DIFF = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI-diff",
        text: "差分の事項をどうしますか",
        choices: [
          { id: "c1", text: "こちら" },
          { id: "c2", text: "あちら" },
        ],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
    ],
  };

  it("往復の記録に差分点検の回数と件数が残り、依頼文・答えの目印が出ず、2 往復目に差分の事項が聞かれて確定する", async () => {
    const sourceMark = "MARK_SOURCE_DIFF";
    const answerMark = "MARK_ANSWER_DIFF";
    const source = `${sourceMark}する。件数を合計する。`;
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: `${sourceMark}する`, position: spanOf(`${sourceMark}する`) },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      // 1 往復目の差分点検：重大な事項を開く（Issue #434）
      structured(DIFF_CRITICAL),
      // 2 往復目：差分の事項への問い
      structured(QUESTIONS_DIFF),
      // 2 往復目の差分点検：もう開かない
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3", "A:Q2-1"]),
      // 1 往復目の自由入力（目印つき）は新しい要件——要件の文になる（記録の差分点検には出ない）
      [freeTextQuestionName("A:Q1-1")]: {
        kind: "choice",
        choice: "new-requirement",
        probabilities: undefined,
        probability: undefined,
        confidence: 0.9,
      },
    });
    const dir = `${directory}/diff-review-record`;
    const answersPath = "diff-review-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) =>
        path === answersPath ? JSON.stringify({ "Q1-1": { freeText: answerMark } }) : source,
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // 差分点検の記録（1 往復目は 3 件増えて 1 件開き、2 往復目は 1 件増えた。値ではなく件数）
    expect(record.diff_reviews).toEqual([
      { round: 1, added: 3, open_issues: 1, accepted_unwritable: 0, out_of_scope: NO_CLI_OUT_OF_SCOPE, inherit: cliInherit({ no_parent: 3, open_by_source: { surface: 1 } }) },
      { round: 2, added: 1, open_issues: 0, accepted_unwritable: 0, out_of_scope: NO_CLI_OUT_OF_SCOPE, inherit: cliInherit({ no_parent: 1 }) },
    ]);
    // 依頼文・答えの目印は、差分点検の記録に出ない
    expect(JSON.stringify(record.diff_reviews)).not.toContain(sourceMark);
    expect(JSON.stringify(record.diff_reviews)).not.toContain(answerMark);
    // 2 往復目に、差分の事項が聞かれて確定する
    expect(record.rounds[1]?.questions[0]?.open_issue_id).toBe("OI-diff");
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

// ── Issue #434：差分点検でも、途中停止・未点検の記録を plan-record に残す ─────────

describe("差分点検でも、受理・未点検・途中停止の記録を plan-record に残す（Issue #432・#434）", () => {
  /** 差分の洗い出しが返す、書けない申告 1 件（差分の要件に由来する。制約 ID は文書に実在する） */
  const DIFF_UNWRITABLE = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R:A:Q1-1", part: "差分の部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
    ],
  };
  /** 差分の洗い出しが返す、書けない申告 2 件 */
  const DIFF_TWO = {
    ambiguities: [],
    unwritable: [
      { id: "U-0", requirementId: "R:A:Q1-1", part: "部分 0", constraintIds: ["記録"], reason: "理由 0", alternative: "代案 0" },
      { id: "U-1", requirementId: "R:A:Q1-1", part: "部分 1", constraintIds: ["合計"], reason: "理由 1", alternative: "代案 1" },
    ],
  };

  it("差分の点検で受理された申告が、surface_check と診断ファイルに積まれ、Build に進む", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      structured(DIFF_UNWRITABLE),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]),
      // Plan は仕分けと裏付けを飛ばし、再点検 1 回で決める（Issue #1050）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    const dir = `${directory}/diff-accepted`;
    const answersPath = "diff-accepted-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // 差分の受理が surface_check に積まれる（初回は申告 0 件）
    expect(record.surface_check.accepted).toBe(1);
    expect(record.surface_check.completed).toBe(true);
    expect(record.surface_check.judgments.map((judgment) => judgment.question_id)).toEqual([
      "plan-recheck-kind:0",
      "plan-recheck-evidence:0",
    ]);
    expect(record.diff_reviews).toEqual([{ round: 1, added: 3, open_issues: 0, accepted_unwritable: 1, out_of_scope: NO_CLI_OUT_OF_SCOPE, inherit: cliInherit({ no_parent: 3 }) }]);
    // 別ファイルの診断に、差分の申告 1 件が残る
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.claims).toEqual([
      expect.objectContaining({ index: 0, requirement_id: "R:A:Q1-1", stage: "recheck", classification: "vocabulary-hole" }),
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("差分の点検で未点検が残れば、surface_check に積み、Build を呼ばない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      structured(DIFF_UNWRITABLE),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]),
      [surfaceTriageQuestionName(0)]: choice("vocabulary-hole", 0.9),
      // 裏付けが「書いていない」→ 再点検へ回す。落とし先（Luna）の問いには答えが無いので、
      // 再点検の呼び出しは例外で返る（Issue #995：符号を judge-call-failed にする）
      [surfaceSupportQuestionName(0)]: choice("not-stated", 0.9),
    });
    const dir = `${directory}/diff-unchecked`;
    const answersPath = "diff-unchecked-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    expect(record.surface_check.unchecked).toBe(1);
    expect(record.surface_check.accepted).toBe(0);
    // 差分点検は 2 回目の点検（初回は申告 0 件）なので、点検の番号は 2。
    // 再点検の呼び出しが（申告ごとの聞き直しでも）例外で返ったので、符号は判定の「不明」と分けた
    // judge-call-failed（Issue #995）
    expect(record.cannot_confirm).toEqual([
      { source: "surface-check", code: "judge-call-failed", path: "unwritable[0]", check: 2 },
    ]);
  });

  it("差分の点検の最初の予約が失敗しても、件数と未実行の診断が plan-record に残る（completed は false）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      // 差分の洗い出しの応答で予算を使い切る → 差分の申告の点検の最初の予約が失敗する
      structured(DIFF_UNWRITABLE, hugeUsage),
    ]);
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]) });
    const dir = `${directory}/diff-unexecuted`;
    const answersPath = "diff-unexecuted-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--budget", "1"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("surface-check");
    expect(record.failure?.kind).toBe("budget");
    expect(record.surface_check.completed).toBe(false);
    expect(record.surface_check.accepted).toBe(0);
    // 開始時に積んだ差分点検の記録が残る（停止した往復も数える）
    expect(record.diff_reviews).toEqual([{ round: 1, added: 3, open_issues: 0, accepted_unwritable: 0, out_of_scope: NO_CLI_OUT_OF_SCOPE, inherit: cliInherit({ no_parent: 3 }) }]);
    // 全申告が「未実行」で別ファイルに残る
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.claims).toEqual([
      expect.objectContaining({ index: 0, requirement_id: "R:A:Q1-1", stage: "unexecuted", classification: "unexecuted" }),
    ]);
  });

  it("差分の点検の再点検の前に予算が尽きると、申告は「未実行」のまま残る（completed は false）", async () => {
    const hugeUsage: LlmUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 10_000_000,
      reasoningTokens: 0,
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      // 差分の洗い出しの応答で予算を使い切る → 差分の申告の再点検の予約が失敗する
      structured(DIFF_TWO, hugeUsage),
    ]);
    const inner = createFakeJudge({ ...catalogAnswers(), ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]) });
    const judge: Judge = { judge: (request) => inner.judge(request) };
    const dir = `${directory}/diff-partial`;
    const answersPath = "diff-partial-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--budget", "1"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("surface-check");
    expect(record.failure?.kind).toBe("budget");
    // 再点検の前に止まったので、件数も判定の行も空で、完了の印は偽（Issue #1050）
    expect(record.surface_check.completed).toBe(false);
    expect(record.surface_check.accepted).toBe(0);
    expect(record.surface_check.dropped).toBe(0);
    expect(record.surface_check.judgments).toEqual([]);
    expect(record.diff_reviews).toEqual([{ round: 1, added: 3, open_issues: 0, accepted_unwritable: 0, out_of_scope: NO_CLI_OUT_OF_SCOPE, inherit: cliInherit({ no_parent: 3 }) }]);
    // 全申告が「未実行」で別ファイルに残る
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.claims.map((claim) => [claim.stage, claim.classification])).toEqual([
      ["unexecuted", "unexecuted"],
      ["unexecuted", "unexecuted"],
    ]);
  });
});

// ── Issue #434：点検の番号を plan-record に残し、どの点検かを一意に引く ──────────

describe("点検の番号を plan-record に残し、判定・診断を一意に引く（Issue #434）", () => {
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
  /** 初回の洗い出し：曖昧さ 3 件と、書けない申告 1 件（添字 0） */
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
  const DIFF_CLAIM = {
    ambiguities: [],
    unwritable: [
      { id: "U-1", requirementId: "R:A:Q2-1", part: "差分の部分", constraintIds: ["合計"], reason: "理由", alternative: "代案" },
    ],
  };

  it("初回と差分が同じ添字 0 を使い、申告 0 件の点検と途中停止を挟んでも、記録の対応が失われない", async () => {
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
      structured(SURFACE_CLEAR),
      structured({ questions: [questionOf("OI-2", "Q-1"), questionOf("OI-3", "Q-2")] }),
      // 2 往復目の差分（点検 3。予算を使い切って、最初の予約が失敗して止まる）
      structured(DIFF_CLAIM, hugeUsage),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      // Plan は仕分けと裏付けを飛ばし、再点検 1 回で決める（Issue #1050）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    const dir = `${directory}/check-number`;
    const answersPath = "check-number-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath, "--budget", "1"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) =>
        path === answersPath
          ? JSON.stringify({
              // 1 往復目：Q1-1 だけ受理し、Q1-2・Q1-3 は存在しない選択肢で断る（事項を開いたまま残す）
              "Q1-1": { choiceId: "c1" },
              "Q1-2": { choiceId: "nope" },
              "Q1-3": { choiceId: "nope" },
              // 2 往復目：Q2-1 だけ受理し、Q2-2 は断る
              "Q2-1": { choiceId: "c1" },
              "Q2-2": { choiceId: "nope" },
            })
          : SOURCE_TEXT,
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("surface-check");
    expect(record.failure?.kind).toBe("budget");
    // 判定は、点検の番号（1=初回）つき。再点検の 2 問が点検 1 に残る
    expect(record.surface_check.judgments.map((judgment) => [judgment.check, judgment.question_id])).toEqual([
      [1, "plan-recheck-kind:0"],
      [1, "plan-recheck-evidence:0"],
    ]);
    expect(record.surface_check.completed).toBe(false);
    // 診断も点検の番号つき。申告 0 件の点検（2）は空、途中停止の点検（3）は未実行
    const diagnostic = await readSurfaceCheck(dir);
    expect(diagnostic.claims.map((claim) => [claim.check, claim.index, claim.classification])).toEqual([
      [1, 0, "vocabulary-hole"],
      [3, 0, "unexecuted"],
    ]);
    // 差分点検の記録は往復ごとに 2 件（停止した往復も数える）
    expect(record.diff_reviews).toEqual([
      { round: 1, added: 1, open_issues: 0, accepted_unwritable: 0, out_of_scope: NO_CLI_OUT_OF_SCOPE, inherit: cliInherit({ no_parent: 1 }) },
      { round: 2, added: 1, open_issues: 0, accepted_unwritable: 0, out_of_scope: NO_CLI_OUT_OF_SCOPE, inherit: cliInherit({ no_parent: 1 }) },
    ]);
  });
});

// ── Issue #434・§3：重複の除外と分類を plan-record に残す（値は転記しない）────────

describe("差分点検・§3：受理済み申告の再申告を除いた記録を保存する（値は転記しない。Issue #434）", () => {
  /** 問い 1 つを手で作る */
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
  const MARK = "MARK_DUP_VALUE";
  /** 初回に受理される申告（部分・理由・代案に目印を入れる） */
  const accepted = {
    id: "U-0",
    requirementId: "R-1",
    part: `${MARK}の部分`,
    constraintIds: ["記録", "合計"],
    reason: `${MARK}の理由`,
    alternative: `${MARK}の代案`,
  };
  const base = {
    ambiguities: [{ id: "OI-1", requirementId: "R-1", text: "曖昧", critical: true }],
    unwritable: [accepted],
  };

  it("正確な再申告を除いた件数と分類が保存され、値（部分・理由・代案・要件 ID）は転記されない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(base),
      structured({ questions: [questionOf("OI-1", "Q-1")] }),
      // 同じ部分・理由・代案の再申告（申告 ID だけ変えてある）
      structured({ ambiguities: [], unwritable: [{ ...accepted, id: "U-dup" }] }),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1"]),
      // Plan は仕分けと裏付けを飛ばし、再点検 1 回で決める（Issue #1050）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    const dir = `${directory}/dedup-record`;
    const answersPath = "dedup-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    expect(record.diff_reviews).toEqual([
      {
        round: 1,
        added: 1,
        open_issues: 0,
        accepted_unwritable: 0,
        out_of_scope: {
          scanned: true,
          claims: 1,
          ambiguities: 0,
          deduped: 1,
          rejected_claims: 0,
          rejected_ambiguities: 0,
          kinds: [
            { kind: "source", claims: 1, ambiguities: 0 },
            { kind: "previous-answer", claims: 0, ambiguities: 0 },
            { kind: "alternative", claims: 0, ambiguities: 0 },
            { kind: "unknown", claims: 0, ambiguities: 0 },
            { kind: "unclassified", claims: 0, ambiguities: 0 },
          ],
          deduped_indexes: [0],
        },
        inherit: cliInherit({ no_parent: 1 }),
      },
    ]);
    // 値（部分・理由・代案・要件 ID）は、新しい記録（diff_reviews）に転記されない
    expect(JSON.stringify(record.diff_reviews)).not.toContain(MARK);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("正確な再申告と未知が同時にあるときは、段ごと止まり、識別した重複件数も保存される", async () => {
    const unknown = { id: "U-x", requirementId: "R:unknown", part: `${MARK}の部分`, constraintIds: ["記録"], reason: "理由", alternative: "代案" };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(base),
      structured({ questions: [questionOf("OI-1", "Q-1")] }),
      // 1 試行目と、対象の照合で落ちたときのやり直し（2 試行目）の両方に同じ応答を返す（Issue #484）
      structured({ ambiguities: [], unwritable: [{ ...accepted, id: "U-dup" }, unknown] }),
      structured({ ambiguities: [], unwritable: [{ ...accepted, id: "U-dup" }, unknown] }),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1"]),
      // Plan は仕分けと裏付けを飛ばし、再点検 1 回で決める（Issue #1050）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    const dir = `${directory}/dedup-stop`;
    const answersPath = "dedup-stop-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("surface");
    expect(record.failure?.kind).toBe("unmet");
    const out = record.diff_reviews[0]?.out_of_scope;
    expect(out?.claims).toBe(2);
    expect(out?.deduped).toBe(1);
    expect(out?.rejected_claims).toBe(1);
    expect(out?.deduped_indexes).toEqual([0]);
    expect(out?.kinds.find((entry) => entry.kind === "unknown")?.claims).toBe(1);
    // 照合まで届いた試行の記録（版 2・試行 1 と 2。断った申告 1・分類は未知。値は入れない。Issue #484）
    const unknownKindCounts = [
      { kind: "source", claims: 0, ambiguities: 0 },
      { kind: "previous-answer", claims: 0, ambiguities: 0 },
      { kind: "alternative", claims: 0, ambiguities: 0 },
      { kind: "unknown", claims: 1, ambiguities: 0 },
      { kind: "unclassified", claims: 0, ambiguities: 0 },
    ];
    expect(record.surface_target_attempts).toEqual([
      { check: 2, attempt: 1, result: "target", rejected_claims: 1, rejected_ambiguities: 0, kinds: unknownKindCounts },
      { check: 2, attempt: 2, result: "target", rejected_claims: 1, rejected_ambiguities: 0, kinds: unknownKindCounts },
    ]);
    // 値は、記録（diff_reviews）にも停止の行にも出ない
    expect(JSON.stringify(record.diff_reviews)).not.toContain(MARK);
    expect(JSON.stringify(record.surface_target_attempts)).not.toContain(MARK);
    expect(lines.join("\n")).not.toContain(MARK);
  });

  it("制約検査で止まっても、対象外の集合・分類と識別済みの件数を保存する（D1）", async () => {
    const empty = { id: "U-empty", requirementId: "R:unknown", part: "部分", constraintIds: [], reason: "理由", alternative: "代案" };
    const outAmbiguity = { id: "OI-old", requirementId: "R-1", text: "古い曖昧", critical: true };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(base),
      structured({ questions: [questionOf("OI-1", "Q-1")] }),
      structured({ ambiguities: [outAmbiguity], unwritable: [{ ...accepted, id: "U-dup" }, empty] }),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1"]),
      // Plan は仕分けと裏付けを飛ばし、再点検 1 回で決める（Issue #1050）
      [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
      [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
    });
    const dir = `${directory}/dedup-constraint-stop`;
    const answersPath = "dedup-constraint-stop-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => SAMPLE_DOCUMENTS,
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.stage).toBe("surface");
    expect(record.failure?.kind).toBe("unmet");
    expect(record.failure?.problems).toEqual([{ field: "unwritable[1].constraintIds", code: "constraint-id-missing" }]);
    // 制約検査で止まっても、対象外の集合・分類と、識別済みの重複件数（原添字つき）が保存される
    const out = record.diff_reviews[0]?.out_of_scope;
    expect(out?.scanned).toBe(true);
    expect(out?.claims).toBe(2);
    expect(out?.ambiguities).toBe(1);
    expect(out?.deduped).toBe(1);
    expect(out?.rejected_claims).toBe(1);
    expect(out?.rejected_ambiguities).toBe(1);
    expect(out?.deduped_indexes).toEqual([0]);
    expect(out?.kinds.find((entry) => entry.kind === "source")).toEqual({ kind: "source", claims: 1, ambiguities: 1 });
    expect(out?.kinds.find((entry) => entry.kind === "unknown")?.claims).toBe(1);
    // 値は転記されない
    expect(JSON.stringify(record.diff_reviews)).not.toContain(MARK);
  });
});

// ── Issue #460：同じ ID の開いている事項の行の衝突を、値を含めずに plan-record に残す ──────────

describe("同じ ID の開いている事項の行の衝突を、値を含めずに plan-record に残す（Issue #460・#464）", () => {
  it("衝突した ID の件数・行の件数・帰属・0 行の件数・版が残り、duplicate-open-issue が other に消えず、値は転記されない", async () => {
    const mark = "MARK_CONFLICT_ZZZ";
    // 要件の ID が重複しているので、目録が同じ ID の行を 2 行作り、足す時点で衝突する
    // （Issue #887 のあと、同一応答内の同じ ID は P3 の形の検査で断られるため、衝突の記録はこちらで作る）
    const duplicateRequirementList = {
      requirements: [
        { id: "R-1", text: `${mark}を記録できる`, quote: "タスクを記録する", position: { start: 0, end: 8 } },
        { id: "R-1", text: "件数を合計できる", quote: "件数を合計する", position: { start: 9, end: 16 } },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(duplicateRequirementList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
    ]);
    const judge = createFakeJudge({ ...catalogUnspecifiedFor({ "R-1": ["period"] }, ["R-1"]) });
    const dir = `${directory}/open-issue-conflict`;
    const answersPath = "conflict-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    // Build を流さない
    expect(spy).not.toHaveBeenCalled();
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    // 新しい有限の分類は other に消えない
    expect(record.cannot_confirm).toEqual([{ source: "session", code: "duplicate-open-issue", path: "open_issues" }]);
    // 衝突の記録（件数と分類と版だけ。0 行の件数も残る）
    expect(record.open_issue_conflicts).toEqual({
      ids: 1,
      rows: [{ existing: "catalog", added: "catalog", count: 1 }],
      // 帰属の組（由来・状態・今回か以前か。足した順によらない）
      attribution: [
        {
          first: { origin: "catalog", status: "open", current: true },
          second: { origin: "catalog", status: "open", current: true },
          count: 1,
        },
      ],
      empty_targets: 0,
      round: 1,
    });
    // 新しい記録に、事項 ID・要件 ID・文の目印が出ない
    const conflictsText = JSON.stringify(record.open_issue_conflicts);
    expect(conflictsText).not.toContain(mark);
    expect(conflictsText).not.toContain("OI:catalog");
    expect(conflictsText).not.toContain("R-1");
    // 使い回しの記録は、この衝突（コードが作った重複した行）では空
    expect(record.surface_id_reuse).toEqual([]);
    // もともと値を保存する既存の欄は変えない（問いの事項 ID・一緒に閉じる ID・答えの本文の形はそのまま）
    expect(record.rounds).toEqual([]);
    expect(record.closed_by_default).toEqual([]);
    expect(record.closed_by_source).toEqual([]);
    expect(record.diff_reviews).toEqual([]);
    // 照合を渡した点検（差分の洗い出し）が無ければ、照合の試行の記録は空（Issue #484）
    expect(record.surface_target_attempts).toEqual([]);
  });
});

// ── Issue #461：引き継いだ観点の記録を plan-record に残す（値は転記しない）──────────────

describe("差分点検：引き継いだ観点の記録を plan-record に残す（04 §7・Issue #461）", () => {
  it("引き継いだ件数（種類・観点 ID）・親なし・親が複数・根拠が引けなかった件数（分類別）・開いた事項の出どころが残り、事項 ID・要件 ID・文・答えの目印は出ない", async () => {
    const sourceMark = "MARK_SOURCE_INHERIT";
    const answerMark = "MARK_ANSWER_INHERIT";
    const source = `${sourceMark}する。件数を合計する。`;
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: `${sourceMark}する`, position: spanOf(`${sourceMark}する`) },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const inheritQuestions = {
      questions: [
        {
          id: "Q-1",
          openIssueId: "OI:catalog:R-1:aggregation",
          text: "どう数えますか",
          choices: [
            { id: "c1", text: `${answerMark}を数える` },
            { id: "c2", text: "自分のみ数える" },
          ],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
      structured(inheritQuestions),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor(
        { "R-1": ["aggregation"], "R:A:Q1-1": ["aggregation"] },
        ["R-1", "R-2", "R:A:Q1-1"],
      ),
      ...coverAnswers(["A:Q1-1"]),
    });
    const dir = `${directory}/inherit-record`;
    const answersPath = "inherit-answers.json";
    const spy = vi.spyOn(runModule, "runGeneration");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    expect(record.diff_reviews).toHaveLength(1);
    // 引き継ぎの記録は、件数と有限の分類だけ（種類・観点 ID・出どころ別の件数）
    expect(record.diff_reviews[0]?.inherit).toEqual({
      facets: [{ kind: "a", facet_id: "aggregation", count: 1 }],
      no_parent: 0,
      multiple_parents: 0,
      unresolved: [
        { kind: "missing", count: 0 },
        { kind: "multiple", count: 0 },
        { kind: "mismatch", count: 0 },
      ],
      open_by_source: [
        { source: "catalog", count: 0 },
        { source: "surface", count: 0 },
        { source: "surface-check", count: 0 },
      ],
    });
    // 新しい記録に、事項 ID・要件 ID・文・答えの目印が出ない
    const inheritText = JSON.stringify(record.diff_reviews[0]?.inherit);
    expect(inheritText).not.toContain("OI:");
    expect(inheritText).not.toContain("R-1");
    expect(inheritText).not.toContain("R:A:");
    expect(inheritText).not.toContain(sourceMark);
    expect(inheritText).not.toContain(answerMark);
    // もともと値を持つ既存の欄は対象外——引き継ぎの記録は新しい欄だけに留まる
    expect(record.rounds).toHaveLength(1);
    expect(record.closed_by_default).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

// ── Issue #464：使い回しで断った応答を、plan-record の新しい欄に残す ──────────────────

describe("使い回しで断った応答を、plan-record の新しい欄に残す（04 §7・Issue #464）", () => {
  /** 目録の period を未指定にする（コード作の事項 OI:catalog:R-1:period が、P3 に見せた ID になる） */
  const reuseJudge = () =>
    createFakeJudge({ ...catalogUnspecifiedFor({ "R-1": ["period"] }), ...coverAnswers([]) });

  /** 見せた ID（目録の開いている事項。仮の既定にも同じ ID が入る）を使い回した応答 */
  const reuseSurface = (mark = "MARK_REUSE_ZZZ") => ({
    ambiguities: [{ id: "OI:catalog:R-1:period", requirementId: "R-1", text: `${mark}の事項`, critical: false }],
    unwritable: [],
  });

  /** CLI を 1 回回して、plan-record を読む */
  async function runPlanOnce(dir: string, recording: ReturnType<typeof createRecordingClient>) {
    const answersPath = "answers.json";
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => reuseJudge(),
      now: () => 0,
      log: () => {},
    });
    return { code, record: await readPlanRecord(dir) };
  }

  it("1 回断って成功：断った件の記録（版・試行・応答の数・異なる数・提示元ごとの数）が残り、failure が無い", async () => {
    const mark = "MARK_REUSE_ZZZ";
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(reuseSurface(mark)),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const { record } = await runPlanOnce(`${directory}/id-reuse-confirmed`, recording);

    expect(record.outcome).toBe("confirmed");
    // 確定したので failure が無い
    expect(record.failure).toBeUndefined();
    // 版 1・試行 1。同じ ID が目録と仮の既定の両方に当たるので、両方に数える
    expect(record.surface_id_reuse).toEqual([
      {
        check: 1,
        attempt: 1,
        responses: 1,
        distinct_ids: 1,
        by_source: [
          { source: "catalog", count: 1 },
          { source: "defaults", count: 1 },
          { source: "inherited", count: 0 },
          { source: "decisions", count: 0 },
          { source: "existing", count: 0 },
        ],
      },
    ]);
    // 新しい欄に、事項 ID と文の目印が出ない
    const text = JSON.stringify(record.surface_id_reuse);
    expect(text).not.toContain(mark);
    expect(text).not.toContain("OI:catalog");
    expect(text).not.toContain("R-1");
  });

  it("2 回断って malformed：outcome は stopped、failure.kind は malformed、problems[].code は issue-id-reused", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(reuseSurface()),
      structured(reuseSurface()),
    ]);
    const { code, record } = await runPlanOnce(`${directory}/id-reuse-malformed`, recording);

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(record.outcome).toBe("stopped");
    expect(record.failure?.kind).toBe("malformed");
    expect(record.failure?.problems?.some((problem) => problem.code === "issue-id-reused")).toBe(true);
    // 版 1・試行 1 と 2 の両方が残る
    expect(record.surface_id_reuse.map((entry) => entry.attempt)).toEqual([1, 2]);
    expect(record.surface_id_reuse.every((entry) => entry.check === 1 && entry.distinct_ids === 1)).toBe(true);
  });

  it("断ったあとに途中で止まったときは、実際の最終の分類（制約の未達）を保ち、issue-id-reused に置き換えない。断った履歴は別の欄に残る", async () => {
    // 1 回目：使い回しで断る。2 回目：形は正しいが、制約 ID が無い（制約の検査で未達）
    const badConstraint = {
      ambiguities: [],
      unwritable: [
        { id: "U-1", requirementId: "R-2", part: "部分", constraintIds: [], reason: "理由", alternative: "代わり" },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(reuseSurface()),
      structured(badConstraint),
    ]);
    const { code, record } = await runPlanOnce(`${directory}/id-reuse-stop`, recording);

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(record.outcome).toBe("stopped");
    // 最終の失敗は、制約の未達（使い回しに置き換えない）
    expect(record.failure?.kind).toBe("unmet");
    expect(record.failure?.problems?.some((problem) => problem.code === "constraint-id-missing")).toBe(true);
    expect(record.failure?.problems?.some((problem) => problem.code === "issue-id-reused")).toBe(false);
    // 断った履歴は、最終の失敗の欄とは別の欄に残る
    expect(record.surface_id_reuse).toHaveLength(1);
    expect(record.surface_id_reuse[0]?.distinct_ids).toBe(1);
  });
});

// ── 確定できない理由に、原文の値と message を写さない（Issue #445・#487）──────────
//
// この試験は、確定できない理由と停止の行に、原文の値・要件 ID・`message` が出ないことを固定する。
// Issue #487 のあと、覆われていない原文の文はふつう P2 で止まる（#440）ので、**要件 ID が一意で、原文
// 由来の要件を保つ通常の経路では**、P6 の覆いの理由（`source: confirm`）に全体の走りから届くのは、本文
// 一致の曖昧さの経路だけである——1 文目と 3 文目が同じ本文で、1 文目が枠の文のとき、P6 の「文 → 入力」
// の照合は本文が一致する最初の入力（1 文目の S-1）を選ぶ（既知の曖昧さ。範囲の外）。3 文目はその入力に
// 照合され、S-1 はどの要件の出どころにも対応にも無いので、P6 で覆われていないと数えられる。P2 は位置の
// 重なりで 3 文目も覆われていると数えるので、P2 は通る。（要件 ID が重複する入口では、対応が後の要件で
// 上書きされる静的な反例があるが、確定した仕様の検査が重複 ID を断るので門は開かない。重複 ID の入口の
// 検査はこの Issue の範囲ではない。）

describe("確定できない理由に、原文の値と message を写さない（Issue #445・#487）", () => {
  it("目印を含む原文の文が覆われず確定できない走りで、記録の全文と停止の行に目印と message が無く、cannot_confirm は source・code・path だけ", async () => {
    const mark = "MARKER445";
    // 1 文目（枠の文）と 3 文目が同じ本文
    const repeated = `${mark}を確かめる。`;
    const middle = "合計を出す。";
    const markedSource = `${repeated}${middle}${repeated}`;
    const span = (quote: string) => {
      const start = markedSource.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const markedList = {
      requirements: [
        // 2・3 文目にまたがる引用。位置の重なり（P2）では 3 文目も覆う
        { id: "R-1", text: "合計を確かめられる", quote: `${middle}${repeated}`, position: span(`${middle}${repeated}`) },
      ],
      // 1 文目（枠の文）。3 文目と同じ本文なので、P6 は 3 文目をこの入力（S-1）に照合する
      framing: [{ quote: repeated, position: span(repeated) }],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(markedList),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [confirmQuestionName("S-1")]: noul(0.95),
      [confirmQuestionName("S-2")]: noul(0.95),
      [confirmQuestionName("S-3")]: noul(0.95),
    });
    const dir = `${directory}/confirm-uncovered-source`;
    const answersPath = "empty-answers.json";
    const lines: string[] = [];

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : markedSource),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(code).not.toBe(0);
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    const reasons = record.cannot_confirm ?? [];
    expect(
      reasons.some(
        (reason) => reason.source === "confirm" && reason.code === "uncovered-source" && reason.path === "source[2]",
      ),
    ).toBe(true);
    // 理由は source・code・path だけ（message を持たない）
    for (const reason of reasons) expect(Object.keys(reason).sort()).toEqual(["code", "path", "source"]);
    const recordText = JSON.stringify(record);
    expect(recordText).not.toContain(mark);
    expect(recordText).not.toContain("message");
    expect(lines.join("\n")).not.toContain(mark);
    expect(lines.join("\n")).toContain("uncovered-source");
  });
});

// ── 台本の引数（04 §9・Issue #444）───────────────────────────────
//
// 台本（`musunest-eval/plan-script/v1`）のファイルを `--script` で渡す。往復の記録に、台本の内容の
// SHA-256・当て方の版・問いごとの照合の結果が残り、**台本の鍵・根拠・事項 ID の目印は残らない**。
// 不明が残る走りでは確認の役も Build も呼ばれない。答えのファイルと同時には受けない。**実 API は呼ばない。**

/** v1 の台本の文字列を組み立てる（`entries` は項目の配列） */
function scriptText(entries: readonly unknown[]): string {
  return JSON.stringify({
    schema: "musunest-eval/plan-script/v1",
    subject: "T",
    version: 1,
    note: "MARKER-NOTE",
    entries,
  });
}

describe("台本のファイルを渡す（04 §9・Issue #444）", () => {
  it("台本で答えて確定し、記録に照合状態・質問 ID・版・添字・当て方の版・SHA-256 が残り、鍵・根拠・事項 ID の目印が出ない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(GROUPED_SURFACE_TWO),
      structured(GROUPED_QUESTIONS_ONE),
      // 答えから増えた要件の差分点検（Issue #434）
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...coverAnswers(["A:Q1-1"]),
    });
    const dir = `${directory}/script-confirm`;
    const spy = vi.spyOn(runModule, "runGeneration");
    const text = scriptText([
      { id: "MARKER-ENTRY", facet: null, keys: ["誰の分"], answer: { choose: ["自分のみ"] }, basis: "MARKER-BASIS" },
    ]);

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--script", "script.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "script.json" ? text : SOURCE_TEXT),
      writeFile: async (path, file) => {
        await fs.writeFile(path, file, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    // 使い方の誤りではない（台本の形は入口で通った）
    expect(code).not.toBe(EXIT_USAGE);
    // 台本で答えたので、確定した仕様が Build に渡る（確定した仕様の門は Plan 側で確かめてある）
    expect(spy).toHaveBeenCalledTimes(1);

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    expect(record.confirmation).toBe("build");
    // 台本の照合の記録（内容の SHA-256・当て方の版・問いごとの結果）
    expect(record.script?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(record.script?.matcher).toBe("v2");
    expect(record.script?.matches).toEqual([
      {
        question_id: "Q1-1",
        revision: 1,
        state: "answered",
        entry_index: 0,
        diagnosis: {
          keys_only_entries: 1,
          facet_rejected_entries: 0,
          relaxed: false,
          requirement_text_needed: 0,
          v1_state: "answered",
        },
      },
    ]);
    // 台本の鍵・根拠・項目の ID の目印は、記録に写さない
    const recordText = JSON.stringify(record);
    expect(recordText).not.toContain("MARKER-");
    // 台本の照合の記録は、事項 ID を持たない
    expect(JSON.stringify(record.script)).not.toContain("OI-");
    // F1: 提示した問いの束と返した答え（実際に選んだ選択肢）が、往復の記録に残る
    expect(record.rounds).toHaveLength(1);
    expect(record.rounds[0]?.all_recommended).toBe(false);
    expect(record.rounds[0]?.questions.map((question) => question.id)).toEqual(["Q1-1"]);
    expect(record.rounds[0]?.answers).toEqual([
      { id: "A:Q1-1", question_id: "Q1-1", choice_id: "c2", free_text: null },
    ]);
  });

  it("記録への写しで、観点の不一致で落とした件数と要件の文が要る件数を、0 でない異なる値で残す（Issue #896）", async () => {
    // 主の事項は目録の事項（観点 counted-state・要件 R-1）、一緒に閉じる事項は目録に無い事項（観点 null・
    // 要件 R-2）。前者で facet_rejected_entries、後者で requirement_text_needed を作る——2 つを取り違えて
    // 写すと、値が違うので落ちる
    const groupedSurface = {
      ambiguities: [{ id: "OI-1", requirementId: "R-2", text: "いつ締め切るか", critical: true }],
      unwritable: [],
    };
    const groupedQuestions = {
      questions: [
        {
          id: "Q-1",
          openIssueId: "OI:catalog:R-1:counted-state",
          alsoCloses: ["OI-1"],
          text: "どの状態のものを数えますか",
          choices: [
            { id: "c1", text: "全員" },
            { id: "c2", text: "自分のみ" },
          ],
          recommended: { choiceId: "c1", reason: "依頼に沿う" },
          allowFreeText: true,
        },
      ],
    };
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(groupedSurface),
      structured(groupedQuestions),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R-1": ["counted-state"] }),
      ...coverAnswers(["A:Q1-1"]),
    });
    const dir = `${directory}/script-diagnosis-copy`;
    const text = scriptText([
      // 主の事項の文に当たり、観点が違う 2 件（facet_rejected_entries）
      { id: "E1", facet: "include-zero", keys: ["要件"], answer: { choose: ["全員"] }, basis: "b" },
      { id: "E2", facet: "aggregation", keys: ["どの状態"], answer: { choose: ["全員"] }, basis: "b" },
      // 主の事項に当たって答える 1 件（観点が主の事項と一致する）
      { id: "E3", facet: "counted-state", keys: ["どの状態のもの"], answer: { choose: ["自分のみ"] }, basis: "b" },
      // 一緒に閉じる事項の要件の文にだけ当たる 1 件（requirement_text_needed）
      { id: "E4", facet: "period", keys: ["件数を合計できる"], answer: { choose: ["全員"] }, basis: "b" },
    ]);

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--script", "script.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "script.json" ? text : SOURCE_TEXT),
      writeFile: async (path, file) => {
        await fs.writeFile(path, file, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    expect(code).not.toBe(EXIT_USAGE);
    const record = await readPlanRecord(dir);
    expect(record.script?.matches).toEqual([
      {
        question_id: "Q1-1",
        revision: 1,
        state: "answered",
        entry_index: 2,
        diagnosis: {
          keys_only_entries: 4,
          facet_rejected_entries: 2,
          relaxed: false,
          requirement_text_needed: 1,
          v1_state: "answered",
        },
      },
    ]);
  });

  it("不明が残る走りでは、確認の役も Build も呼ばれず、問いごとに不明の状態が残る", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      structured(QUESTIONS_THREE),
      structured(QUESTIONS_THREE),
    ]);
    const judge = createFakeJudge(catalogAnswers());
    const dir = `${directory}/script-unknown`;
    const spy = vi.spyOn(runModule, "runGeneration");
    const text = scriptText([
      { id: "MARKER-ENTRY", facet: null, keys: ["MARKER-KEY"], answer: { choose: ["MARKER-CHOICE"] }, basis: "MARKER-BASIS" },
    ]);

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--script", "script.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "script.json" ? text : SOURCE_TEXT),
      writeFile: async (path, file) => {
        await fs.writeFile(path, file, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    // 不明が残るので Build を流さない。確認の役も呼ばれない（confirmation は null のまま）
    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    expect(record.confirmation).toBeNull();
    // 3 往復 × 3 問、いずれも不明
    expect(record.script?.matches).toHaveLength(9);
    expect(record.script?.matches.every((match) => match.state === "unknown" && match.entry_index === null)).toBe(true);
    expect(record.script?.matches.map((match) => match.revision)).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3]);
    // 問いごとの行に、値を持たない診断の 5 つの欄が出る（当たりが無い合成の入力）
    expect(
      record.script?.matches.every(
        (match) =>
          match.diagnosis.keys_only_entries === 0 &&
          match.diagnosis.facet_rejected_entries === 0 &&
          match.diagnosis.relaxed === false &&
          match.diagnosis.requirement_text_needed === 0 &&
          match.diagnosis.v1_state === "unknown",
      ),
    ).toBe(true);
    // 台本の照合の記録に、事項の文・要件の文も写さない
    expect(JSON.stringify(record.script)).not.toContain("誰の分を数えるか");
    expect(JSON.stringify(record.script)).not.toContain("タスクを記録できる");
    // F1: 上限までの往復・問数と、空の答えが、往復の記録に残る
    expect(record.rounds).toHaveLength(3);
    expect(record.rounds.every((round) => round.all_recommended === false)).toBe(true);
    expect(record.rounds.map((round) => round.questions.length)).toEqual([3, 3, 3]);
    expect(record.rounds.every((round) => round.answers.length === 0)).toBe(true);
    expect(record.rounds.flatMap((round) => round.questions)).toHaveLength(9);
    // 台本の鍵・根拠・項目の ID の目印は、記録に写さない
    expect(JSON.stringify(record)).not.toContain("MARKER-");
  });

  it("答えのファイルの引数と台本の引数を同時に渡すと、使い方の誤りで止まる", async () => {
    const makeClient = vi.fn();
    const spy = vi.spyOn(runModule, "runGeneration");

    const code = await runCli({
      argv: ["--", "request.txt", "--out", `${directory}/script-conflict`, "--plan", "--answers", "a.json", "--script", "s.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient,
      log: () => {},
    });

    expect(code).toBe(EXIT_USAGE);
    expect(makeClient).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });

  it("台本の形が不正なら、LLM も Build も呼ぶ前に使い方の誤りで止まる", async () => {
    const spy = vi.spyOn(runModule, "runGeneration");
    const envelope = (over: Record<string, unknown>): string =>
      JSON.stringify({ schema: "musunest-eval/plan-script/v1", subject: "T", version: 1, entries: [], ...over });
    const invalid: readonly string[] = [
      // 未知の観点
      envelope({ entries: [{ id: "E", facet: "unknown-facet", keys: ["a"], answer: { recommended: true }, basis: "b" }] }),
      // 答えが両方
      envelope({ entries: [{ id: "E", facet: null, keys: ["a"], answer: { choose: ["x"], recommended: true }, basis: "b" }] }),
      // 根拠が欠落
      envelope({ entries: [{ id: "E", facet: null, keys: ["a"], answer: { recommended: true } }] }),
      // id の重複
      envelope({
        entries: [
          { id: "E", facet: null, keys: ["a"], answer: { recommended: true }, basis: "b" },
          { id: "E", facet: null, keys: ["a"], answer: { recommended: true }, basis: "b" },
        ],
      }),
    ];

    let index = 0;
    for (const text of invalid) {
      index += 1;
      const recording = createRecordingClient([]);
      const code = await runCli({
        argv: ["--", "request.txt", "--out", `${directory}/script-invalid-${index}`, "--plan", "--script", "script.json"],
        env: { [API_KEY_ENV]: "sk-FAKE" },
        readFile: async (path) => (path === "script.json" ? text : SOURCE_TEXT),
        writeFile: async () => {},
        makeDirectory: async () => {},
        loadDocuments: async () => [],
        makeClient: () => recording.client,
        makeLlmJudge: () => createFakeJudge({}),
        now: () => 0,
        log: () => {},
      });
      expect(code).toBe(EXIT_USAGE);
      // LLM を 1 回も呼ばない
      expect(recording.structured).toHaveLength(0);
    }
    // Build も呼ばない
    expect(spy).not.toHaveBeenCalled();
  });
});

// ── Plan の記録に、事項の流れ・残りの事項・P6 の覆いを残す（04 §7・Issue #488）────

describe("Plan の記録に、事項の流れ・残りの事項・P6 の覆いを残す（04 §7・Issue #488）", () => {
  it("確定した Plan の記録に新しい欄が出て、番号・分類・件数・往復の版だけを持ち、値（目印・ID）を含まない", async () => {
    const recording = planThenBuildRecording();
    const judge = createFakeJudge({ ...catalogAnswers(), ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]) });
    const dir = `${directory}/issue-flow`;
    const answersPath = "issue-flow-answers.json";

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });

    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("confirmed");
    // 事項の流れ：版・件数・有限の分類だけを持つ。収支が合う
    expect(record.issue_flow.length).toBeGreaterThan(0);
    for (const row of record.issue_flow) {
      expect(typeof row.revision).toBe("number");
      expect(typeof row.start_open).toBe("number");
      expect(row.end).toMatch(/^(judged|stopped)$/);
      expect(row.end_open.critical + row.end_open.non_critical).toBe(
        row.start_open + row.opened.total - row.closed.total,
      );
      for (const entry of row.opened.by_origin) {
        expect(typeof entry.origin).toBe("string");
        expect(typeof entry.count).toBe("number");
      }
    }
    // すべて閉じたので、終わりに残った事項は無い
    expect(record.remaining_open_issues).toEqual([]);
    // 受理した答えごとに、閉じた事項の記録が出る（ID だけ。Issue #930）
    expect(record.answer_closures).toEqual([
      {
        answer_id: "A:Q1-1",
        question_id: "Q1-1",
        revision: 1,
        answer_requirement_id: "R:A:Q1-1",
        closed: [{ issue_id: "OI-1", how: "main", requirement_id: "R-1", facet_id: null }],
      },
      {
        answer_id: "A:Q1-2",
        question_id: "Q1-2",
        revision: 1,
        answer_requirement_id: "R:A:Q1-2",
        closed: [{ issue_id: "OI-2", how: "main", requirement_id: "R-1", facet_id: null }],
      },
      {
        answer_id: "A:Q1-3",
        question_id: "Q1-3",
        revision: 1,
        answer_requirement_id: "R:A:Q1-3",
        closed: [{ issue_id: "OI-3", how: "main", requirement_id: "R-2", facet_id: null }],
      },
    ]);
    // P6 まで届いたので、文ごとの覆いが出る（文番号と分類だけ）
    expect(record.confirm_coverage.map((row) => row.coverage)).toEqual(["origin", "origin"]);
    expect(record.confirm_coverage.map((row) => row.sentence)).toEqual([1, 2]);
    // 事項の流れと P6 の覆いには、値（事項 ID・要件 ID・依頼文の断片）が出ない（Issue #488）
    const flowText = JSON.stringify({ issue_flow: record.issue_flow, confirm_coverage: record.confirm_coverage });
    expect(flowText).not.toContain("OI:");
    expect(flowText).not.toContain("R-");
    expect(flowText).not.toContain("R:");
    expect(flowText).not.toContain(SOURCE_TEXT.slice(0, 4));
    // 残った事項と答えの閉じ方には ID を残すが、事項の文・答えの文・要件の文は入れない（Issue #930）
    const idText = JSON.stringify({
      remaining_open_issues: record.remaining_open_issues,
      answer_closures: record.answer_closures,
    });
    expect(idText).toContain("OI-1");
    expect(idText).toContain("R:A:Q1-1");
    expect(idText).not.toContain("誰の分を数えるか");
    expect(idText).not.toContain("全員");
    expect(idText).not.toContain("今週");
    expect(idText).not.toContain("切り捨て");
    expect(idText).not.toContain("依頼に沿う");
  });

  it("P6 まで届かない組では、confirm_coverage が空の並びになる", async () => {
    // 引用が原文に無い要件を返し、やり直しても残る（P2 で確定できない）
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
      // （対象は引用が原文に無い R-1 だけ。R-2 の引用は原文にある）
      structured({ repairs: [{ index: 0, quote: "タスクを登録する", position: { start: 0, end: 8 } }] }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const dir = `${directory}/no-confirm-coverage`;
    const answersPath = "no-confirm-coverage-answers.json";

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const record = await readPlanRecord(dir);
    expect(record.outcome).toBe("cannot-confirm");
    // P6 まで届かないので、P6 の欄は空の並び
    expect(record.confirm_coverage).toEqual([]);
    // P2 の診断は止まるまでの分（初回＋やり直し）を持つ
    expect(record.requirements_diagnosis.rounds).toHaveLength(2);
  });
});

// ── Plan だけの口（`--plan-only`。Issue #495）────────────────────

/** Plan だけを流す記録（①→①'→P3→P4→差分の P3。Build の記録は無い） */
function planOnlyRecording(): ReturnType<typeof createRecordingClient> {
  return createRecordingClient([
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(SURFACE_THREE),
    structured(QUESTIONS_THREE),
    structured(SURFACE_CLEAR),
  ]);
}

/** 3 問に答えて確定する偽物の判定（対話の形で使う） */
function planOnlyJudge(): Judge {
  return createFakeJudge({
    ...catalogAnswers(),
    ...coverAnswers(["A:Q1-1", "A:Q1-2", "A:Q1-3"]),
    [freeTextQuestionName("A:Q1-3")]: {
      kind: "choice",
      choice: "new-requirement",
      probabilities: undefined,
      probability: undefined,
      confidence: 0.9,
    },
  });
}

/** 端末で 3 問に答え、確認で「これで作る」 */
const PLAN_ONLY_TERMINAL_LINES = ["1", RECOMMENDED_INPUT, FREE_TEXT_INPUT, "全員で数える", "これで作る"] as const;

/** 問いが出ない組で、確認だけ「これで作る」と答える端末 */
const CONFIRM_ONLY_TERMINAL_LINES = ["これで作る"] as const;

/** 問いを出さずに確定する Plan の記録（P3 は曖昧さ 0 件。仕様は原文の要件だけを持つ） */
function planOnlyCleanRecording(): ReturnType<typeof createRecordingClient> {
  return createRecordingClient([
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(SURFACE_CLEAR),
  ]);
}

/** 問いを出さずに確定する偽物の判定（目録の問いと、確認の覆いに答える） */
function cleanJudge(): Judge {
  return createFakeJudge({ ...catalogAnswers(), ...coverAnswers([]) });
}

/** 問いを出さずに確定する `--plan`（Plan→Build が通しで完走する） */
function planThenBuildCleanRecording(): ReturnType<typeof createRecordingClient> {
  return createRecordingClient([
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(SURFACE_CLEAR),
    ...recordedRunFromPlan(),
  ]);
}

interface PlanOnlyResultShape {
  readonly schema_version: string;
  readonly outcome: string;
  readonly plan: ConfirmedPlan | null;
  readonly plan_sha256: string | null;
  readonly source_sha256: string;
  readonly conditions: Record<string, unknown>;
  readonly stop: { readonly kind: string; readonly reason: string | null; readonly codes: readonly string[] } | null;
  /** 確定しなかった走りの一覧（要件の本文を持つ。Issue #957） */
  readonly unfinished?: unknown;
}

async function readPlanOnlyResult(dir: string): Promise<PlanOnlyResultShape> {
  return JSON.parse(await fs.readFile(`${dir}/${PLAN_ONLY_RESULT_FILE}`, "utf8")) as PlanOnlyResultShape;
}

interface BuildRecordShape {
  readonly schema_version: string;
  readonly conditions: Record<string, unknown>;
  readonly plan_sha256: string;
  readonly source_sha256: string;
  readonly return_to_plan: boolean;
}

async function readBuildRecord(dir: string): Promise<BuildRecordShape> {
  return JSON.parse(await fs.readFile(`${dir}/${BUILD_CLI_RECORD_FILE}`, "utf8")) as BuildRecordShape;
}

/** `--plan-only` を 1 回流す（偽物の LLM・判定・端末で閉じる） */
async function runPlanOnly(input: {
  readonly dir: string;
  readonly extraArgs?: readonly string[];
  readonly readFile?: (path: string) => Promise<string>;
  readonly recording?: LlmClient;
  readonly judge?: Judge;
  readonly terminal?: FakeTerminal;
  readonly now?: () => number;
  readonly deadlineMs?: number;
  /** 走りの単価（省けば受入の表から。直す前の単価を差し込む。Issue #829） */
  readonly rates?: TokenRates;
  /** 上限（総呼び出し数の停止を作る。Issue #1007 の試験） */
  readonly limits?: AgentLimits;
}): Promise<{ readonly code: number; readonly lines: readonly string[] }> {
  const lines: string[] = [];
  const code = await runCli({
    argv: ["--", "request.txt", "--out", input.dir, "--plan-only", ...(input.extraArgs ?? [])],
    env: { [API_KEY_ENV]: "sk-FAKE" },
    readFile: input.readFile ?? (async () => SOURCE_TEXT),
    writeFile: async (path, text) => {
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path) => {
      await fs.mkdir(path, { recursive: true });
    },
    loadDocuments: async () => [],
    makeClient: () => (input.recording ?? planOnlyRecording().client),
    makeLlmJudge: () => input.judge ?? planOnlyJudge(),
    now: input.now ?? (() => 0),
    terminal: input.terminal ?? fakeTerminal([...PLAN_ONLY_TERMINAL_LINES]),
    ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
    ...(input.rates === undefined ? {} : { rates: input.rates }),
    ...(input.limits === undefined ? {} : { limits: input.limits }),
    log: (line) => lines.push(line),
  });
  return { code, lines };
}

/** 確定した仕様（確認の SHA を内容に合わせて組んだもの）を作る */
async function confirmedPlan(): Promise<ConfirmedPlan> {
  return { ...CONFIRMED_PLAN, confirmation: { ...CONFIRMED_PLAN.confirmation, sha256: await planDigest(CONFIRMED_PLAN) } };
}

/** 内容が変わった仕様の確認 SHA を、内容に合わせて組み直す（SHA の不一致で逃がさない） */
async function recompile(plan: ConfirmedPlan): Promise<ConfirmedPlan> {
  return { ...plan, confirmation: { ...plan.confirmation, sha256: await planDigest(plan) } };
}

/** 包みを組む（`plan-result.json` の全欄。人が作る包みでは条件を null にする。Issue #495） */
async function envelopeOf(plan: unknown, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return {
    schema_version: PLAN_ONLY_RESULT_SCHEMA,
    outcome: "confirmed",
    plan,
    plan_sha256: await planDigest(plan),
    source_sha256: await sha256Hex(SOURCE_TEXT),
    conditions: null,
    stop: null,
    ...overrides,
  };
}

/** 包みから 1 つの欄を落とす */
function without(key: string, plan: ConfirmedPlan): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...plan };
  delete copy[key];
  return copy;
}

/** 断った検査の名前と問題の符号を、出した行から読む */
function rejectLine(lines: readonly string[]): { readonly check: string; readonly codes: readonly string[] } {
  const parsed = lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((value): value is Record<string, unknown> => value !== null)
    .find((value) => value["schema_version"] === PLAN_FILE_REJECT_SCHEMA);
  if (parsed === undefined) throw new Error("断った検査の行がありません");
  return { check: String(parsed["check"]), codes: parsed["codes"] as readonly string[] };
}

/** 包みの読み取りの失敗の行を読む */
function errorLine(lines: readonly string[]): Record<string, unknown> {
  const parsed = lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((value): value is Record<string, unknown> => value !== null)
    .find((value) => value["schema_version"] === PLAN_FILE_ERROR_SCHEMA);
  if (parsed === undefined) throw new Error("読み取りの誤りの行がありません");
  return parsed;
}

/** `--plan-file` を 1 回流す（偽物で閉じる） */
async function runPlanFile(input: {
  readonly dir: string;
  readonly planPath: string;
  readonly planText: string;
  readonly requestText?: string;
  readonly extraArgs?: readonly string[];
  readonly recording?: LlmClient;
  readonly now?: () => number;
  readonly readThrows?: string;
}): Promise<{
  readonly code: number;
  readonly lines: readonly string[];
  readonly makeClient: ReturnType<typeof vi.fn>;
}> {
  const lines: string[] = [];
  const recording = input.recording;
  const client = vi.fn(() => recording ?? createRecordingClient([]).client);
  const code = await runCli({
    argv: ["--", "request.txt", "--out", input.dir, "--plan-file", input.planPath, ...(input.extraArgs ?? [])],
    env: { [API_KEY_ENV]: "sk-FAKE" },
    readFile: async (path) => {
      if (path === input.planPath) {
        if (input.readThrows !== undefined) throw new Error(input.readThrows);
        return input.planText;
      }
      return input.requestText ?? SOURCE_TEXT;
    },
    writeFile: async (path, text) => {
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path) => {
      await fs.mkdir(path, { recursive: true });
    },
    loadDocuments: async () => [],
    makeClient: client,
    makeLlmJudge: () => createFakeJudge({}),
    ...(input.now === undefined ? {} : { now: input.now }),
    log: (line) => lines.push(line),
  });
  return { code, lines, makeClient: client };
}

describe("Plan だけを流す口（`--plan-only`。Issue #495）", () => {
  it("(d) 確定する組では runGeneration を呼ばず、仕様と 2 つの SHA・使った条件を書く", async () => {
    const dir = `${directory}/plan-only-confirmed`;
    const spy = vi.spyOn(runModule, "runGeneration");
    const { code } = await runPlanOnly({
      dir,
      extraArgs: ["--budget", "0.4", "--deadline", "3", "--timeout", "2", "--model", "gpt-x", "--effort", "low"],
    });

    expect(code).toBe(EXIT_OK);
    // Build は流さない
    expect(spy).not.toHaveBeenCalled();
    // 納品物（manifest）は書かない
    await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();

    const result = await readPlanOnlyResult(dir);
    expect(result.schema_version).toBe(PLAN_ONLY_RESULT_SCHEMA);
    expect(result.outcome).toBe("confirmed");
    expect(result.stop).toBeNull();
    const plan = result.plan as ConfirmedPlan;
    expect(await checkConfirmedPlan(plan)).toEqual([]);
    expect(result.plan_sha256).toBe(await planDigest(plan));
    expect(result.plan_sha256).toBe(plan.confirmation.sha256);
    expect(result.source_sha256).toBe(await sha256Hex(SOURCE_TEXT));
    expect(result.conditions).toEqual({
      model: "gpt-x",
      effort: "low",
      budget_usd: 0.4,
      deadline_ms: 3 * 60_000,
      timeout_ms: 2 * 60_000,
      vocabulary_version: VOCABULARY_VERSION,
      prompt_version: PROMPT_VERSION,
      contract_version: CONTRACT_VERSION,
      factory_version: FACTORY_VERSION,
      spec_engine_version: SPEC_ENGINE_VERSION,
    });
  });

  it("(e) 確定できない組と止まる組は、終了コード 1・仕様 null・止まり方の分類だけ（値は含まない）", async () => {
    const badAnswers = JSON.stringify({
      "Q1-1": { choiceId: "nope" },
      "Q1-2": { choiceId: "nope" },
      "Q1-3": { choiceId: "nope" },
      "Q2-1": { choiceId: "nope" },
      "Q2-2": { choiceId: "nope" },
      "Q2-3": { choiceId: "nope" },
      "Q3-1": { choiceId: "nope" },
      "Q3-2": { choiceId: "nope" },
      "Q3-3": { choiceId: "nope" },
    });

    // 確定できない（受け付けられない答えで上限まで往復する）
    const cannotDir = `${directory}/plan-only-cannot`;
    const cannotRecording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      structured(QUESTIONS_THREE),
      structured(QUESTIONS_THREE),
    ]);
    const cannot = await runPlanOnly({
      dir: cannotDir,
      extraArgs: ["--answers", "bad.json"],
      readFile: async (path) => (path === "bad.json" ? badAnswers : SOURCE_TEXT),
      recording: cannotRecording.client,
      judge: createFakeJudge(catalogAnswers()),
    });
    expect(cannot.code).toBe(EXIT_RUN_FAILED);
    const cannotResult = await readPlanOnlyResult(cannotDir);
    expect(cannotResult.outcome).toBe("cannot-confirm");
    expect(cannotResult.plan).toBeNull();
    expect(cannotResult.plan_sha256).toBeNull();
    expect(cannotResult.stop).toEqual({ kind: "cannot-confirm", reason: null, codes: ["round-trip-limit"] });

    // 段の失敗で止まる
    const failedDir = `${directory}/plan-only-failed`;
    const failedRecording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured({ questions: "並びでない" }),
      structured({ questions: "並びでない" }),
    ]);
    const failed = await runPlanOnly({
      dir: failedDir,
      extraArgs: ["--answers", "empty.json"],
      readFile: async (path) => (path === "empty.json" ? JSON.stringify({}) : SOURCE_TEXT),
      recording: failedRecording.client,
      judge: createFakeJudge(catalogAnswers()),
    });
    expect(failed.code).toBe(EXIT_RUN_FAILED);
    const failedResult = await readPlanOnlyResult(failedDir);
    expect(failedResult.outcome).toBe("stopped");
    expect(failedResult.plan).toBeNull();
    expect(failedResult.stop).toEqual({ kind: "stopped", reason: "malformed", codes: ["shape"] });

    // 確認で止める
    const declinedDir = `${directory}/plan-only-declined`;
    const declined = await runPlanOnly({
      dir: declinedDir,
      terminal: fakeTerminal(["1", RECOMMENDED_INPUT, FREE_TEXT_INPUT, "全員で数える", "n"]),
    });
    expect(declined.code).toBe(EXIT_RUN_FAILED);
    const declinedResult = await readPlanOnlyResult(declinedDir);
    expect(declinedResult.outcome).toBe("stopped");
    expect(declinedResult.stop).toEqual({ kind: "stopped", reason: "declined", codes: [] });

    // 誤りの文・原文の文を写さない。**確定しなかった一覧（Issue #957）は要件の本文を持つので、この確認から
    // は外す**——Plan の記録と申告の診断には本文を入れない、という門はそのまま別の試験で確かめる。
    const { unfinished: _cannotUnfinished, ...cannotFields } = cannotResult;
    const { unfinished: _failedUnfinished, ...failedFields } = failedResult;
    const { unfinished: _declinedUnfinished, ...declinedFields } = declinedResult;
    const text = JSON.stringify({
      cannot: cannotFields,
      failed: failedFields,
      declined: declinedFields,
    });
    expect(text).not.toContain(SOURCE_TEXT.slice(0, 4));
    expect(text).not.toContain("並びでない");
  });

  it("(f) Plan で予算を使い切って確定した組でも、終了コード 0 で仕様を書く", async () => {
    const dir = `${directory}/plan-only-spent`;
    const base = planOnlyJudge();
    // P6 の覆いの判定（最後の判定の呼び出し）で、実際の費用が予約を大きく超える——予算を使い切って残りが負になる
    const judge: Judge = {
      async judge(request) {
        const response = await base.judge(request);
        if (Object.keys(request.questions).some((name) => name.startsWith("cover:"))) {
          return {
            ...response,
            answeredBy: "llm",
            usage: { inputTokens: 1_000_000_000, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
          };
        }
        return response;
      },
    };
    const { code } = await runPlanOnly({ dir, judge });

    expect(code).toBe(EXIT_OK);
    const result = await readPlanOnlyResult(dir);
    expect(result.outcome).toBe("confirmed");
    expect(result.plan).not.toBeNull();
    // 予算を使い切っている（残りは 0 以下）
    const record = await readPlanRecord(dir);
    expect(record.remaining_usd).toBeLessThanOrEqual(0);
  });

  it("(f2) runPlan が停止を返す組（確定の直前の締切）は、終了コード 1・仕様 null のまま", async () => {
    const dir = `${directory}/plan-only-deadline`;
    let clock = 0;
    const base = planOnlyJudge();
    // P6 の覆いの判定（`cover:`）が締切を越えて返る——確定の直前の締切の検査が働く（Issue #432 と同じ）
    const judge: Judge = {
      async judge(request) {
        if (Object.keys(request.questions).some((name) => name.startsWith("cover:"))) clock = 1001;
        return base.judge(request);
      },
    };
    const { code } = await runPlanOnly({ dir, judge, deadlineMs: 1000, now: () => clock });

    expect(code).toBe(EXIT_RUN_FAILED);
    const result = await readPlanOnlyResult(dir);
    expect(result.outcome).toBe("stopped");
    expect(result.plan).toBeNull();
    expect(result.plan_sha256).toBeNull();
    expect(result.stop).toEqual({ kind: "stopped", reason: "deadline", codes: [] });
  });

  it("(f2) runPlan が予算の停止を返す組は、終了コード 1・仕様 null・止まり方は予算", async () => {
    const dir = `${directory}/plan-only-budget`;
    const spy = vi.spyOn(runModule, "runGeneration");
    const { code } = await runPlanOnly({ dir, extraArgs: ["--budget", "0.000001"] });

    expect(code).toBe(EXIT_RUN_FAILED);
    expect(spy).not.toHaveBeenCalled();
    const result = await readPlanOnlyResult(dir);
    expect(result.outcome).toBe("stopped");
    expect(result.plan).toBeNull();
    expect(result.plan_sha256).toBeNull();
    expect(result.source_sha256).toBe(await sha256Hex(SOURCE_TEXT));
    expect(result.stop).toEqual({ kind: "stopped", reason: "budget", codes: ["requirements"] });
    expect(result.conditions["budget_usd"]).toBe(0.000001);
    // 納品物は書かない
    await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
  });

  it("(g) Plan の記録と点検の診断は、同じ偽物で `--plan` を流したときと等しい（仕様の本体は無い）", async () => {
    const onlyDir = `${directory}/plan-only-record`;
    const only = await runPlanOnly({ dir: onlyDir });
    expect(only.code).toBe(EXIT_OK);

    const planDir = `${directory}/plan-record-compare`;
    const recording = planThenBuildRecording();
    await runCli({
      argv: ["--", "request.txt", "--out", planDir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => planOnlyJudge(),
      now: () => 0,
      terminal: fakeTerminal([...PLAN_ONLY_TERMINAL_LINES]),
      log: () => {},
    });

    const onlyRecordText = await fs.readFile(`${onlyDir}/${PLAN_CLI_RECORD_FILE}`, "utf8");
    const planRecordText = await fs.readFile(`${planDir}/${PLAN_CLI_RECORD_FILE}`, "utf8");
    expect(JSON.parse(onlyRecordText)).toEqual(JSON.parse(planRecordText));
    expect(await fs.readFile(`${onlyDir}/${PLAN_SURFACE_CHECK_FILE}`, "utf8")).toBe(
      await fs.readFile(`${planDir}/${PLAN_SURFACE_CHECK_FILE}`, "utf8"),
    );
    // Plan の記録に、仕様の本体・SHA は無い
    expect(onlyRecordText).not.toContain("musunest.plan-spec/v1");
    expect(onlyRecordText).not.toContain("plan_sha256");
  });
});

describe("確定した仕様から Build だけを流す口（`--plan-file`。Issue #495）", () => {
  it("(h) (d) の出力を渡すと runPlan を呼ばず、同じ仕様・全額・締切で Build だけが流れる", async () => {
    const planDir = `${directory}/plan-file-source`;
    const planOnlyRun = await runPlanOnly({
      dir: planDir,
      recording: planOnlyCleanRecording().client,
      judge: cleanJudge(),
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
    });
    const result = await readPlanOnlyResult(planDir);
    expect(planOnlyRun.code).toBe(EXIT_OK);

    const buildDir = `${directory}/plan-file-build`;
    const planPath = `${planDir}/${PLAN_ONLY_RESULT_FILE}`;
    const planSpy = vi.spyOn(planRunModule, "runPlan");
    const genSpy = vi.spyOn(runModule, "runGeneration");
    const code = await runCli({
      argv: ["--", "request.txt", "--out", buildDir, "--plan-file", planPath, "--budget", "0.5", "--deadline", "2"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === planPath ? JSON.stringify(result) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => createRecordingClient(recordedRunFromPlan()).client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 1000,
      log: () => {},
    });

    expect(code).toBe(EXIT_OK);
    expect(planSpy).not.toHaveBeenCalled();
    const call = genSpy.mock.calls[0]?.[0];
    expect(call?.plan).toEqual(result.plan);
    // 予算は --budget の全額、締切は --deadline から求めたもの（Plan の分を引かない）
    expect(call?.budgetUsd).toBe(0.5);
    expect(call?.deadline).toBe(1000 + 2 * 60_000);

    // 納品物の仕様の SHA と manifest の SHA が plan_sha256 に等しい
    const manifest = JSON.parse(await fs.readFile(`${buildDir}/${BUNDLE_MANIFEST_FILE}`, "utf8")) as Record<string, unknown>;
    expect(manifest["plan_sha256"]).toBe(result.plan_sha256);
    const verification = JSON.parse(await fs.readFile(`${buildDir}/${VERIFICATION_FILE}`, "utf8")) as Record<string, unknown>;
    expect(verification["plan_sha256"]).toBe(result.plan_sha256);
  });

  it("(h2) 人が作った正しい仕様の包み（条件 null）でも Build だけが流れ、記録に今回の条件が入る", async () => {
    const dir = `${directory}/plan-file-hand`;
    const planPath = `${dir}-plan.json`;
    const envelope = await envelopeOf(await confirmedPlan());
    const genSpy = vi.spyOn(runModule, "runGeneration");
    const run = await runPlanFile({
      dir,
      planPath,
      planText: JSON.stringify(envelope),
      extraArgs: ["--budget", "0.7", "--deadline", "4", "--timeout", "1", "--model", "gpt-h", "--effort", "low"],
      recording: createRecordingClient(recordedRunFromPlan()).client,
    });

    expect(run.code).toBe(EXIT_OK);
    expect(genSpy).toHaveBeenCalledTimes(1);
    const record = await readBuildRecord(dir);
    expect(record.schema_version).toBe(BUILD_CLI_RECORD_SCHEMA);
    expect(record.return_to_plan).toBe(false);
    expect(record.plan_sha256).toBe(envelope["plan_sha256"]);
    expect(record.source_sha256).toBe(await sha256Hex(SOURCE_TEXT));
    expect(record.conditions).toEqual({
      model: "gpt-h",
      effort: "low",
      budget_usd: 0.7,
      deadline_ms: 4 * 60_000,
      timeout_ms: 60_000,
      vocabulary_version: VOCABULARY_VERSION,
      prompt_version: PROMPT_VERSION,
      contract_version: CONTRACT_VERSION,
      factory_version: FACTORY_VERSION,
      spec_engine_version: SPEC_ENGINE_VERSION,
    });
    // (k) 原文の文と答えを含まない
    expect(JSON.stringify(record)).not.toContain(SOURCE_TEXT.slice(0, 4));
  });

  it("(i) 包みと仕様の検査に通らない組は、client を作らず 2 で終わり、検査の名前と符号だけを出す", async () => {
    const plan = await confirmedPlan();
    const changed = {
      ...plan,
      requirements: plan.requirements.map((requirement, index) =>
        index === 0 ? { ...requirement, text: "確認のあとに変えた" } : requirement,
      ),
    };
    const cases: readonly {
      readonly name: string;
      readonly envelope: Record<string, unknown>;
      readonly check: string;
      readonly code: string;
    }[] = [
      { name: "確認の失効", envelope: await envelopeOf(changed), check: "plan", code: "confirmation_expired" },
      {
        name: "plan_sha256 の不一致",
        envelope: await envelopeOf(plan, { plan_sha256: "0".repeat(64) }),
        check: "plan-sha256",
        code: "mismatch",
      },
      {
        name: "依頼文の 1 文字違い",
        envelope: await envelopeOf(plan, { source_sha256: await sha256Hex(`${SOURCE_TEXT}。`) }),
        check: "source-sha256",
        code: "mismatch",
      },
      {
        name: "語彙の版の違い",
        envelope: await envelopeOf(await recompile({ ...plan, vocabulary_version: "v2" })),
        check: "vocabulary",
        code: "mismatch",
      },
      {
        name: "包みの版の違い",
        envelope: await envelopeOf(plan, { schema_version: "musunest-factory/plan-only-result/v9" }),
        check: "envelope-version",
        code: "mismatch",
      },
      {
        name: "確定でない包み",
        envelope: await envelopeOf(plan, { outcome: "stopped" }),
        check: "outcome",
        code: "not-confirmed",
      },
    ];

    const genSpy = vi.spyOn(runModule, "runGeneration");
    for (const testCase of cases) {
      const run = await runPlanFile({
        dir: `${directory}/plan-file-reject-${testCase.check}-${testCase.code}`,
        planPath: "plan.json",
        planText: JSON.stringify(testCase.envelope),
      });
      expect(run.code, testCase.name).toBe(EXIT_USAGE);
      const rejection = rejectLine(run.lines);
      expect(rejection.check, testCase.name).toBe(testCase.check);
      expect(rejection.codes, testCase.name).toContain(testCase.code);
      // client を作らない（API を呼ばない）
      expect(run.makeClient, testCase.name).not.toHaveBeenCalled();
    }
    expect(genSpy).not.toHaveBeenCalled();
  });

  it("(i2) 仕様の形・参照・了承・解決・未解決の誤りを拒否し、対応する符号を出す（SHA で逃がさない）", async () => {
    const plan = await confirmedPlan();
    const accepted = await recompile(CONFIRMED_PLAN_ACCEPTED);
    const cases: readonly { readonly name: string; readonly envelope: Record<string, unknown>; readonly code: string }[] = [
      { name: "確認の欄の欠落", envelope: await envelopeOf(without("confirmation", plan)), code: "shape" },
      {
        name: "仕様契約の版の違い",
        envelope: await envelopeOf(await recompile({ ...plan, schema_version: "musunest.plan-spec/v9" })),
        code: "shape",
      },
      {
        name: "実在しない参照",
        envelope: await envelopeOf(
          await recompile({
            ...plan,
            requirements: plan.requirements.map((requirement, index) =>
              index === 0 ? { ...requirement, origin: { ...requirement.origin, input_id: "nope" } } : requirement,
            ),
          }),
        ),
        code: "unknown_reference",
      },
      {
        name: "了承した部分の範囲の違い",
        envelope: await envelopeOf(
          await recompile({
            ...accepted,
            accepted_unwritable: accepted.accepted_unwritable.map((entry) => ({ ...entry, part_id: "nope" })),
          }),
        ),
        code: "accepted_outside_parts",
      },
      {
        name: "解決の根拠の欠落",
        envelope: await envelopeOf(
          await recompile({
            ...plan,
            open_issues: [{ id: "OI-1", text: "未解決", critical: false, status: "resolved" }],
          }),
        ),
        code: "resolution_without_basis",
      },
      {
        name: "重大な未解決",
        envelope: await envelopeOf(
          await recompile({
            ...plan,
            open_issues: [{ id: "OI-1", text: "重大", critical: true, status: "open" }],
          }),
        ),
        code: "open_critical",
      },
      {
        name: "重大でない未解決",
        envelope: await envelopeOf(
          await recompile({
            ...plan,
            open_issues: [{ id: "OI-1", text: "非重大", critical: false, status: "open" }],
          }),
        ),
        code: "open_issue",
      },
    ];

    const genSpy = vi.spyOn(runModule, "runGeneration");
    for (const [index, testCase] of cases.entries()) {
      const run = await runPlanFile({
        dir: `${directory}/plan-file-spec-${index}`,
        planPath: "plan.json",
        planText: JSON.stringify(testCase.envelope),
      });
      expect(run.code, testCase.name).toBe(EXIT_USAGE);
      const rejection = rejectLine(run.lines);
      expect(rejection.check, testCase.name).toBe("plan");
      expect(rejection.codes, testCase.name).toContain(testCase.code);
      expect(run.makeClient, testCase.name).not.toHaveBeenCalled();
    }
    expect(genSpy).not.toHaveBeenCalled();
  });

  it("(i3) 読めない・JSON でない・写像でない・必須欄の欠け・型の違いを、固定の符号だけで断る", async () => {
    const envelope = await envelopeOf(await confirmedPlan());
    const cases: readonly { readonly name: string; readonly planText: string; readonly readThrows?: string; readonly code: string }[] = [
      { name: "読めない", planText: "", readThrows: "ENOENT: no such file /secret/plan.json", code: "plan-file-read" },
      { name: "JSON でない", planText: "これは JSON ではない", code: "plan-file-json" },
      { name: "写像でない", planText: JSON.stringify(["a"]), code: "plan-file-envelope" },
      {
        name: "必須欄の欠け",
        planText: JSON.stringify({ ...envelope, plan_sha256: undefined }),
        code: "plan-file-required",
      },
      { name: "型の違い", planText: JSON.stringify({ ...envelope, plan_sha256: 123 }), code: "plan-file-type" },
    ];

    const genSpy = vi.spyOn(runModule, "runGeneration");
    for (const [index, testCase] of cases.entries()) {
      const planPath = `/nope/plan-${index}.json`;
      const run = await runPlanFile({
        dir: `${directory}/plan-file-error-${index}`,
        planPath,
        planText: testCase.planText,
        ...(testCase.readThrows === undefined ? {} : { readThrows: testCase.readThrows }),
      });
      expect(run.code, testCase.name).toBe(EXIT_USAGE);
      const line = errorLine(run.lines);
      expect(line["code"], testCase.name).toBe(testCase.code);
      // 固定の符号だけ（例外の文・ファイル名・入力の値を出さない）
      expect(Object.keys(line).sort(), testCase.name).toEqual(["code", "schema_version"]);
      const text = run.lines.join("\n");
      expect(text, testCase.name).not.toContain("ENOENT");
      expect(text, testCase.name).not.toContain(planPath);
      expect(text, testCase.name).not.toContain("これは JSON ではない");
      // API の口の生成・Build の実行・納品物の書き出しが 0 回
      expect(run.makeClient, testCase.name).not.toHaveBeenCalled();
      await expect(fs.readFile(`${directory}/plan-file-error-${index}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    }
    expect(genSpy).not.toHaveBeenCalled();
  });

  it("(i3) 包みの全必須欄（入れ子の conditions・stop を含む）を、欄ごとに欠落・型違いで断る", async () => {
    const plan = await confirmedPlan();
    const conditions: Record<string, unknown> = {
      model: "gpt-x",
      effort: "low",
      budget_usd: 0.3,
      deadline_ms: 600_000,
      timeout_ms: null,
      vocabulary_version: VOCABULARY_VERSION,
      prompt_version: PROMPT_VERSION,
      contract_version: CONTRACT_VERSION,
      factory_version: FACTORY_VERSION,
      spec_engine_version: SPEC_ENGINE_VERSION,
    };
    const stop: Record<string, unknown> = { kind: "stopped", reason: "budget", codes: [] };
    const base = await envelopeOf(plan, { conditions });
    const omit = (record: Record<string, unknown>, key: string): Record<string, unknown> => {
      const copy = { ...record };
      delete copy[key];
      return copy;
    };
    const cases: { readonly name: string; readonly envelope: Record<string, unknown>; readonly code: string }[] = [];
    // 最上位の欄
    for (const key of ["schema_version", "outcome", "plan", "plan_sha256", "source_sha256", "conditions", "stop"]) {
      cases.push({ name: `${key} の欠落`, envelope: omit(base, key), code: "plan-file-required" });
      cases.push({ name: `${key} の型違い`, envelope: { ...base, [key]: 123 }, code: "plan-file-type" });
    }
    // conditions の中の欄（型違いはどの欄も真偽値にする）
    for (const key of Object.keys(conditions)) {
      cases.push({
        name: `conditions.${key} の欠落`,
        envelope: { ...base, conditions: omit(conditions, key) },
        code: "plan-file-required",
      });
      cases.push({
        name: `conditions.${key} の型違い`,
        envelope: { ...base, conditions: { ...conditions, [key]: true } },
        code: "plan-file-type",
      });
    }
    // stop の中の欄
    for (const key of Object.keys(stop)) {
      cases.push({
        name: `stop.${key} の欠落`,
        envelope: { ...base, stop: omit(stop, key) },
        code: "plan-file-required",
      });
      cases.push({
        name: `stop.${key} の型違い`,
        envelope: { ...base, stop: { ...stop, [key]: 123 } },
        code: "plan-file-type",
      });
    }
    cases.push({ name: "stop.codes の要素の型違い", envelope: { ...base, stop: { ...stop, codes: [1] } }, code: "plan-file-type" });
    cases.push({ name: "stop.kind が分類の外", envelope: { ...base, stop: { ...stop, kind: "other" } }, code: "plan-file-type" });

    const genSpy = vi.spyOn(runModule, "runGeneration");
    for (const [index, testCase] of cases.entries()) {
      const dir = `${directory}/plan-file-field-${index}`;
      const run = await runPlanFile({ dir, planPath: "plan.json", planText: JSON.stringify(testCase.envelope) });
      expect(run.code, testCase.name).toBe(EXIT_USAGE);
      const line = errorLine(run.lines);
      expect(line, testCase.name).toEqual({ schema_version: PLAN_FILE_ERROR_SCHEMA, code: testCase.code });
      // client を作らない・Build を流さない・納品物を書かない
      expect(run.makeClient, testCase.name).not.toHaveBeenCalled();
      await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    }
    expect(genSpy).not.toHaveBeenCalled();

    // 同じ包みで欄をすべて正しく持てば、読み取りは通って Build が流れる（上の拒否が欄の検査によることの対照）
    const ok = await runPlanFile({
      dir: `${directory}/plan-file-field-ok`,
      planPath: "plan.json",
      planText: JSON.stringify(base),
      recording: createRecordingClient(recordedRunFromPlan()).client,
    });
    expect(ok.code).toBe(EXIT_OK);
    expect(ok.makeClient).toHaveBeenCalledTimes(1);
  });

  it("(i) `--plan-only` が実際に書き出した停止の包みは、型違いではなく outcome の not-confirmed で断る", async () => {
    const planDir = `${directory}/plan-file-stopped-source`;
    const planOnlyRun = await runPlanOnly({ dir: planDir, extraArgs: ["--budget", "0.000001"] });
    expect(planOnlyRun.code).toBe(EXIT_RUN_FAILED);
    const planText = await fs.readFile(`${planDir}/${PLAN_ONLY_RESULT_FILE}`, "utf8");
    const written = JSON.parse(planText) as PlanOnlyResultShape;
    // 書く側は未確定のとき仕様と SHA を null にする
    expect(written.outcome).toBe("stopped");
    expect(written.plan).toBeNull();
    expect(written.plan_sha256).toBeNull();

    const genSpy = vi.spyOn(runModule, "runGeneration");
    const run = await runPlanFile({ dir: `${directory}/plan-file-stopped`, planPath: "plan.json", planText });
    expect(run.code).toBe(EXIT_USAGE);
    expect(rejectLine(run.lines)).toEqual({ check: "outcome", codes: ["not-confirmed"] });
    expect(run.makeClient).not.toHaveBeenCalled();
    expect(genSpy).not.toHaveBeenCalled();
  });

  it("(j) 差し戻しが立つ組では、終了コード 3・記録の差し戻し欄が真・要約と納品物は従来どおり", async () => {
    const dir = `${directory}/plan-file-return`;
    const planPath = `${dir}-plan.json`;
    const envelope = await envelopeOf(await confirmedPlan());
    const real = runModule.runGeneration;
    vi.spyOn(runModule, "runGeneration").mockImplementation(async (input) => ({
      ...(await real(input)),
      returnToPlan: true,
    }));
    const run = await runPlanFile({
      dir,
      planPath,
      planText: JSON.stringify(envelope),
      recording: createRecordingClient(recordedRunFromPlan()).client,
      now: () => 0,
    });

    expect(run.code).toBe(EXIT_RETURN_TO_PLAN);
    const record = await readBuildRecord(dir);
    expect(record.return_to_plan).toBe(true);
    // 生成の要約と納品物は従来どおり書かれる
    const summary = JSON.parse(run.lines.at(-1) ?? "{}") as Record<string, unknown>;
    expect(summary["schema_version"]).toBe("commandagent.headless-summary/v1");
    expect(await fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).not.toBe("");
  });

  it("(j3) 同じ差し戻しの結果を `--plan` の道で受けたとき、終了コードは今と同じ（3 にならない）", async () => {
    const dir = `${directory}/plan-return`;
    const real = runModule.runGeneration;
    vi.spyOn(runModule, "runGeneration").mockImplementation(async (input) => ({
      ...(await real(input)),
      returnToPlan: true,
    }));
    const recording = planThenBuildCleanRecording();
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => cleanJudge(),
      now: () => 0,
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
      log: () => {},
    });

    expect(code).toBe(EXIT_OK);
    expect(code).not.toBe(EXIT_RETURN_TO_PLAN);
  });

  it("(j2) 差し戻しの無い納品は 0、納品前の停止は 1 で、記録に条件・2 つの SHA・差し戻し false が入る", async () => {
    const dir = `${directory}/plan-file-pre-stop`;
    const planPath = `${dir}-plan.json`;
    const envelope = await envelopeOf(await confirmedPlan());
    const run = await runPlanFile({
      dir,
      planPath,
      planText: JSON.stringify(envelope),
      extraArgs: ["--budget", "0.000001"],
      recording: createRecordingClient(recordedRunFromPlan()).client,
    });

    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(run.code).not.toBe(EXIT_RETURN_TO_PLAN);
    const record = await readBuildRecord(dir);
    expect(record.return_to_plan).toBe(false);
    expect(record.plan_sha256).toBe(envelope["plan_sha256"]);
    expect(record.source_sha256).toBe(await sha256Hex(SOURCE_TEXT));
    expect(record.conditions["budget_usd"]).toBe(0.000001);
    // 止まり方は予算（要約の停止の分類）
    const summary = JSON.parse(run.lines.at(-1) ?? "{}") as { stop_class: string | null };
    expect(summary.stop_class).toBe("budget");
  });

  it("(j2) Build の締切による納品前の停止は 1 で、記録に条件・2 つの SHA・差し戻し false が入る", async () => {
    const dir = `${directory}/plan-file-deadline`;
    const planPath = `${dir}-plan.json`;
    const envelope = await envelopeOf(await confirmedPlan());
    // 締切を求める 1 回目だけ 0、そのあとは締切（1 分）を越えた時刻を返す
    let calls = 0;
    const now = (): number => (calls++ === 0 ? 0 : 60 * 60_000);
    const run = await runPlanFile({
      dir,
      planPath,
      planText: JSON.stringify(envelope),
      extraArgs: ["--deadline", "1", "--model", "gpt-d", "--effort", "low"],
      recording: createRecordingClient(recordedRunFromPlan()).client,
      now,
    });

    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(run.code).not.toBe(EXIT_RETURN_TO_PLAN);
    const summary = JSON.parse(run.lines.at(-1) ?? "{}") as { stop_class: string | null };
    expect(summary.stop_class).toBe("deadline");
    await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    const record = await readBuildRecord(dir);
    expect(record.schema_version).toBe(BUILD_CLI_RECORD_SCHEMA);
    expect(record.return_to_plan).toBe(false);
    expect(record.plan_sha256).toBe(envelope["plan_sha256"]);
    expect(record.source_sha256).toBe(await sha256Hex(SOURCE_TEXT));
    expect(record.conditions).toEqual({
      model: "gpt-d",
      effort: "low",
      budget_usd: 0.3,
      deadline_ms: 60_000,
      timeout_ms: null,
      vocabulary_version: VOCABULARY_VERSION,
      prompt_version: PROMPT_VERSION,
      contract_version: CONTRACT_VERSION,
      factory_version: FACTORY_VERSION,
      spec_engine_version: SPEC_ENGINE_VERSION,
    });
  });
});

// ── 既存の道の固定（Issue #495）─────────────────────────────────

describe("既存の道の固定（Issue #495）", () => {
  it("(l) 引数なしでは runPlan を呼ばず、仕様を渡さず、新しい 2 つのファイルを書かない", async () => {
    const dir = `${directory}/plain-build`;
    const planSpy = vi.spyOn(planRunModule, "runPlan");
    const genSpy = vi.spyOn(runModule, "runGeneration");
    const recording = createRecordingClient(recordedRun());
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      log: () => {},
    });

    expect(code).toBe(EXIT_OK);
    expect(planSpy).not.toHaveBeenCalled();
    expect(genSpy.mock.calls[0]?.[0]?.plan).toBeUndefined();
    await expect(fs.readFile(`${dir}/${PLAN_ONLY_RESULT_FILE}`, "utf8")).rejects.toThrow();
    await expect(fs.readFile(`${dir}/${BUILD_CLI_RECORD_FILE}`, "utf8")).rejects.toThrow();
  });

  it("(m) `--plan` は今と同じに Plan→Build を流し、締切を共有し、新しい 2 つのファイルを書かない", async () => {
    const dir = `${directory}/plan-unchanged`;
    const genSpy = vi.spyOn(runModule, "runGeneration");
    const recording = planThenBuildCleanRecording();
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => cleanJudge(),
      now: () => 0,
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
      log: () => {},
    });

    expect(code).toBe(EXIT_OK);
    const call = genSpy.mock.calls[0]?.[0];
    expect(call?.plan).toBeDefined();
    const record = await readPlanRecord(dir);
    // 予算は Plan の使った額を引いた残り、締切は Plan と共有（取り直さない）
    expect(call?.budgetUsd).toBeCloseTo(0.3 - record.spent_usd, 10);
    expect(call?.deadline).toBe(10 * 60 * 1000);
    await expect(fs.readFile(`${dir}/${PLAN_ONLY_RESULT_FILE}`, "utf8")).rejects.toThrow();
    await expect(fs.readFile(`${dir}/${BUILD_CLI_RECORD_FILE}`, "utf8")).rejects.toThrow();
  });
});

describe("Build だけの記録の checkpoints（`--pipeline v1.2` の走りだけ。Issue #636）", () => {
  const base = {
    conditions: {
      model: "gpt-x",
      effort: "high",
      budget_usd: 0.3,
      deadline_ms: 600_000,
      timeout_ms: null,
      vocabulary_version: "v1",
      prompt_version: "v1",
      contract_version: "v0.2",
      factory_version: "0.0.0",
      spec_engine_version: "0.0.0",
    },
    planSha256: "a".repeat(64),
    sourceSha256: "b".repeat(64),
    returnToPlan: false,
  };

  it("checkpoints を渡さなければ欄を置かない（今の記録とバイト列で同じ）。渡せば末尾に同じ値で置き、ほかの欄は今のまま", () => {
    const plain = buildBuildCliRecord(base);
    expect(Object.keys(plain)).toEqual(["schema_version", "conditions", "plan_sha256", "source_sha256", "return_to_plan"]);
    const checkpoints = [{ boundary: "t1-t2", path: "stage-checkpoint-t1-t2.json", output_digest: "c".repeat(64) }];
    const withCheckpoints = buildBuildCliRecord({ ...base, checkpoints });
    expect(Object.keys(withCheckpoints)).toEqual([...Object.keys(plain), "checkpoints"]);
    expect(withCheckpoints.checkpoints).toEqual(checkpoints);
    const { checkpoints: _omit, ...rest } = withCheckpoints;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(plain));
    // 境界に届かなかった走りは空の並びを置く
    expect(buildBuildCliRecord({ ...base, checkpoints: [] }).checkpoints).toEqual([]);
  });

  it("HTTP 停止の補足を持つ失敗だけを failure 欄に置き、許可リストで投影する（Issue #899）", () => {
    type Failure = NonNullable<Parameters<typeof buildBuildCliRecord>[0]["failure"]>;
    const http = {
      http_status: 503,
      attempts: 2,
      history: [
        { attempt: 1, status: 503, kind: "http", reason: "http-5xx", retry: "started" },
        { attempt: 2, status: 503, kind: "http", reason: "http-5xx", retry: "attempts-exhausted" },
      ],
    };
    const plain = buildBuildCliRecord(base);
    expect("failure" in plain).toBe(false);
    const withHttp = buildBuildCliRecord({
      ...base,
      failure: {
        stage: "write",
        kind: "http",
        http: { ...http, body: "BODY-SENTINEL", provider: "PROVIDER-SENTINEL" },
      } as unknown as Failure,
    });
    expect(Object.keys(withHttp)).toEqual([...Object.keys(plain), "failure"]);
    expect(withHttp.failure).toEqual({ stage: "write", kind: "http", http });
    expect(JSON.stringify(withHttp)).not.toContain("SENTINEL");
    // 補足を持たない失敗は欄を置かない（従来の記録とバイト列で同じ）
    const withoutHttp = buildBuildCliRecord({ ...base, failure: { stage: "write", kind: "balance" } });
    expect("failure" in withoutHttp).toBe(false);
  });

  it("v1 の `--plan-file` の走り（--pipeline 省略）の記録に checkpoints が無く、checkpoint を書かない", async () => {
    const dir = `${directory}/plan-file-no-checkpoints`;
    const planPath = `${dir}-plan.json`;
    const envelope = await envelopeOf(await confirmedPlan());
    const run = await runPlanFile({
      dir,
      planPath,
      planText: JSON.stringify(envelope),
      recording: createRecordingClient(recordedRunFromPlan()).client,
    });
    expect(run.code).toBe(EXIT_OK);
    const record = (await readBuildRecord(dir)) as unknown as Record<string, unknown>;
    expect(Object.keys(record)).toEqual(["schema_version", "conditions", "plan_sha256", "source_sha256", "return_to_plan"]);
    for (const boundary of ["t1-t2", "t2-b1"]) {
      await expect(fs.readFile(`${dir}/stage-checkpoint-${boundary}.json`, "utf8")).rejects.toThrow();
    }
  });
});

// ── 走りのモデルの単価（Plan の入口。`--plan-only`・`--plan`。Issue #829）────────────
//
// (9) 走りのモデルの単価を入口で引く。Plan の支出と Build への予算の受け渡しも照らす。
// 直す前（base）は `deps.rates` で既定の単価を差し込み、要求の列がバイト列で同じことを比べる。

const PLAN_MODEL_TERRA = "gpt-6.1-terra";

/** 打ち切りの合図を除く（要求の列を base と比べる。Issue #829） */
const withoutPlanCallSignal = ({ signal: _signal, ...rest }: LlmStructuredRequest) => rest;

/** 1 回の構造化出力の費用（`structured` の既定の usage。Issue #829） */
const planRecordedCost = (rates: TokenRates): number => costOfUsageUsd(RECORDED_USAGE, rates);

/** `--plan`（Plan→Build）を 1 回流す（偽物の LLM・判定・端末で閉じる。Issue #829） */
async function runPlanBuild(input: {
  readonly dir: string;
  readonly extraArgs: readonly string[];
  readonly recording: ReturnType<typeof createRecordingClient>;
  readonly rates?: TokenRates;
}): Promise<{ readonly code: number; readonly lines: readonly string[] }> {
  const lines: string[] = [];
  const code = await runCli({
    argv: ["--", "request.txt", "--out", input.dir, "--plan", ...input.extraArgs],
    env: { [API_KEY_ENV]: "sk-FAKE" },
    ...realFileDeps(),
    loadDocuments: async () => [],
    makeClient: () => input.recording.client,
    makeLlmJudge: () => cleanJudge(),
    now: () => 0,
    terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
    ...(input.rates === undefined ? {} : { rates: input.rates }),
    log: (line) => lines.push(line),
  });
  return { code, lines };
}

describe("(9) model-rate:v1-and-plan：Plan の入口でも terra の単価（Issue #829）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("(9) --plan-only：予約と精算が terra。要求の列は base とバイト列で同じ、差は費用と残りだけ", async () => {
    const fixedDir = `${directory}/sm-plan-only-fixed`;
    const baseDir = `${directory}/sm-plan-only-base`;
    const fixedRecording = planOnlyCleanRecording();
    const baseRecording = planOnlyCleanRecording();
    const fixed = await runPlanOnly({
      dir: fixedDir,
      recording: fixedRecording.client,
      judge: cleanJudge(),
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
      extraArgs: ["--model", PLAN_MODEL_TERRA, "--budget", "1.00"],
    });
    const base = await runPlanOnly({
      dir: baseDir,
      recording: baseRecording.client,
      judge: cleanJudge(),
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
      extraArgs: ["--model", PLAN_MODEL_TERRA, "--budget", "1.00"],
      rates: DEFAULT_RATES,
    });
    expect(fixed.code).toBe(EXIT_OK);
    expect(base.code).toBe(EXIT_OK);
    expect(fixedRecording.structured.map(withoutPlanCallSignal)).toEqual(baseRecording.structured.map(withoutPlanCallSignal));
    const n = fixedRecording.structured.length;
    expect(n).toBe(baseRecording.structured.length);
    const fixedRecord = await readPlanRecord(fixedDir);
    const baseRecord = await readPlanRecord(baseDir);
    expect(fixedRecord.spent_usd).toBeCloseTo(n * planRecordedCost(TERRA_RATES), 12);
    expect(baseRecord.spent_usd).toBeCloseTo(n * planRecordedCost(DEFAULT_RATES), 12);
    expect(baseRecord.spent_usd).toBeCloseTo(fixedRecord.spent_usd / 10, 12);
    expect(fixedRecord.remaining_usd).toBeCloseTo(1 - n * planRecordedCost(TERRA_RATES), 12);
    expect(baseRecord.remaining_usd).toBeCloseTo(1 - n * planRecordedCost(DEFAULT_RATES), 12);
  });

  it("(9) --plan：Plan の支出と Build への予算の受け渡しも terra。要求の列は base とバイト列で同じ", async () => {
    const fixedDir = `${directory}/sm-plan-build-fixed`;
    const baseDir = `${directory}/sm-plan-build-base`;
    const spy = vi.spyOn(runModule, "runGeneration");
    const fixedRecording = planThenBuildCleanRecording();
    const fixed = await runPlanBuild({ dir: fixedDir, extraArgs: ["--model", PLAN_MODEL_TERRA, "--budget", "1.00"], recording: fixedRecording });
    const fixedRecord = await readPlanRecord(fixedDir);
    const fixedJob = spy.mock.calls[0]![0] as { readonly budgetUsd: number };
    // Build には、全体の予算から Plan で使った額を引いた残りが渡る（§8）
    expect(fixedJob.budgetUsd).toBeCloseTo(fixedRecord.remaining_usd, 15);
    const fixedCost = JSON.parse(fixed.lines.at(-1) ?? "{}") as { plan_usd: number; build_usd: number; total_usd: number };
    const planCalls = 3;
    const buildCalls = fixedRecording.structured.length - planCalls;
    expect(fixedCost.plan_usd).toBeCloseTo(planCalls * planRecordedCost(TERRA_RATES), 12);
    expect(fixedCost.build_usd).toBeCloseTo(buildCalls * planRecordedCost(TERRA_RATES), 12);
    expect(fixedCost.total_usd).toBeCloseTo(fixedCost.plan_usd + fixedCost.build_usd, 12);

    const baseRecording = planThenBuildCleanRecording();
    const base = await runPlanBuild({
      dir: baseDir,
      extraArgs: ["--model", PLAN_MODEL_TERRA, "--budget", "1.00"],
      recording: baseRecording,
      rates: DEFAULT_RATES,
    });
    expect(fixed.code).toBe(EXIT_OK);
    expect(base.code).toBe(EXIT_OK);
    // 要求の列は base とバイト列で同じ
    expect(fixedRecording.structured.map(withoutPlanCallSignal)).toEqual(baseRecording.structured.map(withoutPlanCallSignal));
    const baseRecord = await readPlanRecord(baseDir);
    const baseJob = spy.mock.calls[1]![0] as { readonly budgetUsd: number };
    expect(baseJob.budgetUsd).toBeCloseTo(baseRecord.remaining_usd, 15);
    const baseCost = JSON.parse(base.lines.at(-1) ?? "{}") as { plan_usd: number; build_usd: number; total_usd: number };
    expect(baseCost.plan_usd).toBeCloseTo(planCalls * planRecordedCost(DEFAULT_RATES), 12);
    expect(baseCost.build_usd).toBeCloseTo(buildCalls * planRecordedCost(DEFAULT_RATES), 12);
    expect(baseCost.total_usd).toBeCloseTo(baseCost.plan_usd + baseCost.build_usd, 12);
  });
});

// ── Issue #917：来歴だけの落ちの Plan の記録に、直し方（有限の値）が載る ─────────

describe("Plan の記録に、引用の修復の直し方が載る（Issue #917）", () => {
  it("位置の不一致だけの初回の落ちでは、記録の往復の要素に quote-repair が載り、引用・位置の値は出ない", async () => {
    // 同じ句が 2 か所ある原文（位置の不一致の修復の題材）
    const source = "印を出す。印を出す。件数を合計する。";
    const repairSpanOf = (quote: string, from = 0): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote, from);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 6 } },
        { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: repairSpanOf("件数を合計する。") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      // 引用の修復（1 か所に決まる引用へ直す）
      structured({ repairs: [{ index: 0, quote: "印を出す。印を出す。", position: { start: 0, end: 10 } }] }),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const dir = `${directory}/quote-repair-fix`;
    const answersPath = "quote-repair-fix-answers.json";

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge(catalogAnswers()),
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const record = await readPlanRecord(dir);
    // 記録の版は今のまま（欄の追加だけ。Issue #917）
    expect(record.schema_version).toBe(PLAN_CLI_RECORD_SCHEMA);
    // 往復の要素に、直し方（有限の値）が載る
    expect(record.requirements_diagnosis.rounds.map((round) => round.fix)).toEqual(["initial", "quote-repair"]);
    // 全体の作り直しはしていない
    expect(record.requirements_diagnosis.redone).toBe(false);
    // 引用・原文の断片・位置の値は、診断にも記録のどこにも出ない
    const text = JSON.stringify(record.requirements_diagnosis);
    expect(text).not.toContain("印を出す");
    expect(text).not.toContain("件数を");
  });
});

// ── 逆照合の往復ごとの診断を別ファイルに置く（Issue #919）──────────────────────

describe("逆照合の往復ごとの診断を plan-reverse-check-trace.json に置く（Issue #919）", () => {
  /** 1 文目だけを覆う一覧（2 文目が覆われず、やり直しが走る。決定・未解決も持つ） */
  const PARTIAL_LIST = {
    requirements: [{ id: "R-1", text: "記録できる", quote: "タスクを記録する。", position: { start: 0, end: 9 } }],
    framing: [],
    decisions: ["記録の形は 1 行とした"],
    unresolved: ["残件の扱い"],
  };

  it("初回に覆いの落ちを挙げてやり直した走りでも、往復の順に一覧・SHA-256・生の範囲・コードの落ちが残り、plan-record.json には欄が増えない", async () => {
    const recording = createRecordingClient([
      structured(PARTIAL_LIST),
      // 初回の会話は、覆われていない範囲を 2 回挙げる（残った・重複）
      structured({ uncovered: [{ start: 9, end: 12 }, { start: 9, end: 12 }] }),
      // 確かめ役が保つので、指摘は残り、今までどおり作り直す（Issue #967）
      structured(FINDING_MISSING),
      structured(PARTIAL_LIST),
      structured({ uncovered: [] }),
    ]);
    const dir = `${directory}/reverse-check-trace`;
    const answersPath = "reverse-check-trace-answers.json";

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan-only", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: () => {},
    });
    expect(code).toBe(EXIT_RUN_FAILED);

    const trace = JSON.parse(await fs.readFile(`${dir}/${PLAN_REVERSE_CHECK_TRACE_FILE}`, "utf8"));
    expect(trace.schema_version).toBe(PLAN_REVERSE_CHECK_TRACE_SCHEMA);
    // 原文は複写せず、SHA-256 と長さだけを持つ
    expect(trace.source_sha256).toBe(await sha256Hex(SOURCE_TEXT));
    expect(trace.source_length).toBe(SOURCE_TEXT.length);
    // 往復の順（初回・全体の作り直し）
    expect(trace.rounds.map((round: { readonly fix: string }) => round.fix)).toEqual(["initial", "whole-redo"]);

    // 往復ごとの一覧の SHA-256 は、その往復の P2 の「要件の一覧」のデータの文の SHA-256 と一致する
    const requests = recording.structured.filter((request) => request.schemaName === "reverse-check");
    expect(requests).toHaveLength(2);
    for (let index = 0; index < trace.rounds.length; index += 1) {
      const input = requests[index]!.input;
      const marker = '<data name="要件の一覧">\n';
      const from = input.indexOf(marker) + marker.length;
      const listText = input.slice(from, input.indexOf("\n</data>", from));
      expect(trace.rounds[index].list_sha256).toBe(await sha256Hex(listText));
    }

    const [first, second] = trace.rounds;
    // 一覧の全体（要件・枠・決定・未解決）が生成役の値のまま
    expect(first.list).toEqual(PARTIAL_LIST);
    // コードが見つけた落ち（2 文目が覆われていない）と、会話の生の範囲の行き先・残った断片
    expect(first.code_misses).toEqual([
      { kind: "uncovered-source", requirement: null, range: { start: 9, end: 17 } },
    ]);
    expect(first.reported).toEqual([
      { range: { start: 9, end: 12 }, destination: "remaining", fragments: [{ start: 9, end: 12 }] },
      { range: { start: 9, end: 12 }, destination: "duplicate", fragments: [] },
    ]);
    expect(second.fix).toBe("whole-redo");
    expect(second.reported).toEqual([]);

    // 原文の全文・切り出した文字列・落ちの説明の文は入らない
    const text = JSON.stringify(trace);
    expect(text).not.toContain(SOURCE_TEXT);
    expect(text).not.toContain("覆われていない部分");

    // plan-record.json には新しい欄が出ない
    const record = await readPlanRecord(dir);
    expect(record).not.toHaveProperty("reverse_check_trace");
    expect(record).not.toHaveProperty("reverseCheckTrace");
  });
});

// ── Issue #942：作り直しが壊した引用と位置を前の値に戻し、件数と戻す前の値を残す ──────────

describe("作り直しが壊した引用と位置を前の値に戻し、件数と戻す前の値を残す（Issue #942）", () => {
  /** 4 文の原文。1・2 文目が同じ句で、前後を含めた引用だけが 1 か所に決まる */
  const KEEP_SOURCE = "印を出す。印を出す。件数を合計する。印を数える。";
  const spanOf = (quote: string, from = 0): { readonly start: number; readonly end: number } => {
    const start = KEEP_SOURCE.indexOf(quote, from);
    return { start, end: start + quote.length };
  };
  /** 作り直しの前の一覧（R-1 の引用は 1 か所に決まる。4 文目が覆われていない） */
  const BEFORE_LIST = {
    requirements: [
      { id: "R-1", text: "印を出せる", quote: "印を出す。印を出す。", position: spanOf("印を出す。印を出す。") },
      { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: spanOf("件数を合計する。") },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };
  /** 作り直しの後の一覧（4 文すべてを覆うが、R-1 の引用を 2 か所に決まらない短い語へ縮めている） */
  const SHRUNK_LIST = {
    requirements: [
      { id: "R-1", text: "印を出せる", quote: "印を出す。", position: { start: 1, end: 20 } },
      { id: "R-2", text: "合計できる", quote: "件数を合計する。", position: spanOf("件数を合計する。") },
    ],
    framing: [],
    decisions: [],
    unresolved: [],
  };

  it("plan-record の診断には戻した通し番号と件数だけが出て、trace には戻す前の引用と位置と ID が出る", async () => {
    const recording = createRecordingClient([
      structured(BEFORE_LIST),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SHRUNK_LIST),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    const dir = `${directory}/restore-provenance`;
    const answersPath = "restore-provenance-answers.json";

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan-only", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : KEEP_SOURCE),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: () => {},
    });

    expect(code).toBe(EXIT_RUN_FAILED);

    // plan-record.json の診断には、2 回目の往復（作り直しの後）に戻した通し番号と件数だけが出る
    const record = await readPlanRecord(dir);
    expect(record.schema_version).toBe(PLAN_CLI_RECORD_SCHEMA);
    expect(record.requirements_diagnosis.rounds.map((round) => round.fix)).toEqual(["initial", "whole-redo"]);
    expect(record.requirements_diagnosis.rounds[1]?.restored).toEqual({ count: 1, requirements: [1] });
    expect(record.requirements_diagnosis.rounds[0]?.restored).toBeUndefined();
    // ID・引用・原文の文字列は計画の記録に現れない
    const recordText = JSON.stringify(record.requirements_diagnosis);
    expect(recordText).not.toContain("印を出す");
    expect(recordText).not.toContain("R-1");

    // 別ファイルの trace には、戻した要件の ID と、戻す前（作り直しが出した）引用・位置が出る
    const trace = JSON.parse(await fs.readFile(`${dir}/${PLAN_REVERSE_CHECK_TRACE_FILE}`, "utf8"));
    expect(trace.schema_version).toBe(PLAN_REVERSE_CHECK_TRACE_SCHEMA);
    expect(trace.rounds.map((round: { readonly fix: string }) => round.fix)).toEqual(["initial", "whole-redo"]);
    expect(trace.rounds[1].restored).toEqual([
      { id: "R-1", requirement: 1, quote: "印を出す。", position: { start: 1, end: 20 } },
    ]);
    expect(trace.rounds[0].restored).toBeUndefined();
  });
});

// ── Issue #938：差分の洗い出しの関係を、別ファイルの trace と plan-record の件数に残す ────────

/** 試験用の結果（buildPlanCliRecord が読む欄だけを持つ。関係の trace は 2 行。Issue #938） */
function relationResult(): PlanResult {
  return {
    kind: "stopped",
    reason: "declined",
    failure: null,
    stages: [],
    spentUsd: 0,
    remainingUsd: 10,
    judge: { calls_by_adapter: {}, cost_usd: 0 },
    closedBySource: [],
    closedByDefault: [],
    requirementsDiagnosis: {
      rounds: [],
      redone: 0,
      unmet: { quoteNotFound: 0, positionMismatch: 0, uncoveredSource: { code: 0, conversation: 0 } },
    },
    surfaceCheck: { accepted: 0, dropped: 0, ambiguity: 0, unchecked: 0, judgments: [], completed: false },
    surfaceCheckDiagnostics: [],
    diffReviews: [],
    openIssueConflicts: { ids: 0, rows: [], attribution: [], emptyTargets: 0, round: null },
    surfaceIdReuse: [],
    surfaceTargetAttempts: [],
    issueFlow: [
      {
        revision: 2,
        startOpen: 0,
        opened: { total: 2, initial: 0, diff: 2, byOrigin: [{ origin: "surface", count: 2 }] },
        closed: { total: 0, answerMain: 0, alsoCloses: 0, source: 0, default: 0 },
        inheritedResolved: 0,
        endOpen: { critical: 1, nonCritical: 1 },
        end: "judged",
        relations: [
          { relation: "new", count: 1 },
          { relation: "same-as-answer", count: 1 },
          { relation: "contradicts-answer", count: 0 },
          { relation: "unclear", count: 0 },
        ],
        relationCheckFailed: 1,
      },
    ],
    remainingOpenIssues: [],
    answerClosures: [],
    confirmCoverage: [],
    surfaceRelationTrace: [
      {
        revision: 2,
        issueId: "OI:relation:1",
        requirementId: "R:A:Q1-1",
        facetId: null,
        relation: "same-as-answer",
        answerId: "A:Q1-1",
        check: "passed",
        text: "関係の trace の文（同じ答えで閉じている）",
        critical: true,
      },
      {
        revision: 2,
        issueId: "OI:relation:2",
        requirementId: "R:A:Q1-1",
        facetId: null,
        relation: "new",
        answerId: null,
        check: "not-applicable",
        text: "関係の trace の文（新しい判断）",
        critical: false,
      },
    ],
  } as unknown as PlanResult;
}

describe("差分の洗い出しの関係を、別ファイルの trace と plan-record の件数に残す（04 §7・Issue #938）", () => {
  it("plan-surface-relation-trace.json に受理した行ごとの欄が出て、plan-record.json には事項の文が出ない", async () => {
    const result = relationResult();
    const dir = `${directory}/relation-trace`;
    await fs.mkdir(dir, { recursive: true });

    // 別ファイルは、受理した行ごとの欄（往復の版・事項の ID・対象の要件 ID・関係・答えの ID・
    // 照合の結果・事項の文・重大か）を持つ
    const trace = buildSurfaceRelationTraceDiagnostic({ result, planId: "plan-1" });
    expect(trace.schema_version).toBe(PLAN_SURFACE_RELATION_TRACE_SCHEMA);
    expect(trace.plan_id).toBe("plan-1");
    await fs.writeFile(`${dir}/${PLAN_SURFACE_RELATION_TRACE_FILE}`, JSON.stringify(trace), "utf8");
    const written = JSON.parse(
      await fs.readFile(`${dir}/${PLAN_SURFACE_RELATION_TRACE_FILE}`, "utf8"),
    ) as { rows: readonly Record<string, unknown>[] };
    expect(written.rows).toEqual([
      {
        revision: 2,
        issue_id: "OI:relation:1",
        requirement_id: "R:A:Q1-1",
        facet_id: null,
        relation: "same-as-answer",
        answer_id: "A:Q1-1",
        check: "passed",
        text: "関係の trace の文（同じ答えで閉じている）",
        critical: true,
      },
      {
        revision: 2,
        issue_id: "OI:relation:2",
        requirement_id: "R:A:Q1-1",
        facet_id: null,
        relation: "new",
        answer_id: null,
        check: "not-applicable",
        text: "関係の trace の文（新しい判断）",
        critical: false,
      },
    ]);

    // plan-record.json には、関係ごとの件数と落ちた件数だけを載せ、事項の文・答えの ID は載せない
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.issue_flow[0]?.relations).toEqual([
      { relation: "new", count: 1 },
      { relation: "same-as-answer", count: 1 },
      { relation: "contradicts-answer", count: 0 },
      { relation: "unclear", count: 0 },
    ]);
    expect(record.issue_flow[0]?.relation_check_failed).toBe(1);
    const recordText = JSON.stringify(record);
    expect(recordText).not.toContain("関係の trace の文");
    expect(recordText).not.toContain("A:Q1-1");
    expect(record).not.toHaveProperty("surface_relation_trace");
    expect(record).not.toHaveProperty("surfaceRelationTrace");
  });
});

// ── Issue #1016：引き継ぎの新しい欄（深さ・入口・3 つの件数）を、該当するときだけ出す ──────────

describe("引き継ぎの新しい欄を、該当するときだけ記録と CLI の書き出しに出す（Issue #1016）", () => {
  /**
   * 入口から引き継ぐ走りを流して、結果と plan-record を返す。R-1 の aggregation に P4 で答え、モデル作の
   * 洗い出しの事項 OI-extra（対象の要件は R-1）にも同じ往復で答える。差分の目録が R:A:Q1-2 の
   * aggregation を未指定と返しても、入口から引き継いで開き直さない。
   */
  async function runEntranceInherit(): Promise<{
    readonly result: PlanResult;
    readonly record: Record<string, unknown>;
    readonly dir: string;
  }> {
    const source = "タスクを記録する。件数を合計する。";
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する", position: spanOf("タスクを記録する") },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const entranceQuestions = {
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
    // 洗い出しは、モデル作の曖昧さ 1 件（対象の要件は R-1）。入口の主の事項になる
    const surfaceOne = {
      ambiguities: [{ id: "OI-extra", requirementId: "R-1", text: "ほかに何を数えるか", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surfaceOne),
      structured(entranceQuestions),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor(
        { "R-1": ["aggregation"], "R:A:Q1-1": ["aggregation"], "R:A:Q1-2": ["aggregation"] },
        ["R-1", "R-2", "R:A:Q1-1", "R:A:Q1-2"],
      ),
      ...coverAnswers(["A:Q1-1", "A:Q1-2"]),
    });
    const dir = `${directory}/inherit-record-1016`;
    const runSpy = vi.spyOn(runModule, "runGeneration");
    // runPlan の結果を捕まえる（記録を、その実物の結果から組む）
    const planSpy = vi.spyOn(planRunModule, "runPlan");

    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", "answers.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "answers.json" ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });
    expect(runSpy).toHaveBeenCalledTimes(1);
    // runPlan は async なので、`mock.results` の値は Promise（解決済み）。await して結果を得る
    const result = await (planSpy.mock.results[planSpy.mock.results.length - 1]?.value as Promise<PlanResult>);
    planSpy.mockRestore();
    const record = (await readPlanRecord(dir)) as unknown as Record<string, unknown>;
    return { result, record, dir };
  }

  it("入口から引き継いだ件数を、該当するときだけ記録に出す（祖先の件数・止めた件数は 0 なので出さない）", async () => {
    const { record, dir } = await runEntranceInherit();
    const reviews = record["diff_reviews"] as readonly Record<string, unknown>[];
    expect(reviews).toHaveLength(1);
    const inherit = reviews[0]?.["inherit"] as Record<string, unknown>;
    expect(inherit["entrance_inherited"]).toBe(1);
    expect(inherit).not.toHaveProperty("ancestor_inherited");
    expect(inherit).not.toHaveProperty("stopped_at_intermediate");
    // 事項 ID・要件 ID・文・答えは出ない
    const text = JSON.stringify(inherit);
    expect(text).not.toContain("OI:");
    expect(text).not.toContain("R:A:");
    // **実際に書いた plan-catalog-trace.json に、入口の印 `inherit_entrance` が出る**（値を注入していない。
    // Review 指摘 7）。入口から引き継いだ行（R:A:Q1-2 の aggregation）が `inherit_entrance: "surface"` を持つ。
    const trace = JSON.parse(await fs.readFile(`${dir}/${PLAN_CATALOG_TRACE_FILE}`, "utf8")) as {
      readonly catalog: readonly Record<string, unknown>[];
    };
    const entranceRow = trace.catalog.find(
      (row) =>
        row["requirement_id"] === "R:A:Q1-2" &&
        row["facet_id"] === "aggregation" &&
        row["disposition"] === "inherited",
    );
    expect(entranceRow).toBeDefined();
    expect(entranceRow?.["inherit_entrance"]).toBe("surface");
    // 入口の行は深さを持たない（祖先ではない）
    expect(entranceRow).not.toHaveProperty("inherit_depth");
  });

  it("祖先から引き継いだ件数が 1 以上のときは、記録に ancestor_inherited を出す", async () => {
    const { result } = await runEntranceInherit();
    const record = buildPlanCliRecord({
      result: withInherit(result, { ancestorInherited: 2 }),
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.diff_reviews[0]?.inherit).toMatchObject({ ancestor_inherited: 2 });
  });

  /**
   * 間の要件の判定で止まる**実経路**の走り（Review 指摘 7）。2 往復で、孫 R:A:Q2-1 が aggregation を開き、
   * 中間 R:A:Q1-1 が 1 往復目の差分の目録で aggregation を「決まっている」と判定されているので、
   * 孫は引き継がず止まる。新しい規則（Issue #1043）が働き、孫の aggregation は D:ancestor で閉じる
   * （3 往復目に問わない）。判定値は注入せず、偽の判定の実応答で走らせ、実際に書いたファイルを読む。
   */
  async function runStoppedInherit(): Promise<{ readonly result: PlanResult; readonly dir: string }> {
    const source = "タスクを記録する。件数を合計する。";
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する", position: spanOf("タスクを記録する") },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
      // 1 往復目：R-1 の aggregation に答える
      structured(inheritedQuestion("OI:catalog:R-1:aggregation")),
      structured(SURFACE_CLEAR),
      // 2 往復目：R:A:Q1-1 の counted-state に答える
      structured(inheritedQuestion("OI:catalog:R:A:Q1-1:counted-state")),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogUnspecifiedFor({ "R-1": ["aggregation"] }, ["R-1", "R-2"]),
      // 中間 R:A:Q1-1 は counted-state だけ未指定（aggregation は「決まっている」）→ 孫の aggregation を止める
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["counted-state"] }, ["R:A:Q1-1"]),
      // 孫 R:A:Q2-1 は aggregation を開く（中間で「決まっている」なので止まり、引き継がない）
      ...catalogUnspecifiedFor({ "R:A:Q2-1": ["aggregation"] }, ["R:A:Q2-1"]),
      ...coverAnswers(["A:Q1-1", "A:Q2-1"]),
    });
    const dir = `${directory}/stopped-inherit-1016`;
    const planSpy = vi.spyOn(planRunModule, "runPlan");
    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", "answers.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "answers.json" ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });
    const result = await (planSpy.mock.results[planSpy.mock.results.length - 1]?.value as Promise<PlanResult>);
    planSpy.mockRestore();
    return { result, dir };
  }

  it("辿るのを止めた件数が 1 以上のときは、実際に書いた記録に stopped_at_intermediate を出す（値の注入でない）", async () => {
    const { result, dir } = await runStoppedInherit();
    expect(result.kind).toBe("confirmed");
    // 実結果の 2 往復目に stoppedAtIntermediate が 1（注入していない）
    expect(result.diffReviews[1]?.inherit.stoppedAtIntermediate).toBe(1);
    // 実際に書いた plan-record の 2 往復目に stopped_at_intermediate が出る
    const record = (await readPlanRecord(dir)) as unknown as {
      readonly diff_reviews: readonly { readonly inherit: Record<string, unknown> }[];
    };
    expect(record.diff_reviews[1]?.inherit["stopped_at_intermediate"]).toBe(1);
    // 孫 R:A:Q2-1 の aggregation は引き継がず（新しい規則で D:ancestor で閉じる）——祖先引き継ぎの件数は 0
    expect(result.diffReviews[1]?.inherit.ancestorInherited).toBeUndefined();
    // 新しい規則（Issue #1043）：孫の aggregation は D:ancestor で閉じ、記録に answer_id が出る
    expect(result.closedByAncestor).toEqual([
      {
        issueId: "OI:catalog:R:A:Q2-1:aggregation",
        facetId: "aggregation",
        ancestorRequirementId: "R:A:Q1-1",
        answerId: "A:Q1-1",
      },
    ]);
    const recordWithAncestor = record as unknown as {
      readonly closed_by_ancestor?: readonly Record<string, unknown>[];
    };
    expect(recordWithAncestor.closed_by_ancestor).toEqual([
      {
        issue_id: "OI:catalog:R:A:Q2-1:aggregation",
        facet_id: "aggregation",
        ancestor_requirement_id: "R:A:Q1-1",
        answer_id: "A:Q1-1",
      },
    ]);
  });

  /**
   * 祖先から深さ 2 で引き継ぐ**実経路**の走り（指摘 7）。2 往復で、孫 R:A:Q2-1 の aggregation を、
   * 中間 R:A:Q1-1 が「当てはまらない」・根 R-1 が答えで解決済みなので、深さ 2 の (b) として引き継ぐ。
   * 判定値は注入せず、偽の判定の実応答で走らせ、実際に書いたファイルを読む。
   */
  async function runAncestorDepthInherit(): Promise<{ readonly result: PlanResult; readonly dir: string }> {
    const source = "タスクを記録する。件数を合計する。";
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する", position: spanOf("タスクを記録する") },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
      // 1 往復目：R-1 の aggregation に答える
      structured(inheritedQuestion("OI:catalog:R-1:aggregation")),
      structured(SURFACE_CLEAR),
      // 2 往復目：R:A:Q1-1 の counted-state に答える
      structured(inheritedQuestion("OI:catalog:R:A:Q1-1:counted-state")),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswersWithNoApply({ "R-1": { unspec: ["aggregation"] } }, ["R-1", "R-2"]),
      // 中間 R:A:Q1-1 は counted-state を開き、aggregation は当てはまらない（祖先へ進める）
      ...catalogAnswersWithNoApply(
        { "R:A:Q1-1": { unspec: ["counted-state"], noApply: ["aggregation"] } },
        ["R:A:Q1-1"],
      ),
      // 孫 R:A:Q2-1 は aggregation を開く（根 R-1 で解決済みなので深さ 2 で引き継ぐ）
      ...catalogAnswersWithNoApply({ "R:A:Q2-1": { unspec: ["aggregation"] } }, ["R:A:Q2-1"]),
      ...coverAnswers(["A:Q1-1", "A:Q2-1"]),
    });
    const dir = `${directory}/ancestor-depth-1016`;
    const planSpy = vi.spyOn(planRunModule, "runPlan");
    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", "answers.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "answers.json" ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });
    const result = await (planSpy.mock.results[planSpy.mock.results.length - 1]?.value as Promise<PlanResult>);
    planSpy.mockRestore();
    return { result, dir };
  }

  it("祖先から深さ 2 で引き継いだ実走りで、実際に書いた plan-record と trace に ancestor_inherited と inherit_depth が出る", async () => {
    const { result, dir } = await runAncestorDepthInherit();
    expect(result.kind).toBe("confirmed");
    // 実結果の 2 往復目の記録に ancestor_inherited が 1（注入していない）
    expect(result.diffReviews[1]?.inherit.ancestorInherited).toBe(1);
    // 実際に書いた plan-record の 2 往復目に ancestor_inherited が出る（値を結果に注入していない）
    const record = (await readPlanRecord(dir)) as unknown as {
      readonly diff_reviews: readonly { readonly inherit: Record<string, unknown> }[];
    };
    expect(record.diff_reviews[1]?.inherit["ancestor_inherited"]).toBe(1);
    // 実際に書いた trace に、深さ 2 の inherited 行が出る（実経路）
    const trace = JSON.parse(
      await fs.readFile(`${dir}/${PLAN_CATALOG_TRACE_FILE}`, "utf8"),
    ) as { readonly catalog: readonly Record<string, unknown>[] };
    const depthRow = trace.catalog.find(
      (row) =>
        row["requirement_id"] === "R:A:Q2-1" &&
        row["facet_id"] === "aggregation" &&
        row["disposition"] === "inherited",
    );
    expect(depthRow).toBeDefined();
    expect(depthRow?.["inherit_depth"]).toBe(2);
    // 根拠の決定の理由に、祖先の事項 ID（根 R-1 の aggregation）が入る
    if (result.kind !== "confirmed") return;
    const inheritedIssue = result.plan.open_issues.find(
      (issue) => issue.id === "OI:catalog:R:A:Q2-1:aggregation",
    );
    expect(inheritedIssue?.status).toBe("resolved");
    expect(result.plan.decisions.find((decision) => decision.id === inheritedIssue?.resolution?.decision_id)?.reason).toContain(
      "OI:catalog:R-1:aggregation",
    );
  });

  /**
   * 別々の要件の洗い出しの事項（R-1・R-2）を 1 問（alsoCloses）で閉じる走りを、`runCli` で流す。
   * 閉じた要件は 2 つなので B-1 の探索はせず、追加欄はどれも 0 になる（Review 指摘 2・4）。
   */
  async function runTwoRequirementClosure(): Promise<{ readonly result: PlanResult; readonly dir: string }> {
    const source = "タスクを記録する。件数を合計する。";
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する", position: spanOf("タスクを記録する") },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const surfaceTwo = {
      ambiguities: [
        { id: "OI-a", requirementId: "R-1", text: "数をどう出すか", critical: true },
        { id: "OI-b", requirementId: "R-2", text: "丸め方をどうするか", critical: true },
      ],
      unwritable: [],
    };
    const groupedQuestion = {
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
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surfaceTwo),
      structured(groupedQuestion),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      ...catalogUnspecifiedFor({ "R:A:Q1-1": ["period"] }, ["R:A:Q1-1"]),
      ...coverAnswers(["A:Q1-1"]),
    });
    const dir = `${directory}/two-requirement-closure-1016`;
    const planSpy = vi.spyOn(planRunModule, "runPlan");
    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", "answers.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "answers.json" ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: () => {},
    });
    const result = await (planSpy.mock.results[planSpy.mock.results.length - 1]?.value as Promise<PlanResult>);
    planSpy.mockRestore();
    return { result, dir };
  }

  it("指摘 4（実経路・CLI）：別々の要件を 1 問で閉じた走りは、追加欄が出ず、旧診断と plan-record の SHA-256 が base 9312a53 と同じ", async () => {
    // 入口は親 R-1 を決めるが何も引き継がない（引継ぎ 0）。追加欄はどれも 0 なので出さない。
    // `65d4fe7` では入口の複数親の検査を飛ばして noParent: 0・multipleParents: 1 になり、
    // plan-record の SHA-256 も変わっていた（二重測定で確認）。
    const { result, dir } = await runTwoRequirementClosure();
    expect(result.kind).toBe("confirmed");
    expect(result.diffReviews[0]?.inherit).toMatchObject({ noParent: 1, multipleParents: 0 });
    expect(result.diffReviews[0]?.inherit.entranceInherited).toBeUndefined();
    expect(result.diffReviews[0]?.inherit.ancestorInherited).toBeUndefined();
    expect(result.diffReviews[0]?.inherit.stoppedAtIntermediate).toBeUndefined();
    // **実際に書いた plan-record.json**（メモリ内で差し替えていない）の SHA-256 を、base 9312a53 で採った値に固定する
    const written = await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8");
    expect(await sha256Hex(written)).toBe("255bae1c18891be4becccc1294aa07ddb073aaf388ec1e54fd08a9a7b1cc86c7");
    // 追加欄が本当に現れないことも、書いた記録の JSON で確かめる
    const record = JSON.parse(written) as {
      readonly diff_reviews: readonly { readonly inherit: Record<string, unknown> }[];
    };
    expect(record.diff_reviews[0]?.inherit).not.toHaveProperty("entrance_inherited");
    expect(record.diff_reviews[0]?.inherit).not.toHaveProperty("ancestor_inherited");
    expect(record.diff_reviews[0]?.inherit).not.toHaveProperty("stopped_at_intermediate");
  });
});

// ── Issue #948：条件の指摘の記録を trace にだけ置き、plan-record には件数だけを写す ──────────

describe("T2条件指摘の記録", () => {
  it("条件の指摘の詳細を trace に残し、plan-record には件数だけを写す（ID・引用・本文の目印は出ない）", async () => {
    const source = "MARKSRC1を記録する。MARKSRC2を合計する。";
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        {
          id: "MARKID1",
          text: "MARKTEXT1を記録できる",
          quote: "MARKSRC1を記録する。",
          position: spanOf("MARKSRC1を記録する。"),
        },
        {
          id: "MARKID2",
          text: "MARKTEXT2を合計できる",
          quote: "MARKSRC2を合計する。",
          position: spanOf("MARKSRC2を合計する。"),
        },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const answer = {
      uncovered: [{ start: 0, end: 3 }],
      findingDetails: [{ uncoveredIndex: 0, missingKind: "time", requirementIds: ["MARKID1"] }],
    };
    // 初回の P2 が覆いを含む（会話の指摘）→ 作り直し → 作り直しの P2 も覆いを含み、問いの前に止まる
    const recording = createRecordingClient([
      structured(list),
      structured(answer),
      structured(FINDING_MISSING),
      structured(list),
      structured(answer),
      structured(FINDING_MISSING),
    ]);
    const dir = `${directory}/condition-findings-record`;
    const answersPath = "condition-findings-answers.json";

    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan-only", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: () => {},
    });
    expect(code).toBe(EXIT_RUN_FAILED);

    // trace には、元の添字・範囲・行き先・種類・対象 ID・照合状態が残る
    const trace = JSON.parse(await fs.readFile(`${dir}/${PLAN_REVERSE_CHECK_TRACE_FILE}`, "utf8"));
    expect(trace.rounds[0].condition_findings).toEqual({
      rows: [
        {
          index: 0,
          range: { start: 0, end: 3 },
          destination: "remaining",
          kind: "time",
          requirement_ids: ["MARKID1"],
          match: "matched",
          failure: null,
        },
      ],
      orphans: [],
    });
    // 2 つの往復（初回・作り直し）のどちらにも記録がある
    expect(trace.rounds.map((round: { readonly fix: string }) => round.fix)).toEqual(["initial", "whole-redo"]);
    for (const round of trace.rounds) expect(round.condition_findings).toBeDefined();
    // 確かめの記録（範囲・判定・外したか・確かめなかった理由・reason）も trace に残る（Issue #967）
    expect(trace.finding_checks).toHaveLength(2);
    expect(trace.finding_checks[0]).toMatchObject({
      phase: "redo",
      range: { start: 0, end: 3 },
      excluded: false,
      unchecked_reason: null,
    });
    expect(trace.finding_checks[0].trials).toEqual([
      {
        verdict: "missing",
        requirement_ids: [],
        reason: "条件の欠落として保つ",
        failure: null,
        kept: true,
      },
    ]);
    // 作り直しの前に保った指摘が再び挙がるので、停止の前は確かめずに保つ（Issue #967）
    expect(trace.finding_checks[1]).toEqual({
      phase: "stop",
      range: { start: 0, end: 3 },
      trials: [],
      excluded: false,
      unchecked_reason: "kept-before-redo",
    });

    // plan-record には件数だけが写り、ID・引用・本文・原文の目印は現れない
    const record = await readPlanRecord(dir);
    // 外した数・確かめなかった数・試行の数は、生の落ちの数とは別の欄（Issue #967）
    // 作り直しの前に保った指摘が再び挙がるので、停止の前は確かめずに保つ
    expect(record.requirements_diagnosis.finding_check).toEqual({ excluded: 0, unchecked: 1, attempts: 1 });
    const counts = record.requirements_diagnosis.rounds[0]?.condition_findings;
    expect(counts).toBeDefined();
    expect(counts?.whole).toMatchObject({ raw_count: 1, matched: 1, unbound: 0, missing: 0, invalid: 0 });
    expect(counts?.whole.kinds["time"]).toBe(1);
    expect(counts?.remaining).toMatchObject({ raw_count: 1, matched: 1 });
    expect(counts?.other).toMatchObject({ raw_count: 0, matched: 0 });
    expect(counts?.orphans).toBe(0);
    const recordText = JSON.stringify(record);
    for (const marker of ["MARKSRC1", "MARKSRC2", "MARKID1", "MARKID2", "MARKTEXT1", "MARKTEXT2"]) {
      expect(recordText).not.toContain(marker);
    }
    // 既存の plan-record の形は変えない（別ファイルのまま）
    expect(record).not.toHaveProperty("reverse_check_trace");
    expect(record).not.toHaveProperty("reverseCheckTrace");
  });
});

// ── Issue #957：Plan の停止の記録の写しと、古い形（欄の無い記録・結果）を読む ──────────────

describe("Plan の停止の記録（記録の写しと古い形。Issue #957）", () => {
  const CONDITIONS = {
    model: "gpt-x",
    effort: "low",
    budget_usd: 1,
    deadline_ms: 1,
    timeout_ms: null,
    vocabulary_version: "v1",
    prompt_version: "v1",
    contract_version: "v0.2",
    factory_version: "0.0.0",
    spec_engine_version: "0.0.0",
  };

  it("新しい欄を持たない古い結果でも、Plan の記録を空の並びで組み、古い記録をそのまま読める", () => {
    const result = relationResult();
    // 古い録画（新しい欄が無い）——欄の有無で落ちない
    expect(result).not.toHaveProperty("shapeRetries");
    expect(result).not.toHaveProperty("shapeRetryUnobserved");
    expect(result).not.toHaveProperty("questionCoverageMisses");
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(record.shape_retries).toEqual([]);
    expect(record.shape_retry_unobserved).toEqual([]);
    expect(record.question_coverage_misses).toEqual([]);
    // 欄の無い古い記録も、JSON としてそのまま読める（新しい欄を要求しない）
    const oldRecord: Record<string, unknown> = { ...record };
    delete oldRecord["shape_retries"];
    delete oldRecord["shape_retry_unobserved"];
    delete oldRecord["question_coverage_misses"];
    const read = JSON.parse(JSON.stringify(oldRecord)) as Record<string, unknown>;
    expect(read["shape_retries"]).toBeUndefined();
    expect(read["outcome"]).toBe(record.outcome);
  });

  it("申告の診断に、例外の出どころと種類と、束が失敗した段を、その欄があるときだけ載せる", () => {
    const base = {
      check: 1,
      requirementId: "R-1",
      part: "部分",
      reason: "理由",
      constraintIds: ["記録"],
      docVersion: "v1",
      stage: "triage",
      classification: "unknown",
      adapter: "none",
      confidence: null,
      evidenceId: null,
    };
    const result = {
      surfaceCheckDiagnostics: [
        { ...base, index: 0, uncheckedOrigin: "jev", uncheckedKind: "network" },
        // 束が失敗した段は、失敗した順に 3 段とも並べる（救われた印。未点検の例外は無い）
        {
          ...base,
          index: 1,
          classification: "vocabulary-hole",
          bundleFailures: [
            { stage: "triage", origin: "llm", kind: "timeout" },
            { stage: "support", origin: "jev", kind: "network" },
            { stage: "recheck", origin: "other", kind: "other" },
          ],
        },
        { ...base, index: 2 },
      ],
    } as unknown as PlanResult;
    const diagnostic = buildSurfaceCheckDiagnostic({ result, planId: "plan-1" });
    expect(diagnostic.claims[0]).toMatchObject({ unchecked_origin: "jev", unchecked_kind: "network" });
    expect(diagnostic.claims[0]).not.toHaveProperty("bundle_failures");
    // 束の失敗（救われた印）は、未点検の例外とは別の欄で、段・出どころ・種類の並びとして載る（Issue #1006）
    expect(diagnostic.claims[1]).toMatchObject({
      bundle_failures: [
        { stage: "triage", origin: "llm", kind: "timeout" },
        { stage: "support", origin: "jev", kind: "network" },
        { stage: "recheck", origin: "other", kind: "other" },
      ],
    });
    expect(diagnostic.claims[1]).not.toHaveProperty("unchecked_origin");
    expect(diagnostic.claims[1]).not.toHaveProperty("unchecked_kind");
    expect(diagnostic.claims[2]).not.toHaveProperty("unchecked_origin");
    expect(diagnostic.claims[2]).not.toHaveProperty("unchecked_kind");
    expect(diagnostic.claims[2]).not.toHaveProperty("bundle_failures");
    // 文・状態コードは載らない（出どころと種類だけ）
    const text = JSON.stringify(diagnostic);
    expect(text).not.toContain("秘密の文");
  });

  it("確定しなかった結果は新しい欄に一覧を書き、確定した結果は null にする（包みの版は変えない）", () => {
    const unfinished = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", kind: "existence", origin: { input_id: "S-1", quote: "タスクを記録する" }, parts: [] },
      ],
      decisions: [],
      acceptedUnwritable: [],
      openIssues: [{ id: "OI-1", text: "誰の分を数えるか", critical: true, status: "open" }],
    };
    const stopped = { kind: "stopped", reason: "malformed", failure: null, unfinished } as unknown as PlanResult;
    const stoppedOut = buildPlanOnlyResult({
      result: stopped,
      planSha256: null,
      sourceSha256: "abc",
      conditions: CONDITIONS,
    });
    expect(stoppedOut.schema_version).toBe(PLAN_ONLY_RESULT_SCHEMA);
    // 欄の名前は、確定した仕様（`plan`）と同じ snake_case で書く（Issue #957 の低-1）
    expect(stoppedOut.unfinished).toEqual({
      requirements: unfinished.requirements,
      decisions: unfinished.decisions,
      accepted_unwritable: [],
      open_issues: unfinished.openIssues,
    });
    const unfinishedKeys = Object.keys(stoppedOut.unfinished ?? {});
    expect(unfinishedKeys).toHaveLength(4);
    for (const key of ["requirements", "decisions", "accepted_unwritable", "open_issues"]) {
      expect(unfinishedKeys).toContain(key);
    }
    // camelCase の欄は残さない
    expect(unfinishedKeys).not.toContain("acceptedUnwritable");
    expect(unfinishedKeys).not.toContain("openIssues");

    const confirmed = { kind: "confirmed", plan: CONFIRMED_PLAN, unfinished } as unknown as PlanResult;
    const confirmedOut = buildPlanOnlyResult({
      result: confirmed,
      planSha256: "sha",
      sourceSha256: "abc",
      conditions: CONDITIONS,
    });
    expect(confirmedOut.schema_version).toBe(PLAN_ONLY_RESULT_SCHEMA);
    expect(confirmedOut.unfinished).toBeNull();
  });

  it("新しい欄の無い確定済みの結果と、新しい欄のある確定済みの結果の両方を、Build の入口の検査が受ける", async () => {
    const plan = await confirmedPlan();
    const oldEnvelope = await envelopeOf(plan);
    const newEnvelope = await envelopeOf(plan, { unfinished: null });
    for (const envelope of [oldEnvelope, newEnvelope]) {
      const parsed = parsePlanFile(JSON.stringify(envelope));
      expect("envelope" in parsed).toBe(true);
      if (!("envelope" in parsed)) return;
      const validated = await validatePlanFile({
        envelope: parsed.envelope,
        source: SOURCE_TEXT,
        vocabularyVersion: VOCABULARY_VERSION,
      });
      expect(validated.kind).toBe("ok");
    }
  });
});

describe("Plan の停止の記録に本文を入れない（Issue #957）", () => {
  it("応答・事項・要件・例外の文の目印を、Plan の記録と申告の診断の追加の欄に写さない", () => {
    const mark = "MARK957TEXT";
    const result = {
      ...(relationResult() as unknown as Record<string, unknown>),
      shapeRetries: [
        {
          stage: "surface",
          check: 1,
          round: 1,
          attempt: 1,
          problems: [{ field: "ambiguities[0].id", code: "issue-id-reused" }],
          reusedIds: [{ id: "OI:1", sources: ["catalog"] }],
          duplicatedIds: ["OI:2"],
        },
      ],
      shapeRetryUnobserved: [],
      questionCoverageMisses: [
        {
          round: 1,
          attempt: 1,
          uncoveredIds: ["OI:9"],
          openIssues: 1,
          critical: 1,
          questions: 0,
          alsoCloses: 0,
          closedBySource: 0,
          remaining: 10,
        },
      ],
      // 既存の欄には本文（部分・理由）が入る。追加の欄（出どころ・種類）には入れない
      surfaceCheckDiagnostics: [
        {
          check: 1,
          index: 0,
          requirementId: "R-1",
          part: `${mark}部分`,
          reason: `${mark}理由`,
          constraintIds: [],
          docVersion: "v1",
          stage: "triage",
          classification: "unknown",
          adapter: "none",
          confidence: null,
          evidenceId: null,
          uncheckedOrigin: "jev",
          uncheckedKind: "network",
        },
      ],
    } as unknown as PlanResult;
    const record = buildPlanCliRecord({
      result,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    const diagnostic = buildSurfaceCheckDiagnostic({ result, planId: "plan-1" });
    const added = {
      shape_retries: record.shape_retries,
      shape_retry_unobserved: record.shape_retry_unobserved,
      question_coverage_misses: record.question_coverage_misses,
      unchecked: diagnostic.claims.map((claim) => ({
        unchecked_origin: claim.unchecked_origin,
        unchecked_kind: claim.unchecked_kind,
      })),
    };
    expect(JSON.stringify(added)).not.toContain(mark);
  });
});

// ── Issue #1007：目録の判定の値と、答え由来の要件の系統の根を、別ファイルに残す ──────────────
//
// **記録だけ**の直しである。新しいファイル 1 本に、目録の行と系統の行を書く。既存の記録（往復・結果・
// 申告の診断・逆照合の診断・関係の記録）の中身は変えない。値（要件の文・問い・答え・事項の文）は入れない。

/**
 * Issue #1007 の新しいファイル名と版。**比較元の製品コードには無い**ので、試験では文字列で持つ——HEAD の
 * 試験を比較元に当てたとき、ファイルの読み込み（import）で既存の試験まで落とさないためである。
 */
const CATALOG_TRACE_FILE = "plan-catalog-trace.json";
const CATALOG_TRACE_SCHEMA = "musunest-factory/plan-catalog-trace/v1";

interface PlanCatalogTraceShape {
  readonly schema_version: string;
  readonly plan_id: string;
  readonly catalog: readonly Record<string, unknown>[];
  readonly lineage: readonly Record<string, unknown>[];
}

async function readCatalogTrace(dir: string): Promise<PlanCatalogTraceShape> {
  return JSON.parse(await fs.readFile(`${dir}/${CATALOG_TRACE_FILE}`, "utf8")) as PlanCatalogTraceShape;
}

describe("目録の判定の値と、答え由来の要件の系統の根を、別ファイルに残す（04 §7・Issue #1007）", () => {
  it("確定した走りで、初回と差分の目録の行と、答えごとの系統の行が新しいファイルに出て、文は出ない", async () => {
    const dir = `${directory}/catalog-trace-confirmed`;
    const { code } = await runPlanOnly({ dir });
    expect(code).toBe(EXIT_OK);

    const trace = await readCatalogTrace(dir);
    expect(trace.schema_version).toBe(CATALOG_TRACE_SCHEMA);
    expect(trace.plan_id).toBe("local-plan-0");
    // 初回 2 要件 × 6 観点 + 差分 3 要件 × 6 観点
    expect(trace.catalog).toHaveLength(2 * CATALOG_FACETS.length + 3 * CATALOG_FACETS.length);
    expect(trace.catalog.filter((row) => row["check"] === 1)).toHaveLength(2 * CATALOG_FACETS.length);
    expect(trace.catalog.filter((row) => row["check"] === 2)).toHaveLength(3 * CATALOG_FACETS.length);
    // 偽の判定はすべて「決まっている」なので、開いた観点は無い
    expect(trace.catalog.every((row) => row["disposition"] === "not-open")).toBe(true);
    // 系統の行：3 つの答えの親は、問いの主の事項の対象の要件（R-1・R-1・R-2）。どれも根は同じ
    expect(trace.lineage).toEqual([
      {
        answer_id: "A:Q1-1",
        requirement_id: "R:A:Q1-1",
        parent_requirement_id: "R-1",
        root_requirement_id: "R-1",
        depth: 1,
      },
      {
        answer_id: "A:Q1-2",
        requirement_id: "R:A:Q1-2",
        parent_requirement_id: "R-1",
        root_requirement_id: "R-1",
        depth: 1,
      },
      {
        answer_id: "A:Q1-3",
        requirement_id: "R:A:Q1-3",
        parent_requirement_id: "R-2",
        root_requirement_id: "R-2",
        depth: 1,
      },
    ]);

    // 台本の要件の文・問い・答え・事項の文が現れない（ID・観点 ID・数・有限の分類だけ）
    const text = await fs.readFile(`${dir}/${CATALOG_TRACE_FILE}`, "utf8");
    for (const requirement of REQUIREMENT_LIST_OUTPUT.requirements) expect(text).not.toContain(requirement.text);
    for (const question of QUESTIONS_THREE.questions) expect(text).not.toContain(question.text);
    for (const asked of QUESTIONS_THREE.questions) {
      for (const option of asked.choices) expect(text).not.toContain(option.text);
    }
    expect(text).not.toContain("誰の分を数えるか");
    expect(text).not.toContain("合計の丸め方");
    expect(text).not.toContain("全員で数える");
    expect(text).not.toContain('"text"');
  });

  it("差分点検が無い走りは、初回の目録の行だけを持つ（系統の行は空）", async () => {
    const dir = `${directory}/catalog-trace-no-diff`;
    const recording = planOnlyCleanRecording();
    const { code } = await runPlanOnly({
      dir,
      recording: recording.client,
      judge: cleanJudge(),
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
    });
    expect(code).toBe(EXIT_OK);

    const trace = await readCatalogTrace(dir);
    expect(trace.catalog).toHaveLength(2 * CATALOG_FACETS.length);
    expect(trace.catalog.every((row) => row["check"] === 1 && row["round"] === 1)).toBe(true);
    expect(trace.lineage).toEqual([]);
  });

  it("途中で止まった走り（予算・締切・段の失敗）でも、新しいファイルが書かれ、そこまでの行を持つ", async () => {
    // 予算で止まる（目録を呼ぶ前）
    const budgetDir = `${directory}/catalog-trace-budget`;
    await runPlanOnly({ dir: budgetDir, extraArgs: ["--budget", "0.000001"] });
    const budget = await readCatalogTrace(budgetDir);
    expect(budget.schema_version).toBe(CATALOG_TRACE_SCHEMA);
    expect(budget.catalog).toEqual([]);

    // 初回の洗い出しで止まる（目録の行は書かれ、事項の登録に届いていない行は not-open のまま）
    const surfaceFailedDir = `${directory}/catalog-trace-surface-failed`;
    const surfaceFailedRecording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
    ]);
    await runPlanOnly({
      dir: surfaceFailedDir,
      recording: surfaceFailedRecording.client,
      judge: createFakeJudge(catalogUnspecifiedFor({ "R-1": ["aggregation"] })),
    });
    const surfaceFailed = await readCatalogTrace(surfaceFailedDir);
    expect(surfaceFailed.catalog).toHaveLength(2 * CATALOG_FACETS.length);
    expect(surfaceFailed.catalog.every((row) => row["disposition"] === "not-open")).toBe(true);
    const unreflected = surfaceFailed.catalog.find(
      (row) => row["requirement_id"] === "R-1" && row["facet_id"] === "aggregation",
    );
    expect(unreflected?.["status"]).toBe("開いている");

    // 締切で止まる（P6 の判定の直前。目録は初回と差分の両方を終えている）
    const deadlineDir = `${directory}/catalog-trace-deadline`;
    let clock = 0;
    const deadlineBase = planOnlyJudge();
    const deadlineJudge: Judge = {
      async judge(request) {
        if (Object.keys(request.questions).some((name) => name.startsWith("cover:"))) clock = 1001;
        return deadlineBase.judge(request);
      },
    };
    await runPlanOnly({ dir: deadlineDir, judge: deadlineJudge, deadlineMs: 1000, now: () => clock });
    const deadline = await readCatalogTrace(deadlineDir);
    expect(deadline.catalog).toHaveLength(2 * CATALOG_FACETS.length + 3 * CATALOG_FACETS.length);
    expect(deadline.lineage).toHaveLength(3);

    // 総呼び出し数で止まる（P1・P2 と目録の判定のあと、洗い出しの呼び出しで止まる）
    const callLimitDir = `${directory}/catalog-trace-call-limit`;
    await runPlanOnly({ dir: callLimitDir, limits: { ...AGENT_LIMITS, callCount: 3 } });
    const callLimit = await readCatalogTrace(callLimitDir);
    expect(callLimit.catalog).toHaveLength(2 * CATALOG_FACETS.length);
    expect(callLimit.lineage).toEqual([]);

    // 段の失敗で止まる（問いの段。目録の初回だけを終えている）
    const failedDir = `${directory}/catalog-trace-failed`;
    const failedRecording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured({ questions: "並びでない" }),
      structured({ questions: "並びでない" }),
    ]);
    await runPlanOnly({
      dir: failedDir,
      extraArgs: ["--answers", "empty.json"],
      readFile: async (path) => (path === "empty.json" ? JSON.stringify({}) : SOURCE_TEXT),
      recording: failedRecording.client,
      judge: createFakeJudge(catalogAnswers()),
    });
    const failed = await readCatalogTrace(failedDir);
    expect(failed.catalog).toHaveLength(2 * CATALOG_FACETS.length);
    expect(failed.catalog.every((row) => row["check"] === 1)).toBe(true);
    expect(failed.lineage).toEqual([]);
  });
});

// ── Issue #1008：差分点検が目録と洗い出しへ渡した入力を、別ファイルに写して残す ──────────────
//
// **記録だけ**の直しである。新しいファイル 1 本に、差分点検 1 回ごとの入力を、渡した値のまま書く。既存の
// 記録（往復・結果・申告の診断・逆照合の診断・関係の記録・目録の trace）と、納品物・manifest の中身は
// 変えない。差分点検が無い走りは空の並び。

/**
 * Issue #1008 の新しいファイル名と版。**比較元の製品コードには無い**ので、試験では文字列で持つ——HEAD の
 * 試験を比較元に当てたとき、ファイルの読み込み（import）で既存の試験まで落とさないためである。
 */
const DIFF_INPUT_TRACE_FILE = "plan-diff-input-trace.json";
const DIFF_INPUT_TRACE_SCHEMA = "musunest-factory/plan-diff-input-trace/v1";

interface PlanDiffInputTraceShape {
  readonly schema_version: string;
  readonly plan_id: string;
  readonly diffs: readonly Record<string, unknown>[];
}

async function readDiffInputTrace(dir: string): Promise<PlanDiffInputTraceShape> {
  return JSON.parse(await fs.readFile(`${dir}/${DIFF_INPUT_TRACE_FILE}`, "utf8")) as PlanDiffInputTraceShape;
}

describe("差分点検が目録と洗い出しへ渡した入力を、別ファイルに残す（04 §7・Issue #1008）", () => {
  it("確定した走りで、差分点検 1 回ごとの写しが新しいファイルに出て、渡した値（要件の文・事項の文）を含む", async () => {
    const dir = `${directory}/diff-input-trace-confirmed`;
    const { code } = await runPlanOnly({ dir });
    expect(code).toBe(EXIT_OK);

    const trace = await readDiffInputTrace(dir);
    expect(trace.schema_version).toBe(DIFF_INPUT_TRACE_SCHEMA);
    expect(trace.plan_id).toBe("local-plan-0");
    // 3 問に答えたあとの差分点検 1 回（往復の版 2・点検の版 2）。差分は答え由来の 3 要件
    expect(trace.diffs).toHaveLength(1);
    const diff = trace.diffs[0] as {
      readonly round: number;
      readonly check: number;
      readonly catalogRequirements: readonly { readonly id: string; readonly text: string }[];
      readonly surface: {
        readonly list: { readonly requirements: readonly { readonly id: string }[] };
        readonly targetRequirementIds: readonly string[];
        readonly context?: unknown;
      };
      readonly issues: readonly Record<string, unknown>[];
    };
    expect(diff.round).toBe(2);
    expect(diff.check).toBe(2);
    expect(diff.catalogRequirements.map((requirement) => requirement.id)).toEqual([
      "R:A:Q1-1",
      "R:A:Q1-2",
      "R:A:Q1-3",
    ]);
    expect(diff.surface.targetRequirementIds).toEqual(["R:A:Q1-1", "R:A:Q1-2", "R:A:Q1-3"]);
    expect(diff.surface.context).toBeDefined();

    // 渡した値のまま（要件の文・事項の文）を含む——探針がそのまま段へ渡せる
    const text = await fs.readFile(`${dir}/${DIFF_INPUT_TRACE_FILE}`, "utf8");
    for (const requirement of REQUIREMENT_LIST_OUTPUT.requirements) {
      // 初回の要件は文脈と索引に現れる（点検の対象ではない）
      expect(text).toContain(requirement.text);
    }
    // 答え由来の要件の文（選択肢の文）も、渡した値として入る
    expect(text).toContain("全員");
    // 事項の索引は ID・状態・由来・対象の要件 ID・観点 ID だけ（事項の文は持たない）
    const issueRowKeys = ["facetId", "issueId", "origin", "requirementId", "status"];
    for (const row of diff.issues) {
      expect(Object.keys(row)).toHaveLength(issueRowKeys.length);
      expect(Object.keys(row)).toEqual(expect.arrayContaining(issueRowKeys));
    }
  });

  it("差分点検が無い走りは空の並びで書く", async () => {
    const dir = `${directory}/diff-input-trace-no-diff`;
    const recording = planOnlyCleanRecording();
    const { code } = await runPlanOnly({
      dir,
      recording: recording.client,
      judge: cleanJudge(),
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
    });
    expect(code).toBe(EXIT_OK);

    const trace = await readDiffInputTrace(dir);
    expect(trace.schema_version).toBe(DIFF_INPUT_TRACE_SCHEMA);
    expect(trace.diffs).toEqual([]);
  });

  it("予算で止まる走りでも、新しいファイルが書かれ、空の並びを持つ（差分点検に届かない）", async () => {
    const dir = `${directory}/diff-input-trace-budget`;
    await runPlanOnly({ dir, extraArgs: ["--budget", "0.000001"] });
    const trace = await readDiffInputTrace(dir);
    expect(trace.schema_version).toBe(DIFF_INPUT_TRACE_SCHEMA);
    expect(trace.diffs).toEqual([]);
  });

  it("新しいファイルは納品物と manifest に入らず、既存の記録（plan-record・plan-result）の中身も変えない", async () => {
    // `--plan`（Plan→Build）を、差分点検の無い組で通しで流す（納品物の manifest まで作る）
    const dir = `${directory}/diff-input-trace-bundle`;
    const recording = planThenBuildCleanRecording();
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => cleanJudge(),
      now: () => 0,
      terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
      log: () => {},
    });
    expect(code).toBe(EXIT_OK);

    // `--out` の直下に新しいファイルができる（差分点検が無い組なので空の並び）
    const trace = await readDiffInputTrace(dir);
    expect(trace.schema_version).toBe(DIFF_INPUT_TRACE_SCHEMA);
    expect(trace.diffs).toEqual([]);

    // 納品物の manifest に、この新しいファイルは入らない（納品物のファイルだけを載せる）
    const manifest = JSON.parse(await fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")) as {
      readonly files: readonly { readonly path: string }[];
    };
    expect(manifest.files.map((file) => file.path)).not.toContain(DIFF_INPUT_TRACE_FILE);
    // 納品物の直下（`artifacts/`）に、新しいファイルは無い（置き場は `--out` の直下で、`artifacts/` の外）
    await expect(fs.readFile(`${dir}/artifacts/${DIFF_INPUT_TRACE_FILE}`, "utf8")).rejects.toThrow();

    // plan-record.json に、この欄は現れない（別ファイルにだけ書く）
    const recordText = await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8");
    expect(recordText).not.toContain("plan-diff-input-trace");
    expect(recordText).not.toContain('"diffInputTrace"');
    expect(recordText).not.toContain('"diff_input_trace"');
    // plan-result.json にも現れない（`--plan` は plan-result を書かないが、念のため無いことを確かめる）
    await expect(fs.readFile(`${dir}/${PLAN_ONLY_RESULT_FILE}`, "utf8")).rejects.toThrow();
  });
});

// ── Issue #1021：既定を当てる前に系統の祖先を見る欄を、該当するときだけ書く ─────────────

describe("既定を当てなかった件数と根拠の祖先を、該当するときだけ記録と trace に書く（Issue #1021）", () => {
  /** 根 R-1 → 子 R:A:Q1-1 → 孫 R:A:Q2-1 の走りを回し、実際に書いたファイルを読む */
  async function runDefaultAncestor(options: { readonly disableRule?: boolean } = {}): Promise<{
    readonly result: PlanResult;
    readonly dir: string;
    readonly views: readonly PlanConfirmationView[];
    readonly recording: ReturnType<typeof createRecordingClient>;
    readonly logLines: readonly string[];
  }> {
    const source = "タスクを記録する。件数を合計する。";
    const spanOf = (quote: string): { readonly start: number; readonly end: number } => {
      const start = source.indexOf(quote);
      return { start, end: start + quote.length };
    };
    const list = {
      requirements: [
        { id: "R-1", text: "タスクを記録できる", quote: "タスクを記録する", position: spanOf("タスクを記録する") },
        { id: "R-2", text: "件数を合計できる", quote: "件数を合計する", position: spanOf("件数を合計する") },
      ],
      framing: [],
      decisions: [],
      unresolved: [],
    };
    const surfaceRoot = {
      ambiguities: [{ id: "OI-extra", requirementId: "R-1", text: "ほかに何を数えるか", critical: true }],
      unwritable: [],
    };
    const surfaceChild = {
      ambiguities: [{ id: "OI-child", requirementId: "R:A:Q1-1", text: "子の曖昧さ", critical: true }],
      unwritable: [],
    };
    const recording = createRecordingClient([
      structured(list),
      structured(REVERSE_CHECK_OUTPUT),
      structured(surfaceRoot),
      structured(inheritedQuestion("OI-extra")),
      structured(surfaceChild),
      structured(inheritedQuestion("OI-child")),
      structured(SURFACE_CLEAR),
      structured(inheritedQuestion("OI:catalog:R:A:Q2-1:period")),
      structured(SURFACE_CLEAR),
      ...recordedRunFromPlan(),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswersWithNoApply(
        {
          // 根 R-1 はすべて「決まっている」・中間 R:A:Q1-1 は period を「当てはまらない」
          "R-1": options.disableRule === true ? { noApply: ["period"] } : {},
          "R:A:Q1-1": { noApply: ["period"] },
          "R:A:Q2-1": { unspec: ["period"] },
          "R:A:Q3-1": {},
        },
        ["R-1", "R-2", "R:A:Q1-1", "R:A:Q2-1", "R:A:Q3-1"],
      ),
      ...coverAnswers(["A:Q1-1", "A:Q2-1", "A:Q3-1"]),
    });
    const dir = options.disableRule === true
      ? `${directory}/default-ancestor-1021-disabled`
      : `${directory}/default-ancestor-1021`;
    const views: PlanConfirmationView[] = [];
    const logLines: string[] = [];
    const originalRunPlan = planRunModule.runPlan;
    const planSpy = vi.spyOn(planRunModule, "runPlan").mockImplementation((input) =>
      originalRunPlan({
        ...input,
        responder: {
          ...input.responder,
          confirm: (view: PlanConfirmationView) => {
            views.push(view);
            return input.responder.confirm(view);
          },
        },
      }),
    );
    await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan", "--answers", "answers.json"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async (path) => (path === "answers.json" ? JSON.stringify({}) : source),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => {
        logLines.push(line);
      },
    });
    const result = await (planSpy.mock.results[planSpy.mock.results.length - 1]?.value as Promise<PlanResult>);
    planSpy.mockRestore();
    return { result, dir, views, recording, logLines };
  }

  it("当てなかった件数を実際に書いた plan-record に出し、目録の行に根拠の祖先を出し、当たらなかった行には出さない", async () => {
    const { result, dir } = await runDefaultAncestor();
    expect(result.kind).toBe("confirmed");
    // 記録：2 往復目の差分点検で、孫の period を既定で閉じなかった（値を注入していない）
    expect(result.diffReviews[1]?.inherit.defaultsNotApplied).toBe(1);
    expect(result.diffReviews[1]?.inherit.defaultsStoppedUnknown).toBeUndefined();
    const record = (await readPlanRecord(dir)) as unknown as {
      readonly diff_reviews: readonly { readonly inherit: Record<string, unknown> }[];
    };
    expect(record.diff_reviews[1]?.inherit["defaults_not_applied"]).toBe(1);
    expect(record.diff_reviews[1]?.inherit).not.toHaveProperty("defaults_stopped_unknown");
    // trace：既定を当てなかった行だけが根拠の祖先を持つ
    const trace = JSON.parse(await fs.readFile(`${dir}/${PLAN_CATALOG_TRACE_FILE}`, "utf8")) as {
      readonly catalog: readonly Record<string, unknown>[];
    };
    const suppressed = trace.catalog.find(
      (row) => row["requirement_id"] === "R:A:Q2-1" && row["facet_id"] === "period",
    );
    expect(suppressed?.["default_ancestor_requirement_id"]).toBe("R-1");
    // 既定を当てた（当たらなかった）行には、欄を出さない
    const other = trace.catalog.find((row) => row["requirement_id"] === "R:A:Q1-1" && row["facet_id"] === "period");
    expect(other).not.toHaveProperty("default_ancestor_requirement_id");
    // 件数の欄は、値（事項 ID・要件 ID・文）を含まない
    expect(JSON.stringify(record.diff_reviews[1]?.inherit)).not.toContain("OI:");
    expect(JSON.stringify(record.diff_reviews[1]?.inherit)).not.toContain("R:A:");
  });

  it("確認の本文で、D:ancestor を既定とは別の見出しで出し、該当が無ければ見出しを出さない（Issue #1032）", async () => {
    const { result } = await runDefaultAncestor();
    expect(result.kind).toBe("confirmed");
    if (result.kind !== "confirmed") return;
    const view = {
      plan: {
        schema_version: result.plan.schema_version,
        plan_id: result.plan.plan_id,
        revision: result.plan.revision,
        vocabulary_version: result.plan.vocabulary_version,
        inputs: result.plan.inputs,
        requirements: result.plan.requirements,
        open_issues: result.plan.open_issues,
        decisions: result.plan.decisions,
        accepted_unwritable: result.plan.accepted_unwritable,
      },
      diff: [],
      unwritable: [],
      closedByDefault: [],
    };
    const lines: string[] = [];
    writeConfirmationBody((line) => lines.push(line), view);
    expect(lines.some((line) => line === "祖先の上で決まっていたこと（観点・値・理由）:")).toBe(true);
    expect(
      lines.some(
        (line) =>
          line.includes(planRunModule.ancestorDecisionValue("R-1")) &&
          line.includes(planRunModule.ancestorDecisionReason("R-1", "period")),
      ),
    ).toBe(true);
    // 既定で閉じた事項は無いので、既定の見出しは出さない
    expect(lines.some((line) => line.startsWith("既定で決めたこと"))).toBe(false);
    // 該当が無ければ、祖先の見出しも出さない
    const plain: string[] = [];
    writeConfirmationBody((line) => plain.push(line), {
      ...view,
      plan: { ...view.plan, decisions: [] },
    });
    expect(plain.some((line) => line.startsWith("祖先の上で決まっていたこと"))).toBe(false);
  });

  it("確認の画面の view に、D:ancestor で閉じた事項を別の欄で渡す（Issue #1036）", async () => {
    const { result, views } = await runDefaultAncestor();
    expect(result.kind).toBe("confirmed");
    const view = views[views.length - 1];
    expect(view).toBeDefined();
    const closures = view?.ancestorClosures;
    expect(closures).toHaveLength(1);
    expect(closures?.[0]).toEqual({
      decisionId: "D:ancestor:OI:catalog:R:A:Q2-1:period",
      requirementId: "R:A:Q2-1",
      facetId: "period",
      ancestorRequirementId: "R-1",
    });
    const ancestorDecisionCount =
      view?.plan.decisions.filter((decision) => decision.id.startsWith("D:ancestor:")).length ?? 0;
    expect(closures?.length).toBe(ancestorDecisionCount);
    expect(ancestorDecisionCount).toBe(1);
  });

  it("規則が働かない走りの view は、ancestorClosures の欄を持たない（Issue #1036）", async () => {
    const { result, views } = await runDefaultAncestor({ disableRule: true });
    expect(result.kind).toBe("confirmed");
    const view = views[views.length - 1];
    expect(view).toBeDefined();
    expect(view).not.toHaveProperty("ancestorClosures");
    const ancestorDecisionCount =
      view?.plan.decisions.filter((decision) => decision.id.startsWith("D:ancestor:")).length ?? 0;
    expect(ancestorDecisionCount).toBe(0);
  });

  it("規則が働いた走りの要求・記録・trace・確認の本文のバイト列を固定する（Issue #1036）", async () => {
    const { recording, dir, logLines } = await runDefaultAncestor();
    const requests = await sha256Hex(JSON.stringify({ structured: recording.structured, tools: recording.tools }));
    const requestsWithoutFacetId = await sha256Hex(
      JSON.stringify({
        structured: recording.structured.map((request) => stripDiffFacetId(request)),
        tools: recording.tools,
      }),
    );
    const planRecord = await sha256Hex(await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8"));
    const trace = await sha256Hex(await fs.readFile(`${dir}/${PLAN_CATALOG_TRACE_FILE}`, "utf8"));
    const start = logLines.indexOf("この仕様で作ります。");
    const end = logLines.indexOf(AUTO_BUILD_LINE, start);
    const bodyLines = start < 0 ? [] : logLines.slice(start, end < 0 ? undefined : end);
    const confirmationBody = await sha256Hex(bodyLines.join("\n"));
    expect({ requests, planRecord, trace, confirmationBody }).toEqual({
      // 要求は差分の洗い出しの schema に facetId の欄と必須の 1 語が入る分だけ変わる（Issue #1051）
      requests: "8d8debb75df25f552a27f1783ae38d671a47ee0359b5db11a2931234a679c154",
      planRecord: "8626a4aee7947c5953e3b364684256eb3e1ef47957a7a1678991402628e469cf",
      trace: "50e50b0570f89c4ab624181614e2ff89920a3b1dd8e0bd7ae7a79cb2028891dd",
      confirmationBody: "14fa15dc7604d0b7ab633508ccc968c38ee835fbce7c2b0df1bb655d2471fc3e",
    });
    // 差分の洗い出しの要求から facetId の欄と必須の 1 語を除いた写しは、変更前の固定値と同じ（Issue #1051）
    expect(requestsWithoutFacetId).toBe("74b94d6ee95e8591f4561be36773baebb7fd817766d64c4dd1bf1445a2448b83");
  });
});

// ── Issue #1049：切り替えがあった CLI の記録に欄が出て、無ければ欄の名前も出ない ─────────────

describe("切り替えがあった CLI の記録に欄が出て、無ければ欄の名前も出ない（Issue #1049）", () => {
  const MARK = "MARK_CLI_FALLBACK_422";

  async function runCliPlanOnlyWithJudge(
    dir: string,
    withFallback: boolean,
  ): Promise<{ readonly code: number; readonly text: string }> {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_CLEAR),
    ]);
    const base = createFakeJudge({ ...catalogAnswers(), ...coverAnswers([]) });
    const primary: Judge = {
      source: "jev",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        if (Object.keys(request.questions).some((name) => name.startsWith("catalog"))) {
          throw new JevAdapterError("invalidRequest", MARK, 422);
        }
        const response = await base.judge(request);
        return { ...response, answeredBy: "jev" };
      },
    };
    const innerLlm = createFakeJudge({ ...catalogAnswers(), ...coverAnswers([]) }, { model: "fake-llm" });
    const llm: Judge = {
      source: "llm",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        const response = await innerLlm.judge(request);
        return { ...response, answeredBy: "llm" };
      },
    };
    const answersPath = "cli-1049-answers.json";
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--plan-only", "--answers", answersPath],
      env: { [API_KEY_ENV]: "sk-FAKE", ...(withFallback ? { [JEV_API_KEY_ENV]: "jev-key" } : {}) },
      readFile: async (path) => (path === answersPath ? JSON.stringify({}) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeJevJudge: () => primary,
      makeLlmJudge: () => llm,
      now: () => 0,
      log: () => {},
    });
    return { code, text: await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8") };
  }

  it("切り替えがあれば欄が出て例外の文は出ず、無ければ欄の名前も出ない", async () => {
    const withDir = `${directory}/cli-1049-with-fallback`;
    const withFallback = await runCliPlanOnlyWithJudge(withDir, true);
    expect(withFallback.code).toBe(EXIT_OK);
    const record = JSON.parse(withFallback.text) as Record<string, unknown>;
    expect(record["judge_primary_fallbacks"]).toEqual([
      { stage: "catalog", origin: "jev", kind: "invalidRequest", status: 422, count: 1 },
    ]);
    expect(record["judge_attempts_by_adapter"]).toEqual({ jev: 2, llm: 1, fake: 0, unknown: 0 });
    expect(withFallback.text).not.toContain(MARK);

    const withoutDir = `${directory}/cli-1049-without-fallback`;
    const withoutFallback = await runCliPlanOnlyWithJudge(withoutDir, false);
    expect(withoutFallback.code).toBe(EXIT_OK);
    const plain = JSON.parse(withoutFallback.text) as Record<string, unknown>;
    expect(plain).not.toHaveProperty("judge_primary_fallbacks");
    expect(plain).not.toHaveProperty("judge_attempts_by_adapter");
    expect(withoutFallback.text).not.toContain("judge_primary_fallbacks");
    expect(withoutFallback.text).not.toContain("judge_attempts_by_adapter");
  });
});

// ── Issue #1051：系統の祖先で既定が閉じた観点を、聞き直さず既定で閉じた記録 ────────────

describe("系統の祖先で既定が閉じた観点を既定で閉じた記録（Issue #1051）", () => {
  it("closed_by_root_default は closed_by_ancestor の直後、該当するときだけ出る", () => {
    const base = relationResult();
    const plain = buildPlanCliRecord({
      result: { ...base, closedByAncestor: [] } as unknown as PlanResult,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    expect(plain).not.toHaveProperty("closed_by_root_default");

    const withBoth = buildPlanCliRecord({
      result: {
        ...base,
        closedByAncestor: [
          { issueId: "OI-ancestor", facetId: "aggregation", ancestorRequirementId: "R-1" },
        ],
        closedByRootDefault: [
          {
            issueId: "OI-root-default",
            facetId: "period",
            defaultRequirementId: "R-1",
            decisionId: "D:default:OI:catalog:R-1:period",
            critical: true,
          },
        ],
      } as unknown as PlanResult,
      transcript: createPlanTranscript(),
      budgetUsd: 10,
      planId: "plan-1",
    });
    const keys = Object.keys(withBoth);
    const ancestorIndex = keys.indexOf("closed_by_ancestor");
    expect(ancestorIndex).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf("closed_by_root_default")).toBe(ancestorIndex + 1);
    expect(withBoth.closed_by_ancestor).toEqual([
      { issue_id: "OI-ancestor", facet_id: "aggregation", ancestor_requirement_id: "R-1" },
    ]);
    expect(withBoth.closed_by_root_default).toEqual([
      {
        issue_id: "OI-root-default",
        facet_id: "period",
        default_requirement_id: "R-1",
        decision_id: "D:default:OI:catalog:R-1:period",
        critical: true,
      },
    ]);
  });
});



// ── Issue #1060：OpenRouter の Plan のモデルごとの表 ──────────────────────────

const OPENROUTER_TABLE_MODEL = "deepseek/deepseek-v4.1-flash-1214";
const OPENROUTER_TABLE_LIMITS = {
  stage_output_limits: {
    surface: 65_536,
    questions: 65_536,
    requirements: 65_536,
    "reverse-check": 32_768,
  },
  judge_max_output_tokens: 16_384,
  timeout_ms: 600_000,
} as const;

/** 判定の adapter（本物の LLM の判定）に返す、問いの形に合った答えを組み立てる */
function dynamicJudgeOutput(request: LlmStructuredRequest): { readonly answers: Record<string, unknown> } {
  const parsed = JSON.parse(request.input) as {
    readonly questions: Record<
      string,
      { readonly kind: string; readonly criteria?: Readonly<Record<string, string>> | readonly string[] }
    >;
  };
  const answers: Record<string, unknown> = {};
  for (const [name, question] of Object.entries(parsed.questions)) {
    if (question.kind === "noul") {
      answers[name] = { noul: 1 };
    } else if (question.kind === "choice") {
      const criteria = question.criteria;
      const first = typeof criteria === "object" && criteria !== null && !Array.isArray(criteria)
        ? Object.keys(criteria)[0]
        : undefined;
      answers[name] = { choice: first ?? "x" };
    } else {
      const criteria = Array.isArray(question.criteria) ? question.criteria : [];
      answers[name] = { score: criteria[0] ?? "x" };
    }
  }
  return { answers };
}

/** 判定の要求（schemaName が judge-answers のもの）は本物の判定の adapter へ、ほかは台本の client へ回す */
function createJudgeRoutingClient(stageCalls: readonly RecordedCall[]) {
  const recording = createRecordingClient(stageCalls);
  const judgeRequests: LlmStructuredRequest[] = [];
  const client: LlmClient = {
    async callStructured<T>(request: LlmStructuredRequest) {
      if (request.schemaName === "judge-answers") {
        judgeRequests.push(request);
        return { output: dynamicJudgeOutput(request) as T, usage: undefined };
      }
      return recording.client.callStructured<T>(request);
    },
    callWithTools: (request: LlmToolRequest) => recording.client.callWithTools(request),
  };
  return { client, recording, judgeRequests };
}

/** 表のモデルの `--plan-only` を 1 回流す（本物の判定の adapter を既定で使う） */
async function runTablePlanOnly(input: {
  readonly dir: string;
  readonly stageCalls: readonly RecordedCall[];
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly client?: LlmClient;
  readonly makeLlmJudge?: (options: {
    readonly client: LlmClient;
    readonly model: string;
    readonly maxOutputTokens?: number;
  }) => Judge;
  readonly makeJevJudge?: (options: { readonly apiKey: string }) => Judge;
  readonly documents?: typeof SAMPLE_DOCUMENTS;
}): Promise<{ readonly code: number; readonly lines: readonly string[]; readonly routing: ReturnType<typeof createJudgeRoutingClient> }> {
  const routing = createJudgeRoutingClient(input.stageCalls);
  const lines: string[] = [];
  const code = await runCli({
    argv: [
      "--",
      "request.txt",
      "--out",
      input.dir,
      "--plan-only",
      "--answers",
      "answers.json",
      "--provider",
      "openrouter",
      "--model",
      OPENROUTER_TABLE_MODEL,
      ...(input.extraArgs ?? []),
    ],
    env: input.env ?? { [OPENROUTER_API_KEY_ENV]: "or-FAKE" },
    readFile: async (path) => (path === "answers.json" ? "{}" : SOURCE_TEXT),
    writeFile: async (path, text) => {
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path) => {
      await fs.mkdir(path, { recursive: true });
    },
    loadDocuments: async () => input.documents ?? [],
    makeClient: () => input.client ?? routing.client,
    ...(input.makeLlmJudge === undefined ? {} : { makeLlmJudge: input.makeLlmJudge }),
    ...(input.makeJevJudge === undefined ? {} : { makeJevJudge: input.makeJevJudge }),
    now: () => 0,
    log: (line) => lines.push(line),
  });
  return { code, lines, routing };
}

/** 1 回目の構造化呼び出しだけを delayMs 遅らせる client（偽の時計で待ち時間を測る） */
function delayedFirstStructuredClient(stageCalls: readonly RecordedCall[], delayMs: number) {
  const recording = createRecordingClient(stageCalls);
  let first = true;
  let onStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    onStarted = resolve;
  });
  const client: LlmClient = {
    async callStructured<T>(request: LlmStructuredRequest) {
      if (first) {
        first = false;
        onStarted();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), delayMs);
          request.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
            },
            { once: true },
          );
        });
      }
      return recording.client.callStructured<T>(request);
    },
    callWithTools: (request: LlmToolRequest) => recording.client.callWithTools(request),
  };
  return { client, recording, started };
}

function cleanPlanOnlyCalls(): RecordedCall[] {
  return [
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(SURFACE_CLEAR),
  ];
}

function tablePlanOnlyCalls(): RecordedCall[] {
  return [
    structured(REQUIREMENT_LIST_OUTPUT),
    structured(REVERSE_CHECK_OUTPUT),
    structured(SURFACE_THREE),
    structured(QUESTIONS_THREE),
    structured(SURFACE_CLEAR),
  ];
}

/** 再点検（P3 の申告の独立の再点検）の判定の要求か（Issue #1066） */
function isRecheckJudgeRequest(request: JudgeRequest): boolean {
  return Object.keys(request.questions).some((name) => name.startsWith("plan-recheck-"));
}

describe("OpenRouter の Plan のモデルごとの表（Issue #1060）", () => {
  it("表のモデルの Plan で、偽の client が受け取る 5 種類の要求の上限が表の値になり、判定は本物の LLM の判定の adapter を通る", async () => {
    const dir = `${directory}/issue-1060-table-plan-only`;
    const run = await runTablePlanOnly({ dir, stageCalls: tablePlanOnlyCalls() });
    expect(run.code, run.lines.join("\n")).toBe(EXIT_OK);
    const requestsOf = (schemaName: string) =>
      run.routing.recording.structured.filter((request) => request.schemaName === schemaName);
    // 洗い出し
    expect(requestsOf(SURFACE_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOf(SURFACE_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    for (const request of requestsOf(SURFACE_DIFF_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    // 質問
    expect(requestsOf(QUESTIONS_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOf(QUESTIONS_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    // 要件
    expect(requestsOf(REQUIREMENTS_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOf(REQUIREMENTS_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(65_536);
    // 逆照合
    expect(requestsOf(REVERSE_CHECK_SCHEMA_NAME).length).toBeGreaterThan(0);
    for (const request of requestsOf(REVERSE_CHECK_SCHEMA_NAME)) expect(request.maxOutputTokens).toBe(32_768);
    // 判定（本物の LLM の判定の adapter が client へ送った要求）
    expect(run.routing.judgeRequests.length).toBeGreaterThan(0);
    for (const request of run.routing.judgeRequests) expect(request.maxOutputTokens).toBe(16_384);

    // 表を使った走りだけ、plan-result.json の条件と plan-record.json の両方に、同じ 1 欄で残す
    const result = JSON.parse(await fs.readFile(`${dir}/${PLAN_ONLY_RESULT_FILE}`, "utf8")) as {
      readonly conditions: Record<string, unknown>;
    };
    const record = JSON.parse(await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8")) as Record<string, unknown>;
    expect(result.conditions["openrouter_model_limits"]).toEqual(OPENROUTER_TABLE_LIMITS);
    expect(record["openrouter_model_limits"]).toEqual(OPENROUTER_TABLE_LIMITS);
    // timeout_ms の意味は変えない（--timeout を付けない走りでは null）
    expect(result.conditions["timeout_ms"]).toBeNull();
  });

  it("表のモデルの Plan で、判定の予約の額が表の上限（16,384）から計算した値になる", async () => {
    const reserves: number[] = [];
    const originalReserve = JobBudget.prototype.reserve;
    const spy = vi.spyOn(JobBudget.prototype, "reserve").mockImplementation(function (this: JobBudget, maxCostUsd: number) {
      reserves.push(maxCostUsd);
      return originalReserve.call(this, maxCostUsd);
    });
    const judgeCalls: { readonly maxOutputTokens?: number; readonly request: JudgeRequest }[] = [];
    const makeLlmJudge = (options: {
      readonly client: LlmClient;
      readonly model: string;
      readonly maxOutputTokens?: number;
    }): Judge => {
      const inner = createLlmJudge(options);
      return {
        ...inner,
        async judge(request: JudgeRequest): Promise<JudgeResponse> {
          judgeCalls.push({
            ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
            request,
          });
          return inner.judge(request);
        },
      };
    };
    try {
      const dir = `${directory}/issue-1060-table-reservation`;
      const run = await runTablePlanOnly({ dir, stageCalls: tablePlanOnlyCalls(), makeLlmJudge });
      expect(run.code, run.lines.join("\n")).toBe(EXIT_OK);
      const tableJudgeCall = judgeCalls.find((call) => call.maxOutputTokens === 16_384);
      expect(tableJudgeCall).toBeDefined();
      if (tableJudgeCall === undefined) return;
      // 予約は包みが付ける signal・gate・onRetryStarted を足す前の要求の長さで計算する
      const { signal: _signal, gate: _gate, onRetryStarted: _onRetryStarted, ...baseRequest } = tableJudgeCall.request;
      const expected = estimateJudgeMaxCostUsd({
        request: baseRequest,
        rates: OPENROUTER_RATES,
        jevRates: JEV_RATES,
        maxOutputTokens: 16_384,
      });
      const expectedDefault = estimateJudgeMaxCostUsd({
        request: baseRequest,
        rates: OPENROUTER_RATES,
        jevRates: JEV_RATES,
        maxOutputTokens: DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS,
      });
      expect(expected).not.toBe(expectedDefault);
      expect(reserves.some((value) => Math.abs(value - expected) < 1e-12)).toBe(true);
      expect(reserves.some((value) => Math.abs(value - expectedDefault) < 1e-12)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("待ち時間：high は 300 秒・low は 60 秒を超え、600 秒より前に返る応答を受け取れる", async () => {
    for (const c of [
      { effort: "high", delay: 301_000 },
      { effort: "low", delay: 61_000 },
    ] as const) {
      vi.useFakeTimers();
      try {
        const delayed = delayedFirstStructuredClient(cleanPlanOnlyCalls(), c.delay);
        const dir = `${directory}/issue-1060-timeout-${c.effort}`;
        const promise = runTablePlanOnly({
          dir,
          stageCalls: [],
          client: delayed.client,
          makeLlmJudge: () => cleanJudge(),
          extraArgs: ["--effort", c.effort],
        });
        await delayed.started;
        await vi.advanceTimersByTimeAsync(c.delay);
        const run = await promise;
        expect(run.code, `${c.effort}: ${run.lines.join("\n")}`).toBe(EXIT_OK);
        expect(delayed.recording.structured).toHaveLength(3);
        const record = JSON.parse(await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8")) as {
          readonly stages: readonly {
            readonly stage: string;
            readonly attempts: { readonly started: number; readonly cancelled_timeout: number; readonly responded: number };
          }[];
        };
        const requirements = record.stages.find((stage) => stage.stage === "requirements");
        // 要件の段は P1（要件）と P2（逆照合）の 2 呼び出しで、どちらも打ち切られずに返る
        expect(requirements?.attempts).toMatchObject({ started: 2, cancelled_timeout: 0, responded: 2 });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("待ち時間：`--timeout` を付けた走りは、その値で切れる（表の 600 秒より優先する）", async () => {
    vi.useFakeTimers();
    try {
      const delayed = delayedFirstStructuredClient(cleanPlanOnlyCalls(), 4_000);
      const dir = `${directory}/issue-1060-timeout-explicit`;
      const promise = runTablePlanOnly({
        dir,
        stageCalls: [],
        client: delayed.client,
        makeLlmJudge: () => cleanJudge(),
        extraArgs: ["--effort", "high", "--timeout", "0.05"],
      });
      await delayed.started;
      await vi.advanceTimersByTimeAsync(10_000);
      const run = await promise;
      expect(run.code, run.lines.join("\n")).toBe(EXIT_OK);
      const record = JSON.parse(await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8")) as {
        readonly stages: readonly {
          readonly stage: string;
          readonly attempts: { readonly started: number; readonly cancelled_timeout: number; readonly responded: number };
        }[];
        readonly openrouter_model_limits?: { readonly timeout_ms: number };
      };
      const requirements = record.stages.find((stage) => stage.stage === "requirements");
      expect(requirements?.attempts.cancelled_timeout).toBe(1);
      // 1 回目の打ち切り → やり直し（1）→ 逆照合（1）
      expect(requirements?.attempts.started).toBe(3);
      expect(record.openrouter_model_limits?.timeout_ms).toBe(3_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("表のモデルの `--plan` の通しで、Build の要求（段・判定）・予約の額・待ち時間が変更前と同じ", async () => {
    interface PhaseCapture {
      readonly requests: readonly { readonly phase: "plan" | "build"; readonly request: LlmStructuredRequest }[];
      readonly reserves: readonly { readonly phase: "plan" | "build"; readonly maxCostUsd: number }[];
      readonly judgeOptions: readonly { readonly maxOutputTokens?: number; readonly judge: Judge }[];
      readonly planInput: Parameters<typeof planRunModule.runPlan>[0];
      readonly buildInput: Parameters<typeof runModule.runGeneration>[0];
      readonly code: number;
      readonly lines: readonly string[];
    }
    async function runCase(model: string): Promise<PhaseCapture> {
      let phase: "plan" | "build" = "plan";
      const requests: { phase: "plan" | "build"; request: LlmStructuredRequest }[] = [];
      const reserves: { phase: "plan" | "build"; maxCostUsd: number }[] = [];
      const judgeOptions: { maxOutputTokens?: number; judge: Judge }[] = [];
      const stageCalls = [
        structured(REQUIREMENT_LIST_OUTPUT),
        structured(REVERSE_CHECK_OUTPUT),
        structured(SURFACE_CLEAR),
        ...recordedRunFromPlan(),
      ];
      const routing = createJudgeRoutingClient(stageCalls);
      const client: LlmClient = {
        callStructured: <T>(request: LlmStructuredRequest) => {
          requests.push({ phase, request });
          return routing.client.callStructured<T>(request);
        },
        callWithTools: (request: LlmToolRequest) => {
          requests.push({ phase, request: request as unknown as LlmStructuredRequest });
          return routing.client.callWithTools(request);
        },
      };
      const makeLlmJudge = (options: {
        readonly client: LlmClient;
        readonly model: string;
        readonly maxOutputTokens?: number;
      }): Judge => {
        const judge = createLlmJudge(options);
        judgeOptions.push({
          ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
          judge,
        });
        return judge;
      };
      const originalReserve = JobBudget.prototype.reserve;
      const reserveSpy = vi.spyOn(JobBudget.prototype, "reserve").mockImplementation(function (
        this: JobBudget,
        maxCostUsd: number,
      ) {
        reserves.push({ phase, maxCostUsd });
        return originalReserve.call(this, maxCostUsd);
      });
      const originalRunPlan = planRunModule.runPlan;
      const planSpy = vi.spyOn(planRunModule, "runPlan").mockImplementation(async (input) => {
        phase = "plan";
        try {
          return await originalRunPlan(input);
        } finally {
          phase = "build";
        }
      });
      const genSpy = vi.spyOn(runModule, "runGeneration");
      const dir = `${directory}/issue-1060-plan-build-${model.replaceAll("/", "_")}`;
      const lines: string[] = [];
      try {
        const code = await runCli({
          argv: [
            "--",
            "request.txt",
            "--out",
            dir,
            "--plan",
            "--provider",
            "openrouter",
            "--model",
            model,
          ],
          env: { [OPENROUTER_API_KEY_ENV]: "or-FAKE" },
          ...realFileDeps(),
          loadDocuments: async () => [],
          makeClient: () => client,
          makeLlmJudge,
          now: () => 0,
          terminal: fakeTerminal([...CONFIRM_ONLY_TERMINAL_LINES]),
          log: (line) => lines.push(line),
        });
        const planInput = planSpy.mock.calls[0]?.[0];
        const buildInput = genSpy.mock.calls[0]?.[0];
        if (planInput === undefined || buildInput === undefined) throw new Error("Plan または Build が流れていません");
        return {
          requests,
          reserves,
          judgeOptions,
          planInput,
          buildInput,
          code,
          lines,
        };
      } finally {
        reserveSpy.mockRestore();
        planSpy.mockRestore();
        genSpy.mockRestore();
      }
    }
    const table = await runCase(OPENROUTER_TABLE_MODEL);
    const base = await runCase(DEFAULT_OPENROUTER_MODEL);
    expect(table.code, table.lines.join("\n")).toBe(EXIT_OK);
    expect(base.code, base.lines.join("\n")).toBe(EXIT_OK);

    expect(
      table.requests
        .filter((entry) => entry.phase === "build")
        .map((entry) => withoutPlanCallSignal(entry.request)),
    ).toEqual(
      base.requests
        .filter((entry) => entry.phase === "build")
        .map((entry) => withoutPlanCallSignal(entry.request)),
    );
    expect(
      table.reserves.filter((entry) => entry.phase === "build").map((entry) => entry.maxCostUsd),
    ).toEqual(base.reserves.filter((entry) => entry.phase === "build").map((entry) => entry.maxCostUsd));
    // Build の判定の要求の上限は、既定の 2,048 のまま（表の 16,384 を使わない）
    const buildJudgeRequests = table.requests
      .filter((entry) => entry.phase === "build" && entry.request.schemaName === "judge-answers")
      .map((entry) => entry.request.maxOutputTokens);
    for (const max of buildJudgeRequests) expect(max).toBe(DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS);
    // Build に渡された判定の adapter を実際に呼んでも、要求の上限は既定の 2,048
    const buildJudge = table.buildInput.judge;
    expect(buildJudge).toBeDefined();
    if (buildJudge === undefined) return;
    await buildJudge.judge({
      state: { probe: true },
      questions: { q: { kind: "noul", instructions: "?" } },
    });
    const probedJudgeRequest = table.requests.at(-1)?.request;
    expect(probedJudgeRequest?.schemaName).toBe("judge-answers");
    expect(probedJudgeRequest?.maxOutputTokens).toBe(DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS);
    // Build の段の要求の上限も、基準の走り（表を使わない）とバイト列で同じ（既定の値のまま）
    // Build の待ち時間は指定なしのまま、Plan には表の待ち時間と上限・別の判定が渡る
    expect(table.buildInput.callTimeoutMs).toBeUndefined();
    expect(table.planInput.callTimeoutMs).toBe(600_000);
    expect(table.planInput.stageOutputLimits).toEqual(OPENROUTER_TABLE_LIMITS.stage_output_limits);
    expect(table.planInput.judgeMaxOutputTokens).toBe(16_384);
    // 判定の adapter は Plan 用に別に作り、Build には今の判定を渡す
    const tableBaseJudge = table.judgeOptions.find((entry) => entry.maxOutputTokens === undefined)?.judge;
    const tablePlanJudge = table.judgeOptions.find((entry) => entry.maxOutputTokens === 16_384)?.judge;
    expect(tableBaseJudge).toBeDefined();
    expect(tablePlanJudge).toBeDefined();
    expect(table.buildInput.judge).toBe(tableBaseJudge);
    expect(table.planInput.judge).toBe(tablePlanJudge);
    expect(table.planInput.judge).not.toBe(table.buildInput.judge);
    expect(table.planInput.recheckJudge).toBe(tablePlanJudge);
    // --plan の走りでも、表を使った側の plan-record.json に同じ 1 欄が載る
    const tableRecord = JSON.parse(
      await fs.readFile(`${directory}/issue-1060-plan-build-${OPENROUTER_TABLE_MODEL.replaceAll("/", "_")}/${PLAN_CLI_RECORD_FILE}`, "utf8"),
    ) as Record<string, unknown>;
    expect(tableRecord["openrouter_model_limits"]).toEqual(OPENROUTER_TABLE_LIMITS);
    // 表のモデルでなければ、判定の adapter は 1 つだけ（今のまま）
    expect(base.judgeOptions).toHaveLength(1);
    expect(base.planInput.judgeMaxOutputTokens).toBeUndefined();
    expect(base.planInput.stageOutputLimits).toBeUndefined();
    expect(base.planInput.callTimeoutMs).toBeUndefined();
  });

  it("表のモデルに受けない強さ medium の `--plan`・`--plan-only` は LLM を呼ばず終了コード 2、`--plan-file` と `--stage-effort` は今のまま", async () => {
    for (const planFlag of ["--plan", "--plan-only"] as const) {
      const makeClient = vi.fn(() => {
        throw new Error("LLM の client を作らない");
      });
      const readFile = vi.fn(async () => SOURCE_TEXT);
      const lines: string[] = [];
      const code = await runCli({
        argv: [
          "--",
          "request.txt",
          "--out",
          `${directory}/issue-1060-medium-${planFlag.slice(2)}`,
          planFlag,
          "--provider",
          "openrouter",
          "--model",
          OPENROUTER_TABLE_MODEL,
          "--effort",
          "medium",
          "--answers",
          "answers.json",
        ],
        env: { [OPENROUTER_API_KEY_ENV]: "or-FAKE" },
        readFile,
        writeFile: async () => {},
        makeDirectory: async () => {},
        loadDocuments: async () => {
          throw new Error("文書を読まない");
        },
        makeClient,
        now: () => 0,
        log: (line) => lines.push(line),
      });
      expect(code, planFlag).toBe(EXIT_USAGE);
      expect(makeClient, planFlag).not.toHaveBeenCalled();
      expect(readFile, planFlag).not.toHaveBeenCalled();
      expect(lines.some((line) => line.includes("使い方の誤り") && line.includes("medium"))).toBe(true);
    }

    // `--plan-file` の medium は今のまま通る（条件に表の欄を出さず、表の上限も使わない）
    const plan = await confirmedPlan();
    const envelope = await envelopeOf(plan);
    const dir = `${directory}/issue-1060-medium-plan-file`;
    const planPath = `${dir}-plan.json`;
    const recording = createRecordingClient(recordedRunFromPlan());
    const writes: Record<string, string> = {};
    const code = await runCli({
      argv: [
        "--",
        "request.txt",
        "--out",
        dir,
        "--plan-file",
        planPath,
        "--provider",
        "openrouter",
        "--model",
        OPENROUTER_TABLE_MODEL,
        "--effort",
        "medium",
      ],
      env: { [OPENROUTER_API_KEY_ENV]: "or-FAKE" },
      readFile: async (path) => (path === planPath ? JSON.stringify(envelope) : SOURCE_TEXT),
      writeFile: async (path, text) => {
        writes[path] = text;
      },
      makeDirectory: async () => {},
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeLlmJudge: () => createFakeJudge({}),
      now: () => 0,
      log: () => {},
    });
    expect(code).toBe(EXIT_OK);
    const buildRecord = JSON.parse(writes[`${dir}/${BUILD_CLI_RECORD_FILE}`] ?? "{}") as {
      readonly conditions?: Record<string, unknown>;
    };
    expect(buildRecord.conditions?.["effort"]).toBe("medium");
    expect(buildRecord.conditions?.["openrouter_model_limits"]).toBeUndefined();
    expect(buildRecord.conditions?.["timeout_ms"]).toBeNull();
    for (const request of recording.structured) expect(request.maxOutputTokens).not.toBe(65_536);

    // --stage-effort（v1.2 の段の走り）は medium を今のまま受ける
    const parsed = parseCliArguments([
      "--",
      "request.txt",
      "--out",
      dir,
      "--plan-file",
      planPath,
      "--pipeline",
      "v1.2",
      "--stage-effort",
      "repair=medium",
      "--provider",
      "openrouter",
      "--model",
      OPENROUTER_TABLE_MODEL,
      "--effort",
      "medium",
    ]);
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed.effort).toBe("medium");
    expect(parsed.stageEfforts).toEqual({ repair: "medium" });
  });

  it("表を使わない走り（OpenAI・Ollama・表に無い OpenRouter・名前が constructor のモデル）は要求・記録・予約の額が基準の走りとバイト列で同じ", async () => {
    async function runComparison(input: {
      readonly label: string;
      readonly provider: "openai" | "ollama" | "openrouter";
      readonly model: string;
      readonly keyEnv: string;
      readonly key: string;
    }) {
      const recording = createRecordingClient(cleanPlanOnlyCalls());
      const reserves: number[] = [];
      const originalReserve = JobBudget.prototype.reserve;
      const reserveSpy = vi.spyOn(JobBudget.prototype, "reserve").mockImplementation(function (
        this: JobBudget,
        maxCostUsd: number,
      ) {
        reserves.push(maxCostUsd);
        return originalReserve.call(this, maxCostUsd);
      });
      const judgeOptions: { readonly maxOutputTokens?: number }[] = [];
      const lines: string[] = [];
      const dir = `${directory}/issue-1060-nontable-${input.label}`;
      try {
        const code = await runCli({
          argv: [
            "--",
            "request.txt",
            "--out",
            dir,
            "--plan-only",
            "--answers",
            "answers.json",
            "--provider",
            input.provider,
            "--model",
            input.model,
          ],
          env: { [input.keyEnv]: input.key },
          readFile: async (path) => (path === "answers.json" ? "{}" : SOURCE_TEXT),
          writeFile: async (path, text) => {
            await fs.writeFile(path, text, "utf8");
          },
          makeDirectory: async (path) => {
            await fs.mkdir(path, { recursive: true });
          },
          loadDocuments: async () => [],
          makeClient: () => recording.client,
          makeLlmJudge: (options) => {
            judgeOptions.push(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens });
            return cleanJudge();
          },
          now: () => 0,
          log: (line) => lines.push(line),
        });
        const result = JSON.parse(await fs.readFile(`${dir}/${PLAN_ONLY_RESULT_FILE}`, "utf8")) as {
          readonly conditions: Record<string, unknown>;
        };
        const recordText = await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8");
        const { model: _model, ...conditionsWithoutModel } = result.conditions;
        return {
          code,
          lines,
          requests: recording.structured.map((request) => {
            const { signal: _signal, ...rest } = request;
            return rest;
          }),
          reserves,
          recordText,
          resultWithoutModel: JSON.stringify({ ...result, conditions: conditionsWithoutModel }),
          resultConditions: result.conditions,
          judgeOptions,
        };
      } finally {
        reserveSpy.mockRestore();
      }
    }
    const cases = [
      {
        label: "openai-table-model",
        provider: "openai" as const,
        model: OPENROUTER_TABLE_MODEL,
        controlModel: DEFAULT_OPENAI_MODEL,
        keyEnv: API_KEY_ENV,
        key: "sk-FAKE",
      },
      {
        label: "ollama-table-model",
        provider: "ollama" as const,
        model: OPENROUTER_TABLE_MODEL,
        controlModel: DEFAULT_OLLAMA_MODEL,
        keyEnv: OLLAMA_API_KEY_ENV,
        key: "ol-FAKE",
      },
      {
        label: "openrouter-unknown-model",
        provider: "openrouter" as const,
        model: "openrouter/not-in-table",
        controlModel: DEFAULT_OPENROUTER_MODEL,
        keyEnv: OPENROUTER_API_KEY_ENV,
        key: "or-FAKE",
      },
      {
        label: "openrouter-constructor-model",
        provider: "openrouter" as const,
        model: "constructor",
        controlModel: DEFAULT_OPENROUTER_MODEL,
        keyEnv: OPENROUTER_API_KEY_ENV,
        key: "or-FAKE",
      },
    ];
    for (const c of cases) {
      const checked = await runComparison({
        label: `${c.label}-checked`,
        provider: c.provider,
        model: c.model,
        keyEnv: c.keyEnv,
        key: c.key,
      });
      const control = await runComparison({
        label: `${c.label}-control`,
        provider: c.provider,
        model: c.controlModel,
        keyEnv: c.keyEnv,
        key: c.key,
      });
      expect(checked.code, c.label).toBe(EXIT_OK);
      expect(control.code, c.label).toBe(EXIT_OK);
      expect(checked.requests, c.label).toEqual(control.requests);
      expect(checked.reserves, c.label).toEqual(control.reserves);
      expect(checked.recordText, c.label).toBe(control.recordText);
      expect(checked.resultWithoutModel, c.label).toBe(control.resultWithoutModel);
      expect(checked.resultConditions, c.label).not.toHaveProperty("openrouter_model_limits");
      expect(checked.judgeOptions, c.label).toEqual(control.judgeOptions);
      for (const options of checked.judgeOptions) expect("maxOutputTokens" in options).toBe(false);
    }
  });

  it("Jev の鍵がある走りで Jev が失敗したとき、Plan の判定と再点検は表の上限で LLM の判定へ落ちる（Issue #1066）", async () => {
    const dir = `${directory}/issue-1066-jev-fallback`;
    const claimSurface = {
      ambiguities: [],
      unwritable: [
        { id: "U-0", requirementId: "R-1", part: "部分", constraintIds: ["記録"], reason: "理由", alternative: "代案" },
      ],
    };
    const llmJudgeCalls: { readonly maxOutputTokens: number | undefined; readonly recheck: boolean }[] = [];
    let jevCalls = 0;
    let jevRecheckCalls = 0;
    const makeLlmJudge = (options: {
      readonly client: LlmClient;
      readonly model: string;
      readonly maxOutputTokens?: number;
    }): Judge => {
      const inner = createFakeJudge(
        {
          ...catalogAnswers(),
          ...coverAnswers([]),
          [surfaceRecheckKindQuestionName(0)]: choice("vocabulary-hole", 0.9),
          [surfaceRecheckEvidenceQuestionName(0)]: choice("記録", 0.9),
        },
        { model: options.model },
      );
      return {
        ...inner,
        async judge(request: JudgeRequest): Promise<JudgeResponse> {
          llmJudgeCalls.push({
            maxOutputTokens: options.maxOutputTokens,
            recheck: isRecheckJudgeRequest(request),
          });
          return inner.judge(request);
        },
      };
    };
    const makeJevJudge = (): Judge => ({
      source: "jev",
      async judge(request: JudgeRequest): Promise<JudgeResponse> {
        jevCalls += 1;
        if (isRecheckJudgeRequest(request)) jevRecheckCalls += 1;
        throw new JevAdapterError("invalidRequest", "JEV-FAIL", 422);
      },
    });
    const run = await runTablePlanOnly({
      dir,
      stageCalls: [
        structured(REQUIREMENT_LIST_OUTPUT),
        structured(REVERSE_CHECK_OUTPUT),
        structured(claimSurface),
      ],
      env: { [OPENROUTER_API_KEY_ENV]: "or-FAKE", [JEV_API_KEY_ENV]: "jev-FAKE" },
      makeLlmJudge,
      makeJevJudge,
      documents: SAMPLE_DOCUMENTS,
    });
    expect(run.code, run.lines.join("\n")).toBe(EXIT_OK);
    // 主（Jev）が呼ばれ、失敗したので LLM の判定へ落ちている
    expect(jevCalls).toBeGreaterThan(0);
    expect(llmJudgeCalls.some((call) => !call.recheck)).toBe(true);
    // 再点検は主（Jev）を使わず、LLM の判定を直接呼ぶ
    expect(llmJudgeCalls.some((call) => call.recheck)).toBe(true);
    expect(jevRecheckCalls).toBe(0);
    // Plan の判定（主からの落とし先）も再点検も、表の上限 16,384 で作られる
    for (const call of llmJudgeCalls) expect(call.maxOutputTokens).toBe(16_384);
  });

  it("表のモデル名でも、OpenAI・Ollama の medium を指定した --plan・--plan-only は断られない（Issue #1066）", () => {
    for (const provider of ["openai", "ollama"] as const) {
      for (const planFlag of ["--plan", "--plan-only"] as const) {
        const parsed = parseCliArguments([
          "--",
          "request.txt",
          "--out",
          `${directory}/issue-1066-nontable-medium-${provider}-${planFlag.slice(2)}`,
          planFlag,
          "--provider",
          provider,
          "--model",
          OPENROUTER_TABLE_MODEL,
          "--effort",
          "medium",
          "--answers",
          "answers.json",
        ]);
        expect("error" in parsed, `${provider} ${planFlag}`).toBe(false);
        if ("error" in parsed) continue;
        expect(parsed.provider).toBe(provider);
        expect(parsed.model).toBe(OPENROUTER_TABLE_MODEL);
        expect(parsed.effort).toBe("medium");
      }
    }
  });
});
