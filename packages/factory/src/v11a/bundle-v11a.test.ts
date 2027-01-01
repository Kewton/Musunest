// 納品物に足す v1.1α の記録（v11a/bundle-v11a.ts）の試験（07-architecture-v1.1a.md §1.4。Issue #510）。
import { describe, expect, it } from "vitest";
import * as bundleModule from "../bundle.js";
import { BUILD_CLI_RECORD_SCHEMA } from "../cli-plan.js";
import { ARTIFACTS_DIR } from "../bundle.js";
import { PLAN_SPEC_SCHEMA_VERSION, type ConfirmedPlan } from "@musunest/appspec-schema";
import { requirementsFromPlan } from "../pipeline.js";
import { FIXTURE_DOCUMENTS, fixtureList, fixtureNonRequirementList, fixtureNonRequirementTable, fixtureTable } from "./__tests__/fixtures.js";
import {
  buildSearchRepairArtifact,
  buildStageCheckpoint,
  buildStageRunRecord,
  buildV11aArtifacts,
  stageJsonText,
  stageOutputDigest,
  stageVersionsAt,
  verifyStageInput,
  STAGE_DECLARATION_FILE,
  STAGE_PREVIOUS_RECORD_SCHEMAS,
  STAGE_RUN_RECORD_SCHEMA,
  V11A_ARTIFACT_NAMES,
  V12_SEARCH_REPAIR_ARTIFACT_NAME,
  type StageRunConditions,
  type StageRunOutcome,
  type StageV12Versions,
  type V11aRecordsInput,
  documentsVersionOf,
} from "./bundle-v11a.js";
import type { FailureAttribution, StageRecord } from "../record.js";
import { deriveCarryOver, type SemanticJudgment } from "./carry-over.js";
import { countViolations, type SearchRepairRecord } from "../v12/search-repair.js";
import { coverageUnitsOf } from "./coverage.js";
import { nameTableSha256 } from "./names.js";
import { testSuiteSha256 } from "./stages/test-spec.js";
import { undeterminedJudgeAdvice } from "./run.js";
import { JUDGE_ADVICE_THRESHOLDS } from "./stages/judge-advice.js";

function input(): V11aRecordsInput {
  const table = fixtureTable();
  return {
    nameTable: { table, sha256: "a".repeat(64) },
    semanticCheck: [
      {
        round: 1,
        tableSha256: "a".repeat(64),
        targets: ["R1", "R2"],
        judgments: [
          { requirementId: "R1", verdict: "accept" },
          { requirementId: "R2", verdict: "reject", kind: "missing-target", quote: "担当者" },
        ],
        advice: [{ requirementId: "R2", id: "s.members", mark: "unclear" }],
      },
    ],
    judgeAdvice: [
      {
        round: 1,
        tableSha256: "a".repeat(64),
        record: {
          thresholds: JUDGE_ADVICE_THRESHOLDS,
          requests: [
            {
              requirementId: "R2",
              adapter: "fake",
              model: "fake-judge",
              questions: [
                {
                  questionId: "need:R2:s.members",
                  requirementId: "R2",
                  id: "s.members",
                  value: 0.5,
                  mark: "unclear",
                  llmUnknownConfidence: false,
                  undetermined: null,
                },
              ],
            },
          ],
        },
      },
    ],
    testSpec: {
      suite: { tests: [] },
      sha256: "b".repeat(64),
      observes: new Map([
        ["t2", "value"],
        ["t1", "when"],
      ]),
      coverage: [{ requirementId: "R3", targetId: "o.closeItem", key: "{}" }],
      overturnedTestIds: ["t1"],
      coverageChecks: [{ overturnedTestIds: ["t1"], losses: [] }],
    },
    declCheck: {
      limit: 6,
      versions: [
        {
          declarationSha256: "c".repeat(64),
          targets: ["R1"],
          judgments: [{ requirementId: "R1", verdict: "accept" }],
          marks: [],
          extraElements: [{ kind: "computation", entity: null, name: "base", path: "spec.computed[1]" }],
          remainingChecks: 5,
        },
      ],
    },
    carryOver: {
      entries: [{ requirementId: "R2", reasons: [{ origin: "semantic-check", reason: "missing-target" }] }],
      excludedRowIds: ["f.member.title"],
      remainingRequirementIds: ["R1"],
    },
    verification: {
      tableSha256: "a".repeat(64),
      testSuiteSha256: "b".repeat(64),
      declarationSha256: "c".repeat(64),
      checkedDeclarationSha256s: ["c".repeat(64)],
      declCheck: { exhausted: 0, malformed: 1, rejected: 0 },
    },
  };
}

