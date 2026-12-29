// P3 洗い出す——**目録に無い曖昧さと、書けないこと**を LLM に挙げさせる（04-plan-agent.md §3 P3・§5・U-P2）。
//
// 語彙の決めどころの目録（catalog.ts）で拾えない曖昧さと、語彙の穴による**書けないこと**を、要件の一覧を
// 渡した会話に挙げさせる。書けないことには**文書の版を要する制約 ID**（契約の規則の `R-…` と語彙の意味の
// `### ` 見出し）を必須にし、#332 と同じ裏付けをコードで掛ける（根拠の無い「書けない」は断る）。
// 併せて、書けない部分には**代わりの案を 1 つ**出させる（U-P2「文書の語彙で書ける近い形を 1 つ」）。
//
// 段の作法（規則とデータの分離・構造化出力・形の確認と 1 回だけのやり直し）は stages/prompt.ts に合わせる。
import type { PlanAcceptedUnwritable, PlanDecision } from "@musunest/appspec-schema";
import type { CallGateway } from "../call.js";
import type { RequirementList } from "../pipeline.js";
import { CATALOG_FACETS } from "./catalog.js";
import {
  buildStructuredRequest,
  callStructuredChecked,
  checkStringArray,
  constraintIdsIn,
  isRecord,
  normalizeConstraintId,
  normalizeConstraintIds,
  serializeJson,
  type Problem,
  type PromptDocument,
  type PromptData,
  type ShapeCheck,
  type ShapeRejection,
  type StageOutcome,
} from "../stages/prompt.js";

/** P3 の洗い出しの JSON Schema の名前 */
export const SURFACE_SCHEMA_NAME = "plan-surface";

/**
 * 差分の洗い出し専用の JSON Schema の名前（**封筒（`STAGE_ENVELOPE_ENTRIES`）に載せない**。Issue #483）。
 * 差分の要件 ID は往復ごとに変わるので、封筒に入れず要求ごとに組む——adapter は封筒に無い名前の schema を
 * そのまま送るので、`enum` がモデルへ届く（封筒に載せると、adapter は封筒の固定の schema を送り、`enum` は
 * 届かない）。**この名前は `envelopeStageFor` から引けない**。
 */
export const SURFACE_DIFF_SCHEMA_NAME = "plan-surface-diff";

/** P3 の洗い出しに足す規則（共通の規則は buildStructuredRequest が先頭に付ける） */
export const SURFACE_RULES: readonly string[] = [
  "要件の一覧から、次を挙げる：**未解決の事項**（答えで作るものが変わる。重大か否か）と、**語彙で書けないこと**。",
  "同じ要件の同じ決めどころを、**実際に開いている事項**か、**仮に適用した既定**（有効なもの）が覆う場合だけ、重複として挙げない。目録が同じ観点を点検したというだけでは除外しない。",
  "次は、同じ決めどころでも重複として**挙げる**：対象の要件が違う／目録の結果が**判定不明**／**当てはまらない**と判定されたが要件がその決めどころを含む／既定の値と要件の明示が**矛盾**する／**重大**／要件どうしの**矛盾**／**書けない**こと。",
  "質問や観点の文は、利用者の言葉で書く。宣言の用語（entity・computed・selector など）を使わない。",
  "書けないことには、根拠にした**制約 ID**（constraintIds）を必須にする——渡した文書の本文にある契約の規則の ID（例 `R-TYPE-01`）か、語彙の意味の見出しの文（例 `number`。`#` の記号は付けない）だけを挙げる。文書に無い ID を作らない。",
  "書けないことには、**代わりの案**（alternative）を 1 つ書く——文書の語彙で書ける、近い形である。代わりの案を採るかどうかは利用者が決める。",
  "曖昧さ（まだ書ける）と、書けないこと（語彙の穴）を混ぜない。要件の言い直しや、すでに決まっていることは挙げない。",
  "新しい事項の ID は、データで見せた事項の ID と同じにしない。既存の事項が重大・矛盾なら、新しい ID で挙げる。",
];

/**
 * 差分の洗い出しが、挙げる事項ごとに申告する、前の答えとの関係（有限の 4 値。Issue #938）。
 * **初回の洗い出しの schema には載せない**——差分専用の schema だけが要求する。
 */
export const SURFACE_RELATIONS = ["new", "same-as-answer", "contradicts-answer", "unclear"] as const;
export type SurfaceRelation = (typeof SURFACE_RELATIONS)[number];

/** 前の答えとの関係の説明（schema の `description` にそのまま届ける。Issue #938） */
const SURFACE_RELATION_DESCRIPTION =
  "この事項と、前に答えた答えとの関係。new は前の答えでは決まらない判断（答えの値が生んだ新しい判断を含む）／same-as-answer は answerId の答えが同じ対象の同じ決めどころを既に決めている／contradicts-answer は answerId の答えと食い違う／unclear はどれか決められない";

/** 答えの ID の説明（schema の `description` にそのまま届ける。Issue #938） */
const SURFACE_ANSWER_ID_DESCRIPTION =
  "関係の相手にした答えの ID（同じ往復の関係する問いと答えの答えの ID のどれか）。new で生んだ答えが無ければ null。same-as-answer・contradicts-answer では相手の答えの ID を書く";

/** 差分の洗い出しが返す観点の ID として許す値（目録の一覧の ID と `null`。Issue #1051） */
const SURFACE_FACET_IDS: readonly string[] = CATALOG_FACETS.map((facet) => facet.id);

/**
 * 観点の ID の説明（schema の `description` にそのまま届ける。Issue #1051）。並びは目録の一覧の ID と
 * `question` から `ID：question` を「／」でつないで組む。
 */
const SURFACE_FACET_ID_DESCRIPTION =
  "この事項の決めどころと同じ観点の ID。別のことも聞くとき・どれとも決められないときは null。観点は " +
  CATALOG_FACETS.map((facet) => `${facet.id}：${facet.question}`).join("／");

/** 観点の ID として知っている値の集合（差分の形の検査で、知らない値を `null` にする。Issue #1051） */
const SURFACE_FACET_ID_SET: ReadonlySet<string> = new Set(SURFACE_FACET_IDS);

