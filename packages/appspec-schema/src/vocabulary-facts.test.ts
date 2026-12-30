// 語彙の事実の定義（vocabulary-facts.ts）の unit テスト（Issue #1059）。
//
// ここで固定するのは 3 つ。
//   1. 定義の形：版がある・ID が一意・事実の文と範囲の文が空でない（純粋関数の検査で落とせる）
//   2. 事実の文が、生成に渡す文書の読み込みの結果（契約・語彙の意味・語彙の台帳）に現れない
//   3. 文は事実と範囲だけで、題材の言葉・推論・判定への指示を含まない
//
// **文が実装と合っているかは、ここでは判定しない。** それは実装の試験（順位の並び・件数の上限・
// 合う行が無い件数の集計）が固定する——この定義は、その試験の名前に ID を入れて結び付ける。
import { describe, expect, it } from "vitest";
import { CONTRACT_DIR, packageFile, semanticsFile, vocabularyFile } from "./files.js";
import { orderContractFiles } from "./contract.js";
import {
  VOCABULARY_FACTS,
  VOCABULARY_FACTS_VERSION,
  VOCABULARY_FACT_COUNT_EMPTY_ZERO,
  VOCABULARY_FACT_RANKING_LIMIT,
  VOCABULARY_FACT_RANKING_ORDER,
  checkVocabularyFacts,
  type VocabularyFacts,
} from "./vocabulary-facts.js";

// tsconfig の types は workers-types だけなので、node:fs の型が無い。
// このファイルは Node（vitest）で動くので、使う関数の形だけをここで宣言する（host-capabilities.test.ts と同じやり方）。
interface DirEntry {
  readonly name: string;
}
interface NodeFs {
  readFileSync(path: URL, encoding: "utf8"): string;
  readdirSync(path: URL, options: { withFileTypes: true }): readonly DirEntry[];
}
const importUntyped = (specifier: string) => import(/* @vite-ignore */ specifier);
const fs = (await importUntyped("node:fs")) as NodeFs;

/** 契約のディレクトリの全ファイルを連結する（`loadDocumentsFromFiles` と同じ順・同じ除外） */
function readContract(): string {
  const directory = packageFile(`${CONTRACT_DIR}/`);
  const names = fs
    .readdirSync(directory, { withFileTypes: true })
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith("."));
  // 並べ方は契約の正本（`orderContractFiles`）と同じにする（名前の昇順）
  return orderContractFiles(names.map((name) => ({ path: name, content: "" })))
    .map((file) => fs.readFileSync(new URL(file.path, directory), "utf8"))
    .join("\n");
}

/** 事実の文（事実と範囲）の全部 */
const FACT_TEXTS: readonly string[] = VOCABULARY_FACTS.facts.flatMap((fact) => [fact.fact, fact.scope]);

/** 最初の事実（本番の定義の 1 件目） */
const FIRST = VOCABULARY_FACTS.facts[0];

/** 与えた事実の並びを持つ定義を作る（検査の試験用） */
function withFacts(facts: readonly NonNullable<typeof FIRST>[], version = "v1"): VocabularyFacts {
  return { version, facts };
}

describe("語彙の事実：定義の形（Issue #1059）", () => {
  it("版があり、ID が一意で、事実の文と範囲の文が空でない", () => {
    expect(VOCABULARY_FACTS.version).toBe(VOCABULARY_FACTS_VERSION);
    expect(VOCABULARY_FACTS.version.trim()).not.toBe("");
    expect(VOCABULARY_FACTS.facts).toHaveLength(3);
    expect(VOCABULARY_FACTS.facts.map((fact) => fact.id)).toEqual([
      VOCABULARY_FACT_RANKING_ORDER,
      VOCABULARY_FACT_RANKING_LIMIT,
      VOCABULARY_FACT_COUNT_EMPTY_ZERO,
    ]);
    expect(new Set(VOCABULARY_FACTS.facts.map((fact) => fact.id)).size).toBe(3);
    for (const fact of VOCABULARY_FACTS.facts) {
      expect(fact.fact.trim()).not.toBe("");
      expect(fact.scope.trim()).not.toBe("");
    }
    // 本番の定義は、検査で問題が出ない
    expect(checkVocabularyFacts(VOCABULARY_FACTS)).toEqual([]);
  });

  it("版・ID の一意・空の文は、純粋関数の検査で落とす", () => {
    if (FIRST === undefined) throw new Error("事実の定義が空である");

    expect(checkVocabularyFacts(withFacts([FIRST, FIRST]))).toEqual(["id-duplicated"]);
    expect(checkVocabularyFacts(withFacts([FIRST], " "))).toEqual(["version-empty"]);
    expect(checkVocabularyFacts(withFacts([{ ...FIRST, id: " " }]))).toEqual(["id-empty"]);
    expect(checkVocabularyFacts(withFacts([{ ...FIRST, fact: " " }]))).toEqual(["fact-empty"]);
    expect(checkVocabularyFacts(withFacts([{ ...FIRST, scope: " " }]))).toEqual(["scope-empty"]);
  });

  it("文は事実と範囲だけで、題材の言葉・推論・判定への指示を含まない", () => {
    for (const text of FACT_TEXTS) {
      // 「だから書ける」のような推論・判定への指示を書かない
      expect(text).not.toContain("だから書ける");
      expect(text).not.toContain("書け");
      expect(text).not.toContain("判定");
      expect(text).not.toContain("答え");
      // 受入の題材の語・値・本の番号を入れない
      expect(text).not.toContain("支出");
      expect(text).not.toContain("割り勘");
    }
  });

  it("事実の文と ID は、生成に渡す文書の読み込みの結果（契約・語彙の意味・語彙の台帳）に現れない", () => {
    const documents = [readContract(), fs.readFileSync(semanticsFile(), "utf8"), fs.readFileSync(vocabularyFile(), "utf8")];
    for (const text of [...FACT_TEXTS, ...VOCABULARY_FACTS.facts.map((fact) => fact.id)]) {
      for (const document of documents) expect(document).not.toContain(text);
    }
  });
});