describe("v1.1α の 7 つの記録", () => {
  it("名前が定数と一致し、成果物の置き場所の下にある", () => {
    const artifacts = buildV11aArtifacts(input());
    expect(artifacts.map((artifact) => artifact.path)).toEqual(Object.values(V11A_ARTIFACT_NAMES));
    expect(Object.values(V11A_ARTIFACT_NAMES)).toEqual([
      "artifacts/name-table.json",
      "artifacts/test-spec.json",
      "artifacts/semantic-check.json",
      "artifacts/decl-check.json",
      "artifacts/carry-over.json",
      "artifacts/judge-advice.json",
      "artifacts/verification-v11a.json",
    ]);
    for (const path of Object.values(V11A_ARTIFACT_NAMES)) expect(path.startsWith(`${ARTIFACTS_DIR}/`)).toBe(true);
  });

  it("同じ入力で同じバイト列（決まった字下げの JSON・末尾に改行 1 つ）", () => {
    const first = buildV11aArtifacts(input());
    const second = buildV11aArtifacts(input());
    expect(second).toEqual(first);
    for (const artifact of first) {
      expect(artifact.text.endsWith("}\n")).toBe(true);
      expect(`${JSON.stringify(JSON.parse(artifact.text), null, 2)}\n`).toBe(artifact.text);
    }
  });

  it("v1 の成果物の path と重ならない", () => {
    const v1Paths = Object.entries(bundleModule)
      .filter(([name, value]) => name.endsWith("_FILE") && typeof value === "string")
      .map(([, value]) => value as string);
    expect(v1Paths).toContain(bundleModule.VERIFICATION_FILE);
    expect(v1Paths).toContain(bundleModule.TEST_SUITE_FILE);
    for (const path of Object.values(V11A_ARTIFACT_NAMES)) expect(v1Paths).not.toContain(path);
  });

  it("記録の中身：表の SHA・組・observes・持ち越し・追加の要素・件数", () => {
    const byPath = new Map(buildV11aArtifacts(input()).map((artifact) => [artifact.path, JSON.parse(artifact.text)]));
    expect(byPath.get(V11A_ARTIFACT_NAMES.nameTable).table_sha256).toBe("a".repeat(64));
    expect(byPath.get(V11A_ARTIFACT_NAMES.testSpec).observes).toEqual({ t2: "value", t1: "when" });
    expect(byPath.get(V11A_ARTIFACT_NAMES.testSpec).overturned_test_ids).toEqual(["t1"]);
    expect(byPath.get(V11A_ARTIFACT_NAMES.carryOver).entries[0].reasons[0].origin).toBe("semantic-check");
    expect(byPath.get(V11A_ARTIFACT_NAMES.declCheck).versions[0].extra_elements[0].name).toBe("base");
    expect(byPath.get(V11A_ARTIFACT_NAMES.declCheck).versions[0].remaining_checks).toBe(5);
    expect(byPath.get(V11A_ARTIFACT_NAMES.judgeAdvice).rounds[0].thresholds).toEqual(JUDGE_ADVICE_THRESHOLDS);
    expect(byPath.get(V11A_ARTIFACT_NAMES.verification).decl_check).toEqual({ exhausted: 0, malformed: 1, rejected: 0 });
  });

  it("了承して除いた部分の持ち越し（accepted_removals）は 1 件以上のときだけ欄を足し、0 件では今のバイト列のまま（Issue #841）", () => {
    const base = input();
    const carryText = (artifacts: ReturnType<typeof buildV11aArtifacts>) =>
      artifacts.find((artifact) => artifact.path === V11A_ARTIFACT_NAMES.carryOver)!.text;
    expect("accepted_removals" in (JSON.parse(carryText(buildV11aArtifacts(base))) as Record<string, unknown>)).toBe(false);
    const withAccepted = buildV11aArtifacts({ ...base, carryOver: { ...base.carryOver, acceptedRemovals: ["R2"] } });
    expect((JSON.parse(carryText(withAccepted)) as Record<string, unknown>)["accepted_removals"]).toEqual(["R2"]);
    // 持ち越しの記録のほかは、欄を足しても同じ
    expect(withAccepted.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.carryOver)).toEqual(
      buildV11aArtifacts(base).filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.carryOver),
    );
  });

  it("書けない要件の申告（reported）は渡したときだけ持ち越しの要件ごとに足し、省けば欄を出さない（Issue #807）", () => {
    const base = input();
    const carryText = (artifacts: ReturnType<typeof buildV11aArtifacts>) =>
      artifacts.find((artifact) => artifact.path === V11A_ARTIFACT_NAMES.carryOver)!.text;
    // 省いたとき（申告 0 件）は `reported` を出さず、base とバイト列で同じ
    const without = JSON.parse(carryText(buildV11aArtifacts(base))) as { entries: Record<string, unknown>[] };
    expect("reported" in (without.entries[0] as Record<string, unknown>)).toBe(false);
    expect(carryText(buildV11aArtifacts(base))).toBe(carryText(buildV11aArtifacts(input())));
    // 渡したときは、持ち越しの要件ごとに真偽を足す（申告に写した要件だけ true）
    const withReported = buildV11aArtifacts({ ...base, carryOver: { ...base.carryOver, reported: ["R2"] } });
    const entries = ((JSON.parse(carryText(withReported)) as Record<string, unknown>)["entries"] as Record<string, unknown>[]);
    expect(entries.map((entry) => [entry["requirementId"], entry["reported"]])).toEqual([["R2", true]]);
    // 持ち越しの記録のほかは、欄を足しても同じ
    expect(withReported.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.carryOver)).toEqual(
      buildV11aArtifacts(base).filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.carryOver),
    );
  });
});

// ── 探索の記録（旗 v12.search-repair。Issue #551）──────────────────────────────

describe("探索の記録 search-repair.json（旗 v12.search-repair の走りだけ。Issue #551）", () => {
  const sha = (char: string): string => char.repeat(64);
  const record = (): SearchRepairRecord => ({
    versions: [
      {
        origin: "write",
        declarationSha256: sha("1"),
        violations: countViolations({
          declarationSha256: sha("1"),
          staticCheckPassed: true,
          correspondenceMisses: 0,
          decl: { ran: true, rejections: 0, unmarked: 0 },
          testMismatches: 2,
          testUnresolved: 0,
        }),
        adopted: true,
        discarded: null,
      },
      {
        origin: "repair",
        declarationSha256: sha("2"),
        violations: countViolations({
          declarationSha256: sha("2"),
          staticCheckPassed: true,
          correspondenceMisses: 1,
          decl: { ran: false, reason: "name-check" },
          testMismatches: 0,
          testUnresolved: 0,
        }),
        adopted: false,
        discarded: { unmarked: ["R4"], rejections: 0 },
      },
      {
        origin: "rewrite",
        declarationSha256: sha("3"),
        violations: { kind: "static-check-failed", declarationSha256: sha("3") },
        adopted: false,
        discarded: { unmarked: [], rejections: 0 },
      },
    ],
    recounts: [
      {
        cause: "coverage",
        declarationSha256: sha("1"),
        violations: countViolations({
          declarationSha256: sha("1"),
          staticCheckPassed: true,
          correspondenceMisses: 0,
          decl: { ran: true, rejections: 0, unmarked: 0 },
          testMismatches: 0,
          testUnresolved: 0,
        }),
      },
    ],
    bestDeclarationSha256: sha("1"),
    rewritten: true,
  });

  it("渡さなければ 7 つの記録のまま（今の記録とバイト列で同じ）。渡せば末尾に 1 つだけ足し、ほかの 7 つはバイト列で同じ", () => {
    const without = buildV11aArtifacts(input());
    const withSearch = buildV11aArtifacts({ ...input(), searchRepair: record() });
    expect(without.map((artifact) => artifact.path)).toEqual(Object.values(V11A_ARTIFACT_NAMES));
    expect(withSearch.map((artifact) => artifact.path)).toEqual([...Object.values(V11A_ARTIFACT_NAMES), V12_SEARCH_REPAIR_ARTIFACT_NAME]);
    expect(withSearch.slice(0, without.length)).toEqual(without);
    expect(V12_SEARCH_REPAIR_ARTIFACT_NAME).toBe("artifacts/search-repair.json");
    expect(Object.values(V11A_ARTIFACT_NAMES)).not.toContain(V12_SEARCH_REPAIR_ARTIFACT_NAME);
  });

  it("中身：版ごとの宣言の SHA-256・違反の数の内訳（不明は null と理由）・採否・捨てた候補の状態の要約・一番良い版・作り直しの有無。同じ入力で同じバイト列", () => {
    const artifact = buildSearchRepairArtifact(record());
    expect(buildSearchRepairArtifact(record())).toEqual(artifact);
    expect(`${JSON.stringify(JSON.parse(artifact.text), null, 2)}\n`).toBe(artifact.text);
    const json = JSON.parse(artifact.text) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual(["versions", "recounts", "best_declaration_sha256", "rewritten"]);
    expect(json["best_declaration_sha256"]).toBe(sha("1"));
    expect(json["rewritten"]).toBe(true);
    const versions = json["versions"] as Record<string, unknown>[];
    expect(versions.map((version) => [version["origin"], version["declaration_sha256"], version["adopted"]])).toEqual([
      ["write", sha("1"), true],
      ["repair", sha("2"), false],
      ["rewrite", sha("3"), false],
    ]);
    expect(versions[0]?.["violations"]).toEqual({
      kind: "counted",
      declaration_sha256: sha("1"),
      breakdown: { "correspondence-miss": 0, "decl-rejection": 0, "decl-unmarked": 0, "test-mismatch": 2, "test-unresolved": 0 },
      known_total: 2,
      unknown: null,
    });
    const unknownViolations = (versions[1]?.["violations"] ?? {}) as Record<string, unknown>;
    expect(unknownViolations["unknown"]).toEqual({ reason: "name-check", declaration_sha256: sha("2") });
    expect((unknownViolations["breakdown"] as Record<string, unknown>)["decl-rejection"]).toBeNull();
    expect(versions[1]?.["discarded"]).toEqual({ unmarked: ["R4"], rejections: 0 });
    expect(versions[2]?.["violations"]).toEqual({ kind: "static-check-failed", declaration_sha256: sha("3") });
    expect((json["recounts"] as Record<string, unknown>[])[0]?.["cause"]).toBe("coverage");
  });
});