/** P3 の洗い出しの JSON Schema（構造化出力） */
export const SURFACE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ambiguities", "unwritable"],
  properties: {
    ambiguities: {
      type: "array",
      description: "答えで作るものが変わる未解決の事項（目録に無い曖昧さ。04 §3 P3）",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "requirementId", "text", "critical"],
        properties: {
          id: { type: "string", description: "未解決の事項の識別子" },
          requirementId: { type: "string", description: "対象の要件 ID" },
          text: { type: "string", description: "利用者の言葉で書いた問い" },
          critical: {
            type: "boolean",
            description: "重大か（決め方で作るものが変わるか）。真なら上限のあとも残ると確定できない",
          },
        },
      },
    },
    unwritable: {
      type: "array",
      description: "語彙で書けない部分（文書の版・箇所・制約 ID を必須にする。04 §3 P3）",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "requirementId", "part", "constraintIds", "reason", "alternative"],
        properties: {
          id: { type: "string", description: "書けない部分の識別子" },
          requirementId: { type: "string", description: "対象の要件 ID" },
          part: { type: "string", description: "書けない部分" },
          constraintIds: {
            type: "array",
            items: { type: "string" },
            description: "根拠にした制約 ID（契約の規則の ID（例 R-TYPE-01）か、語彙の意味の見出しの文（例 number））",
          },
          reason: { type: "string", description: "書けない理由" },
          alternative: { type: "string", description: "代わりの案（文書の語彙で書ける近い形を 1 つ。U-P2）" },
        },
      },
    },
  },
} as const;

/**
 * 差分の洗い出しの JSON Schema を、**その往復の差分の要件 ID** から組む（純粋な関数。Issue #483）。
 *
 * `SURFACE_SCHEMA` と同じ形で、`ambiguities[].requirementId` と `unwritable[].requirementId` だけに、
 * 出力に許される要件 ID の `enum`（差分の順・重複なし）を足す。欄の `description` は、点検の対象
 * （出力に許される要件 ID）のどれかであることと、参照用の全要件の ID は書かないことを述べる。
 * **`SURFACE_SCHEMA` そのものは 1 文字も変えない**——渡された並びから新しい写しを組む。
 *
 * **重複は `enum` に残さない**——渡された並びを**最初の出現の順**で一意にしてから載せる（Issue #483 の
 * レビュー）。行（差分の要件）は畳まない。**値だけ**を一意にする。
 *
 * **`ambiguities[]` の行に、前の答えとの関係（`relation`）と答えの ID（`answerId`）を必須で足す**
 * （Issue #938）。`answerId` の `enum` は、その往復の「関係する問いと答え」の答えの ID と `null` である
 * （答えが 0 件なら `[null]`。重複は最初の出現の順で一意にする）。**`unwritable[]` と初回の
 * `SURFACE_SCHEMA` は変えない**。
 *
 * **`ambiguities[]` の行の最後に、観点の ID（`facetId`）を必須で足す**（Issue #1051）。値は目録の一覧の
 * 6 つの観点の ID と `null` で、`enum` も目録の一覧の順に並べる。**必須の並びと欄の並びの、どちらも
 * 最後に足す**。
 */
export function buildSurfaceDiffSchema(
  requirementIds: readonly [string, ...string[]],
  answerIds: readonly string[] = [],
): Record<string, unknown> {
  const requirementId = {
    type: "string",
    enum: [...new Set(requirementIds)],
    description: "点検の対象（出力に許される要件 ID）のどれか。参照用の全要件の ID は書かない",
  };
  const relation = {
    type: "string",
    enum: [...SURFACE_RELATIONS],
    description: SURFACE_RELATION_DESCRIPTION,
  };
  const answerId = {
    type: ["string", "null"],
    enum: [...new Set(answerIds), null],
    description: SURFACE_ANSWER_ID_DESCRIPTION,
  };
  const facetId = {
    type: ["string", "null"],
    enum: [...SURFACE_FACET_IDS, null],
    description: SURFACE_FACET_ID_DESCRIPTION,
  };
  return {
    ...SURFACE_SCHEMA,
    properties: {
      ...SURFACE_SCHEMA.properties,
      ambiguities: {
        ...SURFACE_SCHEMA.properties.ambiguities,
        items: {
          ...SURFACE_SCHEMA.properties.ambiguities.items,
          required: [
            ...SURFACE_SCHEMA.properties.ambiguities.items.required,
            "relation",
            "answerId",
            "facetId",
          ],
          properties: {
            ...SURFACE_SCHEMA.properties.ambiguities.items.properties,
            requirementId,
            relation,
            answerId,
            facetId,
          },
        },
      },
      unwritable: {
        ...SURFACE_SCHEMA.properties.unwritable,
        items: {
          ...SURFACE_SCHEMA.properties.unwritable.items,
          properties: {
            ...SURFACE_SCHEMA.properties.unwritable.items.properties,
            requirementId,
          },
        },
      },
    },
  };
}

/** 目録に無い未解決の事項 1 つ（04 §4 `open_issues` の候補） */
export interface PlanAmbiguity {
  readonly id: string;
  readonly requirementId: string;
  /** 利用者の言葉で書いた問い */
  readonly text: string;
  readonly critical: boolean;
  /**
   * 前の答えとの関係（**差分の洗い出しだけが持つ**。初回の洗い出しの応答には無い。Issue #938）。
   * 差分の洗い出しでは schema が必須にするので、受理した行には必ず入る。
   */
  readonly relation?: SurfaceRelation;
  /** 関係の相手にした答えの ID（無ければ `null`。差分の洗い出しだけが持つ。Issue #938） */
  readonly answerId?: string | null;
  /**
   * この事項の決めどころと同じ観点の ID（無ければ `null`。差分の洗い出しだけが持つ。Issue #1051）。
   * 欄が無い・知らない値は `null` として扱う（形の誤りにしない）。
   */
  readonly facetId?: string | null;
}

/** 書けない部分 1 つ（04 §4 `accepted_unwritable` の候補。U-P2 の代わりの案つき） */
export interface PlanUnwritable {
  readonly id: string;
  readonly requirementId: string;
  readonly part: string;
  readonly constraintIds: readonly string[];
  readonly reason: string;
  /** 代わりの案（文書の語彙で書ける近い形を 1 つ） */
  readonly alternative: string;
}

/** P3 の洗い出しの出力 */
export interface PlanSurface {
  readonly ambiguities: readonly PlanAmbiguity[];
  readonly unwritable: readonly PlanUnwritable[];
}

/** 目録が点検した対象 1 つ（要件 × 観点 と結果。P3 のデータにだけ渡す。Issue #419） */
export interface SurfaceReviewedTarget {
  readonly requirementId: string;
  readonly facetId: string;
  readonly status: string;
}

/** コードが目録から作った、開いている事項 1 つ（P3 のデータにだけ渡す。Issue #419） */
export interface SurfaceOpenIssue {
  readonly id: string;
  readonly requirementId: string;
  readonly facetId: string;
  readonly text: string;
}

/** P3 の前に**仮に適用した**既定 1 つ（事項 ID・要件 ID・観点 ID・値・理由。Issue #419） */
export interface SurfaceAppliedDefault {
  readonly issueId: string;
  readonly requirementId: string;
  readonly facetId: string;
  readonly value: string;
  readonly reason: string;
}

/**
 * P3 に渡す、目録の点検の結果（Issue #419）。**決定も閉じた記録も作らない**——ここで渡す既定は
 * **仮適用**であり、確定は `runPlan` が P3 の事項を加えたあとに行う。**依頼文・答えの本文は入れない**。
 */
