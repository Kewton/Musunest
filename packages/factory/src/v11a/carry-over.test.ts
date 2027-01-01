// 持ち越しの集合と除く範囲（v11a/carry-over.ts）の unit テスト（07-architecture-v1.1a.md §1.2・D14・D15。Issue #505）。
import { describe, expect, it } from "vitest";
import { checkDesignOwnership } from "../stages/design.js";
import {
  FIXTURE_CONSTRAINT_ID,
  FIXTURE_DOCUMENTS,
  LEDGER_VIEW_2C,
  codeIdRenameOf,
  fixtureList,
  fixtureNonRequirementList,
  fixtureNonRequirementTable,
  fixtureTable,
  withAggregates,
  withCodeIds,
} from "./__tests__/fixtures.js";
import type { FixedTest, TestSuite } from "../fixed-test.js";
import {
  danglingRowReferences,
  deriveCarryOver,
  deriveUnwritableClaims,
  deriveUnwritableForWriter,
  excludedRowIdsOf,
  pruneForCarryOver,
  type CarryOverInput,
  type DeclJudgment,
  type SemanticJudgment,
} from "./carry-over.js";
import { checkMappedTable, nameTableSha256, type NameTable, type NameTableRow } from "./names.js";
import type { AcceptedParts } from "../v12/accepted-parts.js";
import { PROPERTY_LEDGER_VIEW, type UpstreamLedgerView } from "../v12/ledger.js";

const accept = (requirementId: string) => ({ requirementId, verdict: "accept" as const });
const reject = (requirementId: string, kind: string) => ({
  requirementId,
  verdict: "reject" as const,
  kind,
  quote: "引用",
});
const DECL_SHA = "d".repeat(64);

/** 4 つの出どころがそろう入力：R5＝name-table、R4＝semantic-check、R3＝decl-check、R1＝coverage、R2 は残る */
async function fullInput(overrides: {
  readonly semantic?: readonly SemanticJudgment[];
  readonly decl?: readonly DeclJudgment[];
  readonly tableSha?: string;
  readonly declSha?: string;
} = {}): Promise<CarryOverInput> {
  const table = fixtureTable();
  return {
    list: fixtureList(),
    table,
    semanticCheck: {
      tableSha256: overrides.tableSha ?? (await nameTableSha256(table)),
      judgments: overrides.semantic ?? [accept("R1"), accept("R2"), accept("R3"), reject("R4", "missing-target")],
    },
    declCheck: {
      declarationSha256: DECL_SHA,
      result: {
        declarationSha256: overrides.declSha ?? DECL_SHA,
        judgments: overrides.decl ?? [accept("R1"), accept("R2"), reject("R3", "condition-mismatch")],
      },
    },
    coverage: [{ requirementId: "R1", units: [{ requirementId: "R1", targetId: "f.item.amount", key: "k" }] }],
  };
}

describe("持ち越しの集合（07 §1.2）", () => {
  it("4 つの出どころが要件ごとに残る", async () => {
    const carry = await deriveCarryOver(await fullInput());
    expect(carry.entries).toEqual([
      { requirementId: "R1", reasons: [{ origin: "coverage", reason: "lost-coverage-units" }] },
      { requirementId: "R3", reasons: [{ origin: "decl-check", reason: "condition-mismatch" }] },
      { requirementId: "R4", reasons: [{ origin: "semantic-check", reason: "missing-target" }] },
      { requirementId: "R5", reasons: [{ origin: "name-table", reason: "宣言で書けない" }] },
    ]);
    expect(carry.remainingRequirementIds).toEqual(["R2"]);
    expect(carry.allCarried).toBe(false);
  });

  it("B3' の該当箇所を引き当てられない要件（unmarked）も持ち越す", async () => {
    const carry = await deriveCarryOver(
      await fullInput({ decl: [accept("R1"), { requirementId: "R2", verdict: "unmarked" }, accept("R3")] }),
    );
    expect(carry.entries.find((entry) => entry.requirementId === "R2")?.reasons).toEqual([
      { origin: "decl-check", reason: "unmarked" },
    ]);
  });

  it("その要件だけが所属させる行は除かれ、共有する行は残る", async () => {
    const carry = await deriveCarryOver(await fullInput());
    expect(carry.excludedRowIds).toEqual([
      "f.item.owner",
      "f.item.amount",
      "f.item.day",
      "f.item.kind",
      "c.rate",
      "c.byKind",
      "c.byMonth",
      "o.addItem",
      "o.closeItem",
      "s.overview",
    ]);
    // 残る要件 R2 も所属させる行（項目 item.title と、導いた entity item）は残る
    expect(carry.excludedRowIds).not.toContain("f.item.title");
    expect(carry.excludedRowIds).not.toContain("e.item");

    const pruned = pruneForCarryOver(fixtureList(), fixtureTable(), carry);
    expect(pruned.list.requirements.map((requirement) => requirement.id)).toEqual(["R2"]);
    const roleIds = (pruned.conversion.design.roles ?? []).map((role) => role.roleId);
    expect(roleIds).toContain("f.item.title");
    expect(roleIds).toContain("e.item");
    expect(roleIds).not.toContain("f.item.amount");
    expect(pruned.conversion.mappings.map((mapping) => mapping.roleId)).toEqual(roleIds);
    expect(pruned.conversion.ownership.map((entry) => entry.requirementId)).toEqual(["R2"]);
    expect(checkDesignOwnership(pruned.conversion.design)).toEqual([]);
  });

  it("全件持ち越しの判定：残る要件が 0 なら真", async () => {
    const all = await deriveCarryOver({
      ...(await fullInput({
        semantic: [reject("R1", "a"), reject("R2", "b"), reject("R3", "c"), reject("R4", "d")],
      })),
      declCheck: { declarationSha256: DECL_SHA, result: { declarationSha256: DECL_SHA, judgments: [] } },
    });
    expect(all.allCarried).toBe(true);
    expect(all.remainingRequirementIds).toEqual([]);
    const some = await deriveCarryOver(await fullInput());
    expect(some.allCarried).toBe(false);
  });
});

