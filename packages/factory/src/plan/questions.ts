// P4 質問を組み立てる（04-plan-agent.md §3 P4・§6）。
//
// **1 問 = 未解決の事項 1 つ**。影響の大きい順に、合わせて上限（`AGENT_LIMITS.planQuestions`）まで。1 問は
// 「質問 ID・問い・選択肢 2〜4（選択肢 ID）・推奨（とその理由 1 行）・自由入力・一緒に閉じる事項
// （`alsoCloses`）」である（§6 の 3）。**同じことを聞く事項は 1 問にまとめ**、残りを `alsoCloses` に入れる。
// 依頼文で決まっている事項は、聞かずに依頼文の引用つきで閉じる（`closedBySource`）。
//
// 質問の文は利用者の言葉で書く（宣言の用語を使わない。§3）。**コードが形・数・事項との対応・重複を確かめる**
// ——選択肢の数（2〜4）、推奨が選択肢の 1 つであること、自由入力があること、同じ事項への 2 問が無いこと、
// `alsoCloses`・`closedBySource` のつながり（無い事項・閉じた事項・重なり）が正しいこと、問数が上限を
// 超えないこと。**このつながりの検査は切り捨ての前に行う**。
//
// **実 API は呼ばない。** 質問の文と選択肢を作るのは LLM（共通の口を通す）だが、判定と形の検査はコードである。
import type { CallGateway } from "../call.js";
import type { PlanOpenIssue } from "@musunest/appspec-schema";
import { AGENT_LIMITS, PLAN_CHOICES_MIN } from "../limits.js";
import {
  STEP_ATTEMPTS,
  buildStructuredRequest,
  callStructuredChecked,
  isRecord,
  serializeJson,
  type Problem,
  type PromptDocument,
  type ShapeCheck,
  type ShapeRejection,
  type StageOutcome,
} from "../stages/prompt.js";

/** P4 の JSON Schema の名前 */
export const QUESTIONS_SCHEMA_NAME = "plan-questions";

/** P4 に足す規則（共通の規則は buildStructuredRequest が先頭に付ける） */
export const QUESTIONS_RULES: readonly string[] = [
  "未解決の事項から、利用者への質問を組み立てる。**1 問は未解決の事項 1 つ**に対応する。",
  "**重大な（critical が真の）未解決の事項を先に聞く。** 残りの問数の範囲で、重大な事項はすべて聞く。重大な事項が残りの問数より多いときは、残りの問数ぶんを重大なものから聞く。",
  "残りの問数に**全部収まるなら、重大でない事項も聞く（か一緒に閉じる）**。収まらないなら重大なものを先に。",
  "1 問は「質問 ID（id）・問い（text）・選択肢（choices。2〜4 個。選択肢 ID と文）・推奨（recommended。選択肢 ID と理由 1 行）・自由入力の可否（allowFreeText）」を持つ。",
  "問いと選択肢の文は、利用者の言葉で書く。宣言の用語（entity・computed・selector など）を使わない。",
  "選択肢は、どれを選んでも書けるものにする。作るものが同じになる選択肢は 1 つにまとめる。",
  "推奨は必ず 1 つだけ示し、理由を 1 行で書く。自由入力はどの問いにも用意する（allowFreeText を true にする）。",
  "同じ事項を 2 問にしない。すでに答えの出ている事項は挙げない。",
  "同じことを聞く事項は 1 問にまとめ、残りの事項の ID を「一緒に閉じる事項」（alsoCloses）に入れる。1 つの答えで、その問いの事項と一緒に閉じる事項をまとめて閉じる。",
  "依頼文にすでに書かれていて決まっている事項は、聞かずに「依頼文で閉じる事項」（closedBySource）に入れる。引用（quote）は依頼文からそのまま写し、決まっている中身（value）を書く。",
  "依頼文から**逐語で引用できない**事項は、「依頼文で閉じる事項」（closedBySource）に含めない。引用は依頼文の一部をそのまま写す——言い換えない・空白や改行を足さない（逐語でない引用はコードが断る）。",
  "コードの**許可の表**（観点ごとの既定）に当てはまる事項だけは、P4 に渡す前に**コードが既定で閉じる**。ここには入れず、問いにもしない。",
];

/** P4 の JSON Schema（構造化出力） */
export const QUESTIONS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["questions", "closedBySource"],
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "openIssueId", "text", "choices", "recommended", "allowFreeText", "alsoCloses"],
        properties: {
          id: { type: "string", description: "質問の識別子" },
          openIssueId: { type: "string", description: "この問いが対応する未解決の事項の ID" },
          alsoCloses: {
            type: "array",
            description: "この問いの答えで一緒に閉じる、同じことを聞く事項の ID（無ければ空の配列）",
            items: { type: "string" },
          },
          text: { type: "string", description: "利用者の言葉で書いた問い" },
          choices: {
            type: "array",
            description: "選択肢（2〜4 個）",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "text"],
              properties: {
                id: { type: "string", description: "選択肢の識別子" },
                text: { type: "string", description: "選択肢の文" },
              },
            },
          },
          recommended: {
            type: "object",
            additionalProperties: false,
            required: ["choiceId", "reason"],
            properties: {
              choiceId: { type: "string", description: "推奨する選択肢の ID" },
              reason: { type: "string", description: "推奨の理由（1 行）" },
            },
          },
          allowFreeText: { type: "boolean", description: "自由入力を許すか（どの問いにも true）" },
        },
      },
    },
    closedBySource: {
      type: "array",
      description: "依頼文にすでに書かれていて決まっている事項（聞かずに閉じる。無ければ空の配列）",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["issueId", "quote", "value"],
        properties: {
          issueId: { type: "string", description: "閉じる未解決の事項の ID" },
          quote: { type: "string", description: "依頼文からの引用（そのまま写す）" },
          value: { type: "string", description: "依頼文で決まっている中身" },
        },
      },
    },
  },
} as const;

/**
 * 補う呼び出しの JSON Schema の名前（**封筒に載せない**。Issue #1044）。封筒に載る名前は adapter が
 * 封筒の枝を送るので、補う呼び出しの派生の schema は別の名前で送る（Issue #483 と同じ作法）。
 */
export const QUESTIONS_SUPPLEMENT_SCHEMA_NAME = "plan-questions-supplement";

/**
 * 補う呼び出しに足す規則（Issue #1044）。`QUESTIONS_RULES` から `closedBySource` の語を含む
 * 2 要素（10・11 番目）だけを除き、順はそのままにする。許可の表（12 番目）は残す。新しい文は足さない。
 */
export const QUESTIONS_SUPPLEMENT_RULES: readonly string[] = QUESTIONS_RULES.filter(
  (rule) => !rule.includes("closedBySource"),
);

