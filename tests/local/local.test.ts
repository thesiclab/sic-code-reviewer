// SPDX-License-Identifier: Apache-2.0
// The local runner end to end with fakes: a real fixture repository served as
// GitHub-style tarballs, scripted models, and a recording writer.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { runLocal, type OpenPr, type PrSource } from "../../src/local/index.js";
import { createFakeAdapter } from "../../src/models/index.js";
import { roleOf } from "../../src/eval/fakes.js";
import type { GitHubWriter } from "../../src/output/index.js";
import type { PrInfo, ReviewRecord } from "../../src/github/index.js";
import type { ModelRequest, ModelSpec } from "../../src/types.js";
import { makeRepo, type FixtureRepo } from "../fixtures/repo.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const BOT = "sic-lab-reviewer[bot]";
const REPO = "thesiclab/demo";

const INPUTS = {
  "reviewer-provider": "anthropic",
  "reviewer-model": "claude-x",
  "reviewer-family": "claude",
  "reviewer-price-in-per-mtok": "1",
  "reviewer-price-out-per-mtok": "1",
  "adversary-provider": "openai-compatible",
  "adversary-model": "glm-x",
  "adversary-family": "glm",
  "adversary-base-url": "https://example.invalid/v1",
  "adversary-price-in-per-mtok": "1",
  "adversary-price-out-per-mtok": "1",
};

const BUG = {
  file: "src/sum.ts",
  line: 3,
  lens: "correctness",
  severity: "high",
  title: "Loop reads one past the end",
  failureScenario:
    "sum([1,2]) reads xs[2], undefined, so the result is NaN instead of 3.",
  body: "Use < instead of <=.",
  preExisting: false,
};

function fixture() {
  const repo = makeRepo();
  cleanups.push(() => repo.cleanup());
  repo.write("README.md", "demo\n");
  const mb = repo.commit("base");
  repo.git("checkout", "-q", "-b", "feature");
  repo.write(
    "src/sum.ts",
    [
      "export function sum(xs: number[]): number {",
      "  let t = 0;",
      "  for (let i = 0; i <= xs.length; i++) t += xs[i]!;",
      "  return t;",
      "}",
      "",
    ].join("\n"),
  );
  const head = repo.commit("add sum");
  return { repo, mb, head };
}

function tarball(repo: FixtureRepo, sha: string): Buffer {
  return gzipSync(
    execFileSync(
      "git",
      ["archive", "--format=tar", `--prefix=o-r-${sha.slice(0, 7)}/`, sha],
      {
        cwd: repo.dir,
      },
    ),
  );
}

