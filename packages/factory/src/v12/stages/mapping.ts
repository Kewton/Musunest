// C2 要件の写像（08-architecture-v1.2.md §4 の C2・C2'・§6・§9 の手 3a・3b。Issue #593・#594・#627・#736）。
//
// 旗 `v12.ids` が on の走りだけ、T1 の要件ごとの部分（所属・確かめ方・分類）を書かせる。応答は要件ごとに
// `{requirementId, roles, verification, nature}` で、**要件 ID と行の ID を書かせ、コードが照らす**（方法論 03 の H2。写し・
// 出典・引用は無い。08 §6）。手 3b（#594）は要件 5 件ごとの束に分けたが、束が表全体の規則（どの要件にも所属しない行を残さない）
// を各束で満たそうとして全行を抱え込み、所属が膨らんで時間も束の数だけ足し算になったので、束だけを戻した（08 §9 の手 3 の戻す
// 条件。Issue #627）。初回の時間が出力量に比例したので、Issue #736 で束の規則から大域の文を外して初回の束を作り直した（下の「初回
// の束」）。
//
//   - データ：確定した仕様（要件の種類を外す）・要件の一覧（要件 ID・文・引用）・C1 の行（**名前は見せない**）・文書の名前と制約 ID
//   - C2'（`inspectMapping`）：構造の検査の対象（`checkCheckTargets`）・要件ごとにちょうど 1 件（欠落・重複・一覧に無い ID）・
//     所属の ID が行にある・今の T1' の (e)(g)。落ちれば共通の窓口の形のやり直しで 1 回（前回の応答と問題をデータで）。2 回続けば
//     `unmet`
//   - 初回の形のやり直し（Issue #660。方法論 03 の H3・H4）：初回の問題が**全部要件へ帰属できる**なら、落ちた要件だけを書き直させ
//     （前回の写像・書き直す要件・その問題をデータで足し、部分専用の規則で 1 回だけ呼ぶ。形の再試行として共通の口へ告げる）、
//     応答の要件 ID の集合が書き直す要件と厳密に一致すれば前回の応答の残りの要件（バイト列で同じ）と一覧の順に合併して、C2' を
//     **全部**掛ける。帰属できない問題（孤立行・要件 ID の重複・一覧に無い要件 ID・骨組み）が 1 つでもあれば、今までどおり共通の
//     窓口の形のやり直し（全体の作り直し）。部分に課すのは固定の入力とその部分の出力だけで真偽が決まる条件だけで、孤立行・網羅・
//     重複は合併後にコードが見る（#627 の教訓）
//   - 初回の束（Issue #736。方法論 03 の H5・H4）：要件が 6 件以上なら、初回を一覧の順に要件 5 件ごとの束に分け（T2 と同じ大きさと
//     同時数）、束ごとに 1 要求で同時に呼ぶ。束の要求は要件の一覧だけをその束の要件にし（C1 の行・文書・制約 ID・台帳の塊は全部）、
//     R-map-02 の大域の文（どの要件にも所属しない行を残さない）を束の文に置き換えた規則を使う（#627 で束が全行を抱え込んだ原因）。
//     束ごとに形のやり直しをしない。全部の束の raw を一覧の順に合併した候補に C2' を全部掛け、問題が全部要件へ帰属できれば落ちた
//     要件の和集合だけの書き直し（#660 と同じ 1 要求）、帰属できなければ（骨組み・一覧に無い ID・重複・孤立行・束のほかの要件）全要件の
//     作り直し（今の規則・前回の応答と問題をデータで 1 要求）。どちらも形のやり直しは初回全体で 1 回のまま。要件が 1〜5 件なら要求は
//     1 つで、今とバイト列で同じ
//   - C3 の拒否のあとの 2 回目（呼ぶ側が `previous` を渡す。Issue #661。方法論 03 の H3・H4）：書き直す要件は C3 が拒否した要件
//     ID の集合（拒否の種類に依らず全部。一覧の順）。前回の写像・拒否・印に書き直す要件を足したデータと部分専用の規則で**1 回だけ**
//     呼び、応答の要件 ID の集合が書き直す要件と厳密に一致すれば前回の写像の残りの要件（バイト列で同じ）と一覧の順に合併して、C2'
//     を**全部**掛ける。どこかで落ちても形の再試行は無い（08 §4.1）——`unmet`（`attempts` 1）を返し、呼ぶ側は初回の表と初回の
//     拒否の組のまま持ち越す
//
// 構造の検査の対象の欄（Issue #594。方法論 03 の F4・H1・H2）：コードが対象の実在・種類・view-shows の対を照らし、対象の行を所属に
// 足す（basis dependency・reason に検査の種類）。
//
// 検査の種類ごとの欄（Issue #682。方法論 03 の H3）：表の契約は「checks は検査の種類の集合」（表の検査が種類の重なりを断る）だが、
// 並びの schema は重なりを許し、初回の形の落ちの多くが重なりだった。`verification.checks` を検査の種類ごとの欄（全部 required）を
// 持つ写像（structural 以外は null）にする。復号は欄を種類の固定の順（`STRUCTURAL_ASSERTIONS`）で `[{check, targetId, sourceId}]` に
// 写してから、今の照合と表の検査（重なり・checks 無し・孤立行・制約 ID）を全部そのまま掛ける。
//
// 対象の並び（Issue #724。方法論 03 の H2）：1 種類 1 対象では、同じ種類の検査を 2 つ以上の行に掛けて確かめる要件を書けず、
// fixed-test に寄せると試験 0 本・操作が未検証になる要件があった。各欄を null か対象の写像の並び（1 件以上。view-shows の要素だけ
// `{targetId, sourceId}`）にし、復号は種類の固定の順・種類の中は応答の順に写す（`checks` は `targets` と同じ順・同じ数で、同じ種類が
// 複数回並んでよい）。空の並びは形の固定文で断る（schema の minItems に頼らない）。表の検査の重なりは「同じ組が 2 回」の意味になる
// （`checkMappedTable`。組は種類＋targetId、view-shows は種類＋targetId＋sourceId）。
//
// 整える手（Issue #723・#975。方法論 03 の H1・04 §1）：応答から組んで検査の対象の行を所属に足し、一覧の順に並べた表に、C2' の**前**に
// コードの決まった手順を当てる（`normalizeMappedTable`。初回・落ちた要件だけの書き直しの合併・全要件の作り直し・C3 の拒否のあとの
// 2 回目の合併の全部が `inspectMappingSourced` を通るので同じ関数が当たる）。束に分けた初回だけ、合併の前に束の外の応答を捨てる
// N-map-04（`dropOutsideBundleResponses`）を先に当て、表には N-map-05 → 今の N-map-01〜03 → N-map-06 の順に 1 回だけ当てる。手は
// 表の行（kind・type・refEntity・hasWhen）・basis・台帳の記述子だけで決まり、規則の文と LLM の要求は変えない。C2' は整えた表に
// 今のまま掛け、表の SHA も整えた表で取る。前回の写像（C2 の 2 回目の要求のデータ）は整える前の raw のまま（整えた差分を LLM に
// 見せない）。整えた中身は結果の `normalized` で返し、診断の table-rounds にだけ残す。
//
// 台帳の未対応の観測（Issue #725。方法論 03 の H3・H2）：unresolved の根拠は文書の制約 ID だけで、文書には「工場が観測できない」を
// 指す ID が無く、台帳が未対応とする観測でしか確かめられない要件は根拠を挙げられずに fixed-test へ寄っていた。台帳を受けた C2
// だけ、文書の塊の直後に未対応の観測の一覧（ID と文）を渡し、R-map-03 の unresolved の文（構造の文の中の誘導を含む）の根拠にその
// 一覧を足し、C2' は constraintIds の各要素を文書の制約 ID か未対応の観測の ID で受ける。1 件以上・空の理由・文書に無い ID の
// 固定文と、根拠を挙げられない要件を unresolved にしない規律は同じ。台帳を受けない C2 は今のまま。
//
// 参照の照合の数（`ReferenceCounts`）：照らした参照＝応答の要件 ID・所属の ID・検査の対象の ID の全部、知らない ID＝一覧に無い
// 要件 ID・行に無い所属や対象の ID、重複＝同じ要件 2 件・同じ要件の中の同じ行、別の束の ID＝要件 ID の欄に行の ID の形・所属や
// 対象の欄に一覧の要件 ID。
import type { ConfirmedPlan } from "@musunest/appspec-schema";
import type { CallGateway } from "../../call.js";
import type { LlmStructuredRequest } from "../../llm.js";
import { REQUIREMENT_NATURES, STRUCTURAL_ASSERTIONS } from "../../fixed-test.js";
import { ROLE_OWNERSHIP_BASES, type RequirementList } from "../../pipeline.js";
import {
  buildStructuredRequest,
  callStructuredChecked,
  constraintIdsIn,
  isRecord,
  PREVIOUS_RESPONSE_DATA_NAME,
  ruleTexts,
  serializeJson,
  SHAPE_PROBLEMS_DATA_NAME,
  shapeRejectedCandidate,
  STEP_ATTEMPTS,
  withReference,
  type Problem,
  type PromptData,
  type PromptDocument,
  type RejectedCandidate,
  type RuleDefinition,
  type ShapeCheck,
  type StageFailure,
} from "../../stages/prompt.js";
import {
  NAME_TABLE_VERIFICATION_KINDS,
  checkCheckTargets,
  checkMappedTableSourced,
  nameTableSha256,
  ownersByRowId,
  ownershipAllowedByVerification,
  ownershipWithCheckTargets,
  ownershipWithValidationTargets,
  validationExpressionTargetsValid,
  shapeOfMappingEntry,
  type MappingEntry,
  type NameTable,
  type NameTableCheckTarget,
  type NameTableOwnership,
  type NameTableRoleOwnership,
  type NameTableRow,
  type NameTableVerification,
} from "../../v11a/names.js";
import { planWithoutRequirementKinds, type SemanticRejection } from "../../v11a/stages/name-table.js";
import type { JudgeAdviceMarkEntry } from "../../v11a/stages/judge-advice.js";
import { deriveAcceptedParts, type AcceptedPartBasis, type AcceptedParts } from "../accepted-parts.js";
import { ReferenceTally, idKindOf, type ReferenceCounts } from "../ids.js";
import type { UpstreamLedgerView } from "../ledger.js";
import { V12_T2_BUNDLE } from "../limits.js";
import {
  c2StopDiagnostic,
  reportStopDiagnostic,
  type C2Phase,
  type C2ProblemClass,
  type StopDiagnostic,
  type StopDiagnosticPosition,
} from "../stop-diagnostics.js";
import { bundleRequirementIds } from "../test-cases.js";

/** C2 の JSON Schema の名前 */
export const MAPPING_SCHEMA_NAME = "mapping";

/** C2 の中身の回数（C3 の拒否で 1 回だけ、拒否された要件を書き直す。回すのは呼ぶ側。Issue #661） */
export const MAPPING_ROUNDS = 2;

/** データの塊の名前 */
export const MAPPING_DATA_NAMES = {
  plan: "確定した仕様",
  list: "要件の一覧",
  rows: "表の行",
  documents: "文書",
  response: "前回の写像",
  rejections: "表の点検の拒否",
  advice: "助言の印",
} as const;

/** 台帳を受けた C2 だけが足すデータの塊の名前（文書の塊の直後。Issue #725） */
export const MAPPING_LEDGER_DATA_NAMES = {
  unsupported: "台帳の未対応の観測",
} as const;

/**
 * 了承して除いた部分を持つ計画だけが足すデータの塊の名前（0 件の計画では塊を足さない。Issue #841）。中身は
 * 了承して除いた部分の要件 ID・部分 ID・部分の文・その要件の部分が全部了承済みかどうかである
 */
export const MAPPING_ACCEPTED_DATA_NAMES = {
  accepted: "計画で了承して除いた部分",
} as const;

/**
 * 落ちた要件だけの書き直しの要求で足すデータの塊の名前（Issue #660。前回の写像は `MAPPING_DATA_NAMES.response`）。C3 の拒否のあとの
 * 2 回目は「書き直す要件」だけを足す（問題は拒否の塊。Issue #661）
 */
export const MAPPING_REWRITE_DATA_NAMES = {
  requirements: "書き直す要件",
  problems: "書き直す要件の問題",
} as const;

/** 書き直しの応答の照合の固定文（Issue #660。C3 の拒否のあとの 2 回目も同じ文。Issue #661。要件 ID の値は文に入れない） */
export const MAPPING_REWRITE_MESSAGES = {
  missing: "書き直す要件の 1 件が無い",
  extra: "書き直す要件のほかの要件を書いた",
  duplicate: "書き直す要件を 2 件書いた",
} as const;

/** C2 の固定文（構造の検査の対象の欄の形。要件の欠落・重複・一覧に無い ID は表の検査 `checkMappedTable` の文） */
export const MAPPING_MESSAGES = {
  checksShape: `checks は検査の種類（${STRUCTURAL_ASSERTIONS.join("・")}）ごとの欄を全部持つ写像か null で、各欄は null か対象の写像の並び（各対象の targetId は空でない文字列。view-shows の対象だけ sourceId も空でない文字列で持ち、ほかの欄の対象は sourceId を持たない）であること`,
  /** 欄が空の並び（Issue #724。使わない種類の欄は null） */
  checksEmpty: "checks の欄は null か 1 件以上の対象の並びであること（使わない種類の欄は null にする）",
} as const;

/** 構造の検査の書き方（R-map-03 と台帳の文の頭で同じ文。unresolved への誘導の文だけ台帳の版で差し替える。Issue #725） */
const structuralRuleText = (unresolvedGuide: string): string =>
  `構造で確かめるなら kind を structural にし、reason に理由を書く。checks は検査の種類ごとの欄で、各欄は検査の対象の並びである。使う種類の欄に、targetId で検査が見る行の ID（field-type は項目、action-kind・action-unconditioned・write-anonymous は操作、view-shows は画面、aggregate-no-period は計算）を書いた対象を並べ、view-shows の対象は sourceId に画面と同じ entity の項目か計算の行の ID（entity を持たない画面は entity を持たない計算の ID）も書き、使わない種類の欄は空の並びにせず null にする。同じ種類の検査を 2 つ以上の行に掛けて確かめる要件は、その種類の欄に行ごとに 1 件ずつ並べる。同じ組（view-shows は画面と表示元の組、ほかは行）を 2 回書かない。structural は、検査の種類のうち 1 つ以上で確かめられる要件だけである。確かめ方の種類を選ぶ既存の条件（default-value など、専用の種類を指定する文）は今までどおり先に当てる。そのうえで structural にしようとした要件に当たる種類が 1 つも無いなら（行が在ることだけを求める要件など）structural にせず、固定した試験で確かめられるなら fixed-test、${unresolvedGuide}欄が全部 null の structural は表の検査で断られる。検査の対象の行はコードが所属に足す。`;

