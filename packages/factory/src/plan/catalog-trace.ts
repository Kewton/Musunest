// Plan の目録の判定の値と、答え由来の要件の系統の根を、**記録だけ**のために組み立てる（Issue #1007）。
//
// 2 種類の行を作る。**どちらも値（要件の文・問い・答え・事項の文）を持たず、ID・観点 ID・数・有限の分類だけ**
// である。
//
//   1. **目録の行**（`CatalogTraceRow`）… 目録を呼ぶたび（初回と、差分点検のたび）に、点検した要件 × 観点ごとに
//      1 行。判定の生の値（不明は `null`）と状態（`CatalogTargetStatus`）に、扱い（`opened`・`inherited`・
//      `not-open`。引き継いだ行は種類を添える）を持つ。
//   2. **系統の行**（`AnswerLineageTraceRow`）… 答え由来の要件ごとに 1 行。親の要件 ID（その答えの系統の要件。
//      主の事項の対象の要件。主が要件を持たないときは `alsoCloses` の要件が 1 つに定まればそれ。Issue #1035）と、
//      答え由来でない要件に届くまで辿った根の要件 ID・深さを持つ。
//
// **系統の辿り方は #938 の系統と同じ 1 本**（`surfaceAnswerLineage`）を使う。別の辿り方を作らない。
// 循環しても止まる（同じ答えを 2 度たどらない）。
import type { CatalogTargetStatus, CatalogTraceTarget, InheritFacetKind } from "./catalog.js";
import type { PlanAnswerClosure } from "./run-plan.js";

/** 目録の行の扱い（有限の 3 値。Issue #1007） */
export const CATALOG_TRACE_DISPOSITIONS = ["opened", "inherited", "not-open"] as const;
export type CatalogTraceDisposition = (typeof CATALOG_TRACE_DISPOSITIONS)[number];

/** 目録が点検した対象 1 つぶんの行（Issue #1007） */
export interface CatalogTraceRow {
  /** 点検の版（初回が 1。差分で増える。洗い出しの記録の版と同じ数え方） */
  readonly check: number;
  /** 往復の版（そのときの仕様の `revision`） */
  readonly round: number;
  readonly requirementId: string;
  readonly facetId: string;
  /** 集計の門の値（判定が得られなければ `null`） */
  readonly gate: number | null;
  /** 「当てはまるか」の値（判定が得られなければ `null`） */
  readonly applies: number | null;
  /** 「決まっているか」の値（判定が得られなければ `null`） */
  readonly specified: number | null;
  readonly status: CatalogTargetStatus;
  /** 扱い（事項として開いた・親の観点を引き継いで開かなかった・開かなかった） */
  readonly disposition: CatalogTraceDisposition;
  /** 引き継いで開かなかった行だけが持つ、引き継ぎの種類（a〜d） */
  readonly inheritKind?: InheritFacetKind;
  /** 祖先から引き継いだ行だけが持つ、祖先を辿った深さ（2 以上。Issue #1016） */
  readonly inheritDepth?: number;
  /** 入口が洗い出しだった行だけが持つ印（Issue #1016） */
  readonly inheritEntrance?: string;
  /** 既定を当てなかった行だけが持つ、根拠の祖先の要件 ID（Issue #1021） */
  readonly defaultAncestorRequirementId?: string;
}

/** 答え由来の要件 1 つぶんの系統の行（Issue #1007） */
export interface AnswerLineageTraceRow {
  /** 答えの ID */
  readonly answerId: string;
  /** その答えから生まれた要件の ID（`R:<答えの ID>`） */
  readonly requirementId: string;
  /** 親の要件 ID（その答えの系統の要件。引けなければ `null`。Issue #1007・#1035） */
  readonly parentRequirementId: string | null;
  /** 答え由来でない要件に届くまで辿った根の要件 ID（辿れなければ `null`） */
  readonly rootRequirementId: string | null;
  /** 親を辿った回数 */
  readonly depth: number;
}