// ── 要件でない文の記録（持ち越しの記録の non_requirements。Issue #550）──────────────────────────────

describe("持ち越しの記録の non_requirements（T1'' が受理した要件でない文。Issue #550）", () => {
  it("要件でない文が無ければ欄を書かない（今の記録とバイト列で同じ）。あれば末尾に並びを書き、ほかの欄は今のまま", () => {
    const plain = buildV11aArtifacts(input());
    const carryText = (artifacts: ReturnType<typeof buildV11aArtifacts>) => artifacts.find((artifact) => artifact.path === V11A_ARTIFACT_NAMES.carryOver)!.text;
    expect(Object.keys(JSON.parse(carryText(plain)) as object)).toEqual(["entries", "excluded_row_ids", "remaining_requirement_ids"]);
    const base = input();
    const withNon = buildV11aArtifacts({ ...base, carryOver: { ...base.carryOver, nonRequirements: ["R6"] } });
    const parsed = JSON.parse(carryText(withNon)) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["entries", "excluded_row_ids", "remaining_requirement_ids", "non_requirements"]);
    expect(parsed["non_requirements"]).toEqual(["R6"]);
    const { non_requirements: _omit, ...rest } = parsed;
    expect(rest).toEqual(JSON.parse(carryText(plain)));
    // 検証の記録・ほかの記録は変わらない
    expect(withNon.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.carryOver)).toEqual(
      plain.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.carryOver),
    );
  });

  /** R1〜R4・R5（unresolved）・R6（non-requirement）の確定した仕様 */
  const list = fixtureNonRequirementList();
  const PLAN: ConfirmedPlan = {
    schema_version: PLAN_SPEC_SCHEMA_VERSION,
    plan_id: "plan-v11a-non-requirement",
    revision: 1,
    vocabulary_version: "v1",
    inputs: [{ id: "in-1", kind: "source", text: list.requirements.map((requirement) => requirement.text).join("") }],
    requirements: list.requirements.map((requirement) => ({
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
  const TABLE = fixtureNonRequirementTable();
  const JUDGMENTS = ["R1", "R2", "R3", "R4", "R6"].map((requirementId) => ({ requirementId, verdict: "accept" as const }));

  /** 試験の無い組（境界 t2-b1 の checkpoint の材料。Issue #713） */
  async function emptyTestSpec() {
    const suite = { tests: [] };
    const observes = new Map();
    const natures = new Map();
    return { suite, sha256: await testSuiteSha256(suite, observes), observes, coverage: coverageUnitsOf({ suite, observes, natures }), natures };
  }
  async function written(edit: (checkpoint: Record<string, unknown>) => void = () => {}, boundary: "t1-t2" | "t2-b1" = "t1-t2") {
    const tableSha256 = await nameTableSha256(TABLE);
    const planList = requirementsFromPlan(PLAN);
    const carryOver = await deriveCarryOver({ list: planList, table: TABLE, semanticCheck: { tableSha256, judgments: JUDGMENTS } });
    const checkpoint = buildStageCheckpoint({
      materials: {
        boundary,
        ...(boundary === "t2-b1" ? { testSpec: await emptyTestSpec() } : {}),
        table: TABLE,
        tableSha256,
        semanticCheck: { tableSha256, targets: JUDGMENTS.map((judgment) => judgment.requirementId), judgments: JUDGMENTS },
        judgeAdvice: undeterminedJudgeAdvice(planList, TABLE),
        carryOver,
      },
      versions: { vocabulary: "v1", contract: "v0.2", prompt: "v1.1a", factory: "0.0.0" },
      planSha256: "a".repeat(64),
      sourceSha256: "b".repeat(64),
    });
    const value = JSON.parse(stageJsonText(checkpoint)) as Record<string, unknown>;
    edit(value);
    const record = { schema_version: STAGE_RUN_RECORD_SCHEMA, checkpoints: [{ boundary, path: "cp.json", output_digest: await stageOutputDigest(value) }] };
    return { checkpoint: value, checkpointText: stageJsonText(value), recordText: JSON.stringify(record) };
  }
  const verify = (texts: { checkpointText: string; recordText: string }) =>
    verifyStageInput({
      start: "test-spec",
      ...texts,
      checkpointFile: "cp.json",
      plan: PLAN,
      planSha256: "a".repeat(64),
      sourceSha256: "b".repeat(64),
      vocabularyVersion: "v1",
      contractVersion: "v0.2",
    });

  it("checkpoint の持ち越しに non_requirements が載り、再開の照合で導き直した持ち越しと一致して通る（再開の材料に要件でない文が残る）", async () => {
    const texts = await written();
    expect((texts.checkpoint["carry_over"] as Record<string, unknown>)["non_requirements"]).toEqual(["R6"]);
    const verified = await verify(texts);
    if (!verified.ok) throw new Error(`通るはず：${verified.code}`);
    expect(verified.resume.carryOver.nonRequirements).toEqual(["R6"]);
    expect(verified.resume.carryOver.remainingRequirementIds).toEqual(["R1", "R2", "R3", "R4"]);
  });

  it("二点測定：checkpoint から non_requirements を消す・別の要件に替えると、持ち越しの照合で断る", async () => {
    for (const change of [
      (carry: Record<string, unknown>) => delete carry["non_requirements"],
      (carry: Record<string, unknown>) => (carry["non_requirements"] = ["R1"]),
    ]) {
      const texts = await written((checkpoint) => change(checkpoint["carry_over"] as Record<string, unknown>));
      expect(await verify(texts)).toEqual({ ok: false, code: "stage-input:carry-over" });
    }
  });

  /** 前の走りの記録の形の版だけを差し替える（`checkpoints` の宣言は同じ） */
  const withRecordSchema = (texts: { checkpointText: string; recordText: string }, schema: unknown) => ({
    ...texts,
    recordText: JSON.stringify({ ...(JSON.parse(texts.recordText) as Record<string, unknown>), schema_version: schema }),
  });

  it("前の走りの記録として Build だけの記録（build-cli-record）も受け、段の走りの記録と同じ再開の材料を返す（Issue #636）", async () => {
    expect(STAGE_PREVIOUS_RECORD_SCHEMAS).toEqual([STAGE_RUN_RECORD_SCHEMA, BUILD_CLI_RECORD_SCHEMA]);
    const texts = await written();
    const fromStage = await verify(texts);
    const fromBuild = await verify(withRecordSchema(texts, BUILD_CLI_RECORD_SCHEMA));
    expect(fromBuild).toMatchObject({ ok: true });
    expect(fromBuild).toEqual(fromStage);
  });

  it("二点測定：ほかの形の版・形の版の無い記録は今までどおり version で断り、Build だけの記録でも壊した組は今までの符号で断る（Issue #636）", async () => {
    const texts = await written();
    for (const schema of ["musunest-factory/plan-only-result/v1", "musunest-factory/build-cli-record/v2", undefined, 1]) {
      expect(await verify(withRecordSchema(texts, schema)), String(schema)).toEqual({ ok: false, code: "stage-input:version" });
    }
    const tampered = await written((checkpoint) => delete (checkpoint["carry_over"] as Record<string, unknown>)["non_requirements"]);
    expect(await verify(withRecordSchema(tampered, BUILD_CLI_RECORD_SCHEMA))).toEqual({ ok: false, code: "stage-input:carry-over" });
    const otherDigest = JSON.parse(texts.recordText) as { checkpoints: { output_digest: string }[] };
    otherDigest.checkpoints[0]!.output_digest = "0".repeat(64);
    expect(await verify(withRecordSchema({ ...texts, recordText: JSON.stringify(otherDigest) }, BUILD_CLI_RECORD_SCHEMA))).toEqual({
      ok: false,
      code: "stage-input:digest",
    });
  });

  /**
   * v1.2 の版の欄を足した checkpoint（Issue #637）。境界 t1-t2 の checkpoint には上流の台帳の部分の指紋 `ledger_upstream` も
   * 足す（Issue #713 で t1-t2 の照合が全体の指紋の代わりにこれを照らすようになったため、Issue #637 の照合の試験の checkpoint と
   * 照合の版に部分の指紋を足した）。旗 ids が on の組なので、段へ渡した文書の中身の指紋 `documents` も checkpoint と照合の版の
   * 両方に足す（Issue #875 で旗 ids の照合が文書の中身を照らすようになったため。欄だけの照合は下の #875 の試験で照らす）
   */
  const DOCUMENTS = "0123456789abcdef".repeat(4);
  const V12_VERSIONS = { ledger: "c".repeat(64), flags: { ledger: true, "search-repair": true, ids: true }, documents: DOCUMENTS };
  const UPSTREAM = "e".repeat(64);
  const withV12Versions = (extra: Record<string, unknown> = {}) => (checkpoint: Record<string, unknown>) => {
    checkpoint["versions"] = { ...(checkpoint["versions"] as object), ...V12_VERSIONS, ledger_upstream: UPSTREAM, call_limits: null, ...extra };
  };
  const verifyV12 = (
    texts: { checkpointText: string; recordText: string },
    options: { readonly start?: "test-spec" | "write"; readonly v12?: Record<string, unknown> } = {},
  ) =>
    verifyStageInput({
      start: options.start ?? "test-spec",
      ...texts,
      checkpointFile: "cp.json",
      plan: PLAN,
      planSha256: "a".repeat(64),
      sourceSha256: "b".repeat(64),
      vocabularyVersion: "v1",
      contractVersion: "v0.2",
      v12: (options.v12 ?? { ...V12_VERSIONS, ledgerUpstream: UPSTREAM }) as unknown as StageV12Versions,
    });

  it("v1.2 の照合（Issue #637）：ledger・flags が今の走りと同じなら通り、v1.1a の照合と同じ再開の材料を返す。call_limits は照合しない", async () => {
    const texts = await written(withV12Versions());
    /** 再開の材料（入力の記録の出力ダイジェストは checkpoint ごとに違うので除く） */
    const resumeOf = async (verifying: ReturnType<typeof verifyStageInput>) => {
      const verified = await verifying;
      if (!verified.ok) throw new Error(`通るはず：${verified.code}`);
      return verified.resume;
    };
    const plain = await resumeOf(verify(await written()));
    expect(await resumeOf(verifyV12(texts))).toEqual(plain);
    // 欄の並びが違っても旗の組は同じ値として受ける（正規化して比べる）
    const reordered = await written(withV12Versions({ flags: { ids: true, "search-repair": true, ledger: true } }));
    expect(await resumeOf(verifyV12(reordered))).toEqual(plain);
    const otherLimits = await written(withV12Versions({ call_limits: { logical_calls: 1, real_attempts: 2, judge_branch: 3 } }));
    expect(await resumeOf(verifyV12(otherLimits))).toEqual(plain);
    // v1.1a の照合は flags・ledger を見ない（今の挙動の保持）
    expect(await resumeOf(verify(texts))).toEqual(plain);
  });

  it("二点測定：v1.2 の照合は ledger・flags の違い・欄の無い checkpoint を stage-input:version で断る（出力ダイジェストは書き直してある）", async () => {
    const cases: readonly [string, (checkpoint: Record<string, unknown>) => void][] = [
      // 境界 t1-t2 の台帳の照合は部分の指紋（Issue #713。全体の指紋 ledger の違いは下の t2-b1 の試験で断る）
      ["ledger_upstream", withV12Versions({ ledger_upstream: "d".repeat(64) })],
      ["flags-ids", withV12Versions({ flags: { ledger: true, "search-repair": true, ids: false } })],
      ["flags-extra", withV12Versions({ flags: { ...V12_VERSIONS.flags, other: true } })],
      ["flags-not-object", withV12Versions({ flags: "ids" })],
      ["no-fields", () => {}],
    ];
    for (const [name, edit] of cases) {
      expect(await verifyV12(await written(edit)), name).toEqual({ ok: false, code: "stage-input:version" });
    }
  });

  // ── 境界ごとの上流の台帳の部分の指紋（Issue #713）──────────────────────────────

  it("版を境界ごとに組む：t1-t2 は ledger_upstream に部分の指紋、t2-b1 は null を ledger の直後に置き、ほかの欄は同じ（Issue #713）", () => {
    const versions = { vocabulary: "v1", contract: "v0.2", prompt: "v1.2", factory: "0.0.0", ...V12_VERSIONS, call_limits: null };
    const t1 = stageVersionsAt(versions, "t1-t2", UPSTREAM);
    const t2 = stageVersionsAt(versions, "t2-b1", UPSTREAM);
    // 旗 ids の版は文書の中身の指紋 `documents` を末尾に持つ（Issue #875）。持たない版は今までの 8 欄のまま（下で照らす）
    expect(Object.keys(t1)).toEqual(["vocabulary", "contract", "prompt", "factory", "ledger", "ledger_upstream", "flags", "call_limits", "documents"]);
    const { documents: _documents, ...withoutDocuments } = versions;
    expect(Object.keys(stageVersionsAt(withoutDocuments, "t1-t2", UPSTREAM))).toEqual([
      "vocabulary",
      "contract",
      "prompt",
      "factory",
      "ledger",
      "ledger_upstream",
      "flags",
      "call_limits",
    ]);
    expect(Object.keys(t2)).toEqual(Object.keys(t1));
    expect(t1.ledger_upstream).toBe(UPSTREAM);
    expect(t2.ledger_upstream).toBeNull();
    const { ledger_upstream: _t1, ...rest1 } = t1;
    const { ledger_upstream: _t2, ...rest2 } = t2;
    expect(rest1).toEqual(versions);
    expect(rest2).toEqual(versions);
  });

  it("感度と不感度（Issue #713）：t1-t2 は全体の指紋 ledger が違っても部分の指紋が同じなら通り、部分の指紋が違えば断る", async () => {
    const texts = await written(withV12Versions());
    const plain = await verifyV12(texts);
    expect(plain).toMatchObject({ ok: true });
    // 全体の指紋だけが違う工場（上流の見方に入らない欄だけを変えた台帳）：通り、再開の材料も同じ
    expect(await verifyV12(texts, { v12: { ...V12_VERSIONS, ledger: "d".repeat(64), ledgerUpstream: UPSTREAM } })).toEqual(plain);
    // checkpoint の全体の指紋が欠けていても、t1-t2 の受理は部分の指紋で決まる
    expect(await verifyV12(await written(withV12Versions({ ledger: undefined })))).toMatchObject({ ok: true });
    // 部分の指紋が違う工場（上流の見方に入る値を変えた台帳）：断る
    expect(await verifyV12(texts, { v12: { ...V12_VERSIONS, ledgerUpstream: "d".repeat(64) } })).toEqual({ ok: false, code: "stage-input:version" });
  });

  it("二点測定（Issue #713）：t1-t2 の ledger_upstream の欠け・null・不正の形・不一致、今の値の欠け・不正の形、両方の欠けを stage-input:version で断る", async () => {
    const version = { ok: false, code: "stage-input:version" };
    const checkpointCases: readonly [string, Record<string, unknown>][] = [
      ["missing", { ledger_upstream: undefined }],
      ["null", { ledger_upstream: null }],
      ["upper", { ledger_upstream: "E".repeat(64) }],
      ["short", { ledger_upstream: "e".repeat(63) }],
      ["long", { ledger_upstream: "e".repeat(65) }],
      ["not-hex", { ledger_upstream: "g".repeat(64) }],
      ["number", { ledger_upstream: 1 }],
      ["mismatch", { ledger_upstream: "f".repeat(64) }],
      // 全体の指紋を部分の欄に入れても代わりにしない
      ["full-instead", { ledger_upstream: V12_VERSIONS.ledger }],
    ];
    for (const [name, extra] of checkpointCases) {
      expect(await verifyV12(await written(withV12Versions(extra))), name).toEqual(version);
    }
    const texts = await written(withV12Versions());
    const inputCases: readonly [string, Record<string, unknown>][] = [
      ["input-missing", { ...V12_VERSIONS }],
      ["input-short", { ...V12_VERSIONS, ledgerUpstream: "e".repeat(63) }],
      ["input-upper", { ...V12_VERSIONS, ledgerUpstream: "E".repeat(64) }],
      ["input-number", { ...V12_VERSIONS, ledgerUpstream: 1 }],
      // 全体の指紋を今の部分の値に代えない
      ["input-full", { ...V12_VERSIONS, ledgerUpstream: V12_VERSIONS.ledger }],
    ];
    for (const [name, v12] of inputCases) expect(await verifyV12(texts, { v12 }), name).toEqual(version);
    // 両方の欠け・両方の同じ不正の形を一致とみなさない
    const bothMissing = await written(withV12Versions({ ledger_upstream: undefined }));
    expect(await verifyV12(bothMissing, { v12: { ...V12_VERSIONS } })).toEqual(version);
    const bothBad = await written(withV12Versions({ ledger_upstream: "x" }));
    expect(await verifyV12(bothBad, { v12: { ...V12_VERSIONS, ledgerUpstream: "x" } })).toEqual(version);
    // 旗の違いは今までどおり断る
    expect(await verifyV12(texts, { v12: { ...V12_VERSIONS, ledgerUpstream: UPSTREAM, flags: { ...V12_VERSIONS.flags, ids: false } } })).toEqual(version);
  });

  it("t2-b1 は今のまま全体の指紋で照らす（Issue #713）：新しい欄の無い今までの入力・null・どんな値でも、部分の今の値が無くても受け、全体の指紋が違えば新しい欄が一致でも null でも断る", async () => {
    const write = { start: "write" as const };
    const withoutUpstream = await written(withV12Versions({ ledger_upstream: undefined }), "t2-b1");
    const ok = await verifyV12(withoutUpstream, write);
    expect(ok).toMatchObject({ ok: true });
    if (!ok.ok) return;
    expect(ok.resume.testSpec).toBeDefined();
    for (const [name, extra] of [
      ["null", { ledger_upstream: null }],
      ["value", { ledger_upstream: UPSTREAM }],
      ["other", { ledger_upstream: "f".repeat(64) }],
      ["bad", { ledger_upstream: "x" }],
    ] as const) {
      // 再開の材料は同じ（入力の記録の出力ダイジェストは checkpoint ごとに違う）
      expect(await verifyV12(await written(withV12Versions(extra), "t2-b1"), write), name).toMatchObject({ ok: true, resume: ok.resume });
    }
    // 部分の指紋の今の値を渡さない照合（部分の関数の無い今までの dist）も受ける
    expect(await verifyV12(withoutUpstream, { ...write, v12: { ...V12_VERSIONS } })).toEqual(ok);
    // 全体の指紋が違えば、新しい欄が一致でも null でも断る
    const otherLedger = { ...V12_VERSIONS, ledger: "d".repeat(64), ledgerUpstream: UPSTREAM };
    for (const extra of [{ ledger_upstream: UPSTREAM }, { ledger_upstream: null }, { ledger_upstream: undefined }]) {
      expect(await verifyV12(await written(withV12Versions(extra), "t2-b1"), { ...write, v12: otherLedger })).toEqual({ ok: false, code: "stage-input:version" });
    }
    // 旗の違い・全体の指紋の欠けも今までどおり断る
    expect(await verifyV12(await written(withV12Versions({ ledger: undefined, ledger_upstream: null }), "t2-b1"), write)).toEqual({ ok: false, code: "stage-input:version" });
    expect(
      await verifyV12(await written(withV12Versions({ ledger_upstream: null }), "t2-b1"), { ...write, v12: { ...V12_VERSIONS, flags: { ...V12_VERSIONS.flags, ids: false } } }),
    ).toEqual({ ok: false, code: "stage-input:version" });
    // v1.1a の照合は新しい欄を見ない（今の挙動の保持）
    const v11a = await verifyStageInput({
      start: "write",
      ...(await written(withV12Versions({ ledger_upstream: "x" }), "t2-b1")),
      checkpointFile: "cp.json",
      plan: PLAN,
      planSha256: "a".repeat(64),
      sourceSha256: "b".repeat(64),
      vocabularyVersion: "v1",
      contractVersion: "v0.2",
    });
    expect(v11a).toMatchObject({ ok: true });
  });

  it("引用の無い拒否（quote: \"\"）を含む checkpoint は、t1-t2 と t2-b1 の照合を通り、判定と持ち越しをそのまま返す（Issue #1094）", async () => {
    const tableSha256 = await nameTableSha256(TABLE);
    const planList = requirementsFromPlan(PLAN);
    const judgments: readonly SemanticJudgment[] = JUDGMENTS.map((judgment) =>
      judgment.requirementId === "R3" ? { requirementId: "R3", verdict: "reject", kind: "mismatch", quote: "" } : judgment,
    );
    const carryOver = await deriveCarryOver({ list: planList, table: TABLE, semanticCheck: { tableSha256, judgments } });
    expect(carryOver.entries).toContainEqual({
      requirementId: "R3",
      reasons: [{ origin: "semantic-check", reason: "mismatch" }],
    });
    for (const boundary of ["t1-t2", "t2-b1"] as const) {
      const texts = await written((checkpoint) => {
        (checkpoint["semantic_check"] as Record<string, unknown>)["judgments"] = judgments;
        const carry = checkpoint["carry_over"] as Record<string, unknown>;
        carry["entries"] = carryOver.entries;
        carry["excluded_row_ids"] = carryOver.excludedRowIds;
        carry["remaining_requirement_ids"] = carryOver.remainingRequirementIds;
        if (carryOver.nonRequirements === undefined) delete carry["non_requirements"];
        else carry["non_requirements"] = carryOver.nonRequirements;
        withV12Versions()(checkpoint);
      }, boundary);
      const verified = await verifyV12(texts, { start: boundary === "t1-t2" ? "test-spec" : "write" });
      if (!verified.ok) throw new Error(`通るはず：${verified.code}`);
      expect(verified.resume.semanticCheck.judgments).toEqual(judgments);
      expect(verified.resume.carryOver.entries).toEqual(carryOver.entries);
      expect(verified.resume.semanticCheck.judgments.find((judgment) => judgment.requirementId === "R3")).toEqual({
        requirementId: "R3",
        verdict: "reject",
        kind: "mismatch",
        quote: "",
      });
      expect(JSON.stringify(verified.resume)).not.toContain("見つからない引用");
    }
  });

  // ── 段へ渡した文書の中身の指紋（旗 ids。Issue #875）──────────────────────────────

  /** 本文を 1 文字変えた文書（名前・並びは同じ） */
  const changedDocuments = FIXTURE_DOCUMENTS.map((document, index) => (index === 0 ? { ...document, text: `${document.text}字` } : document));
  const BOUNDARIES = [
    { boundary: "t1-t2" as const, start: "test-spec" as const },
    { boundary: "t2-b1" as const, start: "write" as const },
  ];

  it.each(BOUNDARIES)(
    "二点測定（Issue #875）：境界 $boundary で、本文を 1 文字変えた文書で作った checkpoint（出力ダイジェストはそろえ、差は documents だけ）の再開は stage-input:version で断り、同じ文書なら通る",
    async ({ boundary, start }) => {
      const now = await documentsVersionOf(FIXTURE_DOCUMENTS);
      const before = await documentsVersionOf(changedDocuments);
      expect(before).not.toBe(now);
      const caller = { ...V12_VERSIONS, ledgerUpstream: UPSTREAM, documents: now };
      const same = await written(withV12Versions({ documents: now }), boundary);
      const other = await written(withV12Versions({ documents: before }), boundary);
      // 差は版の documents だけ（出力ダイジェストは中身から計算し直してある）
      const { versions: sameVersions, ...sameRest } = same.checkpoint as Record<string, Record<string, unknown>>;
      const { versions: otherVersions, ...otherRest } = other.checkpoint as Record<string, Record<string, unknown>>;
      expect(otherRest).toEqual(sameRest);
      expect({ ...otherVersions, documents: now }).toEqual(sameVersions);
      expect(await verifyV12(same, { start, v12: caller })).toMatchObject({ ok: true });
      expect(await verifyV12(other, { start, v12: caller })).toEqual({ ok: false, code: "stage-input:version" });
      // 照合を外した経路（v1.1a の照合は版の documents を見ない）では、文書の違う checkpoint が通る。documents の照合が断った証跡
      const unchecked = await verifyStageInput({
        start,
        ...other,
        checkpointFile: "cp.json",
        plan: PLAN,
        planSha256: "a".repeat(64),
        sourceSha256: "b".repeat(64),
        vocabularyVersion: "v1",
        contractVersion: "v0.2",
      });
      expect(unchecked).toMatchObject({ ok: true });
    },
  );

  it.each(BOUNDARIES)(
    "二点測定（Issue #875）：境界 $boundary で、checkpoint の documents の欠け・不正の形、呼び手の期待値の欠け・不正の形、両方の欠けを stage-input:version で断る",
    async ({ boundary, start }) => {
      const version = { ok: false, code: "stage-input:version" };
      const caller = { ...V12_VERSIONS, ledgerUpstream: UPSTREAM };
      for (const [name, documents] of [
        ["missing", undefined],
        ["null", null],
        ["upper", DOCUMENTS.toUpperCase()],
        ["short", DOCUMENTS.slice(1)],
        ["not-hex", "g".repeat(64)],
        ["number", 1],
        ["object", { sha256: DOCUMENTS }],
      ] as const) {
        expect(await verifyV12(await written(withV12Versions({ documents }), boundary), { start, v12: caller }), name).toEqual(version);
      }
      const texts = await written(withV12Versions(), boundary);
      expect(await verifyV12(texts, { start, v12: caller })).toMatchObject({ ok: true });
      const { documents: _documents, ...withoutDocuments } = caller;
      expect(await verifyV12(texts, { start, v12: withoutDocuments }), "input-missing").toEqual(version);
      expect(await verifyV12(texts, { start, v12: { ...caller, documents: DOCUMENTS.toUpperCase() } }), "input-upper").toEqual(version);
      // 両方の欠けを一致とみなさない
      expect(await verifyV12(await written(withV12Versions({ documents: undefined }), boundary), { start, v12: withoutDocuments })).toEqual(version);
    },
  );

  it.each(BOUNDARIES)("旗 ids が off の照合は documents を見ない（境界 $boundary。欄の無い checkpoint・期待値の無い呼び手で通る。Issue #875）", async ({ boundary, start }) => {
    const offFlags = { ledger: true, "search-repair": true, ids: false };
    const texts = await written(withV12Versions({ flags: offFlags, documents: undefined }), boundary);
    const { documents: _documents, ...caller } = { ...V12_VERSIONS, ledgerUpstream: UPSTREAM, flags: offFlags };
    expect(await verifyV12(texts, { start, v12: caller })).toMatchObject({ ok: true });
  });
});

// ── コードが作った試験 ID の並び（T2 の成果物の generated_test_ids。旗 v12.ids。Issue #595）──────────────────

describe("T2 の成果物の generated_test_ids（旗 v12.ids の走りだけ。Issue #595）", () => {
  it("渡さなければ欄を書かない（今の記録とバイト列で同じ）。渡せば末尾に並びを書き、既存の欄・ほかの記録は今のまま", () => {
    const plain = buildV11aArtifacts(input());
    const specText = (artifacts: ReturnType<typeof buildV11aArtifacts>) => artifacts.find((artifact) => artifact.path === V11A_ARTIFACT_NAMES.testSpec)!.text;
    const plainKeys = Object.keys(JSON.parse(specText(plain)) as object);
    expect(plainKeys).not.toContain("generated_test_ids");
    const base = input();
    const ids = ["gen:default-value:R6:f.item.kind:normal"];
    const withIds = buildV11aArtifacts({ ...base, testSpec: { ...base.testSpec, generatedTestIds: ids } });
    const parsed = JSON.parse(specText(withIds)) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...plainKeys, "generated_test_ids"]);
    expect(parsed["generated_test_ids"]).toEqual(ids);
    const { generated_test_ids: _omit, ...rest } = parsed;
    expect(rest).toEqual(JSON.parse(specText(plain)));
    expect(withIds.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.testSpec)).toEqual(
      plain.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.testSpec),
    );
    // 空の並びも書く（ids on で作った試験が 0 の走り）
    const empty = JSON.parse(specText(buildV11aArtifacts({ ...base, testSpec: { ...base.testSpec, generatedTestIds: [] } }))) as Record<string, unknown>;
    expect(empty["generated_test_ids"]).toEqual([]);
  });
});

