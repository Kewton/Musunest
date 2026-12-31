// 入力の検査（Issue #102）の unit テスト。
//
// **見本「支出の記録」の宣言をそのまま使う**（手で書いた写しを使わない）。入力の検査は宣言の
// 項目の型だけを見るので、宣言を写すと、宣言が変わったときにテストだけが古い意味で緑になる。
//
// 確かめるのは、意味の文書（docs/semantics.md「validation」「action」）と Q18-2 の決めごとである。
//   1. 型の検査：項目の過不足と型。通らない項目を**すべて**返し、そのとき検査の式は評価しない
//   2. 計算：型の検査を通った入力で computed を出す
//   3. 検査の式：宣言の順にすべて評価し、真にならなかった名前を宣言の順に返す
// 併せて、数の型が**有限の数だけ**を受け取ること、list が空と重複と非文字列を拒否することを見る。
import { describe, expect, it } from "vitest";
import { APPSPEC_SCHEMA_VERSION } from "@musunest/appspec-schema";
import type { Entity, NormalizedAppSpec } from "@musunest/appspec-schema";
import { sampleSpecFile } from "@musunest/appspec-schema/files";
import { checkSpec, fixedClock } from "@musunest/spec-engine";
import { checkInput, checkInputTypes, validationAggregateSourceEntities } from "./input.js";

interface NodeFs {
  readFileSync(path: URL, encoding: "utf8"): string;
}
const importUntyped = (specifier: string) => import(/* @vite-ignore */ specifier);
const fs = (await importUntyped("node:fs")) as NodeFs;

/** 見本の宣言を、静的チェックを通した「正規化した JSON」の形にする（Issue #98） */
function sampleApp(): NormalizedAppSpec {
  const checked = checkSpec(fs.readFileSync(sampleSpecFile("expense-log"), "utf8"));
  if (!checked.ok) throw new Error("見本が静的チェックに通らない");
  return { schemaVersion: APPSPEC_SCHEMA_VERSION, sourceSha256: "a".repeat(64), spec: checked.spec };
}

const APP = sampleApp();
const CLOCK = fixedClock("2026-09-16T12:00:00+09:00");

function entityOf(name: string): Entity {
  const entity = APP.spec.entities.find((candidate) => candidate.name === name);
  if (entity === undefined) throw new Error(`entity ${name} が無い`);
  return entity;
}

const EXPENSE = entityOf("expense");

/** 通る入力（シナリオの 1 手目）。検査の対象を差し替えるときの土台にする */
const VALID: Readonly<Record<string, unknown>> = {
  description: "夕食",
  amount: 6600,
  discount: 600,
  payer: "A",
  participants: ["A", "B", "C"],
};

/** 断られた入力の、通らなかった項目の名前（通った場合は空） */
const fieldsOf = (input: Readonly<Record<string, unknown>>): readonly string[] => {
  const result = checkInputTypes(EXPENSE, input);
  return result.ok ? [] : result.fields;
};

/** 1 つの項目を除いた入力（項目を落としたことをテストの意図として残す） */
const without = (name: string): Record<string, unknown> => {
  const input: Record<string, unknown> = { ...VALID };
  delete input[name];
  return input;
};

