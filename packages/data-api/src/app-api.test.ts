// アプリケーション関数（Issue #102）の受入試験。
//
// **見本「支出の記録」の採点のシナリオ（19 操作）をそのまま流す**（samples/expense-log/scenario.json）。
// 期待値をここに写さないのは、写すと見本が変わったときにテストだけが古い意味で緑になるためである。
//
// 依存はテストの内側で差し替える（FakeRegistry / FakeSpecStore / FakeRecordStore）。この 3 つは
// src/cloudflare.ts の adapter が包む相手と**同じインターフェース**なので、ここで確かめた判定は
// 実機（D1・R2・DO）でも同じ順で走る。実機の binding と経路は src/index.test.ts が見る。
//
// 時計は差し込む（Q17）。**HTTP からは差し替えられない**（src/index.test.ts が確かめる）。
import { describe, expect, it } from "vitest";
import {
  API_CREATED_STATUS,
  API_READ_STATUS,
  APPSPEC_SCHEMA_VERSION,
  readScoringScenario,
  resolveScenarioIds,
} from "@musunest/appspec-schema";
import type { ApiRow, ApiTransfer, ApiViewBody, NormalizedAppSpec } from "@musunest/appspec-schema";
import { sampleScenarioFile, sampleSpecFile } from "@musunest/appspec-schema/files";
import type { AppRecord } from "@musunest/control-plane";
import type {
  GuardedCreate,
  GuardedDelete,
  GuardedUpdate,
  RecordData,
  RecordStamp,
  ReferenceExpectation,
  ReferenceGuard,
  StoredRecord,
} from "@musunest/app-do";
import type { Clock } from "@musunest/spec-engine";
import { fixedClock, normalizeSpec } from "@musunest/spec-engine";
import type {
  ApiActionBody,
  DataApiDeps,
  InstanceAccess,
  InstanceRegistry,
  NormalizedSpecStore,
  RecordStore,
} from "./app-api.js";
import { createFromAction, getSpec, getView, readNormalizedApp } from "./app-api.js";

/**
 * 操作の応答から**行**を取り出す（`create`・`update` の応答）。
 * `delete` の応答は行ではなく `{deleted: true}` なので、そこで呼べば失敗させる。
 */
const rowOf = (body: ApiActionBody): ApiRow => {
  if ("deleted" in body) throw new Error("行ではない応答である（delete の応答）");
  return body;
};

interface NodeFs {
  readFileSync(path: URL, encoding: "utf8"): string;
}
const importUntyped = (specifier: string) => import(/* @vite-ignore */ specifier);
const fs = (await importUntyped("node:fs")) as NodeFs;

// ── 見本（publish が作る「正規化した JSON」をそのまま使う） ────────────────

const SOURCE = fs.readFileSync(sampleSpecFile("expense-log"), "utf8");
const normalized = await normalizeSpec(SOURCE);
if (!normalized.ok) throw new Error("見本が静的チェックに通らない");

const APP: NormalizedAppSpec = normalized.app;
/** publish が R2 に置く本文（末尾の改行まで含めて、そのまま置く） */
const NORMALIZED_JSON = normalized.json;

const SCENARIO = JSON.parse(fs.readFileSync(sampleScenarioFile("expense-log"), "utf8")) as {
  readonly sample: string;
  readonly clock: string;
  readonly steps: readonly {
    readonly name: string;
    readonly action: string;
    readonly input: Readonly<Record<string, unknown>>;
    readonly expect: { readonly accepted?: true; readonly rejected?: { readonly fields: readonly string[]; readonly validations: readonly string[] } };
  }[];
  readonly views: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
};

const STEPS = SCENARIO.steps;
const EXPECTED_ROWS = SCENARIO.views["expenseList"] ?? [];
const CLOCK = fixedClock(SCENARIO.clock);
const INSTANCE = "inst-expense";

const REGISTRATION: AppRecord = {
  sourceSha256: APP.sourceSha256,
  schemaVersion: APP.schemaVersion,
  sourceKey: `specs/${APP.sourceSha256}/app.spec.yaml`,
  normalizedKey: `specs/${APP.sourceSha256}/normalized.json`,
  createdAt: "2026-09-16T00:00:00.000Z",
};

// ── 差し替える依存（adapter が包む相手と同じインターフェース） ─────────────

class FakeRegistry implements InstanceRegistry {
  registration: AppRecord | null = REGISTRATION;
  async resolve(_instanceId: string): Promise<AppRecord | null> {
    return this.registration;
  }
}

class FakeSpecStore implements NormalizedSpecStore {
  text: string | null = NORMALIZED_JSON;
  readonly readKeys: string[] = [];
  async read(key: string): Promise<string | null> {
    this.readKeys.push(key);
    return this.text;
  }
}

/** 1 つの参照の値が、対象の ID を指しているか（`ref` は一致、参照 list は包含。app-do と同じ規則） */
function pointsAt(data: RecordData, guard: ReferenceGuard, id: string): boolean {
  const value = data[guard.field];
  if (guard.list) return Array.isArray(value) && value.includes(id);
  return value === id;
}

/** 書こうとしている行の参照先が実在するか（app-do の records.ts と同じ規則） */
function missingReferences(
  rows: readonly StoredRecord[],
  data: RecordData,
  expectations: readonly ReferenceExpectation[],
): string[] {
  const exists = (expectation: ReferenceExpectation, id: unknown): boolean =>
    typeof id === "string" &&
    rows.find((row) => row.entity === expectation.to && row.id === id) !== undefined;
  return expectations
    .filter((expectation) => {
      const value = data[expectation.field];
      // **参照の並びは空（0 件）でもよい**（Issue #853）。要素が 0 件なら実在を見る要素が無い
      if (expectation.list) return !Array.isArray(value) || !value.every((id) => exists(expectation, id));
      return !exists(expectation, value);
    })
    .map((expectation) => expectation.field);
}

/** DO の代わり。**保存だけ**を受け持ち、判定は持たない（app-do と同じ分担） */
class FakeRecordStore implements RecordStore {
  readonly rows: StoredRecord[] = [];
  /** 呼ばれた操作の記録（M2.1。所属の検査が DO を呼ばないことを確かめる） */
  readonly calls: string[] = [];
  async create(
    entity: string,
    data: RecordData,
    stamp: RecordStamp,
    expectations: readonly ReferenceExpectation[],
  ): Promise<GuardedCreate> {
    this.calls.push("create");
    // **確かめることと書くことを 1 つの呼出で行う**（実機の DO と同じ約束）
    const fields = missingReferences(this.rows, data, expectations);
    if (fields.length > 0) return { ok: false, reason: "REFERENCE_NOT_FOUND", fields };
    const now = stamp.now ?? "1970-01-01T00:00:00.000Z";
    const record: StoredRecord = {
      entity,
      id: stamp.id ?? `row-${this.rows.length + 1}`,
      data,
      createdAt: now,
      updatedAt: now,
      order: this.rows.length + 1,
    };
    this.rows.push(record);
    return { ok: true, record };
  }
  async list(entity: string): Promise<StoredRecord[]> {
    this.calls.push(`list:${entity}`);
    return this.rows.filter((record) => record.entity === entity);
  }
  async get(entity: string, id: string): Promise<StoredRecord | null> {
    this.calls.push(`get:${entity}`);
    return this.rows.find((record) => record.entity === entity && record.id === id) ?? null;
  }
  /** ID・作成日時・登録順は保ち、更新日時だけを進める（実機の SQL と同じ） */
  async update(
    entity: string,
    id: string,
    data: RecordData,
    stamp: RecordStamp,
    expectations: readonly ReferenceExpectation[],
  ): Promise<GuardedUpdate> {
    this.calls.push("update");
    const index = this.rows.findIndex((record) => record.entity === entity && record.id === id);
    const before = this.rows[index];
    if (before === undefined) return { ok: false, reason: "NOT_FOUND" };
    const fields = missingReferences(this.rows, data, expectations);
    if (fields.length > 0) return { ok: false, reason: "REFERENCE_NOT_FOUND", fields };
    const after: StoredRecord = { ...before, data, updatedAt: stamp.now ?? before.updatedAt };
    this.rows[index] = after;
    return { ok: true, record: after };
  }
  /**
   * 参照を確かめてから消す（M1.2）。**確認と削除を 1 つの呼出の中で行う**（実機の DO と同じ約束）。
   * 判定の中身は app-do の records.ts が正本で、ここは同じ規則を写したもの——実機での原子性は
   * `@musunest/app-do` の受入試験が本物の workerd で確かめる。
   */
  async deleteGuarded(
    entity: string,
    id: string,
    guards: readonly ReferenceGuard[],
  ): Promise<GuardedDelete> {
    this.calls.push("delete");
    const index = this.rows.findIndex((record) => record.entity === entity && record.id === id);
    if (index < 0) return { ok: false, reason: "NOT_FOUND" };
    const references = guards.flatMap((guard) => {
      const count = this.rows.filter(
        (record) => record.entity === guard.entity && pointsAt(record.data, guard, id),
      ).length;
      return count > 0 ? [{ ...guard, count }] : [];
    });
    if (references.length > 0) return { ok: false, reason: "REFERENCE_IN_USE", references };
    const [record] = this.rows.splice(index, 1);
    if (record === undefined) return { ok: false, reason: "NOT_FOUND" };
    return { ok: true, record };
  }
}

interface Harness {
  readonly deps: DataApiDeps;
  readonly registry: FakeRegistry;
  readonly specs: FakeSpecStore;
  readonly records: FakeRecordStore;
}

function harness(clock: Clock = CLOCK): Harness {
  const registry = new FakeRegistry();
  const specs = new FakeSpecStore();
  const records = new FakeRecordStore();
  return { deps: { registry, specs, records, clock }, registry, specs, records };
}

/** シナリオの 19 操作を先頭から流す */
async function runSteps(h: Harness): Promise<Awaited<ReturnType<typeof createFromAction>>[]> {
  const results: Awaited<ReturnType<typeof createFromAction>>[] = [];
  for (const step of STEPS) {
    results.push(await createFromAction(h.deps, INSTANCE, step.action, step.input));
  }
  return results;
}

const listOf = async (h: Harness): Promise<ApiViewBody> => {
  const result = await getView(h.deps, INSTANCE, "expenseList");
  if (!result.ok) throw new Error(`一覧を読めなかった: ${result.failure.error}`);
  return result.body;
};

/** 項目の順は問わない（意味の文書）。名前の集合として比べる */
const namesOf = (list: readonly string[]): ReadonlySet<string> => new Set(list);

// ── 採点のシナリオ ─────────────────────────────────────────────

describe("expense-log の採点のシナリオ", () => {
  it("19 操作を流す。受理は 4 件、拒否は 15 件", async () => {
    expect(STEPS).toHaveLength(19);
    const h = harness();
    const results = await runSteps(h);

    const accepted = results.filter((result) => result.ok).length;
    expect(accepted).toBe(4);
    expect(results.length - accepted).toBe(15);
    expect(h.records.rows).toHaveLength(4);
  });

  it.each(STEPS.map((step, index) => [step.name, index] as const))(
    "%s の期待どおりに受理・拒否する",
    async (_name, index) => {
      const step = STEPS[index];
      if (step === undefined) throw new Error("手順が無い");
      const h = harness();
      const results = await runSteps(h);
      const result = results[index];
      if (result === undefined) throw new Error("結果が無い");

      if (step.expect.accepted === true) {
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.status).toBe(API_CREATED_STATUS);
        return;
      }
      const rejected = step.expect.rejected;
      expect(result.ok).toBe(false);
      if (result.ok || rejected === undefined) return;
      expect(result.failure.error).toBe("INPUT_REJECTED");
      // 項目の順は問わない（意味の文書）。宣言の順で返すが、ここでは集合として比べる
      expect(namesOf(result.failure.fields)).toEqual(namesOf(rejected.fields));
      // 検査の名前は**宣言の順**である
      expect(result.failure.validations).toEqual(rejected.validations);
    },
  );

  it("最後の一覧が、採点のシナリオの 4 行と登録順まで一致する", async () => {
    const h = harness();
    await runSteps(h);
    const body = await listOf(h);

    expect(body.instanceId).toBe(INSTANCE);
    expect(body.view).toBe("expenseList");
    expect(body.entity).toBe("expense");
    expect(body.rows).toHaveLength(4);
    expect(body.rows.map((row) => ({ ...row.fields, ...row.computed }))).toEqual(EXPECTED_ROWS);
  });

  it("一覧は、宣言順の列と計算の名前一覧を返す（画面が式を評価しなくてよい）", async () => {
    const h = harness();
    await runSteps(h);
    const body = await listOf(h);

    expect(body.fields).toEqual(["description", "amount", "discount", "payer", "participants"]);
    expect(body.computed).toEqual(["paidAmount", "headcount", "shareAmount"]);
    expect(body.permissions).toEqual({ read: true, write: true });
    expect(body.actions).toEqual([{ name: "addExpense", entity: "expense" }]);
    for (const row of body.rows) {
      expect(Object.keys(row.fields)).toEqual(body.fields);
      expect(Object.keys(row.computed)).toEqual(body.computed);
      expect(typeof row.id).toBe("string");
      expect(row.createdAt).toBe("2026-09-16T03:00:00.000Z");
    }
  });

  it("型で断った入力は検査の式を評価せず、数値の入力は宣言の順に 2 つとも返す", async () => {
    // 受入条件の名指しの 2 例（どちらもシナリオにも入っている）
    const typesFirst = harness();
    const a = await createFromAction(typesFirst.deps, INSTANCE, "addExpense", {
      description: "昼食",
      amount: "0",
      discount: -1,
      payer: "A",
      participants: ["A"],
    });
    expect(a).toEqual({
      ok: false,
      failure: { error: "INPUT_REJECTED", fields: ["amount"], validations: [] },
    });

    const checksFirst = harness();
    const b = await createFromAction(checksFirst.deps, INSTANCE, "addExpense", {
      description: "返品",
      amount: 0,
      discount: -100,
      payer: "A",
      participants: ["A"],
    });
    expect(b).toEqual({
      ok: false,
      failure: {
        error: "INPUT_REJECTED",
        fields: [],
        validations: ["positiveAmount", "nonNegativeDiscount"],
      },
    });
  });

  it("拒否した操作の前後で、DO の件数も内容も変わらない", async () => {
    const h = harness();
    await runSteps(h);
    expect(h.records.rows).toHaveLength(4);
    const before = JSON.stringify(h.records.rows);

    for (const step of STEPS) {
      if (step.expect.rejected === undefined) continue;
      const result = await createFromAction(h.deps, INSTANCE, step.action, step.input);
      expect(result.ok, step.name).toBe(false);
      expect(JSON.stringify(h.records.rows), step.name).toBe(before);
    }
    expect(h.records.rows).toHaveLength(4);
  });

  it("受理した行には、計算の値が保存されていない（入力の項目だけ）", async () => {
    const h = harness();
    await runSteps(h);
    const body = await listOf(h);

    for (const [index, record] of h.records.rows.entries()) {
      expect(Object.keys(record.data)).toEqual([
        "description",
        "amount",
        "discount",
        "payer",
        "participants",
      ]);
      expect(Object.keys(record.data)).not.toContain("paidAmount");
      expect(record.createdAt).toBe("2026-09-16T03:00:00.000Z");
      expect(record.updatedAt).toBe(record.createdAt);
      expect(body.rows[index]?.id).toBe(record.id);
    }
  });

  it("計算の値は保存せず、読むたびに求める（DO の入力データは変わらない）", async () => {
    const h = harness();
    await runSteps(h);
    const before = JSON.stringify(h.records.rows);

    const first = await listOf(h);
    const second = await listOf(h);
    expect(second.rows).toEqual(first.rows);
    expect(h.records.rows).toHaveLength(4);
    expect(JSON.stringify(h.records.rows)).toBe(before);
    // 計算の値は返るが、保存された行は増えも変わらない
    expect(first.rows[0]?.computed).toEqual({ paidAmount: 6000, headcount: 3, shareAmount: 2000 });
  });
});

// ── 時計 ──────────────────────────────────────────────────────

describe("時計（Q17）", () => {
  it("差し込んだ時計が、保存日時の固定値になる", async () => {
    const h = harness(fixedClock("2026-09-16T12:00:00+09:00"));
    const result = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(rowOf(result.body).createdAt).toBe("2026-09-16T03:00:00.000Z");
    expect(rowOf(result.body).updatedAt).toBe("2026-09-16T03:00:00.000Z");
    expect(h.records.rows[0]?.createdAt).toBe("2026-09-16T03:00:00.000Z");
  });

  it("別の時刻を差し込めば、別の保存日時になる", async () => {
    const h = harness(fixedClock("2000-01-02T00:00:00Z"));
    const result = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(result.ok).toBe(true);
    if (result.ok) expect(rowOf(result.body).createdAt).toBe("2000-01-02T00:00:00.000Z");
  });

  it("ID は入力の値では決まらない（店頭が付ける）", async () => {
    const h = harness();
    const withId = { ...STEPS[0]?.input, id: "input-id" };
    const result = await createFromAction(h.deps, INSTANCE, "addExpense", withId);
    // id は宣言の項目ではないので、未知の項目として断る（保存もしない）
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.fields).toEqual(["id"]);
    expect(h.records.rows).toEqual([]);
  });
});

// ── 宣言の取得（spec） ─────────────────────────────────────────

describe("GET spec", () => {
  it("登録から引いた正規化した JSON を、そのまま返す", async () => {
    const h = harness();
    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    expect(result.body).toEqual({
      instanceId: INSTANCE,
      schemaVersion: APPSPEC_SCHEMA_VERSION,
      sourceSha256: APP.sourceSha256,
      spec: APP.spec,
      permissions: { read: true, write: true },
      actions: [{ name: "addExpense", entity: "expense" }],
    });
    // 登録が指したキーを読む
    expect(h.specs.readKeys).toEqual([REGISTRATION.normalizedKey]);
  });

  it("登録が無いと 404（R2 も読まない）", async () => {
    const h = harness();
    h.registry.registration = null;
    expect(await getSpec(h.deps, "unknown")).toEqual({
      ok: false,
      failure: { error: "NOT_FOUND", fields: [], validations: [] },
    });
    expect(h.specs.readKeys).toEqual([]);
  });
});

// ── 選択肢（enum）と既定値（default）を含む宣言の配信（M1.3。Issue #154） ──
//
// **配信側が読めること**を確かめる。静的チェック（spec-engine）が通っても、data-api の
// `isFieldDeclaration` が新しい型を知らなければ、正規化した JSON は読み取りで落ちて
// `getSpec` / `getView` が **503（SPEC_UNAVAILABLE）** になる。**9 ゲートが緑のまま実経路が
// 動かない**という #145 と同じ穴なので、宣言 → publish → 配信までを通しで見る。
//
// 見本 `samples/task-board/` は #159 が置く。ここでは、その見本と同じ形の最小の宣言を組み立てる。

const ENUM_SOURCE = [
  "entities:",
  "  - name: task",
  "    fields:",
  "      title: string",
  "      status:",
  "        type: enum",
  "        options:",
  "          todo: 未着手",
  "          doing: 進行中",
  "          done: 完了",
  "        default: todo",
  "views:",
  "  - name: taskList",
  "    entity: task",
  "actions:",
  "  - name: addTask",
  "    entity: task",
  "validations: []",
  "computed: []",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const enumNormalized = await normalizeSpec(ENUM_SOURCE);
if (!enumNormalized.ok) throw new Error("選択肢の宣言が静的チェックに通らない");

const ENUM_APP: NormalizedAppSpec = enumNormalized.app;
/** publish が R2 に置く本文（`getSpec` に渡すのと同じ形） */
const ENUM_JSON = enumNormalized.json;

/** 選択肢を含む宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withEnumDeclaration(h: Harness): void {
  h.registry.registration = {
    sourceSha256: ENUM_APP.sourceSha256,
    schemaVersion: ENUM_APP.schemaVersion,
    sourceKey: `specs/${ENUM_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${ENUM_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = ENUM_JSON;
}

/** 正規化した JSON の task の項目 status を差し替える（ほかはそのまま） */
function withStatus(h: Harness, status: unknown): void {
  h.specs.text = JSON.stringify({
    ...ENUM_APP,
    spec: { ...ENUM_APP.spec, entities: [{ name: "task", fields: { title: "string", status } }] },
  });
}

describe("選択肢（enum）を含む宣言の配信", () => {
  it("getSpec が ok で返し、options と default を保つ（受入条件）", async () => {
    const h = harness();
    withEnumDeclaration(h);

    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    expect(result.body.sourceSha256).toBe(ENUM_APP.sourceSha256);
    const task = result.body.spec.entities.find((entity) => entity.name === "task");
    expect(task?.fields["status"]).toEqual({
      type: "enum",
      options: { todo: "未着手", doing: "進行中", done: "完了" },
      default: "todo",
    });
  });

  it("getView も ok で返し、選択肢の項目を列に持つ", async () => {
    const h = harness();
    withEnumDeclaration(h);

    const result = await getView(h.deps, INSTANCE, "taskList");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body.fields).toEqual(["title", "status"]);
  });

  it("readNormalizedApp が、選択肢を含む正規化 JSON を読む（受入条件）", () => {
    expect(readNormalizedApp(ENUM_JSON)).toEqual(ENUM_APP);
  });

  it.each([
    ["options が空", { type: "enum", options: {} }],
    ["default が options のキーに無い", { type: "enum", options: { todo: "未着手" }, default: "doing" }],
    ["表示名が文字列でない", { type: "enum", options: { todo: 1 } }],
    ["表示名が空である", { type: "enum", options: { todo: "" } }],
    ["default が文字列でない", { type: "enum", options: { todo: "未着手" }, default: 1 }],
    ["enum が写像でない", "enum"],
  ] as readonly (readonly [string, unknown])[])(
    "%s は読めない（SPEC_UNAVAILABLE。成功に読み替えない）",
    async (_label, status) => {
      const h = harness();
      withEnumDeclaration(h);
      withStatus(h, status);

      expect(await getSpec(h.deps, INSTANCE)).toEqual({
        ok: false,
        failure: { error: "SPEC_UNAVAILABLE", fields: [], validations: [] },
      });
    },
  );
});

// ── 日付（date）を含む宣言の配信と保存（M1.3。Issue #155） ──────────
//
// **配信側が読めること**と、**`YYYY-MM-DD` でない値を data-api が断ること**を確かめる。
// 静的チェック（spec-engine）が通っても、`isFieldDeclaration` が新しい型を知らなければ
// 正規化した JSON は読み取りで落ちて `getSpec` が **503（SPEC_UNAVAILABLE）** になる
// （#145・#154 と同じ穴）。保存の判定は data-api（唯一の権限強制点）にある。
//
// 見本 `samples/task-board/` は #159 が置く。ここでは、その見本と同じ形の最小の宣言を組み立てる。

