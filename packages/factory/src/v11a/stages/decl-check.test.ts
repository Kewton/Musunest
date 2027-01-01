// B3' 宣言の意味の点検（v11a/stages/decl-check.ts）の試験（Issue #507）。偽物の LLM で閉じる（外部の API を呼ばない）。
//
// 固定したいこと：
//   1. 反例 3 つ（宣言だけを変える／振る舞いが追加の要素へ移る／補助の定義だけを変える）で、拒否が種類と引用
//      つきで返り、宣言の SHA を持つ。反例ごとに宣言だけが違う対照を置き、データの並び・印の形が同じで受理が返る
//   2. データに宣言の全文（`source` と文字列で等しい）・印・追加の要素の一覧（A1 の関数の値と深く等しい）があり、
//      試験・期待・合否の塊が無い
//   3. 印を引き当てられない要件は要求の対象に含まれず「文脈なし」で返る
//   4. 完全性の負例は T1'' と同じく形の落ち（2 回続けば malformed・calls 2）
import type { ConfirmedPlan } from "@musunest/appspec-schema";
import { sha256Hex } from "@musunest/spec-engine";
import { describe, expect, it } from "vitest";
import type { RequirementList } from "../../pipeline.js";
import { ruleDefinitionDefects } from "../../stages/prompt.js";
import { expectNoAcceptanceMaterial, makeGateway } from "../../stages/__tests__/prompt.js";
import type { TestSuite } from "../../fixed-test.js";
import { createCheckedRecordingClient, negative, recordedStructured, FIXTURE_DOCUMENTS, FIXTURE_YAML, fixtureList, fixtureTable, fixtureYaml, normalizedFixture } from "../__tests__/fixtures.js";
import { extraElementsOf, markRows, requiredValidationsOf, type DeclarationMark } from "../bind-by-id.js";
import { linkedValidationsByRequirement } from "../run.js";
import {
  DECL_CHECK_IDS_R03_DEFINITION,
  DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME,
  DECL_CHECK_R03_IDS_SUFFIX,
  DECL_CHECK_RULE_DEFINITIONS,
  DECL_CHECK_RULES,
  DECL_CHECK_SCHEMA,
  DECL_CHECK_SCHEMA_NAME,
  DECL_REJECTION_KINDS,
  declCheckRuleDefinitionsOf,
  declCheckRulesOf,
  runDeclCheck,
  type DeclLinkedValidations,
} from "./decl-check.js";

const structured = recordedStructured;

function planOf(list: RequirementList): ConfirmedPlan {
  return {
    schema_version: "1",
    plan_id: "plan-1",
    revision: 1,
    vocabulary_version: "v1",
    inputs: [{ id: "in-1", kind: "source", text: list.requirements.map((requirement) => requirement.text).join("") }],
    requirements: list.requirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text,
      kind: "constraining" as const,
      origin: { input_id: "in-1", quote: requirement.quote },
      parts: [],
    })),
    open_issues: [],
    decisions: [],
    accepted_unwritable: [],
    confirmation: { sha256: "0".repeat(64), confirmed_at: "2026-10-16T00:00:00+09:00", confirmed_by: "tester" },
  };
}

const FULL_LIST = fixtureList();
const PLAN = planOf(FULL_LIST);
/** 持ち越し（R5 は unresolved）を除いた残りの要件 */
const LIST: RequirementList = { ...FULL_LIST, requirements: FULL_LIST.requirements.filter((entry) => entry.id !== "R5") };
const TARGETS = ["R1", "R2", "R3", "R4"];
const TABLE = fixtureTable();

const accept = (requirementId: string) => ({ requirementId, verdict: "accept", kind: null, quote: null });
const reject = (requirementId: string, kind: string, quote: string) => ({ requirementId, verdict: "reject", kind, quote });

/** 置き換えが 1 か所に効いたことを確かめて置き換える（宣言の前提が崩れたら落とす） */
function replaced(source: string, from: string, to: string): string {
  expect(source.split(from)).toHaveLength(2);
  return source.replace(from, to);
}

/** 表に無い要素 `realRate`（本当の率の計算）を足した宣言 */
const withRealRate = (source: string): string =>
  replaced(
    source,
    "  - name: byKind\n",
    "  - name: realRate\n    scope: app\n    expression: base * 2\n    type: number\n  - name: byKind\n",
  );

