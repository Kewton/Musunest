// 持ち越し（unresolved）の集合と、除く範囲（07-architecture-v1.1a.md §1.2・D14・D15。Issue #505）。
//
// 持ち越しの出どころは 4 つ：
//   - `name-table` … T1 の確かめ方が `unresolved`（理由と制約 ID）
//   - `semantic-check` … T1'' の拒否が（T1 の 2 回目のあとも）残った要件
//   - `decl-check` … B3' の点検が尽きるか停滞したあとに残った拒否（該当箇所・参照先を引き当てられない要件を含む）
//   - `coverage` … B6 の網羅の落ち（単位を失った要件）
//
// 集合は**採用した表・表の SHA が一致する完全な点検結果・宣言の SHA が一致する完全な点検結果・B6 の結果**から
// コードが導く。**SHA の合わない結果・不完全な結果（判定の欠落・重複・対象の外の要件 ID）は例外で断る**——
// 「点検していない」状態で、持ち越しを空にして先へ進む経路を作らない。
//
// 除く範囲（D14）：持ち越しの要件は一覧と所属から除き、**その要件だけが所属させる行**は B3 に渡す役割の表と
// 恒等の対応からも除く。別の要件も所属させる行（共有する行）は残す。残る要件が 0 なら全件持ち越し（D15）。
//
// 除いたあとに、**残る行・残る試験の参照が除いた行を指していれば例外で断る**（黙って進めない。窓口の判断
// 2026-10-16・PR #515）。参照している行ごと持ち越しへ回す案は採らない——持ち越しの出どころ（4 つ）の外の
// 理由で要件を増やすことになり、`carry-over.json` の契約が変わるためである。行の参照は所属 entity・
// 見出しの元の項目（`groupBy.field`）・参照先（`refEntity`）、試験の参照は対象・参照データの対象・空の entity・
// 構造の検査の `refEntity`・`role`・入力と参照データの値の鍵である。
//
// 要件でない文（Issue #550）：確かめ方の種類が台帳の「受理で除く」種類（`non-requirement`）で、T1'' が**受理した**要件は、
// 残る一覧から除き、**持ち越しに数えない**（`nonRequirements`。所属 0 行なので除く行は増えない）。拒否されれば今までどおり
// 持ち越し（出どころ semantic-check）。免除は T1'' の受理だけで決め、T1 の分類・要件の出どころ・**要件 ID の形を見ない**。
// 旗 off の表はこの種類を持てない（T1' が落とす）ので、off の持ち越しは今と同じになる。
//
// LLM を呼ばない純粋な関数だけを置く（表の SHA-256 を求めるので `deriveCarryOver` は Promise を返す）。
import type { UnwritableRequirement } from "../bundle.js";
import type { FixedTest, TestSuite } from "../fixed-test.js";
import type { RequirementList } from "../pipeline.js";
import { constraintIdsIn, isRecord, normalizeConstraintId, type PromptDocument } from "../stages/prompt.js";
import type { AcceptedParts } from "../v12/accepted-parts.js";
import type { CoverageLoss } from "./coverage.js";
import { toV1, type V1Conversion } from "./convert.js";
import { nameTableSha256, ownersByRowId, type NameTable, type NameTableVerification } from "./names.js";
import { PROPERTY_LEDGER_VIEW, type UpstreamLedgerView } from "../v12/ledger.js";

/** 持ち越しの出どころ */
export const CARRY_OVER_ORIGINS = ["name-table", "semantic-check", "decl-check", "coverage"] as const;
export type CarryOverOrigin = (typeof CARRY_OVER_ORIGINS)[number];

/** 意味の点検の 1 判定（受理／拒否。拒否は種類と引用を持つ） */
export type SemanticJudgment =
  | { readonly requirementId: string; readonly verdict: "accept" }
  | { readonly requirementId: string; readonly verdict: "reject"; readonly kind: string; readonly quote: string };

/** T1'' の完全な結果（表の SHA に結ぶ） */
export interface SemanticCheckResult {
  readonly tableSha256: string;
  readonly judgments: readonly SemanticJudgment[];
}

