// 入力の検査（Issue #102）。**宣言の項目の型 → computed → validation の順**で進める。
// 意味は packages/appspec-schema/docs/semantics.md（「validation」「action」）にある。
//
// 決めごと（この順で進み、どこかで断ったら保存しない）:
//   1. 型の検査：項目の過不足と、各項目の型。通らない項目を**すべて**返す（順は問わない）。
//      ここで断ったら、**検査の式も計算の式も評価しない**（`validations` は空で返す）
//   2. 計算：型の検査を通った入力で computed の値を出す（保存はしない）
//   3. 検査の式：宣言の順にすべて評価し、真にならなかった名前を宣言の順に返す
//
// 数の型は**有限の数だけ**を受け取る（`1e400` のように読むと無限大になる値は受け取らない）。
// 文字列を数へ暗黙に変換しない。`list` は空の並びと重複を拒否する（Q18-2）。
// `id`・`createdAt`・`updatedAt` と計算の名前は宣言の項目ではないので、**未知の項目として**断る。
//
// ここは Cloudflare にもストレージにも触れない（呼ぶ側が渡す値だけで決まる）。

import type {
  Aggregate,
  Entity,
  FieldDeclaration,
  NormalizedAppSpec,
  RowComputed,
} from "@musunest/appspec-schema";
import {
  DATE_VALUE_PATTERN,
  enumDefault,
  fieldKind,
  fieldTarget,
  isComputedExpression,
  isEnumField,
  isRowComputed,
} from "@musunest/appspec-schema";
import type { RecordData, RecordValue } from "@musunest/app-do";
import type { AstNode, Clock, SourceRecords } from "@musunest/spec-engine";
import { evaluateRecord, readExpression } from "@musunest/spec-engine";

// 参照（`ref`・参照 list）の検査は references.ts にある。**入力の検査の一部**（型 → 参照）なので、
// 呼ぶ側（app-api.ts）が入力の検査だけを読めば済むように、この入口からも読めるようにする
// （app-api.ts が相対で読むのはこの file だけである。src/index.test.ts が字面で確かめる）。
export { checkReferences } from "./references.js";
export type { ReferenceCheck, ReferenceCheckRequest, ReferenceSource } from "./references.js";

/** 型の検査を通った入力。**宣言した項目だけ**を持ち、宣言の順に並ぶ */
export interface AcceptedInput {
  readonly ok: true;
  readonly data: RecordData;
}

/** 型の検査で断った入力。通らなかった項目の名前（宣言の順のあとに、未知の項目を入力の順で続ける） */
export interface RejectedInput {
  readonly ok: false;
  readonly fields: readonly string[];
}

export type InputCheck = AcceptedInput | RejectedInput;

/** 保存してよいと決まった入力。計算の値は返すだけで、保存はしない */
export interface AcceptedRecord extends AcceptedInput {
  readonly computed: Readonly<Record<string, number | null>>;
}

/** 断った入力。型で断ったときは `validations` が空である（検査の式を評価していない） */
export interface RejectedRecord extends RejectedInput {
  readonly validations: readonly string[];
}

export type InputDecision = AcceptedRecord | RejectedRecord;