/** 構造の文の中の unresolved への誘導（台帳を受けない版） */
const STRUCTURAL_RULE_TEXT = structuralRuleText("宣言で書けず根拠となる文書の制約 ID を一覧から 1 件以上挙げられるなら unresolved にする。");

/** 構造の文の中の unresolved への誘導（台帳を受けた版。未解決の文と同じ条件。Issue #725） */
const STRUCTURAL_LEDGER_RULE_TEXT = structuralRuleText(
  "宣言で書けないか台帳が未対応とする観測でしか確かめられず、根拠の ID を文書の制約 ID の一覧か台帳の未対応の観測の一覧から 1 件以上挙げられるなら unresolved にする。",
);

/** 書けない要件の書き方（R-map-03 と台帳の文の頭で同じ文。制約 ID の 1 件以上は Issue #682） */
const UNRESOLVED_RULE_TEXT =
  "宣言で書けない要件は kind を unresolved にし、reason に理由、constraintIds に書けない根拠となる文書の制約 ID を 1 件以上（文書の制約 ID の一覧にあるものだけ）書く。根拠となる制約 ID を一覧から挙げられない要件は unresolved にしない。";

/**
 * 書けない要件の書き方（台帳を受けた版。根拠に台帳の未対応の観測の ID を足す。根拠を一覧から挙げられない要件は unresolved に
 * しない規律は同じ。Issue #725）
 */
const UNRESOLVED_LEDGER_RULE_TEXT =
  "宣言で書けない、または台帳が未対応とする観測でしか確かめられない要件は kind を unresolved にし、reason に理由を書き、constraintIds に根拠の ID を 1 件以上（文書の制約 ID の一覧か台帳の未対応の観測の一覧にあるものだけ）書く。根拠を一覧から挙げられない要件は unresolved にしない。";

/**
 * 了承して除いた部分を持つ計画だけが使う、範囲の外の文（Issue #841）。混在の要件は契約の 3 つ目、全部が了承済みで
 * 残りが無い要件は 4 つ目のとおりにする。一律に「unresolved にしない」とは書かない
 */
const ACCEPTED_SCOPE_SENTENCES =
  "了承済みの部分と了承していない部分を両方持つ要件は、了承済みの部分を確かめる範囲の外にし、了承済みの部分の ID だけを根拠に unresolved にせず、残りの部分を通常の確かめ方（固定した試験・構造の検査など）で書く。部分が全部了承済みで書ける残りが無い要件だけ、自分の了承済みの部分 ID を根拠に unresolved にできる。";

/** 構造から unresolved へ誘導する文（了承して除いた部分を持つ計画。台帳を受けない版。Issue #841） */
const STRUCTURAL_RULE_TEXT_ACCEPTED = structuralRuleText(
  `宣言で書けず、根拠となる文書の制約 ID か、その要件の部分が全部了承済みならその部分 ID（計画で了承して除いた部分の ID に限る）を一覧から 1 件以上挙げられるなら unresolved にする。${ACCEPTED_SCOPE_SENTENCES}`,
);

/** 構造から unresolved へ誘導する文（了承して除いた部分を持つ計画。台帳を受けた版。Issue #841） */
const STRUCTURAL_LEDGER_RULE_TEXT_ACCEPTED = structuralRuleText(
  `宣言で書けないか台帳が未対応とする観測でしか確かめられず、根拠の ID を文書の制約 ID の一覧か台帳の未対応の観測の一覧、またはその要件の部分が全部了承済みならその部分 ID（計画で了承して除いた部分の ID に限る）から 1 件以上挙げられるなら unresolved にする。${ACCEPTED_SCOPE_SENTENCES}`,
);

/** 書けない要件の書き方（了承して除いた部分を持つ計画。台帳を受けない版。Issue #841） */
const UNRESOLVED_RULE_TEXT_ACCEPTED = `宣言で書けない要件は kind を unresolved にし、reason に理由、constraintIds に書けない根拠となる ID を 1 件以上（文書の制約 ID の一覧にあるもの、またはその要件の部分が全部了承済みならその要件の了承済みの部分 ID）書く。${ACCEPTED_SCOPE_SENTENCES}`;

/** 書けない要件の書き方（了承して除いた部分を持つ計画。台帳を受けた版。Issue #841） */
const UNRESOLVED_LEDGER_RULE_TEXT_ACCEPTED = `宣言で書けない、または台帳が未対応とする観測でしか確かめられない要件は kind を unresolved にし、reason に理由を書き、constraintIds に根拠の ID を 1 件以上（文書の制約 ID の一覧、台帳の未対応の観測の一覧、またはその要件の部分が全部了承済みならその要件の了承済みの部分 ID）書く。${ACCEPTED_SCOPE_SENTENCES}`;

/** R-map-03 の末尾（default-value と使わない欄の文。受け取る計画によらず同じ） */
const R_MAP_03_TAIL =
  "要件の決まりが選択肢の項目の既定値だけなら kind を default-value にし、value にそのキー（その項目の options のキー）を書き、その項目だけを所属させる。使わない欄は null か空の並びにする。";

/** C2 の規則の定義（ID は `R-map-nn`） */
export const MAPPING_RULE_DEFINITIONS: readonly RuleDefinition[] = [
  {
    id: "R-map-01",
    text: "要件の一覧の要件ごとに 1 件ずつ、requirementId に一覧の要件 ID をそのまま書く。一覧に無い要件 ID を書かない。同じ要件を 2 件書かない。",
    why: "要件を ID で指させ、欠落・重複・一覧に無い ID をコードが照らす（方法論 03 の H2。07 の D10 の写しを廃止する。08 §6）。一覧は全要件を 1 回で渡す（束に切ると各束が表全体の所属の規則を抱えて所属が膨らんだ。08 §9 の手 3 の戻す条件）",
    since: "Issue #593（束ごとの一覧は Issue #594 で足し、Issue #627 で 1 回の写像に戻した）",
  },
  {
    id: "R-map-02",
    text: "roles は、その要件が使う行の所属である。id には表の行の ID をそのまま書く。要件の文が名指しする対象は basis を stated にし reason を null にする。要件の文は名指ししないが実現に要る対象は basis を dependency にし、reason に要る理由を 1 文で書く。項目・計算・操作・画面の所属 entity はコードが足すので書かなくてよい。同じ要件の中で同じ行を 2 回書かない。どの要件にも所属しない行を残さない。",
    why: "所属の根拠を持たせ、共有と entity の所属はコードが導く（T1 の R-nt-07。D9）。行の ID はコードが照らす",
    since: "Issue #593",
  },
  {
    id: "R-map-03",
    text: `verification は要件の確かめ方である。固定した試験で確かめるなら kind を fixed-test にする。${STRUCTURAL_RULE_TEXT}${UNRESOLVED_RULE_TEXT}${R_MAP_03_TAIL}`,
    why: "確かめ方を所属と組で固定し、書けない要件は理由と制約 ID つきで持ち越す（T1 の R-nt-08）。構造の検査の対象は規則の文で所属を求めず、応答の欄で行の ID を書かせて対と所属をコードが導く（方法論 03 の F4・H1・H2）",
    since:
      "Issue #593（構造の検査の対象の欄は Issue #594。検査の種類ごとの欄・同じ種類の検査を 2 つ以上の行に掛ける要件の fixed-test への選び方・未解決の制約 ID の 1 件以上は Issue #682。当たる種類が無い要件を structural にせず fixed-test か unresolved にする選び方は Issue #690。#682 は形の落ち率を理由に 1 種類 1 件とした。fixed-test にすると試験 0 本・操作が未検証になる要件があり（U1 の 30 本の分析）、Issue #724 で契約を対象の並びに広げ、同じ種類の検査を 2 つ以上の行に掛ける要件の fixed-test への選び方を外した）",
  },
  {
    id: "R-map-04",
    text: "nature は要件ごとの種類である。要件の文から分類する：値や振る舞いを縛る決まりを含むなら ruled、そのものが在ればよいなら existence-only にする。前回の写像・表の点検の拒否・助言の印が渡されたときは、拒否が指す要件を直した写像を返す。助言の印は参考であり、印だけを理由に所属を消さない。",
    why: "T2 の独立の分類と照らす元を要件の文だけから作らせ、2 回目に前回の写像と拒否を使わせる（T1 の R-nt-09・R-nt-10）",
    since: "Issue #593",
  },
];

/**
 * 性質の台帳の文を差し込む規則（R-map-03。T1 の R-nt-08 と同じ作法）。台帳を受けた版は、unresolved の根拠に台帳の未対応の観測の
 * ID を足した文にする（構造の文の中の誘導も同じ条件。Issue #725）
 */
const MAPPING_LEDGER_RULE_HEAD = `verification は要件の確かめ方である。固定した試験で確かめるなら kind を fixed-test にする。${STRUCTURAL_LEDGER_RULE_TEXT}${UNRESOLVED_LEDGER_RULE_TEXT}`;
const MAPPING_LEDGER_RULE_TAIL = "使わない欄は null か空の並びにする。";

/** 了承して除いた部分を持つ計画の R-map-03 の頭（台帳を受けない版。Issue #841） */
const MAPPING_ACCEPTED_RULE_HEAD = `verification は要件の確かめ方である。固定した試験で確かめるなら kind を fixed-test にする。${STRUCTURAL_RULE_TEXT_ACCEPTED}${UNRESOLVED_RULE_TEXT_ACCEPTED}`;

/** 了承して除いた部分を持つ計画の R-map-03 の頭（台帳を受けた版。Issue #841） */
const MAPPING_ACCEPTED_LEDGER_RULE_HEAD = `verification は要件の確かめ方である。固定した試験で確かめるなら kind を fixed-test にする。${STRUCTURAL_LEDGER_RULE_TEXT_ACCEPTED}${UNRESOLVED_LEDGER_RULE_TEXT_ACCEPTED}`;

/** 台帳を受けた版の R-map-03 の since（ID・why は同じ。Issue #725） */
const MAPPING_LEDGER_RULE_SINCE_TAIL =
  "。#682 は空の並び 34/129 件を理由に 1 件以上とした。根拠を文書に縛る理由（怠慢の持ち越しを塞ぐ）は保ち、台帳の未対応を根拠に足した（Issue #725）";

/** 了承して除いた部分を持つ計画の R-map-03 の since（Issue #841） */
const MAPPING_ACCEPTED_RULE_SINCE_TAIL =
  "。了承して除いた部分を根拠にできる条件（部分が全部了承済みの要件だけ。混在の要件は残りを通常の確かめ方で書く）を Issue #841 で足した";

/**
 * C2 の規則の定義（旗 `v12.ledger` が on なら R-map-03 を台帳の文で組み直す）。`accepted` が真（計画が了承して除いた
 * 部分を 1 件以上持つ）なら、R-map-03 の根拠の集合を了承済みの部分 ID まで広げ、範囲の外の文を条件で分けて置く
 * （Issue #841）。偽なら今の文とバイト列で同じ
 */
export function mappingRuleDefinitionsOf(ledger?: UpstreamLedgerView, accepted = false): readonly RuleDefinition[] {
  if (accepted) {
    return MAPPING_RULE_DEFINITIONS.map((definition) =>
      definition.id === "R-map-03"
        ? {
            ...definition,
            text:
              ledger === undefined
                ? `${MAPPING_ACCEPTED_RULE_HEAD}${R_MAP_03_TAIL}`
                : `${MAPPING_ACCEPTED_LEDGER_RULE_HEAD}${(ledger.t1IdsRuleTexts ?? ledger.t1RuleTexts).join("")}${MAPPING_LEDGER_RULE_TAIL}`,
            since: `${definition.since}${ledger === undefined ? "" : MAPPING_LEDGER_RULE_SINCE_TAIL}${MAPPING_ACCEPTED_RULE_SINCE_TAIL}`,
          }
        : definition,
    );
  }
  if (ledger === undefined) return MAPPING_RULE_DEFINITIONS;
  return MAPPING_RULE_DEFINITIONS.map((definition) =>
    definition.id === "R-map-03"
      ? {
          ...definition,
          // 旗 ids の見方だけが `t1IdsRuleTexts` を持ち、C2 の R-map-03 をそこから組む（T1 は `t1RuleTexts` のまま。Issue #806）
          text: `${MAPPING_LEDGER_RULE_HEAD}${(ledger.t1IdsRuleTexts ?? ledger.t1RuleTexts).join("")}${MAPPING_LEDGER_RULE_TAIL}`,
          since: `${definition.since}${MAPPING_LEDGER_RULE_SINCE_TAIL}`,
        }
      : definition,
  );
}

/**
 * 書き直しの要求の規則（Issue #660。方法論 03 の H3）。**部分の要求だけ**に使う：全件を求める文（R-map-01 の「要件の一覧の
 * 要件ごとに 1 件」）を書き直す要件ごとに 1 件の文に、全行の所属を求める文（R-map-02 の「どの要件にも所属しない行を残さない」）
 * を「所属しない行の条件は合併した表でコードが見る」文に差し替える。ほかの規則の文は同じ。初回と全体の作り直しの要求は今の規則。
 * C3 の拒否のあとの 2 回目も同じ規則（拒否が指す要件を直す文は R-map-04 のまま。Issue #661）
 */
const MAPPING_REWRITE_RULE_DEFINITIONS: Readonly<Record<"R-map-01" | "R-map-02", RuleDefinition>> = {
  "R-map-01": {
    id: "R-map-01r",
    text: "書き直す要件ごとに 1 件ずつ、requirementId にその要件 ID をそのまま書く。書き直す要件のほかの要件を書かない。同じ要件を 2 件書かない。前回の写像のその要件の 1 件を、その要件に帰属した問題を直して書き直す。",
    why: "落ちた要件だけを書き直させ、落ちなかった要件をバイト列で保つ（方法論 03 の H3・H4。書き直す単位を要件にする）。部分に全件を求めると、部分の出力だけで真偽が決まらない条件を部分に課すことになる（#627 の教訓）",
    since: "Issue #660",
  },
  "R-map-02": {
    id: "R-map-02r",
    text: "roles は、その要件が使う行の所属である。id には表の行の ID をそのまま書く。要件の文が名指しする対象は basis を stated にし reason を null にする。要件の文は名指ししないが実現に要る対象は basis を dependency にし、reason に要る理由を 1 文で書く。項目・計算・操作・画面の所属 entity はコードが足すので書かなくてよい。同じ要件の中で同じ行を 2 回書かない。どの要件にも所属しない行の条件は、合併した表でコードが見る。",
    why: "所属の根拠を持たせる文は R-map-02 と同じ。全行の所属は他の要件の出力がなければ真偽が決まらないので部分の規則に書かず、合併後に C2' が見る（#627 の教訓・検討 §4 の R2。孤立行をコードで割り当てない）",
    since: "Issue #660",
  },
};