describe("項目の過不足と型（checkInputTypes）", () => {
  it("宣言した項目をちょうど全部持つ入力は通る。保存する値は宣言の順に並ぶ", () => {
    const result = checkInputTypes(EXPENSE, VALID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.data)).toEqual([
      "description",
      "amount",
      "discount",
      "payer",
      "participants",
    ]);
    expect(result.data).toEqual(VALID);
  });

  it("足りない項目を返す（M1.1 の項目はすべて必須）", () => {
    expect(fieldsOf(without("discount"))).toEqual(["discount"]);
    expect(fieldsOf(without("participants"))).toEqual(["participants"]);
  });

  it("知らない項目を入力に含めたら断る", () => {
    expect(fieldsOf({ ...VALID, memo: "駅前" })).toEqual(["memo"]);
  });

  it("計算の値を入力に含めたら断る（未知の項目として扱う）", () => {
    expect(fieldsOf({ ...VALID, shareAmount: 3000 })).toEqual(["shareAmount"]);
  });

  it("店頭が付ける値を入力に含めたら断る（未知の項目として扱う）", () => {
    expect(fieldsOf({ ...VALID, createdAt: "2026-09-16T12:00:00+09:00" })).toEqual(["createdAt"]);
    expect(fieldsOf({ ...VALID, id: "expense-1" })).toEqual(["id"]);
  });

  it("型の違う項目が 2 つなら、2 つとも返す（宣言の順）", () => {
    expect(fieldsOf({ ...VALID, amount: "x", participants: [] })).toEqual([
      "amount",
      "participants",
    ]);
  });

  it("足りない項目と型の違う項目が混ざっても、返す順は宣言の順である", () => {
    expect(fieldsOf({ ...without("payer"), amount: "x" })).toEqual(["amount", "payer"]);
  });

  it("文字列は空でも受け取る（M1.1 に必須の指定は無い）", () => {
    const result = checkInputTypes(EXPENSE, { ...VALID, description: "" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data["description"]).toBe("");
  });

  it("数は有限の数だけを受け取る（文字列は数へ読み替えない）", () => {
    // JSON.stringify で Infinity が null に化けた値も、数ではないので落ちる
    expect(fieldsOf({ ...VALID, amount: "3000" })).toEqual(["amount"]);
    expect(fieldsOf({ ...VALID, amount: Number.POSITIVE_INFINITY })).toEqual(["amount"]);
    expect(fieldsOf({ ...VALID, amount: Number.NaN })).toEqual(["amount"]);
    expect(fieldsOf({ ...VALID, discount: null })).toEqual(["discount"]);
    expect(checkInputTypes(EXPENSE, { ...VALID, amount: 0 }).ok).toBe(true);
    // 整数に限らない（端数の扱いは M1.2 で決める）
    expect(checkInputTypes(EXPENSE, { ...VALID, amount: 12.5 }).ok).toBe(true);
  });

  it("list は空の並びを拒否する（Q18-2）", () => {
    expect(fieldsOf({ ...VALID, participants: [] })).toEqual(["participants"]);
  });

  it("list は同じ文字列が 2 回ある並びを拒否する", () => {
    expect(fieldsOf({ ...VALID, participants: ["A", "A"] })).toEqual(["participants"]);
  });

  it("list の要素が文字列でなければ拒否する", () => {
    expect(fieldsOf({ ...VALID, participants: ["A", 1] })).toEqual(["participants"]);
    expect(fieldsOf({ ...VALID, participants: [1] })).toEqual(["participants"]);
    expect(fieldsOf({ ...VALID, participants: [null] })).toEqual(["participants"]);
    expect(fieldsOf({ ...VALID, participants: ["A", "B", 3] })).toEqual(["participants"]);
  });

  it("list でなければ拒否する（文字列も含む）", () => {
    expect(fieldsOf({ ...VALID, participants: "A" })).toEqual(["participants"]);
  });

  it("並びの順は入力の順のまま保存する", () => {
    const result = checkInputTypes(EXPENSE, { ...VALID, participants: ["C", "A", "B"] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data["participants"]).toEqual(["C", "A", "B"]);
  });

  it("入力のオブジェクトを書き換えない", () => {
    const input: Record<string, unknown> = { ...VALID };
    const before = JSON.stringify(input);
    checkInputTypes(EXPENSE, input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("型 → 計算 → 検査の順（checkInput）", () => {
  it("型で断ったら、検査の式を評価しない（validations は空）", () => {
    // discount は負（nonNegativeDiscount に反する）が、amount が文字列なので型で断る。
    // 「断った理由は型だけ」であることを、validations が空であることで確かめる
    const decided = checkInput({
      app: APP,
      entity: EXPENSE,
      input: { ...VALID, amount: "0", discount: -1 },
      clock: CLOCK,
    });
    expect(decided).toEqual({ ok: false, fields: ["amount"], validations: [] });
  });

  it("型が通れば、通らない検査の名前を宣言の順にすべて返す", () => {
    const decided = checkInput({
      app: APP,
      entity: EXPENSE,
      input: { ...VALID, amount: 0, discount: -100 },
      clock: CLOCK,
    });
    expect(decided).toEqual({
      ok: false,
      fields: [],
      validations: ["positiveAmount", "nonNegativeDiscount"],
    });
  });

  it("検査が 1 つだけ通らないときは、その名前だけを返す（宣言の順）", () => {
    const decided = checkInput({
      app: APP,
      entity: EXPENSE,
      input: { ...VALID, amount: 1000, discount: -1 },
      clock: CLOCK,
    });
    expect(decided).toEqual({ ok: false, fields: [], validations: ["nonNegativeDiscount"] });
  });

  it("通った入力には、計算の値を付けて返す（保存はしない）", () => {
    const decided = checkInput({ app: APP, entity: EXPENSE, input: VALID, clock: CLOCK });
    expect(decided.ok).toBe(true);
    if (!decided.ok) return;
    expect(decided.computed).toEqual({ paidAmount: 6000, headcount: 3, shareAmount: 2000 });
    // 保存する値に計算の名前は入らない
    expect(Object.keys(decided.data)).not.toContain("paidAmount");
  });

  it("割引が金額を超えても保存し、払った額は 0 にする（計算は保存の可否を決めない）", () => {
    const decided = checkInput({
      app: APP,
      entity: EXPENSE,
      input: { ...VALID, description: "コーヒー", amount: 400, discount: 500, participants: ["C"] },
      clock: CLOCK,
    });
    expect(decided.ok).toBe(true);
    if (decided.ok) {
      expect(decided.computed).toEqual({ paidAmount: 0, headcount: 1, shareAmount: 0 });
    }
  });

  it("計算の値は時計に依らない（M1.1 の式は日付を読まない。Q17）", () => {
    const other = checkInput({
      app: APP,
      entity: EXPENSE,
      input: VALID,
      clock: fixedClock("1999-01-01T00:00:00Z"),
    });
    const base = checkInput({ app: APP, entity: EXPENSE, input: VALID, clock: CLOCK });
    expect(other).toEqual(base);
  });
});

// ── 参照（ref）と参照 list（M1.2。Issue #106） ──────────────────────
//
// 型の検査が見るのは「空でない文字列（ID）の並びか」までである。**その ID が実在するかは
// references.ts が見る**（二段構え）。ここでは、空・重複・非文字列を型の検査で断ることを確かめる。

/** 見本 warikan の宣言（参照と参照 list を持つ） */
function warikanApp(): NormalizedAppSpec {
  const checked = checkSpec(fs.readFileSync(sampleSpecFile("warikan"), "utf8"));
  if (!checked.ok) throw new Error("warikan が静的チェックに通らない");
  return { schemaVersion: APPSPEC_SCHEMA_VERSION, sourceSha256: "b".repeat(64), spec: checked.spec };
}

const WARIKAN_EXPENSE_ENTITY = warikanApp().spec.entities.find((entry) => entry.name === "expense");
if (WARIKAN_EXPENSE_ENTITY === undefined) throw new Error("warikan に expense が無い");
const REF_EXPENSE = WARIKAN_EXPENSE_ENTITY;

const VALID_REF: Readonly<Record<string, unknown>> = {
  description: "夕食",
  amount: 6000,
  payer: "m1",
  participants: ["m1", "m2"],
};

const refFieldsOf = (input: Readonly<Record<string, unknown>>): readonly string[] => {
  const result = checkInputTypes(REF_EXPENSE, input);
  return result.ok ? [] : result.fields;
};

describe("参照（ref）と参照 list（checkInputTypes）", () => {
  it("ID の文字列と、その並びは通る（実在の確認は references.ts が行う）", () => {
    const result = checkInputTypes(REF_EXPENSE, VALID_REF);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual(VALID_REF);
  });

  it("ref が空文字なら断る（空文字は ID にならない）", () => {
    expect(refFieldsOf({ ...VALID_REF, payer: "" })).toEqual(["payer"]);
  });

  it("ref が文字列でなければ断る", () => {
    expect(refFieldsOf({ ...VALID_REF, payer: 1 })).toEqual(["payer"]);
    expect(refFieldsOf({ ...VALID_REF, payer: ["m1"] })).toEqual(["payer"]);
    expect(refFieldsOf({ ...VALID_REF, payer: null })).toEqual(["payer"]);
  });

  it("参照 list は空の並びを受け取る（0 件。Issue #853）", () => {
    const result = checkInputTypes(REF_EXPENSE, { ...VALID_REF, participants: [] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data["participants"]).toEqual([]);
  });

  it("参照 list の項目が欠けていれば断る（空の並びは「0 件」という値である）", () => {
    const missing: Record<string, unknown> = { ...VALID_REF };
    delete missing["participants"];
    expect(refFieldsOf(missing)).toEqual(["participants"]);
  });

  it("参照 list は同じ ID が 2 回ある並びを断る", () => {
    expect(refFieldsOf({ ...VALID_REF, participants: ["m1", "m1"] })).toEqual(["participants"]);
  });

  it("参照 list の要素が文字列でなければ断る", () => {
    expect(refFieldsOf({ ...VALID_REF, participants: ["m1", 1] })).toEqual(["participants"]);
    expect(refFieldsOf({ ...VALID_REF, participants: [null] })).toEqual(["participants"]);
  });

  it("参照 list の順は入力の順のまま保存する", () => {
    const result = checkInputTypes(REF_EXPENSE, { ...VALID_REF, participants: ["m3", "m1"] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data["participants"]).toEqual(["m3", "m1"]);
  });

  it("型で断ったら、参照の検査に進む値を作らない（checkInput は型で止まる）", () => {
    // 重複は型の検査が断る（空の並びは型を通るので、型で止まる例には使えない。Issue #853）
    const decided = checkInput({
      app: warikanApp(),
      entity: REF_EXPENSE,
      input: { ...VALID_REF, participants: ["m1", "m1"] },
      clock: CLOCK,
    });
    expect(decided).toEqual({ ok: false, fields: ["participants"], validations: [] });
  });
});

// ── 選択肢（enum）と既定値（default）（M1.3。Issue #154） ──────────────
//
// **宣言に無い値を断るのは data-api だけである**（画面が選択肢を絞るのは守りではない。
// `CLAUDE.md` の不変条件）。既定値は**保存の時点で**入る——画面が項目を送ってこなくても入る
// （docs/semantics.md「enum」「default」）。
//
// 見本 `samples/task-board/` は #159 が置く。ここでは、その見本と同じ形の最小の宣言を組み立てる
// （選択肢の項目 status には既定値があり、既定値の無い項目 memo を 1 つ持つ）。

const TASK_SOURCE = [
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
  "      memo: string",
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

function taskApp(): NormalizedAppSpec {
  const checked = checkSpec(TASK_SOURCE);
  if (!checked.ok) throw new Error("選択肢の宣言が静的チェックに通らない");
  return { schemaVersion: APPSPEC_SCHEMA_VERSION, sourceSha256: "c".repeat(64), spec: checked.spec };
}

const TASK_ENTITY = taskApp().spec.entities.find((entry) => entry.name === "task");
if (TASK_ENTITY === undefined) throw new Error("選択肢の宣言に task が無い");

/** 通る入力の土台（status は省略できる。既定値があるためである） */
const TASK_VALID: Readonly<Record<string, unknown>> = { title: "宿の予約", memo: "" };

describe("選択肢（enum）と既定値（default）（checkInputTypes・M1.3）", () => {
  const taskFieldsOf = (input: Readonly<Record<string, unknown>>): readonly string[] => {
    const result = checkInputTypes(TASK_ENTITY, input);
    return result.ok ? [] : result.fields;
  };

  it("options のキーは通る。保存されるのは表示名ではなくキーである（受入条件）", () => {
    const result = checkInputTypes(TASK_ENTITY, { ...TASK_VALID, status: "doing" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual({ title: "宿の予約", status: "doing", memo: "" });
  });

  it("options に無い値は断る（data-api が唯一の権限強制点である。受入条件）", () => {
    expect(taskFieldsOf({ ...TASK_VALID, status: "archived" })).toEqual(["status"]);
    // 表示名は保存される値ではない（見せる言葉と、保存する値を混同しない）
    expect(taskFieldsOf({ ...TASK_VALID, status: "未着手" })).toEqual(["status"]);
    expect(taskFieldsOf({ ...TASK_VALID, status: "" })).toEqual(["status"]);
    expect(taskFieldsOf({ ...TASK_VALID, status: 1 })).toEqual(["status"]);
    expect(taskFieldsOf({ ...TASK_VALID, status: ["todo"] })).toEqual(["status"]);
    expect(taskFieldsOf({ ...TASK_VALID, status: null })).toEqual(["status"]);
  });

  it("未入力なら既定値が入る（画面が送ってこなくても入る。受入条件）", () => {
    const result = checkInputTypes(TASK_ENTITY, TASK_VALID);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data["status"]).toBe("todo");
  });

  it("既定値の無い項目は未入力のままである（M1.1 のとおり断る。受入条件）", () => {
    const result = checkInputTypes(TASK_ENTITY, { title: "宿の予約", status: "todo" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fields).toEqual(["memo"]);
  });

  it("送られた値がキーでなければ、既定値に読み替えない（黙って別の値にしない）", () => {
    // status は「送られている」ので、既定値 todo に読み替えずに断る
    const result = checkInputTypes(TASK_ENTITY, { ...TASK_VALID, status: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fields).toEqual(["status"]);
  });

  it("入力のオブジェクトを書き換えない（既定値を入れても）", () => {
    const input: Record<string, unknown> = { title: "宿の予約", memo: "" };
    const before = JSON.stringify(input);
    checkInputTypes(TASK_ENTITY, input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("checkInput は、キーでない値なら型の検査で止まる（検査の式を評価しない）", () => {
    const decided = checkInput({
      app: taskApp(),
      entity: TASK_ENTITY,
      input: { ...TASK_VALID, status: "archived" },
      clock: CLOCK,
    });
    expect(decided).toEqual({ ok: false, fields: ["status"], validations: [] });
  });

  it("checkInput は、未入力の選択肢に既定値を入れて通す", () => {
    const decided = checkInput({
      app: taskApp(),
      entity: TASK_ENTITY,
      input: TASK_VALID,
      clock: CLOCK,
    });
    expect(decided.ok).toBe(true);
    if (decided.ok) expect(decided.data["status"]).toBe("todo");
  });
});

// ── 日付（date）の型の検査（M1.3。Issue #155） ──────────────────────
//
// **保存する形は `YYYY-MM-DD` の文字列**である。形を断るのは data-api（唯一の権限強制点）だけで、
// 画面の入力欄やブラウザが形を整えることは守りではない。

describe("日付（date）の型の検査", () => {
  const TASK: Entity = { name: "task", fields: { title: "string", due: "date" } };

  /** 断られた項目の名前（通った場合は空） */
  const fieldsOf = (due: unknown): readonly string[] => {
    const result = checkInputTypes(TASK, { title: "宿の予約", due });
    return result.ok ? [] : result.fields;
  };

  it("YYYY-MM-DD の形の文字列は通る（受入条件）", () => {
    expect(fieldsOf("2026-09-15")).toEqual([]);
    expect(fieldsOf("1999-12-31")).toEqual([]);
  });

  it.each([
    ["スラッシュ区切り", "2026/09/15"],
    ["0 を詰めていない", "2026-9-5"],
    ["時刻が付いている", "2026-09-15T00:00:00Z"],
    ["区切りが違う", "20260915"],
    ["空文字（未入力のまま送った）", ""],
    ["数", 20260915],
    ["null", null],
    ["並び", ["2026-09-15"]],
  ] as const)("YYYY-MM-DD でない値（%s）は断る（受入条件）", (_label, due) => {
    expect(fieldsOf(due)).toEqual(["due"]);
  });
});

// ── 集計を使う検査に、集計の元のレコードを渡す（Issue #1065） ──────────────
//
// 検査の式が集計に（間接にも）届くときだけ、集計の元を読んで評価へ渡す。
// 追加ではまだ ID が無いので自分を指す行は 0 件（`null` にしない）。書き換えでは自分の行を
// これから書く値に差し替えて数える。始まりの entity 自身も、集計が自分へ戻るときは要る。

function checkedApp(source: string, shaChar: string): NormalizedAppSpec {
  const checked = checkSpec(source);
  if (!checked.ok) throw new Error(`集計の検査の宣言が静的チェックに通らない: ${JSON.stringify(checked.diagnostics)}`);
  return { schemaVersion: APPSPEC_SCHEMA_VERSION, sourceSha256: shaChar.repeat(64), spec: checked.spec };
}

const EVENT_COUNT_SOURCE = [
  "entities:",
  "  - name: event",
  "    fields:",
  "      name: string",
  "      capacity: number",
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
  "  - name: countZero",
  "    entity: event",
  "    expression: entryCount == 0",
  "computed:",
  "  - name: entryCount",
  "    entity: event",
  "    aggregate:",
  "      count: entry",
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

const EVENT_INDIRECT_SOURCE = [
  "entities:",
  "  - name: event",
  "    fields:",
  "      name: string",
  "      capacity: number",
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
  "  - name: countZero",
  "    entity: event",
  "    expression: doubledCount == 0",
  "computed:",
  "  - name: entryCount",
  "    entity: event",
  "    aggregate:",
  "      count: entry",
  "      where:",
  "        event: this",
  "    type: number",
  "  - name: doubledCount",
  "    entity: event",
  "    expression: entryCount * 2",
  "    type: number",
  "permissions:",
  "  - name: read",
  "    subject: minIdentity",
  "  - name: write",
  "    subject: minIdentity",
  "minIdentity:",
  "  mode: anonymous",
].join("\n");

const SELF_SUM_SOURCE = [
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
].join("\n");

const TWO_HOP_INPUT_SOURCE = [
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

const UNUSED_AGGREGATE_INPUT_SOURCE = [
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

const SELF_AVG_SOURCE = [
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

const SELF_WITHIN_SOURCE = [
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

const EVENT_COUNT_APP = checkedApp(EVENT_COUNT_SOURCE, "d");
const EVENT_INDIRECT_APP = checkedApp(EVENT_INDIRECT_SOURCE, "e");
const SELF_SUM_APP = checkedApp(SELF_SUM_SOURCE, "f");
const TWO_HOP_INPUT_APP = checkedApp(TWO_HOP_INPUT_SOURCE, "0");
const UNUSED_AGGREGATE_INPUT_APP = checkedApp(UNUSED_AGGREGATE_INPUT_SOURCE, "1");
const SELF_COUNT_APP = checkedApp(SELF_COUNT_SOURCE, "2");
const SELF_AVG_APP = checkedApp(SELF_AVG_SOURCE, "3");
const SELF_WITHIN_APP = checkedApp(SELF_WITHIN_SOURCE, "4");
const TWO_HOP_CREATE_APP = checkedApp(TWO_HOP_CREATE_SOURCE, "5");

const entityFrom = (app: NormalizedAppSpec, name: string): Entity => {
  const found = app.spec.entities.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`entity ${name} が無い`);
  return found;
};

describe("集計の元のレコードを渡す検査（Issue #1065）", () => {
  it("検査が集計に直接届くときだけ、集計元の entity を返す", () => {
    expect(validationAggregateSourceEntities(EVENT_COUNT_APP, "event")).toEqual(["entry"]);
    expect(validationAggregateSourceEntities(UNUSED_AGGREGATE_INPUT_APP, "note")).toEqual([]);
  });

  it("別の entity の検査の式の名前が、この entity の集計の名前と重なっても、この entity の集計元に混ぜない", () => {
    // summary の検査 `noteCount >= 0` の noteCount は summary の項目である。
    // note を保存するときに summary の検査まで辿り、note の計算 noteCount（集計）を拾わない
    expect(validationAggregateSourceEntities(UNUSED_AGGREGATE_INPUT_APP, "note")).toEqual([]);
    expect(validationAggregateSourceEntities(UNUSED_AGGREGATE_INPUT_APP, "summary")).toEqual([]);
  });

  it("検査が式の計算をたどって間接的に集計へ届いても、集計元を返す", () => {
    expect(validationAggregateSourceEntities(EVENT_INDIRECT_APP, "event")).toEqual(["entry"]);
  });

  it("自分と同じ entity を数える集計では、始まりの entity 自身も集計元に入れる", () => {
    expect(validationAggregateSourceEntities(SELF_SUM_APP, "item")).toEqual(["item"]);
  });

  it("2 段で自分へ戻る集計では、始まりの entity 自身も集計元に入れる", () => {
    expect(validationAggregateSourceEntities(TWO_HOP_INPUT_APP, "event")).toEqual(["entry", "event"]);
  });

  it("追加（ID がまだ無い）では、自分を指す集計を 0 件として数え、null にしない", () => {
    const event = entityFrom(EVENT_COUNT_APP, "event");
    const base = {
      app: EVENT_COUNT_APP,
      entity: event,
      input: { name: "大会", capacity: 0 },
      clock: CLOCK,
    };
    const accepted = checkInput({ ...base, recordId: null, sources: { entry: [] } });
    expect(accepted.ok).toBe(true);
    // 集計の元を渡さなければ null になり、0 件の 0 とは区別される
    const missing = checkInput({ ...base, recordId: null });
    expect(missing).toEqual({ ok: false, fields: [], validations: ["countZero"] });
    // ID が無いまま（recordId 省略）でも null になる——recordId: null と区別する
    const noId = checkInput({ ...base, sources: { entry: [] } });
    expect(noId).toEqual({ ok: false, fields: [], validations: ["countZero"] });
  });

  it("書き換えでは、自分の行をこれから書く値に差し替えて数える", () => {
    const item = entityFrom(SELF_SUM_APP, "item");
    const sources = {
      item: [{ id: "item-1", data: { label: "品物", weight: 5, limit: 10 } }],
    };
    const base = {
      app: SELF_SUM_APP,
      entity: item,
      sources,
      clock: CLOCK,
    };
    const rejected = checkInput({
      ...base,
      input: { label: "品物", weight: 12, limit: 10 },
      recordId: "item-1",
    });
    expect(rejected).toEqual({ ok: false, fields: [], validations: ["totalWeightWithinLimit"] });

    const accepted = checkInput({
      ...base,
      input: { label: "品物", weight: 8, limit: 10 },
      recordId: "item-1",
    });
    expect(accepted.ok).toBe(true);
  });

  it("自分の行を含む集計では、追加でもこれから足す行を数える（足さないと結果が変わる値）", () => {
    const item = entityFrom(SELF_SUM_APP, "item");
    const base = {
      app: SELF_SUM_APP,
      entity: item,
      clock: CLOCK,
      recordId: null,
      sources: { item: [] },
    };
    // 新しい行を足して数えると 12 <= 10 が偽。足さなければ 0 <= 10 で通ってしまう
    const rejected = checkInput({
      ...base,
      input: { label: "品物", weight: 12, limit: 10 },
    });
    expect(rejected).toEqual({ ok: false, fields: [], validations: ["totalWeightWithinLimit"] });

    const accepted = checkInput({
      ...base,
      input: { label: "品物", weight: 8, limit: 10 },
    });
    expect(accepted.ok).toBe(true);
  });
});

// ── 追加でこれから足す行を数える（#1065 の足りない試験。Issue #1073） ──────────
//
// 追加（ID がまだ無い）の検査では、これから足す行を集計の元に足した姿で数える。
// `count`・`avg`・期間の条件（`within`）・2 段で自分へ戻る集計の 4 つの形で確かめる。

describe("追加でこれから足す行を数える検査（Issue #1073）", () => {
  it("count: 自分の entity の件数を数える検査は、追加で新しい行を数える", () => {
    const item = entityFrom(SELF_COUNT_APP, "item");
    const base = {
      app: SELF_COUNT_APP,
      entity: item,
      clock: CLOCK,
      recordId: null,
      sources: { item: [] },
    };
    // 新しい行を足して数えると 1 <= 0 が偽。足さなければ 0 <= 0 で通ってしまう
    const rejected = checkInput({ ...base, input: { label: "品物", limit: 0 } });
    expect(rejected).toEqual({ ok: false, fields: [], validations: ["countWithinLimit"] });

    const accepted = checkInput({ ...base, input: { label: "品物", limit: 1 } });
    expect(accepted.ok).toBe(true);
  });

  it("avg: 自分の entity の平均をとる検査は、追加で新しい行を平均に含める", () => {
    const item = entityFrom(SELF_AVG_APP, "item");
    const base = {
      app: SELF_AVG_APP,
      entity: item,
      clock: CLOCK,
      recordId: null,
      sources: {
        item: [
          { id: "item-1", data: { label: "既存 1", weight: 10, avgLimit: 16 } },
          { id: "item-2", data: { label: "既存 2", weight: 20, avgLimit: 16 } },
        ],
      },
    };
    // 既存 2 行だけなら平均 15 <= 16 で通る。新しい行 (40) を足すと平均 70/3 > 16 で断る
    const rejected = checkInput({ ...base, input: { label: "新", weight: 40, avgLimit: 16 } });
    expect(rejected).toEqual({ ok: false, fields: [], validations: ["avgWeightWithinLimit"] });

    const accepted = checkInput({ ...base, input: { label: "新", weight: 17, avgLimit: 16 } });
    expect(accepted.ok).toBe(true);
  });

  it("期間の条件（within: this_month）: 追加で今月の新しい行を今月の合計に含める", () => {
    const expense = entityFrom(SELF_WITHIN_APP, "expense");
    const base = {
      app: SELF_WITHIN_APP,
      entity: expense,
      clock: CLOCK,
      recordId: null,
      sources: {
        expense: [
          { id: "expense-old", data: { label: "先月", paidOn: "2026-08-31", amount: 100, monthlyLimit: 10 } },
          { id: "expense-cur", data: { label: "今月", paidOn: "2026-09-10", amount: 5, monthlyLimit: 10 } },
        ],
      },
    };
    // 今月分だけなら 5 <= 10 で通る。今月の新しい行 (7) を足すと 12 > 10 で断る
    // （先月の 100 は within: this_month に入らない）
    const rejected = checkInput({
      ...base,
      input: { label: "新", paidOn: "2026-09-12", amount: 7, monthlyLimit: 10 },
    });
    expect(rejected).toEqual({
      ok: false,
      fields: [],
      validations: ["thisMonthTotalWithinLimit"],
    });

    const accepted = checkInput({
      ...base,
      input: { label: "新", paidOn: "2026-09-12", amount: 2, monthlyLimit: 10 },
    });
    expect(accepted.ok).toBe(true);
  });

  it("2 段で自分へ戻る集計: 追加で新しい行を 2 段先の合計に含める", () => {
    const event = entityFrom(TWO_HOP_CREATE_APP, "event");
    const base = {
      app: TWO_HOP_CREATE_APP,
      entity: event,
      clock: CLOCK,
      recordId: null,
      sources: {
        event: [],
        entry: [
          { id: "entry-1", data: { event: "event-seed", weight: 1 } },
          { id: "entry-2", data: { event: "event-seed", weight: 1 } },
        ],
      },
    };
    // 新しい event (capacity 3) を足すと、各 entry が見る合計は 3、その合計は 6 > 5 で断る。
    // 足さなければ event は 0 件で、各 entry が見る合計は 0、0 <= 5 で通ってしまう
    const rejected = checkInput({
      ...base,
      input: { name: "大会", capacity: 3, limit: 5 },
    });
    expect(rejected).toEqual({
      ok: false,
      fields: [],
      validations: ["propagatedWithinLimit"],
    });

    const accepted = checkInput({
      ...base,
      input: { name: "大会", capacity: 2, limit: 5 },
    });
    expect(accepted.ok).toBe(true);
  });
});
