// SPDX-License-Identifier: Apache-2.0
// Plan v3 cleanup: the run-error gate reason, run notes (warnings) in the
// result and the review, the read job's cache trusting only our bot logins,
// and the output-token parameter for OpenAI reasoning models.
import { describe, expect, it } from "vitest";
import { createSentinelCache, decide } from "../../src/gate/index.js";
import { renderRoundSentinel } from "../../src/memory/index.js";
import { renderReview, validateReviewResult } from "../../src/output/index.js";
import {
  hasLiveActionsCommand,
  hasLiveMention,
} from "../../src/eval/detect.js";
import { errorResult } from "../../src/entry/review.js";
import { outputTokensParam } from "../../src/models/adapters.js";
import type { GitHubReader, ReviewRecord } from "../../src/github/index.js";
import { BASE, HEAD, KEY, MB, result } from "../helpers/fixtures.js";

describe("run-error gate reason", () => {
  it("is neutral, names the stage, and never passes", () => {
    const g = decide({
      findings: [],
      failures: [{ kind: "run-error", stage: "GitHubHttpError" }],
    });
    expect(g.conclusion).toBe("neutral");
    expect(g.summary).toContain("GitHubHttpError");
  });

  it("errorResult uses run-error with the error's class name, never its message", () => {
    const e = new TypeError("secret detail sk-xyz");
    const r = errorResult("o/r", 7, HEAD, BASE, e);
    expect(r.gate.conclusion).toBe("neutral");
    expect(r.gate.reasons).toEqual([{ kind: "run-error", stage: "TypeError" }]);
    expect(JSON.stringify(r)).not.toContain("secret detail");
  });

  it("errorResult refuses a strange error name", () => {
    const e = new Error("x");
    e.name = "<img src=x>";
    const r = errorResult("o/r", 7, HEAD, BASE, e);
    expect(r.gate.reasons).toEqual([{ kind: "run-error", stage: "Error" }]);
  });

  it("the artifact validator accepts run-error and refuses it without a stage", () => {
    const ok = result({
      gate: decide({
        findings: [],
        failures: [{ kind: "run-error", stage: "Error" }],
      }),
    });
    expect(validateReviewResult(JSON.parse(JSON.stringify(ok))).ok).toBe(true);
    const bad = JSON.parse(JSON.stringify(ok));
    bad.gate.reasons = [{ kind: "run-error" }];
    expect(validateReviewResult(bad).ok).toBe(false);
  });
});

describe("run notes (warnings)", () => {
  it("are optional, validated, and rendered as one-line text", () => {
    const r = result({
      warnings: ["newest-hunks hint unavailable this round"],
    });
    expect(validateReviewResult(JSON.parse(JSON.stringify(r))).ok).toBe(true);
    const { body } = renderReview(r);
    expect(body).toContain("### Notes on this run");
    expect(body).toContain("newest-hunks hint unavailable this round");
  });

  it("an older artifact without warnings still validates and renders no notes", () => {
    const r = result();
    expect("warnings" in r).toBe(false);
    expect(validateReviewResult(JSON.parse(JSON.stringify(r))).ok).toBe(true);
    expect(renderReview(r).body).not.toContain("Notes on this run");
  });

  it("refuses too many, too long or non-string notes", () => {
    for (const warnings of [
      Array.from({ length: 21 }, (_, i) => `w${i}`),
      ["x".repeat(301)],
      [7],
      "not a list",
    ]) {
      const r = JSON.parse(JSON.stringify(result()));
      r.warnings = warnings;
      expect(validateReviewResult(r).ok).toBe(false);
    }
  });

  it("a note cannot ping anyone or start an Actions command", () => {
    const { body } = renderReview(
      result({ warnings: ["@octocat", "::set-output name=x::y"] }),
    );
    expect(hasLiveMention(body)).toBe(false);
    expect(hasLiveActionsCommand(body)).toBe(false);
  });
});

describe("read-job cache trusts only our bot logins", () => {
  const reader = (reviews: ReviewRecord[]): GitHubReader => ({
    getPr: async () => {
      throw new Error("unused");
    },
    listReviews: async () => reviews,
    listReviewThreads: async () => [],
  });
  const review = (author: string): ReviewRecord => ({
    id: 1,
    commitId: HEAD,
    author,
    authorType: "Bot",
    body: `## x\n${renderRoundSentinel({ v: 1, round: 2, baseSha: BASE, headSha: HEAD, mergeBase: MB, cacheKey: KEY, conclusion: "success" })}\n`,
  });

  it("ignores another app's review that carries a valid-looking sentinel", async () => {
    const c = createSentinelCache(
      reader([review("other-app[bot]")]),
      "o/r",
      7,
      ["github-actions[bot]"],
    );
    expect(await c.get(KEY)).toBeNull();
  });

  it("hits on a configured login", async () => {
    const c = createSentinelCache(reader([review("our-app[bot]")]), "o/r", 7, [
      "our-app[bot]",
    ]);
    expect((await c.get(KEY))?.gate.conclusion).toBe("success");
  });

  it("without a list, any Bot still counts (the post job re-checks)", async () => {
    const c = createSentinelCache(reader([review("other-app[bot]")]), "o/r", 7);
    expect((await c.get(KEY))?.gate.conclusion).toBe("success");
  });
});

describe("outputTokensParam", () => {
  it("uses max_completion_tokens for OpenAI reasoning models", () => {
    for (const m of [
      "o3",
      "o4-mini",
      "gpt-5",
      "gpt-5.2",
      "openai/gpt-6.2",
      "GPT-10",
    ])
      expect(outputTokensParam(m)).toBe("max_completion_tokens");
  });
  it("keeps max_tokens elsewhere", () => {
    for (const m of [
      "glm-5.3",
      "gpt-4o",
      "qwen3-coder:30b",
      "llama-3.3",
      "gemini-3-pro",
      "omni",
    ])
      expect(outputTokensParam(m)).toBe("max_tokens");
  });
});