/** 書き直しの要求の規則の定義（`mappingRuleDefinitionsOf` の R-map-01・R-map-02 だけを部分の文に差し替える。Issue #660） */
export function mappingRewriteRuleDefinitionsOf(ledger?: UpstreamLedgerView, accepted = false): readonly RuleDefinition[] {
  return mappingRuleDefinitionsOf(ledger, accepted).map((definition) =>
    definition.id === "R-map-01" || definition.id === "R-map-02" ? MAPPING_REWRITE_RULE_DEFINITIONS[definition.id] : definition,
  );
}

/** R-map-02 の大域の文（初回の束の規則では束の文に置き換える。Issue #736） */
export const MAPPING_GLOBAL_ROLE_SENTENCE = "どの要件にも所属しない行を残さない。";

/** 初回の束の規則で、R-map-02 の大域の文の代わりに置く文（Issue #736） */
export const MAPPING_BUNDLE_ROLE_SENTENCE =
  "この束の要件に必要な行だけを所属させる。ほかの要件の行を代わりに所属させない。どの要件にも所属しない行が残るかはコードが合併後に見る。";

/**
 * 初回の束の要求の規則（Issue #736。方法論 03 の H5・H4）。**束が 2 つ以上の初回の束の要求だけ**に使う：R-map-02 の大域の文を
 * 束の文に置き換える（足すのではなく置き換える）。必要性・stated と dependency・根拠・重複の文は R-map-02 と同じ。ほかの規則の文も
 * 同じ（要件の一覧はその束の要件だけなので、R-map-01 の「一覧の要件ごとに 1 件」は束の要件ごとに 1 件になる）
 */
const MAPPING_BUNDLE_RULE_DEFINITION: RuleDefinition = {
  id: "R-map-02b",
  text: `roles は、その要件が使う行の所属である。id には表の行の ID をそのまま書く。要件の文が名指しする対象は basis を stated にし reason を null にする。要件の文は名指ししないが実現に要る対象は basis を dependency にし、reason に要る理由を 1 文で書く。項目・計算・操作・画面の所属 entity はコードが足すので書かなくてよい。同じ要件の中で同じ行を 2 回書かない。${MAPPING_BUNDLE_ROLE_SENTENCE}`,
  why: "所属の根拠を持たせる文は R-map-02 と同じ。全行の所属はほかの束の出力がなければ真偽が決まらないので束の規則に書かず、合併した表に C2' が見る（#627 で束が全行を抱え込み所属が膨らんだ原因。#660 の部分の規則と同じ形。孤立行をコードで割り当てない）",
  since:
    "Issue #736（要件が 6 件以上で初回を要件 5 件ごとの束に分けた走りの、初回の束の要求だけに使う。要件 1〜5 件の要求・全体の作り直し・落ちた要件だけの書き直し・C3 の拒否のあとの 2 回目は今の規則）",
};

/** 初回の束の要求の規則の定義（`mappingRuleDefinitionsOf` の R-map-02 だけを束の文に差し替える。台帳の版も同じ。Issue #736） */
export function mappingBundleRuleDefinitionsOf(ledger?: UpstreamLedgerView, accepted = false): readonly RuleDefinition[] {
  return mappingRuleDefinitionsOf(ledger, accepted).map((definition) => (definition.id === "R-map-02" ? MAPPING_BUNDLE_RULE_DEFINITION : definition));
}

/** 初回の束の合併の固定文（Issue #736。要件 ID の値は文に入れない） */
export const MAPPING_BUNDLE_MESSAGES = {
  /** 束の応答が、ほかの束の要件を書いた（合併した候補の位置。帰属しない） */
  outside: "束の要件のほかの要件を書いた",
} as const;

/** 初回の束（一覧の順に `V12_T2_BUNDLE.size` 件ごと。要件が 1〜5 件なら束 1 つ。Issue #736） */
export function mappingBundlesOf(list: RequirementList): readonly (readonly string[])[] {
  return bundleRequirementIds(
    list.requirements.map((requirement) => requirement.id),
    V12_T2_BUNDLE.size,
  );
}

/**
 * 検査の種類ごとの欄の schema（Issue #682・#724）。欄は null か対象の写像の並び（view-shows の要素だけ `{targetId, sourceId}`）。
 * nullable は type に array と null の並びで表す（strict の走査は全節に type を求めるので anyOf を使わない）。空の並びは schema の
 * minItems に頼らず、復号の形の検査で断る
 */
function checkFieldSchemaOf(check: (typeof STRUCTURAL_ASSERTIONS)[number]): Record<string, unknown> {
  const paired = check === "view-shows";
  return {
    type: ["array", "null"],
    items: {
      type: "object",
      additionalProperties: false,
      required: paired ? ["targetId", "sourceId"] : ["targetId"],
      properties: {
        targetId: { type: "string", description: "検査が見る行の ID" },
        ...(paired ? { sourceId: { type: "string", description: "画面と組にする行の ID（画面と同じ entity の項目か計算）" } } : {}),
      },
    },
  };
}

/** 確かめ方の checks の schema：検査の種類ごとの欄（全部 required・固定の順）を持つ写像か null（Issue #682） */
const CHECK_FIELDS_SCHEMA: Record<string, unknown> = {
  type: ["object", "null"],
  additionalProperties: false,
  required: [...STRUCTURAL_ASSERTIONS],
  properties: Object.fromEntries(STRUCTURAL_ASSERTIONS.map((check) => [check, checkFieldSchemaOf(check)])),
};

/**
 * 旧の checks の schema（検査ごとの対象の写像の並び。Issue #594）。**段の要求には使わない。** 識別子 `v1.2` の封筒（旗 ids off の
 * v1.2 の走りが送る封筒）のバイト列を保つためだけに残す（Issue #682 で段の要求は検査の種類ごとの欄に替えた。旧の枝は封筒の
 * C2 の枝としてだけ残り、ids on の走りは識別子 `v1.2-ids` の封筒で新しい枝を送る）
 */
const LEGACY_CHECKS_SCHEMA: Record<string, unknown> = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["check", "targetId", "sourceId"],
    properties: {
      check: { type: "string", enum: [...STRUCTURAL_ASSERTIONS] },
      targetId: { type: "string", description: "検査が見る行の ID" },
      sourceId: { type: ["string", "null"], description: "view-shows の組の行の ID（ほかの検査は null）" },
    },
  },
};

/** C2 の JSON Schema（静的。確かめ方の kind の enum は台帳の種類の並び。strict の規則に合わせる） */
export function mappingSchemaOf(ledger?: UpstreamLedgerView): Record<string, unknown> {
  return mappingSchemaWith(CHECK_FIELDS_SCHEMA, ledger);
}

/**
 * 旧の C2 の JSON Schema（checks が並びの形。Issue #594 の形）。**段の要求には使わない**——識別子 `v1.2` の封筒の C2 の枝を
 * Issue #682 の前とバイト列で同じに保つためだけに使う（`LEGACY_CHECKS_SCHEMA`）
 */
export function legacyMappingSchemaOf(ledger?: UpstreamLedgerView): Record<string, unknown> {
  return mappingSchemaWith(LEGACY_CHECKS_SCHEMA, ledger);
}

function mappingSchemaWith(checks: Record<string, unknown>, ledger?: UpstreamLedgerView): Record<string, unknown> {
  // 検査の式（validation-expression）の行がある台帳だけ、確かめ方に targets（行 ID の並びか null）を足す（Issue #800）。
  // 無い台帳（ids off の封筒の旧の枝）の schema は変えない
  const withTargets = ledger !== undefined && [...ledger.rowByVerificationKind.values()].some((entry) => entry.t1?.targets === true);
  return {
    type: "object",
    additionalProperties: false,
    required: ["requirements"],
    properties: {
      requirements: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["requirementId", "roles", "verification", "nature"],
          properties: {
            requirementId: { type: "string", description: "要件の一覧の要件 ID" },
            roles: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "basis", "reason"],
                properties: {
                  id: { type: "string", description: "表の行の ID" },
                  basis: { type: "string", enum: [...ROLE_OWNERSHIP_BASES] },
                  reason: { type: ["string", "null"] },
                },
              },
            },
            verification: {
              type: "object",
              additionalProperties: false,
              required: withTargets ? ["kind", "value", "targets", "reason", "checks", "constraintIds"] : ["kind", "value", "reason", "checks", "constraintIds"],
              properties: {
                kind: { type: "string", enum: [...(ledger?.verificationKinds ?? NAME_TABLE_VERIFICATION_KINDS)] },
                value: { type: ["string", "null"], description: "確かめ方の値（選択肢のキー。ほかの種類は null）" },
                ...(withTargets
                  ? {
                      targets: {
                        type: ["array", "null"],
                        items: { type: "string" },
                        description: "検査の式（validation-expression）が縛る項目の行の ID（同じ entity の項目。ほかの種類は null）",
                      },
                    }
                  : {}),
                reason: { type: ["string", "null"] },
                checks,
                constraintIds: { type: "array", items: { type: "string" } },
              },
            },
            nature: { type: "string", enum: [...REQUIREMENT_NATURES] },
          },
        },
      },
    },
  };
}

/** C3 の拒否のあとの 2 回目の材料（書き直す要件は `rejections` の要件 ID の集合。Issue #661） */
export interface MappingPrevious {
  /** 前回の写像（採用した表の応答。合併の元） */
  readonly response: unknown;
  readonly rejections: readonly SemanticRejection[];
  readonly advice: readonly JudgeAdviceMarkEntry[];
}

/** C2 が受け取るもの */
export interface MappingInput {
  readonly plan: ConfirmedPlan;
  readonly list: RequirementList;
  readonly documents: readonly PromptDocument[];
  readonly gateway: CallGateway;
  /** C1 が組んだ行（出典は null） */
  readonly rows: readonly NameTableRow[];
  readonly previous?: MappingPrevious;
  readonly ledger?: UpstreamLedgerView;
  /**
   * 計画で了承して除いた部分（省けば `plan` から導く。0 件なら要求・規則・C2' は今のまま。Issue #841）
   */
  readonly acceptedParts?: AcceptedParts;
  readonly onRejected?: (candidate: MappingRejectedCandidate) => void;
  /**
   * 所属不備の診断を受け取る任意の口（Issue #898）。C2' の検査が問題を返した局面ごとに 1 件を渡す。**省けば
   * 何もしない。** 口の有無・例外で、要求・試行・予算・書き直し・合併・採用する表・失敗の選択は変わらない
   * （`reportStopDiagnostic`）。記録は本文を含まず、処理対象への参照も持たない。
   */
  readonly onStopDiagnostic?: (record: StopDiagnostic) => void;
  /**
   * C2' の検査（試験の口。既定は `inspectMappingSourced`）。初回の応答と、書き直しを合併した写像に**同じ検査**を掛けることを、偽物の
   * 検査で数えるためだけに差し込む（Issue #660）
   */
  readonly inspect?: MappingInspector;
  /** 初回の束を同時に始める数の上限（省けば `V12_T2_BUNDLE.concurrency`。試験が順序に依らないことを確かめる。Issue #736） */
  readonly bundleConcurrency?: number;
}

/** 書き直した要件の数と保持した要件の数（ID の値は持たない。Issue #660・#661） */
export interface MappingRewriteCounts {
  readonly rewritten: number;
  readonly kept: number;
}

/**
 * C2 が断った候補（初回の形のやり直しを落ちた要件だけの書き直しにした回と、C3 の拒否のあとの 2 回目は、書き直した要件と保持した
 * 要件の数を持つ。Issue #660・#661）。束の合併から書き直し・作り直しへ進む回の 1 回目の記録だけ、N-map-04 で捨てた応答の位置
 * （捨てる前の合併の `requirements` の添字の並び）を持ち、捨てた件が無い回は欄を持たない（Issue #980）
 */
export type MappingRejectedCandidate = RejectedCandidate & {
  readonly rewrite?: MappingRewriteCounts;
  readonly droppedResponsePositions?: readonly number[];
};

/** C2 の結果（整えた表・その SHA-256・整える前の raw の応答・整えた中身）。参照の照合の数は成否によらず返す */
export type MappingOutcome =
  | {
      readonly ok: true;
      readonly value: {
        readonly table: NameTable;
        readonly tableSha256: string;
        readonly response: unknown;
        readonly normalized: readonly MappingNormalization[];
      };
      readonly references: ReferenceCounts;
    }
  | { readonly ok: false; readonly failure: StageFailure; readonly references: ReferenceCounts };

// ── 整える手（Issue #723）──────────────────────────────────────────

/** 整える手の ID */
export type MappingNormalizationRuleId = "N-map-01" | "N-map-02" | "N-map-03" | "N-map-04" | "N-map-05" | "N-map-06";

/** 手 1 で structural にした要件の reason（固定文） */
export const MAPPING_NORMALIZATION_REASON = "参照の項目 1 つの種類と参照先を構造の検査で確かめる（コードが整えた）";

/**
 * 手 3 で structural にした要件の reason（固定文。Issue #826）。条件の無い操作は表の action × when の型にも
 * #652 の項目 × screen の型にも書けず、fixed-test のままでは試験の行き止まりになる。操作の種類（action-kind）は
 * 行から決定的に導けるので、C2 の整える手で構造の検査にする
 */
export const MAPPING_NORMALIZATION_OPERATION_REASON = "条件の無い操作を操作ごとの種類で構造の検査として確かめる（コードが整えた）";

/**
 * 整える手の定義（LLM には送らない。コードが守ること。`ruleDefinitionDefects` で不備を照らす）。手は表の行（kind・type・
 * refEntity・hasWhen）と basis だけで決まる（方法論 03 の H1・04 §1「コードが決められる事実を規則で指示しない」）
 */
