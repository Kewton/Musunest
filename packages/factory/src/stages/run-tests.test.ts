// ⑤b 試験を流す（stages/run-tests.ts）の unit テスト（02 §1・§1.3・F-9・R-8）。
//
// ここで固定したいのは 5 つ。
//   1. 使う評価器の 7 種類（計算の値・検査・操作の条件・印・アプリ全体の集計・見出しごとの集計・精算）を、
//      それぞれ流して**一致と不一致**を判定すること
//   2. 入力の型と操作の実行の試験は、流さずに未解決として数え、合格にしないこと
//   3. 存在しない entity を指す試験は、評価器が空の結果を返しても合格にならないこと
//   4. 結び付けられない試験は不一致として数えること
//   5. 前半から持ち越した未達（別 file：pipeline.test.ts）と合わせて、⑦ が合格にしないこと
import type { NormalizedAppSpec } from "@musunest/appspec-schema";
import { evaluateRecord, fixedClock, normalizeSpec } from "@musunest/spec-engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTestSuite, type TestSuite } from "../fixed-test.js";
import { decideOutcome } from "../outcome.js";
import {
  toStageResults,
  type CorrespondenceEntry,
  type CorrespondenceResult,
  type FixedTest,
  type ReferenceRow,
  type RequirementClassification,
  type RoleEntry,
  type RoleNameMapping,
  type TestExpected,
  type TestInputContract,
  type TestTarget,
} from "../pipeline.js";
import { bindTests, type BindResult } from "./bind.js";
import * as bindModule from "./bind.js";
import {
  holdsWriteAnonymous,
  resolveReferenceEntity,
  runTests,
  type RunTestsInput,
  type TestBindings,
} from "./run-tests.js";
import { rowIdValueKeyReason } from "./test-suite.js";

const CLOCK = "2026-09-16T12:00:00+09:00";

/** 手で書いた宣言（抽象的な題材。受入の題材の言葉は使わない）。7 種類の評価器をすべて使う */
const DECLARATION_SOURCE = [
  "entities:",
  "  - name: record",
  "    fields:",
  "      amount: number",
  "      status:",
  "        type: enum",
  "        options:",
  "          open: 未処理",
  "          closed: 完了",
  "        default: open",
  "  - name: person",
  "    fields:",
  "      name: string",
  "  - name: payment",
  "    fields:",
  "      amount: number",
  "      payer:",
  "        type: ref",
  "        to: person",
  "      shares:",
  "        type: list",
  "        of: person",
  "views:",
  "  - name: records",
  "    type: list",
  "    entity: record",
  "    show: [amount, total]",
  "  - name: board",
  "    type: board",
  "    entity: record",
  "    columns: status",
  "    highlight: isOpen",
  "  - name: dashboard",
  "    type: dashboard",
  "    widgets:",
  "      - type: number",
  "        value: grandTotal",
  "      - type: bar",
  "        value: byStatus",
  "  - name: settlement",
  "    type: settlement",
  "    entity: person",
  "actions:",
  "  - name: add",
  "    entity: record",
  "    kind: create",
  "  - name: close",
  "    entity: record",
  "    kind: update",
  "    set:",
  "      status: closed",
  '    when: status == "open"',
  "validations:",
  "  - name: positive",
  "    entity: record",
  "    expression: amount > 0",
  "computed:",
  "  - name: total",
  "    entity: record",
  "    expression: amount * 2",
  "    type: number",
  "  - name: isOpen",
  "    entity: record",
  '    expression: status == "open"',
  "    type: boolean",
  "  - name: grandTotal",
  "    scope: app",
  "    aggregate:",
  "      sum: record.amount",
  "    type: number",
  "  - name: byStatus",
  "    aggregate:",
  "      count: record",
  "      groupBy: record.status",
  "    type: groups",
  "  - name: settlement",
  "    entity: person",
  "    settle:",
  "      expense: payment",
  "      amount: amount",
  "      payer: payer",
  "      shares: shares",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const normalized = async (source: string): Promise<NormalizedAppSpec> => {
  const result = await normalizeSpec(source);
  if (!result.ok) {
    throw new Error(`正規化できない: ${result.diagnostics.map((diagnostic) => diagnostic.code).join(" / ")}`);
  }
  return result.app;
};

const APP = await normalized(DECLARATION_SOURCE);

const target = (requirementId: string, kind: TestTarget["kind"], role: string): TestTarget => ({
  requirementId,
  kind,
  role,
});

const refRow = (
  requirementId: string,
  role: string,
  values: Readonly<Record<string, unknown>>,
): ReferenceRow => ({ target: target(requirementId, "entity", role), values });

const entry = (
  requirementId: string,
  locations: readonly CorrespondenceEntry["locations"][number][],
): CorrespondenceEntry => ({ requirementId, locations });

/**
 * 対応表（コードが確かめた後のもの）。要件 ID ごとに、場所を 1 つに決められるように並べてある。
 * R-5〜R-8 は、参照データの対象を実在の entity に結び付けるためにも使う。
 */
const correspondence: CorrespondenceResult = {
  entries: [
    entry("R-1", [{ kind: "computation", entity: "record", name: "total" }]),
    entry("R-2", [{ kind: "validation", entity: "record", name: "positive" }]),
    entry("R-3", [{ kind: "action", entity: "record", name: "close" }]),
    entry("R-4", [{ kind: "computation", entity: "record", name: "isOpen" }]),
    entry("R-5", [
      { kind: "computation", entity: null, name: "grandTotal" },
      { kind: "entity", entity: null, name: "record" },
    ]),
    entry("R-6", [
      { kind: "computation", entity: null, name: "byStatus" },
      { kind: "entity", entity: null, name: "record" },
    ]),
    entry("R-7", [
      { kind: "computation", entity: "person", name: "settlement" },
      { kind: "entity", entity: null, name: "person" },
    ]),
    entry("R-8", [{ kind: "entity", entity: null, name: "payment" }]),
    entry("R-9", [{ kind: "field", entity: "record", name: "amount" }]),
    entry("R-10", [{ kind: "entity", entity: null, name: "record" }]),
    entry("R-11", [{ kind: "computation", entity: "ghost", name: "ghostTotal" }]),
  ],
  misses: [],
};

/** 1 件の試験の下書き（省略した欄は既定で埋める） */
interface Draft {
  readonly id: string;
  readonly target: TestTarget;
  readonly operation: FixedTest["operation"];
  readonly input?: unknown;
  readonly inputContract?: TestInputContract;
  readonly referenceData?: readonly ReferenceRow[];
  readonly expected: TestExpected;
}

const draft = (over: Draft): Record<string, unknown> => ({
  kind: "normal",
  clock: CLOCK,
  input: {},
  referenceData: [],
  ...over,
});

function suiteOf(tests: readonly unknown[]): TestSuite {
  const checked = checkTestSuite(tests);
  if (!checked.ok) {
    throw new Error(`前提が壊れた: ${checked.problems.map((problem) => problem.field).join("・")}`);
  }
  return checked.suite;
}

const runOne = (test: Record<string, unknown>) =>
  runTests({ app: APP, suite: suiteOf([test]), correspondence });

/** 一致する（不一致も未解決も出ない）ことを確かめる */
function expectMatch(test: Record<string, unknown>): void {
  const result = runOne(test);
  expect({ mismatches: result.mismatches, unresolved: result.unresolved }).toEqual({
    mismatches: [],
    unresolved: [],
  });
}

/** 不一致になる（その試験の id が挙がる）ことを確かめる */
function expectMismatch(test: Record<string, unknown>): void {
  const result = runOne(test);
  expect(result.mismatches.map((mismatch) => mismatch.testId)).toEqual([String(test["id"])]);
}

// ── 1. 使う評価器（7 種類） ──────────────────────────────────────

describe("使う評価器（02 §1・§1.3）", () => {
  it("計算の値：evaluateRecord の computed を期待と比べる", () => {
    const base: Draft = {
      id: "compute",
      target: target("R-1", "computation", "合計を出す計算"),
      operation: "compute",
      input: { amount: 21 },
      expected: { kind: "ok", value: 42 },
    };
    expectMatch(draft(base));
    expectMismatch(draft({ ...base, expected: { kind: "ok", value: 43 } }));
  });

  it("検査：evaluateRecord の validations を期待と比べる", () => {
    const base: Draft = {
      id: "validate",
      target: target("R-2", "entity", "正の額の検査"),
      operation: "validate",
      input: { amount: -1 },
      expected: { kind: "error", code: "positive" },
    };
    expectMatch(draft(base));
    expectMismatch(draft({ ...base, expected: { kind: "ok", value: null } }));
  });

  it("操作の条件：allowsAction を期待と比べる", () => {
    const base: Draft = {
      id: "action",
      target: target("R-3", "operation", "閉じる操作"),
      operation: "action",
      input: { status: "open" },
      expected: { kind: "ok", value: true },
    };
    expectMatch(draft(base));
    expectMismatch(draft({ ...base, expected: { kind: "ok", value: false } }));
  });

  it("印：holdsExpression を期待と比べる", () => {
    const base: Draft = {
      id: "mark",
      target: target("R-4", "computation", "未処理の印"),
      operation: "screen",
      input: { status: "open" },
      expected: { kind: "ok", value: true },
    };
    expectMatch(draft(base));
    expectMismatch(draft({ ...base, input: { status: "closed" } }));
  });

  it("アプリ全体の集計：evaluateScope を期待と比べる", () => {
    const rows = [refRow("R-5", "記録する行", { amount: 10 }), refRow("R-5", "記録する行", { amount: 20 })];
    const base: Draft = {
      id: "app",
      target: target("R-5", "computation", "全体の合計"),
      operation: "aggregate",
      referenceData: rows,
      expected: { kind: "ok", value: 30 },
    };
    expectMatch(draft(base));
    expectMismatch(draft({ ...base, expected: { kind: "ok", value: 31 } }));
  });

  it("見出しごとの集計：groupValuesOf を期待と比べる", () => {
    const rows = [
      refRow("R-6", "記録する行", { status: "open" }),
      refRow("R-6", "記録する行", { status: "closed" }),
      refRow("R-6", "記録する行", { status: "open" }),
    ];
    const base: Draft = {
      id: "groups",
      target: target("R-6", "computation", "状態ごとの件数"),
      operation: "aggregate",
      referenceData: rows,
      expected: {
        kind: "ok",
        value: [
          { heading: "open", value: 2 },
          { heading: "closed", value: 1 },
        ],
      },
    };
    expectMatch(draft(base));
    expectMismatch(
      draft({
        ...base,
        expected: {
          kind: "ok",
          value: [
            { heading: "open", value: 1 },
            { heading: "closed", value: 2 },
          ],
        },
      }),
    );
  });

  it("精算：settleEntity を期待と比べる", () => {
    const rows = [
      refRow("R-7", "人", {}),
      refRow("R-7", "人", {}),
      refRow("R-7", "人", {}),
      refRow("R-8", "支払い", { amount: 1000, payer: "person-1", shares: ["person-1", "person-2", "person-3"] }),
    ];
    const base: Draft = {
      id: "settle",
      target: target("R-7", "computation", "精算"),
      operation: "compute",
      referenceData: rows,
      expected: {
        kind: "ok",
        value: [
          { from: "person-2", to: "person-1", amount: 333 },
          { from: "person-3", to: "person-1", amount: 333 },
        ],
      },
    };
    expectMatch(draft(base));
    expectMismatch(draft({ ...base, expected: { kind: "ok", value: [] } }));
  });
});

// ── 2. 未解決（評価器で確かめられない試験） ──────────────────────

describe("入力の型と操作の実行は、未解決として数え、合格にしない（02 §1.3・U-G）", () => {
  const inputType = draft({
    id: "input-type",
    target: target("R-9", "field", "金額の項目"),
    operation: "compute",
    expected: { kind: "ok", value: 0 },
  });
  const actionExecution = draft({
    id: "action-exec",
    target: target("R-10", "entity", "記録する行"),
    operation: "action",
    expected: { kind: "ok", value: 0 },
  });

  it("どちらも未解決に数え、不一致には数えない", () => {
    const result = runTests({ app: APP, suite: suiteOf([inputType, actionExecution]), correspondence });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["input-type", "action-exec"]);
  });

  it("未解決が残るかぎり、⑦ は合格（full）にしない", () => {
    const result = runTests({ app: APP, suite: suiteOf([inputType, actionExecution]), correspondence });
    const stage = toStageResults({
      staticCheckPassed: true,
      correspondenceMisses: 0,
      testMismatches: result.mismatches.length,
      testUnresolved: result.unresolved.length,
      unwritableRequirements: 0,
      limitReached: false,
      carriedOver: { reverseCheck: [], testSuite: [] },
    });
    expect(decideOutcome(stage).verdict).not.toBe("full");
  });
});