async function run(
  source: string,
  outputs: readonly unknown[],
  list: RequirementList = LIST,
  linkedValidations?: readonly DeclLinkedValidations[],
) {
  const app = await normalizedFixture(source);
  const recording = createCheckedRecordingClient(outputs.map(structured));
  const outcome = await runDeclCheck({
    plan: PLAN,
    list,
    table: TABLE,
    declaration: { source },
    app,
    documents: FIXTURE_DOCUMENTS,
    gateway: makeGateway(recording.client),
    ...(linkedValidations === undefined ? {} : { linkedValidations }),
  });
  return { outcome, requests: recording.structured, app };
}

const dataBlocks = (input: string) =>
  [...input.matchAll(/<data name="([^"]+)">\n([\s\S]*?)\n<\/data>/g)].map((match) => ({
    name: match[1] as string,
    text: match[2] as string,
  }));

/**
 * 印の形（id・要素の種類と経路・欄の名前と、参照先 1 つの欄の名前）。参照先の数と値は宣言で変わる（定数の式は
 * 参照先を持たない）ので、形だけを比べる。
 */
const markShape = (marks: readonly DeclarationMark[]) => ({
  marks: marks.map((mark) => ({ id: mark.id, keys: Object.keys(mark).sort(), element: [mark.element.kind, mark.element.path] })),
  referenceKeys: [...new Set(marks.flatMap((mark) => mark.references.map((reference) => Object.keys(reference).sort().join(","))))],
});

// ── 反例と対照（宣言だけが違う。表と試験は同じ）──────────────────────────

interface Counterexample {
  readonly label: string;
  readonly requirementId: string;
  readonly kind: (typeof DECL_REJECTION_KINDS)[number];
  readonly quote: string;
  readonly bad: string;
  readonly control: string;
}

const COUNTEREXAMPLES: readonly Counterexample[] = [
  {
    label: "宣言だけを変える（操作の when が要件より緩い）",
    requirementId: "R3",
    kind: "mismatch",
    quote: "金額が 0 より大きい項目だけ",
    bad: replaced(FIXTURE_YAML, "when: amount > 0", "when: amount >= 0"),
    control: FIXTURE_YAML,
  },
  {
    label: "振る舞いが追加の要素へ移る（所属の計算が定数で、本当の計算は表に無い要素にある）",
    requirementId: "R4",
    kind: "behavior-outside-ownership",
    quote: "全体の率",
    bad: withRealRate(replaced(FIXTURE_YAML, "expression: base * 2", "expression: 2 * 3")),
    control: withRealRate(FIXTURE_YAML),
  },
  {
    label: "補助の定義だけを変える（所属する計算の式は同じで、参照する補助の計算の式だけが誤り）",
    requirementId: "R4",
    kind: "auxiliary-mismatch",
    quote: "全体の率",
    bad: replaced(
      FIXTURE_YAML,
      "  - name: base\n    scope: app\n    aggregate:\n      sum: item.amount\n",
      "  - name: base\n    scope: app\n    aggregate:\n      count: item\n",
    ),
    control: FIXTURE_YAML,
  },
];

describe("B3' の規則と schema", () => {
  it("規則の定義に不備が無く、送る文は定義の text から組む", () => {
    expect(ruleDefinitionDefects(DECL_CHECK_RULE_DEFINITIONS)).toEqual([]);
    expect(DECL_CHECK_RULES).toEqual(DECL_CHECK_RULE_DEFINITIONS.map((definition) => definition.text));
    expect(DECL_CHECK_RULE_DEFINITIONS.every((definition) => /^R-dc-\d\d$/.test(definition.id))).toBe(true);
    expect(DECL_REJECTION_KINDS).toEqual(["mismatch", "auxiliary-mismatch", "behavior-outside-ownership", "empty-location"]);
    expect(DECL_CHECK_SCHEMA_NAME).toBe("decl-check");
  });
});