export const MAPPING_NORMALIZATION_DEFINITIONS: readonly (RuleDefinition & { readonly id: MappingNormalizationRuleId })[] = [
  {
    id: "N-map-01",
    text: "確かめ方が fixed-test で、所属（応答の roles に検査の対象を足したもの。導いた entity は含めない）が、type が ref か list で refEntity を持つ項目の行 1 つと、その項目の entity・refEntity の entity の行だけの要件を、kind structural・checks は field-type 1 件・targets はその項目（sourceId null）・reason は固定文にする。所属は変えない。basis は問わない。所属に表に無い ID があれば当てない。",
    why: "「A が B を指す」だけを求める要件は参照の項目 1 行を所属させ、validate の決まりが無いので固定した試験は在ることしか確かめられない。field-type（期待＝種類・refEntity）は表の行から決定的に導ける（コードが作る構造の検査と同じ導き）。C2 は fixed-test に寄り、fixed-test は対象の行を書かないので所属を絞る錨が無い（U1 の 30 本の採点で、fixed-test → 正解が単一行の structural が 21 件）",
    since: "Issue #723",
  },
  {
    id: "N-map-02",
    text: "確かめ方が fixed-test で basis stated の行が 1 つ以上ある要件から、basis dependency・kind operation・hasWhen false の行を外す。その要件の所属に同じ行 ID の重複か表に無い ID があれば当てない。候補の全部を外した表で所属の無い行が新たに出るなら、その行とその行を entity に持つ候補を残して計算し直す。外して 0 行になる要件・全部 dependency の要件は変えない。所属を足さない。",
    why: "台帳の when の行は when の無い操作に action の試験を作らないので、fixed-test の要件が when の無い操作を dependency で所属させても固定した試験の対象にならず、余計な生成試験と網羅の免除に効く（U1 の 30 本の過剰 75 要件のうち 71 件が fixed-test、余計な行は全部ほかの要件が所属させる行）。門の落ち（表に無い ID・孤立行）は消さない（#627：コードで所属を足さない）。同じ行の重複は先に N-map-05 が 1 件にするので、ここでは消さない（Issue #975）",
    since: "Issue #723（同じ行の重複を先に 1 件にする N-map-05 を Issue #975 で足した）",
  },
  {
    id: "N-map-03",
    text: "確かめ方が fixed-test で、所属（応答の roles に検査の対象を足したもの。導いた entity は含めない。手 2 の後）の全部が kind operation・type.hasWhen false の行（1 つ以上）だけの要件を、kind structural・checks は所属の順の操作ごとに action-kind 1 件・targets は各操作（sourceId null）・reason は固定文にする。所属と分類は変えない。basis は問わない。所属に同じ行 ID の重複か表に無い ID があれば当てない。",
    why: "条件の無い操作は、表の action × when の型にも #652 の項目 × screen の型にも書けず、コードの試験も無いので、fixed-test のままでは試験の行き止まりになる（T2 の「要件の試験が無い」）。操作の種類（action-kind）は行から決定的に導ける（コードが作る構造の検査と同じ導き）。C3 は整えた表を見るので、決まりを含む操作だけの要件の拒否は消えない（Issue #826）",
    since: "Issue #826",
  },
  {
    id: "N-map-04",
    text: "束に分けた初回の合併の前に、束の応答のうち、一覧にあり、その束の要件でない要件の応答を、持ち主の束の応答にその要件がちょうど 1 件あるときだけ候補から外す。持ち主の束に無い・持ち主の束で重なる・一覧に無い ID・同じ束の中の重なりは外さない。",
    why: "束の規則は持ち主の束にだけその要件の責任を課しているので、束の外の応答は余分である。捨てずに並べると、余分に書いた束が 1 つあるだけで全体が帰属できなくなり、全要件の作り直しへ進む",
    since: "Issue #975",
    modes: ["M-22"],
  },
  {
    id: "N-map-05",
    text: "同じ要件の所属に同じ行 ID が 2 回以上あるとき、1 件にする。basis と reason が同じ重なりは最初の 1 件を残す。stated と dependency が混じる重なりは stated の 1 件を残し、外した dependency の理由を記録に残す。dependency どうしの重なりは最初の 1 件を残す。表に無い ID の重なりには当てない。",
    why: "所属は行の集合で、同じ行を 2 回書いても表の意味は変わらない。要件の文が名指しする行は、ほかの理由でも要ると書かれても名指しのままである。門に落として全要件を作り直させると、無関係の要件が新しく落ちる",
    since: "Issue #975",
    modes: ["M-22"],
  },
  {
    id: "N-map-06",
    text: "確かめ方が所属の形を決める種類（選択肢の集合・既定値・検査の式）の要件から、門が形の外として断る行のうち、basis が dependency で kind が operation の行を外す。検査の式が守る操作（対象の entity の条件の無い作成・更新）は外さない。外すとどの要件にも所属しなくなる行は外さない。stated の行・操作でない行は外さない。",
    why: "操作の行は値の対象にならず、これらの確かめ方の検査は操作を見ない（#824・N-map-02 と同じ線）。計算・項目・画面の dependency は決まりの意味を運びうるので、コードは外さず門に任せる",
    since: "Issue #975",
    modes: ["M-22"],
  },
];

/** 整えた中身の 1 件（当たった手と要件ごと。同じ要件に複数の手が当たれば手ごとに 1 件） */
export interface MappingNormalization {
  readonly requirementId: string;
  readonly rule: MappingNormalizationRuleId;
  /** 手 1 の対象の項目の ID（ほかの手は null） */
  readonly targetId: string | null;
  /** 外した行 ID（所属の順。外さない手は空） */
  readonly removedRowIds: readonly string[];
  /** N-map-05 で外した dependency の理由（空なら欄を持たない。Issue #975） */
  readonly removedReasons?: readonly string[];
  /** N-map-04 で捨てた束の応答の数（0 なら欄を持たない。Issue #975） */
  readonly droppedResponses?: number;
}

const isWhenlessOperation = (row: NameTableRow): boolean =>
  row.kind === "operation" && row.type !== null && typeof row.type === "object" && "hasWhen" in row.type && !row.type.hasWhen;

/** 所属の i 番目と確かめ方の i 番目が同じ要件のときだけ、その組の所属（C2 が組む表は同じ並び） */
const pairedRoles = (table: NameTable, index: number): NameTableOwnership["roles"] | undefined => {
  const ownership = table.ownership[index];
  const verification = table.verification[index];
  return ownership !== undefined && verification !== undefined && ownership.requirementId === verification.requirementId ? ownership.roles : undefined;
};

/** 手 1（N-map-01）の対象の項目（当たらなければ undefined） */
function referenceFieldOf(roles: NameTableOwnership["roles"], rowById: ReadonlyMap<string, NameTableRow>): NameTableRow | undefined {
  const owned: NameTableRow[] = [];
  for (const role of roles) {
    const row = rowById.get(role.id);
    if (row === undefined) return undefined;
    owned.push(row);
  }
  const fieldIds = new Set(owned.filter((row) => row.kind === "field").map((row) => row.id));
  if (fieldIds.size !== 1) return undefined;
  const field = owned.find((row) => row.kind === "field") as NameTableRow;
  if ((field.type !== "ref" && field.type !== "list") || field.refEntity === null) return undefined;
  const allowed = owned.every((row) => row.id === field.id || (row.kind === "entity" && (row.id === field.entity || row.id === field.refEntity)));
  return allowed ? field : undefined;
}

/**
 * 手 3（N-map-03）の対象（所属が条件の無い操作の行だけのとき、所属の順の操作の行。当たらなければ undefined）。
 * 重複・表に無い ID・操作でない行が混じれば当てない（fail-closed）
 */
function whenlessOperationRowsOf(roles: NameTableOwnership["roles"], rowById: ReadonlyMap<string, NameTableRow>): readonly NameTableRow[] | undefined {
  if (roles.length === 0) return undefined;
  const ids = roles.map((role) => role.id);
  if (new Set(ids).size !== ids.length) return undefined;
  const rows: NameTableRow[] = [];
  for (const id of ids) {
    const row = rowById.get(id);
    if (row === undefined || !isWhenlessOperation(row)) return undefined;
    rows.push(row);
  }
  return rows;
}

/**
 * C2 が組んだ表を整える（純粋。Issue #723・#826・#975）。手 5（N-map-05）→ 手 1（N-map-01）→ 手 2（N-map-02）→ 手 3（N-map-03）→
 * 手 6（N-map-06）の順に**1 回だけ**当てる（整えた表に再適用しない。手の合成は冪等でない）。手 5・6 は旗 `v12.ids` の走りだけが
 * 渡す台帳（`options.ledger`）があるときに当てる。表の行・所属の並びは変えず、所属を足さない。孤立行を作らない候補の絞り込みは
 * 候補の集合で決まり、要件・行の順に依らない。当たる要件が無ければ同じ表を返す
 */
export function normalizeMappedTable(
  table: NameTable,
  options: { readonly ledger?: UpstreamLedgerView } = {},
): { readonly table: NameTable; readonly normalized: readonly MappingNormalization[] } {
  const { ledger } = options;
  // 旗 `v12.ids` の見方だけが `t1IdsRuleTexts` を持つ（ids off の v1.2 は `PROPERTY_LEDGER_VIEW` を渡すので、
  // 台帳の有無では判別しない。Issue #975）
  const idsOn = ledger?.t1IdsRuleTexts !== undefined;
  const rowById = new Map(table.rows.map((row) => [row.id, row] as const));
  const normalized: MappingNormalization[] = [];
  // 手 5（N-map-05）：同じ要件の所属の同じ行 ID を 1 件にする（表に無い ID は重ねたまま門に任せる。Issue #975）
  let deduped = table;
  if (idsOn) {
    const ownership = table.ownership.map((entry) => {
      const kept: NameTableRoleOwnership[] = [];
      const keptAt = new Map<string, number>();
      const removed: NameTableRoleOwnership[] = [];
      for (const role of entry.roles) {
        if (!rowById.has(role.id)) {
          kept.push(role);
          continue;
        }
        const at = keptAt.get(role.id);
        if (at === undefined) {
          keptAt.set(role.id, kept.length);
          kept.push(role);
          continue;
        }
        const current = kept[at] as NameTableRoleOwnership;
        // stated と dependency が混じるときは stated を残す（dependency の理由は記録に残す）
        if (current.basis === "dependency" && role.basis === "stated") {
          removed.push(current);
          kept[at] = role;
        } else {
          removed.push(role);
        }
      }
      if (removed.length === 0) return entry;
      const removedRowIds = [...new Set(removed.map((role) => role.id))];
      const removedReasons = [...new Set(removed.flatMap((role) => (role.basis === "dependency" && role.reason !== null ? [role.reason] : [])))];
      normalized.push({
        requirementId: entry.requirementId,
        rule: "N-map-05",
        targetId: null,
        removedRowIds,
        ...(removedReasons.length === 0 ? {} : { removedReasons }),
      });
      return { requirementId: entry.requirementId, roles: kept };
    });
    deduped = ownership.some((entry, index) => entry !== table.ownership[index]) ? { ...table, ownership } : table;
  }
  // 手 1：参照の項目 1 行の fixed-test → field-type の structural（所属は変えない）
  const firstTargets = new Map<number, string>();
  const verification: NameTableVerification[] = deduped.verification.map((entry, index) => {
    const roles = pairedRoles(deduped, index);
    if (entry.kind !== "fixed-test" || roles === undefined) return entry;
    const field = referenceFieldOf(roles, rowById);
    if (field === undefined) return entry;
    firstTargets.set(index, field.id);
    return {
      requirementId: entry.requirementId,
      kind: "structural",
      reason: MAPPING_NORMALIZATION_REASON,
      checks: ["field-type"],
      targets: [{ check: "field-type", targetId: field.id, sourceId: null }],
    };
  });
  const afterFirst: NameTable = firstTargets.size === 0 ? deduped : { ...deduped, verification };
  // 手 2：stated のある fixed-test から、dependency の when の無い操作を外す候補（要件の添字ごとの行 ID の集合）
  const candidates = new Map<number, Set<string>>();
  afterFirst.verification.forEach((entry, index) => {
    const roles = pairedRoles(afterFirst, index);
    if (entry.kind !== "fixed-test" || roles === undefined || !roles.some((role) => role.basis === "stated")) return;
    const ids = roles.map((role) => role.id);
    if (new Set(ids).size !== ids.length || ids.some((id) => !rowById.has(id))) return;
    const removable = roles.filter((role) => role.basis === "dependency" && isWhenlessOperation(rowById.get(role.id) as NameTableRow));
    if (removable.length === 0 || removable.length === roles.length) return;
    candidates.set(index, new Set(removable.map((role) => role.id)));
  });
  const without = (active: ReadonlyMap<number, ReadonlySet<string>>): NameTable => ({
    ...afterFirst,
    ownership: afterFirst.ownership.map((entry, index) => {
      const removed = active.get(index);
      return removed === undefined ? entry : { requirementId: entry.requirementId, roles: entry.roles.filter((role) => !removed.has(role.id)) };
    }),
  });
  const ownedBefore = new Set(ownersByRowId(afterFirst).keys());
  let active: Map<number, Set<string>> = candidates;
  // 孤立行を作らない：新たに所属の無い行が出れば、その行とその行を entity に持つ候補を残して計算し直す（候補が減るだけなので止まる）
  while (active.size > 0) {
    const owners = ownersByRowId(without(active));
    const orphans = new Set([...ownedBefore].filter((id) => !owners.has(id)));
    if (orphans.size === 0) break;
    const next = new Map<number, Set<string>>();
    for (const [index, ids] of active) {
      const removing = new Set([...ids].filter((id) => !orphans.has(id) && !orphans.has(rowById.get(id)?.entity ?? "")));
      if (removing.size > 0) next.set(index, removing);
    }
    const before = [...active.values()].reduce((sum, ids) => sum + ids.size, 0);
    const after = [...next.values()].reduce((sum, ids) => sum + ids.size, 0);
    // 減らなければ外さない（孤立の原因が候補に無い。起こらない前提だが、外し続けない）
    active = after < before ? next : new Map();
  }
  const afterSecond = active.size === 0 ? afterFirst : without(active);
  // 手 3：所属が条件の無い操作の行だけの fixed-test → 操作ごとの action-kind の structural（所属は変えない。Issue #826）
  const operationTargets = new Map<number, readonly NameTableRow[]>();
  const thirdVerification: NameTableVerification[] = afterSecond.verification.map((entry, index) => {
    const roles = pairedRoles(afterSecond, index);
    if (entry.kind !== "fixed-test" || roles === undefined) return entry;
    const operations = whenlessOperationRowsOf(roles, rowById);
    if (operations === undefined) return entry;
    operationTargets.set(index, operations);
    return {
      requirementId: entry.requirementId,
      kind: "structural",
      reason: MAPPING_NORMALIZATION_OPERATION_REASON,
      checks: operations.map(() => "action-kind" as const),
      targets: operations.map((operation) => ({ check: "action-kind" as const, targetId: operation.id, sourceId: null })),
    };
  });
  const afterThird: NameTable = operationTargets.size === 0 ? afterSecond : { ...afterSecond, verification: thirdVerification };
  // 手 6（N-map-06）：所属の形を確かめ方が決める要件から、門が形の外として断る dependency の操作の行を外す（Issue #975）
  const shapeCandidates = new Map<number, Set<string>>();
  if (idsOn) {
    afterThird.ownership.forEach((entry, index) => {
      const entryVerification = afterThird.verification[index];
      if (entryVerification === undefined || entryVerification.requirementId !== entry.requirementId) return;
      const allowed = ownershipAllowedByVerification(entryVerification, entry.roles, afterThird.rows, ledger);
      if (allowed === undefined) return;
      const removable = entry.roles.filter(
        (role) => role.basis === "dependency" && rowById.get(role.id)?.kind === "operation" && !allowed.has(role.id),
      );
      if (removable.length === 0) return;
      shapeCandidates.set(index, new Set(removable.map((role) => role.id)));
    });
  }
  const withoutSixth = (choice: ReadonlyMap<number, ReadonlySet<string>>): NameTable => ({
    ...afterThird,
    ownership: afterThird.ownership.map((entry, index) => {
      const removed = choice.get(index);
      return removed === undefined ? entry : { requirementId: entry.requirementId, roles: entry.roles.filter((role) => !removed.has(role.id)) };
    }),
  });
  const ownedBeforeSixth = new Set(ownersByRowId(afterThird).keys());
  let activeSixth: Map<number, Set<string>> = shapeCandidates;
  // 孤立行を作らない：外すとどの要件にも所属しなくなる行は残す（N-map-02 と同じ計算。候補は減るだけなので止まる）
  while (activeSixth.size > 0) {
    const owners = ownersByRowId(withoutSixth(activeSixth));
    const orphans = new Set([...ownedBeforeSixth].filter((id) => !owners.has(id)));
    if (orphans.size === 0) break;
    const next = new Map<number, Set<string>>();
    for (const [index, ids] of activeSixth) {
      const removing = new Set([...ids].filter((id) => !orphans.has(id) && !orphans.has(rowById.get(id)?.entity ?? "")));
      if (removing.size > 0) next.set(index, removing);
    }
    const before = [...activeSixth.values()].reduce((sum, ids) => sum + ids.size, 0);
    const after = [...next.values()].reduce((sum, ids) => sum + ids.size, 0);
    activeSixth = after < before ? next : new Map();
  }
  const afterFourth = activeSixth.size === 0 ? afterThird : withoutSixth(activeSixth);
  afterSecond.verification.forEach((entry, index) => {
    const target = firstTargets.get(index);
    if (target !== undefined) {
      normalized.push({ requirementId: entry.requirementId, rule: "N-map-01", targetId: target, removedRowIds: [] });
      return;
    }
    const removed = active.get(index);
    const operations = operationTargets.get(index);
    if (operations !== undefined) {
      // 手 2 で外した行があれば、その行も最終の差分として同じ件に載せる（手 3 が表の確かめ方を変える）
      const roles = afterFirst.ownership[index]?.roles ?? [];
      normalized.push({
        requirementId: entry.requirementId,
        rule: "N-map-03",
        targetId: null,
        removedRowIds: removed === undefined ? [] : roles.filter((role) => removed.has(role.id)).map((role) => role.id),
      });
      return;
    }
    if (removed === undefined) return;
    const roles = afterFirst.ownership[index]?.roles ?? [];
    normalized.push({ requirementId: entry.requirementId, rule: "N-map-02", targetId: null, removedRowIds: roles.filter((role) => removed.has(role.id)).map((role) => role.id) });
  });
  afterThird.ownership.forEach((entry, index) => {
    const removed = activeSixth.get(index);
    if (removed === undefined) return;
    normalized.push({
      requirementId: entry.requirementId,
      rule: "N-map-06",
      targetId: null,
      removedRowIds: entry.roles.filter((role) => removed.has(role.id)).map((role) => role.id),
    });
  });
  return { table: afterFourth, normalized };
}

