// 手元の入口（cli.ts）の unit テスト（02 §3.2）。
//
// ここで固定したいのは 3 つ。
//   1. 鍵が無いときに **API を呼ばずに**使い方の誤り（終了コード 2）で終わること
//   2. 引数が足りないときも、使い方の誤りで終わること
//   3. 偽物を差し込んで 1 回の生成を流し、**ディレクトリに納品物を書く**こと
//   4. `--pipeline v1.1a` は `--plan-file` と組んでだけ受け、v1.1α の経路を流す。`--pipeline` を省いた走りは、
//      凍結した比較元（main `2cd1586`）から取ったバイトの記録と深く等しい（Issue #511）
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PLAN_SPEC_SCHEMA_VERSION, planDigest, type ConfirmedPlan } from "@musunest/appspec-schema";
import { sha256Hex } from "@musunest/spec-engine";
import {
  API_KEY_ENV,
  DEFAULT_BUDGET_USD,
  type LlmClientFactories,
  DEFAULT_DEADLINE_MS,
  DEFAULT_RATES,
  EXIT_OK,
  EXIT_RETURN_TO_PLAN,
  EXIT_RUN_FAILED,
  EXIT_STAGE_INPUT,
  EXIT_USAGE,
  JEV_API_KEY_ENV,
  OLLAMA_API_KEY_ENV,
  OLLAMA_RATES,
  OPENROUTER_API_KEY_ENV,
  OPENROUTER_RATES,
  CONTRACT_VERSION,
  PROMPT_VERSION_V11A,
  PROMPT_VERSION_V12,
  STAGE_EFFORT_USAGE,
  STAGE_USAGE,
  TERRA_RATES,
  VOCABULARY_VERSION,
  USAGE,
  apiKeyEnvOf,
  makeLlmClient,
  parseCliArguments,
  parseStageEfforts,
  ratesOf,
  runCli,
  main,
  stageOutputLimitsOf,
} from "./cli.js";
import { AGENT_LIMITS, maxOutputTokensForEffort } from "./limits.js";
import { createOllamaLlmClient, DEFAULT_OLLAMA_MODEL, OLLAMA_STAGE_OUTPUT_LIMITS } from "./ollama.js";
import { createOpenRouterLlmClient, DEFAULT_OPENROUTER_MODEL } from "./openrouter.js";
import * as planRunModule from "./plan/run-plan.js";
import type { PlanResult } from "./plan/run-plan.js";
import { BUILD_CLI_RECORD_FILE, PLAN_CLI_RECORD_FILE, PLAN_ONLY_RESULT_SCHEMA, PLAN_SURFACE_RELATION_TRACE_FILE, PLAN_SURFACE_RELATION_TRACE_SCHEMA } from "./cli-plan.js";
import * as factory from "./index.js";
import { createFakeJudge } from "./judge-fake.js";
import type { JudgeAnswer } from "./judge.js";
import { FakeLlmSchemaMismatchError, uncheckedBecause, type RecordedCall } from "./llm-fake.js";
import { createOpenAiLlmClient, DEFAULT_OPENAI_MODEL, OpenAiIncompleteError } from "./openai.js";
import {
  FIELD_REPAIR_IDS_DIAGNOSTIC_RULE_DEFINITIONS,
  FIELD_REPAIR_IDS_R07_DEFINITION,
  FIELD_REPAIR_IDS_R08_DEFINITION,
  FIELD_REPAIR_SCHEMA_NAME,
  MERGE_REFUSALS,
} from "./v12/stages/field-repair.js";
import { REPAIR_DIAGNOSTIC_DATA_NAME } from "./stages/repair.js";
import { STOP_DIAGNOSTICS_FILE } from "./v12/stop-diagnostics.js";
import { VOCABULARY_DATA_NAMES, VOCABULARY_SCHEMA_NAMES } from "./v12/stages/vocabulary.js";
import {
  ENVELOPE_SCHEMA,
  ENVELOPE_SCHEMA_NAME,
  ENVELOPE_SCHEMA_NAME_V11A,
  ENVELOPE_SCHEMA_V11A,
  ENVELOPE_SCHEMA_V12_IDS,
  STAGE_ENVELOPE_ENTRIES,
  STAGE_ENVELOPE_ENTRIES_V11A,
  STAGE_ENVELOPE_ENTRIES_V12_IDS,
  buildStageBranch,
  type EnvelopeId,
} from "./schema-envelope.js";
import { requirementsFromPlan, type Requirement, type RequirementList } from "./pipeline.js";
import { buildSized } from "./v11a/__tests__/sizes.js";
import { captureCliBaseline, type BaselineCliCapture, type BaselineCliScenarios } from "./__tests__/baseline-capture.js";
import {
  STAGE_DECLARATION_FILE,
  STAGE_INPUT_CODES,
  STAGE_RUN_RECORD_FILE,
  stageCheckpointFile,
  stageJsonText,
  stageOutputDigest,
  V11A_ARTIFACT_NAMES,
  V12_SEARCH_REPAIR_ARTIFACT_NAME,
  verifyStageInput,
  type StageInputCode,
} from "./v11a/bundle-v11a.js";
import * as bundleV11aModule from "./v11a/bundle-v11a.js";
import * as v11aRunModule from "./v11a/run.js";
import { BASE_IDS_LEDGER_BEFORE_875, withOldValidationExpressionTexts } from "./v12/__tests__/ledger.js";
import {
  ENUM_MEMBERSHIP_REQUEST_DIFF,
  FIXTURE_DOCUMENTS,
  FIXTURE_YAML,
  LEDGER_REQUEST_DIFF,
  LEDGER_VIEW_2B,
  LEDGER_VIEW_2C,
  WHEN_NON_REQUIREMENT_REQUEST_DIFF,
  createCheckedRecordingClient,
  bundledC2Client,
  bundledC3Client,
  bundledT2Client,
  draftOf,
  fixtureList,
  fixtureTable,
  requestDiffsOf,
  t1ResponseOf,
  withAggregates,
  codeIdRenameOf,
  casesResponseOf,
  idsResponseList,
  idsResponsesOf,
  renameIds,
  withCodeIds,
  withoutEnumMembership,
  withoutLedgerAdditions,
  withoutWhenAndNonRequirement,
  REQUIRED_VALIDATIONS_BLOCK,
  withoutRequiredValidations,
  revert735,
  revertBundleFiles735,
  requestListedIds,
  withoutValidationExpression,
  withoutFrameFieldNormal,
  withoutWhenlessFrameField,
} from "./v11a/__tests__/fixtures.js";
import * as ledgerModule from "./v12/ledger.js";
import * as callModule from "./call.js";
import type { LedgerView } from "./v12/ledger.js";
import { PROPERTY_LEDGER_VIEW } from "./v12/ledger.js";
import { isGeneratedTestId } from "./v12/generated-tests.js";
import { ruleTexts, type PromptDocument } from "./stages/prompt.js";
import {
  TEST_SPEC_DATA_NAMES,
  TEST_SPEC_CLOCK_DATA_NAME,
  TEST_SPEC_CLOCK_RULE_TEXT,
  TEST_SPEC_FRAMES_DATA_NAME,
  TEST_SPEC_SCHEMA_NAME,
  testSpecRuleDefinitionsOf,
  testSpecSchemaOf,
} from "./v11a/stages/test-spec.js";
import * as testSpecModule from "./v11a/stages/test-spec.js";
import * as declCheckStage from "./v11a/stages/decl-check.js";
import {
  DECL_CHECK_IDS_R03_DEFINITION,
  DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME,
  DECL_CHECK_RULE_DEFINITIONS,
  DECL_CHECK_SCHEMA_NAME,
} from "./v11a/stages/decl-check.js";
import { NAMED_FAILURE_MESSAGES } from "./v12/search-repair.js";
import { SEMANTIC_CHECK_SCHEMA_NAME, semanticCheckRuleDefinitionsOf } from "./v11a/stages/semantic-check.js";
import { structuralReadingText } from "./v12/structural-meanings.js";
import { WRITE_V11A_DATA_NAMES, WRITE_V11A_IDS_R07_DEFINITION, WRITE_V11A_REQUIRED_VALIDATIONS_DATA_NAME, WRITE_V11A_SCHEMA_NAME } from "./v11a/stages/write.js";
import { V12_CALL_LIMITS } from "./v12/limits.js";
import { MAPPING_SCHEMA_NAME } from "./v12/stages/mapping.js";
import * as mappingModule from "./v12/stages/mapping.js";
import type { NameTable } from "./v11a/names.js";
import {
  BUNDLE_MANIFEST_FILE,
  DESIGN_FILE,
  DIAGNOSTICS_LISTING_FILE,
  DIAGNOSTICS_REJECTED_DESIGN_FILE,
  DIAGNOSTICS_REJECTED_MAPPING_FILE,
  DIAGNOSTICS_REJECTED_TEST_SPEC_FILE,
  DIAGNOSTICS_REJECTED_VOCABULARY_FILE,
  DIAGNOSTICS_TABLE_ROUNDS_FILE,
  MAPPINGS_FILE,
  TEST_SUITE_FILE,
} from "./bundle.js";
import * as runModule from "./run.js";
import type { Judge, JudgeRequest } from "./judge.js";
import { createFallbackJudge } from "./judge.js";
import { JEV_RATES, JobBudget, costOfUsageUsd, estimateMaxCostUsd, type TokenRates } from "./budget.js";
import { createBudgetedJudge } from "./judge-budget.js";
import { createJevJudge } from "./judge-jev.js";
import { createLlmJudge, DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS } from "./judge-llm.js";
import type { LlmClient, LlmStructuredRequest, LlmStructuredResponse, LlmToolRequest, LlmToolResponse, LlmUsage } from "./llm.js";
import { createRecordingClient, expectNoAcceptanceMaterial, ACCEPTANCE_MATERIAL_WORDS, REQUIREMENT_LIST_OUTPUT, REVERSE_CHECK_OUTPUT } from "./stages/__tests__/prompt.js";
import { ATTEMPT_KEYS, FAILURE_KINDS, RETRY_KEYS, STAGE_IDS } from "./record.js";
import { CONFIRMED_PLAN, DESIGN_OUTPUT_MAPPED, SOURCE_TEXT, recordedRun, structured, USAGE as RECORDED_USAGE } from "./__tests__/run.js";
import { CATALOG_FACETS, catalogAppliesQuestionName, catalogGateQuestionName, catalogQuestionName } from "./plan/catalog.js";
import { confirmQuestionName } from "./plan/confirm.js";

/** 旗 v12.ids が on の v1.2 の実効の旗（checkpoint の版の期待を組む。Issue #806） */
const V12_IDS_FLAGS = ledgerModule.fromPublicV12Flags(factory.V12_PIPELINE_FLAGS);
/** Issue #806：旗 ids の C2 への 3 文（台帳の順。要求から位置で外して旧の指紋と照らす） */
const IDS_C2_RULE_TEXTS: readonly string[] = ledgerModule.PROPERTY_LEDGER.flatMap((row) =>
  row.rules.t1Ids === undefined ? [] : [row.rules.t1Ids.text],
);
const IDS_C2_RULE_TEXT = IDS_C2_RULE_TEXTS.join("");
/** 記録から 1 つの鍵を外した写し（Issue #815。連鎖で照らさない台本を除く） */
function withoutOne<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

/** 要求・記録の文字列から、旗 ids の C2 への 3 文を位置で外す（Issue #806。旧の指紋と照らす） */
function withoutIdsC2Texts<T>(value: T): T {
  const walk = (inner: unknown): unknown => {
    if (typeof inner === "string") return inner.split(IDS_C2_RULE_TEXT).join("");
    if (Array.isArray(inner)) return inner.map(walk);
    if (typeof inner !== "object" || inner === null) return inner;
    return Object.fromEntries(Object.entries(inner as Record<string, unknown>).map(([key, entry]) => [key, walk(entry)]));
  };
  return walk(value) as T;
}

// ── Issue #815：#801 の段の復元（今の要求から、戻した旧の値（db91af3）を照らす）──────────────
//
// 復元の順は新しい差から古い差へ：#813 → #806 → #805 → #801 → #800。ここは #801 の段だけを扱い、
// 骨組みの形・R-w11-07 の文・B3' の塊・R-dc-03 の文・R-fr-07 の文を #800 の組み立てに戻す。

/** Issue #800 の前の R-w11-07 の旗 ids の文（#801 の復元に使う） */
const OLD_WRITE_V11A_IDS_R07_TEXT =
  "表に無い補助の要素（計算・検査など）は、要件に要るときだけ足してよい。ただし表の名前を奪わない（表にある名前を別の要素に使わない）。この禁止の唯一の例外は、データ「要る検査の骨組み」に競合なしで列挙された検査で、その entity と名前で validations に 1 つずつ書く（式は要件と固定した試験から書く）。競合の印の付いた件は書かない。骨組みに無い補助の要素には表の名前を使わない。";
/** Issue #800 の前の R-fr-07 の旗 ids の文（#801 の復元に使う） */
const OLD_FIELD_REPAIR_IDS_R07_TEXT =
  "追加の場所には、その entity と名前の検査 1 つの本文を `-` で始まる行から書く。名前と entity は変えない。式は要件と固定した試験から書く。別の要素を書かない。";
/** Issue #800 の前の R-dc-03 の ids の文の末尾（#795 の文のまま） */
const OLD_DECL_CHECK_R03_IDS_SUFFIX =
  "データの「要件に結び付いた検査」にある検査は、その要件の所属に準ずるものとして見て、追加の要素にあっても behavior-outside-ownership にしない。その塊は要件が求めることの一覧でも、正しさの証明でもない。検査の式が要件と合うかは宣言から読む。要件の文が求めない検査が無いことを拒否の理由にしない";
/** Issue #800 の前の R-dc-03 の ids の文 */
const OLD_DECL_CHECK_IDS_R03_TEXT = `${DECL_CHECK_RULE_DEFINITIONS.find((definition) => definition.id === "R-dc-03")?.text ?? ""}${OLD_DECL_CHECK_R03_IDS_SUFFIX}`;

/** 新しい形の骨組み（{requirementId, entity, targets, testIds, conflict}）を #800 の形に組み直す */
function oldValidationsOf(
  skeleton: readonly Record<string, unknown>[],
  table: readonly Record<string, unknown>[] | undefined,
  tests: readonly Record<string, unknown>[],
): readonly Record<string, unknown>[] | undefined {
  const rowById = new Map<string, Record<string, unknown>>();
  (table ?? []).forEach((row) => {
    if (typeof row["id"] === "string") rowById.set(row["id"], row);
  });
  const entityName = (id: unknown): string | null => {
    if (typeof id !== "string") return null;
    const row = rowById.get(id);
    return row !== undefined && row["kind"] === "entity" && typeof row["name"] === "string" ? row["name"] : null;
  };
  const rowIndex = new Map<string, number>();
  (table ?? []).forEach((row, index) => {
    if (typeof row["id"] === "string") rowIndex.set(row["id"], index);
  });
  const testById = new Map(tests.flatMap((test) => (typeof test["id"] === "string" ? [[test["id"], test] as const] : [])));
  type Group = { readonly index: number; readonly rowId: string; readonly rowKind: string; readonly entity: unknown; readonly name: string; readonly testIds: string[] };
  const groups: Group[] = [];
  for (const entry of skeleton) {
    const targets = Array.isArray(entry["targets"]) ? (entry["targets"] as readonly unknown[]).map(String) : [];
    let groupIndex = 0;
    for (const testId of Array.isArray(entry["testIds"]) ? entry["testIds"] : []) {
      const test = testById.get(String(testId));
      const target = test?.["target"] as { readonly roleId?: unknown; readonly kind?: unknown } | undefined;
      const id = target?.roleId;
      const kind = target?.kind;
      if (typeof id !== "string" || typeof kind !== "string") continue;
      const existing = groups.find((group) => group.rowId === id && group.rowKind === kind);
      if (existing !== undefined) {
        existing.testIds.push(String(testId));
        continue;
      }
      const row = rowById.get(id);
      if (table !== undefined && (row === undefined || row["kind"] !== kind)) continue;
      const name = row !== undefined ? String(row["name"]) : (targets[groupIndex] ?? targets[0] ?? "");
      const entity = row !== undefined ? (row["kind"] === "entity" ? name : entityName(row["entity"])) : (entry["entity"] ?? null);
      groups.push({ index: row !== undefined ? (rowIndex.get(id) ?? 0) : groups.length, rowId: id, rowKind: kind, entity, name, testIds: [String(testId)] });
      groupIndex += 1;
    }
  }
  if (groups.length === 0) return undefined;
  const ordered = [...groups].sort((a, b) => a.index - b.index);
  return ordered.map((group) => ({
    entity: group.entity,
    name: group.name,
    rowId: group.rowId,
    rowKind: group.rowKind,
    testIds: group.testIds,
    conflict: ordered.some((other) => other !== group && other.name === group.name),
  }));
}

/** 要求の input の骨組みの塊を #800 の組み立てに戻し、旗 ids の文を #800 の文に戻す */
function restoreOld801InText(text: string): string {
  const blockOf = (name: string, source: string): { readonly start: number; readonly end: number; readonly text: string } | undefined => {
    const opener = `<data name="${name}">\n`;
    const open = source.indexOf(opener);
    if (open < 0) return undefined;
    const start = open + opener.length;
    const close = source.indexOf("\n</data>", start);
    return close < 0 ? undefined : { start, end: close, text: source.slice(start, close) };
  };
  const withRules = text
    .split(WRITE_V11A_IDS_R07_DEFINITION.text)
    .join(OLD_WRITE_V11A_IDS_R07_TEXT)
    .split(FIELD_REPAIR_IDS_R07_DEFINITION.text)
    .join(OLD_FIELD_REPAIR_IDS_R07_TEXT)
    .split(DECL_CHECK_IDS_R03_DEFINITION.text)
    .join(OLD_DECL_CHECK_IDS_R03_TEXT);
  const skeletonBlock = blockOf(WRITE_V11A_REQUIRED_VALIDATIONS_DATA_NAME, withRules);
  if (skeletonBlock === undefined) return withRules;
  let skeleton: unknown;
  let table: readonly Record<string, unknown>[] | undefined;
  let suite: { readonly tests?: readonly Record<string, unknown>[] };
  try {
    skeleton = JSON.parse(skeletonBlock.text);
    const tableBlock = blockOf("名前の表", withRules);
    table = tableBlock === undefined ? undefined : (JSON.parse(tableBlock.text) as readonly Record<string, unknown>[]);
    const suiteBlock = blockOf(WRITE_V11A_DATA_NAMES[2]!, withRules);
    suite = (suiteBlock === undefined ? {} : JSON.parse(suiteBlock.text)) as { readonly tests?: readonly Record<string, unknown>[] };
  } catch {
    return withRules;
  }
  if (!Array.isArray(skeleton) || skeleton.length === 0) return withRules;
  const old = oldValidationsOf(
    skeleton as readonly Record<string, unknown>[],
    table === undefined ? undefined : Array.isArray(table) ? table : undefined,
    suite.tests ?? [],
  );
  if (old === undefined) return withRules;
  return `${withRules.slice(0, skeletonBlock.start)}${JSON.stringify(old, null, 2)}${withRules.slice(skeletonBlock.end)}`;
}

/** B3' の塊「要件に結び付いた検査」から targets を外し、#800 の形（{entity, name, conflict}）に戻す */
function restoreOldLinkedInText(text: string): string {
  const opener = `<data name="${DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME}">\n`;
  const open = text.indexOf(opener);
  if (open < 0) return text;
  const start = open + opener.length;
  const close = text.indexOf("\n</data>", start);
  if (close < 0) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, close));
  } catch {
    return text;
  }
  if (!Array.isArray(parsed)) return text;
  const old = parsed.map((entry) => {
    if (typeof entry !== "object" || entry === null) return entry;
    const record = entry as Record<string, unknown>;
    const validations = Array.isArray(record["validations"]) ? record["validations"] : [];
    const withoutTargets = validations.map((validation) => {
      if (typeof validation !== "object" || validation === null) return validation;
      const { targets: _targets, ...rest } = validation as Record<string, unknown>;
      return rest;
    });
    return { ...record, validations: withoutTargets };
  });
  return `${text.slice(0, start)}${JSON.stringify(old, null, 2)}${text.slice(close)}`;
}

/** #801 の段を外した 1 本の要求（input の骨組み・B3' の塊・rules の文を #800 に戻す） */
function restoreOld801OnRequest<T extends { readonly input?: unknown; readonly rules?: unknown }>(request: T): T {
  const out: Record<string, unknown> = { ...(request as Record<string, unknown>) };
  if (typeof out["input"] === "string") out["input"] = restoreOldLinkedInText(restoreOld801InText(out["input"]));
  if (Array.isArray(out["rules"])) out["rules"] = (out["rules"] as readonly unknown[]).map((text) => (typeof text === "string" ? restoreOld801InText(text) : text));
  return out as T;
}

/**
 * #801 の段を外した要求の列（`requests`）。構造化・道具の要求の組は各要求に、段の走りの要求の列は
 * JSON 文字列を本文に戻してから掛け、同じ JSON 文字列に戻す
 */
function restoreOld801<T>(value: T): T {
  const walk = (inner: unknown): unknown => {
    if (Array.isArray(inner)) return inner.map(walk);
    if (typeof inner === "string") {
      try {
        const parsed: unknown = JSON.parse(inner);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "input" in (parsed as Record<string, unknown>)) {
          return JSON.stringify(walk(parsed));
        }
      } catch {
        return inner;
      }
      return inner;
    }
    if (typeof inner !== "object" || inner === null) return inner;
    if ("input" in (inner as Record<string, unknown>)) return restoreOld801OnRequest(inner as { readonly input?: unknown; readonly rules?: unknown });
    return Object.fromEntries(Object.entries(inner as Record<string, unknown>).map(([key, entry]) => [key, walk(entry)]));
  };
  return walk(value) as T;
}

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
  directory = await fs.mkdtemp(`${os.tmpdir()}/factory-cli-`);
});

afterAll(async () => {
  if (directory !== "") await fs.rm(directory, { recursive: true, force: true });
});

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

/** R-dc-03 の off の文（旗 ids off の定義から引く。Issue #795） */
const DECL_CHECK_OFF_R03_TEXT = DECL_CHECK_RULE_DEFINITIONS.find((definition) => definition.id === DECL_CHECK_IDS_R03_DEFINITION.id)?.text ?? "";

/**
 * 旗 ids on の B3' の要求から、塊「要件に結び付いた検査」1 つ（塊の名前で決めた位置）と R-dc-03 の ids の文を外す
 * （#795 の前の要求と照らす。Issue #795）。塊が在ればちょうど 1 つであることを確かめる。ほかの段の要求はそのまま
 */
function withoutLinkedValidationsOn(request: LlmStructuredRequest): LlmStructuredRequest {
  if (request.schemaName !== DECL_CHECK_SCHEMA_NAME) return request;
  const opener = `\n<data name="${DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME}">`;
  const start = request.input.indexOf(opener);
  const close = "\n</data>";
  const input =
    start < 0
      ? request.input
      : (() => {
          expect(request.input.indexOf(opener, start + 1), "結び付いた検査の塊は 1 つ").toBe(-1);
          return `${request.input.slice(0, start)}${request.input.slice(request.input.indexOf(close, start) + close.length)}`;
        })();
  const rules = (request.rules ?? []).map((text) => (text === DECL_CHECK_IDS_R03_DEFINITION.text ? DECL_CHECK_OFF_R03_TEXT : text));
  return { ...request, input, rules };
}

/** Issue #1089：要求の input から語彙の事実の塊 1 つを位置で外す（無ければそのまま） */
function withoutVocabularyFactsBlock(input: string): string {
  const opener = `\n<data name="${VOCABULARY_DATA_NAMES.facts}">`;
  const start = input.indexOf(opener);
  if (start < 0) return input;
  expect(input.indexOf(opener, start + 1), "語彙の事実の塊は 1 つ").toBe(-1);
  const close = "\n</data>";
  const end = input.indexOf(close, start);
  if (end < 0) throw new Error("前提が壊れた：語彙の事実の塊の終わりが無い");
  return `${input.slice(0, start)}${input.slice(end + close.length)}`;
}

/** Issue #1089：旗 ids on の要求から語彙の事実の塊を外す（束 3 の要求だけが持つことを確かめる） */
function withoutVocabularyFactsOnRequest(request: LlmStructuredRequest): LlmStructuredRequest {
  const input = withoutVocabularyFactsBlock(request.input);
  if (request.schemaName === VOCABULARY_SCHEMA_NAMES.behaviors) {
    expect(input !== request.input, "束 3 の要求に語彙の事実の塊がある").toBe(true);
  } else {
    expect(input, request.schemaName).toBe(request.input);
  }
  return input === request.input ? request : { ...request, input };
}

/** Issue #1089：要求の列（段の走りは JSON 文字列の並び、一気通貫は structured/tools）から語彙の事実の塊を外す */
function withoutVocabularyFactsInRequests<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (typeof entry === "string") {
        return JSON.stringify(withoutVocabularyFactsOnRequest(JSON.parse(entry) as LlmStructuredRequest));
      }
      return withoutVocabularyFactsOnRequest(entry as LlmStructuredRequest);
    }) as T;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record["structured"])) {
      return {
        ...record,
        structured: record["structured"].map((entry) =>
          typeof entry === "string"
            ? JSON.stringify(withoutVocabularyFactsOnRequest(JSON.parse(entry) as LlmStructuredRequest))
            : withoutVocabularyFactsOnRequest(entry as LlmStructuredRequest),
        ),
      } as T;
    }
  }
  return value;
}

// ── 引数の読み取り ───────────────────────────────────────────────

describe("引数の読み取り（02 §3.2）", () => {
  it("`-- <依頼文> --out <ディレクトリ>` を読む", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
    });
  });

  it("依頼文が無ければ誤り", () => {
    expect(parseCliArguments(["--out", "out"])).toEqual({ error: "依頼文のファイルを指定してください" });
  });

  it("--out が無ければ誤り", () => {
    expect(parseCliArguments(["request.txt"])).toEqual({
      error: "--out で出力のディレクトリを指定してください",
    });
  });
});

// ── --provider の読み取り（Issue #771）──────────────────────────

describe("--provider の読み取り（Issue #771）", () => {
  it("--provider ollama は既定のモデルを Ollama のものにする", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--provider", "ollama"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: DEFAULT_OLLAMA_MODEL,
      effort: "high",
      provider: "ollama",
    });
  });

  it("--model は --provider の前でも後でも勝つ", () => {
    const expected = {
      requestFile: "request.txt",
      outDir: "out",
      model: "deepseek-v4.1-flash",
      effort: "high",
      provider: "ollama",
    };
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--model", "deepseek-v4.1-flash", "--provider", "ollama"]),
    ).toEqual(expected);
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--provider", "ollama", "--model", "deepseek-v4.1-flash"]),
    ).toEqual(expected);
  });

  it("--provider openai を明示すると、既定のモデルは今のまま", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--provider", "openai"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      provider: "openai",
    });
  });

  it("--provider openrouter は既定のモデルを OpenRouter のものにする（Issue #788）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--provider", "openrouter"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: DEFAULT_OPENROUTER_MODEL,
      effort: "high",
      provider: "openrouter",
    });
    // --model は --provider の前でも後でも勝つ
    for (const argv of [
      ["--", "request.txt", "--out", "out", "--model", "z-ai/glm-5.3-flash:free", "--provider", "openrouter"],
      ["--", "request.txt", "--out", "out", "--provider", "openrouter", "--model", "z-ai/glm-5.3-flash:free"],
    ]) {
      const parsed = parseCliArguments(argv);
      if ("error" in parsed) throw new Error(parsed.error);
      expect(parsed.model).toBe("z-ai/glm-5.3-flash:free");
    }
  });

  it("--provider の値の誤りは使い方の誤り", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--provider", "nope"])).toEqual({
      error: "--provider には openai か ollama か openrouter を指定してください",
    });
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--provider"])).toEqual({
      error: "--provider には openai か ollama か openrouter を指定してください",
    });
  });

  it("--provider を省いた出力に provider の欄は無い（ccdfcd7 と同じ）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out"])).not.toHaveProperty("provider");
  });

  it("使い方の文に --provider openai|ollama|openrouter がある", () => {
    expect(USAGE).toContain("[--provider openai|ollama|openrouter]");
  });
});

// ── --plan-only・--plan-file の読み取り（Issue #495）──────────────

describe("--plan-only・--plan-file の読み取り（Issue #495）", () => {
  it("--plan-only を読む（--answers・--script を一緒に受けられる）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--plan-only"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      planOnly: true,
    });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan-only", "--answers", "a.json"]),
    ).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      planOnly: true,
      answersFile: "a.json",
    });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan-only", "--script", "s.json"]),
    ).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      planOnly: true,
      scriptFile: "s.json",
    });
  });

  it("--plan-file を読む", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--plan-file", "plan.json"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      planFile: "plan.json",
    });
  });

  it("--plan-only と --plan、--plan-only と --plan-file、--plan と --plan-file は誤り", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--plan-only", "--plan"])).toEqual({
      error: "--plan と --plan-only は同時に指定できません",
    });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan-only", "--plan-file", "plan.json"]),
    ).toEqual({ error: "--plan-only と --plan-file は同時に指定できません" });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan", "--plan-file", "plan.json"]),
    ).toEqual({ error: "--plan と --plan-file は同時に指定できません" });
  });

  it("--plan-file に値が無ければ誤り", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--plan-file"])).toEqual({
      error: "--plan-file には出力ファイルを指定してください",
    });
  });

  it("--plan-file と --answers・--script は誤り", () => {
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan-file", "plan.json", "--answers", "a.json"]),
    ).toEqual({ error: "--plan-file と --answers は同時に指定できません" });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--plan-file", "plan.json", "--script", "s.json"]),
    ).toEqual({ error: "--plan-file と --script は同時に指定できません" });
  });
});

// ── 既定の上限と、引数での変更（02 §1.5）─────────────────────────

describe("既定の上限は 0.30 USD・10 分で、引数で変えられる（02 §1.5）", () => {
  it("既定の費用の上限は 0.30 USD、締切は 10 分", () => {
    expect(DEFAULT_BUDGET_USD).toBe(0.3);
    expect(DEFAULT_DEADLINE_MS).toBe(10 * 60 * 1000);
  });

  it("指定しなければ、既定（budgetUsd・deadlineMs は持たない）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
    });
  });

  it("--budget と --deadline で、既定の上限を変えられる", () => {
    expect(
      parseCliArguments([
        "--",
        "request.txt",
        "--out",
        "out",
        "--budget",
        "1.5",
        "--deadline",
        "2",
      ]),
    ).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      budgetUsd: 1.5,
      deadlineMs: 2 * 60 * 1000,
    });
  });

  it("--budget / --deadline の値が数でなければ誤り", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--budget", "abc"])).toEqual({
      error: "--budget には 0 より大きい数（USD）を指定してください",
    });
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--deadline", "0"])).toEqual({
      error: "--deadline には 0 より大きい数（分）を指定してください",
    });
  });

  it("--timeout で、呼び出し 1 回ごとの timeout を変えられる（#302）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--timeout", "3"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      timeoutMs: 3 * 60_000,
    });
  });

  it("--timeout の値が数でなければ誤り", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--timeout", "0"])).toEqual({
      error: "--timeout には 0 より大きい数（分）を指定してください",
    });
  });
});

// ── 鍵が無いとき ─────────────────────────────────────────────────

describe("鍵が無いときは、API を呼ばずに使い方の誤りで終わる（02 §3.2・R-15）", () => {
  it("makeClient を呼ばずに 2 を返す", async () => {
    const makeClient = vi.fn();
    const log = vi.fn();
    const code = await runCli({
      argv: ["--", "request.txt", "--out", "out"],
      env: {},
      readFile: async () => SOURCE_TEXT,
      writeFile: async () => {},
      makeDirectory: async () => {},
      loadDocuments: async () => [],
      makeClient,
      log,
    });
    expect(code).toBe(EXIT_USAGE);
    expect(makeClient).not.toHaveBeenCalled();
    expect(log.mock.calls.some(([line]) => String(line).includes(API_KEY_ENV))).toBe(true);
  });

  it("--provider ollama で OLLAMA_API_KEY が無ければ、makeClient を呼ばずに 2 を返し、何も書かない（Issue #771）", async () => {
    const makeClient = vi.fn();
    const log = vi.fn();
    const writeFile = vi.fn(async () => {});
    const code = await runCli({
      // OpenAI の鍵だけがあっても、選んだ provider の鍵が無ければ使い方の誤り
      argv: ["--", "request.txt", "--out", "out", "--provider", "ollama"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async () => SOURCE_TEXT,
      writeFile,
      makeDirectory: async () => {},
      loadDocuments: async () => [],
      makeClient,
      log,
    });
    expect(code).toBe(EXIT_USAGE);
    expect(makeClient).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(log.mock.calls.some(([line]) => String(line).includes(OLLAMA_API_KEY_ENV))).toBe(true);
  });

  it("--provider openrouter で OPENROUTER_API_KEY が無ければ、makeClient を呼ばずに 2 を返し、何も書かない（Issue #788）", async () => {
    const makeClient = vi.fn();
    const log = vi.fn();
    const writeFile = vi.fn(async () => {});
    const code = await runCli({
      // ほかの provider の鍵だけがあっても、選んだ provider の鍵が無ければ使い方の誤り
      argv: ["--", "request.txt", "--out", "out", "--provider", "openrouter"],
      env: { [API_KEY_ENV]: "sk-FAKE", [OLLAMA_API_KEY_ENV]: "ol-FAKE" },
      readFile: async () => SOURCE_TEXT,
      writeFile,
      makeDirectory: async () => {},
      loadDocuments: async () => [],
      makeClient,
      log,
    });
    expect(code).toBe(EXIT_USAGE);
    expect(makeClient).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(log.mock.calls.some(([line]) => String(line).includes(OPENROUTER_API_KEY_ENV))).toBe(true);
  });

  it("引数が足りないときも 2 を返す", async () => {
    const makeClient = vi.fn();
    const code = await runCli({
      argv: [],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async () => SOURCE_TEXT,
      writeFile: async () => {},
      makeDirectory: async () => {},
      loadDocuments: async () => [],
      makeClient,
      log: () => {},
    });
    expect(code).toBe(EXIT_USAGE);
    expect(makeClient).not.toHaveBeenCalled();
  });
});

// ── 偽物を差し込んで 1 回の生成を流す ────────────────────────────

describe("偽物を差し込んで 1 回の生成を流し、ディレクトリに納品物を書く（02 §3.2）", () => {
  it("納品物を書き、最後の行に要約を出す", async () => {
    const recording = createRecordingClient(recordedRun());
    const lines: string[] = [];
    const written: string[] = [];
    const code = await runCli({
      argv: ["--", "request.txt", "--out", directory],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async () => SOURCE_TEXT,
      writeFile: async (path: string, text: string) => {
        written.push(path);
        await fs.writeFile(path, text, "utf8");
      },
      makeDirectory: async (path: string) => {
        await fs.mkdir(path, { recursive: true });
      },
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_OK);
    const manifest = JSON.parse(await fs.readFile(`${directory}/${BUNDLE_MANIFEST_FILE}`, "utf8")) as {
      files: readonly { path: string }[];
    };
    expect(manifest.files.map((file) => file.path)).toContain("artifacts/app.spec.yaml");
    // Issue #417：受理した材料（設計・固定した試験・提出された対応）の 3 ファイルが manifest に載る
    const paths = manifest.files.map((file) => file.path);
    for (const path of [DESIGN_FILE, TEST_SUITE_FILE, MAPPINGS_FILE]) {
      expect(paths, path).toContain(path);
    }
    for (const file of manifest.files) {
      expect(await fs.readFile(`${directory}/${file.path}`, "utf8")).not.toBe("");
    }
    // 書いたファイルの集合は、納品物のファイル（manifest 自身を含む）の集合と一致する
    const expected = [...paths.map((path) => `${directory}/${path}`), `${directory}/${BUNDLE_MANIFEST_FILE}`].sort();
    expect([...written].sort()).toEqual(expected);
    // 完走では、診断の置き場所に書かない（Issue #417）
    expect(written.some((path) => path.includes("/diagnostics/"))).toBe(false);

    const last = lines.at(-1) ?? "";
    const summary = JSON.parse(last) as {
      schema_version: string;
      verdict: string;
      budget_reserved_usd?: number;
      stages: readonly { readonly attempts: object; readonly retries: object }[];
    };
    expect(summary.schema_version).toBe("commandagent.headless-summary/v1");
    expect(summary.verdict).toBe("full");
    // Issue #446：未精算の予約額と、段ごとの試行の終端・再試行の数が要約に入る
    expect(summary.budget_reserved_usd).toBe(0);
    expect(summary.stages.length).toBeGreaterThan(0);
    for (const stage of summary.stages) {
      expect(Object.keys(stage.attempts).sort()).toEqual([...ATTEMPT_KEYS].sort());
      expect(Object.keys(stage.retries).sort()).toEqual([...RETRY_KEYS].sort());
    }
    // 依頼文の目印の文字列は出ない
    expect(last).not.toContain("タスクを記録する");
  });

  it("--provider ollama は Ollama の鍵・モデル・単価 0 で client を作り、費用 0 で流す（Issue #771）", async () => {
    const recording = createRecordingClient(recordedRun());
    const makeClient = vi.fn(() => recording.client);
    const lines: string[] = [];
    const dir = `${directory}-ollama`;
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--provider", "ollama"],
      // OpenAI の鍵は渡さない（選んだ provider の鍵だけを読む）
      env: { [OLLAMA_API_KEY_ENV]: "ol-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_OK);
    // 鍵の名前・モデル・provider が makeClient に届く
    expect(makeClient.mock.calls[0]).toEqual([
      { apiKey: "ol-FAKE", model: DEFAULT_OLLAMA_MODEL, effort: "high", provider: "ollama" },
    ]);
    expect(OLLAMA_RATES).toEqual({
      inputPerToken: 0,
      cachedInputPerToken: 0,
      cacheWritePerToken: 0,
      outputPerToken: 0,
    });
    // 定額の購読なので LLM の費用は 0（usage があっても単価 0）
    const summary = JSON.parse(lines.at(-1) ?? "{}") as { provider_cost_usd?: number };
    expect(summary.provider_cost_usd).toBe(0);
  });
});

// ── 引数で変えた上限が、生成に届く（02 §1.5）─────────────────────

describe("引数で変えた費用の上限が、生成に届く（02 §1.5）", () => {
  it("--budget を小さくすると、その上限で残高切れとして止まる", async () => {
    const recording = createRecordingClient(recordedRun());
    const lines: string[] = [];
    const code = await runCli({
      argv: ["--", "request.txt", "--out", `${directory}-budget`, "--budget", "0.000001"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const summary = JSON.parse(lines.at(-1) ?? "{}") as { stop_class: string | null };
    expect(summary.stop_class).toBe("budget");

    // Issue #417：早期停止では、出力のディレクトリの下の**診断の置き場所**に一覧が書かれる。
    // **納品物の成果物と manifest は書かない**
    const listing = JSON.parse(
      await fs.readFile(`${directory}-budget/${DIAGNOSTICS_LISTING_FILE}`, "utf8"),
    ) as { stopped: { stage: string; kind: string } | null; materials: readonly { material: string }[] };
    expect(listing.stopped?.kind).toBe("budget");
    expect(listing.materials.length).toBeGreaterThan(0);
    await expect(fs.readFile(`${directory}-budget/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    await expect(fs.readFile(`${directory}-budget/artifacts/app.spec.yaml`, "utf8")).rejects.toThrow();
  });
});

// ── 引数で変えた呼び出しごとの timeout が、生成に届く（#302）──────

describe("引数で変えた呼び出しごとの timeout が、生成に届く（#302）", () => {
  it("--timeout を短くすると、拒否ではなく timeout として止まる", async () => {
    const hanging: LlmClient = {
      callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        return new Promise<never>((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
      callWithTools(): Promise<LlmToolResponse> {
        return Promise.reject(new Error("未使用"));
      },
    };
    const lines: string[] = [];
    const code = await runCli({
      // 0.001 分 = 60ms。締切（10 分）には触れないので、呼び出しごとの timeout で打ち切られる
      argv: ["--", "request.txt", "--out", `${directory}-timeout`, "--timeout", "0.001"],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => hanging,
      log: (line) => lines.push(line),
      now: () => 0,
      deadlineMs: 600_000,
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const summary = JSON.parse(lines.at(-1) ?? "{}") as { stop_class: string | null };
    expect(summary.stop_class).toBe("timeout");
  });
});

// ── 判定の口を組み立てて生成に渡す（05 §4・Issue #355）─────────────

/**
 * 偽物の判定（実 API を呼ばない）。`answeredBy` でどちらの adapter が答えたかを見る。`stop` を渡すと、
 * 呼ばれた時点で止まる（Jev の障害を模す）。
 */
function fakeJudge(source: "jev" | "llm", options: { readonly stop?: boolean } = {}): Judge {
  return {
    async judge(request: JudgeRequest) {
      if (options.stop === true) throw new Error(`${source} は止まった`);
      const answers = Object.fromEntries(
        Object.keys(request.questions).map((name) => [name, { kind: "noul" as const, noul: source === "jev" ? 1 : 0 }]),
      );
      return {
        answers,
        inputTokens: source === "jev" ? 10 : 20,
        model: `${source}-model`,
        answeredBy: source,
      };
    },
  };
}

/** 組み立てた判定の口に投げる、最小の問い（はい／いいえ 1 つ） */
const JUDGE_REQUEST: JudgeRequest = {
  state: { claim: "x" },
  questions: { q: { kind: "noul", instructions: "?" } },
};

describe("判定の口を組み立てて生成に渡す（05 §4・Issue #355）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("JEV_API_KEY があると、Jev を主・LLM を落とし先にした判定の口が生成に渡る", async () => {
    const spy = vi.spyOn(runModule, "runGeneration");
    const makeJevJudge = vi.fn(() => fakeJudge("jev"));
    const makeLlmJudge = vi.fn(() => fakeJudge("llm"));
    const logError = vi.fn();
    const recording = createRecordingClient(recordedRun());
    const code = await runCli({
      argv: ["--", "request.txt", "--out", `${directory}/jev`],
      env: { [API_KEY_ENV]: "sk-FAKE", [JEV_API_KEY_ENV]: "jev-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeJevJudge,
      makeLlmJudge,
      log: () => {},
      logError,
    });

    expect(code).toBe(EXIT_OK);
    const judge = spy.mock.calls[0]?.[0]?.judge;
    expect(judge, "判定の口が judge として生成に届く").toBeDefined();
    expect(makeJevJudge).toHaveBeenCalledWith({ apiKey: "jev-FAKE" });
    // 主（Jev）が元気なら、Jev が答える
    expect(judge === undefined ? "" : (await judge.judge(JUDGE_REQUEST)).answeredBy).toBe("jev");
    // 鍵があるときは、標準エラーに何も出さない
    expect(logError).not.toHaveBeenCalled();
  });

  it("Jev が止まると、落とし先の LLM が答える（主・落とし先の順）", async () => {
    const spy = vi.spyOn(runModule, "runGeneration");
    const makeJevJudge = vi.fn(() => fakeJudge("jev", { stop: true }));
    const recording = createRecordingClient(recordedRun());
    await runCli({
      argv: ["--", "request.txt", "--out", `${directory}/fallback`],
      env: { [API_KEY_ENV]: "sk-FAKE", [JEV_API_KEY_ENV]: "jev-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeJevJudge,
      makeLlmJudge: () => fakeJudge("llm"),
      log: () => {},
      logError: vi.fn(),
    });

    const judge = spy.mock.calls[0]?.[0]?.judge;
    expect(judge, "判定の口が judge として生成に届く").toBeDefined();
    expect(judge === undefined ? "" : (await judge.judge(JUDGE_REQUEST)).answeredBy).toBe("llm");
  });

  it("JEV_API_KEY が無いと、LLM の判定の口が渡り、標準エラーに 1 行出る", async () => {
    const spy = vi.spyOn(runModule, "runGeneration");
    const makeJevJudge = vi.fn(() => fakeJudge("jev"));
    const logError = vi.fn();
    const recording = createRecordingClient(recordedRun());
    await runCli({
      argv: ["--", "request.txt", "--out", `${directory}/llm`],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      makeJevJudge,
      makeLlmJudge: () => fakeJudge("llm"),
      log: () => {},
      logError,
    });

    const judge = spy.mock.calls[0]?.[0]?.judge;
    expect(judge, "判定の口が judge として生成に届く").toBeDefined();
    expect(judge === undefined ? "" : (await judge.judge(JUDGE_REQUEST)).answeredBy).toBe("llm");
    // Jev は組み立てない（鍵が無いので呼ばない）
    expect(makeJevJudge).not.toHaveBeenCalled();
    // 標準エラーに 1 行だけ出す
    expect(logError).toHaveBeenCalledTimes(1);
    expect(String(logError.mock.calls[0]?.[0])).toContain(JEV_API_KEY_ENV);
  });
});

// ── ②・②' が断った候補のファイルを、診断の置き場所に書く（Issue #501）──────────────

describe("②・②' が断った候補のファイルを、診断の置き場所に書く（Issue #501）", () => {
  afterAll(async () => {
    for (const suffix of ["-rejected-stop", "-rejected-done"]) {
      if (directory !== "") await fs.rm(`${directory}${suffix}`, { recursive: true, force: true });
    }
  });

  /** 書いたパスを残しつつ、本物のファイルに書く依存 */
  const writingDeps = (written: string[]) => ({
    readFile: async () => SOURCE_TEXT,
    writeFile: async (path: string, text: string) => {
      written.push(path);
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path: string) => {
      await fs.mkdir(path, { recursive: true });
    },
  });

  it("② が 2 回 unmet の走りで、設計の候補のファイルが書かれ、manifest と成果物が無く、終了コード 1、要約に目印が無い", async () => {
    const marker = "MARKER501";
    const base = recordedRun();
    const badDesign = {
      ...DESIGN_OUTPUT_MAPPED,
      designs: [
        { ...DESIGN_OUTPUT_MAPPED.designs[0], ownership: [{ roleId: `ghost-${marker}`, basis: "dependency", reason: marker }] },
        ...DESIGN_OUTPUT_MAPPED.designs.slice(1),
      ],
    };
    const recording = createRecordingClient([
      base[0]!,
      base[1]!,
      { kind: "structured", output: badDesign, usage: undefined },
      { kind: "structured", output: badDesign, usage: undefined },
    ]);
    const out = `${directory}-rejected-stop`;
    const lines: string[] = [];
    const written: string[] = [];
    const code = await runCli({
      argv: ["--", "request.txt", "--out", out],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...writingDeps(written),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      log: (line) => lines.push(line),
    });

    expect(code).toBe(EXIT_RUN_FAILED);
    const candidates = await fs.readFile(`${out}/${DIAGNOSTICS_REJECTED_DESIGN_FILE}`, "utf8");
    expect(candidates).toContain(marker);
    expect(await fs.readFile(`${out}/${DIAGNOSTICS_LISTING_FILE}`, "utf8")).not.toContain(marker);
    await expect(fs.readFile(`${out}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    expect(written.some((path) => path.includes("/artifacts/"))).toBe(false);
    expect(lines.at(-1) ?? "").not.toContain(marker);
  });

  it("② の作り直し 1 回の完走で、診断の置き場所には候補のファイルだけがあり、納品物の集合と終了コードは今までどおり", async () => {
    const base = recordedRun();
    const missingR2 = { ...DESIGN_OUTPUT_MAPPED, designs: DESIGN_OUTPUT_MAPPED.designs.slice(0, 1) };
    const recording = createRecordingClient([
      base[0]!,
      base[1]!,
      { kind: "structured", output: missingR2, usage: undefined },
      ...base.slice(2),
    ]);
    const out = `${directory}-rejected-done`;
    const written: string[] = [];
    const code = await runCli({
      argv: ["--", "request.txt", "--out", out],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...writingDeps(written),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      log: () => undefined,
    });

    expect(code).toBe(EXIT_OK);
    const manifest = JSON.parse(await fs.readFile(`${out}/${BUNDLE_MANIFEST_FILE}`, "utf8")) as {
      files: readonly { path: string }[];
    };
    const bundlePaths = [...manifest.files.map((file) => `${out}/${file.path}`), `${out}/${BUNDLE_MANIFEST_FILE}`];
    // 診断の置き場所には、設計の候補のファイルだけ（一覧は書かない）
    const diagnosticsWritten = written.filter((path) => path.includes("/diagnostics/"));
    expect(diagnosticsWritten).toEqual([`${out}/${DIAGNOSTICS_REJECTED_DESIGN_FILE}`]);
    // 書いたファイルの集合は、納品物のファイルと候補のファイルだけ。manifest は候補を載せない
    expect([...written].sort()).toEqual([...bundlePaths, ...diagnosticsWritten].sort());
    expect(manifest.files.some((file) => file.path.startsWith("diagnostics/"))).toBe(false);
  });
});

// ── `--pipeline`（v1.1α。07-architecture-v1.1a.md §3・D12・Issue #511）──────────────────

describe("--pipeline の読み取り（Issue #511）", () => {
  it("--pipeline v1.1a --plan-file <ファイル> を読む", () => {
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--pipeline", "v1.1a", "--plan-file", "plan.json"]),
    ).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      planFile: "plan.json",
      pipeline: "v1.1a",
    });
  });

  it("--pipeline v1.2 --plan-file <ファイル> を読む（Issue #547）", () => {
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--pipeline", "v1.2", "--plan-file", "plan.json"]),
    ).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      planFile: "plan.json",
      pipeline: "v1.2",
    });
    expect(USAGE).toContain("[--pipeline v1|v1.1a|v1.2]");
  });

  it("--pipeline v1 を読み、--pipeline を省けば欄を持たない（既定は v1）", () => {
    expect(parseCliArguments(["--", "request.txt", "--out", "out", "--pipeline", "v1"])).toEqual({
      requestFile: "request.txt",
      outDir: "out",
      model: "gpt-6-luna",
      effort: "high",
      pipeline: "v1",
    });
    expect(parseCliArguments(["--", "request.txt", "--out", "out"])).not.toHaveProperty("pipeline");
  });

  const usageCases: readonly { readonly name: string; readonly args: readonly string[]; readonly error: string }[] = [
    {
      name: "--pipeline v1.1a だけ（--plan-file が無い）",
      args: ["--pipeline", "v1.1a"],
      error: "--pipeline v1.1a は --plan-file と一緒に指定してください",
    },
    {
      name: "--pipeline v1.1a と --plan",
      args: ["--pipeline", "v1.1a", "--plan"],
      error: "--pipeline と --plan は同時に指定できません",
    },
    {
      name: "--pipeline v1.1a と --plan-only",
      args: ["--pipeline", "v1.1a", "--plan-only"],
      error: "--pipeline と --plan-only は同時に指定できません",
    },
    {
      name: "--pipeline v1 と --plan",
      args: ["--pipeline", "v1", "--plan"],
      error: "--pipeline と --plan は同時に指定できません",
    },
    {
      name: "--pipeline v1 と --plan-only",
      args: ["--pipeline", "v1", "--plan-only"],
      error: "--pipeline と --plan-only は同時に指定できません",
    },
    { name: "知らない値", args: ["--pipeline", "v2"], error: "--pipeline には v1 か v1.1a か v1.2 を指定してください" },
    { name: "値が無い", args: ["--pipeline"], error: "--pipeline には v1 か v1.1a か v1.2 を指定してください" },
    {
      name: "--provider の知らない値（候補の一覧に openrouter が入る。Issue #788）",
      args: ["--provider", "nope"],
      error: "--provider には openai か ollama か openrouter を指定してください",
    },
    {
      name: "--provider の値が無い（候補の一覧に openrouter が入る。Issue #788）",
      args: ["--provider"],
      error: "--provider には openai か ollama か openrouter を指定してください",
    },
    {
      name: "--pipeline v1.2 だけ（--plan-file が無い）",
      args: ["--pipeline", "v1.2"],
      error: "--pipeline v1.2 は --plan-file と一緒に指定してください",
    },
    {
      name: "--pipeline v1.2 と --plan",
      args: ["--pipeline", "v1.2", "--plan"],
      error: "--pipeline と --plan は同時に指定できません",
    },
    {
      name: "--pipeline v1.2 と --plan-only",
      args: ["--pipeline", "v1.2", "--plan-only"],
      error: "--pipeline と --plan-only は同時に指定できません",
    },
    {
      name: "--pipeline v1.2 と --plan と --plan-file",
      args: ["--pipeline", "v1.2", "--plan", "--plan-file", "plan.json"],
      error: "--plan と --plan-file は同時に指定できません",
    },
  ];

  it.each(usageCases)("$name は誤りで 2 を返し、makeClient を呼ばない", async (example) => {
    const argv = ["--", "request.txt", "--out", "out", ...example.args];
    expect(parseCliArguments(argv)).toEqual({ error: example.error });
    const makeClient = vi.fn(() => createRecordingClient([]).client);
    const lines: string[] = [];
    const code = await runCli({
      argv,
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async () => SOURCE_TEXT,
      writeFile: async () => {},
      makeDirectory: async () => {},
      loadDocuments: async () => [],
      makeClient,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(EXIT_USAGE);
    expect(makeClient).not.toHaveBeenCalled();
    expect(lines).toEqual([`使い方の誤り: ${example.error}`, USAGE]);
  });
});

// v1.1α の走りの題材（v1.1α の共通の題材から、書けない要件 R5 を除いたもの。`v11a/run.test.ts` と同じ組み方）
const V11A_BASE_LIST: RequirementList = {
  ...fixtureList(),
  requirements: fixtureList().requirements.filter((requirement) => requirement.id !== "R5"),
};
const V11A_SOURCE = V11A_BASE_LIST.requirements.map((requirement) => requirement.text).join("");
const V11A_IDS = ["R1", "R2", "R3", "R4"] as const;

function v11aPlanBody(): ConfirmedPlan {
  return {
    schema_version: PLAN_SPEC_SCHEMA_VERSION,
    plan_id: "plan-v11a-cli",
    revision: 1,
    vocabulary_version: "v1",
    inputs: [{ id: "in-1", kind: "source", text: V11A_SOURCE }],
    requirements: V11A_BASE_LIST.requirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text,
      kind: "constraining" as const,
      origin: { input_id: "in-1", quote: requirement.quote },
      parts: [{ id: `${requirement.id}-p1`, text: requirement.text, disposition: "met" as const }],
    })),
    open_issues: [],
    decisions: [],
    accepted_unwritable: [],
    confirmation: { sha256: "0".repeat(64), confirmed_at: "2026-09-16T12:00:00+09:00", confirmed_by: "tester" },
  };
}

/** 包みの検査を通る確定した仕様（確認の SHA を中身に合わせる） */
async function v11aPlan(): Promise<ConfirmedPlan> {
  const plan = v11aPlanBody();
  return { ...plan, confirmation: { ...plan.confirmation, sha256: await planDigest(plan) } };
}

/** `--plan-file` の包み（`plan-result.json` の全欄。人が作る包みでは条件を null にする） */
async function v11aEnvelope(): Promise<Record<string, unknown>> {
  const plan = await v11aPlan();
  return {
    schema_version: PLAN_ONLY_RESULT_SCHEMA,
    outcome: "confirmed",
    plan,
    plan_sha256: await planDigest(plan),
    source_sha256: await sha256Hex(V11A_SOURCE),
    conditions: null,
    stop: null,
  };
}

const V11A_LIST = requirementsFromPlan(v11aPlanBody());
const without5 = <T extends { readonly requirementId: string }>(entries: readonly T[]): readonly T[] =>
  entries.filter((entry) => entry.requirementId !== "R5");
const V11A_TABLE: NameTable = (() => {
  const table = fixtureTable();
  return {
    rows: table.rows,
    ownership: without5(table.ownership),
    verification: without5(table.verification),
    classification: without5(table.classification),
  };
})();
const V11A_YAML = FIXTURE_YAML.replace("show: [title, amount, kind]", "show: [title, owner, amount, day, kind]");

const V11A_KINDS = ["normal", "abnormal", "boundary"] as const;
type V11aKind = (typeof V11A_KINDS)[number];

/** strict の schema の形の試験 1 件（入力・期待の値は JSON の文字列） */
function v11aTest(options: {
  readonly id: string;
  readonly requirementId: string;
  readonly targetKind: string;
  readonly roleId: string;
  readonly kind?: V11aKind;
  readonly operation: string;
  readonly observes: string;
  readonly input?: unknown;
  readonly expected: { readonly kind: "ok" | "error"; readonly value: string | null; readonly code: string | null };
  readonly assertion?: Record<string, unknown> | null;
  readonly referenceData?: readonly Record<string, unknown>[];
}): Record<string, unknown> {
  return {
    id: options.id,
    target: { requirementId: options.requirementId, kind: options.targetKind, roleId: options.roleId },
    kind: options.kind ?? "normal",
    operation: options.operation,
    clock: "2026-09-16T12:00:00+09:00",
    input: JSON.stringify(options.input ?? {}),
    inputContract: { rowId: "row-1", targetRowId: null, emptyEntities: [] },
    referenceData: options.referenceData ?? [],
    expected: options.expected,
    assertion: options.assertion ?? null,
    observes: options.observes,
  };
}

const okValue = (value: string) => ({ kind: "ok" as const, value, code: null });
const V11A_ITEM_ROWS = [1, 2, 3].map((index) => ({
  target: { requirementId: "R4", kind: "entity", roleId: "e.item" },
  rowId: `item-${index}`,
  values: JSON.stringify({ "f.item.amount": 1 }),
}));

/** T2 の応答（要件ごとの分類と、R1〜R4 の試験） */
function v11aTestSpec(): Record<string, unknown> {
  const tests = [
    ...V11A_KINDS.map((kind) =>
      v11aTest({
        id: `r1-${kind}`,
        requirementId: "R1",
        targetKind: "field",
        roleId: "f.item.amount",
        kind,
        operation: "validate",
        observes: "validation",
        input: { "f.item.amount": kind === "abnormal" ? -1 : kind === "boundary" ? 1 : 5 },
        expected: kind === "abnormal" ? { kind: "error", value: null, code: "E_INVALID" } : okValue("true"),
      }),
    ),
    v11aTest({
      id: "r2-shows",
      requirementId: "R2",
      targetKind: "screen",
      roleId: "s.members",
      operation: "structure",
      observes: "view-structure",
      expected: okValue("true"),
      assertion: { check: "view-shows", expected: null, refEntity: null, role: "f.member.title" },
    }),
    ...V11A_KINDS.map((kind) =>
      v11aTest({
        id: `r3-${kind}`,
        requirementId: "R3",
        targetKind: "operation",
        roleId: "o.closeItem",
        kind,
        operation: "action",
        observes: "when",
        input: { "f.item.amount": kind === "abnormal" ? -1 : kind === "boundary" ? 1 : 3 },
        expected: okValue(kind === "abnormal" ? "false" : "true"),
      }),
    ),
    ...V11A_KINDS.map((kind) =>
      v11aTest({
        id: `r4-${kind}`,
        requirementId: "R4",
        targetKind: "computation",
        roleId: "c.rate",
        kind,
        operation: "compute",
        observes: "value",
        referenceData: V11A_ITEM_ROWS,
        expected: okValue("6"),
      }),
    ),
  ];
  return {
    classifications: [
      { requirementId: "R1", nature: "ruled" },
      { requirementId: "R2", nature: "existence-only" },
      { requirementId: "R3", nature: "ruled" },
      { requirementId: "R4", nature: "ruled" },
    ],
    tests,
  };
}

/** Issue #663 で旗 ids の走りだけ T2 の R-tsp-02 の末尾に足した、要件ごとの試験の上限の文（値は限度の表の定数から組む） */
const T2_IDS_LIMIT_TEXT = `要件ごとの試験は、コードが作った分を含めて ${String(AGENT_LIMITS.testsPerRequirement)} 本まで。必要な試験の枠の残る本数（remaining）を超えて場合を書かない。`;

/** 手 3e（#625）で旗 ids の走りだけ場合の形に差し替えた、欄の名前を指す T2 の規則 */
const CASE_FORM_RULE_IDS: readonly string[] = ["R-tsp-07", "R-tsp-09", "R-tsp-11", "R-tsp-12", "R-tsp-13", "R-tsp-14"];

/**
 * 手 3i（#653）で旗 ids の走りだけ必要な試験の枠に合わせた T2 の規則のうち、台帳の差の名指し（R-tsp-02・R-tsp-16）に無いもの
 * （R-tsp-02・R-tsp-16 の旗 ids の文は `withoutIdsGenerated` が旗 off の文に戻す）
 */
const FRAME_RULE_IDS: readonly string[] = ["R-tsp-03"];

/**
 * 旗 v12.ids の走りの T2 の応答（手 3d・Issue #624：構造の要件 R2 は要求の一覧に無く、構造の検査はコードが作るので、R2 の試験と
 * 分類を書かない）
 */
function v12TestSpec(): Record<string, unknown> {
  const spec = v11aTestSpec() as { classifications: readonly { requirementId: string }[]; tests: readonly { target: { requirementId: string } }[] };
  // 手 3e（#625）：旗 ids の T2 の応答は同じ内容の場合の形（骨組みはコードが組む）
  return casesResponseOf({
    classifications: spec.classifications.filter((entry) => entry.requirementId !== "R2"),
    tests: spec.tests.filter((test) => test.target.requirementId !== "R2"),
  });
}

/** T1''・B3' の判定（`rejects` の要件だけ拒否） */
const v11aJudgments = (rejects: Readonly<Record<string, readonly [string, string]>> = {}) => ({
  judgments: V11A_IDS.map((requirementId) => {
    const found = rejects[requirementId];
    return found === undefined
      ? { requirementId, verdict: "accept", kind: null, quote: null }
      : { requirementId, verdict: "reject", kind: found[0], quote: found[1] };
  }),
});

/** T1 の応答（strict の schema に合う形）。旗 on（`ledgerOn`）は計算の行に集計の種類と集計元を持つ台帳の schema に合わせる */
const v11aT1 = (ledgerOn = false, table: NameTable = V11A_TABLE): Record<string, unknown> =>
  t1ResponseOf(draftOf(V11A_LIST, ledgerOn ? withAggregates(table) : table), ledgerOn ? ledgerModule.PROPERTY_LEDGER_VIEW : undefined);

/** T1・T1''・T2・B1 の記録（完走の道の頭） */
const v11aHead = (): RecordedCall[] => [
  structured(v11aT1()),
  structured(v11aJudgments()),
  structured(v11aTestSpec()),
  structured({ declaration: V11A_YAML }),
];

/** 旗 v12.ids の走りの表（題材の表をコードの形の ID に振り直し、計算の行に集計の欄。出典なし。Issue #593） */
const V11A_CODE_RENAME = codeIdRenameOf(V11A_TABLE);
const V11A_TABLE_IDS: NameTable = withCodeIds(withAggregates(V11A_TABLE));
/** 値の中の題材の表の ID をコードの形の ID に振り直す */
const v11aRenamed = <T,>(value: T): T => renameIds(value, V11A_CODE_RENAME);

/** v1.2 の走りの C1 の 3 束と C2 の記録（台帳を渡せば、その台帳の schema に合わせる。Issue #593） */
const v12TableCalls = (ledger: LedgerView = ledgerModule.PROPERTY_LEDGER_VIEW_IDS): RecordedCall[] =>
  idsResponseList(idsResponsesOf(V11A_LIST, V11A_TABLE_IDS, ledger)).map((output) => structured(output));

/**
 * v1.2（旗 on）の走りの頭。旗 v12.ids が on なので、表は C1 の 3 束と C2 で組む（コードの形の ID。Issue #593）。T1'' の判定・
 * B1 の宣言は `v11aHead` と同じで、T2 の応答は同じ試験を新しい ID で書く
 */
const v12Head = (ledger?: LedgerView): RecordedCall[] => [
  ...v12TableCalls(ledger),
  structured(v11aJudgments()),
  structured(v11aRenamed(v12TestSpec())),
  structured({ declaration: V11A_YAML }),
];

/** T1' に落ちる下書き（要件の写しを入れ替える） */
function v11aBadDraft(): unknown {
  const draft = draftOf(V11A_LIST, V11A_TABLE);
  return {
    ...draft,
    requirements: draft.requirements.map((entry, index) => (index === 0 ? { ...entry, copy: "目印の値の写し" } : entry)),
  };
}

/**
 * `v11aBadDraft` の記録。直す前（fb9e122）の記録とバイト列で同じにする経路（`early-stop`）が、やり直しの要求に
 * 前回の応答を写すので、A1 の形のまま使う（strict の schema の形に直さない）。照合を外す。
 */
const v11aBadDraftCall = (): RecordedCall => ({
  ...(structured(v11aBadDraft()) as Extract<RecordedCall, { kind: "structured" }>),
  unchecked: uncheckedBecause(
    "直す前（fb9e122）の記録とバイト列で同じにする経路の応答。T1 の応答が A1 の形（type が欄を並べた写像でない）で、strict の schema の形ではない。記録は手で直さない",
  ),
});

/** 差し戻しの道（B3' の拒否 → B5 の主張 → B5' が Plan へ戻す） */
const v11aReturnToPlan = (): RecordedCall[] => [
  ...v11aHead(),
  structured(v11aJudgments({ R3: ["mismatch", "金額が 0 より大きい項目だけ"] })),
  {
    kind: "tools",
    response: {
      kind: "done",
      declaration: { declaration: V11A_YAML, disputes: [{ testId: "r4-normal", quote: "全体の率" }] },
      usage: undefined,
    },
  },
  structured({ decisions: [{ testId: "r4-normal", verdict: "return-to-plan", reason: "", quote: "" }] }),
];

/** J4 の偽物の判定（所属の組ごとに必要の値 0.9） */
function v11aJudge() {
  const answers: Record<string, JudgeAnswer> = {};
  for (const entry of V11A_TABLE.ownership) {
    for (const role of entry.roles) {
      answers[`need:${entry.requirementId}:${role.id}`] = { kind: "noul", noul: 0.9 };
      // 旗 v12.ids の走りは同じ行をコードの形の ID で問う（Issue #593）
      answers[`need:${entry.requirementId}:${V11A_CODE_RENAME.get(role.id) ?? role.id}`] = { kind: "noul", noul: 0.9 };
    }
  }
  return createFakeJudge(answers);
}

/** `--pipeline v1.1a --plan-file` を 1 回流す（偽物の LLM・判定・時計で閉じる。ファイルだけ本物。`pipeline` で v1.2 も） */
async function runV11aCli(input: {
  readonly dir: string;
  readonly calls: readonly RecordedCall[];
  readonly pipeline?: "v1.1a" | "v1.2";
  /** 末尾に足す引数（`--stage-effort` など。省けば今の引数。Issue #664） */
  readonly args?: readonly string[];
  /** 入口に渡す環境変数（省けば OpenAI の鍵だけ。`--provider ollama` の試験で差し替える。Issue #776） */
  readonly env?: Readonly<Record<string, string>>;
  /** 入口に渡す LLM（省けば `calls` の記録。束ごとに読む口や往復の順を照らさない口に差し替える。Issue #776 レビュー R4） */
  readonly client?: LlmClient;
  /** 確定した仕様の包み（省けば `v11aEnvelope()`。大きさの生成器の材料で流すときに差し替える。Issue #776 レビュー R4） */
  readonly envelope?: Record<string, unknown>;
  /** 依頼文（省けば `V11A_SOURCE`。Issue #776 レビュー R4） */
  readonly source?: string;
  /** 判定の偽物（省けば `v11aJudge`。Issue #776 レビュー R4） */
  readonly judge?: Judge;
  /** 走りの単価（省けば受入の表から。`--model` の terra の試験で、直す前の単価を差し込む。Issue #829） */
  readonly rates?: TokenRates;
}) {
  const planPath = `${input.dir}-plan.json`;
  const planText = JSON.stringify(input.envelope ?? (await v11aEnvelope()));
  const recording = createCheckedRecordingClient(input.calls);
  const base = input.client ?? recording.client;
  const makeClient = vi.fn((_options: { readonly envelope?: EnvelopeId }) => base);
  const lines: string[] = [];
  const written: string[] = [];
  const code = await runCli({
    argv: ["--", "request.txt", "--out", input.dir, "--pipeline", input.pipeline ?? "v1.1a", "--plan-file", planPath, ...(input.args ?? [])],
    env: input.env ?? { [API_KEY_ENV]: "sk-FAKE" },
    readFile: async (path) => (path === planPath ? planText : (input.source ?? V11A_SOURCE)),
    writeFile: async (path, text) => {
      written.push(path.slice(input.dir.length + 1));
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path) => {
      await fs.mkdir(path, { recursive: true });
    },
    loadDocuments: async () => FIXTURE_DOCUMENTS,
    makeClient,
    makeLlmJudge: () => input.judge ?? v11aJudge(),
    now: () => 0,
    ...(input.rates === undefined ? {} : { rates: input.rates }),
    log: (line) => lines.push(line),
  });
  const summary = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  const record = JSON.parse(await fs.readFile(`${input.dir}/${BUILD_CLI_RECORD_FILE}`, "utf8")) as {
    readonly conditions: Record<string, unknown>;
    readonly return_to_plan: boolean;
  };
  return { code, summary, record, written, makeClient, recording };
}

/** 実 adapter に当てた 1 回の構造化出力（段が渡した要求と、実際に送った body） */
interface WireExchange {
  readonly request: LlmStructuredRequest;
  readonly body: Record<string, unknown>;
}

/**
 * 段が渡した要求を、実 adapter（`createOpenAiLlmClient`）に偽物の fetch を当てて送り、送信の body を取る
 * （外部の API は呼ばない。偽物の fetch は body を残して 500 を返すので、adapter の誤りは捨てる。Issue #549 の直し）。
 * 封筒は、入口が adapter に渡した `envelope` で選ぶ。
 */
async function sentExchangesOf(
  requests: readonly LlmStructuredRequest[],
  envelope: EnvelopeId | undefined,
): Promise<WireExchange[]> {
  const exchanges: WireExchange[] = [];
  for (const request of requests) {
    let sent: Record<string, unknown> | undefined;
    const client = createOpenAiLlmClient({
      apiKey: "sk-FAKE",
      fetch: async (_url, init) => {
        sent = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ error: { code: "server_error" } }), { status: 500 });
      },
      ...(envelope === undefined ? {} : { envelope }),
    });
    const { signal: _signal, ...unsignalled } = request;
    await expect(client.callStructured(unsignalled)).rejects.toThrow();
    expect(sent, request.schemaName).toBeDefined();
    exchanges.push({ request, body: sent as Record<string, unknown> });
  }
  return exchanges;
}

/** 送った body の封筒から、その段の枝を引く（封筒でなければ text.format.schema そのもの） */
function sentBranchOf(exchange: WireExchange): unknown {
  const format = (exchange.body["text"] as { readonly format: { readonly name: string; readonly schema: Record<string, unknown> } }).format;
  if (format.name === exchange.request.schemaName) return format.schema;
  const anyOf = (format.schema["properties"] as { readonly result: { readonly anyOf: readonly Record<string, unknown>[] } }).result.anyOf;
  const branches = anyOf.filter(
    (branch) => (branch["properties"] as { readonly stage: { readonly enum: readonly string[] } }).stage.enum[0] === exchange.request.schemaName,
  );
  expect(branches, exchange.request.schemaName).toHaveLength(1);
  return branches[0];
}

/** その要求について、モデルに届く形（封筒ならその段の枝）が、段が渡した schema（封筒なら stage を足した枝）と深く等しいか */
function expectSentSchemaIsStageSchema(exchange: WireExchange): void {
  const format = (exchange.body["text"] as { readonly format: { readonly name: string } }).format;
  const stageSchema = JSON.parse(JSON.stringify(exchange.request.schema)) as unknown;
  const expected =
    format.name === exchange.request.schemaName
      ? stageSchema
      : buildStageBranch({ stage: exchange.request.schemaName, schema: stageSchema });
  expect(sentBranchOf(exchange), exchange.request.schemaName).toEqual(expected);
}

describe("v1.1a の走り（`--pipeline v1.1a --plan-file`。Issue #511）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("完走で 0：v1 の成果物と 7 つの記録があり、要約と記録の prompt_version が v1.1a、envelope が v1.1a", async () => {
    const dir = `${directory}/v11a-complete`;
    const v1Spy = vi.spyOn(runModule, "runGeneration");
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const run = await runV11aCli({ dir, calls: [...v11aHead(), structured(v11aJudgments())] });

    expect(run.code).toBe(EXIT_OK);
    expect(v1Spy).not.toHaveBeenCalled();
    expect(v11aSpy).toHaveBeenCalledTimes(1);
    expect(run.makeClient).toHaveBeenCalledTimes(1);
    expect(run.makeClient.mock.calls[0]).toEqual([
      { apiKey: "sk-FAKE", model: "gpt-6-luna", effort: "high", envelope: "v1.1a" },
    ]);
    expect(run.summary["verdict"]).toBe("full");
    expect(run.summary["prompt_version"]).toBe(PROMPT_VERSION_V11A);
    expect(run.summary["prompt_version"]).toBe("v1.1a");
    expect(run.record.conditions["prompt_version"]).toBe("v1.1a");
    expect(run.record.return_to_plan).toBe(false);

    const manifest = JSON.parse(await fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")) as {
      files: readonly { path: string }[];
    };
    const paths = manifest.files.map((file) => file.path);
    for (const path of [
      "artifacts/app.spec.yaml",
      DESIGN_FILE,
      TEST_SUITE_FILE,
      MAPPINGS_FILE,
      ...Object.values(V11A_ARTIFACT_NAMES),
    ]) {
      expect(paths, path).toContain(path);
      expect(run.written, path).toContain(path);
      expect(await fs.readFile(`${dir}/${path}`, "utf8"), path).not.toBe("");
    }
    // LLM への要求は v1.1α の段だけ（v1 の ①〜③ の段を呼ばない）
    expect(run.recording.structured.map((request) => request.schemaName)).toEqual([
      "name-table",
      "semantic-check",
      "test-spec",
      "declaration-v11a",
      "decl-check",
    ]);
  });

  it("早期停止で 1・manifest 無し（T1' に 2 回落ちる：段 name-table・unmet）", async () => {
    const dir = `${directory}/v11a-early-stop`;
    const run = await runV11aCli({ dir, calls: [v11aBadDraftCall(), v11aBadDraftCall()] });

    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(run.written).not.toContain(BUNDLE_MANIFEST_FILE);
    await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    expect(run.summary["verdict"]).toBe("none");
    expect(run.summary["stop_reason"]).toBe("unmet");
    expect(run.summary["prompt_version"]).toBe("v1.1a");
    const stages = run.summary["stages"] as readonly { readonly stage: string; readonly status: string }[];
    expect(stages.filter((stage) => stage.stage === "name-table").map((stage) => stage.status)).toEqual([
      "failed",
      "failed",
    ]);
    expect(run.record.return_to_plan).toBe(false);
  });

  it("差し戻しで 3：記録の差し戻し欄が真・要約と納品物は書かれる", async () => {
    const dir = `${directory}/v11a-return`;
    const run = await runV11aCli({ dir, calls: v11aReturnToPlan() });

    expect(run.code).toBe(EXIT_RETURN_TO_PLAN);
    expect(run.record.return_to_plan).toBe(true);
    expect(run.record.conditions["prompt_version"]).toBe("v1.1a");
    expect(run.summary["stop_reason"]).toBe("unresolved");
    expect(run.summary["verdict"]).not.toBe("full");
    expect(run.written).toContain(BUNDLE_MANIFEST_FILE);
  });
});

describe("v1.2 の走り（`--pipeline v1.2 --plan-file`。Issue #547）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 表を組む段の schema の名前（v1.1a は T1、v1.2 は旗 v12.ids の C1 の 3 束と C2。Issue #593） */
  const TABLE_STAGE_NAMES = new Set(["name-table", "vocabulary-entities", "vocabulary-fields", "vocabulary-behaviors", "mapping"]);
  const backToFixtureIds = [...V11A_CODE_RENAME.entries()].sort((a, b) => b[1].length - a[1].length);
  /**
   * 表を組む段の後の要求を、v1.1a の走りと比べられる形にする（Issue #593）：表を組む段の要求を除き、コードの形の ID を題材の
   * ID に戻し、T2 に見せる行の出典の欄（v1.1a は写像、v1.2 は null）を null にそろえる
   */
  const laterRequests = (requests: readonly LlmStructuredRequest[]): unknown[] =>
    requests
      .filter((request) => !TABLE_STAGE_NAMES.has(request.schemaName))
      .map((request) => {
        let text = JSON.stringify(request).replace(/\\"source\\": \{[^}]*\}/g, '\\"source\\": null');
        for (const [original, code] of backToFixtureIds) {
          text = text.replaceAll(`\\"${code}\\"`, `\\"${original}\\"`).replaceAll(`\\\\\\"${code}\\\\\\"`, `\\\\\\"${original}\\\\\\"`);
        }
        return JSON.parse(text) as unknown;
      });
  /**
   * 旗 ids on の要求から、コードが作る試験の分（Issue #595）を除く：T2 の R-tsp-16 を台帳の旗 ids の文から旗 ids off の文に戻し、
   * B1 の「固定した試験」の塊からコードが作った試験（予約の接頭辞の ID）を除く。ほかの欄は触らない。`generated` は、B1 の塊に
   * コードが作った試験があるはずか（台帳に空の集計の行が無い導出の走りは、この題材ではコードの試験を作らない）。手 4d（#666）：B1 の
   * 「要る検査の骨組み」の塊を外し、R-w11-07 を旗 ids off の文に戻す（塊が在ることを確かめてから）
   */
  const withoutIdsGenerated = (requests: readonly unknown[], ledger: LedgerView = PROPERTY_LEDGER_VIEW, generated = true): unknown[] => {
    // Issue #800：既定の呼び出しは ids と ledger が on の走り（検査の式の行を含む導出）を戻す。2B などの固有の台帳はそのまま使う
    const idsLedger = ledger === PROPERTY_LEDGER_VIEW ? ledgerModule.PROPERTY_LEDGER_VIEW_IDS : ledger;
    const idsRules = ruleTexts(testSpecRuleDefinitionsOf(idsLedger, true));
    const offRules = ruleTexts(testSpecRuleDefinitionsOf(ledger));
    const idsSemanticRules = ruleTexts(semanticCheckRuleDefinitionsOf(idsLedger, true));
    const offSemanticRules = ruleTexts(semanticCheckRuleDefinitionsOf(ledger));
    // Issue #800：旗 ids on の B1 は台帳の検査の式の行の文（R-w11-13）を末尾に持つ。比べる相手には無いので外す
    const newRowB1 = idsLedger === ledgerModule.PROPERTY_LEDGER_VIEW_IDS ? (ledgerModule.PROPERTY_LEDGER.find((row) => row.id === "validation-expression")?.rules.b1 ?? "") : "";
    const [, , testsName] = WRITE_V11A_DATA_NAMES;
    const testsBlock = new RegExp(`(<data name="${testsName}">\\n)([\\s\\S]*?)(\\n</data>)`);
    return requests.map((value) => {
      const request = value as LlmStructuredRequest;
      if (request.schemaName === TEST_SPEC_SCHEMA_NAME) {
        // Issue #663：旗 ids の R-tsp-02 は末尾に要件ごとの試験の上限の文（限度の表の定数）を持つ。在ることを確かめてから旗 off の文に戻す
        expect((request.rules ?? []).filter((text) => text.endsWith(T2_IDS_LIMIT_TEXT))).toHaveLength(1);
        return { ...request, rules: (request.rules ?? []).map((text) => { const at = idsRules.indexOf(text); return at < 0 ? text : (offRules[at] ?? text); }) };
      }
      if (request.schemaName === SEMANTIC_CHECK_SCHEMA_NAME) {
        // Issue #732：旗 ids の C3 の R-sc-02 は構造の検査の読み方の文を持つ。在ることを確かめてから旗 ids off の文に戻す
        expect(request.rules).toEqual(idsSemanticRules);
        return { ...request, rules: offSemanticRules };
      }
      if (request.schemaName === WRITE_V11A_SCHEMA_NAME) {
        // 手 4d（#666）：旗 ids の B1 は「要る検査の骨組み」の塊と R-w11-07 の旗 ids の文を持つ。塊が在ることを確かめてから元に戻す
        expect(REQUIRED_VALIDATIONS_BLOCK.test(request.input)).toBe(true);
        const restored = withoutRequiredValidations(request);
        const input = restored.input.replace(testsBlock, (_all, head: string, body: string, tail: string) => {
          const parsed = JSON.parse(body) as { readonly tests: readonly { readonly id: string }[] };
          // 書き直しの形が元と同じこと（塊の字下げ・欄の並びを変えない）を確かめてから除く
          expect(JSON.stringify(parsed, null, 2)).toBe(body);
          expect(parsed.tests.some((test) => isGeneratedTestId(test.id))).toBe(generated);
          return `${head}${JSON.stringify({ ...parsed, tests: parsed.tests.filter((test) => !isGeneratedTestId(test.id)) }, null, 2)}${tail}`;
        });
        // Issue #800：旗 ids on の B1 は台帳の検査の式の行の文を末尾に足す。比べる相手には無いので外す
        return { ...restored, rules: (restored.rules ?? []).filter((text) => text !== newRowB1), input };
      }
      // Issue #795：旗 ids on の B3' は塊「要件に結び付いた検査」と R-dc-03 の ids の文を持つ。どちらも元に戻して比べる
      if (request.schemaName === DECL_CHECK_SCHEMA_NAME) return withoutLinkedValidationsOn(request);
      return request;
    });
  };
  /**
   * 旗 ids の手 3d（Issue #624）の差をそろえる：構造の要件 R2 は旗 ids の T2 の要求の一覧・確かめ方・所属に無く、組の分類にも無い
   * （構造の検査はコードが作る）。両側の T2 のその 3 つの塊と B1 の「固定した試験」の分類から R2 を除き、`ledger` を渡した側
   * （旗 ids の走り）の T2 の schema を旗 ids off の schema（operation に structure・assertion は写像か null）に戻す。手 3i（#653）：
   * `ledger` を渡した側の T2 の要求から、所属の後ろの必要な試験の枠の塊を除く（旗 ids の走りだけの塊）
   */
  const withoutStructuralRequirement = (requests: readonly unknown[], ledger?: LedgerView): unknown[] => {
    const [, listName, , verificationName, ownershipName] = TEST_SPEC_DATA_NAMES;
    const [, , testsName] = WRITE_V11A_DATA_NAMES;
    const notR2 = (entry: { readonly id?: string; readonly requirementId?: string }) => (entry.requirementId ?? entry.id) !== "R2";
    const rewrite = (input: string, name: string, edit: (parsed: unknown) => unknown) =>
      input.replace(new RegExp(`(<data name="${name}">\\n)([\\s\\S]*?)(\\n</data>)`), (_all, head: string, body: string, tail: string) => {
        const parsed = JSON.parse(body) as unknown;
        expect(JSON.stringify(parsed, null, 2)).toBe(body);
        return `${head}${JSON.stringify(edit(parsed), null, 2)}${tail}`;
      });
    return requests.map((value) => {
      const request = value as LlmStructuredRequest;
      if (request.schemaName === TEST_SPEC_SCHEMA_NAME) {
        let input = rewrite(request.input, listName, (parsed) => {
          const list = parsed as { readonly requirements: readonly { readonly id: string }[] };
          return { ...list, requirements: list.requirements.filter(notR2) };
        });
        for (const name of [verificationName, ownershipName]) {
          input = rewrite(input, name, (parsed) => (parsed as readonly { readonly requirementId: string }[]).filter(notR2));
        }
        if (ledger !== undefined) {
          const framesBlock = new RegExp(`\\n<data name="${TEST_SPEC_FRAMES_DATA_NAME}">\\n[\\s\\S]*?\\n</data>`);
          expect(framesBlock.test(input)).toBe(true);
          input = input.replace(framesBlock, "");
          // #794：所属の後ろ・枠の前の時計の塊も旗 ids の走りだけの塊（ちょうど 1 つ在ることを確かめてから除く）
          const clockBlock = new RegExp(`\\n<data name="${TEST_SPEC_CLOCK_DATA_NAME}">\\n[\\s\\S]*?\\n</data>`, "g");
          expect(input.match(clockBlock)).toHaveLength(1);
          input = input.replace(clockBlock, "");
        }
        // 旗 ids の走りの規則のうち、場合の形に差し替えた欄の名前の文（R-tsp-07・09・11・12・13・14。#625）と、必要な試験の枠の
        // R-tsp-03（#653）は旗 ids off の文に戻す
        // （R-tsp-16 は台帳の差として名指しで照らし、`withoutIdsGenerated` が戻す）
        const idsDefinitions = ledger === undefined ? [] : testSpecRuleDefinitionsOf(ledger, true);
        const offDefinitions = ledger === undefined ? [] : testSpecRuleDefinitionsOf(ledger);
        const casesTexts = new Map(
          idsDefinitions.flatMap((definition, index) => {
            const off = offDefinitions[index];
            return (CASE_FORM_RULE_IDS.includes(definition.id) || FRAME_RULE_IDS.includes(definition.id)) && off !== undefined
              ? [[ruleTexts([definition])[0] ?? "", ruleTexts([off])[0] ?? ""] as const]
              : [];
          }),
        );
        const rules = (request.rules ?? []).map((text) => casesTexts.get(text) ?? text);
        return { ...request, input, ...(ledger === undefined ? {} : { rules, schema: JSON.parse(JSON.stringify(testSpecSchemaOf(ledger))) as unknown }) };
      }
      if (request.schemaName === WRITE_V11A_SCHEMA_NAME) {
        const input = rewrite(request.input, testsName, (parsed) => {
          // R2 の構造の検査は旗 ids の走りではコードが作る（組の末尾。`withoutIdsGenerated` が除く）。両側の R2 の試験と分類を除く
          const suite = parsed as {
            readonly tests: readonly { readonly target: { readonly requirementId: string } }[];
            readonly classifications?: readonly { readonly requirementId: string }[];
          };
          const tests = suite.tests.filter((test) => test.target.requirementId !== "R2");
          return suite.classifications === undefined
            ? { ...suite, tests }
            : { ...suite, tests, classifications: suite.classifications.filter(notR2) };
        });
        return { ...request, input };
      }
      return request;
    });
  };
  /**
   * 手 3e（#625）：旗 ids の走りの LLM の試験は場合から展開するので、試験 ID（case: と連番）と時計（定数）はコードが振る。B1 の
   * 「固定した試験」の塊の試験 ID と時計を両側から除いて比べる（ほかの欄は触らない）
   */
  const withoutTestIdClock = (requests: unknown): unknown[] =>
    (requests as readonly unknown[]).map(
      (request) =>
        JSON.parse(
          JSON.stringify(request)
            .replace(/\\"id\\": \\"[^\\]*\\",(\\n *)\\"target\\"/g, '\\"id\\": \\"-\\",$1\\"target\\"')
            .replace(/\\"clock\\": \\"[^\\]*\\"/g, '\\"clock\\": \\"-\\"'),
        ) as unknown,
    );
  const withoutTableStage = (diff: Readonly<Record<string, readonly string[]>>): Readonly<Record<string, readonly string[]>> =>
    Object.fromEntries(Object.entries(diff).filter(([name]) => name !== "name-table"));
  /** 旗 ids on の B3' で変わる規則の位置（R-dc-03）と、その名前で決めた差の場所（Issue #795） */
  const DECL_IDS_RULES = ruleTexts(declCheckStage.declCheckRuleDefinitionsOf(true));
  const DECL_OFF_RULES = ruleTexts(declCheckStage.declCheckRuleDefinitionsOf(false));
  const DECL_RULE_DIFF_INDEX = DECL_OFF_RULES.findIndex((text, index) => text !== DECL_IDS_RULES[index]);
  const DECL_RULE_DIFF_PATH = `$.rules[${DECL_RULE_DIFF_INDEX}]`;

  it("完走で 0：v1.1α の経路で流れ、表を組む段（ids on は C1・C2）の後の要求の差は台帳の enum-membership（#548）と empty-aggregate（#549）の行の分だけ（名指しの場所）。条件の記録の pipeline・prompt_version が v1.2、ほかの欄は v1.1a と同じ", async () => {
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const v1Spy = vi.spyOn(runModule, "runGeneration");
    const calls = [...v11aHead(), structured(v11aJudgments())];
    const v12 = await runV11aCli({ dir: `${directory}/v12-complete`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    const v11a = await runV11aCli({ dir: `${directory}/v12-complete-v11a`, calls });

    expect(v12.code).toBe(EXIT_OK);
    expect(v1Spy).not.toHaveBeenCalled();
    expect(v11aSpy).toHaveBeenCalledTimes(2);
    // 旗 ids が on の v1.2 は、C2 の枝を検査の種類ごとの欄にした識別子 v1.2-ids の封筒（Issue #682）
    expect(v12.makeClient.mock.calls[0]).toEqual([{ apiKey: "sk-FAKE", model: "gpt-6-luna", effort: "high", envelope: "v1.2-ids" }]);
    // 表を組む段：v1.2 は C1 の 3 束と C2、v1.1a は T1（Issue #593）
    expect(v12.recording.structured.slice(0, 4).map((request) => request.schemaName)).toEqual(["vocabulary-entities", "vocabulary-fields", "vocabulary-behaviors", "mapping"]);
    expect(v11a.recording.structured[0]?.schemaName).toBe("name-table");
    // 表を組む段の後の LLM への要求は、v1.2 の旗で台帳に登録した性質（enum-membership。Issue #548・empty-aggregate。Issue #549）の
    // 分を除けば v1.1a の走りとバイト列で同じ（ID と出典の欄をそろえたうえで）。差は名指しの場所（R-sc-02・R-tsp-02・R-tsp-16・
    // R-w11 の並び・schema の enum、表を載せるデータの計算の行の aggregate）だけで、空でない
    // ids on の C3・T2 の確かめ方は構造の検査の対象の欄を持つ（C3 は表の targets、T2 は checkTargets。Issue #594）。その欄だけを除いて比べる
    const targetsPattern = /,\\n *\\"(?:targets|checkTargets)\\": \[[^\]]*\]/g;
    const withoutCheckTargets = (requests: readonly unknown[]): unknown[] =>
      requests.map((request) => JSON.parse(JSON.stringify(request).replace(targetsPattern, "")) as unknown);
    const onWithTargets = laterRequests(v12.recording.structured);
    // 手 3d（Issue #624）から構造の要件は T2 の要求に無いので、検査の対象の欄を持つのは C3 だけ
    expect(JSON.stringify(onWithTargets[0]).match(targetsPattern) !== null).toBe(true);
    expect(JSON.stringify(onWithTargets[1]).match(targetsPattern)).toBeNull();
    const onRequests = withoutStructuralRequirement(withoutCheckTargets(onWithTargets), PROPERTY_LEDGER_VIEW);
    const offRequests = withoutStructuralRequirement(laterRequests(v11a.recording.structured));
    expect(onRequests).toHaveLength(offRequests.length);
    // 試験 ID と時計はコードが振る（#625）。両側から除いて差を見る
    const diffs = requestDiffsOf(withoutTestIdClock(onRequests), withoutTestIdClock(offRequests));
    const withInput = (paths: readonly string[]): readonly string[] => {
      const at = paths.findIndex((path) => path.startsWith("$.schema"));
      return at < 0 ? [...paths, "$.input"] : [...paths.slice(0, at), "$.input", ...paths.slice(at)];
    };
    const ledgerDiff = withoutTableStage(LEDGER_REQUEST_DIFF);
    for (const diff of diffs) {
      // T1''・T2・B1・B3' は名前の表（計算の行の aggregate）を載せるデータが違う。旗 ids on の B3' は R-dc-03 の ids の文
      // （名指しの位置）と、塊「要件に結び付いた検査」（入力の末尾）も違う（Issue #795）
      const expected = diff.schemaName === DECL_CHECK_SCHEMA_NAME ? withInput([DECL_RULE_DIFF_PATH]) : withInput(ledgerDiff[diff.schemaName] ?? []);
      expect(diff.paths, diff.schemaName).toEqual(expected);
    }
    expect(diffs.filter((diff) => diff.paths.length > 0).map((diff) => diff.schemaName)).toEqual([...Object.keys(ledgerDiff), "decl-check"]);
    // 旗 ids on の差（Issue #595）：T2 の R-tsp-16（$.rules[15]）が台帳の旗 ids の文になり、B1 の「固定した試験」（$.input）の末尾に
    // コードが作った試験が並ぶ。この 2 つだけを ids on 側から除いて（R-tsp-16 は旗 off の文に戻して）比べる
    expect(JSON.stringify(withoutTestIdClock(withoutLedgerAdditions(withoutIdsGenerated(onRequests))))).toBe(JSON.stringify(withoutTestIdClock(offRequests)));
    // #548 までの旗 on（台帳に empty-aggregate の行が無い）は、同じ応答で差が enum-membership の行の分だけ（今までの期待）
    const spy = vi.spyOn(ledgerModule, "ledgerViewOf").mockImplementation((flags) => (flags.ledger ? LEDGER_VIEW_2B : undefined));
    const v12Before = await runV11aCli({ dir: `${directory}/v12-complete-2b`, calls: [...v12Head(LEDGER_VIEW_2B), structured(v11aJudgments())], pipeline: "v1.2" });
    spy.mockRestore();
    // 旗 ids on の差（Issue #595）：#548 の台帳でも R-tsp-16 は旗 ids の文（既定値・選択肢の集合の文）。空の集計の行が無いので
    // 空の集計のコードの試験は作らない。手 3d（Issue #624）から構造の検査と画面の構造の確認はコードが作るので、B1 の塊の末尾にその
    // 試験が並ぶ（除いて比べる）。R-tsp-16 は旗 off の文に戻して比べる
    const beforeRequests = withoutIdsGenerated(
      withoutStructuralRequirement(withoutCheckTargets(laterRequests(v12Before.recording.structured)), LEDGER_VIEW_2B),
      LEDGER_VIEW_2B,
      true,
    );
    const beforeDiffs = requestDiffsOf(withoutTestIdClock(beforeRequests), withoutTestIdClock(offRequests));
    const enumDiff = withoutTableStage(ENUM_MEMBERSHIP_REQUEST_DIFF);
    for (const diff of beforeDiffs) expect(diff.paths, diff.schemaName).toEqual(enumDiff[diff.schemaName] ?? []);
    expect(beforeDiffs.filter((diff) => diff.paths.length > 0).map((diff) => diff.schemaName)).toEqual(Object.keys(enumDiff));
    expect(JSON.stringify(withoutTestIdClock(withoutEnumMembership(beforeRequests)))).toBe(JSON.stringify(withoutTestIdClock(offRequests)));
    // 要約は、C1 の束 3 の参照の照合の数（#548 の台帳には集計の種類が無いので集計元の参照を数えない）のほかは同じ
    const withoutReferences = (summary: Record<string, unknown>) =>
      JSON.parse(JSON.stringify(summary, (key, value: unknown) => (key === "references" ? undefined : value))) as unknown;
    expect(withoutReferences(v12Before.summary)).toEqual(withoutReferences(v12.summary));
    // #549 までの旗 on（台帳の when の列が未定義・non-requirement の行が無い。Issue #550）は、同じ応答で今の on との差が
    // when・non-requirement の行の分（R-sc-02・R-tsp-16）だけ
    const spy2C = vi.spyOn(ledgerModule, "ledgerViewOf").mockImplementation((flags) => (flags.ledger ? LEDGER_VIEW_2C : undefined));
    const v12Before2C = await runV11aCli({ dir: `${directory}/v12-complete-2c`, calls: [...v12Head(LEDGER_VIEW_2C), structured(v11aJudgments())], pipeline: "v1.2" });
    spy2C.mockRestore();
    const before2CRequests = withoutStructuralRequirement(withoutCheckTargets(laterRequests(v12Before2C.recording.structured)), LEDGER_VIEW_2C);
    const diffs2C = requestDiffsOf(onRequests, before2CRequests);
    // Issue #800：ids on の B1 は台帳の検査の式の行の文（R-w11-13）を末尾に持つ。ids off（run.test の #550）の期待は変えず、
    // ids on の比較にだけ差を足す
    const when2C = withoutTableStage({ ...WHEN_NON_REQUIREMENT_REQUEST_DIFF, [WRITE_V11A_SCHEMA_NAME]: ["$.rules"] });
    for (const diff of diffs2C) expect(diff.paths, diff.schemaName).toEqual(when2C[diff.schemaName] ?? []);
    expect(diffs2C.filter((diff) => diff.paths.length > 0).map((diff) => diff.schemaName)).toEqual(Object.keys(when2C));
    // Issue #800：ids on の要求から検査の式の行の文だけを外す（ほかの #595・#666・#795 の塊は 2C の走りにもあるので残す）
    const fullT2Rules = ruleTexts(testSpecRuleDefinitionsOf(ledgerModule.PROPERTY_LEDGER_VIEW_IDS, true));
    const noNewT2Rules = ruleTexts(testSpecRuleDefinitionsOf(PROPERTY_LEDGER_VIEW, true));
    const fullC3Rules = ruleTexts(semanticCheckRuleDefinitionsOf(ledgerModule.PROPERTY_LEDGER_VIEW_IDS, true));
    const noNewC3Rules = ruleTexts(semanticCheckRuleDefinitionsOf(PROPERTY_LEDGER_VIEW, true));
    const newRowB1Rule = ledgerModule.PROPERTY_LEDGER.find((row) => row.id === "validation-expression")?.rules.b1 ?? "";
    const stripValidationExpression = (requests: readonly unknown[]): unknown[] =>
      requests.map((value) => {
        const request = value as LlmStructuredRequest;
        if (request.schemaName === TEST_SPEC_SCHEMA_NAME) {
          return { ...request, rules: (request.rules ?? []).map((text) => { const at = fullT2Rules.indexOf(text); return at < 0 ? text : (noNewT2Rules[at] ?? text); }) };
        }
        if (request.schemaName === SEMANTIC_CHECK_SCHEMA_NAME) {
          return { ...request, rules: (request.rules ?? []).map((text) => { const at = fullC3Rules.indexOf(text); return at < 0 ? text : (noNewC3Rules[at] ?? text); }) };
        }
        if (request.schemaName === WRITE_V11A_SCHEMA_NAME) {
          return { ...request, rules: (request.rules ?? []).filter((text) => text !== newRowB1Rule) };
        }
        return request;
      });
    expect(JSON.stringify(withoutWhenAndNonRequirement(stripValidationExpression(onRequests)))).toBe(JSON.stringify(before2CRequests));
    expect(v12Before2C.code).toBe(v12.code);
    expect(v12Before2C.summary).toEqual(v12.summary);
    expect(v12Before2C.record.conditions).toEqual(v12.record.conditions);
    expect(v12.summary["verdict"]).toBe("full");
    expect(v12.summary["prompt_version"]).toBe(PROMPT_VERSION_V12);
    expect(v12.summary["prompt_version"]).toBe("v1.2");
    expect(v12.record.conditions["pipeline"]).toBe("v1.2");
    expect(v12.record.conditions["prompt_version"]).toBe("v1.2");
    const { pipeline: _pipeline, prompt_version: _v12Prompt, v12_flags: _flags, v12_call_limits: _limits, ...v12Rest } = v12.record.conditions;
    const { prompt_version: v11aPrompt, ...v11aRest } = v11a.record.conditions;
    expect(v11aPrompt).toBe("v1.1a");
    expect(v12Rest).toEqual(v11aRest);
    // 要約は prompt_version・v12_flags と、旗 v12.ids の門と枝の欄 v12_calls（Issue #592）のほかは v1.1a と同じ。門の数は
    // 生成 8（C1 3・C2 1・T1'' 1・T2 1・B1 1・B3' 1。Issue #593 で T1 の 1 が 4 になった）と判定 4
    const { prompt_version: _p1, v12_flags: _f1, v12_calls: v12Calls, ...summaryRest } = v12.summary;
    // 既存の鍵の値はそのまま。T2 の束の数・同時数・段全体の計を test_spec に足す（要件が 5 件以下なので束 1。Issue #626）
    expect(v12Calls).toEqual({
      real_attempts: { limit: 144, used: 12 },
      judge_branch: { limit: 80, used: 4 },
      // C3 の束の欄（Issue #735）：対象 4 件で束 1、形のやり直しの予算は要件 5 件で束 1（使わない）
      semantic_check: { rounds: [{ round: 1, bundles: 1 }], shape_retries: { limit: 1, used: 0, remaining: 1, by: [] } },
      test_spec: { bundles: 1, concurrency: 1, total: t2TotalOf(v12.summary) },
    });
    expect(v11a.summary).not.toHaveProperty("v12_calls");
    const { prompt_version: _p2, ...v11aSummaryRest } = v11a.summary;
    // 表を組む段が C1・C2（4 要求）になった分だけ、呼び出しの数で決まる欄（費用・予算の残り・段の記録・トークンの計）が違う。
    // 段の記録は表を組む段を除けば同じ（Issue #593）
    const callDependent = ["budget_remaining_usd", "provider_cost_usd", "stages", "usage"];
    const differing = Object.keys(v11aSummaryRest).filter((key) => JSON.stringify(summaryRest[key]) !== JSON.stringify(v11aSummaryRest[key]));
    expect(differing.filter((key) => !callDependent.includes(key))).toEqual([]);
    expect(Object.keys(summaryRest).sort()).toEqual(Object.keys(v11aSummaryRest).sort());
    const laterStages = (summary: Record<string, unknown>) =>
      (summary["stages"] as readonly { readonly stage: string }[]).filter((record) => !["name-table", "vocabulary", "mapping"].includes(record.stage));
    expect(laterStages(summaryRest)).toEqual(laterStages(v11aSummaryRest));
  });

  it("旗の組の契約：export した V12_PIPELINE_FLAGS＝入口が渡した実効の旗＝要約の v12_flags＝条件の記録の v12_flags", async () => {
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const run = await runV11aCli({ dir: `${directory}/v12-flags`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    const passed = v11aSpy.mock.calls[0]?.[0];
    expect(passed?.flags).toEqual(factory.fromPublicV12Flags(factory.V12_PIPELINE_FLAGS));
    expect(passed?.flags).toEqual({ ledger: true, searchRepair: true, ids: true });
    expect(passed?.recordV12Flags).toBe(true);
    expect(run.summary["v12_flags"]).toEqual(factory.V12_PIPELINE_FLAGS);
    expect(run.record.conditions["v12_flags"]).toEqual(factory.V12_PIPELINE_FLAGS);
    expect(run.summary["v12_flags"]).toEqual(factory.toPublicV12Flags(factory.resolveV12Flags(passed?.flags)));
    expect(factory.V12_PIPELINE_FLAGS).toEqual({ ledger: true, "search-repair": true, ids: true });
    // 要約・条件の記録の旗の組は公開の鍵で ledger と search-repair（Issue #551）と ids（Issue #592）が on
    expect(run.summary["v12_flags"]).toEqual({ ledger: true, "search-repair": true, ids: true });
    expect(run.record.conditions["v12_flags"]).toEqual({ ledger: true, "search-repair": true, ids: true });
  });

  it("ids on の v1.2 の走りの条件の記録の v12_call_limits の 3 つの値は V12_CALL_LIMITS の値と欄ごとに等しい（Issue #616）", async () => {
    const run = await runV11aCli({ dir: `${directory}/v12-call-limits`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    const limits = run.record.conditions["v12_call_limits"] as Record<string, unknown>;
    expect(Object.keys(limits).sort()).toEqual(["judge_branch", "logical_calls", "real_attempts"]);
    expect(limits["logical_calls"]).toBe(V12_CALL_LIMITS.logicalCalls);
    expect(limits["real_attempts"]).toBe(V12_CALL_LIMITS.realAttempts);
    expect(limits["judge_branch"]).toBe(V12_CALL_LIMITS.judgeBranch);
    // 要約の v12_calls の門と枝の値は変えない（T2 の束の欄 test_spec を足すだけ。Issue #626）
    expect(run.summary["v12_calls"]).toEqual({
      real_attempts: { limit: 144, used: 12 },
      judge_branch: { limit: 80, used: 4 },
      // C3 の束の欄（Issue #735）：対象 4 件で束 1、形のやり直しの予算は要件 5 件で束 1（使わない）
      semantic_check: { rounds: [{ round: 1, bundles: 1 }], shape_retries: { limit: 1, used: 0, remaining: 1, by: [] } },
      test_spec: { bundles: 1, concurrency: 1, total: t2TotalOf(run.summary) },
    });
  });

  it("表を組む段（ids on は C1）で止まる走りでも要約と条件の記録に v12_flags がある（終了コード 1・納品物無し）", async () => {
    const broken = { entities: [{ name: "1member", role: "名前の規則に合わない行" }] };
    const run = await runV11aCli({
      dir: `${directory}/v12-early-stop`,
      calls: [structured(broken), structured(broken)],
      pipeline: "v1.2",
    });
    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(run.written).not.toContain(BUNDLE_MANIFEST_FILE);
    expect(run.summary["stop_reason"]).toBe("unmet");
    expect(run.summary["prompt_version"]).toBe("v1.2");
    expect(run.summary["v12_flags"]).toEqual(factory.V12_PIPELINE_FLAGS);
    expect(run.record.conditions["v12_flags"]).toEqual(factory.V12_PIPELINE_FLAGS);
  });

  it("--pipeline v1.1a の走りの要約・条件の記録に v12_flags・pipeline が無く、旗を渡さない", async () => {
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const run = await runV11aCli({ dir: `${directory}/v11a-no-flags`, calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(run.summary).not.toHaveProperty("v12_flags");
    expect(run.summary).not.toHaveProperty("v12_calls");
    expect(run.record.conditions).not.toHaveProperty("v12_flags");
    expect(run.record.conditions).not.toHaveProperty("v12_call_limits");
    expect(run.record.conditions).not.toHaveProperty("pipeline");
    expect(v11aSpy.mock.calls[0]?.[0]).not.toHaveProperty("flags");
    expect(v11aSpy.mock.calls[0]?.[0]).not.toHaveProperty("recordV12Flags");
  });

  it("段の旗は v1.2 とも組める（Issue #637 で開いた）。v1 の経路・経路の旗が無いときは今までどおり stage-range:pipeline", () => {
    const v12 = parseCliArguments(["--", "request.txt", "--out", "out", "--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-end", "test-spec"]);
    expect("error" in v12 ? v12.error : v12.stageRange).toEqual({ start: "name-table", end: "test-spec" });
    expect(
      parseCliArguments(["--", "request.txt", "--out", "out", "--pipeline", "v1", "--plan-file", "plan.json", "--stage-end", "test-spec"]),
    ).toEqual({ error: "stage-range:pipeline（段の旗は --pipeline v1.1a か v1.2 と --plan-file と一緒に指定してください）" });
  });
});

describe("v1.2 の一気通貫の走りの checkpoint（`--pipeline v1.2 --plan-file`。Issue #636）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Build だけの記録の checkpoints の宣言 */
  type Declared = readonly { readonly boundary: string; readonly path: string; readonly output_digest: string }[];
  const declaredOf = (record: unknown): Declared => (record as { readonly checkpoints: Declared }).checkpoints;
  const CHECKPOINT_NAMES = [stageCheckpointFile("t1-t2"), stageCheckpointFile("t2-b1")];
  /** T2 の検査に 2 回落ちる応答（分類も場合も無い） */
  const badT2 = (): RecordedCall => structured(casesResponseOf({ classifications: [], tests: [] }));

  it("完走：段の走りと同じ名前の checkpoint が 2 つ `--out` の直下にあり、記録の checkpoints が 2 件で出力ダイジェストが中身から計算し直した値と一致する。manifest には載らない", async () => {
    const dir = `${directory}/v12-checkpoints`;
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const run = await runV11aCli({ dir, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    expect(v11aSpy.mock.calls[0]?.[0].collectBoundaries).toBe(true);
    const declared = declaredOf(run.record);
    expect(declared.map((entry) => entry.boundary)).toEqual(["t1-t2", "t2-b1"]);
    expect(declared.map((entry) => entry.path)).toEqual(CHECKPOINT_NAMES);
    for (const entry of declared) {
      const checkpoint = JSON.parse(await fs.readFile(`${dir}/${entry.path}`, "utf8")) as Record<string, unknown>;
      expect(entry.output_digest).toBe(await stageOutputDigest(checkpoint));
      expect(checkpoint["boundary"]).toBe(entry.boundary);
      // v1.2 の走りの checkpoint の版は、台帳の指紋・実効の旗の組・呼び出しの上限を足した 7 欄（Issue #637 で 4 欄から広げた）に、
      // 境界ごとの上流の台帳の部分の指紋（t1-t2 は部分の指紋、t2-b1 は null）を足した 8 欄（Issue #713 で 7 欄から広げた）
      expect(checkpoint["versions"]).toEqual({
        vocabulary: VOCABULARY_VERSION,
        contract: CONTRACT_VERSION,
        prompt: "v1.2",
        factory: "0.0.0",
        ledger: await ledgerModule.propertyLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS),
        ledger_upstream: entry.boundary === "t1-t2" ? await ledgerModule.upstreamLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS) : null,
        flags: factory.V12_PIPELINE_FLAGS,
        call_limits: { logical_calls: V12_CALL_LIMITS.logicalCalls, real_attempts: V12_CALL_LIMITS.realAttempts, judge_branch: V12_CALL_LIMITS.judgeBranch },
        // 旗 ids の走りは段へ渡した文書の中身の指紋を末尾に足す 9 欄（Issue #875 で 8 欄から広げた）
        documents: await factory.documentsVersionOf(FIXTURE_DOCUMENTS),
      });
      expect(Object.keys(checkpoint["versions"] as object).at(-1)).toBe("documents");
    }
    // checkpoint は納品物の後・Build だけの記録の前に書き、manifest の files には載らない
    expect(run.written.slice(-3)).toEqual([...CHECKPOINT_NAMES, BUILD_CLI_RECORD_FILE]);
    expect(run.written).toContain(BUNDLE_MANIFEST_FILE);
    expect(await fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).not.toContain("stage-checkpoint");
    // Build だけの記録の既存の欄は今のまま（checkpoints を末尾に足すだけ）
    expect(Object.keys(run.record)).toEqual(["schema_version", "conditions", "plan_sha256", "source_sha256", "return_to_plan", "checkpoints"]);
  });

  it("(R1) 一気通貫・段の走りの checkpoint の ledger・ledger_upstream が公開の関数に V12_PIPELINE_FLAGS を渡した値と等しく、off の走りは off の指紋のまま（直す前の挙動として、旗なしの呼び出しの値は ids の値と違う）", async () => {
    const ids = await ledgerModule.ledgerVersionsOf(factory.V12_PIPELINE_FLAGS);
    const off = { ledger: await ledgerModule.propertyLedgerSha256(), ledgerUpstream: await ledgerModule.upstreamLedgerSha256() };
    // 直す前の挙動を残す：旗なし（off）の呼び出しの値は ids の checkpoint の値と違う
    expect(off.ledger).not.toBe(ids.ledger);
    expect(off.ledgerUpstream).not.toBe(ids.ledgerUpstream);
    // 一気通貫の checkpoint（t1-t2・t2-b1）
    const whole = await runV11aCli({ dir: `${directory}/v12-r1-whole`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    expect(whole.code).toBe(EXIT_OK);
    for (const boundary of ["t1-t2", "t2-b1"] as const) {
      const checkpoint = JSON.parse(await fs.readFile(`${directory}/v12-r1-whole/${stageCheckpointFile(boundary)}`, "utf8")) as Record<string, any>;
      expect(checkpoint["versions"]["ledger"], boundary).toBe(ids.ledger);
      expect(checkpoint["versions"]["ledger_upstream"], boundary).toBe(boundary === "t1-t2" ? ids.ledgerUpstream : null);
    }
    // 段の走りの checkpoint（t1-t2）
    const stage = await runStageCli({ dir: `${directory}/v12-r1-stage`, args: ["--stage-end", "semantic-check"], calls: v12Head().slice(0, 5), pipeline: "v1.2" });
    expect(stage.code).toBe(EXIT_OK);
    const stageCheckpoint = JSON.parse(await fs.readFile(`${directory}/v12-r1-stage/${stageCheckpointFile("t1-t2")}`, "utf8")) as Record<string, any>;
    expect(stageCheckpoint["versions"]["ledger"]).toBe(ids.ledger);
    expect(stageCheckpoint["versions"]["ledger_upstream"]).toBe(ids.ledgerUpstream);
    // off の走り（旗 ids が off）は off の指紋のまま
    vi.spyOn(ledgerModule, "fromPublicV12Flags").mockImplementation(() => ({ ledger: true, searchRepair: true, ids: false }));
    const offStage = await runStageCli({ dir: `${directory}/v12-r1-off`, args: ["--stage-end", "semantic-check"], calls: [structured(v11aT1(true)), structured(v11aJudgments())], pipeline: "v1.2" });
    expect(offStage.code).toBe(EXIT_OK);
    const offCheckpoint = JSON.parse(await fs.readFile(`${directory}/v12-r1-off/${stageCheckpointFile("t1-t2")}`, "utf8")) as Record<string, any>;
    expect(offCheckpoint["versions"]["ledger"]).toBe(off.ledger);
    expect(offCheckpoint["versions"]["ledger_upstream"]).toBe(off.ledgerUpstream);
  });

  it("段の入力の照合は Build だけの記録と checkpoint の組で ok を返し、壊した組は今までの符号で断る", async () => {
    const dir = `${directory}/v12-checkpoints-verify`;
    await runV11aCli({ dir, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    const envelope = await v11aEnvelope();
    const recordText = await fs.readFile(`${dir}/${BUILD_CLI_RECORD_FILE}`, "utf8");
    const verify = (start: "test-spec" | "write", checkpointText: string, record = recordText) =>
      verifyStageInput({
        start,
        checkpointText,
        checkpointFile: stageCheckpointFile(start === "write" ? "t2-b1" : "t1-t2"),
        recordText: record,
        plan: envelope["plan"] as ConfirmedPlan,
        planSha256: envelope["plan_sha256"] as string,
        sourceSha256: envelope["source_sha256"] as string,
        vocabularyVersion: VOCABULARY_VERSION,
        contractVersion: CONTRACT_VERSION,
      });
    const t1t2 = await fs.readFile(`${dir}/${stageCheckpointFile("t1-t2")}`, "utf8");
    const t2b1 = await fs.readFile(`${dir}/${stageCheckpointFile("t2-b1")}`, "utf8");
    expect(await verify("test-spec", t1t2)).toMatchObject({ ok: true });
    const fromB1 = await verify("write", t2b1);
    expect(fromB1).toMatchObject({ ok: true });
    // 壊した組：中身を 1 バイト変える → digest、記録の形の版を変える → version、別の境界 → boundary
    const edited = JSON.parse(t2b1) as Record<string, any>;
    edited["test_spec"]["suite_sha256"] = flip(edited["test_spec"]["suite_sha256"] as string);
    expect(await verify("write", `${JSON.stringify(edited, null, 2)}\n`)).toEqual({ ok: false, code: "stage-input:digest" });
    const otherSchema = JSON.stringify({ ...(JSON.parse(recordText) as Record<string, unknown>), schema_version: PLAN_ONLY_RESULT_SCHEMA });
    expect(await verify("write", t2b1, otherSchema)).toEqual({ ok: false, code: "stage-input:version" });
    expect(await verify("write", t1t2)).toEqual({ ok: false, code: "stage-input:boundary" });
    // 入口：段の走りの記録が無い `--out` の checkpoint を渡すと、Build だけの記録を前の走りの記録として読み、照合を通って流れる
    const resumed = await runStageCli({
      dir: `${directory}/v12-checkpoints-resume`,
      args: ["--stage-start", "write", "--stage-end", "judge", "--stage-input", `${dir}/${stageCheckpointFile("t2-b1")}`],
      calls: [structured({ declaration: V11A_YAML }), structured(v11aJudgments())],
    });
    expect(resumed.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(resumed.makeClient).toHaveBeenCalledTimes(1);
    expect(resumed.code).not.toBe(EXIT_STAGE_INPUT);
  });

  it("Issue #806：C2 を呼ばない境界（t1-t2）からの再開でも、書く checkpoint の版は新しい全体の指紋を持つ（上流は t2-b1 で null）", async () => {
    const source = `${directory}/v12-resume-v2-source`;
    await runV11aCli({ dir: source, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    const dir = `${directory}/v12-resume-v2-resume`;
    const resumed = await runStageCli({
      dir,
      args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${source}/${stageCheckpointFile("t1-t2")}`],
      calls: [structured(v11aRenamed(v12TestSpec()))],
      pipeline: "v1.2",
    });
    expect(resumed.code).toBe(EXIT_OK);
    expect(resumed.written).toContain(stageCheckpointFile("t2-b1"));
    const checkpoint = JSON.parse(await fs.readFile(`${dir}/${stageCheckpointFile("t2-b1")}`, "utf8")) as Record<string, any>;
    expect(checkpoint["versions"]["ledger"]).toBe(await ledgerModule.propertyLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS));
    expect(checkpoint["versions"]["ledger_upstream"]).toBeNull();
  });

  it("表を組む段（C1）で止まった走りは checkpoint 0 件で、記録の checkpoints が空", async () => {
    const dir = `${directory}/v12-checkpoints-c1`;
    const broken = { entities: [{ name: "1member", role: "名前の規則に合わない行" }] };
    const run = await runV11aCli({ dir, calls: [structured(broken), structured(broken)], pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(declaredOf(run.record)).toEqual([]);
    expect(run.written.filter((path) => path.startsWith("stage-checkpoint-"))).toEqual([]);
  });

  it("T2 で止まった走りは T1''／T2 の checkpoint だけを書き、記録もその 1 件", async () => {
    const dir = `${directory}/v12-checkpoints-t2`;
    const run = await runV11aCli({ dir, calls: [...v12Head().slice(0, 5), badT2(), badT2()], pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(run.summary["stop_reason"]).toBeDefined();
    expect((run.summary["stages"] as readonly { readonly stage: string }[]).at(-1)?.stage).toBe("test-spec");
    const declared = declaredOf(run.record);
    expect(declared.map((entry) => entry.boundary)).toEqual(["t1-t2"]);
    expect(run.written.filter((path) => path.startsWith("stage-checkpoint-"))).toEqual([stageCheckpointFile("t1-t2")]);
    const checkpoint = JSON.parse(await fs.readFile(`${dir}/${stageCheckpointFile("t1-t2")}`, "utf8")) as unknown;
    expect(declared[0]?.output_digest).toBe(await stageOutputDigest(checkpoint));
  });

  /** 旗 v12.ids だけ off にした v1.2 の走り（入口の旗の組は全部 on なので、実効の旗の組を差し替える） */
  const runV12IdsOff = async (dir: string) => {
    vi.spyOn(ledgerModule, "fromPublicV12Flags").mockImplementation(() => ({ ledger: true, searchRepair: true, ids: false }));
    const calls = [structured(v11aT1(true)), structured(v11aJudgments()), structured(v11aTestSpec()), structured({ declaration: V11A_YAML }), structured(v11aJudgments())];
    return runV11aCli({ dir, calls, pipeline: "v1.2" });
  };
  const BUILD_RECORD_KEYS = ["schema_version", "conditions", "plan_sha256", "source_sha256", "return_to_plan"];

  it("--pipeline v1.2 の走りだけ、形の誤りの種類を数える印を実行口へ渡す（v1.1a は渡さない。Issue #783）", async () => {
    const genSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    await runV11aCli({ dir: `${directory}/v12-record-malformed`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    expect(genSpy.mock.calls[0]?.[0]?.recordMalformedKinds).toBe(true);
    await runV11aCli({ dir: `${directory}/v11a-record-malformed`, calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(genSpy.mock.calls[1]?.[0]).not.toHaveProperty("recordMalformedKinds");
  });

  it("ids off の v1.2 の走りは境界の材料を集めさせず、checkpoint を書かず、Build だけの記録に checkpoints が無い（直す前と同じ欄・同じファイル）", async () => {
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const run = await runV12IdsOff(`${directory}/v12-ids-off-no-checkpoints`);
    expect(run.code).toBe(EXIT_OK);
    const passed = v11aSpy.mock.calls[0]?.[0];
    expect(passed?.flags).toEqual({ ledger: true, searchRepair: true, ids: false });
    expect(passed?.recordV12Flags).toBe(true);
    expect(passed).not.toHaveProperty("collectBoundaries");
    expect(run.summary["v12_flags"]).toEqual({ ledger: true, "search-repair": true, ids: false });
    expect(Object.keys(run.record)).toEqual(BUILD_RECORD_KEYS);
    expect(run.written.filter((path) => path.startsWith("stage-checkpoint-"))).toEqual([]);
    expect(run.written.at(-1)).toBe(BUILD_CLI_RECORD_FILE);
  });

  it("--stage-input の符号：v1.1a・ids off の v1.2・境界に届かなかった v1.2 の出力の場所は直す前と同じ unreadable、変わるのは ids on の v1.2 が checkpoint を書いた場所だけ", async () => {
    const v11aDir = `${directory}/stage-input-from-v11a`;
    await runV11aCli({ dir: v11aDir, calls: [...v11aHead(), structured(v11aJudgments())] });
    const idsOffDir = `${directory}/stage-input-from-v12-ids-off`;
    await runV12IdsOff(idsOffDir);
    vi.restoreAllMocks();
    const c1Dir = `${directory}/stage-input-from-v12-c1`;
    const broken = { entities: [{ name: "1member", role: "名前の規則に合わない行" }] };
    await runV11aCli({ dir: c1Dir, calls: [structured(broken), structured(broken)], pipeline: "v1.2" });
    const idsOnDir = `${directory}/stage-input-from-v12-ids-on`;
    await runV11aCli({ dir: idsOnDir, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });

    const resume = async (name: string, start: "test-spec" | "write", input: string) => {
      const run = await runStageCli({ dir: `${directory}/stage-input-out-${name}`, args: ["--stage-start", start, "--stage-input", input], calls: [] });
      expect(run.makeClient, name).not.toHaveBeenCalled();
      expect(run.written, name).toEqual([]);
      return { code: run.code, errors: run.errors };
    };
    const unreadable = { code: EXIT_STAGE_INPUT, errors: ["stage-input:unreadable"] };
    // 直す前と同じ：前の走りの記録（stage-run.json）が無い場所は、何を渡しても unreadable
    for (const [label, dir] of [["v11a", v11aDir], ["ids-off", idsOffDir]] as const) {
      expect(await resume(`${label}-t2b1`, "write", `${dir}/${stageCheckpointFile("t2-b1")}`), label).toEqual(unreadable);
      expect(await resume(`${label}-t1t2`, "test-spec", `${dir}/${stageCheckpointFile("t1-t2")}`), label).toEqual(unreadable);
      expect(await resume(`${label}-manifest`, "write", `${dir}/${BUNDLE_MANIFEST_FILE}`), label).toEqual(unreadable);
      expect(await resume(`${label}-record`, "write", `${dir}/${BUILD_CLI_RECORD_FILE}`), label).toEqual(unreadable);
    }
    // 境界に届かなかった ids on の v1.2（checkpoints が空）も同じ
    expect(declaredOf(JSON.parse(await fs.readFile(`${c1Dir}/${BUILD_CLI_RECORD_FILE}`, "utf8")))).toEqual([]);
    expect(await resume("c1-record", "write", `${c1Dir}/${BUILD_CLI_RECORD_FILE}`)).toEqual(unreadable);
    // 変わるのは ids on の v1.2 が checkpoint を書いた場所だけ：Build だけの記録を前の走りの記録として読み、境界で照合する
    expect(await resume("ids-on-record", "write", `${idsOnDir}/${BUILD_CLI_RECORD_FILE}`)).toEqual({ code: EXIT_STAGE_INPUT, errors: ["stage-input:boundary"] });
    expect(await resume("ids-on-t1t2-as-b1", "write", `${idsOnDir}/${stageCheckpointFile("t1-t2")}`)).toEqual({ code: EXIT_STAGE_INPUT, errors: ["stage-input:boundary"] });
  });

  it("--pipeline v1.1a の走りは境界の材料を集めさせず、checkpoint を書かず、記録に checkpoints が無い", async () => {
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const run = await runV11aCli({ dir: `${directory}/v11a-no-checkpoints`, calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(run.code).toBe(EXIT_OK);
    expect(v11aSpy.mock.calls[0]?.[0]).not.toHaveProperty("collectBoundaries");
    expect(run.record).not.toHaveProperty("checkpoints");
    expect(run.written.filter((path) => path.startsWith("stage-checkpoint-"))).toEqual([]);
  });

  it("(3) 一気通貫と段の走りの ids の B1 の要求に、検査の式の行の新しい文があり、旧の文（名前と同じ名前の検査）が無い（Issue #816 の R3）", async () => {
    const OLD_B1 =
      "固定した試験のうち observes が validation-expression の試験は、対象の項目（field）の行ごとに、その項目の名前と同じ名前の検査を要求する（同じ entity の別の項目は別の検査の名前になる）。";
    const NEW_B1 = ledgerModule.PROPERTY_LEDGER.find((row) => row.id === "validation-expression")?.rules.b1 ?? "";
    const writeRulesOf = (requests: readonly unknown[]): readonly string[] => {
      const request = requests.find((value) => (value as { schemaName?: string }).schemaName === WRITE_V11A_SCHEMA_NAME) as
        | { readonly rules?: readonly string[] }
        | undefined;
      if (request === undefined) throw new Error("前提が壊れた：B1 の要求が無い");
      return request.rules ?? [];
    };
    // 一気通貫
    const whole = await runV11aCli({ dir: `${directory}/v12-b1-r3-whole`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    expect(whole.code).toBe(EXIT_OK);
    const wholeRules = writeRulesOf(whole.recording.structured);
    // 段の走り（一気通貫の t2-b1 から B1 を流す）
    const stage = await runStageCli({
      dir: `${directory}/v12-b1-r3-stage`,
      args: ["--stage-start", "write", "--stage-input", `${directory}/v12-b1-r3-whole/${stageCheckpointFile("t2-b1")}`],
      calls: [structured({ declaration: V11A_YAML }), structured(v11aJudgments())],
      pipeline: "v1.2",
    });
    expect(stage.code).toBe(EXIT_OK);
    const stageRules = writeRulesOf(stage.structuredRequests);
    for (const [name, rules] of [
      ["一気通貫", wholeRules],
      ["段の走り", stageRules],
    ] as const) {
      expect(rules, name).toContain(NEW_B1);
      expect(rules.some((text) => text.includes("名前と同じ名前の検査")), name).toBe(false);
      expect(rules, name).not.toContain(OLD_B1);
      expect(rules, name).toContain(WRITE_V11A_IDS_R07_DEFINITION.text);
    }
  });
});

describe("v1.2 の段の走り（`--pipeline v1.2 --plan-file` の段の旗。Issue #637）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type StageRow = { readonly stage: string };
  const stagesOf = (record: Record<string, unknown>): readonly string[] => (record["stages"] as readonly StageRow[]).map((row) => row.stage);
  const CALL_LIMITS = {
    logical_calls: V12_CALL_LIMITS.logicalCalls,
    real_attempts: V12_CALL_LIMITS.realAttempts,
    judge_branch: V12_CALL_LIMITS.judgeBranch,
  };
  const readJson = async (path: string): Promise<Record<string, any>> => JSON.parse(await fs.readFile(path, "utf8")) as Record<string, any>;
  /** 区間 0（C1 語彙 → C2 写像 → C3 意味の点検）の偽物の応答 */
  const segment0 = (): RecordedCall[] => v12Head().slice(0, 5);
  /** C2 が 2 回とも形で断られる応答（C1 の 3 束は通る） */
  const c2Broken = (): RecordedCall[] => {
    const outputs = idsResponseList(idsResponsesOf(V11A_LIST, V11A_TABLE_IDS, ledgerModule.PROPERTY_LEDGER_VIEW_IDS));
    const mapping = outputs[3] as { readonly requirements: readonly unknown[] };
    return [...outputs.slice(0, 3).map((output) => structured(output)), structured({ requirements: mapping.requirements.slice(1) }), structured({ requirements: mapping.requirements.slice(0, -1) })];
  };

  it("形の誤りの種類を数える印を実行口へ渡す（Issue #783。v1.2 の段の走りだけ）", async () => {
    const stageSpy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
    await runStageCli({ dir: `${directory}/v12-stage-record-malformed`, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    expect(stageSpy.mock.calls[0]?.[0]?.recordMalformedKinds).toBe(true);
    await runStageCli({ dir: `${directory}/v11a-stage-record-malformed`, args: ["--stage-end", "judge"], calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(stageSpy.mock.calls[1]?.[0]).not.toHaveProperty("recordMalformedKinds");
  });

  it("区間 0：段の履歴が vocabulary・mapping・semantic-check だけで、checkpoint t1-t2 の版に ledger・flags・call_limits がある。記録の条件に pipeline・v12_flags・v12_call_limits、記録に v12_calls があり、範囲が T2 を含まないので test_spec は無い", async () => {
    const dir = `${directory}/v12-stage-segment0`;
    const run = await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    // 一気通貫の v1.2 と同じ封筒を選ぶ
    expect(run.makeClient.mock.calls).toEqual([[{ apiKey: "sk-FAKE", model: "gpt-6-luna", effort: "high", envelope: "v1.2-ids" }]]);
    expect(run.written).toEqual([stageCheckpointFile("t1-t2"), STAGE_RUN_RECORD_FILE, DIAGNOSTICS_TABLE_ROUNDS_FILE, STOP_DIAGNOSTICS_FILE]);
    const record = await stageRecordOf(dir);
    expect(new Set(stagesOf(record))).toEqual(new Set(["vocabulary", "mapping", "semantic-check"]));
    expect(record["range"]).toEqual({ start: "name-table", end: "semantic-check" });
    expect(record["stage_pass"]).toBe(true);
    const checkpoint = await readJson(`${dir}/${stageCheckpointFile("t1-t2")}`);
    // 境界 t1-t2 の版は上流の台帳の部分の指紋も持つ（Issue #713 で足した欄）
    expect(checkpoint["versions"]).toEqual({
      vocabulary: VOCABULARY_VERSION,
      contract: CONTRACT_VERSION,
      prompt: "v1.2",
      factory: "0.0.0",
      ledger: await ledgerModule.propertyLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS),
      ledger_upstream: await ledgerModule.upstreamLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS),
      flags: factory.V12_PIPELINE_FLAGS,
      call_limits: CALL_LIMITS,
      // 旗 ids の段の走りは段へ渡した文書の中身の指紋も持つ（Issue #875 で足した欄）
      documents: await factory.documentsVersionOf(FIXTURE_DOCUMENTS),
    });
    const conditions = record["conditions"] as Record<string, unknown>;
    expect(conditions["prompt_version"]).toBe("v1.2");
    expect(conditions["pipeline"]).toBe("v1.2");
    expect(conditions["v12_flags"]).toEqual(factory.V12_PIPELINE_FLAGS);
    expect(conditions["v12_call_limits"]).toEqual(CALL_LIMITS);
    // 既存の欄の並びは今のまま（v1.2 の欄を末尾に足すだけ）
    // 末尾は既存の v12 の 2 欄と、Issue #748 で足した実試行の行・段全体の span
    expect(Object.keys(record).slice(-4)).toEqual(["exit_code", "v12_calls", "requests", "stage_spans"]);
    // 門は生成 5 回（C1 の 3 束・C2・C3）と判定の枝（J4）を 1 つの数で数える
    const calls = record["v12_calls"] as { real_attempts: { limit: number; used: number }; judge_branch: { limit: number; used: number } };
    expect(calls.real_attempts.limit).toBe(V12_CALL_LIMITS.realAttempts);
    expect(calls.judge_branch.limit).toBe(V12_CALL_LIMITS.judgeBranch);
    expect(calls.judge_branch.used).toBeGreaterThan(0);
    expect(calls.real_attempts.used).toBe(5 + calls.judge_branch.used);
    expect(record).not.toHaveProperty("test_spec");
  });

  it("別名 vocabulary と正本の名前 name-table で、範囲・記録・checkpoint がバイト列で同じ（v1.1a は別名を受けない）", async () => {
    const alias = `${directory}/v12-stage-alias`;
    const canonical = `${directory}/v12-stage-canonical`;
    await runStageCli({ dir: alias, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    await runStageCli({ dir: canonical, args: ["--stage-start", "name-table", "--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    for (const name of [STAGE_RUN_RECORD_FILE, stageCheckpointFile("t1-t2")]) {
      expect(await fs.readFile(`${alias}/${name}`, "utf8"), name).toBe(await fs.readFile(`${canonical}/${name}`, "utf8"));
    }
    const base = ["--", "request.txt", "--out", "out", "--plan-file", "plan.json", "--stage-start", "vocabulary"];
    const parsed = parseCliArguments([...base, "--pipeline", "v1.2"]);
    expect("error" in parsed ? parsed.error : parsed.stageRange).toEqual({ start: "name-table", end: "judge" });
    expect(parseCliArguments([...base, "--pipeline", "v1.1a"])).toMatchObject({ error: expect.stringMatching(/^stage-range:unknown（/u) });
  });

  it("区間 1・2 を v1.2 の checkpoint から入れる：区間 0 の t1-t2 で T2 だけ、その t2-b1 で B1〜⑦ を流す", async () => {
    const calls = [...v12Head(), structured(v11aJudgments())];
    const first = `${directory}/v12-stage-chain-a`;
    await runStageCli({ dir: first, args: ["--stage-end", "semantic-check"], calls: calls.slice(0, 5), pipeline: "v1.2" });
    const second = `${directory}/v12-stage-chain-b`;
    const t2 = await runStageCli({
      dir: second,
      args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${first}/${stageCheckpointFile("t1-t2")}`],
      calls: calls.slice(5, 6),
      pipeline: "v1.2",
    });
    expect(t2.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(t2.code).toBe(EXIT_OK);
    const t2Record = await stageRecordOf(second);
    expect(new Set(stagesOf(t2Record))).toEqual(new Set(["test-spec"]));
    expect(t2Record["input"]).toMatchObject({ checkpoint: stageCheckpointFile("t1-t2"), boundary: "t1-t2" });
    const third = `${directory}/v12-stage-chain-c`;
    const b = await runStageCli({
      dir: third,
      args: ["--stage-start", "write", "--stage-input", `${second}/${stageCheckpointFile("t2-b1")}`],
      calls: calls.slice(6),
      pipeline: "v1.2",
    });
    expect(b.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(b.code).toBe(EXIT_OK);
    const bRecord = await stageRecordOf(third);
    expect(bRecord["stage_judge_verdict"]).toBe("full");
    // 範囲が T2 を含まない走りは test_spec を持たない
    expect(bRecord).not.toHaveProperty("test_spec");
    // v1.2 の一気通貫の走りの checkpoint からも、v1.2 の段の走りで入れる
    const whole = `${directory}/v12-stage-from-build`;
    await runV11aCli({ dir: whole, calls, pipeline: "v1.2" });
    const fromBuild = await runStageCli({
      dir: `${directory}/v12-stage-from-build-b`,
      args: ["--stage-start", "write", "--stage-input", `${whole}/${stageCheckpointFile("t2-b1")}`],
      calls: calls.slice(6),
      pipeline: "v1.2",
    });
    expect(fromBuild.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(fromBuild.code).toBe(EXIT_OK);
  });

  it("旗の組か台帳の指紋が違う checkpoint・欄の無い v1.1a の checkpoint を stage-input:version で断る（出力ダイジェストを書き直しても）。同じなら通り、v1.1a の段の走りは今までどおり v1.2 の checkpoint を受ける", async () => {
    const source = `${directory}/v12-stage-version-src`;
    await runStageCli({ dir: source, args: ["--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    const v11aSource = `${directory}/v12-stage-version-v11a`;
    await runStageCli({ dir: v11aSource, args: ["--stage-end", "semantic-check"], calls: v11aHead().slice(0, 2) });
    const rejectedRun = async (name: string, input: string) => {
      const run = await runStageCli({ dir: `${directory}/v12-stage-version-out-${name}`, args: ["--stage-start", "test-spec", "--stage-input", input], calls: [], pipeline: "v1.2" });
      expect(run.makeClient, name).not.toHaveBeenCalled();
      expect(run.written, name).toEqual([]);
      return { code: run.code, errors: run.errors };
    };
    const version = { code: EXIT_STAGE_INPUT, errors: ["stage-input:version"] };
    const edits: readonly [string, (cp: Record<string, any>) => void][] = [
      ["flags-ids", (cp) => (cp["versions"]["flags"] = { ...cp["versions"]["flags"], ids: false })],
      ["flags-missing", (cp) => delete cp["versions"]["flags"]],
      // 境界 t1-t2 の台帳の照合は上流の台帳の部分の指紋（Issue #713。全体の指紋 ledger の違い・欠けは t2-b1 の試験で断る）
      ["ledger_upstream", (cp) => (cp["versions"]["ledger_upstream"] = flip(cp["versions"]["ledger_upstream"] as string))],
      ["ledger_upstream-missing", (cp) => delete cp["versions"]["ledger_upstream"]],
    ];
    for (const [name, edit] of edits) {
      const input = await tamper(source, `${directory}/v12-stage-version-${name}`, "t1-t2", edit, true);
      expect(await rejectedRun(name, input), name).toEqual(version);
    }
    // 上限は照合しない（記録だけ）：上限を変えて出力ダイジェストを書き直した checkpoint は版の照合を通る
    const limits = await tamper(source, `${directory}/v12-stage-version-limits`, "t1-t2", (cp) => (cp["versions"]["call_limits"] = null), true);
    const limitsRun = await runStageCli({ dir: `${directory}/v12-stage-version-out-limits`, args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", limits], calls: [structured(v11aRenamed(v12TestSpec()))], pipeline: "v1.2" });
    expect(limitsRun.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(limitsRun.code).toBe(EXIT_OK);
    // 欄の無い v1.1a の checkpoint は v1.2 の段の走りでは断る
    expect(await rejectedRun("from-v11a", `${v11aSource}/${stageCheckpointFile("t1-t2")}`)).toEqual(version);
    // 今の走りの実効の旗の組が違えば、そのままの checkpoint も断る（旗の違う上流を混ぜない）
    vi.spyOn(ledgerModule, "fromPublicV12Flags").mockImplementation(() => ({ ledger: true, searchRepair: true, ids: false }));
    expect(await rejectedRun("run-flags", `${source}/${stageCheckpointFile("t1-t2")}`)).toEqual(version);
    vi.restoreAllMocks();
    // 上流の台帳の部分の指紋が今の走りと違えば断る（境界 t1-t2。Issue #713 で全体の指紋から部分の指紋に替えた）
    const versions = ledgerModule.ledgerVersionsOf;
    vi.spyOn(ledgerModule, "ledgerVersionsOf").mockImplementation(async (flags) => ({ ...(await versions(flags)), ledgerUpstream: "0".repeat(64) }));
    expect(await rejectedRun("run-ledger", `${source}/${stageCheckpointFile("t1-t2")}`)).toEqual(version);
    vi.restoreAllMocks();
    // 同じなら通る
    const same = await runStageCli({ dir: `${directory}/v12-stage-version-out-same`, args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${source}/${stageCheckpointFile("t1-t2")}`], calls: [structured(v11aRenamed(v12TestSpec()))], pipeline: "v1.2" });
    expect(same.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(same.code).toBe(EXIT_OK);
    // v1.1a の段の走りは flags・ledger を見ない（今の挙動の保持）：v1.2 の checkpoint の照合を通る
    const v11a = await runStageCli({ dir: `${directory}/v12-stage-version-out-v11a`, args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${source}/${stageCheckpointFile("t1-t2")}`], calls: [structured(v11aTestSpec())] });
    expect(v11a.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(v11a.makeClient).toHaveBeenCalledTimes(1);
  });

  // ── 段へ渡した文書の中身の指紋（旗 ids。Issue #875）──────────────────────────────

  /** 文書の違う checkpoint の断り（Issue #875） */
  const versionRefusalOf875 = { code: EXIT_STAGE_INPUT, errors: ["stage-input:version"] };

  it("文書の中身の指紋（Issue #875）：境界 t1-t2・t2-b1 で、本文を 1 文字変えた文書の工場は checkpoint を stage-input:version で断り（クライアントを作らない・何も書かない）、同じ文書なら通る。文書の読取は 1 回で、照合と生成に同じ読取結果が渡る", async () => {
    const calls = [...v12Head(), structured(v11aJudgments())];
    const first = `${directory}/v12-documents-a`;
    await runStageCli({ dir: first, args: ["--stage-end", "semantic-check"], calls: calls.slice(0, 5), pipeline: "v1.2" });
    const second = `${directory}/v12-documents-b`;
    const t2 = await runStageCli({
      dir: second,
      args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${first}/${stageCheckpointFile("t1-t2")}`],
      calls: calls.slice(5, 6),
      pipeline: "v1.2",
    });
    expect(t2.code).toBe(EXIT_OK);
    const now = await factory.documentsVersionOf(FIXTURE_DOCUMENTS);
    for (const path of [`${first}/${stageCheckpointFile("t1-t2")}`, `${second}/${stageCheckpointFile("t2-b1")}`]) {
      expect((await readJson(path))["versions"], path).toMatchObject({ documents: now });
    }
    /** 本文を 1 文字変えた文書（名前・並びは同じ） */
    const changed = FIXTURE_DOCUMENTS.map((document, index) => (index === 0 ? { ...document, text: `${document.text}字` } : document));
    expect(await factory.documentsVersionOf(changed)).not.toBe(now);
    const cases = [
      { boundary: "t1-t2", start: "test-spec", input: `${first}/${stageCheckpointFile("t1-t2")}`, rest: calls.slice(5, 6), end: ["--stage-end", "test-spec"] },
      { boundary: "t2-b1", start: "write", input: `${second}/${stageCheckpointFile("t2-b1")}`, rest: calls.slice(6), end: [] },
    ] as const;
    for (const { boundary, start, input, rest, end } of cases) {
      // 文書の違う工場：断る（API を呼ばない・何も書かない）。読取は 1 回
      let changedReads = 0;
      const refused = await runStageCli({
        dir: `${directory}/v12-documents-out-${boundary}-changed`,
        args: ["--stage-start", start, "--stage-input", input],
        calls: [],
        pipeline: "v1.2",
        loadDocuments: async () => {
          changedReads += 1;
          return changed;
        },
      });
      expect({ code: refused.code, errors: refused.errors }, boundary).toEqual(versionRefusalOf875);
      expect(refused.makeClient, boundary).not.toHaveBeenCalled();
      expect(refused.written, boundary).toEqual([]);
      expect(changedReads, boundary).toBe(1);
      // 同じ文書の工場：通る。照合に使った文書（checkpoint の documents と同じ指紋）と生成に渡した文書が同じ読取結果
      const read: (readonly PromptDocument[])[] = [];
      const loaded = FIXTURE_DOCUMENTS.map((document) => ({ ...document }));
      const verifySpy = vi.spyOn(bundleV11aModule, "documentsVersionOf");
      const rangeSpy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
      const passed = await runStageCli({
        dir: `${directory}/v12-documents-out-${boundary}-same`,
        args: ["--stage-start", start, ...end, "--stage-input", input],
        calls: rest,
        pipeline: "v1.2",
        loadDocuments: async () => {
          read.push(loaded);
          return loaded;
        },
      });
      expect(passed.errors.filter((line) => line.startsWith("stage-input:")), boundary).toEqual([]);
      expect(passed.code, boundary).toBe(EXIT_OK);
      expect(read, boundary).toHaveLength(1);
      expect(verifySpy.mock.calls.length, boundary).toBe(1);
      expect(verifySpy.mock.calls[0]?.[0], boundary).toBe(loaded);
      expect(rangeSpy.mock.calls.length, boundary).toBe(1);
      expect(rangeSpy.mock.calls[0]?.[0].documents, boundary).toBe(loaded);
      vi.restoreAllMocks();
    }
  });

  // ── 境界ごとの上流の台帳の部分の指紋（Issue #713）──────────────────────────────

  /** 文に目印を足す（null は null のまま） */
  const marked = (text: string | null): string | null => (text === null ? null : `${text}。目印の追記`);
  /** 上流の見方に入らない欄（T2 と B1 の規則の文・行の T2 の型）だけを変えた台帳（妥当な台帳のまま） */
  const t2OnlyLedger = (): readonly ledgerModule.PropertyRow[] =>
    ledgerModule.PROPERTY_LEDGER.map((row) => ({
      ...row,
      rules: { ...row.rules, t2: marked(row.rules.t2), t2Ids: marked(row.rules.t2Ids), b1: marked(row.rules.b1) },
      t2: row.t2 === null ? null : { ...row.t2, minTests: row.t2.minTests + 1 },
    }));
  /** 上流の見方に入る値（T1 の規則の文）を変えた台帳 */
  const upstreamLedger = (): readonly ledgerModule.PropertyRow[] =>
    ledgerModule.PROPERTY_LEDGER.map((row) => (row.rules.t1 === null ? row : { ...row, rules: { ...row.rules, t1: marked(row.rules.t1) } }));
  /** 今の工場の台帳を差し替える（公開の関数 1 つを通す。差し替えた台帳から本物の関数で出す。Issue #816） */
  const asFactoryWith = (rows: readonly ledgerModule.PropertyRow[]) => {
    const versions = ledgerModule.ledgerVersionsOf;
    vi.spyOn(ledgerModule, "ledgerVersionsOf").mockImplementation(async (flags) => versions(flags, rows));
  };
  /** 断る段の走り（クライアントを作らない・何も書かない） */
  const refusedStage = async (name: string, start: "test-spec" | "write", input: string) => {
    const run = await runStageCli({ dir: `${directory}/v12-upstream-out-${name}`, args: ["--stage-start", start, "--stage-input", input], calls: [], pipeline: "v1.2" });
    expect(run.makeClient, name).not.toHaveBeenCalled();
    expect(run.written, name).toEqual([]);
    expect(run.lines, name).toEqual([]);
    return { code: run.code, errors: run.errors };
  };
  const versionRefusal = { code: EXIT_STAGE_INPUT, errors: ["stage-input:version"] };

  it("台帳の部分の指紋（Issue #713）：上流の見方に入らない欄だけを変えた台帳の工場は変える前の工場の t1-t2 を受けて T2 を流し、t2-b1（ledger_upstream null・新しい全体の指紋）を書く。上流の値を変えた台帳の工場は t1-t2 を、T2 の型を変えた台帳の工場は t2-b1 を stage-input:version で断る", async () => {
    expect(ledgerModule.ledgerRowDefects(t2OnlyLedger())).toEqual([]);
    expect(ledgerModule.ledgerRowDefects(upstreamLedger())).toEqual([]);
    expect(await ledgerModule.propertyLedgerSha256(t2OnlyLedger())).not.toBe(await ledgerModule.propertyLedgerSha256());
    expect(await ledgerModule.upstreamLedgerSha256(t2OnlyLedger())).toBe(await ledgerModule.upstreamLedgerSha256());
    expect(await ledgerModule.upstreamLedgerSha256(upstreamLedger())).not.toBe(await ledgerModule.upstreamLedgerSha256());
    // 変える前の工場が書いた t1-t2・t2-b1（区間 0 と T2）
    const source = `${directory}/v12-upstream-src`;
    expect((await runStageCli({ dir: source, args: ["--stage-end", "test-spec"], calls: v12Head().slice(0, 6), pipeline: "v1.2" })).code).toBe(EXIT_OK);
    // T2 から後ろだけを変えた台帳の工場：t1-t2 を照らして T2 だけを流し、t2-b1 を書く
    asFactoryWith(t2OnlyLedger());
    const t2Dir = `${directory}/v12-upstream-t2`;
    const t2 = await runStageCli({
      dir: t2Dir,
      args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${source}/${stageCheckpointFile("t1-t2")}`],
      calls: [structured(v11aRenamed(v12TestSpec()))],
      pipeline: "v1.2",
    });
    expect(t2.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(t2.code).toBe(EXIT_OK);
    expect(t2.written).toEqual([stageCheckpointFile("t2-b1"), STAGE_RUN_RECORD_FILE]);
    expect((await stageRecordOf(t2Dir))["input"]).toMatchObject({ checkpoint: stageCheckpointFile("t1-t2"), boundary: "t1-t2" });
    const written = await readJson(`${t2Dir}/${stageCheckpointFile("t2-b1")}`);
    expect(written["versions"]["ledger"]).toBe(await ledgerModule.propertyLedgerSha256(t2OnlyLedger(), V12_IDS_FLAGS));
    expect(written["versions"]).toHaveProperty("ledger_upstream", null);
    // 同じ工場は、変える前の工場が書いた t2-b1 を今のまま全体の指紋で断る
    expect(await refusedStage("t2-change-b1", "write", `${source}/${stageCheckpointFile("t2-b1")}`)).toEqual(versionRefusal);
    vi.restoreAllMocks();
    // 上流の見方に入る値を変えた台帳の工場は t1-t2 を断る
    asFactoryWith(upstreamLedger());
    expect(await refusedStage("upstream-change-t1", "test-spec", `${source}/${stageCheckpointFile("t1-t2")}`)).toEqual(versionRefusal);
    vi.restoreAllMocks();
    // 対照：変えない工場は同じ t1-t2 と t2-b1 を受ける
    const same = await runStageCli({
      dir: `${directory}/v12-upstream-same`,
      args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${source}/${stageCheckpointFile("t1-t2")}`],
      calls: [structured(v11aRenamed(v12TestSpec()))],
      pipeline: "v1.2",
    });
    expect(same.code).toBe(EXIT_OK);
    const b1 = await runStageCli({
      dir: `${directory}/v12-upstream-same-b1`,
      args: ["--stage-start", "write", "--stage-input", `${source}/${stageCheckpointFile("t2-b1")}`],
      calls: [...v12Head(), structured(v11aJudgments())].slice(6),
      pipeline: "v1.2",
    });
    expect(b1.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(b1.code).toBe(EXIT_OK);
  });

  it("t1-t2 の入力の ledger_upstream の欠け・null・不正の形・不一致・全体の指紋への差し替えと旗の違いを、クライアントを作る前に出力なしで断る。今の工場の部分の指紋が不正の形でも断る（Issue #713）", async () => {
    const source = `${directory}/v12-upstream-t1-src`;
    await runStageCli({ dir: source, args: ["--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    const edits: readonly [string, (cp: Record<string, any>) => void][] = [
      ["missing", (cp) => delete cp["versions"]["ledger_upstream"]],
      ["null", (cp) => (cp["versions"]["ledger_upstream"] = null)],
      ["upper", (cp) => (cp["versions"]["ledger_upstream"] = (cp["versions"]["ledger_upstream"] as string).toUpperCase())],
      ["short", (cp) => (cp["versions"]["ledger_upstream"] = (cp["versions"]["ledger_upstream"] as string).slice(1))],
      ["number", (cp) => (cp["versions"]["ledger_upstream"] = 1)],
      ["mismatch", (cp) => (cp["versions"]["ledger_upstream"] = flip(cp["versions"]["ledger_upstream"] as string))],
      ["full-instead", (cp) => (cp["versions"]["ledger_upstream"] = cp["versions"]["ledger"])],
      // 版 1（Issue #725 の前）の部分の指紋を持つ checkpoint は今の固定文で断る
      ["version-1", (cp) => (cp["versions"]["ledger_upstream"] = V12_UPSTREAM_BEFORE_725)],
      ["flags", (cp) => (cp["versions"]["flags"] = { ...cp["versions"]["flags"], ids: false })],
    ];
    for (const [name, edit] of edits) {
      const input = await tamper(source, `${directory}/v12-upstream-t1-${name}`, "t1-t2", edit, true);
      expect(await refusedStage(`t1-${name}`, "test-spec", input), name).toEqual(versionRefusal);
    }
    // 今の工場の部分の指紋の値が取れない形なら、照合を省かずに断る
    const versions = ledgerModule.ledgerVersionsOf;
    for (const [name, value] of [["empty", ""], ["short", "0".repeat(63)]] as const) {
      vi.spyOn(ledgerModule, "ledgerVersionsOf").mockImplementation(async (flags) => ({ ...(await versions(flags)), ledgerUpstream: value }));
      expect(await refusedStage(`t1-run-${name}`, "test-spec", `${source}/${stageCheckpointFile("t1-t2")}`), name).toEqual(versionRefusal);
      vi.restoreAllMocks();
    }
  });

  it("t2-b1 の入力は今のまま全体の指紋で照らす（Issue #713）：新しい欄の無い今までの入力・null 以外の値も受け、全体の指紋が違えば新しい欄が一致でも null でも、クライアントを作る前に出力なしで断る", async () => {
    const calls = [...v12Head(), structured(v11aJudgments())];
    const source = `${directory}/v12-upstream-b1-src`;
    await runStageCli({ dir: source, args: ["--stage-end", "test-spec"], calls: calls.slice(0, 6), pipeline: "v1.2" });
    const upstream = await ledgerModule.upstreamLedgerSha256();
    const accepted: readonly [string, (cp: Record<string, any>) => void][] = [
      ["no-field", (cp) => delete cp["versions"]["ledger_upstream"]],
      ["value", (cp) => (cp["versions"]["ledger_upstream"] = upstream)],
      ["other", (cp) => (cp["versions"]["ledger_upstream"] = "x")],
    ];
    for (const [name, edit] of accepted) {
      const input = await tamper(source, `${directory}/v12-upstream-b1-${name}`, "t2-b1", edit, true);
      const run = await runStageCli({ dir: `${directory}/v12-upstream-b1-out-${name}`, args: ["--stage-start", "write", "--stage-input", input], calls: calls.slice(6), pipeline: "v1.2" });
      expect(run.errors.filter((line) => line.startsWith("stage-input:")), name).toEqual([]);
      expect(run.code, name).toBe(EXIT_OK);
    }
    const refused: readonly [string, (cp: Record<string, any>) => void][] = [
      ["ledger-null", (cp) => (cp["versions"]["ledger"] = flip(cp["versions"]["ledger"] as string))],
      [
        "ledger-upstream-same",
        (cp) => {
          cp["versions"]["ledger"] = flip(cp["versions"]["ledger"] as string);
          cp["versions"]["ledger_upstream"] = upstream;
        },
      ],
      ["ledger-missing", (cp) => delete cp["versions"]["ledger"]],
      ["flags", (cp) => (cp["versions"]["flags"] = { ...cp["versions"]["flags"], ids: false })],
    ];
    for (const [name, edit] of refused) {
      const input = await tamper(source, `${directory}/v12-upstream-b1-${name}`, "t2-b1", edit, true);
      expect(await refusedStage(`b1-${name}`, "write", input), name).toEqual(versionRefusal);
    }
    // t2-b1 は今の工場の部分の指紋を受理の判断に使わない（値が取れない形でも、全体の指紋が同じなら通る）
    const versions = ledgerModule.ledgerVersionsOf;
    vi.spyOn(ledgerModule, "ledgerVersionsOf").mockImplementation(async (flags) => ({ ...(await versions(flags)), ledgerUpstream: "" }));
    const run = await runStageCli({ dir: `${directory}/v12-upstream-b1-out-run`, args: ["--stage-start", "write", "--stage-input", `${source}/${stageCheckpointFile("t2-b1")}`], calls: calls.slice(6), pipeline: "v1.2" });
    expect(run.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(run.code).toBe(EXIT_OK);
  });

  it("1 段先の範囲（vocabulary..test-spec）：段の履歴が区間 0 と test-spec だけで、test_spec の dropped_tests が偽物の T2' で外した数と一致し、tests・coverage_units が t2-b1 の組と一致する", async () => {
    const original = testSpecModule.runTestSpec;
    const fakeDropped = [
      { round: 1, testId: "dropped-marker-a", requirementId: "R1", operation: "compute" as const },
      { round: 1, testId: "dropped-marker-b", requirementId: "R1", operation: "compute" as const },
      { round: 1, testId: "dropped-marker-c", requirementId: "R1", operation: "compute" as const },
    ];
    const spy = vi.spyOn(testSpecModule, "runTestSpec").mockImplementation(async (input) => {
      input.onDropped?.(fakeDropped.slice(0, 2));
      input.onDropped?.(fakeDropped.slice(2));
      return original(input);
    });
    const dir = `${directory}/v12-stage-one-ahead`;
    const run = await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], calls: v12Head().slice(0, 6), pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    expect(spy).toHaveBeenCalledTimes(1);
    const record = await stageRecordOf(dir);
    expect(new Set(stagesOf(record))).toEqual(new Set(["vocabulary", "mapping", "semantic-check", "test-spec"]));
    const checkpoint = await readJson(`${dir}/${stageCheckpointFile("t2-b1")}`);
    expect(record["test_spec"]).toEqual({
      tests: (checkpoint["test_spec"]["suite"]["tests"] as readonly unknown[]).length,
      dropped_tests: fakeDropped.length,
      coverage_units: (checkpoint["test_spec"]["coverage_units"] as readonly unknown[]).length,
    });
    expect(Object.keys(record).slice(-5)).toEqual(["exit_code", "v12_calls", "test_spec", "requests", "stage_spans"]);
    expect(record["v12_calls"]).toHaveProperty("test_spec");
  });

  it("1 段先の範囲で C2 で止めた走りは test_spec が null（T2 に届かない）。checkpoint を書かない", async () => {
    const dir = `${directory}/v12-stage-one-ahead-c2`;
    const run = await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], calls: c2Broken(), pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_RUN_FAILED);
    // 形で落ちた段の走りは、記録に加えて断った候補と C2 の回ごとの行の診断を書く（Issue #683・#699）
    expect(run.written).toEqual([STAGE_RUN_RECORD_FILE, DIAGNOSTICS_REJECTED_MAPPING_FILE, DIAGNOSTICS_TABLE_ROUNDS_FILE, STOP_DIAGNOSTICS_FILE]);
    const record = await stageRecordOf(dir);
    expect(record["stopped"]).toMatchObject({ stage: "mapping", kind: "unmet" });
    expect(record).toHaveProperty("test_spec", null);
  });

  it("v1.1a の段の走りは直す前とバイト列で同じ：checkpoint の版は 4 欄、記録に pipeline・v12_* ・test_spec が無く、封筒は v1.1a", async () => {
    const dir = `${directory}/v11a-stage-bytes`;
    const run = await runStageCli({ dir, args: ["--stage-end", "judge"], calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(run.code).toBe(EXIT_OK);
    expect(run.makeClient.mock.calls).toEqual([[{ apiKey: "sk-FAKE", model: "gpt-6-luna", effort: "high", envelope: "v1.1a" }]]);
    for (const boundary of ["t1-t2", "t2-b1"] as const) {
      const checkpoint = await readJson(`${dir}/${stageCheckpointFile(boundary)}`);
      expect(Object.keys(checkpoint["versions"] as object)).toEqual(["vocabulary", "contract", "prompt", "factory"]);
    }
    const record = await stageRecordOf(dir);
    expect(record).not.toHaveProperty("v12_calls");
    expect(record).not.toHaveProperty("test_spec");
    const conditions = record["conditions"] as Record<string, unknown>;
    for (const key of ["pipeline", "v12_flags", "v12_call_limits"]) expect(conditions).not.toHaveProperty(key);
    // 直す前（bf68da8。#636 を載せ直した main）のバイト列の SHA-256（記録と checkpoint 2 つ。直す前のコードで測った値。手で直さない）
    const digests = await Promise.all(
      [STAGE_RUN_RECORD_FILE, stageCheckpointFile("t1-t2"), stageCheckpointFile("t2-b1")].map(async (name) => sha256Hex(await fs.readFile(`${dir}/${name}`, "utf8"))),
    );
    expect(digests).toEqual(V11A_STAGE_RUN_DIGESTS);
    expect(run.lines.at(-1)).toBe(JSON.stringify({ stage_pass: true, reached_stage: "judge", budget_scope: "stage-run", exit_code: EXIT_OK }));
  });
});

describe("v1.2 の段の走りが断った候補を診断に書く（一気通貫と同じ関数・同じ名前。Issue #683）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const outputs = () => idsResponsesOf(V11A_LIST, V11A_TABLE_IDS, ledgerModule.PROPERTY_LEDGER_VIEW_IDS);
  const raw = (): readonly Record<string, unknown>[] => idsResponseList(outputs());
  const rawFields = (): { readonly fields: readonly Record<string, unknown>[] } => raw()[1] as { readonly fields: readonly Record<string, unknown>[] };
  const fieldsWithEntity = (entity: string) => ({
    fields: rawFields().fields.map((item, index) => (index === 0 ? { ...item, entity } : item)),
  });
  const mappingRequirements = (): readonly unknown[] => (outputs().mapping as { readonly requirements: readonly unknown[] }).requirements;
  const missingFirst = () => ({ requirements: mappingRequirements().slice(1) });
  const missingLast = () => ({ requirements: mappingRequirements().slice(0, -1) });
  /** 区間 0（C1 語彙 → C2 写像 → C3 意味の点検）の偽物の応答 */
  const segment0 = (): RecordedCall[] => [
    structured(raw()[0]),
    structured(raw()[1]),
    structured(raw()[2]),
    structured(raw()[3]),
    structured(v11aJudgments()),
  ];
  /** 区間 0 の C1 の束 2 が形で落ちてやり直しで通る応答 */
  const c1Retry = (): RecordedCall[] => [
    structured(raw()[0]),
    structured(fieldsWithEntity("E8")),
    structured(raw()[1]),
    structured(raw()[2]),
    structured(raw()[3]),
    structured(v11aJudgments()),
  ];
  /** 区間 0 の C2 の初回が形で落ちて試行 2 で通る応答 */
  const c2Retry = (): RecordedCall[] => [
    structured(raw()[0]),
    structured(raw()[1]),
    structured(raw()[2]),
    structured(missingFirst()),
    structured(raw()[3]),
    structured(v11aJudgments()),
  ];
  /** 同じ台本の一気通貫（C2 のあと T2・B1・B3' まで） */
  const c2RetryWhole = (): RecordedCall[] => [
    ...c2Retry(),
    structured(v11aRenamed(v12TestSpec())),
    structured({ declaration: V11A_YAML }),
    structured(v11aJudgments()),
  ];
  /**
   * 1 段先の範囲（vocabulary..test-spec）で T2 が 1 回断ってやり直しで通る応答（一覧に無い要件 ID の場合）。旗 ids の T2 の応答は
   * 場合の形で、構造の要件 R2 は書かない（#624・#625。`v12TestSpec` と同じ内容に場合を 1 つ足す）
   */
  const t2Retry = (): RecordedCall[] => {
    const spec = v11aTestSpec() as { readonly classifications: readonly { readonly requirementId: string }[]; readonly tests: readonly { readonly target: { readonly requirementId: string } }[] };
    const bad = casesResponseOf({
      classifications: spec.classifications.filter((entry) => entry.requirementId !== "R2"),
      tests: [
        ...spec.tests.filter((test) => test.target.requirementId !== "R2"),
        v11aTest({
          id: "r9-extra",
          requirementId: "R9",
          targetKind: "field",
          roleId: "f.item.amount",
          kind: "normal",
          operation: "validate",
          observes: "validation",
          input: { "f.item.amount": 5 },
          expected: okValue("true"),
        }),
      ],
    });
    return [...segment0(), structured(v11aRenamed(bad)), structured(v11aRenamed(v12TestSpec()))];
  };
  const candidatesOf = async (dir: string, path: string): Promise<readonly Record<string, unknown>[]> =>
    (JSON.parse(await fs.readFile(`${dir}/${path}`, "utf8")) as { readonly candidates: readonly Record<string, unknown>[] }).candidates;
  const digestsOf = async (dir: string, names: readonly string[]): Promise<readonly string[]> =>
    Promise.all(names.map(async (name) => sha256Hex(await fs.readFile(`${dir}/${name}`, "utf8"))));

  it("(1) C1 の束 2 の初回が形で落ちてやり直しで通る段の走り：rejected-vocabulary に候補 1 件、記録・checkpoint・1 行の要約・終了コードは直す前とバイト列で同じ", async () => {
    const dir = `${directory}/v12-stage-diag-c1`;
    const run = await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: c1Retry(), pipeline: "v1.2" });
    // Issue #713 で取り直した値（記録と t1-t2 の checkpoint。旧の値は下で確かめる。診断を足してもバイト列は変えない。手で直さない）
    expect(await digestsOf(dir, [STAGE_RUN_RECORD_FILE, stageCheckpointFile("t1-t2")])).toEqual(V12_STAGE_C1_RETRY_DIGESTS);
    // 差は checkpoint の版の ledger_upstream と、それに由来する記録の出力ダイジェストだけ（Issue #713）：欄を除いた checkpoint と、
    // その出力ダイジェストに戻した記録は、直す前（fa21c65）のバイト列と同じ
    const checkpoint = JSON.parse(await fs.readFile(`${dir}/${stageCheckpointFile("t1-t2")}`, "utf8")) as Record<string, any>;
    expect(checkpoint["versions"]["ledger_upstream"]).toBe(await ledgerModule.upstreamLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS));
    {
      // Issue #875：checkpoint の版の `ledger`・`ledger_upstream` を #875 の前の ids の値（検査の式の行の文を旧の文に戻した台帳の
      // 指紋）に戻し、`documents` を外した状態が、直す前の値に等しい。記録の output_digest は戻した checkpoint から計算し直す
      expect(checkpoint["versions"]["documents"]).toBe(await factory.documentsVersionOf(FIXTURE_DOCUMENTS));
      const { documents: _documents, ...versionsBefore875 } = checkpoint["versions"] as Record<string, unknown>;
      const reverted = {
        ...checkpoint,
        versions: {
          ...versionsBefore875,
          ledger: await ledgerModule.propertyLedgerSha256(withOldValidationExpressionTexts(), V12_IDS_FLAGS),
          ledger_upstream: await ledgerModule.upstreamLedgerSha256(withOldValidationExpressionTexts(), V12_IDS_FLAGS),
        },
      };
      expect(reverted.versions.ledger).toBe(BASE_IDS_LEDGER_BEFORE_875.ledger);
      expect(reverted.versions.ledger_upstream).toBe(BASE_IDS_LEDGER_BEFORE_875.upstream);
      const revertedRecord = await stageRecordOf(dir);
      (revertedRecord["checkpoints"] as { output_digest: string }[])[0]!.output_digest = await stageOutputDigest(reverted);
      expect([await sha256Hex(stageJsonText(revertedRecord)), await sha256Hex(stageJsonText(reverted))]).toEqual(
        V12_STAGE_C1_RETRY_DIGESTS_BEFORE_875,
      );
    }
    // 以下の旧い Issue の照合は、#875 で足した `documents` を外した checkpoint で続ける
    delete checkpoint["versions"]["documents"];
    {
      // Issue #816：この Issue の段（checkpoint の版の `ledger`・`ledger_upstream`）だけを #816 の前（#806）の ids の値に
      // 戻した状態が、直す前の値に等しい。記録の output_digest は戻した checkpoint から計算し直す
      const reverted = {
        ...checkpoint,
        versions: { ...checkpoint["versions"], ledger: "bfb08678980fa71aa03b1ad012a9a397ebcefa73b404c8fcb52943157eb86d5d", ledger_upstream: "22b8b846038207ed3acbcde92a7f64fbb3f3e843ebe2a11835fb9a9f8c275a71" },
      };
      const revertedRecord = await stageRecordOf(dir);
      (revertedRecord["checkpoints"] as { output_digest: string }[])[0]!.output_digest = await stageOutputDigest(reverted);
      expect([await sha256Hex(stageJsonText(revertedRecord)), await sha256Hex(stageJsonText(reverted))]).toEqual(
        V12_STAGE_C1_RETRY_DIGESTS_BEFORE_816,
      );
    }
    // Issue #806：全体・上流の指紋は base の CLI が記録していた off の値に戻して、下の旧の定数と照らす
    checkpoint["versions"]["ledger"] = await ledgerModule.propertyLedgerSha256();
    checkpoint["versions"]["ledger_upstream"] = await ledgerModule.upstreamLedgerSha256();
    {
      // Issue #806：checkpoint の `ledger`・`ledger_upstream` だけを off の値に戻した（#735・#748 は戻さない）状態が、
      // #806 の直前の値に等しい。記録の output_digest は戻した checkpoint から計算し直す
      const revertedRecord = await stageRecordOf(dir);
      (revertedRecord["checkpoints"] as { output_digest: string }[])[0]!.output_digest = await stageOutputDigest(checkpoint);
      expect([await sha256Hex(stageJsonText(revertedRecord)), await sha256Hex(stageJsonText(checkpoint))]).toEqual(
        V12_STAGE_C1_RETRY_DIGESTS_BEFORE_806,
      );
    }
    // Issue #735 で取り直した差は、論理の枠の値（checkpoint の call_limits・条件の記録の v12_call_limits）と記録の v12_calls の C3 の束の欄、
    // それに由来する記録の出力ダイジェストだけ：欄を旧の値に戻すと #735 の前と同じ。以下の #725・#713 の照合は戻した値で続ける
    expect(checkpoint["versions"]["call_limits"]["logical_calls"]).toBe(80);
    revert735(checkpoint);
    {
      const revertedRecord = await stageRecordOf(dir);
      expect((revertedRecord["v12_calls"] as Record<string, unknown>)["semantic_check"]).toEqual({ rounds: [{ round: 1, bundles: 1 }], shape_retries: { limit: 1, used: 0, remaining: 1, by: [] } });
      revert735(revertedRecord);
      revert748(revertedRecord);
      (revertedRecord["checkpoints"] as { output_digest: string }[])[0]!.output_digest = await stageOutputDigest(checkpoint);
      expect([await sha256Hex(stageJsonText(revertedRecord)), await sha256Hex(stageJsonText(checkpoint))]).toEqual(V12_STAGE_C1_RETRY_DIGESTS_BEFORE_735);
    }
    // Issue #725 で取り直した差は、checkpoint の ledger_upstream と記録の出力ダイジェストだけ：版 1 の部分の指紋に戻すと #725 の前と同じ
    {
      const reverted = { ...checkpoint, versions: { ...checkpoint["versions"], ledger_upstream: V12_UPSTREAM_BEFORE_725 } };
      const revertedRecord = await stageRecordOf(dir);
      revert735(revertedRecord);
      revert748(revertedRecord);
      (revertedRecord["checkpoints"] as { output_digest: string }[])[0]!.output_digest = await stageOutputDigest(reverted);
      expect([await sha256Hex(stageJsonText(revertedRecord)), await sha256Hex(stageJsonText(reverted))]).toEqual(V12_STAGE_C1_RETRY_DIGESTS_BEFORE_725);
    }
    delete checkpoint["versions"]["ledger_upstream"];
    const record = await stageRecordOf(dir);
    revert735(record);
    revert748(record);
    const before = record["checkpoints"] as { output_digest: string }[];
    before[0]!.output_digest = await stageOutputDigest(checkpoint);
    expect([await sha256Hex(stageJsonText(record)), await sha256Hex(stageJsonText(checkpoint))]).toEqual(V12_STAGE_C1_RETRY_DIGESTS_BEFORE_713);
    expect(run.code).toBe(EXIT_OK);
    expect(run.written).toEqual([stageCheckpointFile("t1-t2"), STAGE_RUN_RECORD_FILE, DIAGNOSTICS_REJECTED_VOCABULARY_FILE, DIAGNOSTICS_TABLE_ROUNDS_FILE, STOP_DIAGNOSTICS_FILE]);
    expect(run.lines.at(-1)).toBe(
      JSON.stringify({ stage_pass: true, reached_stage: "semantic-check", budget_scope: "stage-run", exit_code: EXIT_OK }),
    );
    // 記録は診断を宣言しない（一気通貫の Build だけの記録と同じ）
    expect(JSON.stringify(await stageRecordOf(dir))).not.toContain("diagnostics");
    const candidates = await candidatesOf(dir, DIAGNOSTICS_REJECTED_VOCABULARY_FILE);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ stage: "vocabulary", operation: null, call: 2, round: 1, attempt: 1, kind: "shape" });
    // raw と SHA-256 は無加工
    const bad = fieldsWithEntity("E8");
    expect(candidates[0]?.["response"]).toEqual(bad);
    expect(candidates[0]?.["response_sha256"]).toBe(await sha256Hex(JSON.stringify(bad)));
    expectNoAcceptanceMaterial([...run.requests, ...candidates.map((candidate) => JSON.stringify(candidate))]);
  });

  it("(2) C2 の初回が形で落ちる段の走り：rejected-mapping の候補の一覧が、同じ台本の一気通貫の同じ名前の診断と深く等しい", async () => {
    const stageDir = `${directory}/v12-stage-diag-c2-stage`;
    const wholeDir = `${directory}/v12-stage-diag-c2-whole`;
    const stageRun = await runStageCli({ dir: stageDir, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: c2Retry(), pipeline: "v1.2" });
    await runV11aCli({ dir: wholeDir, calls: c2RetryWhole(), pipeline: "v1.2" });
    const stageText = await fs.readFile(`${stageDir}/${DIAGNOSTICS_REJECTED_MAPPING_FILE}`, "utf8");
    const wholeText = await fs.readFile(`${wholeDir}/${DIAGNOSTICS_REJECTED_MAPPING_FILE}`, "utf8");
    // 同じ関数が組むので、ファイルのバイト列まで同じ
    expect(stageText).toBe(wholeText);
    const candidates = (JSON.parse(stageText) as { readonly candidates: readonly Record<string, unknown>[] }).candidates;
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ stage: "mapping", operation: null, call: 1, round: 1, attempt: 1, kind: "shape" });
    expectNoAcceptanceMaterial([...stageRun.requests, stageText]);
  });

  it("(3) C2 が 2 回落ちて止まる段の走り（終了コード 1）：候補 2 件が書かれ、記録の停止は直す前と同じ", async () => {
    const dir = `${directory}/v12-stage-diag-c2-stop`;
    const run = await runStageCli({
      dir,
      args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"],
      calls: [structured(raw()[0]), structured(raw()[1]), structured(raw()[2]), structured(missingFirst()), structured(missingLast())],
      pipeline: "v1.2",
    });
    expect(run.code).toBe(EXIT_RUN_FAILED);
    // 記録の SHA-256（境界に届かないので checkpoint は無い。手で直さない）。Issue #735 で取り直した差は論理の枠の値だけで、戻すと直す前
    // （fa21c65）のコードで測った値と同じ
    expect(await digestsOf(dir, [STAGE_RUN_RECORD_FILE])).toEqual(V12_STAGE_C2_STOP_DIGESTS);
    {
      const reverted = await stageRecordOf(dir);
      expect(reverted["v12_calls"]).not.toHaveProperty("semantic_check");
      revert735(reverted);
      revert748(reverted);
      expect([await sha256Hex(stageJsonText(reverted))]).toEqual(V12_STAGE_C2_STOP_DIGESTS_BEFORE_735);
    }
    expect(run.written).toEqual([STAGE_RUN_RECORD_FILE, DIAGNOSTICS_REJECTED_MAPPING_FILE, DIAGNOSTICS_TABLE_ROUNDS_FILE, STOP_DIAGNOSTICS_FILE]);
    const record = await stageRecordOf(dir);
    expect(record["stopped"]).toMatchObject({ stage: "mapping", kind: "unmet" });
    const candidates = await candidatesOf(dir, DIAGNOSTICS_REJECTED_MAPPING_FILE);
    expect(candidates.map((candidate) => [candidate["stage"], candidate["call"], candidate["round"], candidate["attempt"]])).toEqual([
      ["mapping", 1, 1, 1],
      ["mapping", 1, 1, 2],
    ]);
    expect(candidates[0]?.["response"]).toEqual(missingFirst());
    expect(candidates[1]?.["response"]).toEqual(missingLast());
    expectNoAcceptanceMaterial([...run.requests, ...candidates.map((candidate) => JSON.stringify(candidate))]);
  });

  it("(4) 1 段先の範囲（vocabulary..test-spec）で T2 が断った候補は rejected-test-spec に書かれる", async () => {
    const dir = `${directory}/v12-stage-diag-t2`;
    const run = await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], calls: t2Retry(), pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    expect(run.written).toEqual([
      stageCheckpointFile("t1-t2"),
      stageCheckpointFile("t2-b1"),
      STAGE_RUN_RECORD_FILE,
      DIAGNOSTICS_REJECTED_TEST_SPEC_FILE,
      DIAGNOSTICS_TABLE_ROUNDS_FILE,
      STOP_DIAGNOSTICS_FILE,
    ]);
    const candidates = await candidatesOf(dir, DIAGNOSTICS_REJECTED_TEST_SPEC_FILE);
    expect(candidates).toHaveLength(1);
    // 旗 ids の T2 は場合の形で、一覧に無い要件 ID の場合は展開の前の形の検査で断る（#625 から kind は shape・文は場合の検査の文）
    expect(candidates[0]).toMatchObject({ stage: "test-spec", operation: null, call: 1, round: 1, attempt: 1, kind: "shape" });
    expect(JSON.stringify(candidates[0]?.["problems"])).toContain("場合の要件 ID が要件の一覧に無い");
    expectNoAcceptanceMaterial([...run.requests, ...candidates.map((candidate) => JSON.stringify(candidate))]);
  });

  it("(5) 形で 1 度も落ちない走り：診断の置き場所に C2 の回ごとの行の 1 本だけを書き、記録・checkpoint は直す前と同じ（Issue #683・#699）", async () => {
    const dir = `${directory}/v12-stage-diag-none`;
    const run = await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    expect(run.written).toEqual([stageCheckpointFile("t1-t2"), STAGE_RUN_RECORD_FILE, DIAGNOSTICS_TABLE_ROUNDS_FILE, STOP_DIAGNOSTICS_FILE]);
    // 回ごとの行の 1 本だけを書き、候補のファイルは無い
    const rounds = (JSON.parse(await fs.readFile(`${dir}/${DIAGNOSTICS_TABLE_ROUNDS_FILE}`, "utf8")) as { readonly rounds: readonly unknown[] }).rounds;
    expect(rounds).toHaveLength(1);
    expectNoAcceptanceMaterial(run.requests);
  });

  it("(6) v1.1a の段の走り：書いたファイルの一覧とバイト列が直す前と同じ（診断を書かない）", async () => {
    const dir = `${directory}/v11a-stage-diag-none`;
    const run = await runStageCli({ dir, args: ["--stage-end", "judge"], calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(run.code).toBe(EXIT_OK);
    expect(run.written).toEqual([stageCheckpointFile("t1-t2"), stageCheckpointFile("t2-b1"), STAGE_RUN_RECORD_FILE]);
    expect(run.directories).not.toContain(`${dir}/diagnostics`);
    expect(await digestsOf(dir, [STAGE_RUN_RECORD_FILE, stageCheckpointFile("t1-t2"), stageCheckpointFile("t2-b1")])).toEqual(V11A_STAGE_RUN_DIGESTS);
    expectNoAcceptanceMaterial(run.requests);
  });

  it("(6b) v1.1a の段の走りで T1 が形で 1 度落ちてやり直しで通る：結果に rejected が入っても、記録・checkpoint・要約・書いたファイルの一覧は直す前と同じ（診断を書かない）", async () => {
    const dir = `${directory}/v11a-stage-diag-t1`;
    const spy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
    // T1 の初回が形で落ちて（`v11aBadDraftCall`）2 回目で通る台本。終了 T1'' なので T2 以降は呼ばない
    const run = await runStageCli({ dir, args: ["--stage-end", "semantic-check"], calls: [v11aBadDraftCall(), ...v11aHead()] });
    expect(run.code).toBe(EXIT_OK);
    // 直す前（fa21c65）のコードで測った値（記録と t1-t2 の checkpoint。v1.1a は診断を書かないのでバイト列は変わらない。手で直さない）
    expect(await digestsOf(dir, [STAGE_RUN_RECORD_FILE, stageCheckpointFile("t1-t2")])).toEqual(V11A_STAGE_T1_RETRY_DIGESTS);
    // 段の走りの結果には断った候補が入る（cli の試験で結果を読む）
    expect(spy).toHaveBeenCalledTimes(1);
    const outcome = await (spy.mock.results[0]?.value as Promise<Awaited<ReturnType<typeof v11aRunModule.runStageRangeV11a>>>);
    expect(outcome.rejected?.length).toBeGreaterThanOrEqual(1);
    // v1.1a の T1 の初回の落ちは、段が `content` として積む（`v11aBadDraftCall` の応答）
    expect(outcome.rejected?.[0]).toMatchObject({ stage: "name-table", operation: null, call: 1, round: 1, attempt: 1, kind: "content" });
    // 入口は v1.1a の段の走りで診断を書かない（置き場所も作らない）
    expect(run.written).toEqual([stageCheckpointFile("t1-t2"), STAGE_RUN_RECORD_FILE]);
    expect(run.directories).not.toContain(`${dir}/diagnostics`);
    const recordText = await fs.readFile(`${dir}/${STAGE_RUN_RECORD_FILE}`, "utf8");
    expect(recordText).not.toContain("rejected");
    expect(recordText).not.toContain("diagnostics");
    // 要約の 1 行は直す前と同じ
    expect(run.lines.at(-1)).toBe(
      JSON.stringify({ stage_pass: true, reached_stage: "semantic-check", budget_scope: "stage-run", exit_code: EXIT_OK }),
    );
    expectNoAcceptanceMaterial(run.requests);
  });

  it("(6c) ids off の v1.2 の段の走り：回ごとの行を書かず、書いたファイルの一覧が直す前と同じ（Issue #699）", async () => {
    vi.spyOn(ledgerModule, "fromPublicV12Flags").mockImplementation(() => ({ ledger: true, searchRepair: true, ids: false }));
    const dir = `${directory}/v12-stage-ids-off`;
    const run = await runStageCli({
      dir,
      args: ["--stage-end", "semantic-check"],
      calls: [structured(v11aT1(true)), structured(v11aJudgments())],
      pipeline: "v1.2",
    });
    expect(run.code).toBe(EXIT_OK);
    expect(run.written).toEqual([stageCheckpointFile("t1-t2"), STAGE_RUN_RECORD_FILE]);
    expect(run.directories).not.toContain(`${dir}/diagnostics`);
    expectNoAcceptanceMaterial(run.requests);
  });

  it("(7) 同じ台本の段の走りと一気通貫で、table-rounds のファイルがバイト列で同じ。一気通貫の manifest は診断を載せない（Issue #699）", async () => {
    const stageDir = `${directory}/v12-stage-table-rounds-stage`;
    const wholeDir = `${directory}/v12-stage-table-rounds-whole`;
    await runStageCli({ dir: stageDir, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: segment0(), pipeline: "v1.2" });
    await runV11aCli({
      dir: wholeDir,
      calls: [...segment0(), structured(v11aRenamed(v12TestSpec())), structured({ declaration: V11A_YAML }), structured(v11aJudgments())],
      pipeline: "v1.2",
    });
    const stageText = await fs.readFile(`${stageDir}/${DIAGNOSTICS_TABLE_ROUNDS_FILE}`, "utf8");
    const wholeText = await fs.readFile(`${wholeDir}/${DIAGNOSTICS_TABLE_ROUNDS_FILE}`, "utf8");
    // 同じ関数が組むので、ファイルのバイト列まで同じ
    expect(stageText).toBe(wholeText);
    const rounds = (JSON.parse(stageText) as { readonly rounds: readonly Record<string, unknown>[] }).rounds;
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({ round: 1, ok: "ok", rewrite: null, adopted: true });
    // 一気通貫の納品物の manifest は診断を載せない
    const manifest = JSON.parse(await fs.readFile(`${wholeDir}/${BUNDLE_MANIFEST_FILE}`, "utf8")) as {
      readonly files: readonly { readonly path: string }[];
    };
    expect(manifest.files.some((file) => file.path.startsWith("diagnostics/"))).toBe(false);
    expectNoAcceptanceMaterial([stageText]);
  });
});

/**
/**
 * 段の走り：C1 の束 2 が形で落ちてやり直しで通る走りの記録と t1-t2 の checkpoint の SHA-256（Issue #683）。Issue #713 で取り直した
 * （checkpoint の版に ledger_upstream を足し、記録の出力ダイジェストがそれに由来して変わったため。旧の値は下の
 * `V12_STAGE_C1_RETRY_DIGESTS_BEFORE_713` に残し、欄を除けば旧の値に戻ることを試験で確かめる）。
 * v12-h3e（#650 の T2 の手）に main d926547（#712・#713）を合流して取り直した（main の値は
 * 59d1e2cca45df344fe41a22ea214c8c7a445b2f7a8ad6b87fbfd8fbaa7ce6485・d6729878920d48a8e741d880c1763428771e46a0737ddd86af4d8272eaa60219。
 * 差は h3e の台帳の全体の指紋 `propertyLedgerSha256` だけで、部分の指紋 ledger_upstream は main と同じ）
 */
const V12_STAGE_C1_RETRY_DIGESTS: readonly string[] = [
  // Issue #725 で取り直した（上流の台帳の見方に未対応の観測を足して版を 2 に上げ、checkpoint の ledger_upstream と、それに由来する
  // 記録の出力ダイジェストが変わったため。旧の値は `V12_STAGE_C1_RETRY_DIGESTS_BEFORE_725` に残し、2 つの欄を旧の値に戻せば一致する
  // ことを試験で確かめる）
  // Issue #735 で取り直した（論理の枠 L-v12-01 を 72 → 80 にして checkpoint の版の call_limits・条件の記録の v12_call_limits の
  // logical_calls が変わり、記録の v12_calls に C3 の束の欄 semantic_check を足したため。旧の値は `V12_STAGE_C1_RETRY_DIGESTS_BEFORE_735`
  // に残し、`revert735` で欄を旧の値に戻せば一致することを試験で確かめる。旧 9e94a228cc565b2d77e210828065bfa74cc337bd6c05cab330e8bbdbd5b09a3d・
  // 8cad6abfb8cd5659407e25934411c26fb9ca537adae3e88a6b4a9cd327258a5a）
  // Issue #748 で取り直した（ids on の段の走りの記録の末尾に実試行の行 `requests` と段全体の span `stage_spans` を足したため。
  // checkpoint は変わらない。旧の値は c22cffe09c359a3e98eee0885efd47c9c3d2ab2c6158a731442e27f62572fc9b・
  // 3646122573cce8254ad727db2d194021b54e683dbf9f98166cbdd36faadbf92d で、`revert748` で 2 欄を外せば一致する）
  // Issue #806 で取り直した（ids on の checkpoint の版が新しい全体・上流の指紋を持ち、記録の出力ダイジェストが変わるため。
  // 旧の値は `V12_STAGE_C1_RETRY_DIGESTS_BEFORE_806` に残し、checkpoint の `ledger`・`ledger_upstream` を off の値に戻せば一致する
  // ことを試験で確かめる。#735・#748 の 2 欄は戻さない）
  // Issue #816 で取り直した（R2 で ids の上流の指紋、R3 で ids の全体の指紋が変わり、t1-t2 の checkpoint の版と、それを
  // 入力の出力ダイジェストに持つ記録が変わるため。旧の値は `V12_STAGE_C1_RETRY_DIGESTS_BEFORE_816` に残し、checkpoint の
  // `ledger`・`ledger_upstream` を #806 の ids の値に戻せば一致することを試験で確かめる）
  // Issue #832 で取り直した（検査の式の行の旗 ids の T2 の文を直し、ids の全体の指紋が変わり、t1-t2 の checkpoint の版と、
  // それを入力の出力ダイジェストに持つ記録が変わるため。旧の値は 8ef7fba757a1fab987122c1a48b73a1049387ce4c6b7b17966ab36fb6cb13822・
  // 5ae7bf97d93262c003cda5c0dbc330f87a1b5d578ab8d8066d3195501eaf5138。上流の指紋は変えないので、#806 へ戻す照合の値は今までどおり）
  // Issue #875 で取り直した（検査の式の行の文を文書の式の文法に委ねて ids の全体・上流の指紋が変わり、checkpoint の版の末尾に
  // 段へ渡した文書の中身の指紋 `documents` を足したため。旧の値は `V12_STAGE_C1_RETRY_DIGESTS_BEFORE_875` に残し、checkpoint の
  // `ledger`・`ledger_upstream` を #875 の前の値に戻して `documents` を外せば一致することを試験で確かめる）
  // Issue #902 で取り直した（検査の式の行の規則の 2 セルだけを #875 の前の文に戻して since に履歴を足したので、ids の全体の
  // 指紋が変わり、t1-t2 の checkpoint の版と、それを入力の出力ダイジェストに持つ記録が変わるため。#875 へ戻す照合は今までどおり。
  // 旧の値は acefc5387ba2cafe19e9b4961a63f4a3d3e2c3909c59c2e74efada7dd7046b40・39cb8da2b27efe88b2fa7a2aeb47ca47ccf94339bf940476ef6e36b70d390ea7）
  // Issue #906 で取り直した（規則の 2 セルに比較を and・or・not で結んだ 1 つの入力の条件を足して since に履歴を足したので、
  // ids の全体・上流の指紋が変わり、t1-t2 の checkpoint の版と、それを入力の出力ダイジェストに持つ記録が変わるため）
  "b7b026df041ce7075ab25569a481a96ba9259d8aa49cc8cc6cae0bb9b832b2f5",
  "0248a9361133028327f863b6a596a0e5ec5ee487279329f65a900cc8c7eb2e80",
];

/** Issue #875 の前（417e14f だけの base）の同じ走りの記録と t1-t2 の checkpoint の SHA-256（旧の値） */
const V12_STAGE_C1_RETRY_DIGESTS_BEFORE_875: readonly string[] = [
  "1be3778ab239f95e3ce67f4f9bd0490207062e083279d26282eec2d43d769f0c",
  "e31d2d2988950c499b0583f3c5608190d539e3996db457aeb219eab58fa1364f",
];

/** Issue #816 の前（#806 の後）の同じ走りの記録と t1-t2 の checkpoint の SHA-256（旧の値） */
const V12_STAGE_C1_RETRY_DIGESTS_BEFORE_816: readonly string[] = [
  "d16c2b0cbb5a2b76ab7fa9b148aa97fe40d2b8c9afb12e0eed0fc2d7bfa4b7fe",
  "ffc47708d7a482d0fa256aa4fb2b61a5b315bf7add60be29cfef4ae18746af7e",
];

/** Issue #806 の前の同じ走りの記録と t1-t2 の checkpoint の SHA-256（旧の値。base 17f75fe） */
const V12_STAGE_C1_RETRY_DIGESTS_BEFORE_806: readonly string[] = [
  "96fa815fe904db51703079e76135d2ef3ee420bdcd1049847acbf9cb816273af",
  "3646122573cce8254ad727db2d194021b54e683dbf9f98166cbdd36faadbf92d",
];

/** Issue #735 の前の同じ走りの記録と t1-t2 の checkpoint の SHA-256（旧の値。#725 で取り直した値） */
const V12_STAGE_C1_RETRY_DIGESTS_BEFORE_735: readonly string[] = [
  "9e94a228cc565b2d77e210828065bfa74cc337bd6c05cab330e8bbdbd5b09a3d",
  "8cad6abfb8cd5659407e25934411c26fb9ca537adae3e88a6b4a9cd327258a5a",
];


/** Issue #725 の前の同じ走りの記録と t1-t2 の checkpoint の SHA-256（旧の値。base 354cc49 で測った値） */
const V12_STAGE_C1_RETRY_DIGESTS_BEFORE_725: readonly string[] = [
  "cdaf2ba05d4a63866abb54483e97cb6867e4a14ad7761d6e1c583a89b5472f2a",
  "da9ba01f59695d1ec5e5a5fca6816932c507717a4956ba176dc6dfcea3dd4321",
];

/**
 * Issue #725 の前（上流の台帳の見方の版 1。Issue #712）の部分の指紋。base 354cc49 の作業木で v1.2 の走りの t1-t2 の checkpoint の
 * ledger_upstream を測った値（新しいコードの出力から作っていない）
 */
const V12_UPSTREAM_BEFORE_725 = "f34e414b103df9a32f8ace0a248d6cc083c3c3a9e7b147e03739c17286c407ae";

/**
 * Issue #713 の前の同じ走りの記録と t1-t2 の checkpoint の SHA-256（旧の値。Issue #683）。v12-h3e の値：手 3d・3h が性質の台帳
 * （view-structure・existence の行）を変え、checkpoint の版の台帳の指紋（main 411b79c3… → fd0adc6d…）と、それを含む checkpoint の
 * 出力ダイジェストを載せた記録が変わるため。fa21c65（main）の値は 70fa16375b25456ffd357636934df2e702a1e1cd1ec472ad26724414a71acfc0・
 * 985a79f34387d6a673ea80594421610a3552c05d35ebef2436abbd57bc14d9ee（v12-h3e の checkpoint の指紋を main の値に置き換えると一致し、
 * 記録の差は checkpoint の output_digest の 1 欄だけであることを確かめた）
 */
const V12_STAGE_C1_RETRY_DIGESTS_BEFORE_713: readonly string[] = [
  "61b797c2965f0a53c7f9085301cd5f536bc7725470d177fd43103575fbe0d5f4",
  "8f0dc33c3bd0682ecfa8f6ef064608099b46acb627cff61977ca6b1d93af7018",
];

/**
 * 段の走り：C2 が 2 回落ちて止まる走りの記録の SHA-256（Issue #683）。Issue #735 で取り直した（論理の枠 L-v12-01 を 72 → 80 にして
 * 条件の記録の v12_call_limits の logical_calls が変わったため。C3 に届かないので v12_calls は変わらない。旧の値は
 * `V12_STAGE_C2_STOP_DIGESTS_BEFORE_735` に残し、`revert735` で戻せば一致することを試験で確かめる）
 *
 * Issue #748 で取り直した（ids on の段の走りの記録の末尾に実試行の行 `requests` と段全体の span `stage_spans` を足したため。
 * 旧の値は 4edd73d295d2105783e7da7cbe36ff0a3aa6c13c32e3b1436ca3ae79caf1ed91 で、`revert748` で 2 欄を外せば一致する）
 */
const V12_STAGE_C2_STOP_DIGESTS: readonly string[] = ["09f2f6ed6828f5c76c062fac1a65f3cfde01e4f4a01b8f9e548438f7608d7962"];

/** fa21c65（直す前）の段の走り：C2 が 2 回落ちて止まる走りの記録の SHA-256（Issue #683。Issue #735 の前の値） */
const V12_STAGE_C2_STOP_DIGESTS_BEFORE_735: readonly string[] = ["00443168d1b3bc21efa0d78604fe89bcea391c54e545a67db4e1d68f61eb7367"];

/** fa21c65（直す前）の v1.1a の段の走り：T1 が形で 1 度落ちてやり直しで通る走りの記録と t1-t2 の checkpoint の SHA-256（Issue #683） */
const V11A_STAGE_T1_RETRY_DIGESTS: readonly string[] = [
  "08aad2c4e1a7d947379fab165e80a5f6d40fac50b4c9f7e9d78a1e45ea9214be",
  "50dde03644297779f6259db18fe73422c80f2aaa48439be189ea472bfb93ec33",
];

/** v1.1a の段の走り（T1〜⑦）の記録・t1-t2・t2-b1 の checkpoint の SHA-256（直す前 bf68da8（#636 を載せ直した main）のコードで測った値。Issue #637） */
const V11A_STAGE_RUN_DIGESTS: readonly string[] = [
  "b3c10421fc24524bc0aa9ff8fa3655faf100ce6aa87a233be03a4ea6bb2fd141",
  "50dde03644297779f6259db18fe73422c80f2aaa48439be189ea472bfb93ec33",
  "0d3d1378e80402c9f7e6625191e1e9b4821b1a75a4872b62716bbc0e125eecb2",
];

/**
 * Issue #748 で足した段の走りの記録の欄 `requests`・`stage_spans` を外す（新しく足した欄を持つ ids on の段の走りの記録を、
 * 直す前の記録とバイト列で照らすため。ids off・一気通貫の記録は欄を持たないので何も起きない）
 */
function revert748(record: Record<string, unknown>): void {
  delete record["requests"];
  delete record["stage_spans"];
}

describe("旗 v12.ids の C3 の構造の検査の読み方（Issue #732）：一気通貫と段の走りの C3 の要求が同じ文を持ち、ids off の走りには無い", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const rsc02Of = (requests: readonly LlmStructuredRequest[]): readonly string[] =>
    requests.filter((request) => request.schemaName === SEMANTIC_CHECK_SCHEMA_NAME).map((request) => request.rules?.[1] ?? "");

  it("(4) 一気通貫（旗 ids on）と段の走り（name-table..semantic-check・ids on）の C3 の R-sc-02 は同じで読み方の文を含む。ids off の一気通貫・段の走りには無い", async () => {
    const whole = await runV11aCli({ dir: `${directory}/v12-ids-reading-whole`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    const stage = await runStageCli({ dir: `${directory}/v12-ids-reading-stage`, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: v12Head().slice(0, 5), pipeline: "v1.2" });
    expect(whole.code).toBe(EXIT_OK);
    expect(stage.code).toBe(EXIT_OK);
    const wholeRules = rsc02Of(whole.recording.structured);
    const stageRules = rsc02Of(stage.requests.map((text) => JSON.parse(text) as LlmStructuredRequest));
    expect(wholeRules).toHaveLength(1);
    expect(stageRules).toEqual(wholeRules);
    expect(wholeRules[0]).toContain(structuralReadingText());
    expect(wholeRules[0]).toBe(ruleTexts(semanticCheckRuleDefinitionsOf(ledgerModule.PROPERTY_LEDGER_VIEW_IDS, true))[1]);
    // ids off（台帳と探索は on）の走りは読み方の文を持たない
    const flags = { ledger: true, searchRepair: true, ids: false };
    vi.spyOn(ledgerModule, "fromPublicV12Flags").mockImplementation(() => flags);
    const wholeOff = await runV11aCli({
      dir: `${directory}/v12-ids-reading-whole-off`,
      calls: [structured(v11aT1(true)), structured(v11aJudgments()), structured(v11aTestSpec()), structured({ declaration: V11A_YAML }), structured(v11aJudgments())],
      pipeline: "v1.2",
    });
    const stageOff = await runStageCli({ dir: `${directory}/v12-ids-reading-stage-off`, args: ["--stage-end", "semantic-check"], calls: [structured(v11aT1(true)), structured(v11aJudgments())], pipeline: "v1.2" });
    const offRules = [...rsc02Of(wholeOff.recording.structured), ...rsc02Of(stageOff.requests.map((text) => JSON.parse(text) as LlmStructuredRequest))];
    expect(offRules).toHaveLength(2);
    for (const rule of offRules) {
      expect(rule).not.toContain(structuralReadingText());
      expect(rule).toBe(ruleTexts(semanticCheckRuleDefinitionsOf(PROPERTY_LEDGER_VIEW))[1]);
    }
  });
});

describe("部分の指紋の版 2（台帳の未対応の観測を上流の見方に足した。Issue #725）：記録と checkpoint の差は申告した 3 つの欄だけ", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Flags = { readonly ledger: boolean; readonly searchRepair: boolean; readonly ids: boolean };
  /** 走りの組（段の走り・一気通貫 × 旗の組） */
  const SCENARIOS: readonly { readonly name: string; readonly kind: "stage" | "whole"; readonly flags: Flags | null }[] = [
    { name: "段の走り・ids と ledger が on", kind: "stage", flags: null },
    { name: "段の走り・ids on・ledger off", kind: "stage", flags: { ledger: false, searchRepair: true, ids: true } },
    { name: "段の走り・ids off", kind: "stage", flags: { ledger: true, searchRepair: true, ids: false } },
    { name: "一気通貫・ids と ledger が on", kind: "whole", flags: null },
    { name: "一気通貫・ids on・ledger off", kind: "whole", flags: { ledger: false, searchRepair: true, ids: true } },
    { name: "一気通貫・ids off", kind: "whole", flags: { ledger: true, searchRepair: true, ids: false } },
  ];

  /** 1 つの組を流し、書いたファイルの SHA-256・checkpoint の部分の指紋・要求・要約・終了コードを返す */
  async function measure(scenario: (typeof SCENARIOS)[number], index: number) {
    if (scenario.flags !== null) {
      const flags = scenario.flags;
      vi.spyOn(ledgerModule, "fromPublicV12Flags").mockImplementation(() => flags);
    }
    const dir = `${directory}/v12-upstream-v2-${String(index)}`;
    const idsOff = scenario.flags?.ids === false;
    // Issue #732：ids on の C3 の要求は R-sc-02 に構造の検査の読み方の文を持ち、ids off は持たない。在る・無いを確かめてから外して照らす
    // （外した要求は #732 の前の要求とバイト列で同じ＝下の BEFORE の requests のまま）
    let semanticRequests = 0;
    const withoutC3Reading = (request: LlmStructuredRequest): LlmStructuredRequest => {
      if (request.schemaName !== SEMANTIC_CHECK_SCHEMA_NAME) return request;
      semanticRequests += 1;
      const rules = request.rules ?? [];
      expect(rules.some((text) => text.includes(structuralReadingText())), scenario.name).toBe(!idsOff);
      return { ...request, rules: rules.map((text) => text.replace(structuralReadingText(), "")) };
    };
    // ledger off の C1 の schema は計算の行に集計の欄を持たない（応答も持たせない）
    const head = scenario.flags?.ledger === false ? v12Head({ ...ledgerModule.PROPERTY_LEDGER_VIEW, aggregateKinds: [] }) : v12Head();
    let requests: unknown;
    let summary: string;
    let code: number;
    let written: readonly string[];
    if (scenario.kind === "stage") {
      const run = idsOff
        ? await runStageCli({ dir, args: ["--stage-end", "semantic-check"], calls: [structured(v11aT1(true)), structured(v11aJudgments())], pipeline: "v1.2" })
        : await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"], calls: head.slice(0, 5), pipeline: "v1.2" });
      requests = run.requests.map((text) => JSON.stringify(withoutC3Reading(JSON.parse(text) as LlmStructuredRequest)));
      summary = run.lines.at(-1) ?? "";
      code = run.code;
      written = run.written;
    } else {
      const calls = idsOff
        ? [structured(v11aT1(true)), structured(v11aJudgments()), structured(v11aTestSpec()), structured({ declaration: V11A_YAML }), structured(v11aJudgments())]
        : [...head, structured(v11aJudgments())];
      const run = await runV11aCli({ dir, calls, pipeline: "v1.2" });
      requests = { structured: run.recording.structured.map(withoutC3Reading), tools: run.recording.tools };
      // Issue #735：要約の v12_calls の C3 の束の欄を外して照らす（ids on の走りだけが持つ。外した要約は #735 の前と同じ）
      const revertedSummary = structuredClone(run.summary) as Record<string, any>;
      expect(revertedSummary["v12_calls"]?.["semantic_check"] !== undefined, scenario.name).toBe(!idsOff);
      revert735(revertedSummary);
      summary = JSON.stringify(revertedSummary);
      code = run.code;
      written = run.written;
    }
    expect(semanticRequests, scenario.name).toBeGreaterThan(0);
    // manifest の storage_unit は出力の場所（試験ごとの一時の場所）なので、目印に置き換えて照らす
    const textOf = async (path: string): Promise<string> => {
      const text = await fs.readFile(`${dir}/${path}`, "utf8");
      return path === BUNDLE_MANIFEST_FILE ? text.replaceAll(JSON.stringify(dir), JSON.stringify("<out>")) : text;
    };
    const files: Record<string, string> = {};
    // Issue #898：新しい診断（C2・C3 の形の拒否）はこの比較の対象外にする——追加の投影だけを除いた既存出力を
    // 直す前の値と照らす（固定値は上書きしない）
    for (const path of [...written].sort()) {
      if (path === STOP_DIAGNOSTICS_FILE) continue;
      files[path] = await sha256Hex(await textOf(path));
    }
    const upstream: Record<string, unknown> = {};
    for (const path of written.filter((name) => name.startsWith("stage-checkpoint-"))) {
      upstream[path] = (JSON.parse(await fs.readFile(`${dir}/${path}`, "utf8")) as Record<string, any>)["versions"]["ledger_upstream"];
    }
    const requestDigest = await sha256Hex(JSON.stringify(requests));
    const requestDigestWithoutFacts = await sha256Hex(JSON.stringify(withoutVocabularyFactsInRequests(requests)));
    return {
      textOf,
      written,
      files,
      upstream,
      requests: requestDigest,
      requestsWithoutVocabularyFacts: requestDigestWithoutFacts,
      summary: await sha256Hex(summary),
      code,
    };
  }

  /**
   * 直す前の値：base 354cc49（統合 v12-table。直す前の ledger.ts・names.ts・mapping.ts）に戻した作業木で、上の組を流して測った
   * SHA-256（書いたファイル〔manifest は storage_unit を目印に置き換えた本文〕・要求・要約の 1 行）と終了コード。新しいコードの出力
   * から作っていない。手で直さない（Issue #725）
   */
  const BEFORE: Readonly<Record<string, { readonly files: Readonly<Record<string, string>>; readonly requests: string; readonly summary: string; readonly code: number }>> = {
  "段の走り・ids と ledger が on": {
    files: {
      "diagnostics/table-rounds.json": "5be58b3cbaa9905f37fbbd9ce6fb5fd09f2db2e90ca8c4916eee3c179ebdd518",
      "stage-checkpoint-t1-t2.json": "da9ba01f59695d1ec5e5a5fca6816932c507717a4956ba176dc6dfcea3dd4321",
      "stage-run.json": "f96539e19275f83b51fc3108ccd051adf7bb781f47a6e186136c10358d9da36a",
    },
    requests: "dcfb2f82e1b00e16b8e8529b894762cb86fab11a4870d9e907b64a80949cf6bb",
    summary: "855a9d8d55150b082f06b89eccdd1e98dfa15b3a1c8f667e57354d3ca824e337",
    code: 0,
  },
  "段の走り・ids on・ledger off": {
    files: {
      "diagnostics/table-rounds.json": "654a783d66b53a393a47cafc1c6951c211383047056307857470c5716845ebc5",
      "stage-checkpoint-t1-t2.json": "27bcaadf71cdd59e9596514a9682bd972fd2deaa88ebdfce2279a757f03f8835",
      "stage-run.json": "6152f38be6a8ad6536373e084a1420ac8ce4d7526c0c6cc516a2b38832d35c65",
    },
    requests: "85c86dec759762a1fafab6166d88bbf51380638e7830a11fd8e2c5eb51bc8200",
    summary: "855a9d8d55150b082f06b89eccdd1e98dfa15b3a1c8f667e57354d3ca824e337",
    code: 0,
  },
  "段の走り・ids off": {
    files: {
      "stage-checkpoint-t1-t2.json": "b15ed78e1cd2deadd55780ce6ebef714272eecda23795c4e6a216ad714b122aa",
      "stage-run.json": "0f852e681763b54501bbbcb2b2f5914828cd9729f71a2d49050e87a07a4d273e",
    },
    requests: "26408ef9c0c70129c2144df8e8f839ed5252146be6ffcb5dea789bb6d7c8fdbb",
    summary: "855a9d8d55150b082f06b89eccdd1e98dfa15b3a1c8f667e57354d3ca824e337",
    code: 0,
  },
  "一気通貫・ids と ledger が on": {
    files: {
      "artifacts/app.spec.yaml": "c8fe455d81ff59f824563aceac4a41485197df08f46ff71af0ed9c496e75e363",
      "artifacts/arbitration.json": "934d0f70c5f8e7a2638e4f8ecd685291435ab62ccdde0da19d67ad402cf85a87",
      "artifacts/carry-over.json": "2d84a832ac76be55cfecc0faab4171394316b7086faecf00d7bec4a02fe1a0b5",
      "artifacts/correspondence.json": "0ec4b2bcae430811cbb114484336754ef7326b24543cbaf2103b2eea6c304c64",
      "artifacts/decl-check.json": "325e7cbdbbccee120e12ed6712bbdc7c93e25075194057bf173000bda6280546",
      "artifacts/design.json": "2e2e34a42d3e2318ec8ced24e989abed2ddea7188a1c34c66de9aa11b7a7774e",
      "artifacts/disputes.json": "8b6d71437a82a109d91942fe1e7a41a4c5287e7c0047f8b8dbbc1ad2160c547b",
      "artifacts/judge-advice.json": "980d2de899d653f3a10d2a2e044ba04268ab2f98cec69a28f0710754b6dcaa48",
      "artifacts/mappings.json": "57828b8f85a64f27f33908279deca1d151236df37322d1e32210f3e85c4c0aa0",
      "artifacts/name-table.json": "cf9676e8ed6f03b302816f5272a0d355df23c47e7d76ec99ea65a801aadb6f24",
      "artifacts/plan.json": "0ff2c269077514ddcd1dfd577552f0943b0848bda08524d71ed87870870309a2",
      "artifacts/requirements.json": "057b4c7e48db2131aaf4e62c418f77959828e937444bb9f6f35d80fe064327aa",
      "artifacts/search-repair.json": "aea2f8087861abeefc0269e976a466a9eb0feba25150525309f70d7cf0e3b38b",
      "artifacts/semantic-check.json": "7368b8db9144f328e89ae5ead95d856ad7d447c096384f0bcbcc1f1600d1a817",
      "artifacts/summary.json": "f63c2335030394c2e111840e5ed73f0721f692ed18c0b6c141aa829e86911955",
      "artifacts/test-spec.json": "fa52e701462e0ee5ee4f63488c3270a393865e7c78942f1501b7913429d0c6b1",
      "artifacts/test-suite.json": "118e057660c7142fcb95cc949b737ac29c70b75292a5fcd4c467a1f9b659735b",
      "artifacts/tests.json": "6a5d046101c09dcd4b7ffa9befa087ed1fe288656da2dc711c04cd00bd0ee679",
      "artifacts/unwritable.json": "7aa99d40265914de1263e06b9057bcfae145c301dcbee43ced959daae51cec93",
      "artifacts/verification-v11a.json": "433245dc099e6828d0b115141678e6e768c895524cce8172cab65acebfe411b3",
      "artifacts/verification.json": "23bb5181d89dfbf88f7681c357513c00744a41165eae273f427ca63070cafc39",
      "build-record.json": "ba72cd89a0989cc12ab676a73c1e37fe37d202476b7263a2c3e11d929523496a",
      "bundle-manifest.json": "ff37ebd9abce36a63412317351a81b09a1364db0cbaea7c51df9c9126b16baa9",
      "diagnostics/table-rounds.json": "5be58b3cbaa9905f37fbbd9ce6fb5fd09f2db2e90ca8c4916eee3c179ebdd518",
      "stage-checkpoint-t1-t2.json": "da9ba01f59695d1ec5e5a5fca6816932c507717a4956ba176dc6dfcea3dd4321",
      "stage-checkpoint-t2-b1.json": "770b203007c2ae91ee674bea0977d45e1693f6e0fde6c0cd934135faf89d76f9",
    },
    requests: "6b8bd7582dd0930257c228cb5566f014b721d36969b20d712bc9c40aef020e59",
    summary: "34995be74f75cfd12ba85667a0e1f4a5b9327367f2d2b9baeb97339ccc0a6e1b",
    code: 0,
  },
  "一気通貫・ids on・ledger off": {
    files: {
      "build-record.json": "557d87dcf3d8a5a63436ebf26a1dbe9150cca73a256109ae365e36adb319251e",
      "diagnostics/design.json": "ad9f70aebead04f7c61c2fe720891bcb4468e8677e4aa0ff325487bf5463db7c",
      "diagnostics/mappings.json": "6cd1f81d45fc5a8dcdf2c13f680b78c889871e66537d9b2913efb9ac8ee118ea",
      "diagnostics/materials.json": "e14f2b929c57a3669dd69c1865a627dfeac6128488131b0a4b28c9a5c5f00825",
      "diagnostics/table-rounds.json": "744fe6f44ae3a93b19f560b1626a324087aed155f9d90fe95d96c8115314f43b",
      "stage-checkpoint-t1-t2.json": "27bcaadf71cdd59e9596514a9682bd972fd2deaa88ebdfce2279a757f03f8835",
    },
    requests: "3af251ea9baa55848c88e8aa0e9c6a3f35a8e6a4c11e653718695f0e0ec85599",
    summary: "390f3d092dbcd7d93c1269d02bce5c61cefa658add774d2c2017081f4fa22e11",
    code: 1,
  },
  "一気通貫・ids off": {
    files: {
      "artifacts/app.spec.yaml": "c8fe455d81ff59f824563aceac4a41485197df08f46ff71af0ed9c496e75e363",
      "artifacts/arbitration.json": "934d0f70c5f8e7a2638e4f8ecd685291435ab62ccdde0da19d67ad402cf85a87",
      "artifacts/carry-over.json": "2d84a832ac76be55cfecc0faab4171394316b7086faecf00d7bec4a02fe1a0b5",
      "artifacts/correspondence.json": "0ec4b2bcae430811cbb114484336754ef7326b24543cbaf2103b2eea6c304c64",
      "artifacts/decl-check.json": "8f8b72d9f0265e5ca711f47b68c68d006bfe17152bbf9cc52fdc2bb9caa700ad",
      "artifacts/design.json": "57f7797b692e43add66c76e11f0a9a9fcbd9afcdef0e061e37e7868da8c755a4",
      "artifacts/disputes.json": "8b6d71437a82a109d91942fe1e7a41a4c5287e7c0047f8b8dbbc1ad2160c547b",
      "artifacts/judge-advice.json": "55639da2fb4cd75c81ef1338c63914a25e95ecb18c7bd5d2ebfd84dee4462d5e",
      "artifacts/mappings.json": "bd21c6d5f38a2add0ad01158cf7b082738098b42f86b6177b019e1739e4473c6",
      "artifacts/name-table.json": "1ba6b4f1d1587b3d451d4f34b27bd6f9b50023066e4f4098125868e3c2aac72e",
      "artifacts/plan.json": "0ff2c269077514ddcd1dfd577552f0943b0848bda08524d71ed87870870309a2",
      "artifacts/requirements.json": "057b4c7e48db2131aaf4e62c418f77959828e937444bb9f6f35d80fe064327aa",
      "artifacts/search-repair.json": "aea2f8087861abeefc0269e976a466a9eb0feba25150525309f70d7cf0e3b38b",
      "artifacts/semantic-check.json": "be4be78531638df843580ee880402d7291491763d6834e55ffdd34416423b1e6",
      "artifacts/summary.json": "6da50333cd726bde435dc23b0f556af6830621386361843fd50177641f7dac08",
      "artifacts/test-spec.json": "af638f5122e4b138c2b504caa78c21ab488cf45a727d9ba60082ba60e574e74a",
      "artifacts/test-suite.json": "aa0170b1fe98ea51df5590dd55a3b6418332ac9e0791f627523151d26dcc85f6",
      "artifacts/tests.json": "a41395cf78e146834e2c993d3c1da287e7c4de4e5869fb849c050b4ba5869a32",
      "artifacts/unwritable.json": "7aa99d40265914de1263e06b9057bcfae145c301dcbee43ced959daae51cec93",
      "artifacts/verification-v11a.json": "2cb132cc2ca9cda1454e42daccb40b487055cd3e59556160604d6b965e887a03",
      "artifacts/verification.json": "891ca9236cd68375c8d338f73ae0848579b46885f936f20664bdfc1e4e442a3e",
      "build-record.json": "e911360846430b8bc1d35ebd0005c71ee7b4544e858d4b5239058ed8dddbd677",
      "bundle-manifest.json": "ce64a497c63eb990491eb33fd44b78c6a340634875529fde18c0cda3fadd7c42",
    },
    requests: "d6c3a18b7e19b6e4f4bd97343a6b7979240381a186f7811ae2439e4db7be0b72",
    summary: "3224ccf3065f5c506cbd52fbe75fbcc3400f3603b7f71e11d0de71130c1a1da3",
    code: 0,
  },
  };
  const BEFORE_UPSTREAM = V12_UPSTREAM_BEFORE_725;
  /**
   * 要求が変わってよい組（旗 ids が on の 4 組。ledger が on は C2 のデータと規則、Issue #1089 は旗 ids の走りの
   * C1 の束 3 に語彙の事実を足した分。差は run.test.ts と下の「塊を外すと旧の値に戻る」照合が照らす）
   */
  const REQUESTS_CHANGED = new Set([
    "段の走り・ids と ledger が on",
    "段の走り・ids on・ledger off",
    "一気通貫・ids と ledger が on",
    "一気通貫・ids on・ledger off",
  ]);
  /**
   * Issue #1089：旗 ids の走りの C1 束 3 に語彙の事実（ranking-order）1 件を足したため、旗 ids on の 4 組の要求の
   * SHA-256 を取り直した値。旧の値は上の `BEFORE[..].requests` に残す
   */
  const REQUESTS_1089: Readonly<Record<string, string>> = {
    "段の走り・ids と ledger が on": "d6369756ff4d60a39233256829269bdc9a052b5280a5b8b961d35b98ecfcbf77",
    "段の走り・ids on・ledger off": "67772930ae4068422c5330c16a66bc1596f278537783280add785c65f4f0fb31",
    "一気通貫・ids と ledger が on": "9f9480f84bc3f88bbff6749301531fd7b49f9a1aafd14aa1d8e5654546aed164",
    "一気通貫・ids on・ledger off": "19c61be124c463a50a85c21b599c102297651242dff8a347c2593a55151bc91b",
  };
  /**
   * Issue #1089：上の要求から語彙の事実の塊だけを位置で外した値（変更前 df15bd0 の固定値）。旗 ids off と
   * ids on・ledger off の 4 組は上の `BEFORE[..].requests` と同じ値なので置かない。ids と ledger が on の 2 組は
   * それ以前の Issue の差を含むのでここに df15bd0 の値を固定する
   */
  const REQUESTS_WITHOUT_VOCABULARY_FACTS_1089: Readonly<Record<string, string>> = {
    "段の走り・ids と ledger が on": "bda6a9e99b0dfca99cdb2e162144fb982e4061909ba91d105c21872cf1686a11",
    "一気通貫・ids と ledger が on": "f1628c7278cc3203b7ca7cbca6e9557c9f40a8ba10046e806f5888549ecab270",
  };
  /**
   * 変わってよいファイル（申告した 3 つの欄を持つもの：t1-t2 の checkpoint と、それを宣言する記録）。Issue #735 で、版の call_limits の
   * 論理の枠を持つ t2-b1 の checkpoint、要約の v12_calls の C3 の束の欄を持つ納品物の要約と、その SHA-256 を載せる manifest を足した
   * （`revert735`・`revertBundleFiles735` で戻して照らす）
   */
  const MAY_CHANGE = new Set([
    stageCheckpointFile("t1-t2"),
    STAGE_RUN_RECORD_FILE,
    BUILD_CLI_RECORD_FILE,
    stageCheckpointFile("t2-b1"),
    "artifacts/summary.json",
    BUNDLE_MANIFEST_FILE,
  ]);

  it("段の走りと一気通貫の Build の記録の両方で、ids と ledger の on・off に依らず、t1-t2 の ledger_upstream と記録の output_digest だけを旧の値に戻すと直す前とバイト列で同じ。要約・終了コード・納品物・ほかの診断は不変、要求は ids と ledger が on の走りだけ変わる", async () => {
    const currentOffUpstream = await ledgerModule.upstreamLedgerSha256();
    const currentIdsUpstream = await ledgerModule.upstreamLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS);
    const currentOffLedger = await ledgerModule.propertyLedgerSha256();
    const currentIdsLedger = await ledgerModule.propertyLedgerSha256(ledgerModule.PROPERTY_LEDGER, V12_IDS_FLAGS);
    expect(currentOffUpstream).not.toBe(BEFORE_UPSTREAM);
    expect(currentIdsUpstream).not.toBe(currentOffUpstream);
    expect(currentIdsLedger).not.toBe(currentOffLedger);
    expect(Object.keys(BEFORE)).toEqual(SCENARIOS.map((scenario) => scenario.name));
    for (const [index, scenario] of SCENARIOS.entries()) {
      const run = await measure(scenario, index);
      // ids off の走りは off の値、ids on の走りは新しい ids の値を持つ（Issue #806）
      const idsRun = scenario.flags?.ids !== false;
      const before = BEFORE[scenario.name]!;
      expect(run.code, scenario.name).toBe(before.code);
      expect(run.summary, scenario.name).toBe(before.summary);
      expect(Object.keys(run.files), scenario.name).toEqual(Object.keys(before.files));
      if (REQUESTS_CHANGED.has(scenario.name)) {
        expect(run.requests, scenario.name).toBe(REQUESTS_1089[scenario.name]);
        expect(run.requests, scenario.name).not.toBe(before.requests);
      } else {
        expect(run.requests, scenario.name).toBe(before.requests);
      }
      // Issue #1089：語彙の事実の塊だけを位置で外すと、変更前 df15bd0 の固定値にそのまま戻る（旗 ids off は塊が無い）
      expect(run.requestsWithoutVocabularyFacts, scenario.name).toBe(
        REQUESTS_WITHOUT_VOCABULARY_FACTS_1089[scenario.name] ?? before.requests,
      );
      // 変わったファイルは申告した欄を持つものだけ
      for (const [path, digest] of Object.entries(run.files)) {
        if (digest !== before.files[path]) expect(MAY_CHANGE.has(path), `${scenario.name}: ${path}`).toBe(true);
      }
      // checkpoint の ledger_upstream は今の部分の指紋（t1-t2）か null（t2-b1）。旧の値に戻して出力ダイジェストを計算し直す
      const reverted: Record<string, string> = {};
      const digestOf = new Map<string, string>();
      for (const path of run.written.filter((name) => name.startsWith("stage-checkpoint-"))) {
        const text = await run.textOf(path);
        const checkpoint = JSON.parse(text) as Record<string, any>;
        expect(stageJsonText(checkpoint), path).toBe(text);
        expect(run.upstream[path], path).toBe(path === stageCheckpointFile("t1-t2") ? (idsRun ? currentIdsUpstream : currentOffUpstream) : null);
        // ids の走りは全ての境界で新しい全体の指紋を持つ（off の走りは off の値。Issue #806）
        expect(checkpoint["versions"]["ledger"], path).toBe(idsRun ? currentIdsLedger : currentOffLedger);
        // Issue #806：全体・上流の指紋を、base の CLI が記録していた off の値と旧の上流の値に戻す
        checkpoint["versions"]["ledger"] = currentOffLedger;
        if (checkpoint["versions"]["ledger_upstream"] !== null) checkpoint["versions"]["ledger_upstream"] = BEFORE_UPSTREAM;
        // Issue #875：旗 ids の走りの checkpoint だけが版の末尾に文書の中身の指紋 `documents` を持つ（off の走りは持たない）。外して照らす
        if (idsRun && checkpoint["versions"]["flags"]?.["ids"] === true) {
          expect(checkpoint["versions"]["documents"], path).toBe(await factory.documentsVersionOf(FIXTURE_DOCUMENTS));
          delete checkpoint["versions"]["documents"];
        } else {
          expect("documents" in checkpoint["versions"], path).toBe(false);
        }
        // Issue #735 で変わった論理の枠の値も旧の値に戻す（#725 の前の値と照らすため）
        revert735(checkpoint);
        digestOf.set(path, await stageOutputDigest(checkpoint));
        reverted[path] = await sha256Hex(stageJsonText(checkpoint));
      }
      // Issue #735：納品物の要約の C3 の束の欄を外し、manifest のその SHA-256 を計算し直す（ほかのファイルはそのまま）
      const bundleTexts = new Map(
        (await revertBundleFiles735(await Promise.all(run.written.map(async (path) => ({ path, text: await run.textOf(path) }))))).map((file) => [file.path, file.text] as const),
      );
      for (const path of run.written.filter((name) => !name.startsWith("stage-checkpoint-"))) {
        // Issue #898：新しい診断（stop-diagnostics）はこの比較の対象外（追加の投影だけを除いた既存出力を照らす）
        if (path === STOP_DIAGNOSTICS_FILE) continue;
        const text = await run.textOf(path);
        if (path !== STAGE_RUN_RECORD_FILE && path !== BUILD_CLI_RECORD_FILE) {
          reverted[path] = await sha256Hex(bundleTexts.get(path) ?? text);
          continue;
        }
        const record = JSON.parse(text) as Record<string, any>;
        // 段の走りの記録は字下げつき（stageJsonText）、Build だけの記録は 1 行の JSON。書いた形のまま書き戻す（往復で同じことを確かめる）
        const serialize = (value: unknown): string =>
          path === STAGE_RUN_RECORD_FILE ? stageJsonText(value) : `${JSON.stringify(value)}${text.endsWith("\n") ? "\n" : ""}`;
        expect(serialize(record), path).toBe(text);
        // Issue #735 で変わった論理の枠の値と C3 の束の欄も旧の値に戻す（#725 の前の値と照らすため）
        revert735(record);
        // Issue #748 で足した実試行の行・段全体の span を外す（ids on の段の走りの記録だけが持つ）
        revert748(record);
        for (const entry of (record["checkpoints"] ?? []) as { path: string; output_digest: string }[]) {
          expect(entry.output_digest, path).toBe(await stageOutputDigest(JSON.parse(await run.textOf(entry.path))));
          entry.output_digest = digestOf.get(entry.path) ?? "";
        }
        reverted[path] = await sha256Hex(serialize(record));
      }
      expect(reverted, scenario.name).toEqual(before.files);
      vi.restoreAllMocks();
    }
  });
});

describe("v1.2 の段の走りが ⑦ まで流したとき、判定した宣言を書いて記録で宣言する（工程ごとの評価 U3 の口。Issue #687）", () => {
  const readJson = async (path: string): Promise<Record<string, any>> => JSON.parse(await fs.readFile(path, "utf8")) as Record<string, any>;
  /** v1.2 の一気通貫の走り（境界の checkpoint と納品物を書く）。同じ台本の段の走りの入力と比較元 */
  async function wholeRun(name: string) {
    const calls = [...v12Head(), structured(v11aJudgments())];
    const whole = `${directory}/${name}`;
    await runV11aCli({ dir: whole, calls, pipeline: "v1.2" });
    return { calls, whole };
  }

  it("範囲 write..judge の完走：宣言のファイルが判定した宣言とバイト列で同じで、記録の SHA-256 と一致し、検証の数が一気通貫の検証の記録と同じ。manifest・納品物を書かない", async () => {
    const { calls, whole } = await wholeRun("u3-whole-a");
    const dir = `${directory}/u3-write-judge`;
    const run = await runStageCli({ dir, args: ["--stage-start", "write", "--stage-input", `${whole}/${stageCheckpointFile("t2-b1")}`], calls: calls.slice(6), pipeline: "v1.2" });
    expect(run.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(run.code).toBe(EXIT_OK);
    expect(run.written).toEqual([STAGE_DECLARATION_FILE, STAGE_RUN_RECORD_FILE]);
    const text = await fs.readFile(`${dir}/${STAGE_DECLARATION_FILE}`, "utf8");
    expect(text).toBe(V11A_YAML);
    // 一気通貫の納品物の宣言とバイト列で同じ
    expect(text).toBe(await fs.readFile(`${whole}/artifacts/app.spec.yaml`, "utf8"));
    const record = await stageRecordOf(dir);
    expect(record["stage_judge_verdict"]).toBe("full");
    expect(record["declaration"]).toEqual({ file: STAGE_DECLARATION_FILE, sha256: await sha256Hex(text), static_check_passed: true });
    // 既存の欄の並びは今のまま（v1.2 の欄の末尾に宣言と検証の数を足す。その後ろに探索の出来事の列と、Issue #748 で足した
    // 実試行の行・段全体の span）
    expect(Object.keys(record).slice(-6)).toEqual(["v12_calls", "declaration", "verification", "search_repair", "requests", "stage_spans"]);
    const verification = record["verification"] as Record<string, unknown>;
    const v11a = await readJson(`${whole}/${V11A_ARTIFACT_NAMES.verification}`);
    expect(verification).toEqual({
      table_sha256: v11a["table_sha256"],
      test_suite_sha256: v11a["test_suite_sha256"],
      declaration_sha256: v11a["declaration_sha256"],
      checked_declaration_sha256s: v11a["checked_declaration_sha256s"],
      decl_check: v11a["decl_check"],
      b3_misses: 0,
      c7_mismatches: 0,
      unresolved: 0,
      not_run: null,
      stop_reason: "completed",
      round_trips: 0,
    });
    expect(verification["declaration_sha256"]).toBe(await sha256Hex(text));
    // 納品物を書かない（manifest・artifacts の下・Build だけの記録が無い）
    await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    await expect(fs.readFile(`${dir}/artifacts/app.spec.yaml`, "utf8")).rejects.toThrow();
    expect(run.written.some((path) => path.startsWith("artifacts/"))).toBe(false);
    // 1 行の要約は直す前と同じ形
    expect(run.lines.at(-1)).toBe(JSON.stringify({ stage_pass: true, reached_stage: "judge", budget_scope: "stage-run", exit_code: EXIT_OK }));
    // 一気通貫の manifest は段の走りの宣言のファイルの名前を載せない
    expect(await fs.readFile(`${whole}/${BUNDLE_MANIFEST_FILE}`, "utf8")).not.toContain(STAGE_DECLARATION_FILE);
  });

  it("範囲 test-spec..judge でも同じ：宣言のファイルのバイト列と記録の宣言・検証の数が write..judge の走りと同じ", async () => {
    const { calls, whole } = await wholeRun("u3-whole-b");
    const fromB1 = `${directory}/u3-b-write`;
    await runStageCli({ dir: fromB1, args: ["--stage-start", "write", "--stage-input", `${whole}/${stageCheckpointFile("t2-b1")}`], calls: calls.slice(6), pipeline: "v1.2" });
    const fromT2 = `${directory}/u3-b-test-spec`;
    const run = await runStageCli({ dir: fromT2, args: ["--stage-start", "test-spec", "--stage-input", `${whole}/${stageCheckpointFile("t1-t2")}`], calls: calls.slice(5), pipeline: "v1.2" });
    expect(run.code).toBe(EXIT_OK);
    expect(run.written).toEqual([stageCheckpointFile("t2-b1"), STAGE_DECLARATION_FILE, STAGE_RUN_RECORD_FILE]);
    expect(await fs.readFile(`${fromT2}/${STAGE_DECLARATION_FILE}`, "utf8")).toBe(await fs.readFile(`${fromB1}/${STAGE_DECLARATION_FILE}`, "utf8"));
    const [a, b] = [await stageRecordOf(fromB1), await stageRecordOf(fromT2)];
    expect(b["declaration"]).toEqual(a["declaration"]);
    expect(b["verification"]).toEqual(a["verification"]);
  });

  it("⑦ に届かない走り（C2 で止めた走り・終了 T2'）と v1.1a の段の走りは、宣言のファイルを書かず記録に欄が無い", async () => {
    const c2 = `${directory}/u3-c2-stop`;
    const stopped = await runStageCli({ dir: c2, args: ["--stage-start", "vocabulary", "--stage-end", "judge"], calls: [...v12TableCalls().slice(0, 3), structured({ requirements: [] }), structured({ requirements: [] })], pipeline: "v1.2" });
    expect(stopped.code).toBe(EXIT_RUN_FAILED);
    const t2 = `${directory}/u3-t2-end`;
    await runStageCli({ dir: t2, args: ["--stage-end", "test-spec"], calls: v12Head().slice(0, 6), pipeline: "v1.2" });
    const v11a = `${directory}/u3-v11a`;
    const plain = await runStageCli({ dir: v11a, args: ["--stage-end", "judge"], calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(plain.code).toBe(EXIT_OK);
    for (const [dir, written] of [[c2, stopped.written], [v11a, plain.written]] as const) {
      expect(written).not.toContain(STAGE_DECLARATION_FILE);
      await expect(fs.readFile(`${dir}/${STAGE_DECLARATION_FILE}`, "utf8")).rejects.toThrow();
    }
    for (const dir of [c2, t2, v11a]) {
      const record = await stageRecordOf(dir);
      expect(record).not.toHaveProperty("declaration");
      expect(record).not.toHaveProperty("verification");
    }
  });

  /** 要件の文をそのまま根拠に写した B3' の拒否（ids の要件ごと） */
  const rejecting = (ids: readonly string[]) =>
    structured(v11aJudgments(Object.fromEntries(ids.map((id) => [id, ["mismatch", V11A_BASE_LIST.requirements.find((requirement) => requirement.id === id)?.text ?? ""] as const]))));
  /** C7 で r4 の 3 本（normal・abnormal・boundary。どれも同じ参照データで率 6 を期待する）が不一致になる宣言（率の式を変える） */
  const V11A_YAML_R4_BAD = V11A_YAML.replace("expression: base * 2", "expression: base * 3");
  /**
   * 探索の直しの経路（v1.2 の旗の組。B1 から先の台本）。`unresolved` ＝ 記録の verification.unresolved の期待値を台本から手で決めた値
   * （裁定の未解決 ∪ 最終版の C7 の未解決 ∪ 停滞で足した試験 ＋ 停滞のときの最終版の B3 の落ち）
   */
  const SEARCH_STOPS = [
    {
      name: "(a) 停滞",
      // 同じ拒否の版が 2 つ続けて採れず B1 を作り直し、作り直しのあとも 2 つ採れずに止める
      calls: (): RecordedCall[] => [
        structured({ declaration: V11A_YAML }), structured(v11aJudgments(V11A_REJECT_R3)),
        v11aRepairDone(), structured(v11aJudgments(V11A_REJECT_R3)),
        v11aRepairDone(), structured(v11aJudgments(V11A_REJECT_R3)),
        structured({ declaration: V11A_YAML }), structured(v11aJudgments(V11A_REJECT_R3)),
        v11aRepairDone(), structured(v11aJudgments(V11A_REJECT_R3)),
      ],
      stopReason: "stagnation",
      roundTrips: 3,
      code: EXIT_OK,
      // 裁定 0（主張なし）＋ 最終版（一番良い版＝最初の版。どの候補も同数で採らない）の C7 の未解決 0 ＋ 停滞で足す試験 0（最終版の C7 の
      // 不一致の行き先が 0 件）＋ B3 の落ち 0 ＝ 0
      c7: 0,
      unresolved: 0,
    },
    {
      name: "(a') 停滞（C7 の不一致が残る版）",
      // (a) と同じ形で、どの版も r4 の 3 本が C7 で不一致のまま、同じ拒否 R3 で採れずに止める（R3 の拒否は欄だけの直しに写せないので道具の直し）
      calls: (): RecordedCall[] => [
        structured({ declaration: V11A_YAML_R4_BAD }), structured(v11aJudgments(V11A_REJECT_R3)),
        { kind: "tools", response: { kind: "done", declaration: { declaration: V11A_YAML_R4_BAD, disputes: [] }, usage: undefined } },
        structured(v11aJudgments(V11A_REJECT_R3)),
        { kind: "tools", response: { kind: "done", declaration: { declaration: V11A_YAML_R4_BAD, disputes: [] }, usage: undefined } },
        structured(v11aJudgments(V11A_REJECT_R3)),
        structured({ declaration: V11A_YAML_R4_BAD }), structured(v11aJudgments(V11A_REJECT_R3)),
        { kind: "tools", response: { kind: "done", declaration: { declaration: V11A_YAML_R4_BAD, disputes: [] }, usage: undefined } },
        structured(v11aJudgments(V11A_REJECT_R3)),
      ],
      stopReason: "stagnation",
      roundTrips: 3,
      code: EXIT_OK,
      // 裁定 0（主張なし）＋ 最終版の C7 の未解決 0 ＋ **停滞で足す試験 3**（最終版の C7 の不一致 r4-normal・r4-abnormal・r4-boundary の行き先）
      // ＋ B3 の落ち 0 ＝ 3。停滞で足した分を含まなければ 0 になる
      c7: 3,
      unresolved: 3,
    },
    {
      name: "(b) 上限",
      // 拒否の数が 4 → 3 → 2 → 1 と減って採り、同数の 2 版が採れずに点検 6 を使い切る（拒否は直す手 4a に渡る R3 を含む）
      calls: (): RecordedCall[] => [
        structured({ declaration: V11A_YAML }), rejecting(["R1", "R2", "R3", "R4"]),
        v11aRepairDone(), rejecting(["R2", "R3", "R4"]),
        v11aRepairDone(), rejecting(["R3", "R4"]),
        v11aRepairDone(), rejecting(["R3"]),
        v11aRepairDone(), rejecting(["R3"]),
        v11aRepairDone(), rejecting(["R3"]),
      ],
      stopReason: "limit",
      roundTrips: 5,
      code: EXIT_OK,
      // 裁定 0（主張なし）＋ 最終版（拒否 R3 の 1 件の版）の C7 の未解決 0 ＋ 停滞でないので足さない ＝ 0
      c7: 0,
      unresolved: 0,
    },
    {
      name: "(c) 差し戻し",
      // B3' の拒否 → B5 の主張 → B5' が Plan へ戻す
      // 旗 ids の走りの試験 ID はコードが場合の順に振る（case: と連番。#625）。B5 の主張と B5' の裁定が指す r4-normal を同じ試験の ID に引き直す
      calls: (): RecordedCall[] => {
        const tests = (v11aTestSpec() as { readonly tests: readonly { readonly id: string; readonly target: { readonly requirementId: string } }[] }).tests.filter((test) => test.target.requirementId !== "R2");
        const index = tests.findIndex((test) => test.id === "r4-normal");
        // 見つからなければ落とす（case:0 などへ黙って化けない）
        expect(index, "r4-normal が T2 の場合に無い").toBeGreaterThanOrEqual(0);
        return JSON.parse(JSON.stringify(v11aReturnToPlan().slice(3)).replaceAll('"r4-normal"', `"case:${String(index + 1)}"`)) as RecordedCall[];
      },
      stopReason: "unresolved",
      roundTrips: 1,
      code: EXIT_RETURN_TO_PLAN,
      // 裁定の未解決 0（r4-normal は Plan へ戻す判断で、確定した仕様があるので未解決に落とさない）＋ 最終版の C7 の未解決 0 ＋ 停滞でない ＝ 0
      c7: 0,
      unresolved: 0,
    },
  ] as const;

  it.each(SEARCH_STOPS)("探索の直しの $name で止めた範囲 write..judge の走り：stop_reason・宣言のファイル（判定した宣言とバイト列で同じ・SHA が記録と一致）・記録の欄が同じ台本の一気通貫と同じで、manifest が無く、終了コードは今までどおり", async (scenario) => {
    const { whole } = await wholeRun(`u3-search-src-${scenario.stopReason}`);
    const head = [...v12Head(), structured(v11aJudgments())].slice(0, 6);
    // 同じ台本の一気通貫（比較元の検証の記録・要約・宣言）
    const reference = `${directory}/u3-search-ref-${scenario.stopReason}`;
    const full = await runV11aCli({ dir: reference, calls: [...head, ...scenario.calls()], pipeline: "v1.2" });
    expect(full.summary["stop_reason"], JSON.stringify(full.summary)).toBe(scenario.stopReason);
    const dir = `${directory}/u3-search-${scenario.stopReason}`;
    const run = await runStageCli({ dir, args: ["--stage-start", "write", "--stage-input", `${whole}/${stageCheckpointFile("t2-b1")}`], calls: scenario.calls(), pipeline: "v1.2" });
    expect(run.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
    expect(run.clientErrors).toEqual([]);
    expect(run.code).toBe(scenario.code);
    expect(run.written).toEqual([STAGE_DECLARATION_FILE, STAGE_RUN_RECORD_FILE]);
    const text = await fs.readFile(`${dir}/${STAGE_DECLARATION_FILE}`, "utf8");
    // 判定した宣言（一気通貫の納品物の宣言＝一番良い版）とバイト列で同じ
    expect(text).toBe(await fs.readFile(`${reference}/artifacts/app.spec.yaml`, "utf8"));
    const record = await stageRecordOf(dir);
    expect(record["return_to_plan"]).toBe(scenario.stopReason === "unresolved");
    expect(record["stage_judge_verdict"]).toBe(full.summary["verdict"]);
    expect(record["declaration"]).toEqual({ file: STAGE_DECLARATION_FILE, sha256: await sha256Hex(text), static_check_passed: true });
    const verification = record["verification"] as Record<string, unknown>;
    const v11a = await readJson(`${reference}/${V11A_ARTIFACT_NAMES.verification}`);
    const repairs = (full.summary["stages"] as readonly { readonly stage: string }[]).filter((entry) => entry.stage === "repair").length;
    expect(verification).toMatchObject({
      table_sha256: v11a["table_sha256"],
      test_suite_sha256: v11a["test_suite_sha256"],
      declaration_sha256: await sha256Hex(text),
      checked_declaration_sha256s: v11a["checked_declaration_sha256s"],
      decl_check: v11a["decl_check"],
      b3_misses: 0,
      c7_mismatches: scenario.c7,
      not_run: null,
      stop_reason: scenario.stopReason,
    });
    expect(v11a["declaration_sha256"]).toBe(verification["declaration_sha256"]);
    expect(verification["round_trips"]).toBe(repairs);
    expect(verification["round_trips"]).toBe(scenario.roundTrips);
    expect(verification["unresolved"]).toBe(scenario.unresolved);
    // 納品物を書かない
    await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    expect(run.written.some((path) => path.startsWith("artifacts/"))).toBe(false);
  });
});

describe("封筒の枝は段が渡した schema と深く等しい（実 adapter・偽物の fetch。Issue #549 の直し）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 封筒に載る段は、起動時に組んだ封筒ではなく、その走りの段の schema（旗 on は台帳から導いたもの）で送る。
  // 段の検証と、モデルに届く形がずれる共通の原因を、送信の body で塞ぐ（旗 off・on・v1 の全段）。
  const v11aStages = STAGE_ENVELOPE_ENTRIES_V11A.map((entry) => entry.stage);

  // 旗 ids の走りの試験 ID はコードが場合の順に振る（case: と連番。#625）。B5 の主張と ⑥' の裁定が指す r4-normal を同じ試験の ID に引き直す
  const v12ReturnToPlan = (): RecordedCall[] => {
    const tests = (v11aTestSpec() as { readonly tests: readonly { readonly id: string; readonly target: { readonly requirementId: string } }[] }).tests.filter((test) => test.target.requirementId !== "R2");
    const index = tests.findIndex((test) => test.id === "r4-normal");
    // 見つからなければ落とす（case:0 などへ黙って化けない）
    expect(index, "r4-normal が T2 の場合に無い").toBeGreaterThanOrEqual(0);
    const caseId = `case:${String(index + 1)}`;
    return [...v12Head(), ...(JSON.parse(JSON.stringify(v11aReturnToPlan().slice(4)).replaceAll('"r4-normal"', `"${caseId}"`)) as RecordedCall[])];
  };

  /**
   * 走りの段の要求を、入口が作った adapter の封筒で送り直した組（`--pipeline v1.2` は v1.2 の封筒。Issue #588。旗 ids が on の
   * v1.2 は識別子 v1.2-ids。Issue #682）
   */
  async function exchangesOfRun(run: Awaited<ReturnType<typeof runV11aCli>>, pipeline: "v1.1a" | "v1.2" = "v1.1a"): Promise<WireExchange[]> {
    const options = run.makeClient.mock.calls[0]?.[0];
    expect(options).toMatchObject({ envelope: pipeline === "v1.2" ? "v1.2-ids" : pipeline });
    return sentExchangesOf(run.recording.structured, options?.envelope);
  }

  /** 完走と差し戻しの道（`--pipeline` ごとの応答の列） */
  const routesOf = (pipeline: "v1.1a" | "v1.2") => [
    { name: "complete", calls: [...(pipeline === "v1.2" ? v12Head() : v11aHead()), structured(v11aJudgments())] },
    { name: "return", calls: pipeline === "v1.2" ? v12ReturnToPlan() : v11aReturnToPlan() },
  ];

  for (const pipeline of ["v1.1a", "v1.2"] as const) {
    it(`${pipeline}：完走と差し戻しの道で、封筒に載る全段の送信の枝が段の schema と等しい`, async () => {
      const seen = new Set<string>();
      for (const route of routesOf(pipeline)) {
        const run = await runV11aCli({ dir: `${directory}/wire-${pipeline}-${route.name}`, calls: route.calls, pipeline });
        const exchanges = await exchangesOfRun(run, pipeline);
        expect(exchanges.length, route.name).toBeGreaterThan(0);
        for (const exchange of exchanges) {
          expectSentSchemaIsStageSchema(exchange);
          seen.add(exchange.request.schemaName);
        }
      }
      // 封筒に載る全段を照らした（v1.2 は旗 v12.ids で T1 を呼ばず、C1 の 3 束と C2 を呼ぶ。Issue #593）
      const expected = pipeline === "v1.2" ? STAGE_ENVELOPE_ENTRIES_V12_IDS.map((entry) => entry.stage).filter((stage) => stage !== "name-table") : v11aStages;
      const envelopeStages = pipeline === "v1.2" ? STAGE_ENVELOPE_ENTRIES_V12_IDS.map((entry) => entry.stage) : v11aStages;
      expect([...seen].filter((stage) => envelopeStages.includes(stage)).sort()).toEqual([...expected].sort());
    });
  }

  // ── 封筒に載らない段の名前の許可の一覧（Issue #590）──────────────────────────────
  //
  // 構造化出力に使う schema の名前は、その経路の封筒に載っているか、封筒の外で送る段の許可の一覧にある。
  // どちらにも無い名前は、封筒の枝が無いまま段の schema を直に送る段（adapter は封筒に載らない名前をそのまま送る）で、
  // 段の検証と送る形のずれ（v12-cmp2 の型）が封筒の試験の外に出る。段を足すときは、封筒に載せるか、ここに理由つきで足す。
  const OUTSIDE_ENVELOPE_STAGES: Readonly<Record<string, string>> = {
    "judge-answers": "判定の口（J2・J4）。応答は判定の答えの写像で、段の応答の封筒を使わない",
    [FIELD_REPAIR_SCHEMA_NAME]: "手 4b の欄だけの直し。要素ごとの置き換えを返す段で、封筒の外で送る",
  };

  /** 観測した名前のうち、封筒の一覧にも許可の一覧にも無いもの */
  const unlistedNames = (observed: Iterable<string>, envelopeStages: readonly string[]): string[] =>
    [...new Set(observed)].filter((name) => !envelopeStages.includes(name) && !Object.hasOwn(OUTSIDE_ENVELOPE_STAGES, name)).sort();

  it("許可の一覧が認めるのは、一覧に書いた 2 名だけ（継承したプロパティの名前は許可しない。Issue #590 の直し）", () => {
    expect(Object.keys(OUTSIDE_ENVELOPE_STAGES).sort()).toEqual(["judge-answers", FIELD_REPAIR_SCHEMA_NAME].sort());
    expect(unlistedNames(["judge-answers", FIELD_REPAIR_SCHEMA_NAME], [])).toEqual([]);
    // `in` なら原型の鎖から通ってしまう名前を、未許可として検出する
    expect(unlistedNames(["toString", "constructor", "__proto__", "hasOwnProperty"], [])).toEqual(
      ["__proto__", "constructor", "hasOwnProperty", "toString"],
    );
  });

  for (const pipeline of ["v1.1a", "v1.2"] as const) {
    it(`${pipeline}：完走と差し戻しの走りで観測した構造化出力の名前は、封筒の一覧か許可の一覧にある。許可に無い名前を足した段は落ちる`, async () => {
      const envelopeStages = (pipeline === "v1.2" ? STAGE_ENVELOPE_ENTRIES_V12_IDS : STAGE_ENVELOPE_ENTRIES_V11A).map((entry) => entry.stage);
      const observed = new Set<string>();
      for (const route of routesOf(pipeline)) {
        const run = await runV11aCli({ dir: `${directory}/names-${pipeline}-${route.name}`, calls: route.calls, pipeline });
        for (const request of run.recording.structured) observed.add(request.schemaName);
      }
      expect(observed.size).toBeGreaterThan(0);
      expect(unlistedNames(observed, envelopeStages)).toEqual([]);
      // 二点測定：許可の一覧に無い名前を 1 つ足した偽物の段は、同じ照合で落ちる
      expect(unlistedNames([...observed, "stage-not-listed"], envelopeStages)).toEqual(["stage-not-listed"]);
    });
  }

  it("v1.2：送信の body の C1 の束 3 の枝の計算に aggregate があり（ids on は T1 を呼ばない。Issue #593）、v1.1a の T1 の枝には無い", async () => {
    const typeOf = (exchanges: readonly WireExchange[]) => {
      const exchange = exchanges.find((candidate) => candidate.request.schemaName === "name-table");
      expect(exchange).toBeDefined();
      const branch = sentBranchOf(exchange as WireExchange) as {
        readonly properties: { readonly rows: { readonly items: { readonly properties: { readonly type: { readonly required: readonly string[]; readonly properties: Record<string, unknown> } } } } };
      };
      return branch.properties.rows.items.properties.type;
    };
    const on = await runV11aCli({ dir: `${directory}/wire-t1-on`, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    const onExchanges = await exchangesOfRun(on, "v1.2");
    expect(onExchanges.some((candidate) => candidate.request.schemaName === "name-table")).toBe(false);
    const behaviors = onExchanges.find((candidate) => candidate.request.schemaName === "vocabulary-behaviors");
    expect(behaviors).toBeDefined();
    const computation = (sentBranchOf(behaviors as WireExchange) as {
      readonly properties: { readonly computations: { readonly items: { readonly required: readonly string[]; readonly properties: Record<string, unknown> } } };
    }).properties.computations.items;
    expect(computation.properties).toHaveProperty("aggregate");
    expect(computation.required).toContain("aggregate");
    const off = await runV11aCli({ dir: `${directory}/wire-t1-off`, calls: [...v11aHead(), structured(v11aJudgments())] });
    const offType = typeOf(await exchangesOfRun(off));
    expect(offType.properties).not.toHaveProperty("aggregate");
    expect(offType.required).not.toContain("aggregate");
  });

  it("v1：封筒に載る段の送信の枝が段の schema と等しく、送る封筒は起動時の定数のまま", async () => {
    const recording = createRecordingClient(recordedRun());
    const makeClient = vi.fn((_options: { readonly envelope?: EnvelopeId }) => recording.client);
    const code = await runCli({
      argv: ["--", "request.txt", "--out", `${directory}/wire-v1`],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient,
      log: () => undefined,
    });
    expect(code).toBe(EXIT_OK);
    const exchanges = await sentExchangesOf(recording.structured, makeClient.mock.calls[0]?.[0].envelope);
    const v1Stages = STAGE_ENVELOPE_ENTRIES.map((entry) => entry.stage);
    const enveloped = exchanges.filter((exchange) => v1Stages.includes(exchange.request.schemaName));
    expect(enveloped.length).toBeGreaterThan(0);
    for (const exchange of exchanges) expectSentSchemaIsStageSchema(exchange);
    for (const exchange of enveloped) {
      expect((exchange.body["text"] as { readonly format: unknown }).format).toEqual({
        type: "json_schema",
        name: ENVELOPE_SCHEMA_NAME,
        schema: ENVELOPE_SCHEMA,
        strict: true,
      });
    }
  });

  /** 送った body の `text.format`（名前と schema） */
  const formatOf = (exchange: WireExchange) =>
    (exchange.body["text"] as { readonly format: { readonly name: string; readonly schema: Record<string, unknown> } }).format;

  it("v1.2：完走と差し戻しの道で、封筒に載る段（T1 を除く 9 段）すべての送信の名前と schema のバイト列が同じで、名前が stage-envelope-v12・schema が識別子 v1.2-ids の封筒（Issue #588・#593・#682）", async () => {
    // v1.1α の 6 段に旗 v12.ids の C1 の 3 束と C2 を足した 10 段。ids on の走りは T1 を呼ばない
    const v12Stages = STAGE_ENVELOPE_ENTRIES_V12_IDS.map((entry) => entry.stage).filter((stage) => stage !== "name-table");
    expect(STAGE_ENVELOPE_ENTRIES_V12_IDS).toHaveLength(10);
    expect(v12Stages).toHaveLength(9);
    const seen = new Set<string>();
    const sent = new Set<string>();
    for (const route of routesOf("v1.2")) {
      const run = await runV11aCli({ dir: `${directory}/wire-one-v12-${route.name}`, calls: route.calls, pipeline: "v1.2" });
      const exchanges = await exchangesOfRun(run, "v1.2");
      for (const exchange of exchanges) {
        expectSentSchemaIsStageSchema(exchange);
        const format = formatOf(exchange);
        if (!STAGE_ENVELOPE_ENTRIES_V12_IDS.some((entry) => entry.stage === exchange.request.schemaName)) {
          // 封筒に載らない口（判定の口など）は、その schema をそのまま送る
          expect(format.name, exchange.request.schemaName).toBe(exchange.request.schemaName);
          continue;
        }
        expect(format.name, exchange.request.schemaName).toBe("stage-envelope-v12");
        expect(format.schema, exchange.request.schemaName).toEqual(ENVELOPE_SCHEMA_V12_IDS);
        sent.add(JSON.stringify({ name: format.name, schema: format.schema }));
        seen.add(exchange.request.schemaName);
      }
    }
    // 9 段を照らし、全段の送信が 1 種類の前置き（名前と schema のバイト列）
    expect([...seen].sort()).toEqual([...v12Stages].sort());
    expect(sent.size).toBe(1);
  });

  it("v1.1a：同じ道の送信の封筒は直す前と同じ（名前 stage-envelope-v11a・schema が v1.1α の封筒の定数。Issue #588）", async () => {
    const seen = new Set<string>();
    for (const route of routesOf("v1.1a")) {
      const run = await runV11aCli({ dir: `${directory}/wire-same-v11a-${route.name}`, calls: route.calls });
      for (const exchange of await exchangesOfRun(run, "v1.1a")) {
        if (!v11aStages.includes(exchange.request.schemaName)) continue;
        expect(exchange.body["text"], exchange.request.schemaName).toEqual({
          format: { type: "json_schema", name: ENVELOPE_SCHEMA_NAME_V11A, schema: ENVELOPE_SCHEMA_V11A, strict: true },
        });
        expect(JSON.stringify(formatOf(exchange).schema)).toBe(JSON.stringify(ENVELOPE_SCHEMA_V11A));
        seen.add(exchange.request.schemaName);
      }
    }
    expect([...seen].sort()).toEqual([...v11aStages].sort());
  });
});

describe("--pipeline を省いた走りは v1 のまま（Issue #511）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("makeClient の options に envelope が無く、要約の prompt_version が v1", async () => {
    const dir = `${directory}/v1-default`;
    const recording = createRecordingClient(recordedRun());
    const makeClient = vi.fn((_options: Record<string, unknown>) => recording.client);
    const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const lines: string[] = [];
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(EXIT_OK);
    expect(v11aSpy).not.toHaveBeenCalled();
    expect(makeClient.mock.calls[0]).toEqual([{ apiKey: "sk-FAKE", model: "gpt-6-luna", effort: "high" }]);
    expect(makeClient.mock.calls[0]?.[0]).not.toHaveProperty("envelope");
    const summary = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    expect(summary["prompt_version"]).toBe("v1");
    expect(summary).not.toHaveProperty("v12_flags");
    expect(summary).not.toHaveProperty("v12_calls");
  });
});

// ── 比較元のバイトの記録（手元の入口の分。v1.1α A6・Issue #511）────────────────────

interface CliBaselineFixture {
  readonly procedure: readonly string[];
  readonly baseCommit: string;
  readonly definitions: BaselineCliScenarios;
  readonly captures: readonly BaselineCliCapture[];
}

const cliBaseline = JSON.parse(
  await fs.readFile(new URL("./__fixtures__/baseline-2cd1586/cli.json", import.meta.url).pathname, "utf8"),
) as CliBaselineFixture;

describe("--pipeline を省いた入口は、凍結した比較元（2cd1586）のバイトの記録と同じ（Issue #511）", () => {
  it("記録に 4 経路（完走・修復あり・早期停止・差し戻し）・取り方の手順・比較元の完全な SHA がある", () => {
    expect(cliBaseline.baseCommit).toBe("2cd1586f856fb1cdecf75ef035826cbffe539e69");
    expect(cliBaseline.procedure.length).toBeGreaterThan(0);
    expect(cliBaseline.procedure.join("\n")).toContain(cliBaseline.baseCommit);
    expect(cliBaseline.captures.map((capture) => capture.name)).toEqual([
      "complete",
      "repair",
      "early-stop",
      "return-to-plan",
    ]);
    // 4 経路は、それぞれの終わり方になっている（完走・修復ありは 0、早期停止は 1、差し戻しは 3）
    expect(cliBaseline.captures.map((capture) => capture.exitCode)).toEqual([
      EXIT_OK,
      EXIT_OK,
      EXIT_RUN_FAILED,
      EXIT_RETURN_TO_PLAN,
    ]);
    const repair = cliBaseline.captures[1]!.requests as readonly { readonly tools?: unknown }[];
    expect(repair.some((body) => body.tools !== undefined)).toBe(true);
    expect(cliBaseline.captures[2]!.manifest).toBeNull();
  });

  it("記録の JSON に鍵の値・題材の言葉が無い", async () => {
    const text = await fs.readFile(
      new URL("./__fixtures__/baseline-2cd1586/cli.json", import.meta.url).pathname,
      "utf8",
    );
    for (const word of ["baseline-fake-key", "sk-", "Bearer", ...ACCEPTANCE_MATERIAL_WORDS]) {
      expect(text.includes(word), word).toBe(false);
    }
  });

  it("4 経路を同じ道具で候補に流すと、body・全ファイルの SHA-256 と manifest・要約・終了コードが記録と深く等しい", async () => {
    const captures = await captureCliBaseline(factory, cliBaseline.definitions);
    expect(captures).toHaveLength(cliBaseline.captures.length);
    for (const [index, capture] of captures.entries()) {
      const expected = cliBaseline.captures[index]!;
      // 経路ごとに比べる（落ちたときにどの経路かが分かる）。最後に全体も深く等しいことを確かめる
      expect(capture.clientOptions, capture.name).toEqual(expected.clientOptions);
      expect(capture.requests, capture.name).toEqual(expected.requests);
      expect(capture.files, capture.name).toEqual(expected.files);
      expect(capture.manifest, capture.name).toEqual(expected.manifest);
      expect(capture.summary, capture.name).toBe(expected.summary);
      expect(capture.exitCode, capture.name).toBe(expected.exitCode);
    }
    expect(captures).toEqual(cliBaseline.captures);
    // v1 の走りでは makeClient の options に envelope が無い
    for (const capture of captures) {
      for (const options of capture.clientOptions) expect(options, capture.name).not.toHaveProperty("envelope");
    }
  });
});

// ── 段単位の実行口（Issue #544）：旗を省いた v1.1α の走りは、直す前の記録とバイト列で同じ ──────────────

/** 直す前の v1.1α の走りの記録の 1 経路 */
interface V11aBeforeCapture {
  readonly name: string;
  /** `makeClient` に渡った options（鍵を除く） */
  readonly clientOptions: readonly unknown[];
  /** LLM への要求の列（種別・schema 名・締切の合図を外した要求の JSON の SHA-256） */
  readonly requests: readonly { readonly kind: string; readonly schemaName: string | null; readonly sha256: string }[];
  /** 入口が書いた全ファイル（`--out` からの相対パス。書いた順） */
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly sizeBytes: number }[];
  /** 出した行（最後の行が要約） */
  readonly lines: readonly string[];
  readonly exitCode: number;
}

/** 直す前の記録を取る経路（合成の応答。題材は v1.1α の共通の題材） */
const V11A_BEFORE_SCENARIOS: readonly { readonly name: string; readonly calls: () => readonly RecordedCall[] }[] = [
  { name: "complete", calls: () => [...v11aHead(), structured(v11aJudgments())] },
  { name: "early-stop", calls: () => [v11aBadDraftCall(), v11aBadDraftCall()] },
  { name: "return-to-plan", calls: () => v11aReturnToPlan() },
  {
    name: "stagnation",
    calls: () => [
      ...v11aHead(),
      structured(v11aJudgments({ R3: ["mismatch", "金額が 0 より大きい項目だけ"] })),
      { kind: "tools", response: { kind: "done", declaration: { declaration: V11A_YAML, disputes: [] }, usage: undefined } },
      structured(v11aJudgments({ R3: ["mismatch", "金額が 0 より大きい項目だけ"] })),
    ],
  },
];

/** 要求から締切の合図（値を持たない）を外して JSON にする */
const requestText = (request: object): string => {
  const { signal: _signal, ...rest } = request as { readonly signal?: unknown };
  return JSON.stringify(rest);
};

/** 照合ありの偽物が投げた誤りを残してから投げ直す（入口は誤りを終了コードに畳むので、照合で落ちたことを外から見る） */
async function keepingErrors<T>(errors: unknown[], call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    errors.push(error);
    throw error;
  }
}

/**
 * 旗を省いた `--pipeline v1.1a --plan-file` を 1 経路流し、観測した値を返す（ファイルは手元の写像で閉じる）。
 * 偽物は記録を要求の schema に照らす（Issue #590）。偽物が投げた誤りは `clientErrors` に残す（記録との比較には入れない）
 */
async function captureV11aCli(
  entry: typeof runCli,
  scenario: (typeof V11A_BEFORE_SCENARIOS)[number],
  clientErrors: unknown[] = [],
): Promise<V11aBeforeCapture> {
  const planText = JSON.stringify(await v11aEnvelope());
  const recording = createCheckedRecordingClient(scenario.calls());
  const order: { readonly kind: "structured" | "tools"; readonly request: object }[] = [];
  const client: LlmClient = {
    async callStructured<T>(request: LlmStructuredRequest) {
      order.push({ kind: "structured", request });
      return keepingErrors(clientErrors, () => recording.client.callStructured<T>(request));
    },
    async callWithTools(request) {
      order.push({ kind: "tools", request });
      return keepingErrors(clientErrors, () => recording.client.callWithTools(request));
    },
  };
  const clientOptions: unknown[] = [];
  const written: { readonly path: string; readonly text: string }[] = [];
  const lines: string[] = [];
  const exitCode = await entry({
    argv: ["--", "request.txt", "--out", "out", "--pipeline", "v1.1a", "--plan-file", "plan.json"],
    env: { [API_KEY_ENV]: "sk-FAKE" },
    readFile: async (path) => (path === "plan.json" ? planText : V11A_SOURCE),
    writeFile: async (path, text) => {
      written.push({ path: path.slice("out/".length), text });
    },
    makeDirectory: async () => {},
    loadDocuments: async () => FIXTURE_DOCUMENTS,
    makeClient: (options) => {
      clientOptions.push(Object.fromEntries(Object.entries(options).filter(([key]) => key !== "apiKey")));
      return client;
    },
    makeLlmJudge: () => v11aJudge(),
    now: () => 0,
    log: (line) => lines.push(line),
  });
  return {
    name: scenario.name,
    clientOptions,
    requests: await Promise.all(
      order.map(async ({ kind, request }) => ({
        kind,
        schemaName: kind === "structured" ? (request as LlmStructuredRequest).schemaName : null,
        sha256: await sha256Hex(requestText(request)),
      })),
    ),
    files: await Promise.all(
      written.map(async (file) => ({
        path: file.path,
        sha256: await sha256Hex(file.text),
        sizeBytes: new TextEncoder().encode(file.text).length,
      })),
    ),
    lines,
    exitCode,
  };
}

interface V11aBeforeFixture {
  readonly procedure: readonly string[];
  readonly baseCommit: string;
  readonly captures: readonly V11aBeforeCapture[];
}

const v11aBefore = JSON.parse(
  await fs.readFile(new URL("./__fixtures__/v11a-before-stage-range/run.json", import.meta.url).pathname, "utf8"),
) as V11aBeforeFixture;

describe("旗を省いた v1.1α の走りは、直す前（fb9e122）の記録とバイト列で同じ（Issue #544）", () => {
  it("記録に 4 経路（完走・早期停止・差し戻し・停滞）と取り方の手順・直す前の完全な SHA がある", () => {
    expect(v11aBefore.baseCommit).toBe("fb9e122a81fd35a34d64a22865d7b744ffbcd9c8");
    expect(v11aBefore.procedure.join("\n")).toContain(v11aBefore.baseCommit);
    expect(v11aBefore.captures.map((capture) => capture.name)).toEqual(V11A_BEFORE_SCENARIOS.map((scenario) => scenario.name));
    expect(v11aBefore.captures.map((capture) => capture.exitCode)).toEqual([
      EXIT_OK,
      EXIT_RUN_FAILED,
      EXIT_RETURN_TO_PLAN,
      EXIT_OK,
    ]);
  });

  it("4 経路を候補の入口に流すと、要求の列・全ファイルの SHA-256・出した行・終了コードが記録と深く等しく、checkpoint を書かない", async () => {
    for (const [index, scenario] of V11A_BEFORE_SCENARIOS.entries()) {
      const clientErrors: unknown[] = [];
      const capture = await captureV11aCli(runCli, scenario, clientErrors);
      const expected = v11aBefore.captures[index]!;
      // 記録は要求の schema に照らして通る（照らさないのは理由つきの unchecked だけ。Issue #590）
      expect(clientErrors, scenario.name).toEqual([]);
      expect(capture.clientOptions, scenario.name).toEqual(expected.clientOptions);
      expect(capture.requests, scenario.name).toEqual(expected.requests);
      expect(capture.files, scenario.name).toEqual(expected.files);
      expect(capture.lines, scenario.name).toEqual(expected.lines);
      expect(capture.exitCode, scenario.name).toBe(expected.exitCode);
      expect(capture, scenario.name).toEqual(expected);
      for (const file of capture.files) expect(file.path, scenario.name).not.toMatch(/stage-/);
    }
  });

  it("照合ありの偽物を通る：schema に合わない応答（T1 に schema に無い欄）を流すと FakeLlmSchemaMismatchError で落ちる（Issue #590 の直し）", async () => {
    const clientErrors: unknown[] = [];
    const capture = await captureV11aCli(
      runCli,
      { name: "schema-mismatch", calls: () => [structured({ ...v11aT1(), unexpected: true }), ...v11aHead().slice(1), structured(v11aJudgments())] },
      clientErrors,
    );
    expect(clientErrors).toHaveLength(1);
    expect(clientErrors[0]).toBeInstanceOf(FakeLlmSchemaMismatchError);
    expect(clientErrors[0]).toMatchObject({ recordIndex: 0, schemaName: "name-table" });
    expect(capture.exitCode).not.toBe(EXIT_OK);
  });

  it("記録の JSON に鍵の値・題材の言葉が無い", async () => {
    const text = await fs.readFile(
      new URL("./__fixtures__/v11a-before-stage-range/run.json", import.meta.url).pathname,
      "utf8",
    );
    for (const word of ["sk-FAKE", "Bearer", ...ACCEPTANCE_MATERIAL_WORDS]) {
      expect(text.includes(word), word).toBe(false);
    }
  });
});

// ── 段単位の実行口（`--stage-start`・`--stage-end`・`--stage-input`。08 §8.3・Issue #544）──────────────

/**
 * 段の走りを 1 回流す（偽物の LLM・判定・時計で閉じる。`--out` と前の走りの出力だけ本物のファイル）。
 * 偽物は記録を要求の schema に照らす（Issue #590）。偽物が投げた誤りは `clientErrors` に残す
 */
async function runStageCli(input: {
  readonly dir: string;
  readonly args: readonly string[];
  readonly calls: readonly RecordedCall[];
  readonly envelope?: Record<string, unknown>;
  readonly source?: string;
  /** 経路（省けば v1.1a。Issue #637） */
  readonly pipeline?: "v1.1a" | "v1.2";
  /** 偽物の時計（省けば 0 のまま）と、要求ごとに時計を進める口（出来事で進める。時刻を読む回数では進めない。Issue #746） */
  readonly clock?: { readonly now: () => number; readonly onRequest: (schemaName: string) => void };
  /** 入口に渡す LLM（省けば `calls` の記録。Issue #748 の順序・打ち切りの試験で差し替える） */
  readonly client?: LlmClient;
  /** 判定の偽物（省けば `v11aJudge`） */
  readonly judge?: Judge;
  /** 入口に渡す環境変数（省けば OpenAI の鍵だけ。`--provider ollama` の試験で差し替える。Issue #776） */
  readonly env?: Readonly<Record<string, string>>;
  /** 走りの単価（省けば受入の表から。直す前の単価を差し込む。Issue #829） */
  readonly rates?: TokenRates;
  /** 文書を読む口（省けば `FIXTURE_DOCUMENTS`。読取の回数と照合・生成に渡る値を確かめる。Issue #875） */
  readonly loadDocuments?: () => Promise<readonly PromptDocument[]>;
}) {
  const planPath = `${input.dir}-plan.json`;
  const planText = JSON.stringify(input.envelope ?? (await v11aEnvelope()));
  const recording = createCheckedRecordingClient(input.calls);
  const base = input.client ?? recording.client;
  const order: string[] = [];
  const structuredRequests: LlmStructuredRequest[] = [];
  const clientErrors: unknown[] = [];
  const client: LlmClient = {
    async callStructured<T>(request: LlmStructuredRequest) {
      order.push(requestText(request));
      structuredRequests.push(request);
      input.clock?.onRequest(request.schemaName);
      return keepingErrors(clientErrors, () => base.callStructured<T>(request));
    },
    async callWithTools(request) {
      order.push(requestText(request));
      input.clock?.onRequest("tools");
      return keepingErrors(clientErrors, () => base.callWithTools(request));
    },
  };
  const makeClient = vi.fn((_options: { readonly envelope?: EnvelopeId }) => client);
  const lines: string[] = [];
  const errors: string[] = [];
  const written: string[] = [];
  const directories: string[] = [];
  const code = await runCli({
    argv: ["--", "request.txt", "--out", input.dir, "--pipeline", input.pipeline ?? "v1.1a", "--plan-file", planPath, ...input.args],
    env: input.env ?? { [API_KEY_ENV]: "sk-FAKE" },
    readFile: async (path) => {
      if (path === planPath) return planText;
      if (path === "request.txt") return input.source ?? V11A_SOURCE;
      return fs.readFile(path, "utf8");
    },
    writeFile: async (path, text) => {
      written.push(path.slice(input.dir.length + 1));
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path) => {
      directories.push(path);
      await fs.mkdir(path, { recursive: true });
    },
    loadDocuments: input.loadDocuments ?? (async () => FIXTURE_DOCUMENTS),
    makeClient,
    makeLlmJudge: () => input.judge ?? v11aJudge(),
    now: input.clock?.now ?? (() => 0),
    ...(input.rates === undefined ? {} : { rates: input.rates }),
    log: (line) => lines.push(line),
    logError: (line) => errors.push(line),
  });
  return { code, lines, errors, written, directories, makeClient, requests: order, structuredRequests, clientErrors };
}

/** 段の走りの記録を読む */
async function stageRecordOf(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(`${dir}/${STAGE_RUN_RECORD_FILE}`, "utf8")) as Record<string, unknown>;
}

/** 旗を省いた通しの走りの要求の列（同じ偽物の応答） */
async function fullRunRequests(dir: string, calls: readonly RecordedCall[]) {
  const run = await runStageCli({ dir, args: [], calls });
  return { ...run, summary: JSON.parse(run.lines.at(-1) ?? "{}") as Record<string, unknown> };
}

/** 値の中の全部の鍵（深さ優先） */
function keysOf(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
  }
  return [];
}

const V11A_REJECT_R3 = { R3: ["mismatch", "金額が 0 より大きい項目だけ"] as const };
const v11aRepairDone = (): RecordedCall => ({
  kind: "tools",
  response: { kind: "done", declaration: { declaration: V11A_YAML, disputes: [] }, usage: undefined },
});
/** B3' の拒否が残って停滞し、B が持ち越しを足す経路（T1〜⑦） */
const v11aStagnation = (): RecordedCall[] => [
  ...v11aHead(),
  structured(v11aJudgments(V11A_REJECT_R3)),
  v11aRepairDone(),
  structured(v11aJudgments(V11A_REJECT_R3)),
];
/** T1'' が R3 を 2 回とも拒否し、R3 を持ち越す T1〜T1'' の経路 */
const v11aRejectR3Head = (): RecordedCall[] => [
  structured(v11aT1()),
  structured(v11aJudgments({ R3: ["unnecessary-ownership", "締められる"] })),
  structured(v11aT1()),
  structured(v11aJudgments({ R3: ["unnecessary-ownership", "締められる"] })),
];

describe("段の旗の使い方の誤り（exit 2・固定の符号・API を呼ばない・何も書かない）", () => {
  const cases: readonly { readonly name: string; readonly argv: readonly string[]; readonly code: string }[] = [
    {
      name: "表に無い段",
      argv: ["--pipeline", "v1.1a", "--plan-file", "plan.json", "--stage-end", "decl-check"],
      code: "stage-range:unknown",
    },
    {
      name: "開始が終了より後",
      argv: ["--pipeline", "v1.1a", "--plan-file", "plan.json", "--stage-start", "write", "--stage-end", "test-spec", "--stage-input", "x.json"],
      code: "stage-range:order",
    },
    { name: "v1.1α の経路の旗が無い", argv: ["--plan-file", "plan.json", "--stage-end", "test-spec"], code: "stage-range:pipeline" },
    { name: "--plan-file が無い", argv: ["--stage-end", "test-spec"], code: "stage-range:pipeline" },
    {
      name: "開始 T1 で入力を付けた",
      argv: ["--pipeline", "v1.1a", "--plan-file", "plan.json", "--stage-start", "name-table", "--stage-input", "x.json"],
      code: "stage-input:not-needed",
    },
    {
      name: "開始 T2 で入力が無い",
      argv: ["--pipeline", "v1.1a", "--plan-file", "plan.json", "--stage-start", "test-spec"],
      code: "stage-input:missing",
    },
  ];
  it.each(cases)("$name → $code", async (example) => {
    const makeClient = vi.fn();
    const writeFile = vi.fn(async () => {});
    const makeDirectory = vi.fn(async () => {});
    const lines: string[] = [];
    const code = await runCli({
      argv: ["--", "request.txt", "--out", "out", ...example.argv],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile: async () => V11A_SOURCE,
      writeFile,
      makeDirectory,
      loadDocuments: async () => [],
      makeClient,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(EXIT_USAGE);
    expect(lines[0]).toContain(`使い方の誤り: ${example.code}`);
    expect(lines.slice(1)).toEqual([USAGE, STAGE_USAGE]);
    expect(makeClient).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(makeDirectory).not.toHaveBeenCalled();
  });

  it("片方だけなら他方は経路の端（--stage-end だけ → 開始 T1、--stage-start だけ → 終了 ⑦）", () => {
    const base = ["--", "request.txt", "--out", "out", "--pipeline", "v1.1a", "--plan-file", "plan.json"];
    const endOnly = parseCliArguments([...base, "--stage-end", "test-spec"]);
    expect("error" in endOnly ? null : endOnly.stageRange).toEqual({ start: "name-table", end: "test-spec" });
    const startOnly = parseCliArguments([...base, "--stage-start", "write", "--stage-input", "x.json"]);
    expect("error" in startOnly ? null : startOnly.stageRange).toEqual({ start: "write", end: "judge" });
    expect("error" in startOnly ? null : startOnly.stageInput).toBe("x.json");
    // 旗を省けば段の範囲の欄を置かない
    expect(parseCliArguments(base)).not.toHaveProperty("stageRange");
  });
});

describe("分けても同じ（要求の列をつなげると通しの走りと一致し、⑦ の判定が同じ）", () => {
  it("T2／B1 の境界で分ける：開始 T1・終了 T2' → その checkpoint で開始 B1・終了 ⑦", async () => {
    const calls = [...v11aHead(), structured(v11aJudgments())];
    const full = await fullRunRequests(`${directory}/split-b1-full`, calls);
    const first = await runStageCli({ dir: `${directory}/split-b1-a`, args: ["--stage-end", "test-spec"], calls: calls.slice(0, 3) });
    expect(first.code).toBe(EXIT_OK);
    expect(first.written).toEqual([stageCheckpointFile("t1-t2"), stageCheckpointFile("t2-b1"), STAGE_RUN_RECORD_FILE]);
    const second = await runStageCli({
      dir: `${directory}/split-b1-b`,
      args: ["--stage-start", "write", "--stage-input", `${directory}/split-b1-a/${stageCheckpointFile("t2-b1")}`],
      calls: calls.slice(3),
    });
    expect(second.code).toBe(EXIT_OK);
    expect(second.written).toEqual([STAGE_RUN_RECORD_FILE]);
    expect([...first.requests, ...second.requests]).toEqual(full.requests);
    const record = await stageRecordOf(`${directory}/split-b1-b`);
    expect(record["stage_judge_verdict"]).toBe(full.summary["verdict"]);
    expect(record["stage_judge_verdict"]).toBe("full");
  });

  it("T1''／T2 の境界で分ける：開始 T1・終了 T1'' → その checkpoint で開始 T2・終了 ⑦（停滞の経路でも同じ）", async () => {
    const calls = v11aStagnation();
    const full = await fullRunRequests(`${directory}/split-t2-full`, calls);
    const first = await runStageCli({ dir: `${directory}/split-t2-a`, args: ["--stage-end", "semantic-check"], calls: calls.slice(0, 2) });
    expect(first.code).toBe(EXIT_OK);
    expect(first.written).toEqual([stageCheckpointFile("t1-t2"), STAGE_RUN_RECORD_FILE]);
    const second = await runStageCli({
      dir: `${directory}/split-t2-b`,
      args: ["--stage-start", "test-spec", "--stage-input", `${directory}/split-t2-a/${stageCheckpointFile("t1-t2")}`],
      calls: calls.slice(2),
    });
    expect(second.code).toBe(EXIT_OK);
    expect([...first.requests, ...second.requests]).toEqual(full.requests);
    const record = await stageRecordOf(`${directory}/split-t2-b`);
    expect(record["stage_judge_verdict"]).toBe(full.summary["verdict"]);
    expect(record["stage_judge_verdict"]).toBe("partial");
  });
});

describe("B の結果を上流へ戻さない", () => {
  it("B3' で持ち越しが増えた T1〜⑦ の走りの T2／B1 の checkpoint で開始 B1 を流すと、B は T2 の直前の持ち越しを受ける", async () => {
    const calls = v11aStagnation();
    const dir = `${directory}/no-return-a`;
    const whole = await runStageCli({ dir, args: ["--stage-end", "judge"], calls });
    expect(whole.code).toBe(EXIT_OK);
    const record = await stageRecordOf(dir);
    // B3' の拒否が残って R3 が持ち越しに増えた（最終の持ち越しは記録だけ）
    expect(record["final_carry_over"]).toEqual([{ requirementId: "R3", reasons: [{ origin: "decl-check", reason: "mismatch" }] }]);
    const t1t2 = JSON.parse(await fs.readFile(`${dir}/${stageCheckpointFile("t1-t2")}`, "utf8")) as Record<string, unknown>;
    const t2b1 = JSON.parse(await fs.readFile(`${dir}/${stageCheckpointFile("t2-b1")}`, "utf8")) as Record<string, unknown>;
    expect(t2b1["carry_over"]).toEqual(t1t2["carry_over"]);
    expect(t2b1["carry_over"]).toEqual({ entries: [], excluded_row_ids: [], remaining_requirement_ids: [...V11A_IDS] });

    const resumed = await runStageCli({
      dir: `${directory}/no-return-b`,
      args: ["--stage-start", "write", "--stage-input", `${dir}/${stageCheckpointFile("t2-b1")}`],
      calls: calls.slice(3),
    });
    expect(resumed.code).toBe(EXIT_OK);
    // B の要求は通しの走りの B の要求と同じ（増えた持ち越し R3 を含まない一覧で B3' が流れる）
    expect(resumed.requests).toEqual(whole.requests.slice(3));
    const declCheck = JSON.parse(resumed.requests[1]!) as { input: string };
    expect(declCheck.input).toContain("R3");

    // 同じ走りの最終の記録を入力にすると、境界の照合で断る
    const rejected = await runStageCli({
      dir: `${directory}/no-return-c`,
      args: ["--stage-start", "write", "--stage-input", `${dir}/${STAGE_RUN_RECORD_FILE}`],
      calls: [],
    });
    expect(rejected.code).toBe(EXIT_STAGE_INPUT);
    expect(rejected.errors).toEqual(["stage-input:boundary"]);
  });
});

describe("段の走りの記録・納品物・終了コード", () => {
  it("照合ありの偽物を通る：schema に合わない応答（T1 に schema に無い欄）を流すと FakeLlmSchemaMismatchError で落ちる（Issue #590 の直し）", async () => {
    const run = await runStageCli({
      dir: `${directory}/stage-schema-mismatch`,
      args: ["--stage-end", "test-spec"],
      calls: [structured({ ...v11aT1(), unexpected: true }), ...v11aHead().slice(1, 3)],
    });
    expect(run.clientErrors).toHaveLength(1);
    expect(run.clientErrors[0]).toBeInstanceOf(FakeLlmSchemaMismatchError);
    expect(run.clientErrors[0]).toMatchObject({ recordIndex: 0, schemaName: "name-table" });
    expect(run.code).not.toBe(EXIT_OK);
  });

  it("段の通過 0：記録に stage_pass・budget_scope・出力ダイジェストがあり、verdict・pass の名前の欄が無く、納品物を書かない", async () => {
    const dir = `${directory}/stage-record`;
    const run = await runStageCli({ dir, args: ["--stage-end", "judge"], calls: [...v11aHead(), structured(v11aJudgments())] });
    expect(run.code).toBe(EXIT_OK);
    // 段の走り（今は v1.1a だけ）は v1.1α の封筒を選ぶ（Issue #588）
    expect(run.makeClient.mock.calls).toEqual([[{ apiKey: "sk-FAKE", model: "gpt-6-luna", effort: "high", envelope: "v1.1a" }]]);
    const record = await stageRecordOf(dir);
    expect(record["stage_pass"]).toBe(true);
    expect(record["budget_scope"]).toBe("stage-run");
    expect(record["stage_judge_verdict"]).toBe("full");
    expect(record["range"]).toEqual({ start: "name-table", end: "judge" });
    expect(record["reached_stage"]).toBe("judge");
    const checkpoints = record["checkpoints"] as readonly { boundary: string; path: string; output_digest: string }[];
    expect(checkpoints.map((entry) => entry.boundary)).toEqual(["t1-t2", "t2-b1"]);
    for (const entry of checkpoints) {
      const checkpoint = JSON.parse(await fs.readFile(`${dir}/${entry.path}`, "utf8")) as unknown;
      expect(entry.output_digest).toBe(await stageOutputDigest(checkpoint));
    }
    const keys = keysOf(record);
    expect(keys).not.toContain("verdict");
    expect(keys).not.toContain("pass");
    // 条件：model・effort・文書の指紋・判定の口の構成（鍵は書かない）・版・1 本の予算と締切
    const conditions = record["conditions"] as Record<string, unknown>;
    expect(conditions["judge"]).toEqual({ primary: "llm", fallback: null });
    expect(conditions["budget_usd"]).toBe(DEFAULT_BUDGET_USD);
    expect(conditions["deadline_ms"]).toBe(DEFAULT_DEADLINE_MS);
    expect((conditions["documents"] as readonly unknown[]).length).toBe(FIXTURE_DOCUMENTS.length);
    expect(JSON.stringify(record)).not.toContain("sk-FAKE");
    // 要約の verdict を書かない・納品物（manifest と宣言の束）を書かない
    expect(run.lines.join("\n")).not.toContain("verdict");
    expect(run.written).toEqual([stageCheckpointFile("t1-t2"), stageCheckpointFile("t2-b1"), STAGE_RUN_RECORD_FILE]);
    await expect(fs.readFile(`${dir}/${BUNDLE_MANIFEST_FILE}`, "utf8")).rejects.toThrow();
    await expect(fs.readFile(`${dir}/artifacts/app.spec.yaml`, "utf8")).rejects.toThrow();
    expect(run.written).not.toContain(BUILD_CLI_RECORD_FILE);
  });

  it("範囲の中の早期停止 1：通らなかった境界の checkpoint を書かない", async () => {
    const dir = `${directory}/stage-early-stop`;
    const run = await runStageCli({ dir, args: ["--stage-end", "test-spec"], calls: [v11aBadDraftCall(), v11aBadDraftCall()] });
    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(run.written).toEqual([STAGE_RUN_RECORD_FILE]);
    const record = await stageRecordOf(dir);
    expect(record["stage_pass"]).toBe(false);
    expect(record["stopped"]).toMatchObject({ stage: "name-table", kind: "unmet" });
    expect(record["checkpoints"]).toEqual([]);
  });

  it("確定した仕様の道の差し戻しは今と同じ 3", async () => {
    const run = await runStageCli({ dir: `${directory}/stage-return`, args: ["--stage-end", "judge"], calls: v11aReturnToPlan() });
    expect(run.code).toBe(EXIT_RETURN_TO_PLAN);
    expect((await stageRecordOf(`${directory}/stage-return`))["return_to_plan"]).toBe(true);
  });
});

describe("予算の単位は段の走り 1 本", () => {
  it("予算を小さくした開始 B1 の走りは、その走りの中で予算切れで止まり、前の走りの額を引かない", async () => {
    const dir = `${directory}/budget-a`;
    const calls = [...v11aHead(), structured(v11aJudgments())];
    await runStageCli({ dir, args: ["--stage-end", "test-spec"], calls: calls.slice(0, 3) });
    const args = ["--stage-start", "write", "--stage-input", `${dir}/${stageCheckpointFile("t2-b1")}`, "--budget", "0.0000001"];
    const small = await runStageCli({ dir: `${directory}/budget-b`, args, calls: calls.slice(3) });
    expect(small.code).toBe(EXIT_RUN_FAILED);
    const smallRecord = await stageRecordOf(`${directory}/budget-b`);
    expect(smallRecord["stopped"]).toMatchObject({ stage: "write", kind: "budget" });
    // 前の走りの記録に大きな額を書いても、結果は同じ（前の走りの額を引かない）
    const previous = await stageRecordOf(dir);
    await fs.writeFile(`${dir}/${STAGE_RUN_RECORD_FILE}`, JSON.stringify({ ...previous, provider_cost_usd: 1000 }), "utf8");
    const again = await runStageCli({ dir: `${directory}/budget-c`, args, calls: calls.slice(3) });
    expect(again.code).toBe(EXIT_RUN_FAILED);
    expect(await stageRecordOf(`${directory}/budget-c`)).toEqual(smallRecord);
    // 十分な予算なら同じ入力で通る（前の走りの額を引かない）
    const enough = await runStageCli({ dir: `${directory}/budget-d`, args: args.slice(0, 4), calls: calls.slice(3) });
    expect(enough.code).toBe(EXIT_OK);
  });
});

/** checkpoint を書き換え、出力ダイジェストを記録に書き直すかどうかを選ぶ */
async function tamper(
  source: string,
  target: string,
  boundary: "t1-t2" | "t2-b1",
  edit: (checkpoint: Record<string, any>) => void,
  rewriteDigest: boolean,
): Promise<string> {
  await fs.mkdir(target, { recursive: true });
  const checkpoint = JSON.parse(await fs.readFile(`${source}/${stageCheckpointFile(boundary)}`, "utf8")) as Record<string, any>;
  edit(checkpoint);
  const record = await stageRecordOf(source);
  if (rewriteDigest) {
    const digest = await stageOutputDigest(checkpoint);
    record["checkpoints"] = (record["checkpoints"] as { boundary: string; output_digest: string }[]).map((entry) =>
      entry.boundary === boundary ? { ...entry, output_digest: digest } : entry,
    );
  }
  await fs.writeFile(`${target}/${stageCheckpointFile(boundary)}`, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  await fs.writeFile(`${target}/${STAGE_RUN_RECORD_FILE}`, JSON.stringify(record), "utf8");
  return `${target}/${stageCheckpointFile(boundary)}`;
}

/** 1 バイト変える（文字列の最後の 1 文字を別の文字に） */
const flip = (text: string): string => `${text.slice(0, -1)}${text.endsWith("x") ? "y" : "x"}`;

describe("再開の入力の照合（exit 4・固定の符号・クライアントを作らない・何も書かない）", () => {
  const seen = new Set<StageInputCode>();
  const sourceB1 = () => `${directory}/verify-src-b1`;
  const sourceT2 = () => `${directory}/verify-src-t2`;

  beforeAll(async () => {
    // T1〜T2'（全件受理）と、T1〜T1''（R3 を拒否して持ち越す）の 2 つの前の走り
    await runStageCli({ dir: sourceB1(), args: ["--stage-end", "test-spec"], calls: v11aHead().slice(0, 3) });
    await runStageCli({ dir: sourceT2(), args: ["--stage-end", "semantic-check"], calls: v11aRejectR3Head() });
  });

  afterAll(() => {
    // 符号が全部 1 回以上出る
    expect([...seen].sort()).toEqual([...STAGE_INPUT_CODES].sort());
  });

  async function expectRejected(
    name: string,
    start: "test-spec" | "write",
    input: string,
    code: StageInputCode,
    options: { readonly envelope?: Record<string, unknown>; readonly source?: string } = {},
  ): Promise<void> {
    const dir = `${directory}/verify-out-${name}`;
    const run = await runStageCli({ dir, args: ["--stage-start", start, "--stage-input", input], calls: [], ...options });
    expect(run.code, name).toBe(EXIT_STAGE_INPUT);
    expect(run.errors, name).toEqual([code]);
    expect(run.makeClient, name).not.toHaveBeenCalled();
    expect(run.written, name).toEqual([]);
    expect(run.directories, name).toEqual([]);
    await expect(fs.readFile(`${dir}/${STAGE_RUN_RECORD_FILE}`, "utf8"), name).rejects.toThrow();
    seen.add(code);
  }

  it("照合を通る入力（対照）：前の走りの checkpoint をそのまま渡せば、開始 B1・開始 T2 とも流れる", async () => {
    const b1 = await runStageCli({
      dir: `${directory}/verify-ok-b1`,
      args: ["--stage-start", "write", "--stage-end", "judge", "--stage-input", `${sourceB1()}/${stageCheckpointFile("t2-b1")}`],
      calls: [structured({ declaration: V11A_YAML }), structured(v11aJudgments())],
    });
    expect(b1.code).toBe(EXIT_OK);
    const t2 = await runStageCli({
      dir: `${directory}/verify-ok-t2`,
      args: ["--stage-start", "test-spec", "--stage-end", "test-spec", "--stage-input", `${sourceT2()}/${stageCheckpointFile("t1-t2")}`],
      calls: [structured(v11aTestSpec())],
    });
    // T2 は持ち越した R3 を除いた一覧で呼ばれる（応答の組は R3 を含むので T2 の検査で止まってよい。照合は通った）
    expect(t2.makeClient).toHaveBeenCalledTimes(1);
    expect(t2.errors.filter((line) => line.startsWith("stage-input:"))).toEqual([]);
  });

  it("読めない入力 → unreadable", async () => {
    await expectRejected("unreadable", "write", `${directory}/verify-missing/${stageCheckpointFile("t2-b1")}`, "stage-input:unreadable");
  });

  it("別の境界・最終の記録 → boundary", async () => {
    await expectRejected("boundary-other", "write", `${sourceB1()}/${stageCheckpointFile("t1-t2")}`, "stage-input:boundary");
    await expectRejected("boundary-record", "write", `${sourceB1()}/${STAGE_RUN_RECORD_FILE}`, "stage-input:boundary");
  });

  it("語彙の版を変えた入力 → version（出力ダイジェストを書き直しても）", async () => {
    const input = await tamper(sourceB1(), `${directory}/verify-vocab`, "t2-b1", (cp) => {
      cp["versions"]["vocabulary"] = "v0";
    }, true);
    await expectRejected("version", "write", input, "stage-input:version");
  });

  it("表・点検・試験の組の各記録を 1 バイト変えた入力 → digest", async () => {
    const edits: readonly [string, (cp: Record<string, any>) => void][] = [
      ["table", (cp) => (cp["name_table"]["rows"][0]["id"] = flip(cp["name_table"]["rows"][0]["id"]))],
      ["semantic", (cp) => (cp["semantic_check"]["targets"][0] = flip(cp["semantic_check"]["targets"][0]))],
      ["suite", (cp) => (cp["test_spec"]["suite"]["tests"][0]["id"] = flip(cp["test_spec"]["suite"]["tests"][0]["id"]))],
    ];
    for (const [name, edit] of edits) {
      const input = await tamper(sourceB1(), `${directory}/verify-byte-${name}`, "t2-b1", edit, false);
      await expectRejected(`digest-${name}`, "write", input, "stage-input:digest");
    }
  });

  it("確定した仕様か依頼文を変えた入力 → plan-sha256・source-sha256", async () => {
    const input = `${sourceB1()}/${stageCheckpointFile("t2-b1")}`;
    const body = { ...v11aPlanBody(), plan_id: "plan-v11a-cli-other" };
    const plan = { ...body, confirmation: { ...body.confirmation, sha256: await planDigest(body) } };
    const envelope = { ...(await v11aEnvelope()), plan, plan_sha256: await planDigest(plan) };
    await expectRejected("plan", "write", input, "stage-input:plan-sha256", { envelope });
    const source = `${V11A_SOURCE}。`;
    const sourceEnvelope = { ...(await v11aEnvelope()), source_sha256: await sha256Hex(source) };
    await expectRejected("source", "write", input, "stage-input:source-sha256", { envelope: sourceEnvelope, source });
  });

  it("出力ダイジェストを書き直しても：表 → table-sha256・点検の表の SHA → semantic-sha256・試験の組 → suite-sha256", async () => {
    const table = await tamper(sourceB1(), `${directory}/verify-table`, "t2-b1", (cp) => {
      cp["name_table"]["rows"][0]["name"] = flip(String(cp["name_table"]["rows"][0]["name"]));
    }, true);
    await expectRejected("table-sha256", "write", table, "stage-input:table-sha256");
    const semantic = await tamper(sourceB1(), `${directory}/verify-semantic`, "t2-b1", (cp) => {
      cp["semantic_check"]["table_sha256"] = "0".repeat(64);
    }, true);
    await expectRejected("semantic-sha256", "write", semantic, "stage-input:semantic-sha256");
    const suite = await tamper(sourceB1(), `${directory}/verify-suite`, "t2-b1", (cp) => {
      cp["test_spec"]["suite"]["tests"][0]["clock"] = "2026-09-17T12:00:00+09:00";
    }, true);
    await expectRejected("suite-sha256", "write", suite, "stage-input:suite-sha256");
    const observes = await tamper(sourceB1(), `${directory}/verify-observes`, "t2-b1", (cp) => {
      cp["test_spec"]["observes"] = cp["test_spec"]["observes"].slice(1);
    }, true);
    await expectRejected("suite-observes", "write", observes, "stage-input:suite-sha256");
  });

  it("表の SHA を保ったまま判定 1 つを reject から accept に変えた → digest（書き直せば carry-over）", async () => {
    const toAccept = (cp: Record<string, any>) => {
      cp["semantic_check"]["judgments"] = cp["semantic_check"]["judgments"].map((judgment: Record<string, unknown>) =>
        judgment["verdict"] === "reject" ? { requirementId: judgment["requirementId"], verdict: "accept", kind: null, quote: null } : judgment,
      );
    };
    await expectRejected("flip-digest", "test-spec", await tamper(sourceT2(), `${directory}/verify-flip-a`, "t1-t2", toAccept, false), "stage-input:digest");
    await expectRejected("flip-carry", "test-spec", await tamper(sourceT2(), `${directory}/verify-flip-b`, "t1-t2", toAccept, true), "stage-input:carry-over");
  });

  it("判定を 1 つ消した → digest（書き直せば targets）", async () => {
    const drop = (cp: Record<string, any>) => {
      cp["semantic_check"]["judgments"] = cp["semantic_check"]["judgments"].slice(1);
    };
    await expectRejected("drop-digest", "test-spec", await tamper(sourceT2(), `${directory}/verify-drop-a`, "t1-t2", drop, false), "stage-input:digest");
    await expectRejected("drop-targets", "test-spec", await tamper(sourceT2(), `${directory}/verify-drop-b`, "t1-t2", drop, true), "stage-input:targets");
  });

  it("持ち越しの 1 件を消した → digest（書き直しても carry-over）", async () => {
    const drop = (cp: Record<string, any>) => {
      cp["carry_over"]["entries"] = cp["carry_over"]["entries"].slice(1);
    };
    await expectRejected("carry-digest", "test-spec", await tamper(sourceT2(), `${directory}/verify-carry-a`, "t1-t2", drop, false), "stage-input:digest");
    await expectRejected("carry-rewrite", "test-spec", await tamper(sourceT2(), `${directory}/verify-carry-b`, "t1-t2", drop, true), "stage-input:carry-over");
  });
});

/**
 * 要約の段の記録から、T2（test-spec）の束の記録の項目ごとの合計を組む（`v12_calls.test_spec.total` の期待。Issue #626）。
 * 束 1 の走りでは、その 1 つの記録の計と同じ
 */
function t2TotalOf(summary: Record<string, unknown>): unknown {
  type Row = {
    readonly stage: string;
    readonly calls: number;
    readonly missing_usage_calls: number;
    readonly input_tokens: number;
    readonly cached_input_tokens: number;
    readonly cache_write_tokens: number;
    readonly output_tokens: number;
    readonly reasoning_tokens: number;
    readonly attempts: Record<string, unknown>;
    readonly retries: Record<string, unknown>;
  };
  const rows = (summary["stages"] as readonly Row[]).filter((row) => row.stage === "test-spec");
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (row === undefined) throw new Error("前提が壊れた：T2 の記録が無い");
  return {
    calls: row.calls,
    missing_usage_calls: row.missing_usage_calls,
    input_tokens: row.input_tokens,
    cached_input_tokens: row.cached_input_tokens,
    cache_write_tokens: row.cache_write_tokens,
    output_tokens: row.output_tokens,
    reasoning_tokens: row.reasoning_tokens,
    attempts: row.attempts,
    retries: row.retries,
  };
}

/** 要求から段ごとの effort と打ち切りの合図を除く（口なしの走りの要求と比べる。Issue #664） */
const withoutEffort = ({ effort: _effort, signal: _signal, ...rest }: LlmStructuredRequest) => rest;
/** 条件の記録から段ごとの effort の欄を除く（Issue #664） */
const withoutStageEfforts = (text: string): string => {
  const value = JSON.parse(text) as { conditions: Record<string, unknown> };
  const { stage_efforts: _stageEfforts, ...conditions } = value.conditions;
  return JSON.stringify({ ...value, conditions });
};

describe("段ごとの effort の口（`--pipeline v1.2` の `--stage-effort`。Issue #664）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });


  it("(1) 一気通貫：--stage-effort semantic-check=low を付けた v1.2 の走りの条件の記録の末尾に stage_efforts が段 → 値で載り、C3 の要求だけ effort low。付けない走りには欄が無く、欄と effort を除けば記録・要約・要求・納品物が同じ", async () => {
    const calls = (): RecordedCall[] => [...v12Head(), structured(v11aJudgments())];
    const plainDir = `${directory}/v12-stage-effort-plain`;
    const tunedDir = `${directory}/v12-stage-effort-tuned`;
    const plain = await runV11aCli({ dir: plainDir, calls: calls(), pipeline: "v1.2" });
    const tuned = await runV11aCli({ dir: tunedDir, calls: calls(), pipeline: "v1.2", args: ["--stage-effort", "semantic-check=low"] });
    expect(tuned.code).toBe(plain.code);
    expect(plain.record.conditions).not.toHaveProperty("stage_efforts");
    expect(tuned.record.conditions["stage_efforts"]).toEqual({ "semantic-check": "low" });
    expect(Object.keys(tuned.record.conditions).at(-1)).toBe("stage_efforts");
    // adapter の設定（effort・封筒）は今のまま。段の effort は要求で渡す
    expect(tuned.makeClient.mock.calls).toEqual(plain.makeClient.mock.calls);
    const c3 = tuned.recording.structured.filter((request) => request.schemaName === SEMANTIC_CHECK_SCHEMA_NAME);
    expect(c3.length).toBeGreaterThan(0);
    for (const request of c3) {
      expect(request.effort).toBe("low");
      expect(request.maxOutputTokens).toBe(maxOutputTokensForEffort("low", "semantic-check"));
    }
    expect(tuned.recording.structured.filter((request) => request.schemaName !== SEMANTIC_CHECK_SCHEMA_NAME).some((request) => "effort" in request)).toBe(false);
    expect(plain.recording.structured.some((request) => "effort" in request)).toBe(false);
    expect(tuned.recording.structured.map(withoutEffort)).toEqual(plain.recording.structured.map(withoutEffort));
    expect(tuned.summary).toEqual(plain.summary);
    expect(tuned.written).toEqual(plain.written);
    for (const path of plain.written) {
      const plainText = await fs.readFile(`${plainDir}/${path}`, "utf8");
      // 出力の場所（納品物の storage_unit）だけは走りごとに違うので、比較元の場所に読み替えて比べる
      const tunedText = (await fs.readFile(`${tunedDir}/${path}`, "utf8")).replaceAll(tunedDir, plainDir);
      expect(path === BUILD_CLI_RECORD_FILE ? withoutStageEfforts(tunedText) : tunedText, path).toBe(plainText);
    }
    expectNoAcceptanceMaterial(tuned.recording.structured.map((request) => JSON.stringify(request)));
  });

  it("(2') 段の走り（v1.2・vocabulary..semantic-check）：段の走りの記録の conditions の末尾に stage_efforts が載り、C3 の要求の effort と上限が low でほかは今のまま。付けなければ段の走りの記録はバイト列で同じ（欄を除けば同じ）", async () => {
    const segment0 = (): RecordedCall[] => v12Head().slice(0, 5);
    const plainDir = `${directory}/v12-stage-effort-segment0-plain`;
    const tunedDir = `${directory}/v12-stage-effort-segment0-tuned`;
    const args = ["--stage-start", "vocabulary", "--stage-end", "semantic-check"];
    const plain = await runStageCli({ dir: plainDir, args, calls: segment0(), pipeline: "v1.2" });
    const tuned = await runStageCli({ dir: tunedDir, args: [...args, "--stage-effort", "semantic-check=low"], calls: segment0(), pipeline: "v1.2" });
    expect(tuned.code).toBe(EXIT_OK);
    expect(plain.code).toBe(EXIT_OK);
    const plainRecord = await stageRecordOf(plainDir);
    const tunedRecord = await stageRecordOf(tunedDir);
    expect(plainRecord["conditions"]).not.toHaveProperty("stage_efforts");
    const conditions = tunedRecord["conditions"] as Record<string, unknown>;
    expect(conditions["stage_efforts"]).toEqual({ "semantic-check": "low" });
    expect(Object.keys(conditions).at(-1)).toBe("stage_efforts");
    const c3 = tuned.structuredRequests.filter((request) => request.schemaName === SEMANTIC_CHECK_SCHEMA_NAME);
    expect(c3.length).toBeGreaterThan(0);
    for (const request of c3) {
      expect(request.effort).toBe("low");
      expect(request.maxOutputTokens).toBe(maxOutputTokensForEffort("low", "semantic-check"));
    }
    expect(tuned.structuredRequests.filter((request) => request.schemaName !== SEMANTIC_CHECK_SCHEMA_NAME).some((request) => "effort" in request)).toBe(false);
    expect(tuned.structuredRequests.map(withoutEffort)).toEqual(plain.structuredRequests.map(withoutEffort));
    expect(tuned.written).toEqual(plain.written);
    for (const path of plain.written) {
      const plainText = await fs.readFile(`${plainDir}/${path}`, "utf8");
      const tunedText = await fs.readFile(`${tunedDir}/${path}`, "utf8");
      expect(path === STAGE_RUN_RECORD_FILE ? stageJsonText(JSON.parse(withoutStageEfforts(tunedText))) : tunedText, path).toBe(plainText);
    }
    expect(tuned.lines).toEqual(plain.lines);
  });

  it("(3) CLI の入口：段の走りに --stage-effort repair=medium を渡すと、修復（欄だけの直し）の要求の effort と上限が medium になり、ほかの段の要求は今のまま（引数の解析から run へ repair が落ちない）", async () => {
    // 条件の違う宣言から、欄だけの直し 2 回で元の条件へ戻す（旗 v12.ids・v12.search-repair の走り）
    const BAD_YAML = V11A_YAML.replace("when: amount > 0", "when: amount > 5");
    const closeBody = (expression: string): string =>
      ["- name: closeItem", "  entity: item", "  kind: update", "  set:", "    kind: beta", `  when: ${expression}`].join("\n");
    const fieldRepair = (expression: string): RecordedCall => ({
      kind: "structured",
      output: { replacements: [{ location: "action:item.closeItem", element: closeBody(expression) }], disputes: [] },
      usage: undefined,
    });
    const calls = (): RecordedCall[] => [
      ...v12Head().slice(0, -1),
      structured({ declaration: BAD_YAML }),
      structured(v11aJudgments()),
      fieldRepair("amount > 1"),
      structured(v11aJudgments()),
      fieldRepair("amount > 0"),
      structured(v11aJudgments()),
    ];
    const args = ["--stage-start", "vocabulary", "--stage-end", "judge"];
    const plainDir = `${directory}/v12-stage-effort-repair-plain`;
    const tunedDir = `${directory}/v12-stage-effort-repair-tuned`;
    const plain = await runStageCli({ dir: plainDir, args, calls: calls(), pipeline: "v1.2" });
    const tuned = await runStageCli({ dir: tunedDir, args: [...args, "--stage-effort", "repair=medium"], calls: calls(), pipeline: "v1.2" });
    expect(tuned.code).toBe(EXIT_OK);
    expect(plain.code).toBe(EXIT_OK);
    // 修復（欄だけの直し）が実際に呼ばれ、その要求の effort と上限が repair の指定から出る
    const repairs = tuned.structuredRequests.filter((request) => request.schemaName === FIELD_REPAIR_SCHEMA_NAME);
    expect(repairs.length).toBeGreaterThan(0);
    for (const request of repairs) {
      expect(request.effort).toBe("medium");
      expect(request.maxOutputTokens).toBe(maxOutputTokensForEffort("medium", "repair"));
    }
    // ほかの段の要求は今のまま（effort の欄が無く、口なしの走りの要求と深く等しい）
    expect(tuned.structuredRequests.filter((request) => request.schemaName !== FIELD_REPAIR_SCHEMA_NAME).some((request) => "effort" in request)).toBe(false);
    expect(plain.structuredRequests.some((request) => "effort" in request)).toBe(false);
    expect(
      tuned.structuredRequests.filter((request) => request.schemaName !== FIELD_REPAIR_SCHEMA_NAME).map(withoutEffort),
    ).toEqual(plain.structuredRequests.filter((request) => request.schemaName !== FIELD_REPAIR_SCHEMA_NAME).map(withoutEffort));
    // 引数の解析から run へ repair が落ちていない（条件の記録の末尾に載る）・修復の段が記録に在る
    const tunedRecord = await stageRecordOf(tunedDir);
    const conditions = tunedRecord["conditions"] as Record<string, unknown>;
    expect(conditions["stage_efforts"]).toEqual({ repair: "medium" });
    expect(Object.keys(conditions).at(-1)).toBe("stage_efforts");
    expect((tunedRecord["stages"] as readonly { readonly stage: string }[]).filter((stage) => stage.stage === "repair").length).toBeGreaterThan(0);
  });

  it("引数：繰り返しを付けた順に段 → 値で読み、省けば欄が無い。一気通貫と段の走りの両方で受ける", () => {
    const base = ["--", "request.txt", "--out", "out", "--pipeline", "v1.2", "--plan-file", "plan.json"];
    const parsed = parseCliArguments([...base, "--stage-effort", "write=medium", "--stage-effort", "vocabulary=low"]);
    expect("error" in parsed ? parsed.error : parsed.stageEfforts).toEqual({ write: "medium", vocabulary: "low" });
    expect(Object.keys("error" in parsed ? {} : (parsed.stageEfforts ?? {}))).toEqual(["write", "vocabulary"]);
    const staged = parseCliArguments([...base, "--stage-end", "semantic-check", "--stage-effort", "semantic-check=low"]);
    expect("error" in staged ? staged.error : [staged.stageRange, staged.stageEfforts]).toEqual([{ start: "name-table", end: "semantic-check" }, { "semantic-check": "low" }]);
    expect(parseCliArguments(base)).not.toHaveProperty("stageEfforts");
    expect(parseStageEfforts([])).toEqual({ stageEfforts: {} });
    // 今は repair を 7 番目の段として受け、知らない段・知らない値・重複は今までどおり断る
    expect(parseStageEfforts(["repair=medium"])).toEqual({ stageEfforts: { repair: "medium" } });
    for (const effort of ["low", "medium", "high"] as const) expect(parseStageEfforts([`repair=${effort}`])).toEqual({ stageEfforts: { repair: effort } });
    expect(parseStageEfforts(["repair=extreme"])).toEqual({ code: "stage-effort:value" });
    expect(parseStageEfforts(["repair=low", "repair=high"])).toEqual({ code: "stage-effort:duplicate" });
    expect(STAGE_EFFORT_USAGE).toContain("repair");
  });

  const usageCases: readonly { readonly name: string; readonly argv: readonly string[]; readonly code: string }[] = [
    { name: "知らない段", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "unknown-stage=low"], code: "stage-effort:stage" },
    { name: "配線していない段（name-table）", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "name-table=low"], code: "stage-effort:stage" },
    { name: "配線していない段（arbitration）", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "arbitration=low"], code: "stage-effort:stage" },
    { name: "知らない値", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "semantic-check=extreme"], code: "stage-effort:value" },
    { name: "空の値", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "semantic-check="], code: "stage-effort:value" },
    {
      name: "同じ段の重複",
      argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "mapping=low", "--stage-effort", "mapping=low"],
      code: "stage-effort:duplicate",
    },
    { name: "= の無い形", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "semantic-check"], code: "stage-effort:format" },
    { name: "段の無い形", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort", "=low"], code: "stage-effort:format" },
    { name: "値の無い旗", argv: ["--pipeline", "v1.2", "--plan-file", "plan.json", "--stage-effort"], code: "stage-effort:missing" },
    { name: "--pipeline v1.1a との組", argv: ["--pipeline", "v1.1a", "--plan-file", "plan.json", "--stage-effort", "semantic-check=low"], code: "stage-effort:pipeline" },
    { name: "--pipeline v1 との組", argv: ["--pipeline", "v1", "--plan-file", "plan.json", "--stage-effort", "semantic-check=low"], code: "stage-effort:pipeline" },
    { name: "--pipeline の省略", argv: ["--stage-effort", "semantic-check=low"], code: "stage-effort:pipeline" },
    {
      name: "v1.1a の段の走りとの組",
      argv: ["--pipeline", "v1.1a", "--plan-file", "plan.json", "--stage-end", "semantic-check", "--stage-effort", "semantic-check=low"],
      code: "stage-effort:pipeline",
    },
  ];
  it.each(usageCases)("(2) $name → $code（終了コード 2・API を呼ばない・何も書かない）", async (example) => {
    const makeClient = vi.fn();
    const writeFile = vi.fn(async () => {});
    const makeDirectory = vi.fn(async () => {});
    const readFile = vi.fn(async () => V11A_SOURCE);
    const lines: string[] = [];
    const code = await runCli({
      argv: ["--", "request.txt", "--out", "out", ...example.argv],
      env: { [API_KEY_ENV]: "sk-FAKE" },
      readFile,
      writeFile,
      makeDirectory,
      loadDocuments: async () => [],
      makeClient,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(EXIT_USAGE);
    expect(lines[0]).toContain(`使い方の誤り: ${example.code}（`);
    expect(lines.slice(1)).toEqual([USAGE, STAGE_EFFORT_USAGE]);
    expect(makeClient).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(makeDirectory).not.toHaveBeenCalled();
  });
});

// ── 段の走りの探索の出来事の列（旗 v12.ids・v12.search-repair が on の段の走りの `search_repair`。Issue #746）──────────────────────
//
// 偽物の LLM・判定と、出来事（要求）で進める偽物の時計で閉じる（時刻を読む回数では進めない）。時計は B1 の要求で 1000・B3' で 200・
// 道具付きの直す段で 3000・欄だけの直しで 500・ほかの構造化出力で 100 ミリ秒進み、コードの段の中では進まない。だから出来事の時間は、
// その出来事が含んだ段の行の `duration_ms` の和に等しい。期待の違反の数と失敗の集合は、台本（偽物の検証の結果）から手で組む。

describe("段の走りの探索の出来事の列（旗 v12.ids・v12.search-repair の段の走りの search_repair。Issue #746）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** C7 で R4 の 3 本が不一致になる宣言（率の式を変える） */
  const R4_BAD = V11A_YAML.replace("expression: base * 2", "expression: base * 3");
  /** C7 で R3 の境界の 1 本が不一致になる宣言（closeItem の条件を変える。失敗は場所に写るので欄だけの直しへ流れる） */
  const W1 = V11A_YAML.replace("when: amount > 0", "when: amount > 1");
  /** 静的チェックに落ちる宣言 */
  const BROKEN = `${V11A_YAML}entities: [\n`;
  /** B3 で R3 の操作が結び付かない宣言（B3' を流さない） */
  const MISS = V11A_YAML.replace("  - name: closeItem", "  - name: closeIt");
  const QUOTE_746 = "全体の率";
  /** 旗 ids の走りの試験 ID（T2 の場合の順にコードが振る `case:N`。R2 は構造の要件で T2 に書かない） */
  const caseIdOf = (name: string): string => {
    const tests = (v11aTestSpec() as { readonly tests: readonly { readonly id: string; readonly target: { readonly requirementId: string } }[] }).tests.filter(
      (test) => test.target.requirementId !== "R2",
    );
    const index = tests.findIndex((test) => test.id === name);
    expect(index, name).toBeGreaterThanOrEqual(0);
    return `case:${String(index + 1)}`;
  };
  const R4_CASES = ["r4-normal", "r4-abnormal", "r4-boundary"].map(caseIdOf);
  const R3_CASES = ["r3-normal", "r3-abnormal", "r3-boundary"].map(caseIdOf);
  const R1_CASES = ["r1-normal", "r1-abnormal", "r1-boundary"].map(caseIdOf);
  const textOf746 = (id: string): string => V11A_BASE_LIST.requirements.find((requirement) => requirement.id === id)?.text ?? "";
  /** B3' の判定（`ids` の要件に、`rejects` だけ拒否。拒否の引用は要件の文） */
  const judged = (ids: readonly string[], rejects: readonly string[] = []): RecordedCall =>
    structured({
      judgments: ids.map((requirementId) =>
        rejects.includes(requirementId)
          ? { requirementId, verdict: "reject", kind: "mismatch", quote: textOf746(requirementId) }
          : { requirementId, verdict: "accept", kind: null, quote: null },
      ),
    });
  const ALL = ["R1", "R2", "R3", "R4"] as const;
  const repairTo = (yaml: string, disputes: readonly string[] = []): RecordedCall => ({
    kind: "tools",
    response: { kind: "done", declaration: { declaration: yaml, disputes: disputes.map((testId) => ({ testId, quote: QUOTE_746 })) }, usage: undefined },
  });
  const overturn = (testIds: readonly string[]): RecordedCall =>
    structured({ decisions: testIds.map((testId) => ({ testId, verdict: "overturn", reason: "期待が誤り", quote: QUOTE_746 })) });
  const closeBody = (expression: string, extra: readonly string[] = []): string =>
    ["- name: closeItem", "  entity: item", "  kind: update", "  set:", "    kind: beta", `  when: ${expression}`, ...extra].join("\n");
  const fieldTo = (expression: string, disputes: readonly string[] = [], extra: readonly string[] = []): RecordedCall =>
    structured({
      replacements: [{ location: "action:item.closeItem", element: closeBody(expression, extra) }],
      disputes: disputes.map((testId) => ({ testId, quote: QUOTE_746 })),
    });
  const HUGE = [`  # ${"x".repeat(AGENT_LIMITS.declarationBytes)}`];
  /**
   * 目印の行（`# unmark:R1,R2`・`# reject:R4`）を持つ宣言だけ、B3' を偽物が返す（目印の要件を unmarked・拒否にし、ほかは受理。呼び出しなし）。
   * ほかの宣言は本物の段
   */
  const markedDeclCheck = (): void => {
    const original = declCheckStage.runDeclCheck;
    vi.spyOn(declCheckStage, "runDeclCheck").mockImplementation(async (input) => {
      const unmarkedIds = /# unmark:([A-Z0-9,]+)/u.exec(input.declaration.source)?.[1]?.split(",") ?? [];
      const rejectedIds = /# reject:([A-Z0-9,]+)/u.exec(input.declaration.source)?.[1]?.split(",") ?? [];
      if (unmarkedIds.length === 0 && rejectedIds.length === 0) return original(input);
      const ids = input.list.requirements.map((requirement) => requirement.id);
      return {
        ok: true,
        value: {
          declarationSha256: await sha256Hex(input.declaration.source),
          judgments: ids.map((requirementId) =>
            unmarkedIds.includes(requirementId)
              ? { requirementId, verdict: "unmarked" as const }
              : rejectedIds.includes(requirementId)
                ? { requirementId, verdict: "reject" as const, kind: "mismatch" as const, quote: textOf746(requirementId) }
                : { requirementId, verdict: "accept" as const, kind: null, quote: null },
          ),
          targets: ids.filter((id) => !unmarkedIds.includes(id)),
          unmarked: ids.filter((id) => unmarkedIds.includes(id)),
        },
      };
    });
  };

  /** 出来事で進める偽物の時計（時刻を読む回数では進まない） */
  const COSTS: Readonly<Record<string, number>> = { [WRITE_V11A_SCHEMA_NAME]: 1000, [DECL_CHECK_SCHEMA_NAME]: 200, tools: 3000, [FIELD_REPAIR_SCHEMA_NAME]: 500 };
  const eventClock = () => {
    let now = 0;
    return { now: () => now, onRequest: (schemaName: string) => (now += COSTS[schemaName] ?? 100) };
  };

  // 同じ台本の上流（C1〜T2）を 1 回流し、t2-b1 の checkpoint を共有する
  let checkpoint746 = "";
  beforeAll(async () => {
    const whole = `${directory}/sr746-whole`;
    await runV11aCli({ dir: whole, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2" });
    checkpoint746 = `${whole}/${stageCheckpointFile("t2-b1")}`;
  });
  const HEAD_746 = (): RecordedCall[] => [...v12Head(), structured(v11aJudgments())].slice(0, 6);

  type Json = Record<string, any>;
  /** 範囲 write..judge の段の走りを流し、CLI が書いた stage-run.json を読む */
  async function stageRun746(name: string, calls: readonly RecordedCall[]) {
    const dir = `${directory}/sr746-${name}`;
    const run = await runStageCli({ dir, args: ["--stage-start", "write", "--stage-input", checkpoint746], calls, pipeline: "v1.2", clock: eventClock() });
    expect(run.errors.filter((line) => line.startsWith("stage-input:")), name).toEqual([]);
    const text = await fs.readFile(`${dir}/${STAGE_RUN_RECORD_FILE}`, "utf8");
    const record = JSON.parse(text) as Json;
    return { run, text, record, search: record["search_repair"] as Json | undefined, stages: record["stages"] as readonly Json[] };
  }
  /** 同じ台本の一気通貫（納品物の search-repair.json と照らす比較元） */
  async function wholeRun746(name: string, calls: readonly RecordedCall[]) {
    const dir = `${directory}/sr746-whole-${name}`;
    const run = await runV11aCli({ dir, calls: [...HEAD_746(), ...calls], pipeline: "v1.2" });
    const searchFile = JSON.parse(await fs.readFile(`${dir}/${V12_SEARCH_REPAIR_ARTIFACT_NAME}`, "utf8")) as Json;
    return { run, searchFile };
  }

  /** 違反の数の期待値（種類ごとの内訳から組む。不明は null で和に入れない） */
  const counted = (
    sha: string,
    counts: { readonly miss?: number; readonly rej?: number | null; readonly unm?: number | null; readonly mis?: number; readonly unr?: number },
    unknown: string | null = null,
  ) => {
    const breakdown = {
      "correspondence-miss": counts.miss ?? 0,
      "decl-rejection": counts.rej === undefined ? 0 : counts.rej,
      "decl-unmarked": counts.unm === undefined ? 0 : counts.unm,
      "test-mismatch": counts.mis ?? 0,
      "test-unresolved": counts.unr ?? 0,
    };
    return {
      kind: "counted",
      declaration_sha256: sha,
      breakdown,
      known_total: Object.values(breakdown).reduce<number>((sum, value) => sum + (value ?? 0), 0),
      unknown: unknown === null ? null : { reason: unknown, declaration_sha256: sha },
    };
  };
  type Tuple = readonly [string, string | null, string | null];
  /** 失敗の集合の指紋の期待値（(種類, 試験 ID, 要件 ID) の組を JSON の文字列の順に並べた配列の JSON の SHA-256） */
  const fingerprint = (tuples: readonly Tuple[]): Promise<string> =>
    sha256Hex(`[${tuples.map((tuple) => JSON.stringify(tuple)).sort().join(",")}]`);
  const rej = (id: string): Tuple => ["decl-rejection", null, id];
  const unm = (id: string): Tuple => ["decl-unmarked", null, id];
  const mis = (testId: string, id: string): Tuple => ["test-mismatch", testId, id];

  /** 版・数え直し・往復の要点（seq の順） */
  const outline = (search: Json): readonly unknown[] =>
    (search["events"] as readonly Json[]).map((event) =>
      event["event"] === "version"
        ? ["version", event["seq"], event["origin"], event["round"], event["parent_seq"], event["adoption"]]
        : event["event"] === "recount"
          ? ["recount", event["seq"], event["cause"], event["before_seq"]]
          : ["round", event["seq"], event["round"], event["hand"], event["result"]],
    );
  const eventsOf = (search: Json, kind: string): readonly Json[] => (search["events"] as readonly Json[]).filter((event) => event["event"] === kind);

  /** 区間の段の名前（添字の区間を記録の stages に当てる） */
  const namesIn = (stages: readonly Json[], span: Json | null): readonly string[] =>
    span === null ? [] : stages.slice(span["first"] as number, (span["last"] as number) + 1).map((stage) => stage["stage"] as string);
  const msIn = (stages: readonly Json[], span: Json | null): number | null =>
    span === null ? null : stages.slice(span["first"] as number, (span["last"] as number) + 1).reduce((sum, stage) => sum + (stage["duration_ms"] as number), 0);

  /**
   * (8) の構造の検査：各出来事の区間が記録の stages の実際の段に当たり、上位の区間（初版・作り直しの作る区間と評価する区間・その数え直し・
   * 往復）が段の行の 0 から隙間も重なりも無く並び、⑦ まで届いた走りは次の行が judge。時間は区間の duration_ms の和
   */
  function checkStructure(record: Json): void {
    const search = record["search_repair"] as Json;
    const stages = record["stages"] as readonly Json[];
    const events = search["events"] as readonly Json[];
    events.forEach((event, index) => expect(event["seq"]).toBe(index));
    const top: Json[] = [];
    const rounds = events.filter((event) => event["event"] === "round");
    const insideRound = (span: Json | null): boolean =>
      span !== null && rounds.some((round) => round["stage_rows"] !== null && round["stage_rows"]["first"] <= span["first"] && span["last"] <= round["stage_rows"]["last"]);
    for (const event of events) {
      if (event["event"] === "version") {
        const make = event["stage_rows"]["make"] as Json | null;
        const evaluate = event["stage_rows"]["evaluate"] as Json | null;
        expect(namesIn(stages, make)).toEqual([event["origin"] === "repair" ? "repair" : "write"]);
        expect(event["make_ms"]).toBe(msIn(stages, make));
        const names = namesIn(stages, evaluate);
        expect(names[0]).toBe("static-check");
        for (const name of names) expect(["static-check", "name-check", "decl-check", "run-tests"]).toContain(name);
        // 比べた一番良い状態は、比べた版（write でも未決でもない版）だけが持ち、それより前の出来事を指す
        if (event["origin"] === "write" || event["adoption"] === "pending") expect(event["compared_seq"]).toBeNull();
        else expect(event["compared_seq"]).toBeLessThan(event["seq"] as number);
        if (event["adoption"] !== "pending") {
          expect(event["evaluate_ms"]).toBe(msIn(stages, evaluate));
          expect(names.at(-1)).toBe(event["violations"]["kind"] === "static-check-failed" ? "static-check" : "run-tests");
        } else {
          expect(event["evaluate_ms"]).toBeNull();
        }
        if (event["origin"] !== "repair") {
          if (make !== null) top.push(make);
          if (evaluate !== null) top.push(evaluate);
        }
      } else if (event["event"] === "recount") {
        for (const name of namesIn(stages, event["stage_rows"])) expect(["static-check", "name-check", "run-tests", "carry-over"]).toContain(name);
        if (event["stage_rows"] !== null && !insideRound(event["stage_rows"])) top.push(event["stage_rows"]);
      } else {
        const span = event["stage_rows"] as Json;
        expect(namesIn(stages, span)[0]).toBe("repair");
        if (event["duration_ms"] !== null) expect(event["duration_ms"]).toBe(msIn(stages, span));
        if (event["result"]["kind"] === "version") {
          const version = events[event["result"]["version_seq"] as number] as Json;
          expect(version["round"]).toBe(event["round"]);
          expect(insideRound(version["stage_rows"]["make"])).toBe(true);
          expect(version["stage_rows"]["make"]["first"]).toBe(span["first"]);
        }
        top.push(span);
      }
    }
    const sorted = [...top].sort((a, b) => (a["first"] as number) - (b["first"] as number));
    let next = 0;
    for (const span of sorted) {
      expect(span["first"]).toBe(next);
      next = (span["last"] as number) + 1;
    }
    if (record["stopped"] === null) {
      expect(stages[next]?.["stage"]).toBe("judge");
      expect(next).toBe(stages.length - 1);
    } else {
      expect(next).toBe(stages.length);
    }
  }

  /** 一気通貫の納品物（search-repair.json）の版・数え直し・往復と、出来事の列の同じ値が一致する（記録の行き先が増えただけ） */
  function matchesDeliverable(search: Json, file: Json): void {
    expect(eventsOf(search, "version").map((event) => ({ origin: event["origin"], declaration_sha256: event["declaration_sha256"], violations: event["violations"], adopted: event["adoption"] === "adopted" }))).toEqual(
      (file["versions"] as readonly Json[]).map((version) => ({ origin: version["origin"], declaration_sha256: version["declaration_sha256"], violations: version["violations"], adopted: version["adopted"] })),
    );
    // 納品物は B3' を流していない版も空の件数を持つが、段の走りの記録は未実施を null にする（静的チェックの落ちと、理由の付いた不明）
    const declRan = (violations: Json): boolean => violations["kind"] !== "static-check-failed" && violations["unknown"] === null;
    expect(eventsOf(search, "version").map((event) => event["discarded"])).toEqual(
      (file["versions"] as readonly Json[]).map((version) =>
        version["discarded"] === null || !declRan(version["violations"])
          ? null
          : { unmarked: (version["discarded"]["unmarked"] as readonly string[]).length, rejections: version["discarded"]["rejections"] },
      ),
    );
    expect(eventsOf(search, "recount").map((event) => ({ cause: event["cause"], declaration_sha256: event["declaration_sha256"], violations: event["violations"] }))).toEqual(file["recounts"]);
    expect(
      eventsOf(search, "round").map((event) => ({
        hand: event["hand"],
        locations: event["locations"],
        unlocated: event["unlocated"],
        refused: event["result"]["kind"] === "refused" ? MERGE_REFUSALS[event["result"]["refusal"] as keyof typeof MERGE_REFUSALS] : null,
        additions: event["additions"],
      })),
    ).toEqual(file["rounds"]);
    expect(search["rewritten"]).toBe(file["rewritten"]);
    expect((eventsOf(search, "version").concat(eventsOf(search, "recount")).find((event) => event["seq"] === search["best_seq"]) as Json)["declaration_sha256"]).toBe(file["best_declaration_sha256"]);
  }

  // ── 台本 ─────────────────────────────────────────────────────────

  /** (1) 不採用が続いて停滞で止まる（作り直しを含む）：同じ拒否 R3 と R4 の不一致 3 の版が採れない */
  const STAGNATION = (): RecordedCall[] => [
    structured({ declaration: R4_BAD }), judged(ALL, ["R3"]),
    repairTo(R4_BAD), judged(ALL, ["R3"]),
    repairTo(R4_BAD), judged(ALL, ["R3"]),
    structured({ declaration: R4_BAD }), judged(ALL, ["R3"]),
    repairTo(R4_BAD), judged(ALL, ["R3"]),
  ];
  /** (2) 拒否の数が 4 → 3 → 2 → 1 と減って採り、同数の 2 版が採れずに点検 6 を使い切る */
  const ADOPTING = (): RecordedCall[] => [
    structured({ declaration: V11A_YAML }), judged(ALL, ["R1", "R2", "R3", "R4"]),
    repairTo(V11A_YAML), judged(ALL, ["R2", "R3", "R4"]),
    repairTo(V11A_YAML), judged(ALL, ["R3", "R4"]),
    repairTo(V11A_YAML), judged(ALL, ["R3"]),
    repairTo(V11A_YAML), judged(ALL, ["R3"]),
    repairTo(V11A_YAML), judged(ALL, ["R3"]),
  ];
  const UNMARK_R1 = `${V11A_YAML}# unmark:R1\n`;
  /** (3) 網羅（R4 の試験を棄却）と採用（R1 の unmarked を確定へ移す）の数え直し。どちらも SHA は同じで失敗の集合が変わる */
  const RECOUNTS = (): RecordedCall[] => [
    structured({ declaration: R4_BAD }), judged(ALL, ["R1", "R3"]),
    repairTo(R4_BAD, R4_CASES), overturn(R4_CASES),
    judged(["R1", "R2", "R3"], ["R1", "R3"]),
    repairTo(UNMARK_R1),
  ];
  /** (4) 同数で集合の違う候補・静的チェックに落ちた版・B3' を流していない版（作り直し）を交ぜて停滞で止める */
  const SETS = (): RecordedCall[] => [
    structured({ declaration: V11A_YAML }), judged(ALL, ["R3"]),
    repairTo(V11A_YAML), judged(ALL, ["R1"]),
    repairTo(BROKEN),
    structured({ declaration: MISS }),
    repairTo(V11A_YAML), judged(ALL, ["R3"]),
  ];
  /** (5)(8) 欄だけの直しのマージを断った往復と、R3 の境界の試験の棄却による網羅の数え直しを交ぜる */
  const MIXED = (): RecordedCall[] => [
    structured({ declaration: W1 }), judged(ALL),
    fieldTo("amount > 0", [], HUGE),
    fieldTo("amount > 0", [R3_CASES[2] as string]), overturn([R3_CASES[2] as string]),
    judged(["R1", "R2", "R4"]),
  ];
  /** (5) 裁定で Plan に戻した往復 */
  const RETURNED = (): RecordedCall[] => [
    structured({ declaration: V11A_YAML }), judged(ALL, ["R3"]),
    repairTo(V11A_YAML, [R4_CASES[0] as string]),
    structured({ decisions: [{ testId: R4_CASES[0], verdict: "return-to-plan", reason: "", quote: "" }] }),
  ];

  it("(1) 停滞で止まる走り：版の出どころ・往復の番号・親・採否と往復の出来事が停止の順どおりに並び、各版の違反の全欄と指紋が台本から組んだ値で、最後の一番良い状態の SHA が記録の宣言と一致する", async () => {
    const { record, search } = await stageRun746("stagnation", STAGNATION());
    if (search === undefined) throw new Error("探索の出来事の列が無い");
    expect(record["verification"]["stop_reason"]).toBe("stagnation");
    // 停止の順（stagnationAction）：直す・直す（2 つ採れない）→ 作り直し（往復を数えない）→ 直す（作り直しのあと 2 つ採れない）→ 止める
    expect(outline(search)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "repair", { kind: "version", version_seq: 2 }],
      ["version", 2, "repair", 1, 0, "not-adopted"],
      ["round", 3, 2, "repair", { kind: "version", version_seq: 4 }],
      ["version", 4, "repair", 2, 0, "not-adopted"],
      ["version", 5, "rewrite", 2, 0, "not-adopted"],
      ["round", 6, 3, "repair", { kind: "version", version_seq: 7 }],
      ["version", 7, "repair", 3, 0, "not-adopted"],
    ]);
    const sha = await sha256Hex(R4_BAD);
    const expectedFingerprint = await fingerprint([rej("R3"), ...R4_CASES.map((testId) => mis(testId, "R4"))]);
    for (const version of eventsOf(search, "version")) {
      expect(version["declaration_sha256"]).toBe(sha);
      expect(version["violations"]).toEqual(counted(sha, { rej: 1, mis: 3 }));
      expect(version["failure_set_sha256"]).toBe(expectedFingerprint);
      expect(version["discarded"]).toEqual(version["adoption"] === "adopted" ? null : { unmarked: 0, rejections: 1 });
    }
    expect(search["best_seq"]).toBe(0);
    expect(search["rewritten"]).toBe(true);
    expect(search["stop"]).toEqual({ reason: "stagnation", stage: null, kind: null });
    expect((search["events"] as readonly Json[])[search["best_seq"] as number]?.["declaration_sha256"]).toBe(record["declaration"]["sha256"]);
    // 往復の出来事の数は記録の往復の数（rewrite を数えない）
    expect(eventsOf(search, "round")).toHaveLength(record["verification"]["round_trips"] as number);
    checkStructure(record);
    matchesDeliverable(search, (await wholeRun746("stagnation", STAGNATION())).searchFile);
  });

  it("(2) 採用が挟まる走り：採った候補のあとの候補の親は採った版を指し、採らなかった候補のあとも一番良い状態が変わらない。各版の違反は台本の拒否の数（0 に固定・一番良い版の写しは落ちる）", async () => {
    const { record, search } = await stageRun746("adopting", ADOPTING());
    if (search === undefined) throw new Error("探索の出来事の列が無い");
    expect(record["verification"]["stop_reason"]).toBe("limit");
    expect(outline(search)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "repair", { kind: "version", version_seq: 2 }],
      ["version", 2, "repair", 1, 0, "adopted"],
      ["round", 3, 2, "repair", { kind: "version", version_seq: 4 }],
      ["version", 4, "repair", 2, 2, "adopted"],
      ["round", 5, 3, "repair", { kind: "version", version_seq: 6 }],
      ["version", 6, "repair", 3, 4, "adopted"],
      ["round", 7, 4, "repair", { kind: "version", version_seq: 8 }],
      ["version", 8, "repair", 4, 6, "not-adopted"],
      ["round", 9, 5, "repair", { kind: "version", version_seq: 10 }],
      ["version", 10, "repair", 5, 6, "not-adopted"],
    ]);
    const sha = await sha256Hex(V11A_YAML);
    const rejected = [["R1", "R2", "R3", "R4"], ["R2", "R3", "R4"], ["R3", "R4"], ["R3"], ["R3"], ["R3"]];
    const versions = eventsOf(search, "version");
    for (const [index, ids] of rejected.entries()) {
      expect(versions[index]?.["violations"]).toEqual(counted(sha, { rej: ids.length }));
      expect(versions[index]?.["failure_set_sha256"]).toBe(await fingerprint(ids.map(rej)));
    }
    expect(search["best_seq"]).toBe(6);
    // 数え直しの無い走りでは、比べた状態は親と同じ
    for (const version of versions.slice(1)) expect(version["compared_seq"]).toBe(version["parent_seq"]);
    expect(search["stop"]).toEqual({ reason: "limit", stage: null, kind: null });
    checkStructure(record);
    matchesDeliverable(search, (await wholeRun746("adopting", ADOPTING())).searchFile);
  });

  it("(3) 同じ SHA の数え直し：網羅と採用の数え直しの違反の全欄と指紋が台本から組んだ値で、数え直しのあとに始まる往復の候補の親がその数え直しを指し、同じ往復の候補の親は数え直しの前の状態で、比べた状態（compared_seq）はその数え直し（指紋だけを更新して内訳を古い値のままにする実装・比べた状態を親の写しにする実装は落ちる）", async () => {
    markedDeclCheck();
    const { record, search } = await stageRun746("recounts", RECOUNTS());
    if (search === undefined) throw new Error("探索の出来事の列が無い");
    expect(record["verification"]["stop_reason"]).toBe("completed");
    expect(outline(search)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "repair", { kind: "version", version_seq: 3 }],
      ["recount", 2, "coverage", 0],
      ["version", 3, "repair", 1, 0, "not-adopted"],
      ["round", 4, 2, "repair", { kind: "version", version_seq: 5 }],
      ["version", 5, "repair", 2, 2, "adopted"],
      ["recount", 6, "adopted", 5],
    ]);
    const [bad, unmarked] = [await sha256Hex(R4_BAD), await sha256Hex(UNMARK_R1)];
    const events = search["events"] as readonly Json[];
    expect(events[0]?.["violations"]).toEqual(counted(bad, { rej: 2, mis: 3 }));
    expect(events[0]?.["failure_set_sha256"]).toBe(await fingerprint([rej("R1"), rej("R3"), ...R4_CASES.map((testId) => mis(testId, "R4"))]));
    // 網羅の数え直し：SHA は初版と同じで、R4 の試験が棄却されて不一致 3 → 0（拒否 R1・R3 は引き継ぐ）
    expect(events[2]?.["declaration_sha256"]).toBe(bad);
    expect(events[2]?.["violations"]).toEqual(counted(bad, { rej: 2 }));
    expect(events[2]?.["failure_set_sha256"]).toBe(await fingerprint([rej("R1"), rej("R3")]));
    expect(events[2]?.["failure_set_sha256"]).not.toBe(events[0]?.["failure_set_sha256"]);
    // 採用の数え直し：SHA は採った版と同じで、R1 の unmarked を確定へ移して unmarked 1 → 0
    expect(events[5]?.["violations"]).toEqual(counted(unmarked, { unm: 1 }));
    expect(events[5]?.["failure_set_sha256"]).toBe(await fingerprint([unm("R1")]));
    expect(events[6]?.["declaration_sha256"]).toBe(unmarked);
    expect(events[6]?.["violations"]).toEqual(counted(unmarked, {}));
    expect(events[6]?.["failure_set_sha256"]).toBe(await fingerprint([]));
    expect(search["best_seq"]).toBe(6);
    // 親と比べた状態：同じ往復の候補（seq 3）の親は数え直しの前の状態（往復を始めた時点の一番良い状態＝seq 0）で、採否は網羅の数え直し
    // （seq 2）と比べた。数え直しのあとに始まる次の往復の候補（seq 5）の親はその数え直しで、比べた状態も同じ
    expect(events[3]?.["parent_seq"]).toBe(0);
    expect(events[3]?.["compared_seq"]).toBe(2);
    expect(events[3]?.["compared_seq"]).not.toBe(events[3]?.["parent_seq"]);
    expect(events[5]?.["parent_seq"]).toBe(2);
    expect(events[5]?.["compared_seq"]).toBe(2);
    expect(events[0]?.["compared_seq"]).toBeNull();
    checkStructure(record);
    matchesDeliverable(search, (await wholeRun746("recounts", RECOUNTS())).searchFile);
  });

  it("(4) 失敗の集合の指紋：同数で集合の違う不採用の候補の指紋は候補自身の集合の値で一番良い版と違い、静的チェックに落ちた版・B3' を流していない版の違反の全欄と指紋も台本の値。初版だけで終わる走りも同じ", async () => {
    const { record, search } = await stageRun746("sets", SETS());
    if (search === undefined) throw new Error("探索の出来事の列が無い");
    expect(outline(search)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "repair", { kind: "version", version_seq: 2 }],
      ["version", 2, "repair", 1, 0, "not-adopted"],
      ["round", 3, 2, "repair", { kind: "version", version_seq: 4 }],
      ["version", 4, "repair", 2, 0, "not-adopted"],
      ["version", 5, "rewrite", 2, 0, "not-adopted"],
      ["round", 6, 3, "repair", { kind: "version", version_seq: 7 }],
      ["version", 7, "repair", 3, 0, "not-adopted"],
    ]);
    const events = search["events"] as readonly Json[];
    const [good, broken, miss] = [await sha256Hex(V11A_YAML), await sha256Hex(BROKEN), await sha256Hex(MISS)];
    // 同数（1）で集合の違う候補：候補の指紋は候補自身の集合（R1 の拒否）の値で、一番良い版（R3 の拒否）の指紋と違う
    expect(events[0]?.["violations"]).toEqual(counted(good, { rej: 1 }));
    expect(events[2]?.["violations"]).toEqual(counted(good, { rej: 1 }));
    expect(events[0]?.["failure_set_sha256"]).toBe(await fingerprint([rej("R3")]));
    expect(events[2]?.["failure_set_sha256"]).toBe(await fingerprint([rej("R1")]));
    expect(events[2]?.["failure_set_sha256"]).not.toBe(events[0]?.["failure_set_sha256"]);
    // 静的チェックに落ちた版：違反は最悪の種類だけで、失敗の集合は静的チェックの 1 件
    expect(events[4]?.["violations"]).toEqual({ kind: "static-check-failed", declaration_sha256: broken });
    expect(events[4]?.["failure_set_sha256"]).toBe(await fingerprint([["static-check", null, null]]));
    // B3' を流していないので捨てた件数は未実施（0 にしない）
    expect(events[4]?.["discarded"]).toBeNull();
    // B3' を流していない版（B3 で R3 の操作が結び付かない）：拒否・unmarked は不明（null）で和に入れない。R3 の試験 3 本が不一致
    expect(events[5]?.["violations"]).toEqual(counted(miss, { miss: 1, rej: null, unm: null, mis: 3 }, "name-check"));
    expect(events[5]?.["failure_set_sha256"]).toBe(await fingerprint([["correspondence-miss", null, "R3"], ...R3_CASES.map((testId) => mis(testId, "R3"))]));
    expect(events[5]?.["discarded"]).toBeNull();
    expect(events[7]?.["failure_set_sha256"]).toBe(events[0]?.["failure_set_sha256"]);
    checkStructure(record);
    matchesDeliverable(search, (await wholeRun746("sets", SETS())).searchFile);
    // 初版だけで終わる走り：違反は全部 0、失敗の集合は空
    const single = await stageRun746("single", [structured({ declaration: V11A_YAML }), judged(ALL)]);
    expect(outline(single.search as Json)).toEqual([["version", 0, "write", 0, null, "adopted"]]);
    expect((single.search as Json)["events"][0]["violations"]).toEqual(counted(good, {}));
    expect((single.search as Json)["events"][0]["failure_set_sha256"]).toBe(await fingerprint([]));
    expect((single.search as Json)["stop"]).toEqual({ reason: "completed", stage: null, kind: null });
    checkStructure(single.record);
  });

  it("(5) 版を作らない往復：マージを断った往復は往復の出来事だけが増えて結果は断った分類、裁定で Plan に戻した往復も版を作らない。要求の列・停止の順・判定は同じ台本の一気通貫と同じ", async () => {
    const mixed = await stageRun746("mixed", MIXED());
    const search = mixed.search as Json;
    expect(outline(search)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "field-repair", { kind: "refused", refusal: "bytes" }],
      ["round", 2, 2, "field-repair", { kind: "version", version_seq: 4 }],
      ["recount", 3, "coverage", 0],
      ["version", 4, "repair", 2, 0, "not-adopted"],
    ]);
    expect(eventsOf(search, "version")).toHaveLength(2);
    expect(mixed.record["verification"]["round_trips"]).toBe(2);
    const whole = await wholeRun746("mixed", MIXED());
    matchesDeliverable(search, whole.searchFile);
    // 段の走りの要求の列は一気通貫の B1 から先の要求の列と同じ（記録を足しても要求・停止の順・判定は変わらない）
    const wholeTail = whole.run.recording.structured.slice(HEAD_746().length).map((request) => request.schemaName);
    expect(mixed.run.structuredRequests.map((request) => request.schemaName)).toEqual(wholeTail);
    expect(mixed.record["verification"]["stop_reason"]).toBe(whole.run.summary["stop_reason"]);
    expect(mixed.record["stage_judge_verdict"]).toBe(whole.run.summary["verdict"]);
    expect(mixed.run.clientErrors).toEqual([]);
    checkStructure(mixed.record);

    const returned = await stageRun746("returned", RETURNED());
    expect(returned.run.code).toBe(EXIT_RETURN_TO_PLAN);
    expect(outline(returned.search as Json)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "repair", { kind: "return-to-plan" }],
    ]);
    expect((returned.search as Json)["stop"]).toEqual({ reason: "unresolved", stage: null, kind: null });
    checkStructure(returned.record);
    matchesDeliverable(returned.search as Json, (await wholeRun746("returned", RETURNED())).searchFile);
  });

  it("(6) 早期停止：初版の評価の途中・修復の要求の途中・採用の確定（持ち越しの更新）の途中で止まる走りは、止まるまでの出来事を出し、未完了の区間が pending・null。探索に入らずに止まった走りは欄を持たず、修復の後の持ち越しは参照のため残す行で更新が通って一部で終わる", async () => {
    // 初版の評価の途中（B3' の形の落ち 2 回）
    const firstEval = await stageRun746("stop-first-eval", [structured({ declaration: V11A_YAML }), structured({ judgments: [] }), structured({ judgments: [] })]);
    expect(firstEval.record["stopped"]).toMatchObject({ stage: "decl-check", kind: "malformed" });
    const pendingFirst = (firstEval.search as Json)["events"] as readonly Json[];
    expect(pendingFirst).toHaveLength(1);
    expect(pendingFirst[0]).toMatchObject({ event: "version", origin: "write", adoption: "pending", violations: null, failure_set_sha256: null, discarded: null, evaluate_ms: null, make_ms: 1000 });
    expect(namesIn(firstEval.stages, pendingFirst[0]?.["stage_rows"]["evaluate"])).toEqual(["static-check", "name-check", "decl-check"]);
    expect((firstEval.search as Json)["best_seq"]).toBeNull();
    expect((firstEval.search as Json)["stop"]).toEqual({ reason: "stopped", stage: "decl-check", kind: "malformed" });
    checkStructure(firstEval.record);

    // 修復の要求の途中（直す段の応答が無い）
    const inRepair = await stageRun746("stop-repair", [structured({ declaration: V11A_YAML }), judged(ALL, ["R3"])]);
    expect(inRepair.record["stopped"]).toMatchObject({ stage: "repair" });
    expect(outline(inRepair.search as Json)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "repair", { kind: "repair-stopped" }],
    ]);
    expect((inRepair.search as Json)["events"][1]["duration_ms"]).toBeNull();
    expect((inRepair.search as Json)["best_seq"]).toBe(0);
    checkStructure(inRepair.record);

    // 採用の確定（持ち越しの更新）の途中：全要件を unmarked にした候補を採り、全件持ち越しで止まる
    markedDeclCheck();
    const inCommit = await stageRun746("stop-commit", [structured({ declaration: R4_BAD }), judged(ALL, ["R1", "R3"]), repairTo(`${V11A_YAML}# unmark:R1,R2,R3,R4\n`)]);
    expect(inCommit.record["stopped"]).toMatchObject({ stage: "carry-over", kind: "unmet" });
    expect(outline(inCommit.search as Json)).toEqual([
      ["version", 0, "write", 0, null, "adopted"],
      ["round", 1, 1, "repair", { kind: "version", version_seq: 2 }],
      ["version", 2, "repair", 1, 0, "adopted"],
      ["recount", 3, "adopted", 2],
    ]);
    const commitEvents = (inCommit.search as Json)["events"] as readonly Json[];
    expect(commitEvents[3]).toMatchObject({ violations: null, failure_set_sha256: null });
    expect(namesIn(inCommit.stages, commitEvents[3]?.["stage_rows"])).toEqual(["carry-over"]);
    expect(commitEvents[1]?.["duration_ms"]).toBeNull();
    expect((inCommit.search as Json)["best_seq"]).toBe(2);
    checkStructure(inCommit.record);

    // 修復の後の持ち越し：R3 の unmarked を確定へ移したあと、R1 の試験を全部棄却する。R1 の行は R4 の行の見出しの元が指すので
    // 参照のため残り、持ち越しの更新（網羅の落ち）が通る。正しい宣言へ修復した版が残る要件（R2・R4）で通り、一部で終わる
    const afterRepair = await stageRun746("stop-after-repair", [
      structured({ declaration: `${R4_BAD}# unmark:R3\n# reject:R1\n` }),
      repairTo(V11A_YAML, R1_CASES),
      overturn(R1_CASES),
      judged(["R2", "R4"]),
    ]);
    expect(afterRepair.record["stopped"]).toBeNull();
    expect(afterRepair.record["stage_judge_verdict"]).toBe("partial");
    expect((afterRepair.search as Json)["events"].some((event: Json) => event["event"] === "recount" && event["cause"] === "coverage")).toBe(true);
    expect(
      (afterRepair.record["final_carry_over"] as readonly { requirementId: string }[] | undefined)?.map((entry) => entry.requirementId),
    ).toEqual(["R1", "R3"]);
    checkStructure(afterRepair.record);

    // 探索に入らずに止まった走り（B1 の応答が無い）は欄を持たない
    const noSearch = await stageRun746("stop-before-search", []);
    expect(noSearch.record["stopped"]).toMatchObject({ stage: "write" });
    expect(noSearch.record).not.toHaveProperty("search_repair");
  });

  it("(6b) 修復の途中の持ち越しの更新で全件持ち越しになり止まるとき、開いた探索の回は pending・duration_ms null のまま、段の並びは持ち越しまでで閉じる", async () => {
    markedDeclCheck();
    const result = await stageRun746("stop-in-round-carry", [
      structured({ declaration: `${W1}# unmark:R1,R2,R4\n` }),
      fieldTo("amount > 0", R3_CASES),
      overturn(R3_CASES),
    ]);
    expect(result.record["stopped"]).toMatchObject({ stage: "carry-over", kind: "unmet" });
    const search = result.search as Json;
    const rounds = eventsOf(search, "round");
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({ event: "round", round: 1, result: { kind: "pending" }, duration_ms: null });
    expect(namesIn(result.stages, rounds[0]?.["stage_rows"])).toEqual(["repair", "arbitration", "coverage", "carry-over"]);
    checkStructure(result.record);
  });

  it("(7) 時間：出来事で進める時計で、作る時間・評価する時間・往復の時間が期待のミリ秒になり、段の行の duration_ms は時計から組んだ値のまま", async () => {
    const { record, search } = await stageRun746("time", STAGNATION());
    const events = (search as Json)["events"] as readonly Json[];
    // B1 1000・B3' 200・道具付きの直す段 3000（コードの段は 0）
    expect(events.filter((event) => event["event"] === "version").map((event) => [event["origin"], event["make_ms"], event["evaluate_ms"]])).toEqual([
      ["write", 1000, 200],
      ["repair", 3000, 200],
      ["repair", 3000, 200],
      ["rewrite", 1000, 200],
      ["repair", 3000, 200],
    ]);
    expect(events.filter((event) => event["event"] === "round").map((event) => event["duration_ms"])).toEqual([3200, 3200, 3200]);
    const durations: Record<string, number> = { write: 1000, "decl-check": 200, repair: 3000 };
    for (const stage of record["stages"] as readonly Json[]) expect(stage["duration_ms"], stage["stage"]).toBe(durations[stage["stage"] as string] ?? 0);
    // 網羅の数え直しと裁定を含む往復：直す段 3000・裁定 100・候補の B3' 200
    markedDeclCheck();
    const recounts = await stageRun746("time-recounts", RECOUNTS());
    expect(eventsOf(recounts.search as Json, "round").map((event) => event["duration_ms"])).toEqual([3300, 3000]);
  });

  it("(8) 段の行への対応：同じ SHA の数え直しと版を作らない往復を交ぜた走りで、各出来事の区間が記録の stages の実際の段の位置と一致する", async () => {
    const { record, search } = await stageRun746("rows", MIXED());
    const names = (record["stages"] as readonly Json[]).map((stage) => stage["stage"]);
    expect(names).toEqual([
      "write", "static-check", "name-check", "decl-check", "run-tests",
      "repair",
      "repair", "arbitration", "coverage", "name-check", "run-tests", "static-check", "name-check", "decl-check", "run-tests",
      "judge",
    ]);
    const events = (search as Json)["events"] as readonly Json[];
    expect(events.map((event) => (event["event"] === "version" ? event["stage_rows"] : event["stage_rows"]))).toEqual([
      { make: { first: 0, last: 0 }, evaluate: { first: 1, last: 4 } },
      { first: 5, last: 5 },
      { first: 6, last: 14 },
      { first: 9, last: 10 },
      { make: { first: 6, last: 6 }, evaluate: { first: 11, last: 14 } },
    ]);
    // 網羅の数え直し（seq 3）を挟む往復の候補：親は往復を始めた時点の一番良い状態（seq 0）、比べた状態はその数え直し
    expect([events[4]?.["parent_seq"], events[4]?.["compared_seq"]]).toEqual([0, 3]);
    checkStructure(record);
  });

  /**
   * 不変の比較元（直す前＝99b6478 の工場で同じ試験の台本を流した出力のダイジェスト）。段の走りの記録は search_repair を除いて照らし
   * （直す前の記録は欄を持たない）、ほかのファイル・要求の列・終了コード・1 行の要約はそのまま照らす。一時の場所の名前は目印に置き換える
   *
   * **Issue #761 の取り直し（旧値と理由）**：ids on・search-repair on の修復の 2 つの入口に、診断の塊 1 つと規則 1 つ（欄だけの直し）を
   * 足したので、修復を呼ぶ ids on の経路の要求の列が変わった。Issue #761 が認める取り直しは ids on の修復の要求を含むものだけなので、
   * 次の 12 経路だけ値を取り直した（段の走りは `write` から `judge` までで修復を呼ぶ。`stage-stop-first-eval` は修復の前に止まるので
   * 旧値のまま。ids off・search-repair off・v1.1a も旧値のまま）：
   *   stage-stagnation 055ebe51…→49a368e9…／stage-adopting 584eaf3e…→23434cca…／stage-sets 25a22183…→8f758fc3…／
   *   stage-mixed c49884f9…→2ea0ad78…／stage-returned 7669c971…→e23b3086…／stage-recounts de005c95…→0843efec…／
   *   stage-stop-repair 4e17820e…→c6d4b2e4…／stage-stop-commit ab11a902…→288415f3…／
   *   whole-stagnation 248017e1…→883aa1dd…／whole-adopting ca3074eb…→092a3533…／whole-sets acd0d9b6…→e13e5689…／
   *   whole-mixed 175e38f8…→25b33209…／whole-recounts 0a657756…→ad7ebe0d…
   *   #761 の注の新値には更新漏れがあり、比較元は bb769d6 の表の値を正とする
   *
   * **Issue #764 の取り直し（旧値と理由）**：ids on・search-repair on の**探索 on の全文の直し**から診断の塊を外し、#761 の前（f9bf3b3）の
   * 要求に戻したので、全文の直しだけを呼ぶ次の 11 経路は #761 の取り直しの前の値に戻った（旧値＝上の #761 の取り直しの値：
   *   stage-stagnation d311973b…／stage-adopting 23434cca…／stage-sets 8f758fc3…／stage-returned e23b3086…／
   *   stage-recounts d78e5d53…／stage-stop-repair c6d4b2e4…／stage-stop-commit f95fbfa3…／whole-stagnation 78f47029…／
   *   whole-adopting 092a3533…／whole-sets e13e5689…／whole-recounts 2940a375…）。欄だけの直しを含む `stage-mixed`・`whole-mixed` は
   * 診断が残るので #761 の取り直しの値のまま
   *
   * **Issue #794 の取り直し（旧値と理由）**：旗 ids の T2 の要求（束の初回・中身のやり直し）に、コードが固定した時計の値の塊「時計」1 つ
   * と R-tsp-13 の末尾の時計の文を足したので、T2 を通る ids on の経路の要求の列が変わった。T2 を通る次の 7 経路だけ取り直した（旧値：
   *   stage-search-repair-off 5dc5994e…／whole-stagnation 248017e1…／whole-adopting ca3074eb…／whole-sets acd0d9b6…／
   *   whole-mixed 2fb98ee3…／whole-recounts 0a657756…／whole-search-repair-off b54b883d…）。`t2-b1` から始める stage-* の走り・
   * ids off・v1.1a は T2 を通らないので旧値のまま。時計の塊と時計の文を位置で外した指紋（`withoutDiagnostics`）は
   * 下の BEFORE_761_RAW・BEFORE_761_REQUESTS・BEFORE_761_BUDGET（旧の指紋）と一致する
   *
   * **Issue #795 の取り直し（旧値と理由）**：旗 ids の B3' の要求に、塊「要件に結び付いた検査」1 つと R-dc-03 の末尾の ids の文を
   * 足したので、B3' を呼ぶ ids on の経路の要求の列が変わった。B3' を呼ぶ ids on の 16 経路だけ取り直した（旧値：
   *   stage-stagnation 055ebe51…／stage-adopting 584eaf3e…／stage-sets 25a22183…／stage-mixed fe2b1148…／
   *   stage-returned 7669c971…／stage-recounts de005c95…／stage-stop-repair 4e17820e…／stage-stop-first-eval fd323bfc…／
   *   stage-stop-commit ab11a902…／whole-stagnation f5adc99b…／whole-adopting a9652bde…／whole-sets fca50c6f…／
   *   whole-mixed 589712b1…／whole-recounts 2a3fe011…／stage-search-repair-off eca92253…／whole-search-repair-off a335530b…）。
   *   ids off・v1.1a は B3' の旗の文を持たないので旧値のまま。塊と規則の文を位置で外した指紋（`withoutDiagnostics`）は
   *   下の BEFORE_761_RAW・BEFORE_761_REQUESTS・BEFORE_761_BUDGET（旧の指紋）と一致する
   */
  const BEFORE_746: Readonly<Record<string, string>> = {
    "stage-stagnation": "7123faace1099eca54b188bcb571d27850bd9a06d9519822ba631e2811914832",
    "stage-adopting": "66a368abcb50c8a6d620c9ce365a457fdb000e40f75af1309df4af8ae19442bd",
    "stage-sets": "af5d0c06cb05d20bf20f02a7c8d64819c5d2acffdf75b33b0c9116173dab873f",
    "stage-mixed": "6c7a8d4405afcfb946478234ddec16bba9b3325e8c7a29fe678868ea02b7fd42",
    "stage-returned": "2c526069477d0913563cb7cfb123d5866564f212d970c40f79662a3ae2ae6261",
    "stage-recounts": "71b516b950f98825c6769da2a9da74d04762aa6acf2dffff1c457acaa0df8e50",
    "stage-stop-repair": "834ed3d14c64c85792a17267fd325d3e910e88530142e546356aaa561d16f331",
    "stage-stop-first-eval": "ffd1c10c0086037dd583e3dffb1c65d426788341d3fbf96c8874fc776b00b225",
    "stage-stop-commit": "798da084657d49892bc8543c867bc560da20559c0706faa411975527127e1450",
    "whole-stagnation": "fba02b2acc1c51880303888c5975fdaf7710b4ba8898c1c318cf571156b60897",
    "whole-adopting": "1c00d9e844350a7930a9f81e82be575c22545c1e2801ddd362ca9c296e9d8ad0",
    "whole-sets": "6d85af64487108677d7f260b3520f78023c0dea2df54c37bd07f6156a50ac4e6",
    "whole-mixed": "c17b8e6f10a4519353a92da2ac6f5e08ac66be6697cecffdef7458d5f255443e",
    "whole-recounts": "d37a80c6bbdf58516957d82600e1651c91cff121c235e911b69e2f6e0c20b849",
    "stage-ids-off": "172356f1f7f84c2aeea7d6f47abe3b139a5871b6c6cbfd27d66ed3ac10f0f427",
    "whole-ids-off": "372c315e1984e65654ec20489ac4b2061feb561eb2d4bafef70c09f34adb5ee0",
    "stage-search-repair-off": "52ffc1bff4ca7a45ef740c522e240e40472074ae502acb462f8aa02d8146d683",
    "whole-search-repair-off": "df1fa5649b563bf458e8905dbfcc2c808f4611ba184047fda6ee670bcd17ba80",
    "stage-v11a": "a9db8acf6308a96669bf63dba74981c54f99be372b949dee6a1a88da7a5df251",
    "whole-v11a": "fa7fab341848889ac397ac89263840c0618331179e12c35ae6ad63d1015cc7de",
  };
  /**
   * #761 の前（f9bf3b3）の**生出力**のダイジェスト（**期待**。注ではない）。段の走りの記録の `search_repair`・`requests`・
   * `stage_spans` を残したまま、診断の塊 1 つと規則 R-fr-08 1 つを位置で外した指紋が、この値と一致することを照らす
   * （f9bf3b3 は診断を持たないので、その出力がそのまま旧値）。BEFORE_746・BEFORE_748_BASE の 2 つの試験で同じ値。
   */
  const BEFORE_761_RAW: Readonly<Record<string, string>> = {
    "stage-stagnation": "9881cad9402ddada5a41e32251ab276c3f8ea30e9f3995cb76ef9840d6570dc6",
    "stage-adopting": "b5a003ecc6ed093a02658d2c7131c50a995e4071e668bfafe15e794bc3dd6fdd",
    "stage-sets": "927605dd5db8f00b8d3c01d8dbc498db25c00ad98168d4f85949ad4983760c09",
    "stage-mixed": "6c50138f61543037914fc0ad84010d6ab44ade09389e09ee83f3e925586ddf13",
    "stage-returned": "b8cfd4984dc2d78ac70adbb2f1686c7c9d5feeed2ab2d593923e2acd5ac7caed",
    "stage-recounts": "2ca966f9ad83f63022c7cc683b0b4c8223382ccd27c975b280fb8c6653f276f4",
    "stage-stop-repair": "7712f4bcdc71c8d0b0a6db298fc5af17e8d487bb2aec7bd1722ba2df0122bcca",
    "stage-stop-first-eval": "9d868b963803251c0d9509d03425b7bd1204a60c4f80d9b7612c2dad9168a2e9",
    "stage-stop-commit": "217b9efd70d5b6490d9f152b510fd0ed7b09046d8691a2725adfe1c64628294a",
    "whole-stagnation": "248017e1b10f1fb414fa90af7f715214a36d0f8c410c49b6d4778f7815673a3c",
    "whole-adopting": "ca3074eb8a238a3337ed16b92892da26b9f5c05f972f84bb5b47244f350038fd",
    "whole-sets": "acd0d9b65dfc66312aff6725add8b10f2af4e3eceed1ff71d499556dd416b499",
    "whole-mixed": "175e38f8f70ca325904c33cad04d27aede2d8cd1005ebef141c9825ab4acf572",
    "whole-recounts": "0a6577566da53468d0b342279fe02ff029c479c5e9a1a231cb55817c81519876",
    "stage-ids-off": "172356f1f7f84c2aeea7d6f47abe3b139a5871b6c6cbfd27d66ed3ac10f0f427",
    "whole-ids-off": "372c315e1984e65654ec20489ac4b2061feb561eb2d4bafef70c09f34adb5ee0",
    "stage-search-repair-off": "7058e57fd0e39a0ff8ffb1cd08a2812f9e25c015da58601838336b9b3157e8a9",
    "whole-search-repair-off": "b54b883dcc61c988952fbce4d66ff2bc6cdd8174f24d797824d4bde1371875bb",
    "stage-v11a": "a9db8acf6308a96669bf63dba74981c54f99be372b949dee6a1a88da7a5df251",
    "whole-v11a": "fa7fab341848889ac397ac89263840c0618331179e12c35ae6ad63d1015cc7de",
  };
  type FlagsOverride = { readonly ledger: boolean; readonly searchRepair: boolean; readonly ids: boolean } | null;
  const INVARIANT_RUNS: readonly {
    readonly name: string;
    readonly kind: "stage" | "whole";
    readonly pipeline: "v1.1a" | "v1.2";
    readonly flags: FlagsOverride;
    readonly marked?: boolean;
    readonly calls: () => RecordedCall[];
    readonly args?: readonly string[];
  }[] = [
    { name: "stage-stagnation", kind: "stage", pipeline: "v1.2", flags: null, calls: STAGNATION },
    { name: "stage-adopting", kind: "stage", pipeline: "v1.2", flags: null, calls: ADOPTING },
    { name: "stage-sets", kind: "stage", pipeline: "v1.2", flags: null, calls: SETS },
    { name: "stage-mixed", kind: "stage", pipeline: "v1.2", flags: null, calls: MIXED },
    { name: "stage-returned", kind: "stage", pipeline: "v1.2", flags: null, calls: RETURNED },
    { name: "stage-recounts", kind: "stage", pipeline: "v1.2", flags: null, marked: true, calls: RECOUNTS },
    { name: "stage-stop-repair", kind: "stage", pipeline: "v1.2", flags: null, calls: () => [structured({ declaration: V11A_YAML }), judged(ALL, ["R3"])] },
    { name: "stage-stop-first-eval", kind: "stage", pipeline: "v1.2", flags: null, calls: () => [structured({ declaration: V11A_YAML }), structured({ judgments: [] }), structured({ judgments: [] })] },
    { name: "stage-stop-commit", kind: "stage", pipeline: "v1.2", flags: null, marked: true, calls: () => [structured({ declaration: R4_BAD }), judged(ALL, ["R1", "R3"]), repairTo(`${V11A_YAML}# unmark:R1,R2,R3,R4\n`)] },
    { name: "whole-stagnation", kind: "whole", pipeline: "v1.2", flags: null, calls: () => [...HEAD_746(), ...STAGNATION()] },
    { name: "whole-adopting", kind: "whole", pipeline: "v1.2", flags: null, calls: () => [...HEAD_746(), ...ADOPTING()] },
    { name: "whole-sets", kind: "whole", pipeline: "v1.2", flags: null, calls: () => [...HEAD_746(), ...SETS()] },
    { name: "whole-mixed", kind: "whole", pipeline: "v1.2", flags: null, calls: () => [...HEAD_746(), ...MIXED()] },
    { name: "whole-recounts", kind: "whole", pipeline: "v1.2", flags: null, marked: true, calls: () => [...HEAD_746(), ...RECOUNTS()] },
    // ids off の v1.2（探索は流すが出来事の列を積まない）。上流から ⑦ まで
    ...(["stage", "whole"] as const).map((kind) => ({
      name: `${kind}-ids-off`,
      kind,
      pipeline: "v1.2" as const,
      flags: { ledger: true, searchRepair: true, ids: false },
      args: ["--stage-end", "judge"],
      calls: (): RecordedCall[] => [
        structured(v11aT1(true)), structured(v11aJudgments()), structured(v11aTestSpec()),
        structured({ declaration: V11A_YAML }), structured(v11aJudgments(V11A_REJECT_R3)),
        v11aRepairDone(), structured(v11aJudgments(V11A_REJECT_R3)),
        v11aRepairDone(), structured(v11aJudgments(V11A_REJECT_R3)),
        structured({ declaration: V11A_YAML }), structured(v11aJudgments(V11A_REJECT_R3)),
        v11aRepairDone(), structured(v11aJudgments(V11A_REJECT_R3)),
      ],
    })),
    // search-repair off の v1.2（今のループ）。上流から ⑦ まで
    ...(["stage", "whole"] as const).map((kind) => ({
      name: `${kind}-search-repair-off`,
      kind,
      pipeline: "v1.2" as const,
      flags: { ledger: true, searchRepair: false, ids: true },
      args: ["--stage-start", "vocabulary", "--stage-end", "judge"],
      calls: (): RecordedCall[] => [...HEAD_746(), structured({ declaration: V11A_YAML }), judged(ALL, ["R3"]), repairTo(V11A_YAML), judged(ALL, ["R3"])],
    })),
    // v1.1a（旗なし）。上流から ⑦ まで
    { name: "stage-v11a", kind: "stage", pipeline: "v1.1a", flags: null, args: [], calls: v11aStagnation },
    { name: "whole-v11a", kind: "whole", pipeline: "v1.1a", flags: null, calls: v11aStagnation },
  ];
  /** 経路ごとの所要時間（S1：失敗したときに、どの経路のどこで時間を使ったかを残す） */
  type InvariantTiming = { ioMs: number; runMs: number; hashMs: number };

  /**
   * 要求の入力から、診断の塊 1 つを**塊の名前で決めた位置**だけ外す（文字列の置換で広く消さない）。
   * 塊が無ければそのまま。1 つだけであることを確かめる。
   */
  function withoutDiagnosticBlock(input: string): string {
    const opener = `\n<data name="${REPAIR_DIAGNOSTIC_DATA_NAME}">`;
    const start = input.indexOf(opener);
    if (start < 0) return input;
    expect(input.indexOf(opener, start + 1), "診断の塊は 1 つ").toBe(-1);
    const close = "\n</data>";
    const end = input.indexOf(close, start);
    if (end < 0) throw new Error("前提が壊れた：診断の塊の終わりが無い");
    return `${input.slice(0, start)}${input.slice(end + close.length)}`;
  }

  /**
   * 規則 R-fr-08 を、**規則の id で決めた位置**だけ外す（規則の文の検索で広く消さない）。その位置に無ければそのまま。
   */
  function withoutR08(rules: readonly string[]): readonly string[] {
    const index = FIELD_REPAIR_IDS_DIAGNOSTIC_RULE_DEFINITIONS.findIndex((definition) => definition.id === FIELD_REPAIR_IDS_R08_DEFINITION.id);
    if (index < 0) throw new Error("前提が壊れた：R-fr-08 の位置が定義に無い");
    if (rules[index] !== FIELD_REPAIR_IDS_R08_DEFINITION.text) return rules;
    expect(rules.filter((rule) => rule === FIELD_REPAIR_IDS_R08_DEFINITION.text), "R-fr-08 は 1 つ").toHaveLength(1);
    return [...rules.slice(0, index), ...rules.slice(index + 1)];
  }

  /**
   * Issue #794：旗 ids の T2 の要求の時計の塊 1 つを、**塊の名前で決めた位置**だけ外す（「要件ごとの所属」の直後にあることを確かめる）。
   * 塊が無ければそのまま
   */
  function withoutClockBlock(input: string): string {
    const opener = `\n<data name="${TEST_SPEC_CLOCK_DATA_NAME}">`;
    const start = input.indexOf(opener);
    if (start < 0) return input;
    expect(input.indexOf(opener, start + 1), "時計の塊は 1 つ").toBe(-1);
    const [, , , , ownershipName] = TEST_SPEC_DATA_NAMES;
    const close = "\n</data>";
    expect(input.lastIndexOf(`<data name="${ownershipName}">`, start), "時計の塊は所属の後ろ").toBeGreaterThanOrEqual(0);
    expect(input.slice(0, start).endsWith(close), "時計の塊は塊の直後").toBe(true);
    const end = input.indexOf(close, start);
    if (end < 0) throw new Error("前提が壊れた：時計の塊の終わりが無い");
    return `${input.slice(0, start)}${input.slice(end + close.length)}`;
  }

  /** 旗 ids の R-tsp-13 の文（#794 の後。規則の id で引く）と、末尾の時計の文を外した文（#794 の前） */
  const IDS_R13_TEXT = (() => {
    const definitions = testSpecRuleDefinitionsOf(PROPERTY_LEDGER_VIEW, true);
    const index = definitions.findIndex((definition) => definition.id === "R-tsp-13");
    if (index < 0) throw new Error("前提が壊れた：R-tsp-13 が定義に無い");
    const after = ruleTexts([definitions[index]!])[0] ?? "";
    if (!after.endsWith(TEST_SPEC_CLOCK_RULE_TEXT)) throw new Error("前提が壊れた：旗 ids の R-tsp-13 が時計の文で終わらない");
    return { after, before: after.slice(0, -TEST_SPEC_CLOCK_RULE_TEXT.length) };
  })();

  /** Issue #794：旗 ids の T2 の要求の規則から、R-tsp-13 の末尾の時計の文だけを外す（その文の規則が 1 つであることを確かめる） */
  function withoutClockRule(rules: readonly string[]): readonly string[] {
    const index = rules.indexOf(IDS_R13_TEXT.after);
    if (index < 0) return rules;
    expect(rules.filter((rule) => rule === IDS_R13_TEXT.after), "時計の文の R-tsp-13 は 1 つ").toHaveLength(1);
    return [...rules.slice(0, index), IDS_R13_TEXT.before, ...rules.slice(index + 1)];
  }

  /**
   * Issue #795：旗 ids の B3' の要求の塊「要件に結び付いた検査」1 つを、**塊の名前で決めた位置**だけ外す
   * （「追加の要素」の直後にあることを確かめる）。塊が無ければそのまま
   */
  function withoutLinkedBlock(input: string): string {
    const opener = `\n<data name="${DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME}">`;
    const start = input.indexOf(opener);
    if (start < 0) return input;
    expect(input.indexOf(opener, start + 1), "結び付いた検査の塊は 1 つ").toBe(-1);
    const close = "\n</data>";
    const end = input.indexOf(close, start);
    if (end < 0) throw new Error("前提が壊れた：結び付いた検査の塊の終わりが無い");
    return `${input.slice(0, start)}${input.slice(end + close.length)}`;
  }

  /** Issue #795：旗 ids の B3' の規則から、R-dc-03 の ids の文だけを off の文に戻す（その規則が 1 つであることを確かめる） */
  function withoutLinkedRule(rules: readonly string[]): readonly string[] {
    // Issue #815：先に #801 の段を戻した列（`OLD_DECL_CHECK_IDS_R03_TEXT`）にも当たるようにする
    const index = rules.findIndex((rule) => rule === DECL_CHECK_IDS_R03_DEFINITION.text || rule === OLD_DECL_CHECK_IDS_R03_TEXT);
    if (index < 0) return rules;
    expect(
      rules.filter((rule) => rule === DECL_CHECK_IDS_R03_DEFINITION.text || rule === OLD_DECL_CHECK_IDS_R03_TEXT),
      "R-dc-03 の ids の文は 1 つ",
    ).toHaveLength(1);
    return [...rules.slice(0, index), DECL_CHECK_OFF_R03_TEXT, ...rules.slice(index + 1)];
  }

  /**
   * 要求 1 つ（JSON の文字列か写像）から、診断の塊と R-fr-08 を外す。Issue #794：旗 ids の T2 の時計の塊と R-tsp-13 の末尾の時計の文も
   * 外す（どちらも在るか、どちらも無いか）。形（文字列か写像か・欄の順）は変えない
   */
  function withoutDiagnostic(value: unknown): unknown {
    const object = typeof value === "string" ? (JSON.parse(value) as Record<string, unknown>) : { ...(value as Record<string, unknown>) };
    const next: Record<string, unknown> = { ...object };
    if (Array.isArray(object["rules"])) {
      next["rules"] = withoutLinkedRule(withoutClockRule(withoutR08(object["rules"] as readonly string[])));
    }
    if (typeof object["input"] === "string") {
      const withoutFacts = withoutVocabularyFactsBlock(object["input"]);
      if (withoutFacts !== object["input"]) expect(object["schemaName"]).toBe(VOCABULARY_SCHEMA_NAMES.behaviors);
      next["input"] = withoutLinkedBlock(withoutClockBlock(withoutDiagnosticBlock(withoutFacts)));
    }
    const hadClockRule = Array.isArray(object["rules"]) && (object["rules"] as readonly string[]).includes(IDS_R13_TEXT.after);
    const hadClockBlock = typeof object["input"] === "string" && object["input"] !== withoutClockBlock(object["input"]);
    expect(hadClockBlock, "時計の塊と時計の文は対").toBe(hadClockRule);
    return typeof value === "string" ? JSON.stringify(next) : next;
  }

  /** 要求の列（段の走りは文字列の並び、一気通貫は structured・tools）から、診断と R-fr-08 を外す */
  function withoutDiagnostics(requests: unknown): unknown {
    if (Array.isArray(requests)) return requests.map(withoutDiagnostic);
    const record = requests as { readonly structured?: readonly unknown[]; readonly tools?: readonly unknown[] };
    return {
      structured: (record.structured ?? []).map(withoutDiagnostic),
      tools: (record.tools ?? []).map(withoutDiagnostic),
    };
  }

  /** 費用の値の固定の印（キーが budget_ で始まる値だけをこれに替える） */
  const BUDGET_MARKER = "<budget>";

  /**
   * 写像・並びを辿り、**キーの位置で決めた** `budget_` で始まるキーの値だけを印に替える（ほかのキーの値は替えない）。
   * 替えたキーの名前を `keys` に集める（budget_* 以外が混ざっていないことを試験で確かめる）。
   */
  function withBudgetMarkers(value: unknown, keys: string[]): unknown {
    if (Array.isArray(value)) return value.map((item) => withBudgetMarkers(item, keys));
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        if (key.startsWith("budget_")) {
          keys.push(key);
          out[key] = BUDGET_MARKER;
        } else {
          out[key] = withBudgetMarkers(inner, keys);
        }
      }
      return out;
    }
    return value;
  }

  /** JSON の本文の budget_* の値だけを印に替える（キーの名前で位置を決める。文字列の置換で広く消さない）。JSON でなければそのまま */
  function withBudgetMarkersInText(text: string, keys: string[]): string {
    if (!text.includes('"budget_')) return text;
    try {
      return JSON.stringify(withBudgetMarkers(JSON.parse(text), keys));
    } catch {
      return text;
    }
  }

  /** 費用の印への置換の結果（全ファイルの指紋・印に替えたキー・manifest で導出し直した欄） */
  interface BudgetNormalizedFiles {
    readonly files: [string, string][];
    readonly keys: string[];
    readonly derived: { readonly path: string; readonly fields: readonly string[] }[];
  }

  /**
   * 全ファイルを、budget_* の値だけを印に替えた内容にする。manifest（`bundle-manifest.json`）の各ファイルの `sha256`・
   * `size_bytes` は**そのファイルの budget を替えた内容から導出し直す**（要約の費用が変われば manifest のその行も変わるため。
   * ほかのファイルの行・ほかのキーは替えない）。印に替えたキーと、導出し直した行を返して試験で照らす。
   */
  async function budgetNormalizedFiles(sources: readonly { readonly path: string; readonly text: string }[]): Promise<BudgetNormalizedFiles> {
    const keys: string[] = [];
    const normalized = new Map<string, { readonly text: string; readonly hash: string; readonly size: number }>();
    for (const { path, text } of sources) {
      if (path === BUNDLE_MANIFEST_FILE) continue;
      const normalizedText = withBudgetMarkersInText(text, keys);
      normalized.set(path, { text: normalizedText, hash: await sha256Hex(normalizedText), size: new TextEncoder().encode(normalizedText).length });
    }
    const derived: { readonly path: string; readonly fields: readonly string[] }[] = [];
    const files: [string, string][] = [];
    for (const { path, text } of sources) {
      if (path !== BUNDLE_MANIFEST_FILE) {
        const entry = normalized.get(path);
        if (entry === undefined) throw new Error(`前提が壊れた：正規化したファイルが無い（${path}）`);
        files.push([path, entry.hash]);
        continue;
      }
      const marked = withBudgetMarkers(JSON.parse(text), keys) as { readonly files?: { path: string; sha256: string; size_bytes: number }[] };
      for (const entry of marked.files ?? []) {
        const source = sources.find((candidate) => candidate.path === entry.path);
        const replaced = normalized.get(entry.path);
        if (source === undefined || replaced === undefined || replaced.text === source.text) continue;
        entry.sha256 = replaced.hash;
        entry.size_bytes = replaced.size;
        derived.push({ path: entry.path, fields: ["sha256", "size_bytes"] });
      }
      files.push([path, await sha256Hex(JSON.stringify(marked))]);
    }
    return { files, keys, derived };
  }

  /**
   * 1 つの走りの出力のダイジェスト（書いたファイル・要求の列・終了コード・1 行の要約）と、診断と R-fr-08 を外した同じダイジェスト、
   * 段の走りの記録が search_repair を持つか。
   */
  async function invariantDigest(
    entry: (typeof INVARIANT_RUNS)[number],
    keepSearch = false,
    timing?: InvariantTiming,
  ): Promise<{
    readonly digest: string;
    readonly stripped: string;
    readonly strippedRequests: string;
    /** Issue #815：復元の順に #801 の段も外した要求の列の指紋（戻した旧の値と照らす） */
    readonly oldStrippedRequests: string;
    /** Issue #815：#813 の JSON.parse の経路に #806・#801 を重ねた要求の列の指紋（stage の走りだけ） */
    readonly oldFrameRequests: string | undefined;
    readonly budgetNormalized: string;
    readonly budgetKeys: readonly string[];
    readonly budgetDerived: BudgetNormalizedFiles["derived"];
    readonly hasSearch: boolean;
    /** 段の走りの要求列（JSON 文字列）を本文に戻して枠を復元したときの指紋（#813。取り直しの根拠を試験で照らす） */
    readonly restoredStage:
      | { readonly whole: string; readonly stripped: string; readonly requests: string }
      | undefined;
  }> {
    if (entry.flags !== null) {
      const flags = entry.flags;
      vi.spyOn(ledgerModule, "fromPublicV12Flags").mockImplementation(() => flags);
    }
    if (entry.marked === true) markedDeclCheck();
    const dir = `${directory}/sr746-inv-${entry.name}`;
    let written: readonly string[];
    let requests: unknown;
    let code: number;
    let line: string;
    const runStart = performance.now();
    if (entry.kind === "stage") {
      const args = entry.args ?? ["--stage-start", "write", "--stage-input", checkpoint746];
      const run = await runStageCli({ dir, args, calls: entry.calls(), pipeline: entry.pipeline, clock: eventClock() });
      ({ written, code } = run);
      requests = run.requests;
      line = run.lines.at(-1) ?? "";
    } else {
      const run = await runV11aCli({ dir, calls: entry.calls(), pipeline: entry.pipeline });
      ({ written, code } = run);
      requests = {
        structured: run.recording.structured.map(({ signal: _signal, ...rest }) => rest),
        tools: run.recording.tools.map(({ signal: _signal, ...rest }) => rest),
      };
      line = JSON.stringify(run.summary);
    }
    // Issue #800：台帳に足した行の文と C2 の schema の欄を外して、旧の指紋と照らす
    // Issue #813：T2 の R-tsp-02 の新しい文と枠の免除の枝を #813 の前に戻す
    // Issue #806：旗 ids の C2 への 3 文も位置で外して、旧の指紋と照らす
    requests = withoutWhenlessFrameField(withoutIdsC2Texts(withoutFrameFieldNormal(withoutValidationExpression(requests))));
    if (timing !== undefined) timing.runMs += performance.now() - runStart;
    vi.restoreAllMocks();
    let hasSearch = false;
    // Issue #806：ids の C2 を通る走りは、checkpoint の全体・上流の指紋が新しい値を持つ。旧の値（off）に戻して照らす
    const idsOnV12 = entry.pipeline === "v1.2" && (entry.flags === null || entry.flags.ids === true);
    const legacyLedger = idsOnV12 ? await ledgerModule.propertyLedgerSha256() : null;
    const legacyUpstream = idsOnV12 ? await ledgerModule.upstreamLedgerSha256() : null;
    /**
     * Issue #816：この Issue の段（checkpoint の版の 2 欄）を戻した出力ダイジェスト。checkpoint の版の `ledger`・
     * `ledger_upstream` を #816 の前（#806）の ids の値に戻し、出力ダイジェストを計算し直す。記録や Build だけの記録が
     * 埋め込む checkpoint の出力ダイジェスト（入力の checkpoint も含む）を、この値に戻して旧の値と照らす
     */
    const restore816Ledger = "bfb08678980fa71aa03b1ad012a9a397ebcefa73b404c8fcb52943157eb86d5d";
    const restore816Upstream = "22b8b846038207ed3acbcde92a7f64fbb3f3e843ebe2a11835fb9a9f8c275a71";
    const restored816 = new Map<string, string>();
    /** 入力の checkpoint（`--stage-input` で受けた t2-b1）を #816 の前に戻した出力ダイジェスト */
    let restoredInput816: string | null = null;
    if (idsOnV12) {
      const restore = async (checkpointPath: string): Promise<string> => {
        const checkpoint = JSON.parse(await fs.readFile(checkpointPath, "utf8")) as Record<string, any>;
        checkpoint["versions"]["ledger"] = restore816Ledger;
        if (checkpoint["versions"]["ledger_upstream"] !== null) checkpoint["versions"]["ledger_upstream"] = restore816Upstream;
        // Issue #875：旗 ids の checkpoint の版の末尾の文書の中身の指紋も外す（#875 の前の版は持たない）
        delete checkpoint["versions"]["documents"];
        return stageOutputDigest(checkpoint);
      };
      for (const path of written.filter((name) => name.startsWith("stage-checkpoint-"))) {
        restored816.set(path, await restore(`${dir}/${path}`));
      }
      // 既定の引数（`--stage-start write --stage-input checkpoint746`）の段の走りの入力は checkpoint746（t2-b1）
      if (entry.kind === "stage" && entry.args === undefined) restoredInput816 = await restore(checkpoint746);
    }
    /** 戻した checkpoint の出力ダイジェスト（記録の output_digest を旧の値に戻すのに使う） */
    const revertedCheckpoints = new Map<string, string>();
    /** 費用の印への置換に使う、ディレクトリを目印に置き換えた全ファイルの本文 */
    const budgetSources: { readonly path: string; readonly text: string }[] = [];
    const files: [string, string][] = [];
    /** 段の走りの記録に search_repair・requests・stage_spans を残したままの本文（#761 の取り除きの照合） */
    const rawFiles: [string, string][] = [];
    for (const path of [...written].sort()) {
      // Issue #898：新しい診断（stop-diagnostics）は、追加の投影だけを除いた既存出力を照らす比較の対象外
      if (path === STOP_DIAGNOSTICS_FILE) continue;
      const ioStart = performance.now();
      const raw = await fs.readFile(`${dir}/${path}`, "utf8");
      if (timing !== undefined) timing.ioMs += performance.now() - ioStart;
      let text = raw.replaceAll(directory, "<tmp>");
      let rawText = text;
      // checkpoint の版の全体・上流の指紋を旧の値（off）に戻す（Issue #806）
      if (idsOnV12 && legacyLedger !== null && legacyUpstream !== null && path.startsWith("stage-checkpoint-")) {
        const checkpoint = JSON.parse(text) as Record<string, any>;
        checkpoint["versions"]["ledger"] = legacyLedger;
        if (checkpoint["versions"]["ledger_upstream"] !== null) checkpoint["versions"]["ledger_upstream"] = legacyUpstream;
        // Issue #875：旗 ids の checkpoint の版の末尾の文書の中身の指紋を外す（#875 の前の版は持たない）
        expect(checkpoint["versions"]["documents"], path).toBe(await factory.documentsVersionOf(FIXTURE_DOCUMENTS));
        delete checkpoint["versions"]["documents"];
        text = stageJsonText(checkpoint);
        rawText = text;
        revertedCheckpoints.set(path, await stageOutputDigest(checkpoint));
      }
      if (path === STAGE_RUN_RECORD_FILE) {
        const record = JSON.parse(text) as Json;
        hasSearch = "search_repair" in record;
        const idsOnStage = entry.kind === "stage" && entry.pipeline === "v1.2" && (entry.flags === null || entry.flags.ids);
        // 記録が指す checkpoint の出力ダイジェストを、版を戻した中身から計算し直す（Issue #806）
        const reverted = (record["checkpoints"] ?? []) as { path: string; output_digest: string }[];
        for (const entry of reverted) {
          const digest = revertedCheckpoints.get(entry.path);
          if (digest !== undefined) entry.output_digest = digest;
        }
        // Issue #816：入力の checkpoint（この走りが書いたものではない）の出力ダイジェストを #816 の前に戻す
        const input = record["input"] as { output_digest?: string } | null | undefined;
        if (idsOnV12 && restoredInput816 !== null && input !== null && input !== undefined) {
          input.output_digest = restoredInput816;
          rawText = stageJsonText(record);
        }
        if (idsOnV12 && reverted.some((entry) => revertedCheckpoints.has(entry.path))) rawText = stageJsonText(record);
        if (idsOnStage) {
          if (!keepSearch) delete record["search_repair"];
          // Issue #748 で足した実試行の行・段全体の span も外して、直す前（4a80f4b）の記録と照らす。
          // 外すのは ids on の v1.2 の**段の走り**の記録だけ（レビュー Q2）
          revert748(record);
          text = stageJsonText(record);
        } else {
          // 対象外の経路は、新しい 2 欄が無いことと、元のバイト列のままであることを比べる（レビュー Q2）
          expect(record["requests"], path).toBeUndefined();
          expect(record["stage_spans"], path).toBeUndefined();
          expect(stageJsonText(record), path).toBe(text);
        }
      }
      // 一気通貫の Build だけの記録も checkpoint の出力ダイジェストを持つ（Issue #806。#816 の段を戻した値に直す）
      if (idsOnV12 && path === BUILD_CLI_RECORD_FILE) {
        const record = JSON.parse(raw) as Record<string, any>;
        const reverted = (record["checkpoints"] ?? []) as { path: string; output_digest: string }[];
        let changed = false;
        for (const entry of reverted) {
          const digest = restored816.get(entry.path);
          if (digest !== undefined) {
            entry.output_digest = digest;
            changed = true;
          }
        }
        if (changed) {
          text = JSON.stringify(record).replaceAll(directory, "<tmp>");
          rawText = text;
        }
      }
      const hashStart = performance.now();
      files.push([path, await sha256Hex(text)]);
      rawFiles.push([path, await sha256Hex(rawText)]);
      budgetSources.push({ path, text });
      if (timing !== undefined) timing.hashMs += performance.now() - hashStart;
    }
    const body = JSON.stringify({ files, requests, code, line }).replaceAll(directory, "<tmp>");
    const bodyHashStart = performance.now();
    const digest = await sha256Hex(body);
    // 診断の塊 1 つと規則 R-fr-08 1 つを位置で外した指紋（段の走りの記録の search_repair・requests・stage_spans は残したまま）が
    // 直す前（f9bf3b3）の全出力と一致する
    const strippedRequests = withoutDiagnostics(requests);
    const strippedRequestsDigest = await sha256Hex(JSON.stringify(strippedRequests));
    const stripped = await sha256Hex(JSON.stringify({ files: rawFiles, requests: strippedRequests, code, line }).replaceAll(directory, "<tmp>"));
    // 費用（budget_*）の値だけを印に替えた全出力の指紋（入力長で正当に変わる費用を除き、ほかの欄を旧値と照らす）
    const budgetFiles = await budgetNormalizedFiles(budgetSources);
    const budgetLine = line.includes('"budget_') ? withBudgetMarkersInText(line, budgetFiles.keys) : line;
    const budgetNormalized = await sha256Hex(
      JSON.stringify({ files: budgetFiles.files, requests: strippedRequests, code, line: budgetLine }).replaceAll(directory, "<tmp>"),
    );
    // Issue #815：復元の順（#813 → #806 → #805 → #801 → #800）に #801 の段も外した要求の列。戻した旧の値（db91af3）と照らす。
    // 全出力・費用の指紋は checkpoint の output_digest に #800 の経路の差を持つので、要求と body だけを連鎖で照らす
    const oldRequests = restoreOld801(requests);
    const oldStrippedRequests = withoutDiagnostics(oldRequests);
    const oldStrippedRequestsDigest = await sha256Hex(JSON.stringify(oldStrippedRequests));
    // Issue #815：#813 の JSON.parse の経路（`restoredStage` と同じ入口）に #806・#801 を重ねた要求の列の指紋。
    // 文字列のままの経路では #813 の枠の塊（改行がエスケープされている）を戻せないが、この経路なら戻せる
    const oldFrameRequests =
      entry.kind === "stage" && Array.isArray(requests) && (requests as readonly unknown[]).every((text) => typeof text === "string")
        ? (() => {
            const restored = (requests as readonly string[]).map((text) =>
              JSON.stringify(restoreOld801(withoutWhenlessFrameField(withoutIdsC2Texts(withoutFrameFieldNormal(JSON.parse(text)))))),
            );
            return withoutDiagnostics(restored);
          })()
        : undefined;
    const oldFrameRequestsDigest = oldFrameRequests === undefined ? undefined : await sha256Hex(JSON.stringify(oldFrameRequests));
    // Issue #813：段の走りの要求列は `requestText` の JSON 文字列の並びで、枠の塊の改行がエスケープされている。本文に戻して
    // `withoutFrameFieldNormal` を掛け直すと（#794・#663 の文は元から含む）、診断と R-fr-08 を外した要求列・全出力・
    // 診断と R-fr-08 を外した全出力が旧値に戻る。取り直しの根拠を、注ではなく等値で照らす
    const restoredStage =
      entry.kind === "stage" && Array.isArray(requests) && (requests as readonly unknown[]).every((text) => typeof text === "string")
        ? await (async () => {
            const objectRequests = (requests as readonly string[]).map((text) =>
              JSON.stringify(
                withoutVocabularyFactsOnRequest(
                  withoutWhenlessFrameField(withoutFrameFieldNormal(JSON.parse(text))) as LlmStructuredRequest,
                ),
              ),
            );
            const objectStrippedRequests = withoutDiagnostics(objectRequests);
            return {
              whole: await sha256Hex(JSON.stringify({ files, requests: objectRequests, code, line }).replaceAll(directory, "<tmp>")),
              stripped: await sha256Hex(JSON.stringify({ files: rawFiles, requests: objectStrippedRequests, code, line }).replaceAll(directory, "<tmp>")),
              requests: await sha256Hex(JSON.stringify(objectStrippedRequests)),
            };
          })()
        : undefined;
    if (timing !== undefined) timing.hashMs += performance.now() - bodyHashStart;
    return {
      digest,
      stripped,
      strippedRequests: strippedRequestsDigest,
      oldStrippedRequests: oldStrippedRequestsDigest,
      oldFrameRequests: oldFrameRequestsDigest,
      budgetNormalized,
      budgetKeys: [...new Set(budgetFiles.keys)].sort(),
      budgetDerived: budgetFiles.derived,
      hasSearch,
      restoredStage,
    };
  }

  /**
   * #761 の前（f9bf3b3）の**要求の列だけ**のダイジェスト（期待）。診断の塊 1 つと規則 R-fr-08 1 つを位置で外した要求の列が、
   * この値と一致することを照らす（BEFORE_746・BEFORE_748_BASE の 2 つの試験で同じ値。要求の列は #746・#748 で変わらない）。
   * 一気通貫の 4 経路（whole-stagnation・whole-adopting・whole-sets・whole-recounts）は、診断が入力トークン数の見積もりを
   * 増やし、要約と manifest の費用（budget_*）が正当に変わるため、全出力の指紋は旧値に戻らない。その 4 経路はこの要求の列で裏付ける。
   */
  const BEFORE_761_REQUESTS: Readonly<Record<string, string>> = {
    "stage-stagnation": "30e19d97f5066ddab1d8512109962e6b0cb3889c29d8fbd171e03b3c17d93ab5",
    "stage-adopting": "598ba99a953db44e1124cb9cccd6027bf631072601353cad4c31d4d8b4eb103a",
    "stage-sets": "84081b913792d90cdf7ae696fd9b99913b0e025d6c0d211adf86b1866dd25a19",
    "stage-mixed": "1be16e63d074a603dda47b294fad4a63f327f8e1246e07f7c6e5a8b61cf3fd63",
    "stage-returned": "e2c89fbd63b3ab60cf6583e2c071ed5e596296f01358d2f90a99e100540003ad",
    "stage-recounts": "e0cd63d27922a7ca28659c2964442a13b646b4e0c129bfa2964db1069ef3cb89",
    "stage-stop-repair": "950f5dda164cf2126eba360e4975858291cd6c3c1c0bf85fe0e6789a07374bba",
    "stage-stop-first-eval": "d2df7b103f039a1ac320242f2672573f96842c5b6b286eac201d14f504b9af01",
    "stage-stop-commit": "3e6bfc6011d8d5cc905ef744876c0a6ab0dda5acb849c13ee3783c3340d48c31",
    "whole-stagnation": "592f2ccf14928c8e01a216f7d1e9687fca259e6c8e0b847a4e654a5d9ad0b6d5",
    "whole-adopting": "4c5e0233fc60b399a834c78080d3e90ed9829405a57dee6dc65ffb7890fa97cb",
    "whole-sets": "cb1f78a8f36d815ef008cf4d831575703f0931877488fa2c9b8c9a4e8617c319",
    "whole-mixed": "115b25a31bb3e7adecc0adaa905f06643ac071cbf088289cbc1fc81798cd1a17",
    "whole-recounts": "aa9716185ea3d1c1a7566fdeff01842e1c6b6ab24ecf0042721b7afbe4950c2f",
    "stage-ids-off": "4892a859e7834898007814a70cf19c148937300ece217f15f37cc3bcb0739897",
    "whole-ids-off": "275abc7af981338165bf13ee3c8fb33ad9d3d81954a058976210b701928c3e3d",
    "stage-search-repair-off": "426ba93fc8932b6d2cfe586215e0ccf21909c154318b384951bc440cc95604b3",
    "whole-search-repair-off": "71142383a847415393ac551d5a7f96e714701b9ee5f0e98ea4cccc8f02ceffd4",
    "stage-v11a": "b4e6ebe698f85d4b2015554d745099aacc12018207dbba2cbbe2bd40f60481eb",
    "whole-v11a": "d16eceeaa1148ff63334635e65a9ab9402262a1f280f505b92746ea9e6394444",
  };
  /**
   * 一気通貫の全出力の指紋が、入力長に由来する費用（budget_*）で変わる経路（要求の列で裏付ける）。#761 の診断の 4 経路と、
   * Issue #795 で B3' の入力長が変わった 2 経路（whole-mixed・whole-search-repair-off。予約の端数の浮動小数の表れが変わる）
   */
  const WHOLE_COST_AFFECTED = new Set([
    "whole-stagnation",
    "whole-adopting",
    "whole-sets",
    "whole-recounts",
    "whole-mixed",
    "whole-search-repair-off",
  ]);
  /**
   * #761 の前（f9bf3b3）の、**診断の塊と R-fr-08 を外し、budget_* の値だけを固定の印に替えた**全出力の指紋（期待）。
   *
   * 測り方：`git worktree add --detach <リポジトリの外の一時ディレクトリ> f9bf3b3` で作った一時の worktree に、この試験の補助と同じ
   * 変換（キーの位置で決めた `budget_` で始まる値だけを `<budget>` に替える。要求はそのまま）を掛ける一時の試験を足して測った
   * （f9bf3b3 には診断が無いので取り除きは無い）。測った後に worktree は remove した。台本は下の INVARIANT_RUNS と同じ 4 経路。
   */
  const BEFORE_761_BUDGET: Readonly<Record<string, string>> = {
    "whole-stagnation": "15a09455bcb63ed4ed3828cf4ea8115c288fcd186a8a60f52a0bda049bb0c6b0",
    "whole-adopting": "f66f806648b8f86506dd2d1e5c0086c72567d1a15a5a0be2be700b73b4139d19",
    "whole-sets": "afb63e0962c9ab0fd031b88cd71814c4042961bbebc44353c48d2dbcda3f834f",
    "whole-recounts": "af26e804452f3d711e529a5c9671f6276341e70b03a39844847f7ee6344157d0",
  };
  /**
   * Issue #795 の前の、**B3' の塊と R-dc-03 の ids の文を外し、budget_* の値だけを固定の印に替えた**全出力の指紋（期待）。
   * #795 で B3' の入力長が変わり、予約の端数の浮動小数の表れが変わる 2 経路。塊と文を外した要求は #795 の前と同じ
   */
  const BEFORE_795_BUDGET: Readonly<Record<string, string>> = {
    "whole-mixed": "0c560b407f214f9115e3d366f7d1306da5b32e70c2e9050a19b789f83cd8d7c1",
    "whole-search-repair-off": "8cf44cc06499042297ae53826453603f104c032e2e1b9e6d7d07253eb70c94a1",
  };
  /**
   * Issue #800：台帳に足した行の文と C2 の schema の欄を `withoutValidationExpression` で外しても、T2 の枠（値の対象から項目・
   * entity を外し、値の対象が無い要件を免除する）が変わる ids on の経路は、旧の指紋と合わない。**上の旧値は残したまま**、
   * 経路が変わる台本として新しい期待を直接固定する（ids off・v1・v1.1a の値は変えない）。
   * Issue #815：値を #801 の前（db91af3）に戻した。区分：字どおり戻すだけ（全出力の checkpoint の output_digest に #800 の
   * 経路の差を持つため連鎖では照らさない。直接固定した Issue：#800）。#801 の値は `BEFORE_746_801`
   */
  const BEFORE_746_800: Readonly<Record<string, string>> = {
    "stage-stagnation": "11fbfca2b2afa7f3b85ff3d97ae231cc5ace2e82ae4ed216946db5f434a6c666",
    "stage-adopting": "c83f6ba4c02599b6b7810ffade3e40ea8877a9b15f21366d9318bd4f6d103e07",
    "stage-sets": "9698928e2cb48c22cf171fc6a2d6545581463a48ce0cb028398492e6e2e06aca",
    "stage-mixed": "5240cefe691b1ce82c7fdfb5e472fcec02ecab99ae8cae8a3a1474018279c44a",
    "stage-returned": "5f2e735e693e85882afaea2ab63ed514f70b805f81afac4fd3f2cc6c16066344",
    "stage-recounts": "4e51e9d179cb1e49483154e0119832d9a12f1320bf8fb1c5cc9fea9b486c1d50",
    "stage-stop-repair": "9f26df28b8a7518958f778cb432aafd949f3077ee2dedd796296158503108a60",
    "stage-stop-first-eval": "fa508ed3f82e4fcbf680ad92345ee2263864efb3d186dcc00b6ed8a92328c20b",
    "stage-stop-commit": "9ae79a30e1f5df2c4495ad0fc5437c23effb8a389115185558a972c644e2ed6a",
    "whole-stagnation": "f3c552f06a6b34db62c6fddb3931413565a85fa059eedb65ab77ccc42bbfb2df",
    "whole-adopting": "32cdac31366d76f94c211bc7b66118f1ff3ab09ac55c86f6998cf969ac3f23ff",
    "whole-sets": "03000c2abba9e26a77473627f7dc5ea675ae0c40446572133794c631f7edff8b",
    "whole-mixed": "f8f6bae44c7a4e18800c906ce5cfec7e106128f86fbf1371779fde91be345615",
    "whole-recounts": "7013d30de1d3514958571c0538a4090f99ec2d453ee9a8302fc541490f7fc39a",
    "stage-search-repair-off": "976cb9b83a8ea59333ce3eec02a8c861e4a3ffe49c32c41acb03b688f9e5ea7c",
    "whole-search-repair-off": "0b3f93b1e83a8e971980a45528717865e8e0f25400b53f813346ab0875bb668a",
  };
  /**
   * Issue #801 の値（`BEFORE_746_800` の #801 の後）。今の等値の期待はこちらで保つ（Issue #815）。
   * 区分：連鎖で照らす（`stage-search-repair-off` だけは #813 が経路を変えたので字どおり戻すだけ。直接固定した Issue：#813）
   */
  const BEFORE_746_801: Readonly<Record<string, string>> = {
    "stage-stagnation": "2f3faf318225b10194f1917a23ae6a91070582d939e406a7ba2e51031409008c",
    "stage-adopting": "71c17a27902ff79c2f94197296062efe3e88eb7ad29afa8302a6c781313170cd",
    "stage-sets": "fc286ff643856c8c55609876773649c2b0653cdea5ec0a67a169d137d830a83c",
    "stage-mixed": "7bf5dd856381678ccb118f065b67c54e8686eea0c99c92befd1c02b43540d015",
    "stage-returned": "02ec1cfc8faf214d4cc2b129ceef911b58830a458309b9999d98b1ccd720b49a",
    "stage-recounts": "85b7ef90961deba030744db2a9e1c21b5420ccdcdd64e823303781a23f576a7c",
    "stage-stop-repair": "98dd0c4f58fbe5e2fa0bdb6f5f87e57b52975964e96c0c4c3630359a5b735cb4",
    "stage-stop-first-eval": "545ee47b21605b1700428d75ea1c578fcdb43a0011cc2f3752f087300e82376c",
    "stage-stop-commit": "a8333d55f16d79cb4c7dcc06fc7e49f5de23f7c85ef8ee308785cb72760d99ce",
    "whole-stagnation": "4f0c6659b6a6c142e400d9276c24316169ad09513a7f636703db2fed8724e0de",
    "whole-adopting": "0b2ab13e924744789176e67ae0decbfcb723ae551ae9cf621e4641dc339ccdcf",
    "whole-sets": "bf854e57d8e8a0298fb86ecba169236984fcf61113dc50a0deff823e5956a302",
    "whole-mixed": "a5fb86aaa7f826f107e8db60d15b8327901551ded527cc3f1ed8b74af9442ced",
    "whole-recounts": "5ea508e57f7b20c2d64434deaf95668f3d2a59f55df7b04833f0bd580c0c7d08",
    "stage-search-repair-off": "a37acf94234f4c2df76444dfe1b9cd53814796cd8e4d35c14b30cd8584a2cd9c",
    "whole-search-repair-off": "758fd5614ac8a1170ed4276287ab30f08e7cc28fbd3b6791faad7c1b97f92a81",
  };
  /** Issue #815：値を #801 の前（db91af3）に戻した。区分：字どおり戻すだけ（直接固定した Issue：#800）。#801 の値は `BEFORE_748_BASE_801` */
  const BEFORE_748_BASE_800: Readonly<Record<string, string>> = {
    "stage-stagnation": "cb1c9775fe1514e4e9e9e789402f91fabed20277d5b47a721677303bce4147ab",
    "stage-adopting": "3a1f86d6abb08c472a3852c17350c6689fa9993dda16c0d21cc225d28b9fdec9",
    "stage-sets": "017b26b7fabc144f595a8c4280ecb86e6a71f38297354fbbc94d3b6a5e07c8b6",
    "stage-mixed": "6e691aaea07205938eb6bf62a48be69dee828a2233f0da7ad6028facde67c7a6",
    "stage-returned": "07b41986d2f281c462a0375d4c3ecc4ffad7e4839b850437c8ce6325358b1b7e",
    "stage-recounts": "2262479ff2c70c87e010b82f5a8627920026da2be5396578e035f029453a5e9b",
    "stage-stop-repair": "c2528e34a3ca6623c62a5823a9df79951fd00199be4efebaee775452549a7633",
    "stage-stop-first-eval": "32bde2e6e436c6315138c9ab6b4f9baad914bbbd65dbcca734d942a722f67e2e",
    "stage-stop-commit": "6c021bb209e8188e1c04dcbf42e60618cdd46f5cbac6ace10c11eb2cbe27c226",
    "whole-stagnation": "f3c552f06a6b34db62c6fddb3931413565a85fa059eedb65ab77ccc42bbfb2df",
    "whole-adopting": "32cdac31366d76f94c211bc7b66118f1ff3ab09ac55c86f6998cf969ac3f23ff",
    "whole-sets": "03000c2abba9e26a77473627f7dc5ea675ae0c40446572133794c631f7edff8b",
    "whole-mixed": "f8f6bae44c7a4e18800c906ce5cfec7e106128f86fbf1371779fde91be345615",
    "whole-recounts": "7013d30de1d3514958571c0538a4090f99ec2d453ee9a8302fc541490f7fc39a",
    "stage-search-repair-off": "976cb9b83a8ea59333ce3eec02a8c861e4a3ffe49c32c41acb03b688f9e5ea7c",
    "whole-search-repair-off": "0b3f93b1e83a8e971980a45528717865e8e0f25400b53f813346ab0875bb668a",
  };
  /** Issue #801 の値（`BEFORE_748_BASE_800` の #801 の後）。今の等値の期待はこちらで保つ（Issue #815）。区分：連鎖で照らす（`stage-search-repair-off` は #813。直接固定した Issue：#813） */
  const BEFORE_748_BASE_801: Readonly<Record<string, string>> = {
    "stage-stagnation": "30da71282f0505765704d336850d3e8baa2645e1e06c1885d88d9081e8dfc56a",
    "stage-adopting": "7a7ff4fd0d8fdb797abf6bbb3ccdd5b8d7fe40bed7672c61e3e33e17928efce0",
    "stage-sets": "d9fd8b55adc2530c66e49056fcb08291a36227e23018a5feac017e46e4fc1a55",
    "stage-mixed": "071ebef828fc73572e8443f48bbd4165ae67333a6d311538e1330e563e972853",
    "stage-returned": "77df0ceb28f4a66071c731f2fe7657fac2db3901ad79c08cc8ac02253b6ea27f",
    "stage-recounts": "1e043a3723b7235286f797f93bc19253b15f28c8264c989c7b23ee054f8499d0",
    "stage-stop-repair": "ac2be55dcae3eb41c4f584aa2ad911c284de4aaa857ee596f3e0d9b34d380314",
    "stage-stop-first-eval": "494e77b490cbe19d2d9e935ab764ed27ca2c290fdd66a32ab04983214f9a3a26",
    "stage-stop-commit": "38e46d69387a8219bc38ceb2ba2b65423d41414d4234273d206e60814c55928d",
    "whole-stagnation": "4f0c6659b6a6c142e400d9276c24316169ad09513a7f636703db2fed8724e0de",
    "whole-adopting": "0b2ab13e924744789176e67ae0decbfcb723ae551ae9cf621e4641dc339ccdcf",
    "whole-sets": "bf854e57d8e8a0298fb86ecba169236984fcf61113dc50a0deff823e5956a302",
    "whole-mixed": "a5fb86aaa7f826f107e8db60d15b8327901551ded527cc3f1ed8b74af9442ced",
    "whole-recounts": "5ea508e57f7b20c2d64434deaf95668f3d2a59f55df7b04833f0bd580c0c7d08",
    "stage-search-repair-off": "a37acf94234f4c2df76444dfe1b9cd53814796cd8e4d35c14b30cd8584a2cd9c",
    "whole-search-repair-off": "758fd5614ac8a1170ed4276287ab30f08e7cc28fbd3b6791faad7c1b97f92a81",
  };
  /**
   * Issue #806：旗 ids の C2 の R-map-03 に 3 文を足したため、ids on の C2 の要求と、そこから派生する費用（入力トークン数）が
   * 変わる。要求の列は 3 文を位置で外すと旧の値に戻る（`withoutIdsC2Texts`）。全出力の指紋は要求と費用を含むので、ids on の
   * 経路だけ取り直した（旧の値は上の #800 の値。ids off・v1・v1.1a は旧値のまま）
   */
  const BEFORE_746_806: Readonly<Record<string, string>> = {
    "stage-stagnation": "ad2e7574abb0332cc8522091535b1448650f7fa4f4a5d0aee9d397d681a0a67e",
    "stage-adopting": "b98279b2383d7b8b8d8bbee6ca817c51f8271c5a84ac5510c048d3d49038b689",
    "stage-sets": "3c9542efcb290a60542884d7c89f45809d087ddd4e09cc4cee6339c5f7b90aa0",
    "stage-mixed": "517fe84c878b53a30e566f0be18ec88f842eb735dfa135392d7ea78c25803c27",
    "stage-returned": "5284cd357f652465dfcc83379e52447f3598170b4b2d1d932d8100d909158c70",
    "stage-recounts": "d89f12d10f26498225eacf8d67c1847946a1d88ae5d8b008b1bda64a584eb202",
    "stage-stop-repair": "e1a8ce5c82cb7cd305d3f781287ecb3fa2565cb7eb82b6b4522b6c3351f25a12",
    "stage-stop-first-eval": "4a3da228c418aa0a3e43d2b849fa5b76ad1ce56df7c2958d964d516c0c51e13e",
    "stage-stop-commit": "dd1468e74c972eff85ab80308d37453e77a1ec8e9ed4e10094ac81cdb594f1a0",
    "whole-stagnation": "e7fd58dafaff971e70df5872a379522a8349b8e0eeb500ac2af34be19e260f56",
    "whole-adopting": "72dcb9dbe6d3bd635cd43f8131b2981ec0f155665a88b4579e8ae6c49730d291",
    "whole-sets": "6aa3261462f3c555c892d62112327693e8effc878b5153f624f4ab4762643032",
    "whole-mixed": "e23acc5563d0739ba6c3a0359e71d3f01770b84ee982bd08466dcf548595a30a",
    "whole-recounts": "d8f7047ac4244c51a65127462612e0777a588ac228f652d712adfbe6a2e5ab0f",
    "whole-search-repair-off": "56f0f089e1f93cbe15d716a07baeb005eb1d729478dfcbb715783857942822f8",
  };
  /** Issue #806：ids on の段の走りの全出力（`keepSearch`）の取り直した値（`BEFORE_748_BASE_800` の後ろに重ねる） */
  const BEFORE_748_BASE_806: Readonly<Record<string, string>> = {
    "stage-stagnation": "ea75c2fab7d50c5c3694ae58874b5771639fd92ef190812c4b739b7cbbdefddb",
    "stage-adopting": "afe008d05d3094847d95a22d5d0cc7ddbf75cf2459c9cc821420f9f10242f67f",
    "stage-sets": "438b1bb39f8070014b81e34099708fd66829016fd7464b90c5b9f520366c5ceb",
    "stage-mixed": "48475f5d791fd7c9200bb690b3ac9ade0c7a4abb301221061b6390e0d3d7c2fd",
    "stage-returned": "cbc04945e2081867647823b538c9068e5b1e290797ef23e6d1dfcb03a0c7c443",
    "stage-recounts": "d4638e16a74e426b18d4183c5f876ebef6dc51b94b79b58f629d49eccb258595",
    "stage-stop-repair": "8d2b25abef0715a2a539eddd296d1f61fae91c230af561b2c869cdd34fc83af9",
    "stage-stop-first-eval": "51509ca99284fa465b1fefa6b4052a919fb5457154a21bf79a1b9da6d695b237",
    "stage-stop-commit": "b228cf9623c3d5968e2922e30ed0fa3fc57c29141a7c21a1da60fec2244be665",
    "whole-stagnation": "e7fd58dafaff971e70df5872a379522a8349b8e0eeb500ac2af34be19e260f56",
    "whole-adopting": "72dcb9dbe6d3bd635cd43f8131b2981ec0f155665a88b4579e8ae6c49730d291",
    "whole-sets": "6aa3261462f3c555c892d62112327693e8effc878b5153f624f4ab4762643032",
    "whole-mixed": "e23acc5563d0739ba6c3a0359e71d3f01770b84ee982bd08466dcf548595a30a",
    "whole-recounts": "d8f7047ac4244c51a65127462612e0777a588ac228f652d712adfbe6a2e5ab0f",
    "whole-search-repair-off": "56f0f089e1f93cbe15d716a07baeb005eb1d729478dfcbb715783857942822f8",
  };
  /**
   * Issue #813：T2 の R-tsp-02 の ids の文（と枠の免除の枝）が変わった。一気通貫の走りは要求の本文を復元して比べるので旧の値の
   * まま。段の走りの `stage-search-repair-off` だけは、要求の列が `requestText` の JSON 文字列の並びで、枠の塊の改行がエスケープ
   * されているため、文字列のままの復元では枠を戻せず、新しい値が残る（経路が変わる台本として新しい期待を直接固定する）。
   * 旧値の書き分け：
   *   - 全出力 a37acf94…（#813 の直前の値。＝ BEFORE_746_800 と BEFORE_748_BASE_800）
   *   - 診断と R-fr-08 を外した全出力 c064d53f…（#813 の直前の値。＝ BEFORE_761_RAW_806）
   *   - 要求の列 d953399…（#813 の直前の実効値。＝ BEFORE_761_REQUESTS_800）
   *   - 要求の列 426ba93f…（f9bf3b3（#761 の基準）の値。BEFORE_761_REQUESTS の値で、#800 で上の d953399… に取り直されている）
   */
  const BEFORE_746_813: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "4ad139d01a5490f3404f77c771eea9baded6e60786fddd16637498dd8a9adc68",
  };
  const BEFORE_748_BASE_813: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "4ad139d01a5490f3404f77c771eea9baded6e60786fddd16637498dd8a9adc68",
  };
  const BEFORE_761_RAW_813: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "b3695ef9e868a1018dab694ee30d4f598a9be802b8f259163c496dd68d6b87ae",
  };
  const BEFORE_761_REQUESTS_813: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "916ac101f1b664c4d1fc52efa87a9608340d28f387ba1411b2959bae3c29b96d",
  };
  /**
   * Issue #826：T2 の必要な試験の枠の existence-only の枝に条件つきの試験の欄（`codeIfExistenceOnly`）を足した。段の走りの
   * `stage-search-repair-off` だけは要求の列が JSON 文字列の並びで、枠の塊の改行がエスケープされているため、文字列のままの
   * 復元では枠を戻せず、新しい値が残る（経路が変わる台本として新しい期待を直接固定する）。復元の入口（JSON.parse の経路）を
   * 通せば旧の値に戻る（下の `restoredStages`）
   */
  const BEFORE_746_826: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "a234e521079c3ae8f272d519e49d438909ccf5ea550e5554e513e215e9529011",
  };
  const BEFORE_748_BASE_826: Readonly<Record<string, string>> = { ...BEFORE_746_826 };
  const BEFORE_761_RAW_826: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "c9d92fb53add4fa107f526e0864a6b805d863c76c37b64f8c93d2eb20d736458",
  };
  const BEFORE_761_REQUESTS_826: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "8abcc6e38b63ec296e309c3efbd92e21d0ff4df95c7342e4945e7bf62f2a91f3",
  };
  /**
   * Issue #1089：旗 ids の C1 束 3 に語彙の事実（ranking-order）1 件を足したため、束 3 を通る 7 経路の全出力の
   * 指紋を取り直した値。旧の値は上の `BEFORE_746*`・`BEFORE_748_BASE*` に残す。`withoutDiagnostics` で塊だけを
   * 位置で外すと旧の値に戻ることを試験で照らす
   */
  const BEFORE_1089_DIGESTS: Readonly<Record<string, string>> = {
    "stage-search-repair-off": "7234edceddb8f11675e7afb43b04b6984c3311cd45ac026b8843fc49138f336f",
    "whole-adopting": "5762f43c8c4a99bea1a95960d9c9f1f72d12e268edbdbd6f59503853870a1000",
    "whole-mixed": "9dfa554328962483fd5f61787111746afc345aa05d82b7583e83052999d307b7",
    "whole-recounts": "6a9e44e4ef99f74c41221e434407b60a3d50cb6fd76c4a7d860d590f38402436",
    "whole-search-repair-off": "d3e938d2bfe18615e243bfa749dce3b1453f74a2ec4cb5c2196d1b190eb809c2",
    "whole-sets": "ce037e9e3636a455eea25f10d7d932a0fd6e88ac619e1261364e3a5fcda8d4e6",
    "whole-stagnation": "c628c1e9ea9d9de8188bf6c5b67f0432971cd812edd9854890f204cb37f47371",
  };
  /** Issue #806：ids on の経路の、診断の塊と R-fr-08 を外した全出力の取り直した値（旧値は上の #800 の値） */
  const BEFORE_761_RAW_806: Readonly<Record<string, string>> = {
    "stage-stagnation": "51528472071d324516f55b59946075dec5be761e405aa68022d38474aa6dd2d0",
    "stage-adopting": "81cc53ba78e38eaa980324ed89bbc5693f7e7c94a929b45c0ff422d5d6d76623",
    "stage-sets": "04f59e1fe645a5b62a1d6b9abbdb47be0d2580800a03d05195134401a2b1e2d8",
    "stage-mixed": "42077539d597f29a2f50845b02026b5aae2761305afeb189c8ebd1d00cdfe472",
    "stage-returned": "3d538db58bcb8c81b920bd716d81ea426d39247432e9dce451dd480403c86e3c",
    "stage-recounts": "b0a7c96f9333daa313b3102d63e56cc402c11daa4a67b981b6f19920cd89fea8",
    "stage-stop-repair": "3efbf4daa630406d1356efece73d13e951d3afd2035a81179be865918b6ee80a",
    "stage-stop-first-eval": "51f490e017bd06e4f72a3bf682f1b0260d45b725d0a5db34a4413b01f100571f",
    "stage-stop-commit": "93bc3a44d7ad3bcccde58407c4e490f5608daa9e8f51a070973944f7ab1e2d67",
    "stage-search-repair-off": "c064d53fe231a99982ec0ebc08e2948ca82a626d794f95e1b5a24be73300ae5d",
  };
  /** Issue #806：費用の印に替えた全出力の取り直した値（ids on の経路だけ。旧値は上の #800 の値） */
  const BEFORE_761_BUDGET_806: Readonly<Record<string, string>> = {
    "whole-stagnation": "a589cdb2a9cd4ad9df5f46be2a7b194a652e7889592ef8f31cba3b485bd633cb",
    "whole-adopting": "b716afb95e34c519808e794777c909076bbc1f98ea4807862c1c51cf7f36c1a5",
    "whole-sets": "208d6ecc7c0c66bbb5dc0d523827a88481cd06596d620e427f31098489592739",
    "whole-recounts": "0fa7830adfc47379ebf8c4ab439f892d6a2385dd3361ceeb0db0b91029daf9c4",
  };
  const BEFORE_795_BUDGET_806: Readonly<Record<string, string>> = {
    "whole-mixed": "456d98719c604f2a90df493d9a79c848a9b382c8441d0bd978ba31c1fcf49376",
    "whole-search-repair-off": "4da606328926cd9803475648cc51ebb668881ee4ef86f1d5812ffd8109498bde",
  };
  /** Issue #815：値を #801 の前（db91af3）に戻した。区分：字どおり戻すだけ（直接固定した Issue：#800）。#801 の値は `BEFORE_761_RAW_801` */
  const BEFORE_761_RAW_800: Readonly<Record<string, string>> = {
    "stage-stagnation": "b9fc8aa8162a3d4911f28f7cef093d93ba5cb9291d267302468c0c618cadc190",
    "stage-adopting": "a6f70fad3e2f334e2d92be1154f8768b7b7fb0dea73836e0bc798cb5962db8bb",
    "stage-sets": "cfc043d4d8de249f447948605833f9aff2a9f2a64d7931550e212ffca509e639",
    "stage-mixed": "ba709dd49d9c8c13f4a78eeecf5770d95fd2400dc5a1202eb2fae4b3bdbf56b8",
    "stage-returned": "a020ebe732c208c157b0abe4ab35a7c7fb7ffe0ba57282c69d6bb07fee3da253",
    "stage-recounts": "dc63e55fbe6a87d5683fba40421ef0599e095c5808c5b798b1054201cdc50331",
    "stage-stop-repair": "aa5fcfffb8b6db79b49fc9601cc6b35afc117a2a84f59789f11dabba81ad0484",
    "stage-stop-first-eval": "16b14f116cfc47bc8f7f444ca0a9e6762c1923143564b56eab80ca8e6fd3bc61",
    "stage-stop-commit": "d9528065b58971fbb7cca79c5f4b84f2c964733438bd3302c0067c1ba8653d35",
    "stage-search-repair-off": "aa031822f2cf86e44a440c06dee29d5a1516dd44fa2f61146f20ab085a9dd836",
  };
  /** Issue #801 の値（`BEFORE_761_RAW_800` の #801 の後）。今の等値の期待はこちらで保つ（Issue #815）。区分：連鎖で照らす（`stage-search-repair-off` は #813。直接固定した Issue：#813） */
  const BEFORE_761_RAW_801: Readonly<Record<string, string>> = {
    "stage-stagnation": "372c56984fcb3cce7f5e811374f149645c1997173f9465b47ee5bf3689b5e67d",
    "stage-adopting": "ba2b93d694f6fbaac13e9145af7c346ec48c7bd46a25730d11ad721c31c38e52",
    "stage-sets": "750e31050098abceb987a63a694af07eb904d5f75c7c3e6b140db727b5b8843f",
    "stage-mixed": "f7b3e451012c58f5ae44b32486cb5b3035f134088c50627ece1171cebd2d2643",
    "stage-returned": "1e2cd5c14abd9e2ddc438c53ccec602f9757442a51be12d92466246441bd3d4c",
    "stage-recounts": "3e745339964b55c0ce0f735bb68b623e23e64192cffafa746ed7e74162518275",
    "stage-stop-repair": "7c2d7865aba23c3264a894d8ab0b27f5ef773b20d6a017bc6c644cde7690cf60",
    "stage-stop-first-eval": "2fac98d5970f3b1e3ff8083a467f911c1554dfa6299c9693cc43139e5b71ef9f",
    "stage-stop-commit": "82c7ec61c4640598759923e670222bc60d7eabe41d165b86e1574979722b04b0",
    "stage-search-repair-off": "c064d53fe231a99982ec0ebc08e2948ca82a626d794f95e1b5a24be73300ae5d",
  };
  /** Issue #815：値を #801 の前（db91af3）に戻した。区分：連鎖で照らす（`stage-search-repair-off` も #813 の JSON.parse の経路で復元する）。#801 の値は `BEFORE_761_REQUESTS_801`。今の等値は `_801` で保つ */
  const BEFORE_761_REQUESTS_800: Readonly<Record<string, string>> = {
    "stage-stagnation": "5c51234f156300cf85d282ff2cc32d78891e925da3fb0eddf5e7ae1edc01705a",
    "stage-adopting": "fe3d32ced7ac8e7137af99369c198d1f36789ca952f9627cc295677544abb21e",
    "stage-sets": "793a6df6db6e06e70fe12a0b73b7bbffe88df22aa2852d97cfc266c6a78ad590",
    "stage-mixed": "516f8648cc4924f1e6bbb97b130ed6ea53a9aafd388c92123669880ab25ed68e",
    "stage-returned": "f6de1db43d14d2f726e496fa55819c01a7e44cc222be1b448093b08d91fb2c37",
    "stage-recounts": "97a224bd9c6626a5826d4562ef0092b83fa052a54125235f88bda5f9c135e976",
    "stage-stop-repair": "c443fac0fadb5908f183ef34427f57848a8b62df79b8e05f344d47e94c5d6da7",
    "stage-stop-first-eval": "dcb789bf2c1e0fbb4fced70f7fd069f33b3786f8fbfc6a1fb5a11652782c9adb",
    "stage-stop-commit": "b6747a8c137ebe1ad9da7eda39e6100c3627fa5d109858e4b12a836b9ad54558",
    "whole-stagnation": "1beafeade5f80b2970bf58765ed43c9a157d71e14f8b9aa01125863388269485",
    "whole-adopting": "25054935f7daba9932ee930cf9fb2d3bc0f289da585b1fd64843aabd9938b4f7",
    "whole-sets": "e08b138f04db2a038c132b68a290cc860bc1624f730d3f48c8e086228f2651ff",
    "whole-mixed": "fa8156e6aeb50211a74c639905f25ca75acdfa698d5bee52d2bafed716118786",
    "whole-recounts": "a0c5594483ab016dbc3147598609eac4a517644cd5abab978660caacab1e84e6",
    "stage-search-repair-off": "3c21beb9077abd87a0234d6243ff7edac295f378142e72a63b37b42422c527f0",
    "whole-search-repair-off": "7b30f391f4c943a574d2242f9dc8f6e094139887b47d9e3ef4ea7bfca2bd3d55",
  };
  /** Issue #801 の値（`BEFORE_761_REQUESTS_800` の #801 の後）。今の等値の期待はこちらで保つ（Issue #815）。区分：連鎖で照らす */
  const BEFORE_761_REQUESTS_801: Readonly<Record<string, string>> = {
    "stage-stagnation": "39d709782210e6c637cc1515b14f03756bf46e8b33187061e8976de8080fcaef",
    "stage-adopting": "8202bae2f648a7c2851a04d365766faac7808ad42506b8c845489e52caa1e39b",
    "stage-sets": "fee277e50ccd866b279560b54d33088c26aa55b314cd8b30a11590d15414b6e3",
    "stage-mixed": "ac4cabca58c10b90e83c48df1bd333572618de76aa2f12d798ccd530801ad0f9",
    "stage-returned": "6de680f8dc1c4bec9093c37646eb723efaa6c648b0815bc798cf98b815de80c1",
    "stage-recounts": "c5f42ee698bc32a110a833dc2d0aef3875a99b86755c0757b0d2c912be7fe117",
    "stage-stop-repair": "4eaa734720ea677576b8011fd36c073c76d24ce1183492aab39b5bbbe2a8f5ba",
    "stage-stop-first-eval": "026f844792f73d0f375ee73c0842859ef523a16ecda956769377b3b3daf07414",
    "stage-stop-commit": "1a865ec0ec1f304fa4970c84a30e874de7e6c6fdc2abc7fb157e740efe36facd",
    "whole-stagnation": "2f4a67146ddb4ac0578356deade71b3a4d424e3b96ab0a0866a8992ed72010ce",
    "whole-adopting": "c08e99695435b971c91538b3b4732d885f8ce682ede9c0f4a3c8c374546e8cda",
    "whole-sets": "8e538e9cd2b44cf34fa2c88e8f9e9ab2d0c80bfb6c8f33666f3960dc0a5941e2",
    "whole-mixed": "019ab5602745e34cbc71b0742e5790dc98f8a17f8992fca870d0974623711fbd",
    "whole-recounts": "3b39b51af1043e2ac12673d4f5c03489b73b8a9adf972d98c22d8b88f348387a",
    "stage-search-repair-off": "d953399678e314ecfea3681f33fa716ded260d7f8b0ec00c87833acd4e52e7b1",
    "whole-search-repair-off": "066527ad5fbd562c0ec6ce139cc435d5ba15ec4ec7ce9680d281a1af1892f9b2",
  };
  /** Issue #815：値を #801 の前（db91af3）に戻した。区分：字どおり戻すだけ（直接固定した Issue：#800）。#801 の値は `BEFORE_761_BUDGET_801` */
  const BEFORE_761_BUDGET_800: Readonly<Record<string, string>> = {
    "whole-stagnation": "d36fa97a26ffea73d8df7bbff8133de338d4032786fbab10f032c30da7767c70",
    "whole-adopting": "4f351dca100e00654905c20f17c5549c87d9506562f789f5786eec3db67b1269",
    "whole-sets": "a8752a9c071c62a617d1fb6034ff34f3679ff5d9ce45ad7d29d47efb2478369a",
    "whole-recounts": "4b663c7a7e19a2497f5ce2d3358d80ed46c0d312ead85144a96ba614cdc553fd",
  };
  /** Issue #801 の値（`BEFORE_761_BUDGET_800` の #801 の後）。今の等値の期待はこちらで保つ（Issue #815）。区分：連鎖で照らす */
  const BEFORE_761_BUDGET_801: Readonly<Record<string, string>> = {
    "whole-stagnation": "5e3f2de5f4c23515b0750a4fc48166dd99e8cae7587265fd655b39e297652829",
    "whole-adopting": "1cdc44a49c5d7d05075effe0b0684a54bc04ea9d9c59347fa37c55751141afaf",
    "whole-sets": "d9d3afeda2a36be5961f0a9578ccd1f1de38d84d0c15381c363d90190a182c83",
    "whole-recounts": "7743ad73baca090a7e6910ca2fce0468dff0156840e741523ac8c29bafcc2dd8",
  };
  /** Issue #815：値を #801 の前（db91af3）に戻した。区分：字どおり戻すだけ（直接固定した Issue：#800）。#801 の値は `BEFORE_795_BUDGET_801` */
  const BEFORE_795_BUDGET_800: Readonly<Record<string, string>> = {
    "whole-mixed": "5bcef53bb34d443f998f7418774a8ce9dc13f01ff24b46d1aefeb1f36cd4ee26",
    "whole-search-repair-off": "c5a335c7042b951552fdd966e60c87222a5d7fd00493dc7c66c06cb0abd7b96d",
  };
  /** Issue #801 の値（`BEFORE_795_BUDGET_800` の #801 の後）。今の等値の期待はこちらで保つ（Issue #815）。区分：連鎖で照らす */
  const BEFORE_795_BUDGET_801: Readonly<Record<string, string>> = {
    "whole-mixed": "f5f91e06ec5355e12014eb9e01042b6910eb34fa9b614365ac7414eb6c4d93bc",
    "whole-search-repair-off": "6739a0ae3872882851da2fff075fe489840bf38bb8e50c2b9616161735b31e29",
  };
  /** 費用の印に替えた全出力の期待（#801 で取り直した値を先に、戻した旧値は残す） */
  const budgetExpectedOf801 = (name: string): string | undefined => BEFORE_795_BUDGET_801[name] ?? BEFORE_761_BUDGET_801[name] ?? budgetExpectedOf(name);
  /** 費用の印に替えた全出力の期待（#806 で取り直した値を先に。ids on の経路だけ） */
  const budgetExpectedOf806 = (name: string): string | undefined =>
    BEFORE_795_BUDGET_806[name] ?? BEFORE_761_BUDGET_806[name] ?? budgetExpectedOf801(name);
  /** 費用の印に替えた全出力の期待（#761 の 4 経路は #761 の値、#795 の 2 経路は #795 の値） */
  const budgetExpectedOf = (name: string): string | undefined => BEFORE_795_BUDGET[name] ?? BEFORE_761_BUDGET[name];
  /** 費用の印に替えるキー（f9bf3b3 の 4 経路の出力に現れた budget_*。ほかのキーを替えていないことをこの集合で照らす） */
  const BUDGET_KEYS = ["budget_remaining_usd", "budget_reserved_usd", "budget_usd"];
  it("budget_* の印への置換はキーの位置だけで、隣のキーや値の文字列を替えない", () => {
    const keys: string[] = [];
    const replaced = withBudgetMarkers(
      { budget_remaining_usd: 0.1, reserved_usd: 0.2, size_bytes: 9, nested: { budget_reserved_usd: 0.3, other: 0.4, text: "budget_usd 0.5" } },
      keys,
    );
    expect(keys).toEqual(["budget_remaining_usd", "budget_reserved_usd"]);
    expect(replaced).toEqual({
      budget_remaining_usd: BUDGET_MARKER,
      reserved_usd: 0.2,
      size_bytes: 9,
      nested: { budget_reserved_usd: BUDGET_MARKER, other: 0.4, text: "budget_usd 0.5" },
    });
    // 文字列の中の "budget_usd" はキーではないので替えない（JSON の本文でも同じ）
    expect(withBudgetMarkersInText(JSON.stringify({ budget_usd: 0.3, note: "budget_usd 0.3" }), keys)).toBe(
      JSON.stringify({ budget_usd: BUDGET_MARKER, note: "budget_usd 0.3" }),
    );
  });
  it("不変：v1・v1.1a・ids off の v1.2・search-repair off の走りと、ids on・search-repair on の一気通貫・段の走り（search_repair を除く）の全出力が比較元とバイト列で同じ（修復を呼ぶ ids on の経路だけ #761 の診断の塊の分を取り直した）。診断の塊と R-fr-08 を位置で外した指紋は #761 の前（f9bf3b3）の値と一致し、この照合は完了条件 (7)（往復の数・採否の並び・要求の数が直す前と等値）も覆う。欄を持つのは ids on・search-repair on の段の走りで探索に入ったものだけ", async () => {
    const digests: Record<string, string> = {};
    const strippedDigests: Record<string, string> = {};
    const strippedRequestDigests: Record<string, string> = {};
    const budgetDigests: Record<string, string> = {};
    /** Issue #815：復元の順（#813 → #806 → #805 → #801 → #800）に #801 の段も外した要求の列。戻した旧の値と照らす */
    const oldStrippedRequestDigests: Record<string, string> = {};
    /** Issue #815：#813 の JSON.parse の経路に #806・#801 を重ねた要求の列（stage の走りだけ） */
    const oldFrameRequestDigests: Record<string, string> = {};
    const budgetKeySets: Record<string, readonly string[]> = {};
    const budgetDerivedSets: Record<string, BudgetNormalizedFiles["derived"]> = {};
    const searched: Record<string, boolean> = {};
    const restoredStages: Record<string, { readonly whole: string; readonly stripped: string; readonly requests: string }> = {};
    for (const entry of INVARIANT_RUNS) {
      const {
        digest,
        stripped,
        strippedRequests,
        oldStrippedRequests,
        oldFrameRequests,
        budgetNormalized,
        budgetKeys,
        budgetDerived,
        hasSearch,
        restoredStage,
      } = await invariantDigest(entry);
      digests[entry.name] = digest;
      strippedDigests[entry.name] = stripped;
      strippedRequestDigests[entry.name] = strippedRequests;
      oldStrippedRequestDigests[entry.name] = oldStrippedRequests;
      if (oldFrameRequests !== undefined) oldFrameRequestDigests[entry.name] = oldFrameRequests;
      budgetDigests[entry.name] = budgetNormalized;
      budgetKeySets[entry.name] = budgetKeys;
      budgetDerivedSets[entry.name] = budgetDerived;
      searched[entry.name] = hasSearch;
      if (restoredStage !== undefined) restoredStages[entry.name] = restoredStage;
    }
    // 今の等値の期待は #801 の値（`_801`）で保つ（Issue #815）。`_800` は #801 の前（db91af3）に戻した値
    expect(digests).toEqual({ ...BEFORE_746, ...BEFORE_746_801, ...BEFORE_746_806, ...BEFORE_746_813, ...BEFORE_746_826, ...BEFORE_1089_DIGESTS });
    for (const [name, digest] of Object.entries(BEFORE_1089_DIGESTS)) {
      expect(digest, name).not.toBe(({ ...BEFORE_746, ...BEFORE_746_801, ...BEFORE_746_806, ...BEFORE_746_813, ...BEFORE_746_826 })[name]);
    }
    // Issue #815：復元の順（#813 → #806 → #805 → #801 → #800）に #801 の段も外した要求の列が、戻した旧の値と等しい。
    // 文字列のままの経路では #813 の枠の塊（改行がエスケープされている）を戻せないので `stage-search-repair-off` だけを除き、
    // その 1 つは #813 の JSON.parse の経路（`restoredStage` と同じ入口）に #806・#801 を重ねて別に照らす（下）。
    // 全出力の指紋は checkpoint の output_digest に #800 の経路の差を持つので連鎖では照らさない（字どおり戻すだけ。直接固定した Issue：#800）
    expect(withoutOne(oldStrippedRequestDigests, "stage-search-repair-off")).toEqual(
      withoutOne({ ...BEFORE_761_REQUESTS, ...BEFORE_761_REQUESTS_800 }, "stage-search-repair-off"),
    );
    // Issue #815：`stage-search-repair-off` の要求の列も、#813 の JSON.parse の経路に #806・#801 を重ねれば戻した旧の値に戻る
    expect(oldFrameRequestDigests["stage-search-repair-off"]).toBe(BEFORE_761_REQUESTS_800["stage-search-repair-off"]);
    // 戻した旧の値は #801 の値と違う（字どおり戻すだけの値も、値の集合として木に残す。Issue #815）
    expect(BEFORE_761_RAW_800["stage-stagnation"]).not.toBe(BEFORE_761_RAW_801["stage-stagnation"]);
    expect(BEFORE_761_BUDGET_800["whole-stagnation"]).not.toBe(BEFORE_761_BUDGET_801["whole-stagnation"]);
    expect(BEFORE_795_BUDGET_800["whole-mixed"]).not.toBe(BEFORE_795_BUDGET_801["whole-mixed"]);
    // Issue #813：`stage-search-repair-off` の取り直しの根拠を等値で照らす。要求列（JSON 文字列）を本文に戻してから
    // `withoutFrameFieldNormal` を掛け直すと、診断と R-fr-08 を外した要求列・全出力・診断と R-fr-08 を外した全出力が
    // 旧値（既存の定数）に戻る。復元の外に残るのは枠の塊だけで、ほかの欄は変わっていない
    expect(BEFORE_746_800["stage-search-repair-off"]).toBe(BEFORE_748_BASE_800["stage-search-repair-off"]);
    expect(restoredStages["stage-search-repair-off"]).toEqual({
      whole: BEFORE_746_801["stage-search-repair-off"],
      stripped: BEFORE_761_RAW_806["stage-search-repair-off"],
      requests: BEFORE_761_REQUESTS_801["stage-search-repair-off"],
    });
    // 診断の塊 1 つと規則 R-fr-08 1 つを位置で外すと（search_repair・requests・stage_spans を残したまま）、直す前（f9bf3b3）の生出力とバイト列で同じ
    for (const entry of INVARIANT_RUNS) {
      if (WHOLE_COST_AFFECTED.has(entry.name)) continue;
      expect(strippedDigests[entry.name], entry.name).toBe(
        BEFORE_761_RAW_826[entry.name] ?? BEFORE_761_RAW_813[entry.name] ?? BEFORE_761_RAW_806[entry.name] ?? BEFORE_761_RAW_801[entry.name] ?? BEFORE_761_RAW[entry.name],
      );
    }
    // 費用が入力長で変わる 4 経路を含む全部の要求の列は、旧値（f9bf3b3）と一致する
    expect(strippedRequestDigests).toEqual({ ...BEFORE_761_REQUESTS, ...BEFORE_761_REQUESTS_801, ...BEFORE_761_REQUESTS_813, ...BEFORE_761_REQUESTS_826 });
    // 4 経路は、診断と R-fr-08 を外し budget_* の値だけを印に替えた全出力（記録・納品物・要約のほかの欄・終了コード・往復の数と
    // 採否の並び）が f9bf3b3 と一致する。印に替えたキーが budget_* だけであることも照らす
    for (const entry of INVARIANT_RUNS) {
      if (!WHOLE_COST_AFFECTED.has(entry.name)) continue;
      expect(budgetDigests[entry.name], entry.name).toBe(budgetExpectedOf806(entry.name));
      expect(budgetKeySets[entry.name], entry.name).toEqual(BUDGET_KEYS);
      // 印に替えたのは budget_* だけで、導出し直したのは manifest の要約の行（sha256・size_bytes）だけ
      expect(budgetDerivedSets[entry.name], entry.name).toEqual([{ path: "artifacts/summary.json", fields: ["sha256", "size_bytes"] }]);
    }
    for (const entry of INVARIANT_RUNS) {
      expect(searched[entry.name], entry.name).toBe(entry.kind === "stage" && entry.flags === null && entry.pipeline === "v1.2");
    }
  }, 30_000);

  /**
   * 4a80f4b（比較元）の全出力のダイジェスト（search_repair を含む既存の欄をそのまま比較する。Issue #748 のレビュー R3）。
   *
   * 採り方：この worktree で**製品のコードだけ**を 4a80f4b に戻し
   * （call.ts・record.ts・v11a/bundle-v11a.ts・v11a/run.ts。試験のファイルは戻さない）、
   * この試験の各経路を流して出た値をそのまま固定した。その後 `git checkout HEAD -- <同じ 4 本>` で戻し、
   * 製品のファイルに差が無いことを確かめている。ids on の段の記録は新しい 2 欄（requests・stage_spans）を
   * 除いて比べ、search_repair を含むほかの欄は比較に残す。
   *
   * **Issue #761 の取り直し（旧値と理由）**：修復を呼ぶ ids on の経路の要求の列に診断の塊 1 つ（と欄だけの直しの規則 1 つ）が増えたため、
   * 上の BEFORE_746 と同じ 12 経路だけ取り直した（旧値：stage-stagnation 0ef2fe8b…／stage-adopting d40f0f31…／stage-sets a3969eaa…／
   * stage-mixed 1f029859…／stage-returned a2f5dad9…／stage-recounts adbcd1aa…／stage-stop-repair 1bd073e2…／stage-stop-commit
   * 1bbfcba6…／whole-stagnation 248017e1…／whole-adopting ca3074eb…／whole-sets acd0d9b6…／whole-mixed 175e38f8…／whole-recounts
   * 0a657756…）。`stage-stop-first-eval`・ids off・search-repair off・v1.1a は旧値のまま
   *
   * **Issue #764 の取り直し（旧値と理由）**：探索 on の全文の直しから診断の塊を外したので、全文の直しだけを呼ぶ 11 経路は
   * #761 の取り直しの前の値に戻った（旧値：stage-stagnation 8aae7d48…／stage-adopting 6da4f975…／stage-sets 6e1c5ff5…／
   * stage-returned 4a3d8c40…／stage-recounts 25d652b0…／stage-stop-repair 1c991819…／stage-stop-commit 241ad6a1…／
   * whole-stagnation 78f47029…／whole-adopting 092a3533…／whole-sets e13e5689…／whole-recounts 2940a375…）。
   * `stage-mixed`・`whole-mixed` は欄だけの直しを含むので #761 の取り直しの値のまま
   *
   * **Issue #794 の取り直し（旧値と理由）**：BEFORE_746 の注と同じ理由で、T2 を通る ids on の 7 経路だけ取り直した（旧値：
   *   stage-search-repair-off 5dc5994e…／whole-stagnation 248017e1…／whole-adopting ca3074eb…／whole-sets acd0d9b6…／
   *   whole-mixed 2fb98ee3…／whole-recounts 0a657756…／whole-search-repair-off b54b883d…）。ほかは旧値のまま
   *
   * **Issue #795 の取り直し（旧値と理由）**：BEFORE_746 の注と同じ理由で、B3' を呼ぶ ids on の 16 経路だけ取り直した（旧値：
   *   stage-stagnation 0ef2fe8b…／stage-adopting d40f0f31…／stage-sets a3969eaa…／stage-mixed 192d1807…／
   *   stage-returned a2f5dad9…／stage-recounts adbcd1aa…／stage-stop-repair 1bd073e2…／stage-stop-first-eval df320daf…／
   *   stage-stop-commit 1bbfcba6…／whole-stagnation f5adc99b…／whole-adopting a9652bde…／whole-sets fca50c6f…／
   *   whole-mixed 589712b1…／whole-recounts 2a3fe011…／stage-search-repair-off eca92253…／whole-search-repair-off a335530b…）。
   *   ids off・v1.1a は旧値のまま
   */
  const BEFORE_748_BASE: Readonly<Record<string, string>> = {
    "stage-stagnation": "dcd6cb24b804ae4d21e391b9d38632006827a9eb00dcc23aa5e3761aa92ae56e",
    "stage-adopting": "bcc1e76c3b7a4d461940a26fa966539ab6ef9599c032f45df8a346cba7be49fe",
    "stage-sets": "5a87741f7b3e6f1ddbd21404fd99f2877927247fdbf5a9d7e1f1b7f54181970f",
    "stage-mixed": "1a364ed509595569c61329d4ec3fd6d0be956cd52fdc2ff1143c3b6ba1a8ac92",
    "stage-returned": "1f572cbe4b5e36a4d60399699f3ad1a6317fe4b5ded39ae4b736474da76249bd",
    "stage-recounts": "44156ab27997f88ce9b9dc3e4603754fda54471c2cbb9ba940c925898f16f086",
    "stage-stop-repair": "f7bba3aa12f9ca4dad5ebf5c5319b66f3f440ed6a7ce6606a83a7b4803d19e73",
    "stage-stop-first-eval": "0783975e0d141d2f4b05f27e4384eb524ef61f7fd282846e7e46b8f19ebb7a27",
    "stage-stop-commit": "15f1385f99503285050f5a339ef380226fe3dec14476c1795b20ffcfd9dac21f",
    "whole-stagnation": "fba02b2acc1c51880303888c5975fdaf7710b4ba8898c1c318cf571156b60897",
    "whole-adopting": "1c00d9e844350a7930a9f81e82be575c22545c1e2801ddd362ca9c296e9d8ad0",
    "whole-sets": "6d85af64487108677d7f260b3520f78023c0dea2df54c37bd07f6156a50ac4e6",
    "whole-mixed": "c17b8e6f10a4519353a92da2ac6f5e08ac66be6697cecffdef7458d5f255443e",
    "whole-recounts": "d37a80c6bbdf58516957d82600e1651c91cff121c235e911b69e2f6e0c20b849",
    "stage-ids-off": "172356f1f7f84c2aeea7d6f47abe3b139a5871b6c6cbfd27d66ed3ac10f0f427",
    "whole-ids-off": "372c315e1984e65654ec20489ac4b2061feb561eb2d4bafef70c09f34adb5ee0",
    "stage-search-repair-off": "52ffc1bff4ca7a45ef740c522e240e40472074ae502acb462f8aa02d8146d683",
    "whole-search-repair-off": "df1fa5649b563bf458e8905dbfcc2c808f4611ba184047fda6ee670bcd17ba80",
    "stage-v11a": "a9db8acf6308a96669bf63dba74981c54f99be372b949dee6a1a88da7a5df251",
    "whole-v11a": "fa7fab341848889ac397ac89263840c0618331179e12c35ae6ad63d1015cc7de",
  };
  it("不変（4a80f4b の全出力・search_repair を含む）：ids on の段の記録だけ requests・stage_spans を除き、ほかの欄は 1 つも落とさずに比較元と同じ（修復を呼ぶ ids on の経路だけ #761 の診断の塊の分を取り直した）。診断の塊と R-fr-08 を位置で外した指紋は #761 の前（f9bf3b3）の値と一致し、この照合は完了条件 (7)（往復の数・採否の並び・要求の数が直す前と等値）も覆う", async (ctx) => {
    const digests: Record<string, string> = {};
    const strippedDigests: Record<string, string> = {};
    const strippedRequestDigests: Record<string, string> = {};
    /** Issue #815：復元の順に #801 の段も外した要求の列の指紋（戻した旧の値と照らす） */
    const oldStrippedRequestDigests: Record<string, string> = {};
    /** Issue #815：#813 の JSON.parse の経路に #806・#801 を重ねた要求の列（stage の走りだけ） */
    const oldFrameRequestDigests: Record<string, string> = {};
    const budgetDigests: Record<string, string> = {};
    const budgetKeySets: Record<string, readonly string[]> = {};
    const budgetDerivedSets: Record<string, BudgetNormalizedFiles["derived"]> = {};
    const searched: Record<string, boolean> = {};
    let current = "開始前";
    let currentTiming: InvariantTiming = { ioMs: 0, runMs: 0, hashMs: 0 };
    const timings: ({ readonly name: string } & InvariantTiming)[] = [];
    // 失敗（timeout を含む）のときだけ、処理中の経路と経路ごとの I/O・実行・ハッシュの時間を残す（S1）
    ctx.onTestFailed(() => {
      console.error(`[S1] 処理中の経路: ${current}`);
      console.error(`[S1] 現在の経路の所要 ms: ${JSON.stringify(currentTiming)}`);
      console.error(`[S1] 完了した経路: ${JSON.stringify(timings)}`);
    });
    for (let index = 0; index < INVARIANT_RUNS.length; index += 1) {
      const entry = INVARIANT_RUNS[index]!;
      current = `${entry.name}（${index + 1}/${INVARIANT_RUNS.length}）`;
      currentTiming = { ioMs: 0, runMs: 0, hashMs: 0 };
      const { digest, stripped, strippedRequests, oldStrippedRequests, oldFrameRequests, budgetNormalized, budgetKeys, budgetDerived, hasSearch } = await invariantDigest(entry, true, currentTiming);
      timings.push({ name: entry.name, ...currentTiming });
      digests[entry.name] = digest;
      strippedDigests[entry.name] = stripped;
      strippedRequestDigests[entry.name] = strippedRequests;
      oldStrippedRequestDigests[entry.name] = oldStrippedRequests;
      if (oldFrameRequests !== undefined) oldFrameRequestDigests[entry.name] = oldFrameRequests;
      budgetDigests[entry.name] = budgetNormalized;
      budgetKeySets[entry.name] = budgetKeys;
      budgetDerivedSets[entry.name] = budgetDerived;
      searched[entry.name] = hasSearch;
    }
    expect(digests).toEqual({ ...BEFORE_748_BASE, ...BEFORE_748_BASE_801, ...BEFORE_748_BASE_806, ...BEFORE_748_BASE_813, ...BEFORE_748_BASE_826, ...BEFORE_1089_DIGESTS });
    for (const [name, digest] of Object.entries(BEFORE_1089_DIGESTS)) {
      expect(digest, name).not.toBe(({ ...BEFORE_748_BASE, ...BEFORE_748_BASE_801, ...BEFORE_748_BASE_806, ...BEFORE_748_BASE_813, ...BEFORE_748_BASE_826 })[name]);
    }
    // Issue #815：復元の順に #801 の段も外した要求の列が、戻した旧の値と等しい。`stage-search-repair-off` は
    // #813 の JSON.parse の経路（`restoredStage` と同じ入口）に #806・#801 を重ねて別に照らす（下）
    expect(withoutOne(oldStrippedRequestDigests, "stage-search-repair-off")).toEqual(
      withoutOne({ ...BEFORE_761_REQUESTS, ...BEFORE_761_REQUESTS_800 }, "stage-search-repair-off"),
    );
    // Issue #815：`stage-search-repair-off` の要求の列も、#813 の JSON.parse の経路に #806・#801 を重ねれば戻した旧の値に戻る
    expect(oldFrameRequestDigests["stage-search-repair-off"]).toBe(BEFORE_761_REQUESTS_800["stage-search-repair-off"]);
    // 診断の塊 1 つと規則 R-fr-08 1 つを位置で外すと（search_repair・requests・stage_spans を残したまま）、直す前（f9bf3b3）の生出力とバイト列で同じ
    for (const entry of INVARIANT_RUNS) {
      if (WHOLE_COST_AFFECTED.has(entry.name)) continue;
      expect(strippedDigests[entry.name], entry.name).toBe(
        BEFORE_761_RAW_826[entry.name] ?? BEFORE_761_RAW_813[entry.name] ?? BEFORE_761_RAW_806[entry.name] ?? BEFORE_761_RAW_801[entry.name] ?? BEFORE_761_RAW[entry.name],
      );
    }
    // 費用が入力長で変わる 4 経路を含む全部の要求の列は、旧値（f9bf3b3）と一致する
    expect(strippedRequestDigests).toEqual({ ...BEFORE_761_REQUESTS, ...BEFORE_761_REQUESTS_801, ...BEFORE_761_REQUESTS_813, ...BEFORE_761_REQUESTS_826 });
    // 4 経路は、診断と R-fr-08 を外し budget_* の値だけを印に替えた全出力が f9bf3b3 と一致する（印のキーも budget_* だけ）
    for (const entry of INVARIANT_RUNS) {
      if (!WHOLE_COST_AFFECTED.has(entry.name)) continue;
      expect(budgetDigests[entry.name], entry.name).toBe(budgetExpectedOf806(entry.name));
      expect(budgetKeySets[entry.name], entry.name).toEqual(BUDGET_KEYS);
      expect(budgetDerivedSets[entry.name], entry.name).toEqual([{ path: "artifacts/summary.json", fields: ["sha256", "size_bytes"] }]);
    }
    for (const entry of INVARIANT_RUNS) {
      expect(searched[entry.name], entry.name).toBe(entry.kind === "stage" && entry.flags === null && entry.pipeline === "v1.2");
    }
  }, 30_000);

  /** 出来事の列に出てよい文字列（列挙値と SHA-256 だけ）と鍵 */
  const ALLOWED_STRINGS = new Set<string>([
    "version", "recount", "round", "write", "repair", "rewrite", "field-repair", "adopted", "not-adopted", "pending", "coverage",
    "counted", "static-check-failed", "static-check", "name-check", "exhausted", "refused", "return-to-plan", "repair-stopped",
    ...Object.keys(MERGE_REFUSALS), "completed", "stagnation", "limit", "unresolved", "deadline", "stopped", ...STAGE_IDS, ...FAILURE_KINDS,
  ]);
  const ALLOWED_KEYS = new Set<string>([
    "events", "best_seq", "rewritten", "stop", "reason", "stage", "kind", "seq", "event", "origin", "round", "declaration_sha256", "parent_seq",
    "violations", "breakdown", "correspondence-miss", "decl-rejection", "decl-unmarked", "test-mismatch", "test-unresolved", "known_total", "unknown",
    "compared_seq", "failure_set_sha256", "adoption", "discarded", "unmarked", "rejections", "make_ms", "evaluate_ms", "stage_rows", "make", "evaluate", "first", "last",
    "cause", "before_seq", "hand", "locations", "unlocated", "additions", "result", "version_seq", "refusal", "duration_ms",
  ]);
  function walk(value: unknown, visit: (key: string | null, leaf: unknown) => void): void {
    if (Array.isArray(value)) for (const item of value) walk(item, visit);
    else if (typeof value === "object" && value !== null) {
      for (const [key, inner] of Object.entries(value)) {
        visit(key, undefined);
        walk(inner, visit);
      }
    } else visit(null, value);
  }

  it("(9) 漏えい：要件 ID・試験 ID・要件の文・引用・失敗の文・例外の文（止まった問題の文）を番兵にした走りで、search_repair のどこにも番兵が無く、文字列は列挙値と SHA-256 だけ。記録に題材の言葉が無い", async () => {
    markedDeclCheck();
    const runs = [
      await stageRun746("leak-stagnation", STAGNATION()),
      await stageRun746("leak-recounts", RECOUNTS()),
      await stageRun746("leak-sets", SETS()),
      await stageRun746("leak-mixed", MIXED()),
      await stageRun746("leak-returned", RETURNED()),
      await stageRun746("leak-stop", [structured({ declaration: V11A_YAML }), structured({ judgments: [] }), structured({ judgments: [] })]),
    ];
    for (const { record, text } of runs) {
      const search = record["search_repair"] as Json;
      const sentinels = [
        ...ALL,
        "case:",
        ...V11A_BASE_LIST.requirements.flatMap((requirement) => [requirement.text, requirement.quote]),
        QUOTE_746,
        "期待が誤り",
        ...Object.values(MERGE_REFUSALS),
        ...Object.values(NAMED_FAILURE_MESSAGES),
        ...((record["stopped"]?.["problems"] ?? []) as readonly Json[]).map((problem) => problem["message"] as string),
      ].filter((sentinel) => sentinel !== "");
      const serialized = JSON.stringify(search);
      for (const sentinel of sentinels) expect(serialized, sentinel).not.toContain(sentinel);
      walk(search, (key, leaf) => {
        if (key !== null) expect(ALLOWED_KEYS.has(key), key).toBe(true);
        else if (typeof leaf === "string") expect(ALLOWED_STRINGS.has(leaf) || /^[0-9a-f]{64}$/u.test(leaf), leaf).toBe(true);
        else expect(leaf === null || typeof leaf === "number" || typeof leaf === "boolean", String(leaf)).toBe(true);
      });
      expectNoAcceptanceMaterial([text]);
    }
    // 早期停止の問題の文は記録の既存の欄（stopped）にあるが、search_repair には無い
    const stopped = runs.at(-1)?.record["stopped"] as Json;
    expect((stopped["problems"] as readonly unknown[]).length).toBeGreaterThan(0);
  });
});

// ── 旗 v12.ids の段の走り：実試行の行と段全体の span（Issue #748）──────────────────────────────
//
// 実際に段の走りを流し、CLI が書いた stage-run.json の末尾の `requests`（実試行の行）と
// `stage_spans`（C2 の初回・C3 の各回・T2 の段全体）を読む。偽物の LLM・判定と、出来事で進める
// 偽物の時計で閉じる（外部の API・鍵は使わない）。
describe("旗 v12.ids の段の走りの記録：実試行の行と段全体の span（Issue #748）", () => {
  type Json = Record<string, any>;
  const ARGS = ["--stage-start", "vocabulary", "--stage-end", "semantic-check"] as const;
  const TOKEN_KEYS = ["input_tokens", "cached_input_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens"] as const;

  /** 出来事で進める偽物の時計（要求ごとに進む。既定は 100 ミリ秒） */
  function eventClock748(step = 100) {
    let now = 0;
    return { now: () => now, onRequest: (): void => void (now += step), advance: (ms: number): void => void (now += ms) };
  }

  async function run748(
    name: string,
    calls: readonly RecordedCall[],
    options: {
      readonly args?: readonly string[];
      readonly clock?: { readonly now: () => number; readonly onRequest: (schemaName: string) => void };
      readonly client?: LlmClient;
      readonly judge?: Judge;
    } = {},
  ) {
    const dir = `${directory}/requests-748-${name}`;
    const run = await runStageCli({
      dir,
      args: options.args ?? ARGS,
      calls,
      pipeline: "v1.2",
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.client === undefined ? {} : { client: options.client }),
      ...(options.judge === undefined ? {} : { judge: options.judge }),
    });
    const record = JSON.parse(await fs.readFile(`${dir}/${STAGE_RUN_RECORD_FILE}`, "utf8")) as Json;
    return {
      run,
      dir,
      record,
      requests: record["requests"] as Json[],
      spans: record["stage_spans"] as Json[],
      stages: record["stages"] as Json[],
    };
  }

  /** 段の行ごとに、行の usage（遅着は metered_stage_index、それ以外は stage_index）の和をトークンごとに出す */
  const reconciled = (stages: readonly Json[], requests: readonly Json[]): readonly Record<string, number>[] =>
    stages.map((_stage, index) =>
      Object.fromEntries(
        TOKEN_KEYS.map((key) => [
          key,
          requests.reduce((sum, request) => {
            const late = request["late"] as { readonly usage: Json | null; readonly metered_stage_index: number | null };
            const usage = (late["metered_stage_index"] === index ? late["usage"] : null) ??
              (request["end"] === "timeout" || request["end"] === "deadline" || late["metered_stage_index"] !== null
                ? null
                : request["stage_index"] === index
                  ? (request["usage"] as Json | null)
                  : null);
            return sum + (usage === null ? 0 : (usage[key] as number));
          }, 0),
        ]),
      ),
    );

  it("(2)(5) C1・C2・C3 の行が自分の段の行を指し、行の和が段の行のトークンと一致する。C2 の初回・C3 の各回の span が段の行を指す", async () => {
    const clock = eventClock748();
    const { run, requests, spans, stages } = await run748("simple", [...v12TableCalls(), structured(v11aJudgments())], { clock });
    expect(run.code).toBe(EXIT_OK);
    expect(stages.map((stage) => stage["stage"])).toEqual([
      "vocabulary", "vocabulary", "vocabulary", "mapping", "semantic-check",
    ]);
    // 実試行の行は開始の順で、それぞれ自分の段の行を指す
    expect(requests.map((request) => request["stage_index"])).toEqual([0, 1, 2, 3, 4]);
    expect(requests.map((request) => [request["start_ms"], request["end_ms"]])).toEqual([
      [0, 100], [100, 200], [200, 300], [300, 400], [400, 500],
    ]);
    for (const request of requests) expect(request["end"]).toBe("response");
    // C2 の初回と C3 の 1 回目の span は、それぞれの段の行を指し、その行の時間と同じ
    expect(spans).toEqual([
      { stage: "mapping", round: 1, start_ms: 300, end_ms: 400, stage_indices: [3] },
      { stage: "semantic-check", round: 1, start_ms: 400, end_ms: 500, stage_indices: [4] },
    ]);
    expect(spans.map((span) => (span["end_ms"] as number) - (span["start_ms"] as number))).toEqual([
      stages[3]!["duration_ms"], stages[4]!["duration_ms"],
    ]);
    // (5) 段の行ごとに、行の usage の和が段の行のトークンと一致する（段の行に足していない）
    const sums = reconciled(stages, requests);
    for (const [index, stage] of stages.entries()) {
      for (const key of TOKEN_KEYS) expect(sums[index]![key], `${String(index)}:${key}`).toBe(stage[key]);
    }
    // 漏えい：行と span には固定の値と数だけ（題材の言葉・要件 ID・例外の文が無い）
    const serialized = JSON.stringify({ requests, stage_spans: spans });
    for (const requirement of V11A_BASE_LIST.requirements) {
      expect(serialized).not.toContain(requirement.id);
      expect(serialized).not.toContain(requirement.text);
    }
    expectNoAcceptanceMaterial([serialized]);
  });

  it("(2) C2 の初回と C3 の 2 回の span が別々にあり、C3 の段の行は各回の span を指す", async () => {
    const clock = eventClock748();
    // C3 の 1 回目が R3 を拒否 → C2 の 2 回目 → C3 の 2 回目は受理。C2・C3 は束ごとに記録を読む偽物で、
    // 書き直しの要求（R3 だけ）には R3 の entry だけを返す（一気通貫と同じ読み方）
    const c1 = createCheckedRecordingClient(v12TableCalls().slice(0, 3)).client;
    const mapping = v12TableCalls().at(-1)! as Extract<RecordedCall, { readonly kind: "structured" }>;
    const mappingOutput = mapping.output as { readonly requirements: readonly Record<string, unknown>[] };
    const mappingCalls: RecordedCall[] = [
      mapping,
      structured({ requirements: mappingOutput.requirements.filter((entry) => entry["requirementId"] === "R3") }),
    ];
    const semanticCalls = [
      structured(v11aJudgments({ R3: ["missing-target", "金額が 0 より大きい項目だけ"] })),
      structured(v11aJudgments()),
    ];
    const c2 = bundledC2Client(createCheckedRecordingClient(mappingCalls).client);
    const c3 = bundledC3Client(createCheckedRecordingClient(semanticCalls).client);
    const client: LlmClient = {
      callStructured: <T>(request: LlmStructuredRequest) =>
        request.schemaName === "mapping"
          ? c2.callStructured<T>(request)
          : request.schemaName === "semantic-check"
            ? c3.callStructured<T>(request)
            : c1.callStructured<T>(request),
      callWithTools: (request) => c1.callWithTools(request),
    };
    const { run, record, requests, spans, stages } = await run748("two-rounds", [...v12TableCalls(), ...semanticCalls], { clock, client });
    expect(run.code, JSON.stringify(record["stopped"])).toBe(EXIT_OK);
    expect(stages.map((stage) => stage["stage"]), JSON.stringify(stages.map((stage) => [stage["stage"], stage["status"]]))).toEqual([
      "vocabulary", "vocabulary", "vocabulary", "mapping", "semantic-check", "mapping", "semantic-check",
    ]);
    expect(requests.map((request) => request["stage_index"])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // C2 の初回（回 1）・C3 の回 1・C3 の回 2 が、それぞれ別の span
    expect(spans).toEqual([
      { stage: "mapping", round: 1, start_ms: 300, end_ms: 400, stage_indices: [3] },
      { stage: "semantic-check", round: 1, start_ms: 400, end_ms: 500, stage_indices: [4] },
      { stage: "semantic-check", round: 2, start_ms: 600, end_ms: 700, stage_indices: [6] },
    ]);
    // 2 回の C3 を 1 つにまとめていない（span が 2 つ）
    expect(spans.filter((span) => span["stage"] === "semantic-check").map((span) => span["round"])).toEqual([1, 2]);
    for (const span of spans) {
      const [index] = span["stage_indices"] as readonly number[];
      expect((span["end_ms"] as number) - (span["start_ms"] as number)).toBe(stages[index!]!["duration_ms"]);
    }
  });

  it("(6) 早期停止した走りでも止まるまでの行と span が出て、途中で止まった段の span は終わりが null・到達しなかった段は span を持たない", async () => {
    const clock = eventClock748();
    // C2 が形で 2 回続けて落ちて止まる（C3 に到達しない）
    const calls = [...v12TableCalls().slice(0, 3), structured({ requirements: [] }), structured({ requirements: [] })];
    const { run, requests, spans, stages } = await run748("early-stop", calls, { clock });
    expect(run.code).toBe(EXIT_RUN_FAILED);
    expect(stages.map((stage) => stage["stage"])).toEqual(["vocabulary", "vocabulary", "vocabulary", "mapping"]);
    expect(requests.map((request) => request["stage_index"])).toEqual([0, 1, 2, 3, 3]);
    // 止まった段（C2 の初回）の span はあるが、終わりは null。C3 の span は無い
    expect(spans).toEqual([{ stage: "mapping", round: 1, start_ms: 300, end_ms: null, stage_indices: [3] }]);
  });

  it("(1) 範囲に T2 を含む走りでも T2 の実試行が全部行になり、T2 の行を指す。T2 の span が束の行を指す", async () => {
    const clock = eventClock748();
    const { run, requests, spans, stages } = await run748(
      "t2",
      [...v12TableCalls(), structured(v11aJudgments()), structured(v11aRenamed(v12TestSpec()))],
      { args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], clock },
    );
    expect(run.code).toBe(EXIT_OK);
    const t2Rows = stages.map((stage, index) => ({ stage, index })).filter((entry) => entry.stage["stage"] === "test-spec");
    expect(t2Rows.length).toBeGreaterThan(0);
    // T2 の実試行の行は漏れなく T2 の束の行を指す
    const t2Requests = requests.filter((request) => t2Rows.some((entry) => entry.index === request["stage_index"]));
    expect(t2Requests.length).toBe(t2Rows.reduce((sum, entry) => sum + (entry.stage["attempts"]["started"] as number), 0));
    expect(t2Requests.length).toBeGreaterThan(0);
    const t2Span = spans.find((span) => span["stage"] === "test-spec");
    expect(t2Span).toBeDefined();
    expect(t2Span!["stage_indices"]).toEqual(t2Rows.map((entry) => entry.index));
    expect(t2Span!["end_ms"]).not.toBeNull();
  });

  it("(3) T2 全体の span は、束の準備・合併・内容の検査に足した時間を含み、行の和・最長の束・行の外縁のどれとも違う", async () => {
    const clock = eventClock748();
    // T2 の外側（束の準備と、合併・内容の検査）に、出来事で進める偽物の時計で時間を足す
    const original = testSpecModule.runTestSpec;
    vi.spyOn(testSpecModule, "runTestSpec").mockImplementation(async (input) => {
      clock.advance(500);
      const value = await original(input);
      clock.advance(700);
      return value;
    });
    try {
      const { run, requests, spans, stages } = await run748(
        "t2-span",
        [...v12TableCalls(), structured(v11aJudgments()), structured(v11aRenamed(v12TestSpec()))],
        { args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], clock },
      );
      expect(run.code).toBe(EXIT_OK);
      const t2Rows = stages.map((stage, index) => ({ stage, index })).filter((entry) => entry.stage["stage"] === "test-spec");
      const t2Span = spans.find((span) => span["stage"] === "test-spec")!;
      const spanMs = (t2Span["end_ms"] as number) - (t2Span["start_ms"] as number);
      const rowStarts = t2Rows.map((entry) => requests.filter((request) => request["stage_index"] === entry.index).map((request) => request["start_ms"] as number)).flat();
      const rowEnds = t2Rows.map((entry) => requests.filter((request) => request["stage_index"] === entry.index).map((request) => request["end_ms"] as number)).flat();
      const rowSum = rowEnds.reduce((sum, end, index) => sum + (end - (rowStarts[index] ?? end)), 0);
      const longest = Math.max(...rowEnds.map((end, index) => end - (rowStarts[index] ?? end)));
      const outer = Math.max(...rowEnds) - Math.min(...rowStarts);
      expect(spanMs).toBe(1_300);
      expect(spanMs).not.toBe(rowSum);
      expect(spanMs).not.toBe(longest);
      expect(spanMs).not.toBe(outer);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// ── 旗 v12.ids の段の走り：要件 12 件・束 3 つ（Issue #748 の窓口の判断）────────────────────────
//
// 完了条件 (1)(2)(3)(5) を、cli.test の中で組んだ要件 12 件の入力（11〜15 件）で確かめる。C2・C3・T2 は
// 束 3 つになる。fixture のファイルは足さず、schema 別に応答を配る偽物の口と、client・judge の差し替え口、
// 出来事で進める偽物の時計を使う。CLI が書いた stage-run.json を独立に組んだ期待と照らす。
describe("旗 v12.ids の段の走り：要件 12 件・束 3 つ（Issue #748）", () => {
  type Json = Record<string, any>;
  const TOKEN_KEYS = ["input_tokens", "cached_input_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens"] as const;
  const NORMAL_USAGE: LlmUsage = { inputTokens: 2, cachedInputTokens: 1, cacheWriteTokens: 1, outputTokens: 3, reasoningTokens: 1 };
  const LATE_USAGE: LlmUsage = { inputTokens: 11, cachedInputTokens: 3, cacheWriteTokens: 2, outputTokens: 7, reasoningTokens: 1 };

  /** 要件 12 件（基本の R1〜R4 と、抽象的な文の R6〜R13。R5 は書けないので使わない） */
  const ADDED: readonly (readonly [string, string])[] = [
    ["R6", "項目の題名は、前後の空白を除いて保存される。"],
    ["R7", "項目の日付は、登録した日より後でもよい。"],
    ["R8", "項目の担当者は、別の担当者に付け替えられる。"],
    ["R9", "項目の区分は、二つの値のどちらかである。"],
    ["R10", "項目の金額は、小数を受け付けない。"],
    ["R11", "まとめの画面は、件数を数で見せる。"],
    ["R12", "一覧の画面は、題名を文字で見せる。"],
    ["R13", "項目の題名は、重複しても登録できる。"],
  ];
  const requirementOf = (id: string, text: string): Requirement => ({
    id,
    text,
    quote: text,
    position: { start: 0, end: text.length },
  });
  const LARGE_REQUIREMENTS: readonly Requirement[] = [
    ...V11A_BASE_LIST.requirements.map((requirement) => requirementOf(requirement.id, requirement.text)),
    ...ADDED.map(([id, text]) => requirementOf(id, text)),
  ];
  const LARGE_LIST: RequirementList = { requirements: LARGE_REQUIREMENTS, decisions: [], unresolved: [] };
  const LARGE_IDS = LARGE_REQUIREMENTS.map((requirement) => requirement.id);
  const LARGE_SOURCE = LARGE_REQUIREMENTS.map((requirement) => requirement.text).join("");
  const stated = (id: string) => ({ id, basis: "stated" as const, reason: null });
  /** 基本の表（行は変えない）に、足した要件の所属・fixed-test・ruled を足した表 */
  const LARGE_TABLE: NameTable = {
    rows: V11A_TABLE.rows,
    ownership: [...V11A_TABLE.ownership, ...ADDED.map(([id]) => ({ requirementId: id, roles: [stated("f.item.amount")] }))],
    verification: [...V11A_TABLE.verification, ...ADDED.map(([id]) => ({ requirementId: id, kind: "fixed-test" as const }))],
    classification: [...V11A_TABLE.classification, ...ADDED.map(([id]) => ({ requirementId: id, nature: "ruled" as const }))],
  };
  const LARGE_TABLE_IDS = withCodeIds(withAggregates(LARGE_TABLE));
  const LARGE_RENAME = codeIdRenameOf(LARGE_TABLE);
  const largeRenamed = <T,>(value: T): T => renameIds(value, LARGE_RENAME);

  function largePlanBody(): ConfirmedPlan {
    return {
      schema_version: PLAN_SPEC_SCHEMA_VERSION,
      plan_id: "plan-748-large",
      revision: 1,
      vocabulary_version: "v1",
      inputs: [{ id: "in-1", kind: "source", text: LARGE_SOURCE }],
      requirements: LARGE_REQUIREMENTS.map((requirement) => ({
        id: requirement.id,
        text: requirement.text,
        kind: "constraining" as const,
        origin: { input_id: "in-1", quote: requirement.quote },
        parts: [{ id: `${requirement.id}-p1`, text: requirement.text, disposition: "met" as const }],
      })),
      open_issues: [],
      decisions: [],
      accepted_unwritable: [],
      confirmation: { sha256: "0".repeat(64), confirmed_at: "2026-09-16T12:00:00+09:00", confirmed_by: "tester" },
    };
  }
  async function largeEnvelope(extraText = ""): Promise<Record<string, unknown>> {
    const plan = largePlanBody();
    const source = `${LARGE_SOURCE}${extraText}`;
    const withSource: ConfirmedPlan = {
      ...plan,
      inputs: plan.inputs.map((input) => ("text" in input ? { ...input, text: `${input.text}${extraText}` } : input)),
    };
    const confirmed: ConfirmedPlan = { ...withSource, confirmation: { ...withSource.confirmation, sha256: await planDigest(withSource) } };
    return {
      schema_version: PLAN_ONLY_RESULT_SCHEMA,
      outcome: "confirmed",
      plan: confirmed,
      plan_sha256: await planDigest(confirmed),
      source_sha256: await sha256Hex(source),
      conditions: null,
      stop: null,
    };
  }

  const LARGE_TABLE_RESPONSES = idsResponsesOf(LARGE_LIST, LARGE_TABLE_IDS, ledgerModule.PROPERTY_LEDGER_VIEW_IDS);
  const LARGE_C1: readonly RecordedCall[] = [
    structured(LARGE_TABLE_RESPONSES.entities),
    structured(LARGE_TABLE_RESPONSES.fields),
    structured(LARGE_TABLE_RESPONSES.behaviors),
  ];
  const LARGE_MAPPING: RecordedCall = structured(LARGE_TABLE_RESPONSES.mapping);
  /** C2 の 2 回目（中身のやり直し）の応答（拒否の R3 だけ） */
  const LARGE_MAPPING_R3: RecordedCall = structured({
    requirements: (LARGE_TABLE_RESPONSES.mapping["requirements"] as readonly Json[]).filter((entry) => entry["requirementId"] === "R3"),
  });
  const LARGE_JUDGMENTS = structured({ judgments: LARGE_IDS.map((requirementId) => ({ requirementId, verdict: "accept", kind: null, quote: null })) });
  const LARGE_JUDGMENTS_REJECT_R3 = structured({
    judgments: LARGE_IDS.map((requirementId) =>
      requirementId === "R3"
        ? { requirementId, verdict: "reject", kind: "missing-target", quote: "金額が 0 より大きい項目だけを締められる。" }
        : { requirementId, verdict: "accept", kind: null, quote: null },
    ),
  });
  /** C3・B3' の応答（`rejects` の要件だけ拒否） */
  const largeJudgments = (rejects: Readonly<Record<string, readonly [string, string]>> = {}): Record<string, unknown> => ({
    judgments: LARGE_IDS.map((requirementId) => {
      const found = rejects[requirementId];
      return found === undefined
        ? { requirementId, verdict: "accept", kind: null, quote: null }
        : { requirementId, verdict: "reject", kind: found[0], quote: found[1] };
    }),
  });

  /** 足した要件の固定した試験（f.item.amount の validate。R1 の試験と同じ値） */
  const addedTests = ADDED.flatMap(([requirementId]) =>
    V11A_KINDS.map((kind) =>
      v11aTest({
        id: `${requirementId.toLowerCase()}-${kind}`,
        requirementId,
        targetKind: "field",
        roleId: "f.item.amount",
        kind,
        operation: "validate",
        observes: "validation",
        input: { "f.item.amount": kind === "abnormal" ? -1 : kind === "boundary" ? 1 : 5 },
        expected: kind === "abnormal" ? { kind: "error", value: null, code: "E_INVALID" } : okValue("true"),
      }),
    ),
  );
  /** 旗 v12.ids の T2 の応答（全要件。R2 は構造なので書かない） */
  const LARGE_T2_OUTPUT = (() => {
    const base = v11aTestSpec() as {
      readonly classifications: readonly { readonly requirementId: string }[];
      readonly tests: readonly { readonly target: { readonly requirementId: string } }[];
    };
    return largeRenamed(
      casesResponseOf({
        classifications: [
          ...base.classifications.filter((entry) => entry.requirementId !== "R2"),
          ...ADDED.map(([requirementId]) => ({ requirementId, nature: "ruled" })),
        ],
        tests: [...base.tests.filter((test) => test.target.requirementId !== "R2"), ...addedTests],
      }),
    );
  })();
  const LARGE_YAML = V11A_YAML;

  /** 判定の偽物（足した所属の組にも必要の値 0.9。raw とコードの形の ID の両方） */
  function largeJudge() {
    const answers: Record<string, JudgeAnswer> = {};
    for (const entry of LARGE_TABLE.ownership) {
      for (const role of entry.roles) {
        answers[`need:${entry.requirementId}:${role.id}`] = { kind: "noul", noul: 0.9 };
        answers[`need:${entry.requirementId}:${LARGE_RENAME.get(role.id) ?? role.id}`] = { kind: "noul", noul: 0.9 };
      }
    }
    return createFakeJudge(answers);
  }

  /** 出来事で進める偽物の時計（要求ごとに進む。既定は 100 ミリ秒） */
  function largeClock(step = 100) {
    let now = 0;
    return { now: () => now, onRequest: (): void => void (now += step), advance: (ms: number): void => void (now += ms) };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  /** 束の口の応答を保留し、試験の出来事で 1 つずつ完了させる（Issue #748 のレビュー R4） */
  function held(inner: LlmClient) {
    const waiters: { readonly count: number; readonly resolve: () => void }[] = [];
    const pending: {
      readonly request: LlmStructuredRequest;
      readonly response: Promise<LlmStructuredResponse<unknown>>;
      readonly processed: Promise<void>;
      readonly resolve: (response: LlmStructuredResponse<unknown>) => void;
    }[] = [];
    const notify = (): void => {
      const ready = waiters.filter((waiter) => pending.length >= waiter.count);
      for (const waiter of ready) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    };
    const client: LlmClient = {
      callStructured: <T>(request: LlmStructuredRequest) => {
        const response = inner.callStructured<unknown>(request);
        let resolveOuter!: (value: LlmStructuredResponse<unknown>) => void;
        const wrapper = new Promise<LlmStructuredResponse<T>>((resolve) => {
          resolveOuter = (value) => resolve(value as LlmStructuredResponse<T>);
        });
        // 応答が CLI に届き、その microtask の処理が終わったあとの約束（時刻の読み取りを出来事で待つ）。
        // 応答から終わりの時刻の読み取りまでに I/O もタイマーも無い（call.ts:903-906 の `.then` が
        // 同期的に `observation.settle` を呼び、record.ts:702 で `#now()` を読む）。
        const processed = new Promise<void>((done) => {
          void wrapper.then(() => {
            setImmediate(done);
          });
        });
        pending.push({ request, response, processed, resolve: resolveOuter });
        // 要求を受けた**その時点**で待っている約束を解く（巡の数で諦めない。PR #755 の CI の落ち）
        notify();
        return wrapper;
      },
      callWithTools: (request) => inner.callWithTools(request),
    };
    return {
      client,
      pending,
      /** 保留が `count` 件そろうまで待つ（ファイルの読み書きの速さに依らない） */
      whenPending: (count: number): Promise<void> => {
        if (pending.length >= count) return Promise.resolve();
        return new Promise<void>((resolve) => {
          waiters.push({ count, resolve });
        });
      },
      release: async (index: number): Promise<void> => {
        const entry = pending[index];
        if (entry === undefined) throw new Error("前提が壊れた：保留した束が無い");
        entry.resolve(await entry.response);
        await entry.processed;
      },
    };
  }

  /** T2 の応答を、束の要件だけに絞る（分類と場合の両方） */
  function t2Response(ids: readonly string[], usage: LlmUsage | undefined): LlmStructuredResponse<unknown> {
    const output = LARGE_T2_OUTPUT as { readonly classifications: readonly Json[]; readonly cases: readonly Json[] };
    return {
      output: {
        ...output,
        classifications: output.classifications.filter((entry) => ids.includes(entry["requirementId"] as string)),
        cases: output.cases.filter((entry) => ids.includes(entry["requirementId"] as string)),
      },
      usage,
    };
  }

  /** 要件 ID から T2 の束の番号（先頭の要件 ID で見分ける。束は 5 件ずつ） */
  const bundleOf = (ids: readonly string[]): number => Math.floor(LARGE_IDS.indexOf(ids[0] ?? "") / 5);

  /**
   * T2 の偽物の口。`ordered` は最初の実試行を保留して試験が逆の順に完了させ、`immediate` はすぐ返し、
   * `timeout` は最初の実試行を保留したまま打ち切らせ、遅着を試験の出来事で返す。
   */
  function makeT2(mode: "ordered" | "immediate" | "timeout", lateUsage?: LlmUsage) {
    const first = new Map<number, { readonly pending: ReturnType<typeof deferred<LlmStructuredResponse<unknown>>>; readonly processed: Promise<void> }>();
    const idsOf = new Map<number, readonly string[]>();
    const calls = new Map<number, number>();
    const started = new Set<number>();
    let allStartedResolve!: () => void;
    const allStarted = new Promise<void>((done) => {
      allStartedResolve = done;
    });
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        const ids = requestListedIds(request);
        const bundle = bundleOf(ids);
        idsOf.set(bundle, ids);
        const count = calls.get(bundle) ?? 0;
        calls.set(bundle, count + 1);
        if (count === 0) {
          started.add(bundle);
          if (started.size === 3) allStartedResolve();
          if (mode === "immediate") return t2Response(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
          const pending = deferred<LlmStructuredResponse<unknown>>();
          // 応答が CLI に届き、その microtask の処理が終わったあとの約束（時刻の読み取りを出来事で待つ）。
          // 応答から終わりの時刻の読み取りまでに I/O もタイマーも無い（call.ts:903-906 の `.then` が
          // 同期的に `observation.settle` を呼び、record.ts:702 で `#now()` を読む）。
          const processed = new Promise<void>((done) => {
            void pending.promise.then(() => {
              setImmediate(done);
            });
          });
          first.set(bundle, { pending, processed });
          return pending.promise as Promise<LlmStructuredResponse<T>>;
        }
        // 打ち切ったあとの再試行のときに、束 0 の遅着を返す（束の確定の前）
        if (mode === "timeout" && bundle === 0) first.get(0)?.pending.resolve(t2Response(idsOf.get(0) ?? [], lateUsage));
        return t2Response(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
      },
      callWithTools: async () => {
        throw new Error("T2 の試験で道具は呼ばない");
      },
    };
    return {
      client,
      allStarted,
      /** 最初の実試行を、その束の応答で完了させる（`ordered`）。CLI の処理が終わるまで待つ */
      resolve: async (bundle: number): Promise<void> => {
        const ids = idsOf.get(bundle) ?? [];
        const entry = first.get(bundle);
        if (entry === undefined) throw new Error("前提が壊れた：保留した束が無い");
        entry.pending.resolve(t2Response(ids, NORMAL_USAGE));
        await entry.processed;
      },
      /** 打ち切った最初の実試行に、遅着の応答を返す（`timeout`） */
      resolveLate: (bundle: number): void => {
        const ids = idsOf.get(bundle) ?? [];
        first.get(bundle)?.pending.resolve(t2Response(ids, lateUsage));
      },
    };
  }

  /** 束の C2 の応答を、その束の要件の entry だけに絞る */
  function mappingFor(ids: readonly string[], usage: LlmUsage | undefined): LlmStructuredResponse<unknown> {
    const full = LARGE_TABLE_RESPONSES.mapping as { readonly requirements: readonly Json[] };
    return {
      output: { requirements: full.requirements.filter((entry) => ids.includes(entry["requirementId"] as string)) },
      usage,
    };
  }

  /** 通常の段（C2）の親の口。最初の実試行を保留し、timeout のあとの再試行で通す（レビュー R6） */
  function makeParentTimeout(lateUsage: LlmUsage | undefined) {
    const first = new Map<number, ReturnType<typeof deferred<LlmStructuredResponse<unknown>>>>();
    const idsOf = new Map<number, readonly string[]>();
    const calls = new Map<number, number>();
    const started = new Set<number>();
    let allStartedResolve!: () => void;
    const allStarted = new Promise<void>((done) => {
      allStartedResolve = done;
    });
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        const ids = requestListedIds(request);
        const bundle = bundleOf(ids);
        idsOf.set(bundle, ids);
        const count = calls.get(bundle) ?? 0;
        calls.set(bundle, count + 1);
        if (count === 0) {
          started.add(bundle);
          if (started.size === 3) allStartedResolve();
          const pending = deferred<LlmStructuredResponse<unknown>>();
          first.set(bundle, pending);
          return pending.promise as Promise<LlmStructuredResponse<T>>;
        }
        // 束 0 の遅着は、再試行のときに返す（段の確定の前）
        if (bundle === 0) first.get(0)?.resolve(mappingFor(idsOf.get(0) ?? [], lateUsage));
        return mappingFor(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
      },
      callWithTools: async () => {
        throw new Error("C2 の試験で道具は呼ばない");
      },
    };
    return {
      client,
      allStarted,
      resolveLate: (bundle: number): void => {
        first.get(bundle)?.resolve(mappingFor(idsOf.get(bundle) ?? [], lateUsage));
      },
    };
  }

  const TOKENS_OF = (usage: LlmUsage): Record<string, number> => ({
    input_tokens: usage.inputTokens,
    cached_input_tokens: usage.cachedInputTokens,
    cache_write_tokens: usage.cacheWriteTokens ?? 0,
    output_tokens: usage.outputTokens,
    reasoning_tokens: usage.reasoningTokens,
  });
  const addTokens = (base: Record<string, number>, extra: Record<string, number> | null): Record<string, number> =>
    Object.fromEntries(TOKEN_KEYS.map((key) => [key, (base[key] ?? 0) + (extra?.[key] ?? 0)]));
  const times = (usage: LlmUsage, count: number): Record<string, number> =>
    Object.fromEntries(TOKEN_KEYS.map((key) => [key, TOKENS_OF(usage)[key]! * count]));
  function routedClient(input: {
    readonly t2: LlmClient;
    readonly c2: readonly RecordedCall[];
    readonly c3: readonly RecordedCall[];
    readonly rest: readonly RecordedCall[];
    readonly c2Client?: LlmClient;
    readonly c3Client?: LlmClient;
    readonly restClient?: LlmClient;
    readonly onSemantic?: () => void;
    readonly onWrite?: () => void;
  }): LlmClient {
    const c2 = input.c2Client ?? bundledC2Client(createCheckedRecordingClient(input.c2).client);
    const c3 = input.c3Client ?? bundledC3Client(createCheckedRecordingClient(input.c3).client);
    const rest = input.restClient ?? createCheckedRecordingClient(input.rest).client;
    return {
      callStructured: <T>(request: LlmStructuredRequest) => {
        if (request.schemaName === MAPPING_SCHEMA_NAME) return c2.callStructured<T>(request);
        if (request.schemaName === SEMANTIC_CHECK_SCHEMA_NAME) {
          input.onSemantic?.();
          return c3.callStructured<T>(request);
        }
        if (request.schemaName === TEST_SPEC_SCHEMA_NAME) return input.t2.callStructured<T>(request);
        if (request.schemaName === WRITE_V11A_SCHEMA_NAME) input.onWrite?.();
        return rest.callStructured<T>(request);
      },
      callWithTools: (request) => rest.callWithTools(request),
    };
  }

  async function runLarge(
    name: string,
    options: {
      readonly args: readonly string[];
      readonly client: LlmClient;
      readonly clock?: { readonly now: () => number; readonly onRequest: (schemaName: string) => void };
      readonly judge?: Judge;
      readonly envelope?: Record<string, unknown>;
      readonly source?: string;
    },
  ) {
    const dir = `${directory}/requests-748-large-${name}`;
    const run = await runStageCli({
      dir,
      args: options.args,
      calls: [],
      pipeline: "v1.2",
      envelope: options.envelope ?? (await largeEnvelope()),
      source: options.source ?? LARGE_SOURCE,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      client: options.client,
      judge: options.judge ?? largeJudge(),
    });
    const record = JSON.parse(await fs.readFile(`${dir}/${STAGE_RUN_RECORD_FILE}`, "utf8")) as Json;
    return { run, dir, record, requests: record["requests"] as Json[], spans: record["stage_spans"] as Json[], stages: record["stages"] as Json[] };
  }

  /** 段の行ごとに、行の usage の和（遅着は metered_stage_index、それ以外は stage_index） */
  const reconciled = (stages: readonly Json[], requests: readonly Json[]): readonly Record<string, number>[] =>
    stages.map((_stage, index) =>
      Object.fromEntries(
        TOKEN_KEYS.map((key) => [
          key,
          requests.reduce((sum, request) => {
            const late = request["late"] as { readonly usage: Json | null; readonly metered_stage_index: number | null };
            const usage = (late["metered_stage_index"] === index ? late["usage"] : null) ??
              (request["end"] === "timeout" || request["end"] === "deadline" || late["metered_stage_index"] !== null
                ? null
                : request["stage_index"] === index
                  ? (request["usage"] as Json | null)
                  : null);
            return sum + (usage === null ? 0 : (usage[key] as number));
          }, 0),
        ]),
      ),
    );
  /** 段の行ごとに、usage の無い応答（遅着は metered_stage_index）の数 */
  const missingReconciled = (stages: readonly Json[], requests: readonly Json[]): readonly number[] =>
    stages.map((_stage, index) =>
      requests.reduce((sum, request) => {
        const late = request["late"] as { readonly usage: Json | null; readonly metered_stage_index: number | null };
        if (late["metered_stage_index"] === index) return sum + (late["usage"] === null ? 1 : 0);
        if (request["end"] === "timeout" || request["end"] === "deadline" || late["metered_stage_index"] !== null) return sum;
        if (request["stage_index"] !== index) return sum;
        if (request["end"] !== "response" && request["end"] !== "incomplete") return sum;
        return sum + (request["usage"] === null ? 1 : 0);
      }, 0),
    );

  /** 行の終わり方の全部（0 の種類も残す） */
  const END_KINDS = ["response", "incomplete", "error", "timeout", "deadline"] as const;
  const endsTable = (overrides: Partial<Record<(typeof END_KINDS)[number], number>> = {}): Record<string, number> =>
    Object.fromEntries(END_KINDS.map((kind) => [kind, overrides[kind] ?? 0]));
  const endsOf = (requests: readonly Json[], stageIndex: number): Record<string, number> =>
    Object.fromEntries(END_KINDS.map((kind) => [kind, requests.filter((request) => request["stage_index"] === stageIndex && request["end"] === kind).length]));
  /** 段の attempts の全部（0 の欄も残す） */
  const attemptsOf = (overrides: Record<string, unknown> = {}, notStarted: Record<string, number> = {}): Record<string, unknown> => ({
    started: 0,
    responded: 0,
    errors: 0,
    cancelled_deadline: 0,
    cancelled_timeout: 0,
    ...overrides,
    not_started: { deadline: 0, budget: 0, limit: 0, timeout: 0, ...notStarted },
  });
  /** 5 種のトークンの全部（usage を省けば 0 の種類も残す） */
  const tokensOfUsage = (usage?: LlmUsage): Record<string, number> =>
    Object.fromEntries(TOKEN_KEYS.map((key) => [key, usage === undefined ? 0 : TOKENS_OF(usage)[key]!]));
  /** 段の行を、台本から独立に組んだ行数・終わり方・attempts・トークン・missing の表と照らす */
  const expectStageTable = (
    run: { readonly requests: readonly Json[]; readonly stages: readonly Json[] },
    index: number,
    attempts: Record<string, unknown>,
    ends: Record<string, number>,
    tokens: Record<string, number>,
    missing: number,
  ): void => {
    const rows = run.requests.filter((request) => request["stage_index"] === index);
    expect(rows, `stage ${index} の行数`).toHaveLength(attempts["started"] as number);
    expect(endsOf(run.requests, index), `stage ${index} の終わり方`).toEqual(ends);
    expect(run.stages[index]!["attempts"], `stage ${index} の attempts`).toEqual(attempts);
    for (const key of TOKEN_KEYS) expect(run.stages[index]![key], `stage ${index}:${key}`).toBe(tokens[key]);
    expect(run.stages[index]!["missing_usage_calls"], `stage ${index} の missing`).toBe(missing);
  };

  it("(1) 要件 12 件で T2 が束 3 つになり、逆の順に完了しても各行が自分の束の段の行を指す", async () => {
    const clock = largeClock();
    const t2 = makeT2("ordered");
    const client = routedClient({ t2: t2.client, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] });
    const runPromise = runLarge("ordered", {
      args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"],
      clock,
      client,
    });
    // T2 の束 3 つが同時に始まるのを待ち、束 2 → 1 → 0 の順に完了させる（逆の順）
    await t2.allStarted;
    clock.advance(10);
    await t2.resolve(2);
    clock.advance(10);
    await t2.resolve(1);
    clock.advance(10);
    t2.resolve(0);
    const { run, record, requests, spans, stages } = await runPromise;
    expect(run.code, JSON.stringify(record["stopped"])).toBe(EXIT_OK);
    expect(stages.map((stage) => stage["stage"])).toEqual([
      "vocabulary", "vocabulary", "vocabulary", "mapping", "semantic-check", "test-spec", "test-spec", "test-spec",
    ]);
    // (1) T2 の実試行の行は漏れなく、自分の束の段の行を指す（開始の順は 0・1・2 の束）
    expect(requests.map((request) => request["stage_index"])).toEqual([0, 1, 2, 3, 3, 3, 4, 4, 4, 5, 6, 7]);
    const t2Requests = requests.filter((request) => (request["stage_index"] as number) >= 5);
    for (const request of t2Requests) expect(request["end"]).toBe("response");
    // 完了は逆の順（束 2 → 1 → 0）。行の位置は束の順のまま
    const ends = t2Requests.map((request) => request["end_ms"] as number);
    expect(ends[2]).toBeLessThan(ends[1]!);
    expect(ends[1]).toBeLessThan(ends[0]!);
    expect(spans.map((span) => [span["stage"], span["round"], span["stage_indices"]])).toEqual([
      ["mapping", 1, [3]],
      ["semantic-check", 1, [4]],
      ["test-spec", null, [5, 6, 7]],
    ]);
    expect(spans[2]!["end_ms"]).not.toBeNull();
    // 束の行ごとの実試行の数は、その行の attempts.started と同じ（漏れなし）
    for (const index of [5, 6, 7]) {
      expect(requests.filter((request) => request["stage_index"] === index)).toHaveLength(stages[index]!["attempts"]["started"]);
    }
    // 漏えい：要件 ID・要件の文・題材の言葉が行と span に無い
    const serialized = JSON.stringify({ requests, stage_spans: spans });
    for (const requirement of LARGE_REQUIREMENTS) {
      expect(serialized).not.toContain(requirement.id);
      expect(serialized).not.toContain(requirement.text);
    }
    expectNoAcceptanceMaterial([serialized]);
  });

  it("(2) 要件 12 件の C3 が束 3 つで 2 回あり、C2 の初回と C3 の各回の複数束を別々の出来事で完了させ、行と span の開始・終わりが固定の期待の表のとおり", async () => {
    const clock = largeClock();
    const t2 = makeT2("immediate");
    const c2 = bundledC2Client(createCheckedRecordingClient([LARGE_MAPPING, LARGE_MAPPING_R3]).client);
    const c3 = bundledC3Client(createCheckedRecordingClient([LARGE_JUDGMENTS_REJECT_R3, LARGE_JUDGMENTS]).client);
    const heldC2 = held(c2);
    const heldC3 = held(c3);
    const client = routedClient({
      t2: t2.client,
      c2: [],
      c3: [],
      rest: [...LARGE_C1],
      c2Client: heldC2.client,
      c3Client: heldC3.client,
    });
    const runPromise = runLarge("two-rounds", {
      args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check"],
      clock,
      client,
    });
    // C2 の初回（束 3 つ）を、束 2 → 0 → 1 の順に完了させる（「別々の出来事で完了させる」）
    await heldC2.whenPending(3);
    clock.advance(10);
    await heldC2.release(2);
    clock.advance(10);
    await heldC2.release(0);
    clock.advance(10);
    await heldC2.release(1);
    // C3 の 1 回目（束 3 つ）を、束 0 → 2 → 1 の順に完了させる
    await heldC3.whenPending(3);
    clock.advance(10);
    await heldC3.release(0);
    clock.advance(10);
    await heldC3.release(2);
    clock.advance(10);
    await heldC3.release(1);
    // C2 の 2 回目（R3 だけの書き直し。1 束）
    await heldC2.whenPending(4);
    clock.advance(10);
    await heldC2.release(3);
    // C3 の 2 回目は再点検の部分（書き直した R3 の 1 束）だけ（Issue #805）
    await heldC3.whenPending(4);
    clock.advance(10);
    await heldC3.release(3);
    const { run, record, requests, spans, stages } = await runPromise;
    expect(run.code, JSON.stringify(record["stopped"])).toBe(EXIT_OK);
    expect(stages.map((stage) => stage["stage"])).toEqual([
      "vocabulary", "vocabulary", "vocabulary", "mapping", "semantic-check", "mapping", "semantic-check",
    ]);
    // 各要求の行（段の行・開始・終わり）を、出来事の順から独立に組んだ期待と照らす
    expect(requests.map((request) => [request["stage_index"], request["start_ms"], request["end_ms"]])).toEqual([
      [0, 0, 100],
      [1, 100, 200],
      [2, 200, 300],
      // C2 の初回：3 束が 300/400/500 に始まり、束 2 → 0 → 1 の出来事の順（610/620/630）で終わる
      [3, 300, 620],
      [3, 400, 630],
      [3, 500, 610],
      // C3 の 1 回目：3 束が 630/730/830 に始まり、束 0 → 2 → 1 の順（940/950/960）で終わる
      [4, 630, 940],
      [4, 730, 960],
      [4, 830, 950],
      // C2 の 2 回目（R3 だけ）
      [5, 960, 1_070],
      // C3 の 2 回目：再点検の部分の 1 束が 1_070 に始まり 1_180 に終わる（Issue #805）
      [6, 1_070, 1_180],
    ]);
    expect(spans).toEqual([
      // C2 の初回の span は、いちばん遅い束（束 1）の終わりまで
      { stage: "mapping", round: 1, start_ms: 300, end_ms: 630, stage_indices: [3] },
      // C3 の 1 回目の span は、いちばん遅い束（束 1）の終わりまで
      { stage: "semantic-check", round: 1, start_ms: 630, end_ms: 960, stage_indices: [4] },
      { stage: "semantic-check", round: 2, start_ms: 1_070, end_ms: 1_180, stage_indices: [6] },
    ]);
    expect(spans.filter((span) => span["stage"] === "semantic-check").map((span) => span["round"])).toEqual([1, 2]);
    // 段の時間（= span の時間）は、行の時間の和とは違う（束が複数の回）。1 束の回（再点検の部分）は行の和と同じ
    for (const span of spans.filter((entry) => entry["stage"] === "semantic-check")) {
      const [index] = span["stage_indices"] as readonly number[];
      const rows = requests.filter((request) => request["stage_index"] === index);
      const sum = rows.reduce((total, request) => total + ((request["end_ms"] as number) - (request["start_ms"] as number)), 0);
      const spanMs = (span["end_ms"] as number) - (span["start_ms"] as number);
      expect(spanMs).toBe(stages[index!]!["duration_ms"]);
      if (rows.length > 1) expect(spanMs).not.toBe(sum);
      else expect(spanMs).toBe(sum);
      const slowest = Math.max(...rows.map((request) => request["end_ms"] as number));
      expect(span["end_ms"]).toBe(slowest);
    }
  });

  it("(3) 要件 12 件の T2（束 3 つ）の span が、準備・合併・検査に足した時間を含み、行の和・最長の束・外縁のどれとも違う", async () => {
    const clock = largeClock();
    const original = testSpecModule.runTestSpec;
    vi.spyOn(testSpecModule, "runTestSpec").mockImplementation(async (input) => {
      clock.advance(500);
      const value = await original(input);
      clock.advance(700);
      return value;
    });
    try {
      const t2 = makeT2("immediate");
      const client = routedClient({ t2: t2.client, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] });
      const { run, requests, spans, stages } = await runLarge("t2-span", {
        args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"],
        clock,
        client,
      });
      expect(run.code).toBe(EXIT_OK);
      const t2Rows = stages.map((stage, index) => ({ stage, index })).filter((entry) => entry.stage["stage"] === "test-spec");
      expect(t2Rows).toHaveLength(3);
      const t2Span = spans.find((span) => span["stage"] === "test-spec")!;
      expect(t2Span["stage_indices"]).toEqual([5, 6, 7]);
      const spansMs = (t2Span["end_ms"] as number) - (t2Span["start_ms"] as number);
      const rowTimes = t2Rows.map((entry) =>
        requests
          .filter((request) => request["stage_index"] === entry.index)
          .map((request) => [request["start_ms"] as number, request["end_ms"] as number] as const),
      );
      const rowSum = rowTimes.flat().reduce((sum, [start, end]) => sum + (end - start), 0);
      const longest = Math.max(...rowTimes.flat().map(([start, end]) => end - start));
      const outer = Math.max(...rowTimes.flat().map(([, end]) => end)) - Math.min(...rowTimes.flat().map(([start]) => start));
      expect(spansMs).toBe(1_500);
      expect(spansMs).not.toBe(rowSum);
      expect(spansMs).not.toBe(longest);
      expect(spansMs).not.toBe(outer);
    } finally {
      vi.restoreAllMocks();
    }
  });

  /**
   * R2（独立レビュー）：初期化（門・判定の口）に時間がかかっても、既存の `duration_secs` の基準は
   * 4a80f4b の位置（初期化の後）のままで、観測器だけが基準を後から受け取る。
   */
  it("R2 初期化に 5000ms かかっても既存の duration_secs はそれを含まず、実試行の行と span だけがその基準から測る", async () => {
    const clock = largeClock();
    const original = callModule.createCallGate;
    vi.spyOn(callModule, "createCallGate").mockImplementation((options) => {
      // 門の初期化で時計が 5000ms 進む（4a80f4b の基準の位置より前）
      clock.advance(5_000);
      return original(options);
    });
    try {
      const t2 = makeT2("immediate");
      const client = routedClient({ t2: t2.client, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] });
      const { run, record, requests, spans } = await runLarge("r2-init", {
        args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"],
        clock,
        client,
      });
      expect(run.code).toBe(EXIT_OK);
      // 12 要求 × 100ms。初期化の 5000ms は既存の duration_secs に入らない
      expect(requests[0]!["start_ms"]).toBe(0);
      expect(record["duration_secs"]).toBe(1.2);
      expect((record["stages"] as Json[])[0]!["duration_ms"]).toBe(100);
      // 観測器の span も、初期化の後の基準を 0 とする
      expect(spans[0]!["start_ms"]).toBe(300);
    } finally {
      vi.restoreAllMocks();
    }
  });

  /**
   * R6（独立レビュー）：前の段（C2）で実際に打ち切った同じ試行を、通常の段の 3 つの条件
   * （段の確定の前・次の段の実行中・段と段の間）で遅着させる。usage あり・なしの 2 回。
   */
  for (const [label, lateUsage] of [
    ["usage", LATE_USAGE],
    ["missing", undefined],
  ] as const) {
    it(`R6 通常の段（C2）で打ち切った同じ試行の遅着（${label}）が、確定の前は自分の段・次の段の中はその段・段の間は null に数えられ、全トークンと missing が台本の表のとおり`, async () => {
      vi.useFakeTimers();
      const original = mappingModule.runMapping;
      let mappingReturned = false;
      vi.spyOn(mappingModule, "runMapping").mockImplementation(async (input) => {
        const value = await original(input);
        mappingReturned = true;
        return value;
      });
      try {
        const base = largeClock();
        const parent = makeParentTimeout(lateUsage);
        const clock = {
          now: (): number => {
            // C2 の `runMapping` が返った直後（段を積む前、C3 を始める前）に、束 1 の遅着を返す
            if (mappingReturned) {
              mappingReturned = false;
              parent.resolveLate(1);
            }
            return base.now();
          },
          onRequest: base.onRequest,
        };
        const c3 = bundledC3Client(createCheckedRecordingClient([LARGE_JUDGMENTS]).client);
        const client = routedClient({
          t2: makeT2("immediate").client,
          c2: [],
          c3: [],
          rest: [...LARGE_C1],
          c2Client: parent.client,
          c3Client: c3,
          onSemantic: () => parent.resolveLate(2),
        });
        const runPromise = runLarge(`r6-${label}`, {
          args: ["--stage-start", "vocabulary", "--stage-end", "semantic-check", "--timeout", "0.001"],
          clock,
          client,
        });
        await parent.allStarted;
        // callTimeout 60ms で C2 の 3 束の最初の実試行を打ち切る
        await vi.advanceTimersByTimeAsync(60);
        const { run, record, requests, stages } = await runPromise;
        expect(run.code, JSON.stringify(record["stopped"])).toBe(EXIT_OK);
        expect(stages.map((stage) => stage["stage"])).toEqual(["vocabulary", "vocabulary", "vocabulary", "mapping", "semantic-check"]);
        const cut = requests.filter((request) => request["end"] === "timeout");
        expect(cut).toHaveLength(3);
        expect(cut.map((request) => request["stage_index"])).toEqual([3, 3, 3]);
        expect(cut.map((request) => request["late"]["metered_stage_index"])).toEqual([3, null, 4]);
        // 段ごとの全トークンと missing を、台本（応答の usage）から独立に組んだ表と照らす
        const lateTokens = lateUsage === undefined ? null : TOKENS_OF(lateUsage);
        const expected = [
          TOKENS_OF(RECORDED_USAGE),
          TOKENS_OF(RECORDED_USAGE),
          TOKENS_OF(RECORDED_USAGE),
          addTokens(times(NORMAL_USAGE, 3), lateTokens),
          addTokens(times(RECORDED_USAGE, 3), lateTokens),
        ];
        const expectedMissing = [0, 0, 0, lateUsage === undefined ? 1 : 0, lateUsage === undefined ? 1 : 0];
        for (const [index, row] of stages.entries()) {
          for (const key of TOKEN_KEYS) expect(row[key], `${String(index)}:${key}`).toBe(expected[index]![key]);
          expect(row["missing_usage_calls"], `${String(index)}:missing`).toBe(expectedMissing[index]);
        }
        // 実試行の行の数は、段の行の開始の数と一致する
        expect(requests.filter((request) => request["stage_index"] === 3)).toHaveLength(stages[3]!["attempts"]["started"]);
        expect(requests.filter((request) => request["stage_index"] === 4)).toHaveLength(stages[4]!["attempts"]["started"]);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });
  }

  /** C1 の口の台本（呼ばれた順に 1 つずつ返す・投げる） */
  function c1Client(
    script: readonly (() => Promise<LlmStructuredResponse<unknown>>)[],
    onCall?: () => void,
  ): LlmClient {
    let index = 0;
    return {
      callStructured: async <T>() => {
        onCall?.();
        const call = script[index];
        index += 1;
        if (call === undefined) throw new Error("前提が壊れた：C1 の台本が尽きた");
        return (await call()) as LlmStructuredResponse<T>;
      },
      callWithTools: async () => {
        throw new Error("C1 の試験で道具は呼ばない");
      },
    };
  }
  const ok = (output: unknown, usage: LlmUsage | undefined) => async (): Promise<LlmStructuredResponse<unknown>> => ({ output, usage });
  const network = () => async (): Promise<LlmStructuredResponse<unknown>> => {
    throw Object.assign(new Error("通信の誤り"), { kind: "network" });
  };

  /**
   * R5（独立レビュー）：usage なしの応答、usage あり・なしの未完了、通信の誤りからの再送を、
   * 親の口（C1）で起こし、保存された行と段の attempts・トークンを独立の期待と照らす。
   */
  it("R5 親の口：usage なしの応答・未完了（usage あり・なし）・通信の誤りからの再送が、行と段の attempts・トークンに写る", async () => {
    // usage なしの応答：行の usage は null、段の missing は 1
    {
      const client = routedClient({
        t2: makeT2("immediate").client,
        c2: [LARGE_MAPPING],
        c3: [LARGE_JUDGMENTS],
        rest: [],
        restClient: c1Client([
          ok(LARGE_TABLE_RESPONSES.entities, undefined),
          ok(LARGE_TABLE_RESPONSES.fields, RECORDED_USAGE),
          ok(LARGE_TABLE_RESPONSES.behaviors, RECORDED_USAGE),
        ]),
      });
      const run = await runLarge("r5-no-usage", {
        args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"],
        client,
      });
      expect(run.run.code).toBe(EXIT_OK);
      expect(run.requests[0]).toMatchObject({ stage_index: 0, end: "response", usage: null });
      for (const key of TOKEN_KEYS) expect(run.stages[0]![key], key).toBe(0);
      expect(run.stages[0]!["missing_usage_calls"]).toBe(1);
      expect(run.stages[0]!["attempts"]).toMatchObject({ started: 1, responded: 1, errors: 0 });
    }

    // 未完了（usage あり）：行は incomplete で usage を持ち、段は responded 1・missing 0
    {
      const client = routedClient({
        t2: makeT2("immediate").client,
        c2: [LARGE_MAPPING],
        c3: [LARGE_JUDGMENTS],
        rest: [],
        restClient: c1Client([
          ok(LARGE_TABLE_RESPONSES.entities, RECORDED_USAGE),
          async () => {
            throw new OpenAiIncompleteError("max_output_tokens", LATE_USAGE, "未完了");
          },
        ]),
      });
      const run = await runLarge("r5-incomplete-usage", { args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], client });
      expect(run.run.code).not.toBe(EXIT_OK);
      expect(run.requests.map((request) => request["end"])).toEqual(["response", "incomplete"]);
      expect(run.requests[1]!["usage"]).toEqual(TOKENS_OF(LATE_USAGE));
      for (const key of TOKEN_KEYS) expect(run.stages[1]![key], key).toBe(TOKENS_OF(LATE_USAGE)[key]);
      expect(run.stages[1]!["attempts"]).toMatchObject({ started: 1, responded: 1, errors: 0 });
      expect(run.stages[1]!["missing_usage_calls"]).toBe(0);
    }

    // 未完了（usage なし）：行の usage は null、段の missing は 1
    {
      const client = routedClient({
        t2: makeT2("immediate").client,
        c2: [LARGE_MAPPING],
        c3: [LARGE_JUDGMENTS],
        rest: [],
        restClient: c1Client([
          ok(LARGE_TABLE_RESPONSES.entities, RECORDED_USAGE),
          async () => {
            throw new OpenAiIncompleteError("max_output_tokens", undefined, "未完了");
          },
        ]),
      });
      const run = await runLarge("r5-incomplete-missing", { args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], client });
      expect(run.requests[1]!["end"]).toBe("incomplete");
      expect(run.requests[1]!["usage"]).toBeNull();
      for (const key of TOKEN_KEYS) expect(run.stages[1]![key], key).toBe(0);
      expect(run.stages[1]!["attempts"]).toMatchObject({ started: 1, responded: 1, errors: 0 });
      expect(run.stages[1]!["missing_usage_calls"]).toBe(1);
    }

    // 通信の誤りからの再送：誤りの行と応答の行が並び、段は started 2・errors 1・responded 1
    {
      const client = routedClient({
        t2: makeT2("immediate").client,
        c2: [LARGE_MAPPING],
        c3: [LARGE_JUDGMENTS],
        rest: [],
        restClient: c1Client([network(), ok(LARGE_TABLE_RESPONSES.entities, RECORDED_USAGE), ok(LARGE_TABLE_RESPONSES.fields, RECORDED_USAGE), ok(LARGE_TABLE_RESPONSES.behaviors, RECORDED_USAGE)]),
      });
      const run = await runLarge("r5-network", { args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"], client });
      expect(run.run.code).toBe(EXIT_OK);
      expect(run.requests.slice(0, 2).map((request) => [request["end"], request["error_kind"]])).toEqual([
        ["error", "network"],
        ["response", null],
      ]);
      expect(run.stages[0]!["attempts"]).toMatchObject({ started: 2, errors: 1, responded: 1 });
      for (const key of TOKEN_KEYS) expect(run.stages[0]![key], key).toBe(TOKENS_OF(RECORDED_USAGE)[key]);
      expect(run.stages[0]!["missing_usage_calls"]).toBe(0);
    }
  });

  it("R5 親の口：実開始のあとの締切は行を deadline で残し、締切で未着手のときは行を作らない", async () => {
    // 実開始のあとの締切：呼び出しは始まり、締切の残りで打ち切られる
    vi.useFakeTimers();
    try {
      let startedResolve!: () => void;
      const started = new Promise<void>((done) => {
        startedResolve = done;
      });
      const client = routedClient({
        t2: makeT2("immediate").client,
        c2: [],
        c3: [],
        rest: [],
        restClient: c1Client(
          [
            () =>
              new Promise<LlmStructuredResponse<unknown>>(() => {
                /* 打ち切られるまで返らない */
              }),
          ],
          () => startedResolve(),
        ),
      });
      const runPromise = runLarge("r5-deadline-after", {
        args: ["--stage-start", "vocabulary", "--stage-end", "test-spec", "--deadline", "0.001"],
        client,
      });
      await started;
      await vi.advanceTimersByTimeAsync(60);
      const run = await runPromise;
      expect(run.run.code).not.toBe(EXIT_OK);
      expect(run.requests).toHaveLength(1);
      expect(run.requests[0]).toMatchObject({ end: "deadline", stage_index: 0 });
      expect(run.stages[0]!["attempts"]["cancelled_deadline"]).toBe(1);
      expectStageTable(run, 0, attemptsOf({ started: 1, cancelled_deadline: 1 }), endsTable({ deadline: 1 }), tokensOfUsage(), 0);
    } finally {
      vi.useRealTimers();
    }

    // 締切で未着手：時計は値を返すだけ。入口が締切を決めたあと、門の生成という**明示した出来事**で
    // 締切（60ms）の後へ進める。そのあと実開始の前に止まり、行を作らない
    {
      const clock = largeClock();
      const original = callModule.createCallGate;
      vi.spyOn(callModule, "createCallGate").mockImplementation((options) => {
        clock.advance(60);
        return original(options);
      });
      try {
        const client = routedClient({ t2: makeT2("immediate").client, c2: [], c3: [], rest: [], restClient: c1Client([ok(LARGE_TABLE_RESPONSES.entities, RECORDED_USAGE)]) });
        const run = await runLarge("r5-deadline-before", {
          args: ["--stage-start", "vocabulary", "--stage-end", "test-spec", "--deadline", "0.001"],
          clock,
          client,
        });
        expect(run.run.code).not.toBe(EXIT_OK);
        expect(run.requests).toEqual([]);
        expect(run.stages[0]!["attempts"]["not_started"]["deadline"]).toBe(1);
        expectStageTable(run, 0, attemptsOf({}, { deadline: 1 }), endsTable(), tokensOfUsage(), 0);
      } finally {
        vi.restoreAllMocks();
      }
    }
  });

  it("R5 並列の束：T2 の束ごとに usage なしの応答・未完了・通信の誤りからの再送が起きても、行と attempts・トークンが独立の期待のとおり", async () => {
    let calls = new Map<number, number>();
    const scriptedT2: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        const ids = requestListedIds(request);
        const bundle = bundleOf(ids);
        const count = calls.get(bundle) ?? 0;
        calls.set(bundle, count + 1);
        if (bundle === 0) return t2Response(ids, undefined) as LlmStructuredResponse<T>;
        if (bundle === 1) throw new OpenAiIncompleteError("max_output_tokens", LATE_USAGE, "未完了");
        if (count === 0) throw Object.assign(new Error("通信の誤り"), { kind: "network" });
        return t2Response(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
      },
      callWithTools: async () => {
        throw new Error("呼ばない");
      },
    };
    const client = routedClient({ t2: scriptedT2, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] });
    const run = await runLarge("r5-parallel", {
      args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"],
      client,
    });
    expect(run.run.code).not.toBe(EXIT_OK);
    const t2Rows = run.requests.filter((request) => (request["stage_index"] as number) >= 5);
    expect(t2Rows.map((request) => request["end"])).toEqual(["response", "incomplete", "error", "response"]);
    // 束 0：usage なしの応答（missing 1）、束 1：未完了（usage あり）、束 2：誤り→応答（started 2・errors 1・responded 1）
    for (const key of TOKEN_KEYS) expect(run.stages[5]![key], `5:${key}`).toBe(0);
    expect(run.stages[5]!["missing_usage_calls"]).toBe(1);
    expect(run.stages[5]!["attempts"]).toMatchObject({ started: 1, responded: 1, errors: 0 });
    for (const key of TOKEN_KEYS) expect(run.stages[6]![key], `6:${key}`).toBe(TOKENS_OF(LATE_USAGE)[key]);
    expect(run.stages[6]!["missing_usage_calls"]).toBe(0);
    expect(run.stages[6]!["attempts"]).toMatchObject({ started: 1, responded: 1, errors: 0 });
    for (const key of TOKEN_KEYS) expect(run.stages[7]![key], `7:${key}`).toBe(TOKENS_OF(NORMAL_USAGE)[key]);
    expect(run.stages[7]!["missing_usage_calls"]).toBe(0);
    expect(run.stages[7]!["attempts"]).toMatchObject({ started: 2, errors: 1, responded: 1 });
    expectStageTable(run, 5, attemptsOf({ started: 1, responded: 1 }), endsTable({ response: 1 }), tokensOfUsage(), 1);
    expectStageTable(run, 6, attemptsOf({ started: 1, responded: 1 }), endsTable({ incomplete: 1 }), tokensOfUsage(LATE_USAGE), 0);
    expectStageTable(run, 7, attemptsOf({ started: 2, errors: 1, responded: 1 }), endsTable({ response: 1, error: 1 }), tokensOfUsage(NORMAL_USAGE), 0);
    calls = new Map();

    // 未完了（usage なし）を並列の束で起こす：束 1 の行は tokens 0・missing 1・responded 1
    const missingT2: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        const ids = requestListedIds(request);
        const bundle = bundleOf(ids);
        if (bundle === 1) throw new OpenAiIncompleteError("max_output_tokens", undefined, "未完了");
        return t2Response(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
      },
      callWithTools: async () => {
        throw new Error("呼ばない");
      },
    };
    const missingRun = await runLarge("r5-parallel-missing", {
      args: ["--stage-start", "vocabulary", "--stage-end", "test-spec"],
      client: routedClient({ t2: missingT2, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] }),
    });
    for (const key of TOKEN_KEYS) expect(missingRun.stages[6]![key], `parallel-missing:${key}`).toBe(0);
    expect(missingRun.stages[6]!["missing_usage_calls"]).toBe(1);
    expect(missingRun.stages[6]!["attempts"]).toMatchObject({ started: 1, responded: 1, errors: 0 });
    expect(missingRun.requests.filter((request) => request["stage_index"] === 6).map((request) => request["end"])).toEqual(["incomplete"]);
    expectStageTable(missingRun, 6, attemptsOf({ started: 1, responded: 1 }), endsTable({ incomplete: 1 }), tokensOfUsage(), 1);
  });

  it("R5 並列の束：実開始のあとの締切は deadline の行を残し、締切で未着手のときは束の行を作らない", async () => {
    // 実開始のあとの締切：T2 の開始で時計を締切の直後へ進め、束 0 だけ返らない
    vi.useFakeTimers();
    try {
      // 要求ごとの歩幅を小さくした時計（束 3 つが締切の手前で全部始まるように）
      let now = 0;
      const clock = { now: (): number => now, onRequest: (): void => void (now += 10), advance: (ms: number): void => void (now += ms) };
      const original = testSpecModule.runTestSpec;
      vi.spyOn(testSpecModule, "runTestSpec").mockImplementation(async (input) => {
        clock.advance(599_970 - clock.now()); // 締切 600000ms の 30ms 前（絶対時刻）
        return original(input);
      });
      let startedResolve!: () => void;
      const started = new Promise<void>((done) => {
        startedResolve = done;
      });
      const t2: LlmClient = {
        async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
          const ids = requestListedIds(request);
          const bundle = bundleOf(ids);
          if (bundle === 0) {
            startedResolve();
            return new Promise<LlmStructuredResponse<T>>(() => {
              /* 締切まで返らない */
            });
          }
          return t2Response(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
        },
        callWithTools: async () => {
          throw new Error("呼ばない");
        },
      };
      const runPromise = runLarge("r5-parallel-deadline", {
        args: ["--stage-start", "vocabulary", "--stage-end", "test-spec", "--deadline", "10", "--timeout", "0.001"],
        clock,
        client: routedClient({ t2, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] }),
      });
      await started;
      // 偽の時計の advanceTimersByTimeAsync は、タイマーを動かす前に保留中の microtask を流す。
      // 束 1・2 の即時の応答は microtask だけで確定し、そのあと締切のタイマーが動く（call.ts:903-906）
      await vi.advanceTimersByTimeAsync(30);
      const run = await runPromise;
      expect(run.run.code).not.toBe(EXIT_OK);
      expect(run.requests.filter((request) => request["stage_index"] === 5).map((request) => request["end"])).toEqual(["deadline"]);
      expect(run.stages[5]!["attempts"]["cancelled_deadline"]).toBe(1);
      expectStageTable(run, 5, attemptsOf({ started: 1, cancelled_deadline: 1 }), endsTable({ deadline: 1 }), tokensOfUsage(), 0);
      expectStageTable(run, 6, attemptsOf({ started: 1, responded: 1 }), endsTable({ response: 1 }), tokensOfUsage(NORMAL_USAGE), 0);
      expectStageTable(run, 7, attemptsOf({ started: 1, responded: 1 }), endsTable({ response: 1 }), tokensOfUsage(NORMAL_USAGE), 0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }

    // 締切で未着手：T2 の開始で時計を締切ちょうどへ進め、3 束とも始めない（行を作らない）
    {
      let now = 0;
      const clock = { now: (): number => now, onRequest: (): void => void (now += 10), advance: (ms: number): void => void (now += ms) };
      const original = testSpecModule.runTestSpec;
      vi.spyOn(testSpecModule, "runTestSpec").mockImplementation(async (input) => {
        clock.advance(600_000 - clock.now());
        return original(input);
      });
      try {
        const t2: LlmClient = {
          callStructured: async () => {
            throw new Error("前提が壊れた：締切で未着手なのに呼ばれた");
          },
          callWithTools: async () => {
            throw new Error("呼ばない");
          },
        };
        const run = await runLarge("r5-parallel-not-started", {
          args: ["--stage-start", "vocabulary", "--stage-end", "test-spec", "--deadline", "10", "--timeout", "0.001"],
          clock,
          client: routedClient({ t2, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] }),
        });
        expect(run.run.code).not.toBe(EXIT_OK);
        expect(run.requests.filter((request) => (request["stage_index"] as number) >= 5)).toEqual([]);
        const t2Stages = run.stages.filter((stage) => stage["stage"] === "test-spec");
        expect(t2Stages.length).toBeGreaterThan(0);
        expect(t2Stages.reduce((sum, stage) => sum + (stage["attempts"]["not_started"]["deadline"] as number), 0)).toBe(3);
        for (const index of [5, 6, 7]) expectStageTable(run, index, attemptsOf({}, { deadline: 1 }), endsTable(), tokensOfUsage(), 0);
      } finally {
        vi.restoreAllMocks();
      }
    }
  });

  /**
   * R7（独立レビュー）：要求・応答・例外・ID にそれぞれ違う番兵を置き、成功・誤り・遅着の行を含む
   * `requests`・`stage_spans` の全体を走査する。題材の言葉の走査範囲に今回の記録・試験を入れる。
   */
  it("R7 要求・応答・例外・ID の番兵は、成功・誤り・遅着の requests・stage_spans に漏れない", async () => {
    vi.useFakeTimers();
    try {
      const base = largeClock();
      const extra = "SENTINEL-REQ";
      const calls = new Map<number, number>();
      let first0: ReturnType<typeof deferred<LlmStructuredResponse<unknown>>> | undefined;
      /** T2 の束 0 の最初の実試行が始まったことを知らせる（時計を回す時点を出来事で決める） */
      const started0 = deferred<void>();
      /** T2 の応答に、応答の番兵を 1 つだけ混ぜる（値は文字列なので段の形は通る） */
      const sentinelResponse = (ids: readonly string[], usage: LlmUsage | undefined): LlmStructuredResponse<unknown> => {
        const output = LARGE_T2_OUTPUT as { readonly classifications: readonly Json[]; readonly cases: readonly Json[] };
        return {
          output: {
            ...output,
            classifications: output.classifications.filter((entry) => ids.includes(entry["requirementId"] as string)),
            cases: output.cases
              .filter((entry) => ids.includes(entry["requirementId"] as string))
              .map((entry, index) => (index === 0 ? { ...entry, expected: { kind: "ok", value: "SENTINEL-RESP" } } : entry)),
          },
          usage,
        };
      };
      const t2: LlmClient = {
        async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
          const ids = requestListedIds(request);
          const bundle = bundleOf(ids);
          const count = calls.get(bundle) ?? 0;
          calls.set(bundle, count + 1);
          if (bundle === 0) {
            if (count === 0) {
              first0 = deferred<LlmStructuredResponse<unknown>>();
              started0.resolve();
              return first0.promise as Promise<LlmStructuredResponse<T>>;
            }
            // 打ち切った最初の試行に、遅着の応答（応答の番兵を含む）を返す
            first0?.resolve(sentinelResponse(ids, LATE_USAGE));
            return sentinelResponse(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
          }
          if (bundle === 1) {
            if (count === 0) throw Object.assign(new Error("SENTINEL-EXC"), { kind: "network" });
            return t2Response(ids, NORMAL_USAGE) as LlmStructuredResponse<T>;
          }
          throw Object.assign(new Error("要求が不正"), { kind: "invalidRequest", code: "SENTINEL-ID" });
        },
        callWithTools: async () => {
          throw new Error("呼ばない");
        },
      };
      const client = routedClient({ t2, c2: [LARGE_MAPPING], c3: [LARGE_JUDGMENTS], rest: [...LARGE_C1] });
      const runPromise = runLarge("r7-sentinels", {
        args: ["--stage-start", "vocabulary", "--stage-end", "test-spec", "--timeout", "0.001"],
        clock: { now: base.now, onRequest: base.onRequest },
        client,
        envelope: await largeEnvelope(extra),
        source: `${LARGE_SOURCE}${extra}`,
      });
      // T2 の束 0 の最初の実試行が**始まった**ことを待ってから timeout（60ms）を動かす。
      // そのあとは回数を決めず、走りの約束が解けるまで時計を進める（遅い機械でも時刻の競争に依らない）
      await started0.promise;
      let finished = false;
      const tracked = runPromise.then(
        (value) => {
          finished = true;
          return value;
        },
        (error) => {
          finished = true;
          throw error;
        },
      );
      for (;;) {
        if (finished) break;
        await vi.advanceTimersByTimeAsync(60);
        await Promise.resolve();
      }
      const { run, record, requests, spans } = await tracked;
      expect(run.code, JSON.stringify(record["stopped"])).not.toBe(EXIT_OK);
      // 成功・誤り（通信・要求の不正）・遅着の行がそろっている
      expect(requests.some((request) => request["end"] === "response")).toBe(true);
      expect(requests.some((request) => request["end"] === "error" && request["error_kind"] === "network")).toBe(true);
      expect(requests.some((request) => request["end"] === "error" && request["error_kind"] === "invalid-request")).toBe(true);
      expect(requests.some((request) => request["end"] === "timeout")).toBe(true);
      expect(requests.some((request) => request["late"]["usage"] !== null)).toBe(true);
      const serialized = JSON.stringify({ requests, stage_spans: spans });
      for (const sentinel of [extra, "SENTINEL-RESP", "SENTINEL-EXC", "SENTINEL-ID"]) {
        expect(serialized, sentinel).not.toContain(sentinel);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("R7 題材の言葉が、今回変更した記録・試験（call.ts・call.test.ts・record.ts・record.test.ts・cli.test.ts）に無い", async () => {
    const root = new URL("./", import.meta.url).pathname;
    for (const name of ["call.ts", "call.test.ts", "record.ts", "record.test.ts", "cli.test.ts"]) {
      const text = await fs.readFile(`${root}${name}`, "utf8");
      for (const word of ACCEPTANCE_MATERIAL_WORDS) expect(text.includes(word), `${name}: ${word}`).toBe(false);
    }
    // 置き換え前の直書きの 5 語と**同じ集合**であることを、語を走査対象に書かずに集合の指紋で示す
    expect(ACCEPTANCE_MATERIAL_WORDS).toHaveLength(5);
    expect(await sha256Hex(ACCEPTANCE_MATERIAL_WORDS.join("・"))).toBe("e4cb9426e93a171e20821092d041bb621c5aa6f6a4455dc4cb239c0346abe7f7");
  });

  it("R7 題材の言葉が、今回変更したファイル（Issue #795：B3' の要件に結び付いた検査）に無い", async () => {
    const root = new URL("./", import.meta.url).pathname;
    const files = ["cli.test.ts", "v11a/run.ts", "v11a/run.test.ts", "v11a/stages/decl-check.ts", "v11a/stages/decl-check.test.ts"];
    for (const name of files) {
      const text = await fs.readFile(`${root}${name}`, "utf8");
      for (const word of ACCEPTANCE_MATERIAL_WORDS) expect(text.includes(word), `${name}: ${word}`).toBe(false);
    }
  });

  it("R7 題材の言葉が、今回変更したファイル（Issue #776：段の出力の上限の上書きの表）に無い", async () => {
    const root = new URL("./", import.meta.url).pathname;
    const files = [
      "call.ts",
      "call.test.ts",
      "cli.ts",
      "cli.test.ts",
      "cli-plan.ts",
      "ollama.ts",
      "ollama.test.ts",
      "index.test.ts",
      "v11a/run.ts",
      "v11a/run.test.ts",
      "v11a/bundle-v11a.ts",
    ];
    for (const name of files) {
      const text = await fs.readFile(`${root}${name}`, "utf8");
      for (const word of ACCEPTANCE_MATERIAL_WORDS) expect(text.includes(word), `${name}: ${word}`).toBe(false);
    }
  });

  it("R7 題材の言葉が、今回変更したファイル（Issue #788：OpenRouter の adapter）に無い", async () => {
    const root = new URL("./", import.meta.url).pathname;
    const files = [
      "openai.ts",
      "openai.test.ts",
      "ollama.test.ts",
      "openrouter.ts",
      "openrouter.test.ts",
      "cli.ts",
      "cli.test.ts",
      "index.ts",
      "index.test.ts",
      "__tests__/openai.ts",
    ];
    for (const name of files) {
      const text = await fs.readFile(`${root}${name}`, "utf8");
      for (const word of ACCEPTANCE_MATERIAL_WORDS) expect(text.includes(word), `${name}: ${word}`).toBe(false);
      // 題材の言葉の走査と同じく、鍵の値を書かない（偽物の鍵は長い秘密の形をしていない）
      expect(text, name).not.toMatch(/OPENROUTER_API_KEY\s*[:=]\s*["'][^"']+["']/);
    }
  });

  /**
   * (5) T2 の束の遅着を、確定の前・確定のあとの B1 の実行中・段と段の間で起こし、`late.metered_stage_index`
   * と、段の行のトークン・usage の無い応答の数の照合の規則で確かめる。usage あり・なしの 2 回。
   */
  for (const [label, lateUsage] of [
    ["usage", LATE_USAGE],
    ["missing", undefined],
  ] as const) {
    it(`(5) T2 の遅着（${label}）が、束の確定の前は自分の束の行・確定のあとの B1 は B1 の行・段と段の間は null に数えられ、行の和が段の行と一致する`, async () => {
      vi.useFakeTimers();
      const original = testSpecModule.runTestSpec;
      let t2Returned = false;
      vi.spyOn(testSpecModule, "runTestSpec").mockImplementation(async (input) => {
        const value = await original(input);
        t2Returned = true;
        return value;
      });
      try {
        const base = largeClock();
        const t2 = makeT2("timeout", lateUsage);
        const clock = {
          now: (): number => {
            // T2 の `run` が返った直後（束を積む前、B1 を始める前）の時刻を読むときに、束 1 の遅着を返す
            if (t2Returned) {
              t2Returned = false;
              t2.resolveLate(1);
            }
            return base.now();
          },
          onRequest: base.onRequest,
        };
        const client = routedClient({
          t2: t2.client,
          c2: [LARGE_MAPPING],
          c3: [LARGE_JUDGMENTS],
          rest: [...LARGE_C1, structured({ declaration: LARGE_YAML }), structured(largeJudgments())],
          onWrite: () => t2.resolveLate(2),
        });
        const runPromise = runLarge(`late-${label}`, {
          args: ["--stage-start", "vocabulary", "--stage-end", "judge", "--timeout", "0.001"],
          clock,
          client,
        });
        await t2.allStarted;
        // 呼び出し 1 回の timeout（0.001 分 = 60 ミリ秒）で、T2 の束 3 つの最初の実試行を打ち切る
        await vi.advanceTimersByTimeAsync(60);
        const { run, record, requests, spans, stages } = await runPromise;
        expect(run.code, JSON.stringify(record["stopped"])).toBe(EXIT_OK);
        // T2 の最初の実試行は 3 本とも打ち切りで、遅着の行はその 3 本
        const cut = requests.filter((request) => request["end"] === "timeout");
        expect(cut).toHaveLength(3);
        expect(cut.map((request) => request["stage_index"])).toEqual([5, 6, 7]);
        // 実経路の行は、どの段の走りでも段の行への数の参照を持つ（null にしない）
        for (const request of requests) expect(typeof request["stage_index"]).toBe("number");
        const b1Index = stages.findIndex((stage) => stage["stage"] === "write");
        expect(b1Index).toBe(8);
        // 束 0：束の確定の前 → 自分の束の行（5）。束 1：確定のあと B1 の前（段と段の間）→ null。束 2：B1 の実行中 → B1 の行
        expect(cut.map((request) => request["late"]["metered_stage_index"])).toEqual([5, null, b1Index]);
        // 元の終わり方・所属が遅着で変わらない（打ち切りの時点で確定したまま）
        expect(cut.map((request) => [request["stage_index"], request["end"]])).toEqual([
          [5, "timeout"],
          [6, "timeout"],
          [7, "timeout"],
        ]);
        // 元の時刻も遅着で変わらない（打ち切りの時点の値。出来事の時計から組んだ固定の表）
        expect(cut.map((request) => [request["start_ms"], request["end_ms"]])).toEqual([
          [900, 1_200],
          [1_000, 1_300],
          [1_100, 1_400],
        ]);
        // T2 の各束の行と B1 の行の全トークン・missing を、台本の usage から独立に組んだ表と照らす
        const lateTokens = lateUsage === undefined ? null : TOKENS_OF(lateUsage);
        const expectedT2 = [
          addTokens(times(NORMAL_USAGE, 1), lateTokens),
          times(NORMAL_USAGE, 1),
          times(NORMAL_USAGE, 1),
        ];
        for (const [offset, index] of [5, 6, 7].entries()) {
          for (const key of TOKEN_KEYS) expect(stages[index]![key], `T2 ${String(index)}:${key}`).toBe(expectedT2[offset]![key]);
          expect(stages[index]!["missing_usage_calls"], `T2 ${String(index)}:missing`).toBe(
            offset === 0 && lateUsage === undefined ? 1 : 0,
          );
        }
        // 束 2 の遅着は B1 の行に入る（B1 の応答の usage に足す）
        const expectedB1 = addTokens(TOKENS_OF(RECORDED_USAGE), lateTokens);
        for (const key of TOKEN_KEYS) expect(stages[b1Index]![key], `B1:${key}`).toBe(expectedB1[key]);
        expect(stages[b1Index]!["missing_usage_calls"]).toBe(lateUsage === undefined ? 1 : 0);
        for (const request of cut) {
          expect(request["late"]["usage"]).toEqual(lateUsage === undefined ? null : {
            input_tokens: 11,
            cached_input_tokens: 3,
            cache_write_tokens: 2,
            output_tokens: 7,
            reasoning_tokens: 1,
          });
        }
        // 照合の規則：段の行ごとに、行の usage の和（遅着は metered_stage_index）が段の行のトークンと同じ
        const sums = reconciled(stages, requests);
        for (const [index, stage] of stages.entries()) {
          for (const key of TOKEN_KEYS) expect(sums[index]![key], `${String(index)}:${key}`).toBe(stage[key]);
        }
        // usage の無い応答の数も同じ規則で合う
        const missing = missingReconciled(stages, requests);
        for (const [index, stage] of stages.entries()) {
          expect(missing[index], String(index)).toBe(stage["missing_usage_calls"]);
        }
        // T2 の span は束の行を指したまま
        expect(spans.find((span) => span["stage"] === "test-spec")!["stage_indices"]).toEqual([5, 6, 7]);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });
  }
});

// ── 入口の provider の配線（実 adapter・偽物の fetch。Issue #771 レビュー R2）──────────────

/** provider ごとの期待（宛先・選ぶ鍵・既定のモデル・単価）。env には両方の鍵を置き、選んだ鍵だけが送られることを見る */
const PROVIDER_WIRING = [
  {
    label: "--provider ollama",
    args: ["--provider", "ollama"],
    provider: "ollama" as const,
    url: "https://ollama.com/v1/responses",
    key: "ol-FAKE-R2",
    model: DEFAULT_OLLAMA_MODEL,
    rates: OLLAMA_RATES,
  },
  {
    label: "--provider openrouter",
    args: ["--provider", "openrouter"],
    provider: "openrouter" as const,
    url: "https://openrouter.ai/api/v1/responses",
    key: "or-FAKE-R2",
    model: DEFAULT_OPENROUTER_MODEL,
    rates: OPENROUTER_RATES,
  },
  {
    label: "--provider 省略（openai）",
    args: [],
    provider: undefined,
    url: "https://api.openai.com/v1/responses",
    key: "sk-FAKE-R2",
    model: DEFAULT_OPENAI_MODEL,
    rates: DEFAULT_RATES,
  },
] as const;
type ProviderWiring = (typeof PROVIDER_WIRING)[number];
const BOTH_KEYS = {
  [API_KEY_ENV]: "sk-FAKE-R2",
  [OLLAMA_API_KEY_ENV]: "ol-FAKE-R2",
  [OPENROUTER_API_KEY_ENV]: "or-FAKE-R2",
};
/** 偽物の出力先の名前の印（provider ごとに分ける。`undefined` は openai） */
const providerSlug = (c: ProviderWiring): string => c.provider ?? "openai";

/** 偽物の fetch：宛先・鍵・モデルを残して HTTP 400 を返す（外部の API は呼ばない。400 は再送されない） */
function wireTap() {
  const hits: { readonly url: string; readonly authorization: string | undefined; readonly model: unknown }[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    hits.push({ url, authorization: headers["authorization"], model: body["model"] });
    return new Response(JSON.stringify({ error: { message: "fake", type: "invalid_request_error" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  });
  return { hits, fetch };
}

/** 偽物の fetch を当てた宛先・鍵・モデルが provider のものであること（1 回以上送り、全部が同じ） */
function expectWire(tap: ReturnType<typeof wireTap>, c: ProviderWiring): void {
  expect(tap.hits.length, "LLM を 1 回も呼んでいない").toBeGreaterThan(0);
  for (const hit of tap.hits) {
    expect(hit).toEqual({ url: c.url, authorization: `Bearer ${c.key}`, model: c.model });
  }
}

/** 入口と同じ形で provider の adapter を組む makeClient（fetch だけ偽物）と、判定の偽物を差して 1 回流す */
async function runWired(input: {
  readonly c: ProviderWiring;
  readonly tap: ReturnType<typeof wireTap>;
  readonly dir: string;
  readonly args: readonly string[];
  readonly readFile: (path: string) => Promise<string>;
  readonly documents: readonly { readonly name: string; readonly text: string }[];
}) {
  const makeClient = vi.fn(
    (options: { apiKey: string; model: string; effort: string; envelope?: EnvelopeId; provider?: string }): LlmClient => {
      const adapterOptions = {
        apiKey: options.apiKey,
        model: options.model,
        effort: options.effort,
        ...(options.envelope === undefined ? {} : { envelope: options.envelope }),
        fetch: input.tap.fetch,
      };
      return options.provider === "ollama"
        ? createOllamaLlmClient(adapterOptions)
        : options.provider === "openrouter"
          ? createOpenRouterLlmClient(adapterOptions)
          : createOpenAiLlmClient(adapterOptions);
    },
  );
  const llmJudges: { readonly client: LlmClient; readonly model: string; readonly judge: Judge }[] = [];
  const makeLlmJudge = vi.fn((options: { client: LlmClient; model: string }) => {
    const judge = fakeJudge("llm");
    llmJudges.push({ ...options, judge });
    return judge;
  });
  const code = await runCli({
    argv: ["--", "request.txt", "--out", input.dir, ...input.c.args, ...input.args],
    env: { ...BOTH_KEYS, [JEV_API_KEY_ENV]: "jev-FAKE-R2" },
    readFile: input.readFile,
    writeFile: async (path, text) => {
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path) => {
      await fs.mkdir(path, { recursive: true });
    },
    loadDocuments: async () => input.documents,
    makeClient,
    makeJevJudge: () => fakeJudge("jev"),
    makeLlmJudge,
    now: () => 0,
    log: () => {},
    logError: () => {},
  });
  expect(makeClient).toHaveBeenCalledTimes(1);
  const options = makeClient.mock.calls[0]![0];
  // 選んだ provider の鍵・モデルが makeClient に届き、provider は指定したときだけ欄を持つ
  expect(options.apiKey).toBe(input.c.key);
  expect(options.model).toBe(input.c.model);
  expect("provider" in options).toBe(input.c.provider !== undefined);
  expect(options.provider).toBe(input.c.provider);
  const client = makeClient.mock.results[0]!.value as LlmClient;
  // 判定の LLM（Jev の落とし先・再点検）は同じ client とモデル
  expect(llmJudges).toHaveLength(1);
  expect(llmJudges[0]!.client).toBe(client);
  expect(llmJudges[0]!.model).toBe(input.c.model);
  return { code, client, llmJudge: llmJudges[0]!.judge };
}

/** 実行部に届いた入力の client・単価・判定（Jev が主・LLM が落とし先） */
async function expectJob(
  job: { readonly client: LlmClient; readonly rates: unknown; readonly judge?: Judge | undefined } | undefined,
  wired: { readonly client: LlmClient },
  c: ProviderWiring,
): Promise<void> {
  expect(job, "実行部に届いていない").toBeDefined();
  expect(job!.client).toBe(wired.client);
  expect(job!.rates).toEqual(c.rates);
  expect(job!.judge, "判定の口が届いていない").toBeDefined();
  expect((await job!.judge!.judge(JUDGE_REQUEST)).answeredBy).toBe("jev");
}

describe("入口の全部の実行口が provider の adapter・鍵・モデル・単価・判定を使う（実 adapter・偽物の fetch。Issue #771 レビュー R2）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const c of PROVIDER_WIRING) {
    it(`Plan だけ（${c.label}）`, async () => {
      const tap = wireTap();
      const spy = vi.spyOn(planRunModule, "runPlan");
      const wired = await runWired({
        c,
        tap,
        dir: `${directory}/r2-plan-only-${providerSlug(c)}`,
        args: ["--plan-only", "--answers", "answers.json"],
        readFile: async (path) => (path === "answers.json" ? "{}" : SOURCE_TEXT),
        documents: [],
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const plan = spy.mock.calls[0]![0];
      await expectJob(plan, wired, c);
      expect(plan.recheckJudge).toBe(wired.llmJudge);
      expectWire(tap, c);
    });

    it(`Plan→Build（${c.label}）`, async () => {
      const tap = wireTap();
      const realRunPlan = planRunModule.runPlan;
      let planHits = -1;
      // Plan は実物を流し（偽物の fetch は 400 なので止まる）、その結果を確定に読み替えて Build へ進ませる
      const planSpy = vi.spyOn(planRunModule, "runPlan").mockImplementation(async (planInput) => {
        const result = await realRunPlan(planInput);
        planHits = tap.hits.length;
        const { reason: _reason, failure: _failure, ...base } = result as Extract<PlanResult, { kind: "stopped" }>;
        return { ...base, kind: "confirmed", plan: CONFIRMED_PLAN, remainingUsd: planInput.budgetUsd };
      });
      const buildSpy = vi.spyOn(runModule, "runGeneration");
      const wired = await runWired({
        c,
        tap,
        dir: `${directory}/r2-plan-build-${providerSlug(c)}`,
        args: ["--plan", "--answers", "answers.json"],
        readFile: async (path) => (path === "answers.json" ? "{}" : SOURCE_TEXT),
        documents: [],
      });
      expect(planSpy).toHaveBeenCalledTimes(1);
      await expectJob(planSpy.mock.calls[0]![0], wired, c);
      expect(planSpy.mock.calls[0]![0].recheckJudge).toBe(wired.llmJudge);
      expect(buildSpy).toHaveBeenCalledTimes(1);
      const build = buildSpy.mock.calls[0]![0];
      expect(build.plan).toBe(CONFIRMED_PLAN);
      expect(build.model).toBe(c.model);
      await expectJob(build, wired, c);
      // Plan と Build の両方が LLM を呼び、どれも provider の宛先・鍵・モデル
      expect(planHits).toBeGreaterThan(0);
      expect(tap.hits.length).toBeGreaterThan(planHits);
      expectWire(tap, c);
    });

    for (const pipeline of ["v1", "v1.1a"] as const) {
      it(`--plan-file の Build（--pipeline ${pipeline}・${c.label}）`, async () => {
        const tap = wireTap();
        const planPath = `${directory}/r2-plan-file-${pipeline}-${providerSlug(c)}-plan.json`;
        const planText = JSON.stringify(await v11aEnvelope());
        const v1Spy = vi.spyOn(runModule, "runGeneration");
        const v11aSpy = vi.spyOn(v11aRunModule, "runGenerationV11a");
        const wired = await runWired({
          c,
          tap,
          dir: `${directory}/r2-plan-file-${pipeline}-${providerSlug(c)}`,
          args: ["--pipeline", pipeline, "--plan-file", planPath],
          readFile: async (path) => (path === planPath ? planText : V11A_SOURCE),
          documents: FIXTURE_DOCUMENTS,
        });
        const spy = pipeline === "v1" ? v1Spy : v11aSpy;
        expect(spy).toHaveBeenCalledTimes(1);
        const build = spy.mock.calls[0]![0];
        expect(build.model).toBe(c.model);
        await expectJob(build, wired, c);
        expectWire(tap, c);
      });
    }

    it(`段の走り（--pipeline v1.1a・name-table..semantic-check・${c.label}）`, async () => {
      const tap = wireTap();
      const planPath = `${directory}/r2-stage-${providerSlug(c)}-plan.json`;
      const planText = JSON.stringify(await v11aEnvelope());
      const spy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
      const wired = await runWired({
        c,
        tap,
        dir: `${directory}/r2-stage-${providerSlug(c)}`,
        args: ["--pipeline", "v1.1a", "--plan-file", planPath, "--stage-start", "name-table", "--stage-end", "semantic-check"],
        readFile: async (path) => (path === planPath ? planText : V11A_SOURCE),
        documents: FIXTURE_DOCUMENTS,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const stage = spy.mock.calls[0]![0];
      expect(stage.model).toBe(c.model);
      await expectJob(stage, wired, c);
      expectWire(tap, c);
    });
  }
});

describe("main の依存の注入が provider の adapter を組む（本物の makeClient・偽物の fetch。Issue #771 レビュー R2）", () => {
  interface MainProcess {
    argv: string[];
    exitCode?: number | undefined;
    readonly stdout: { write: (text: string) => boolean };
    readonly stderr: { write: (text: string) => boolean };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  for (const c of PROVIDER_WIRING) {
    it(`main（${c.label}）は選んだ provider の宛先・鍵・モデルで送る`, async () => {
      const tap = wireTap();
      vi.stubGlobal("fetch", tap.fetch);
      for (const [name, value] of Object.entries(BOTH_KEYS)) vi.stubEnv(name, value);
      vi.stubEnv(JEV_API_KEY_ENV, "");
      const dir = await fs.mkdtemp(`${directory}/r2-main-`);
      const requestPath = `${dir}/request.txt`;
      await fs.writeFile(requestPath, SOURCE_TEXT, "utf8");
      const proc = (globalThis as unknown as { process: MainProcess }).process;
      const saved = { argv: proc.argv, exitCode: proc.exitCode, stdout: proc.stdout.write, stderr: proc.stderr.write };
      // main は自分が入口として起動されたときだけ動く（argv[1] が自分の URL で終わる）
      proc.argv = [saved.argv[0] ?? "node", new URL("./cli.ts", import.meta.url).href, requestPath, "--out", `${dir}/out`, ...c.args];
      proc.stdout.write = () => true;
      proc.stderr.write = () => true;
      try {
        await main();
      } finally {
        proc.argv = saved.argv;
        proc.exitCode = saved.exitCode;
        proc.stdout.write = saved.stdout;
        proc.stderr.write = saved.stderr;
      }
      expectWire(tap, c);
    });
  }
});

// ── 段の出力の上限の上書きの表（`--provider ollama` の v1.2。Issue #776）──────────────────
//
// `--provider ollama` の v1.2 の走りだけ、Ollama の段の出力の上限の表が実行口（共通の口の任意の
// 引数）へ届き、要求の `max_output_tokens` と条件の記録（Build だけの記録・段の走りの記録）が変わる。
// v1・v1.1a・Plan だけの走りと、OpenAI の走り（省略・明示）は今の値のまま。

describe("段の出力の上限の上書きの表（`--provider ollama` の v1.2。Issue #776）", () => {
  const OL_ENV = { [OLLAMA_API_KEY_ENV]: "ol-FAKE" } as const;
  /** 表にしか無い値（今の表の段のどの値とも違う。v1・v1.1a・Plan・OpenAI の要求に出ない） */
  const OVERRIDE_ONLY = 65_536;
  const limitOf = (request: LlmStructuredRequest): unknown => request.maxOutputTokens;
  const requestsOf = (requests: readonly LlmStructuredRequest[], schemaName: string): readonly LlmStructuredRequest[] =>
    requests.filter((request) => request.schemaName === schemaName);

  it("(1)(6) 一気通貫：Ollama の v1.2 の走りだけ、意味の点検・宣言の点検の要求の上限が表の値になり、Build の記録の条件の末尾に上書きの表が載る。鍵・モデル・封筒は今のまま", async () => {
    const calls = (): RecordedCall[] => [...v12Head(), structured(v11aJudgments())];
    const dir = `${directory}/v12-ollama-limits-build`;
    const run = await runV11aCli({ dir, calls: calls(), pipeline: "v1.2", args: ["--provider", "ollama"], env: OL_ENV });
    expect(run.code).toBe(EXIT_OK);
    // 意味の点検（C3 の束ごとの全部の要求）と宣言の点検（B3'）が表の値
    const semantic = requestsOf(run.recording.structured, SEMANTIC_CHECK_SCHEMA_NAME);
    expect(semantic.length).toBeGreaterThan(0);
    for (const request of semantic) expect(limitOf(request)).toBe(32_768);
    const decl = requestsOf(run.recording.structured, DECL_CHECK_SCHEMA_NAME);
    expect(decl.length).toBeGreaterThan(0);
    for (const request of decl) expect(limitOf(request)).toBe(32_768);
    // ほかの段（B1・T2）は今の値のまま（表に無い段）
    for (const request of requestsOf(run.recording.structured, WRITE_V11A_SCHEMA_NAME)) expect(limitOf(request)).toBe(maxOutputTokensForEffort("high", "write"));
    for (const request of requestsOf(run.recording.structured, TEST_SPEC_SCHEMA_NAME)) expect(limitOf(request)).toBe(maxOutputTokensForEffort("high", "test-spec"));
    // 条件の記録：末尾に上書きの表
    expect(run.record.conditions["ollama_stage_output_limits"]).toEqual(OLLAMA_STAGE_OUTPUT_LIMITS);
    expect(Object.keys(run.record.conditions).at(-1)).toBe("ollama_stage_output_limits");
    // adapter の設定は今のまま（表は実行口へ渡す。段のコードは provider を分けない）
    expect(run.makeClient.mock.calls[0]).toEqual([
      { apiKey: "ol-FAKE", model: DEFAULT_OLLAMA_MODEL, effort: "high", envelope: "v1.2-ids", provider: "ollama" },
    ]);
  });

  it("(1)(6) 段の走り：Ollama の v1.2 の段の走りで、直す（欄だけの直し）の要求の上限が表の値になり、段の走りの記録の条件に上書きの表が載る", async () => {
    // 条件の違う宣言から、欄だけの直し 2 回で元の条件へ戻す（Issue #664 の段の走りの試験と同じ台本）
    const BAD_YAML = V11A_YAML.replace("when: amount > 0", "when: amount > 5");
    const closeBody = (expression: string): string =>
      ["- name: closeItem", "  entity: item", "  kind: update", "  set:", "    kind: beta", `  when: ${expression}`].join("\n");
    const fieldRepair = (expression: string): RecordedCall => ({
      kind: "structured",
      output: { replacements: [{ location: "action:item.closeItem", element: closeBody(expression) }], disputes: [] },
      usage: undefined,
    });
    const calls = (): RecordedCall[] => [
      ...v12Head().slice(0, -1),
      structured({ declaration: BAD_YAML }),
      structured(v11aJudgments()),
      fieldRepair("amount > 1"),
      structured(v11aJudgments()),
      fieldRepair("amount > 0"),
      structured(v11aJudgments()),
    ];
    const dir = `${directory}/v12-ollama-limits-stage`;
    const args = ["--stage-start", "vocabulary", "--stage-end", "judge", "--provider", "ollama"];
    const run = await runStageCli({ dir, args, calls: calls(), pipeline: "v1.2", env: OL_ENV });
    expect(run.code).toBe(EXIT_OK);
    const repairs = requestsOf(run.structuredRequests, FIELD_REPAIR_SCHEMA_NAME);
    expect(repairs.length).toBeGreaterThan(0);
    for (const request of repairs) expect(limitOf(request)).toBe(65_536);
    for (const request of requestsOf(run.structuredRequests, SEMANTIC_CHECK_SCHEMA_NAME)) expect(limitOf(request)).toBe(32_768);
    for (const request of requestsOf(run.structuredRequests, DECL_CHECK_SCHEMA_NAME)) expect(limitOf(request)).toBe(32_768);
    // 段の走りの記録の条件の末尾に上書きの表
    const record = await stageRecordOf(dir);
    const conditions = record["conditions"] as Record<string, unknown>;
    expect(conditions["ollama_stage_output_limits"]).toEqual(OLLAMA_STAGE_OUTPUT_LIMITS);
    expect(Object.keys(conditions).at(-1)).toBe("ollama_stage_output_limits");
  });

  it("(5)(6) OpenAI（省略・明示）の v1.2 と Ollama の v1.1a は、要求の上限が今の値で、条件の記録に上書きの欄が無い", async () => {
    for (const [name, args, env] of [
      ["省略", [] as readonly string[], { [API_KEY_ENV]: "sk-FAKE" }],
      ["openai 明示", ["--provider", "openai"], { [API_KEY_ENV]: "sk-FAKE" }],
    ] as const) {
      const run = await runV11aCli({
        dir: `${directory}/v12-no-override-${name}`,
        calls: [...v12Head(), structured(v11aJudgments())],
        pipeline: "v1.2",
        args,
        env,
      });
      expect(run.code, name).toBe(EXIT_OK);
      expect(run.record.conditions, name).not.toHaveProperty("ollama_stage_output_limits");
      for (const request of requestsOf(run.recording.structured, SEMANTIC_CHECK_SCHEMA_NAME)) expect(limitOf(request), name).toBe(16_384);
      expect(run.recording.structured.some((request) => limitOf(request) === OVERRIDE_ONLY), name).toBe(false);
    }
    // Ollama の v1.1a の走り（v1.1a の封筒・表は無い）
    const v11a = await runV11aCli({
      dir: `${directory}/v11a-ollama-limits`,
      calls: [...v11aHead(), structured(v11aJudgments())],
      pipeline: "v1.1a",
      args: ["--provider", "ollama"],
      env: OL_ENV,
    });
    expect(v11a.code).toBe(EXIT_OK);
    expect(v11a.record.conditions).not.toHaveProperty("ollama_stage_output_limits");
    expect(requestsOf(v11a.recording.structured, SEMANTIC_CHECK_SCHEMA_NAME).every((request) => limitOf(request) === 16_384)).toBe(true);
    expect(v11a.recording.structured.some((request) => limitOf(request) === OVERRIDE_ONLY)).toBe(false);
  });

  it("(5)(6) 上書きの表を渡すのは --provider ollama かつ --pipeline v1.2 のときだけ（v1・v1.1a・Plan には渡さない）", () => {
    expect(stageOutputLimitsOf("ollama", "v1.2")).toEqual(OLLAMA_STAGE_OUTPUT_LIMITS);
    for (const [provider, pipeline] of [
      ["ollama", "v1"],
      ["ollama", "v1.1a"],
      ["ollama", undefined],
      ["openai", "v1.2"],
      ["openai", "v1.1a"],
      ["openai", undefined],
    ] as const) {
      expect(stageOutputLimitsOf(provider, pipeline), `${provider}/${String(pipeline)}`).toBeUndefined();
    }
  });

  it("(5) Ollama の v1 の走りは今の値のまま（上書きの表にしか無い値が要求に無い）", async () => {
    const recording = createRecordingClient(recordedRun());
    const lines: string[] = [];
    const dir = `${directory}-ollama-v1-limits`;
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--provider", "ollama"],
      env: OL_ENV,
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient: () => recording.client,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(EXIT_OK);
    expect(recording.structured.every((request) => limitOf(request) !== OVERRIDE_ONLY)).toBe(true);
  });

  // ── レビュー R4：複数の C3 束と再点検・全文修復の継続と次の往復を、入口（一気通貫と段の走りの両方）から実際に起こす ──

  /** 記録した応答を順に返すだけの偽物の口（往復の順は照らさない。要求を構造化と道具付きで記録する） */
  const sequentialClient = (calls: readonly RecordedCall[]) => {
    const structuredRequests: LlmStructuredRequest[] = [];
    const toolRequests: LlmToolRequest[] = [];
    let index = 0;
    const next = (): RecordedCall => {
      const call = calls[index];
      index += 1;
      if (call === undefined) throw new Error(`記録した応答が尽きました（${String(index)} 件目）`);
      return call;
    };
    const client: LlmClient = {
      async callStructured<T>(request: LlmStructuredRequest): Promise<LlmStructuredResponse<T>> {
        structuredRequests.push(request);
        const call = next();
        if (call.kind !== "structured") throw new Error("記録した応答の種別が違います（構造化）");
        return { output: call.output as T, usage: call.usage };
      },
      async callWithTools(request): Promise<LlmToolResponse> {
        toolRequests.push(request);
        const call = next();
        if (call.kind !== "tools") throw new Error("記録した応答の種別が違います（道具付き）");
        return call.response;
      },
    };
    return { client, structuredRequests, toolRequests };
  };

  /** 直す段（道具付き）の道具の呼び出し（1 つ） */
  const repairCall = (id: string, name: string, declaration: string): RecordedCall => ({
    kind: "tools",
    response: { kind: "toolCalls", toolCalls: [{ id, name, arguments: { declaration } }], usage: undefined },
  });
  /** 直す段（道具付き）の最後の答え（直した宣言） */
  const repairAnswer = (declaration: string): RecordedCall => ({
    kind: "tools",
    response: { kind: "done", declaration: { declaration, disputes: [] }, usage: undefined },
  });
  /** 大きさの生成器の材料の確定した仕様から、`--plan-file` の包みを組む（確認の SHA を中身に合わせる） */
  const envelopeOfMaterial = async (materials: ReturnType<typeof buildSized>): Promise<Record<string, unknown>> => {
    const plan = { ...materials.plan, confirmation: { ...materials.plan.confirmation, sha256: await planDigest(materials.plan) } };
    return {
      schema_version: PLAN_ONLY_RESULT_SCHEMA,
      outcome: "confirmed",
      plan,
      plan_sha256: await planDigest(plan),
      source_sha256: await sha256Hex(materials.source),
      conditions: null,
      stop: null,
    };
  };

  it("(4a) レビュー R4 複数の C3 束と再点検：一気通貫と段の走りの入口の両方で、全束（再点検の束を含む）の意味の点検の要求が表の値で、要求の数が 4 に固定される", async () => {
    const flags = factory.fromPublicV12Flags(factory.V12_PIPELINE_FLAGS);
    // 要件 6（束は 5 件ずつなので C3 は 2 束）・試験 12
    const materials = buildSized(6, 12, flags);
    const envelope = await envelopeOfMaterial(materials);
    const judge = createFakeJudge(materials.adviceAnswers());
    const [entities, fields, behaviors, mapping] = materials.tableResponses();
    const entries = (mapping as { readonly requirements: readonly { readonly requirementId: string }[] }).requirements;
    const headId = materials.ids[0] as string;
    // C3 の 1 回目は先頭の 1 要件を拒否し、C2 の 2 回目はその要件だけを書き直し、C3 の 2 回目（再点検）は全部受理する
    const rejectHead = materials.judgments({ [headId]: ["unnecessary-ownership", materials.textOf(headId)] });
    const rewrites = { requirements: entries.filter((entry) => entry.requirementId === headId) };
    const script = (): RecordedCall[] => [
      structured(entities),
      structured(fields),
      structured(behaviors),
      structured(mapping),
      structured(rejectHead),
      structured(rewrites),
      structured(materials.judgments()),
      structured(materials.t2Response()),
      structured({ declaration: materials.declaration() }),
      structured(materials.judgments()),
    ];
    /** 束ごとに読む口（要求は外側で記録する） */
    const bundled = (calls: readonly RecordedCall[]) => {
      const inner = sequentialClient(calls);
      const wrapped = bundledC2Client(bundledC3Client(bundledT2Client(inner.client)));
      const structuredRequests: LlmStructuredRequest[] = [];
      const client: LlmClient = {
        callStructured: (request) => {
          structuredRequests.push(request);
          return wrapped.callStructured(request);
        },
        callWithTools: (request) => wrapped.callWithTools(request),
      };
      return { client, structuredRequests };
    };
    const runOf = async (execution: "generation" | "stage") => {
      const made = bundled(script());
      const dir = `${directory}/r4a-${execution}`;
      const args = ["--provider", "ollama"];
      const stageArgs = ["--stage-start", "vocabulary", "--stage-end", "judge", "--provider", "ollama"];
      const run =
        execution === "generation"
          ? await runV11aCli({ dir, calls: [], pipeline: "v1.2", args, env: OL_ENV, client: made.client, envelope, source: materials.source, judge })
          : await runStageCli({ dir, args: stageArgs, env: OL_ENV, calls: [], pipeline: "v1.2", client: made.client, envelope, source: materials.source, judge });
      return { run, structuredRequests: made.structuredRequests };
    };
    for (const execution of ["generation", "stage"] as const) {
      const run = await runOf(execution);
      expect(run.run.code, `${execution}: exit ${String(run.run.code)}`).toBe(EXIT_OK);
      const c3 = requestsOf(run.structuredRequests, SEMANTIC_CHECK_SCHEMA_NAME);
      // 1 回目の束 2 + 再点検の部分（書き直した先頭の 1 要件）の束 1（要求の数を等値で固定する。Issue #805）
      expect(c3, execution).toHaveLength(3);
      for (const request of c3) expect(limitOf(request), execution).toBe(32_768);
      // ほかの段（B1）は今の値のまま（上書きを外す変異で赤）
      for (const request of requestsOf(run.structuredRequests, WRITE_V11A_SCHEMA_NAME)) expect(limitOf(request), execution).toBe(maxOutputTokensForEffort("high", "write"));
    }
  });

  it("(4b) レビュー R4 全文修復の継続と次の往復：一気通貫と段の走りの入口の両方で、道具の応答のあとの継続の要求と 2 往復目の要求が表の値で、要求の数が 4 に固定される", async () => {
    // 場所を作れない失敗（閉じる操作を宣言から外した版）は全文の直し（道具付き）へ流れる。
    // 1 往復目は同じ版を返して採られず、2 往復目で通る版を返す（探索型の直しの 2 往復）
    const NO_CLOSE = V11A_YAML.replace("  - name: closeItem\n    entity: item\n    kind: update\n    set:\n      kind: beta\n    when: amount > 0\n", "");
    const script = (): RecordedCall[] => [
      ...v12Head().slice(0, -1),
      structured({ declaration: NO_CLOSE }),
      // 1 往復目：道具の呼び出し → その結果を受けた継続の要求（2 応答目）→ 同じ版（採られない）
      repairCall("call-1", "static-check", NO_CLOSE),
      repairAnswer(NO_CLOSE),
      // 2 往復目：道具の呼び出し → 継続の要求 → 通る版
      repairCall("call-2", "static-check", V11A_YAML),
      repairAnswer(V11A_YAML),
      structured(v11aJudgments()),
    ];
    const runOf = async (execution: "generation" | "stage") => {
      const made = sequentialClient(script());
      const dir = `${directory}/r4b-${execution}`;
      const run =
        execution === "generation"
          ? await runV11aCli({ dir, calls: [], pipeline: "v1.2", args: ["--provider", "ollama"], env: OL_ENV, client: made.client })
          : await runStageCli({ dir, args: ["--stage-start", "vocabulary", "--stage-end", "judge", "--provider", "ollama"], env: OL_ENV, calls: [], pipeline: "v1.2", client: made.client });
      return { run, toolRequests: made.toolRequests };
    };
    for (const execution of ["generation", "stage"] as const) {
      const run = await runOf(execution);
      expect(run.run.code, `${execution}: exit ${String(run.run.code)}`).toBe(EXIT_OK);
      // 2 往復 ×（道具の呼び出し + その結果を受けた継続の要求）= 4 本（要求の数を等値で固定する）
      const limits = run.toolRequests.map((request) => request.maxOutputTokens);
      expect(limits, execution).toEqual([65_536, 65_536, 65_536, 65_536]);
    }
  });
});

// ── OpenRouter の工場の入口の既定（鍵の名前・単価・段の上限の表。Issue #788）──────────────

describe("OpenRouter の工場の入口の既定（鍵の名前・単価・段の上限の表。Issue #788）", () => {
  it("apiKeyEnvOf・ratesOf が OpenRouter の値になり、段の上限の表は渡さない（Ollama の表は openrouter の走りに載らない）", () => {
    expect(apiKeyEnvOf("openrouter")).toBe(OPENROUTER_API_KEY_ENV);
    expect(apiKeyEnvOf("openrouter")).toBe("OPENROUTER_API_KEY");
    expect(ratesOf("openrouter")).toEqual(OPENROUTER_RATES);
    // 既定の単価は OpenAI とも Ollama とも違う（従量課金の値。100 万あたり）
    expect(ratesOf("openrouter")).not.toEqual(DEFAULT_RATES);
    expect(ratesOf("openrouter")).not.toEqual(OLLAMA_RATES);
    expect(OPENROUTER_RATES.inputPerToken).toBeCloseTo(0.042 / 1_000_000, 15);
    expect(OPENROUTER_RATES.cachedInputPerToken).toBeCloseTo(0.018 / 1_000_000, 15);
    expect(OPENROUTER_RATES.cacheWritePerToken).toBeCloseTo(0.042 / 1_000_000, 15);
    expect(OPENROUTER_RATES.outputPerToken).toBeCloseTo(0.3 / 1_000_000, 15);
    // Ollama の段の上限の表は ollama の v1.2 の走りだけ（openrouter には渡さない）
    expect(stageOutputLimitsOf("openrouter", "v1.2")).toBeUndefined();
    for (const pipeline of ["v1", "v1.1a", "v1.2", undefined] as const) {
      expect(stageOutputLimitsOf("openrouter", pipeline), String(pipeline)).toBeUndefined();
    }
  });

  it("--provider openrouter の走りは、選んだ鍵・モデル・provider を makeClient に渡し、単価を OpenRouter の既定にする（Issue #788）", async () => {
    const recording = createRecordingClient(recordedRun());
    const makeClient = vi.fn(() => recording.client);
    const lines: string[] = [];
    const dir = `${directory}-openrouter`;
    const code = await runCli({
      argv: ["--", "request.txt", "--out", dir, "--provider", "openrouter"],
      // ほかの provider の鍵は渡さない（選んだ provider の鍵だけを読む）
      env: { [OPENROUTER_API_KEY_ENV]: "or-FAKE" },
      ...realFileDeps(),
      loadDocuments: async () => [],
      makeClient,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(EXIT_OK);
    expect(makeClient).toHaveBeenCalledWith({
      apiKey: "or-FAKE",
      model: DEFAULT_OPENROUTER_MODEL,
      effort: "high",
      provider: "openrouter",
    });
  });

  it("OPENROUTER_RATES（morph/fp8）の単価で、キャッシュの内訳の混ざった usage の額が試験に固定した額と一致する（推論のトークンを二重に足さない）", () => {
    const usage = { inputTokens: 1000, cachedInputTokens: 200, cacheWriteTokens: 100, outputTokens: 500, reasoningTokens: 300 };
    // morph/fp8 の公開値（100 万あたり。入力 0.042・読み取り 0.018・書き込み 0.042・出力 0.30）から手で計算した固定の額
    const expected = 0.0001872;
    const uncached = 1000 - 200 - 100;
    const cacheWritePerToken = OPENROUTER_RATES.cacheWritePerToken ?? OPENROUTER_RATES.inputPerToken;
    const computed =
      uncached * OPENROUTER_RATES.inputPerToken +
      100 * cacheWritePerToken +
      200 * OPENROUTER_RATES.cachedInputPerToken +
      500 * OPENROUTER_RATES.outputPerToken;
    expect(computed).toBeCloseTo(expected, 15);
    expect(factory.costOfUsageUsd(usage, OPENROUTER_RATES)).toBeCloseTo(expected, 15);
    // 推論のトークンは output_tokens に含まれる（二重に足さない）：reasoning を増やしても額は変わらない
    expect(factory.costOfUsageUsd({ ...usage, reasoningTokens: 999 }, OPENROUTER_RATES)).toBeCloseTo(expected, 15);
    // OpenAI の既定の単価で数えると別の額になる（単価の取り違えが額に出る）
    expect(factory.costOfUsageUsd(usage, DEFAULT_RATES)).not.toBeCloseTo(expected, 15);
  });
});

// ── OpenRouter の client を作る 3 経路が、既定でない deps.rates を優先する（(3) の会計。Issue #788 レビュー R5）──

describe("OpenRouter の client を作る 3 経路は、既定でない deps.rates を優先する（(3) の会計。Issue #788 レビュー R5）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 既定（`OPENROUTER_RATES`）と 4 欄とも違う、注入する単価（優先が効けばこれが走りに載る） */
  const INJECTED_RATES = {
    inputPerToken: 11 / 1_000_000,
    cachedInputPerToken: 12 / 1_000_000,
    cacheWritePerToken: 13 / 1_000_000,
    outputPerToken: 14 / 1_000_000,
  };
  const OR_KEY_ENV = { [OPENROUTER_API_KEY_ENV]: "or-FAKE" } as const;

  /** 走りの入力へ渡った rates を捕まえる（3 経路のどれでも）。偽物の fetch は 400 を返し、走りはすぐ止まる */
  async function capturedRun(input: {
    readonly name: string;
    readonly args: readonly string[];
    readonly readFile: (path: string) => Promise<string>;
    readonly documents: readonly { readonly name: string; readonly text: string }[];
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly rates?: typeof INJECTED_RATES;
  }) {
    const tap = wireTap();
    const generation = vi.spyOn(runModule, "runGeneration");
    const v11aGeneration = vi.spyOn(v11aRunModule, "runGenerationV11a");
    const stageRun = vi.spyOn(v11aRunModule, "runStageRangeV11a");
    const planRun = vi.spyOn(planRunModule, "runPlan");
    const clients: LlmClient[] = [];
    const llmJudges: { readonly client: LlmClient; readonly model: string; readonly judge: Judge }[] = [];
    const jev = vi.fn((_options: { apiKey: string }) => fakeJudge("jev"));
    const llmJudge = vi.fn((options: { client: LlmClient; model: string }) => {
      const judge = fakeJudge("llm");
      llmJudges.push({ ...options, judge });
      return judge;
    });
    const code = await runCli({
      argv: ["--", "request.txt", "--out", `${directory}/r5-${input.name}`, ...input.args],
      env: { ...OR_KEY_ENV, ...input.env },
      readFile: input.readFile,
      writeFile: async () => {},
      makeDirectory: async () => {},
      loadDocuments: async () => input.documents,
      makeClient: (options) => {
        const client = createOpenRouterLlmClient({
          apiKey: options.apiKey,
          model: options.model,
          effort: options.effort,
          fetch: tap.fetch,
          ...(options.envelope === undefined ? {} : { envelope: options.envelope }),
        });
        clients.push(client);
        return client;
      },
      makeJevJudge: jev,
      makeLlmJudge: llmJudge,
      now: () => 0,
      rates: input.rates ?? INJECTED_RATES,
      log: () => {},
      logError: () => {},
    });
    const rateOf = (spy: { readonly mock: { readonly calls: readonly unknown[][] } }) =>
      spy.mock.calls.length === 0 ? undefined : (spy.mock.calls[0]![0] as { readonly rates: unknown }).rates;
    return {
      code,
      tap,
      clients,
      jev,
      llmJudges,
      planRun,
      generation: rateOf(generation),
      v11aGeneration: rateOf(v11aGeneration),
      stageRun: rateOf(stageRun),
    };
  }

  it("通常の Build（runCli）は、--provider openrouter でも注入した deps.rates を使う（既定の OPENROUTER_RATES ではない）", async () => {
    const r = await capturedRun({ name: "build", args: ["--provider", "openrouter"], readFile: async () => SOURCE_TEXT, documents: [] });
    expect(r.generation, "通常の Build が走りを呼んでいない").toEqual(INJECTED_RATES);
    expect(r.generation).not.toEqual(OPENROUTER_RATES);
  });

  it("--plan-file の v1 の Build も注入した deps.rates を使う", async () => {
    const planPath = `${directory}/r5-plan-v1.json`;
    const planText = JSON.stringify(await v11aEnvelope());
    const r = await capturedRun({
      name: "plan-file-v1",
      args: ["--provider", "openrouter", "--pipeline", "v1", "--plan-file", planPath],
      readFile: async (path) => (path === planPath ? planText : V11A_SOURCE),
      documents: FIXTURE_DOCUMENTS,
    });
    expect(r.generation, "--plan-file の v1 の Build が走りを呼んでいない").toEqual(INJECTED_RATES);
    expect(r.generation).not.toEqual(OPENROUTER_RATES);
  });

  it("--plan-file の v1.1a の Build も注入した deps.rates を使う", async () => {
    const planPath = `${directory}/r5-plan-v11a.json`;
    const planText = JSON.stringify(await v11aEnvelope());
    const r = await capturedRun({
      name: "plan-file-v11a",
      args: ["--provider", "openrouter", "--pipeline", "v1.1a", "--plan-file", planPath],
      readFile: async (path) => (path === planPath ? planText : V11A_SOURCE),
      documents: FIXTURE_DOCUMENTS,
    });
    expect(r.v11aGeneration, "--plan-file の v1.1a の Build が走りを呼んでいない").toEqual(INJECTED_RATES);
    expect(r.v11aGeneration).not.toEqual(OPENROUTER_RATES);
  });

  it("段の走りも注入した deps.rates を使う", async () => {
    const planPath = `${directory}/r5-stage.json`;
    const planText = JSON.stringify(await v11aEnvelope());
    const r = await capturedRun({
      name: "stage",
      args: [
        "--provider",
        "openrouter",
        "--pipeline",
        "v1.1a",
        "--plan-file",
        planPath,
        "--stage-start",
        "name-table",
        "--stage-end",
        "semantic-check",
      ],
      readFile: async (path) => (path === planPath ? planText : V11A_SOURCE),
      documents: FIXTURE_DOCUMENTS,
    });
    expect(r.stageRun, "段の走りが走りを呼んでいない").toEqual(INJECTED_RATES);
    expect(r.stageRun).not.toEqual(OPENROUTER_RATES);
  });

  it("予約が上限を超える要求は、fetch を 1 回も送らない（注入した deps.rates で見積もる）", async () => {
    const r = await capturedRun({ name: "tiny-budget", args: ["--provider", "openrouter", "--budget", "0.0000001"], readFile: async () => SOURCE_TEXT, documents: [] });
    expect(r.generation, "通常の Build が走りを呼んでいない").toEqual(INJECTED_RATES);
    expect(r.tap.hits, "予約が上限を超えたのに fetch を送った").toHaveLength(0);
  });

  it("Jev の鍵がある構成では、主は Jev・落とし先と再点検は同じ OpenRouter の client（注入した rates を載せる）", async () => {
    const r = await capturedRun({
      name: "jev",
      args: ["--provider", "openrouter", "--plan-only", "--answers", "answers.json"],
      readFile: async (path) => (path === "answers.json" ? "{}" : SOURCE_TEXT),
      documents: [],
      env: { [JEV_API_KEY_ENV]: "jev-FAKE" },
    });
    // 主は Jev（鍵は手元の入口だけが読み、adapter には渡らない）
    expect(r.jev).toHaveBeenCalledTimes(1);
    expect(r.jev.mock.calls[0]![0]).toEqual({ apiKey: "jev-FAKE" });
    // 落とし先と再点検は、同じ OpenRouter の client とモデル（注入した deps.rates を載せた client）
    expect(r.llmJudges).toHaveLength(1);
    expect(r.clients).toHaveLength(1);
    expect(r.llmJudges[0]!.client).toBe(r.clients[0]);
    expect(r.llmJudges[0]!.model).toBe(DEFAULT_OPENROUTER_MODEL);
    // Plan の再点検も同じ LLM の判定
    expect(r.planRun).toHaveBeenCalledTimes(1);
    expect(r.planRun.mock.calls[0]![0].recheckJudge).toBe(r.llmJudges[0]!.judge);
    expect(r.planRun.mock.calls[0]![0].judge).toBeDefined();
    // Jev の鍵は Jev の adapter にだけ渡る（Jev の会計は今のまま。LLM の会計は Plan にも注入した rates で数える）
    expect(r.planRun.mock.calls[0]![0].rates).toEqual(INJECTED_RATES);
  });
});

// ── Jev の主・落とし先・再点検の会計（JEV_RATES と注入した LLM の単価。Issue #788 レビュー 79C R5）──
//
// 偽の応答で Jev の主の成功・Jev の失敗の後の LLM（落とし先）・LLM の再点検まで**実際に到達**させ、
// 予約額（max(Jev, LLM)）・精算額（Jev は JEV_RATES の入力だけ、LLM は注入した単価）・残高を、試験に書いた
// 独立の固定値で確かめる。判定が 1 回も呼ばれない構成では通らない（呼び出しの回数も固定する）。

describe("Jev の主・落とし先・再点検の会計（JEV_RATES と注入した LLM の単価。Issue #788 レビュー 79C R5）", () => {
  /** 注入する LLM の単価（4 欄とも既定と違う） */
  const LLM_RATES = {
    inputPerToken: 11 / 1_000_000,
    cachedInputPerToken: 12 / 1_000_000,
    cacheWritePerToken: 13 / 1_000_000,
    outputPerToken: 14 / 1_000_000,
  };
  const BUDGET_USD = 1;
  /** Jev が申告する入力のトークン数（出力は無料） */
  const JEV_INPUT_TOKENS = 120;
  const JEV_SUCCESS = { answers: { q: { noul: 0.5 } }, model: "jev-1.13.0", usage: { input_tokens: JEV_INPUT_TOKENS } };
  /** LLM（OpenRouter の client）が返す Responses API の応答（入力 200・出力 50） */
  const LLM_SUCCESS = {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ answers: { q: { noul: 0.5 } } }) }] }],
    usage: {
      input_tokens: 200,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  const REQUEST: JudgeRequest = { state: {}, questions: { q: { kind: "noul", instructions: "問い" } } };
  // 独立の固定値（JEV_RATES と LLM_RATES から手で計算した額）
  //   予約 = max(Jev: 0 + 2048*0, LLM: 66*13/1e6 + 2048*14/1e6) = 0.02953
  //   精算（Jev）= 120 * 0.042/1e6 = 0.00000504（入力だけ。出力は無料）
  //   精算（LLM）= 200 * 11/1e6 + 50 * 14/1e6 = 0.0029
  const RESERVATION_USD = 0.02953;
  const JEV_COST_USD = 0.00000504;
  const LLM_COST_USD = 0.0029;

  const judgeJsonResponse = (payload: unknown): Response =>
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

  /** 偽の Jev と LLM（OpenRouter の client）を、同じ予算の包み（同じ台帳）に通す */
  function setup(jevResponds: () => Response) {
    const budget = new JobBudget(BUDGET_USD);
    const seen = { jev: 0, llm: 0, reservedAtJev: [] as number[], reservedAtLlm: [] as number[] };
    const jevFetch = async (): Promise<Response> => {
      seen.jev += 1;
      seen.reservedAtJev.push(budget.reservedUsd);
      return jevResponds();
    };
    const llmFetch = async (): Promise<Response> => {
      seen.llm += 1;
      seen.reservedAtLlm.push(budget.reservedUsd);
      return judgeJsonResponse(LLM_SUCCESS);
    };
    const jev = createJevJudge({ apiKey: "jev-FAKE", fetch: jevFetch, sleep: async () => {} });
    const llm = createLlmJudge({
      client: createOpenRouterLlmClient({ apiKey: "or-FAKE", model: DEFAULT_OPENROUTER_MODEL, fetch: llmFetch }),
      model: DEFAULT_OPENROUTER_MODEL,
    });
    const budgeted = createBudgetedJudge({
      judge: createFallbackJudge({ primary: jev, fallback: llm }),
      budget,
      rates: LLM_RATES,
      recheck: llm,
    });
    return { budget, budgeted, seen };
  }

  it("固定値の前提：Jev の単価は出力が無料・LLM 判定の出力の上界は 2048", () => {
    expect(JEV_RATES.outputPerToken).toBe(0);
    expect(DEFAULT_LLM_JUDGE_MAX_OUTPUT_TOKENS).toBe(2_048);
  });

  it("Jev の主が成功：予約は max(Jev, LLM)・精算は JEV_RATES（入力だけ）・残高が合い、判定は Jev 1 回・LLM 0 回", async () => {
    const { budget, budgeted, seen } = setup(() => judgeJsonResponse(JEV_SUCCESS));
    const response = await budgeted.judge(REQUEST);
    expect(response.answeredBy).toBe("jev");
    // 判定が実際に呼ばれた（Jev 1 回・LLM 0 回）
    expect([seen.jev, seen.llm]).toEqual([1, 0]);
    // 予約額（呼ぶ前。Jev と LLM の見積もりの大きい方）
    expect(seen.reservedAtJev).toHaveLength(1);
    expect(seen.reservedAtJev[0]).toBeCloseTo(RESERVATION_USD, 15);
    // 精算額（JEV_RATES の入力だけ）と残高
    expect(budget.spentUsd).toBeCloseTo(JEV_COST_USD, 15);
    expect(budget.remainingUsd).toBeCloseTo(BUDGET_USD - JEV_COST_USD, 15);
    expect(budget.reservedUsd).toBeCloseTo(0, 15);
    expect(budgeted.callsByAdapter).toEqual({ jev: 1, llm: 0, fake: 0 });
    expect(budgeted.attemptsByAdapter).toEqual({ jev: 1, llm: 0, fake: 0, unknown: 0 });
  });

  it("Jev が失敗したあと LLM（落とし先）が答える：精算は注入した LLM の単価・残高が合い、判定は Jev 1 回・LLM 1 回", async () => {
    const { budget, budgeted, seen } = setup(() => new Response(JSON.stringify({ error: { type: "server_error" } }), { status: 500 }));
    const response = await budgeted.judge(REQUEST);
    expect(response.answeredBy).toBe("llm");
    // 主（Jev）1 回・落とし先（LLM）1 回
    expect([seen.jev, seen.llm]).toEqual([1, 1]);
    expect(seen.reservedAtJev[0]).toBeCloseTo(RESERVATION_USD, 15);
    expect(seen.reservedAtLlm[0]).toBeCloseTo(RESERVATION_USD, 15);
    // 精算額（注入した LLM の単価）と残高
    expect(budget.spentUsd).toBeCloseTo(LLM_COST_USD, 15);
    expect(budget.remainingUsd).toBeCloseTo(BUDGET_USD - LLM_COST_USD, 15);
    expect(budget.reservedUsd).toBeCloseTo(0, 15);
    expect(budgeted.callsByAdapter).toEqual({ jev: 0, llm: 1, fake: 0 });
    expect(budgeted.attemptsByAdapter).toEqual({ jev: 1, llm: 1, fake: 0, unknown: 0 });
  });

  it("LLM の再点検（落とし先の口）：Jev を呼ばず LLM が答え、同じ予算に注入した LLM の単価で積まれる", async () => {
    const { budget, budgeted, seen } = setup(() => judgeJsonResponse(JEV_SUCCESS));
    const response = await budgeted.fallback!.judge(REQUEST);
    expect(response.answeredBy).toBe("llm");
    expect([seen.jev, seen.llm]).toEqual([0, 1]);
    expect(seen.reservedAtLlm[0]).toBeCloseTo(RESERVATION_USD, 15);
    expect(budget.spentUsd).toBeCloseTo(LLM_COST_USD, 15);
    expect(budget.remainingUsd).toBeCloseTo(BUDGET_USD - LLM_COST_USD, 15);
    expect(budget.reservedUsd).toBeCloseTo(0, 15);
    expect(budgeted.callsByAdapter).toEqual({ jev: 0, llm: 1, fake: 0 });
  });
});

// ── 段ごとのモデルの単価（`--stage-model`。Issue #829）────────────────────────────
//
// (5) 条件の記録の位置・順・有無を条件どうしで直接比べる（Build だけと段の走りの両方）。
// (7) 段の走り（vocabulary..semantic-check・test-spec..test-spec・write..judge）でも要求・費用・条件が成り立つ。
// (9) 走りのモデルの単価を入口で引く（通常の v1・Build だけ・段の走り）。(6)(10) 不変の対象はバイト列で同じ。

const STAGE_MODEL_TERRA = "gpt-6.1-terra";

/** 1 回の構造化出力の費用（記録の usage は `structured` の既定。Issue #829） */
const recordedCost = (rates: TokenRates): number => costOfUsageUsd(RECORDED_USAGE, rates);

/** 打ち切りの合図を除く（要求の列を base と比べる。Issue #829） */
const withoutCallSignal = ({ signal: _signal, ...rest }: LlmStructuredRequest) => rest;

/** 条件から 1 欄を除く（欄を除けば付けない走りと条件が同じ、を直接比べる。Issue #829） */
const withoutCondition = (conditions: Record<string, unknown>, key: string): Record<string, unknown> => {
  const { [key]: _omitted, ...rest } = conditions;
  return rest;
};

/** 費用・残り・予約の値（とそれを写す欄）を除く（走りの単価の違いで変わるのはこれだけ。Issue #829） */
const withoutCostAmounts = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutCostAmounts);
  if (typeof value !== "object" || value === null) return value;
  const omit = new Set(["provider_cost_usd", "budget_remaining_usd", "budget_reserved_usd"]);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !omit.has(key))
      .map(([key, inner]) => [key, withoutCostAmounts(inner)]),
  );
};

/** 書いたファイルの本文から、費用・残り・予約の値だけを除く（JSON でなければ本文のまま。Issue #829） */
const withoutCostFromText = (text: string): string => {
  try {
    return JSON.stringify(withoutCostAmounts(JSON.parse(text) as unknown));
  } catch {
    return text;
  }
};

describe("(5) 条件の記録の stage_models の位置・順・有無（Issue #829）", () => {
  it("(5) Build だけの記録：stage_models は stage_efforts の直後・最後に載り、欄を除けば付けない走りと条件が同じ", async () => {
    const calls = (): RecordedCall[] => [...v12Head(), structured(v11aJudgments())];
    const plain = await runV11aCli({ dir: `${directory}/sm-cond-build-plain`, calls: calls(), pipeline: "v1.2", args: ["--budget", "1.00"] });
    const effort = await runV11aCli({
      dir: `${directory}/sm-cond-build-effort`,
      calls: calls(),
      pipeline: "v1.2",
      args: ["--budget", "1.00", "--stage-effort", "semantic-check=low"],
    });
    const model = await runV11aCli({
      dir: `${directory}/sm-cond-build-model`,
      calls: calls(),
      pipeline: "v1.2",
      args: ["--budget", "1.00", "--stage-model", `test-spec=${STAGE_MODEL_TERRA}`, "--stage-model", `vocabulary=${DEFAULT_OPENAI_MODEL}`],
    });
    const both = await runV11aCli({
      dir: `${directory}/sm-cond-build-both`,
      calls: calls(),
      pipeline: "v1.2",
      args: [
        "--budget",
        "1.00",
        "--stage-effort",
        "semantic-check=low",
        "--stage-model",
        `test-spec=${STAGE_MODEL_TERRA}`,
        "--stage-model",
        `vocabulary=${DEFAULT_OPENAI_MODEL}`,
      ],
    });
    for (const run of [plain, effort, model, both]) expect(run.code).toBe(EXIT_OK);

    // 有無
    expect(plain.record.conditions).not.toHaveProperty("stage_models");
    expect(effort.record.conditions).not.toHaveProperty("stage_models");
    // 位置・順（stage_efforts の直後。ollama の欄が無いので末尾）
    const bothKeys = Object.keys(both.record.conditions);
    expect(bothKeys.indexOf("stage_models")).toBe(bothKeys.indexOf("stage_efforts") + 1);
    expect(bothKeys.at(-1)).toBe("stage_models");
    expect(Object.keys(effort.record.conditions).at(-1)).toBe("stage_efforts");
    expect(Object.keys(model.record.conditions).at(-1)).toBe("stage_models");
    // 段 → モデルは付けた順
    expect(model.record.conditions["stage_models"]).toEqual({ "test-spec": STAGE_MODEL_TERRA, vocabulary: DEFAULT_OPENAI_MODEL });
    expect(Object.keys(model.record.conditions["stage_models"] as object)).toEqual(["test-spec", "vocabulary"]);
    // 欄を除けば、付けない走り（モデルだけ）／effort だけの走り（併記）と条件が同じ
    expect(withoutCondition(model.record.conditions, "stage_models")).toEqual(plain.record.conditions);
    expect(withoutCondition(both.record.conditions, "stage_models")).toEqual(effort.record.conditions);
    // Ollama の走りは今のまま：stage_models を持たず、ollama の欄が末尾（宣言した並びの最後）
    const ollama = await runV11aCli({
      dir: `${directory}/sm-cond-build-ollama`,
      calls: calls(),
      pipeline: "v1.2",
      env: { [OLLAMA_API_KEY_ENV]: "ol-FAKE" },
      args: ["--budget", "1.00", "--provider", "ollama", "--stage-effort", "semantic-check=low"],
    });
    expect(ollama.code).toBe(EXIT_OK);
    expect(ollama.record.conditions).not.toHaveProperty("stage_models");
    expect(Object.keys(ollama.record.conditions).at(-1)).toBe("ollama_stage_output_limits");
  });

  it("(5) 段の走りの記録：stage_models は stage_efforts の直後・最後に載り、欄を除けば付けない走りと条件が同じ", async () => {
    const baseArgs = ["--stage-start", "vocabulary", "--stage-end", "semantic-check", "--budget", "1.00"];
    const calls = (): RecordedCall[] => v12Head().slice(0, 5);
    const plainDir = `${directory}/sm-cond-stage-plain`;
    const effortDir = `${directory}/sm-cond-stage-effort`;
    const modelDir = `${directory}/sm-cond-stage-model`;
    const bothDir = `${directory}/sm-cond-stage-both`;
    const plain = await runStageCli({ dir: plainDir, args: baseArgs, calls: calls(), pipeline: "v1.2" });
    const effort = await runStageCli({
      dir: effortDir,
      args: [...baseArgs, "--stage-effort", "semantic-check=low"],
      calls: calls(),
      pipeline: "v1.2",
    });
    const model = await runStageCli({
      dir: modelDir,
      args: [...baseArgs, "--stage-model", `semantic-check=${STAGE_MODEL_TERRA}`],
      calls: calls(),
      pipeline: "v1.2",
    });
    const both = await runStageCli({
      dir: bothDir,
      args: [...baseArgs, "--stage-effort", "semantic-check=low", "--stage-model", `semantic-check=${STAGE_MODEL_TERRA}`],
      calls: calls(),
      pipeline: "v1.2",
    });
    for (const run of [plain, effort, model, both]) expect(run.code).toBe(EXIT_OK);
    const conditionsOf = async (dir: string): Promise<Record<string, unknown>> =>
      (await stageRecordOf(dir))["conditions"] as Record<string, unknown>;
    const plainC = await conditionsOf(plainDir);
    const effortC = await conditionsOf(effortDir);
    const modelC = await conditionsOf(modelDir);
    const bothC = await conditionsOf(bothDir);

    expect(plainC).not.toHaveProperty("stage_models");
    expect(effortC).not.toHaveProperty("stage_models");
    const bothKeys = Object.keys(bothC);
    expect(bothKeys.indexOf("stage_models")).toBe(bothKeys.indexOf("stage_efforts") + 1);
    expect(bothKeys.at(-1)).toBe("stage_models");
    expect(Object.keys(effortC).at(-1)).toBe("stage_efforts");
    expect(Object.keys(modelC).at(-1)).toBe("stage_models");
    expect(modelC["stage_models"]).toEqual({ "semantic-check": STAGE_MODEL_TERRA });
    expect(withoutCondition(modelC, "stage_models")).toEqual(plainC);
    expect(withoutCondition(bothC, "stage_models")).toEqual(effortC);
  });
});

describe("(7) 段の走りでも (1)(3)(5) が成り立つ（Issue #829）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 段の走りの費用（`runStageRangeV11a` が返す `costUsd`。spy で採る） */
  async function stageCost(
    spy: { readonly mock: { readonly results: readonly { readonly value: unknown }[] } },
    index: number,
  ): Promise<number> {
    const value = await (spy.mock.results[index]!.value as Promise<{ readonly costUsd: number }>);
    return value.costUsd;
  }

  it("(7) vocabulary..semantic-check：C3 の要求だけ terra・effort high。費用は段ごとの手計算の和。条件に stage_models", async () => {
    const spy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
    const dir = `${directory}/sm-stage-range-c3`;
    const run = await runStageCli({
      dir,
      args: [
        "--stage-start",
        "vocabulary",
        "--stage-end",
        "semantic-check",
        "--budget",
        "1.00",
        "--stage-effort",
        "semantic-check=high",
        "--stage-model",
        `semantic-check=${STAGE_MODEL_TERRA}`,
      ],
      calls: v12Head().slice(0, 5),
      pipeline: "v1.2",
    });
    expect(run.code).toBe(EXIT_OK);
    const c3 = run.structuredRequests.filter((request) => request.schemaName === SEMANTIC_CHECK_SCHEMA_NAME);
    const others = run.structuredRequests.filter((request) => request.schemaName !== SEMANTIC_CHECK_SCHEMA_NAME);
    expect(c3.length).toBeGreaterThan(0);
    for (const request of c3) {
      expect(request.model).toBe(STAGE_MODEL_TERRA);
      expect(request.effort).toBe("high");
      expect(request.maxOutputTokens).toBe(maxOutputTokensForEffort("high", "semantic-check"));
    }
    for (const request of others) {
      expect(request.model).toBeUndefined();
      expect(request.effort).toBeUndefined();
    }
    expect(await stageCost(spy, 0)).toBeCloseTo(c3.length * recordedCost(TERRA_RATES) + others.length * recordedCost(DEFAULT_RATES), 12);
    const conditions = (await stageRecordOf(dir))["conditions"] as Record<string, unknown>;
    expect(conditions["stage_models"]).toEqual({ "semantic-check": STAGE_MODEL_TERRA });
    expect(Object.keys(conditions).at(-1)).toBe("stage_models");
  });

  it("(7) test-spec..test-spec：T2 の要求だけ terra・effort high。費用と条件も成り立つ", async () => {
    const source = `${directory}/sm-stage-range-source`;
    await runV11aCli({ dir: source, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2", args: ["--budget", "1.00"] });
    const spy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
    const dir = `${directory}/sm-stage-range-t2`;
    const run = await runStageCli({
      dir,
      args: [
        "--stage-start",
        "test-spec",
        "--stage-end",
        "test-spec",
        "--stage-input",
        `${source}/${stageCheckpointFile("t1-t2")}`,
        "--budget",
        "1.00",
        "--stage-effort",
        "test-spec=high",
        "--stage-model",
        `test-spec=${STAGE_MODEL_TERRA}`,
      ],
      calls: [structured(v11aRenamed(v12TestSpec()))],
      pipeline: "v1.2",
    });
    expect(run.code).toBe(EXIT_OK);
    const t2 = run.structuredRequests.filter((request) => request.schemaName === TEST_SPEC_SCHEMA_NAME);
    expect(t2).toHaveLength(1);
    expect(t2[0]?.model).toBe(STAGE_MODEL_TERRA);
    expect(t2[0]?.effort).toBe("high");
    expect(t2[0]?.maxOutputTokens).toBe(maxOutputTokensForEffort("high", "test-spec"));
    expect(await stageCost(spy, 0)).toBeCloseTo(recordedCost(TERRA_RATES), 12);
    const conditions = (await stageRecordOf(dir))["conditions"] as Record<string, unknown>;
    expect(conditions["stage_models"]).toEqual({ "test-spec": STAGE_MODEL_TERRA });
    expect(Object.keys(conditions).at(-1)).toBe("stage_models");
  });

  it("(7) write..judge：B1 の要求だけ terra。費用と条件も成り立つ", async () => {
    const source = `${directory}/sm-stage-range-source-b1`;
    await runV11aCli({ dir: source, calls: [...v12Head(), structured(v11aJudgments())], pipeline: "v1.2", args: ["--budget", "1.00"] });
    const spy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
    const dir = `${directory}/sm-stage-range-b1`;
    const run = await runStageCli({
      dir,
      args: [
        "--stage-start",
        "write",
        "--stage-end",
        "judge",
        "--stage-input",
        `${source}/${stageCheckpointFile("t2-b1")}`,
        "--budget",
        "1.00",
        "--stage-model",
        `write=${STAGE_MODEL_TERRA}`,
      ],
      calls: [structured({ declaration: V11A_YAML }), structured(v11aJudgments())],
      pipeline: "v1.2",
    });
    expect(run.code).toBe(EXIT_OK);
    const b1 = run.structuredRequests.filter((request) => request.schemaName === WRITE_V11A_SCHEMA_NAME);
    expect(b1.length).toBeGreaterThan(0);
    for (const request of b1) expect(request.model).toBe(STAGE_MODEL_TERRA);
    const others = run.structuredRequests.filter((request) => request.schemaName !== WRITE_V11A_SCHEMA_NAME);
    for (const request of others) expect(request.model).toBeUndefined();
    expect(await stageCost(spy, 0)).toBeCloseTo(b1.length * recordedCost(TERRA_RATES) + others.length * recordedCost(DEFAULT_RATES), 12);
    const conditions = (await stageRecordOf(dir))["conditions"] as Record<string, unknown>;
    expect(conditions["stage_models"]).toEqual({ write: STAGE_MODEL_TERRA });
    expect(Object.keys(conditions).at(-1)).toBe("stage_models");
  });
});

/** 通常の v1 の入口を 1 回流す（偽物の LLM。`rates` で直す前の単価を差し込む。Issue #829） */
async function runV1ModelEntry(input: {
  readonly dir: string;
  readonly budget: string;
  readonly model: string;
  readonly rates?: TokenRates;
  readonly calls?: readonly RecordedCall[];
}) {
  const recording = createRecordingClient(input.calls ?? recordedRun());
  const lines: string[] = [];
  const written: string[] = [];
  const code = await runCli({
    argv: ["--", "request.txt", "--out", input.dir, "--model", input.model, "--budget", input.budget],
    env: { [API_KEY_ENV]: "sk-FAKE" },
    readFile: async () => SOURCE_TEXT,
    writeFile: async (path, text) => {
      written.push(path.slice(input.dir.length + 1));
      await fs.writeFile(path, text, "utf8");
    },
    makeDirectory: async (path) => {
      await fs.mkdir(path, { recursive: true });
    },
    loadDocuments: async () => [],
    makeClient: () => recording.client,
    now: () => 0,
    ...(input.rates === undefined ? {} : { rates: input.rates }),
    log: (line) => lines.push(line),
  });
  const summary = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  return { code, summary, recording, written };
}

describe("(9) model-rate:v1-and-plan：走りのモデルの単価を入口で引く（Issue #829）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("(9) 通常の v1：予約と精算が terra の単価。要求の列は base とバイト列で同じ、差は費用と残り（とそれを写す要約）だけ", async () => {
    const fixedDir = `${directory}/sm-entry-v1-fixed`;
    const baseDir = `${directory}/sm-entry-v1-base`;
    const fixed = await runV1ModelEntry({ dir: fixedDir, model: STAGE_MODEL_TERRA, budget: "1.00" });
    const base = await runV1ModelEntry({
      dir: baseDir,
      model: STAGE_MODEL_TERRA,
      budget: "1.00",
      rates: DEFAULT_RATES,
    });
    expect(fixed.code).toBe(EXIT_OK);
    expect(base.code).toBe(EXIT_OK);
    // 要求の列は base とバイト列で同じ（走りのモデルは adapter の設定で、要求には載らない）
    expect(fixed.recording.structured.map(withoutCallSignal)).toEqual(base.recording.structured.map(withoutCallSignal));
    const n = fixed.recording.structured.length;
    expect(n).toBe(base.recording.structured.length);
    expect(Number(fixed.summary["provider_cost_usd"])).toBeCloseTo(n * recordedCost(TERRA_RATES), 12);
    expect(Number(base.summary["provider_cost_usd"])).toBeCloseTo(n * recordedCost(DEFAULT_RATES), 12);
    expect(Number(base.summary["provider_cost_usd"])).toBeCloseTo(Number(fixed.summary["provider_cost_usd"]) / 10, 12);
    expect(Number(fixed.summary["budget_remaining_usd"])).toBeCloseTo(1 - n * recordedCost(TERRA_RATES), 12);
    expect(Number(base.summary["budget_remaining_usd"])).toBeCloseTo(1 - n * recordedCost(DEFAULT_RATES), 12);
    // 書いたファイルの差は、費用・残り・予約（とそれを写す欄・SHA）だけである
    expect(fixed.written).toEqual(base.written);
    for (const path of fixed.written) {
      const fixedText = (await fs.readFile(`${fixedDir}/${path}`, "utf8")).replaceAll(fixedDir, "<out>");
      const baseText = (await fs.readFile(`${baseDir}/${path}`, "utf8")).replaceAll(baseDir, "<out>");
      if (path === BUNDLE_MANIFEST_FILE) {
        const fixedManifest = JSON.parse(fixedText) as { readonly files: readonly { readonly path: string; readonly sha256: string; readonly size_bytes: number }[] };
        const baseManifest = JSON.parse(baseText) as { readonly files: readonly { readonly path: string; readonly sha256: string; readonly size_bytes: number }[] };
        expect(fixedManifest.files.map((file) => file.path)).toEqual(baseManifest.files.map((file) => file.path));
        for (const file of fixedManifest.files) {
          // 費用を写す要約の SHA と大きさだけが変わる（その他の納品物の SHA は同じ）
          if (file.path === "artifacts/summary.json") continue;
          expect(file).toEqual(baseManifest.files.find((other) => other.path === file.path));
        }
      } else if (path === "artifacts/summary.json") {
        // 要約の差は、費用・残り・予約の値だけ
        expect(withoutCostFromText(fixedText), path).toBe(withoutCostFromText(baseText));
      } else {
        expect(fixedText, path).toBe(baseText);
      }
    }
  });

  it("(9) 予算で止まる台本：terra の予約で始まらない呼び出しと not_started.budget。同じ予算で base は始まる", async () => {
    // 最初の要求の入力の上界から、luna の予約と terra の予約の中間の予算を作る（予約の式は変えない）
    const probe = await runV1ModelEntry({ dir: `${directory}/sm-entry-v1-probe`, model: STAGE_MODEL_TERRA, budget: "1.00" });
    const first = probe.recording.structured[0];
    if (first === undefined) throw new Error("前提が壊れた：最初の要求が無い");
    const inputTokens = callModule.estimateInputUpperBoundTokens(callModule.structuredInputParts(first));
    const lunaMax = estimateMaxCostUsd({ inputTokens, maxOutputTokens: first.maxOutputTokens, rates: DEFAULT_RATES });
    const terraMax = estimateMaxCostUsd({ inputTokens, maxOutputTokens: first.maxOutputTokens, rates: TERRA_RATES });
    const budget = String((lunaMax + terraMax) / 2);
    const blocked = await runV1ModelEntry({ dir: `${directory}/sm-entry-v1-blocked`, model: STAGE_MODEL_TERRA, budget });
    const allowed = await runV1ModelEntry({
      dir: `${directory}/sm-entry-v1-allowed`,
      model: STAGE_MODEL_TERRA,
      budget,
      rates: DEFAULT_RATES,
    });
    expect(blocked.code).toBe(EXIT_RUN_FAILED);
    expect(blocked.recording.structured).toHaveLength(0);
    expect(Number(blocked.summary["provider_cost_usd"])).toBe(0);
    const blockedStages = blocked.summary["stages"] as readonly { readonly attempts: { readonly not_started: { readonly budget: number } } }[];
    expect(blockedStages.some((stage) => stage.attempts.not_started.budget > 0)).toBe(true);
    // 予算を緩めていない：同じ予算で base は最初の呼び出しを始める
    expect(allowed.recording.structured.length).toBeGreaterThan(0);
  });

  it("(9) model-rate:build-and-stage：Build だけ（v1.1a・v1.2）でも terra の単価で予約・精算し、要求は base と同じ", async () => {
    const cases = [
      { pipeline: "v1.1a" as const, calls: (): RecordedCall[] => [...v11aHead(), structured(v11aJudgments())] },
      { pipeline: "v1.2" as const, calls: (): RecordedCall[] => [...v12Head(), structured(v11aJudgments())] },
    ];
    for (const entry of cases) {
      const fixed = await runV11aCli({
        dir: `${directory}/sm-entry-build-${entry.pipeline}-fixed`,
        calls: entry.calls(),
        pipeline: entry.pipeline,
        args: ["--model", STAGE_MODEL_TERRA, "--budget", "1.00"],
      });
      const base = await runV11aCli({
        dir: `${directory}/sm-entry-build-${entry.pipeline}-base`,
        calls: entry.calls(),
        pipeline: entry.pipeline,
        args: ["--model", STAGE_MODEL_TERRA, "--budget", "1.00"],
        rates: DEFAULT_RATES,
      });
      expect(fixed.code).toBe(EXIT_OK);
      expect(base.code).toBe(EXIT_OK);
      expect(fixed.recording.structured.map(withoutCallSignal)).toEqual(base.recording.structured.map(withoutCallSignal));
      const n = fixed.recording.structured.length;
      expect(n).toBe(base.recording.structured.length);
      expect(Number(fixed.summary["provider_cost_usd"])).toBeCloseTo(n * recordedCost(TERRA_RATES), 12);
      expect(Number(base.summary["provider_cost_usd"])).toBeCloseTo(n * recordedCost(DEFAULT_RATES), 12);
      expect(Number(fixed.summary["budget_remaining_usd"])).toBeCloseTo(1 - n * recordedCost(TERRA_RATES), 12);
    }
  });

  it("(9) model-rate:build-and-stage：段の走りの入口でも terra の単価で予約・精算し、要求は base と同じ", async () => {
    const spy = vi.spyOn(v11aRunModule, "runStageRangeV11a");
    const args = ["--stage-start", "vocabulary", "--stage-end", "semantic-check", "--budget", "1.00", "--model", STAGE_MODEL_TERRA];
    const fixed = await runStageCli({ dir: `${directory}/sm-entry-stage-fixed`, args, calls: v12Head().slice(0, 5), pipeline: "v1.2" });
    const base = await runStageCli({
      dir: `${directory}/sm-entry-stage-base`,
      args,
      calls: v12Head().slice(0, 5),
      pipeline: "v1.2",
      rates: DEFAULT_RATES,
    });
    expect(fixed.code).toBe(EXIT_OK);
    expect(base.code).toBe(EXIT_OK);
    expect(fixed.structuredRequests.map(withoutCallSignal)).toEqual(base.structuredRequests.map(withoutCallSignal));
    const n = fixed.structuredRequests.length;
    const fixedOutcome = await (spy.mock.results[0]!.value as Promise<{ readonly costUsd: number }>);
    const baseOutcome = await (spy.mock.results[1]!.value as Promise<{ readonly costUsd: number }>);
    expect(fixedOutcome.costUsd).toBeCloseTo(n * recordedCost(TERRA_RATES), 12);
    expect(baseOutcome.costUsd).toBeCloseTo(n * recordedCost(DEFAULT_RATES), 12);
  });
});

describe("(6)(10) 不変：--stage-model を付けない luna・表に無いモデル・他の provider（Issue #829）", () => {
  it("(6)(10) luna と表に無いモデルは、直す前の単価（base）と要求・書いたファイルがバイト列で同じ", async () => {
    for (const model of [DEFAULT_OPENAI_MODEL, "gpt-unknown"]) {
      const fixed = await runV11aCli({
        dir: `${directory}/sm-invariant-${model}-fixed`,
        calls: [...v12Head(), structured(v11aJudgments())],
        pipeline: "v1.2",
        args: ["--model", model, "--budget", "1.00"],
      });
      const base = await runV11aCli({
        dir: `${directory}/sm-invariant-${model}-base`,
        calls: [...v12Head(), structured(v11aJudgments())],
        pipeline: "v1.2",
        args: ["--model", model, "--budget", "1.00"],
        rates: DEFAULT_RATES,
      });
      expect(fixed.code).toBe(base.code);
      expect(fixed.recording.structured.map(withoutCallSignal)).toEqual(base.recording.structured.map(withoutCallSignal));
      expect(fixed.written).toEqual(base.written);
      for (const path of fixed.written) {
        const fixedText = (await fs.readFile(`${directory}/sm-invariant-${model}-fixed/${path}`, "utf8")).replaceAll(
          `${directory}/sm-invariant-${model}-fixed`,
          `${directory}/sm-invariant-${model}-base`,
        );
        expect(fixedText, path).toBe(await fs.readFile(`${directory}/sm-invariant-${model}-base/${path}`, "utf8"));
      }
    }
  });
});

// ── 差分の洗い出しの関係の trace を、実走の --out に置く（Issue #938）────────────────────

/** 「決まっている・当てはまる」の判定の答え（Issue #938 の試験） */
const noulJudge = (value: number): JudgeAnswer => ({ kind: "noul", noul: value });

describe("差分の洗い出しの関係の trace を、実走の --out に置く（Issue #938）", () => {
  /** 最初の P3 が開く重大な事項 3 件（答えを 3 つ作る） */
  const SURFACE_THREE = {
    ambiguities: [
      { id: "OI-1", requirementId: "R-1", text: "誰の分を数えるか", critical: true },
      { id: "OI-2", requirementId: "R-1", text: "いつの分を数えるか", critical: true },
      { id: "OI-3", requirementId: "R-2", text: "合計の丸め方", critical: true },
    ],
    unwritable: [],
  };
  /** 1 往復目の P4 の問い（3 件） */
  const QUESTIONS_THREE = {
    questions: [
      {
        id: "Q-1",
        openIssueId: "OI-1",
        text: "誰の分を数えますか",
        choices: [{ id: "c1", text: "全員" }, { id: "c2", text: "自分のみ" }],
        recommended: { choiceId: "c1", reason: "依頼に沿う" },
        allowFreeText: true,
      },
      {
        id: "Q-2",
        openIssueId: "OI-2",
        text: "いつの分を数えますか",
        choices: [{ id: "c1", text: "今日" }, { id: "c2", text: "今週" }],
        recommended: { choiceId: "c2", reason: "広く見る" },
        allowFreeText: true,
      },
      {
        id: "Q-3",
        openIssueId: "OI-3",
        text: "合計はどう丸めますか",
        choices: [{ id: "c1", text: "切り捨て" }, { id: "c2", text: "四捨五入" }],
        recommended: { choiceId: "c1", reason: "素直" },
        allowFreeText: true,
      },
    ],
  };
  /** 1 往復目の答えの後の差分の P3（4 値の関係を混ぜる。A:Q2-1 はまだ無い系統の外の答え） */
  const RELATION_DIFF = {
    ambiguities: [
      { id: "OI-rel-new", requirementId: "R:A:Q1-1", text: "新しい判断の事項", critical: true, relation: "new", answerId: null },
      { id: "OI-rel-same", requirementId: "R:A:Q1-1", text: "答えと同じ事項", critical: true, relation: "same-as-answer", answerId: "A:Q1-1" },
      { id: "OI-rel-out", requirementId: "R:A:Q1-1", text: "系統の外を指す事項", critical: true, relation: "contradicts-answer", answerId: "A:Q2-1" },
      { id: "OI-rel-unclear", requirementId: "R:A:Q1-1", text: "決められない事項", critical: true, relation: "unclear", answerId: null },
    ],
    unwritable: [],
  };
  /** 2 往復目の P4 の問い（差分で開いた 4 件） */
  const QUESTIONS_DIFF = {
    questions: RELATION_DIFF.ambiguities.map((row) => ({
      id: `Q-${row.id}`,
      openIssueId: row.id,
      text: `${row.id} をどうしますか`,
      choices: [{ id: "c1", text: "こちら" }, { id: "c2", text: "あちら" }],
      recommended: { choiceId: "c1", reason: "依頼に沿う" },
      allowFreeText: true,
    })),
  };
  /** 2 往復の差分の P3（もう開かない） */
  const SURFACE_CLEAR = { ambiguities: [], unwritable: [] };

  /** 目録の問いすべてに「当てはまる・決まっている」を返す答え（未指定の観点を作らない） */
  function catalogAnswers(): Record<string, JudgeAnswer> {
    const answers: Record<string, JudgeAnswer> = {};
    for (const requirementId of [
      "R-1",
      "R-2",
      "R:A:Q1-1",
      "R:A:Q1-2",
      "R:A:Q1-3",
      "R:A:Q2-1",
      "R:A:Q2-2",
      "R:A:Q2-3",
      "R:A:Q2-4",
    ]) {
      answers[catalogGateQuestionName(requirementId)] = noulJudge(1);
      for (const facet of CATALOG_FACETS) {
        answers[catalogAppliesQuestionName(requirementId, facet.id)] = noulJudge(1);
        answers[catalogQuestionName(requirementId, facet.id)] = noulJudge(1);
      }
    }
    return answers;
  }

  it("2 往復の差分の行が --out と bundle の隣に出て、事項の文は plan-record.json に出ない", async () => {
    const recording = createRecordingClient([
      structured(REQUIREMENT_LIST_OUTPUT),
      structured(REVERSE_CHECK_OUTPUT),
      structured(SURFACE_THREE),
      structured(QUESTIONS_THREE),
      structured(RELATION_DIFF),
      structured(QUESTIONS_DIFF),
      structured(SURFACE_CLEAR),
    ]);
    const judge = createFakeJudge({
      ...catalogAnswers(),
      [confirmQuestionName("S-1")]: noulJudge(0.95),
      [confirmQuestionName("S-2")]: noulJudge(0.95),
      ...Object.fromEntries(
        ["A:Q1-1", "A:Q1-2", "A:Q1-3", "A:Q2-1", "A:Q2-2", "A:Q2-3", "A:Q2-4"].map((answerId) => [
          confirmQuestionName(answerId),
          noulJudge(0.9),
        ]),
      ),
    });
    const dir = `${directory}/surface-relation-trace`;
    const answersPath = "surface-relation-trace-answers.json";
    const lines: string[] = [];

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
      makeLlmJudge: () => judge,
      now: () => 0,
      log: (line) => lines.push(line),
    });
    expect(code, `${recording.structured.map((request) => request.schemaName).join(",")}\n${lines.join("\n")}`).toBe(EXIT_OK);

    // `--out`（bundle と同じ置き場）に、受理した行ごとの欄が出る
    const trace = JSON.parse(await fs.readFile(`${dir}/${PLAN_SURFACE_RELATION_TRACE_FILE}`, "utf8")) as {
      readonly schema_version: string;
      readonly plan_id: string;
      readonly rows: readonly Record<string, unknown>[];
    };
    expect(trace.schema_version).toBe(PLAN_SURFACE_RELATION_TRACE_SCHEMA);
    expect(trace.plan_id).toBe("local-plan-0");
    // 往復の版・事項 ID・要件 ID・関係・答えの ID・照合の結果・文・重大か
    expect(trace.rows).toEqual([
      {
        revision: 2,
        issue_id: "OI-rel-new",
        requirement_id: "R:A:Q1-1",
        facet_id: null,
        relation: "new",
        answer_id: null,
        check: "not-applicable",
        text: "新しい判断の事項",
        critical: true,
      },
      {
        revision: 2,
        issue_id: "OI-rel-same",
        requirement_id: "R:A:Q1-1",
        facet_id: null,
        relation: "same-as-answer",
        answer_id: "A:Q1-1",
        check: "passed",
        text: "答えと同じ事項",
        critical: true,
      },
      {
        revision: 2,
        issue_id: "OI-rel-out",
        requirement_id: "R:A:Q1-1",
        facet_id: null,
        relation: "contradicts-answer",
        answer_id: "A:Q2-1",
        check: "failed",
        text: "系統の外を指す事項",
        critical: true,
      },
      {
        revision: 2,
        issue_id: "OI-rel-unclear",
        requirement_id: "R:A:Q1-1",
        facet_id: null,
        relation: "unclear",
        answer_id: null,
        check: "not-applicable",
        text: "決められない事項",
        critical: true,
      },
    ]);

    // plan-record.json には事項の文を写さず、関係ごとの件数と落ちた件数だけを載せる
    const recordText = await fs.readFile(`${dir}/${PLAN_CLI_RECORD_FILE}`, "utf8");
    for (const row of trace.rows) expect(recordText, String(row["issue_id"])).not.toContain(String(row["text"]));
    const record = JSON.parse(recordText) as {
      readonly issue_flow: readonly { readonly relations: readonly unknown[]; readonly relation_check_failed: number }[];
    };
    expect(record.issue_flow[1]?.relations).toEqual([
      { relation: "new", count: 1 },
      { relation: "same-as-answer", count: 1 },
      { relation: "contradicts-answer", count: 1 },
      { relation: "unclear", count: 1 },
    ]);
    expect(record.issue_flow[1]?.relation_check_failed).toBe(1);
    expect(record).not.toHaveProperty("surface_relation_trace");
  });
});

describe("入口の client の組み立て（Issue #956）", () => {
  it("provider ごとに作られる client と渡る設定が同じ", () => {
    const fake: LlmClient = {
      async callStructured() {
        throw new Error("unused");
      },
      async callWithTools() {
        throw new Error("unused");
      },
    };
    const seen: { readonly name: string; readonly options: Record<string, unknown> }[] = [];
    const factoryOf = (name: string) => (options: { apiKey: string; model: string; effort: string; envelope?: EnvelopeId }) => {
      seen.push({ name, options: { ...options } });
      return fake;
    };
    const factories: LlmClientFactories = {
      openai: factoryOf("openai"),
      ollama: factoryOf("ollama"),
      openrouter: factoryOf("openrouter"),
    };

    expect(makeLlmClient({ apiKey: "k", model: "m", effort: "e" }, factories)).toBe(fake);
    expect(makeLlmClient({ apiKey: "k", model: "m", effort: "e", provider: "ollama" }, factories)).toBe(fake);
    expect(makeLlmClient({ apiKey: "k", model: "m", effort: "e", provider: "openrouter" }, factories)).toBe(fake);
    expect(makeLlmClient({ apiKey: "k", model: "m", effort: "e", envelope: "v1.1a" }, factories)).toBe(fake);

    expect(seen).toEqual([
      { name: "openai", options: { apiKey: "k", model: "m", effort: "e" } },
      { name: "ollama", options: { apiKey: "k", model: "m", effort: "e" } },
      { name: "openrouter", options: { apiKey: "k", model: "m", effort: "e" } },
      { name: "openai", options: { apiKey: "k", model: "m", effort: "e", envelope: "v1.1a" } },
    ]);
    expect(JSON.stringify(seen)).not.toContain("provider");
  });
});