/** B3' の 1 判定（受理／拒否／該当箇所か参照先を引き当てられない＝`unmarked`） */
export type DeclJudgment =
  | SemanticJudgment
  | { readonly requirementId: string; readonly verdict: "unmarked" };

/** B3' の完全な結果（宣言の SHA に結ぶ） */
export interface DeclCheckResult {
  readonly declarationSha256: string;
  readonly judgments: readonly DeclJudgment[];
}

/** 持ち越しを導く入力 */
export interface CarryOverInput {
  readonly list: RequirementList;
  /** 採用した表（SHA-256 はここから求めて、点検結果の SHA と照らす） */
  readonly table: NameTable;
  /** T1'' の完全な結果 */
  readonly semanticCheck: SemanticCheckResult;
  /** B3' の完全な結果と、採用した宣言の SHA（B 側へ進む前は省く） */
  readonly declCheck?: { readonly declarationSha256: string; readonly result: DeclCheckResult };
  /** B6 の結果（棄却のあとに省かずに渡す。棄却が無ければ空の並び） */
  readonly coverage?: readonly CoverageLoss[];
  /** 受理で除く確かめ方の種類を引く台帳の導出（省けばコードの台帳。Issue #550） */
  readonly ledger?: UpstreamLedgerView;
}

/** 持ち越しの理由 1 つ（出どころと理由） */
export interface CarryOverReason {
  readonly origin: CarryOverOrigin;
  readonly reason: string;
}

/** 要件ごとの持ち越し */
export interface CarryOverEntry {
  readonly requirementId: string;
  readonly reasons: readonly CarryOverReason[];
}

/** 持ち越しの集合と除く範囲 */
export interface CarryOver {
  /** 要件ごとの持ち越し（一覧の順） */
  readonly entries: readonly CarryOverEntry[];
  /** その要件だけが所属させる行の `id`（表の順。共有する行は入らない） */
  readonly excludedRowIds: readonly string[];
  /** 残る要件（一覧の順） */
  readonly remainingRequirementIds: readonly string[];
  /** 残る要件が 0 か（全件持ち越し。持ち越しと要件でない文で全件のときも真。D15） */
  readonly allCarried: boolean;
  /**
   * T1'' が受理した要件でない文の要件 ID（一覧の順）。残る一覧にも持ち越しにも入らない。1 件も無ければ欄を持たない
   * （今の記録とバイト列で同じにする。Issue #550）
   */
  readonly nonRequirements?: readonly string[];
}

/** 判定の完全性：対象の全要件にちょうど 1 判定（欠落・重複・対象の外は例外） */
function assertComplete(
  judgments: readonly { readonly requirementId: string; readonly verdict: string }[],
  targets: readonly string[],
  allowed: readonly string[],
  what: string,
): void {
  const targetSet = new Set(targets);
  const seen = new Set<string>();
  for (const judgment of judgments) {
    if (!targetSet.has(judgment.requirementId)) throw new Error(`${what}：対象の外の要件 ID の判定がある`);
    if (seen.has(judgment.requirementId)) throw new Error(`${what}：同じ要件の判定が重なっている`);
    if (!allowed.includes(judgment.verdict)) throw new Error(`${what}：判定の値が知らないものである`);
    seen.add(judgment.requirementId);
  }
  if (seen.size !== targetSet.size) throw new Error(`${what}：判定が欠けた要件がある（不完全な結果）`);
}

const reasonOf = (judgment: DeclJudgment): string =>
  judgment.verdict === "reject" ? judgment.kind : judgment.verdict;

/**
 * 持ち越しの集合と除く範囲を導く（§1.2）。SHA の合わない結果・不完全な結果は例外で断る。
 * B3' の対象は、T1・T1'' で持ち越しにならなかった要件である。
 */