const DATE_SOURCE = [
  "entities:",
  "  - name: task",
  "    fields:",
  "      title: string",
  "      due: date",
  "views:",
  "  - name: taskList",
  "    entity: task",
  "actions:",
  "  - name: addTask",
  "    entity: task",
  "validations:",
  "  - name: dueBeforeToday",
  "    entity: task",
  "    expression: due < today()",
  "computed: []",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const dateNormalized = await normalizeSpec(DATE_SOURCE);
if (!dateNormalized.ok) throw new Error("日付の宣言が静的チェックに通らない");

const DATE_APP: NormalizedAppSpec = dateNormalized.app;
/** publish が R2 に置く本文（`getSpec` に渡すのと同じ形） */
const DATE_JSON = dateNormalized.json;

/** 日付を含む宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withDateDeclaration(h: Harness): void {
  h.registry.registration = {
    sourceSha256: DATE_APP.sourceSha256,
    schemaVersion: DATE_APP.schemaVersion,
    sourceKey: `specs/${DATE_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${DATE_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = DATE_JSON;
}

describe("日付（date）を含む宣言の配信と保存", () => {
  it("getSpec が ok で返し、date の項目を保つ（受入条件）", async () => {
    const h = harness();
    withDateDeclaration(h);

    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    expect(result.body.sourceSha256).toBe(DATE_APP.sourceSha256);
    const task = result.body.spec.entities.find((entity) => entity.name === "task");
    expect(task?.fields["due"]).toBe("date");
  });

  it("readNormalizedApp が、日付を含む正規化 JSON を読む（受入条件）", () => {
    expect(readNormalizedApp(DATE_JSON)).toEqual(DATE_APP);
  });

  it("YYYY-MM-DD の値は保存され、書いた行が返る", async () => {
    const h = harness();
    withDateDeclaration(h);

    const result = await createFromAction(h.deps, INSTANCE, "addTask", {
      title: "宿の予約",
      due: "2026-09-15",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_CREATED_STATUS);
    expect(rowOf(result.body).fields).toEqual({ title: "宿の予約", due: "2026-09-15" });
    expect(h.records.rows).toHaveLength(1);
  });

  it.each([
    ["スラッシュ区切り", "2026/09/15"],
    ["0 を詰めていない", "2026-9-5"],
    ["時刻が付いている", "2026-09-15T00:00:00Z"],
    ["空文字（未入力のまま送った）", ""],
    ["数", 20260915],
    ["null", null],
    ["並び", ["2026-09-15"]],
  ] as const)("YYYY-MM-DD でない値（%s）は保存されない（受入条件）", async (_label, due) => {
    const h = harness();
    withDateDeclaration(h);

    const result = await createFromAction(h.deps, INSTANCE, "addTask", { title: "宿の予約", due });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.error).toBe("INPUT_REJECTED");
    // 通らなかった項目の名前を返し、**保存しない**
    expect(result.failure.fields).toEqual(["due"]);
    expect(h.records.rows).toEqual([]);
  });

  it("差し込んだ時計（due < today()）が保存の可否を決める（受入条件）", async () => {
    const h = harness();
    withDateDeclaration(h);
    // 差し込んだ時計（採点のシナリオ）は日本時間の 2026-09-16 である
    const today = await createFromAction(h.deps, INSTANCE, "addTask", { title: "今日", due: "2026-09-16" });
    expect(today.ok).toBe(false);
    if (!today.ok) expect(today.failure.validations).toEqual(["dueBeforeToday"]);
    expect(h.records.rows).toEqual([]);

    const yesterday = await createFromAction(h.deps, INSTANCE, "addTask", {
      title: "昨日",
      due: "2026-09-15",
    });
    expect(yesterday.ok).toBe(true);
    expect(h.records.rows).toHaveLength(1);
  });

  it("getView も ok で返し、date の項目を列に持つ", async () => {
    const h = harness();
    withDateDeclaration(h);

    const result = await getView(h.deps, INSTANCE, "taskList");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.fields).toEqual(["title", "due"]);
  });
});

// ── 表示名（label）を含む宣言の配信（M1.3。Issue #176） ───────────────
//
// **配信側が読めること**と、**一覧の応答に表示名（`labels`）が載ること**を確かめる。静的チェックが
// 通っても、`isFieldDeclaration`・`isComputedShape` が `label` を知らなければ `getSpec` が
// **503（SPEC_UNAVAILABLE）** になる（#145・#154 と同じ穴）。見本 task-board と同じ形の最小の宣言を組み立てる。

const LABEL_SOURCE = [
  "entities:",
  "  - name: task",
  "    fields:",
  "      title:",
  "        type: string",
  "        label: やること",
  "      due: date",
  "views:",
  "  - name: taskList",
  "    entity: task",
  "    type: table",
  "    show: [title]",
  "actions:",
  "  - name: addTask",
  "    entity: task",
  "validations: []",
  "computed:",
  "  - name: overdue",
  "    entity: task",
  "    type: boolean",
  "    label: 期限切れ",
  "    expression: due < today()",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const labelNormalized = await normalizeSpec(LABEL_SOURCE);
if (!labelNormalized.ok) throw new Error("表示名の宣言が静的チェックに通らない");

const LABEL_APP: NormalizedAppSpec = labelNormalized.app;
/** publish が R2 に置く本文（`getSpec` に渡すのと同じ形） */
const LABEL_JSON = labelNormalized.json;

/** 表示名を含む宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withLabelDeclaration(h: Harness): void {
  h.registry.registration = {
    sourceSha256: LABEL_APP.sourceSha256,
    schemaVersion: LABEL_APP.schemaVersion,
    sourceKey: `specs/${LABEL_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${LABEL_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = LABEL_JSON;
}

/** 正規化した JSON の task の項目を差し替える（ほかはそのまま） */
function withTaskFields(h: Harness, fields: unknown): void {
  h.specs.text = JSON.stringify({
    ...LABEL_APP,
    spec: { ...LABEL_APP.spec, entities: [{ name: "task", fields }] },
  });
}

/** 正規化した JSON の計算を差し替える */
function withFirstComputed(h: Harness, computed: unknown): void {
  h.specs.text = JSON.stringify({ ...LABEL_APP, spec: { ...LABEL_APP.spec, computed: [computed] } });
}

describe("表示名（label）を含む宣言の配信", () => {
  it("getSpec が ok で返し、項目と計算の label を保つ（受入条件）", async () => {
    const h = harness();
    withLabelDeclaration(h);

    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    const task = result.body.spec.entities.find((entity) => entity.name === "task");
    expect(task?.fields["title"]).toEqual({ type: "string", label: "やること" });
    // label を書かない項目は、識別子のまま（1 語のスカラ）
    expect(task?.fields["due"]).toBe("date");
    expect(result.body.spec.computed[0]).toEqual({
      name: "overdue",
      entity: "task",
      type: "boolean",
      label: "期限切れ",
      expression: "due < today()",
    });
  });

  it("getView が ok で返し、名前 → 表示名の labels を載せる（受入条件）", async () => {
    const h = harness();
    withLabelDeclaration(h);

    const result = await getView(h.deps, INSTANCE, "taskList");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.fields).toEqual(["title", "due"]);
    // **列に出さない計算（真偽。強調が指す）の label も載る**——強調の印の文字に使う
    expect(result.body.labels).toEqual({ title: "やること", overdue: "期限切れ" });
  });

  it("label を書かない一覧には、labels の欄そのものを載せない（M1.1〜M1.3 の応答を変えない）", async () => {
    const h = harness();
    // expense-log は label を 1 つも書いていない
    const result = await getView(h.deps, INSTANCE, "expenseList");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.labels).toBeUndefined();
  });

  it("readNormalizedApp が、表示名を含む正規化 JSON を読む（受入条件）", () => {
    expect(readNormalizedApp(LABEL_JSON)).toEqual(LABEL_APP);
  });

  it.each([
    ["項目の label が空", { taskFields: { title: { type: "string", label: "" }, due: "date" } }],
    ["項目の label が文字列でない", { taskFields: { title: { type: "string", label: 1 }, due: "date" } }],
    [
      "計算の label が文字列でない",
      { computed: { name: "overdue", entity: "task", type: "boolean", label: 1, expression: "due < today()" } },
    ],
  ] as const)("%s は読めない（SPEC_UNAVAILABLE。成功に読み替えない）", async (_label, patch) => {
    const h = harness();
    withLabelDeclaration(h);
    if ("taskFields" in patch) withTaskFields(h, patch.taskFields);
    else withFirstComputed(h, patch.computed);

    expect(await getSpec(h.deps, INSTANCE)).toEqual({
      ok: false,
      failure: { error: "SPEC_UNAVAILABLE", fields: [], validations: [] },
    });
  });
});

// ── 権限（唯一の権限強制点） ────────────────────────────────────

/** `permissions` を差し替えた宣言を R2 に置く（版と SHA は登録と一致させたまま） */
function withPermissions(h: Harness, names: readonly ("read" | "write")[]): void {
  h.specs.text = JSON.stringify({
    ...APP,
    spec: {
      ...APP.spec,
      permissions: APP.spec.permissions.filter((permission) => names.includes(permission.name)),
    },
  });
}

describe("権限（read / write を個別に外した宣言）", () => {
  it("read が無ければ、spec は 403", async () => {
    const h = harness();
    withPermissions(h, ["write"]);
    expect(await getSpec(h.deps, INSTANCE)).toEqual({
      ok: false,
      failure: { error: "PERMISSION_DENIED", fields: [], validations: [] },
    });
  });

  it("read が無ければ、一覧は 403（DO も読まない）", async () => {
    const h = harness();
    withPermissions(h, ["write"]);
    const result = await getView(h.deps, INSTANCE, "expenseList");
    expect(result).toEqual({
      ok: false,
      failure: { error: "PERMISSION_DENIED", fields: [], validations: [] },
    });
  });

  it("write が無ければ、追加は 403 で、保存もしない", async () => {
    const h = harness();
    withPermissions(h, ["read"]);
    const result = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(result).toEqual({
      ok: false,
      failure: { error: "PERMISSION_DENIED", fields: [], validations: [] },
    });
    expect(h.records.rows).toEqual([]);
  });

  it("write が無くても、read があれば一覧は読める", async () => {
    const h = harness();
    withPermissions(h, ["read"]);
    const result = await getView(h.deps, INSTANCE, "expenseList");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.permissions).toEqual({ read: true, write: false });
      expect(result.body.rows).toEqual([]);
    }
  });

  it("権限が 1 つも無ければ、3 経路とも断る", async () => {
    const h = harness();
    withPermissions(h, []);
    expect((await getSpec(h.deps, INSTANCE)).ok).toBe(false);
    expect((await getView(h.deps, INSTANCE, "expenseList")).ok).toBe(false);
    const created = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(created.ok).toBe(false);
    expect(h.records.rows).toEqual([]);
  });

  it("宣言した操作だけを実行する（宣言に無い action は 404）", async () => {
    const h = harness();
    const result = await createFromAction(h.deps, INSTANCE, "deleteExpense", {});
    expect(result).toEqual({
      ok: false,
      failure: { error: "NOT_FOUND", fields: [], validations: [] },
    });
    expect(h.records.rows).toEqual([]);
  });

  it("宣言に無い view は 404", async () => {
    const h = harness();
    expect(await getView(h.deps, INSTANCE, "memberList")).toEqual({
      ok: false,
      failure: { error: "NOT_FOUND", fields: [], validations: [] },
    });
  });

  it("別の entity への汎用の書込口が無い（action は宣言の名前だけ）", async () => {
    const h = harness();
    // entity の名前を action の名前として渡しても、宣言に無いので通らない
    expect((await createFromAction(h.deps, INSTANCE, "expense", STEPS[0]?.input ?? {})).ok).toBe(false);
    expect(h.records.rows).toEqual([]);
  });
});

// ── 宣言の整合性（読み書きを進めない） ────────────────────────────

describe("登録と R2 と宣言の整合性", () => {
  it("R2 にオブジェクトが無ければ 503（成功応答も書込も無い）", async () => {
    const h = harness();
    h.specs.text = null;
    expect((await getSpec(h.deps, INSTANCE)).ok).toBe(false);
    const created = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(created).toEqual({
      ok: false,
      failure: { error: "SPEC_UNAVAILABLE", fields: [], validations: [] },
    });
    expect(h.records.rows).toEqual([]);
  });

  it("壊れた JSON は 503（成功応答も書込も無い）", async () => {
    const h = harness();
    h.specs.text = `{"schemaVersion": "${APPSPEC_SCHEMA_VERSION}", "sourceSha256": "${APP.sourceSha256}", "spec": {`;
    const created = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.failure.error).toBe("SPEC_UNAVAILABLE");
    expect(h.records.rows).toEqual([]);
  });

  it("欄が欠けていれば 503（成功応答も書込も無い）", async () => {
    const h = harness();
    const { spec, ...rest } = APP;
    expect(spec).toBeDefined();
    h.specs.text = JSON.stringify(rest);
    const created = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.failure.error).toBe("SPEC_UNAVAILABLE");
    expect(h.records.rows).toEqual([]);
  });

  it("原本の SHA が登録と食い違えば 503", async () => {
    const h = harness();
    h.specs.text = JSON.stringify({ ...APP, sourceSha256: "b".repeat(64) });
    expect((await getSpec(h.deps, INSTANCE)).ok).toBe(false);
    const created = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.failure.error).toBe("SPEC_UNAVAILABLE");
    expect(h.records.rows).toEqual([]);
  });

  it("版が登録と食い違えば 503", async () => {
    const h = harness();
    h.specs.text = JSON.stringify({ ...APP, schemaVersion: "community.app-spec/v9.9-draft" });
    const created = await createFromAction(h.deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.failure.error).toBe("SPEC_UNAVAILABLE");
    expect(h.records.rows).toEqual([]);
  });

  it("知らない形の版は 503", async () => {
    const h = harness();
    h.registry.registration = { ...REGISTRATION, schemaVersion: "v0.2" };
    h.specs.text = JSON.stringify({ ...APP, schemaVersion: "v0.2" });
    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.error).toBe("SPEC_UNAVAILABLE");
  });

  it("登録が指していないキーを読まない（登録の normalizedKey だけを読む）", async () => {
    const h = harness();
    h.registry.registration = { ...REGISTRATION, normalizedKey: "specs/other/normalized.json" };
    await getSpec(h.deps, INSTANCE);
    expect(h.specs.readKeys).toEqual(["specs/other/normalized.json"]);
  });
});

describe("readNormalizedApp（正規化した JSON の読み取り）", () => {
  it("publish が作った本文を読める", () => {
    expect(readNormalizedApp(NORMALIZED_JSON)).toEqual(APP);
  });

  it.each([
    ["JSON として読めない", "{"],
    ["オブジェクトでない", "[]"],
    ["null", "null"],
    ["版が無い", `{"sourceSha256": "${APP.sourceSha256}", "spec": {}}`],
    ["版の形が違う", `{"schemaVersion": "0.2", "sourceSha256": "${APP.sourceSha256}", "spec": {}}`],
    ["SHA が 64 桁でない", `{"schemaVersion": "${APPSPEC_SCHEMA_VERSION}", "sourceSha256": "abc", "spec": {}}`],
    ["spec が無い", `{"schemaVersion": "${APPSPEC_SCHEMA_VERSION}", "sourceSha256": "${APP.sourceSha256}"}`],
    [
      "spec の欄が欠けている",
      `{"schemaVersion": "${APPSPEC_SCHEMA_VERSION}", "sourceSha256": "${APP.sourceSha256}", "spec": {"entities": []}}`,
    ],
    [
      "entity の fields が無い",
      `{"schemaVersion": "${APPSPEC_SCHEMA_VERSION}", "sourceSha256": "${APP.sourceSha256}", "spec": {"entities": [{"name": "expense"}], "views": [], "actions": [], "validations": [], "computed": [], "permissions": [], "minIdentity": {"mode": "anonymous"}}}`,
    ],
  ])("%s ものは null（成功値に読み替えない）", (_label, text) => {
    expect(readNormalizedApp(text)).toBeNull();
  });
});

// ── warikan の採点のシナリオ（参照と文言。Issue #106） ────────────────────
//
// 見本 warikan のシナリオをそのまま流す。**動的に割り当てた ID は、シナリオの `bind` と `$名前` で
// 対応づける**（readScoringScenario が読み、resolveScenarioIds が実際の ID に置き換える）。
// 確かめるのは 3 つである。
//   1. A・B・C を登録して得た ID を使う 2 支出が保存され、payer と participants は ID のまま往復する
//   2. 存在しない ID・別 entity の ID は 422 INPUT_REJECTED になり、対象の項目名を返し、保存件数が変わらない
//   3. 文言を持つ検査は名前と文言を返し、文言を持たない検査（expense-log）は名前だけを返す

const WARIKAN_INSTANCE = "inst-warikan";
const WARIKAN = await normalizeSpec(fs.readFileSync(sampleSpecFile("warikan"), "utf8"));
if (!WARIKAN.ok) throw new Error("warikan が静的チェックに通らない");
const WARIKAN_JSON = WARIKAN.json;
const WARIKAN_APP = WARIKAN.app;

const WARIKAN_REGISTRATION: AppRecord = {
  sourceSha256: WARIKAN_APP.sourceSha256,
  schemaVersion: WARIKAN_APP.schemaVersion,
  sourceKey: `specs/${WARIKAN_APP.sourceSha256}/app.spec.yaml`,
  normalizedKey: `specs/${WARIKAN_APP.sourceSha256}/normalized.json`,
  createdAt: "2026-09-16T00:00:00.000Z",
};

const WARIKAN_SCENARIO = readScoringScenario(
  JSON.parse(fs.readFileSync(sampleScenarioFile("warikan"), "utf8")),
);

interface WarikanRun {
  readonly deps: DataApiDeps;
  readonly records: FakeRecordStore;
  readonly ids: Readonly<Record<string, string>>;
  readonly results: readonly Awaited<ReturnType<typeof createFromAction>>[];
}

/** シナリオの手順を先頭から流し、`bind` の名前を実際に登録して得た ID に結びつける */
async function runWarikan(clock: Clock = CLOCK): Promise<WarikanRun> {
  const records = new FakeRecordStore();
  const deps: DataApiDeps = {
    registry: { resolve: async () => WARIKAN_REGISTRATION },
    specs: { read: async () => WARIKAN_JSON },
    records,
    clock,
  };
  const ids: Record<string, string> = {};
  const results: Awaited<ReturnType<typeof createFromAction>>[] = [];
  for (const step of WARIKAN_SCENARIO.steps) {
    const input = resolveScenarioIds(step.input, ids) as Readonly<Record<string, unknown>>;
    const result = await createFromAction(deps, WARIKAN_INSTANCE, step.action, input);
    results.push(result);
    if (result.ok && "accepted" in step.expect && step.expect.bind !== undefined) {
      ids[step.expect.bind] = result.body.id;
    }
  }
  return { deps, records, ids, results };
}

const warikanExpenses = (run: WarikanRun) => run.records.rows.filter((row) => row.entity === "expense");

describe("warikan の採点のシナリオ（参照と文言。M1.2）", () => {
  it("A・B・C を登録し、2 支出が受理される（拒否した入力は保存しない）", async () => {
    const run = await runWarikan();
    const accepted = run.results.filter((result) => result.ok).length;
    expect(accepted).toBe(5); // メンバー 3 人 + 支出 2 件
    // 拒否は 7 件（金額 0・**金額が小数**・割る人が空・重複・存在しない ID・別 entity の ID・参照 list の不明な ID）
    expect(run.results.length - accepted).toBe(7);
    expect(run.records.rows.filter((row) => row.entity === "member")).toHaveLength(3);
    expect(warikanExpenses(run)).toHaveLength(2);
  });

  it("payer と participants は ID のまま往復する", async () => {
    const run = await runWarikan();
    const expenses = warikanExpenses(run);
    expect(expenses[0]?.data).toEqual({
      description: "夕食",
      amount: 6000,
      payer: run.ids["A"],
      participants: [run.ids["A"], run.ids["B"], run.ids["C"]],
    });
    expect(expenses[1]?.data["payer"]).toBe(run.ids["B"]);
    // 名前を保存していない（ID と名前は別の値である）
    expect(JSON.stringify(run.records.rows)).not.toContain('"payer":"A"');
  });

  it("最後の一覧が、シナリオの期待値と一致する（ID を名前ではなく ID のまま比べる）", async () => {
    const run = await runWarikan();
    const expected = (WARIKAN_SCENARIO.views["expenseList"] ?? []).map((row) =>
      resolveScenarioIds(row, run.ids),
    );
    const body = await getView(run.deps, WARIKAN_INSTANCE, "expenseList");
    expect(body.ok).toBe(true);
    if (!body.ok) return;
    expect(body.body.rows.map((row) => ({ ...row.fields, ...row.computed }))).toEqual(expected);

    const members = await getView(run.deps, WARIKAN_INSTANCE, "memberList");
    if (!members.ok) throw new Error("memberList を読めなかった");
    const expectedMembers = (WARIKAN_SCENARIO.views["memberList"] ?? []).map((row) =>
      resolveScenarioIds(row, run.ids),
    );
    // 項目と計算値（集計）を合わせて比べる（memberList は name と paid/owed/balance を持つ。M1.2）
    expect(members.body.rows.map((row) => ({ ...row.fields, ...row.computed }))).toEqual(expectedMembers);
  });

  it.each(WARIKAN_SCENARIO.steps.map((step, index) => [step.name, index] as const))(
    "%s の期待どおりに受理・拒否する",
    async (_name, index) => {
      const step = WARIKAN_SCENARIO.steps[index];
      if (step === undefined) throw new Error("手順が無い");
      const run = await runWarikan();
      const result = run.results[index];
      if (result === undefined) throw new Error("結果が無い");
      if ("accepted" in step.expect) {
        expect(result.ok).toBe(true);
        return;
      }
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.error).toBe("INPUT_REJECTED");
      expect(namesOf(result.failure.fields)).toEqual(namesOf(step.expect.rejected.fields));
      expect(result.failure.validations).toEqual(step.expect.rejected.validations);
    },
  );

  it("拒否した操作の前後で、保存件数が変わらない", async () => {
    const run = await runWarikan();
    const before = JSON.stringify(run.records.rows);
    for (const step of WARIKAN_SCENARIO.steps) {
      if ("accepted" in step.expect) continue;
      const input = resolveScenarioIds(step.input, run.ids) as Readonly<Record<string, unknown>>;
      const result = await createFromAction(run.deps, WARIKAN_INSTANCE, step.action, input);
      expect(result.ok, step.name).toBe(false);
      expect(JSON.stringify(run.records.rows), step.name).toBe(before);
    }
    expect(warikanExpenses(run)).toHaveLength(2);
  });

  it("存在しない ID・別 entity の ID は、対象の項目名を返して断る", async () => {
    const run = await runWarikan();
    const member = run.ids["A"] ?? "";

    const missing = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "昼食",
      amount: 3000,
      payer: "member-does-not-exist",
      participants: [member],
    });
    expect(missing).toEqual({
      ok: false,
      failure: { error: "INPUT_REJECTED", fields: ["payer"], validations: [] },
    });

    // 夕食の ID（expense のレコード）を member の参照に渡す＝別 entity の ID
    const otherEntity = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "昼食",
      amount: 3000,
      payer: warikanExpenses(run)[0]?.id ?? "",
      participants: [member],
    });
    expect(otherEntity.ok).toBe(false);
    if (!otherEntity.ok) expect(otherEntity.failure.fields).toEqual(["payer"]);

    expect(warikanExpenses(run)).toHaveLength(2);
  });

  it("別インスタンスの ID も、この DO に無いので断る", async () => {
    // 同じ宣言を使う別のインスタンスの ID は、このインスタンスの一覧には無い
    const other = await runWarikan();
    const run = await runWarikan();
    const result = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "昼食",
      amount: 3000,
      payer: other.ids["A"] ?? "",
      participants: [run.ids["A"] ?? ""],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.fields).toEqual(["payer"]);
  });

  it("文言を持つ検査は、名前と文言を同じ並びで返す", async () => {
    const run = await runWarikan();
    const result = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "返品",
      amount: 0,
      payer: run.ids["A"] ?? "",
      participants: [run.ids["A"] ?? ""],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.validations).toEqual(["positiveAmount"]);
    expect(result.failure.validationMessages).toEqual(["金額は 1 円以上にしてください"]);
  });

  it("文言を持たない expense-log は、従来どおり検査の名前だけを返す", async () => {
    const h = harness();
    const result = await createFromAction(h.deps, INSTANCE, "addExpense", {
      description: "返品",
      amount: 0,
      discount: 0,
      payer: "A",
      participants: ["A"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.validations).toEqual(["positiveAmount"]);
    // 欄そのものを持たない（#102 の応答を変えない）
    expect(Object.hasOwn(result.failure, "validationMessages")).toBe(false);
  });
});

