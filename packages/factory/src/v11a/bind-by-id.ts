// 表の `id` による結び付け・該当箇所の印・追加の要素（07-architecture-v1.1a.md §1.1・§2.1・D4・D11。Issue #505）。
//
// v1 の `bindTests` は対応表の候補を名前だけで絞るので、同じ要件が別 entity の同名の項目を所属させると
// `ambiguous` になる（`stages/bind.ts`）。v1.1α は**表の `id` →（種類・entity の名前・名前）→ 宣言の場所**を
// 決定的に引き、**試験 ID で引く写像**を返す（並びで引かない。棄却で並びが変わっても古い位置を使わない）。
//
//   - 宣言に無ければ未解決（`unbound`。v1 の `BindCause` の `no-candidate`）。表に無い `id` は `no-mapping`
//   - validate の試験は v1 と同じく**項目の名前で検査を探す**（M-03 は残る。表に validation の行が無い。D3）。その場所の
//     持ち主は `requiredValidationLocation` 1 つで、B1・直す段に渡す「要る検査の骨組み」も同じ関数から導く（Issue #666）
//
// B3' の印（`markRows`）は、表の `id` ごとに正規化した JSON の中の該当箇所（要素の種類・名前・経路）と
// 参照先（式が参照する計算・項目、画面の `show`・`highlight` が指す項目と計算、集計の `entity` と `groupBy`
// ほか）を引き当てる。**「どこを見るか」を示すだけで点検の範囲を狭めない**（B3' には宣言の全文を渡す）。
// 引き当てられない `id` は印なし（受理せず持ち越す判定は A5）。
//
// 表に無い追加の要素の一覧の**正本は `extraElementsOf` 1 つ**である（B3' の入力と記録が同じ値を使う。D4）。
//
// LLM を呼ばない純粋な関数だけを置く。
import {
  isAppComputed,
  isComputedAggregate,
  isComputedExpression,
  isComputedSettle,
  isGroupComputed,
  type Aggregate,
  type Computed,
  type NormalizedAppSpec,
} from "@musunest/appspec-schema";
import { parseExpression, type AstNode } from "@musunest/spec-engine";
import type {
  CorrespondenceEntry,
  DeclarationLocation,
  FixedTest,
  TestSuite,
} from "../pipeline.js";
import type { BindCause, BindResult } from "../stages/bind.js";
import { declarationHasLocation, declarationKindOfRole } from "../stages/correspondence.js";
import { deriveOwnership, type NameTable, type NameTableRow } from "./names.js";
import type { TestObserves } from "./stages/test-spec.js";

// ── 表の `id` → 宣言の場所 ────────────────────────────────────────────

/** 表の行の、宣言での場所（種類・所属 entity の名前・名前）。所属 entity の行が引けなければ undefined */
export function rowLocation(table: NameTable, id: string): DeclarationLocation | undefined {
  const row = table.rows.find((candidate) => candidate.id === id);
  if (row === undefined) return undefined;
  return locationOfRow(table, row);
}

function locationOfRow(table: NameTable, row: NameTableRow): DeclarationLocation | undefined {
  let entity: string | null = null;
  if (row.entity !== null) {
    const owner = table.rows.find((candidate) => candidate.id === row.entity && candidate.kind === "entity");
    if (owner === undefined) return undefined;
    entity = owner.name;
  }
  return { kind: declarationKindOfRole(row.kind), entity, name: row.name };
}

const locationKey = (location: DeclarationLocation): string =>
  `${location.kind}\u0000${location.entity ?? ""}\u0000${location.name}`;

/** entity の `id` → 宣言の名前（宣言にその entity が在るものだけ。参照データの行の entity を引く） */
export function entityNamesById(app: NormalizedAppSpec, table: NameTable): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const row of table.rows) {
    if (row.kind !== "entity") continue;
    if (app.spec.entities.some((entity) => entity.name === row.name)) names.set(row.id, row.name);
  }
  return names;
}

/** 結び付けの結果（試験 ID で引く写像と、entity の `id` → 宣言の名前） */
export interface IdBindings {
  readonly bindings: ReadonlyMap<string, BindResult>;
  readonly entityNames: ReadonlyMap<string, string>;
}

/**
 * 試験ごとに、表の `id` で宣言の場所を決定的に引く（D11）。試験 ID → 結果の写像を返す。
 *
 *   - selector の `roleId` が表に無い → `unbound`（`no-mapping`）
 *   - 試験の対象の種類が表の行の種類と合わない・所属 entity の行が引けない → `unbound`（`no-candidate`）
 *   - validate の試験 → 所属 entity の検査のうち、**行の名前と同じ名前**の検査を探す（M-03。v1 と同じ）。
 *     旗 `v12.ids` の走りでは、検査を観測する項目の validate の試験に限り、同じ名前の検査が無ければ同じ entity で
 *     式がちょうどその項目だけを参照する検査に結ぶ（候補 1 つなら結び、0 なら今の不一致、2 つ以上なら未解決。Issue #1092）
 *   - 場所が宣言に無い → `unbound`（`no-candidate`）
 */