export async function deriveCarryOver(input: CarryOverInput): Promise<CarryOver> {
  const { list, table } = input;
  const ids = list.requirements.map((requirement) => requirement.id);
  const reasons = new Map<string, CarryOverReason[]>();
  const add = (requirementId: string, origin: CarryOverOrigin, reason: string): void => {
    const listed = reasons.get(requirementId) ?? [];
    listed.push({ origin, reason });
    reasons.set(requirementId, listed);
  };

  const tableSha256 = await nameTableSha256(table);
  if (input.semanticCheck.tableSha256 !== tableSha256) {
    throw new Error("持ち越し：表の意味の点検の結果が、採用した表の SHA-256 と合わない");
  }

  // name-table（T1 の unresolved）
  const verificationById = new Map(table.verification.map((entry) => [entry.requirementId, entry] as const));
  for (const id of ids) {
    const verification = verificationById.get(id);
    if (verification === undefined) throw new Error("持ち越し：採用した表に確かめ方の無い要件がある");
    if (verification.kind === "unresolved") add(id, "name-table", verification.reason);
  }

  // semantic-check（T1''。対象は unresolved を除く全要件）。受理で除く確かめ方の要件は、受理されたときだけ要件でない文
  const semanticTargets = ids.filter((id) => !reasons.has(id));
  assertComplete(input.semanticCheck.judgments, semanticTargets, ["accept", "reject"], "表の意味の点検");
  const excludedKinds = new Set((input.ledger ?? PROPERTY_LEDGER_VIEW).excludedWhenAcceptedKinds);
  const nonRequirementSet = new Set<string>();
  for (const judgment of input.semanticCheck.judgments) {
    if (judgment.verdict === "reject") add(judgment.requirementId, "semantic-check", judgment.kind);
    else if (excludedKinds.has(verificationById.get(judgment.requirementId)?.kind ?? "")) nonRequirementSet.add(judgment.requirementId);
  }
  const nonRequirements = ids.filter((id) => nonRequirementSet.has(id));

  // decl-check（B3'。対象は T1・T1'' で残った要件。要件でない文は対象に入れない）
  if (input.declCheck !== undefined) {
    const { declarationSha256, result } = input.declCheck;
    if (result.declarationSha256 !== declarationSha256) {
      throw new Error("持ち越し：宣言の意味の点検の結果が、採用した宣言の SHA-256 と合わない");
    }
    const declTargets = ids.filter((id) => !reasons.has(id) && !nonRequirementSet.has(id));
    assertComplete(result.judgments, declTargets, ["accept", "reject", "unmarked"], "宣言の意味の点検");
    for (const judgment of result.judgments) {
      if (judgment.verdict !== "accept") add(judgment.requirementId, "decl-check", reasonOf(judgment));
    }
  }

  // coverage（B6）
  if (input.coverage !== undefined) {
    const known = new Set(ids.filter((id) => !nonRequirementSet.has(id)));
    const seen = new Set<string>();
    for (const loss of input.coverage) {
      if (!known.has(loss.requirementId)) throw new Error("持ち越し：網羅の落ちに一覧の外の要件 ID がある");
      if (seen.has(loss.requirementId)) throw new Error("持ち越し：網羅の落ちに同じ要件が重なっている");
      if (loss.units.length === 0) throw new Error("持ち越し：網羅の落ちに失った単位が無い");
      seen.add(loss.requirementId);
      add(loss.requirementId, "coverage", "lost-coverage-units");
    }
  }

  const carried = new Set(reasons.keys());
  const excludedRowIds = excludedRowIdsOf(table, carried);
  const dangling = danglingRowReferences(table, new Set(excludedRowIds));
  if (dangling.length > 0) {
    throw new Error("持ち越し：残る行の参照（所属 entity・見出しの元・参照先）が除いた行を指している");
  }
  const remainingRequirementIds = ids.filter((id) => !carried.has(id) && !nonRequirementSet.has(id));
  return {
    entries: ids.flatMap((id) => {
      const listed = reasons.get(id);
      return listed === undefined ? [] : [{ requirementId: id, reasons: listed }];
    }),
    excludedRowIds,
    remainingRequirementIds,
    allCarried: remainingRequirementIds.length === 0,
    ...(nonRequirements.length === 0 ? {} : { nonRequirements }),
  };
}

/**
 * 持ち越しで除く行：所属させた要件が全部持ち越しで、残る行（所属 entity・見出しの元・参照先）も残る試験も指さない行。
 * 指された行は残し、その行が指す行も残す（閉じるまで繰り返す）。`suite` は残る要件の試験（棄却を除いた後の組）を渡す。
 * 題材・要件の文・行の名前は見ない。残した行は**参照のためだけに残す行**で、残る要件のどれにも所属させない
 * （持ち主の要件は持ち越しのまま。名前の点検では残る行が指す名前を全行の表から引き、点検の対象にはしない）。
 */