// ── 空の参照の並び（Issue #853） ──────────────────────────────────────
//
// 参照の並び（`of` を持つ list）は「最初は 0 件で作り、あとから足す」を書ける。**追加の操作で保存でき、
// 一覧で読める**ことを、data-api の追加の経路で確かめる。見本 warikan は `someoneShares`
// （`len(participants) > 0`）を宣言しているので、空はそこで断られる——ここでは検査の無い最小の宣言を
// 使い、**言語の型・参照の実在・保存の境界**だけを見る（warikan の断りは別の試験が持つ）。

const EMPTY_REF_LIST_SOURCE = [
  "entities:",
  "  - name: member",
  "    fields:",
  "      name: string",
  "  - name: expense",
  "    fields:",
  "      description: string",
  "      participants:",
  "        type: list",
  "        of: member",
  "views:",
  "  - name: expenseList",
  "    entity: expense",
  "  - name: memberList",
  "    entity: member",
  "actions:",
  "  - name: addExpense",
  "    entity: expense",
  "validations: []",
  "computed: []",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const emptyRefListNormalized = await normalizeSpec(EMPTY_REF_LIST_SOURCE);
if (!emptyRefListNormalized.ok) throw new Error("空の参照の並びの宣言が静的チェックに通らない");

const EMPTY_REF_LIST_APP: NormalizedAppSpec = emptyRefListNormalized.app;
const EMPTY_REF_LIST_JSON = emptyRefListNormalized.json;

/** 空の参照の並びを含む宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withEmptyRefListDeclaration(h: Harness): void {
  h.registry.registration = {
    sourceSha256: EMPTY_REF_LIST_APP.sourceSha256,
    schemaVersion: EMPTY_REF_LIST_APP.schemaVersion,
    sourceKey: `specs/${EMPTY_REF_LIST_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${EMPTY_REF_LIST_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = EMPTY_REF_LIST_JSON;
}

describe("空の参照の並び（Issue #853）", () => {
  it("追加の操作で空の参照の並びを送ると保存され、一覧で読める（受入条件）", async () => {
    const h = harness();
    withEmptyRefListDeclaration(h);

    const created = await createFromAction(h.deps, INSTANCE, "addExpense", {
      description: "これから",
      participants: [],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.status).toBe(API_CREATED_STATUS);
    expect(rowOf(created.body).fields).toEqual({ description: "これから", participants: [] });
    expect(h.records.rows).toHaveLength(1);

    const list = await getView(h.deps, INSTANCE, "expenseList");
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    expect(list.body.rows).toHaveLength(1);
    expect(list.body.rows[0]?.fields["participants"]).toEqual([]);
  });

  it("参照の並びの重複は今までどおり断る", async () => {
    const h = harness();
    withEmptyRefListDeclaration(h);

    const result = await createFromAction(h.deps, INSTANCE, "addExpense", {
      description: "これから",
      participants: ["m1", "m1"],
    });
    expect(result).toEqual({
      ok: false,
      failure: { error: "INPUT_REJECTED", fields: ["participants"], validations: [] },
    });
    expect(h.records.rows).toEqual([]);
  });

  it("項目が欠けていれば今までどおり断る（空の並びは「0 件」という値である）", async () => {
    const h = harness();
    withEmptyRefListDeclaration(h);

    const result = await createFromAction(h.deps, INSTANCE, "addExpense", { description: "これから" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.fields).toEqual(["participants"]);
    expect(h.records.rows).toEqual([]);
  });

  it("参照先に無い ID は今までどおり断る", async () => {
    const h = harness();
    withEmptyRefListDeclaration(h);

    const result = await createFromAction(h.deps, INSTANCE, "addExpense", {
      description: "これから",
      participants: ["nobody"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.fields).toEqual(["participants"]);
    expect(h.records.rows).toEqual([]);
  });
});

// ── warikan の集計（entity をまたぐ sum・count。Issue #107） ──────────────
//
// 評価の単位（spec-engine の aggregate.test.ts）と**同じ数字**を、API（getView）の値でも確かめる。
// 集計は同じインスタンスの DO のレコードだけを見る（別インスタンスの支出は混ざらない）。

/** メンバーの一覧を読んで、名前 → 計算値 の対応を返す */
async function memberComputed(
  run: WarikanRun,
): Promise<ReadonlyMap<unknown, Readonly<Record<string, number | boolean | null>>>> {
  const members = await getView(run.deps, WARIKAN_INSTANCE, "memberList");
  if (!members.ok) throw new Error("memberList を読めなかった");
  return new Map(members.body.rows.map((row) => [row.fields["name"], row.computed]));
}

describe("warikan の集計（entity をまたぐ sum・count。M1.2）", () => {
  it("member 一覧の paid/owed/balance が、受入条件の値になる", async () => {
    const run = await runWarikan();
    const members = await getView(run.deps, WARIKAN_INSTANCE, "memberList");
    if (!members.ok) throw new Error("memberList を読めなかった");
    expect(members.body.computed).toEqual(["paid", "owed", "balance"]);

    const byName = await memberComputed(run);
    expect(byName.get("A")).toEqual({ paid: 6000, owed: 3000, balance: 3000 });
    expect(byName.get("B")).toEqual({ paid: 3000, owed: 3000, balance: 0 });
    expect(byName.get("C")).toEqual({ paid: 0, owed: 3000, balance: -3000 });
  });

  it("expense 一覧の shareAmount は、夕食 2000・タクシー 1000 である", async () => {
    const run = await runWarikan();
    const list = await getView(run.deps, WARIKAN_INSTANCE, "expenseList");
    if (!list.ok) throw new Error("expenseList を読めなかった");
    expect(list.body.rows.map((row) => row.computed["shareAmount"])).toEqual([2000, 1000]);
  });

  it("支出が 1 件も無いメンバーの計算値は 0 である（null ではない）", async () => {
    const run = await runWarikan();
    const added = await createFromAction(run.deps, WARIKAN_INSTANCE, "addMember", { name: "D" });
    expect(added.ok).toBe(true);
    if (added.ok) expect(rowOf(added.body).computed).toEqual({ paid: 0, owed: 0, balance: 0 });

    const byName = await memberComputed(run);
    expect(byName.get("D")).toEqual({ paid: 0, owed: 0, balance: 0 });
  });

  it("集計元に null が 1 つでもあれば、その集計値も null になる（空集合の 0 と区別する）", async () => {
    const run = await runWarikan();
    // 有限でない amount は入力の型検査が断るので、**保存された行**として直接置く
    // （評価は「型検査を通った行」だけを受け取る建前だが、壊れた成果物でも 0 に読み替えないことを見る）
    run.records.rows.push({
      entity: "expense",
      id: "broken",
      data: {
        description: "壊れた",
        amount: Number.POSITIVE_INFINITY,
        payer: run.ids["A"] ?? "",
        participants: [run.ids["A"] ?? ""],
      },
      createdAt: "2026-09-16T03:00:00.000Z",
      updatedAt: "2026-09-16T03:00:00.000Z",
      order: run.records.rows.length + 1,
    });

    const byName = await memberComputed(run);
    // 支出ごとの shareAmount が null になり、それを足す owed も null。paid（amount を足す）も同じ
    expect(byName.get("A")).toEqual({ paid: null, owed: null, balance: null });
    // 壊れた行の影響を受けないメンバーは、0 のままである（空集合の 0 と null を混ぜない）
    expect(byName.get("B")).toEqual({ paid: 3000, owed: 3000, balance: 0 });
  });

  it("集計値と計算値は保存されない（保存された行は入力の項目だけである）", async () => {
    const run = await runWarikan();
    for (const record of run.records.rows) {
      const keys = Object.keys(record.data);
      for (const name of ["paid", "owed", "balance", "headcount", "shareAmount"]) {
        expect(keys, `${record.entity}: ${name}`).not.toContain(name);
      }
    }
  });
});

// ── warikan の精算（`settle`。Issue #108） ────────────────────────────
//
// 精算の値は **API が返す**（`GET .../views/memberList` の `settlement`）。画面は計算し直さない
// （表示は別の Issue）。ここでは 4 つを確かめる。
//   1. 見本 warikan の精算が、受入条件の 1 件（C → A 3000）になる
//   2. 割り切れない額でも、端数（Q13）が API の値に出る
//   3. 精算を宣言していない entity・宣言そのものが無い見本では、欄を載せない（M1.1 の応答を変えない）
//   4. 金額が小数の支出は、入力の検査で断る（Q18-6。保存もしない）

/** メンバーの一覧の精算。**宣言していないときは `undefined`** である */
async function settlementOf(run: WarikanRun): Promise<readonly ApiTransfer[] | null | undefined> {
  const members = await getView(run.deps, WARIKAN_INSTANCE, "memberList");
  if (!members.ok) throw new Error("memberList を読めなかった");
  return members.body.settlement;
}

/**
 * warikan の宣言で、メンバーだけを登録順に作ったインスタンス（受入条件の数字を、見本の 2 支出に
 * 混ぜずに確かめる）。返す `ids` は**登録順**である。
 */
async function warikanWithMembers(
  names: readonly string[],
): Promise<{ readonly deps: DataApiDeps; readonly records: FakeRecordStore; readonly ids: readonly string[] }> {
  const records = new FakeRecordStore();
  const deps: DataApiDeps = {
    registry: { resolve: async () => WARIKAN_REGISTRATION },
    specs: { read: async () => WARIKAN_JSON },
    records,
    clock: CLOCK,
  };
  const ids: string[] = [];
  for (const name of names) {
    const created = await createFromAction(deps, WARIKAN_INSTANCE, "addMember", { name });
    if (!created.ok) throw new Error(`メンバー ${name} を登録できなかった`);
    ids.push(created.body.id);
  }
  return { deps, records, ids };
}

const viewOf = async (
  deps: DataApiDeps,
): Promise<ApiViewBody> => {
  const members = await getView(deps, WARIKAN_INSTANCE, "memberList");
  if (!members.ok) throw new Error("memberList を読めなかった");
  return members.body;
};

describe("warikan の精算（settle。M1.2）", () => {
  it("memberList が、店頭が組んだ送金の並びを返す（C → A 3000 の 1 件だけ）", async () => {
    const run = await runWarikan();
    const members = await getView(run.deps, WARIKAN_INSTANCE, "memberList");
    if (!members.ok) throw new Error("memberList を読めなかった");
    expect(members.body.settlement).toEqual([
      { from: run.ids["C"] ?? "", to: run.ids["A"] ?? "", amount: 3000 },
    ]);
    // **精算は行ごとの値ではない**ので、計算の列には出さない
    expect(members.body.computed).toEqual(["paid", "owed", "balance"]);
    for (const row of members.body.rows) expect(Object.keys(row.computed)).toEqual(members.body.computed);
  });

  it("1000 円を A が払い A/B/C で割ると、精算は B→A 333・C→A 333 の順になる（端数は settle の中で解く）", async () => {
    const run = await warikanWithMembers(["A", "B", "C"]);
    const [a = "", b = "", c = ""] = run.ids;
    const added = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "昼食",
      amount: 1000,
      payer: a,
      participants: [a, b, c],
    });
    expect(added.ok).toBe(true);
    const body = await viewOf(run.deps);

    // **余りの配賦は宣言に足さない**（Q18-5）。`owed` は基準額（`amount / 人数`）の集計のままである
    expect(body.rows.map((row) => row.computed["paid"])).toEqual([1000, 0, 0]);
    expect(body.rows.map((row) => row.computed["owed"])).toEqual([1000 / 3, 1000 / 3, 1000 / 3]);
    // 端数（A が 1 円多く負担する）は、精算の値にだけ現れる
    expect(body.settlement).toEqual([
      { from: b, to: a, amount: 333 },
      { from: c, to: a, amount: 333 },
    ]);
  });

  it("登録順 A/B/C/D で D が払い参加者を C/B/A にしても、精算は A→D 334・B→D 333・C→D 333 の順になる", async () => {
    const run = await warikanWithMembers(["A", "B", "C", "D"]);
    const [a = "", b = "", c = "", d = ""] = run.ids;
    const added = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "昼食",
      amount: 1000,
      payer: d,
      participants: [c, b, a],
    });
    expect(added.ok).toBe(true);
    // 余りは払った人 D ではなく、**登録が最も早い参加者 A** が持つ（入力の並び順では決めない）
    expect((await viewOf(run.deps)).settlement).toEqual([
      { from: a, to: d, amount: 334 },
      { from: b, to: d, amount: 333 },
      { from: c, to: d, amount: 333 },
    ]);
  });

  it("払った人と負担した人が同じ支出（差し引き 0）は、送金に現れない", async () => {
    const run = await runWarikan();
    const added = await createFromAction(run.deps, WARIKAN_INSTANCE, "addMember", { name: "D" });
    expect(added.ok).toBe(true);
    const id = added.ok ? added.body.id : "";
    const only = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "自分の分",
      amount: 1000,
      payer: id,
      participants: [id],
    });
    expect(only.ok).toBe(true);
    // D は払って負担したので差し引き 0。ほかの 3 人の送金は変わらない
    expect(await settlementOf(run)).toEqual([
      { from: run.ids["C"] ?? "", to: run.ids["A"] ?? "", amount: 3000 },
    ]);
  });

  it("精算を宣言していない一覧には、欄そのものを載せない", async () => {
    const run = await runWarikan();
    const expenses = await getView(run.deps, WARIKAN_INSTANCE, "expenseList");
    if (!expenses.ok) throw new Error("expenseList を読めなかった");
    expect(Object.hasOwn(expenses.body, "settlement")).toBe(false);
  });

  it("M1.1 の見本（settle を宣言していない）の一覧にも、欄そのものを載せない", async () => {
    const h = harness();
    await runSteps(h);
    const body = await listOf(h);
    expect(Object.hasOwn(body, "settlement")).toBe(false);
  });

  it("金額が小数の支出は、入力の検査で断る（Q18-6。保存もしない）", async () => {
    const run = await runWarikan();
    const before = JSON.stringify(run.records.rows);
    const result = await createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
      description: "端数",
      amount: 333.5,
      payer: run.ids["A"] ?? "",
      participants: [run.ids["A"] ?? "", run.ids["B"] ?? ""],
    });
    expect(result).toEqual({
      ok: false,
      failure: { error: "INPUT_REJECTED", fields: ["amount"], validations: [] },
    });
    expect(JSON.stringify(run.records.rows)).toBe(before);
    expect(warikanExpenses(run)).toHaveLength(2);
  });

  it("支出の行が読めなければ、精算は null になる（空の並びに読み替えない）", async () => {
    const run = await runWarikan();
    // 有限でない額は入力の検査が断るので、**保存された行**として直接置く（壊れた成果物でも緑にしない）
    run.records.rows.push({
      entity: "expense",
      id: "broken",
      data: {
        description: "壊れた",
        amount: Number.POSITIVE_INFINITY,
        payer: run.ids["A"] ?? "",
        participants: [run.ids["A"] ?? ""],
      },
      createdAt: "2026-09-16T03:00:00.000Z",
      updatedAt: "2026-09-16T03:00:00.000Z",
      order: run.records.rows.length + 1,
    });
    // 集計（`computed`）と同じ約束である——読めなかった値は `null`。空の並び（送金が要らない）とは区別する
    expect(await settlementOf(run)).toBeNull();
  });
});

// ── 直す・消す（M1.2。Issue #109） ──────────────────────────────────────
//
// 受入条件の数字をそのまま確かめる。**夕食を 6000→3000 に直し**、続けて**タクシーを消す**。
// 参照されているメンバーは消せない（409 `REFERENCE_IN_USE`）——**画面ではなく API への直接送信**で
// 断られることを見る（画面の非表示は守りではない。03 §2.2）。

/** 精算の並びを、見本の期待値と同じ「C→A 1000」の形にする（画面が見せる形である） */
async function settlementLines(run: WarikanRun): Promise<string[]> {
  const view = await getView(run.deps, WARIKAN_INSTANCE, "settlement");
  if (!view.ok) throw new Error("settlement を読めなかった");
  const transfers = view.body.settlement ?? [];
  const names = new Map(
    run.records.rows
      .filter((row) => row.entity === "member")
      .map((row) => [row.id, String(row.data["name"])]),
  );
  return transfers.map(
    (transfer) => `${names.get(transfer.from) ?? transfer.from}→${names.get(transfer.to) ?? transfer.to} ${transfer.amount}`,
  );
}

describe("夕食を直し、タクシーを消す（M1.2。受入条件の数字）", () => {
  it("夕食を 6000→3000 に直すと、A=3000/2000/1000・B=3000/2000/1000・C=0/2000/-2000、精算は C→A 1000・C→B 1000", async () => {
    const run = await runWarikan();
    const updated = await createFromAction(run.deps, WARIKAN_INSTANCE, "editExpense", {
      id: run.ids["dinner"] ?? "",
      description: "夕食",
      amount: 3000,
      payer: run.ids["A"] ?? "",
      participants: [run.ids["A"] ?? "", run.ids["B"] ?? "", run.ids["C"] ?? ""],
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    // 直した行が返る（計算値も、直した値から求める）
    const row = rowOf(updated.body);
    expect(row.fields["amount"]).toBe(3000);
    expect(row.computed["shareAmount"]).toBe(1000);
    // ID と作成日時は変わらない（店頭が付けた値のままである）
    expect(row.id).toBe(run.ids["dinner"]);
    expect(row.createdAt).toBe("2026-09-16T03:00:00.000Z");
    expect(row.updatedAt).toBe("2026-09-16T03:00:00.000Z");

    const byName = await memberComputed(run);
    expect(byName.get("A")).toEqual({ paid: 3000, owed: 2000, balance: 1000 });
    expect(byName.get("B")).toEqual({ paid: 3000, owed: 2000, balance: 1000 });
    expect(byName.get("C")).toEqual({ paid: 0, owed: 2000, balance: -2000 });
    expect(await settlementLines(run)).toEqual(["C→A 1000", "C→B 1000"]);
  });

  it("続けてタクシーを消すと、A=3000/1000/2000・B/C=0/1000/-1000、精算は B→A 1000・C→A 1000", async () => {
    const run = await runWarikan();
    await createFromAction(run.deps, WARIKAN_INSTANCE, "editExpense", {
      id: run.ids["dinner"] ?? "",
      description: "夕食",
      amount: 3000,
      payer: run.ids["A"] ?? "",
      participants: [run.ids["A"] ?? "", run.ids["B"] ?? "", run.ids["C"] ?? ""],
    });
    const deleted = await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteExpense", {
      id: run.ids["taxi"] ?? "",
    });
    expect(deleted.ok).toBe(true);
    if (deleted.ok) expect(deleted.body).toEqual({ entity: "expense", id: run.ids["taxi"], deleted: true });

    // 消した行は一覧から消え、集計と精算は残った行から読み直される
    expect(warikanExpenses(run).map((row) => row.data["description"])).toEqual(["夕食"]);
    const byName = await memberComputed(run);
    expect(byName.get("A")).toEqual({ paid: 3000, owed: 1000, balance: 2000 });
    expect(byName.get("B")).toEqual({ paid: 0, owed: 1000, balance: -1000 });
    expect(byName.get("C")).toEqual({ paid: 0, owed: 1000, balance: -1000 });
    expect(await settlementLines(run)).toEqual(["B→A 1000", "C→A 1000"]);
  });
});

/** 直す入力の土台（夕食を 3000 円に直す形。`patch` で差し替えて、わざと間違えた入力を組む） */
const dinnerInput = (run: WarikanRun, patch: Readonly<Record<string, unknown>> = {}) => ({
  id: run.ids["dinner"] ?? "",
  description: "夕食",
  amount: 3000,
  payer: run.ids["A"] ?? "",
  participants: [run.ids["A"] ?? "", run.ids["B"] ?? "", run.ids["C"] ?? ""],
  ...patch,
});