export interface BindTestsByIdOptions {
  /** 旗 `v12.ids` の走り。項目の validate の試験を、名前が合わないときだけ参照の集合で結ぶ（Issue #1092） */
  readonly ids?: boolean;
  /** 観測する性質の写像。旗 `v12.ids` の新しい道を、検査を観測する試験に限る（Issue #1092） */
  readonly observes?: ReadonlyMap<string, TestObserves>;
}

export function bindTestsById(
  app: NormalizedAppSpec,
  table: NameTable,
  suite: TestSuite,
  options: BindTestsByIdOptions = {},
): IdBindings {
  const rowById = new Map(table.rows.map((row) => [row.id, row] as const));
  const verificationById = new Map(table.verification.map((entry) => [entry.requirementId, entry] as const));
  const expressionRequirements = validationExpressionRequirementsOf(table);
  const world = validationWorldOf(app);
  const bindings = new Map<string, BindResult>();
  const unbound = (testId: string, cause: BindCause, detail: string): void => {
    bindings.set(testId, { kind: "unbound", testId, cause, detail });
  };
  for (const test of suite.tests) {
    const roleId = test.target.roleId;
    const row = roleId === undefined ? undefined : rowById.get(roleId);
    if (row === undefined) {
      unbound(test.id, "no-mapping", "試験の対象の ID が名前の表に無い");
      continue;
    }
    // 旗 `v12.ids` の検査の式（validation-expression）の要件の validate の試験は、名前ではなく参照の集合で結ぶ（Issue #801）
    const requirement = expressionRequirements.get(test.target.requirementId);
    if (test.operation === "validate" && verificationById.get(test.target.requirementId)?.kind === "validation-expression") {
      if (row.kind !== test.target.kind || requirement === undefined) {
        unbound(test.id, "no-candidate", "表の ID が指す場所が宣言に無い");
        continue;
      }
      if (requirement.conflict) {
        unbound(test.id, "ambiguous", "同じ entity で同じ対象の集合を持つ要件が複数あり、検査が 1 つに決まらない");
        continue;
      }
      const selected = selectValidationOf({
        world,
        entity: requirement.entity,
        targets: requirement.targets,
        requestedName: null,
        allowReferenceFallback: true,
      });
      if (selected.kind === "none") {
        unbound(test.id, "no-candidate", "式がちょうど対象の項目を参照する検査が宣言に無い");
        continue;
      }
      if (selected.kind === "ambiguous") {
        unbound(test.id, "ambiguous", "式がちょうど対象の項目を参照する検査が複数あり、1 つに決まらない");
        continue;
      }
      const location: DeclarationLocation = { kind: "validation", entity: requirement.entity, name: selected.name };
      if (!declarationHasLocation(app, location)) {
        unbound(test.id, "no-candidate", "表の ID が指す場所が宣言に無い");
        continue;
      }
      bindings.set(test.id, { kind: "bound", testId: test.id, location });
      continue;
    }
    // ほかの種類の validate の試験の場所は `requiredValidationLocation` 1 つが決める（M-03。v1 と同じ。Issue #666）
    const required: DeclarationLocation | undefined =
      test.operation === "validate"
        ? requiredValidationLocation(table, test)
        : row.kind === test.target.kind
          ? locationOfRow(table, row)
          : undefined;
    let location = required;
    if (
      test.operation === "validate" &&
      required !== undefined &&
      required.entity !== null &&
      row.kind === "field" &&
      options.ids === true
    ) {
      const observed = options.observes?.get(test.id);
      if (observed !== undefined && VALIDATION_OBSERVES.has(observed)) {
        // 名前が合う検査を先に採り、無いときだけ式がちょうど対象の項目を参照する検査に結ぶ（Issue #1092）
        const selected = selectValidationOf({
          world,
          entity: required.entity,
          targets: [required.name],
          requestedName: required.name,
          allowReferenceFallback: true,
        });
        if (selected.kind === "ambiguous") {
          unbound(test.id, "ambiguous", "式がちょうど対象の項目を参照する検査が複数あり、1 つに決まらない");
          continue;
        }
        location =
          selected.kind === "linked" ? { kind: "validation", entity: required.entity, name: selected.name } : undefined;
      }
    }
    if (location === undefined || !declarationHasLocation(app, location)) {
      unbound(test.id, "no-candidate", "表の ID が指す場所が宣言に無い");
      continue;
    }
    bindings.set(test.id, { kind: "bound", testId: test.id, location });
  }
  return { bindings, entityNames: entityNamesById(app, table) };
}

// ── validate の試験が要求する検査の場所と、要る検査の骨組み（Issue #666）──────────────────────────