/**
 * 補う呼び出しの JSON Schema（Issue #1044）。依頼文で閉じる欄（`closedBySource`）を持たない派生である。
 * 質問の並びの形は `QUESTIONS_SCHEMA` と同じものを使う。
 */
export const QUESTIONS_SUPPLEMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["questions"],
  properties: { questions: QUESTIONS_SCHEMA.properties.questions },
} as const;

/** 質問の選択肢 1 つ */
export interface PlanChoice {
  readonly id: string;
  readonly text: string;
}

/** 推奨の選択肢と、その理由（1 行） */
export interface PlanRecommended {
  /** `choices` のどれかの ID */
  readonly choiceId: string;
  readonly reason: string;
}

/**
 * 質問 1 つ（04 §4 `inputs` の `question` に対応する）。
 *
 * `recommended` と `allowFreeText` を**任意の欄**にしている——`checkQuestionSet` が「無い」ことを
 * 断れるようにするためである（型で強制すると、断りの試験が書けない）。正しい問いでは両方を持つ。
 *
 * `alsoCloses`（同じ答えで一緒に閉じる事項の ID）も**任意の欄**である——質問を作るほかの箇所と試験の
 * 型を壊さないためである。無いときは空の配列として扱う（`alsoClosesOf`）。
 */
export interface PlanQuestion {
  readonly id: string;
  readonly openIssueId: string;
  /** 質問を組み立てたときの仕様の版（これが古い答えを断る根拠。04 §6 の 6） */
  readonly revision: number;
  readonly text: string;
  readonly choices: readonly PlanChoice[];
  readonly recommended?: PlanRecommended;
  readonly allowFreeText?: boolean;
  /** この問いの答えで**一緒に閉じる**、同じことを聞く事項の ID（無いときは空の配列） */
  readonly alsoCloses?: readonly string[];
}

/** 問いの「一緒に閉じる事項」（無いときは空の配列） */
export function alsoClosesOf(question: PlanQuestion): readonly string[] {
  return question.alsoCloses ?? [];
}

/**
 * 質問の ID を組み直す（`Q<版>-<n>`。`n` は 1 始まり。Issue #405）。LLM が付けた ID は**仕様の ID に
 * しない**——応答の中の整合の検査にだけ使い、答える役へ渡す前にコードがこの形へ組み直す。
 */
export function questionIdForRevision(revision: number, index: number): string {
  return `Q${revision}-${index + 1}`;
}

/**
 * 通常の質問の並びの ID を、コードが組み直す（`Q<版>-<n>`。並びの順に `n` を 1 から振る。Issue #405）。
 * 前の往復から持ち越した矛盾の再質問は、すでに答えの ID から組んであるので、この関数に通さない
 * （`runPlan` が、生成した通常の問いにだけ通す。`n` に数えない）。
 */
export function assignQuestionIds(
  questions: readonly PlanQuestion[],
  revision: number,
): readonly PlanQuestion[] {
  return questions.map((question, index) => ({ ...question, id: questionIdForRevision(revision, index) }));
}

/**
 * 依頼文で決まっている事項 1 つ（P4 の応答。04 §3 P4）。依頼文からの引用（`quote`）と、決まっている
 * 中身（`value`）を持つ。引用は**依頼文にそのまま含まれる**ことをコードが確かめる。
 */
export interface PlanSourceClosure {
  /** 閉じる未解決の事項の ID */
  readonly issueId: string;
  /** 依頼文からの引用（そのまま） */
  readonly quote: string;
  /** 依頼文で決まっている中身 */
  readonly value: string;
}

/** P4 の応答（問いの束と、依頼文で閉じた事項。04 §3 P4） */
export interface PlanQuestionsOutput {
  readonly questions: readonly PlanQuestion[];
  readonly closedBySource: readonly PlanSourceClosure[];
}

/** 質問の検査の誤りの種類（呼ぶ側が直し方を選べるように分ける） */
export const QUESTION_PROBLEM_CODES = [
  /** 形（欄の欠け・空文字・型違い） */
  "shape",
  /** 問数が上限を超えている */
  "question-count",
  /** 選択肢の数が 2〜4 でない */
  "choices-count",
  /** 推奨が無い・推奨が選択肢に無い・理由が空 */
  "recommendation",
  /** 自由入力が無い */
  "free-text",
  /** 未解決の事項に無い ID を指している */
  "issue-mapping",
  /** 同じ事項への 2 問がある */
  "duplicate-issue",
  /** 一緒に閉じる事項の一覧（`alsoCloses`）の誤り（無い事項・閉じた事項・重なり・主の ID の再掲） */
  "also-closes",
  /** 依頼文で閉じる事項の一覧（`closedBySource`）の誤り */
  "source-closure",
  /**
   * 依頼文で閉じる事項の引用が、**依頼文にそのまま（逐語で）含まれていない**（Issue #408）。
   * 逐語の門は変えない——今までどおり形の誤りとして断る。診断だけを分ける。
   */
  "source-closure-quote",
  /**
   * 依頼文で閉じる事項の引用が、**空白と改行の違いだけ**で依頼文に含まれる（Issue #408）。
   * やはり逐語では受理しない（形の誤り）。診断だけを分ける。
   */
  "source-closure-quote-whitespace",
] as const;
export type QuestionProblemCode = (typeof QUESTION_PROBLEM_CODES)[number];

/** 質問の検査の誤り 1 つ */
export interface QuestionProblem {
  readonly code: QuestionProblemCode;
  readonly path: string;
  readonly message: string;
}

function checkChoice(value: unknown, field: string, problems: Problem[]): PlanChoice | undefined {
  if (!isRecord(value)) {
    problems.push({ field, message: "選択肢は写像（object）であること" });
    return undefined;
  }
  const id = value["id"];
  const text = value["text"];
  let good = true;
  if (typeof id !== "string" || id === "") {
    problems.push({ field: `${field}.id`, message: "選択肢 ID は空でない文字列であること" });
    good = false;
  }
  if (typeof text !== "string" || text === "") {
    problems.push({ field: `${field}.text`, message: "選択肢の文は空でない文字列であること" });
    good = false;
  }
  if (!good) return undefined;
  return { id: id as string, text: text as string };
}

function checkRecommended(value: unknown, field: string, problems: Problem[]): PlanRecommended | undefined {
  if (!isRecord(value)) {
    problems.push({ field, message: "推奨は写像（object）であること" });
    return undefined;
  }
  const choiceId = value["choiceId"];
  const reason = value["reason"];
  let good = true;
  if (typeof choiceId !== "string" || choiceId === "") {
    problems.push({ field: `${field}.choiceId`, message: "推奨の選択肢 ID は空でない文字列であること" });
    good = false;
  }
  if (typeof reason !== "string" || reason === "") {
    problems.push({ field: `${field}.reason`, message: "推奨の理由は空でない文字列であること（1 行）" });
    good = false;
  }
  if (!good) return undefined;
  return { choiceId: choiceId as string, reason: reason as string };
}