describe("直す（M1.2）", () => {
  it("不明なレコードは 404、write が無ければ 403（操作そのものが無ければ 404）", async () => {
    const run = await runWarikan();
    expect(
      await createFromAction(run.deps, WARIKAN_INSTANCE, "editExpense", {
        ...dinnerInput(run),
        id: "expense-does-not-exist",
      }),
    ).toEqual({ ok: false, failure: { error: "NOT_FOUND", fields: [], validations: [] } });
    expect(await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteExpense", { id: "nope" })).toEqual({
      ok: false,
      failure: { error: "NOT_FOUND", fields: [], validations: [] },
    });
  });

  it("不正な金額・未知参照・ID や作成日時の書換えは拒否され、元の行と保存日時が変わらない", async () => {
    const run = await runWarikan();
    const before = JSON.stringify(run.records.rows);

    // 負の額（検査の式）
    const negative = await createFromAction(run.deps, WARIKAN_INSTANCE, "editExpense", dinnerInput(run, { amount: 0 }));
    expect(negative.ok).toBe(false);
    if (!negative.ok) expect(negative.failure.validations).toEqual(["positiveAmount"]);

    // 小数（精算は整数円だけを扱う。Q18-6）
    const fraction = await createFromAction(run.deps, WARIKAN_INSTANCE, "editExpense", dinnerInput(run, { amount: 333.5 }));
    expect(fraction.ok).toBe(false);
    if (!fraction.ok) expect(fraction.failure.fields).toEqual(["amount"]);

    // 未知参照
    const unknownRef = await createFromAction(
      run.deps,
      WARIKAN_INSTANCE,
      "editExpense",
      dinnerInput(run, { payer: "member-does-not-exist" }),
    );
    expect(unknownRef.ok).toBe(false);
    if (!unknownRef.ok) expect(unknownRef.failure.fields).toEqual(["payer"]);

    // 作成日時の書換え（宣言の項目に無い名前である）
    const createdAt = await createFromAction(
      run.deps,
      WARIKAN_INSTANCE,
      "editExpense",
      dinnerInput(run, { createdAt: "1999-01-01T00:00:00.000Z" }),
    );
    expect(createdAt.ok).toBe(false);
    if (!createdAt.ok) expect(createdAt.failure.fields).toEqual(["createdAt"]);

    // 項目が欠けていれば、未入力として断る（部分更新ではない）
    const partial = await createFromAction(run.deps, WARIKAN_INSTANCE, "editExpense", {
      id: run.ids["dinner"] ?? "",
      amount: 3000,
    });
    expect(partial.ok).toBe(false);
    if (!partial.ok) expect(partial.failure.fields).toEqual(["description", "payer", "participants"]);

    // **元の行も保存日時も変わらない**
    expect(JSON.stringify(run.records.rows)).toBe(before);
    const byName = await memberComputed(run);
    expect(byName.get("A")).toEqual({ paid: 6000, owed: 3000, balance: 3000 });
  });

  it("固定時計で成功した更新だけ updatedAt が進む", async () => {
    const run = await runWarikan();
    const later = fixedClock("2026-09-17T09:00:00+09:00");
    const deps: DataApiDeps = { ...run.deps, clock: later };
    const updated = await createFromAction(deps, WARIKAN_INSTANCE, "editExpense", dinnerInput(run, { amount: 3000 }));
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    const row = rowOf(updated.body);
    expect(row.createdAt).toBe("2026-09-16T03:00:00.000Z");
    expect(row.updatedAt).toBe("2026-09-17T00:00:00.000Z");
  });
});

describe("消す（M1.2）", () => {
  it("参照の無いメンバーは消せる", async () => {
    const run = await runWarikan();
    const added = await createFromAction(run.deps, WARIKAN_INSTANCE, "addMember", { name: "D" });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    const id = rowOf(added.body).id;

    expect(await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteMember", { id })).toEqual({
      ok: true,
      status: API_READ_STATUS,
      body: { entity: "member", id, deleted: true },
    });
    expect(run.records.rows.filter((row) => row.entity === "member")).toHaveLength(3);
  });

  it("payer に使われるメンバーも、participants にだけ使われるメンバーも、直接 API へ送ると 409 REFERENCE_IN_USE", async () => {
    const run = await runWarikan();
    // A は payer（夕食）に使われている。C は payer には使われていないが participants にだけ使われている
    for (const name of ["A", "C"] as const) {
      const result = await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteMember", {
        id: run.ids[name] ?? "",
      });
      expect(result.ok, name).toBe(false);
      if (result.ok) continue;
      expect(result.failure.error, name).toBe("REFERENCE_IN_USE");
      expect(result.failure.references ?? [], name).not.toHaveLength(0);
      expect(result.failure.references?.every((reference) => reference.entity === "expense")).toBe(true);
      expect(result.failure.references?.every((reference) => reference.count >= 1)).toBe(true);
    }
    // **元の行も参照元も件数も変わらない**
    expect(run.records.rows.filter((row) => row.entity === "member")).toHaveLength(3);
    expect(warikanExpenses(run)).toHaveLength(2);
    expect(run.records.rows.filter((row) => row.entity === "member").map((row) => row.id)).toEqual([
      run.ids["A"],
      run.ids["B"],
      run.ids["C"],
    ]);
  });

  it("参照元をすべて消せば、消せるようになる", async () => {
    const run = await runWarikan();
    // 夕食とタクシーの両方が A を参照している（payer・participants）
    for (const expense of warikanExpenses(run)) {
      expect(await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteExpense", { id: expense.id })).toMatchObject(
        { ok: true },
      );
    }
    expect(
      await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteMember", { id: run.ids["A"] ?? "" }),
    ).toMatchObject({ ok: true });
    expect(run.records.rows.filter((row) => row.entity === "member")).toHaveLength(2);
  });

  it("別インスタンスのレコードは削除を妨げない", async () => {
    // 同じ宣言を使う別のインスタンスに、同じ名前のメンバーと、そのメンバーを指す支出を作る
    const other = await runWarikan();
    const run = await runWarikan();
    expect(other.ids["A"]).not.toBe(run.ids["A"]);

    // このインスタンスの A は自分の支出からしか参照されない（別インスタンスの支出は見えない）
    const deleted = await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteExpense", {
      id: run.ids["taxi"] ?? "",
    });
    expect(deleted.ok).toBe(true);
    const blocked = await createFromAction(run.deps, WARIKAN_INSTANCE, "deleteMember", {
      id: run.ids["A"] ?? "",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      // 参照元は、このインスタンスに残っている夕食 1 件だけである
      expect(blocked.failure.references).toEqual([
        { entity: "expense", field: "payer", count: 1 },
        { entity: "expense", field: "participants", count: 1 },
      ]);
    }
  });

  it("一覧の行は、消せるかの材料（参照元）を載せる（delete を宣言している entity だけ）", async () => {
    const run = await runWarikan();
    const members = await getView(run.deps, WARIKAN_INSTANCE, "memberList");
    if (!members.ok) throw new Error("memberList を読めなかった");
    // A は payer と participants の両方から、B は payer（タクシー）と participants から参照されている
    for (const row of members.body.rows) {
      expect(row.references, String(row.fields["name"])).not.toHaveLength(0);
    }
    // 参照の無いメンバーを足すと、空の並び（＝消せる）になる
    const added = await createFromAction(run.deps, WARIKAN_INSTANCE, "addMember", { name: "D" });
    if (!added.ok) throw new Error("追加できなかった");
    expect(rowOf(added.body).references).toEqual([]);

    // expense も delete を宣言している（まだ誰も参照していないので空である）
    const expenses = await getView(run.deps, WARIKAN_INSTANCE, "expenseList");
    if (!expenses.ok) throw new Error("expenseList を読めなかった");
    for (const row of expenses.body.rows) expect(row.references).toEqual([]);
  });

  it("参照追加と削除を同時に送っても、孤立した参照を残さない", async () => {
    const run = await runWarikan();
    const added = await createFromAction(run.deps, WARIKAN_INSTANCE, "addMember", { name: "D" });
    if (!added.ok) throw new Error("追加できなかった");
    const id = rowOf(added.body).id;

    // **同時に**、そのメンバーを指す支出の追加と、メンバーの削除を送る
    const [expense, deleted] = await Promise.all([
      createFromAction(run.deps, WARIKAN_INSTANCE, "addExpense", {
        description: "おやつ",
        amount: 900,
        payer: id,
        participants: [id],
      }),
      createFromAction(run.deps, WARIKAN_INSTANCE, "deleteMember", { id }),
    ]);

    // どちらかが通り、通ったほうと矛盾しない状態だけが残る（**孤立した参照を残さない**）
    const memberIds = new Set(
      run.records.rows.filter((row) => row.entity === "member").map((row) => row.id),
    );
    for (const row of warikanExpenses(run)) {
      expect(memberIds.has(String(row.data["payer"])), row.id).toBe(true);
      for (const participant of row.data["participants"] as readonly string[]) {
        expect(memberIds.has(participant), row.id).toBe(true);
      }
    }
    if (deleted.ok) expect(expense.ok).toBe(false);
    else expect(expense.ok).toBe(true);
  });
});

// ── 決まった値への書き換え（set）とボタンを出す条件（when）（M1.3。Issue #156） ──
//
// **`when` はロジック層の守りである**（`03` §2.2）。ここで確かめるのは 3 つ。
//   1. **配信側が読める**（`getSpec` が ok で返し、`set` と `when` を保つ）。読めなければ 503 で
//      画面が動かない（#145・#154 と同じ穴）
//   2. **`when` が偽の行への操作を断る**（409 `ACTION_NOT_ALLOWED`。**`INPUT_REJECTED` ではない**）。
//      応答には**どの操作のどの条件か**が載る
//   3. **`when` が真の行では通り、`set` の値だけが書き換わる**（ほかの項目は変わらない）
//
// 見本 `samples/task-board/` は #159 が置く。ここでは、その見本と同じ形の最小の宣言を組み立てる。