/**
 * validate の試験 1 件が**要求する検査の場所**（結び付けの契約。M-03：名前で結ぶ）。表の id の結び付け
 * （`bindTestsById`）はこの関数で validate の場所を決める。要る検査の骨組み（`requiredValidationsOf`）も同じ関数から導く。
 *
 *   - 項目の行 → 所属 entity の名前・項目の名前
 *   - entity の行 → その entity の名前・entity の名前
 *   - validate でない・表に無い id・試験の対象の種類が行の種類と合わない・所属 entity の行が引けない → undefined
 */
export function requiredValidationLocation(table: NameTable, test: FixedTest): DeclarationLocation | undefined {
  if (test.operation !== "validate") return undefined;
  const roleId = test.target.roleId;
  const row = roleId === undefined ? undefined : table.rows.find((candidate) => candidate.id === roleId);
  if (row === undefined || row.kind !== test.target.kind) return undefined;
  const base = locationOfRow(table, row);
  if (base === undefined) return undefined;
  return { kind: "validation", entity: row.kind === "entity" ? row.name : base.entity, name: row.name };
}

/**
 * 要る検査の骨組み 1 件（B1・直す段にデータで渡す）。要件 ID・所属 entity の名前・対象の項目の名前の並び（表の順）・要求する
 * 試験 ID の並び・競合の印だけを持つ（検査の名前・式・期待・分類・宣言・表の名前の写しは持たない。R2-1。Issue #801）。
 * 確かめ方が検査の式（validation-expression）の要件は要件ごとに 1 件（`targets` は要件の対象の項目）。ほかの種類の要件は
 * 名前で結ぶ契約のままなので、対象の行ごとに 1 件（`targets` はその行の名前 1 つ）にする（Issue #666・#801）。
 */
export interface RequiredValidation {
  readonly requirementId: string;
  readonly entity: string | null;
  readonly targets: readonly string[];
  readonly testIds: readonly string[];
  readonly conflict: boolean;
}

/** 名前の集合が同じか（順不同・重複なしの集合として比べる） */
export function sameNameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const name of left) if (!right.has(name)) return false;
  return true;
}

/** entity と正規化した対象の集合から組む鍵（順不同・重複なし） */
export function normalizedTargetsKey(entity: string | null, targets: readonly string[]): string {
  return `${entity ?? ""}\u0000${[...new Set(targets)].sort().join("\u0000")}`;
}

// ── 検査の式が参照する項目の集合（旗 v12.ids の要件。Issue #801）──────────────────────────

/**
 * 検査の式の名前解決に要る宣言の写し。正規化した宣言（`validationWorldOf`）と、読んだ原文
 * （`validationWorldOfDocument`）の両方から同じ形に組む。`expression` が null の計算（集計・精算）は名前解決には使うが
 * 項目を足さない
 */
export interface ValidationWorld {
  readonly entities: readonly { readonly name: string; readonly fields: readonly string[] }[];
  readonly computations: readonly { readonly name: string; readonly entity: string | null; readonly expression: string | null }[];
  readonly validations: readonly { readonly name: string; readonly entity: string; readonly expression: string }[];
}

/** 正規化した宣言から、検査の式の名前解決に要る写しを組む */
export function validationWorldOf(app: NormalizedAppSpec): ValidationWorld {
  return {
    entities: app.spec.entities.map((entity) => ({ name: entity.name, fields: Object.keys(entity.fields) })),
    computations: app.spec.computed.map((computed) => ({
      name: computed.name,
      entity: computedEntity(computed),
      expression: isComputedExpression(computed) ? computed.expression : null,
    })),
    validations: app.spec.validations.map((validation) => ({
      name: validation.name,
      entity: validation.entity,
      expression: validation.expression,
    })),
  };
}

const documentRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 原文を読んだ宣言（spec-engine の `readSpecDocument` の `document`）から、同じ写しを組む */
export function validationWorldOfDocument(document: Record<string, unknown>): ValidationWorld {
  const list = (value: unknown): readonly Record<string, unknown>[] =>
    Array.isArray(value) ? value.filter(documentRecord) : [];
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  return {
    entities: list(document["entities"]).flatMap((entity) => {
      const name = text(entity["name"]);
      const fields = entity["fields"];
      return name === undefined || !documentRecord(fields) ? [] : [{ name, fields: Object.keys(fields) }];
    }),
    computations: list(document["computed"]).flatMap((computed) => {
      const name = text(computed["name"]);
      if (name === undefined) return [];
      const expression = text(computed["expression"]);
      const entity = text(computed["entity"]) ?? null;
      return [{ name, entity, expression: expression ?? null }];
    }),
    validations: list(document["validations"]).flatMap((validation) => {
      const name = text(validation["name"]);
      const entity = text(validation["entity"]);
      const expression = text(validation["expression"]);
      return name === undefined || entity === undefined || expression === undefined ? [] : [{ name, entity, expression }];
    }),
  };
}