export function excludedRowIdsOf(table: NameTable, carried: ReadonlySet<string>, suite?: TestSuite): readonly string[] {
  const owners = ownersByRowId(table);
  const excluded = new Set(
    table.rows
      .filter((row) => {
        const rowOwners = owners.get(row.id) ?? [];
        return rowOwners.length > 0 && rowOwners.every((owner) => carried.has(owner));
      })
      .map((row) => row.id),
  );
  for (const test of suite?.tests ?? []) {
    if (!carried.has(test.target.requirementId)) for (const id of referencedIdsOf(test)) excluded.delete(id);
  }
  for (let size = -1; size !== excluded.size; ) {
    size = excluded.size;
    for (const row of table.rows) {
      if (excluded.has(row.id)) continue;
      for (const id of [row.entity, row.groupBy?.field ?? null, row.refEntity, aggregateEntityOf(row)]) if (id !== null) excluded.delete(id);
    }
  }
  return table.rows.filter((row) => excluded.has(row.id)).map((row) => row.id);
}

/** 計算の行の集計元の entity の行（種別が集計で、表が集計元を持つときだけ） */
const aggregateEntityOf = (row: NameTable["rows"][number]): string | null =>
  row.type !== null && typeof row.type === "object" && "valueType" in row.type ? (row.type.aggregate?.entity ?? null) : null;

/** 除いた行を指す参照の位置（`field` は位置、`message` は固定文。値は埋めない） */
export interface DanglingReference {
  readonly field: string;
  readonly message: string;
}

/** 残る行（除かない行）の参照が、除いた行を指す位置を挙げる（所属 entity・`groupBy.field`・`refEntity`） */
export function danglingRowReferences(table: NameTable, excluded: ReadonlySet<string>): readonly DanglingReference[] {
  const found: DanglingReference[] = [];
  table.rows.forEach((row, index) => {
    if (excluded.has(row.id)) return;
    if (row.entity !== null && excluded.has(row.entity)) {
      found.push({ field: `rows[${index}].entity`, message: "残る行の所属 entity が除いた行を指している" });
    }
    const source = aggregateEntityOf(row);
    if (source !== null && excluded.has(source)) {
      found.push({ field: `rows[${index}].type.aggregate.entity`, message: "残る行の集計元が除いた行を指している" });
    }
    if (row.groupBy !== null && excluded.has(row.groupBy.field)) {
      found.push({ field: `rows[${index}].groupBy.field`, message: "残る行の見出しの元が除いた行を指している" });
    }
    if (row.refEntity !== null && excluded.has(row.refEntity)) {
      found.push({ field: `rows[${index}].refEntity`, message: "残る行の参照先が除いた行を指している" });
    }
  });
  return found;
}

/** 試験が参照する表の `id`（対象・参照データの対象・空の entity・構造の検査・入力と参照データの値の鍵） */
function referencedIdsOf(test: FixedTest): readonly string[] {
  const ids: string[] = [];
  if (test.target.roleId !== undefined) ids.push(test.target.roleId);
  for (const row of test.referenceData) {
    if (row.target.roleId !== undefined) ids.push(row.target.roleId);
    ids.push(...Object.keys(row.values));
  }
  if (test.inputContract !== undefined) ids.push(...test.inputContract.emptyEntities);
  if (test.assertion?.refEntity !== undefined) ids.push(test.assertion.refEntity);
  if (test.assertion?.role !== undefined) ids.push(test.assertion.role);
  if (isRecord(test.input)) ids.push(...Object.keys(test.input));
  return ids;
}

/** 残る試験の参照が、除いた行を指す位置を挙げる（`field` は試験の添字） */
export function danglingTestReferences(suite: TestSuite, excluded: ReadonlySet<string>): readonly DanglingReference[] {
  const found: DanglingReference[] = [];
  suite.tests.forEach((test, index) => {
    if (referencedIdsOf(test).some((id) => excluded.has(id))) {
      found.push({ field: `tests[${index}]`, message: "残る試験の参照が除いた行を指している" });
    }
  });
  return found;
}