describe("SHA の合わない結果・不完全な結果は例外で断る（持ち越しを空にして進まない）", () => {
  it("表の SHA の合わない T1'' の結果", async () => {
    await expect(deriveCarryOver(await fullInput({ tableSha: "0".repeat(64) }))).rejects.toThrow(/SHA-256/);
  });

  it("宣言の SHA の合わない B3' の結果", async () => {
    await expect(deriveCarryOver(await fullInput({ declSha: "e".repeat(64) }))).rejects.toThrow(/SHA-256/);
  });

  it("判定が 1 件欠けた結果", async () => {
    await expect(deriveCarryOver(await fullInput({ semantic: [accept("R1"), accept("R2"), accept("R3")] }))).rejects.toThrow(
      /欠けた/,
    );
    await expect(deriveCarryOver(await fullInput({ decl: [accept("R1"), accept("R2")] }))).rejects.toThrow(/欠けた/);
  });

  it("重複した結果", async () => {
    await expect(
      deriveCarryOver(await fullInput({ semantic: [accept("R1"), accept("R1"), accept("R2"), accept("R3"), accept("R4")] })),
    ).rejects.toThrow(/重なって/);
  });

  it("対象の外の要件 ID の判定（unresolved の要件・一覧に無い要件）", async () => {
    await expect(
      deriveCarryOver(
        await fullInput({ semantic: [accept("R1"), accept("R2"), accept("R3"), accept("R4"), accept("R5")] }),
      ),
    ).rejects.toThrow(/対象の外/);
  });
});

const r2Test = (id: string, referenceRole?: string): FixedTest => ({
  id,
  target: { requirementId: "R2", kind: "screen", roleId: "s.members" },
  kind: "normal",
  operation: "screen",
  clock: "2026-09-16T12:00:00+09:00",
  input: null,
  referenceData:
    referenceRole === undefined ? [] : [{ target: { requirementId: "R2", kind: "entity", roleId: referenceRole }, values: {} }],
  expected: { kind: "ok", value: null },
});

