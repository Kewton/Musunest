// P3 の「書けない」の申告を、確認の前に判定の口で独立に点検する
// （04-plan-agent.md §3 P3・05-judge-model.md §3・4・Issue #432）。
//
// P3 の洗い出し（surface.ts）が挙げた「書けないこと」は、制約 ID が文書に実在するかだけをコードが
// 確かめ（`checkSurfaceConstraints`）、そのまま `accepted_unwritable`（了承して除く部分）と代わりの案の
// 要件になる。**申告の中身が正しいか**（本当に語彙の穴か・その要件に必要か・制約の節が主張を裏付けるか）
// は点検していない。ここは、Build 側の仕分け（`stages/unwritable-triage.ts`・05 §3）と**同じ作法**で、
// 申告 1 件ずつを次に掛ける（本体は共有しない——入力が P3 の申告の形で、② の設計の型と違うため）。
//
//   1. **仕分け**（Choice 1 問／申告）… 申告を「曖昧さ／語彙の穴／問題ではない」に分ける。**曖昧さ**は
//      開いている事項に写す候補にし（**重大**。了承除外になるはずだった部分を聞かずに落とさない）、
//      **問題ではない**は落とす（分類つき。要件はそのまま残す）。
//   2. **裏付け**（Choice 1 問／語彙の穴の申告）… **申告の全部の制約 ID** の節の抜粋（`constraintExcerpt`）
//      と主張を渡し、「裏付ける／反する／書いていない」を聞く。
//
// **点検の版（Issue #910・#953）**：v1 は、主の 2 問へ申告の自己申告の材料（申告の制約の節）だけを渡し、
// 「抜粋が主張を裏付けるか」を問うていた——対象の要件も文書の全体も無く、「1 つの実現方法が使えない」という
// 申告を、要件全体を照らす材料を持たないまま判定していた。**v2** は、主の 2 問と再点検の**全部の要求**に、
// 呼ぶ側が渡した**文書の全体と全要件の id・text**を同じ形で載せ（`surfaceCheckMaterial`）、問いを「対象の
// 要件が、渡した文書の許す表現の**どれでも**書けないか」に直す。材料は申告の制約 ID・題材名・要件 ID・
// P 番号で選ばない（呼ぶ側が P3 に渡したのと同じ正本をそのまま載せる）。**v3（本番）** は、その材料に実行環境の
// 能力の定義を 1 件だけ足す（`surfaceCheckMaterialV3`）。**v4** は、その v3 の材料に語彙の事実の
// 定義を 1 件だけ足す（`surfaceCheckMaterialV4`）——文書の並びにも問いの文にも足さない。答えの有限の
// 集合（仕分け 3 値・裏付け 3 値・再点検 4 値）・根拠の候補（申告の制約 ID と none）・受理の条件は v1 と
// 同じである。v1〜v4 の組み立ては、比較の道具が過去や計測用の要求を再生できるよう**そのまま残す**。
//   3. **再点検**（Choice 2 問／未確定の申告。**Luna の別の会話**）… 主の点検で**確信度が閾値未満・
//      確信度が返らない（不明）・裏付けが「書いていない」**だった申告を、独立の会話で点検し直す
//      （05 §3「確信度が低いものは Luna の別の会話に回す」「『書いていない』なら Luna に回す」）。
//      再点検は、申告と対象の要件を**点検の対象のデータ**として渡し、**根拠はコードが用意した有限の
//      ID（節）から選ばせ、本文はコードが取り出す**（閉じた判定と証跡）。生成役の会話・代わりの案の
//      採否・Build の合否は引き継がない（state は空）。
//
// **仕分けと裏付けを飛ばす指定（`skipTriage`。Issue #1050）**：Plan はこの指定を渡し、1. と 2. を
// 飛ばして**独立の再点検 1 回**で決める。理由は、#910 のあと仕分けの Jev が 1 件も答えず、落とし先の
// LLM は確信度を返さないため、仕分けの答えが使われないことである（所有者の決定 2026-12-26。この点検
// では「書けるかの判定は Jev で行う」の決定を外す。目録・確認の判定は Jev のまま）。指定は**再点検の口が
// あるときだけ**効き、口が無ければ今の動き（仕分け・裏付け）のままである。指定があるときの再点検の要求
// （材料・問い・並び・材料の版）は、仕分けが確信度なしで全部返ったときとバイト列で同じである。
//
// **判定は助言であって門ではない**（05 §4）。点検は申告を**減らす・止める方向にだけ**効く——答えで
// 了承除外を増やさない。受理するのは、仕分けと裏付け（再点検なら分類と根拠）の両方が取れたときだけ
// である。未確定の申告が残れば、呼ぶ側（`runPlan`）が Plan を確定させない（決定⑤）。
//
// **実 API は呼ばない。** 判定は差し込まれた `Judge`（試験は偽物）だけを使う。再点検の宛先（Luna）は、
// 呼ぶ側が**明示的に渡した口**（`recheckJudge`）だけを使う——合成した口をもう一度呼ぶと主（Jev）が
// 答え直すだけなので、落とし先が無ければ再点検せず未点検に残す。鍵もファイルも環境変数も扱わない。
import { HOST_CAPABILITIES, VOCABULARY_FACTS } from "@musunest/appspec-schema";
import { categorizeCallError, isIncompleteResponseError } from "../call.js";
import type { Judge, JudgeAnswer, JudgeChoiceQuestion, JudgeQuestion, JudgeResponse } from "../judge.js";
import {
  JudgeBudgetExceededError,
  JudgeCallLimitExceededError,
  JudgeDeadlineExceededError,
} from "../judge-budget.js";
import { JevAdapterError } from "../judge-jev.js";
import { LlmJudgeError } from "../judge-llm.js";
import { constraintExcerpt, type PromptDocument } from "../stages/prompt.js";
import type { PlanSurface, PlanUnwritable } from "./surface.js";

/** 申告の仕分けのラベル（§3） */
export const SURFACE_TRIAGE_LABELS = ["ambiguity", "vocabulary-hole", "not-a-problem"] as const;
export type SurfaceTriageLabel = (typeof SURFACE_TRIAGE_LABELS)[number];

/** 語彙の穴の裏付けの答え（§3） */
export const SURFACE_SUPPORT_VERDICTS = ["supports", "contradicts", "not-stated"] as const;
export type SurfaceSupportVerdict = (typeof SURFACE_SUPPORT_VERDICTS)[number];

/** 再点検の仕分けの答え（語彙の穴か・問題ではないか・曖昧さか・判定不能か。Issue #432） */
export const SURFACE_RECHECK_KINDS = ["vocabulary-hole", "not-a-problem", "ambiguity", "undecidable"] as const;
export type SurfaceRecheckKind = (typeof SURFACE_RECHECK_KINDS)[number];

/**
 * 有限の答えの集合の判定（`includes` の型を避けるための小さな道具）。**未知の答えを確信度で分けない**
 * ——仕分け・裏付けとも、まずここで所属を確かめ、未知なら確信度にかかわらず未点検にする。
 */
const TRIAGE_LABELS: ReadonlySet<string> = new Set(SURFACE_TRIAGE_LABELS);
const SUPPORT_VERDICTS: ReadonlySet<string> = new Set(SURFACE_SUPPORT_VERDICTS);
const RECHECK_KINDS: ReadonlySet<string> = new Set(SURFACE_RECHECK_KINDS);

/**
 * 点検の要求の版（Issue #910・#953・#1059）。**v1** は今までの要求（state は空・主の 2 問に要件も文書の全体も
 * 無い）で、比較の道具が過去の記録を再生するためにだけ残す。**v2** は、全部の要求に文書の全体と全要件を載せ、
 * 要件が書けるかを問う。**v3（本番）** は v2 の材料に、実行環境の能力の定義（`HOST_CAPABILITIES`）を 1 件足す。
 * **v4** は v3 の材料に、語彙の事実の定義（`VOCABULARY_FACTS`）を 1 件足す。版が違えば要求の中身が
 * 違うので、記録のハッシュも当たらない。v1〜v4 の要求は今までどおりである。
 */
