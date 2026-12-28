// P3 洗い出す——**語彙の決めどころの目録**（04-plan-agent.md §3 P3・05-judge-model.md §3・E4）。
//
// 要件ごとに「語彙の決めどころ」を **Noul**（はい／いいえの確率）で一度に聞く（扇形）。問いは同じ
// state に対して互いに独立に評価されるので、要件 × 観点をまとめて 1 回の呼び出しで聞ける（05 §1）。
//
// 問いは要件 × 観点ごとに 2 つにする（Issue #366）。**先に「当てはまるか」**（この観点がこの要件に
// 関係するか）を聞き、**次に「決まっているか」**（依頼か答えで指定されているか）を聞く。未解決の事項
// （質問の候補）にするのは、**当てはまる確率が閾値以上で、かつ決まっている確率が閾値未満の観点だけ**
// である——数えることの無い要件（登録するだけの要件など）に、どの状態のものを数えるか、を付けないため。
// 目録に無い曖昧さは LLM（surface.ts）が挙げる。
//
// **集計の門**（Issue #384）。要件ごとに「この要件は、記録を数える・合計する・数字を求める、または
// そうして求めた数字を見せることを含むか」を Noul で 1 つ聞く（問いの名前は `catalog-gate:<要件 ID>`）。
// 門の値が「1 − 閾値」**以下**（はっきり集計を含まない）の要件では、**集計の観点**（集計の仕方・期間・
// 今の期間を含むか・数える状態・0 件を含むか）を未解決の事項にしない。門の値が閾値**以上**なら今まで
// どおり当てはまり・決まっているで決め、その間は門を開けて（今までどおり扱って）取りこぼしを避ける。
// 直せる人は、門の値によらず当てはまりで決める。
//
// 「決まっているか」を yes とする——Noul の値が高いほど「依頼や答えで指定されている」。
//
// **実 API は呼ばない。** 判定は差し込まれた `Judge`（試験は偽物）だけを使う。
import type { Judge, JudgeAnswer, JudgeQuestion } from "../judge.js";

/**
 * 既定を当てるかの判定（コードが判定できる**事実だけ**を見る。Issue #408）。`unknown` は「判定できない」
 * であり、そのときは閉じない（表の外として扱う）。
 */
export type FacetDefaultMatch = "match" | "no-match" | "unknown";

/**
 * 既定を当てるかの判定に使う**事実**（Issue #408）。**依頼文・答え・モデルの出力の文字列は入れない**——
 * 目録の判定の結果のように、コードが確かめられるものだけを持つ。`null` は「判定できない」である。
 */
export interface FacetDefaultFacts {
  /**
   * 対象の要件が、記録を数える・合計する・数字を求めることを含むと**判定できた**か（目録の門の判定）。
   * 門の答えが無い・Noul でない・範囲の外なら `null`（判定できない）。
   */
  readonly aggregates: boolean | null;
}

/**
 * 目録の観点の**既定**（許可の表の 1 行。04 §3「既定で決めてよいものは聞かない」・Issue #408）。
 * 行は 観点（`CatalogFacet.id`）・対象の要件の条件（`target`）・適用条件（`applies`）・定数の値（`value`）・
 * 理由（`reason`）を持つ。値は**コードの定数だけ**にする——依頼文・答え・モデルの出力の文字列を使わない。
 *
 * `match` は適用条件を**コードで判定**する。確かめられない要件には `unknown` を返し、閉じない。
 */
export interface CatalogFacetDefault {
  /** 対象の要件の条件（人が読む説明。語彙の意味で確かめられた対象と形式） */
  readonly target: string;
  /** 適用条件（人が読む説明。コードが判定できる事実だけで書く） */
  readonly applies: string;
  /** 定数の値（コードの定数だけ） */
  readonly value: string;
  /** 理由（決定を組む側が観点の ID を添える） */
  readonly reason: string;
  /** 適用条件をコードで判定する（`match` のときだけ閉じる） */
  readonly match: (facts: FacetDefaultFacts) => FacetDefaultMatch;
}

/** 目録の 1 観点（04 §3 P3 の「集計の種類・期間・今月を含むか・数える状態・0 件を含むか・直せる人」） */
export interface CatalogFacet {
  /** 観点の ID（問いの名前と未解決の事項の ID に使う） */
  readonly id: string;
  /** 利用者の言葉で書いた観点（宣言の用語を使わない。04 §3） */
  readonly question: string;
  /**
   * 判定の口に渡す、観点の**英語の説明**（Issue #376）。利用者に見せる `question`（日本語）はそのまま
   * 残し、問いの `instructions` には、対象の要件の文とともにこちらを載せる。
   */
  readonly point: string;
  /** 指定されていないまま残ると**重大**か（答えで作るものが変わるか。04 §3 P3） */
  readonly critical: boolean;
  /**
   * 許可の表の既定（Issue #408）。**無い観点（重大・権限）は閉じない**。重大（`aggregation`・
   * `counted-state`）と権限（`editable-by`）には付けない。
   */
  readonly default?: CatalogFacetDefault;
}

/**
 * 集計の対象だと**判定できた**要件にだけ当てる既定の適用条件（Issue #408）。目録の門の判定
 * （`aggregates`）だけを見る。判定できないときは `unknown` にして閉じない。
 */
function matchAggregationFacet(facts: FacetDefaultFacts): FacetDefaultMatch {
  if (facts.aggregates === null) return "unknown";
  return facts.aggregates ? "match" : "no-match";
}

/**
 * 語彙の決めどころの目録（04 §3 P3）。観点の文は利用者の言葉で書く（entity・computed などの宣言の
 * 用語を使わない）。`critical` は、指定されないまま残ると**作るものが変わる**観点に立てる。
 */
export const CATALOG_FACETS: readonly CatalogFacet[] = [
  {
    id: "aggregation",
    question: "何を数え、どう出すか（数える・合計する・平均するなど）",
    point: "what is counted and how it is shown (count records, add up a quantity, average, ...)",
    critical: true,
  },
  {
    id: "period",
    question: "対象にする期間（いつからいつまでか）",
    point: "which time period is covered (from when to when)",
    critical: false,
    default: {
      target: "集計の要件（記録を数える・合計する・数字を求めることを含むと判定できた要件）",
      applies: "目録の門の判定が「集計を含む」と言っている要件。判定できない要件には当てない",
      // 語彙の意味 §within：期間の条件（`within`）を書かなければ期間で絞らない。**「全期間」とは書かない**
      // ——月の見出しごとの集計（§groupby）は、語彙が `last` の既定の直近 6 か月に絞るので、全期間ではない。
      value: "期間の条件を足さない",
      reason: "語彙は、期間の条件（within）を書かなければ期間で絞らない（語彙の意味 §within）",
      match: matchAggregationFacet,
    },
  },
  {
    id: "current-period",
    question: "今の期間（今月など）を含むかどうか",
    point: "whether the current period (e.g. this month) is included",
    critical: false,
    default: {
      target: "集計の要件（見出しごとの集計など、語彙の意味 §within・§groupby で確かめられた対象）",
      applies: "目録の門の判定が「集計を含む」と言っている要件。判定できない要件には当てない",
      // 語彙の意味 §within：期間で絞らなければ（月の見出しごとの既定の 6 か月でも）今の期間を含む
      value: "今の期間を含む",
      reason: "語彙は、期間の条件（within）を書かなければ期間で絞らず、今の期間を含む（語彙の意味 §within）",
      match: matchAggregationFacet,
    },
  },
  {
    id: "counted-state",
    question: "どの状態のものを数えるか",
    point: "which states of records are counted (e.g. only meetings that were actually held)",
    critical: true,
    // 重大なので既定を持たせない（Issue #408）
  },
  {
    id: "include-zero",
    question: "0 件のときも表示するかどうか",
    point: "whether items with zero results are still shown",
    critical: false,
    default: {
      target: "見出しごとの集計（語彙の意味 §groupby で確かめられた対象）",
      applies: "目録の門の判定が「集計を含む」と言っている要件。判定できない要件には当てない",
      // 語彙の意味 §groupby：値が 0 の見出しも出す（データの無い月も 0 と数える）
      value: "0 件の見出しも出す",
      reason: "語彙は、見出しごとの集計で、値が 0 の見出し（データの無い月）も出す（語彙の意味 §groupby）",
      match: matchAggregationFacet,
    },
  },
  {
    id: "editable-by",
    question: "誰が直せるか",
    point: "who may edit or delete the records afterwards",
    critical: false,
  },
];

/**
 * **集計の観点**（Issue #384）の ID（04 §3 P3 の「集計の仕方・期間・今の期間を含むか・数える状態・0 件を
 * 含むか」）。門の値が「1 − 閾値」以下の要件では、これらの観点を未解決の事項にしない。**一覧と `critical`
 * は変えない**——どの観点が門に従うかだけを、ここに別に持つ。
 */
export const CATALOG_AGGREGATION_FACET_IDS: ReadonlySet<string> = new Set([
  "aggregation",
  "period",
  "current-period",
  "counted-state",
  "include-zero",
]);

/**
 * 目録の観点の既定を、コードが判定できる事実に照らして**当てるか**を決める（Issue #408）。適用条件が
 * `match` のときだけ、値と理由を返す。`no-match`・`unknown`（判定できない）と、既定の無い観点は
 * `undefined`（閉じない）。
 */
export function catalogDefaultOf(
  facet: CatalogFacet,
  facts: FacetDefaultFacts,
): { readonly value: string; readonly reason: string } | undefined {
  const def = facet.default;
  if (def === undefined) return undefined;
  return def.match(facts) === "match" ? { value: def.value, reason: def.reason } : undefined;
}

/** 「当てはまるか」の問いの英語の文（`point` は観点の説明、`requirement` は対象の要件の文。Issue #384） */
export const CATALOG_APPLIES_QUESTION_TEXT =
  "Is `point` relevant to building `requirement`, i.e. would the app behave differently depending on how `point` is decided for this requirement?";

/** 「決まっているか」の問いの英語の文（`source` は state の原文の欄の名前。Issue #384） */
export const CATALOG_SPECIFIED_QUESTION_TEXT =
  "Does `source` or `requirement` already decide `point` for this requirement?";

/** 門の問いの英語の文（`requirement` は対象の要件の文。Issue #384） */
export const CATALOG_GATE_QUESTION_TEXT =
  "Does `requirement` ask the app to count, add up or otherwise compute a figure from records, or to show such a computed figure?";