/**
 * 検査の式（同じ entity の項目と、その entity の計算）が参照する**項目の名前の集合**（順不同・重複なし）。計算の式は何段でも
 * 辿って項目に写す（集計・精算の計算は項目を足さない）。構文解析か名前解決に失敗した式・循環する計算を辿った式は null
 * （候補にしない。部分集合として誤採用しない）。Issue #801
 */
export function referenceFieldNamesOf(
  world: ValidationWorld,
  entity: string,
  expression: string,
): ReadonlySet<string> | null {
  const host = world.entities.find((candidate) => candidate.name === entity);
  if (host === undefined) return null;
  const fields = new Set(host.fields);
  const expressions = new Map<string, string>();
  const otherComputed = new Set<string>();
  for (const computed of world.computations) {
    if (computed.entity !== entity) continue;
    if (computed.expression === null) otherComputed.add(computed.name);
    else expressions.set(computed.name, computed.expression);
  }
  const result = new Set<string>();
  let failed = false;
  const walkExpression = (text: string, visiting: ReadonlySet<string>): void => {
    const parsed = parseExpression(text);
    if (!parsed.ok) {
      failed = true;
      return;
    }
    const walk = (node: AstNode): void => {
      if (failed) return;
      switch (node.kind) {
        case "name": {
          if (fields.has(node.name)) {
            result.add(node.name);
            return;
          }
          const inner = expressions.get(node.name);
          if (inner !== undefined) {
            if (visiting.has(node.name)) {
              failed = true;
              return;
            }
            walkExpression(inner, new Set([...visiting, node.name]));
            return;
          }
          // 集計・精算の計算は名前としては解決するが、項目を足さない。解決できない名前は失敗
          if (!otherComputed.has(node.name)) failed = true;
          return;
        }
        case "member":
          failed = true;
          return;
        case "unary":
          walk(node.operand);
          return;
        case "binary":
          walk(node.left);
          walk(node.right);
          return;
        case "call":
          node.args.forEach(walk);
          return;
        case "number":
        case "string":
          return;
      }
    };
    walk(parsed.ast);
  };
  walkExpression(expression, new Set());
  return failed ? null : result;
}

/**
 * 検査の式が、同じ entity の項目のうち `targets` の集合**だけ**を参照するか（Issue #1092）。構文解析か名前解決に
 * 失敗した式は false（候補にしない）。結び付け・直す場所・追加した検査の照合・B3' が同じ述語を使う
 */
export function validationReferencesExactly(
  world: ValidationWorld,
  entity: string | null,
  expression: string,
  targets: readonly string[],
): boolean {
  if (entity === null) return false;
  const references = referenceFieldNamesOf(world, entity, expression);
  return references !== null && sameNameSet(references, targetNameSet(targets));
}

/** 宣言の検査 1 つが、対象の項目の集合だけを参照するか */
function validationMatchesTargets(
  world: ValidationWorld,
  validation: ValidationWorld["validations"][number],
  targets: readonly string[],
): boolean {
  return validationReferencesExactly(world, validation.entity, validation.expression, targets);
}

/** 宣言の検査から、entity と対象に結び付く 1 つを選んだ結果（Issue #1092） */
export type ValidationSelection =
  | { readonly kind: "linked"; readonly name: string }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous" };

/** 結び付く検査を選ぶ問い（`selectValidationOf`） */
export interface ValidationSelectionQuery {
  readonly world: ValidationWorld;
  readonly entity: string | null;
  readonly targets: readonly string[];
  /** 名前で結ぶ契約の要求する検査の名前。null なら名前一致を見ない（検査の式の要件） */
  readonly requestedName: string | null;
  /** 名前一致が無いときに、同じ entity で式が対象だけを参照する検査を探すか */
  readonly allowReferenceFallback: boolean;
}

/**
 * 宣言の検査から、entity と対象に結び付く 1 つを決める（純粋。Issue #1092）。結び付け（`bindTestsById`）・直す場所
 * （`locateFailures`）・追加した検査の照合（`field-repair.ts` の参照の集合）・B3' の結び付いた検査の名前
 * （`linkedValidationsByRequirement`）が同じ決まりを使う。
 *
 *   - 名前で結ぶ契約で `requestedName` がその entity の検査に在れば、それが結び付く（式がほかの項目も参照しても先に採る）
 *   - 無ければ、`allowReferenceFallback` が真のときだけ、同じ entity で式が `targets` の集合だけを参照する検査を探す
 *   - 候補が 1 つなら結び、0 なら `none`、2 つ以上なら `ambiguous`（先頭を選ばない）
 */
