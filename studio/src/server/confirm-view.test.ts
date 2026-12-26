import type { ConfirmedPlan, PlanRequirement } from "@musunest/appspec-schema";
import type { PlanConfirmationView } from "@musunest/factory";
import { describe, expect, it } from "vitest";
import { toRunnerConfirmation } from "./confirm-view.js";
import { declarationTermsIn } from "./view.js";

const plan: Omit<ConfirmedPlan, "confirmation"> = {
  schema_version: "musunest.plan-spec/v1",
  plan_id: "PLAN-901",
  revision: 1,
  vocabulary_version: "v1",
  inputs: [
    { id: "entity-source-1", kind: "source", text: "毎日の記録を一覧で見たい。" },
    {
      id: "Q-1",
      kind: "question",
      open_issue_id: "OI-77",
      text: "記録は何で並べますか。",
      choices: [
        { id: "C-1", text: "新しい順" },
        { id: "C-2", text: "古い順" },
      ],
      recommended: { choice_id: "C-1", reason: "ふつうは新しい順に読むため" },
    },
    { id: "A-1", kind: "answer", question_id: "Q-1", choice_id: "C-1" },
  ],
  requirements: [
    {
      id: "REQ-111",
      text: "記録の一覧を出す。",
      kind: "existence",
      origin: { input_id: "entity-source-1", quote: "毎日の記録を一覧で見たい。" },
      parts: [{ id: "PART-222", text: "一覧を出す。", disposition: "met" }],
    },
    {
      id: "REQ-333",
      text: "一覧は新しい順に並べる。",
      kind: "constraining",
      origin: { input_id: "A-1", quote: "新しい順" },
      change: { kind: "added", answer_id: "A-1" },
      parts: [{ id: "PART-444", text: "写真の添付", disposition: "accepted_removal" }],
    },
    {
      id: "REQ-555",
      text: "題名に写真の名前を書く。",
      kind: "existence",
      origin: { input_id: "A-1", quote: "代わりの案" },
      parts: [],
    },
  ],
  open_issues: [
    { id: "OI-77", text: "並べる順が決まっていない。", critical: true, status: "resolved", resolution: { answer_id: "A-1" } },
  ],
  decisions: [{ id: "D:default:OI-77", subject: "見出し", value: "記録", reason: "項目名をそのまま使う" }],
  accepted_unwritable: [
    {
      part_id: "PART-444",
      alternative_id: "REQ-555",
      basis: { doc_version: "v1", location: "contract/rules.md#R-1", constraint_id: "R-1" },
    },
  ],
};

const view: PlanConfirmationView = {
  plan,
  diff: [
    { kind: "added", answer_id: "A-1" },
    { kind: "changed", from_requirement_id: "REQ-111", answer_id: "A-1" },
    { kind: "removed", from_requirement_id: "REQ-333", answer_id: "A-1" },
  ],
  unwritable: plan.accepted_unwritable,
  closedByDefault: plan.decisions,
};

const ancestorRequirements: readonly PlanRequirement[] = [
  {
    id: "R-1",
    text: "タスクを記録できる",
    kind: "existence",
    origin: { input_id: "entity-source-1", quote: "タスクを記録する。" },
    parts: [],
  },
  {
    id: "R:A:Q1-1",
    text: "件数を合計できる",
    kind: "constraining",
    origin: { input_id: "A-1", quote: "件数を合計する。" },
    parts: [],
  },
  {
    id: "R:A:Q1-2",
    text: "記録の数を数える",
    kind: "constraining",
    origin: { input_id: "A-1", quote: "記録の数を数える。" },
    parts: [],
  },
];

const ancestorView: PlanConfirmationView = {
  ...view,
  plan: { ...plan, requirements: [...plan.requirements, ...ancestorRequirements] },
};

const PERIOD_LINE =
  "「件数を合計できる」の対象にする期間（いつからいつまでか）: 「タスクを記録できる」で決まっているとおり";