/** 目録の行と系統の行（`PlanResult` に載せ、CLI が別ファイルにだけ書く。Issue #1007） */
export interface CatalogTrace {
  readonly catalog: readonly CatalogTraceRow[];
  readonly lineage: readonly AnswerLineageTraceRow[];
}

/** 要件 ID と観点 ID から、行の鍵を作る（`\u0000` は ID に現れない区切り） */
export function catalogTargetKey(requirementId: string, facetId: string): string {
  return `${requirementId}\u0000${facetId}`;
}

/**
 * 目録の点検の結果（`CatalogResult.trace`）から、1 回ぶんの目録の行を組む（純粋な関数。Issue #1007）。
 * `opened` は事項として開いた対象の鍵、`inherited` は引き継いで開かなかった対象の鍵と種類である。
 * どちらにも無い対象は `not-open` にする。
 */
export function buildCatalogTraceRows(input: {
  readonly targets: readonly CatalogTraceTarget[];
  readonly check: number;
  readonly round: number;
  readonly opened: ReadonlySet<string>;
  readonly inherited: ReadonlyMap<string, InheritFacetKind>;
  /**
   * 既定を当てなかった対象の鍵（要件 × 観点）→ 根拠の祖先の要件 ID（Issue #1021）。**該当する行だけ**が
   * `defaultAncestorRequirementId` を持つ——省くと（初回の目録など）どの行も持たない。
   */
  readonly suppressedByAncestor?: ReadonlyMap<string, string>;
}): readonly CatalogTraceRow[] {
  return input.targets.map((target) => {
    const key = catalogTargetKey(target.requirementId, target.facetId);
    const inheritKind = input.inherited.get(key);
    const defaultAncestor = input.suppressedByAncestor?.get(key);
    const disposition: CatalogTraceDisposition =
      inheritKind !== undefined ? "inherited" : input.opened.has(key) ? "opened" : "not-open";
    return {
      check: input.check,
      round: input.round,
      requirementId: target.requirementId,
      facetId: target.facetId,
      gate: target.gate,
      applies: target.applies,
      specified: target.specified,
      status: target.status,
      disposition,
      ...(inheritKind === undefined ? {} : { inheritKind }),
      ...(defaultAncestor === undefined ? {} : { defaultAncestorRequirementId: defaultAncestor }),
    };
  });
}

/**
 * 答え `answerId` の**系統の要件**の ID を、`answerClosures` から引く（Issue #1035）。`mainRequirementIdOf` と
 * `parentAnswerOf` の両方が使う 1 本の関数である。決め方は次の順で、**値の推測はしない**（要件 ID の字面と、
 * コードが持つ閉じた記録だけ）。
 *
 *   1. 主の行がちょうど 1 つで、その要件 ID が `null` でなければ、それを返す（今と同じ。Issue #1007）
 *   2. 主の行の要件 ID が `null` なら、同じ答えの主でない行（`alsoCloses`）の要件 ID（`null` を除く）の集合が
 *      1 つのときだけ、それを返す（主の事項が要件を持たないとき、`alsoCloses` の要件が 1 つに定まれば系統の
 *      親にできる。Issue #1035）
 *   3. それ以外（主の行が 0 か 2 つ以上・`alsoCloses` の要件が 0 か 2 つ以上）は `null`（今と同じ）
 */
function lineageRequirementIdOf(
  answerId: string,
  answerClosures: readonly PlanAnswerClosure[],
): string | null {
  const rows = answerClosures
    .filter((closure) => closure.answerId === answerId)
    .flatMap((closure) => closure.closed);
  const mainRows = rows.filter((issue) => issue.how === "main");
  if (mainRows.length !== 1) return null;
  const requirementId = mainRows[0]?.requirementId ?? null;
  if (requirementId !== null) return requirementId;
  const alsoRequirementIds = new Set(
    rows
      .filter((issue) => issue.how !== "main")
      .map((issue) => issue.requirementId)
      .filter((id): id is string => id !== null),
  );
  if (alsoRequirementIds.size !== 1) return null;
  return [...alsoRequirementIds][0] as string;
}