export interface SurfaceCatalogData {
  /** 目録が点検した対象（要件 × 観点 と結果） */
  readonly targets: readonly SurfaceReviewedTarget[];
  /** コードが目録から作った、開いている事項 */
  readonly openIssues: readonly SurfaceOpenIssue[];
  /** 仮に適用した既定（事項 ID・要件 ID・観点 ID・値・理由） */
  readonly defaults: readonly SurfaceAppliedDefault[];
}

/** 参照用の文脈に入れる、点検時点の要件 1 つ（ID・文・出どころ。Issue #434） */
export interface SurfaceContextRequirement {
  readonly id: string;
  readonly text: string;
  readonly origin: string;
}

/** 参照用の文脈に入れる、関係する問いと答え 1 組（Issue #434） */
export interface SurfaceContextQuestionAnswer {
  readonly questionId: string;
  readonly question: string;
  readonly answerId: string;
  readonly answer: string;
}

/**
 * 差分の洗い出しに渡す、**参照用の文脈**（Issue #434）。**点検の対象ではない**——点検する要件は `list`
 * （その往復で増えた差分）だけである。判定に要る文脈（点検時点の全要件・既存の決定・了承除外・関係する
 * 問いと答え）を、点検の対象と混ぜずに、別々の `<data name=` で渡す。
 *
 * **代わりの案の採否や過去の合否は入れない**（正解として渡さない）。既存の要件を新しい点検の対象に
 * 戻さない——文脈として見せるだけである。渡さなければ要求は今までどおりである（初回の経路は変えない）。
 */
export interface SurfaceContext {
  /** 点検時点の全要件（ID・文・出どころ） */
  readonly requirements: readonly SurfaceContextRequirement[];
  /** 既存の決定 */
  readonly decisions: readonly PlanDecision[];
  /** 了承して除いた部分（代わりの案つき） */
  readonly acceptedUnwritable: readonly PlanAcceptedUnwritable[];
  /** 関係する問いと答え */
  readonly questionsAndAnswers: readonly SurfaceContextQuestionAnswer[];
}

/**
 * P3 に**データで見せた**事項 ID の提示元（有限。Issue #464・#887）。`existing` は**末尾**に置く——
 * 既存の 4 つの提示元の並びを変えない。
 */
export const SURFACE_SHOWN_ID_SOURCES = ["catalog", "defaults", "inherited", "decisions", "existing"] as const;
export type SurfaceShownIdSource = (typeof SURFACE_SHOWN_ID_SOURCES)[number];

/**
 * P3 に**データで見せた**事項 ID（提示元ごと。Issue #464・#887）。呼ぶ側が**構造化した対応から作る**——
 * 文や ID の接頭辞の解析では作らない。`ambiguities[].id` との**完全一致**で使い回しを断る。
 *
 *   - `catalog` … その往復の目録の開いている事項の ID
 *   - `defaults` … その往復の**仮に適用した既定**の事項の ID
 *   - `inherited` … その往復で**引き継ぐ観点**の事項の ID
 *   - `decisions` … 参照用の文脈の既存の決定に `resolution.decision_id` で結ばれた既存の事項の ID
 *   - `existing` … P3 を呼ぶ時点の事項の行のうち、ほかの 4 つの提示元に入らない ID すべて（状態を問わない）
 */
export interface SurfaceShownIssueIds {
  readonly catalog: readonly string[];
  readonly defaults: readonly string[];
  readonly inherited: readonly string[];
  readonly decisions: readonly string[];
  /** 既存の行の ID。**省略できる**——省略は空と同じである（Issue #887）。 */
  readonly existing?: readonly string[];
}

/**
 * 使い回しで断った応答 1 つぶんの記録（**値は入れない**。Issue #464）。**同じ ID が複数の提示元に当たる
 * とき（目録の開いている事項と仮の既定など）は、各提示元に数える**——`bySource` の合計は `distinctIds` と
 * 一致しないことがある。
 */
export interface SurfaceIdReuse {
  /** 断った ID の異なる数 */
  readonly distinctIds: number;
  /** 提示元ごとの、断った ID の数（同じ ID が複数の提示元に当たれば各提示元に数える） */
  readonly bySource: readonly { readonly source: SurfaceShownIdSource; readonly count: number }[];
}

/** 使い回しで断った応答 1 つぶんの記録（試行つき。値は入れない。Issue #464） */
export interface SurfaceIdReuseRejection extends SurfaceIdReuse {
  /** この点検での試行（1 始まり。2 回までで、2 回とも断れば `malformed`） */
  readonly attempt: number;
}