describe("T2 の成果物の llm_case_count・llm_response_chars（旗 v12.ids の走りだけ。Issue #625）", () => {
  it("渡さなければ欄を書かない（今の記録とバイト列で同じ）。渡せば末尾に場合の数と応答の文字数を書き、既存の欄（suite の形を含む）・ほかの記録は今のまま", () => {
    const specText = (artifacts: ReturnType<typeof buildV11aArtifacts>) => artifacts.find((artifact) => artifact.path === V11A_ARTIFACT_NAMES.testSpec)!.text;
    const base = input();
    const plain = buildV11aArtifacts(base);
    const plainKeys = Object.keys(JSON.parse(specText(plain)) as object);
    expect(plainKeys).not.toContain("llm_case_count");
    expect(plainKeys).not.toContain("llm_response_chars");
    const withIds = buildV11aArtifacts({ ...base, testSpec: { ...base.testSpec, generatedTestIds: [], cases: { count: 12, responseChars: 3456 } } });
    const parsed = JSON.parse(specText(withIds)) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...plainKeys, "generated_test_ids", "llm_case_count", "llm_response_chars"]);
    expect(parsed["llm_case_count"]).toBe(12);
    expect(parsed["llm_response_chars"]).toBe(3456);
    const { generated_test_ids: _ids, llm_case_count: _count, llm_response_chars: _chars, ...rest } = parsed;
    expect(rest).toEqual(JSON.parse(specText(plain)));
    expect(withIds.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.testSpec)).toEqual(
      plain.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.testSpec),
    );
  });
});