/** 目録に照らす要件（ID と文だけでよい。要件の一覧から作る） */
export interface CatalogRequirement {
  readonly id: string;
  readonly text: string;
}

/** 目録の「決まっているか」の問いの名前の頭（問いの名前は `catalog:要件 ID:観点 ID`） */
export const CATALOG_QUESTION_PREFIX = "catalog";

/** 目録の「決まっているか」の問いの名前（要件 ID と観点 ID で決まる） */
export function catalogQuestionName(requirementId: string, facetId: string): string {
  return `${CATALOG_QUESTION_PREFIX}:${requirementId}:${facetId}`;
}

/** 目録の「当てはまるか」の問いの名前の頭（問いの名前は `catalog-applies:要件 ID:観点 ID`） */
export const CATALOG_APPLIES_QUESTION_PREFIX = "catalog-applies";

/** 目録の「当てはまるか」の問いの名前（要件 ID と観点 ID で決まる。「決まっているか」と別の頭にする） */
export function catalogAppliesQuestionName(requirementId: string, facetId: string): string {
  return `${CATALOG_APPLIES_QUESTION_PREFIX}:${requirementId}:${facetId}`;
}

/** 集計の門の問いの名前の頭（問いの名前は `catalog-gate:要件 ID`。Issue #384） */
export const CATALOG_GATE_QUESTION_PREFIX = "catalog-gate";

/** 集計の門の問いの名前（要件 ID で決まる。観点ごとではなく要件ごとに 1 つ） */
export function catalogGateQuestionName(requirementId: string): string {
  return `${CATALOG_GATE_QUESTION_PREFIX}:${requirementId}`;
}

/** 未指定だった観点 1 つ（質問の候補。04 §3 P3） */
export interface UnspecifiedFacet {
  readonly requirementId: string;
  /** 対象の要件の文（未解決の事項の文に入れる） */
  readonly requirementText: string;
  readonly facetId: string;
  /** 利用者の言葉の観点の文 */
  readonly question: string;
  readonly critical: boolean;
  /** 「決まっている」の確率（Noul の値） */
  readonly specified: number;
}

/** 判定の記録の種類（「当てはまる」か「決まっている」か、集計の門か） */
export type CatalogJudgmentKind = "applies" | "specified" | "gate";

/** 判定 1 件の記録（納品物へ残す。依頼文の全文は残さない。05 §4・U-J3） */
export interface CatalogJudgment {
  readonly questionId: string;
  /** どの問いの記録か（「当てはまる」か「決まっている」か、集計の門か） */
  readonly kind: CatalogJudgmentKind;
  /**
   * 問いの確率（Noul の値）。**不明のときは `null`**——答えが無い・Noul でない答え・0〜1 の外の値は、
   * 値 0 と区別して「不明」にする（集計の門。Issue #384）。
   */
  readonly value: number | null;
  readonly model: string;
  readonly answeredBy: string;
}

/**
 * 目録が点検した 1 つの対象（要件 × 観点）の結果（Issue #419）。値は有限の 4 つ——「当てはまらない」
 * （その観点がその要件に関係しない）・「決まっている」（依頼か答えで指定されている）・「開いている」
 * （指定されておらず、答えで作るものが変わる）・「判定不明」（判定が欠け・Noul 以外・非有限・0〜1 の外
 * で、確定できない）。**「不明」を値 0 と区別する**（#384 のまま）。
 */
export const CATALOG_TARGET_STATUSES = ["当てはまらない", "決まっている", "開いている", "判定不明"] as const;
export type CatalogTargetStatus = (typeof CATALOG_TARGET_STATUSES)[number];

/** 目録が点検した対象 1 つ（要件 ID・観点 ID・結果。Issue #419） */
export interface CatalogTarget {
  readonly requirementId: string;
  readonly facetId: string;
  readonly status: CatalogTargetStatus;
}

/**
 * 事項の行があるかを引くための、要件 ID と観点 ID の組（Issue #1021）。**素のデータだけ**である。
 */
export interface CatalogRowRef {
  readonly requirementId: string;
  readonly facetId: string;
}

/**
 * 既定を当てる前に系統の祖先を見る判定の入力（Issue #1021）。**素のデータだけ**を受ける。
 *
 * `lineage` は系統の要件 ID の並びで、**親を先頭に近い順**（要件自身は含めない）。`statuses` は初回と
 * 差分の目録が点検した判定の控え、`rows` は「その要件 × 観点に事項の行があるか」の集合である。
 */
export interface AncestorDefaultInput {
  readonly requirementId: string;
  readonly facetId: string;
  /** 系統の要件 ID（親を先頭に近い順。要件自身は含めない） */
  readonly lineage: readonly string[];
  /** 要件 × 観点の判定の控え（初回と差分の両方。Issue #1021） */
  readonly statuses: readonly InheritFacetCatalogTarget[];
  /** その要件 × 観点に事項の行があるかの集合 */
  readonly rows: readonly CatalogRowRef[];
}

/**
 * 系統の祖先を見た結果（Issue #1021）。`suppress` は既定を当てない（`ancestorRequirementId` が根拠の
 * 祖先）、`stopped-unknown` は「判定不明」で止めて今までどおり既定を当てる（`stoppedUnknown` が 1）、
 * `none` は規則を働かせない。
 */
export interface AncestorDefaultOutcome {
  readonly verdict: "suppress" | "stopped-unknown" | "none";
  /** 既定を当てない根拠の祖先の要件 ID（`suppress` のときだけ） */
  readonly ancestorRequirementId?: string;
  /** 判定不明で止めた数（`stopped-unknown` のとき 1、それ以外は 0） */
  readonly stoppedUnknown: number;
}

/**
 * 近い要件から系統をたどり、既定を当てる前に祖先の判定を見る（**純粋な関数**。Issue #1021）。同じ入力から
 * 同じ結果になる。規則は次の順で決まる。
 *
 *   - その観点の事項の行がある → 止める（規則は働かない。近い方が勝つ）
 *   - 行が無く、判定が「決まっている」 → **既定を当てない**（その祖先の要件 ID を返す）
 *   - 行が無く、判定が「判定不明」 → 止める（規則は働かない。止めた数を 1 にする）
 *   - 行が無く、判定が「開いている」 → 止める（規則は働かない）
 *   - 行が無く、判定が「当てはまらない」か点検していない → 1 つ上へ進む
 *   - 系統の終わり・循環 → 規則は働かない
 */
export function ancestorDefaultOutcome(input: AncestorDefaultInput): AncestorDefaultOutcome {
  const statusByKey = new Map<string, CatalogTargetStatus>();
  for (const row of input.statuses) {
    statusByKey.set(ancestorDefaultKeyOf(row.requirementId, row.facetId), row.status);
  }
  const rowKeys = new Set(input.rows.map((row) => ancestorDefaultKeyOf(row.requirementId, row.facetId)));
  // 辿り始めの要件と既に通った要件は 2 度見ない（循環で止まる）
  const seen = new Set<string>([input.requirementId]);
  for (const requirementId of input.lineage) {
    if (seen.has(requirementId)) return { verdict: "none", stoppedUnknown: 0 };
    seen.add(requirementId);
    const key = ancestorDefaultKeyOf(requirementId, input.facetId);
    if (rowKeys.has(key)) return { verdict: "none", stoppedUnknown: 0 };
    const status = statusByKey.get(key);
    if (status === "決まっている") {
      return { verdict: "suppress", ancestorRequirementId: requirementId, stoppedUnknown: 0 };
    }
    if (status === "判定不明") return { verdict: "stopped-unknown", stoppedUnknown: 1 };
    if (status === "開いている") return { verdict: "none", stoppedUnknown: 0 };
    // 「当てはまらない」か点検していない → 1 つ上へ
  }
  return { verdict: "none", stoppedUnknown: 0 };
}

/** 要件 × 観点の鍵（`\u0000` は ID に現れない区切り。Issue #1021） */
function ancestorDefaultKeyOf(requirementId: string, facetId: string): string {
  return `${requirementId}\u0000${facetId}`;
}

/**
 * 系統の行 1 つ（要件 × 観点）の、答えの根拠（Issue #1043）。`answerId` は答えで解けていればその答えの ID、
 * 答えで解けていなければ `null`（開いている行・既定・依頼文・D:ancestor で閉じた行・それらを引き継いだ行）。
 */
export interface AncestorAnsweredRow {
  readonly requirementId: string;
  readonly facetId: string;
  readonly answerId: string | null;
}

/**
 * 系統の答えで重大な観点を閉じるかの判定の入力（Issue #1043）。**素のデータだけ**を受ける。
 */
export interface AncestorAnsweredInput {
  readonly requirementId: string;
  readonly facetId: string;
  /** 系統の要件 ID（親を先頭に近い順。要件自身は含めない） */
  readonly lineage: readonly string[];
  /** 要件 × 観点の判定の控え（初回と差分の両方。Issue #1021） */
  readonly statuses: readonly InheritFacetCatalogTarget[];
  /** その要件 × 観点の行と、答えの根拠（Issue #1043） */
  readonly rows: readonly AncestorAnsweredRow[];
  /** 答えの要件の ID（コードが持つ対応から渡す。ID の字面から推測しない） */
  readonly answerRequirementIds: readonly string[];
  /** 今の答えが閉じた要件の ID（#1016・#1032 と同じ除外） */
  readonly closedRequirementIds: readonly string[];
  /** 今の答えの主の事項が `contradicts-answer` か */
  readonly contradictsAnswer: boolean;
}

/**
 * 系統の答えで重大な観点を閉じるかの判定の結果（Issue #1043）。`close` のときだけ、近い答えの要件 X の ID と
 * 条件 3 の答えの ID を返す。
 */
export interface AncestorAnsweredOutcome {
  readonly verdict: "close" | "none";
  /** 近い答えの要件 X の ID（`close` のときだけ） */
  readonly nearestRequirementId?: string;
  /** 条件 3 の答えの ID（`close` のときだけ） */
  readonly answerId?: string;
}