/** P3 の洗い出しが受け取るもの */
export interface SurfaceInput {
  readonly list: RequirementList;
  readonly documents: readonly PromptDocument[];
  readonly gateway: CallGateway;
  /**
   * その往復の差分の要件 ID（Issue #483）。渡すと、出力に許される要件 ID の `enum` を両方の欄に足した
   * 差分専用の schema（`buildSurfaceDiffSchema`）と名前（`SURFACE_DIFF_SCHEMA_NAME`）を使い、データに
   * 「出力に許される要件 ID」の塊を 1 つ足す（「要件の一覧」の直後）。**渡さなければ要求は変更前と byte で
   * 同じ**である（初回の洗い出しの経路は変えない）。
   *
   * **これと、下の `dropClaim` か `onTargetAttempt` を渡すと、この並びを点検の対象の集合として、形の
   * 検査の `check` の中で照合（`checkSurfaceTargets`）を掛ける**（Issue #484）——検出した参照の誤りを、
   * 既存の形のやり直し（最大 2 試行）へ返すためである。形が通った試行にだけ掛け、制約の裏付けが不成立の
   * 試行では照合の結果にかかわらず制約の誤りを優先する。`enum` はモデルへの契約であり、コードの照合を
   * 省かない。
   */
  readonly targetRequirementIds?: readonly [string, ...string[]];
  /**
   * 初回の洗い出しでも、応答が指す要件 ID を**要件の一覧**（`list`）へ照合する（Issue #1058）。渡すと、
   * `list` の要件の ID を集合として、形の検査の `check` の中で `checkSurfaceTargets` を掛ける——検出した
   * 参照の誤りを、既存の形のやり直し（最大 2 試行）へ返すためである。**要求（schema・データ）は変えない**
   * （差分の対象の入力 `targetRequirementIds` とは別）。渡さなければ照合を掛けず、要求・結果・試行の番号・
   * 通知の呼ばれ方は変更前と同じである。
   */
  readonly checkListRequirementIds?: boolean;
  /**
   * 目録の点検の結果（Issue #419）。渡さなければデータは要件の一覧だけである（既存の道）。
   * 渡すと「目録が点検した対象」「開いている事項」「仮に適用した既定」を**別々のデータ**として足す。
   */
  readonly catalog?: SurfaceCatalogData;
  /**
   * 参照用の文脈（Issue #434。差分の洗い出しの道だけ渡す）。渡すと、点検時点の全要件・既存の決定・
   * 了承除外・関係する問いと答えを、**別々のデータ**として足す（点検の対象は `list` のまま）。
   */
  readonly context?: SurfaceContext;
  /**
   * **受理済みの申告の正確な再申告**を見分ける関数（Issue #484。差分の洗い出しの道だけ渡す）。対象外の
   * 「書けない」の申告について、これが真を返したものだけを**重複として除く**（`checkSurfaceTargets` の
   * `dropClaim` にそのまま渡す）。**渡さなければ重複として除かない**（対象外は今までどおり断る）。これは
   * 照合を掛ける目印の 1 つでもある（これか `onTargetAttempt` を渡すと、`targetRequirementIds` を点検の
   * 対象の集合として `check` の中で照合する）。
   */
  readonly dropClaim?: (claim: PlanUnwritable, index: number) => boolean;
  /**
   * **照合まで届いた試行ごとの結果**を受け取る口（Issue #484。差分の洗い出しの道だけ渡す）。記録のための
   * 口であり、**共通の口の `check` が実行された試行ごとに呼ぶ**——形で落ちた試行も含む。`check` に届か
   * なかった試行（adapter の誤り・通信など）と、始めなかった試行（上限・予算・締切）では呼ばない。
   *
   * 渡すのは試行の番号と結果、そして**形が通った試行では照合の結果そのもの**（`target`）である。この
   * 内部通知は**値を含む**——`target` は申告・事項の写し（要件 ID・部分・理由・代案・文）を抱える。呼ぶ側は
   * 件数と有限の分類だけを組み、**要件 ID・事項 ID・文の値を Plan の結果や記録へ写さない**（Plan の
   * `surfaceTargetAttempts`・CLI の記録は値を持たない）。**通知をそのまま保存してよい、という意味ではない。**
   */
  readonly onTargetAttempt?: (attempt: SurfaceTargetAttempt) => void;
  /**
   * P3 に**データで見せた**事項 ID（提示元ごと。Issue #464）。渡すと、`ambiguities[].id` がこの集合と
   * 完全一致する応答を**応答全体で断る**（`issue-id-reused`。既存の形のやり直しに回す）。渡さなければ
   * 使い回しを断らない（既存の道）。
   */
  readonly shownIssueIds?: SurfaceShownIssueIds;
  /**
   * **使い回しで断った応答**を、試行ごとに受け取る口（Issue #464）。記録のための口であり、**値は入れない**
   * ——数えた件数（異なる数・提示元ごとの数）だけを渡す。断ったあとに受理した応答は、既存の検査（制約・
   * 対象・衝突の停止）にそのまま掛かる。
   */
  readonly onIdReuse?: (rejection: SurfaceIdReuseRejection) => void;
  /**
   * 形の検査に落ちた応答を、落ちた時点で受け取る任意の口（Issue #957）。共通の口の既存の口
   * （`StructuredPlan.onShapeRejected`）をそのまま渡す。**省けば何もしない**——口の有無で、送る要求・
   * 試行の回数・結果は変わらない。
   */
  readonly onShapeRejected?: (rejection: ShapeRejection) => void;
}

/**
 * 未解決の事項 1 行を確かめる。`requireRelation` のとき（差分の洗い出し）だけ、前の答えとの関係と
 * 答えの ID を必須にする（Issue #938）。初回の洗い出しでは今までどおり読まない。
 * `facetId`（Issue #1051）は差分の洗い出しだけで読み、**欄が無い・知らない値は `null` として扱う**
 * （形の誤りにしない。やり直しを増やさない）。
 */
function checkAmbiguity(
  value: unknown,
  field: string,
  problems: Problem[],
  requireRelation: boolean,
): PlanAmbiguity | undefined {
  if (!isRecord(value)) {
    problems.push({ field, message: "未解決の事項は写像（object）であること" });
    return undefined;
  }
  let good = true;
  const id = value["id"];
  const requirementId = value["requirementId"];
  const text = value["text"];
  const critical = value["critical"];
  let relation: SurfaceRelation | undefined;
  let answerId: string | null | undefined;
  let facetId: string | null | undefined;
  if (typeof id !== "string" || id === "") {
    problems.push({ field: `${field}.id`, message: "識別子は空でない文字列であること" });
    good = false;
  }
  if (typeof requirementId !== "string" || requirementId === "") {
    problems.push({ field: `${field}.requirementId`, message: "要件 ID は空でない文字列であること" });
    good = false;
  }
  if (typeof text !== "string" || text === "") {
    problems.push({ field: `${field}.text`, message: "問いは空でない文字列であること" });
    good = false;
  }
  if (typeof critical !== "boolean") {
    problems.push({ field: `${field}.critical`, message: "重大かは真偽（boolean）であること" });
    good = false;
  }
  if (requireRelation) {
    const rawRelation = value["relation"];
    if (typeof rawRelation !== "string" || !(SURFACE_RELATIONS as readonly string[]).includes(rawRelation)) {
      problems.push({
        field: `${field}.relation`,
        message: "前の答えとの関係は new・same-as-answer・contradicts-answer・unclear のどれかであること",
      });
      good = false;
    } else {
      relation = rawRelation as SurfaceRelation;
    }
    const rawAnswerId = value["answerId"];
    if (rawAnswerId !== null && (typeof rawAnswerId !== "string" || rawAnswerId === "")) {
      problems.push({ field: `${field}.answerId`, message: "答えの ID は空でない文字列か null であること" });
      good = false;
    } else {
      answerId = rawAnswerId;
    }
    const rawFacetId = value["facetId"];
    // 欄が無ければ持たせない（扱いは `null`。既存の走りの結果を変えない。Issue #1051）。
    // 知らない値は `null` にする（形の誤りにしない）。
    facetId = Object.prototype.hasOwnProperty.call(value, "facetId")
      ? typeof rawFacetId === "string" && SURFACE_FACET_ID_SET.has(rawFacetId)
        ? rawFacetId
        : null
      : undefined;
  }
  if (!good) return undefined;
  return {
    id: id as string,
    requirementId: requirementId as string,
    text: text as string,
    critical: critical as boolean,
    ...(requireRelation
      ? {
          relation: relation as SurfaceRelation,
          answerId: answerId as string | null,
          ...(facetId === undefined ? {} : { facetId: facetId as string | null }),
        }
      : {}),
  };
}