export const SURFACE_CHECK_VERSIONS = ["v1", "v2", "v3", "v4"] as const;
export type SurfaceCheckVersion = (typeof SURFACE_CHECK_VERSIONS)[number];
/** 本番の点検が使う版（Issue #953） */
export const SURFACE_CHECK_VERSION: SurfaceCheckVersion = "v3";

/** 点検の材料に載せる要件 1 件（id と text だけ。了承除外の印・代わりの案・出典は載せない。Issue #910） */
export interface SurfaceCheckRequirement {
  readonly id: string;
  readonly text: string;
}

/**
 * v2 の要求の `state`（点検の材料）を組み立てる（Issue #910）。**呼ぶ側が渡した文書の全体と要件の一覧を、
 * そのままの順で**載せる——申告の制約 ID・題材名・要件 ID・P 番号で節や要件を選ばない（選ぶと、観測の外の
 * 申告に効かず、申告自身が選んだ節だけで判定する v1 の欠落に戻る）。文書は名前と本文だけ、要件は id と
 * text だけを写す（了承除外の印・代わりの案の採否・過去の判断は、呼ぶ側がこの一覧に入れない）。
 *
 * **state に置いてよい理由**：v1 で state を空にしたのは、生成役の会話（P3 の推論・代わりの案の採否・
 * Build の合否）を点検へ引き継がないためである。文書と要件の一覧は会話ではなく、P3 に渡したのと同じ
 * **正本の入力**であり、申告からも点検の答えからも作られない。問いごとに複製せず、1 要求に 1 回だけ載せる。
 */
export function surfaceCheckMaterial(
  documents: readonly PromptDocument[],
  requirements: readonly SurfaceCheckRequirement[],
): Readonly<Record<string, unknown>> {
  return {
    documents: documents.map((document) => ({ name: document.name, text: document.text })),
    requirements: requirements.map((requirement) => ({ id: requirement.id, text: requirement.text })),
  };
}

/**
 * v3 の要求の `state`（点検の材料）を組み立てる（Issue #953）。v2 の材料（文書の全体と全要件）に、実行環境の
 * 能力の定義を **1 件だけ**足す。**文書の並びには足さない**——抜粋と根拠の候補は文書から取り出すので、能力を
 * 文書に混ぜると、申告が挙げていない節として候補や抜粋に現れてしまう。能力は事実の材料（データ）であり、
 * 判定への指示を含めない。定義は版つきのまま写す（文を選ばない・要件や申告で変えない）。
 */
export function surfaceCheckMaterialV3(
  documents: readonly PromptDocument[],
  requirements: readonly SurfaceCheckRequirement[],
): Readonly<Record<string, unknown>> {
  return {
    ...surfaceCheckMaterial(documents, requirements),
    host_capabilities: HOST_CAPABILITIES,
  };
}

/**
 * v4 の要求の `state`（点検の材料）を組み立てる（Issue #1059）。v3 の材料（文書の全体・全要件・実行環境の
 * 能力の定義）に、語彙の事実の定義を **1 件だけ**足す。**文書の並びには足さない**——抜粋と根拠の候補は
 * 文書から取り出すので、事実を文書に混ぜると、申告が挙げていない節として候補や抜粋に現れてしまう。
 * 事実は事実の材料（データ）であり、判定への指示を含めない。定義は版つきのまま写す（文を選ばない・要件や
 * 申告で変えない）。
 */
export function surfaceCheckMaterialV4(
  documents: readonly PromptDocument[],
  requirements: readonly SurfaceCheckRequirement[],
): Readonly<Record<string, unknown>> {
  return {
    ...surfaceCheckMaterialV3(documents, requirements),
    vocabulary_facts: VOCABULARY_FACTS,
  };
}

/** 再点検の根拠の問いで、どの節も述べていないことを示す選択肢の名前（Issue #432） */
export const SURFACE_RECHECK_NO_EVIDENCE = "none" as const;

/** 仕分けの問いの名前の頭（Plan 用に別に決める。Build の `triage:`・`support:` と混ぜない。Issue #432）。 */
export const SURFACE_TRIAGE_QUESTION_PREFIX = "plan-triage";
/** 裏付けの問いの名前の頭（Plan 用） */
export const SURFACE_SUPPORT_QUESTION_PREFIX = "plan-support";
/** 再点検の仕分けの問いの名前の頭（Plan 用。Luna の別の会話。Issue #432） */
export const SURFACE_RECHECK_KIND_QUESTION_PREFIX = "plan-recheck-kind";
/** 再点検の根拠の問いの名前の頭 */
export const SURFACE_RECHECK_EVIDENCE_QUESTION_PREFIX = "plan-recheck-evidence";

// ── v2 の問いの文（Issue #910）──────────────────────────────────────
// **変えた理由**：v1 の問いは「抜粋（申告が選んだ節）が主張を裏付けるか」「どの節が書けないと述べて
// いるか」で、申告が挙げた**1 つの実現方法**が使えないかを問うていた。その方法が使えなくても、文書の許す
// 別の表現（例：参照ごとの集計を where で絞る）で要件を書けるなら、申告は誤りである。v2 は、対象の要件が
// 文書の許す表現の**どれでも**書けないかを問う。答えの集合と受理の条件は変えない。

/** v2 の仕分けの問いの文 */
export const SURFACE_TRIAGE_ASK_V2 =
  "Which kind of 'cannot write' claim is this? Judge the target requirement, not only the method the claim names: read the whole documents and the requirement list in state. It is a vocabulary-hole only if the target requirement cannot be written by any expression the documents permit. If some expression the documents permit can write the requirement, even when the claimed method cannot, it is not-a-problem.";

/** v2 の裏付けの問いの文 */
export const SURFACE_SUPPORT_ASK_V2 =
  "Do the documents in state support that the target requirement cannot be written by any expression the documents permit? The excerpt is the section the claim cites; read it against the whole documents and the requirement list. Answer supports only if no permitted expression can write the requirement. Answer contradicts if some permitted expression can write it, even when the claimed method cannot. Answer not-stated if the documents do not settle it.";

/** v2 の再点検の仕分けの問いの文 */
export const SURFACE_RECHECK_KIND_ASK_V2 =
  "Is this claim a genuine vocabulary hole: can the target requirement not be written by any expression the documents in state permit, not only by the method the claim names? Answer not-a-problem if some permitted expression can write it. Answer undecidable if it cannot be decided from the given data.";

/** v2 の再点検の根拠の問いの文 */
export const SURFACE_RECHECK_EVIDENCE_ASK_V2 = `Which candidate section (by id) states a restriction under which the target requirement cannot be written by any expression the documents in state permit? Read each candidate against the whole documents. Answer ${SURFACE_RECHECK_NO_EVIDENCE} if no candidate states it, or if the documents permit another expression that writes the requirement.`;

/** v2 の仕分け（主・再点検）の criteria（答えの集合は v1 と同じ） */
const SURFACE_KIND_CRITERIA_V2 = {
  ambiguity: "曖昧さ・決めたこと・不確かさのメモ（語彙の穴ではない）",
  "vocabulary-hole": "文書の許すどの表現でも対象の要件を書けない（語彙の穴）",
  "not-a-problem": "問題ではない（文書の許す表現で対象の要件を書ける・要件の言い直しなど）",
} as const;

/** 仕分けの問いの ID（申告の番号で決まる。問いの名前だけでは判定が読めないので、欄に申告を載せる） */
export function surfaceTriageQuestionName(index: number): string {
  return `${SURFACE_TRIAGE_QUESTION_PREFIX}:${index}`;
}