export function selectValidationOf(query: ValidationSelectionQuery): ValidationSelection {
  const { world, entity, targets, requestedName, allowReferenceFallback } = query;
  if (entity === null) return { kind: "none" };
  const inEntity = world.validations.filter((validation) => validation.entity === entity);
  if (requestedName !== null) {
    if (inEntity.some((validation) => validation.name === requestedName)) {
      return { kind: "linked", name: requestedName };
    }
  }
  if (!allowReferenceFallback) return { kind: "none" };
  const candidates = inEntity.filter((validation) => validationMatchesTargets(world, validation, targets));
  if (candidates.length === 1) return { kind: "linked", name: candidates[0]!.name };
  if (candidates.length > 1) return { kind: "ambiguous" };
  return { kind: "none" };
}

/** 要件の対象の項目を、名前の集合にする */
const targetNameSet = (targets: readonly string[]): ReadonlySet<string> => new Set(targets);

/** 検査の式で確かめる要件 1 件（表の `verification` と `targets` から導く。Issue #801） */
export interface ValidationExpressionRequirement {
  readonly requirementId: string;
  readonly entity: string;
  /** 対象の項目の名前の並び（表の順） */
  readonly targets: readonly string[];
  /** 対象の項目の行の id の並び（表の順） */
  readonly rowIds: readonly string[];
  /** 同じ entity で同じ対象の集合を持つ別の要件がある */
  readonly conflict: boolean;
}

/**
 * 表の確かめ方が検査の式（validation-expression）の要件を、要件 ID で引ける形に導く（純粋）。`targets` の行を同じ entity の
 * 項目として引き、名前を**表の行の順**に並べる。行が引けない要件は入れない。`conflict` は同じ entity で同じ名前の集合を持つ
 * 別の要件があること（Issue #801）
 */
export function validationExpressionRequirementsOf(table: NameTable): ReadonlyMap<string, ValidationExpressionRequirement> {
  const rowById = new Map(table.rows.map((row) => [row.id, row] as const));
  const rowIndex = new Map(table.rows.map((row, index) => [row.id, index] as const));
  const preliminary: {
    readonly requirementId: string;
    readonly entity: string;
    readonly rows: readonly NameTableRow[];
  }[] = [];
  for (const verification of table.verification) {
    if (verification.kind !== "validation-expression") continue;
    const rows = verification.targets.flatMap((id) => {
      const row = rowById.get(id);
      return row === undefined || row.kind !== "field" ? [] : [row];
    });
    if (rows.length !== verification.targets.length || rows.length === 0) continue;
    const entityId = rows[0]?.entity ?? null;
    const entityRow = entityId === null ? undefined : rowById.get(entityId);
    if (entityRow === undefined || entityRow.kind !== "entity") continue;
    if (rows.some((row) => row.entity !== entityId)) continue;
    preliminary.push({ requirementId: verification.requirementId, entity: entityRow.name, rows });
  }
  const requirements = new Map<string, ValidationExpressionRequirement>();
  for (const entry of preliminary) {
    const ordered = [...entry.rows].sort((a, b) => (rowIndex.get(a.id) ?? 0) - (rowIndex.get(b.id) ?? 0));
    const names = ordered.map((row) => row.name);
    const conflict = preliminary.some(
      (other) =>
        other !== entry &&
        other.entity === entry.entity &&
        sameNameSet(targetNameSet(other.rows.map((row) => row.name)), targetNameSet(names)),
    );
    requirements.set(entry.requirementId, {
      requirementId: entry.requirementId,
      entity: entry.entity,
      targets: names,
      rowIds: ordered.map((row) => row.id),
      conflict,
    });
  }
  return requirements;
}

/**
 * validate の試験のうち、検査（宣言の validations）を要求する観測する性質（M-03。検査の式も `validation` と同じに扱う暫定。
 * Issue #800）
 */
export const VALIDATION_OBSERVES: ReadonlySet<string> = new Set(["validation", "validation-expression"]);

/**
 * 固定した組と表から、要る検査の骨組みを導く（純粋。宣言に依らない）。観測する性質が `validation`（と検査の式。Issue #800）の
 * validate の試験だけ（既定値・選択肢の集合の試験は専用の照合で検査を要求しないので除く）。同じ行の試験は 1 件にまとめ、並びは
 * 表の行の順（試験 ID は組の順）。同じ名前を 2 つ以上の行が要求すれば（別 entity の同名・同じ（entity・名前）を要求する entity の
 * 行と項目の行）、その全件に競合の印を付ける（並びで選ばない）。呼ぶ側は評価の文脈と同じ組（棄却・持ち越しで外した後の組）を渡す。
 */
