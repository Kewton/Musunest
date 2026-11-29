// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoredJob } from "../../server/store";
import { CONFIRM_CATEGORY_LABELS, buildJobView } from "../../server/view";
import type { JobView, PublishSuccessRecord } from "../../shared/api";
import { ResultPage } from "./ResultPage";

afterEach(cleanup);

const SHA = "abcdef0123456789".repeat(4);

/**
 * サーバーの分類をそのまま画面へ通すための、偽のジョブ（Issue #996）。
 * 分類は `stopReasonCodes` から `buildJobView` が決める。
 */
const makeStoredJob = (overrides: Partial<StoredJob> = {}): StoredJob => ({
  id: "job-1",
  request: "一覧を作りたい",
  state: "stopped",
  stopReason: "cannot-confirm",
  stopReasonCodes: [],
  createdAt: 1,
  updatedAt: 2,
  answerDeadlineAt: null,
  question: null,
  turns: [],
  confirmation: null,
  progress: null,
  result: null,
  reservedUsd: 2,
  estimatedUsd: 0.05,
  spentUsd: null,
  note: null,
  ...overrides,
});

const baseJob: JobView = {
  id: "job-1",
  request: "一覧を作りたい",
  state: "result",
  stateLabel: "結果",
  stopReason: null,
  stopReasonLabel: null,
  question: null,
  confirmation: null,
  progress: null,
  result: null,
  createdAt: 1,
  updatedAt: 2,
};

const fullJob: JobView = {
  ...baseJob,
  result: { verdict: "full", verdictLabel: "すべて満たしました", content: ["依頼どおりに作りました。"] },
};

const partialJob: JobView = {
  ...baseJob,
  manifestSha256: SHA,
  partial: {
    built: ["一覧を新しい順に並べる"],
    missing: [{ what: "写真の添付", alternative: "題名に写真の名前を書く" }],
    decided: ["画面の名前は「一覧」にする"],
  },
  result: { verdict: "partial", verdictLabel: "一部だけ満たしました", content: ["一覧を新しい順に並べる"] },
};

const published: PublishSuccessRecord = {
  ok: true,
  instanceId: "studio-20261111123456",
  level: "L2",
  manifestSha256: SHA,
  path: "/apps/studio-20261111123456",
};

const renderResult = (overrides: Partial<Parameters<typeof ResultPage>[0]> = {}) =>
  render(
    <ResultPage
      job={fullJob}
      onPublish={() => {}}
      onApprove={() => {}}
      onRetry={() => {}}
      {...overrides}
    />,
  );