/** 裏付けの問いの ID */
export function surfaceSupportQuestionName(index: number): string {
  return `${SURFACE_SUPPORT_QUESTION_PREFIX}:${index}`;
}

/**
 * 仕分けの問い（T1）。**v1 の点検の問い**をそのまま組み立てる——比較の道具（`claim-forms.ts`）は、
 * この関数を呼ぶ（文・criteria・順を変えない。Issue #459）。本番の点検（v2・v3）は `surfaceTriageQuestionV2`
 * を使う（Issue #910）。
 */
export function surfaceTriageQuestion(claim: PlanUnwritable): JudgeChoiceQuestion {
  return {
    kind: "choice",
    instructions: {
      // 対象の申告（部分と理由と制約 ID）を問いの欄に載せる（問いの名前だけでは判定が読めない。Issue #376）
      part: claim.part,
      reason: claim.reason,
      constraintIds: claim.constraintIds,
      ask: "Which kind of 'cannot write' claim is this? Only a claim that is genuinely unwritable because the vocabulary is missing is a vocabulary-hole.",
    },
    criteria: {
      ambiguity: "曖昧さ・決めたこと・不確かさのメモ（語彙の穴ではない）",
      "vocabulary-hole": "文書の語彙に無いために書けない（語彙の穴）",
      "not-a-problem": "問題ではない（要件の言い直しなど。実際には書けている）",
    },
  };
}

/**
 * 裏付けの問い（S1）。**v1 の点検の問い**をそのまま組み立てる——比較の道具は、この関数を呼ぶ
 * （文・criteria・順を変えない。Issue #459）。抜粋は申告の制約 ID の節から取り出す。本番の点検（v2・v3）は
 * `surfaceSupportQuestionV2` を使う（Issue #910）。
 */
export function surfaceSupportQuestion(
  claim: PlanUnwritable,
  documents: readonly PromptDocument[],
): JudgeChoiceQuestion {
  return {
    kind: "choice",
    instructions: {
      // 申告の全部の制約 ID の節の抜粋と、主張（部分と理由）を問いの欄に載せる（Issue #376）
      part: claim.part,
      reason: claim.reason,
      excerpt: constraintExcerpt(documents, claim.constraintIds),
      ask: "Does the excerpt (the relevant section of the documents) support the claim that this part cannot be written? If the excerpt does not state it, answer not-stated.",
    },
    criteria: {
      supports: "抜粋が主張を裏付ける",
      contradicts: "抜粋が主張に反する",
      "not-stated": "抜粋に書いていない",
    },
  };
}

/**
 * v2 の仕分けの問い（本番。Issue #910）。対象の要件（id と文）と申告を欄に載せ、**要件が、渡した文書の
 * 許す表現のどれでも書けないか**を問う。文書の全体と要件の一覧は、要求の `state`（`surfaceCheckMaterial`）
 * で 1 回だけ渡す。答えの集合（3 値）は v1 と同じ。
 */
export function surfaceTriageQuestionV2(claim: PlanUnwritable, requirement: string): JudgeChoiceQuestion {
  return {
    kind: "choice",
    instructions: {
      requirementId: claim.requirementId,
      requirement,
      part: claim.part,
      reason: claim.reason,
      constraintIds: claim.constraintIds,
      ask: SURFACE_TRIAGE_ASK_V2,
    },
    criteria: SURFACE_KIND_CRITERIA_V2,
  };
}

/**
 * v2 の裏付けの問い（本番。Issue #910）。申告が挙げた節の抜粋は**照らす手掛かり**として残し、判定は
 * `state` の文書の全体と照らして、**要件が、文書の許す表現のどれでも書けないか**を問う。答えの集合
 * （3 値）と受理の条件は v1 と同じ。
 */
export function surfaceSupportQuestionV2(
  claim: PlanUnwritable,
  requirement: string,
  documents: readonly PromptDocument[],
): JudgeChoiceQuestion {
  return {
    kind: "choice",
    instructions: {
      requirementId: claim.requirementId,
      requirement,
      part: claim.part,
      reason: claim.reason,
      excerpt: constraintExcerpt(documents, claim.constraintIds),
      ask: SURFACE_SUPPORT_ASK_V2,
    },
    criteria: {
      supports: "文書が、対象の要件を文書の許すどの表現でも書けないことを裏付ける",
      contradicts: "文書の許す表現で対象の要件を書ける（申告の方法が使えなくても、主張に反する）",
      "not-stated": "文書からは決まらない",
    },
  };
}

/**
 * 再点検の仕分けの問い（Issue #432・#910）。v1 は今までの文・欄・順をそのまま組み立てる（過去の要求の
 * 再生のため）。v2 は対象の要件の ID を足し、要件が書けるかを問う。答えの集合（4 値）は前後で同じ。
 */
export function surfaceRecheckKindQuestion(
  claim: PlanUnwritable,
  requirement: string,
  version: SurfaceCheckVersion,
): JudgeChoiceQuestion {
  if (version === "v1") {
    return {
      kind: "choice",
      instructions: {
        // 申告と対象の要件を、点検の対象のデータとして渡す（生成役の会話は引き継がない）
        requirement,
        part: claim.part,
        reason: claim.reason,
        ask: "Is this claim a genuine vocabulary hole that is needed to build the requirement? Answer undecidable if it cannot be decided from the given data.",
      },
      criteria: {
        "vocabulary-hole": "文書の語彙に無いために書けない（語彙の穴）",
        "not-a-problem": "問題ではない（要件の言い直しなど。実際には書けている）",
        ambiguity: "曖昧さ・決めたこと・不確かさのメモ（語彙の穴ではない）",
        undecidable: "与えられたデータでは判定できない",
      },
    };
  }
  return {
    kind: "choice",
    instructions: {
      requirementId: claim.requirementId,
      requirement,
      part: claim.part,
      reason: claim.reason,
      ask: SURFACE_RECHECK_KIND_ASK_V2,
    },
    criteria: {
      "vocabulary-hole": SURFACE_KIND_CRITERIA_V2["vocabulary-hole"],
      "not-a-problem": SURFACE_KIND_CRITERIA_V2["not-a-problem"],
      ambiguity: SURFACE_KIND_CRITERIA_V2.ambiguity,
      undecidable: "与えられたデータでは判定できない",
    },
  };
}

/**
 * 再点検の根拠の問い（Issue #432・#910）。**根拠の候補は前後とも申告の制約 ID と none だけ**——v2 で足した
 * 文書の全体は照らすための文脈であって、根拠の候補ではない。候補の本文はコードが取り出す（証跡）。
 */
export function surfaceRecheckEvidenceQuestion(
  claim: PlanUnwritable,
  requirement: string,
  documents: readonly PromptDocument[],
  version: SurfaceCheckVersion,
): JudgeChoiceQuestion {
  const candidates = claim.constraintIds.map((id) => ({
    id,
    section: constraintExcerpt(documents, [id]),
  }));
  const evidenceCriteria: Record<string, string> = {};
  if (version === "v1") {
    for (const candidate of candidates) evidenceCriteria[candidate.id] = `節 ${candidate.id} が書けないことを述べている`;
    evidenceCriteria[SURFACE_RECHECK_NO_EVIDENCE] = "どの節も述べていない";
    return {
      kind: "choice",
      instructions: {
        part: claim.part,
        reason: claim.reason,
        // 根拠はコードが用意した有限の ID（節）から選ばせ、本文はコードが取り出す（証跡）
        candidates,
        ask: `Which candidate section (by id) states that this part cannot be written in the vocabulary? Answer ${SURFACE_RECHECK_NO_EVIDENCE} if no candidate states it.`,
      },
      criteria: evidenceCriteria,
    };
  }
  for (const candidate of candidates) {
    evidenceCriteria[candidate.id] = `節 ${candidate.id} が、対象の要件を文書の許すどの表現でも書けないことを述べている`;
  }
  evidenceCriteria[SURFACE_RECHECK_NO_EVIDENCE] = "どの節も述べていない（または文書の許す別の表現で書ける）";
  return {
    kind: "choice",
    instructions: {
      requirementId: claim.requirementId,
      requirement,
      part: claim.part,
      reason: claim.reason,
      candidates,
      ask: SURFACE_RECHECK_EVIDENCE_ASK_V2,
    },
    criteria: evidenceCriteria,
  };
}