export function requiredValidationsOf(
  table: NameTable,
  suite: TestSuite,
  observes: ReadonlyMap<string, TestObserves>,
): readonly RequiredValidation[] {
  const rowIndex = new Map(table.rows.map((row, index) => [row.id, index] as const));
  const rowById = new Map(table.rows.map((row) => [row.id, row] as const));
  const verificationById = new Map(table.verification.map((entry) => [entry.requirementId, entry] as const));
  const expressionRequirements = validationExpressionRequirementsOf(table);
  /** 検査の式の要件ごとの試験（要件ごとに 1 件） */
  const expressionTests = new Map<string, string[]>();
  /** それ以外の種類の要件の、対象の行ごとの試験（行ごとに 1 件。名前で結ぶ契約のまま） */
  const legacyEntries = new Map<string, { row: NameTableRow; location: DeclarationLocation; testIds: string[] }>();
  for (const test of suite.tests) {
    const observed = observes.get(test.id);
    if (observed === undefined || !VALIDATION_OBSERVES.has(observed) || test.operation !== "validate") continue;
    if (verificationById.get(test.target.requirementId)?.kind === "validation-expression") {
      if (!expressionRequirements.has(test.target.requirementId)) continue;
      const found = expressionTests.get(test.target.requirementId) ?? [];
      found.push(test.id);
      expressionTests.set(test.target.requirementId, found);
      continue;
    }
    const location = requiredValidationLocation(table, test);
    const row = test.target.roleId === undefined ? undefined : rowById.get(test.target.roleId);
    if (location === undefined || row === undefined) continue;
    const found = legacyEntries.get(row.id);
    if (found === undefined) legacyEntries.set(row.id, { row, location, testIds: [test.id] });
    else found.testIds.push(test.id);
  }
  type Ordered = { readonly index: number; readonly value: RequiredValidation };
  const ordered: Ordered[] = [];
  for (const [requirementId, testIds] of expressionTests) {
    const requirement = expressionRequirements.get(requirementId);
    if (requirement === undefined) continue;
    const index = rowIndex.get(requirement.rowIds[0] ?? "") ?? 0;
    ordered.push({
      index,
      value: { requirementId, entity: requirement.entity, targets: requirement.targets, testIds, conflict: requirement.conflict },
    });
  }
  const legacy = [...legacyEntries.values()];
  for (const entry of legacy) {
    ordered.push({
      index: rowIndex.get(entry.row.id) ?? 0,
      value: {
        requirementId: suite.tests.find((test) => entry.testIds.includes(test.id) && test.target.roleId === entry.row.id)?.target
          .requirementId ?? "",
        entity: entry.location.entity,
        targets: [entry.location.name],
        testIds: entry.testIds,
        // 名前で結ぶ契約のまま：別 entity の同名の行も同じ検査の名前を要求するので、名前が重なれば競合（Issue #666）
        conflict: legacy.some(
          (other) => other !== entry && other.location.name === entry.location.name,
        ),
      },
    });
  }
  ordered.sort((a, b) => a.index - b.index);
  return ordered.map((entry) => entry.value);
}

/**
 * 要件ごとの対応表を表から導く（所属させた行の場所の集合。導いた entity の所属を含む）。
 * `excludedRowIds` の行の場所は入れない（持ち越しで除く行。§1.2・D14）。要件の並びは表の所属の順。
 */
export function correspondenceFromTable(
  table: NameTable,
  excludedRowIds: ReadonlySet<string> = new Set(),
): readonly CorrespondenceEntry[] {
  const rowById = new Map(table.rows.map((row) => [row.id, row] as const));
  return deriveOwnership(table).map((entry) => {
    const seen = new Set<string>();
    const locations: DeclarationLocation[] = [];
    for (const role of entry.roles) {
      if (excludedRowIds.has(role.id)) continue;
      const row = rowById.get(role.id);
      const location = row === undefined ? undefined : locationOfRow(table, row);
      if (location === undefined || seen.has(locationKey(location))) continue;
      seen.add(locationKey(location));
      locations.push(location);
    }
    return { requirementId: entry.requirementId, locations };
  });
}

// ── 正規化した JSON の中の要素と経路 ─────────────────────────────────────

/** 宣言の要素 1 つ（種類・所属 entity の名前・名前・正規化した JSON の中の経路） */
export interface DeclarationElement extends DeclarationLocation {
  readonly path: string;
}

/** 宣言の全要素を、決まった順（entity と項目・検査・計算・操作・画面）で並べる */
export function declarationElementsOf(app: NormalizedAppSpec): readonly DeclarationElement[] {
  const elements: DeclarationElement[] = [];
  app.spec.entities.forEach((entity, index) => {
    elements.push({ kind: "entity", entity: null, name: entity.name, path: `spec.entities[${index}]` });
    for (const name of Object.keys(entity.fields)) {
      elements.push({ kind: "field", entity: entity.name, name, path: `spec.entities[${index}].fields.${name}` });
    }
  });
  app.spec.validations.forEach((validation, index) => {
    elements.push({ kind: "validation", entity: validation.entity, name: validation.name, path: `spec.validations[${index}]` });
  });
  app.spec.computed.forEach((computed, index) => {
    elements.push({ kind: "computation", entity: computedEntity(computed), name: computed.name, path: `spec.computed[${index}]` });
  });
  app.spec.actions.forEach((action, index) => {
    elements.push({ kind: "action", entity: action.entity, name: action.name, path: `spec.actions[${index}]` });
  });
  app.spec.views.forEach((view, index) => {
    elements.push({ kind: "view", entity: view.entity ?? null, name: view.name, path: `spec.views[${index}]` });
  });
  return elements;
}