describe("残る行・残る試験が指す行は残し、例外の検査は最後の守りとして残す（Issue #1093・PR #515）", () => {
  it("残る行の groupBy が持ち越しの行を指すときは、その行を残して deriveCarryOver は断らない", async () => {
    // R1 だけが持ち越し（R5 は unresolved）。R1 だけが所属させる項目 item.kind・item.day を、残る R4 の
    // 見出しごとの計算（byKind・byMonth）が見出しの元に指している
    const input = await fullInput({
      semantic: [reject("R1", "missing-target"), accept("R2"), accept("R3"), accept("R4")],
      decl: [accept("R2"), accept("R3"), accept("R4")],
    });
    const carry = await deriveCarryOver({ ...input, coverage: [] });
    expect(carry.excludedRowIds).toEqual(["f.item.owner", "o.addItem"]);
    expect(carry.excludedRowIds).not.toContain("f.item.kind");
    expect(carry.excludedRowIds).not.toContain("f.item.day");
    const table = fixtureTable();
    const index = (id: string) => table.rows.findIndex((row) => row.id === id);
    expect(danglingRowReferences(table, new Set(["f.item.kind", "f.item.day"]))).toEqual([
      { field: `rows[${index("c.byKind")}].groupBy.field`, message: "残る行の見出しの元が除いた行を指している" },
      { field: `rows[${index("c.byMonth")}].groupBy.field`, message: "残る行の見出しの元が除いた行を指している" },
    ]);
    // 食い違う除く行を渡せば、最後の守りとして例外で断る
    expect(() =>
      pruneForCarryOver(fixtureList(), table, { ...carry, excludedRowIds: ["f.item.kind", "f.item.day"] }),
    ).toThrow(/除いた行を指している/);
  });

  it("残る行の refEntity が除いた行を指す位置を挙げる", () => {
    const table = fixtureTable();
    const owner = table.rows.findIndex((row) => row.id === "f.item.owner");
    expect(danglingRowReferences(table, new Set(["e.member"]))).toContainEqual({
      field: `rows[${owner}].refEntity`,
      message: "残る行の参照先が除いた行を指している",
    });
  });

  it("残る試験の参照が除いた行を指すと pruneForCarryOver が断る", async () => {
    const carry = await deriveCarryOver(await fullInput());
    expect(carry.excludedRowIds).toContain("f.item.amount");
    expect(() =>
      pruneForCarryOver(fixtureList(), fixtureTable(), carry, { tests: [r2Test("bad", "f.item.amount")] }),
    ).toThrow(/除いた行を指している/);
  });

  it("参照が残る行だけなら、残る要件の試験に絞って返す", async () => {
    const carry = await deriveCarryOver(await fullInput());
    const carriedTest: FixedTest = { ...r2Test("carried"), target: { requirementId: "R4", kind: "screen", roleId: "s.overview" } };
    const pruned = pruneForCarryOver(fixtureList(), fixtureTable(), carry, {
      tests: [r2Test("ok", "e.member"), carriedTest],
    });
    expect(pruned.suite?.tests.map((test) => test.id)).toEqual(["ok"]);
  });
});

const tableWithAggregateSource = (): NameTable => {
  const base = fixtureTable();
  return {
    ...base,
    rows: base.rows.map((row) =>
      row.id === "c.rate"
        ? {
            ...row,
            type: {
              valueType: "number",
              scope: "app",
              form: "aggregate",
              aggregate: { kind: "sum", entity: "e.member" },
            } as const,
          }
        : row,
    ),
  };
};

