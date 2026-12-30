// 語彙の事実の定義（Issue #1059）。
//
// **意味の文書（contract/・docs/semantics.md・vocabulary.yaml）には置かない。** ここに置く理由は、
// 事実の持ち主を 1 か所に決め、**その文を、申告の独立点検の材料にだけ**渡すためである。意味の文書に
// 書くと、生成の段の共通の入力が変わり、文書の指紋も変わってしまう（#943 の前後比較）。
//
// ここが持つのは**事実と範囲だけ**である。「だから書ける」のような推論・判定への指示は書かない——
// 点検の判定の口が、当てはまらない申告まで同じ推論で扱わないためである。事実の文は 1 つずつ、
// 実装の試験に 1 対 1 で当たる。
//
// 版は、文の意味を変えたときに上げる。点検の材料は版つきの定義をそのまま載せるので、記録のハッシュが
// 版ごとに変わり、古い記録を新しい文の記録として扱わない。

/** 語彙の事実の定義の版（文の意味を変えたら上げる） */
export const VOCABULARY_FACTS_VERSION = "v1" as const;

/** 順位の並びの事実の ID（試験の名前にも文字列で入れる） */
export const VOCABULARY_FACT_RANKING_ORDER = "ranking-order" as const;
/** 順位の件数の上限の事実の ID */
export const VOCABULARY_FACT_RANKING_LIMIT = "ranking-limit" as const;
/** 合う行が 1 件も無い件数の集計の事実の ID */
export const VOCABULARY_FACT_COUNT_EMPTY_ZERO = "count-empty-zero" as const;

/** 事実 1 つの定義。**ID・事実の文・範囲の文**だけを持つ */
export interface VocabularyFact {
  readonly id: string;
  /** 実装が満たす事実の文（推論・判定への指示を含めない） */
  readonly fact: string;
  /** 事実の及ぶ範囲の文（及ばない先を「できる」と読ませない） */
  readonly scope: string;
}

/** 語彙の事実の定義（版と事実の並び） */
export interface VocabularyFacts {
  readonly version: string;
  readonly facts: readonly VocabularyFact[];
}

/** 検査で見つかった問題（有限の集合。文は持たない） */
export const VOCABULARY_FACTS_PROBLEMS = [
  "version-empty",
  "id-empty",
  "id-duplicated",
  "fact-empty",
  "scope-empty",
] as const;
export type VocabularyFactsProblem = (typeof VOCABULARY_FACTS_PROBLEMS)[number];

/**
 * 定義の形を検査する（版がある・ID が一意・事実の文と範囲の文が空でない）。**純粋関数**である——
 * 定義を読むだけで、正しさの判断（文が実装と合っているか）はしない。それは実装の試験が固定する。
 */
export function checkVocabularyFacts(definition: VocabularyFacts): readonly VocabularyFactsProblem[] {
  const problems: VocabularyFactsProblem[] = [];
  if (definition.version.trim() === "") problems.push("version-empty");
  const seen = new Set<string>();
  for (const fact of definition.facts) {
    const id = fact.id.trim();
    if (id === "") {
      problems.push("id-empty");
    } else if (seen.has(id)) {
      problems.push("id-duplicated");
    } else {
      seen.add(id);
    }
    if (fact.fact.trim() === "") problems.push("fact-empty");
    if (fact.scope.trim() === "") problems.push("scope-empty");
  }
  return problems;
}

/**
 * 本番の定義。3 つの事実は、実装の試験に 1 対 1 で当たる:
 *   ① 順位の並び（降順・0 から引いた基準で昇順・求まらない行は最後・同値は登録順・基準は show に含める）
 *   ② 順位の件数の上限（1 以上の整数・最大値なし・省略時は 5・行数以下なら全部出る）
 *   ③ 合う行が無い件数の集計は 0・値が 0 の行も順位の対象で上限に切られる
 */
export const VOCABULARY_FACTS: VocabularyFacts = {
  version: VOCABULARY_FACTS_VERSION,
  facts: [
    {
      id: VOCABULARY_FACT_RANKING_ORDER,
      fact: "順位は、基準の計算の値の大きい順に並ぶ。0 から数を引いた計算を基準にすると、元の数の小さい順に並ぶ。値が求まらない行は、どちらの向きでも最後になる。同じ値は登録した順になる。基準の計算は、出す項目にも含める",
      scope: "この決まりは、順位の部品の並びと、その基準にできる行ごとの数の計算に及ぶ",
    },
    {
      id: VOCABULARY_FACT_RANKING_LIMIT,
      fact: "順位の件数の上限は 1 以上の整数で、最大値の決まりは無い。省くと 5 件になる。行の数が上限以下なら、全部の行が出る",
      scope: "この決まりは、順位の部品の件数の上限に及ぶ",
    },
    {
      id: VOCABULARY_FACT_COUNT_EMPTY_ZERO,
      fact: "合う行が 1 件も無い件数の集計は、空ではなく 0 になる。値が 0 の行も順位の対象に入り、件数の上限で切られる",
      scope: "この決まりは、件数の集計と、その値を基準にした順位に及ぶ",
    },
  ],
};