/** 骨組み（写像・`requirements` が写像の並び） */
function skeletonProblems(output: unknown): readonly Problem[] {
  if (!isRecord(output)) return [{ field: "", message: "応答は写像（object）であること" }];
  const items = output["requirements"];
  if (!Array.isArray(items)) return [{ field: "requirements", message: "並び（array）であること" }];
  return items.flatMap((item, index) => (isRecord(item) ? [] : [{ field: `requirements[${String(index)}]`, message: "写像（object）であること" }]));
}

/**
 * 応答の確かめ方の検査の種類ごとの欄の対象の写像（種類の固定の順・種類の中は並びの順。写像でない checks は無し）。欄が並びなら
 * 写像の要素を全部、写像なら（形で落ちる応答）その 1 つを数える（Issue #724）
 */
const checkFieldsOf = (entry: Record<string, unknown>): readonly Record<string, unknown>[] => {
  const verification = entry["verification"];
  if (!isRecord(verification)) return [];
  const checks = verification["checks"];
  if (!isRecord(checks)) return [];
  return STRUCTURAL_ASSERTIONS.flatMap((check) => {
    const field = checks[check];
    if (Array.isArray(field)) return (field as readonly unknown[]).filter(isRecord);
    return isRecord(field) ? [field] : [];
  });
};

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => key in value);

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * checks（検査の種類ごとの欄）を、種類の固定の順（`STRUCTURAL_ASSERTIONS`）・種類の中は応答の順の検査の対象の並びに写す
 * （Issue #682・#724）。null は空の並び。欄が欠ける・余る、欄が null でも並びでもない、要素が対象の写像でない、targetId・view-shows
 * の sourceId が空でない文字列でない、view-shows でない欄の要素が sourceId を持つ、のどれかなら形が合わない（`shape`）。欄が空の
 * 並びなら `empty`。重なり（同じ組が 2 回）は落とさない（表の検査が断る）
 */
function readCheckFields(checks: unknown): readonly NameTableCheckTarget[] | "shape" | "empty" {
  if (checks === null) return [];
  if (!isRecord(checks) || !hasExactKeys(checks, STRUCTURAL_ASSERTIONS)) return "shape";
  const targets: NameTableCheckTarget[] = [];
  let empty = false;
  for (const check of STRUCTURAL_ASSERTIONS) {
    const field = checks[check];
    if (field === null) continue;
    if (!Array.isArray(field)) return "shape";
    if (field.length === 0) empty = true;
    const paired = check === "view-shows";
    for (const item of field as readonly unknown[]) {
      if (!isRecord(item)) return "shape";
      if (!hasExactKeys(item, paired ? ["targetId", "sourceId"] : ["targetId"]) || !isNonEmptyString(item["targetId"])) return "shape";
      if (paired && !isNonEmptyString(item["sourceId"])) return "shape";
      targets.push({ check, targetId: item["targetId"], sourceId: paired ? (item["sourceId"] as string) : null });
    }
  }
  return empty ? "empty" : targets;
}

/** 応答の参照を数える（純粋。ID の値は数に入れない） */
export function countMappingReferences(list: RequirementList, rows: readonly NameTableRow[], output: unknown, tally: ReferenceTally): void {
  if (!isRecord(output) || !Array.isArray(output["requirements"])) return;
  const requirementIds = new Set(list.requirements.map((requirement) => requirement.id));
  const rowIds = new Set(rows.map((row) => row.id));
  const seenRequirements = new Set<string>();
  /** 行を指す欄の ID（所属・検査の対象）を数える。`seen` を渡せば重複を数える */
  const countRowId = (id: unknown, seen?: Set<string>): void => {
    if (typeof id !== "string") return;
    tally.checked += 1;
    if (!rowIds.has(id)) {
      if (requirementIds.has(id)) tally.crossBundle += 1;
      else tally.unknown += 1;
    } else if (seen?.has(id) === true) tally.duplicate += 1;
    seen?.add(id);
  };
  for (const entry of output["requirements"] as readonly unknown[]) {
    if (!isRecord(entry)) continue;
    const requirementId = entry["requirementId"];
    if (typeof requirementId === "string") {
      tally.checked += 1;
      if (!requirementIds.has(requirementId)) {
        if (idKindOf(requirementId) !== null) tally.crossBundle += 1;
        else tally.unknown += 1;
      } else if (seenRequirements.has(requirementId)) tally.duplicate += 1;
      seenRequirements.add(requirementId);
    }
    const roles = Array.isArray(entry["roles"]) ? (entry["roles"] as readonly unknown[]) : [];
    const seenRoles = new Set<string>();
    for (const role of roles) countRowId(isRecord(role) ? role["id"] : undefined, seenRoles);
    for (const field of checkFieldsOf(entry)) {
      countRowId(field["targetId"]);
      countRowId(field["sourceId"]);
    }
  }
}

/**
 * 応答の要件ごとの 1 件の形（検査の種類ごとの欄を読んで種類の固定の順の並びに写し、所属・確かめ方・分類の形は T1 の下書きと同じ
 * 関数）。構造で確かめる要件は確かめ方に対象を持たせる。合わなければ問題に足して undefined
 */
function shapeOfEntry(
  value: unknown,
  field: string,
  problems: Problem[],
  ledger?: UpstreamLedgerView,
): MappingEntry | undefined {
  let targets: readonly NameTableCheckTarget[] | undefined;
  let item = value;
  if (isRecord(value) && isRecord(value["verification"])) {
    const verification = value["verification"];
    const read = readCheckFields(verification["checks"]);
    if (typeof read === "string") {
      problems.push({ field: `${field}.verification.checks`, message: read === "shape" ? MAPPING_MESSAGES.checksShape : MAPPING_MESSAGES.checksEmpty });
      return undefined;
    }
    targets = read;
    item = { ...value, verification: { ...verification, checks: read.map((target) => target.check) } };
  }
  const entry = shapeOfMappingEntry(item, field, problems, ledger === undefined ? {} : { ledger });
  if (entry === undefined || entry.verification.kind !== "structural") return entry;
  return { ...entry, verification: { ...entry.verification, targets: targets ?? [] } };
}

/**
 * C2' の問題の出どころ（Issue #660）。`response` は応答の位置（整形と検査の対象の照合。欄は応答の `requirements[j]`）、`table` は
 * 表の検査（`checkMappedTable`。欄は表の位置〔所属・確かめ方・分類の i 番目〕か一覧の位置の欠落〔`requirements[i]`〕か行）
 */
export type MappingProblemSource = "response" | "table";

/** C2' の結果に、問題ごとの出どころと検査した表の要件 ID の並びを足したもの（Issue #660。帰属の入力） */
export type MappingInspection =
  | { readonly ok: true; readonly table: NameTable; readonly normalized: readonly MappingNormalization[] }
  | {
      readonly ok: false;
      readonly problems: readonly Problem[];
      /** `problems` と同じ並びの出どころ */
      readonly sources: readonly MappingProblemSource[];
      /** 検査した表の entry の要件 ID（所属・確かめ方・分類は同じ並び）。表を組む前に落ちたときは null */
      readonly tableRequirementIds: readonly string[] | null;
      /**
       * `problems` と同じ件数・同じ順の固定分類と安全な位置（Issue #898）。所属の不備は発生側
       * （`checkMappedTableSourced`）が分類する。差し込まれた検査（`MappingInspector`）が返さないときは、
       * 診断の側で `other`・位置なしとして扱う（値を推測しない）。
       */
      readonly classifications?: readonly C2ProblemClass[];
      readonly positions?: readonly (StopDiagnosticPosition | null)[];
    };

/** C2' の検査の型（`inspectMappingSourced` と同じ。試験の口で差し込む） */
export type MappingInspector = (
  list: RequirementList,
  rows: readonly NameTableRow[],
  output: Record<string, unknown>,
  documents: readonly PromptDocument[],
  ledger?: UpstreamLedgerView,
  acceptedParts?: AcceptedPartBasis,
) => MappingInspection;

/**
 * 応答（骨組みは通った）から表を組み、C2' を掛ける（純粋）。構造の検査の対象を照らして通った対象の行を所属に足し（対象の問題の
 * 位置は応答の `requirements[j]`）、一覧の順に並べた表を整え（`normalizeMappedTable`。Issue #723）、整えた表に C2' を掛ける（表の
 * 問題の位置は表の欄。手 3a と同じ。整える手は並びを変えない）
 */
export function inspectMapping(
  list: RequirementList,
  rows: readonly NameTableRow[],
  output: Record<string, unknown>,
  documents: readonly PromptDocument[],
  ledger?: UpstreamLedgerView,
  acceptedParts?: AcceptedPartBasis,
):
  | { readonly ok: true; readonly table: NameTable; readonly normalized: readonly MappingNormalization[] }
  | { readonly ok: false; readonly problems: readonly Problem[] } {
  const inspected = inspectMappingSourced(list, rows, output, documents, ledger, acceptedParts);
  return inspected.ok ? inspected : { ok: false, problems: inspected.problems };
}

/** `inspectMapping` と同じ検査・同じ問題に、問題ごとの出どころと検査した表の要件 ID を足して返す（純粋。Issue #660） */
export function inspectMappingSourced(
  list: RequirementList,
  rows: readonly NameTableRow[],
  output: Record<string, unknown>,
  documents: readonly PromptDocument[],
  ledger?: UpstreamLedgerView,
  acceptedParts?: AcceptedPartBasis,
): MappingInspection {
  const problems: Problem[] = [];
  const shaped = (output["requirements"] as readonly unknown[]).map((item, index) => shapeOfEntry(item, `requirements[${String(index)}]`, problems, ledger));
  if (problems.length > 0) {
    return {
      ok: false,
      problems,
      sources: problems.map(() => "response"),
      tableRequirementIds: null,
      classifications: problems.map((): C2ProblemClass => "other"),
      positions: problems.map(() => null),
    };
  }
  // 検査の対象を照らして所属に足す（対象に問題がある要件は足さない。落ちる応答は採用しない）
  const entries = (shaped as readonly MappingEntry[]).map((entry, index) => {
    if (entry.verification.kind === "validation-expression") {
      // 検査の式（Issue #800）：targets が全部正しいときだけ entity と対象の項目を所属に足す（悪い targets は表の検査が固定文で落とす）
      const targets = entry.verification.targets;
      return validationExpressionTargetsValid(rows, targets)
        ? { ...entry, roles: ownershipWithValidationTargets(entry.roles, rows, targets) }
        : entry;
    }
    if (entry.verification.kind !== "structural" || entry.verification.targets === undefined) return entry;
    const before = problems.length;
    checkCheckTargets(rows, entry.verification.targets, `requirements[${String(index)}].verification`, problems);
    return problems.length !== before ? entry : { ...entry, roles: ownershipWithCheckTargets(entry.roles, entry.verification.targets) };
  });
  // 一覧の順に並べる（応答の順は表の SHA に効かせない。重複・一覧に無い ID は応答の順のまま後ろに置き、C2' が落とす）
  const order = new Map(list.requirements.map((requirement, index) => [requirement.id, index] as const));
  const sorted = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (order.get(a.entry.requirementId) ?? list.requirements.length + a.index) - (order.get(b.entry.requirementId) ?? list.requirements.length + b.index) || a.index - b.index)
    .map(({ entry }) => entry);
  const built: NameTable = {
    rows,
    ownership: sorted.map((entry) => ({ requirementId: entry.requirementId, roles: entry.roles })),
    verification: sorted.map((entry) => ({ ...entry.verification, requirementId: entry.requirementId })),
    classification: sorted.map((entry) => ({ requirementId: entry.requirementId, nature: entry.nature })),
  };
  // 整える手は C2' の前に、組んだ表へ 1 回だけ当てる（門は整えた表に今のまま掛ける。Issue #723）
  const { table, normalized } = normalizeMappedTable(built, ledger === undefined ? {} : { ledger });
  /** 表の検査の前までの問題（応答の形・検査の対象の照合）の数 */
  const responseProblems = problems.length;
  const tableChecked = checkMappedTableSourced(list, table, documents, {
    ...(ledger === undefined ? {} : { ledger }),
    ...(acceptedParts === undefined ? {} : { acceptedParts }),
  });
  const sources: MappingProblemSource[] = problems.map(() => "response");
  problems.push(...tableChecked.problems);
  sources.push(...tableChecked.problems.map((): MappingProblemSource => "table"));
  // 分類と位置は既存の問題と同じ件数・同じ順（応答の問題は `other`・位置なし。Issue #898）
  const classifications: C2ProblemClass[] = [
    ...Array.from({ length: responseProblems }, (): C2ProblemClass => "other"),
    ...tableChecked.classifications,
  ];
  const positions: (StopDiagnosticPosition | null)[] = [
    ...Array.from({ length: responseProblems }, () => null),
    ...tableChecked.positions,
  ];
  return problems.length > 0
    ? { ok: false, problems, sources, tableRequirementIds: sorted.map((entry) => entry.requirementId), classifications, positions }
    : { ok: true, table, normalized };
}