describe("残す行の参照の閉じ（Issue #1093）", () => {
  it("残る行の見出しの元と、その項目の所属 entity は 2 段でも残り、どこからも使われない行は外れる", () => {
    const table = fixtureTable();
    // R4 だけが残る。R4 の見出しごとの計算が指す f.item.kind・f.item.day は R1 だけの所有だが残り、
    // それらの所属 entity e.item は R1・R2・R3 だけの所有だが 2 段目として残る
    const carried = new Set(["R1", "R2", "R3", "R5"]);
    const excluded = excludedRowIdsOf(table, carried);
    expect(excluded).not.toContain("f.item.kind");
    expect(excluded).not.toContain("f.item.day");
    expect(excluded).not.toContain("e.item");
    expect(excluded).toContain("f.item.owner");
    expect(excluded).toContain("o.addItem");
    expect(excluded).toContain("o.closeItem");
    expect(excluded).toContain("s.members");
  });

  it("残る要件の試験が指す行（対象・参照データの対象・空の entity・構造の検査・入力と参照データの値の鍵）は残し、持ち越す要件の試験の参照は数えない", () => {
    const table = fixtureTable();
    const carried = new Set(["R1", "R2", "R3", "R5"]);
    const remainingTest: FixedTest = {
      id: "t-remaining",
      target: { requirementId: "R4", kind: "screen", roleId: "f.item.title" },
      kind: "normal",
      operation: "screen",
      clock: "2026-09-16T12:00:00+09:00",
      input: { "f.item.amount": 1 },
      inputContract: { rowId: "row", targetRowId: null, emptyEntities: ["c.itemCount"] },
      referenceData: [
        { target: { requirementId: "R4", kind: "entity", roleId: "s.members" }, rowId: "m", values: { "f.member.title": "v" } },
      ],
      expected: { kind: "ok", value: null },
      assertion: { check: "view-shows", refEntity: "e.member", role: "f.item.owner" },
    };
    const carriedTest: FixedTest = {
      id: "t-carried",
      target: { requirementId: "R1", kind: "screen", roleId: "c.rate" },
      kind: "normal",
      operation: "screen",
      clock: "2026-09-16T12:00:00+09:00",
      input: { "o.closeItem": 1 },
      inputContract: { rowId: "row2", targetRowId: null, emptyEntities: ["s.items"] },
      referenceData: [],
      expected: { kind: "ok", value: null },
    };
    const excluded = excludedRowIdsOf(table, carried, { tests: [remainingTest, carriedTest] });
    for (const id of ["f.item.title", "f.item.amount", "c.itemCount", "s.members", "f.member.title", "e.member", "f.item.owner"]) {
      expect(excluded).not.toContain(id);
    }
    // 持ち越す要件の試験が指す行と、どこからも使われない行は外れたまま
    expect(excluded).toContain("o.closeItem");
    expect(excluded).toContain("s.items");
    expect(excluded).toContain("o.addItem");
  });

  it("残る試験が指す行がさらに指す行も閉じるまで残す（2 段）", () => {
    const table = fixtureTable();
    const carried = new Set(["R1", "R2", "R3", "R5"]);
    const test: FixedTest = {
      id: "t-chain",
      target: { requirementId: "R4", kind: "computation", roleId: "c.rate" },
      kind: "normal",
      operation: "compute",
      clock: "2026-09-16T12:00:00+09:00",
      input: { "f.item.owner": 1 },
      referenceData: [],
      expected: { kind: "ok", value: 1 },
    };
    const suite: TestSuite = { tests: [test] };
    const excluded = excludedRowIdsOf(table, carried, suite);
    expect(excluded).not.toContain("f.item.owner");
    expect(excluded).not.toContain("e.member");
  });

  it("集計元の entity の持ち主が全部持ち越しでも、残る計算が集計し空の集計の試験が指す行を残して止まらない", async () => {
    const table = tableWithAggregateSource();
    const carry = await deriveCarryOver({
      list: fixtureList(),
      table,
      semanticCheck: {
        tableSha256: await nameTableSha256(table),
        judgments: [reject("R1", "missing-target"), reject("R2", "missing-target"), reject("R3", "missing-target"), accept("R4")],
      },
    });
    const emptyTest: FixedTest = {
      id: "r4-empty",
      target: { requirementId: "R4", kind: "computation", roleId: "c.rate" },
      kind: "boundary",
      operation: "aggregate",
      clock: "2026-09-16T12:00:00+09:00",
      input: {},
      inputContract: { rowId: "row", targetRowId: null, emptyEntities: ["e.member"] },
      referenceData: [],
      expected: { kind: "ok", value: 0 },
    };
    const pruned = pruneForCarryOver(fixtureList(), table, carry, { tests: [emptyTest] });
    expect(carry.excludedRowIds).not.toContain("e.member");
    expect(pruned.table.rows.map((row) => row.id)).toContain("e.member");
    expect(pruned.suite?.tests.map((test) => test.id)).toEqual(["r4-empty"]);
  });

  it("残る行の集計元の entity が除く行を指す位置を danglingRowReferences が挙げる（欄が無い・null は今までどおり）", () => {
    const table = tableWithAggregateSource();
    const index = table.rows.findIndex((row) => row.id === "c.rate");
    expect(danglingRowReferences(table, new Set(["e.member"]))).toContainEqual({
      field: `rows[${index}].type.aggregate.entity`,
      message: "残る行の集計元が除いた行を指している",
    });
    // 欄が無い表・null の表は集計元の参照を挙げない
    for (const noSource of [
      fixtureTable(),
      {
        ...table,
        rows: table.rows.map((row) =>
          row.id === "c.rate" ? { ...row, type: { valueType: "number", scope: "app", form: "aggregate", aggregate: null } as const } : row,
        ),
      },
    ]) {
      expect(danglingRowReferences(noSource, new Set(["e.member"])).some((ref) => ref.field.includes("type.aggregate"))).toBe(false);
    }
  });
});

// ── 要件でない文（non-requirement。T1'' が受理したものだけ。Issue #550）──────────────────────────────