/** 問いの「一緒に閉じる事項」（`alsoCloses`）の並びを確かめる。無いときは空の配列である */
function checkAlsoCloses(value: unknown, field: string, problems: Problem[]): readonly string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push({ field, message: "一緒に閉じる事項の一覧（array）であること" });
    return undefined;
  }
  const ids: string[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || entry === "") {
      problems.push({ field: `${field}[${index}]`, message: "一緒に閉じる事項の ID は空でない文字列であること" });
      return;
    }
    ids.push(entry);
  });
  return ids;
}

/**
 * 空白と改行を除いた形（空白の差だけの引用を見分ける。Issue #408）。**引用そのものの受理の条件は
 * 変えない**——逐語でない引用は、今までどおり形の誤りとして断る。診断だけを分ける。
 */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * 依頼文から逐語で引用できなかった引用の分類（診断だけ。Issue #408）。**空白を除いた引用が空なら、
 * 空白差の一致にしない**（空白だけの引用は `source-closure-quote`）。**問題に引用の値は入れない**。
 */
function quoteProblemCode(source: string, quote: string): QuestionProblemCode {
  const stripped = withoutWhitespace(quote);
  if (stripped !== "" && withoutWhitespace(source).includes(stripped)) {
    return "source-closure-quote-whitespace";
  }
  return "source-closure-quote";
}

/**
 * 「依頼文で決める事項」（`closedBySource`）の並びを確かめる。`source` は依頼文（原文）である。
 * 引用は空でなく、**依頼文にそのまま含まれる**こと（含まれなければ形の誤りとしてやり直させる）。
 * 逐語でない引用は、置き換えの違い（`source-closure-quote`）と、空白の差だけの違い
 * （`source-closure-quote-whitespace`）に分けて診断するが、**どちらも受理しない**（Issue #408）。
 */
function checkClosedBySource(
  value: unknown,
  source: string,
  problems: Problem[],
): readonly PlanSourceClosure[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push({ field: "closedBySource", message: "依頼文で閉じる事項の一覧（array）であること" });
    return undefined;
  }
  const closures: PlanSourceClosure[] = [];
  value.forEach((item, index) => {
    const field = `closedBySource[${index}]`;
    if (!isRecord(item)) {
      problems.push({ field, message: "依頼文で閉じる事項は写像（object）であること" });
      return;
    }
    const issueId = item["issueId"];
    const quote = item["quote"];
    const content = item["value"];
    let good = true;
    if (typeof issueId !== "string" || issueId === "") {
      problems.push({ field: `${field}.issueId`, message: "事項の ID は空でない文字列であること" });
      good = false;
    }
    if (typeof quote !== "string" || quote === "") {
      // 空・型違いは今までどおり `shape`
      problems.push({ field: `${field}.quote`, code: "shape", message: "引用は空でない文字列であること" });
      good = false;
    } else if (!source.includes(quote)) {
      // 逐語でない引用の分類（診断だけ）。問題に引用の値は入れない
      problems.push({
        field: `${field}.quote`,
        code: quoteProblemCode(source, quote),
        message: "引用が依頼文にそのまま（逐語で）含まれていない",
      });
      good = false;
    }
    if (typeof content !== "string" || content === "") {
      problems.push({ field: `${field}.value`, message: "決めた中身は空でない文字列であること" });
      good = false;
    }
    if (good) closures.push({ issueId: issueId as string, quote: quote as string, value: content as string });
  });
  return closures;
}

/**
 * 質問の並び（`questions` の配列）の形を確かめ、読める質問だけを返す。合わない箇所は `problems` へ足す。
 * P4 の応答と、補う呼び出しの応答（質問だけを返す）で同じ検査を使う。
 */
function checkQuestionItems(
  raw: readonly unknown[],
  revision: number,
  problems: Problem[],
): readonly PlanQuestion[] {
  const questions: PlanQuestion[] = [];
  const seenIds = new Set<string>();
  raw.forEach((item, index) => {
    const field = `questions[${index}]`;
    if (!isRecord(item)) {
      problems.push({ field, message: "質問は写像（object）であること" });
      return;
    }
    const id = item["id"];
    const openIssueId = item["openIssueId"];
    const text = item["text"];
    let good = true;
    if (typeof id !== "string" || id === "") {
      problems.push({ field: `${field}.id`, message: "質問 ID は空でない文字列であること" });
      good = false;
    } else if (seenIds.has(id)) {
      // 1 つの応答の中で質問 ID が重なるのは**形の誤り**である（1 回やり直し、2 回続けば malformed。
      // 分類は `duplicate-question-id`。Issue #405）
      problems.push({ field: `${field}.id`, code: "duplicate-question-id", message: "質問 ID が重複している" });
      good = false;
    } else {
      seenIds.add(id);
    }
    if (typeof openIssueId !== "string" || openIssueId === "") {
      problems.push({ field: `${field}.openIssueId`, message: "未解決の事項の ID は空でない文字列であること" });
      good = false;
    }
    if (typeof text !== "string" || text === "") {
      problems.push({ field: `${field}.text`, message: "問いは空でない文字列であること" });
      good = false;
    }
    const rawChoices = item["choices"];
    const choices: PlanChoice[] = [];
    if (!Array.isArray(rawChoices)) {
      problems.push({ field: `${field}.choices`, message: "選択肢の並び（array）であること" });
      good = false;
    } else {
      rawChoices.forEach((choice, choiceIndex) => {
        const checked = checkChoice(choice, `${field}.choices[${choiceIndex}]`, problems);
        if (checked === undefined) good = false;
        else choices.push(checked);
      });
    }
    let recommended: PlanRecommended | undefined;
    if (item["recommended"] !== undefined) {
      recommended = checkRecommended(item["recommended"], `${field}.recommended`, problems);
      if (recommended === undefined) good = false;
    }
    let allowFreeText: boolean | undefined;
    if (item["allowFreeText"] !== undefined) {
      if (typeof item["allowFreeText"] !== "boolean") {
        problems.push({ field: `${field}.allowFreeText`, message: "自由入力の可否は真偽（boolean）であること" });
        good = false;
      } else {
        allowFreeText = item["allowFreeText"];
      }
    }
    const alsoCloses = checkAlsoCloses(item["alsoCloses"], `${field}.alsoCloses`, problems);
    if (alsoCloses === undefined) good = false;
    if (good) {
      questions.push({
        id: id as string,
        openIssueId: openIssueId as string,
        revision,
        text: text as string,
        choices,
        ...(recommended === undefined ? {} : { recommended }),
        ...(allowFreeText === undefined ? {} : { allowFreeText }),
        alsoCloses: alsoCloses ?? [],
      });
    }
  });
  return questions;
}