describe("T2 の成果物の frame_remaining_total・frame_generated_count（旗 v12.ids の段を回した走りだけ。Issue #653）", () => {
  const specText = (artifacts: ReturnType<typeof buildV11aArtifacts>) => artifacts.find((artifact) => artifact.path === V11A_ARTIFACT_NAMES.testSpec)!.text;

  it("渡さなければ欄を書かない（今の記録とバイト列で同じ）。渡せば場合の数の欄の後ろに枠の要約を書き、既存の欄・ほかの記録は今のまま", () => {
    const base = input();
    const plain = buildV11aArtifacts(base);
    const withCases = buildV11aArtifacts({ ...base, testSpec: { ...base.testSpec, generatedTestIds: [], cases: { count: 12, responseChars: 3456 } } });
    const withFrames = buildV11aArtifacts({
      ...base,
      testSpec: { ...base.testSpec, generatedTestIds: [], cases: { count: 12, responseChars: 3456 }, frames: { remaining: 70, generated: 10 } },
    });
    expect(Object.keys(JSON.parse(specText(plain)) as object)).not.toContain("frame_remaining_total");
    expect(Object.keys(JSON.parse(specText(withCases)) as object)).not.toContain("frame_remaining_total");
    const parsed = JSON.parse(specText(withFrames)) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...Object.keys(JSON.parse(specText(withCases)) as object), "frame_remaining_total", "frame_generated_count"]);
    expect(parsed["frame_remaining_total"]).toBe(70);
    expect(parsed["frame_generated_count"]).toBe(10);
    const { frame_remaining_total: _remaining, frame_generated_count: _generated, ...rest } = parsed;
    expect(rest).toEqual(JSON.parse(specText(withCases)));
    expect(withFrames.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.testSpec)).toEqual(
      plain.filter((artifact) => artifact.path !== V11A_ARTIFACT_NAMES.testSpec),
    );
  });

  it("checkpoint には載せない（場合の数と同じ。再開した組には無い）", async () => {
    const table = fixtureTable();
    const tableSha256 = await nameTableSha256(table);
    const list = fixtureList();
    const judgments = ["R1", "R2", "R3", "R4"].map((requirementId) => ({ requirementId, verdict: "accept" as const }));
    const carryOver = await deriveCarryOver({ list, table, semanticCheck: { tableSha256, judgments } });
    const spec = input().testSpec;
    const materials = {
      boundary: "t2-b1" as const,
      table,
      tableSha256,
      semanticCheck: { tableSha256, targets: judgments.map((judgment) => judgment.requirementId), judgments },
      judgeAdvice: undeterminedJudgeAdvice(list, table),
      carryOver,
    };
    const frozen = { suite: spec.suite, sha256: spec.sha256, observes: new Map(), coverage: spec.coverage, natures: new Map() };
    const options = { versions: { vocabulary: "v1", contract: "v0.2", prompt: "v1.2", factory: "0.0.0" }, planSha256: "a".repeat(64), sourceSha256: "b".repeat(64) };
    const without = buildStageCheckpoint({ materials: { ...materials, testSpec: frozen }, ...options });
    const withFrames = buildStageCheckpoint({
      materials: { ...materials, testSpec: { ...frozen, cases: { count: 1, responseChars: 2 }, frames: { remaining: 3, generated: 4 } } },
      ...options,
    });
    expect(stageJsonText(withFrames)).toBe(stageJsonText(without));
    expect(stageJsonText(withFrames)).not.toContain("frame");
  });
});