/**
 * 系統の答えで重大な観点を閉じるかを決める（**純粋な関数**。Issue #1043）。同じ入力から同じ結果になる。
 * 条件は次の 5 つで、全部そろったときだけ `close` を返す（条件 1 は呼ぶ側が確かめる——重大な観点が
 * 差分の目録で開き、B-1 が引き継がなかったこと）。
 *
 *   2. 系統を近い順に見て、最初に止まるのが「その観点の行が無く、判定が決まっている」**答えの要件** X である。
 *      「当てはまらない」と未点検は 1 つ上へ進む。先に行・「判定不明」・「開いている」・依頼文の要件の
 *      「決まっている」に当たれば閉じない
 *   3. X より上で最初に見つかるその観点の行が、**利用者の答え**で解けている。間の「決まっている」
 *      「当てはまらない」・未点検は上へ進み、行の無い「判定不明」「開いている」で止まれば閉じない
 *   4. 今の答えが閉じた要件が 1 つ（#1016・#1032 と同じ除外）
 *   5. 今の答えの主の事項が `contradicts-answer` ではない
 */
export function ancestorAnsweredOutcome(input: AncestorAnsweredInput): AncestorAnsweredOutcome {
  // 条件 4：今の答えが閉じた要件が 1 つ（#1016・#1032 と同じ除外）
  if (input.closedRequirementIds.length > 1) return { verdict: "none" };
  // 条件 5：今の答えの主の事項が `contradicts-answer` ではない
  if (input.contradictsAnswer) return { verdict: "none" };

  const statusByKey = new Map<string, CatalogTargetStatus>();
  for (const row of input.statuses) {
    statusByKey.set(ancestorDefaultKeyOf(row.requirementId, row.facetId), row.status);
  }
  const answerRequirementIds = new Set(input.answerRequirementIds);
  // 行の索引（同じ要件 × 観点に 2 つ以上あれば、数えない行として扱う）
  const rowsByKey = new Map<string, AncestorAnsweredRow[]>();
  for (const row of input.rows) {
    const key = ancestorDefaultKeyOf(row.requirementId, row.facetId);
    const list = rowsByKey.get(key);
    if (list === undefined) rowsByKey.set(key, [row]);
    else list.push(row);
  }
  const rowAt = (requirementId: string): AncestorAnsweredRow | "duplicated" | undefined => {
    const list = rowsByKey.get(ancestorDefaultKeyOf(requirementId, input.facetId));
    if (list === undefined) return undefined;
    if (list.length > 1) return "duplicated";
    return list[0];
  };

  // 条件 2：系統を近い順に見て、最初に止まるのが「行が無く、判定が決まっている」答えの要件 X
  const seen = new Set<string>([input.requirementId]);
  let xIndex = -1;
  for (let index = 0; index < input.lineage.length; index += 1) {
    const requirementId = input.lineage[index] as string;
    if (seen.has(requirementId)) return { verdict: "none" };
    seen.add(requirementId);
    if (rowAt(requirementId) !== undefined) return { verdict: "none" };
    const status = statusByKey.get(ancestorDefaultKeyOf(requirementId, input.facetId));
    if (status === "決まっている") {
      if (!answerRequirementIds.has(requirementId)) return { verdict: "none" };
      xIndex = index;
      break;
    }
    if (status === "判定不明" || status === "開いている") return { verdict: "none" };
    // 「当てはまらない」か未点検 → 1 つ上へ
  }
  if (xIndex < 0) return { verdict: "none" };
  const nearestRequirementId = input.lineage[xIndex] as string;

  // 条件 3：X より上で最初に見つかるその観点の行が、利用者の答えで解けている
  for (let index = xIndex + 1; index < input.lineage.length; index += 1) {
    const requirementId = input.lineage[index] as string;
    if (seen.has(requirementId)) return { verdict: "none" };
    seen.add(requirementId);
    const row = rowAt(requirementId);
    if (row !== undefined) {
      if (row === "duplicated" || row.answerId === null) return { verdict: "none" };
      return { verdict: "close", nearestRequirementId, answerId: row.answerId };
    }
    const status = statusByKey.get(ancestorDefaultKeyOf(requirementId, input.facetId));
    if (status === "判定不明" || status === "開いている") return { verdict: "none" };
    // 「決まっている」「当てはまらない」・未点検 → 上へ進む
  }
  return { verdict: "none" };
}

/**
 * 祖先で既定が閉じた観点を、答えの要件の上で洗い出しが開き直したときに、聞かずに既にある既定の決定で
 * 閉じる観点の ID（Issue #1051）。目録の一覧の「既定があり、重大でない」の 3 つと一致することを試験で
 * 固定する——表が増えても、黙って広がらない。
 */
export const ROOT_DEFAULT_CLOSURE_FACET_IDS = ["period", "current-period", "include-zero"] as const;

/**
 * 系統の要件 × 観点の行の種類（有限。Issue #1051）。判別の順は 1〜6 の順——祖先の文で閉じた行・依頼文で
 * 閉じた行・答えで閉じた行・既定で閉じた行・引き継いだ行／この規則で閉じた行・開いている行。
 */
export const ROOT_DEFAULT_ROW_KINDS = [
  "closed-by-ancestor",
  "closed-by-source",
  "closed-by-answer",
  "closed-by-default",
  "inherit",
  "closed-by-root-default",
  "open",
] as const;
export type RootDefaultRowKind = (typeof ROOT_DEFAULT_ROW_KINDS)[number];

/** 行の種類を分けるときの事実（**素のデータだけ**。Issue #1051） */
export interface RootDefaultRowFacts {
  /** 系統の祖先の文で閉じた行（`closedByAncestors`）か */
  readonly closedByAncestor: boolean;
  /** 依頼文で閉じた行（`closedBySource`）か */
  readonly closedBySource: boolean;
  /** 答えで閉じた行（`resolution.answer_id` がある、または引き継ぎの表の `answerId` が null でない）か */
  readonly closedByAnswer: boolean;
  /** 既定で閉じた行（`closedByDefaults`）か */
  readonly closedByDefault: boolean;
  /** 引き継ぎの表（`inheritedFacetTable`）にある行か */
  readonly inherited: boolean;
  /** この規則で閉じた行か */
  readonly closedByRootDefault: boolean;
}

/**
 * 系統の要件 × 観点の行を、次の順で 1 つの種類に分ける（**純粋な関数**。Issue #1051）。ID の字面・文は
 * 読まない。1. 祖先の文で閉じた行 → 2. 依頼文で閉じた行 → 3. 答えで閉じた行 → 4. 既定で閉じた行 →
 * 5. 引き継いだ行（この規則で閉じた行も 1 つ上へ進む）→ 6. 開いている行（それ以外）。
 */
export function rootDefaultRowKindOf(facts: RootDefaultRowFacts): RootDefaultRowKind {
  if (facts.closedByAncestor) return "closed-by-ancestor";
  if (facts.closedBySource) return "closed-by-source";
  if (facts.closedByAnswer) return "closed-by-answer";
  if (facts.closedByDefault) return "closed-by-default";
  if (facts.inherited) return "inherit";
  if (facts.closedByRootDefault) return "closed-by-root-default";
  return "open";
}

/**
 * 系統の要件 × 観点の行 1 つ（**素のデータだけ**。Issue #1051）。`kind` は `rootDefaultRowKindOf` の結果、
 * 既定で閉じた行だけが `decisionId` と `value` を持つ。対象の要件そのものの例外の判定に使うため、この往復の
 * B-1 が引き継いだ行は `inheritedThisRound`・`inheritedAnswerId`・`rowValue` を持つ。
 */
export interface RootDefaultClosureRow {
  readonly requirementId: string;
  readonly facetId: string;
  readonly kind: RootDefaultRowKind;
  /** 既定で閉じた行の、既にある決定の ID（`kind` が `closed-by-default` のとき） */
  readonly decisionId?: string;
  /** 既定で閉じた行の、既定の値（`kind` が `closed-by-default` のとき） */
  readonly value?: string;
  /** この往復の B-1 が引き継いだ行か */
  readonly inheritedThisRound?: boolean;
  /** 引き継いだ行の答えの ID（答えの引き継ぎなら非 null） */
  readonly inheritedAnswerId?: string | null;
  /** 引き継いだ行の値（対象の要件の例外で既定の値と比べる） */
  readonly rowValue?: string;
}

/** 答えが閉じた行 1 つ（対象の要件 ID・観点 ID。観点を持たない行は `facetId` が `null`。Issue #1051） */
export interface RootDefaultAnswerClosedRow {
  readonly requirementId: string | null;
  readonly facetId: string | null;
}

/** 洗い出しが申告した関係（`SurfaceRelation` と同じ 4 値。Issue #1051） */
export type RootDefaultRelation = "new" | "same-as-answer" | "contradicts-answer" | "unclear";

/** 祖先で既定が閉じた観点を、答えの要件の上で聞き直さず既定で閉じるかの判定の入力（**素のデータだけ**。Issue #1051） */
export interface RootDefaultClosureInput {
  /** 対象の要件（答え由来の要件） */
  readonly requirementId: string;
  readonly facetId: string;
  /** 前の答えとの関係（4 値） */
  readonly relation: RootDefaultRelation;
  /** 対象が答え由来の要件なら、その答えの ID（そうでなければ `null`） */
  readonly answerId: string | null;
  /** その答えが閉じた要件の ID（#1016・#1032 と同じ除外） */
  readonly closedRequirementIds: readonly string[];
  /** 系統の要件 ID（親を先頭に近い順。要件自身は含めない。Issue #1021 の `answerRequirementLineage`） */
  readonly lineage: readonly string[];
  /** 要件 × 観点の判定の控え（初回と差分の両方） */
  readonly statuses: readonly InheritFacetCatalogTarget[];
  /** 系統の要件 × 観点の行（対象の要件の行も含む） */
  readonly rows: readonly RootDefaultClosureRow[];
  /** 関係が `same-as-answer` のときの、答えの ID が閉じた行 */
  readonly answerClosedRows?: readonly RootDefaultAnswerClosedRow[];
  /** 系統の照合（Issue #938 の `check`）が `failed` か */
  readonly relationCheckFailed?: boolean;
}

/** 祖先で既定が閉じた観点を、既定で閉じるときの結果（既にある既定の決定。Issue #1051） */
export interface RootDefaultClosureOutcome {
  /** 見つけた既定の決定の ID（既にある決定を使う。新しい決定は作らない） */
  readonly decisionId: string;
  /** 既定で閉じた行の要件 ID */
  readonly requirementId: string;
  /** 既定で閉じた行の既定の値 */
  readonly value: string;
}