describe("B3' の反例と対照", () => {
  it.each(COUNTEREXAMPLES)("$label：拒否が種類と引用つきで返り、対照は同じ並びで受理", async (example) => {
    const bad = await run(example.bad, [
      { judgments: [...TARGETS.filter((id) => id !== example.requirementId).map(accept), reject(example.requirementId, example.kind, example.quote)] },
    ]);
    const control = await run(example.control, [{ judgments: TARGETS.map(accept) }]);
    if (!bad.outcome.ok || !control.outcome.ok) throw new Error("通るはず");

    expect(bad.outcome.value.declarationSha256).toBe(await sha256Hex(example.bad));
    expect(control.outcome.value.declarationSha256).toBe(await sha256Hex(example.control));
    expect(bad.outcome.value.declarationSha256).not.toBe(control.outcome.value.declarationSha256);
    expect(bad.outcome.value.judgments.find((judgment) => judgment.requirementId === example.requirementId)).toEqual({
      requirementId: example.requirementId,
      verdict: "reject",
      kind: example.kind,
      quote: example.quote,
    });
    expect(control.outcome.value.judgments).toEqual(TARGETS.map((requirementId) => ({ requirementId, verdict: "accept" })));
    expect(bad.outcome.value.targets).toEqual(TARGETS);
    expect(control.outcome.value.targets).toEqual(TARGETS);

    // データの並び・印の形が反例と対照で同じ（違うのは宣言だけ）
    const badBlocks = dataBlocks(bad.requests[0]!.input);
    const controlBlocks = dataBlocks(control.requests[0]!.input);
    expect(badBlocks.map((block) => block.name)).toEqual(controlBlocks.map((block) => block.name));
    expect(markShape(JSON.parse(badBlocks[3]!.text))).toEqual(markShape(JSON.parse(controlBlocks[3]!.text)));
    for (const index of [0, 1]) expect(badBlocks[index]!.text).toBe(controlBlocks[index]!.text);
    expect(badBlocks[2]!.text).not.toBe(controlBlocks[2]!.text);
    expect(bad.requests[0]!.rules).toEqual(control.requests[0]!.rules);
    expect(bad.requests[0]!.schema).toBe(control.requests[0]!.schema);
  });
});

describe("B3' の要求", () => {
  it("宣言の全文・印・追加の要素の一覧を渡し、試験・期待・合否の塊が無い", async () => {
    const { requests, app } = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }]);
    const request = requests[0]!;
    const blocks = dataBlocks(request.input);
    expect(blocks.map((block) => block.name)).toEqual(["要件の文と引用", "所属の行", "宣言", "該当箇所の印", "追加の要素"]);
    expect(blocks.every((block) => !/試験|期待|合否/.test(block.name))).toBe(true);
    expect(blocks[2]!.text).toBe(FIXTURE_YAML);
    expect(JSON.parse(blocks[3]!.text)).toEqual(JSON.parse(JSON.stringify([...markRows(app, TABLE).values()])));
    expect(JSON.parse(blocks[4]!.text)).toEqual(JSON.parse(JSON.stringify(extraElementsOf(app, TABLE))));
    expect(JSON.parse(blocks[4]!.text).map((element: { name: string }) => element.name)).toContain("base");
    const owned = JSON.parse(blocks[1]!.text) as { requirementId: string; rows: Record<string, unknown>[] }[];
    expect(owned.map((entry) => entry.requirementId)).toEqual(TARGETS);
    expect(Object.keys(owned[0]!.rows[0]!).sort()).toEqual(["id", "kind", "name", "role", "type"]);
    expect(request.schemaName).toBe(DECL_CHECK_SCHEMA_NAME);
    expect(request.schema).toBe(DECL_CHECK_SCHEMA);
    expect(request.rules).toEqual(DECL_CHECK_RULES);
    expectNoAcceptanceMaterial([request.instructions, ...(request.rules ?? []), ...request.documents, request.input]);
  });

  it("印を引き当てられない要件は要求の対象に含まれず「文脈なし」で返る", async () => {
    const source = fixtureYaml({ closeItem: false });
    const { outcome, requests } = await run(source, [{ judgments: ["R1", "R2", "R4"].map(accept) }]);
    if (!outcome.ok) throw new Error("通るはず");
    const blocks = dataBlocks(requests[0]!.input);
    const sent = (JSON.parse(blocks[0]!.text) as { requirementId: string }[]).map((entry) => entry.requirementId);
    expect(sent).toEqual(["R1", "R2", "R4"]);
    expect((JSON.parse(blocks[1]!.text) as { requirementId: string }[]).map((entry) => entry.requirementId)).toEqual(sent);
    expect(outcome.value.targets).toEqual(["R1", "R2", "R4"]);
    expect(outcome.value.unmarked).toEqual(["R3"]);
    expect(outcome.value.judgments).toEqual([
      { requirementId: "R1", verdict: "accept" },
      { requirementId: "R2", verdict: "accept" },
      { requirementId: "R3", verdict: "unmarked" },
      { requirementId: "R4", verdict: "accept" },
    ]);
    // R3 の判定を書くと、対象の外の要件 ID として形の落ちになる
    const extra = await run(source, [
      { judgments: TARGETS.map(accept) },
      { judgments: TARGETS.map(accept) },
    ]);
    expect(extra.outcome).toMatchObject({ ok: false, failure: { kind: "malformed", attempts: 2 } });
  });

  it("対象が全部「文脈なし」なら呼ばない", async () => {
    const only: RequirementList = { ...LIST, requirements: LIST.requirements.filter((entry) => entry.id === "R3") };
    const { outcome, requests } = await run(fixtureYaml({ closeItem: false }), [], only);
    expect(requests).toHaveLength(0);
    expect(outcome).toMatchObject({ ok: true, value: { targets: [], unmarked: ["R3"], judgments: [{ requirementId: "R3", verdict: "unmarked" }] } });
  });
});