/** 再点検の仕分けの問いの ID */
export function surfaceRecheckKindQuestionName(index: number): string {
  return `${SURFACE_RECHECK_KIND_QUESTION_PREFIX}:${index}`;
}

/** 再点検の根拠の問いの ID */
export function surfaceRecheckEvidenceQuestionName(index: number): string {
  return `${SURFACE_RECHECK_EVIDENCE_QUESTION_PREFIX}:${index}`;
}

/** 落とした申告の分類（`not-a-problem`・裏付けが `contradicts`。Issue #432） */
export const SURFACE_DROPPED_CODES = ["not-a-problem", "contradicts"] as const;
export type SurfaceDroppedCode = (typeof SURFACE_DROPPED_CODES)[number];

/**
 * 未点検の分類（確信度が閾値未満・裏付けが「書いていない」・答えが読めない。Issue #432）。
 * **有限の 4 値**で、確定できなかった理由の分類（`PLAN_DIAGNOSIS_CODES`）にも写す。
 *
 * `judge-call-failed` は、**判定の呼び出しそのものが例外で返った**未点検である（Issue #995）。再点検の束が
 * 例外で返り、申告ごとの聞き直しでも答えが返らなかった申告にだけ付く——判定が答えた「不明」（`unknown`）と
 * 混ぜない。前者はこちらの機械の失敗であり、依頼や言葉の不足ではない。
 */
export const SURFACE_UNCHECKED_CODES = ["not-stated", "low-confidence", "unknown", "judge-call-failed"] as const;
export type SurfaceUncheckedCode = (typeof SURFACE_UNCHECKED_CODES)[number];

/** 点検の段階（診断に残す。Issue #432）。`unexecuted` は判定を呼ぶ前に止まった印 */
export const SURFACE_CHECK_STAGES = ["unexecuted", "triage", "support", "recheck"] as const;
export type SurfaceCheckStage = (typeof SURFACE_CHECK_STAGES)[number];

/**
 * 判定の口が答えを返さなかったときの、例外の出どころ（有限の 3 値。Issue #957）。`jev` は Jev の
 * adapter の誤り、`llm` は LLM の判定の adapter（と、その呼び出し元の LLM の adapter）の誤り、`other` は
 * どちらでもない（種類を持たない）例外。予算・締切・呼び出しの上限・停止の印つきの例外は投げ直すので、
 * ここには来ない。
 */
export const SURFACE_CHECK_EXCEPTION_ORIGINS = ["jev", "llm", "other"] as const;
export type SurfaceCheckExceptionOrigin = (typeof SURFACE_CHECK_EXCEPTION_ORIGINS)[number];

/** 判定の口が答えを返さなかった例外の分類（出どころと種類だけ。文・状態コードは持たない。Issue #957） */
export interface SurfaceCheckException {
  readonly origin: SurfaceCheckExceptionOrigin;
  /** adapter の誤りが持つ有限の種類をそのまま写す。種類を持たない例外は `other` */
  readonly kind: string;
}

/**
 * **束の呼び出しが例外で返った段**の記録（Issue #1006）。段・出どころ・種類だけを持ち、文・状態コードは
 * 持たない。申告ごとに**失敗した段の数だけ**並ぶ（仕分けと裏付けが両方失敗すれば 2 件）。聞き直しで答えが
 * 返った申告（救われた申告）にも、その段の失敗が残る。
 */
export interface SurfaceCheckBundleFailure {
  readonly stage: SurfaceCheckStage;
  readonly origin: SurfaceCheckExceptionOrigin;
  readonly kind: string;
}

/**
 * 判定の口が投げた例外を、出どころと種類に分類する（Issue #957）。**文・状態コード・URL は写さない。**
 * Jev の adapter の誤りと LLM の判定の adapter の誤りは、既にある有限の `kind` をそのまま使う。LLM の
 * 判定は `LlmClient` の例外を包まずに投げるので、LLM 側の時間切れ・通信・HTTP・形の不一致は、adapter に
 * 依らない既存の分類（`categorizeCallError`）で種類を取り出す——未完了はその分類に無いので、既存の
 * `isIncompleteResponseError` で先に見る。それ以外の例外（種類を持たないものを含む）は `other` / `other`
 * にする。状態コードは写さない。
 */
export function classifyJudgeException(error: unknown): SurfaceCheckException {
  if (error instanceof JevAdapterError) return { origin: "jev", kind: error.kind };
  if (error instanceof LlmJudgeError) return { origin: "llm", kind: error.kind };
  if (isIncompleteResponseError(error)) return { origin: "llm", kind: "incomplete" };
  const kind = categorizeCallError(error).kind;
  if (kind !== "unknown") return { origin: "llm", kind };
  return { origin: "other", kind: "other" };
}

/** 判定 1 件の記録（問いの ID・答え・確信度・答えたモデルの版・adapter。依頼文の全文は残さない。§4） */
export interface SurfaceJudgment {
  /** 問いの ID */
  readonly questionId: string;
  /** 答え（仕分けのラベル、または裏付けの判定。読めないときは `unknown`） */
  readonly answer: string;
  /** 確信度（返せない adapter では `undefined`＝不明） */
  readonly confidence: number | undefined;
  /** 答えたモデルの版の ID */
  readonly model: string;
  /** 答えた adapter（jev・llm・fake） */
  readonly answeredBy: string;
}

/** 落とした申告 1 件（分類つき。要件はそのまま残す。Issue #432） */
export interface SurfaceDroppedClaim {
  /** 申告の番号（`surface.unwritable` の位置。欄の名前の組み立てにだけ使う） */
  readonly index: number;
  readonly requirementId: string;
  /** 書けないと申告された部分 */
  readonly part: string;
  /** 申告が添えた理由 */
  readonly reason: string;
  /** 落とした理由の分類 */
  readonly code: SurfaceDroppedCode;
}

/** 曖昧さと判定された申告 1 件（開いている事項に写す候補。重大。Issue #432） */
export interface SurfaceAmbiguityClaim {
  readonly index: number;
  readonly requirementId: string;
  readonly part: string;
  readonly reason: string;
}

/** 未点検の申告 1 件（分類つき。Issue #432） */
export interface SurfaceUncheckedClaim {
  readonly index: number;
  readonly requirementId: string;
  readonly part: string;
  /** 未点検の理由の分類 */
  readonly code: SurfaceUncheckedCode;
}

/**
 * 申告 1 件ずつの診断（Issue #432）。**受理・落とした・途中停止のどれも**残す——申告の添字・要件 ID・
 * 部分・理由・制約 ID・文書の版と、点検の段階・分類・adapter・確信度・根拠 ID を結び付ける。
 * 中間の（まだ確定していない）申告は、そこまでに点検した段階の印を持つ。
 */