describe("要件でない文：T1'' が受理した non-requirement の要件は持ち越しに数えず、残る一覧から除く（除く行は増えない）", () => {
  const ids = ["R1", "R2", "R3", "R4"];
  async function nonInput(id: string, judgment: SemanticJudgment, extra: Partial<CarryOverInput> = {}): Promise<CarryOverInput> {
    const table = fixtureNonRequirementTable(id);
    return {
      list: fixtureNonRequirementList(undefined, id),
      table,
      semanticCheck: { tableSha256: await nameTableSha256(table), judgments: [...ids.map(accept), judgment] },
      ...extra,
    };
  }
  const plainCarry = async () =>
    deriveCarryOver({
      list: fixtureList(),
      table: fixtureTable(),
      semanticCheck: { tableSha256: await nameTableSha256(fixtureTable()), judgments: ids.map(accept) },
    });

  for (const id of ["R6", "R:alt:x1"]) {
    it(`受理された non-requirement（ID ${id}）は残る一覧にも持ち越しの項目にも無く、除く行が増えない。記録の nonRequirements にあり、ほかの欄は今のまま`, async () => {
      const carry = await deriveCarryOver(await nonInput(id, accept(id)));
      const plain = await plainCarry();
      expect(carry.entries).toEqual(plain.entries);
      expect(carry.remainingRequirementIds).toEqual(plain.remainingRequirementIds);
      expect(carry.excludedRowIds).toEqual(plain.excludedRowIds);
      expect(carry.allCarried).toBe(false);
      expect(carry.nonRequirements).toEqual([id]);
      expect(Object.keys(carry)).toEqual(["entries", "excludedRowIds", "remainingRequirementIds", "allCarried", "nonRequirements"]);
      // 除いた版：一覧・所属・確かめ方・分類から除く
      const pruned = pruneForCarryOver(fixtureNonRequirementList(undefined, id), fixtureNonRequirementTable(id), carry);
      expect(pruned.list.requirements.map((requirement) => requirement.id)).toEqual(ids);
      for (const entries of [pruned.table.ownership, pruned.table.verification, pruned.table.classification]) {
        expect(entries.map((entry) => entry.requirementId)).toEqual(ids);
      }
      expect(pruned.table.rows).toEqual(fixtureTable().rows);
    });

    it(`拒否された non-requirement（ID ${id}）は今までどおり持ち越し（出どころ semantic-check）で、nonRequirements の欄を持たない`, async () => {
      const carry = await deriveCarryOver(await nonInput(id, reject(id, "weak-verification")));
      expect(carry.entries.map((entry) => entry.requirementId)).toEqual(["R5", id]);
      expect(carry.entries.at(-1)?.reasons).toEqual([{ origin: "semantic-check", reason: "weak-verification" }]);
      expect(carry.remainingRequirementIds).toEqual(ids);
      expect(carry.nonRequirements).toBeUndefined();
      expect("nonRequirements" in carry).toBe(false);
    });
  }

  it("持ち越しと要件でない文で全件なら全件持ち越しと同じく allCarried（段・種類は同じ。固定文は走らせる部分が分ける）", async () => {
    const table = fixtureNonRequirementTable();
    const carry = await deriveCarryOver({
      list: fixtureNonRequirementList(),
      table,
      semanticCheck: { tableSha256: await nameTableSha256(table), judgments: [...ids.map((id) => reject(id, "weak-verification")), accept("R6")] },
    });
    expect(carry.remainingRequirementIds).toEqual([]);
    expect(carry.allCarried).toBe(true);
    expect(carry.nonRequirements).toEqual(["R6"]);
  });

  it("要件でない文は B3' の対象に入らない（判定があれば対象の外として断る）・網羅の落ちにあれば一覧の外として断る", async () => {
    const base = await nonInput("R6", accept("R6"));
    const declOf = (judgments: readonly DeclJudgment[]): Partial<CarryOverInput> => ({
      declCheck: { declarationSha256: DECL_SHA, result: { declarationSha256: DECL_SHA, judgments } },
    });
    await expect(deriveCarryOver({ ...base, ...declOf(ids.map(accept)) })).resolves.toMatchObject({ nonRequirements: ["R6"] });
    await expect(deriveCarryOver({ ...base, ...declOf([...ids.map(accept), accept("R6")]) })).rejects.toThrow("対象の外の要件 ID の判定がある");
    await expect(
      deriveCarryOver({ ...base, coverage: [{ requirementId: "R6", units: [{ requirementId: "R6", targetId: "e.item", key: "k" }] }] }),
    ).rejects.toThrow("網羅の落ちに一覧の外の要件 ID がある");
  });

  it("受理で除くかは台帳の確かめ方の種類で決める（要件 ID の形・文では決めない）。#549 の台帳では受理されても要件でない文にならない（二点測定）", async () => {
    const input = await nonInput("R6", accept("R6"));
    expect((await deriveCarryOver(input)).nonRequirements).toEqual(["R6"]);
    const before = await deriveCarryOver({ ...input, ledger: LEDGER_VIEW_2C });
    expect(before.nonRequirements).toBeUndefined();
    expect(before.remainingRequirementIds).toEqual([...ids, "R6"]);
    // 確かめ方が fixed-test なら、R:alt: の ID でも要件でない文にならない
    const table = fixtureNonRequirementTable("R:alt:x1");
    const fixed = {
      ...table,
      ownership: table.ownership.map((entry) => (entry.requirementId === "R:alt:x1" ? { ...entry, roles: [{ id: "e.item", basis: "stated" as const, reason: null }] } : entry)),
      verification: table.verification.map((entry) => (entry.requirementId === "R:alt:x1" ? { requirementId: entry.requirementId, kind: "fixed-test" as const } : entry)),
    };
    const carry = await deriveCarryOver({
      list: fixtureNonRequirementList(undefined, "R:alt:x1"),
      table: fixed,
      semanticCheck: { tableSha256: await nameTableSha256(fixed), judgments: [...ids.map(accept), accept("R:alt:x1")] },
    });
    expect(carry.nonRequirements).toBeUndefined();
    expect(carry.remainingRequirementIds).toEqual([...ids, "R:alt:x1"]);
  });
});