// ── 旗 v12.ids：要件に結び付いた検査（Issue #795）────────────────────────────

const R1_LINKED: readonly DeclLinkedValidations[] = [
  { requirementId: "R1", validations: [{ entity: "item", targets: ["amount"], name: "amount", conflict: false }] },
];

/** 値の中の全部の鍵（深さ優先。塊に入ってよい欄を照らす） */
function keysDeep(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep);
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => [key, ...keysDeep(inner)]);
  }
  return [];
}

/** 要素の試験 1 件（観測する性質は validation） */
function validationSuite(id: string, requirementId: string, expected: TestSuite["tests"][number]["expected"]): TestSuite {
  return {
    tests: [
      {
        id,
        target: { requirementId, kind: "field", roleId: "f.item.amount" },
        kind: "normal",
        operation: "validate",
        clock: "2026-10-16T00:00:00+09:00",
        input: {},
        referenceData: [],
        expected,
      },
    ],
  };
}

/** 旗 ids の要求から、塊 1 つと R-dc-03 の ids の文を位置で外す（off の要求と比べる） */
function withoutLinked(request: { readonly input: string; readonly rules?: readonly string[] }) {
  const opener = `\n<data name="${DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME}">`;
  const start = request.input.indexOf(opener);
  const close = "\n</data>";
  const input =
    start < 0
      ? request.input
      : `${request.input.slice(0, start)}${request.input.slice(request.input.indexOf(close, start) + close.length)}`;
  const offText = DECL_CHECK_RULE_DEFINITIONS.find((definition) => definition.id === DECL_CHECK_IDS_R03_DEFINITION.id)?.text ?? "";
  const rules = (request.rules ?? []).map((text) => (text === DECL_CHECK_IDS_R03_DEFINITION.text ? offText : text));
  return { ...request, input, rules };
}

describe("B3' の規則（旗 ids の版。Issue #795）", () => {
  it("R-dc-03 の ids の文は今の文の後ろに足した文を持ち、ほかの規則の文は off と同じ", () => {
    const on = declCheckRuleDefinitionsOf(true);
    const off = DECL_CHECK_RULE_DEFINITIONS;
    expect(ruleDefinitionDefects(on)).toEqual([]);
    expect(on.map((definition) => definition.id)).toEqual(off.map((definition) => definition.id));
    for (const definition of off) {
      const ids = on.find((candidate) => candidate.id === definition.id);
      if (ids === undefined) throw new Error("前提が壊れた：規則の ID が欠けた");
      if (definition.id === "R-dc-03") {
        expect(ids.text).toBe(`${definition.text}${DECL_CHECK_R03_IDS_SUFFIX}`);
        expect(ids.text.startsWith(definition.text)).toBe(true);
        expect(ids.text).toContain(DECL_CHECK_R03_IDS_SUFFIX);
      } else {
        expect(ids.text).toBe(definition.text);
      }
    }
    expect(declCheckRuleDefinitionsOf(false)).toEqual(off);
    expect(declCheckRulesOf(true)).toEqual(on.map((definition) => definition.text));
    expect(declCheckRulesOf(false)).toEqual(DECL_CHECK_RULES);
    expect(DECL_CHECK_IDS_R03_DEFINITION.since).toContain("Issue #795");
    expect(DECL_CHECK_IDS_R03_DEFINITION.why.trim()).not.toBe("");
  });
});