export interface SurfaceClaimDiagnostic {
  readonly index: number;
  readonly requirementId: string;
  readonly part: string;
  readonly reason: string;
  readonly constraintIds: readonly string[];
  /** 文書（語彙）の版 */
  readonly docVersion: string;
  /** 点検の段階（仕分け・裏付け・再点検） */
  readonly stage: SurfaceCheckStage;
  /** 分類（仕分けのラベル・裏付けの判定・落とした分類・未点検の分類・再点検の判定） */
  readonly classification: string;
  /** 答えた adapter（jev・llm・fake。答えが無ければ `none`） */
  readonly adapter: string;
  /** 確信度（不明は `null`） */
  readonly confidence: number | null;
  /** 根拠の ID（受理のときだけ。無ければ `null`） */
  readonly evidenceId: string | null;
  /**
   * 判定の口が答えを返さず未点検にしたときの、例外の出どころ（Issue #957）。例外で未点検にしたときだけ
   * 入る。答えは読めたが未知だった・閾値未満だった等では入らない（未実行の印とも区別する）。
   */
  readonly uncheckedOrigin?: SurfaceCheckExceptionOrigin;
  /** 同じく、例外の種類（adapter の有限の `kind` か `other`。文・状態コードは持たない。Issue #957） */
  readonly uncheckedKind?: string;
  /**
   * **束の呼び出しが例外で返った段**の記録（Issue #1006）。仕分け・裏付け・再点検の 3 段とも、束が例外で
   * 返った申告の診断にだけ入る（申告ごとに聞き直して答えが返った申告＝救われた申告にも付く）。複数の段で
   * 失敗すれば、失敗した段の数だけ並ぶ（段の順）。後の段の診断で上書きされても、ここに集めて引き継ぐ。
   * 束が例外で返らなかった申告は欄を持たない。未点検にした例外（`uncheckedOrigin`）とは別の欄である。
   */
  readonly bundleFailures?: readonly SurfaceCheckBundleFailure[];
}

/** 点検の結果（受理・落とした・曖昧さへ・未点検と、判定の記録と診断） */
export interface SurfaceCheckResult {
  /** 受理した申告（語彙の穴で裏付けが取れたもの。呼ぶ側が了承除外にする） */
  readonly accepted: readonly PlanUnwritable[];
  /** 落とした申告（問題ではない・裏付けが反する。分類つき） */
  readonly dropped: readonly SurfaceDroppedClaim[];
  /** 曖昧さと判定された申告（開いている事項に写す候補） */
  readonly ambiguities: readonly SurfaceAmbiguityClaim[];
  /** 未点検の申告（裏付けが書いていない・確信度が閾値未満・答えが読めない） */
  readonly unchecked: readonly SurfaceUncheckedClaim[];
  /** 判定の記録（仕分け・裏付け・再点検のすべて） */
  readonly judgments: readonly SurfaceJudgment[];
  /** 申告 1 件ずつの診断（受理・落とした・途中停止のどれも） */
  readonly diagnostics: readonly SurfaceClaimDiagnostic[];
}

/** 点検が受け取るもの */
export interface SurfaceCheckInput {
  /** P3 の出力（申告の一覧） */
  readonly surface: PlanSurface;
  /** 段に渡した文書（制約 ID の節の抜粋を取り出すのに使う） */
  readonly documents: readonly PromptDocument[];
  /** 判定の口（Jev・LLM・偽物。試験は偽物を差し込む）。落とし先（Luna）は `recheckJudge` から取る */
  readonly judge: Judge;
  /**
   * **再点検専用の Luna の口**（同じ Plan 予算で包んだもの。Issue #432）。無ければ再点検せず、未確定の
   * 申告は未点検に残す——合成した口をもう一度呼ぶと主（Jev）が答え直すだけなので、主を再点検には使わない。
   */
  readonly recheckJudge?: Judge;
  /**
   * 仕分けと裏付けを飛ばす指定（Issue #1050）。既定（省略・偽）は今のまま。**真で、かつ `recheckJudge`
   * があるときだけ**効き、全部の申告を番号の順でそのまま再点検へ渡す。`recheckJudge` が無ければ、指定が
   * あっても今の動き（仕分け・裏付けを `judge` で行い、未確定は未点検に残す）にする。
   */
  readonly skipTriage?: boolean;
  /** 確信度の閾値（これ**未満**は未確定） */
  readonly threshold: number;
  /** 対象の要件の文（要件 ID → 文）。問いの対象の要件に使う（Issue #432・#910） */
  readonly requirements: ReadonlyMap<string, string>;
  /**
   * v2 の材料に載せる要件の一覧（id と text。Issue #910）。無ければ `requirements` の全件を、その順で載せる。
   * **代わりの案の要件（了承除外の写し先）と過去の判断は入れない**——呼ぶ側（`runPlan`）が、了承除外の
   * 表の写し先で外してから渡す（要件 ID の字面では選ばない）。
   */
  readonly materialRequirements?: readonly SurfaceCheckRequirement[];
  /**
   * 点検の要求の版（Issue #910）。無ければ本番の版（`SURFACE_CHECK_VERSION`）。v1 は比較の道具が過去の
   * 記録を再生するときにだけ渡す。
   */
  readonly checkVersion?: SurfaceCheckVersion;
  /** 文書（語彙）の版。診断に残す（Issue #432） */
  readonly docVersion: string;
  /**
   * 途中までに得た分類と判定を報告する口（任意。Issue #432）。仕分け・裏付けのあとに呼ぶ——続く段の
   * 予算が尽きても、**そこまでに終えた点検を呼ぶ側が残せる**ようにする。段の成否・停止の意味は変えない。
   */
  readonly onProgress?: (result: SurfaceCheckResult) => void;
}

/** 答えから、選んだ選択肢を取り出す（choice でない・無いときは `undefined`） */
function choiceOf(answer: JudgeAnswer | undefined): string | undefined {
  return answer !== undefined && answer.kind === "choice" ? answer.choice : undefined;
}

/** 答えから、確信度を取り出す（choice でない・無いときは `undefined`＝不明） */
function confidenceOf(answer: JudgeAnswer | undefined): number | undefined {
  return answer !== undefined && answer.kind === "choice" ? answer.confidence : undefined;
}

/** 再点検へ回す申告（仕分け・裏付けで未確定になったもの、または仕分けを飛ばしたときの全部） */
interface PendingClaim {
  readonly claim: PlanUnwritable;
  readonly index: number;
}

/**
 * P3 の「書けない」の申告を、判定の口で仕分け・裏付け・再点検する（04 §3 P3・05 §3・Issue #432）。
 *
 * **推測で了承除外を増やさない**：受理するのは、仕分けと裏付け（再点検なら分類と根拠）の両方が取れた
 * ときだけである。**確信度が返らない（不明）を低い確信度と同じにせず**、どちらも再点検へ回す印にする
 * （E）。再点検は一度だけ行い、同じ問いを繰り返さない。
 */