// ── 3. 存在しない entity・結び付けられない試験 ──────────────────

describe("結び付けと実在（02 §1・R-8）", () => {
  it("存在しない entity を指す試験は、評価器が空の結果を返しても合格にならない", () => {
    // 前提：評価器は存在しない entity にも空の結果を返す（R-8）
    const empty = evaluateRecord({ app: APP, entity: "ghost", record: {}, clock: fixedClock(CLOCK) });
    expect(empty).toEqual({ computed: {}, validations: [] });

    const ghost = draft({
      id: "ghost",
      target: target("R-11", "computation", "存在しない合計"),
      operation: "compute",
      expected: { kind: "ok", value: 0 },
    });
    const result = runTests({ app: APP, suite: suiteOf([ghost]), correspondence });
    expect(result.mismatches.map((mismatch) => mismatch.testId)).toEqual(["ghost"]);
    expect(result.mismatches[0]?.detail).toContain("ghostTotal");
  });

  it("種類が当たる場所が無い selector は、不一致として数える", () => {
    const unmatched = draft({
      id: "unmatched",
      target: target("R-9", "computation", "当たらない計算"),
      operation: "compute",
      expected: { kind: "ok", value: 0 },
    });
    const result = runTests({ app: APP, suite: suiteOf([unmatched]), correspondence });
    expect(result.mismatches.map((mismatch) => mismatch.testId)).toEqual(["unmatched"]);
  });
});

// ── 4. 提出された対応（③ の提出）で結び付ける（02 §1.3・R2-6・Issue #308）──

/** 役割 ID で対象を指す selector */
const roleTarget = (requirementId: string, kind: TestTarget["kind"], roleId: string): TestTarget => ({
  requirementId,
  kind,
  roleId,
});

describe("参照の entity は、提出された対応で結び付く（02 §1.3・R2-6・Issue #308）", () => {
  it("対応表の先頭の entity ではなく、提出された対応の名前を使う", () => {
    const table: CorrespondenceResult = {
      entries: [
        entry("R-7", [
          { kind: "entity", entity: null, name: "person" },
          { kind: "entity", entity: null, name: "payment" },
          { kind: "computation", entity: "person", name: "settlement" },
        ]),
      ],
      misses: [],
    };
    const mappings: readonly RoleNameMapping[] = [
      { roleId: "person", name: "person" },
      { roleId: "payment", name: "payment" },
    ];
    const rowTarget = roleTarget("R-7", "entity", "payment");

    // 提出された対応があれば、参照の entity は payment に結び付く
    expect(
      resolveReferenceEntity(rowTarget, { app: APP, suite: suiteOf([]), correspondence: table, mappings }),
    ).toBe("payment");
    // 対応が無ければ、対応表の先頭の entity（person）を採る古い経路になる
    expect(resolveReferenceEntity(rowTarget, { app: APP, suite: suiteOf([]), correspondence: table })).toBe("person");
  });
});

describe("同じ種類の場所が複数あっても、提出された対応が無ければ未解決にする（02 §1.3・Issue #308）", () => {
  it("view の場所が 4 個で対応が無ければ、不一致ではなく未解決に数える", () => {
    const table: CorrespondenceResult = {
      entries: [
        entry("R-30", [
          { kind: "view", entity: "record", name: "listA" },
          { kind: "view", entity: "record", name: "listB" },
          { kind: "view", entity: "record", name: "listC" },
          { kind: "view", entity: "record", name: "listD" },
        ]),
      ],
      misses: [],
    };
    const only = suiteOf([
      draft({
        id: "v",
        target: roleTarget("R-30", "screen", "record.list"),
        operation: "screen",
        expected: { kind: "ok", value: null },
      }),
    ]);
    const result = runTests({ app: APP, suite: only, correspondence: table, mappings: [] });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["v"]);
    expect(result.routes[0]?.route).toBe("ambiguity");
  });
});

// ── 5. 評価の方法は、対象の種類 × 操作で決める（02 §1.3・Issue #308）──────

/** 要件ごとの種類（②' の独立の分類）を付けた試験の組 */
function suiteWithClassifications(
  tests: readonly unknown[],
  classifications: readonly RequirementClassification[],
): TestSuite {
  const checked = checkTestSuite(tests);
  if (!checked.ok) throw new Error(`前提が壊れた: ${checked.problems.map((problem) => problem.field).join("・")}`);
  return { tests: checked.suite.tests, classifications };
}

describe("評価の方法の表（02 §1.3・Issue #308）", () => {
  const methodCorrespondence: CorrespondenceResult = {
    entries: [
      entry("R-3", [{ kind: "entity", entity: null, name: "record" }]),
      entry("R-9", [{ kind: "field", entity: "record", name: "amount" }]),
      entry("R-12", [{ kind: "view", entity: "record", name: "records" }]),
      entry("R-13", [{ kind: "entity", entity: null, name: "record" }]),
    ],
    misses: [],
  };
  const methodMappings: readonly RoleNameMapping[] = [
    { roleId: "record", name: "record" },
    { roleId: "record.amount", name: "amount" },
    { roleId: "record.records", name: "records" },
  ];
  const suite = suiteWithClassifications(
    [
      // 操作の実行（set を当てたあとの状態）… 未対応（未解決）
      draft({
        id: "op-exec",
        target: roleTarget("R-3", "entity", "record"),
        operation: "action",
        expected: { kind: "ok", value: true },
      }),
      // 項目の既定値 … 未対応（未解決）
      draft({
        id: "field-default",
        target: roleTarget("R-9", "field", "record.amount"),
        operation: "compute",
        expected: { kind: "ok", value: 0 },
      }),
      // 画面 … 構造の確認（view が実在し、show の名前が実在する）
      draft({
        id: "screen",
        target: roleTarget("R-12", "screen", "record.records"),
        operation: "screen",
        expected: { kind: "ok", value: null },
      }),
      // 在ることだけの entity … 構造の確認（create の操作がある）
      draft({
        id: "existence",
        target: roleTarget("R-13", "entity", "record"),
        operation: "compute",
        expected: { kind: "ok", value: null },
      }),
    ],
    [{ requirementId: "R-13", nature: "existence-only" }],
  );

  it("操作の実行と項目の既定値は未解決に数え、画面と在ることだけの要件は構造の確認で判定する", () => {
    const result = runTests({
      app: APP,
      suite,
      correspondence: methodCorrespondence,
      mappings: methodMappings,
    });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId).sort()).toEqual(["field-default", "op-exec"]);
    const routes = new Map(result.routes.map((route) => [route.testId, route.route]));
    expect(routes.get("op-exec")).toBe("ambiguity");
    expect(routes.get("field-default")).toBe("ambiguity");
    // 画面と在ることだけの要件は、不一致でも未解決でもない（構造の確認で一致した）
    expect(routes.has("screen")).toBe(false);
    expect(routes.has("existence")).toBe(false);
  });
});

// ── 6. 失敗を、行き先へ振り分ける（02 §1.3.1・Issue #308）──────────────

describe("失敗を行き先へ振り分ける（02 §1.3.1・Issue #308）", () => {
  const routeSuite = suiteOf([
    draft({
      id: "table-defect",
      target: roleTarget("R-20", "computation", "record.total"),
      operation: "compute",
      expected: { kind: "ok", value: 42 },
    }),
    draft({
      id: "element-missing",
      target: roleTarget("R-21", "computation", "record.ghost"),
      operation: "compute",
      expected: { kind: "ok", value: 0 },
    }),
    draft({
      id: "ambiguous",
      target: roleTarget("R-22", "screen", "record.records"),
      operation: "screen",
      expected: { kind: "ok", value: null },
    }),
  ]);
  const routeCorrespondence: CorrespondenceResult = {
    entries: [
      entry("R-20", [{ kind: "computation", entity: "record", name: "total" }]),
      entry("R-21", [{ kind: "computation", entity: "record", name: "ghost" }]),
      entry("R-22", [
        { kind: "view", entity: "record", name: "listA" },
        { kind: "view", entity: "record", name: "listB" },
      ]),
    ],
    misses: [],
  };
  const routeMappings: readonly RoleNameMapping[] = [
    { roleId: "record.total", name: "対応表に無い名前" },
    { roleId: "record.ghost", name: "ghost" },
  ];

  it("『対応の表の不備』『要素の欠落』『曖昧さ』に振り分ける", () => {
    const result = runTests({
      app: APP,
      suite: routeSuite,
      correspondence: routeCorrespondence,
      mappings: routeMappings,
    });
    const routes = new Map(result.routes.map((route) => [route.testId, route.route]));
    expect(routes.get("table-defect")).toBe("correspondence-defect");
    expect(routes.get("element-missing")).toBe("missing-element");
    expect(routes.get("ambiguous")).toBe("ambiguity");
    // 対応の表の不備・要素の欠落は不一致、曖昧さは未解決
    expect(result.mismatches.map((mismatch) => mismatch.testId).sort()).toEqual([
      "element-missing",
      "table-defect",
    ]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["ambiguous"]);
  });

  it("対応の名前が宣言に実在して対応表の外にあるときは、⑤a のやり直しに回す（③ のやり直しではない）", () => {
    const table: CorrespondenceResult = {
      entries: [entry("R-20", [{ kind: "entity", entity: null, name: "record" }])],
      misses: [],
    };
    const only = suiteOf([
      draft({
        id: "outside-real",
        target: roleTarget("R-20", "computation", "record.total"),
        operation: "compute",
        expected: { kind: "ok", value: 42 },
      }),
    ]);
    const result = runTests({
      app: APP,
      suite: only,
      correspondence: table,
      mappings: [{ roleId: "record.total", name: "total" }],
    });
    // total は宣言に実在し画面からも辿れる。対応表（R-20）が挙げていないだけなので、⑤a の表を作り直す。
    // ③ の対応（record.total → total）は正しく、③ をやり直しても直らない（Issue #322）
    expect(result.routes.map((route) => route.route)).toEqual(["correspondence-redo"]);
    expect(result.routes[0]?.requirementId).toBe("R-20");
    expect(result.routes[0]?.location).toEqual({ kind: "computation", entity: null, name: "total" });
  });
});

// ── 7. 名前の付け替えは、結び付けと判定を変えない（02 §1.3.1・Issue #308）──

describe("名前の付け替えは、結び付けと判定を変えない（02 §1.3.1・Issue #308）", () => {
  const suite = suiteOf([
    draft({
      id: "t1",
      target: roleTarget("R-1", "computation", "record.total"),
      operation: "compute",
      input: { amount: 21 },
      expected: { kind: "ok", value: 42 },
    }),
  ]);

  it("提出された対応で結び付き、entity の名前を付け替えても合格に寄らない", async () => {
    const table: CorrespondenceResult = {
      entries: [
        entry("R-1", [
          { kind: "entity", entity: null, name: "record" },
          { kind: "computation", entity: "record", name: "total" },
        ]),
      ],
      misses: [],
    };
    const mappings: readonly RoleNameMapping[] = [
      { roleId: "record", name: "record" },
      { roleId: "record.total", name: "total" },
    ];
    // 提出された対応で、計算 total に結び付く（対応表の先頭の場所ではない）
    const bound = bindTests({ suite, correspondence: table, mappings });
    expect(bound[0]?.kind).toBe("bound");

    // 宣言の entity を、試験の文に合わせて付け替えた版（疎通の確認で起きた形）
    const renamedSource = DECLARATION_SOURCE.replaceAll("record", "renamed");
    const renamedApp = await normalized(renamedSource);
    // 対応表と対応も一貫して付け替えれば、同じ判定（名前で合否は動かない）
    const renamedTable: CorrespondenceResult = {
      entries: [
        entry("R-1", [
          { kind: "entity", entity: null, name: "renamed" },
          { kind: "computation", entity: "renamed", name: "total" },
        ]),
      ],
      misses: [],
    };
    const renamedMappings: readonly RoleNameMapping[] = [
      { roleId: "record", name: "renamed" },
      { roleId: "record.total", name: "total" },
    ];
    const consistent = runTests({
      app: renamedApp,
      suite,
      correspondence: renamedTable,
      mappings: renamedMappings,
    });
    expect(consistent.mismatches).toEqual([]);

    // 宣言だけを付け替えて対応を据え置くと、結び付け先が実在せず合格に寄らない
    const stale = runTests({ app: renamedApp, suite, correspondence: table, mappings });
    expect(stale.mismatches.map((mismatch) => mismatch.testId)).toEqual(["t1"]);
  });
});