/**
 * C2' の検査の結果を、診断の記録にする（Issue #898。純粋）。`problems` と同じ件数・同じ順の分類と位置を使う。
 * すでに記録した問題を重ねて記録しないよう、記録するかは呼ぶ側が決める。
 */
function c2RecordOf(
  phase: C2Phase,
  round: number,
  attempt: number | null,
  inspection: Extract<MappingInspection, { readonly ok: false }>,
): StopDiagnostic {
  return c2StopDiagnostic({
    round,
    phase,
    attempt,
    problems: inspection.problems,
    ...(inspection.classifications === undefined ? {} : { classifications: inspection.classifications }),
    ...(inspection.positions === undefined ? {} : { positions: inspection.positions }),
  });
}

/** 診断を渡す（口の例外で制御を変えない。Issue #898） */
function reportC2(onStopDiagnostic: ((record: StopDiagnostic) => void) | undefined, record: StopDiagnostic): void {
  reportStopDiagnostic(onStopDiagnostic, record);
}

/** 要件 1 件に帰属した問題（Issue #660） */
export interface MappingProblemGroup {
  readonly requirementId: string;
  readonly problems: readonly Problem[];
}

/** 帰属の結果。`requirementIds` は問題ごとの要件 ID（帰属できなければ null）、`groups` は全部帰属できたときだけ一覧の順の組 */
export interface MappingAttribution {
  readonly requirementIds: readonly (string | null)[];
  readonly groups: readonly MappingProblemGroup[] | null;
}

const RESPONSE_POSITION = /^requirements\[(\d+)\](?:\.|$)/;
const LIST_POSITION = /^requirements\[(\d+)\]$/;
const TABLE_POSITION = /^(?:ownership|verification|classification)\[(\d+)\](?:\.|$)/;

/**
 * C2' の問題を要件へ帰属させる（純粋。Issue #660）。出どころごとに位置を読む：
 *   - 応答の位置（`response` の `requirements[j]…`）：応答の j 番目の entry の要件 ID
 *   - 表の位置（`table` の `ownership|verification|classification[i]…`）：検査した表の i 番目の entry の要件 ID（欠落した要件は
 *     表に無いので、一覧の添字に直結しない）
 *   - 一覧の位置の欠落（`table` の `requirements[i]`）：一覧の i 番目の要件 ID
 * 要件 ID が一覧に無い・応答か表に 2 回ある entry の問題、行の問題（孤立行など）、ほかの欄は帰属できない（推測しない）。
 * `groups` は、問題が全部帰属でき、応答の要件 ID が全部一覧にあって重複せず（表を組む前に落ちた応答は一覧の要件を全部持ち）、
 * 合併に使えるときだけ返す。
 */
export function attributeMappingProblems(
  list: RequirementList,
  output: Record<string, unknown>,
  inspection: Extract<MappingInspection, { readonly ok: false }>,
): MappingAttribution {
  const listed = new Set(list.requirements.map((requirement) => requirement.id));
  const responseIds = (Array.isArray(output["requirements"]) ? (output["requirements"] as readonly unknown[]) : []).map((entry) =>
    isRecord(entry) && typeof entry["requirementId"] === "string" ? entry["requirementId"] : null,
  );
  const occurrences = (ids: readonly (string | null)[], id: string): number => ids.filter((other) => other === id).length;
  /** 一覧にあり、並びにちょうど 1 回だけ現れる要件 ID（帰属してよい entry） */
  const uniqueListed = (ids: readonly (string | null)[], index: number): string | null => {
    const id = ids[index];
    return id !== undefined && id !== null && listed.has(id) && occurrences(ids, id) === 1 ? id : null;
  };
  const requirementIds = inspection.problems.map((problem, index): string | null => {
    if (inspection.sources[index] === "response") {
      const at = RESPONSE_POSITION.exec(problem.field);
      return at === null ? null : uniqueListed(responseIds, Number(at[1]));
    }
    const missing = LIST_POSITION.exec(problem.field);
    if (missing !== null) return list.requirements[Number(missing[1])]?.id ?? null;
    const at = TABLE_POSITION.exec(problem.field);
    return at === null || inspection.tableRequirementIds === null ? null : uniqueListed(inspection.tableRequirementIds, Number(at[1]));
  });
  // 応答の要件 ID が一覧の外・重複なら（問題に出ていなくても）帰属できない。整形で落ちて表を組む前に止まった応答は欠落も表の検査に
  // 出ていないので、一覧の要件が全部ある応答に限る（保持する要件を補わない・落とさない）
  const wellFormed = responseIds.every((id, index) => uniqueListed(responseIds, index) === id && id !== null);
  const complete = inspection.tableRequirementIds !== null || list.requirements.every((requirement) => responseIds.includes(requirement.id));
  if (!wellFormed || !complete || requirementIds.some((id) => id === null)) return { requirementIds, groups: null };
  const groups = list.requirements.flatMap((requirement) => {
    const problems = inspection.problems.filter((_, index) => requirementIds[index] === requirement.id);
    return problems.length === 0 ? [] : [{ requirementId: requirement.id, problems }];
  });
  return { requirementIds, groups };
}

/**
 * 書き直しの応答（骨組みは通った）の要件 ID の集合を、書き直す要件と照らす（純粋。Issue #660 の R5）。欠落・余分・重複は固定文
 * （要件 ID の値は文に入れない）
 */
export function checkRewriteResponse(rewrite: readonly string[], output: Record<string, unknown>): readonly Problem[] {
  const problems: Problem[] = [];
  const wanted = new Set(rewrite);
  const seen = new Set<string>();
  (output["requirements"] as readonly Record<string, unknown>[]).forEach((entry, index) => {
    const id = entry["requirementId"];
    const field = `requirements[${String(index)}].requirementId`;
    if (typeof id !== "string" || !wanted.has(id)) problems.push({ field, message: MAPPING_REWRITE_MESSAGES.extra });
    else if (seen.has(id)) problems.push({ field, message: MAPPING_REWRITE_MESSAGES.duplicate });
    if (typeof id === "string") seen.add(id);
  });
  rewrite.forEach((id, index) => {
    if (!seen.has(id)) problems.push({ field: `rewrite[${String(index)}]`, message: MAPPING_REWRITE_MESSAGES.missing });
  });
  return problems;
}

/**
 * 前回の応答と書き直しの応答を合併する（純粋。Issue #660）。書き直す要件は書き直しの応答の entry、ほかの要件は前回の応答の entry
 * （同じ値。書き換えない・補わない）で、並びは一覧の順。書き直しの応答は `checkRewriteResponse` を通ったものに限る
 */
export function mergeRewrite(
  list: RequirementList,
  previous: Record<string, unknown>,
  rewrite: readonly string[],
  rewritten: Record<string, unknown>,
): { readonly requirements: readonly unknown[] } {
  const wanted = new Set(rewrite);
  const idOf = (entry: unknown): unknown => (isRecord(entry) ? entry["requirementId"] : undefined);
  const previousEntries = previous["requirements"] as readonly unknown[];
  const rewrittenEntries = rewritten["requirements"] as readonly unknown[];
  return {
    requirements: list.requirements.flatMap((requirement) =>
      (wanted.has(requirement.id) ? rewrittenEntries : previousEntries).filter((entry) => idOf(entry) === requirement.id),
    ),
  };
}

function rawResponseText(output: unknown): string {
  return serializeJson(output).replaceAll("<", "\\u003c");
}

/** C2 の要求のデータ（`previous` があればこの順で 3 塊を足す） */
function buildData(input: MappingInput): readonly PromptData[] {
  const data: PromptData[] = [
    { name: MAPPING_DATA_NAMES.plan, text: serializeJson(planWithoutRequirementKinds(input.plan)) },
    {
      name: MAPPING_DATA_NAMES.list,
      text: serializeJson({
        requirements: input.list.requirements.map((requirement) => ({ id: requirement.id, text: requirement.text, quote: requirement.quote })),
      }),
    },
    {
      name: MAPPING_DATA_NAMES.rows,
      // 名前は見せない（C2・C3・T2 に名前を見せない）
      text: serializeJson(
        input.rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          entity: row.entity,
          role: row.role,
          type: row.type,
          options: row.options,
          groupBy: row.groupBy,
          refEntity: row.refEntity,
        })),
      ),
    },
    {
      name: MAPPING_DATA_NAMES.documents,
      text: serializeJson({ names: input.documents.map((document) => document.name), constraintIds: [...constraintIdsIn(input.documents)] }),
    },
  ];
  // 台帳を受けた C2 だけ、文書の塊に並べて未対応の観測の一覧（ID と文。台帳の順）を渡す（Issue #725）
  if (input.ledger !== undefined) {
    data.push({
      name: MAPPING_LEDGER_DATA_NAMES.unsupported,
      text: serializeJson({ observations: input.ledger.unsupportedObservations.map((entry) => ({ id: entry.id, message: entry.message })) }),
    });
  }
  // 了承して除いた部分を持つ計画だけ、要件 ID・部分 ID・部分の文・全部が了承済みかを 1 塊で渡す（Issue #841）。0 件なら足さない
  const accepted = input.acceptedParts;
  if (accepted !== undefined && accepted.requirements.length > 0) {
    data.push({
      name: MAPPING_ACCEPTED_DATA_NAMES.accepted,
      text: serializeJson({
        requirements: accepted.requirements.map((entry) => ({
          requirementId: entry.requirementId,
          allAccepted: entry.allAccepted,
          parts: entry.parts.map((part) => ({ id: part.partId, text: part.text })),
        })),
      }),
    });
  }
  const previous = input.previous;
  if (previous !== undefined) {
    data.push({ name: MAPPING_DATA_NAMES.response, text: rawResponseText(previous.response) });
    data.push({
      name: MAPPING_DATA_NAMES.rejections,
      text: serializeJson(previous.rejections.map((rejection) => ({ requirementId: rejection.requirementId, kind: rejection.kind, quote: rejection.quote }))),
    });
    data.push({
      name: MAPPING_DATA_NAMES.advice,
      text: serializeJson(previous.advice.map((entry) => ({ requirementId: entry.requirementId, id: entry.id, mark: entry.mark }))),
    });
  }
  return data;
}

/** 書き直しの要求のデータ（初回のデータの後ろに、前回の写像・書き直す要件・その問題の 3 塊を足す。Issue #660） */
function buildRewriteData(input: MappingInput, previous: unknown, groups: readonly MappingProblemGroup[]): readonly PromptData[] {
  return [
    ...buildData(input),
    { name: MAPPING_DATA_NAMES.response, text: rawResponseText(previous) },
    { name: MAPPING_REWRITE_DATA_NAMES.requirements, text: serializeJson(groups.map((group) => group.requirementId)) },
    {
      name: MAPPING_REWRITE_DATA_NAMES.problems,
      text: serializeJson(
        groups.map((group) => ({
          requirementId: group.requirementId,
          problems: group.problems.map((problem) => ({
            field: problem.field,
            ...(problem.code === undefined ? {} : { code: problem.code }),
            message: problem.message,
          })),
        })),
      ),
    },
  ];
}

/** C3 の拒否のあとの 2 回目の要求のデータ（前回の写像・拒否・印の 3 塊の後ろに、書き直す要件を足す。Issue #661） */
function buildRejectedRewriteData(input: MappingInput, rewrite: readonly string[]): readonly PromptData[] {
  return [...buildData(input), { name: MAPPING_REWRITE_DATA_NAMES.requirements, text: serializeJson(rewrite) }];
}

/** C3 が拒否した要件 ID の集合を一覧の順に並べる（純粋。拒否の種類に依らず全部。Issue #661） */
export function rejectedRequirementIds(list: RequirementList, rejections: readonly SemanticRejection[]): readonly string[] {
  const rejected = new Set(rejections.map((rejection) => rejection.requirementId));
  return list.requirements.filter((requirement) => rejected.has(requirement.id)).map((requirement) => requirement.id);
}

/**
 * 全要件の 1 回の要求（今の規則・全要件のデータ）。要件 1〜5 件の初回の要求で、初回の束に帰属できない問題があったときの全体の
 * 作り直しの要求の頭（Issue #736）。`previous` は見ない（C3 の拒否のあとの 2 回目の要求は別に組む）
 */
export function mappingWholeRequestOf(
  input: Pick<MappingInput, "plan" | "list" | "documents" | "gateway" | "rows" | "ledger" | "acceptedParts">,
): LlmStructuredRequest {
  const accepted = (input.acceptedParts?.requirements.length ?? 0) > 0;
  return buildStructuredRequest({
    rules: ruleTexts(mappingRuleDefinitionsOf(input.ledger, accepted)),
    documents: input.documents,
    data: buildData({
      plan: input.plan,
      list: input.list,
      documents: input.documents,
      gateway: input.gateway,
      rows: input.rows,
      ...(input.ledger === undefined ? {} : { ledger: input.ledger }),
      ...(input.acceptedParts === undefined ? {} : { acceptedParts: input.acceptedParts }),
    }),
    schemaName: MAPPING_SCHEMA_NAME,
    schema: mappingSchemaOf(input.ledger),
    maxOutputTokens: input.gateway.maxOutputTokens("name-table"),
  });
}

/** 初回の検査の結果：表、または落ちた要件だけを書き直す予定（Issue #660） */
type FirstCheck =
  | { readonly kind: "table"; readonly table: NameTable; readonly normalized: readonly MappingNormalization[] }
  | { readonly kind: "rewrite"; readonly problems: readonly Problem[]; readonly groups: readonly MappingProblemGroup[] };