/** 持ち越しを除いた版（一覧・表・v1 の写し） */
export interface PrunedForCarryOver {
  readonly list: RequirementList;
  readonly table: NameTable;
  /** 除いた表の v1 の写し（B3 に渡す役割の表・恒等の対応・所属） */
  readonly conversion: V1Conversion;
  /** 残る要件の試験（試験の組を渡したときだけ） */
  readonly suite?: TestSuite;
}

/**
 * 一覧・所属・B3 に渡す役割の表と恒等の対応から、持ち越しの要件と、その要件だけが所属させる行を除いた版を返す
 * （D14。共有する行は残す）。T1'' が受理した要件でない文（`nonRequirements`）も一覧・所属・確かめ方・分類・試験から除く
 * （所属 0 行なので除く行は増えない。Issue #550）。builder に見せる表（全行）は呼ぶ側が別に持つ。試験の組を渡せば、残る要件の試験に
 * 絞り、その参照が除いた行を指していれば例外で断る。残る行の参照が除いた行を指していても例外で断る。
 */
export function pruneForCarryOver(
  list: RequirementList,
  table: NameTable,
  carryOver: CarryOver,
  suite?: TestSuite,
): PrunedForCarryOver {
  const carried = new Set([
    ...carryOver.entries.map((entry) => entry.requirementId),
    ...(carryOver.nonRequirements ?? []),
  ]);
  const excluded = new Set(carryOver.excludedRowIds);
  const keep = <T extends { readonly requirementId: string }>(entries: readonly T[]): readonly T[] =>
    entries.filter((entry) => !carried.has(entry.requirementId));
  const pruned: NameTable = {
    rows: table.rows.filter((row) => !excluded.has(row.id)),
    ownership: keep(table.ownership).map((entry) => ({
      requirementId: entry.requirementId,
      roles: entry.roles.filter((role) => !excluded.has(role.id)),
    })),
    verification: keep(table.verification),
    classification: keep(table.classification),
  };
  if (danglingRowReferences(table, excluded).length > 0) {
    throw new Error("持ち越し：残る行の参照（所属 entity・見出しの元・参照先）が除いた行を指している");
  }
  const remainingSuite =
    suite === undefined
      ? undefined
      : {
          tests: suite.tests.filter((test) => !carried.has(test.target.requirementId)),
          ...(suite.classifications === undefined
            ? {}
            : { classifications: suite.classifications.filter((entry) => !carried.has(entry.requirementId)) }),
        };
  if (remainingSuite !== undefined && danglingTestReferences(remainingSuite, excluded).length > 0) {
    throw new Error("持ち越し：残る試験の参照が除いた行を指している");
  }
  return {
    list: { ...list, requirements: list.requirements.filter((requirement) => !carried.has(requirement.id)) },
    table: pruned,
    conversion: toV1(pruned),
    ...(remainingSuite === undefined ? {} : { suite: remainingSuite }),
  };
}

// ── 書けない要件の申告（旗 `v12.ids` の走りだけ。Issue #807・#847）────────────────────────
//
// C2 の unresolved は根拠として文書の制約 ID か台帳の未対応の観測の ID を 1 件以上持ち、C2' が正規化した ID で
// 一覧にあることを照らしている（#682・#725）。そのうち**根拠が文書の制約 ID だけ**の持ち越しを、v1 と同じ形の
// 申告（`UnwritableRequirement`）に写す。台帳の未対応の観測の ID を根拠にした unresolved は「確かめられない」で
// あって「書けない」ではないので写さない（観測 ID は文書の集合に無いので自然に外れる）。
//
// 了承済みの持ち越し（#841 の導出の結果。`acceptedCarried`）も申告に写す（#847。所有者の決定 11-10 で #807 の (d)
// を改めた）。導き直さず、同じ値を受け取る。部分は確定した仕様のその要件の了承済みの部分の文を `parts` の順に
// 1 部分 1 行で写す（v1 の照合の形。C2 の理由・根拠の ID は添えない）。