function checkUnwritable(value: unknown, field: string, problems: Problem[]): PlanUnwritable | undefined {
  if (!isRecord(value)) {
    problems.push({ field, message: "書けない部分は写像（object）であること" });
    return undefined;
  }
  const id = value["id"];
  const requirementId = value["requirementId"];
  const part = value["part"];
  const reason = value["reason"];
  const alternative = value["alternative"];
  let good = true;
  if (typeof id !== "string" || id === "") {
    problems.push({ field: `${field}.id`, message: "識別子は空でない文字列であること" });
    good = false;
  }
  if (typeof requirementId !== "string" || requirementId === "") {
    problems.push({ field: `${field}.requirementId`, message: "要件 ID は空でない文字列であること" });
    good = false;
  }
  if (typeof part !== "string" || part === "") {
    problems.push({ field: `${field}.part`, message: "書けない部分は空でない文字列であること" });
    good = false;
  }
  if (typeof reason !== "string" || reason === "") {
    problems.push({ field: `${field}.reason`, message: "書けない理由は空でない文字列であること" });
    good = false;
  }
  if (typeof alternative !== "string" || alternative === "") {
    problems.push({ field: `${field}.alternative`, message: "代わりの案は空でない文字列であること（U-P2）" });
    good = false;
  }
  const constraintIds = checkStringArray(value["constraintIds"], `${field}.constraintIds`, problems);
  if (constraintIds === undefined) good = false;
  if (!good || constraintIds === undefined) return undefined;
  return {
    id: id as string,
    requirementId: requirementId as string,
    part: part as string,
    constraintIds,
    reason: reason as string,
    alternative: alternative as string,
  };
}

/**
 * 応答の `ambiguities[].id` のうち、**見せた ID と完全一致する**ものの添字（純粋な関数。Issue #464）。
 * `id` が文字列でない・空の欄は対象にしない（形の検査が別に断る）。
 */
export function surfaceReusedAmbiguityIndexes(output: unknown, shown: SurfaceShownIssueIds): readonly number[] {
  if (!isRecord(output)) return [];
  const raw = output["ambiguities"];
  if (!Array.isArray(raw)) return [];
  const shownAll = new Set<string>();
  for (const source of SURFACE_SHOWN_ID_SOURCES) {
    for (const id of shown[source] ?? []) shownAll.add(id);
  }
  const indexes: number[] = [];
  raw.forEach((item, index) => {
    if (!isRecord(item)) return;
    const id = item["id"];
    if (typeof id === "string" && id !== "" && shownAll.has(id)) indexes.push(index);
  });
  return indexes;
}

/**
 * 応答で使い回された ID を、提示元ごとに数える（**値は入れない**。純粋な関数。Issue #464）。**同じ ID が
 * 複数の提示元に当たるときは、各提示元に数える**——`bySource` の合計は `distinctIds` と一致しない。
 */
export function surfaceIdReuseOf(output: unknown, shown: SurfaceShownIssueIds): SurfaceIdReuse {
  const raw = isRecord(output) ? output["ambiguities"] : undefined;
  const rejected = new Set<string>();
  if (Array.isArray(raw)) {
    for (const index of surfaceReusedAmbiguityIndexes(output, shown)) {
      const item = raw[index];
      if (isRecord(item) && typeof item["id"] === "string") rejected.add(item["id"]);
    }
  }
  const bySource = SURFACE_SHOWN_ID_SOURCES.map((source) => {
    const set = new Set(shown[source] ?? []);
    let count = 0;
    for (const id of rejected) if (set.has(id)) count += 1;
    return { source, count };
  });
  return { distinctIds: rejected.size, bySource };
}

/**
 * 応答で使い回された ID を、**ID ごとに・提示元の分類つきで**返す（Issue #957）。`surfaceIdReuseOf` の
 * 件数と同じ集合を、値（ID）つきで写したものである。**同じ ID が複数の提示元に当たれば、提示元をすべて
 * 並べる**（件数の `bySource` と数が合う）。並びは応答での最初の出現の順である。
 */
export function surfaceReusedAmbiguityIdsOf(
  output: unknown,
  shown: SurfaceShownIssueIds,
): readonly { readonly id: string; readonly sources: readonly SurfaceShownIdSource[] }[] {
  const raw = isRecord(output) ? output["ambiguities"] : undefined;
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, readonly SurfaceShownIdSource[]>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = item["id"];
    if (typeof id !== "string" || id === "" || byId.has(id)) continue;
    const sources = SURFACE_SHOWN_ID_SOURCES.filter((source) => (shown[source] ?? []).includes(id));
    if (sources.length > 0) byId.set(id, sources);
  }
  return [...byId.entries()].map(([id, sources]) => ({ id, sources }));
}

/**
 * 1 つの応答の中で、`ambiguities[].id` が重複している ID を返す（Issue #957）。形の検査が
 * `issue-id-duplicated` で断る集合と同じである。**2 回目以降の出現で記録し、並びは最初に重複した順**。
 * 返す ID は**応答の `id` の字面そのまま**である（長さ・形は確かめない——事項の ID として記録に載せて
 * よい、という扱いである。Issue #957 の低-5）。
 */
export function surfaceDuplicatedAmbiguityIdsOf(output: unknown): readonly string[] {
  const raw = isRecord(output) ? output["ambiguities"] : undefined;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = item["id"];
    if (typeof id !== "string" || id === "") continue;
    if (seen.has(id)) duplicated.add(id);
    else seen.add(id);
  }
  return [...duplicated];
}

/**
 * P3 の洗い出しの応答の形を確かめる。`shown` を渡すと、`ambiguities[].id` が**データで見せた事項 ID**と
 * 完全一致する応答を**応答全体で断る**（`issue-id-reused`。値は文に埋めない。Issue #464）。
 */