/**
 * P4 の応答の形を確かめる。`revision` は、この問いを組み立てた仕様の版である（LLM には書かせず、コードが
 * 付ける）。`recommended` と `allowFreeText` は、無ければ形では断らない（意味の検査 `checkQuestionSet` が
 * 断る）。`alsoCloses` は無ければ空の配列にする。依頼文で閉じる事項（`closedBySource`）の引用は、依頼文に
 * そのまま含まれることを確かめる。
 */
export function checkQuestionsOutput(
  output: unknown,
  revision: number,
  source: string,
): ShapeCheck<PlanQuestionsOutput> {
  if (!isRecord(output)) {
    return { ok: false, problems: [{ field: "", code: "shape", message: "応答は写像（object）であること" }] };
  }
  const raw = output["questions"];
  if (!Array.isArray(raw)) {
    return { ok: false, problems: [{ field: "questions", code: "shape", message: "質問の並び（array）であること" }] };
  }
  const problems: Problem[] = [];
  const questions = checkQuestionItems(raw, revision, problems);
  const closedBySource = checkClosedBySource(output["closedBySource"], source, problems);
  if (problems.length > 0) {
    return { ok: false, problems: problems.map((problem) => ({ ...problem, code: problem.code ?? "shape" })) };
  }
  return { ok: true, value: { questions, closedBySource: closedBySource ?? [] } };
}

/** 補う呼び出しの応答（質問だけを返す。依頼文で閉じる事項は持たない） */
export interface PlanQuestionsSupplementOutput {
  readonly questions: readonly PlanQuestion[];
}

/**
 * 補う呼び出しの応答の形を確かめる（Issue #1044）。派生の schema の形——質問の並びだけを持ち、
 * **依頼文で閉じる欄（`closedBySource`）があれば、中身によらず形の誤り**にする。渡した残りの問数を
 * 超えたら形の誤りにし、切り捨てない（上限と実際の数を問題の文に載せる。事項 ID は埋めない）。
 */
export function checkQuestionsSupplementOutput(
  output: unknown,
  revision: number,
  maxQuestions: number,
): ShapeCheck<PlanQuestionsSupplementOutput> {
  if (!isRecord(output)) {
    return { ok: false, problems: [{ field: "", code: "shape", message: "応答は写像（object）であること" }] };
  }
  if (Object.prototype.hasOwnProperty.call(output, "closedBySource")) {
    return {
      ok: false,
      problems: [
        {
          field: "closedBySource",
          code: "shape",
          message: "補う呼び出しの応答は「依頼文で閉じる事項」の欄を持たない",
        },
      ],
    };
  }
  const raw = output["questions"];
  if (!Array.isArray(raw)) {
    return { ok: false, problems: [{ field: "questions", code: "shape", message: "質問の並び（array）であること" }] };
  }
  const problems: Problem[] = [];
  const questions = checkQuestionItems(raw, revision, problems);
  if (raw.length > maxQuestions) {
    problems.push({
      field: "questions",
      code: "question-count",
      message: `問数が上限を超えている（上限 ${maxQuestions}、実際 ${raw.length}）`,
    });
  }
  if (problems.length > 0) {
    return { ok: false, problems: problems.map((problem) => ({ ...problem, code: problem.code ?? "shape" })) };
  }
  return { ok: true, value: { questions } };
}

/**
 * 質問の束をコードで確かめる（04 §3 P4「コードが形・数・事項との対応・重複を確かめる」）。
 * 合わない箇所を**すべて**挙げて返す。空なら通る。
 *
 * **問題の `path` は位置、`message` は分類ごとの固定文**（事項 ID・選択肢 ID の値を埋めない。§1・P4・
 * Issue #445）。
 */
export function checkQuestionSet(
  openIssueIds: readonly string[],
  questions: readonly PlanQuestion[],
): readonly QuestionProblem[] {
  const problems: QuestionProblem[] = [];
  const report = (code: QuestionProblemCode, path: string, message: string): void => {
    problems.push({ code, path, message });
  };

  if (questions.length > AGENT_LIMITS.planQuestions) {
    report(
      "question-count",
      "questions",
      `問数が上限を超えている（上限 ${AGENT_LIMITS.planQuestions}、実際 ${questions.length}）`,
    );
  }

  const openSet = new Set(openIssueIds);
  const issueToIndex = new Map<string, number>();

  questions.forEach((question, index) => {
    const path = `questions[${index}]`;
    if (question.id === "") report("shape", `${path}.id`, "質問 ID が空である");
    if (question.text === "") report("shape", `${path}.text`, "問いが空である");
    if (!Number.isInteger(question.revision) || question.revision < 1) {
      report("shape", `${path}.revision`, "版は 1 以上の整数であること");
    }

    if (question.choices.length < PLAN_CHOICES_MIN || question.choices.length > AGENT_LIMITS.planChoices) {
      report(
        "choices-count",
        `${path}.choices`,
        `選択肢は ${PLAN_CHOICES_MIN}〜${AGENT_LIMITS.planChoices} 個であること（実際 ${question.choices.length}）`,
      );
    }
    const choiceIds = new Set<string>();
    question.choices.forEach((choice, choiceIndex) => {
      if (choice.id === "" || choice.text === "") {
        report("shape", `${path}.choices[${choiceIndex}]`, "選択肢の ID と文は空でないこと");
      }
      if (choiceIds.has(choice.id)) {
        report("shape", `${path}.choices[${choiceIndex}].id`, "選択肢 ID が重複している");
      }
      choiceIds.add(choice.id);
    });

    if (question.recommended === undefined) {
      report("recommendation", `${path}.recommended`, "推奨が無い（どの問いにも推奨を 1 つ示す）");
    } else {
      if (question.recommended.reason === "") {
        report("recommendation", `${path}.recommended.reason`, "推奨の理由が空である（1 行書く）");
      }
      if (!choiceIds.has(question.recommended.choiceId)) {
        report("recommendation", `${path}.recommended.choiceId`, "推奨が選択肢に無い");
      }
    }

    if (question.allowFreeText !== true) {
      report("free-text", `${path}.allowFreeText`, "自由入力が無い（どの問いにも自由入力を用意する）");
    }

    if (!openSet.has(question.openIssueId)) {
      report("issue-mapping", `${path}.openIssueId`, "未解決の事項に無い");
      return;
    }
    const previous = issueToIndex.get(question.openIssueId);
    if (previous !== undefined) {
      report("duplicate-issue", `${path}.openIssueId`, "同じ事項への問いが重なっている");
    } else {
      issueToIndex.set(question.openIssueId, index);
    }
  });

  return problems;
}