describe("段の走りの宣言のファイルの名前（計測の記録であって成果物ではない。Issue #687）", () => {
  it("--out の直下の固定の名前で、納品物の成果物・v1.1α の記録・探索の記録・納品物の定数の名前と重ならない", () => {
    expect(STAGE_DECLARATION_FILE).toBe("stage-declaration.yaml");
    expect(STAGE_DECLARATION_FILE.startsWith(`${ARTIFACTS_DIR}/`)).toBe(false);
    const artifactNames = buildV11aArtifacts(input()).map((artifact) => artifact.path);
    const bundleNames = (Object.values(bundleModule) as readonly unknown[]).filter((value): value is string => typeof value === "string");
    for (const name of [...artifactNames, ...Object.values(V11A_ARTIFACT_NAMES), V12_SEARCH_REPAIR_ARTIFACT_NAME, ...bundleNames]) {
      expect(name).not.toBe(STAGE_DECLARATION_FILE);
      expect(name.endsWith(`/${STAGE_DECLARATION_FILE}`)).toBe(false);
    }
  });
});

// ── 段の記録の形の誤りの種類（Issue #783）──────────────────────────────

describe("段の走りの記録に、形の誤りの種類を写す（Issue #783）", () => {
  const CONDITIONS: StageRunConditions = {
    model: "gpt-test",
    effort: "high",
    documents: [],
    judge: { primary: "llm", fallback: null },
    prompt_version: "v1.2",
    vocabulary_version: "v1",
    contract_version: "v0.2",
    factory_version: "0.0.0",
    spec_engine_version: "0.0.0",
    budget_usd: 1,
    deadline_ms: 60_000,
    timeout_ms: null,
  };
  const BASE_ATTEMPTS: StageRecord["attempts"] = {
    started: 1,
    responded: 0,
    errors: 1,
    cancelled_deadline: 0,
    cancelled_timeout: 0,
    not_started: { deadline: 0, budget: 0, limit: 0, timeout: 0 },
  };
  const MALFORMED = { "no-body": 0, "not-json": 0, envelope: 0, "wrong-stage": 0, schema: 1, other: 0 };
  const stageRecord = (attempts: StageRecord["attempts"]): StageRecord => ({
    stage: "write",
    operation: null,
    status: "failed",
    duration_ms: 1,
    calls: 1,
    missing_usage_calls: 0,
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    attempts,
    retries: { communication: 0, shape: 0, content: 0 },
    failure_kind: "malformed",
  });
  const outcomeOf = (stopped: FailureAttribution | null, stages: readonly StageRecord[]): StageRunOutcome => ({
    stages,
    stopped,
    boundaries: [],
    judgeVerdict: null,
    finalCarryOver: null,
    returnToPlan: false,
    costUsd: 0,
    durationSecs: 0,
  });
  const buildRecord = (outcome: StageRunOutcome) =>
    buildStageRunRecord({
      range: { start: "write", end: "judge" },
      input: null,
      planSha256: "a".repeat(64),
      sourceSha256: "b".repeat(64),
      checkpoints: [],
      conditions: CONDITIONS,
      outcome,
      exitCode: 1,
      v12: { testSpecInRange: false },
    });

  it("印のある走りは値が残り、印の無い走りは欄が無い（stopped・attempts・requests の 3 か所）", () => {
    const marked = buildRecord({
      ...outcomeOf({ stage: "write", kind: "malformed", malformed_kind: "schema" }, [
        stageRecord({ ...BASE_ATTEMPTS, malformed: MALFORMED }),
      ]),
      requests: [
        {
          stage_index: 0,
          start_ms: 0,
          end_ms: 1,
          end: "error",
          error_kind: "malformed",
          malformed_kind: "schema",
          usage: null,
          late: { usage: null, metered_stage_index: null },
        },
        { stage_index: 0, start_ms: 1, end_ms: 2, end: "response", error_kind: null, usage: null, late: { usage: null, metered_stage_index: null } },
      ],
    });
    expect(marked.stopped).toEqual({ stage: "write", kind: "malformed", malformed_kind: "schema" });
    expect((marked.stages as readonly StageRecord[])[0]?.attempts.malformed).toEqual(MALFORMED);
    const rows = marked.requests as readonly Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ error_kind: "malformed", malformed_kind: "schema" });
    expect("malformed_kind" in rows[1]!).toBe(false);

    const plain = buildRecord(outcomeOf({ stage: "write", kind: "malformed" }, [stageRecord(BASE_ATTEMPTS)]));
    expect(Object.keys(plain.stopped ?? {})).not.toContain("malformed_kind");
    const plainAttempts = (plain.stages as readonly StageRecord[])[0]?.attempts;
    expect(Object.keys(plainAttempts ?? {})).not.toContain("malformed");
    expect("requests" in plain).toBe(false);
  });
});