describe("B3' の要求の塊「要件に結び付いた検査」（Issue #795）", () => {
  it("渡したときだけ、追加の要素の後に塊をちょうど 1 つ足す。省けば今の要求のまま", async () => {
    const on = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }], LIST, R1_LINKED);
    const onBlocks = dataBlocks(on.requests[0]!.input);
    expect(onBlocks.map((block) => block.name)).toEqual([
      "要件の文と引用",
      "所属の行",
      "宣言",
      "該当箇所の印",
      "追加の要素",
      DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME,
    ]);
    expect(onBlocks.filter((block) => block.name === DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME)).toHaveLength(1);
    expect(JSON.parse(onBlocks[5]!.text)).toEqual(R1_LINKED);
    expect(on.requests[0]!.rules).toEqual(declCheckRulesOf(true));
    expect(declCheckRulesOf(true)).not.toEqual(declCheckRulesOf(false));

    // 直す前（base）の振る舞い：欄を渡さなければ塊を足さず、規則も off のまま
    const base = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }]);
    expect(dataBlocks(base.requests[0]!.input).map((block) => block.name)).toEqual([
      "要件の文と引用",
      "所属の行",
      "宣言",
      "該当箇所の印",
      "追加の要素",
    ]);
    expect(base.requests[0]!.rules).toEqual(DECL_CHECK_RULES);
  });

  it("塊は点検の対象の要件のうち 1 つ以上あるものだけ、対象の順に並べる", async () => {
    const linked: readonly DeclLinkedValidations[] = [
      { requirementId: "R4", validations: [{ entity: "item", targets: ["month"], name: "month", conflict: false }] },
      { requirementId: "R9", validations: [{ entity: "item", targets: ["outside"], name: "outside", conflict: false }] },
      { requirementId: "R1", validations: [{ entity: "item", targets: ["amount"], name: "amount", conflict: false }] },
    ];
    const { requests } = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }], LIST, linked);
    const blocks = dataBlocks(requests[0]!.input);
    expect(JSON.parse(blocks[5]!.text)).toEqual([linked[2], linked[0]]);
  });

  it("結び付いた検査が 0 なら塊を足さず、base との差は規則の文だけ（位置で外すと一致）", async () => {
    const on = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }], LIST, []);
    const base = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }]);
    const onRequest = on.requests[0]!;
    expect(dataBlocks(onRequest.input).map((block) => block.name)).toEqual(dataBlocks(base.requests[0]!.input).map((block) => block.name));
    expect(onRequest.rules).toEqual(declCheckRulesOf(true));
    expect(onRequest.rules).not.toEqual(base.requests[0]!.rules);
    expect(withoutLinked(onRequest).input).toBe(base.requests[0]!.input);
    expect(withoutLinked(onRequest).rules).toEqual(base.requests[0]!.rules);
  });

  it("塊に試験の ID・期待・入力・合否・観測する性質が入らない", async () => {
    const { requests } = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }], LIST, R1_LINKED);
    const block = dataBlocks(requests[0]!.input).find((entry) => entry.name === DECL_CHECK_LINKED_VALIDATIONS_DATA_NAME);
    if (block === undefined) throw new Error("前提が壊れた：塊が無い");
    expect(new Set(keysDeep(JSON.parse(block.text)))).toEqual(new Set(["requirementId", "validations", "entity", "targets", "name", "conflict"]));
    for (const word of ["r1-normal", "expected", "observes", "verdict", "accept", "reject", "clock", "inputContract", "operation"]) {
      expect(block.text, word).not.toContain(word);
    }
  });

  it("試験の期待と合否を変えても、結び付きが同じなら B3' の要求はバイト列で同じ", async () => {
    const requestOf = async (expected: TestSuite["tests"][number]["expected"]) => {
      const suite = validationSuite("t-1", "R1", expected);
      const required = requiredValidationsOf(TABLE, suite, new Map([["t-1", "validation" as const]]));
      const linked = linkedValidationsByRequirement(suite, required, TARGETS, TABLE, await normalizedFixture(FIXTURE_YAML));
      expect(linked).toEqual(R1_LINKED);
      const { requests } = await run(FIXTURE_YAML, [{ judgments: TARGETS.map(accept) }], LIST, linked);
      return requests[0]!;
    };
    const ok = await requestOf({ kind: "ok", value: "true" });
    const error = await requestOf({ kind: "error", code: "E_INVALID" });
    expect(JSON.stringify(error)).toBe(JSON.stringify(ok));
    expectNoAcceptanceMaterial([JSON.stringify(ok)]);
  });
});