// ── 8. 値の鍵を、提出された対応で項目の名前に写す（02 §1.3・Issue #320）──────

/**
 * 役割 ID の鍵で書いた入力と参照データを、提出された対応で宣言の項目の名前に写してから評価する試験の
 * 題材。`contains: this` の行ごとの集計（`member.shareCount`）と、`within: this_month` のアプリ全体の
 * 集計（`monthCount`）を持つ。題材は抽象的なものだけを使い、受入の題材の言葉は使わない。
 */
const MAPPED_DECLARATION = [
  "entities:",
  "  - name: member",
  "    fields:",
  "      name: string",
  "  - name: expense",
  "    fields:",
  "      amount: number",
  "      spentOn: date",
  "      payer:",
  "        type: ref",
  "        to: member",
  "      participants:",
  "        type: list",
  "        of: member",
  "views:",
  "  - name: members",
  "    type: list",
  "    entity: member",
  "    show: [name, shareCount]",
  "  - name: expenses",
  "    type: list",
  "    entity: expense",
  "    show: [amount]",
  "  - name: dashboard",
  "    type: dashboard",
  "    widgets:",
  "      - type: number",
  "        value: monthCount",
  "actions: []",
  "validations: []",
  "computed:",
  "  - name: shareCount",
  "    entity: member",
  "    aggregate:",
  "      count: expense",
  "      where:",
  "        participants:",
  "          contains: this",
  "    type: number",
  "  - name: monthCount",
  "    scope: app",
  "    aggregate:",
  "      count: expense",
  "      where:",
  "        spentOn:",
  "          within: this_month",
  "    type: number",
  "permissions: []",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const MAPPED_APP = await normalized(MAPPED_DECLARATION);

/** 役割 ID の鍵で書いた参照データの 1 行 */
const refRoleRow = (
  requirementId: string,
  roleId: string,
  rowId: string,
  values: Readonly<Record<string, unknown>>,
): ReferenceRow => ({ target: roleTarget(requirementId, "entity", roleId), rowId, values });

const mappedCorrespondence: CorrespondenceResult = {
  entries: [
    entry("R-1", [
      { kind: "entity", entity: null, name: "member" },
      { kind: "computation", entity: "member", name: "shareCount" },
    ]),
    entry("R-2", [{ kind: "computation", entity: null, name: "monthCount" }]),
  ],
  misses: [],
};

/** ③ が提出した対応（役割 ID → 宣言の名前） */
const mappedMappings: readonly RoleNameMapping[] = [
  { roleId: "member", name: "member" },
  { roleId: "member.name", name: "name" },
  { roleId: "member.shareCount", name: "shareCount" },
  { roleId: "expense", name: "expense" },
  { roleId: "expense.amount", name: "amount" },
  { roleId: "expense.spentOn", name: "spentOn" },
  { roleId: "expense.payer", name: "payer" },
  { roleId: "expense.participants", name: "participants" },
  { roleId: "monthCount", name: "monthCount" },
];

describe("値の鍵を、提出された対応で項目の名前に写す（02 §1.3・Issue #320）", () => {
  it("contains: this の行ごとの集計：役割 ID の鍵が項目の名前へ写ってから評価される", () => {
    const test = draft({
      id: "share",
      target: roleTarget("R-1", "computation", "member.shareCount"),
      operation: "compute",
      input: { "member.name": "A" },
      inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: [] },
      referenceData: [
        refRoleRow("R-1", "expense", "e1", { "expense.amount": 100, "expense.participants": ["m1", "m2"] }),
        refRoleRow("R-1", "expense", "e2", { "expense.amount": 200, "expense.participants": ["m1"] }),
        refRoleRow("R-1", "expense", "e3", { "expense.amount": 300, "expense.participants": ["m2"] }),
      ],
      expected: { kind: "ok", value: 2 },
    });
    const result = runTests({
      app: MAPPED_APP,
      suite: suiteOf([test]),
      correspondence: mappedCorrespondence,
      mappings: mappedMappings,
    });
    // 写さなければ participants の鍵が残り、this を含む行を数えられず null になる（疎通の確認で起きた形）
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("within: this_month のアプリ全体の集計：参照データの鍵が項目の名前へ写ってから評価される", () => {
    const test = draft({
      id: "month",
      target: roleTarget("R-2", "computation", "monthCount"),
      operation: "aggregate",
      referenceData: [
        refRoleRow("R-2", "expense", "e1", { "expense.spentOn": "2026-09-01", "expense.amount": 100 }),
        refRoleRow("R-2", "expense", "e2", { "expense.spentOn": "2026-09-15", "expense.amount": 200 }),
        refRoleRow("R-2", "expense", "e3", { "expense.spentOn": "2026-08-31", "expense.amount": 300 }),
      ],
      expected: { kind: "ok", value: 2 },
    });
    const result = runTests({
      app: MAPPED_APP,
      suite: suiteOf([test]),
      correspondence: mappedCorrespondence,
      mappings: mappedMappings,
    });
    // 写さなければ spentOn の鍵が残り、今月の行を絞れず 0 になる（疎通の確認で起きた形）
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("対応に無い役割 ID の鍵があると、その試験は理由つきの未解決になる", () => {
    const test = draft({
      id: "input-unmapped",
      target: roleTarget("R-1", "computation", "member.shareCount"),
      operation: "compute",
      input: { "member.nickname": "A" },
      inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: [] },
      expected: { kind: "ok", value: 0 },
    });
    const result = runTests({
      app: MAPPED_APP,
      suite: suiteOf([test]),
      correspondence: mappedCorrespondence,
      mappings: mappedMappings,
    });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["input-unmapped"]);
    expect(result.unresolved[0]?.detail).toContain("member.nickname");
  });

  it("別の entity の項目の役割 ID の鍵があると、別の entity として理由つきの未解決になる", () => {
    const test = draft({
      id: "other-entity",
      target: roleTarget("R-1", "computation", "member.shareCount"),
      operation: "compute",
      input: { "expense.amount": 5 },
      inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: [] },
      expected: { kind: "ok", value: 0 },
    });
    const result = runTests({
      app: MAPPED_APP,
      suite: suiteOf([test]),
      correspondence: mappedCorrespondence,
      mappings: mappedMappings,
    });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["other-entity"]);
    expect(result.unresolved[0]?.detail).toContain("別の entity");
  });

  it("参照データの値の鍵に、対応に無い役割 ID があると未解決になる", () => {
    const test = draft({
      id: "ref-unmapped",
      target: roleTarget("R-1", "computation", "member.shareCount"),
      operation: "compute",
      input: { "member.name": "A" },
      inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: [] },
      referenceData: [refRoleRow("R-1", "expense", "e1", { "expense.nickname": "x" })],
      expected: { kind: "ok", value: 0 },
    });
    const result = runTests({
      app: MAPPED_APP,
      suite: suiteOf([test]),
      correspondence: mappedCorrespondence,
      mappings: mappedMappings,
    });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["ref-unmapped"]);
    expect(result.unresolved[0]?.detail).toContain("expense.nickname");
  });
});

describe("在ることだけの要件の create の操作は、構造の確認で通す（02 §1.3・Issue #320）", () => {
  const createSuite = suiteWithClassifications(
    [
      draft({
        id: "create",
        target: roleTarget("R-13", "operation", "record.add"),
        operation: "action",
        expected: { kind: "ok", value: null },
      }),
    ],
    [{ requirementId: "R-13", nature: "existence-only" }],
  );
  const createCorrespondence: CorrespondenceResult = {
    entries: [entry("R-13", [{ kind: "action", entity: "record", name: "add" }])],
    misses: [],
  };

  it("when の無い create の操作でも、未解決にならず構造の確認で一致する", () => {
    const result = runTests({
      app: APP,
      suite: createSuite,
      correspondence: createCorrespondence,
      mappings: [{ roleId: "record.add", name: "add" }],
    });
    // 実行は評価器で確かめられないが、create の操作と一覧があるので構造の確認で通る（未解決にしない）
    expect(result.unresolved).toEqual([]);
    expect(result.mismatches).toEqual([]);
  });
});

// ── 9. 空であることを明示した entity（02 §1・②'・Issue #322）──────────────

describe("空であることを明示した entity は、空の集合として集計する（02 §1・②'・Issue #322）", () => {
  it("emptyEntities に挙げた entity は 0 件として扱われ、集計が 0 になる", () => {
    // `shareCount` は、member をこの行として expense を数える行ごとの集計。
    // 参照データが空でも、`emptyEntities: ["expense"]` があれば expense は「行が 0 件」と分かる
    const test = draft({
      id: "empty-collection",
      target: roleTarget("R-1", "computation", "member.shareCount"),
      operation: "compute",
      input: { "member.name": "A" },
      inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: ["expense"] },
      referenceData: [],
      expected: { kind: "ok", value: 0 },
    });
    const result = runTests({
      app: MAPPED_APP,
      suite: suiteOf([test]),
      correspondence: mappedCorrespondence,
      mappings: mappedMappings,
    });
    // 空の集合を渡さなければ 0 ではなく null になり、不一致になる（疎通の確認で起きた形）
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });
});

// ── 10. 項目 × 画面（02 §1.3・Issue #324）──────────────────────────────

/**
 * 「項目 × 画面」の試験に使う宣言（抽象的な題材）。`record` は一覧で `show` を明示して一部の項目だけを
 * 出し、`other` は `show` を省略して全部を出す（種類なしの一覧）。
 */