function computedEntity(computed: Computed): string | null {
  return isAppComputed(computed) || isGroupComputed(computed) ? null : computed.entity;
}

/**
 * 表に無い追加の要素の一覧（D4）。宣言の entity・項目・計算・検査・操作・画面のうち、表の（種類・entity の名前・
 * 名前）に無いものを（名前・種類・経路）で返す。表に validation の行は無いので、検査は全部入る。
 * **一覧の正本はこの関数 1 つ**（B3' の入力と記録が同じ値を使う）。
 */
export function extraElementsOf(app: NormalizedAppSpec, table: NameTable): readonly DeclarationElement[] {
  const known = new Set<string>();
  for (const row of table.rows) {
    const location = locationOfRow(table, row);
    if (location !== undefined) known.add(locationKey(location));
  }
  return declarationElementsOf(app).filter((element) => !known.has(locationKey(element)));
}

// ── B3' の印（該当箇所と参照先）──────────────────────────────────────────

/** 参照の経路（どの欄からの参照か） */
export type MarkReferenceVia =
  | "expression"
  | "when"
  | "set"
  | "ref"
  | "aggregate-entity"
  | "aggregate-name"
  | "aggregate-groupBy"
  | "aggregate-where"
  | "settle"
  | "entity"
  | "show"
  | "highlight"
  | "columns"
  | "filters"
  | "widget";

/**
 * 参照先 1 つ。`path` は正規化した JSON の中の参照先の経路で、**宣言の中に引き当てられなければ null**
 * （式の名前が項目にも計算にも無い、など。`kind` は `unknown`）。
 */
export interface MarkReference {
  readonly kind: "entity" | "field" | "computation" | "unknown";
  readonly entity: string | null;
  readonly name: string;
  readonly via: MarkReferenceVia;
  readonly path: string | null;
}

/** 表の `id` 1 つの印（該当箇所と参照先） */
export interface DeclarationMark {
  readonly id: string;
  readonly element: DeclarationElement;
  readonly references: readonly MarkReference[];
}

class Resolver {
  constructor(private readonly app: NormalizedAppSpec) {}

  entityPath(name: string): string | null {
    const index = this.app.spec.entities.findIndex((entity) => entity.name === name);
    return index < 0 ? null : `spec.entities[${index}]`;
  }

  fieldPath(entity: string, name: string): string | null {
    const index = this.app.spec.entities.findIndex((candidate) => candidate.name === entity);
    const host = this.app.spec.entities[index];
    if (host === undefined || !Object.hasOwn(host.fields, name)) return null;
    return `spec.entities[${index}].fields.${name}`;
  }

  /** 計算の経路（`entity` が null ならアプリ全体・見出しごとの計算から、そうでなければその entity の計算から） */
  computedPath(entity: string | null, name: string): string | null {
    const index = this.app.spec.computed.findIndex(
      (computed) => computed.name === name && computedEntity(computed) === entity,
    );
    return index < 0 ? null : `spec.computed[${index}]`;
  }

  entity(name: string, via: MarkReferenceVia): MarkReference {
    const path = this.entityPath(name);
    return { kind: path === null ? "unknown" : "entity", entity: null, name, via, path };
  }

  field(entity: string, name: string, via: MarkReferenceVia): MarkReference {
    const path = this.fieldPath(entity, name);
    return { kind: path === null ? "unknown" : "field", entity, name, via, path };
  }

  /** 項目か、その entity の計算（行ごとの値の名前） */
  rowValue(entity: string, name: string, via: MarkReferenceVia): MarkReference {
    const field = this.fieldPath(entity, name);
    if (field !== null) return { kind: "field", entity, name, via, path: field };
    const computed = this.computedPath(entity, name);
    if (computed !== null) return { kind: "computation", entity, name, via, path: computed };
    return { kind: "unknown", entity, name, via, path: null };
  }

  /** アプリ全体・見出しごとの計算 */
  appValue(name: string, via: MarkReferenceVia): MarkReference {
    const path = this.computedPath(null, name);
    return { kind: path === null ? "unknown" : "computation", entity: null, name, via, path };
  }

  /** 式の中の名前（host が null ならアプリ全体の計算として引く） */
  expression(text: string, host: string | null, via: MarkReferenceVia): readonly MarkReference[] {
    const parsed = parseExpression(text);
    if (!parsed.ok) return [];
    const references: MarkReference[] = [];
    const walk = (node: AstNode): void => {
      switch (node.kind) {
        case "name":
          references.push(host === null ? this.appValue(node.name, via) : this.rowValue(host, node.name, via));
          return;
        case "member":
          references.push(this.rowValue(node.entity, node.name, via));
          return;
        case "unary":
          walk(node.operand);
          return;
        case "binary":
          walk(node.left);
          walk(node.right);
          return;
        case "call":
          node.args.forEach(walk);
          return;
        case "number":
        case "string":
          return;
      }
    };
    walk(parsed.ast);
    return references;
  }