/**
 * 文書の制約 ID だけを根拠にした unresolved の、正規化した ID の並び（文書の集合の列挙順）。
 * `constraintIds` を正規化し、空を落とし、重なりを 1 つにする。1 件以上あり、**全部が文書の集合にある**ときだけ返し、
 * そうでなければ null（文書に無い ID・台帳の観測 ID を含む・0 件になる、のどれか）。
 */
export function documentBasisOf(
  constraintIds: readonly string[],
  documentConstraintIds: ReadonlySet<string>,
): readonly string[] | null {
  const normalized = [...new Set(constraintIds.map((id) => normalizeConstraintId(id)).filter((id) => id !== ""))];
  if (normalized.length === 0) return null;
  if (!normalized.every((id) => documentConstraintIds.has(id))) return null;
  // 出す並びは文書の集合の列挙順（表記揺れ・逆順・重複でも同じ並び）
  const wanted = new Set(normalized);
  return [...documentConstraintIds].filter((id) => wanted.has(id));
}

/** 申告の導出の入力 */
export interface UnwritableClaimsInput {
  /** 有効な一覧（要件の文と引用を写す元） */
  readonly list: RequirementList;
  /** 採用した表（unresolved の理由と根拠） */
  readonly table: NameTable;
  /** 文書（制約 ID の集合） */
  readonly documents: readonly PromptDocument[];
  /** 最終の持ち越し（`carry-over.json` と同じ集合・同じ順） */
  readonly entries: readonly CarryOverEntry[];
  /**
   * 計画で了承して除いた部分（Issue #841）。了承済みの持ち越しの部分の文を写す元であり、文書の根拠の規則で
   * 全部が了承済みの要件を外す条件にも使う（Issue #847）
   */
  readonly acceptedParts?: AcceptedParts;
  /**
   * 了承済みの持ち越しの要件 ID（#841 の導出の結果。導き直さない。Issue #847）。省けば 0 件
   */
  readonly acceptedCarried?: readonly string[];
}

/**
 * 根拠が文書の制約 ID だけの unresolved の持ち越し（了承済みでない側）の理由と根拠を返す（当たらなければ null）。
 * 申告（`deriveUnwritableClaims` の了承済みでない側）と B1 に渡す塊（`deriveUnwritableForWriter`）が同じ条件を使う。
 * 出どころに name-table があり、確かめ方が unresolved で、根拠が文書の制約 ID だけで、全部が了承済みでない（Issue #807・#847）。
 */
function documentUnwritableOf(
  entry: CarryOverEntry,
  verificationById: ReadonlyMap<string, NameTableVerification>,
  documentConstraintIds: ReadonlySet<string>,
  acceptedParts: AcceptedParts | undefined,
): { readonly reason: string; readonly constraintIds: readonly string[] } | null {
  if (!entry.reasons.some((reason) => reason.origin === "name-table")) return null;
  if (acceptedParts?.basis.byRequirement.get(entry.requirementId)?.allAccepted === true) return null;
  const verification = verificationById.get(entry.requirementId);
  if (verification === undefined || verification.kind !== "unresolved") return null;
  const constraintIds = documentBasisOf(verification.constraintIds, documentConstraintIds);
  if (constraintIds === null) return null;
  return { reason: verification.reason, constraintIds };
}

/**
 * 最終の持ち越しから、書けない要件の申告を導く（純粋。一覧の順）。次のどちらかに当たる要件を写す：
 *   - 了承済みの持ち越し（`acceptedCarried`。部分は了承済みの部分の文を `parts` の順に 1 部分 1 行）
 *   - 根拠が文書の制約 ID だけで、出どころに name-table があり、**全部が了承済みでない**持ち越し（部分は 1 件で、
 *     C2 の理由の末尾に「（根拠: ID・ID）」を添える）
 * LLM に書き直させない。
 */