const BOARD_SOURCE = [
  "entities:",
  "  - name: task",
  "    fields:",
  "      title: string",
  "      estimate: number",
  "      status:",
  "        type: enum",
  "        options:",
  "          todo: 未着手",
  "          doing: 進行中",
  "          done: 完了",
  "        default: todo",
  "views:",
  "  - name: taskList",
  "    entity: task",
  "actions:",
  "  - name: addTask",
  "    entity: task",
  "  - name: start",
  "    entity: task",
  "    kind: update",
  "    set:",
  "      status: doing",
  '    when: status == "todo"',
  "  - name: finish",
  "    entity: task",
  "    kind: update",
  "    set:",
  "      status: done",
  '    when: status != "done"',
  "  - name: editTask",
  "    entity: task",
  "    kind: update",
  "  - name: dropTask",
  "    entity: task",
  "    kind: delete",
  '    when: status == "done"',
  "validations: []",
  "computed: []",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const boardNormalized = await normalizeSpec(BOARD_SOURCE);
if (!boardNormalized.ok) throw new Error("set と when の宣言が静的チェックに通らない");

const BOARD_APP: NormalizedAppSpec = boardNormalized.app;
const BOARD_JSON = boardNormalized.json;

/** ボードの宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withBoardDeclaration(h: Harness): void {
  h.registry.registration = {
    sourceSha256: BOARD_APP.sourceSha256,
    schemaVersion: BOARD_APP.schemaVersion,
    sourceKey: `specs/${BOARD_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${BOARD_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = BOARD_JSON;
}

/** 1 件足して、その行の ID を返す */
async function addTask(h: Harness, title: string, status?: string): Promise<string> {
  const result = await createFromAction(h.deps, INSTANCE, "addTask", {
    title,
    estimate: 1,
    ...(status === undefined ? {} : { status }),
  });
  if (!result.ok) throw new Error(`足せなかった: ${JSON.stringify(result.failure)}`);
  return rowOf(result.body).id;
}

const boardRows = async (h: Harness): Promise<readonly ApiRow[]> => {
  const result = await getView(h.deps, INSTANCE, "taskList");
  if (!result.ok) throw new Error(`一覧を読めなかった: ${result.failure.error}`);
  return result.body.rows;
};

/** 見本 expense-log（条件を 1 つも宣言していない）の一覧の行 */
const expenseRows = async (h: Harness): Promise<readonly ApiRow[]> => (await listOf(h)).rows;

describe("set と when（M1.3）", () => {
  it("getSpec が ok で返し、set と when を保つ（受入条件）", async () => {
    const h = harness();
    withBoardDeclaration(h);

    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    expect(result.body.sourceSha256).toBe(BOARD_APP.sourceSha256);
    expect(result.body.spec.actions).toEqual([
      { name: "addTask", entity: "task" },
      {
        name: "start",
        entity: "task",
        kind: "update",
        set: { status: "doing" },
        when: 'status == "todo"',
      },
      {
        name: "finish",
        entity: "task",
        kind: "update",
        set: { status: "done" },
        when: 'status != "done"',
      },
      { name: "editTask", entity: "task", kind: "update" },
      { name: "dropTask", entity: "task", kind: "delete", when: 'status == "done"' },
    ]);
  });

  it("readNormalizedApp が、set と when を含む正規化 JSON を読む（受入条件）", () => {
    expect(readNormalizedApp(BOARD_JSON)).toEqual(BOARD_APP);
  });

  it("when が真の行では操作が通り、set の値だけが書き換わる（受入条件）", async () => {
    const h = harness();
    withBoardDeclaration(h);
    const id = await addTask(h, "宿の予約");

    const before = h.records.rows[0];
    const result = await createFromAction(h.deps, INSTANCE, "start", { id });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    // **set に書いた項目だけが変わる。** ほかの項目は保存された値のままである
    expect(rowOf(result.body).fields).toEqual({ title: "宿の予約", estimate: 1, status: "doing" });
    expect(h.records.rows[0]?.data).toEqual({ title: "宿の予約", estimate: 1, status: "doing" });
    // ID と作成日時は保つ（更新日時だけが進む）
    expect(h.records.rows[0]?.id).toBe(id);
    expect(h.records.rows[0]?.createdAt).toBe(before?.createdAt);
  });

  it("when が偽の行に対する操作は断られ、INPUT_REJECTED ではない誤りコードが返る（受入条件）", async () => {
    const h = harness();
    withBoardDeclaration(h);
    const id = await addTask(h, "宿の予約", "done");

    const result = await createFromAction(h.deps, INSTANCE, "finish", { id });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // **「入力が悪い」と「いまその操作はできない」は別物である**
    expect(result.failure.error).toBe("ACTION_NOT_ALLOWED");
    expect(result.failure.error).not.toBe("INPUT_REJECTED");
    // 断りの応答に、**どの操作のどの条件か**が載る（受入条件）
    expect(result.failure.action).toBe("finish");
    expect(result.failure.when).toBe('status != "done"');
    // 断ったら**書き換えない**
    expect(h.records.rows[0]?.data).toEqual({ title: "宿の予約", estimate: 1, status: "done" });
  });

  it("画面が送ってきても断る（一覧のボタンを隠すことは守りではない）", async () => {
    const h = harness();
    withBoardDeclaration(h);
    const id = await addTask(h, "宿の予約", "doing");

    // 進行中の行に「始める」（when: status == "todo"）を送る
    const started = await createFromAction(h.deps, INSTANCE, "start", { id });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.failure.action).toBe("start");
    // 「完了にする」（when: status != "done"）は通る
    const finished = await createFromAction(h.deps, INSTANCE, "finish", { id });
    expect(finished.ok).toBe(true);
    expect(h.records.rows[0]?.data["status"]).toBe("done");
  });

  it("set を宣言した操作の入力は id だけである（ほかの項目は黙って捨てずに断る）", async () => {
    const h = harness();
    withBoardDeclaration(h);
    const id = await addTask(h, "宿の予約");

    const result = await createFromAction(h.deps, INSTANCE, "start", { id, title: "書き換え" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.error).toBe("INPUT_REJECTED");
    expect(result.failure.fields).toEqual(["title"]);
    expect(h.records.rows[0]?.data["title"]).toBe("宿の予約");
  });

  it("set の無い update は、従来どおり全項目の置換である（M1.2 の意味を変えない）", async () => {
    const h = harness();
    withBoardDeclaration(h);
    const id = await addTask(h, "宿の予約");

    const result = await createFromAction(h.deps, INSTANCE, "editTask", {
      id,
      title: "宿の予約（変更）",
      estimate: 2,
      status: "doing",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(rowOf(result.body).fields).toEqual({
      title: "宿の予約（変更）",
      estimate: 2,
      status: "doing",
    });
  });

  it("消す操作の when も守る（条件が偽なら消さない）", async () => {
    const h = harness();
    withBoardDeclaration(h);
    const id = await addTask(h, "宿の予約");

    const blocked = await createFromAction(h.deps, INSTANCE, "dropTask", { id });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.failure.error).toBe("ACTION_NOT_ALLOWED");
      expect(blocked.failure.action).toBe("dropTask");
      expect(blocked.failure.when).toBe('status == "done"');
    }
    expect(h.records.rows).toHaveLength(1);

    // 完了にすれば消せる
    await createFromAction(h.deps, INSTANCE, "finish", { id });
    const dropped = await createFromAction(h.deps, INSTANCE, "dropTask", { id });
    expect(dropped.ok).toBe(true);
    expect(h.records.rows).toEqual([]);
  });

  it("対象の行が無ければ 404（条件の判定より先に、対象の実在を見る）", async () => {
    const h = harness();
    withBoardDeclaration(h);

    const result = await createFromAction(h.deps, INSTANCE, "finish", { id: "missing" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.error).toBe("NOT_FOUND");
  });

  it("一覧の行に、いま実行してよい操作の名前を載せる（画面は式を評価しない）", async () => {
    const h = harness();
    withBoardDeclaration(h);
    await addTask(h, "未着手");
    await addTask(h, "進行中", "doing");
    await addTask(h, "完了", "done");

    const rows = await boardRows(h);
    // `when` を持たない `editTask` はいつでも実行できるので、常に入る（宣言の順）
    expect(rows.map((row) => row.allowedActions)).toEqual([
      ["start", "finish", "editTask"],
      ["finish", "editTask"],
      ["editTask", "dropTask"],
    ]);
  });

  it("条件を 1 つも宣言していない entity では、欄そのものを載せない（M1.2 の応答を変えない）", async () => {
    const h = harness();
    await runSteps(h);
    const rows = await expenseRows(h);
    for (const row of rows) expect(Object.hasOwn(row, "allowedActions")).toBe(false);
  });

  it("操作の応答の行にも、いま実行してよい操作の名前が載る", async () => {
    const h = harness();
    withBoardDeclaration(h);
    const id = await addTask(h, "宿の予約");

    const result = await createFromAction(h.deps, INSTANCE, "start", { id });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 進行中になったので、「始める」は出なくなる
    expect(rowOf(result.body).allowedActions).toEqual(["finish", "editTask"]);
  });
});

// ── ボード（board）と強調（highlight）（M1.3。Issue #157） ──────────────────
//
// **配信側が読めること**と、**強調の判定を Data API が行い、真偽の計算値を行に載せること**を確かめる
// （受入条件）。`highlight` が指す真偽の計算の値が行に載らなければ、画面は印を付けられない。
// 真偽の計算は列（一覧の応答の `computed`）には出さない——強調（`highlight`）が指すためだけに使う。
//
// 見本 `samples/task-board/` は #159 が置く。ここでは、その見本と同じ形の最小の宣言を組み立てる。

const BOARD_VIEW_SOURCE = [
  "entities:",
  "  - name: task",
  "    fields:",
  "      title: string",
  "      due: date",
  "      status:",
  "        type: enum",
  "        options:",
  "          todo: 未着手",
  "          doing: 進行中",
  "          done: 完了",
  "        default: todo",
  "views:",
  "  - name: taskBoard",
  "    entity: task",
  "    type: board",
  "    columns: status",
  "    highlight: overdue",
  "actions:",
  "  - name: addTask",
  "    entity: task",
  "validations: []",
  "computed:",
  "  - name: overdue",
  "    entity: task",
  "    expression: due < today()",
  "    type: boolean",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const boardViewNormalized = await normalizeSpec(BOARD_VIEW_SOURCE);
if (!boardViewNormalized.ok) throw new Error("ボードの宣言が静的チェックに通らない");

const BOARD_VIEW_APP: NormalizedAppSpec = boardViewNormalized.app;
/** publish が R2 に置く本文（`getSpec` に渡すのと同じ形） */
const BOARD_VIEW_JSON = boardViewNormalized.json;

/** ボードの宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withBoardView(h: Harness): void {
  h.registry.registration = {
    sourceSha256: BOARD_VIEW_APP.sourceSha256,
    schemaVersion: BOARD_VIEW_APP.schemaVersion,
    sourceKey: `specs/${BOARD_VIEW_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${BOARD_VIEW_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = BOARD_VIEW_JSON;
}

/** ボードの task を 1 件足す（`status` は既定値 `todo` が入る） */
async function addBoardTask(h: Harness, title: string, due: string): Promise<void> {
  const result = await createFromAction(h.deps, INSTANCE, "addTask", { title, due });
  if (!result.ok) throw new Error(`足せなかった: ${JSON.stringify(result.failure)}`);
}

const boardViewRows = async (h: Harness): Promise<readonly ApiRow[]> => {
  const result = await getView(h.deps, INSTANCE, "taskBoard");
  if (!result.ok) throw new Error(`一覧を読めなかった: ${result.failure.error}`);
  return result.body.rows;
};

describe("ボード（board）と強調（highlight）を含む宣言の配信（M1.3）", () => {
  it("getSpec が ok で返し、type: board・columns・highlight を保つ（受入条件）", async () => {
    const h = harness();
    withBoardView(h);

    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    expect(result.body.sourceSha256).toBe(BOARD_VIEW_APP.sourceSha256);
    expect(result.body.spec.views).toEqual([
      { name: "taskBoard", entity: "task", type: "board", columns: "status", highlight: "overdue" },
    ]);
    // 真偽の計算（highlight が指す）も、宣言のまま残る
    expect(result.body.spec.computed).toContainEqual({
      name: "overdue",
      entity: "task",
      expression: "due < today()",
      type: "boolean",
    });
  });

  it("readNormalizedApp が、board と boolean を含む正規化 JSON を読む（受入条件）", () => {
    expect(readNormalizedApp(BOARD_VIEW_JSON)).toEqual(BOARD_VIEW_APP);
  });

  it("getView が ok で返し、列の並びに真偽の計算を出さない（列は status だけ）", async () => {
    const h = harness();
    withBoardView(h);
    await addBoardTask(h, "宿の予約", "2026-09-15");

    const result = await getView(h.deps, INSTANCE, "taskBoard");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.fields).toEqual(["title", "due", "status"]);
    // 真偽の計算は**列に出さない**（`columns` が指す status は項目なので、計算の列は 0 本である）
    expect(result.body.computed).toEqual([]);
    expect(result.body.rows).toHaveLength(1);
  });

  it("強調の判定を Data API が行い、真偽の計算値が行に載る（受入条件）", async () => {
    const h = harness();
    withBoardView(h);
    // 差し込んだ時計は日本時間の 2026-09-16 である（CLOCK）
    await addBoardTask(h, "期限切れ", "2026-09-15");
    await addBoardTask(h, "これから", "2026-09-30");

    const rows = await boardViewRows(h);
    // **Data API が式を解いている**（画面は式を評価しない）。真偽の値がそのまま行に載る
    expect(rows.map((row) => row.computed["overdue"])).toEqual([true, false]);
    // 真偽の値は、行の `computed` にだけ載る（列の並びには入らない）
    expect(rows.map((row) => Object.keys(row.computed))).toEqual([["overdue"], ["overdue"]]);
  });

  it("highlight を宣言していない一覧の行には、真偽の値を載せない", async () => {
    // 同じ宣言でも、`highlight` の無い表（taskList）では真偽の値を載せない
    const source = BOARD_VIEW_SOURCE.replace("    highlight: overdue\n", "").replace(
      "type: board",
      "type: table",
    ).replace("    columns: status\n", "");
    const normalized = await normalizeSpec(source);
    if (!normalized.ok) throw new Error("highlight の無い宣言が静的チェックに通らない");

    const h = harness();
    h.registry.registration = {
      sourceSha256: normalized.app.sourceSha256,
      schemaVersion: normalized.app.schemaVersion,
      sourceKey: `specs/${normalized.app.sourceSha256}/app.spec.yaml`,
      normalizedKey: `specs/${normalized.app.sourceSha256}/normalized.json`,
      createdAt: "2026-09-19T00:00:00.000Z",
    };
    h.specs.text = normalized.json;
    await addBoardTask(h, "期限切れ", "2026-09-15");

    const result = await getView(h.deps, INSTANCE, "taskBoard");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 真偽の計算は行にも列にも載らない（強調の判定そのものを行わない）
    expect(result.body.rows.map((row) => row.computed)).toEqual([{}]);
  });
});

// ── 一覧（list）と絞り込み（filters）を含む宣言の配信（M1.3。Issue #158） ──
//
// **配信側が読めること**を確かめる。静的チェック（spec-engine）が通っても、配信側が新しい語彙を
// 知らなければ、正規化した JSON は読み取りで落ちて `getSpec` / `getView` が 503 になる（#145 と同じ穴）。
// 追記2 のとおり、`filters` は `ApiSpecBody.spec` に丸ごと載って画面へ届くので**本体は無変更の見込み**で
// ある——**確かめたうえで**無変更である（この describe がその確認である）。
// **絞り込みは画面の中で行う**ので、`getView` は今までどおり全件を返す（絞り込みの引数を持たない）。
//
// 見本 `samples/task-board/` は #159 が置く。ここでは、その見本と同じ形の最小の宣言を組み立てる。

const LIST_VIEW_SOURCE = [
  "entities:",
  "  - name: member",
  "    fields:",
  "      name: string",
  "  - name: task",
  "    fields:",
  "      title: string",
  "      status:",
  "        type: enum",
  "        options:",
  "          todo: 未着手",
  "          doing: 進行中",
  "          done: 完了",
  "        default: todo",
  "      assignee:",
  "        type: ref",
  "        to: member",
  "views:",
  "  - name: taskList",
  "    entity: task",
  "    type: list",
  "    show: [title, status, assignee]",
  "    filters: [assignee, status]",
  // 参照先（assignee の member）を画面から選べるようにする一覧（M1.4。Issue #201）
  "  - name: memberList",
  "    entity: member",
  "actions:",
  "  - name: addMember",
  "    entity: member",
  "  - name: addTask",
  "    entity: task",
  "validations: []",
  "computed: []",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const listViewNormalized = await normalizeSpec(LIST_VIEW_SOURCE);
if (!listViewNormalized.ok) throw new Error("一覧（list）の宣言が静的チェックに通らない");

const LIST_VIEW_APP: NormalizedAppSpec = listViewNormalized.app;
/** publish が R2 に置く本文（`getSpec` に渡すのと同じ形） */
const LIST_VIEW_JSON = listViewNormalized.json;

/** 一覧（list）の宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withListView(h: Harness): void {
  h.registry.registration = {
    sourceSha256: LIST_VIEW_APP.sourceSha256,
    schemaVersion: LIST_VIEW_APP.schemaVersion,
    sourceKey: `specs/${LIST_VIEW_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${LIST_VIEW_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = LIST_VIEW_JSON;
}

/** メンバーを 1 人足して、その ID を `assignee` に持つタスクを 1 件足す（`status` は既定値 `todo` が入る） */
async function addListTask(h: Harness, title: string): Promise<string> {
  const member = await createFromAction(h.deps, INSTANCE, "addMember", { name: "A" });
  if (!member.ok) throw new Error(`メンバーを足せなかった: ${JSON.stringify(member.failure)}`);
  const result = await createFromAction(h.deps, INSTANCE, "addTask", {
    title,
    assignee: rowOf(member.body).id,
  });
  if (!result.ok) throw new Error(`足せなかった: ${JSON.stringify(result.failure)}`);
  return rowOf(result.body).id;
}

describe("一覧（list）と絞り込み（filters）を含む宣言の配信（M1.3）", () => {
  it("getSpec が ok で返し、type: list・show・filters を保つ（受入条件）", async () => {
    const h = harness();
    withListView(h);

    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    expect(result.body.sourceSha256).toBe(LIST_VIEW_APP.sourceSha256);
    expect(result.body.spec.views).toEqual([
      {
        name: "taskList",
        entity: "task",
        type: "list",
        show: ["title", "status", "assignee"],
        filters: ["assignee", "status"],
      },
      // 参照先（assignee の member）を画面から選べるようにする一覧（M1.4。Issue #201）
      { name: "memberList", entity: "member" },
    ]);
  });

  it("readNormalizedApp が、list と filters を含む正規化 JSON を読む（受入条件）", () => {
    expect(readNormalizedApp(LIST_VIEW_JSON)).toEqual(LIST_VIEW_APP);
  });

  it("getView が ok で返し、宣言順の項目と全件の行を返す（絞り込みは画面の中で行う）", async () => {
    const h = harness();
    withListView(h);
    await addListTask(h, "宿の予約");

    const result = await getView(h.deps, INSTANCE, "taskList");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 項目は show の順ではなく**宣言の順**で返る（列の順は宣言の `show` が持つ。`ApiViewBody.fields`）
    expect(result.body.fields).toEqual(["title", "status", "assignee"]);
    // 読むのは今までどおり**全件**である（絞り込みの引数は無い。上限は M1.5）
    expect(result.body.rows).toHaveLength(1);
    expect(result.body.rows[0]?.fields["title"]).toBe("宿の予約");
    // 選択肢の既定値は、保存の時点で入る
    expect(result.body.rows[0]?.fields["status"]).toBe("todo");
  });
});

// ── task-board の採点のシナリオ（M1.3。Issue #159） ─────────────────────────
//
// 見本 `samples/task-board/` の採点のシナリオをそのまま流す。**`overdue` は時計に依る値**なので、
// シナリオの時計（日本時間の 2026-09-15）を差し込んで採点する（`Date.now()` に依らない）。
// 件数・状態・担当・列の中身は時計に依らないので、同じ値になる。
//
// §3.2/§3.3 からの差分（いまの語彙で書ける形に落とした結果。見本のコメントと同じ）:
//   - `overdue` は `and` を使って「期限を過ぎていて、完了していない」にした（#856）
//   - 集計の `where` に `not` が無いので、`openTasks` は**担当している数**である（状態で絞れない）

const TASK_BOARD_INSTANCE = "inst-task-board";
const TASK_BOARD = await normalizeSpec(fs.readFileSync(sampleSpecFile("task-board"), "utf8"));
if (!TASK_BOARD.ok) throw new Error("task-board が静的チェックに通らない");
const TASK_BOARD_JSON = TASK_BOARD.json;
const TASK_BOARD_APP = TASK_BOARD.app;

const TASK_BOARD_SCENARIO = readScoringScenario(
  JSON.parse(fs.readFileSync(sampleScenarioFile("task-board"), "utf8")),
);

interface TaskBoardRun {
  readonly deps: DataApiDeps;
  readonly records: FakeRecordStore;
  readonly ids: Readonly<Record<string, string>>;
  readonly results: readonly Awaited<ReturnType<typeof createFromAction>>[];
}

/** シナリオの手順を先頭から流し、`bind` の名前を実際に登録して得た ID に結びつける */
async function runTaskBoard(
  clock: Clock = fixedClock(TASK_BOARD_SCENARIO.clock),
): Promise<TaskBoardRun> {
  const records = new FakeRecordStore();
  const deps: DataApiDeps = {
    registry: {
      resolve: async () => ({
        sourceSha256: TASK_BOARD_APP.sourceSha256,
        schemaVersion: TASK_BOARD_APP.schemaVersion,
        sourceKey: `specs/${TASK_BOARD_APP.sourceSha256}/app.spec.yaml`,
        normalizedKey: `specs/${TASK_BOARD_APP.sourceSha256}/normalized.json`,
        createdAt: "2026-09-19T00:00:00.000Z",
      }),
    },
    specs: { read: async () => TASK_BOARD_JSON },
    records,
    clock,
  };
  const ids: Record<string, string> = {};
  const results: Awaited<ReturnType<typeof createFromAction>>[] = [];
  for (const step of TASK_BOARD_SCENARIO.steps) {
    const input = resolveScenarioIds(step.input, ids) as Readonly<Record<string, unknown>>;
    const result = await createFromAction(deps, TASK_BOARD_INSTANCE, step.action, input);
    results.push(result);
    if (result.ok && "accepted" in step.expect && step.expect.bind !== undefined) {
      ids[step.expect.bind] = result.body.id;
    }
  }
  return { deps, records, ids, results };
}

const boardRowsOf = async (run: TaskBoardRun, view: string): Promise<readonly ApiRow[]> => {
  const result = await getView(run.deps, TASK_BOARD_INSTANCE, view);
  if (!result.ok) throw new Error(`一覧 ${view} を読めなかった: ${result.failure.error}`);
  return result.body.rows;
};

describe("task-board の採点のシナリオ（M1.3）", () => {
  it("メンバー A・B・C と 3 つのタスクを作り、拒否した入力は保存しない", async () => {
    const run = await runTaskBoard();
    const accepted = run.results.filter((result) => result.ok).length;
    expect(accepted).toBe(6); // メンバー 3 人 + タスク 3 件
    expect(run.results.length - accepted).toBe(3); // 選択肢・日付・参照の誤り
    expect(run.records.rows.filter((row) => row.entity === "member")).toHaveLength(3);
    expect(run.records.rows.filter((row) => row.entity === "task")).toHaveLength(3);
  });

  it.each(TASK_BOARD_SCENARIO.steps.map((step, index) => [step.name, index] as const))(
    "%s の期待どおりに受理・拒否する",
    async (_name, index) => {
      const step = TASK_BOARD_SCENARIO.steps[index];
      if (step === undefined) throw new Error("手順が無い");
      const run = await runTaskBoard();
      const result = run.results[index];
      if (result === undefined) throw new Error("結果が無い");
      if ("accepted" in step.expect) {
        expect(result.ok).toBe(true);
        return;
      }
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.error).toBe("INPUT_REJECTED");
      expect(namesOf(result.failure.fields)).toEqual(namesOf(step.expect.rejected.fields));
      expect(result.failure.validations).toEqual(step.expect.rejected.validations);
    },
  );

  it("最後の一覧（board・list・members）が、シナリオの期待値と一致する", async () => {
    const run = await runTaskBoard();
    for (const [view, expected] of Object.entries(TASK_BOARD_SCENARIO.views)) {
      const rows = await boardRowsOf(run, view);
      expect(rows.map((row) => ({ ...row.fields, ...row.computed })), view).toEqual(
        expected.map((row) => resolveScenarioIds(row, run.ids)),
      );
    }
  });

  it("overdue は時計に依る（差し込んだ時計で決まる。Date.now() に依らない）", async () => {
    // 時計を 2026-09-15 に固定すると、期限 9/10 の しおり作り だけが期限切れである
    const today = await runTaskBoard(fixedClock(TASK_BOARD_SCENARIO.clock));
    const board = await boardRowsOf(today, "board");
    expect(board.map((row) => [row.fields["title"], row.computed["overdue"]])).toEqual([
      ["宿の予約", false],
      ["しおり作り", true],
      ["レンタカー", false],
    ]);

    // 時計を 2026-09-30 に進めると、9/20 と 9/25 も期限を過ぎる（同じデータでも値が変わる）。
    // ただし完了した レンタカー は強調しない（「期限を過ぎていて、完了していない」が真の行だけ）
    const later = await runTaskBoard(fixedClock("2026-09-30T12:00:00+09:00"));
    const after = await boardRowsOf(later, "board");
    expect(after.map((row) => row.computed["overdue"])).toEqual([true, true, false]);
  });

  it("完了したタスクには、期限を過ぎていても強調が付かない（#856）", async () => {
    // 時計を 2026-09-30 に進めると 3 件とも期限を過ぎる。未完了の 2 件だけが強調される
    const run = await runTaskBoard(fixedClock("2026-09-30T12:00:00+09:00"));
    const board = await boardRowsOf(run, "board");
    expect(board.map((row) => [row.fields["title"], row.fields["status"], row.computed["overdue"]])).toEqual([
      ["宿の予約", "doing", true],
      ["しおり作り", "todo", true],
      ["レンタカー", "done", false],
    ]);
  });

  it("board の宣言（columns・highlight）と、真偽の計算は列に出ないことを保つ", async () => {
    const run = await runTaskBoard();
    const spec = await getSpec(run.deps, TASK_BOARD_INSTANCE);
    if (!spec.ok) throw new Error("宣言を読めなかった");
    expect(spec.body.spec.views.find((view) => view.name === "board")).toEqual({
      name: "board",
      entity: "task",
      type: "board",
      columns: "status",
      highlight: "overdue",
    });
    const result = await getView(run.deps, TASK_BOARD_INSTANCE, "board");
    if (!result.ok) throw new Error("一覧を読めなかった");
    // 真偽の計算（overdue）は列の並びに出さない（行の computed にだけ載る）
    expect(result.body.computed).toEqual([]);
    expect(result.body.fields).toEqual(["title", "status", "assignee", "due", "memo"]);
  });

  it("finish（set と when）で完了にすると、状態と操作の可否が変わる", async () => {
    const run = await runTaskBoard();
    const before = await boardRowsOf(run, "board");
    // 宣言の順（editTask → start → finish → deleteTask）のうち、when が真のものだけが入る
    expect(before.map((row) => row.allowedActions)).toEqual([
      ["editTask", "finish", "deleteTask"], // 進行中（start は when が偽）
      ["editTask", "start", "finish", "deleteTask"], // 未着手
      ["editTask", "deleteTask"], // 完了（start も finish も偽）
    ]);

    // 入力は対象の **ID だけ**である（書く値は宣言の `set` が持つ）
    const finished = await createFromAction(run.deps, TASK_BOARD_INSTANCE, "finish", {
      id: run.ids["shiori"] ?? "",
    });
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    expect(rowOf(finished.body).fields["status"]).toBe("done");

    const after = await boardRowsOf(run, "board");
    expect(after.map((row) => [row.fields["title"], row.fields["status"]])).toEqual([
      ["宿の予約", "doing"],
      ["しおり作り", "done"],
      ["レンタカー", "done"],
    ]);
    expect(after[1]?.allowedActions).toEqual(["editTask", "deleteTask"]);
    // openTasks は「担当している数」なので、完了にしても変わらない（§3.2 の「未完了だけ」は書けない）
    const members = await boardRowsOf(run, "members");
    expect(members.map((row) => [row.fields["name"], row.computed["openTasks"]])).toEqual([
      ["A", 1],
      ["B", 1],
      ["C", 1],
    ]);
  });

  it("when が偽の行への操作は、409 ACTION_NOT_ALLOWED で断る（画面の非表示は守りではない）", async () => {
    const run = await runTaskBoard();
    // 完了している レンタカー を「始める」ことはできない（when は status == "todo"）
    const started = await createFromAction(run.deps, TASK_BOARD_INSTANCE, "start", {
      id: run.ids["rental"] ?? "",
    });
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.failure.error).toBe("ACTION_NOT_ALLOWED");
    expect(started.failure.action).toBe("start");
    expect(started.failure.when).toBe('status == "todo"');
    // 保存は変わらない
    expect(run.records.rows.find((row) => row.id === run.ids["rental"])?.data["status"]).toBe("done");
  });
});

// ── dashboard のアプリ全体の集計（scope）と平均（avg）（M1.4。Issue #177） ──
//
// **この Issue の語彙（`scope: app`・`avg`）を含む正規化 JSON を、`getSpec` と `getView` が `ok` で
// 返す**ことをここで確かめる（docs/parallel-development.md §7.3）。アプリ全体の値は**行ではなく**、
// 一覧の応答の `scope`（計算の名前 → 値）に載る。レコードの数に関わらず 1 つずつである。
//
// D-1 の線（同 §追記 3）は、**計算の回数が行数に対して線形を超えないこと**を見る——ここでは
// `RecordStore.list` の呼出を数え、200 件でも読みが行数に依らないことを測る（行ごとの評価は線形である）。

const DASHBOARD_INSTANCE = "inst-dashboard";
const DASHBOARD = await normalizeSpec(fs.readFileSync(sampleSpecFile("dashboard"), "utf8"));
if (!DASHBOARD.ok) throw new Error("dashboard が静的チェックに通らない");
const DASHBOARD_JSON = DASHBOARD.json;
const DASHBOARD_APP = DASHBOARD.app;
const DASHBOARD_SCENARIO = readScoringScenario(
  JSON.parse(fs.readFileSync(sampleScenarioFile("dashboard"), "utf8")),
);

const dashboardRegistration = (): AppRecord => ({
  sourceSha256: DASHBOARD_APP.sourceSha256,
  schemaVersion: DASHBOARD_APP.schemaVersion,
  sourceKey: `specs/${DASHBOARD_APP.sourceSha256}/app.spec.yaml`,
  normalizedKey: `specs/${DASHBOARD_APP.sourceSha256}/normalized.json`,
  createdAt: "2026-09-19T00:00:00.000Z",
});

/** `list` の呼出を数える DO（読みが行数に依らないことを測る） */
class CountingRecordStore extends FakeRecordStore {
  readonly listCalls: string[] = [];
  override async list(entity: string): Promise<StoredRecord[]> {
    this.listCalls.push(entity);
    return super.list(entity);
  }
}

const dashboardDeps = (records: RecordStore, clock = fixedClock(DASHBOARD_SCENARIO.clock)): DataApiDeps => ({
  registry: { resolve: async () => dashboardRegistration() },
  specs: { read: async () => DASHBOARD_JSON },
  records,
  clock,
});

interface DashboardRun {
  readonly deps: DataApiDeps;
  readonly records: CountingRecordStore;
  readonly ids: Readonly<Record<string, string>>;
  readonly results: readonly Awaited<ReturnType<typeof createFromAction>>[];
}

/**
 * シナリオの手順（メンバー 3 人・**月をまたぐ**活動 5 件・断る 3 件）を先頭から流し、
 * `bind` の名前を実際に登録して得た ID に結びつける。**断る手順もそのまま流す**（保存しないことを見る）。
 */
async function runDashboard(): Promise<DashboardRun> {
  const records = new CountingRecordStore();
  const deps = dashboardDeps(records);
  const ids: Record<string, string> = {};
  const results: Awaited<ReturnType<typeof createFromAction>>[] = [];
  for (const step of DASHBOARD_SCENARIO.steps) {
    const input = resolveScenarioIds(step.input, ids) as Readonly<Record<string, unknown>>;
    const result = await createFromAction(deps, DASHBOARD_INSTANCE, step.action, input);
    results.push(result);
    if (result.ok && "accepted" in step.expect && step.expect.bind !== undefined) {
      ids[step.expect.bind] = result.body.id;
    }
  }
  return { deps, records, ids, results };
}

const dashboardView = async (deps: DataApiDeps, view: string): Promise<ApiViewBody> => {
  const result = await getView(deps, DASHBOARD_INSTANCE, view);
  if (!result.ok) throw new Error(`一覧 ${view} を読めなかった: ${result.failure.error}`);
  return result.body;
};

describe("dashboard のアプリ全体の集計（scope）と平均（avg）（M1.4）", () => {
  it("scope: app・avg を含む正規化 JSON を、getSpec が ok で返す", async () => {
    const run = await runDashboard();
    const result = await getSpec(run.deps, DASHBOARD_INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // アプリ全体の計算は entity を持たず、scope: app を持つ（avg もそのまま載る）
    expect(result.body.spec.computed).toContainEqual({
      name: "averageCost",
      scope: "app",
      aggregate: {
        kind: "avg",
        entity: "activity",
        name: "cost",
        where: { date: { op: "within", period: "this_month" } },
      },
      type: "number",
    });
  });

  it("getView が ok で、アプリ全体の値（scope）を 1 つずつ載せる", async () => {
    const run = await runDashboard();
    const view = await dashboardView(run.deps, "activities");
    expect(view.rows).toHaveLength(5);
    // **今月（2026-09）の**活動 3 件・のべ 6 人・1 回あたり 2 人・費用の平均 10000/3 円
    // （先月 2026-08-31 と来月 2026-10-01 の活動は、`within: this_month` では入らない）
    expect(view.scope).toEqual({
      activityCount: 3,
      attendeeTotal: 6,
      averageAttendees: 2,
      averageCost: 10000 / 3,
    });
    // **行の計算には出ない**（アプリ全体の値は行の `computed` に入らない）
    expect(Object.keys(view.rows[0]?.computed ?? {})).toEqual(["attendeeCount"]);
  });

  it("within: this_month が効く——月をまたぐデータでも、今月の境目で絞る（M1.4。Issue #178・#183）", async () => {
    const run = await runDashboard();
    const view = await dashboardView(run.deps, "activities");
    // **`within` は行を消さない**——集計の対象を絞るだけである。
    // 一覧には先月（08-31）・今月（09-10・09-12・09-14）・来月（10-01）の 5 件が出る
    expect(view.rows.map((row) => row.fields["date"])).toEqual([
      "2026-08-31",
      "2026-09-10",
      "2026-09-12",
      "2026-09-14",
      "2026-10-01",
    ]);
    // アプリ全体の値は、今月（日本時間の 2026-09）の 3 件だけを見る。
    // **先月と来月の活動は 1 件も入らない**（境目は「今月の 1 日以上、翌月の 1 日未満」）
    expect(view.scope).toEqual({
      activityCount: 3,
      attendeeTotal: 6,
      averageAttendees: 2,
      averageCost: 10000 / 3,
    });
  });

  it("手順の受理・拒否が、シナリオの期待どおりである（断ることも採点する）", async () => {
    const run = await runDashboard();
    const accepted = run.results.filter((result) => result.ok).length;
    expect(accepted).toBe(8); // メンバー 3 人 + 活動 5 件
    expect(run.results.length - accepted).toBe(3); // 選択肢・日付・参照の誤り
    expect(run.records.rows.filter((row) => row.entity === "member")).toHaveLength(3);
    expect(run.records.rows.filter((row) => row.entity === "activity")).toHaveLength(5);
  });

  it.each(DASHBOARD_SCENARIO.steps.map((step, index) => [step.name, index] as const))(
    "%s の期待どおりに受理・拒否する",
    async (_name, index) => {
      const step = DASHBOARD_SCENARIO.steps[index];
      if (step === undefined) throw new Error("手順が無い");
      const run = await runDashboard();
      const result = run.results[index];
      if (result === undefined) throw new Error("結果が無い");
      if ("accepted" in step.expect) {
        expect(result.ok).toBe(true);
        return;
      }
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.error).toBe("INPUT_REJECTED");
      expect(namesOf(result.failure.fields)).toEqual(namesOf(step.expect.rejected.fields));
      expect(result.failure.validations).toEqual(step.expect.rejected.validations);
    },
  );

  it("最後の一覧（activities）が、シナリオの期待値と一致する", async () => {
    const run = await runDashboard();
    for (const [view, expected] of Object.entries(DASHBOARD_SCENARIO.views)) {
      const result = await getView(run.deps, DASHBOARD_INSTANCE, view);
      if (!result.ok) throw new Error(`一覧 ${view} を読めなかった: ${result.failure.error}`);
      expect(result.body.rows.map((row) => ({ ...row.fields, ...row.computed })), view).toEqual(
        expected.map((row) => resolveScenarioIds(row, run.ids)),
      );
    }
  });

  it("**対象が 0 件なら、avg は null** である（count は 0。0 に読み替えない）", async () => {
    const deps = dashboardDeps(new FakeRecordStore());
    const view = await dashboardView(deps, "activities");
    expect(view.rows).toEqual([]);
    expect(view.scope).toEqual({
      activityCount: 0,
      attendeeTotal: 0,
      averageAttendees: null,
      averageCost: null,
    });
  });

  it("アプリ全体の計算が宣言に無ければ、応答に scope の欄そのものを載せない（M1.1〜M1.3 の応答を変えない）", async () => {
    const h = harness();
    expect(await listOf(h)).not.toHaveProperty("scope");
  });

  it("**200 件でも一覧を取れる（D-1）**。読みの回数は行数に依らない（行ごとに読み直さない）", async () => {
    const records = new CountingRecordStore();
    const deps = dashboardDeps(records);
    const member = await createFromAction(deps, DASHBOARD_INSTANCE, "addMember", { name: "A" });
    if (!member.ok) throw new Error("メンバーを作れない");
    const memberId = member.body.id;
    for (let i = 0; i < 200; i += 1) {
      const created = await createFromAction(deps, DASHBOARD_INSTANCE, "addActivity", {
        kind: "practice",
        date: "2026-09-10",
        attendees: [memberId],
        cost: 100,
      });
      if (!created.ok) throw new Error(`活動 ${i} を作れない: ${created.failure.error}`);
    }

    records.listCalls.length = 0;
    const view = await dashboardView(deps, "activities");
    expect(view.rows).toHaveLength(200);
    expect(view.scope).toEqual({
      activityCount: 200,
      attendeeTotal: 200,
      averageAttendees: 1,
      averageCost: 100,
    });
    // **200 件でも読みは 1 回である**（行数に依らない。アプリ全体の集計が一覧の entity を指すときは、
    // いま読んだ行を使い回す）
    expect(records.listCalls).toEqual(["activity"]);
  });
});

// ── dashboard の見出しごとの集計（groupBy・groups）（M1.4。Issue #179） ──
//
// **この Issue の語彙（`groupBy`・`type: groups`）を含む正規化 JSON を、`getSpec` と `getView` が `ok` で
// 返す**ことをここで確かめる（docs/parallel-development.md §7.3）。見出しごとの値は**行ではなく**、
// 一覧の応答の `groups`（計算の名前 → 「見出しと値」の組の並び）に載る。**`scope` の欄には混ぜない。**
//
// 負例ではなく**見本そのもの**を通すので、宣言・配信・SDK の取り残しがあればここで落ちる。

/** `data-group-name` の組の見出しと値を読む（画面ではなく応答の中身を確かめる） */
const groupOf = (view: ApiViewBody, name: string) => view.groups?.[name] ?? null;

describe("dashboard の見出しごとの集計（groupBy・groups）（M1.4。Issue #179）", () => {
  it("groupBy・groups を含む正規化 JSON を、getSpec が ok で返す", async () => {
    const run = await runDashboard();
    const result = await getSpec(run.deps, DASHBOARD_INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 見出しごとの計算は entity も scope も持たず、groupBy を持つ集計である
    expect(result.body.spec.computed).toContainEqual({
      name: "activitiesByKind",
      aggregate: {
        kind: "count",
        entity: "activity",
        name: null,
        where: {},
        groupBy: { field: "kind", month: false },
      },
      type: "groups",
    });
    expect(result.body.spec.computed).toContainEqual({
      name: "activitiesByMonth",
      aggregate: {
        kind: "count",
        entity: "activity",
        name: null,
        where: {},
        groupBy: { field: "date", month: true },
        last: 6,
      },
      type: "groups",
    });
  });

  it("getView が ok で、見出しごとの値を `groups` に載せる（enum は options の順、月は古い順）", async () => {
    const run = await runDashboard();
    const view = await dashboardView(run.deps, "activities");

    // `enum` は `options` に書いた順である。同数（すべて 1）でも、この順は入れ替わらない
    expect(groupOf(view, "activitiesByKind")).toEqual([
      { heading: "practice", value: 3 },
      { heading: "match", value: 1 },
      { heading: "party", value: 1 },
    ]);
    // 月は古い順で、直近 6 か月（2026-04〜2026-09）。データの無い月も 0 で出る。
    // **先月（2026-08-31）は 08 に入り、来月（2026-10-01）は窓の外**である
    expect(groupOf(view, "activitiesByMonth")).toEqual([
      { heading: "2026-04", value: 0 },
      { heading: "2026-05", value: 0 },
      { heading: "2026-06", value: 0 },
      { heading: "2026-07", value: 0 },
      { heading: "2026-08", value: 1 },
      { heading: "2026-09", value: 3 },
    ]);
  });

  it("**`groups` の計算は、一覧の応答の `computed` の並びに入らない**（列に出さない）", async () => {
    const run = await runDashboard();
    const view = await dashboardView(run.deps, "activities");
    // 行ごとの値になる計算だけが並ぶ（見出しごとの集計は並びを返すので入らない）
    expect(view.computed).toEqual(["attendeeCount"]);
    // 行の `computed` にも混ざらない
    expect(Object.keys(view.rows[0]?.computed ?? {})).toEqual(["attendeeCount"]);
  });

  it("**件数の上限（`last`）が効く**。窓の外の月の活動を足しても、直近 6 か月から変わらない", async () => {
    const run = await runDashboard();
    // 窓（2026-04〜2026-09）より古い 2 月の活動を足す——**一覧の行は増えるが、月の見出しは増えない**
    for (const date of ["2026-02-01", "2026-03-01"]) {
      const outside = await createFromAction(run.deps, DASHBOARD_INSTANCE, "addActivity", {
        kind: "practice",
        date,
        attendees: [run.ids["A"] ?? ""],
        cost: 100,
      });
      expect(outside.ok).toBe(true);
    }
    const view = await dashboardView(run.deps, "activities");
    expect(view.rows).toHaveLength(7);
    const months = groupOf(view, "activitiesByMonth") ?? [];
    expect(months.map((entry) => entry.heading)).toEqual([
      "2026-04",
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
      "2026-09",
    ]);
    // 窓の外の 2 月・3 月の活動は、どの見出しにも入らない（9 月は 3 件のまま）
    expect(months.at(-1)).toEqual({ heading: "2026-09", value: 3 });
  });

  it("**宣言が無ければ、応答に `groups` の欄そのものを載せない**（M1.1〜M1.3 の応答を変えない）", async () => {
    const h = harness();
    expect(await listOf(h)).not.toHaveProperty("groups");
  });
});

// ── ダッシュボード（dashboard）と数値の部品（M1.4。Issue #180） ──────────────
//
// **この Issue で足す語彙（`dashboard` と `widgets` の `number`・`unit`）を含む正規化 JSON を、
// `getSpec` と `getView` が `ok` で返す**ことをここで確かめる（docs/parallel-development.md §7.3）。
// ダッシュボードの一覧は**行を返さない**（`rows` は空の並びで、`entity` を持たない）——部品が読む値は、
// 一覧の応答の `scope` に 1 回で載る（追記 2・追記 4）。

describe("dashboard の部品が読む値（M1.4。Issue #180）", () => {
  it("dashboard と widgets を含む正規化 JSON を、getSpec が ok で返す", async () => {
    const run = await runDashboard();
    const result = await getSpec(run.deps, DASHBOARD_INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // ダッシュボードの一覧は、**entity を持たず**、部品（widgets）を宣言の順に持つ（`unit` つき）。
    // 数値（`number`）はアプリ全体の集計を、棒（`bar`）・円（`pie`）は見出しごとの集計を指し（M1.4。Issue
    // #181）、順位（`ranking`）は並べる entity の行ごとの計算を指す（M1.4。Issue #182）
    expect(result.body.spec.views).toContainEqual({
      name: "dashboard",
      type: "dashboard",
      widgets: [
        { type: "number", label: "今月の活動", value: "activityCount", unit: "回" },
        { type: "number", label: "今月の参加（のべ）", value: "attendeeTotal", unit: "人" },
        { type: "number", label: "1 回あたりの参加", value: "averageAttendees", unit: "人" },
        { type: "number", label: "今月の費用の平均", value: "averageCost", unit: "円" },
        { type: "bar", label: "月ごとの活動回数", value: "activitiesByMonth", unit: "回" },
        { type: "pie", label: "種類の内訳", value: "activitiesByKind", unit: "回" },
        // 順位の部品（M1.4。Issue #182）。`limit` は省いてある（既定は 5 である）
        {
          type: "ranking",
          name: "topActivities",
          label: "参加の多い活動",
          entity: "activity",
          by: "attendeeCount",
          show: ["date", "kind", "attendeeCount"],
        },
      ],
    });
  });

  it("getView が dashboard を ok で返し、**行を返さず**、部品の値を scope に載せる", async () => {
    const run = await runDashboard();
    const view = await dashboardView(run.deps, "dashboard");
    // 行を並べない——`rows` は空の並びで、`entity` も `fields`・`computed` も持たない
    expect(view.rows).toEqual([]);
    expect(view.entity).toBeUndefined();
    expect(view.fields).toEqual([]);
    expect(view.computed).toEqual([]);
    // 部品が読む値は、行ではなく `scope` に 1 回で載る（単位は宣言が持ち、値はここにある）
    expect(view.scope).toEqual({
      activityCount: 3,
      attendeeTotal: 6,
      averageAttendees: 2,
      averageCost: 10000 / 3,
    });
  });

  it("getView が dashboard を ok で返し、**棒・円が読む `groups` も 1 回で載せる**（M1.4。Issue #181）", async () => {
    const run = await runDashboard();
    const view = await dashboardView(run.deps, "dashboard");
    // 見出しごとの値も、行ではない——部品（棒・円）が読む「見出しと値の組の並び」を `groups` に載せる。
    // **部品ごとに取りに行かない**（数値の `scope` と同じ約束である。追記 2）
    expect(view.groups?.["activitiesByKind"]).toEqual([
      { heading: "practice", value: 3 },
      { heading: "match", value: 1 },
      { heading: "party", value: 1 },
    ]);
    // 月は古い順で、直近 6 か月（2026-04〜2026-09）。データの無い月も 0 で出る。
    // **先月（2026-08-31）は 08 に入り、来月（2026-10-01）は窓の外**である
    expect(view.groups?.["activitiesByMonth"]).toEqual([
      { heading: "2026-04", value: 0 },
      { heading: "2026-05", value: 0 },
      { heading: "2026-06", value: 0 },
      { heading: "2026-07", value: 0 },
      { heading: "2026-08", value: 1 },
      { heading: "2026-09", value: 3 },
    ]);
  });

  it("getView は、対象が 0 件なら値を 0 と null で区別して返す（0 に読み替えない）", async () => {
    // 記録を 1 件も入れない——count・sum は 0、avg は null である（追記 1 の決定）
    const deps = dashboardDeps(new FakeRecordStore());
    const view = await dashboardView(deps, "dashboard");
    expect(view.rows).toEqual([]);
    expect(view.scope).toEqual({
      activityCount: 0,
      attendeeTotal: 0,
      averageAttendees: null,
      averageCost: null,
    });
  });
});

// ── 順位の部品（ranking）（M1.4。Issue #182） ──────────────────────────────
//
// **この Issue で足す語彙（`widgets` の `ranking` と、応答の欄 `ranking`）を含む正規化 JSON を、
// `getSpec` と `getView` が `ok` で返す**ことをここで確かめる（docs/parallel-development.md §7.3）。
// 順位が返すのは**別の entity の行**で、**行の形は `ApiRow` と同じ**である（`rows` と同じ読み方ができる）。
// **`scope` にも `groups` にも混ぜず、兄弟の欄 `ranking` に載せる**。並べ替えるのは Data API である
// ——**画面は式も集計も評価しない**（`CLAUDE.md` の不変条件）。負例ではなく**見本そのもの**を通すので、
// 宣言・配信・SDK の取り残しがあればここで落ちる。

/** 鍵（部品の `name`）で引いた順位の行の並びである */
const rankingOf = (view: ApiViewBody, name: string): readonly ApiRow[] => view.ranking?.[name] ?? [];

/** 順位の行の基準（`attendeeCount`）の値である */
const rankedByOf = (rows: readonly ApiRow[]): readonly (number | boolean | null | undefined)[] =>
  rows.map((row) => row.computed["attendeeCount"]);

describe("dashboard の順位の部品（ranking）（M1.4。Issue #182）", () => {
  it("ranking を含む正規化 JSON を、getSpec が ok で返す", async () => {
    const run = await runDashboard();
    const result = await getSpec(run.deps, DASHBOARD_INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 順位の部品は、鍵（name）・並べる相手（entity）・基準（by）・出す項目（show）を持つ。
    // ほかの部品（数値・棒・円）も同じ一覧に並ぶ（M1.4。Issue #180・#181）
    expect(result.body.spec.views).toContainEqual({
      name: "dashboard",
      type: "dashboard",
      widgets: [
        { type: "number", label: "今月の活動", value: "activityCount", unit: "回" },
        { type: "number", label: "今月の参加（のべ）", value: "attendeeTotal", unit: "人" },
        { type: "number", label: "1 回あたりの参加", value: "averageAttendees", unit: "人" },
        { type: "number", label: "今月の費用の平均", value: "averageCost", unit: "円" },
        { type: "bar", label: "月ごとの活動回数", value: "activitiesByMonth", unit: "回" },
        { type: "pie", label: "種類の内訳", value: "activitiesByKind", unit: "回" },
        {
          type: "ranking",
          name: "topActivities",
          label: "参加の多い活動",
          entity: "activity",
          by: "attendeeCount",
          show: ["date", "kind", "attendeeCount"],
        },
      ],
    });
  });

  it("getView が ok で、順位の行を `ranking` に載せる（by の降順）。行の形は `ApiRow` と同じ", async () => {
    const run = await runDashboard();
    const view = await dashboardView(run.deps, "dashboard");
    const rows = rankingOf(view, "topActivities");
    // 参加の多い順（練習 3 → 先月の練習・飲み会・来月の練習 2 → 試合 1。同数は登録した順で安定）
    expect(rankedByOf(rows)).toEqual([3, 2, 2, 2, 1]);
    expect(rows.map((row) => row.fields["kind"])).toEqual([
      "practice",
      "practice",
      "party",
      "practice",
      "match",
    ]);
    // 行の形は `ApiRow` と同じである（id → createdAt・updatedAt・fields・computed を持つ）
    expect(rows[0]).toMatchObject({
      id: expect.any(String),
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      fields: expect.any(Object),
      computed: expect.any(Object),
    });
    // 順位（行の並び）は `scope`（数）には入らない——兄弟の欄である
    expect(Object.keys(view.scope ?? {})).toEqual([
      "activityCount",
      "attendeeTotal",
      "averageAttendees",
      "averageCost",
    ]);
    expect(Object.keys(view.ranking ?? {})).toEqual(["topActivities"]);
  });

  it("**同じ値が並んだときは、登録した順**である（安定。受入条件）", async () => {
    const run = await runDashboard();
    // 最初の練習（3 人。09-10）と同じ 3 人の練習を足す——**同数なので、登録した順で後ろ**に来る
    const added = await createFromAction(run.deps, DASHBOARD_INSTANCE, "addActivity", {
      kind: "practice",
      date: "2026-09-11",
      attendees: [run.ids["A"] ?? "", run.ids["B"] ?? "", run.ids["C"] ?? ""],
      cost: 100,
    });
    expect(added.ok).toBe(true);
    const view = await dashboardView(run.deps, "dashboard");
    const rows = rankingOf(view, "topActivities");
    // 3 人の練習を足すと 6 件になるが、**件数の上限（既定の 5）**があるので上位 5 件である
    expect(rankedByOf(rows)).toEqual([3, 3, 2, 2, 2]);
    // 同数の 2 件は、**登録した順**（先に入れた 09-10 が先）である
    expect(rows.slice(0, 2).map((row) => row.fields["date"])).toEqual(["2026-09-10", "2026-09-11"]);
  });

  it("**件数の上限（既定の 5）が効く**。200 件でも上位 5 件だけを返し、読みは行数に依らない（D-1）", async () => {
    const records = new CountingRecordStore();
    const deps = dashboardDeps(records);
    const member = await createFromAction(deps, DASHBOARD_INSTANCE, "addMember", { name: "A" });
    if (!member.ok) throw new Error("メンバーを作れない");
    for (let i = 0; i < 200; i += 1) {
      const created = await createFromAction(deps, DASHBOARD_INSTANCE, "addActivity", {
        kind: "practice",
        date: "2026-09-10",
        attendees: [member.body.id],
        cost: 100,
      });
      if (!created.ok) throw new Error(`活動 ${i} を作れない`);
    }
    records.listCalls.length = 0;
    const view = await dashboardView(deps, "dashboard");
    const rows = rankingOf(view, "topActivities");
    // 200 件あっても、既定の上限 5 件だけを返す（同数なので、登録した順の先頭 5 件である）
    expect(rows).toHaveLength(5);
    expect(rankedByOf(rows)).toEqual([1, 1, 1, 1, 1]);
    // **読みの回数は行数に依らない**——並べる entity を 1 回だけ読む（行ごとに読み直さない。D-1 の線）
    expect(records.listCalls).toEqual(["activity"]);
  });

  it("**求められなかった順位は `null`**である（空の並びに読み替えない）", async () => {
    // 並べる entity を宣言していない順位の部品（配信された宣言の不整合である）。**行を読めないので `null`**
    const broken = {
      ...DASHBOARD_APP,
      spec: {
        ...DASHBOARD_APP.spec,
        entities: DASHBOARD_APP.spec.entities.filter((entity) => entity.name !== "activity"),
      },
    };
    const deps: DataApiDeps = {
      registry: { resolve: async () => dashboardRegistration() },
      specs: { read: async () => JSON.stringify(broken) },
      records: new FakeRecordStore(),
      clock: fixedClock(DASHBOARD_SCENARIO.clock),
    };
    const view = await dashboardView(deps, "dashboard");
    // `null`（求められなかった）であって、空の並び（該当が 0 件）ではない
    expect(view.ranking?.["topActivities"]).toBeNull();
  });

  it("順位の部品が無ければ、応答に `ranking` の欄そのものを載せない（M1.1〜M1.3 の応答を変えない）", async () => {
    const run = await runDashboard();
    // 一覧（`activities`）にも、expense-log の一覧にも、順位の部品は無い
    expect(await dashboardView(run.deps, "activities")).not.toHaveProperty("ranking");
    const h = harness();
    expect(await listOf(h)).not.toHaveProperty("ranking");
  });
});

// ── 語彙の事実：順位と件数の集計の決まりの固定（Issue #1059）────────────────────
//
// 事実の文（appspec-schema の vocabulary-facts.ts）の ID を、**文字列で**試験の名前に置く。
// ここで固定するのは**今の挙動**である——事実の文は実装の試験に 1 対 1 で当たる。

const RANKING_FACTS_INSTANCE = "inst-ranking-facts";
const RANKING_FACTS_SOURCE = [
  "entities:",
  "  - name: activity",
  "    fields:",
  "      name: string",
  "      amount: number",
  "      divisor: number",
  "  - name: note",
  "    fields:",
  "      activity:",
  "        type: ref",
  "        to: activity",
  "views:",
  "  - name: dashboard",
  "    type: dashboard",
  "    widgets:",
  "      - type: ranking",
  "        name: byCount",
  "        entity: activity",
  "        by: noteCount",
  "        show: [name, noteCount]",
  "        limit: 10",
  "      - type: ranking",
  "        name: ascendingByCount",
  "        entity: activity",
  "        by: reverseCount",
  "        show: [name, reverseCount]",
  "        limit: 10",
  "      - type: ranking",
  "        name: byScaled",
  "        entity: activity",
  "        by: scaled",
  "        show: [name, scaled]",
  "        limit: 10",
  "      - type: ranking",
  "        name: ascendingScaled",
  "        entity: activity",
  "        by: reverseScaled",
  "        show: [name, reverseScaled]",
  "        limit: 10",
  "      - type: ranking",
  "        name: defaultLimit",
  "        entity: activity",
  "        by: noteCount",
  "        show: [name, noteCount]",
  "  - name: activities",
  "    entity: activity",
  "actions: []",
  "validations: []",
  "computed:",
  "  - name: noteCount",
  "    entity: activity",
  "    aggregate:",
  "      count: note",
  "      where:",
  "        activity: this",
  "    type: number",
  "  - name: reverseCount",
  "    entity: activity",
  "    expression: 0 - noteCount",
  "    type: number",
  "  - name: scaled",
  "    entity: activity",
  "    expression: amount / divisor",
  "    type: number",
  "  - name: reverseScaled",
  "    entity: activity",
  "    expression: 0 - (amount / divisor)",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");
const RANKING_FACTS_APP = await normalizeSpec(RANKING_FACTS_SOURCE);
if (!RANKING_FACTS_APP.ok) throw new Error("語彙の事実の試験の宣言が静的チェックに通らない");
const RANKING_FACTS_JSON = RANKING_FACTS_APP.json;

const rankingFactsDeps = (records: RecordStore): DataApiDeps => ({
  registry: {
    resolve: async () => ({
      sourceSha256: RANKING_FACTS_APP.app.sourceSha256,
      schemaVersion: RANKING_FACTS_APP.app.schemaVersion,
      sourceKey: `specs/${RANKING_FACTS_APP.app.sourceSha256}/app.spec.yaml`,
      normalizedKey: `specs/${RANKING_FACTS_APP.app.sourceSha256}/normalized.json`,
      createdAt: "2026-09-15T00:00:00.000Z",
    }),
  },
  specs: { read: async () => RANKING_FACTS_JSON },
  records,
  clock: fixedClock("2026-09-15T12:00:00+09:00"),
});

/** 記録を登録順で 1 件足す（ID と項目だけを決める） */
function addRankingFactRecord(store: FakeRecordStore, entity: string, id: string, data: RecordData): void {
  store.rows.push({
    entity,
    id,
    data,
    createdAt: "2026-09-15T00:00:00.000Z",
    updatedAt: "2026-09-15T00:00:00.000Z",
    order: store.rows.length + 1,
  });
}

/** 順位の行の項目と、行ごとの計算の値を並びで読む */
function rankingFieldOf(view: ApiViewBody, name: string, field: string): readonly unknown[] {
  return rankingOf(view, name).map((row) => (field in row.fields ? row.fields[field] : row.computed[field]));
}

describe("語彙の事実：順位の並びと件数の上限（Issue #1059）", () => {
  it("語彙の事実（ranking-order）：値の大きい順、0 から引いた基準で元の数の小さい順、求まらない行はどちらの向きでも最後、同じ値は登録した順", async () => {
    const store = new FakeRecordStore();
    addRankingFactRecord(store, "activity", "a1", { name: "a1", amount: 10, divisor: 2 });
    addRankingFactRecord(store, "activity", "a2", { name: "a2", amount: 6, divisor: 1 });
    addRankingFactRecord(store, "activity", "a3", { name: "a3", amount: 4, divisor: 0 });
    addRankingFactRecord(store, "activity", "a4", { name: "a4", amount: 2, divisor: 1 });
    // noteCount は a2=2・a4=1・a1=0・a3=0（0 の行も含む）
    addRankingFactRecord(store, "note", "n1", { activity: "a2" });
    addRankingFactRecord(store, "note", "n2", { activity: "a2" });
    addRankingFactRecord(store, "note", "n3", { activity: "a4" });
    const result = await getView(rankingFactsDeps(store), RANKING_FACTS_INSTANCE, "dashboard");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const view = result.body;
    // 大きい順（同値は登録した順: a1 → a3）
    expect(rankingFieldOf(view, "byCount", "name")).toEqual(["a2", "a4", "a1", "a3"]);
    expect(rankingFieldOf(view, "byCount", "noteCount")).toEqual([2, 1, 0, 0]);
    // 0 から引いた計算を基準にすると、元の数の小さい順（同値は登録した順: a1 → a3）
    expect(rankingFieldOf(view, "ascendingByCount", "name")).toEqual(["a1", "a3", "a4", "a2"]);
    expect(rankingFieldOf(view, "ascendingByCount", "reverseCount")).toEqual([0, 0, -1, -2]);
    // 値が求まらない行（scaled が null）は、どちらの向きでも最後（a3）
    expect(rankingFieldOf(view, "byScaled", "name")).toEqual(["a2", "a1", "a4", "a3"]);
    expect(rankingFieldOf(view, "byScaled", "scaled")).toEqual([6, 5, 2, null]);
    expect(rankingFieldOf(view, "ascendingScaled", "name")).toEqual(["a4", "a1", "a2", "a3"]);
    expect(rankingFieldOf(view, "ascendingScaled", "reverseScaled")).toEqual([-2, -5, -6, null]);
  });

  it("語彙の事実（ranking-limit）：上限が行の数以上なら全部の行が出て、省くと 5 件で切れる", async () => {
    const store = new FakeRecordStore();
    for (let index = 1; index <= 6; index += 1) {
      addRankingFactRecord(store, "activity", `a${String(index)}`, {
        name: `a${String(index)}`,
        amount: index,
        divisor: 1,
      });
    }
    // a1=3・a2=2・a3=1・a4/a5/a6=0 件
    for (const activity of ["a1", "a1", "a1", "a2", "a2", "a3"]) {
      addRankingFactRecord(store, "note", `n${String(store.rows.length + 1)}`, { activity });
    }
    const result = await getView(rankingFactsDeps(store), RANKING_FACTS_INSTANCE, "dashboard");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const view = result.body;
    // 上限 10 は行の数 6 以上なので、全部の行が出る（0 の行も含む）
    expect(rankingFieldOf(view, "byCount", "name")).toEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);
    expect(rankingFieldOf(view, "byCount", "noteCount")).toEqual([3, 2, 1, 0, 0, 0]);
    // 上限を省くと既定の 5 件で切れる（6 件目は落ちる）
    expect(rankingFieldOf(view, "defaultLimit", "name")).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  });

  it("語彙の事実（count-empty-zero）：値が 0 の行も順位の対象に入り、件数の上限で切られる", async () => {
    const store = new FakeRecordStore();
    for (let index = 1; index <= 6; index += 1) {
      addRankingFactRecord(store, "activity", `a${String(index)}`, {
        name: `a${String(index)}`,
        amount: index,
        divisor: 1,
      });
    }
    const result = await getView(rankingFactsDeps(store), RANKING_FACTS_INSTANCE, "dashboard");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const view = result.body;
    // 合う note が 1 件も無い activity の noteCount は 0 である（空の並びではない）
    expect(rankingFieldOf(view, "byCount", "noteCount")).toEqual([0, 0, 0, 0, 0, 0]);
    // 値が 0 の行も順位の対象に入る。上限を省くと 5 件で切られ、6 件目が落ちる
    expect(rankingFieldOf(view, "defaultLimit", "name")).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(rankingFieldOf(view, "byCount", "name")).toEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);
  });
});

// ── 所属の検査（M2.1。Issue #262） ──────────────────────────────────
//
// **production だけ**に掛ける（決定 2026-10-08。dev と staging は M1 のまま開けておく）。属さない
// 利用者の宣言・一覧・操作の要求を断り、**DO を呼ばない**ことを確かめる。検査そのものはここ
// （唯一の権限強制点）が持ち、実機（workerd）の経路は src/index.test.ts が見る。
//
// 断りは 2 つである——識別ヘッダが無ければ 401 `UNAUTHENTICATED`（誰のものか決められない）、
// 属さなければ 403 `NOT_A_MEMBER`（識別はあるが、そのアプリは自分の Community のものではない）。
// **どちらも `loadSpec` より先に走るので、登録（D1）・R2・DO を 1 つも読まない。**

class FakeMembership implements InstanceAccess {
  /** 呼ばれた順の記録。**誰に尋ねたか**をここで見る */
  readonly calls: string[] = [];
  owned = true;
  async owns(userId: string, instanceId: string): Promise<boolean> {
    this.calls.push(`${userId}:${instanceId}`);
    return this.owned;
  }
}

/** 所属の検査の材料を付けた依存（`environment` と `userId` を差し替える） */
const withAccess = (
  h: Harness,
  membership: InstanceAccess,
  environment: string | undefined,
  userId: string | null,
): DataApiDeps => ({ ...h.deps, access: { environment, userId, membership } });

/** 3 経路とも断る（同じ結果になることを確かめる） */
const THREE_ROUTES = ["spec", "view", "action"] as const;

async function overThreeRoutes(
  deps: DataApiDeps,
): Promise<
  readonly [
    Awaited<ReturnType<typeof getSpec>>,
    Awaited<ReturnType<typeof getView>>,
    Awaited<ReturnType<typeof createFromAction>>,
  ]
> {
  return [
    await getSpec(deps, INSTANCE),
    await getView(deps, INSTANCE, "expenseList"),
    await createFromAction(deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {}),
  ];
}

describe("所属の検査（M2.1。Issue #262）", () => {
  it("識別ヘッダが無ければ、3 経路とも 401 UNAUTHENTICATED で、D1 も R2 も DO も読まない", async () => {
    const h = harness();
    const membership = new FakeMembership();
    const deps = withAccess(h, membership, "production", null);

    for (const result of await overThreeRoutes(deps)) {
      expect(result).toEqual({
        ok: false,
        failure: { error: "UNAUTHENTICATED", fields: [], validations: [] },
      });
    }
    // 誰のものかを決められないので、所属は一度も尋ねない。**登録も R2 も DO も読まない**
    expect(membership.calls).toEqual([]);
    expect(h.specs.readKeys).toEqual([]);
    expect(h.records.calls).toEqual([]);
    expect(h.records.rows).toEqual([]);
  });

  it("属さない利用者の 3 経路は 403 NOT_A_MEMBER で、DO を呼ばない", async () => {
    const h = harness();
    const membership = new FakeMembership();
    membership.owned = false;
    const deps = withAccess(h, membership, "production", "user-b");

    for (const result of await overThreeRoutes(deps)) {
      expect(result).toEqual({
        ok: false,
        failure: { error: "NOT_A_MEMBER", fields: [], validations: [] },
      });
    }
    // 所属は尋ねたが、**登録も R2 も DO も読まない**（loadSpec より先に断る）
    expect(membership.calls).toEqual(THREE_ROUTES.map(() => `user-b:${INSTANCE}`));
    expect(h.specs.readKeys).toEqual([]);
    expect(h.records.calls).toEqual([]);
    expect(h.records.rows).toEqual([]);
  });

  it("属する利用者の 3 経路は開く（production）", async () => {
    const h = harness();
    const membership = new FakeMembership();
    const deps = withAccess(h, membership, "production", "user-a");

    expect((await getSpec(deps, INSTANCE)).ok).toBe(true);
    expect((await getView(deps, INSTANCE, "expenseList")).ok).toBe(true);
    const created = await createFromAction(deps, INSTANCE, "addExpense", STEPS[0]?.input ?? {});
    expect(created.ok).toBe(true);
    expect(membership.calls).toEqual(THREE_ROUTES.map(() => `user-a:${INSTANCE}`));
  });

  it("production 以外（dev・staging・未設定）では検査を掛けない（M1 のまま開けておく）", async () => {
    for (const environment of ["dev", "staging", undefined]) {
      const h = harness();
      const membership = new FakeMembership();
      // 属さない・識別ヘッダも無い要求でも、production でなければ開く
      membership.owned = false;
      const deps = withAccess(h, membership, environment, null);

      expect((await getSpec(deps, INSTANCE)).ok, String(environment)).toBe(true);
      expect((await getView(deps, INSTANCE, "expenseList")).ok, String(environment)).toBe(true);
      // 検査そのものを掛けないので、所属は一度も尋ねない
      expect(membership.calls, String(environment)).toEqual([]);
    }
  });
});

// ── 真偽の結合（and・or・not）を含む宣言の実経路（Issue #854） ──────────────
//
// **式に書けただけでは足りない。** 正規化した JSON を data-api が読み（`getSpec`・`getView` が `ok`）、
// 操作の条件（`when`）と検査の式がその式で効くことを確かめる（受入条件）。
// `highlight` が指す `type: boolean` の計算も、Data API が行ごとに解いて一覧の行に載せる。

const LOGIC_SOURCE = [
  "entities:",
  "  - name: task",
  "    fields:",
  "      title: string",
  "      quantity: number",
  "      dueDate: date",
  "      status:",
  "        type: enum",
  "        options:",
  "          active: 進行中",
  "          done: 完了",
  "        default: active",
  "views:",
  "  - name: taskBoard",
  "    entity: task",
  "    type: board",
  "    columns: status",
  "    highlight: overdue",
  "actions:",
  "  - name: addTask",
  "    entity: task",
  "  - name: close",
  "    entity: task",
  "    kind: update",
  "    set:",
  "      status: done",
  '    when: status == "active" and dueDate < today()',
  "validations:",
  "  - name: quantitySane",
  "    entity: task",
  "    expression: not (quantity > 10) or quantity == 0",
  "computed:",
  "  - name: overdue",
  "    entity: task",
  '    expression: status == "active" and dueDate < today()',
  "    type: boolean",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const LOGIC_OVERDUE = 'status == "active" and dueDate < today()';
const LOGIC_QUANTITY = "not (quantity > 10) or quantity == 0";

const logicNormalized = await normalizeSpec(LOGIC_SOURCE);
if (!logicNormalized.ok) throw new Error("and を含む宣言が静的チェックに通らない");

const LOGIC_APP: NormalizedAppSpec = logicNormalized.app;
const LOGIC_JSON = logicNormalized.json;

/** and を含む宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withLogicDeclaration(h: Harness): void {
  h.registry.registration = {
    sourceSha256: LOGIC_APP.sourceSha256,
    schemaVersion: LOGIC_APP.schemaVersion,
    sourceKey: `specs/${LOGIC_APP.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${LOGIC_APP.sourceSha256}/normalized.json`,
    createdAt: "2026-09-19T00:00:00.000Z",
  };
  h.specs.text = LOGIC_JSON;
}

/** task を 1 件足して、その行の ID を返す */
async function addLogicTask(
  h: Harness,
  input: { readonly title: string; readonly quantity: number; readonly dueDate: string; readonly status: string },
): Promise<string> {
  const result = await createFromAction(h.deps, INSTANCE, "addTask", input);
  if (!result.ok) throw new Error(`足せなかった: ${JSON.stringify(result.failure)}`);
  return rowOf(result.body).id;
}

const logicRows = async (h: Harness): Promise<readonly ApiRow[]> => {
  const result = await getView(h.deps, INSTANCE, "taskBoard");
  if (!result.ok) throw new Error(`一覧を読めなかった: ${result.failure.error}`);
  return result.body.rows;
};

describe("真偽の結合（and・or・not）を含む宣言の実経路（Issue #854）", () => {
  it("getSpec が ok で返し、and を含む when・検査・boolean の計算を保つ（受入条件）", async () => {
    const h = harness();
    withLogicDeclaration(h);

    const result = await getSpec(h.deps, INSTANCE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(API_READ_STATUS);
    expect(result.body.spec.computed).toContainEqual({
      name: "overdue",
      entity: "task",
      expression: LOGIC_OVERDUE,
      type: "boolean",
    });
    expect(result.body.spec.validations).toContainEqual({
      name: "quantitySane",
      entity: "task",
      expression: LOGIC_QUANTITY,
    });
    expect(result.body.spec.actions).toContainEqual({
      name: "close",
      entity: "task",
      kind: "update",
      set: { status: "done" },
      when: LOGIC_OVERDUE,
    });
  });

  it("readNormalizedApp が、and を含む正規化 JSON を読む（受入条件）", () => {
    expect(readNormalizedApp(LOGIC_JSON)).toEqual(LOGIC_APP);
  });

  it("getView が ok で返し、and の計算値が行に載る（受入条件）", async () => {
    const h = harness();
    withLogicDeclaration(h);
    // 差し込んだ時計は日本時間の 2026-09-16 である（CLOCK）
    await addLogicTask(h, { title: "期限切れ", quantity: 1, dueDate: "2026-09-15", status: "active" });
    await addLogicTask(h, { title: "返却済み", quantity: 1, dueDate: "2026-09-15", status: "done" });
    await addLogicTask(h, { title: "これから", quantity: 1, dueDate: "2026-09-30", status: "active" });

    const rows = await logicRows(h);
    // 返却済み・期限前の行には印を付けない（and の両方が真の行だけが真になる）
    expect(rows.map((row) => row.computed["overdue"])).toEqual([true, false, false]);
  });

  it("when が and の式でも効く（真の行は通り、偽の行は断る。受入条件）", async () => {
    const h = harness();
    withLogicDeclaration(h);
    const overdue = await addLogicTask(h, {
      title: "期限切れ",
      quantity: 1,
      dueDate: "2026-09-15",
      status: "active",
    });
    const done = await addLogicTask(h, { title: "返却済み", quantity: 1, dueDate: "2026-09-15", status: "done" });

    const blocked = await createFromAction(h.deps, INSTANCE, "close", { id: done });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.failure.error).toBe("ACTION_NOT_ALLOWED");
    expect(blocked.failure.when).toBe(LOGIC_OVERDUE);
    // 断ったら書き換えない
    expect(h.records.rows.find((row) => row.id === done)?.data["status"]).toBe("done");

    const allowed = await createFromAction(h.deps, INSTANCE, "close", { id: overdue });
    expect(allowed.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === overdue)?.data["status"]).toBe("done");
  });

  it("検査の式が not を含んでも効く（11 は断り、0 は通る。受入条件）", async () => {
    const h = harness();
    withLogicDeclaration(h);

    const rejected = await createFromAction(h.deps, INSTANCE, "addTask", {
      title: "多すぎ",
      quantity: 11,
      dueDate: "2026-09-30",
      status: "active",
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.error).toBe("INPUT_REJECTED");
    expect(rejected.failure.validations).toContain("quantitySane");

    // `not (quantity > 10)` は偽だが、`or quantity == 0` が真なので通る
    const accepted = await createFromAction(h.deps, INSTANCE, "addTask", {
      title: "空",
      quantity: 0,
      dueDate: "2026-09-30",
      status: "active",
    });
    expect(accepted.ok).toBe(true);
  });
});

// ── 集計を使う入力の検査（Issue #1065） ─────────────────────────────────
//
// **入力の検査（`validation`）が集計に（間接にも）届くときだけ集計の元を読み、評価へ渡す。**
// 追加ではまだ ID が無いので自分を指す行は 0 件（`null` にしない）。書き換えでは自分の行を
// これから書く値に差し替えて数える（全項目の置換も `set` も同じ）。集計を使わない宣言では
// 保存のときの一覧の読み出しを増やさない。

const COUNT_SUM_SOURCE = [
  "entities:",
  "  - name: event",
  "    fields:",
  "      name: string",
  "      capacity: number",
  "      sumLimit: number",
  "  - name: entry",
  "    fields:",
  "      event:",
  "        type: ref",
  "        to: event",
  "      amount: number",
  "views:",
  "  - name: eventList",
  "    entity: event",
  "  - name: entryList",
  "    entity: entry",
  "actions:",
  "  - name: addEvent",
  "    entity: event",
  "  - name: editEvent",
  "    entity: event",
  "    kind: update",
  "  - name: setCapacityFive",
  "    entity: event",
  "    kind: update",
  "    set:",
  "      capacity: 5",
  "  - name: closeEvent",
  "    entity: event",
  "    kind: update",
  "    set:",
  "      capacity: 0",
  "  - name: addEntry",
  "    entity: entry",
  "validations:",
  "  - name: countWithinCapacity",
  "    entity: event",
  "    expression: entryCount <= capacity",
  "  - name: sumWithinLimit",
  "    entity: event",
  "    expression: entrySum <= sumLimit",
  "computed:",
  "  - name: entryCount",
  "    entity: event",
  "    aggregate:",
  "      count: entry",
  "      where:",
  "        event: this",
  "    type: number",
  "  - name: entrySum",
  "    entity: event",
  "    aggregate:",
  "      sum: entry.amount",
  "      where:",
  "        event: this",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const countSumNormalized = await normalizeSpec(COUNT_SUM_SOURCE);
if (!countSumNormalized.ok) {
  throw new Error(`集計の検査の宣言が静的チェックに通らない: ${JSON.stringify(countSumNormalized.diagnostics)}`);
}
const COUNT_SUM_APP: NormalizedAppSpec = countSumNormalized.app;
const COUNT_SUM_JSON = countSumNormalized.json;

const SELF_AGGREGATE_SOURCE = [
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
  "  - name: editItem",
  "    entity: item",
  "    kind: update",
  "  - name: setWeightEight",
  "    entity: item",
  "    kind: update",
  "    set:",
  "      weight: 8",
  "  - name: setWeightTwelve",
  "    entity: item",
  "    kind: update",
  "    set:",
  "      weight: 12",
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
].join("\n");

const selfAggregateNormalized = await normalizeSpec(SELF_AGGREGATE_SOURCE);
if (!selfAggregateNormalized.ok) throw new Error("自分の集計の宣言が静的チェックに通らない");
const SELF_AGGREGATE_APP: NormalizedAppSpec = selfAggregateNormalized.app;
const SELF_AGGREGATE_JSON = selfAggregateNormalized.json;

const AVG_SOURCE = [
  "entities:",
  "  - name: event",
  "    fields:",
  "      name: string",
  "      avgLimit: number",
  "  - name: entry",
  "    fields:",
  "      event:",
  "        type: ref",
  "        to: event",
  "      amount: number",
  "views:",
  "  - name: eventList",
  "    entity: event",
  "  - name: entryList",
  "    entity: entry",
  "actions:",
  "  - name: addEvent",
  "    entity: event",
  "  - name: editEvent",
  "    entity: event",
  "    kind: update",
  "  - name: addEntry",
  "    entity: entry",
  "validations:",
  "  - name: avgWithinLimit",
  "    entity: event",
  "    expression: entryAvg <= avgLimit",
  "computed:",
  "  - name: entryAvg",
  "    entity: event",
  "    aggregate:",
  "      avg: entry.amount",
  "      where:",
  "        event: this",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const avgNormalized = await normalizeSpec(AVG_SOURCE);
if (!avgNormalized.ok) throw new Error("平均の集計の宣言が静的チェックに通らない");
const AVG_APP: NormalizedAppSpec = avgNormalized.app;
const AVG_JSON = avgNormalized.json;

const AVG_ALL_SOURCE = [
  "entities:",
  "  - name: event",
  "    fields:",
  "      name: string",
  "      avgLimit: number",
  "  - name: entry",
  "    fields:",
  "      event:",
  "        type: ref",
  "        to: event",
  "      amount: number",
  "views:",
  "  - name: eventList",
  "    entity: event",
  "  - name: entryList",
  "    entity: entry",
  "actions:",
  "  - name: addEvent",
  "    entity: event",
  "validations:",
  "  - name: allAvgWithinLimit",
  "    entity: event",
  "    expression: allEntryAvg <= avgLimit",
  "computed:",
  "  - name: allEntryAvg",
  "    entity: event",
  "    aggregate:",
  "      avg: entry.amount",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const avgAllNormalized = await normalizeSpec(AVG_ALL_SOURCE);
if (!avgAllNormalized.ok) throw new Error("平均（絞らない）の宣言が静的チェックに通らない");
const AVG_ALL_APP: NormalizedAppSpec = avgAllNormalized.app;
const AVG_ALL_JSON = avgAllNormalized.json;

const TWO_HOP_SOURCE = [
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
  "  - name: editEvent",
  "    entity: event",
  "    kind: update",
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
  "      where:",
  "        event: this",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const twoHopNormalized = await normalizeSpec(TWO_HOP_SOURCE);
if (!twoHopNormalized.ok) throw new Error("2 段で自分へ戻る集計の宣言が静的チェックに通らない");
const TWO_HOP_APP: NormalizedAppSpec = twoHopNormalized.app;
const TWO_HOP_JSON = twoHopNormalized.json;

const UNUSED_AGGREGATE_SOURCE = [
  "entities:",
  "  - name: note",
  "    fields:",
  "      text: string",
  "  - name: summary",
  "    fields:",
  "      noteCount: number",
  "views:",
  "  - name: noteList",
  "    entity: note",
  "  - name: summaryList",
  "    entity: summary",
  "actions:",
  "  - name: addNote",
  "    entity: note",
  "  - name: editNote",
  "    entity: note",
  "    kind: update",
  "validations:",
  "  - name: notEmpty",
  "    entity: note",
  '    expression: text != ""',
  "  - name: summarySane",
  "    entity: summary",
  "    expression: noteCount >= 0",
  "computed:",
  "  - name: noteCount",
  "    entity: note",
  "    aggregate:",
  "      count: note",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const unusedAggregateNormalized = await normalizeSpec(UNUSED_AGGREGATE_SOURCE);
if (!unusedAggregateNormalized.ok) throw new Error("使わない集計の宣言が静的チェックに通らない");
const UNUSED_AGGREGATE_APP: NormalizedAppSpec = unusedAggregateNormalized.app;
const UNUSED_AGGREGATE_JSON = unusedAggregateNormalized.json;

const SELF_COUNT_SOURCE = [
  "entities:",
  "  - name: item",
  "    fields:",
  "      label: string",
  "      limit: number",
  "views:",
  "  - name: itemList",
  "    entity: item",
  "actions:",
  "  - name: addItem",
  "    entity: item",
  "validations:",
  "  - name: countWithinLimit",
  "    entity: item",
  "    expression: itemCount <= limit",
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
].join("\n");

const selfCountNormalized = await normalizeSpec(SELF_COUNT_SOURCE);
if (!selfCountNormalized.ok) throw new Error("自分の件数の集計の宣言が静的チェックに通らない");
const SELF_COUNT_APP: NormalizedAppSpec = selfCountNormalized.app;
const SELF_COUNT_JSON = selfCountNormalized.json;

const SELF_AVG_CREATE_SOURCE = [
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
].join("\n");

const selfAvgCreateNormalized = await normalizeSpec(SELF_AVG_CREATE_SOURCE);
if (!selfAvgCreateNormalized.ok) throw new Error("自分の平均の集計の宣言が静的チェックに通らない");
const SELF_AVG_CREATE_APP: NormalizedAppSpec = selfAvgCreateNormalized.app;
const SELF_AVG_CREATE_JSON = selfAvgCreateNormalized.json;

const SELF_WITHIN_CREATE_SOURCE = [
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
].join("\n");

const selfWithinCreateNormalized = await normalizeSpec(SELF_WITHIN_CREATE_SOURCE);
if (!selfWithinCreateNormalized.ok) throw new Error("期間の条件の集計の宣言が静的チェックに通らない");
const SELF_WITHIN_CREATE_APP: NormalizedAppSpec = selfWithinCreateNormalized.app;
const SELF_WITHIN_CREATE_JSON = selfWithinCreateNormalized.json;

const TWO_HOP_CREATE_SOURCE = [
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
].join("\n");

const twoHopCreateNormalized = await normalizeSpec(TWO_HOP_CREATE_SOURCE);
if (!twoHopCreateNormalized.ok) throw new Error("2 段で自分へ戻る集計の宣言が静的チェックに通らない");
const TWO_HOP_CREATE_APP: NormalizedAppSpec = twoHopCreateNormalized.app;
const TWO_HOP_CREATE_JSON = twoHopCreateNormalized.json;

/** 宣言を R2 に置き、登録（D1）も同じ宣言を指すようにする */
function withAggregateDeclaration(h: Harness, app: NormalizedAppSpec, json: string): void {
  h.registry.registration = {
    sourceSha256: app.sourceSha256,
    schemaVersion: app.schemaVersion,
    sourceKey: `specs/${app.sourceSha256}/app.spec.yaml`,
    normalizedKey: `specs/${app.sourceSha256}/normalized.json`,
    createdAt: "2026-09-20T00:00:00.000Z",
  };
  h.specs.text = json;
}

/** 集計の宣言のハーネス（保存だけを受け持つ DO の代わり） */
function aggregateHarness(app: NormalizedAppSpec, json: string): Harness {
  const h = harness();
  withAggregateDeclaration(h, app, json);
  return h;
}

/** テストの前提になる保存済みの行を DO に置く（見本の採点と同じく、判定は通さない） */
function seedStoredRecord(store: FakeRecordStore, entity: string, id: string, data: RecordData): void {
  store.rows.push({
    entity,
    id,
    data,
    createdAt: "2026-09-19T00:00:00.000Z",
    updatedAt: "2026-09-19T00:00:00.000Z",
    order: store.rows.length + 1,
  });
}

const listCallsOf = (store: FakeRecordStore): readonly string[] =>
  store.calls.filter((call) => call.startsWith("list:"));

async function addEventOf(
  h: Harness,
  input: { readonly name: string; readonly capacity: number; readonly sumLimit: number },
): Promise<string> {
  const result = await createFromAction(h.deps, INSTANCE, "addEvent", input);
  if (!result.ok) throw new Error(`追加できなかった: ${JSON.stringify(result.failure)}`);
  return rowOf(result.body).id;
}

async function addEntryOf(h: Harness, eventId: string, amount: number): Promise<void> {
  const result = await createFromAction(h.deps, INSTANCE, "addEntry", { event: eventId, amount });
  if (!result.ok) throw new Error(`追加できなかった: ${JSON.stringify(result.failure)}`);
}

describe("集計を使う入力の検査（Issue #1065）", () => {
  it("件数の集計を使う検査（追加）: 条件を満たす追加は保存され、満たさない追加は断られる", async () => {
    const h = aggregateHarness(COUNT_SUM_APP, COUNT_SUM_JSON);
    const accepted = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 0,
      sumLimit: 0,
    });
    // 追加ではまだ ID が無い——自分を指す行は 0 件（null ではない）ので 0 <= 0 が成り立つ
    expect(accepted.ok).toBe(true);
    expect(h.records.rows).toHaveLength(1);

    const rejected = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: -1,
      sumLimit: 0,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.error).toBe("INPUT_REJECTED");
    expect(rejected.failure.validations).toEqual(["countWithinCapacity"]);
    expect(h.records.rows).toHaveLength(1);
  });

  it("件数の集計を使う検査（全項目の置換）: 自分の行の ID で数え、条件を満たす書き換えは保存され、満たさない書き換えは断られる", async () => {
    const h = aggregateHarness(COUNT_SUM_APP, COUNT_SUM_JSON);
    const eventId = await addEventOf(h, { name: "大会", capacity: 5, sumLimit: 100 });
    await addEntryOf(h, eventId, 10);

    const rejected = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会",
      capacity: 0,
      sumLimit: 100,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["countWithinCapacity"]);
    expect(h.records.rows.find((row) => row.id === eventId)?.data["capacity"]).toBe(5);

    const accepted = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会（変更）",
      capacity: 1,
      sumLimit: 100,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === eventId)?.data["capacity"]).toBe(1);
  });

  it("合計の集計を使う検査（追加・書き換え）: 条件を満たす保存は受理され、満たさない保存は断られる", async () => {
    const h = aggregateHarness(COUNT_SUM_APP, COUNT_SUM_JSON);
    const rejectedCreate = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 5,
      sumLimit: -1,
    });
    expect(rejectedCreate.ok).toBe(false);
    if (rejectedCreate.ok) return;
    expect(rejectedCreate.failure.validations).toEqual(["sumWithinLimit"]);

    const created = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 5,
      sumLimit: 0,
    });
    expect(created.ok).toBe(true);
    const eventId = created.ok ? rowOf(created.body).id : "";
    await addEntryOf(h, eventId, 10);

    const rejected = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会",
      capacity: 5,
      sumLimit: 9,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["sumWithinLimit"]);

    const accepted = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会",
      capacity: 5,
      sumLimit: 10,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === eventId)?.data["sumLimit"]).toBe(10);
  });

  it("set による書き換えでも集計の検査が効く（条件を満たせば保存され、満たさなければ断られる）", async () => {
    const h = aggregateHarness(COUNT_SUM_APP, COUNT_SUM_JSON);
    const eventId = await addEventOf(h, { name: "大会", capacity: 0, sumLimit: 100 });
    await addEntryOf(h, eventId, 10);

    const rejected = await createFromAction(h.deps, INSTANCE, "closeEvent", { id: eventId });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["countWithinCapacity"]);
    expect(h.records.rows.find((row) => row.id === eventId)?.data["capacity"]).toBe(0);

    const accepted = await createFromAction(h.deps, INSTANCE, "setCapacityFive", { id: eventId });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === eventId)?.data["capacity"]).toBe(5);
  });

  it("平均の集計を使う検査（書き換え）: 条件を満たす書き換えは保存され、満たさない書き換えは断られる", async () => {
    const h = aggregateHarness(AVG_APP, AVG_JSON);
    seedStoredRecord(h.records, "event", "event-seed", { name: "大会", avgLimit: 20 });
    seedStoredRecord(h.records, "entry", "entry-1", { event: "event-seed", amount: 10 });
    seedStoredRecord(h.records, "entry", "entry-2", { event: "event-seed", amount: 20 });

    const rejected = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: "event-seed",
      name: "大会",
      avgLimit: 14,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["avgWithinLimit"]);
    expect(h.records.rows.find((row) => row.id === "event-seed")?.data["avgLimit"]).toBe(20);

    const accepted = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: "event-seed",
      name: "大会",
      avgLimit: 15,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === "event-seed")?.data["avgLimit"]).toBe(15);
  });

  it("平均の集計を使う検査（追加）: 元の行があれば条件を満たす追加は保存され、満たさない追加は断られる", async () => {
    const h = aggregateHarness(AVG_ALL_APP, AVG_ALL_JSON);
    seedStoredRecord(h.records, "entry", "entry-1", { event: "event-seed", amount: 10 });
    seedStoredRecord(h.records, "entry", "entry-2", { event: "event-seed", amount: 20 });

    const rejected = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      avgLimit: 14,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["allAvgWithinLimit"]);

    const accepted = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      avgLimit: 15,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.filter((row) => row.entity === "event")).toHaveLength(1);
  });

  it("書き換えでは、自分の行を保存されている古い値ではなく、これから書く値で数える（全項目の置換）", async () => {
    const h = aggregateHarness(SELF_AGGREGATE_APP, SELF_AGGREGATE_JSON);
    const created = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "品物",
      weight: 5,
      limit: 10,
    });
    expect(created.ok).toBe(true);
    const itemId = created.ok ? rowOf(created.body).id : "";

    // 新しい値 12 で数えると 12 <= 10 が偽。古い値 5 のままなら通ってしまう
    const rejected = await createFromAction(h.deps, INSTANCE, "editItem", {
      id: itemId,
      label: "品物",
      weight: 12,
      limit: 10,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["totalWeightWithinLimit"]);
    expect(h.records.rows.find((row) => row.id === itemId)?.data["weight"]).toBe(5);

    const accepted = await createFromAction(h.deps, INSTANCE, "editItem", {
      id: itemId,
      label: "品物",
      weight: 8,
      limit: 10,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === itemId)?.data["weight"]).toBe(8);
  });

  it("書き換えでは、自分の行を保存されている古い値ではなく、これから書く値で数える（set）", async () => {
    const h = aggregateHarness(SELF_AGGREGATE_APP, SELF_AGGREGATE_JSON);
    const created = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "品物",
      weight: 5,
      limit: 10,
    });
    expect(created.ok).toBe(true);
    const itemId = created.ok ? rowOf(created.body).id : "";

    const rejected = await createFromAction(h.deps, INSTANCE, "setWeightTwelve", { id: itemId });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["totalWeightWithinLimit"]);
    expect(h.records.rows.find((row) => row.id === itemId)?.data["weight"]).toBe(5);

    const accepted = await createFromAction(h.deps, INSTANCE, "setWeightEight", { id: itemId });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === itemId)?.data["weight"]).toBe(8);
  });

  it("2 段で自分へ戻る集計でも、自分の行を新しい値で数える（始まりの entity が抜けない）", async () => {
    const h = aggregateHarness(TWO_HOP_APP, TWO_HOP_JSON);
    const created = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 3,
      limit: 5,
    });
    expect(created.ok).toBe(true);
    const eventId = created.ok ? rowOf(created.body).id : "";
    const entry = await createFromAction(h.deps, INSTANCE, "addEntry", {
      event: eventId,
      weight: 1,
    });
    expect(entry.ok).toBe(true);

    // 自分の行を新しい capacity 4 で数えると 4 <= 5 で通る（自分の行が抜けると null で落ちる）
    const accepted = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会",
      capacity: 4,
      limit: 5,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows.find((row) => row.id === eventId)?.data["capacity"]).toBe(4);

    // 古い値 4 のままなら通ってしまう。新しい値 6 で数えると 6 <= 5 が偽
    const rejected = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会",
      capacity: 6,
      limit: 5,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["propagatedWithinLimit"]);
    expect(h.records.rows.find((row) => row.id === eventId)?.data["capacity"]).toBe(4);
  });

  it("集計を使わない宣言では、保存のときの一覧の読み出しの回数が増えない（create・update）", async () => {
    const board = harness();
    withBoardDeclaration(board);
    board.records.calls.length = 0;
    const taskId = await addTask(board, "宿の予約");
    expect(listCallsOf(board.records)).toEqual([]);

    board.records.calls.length = 0;
    const updated = await createFromAction(board.deps, INSTANCE, "editTask", {
      id: taskId,
      title: "宿の予約（変更）",
      estimate: 2,
      status: "todo",
    });
    expect(updated.ok).toBe(true);
    expect(listCallsOf(board.records)).toEqual([]);
  });

  it("検査が集計に届かない宣言（集計の計算はあるが検査は使わない）でも、保存のときの一覧を読まない", async () => {
    const h = aggregateHarness(UNUSED_AGGREGATE_APP, UNUSED_AGGREGATE_JSON);
    h.records.calls.length = 0;
    const created = await createFromAction(h.deps, INSTANCE, "addNote", { text: "メモ" });
    expect(created.ok).toBe(true);
    expect(listCallsOf(h.records)).toEqual([]);
    const noteId = created.ok ? rowOf(created.body).id : "";

    h.records.calls.length = 0;
    const updated = await createFromAction(h.deps, INSTANCE, "editNote", {
      id: noteId,
      text: "メモ（変更）",
    });
    expect(updated.ok).toBe(true);
    expect(listCallsOf(h.records)).toEqual([]);
  });

  it("別の entity の検査の式がこの entity の集計と同じ名前でも、この entity の保存で一覧を読まない", async () => {
    const h = aggregateHarness(UNUSED_AGGREGATE_APP, UNUSED_AGGREGATE_JSON);
    h.records.calls.length = 0;
    const created = await createFromAction(h.deps, INSTANCE, "addNote", { text: "メモ" });
    expect(created.ok).toBe(true);
    // summary の検査 `noteCount >= 0` の noteCount は summary の項目である。
    // note を保存するときに summary の検査まで辿り、note の集計 noteCount の一覧を読まない
    expect(listCallsOf(h.records)).toEqual([]);
  });

  it("型の検査で断るときは、集計元の一覧を読まない（create・update）", async () => {
    const h = aggregateHarness(COUNT_SUM_APP, COUNT_SUM_JSON);
    h.records.calls.length = 0;
    const rejectedCreate = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: "bad",
      sumLimit: 100,
    });
    expect(rejectedCreate.ok).toBe(false);
    if (!rejectedCreate.ok) {
      expect(rejectedCreate.failure.error).toBe("INPUT_REJECTED");
      expect(rejectedCreate.failure.fields).toEqual(["capacity"]);
      expect(rejectedCreate.failure.validations).toEqual([]);
    }
    expect(listCallsOf(h.records)).toEqual([]);

    const created = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 5,
      sumLimit: 100,
    });
    expect(created.ok).toBe(true);
    const eventId = created.ok ? rowOf(created.body).id : "";

    h.records.calls.length = 0;
    const rejectedUpdate = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会",
      capacity: "bad",
      sumLimit: 100,
    });
    expect(rejectedUpdate.ok).toBe(false);
    if (!rejectedUpdate.ok) {
      expect(rejectedUpdate.failure.error).toBe("INPUT_REJECTED");
      expect(rejectedUpdate.failure.fields).toEqual(["capacity"]);
      expect(rejectedUpdate.failure.validations).toEqual([]);
    }
    expect(listCallsOf(h.records)).toEqual([]);
  });

  it("追加では、同じ entity の集計がこれから足す行を含む（保存した後の姿で判定する）", async () => {
    const h = aggregateHarness(SELF_AGGREGATE_APP, SELF_AGGREGATE_JSON);
    // 新しい行を足して数えると 12 <= 10 が偽。足さなければ 0 <= 10 で通ってしまう
    const rejected = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "品物",
      weight: 12,
      limit: 10,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["totalWeightWithinLimit"]);
    expect(h.records.rows).toHaveLength(0);

    const accepted = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "品物",
      weight: 8,
      limit: 10,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows).toHaveLength(1);
  });

  it("集計を使う検査では、保存 1 回あたり、検査と応答で集計元を読む", async () => {
    const h = aggregateHarness(COUNT_SUM_APP, COUNT_SUM_JSON);
    h.records.calls.length = 0;
    const created = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 5,
      sumLimit: 100,
    });
    expect(created.ok).toBe(true);
    expect(listCallsOf(h.records)).toEqual(["list:entry", "list:entry"]);
    const eventId = created.ok ? rowOf(created.body).id : "";

    h.records.calls.length = 0;
    const updated = await createFromAction(h.deps, INSTANCE, "editEvent", {
      id: eventId,
      name: "大会",
      capacity: 5,
      sumLimit: 100,
    });
    expect(updated.ok).toBe(true);
    expect(listCallsOf(h.records)).toEqual(["list:entry", "list:entry"]);
  });
});