/**
 * 祖先で既定が閉じた観点を、答えの要件の上で洗い出しが開き直したときに、聞き直さず既定で閉じるかを
 * 決める（**純粋な関数**。Issue #1051）。同じ入力から同じ結果になる。次の条件が全部そろったときだけ、
 * 見つけた既にある既定の決定の ID を返す。
 *
 *   1. 観点が、既定があり重大でない 3 つの観点（期間・今の期間・0 件）のどれか
 *   2. 前の答えとの関係が `new` か `same-as-answer`（`contradicts-answer`・`unclear` は閉じない）
 *   3. 対象が答えの要件で、その答えが閉じた要件が 1 つ以下
 *   4. 系統の祖先を近い順に見て、最初に見つかるその観点の行が既定で閉じた行（既定を引き継いだ行・
 *      この規則で閉じた行は 1 つ上へ進む。行が無いときは判定で決め、「決まっている」「判定不明」
 *      「開いている」で止まる）
 *   5. 関係が `same-as-answer` のときは、さらに系統の照合が `failed` でなく、その答えが閉じた行の
 *      どれも、観点の ID を持たない行でも同じ観点の行でもない
 *   6. 対象の要件そのものの、その観点の判定が「決まっている」でも「判定不明」でもない
 *
 * 対象の要件そのものに、その観点の行が 1 つでもあれば閉じない。例外は、この往復の B-1 が引き継いだ行が
 * 1 つだけで、答えの引き継ぎではなく、その値が系統で見つけた既定の値と同じときだけである。
 */
export function rootDefaultClosureOutcome(
  input: RootDefaultClosureInput,
): RootDefaultClosureOutcome | undefined {
  // 条件 1：既定があり重大でない 3 つの観点
  if (!(ROOT_DEFAULT_CLOSURE_FACET_IDS as readonly string[]).includes(input.facetId)) return undefined;
  // 条件 2：前の答えとの関係が new か same-as-answer
  if (input.relation !== "new" && input.relation !== "same-as-answer") return undefined;
  // 条件 3：対象が答えの要件で、その答えが閉じた要件が 1 つ以下
  if (input.answerId === null || input.closedRequirementIds.length > 1) return undefined;

  const statusByKey = new Map<string, CatalogTargetStatus>();
  for (const row of input.statuses) {
    statusByKey.set(ancestorDefaultKeyOf(row.requirementId, row.facetId), row.status);
  }
  const rowsByKey = new Map<string, RootDefaultClosureRow[]>();
  for (const row of input.rows) {
    const key = ancestorDefaultKeyOf(row.requirementId, row.facetId);
    const list = rowsByKey.get(key);
    if (list === undefined) rowsByKey.set(key, [row]);
    else list.push(row);
  }

  // 条件 4：系統の祖先を近い順に見て、最初に見つかる行を分ける
  const seen = new Set<string>([input.requirementId]);
  let found: RootDefaultClosureOutcome | undefined;
  for (const requirementId of input.lineage) {
    if (seen.has(requirementId)) return undefined;
    seen.add(requirementId);
    const key = ancestorDefaultKeyOf(requirementId, input.facetId);
    const atKey = rowsByKey.get(key) ?? [];
    // 同じ要件 × 観点に、ID を問わず行が 2 つ以上あれば止まる
    if (atKey.length >= 2) return undefined;
    if (atKey.length === 1) {
      const row = atKey[0] as RootDefaultClosureRow;
      if (row.kind === "closed-by-default") {
        if (row.decisionId === undefined || row.value === undefined) return undefined;
        found = { decisionId: row.decisionId, requirementId, value: row.value };
        break;
      }
      // 既定を引き継いだ行・この規則で閉じた行は 1 つ上へ進む
      if (row.kind === "inherit" || row.kind === "closed-by-root-default") continue;
      // 祖先・依頼文・答えで閉じた行と、開いている行で止まる
      return undefined;
    }
    // 行が無いときは判定で決める
    const status = statusByKey.get(key);
    if (status === "決まっている" || status === "判定不明" || status === "開いている") return undefined;
    // 「当てはまらない」・未点検 → 1 つ上へ
  }
  if (found === undefined) return undefined;

  // 対象の要件そのものの行（状態は問わない）。例外は、この往復の B-1 が引き継いだ行が 1 つだけで、
  // 答えの引き継ぎではなく、その値が系統で見つけた既定の値と同じときだけ
  const targetKey = ancestorDefaultKeyOf(input.requirementId, input.facetId);
  const targetRows = rowsByKey.get(targetKey) ?? [];
  if (targetRows.length >= 2) return undefined;
  if (targetRows.length === 1) {
    const row = targetRows[0] as RootDefaultClosureRow;
    const exception =
      row.kind === "inherit" &&
      row.inheritedThisRound === true &&
      (row.inheritedAnswerId ?? null) === null &&
      row.rowValue === found.value;
    if (!exception) return undefined;
  }

  // 条件 5：関係が same-as-answer のとき
  if (input.relation === "same-as-answer") {
    if (input.relationCheckFailed === true) return undefined;
    for (const row of input.answerClosedRows ?? []) {
      if (row.facetId === null || row.facetId === input.facetId) return undefined;
    }
  }

  // 条件 6：対象の要件そのものの判定が「決まっている」でも「判定不明」でもない
  const targetStatus = statusByKey.get(targetKey);
  if (targetStatus === "決まっている" || targetStatus === "判定不明") return undefined;

  return found;
}

/**
 * 目録が点検した対象 1 つの、判定の生の値（Issue #1007）。**判定が得られなかった値は `null`** で、値 0 と
 * 区別する。洗い出しへ渡す `reviewed`（`CatalogTarget`）とは**別の並び**にする——`reviewed` は要求の
 * 材料として LLM へ送るので、欄を足すと要求のバイト列が変わる。
 */
export interface CatalogTraceTarget {
  readonly requirementId: string;
  readonly facetId: string;
  /** 集計の門の値（不明は `null`） */
  readonly gate: number | null;
  /** 「当てはまるか」の値（不明は `null`） */
  readonly applies: number | null;
  /** 「決まっているか」の値（不明は `null`） */
  readonly specified: number | null;
  readonly status: CatalogTargetStatus;
}

/** 目録の判定の結果 */
export interface CatalogResult {
  /** 指定されていない観点（当てはまるかつ閾値より低いものだけ）。要件の順・観点の順に並ぶ */
  readonly unspecified: readonly UnspecifiedFacet[];
  readonly judgments: readonly CatalogJudgment[];
  /**
   * 目録が点検した対象の一覧（要件 × 観点 と結果。Issue #419）。**許可の表の既定の適用は含めない**
   * ——既定で閉じるのは呼ぶ側（`runPlan`）の仕事である。要件の順・観点の順に並ぶ。
   */
  readonly reviewed: readonly CatalogTarget[];
  /**
   * 点検した対象ごとの判定の生の値（Issue #1007）。要件の順・観点の順に並ぶ。要件が 1 件も無いときは
   * 持たない（`reviewed` などと同じ空の結果）。
   */
  readonly trace?: readonly CatalogTraceTarget[];
}

/** 目録の判定が受け取るもの */
export interface CatalogInput {
  /** 目録に照らす要件（ID と文） */
  readonly requirements: readonly CatalogRequirement[];
  /** 判定の口（Jev・LLM・偽物。試験は偽物を差し込む） */
  readonly judge: Judge;
  /**
   * 依頼文（原文。Issue #376）。「決まっているか」は、依頼で指定されているかを見るので、原文を state に
   * 入れて聞く（要件の文だけでは、依頼で決まっているかを判定できないため）。
   */
  readonly source: string;
  /** 「決まっている」と見なす確率の閾値（これ**未満**は未指定） */
  readonly threshold: number;
}

/** Noul の答えから値を取り出す（答えが無い・種類が違うときは 0。「当てはまる」「決まっている」用） */
function noulValue(answer: JudgeAnswer | undefined): number {
  return answer !== undefined && answer.kind === "noul" ? answer.noul : 0;
}

/**
 * 検証した Noul の値（答えが無い・Noul でない・数でない・0〜1 の外は「不明」）。**欠けを 0 にする
 * `noulValue` とは別**——不明を値 0 と区別する（Issue #384）。
 */
export type JudgmentValue = { readonly kind: "known"; readonly value: number } | { readonly kind: "unknown" };

/**
 * 答えから、検証した Noul の値を取り出す（Issue #384）。**欠けを 0 にする `noulValue` は門と一覧には
 * 使わない**——答えが無い・Noul でない答え・数でない値・0〜1 の外の値は、値 0 と区別して「不明」にする。
 * 不明のときは門を開けて（今までどおり扱って）取りこぼしを避ける。
 */
export function judgmentValue(answer: JudgeAnswer | undefined): JudgmentValue {
  if (answer === undefined || answer.kind !== "noul") return { kind: "unknown" };
  const value = answer.noul;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    return { kind: "unknown" };
  }
  return { kind: "known", value };
}

/**
 * 目録が点検した 1 つの対象（要件 × 観点）の結果を、閾値と門の閉じに照らして**1 か所で**決める
 * （Issue #419）。優先の順は既存の目録の条件（閾値・門の閉じ）と同じにする。
 *
 *   - 集計の観点は、門の判定が不明なら「判定不明」（適用そのものを確定できない）、門がはっきり閉じて
 *     いれば（`1 − 閾値` 以下）「当てはまらない」
 *   - 当てはまりの判定が不明なら「判定不明」、閾値未満なら「当てはまらない」
 *   - 決まっているかの判定が不明なら「判定不明」、閾値以上なら「決まっている」、未満なら「開いている」
 */
export function catalogTargetStatus(input: {
  readonly aggregation: boolean;
  readonly gate: JudgmentValue;
  readonly applies: JudgmentValue;
  readonly specified: JudgmentValue;
  readonly threshold: number;
}): CatalogTargetStatus {
  if (input.aggregation) {
    if (input.gate.kind === "unknown") return "判定不明";
    if (input.gate.value <= 1 - input.threshold) return "当てはまらない";
  }
  if (input.applies.kind === "unknown") return "判定不明";
  if (input.applies.value < input.threshold) return "当てはまらない";
  if (input.specified.kind === "unknown") return "判定不明";
  return input.specified.value < input.threshold ? "開いている" : "決まっている";
}