/**
 * 答え `answerId` の**親**の答えの ID を、`answerClosures` から引く（Issue #938）。親は、答え `answerId` の
 * **系統の要件**（`lineageRequirementIdOf`。主の行の要件、主が要件を持たないときは `alsoCloses` の要件が 1 つ
 * に定まればそれ。Issue #1035）の ID が `R:Y` のときの `Y` である。**1 つに決まるときだけ**返す——系統の要件が
 * 無い・`R:` で始まらないなら `undefined`（そこで辿るのをやめる）。**値の推測はしない**（要件 ID の字面と、
 * コードが持つ閉じた記録だけ）。
 */
function parentAnswerOf(
  answerId: string,
  answerClosures: readonly PlanAnswerClosure[],
): string | undefined {
  const requirementId = lineageRequirementIdOf(answerId, answerClosures);
  if (requirementId === null || !requirementId.startsWith("R:")) return undefined;
  return requirementId.slice(2);
}

/**
 * 要件 `R:X` の、答えの**系統**（`X` 自身と、`answerClosures` から一意にたどれる祖先）を返す（Issue #938）。
 * 行の要件が `R:X` でなければ空である。循環しても止まる（同じ答えを 2 度たどらない）。
 */
export function surfaceAnswerLineage(
  requirementId: string,
  answerClosures: readonly PlanAnswerClosure[],
): readonly string[] {
  if (!requirementId.startsWith("R:")) return [];
  const lineage: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = requirementId.slice(2);
  while (current !== undefined && !seen.has(current)) {
    lineage.push(current);
    seen.add(current);
    current = parentAnswerOf(current, answerClosures);
  }
  return lineage;
}

/**
 * 系統の行が使う答えの並びを返す（Issue #1007）。**#938 の系統と同じ関数をそのまま返す**——別の辿り方を
 * 作らないことを、同じ入力で同じ並びになることで示す。
 */
export function answerLineageOf(
  requirementId: string,
  answerClosures: readonly PlanAnswerClosure[],
): readonly string[] {
  return surfaceAnswerLineage(requirementId, answerClosures);
}

/**
 * 要件 `R:X` の**親より上**の祖先の要件 ID を、**近い順**に返す（Issue #1016）。#938・#1007 の系統の
 * 関数 `surfaceAnswerLineage` が返す答えの並び（`X` 自身と祖先）から、`X` の親より上の答えの**系統の要件 ID**
 * （`mainRequirementIdOf`＝`lineageRequirementIdOf`。主が要件を持たないときは `alsoCloses` の要件が 1 つに
 * 定まればそれ。Issue #1035）を順に引いたものである——**系統の辿り方を新しく作らない**（同じ関数の並びから
 * 導く）。先頭は親のさらに上。途中で引けない・循環したら、そこで止まる（引けた分だけ返す）。
 *
 * **循環を閉じる要件を候補に戻さない**（Issue #1016。`R:A:1 → R:A:2 → R:A:1` で自身を返さない）。
 * `surfaceAnswerLineage` は答え ID の再訪で止まるが、最後の答えから系統の要件を引き直すと循環の起点が
 * 戻ってくる。要件 ID の再訪（既に並べた要件・辿り始めの要件）を見つけた時点で止める。これにより
 * 「系統から辿れない終端」の先（再訪した要件）から値も拾わない。
 */