// ── 追加でこれから足す行を数える（#1065 の足りない試験。Issue #1073） ──────────
//
// 保存（追加）の検査では、これから足す行を集計の元に足した姿で数える。
// `count`・`avg`・期間の条件（`within`）・2 段で自分へ戻る集計の 4 つの形を、保存の口から確かめる。

describe("追加でこれから足す行を数える検査（Issue #1073）", () => {
  it("count: 自分の entity の件数を数える検査は、追加で新しい行を数える", async () => {
    const h = aggregateHarness(SELF_COUNT_APP, SELF_COUNT_JSON);
    // 新しい行を足して数えると 1 <= 0 が偽。足さなければ 0 <= 0 で通ってしまう
    const rejected = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "品物",
      limit: 0,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["countWithinLimit"]);
    expect(h.records.rows).toHaveLength(0);

    const accepted = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "品物",
      limit: 1,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows).toHaveLength(1);
  });

  it("avg: 自分の entity の平均をとる検査は、追加で新しい行を平均に含める", async () => {
    const h = aggregateHarness(SELF_AVG_CREATE_APP, SELF_AVG_CREATE_JSON);
    seedStoredRecord(h.records, "item", "item-1", { label: "既存 1", weight: 10, avgLimit: 16 });
    seedStoredRecord(h.records, "item", "item-2", { label: "既存 2", weight: 20, avgLimit: 16 });

    // 既存 2 行だけなら平均 15 <= 16 で通る。新しい行 (40) を足すと平均 70/3 > 16 で断る
    const rejected = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "新",
      weight: 40,
      avgLimit: 16,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["avgWeightWithinLimit"]);
    expect(h.records.rows).toHaveLength(2);

    const accepted = await createFromAction(h.deps, INSTANCE, "addItem", {
      label: "新",
      weight: 17,
      avgLimit: 16,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows).toHaveLength(3);
  });

  it("期間の条件（within: this_month）: 追加で今月の新しい行を今月の合計に含める", async () => {
    const h = aggregateHarness(SELF_WITHIN_CREATE_APP, SELF_WITHIN_CREATE_JSON);
    seedStoredRecord(h.records, "expense", "expense-old", {
      label: "先月",
      paidOn: "2026-08-31",
      amount: 100,
      monthlyLimit: 10,
    });
    seedStoredRecord(h.records, "expense", "expense-cur", {
      label: "今月",
      paidOn: "2026-09-10",
      amount: 5,
      monthlyLimit: 10,
    });

    // 今月分だけなら 5 <= 10 で通る。今月の新しい行 (7) を足すと 12 > 10 で断る
    // （先月の 100 は within: this_month に入らない）
    const rejected = await createFromAction(h.deps, INSTANCE, "addExpense", {
      label: "新",
      paidOn: "2026-09-12",
      amount: 7,
      monthlyLimit: 10,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["thisMonthTotalWithinLimit"]);
    expect(h.records.rows).toHaveLength(2);

    const accepted = await createFromAction(h.deps, INSTANCE, "addExpense", {
      label: "新",
      paidOn: "2026-09-12",
      amount: 2,
      monthlyLimit: 10,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows).toHaveLength(3);
  });

  it("2 段で自分へ戻る集計: 追加で新しい行を 2 段先の合計に含める", async () => {
    const h = aggregateHarness(TWO_HOP_CREATE_APP, TWO_HOP_CREATE_JSON);
    seedStoredRecord(h.records, "entry", "entry-1", { event: "event-seed", weight: 1 });
    seedStoredRecord(h.records, "entry", "entry-2", { event: "event-seed", weight: 1 });

    // 新しい event (capacity 3) を足すと、各 entry が見る合計は 3、その合計は 6 > 5 で断る。
    // 足さなければ event は 0 件で、各 entry が見る合計は 0、0 <= 5 で通ってしまう
    const rejected = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 3,
      limit: 5,
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.failure.validations).toEqual(["propagatedWithinLimit"]);
    expect(h.records.rows).toHaveLength(2);

    const accepted = await createFromAction(h.deps, INSTANCE, "addEvent", {
      name: "大会",
      capacity: 2,
      limit: 5,
    });
    expect(accepted.ok).toBe(true);
    expect(h.records.rows).toHaveLength(3);
  });
});