export function checkSurfaceOutput(
  output: unknown,
  shown?: SurfaceShownIssueIds,
  options: { readonly requireRelation?: boolean } = {},
): ShapeCheck<PlanSurface> {
  const requireRelation = options.requireRelation ?? false;
  if (!isRecord(output)) {
    return { ok: false, problems: [{ field: "", code: "shape", message: "応答は写像（object）であること" }] };
  }
  const problems: Problem[] = [];
  const rawAmbiguities = output["ambiguities"];
  const ambiguities: PlanAmbiguity[] = [];
  if (!Array.isArray(rawAmbiguities)) {
    problems.push({ field: "ambiguities", message: "未解決の事項の並び（array）であること" });
  } else {
    rawAmbiguities.forEach((item, index) => {
      const checked = checkAmbiguity(item, `ambiguities[${index}]`, problems, requireRelation);
      if (checked !== undefined) ambiguities.push(checked);
    });
  }
  const rawUnwritable = output["unwritable"];
  const unwritable: PlanUnwritable[] = [];
  if (!Array.isArray(rawUnwritable)) {
    problems.push({ field: "unwritable", message: "書けない部分の並び（array）であること" });
  } else {
    rawUnwritable.forEach((item, index) => {
      const checked = checkUnwritable(item, `unwritable[${index}]`, problems);
      if (checked !== undefined) unwritable.push(checked);
    });
  }
  // 1 つの応答の中の `ambiguities[].id` の重複は、形の誤りとして断る（Issue #887）。同じ ID の行が 2 つ
  // できると、行を足すときの衝突の検出（`duplicate-open-issue`）でループの頭まで進んでから止まる。
  // **使い回し（`issue-id-reused`）とは別の符号**にし、誤りの文に ID の値を埋めない（固定文）。
  if (Array.isArray(rawAmbiguities)) {
    const seenIds = new Set<string>();
    rawAmbiguities.forEach((item, index) => {
      if (!isRecord(item)) return;
      const id = item["id"];
      if (typeof id !== "string" || id === "") return;
      if (seenIds.has(id)) {
        problems.push({
          field: `ambiguities[${index}].id`,
          code: "issue-id-duplicated",
          message: "1 つの応答の中で、同じ ID の未解決の事項を 2 つ以上挙げない（新しい事項には別の ID を付ける）",
        });
      } else {
        seenIds.add(id);
      }
    });
  }
  // 使い回し（`ambiguities[].id` が見せた ID と一致する）は、**応答全体**を断る（Issue #464）。
  // 誤りの文に ID の値を埋めない（固定文）。
  if (shown !== undefined) {
    for (const index of surfaceReusedAmbiguityIndexes(output, shown)) {
      problems.push({
        field: `ambiguities[${index}].id`,
        code: "issue-id-reused",
        message: "新しい事項の ID は、データで見せた事項の ID と同じにしない（既存の事項が重大・矛盾なら、新しい ID で挙げる）",
      });
    }
  }
  if (problems.length > 0) {
    return { ok: false, problems: problems.map((problem) => ({ ...problem, code: problem.code ?? "shape" })) };
  }
  return { ok: true, value: { ambiguities, unwritable } };
}

/**
 * 書けないことの申告が、**渡した文書の本文の制約 ID に裏付けられている**かを確かめる（04 §3 P3・#332）。
 * 制約 ID の無い申告と、文書に無い ID を使った申告を断る。未解決の事項（ambiguities）には掛けない。
 */
export function checkSurfaceConstraints(
  surface: PlanSurface,
  documents: readonly PromptDocument[],
): readonly Problem[] {
  const known = constraintIdsIn(documents);
  const problems: Problem[] = [];
  surface.unwritable.forEach((item, index) => {
    const field = `unwritable[${index}].constraintIds`;
    if (item.constraintIds.length === 0) {
      problems.push({
        field,
        code: "constraint-id-missing",
        message: "書けないことには、根拠にした制約 ID が要る（文書の規則の ID か見出しの文）",
      });
      return;
    }
    for (const raw of item.constraintIds) {
      // **生の申告の ID を 1 回だけ**正規化して、文書から取り出した集合（正規化済み）と突き合わせる
      // （Issue #398）。`### ### action` は 1 回だけ外すので `### action` のまま残り、断られる。
      const id = normalizeConstraintId(raw);
      if (id === "" || !known.has(id)) {
        problems.push({ field, code: "constraint-id-unknown", message: "文書に無い制約 ID である" });
      }
    }
  });
  return problems;
}

/** 対象外の参照 1 つ（点検の対象の外を指した「書けない」の申告・未解決の事項。Issue #434） */
export type SurfaceOutOfScopeRef =
  | { readonly kind: "claim"; readonly index: number; readonly claim: PlanUnwritable }
  | { readonly kind: "ambiguity"; readonly index: number; readonly ambiguity: PlanAmbiguity };

/** 点検の対象の照合の結果（Issue #434） */
export interface SurfaceTargetResult {
  /** 断る理由（対象外・未知の参照。空なら通る） */
  readonly problems: readonly Problem[];
  /** 点検に残す「書けない」の申告（対象内と、重複として除かなかった対象外） */
  readonly keptUnwritable: readonly PlanUnwritable[];
  /** 重複として除いた「書けない」の申告（**原応答の添字**つき） */
  readonly dropped: readonly { readonly index: number; readonly claim: PlanUnwritable }[];
  /** 断った対象外の参照（原応答の添字つき。分類と件数は呼ぶ側が記録する） */
  readonly rejected: readonly SurfaceOutOfScopeRef[];
}

/**
 * 照合まで届いた試行の結果（有限。Issue #484）。`shape` は形（事項 ID の使い回しを含む）で不成立、
 * `target` は対象の照合で不成立、`accepted` は共通の口の `check` の受理である。**モデルに選ばせない**
 * ——コードが決める。
 */
export const SURFACE_TARGET_ATTEMPT_RESULTS = ["shape", "target", "accepted"] as const;
export type SurfaceTargetAttemptResult = (typeof SURFACE_TARGET_ATTEMPT_RESULTS)[number];

/**
 * 照合まで届いた試行 1 つぶんの結果（Issue #484）。呼ぶ側が点検の版を添え、結果から断った申告の数・
 * 事項の数・分類別の件数を組む。`shape` の行は照合に届いていないので `target` を持たない（件数 0 は
 * 未照合を表す）。
 *
 * **`target` は照合の結果そのもので、値（要件 ID・事項 ID・文）を含む**——断った参照・重複として除いた
 * 申告は、申告・事項の写し（`PlanUnwritable`・`PlanAmbiguity`）を抱える。**この通知は内部の中間であり、
 * 値を Plan の結果や記録へ写してはならない**（Plan の `surfaceTargetAttempts` と CLI の記録は、件数と
 * 有限の分類だけを持つ）。
 */
export interface SurfaceTargetAttempt {
  /** この点検での試行（1 始まり。2 回までで、2 回とも断れば `malformed`） */
  readonly attempt: number;
  /** 試行の結果（形で不成立／対象の照合で不成立／受理） */
  readonly result: SurfaceTargetAttemptResult;
  /** 形が通り、照合まで届いた試行の照合の結果（形で落ちた試行は `undefined`） */
  readonly target: SurfaceTargetResult | undefined;
}

/**
 * 差分の洗い出しの照合で、点検の対象の外を指したときの固定文（Issue #434）。**ID の値を入れない。**
 */
const SURFACE_DIFF_OUT_OF_SCOPE_MESSAGE = "点検の対象（その往復の差分）に無い要件を指している";

/**
 * 初回の洗い出しの照合で、要件の一覧の外を指したときの固定文（Issue #1058）。**ID の値を入れない。**
 */
const SURFACE_LIST_OUT_OF_SCOPE_MESSAGE = "要件の一覧に無い要件を指している";

/**
 * 応答が指す要件 ID が、**点検の対象（この往復の差分）**の内側であるかを確かめる（Issue #434）。対象外・
 * 未知の参照は断る（`problems`）。ただし、**対象外の「書けない」の申告**については、`dropClaim` が真を
 * 返したものだけを**重複として除く**（`dropped`。新しい了承除外・代案・決定は作らず、既存の事項を閉じない）。
 * **未解決の事項（ambiguities）は除かない**——従来どおり断る（§3 の 5）。**誤りの文に ID の値は入れない**。
 *
 * `outOfScopeMessage` は外を指したときの固定文（省略時は差分の文）。初回の洗い出しは要件の一覧を指す
 * （Issue #1058）。符号（`requirement-id-unknown`）はどちらの道でも同じである。
 *
 * 分類はモデルに選ばせない——呼ぶ側が `rejected` と `dropped` の要件 ID を、内部の対応で有限の分類に写す。
 */