function setup(
  opts: {
    author?: string;
    fullAuthor?: string;
    draft?: boolean;
    failTarball?: boolean;
  } = {},
) {
  const { repo, mb, head } = fixture();
  const posted: ReviewRecord[] = [];
  const calls = { getPr: 0, tarball: 0 };
  const open: OpenPr = {
    number: 7,
    author: opts.author ?? "mabus",
    headSha: head,
    draft: !!opts.draft,
  };
  const info: PrInfo = {
    number: 7,
    title: "Add sum",
    body: "Adds a sum helper.",
    author: opts.fullAuthor ?? open.author,
    baseSha: mb,
    headSha: head,
    baseRef: "main",
    isFork: false,
    isPrivateRepo: false,
  };
  const source: PrSource = {
    listOpenPrs: async () => [open],
    reader: {
      getPr: async () => {
        calls.getPr++;
        return info;
      },
      listReviews: async () => posted,
      listReviewThreads: async () => [],
    },
    commits: async () => ({ baseSha: mb, headSha: head, mergeBase: mb }),
    tarball: async (_r, _n, which) => {
      calls.tarball++;
      if (opts.failTarball) throw new Error("gateway down");
      const sha = which === "head" ? head : mb;
      return { sha, bytes: tarball(repo, sha) };
    },
  };
  const writer: GitHubWriter = {
    createReview: async (_r, _p, commitSha, body) => {
      posted.push({
        id: posted.length + 1,
        body,
        commitId: commitSha,
        author: BOT,
        authorType: "Bot",
      });
      return { ok: true };
    },
    listReviews: async () =>
      posted.map((r) => ({
        id: r.id,
        body: r.body,
        commitId: r.commitId,
        author: r.author,
      })),
    createCheckRun: async () => {
      throw new Error("a review-only host never sets a check");
    },
  };
  const modelCalls: string[] = [];
  const createAdapter = (s: ModelSpec) =>
    createFakeAdapter(s, (req: ModelRequest) => {
      const role = roleOf(req);
      modelCalls.push(`${s.model}:${role}`);
      if (role === "reviewer") return JSON.stringify({ findings: [BUG] });
      const ids = [
        ...new Set([...req.user.matchAll(/\bF\d+\b/g)].map((m) => m[0])),
      ];
      return JSON.stringify({
        verdicts: ids.map((findingId) => ({
          findingId,
          verdict: "upheld",
          reason: "holds",
        })),
        missed: [],
      });
    });
  const root = mkdtempSync(join(tmpdir(), "sic-local-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const base = {
    repos: [REPO],
    authors: ["mabus", "dan"],
    source,
    botLogins: [BOT],
    inputs: INPUTS,
    actionDir: process.cwd(),
    actionVersion: "0.0.0-test",
    createAdapter,
    workRoot: root,
    stateDir: join(root, "state"),
  };
  return { base, writer, posted, calls, modelCalls, head };
}

describe("local runner", () => {
  it("dry run: reviews a listed author's PR, writes the result, posts nothing", async () => {
    const t = setup();
    const out = await runLocal({ ...t.base, writer: null });
    expect(out).toHaveLength(1);
    const o = out[0]!;
    expect(o.kind).toBe("reviewed");
    if (o.kind !== "reviewed") return;
    expect(o.posted).toBe("dry-run");
    expect(o.conclusion).toBe("failure");
    expect(t.posted).toHaveLength(0);
    const r = JSON.parse(readFileSync(o.resultFile, "utf8"));
    expect(
      r.findings.some(
        (f: { title: string; placement: string }) =>
          f.title === BUG.title && f.placement === "inline",
      ),
    ).toBe(true);
    expect(t.modelCalls).toEqual(["claude-x:reviewer", "glm-x:adversary"]);
    expect(existsSync(join(t.base.workRoot))).toBe(true);
  });

  it("posts one review (no check run) and skips the same head next time", async () => {
    const t = setup();
    const first = await runLocal({ ...t.base, writer: t.writer });
    expect(first[0]).toMatchObject({ kind: "reviewed", posted: "inline" });
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]!.commitId).toBe(t.head);
    const second = await runLocal({ ...t.base, writer: t.writer });
    expect(second[0]).toMatchObject({
      kind: "skipped",
      reason: "already reviewed at this head",
    });
    expect(t.posted).toHaveLength(1);
  });

  it("never reads a PR by an author off the list", async () => {
    const t = setup({ author: "stranger" });
    const out = await runLocal({ ...t.base, writer: t.writer });
    expect(out[0]).toMatchObject({
      kind: "skipped",
      reason: "author not on the list",
    });
    expect(t.calls).toEqual({ getPr: 0, tarball: 0 });
    expect(t.modelCalls).toEqual([]);
  });

  it("re-checks the author on the full record", async () => {
    const t = setup({ author: "mabus", fullAuthor: "stranger" });
    const out = await runLocal({ ...t.base, writer: t.writer });
    expect(out[0]).toMatchObject({
      kind: "skipped",
      reason: "author not on the list",
    });
    expect(t.calls.tarball).toBe(0);
    expect(t.modelCalls).toEqual([]);
  });

  it("skips drafts, except in a TEST run of that one PR", async () => {
    const t = setup({ draft: true });
    expect((await runLocal({ ...t.base, writer: null }))[0]).toMatchObject({
      kind: "skipped",
      reason: "draft",
    });
    const only = await runLocal({
      ...t.base,
      writer: null,
      only: { repo: REPO, number: 7 },
    });
    expect(only[0]).toMatchObject({ kind: "reviewed", posted: "dry-run" });
  });

  it("gives up on a head after two failed attempts", async () => {
    const t = setup({ failTarball: true });
    for (let i = 0; i < 2; i++)
      expect(
        (await runLocal({ ...t.base, writer: t.writer }))[0],
      ).toMatchObject({ kind: "failed" });
    expect((await runLocal({ ...t.base, writer: t.writer }))[0]).toMatchObject({
      kind: "skipped",
      reason: "gave up on this head after 2 failed attempts",
    });
    expect(t.posted).toHaveLength(0);
  });

  it("a TEST run names a PR that is not open: skipped, nothing read", async () => {
    const t = setup();
    const out = await runLocal({
      ...t.base,
      writer: null,
      only: { repo: REPO, number: 99 },
    });
    expect(out).toEqual([
      {
        repo: REPO,
        pr: 99,
        kind: "skipped",
        reason: "not an open pull request by a listed author",
      },
    ]);
    expect(t.calls.getPr).toBe(0);
  });
});