/**
 * 問いと、一緒に閉じる事項（`alsoCloses`）・依頼文で閉じる事項（`closedBySource`）の**つながり**を
 * コードで確かめる（04 §3 P4）。**切り捨ての前に**呼ぶ——切り捨てで問いが落ちると、重なりを見落とす。
 *
 * 形の誤りにするもの：一覧に、無い事項・すでに閉じた（依頼文で閉じる）事項の ID がある／同じ一覧の中で
 * 重なる／主の ID を一緒に閉じる一覧に再び書く／1 つの事項が、2 つの問い・一緒に閉じる一覧・依頼文で
 * 閉じる一覧のうち 2 か所以上に出る。
 *
 * **問題の `path` は位置、`message` は分類ごとの固定文**（事項 ID の値を埋めない。§1・P4・Issue #445）。
 */
export function checkQuestionLinks(
  openIssueIds: readonly string[],
  questions: readonly PlanQuestion[],
  closedBySource: readonly PlanSourceClosure[] = [],
): readonly QuestionProblem[] {
  const problems: QuestionProblem[] = [];
  const report = (code: QuestionProblemCode, path: string, message: string): void => {
    problems.push({ code, path, message });
  };

  const openSet = new Set(openIssueIds);
  const closedBySourceIds = new Set<string>();
  closedBySource.forEach((closure, index) => {
    const path = `closedBySource[${index}]`;
    if (!openSet.has(closure.issueId)) {
      report("source-closure", `${path}.issueId`, "未解決の事項に無い");
    }
    if (closedBySourceIds.has(closure.issueId)) {
      report("source-closure", `${path}.issueId`, "依頼文で閉じる一覧に重なっている");
    }
    closedBySourceIds.add(closure.issueId);
  });

  questions.forEach((question, index) => {
    const path = `questions[${index}]`;
    if (!openSet.has(question.openIssueId)) {
      report("issue-mapping", `${path}.openIssueId`, "未解決の事項に無い");
    }
    const seen = new Set<string>();
    alsoClosesOf(question).forEach((id, alsoIndex) => {
      const idPath = `${path}.alsoCloses[${alsoIndex}]`;
      if (!openSet.has(id)) {
        report("issue-mapping", idPath, "未解決の事項に無い");
      }
      if (closedBySourceIds.has(id)) {
        report("also-closes", idPath, "依頼文で閉じる事項と同じである");
      }
      if (id === question.openIssueId) {
        report("also-closes", idPath, "主の事項を一緒に閉じる一覧に書き直している");
      }
      if (seen.has(id)) {
        report("also-closes", idPath, "一緒に閉じる一覧の中で重なっている");
      }
      seen.add(id);
    });
  });

  // 1 つの事項が、2 つの問い・一緒に閉じる一覧・依頼文で閉じる一覧のうち 2 か所以上に出ていないか
  const placement = new Map<string, number>();
  const place = (id: string): void => {
    placement.set(id, (placement.get(id) ?? 0) + 1);
  };
  for (const closure of closedBySource) place(closure.issueId);
  for (const question of questions) {
    place(question.openIssueId);
    for (const id of alsoClosesOf(question)) place(id);
  }
  for (const count of placement.values()) {
    if (count >= 2) report("duplicate-issue", "questions", `2 か所以上に出ている（${count} か所）`);
  }

  return problems;
}

/**
 * 開いている事項だけを、**重大なものを先に並べて**返す（04 §3 P4）。答えの出た事項（`status` が `open`
 * でないもの）は落とす——P4 は開いている事項についてだけ聞く。並び順が、LLM に渡すデータの見え方を
 * 決める。
 */
export function openIssuesForQuestions(openIssues: readonly PlanOpenIssue[]): readonly PlanOpenIssue[] {
  const open = openIssues.filter((issue) => issue.status === "open");
  return [...open.filter((issue) => issue.critical), ...open.filter((issue) => !issue.critical)];
}

/**
 * 網羅の検査が落ちたときの、その試行の中身（Issue #957）。**値は事項の ID と件数だけ**である——事項の文・
 * 要件の ID・問いの文は入れない。`uncoveredIds` は、その応答で覆われなかった開いている事項の ID の集合で、
 * 残りの件数が「開いている事項・うち重大・問い・一緒に閉じる事項・原文で閉じる事項・残りの問数」である。
 * 問いが 0 問だったかは `questions` が 0 かで分かる（未実行ではない——検査は走っている）。
 */
export interface QuestionCoverageDetail {
  /** 覆われなかった開いている事項の ID（重複なし・開いている事項の並び順） */
  readonly uncoveredIds: readonly string[];
  /** 開いている事項の件数 */
  readonly openIssues: number;
  /** 開いている事項のうち重大なものの件数 */
  readonly critical: number;
  /** 応答の問いの件数 */
  readonly questions: number;
  /** 応答の一緒に閉じる事項（`alsoCloses`）の件数 */
  readonly alsoCloses: number;
  /** 依頼文で閉じる事項（`closedBySource`）の件数 */
  readonly closedBySource: number;
  /** 残りの問数 */
  readonly remaining: number;
}

/** 網羅の検査が落ちた試行（試行の番号つき。Issue #957） */
export interface QuestionCoverageRejection extends QuestionCoverageDetail {
  /** この呼び出しでの試行（1 始まり。最初の呼び出しは 1・2、補う呼び出しは 3・4。Issue #1044） */
  readonly attempt: number;
}

interface CoverageAnalysis {
  readonly open: readonly PlanOpenIssue[];
  readonly needCover: readonly PlanOpenIssue[];
  readonly uncovered: readonly PlanOpenIssue[];
  readonly zeroQuestions: boolean;
  /** 依頼文で閉じた事項を除いた開いている事項が、残りの問数に収まる */
  readonly askAll: boolean;
  /** 重大な事項の数が残りの問数を超えていて、覆いを求めない */
  readonly criticalTooMany: boolean;
}

/**
 * 網羅の判定を、**検査と中身の記録で同じ 1 つ**にする（Issue #957）。分岐と数え方をここにだけ置き、
 * `checkQuestionCoverage` と `questionCoverageDetail` はこの結果を写すだけにする——2 か所に分けると、
 * 記録の ID と実際に断った事項がずれる。
 */