export async function runSurfaceCheck(input: SurfaceCheckInput): Promise<SurfaceCheckResult> {
  const judgments: SurfaceJudgment[] = [];
  const accepted: PlanUnwritable[] = [];
  const dropped: SurfaceDroppedClaim[] = [];
  const ambiguities: SurfaceAmbiguityClaim[] = [];
  const unchecked: SurfaceUncheckedClaim[] = [];
  const diagnostics = new Map<number, SurfaceClaimDiagnostic>();
  // 申告ごとの、**束が例外で返った段の一覧**（Issue #1006）。仕分けで救われた申告が裏付け・再点検へ進んでも、
  // 印を最後の診断まで持ち越す——段を進むたびに診断を置き換えるので、失敗した段はここに積む。1 つの段で
  // 何度も呼ばれても（同じ段の再設定）、段ごとに 1 件だけ残す。
  const bundleFailures = new Map<number, SurfaceCheckBundleFailure[]>();
  const noteBundleFailure = (index: number, stage: SurfaceCheckStage, exception: SurfaceCheckException): void => {
    const existing = bundleFailures.get(index) ?? [];
    if (existing.some((entry) => entry.stage === stage)) return;
    bundleFailures.set(index, [...existing, { stage, origin: exception.origin, kind: exception.kind }]);
  };

  const claims = input.surface.unwritable;

  const baseOf = (claim: PlanUnwritable, index: number): Omit<SurfaceClaimDiagnostic, "stage" | "classification" | "adapter" | "confidence" | "evidenceId"> => ({
    index,
    requirementId: claim.requirementId,
    part: claim.part,
    reason: claim.reason,
    constraintIds: claim.constraintIds,
    docVersion: input.docVersion,
  });

  const setDiagnostic = (
    claim: PlanUnwritable,
    index: number,
    stage: SurfaceCheckStage,
    classification: string,
    adapter: string,
    confidence: number | null,
    evidenceId: string | null,
    exception?: SurfaceCheckException,
    bundleException?: SurfaceCheckException,
  ): void => {
    // その段の束が例外で返ったなら、失敗した段として積む（Issue #1006）。同じ段は 1 件だけ。
    if (bundleException !== undefined) noteBundleFailure(index, stage, bundleException);
    // 前の段までに積んだ失敗を**そのまま持ち越す**——段を進むたびに診断を置き換えるため、ここで合流させる。
    const failures = bundleFailures.get(index);
    diagnostics.set(index, {
      ...baseOf(claim, index),
      stage,
      classification,
      adapter,
      confidence,
      evidenceId,
      // 例外で未点検にしたときだけ、出どころと種類を添える（Issue #957）。例外でなければ欄を持たない。
      ...(exception === undefined ? {} : { uncheckedOrigin: exception.origin, uncheckedKind: exception.kind }),
      // 束が例外で返った段がある申告にだけ、失敗した段の一覧を添える（Issue #1006）。聞き直しで答えが
      // 返っても（救われても）残し、束が例外で返らなければ欄を持たない。
      ...(failures === undefined ? {} : { bundleFailures: failures }),
    });
  };

  const snapshot = (): SurfaceCheckResult => ({
    accepted: accepted.slice(),
    dropped: dropped.slice(),
    ambiguities: ambiguities.slice(),
    unchecked: unchecked.slice(),
    judgments: judgments.slice(),
    diagnostics: claims
      .map((_claim, index) => diagnostics.get(index))
      .filter((entry): entry is SurfaceClaimDiagnostic => entry !== undefined),
  });

  const report = (): void => {
    input.onProgress?.(snapshot());
  };

  if (claims.length === 0) return snapshot();

  // 要求の版と材料（Issue #910・#953）。v1 は今までどおり state を空にする（過去の要求を再生するため）。v2 は、
  // 呼ぶ側が渡した文書の全体と要件の一覧を、**全部の要求に同じ形で**載せる（初回・差分の点検とも、呼ぶ
  // たびに今の入力から組み立てる。過去の判断・代わりの案の採否・Build の合否・外の採点は載せない）。v3 は
  // その材料に実行環境の能力の定義を、v4 はさらに語彙の事実の定義を 1 件ずつ足す（文書の並びには足さない）。
  const version: SurfaceCheckVersion = input.checkVersion ?? SURFACE_CHECK_VERSION;
  const materialRequirements: readonly SurfaceCheckRequirement[] =
    input.materialRequirements ?? [...input.requirements].map(([id, text]) => ({ id, text }));
  const state: Readonly<Record<string, unknown>> =
    version === "v1"
      ? {}
      : version === "v2"
        ? surfaceCheckMaterial(input.documents, materialRequirements)
        : version === "v3"
          ? surfaceCheckMaterialV3(input.documents, materialRequirements)
          : surfaceCheckMaterialV4(input.documents, materialRequirements);
  const requirementOf = (claim: PlanUnwritable): string => input.requirements.get(claim.requirementId) ?? "";

  // **最初の判定を呼ぶ前に**、全申告の最小データと「未実行」の印を登録して報告する（Issue #432）。最初の
  // 判定の予約が失敗しても、`plan-surface-check.json` に申告が 1 件も残らない（申告が無かった場合と区別
  // できない）ことを避ける。
  claims.forEach((claim, index) => setDiagnostic(claim, index, "unexecuted", "unexecuted", "none", null, null));
  report();

  // 仕分けと裏付けを飛ばす指定（Issue #1050）。**再点検の口（`recheckJudge`）があるときだけ**効く——口が
  // 無ければ、指定があっても今の動き（仕分け・裏付けを主の口で行い、未確定は未点検に残す）にする。
  const skipTriage = input.skipTriage === true && input.recheckJudge !== undefined;
  const pending: PendingClaim[] = [];

  if (skipTriage) {
    // 全部の申告を番号の順でそのまま再点検へ渡す（1. 仕分け・2. 裏付けは呼ばない）
    claims.forEach((claim, index) => pending.push({ claim, index }));
  } else {
    // ── 1. 仕分け（曖昧さ／語彙の穴／問題ではない）──────────────────────
    // 問いの組み立ては**道具と共有する 1 つの関数**（`surfaceTriageQuestion`。Issue #459）。束と、申告ごとの
    // 聞き直しは、**同じ関数から同じ問い**を取る（Issue #1006）。
    const triageQuestionFor = (claim: PlanUnwritable): JudgeQuestion =>
      version === "v1" ? surfaceTriageQuestion(claim) : surfaceTriageQuestionV2(claim, requirementOf(claim));
    const triageQuestions: Record<string, JudgeQuestion> = {};
    claims.forEach((claim, index) => {
      triageQuestions[surfaceTriageQuestionName(index)] = triageQuestionFor(claim);
    });
    const classify = await safeJudge(input.judge, { state, questions: triageQuestions });
    // 束が例外で返ったときの分類（出どころと種類）。返ったときは `undefined`（Issue #957・#1006）
    const classifyException = classify.ok ? undefined : classifyJudgeException(classify.error);

    const holes: { readonly claim: PlanUnwritable; readonly index: number }[] = [];
    for (let index = 0; index < claims.length; index += 1) {
      const claim = claims[index] as PlanUnwritable;
      let response: JudgeResponse | undefined;
      let exception: SurfaceCheckException | undefined;
      try {
        if (classify.ok) {
          response = classify.response;
        } else {
          // **束の呼び出しが例外で返ったら、申告 1 件ずつに分けて 1 回だけ聞き直す**（Issue #1006）。束で聞くので、
          // 1 回の失敗が束の全部の申告を未点検にしていた——機械の側の一時的な失敗を、依頼や言葉の不足と
          // 混ぜないためである（#995 の再点検と同じ形）。聞き直しの問いは、束と同じ関数から取った 1 問だけ。
          const retry = await safeJudge(input.judge, {
            state,
            questions: { [surfaceTriageQuestionName(index)]: triageQuestionFor(claim) },
          });
          if (retry.ok) response = retry.response;
          else exception = classifyJudgeException(retry.error);
        }
        if (response === undefined) {
          // 束も、申告 1 件ずつの聞き直しも例外で返った。未点検の符号は**呼び出しの失敗**
          // （`judge-call-failed`）で、判定が答えた「不明」（`unknown`）と分ける（Issue #1006）。診断には
          // 聞き直しの例外（`uncheckedOrigin`）と、束が失敗した段（`bundleFailures`）の両方を残す。
          unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "judge-call-failed" });
          setDiagnostic(claim, index, "triage", "judge-call-failed", "none", null, null, exception, classifyException);
          continue;
        }
        const name = surfaceTriageQuestionName(index);
        const answer = response.answers[name];
        const label = choiceOf(answer);
        const confidence = confidenceOf(answer);
        judgments.push({
          questionId: name,
          answer: label ?? "unknown",
          confidence,
          model: response.model,
          answeredBy: response.answeredBy,
        });
        if (label === undefined || !TRIAGE_LABELS.has(label)) {
          // **未知の答えは、確信度にかかわらず**未点検として残す（拒否が確信度で変わらないように。Issue #432）
          unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "unknown" });
          setDiagnostic(claim, index, "triage", "unknown", response.answeredBy, confidence ?? null, null, undefined, classifyException);
        } else if (confidence === undefined || confidence < input.threshold) {
          // **独立の仕分けが成立していない**（確信度が閾値未満・不明）。分類先へ流す前に、再点検へ回す印にする
          // （E：不明を低い確信度と同じにせず、別の印にする。Issue #432）。
          const mark = confidence === undefined ? "unknown-confidence" : "low-confidence";
          pending.push({ claim, index });
          setDiagnostic(claim, index, "triage", mark, response.answeredBy, confidence ?? null, null, undefined, classifyException);
        } else if (label === "ambiguity") {
          ambiguities.push({ index, requirementId: claim.requirementId, part: claim.part, reason: claim.reason });
          setDiagnostic(claim, index, "triage", "ambiguity", response.answeredBy, confidence, null, undefined, classifyException);
        } else if (label === "not-a-problem") {
          dropped.push({
            index,
            requirementId: claim.requirementId,
            part: claim.part,
            reason: claim.reason,
            code: "not-a-problem",
          });
          setDiagnostic(claim, index, "triage", "not-a-problem", response.answeredBy, confidence, null, undefined, classifyException);
        } else {
          // vocabulary-hole（有限のラベルは上で確かめ済み）。裏付けはこれから。途中で止まっても診断に残るよう、
          // 仕分けの結果を先に置く（Issue #432）
          holes.push({ claim, index });
          setDiagnostic(claim, index, "triage", "vocabulary-hole", response.answeredBy, confidence, null, undefined, classifyException);
        }
      } finally {
        // 束が例外で返った（申告ごとに聞き直す）ときは、**1 件を処理するたびに進捗を渡す**（Issue #1006）。次の
        // 申告の聞き直しが門（予算・締切・総呼び出し数）や `stop` の印で止まっても、そこまでに得た診断が最後の
        // 進捗に残る。束が成功したときは今までどおり（報告はループの後で 1 回）。
        if (!classify.ok) report();
      }
    }
    report();

    // ── 2. 語彙の穴の裏付け（制約 ID の節の抜粋と主張）──────────────────
    if (holes.length > 0) {
      // 問いの組み立ては**道具と共有する 1 つの関数**（`surfaceSupportQuestion`。Issue #459）。束と、申告ごとの
      // 聞き直しは、**同じ関数から同じ問い**を取る（Issue #1006）。
      const supportQuestionFor = (claim: PlanUnwritable): JudgeQuestion =>
        version === "v1"
          ? surfaceSupportQuestion(claim, input.documents)
          : surfaceSupportQuestionV2(claim, requirementOf(claim), input.documents);
      const supportQuestions: Record<string, JudgeQuestion> = {};
      for (const { claim, index } of holes) {
        supportQuestions[surfaceSupportQuestionName(index)] = supportQuestionFor(claim);
      }
      const support = await safeJudge(input.judge, { state, questions: supportQuestions });
      // 束が例外で返ったときの分類（出どころと種類）。Issue #957・#1006
      const supportException = support.ok ? undefined : classifyJudgeException(support.error);

      for (const { claim, index } of holes) {
        let response: JudgeResponse | undefined;
        let exception: SurfaceCheckException | undefined;
        try {
          if (support.ok) {
            response = support.response;
          } else {
            // **裏付けの束も、例外で返ったら申告 1 件ずつに分けて 1 回だけ聞き直す**（Issue #1006）。聞き直しの
            // 問いは、束と同じ関数から取った裏付けの問い 1 つだけである。
            const retry = await safeJudge(input.judge, {
              state,
              questions: { [surfaceSupportQuestionName(index)]: supportQuestionFor(claim) },
            });
            if (retry.ok) response = retry.response;
            else exception = classifyJudgeException(retry.error);
          }
          if (response === undefined) {
            // 束も聞き直しも例外で返った申告だけを `judge-call-failed` にする（stage は `support`）。診断には
            // 聞き直しの例外（`uncheckedOrigin`）と、束が失敗した段（`bundleFailures`）の両方を残す（Issue #1006）。
            unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "judge-call-failed" });
            setDiagnostic(claim, index, "support", "judge-call-failed", "none", null, null, exception, supportException);
            continue;
          }
          const name = surfaceSupportQuestionName(index);
          const answer = response.answers[name];
          const verdict = choiceOf(answer);
          const confidence = confidenceOf(answer);
          judgments.push({
            questionId: name,
            answer: verdict ?? "unknown",
            confidence,
            model: response.model,
            answeredBy: response.answeredBy,
          });
          if (verdict === undefined || !SUPPORT_VERDICTS.has(verdict)) {
            // **未知の答えは、確信度にかかわらず**未点検として残す（Issue #432）
            unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "unknown" });
            setDiagnostic(claim, index, "support", "unknown", response.answeredBy, confidence ?? null, null, undefined, supportException);
          } else if (verdict === "not-stated") {
            // 裏付けが「書いていない」→ 再点検へ（05 §3）
            pending.push({ claim, index });
            setDiagnostic(claim, index, "support", "not-stated", response.answeredBy, confidence ?? null, null, undefined, supportException);
          } else if (confidence === undefined || confidence < input.threshold) {
            // 確信度が閾値未満・不明 → 再点検へ（E）
            const mark = confidence === undefined ? "unknown-confidence" : "low-confidence";
            pending.push({ claim, index });
            setDiagnostic(claim, index, "support", mark, response.answeredBy, confidence ?? null, null, undefined, supportException);
          } else if (verdict === "supports") {
            accepted.push(claim);
            setDiagnostic(claim, index, "support", "supports", response.answeredBy, confidence, null, undefined, supportException);
          } else {
            // contradicts（有限の判定は上で確かめ済み）
            dropped.push({
              index,
              requirementId: claim.requirementId,
              part: claim.part,
              reason: claim.reason,
              code: "contradicts",
            });
            setDiagnostic(claim, index, "support", "contradicts", response.answeredBy, confidence, null, undefined, supportException);
          }
        } finally {
          // 束が例外で返ったときは、1 件を処理するたびに進捗を渡す（Issue #1006）。聞き直しの途中で門が止まっても
          // そこまでの診断が最後の進捗に残る。
          if (!support.ok) report();
        }
      }
      report();
    }
  }

  // ── 3. 再点検（Luna の別の会話。独立の点検。Issue #432）──────────────
  if (pending.length > 0) {
    // 再点検の宛先は、呼ぶ側が**明示的に渡した Luna の口**だけを使う（Issue #432）。合成した口をもう一度
    // 呼ぶと主（Jev）が答え直すだけなので、主を再点検には使わない。Luna の口が無ければ再点検せず未点検に残す。
    const luna = input.recheckJudge;
    if (luna === undefined) {
      for (const entry of pending) {
        unchecked.push({ index: entry.index, requirementId: entry.claim.requirementId, part: entry.claim.part, code: "unknown" });
        setDiagnostic(entry.claim, entry.index, "recheck", "unknown", "none", null, null);
      }
      report();
      return snapshot();
    }
    // 再点検の問い（申告 1 件ずつ）。束でも聞き直しでも、**同じ生成関数**から取る——申告と対象の要件を、
    // 点検の対象のデータとして渡し（生成役の会話は引き継がない）、根拠の候補は申告の制約 ID と none だけに
    // する（前後で同じ。Issue #432・#910）。分類と根拠は別々に組み立てる（束の送信順を今までどおりに
    // 保つため。Issue #995 の直し・指摘 1）。
    const recheckKindQuestionFor = (entry: PendingClaim): JudgeQuestion => {
      const requirement = requirementOf(entry.claim);
      return surfaceRecheckKindQuestion(entry.claim, requirement, version);
    };
    const recheckEvidenceQuestionFor = (entry: PendingClaim): JudgeQuestion => {
      const requirement = requirementOf(entry.claim);
      return surfaceRecheckEvidenceQuestion(entry.claim, requirement, input.documents, version);
    };
    /** 申告 1 件ぶんの 2 問（分類 → 根拠）。申告ごとの聞き直しはこれを使う */
    const individualRecheckQuestions = (entry: PendingClaim): Record<string, JudgeQuestion> => ({
      [surfaceRecheckKindQuestionName(entry.index)]: recheckKindQuestionFor(entry),
      [surfaceRecheckEvidenceQuestionName(entry.index)]: recheckEvidenceQuestionFor(entry),
    });
    // **束は今までどおり「全申告の分類を並べてから、全申告の根拠を並べる」順で組み立てる**（Issue #995 の
    // 直し・指摘 1）。判定の adapter はこの順を JSON の入力と応答 schema に使うので、例外が起きない場合に
    // 送信順を変えない——「変えるのは呼び出しが例外で返ったときだけ」を守る。
    const bundledQuestions: Record<string, JudgeQuestion> = {};
    for (const entry of pending) {
      bundledQuestions[surfaceRecheckKindQuestionName(entry.index)] = recheckKindQuestionFor(entry);
    }
    for (const entry of pending) {
      bundledQuestions[surfaceRecheckEvidenceQuestionName(entry.index)] = recheckEvidenceQuestionFor(entry);
    }
    const recheck = await safeJudge(luna, { state, questions: bundledQuestions });
    // 束が例外で返ったときの分類（出どころと種類）。申告ごとに聞き直して答えが返っても、診断に残す
    // （Issue #1006 の「救われた印」）。
    const recheckException = recheck.ok ? undefined : classifyJudgeException(recheck.error);

    for (const entry of pending) {
      const { claim, index } = entry;
      let response: JudgeResponse | undefined;
      let exception: SurfaceCheckException | undefined;
      try {
        if (recheck.ok) {
          response = recheck.response;
        } else {
          // **束の呼び出しが例外で返ったら、申告 1 件ずつに分けて 1 回だけ聞き直す**（Issue #995）。束で聞くので、
          // 1 回の失敗が束の全部の申告を未点検にしていた——機械の側の一時的な失敗を、依頼や言葉の不足と
          // 混ぜないためである。聞き直しは申告 1 件につき 1 回・呼び出しの数は申告の数を上限にし、答えが
          // 返った申告は通常どおり受理・却下・未点検に分ける。
          const retry = await safeJudge(luna, { state, questions: individualRecheckQuestions(entry) });
          if (retry.ok) response = retry.response;
          else exception = classifyJudgeException(retry.error);
        }
        if (response === undefined) {
          // 束も、申告 1 件ずつの聞き直しも例外で返った。未点検の符号は**呼び出しの失敗**（`judge-call-failed`）で、
          // 判定が答えた「不明」（`unknown`）と分ける（Issue #995）。主が失敗して落とし先も失敗したときは、
          // **落とし先の例外**の出どころと種類を診断に残す（Issue #957）。
          unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "judge-call-failed" });
          setDiagnostic(claim, index, "recheck", "judge-call-failed", "none", null, null, exception, recheckException);
          continue;
        }
        const kindName = surfaceRecheckKindQuestionName(index);
        const evidenceName = surfaceRecheckEvidenceQuestionName(index);
        const kind = choiceOf(response.answers[kindName]);
        const kindConfidence = confidenceOf(response.answers[kindName]);
        const evidence = choiceOf(response.answers[evidenceName]);
        judgments.push({
          questionId: kindName,
          answer: kind ?? "unknown",
          confidence: kindConfidence,
          model: response.model,
          answeredBy: response.answeredBy,
        });
        judgments.push({
          questionId: evidenceName,
          answer: evidence ?? "unknown",
          confidence: confidenceOf(response.answers[evidenceName]),
          model: response.model,
          answeredBy: response.answeredBy,
        });
        const evidenceId =
          evidence !== undefined && claim.constraintIds.includes(evidence) ? evidence : null;
        if (kind === undefined || !RECHECK_KINDS.has(kind)) {
          // 未知の判定・読めない答えは、確信度にかかわらず未点検（Issue #432）
          unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "unknown" });
          setDiagnostic(claim, index, "recheck", "unknown", response.answeredBy, kindConfidence ?? null, null, undefined, recheckException);
        } else if (kind === "not-a-problem") {
          dropped.push({ index, requirementId: claim.requirementId, part: claim.part, reason: claim.reason, code: "not-a-problem" });
          setDiagnostic(claim, index, "recheck", "not-a-problem", response.answeredBy, kindConfidence ?? null, null, undefined, recheckException);
        } else if (kind === "ambiguity") {
          ambiguities.push({ index, requirementId: claim.requirementId, part: claim.part, reason: claim.reason });
          setDiagnostic(claim, index, "recheck", "ambiguity", response.answeredBy, kindConfidence ?? null, null, undefined, recheckException);
        } else if (kind === "undecidable") {
          // 判定不能 → 未点検
          unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "unknown" });
          setDiagnostic(claim, index, "recheck", "unknown", response.answeredBy, kindConfidence ?? null, null, undefined, recheckException);
        } else if (evidenceId !== null) {
          // vocabulary-hole かつ根拠（節）が取れたときだけ受理する（分類と根拠の両方）
          accepted.push(claim);
          setDiagnostic(claim, index, "recheck", "vocabulary-hole", response.answeredBy, kindConfidence ?? null, evidenceId, undefined, recheckException);
        } else {
          // 語彙の穴だが根拠が取れない → 未点検（根拠不足）
          unchecked.push({ index, requirementId: claim.requirementId, part: claim.part, code: "not-stated" });
          setDiagnostic(claim, index, "recheck", "not-stated", response.answeredBy, kindConfidence ?? null, null, undefined, recheckException);
        }
      } finally {
        // 束が例外で返った（申告ごとに聞き直す）ときは、**1 件を処理するたびに進捗を渡す**（Issue #995 の
        // 直し・指摘 2）。次の申告の聞き直しが門（予算・締切・総呼び出し数）や `stop` の印で止まっても、
        // そこまでに得た `judge-call-failed` と例外の出どころ・種類が最後の進捗に残り、`runPlan` が
        // 中断時にその記録を使える。束が成功したときは今までどおり（報告はループの後で 1 回）。
        if (!recheck.ok) report();
      }
    }
    report();
  }

  return snapshot();
}