export function checkSurfaceTargets(
  surface: PlanSurface,
  targetRequirementIds: ReadonlySet<string>,
  dropClaim?: (claim: PlanUnwritable, index: number) => boolean,
  outOfScopeMessage: string = SURFACE_DIFF_OUT_OF_SCOPE_MESSAGE,
): SurfaceTargetResult {
  const problems: Problem[] = [];
  const keptUnwritable: PlanUnwritable[] = [];
  const dropped: { index: number; claim: PlanUnwritable }[] = [];
  const rejected: SurfaceOutOfScopeRef[] = [];
  const outOfScope = (field: string): void => {
    problems.push({
      field,
      code: "requirement-id-unknown",
      message: outOfScopeMessage,
    });
  };
  surface.unwritable.forEach((claim, index) => {
    if (targetRequirementIds.has(claim.requirementId)) {
      keptUnwritable.push(claim);
      return;
    }
    if (dropClaim?.(claim, index) === true) {
      dropped.push({ index, claim });
      return;
    }
    keptUnwritable.push(claim);
    rejected.push({ kind: "claim", index, claim });
    outOfScope(`unwritable[${index}].requirementId`);
  });
  surface.ambiguities.forEach((ambiguity, index) => {
    if (targetRequirementIds.has(ambiguity.requirementId)) return;
    rejected.push({ kind: "ambiguity", index, ambiguity });
    outOfScope(`ambiguities[${index}].requirementId`);
  });
  return { problems, keptUnwritable, dropped, rejected };
}

/**
 * 書けないことの申告の制約 ID を**正規化した写し**を作る（保存する側。Issue #398）。段は、根拠の照合
 * （`checkSurfaceConstraints`）を通ったあとにこれを返す——下流（Plan の `basis.constraint_id`）へ渡る
 * ID は正規化後になる。確定済みの Plan を読み込むときは書き換えない（読み込みの側では正規化しない）。
 */
function normalizeSurfaceClaims(surface: PlanSurface): PlanSurface {
  return {
    ...surface,
    unwritable: surface.unwritable.map((item) => ({
      ...item,
      constraintIds: normalizeConstraintIds(item.constraintIds),
    })),
  };
}

/**
 * P3 の洗い出しを 1 回呼ぶ。データは要件の一覧と、渡されていれば目録の点検の結果（点検した対象・
 * 開いている事項・仮に適用した既定）である（Issue #419）。形が合わない応答は 1 回だけやり直し、
 * 制約 ID の裏付けが取れない申告は断る（`unmet`）。
 */