function analyzeQuestionCoverage(
  openIssues: readonly PlanOpenIssue[],
  remaining: number,
  questions: readonly PlanQuestion[],
  closedBySource: readonly PlanSourceClosure[],
): CoverageAnalysis | undefined {
  const open = openIssues.filter((issue) => issue.status === "open");
  if (open.length === 0 || remaining <= 0) return undefined;

  const closedBySourceIds = new Set(closedBySource.map((closure) => closure.issueId));
  const closed = new Set<string>();
  for (const question of questions) {
    closed.add(question.openIssueId);
    for (const id of alsoClosesOf(question)) closed.add(id);
  }
  const isClosed = (id: string): boolean => closed.has(id) || closedBySourceIds.has(id);

  // 依頼文で閉じた事項を除いた、まだ覆いの要る事項（依頼文で閉じた分は聞かなくてよい）
  const needCover = open.filter((issue) => !closedBySourceIds.has(issue.id));
  if (needCover.length === 0) {
    return { open, needCover, uncovered: [], zeroQuestions: false, askAll: true, criticalTooMany: false };
  }
  if (questions.length === 0) {
    return { open, needCover, uncovered: needCover, zeroQuestions: true, askAll: true, criticalTooMany: false };
  }

  // 全部が収まるなら、重大でない事項も含めて全部を覆う
  if (needCover.length <= remaining) {
    return {
      open,
      needCover,
      uncovered: needCover.filter((issue) => !isClosed(issue.id)),
      zeroQuestions: false,
      askAll: true,
      criticalTooMany: false,
    };
  }

  // 収まらないときは、今までどおり重大な事項だけを求める
  const critical = needCover.filter((issue) => issue.critical);
  if (critical.length > remaining) {
    return { open, needCover, uncovered: [], zeroQuestions: false, askAll: false, criticalTooMany: true };
  }
  return {
    open,
    needCover,
    uncovered: critical.filter((issue) => !isClosed(issue.id)),
    zeroQuestions: false,
    askAll: false,
    criticalTooMany: false,
  };
}

/**
 * 残りの問数に照らして、**開いている事項が覆われている**かを確かめる（04 §3 P4・Issue #419）。
 *
 * 重大な事項は、**問い・一緒に閉じる事項（`alsoCloses`）・依頼文で閉じる事項（`closedBySource`）**の
 * どれかで閉じていれば、取りこぼしにしない。**依頼文で閉じた事項を除いた**開いている事項の数が
 * **残りの問数以下**なら、重大でない事項も含めて**全部**が覆われていることを求める（収まるのだから、
 * 聞かずに残してはならない）。**収まらない**ときは、今までどおり重大な事項だけを求める。覆われていな
 * い事項があれば、形の誤りとして返す——`runQuestions` はこれを形の検査に混ぜるので、応答は 1 回だけ
 * やり直され、それでも足りなければ段の失敗になる。開いている事項がすべて依頼文で閉じているなら、問いが
 * 0 問でもよい。**誤りの文には、事項 ID・要件 ID・観点 ID を埋めない**（止まった記録に漏れる）。
 */
export function checkQuestionCoverage(
  openIssues: readonly PlanOpenIssue[],
  remaining: number,
  questions: readonly PlanQuestion[],
  closedBySource: readonly PlanSourceClosure[] = [],
): readonly Problem[] {
  const problems: Problem[] = [];
  const analysis = analyzeQuestionCoverage(openIssues, remaining, questions, closedBySource);
  if (analysis === undefined || analysis.needCover.length === 0) return problems;
  if (analysis.zeroQuestions) {
    problems.push({ field: "questions", code: "question-coverage", message: "開いている事項があるのに問いが 0 問である" });
    return problems;
  }
  if (analysis.askAll) {
    analysis.uncovered.forEach(() => {
      problems.push({
        field: "questions",
        code: "question-coverage",
        message: `覆われていない事項が残っている（残りの問数 ${remaining} に開いている事項 ${analysis.needCover.length} 件が収まる）`,
      });
    });
    return problems;
  }
  if (analysis.criticalTooMany) return problems;
  analysis.uncovered.forEach(() => {
    problems.push({
      field: "questions",
      code: "question-coverage",
      message: `重大な事項への問いが無い（残りの問数 ${remaining} に重大な事項 ${analysis.needCover.filter((issue) => issue.critical).length} 件が収まる）`,
    });
  });
  return problems;
}

/**
 * 網羅の検査が落ちた試行の中身を組む（Issue #957）。**検査と同じ判定**（`analyzeQuestionCoverage`）から、
 * 覆われなかった事項の ID と、そのときの件数を写す。**ID の字面や文の似さでは決めない**——覆いは問いの
 * 主の事項・`alsoCloses`・`closedBySource` の ID の所属だけで決める。別の要件の似た文の事項は、覆われた
 * 側にも覆われなかった側にも、所属のとおりにだけ数える。
 */
export function questionCoverageDetail(
  openIssues: readonly PlanOpenIssue[],
  remaining: number,
  questions: readonly PlanQuestion[],
  closedBySource: readonly PlanSourceClosure[] = [],
): QuestionCoverageDetail {
  const analysis = analyzeQuestionCoverage(openIssues, remaining, questions, closedBySource);
  const open = openIssues.filter((issue) => issue.status === "open");
  return {
    uncoveredIds: (analysis?.uncovered ?? []).map((issue) => issue.id),
    openIssues: open.length,
    critical: open.filter((issue) => issue.critical).length,
    questions: questions.length,
    alsoCloses: questions.reduce((total, question) => total + alsoClosesOf(question).length, 0),
    closedBySource: closedBySource.length,
    remaining,
  };
}

/**
 * 問いが残りの問数を超えていれば、**重大なものを残して**切る（04 §3 P4）。重大な事項に対応する問いを
 * 先に、次に重大でない事項の問いを残し、残りの問数まで取る。`openIssues` は開いている事項である。
 *
 * 重大かどうかは、**主の事項と一緒に閉じる事項（`alsoCloses`）の両方**で見る——主が重大でなくても、
 * 一緒に閉じる一覧に重大な事項があれば、その問いは重大なものとして残す。
 */
export function trimQuestionsToRemaining(
  questions: readonly PlanQuestion[],
  openIssues: readonly PlanOpenIssue[],
  remaining: number,
): readonly PlanQuestion[] {
  if (questions.length <= remaining) return questions;
  const criticalIds = new Set(openIssues.filter((issue) => issue.critical).map((issue) => issue.id));
  const isCritical = (question: PlanQuestion): boolean =>
    criticalIds.has(question.openIssueId) || alsoClosesOf(question).some((id) => criticalIds.has(id));
  const criticalQuestions = questions.filter(isCritical);
  const otherQuestions = questions.filter((question) => !isCritical(question));
  return [...criticalQuestions, ...otherQuestions].slice(0, remaining);
}

/** P4 が受け取るもの */
export interface QuestionsInput {
  /** 依頼文（原文） */
  readonly source: string;
  /** 未解決の事項（いま開いているもの）。答えの出た事項は含めない */
  readonly openIssues: readonly PlanOpenIssue[];
  /** 残りの問数（あと何問聞けるか。往復をまたいで数えた残り） */
  readonly remaining: number;
  /** 質問を組み立てた仕様の版 */
  readonly revision: number;
  readonly documents: readonly PromptDocument[];
  readonly gateway: CallGateway;
  /**
   * 形の検査に落ちた応答を、落ちた時点で受け取る任意の口（Issue #957）。共通の口の既存の口
   * （`StructuredPlan.onShapeRejected`）をそのまま渡す。**省けば何もしない**——口の有無で、送る要求・
   * 試行の回数・結果は変わらない。
   */
  readonly onShapeRejected?: (rejection: ShapeRejection) => void;
  /**
   * 網羅の検査に落ちた試行の中身を、落ちた時点で受け取る任意の口（Issue #957）。記録のためだけに呼び、
   * **要求・試行の回数・結果は変えない**。省けば何もしない。
   */
  readonly onCoverageRejected?: (rejection: QuestionCoverageRejection) => void;
}