export interface InputRequest {
  /** 検査済みの宣言（正規化した JSON。Issue #98）。未検査の YAML は渡せない */
  readonly app: NormalizedAppSpec;
  /** 入力の対象の entity（呼ぶ側が宣言から引いて渡す） */
  readonly entity: Entity;
  /** 操作に渡された「項目名: 値」のオブジェクト。**書き換えない** */
  readonly input: Readonly<Record<string, unknown>>;
  /** 差し込む時計（Q17）。M1.1 の値は時計に依らないが、境界はここを通す */
  readonly clock: Clock;
  /**
   * 検査の式が集計に（間接にも）届くときに渡す、集計の元のレコード。
   * **届かない宣言では渡さなくてよい**（呼ぶ側も読まない）。
   */
  readonly sources?: SourceRecords;
  /**
   * 書き換える行の ID。追加ではまだ ID が無いので `null` を渡す——
   * `this` を指す集計は 0 件として数え、`null`（値が求まらない）にしない。
   * 省略したときは従来どおり、ID なしのまま評価する。
   */
  readonly recordId?: string | null;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * 1 つの項目の値を読む。型に合わなければ `null`（この関数の戻り値で `null` は「合わない」の意味しか
 * 持たない——`string` も `number` も `list` も `ref` も `enum` も `date` も `null` を作らない）。
 *
 * **`ref` は空でない文字列（参照先の ID）だけを受け取る。** その ID が同じインスタンスの
 * 参照先のレコードに実在するかは、型を通ったあとに references.ts が見る（二段構え。M1.2）。
 *
 * **`enum` は `options` のキーだけを受け取る**（M1.3）。画面が選択肢を絞るのは親切であって守り
 * ではない——**宣言に無い値を断るのはここ（Data API）だけである**（`CLAUDE.md` の不変条件）。
 *
 * **`date` は `YYYY-MM-DD` の形の文字列だけを受け取る**（M1.3）。画面の入力欄が形を整えるのも
 * 同じく守りではない——**形を断るのはここだけである**（docs/semantics.md「date」）。
 */
function readValue(field: FieldDeclaration, value: unknown): RecordValue | null {
  switch (fieldKind(field)) {
    case "string":
      // 空の文字列も 1 つの値として受け取る（docs/semantics.md「string」）
      return typeof value === "string" ? value : null;
    case "number":
      return isFiniteNumber(value) ? value : null;
    case "date":
      // 保存する形は `YYYY-MM-DD` の文字列である。空文字・別の形・数は受け取らない（M1.3）
      return typeof value === "string" && DATE_VALUE_PATTERN.test(value) ? value : null;
    case "ref":
      // 参照の値は、参照先のレコードの ID である（空文字は ID にならない）
      return typeof value === "string" && value !== "" ? value : null;
    case "enum":
      // 保存されるのは表示名ではなく**キー**である。`options` に無い値は受け取らない
      return typeof value === "string" && isEnumField(field) && Object.hasOwn(field.options, value)
        ? value
        : null;
    case "list": {
      if (!Array.isArray(value)) return null;
      // **文字列の並びは空を受け取らない**（Q18-2）。参照の並び（`of` を持つ list）は
      // 「最初は 0 件」を書けるように空を受け取る（Issue #853）。重複はどちらも断る
      if (fieldTarget(field) === null && value.length === 0) return null;
      if (!value.every((item): item is string => typeof item === "string")) return null;
      // 同じ文字列が 2 回ある並びは受け取らない
      if (new Set<string>(value).size !== value.length) return null;
      return [...value];
    }
  }
}

/**
 * 項目の過不足と型を見る。通らない項目を**すべて**返す。
 * 保存する値は**宣言した項目だけ**（未知の項目を黙って落として保存しない——断る）。
 *
 * **未入力の選択肢（enum）は、既定値があれば保存の時点でそれを入れる**（M1.3。docs/semantics.md
 * 「default」）。画面が送ってこなくても入る。**入力のオブジェクトは書き換えない**——入れるのは
 * 保存する値（`data`）だけである。既定値が無ければ、未入力のまま型の検査に掛かる（M1.1 のとおり）。
 */
export function checkInputTypes(
  entity: Entity,
  input: Readonly<Record<string, unknown>>,
): InputCheck {
  const fields: string[] = [];
  const data: Record<string, RecordValue> = {};

  for (const [name, field] of Object.entries(entity.fields)) {
    if (!Object.hasOwn(input, name)) {
      // 足りない項目（M1.1 の項目はすべて必須。docs/semantics.md「entity」）
      const fallback = enumDefault(field);
      if (fallback === null) {
        fields.push(name);
        continue;
      }
      data[name] = fallback;
      continue;
    }
    const value = readValue(field, input[name]);
    if (value === null) {
      fields.push(name);
      continue;
    }
    data[name] = value;
  }

  // 宣言の項目に無い名前（計算の名前・店頭が付ける値・知らない項目）は、入力の順に断る
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(entity.fields, name)) fields.push(name);
  }

  return fields.length > 0 ? { ok: false, fields } : { ok: true, data };
}

/**
 * 追加のときの、まだ存在しないレコードの ID。**保存された参照の ID は空文字にならない**
 * （型の検査と参照の検査が断る）ので、`this` と比べる条件に合う行は 0 件になる。
 */
const NEW_RECORD_ID = "";

/** 式が読む名前（項目・計算）。関数の名前は値ではないので含めない */
function expressionNames(expression: string): readonly string[] {
  const read = readExpression(expression);
  if (!read.ok) return [];
  const names: string[] = [];
  const visit = (node: AstNode): void => {
    switch (node.kind) {
      case "name":
        names.push(node.name);
        break;
      case "unary":
        visit(node.operand);
        break;
      case "binary":
        visit(node.left);
        visit(node.right);
        break;
      case "call":
        for (const argument of node.args) visit(argument);
        break;
      default:
        break;
    }
  };
  visit(read.ast);
  return names;
}