const AGGREGATION_LINE =
  "「記録の数を数える」の何を数え、どう出すか（数える・合計する・平均するなど）: 「タスクを記録できる」で決まっているとおり";
const ANCESTOR_MISSING_LINE =
  "「件数を合計できる」の対象にする期間（いつからいつまでか）: 前に決まっていたとおり";
const CHILD_MISSING_LINE =
  "対象にする期間（いつからいつまでか）: 「タスクを記録できる」で決まっているとおり";
const BOTH_MISSING_LINE = "対象にする期間（いつからいつまでか）: 前に決まっていたとおり";

const MARKERS = [
  "R-1",
  "R:A:Q1-1",
  "R:A:Q1-2",
  "R-8",
  "R-9",
  "OI:catalog:R:A:Q1-1:period",
  "D:ancestor:OI:catalog:R:A:Q1-1:period",
];

describe("確認の表示の変換", () => {
  it("要件・差分・書けないこと・既定で決めたことを文にする", () => {
    const confirmation = toRunnerConfirmation(view);
    expect(confirmation.requirements).toEqual([
      "記録の一覧を出す。",
      "一覧は新しい順に並べる。",
      "題名に写真の名前を書く。",
    ]);
    expect(confirmation.diff).toEqual({
      added: ["一覧は新しい順に並べる。"],
      changed: ["記録の一覧を出す。"],
      removed: ["一覧は新しい順に並べる。"],
    });
    expect(confirmation.limitations).toEqual([
      { what: "写真の添付", alternative: "題名に写真の名前を書く。" },
    ]);
    expect(confirmation.decided).toEqual(["見出し: 記録"]);
  });

  it("要件 ID・事項 ID・宣言の用語の語を表示用の欄に出さない", () => {
    const text = JSON.stringify(toRunnerConfirmation(view));
    for (const marker of [
      "PLAN-901",
      "REQ-111",
      "REQ-333",
      "REQ-555",
      "PART-222",
      "PART-444",
      "OI-77",
      "Q-1",
      "A-1",
      "C-1",
      "D:default",
      "entity-source-1",
    ]) {
      expect(text).not.toContain(marker);
    }
  });

  it("前に決まっていたことから決めたことを、既定とは別の欄に文で出す（Issue #1036）", () => {
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R:A:Q1-1",
          facetId: "period",
          ancestorRequirementId: "R-1",
        },
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-2:aggregation",
          requirementId: "R:A:Q1-2",
          facetId: "aggregation",
          ancestorRequirementId: "R-1",
        },
      ],
    });
    expect(confirmation.fromEarlier).toEqual([PERIOD_LINE, AGGREGATION_LINE]);
    // decided の中身と並びは変わらない
    expect(confirmation.decided).toEqual(["見出し: 記録"]);
    const text = JSON.stringify(confirmation.fromEarlier);
    for (const marker of MARKERS) expect(text).not.toContain(marker);
    for (const line of confirmation.fromEarlier ?? []) {
      expect(declarationTermsIn(line)).toEqual([]);
    }
  });

  it("祖先の要件が引けないときは、ID を出さずに「前に決まっていたとおり」と書く（Issue #1036）", () => {
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R:A:Q1-1",
          facetId: "period",
          ancestorRequirementId: "R-9",
        },
      ],
    });
    const text = JSON.stringify(confirmation.fromEarlier);
    for (const marker of MARKERS) expect(text).not.toContain(marker);
    expect(confirmation.fromEarlier).toEqual([ANCESTOR_MISSING_LINE]);
    for (const line of confirmation.fromEarlier ?? []) {
      expect(declarationTermsIn(line)).toEqual([]);
    }
  });

  it("子の要件が引けないときは、先頭の「子の要件の文」を省く（Issue #1036）", () => {
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R-8",
          facetId: "period",
          ancestorRequirementId: "R-1",
        },
      ],
    });
    const text = JSON.stringify(confirmation.fromEarlier);
    for (const marker of MARKERS) expect(text).not.toContain(marker);
    expect(confirmation.fromEarlier).toEqual([CHILD_MISSING_LINE]);
    for (const line of confirmation.fromEarlier ?? []) {
      expect(declarationTermsIn(line)).toEqual([]);
    }
  });

  it("子と祖先の両方が引けないときは、観点の文と「前に決まっていたとおり」だけを書く（Issue #1036）", () => {
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R-8",
          facetId: "period",
          ancestorRequirementId: "R-9",
        },
      ],
    });
    const text = JSON.stringify(confirmation.fromEarlier);
    for (const marker of MARKERS) expect(text).not.toContain(marker);
    expect(confirmation.fromEarlier).toEqual([BOTH_MISSING_LINE]);
    for (const line of confirmation.fromEarlier ?? []) {
      expect(declarationTermsIn(line)).toEqual([]);
    }
  });

  it("観点の文が引けない行は出さない（Issue #1036）", () => {
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R:A:Q1-1",
          facetId: "period",
          ancestorRequirementId: "R-1",
        },
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:nonexistent",
          requirementId: "R:A:Q1-1",
          facetId: "nonexistent",
          ancestorRequirementId: "R-1",
        },
      ],
    });
    expect(confirmation.fromEarlier).toEqual([PERIOD_LINE]);
  });

  it("ancestorClosures が無ければ fromEarlier の欄を持たない（Issue #1036）", () => {
    expect(toRunnerConfirmation(view)).not.toHaveProperty("fromEarlier");
  });

  it("前の答えの要件が X と違えば、X と前の答えの両方の文を出す（Issue #1043）", () => {
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R:A:Q1-1",
          facetId: "period",
          ancestorRequirementId: "R-1",
          answerRequirementId: "R:A:Q1-2",
        },
      ],
    });
    expect(confirmation.fromEarlier).toEqual([
      "「件数を合計できる」の対象にする期間（いつからいつまでか）: 「タスクを記録できる」で決まっているとおり（前の答え: 「記録の数を数える」）",
    ]);
    // 表示用の欄に要件 ID を出さない
    const text = JSON.stringify(confirmation.fromEarlier);
    for (const marker of [...MARKERS, "R:A:Q1-2"]) expect(text).not.toContain(marker);
    for (const line of confirmation.fromEarlier ?? []) {
      expect(declarationTermsIn(line)).toEqual([]);
    }
  });

  it("前の答えの要件が X と同じなら、欄が無い行と同じ文のまま（Issue #1043）", () => {
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R:A:Q1-1",
          facetId: "period",
          ancestorRequirementId: "R-1",
        },
      ],
    });
    expect(confirmation.fromEarlier).toEqual([PERIOD_LINE]);
  });

  it("X の文が別の話でも、前の答えの文を出す（Issue #1043）", () => {
    const otherAncestor: readonly PlanRequirement[] = [
      {
        id: "R-8",
        text: "0 回と表示する",
        kind: "existence",
        origin: { input_id: "entity-source-1", quote: "0 回と表示する。" },
        parts: [],
      },
    ];
    const confirmation = toRunnerConfirmation({
      ...ancestorView,
      plan: { ...ancestorView.plan, requirements: [...ancestorView.plan.requirements, ...otherAncestor] },
      ancestorClosures: [
        {
          decisionId: "D:ancestor:OI:catalog:R:A:Q1-1:period",
          requirementId: "R:A:Q1-1",
          facetId: "period",
          ancestorRequirementId: "R-8",
          answerRequirementId: "R:A:Q1-2",
        },
      ],
    });
    expect(confirmation.fromEarlier).toEqual([
      "「件数を合計できる」の対象にする期間（いつからいつまでか）: 「0 回と表示する」で決まっているとおり（前の答え: 「記録の数を数える」）",
    ]);
  });
});