/**
 * P4 を 1 回呼ぶ。データは依頼文・**残りの問数**・**開いている事項**（重大なものを先）だけである。
 *
 * 形の検査には、**切り捨ての前の**つながりの検査（`checkQuestionLinks`）と、**残りの問数に照らした
 * 覆いの検査**（`checkQuestionCoverage`）を混ぜる——重なりや、足りるのに欠けた重大な事項があれば、
 * 1 回だけやり直す。問いが残りの問数を超えていれば、重大なものを残して切る
 * （`trimQuestionsToRemaining`）。そのうえで意味の検査（`checkQuestionSet`）に合わなければ `unmet` で断る。
 *
 * 2 回とも検査に落ち、その少なくとも 1 回に引用の誤りがあるときだけ、引用の誤った「依頼文で閉じる事項」を
 * 外して残りを保ち、覆われていない事項だけを質問に回す呼び出しを 1 回足す（`trySupplementQuestions`。
 * Issue #1044）。補う条件に当たらない走りは、要求・結果・記録が今までと同じである。
 */
export async function runQuestions(input: QuestionsInput): Promise<StageOutcome<PlanQuestionsOutput>> {
  const openIssues = openIssuesForQuestions(input.openIssues);
  const openIssueIds = openIssues.map((issue) => issue.id);
  const request = buildStructuredRequest({
    rules: QUESTIONS_RULES,
    documents: input.documents,
    data: [
      { name: "依頼文", text: input.source },
      { name: "残りの問数", text: String(input.remaining) },
      { name: "未解決の事項", text: serializeJson(openIssues) },
    ],
    schemaName: QUESTIONS_SCHEMA_NAME,
    schema: QUESTIONS_SCHEMA,
    maxOutputTokens: input.gateway.maxOutputTokens("questions"),
  });
  // この呼び出しでの試行（1 始まり）。共通の口が `check` を呼ぶたびに 1 つ進む——網羅の中身を、落ちた
  // 試行の番号つきで残すために使う（Issue #957）。
  let attempt = 0;
  // 検査に落ちた試行の生の応答と問題を、試行ごとに控える（補う条件の判定に使う。Issue #1044）。
  const checkFailures: QuestionCheckFailure[] = [];
  const answer = await callStructuredChecked(input.gateway, {
    request,
    // adapter の形の誤り（構造化出力として読めない応答）は、1 回目だけ同じ要求を聞き直す（Issue #1048）。
    // 形のやり直しと同じ 2 回の枠を先着で使い、聞き直した走りでは段の試行の番号を 1 進める。
    retryMalformed: true,
    onMalformedRetry: () => {
      attempt += 1;
    },
    check: (output) => {
      attempt += 1;
      const shape = checkQuestionsOutput(output, input.revision, input.source);
      if (!shape.ok) {
        checkFailures.push({ output, problems: shape.problems });
        return shape;
      }
      const links = checkQuestionLinks(openIssueIds, shape.value.questions, shape.value.closedBySource);
      if (links.length > 0) {
        const problems = links.map((problem) => ({
          field: problem.path,
          code: problem.code,
          message: `${problem.code}: ${problem.message}`,
        }));
        checkFailures.push({ output, problems });
        return { ok: false, problems };
      }
      const coverage = checkQuestionCoverage(
        openIssues,
        input.remaining,
        shape.value.questions,
        shape.value.closedBySource,
      );
      if (coverage.length > 0) {
        // 覆われなかった事項の ID と、そのときの件数を、落ちた試行に添える（Issue #957）。記録のためだけに
        // 呼び、形のやり直しの要求・回数・結果は変えない。
        input.onCoverageRejected?.({
          attempt,
          ...questionCoverageDetail(openIssues, input.remaining, shape.value.questions, shape.value.closedBySource),
        });
        checkFailures.push({ output, problems: coverage });
        return { ok: false, problems: coverage };
      }
      return {
        ok: true,
        value: {
          questions: trimQuestionsToRemaining(shape.value.questions, openIssues, input.remaining),
          closedBySource: shape.value.closedBySource,
        },
      };
    },
    // 形に落ちた応答を、既存の口へそのまま渡す（Issue #957。口の有無で要求・回数・結果は変わらない）
    ...(input.onShapeRejected === undefined ? {} : { onShapeRejected: input.onShapeRejected }),
  });
  if (!answer.ok) {
    const supplemented = await trySupplementQuestions(input, openIssues, openIssueIds, answer, checkFailures);
    return supplemented ?? answer;
  }
  const problems = checkQuestionSet(
    openIssueIds,
    answer.value.questions,
  );
  if (problems.length > 0) {
    return {
      ok: false,
      failure: {
        kind: "unmet",
        attempts: 1,
        problems: problems.map((problem) => ({
          field: problem.path,
          code: problem.code,
          message: `${problem.code}: ${problem.message}`,
        })),
      },
    };
  }
  return answer;
}

/** 共通の口が `check` を呼んで落とした試行 1 つで控えるもの（Issue #1044） */
interface QuestionCheckFailure {
  readonly output: unknown;
  readonly problems: readonly Problem[];
}

function isQuoteErrorCode(code: string | undefined): boolean {
  return code === "source-closure-quote" || code === "source-closure-quote-whitespace";
}

/** 引用の誤りの「依頼文で閉じる事項」の添字（最後の応答から外すもの。問題の `field` に位置が入る） */
function quoteErrorClosureIndices(problems: readonly Problem[]): ReadonlySet<number> {
  const indices = new Set<number>();
  for (const problem of problems) {
    if (!isQuoteErrorCode(problem.code)) continue;
    const match = /^closedBySource\[(\d+)\]/.exec(problem.field);
    const index = match?.[1];
    if (index !== undefined) indices.add(Number(index));
  }
  return indices;
}

/** 最後の応答から、引用の誤った「依頼文で閉じる事項」だけを外した写しを作る（元は変えない） */
function stripQuoteErroredClosures(rawOutput: unknown, indices: ReadonlySet<number>): unknown {
  if (indices.size === 0) return rawOutput;
  if (!isRecord(rawOutput)) return rawOutput;
  const closures = rawOutput["closedBySource"];
  if (!Array.isArray(closures)) return rawOutput;
  return {
    ...rawOutput,
    closedBySource: closures.filter((_closure, index) => !indices.has(index)),
  };
}