/**
 * 判定の口を 1 回呼ぶ。**判定が失敗しても工場は止めない**（05 §6「Jev が止まっても工場は止まらない」）
 * ——ただし**予算・締切・総呼び出し数の門で止まったときは投げ直す**（呼ぶ側が段の失敗（`budget`・
 * `deadline`・`call-limit`）として記録し、申告を通さない。Issue #432）。それ以外の失敗は例外つきの不成立
 * にして、呼び側が「未確定」として扱う（確認へ進ませない）。例外は、診断の出どころと種類にだけ写す
 * （Issue #957）。
 */
async function safeJudge(
  judge: Judge,
  request: Parameters<Judge["judge"]>[0],
): Promise<{ readonly ok: true; readonly response: JudgeResponse } | { readonly ok: false; readonly error: unknown }> {
  try {
    return { ok: true, response: await judge.judge(request) };
  } catch (error) {
    if (
      error instanceof JudgeBudgetExceededError ||
      error instanceof JudgeDeadlineExceededError ||
      error instanceof JudgeCallLimitExceededError
    ) {
      throw error;
    }
    // `stop` の印を持つ誤り（記録の口の欠落など）も**握らずに投げ直す**——点検できないものを未確定に
    // 化けさせず、呼ぶ側が止められるようにする（Issue #459・F7）。
    if (typeof error === "object" && error !== null && (error as { readonly stop?: unknown }).stop === true) {
      throw error;
    }
    // 握った例外は、未点検の分類（出どころと種類）を診断に残すために呼び側へ渡す（Issue #957）。
    // **投げ直す動きは変えない**——ここへ来るのは、既存どおり未確定に落とす例外だけである。
    return { ok: false, error };
  }
}