// ── 上流の台帳の見方で受ける（読み漏れの検出。Issue #712）──────────────

/** 2 つの型が互いに代入できる（同じ型）なら true */
type SameType<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe("読み漏れの検出：持ち越しは台帳を上流の見方で受ける（Issue #712）", () => {
  it("持ち越しの入力の台帳の型が上流の見方で、一覧の外の欄（試験の型の行・生の行）を読めない", () => {
    const same: true = true satisfies SameType<NonNullable<CarryOverInput["ledger"]>, UpstreamLedgerView>;
    const ledger: NonNullable<CarryOverInput["ledger"]> = PROPERTY_LEDGER_VIEW;
    // @ts-expect-error 持ち越しの台帳は条件の試験の型の行を持たない
    void ledger.conditionRows;
    // @ts-expect-error 持ち越しの台帳は生の行を持たない
    void ledger.rows;
    expect(same).toBe(true);
    expect(ledger.excludedWhenAcceptedKinds).toEqual(PROPERTY_LEDGER_VIEW.excludedWhenAcceptedKinds);
  });
});

// ── B1 に渡す「書けないと判断した要件」（Issue #976）──────────────────────────────

describe("B1 に渡す「書けないと判断した要件」：4 欄を、持ち越しと表から導く（Issue #976）", () => {
  /** R5 だけが所属させる行（持ち越しで除かれる） */
  const MEMO_ROW: NameTableRow = {
    id: "f.item.memo",
    kind: "field",
    entity: "e.item",
    name: "memo",
    role: "要件 R5 が使う対象",
    source: { requirementId: "R5", quote: "控え" },
    type: "string",
    options: null,
    groupBy: null,
    refEntity: null,
  };
  /** R5 と R4 が共有する行（どちらも持ち越すので除かれるが、rowIds には入らない） */
  const NOTE_ROW: NameTableRow = {
    ...MEMO_ROW,
    id: "f.item.note",
    name: "note",
    source: { requirementId: "R5", quote: "覚え書き" },
  };
  /** R5 が、R5 だけが所属させる行と、R4・R1 と共有する行（覚え書き・金額）を持つ表 */
  const tableWithR5Rows = (): NameTable => {
    const base = fixtureTable();
    return {
      ...base,
      rows: [...base.rows, MEMO_ROW, NOTE_ROW],
      ownership: base.ownership.map((entry) => {
        if (entry.requirementId === "R5") {
          return {
            requirementId: "R5",
            roles: [
              { id: "f.item.memo", basis: "stated" as const, reason: null },
              { id: "f.item.note", basis: "stated" as const, reason: null },
              { id: "f.item.amount", basis: "stated" as const, reason: null },
            ],
          };
        }
        if (entry.requirementId === "R4") {
          return { ...entry, roles: [...entry.roles, { id: "f.item.note", basis: "stated" as const, reason: null }] };
        }
        return entry;
      }),
    };
  };
  const carryInput = async (table: NameTable): Promise<CarryOverInput> => ({
    list: fixtureList(),
    table,
    semanticCheck: {
      tableSha256: await nameTableSha256(table),
      judgments: [accept("R1"), accept("R2"), accept("R3"), reject("R4", "missing-target")],
    },
  });

  it("件は申告の了承済みでない側と同じで、rowIds はその要件だけが所属させる行（共有する行は入らない）。欄は 4 つだけ", async () => {
    const table = tableWithR5Rows();
    const carry = await deriveCarryOver(await carryInput(table));
    const found = deriveUnwritableForWriter({
      table,
      documents: FIXTURE_DOCUMENTS,
      entries: carry.entries,
      excludedRowIds: carry.excludedRowIds,
    });
    expect(found).toEqual([
      { requirementId: "R5", reason: "宣言で書けない", constraintIds: [FIXTURE_CONSTRAINT_ID], rowIds: ["f.item.memo"] },
    ]);
    // R4 と共有する行は除かれるが rowIds には入らず、R1 と共有する行は除かれないので rowIds にも入らない
    expect(carry.excludedRowIds).toContain("f.item.note");
    expect(carry.excludedRowIds).not.toContain("f.item.amount");
    expect(found[0]?.["rowIds"]).not.toContain("f.item.note");
    expect(found[0]?.["rowIds"]).not.toContain("f.item.amount");
    expect(Object.keys(found[0] ?? {})).toEqual(["requirementId", "reason", "constraintIds", "rowIds"]);
    // 件の集合は、納品物の申告から了承済みの持ち越しを除いた集合と同じ（ここでは了承済み 0 件）
    const claims = deriveUnwritableClaims({ list: fixtureList(), table, documents: FIXTURE_DOCUMENTS, entries: carry.entries });
    expect(found.map((entry) => entry.requirementId)).toEqual(claims.map((claim) => claim.requirementId));
  });

  it("残る行のために残した行は書き手の「書けない要件の行」に入れず、外した行だけを渡す", async () => {
    // R5 だけが所属させる entity の行 e.note を、残る R1 の行 f.item.owner が参照先に指す。
    // e.note は持ち越しで除く候補だが参照のため残る。外したままの f.item.memo だけが R5 の rowIds に入る
    const NOTE_ENTITY_ROW: NameTableRow = {
      id: "e.note",
      kind: "entity",
      entity: null,
      name: "note",
      role: "要件 R5 が使う対象",
      source: { requirementId: "R5", quote: "控え" },
      type: null,
      options: null,
      groupBy: null,
      refEntity: null,
    };
    const base = tableWithR5Rows();
    const table: NameTable = {
      ...base,
      rows: [
        ...base.rows.map((row) => (row.id === "f.item.owner" ? { ...row, refEntity: "e.note" } : row)),
        NOTE_ENTITY_ROW,
      ],
      ownership: base.ownership.map((entry) =>
        entry.requirementId === "R5"
          ? { ...entry, roles: [...entry.roles, { id: "e.note", basis: "stated" as const, reason: null }] }
          : entry,
      ),
    };
    const carry = await deriveCarryOver(await carryInput(table));
    expect(carry.excludedRowIds).not.toContain("e.note");
    expect(carry.excludedRowIds).toContain("f.item.memo");
    const found = deriveUnwritableForWriter({
      table,
      documents: FIXTURE_DOCUMENTS,
      entries: carry.entries,
      excludedRowIds: carry.excludedRowIds,
    });
    expect(found).toEqual([
      { requirementId: "R5", reason: "宣言で書けない", constraintIds: [FIXTURE_CONSTRAINT_ID], rowIds: ["f.item.memo"] },
    ]);
  });

  it("出どころに name-table が無い持ち越し（意味の点検・宣言の点検・網羅の落ち）は渡さない", async () => {
    const table = tableWithR5Rows();
    const carry = await deriveCarryOver(await fullInputWith(table));
    // R1（網羅）・R3（宣言の点検）・R4（意味の点検）は渡さず、name-table の R5 だけ
    expect(carry.entries.map((entry) => entry.requirementId)).toEqual(["R1", "R3", "R4", "R5"]);
    const found = deriveUnwritableForWriter({
      table,
      documents: FIXTURE_DOCUMENTS,
      entries: carry.entries,
      excludedRowIds: carry.excludedRowIds,
    });
    expect(found.map((entry) => entry.requirementId)).toEqual(["R5"]);
    // 表が unresolved でも、出どころに name-table が無ければ渡さない（条件は出どころも見る）
    expect(
      deriveUnwritableForWriter({
        table,
        documents: FIXTURE_DOCUMENTS,
        entries: [{ requirementId: "R5", reasons: [{ origin: "coverage", reason: "lost-coverage-units" }] }],
        excludedRowIds: carry.excludedRowIds,
      }),
    ).toEqual([]);
  });

  it("根拠が文書の制約 ID だけでなければ渡さない（台帳の観測の ID を根拠にした unresolved）", async () => {
    const base = tableWithR5Rows();
    const table: NameTable = {
      ...base,
      verification: base.verification.map((entry) =>
        entry.requirementId === "R5" ? { ...entry, constraintIds: ["state-after-set"] } : entry,
      ),
    };
    const carry = await deriveCarryOver(await carryInput(table));
    expect(carry.entries.map((entry) => entry.requirementId)).toEqual(["R4", "R5"]);
    expect(
      deriveUnwritableForWriter({ table, documents: FIXTURE_DOCUMENTS, entries: carry.entries, excludedRowIds: carry.excludedRowIds }),
    ).toEqual([]);
  });

  it("全部が了承済みの要件は渡さず、了承していない部分を持つ要件は渡す", async () => {
    const table = tableWithR5Rows();
    const carry = await deriveCarryOver(await carryInput(table));
    const acceptedParts: AcceptedParts = {
      requirements: [],
      allAcceptedRequirementIds: ["R5"],
      basis: {
        anyPartIds: new Set(["p1"]),
        byRequirement: new Map([["R5", { allAccepted: true, acceptedPartIds: new Set(["p1"]), partIds: new Set(["p1"]) }]]),
      },
    };
    expect(
      deriveUnwritableForWriter({ table, documents: FIXTURE_DOCUMENTS, entries: carry.entries, excludedRowIds: carry.excludedRowIds, acceptedParts }),
    ).toEqual([]);
    const mixed: AcceptedParts = {
      ...acceptedParts,
      basis: {
        anyPartIds: new Set(["p1", "p2"]),
        byRequirement: new Map([["R5", { allAccepted: false, acceptedPartIds: new Set(["p1"]), partIds: new Set(["p1", "p2"]) }]]),
      },
    };
    expect(
      deriveUnwritableForWriter({ table, documents: FIXTURE_DOCUMENTS, entries: carry.entries, excludedRowIds: carry.excludedRowIds, acceptedParts: mixed }).map(
        (entry) => entry.requirementId,
      ),
    ).toEqual(["R5"]);
  });

  /** 表を差し替えた 4 つの出どころの入力（R5＝name-table、R4＝semantic-check、R3＝decl-check、R1＝coverage） */
  async function fullInputWith(table: NameTable): Promise<CarryOverInput> {
    return {
      list: fixtureList(),
      table,
      semanticCheck: {
        tableSha256: await nameTableSha256(table),
        judgments: [accept("R1"), accept("R2"), accept("R3"), reject("R4", "missing-target")],
      },
      declCheck: {
        declarationSha256: DECL_SHA,
        result: { declarationSha256: DECL_SHA, judgments: [accept("R1"), accept("R2"), reject("R3", "condition-mismatch")] },
      },
      coverage: [{ requirementId: "R1", units: [{ requirementId: "R1", targetId: "f.item.amount", key: "k" }] }],
    };
  }
});