/**
 * C2 を 1 回回す。初回は C2' に落ちれば 1 回だけ作り直させ、2 回続けば `unmet`（骨組みの形が続けば `malformed`）。作り直しは、
 * 問題が全部要件へ帰属できれば落ちた要件だけの書き直し（合併して C2' を全部掛ける）、そうでなければ共通の窓口の形のやり直し
 * （全体。Issue #660）。`previous` を渡した 2 回目は C3 が拒否した要件だけを 1 回だけ書き直させ、合併して C2' を全部掛ける。
 * どこかで落ちれば `unmet`（`attempts` 1。Issue #661）。
 */
export async function runMapping(input: MappingInput): Promise<MappingOutcome> {
  // 了承して除いた部分を計画から導く（渡されていればそれを使う）。0 件の計画では上の塊も規則も C2' の受理も今のまま（Issue #841）
  const acceptedParts = input.acceptedParts ?? deriveAcceptedParts(input.plan);
  if (input.acceptedParts === undefined && acceptedParts.requirements.length > 0) input = { ...input, acceptedParts };
  const acceptedBasis = input.acceptedParts?.requirements.length === 0 ? undefined : input.acceptedParts?.basis;
  const { ledger } = input;
  const inspector = input.inspect ?? inspectMappingSourced;
  const tally = new ReferenceTally();
  if (input.previous !== undefined) return rewriteRejectedRequirements(input, input.previous, tally);
  // 要件が 6 件以上なら初回を束に分ける（1〜5 件は下の今の 1 要求のまま。Issue #736）
  const bundles = mappingBundlesOf(input.list);
  if (bundles.length > 1) return runBundledMapping(input, bundles, tally);
  let lastWasSkeleton = false;
  const inspectSourced = (output: unknown): MappingInspection | { readonly ok: false; readonly problems: readonly Problem[]; readonly skeleton: true } => {
    const skeleton = skeletonProblems(output);
    lastWasSkeleton = skeleton.length > 0;
    if (skeleton.length > 0) return { ok: false, problems: skeleton, skeleton: true };
    countMappingReferences(input.list, input.rows, output, tally);
    return inspector(input.list, input.rows, output as Record<string, unknown>, input.documents, ledger, acceptedBasis);
  };
  const request = mappingWholeRequestOf(input);
  const onRejected = input.onRejected;
  const onShapeRejected =
    onRejected === undefined ? {} : { onShapeRejected: (rejection: Parameters<typeof shapeRejectedCandidate>[1]) => onRejected(shapeRejectedCandidate(1, rejection)) };
  // 初回：1 回目の試行の問題が全部要件へ帰属できれば、窓口の形のやり直しに入らずに返し（下で書き直す）、帰属できなければ今までどおり
  // 窓口が全体を作り直させる（要求は今とバイト列で同じ）。2 回目の試行の検査は今のまま
  let attempts = 0;
  const firstCheck = (output: unknown): ShapeCheck<FirstCheck> => {
    attempts += 1;
    const inspected = inspectSourced(output);
    if (inspected.ok) return { ok: true, value: { kind: "table", table: inspected.table, normalized: inspected.normalized } };
    // 初回の検査の拒否を 1 件残す（形の試行ごと。1 回目は initial、窓口の 2 回目は全体の再試行なので rebuild。
    // 書き直しへ進んでも記録は残る。Issue #898）
    const phase: C2Phase = attempts === 1 ? "initial" : "rebuild";
    if ("skeleton" in inspected) {
      reportC2(input.onStopDiagnostic, c2StopDiagnostic({ round: 1, phase, attempt: attempts, problems: inspected.problems }));
    } else {
      reportC2(input.onStopDiagnostic, c2RecordOf(phase, 1, attempts, inspected));
    }
    if (attempts === 1 && !("skeleton" in inspected)) {
      const { groups } = attributeMappingProblems(input.list, output as Record<string, unknown>, inspected);
      if (groups !== null) return { ok: true, value: { kind: "rewrite", problems: inspected.problems, groups } };
    }
    return { ok: false, problems: inspected.problems };
  };
  const answer = await callStructuredChecked(input.gateway, { request, check: firstCheck, ...onShapeRejected });
  if (answer.ok) {
    const first = answer.value;
    if (first.kind === "rewrite") return rewriteFailedRequirements(input, request.maxOutputTokens, answer.output as Record<string, unknown>, first, tally);
    return {
      ok: true,
      value: { table: first.table, tableSha256: await nameTableSha256(first.table), response: answer.output, normalized: first.normalized },
      references: tally.counts,
    };
  }
  const failure: StageFailure =
    answer.failure.kind === "malformed" && !lastWasSkeleton
      ? { kind: "unmet", attempts: answer.failure.attempts, problems: answer.failure.problems }
      : answer.failure;
  return { ok: false, failure, references: tally.counts };
}

/**
 * 初回の応答の問題が全部帰属できたときの形のやり直し（Issue #660）。落ちた要件だけを書き直させ（部分専用の規則・前回の写像・書き直す
 * 要件・その問題。schema と前置きの文書は初回と同じ）、応答の要件 ID の集合を照らし、前回の応答の残りと一覧の順に合併して C2' を
 * 全部掛ける。どこかで落ちれば追加の要求なく `unmet`（骨組みの形なら `malformed`）。試行の数は窓口の形のやり直しと同じ 2。
 * 束の合併から進んだ回は、N-map-04 で捨てた件を `droppedResponses` に受け、通ったときの `normalized` の先頭に積む（初回で
 * 通ったときと同じ並び。Issue #980）。捨てた位置は 1 回目の拒否の記録にだけ添える
 */
async function rewriteFailedRequirements(
  input: MappingInput,
  maxOutputTokens: number,
  previous: Record<string, unknown>,
  first: Extract<FirstCheck, { readonly kind: "rewrite" }>,
  tally: ReferenceTally,
  rejectionResponse: unknown = previous,
  droppedResponses: readonly MappingNormalization[] = [],
  droppedResponsePositions: readonly number[] = [],
): Promise<MappingOutcome> {
  const rewrite = first.groups.map((group) => group.requirementId);
  const counts: MappingRewriteCounts = { rewritten: rewrite.length, kept: input.list.requirements.length - rewrite.length };
  const reject = (attempt: number, response: unknown, problems: readonly Problem[], positions: readonly number[] = []): void =>
    input.onRejected?.({
      kind: "shape",
      round: 1,
      attempt,
      response,
      problems: withReference(problems, "response"),
      rewrite: counts,
      ...(positions.length === 0 ? {} : { droppedResponsePositions: positions }),
    });
  reject(1, rejectionResponse, first.problems, droppedResponsePositions);
  // 形が合わなかったので 1 回だけやり直す。この**やり直し**を共通の口へ告げる（窓口の形のやり直しと同じ数え方。Issue #446）
  input.gateway.noteRetry("shape");
  const accepted = (input.acceptedParts?.requirements.length ?? 0) > 0;
  const rewriteRequest = buildStructuredRequest({
    rules: ruleTexts(mappingRewriteRuleDefinitionsOf(input.ledger, accepted)),
    documents: input.documents,
    data: buildRewriteData(input, previous, first.groups),
    schemaName: MAPPING_SCHEMA_NAME,
    schema: mappingSchemaOf(input.ledger),
    maxOutputTokens,
  });
  const answer = await callStructuredChecked(input.gateway, { request: rewriteRequest, check: (output) => ({ ok: true, value: output }) });
  if (!answer.ok) return { ok: false, failure: answer.failure, references: tally.counts };
  const output = answer.output;
  const skeleton = skeletonProblems(output);
  if (skeleton.length > 0) {
    reportC2(input.onStopDiagnostic, c2StopDiagnostic({ round: 1, phase: "rewrite", attempt: 2, problems: skeleton }));
    reject(2, output, skeleton);
    return { ok: false, failure: { kind: "malformed", attempts: STEP_ATTEMPTS, problems: skeleton }, references: tally.counts };
  }
  // 参照の照合の数は実際の応答（書き直した k 件）を数える（保持した要件を新たな応答として数えない）
  countMappingReferences(input.list, input.rows, output, tally);
  const mismatch = checkRewriteResponse(rewrite, output as Record<string, unknown>);
  if (mismatch.length > 0) {
    reportC2(input.onStopDiagnostic, c2StopDiagnostic({ round: 1, phase: "rewrite", attempt: 2, problems: mismatch }));
    reject(2, output, mismatch);
    return { ok: false, failure: { kind: "unmet", attempts: STEP_ATTEMPTS, problems: mismatch }, references: tally.counts };
  }
  const merged = mergeRewrite(input.list, previous, rewrite, output as Record<string, unknown>);
  // 合併した写像に C2' を全部掛ける（孤立行・網羅・重複を含む。初回と同じ検査）
  const inspected = (input.inspect ?? inspectMappingSourced)(
    input.list,
    input.rows,
    merged,
    input.documents,
    input.ledger,
    input.acceptedParts?.basis,
  );
  if (!inspected.ok) {
    reportC2(input.onStopDiagnostic, c2RecordOf("merged", 1, null, inspected));
    reject(2, merged, inspected.problems);
    return { ok: false, failure: { kind: "unmet", attempts: STEP_ATTEMPTS, problems: inspected.problems }, references: tally.counts };
  }
  return {
    ok: true,
    value: {
      table: inspected.table,
      tableSha256: await nameTableSha256(inspected.table),
      response: merged,
      normalized: [...droppedResponses, ...inspected.normalized],
    },
    references: tally.counts,
  };
}

/** 初回の束の 1 つの結果（raw の応答か段の失敗か例外。Issue #736） */
type MappingBundleResult =
  | { readonly kind: "ok"; readonly output: unknown }
  | { readonly kind: "failed"; readonly failure: StageFailure }
  | { readonly kind: "thrown"; readonly error: unknown };

/** 合併した候補の entry の出どころ（どの束の何番目の entry か。0 から。Issue #736） */
interface MappingBundleOrigin {
  readonly bundle: number;
  readonly index: number;
}

/**
 * 初回の束の raw を一覧の順（束の順）に合併する（純粋。Issue #736）。束の応答の entry を書き換えず・捨てず・補わずに並べ、合併した
 * 候補の各 entry の出どころ（`origins`）を同じ並びで返す。骨組みが合わない束（写像でない・`requirements` が並びでない）の entry は
 * 候補に入らず、その束の問題（欄は `bundles[b]…`）になる。entry が写像でない問題は、合併した候補の位置（`requirements[j]`）で返す
 */
export function mergeMappingBundles(outputs: readonly unknown[]): {
  readonly candidate: { readonly requirements: readonly unknown[] };
  readonly origins: readonly MappingBundleOrigin[];
  readonly skeleton: readonly Problem[];
} {
  const requirements: unknown[] = [];
  const origins: MappingBundleOrigin[] = [];
  const skeleton: Problem[] = [];
  outputs.forEach((output, bundle) => {
    const problems = isRecord(output) && Array.isArray(output["requirements"]) ? [] : skeletonProblems(output);
    if (problems.length > 0) {
      const head = `bundles[${String(bundle)}]`;
      skeleton.push(...problems.map((problem) => ({ ...problem, field: problem.field === "" ? head : `${head}.${problem.field}` })));
      return;
    }
    ((output as Record<string, unknown>)["requirements"] as readonly unknown[]).forEach((entry, index) => {
      requirements.push(entry);
      origins.push({ bundle, index });
    });
  });
  const candidate = { requirements };
  skeleton.push(...skeletonProblems(candidate));
  return { candidate, origins, skeleton };
}

/**
 * 束の応答が、一覧にあるがその束のほかの要件を書いた entry（純粋。Issue #736）。欄は合併した候補の位置。一覧に無い ID・重複は
 * C2' が見る（ここでは数えない）。束のほかの要件を書いた entry は帰属させない（ほかの束が欠いた要件を補ったことにしない）
 */
export function outsideBundleProblems(
  list: RequirementList,
  bundles: readonly (readonly string[])[],
  candidate: { readonly requirements: readonly unknown[] },
  origins: readonly MappingBundleOrigin[],
): readonly Problem[] {
  const listed = new Set(list.requirements.map((requirement) => requirement.id));
  return candidate.requirements.flatMap((entry, index) => {
    const id = isRecord(entry) ? entry["requirementId"] : undefined;
    const origin = origins[index];
    if (typeof id !== "string" || !listed.has(id) || origin === undefined || (bundles[origin.bundle] ?? []).includes(id)) return [];
    return [{ field: `requirements[${String(index)}].requirementId`, message: MAPPING_BUNDLE_MESSAGES.outside }];
  });
}

/** 合併の候補の entry の要件 ID（写像でなければ undefined。N-map-04 が使う。Issue #975） */
const candidateRequirementIdOf = (entry: unknown): string | undefined =>
  isRecord(entry) && typeof entry["requirementId"] === "string" ? entry["requirementId"] : undefined;

/**
 * 束の応答のうち、束の外の要件を書いた entry を候補から外す（純粋。N-map-04。Issue #975）。一覧にあり、その束の要件でない
 * 要件の entry を、**持ち主の束**の応答にその要件がちょうど 1 件あり、**書いた束**にもその要件がちょうど 1 件あるときだけ外す。
 * 持ち主の束に無い・持ち主の束で重なる・一覧に無い ID・同じ束の中の重なりは外さない（今までどおり C2' と帰属が落とす）。
 * 捨てた応答は要件ごとに `normalized` の N-map-04 の件に数え、`droppedResponsePositions` に捨てた位置（捨てる前の候補の
 * `requirements` の添字の並び。昇順）を返す（Issue #980）
 */