export function deriveUnwritableClaims(input: UnwritableClaimsInput): readonly UnwritableRequirement[] {
  const documentConstraintIds = constraintIdsIn(input.documents);
  const requirementById = new Map(input.list.requirements.map((requirement) => [requirement.id, requirement] as const));
  const verificationById = new Map(input.table.verification.map((entry) => [entry.requirementId, entry] as const));
  const acceptedCarried = new Set(input.acceptedCarried ?? []);
  const acceptedById = new Map(
    (input.acceptedParts?.requirements ?? []).map((entry) => [entry.requirementId, entry] as const),
  );
  const claims: UnwritableRequirement[] = [];
  for (const entry of input.entries) {
    if (acceptedCarried.has(entry.requirementId)) {
      const requirement = requirementById.get(entry.requirementId);
      const accepted = acceptedById.get(entry.requirementId);
      if (requirement === undefined || accepted === undefined) continue;
      claims.push({
        requirementId: entry.requirementId,
        text: requirement.text,
        quote: requirement.quote,
        unwritable: accepted.parts.map((part) => part.text),
      });
      continue;
    }
    const found = documentUnwritableOf(entry, verificationById, documentConstraintIds, input.acceptedParts);
    if (found === null) continue;
    const requirement = requirementById.get(entry.requirementId);
    if (requirement === undefined) continue;
    claims.push({
      requirementId: entry.requirementId,
      text: requirement.text,
      quote: requirement.quote,
      unwritable: [`${found.reason}（根拠: ${found.constraintIds.join("・")}）`],
    });
  }
  return claims;
}

// ── B1 に渡す「書けないと判断した要件」（旗 `v12.ids` の走りだけ。Issue #976）────────────────────
//
// B1 は要件の文と名前の表の全行だけを見て書くので、申告した決まりを違う決まり（逆の向き・別の条件・別の範囲など）に
// 置き換えて宣言に書くことがある。**判断と理由を渡し、置き換えて書くことだけを禁じる**（同じ結果になる書き方は禁じない）。
// 渡すのは 4 欄だけ——要件 ID・表の確かめ方の理由（そのまま）・根拠の制約 ID（申告と同じ並び）・その要件だけが所属させる行。
// 試験の期待・点検の判定・分類は渡さない。条件は申告の了承済みでない側と同じ（`documentUnwritableOf`）。

/** B1 に渡す「書けないと判断した要件」の 1 件（4 欄だけ） */
export interface UnwritableForWriter {
  readonly requirementId: string;
  /** 表の確かめ方の理由の文（そのまま） */
  readonly reason: string;
  /** 根拠の制約 ID（申告と同じ並び。文書の集合の列挙順） */
  readonly constraintIds: readonly string[];
  /** その要件だけが所属させる行の ID（持ち越しで除いた行のうち。共有する行は入らない） */
  readonly rowIds: readonly string[];
}

/** B1 に渡す「書けないと判断した要件」を導く入力 */
export interface UnwritableForWriterInput {
  /** 採用した表（持ち越しで除いた行も含む全行） */
  readonly table: NameTable;
  readonly documents: readonly PromptDocument[];
  /** その時点の持ち越し（一覧の順） */
  readonly entries: readonly CarryOverEntry[];
  /** 持ち越しで除いた行（`CarryOver.excludedRowIds`） */
  readonly excludedRowIds: readonly string[];
  /** 計画で了承して除いた部分（全部が了承済みの要件は渡さない。Issue #841） */
  readonly acceptedParts?: AcceptedParts;
}

/**
 * その時点の持ち越しと採用した表から、B1 に渡す「書けないと判断した要件」を導く（純粋。持ち越しの順）。
 * 条件は申告（`deriveUnwritableClaims`）の了承済みでない側と同じ。0 件なら空の並び。
 */
export function deriveUnwritableForWriter(input: UnwritableForWriterInput): readonly UnwritableForWriter[] {
  const documentConstraintIds = constraintIdsIn(input.documents);
  const verificationById = new Map(input.table.verification.map((entry) => [entry.requirementId, entry] as const));
  const excluded = new Set(input.excludedRowIds);
  const owners = ownersByRowId(input.table);
  return input.entries.flatMap((entry) => {
    const found = documentUnwritableOf(entry, verificationById, documentConstraintIds, input.acceptedParts);
    if (found === null) return [];
    const rowIds = input.table.rows
      .filter((row) => {
        if (!excluded.has(row.id)) return false;
        const rowOwners = owners.get(row.id) ?? [];
        return rowOwners.length === 1 && rowOwners[0] === entry.requirementId;
      })
      .map((row) => row.id);
    return [{ requirementId: entry.requirementId, reason: found.reason, constraintIds: found.constraintIds, rowIds }];
  });
}