  aggregate(aggregate: Aggregate): readonly MarkReference[] {
    const references: MarkReference[] = [this.entity(aggregate.entity, "aggregate-entity")];
    if (aggregate.name !== null) references.push(this.rowValue(aggregate.entity, aggregate.name, "aggregate-name"));
    if (aggregate.groupBy !== undefined) {
      references.push(this.field(aggregate.entity, aggregate.groupBy.field, "aggregate-groupBy"));
    }
    for (const key of Object.keys(aggregate.where)) {
      references.push(this.field(aggregate.entity, key, "aggregate-where"));
    }
    return references;
  }
}

function referencesOf(app: NormalizedAppSpec, resolver: Resolver, element: DeclarationElement): readonly MarkReference[] {
  const index = Number(/\[(\d+)\]/.exec(element.path)?.[1] ?? -1);
  switch (element.kind) {
    case "entity":
    case "validation":
      return [];
    case "field": {
      const declaration = app.spec.entities.find((entity) => entity.name === element.entity)?.fields[element.name];
      if (declaration === undefined || typeof declaration === "string") return [];
      if (declaration.type === "ref") return [resolver.entity(declaration.to, "ref")];
      if ("of" in declaration) return [resolver.entity(declaration.of, "ref")];
      return [];
    }
    case "computation": {
      const computed = app.spec.computed[index];
      if (computed === undefined) return [];
      if (isComputedSettle(computed)) {
        const { expense, amount, payer, shares } = computed.settle;
        return [
          resolver.entity(expense, "settle"),
          resolver.field(expense, amount, "settle"),
          resolver.field(expense, payer, "settle"),
          resolver.field(expense, shares, "settle"),
        ];
      }
      if (isComputedAggregate(computed)) return resolver.aggregate(computed.aggregate);
      if (isComputedExpression(computed)) {
        return resolver.expression(computed.expression, computedEntity(computed), "expression");
      }
      return [];
    }
    case "action": {
      const action = app.spec.actions[index];
      if (action === undefined) return [];
      const references: MarkReference[] = [resolver.entity(action.entity, "entity")];
      for (const key of Object.keys(action.set ?? {})) references.push(resolver.field(action.entity, key, "set"));
      if (action.when !== undefined) references.push(...resolver.expression(action.when, action.entity, "when"));
      return references;
    }
    case "view": {
      const view = app.spec.views[index];
      if (view === undefined) return [];
      const references: MarkReference[] = [];
      const host = view.entity;
      if (host !== undefined) {
        references.push(resolver.entity(host, "entity"));
        for (const name of view.show ?? []) references.push(resolver.rowValue(host, name, "show"));
        if (view.highlight !== undefined) references.push(resolver.rowValue(host, view.highlight, "highlight"));
        if (view.columns !== undefined) references.push(resolver.field(host, view.columns, "columns"));
        for (const name of view.filters ?? []) references.push(resolver.field(host, name, "filters"));
      }
      for (const part of view.widgets ?? []) {
        if (part.type === "ranking") {
          references.push(resolver.entity(part.entity, "widget"));
          references.push(resolver.rowValue(part.entity, part.by, "widget"));
          for (const name of part.show) references.push(resolver.rowValue(part.entity, name, "widget"));
        } else {
          references.push(resolver.appValue(part.value, "widget"));
        }
      }
      return references;
    }
  }
}

function dedupe(references: readonly MarkReference[]): readonly MarkReference[] {
  const seen = new Set<string>();
  return references.filter((reference) => {
    const key = `${reference.kind}\u0000${reference.entity ?? ""}\u0000${reference.name}\u0000${reference.via}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * B3' の印：表の `id` ごとに、宣言の該当箇所と参照先を引き当てる（§1.1）。宣言に（種類・entity の名前・名前）の
 * 場所が無い `id` は写像に入れない（印なし。`extraElementsOf` と同じ鍵）。並びは表の行の順。
 */
export function markRows(app: NormalizedAppSpec, table: NameTable): ReadonlyMap<string, DeclarationMark> {
  const elements = declarationElementsOf(app);
  const byKey = new Map<string, DeclarationElement>();
  for (const element of elements) if (!byKey.has(locationKey(element))) byKey.set(locationKey(element), element);
  const resolver = new Resolver(app);
  const marks = new Map<string, DeclarationMark>();
  for (const row of table.rows) {
    const location = locationOfRow(table, row);
    if (location === undefined) continue;
    const element = byKey.get(locationKey(location));
    if (element === undefined) continue;
    marks.set(row.id, { id: row.id, element, references: dedupe(referencesOf(app, resolver, element)) });
  }
  return marks;
}