describe("ResultPage（full）", () => {
  it("結果と公開のボタンを出す", () => {
    renderResult();
    expect(screen.getByText("すべて満たしました")).toBeTruthy();
    expect(screen.getByText("依頼どおりに作りました。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "公開する" })).toBeTruthy();
  });

  it("SHA のある full は今までどおり「公開する」を出す", () => {
    renderResult({ job: { ...fullJob, manifestSha256: SHA, publishable: true } });
    expect(screen.getByRole("button", { name: "公開する" })).toBeTruthy();
  });

  it("公開できない full では「公開する」を出さず、その旨の 1 行を出す", () => {
    const notPublishable: JobView = {
      ...fullJob,
      manifestSha256: null,
      publishable: false,
    };
    renderResult({ job: notPublishable });

    expect(screen.queryByRole("button", { name: "公開する" })).toBeNull();
    expect(screen.getByText("この結果は公開の対象ではありません")).toBeTruthy();
  });

  it("公開済みならインスタンス ID と「開いて試す」を出す", () => {
    renderResult({ publish: published, origin: "https://staging.example" });
    expect(screen.getByText("studio-20261111123456")).toBeTruthy();
    const link = screen.getByRole("link", { name: "開いて試す" }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://staging.example/apps/studio-20261111123456");
  });

  it("HTML に埋めたオリジンが無ければ「開いて試す」を出さない", () => {
    renderResult({ publish: published, origin: null });
    expect(screen.getByText("studio-20261111123456")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "開いて試す" })).toBeNull();
  });
});

describe("ResultPage（partial）", () => {
  it("了承の前は公開のボタンが無く、SHA をそのまま了承へ渡す", () => {
    const onApprove = vi.fn();
    renderResult({ job: partialJob, onApprove });

    expect(screen.queryByRole("button", { name: "公開する" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "了承して公開する" }));
    expect(onApprove).toHaveBeenCalledWith(SHA);
  });

  it("了承のあとは公開のボタンを出す", () => {
    renderResult({ job: partialJob, approved: true });
    expect(screen.getByRole("button", { name: "公開する" })).toBeTruthy();
  });
});

describe("ResultPage（none・差し戻し・時間切れ）", () => {
  const noneJob: JobView = {
    ...baseJob,
    result: { verdict: "none", verdictLabel: "作れませんでした", content: ["写真を扱うものは作れません。"] },
  };

  it("none は理由と「依頼を直してやり直す」を出す", () => {
    const onRetry = vi.fn();
    renderResult({ job: noneJob, onRetry });
    expect(screen.getByText("作れませんでした")).toBeTruthy();
    expect(screen.getByText("写真を扱うものは作れません。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "依頼を直してやり直す" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("差し戻しは理由と「依頼を直してやり直す」を出す", () => {
    const sentBack: JobView = {
      ...baseJob,
      state: "sent-back",
      stateLabel: "差し戻し",
      result: null,
    };
    renderResult({ job: sentBack });
    expect(screen.getByText("工場が、もう一度聞き直したいと返しました。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "依頼を直してやり直す" })).toBeTruthy();
  });

  it("時間切れは理由と「依頼を直してやり直す」を出す", () => {
    const timeout: JobView = {
      ...baseJob,
      state: "stopped",
      stateLabel: "止めた",
      stopReason: "timeout",
      stopReasonLabel: "時間切れ",
      result: null,
    };
    renderResult({ job: timeout });
    expect(screen.getByText("時間切れ")).toBeTruthy();
    expect(screen.getByRole("button", { name: "依頼を直してやり直す" })).toBeTruthy();
  });

  it("要件を固めきれなかった走りは、分類と直し方を出し、「工場の失敗」を出さない", () => {
    const cannotConfirm: JobView = {
      ...baseJob,
      state: "stopped",
      stateLabel: "止めた",
      stopReason: "cannot-confirm",
      stopReasonLabel: "要件を固めきれませんでした",
      stopReasonCategory: "質問の回数の中で決めきれないことが残りました",
      result: null,
    };
    renderResult({ job: cannotConfirm });

    expect(screen.getByText("要件を固めきれませんでした")).toBeTruthy();
    expect(screen.getByText(/質問の回数の中で決めきれないことが残りました/)).toBeTruthy();
    expect(screen.getByText(/決めてほしいことを依頼に書き足すと、固めやすくなります。/)).toBeTruthy();
    expect(screen.queryByText("工場の失敗")).toBeNull();
    expect(screen.getByRole("button", { name: "依頼を直してやり直す" })).toBeTruthy();
  });

  it("こちらの処理が途中で失敗した走りは、「依頼に書き足す」を出さず、直しは要らないと出す（Issue #996）", () => {
    const ourFailure: JobView = {
      ...baseJob,
      state: "stopped",
      stateLabel: "止めた",
      stopReason: "cannot-confirm",
      stopReasonLabel: "要件を固めきれませんでした",
      stopReasonCategory: "こちらの処理が途中で失敗しました",
      result: null,
    };
    const { container } = renderResult({ job: ourFailure });

    expect(screen.getByText(/こちらの処理が途中で失敗しました/)).toBeTruthy();
    expect(screen.getByText(/依頼を直す必要はありません。もう一度お試しください。/)).toBeTruthy();
    expect(screen.queryByText(/決めてほしいことを依頼に書き足すと、固めやすくなります。/)).toBeNull();
    expect(container.textContent ?? "").not.toContain("依頼に書き足す");
    expect(container.textContent ?? "").not.toContain("judge-call-failed");
  });

  it("こちらの処理が途中で失敗した走りでは、やり直しのボタンも依頼の修正を促さない（Issue #996）", () => {
    const ourFailure: JobView = {
      ...baseJob,
      state: "stopped",
      stateLabel: "止めた",
      stopReason: "cannot-confirm",
      stopReasonLabel: "要件を固めきれませんでした",
      stopReasonCategory: "こちらの処理が途中で失敗しました",
      result: null,
    };
    renderResult({ job: ourFailure });

    expect(screen.queryByRole("button", { name: "依頼を直してやり直す" })).toBeNull();
    expect(screen.getByRole("button", { name: "同じ依頼を開く" })).toBeTruthy();
  });

  it("分類 1〜4 のボタンは今までどおり「依頼を直してやり直す」を出す（Issue #996）", () => {
    for (const category of [
      CONFIRM_CATEGORY_LABELS[1],
      CONFIRM_CATEGORY_LABELS[2],
      CONFIRM_CATEGORY_LABELS[3],
      CONFIRM_CATEGORY_LABELS[4],
    ]) {
      renderResult({
        job: {
          ...baseJob,
          state: "stopped",
          stateLabel: "止めた",
          stopReason: "cannot-confirm",
          stopReasonLabel: "要件を固めきれませんでした",
          stopReasonCategory: category,
          result: null,
        },
      });

      expect(screen.getByRole("button", { name: "依頼を直してやり直す" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "同じ依頼を開く" })).toBeNull();
      cleanup();
    }
  });

  it("サーバーが返した分類 0 を描画すると、案内もボタンも依頼の修正を求めない（Issue #996）", () => {
    // サーバーの符号の表・優先順位・文をそのまま通す。固定の文を渡すと、
    // サーバーのラベルだけを変える変異をこの描画試験が拾えない。
    const ourFailure = buildJobView(makeStoredJob({ stopReasonCodes: ["judge-call-failed"] }), 20_000);
    const { container } = renderResult({ job: ourFailure });

    expect(ourFailure.stopReasonCategory).toBe(CONFIRM_CATEGORY_LABELS[0]);
    expect(screen.getByText(/依頼を直す必要はありません。もう一度お試しください。/)).toBeTruthy();
    expect(screen.queryByText(/決めてほしいことを依頼に書き足すと、固めやすくなります。/)).toBeNull();
    expect(screen.getByRole("button", { name: "同じ依頼を開く" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "依頼を直してやり直す" })).toBeNull();
    expect(container.textContent ?? "").not.toContain("依頼に書き足す");
  });

  it("サーバーの分類 0 がほかの符号と並んでも、画面はこちらの失敗として出す（Issue #996）", () => {
    const mixed = buildJobView(
      makeStoredJob({ stopReasonCodes: ["question-limit", "judge-call-failed"] }),
      20_000,
    );
    renderResult({ job: mixed });

    expect(mixed.stopReasonCategory).toBe(CONFIRM_CATEGORY_LABELS[0]);
    expect(screen.getByText(/依頼を直す必要はありません。もう一度お試しください。/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "同じ依頼を開く" })).toBeTruthy();
  });

  it("サーバーの分類 1〜4 を描画すると、今までどおり依頼の修正を促す（Issue #996）", () => {
    const cases: readonly (readonly [readonly string[], string])[] = [
      [["question-limit"], CONFIRM_CATEGORY_LABELS[1]],
      [["not-stated"], CONFIRM_CATEGORY_LABELS[2]],
      [["quote-not-found"], CONFIRM_CATEGORY_LABELS[3]],
      [[], CONFIRM_CATEGORY_LABELS[4]],
    ];
    for (const [codes, expected] of cases) {
      const job = buildJobView(makeStoredJob({ stopReasonCodes: codes }), 20_000);
      renderResult({ job });

      expect(job.stopReasonCategory).toBe(expected);
      expect(screen.getByText(/決めてほしいことを依頼に書き足すと、固めやすくなります。/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "依頼を直してやり直す" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "同じ依頼を開く" })).toBeNull();
      cleanup();
    }
  });

  it("画面が写している分類の文は、サーバの分類の文と同じ（Issue #996）", () => {
    expect(CONFIRM_CATEGORY_LABELS[0]).toBe("こちらの処理が途中で失敗しました");
  });
});

describe("ResultPage の文言", () => {
  it("宣言の用語・要件の ID の形・32 桁の 16 進を出さない", () => {
    const { container } = renderResult({ job: partialJob });
    const text = (container.textContent ?? "").toLowerCase();
    for (const word of ["entity", "computed", "view", "action"]) {
      expect(text).not.toContain(word);
    }
    expect(container.textContent ?? "").not.toMatch(/\b[RI]\d+\b/u);
    expect(container.textContent ?? "").not.toMatch(/\b[0-9a-f]{32}\b/u);
  });
});