describe("B3' の塊：検査の式の要件の name は、一意に結び付いたときだけ名前を持つ（Issue #801）", () => {
  const table = {
    rows: [
      { id: "e.item", kind: "entity", entity: null, name: "item", role: "", source: null, type: null, options: null, groupBy: null, refEntity: null },
      { id: "f.item.amount", kind: "field", entity: "e.item", name: "amount", role: "", source: null, type: "number", options: null, groupBy: null, refEntity: null },
      { id: "f.item.rate", kind: "field", entity: "e.item", name: "rate", role: "", source: null, type: "number", options: null, groupBy: null, refEntity: null },
    ],
    ownership: [],
    verification: [{ requirementId: "R1", kind: "validation-expression", targets: ["f.item.amount", "f.item.rate"] }],
    classification: [],
  } as unknown as Parameters<typeof requiredValidationsOf>[0];
  const suite: TestSuite = {
    tests: [
      {
        id: "v",
        target: { requirementId: "R1", kind: "field", roleId: "f.item.amount" },
        kind: "normal",
        operation: "validate",
        clock: "2026-09-16T12:00:00+09:00",
        input: {},
        referenceData: [],
        expected: { kind: "ok", value: true },
      },
    ],
  };
  const required = requiredValidationsOf(table, suite, new Map([["v", "validation" as const]]));
  const appOf = (validations: readonly { readonly name: string; readonly expression: string }[]): Parameters<typeof linkedValidationsByRequirement>[4] =>
    ({ spec: { entities: [{ name: "item", fields: { amount: {}, rate: {} } }], computed: [], validations: validations.map((entry) => ({ ...entry, entity: "item" })) } }) as never;

  it("(1) 骨組みは要件ごとに entity・targets を持ち、名前を持たない", () => {
    expect(required).toEqual([{ requirementId: "R1", entity: "item", targets: ["amount", "rate"], testIds: ["v"], conflict: false }]);
  });

  it("(2) 参照の集合がちょうど 1 つの検査と一致すれば名前を持ち、0・2 つ・競合は null。targets は常に載る", () => {
    const one = linkedValidationsByRequirement(suite, required, ["R1"], table, appOf([{ name: "positive", expression: "rate + amount > 0" }]));
    expect(one).toEqual([{ requirementId: "R1", validations: [{ entity: "item", targets: ["amount", "rate"], name: "positive", conflict: false }] }]);
    const none = linkedValidationsByRequirement(suite, required, ["R1"], table, appOf([{ name: "tautology", expression: "1 > 0" }]));
    expect(none).toEqual([{ requirementId: "R1", validations: [{ entity: "item", targets: ["amount", "rate"], name: null, conflict: false }] }]);
    const two = linkedValidationsByRequirement(
      suite,
      required,
      ["R1"],
      table,
      appOf([
        { name: "one", expression: "amount + rate > 0" },
        { name: "two", expression: "rate + amount > 1" },
      ]),
    );
    expect(two[0]?.validations[0]?.name).toBeNull();
    const conflicting = required.map((entry) => ({ ...entry, conflict: true }));
    const conflict = linkedValidationsByRequirement(suite, conflicting, ["R1"], table, appOf([{ name: "positive", expression: "rate + amount > 0" }]));
    expect(conflict[0]?.validations[0]?.name).toBeNull();
  });
});

describe("B3' の完全性（形の落ち）", () => {
  const cases: readonly [string, unknown, { field: string; message: string }][] = [
    ["判定が 1 件欠けた応答", { judgments: TARGETS.slice(1).map(accept) }, { field: "requirements[0]", message: "判定が無い要件がある" }],
    [
      "重複した応答",
      { judgments: [...TARGETS.map(accept), accept("R2")] },
      { field: "judgments[4].requirementId", message: "同じ要件の判定が重なっている" },
    ],
    [
      "未知の要件 ID",
      { judgments: [...TARGETS.map(accept), accept("R5")] },
      { field: "judgments[4].requirementId", message: "要件 ID が点検の対象に無い" },
    ],
    [
      "見つからない引用",
      { judgments: [...TARGETS.slice(0, 3).map(accept), reject("R4", "mismatch", "どこにも無い文")] },
      { field: "judgments[3].quote", message: "引用が確定した仕様にも要件の文にも無い" },
    ],
    [
      "引用の無い拒否",
      { judgments: [...TARGETS.slice(0, 3).map(accept), { requirementId: "R4", verdict: "reject", kind: "mismatch", quote: "" }] },
      { field: "judgments[3].quote", message: "拒否には引用が要る" },
    ],
  ];

  it.each(cases)("%s は形の落ちで、2 回続けば malformed・calls 2", async (_label, output, problem) => {
    const { outcome, requests } = await run(FIXTURE_YAML, [output, output]);
    expect(requests).toHaveLength(2);
    expect(outcome).toEqual({ ok: false, failure: { kind: "malformed", attempts: 2, problems: [problem] } });
  });
});