const FIELD_SCREEN_DECLARATION = [
  "entities:",
  "  - name: record",
  "    fields:",
  "      shown: string",
  "      hidden: string",
  "  - name: other",
  "    fields:",
  "      anything: string",
  "views:",
  "  - name: records",
  "    type: table",
  "    entity: record",
  "    show: [shown]",
  "  - name: others",
  "    entity: other",
  "actions: []",
  "validations: []",
  "computed: []",
  "permissions: []",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const FIELD_SCREEN_APP = await normalized(FIELD_SCREEN_DECLARATION);

/** 対応表（コードが確かめた後のもの）。要件ごとに、項目の場所を 1 つに決められるように並べてある */
const fieldScreenCorrespondence: CorrespondenceResult = {
  entries: [
    entry("R-1", [{ kind: "field", entity: "record", name: "shown" }]),
    entry("R-2", [{ kind: "field", entity: "record", name: "hidden" }]),
    entry("R-3", [{ kind: "field", entity: "other", name: "anything" }]),
  ],
  misses: [],
};

/** ③ が提出した対応（項目の役割 ID → 宣言の項目の名前） */
const fieldScreenMappings: readonly RoleNameMapping[] = [
  { roleId: "record.shown", name: "shown" },
  { roleId: "record.hidden", name: "hidden" },
  { roleId: "other.anything", name: "anything" },
];

/** 項目を対象にした画面の試験 1 件（操作は screen） */
const fieldScreenTest = (id: string, requirementId: string, roleId: string): Record<string, unknown> =>
  draft({
    id,
    target: roleTarget(requirementId, "field", roleId),
    operation: "screen",
    expected: { kind: "ok", value: null },
  });

describe("項目 × 画面（02 §1.3・Issue #324）", () => {
  it("項目が一覧か表から辿れれば通り、辿れなければ理由つきの不一致になり、未解決にならない", () => {
    const result = runTests({
      app: FIELD_SCREEN_APP,
      suite: suiteOf([
        fieldScreenTest("shown", "R-1", "record.shown"),
        fieldScreenTest("hidden", "R-2", "record.hidden"),
      ]),
      correspondence: fieldScreenCorrespondence,
      mappings: fieldScreenMappings,
    });
    // 未対応（未解決）ではなく、構造の確認で判定する。辿れない項目は不一致（理由つき）になる
    expect(result.unresolved).toEqual([]);
    expect(result.mismatches.map((mismatch) => mismatch.testId)).toEqual(["hidden"]);
    expect(result.mismatches[0]?.detail).toContain("画面から辿れない");
    // 不一致は ⑥ 直す（宣言の要素の欠落）へ回る
    expect(result.routes.find((route) => route.testId === "hidden")?.route).toBe("missing-element");
  });

  it("`show` を省略して全部を出す一覧の項目は、画面から辿れる（落ちにしない）", () => {
    const result = runTests({
      app: FIELD_SCREEN_APP,
      suite: suiteOf([fieldScreenTest("anything", "R-3", "other.anything")]),
      correspondence: fieldScreenCorrespondence,
      mappings: fieldScreenMappings,
    });
    expect({ mismatches: result.mismatches, unresolved: result.unresolved }).toEqual({
      mismatches: [],
      unresolved: [],
    });
    expect(result.routes).toEqual([]);
  });
});

// ── 11. 構造の検査（02 §1.3・Issue #387）──────────────────────────────

/** 構造の検査に使う対応表（対象と、参照する役割を、提出された対応で写せるように並べてある） */
const structureCorrespondence: CorrespondenceResult = {
  entries: [
    entry("R-1", [{ kind: "computation", entity: "record", name: "total" }]),
    entry("R-3", [{ kind: "action", entity: "record", name: "close" }]),
    entry("R-9", [{ kind: "field", entity: "record", name: "amount" }]),
    entry("R-10", [{ kind: "field", entity: "payment", name: "payer" }]),
    entry("R-11", [{ kind: "field", entity: "payment", name: "shares" }]),
    entry("R-12", [{ kind: "view", entity: "record", name: "records" }]),
    entry("R-13", [{ kind: "action", entity: "record", name: "add" }]),
  ],
  misses: [],
};

const structureMappings: readonly RoleNameMapping[] = [
  { roleId: "record", name: "record" },
  { roleId: "person", name: "person" },
  { roleId: "record.total", name: "total" },
  { roleId: "record.close", name: "close" },
  { roleId: "record.add", name: "add" },
  { roleId: "record.amount", name: "amount" },
  { roleId: "payment.payer", name: "payer" },
  { roleId: "payment.shares", name: "shares" },
  { roleId: "record.records", name: "records" },
];

/** 構造の検査 1 件の下書き（操作は structure、期待は「成り立つ」、assertion を添える） */
const structureTest = (
  id: string,
  requirementId: string,
  kind: TestTarget["kind"],
  roleId: string,
  assertion: Record<string, unknown>,
): Record<string, unknown> => ({
  ...draft({
    id,
    target: roleTarget(requirementId, kind, roleId),
    operation: "structure",
    expected: { kind: "ok", value: true },
  }),
  assertion,
});

/** 構造の検査を、APP の宣言と構造の検査用の対応で流す */
const runStructureTests = (tests: readonly Record<string, unknown>[], app = APP) =>
  runTests({ app, suite: suiteOf(tests), correspondence: structureCorrespondence, mappings: structureMappings });

/** 構造の検査を流して、不一致になった試験 ID を返す */
const structureMismatchIds = (tests: readonly Record<string, unknown>[], app = APP): readonly string[] =>
  runStructureTests(tests, app).mismatches.map((mismatch) => mismatch.testId);

describe("構造の検査：field-type（02 §1.3・Issue #387）", () => {
  it("種類が合えば合格、種類違い・参照の取り違え・参照先違いは不一致", () => {
    // 種類が合えば合格
    expect(
      structureMismatchIds([
        structureTest("ft-ok", "R-9", "field", "record.amount", { check: "field-type", expected: "number" }),
      ]),
    ).toEqual([]);
    // 種類違いは不一致
    expect(
      structureMismatchIds([
        structureTest("ft-kind", "R-9", "field", "record.amount", { check: "field-type", expected: "string" }),
      ]),
    ).toEqual(["ft-kind"]);
    // ref を期待して参照の並び（list of）の項目は不一致
    expect(
      structureMismatchIds([
        structureTest("ft-ref-list", "R-11", "field", "payment.shares", {
          check: "field-type",
          expected: "ref",
          refEntity: "person",
        }),
      ]),
    ).toEqual(["ft-ref-list"]);
    // 文字列の並びと参照の並びの取り違え（参照の並びに、参照先を書かない期待）は不一致
    expect(
      structureMismatchIds([
        structureTest("ft-str-list", "R-11", "field", "payment.shares", { check: "field-type", expected: "list" }),
      ]),
    ).toEqual(["ft-str-list"]);
    // 参照の並びは、参照先が合えば合格
    expect(
      structureMismatchIds([
        structureTest("ft-list-ok", "R-11", "field", "payment.shares", {
          check: "field-type",
          expected: "list",
          refEntity: "person",
        }),
      ]),
    ).toEqual([]);
    // 参照先が違うと不一致
    expect(
      structureMismatchIds([
        structureTest("ft-target", "R-11", "field", "payment.shares", {
          check: "field-type",
          expected: "list",
          refEntity: "record",
        }),
      ]),
    ).toEqual(["ft-target"]);
    // ref は参照先が合えば合格、違えば不一致
    expect(
      structureMismatchIds([
        structureTest("ft-ref-ok", "R-10", "field", "payment.payer", {
          check: "field-type",
          expected: "ref",
          refEntity: "person",
        }),
      ]),
    ).toEqual([]);
    expect(
      structureMismatchIds([
        structureTest("ft-ref-target", "R-10", "field", "payment.payer", {
          check: "field-type",
          expected: "ref",
          refEntity: "record",
        }),
      ]),
    ).toEqual(["ft-ref-target"]);
  });
});

describe("構造の検査：action-kind・action-unconditioned（02 §1.3・Issue #387）", () => {
  it("種類違い・when のある操作は不一致", () => {
    // 種類が合えば合格（close は update）
    expect(
      structureMismatchIds([
        structureTest("ak-ok", "R-3", "operation", "record.close", { check: "action-kind", expected: "update" }),
      ]),
    ).toEqual([]);
    // 種類違いは不一致
    expect(
      structureMismatchIds([
        structureTest("ak-kind", "R-3", "operation", "record.close", { check: "action-kind", expected: "create" }),
      ]),
    ).toEqual(["ak-kind"]);
    // when の無い create は合格
    expect(
      structureMismatchIds([
        structureTest("au-ok", "R-13", "operation", "record.add", { check: "action-unconditioned" }),
      ]),
    ).toEqual([]);
    // when のある操作は不一致
    expect(
      structureMismatchIds([
        structureTest("au-when", "R-3", "operation", "record.close", { check: "action-unconditioned" }),
      ]),
    ).toEqual(["au-when"]);
  });
});

/**
 * 「構造の検査 view-shows」に使う宣言（抽象的な題材）。`records` は `show` に `shown` だけを出し、
 * `allRecords` は `show` を省いて全部を出し、`otherRecords` は別の項目だけを出す。
 */
const VIEWS_DECLARATION = [
  "entities:",
  "  - name: record",
  "    fields:",
  "      shown: string",
  "      hidden: string",
  "      count: number",
  "views:",
  "  - name: records",
  "    type: list",
  "    entity: record",
  "    show: [shown]",
  "  - name: allRecords",
  "    entity: record",
  "  - name: otherRecords",
  "    type: list",
  "    entity: record",
  "    show: [hidden]",
  "actions: []",
  "validations: []",
  "computed:",
  "  - name: doubled",
  "    entity: record",
  "    expression: count * 2",
  "    type: number",
  "permissions: []",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const VIEWS_APP = await normalized(VIEWS_DECLARATION);

const viewsCorrespondence: CorrespondenceResult = {
  entries: [
    entry("R-1", [{ kind: "view", entity: "record", name: "records" }]),
    entry("R-2", [{ kind: "view", entity: "record", name: "allRecords" }]),
  ],
  misses: [],
};

const viewsMappings: readonly RoleNameMapping[] = [
  { roleId: "record.records", name: "records" },
  { roleId: "record.allRecords", name: "allRecords" },
  { roleId: "record.shown", name: "shown" },
  { roleId: "record.hidden", name: "hidden" },
  { roleId: "record.doubled", name: "doubled" },
];

describe("構造の検査：view-shows（02 §1.3・Issue #387）", () => {
  const viewTest = (id: string, requirementId: string, viewRoleId: string, role: string) =>
    structureTest(id, requirementId, "screen", viewRoleId, { check: "view-shows", role });
  const run = (tests: readonly Record<string, unknown>[]) =>
    runTests({ app: VIEWS_APP, suite: suiteOf(tests), correspondence: viewsCorrespondence, mappings: viewsMappings });

  it("表示していれば合格、表示しない部品・別の画面だけの表示は不一致", () => {
    // records は show に shown を出す → 合格
    expect(run([viewTest("vs-shown", "R-1", "record.records", "record.shown")]).mismatches).toEqual([]);
    // records は計算 doubled を表示しない → 不一致
    expect(
      run([viewTest("vs-computed", "R-1", "record.records", "record.doubled")]).mismatches.map(
        (mismatch) => mismatch.testId,
      ),
    ).toEqual(["vs-computed"]);
    // hidden は別の画面（otherRecords）にだけ出る → records では不一致
    expect(
      run([viewTest("vs-other", "R-1", "record.records", "record.hidden")]).mismatches.map(
        (mismatch) => mismatch.testId,
      ),
    ).toEqual(["vs-other"]);
  });

  it("`show` を省いた部品は、語彙の決まりどおりに全部を並べる", () => {
    expect(
      run([
        viewTest("vs-all-field", "R-2", "record.allRecords", "record.hidden"),
        viewTest("vs-all-computed", "R-2", "record.allRecords", "record.doubled"),
      ]).mismatches,
    ).toEqual([]);
  });
});

describe("構造の検査：aggregate-no-period（02 §1.3・Issue #387）", () => {
  it("行を結び付ける絞り込みだけなら合格・within を足すと不一致", () => {
    const contains = structureTest("an-ok", "R-1", "computation", "member.shareCount", {
      check: "aggregate-no-period",
    });
    const within = structureTest("an-within", "R-2", "computation", "monthCount", {
      check: "aggregate-no-period",
    });
    const result = runTests({
      app: MAPPED_APP,
      suite: suiteOf([contains, within]),
      correspondence: mappedCorrespondence,
      mappings: mappedMappings,
    });
    expect(result.mismatches.map((mismatch) => mismatch.testId)).toEqual(["an-within"]);
    expect(result.unresolved).toEqual([]);
  });
});

describe("構造の検査：役割が結び付かないと未解決（02 §1.3・Issue #387）", () => {
  it("提出された対応に無い役割 ID の対象は未解決", () => {
    const unmapped = structureTest("su-unmapped", "R-9", "field", "record.unknown", {
      check: "field-type",
      expected: "number",
    });
    const result = runStructureTests([unmapped]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["su-unmapped"]);
    expect(result.routes[0]?.route).toBe("ambiguity");
  });

  it("参照する役割 ID に提出された対応が無いと未解決", () => {
    const refUnknown = structureTest("su-ref", "R-10", "field", "payment.payer", {
      check: "field-type",
      expected: "ref",
      refEntity: "person.unknown",
    });
    const result = runStructureTests([refUnknown]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["su-ref"]);
  });
});

describe("構造の検査の記録とほかの試験への影響（02 §1.3・Issue #387）", () => {
  it("1 件ごとに、試験 ID・要件 ID・検査の中身・結果を記録し、合格・不一致・未解決を区別する", () => {
    const ok = structureTest("s-ok", "R-9", "field", "record.amount", { check: "field-type", expected: "number" });
    const bad = structureTest("s-bad", "R-9", "field", "record.amount", { check: "field-type", expected: "string" });
    const unknown = structureTest("s-unknown", "R-9", "field", "record.unknown", {
      check: "field-type",
      expected: "number",
    });
    const result = runStructureTests([ok, bad, unknown]);
    expect(result.structural).toEqual([
      { testId: "s-ok", requirementId: "R-9", check: "field-type", result: "pass", detail: expect.any(String) },
      { testId: "s-bad", requirementId: "R-9", check: "field-type", result: "mismatch", detail: expect.any(String) },
      { testId: "s-unknown", requirementId: "R-9", check: "field-type", result: "unresolved", detail: expect.any(String) },
    ]);
  });

  it("構造の検査が成り立っても、ほかの試験の未解決は消えない", () => {
    const structure = structureTest("s-pass", "R-9", "field", "record.amount", {
      check: "field-type",
      expected: "number",
    });
    const unresolvedField = draft({
      id: "u-field",
      target: roleTarget("R-9", "field", "record.amount"),
      operation: "compute",
      expected: { kind: "ok", value: 0 },
    });
    const result = runStructureTests([structure, unresolvedField]);
    expect(result.mismatches).toEqual([]);
    // 構造の検査は合格しているのに、ほかの試験の未解決（入力の型）は残る
    expect(result.structural.map((entry) => entry.result)).toEqual(["pass"]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["u-field"]);
  });
});

// ── 12. 構造の検査：write-anonymous（02 §1.3・Issue #393）────────────────

/** `write` の権限を外した定義（read だけ） */
const READ_ONLY_APP = await normalized(
  DECLARATION_SOURCE.replace("  - name: write\n    subject: minIdentity\n", ""),
);
/** `read` の権限を外した定義（write と匿名の本人確認だけ） */
const WRITE_NO_READ_APP = await normalized(
  DECLARATION_SOURCE.replace("  - name: read\n    subject: minIdentity\n", ""),
);
/** 対象の操作（add）を消して、別の操作（close）だけを残した定義 */
const WITHOUT_ADD_APP = await normalized(
  DECLARATION_SOURCE.replace("  - name: add\n    entity: record\n    kind: create\n", ""),
);

/** write-anonymous の構造の検査 1 件（対象は操作 record.add） */
const writeAnonymousTest = (id: string, requirementId: string, roleId: string): Record<string, unknown> =>
  structureTest(id, requirementId, "operation", roleId, { check: "write-anonymous" });

describe("構造の検査：write-anonymous（02 §1.3・Issue #393）", () => {
  it("操作が在り、write があり、anonymous なら成り立つ", () => {
    const result = runStructureTests([writeAnonymousTest("wa-ok", "R-13", "record.add")]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("権限に write が無い宣言は不一致になる（action-kind・action-unconditioned が成り立っても）", () => {
    const result = runStructureTests(
      [
        structureTest("ak", "R-13", "operation", "record.add", { check: "action-kind", expected: "create" }),
        structureTest("au", "R-13", "operation", "record.add", { check: "action-unconditioned" }),
        writeAnonymousTest("wa", "R-13", "record.add"),
      ],
      READ_ONLY_APP,
    );
    // action-kind・action-unconditioned は成り立ち、write-anonymous だけが不一致になる
    expect(result.mismatches.map((mismatch) => mismatch.testId)).toEqual(["wa"]);
    expect(result.unresolved).toEqual([]);
  });

  it("read だけの宣言は不一致。read が無くても write と anonymous があれば成り立つ", () => {
    expect(structureMismatchIds([writeAnonymousTest("wa", "R-13", "record.add")], READ_ONLY_APP)).toEqual(["wa"]);
    expect(structureMismatchIds([writeAnonymousTest("wa", "R-13", "record.add")], WRITE_NO_READ_APP)).toEqual([]);
  });

  it("対象の操作を消して別の操作だけを残した宣言では成り立たない（未解決）", () => {
    const result = runStructureTests([writeAnonymousTest("wa", "R-13", "record.add")], WITHOUT_ADD_APP);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["wa"]);
  });

  it("役割の対応が欠けていれば成り立たない（未解決）", () => {
    const withoutAdd = structureMappings.filter((mapping) => mapping.roleId !== "record.add");
    const result = runTests({
      app: APP,
      suite: suiteOf([writeAnonymousTest("wa", "R-13", "record.add")]),
      correspondence: structureCorrespondence,
      mappings: withoutAdd,
    });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["wa"]);
  });

  it("別の entity の場所に結び付いた例では成り立たない", () => {
    const otherEntity: CorrespondenceResult = {
      entries: [entry("R-13", [{ kind: "action", entity: "person", name: "add" }])],
      misses: [],
    };
    const result = runTests({
      app: APP,
      suite: suiteOf([writeAnonymousTest("wa", "R-13", "record.add")]),
      correspondence: otherEntity,
      mappings: [{ roleId: "record.add", name: "add" }],
    });
    // 結び付いた場所は person の add だが、宣言の add は record に在る（別の entity として未解決）
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["wa"]);
  });

  it("判定の関数に不正な mode・subject を与えると成り立たない（防御）", () => {
    const withSpec = (permissions: readonly unknown[], mode: string): NormalizedAppSpec =>
      ({ spec: { permissions, minIdentity: { mode } } }) as unknown as NormalizedAppSpec;
    expect(holdsWriteAnonymous(withSpec([{ name: "write", subject: "minIdentity" }], "anonymous"))).toBe(true);
    expect(holdsWriteAnonymous(withSpec([{ name: "write", subject: "other" }], "anonymous"))).toBe(false);
    expect(holdsWriteAnonymous(withSpec([{ name: "write", subject: "minIdentity" }], "login"))).toBe(false);
    expect(holdsWriteAnonymous(withSpec([{ name: "read", subject: "minIdentity" }], "anonymous"))).toBe(false);
  });

  it("不正な mode・subject の宣言は、静的チェックが止める", async () => {
    expect((await normalizeSpec(DECLARATION_SOURCE.replace("mode: anonymous", "mode: login"))).ok).toBe(false);
    const badSubject = DECLARATION_SOURCE.replace(
      "  - name: write\n    subject: minIdentity",
      "  - name: write\n    subject: other",
    );
    expect((await normalizeSpec(badSubject)).ok).toBe(false);
  });

  it("write-anonymous の結果も、1 件ごとに記録される", () => {
    const result = runStructureTests([writeAnonymousTest("wa-ok", "R-13", "record.add")]);
    expect(result.structural).toEqual([
      {
        testId: "wa-ok",
        requirementId: "R-13",
        check: "write-anonymous",
        result: "pass",
        detail: expect.any(String),
      },
    ]);
  });
});

// ── 値の鍵 id・rowId の文言を、②' と同じにする（§1・②'・Issue #409）──────────────

/** `rowId` という項目を持つ宣言（対応に無い鍵でも、宣言の項目名として通ることを確かめる） */
const ROW_ID_DECLARATION = [
  "entities:",
  "  - name: record",
  "    fields:",
  "      rowId: string",
  "      amount: number",
  "views:",
  "  - name: records",
  "    type: list",
  "    entity: record",
  "    show: [total]",
  "actions: []",
  "validations: []",
  "computed:",
  "  - name: total",
  "    entity: record",
  "    expression: amount * 2",
  "    type: number",
  "permissions: []",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const ROW_ID_APP = await normalized(ROW_ID_DECLARATION);

const rowIdCorrespondence: CorrespondenceResult = {
  entries: [entry("R-1", [{ kind: "computation", entity: "record", name: "total" }])],
  misses: [],
};

const rowIdMappings: readonly RoleNameMapping[] = [
  { roleId: "record", name: "record" },
  { roleId: "record.total", name: "total" },
];

describe("値の鍵 id・rowId の文言を、②' と同じにする（§1・②'・Issue #409）", () => {
  it("対応に無い id・rowId の鍵を持つ入力は、②' と同じ文言の未解決になる", () => {
    for (const key of ["id", "rowId"]) {
      const test = draft({
        id: `input-${key}`,
        target: roleTarget("R-1", "computation", "member.shareCount"),
        operation: "compute",
        input: { [key]: "m1" },
        expected: { kind: "ok", value: 0 },
      });
      const result = runTests({
        app: MAPPED_APP,
        suite: suiteOf([test]),
        correspondence: mappedCorrespondence,
        mappings: mappedMappings,
      });
      expect(result.mismatches).toEqual([]);
      expect(result.unresolved.map((entry) => entry.testId)).toEqual([`input-${key}`]);
      expect(result.unresolved[0]?.detail).toBe(rowIdValueKeyReason(key));
    }
  });

  it("対応に無い id・rowId の鍵を持つ参照の行も、②' と同じ文言の未解決になる", () => {
    for (const key of ["id", "rowId"]) {
      const test = draft({
        id: `ref-${key}`,
        target: roleTarget("R-1", "computation", "member.shareCount"),
        operation: "compute",
        input: { "member.name": "A" },
        inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: [] },
        referenceData: [refRoleRow("R-1", "expense", "e1", { [key]: "x" })],
        expected: { kind: "ok", value: 0 },
      });
      const result = runTests({
        app: MAPPED_APP,
        suite: suiteOf([test]),
        correspondence: mappedCorrespondence,
        mappings: mappedMappings,
      });
      expect(result.mismatches).toEqual([]);
      expect(result.unresolved.map((entry) => entry.testId)).toEqual([`ref-${key}`]);
      expect(result.unresolved[0]?.detail).toBe(rowIdValueKeyReason(key));
    }
  });

  it("宣言に rowId という項目があり対応が無いときは、宣言の項目名として通る（互換の回帰）", () => {
    const test = draft({
      id: "rowid-field",
      target: roleTarget("R-1", "computation", "record.total"),
      operation: "compute",
      input: { rowId: "r1", amount: 21 },
      inputContract: { rowId: "r1", targetRowId: "r1", emptyEntities: [] },
      expected: { kind: "ok", value: 42 },
    });
    const result = runTests({
      app: ROW_ID_APP,
      suite: suiteOf([test]),
      correspondence: rowIdCorrespondence,
      mappings: rowIdMappings,
    });
    // 対応に無い rowId・amount は、宣言の項目の名前としてそのまま使われる（未解決にしない）
    expect({ mismatches: result.mismatches, unresolved: result.unresolved }).toEqual({ mismatches: [], unresolved: [] });
  });
});

// ── 構造の検査の行き先：対応表の外は ⑤a のやり直しへ（Issue #431）──────────────

/** 新契約の役割 ID の表（entity `record`・項目 `amount`・項目 `name`（record には無い）） */
const ROUTE_ROLES: readonly RoleEntry[] = [
  { roleId: "record", kind: "entity", entity: null, name: "record", shared: true, aliasOf: null },
  { roleId: "record.amount", kind: "field", entity: "record", name: "amount", shared: false, aliasOf: null },
  { roleId: "record.name", kind: "field", entity: "record", name: "name", shared: false, aliasOf: null },
];

/** 構造の検査 1 件（対象は項目。`field-type` だけを使う） */
const routeStructure = (roleId: string, expected: string): Record<string, unknown> => ({
  ...draft({
    id: "struct",
    target: roleTarget("R-1", "field", roleId),
    operation: "structure",
    expected: { kind: "ok", value: true },
  }),
  assertion: { check: "field-type", expected },
});

/** R-1 の対応表は entity record だけを挙げ、項目を挙げていない（＝構造の検査が結び付かない） */
const outsideTable: CorrespondenceResult = {
  entries: [entry("R-1", [{ kind: "entity", entity: null, name: "record" }])],
  misses: [],
};

describe("構造の検査が対応表の外になるときの行き先（02 §1.3.1・Issue #431）", () => {
  it("対応の場所が実在するなら、判定は未解決のまま要件 ID・場所つきで ⑤a のやり直しに回す", () => {
    const result = runTests({
      app: APP,
      suite: suiteOf([routeStructure("record.amount", "number")]),
      correspondence: outsideTable,
      mappings: [
        { roleId: "record", name: "record" },
        { roleId: "record.amount", name: "amount" },
      ],
      roles: ROUTE_ROLES,
    });
    // 判定は未解決のまま（不一致にしない）
    expect(result.unresolved.map((unresolved) => unresolved.testId)).toEqual(["struct"]);
    expect(result.mismatches).toEqual([]);
    const route = result.routes.find((candidate) => candidate.testId === "struct");
    expect(route?.route).toBe("correspondence-redo");
    expect(route?.requirementId).toBe("R-1");
    expect(route?.location).toEqual({ kind: "field", entity: "record", name: "amount" });
  });

  it("対応の場所が宣言に実在しなければ correspondence-defect になる", () => {
    // 別 entity（person）には name があるが、entity record には無い（別 entity の同名を実在と見なさない）
    const result = runTests({
      app: APP,
      suite: suiteOf([routeStructure("record.name", "string")]),
      correspondence: outsideTable,
      mappings: [
        { roleId: "record", name: "record" },
        { roleId: "record.name", name: "name" },
      ],
      roles: ROUTE_ROLES,
    });
    expect(result.unresolved.map((unresolved) => unresolved.testId)).toEqual(["struct"]);
    const route = result.routes.find((candidate) => candidate.testId === "struct");
    expect(route?.route).toBe("correspondence-defect");
  });

  it("所属 entity の mapping が引けないときは、null の場所を組まず ⑤a のやり直しに回さない", () => {
    // record.amount の対応はあるが、所属 entity（record）の対応だけ欠けている
    const result = runTests({
      app: APP,
      suite: suiteOf([routeStructure("record.amount", "number")]),
      correspondence: outsideTable,
      mappings: [{ roleId: "record.amount", name: "amount" }],
      roles: ROUTE_ROLES,
    });
    expect(result.unresolved.map((unresolved) => unresolved.testId)).toEqual(["struct"]);
    const route = result.routes.find((candidate) => candidate.testId === "struct");
    // entity を問わない null の場所で実在と誤認せず、correspondence-redo を足さない
    expect(route?.route).not.toBe("correspondence-redo");
    expect(route?.route).toBe("ambiguity");
  });

  it("no-mapping・ambiguous は、今までどおり行き先を付けない（未解決）", () => {
    const missing = runTests({
      app: APP,
      suite: suiteOf([routeStructure("record.amount", "number")]),
      correspondence: outsideTable,
      mappings: [], // record.amount の対応が無い
      roles: ROUTE_ROLES,
    });
    expect(missing.routes.find((candidate) => candidate.testId === "struct")?.route).toBe("ambiguity");

    const ambiguous: CorrespondenceResult = {
      entries: [
        entry("R-1", [
          { kind: "entity", entity: null, name: "record" },
          { kind: "field", entity: "record", name: "amount" },
          { kind: "field", entity: "record", name: "amount" },
        ]),
      ],
      misses: [],
    };
    const two = runTests({
      app: APP,
      suite: suiteOf([routeStructure("record.amount", "number")]),
      correspondence: ambiguous,
      mappings: [{ roleId: "record.amount", name: "amount" }],
      roles: ROUTE_ROLES,
    });
    expect(two.routes.find((candidate) => candidate.testId === "struct")?.route).toBe("ambiguity");
  });
});



// ── 試験 ID で引く結び付けの表（v1.1α A6'。07 §2.1・§3・D11・Issue #506）──────────────

/** v1 の `bindTests` の結果から、試験 ID で引く表を組む（entity の名前は提出された対応から） */
function bindingsFromV1(input: RunTestsInput): TestBindings {
  const results = bindTests({
    suite: input.suite,
    correspondence: input.correspondence,
    ...(input.mappings === undefined ? {} : { mappings: input.mappings }),
  });
  return {
    tests: new Map(results.map((result) => [result.testId, result])),
    entityNames: new Map((input.mappings ?? []).map((mapping) => [mapping.roleId, mapping.name])),
  };
}

/** 別 entity に同名の項目（`amount`）を持つ宣言（抽象的な題材） */
const SAME_NAME_DECLARATION = [
  "entities:",
  "  - name: alpha",
  "    fields:",
  "      amount: number",
  "  - name: beta",
  "    fields:",
  "      amount: number",
  "views:",
  "  - name: alphas",
  "    type: list",
  "    entity: alpha",
  "    show: [amount]",
  "  - name: betas",
  "    type: list",
  "    entity: beta",
  "    show: [amount]",
  "actions: []",
  "validations: []",
  "computed: []",
  "permissions: []",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const SAME_NAME_APP = await normalized(SAME_NAME_DECLARATION);

describe("試験 ID で引く結び付けの表（v1.1α・D11・Issue #506）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mappedGroup: RunTestsInput = {
    app: MAPPED_APP,
    suite: suiteOf([
      draft({
        id: "share",
        target: roleTarget("R-1", "computation", "member.shareCount"),
        operation: "compute",
        input: { "member.name": "A" },
        inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: [] },
        referenceData: [
          refRoleRow("R-1", "expense", "e1", { "expense.amount": 100, "expense.participants": ["m1", "m2"] }),
          refRoleRow("R-1", "expense", "e2", { "expense.amount": 200, "expense.participants": ["m1"] }),
        ],
        expected: { kind: "ok", value: 2 },
      }),
      draft({
        id: "month",
        target: roleTarget("R-2", "computation", "monthCount"),
        operation: "aggregate",
        referenceData: [
          refRoleRow("R-2", "expense", "e1", { "expense.spentOn": "2026-09-01" }),
          refRoleRow("R-2", "expense", "e2", { "expense.spentOn": "2026-08-31" }),
        ],
        expected: { kind: "ok", value: 3 },
      }),
      draft({
        id: "empty",
        target: roleTarget("R-1", "computation", "member.shareCount"),
        operation: "compute",
        input: { "member.name": "A" },
        inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: ["expense"] },
        expected: { kind: "ok", value: 0 },
      }),
      draft({
        id: "unmapped-key",
        target: roleTarget("R-1", "computation", "member.shareCount"),
        operation: "compute",
        input: { "member.nickname": "A" },
        inputContract: { rowId: "m1", targetRowId: "m1", emptyEntities: [] },
        expected: { kind: "ok", value: 0 },
      }),
      draft({
        id: "outside",
        target: roleTarget("R-2", "computation", "member.shareCount"),
        operation: "compute",
        input: {},
        expected: { kind: "ok", value: 0 },
      }),
      draft({
        id: "no-role",
        target: roleTarget("R-2", "computation", "ghost"),
        operation: "compute",
        expected: { kind: "ok", value: 0 },
      }),
    ]),
    correspondence: mappedCorrespondence,
    mappings: mappedMappings,
  };

  it("表を渡すと bindTests を呼ばず、省けば今までどおり 1 回呼ぶ", () => {
    const spy = vi.spyOn(bindModule, "bindTests");
    const bindings = bindingsFromV1(mappedGroup);
    spy.mockClear();
    runTests({ ...mappedGroup, bindings });
    expect(spy).not.toHaveBeenCalled();
    runTests(mappedGroup);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("v1 の bindTests の結果から組んだ表の結果は、v1 の経路（mappings）の結果と深く等しい", () => {
    const v1 = runTests(mappedGroup);
    // 前提：一致・不一致・未解決・行き先がそろって出る組である
    expect(v1.mismatches.length + v1.unresolved.length).toBeGreaterThan(1);
    expect(v1.routes.length).toBeGreaterThan(1);
    expect(runTests({ ...mappedGroup, bindings: bindingsFromV1(mappedGroup) })).toEqual(v1);

    // 構造の検査が対応表の外になる組（所属 entity を引く）と、旧形式の組（role で指す）も同じ
    const routeGroup: RunTestsInput = {
      app: APP,
      suite: suiteOf([routeStructure("record.amount", "number")]),
      correspondence: outsideTable,
      mappings: [
        { roleId: "record", name: "record" },
        { roleId: "record.amount", name: "amount" },
      ],
      roles: ROUTE_ROLES,
    };
    expect(runTests({ ...routeGroup, bindings: bindingsFromV1(routeGroup) })).toEqual(runTests(routeGroup));
    const legacyGroup: RunTestsInput = {
      app: APP,
      suite: suiteOf([
        draft({ id: "a", target: target("R-1", "computation", "合計"), operation: "compute", input: { amount: 21 }, expected: { kind: "ok", value: 42 } }),
        draft({ id: "b", target: target("R-1", "computation", "合計"), operation: "compute", input: { amount: 1 }, expected: { kind: "ok", value: 3 } }),
        draft({ id: "c", target: target("R-99", "computation", "無い"), operation: "compute", expected: { kind: "ok", value: 0 } }),
      ]),
      correspondence,
    };
    expect(runTests({ ...legacyGroup, bindings: bindingsFromV1(legacyGroup) })).toEqual(runTests(legacyGroup));
  });

  it("試験 ID で引き、並びでは引かない（表の並びを逆にしても結果が同じ）", () => {
    const bindings = bindingsFromV1(mappedGroup);
    const reversed: TestBindings = {
      tests: new Map([...bindings.tests.entries()].reverse()),
      entityNames: bindings.entityNames,
    };
    expect(runTests({ ...mappedGroup, bindings: reversed })).toEqual(runTests(mappedGroup));
  });

  it("同じ要件が別 entity の同名の項目を 2 つ所有する組で、v1 の経路は ambiguous、表では 2 試験とも結び付く", () => {
    const fieldTest = (id: string, roleId: string) =>
      draft({ id, target: roleTarget("R-1", "field", roleId), operation: "screen", expected: { kind: "ok", value: null } });
    const input: RunTestsInput = {
      app: SAME_NAME_APP,
      suite: suiteOf([fieldTest("ta", "alpha.amount"), fieldTest("tb", "beta.amount")]),
      correspondence: {
        entries: [
          entry("R-1", [
            { kind: "field", entity: "alpha", name: "amount" },
            { kind: "field", entity: "beta", name: "amount" },
          ]),
        ],
        misses: [],
      },
      mappings: [
        { roleId: "alpha.amount", name: "amount" },
        { roleId: "beta.amount", name: "amount" },
      ],
    };
    // v1 の経路：名前だけで候補を絞るので、2 つとも ambiguous で未解決になる
    const v1Bindings = bindTests({ suite: input.suite, correspondence: input.correspondence, mappings: input.mappings ?? [] });
    expect(v1Bindings.map((result) => (result.kind === "unbound" ? result.cause : "bound"))).toEqual([
      "ambiguous",
      "ambiguous",
    ]);
    const v1 = runTests(input);
    expect(v1.unresolved.map((entry) => entry.testId)).toEqual(["ta", "tb"]);
    expect(v1.routes.map((route) => route.route)).toEqual(["ambiguity", "ambiguity"]);

    // 試験 ID で引く表：別の場所に結び付き、どちらも一致する
    const byId: TestBindings = {
      tests: new Map<string, BindResult>([
        ["tb", { kind: "bound", testId: "tb", location: { kind: "field", entity: "beta", name: "amount" } }],
        ["ta", { kind: "bound", testId: "ta", location: { kind: "field", entity: "alpha", name: "amount" } }],
      ]),
      entityNames: new Map([
        ["alpha", "alpha"],
        ["beta", "beta"],
      ]),
    };
    const result = runTests({ ...input, bindings: byId });
    expect(result).toEqual({ mismatches: [], unresolved: [], routes: [], structural: [] });
  });

  it("表に無い試験 ID は、未解決（no-mapping。行き先は曖昧さ）になる。構造の検査も同じ", () => {
    const result = runTests({
      ...mappedGroup,
      suite: suiteOf([
        draft({
          id: "missing",
          target: roleTarget("R-2", "computation", "monthCount"),
          operation: "aggregate",
          expected: { kind: "ok", value: 0 },
        }),
        routeStructure("record.amount", "number"),
      ]),
      bindings: { tests: new Map(), entityNames: new Map() },
    });
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved.map((entry) => entry.testId)).toEqual(["missing", "struct"]);
    for (const entry of result.unresolved) expect(entry.detail).toContain("結び付けの表に無い");
    expect(result.routes.map((route) => [route.testId, route.route])).toEqual([
      ["missing", "ambiguity"],
      ["struct", "ambiguity"],
    ]);
    // v1 の no-mapping と同じ扱い（v1 の経路で対応を欠いた試験と同じ判定・行き先）
    const v1 = runTests({ ...mappedGroup, suite: suiteOf([routeStructure("record.amount", "number")]), mappings: [] });
    expect(v1.routes.map((route) => route.route)).toEqual(["ambiguity"]);
  });

  it("参照データの行の entity と空の集合の entity は entityNames で解ける（提出された対応に entity が無くても）", () => {
    const withoutEntities = mappedMappings.filter((mapping) => mapping.roleId !== "expense" && mapping.roleId !== "member");
    const input: RunTestsInput = { ...mappedGroup, mappings: withoutEntities };
    // v1 の経路では参照データの entity が結び付かず、share・month・empty は一致しない
    const v1 = runTests(input);
    const failing = (report: ReturnType<typeof runTests>) =>
      [...report.mismatches, ...report.unresolved].map((entry) => entry.testId).sort();
    expect(failing(v1)).toEqual(expect.arrayContaining(["empty", "month", "share"]));

    const bindings: TestBindings = {
      tests: bindingsFromV1(mappedGroup).tests,
      entityNames: new Map([
        ["expense", "expense"],
        ["member", "member"],
      ]),
    };
    const result = runTests({ ...input, bindings });
    expect(failing(result)).not.toContain("share");
    expect(failing(result)).not.toContain("empty");
    // 表から引いた結果は、entity の対応を持つ v1 の経路と同じ
    expect(result).toEqual(runTests(mappedGroup));

    expect(resolveReferenceEntity(roleTarget("R-1", "entity", "expense"), { ...input, bindings })).toBe("expense");
    expect(resolveReferenceEntity(roleTarget("R-1", "entity", "ghost"), { ...input, bindings })).toBeNull();
  });

  it("結び付かない構造の検査の場所の所属 entity は entityNames で引く", () => {
    const outsideBinding: BindResult = {
      kind: "unbound",
      testId: "struct",
      cause: "outside-table",
      detail: "対応表の外",
    };
    const input: RunTestsInput = {
      app: APP,
      suite: suiteOf([routeStructure("record.amount", "number")]),
      correspondence: outsideTable,
      // 所属 entity（record）の対応は提出された対応に無い
      mappings: [{ roleId: "record.amount", name: "amount" }],
      roles: ROUTE_ROLES,
    };
    // v1 の経路では所属 entity が引けず、場所を組まない（曖昧さ）
    expect(runTests(input).routes.map((route) => route.route)).toEqual(["ambiguity"]);
    const result = runTests({
      ...input,
      bindings: { tests: new Map([["struct", outsideBinding]]), entityNames: new Map([["record", "record"]]) },
    });
    const route = result.routes.find((candidate) => candidate.testId === "struct");
    expect(route?.route).toBe("correspondence-redo");
    expect(route?.location).toEqual({ kind: "field", entity: "record", name: "amount" });
  });
});