/**
 * 語彙の決めどころの目録を、要件ごとに Noul で一度に聞く（04 §3 P3・05 §3・E4・Issue #366・#384）。
 * 要件ごとに集計の門を 1 つ、要件 × 観点ごとに「当てはまるか」と「決まっているか」の 2 つを、同じ 1 回の
 * 呼び出しで聞く。**当てはまる確率が閾値以上で、かつ決まっている確率が閾値未満の観点だけ**を `unspecified`
 * にする。ただし、門の値が「1 − 閾値」以下（はっきり集計を含まない）の要件では、**集計の観点**を未解決の
 * 事項にしない（直せる人は、門によらず当てはまりで決める）。要件が 1 つも無ければ判定を呼ばない。
 */
export async function runCatalog(input: CatalogInput): Promise<CatalogResult> {
  const questions: Record<string, JudgeQuestion> = {};
  for (const requirement of input.requirements) {
    // 集計の門（Issue #384）。要件ごとに 1 つ、頭を `catalog-gate:要件 ID` にした問いで聞く。
    questions[catalogGateQuestionName(requirement.id)] = {
      kind: "noul",
      instructions: {
        requirement: requirement.text,
        question: CATALOG_GATE_QUESTION_TEXT,
      },
      criteria: { yes: "集計を含む", no: "集計を含まない" },
    };
    for (const facet of CATALOG_FACETS) {
      // 問いの名前（`catalog:要件 ID:観点 ID`）だけで対象を区別しても、Jev は名前を読まない。だから
      // **問いの `instructions` に対象の要件の文と観点の説明を載せ**、問いの文は英語にする（Issue #376）。
      questions[catalogAppliesQuestionName(requirement.id, facet.id)] = {
        kind: "noul",
        instructions: {
          requirement: requirement.text,
          point: facet.point,
          question: CATALOG_APPLIES_QUESTION_TEXT,
        },
        criteria: { yes: "当てはまる（関係する）", no: "当てはまらない（関係しない）" },
      };
      questions[catalogQuestionName(requirement.id, facet.id)] = {
        kind: "noul",
        instructions: {
          requirement: requirement.text,
          point: facet.point,
          question: CATALOG_SPECIFIED_QUESTION_TEXT,
        },
        criteria: { yes: "決まっている（指定されている）", no: "決まっていない（指定されていない）" },
      };
    }
  }
  if (input.requirements.length === 0) return { unspecified: [], judgments: [], reviewed: [] };

  // state には、問いをまたいで共通に要るものだけを残す（対象の文は問いの欄に載せた。Issue #376）。
  // 「決まっているか」は依頼で指定されているかを見るので、原文を state に入れて渡す。
  const state = {
    source: input.source,
    requirements: input.requirements.map((requirement) => ({ id: requirement.id, text: requirement.text })),
  };
  const response = await input.judge.judge({ state, questions });

  const unspecified: UnspecifiedFacet[] = [];
  const judgments: CatalogJudgment[] = [];
  // 点検した対象の一覧（要件 × 観点 と結果。Issue #419）
  const reviewed: CatalogTarget[] = [];
  // 点検した対象ごとの判定の生の値（Issue #1007。`reviewed` とは別の並び）
  const trace: CatalogTraceTarget[] = [];
  for (const requirement of input.requirements) {
    const gateName = catalogGateQuestionName(requirement.id);
    const gate = judgmentValue(response.answers[gateName]);
    // 門の判定も記録に残す。不明のときは値 `null` にして、値 0 と区別する（Issue #384）
    judgments.push({
      questionId: gateName,
      kind: "gate",
      value: gate.kind === "known" ? gate.value : null,
      model: response.model,
      answeredBy: response.answeredBy,
    });
    // 門の値が「1 − 閾値」以下（はっきり集計を含まない）の要件では、集計の観点を未解決にしない（Issue #384）
    const gateClosed = gate.kind === "known" && gate.value <= 1 - input.threshold;
    for (const facet of CATALOG_FACETS) {
      const appliesName = catalogAppliesQuestionName(requirement.id, facet.id);
      const specifiedName = catalogQuestionName(requirement.id, facet.id);
      const applies = noulValue(response.answers[appliesName]);
      const specified = noulValue(response.answers[specifiedName]);
      judgments.push({
        questionId: appliesName,
        kind: "applies",
        value: applies,
        model: response.model,
        answeredBy: response.answeredBy,
      });
      judgments.push({
        questionId: specifiedName,
        kind: "specified",
        value: specified,
        model: response.model,
        answeredBy: response.answeredBy,
      });
      // 点検した対象の一覧に、要件 × 観点 の結果を加える（欠け・Noul 以外・非有限・0〜1 の外は
      // 値 0 と区別して「判定不明」にする。Issue #419）
      const appliesJudgment = judgmentValue(response.answers[appliesName]);
      const specifiedJudgment = judgmentValue(response.answers[specifiedName]);
      const status = catalogTargetStatus({
        aggregation: CATALOG_AGGREGATION_FACET_IDS.has(facet.id),
        gate,
        applies: appliesJudgment,
        specified: specifiedJudgment,
        threshold: input.threshold,
      });
      reviewed.push({
        requirementId: requirement.id,
        facetId: facet.id,
        status,
      });
      // 判定の生の値も残す（不明は null。Issue #1007）
      trace.push({
        requirementId: requirement.id,
        facetId: facet.id,
        gate: gate.kind === "known" ? gate.value : null,
        applies: appliesJudgment.kind === "known" ? appliesJudgment.value : null,
        specified: specifiedJudgment.kind === "known" ? specifiedJudgment.value : null,
        status,
      });
      // 集計を含まないと分かっている要件では、集計の観点を未解決の事項にしない（Issue #384）
      if (gateClosed && CATALOG_AGGREGATION_FACET_IDS.has(facet.id)) continue;
      // 当てはまらない観点は、決まっていなくても未解決の事項にしない（Issue #366）
      if (applies >= input.threshold && specified < input.threshold) {
        unspecified.push({
          requirementId: requirement.id,
          requirementText: requirement.text,
          facetId: facet.id,
          question: facet.question,
          critical: facet.critical,
          specified,
        });
      }
    }
  }
  return { unspecified, judgments, reviewed, trace };
}

/**
 * 未指定の観点を、未解決の事項（`open_issues` の 1 件）に写す（04 §4）。ID は問いの名前から作る。
 * 文には、対象の要件の ID と文を先に置き、観点の文を続ける（Issue #366）。
 * `resolution` は付けない（まだ閉じていない）。
 */
export function catalogOpenIssue(facet: UnspecifiedFacet): {
  readonly id: string;
  readonly text: string;
  readonly critical: boolean;
  readonly status: "open";
} {
  return {
    id: `OI:${catalogQuestionName(facet.requirementId, facet.facetId)}`,
    text: `要件 ${facet.requirementId}「${facet.requirementText}」について：${facet.question}`,
    critical: facet.critical,
    status: "open",
  };
}

// ── 答えから生まれた要件の引き継ぎ（04 §3 P4・§6 の 1・Issue #461）──────────────
//
// 差分の点検（#434）は、P5 で答えから増えた要件 `R:A:Qn-m` を目録に掛ける。目録は要件の文だけで
// 「決まっているか」を判定するので、その答えが決めたばかりの観点や、親の要件で答え・依頼文・既定で
// 決まっている観点を「未指定」と判定し、コードが開き直してしまう（連鎖）。
//
// ここでは、**コードが持つ対応と、一意に引けた根拠だけ**で引き継ぐ観点を決める（**純粋な関数**）。
// 答え → 解決した事項の集合 → コード作の目録の事項の対応 → 要件と観点 → 元の解決の根拠と値、を辿る。
// 対応が無い・一意でない・根拠が引けないものは1つも引き継がない。**Plan の実行の型は持ち込まない**。
//
// 種類 (a)〜(d)：
//   (a) 答えが解いた観点（親の事項がコード作の目録の事項で、この答えで一意に解けた）
//   (b) 答え／依頼文で解いた観点（親の要件で resolved の観点の根拠が答えの入力か依頼文の記録）
//   (c) 既定（親の要件で resolved の観点の根拠が既定の記録）
//   (d) 親が引き継いだ観点（親の要件で resolved の観点の根拠が引き継ぎの表）
//
// 根拠と値が一意に取れない──欠落（resolved なのに根拠が無い・参照先が無い）・複数（同じ ID の行が
// 2 行以上・参照先が 2 つ以上）・不一致（記録の観点と対応表の観点が違う）──は引き継がず、分類と件数で
// 報告する。open の観点・目録が開かなかった観点・対応表に無い観点は引き継がない（数えない）。

/** 引き継ぐ観点の種類（(a)〜(d)。Issue #461） */
export const INHERIT_FACET_KINDS = ["a", "b", "c", "d"] as const;
export type InheritFacetKind = (typeof INHERIT_FACET_KINDS)[number];

/**
 * 引き継ぎの入口の種類（有限の 2 つ。Issue #1016）。問いの主の事項が洗い出し（`surface`）か
 * 申告の点検（`surface-check`）の事項のときだけ、その対象の要件を親にする（穴 1）。
 */
export const INHERIT_FACET_ENTRANCES = ["surface", "surface-check"] as const;
export type InheritFacetEntrance = (typeof INHERIT_FACET_ENTRANCES)[number];

/** 根拠が引けず引き継がなかった分類（欠落・複数・不一致。Issue #461） */
export const INHERIT_FACET_MISSES = ["missing", "multiple", "mismatch"] as const;
export type InheritFacetMissKind = (typeof INHERIT_FACET_MISSES)[number];

/** 引き継ぎの判定に使う、事項の行（ID・状態・解決の根拠。同じ ID の行は複数あり得る。Issue #461） */
export interface InheritFacetIssueRow {
  readonly id: string;
  readonly status: string;
  readonly resolution?: {
    readonly answer_id?: string;
    readonly decision_id?: string;
    readonly reason?: string;
  };
}

/** コード作の目録の事項の対応（事項 ID → 要件 ID・観点 ID。Issue #461） */
export interface InheritFacetCatalogEntry {
  readonly issueId: string;
  readonly requirementId: string;
  readonly facetId: string;
}

/**
 * 既定で閉じた記録の 1 行（引き継ぎの分類に使う。値はコードの定数。Issue #461）。**閉じたときに実際に
 * 作った決定の ID を保持する**——行の根拠が別の決定を指していないかを、記録との対応で確かめるため。
 */