/**
 * 検査の式が集計に（間接にも）届くときに、評価へ渡すべき集計の元の entity を返す。
 * 届かなければ空——**集計を使わない宣言では一覧を読まない**。
 *
 * **始まりの entity 自身も、集計が自分へ戻るときは入れる。** `aggregateSourceEntities` は
 * 始まりの entity を結果に入れないので、そのままでは自分を数える集計・2 段で自分へ戻る集計で
 * 自分の行が漏れる。
 */
export function validationAggregateSourceEntities(
  app: NormalizedAppSpec,
  entityName: string,
): readonly string[] {
  const computedByEntity = new Map<string, ReadonlyMap<string, RowComputed>>();
  const rowComputedOf = (entity: string): ReadonlyMap<string, RowComputed> => {
    const cached = computedByEntity.get(entity);
    if (cached !== undefined) return cached;
    const map = new Map<string, RowComputed>();
    for (const entry of app.spec.computed) {
      if (!isRowComputed(entry) || entry.entity !== entity || entry.type === "boolean") continue;
      map.set(entry.name, entry);
    }
    computedByEntity.set(entity, map);
    return map;
  };

  const sources = new Set<string>();
  const visited = new Set<string>();

  function visitExpression(entity: string, expression: string): void {
    for (const name of expressionNames(expression)) visitName(entity, name);
  }

  function visitName(entity: string, name: string): void {
    const entry = rowComputedOf(entity).get(name);
    if (entry === undefined) return;
    const key = `${entity}\u0000${name}`;
    if (visited.has(key)) return;
    visited.add(key);
    if (isComputedExpression(entry)) visitExpression(entity, entry.expression);
    else visitAggregate(entry.aggregate);
  }

  function visitAggregate(aggregate: Aggregate): void {
    sources.add(aggregate.entity);
    if (aggregate.name !== null) visitName(aggregate.entity, aggregate.name);
  }

  for (const validation of app.spec.validations) {
    if (validation.entity !== entityName) continue;
    visitExpression(entityName, validation.expression);
  }
  return [...sources];
}

/**
 * これから書く行を、集計の元に反映する（**保存した後の姿で判定する**）。
 * 書き換えでは自分の行を保存されている古い値ではなく新しい値に差し替え、追加ではこれから足す行を加える。
 * 追加の行の ID は `NEW_RECORD_ID`（空文字）——**自分を指す集計（`this`）は、参照の ID が
 * 空文字にならないので 0 件のまま**である。`recordId` が省略されたときは何もしない。
 */
function sourcesWithWrittenRecord(
  sources: SourceRecords,
  entity: Entity,
  data: RecordData,
  recordId: string | null | undefined,
): SourceRecords {
  if (recordId === undefined) return sources;
  const rows = sources[entity.name];
  if (rows === undefined) return sources;
  const id = recordId === null ? NEW_RECORD_ID : recordId;
  const written = { id, data };
  const replaced = rows.some((row) => row.id === id)
    ? rows.map((row) => (row.id === id ? written : row))
    : [...rows, written];
  return { ...sources, [entity.name]: replaced };
}

/**
 * 入力の検査を、決められた順で行う。**型で断ったら検査の式を評価しない。**
 * 通った入力と計算の値だけを返す（保存は呼ぶ側）。
 */
export function checkInput(request: InputRequest): InputDecision {
  const { app, entity, input, clock, sources, recordId } = request;
  const typed = checkInputTypes(entity, input);
  if (!typed.ok) return { ok: false, fields: typed.fields, validations: [] };

  const evaluationSources =
    sources === undefined ? undefined : sourcesWithWrittenRecord(sources, entity, typed.data, recordId);
  const evaluation = evaluateRecord({
    app,
    entity: entity.name,
    record: typed.data,
    clock,
    ...(recordId === null
      ? { recordId: NEW_RECORD_ID }
      : recordId === undefined
        ? {}
        : { recordId }),
    ...(evaluationSources === undefined ? {} : { sources: evaluationSources }),
  });
  if (evaluation.validations.length > 0) {
    return { ok: false, fields: [], validations: evaluation.validations };
  }
  return { ok: true, data: typed.data, computed: evaluation.computed };
}