// ── 検査の試験の集計の元（Issue #1078） ──────────────────────────────────
//
// 検査の試験の評価で、集計の元に「これから書く行」を本番（data-api の checkInput）と同じ姿で反映する。
// 表の 4 つの形（入力の行の ID が無い古い形・同じ entity の参照の行の ID と同じ書き換え・評価の対象が
// 参照の行を指す形・普通の新しい行）と、合計・平均・期間・2 段の集計、同じ ID で中身の違う行を見る。

const COUNT_DECLARATION = [
  "entities:",
  "  - name: item",
  "    fields:",
  "      label: string",
  "views:",
  "  - name: itemList",
  "    entity: item",
  "actions:",
  "  - name: addItem",
  "    entity: item",
  "validations:",
  "  - name: countWithinLimit",
  "    entity: item",
  "    expression: itemCount <= 2",
  "computed:",
  "  - name: itemCount",
  "    entity: item",
  "    aggregate:",
  "      count: item",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const COUNT_APP = await normalized(COUNT_DECLARATION);
const countWithThreshold = (threshold: number): string =>
  COUNT_DECLARATION.replace("expression: itemCount <= 2", `expression: itemCount <= ${String(threshold)}`);
const COUNT_LOW_APP = await normalized(countWithThreshold(1));
const COUNT_HIGH_APP = await normalized(countWithThreshold(3));

const SUM_DECLARATION = [
  "entities:",
  "  - name: item",
  "    fields:",
  "      label: string",
  "      weight: number",
  "      limit: number",
  "views:",
  "  - name: itemList",
  "    entity: item",
  "actions:",
  "  - name: addItem",
  "    entity: item",
  "validations:",
  "  - name: totalWeightWithinLimit",
  "    entity: item",
  "    expression: totalWeight <= limit",
  "computed:",
  "  - name: totalWeight",
  "    entity: item",
  "    aggregate:",
  "      sum: item.weight",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const SUM_APP = await normalized(SUM_DECLARATION);

const AVG_DECLARATION = [
  "entities:",
  "  - name: item",
  "    fields:",
  "      label: string",
  "      weight: number",
  "      avgLimit: number",
  "views:",
  "  - name: itemList",
  "    entity: item",
  "actions:",
  "  - name: addItem",
  "    entity: item",
  "validations:",
  "  - name: avgWeightWithinLimit",
  "    entity: item",
  "    expression: averageWeight <= avgLimit",
  "computed:",
  "  - name: averageWeight",
  "    entity: item",
  "    aggregate:",
  "      avg: item.weight",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const AVG_APP = await normalized(AVG_DECLARATION);

const WITHIN_DECLARATION = [
  "entities:",
  "  - name: expense",
  "    fields:",
  "      label: string",
  "      paidOn: date",
  "      amount: number",
  "      monthlyLimit: number",
  "views:",
  "  - name: expenseList",
  "    entity: expense",
  "actions:",
  "  - name: addExpense",
  "    entity: expense",
  "validations:",
  "  - name: thisMonthTotalWithinLimit",
  "    entity: expense",
  "    expression: thisMonthTotal <= monthlyLimit",
  "computed:",
  "  - name: thisMonthTotal",
  "    entity: expense",
  "    aggregate:",
  "      sum: expense.amount",
  "      where:",
  "        paidOn:",
  "          within: this_month",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const WITHIN_APP = await normalized(WITHIN_DECLARATION);

const TWO_HOP_DECLARATION = [
  "entities:",
  "  - name: event",
  "    fields:",
  "      name: string",
  "      capacity: number",
  "      limit: number",
  "  - name: entry",
  "    fields:",
  "      event:",
  "        type: ref",
  "        to: event",
  "      weight: number",
  "views:",
  "  - name: eventList",
  "    entity: event",
  "  - name: entryList",
  "    entity: entry",
  "actions:",
  "  - name: addEvent",
  "    entity: event",
  "  - name: addEntry",
  "    entity: entry",
  "validations:",
  "  - name: propagatedWithinLimit",
  "    entity: event",
  "    expression: entryCapacityTotal <= limit",
  "computed:",
  "  - name: capacitySeenByEntry",
  "    entity: entry",
  "    aggregate:",
  "      sum: event.capacity",
  "    type: number",
  "  - name: entryCapacityTotal",
  "    entity: event",
  "    aggregate:",
  "      sum: entry.capacitySeenByEntry",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const TWO_HOP_APP = await normalized(TWO_HOP_DECLARATION);

const OTHER_ENTITY_DECLARATION = [
  "entities:",
  "  - name: parent",
  "    fields:",
  "      label: string",
  "  - name: child",
  "    fields:",
  "      label: string",
  "views:",
  "  - name: parentList",
  "    entity: parent",
  "  - name: childList",
  "    entity: child",
  "actions:",
  "  - name: addParent",
  "    entity: parent",
  "validations:",
  "  - name: childCountWithinLimit",
  "    entity: parent",
  "    expression: childCount <= 2",
  "computed:",
  "  - name: childCount",
  "    entity: parent",
  "    aggregate:",
  "      count: child",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const OTHER_ENTITY_APP = await normalized(OTHER_ENTITY_DECLARATION);

const SAME_ID_DECLARATION = [
  "entities:",
  "  - name: item",
  "    fields:",
  "      price: number",
  "      qty: number",
  "      limit: number",
  "      status:",
  "        type: enum",
  "        options:",
  "          open: 未処理",
  "          closed: 完了",
  "        default: open",
  "views:",
  "  - name: itemList",
  "    entity: item",
  "actions:",
  "  - name: addItem",
  "    entity: item",
  "    kind: create",
  "  - name: closeItem",
  "    entity: item",
  "    kind: update",
  "    set:",
  "      status: closed",
  "    when: sub + total <= limit",
  "validations:",
  "  - name: totalWithinLimit",
  "    entity: item",
  "    expression: total <= limit",
  "computed:",
  "  - name: sub",
  "    entity: item",
  "    expression: price * qty",
  "    type: number",
  "  - name: total",
  "    entity: item",
  "    aggregate:",
  "      sum: item.sub",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
  "",
].join("\n");

const SAME_ID_APP = await normalized(SAME_ID_DECLARATION);

const simpleValidationCorrespondence = (
  entity: string,
  validation: string,
): CorrespondenceResult => ({
  entries: [
    entry("R-1", [
      { kind: "validation", entity, name: validation },
      { kind: "entity", entity: null, name: entity },
    ]),
  ],
  misses: [],
});

const countCorrespondence = simpleValidationCorrespondence("item", "countWithinLimit");
const sumCorrespondence = simpleValidationCorrespondence("item", "totalWeightWithinLimit");
const avgCorrespondence = simpleValidationCorrespondence("item", "avgWeightWithinLimit");
const withinCorrespondence = simpleValidationCorrespondence("expense", "thisMonthTotalWithinLimit");

const twoHopCorrespondence: CorrespondenceResult = {
  entries: [
    entry("R-1", [
      { kind: "validation", entity: "event", name: "propagatedWithinLimit" },
      { kind: "entity", entity: null, name: "event" },
    ]),
    entry("R-2", [{ kind: "entity", entity: null, name: "entry" }]),
  ],
  misses: [],
};

const otherEntityCorrespondence: CorrespondenceResult = {
  entries: [
    entry("R-1", [
      { kind: "validation", entity: "parent", name: "childCountWithinLimit" },
      { kind: "entity", entity: null, name: "parent" },
    ]),
    entry("R-2", [{ kind: "entity", entity: null, name: "child" }]),
  ],
  misses: [],
};

const sameIdCorrespondence: CorrespondenceResult = {
  entries: [
    entry("R-C", [
      { kind: "computation", entity: "item", name: "total" },
      { kind: "entity", entity: null, name: "item" },
    ]),
    entry("R-V", [
      { kind: "validation", entity: "item", name: "totalWithinLimit" },
      { kind: "entity", entity: null, name: "item" },
    ]),
    entry("R-A", [
      { kind: "action", entity: "item", name: "closeItem" },
      { kind: "entity", entity: null, name: "item" },
    ]),
  ],
  misses: [],
};

const refWithId = (
  requirementId: string,
  role: string,
  rowId: string,
  values: Readonly<Record<string, unknown>>,
): ReferenceRow => ({ target: target(requirementId, "entity", role), rowId, values });

const runOn = (
  app: NormalizedAppSpec,
  resultCorrespondence: CorrespondenceResult,
  tests: readonly Record<string, unknown>[],
) => runTests({ app, suite: suiteOf(tests), correspondence: resultCorrespondence });

const itemRow = (rowId: string, weight: number, limit: number): ReferenceRow =>
  refWithId("R-1", "記録の行", rowId, { label: rowId, weight, limit });

describe("検査の試験の集計の元（Issue #1078）", () => {
  it("上限の検査: 2 件までの検査で、参照 2 件と入力 1 件（3 件）を断る試験と、参照 1 件と入力 1 件（2 件）を通す試験が一致する", () => {
    const over = draft({
      id: "count-over",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "新しい行" },
      inputContract: { rowId: "in-over", targetRowId: "in-over", emptyEntities: [] },
      referenceData: [
        refWithId("R-1", "記録の行", "r1", { label: "行1" }),
        refWithId("R-1", "記録の行", "r2", { label: "行2" }),
      ],
      expected: { kind: "error", code: "countWithinLimit" },
    });
    const atLimit = draft({
      id: "count-at",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "新しい行" },
      inputContract: { rowId: "in-at", targetRowId: "in-at", emptyEntities: [] },
      referenceData: [refWithId("R-1", "記録の行", "r1", { label: "行1" })],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(COUNT_APP, countCorrespondence, [over, atLimit]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("1 つずれた宣言（件数 <= 1・件数 <= 3）は、同じ上限の試験で不一致になる", () => {
    const atLimit = draft({
      id: "count-at-low",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "新しい行" },
      inputContract: { rowId: "in-at", targetRowId: "in-at", emptyEntities: [] },
      referenceData: [refWithId("R-1", "記録の行", "r1", { label: "行1" })],
      expected: { kind: "ok", value: null },
    });
    const low = runOn(COUNT_LOW_APP, countCorrespondence, [atLimit]);
    expect(low.mismatches.map((mismatch) => mismatch.testId)).toEqual(["count-at-low"]);

    const over = draft({
      id: "count-over-high",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "新しい行" },
      inputContract: { rowId: "in-over", targetRowId: "in-over", emptyEntities: [] },
      referenceData: [
        refWithId("R-1", "記録の行", "r1", { label: "行1" }),
        refWithId("R-1", "記録の行", "r2", { label: "行2" }),
      ],
      expected: { kind: "error", code: "countWithinLimit" },
    });
    const high = runOn(COUNT_HIGH_APP, countCorrespondence, [over]);
    expect(high.mismatches.map((mismatch) => mismatch.testId)).toEqual(["count-over-high"]);
  });

  it("表の形 1（入力の行の ID が無い古い形）: 集計の元を変えず、入力の行を足さない", () => {
    const old = draft({
      id: "shape-old",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "新しい行" },
      referenceData: [
        refWithId("R-1", "記録の行", "r1", { label: "行1" }),
        refWithId("R-1", "記録の行", "r2", { label: "行2" }),
      ],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(COUNT_APP, countCorrespondence, [old]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("表の形 2（入力の行の ID が同じ entity の参照の行の ID と同じ）: その行を入力の中身に差し替え、古い中身と新しい中身を二重に数えない", () => {
    const rewrite = draft({
      id: "shape-rewrite-count",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "書き換え後" },
      inputContract: { rowId: "r1", targetRowId: null, emptyEntities: [] },
      referenceData: [
        refWithId("R-1", "記録の行", "r1", { label: "古い行1" }),
        refWithId("R-1", "記録の行", "r2", { label: "行2" }),
      ],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(COUNT_APP, countCorrespondence, [rewrite]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("表の形 2（書き換え）: 集計は古い中身ではなく入力の中身で数え、古い中身を二重に数えない", () => {
    const rewrite = draft({
      id: "shape-rewrite-sum",
      target: target("R-1", "entity", "合計の上限の検査"),
      operation: "validate",
      input: { label: "書き換え後", weight: 2, limit: 5 },
      inputContract: { rowId: "r1", targetRowId: null, emptyEntities: [] },
      referenceData: [
        itemRow("r1", 10, 5),
        itemRow("r2", 0, 5),
      ],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(SUM_APP, sumCorrespondence, [rewrite]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("表の形 3（評価の対象が参照の行を指す）: 参照の行を入力で差し替えず、入力を足さない", () => {
    const targetReference = draft({
      id: "shape-target-reference",
      target: target("R-1", "entity", "合計の上限の検査"),
      operation: "validate",
      input: { label: "入力", weight: 100, limit: 12 },
      inputContract: { rowId: "in-1", targetRowId: "r1", emptyEntities: [] },
      referenceData: [itemRow("r1", 5, 12), itemRow("r2", 7, 12)],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(SUM_APP, sumCorrespondence, [targetReference]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("表の形 4（上のどれでもない普通の新しい行）: targetRowId が null でも入力を足す", () => {
    const added = draft({
      id: "shape-new-null",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "新しい行" },
      inputContract: { rowId: "in-1", targetRowId: null, emptyEntities: [] },
      referenceData: [
        refWithId("R-1", "記録の行", "r1", { label: "行1" }),
        refWithId("R-1", "記録の行", "r2", { label: "行2" }),
      ],
      expected: { kind: "error", code: "countWithinLimit" },
    });
    const result = runOn(COUNT_APP, countCorrespondence, [added]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("表の形 4 の例外: 集計の元の行が読めていない（参照の行も空の明示も無い）ときは、入力を足さない", () => {
    const unread = draft({
      id: "shape-new-unread",
      target: target("R-1", "entity", "件数の上限の検査"),
      operation: "validate",
      input: { label: "新しい行" },
      inputContract: { rowId: "in-1", targetRowId: "in-1", emptyEntities: [] },
      expected: { kind: "error", code: "countWithinLimit" },
    });
    const result = runOn(COUNT_APP, countCorrespondence, [unread]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("合計（sum）: 新しい行を足して上限を超えると断り、上限ちょうどなら通る", () => {
    const over = draft({
      id: "sum-over",
      target: target("R-1", "entity", "合計の上限の検査"),
      operation: "validate",
      input: { label: "新しい行", weight: 3, limit: 10 },
      inputContract: { rowId: "in-over", targetRowId: "in-over", emptyEntities: [] },
      referenceData: [itemRow("r1", 4, 10), itemRow("r2", 5, 10)],
      expected: { kind: "error", code: "totalWeightWithinLimit" },
    });
    const atLimit = draft({
      id: "sum-at",
      target: target("R-1", "entity", "合計の上限の検査"),
      operation: "validate",
      input: { label: "新しい行", weight: 1, limit: 10 },
      inputContract: { rowId: "in-at", targetRowId: "in-at", emptyEntities: [] },
      referenceData: [itemRow("r1", 4, 10), itemRow("r2", 5, 10)],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(SUM_APP, sumCorrespondence, [over, atLimit]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("平均（avg）: 新しい行を平均に含め、上限を超えると断り、満たせば通る", () => {
    const averageRow = (rowId: string, weight: number): ReferenceRow =>
      refWithId("R-1", "記録の行", rowId, { label: rowId, weight, avgLimit: 16 });
    const over = draft({
      id: "avg-over",
      target: target("R-1", "entity", "平均の上限の検査"),
      operation: "validate",
      input: { label: "新しい行", weight: 40, avgLimit: 16 },
      inputContract: { rowId: "in-40", targetRowId: "in-40", emptyEntities: [] },
      referenceData: [averageRow("r1", 10), averageRow("r2", 20)],
      expected: { kind: "error", code: "avgWeightWithinLimit" },
    });
    const ok = draft({
      id: "avg-ok",
      target: target("R-1", "entity", "平均の上限の検査"),
      operation: "validate",
      input: { label: "新しい行", weight: 17, avgLimit: 16 },
      inputContract: { rowId: "in-17", targetRowId: "in-17", emptyEntities: [] },
      referenceData: [averageRow("r1", 10), averageRow("r2", 20)],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(AVG_APP, avgCorrespondence, [over, ok]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("期間の条件（within: this_month）: 新しい行を今月の合計に含める", () => {
    const expenseRow = (rowId: string, paidOn: string, amount: number): ReferenceRow =>
      refWithId("R-1", "記録の行", rowId, { label: rowId, paidOn, amount, monthlyLimit: 10 });
    const over = draft({
      id: "within-over",
      target: target("R-1", "entity", "今月の合計の検査"),
      operation: "validate",
      input: { label: "新しい行", paidOn: "2026-09-12", amount: 7, monthlyLimit: 10 },
      inputContract: { rowId: "in-7", targetRowId: "in-7", emptyEntities: [] },
      referenceData: [expenseRow("r-old", "2026-08-31", 100), expenseRow("r-cur", "2026-09-10", 5)],
      expected: { kind: "error", code: "thisMonthTotalWithinLimit" },
    });
    const ok = draft({
      id: "within-ok",
      target: target("R-1", "entity", "今月の合計の検査"),
      operation: "validate",
      input: { label: "新しい行", paidOn: "2026-09-12", amount: 2, monthlyLimit: 10 },
      inputContract: { rowId: "in-2", targetRowId: "in-2", emptyEntities: [] },
      referenceData: [expenseRow("r-old", "2026-08-31", 100), expenseRow("r-cur", "2026-09-10", 5)],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(WITHIN_APP, withinCorrespondence, [over, ok]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("2 段で自分へ戻る集計: 新しい行を 2 段先の合計に含める", () => {
    const entryRow = (rowId: string): ReferenceRow =>
      refWithId("R-2", "参照の行", rowId, { event: "event-seed", weight: 1 });
    const over = draft({
      id: "two-hop-over",
      target: target("R-1", "entity", "2 段先の合計の検査"),
      operation: "validate",
      input: { name: "大会", capacity: 3, limit: 5 },
      inputContract: { rowId: "event-new-3", targetRowId: "event-new-3", emptyEntities: ["event"] },
      referenceData: [entryRow("e1"), entryRow("e2")],
      expected: { kind: "error", code: "propagatedWithinLimit" },
    });
    const ok = draft({
      id: "two-hop-ok",
      target: target("R-1", "entity", "2 段先の合計の検査"),
      operation: "validate",
      input: { name: "大会", capacity: 2, limit: 5 },
      inputContract: { rowId: "event-new-2", targetRowId: "event-new-2", emptyEntities: ["event"] },
      referenceData: [entryRow("e1"), entryRow("e2")],
      expected: { kind: "ok", value: null },
    });
    const result = runOn(TWO_HOP_APP, twoHopCorrespondence, [over, ok]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("同じ ID で中身の違う行: 計算（合計）は控えを ID だけで引かず、参照の行の中身で数える", () => {
    const compute = draft({
      id: "same-id-compute",
      target: target("R-C", "computation", "合計"),
      operation: "compute",
      input: {},
      inputContract: { rowId: "in-1", targetRowId: "i1", emptyEntities: [] },
      referenceData: [
        refWithId("R-C", "記録の行", "i1", { price: 2, qty: 5, limit: 100, status: "open" }),
        refWithId("R-C", "記録の行", "i2", { price: 3, qty: 10, limit: 100, status: "open" }),
      ],
      expected: { kind: "ok", value: 40 },
    });
    const result = runOn(SAME_ID_APP, sameIdCorrespondence, [compute]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("同じ ID で中身の違う行: 検査は評価の対象が参照の行を指す形で、入力の行と参照の行を取り違えない", () => {
    const validation = draft({
      id: "same-id-validation",
      target: target("R-V", "entity", "合計の上限の検査"),
      operation: "validate",
      input: { price: 1, qty: 1, limit: 35, status: "open" },
      inputContract: { rowId: "in-1", targetRowId: "i1", emptyEntities: [] },
      referenceData: [
        refWithId("R-V", "記録の行", "i1", { price: 2, qty: 5, limit: 35, status: "open" }),
        refWithId("R-V", "記録の行", "i2", { price: 3, qty: 10, limit: 35, status: "open" }),
      ],
      expected: { kind: "error", code: "totalWithinLimit" },
    });
    const result = runOn(SAME_ID_APP, sameIdCorrespondence, [validation]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("同じ ID で中身の違う行: 操作の条件は入力の行と参照の行を取り違えない", () => {
    const action = draft({
      id: "same-id-action",
      target: target("R-A", "operation", "閉じる操作"),
      operation: "action",
      input: { price: 1, qty: 1, limit: 35, status: "open" },
      inputContract: { rowId: "in-1", targetRowId: "i1", emptyEntities: [] },
      referenceData: [
        refWithId("R-A", "記録の行", "i1", { price: 2, qty: 5, limit: 35, status: "open" }),
        refWithId("R-A", "記録の行", "i2", { price: 3, qty: 10, limit: 35, status: "open" }),
      ],
      expected: { kind: "ok", value: false },
    });
    const result = runOn(SAME_ID_APP, sameIdCorrespondence, [action]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("集計を使わない検査は、入力の行を足しても判定が変わらない", () => {
    const base: Draft = {
      id: "plain-negative",
      target: target("R-2", "entity", "正の額の検査"),
      operation: "validate",
      input: { amount: -1 },
      inputContract: { rowId: "in-1", targetRowId: "in-1", emptyEntities: [] },
      expected: { kind: "error", code: "positive" },
    };
    const result = runOn(APP, correspondence, [
      draft(base),
      draft({ ...base, id: "plain-positive", input: { amount: 5 }, expected: { kind: "ok", value: null } }),
    ]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it("ほかの entity だけを集計する検査は、入力の行を足しても判定が変わらない", () => {
    const childRow = (rowId: string): ReferenceRow =>
      refWithId("R-2", "子の行", rowId, { label: rowId });
    const parent = (id: string, rowIds: readonly string[], expected: TestExpected): Record<string, unknown> =>
      draft({
        id,
        target: target("R-1", "entity", "子の件数の検査"),
        operation: "validate",
        input: { label: "親の新しい行" },
        inputContract: { rowId: `${id}-in`, targetRowId: `${id}-in`, emptyEntities: ["parent"] },
        referenceData: rowIds.map(childRow),
        expected,
      });
    const result = runOn(OTHER_ENTITY_APP, otherEntityCorrespondence, [
      parent("other-at-limit", ["c1", "c2"], { kind: "ok", value: null }),
      parent("other-over-limit", ["c1", "c2", "c3"], { kind: "error", code: "childCountWithinLimit" }),
    ]);
    expect(result.mismatches).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });
});