export interface InheritFacetDefaultClosure {
  readonly issueId: string;
  readonly facetId: string;
  readonly decisionId: string;
  readonly value: string;
}

/** 依頼文で閉じた記録の 1 行（引き継ぎの分類に使う。値は決めた中身。実際の決定の ID を保持する。Issue #461） */
export interface InheritFacetSourceClosure {
  readonly issueId: string;
  readonly decisionId: string;
  readonly value: string;
}

/** それまでの引き継ぎの表の 1 行（親が引き継いだ観点。Issue #461） */
export interface InheritFacetPrevious {
  readonly issueId: string;
  readonly requirementId: string;
  readonly facetId: string;
  readonly decisionId: string;
  readonly value: string;
  /**
   * 根拠の答えの ID（答えで解けていなければ `null`。Issue #1043）。**内部の表だけで、記録には出さない**。
   * 省くと「答えではない」として扱う。
   */
  readonly answerId?: string | null;
}

/** 同一の根拠の写像（ID・値。決定・答えの要件に使う。Issue #461） */
export interface InheritFacetValue {
  readonly id: string;
  readonly value: string;
}

/**
 * 問いの主の事項の、引き継ぎの入口の材料（Issue #1016）。穴 1 の入口（主が洗い出しか申告の点検の
 * 事項のとき、その対象の要件を親にする）を、**素のデータだけ**で判定するために渡す。
 */
export interface InheritFacetMainIssue {
  /** 主の事項の ID */
  readonly issueId: string;
  /** 主の事項の出どころ（有限。`surface`・`surface-check` のときだけ入口に使う） */
  readonly origin: string;
  /** 主の事項の前の答えとの関係（洗い出しの事項だけが持つ。`contradicts-answer` は入口にしない） */
  readonly relation?: string;
  /** その事項が指す対象の要件 ID（引けなければ `null`） */
  readonly requirementId: string | null;
}

/**
 * 引き継ぎの祖先の判定に使う、祖先の要件の上の差分の目録の判定（Issue #1016）。要件 × 観点ごとに、
 * 目録がその観点を「決まっている」か「判定不明」と判定していれば、そこで辿るのを止める（範囲の反例）。
 */
export interface InheritFacetCatalogTarget {
  readonly requirementId: string;
  readonly facetId: string;
  readonly status: CatalogTargetStatus;
}

/**
 * 引き継ぐ観点を決める純関数の入力（**素のデータだけ**。Plan の実行の型を持ち込まない。Issue #461）。
 */
export interface InheritFacetInput {
  /** 受理した答えの ID */
  readonly answerId: string;
  /** その答えの問いが指した事項の ID の集合（主の事項と `alsoCloses`） */
  readonly issueIds: readonly string[];
  /** 事項の行（ID・状態・解決の根拠）。同じ ID の行は複数あり得る */
  readonly issues: readonly InheritFacetIssueRow[];
  /** コード作の目録の事項の対応（事項 ID → 要件 ID・観点 ID） */
  readonly catalogFacets: readonly InheritFacetCatalogEntry[];
  /** 答え由来の要件（ID は `R:<答えの ID>`。文） */
  readonly answerRequirements: readonly CatalogRequirement[];
  /** 決定（ID・値） */
  readonly decisions: readonly InheritFacetValue[];
  /** 既定で閉じた記録 */
  readonly defaultClosures: readonly InheritFacetDefaultClosure[];
  /** 依頼文で閉じた記録 */
  readonly sourceClosures: readonly InheritFacetSourceClosure[];
  /** それまでの引き継ぎの表 */
  readonly previous: readonly InheritFacetPrevious[];
  /**
   * 問いの主の事項（入口の判定に使う。Issue #1016）。省くと穴 1 の入口を使わない（今までどおり）。
   */
  readonly mainIssue?: InheritFacetMainIssue;
  /**
   * 親の要件を先頭にした、系統の要件 ID の並び（近い順。Issue #938・#1007 の系統の関数
   * `ancestorRequirementIdsOf` が返す並びそのもの）。省く・空なら親の要件だけを見る（今までどおり。Issue #1016）。
   */
  readonly ancestors?: readonly string[];
  /**
   * 系統の祖先の要件の上の、差分の目録の判定（Issue #1016）。祖先の要件で行が無い観点について、
   * 「決まっている」「判定不明」なら辿るのを止める。省くと止めない。**前の往復の判定も含めて渡す**
   * （呼ぶ側が往復をまたいで控える。Issue #1016 の 1）。
   */
  readonly catalogTargets?: readonly InheritFacetCatalogTarget[];
  /**
   * この往復の差分の目録が**開いた観点**の ID（この答え由来の要件の上で。Issue #1016 の 4）。渡すと、
   * 入口・祖先の件数と止めた件数は、**この観点に限って**数える——差分が開かなかった観点を引き継ぎに
   * 数えないためである。省くと、行のある観点すべてを対象にする（純関数の試験用）。
   */
  readonly openedFacets?: readonly string[];
  /**
   * この答えが閉じた行の、対象の要件 ID（主の行と `alsoCloses` の行。重複なし・`null` を除く。Issue #1016 の 2）。
   * **複数の要件を閉じたら (a) に限り祖先を辿らない**——主が洗い出しの要件 A・`alsoCloses` が目録の要件 B のとき、
   * 親を B に選びながら A の系統を辿る食い違いを防ぐ。省くと（または 1 件以下なら）今までどおり。
   */
  readonly closedRequirementIds?: readonly string[];
}

/** 引き継ぐ観点 1 つ（種類・根拠・値。Issue #461） */
export interface InheritedFacet {
  /** 親の要件の ID（対応表の要件 ID） */
  readonly parentRequirementId: string;
  /** 観点の ID */
  readonly facetId: string;
  /** 種類 (a)〜(d) */
  readonly kind: InheritFacetKind;
  /** 根拠（答えの ID か決定の ID） */
  readonly basis: string;
  /** 引き継ぐ値（元の解決の値そのもの） */
  readonly value: string;
  /** 引き継ぎの出どころになった事項の ID（決定の理由に使う） */
  readonly sourceIssueId: string;
  /** 祖先を辿った深さ（親が 1・孫が 2 以上。1 のときは持たない。Issue #1016） */
  readonly depth?: number;
  /** 入口が洗い出しか申告の点検だった印（そのときだけ持つ。Issue #1016） */
  readonly entrance?: InheritFacetEntrance;
}

/** 根拠が引けず引き継がなかった件数（分類別。Issue #461） */
export interface InheritFacetMissCount {
  readonly kind: InheritFacetMissKind;
  readonly count: number;
}

/** 引き継ぐ観点を決めた結果（Issue #461） */
export interface InheritFacetResult {
  /** 引き継ぐ観点（種類・根拠・値）。同じ入力からは同じ並びになる */
  readonly facets: readonly InheritedFacet[];
  /** 親なし（集合のどこにもコード作の目録の事項が無く、入口も無い）の件数 */
  readonly noParent: number;
  /** 親が複数で (a) だけにした件数 */
  readonly multipleParents: number;
  /** 根拠が引けず引き継がなかった件数（分類別） */
  readonly unresolved: readonly InheritFacetMissCount[];
  /** 洗い出しの入口から引き継いだ件数（1 以上のときだけ欄を出す。Issue #1016） */
  readonly entranceInherited?: number;
  /** 祖先の要件から引き継いだ件数（深さ 2 以上。1 以上のときだけ欄を出す。Issue #1016） */
  readonly ancestorInherited?: number;
  /** 間の答えの要件の目録が「決まっている」「判定不明」で辿るのを止めた件数（1 以上のときだけ。Issue #1016） */
  readonly stoppedAtIntermediate?: number;
}

/**
 * 答えから生まれた要件が引き継ぐ観点を、**コードが持つ対応と一意に引けた根拠だけ**で決める
 * （**純粋な関数**。Issue #461）。同じ入力からは同じ結果になる。
 */