export function ancestorRequirementIdsOf(
  requirementId: string,
  answerClosures: readonly PlanAnswerClosure[],
): readonly string[] {
  const answers = surfaceAnswerLineage(requirementId, answerClosures);
  // `answers[0]` は `X` 自身で、`answers[1]` の系統の要件が `X` の親である。その**上**を近い順に並べる。
  const ancestors: string[] = [];
  // 辿り始めの要件と、**親の要件 ID**（`answers[0]`＝`X` の答えが閉じた要件）を初めから再訪の集合に
  // 入れる（Review 指摘 6）。`A1→A2→A3→A2` のように、既に通った親が後で祖先列に戻るのを止める
  // （辿り始めだけでは足りない）。
  const seen = new Set<string>([requirementId]);
  const parentRequirementIdOfStart = mainRequirementIdOf(answers[0] as string, answerClosures);
  if (parentRequirementIdOfStart !== null) seen.add(parentRequirementIdOfStart);
  for (let index = 1; index < answers.length; index += 1) {
    const requirementIdOfParent = mainRequirementIdOf(answers[index] as string, answerClosures);
    if (requirementIdOfParent === null) break;
    if (seen.has(requirementIdOfParent)) break;
    seen.add(requirementIdOfParent);
    ancestors.push(requirementIdOfParent);
  }
  return ancestors;
}

/** 答え `answerId` の系統の要件 ID（一意に引けたときだけ。Issue #1007・#1035。`lineageRequirementIdOf`） */
function mainRequirementIdOf(
  answerId: string,
  answerClosures: readonly PlanAnswerClosure[],
): string | null {
  return lineageRequirementIdOf(answerId, answerClosures);
}

/** 要件が答え由来か（同じ答えの閉じた記録があるか。Issue #1007） */
function isAnswerDerived(
  requirementId: string,
  answerClosures: readonly PlanAnswerClosure[],
): boolean {
  if (!requirementId.startsWith("R:")) return false;
  const answerId = requirementId.slice(2);
  return answerClosures.some((closure) => closure.answerId === answerId);
}

/**
 * 答え由来の要件 1 つぶんの系統の行を組む（純粋な関数。Issue #1007）。親は、その答えの**系統の要件**
 * （`mainRequirementIdOf`＝`lineageRequirementIdOf`。主の行が持つ要件 ID。主が要件を持たないときは
 * `alsoCloses` の要件が 1 つに定まればそれ。Issue #1035）である。根は、親を**答え由来でない要件**に届くまで
 * 辿った先で、`surfaceAnswerLineage` が返す答えの並びに沿って辿る（循環しても止まる）。深さは親を辿った回数。
 */
export function buildAnswerLineageRow(input: {
  readonly answerId: string;
  readonly requirementId: string;
  readonly answerClosures: readonly PlanAnswerClosure[];
}): AnswerLineageTraceRow {
  const answers = surfaceAnswerLineage(input.requirementId, input.answerClosures);
  let parentRequirementId: string | null = null;
  let rootRequirementId: string | null = null;
  let depth = 0;
  if (answers.length > 0) {
    const first = mainRequirementIdOf(answers[0] as string, input.answerClosures);
    if (first !== null) {
      parentRequirementId = first;
      depth = 1;
      let current = first;
      let index = 1;
      while (isAnswerDerived(current, input.answerClosures)) {
        if (index >= answers.length) break;
        const next = mainRequirementIdOf(answers[index] as string, input.answerClosures);
        if (next === null) break;
        current = next;
        depth += 1;
        index += 1;
      }
      // 答え由来でない要件に届いたときだけ根にする（循環・引けない途中は `null`）
      if (!isAnswerDerived(current, input.answerClosures)) rootRequirementId = current;
    }
  }
  return {
    answerId: input.answerId,
    requirementId: input.requirementId,
    parentRequirementId,
    rootRequirementId,
    depth,
  };
}

/** 受理した答え 1 つずつの、答え由来の要件の系統の行を組む（Issue #1007） */
export function buildAnswerLineageRows(
  answerClosures: readonly PlanAnswerClosure[],
): readonly AnswerLineageTraceRow[] {
  return answerClosures.flatMap((closure) => {
    const requirementId = closure.answerRequirementId;
    if (requirementId === null) return [];
    return [
      buildAnswerLineageRow({
        answerId: closure.answerId,
        requirementId,
        answerClosures,
      }),
    ];
  });
}