describe("台帳の未対応の観測の ID を根拠にした unresolved（Issue #725）：持ち越しの本体は変えず、今の本体を例外なく通る", () => {
  const LEDGER_ID = PROPERTY_LEDGER_VIEW.unsupportedObservations[0]?.id ?? "";
  /** 旗 ids と ledger が on の C2' が受ける表（コードの形の ID・計算の行に集計の欄）。未解決の要件 R5 の根拠だけを差し替える */
  const mappedTable = (constraintIds: readonly string[]): NameTable => {
    const table = withCodeIds(withAggregates(fixtureTable()));
    return { ...table, verification: table.verification.map((entry) => (entry.kind === "unresolved" ? { ...entry, constraintIds } : entry)) };
  };
  const inputOf = async (table: NameTable): Promise<CarryOverInput> => ({
    list: fixtureList(),
    table,
    semanticCheck: {
      tableSha256: await nameTableSha256(table),
      judgments: [accept("R1"), accept("R2"), accept("R3"), reject("R4", "missing-target")],
    },
    declCheck: {
      declarationSha256: DECL_SHA,
      result: { declarationSha256: DECL_SHA, judgments: [accept("R1"), accept("R2"), reject("R3", "condition-mismatch")] },
    },
    coverage: [{ requirementId: "R1", units: [{ requirementId: "R1", targetId: codeIdRenameOf(fixtureTable()).get("f.item.amount") ?? "", key: "k" }] }],
    ledger: PROPERTY_LEDGER_VIEW,
  });

  it("台帳の ID だけを挙げた表は台帳を受けた C2' を通り、持ち越しは出どころ name-table・理由は reason の写しで、文書の制約 ID の表と同じ持ち越し・同じ除く範囲になる（constraintIds を読まない）", async () => {
    expect(LEDGER_ID).toBe("state-after-set");
    const byLedger = mappedTable([LEDGER_ID]);
    const byDocument = mappedTable([FIXTURE_CONSTRAINT_ID]);
    expect(checkMappedTable(fixtureList(), byLedger, FIXTURE_DOCUMENTS, { ledger: PROPERTY_LEDGER_VIEW })).toEqual([]);
    expect(checkMappedTable(fixtureList(), byDocument, FIXTURE_DOCUMENTS, { ledger: PROPERTY_LEDGER_VIEW })).toEqual([]);
    const carried = await deriveCarryOver(await inputOf(byLedger));
    expect(carried.entries.find((entry) => entry.requirementId === "R5")).toEqual({ requirementId: "R5", reasons: [{ origin: "name-table", reason: "宣言で書けない" }] });
    expect(carried).toEqual(await deriveCarryOver(await inputOf(byDocument)));
    // 根拠の ID を足しても・並べ替えても持ち越しは同じ（本体は constraintIds を読まない）
    expect(await deriveCarryOver(await inputOf(mappedTable([FIXTURE_CONSTRAINT_ID, LEDGER_ID])))).toEqual(carried);
  });
});