export function inheritFacetsForAnswer(input: InheritFacetInput): InheritFacetResult {
  const miss: Record<InheritFacetMissKind, number> = { missing: 0, multiple: 0, mismatch: 0 };
  const unresolved = (): readonly InheritFacetMissCount[] =>
    INHERIT_FACET_MISSES.map((kind) => ({ kind, count: miss[kind] }));

  const rowsById = new Map<string, InheritFacetIssueRow[]>();
  for (const row of input.issues) {
    const list = rowsById.get(row.id);
    if (list === undefined) rowsById.set(row.id, [row]);
    else list.push(row);
  }
  // 対応表は**件数つきで**引く——同じ事項 ID の対応が 2 つ以上あれば、一意に選べない
  const catalogEntriesById = new Map<string, InheritFacetCatalogEntry[]>();
  for (const entry of input.catalogFacets) {
    const list = catalogEntriesById.get(entry.issueId);
    if (list === undefined) catalogEntriesById.set(entry.issueId, [entry]);
    else list.push(entry);
  }

  // ── 親の選択（穴 1：問いの主の事項の対象の要件も入口にする。Issue #1016）──────
  // 目録の事項（問いが指した集合のうち、コード作の目録の事項で、この答えで一意に解けたもの）
  const parentEntries: InheritFacetCatalogEntry[] = [];
  for (const issueId of input.issueIds) {
    const entries = catalogEntriesById.get(issueId) ?? [];
    if (entries.length > 1) {
      miss.multiple += 1;
      continue;
    }
    const entry = entries[0];
    if (entry === undefined) continue;
    const rows = rowsById.get(issueId) ?? [];
    if (rows.length >= 2) {
      miss.multiple += 1;
      continue;
    }
    const row = rows[0];
    if (row === undefined || row.status !== "resolved") continue;
    const answerId = row.resolution?.answer_id;
    const decisionId = row.resolution?.decision_id;
    if (answerId !== undefined && decisionId !== undefined) {
      miss.multiple += 1;
      continue;
    }
    if (answerId === undefined) {
      if (decisionId === undefined) miss.missing += 1;
      continue;
    }
    if (answerId !== input.answerId) continue;
    parentEntries.push(entry);
  }
  // 穴 1 の入口は「問いが指した集合に目録の事項が 1 つも無い」ときだけ働く（Issue の条件）。集合に目録の
  // 事項が在れば、この答えで解けていなくても（別の決定で閉じていても）入口は使わない（Issue #1016 の 3）。
  const setHasCatalogEntry = input.issueIds.some((issueId) => (catalogEntriesById.get(issueId)?.length ?? 0) > 0);
  const entranced =
    !setHasCatalogEntry && parentEntries.length === 0 ? entranceParentRequirementId(input) : undefined;

  if (parentEntries.length === 0 && entranced === undefined) {
    return { facets: [], noParent: 1, multipleParents: 0, unresolved: unresolved() };
  }

  // (a) の値は、この答えから生まれた要件 R:<答えの ID> の文（答え由来の要件がちょうど 1 つ）。入口の
  // 経路では (a) を作らない——親の要件も答え由来だが、答えが解いた観点ではなく入口である。
  const entrance: InheritFacetEntrance | undefined =
    entranced === undefined ? undefined : (input.mainIssue?.origin as InheritFacetEntrance);
  const aFacets: InheritedFacet[] = [];
  if (entranced === undefined) {
    const answerValue = uniqueRequirementText(input.answerRequirements, `R:${input.answerId}`);
    if (answerValue.kind !== "one") {
      if (answerValue.kind === "none") miss.missing += parentEntries.length;
      else miss.multiple += parentEntries.length;
      return { facets: [], noParent: 0, multipleParents: 0, unresolved: unresolved() };
    }
    for (const entry of parentEntries) {
      aFacets.push({
        parentRequirementId: entry.requirementId,
        facetId: entry.facetId,
        kind: "a",
        basis: input.answerId,
        value: answerValue.value,
        sourceIssueId: entry.issueId,
      });
    }
  }

  // 親の要件が 2 つ以上なら (a) だけ（`alsoCloses` が別の要件の事項を含む）。
  // **閉じた行の要件が 2 つ以上にまたがるなら (a) に限る**（Issue #1016 の 2）——主が洗い出しで A、
  // `alsoCloses` が別の要件 B のとき、親を B に選びながら A の系統を辿る食い違いを防ぐ。
  // **入口の経路にも同じ制限を掛ける**（両方が洗い出しで別要件を 2 件閉じると、入口の複数親の検査を
  // 飛ばして孫が祖先の値を引き継ぐ。Review 指摘 2）。
  const closedRequirementIds = Array.from(
    new Set((input.closedRequirementIds ?? []).filter((id): id is string => typeof id === "string")),
  );
  if (entranced === undefined) {
    const parentRequirementIds = new Set(parentEntries.map((entry) => entry.requirementId));
    if (parentRequirementIds.size !== 1) {
      return { facets: aFacets, noParent: 0, multipleParents: 1, unresolved: unresolved() };
    }
  }
  // **複数の要件を閉じたら (a) だけにする**（Issue #1016 の 2）。祖先を辿らないだけでなく、親の要件の
  // (b)〜(d) の行も適用しない——主が洗い出し（要件 A）で `alsoCloses` が別要件 B の目録の事項のとき、
  // 親を B に選びながら B の既定・答えを持ち込む食い違いを防ぐ（Review 差分再確認 4 の新規指摘）。
  // 旧診断（`noParent`・`multipleParents`・`unresolved`）は base のまま——(A) は miss だけを数え、
  // 引き継ぐ観点は (a) に限る（Review 指摘 4 を壊さない）。
  const suppressAncestors = closedRequirementIds.length > 1;
  const parentRequirementId = entranced ?? (parentEntries[0]?.requirementId as string);

  // ── 索引（Issue #1016 の 2・5）──────────────────────────────────────────────
  // `catalogFacets` と `previous` を合わせて、事項 ID → 対応（base と同じ順＝対応表→引き継ぎの表）と、
  // 要件 × 観点 → その行を持つ事項 ID を保つ。同じ事項 ID の対応が 2 つ以上ある事項は、**その事項が
  // 現れる要件×観点でだけ**曖昧として止める（観点を探す前に一括で除かない）。
  const entriesByIssue = new Map<string, InheritFacetCatalogEntry[]>();
  const addEntry = (entry: InheritFacetCatalogEntry): void => {
    const list = entriesByIssue.get(entry.issueId);
    if (list === undefined) entriesByIssue.set(entry.issueId, [entry]);
    else list.push(entry);
  };
  for (const entry of input.catalogFacets) addEntry(entry);
  for (const entry of input.previous) {
    addEntry({ issueId: entry.issueId, requirementId: entry.requirementId, facetId: entry.facetId });
  }
  // (a) で引き継いだ事項は、この経路では見ない（二重に引かない）
  const aIssueIds = new Set(parentEntries.map((entry) => entry.issueId));
  const issuesAtRequirementFacet = new Map<string, Map<string, Set<string>>>(); // facet -> requirement -> issueIds
  const recordRow = (entry: InheritFacetCatalogEntry): void => {
    if (aIssueIds.has(entry.issueId)) return;
    const byRequirement = issuesAtRequirementFacet.get(entry.facetId) ?? new Map<string, Set<string>>();
    const ids = byRequirement.get(entry.requirementId) ?? new Set<string>();
    ids.add(entry.issueId);
    byRequirement.set(entry.requirementId, ids);
    issuesAtRequirementFacet.set(entry.facetId, byRequirement);
  };
  for (const entry of input.catalogFacets) recordRow(entry);
  for (const entry of input.previous) {
    recordRow({ issueId: entry.issueId, requirementId: entry.requirementId, facetId: entry.facetId });
  }
  // 差分の目録の判定（祖先の要件で行が無い観点を止めるのに使う）
  const statusByTarget = new Map<string, CatalogTargetStatus>();
  for (const target of input.catalogTargets ?? []) {
    statusByTarget.set(`${target.requirementId}\u0000${target.facetId}`, target.status);
  }

  // この往復の差分が開いた観点（省かれていれば「行のある観点すべて」＝純関数の試験用）。
  const openedFacets = input.openedFacets === undefined ? undefined : new Set(input.openedFacets);
  const isOpened = (facetId: string): boolean => openedFacets === undefined || openedFacets.has(facetId);

  const facets: InheritedFacet[] = [...aFacets];
  const ancestorInherited: InheritedFacet[] = [];
  // 曖昧な事項（同じ ID の対応が 2 つ以上）は、**1 事項につき 1 回だけ**「複数」に数える（旧件数を保つ）
  const countedAmbiguous = new Set<string>();
  let entranceInherited = 0;
  let stoppedAtIntermediate = 0;
  /**
   * B-1 の探索（祖先・入口）の miss は、**旧 `unresolved` に加算しない**（base は祖先も入口も持たず、
   * 親の要件の行だけを数えた。探索の結果で旧診断を変えない。Review 指摘 4）。捨て先の器に数える。
   */
  const discardMiss: Record<InheritFacetMissKind, number> = { missing: 0, multiple: 0, mismatch: 0 };

  // ── (A) 親の要件の行（#461。入口では作らない。base と同じ順・同じ miss の数え方）──────────
  // `entriesByIssue` の挿入順（対応表→引き継ぎの表）で、親の要件の行を持つ事項だけを、親の要件だけで
  // 決める。**差分が開かなかった観点も base どおり辿って miss を数える**（旧 `unresolved` を保つ。
  // Review 指摘 4）。祖先へは進まない（近い方が勝つ）。
  const parentLevelFacetIds = new Set<string>();
  if (entrance === undefined) {
    for (const [issueId, entries] of entriesByIssue) {
      if (aIssueIds.has(issueId)) continue;
      const entry = entries.find((candidate) => candidate.requirementId === parentRequirementId);
      if (entry === undefined) continue;
      parentLevelFacetIds.add(entry.facetId);
      if (entries.length > 1) {
        // 同じ事項 ID の対応が 2 つ以上ある（1 事項につき 1 回だけ数える。旧 unresolved を保つ）
        if (!countedAmbiguous.has(issueId)) {
          miss.multiple += 1;
          countedAmbiguous.add(issueId);
        }
        continue;
      }
      const resolved = resolveFacetFromRequirement({
        entry,
        requirementId: parentRequirementId,
        rowsById,
        inheritInput: input,
        miss,
      });
      // 複数の要件を閉じた走りは (a) だけにする——親の (b)〜(d) は引き継がない（miss は base どおり数える）。
      // Issue #1016 の 2・Review 差分再確認 4 の新規指摘。
      if (resolved !== undefined && !suppressAncestors) facets.push(resolved);
    }
  }

  // ── (B) B-1 の探索（祖先・入口）。件数は差分が開いた観点に限る（Issue #1016 の 4）──────────
  // 入口は親の要件も辿る（親の行が入口）。集合の経路は親を (A) で決めたので、祖先だけを辿る。
  // **(a) で既に決まった観点は祖先探索と停止計数から外す**（Review 指摘 10）。
  const aFacetIds = new Set(aFacets.map((facet) => facet.facetId));
  // **親の要件も先頭に置く**——親にその観点の行が無く、差分の目録が「決まっている」なら、 ancestros より手前で
  // 止める（親が中間になる系統の停止。Review 指摘 1・4）。(A) で行から決めた観点は下の `parentLevelFacetIds`
  // で (B) から外すので、行の二重処理にはならない。
  const requirementOrder: readonly string[] = [parentRequirementId, ...(input.ancestors ?? [])];
  const facetIds = openedFacets === undefined ? [...issuesAtRequirementFacet.keys()] : [...openedFacets];
  // **複数要件を閉じた走りは B-1 の探索をしない**（Issue #1016 の 2。祖先も入口も辿らない）。
  // 旧診断は (A) と親の選択だけで決め、B-1 の探索結果を足さない（Review 指摘 4）。
  for (const facetId of suppressAncestors ? [] : facetIds) {
    if (aFacetIds.has(facetId)) continue;
    if (entrance === undefined && parentLevelFacetIds.has(facetId)) continue;
    const byRequirement = issuesAtRequirementFacet.get(facetId);
    for (let depthIndex = 0; depthIndex < requirementOrder.length; depthIndex += 1) {
      const requirementId = requirementOrder[depthIndex] as string;
      const issueIdsHere = byRequirement?.get(requirementId);
      if (issueIdsHere === undefined || issueIdsHere.size === 0) {
        // 行が無い。間の答えの要件の目録が「決まっている」「判定不明」なら止める（引き継がない）
        const status = statusByTarget.get(`${requirementId}\u0000${facetId}`);
        if (status === "決まっている" || status === "判定不明") {
          if (isOpened(facetId)) stoppedAtIntermediate += 1;
          break;
        }
        continue;
      }
      // B-1 の探索の miss は旧 `unresolved` に足さない（親の行は (A) が数え終えている。Review 指摘 4）
      if (issueIdsHere.size > 1) {
        discardMiss.multiple += 1;
        break;
      }
      const issueId = [...issueIdsHere][0] as string;
      const entries = entriesByIssue.get(issueId) ?? [];
      if (entries.length > 1) {
        if (!countedAmbiguous.has(issueId)) {
          discardMiss.multiple += 1;
          countedAmbiguous.add(issueId);
        }
        break;
      }
      const entry = entries[0] as InheritFacetCatalogEntry;
      const resolved = resolveFacetFromRequirement({
        entry,
        requirementId,
        rowsById,
        inheritInput: input,
        miss: discardMiss,
      });
      if (resolved !== undefined) {
        // 入口の経路は、親の要件の上の行も入口と同じ印を持つ（入口から引き継いだ観点として数える）
        const fromEntrance = entrance !== undefined;
        // 深さ: どちらの経路も `requirementOrder` の先頭（親）が 1。祖先の先頭が 2。
        const depth = depthIndex + 1;
        const facet: InheritedFacet = {
          ...resolved,
          ...(depth >= 2 ? { depth } : {}),
          ...(fromEntrance ? { entrance } : {}),
        };
        facets.push(facet);
        if (fromEntrance) entranceInherited += 1;
        if (depth >= 2) ancestorInherited.push(facet);
      }
      // 行があれば、そこで決める（開いている・根拠が引けない・不一致でも、それより上へ行かない）
      break;
    }
  }

  // 入口の経路で 1 つも引き継がなかった走りは、親なしとして報告する——入口で何も引き継がない
  // 走りの記録を変更前と同じにする（Issue #1016。入口は (a) を持たず、辿るだけで 1 つも取れない）。
  // **範囲の反例で止まった件数は落とさない**（対象の観点ごとに残す。Issue #1016 の 4）。
  if (entrance !== undefined && facets.length === 0) {
    return {
      facets: [],
      noParent: 1,
      multipleParents: 0,
      unresolved: unresolved(),
      ...(stoppedAtIntermediate === 0 ? {} : { stoppedAtIntermediate }),
    };
  }

  return {
    facets,
    noParent: 0,
    multipleParents: 0,
    unresolved: unresolved(),
    ...(entranceInherited === 0 ? {} : { entranceInherited }),
    ...(ancestorInherited.length === 0 ? {} : { ancestorInherited: ancestorInherited.length }),
    ...(stoppedAtIntermediate === 0 ? {} : { stoppedAtIntermediate }),
  };
}