export function dropOutsideBundleResponses(
  list: RequirementList,
  bundles: readonly (readonly string[])[],
  candidate: { readonly requirements: readonly unknown[] },
  origins: readonly MappingBundleOrigin[],
): {
  readonly candidate: { readonly requirements: readonly unknown[] };
  readonly origins: readonly MappingBundleOrigin[];
  readonly normalized: readonly MappingNormalization[];
  readonly droppedResponsePositions: readonly number[];
} {
  const listed = new Set(list.requirements.map((requirement) => requirement.id));
  const ownerOf = new Map<string, number>();
  bundles.forEach((ids, bundle) => ids.forEach((id) => ownerOf.set(id, bundle)));
  // 要件 ID と束ごとの entry の数（同じ束の中の重なりを見る）
  const counts = new Map<string, Map<number, number>>();
  candidate.requirements.forEach((entry, index) => {
    const id = candidateRequirementIdOf(entry);
    const origin = origins[index];
    if (id === undefined || origin === undefined) return;
    const byBundle = counts.get(id) ?? new Map<number, number>();
    byBundle.set(origin.bundle, (byBundle.get(origin.bundle) ?? 0) + 1);
    counts.set(id, byBundle);
  });
  const dropped = new Set<number>();
  candidate.requirements.forEach((entry, index) => {
    const id = candidateRequirementIdOf(entry);
    const origin = origins[index];
    if (id === undefined || origin === undefined || !listed.has(id)) return;
    if ((bundles[origin.bundle] ?? []).includes(id)) return;
    const owner = ownerOf.get(id);
    if (owner === undefined) return;
    if ((counts.get(id)?.get(owner) ?? 0) !== 1) return;
    if ((counts.get(id)?.get(origin.bundle) ?? 0) !== 1) return;
    dropped.add(index);
  });
  if (dropped.size === 0) return { candidate, origins, normalized: [], droppedResponsePositions: [] };
  const requirements: unknown[] = [];
  const keptOrigins: MappingBundleOrigin[] = [];
  const droppedByRequirement = new Map<string, number>();
  candidate.requirements.forEach((entry, index) => {
    const origin = origins[index] as MappingBundleOrigin;
    if (!dropped.has(index)) {
      requirements.push(entry);
      keptOrigins.push(origin);
      return;
    }
    const id = candidateRequirementIdOf(entry) as string;
    droppedByRequirement.set(id, (droppedByRequirement.get(id) ?? 0) + 1);
  });
  const normalized = [...droppedByRequirement].map(([requirementId, droppedResponses]) => ({
    requirementId,
    rule: "N-map-04" as const,
    targetId: null,
    removedRowIds: [],
    droppedResponses,
  }));
  return {
    candidate: { requirements },
    origins: keptOrigins,
    normalized,
    droppedResponsePositions: [...dropped],
  };
}

/**
 * 全体の作り直しの要求（Issue #736）。今の規則・全要件の初回の要求の `input` の末尾へ、共通の窓口の形のやり直しと同じ形で「前回の
 * 応答」→「前回の形の問題」の 2 塊を足す（前置き・schema・出力の上限は初回の要求と同じ）
 */
function withRebuildData(request: LlmStructuredRequest, previous: unknown, problems: readonly Problem[]): LlmStructuredRequest {
  const rows = problems.map((problem) => ({
    field: problem.field,
    ...(problem.code === undefined ? {} : { code: problem.code }),
    message: problem.message,
  }));
  return {
    ...request,
    input: `${request.input}\n<data name="${PREVIOUS_RESPONSE_DATA_NAME}">\n${rawResponseText(previous)}\n</data>\n<data name="${SHAPE_PROBLEMS_DATA_NAME}">\n${serializeJson(rows)}\n</data>`,
  };
}

/**
 * 初回を束に分けた C2（Issue #736。方法論 03 の H5・H4）。
 *   1. 束ごとに 1 要求（束の規則・その束の要件の一覧・ほかのデータは全部）を `V12_T2_BUNDLE.concurrency` 本まで同時に呼ぶ。束ごとに
 *      形のやり直しをしない（共通の口の形の検査は通すだけ）。通信や門の失敗・例外があれば、全部の束の終わりを待ってから、一覧の順で
 *      最初に落ちた束の失敗を返す（形の書き直しへ進まない）
 *   2. 全部の束の raw を一覧の順に合併した候補に C2' を全部掛ける（整える手を含む。束の段階では掛けない）
 *   3. 問題が全部要件へ帰属できれば、その要件の和集合だけを今の部分の書き直しで 1 要求。帰属できない問題（骨組み・一覧に無い ID・
 *      重複・孤立行・束のほかの要件）が 1 つでもあれば、全要件を今の規則で 1 要求で作り直す。どちらも新たな形のやり直しを足さない
 */
async function runBundledMapping(
  input: MappingInput,
  bundles: readonly (readonly string[])[],
  tally: ReferenceTally,
): Promise<MappingOutcome> {
  const { ledger } = input;
  const maxOutputTokens = input.gateway.maxOutputTokens("name-table");
  const bundleRules = ruleTexts(mappingBundleRuleDefinitionsOf(ledger, (input.acceptedParts?.requirements.length ?? 0) > 0));
  const schema = mappingSchemaOf(ledger);
  const callBundle = async (bundle: number): Promise<MappingBundleResult> => {
    const ids = new Set(bundles[bundle] ?? []);
    const list: RequirementList = { ...input.list, requirements: input.list.requirements.filter((requirement) => ids.has(requirement.id)) };
    const request = buildStructuredRequest({
      rules: bundleRules,
      documents: input.documents,
      data: buildData({ ...input, list }),
      schemaName: MAPPING_SCHEMA_NAME,
      schema,
      maxOutputTokens,
    });
    const answer = await callStructuredChecked(input.gateway, { request, check: (output) => ({ ok: true, value: output }) });
    return answer.ok ? { kind: "ok", output: answer.output } : { kind: "failed", failure: answer.failure };
  };
  const results: (MappingBundleResult | undefined)[] = bundles.map(() => undefined);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < bundles.length) {
      const bundle = next;
      next += 1;
      let result: MappingBundleResult;
      try {
        result = await callBundle(bundle);
      } catch (error) {
        result = { kind: "thrown", error };
      }
      results[bundle] = result;
    }
  };
  const concurrency = input.bundleConcurrency ?? V12_T2_BUNDLE.concurrency;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, bundles.length)) }, worker));
  // 一覧の順で最初に落ちた束（例外を含む）を段の結果にする（完了の順に依らない。ほかの束の応答を採らない）
  const outputs: unknown[] = [];
  for (const result of results) {
    if (result === undefined) throw new Error("前提が壊れた：束の結果が無い");
    if (result.kind === "thrown") throw result.error;
    if (result.kind === "failed") return { ok: false, failure: result.failure, references: tally.counts };
    outputs.push(result.output);
  }
  const { candidate: merged, origins: mergedOrigins, skeleton } = mergeMappingBundles(outputs);
  if (skeleton.length > 0) return rebuildAllRequirements(input, maxOutputTokens, merged, skeleton, tally);
  // N-map-04：束の外の応答を、持ち主の束の応答がちょうど 1 件あるときだけ候補から外す（旗 v12.ids の C2 だけ。Issue #975）。
  // 判別は ids の見方だけが持つ `t1IdsRuleTexts` で行う（ids off の v1.2 も台帳は渡る）
  const idsOn = ledger?.t1IdsRuleTexts !== undefined;
  const { candidate, origins, normalized: droppedResponses, droppedResponsePositions } = idsOn
    ? dropOutsideBundleResponses(input.list, bundles, merged, mergedOrigins)
    : { candidate: merged, origins: mergedOrigins, normalized: [] as const, droppedResponsePositions: [] as const };
  countMappingReferences(input.list, input.rows, candidate, tally);
  const inspected = (input.inspect ?? inspectMappingSourced)(
    input.list,
    input.rows,
    candidate,
    input.documents,
    ledger,
    input.acceptedParts?.basis,
  );
  const outside = outsideBundleProblems(input.list, bundles, candidate, origins);
  if (inspected.ok && outside.length === 0) {
    return {
      ok: true,
      value: {
        table: inspected.table,
        tableSha256: await nameTableSha256(inspected.table),
        response: candidate,
        normalized: [...droppedResponses, ...inspected.normalized],
      },
      references: tally.counts,
    };
  }
  const problems = [...(inspected.ok ? [] : inspected.problems), ...outside];
  // 束の合併の検査の拒否を 1 件残す（所属の不備は発生側の分類。束の外の問題は `other`。Issue #898）
  if (!inspected.ok) {
    reportC2(
      input.onStopDiagnostic,
      c2StopDiagnostic({
        round: 1,
        phase: "initial",
        attempt: null,
        problems,
        classifications: [
          ...(inspected.classifications ?? inspected.problems.map((): C2ProblemClass => "other")),
          ...outside.map((): C2ProblemClass => "other"),
        ],
        positions: [...(inspected.positions ?? inspected.problems.map(() => null)), ...outside.map(() => null)],
      }),
    );
  }
  const groups = inspected.ok || outside.length > 0 ? null : attributeMappingProblems(input.list, candidate, inspected).groups;
  if (groups !== null) {
    return rewriteFailedRequirements(input, maxOutputTokens, candidate, { kind: "rewrite", problems, groups }, tally, merged, droppedResponses, droppedResponsePositions);
  }
  return rebuildAllRequirements(input, maxOutputTokens, candidate, problems, tally, merged, droppedResponsePositions);
}

/**
 * 初回の束の合併に帰属できない問題があったときの全体の作り直し（Issue #736）。今の規則・全要件の初回の要求に前回の応答（合併した
 * 候補）と問題を足して 1 回だけ呼ぶ（形の再試行として共通の口へ告げる。共通の窓口の形のやり直しと同じ数え方）。最後の応答の骨組みが
 * 合わなければ `malformed`、C2' に落ちれば `unmet`（どちらも試行 2。追加の要求をしない）。束の合併から進んだ回は、N-map-04 で
 * 捨てた応答の位置を 1 回目の拒否の記録に添える（Issue #980）
 */
async function rebuildAllRequirements(
  input: MappingInput,
  maxOutputTokens: number,
  previous: { readonly requirements: readonly unknown[] },
  problems: readonly Problem[],
  tally: ReferenceTally,
  rejectionResponse: unknown = previous,
  droppedResponsePositions: readonly number[] = [],
): Promise<MappingOutcome> {
  const reject = (attempt: number, response: unknown, rejected: readonly Problem[], positions: readonly number[] = []): void =>
    input.onRejected?.({
      ...(shapeRejectedCandidate(1, { attempt, output: response, problems: rejected }) as MappingRejectedCandidate),
      ...(positions.length === 0 ? {} : { droppedResponsePositions: positions }),
    });
  reject(1, rejectionResponse, problems, droppedResponsePositions);
  input.gateway.noteRetry("shape");
  const request = withRebuildData({ ...mappingWholeRequestOf(input), maxOutputTokens }, previous, problems);
  const answer = await callStructuredChecked(input.gateway, { request, check: (output) => ({ ok: true, value: output }) });
  if (!answer.ok) return { ok: false, failure: answer.failure, references: tally.counts };
  const output = answer.output;
  const skeleton = skeletonProblems(output);
  if (skeleton.length > 0) {
    reportC2(input.onStopDiagnostic, c2StopDiagnostic({ round: 1, phase: "rebuild", attempt: 2, problems: skeleton }));
    reject(2, output, skeleton);
    return { ok: false, failure: { kind: "malformed", attempts: STEP_ATTEMPTS, problems: skeleton }, references: tally.counts };
  }
  countMappingReferences(input.list, input.rows, output, tally);
  const inspected = (input.inspect ?? inspectMappingSourced)(
    input.list,
    input.rows,
    output as Record<string, unknown>,
    input.documents,
    input.ledger,
    input.acceptedParts?.basis,
  );
  if (!inspected.ok) {
    reportC2(input.onStopDiagnostic, c2RecordOf("rebuild", 1, 2, inspected));
    reject(2, output, inspected.problems);
    return { ok: false, failure: { kind: "unmet", attempts: STEP_ATTEMPTS, problems: inspected.problems }, references: tally.counts };
  }
  return {
    ok: true,
    value: { table: inspected.table, tableSha256: await nameTableSha256(inspected.table), response: output, normalized: inspected.normalized },
    references: tally.counts,
  };
}

/**
 * C3 の拒否のあとの 2 回目（Issue #661。方法論 03 の H3・H4）。C3 が拒否した要件だけを書き直させ（部分専用の規則・前回の写像・拒否・
 * 印・書き直す要件。schema と前置きの文書は初回と同じ）、1 回だけ呼ぶ（形の再試行は無い。08 §4.1）。応答の要件 ID の集合を照らし、
 * 前回の写像の残りの要件（バイト列で同じ）と一覧の順に合併して C2' を全部掛ける。どこかで落ちれば追加の要求なく `unmet`
 * （`attempts` 1。骨組みの崩れも直す前と同じく `unmet`）
 */
async function rewriteRejectedRequirements(
  input: MappingInput,
  previous: MappingPrevious,
  tally: ReferenceTally,
): Promise<MappingOutcome> {
  const rewrite = rejectedRequirementIds(input.list, previous.rejections);
  const counts: MappingRewriteCounts = { rewritten: rewrite.length, kept: input.list.requirements.length - rewrite.length };
  const unmet = (response: unknown, problems: readonly Problem[]): MappingOutcome => {
    input.onRejected?.({ kind: "shape", round: 2, attempt: 1, response, problems: withReference(problems, "response"), rewrite: counts });
    return { ok: false, failure: { kind: "unmet", attempts: 1, problems }, references: tally.counts };
  };
  const request = buildStructuredRequest({
    rules: ruleTexts(mappingRewriteRuleDefinitionsOf(input.ledger, (input.acceptedParts?.requirements.length ?? 0) > 0)),
    documents: input.documents,
    data: buildRejectedRewriteData(input, rewrite),
    schemaName: MAPPING_SCHEMA_NAME,
    schema: mappingSchemaOf(input.ledger),
    maxOutputTokens: input.gateway.maxOutputTokens("name-table"),
  });
  const answer = await callStructuredChecked(input.gateway, { request, check: (output) => ({ ok: true, value: output }) });
  if (!answer.ok) return { ok: false, failure: answer.failure, references: tally.counts };
  const output = answer.output;
  const skeleton = skeletonProblems(output);
  if (skeleton.length > 0) {
    reportC2(input.onStopDiagnostic, c2StopDiagnostic({ round: 2, phase: "rewrite", attempt: 1, problems: skeleton }));
    return unmet(output, skeleton);
  }
  // 参照の照合の数は実際の応答（書き直した k 件）を数える（保持した要件を新たな応答として数えない）
  countMappingReferences(input.list, input.rows, output, tally);
  const mismatch = checkRewriteResponse(rewrite, output as Record<string, unknown>);
  if (mismatch.length > 0) {
    reportC2(input.onStopDiagnostic, c2StopDiagnostic({ round: 2, phase: "rewrite", attempt: 1, problems: mismatch }));
    return unmet(output, mismatch);
  }
  const merged = mergeRewrite(input.list, previous.response as Record<string, unknown>, rewrite, output as Record<string, unknown>);
  // 合併した写像に C2' を全部掛ける（孤立行・網羅・重複を含む。初回と同じ検査）
  const inspected = (input.inspect ?? inspectMappingSourced)(
    input.list,
    input.rows,
    merged,
    input.documents,
    input.ledger,
    input.acceptedParts?.basis,
  );
  if (!inspected.ok) {
    reportC2(input.onStopDiagnostic, c2RecordOf("merged", 2, null, inspected));
    return unmet(merged, inspected.problems);
  }
  return {
    ok: true,
    value: { table: inspected.table, tableSha256: await nameTableSha256(inspected.table), response: merged, normalized: inspected.normalized },
    references: tally.counts,
  };
}