/** 補った問いの ID を、残した問いと重ならない形に付け直す（`Q<版>-<n>` の空き番） */
function reassignSupplementQuestionIds(
  retained: readonly PlanQuestion[],
  supplemented: readonly PlanQuestion[],
  revision: number,
): readonly PlanQuestion[] {
  const used = new Set(retained.map((question) => question.id));
  let next = 1;
  return supplemented.map((question) => {
    let id = questionIdForRevision(revision, next - 1);
    while (used.has(id)) {
      next += 1;
      id = questionIdForRevision(revision, next - 1);
    }
    used.add(id);
    next += 1;
    return { ...question, id };
  });
}

/**
 * 補う条件がそろっていれば、覆われていない事項だけを質問に回す呼び出しを 1 回行い、合わせた結果を返す
 * （Issue #1044）。条件に当たらないときは `undefined` を返し、呼ぶ側は補う前の結果をそのまま使う。
 *
 * 補う条件（全部そろったときだけ）：共通の口が段の検査を 2 回とも呼び 2 回とも落とした／その少なくとも
 * 1 回に引用の誤りがある／最後の応答から引用の誤った「依頼文で閉じる事項」を外して検査し直すと形・
 * つながり・集合に通る／残った問いの数が残りの問数より少ない／外した応答で覆われていない事項が 1 件以上
 * ある。補う呼び出しの検査は形・つながり・問数・網羅で、落ちたら共通の口が 1 回だけやり直す。
 */
async function trySupplementQuestions(
  input: QuestionsInput,
  openIssues: readonly PlanOpenIssue[],
  openIssueIds: readonly string[],
  preFailure: StageOutcome<PlanQuestionsOutput>,
  checkFailures: readonly QuestionCheckFailure[],
): Promise<StageOutcome<PlanQuestionsOutput> | undefined> {
  // 補う条件に当たらない走りは、要求・結果・記録を今までと同じにする（Issue #1044）
  if (checkFailures.length !== 2) return undefined;
  if (preFailure.ok || preFailure.failure.kind !== "malformed") return undefined;
  if (!checkFailures.some((failure) => failure.problems.some((problem) => isQuoteErrorCode(problem.code)))) {
    return undefined;
  }
  const lastFailure = checkFailures[1];
  if (lastFailure === undefined) return undefined;

  const stripped = stripQuoteErroredClosures(lastFailure.output, quoteErrorClosureIndices(lastFailure.problems));
  const retainedShape = checkQuestionsOutput(stripped, input.revision, input.source);
  if (!retainedShape.ok) return undefined;
  const retainedQuestions = retainedShape.value.questions;
  const retainedClosedBySource = retainedShape.value.closedBySource;
  if (checkQuestionLinks(openIssueIds, retainedQuestions, retainedClosedBySource).length > 0) return undefined;
  if (checkQuestionSet(openIssueIds, retainedQuestions).length > 0) return undefined;
  if (retainedQuestions.length >= input.remaining) return undefined;

  const coverage = questionCoverageDetail(openIssues, input.remaining, retainedQuestions, retainedClosedBySource);
  if (coverage.uncoveredIds.length === 0) return undefined;
  const uncoveredIds = coverage.uncoveredIds;
  const uncoveredSet = new Set(uncoveredIds);
  const uncoveredIssues = openIssues.filter((issue) => uncoveredSet.has(issue.id));
  const supplementRemaining = input.remaining - retainedQuestions.length;

  const supplementRequest = buildStructuredRequest({
    rules: QUESTIONS_SUPPLEMENT_RULES,
    documents: input.documents,
    data: [
      { name: "依頼文", text: input.source },
      { name: "残りの問数", text: String(supplementRemaining) },
      { name: "未解決の事項", text: serializeJson(uncoveredIssues) },
    ],
    schemaName: QUESTIONS_SUPPLEMENT_SCHEMA_NAME,
    schema: QUESTIONS_SUPPLEMENT_SCHEMA,
    maxOutputTokens: input.gateway.maxOutputTokens("questions"),
  });

  let supplementAttempt = 0;
  const supplementOutcome = await callStructuredChecked(input.gateway, {
    request: supplementRequest,
    check: (output) => {
      supplementAttempt += 1;
      const shape = checkQuestionsSupplementOutput(output, input.revision, supplementRemaining);
      if (!shape.ok) return shape;
      const links = checkQuestionLinks(uncoveredIds, shape.value.questions, []);
      if (links.length > 0) {
        return {
          ok: false,
          problems: links.map((problem) => ({
            field: problem.path,
            code: problem.code,
            message: `${problem.code}: ${problem.message}`,
          })),
        };
      }
      const supplementCoverage = checkQuestionCoverage(
        uncoveredIssues,
        supplementRemaining,
        shape.value.questions,
        [],
      );
      if (supplementCoverage.length > 0) {
        input.onCoverageRejected?.({
          attempt: STEP_ATTEMPTS + supplementAttempt,
          ...questionCoverageDetail(uncoveredIssues, supplementRemaining, shape.value.questions, []),
        });
        return { ok: false, problems: supplementCoverage };
      }
      return { ok: true, value: { questions: shape.value.questions } };
    },
    // 補う呼び出しの検査の落ちは、試行の番号を 3 から付けて既存の口へ渡す（Issue #1044）
    onShapeRejected: (rejection) => {
      input.onShapeRejected?.({ ...rejection, attempt: STEP_ATTEMPTS + rejection.attempt });
    },
  });
  if (!supplementOutcome.ok) {
    // 検査に 2 回落ちた・adapter が形の誤りを返したときは、補う前の失敗で停止する
    if (supplementOutcome.failure.kind === "malformed") return preFailure;
    // 締切・予算・呼び出しの上限・通信で終わったときは、その失敗の種類で停止する
    return supplementOutcome;
  }

  const supplementedQuestions = reassignSupplementQuestionIds(
    retainedQuestions,
    supplementOutcome.value.questions,
    input.revision,
  );
  const combinedQuestions = [...retainedQuestions, ...supplementedQuestions];
  // 合わせた結果に、元の残りの問数でつながり・網羅・集合の検査を掛ける（切り捨ては掛けない。Issue #1044）
  if (checkQuestionLinks(openIssueIds, combinedQuestions, retainedClosedBySource).length > 0) return preFailure;
  if (checkQuestionCoverage(openIssues, input.remaining, combinedQuestions, retainedClosedBySource).length > 0) {
    return preFailure;
  }
  if (checkQuestionSet(openIssueIds, combinedQuestions).length > 0) return preFailure;
  return {
    ok: true,
    value: { questions: combinedQuestions, closedBySource: retainedClosedBySource },
  };
}