/**
 * 引き継いだ観点の根拠の答えを決める（**純粋な関数**。Issue #1043）。出どころの事項が答えで解けていれば
 * その答えの ID、表の行ならその行から写し、既定・依頼文・D:ancestor で閉じていれば `null`（答えではない）を
 * 返す。理由の文は読まない。
 */
export interface InheritedFacetAnswerInput {
  /** 引き継いだ観点（出どころの事項 ID を使う） */
  readonly facet: InheritedFacet;
  /** 出どころの事項の行（無ければ undefined） */
  readonly sourceRow: InheritFacetIssueRow | undefined;
  /** それまでの引き継ぎの表 */
  readonly previous: readonly InheritFacetPrevious[];
}

export function inheritedFacetAnswerOf(input: InheritedFacetAnswerInput): string | null {
  const row = input.sourceRow;
  if (row === undefined || row.status !== "resolved") return null;
  const resolution = row.resolution;
  if (resolution === undefined) return null;
  if (resolution.answer_id !== undefined) return resolution.answer_id;
  const decisionId = resolution.decision_id;
  if (decisionId === undefined) return null;
  // 表の行なら、その行から写す（(d) で引き継いだ孫にも、そのまま写る）
  const prev = input.previous.find(
    (candidate) => candidate.issueId === input.facet.sourceIssueId && candidate.decisionId === decisionId,
  );
  if (prev === undefined) return null;
  return prev.answerId ?? null;
}

/**
 * ある観点を、ある要件の上の行から引く（Issue #1016）。行が親か祖先かで分類の確認先が変わる
 * （親の行は今と同じ・祖先の行は根拠を引く）。引けなければ `undefined` を返し、分類だけ数える。
 */
function resolveFacetFromRequirement(input: {
  readonly entry: InheritFacetCatalogEntry;
  readonly requirementId: string;
  readonly rowsById: ReadonlyMap<string, readonly InheritFacetIssueRow[]>;
  readonly inheritInput: InheritFacetInput;
  readonly miss: Record<InheritFacetMissKind, number>;
}): { readonly parentRequirementId: string; readonly facetId: string; readonly kind: InheritFacetKind; readonly basis: string; readonly value: string; readonly sourceIssueId: string } | undefined {
  const { entry, requirementId, rowsById, inheritInput, miss } = input;
  const issueId = entry.issueId;
  const facetId = entry.facetId;
  const base = { parentRequirementId: requirementId, facetId, sourceIssueId: issueId };
  const rows = rowsById.get(issueId) ?? [];
  if (rows.length >= 2) {
    miss.multiple += 1;
    return undefined;
  }
  const row = rows[0];
  if (row === undefined || row.status !== "resolved") return undefined;
  const resolution = row.resolution;
  if (resolution === undefined) {
    miss.missing += 1;
    return undefined;
  }
  const hasAnswer = resolution.answer_id !== undefined;
  const hasDecision = resolution.decision_id !== undefined;
  if (hasAnswer && hasDecision) {
    miss.multiple += 1;
    return undefined;
  }
  if (hasAnswer) {
    const value = uniqueRequirementText(inheritInput.answerRequirements, `R:${resolution.answer_id ?? ""}`);
    if (value.kind === "none") {
      miss.missing += 1;
      return undefined;
    }
    if (value.kind === "many") {
      miss.multiple += 1;
      return undefined;
    }
    return { ...base, kind: "b", basis: resolution.answer_id as string, value: value.value };
  }
  if (!hasDecision) {
    miss.missing += 1;
    return undefined;
  }
  const decisionId = resolution.decision_id as string;
  const decisionValue = uniqueDecisionValue(inheritInput.decisions, decisionId);
  if (decisionValue.kind === "none") {
    miss.missing += 1;
    return undefined;
  }
  if (decisionValue.kind === "many") {
    miss.multiple += 1;
    return undefined;
  }
  const defs = inheritInput.defaultClosures.filter((candidate) => candidate.issueId === issueId);
  const srcs = inheritInput.sourceClosures.filter((candidate) => candidate.issueId === issueId);
  const prevs = inheritInput.previous.filter((candidate) => candidate.issueId === issueId);
  const referenced = defs.length + srcs.length + prevs.length;
  if (referenced === 0) {
    miss.missing += 1;
    return undefined;
  }
  if (referenced > 1) {
    miss.multiple += 1;
    return undefined;
  }
  const def = defs[0];
  if (def !== undefined) {
    if (def.facetId !== entry.facetId || def.decisionId !== decisionId || def.value !== decisionValue.value) {
      miss.mismatch += 1;
      return undefined;
    }
    return { ...base, kind: "c", basis: decisionId, value: decisionValue.value };
  }
  const src = srcs[0];
  if (src !== undefined) {
    if (src.decisionId !== decisionId || src.value !== decisionValue.value) {
      miss.mismatch += 1;
      return undefined;
    }
    return { ...base, kind: "b", basis: decisionId, value: decisionValue.value };
  }
  const prev = prevs[0] as InheritFacetPrevious;
  if (
    prev.requirementId !== requirementId ||
    prev.facetId !== entry.facetId ||
    prev.decisionId !== decisionId ||
    prev.value !== decisionValue.value
  ) {
    miss.mismatch += 1;
    return undefined;
  }
  return { ...base, kind: "d", basis: decisionId, value: decisionValue.value };
}

/**
 * 穴 1 の入口：問いが指した集合に目録の事項が 1 つも無く、主の事項が洗い出しか申告の点検の事項で、
 * この答えで解け、対象の要件 ID が 1 つに引け、関係が `contradicts-answer` でないとき、その要件 ID を
 * 返す（親にする）。そうでなければ `undefined`（Issue #1016）。
 */
function entranceParentRequirementId(input: InheritFacetInput): string | undefined {
  const main = input.mainIssue;
  if (main === undefined) return undefined;
  // 入口は洗い出しと申告の点検だけ（目録の事項は上の集合の経路で親になる）
  if (main.origin !== "surface" && main.origin !== "surface-check") return undefined;
  // 矛盾を解く問いへの答えは入口にしない（負けた側の値を運びうる）
  if (main.relation === "contradicts-answer") return undefined;
  if (main.requirementId === null) return undefined;
  // この答えで解けた主の事項であること（同じ ID の行が 1 行・resolved・答えが一致）
  const rows = input.issues.filter((row) => row.id === main.issueId);
  if (rows.length !== 1) return undefined;
  const row = rows[0];
  if (row === undefined || row.status !== "resolved") return undefined;
  if (row.resolution?.answer_id !== input.answerId) return undefined;
  return main.requirementId;
}

/** 同じ ID の要件の文を、ちょうど 1 つ引く（0 件は none、2 件以上は many。Issue #461） */
function uniqueRequirementText(
  requirements: readonly CatalogRequirement[],
  id: string,
): { readonly kind: "one"; readonly value: string } | { readonly kind: "none" } | { readonly kind: "many" } {
  const matched = requirements.filter((requirement) => requirement.id === id);
  if (matched.length === 0) return { kind: "none" };
  if (matched.length > 1) return { kind: "many" };
  return { kind: "one", value: matched[0]?.text as string };
}

/** 同じ ID の決定の値を、ちょうど 1 つ引く（0 件は none、2 件以上は many。Issue #461） */
function uniqueDecisionValue(
  decisions: readonly InheritFacetValue[],
  id: string,
): { readonly kind: "one"; readonly value: string } | { readonly kind: "none" } | { readonly kind: "many" } {
  const matched = decisions.filter((decision) => decision.id === id);
  if (matched.length === 0) return { kind: "none" };
  if (matched.length > 1) return { kind: "many" };
  return { kind: "one", value: matched[0]?.value as string };
}