export async function runSurface(input: SurfaceInput): Promise<StageOutcome<PlanSurface>> {
  const data: PromptData[] = [{ name: "要件の一覧", text: serializeJson(input.list) }];
  // 差分の洗い出しでは、書いてよい要件 ID の集合を契約（schema の `enum`）とデータの両方で伝える
  // （Issue #483）。**「要件の一覧」の直後**に置く（規則の文にはしない）。
  if (input.targetRequirementIds !== undefined) {
    data.push({ name: "出力に許される要件 ID", text: serializeJson(input.targetRequirementIds) });
  }
  if (input.catalog !== undefined) {
    data.push({ name: "目録が点検した対象", text: serializeJson(input.catalog.targets) });
    data.push({ name: "開いている事項", text: serializeJson(input.catalog.openIssues) });
    data.push({ name: "仮に適用した既定", text: serializeJson(input.catalog.defaults) });
  }
  if (input.context !== undefined) {
    data.push({ name: "点検時点の全要件", text: serializeJson(input.context.requirements) });
    data.push({ name: "既存の決定", text: serializeJson(input.context.decisions) });
    data.push({ name: "了承除外", text: serializeJson(input.context.acceptedUnwritable) });
    data.push({ name: "関係する問いと答え", text: serializeJson(input.context.questionsAndAnswers) });
  }
  // 既存の事項の ID（ほかの 4 つの提示元に入らない行の ID。Issue #887）。**空でないときだけ**、参照用の
  // 文脈の後ろに**ID の並びだけ**を足す——空のときの要求は変更前と byte で同じである。規則の文は足さない。
  const existingIssueIds = input.shownIssueIds?.existing ?? [];
  if (existingIssueIds.length > 0) {
    data.push({ name: "既存の事項の ID", text: serializeJson(existingIssueIds) });
  }
  // 差分の要件 ID を渡されたときだけ、差分専用の schema（`enum` つき）と名前を使う（Issue #483）。
  // 渡されないとき（初回の洗い出し）の要求は、変更前と byte で同じである。
  // **前の答えとの関係の `answerId` の選択肢は、その往復の「関係する問いと答え」の答えの ID から組む**
  // （データは足さない。Issue #938）。渡されていないとき（初回・文脈なし）は `[null]` になる。
  const answerIds = input.context?.questionsAndAnswers.map((entry) => entry.answerId) ?? [];
  const targetIds = input.targetRequirementIds;
  const requireRelation = targetIds !== undefined;
  const request = buildStructuredRequest({
    rules: SURFACE_RULES,
    documents: input.documents,
    data,
    schemaName: targetIds === undefined ? SURFACE_SCHEMA_NAME : SURFACE_DIFF_SCHEMA_NAME,
    schema: targetIds === undefined ? SURFACE_SCHEMA : buildSurfaceDiffSchema(targetIds, answerIds),
    maxOutputTokens: input.gateway.maxOutputTokens("surface"),
  });
  // 使い回しの検査の試行（1 始まり）。形のやり直しと同じく 2 回まで（Issue #464）
  let attempt = 0;
  // 照合を渡されたときだけ、形の検査の `check` の中で対象の照合を掛ける（Issue #484）。検出した参照の
  // 誤りを、既存の形のやり直し（最大 2 試行）へ返すためである。**新しい呼び出しの枠は作らない。**
  // 掛けるかどうかは、**照合に要るものを渡したか**で決める——差分の洗い出しの道は点検の対象の集合
  // （`targetRequirementIds`）と、見分ける関数（`dropClaim`）か結果の口（`onTargetAttempt`）を渡す。
  // 初回の洗い出しの道は `checkListRequirementIds` を渡し、`list` の要件の ID を集合にする（Issue #1058）。
  // schema の `enum` だけを見る道（`targetRequirementIds` 単独）と、どれも渡さない道は掛けない
  // （要求も結果も変えない）。
  const diffTargetSet: ReadonlySet<string> | undefined =
    input.targetRequirementIds === undefined ? undefined : new Set(input.targetRequirementIds);
  const diffChecking =
    diffTargetSet !== undefined && (input.dropClaim !== undefined || input.onTargetAttempt !== undefined);
  const listChecking = !diffChecking && input.checkListRequirementIds === true;
  const targetRequirementSet: ReadonlySet<string> | undefined = diffChecking
    ? diffTargetSet
    : listChecking
      ? new Set(input.list.requirements.map((requirement) => requirement.id))
      : undefined;
  const targetChecking = targetRequirementSet !== undefined;
  const outOfScopeMessage = diffChecking
    ? SURFACE_DIFF_OUT_OF_SCOPE_MESSAGE
    : SURFACE_LIST_OUT_OF_SCOPE_MESSAGE;
  // 最後の `check` が、**純粋な対象の照合だけ**で断ったか（終端を `unmet` へ写すかの判定。Issue #484）
  let lastRejectionWasTarget = false;
  // 受理した試行の、保存用の写しと、受理のあとの制約の誤り（Issue #484）
  let acceptedValue: PlanSurface | undefined;
  let acceptedProblems: readonly Problem[] = [];
  const answer = await callStructuredChecked(input.gateway, {
    request,
    // adapter の形の誤り（構造化出力として読めない応答）は、1 回目だけ同じ要求を聞き直す（Issue #1048）。
    // 形のやり直しと同じ 2 回の枠を先着で使い、聞き直した走りでは段の試行の番号を 1 進める。
    retryMalformed: true,
    onMalformedRetry: () => {
      attempt += 1;
    },
    // 使い回し（`ambiguities[].id` が見せた ID と一致する）は、**応答全体**を断り、既存の形のやり直しに
    // 回す（2 回続けば `malformed`。Issue #464）。断った件は、試行ごとに `onIdReuse` で知らせる。
    check: (output: unknown): ShapeCheck<PlanSurface> => {
      attempt += 1;
      lastRejectionWasTarget = false;
      const result = checkSurfaceOutput(output, input.shownIssueIds, { requireRelation });
      if (!result.ok) {
        if (input.shownIssueIds !== undefined) {
          const reuse = surfaceIdReuseOf(output, input.shownIssueIds);
          if (reuse.distinctIds > 0) input.onIdReuse?.({ attempt, ...reuse });
        }
        // 形（事項 ID の使い回しを含む）で落ちた試行も、結果に 1 行残す（Issue #484）
        if (diffChecking) input.onTargetAttempt?.({ attempt, result: "shape", target: undefined });
        return result;
      }
      // 照合を渡さない道は、今までどおり形の検査だけを返す（要求も結果も変えない）
      if (!targetChecking || targetRequirementSet === undefined) return result;
      // 保存用の写しを、生の応答から**1 回だけ**正規化して作る（Issue #484）。対象の照合・正確な再申告の
      // 判定・記録は、この写しで行う。採用する写しを再び正規化しない。
      const normalized = normalizeSurfaceClaims(result.value);
      // 制約 ID の裏付けは、除外の前の**生の全申告**に掛ける（Issue #484・#434・#398）
      const constraintProblems = checkSurfaceConstraints(result.value, input.documents);
      // 対象の照合は、正規化した写しで行う（Issue #484・#434・#1058）。重複として除くのは差分の道だけである。
      const target = checkSurfaceTargets(
        normalized,
        targetRequirementSet,
        diffChecking ? input.dropClaim : undefined,
        outOfScopeMessage,
      );
      // 採用する写し（重複として除いた申告を落としたもの。除くものが無ければそのまま）
      const accepted = target.dropped.length === 0 ? normalized : { ...normalized, unwritable: target.keptUnwritable };
      // 制約の裏付けが不成立なら、対象の照合の結果にかかわらず、今の制約の誤りを優先して `unmet` で止める
      // （参照のやり直しへ回さない）。**この試行は受理として返し**、受理のあとの今の制約の停止に任せる。
      if (constraintProblems.length > 0) {
        acceptedValue = accepted;
        acceptedProblems = constraintProblems;
        if (diffChecking) input.onTargetAttempt?.({ attempt, result: "accepted", target });
        return { ok: true, value: accepted };
      }
      // 制約が成立し、**対象の照合だけが不成立**のときに限り、この試行の `check` を不成立にして、既存の
      // 形のやり直しへ返す（Issue #484・#1058）。誤りの文は `checkSurfaceTargets` の固定文のまま（値を入れない）。
      if (target.problems.length > 0) {
        lastRejectionWasTarget = true;
        if (diffChecking) input.onTargetAttempt?.({ attempt, result: "target", target });
        return { ok: false, problems: target.problems };
      }
      acceptedValue = accepted;
      acceptedProblems = [];
      if (diffChecking) input.onTargetAttempt?.({ attempt, result: "accepted", target });
      return { ok: true, value: accepted };
    },
    // 形に落ちた応答を、既存の口へそのまま渡す（Issue #957。口の有無で要求・回数・結果は変わらない）
    ...(input.onShapeRejected === undefined ? {} : { onShapeRejected: input.onShapeRejected }),
  });
  if (!answer.ok) {
    // **最後の試行の `check` が純粋な対象の照合で断られたときだけ**、終端を `unmet`・最後の試行の問題
    // （`requirement-id-unknown`）に写す（Issue #484）。形・事項 ID の使い回しで落ちたとき、adapter の
    // `malformed`、呼び出しを始めなかった終わり、通信などの失敗は、今の種類のまま返す（前の試行の対象の
    // 誤りで上書きしない）。adapter の `malformed` は problems が空なので、ここで写さない。
    if (
      targetChecking &&
      lastRejectionWasTarget &&
      answer.failure.kind === "malformed" &&
      answer.failure.problems.length > 0
    ) {
      return { ok: false, failure: { kind: "unmet", attempts: answer.failure.attempts, problems: answer.failure.problems } };
    }
    return answer;
  }
  // 照合を渡した道は、`check` の中で正規化・制約の裏付け・対象の照合まで済ませている（再び正規化しない）
  if (targetChecking) {
    const value = acceptedValue ?? answer.value;
    if (acceptedProblems.length > 0) {
      // 受理のあとの、今の制約の停止（Issue #484・#434）
      return { ok: false, failure: { kind: "unmet", attempts: attempt, problems: acceptedProblems } };
    }
    return { ok: true, value };
  }
  // 保存用に**1 回だけ**正規化する（Issue #398・#434）
  const normalized = normalizeSurfaceClaims(answer.value);
  // 形と、現文書への制約 ID の裏付けを、**生の値**で確かめる（除外で隠さない。Issue #434・#398）
  const problems = checkSurfaceConstraints(answer.value, input.documents);
  if (problems.length > 0) {
    return { ok: false, failure: { kind: "unmet", attempts: 1, problems } };
  }
  return { ok: true, value: normalized };
}