// ── 旗 v12.ids：引用だけの誤りを引用の無い拒否にまとめる（Issue #1094）──────────────
describe("B3' の引用だけの誤り（旗 ids on。Issue #1094）", () => {
  const BAD_QUOTE = "引用だけの誤り_1094";
  const IDS_ON: readonly DeclLinkedValidations[] = [];
  const badQuoteOf = (requirementId: string, kind = "mismatch") => ({
    judgments: [...TARGETS.filter((id) => id !== requirementId).map(accept), reject(requirementId, kind, BAD_QUOTE)],
  });

  it("2 回目に引用だけの誤りがあれば、その要件を引用の無い拒否にしてほかの判定を残す", async () => {
    const bad = badQuoteOf("R4");
    const { outcome, requests } = await run(FIXTURE_YAML, [bad, bad], LIST, IDS_ON);
    expect(requests).toHaveLength(2);
    if (!outcome.ok) throw new Error("通るはず");
    expect(outcome.value.judgments).toEqual([
      { requirementId: "R1", verdict: "accept" },
      { requirementId: "R2", verdict: "accept" },
      { requirementId: "R3", verdict: "accept" },
      { requirementId: "R4", verdict: "reject", kind: "mismatch", quote: "" },
    ]);
  });

  it("1 回目が受理で 2 回目が引用の誤った拒否なら、受理に倒さず拒否にする", async () => {
    const first = { judgments: TARGETS.filter((id) => id !== "R2").map(accept) };
    const second = {
      judgments: [...TARGETS.filter((id) => id !== "R4").map(accept), reject("R4", "mismatch", BAD_QUOTE)],
    };
    const { outcome } = await run(FIXTURE_YAML, [first, second], LIST, IDS_ON);
    if (!outcome.ok) throw new Error("通るはず");
    expect(outcome.value.judgments.find((judgment) => judgment.requirementId === "R4")).toEqual({
      requirementId: "R4",
      verdict: "reject",
      kind: "mismatch",
      quote: "",
    });
    expect(outcome.value.judgments.find((judgment) => judgment.requirementId === "R2")).toEqual({
      requirementId: "R2",
      verdict: "accept",
    });
  });

  it("2 回目に引用だけの誤りと欠落があれば、欠落は 1 回目の正しい判定で補い、引用の誤りは拒否にする", async () => {
    const first = {
      judgments: [accept("R1"), accept("R2"), accept("R4")],
    };
    const second = {
      judgments: [accept("R1"), accept("R3"), reject("R4", "mismatch", BAD_QUOTE)],
    };
    const { outcome } = await run(FIXTURE_YAML, [first, second], LIST, IDS_ON);
    if (!outcome.ok) throw new Error("通るはず");
    expect(outcome.value.judgments).toEqual([
      { requirementId: "R1", verdict: "accept" },
      { requirementId: "R2", verdict: "accept" },
      { requirementId: "R3", verdict: "accept" },
      { requirementId: "R4", verdict: "reject", kind: "mismatch", quote: "" },
    ]);
  });

  it.each([
    ["拒否の種類が知らない値", { requirementId: "R3", verdict: "reject", kind: "unknown-kind", quote: "全体の率" }, "拒否の種類は"],
    ["判定の値が知らない値", { requirementId: "R3", verdict: "maybe", kind: null, quote: null }, "判定の値は"],
    ["受理に種類が付いている", { requirementId: "R3", verdict: "accept", kind: "mismatch", quote: null }, "受理の判定の種類と引用は null"],
    ["受理に引用が付いている", { requirementId: "R3", verdict: "accept", kind: null, quote: "全体の率" }, "受理の判定の種類と引用は null"],
  ] as const)("2 回目に引用だけの誤りと引用以外の形の誤り（%s）があれば、まとめず止める", async (_label, badItem, message) => {
    const first = badQuoteOf("R4");
    const second = {
      judgments: [accept("R1"), accept("R2"), badItem, reject("R4", "mismatch", BAD_QUOTE)],
    };
    const { outcome } = await run(
      FIXTURE_YAML,
      [first, negative(second, "スキーマ照合を通さず形の検査へ渡す負例")],
      LIST,
      IDS_ON,
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
    if (outcome.failure.kind !== "malformed") return;
    expect(outcome.failure.problems.map((problem) => problem.message).join("\n")).toContain(message);
  });

  it("2 回目に引用だけの誤りと重複・対象の外があれば、まとめず止める", async () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [
        {
          judgments: [
            accept("R1"),
            accept("R2"),
            accept("R3"),
            accept("R3"),
            reject("R4", "mismatch", BAD_QUOTE),
          ],
        },
        "同じ要件の判定が重なっている",
      ],
      [
        {
          judgments: [accept("R1"), accept("R2"), accept("R3"), reject("R4", "mismatch", BAD_QUOTE), accept("R5")],
        },
        "要件 ID が点検の対象に無い",
      ],
    ];
    for (const [second, message] of cases) {
      const { outcome } = await run(FIXTURE_YAML, [badQuoteOf("R4"), second], LIST, IDS_ON);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) continue;
      expect(outcome.failure.kind).toBe("malformed");
      if (outcome.failure.kind !== "malformed") continue;
      expect(outcome.failure.problems.map((problem) => problem.message).join("\n")).toContain(message);
    }
  });

  it("2 回目に引用だけの誤りがあっても、1 回目から補えない欠落（1 回目も無い・1 回目も引用が誤り）が残れば止める", async () => {
    const firstMissing = { judgments: [accept("R1"), accept("R3"), accept("R4")] };
    const second = {
      judgments: [accept("R1"), accept("R3"), reject("R4", "mismatch", BAD_QUOTE)],
    };
    const missing = await run(FIXTURE_YAML, [firstMissing, second], LIST, IDS_ON);
    expect(missing.outcome.ok).toBe(false);
    if (!missing.outcome.ok) expect(missing.outcome.failure.kind).toBe("malformed");
    const firstBadQuote = {
      judgments: [accept("R1"), reject("R2", "mismatch", BAD_QUOTE), accept("R3"), accept("R4")],
    };
    const unquoted = await run(FIXTURE_YAML, [firstBadQuote, second], LIST, IDS_ON);
    expect(unquoted.outcome.ok).toBe(false);
    if (!unquoted.outcome.ok) expect(unquoted.outcome.failure.kind).toBe("malformed");
  });

  it.each([
    ["後ろが受理", accept("R4")],
    ["後ろが拒否", reject("R4", "mismatch", "全体の率")],
  ] as const)(
    "2 回目の重複：先の判定が引用だけの誤った拒否で、%sなら、まとめず止まり重なりの問題が載る（Issue #1094）",
    async (_label, later) => {
      const first = badQuoteOf("R4");
      const second = {
        judgments: [accept("R1"), accept("R2"), accept("R3"), reject("R4", "mismatch", BAD_QUOTE), later],
      };
      const { outcome, requests } = await run(FIXTURE_YAML, [first, second], LIST, IDS_ON);
      expect(requests).toHaveLength(2);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe("malformed");
      if (outcome.failure.kind !== "malformed") return;
      expect(outcome.failure.attempts).toBe(2);
      expect(outcome.failure.problems.map((problem) => problem.message)).toContain("同じ要件の判定が重なっている");
    },
  );

  it("2 回目が判定の抜けだけで引用の誤りが無いとき、抜けた要件を 1 回目の受理で補って通る（Issue #1094）", async () => {
    const first = { judgments: [accept("R1"), accept("R2"), accept("R3")] };
    const second = { judgments: [accept("R1"), accept("R3"), accept("R4")] };
    const { outcome, requests } = await run(FIXTURE_YAML, [first, second], LIST, IDS_ON);
    expect(requests).toHaveLength(2);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.judgments).toEqual([
      { requirementId: "R1", verdict: "accept" },
      { requirementId: "R2", verdict: "accept" },
      { requirementId: "R3", verdict: "accept" },
      { requirementId: "R4", verdict: "accept" },
    ]);
  });

  it("2 回目が判定の抜けだけで引用の誤りが無いとき、抜けた要件を 1 回目の正しい拒否で補って通る（Issue #1094）", async () => {
    const first = {
      judgments: [accept("R1"), reject("R2", "mismatch", "担当者の名前"), accept("R3")],
    };
    const second = { judgments: [accept("R1"), accept("R3"), accept("R4")] };
    const { outcome, requests } = await run(FIXTURE_YAML, [first, second], LIST, IDS_ON);
    expect(requests).toHaveLength(2);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.judgments).toEqual([
      { requirementId: "R1", verdict: "accept" },
      { requirementId: "R2", verdict: "reject", kind: "mismatch", quote: "担当者の名前" },
      { requirementId: "R3", verdict: "accept" },
      { requirementId: "R4", verdict: "accept" },
    ]);
  });

  it("ids off は引用だけの誤りをまとめず、2 回続けば今までどおり malformed にする", async () => {
    const bad = badQuoteOf("R4");
    const { outcome, requests } = await run(FIXTURE_YAML, [bad, bad]);
    expect(requests).toHaveLength(2);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe("malformed");
  });
});
