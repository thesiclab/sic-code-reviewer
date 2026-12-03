// SPDX-License-Identifier: Apache-2.0
// The local runner: the same review pipeline as the Action, run by a host on
// a timer (polling; no inbound webhooks). The host injects everything that
// touches the outside: how pull requests are listed and read, how the one
// review is written, and how model adapters are built. This module only
// decides what to review and in which order, and keeps a small state file so
// a failing pull request is not retried forever.
//
// Who gets reviewed is the host's list of authors, checked here on every pull
// request even when the host's source already filters (defence in depth). A
// host that runs on consumer subscriptions uses this to review only its own
// people's work.
//
// Nothing here posts unless a writer is given: without one the run is a dry
// run that writes the result files and nothing else.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelSpec, ReviewResult } from "../types.js";
import type { GitHubReader } from "../github/index.js";
import type { CostMeter } from "../cost/index.js";
import type { ModelAdapter } from "../models/index.js";
import { createSnapshotGit } from "../diff/snapshot.js";
import { errorResult, runReview } from "../entry/review.js";
import { parseRoundSentinel } from "../memory/index.js";
import { postReview, type GitHubWriter } from "../output/index.js";

export interface OpenPr {
  number: number;
  author: string;
  headSha: string;
  draft: boolean;
}

/** What the host provides for reading. Every method may throw; the runner then skips that pull request. */
export interface PrSource {
  listOpenPrs(repo: string): Promise<OpenPr[]>;
  /** getPr, listReviews and listReviewThreads, as the Action's reader. */
  reader: GitHubReader;
  /** Commit ids the host read itself (never from PR text). */
  commits(
    repo: string,
    pr: number,
  ): Promise<{ baseSha: string; headSha: string; mergeBase: string }>;
  /** gzip source tarball of one of the pull request's three commits. */
  tarball(
    repo: string,
    pr: number,
    which: "head" | "base" | "merge_base",
  ): Promise<{ sha: string; bytes: Buffer }>;
}

export interface LocalRunOptions {
  repos: string[];
  /** Logins whose pull requests are reviewed. Anyone else's are skipped. */
  authors: string[];
  source: PrSource;
  /** null: dry run (no post). */
  writer: GitHubWriter | null;
  /** Logins of the host's own reviewer (the writer's identity): its earlier reviews mark a head as done. */
  botLogins: string[];
  /** Action-style inputs (lower-case names, as in action.yml). */
  inputs: Record<string, string>;
  actionDir: string;
  actionVersion: string;
  createAdapter: (spec: ModelSpec, meter: CostMeter) => ModelAdapter;
  /** Private folder for snapshots (removed after each pull request). */
  workRoot: string;
  /** Folder for the state file and result files (0600). */
  stateDir: string;
  /** At most this many reviews per run (default 3). */
  maxReviews?: number;
  /** Failed attempts per head before the runner stops trying it (default 2). */
  maxAttempts?: number;
  /** Review only this pull request (a TEST run), ignoring the done/attempt state. */
  only?: { repo: string; number: number };
  log?: (msg: string) => void;
}

export type LocalOutcome =
  | { repo: string; pr: number; kind: "skipped"; reason: string }
  | {
      repo: string;
      pr: number;
      kind: "reviewed";
      headSha: string;
      conclusion: string;
      posted: "inline" | "body-only" | "summary-only" | "dry-run";
      resultFile: string;
    }
  | { repo: string; pr: number; kind: "failed"; reason: string };

interface State {
  v: 1;
  attempts: Record<string, number>;
}

const STATE_FILE = "state.json";

function loadState(dir: string): State {
  try {
    const s = JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")) as State;
    if (s && s.v === 1 && s.attempts && typeof s.attempts === "object")
      return s;
  } catch {
    /* first run, or a damaged file: start clean */
  }
  return { v: 1, attempts: {} };
}

function saveState(dir: string, s: State): void {
  const tmp = join(dir, `${STATE_FILE}.tmp`);
  writeFileSync(tmp, JSON.stringify(s) + "\n", { mode: 0o600 });
  renameSync(tmp, join(dir, STATE_FILE));
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

/** True when one of our reviews already sits on this head commit. */
async function reviewedAt(
  reader: GitHubReader,
  repo: string,
  pr: number,
  headSha: string,
  bots: Set<string>,
): Promise<boolean> {
  const reviews = await reader.listReviews(repo, pr);
  return reviews.some((r) => {
    if (!bots.has(r.author) || r.commitId !== headSha) return false;
    const s = parseRoundSentinel(r.body);
    return !!s && s.headSha === headSha;
  });
}

export async function runLocal(o: LocalRunOptions): Promise<LocalOutcome[]> {
  const log = o.log ?? (() => {});
  const authors = new Set(o.authors.map((a) => a.toLowerCase()));
  const bots = new Set(o.botLogins);
  const maxReviews = o.maxReviews ?? 3;
  const maxAttempts = o.maxAttempts ?? 2;
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(o.stateDir, "results"), { recursive: true, mode: 0o700 });
  const state = loadState(o.stateDir);
  const out: LocalOutcome[] = [];
  let reviewed = 0;

  // Pull requests to look at, in repo order, oldest number first.
  const queue: { repo: string; pr: OpenPr }[] = [];
  for (const repo of o.repos) {
    if (o.only && o.only.repo !== repo) continue;
    let prs: OpenPr[];
    try {
      prs = await o.source.listOpenPrs(repo);
    } catch (e) {
      log(
        `${repo}: could not list pull requests (${e instanceof Error ? e.name : "Error"})`,
      );
      continue;
    }
    for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
      if (o.only && o.only.number !== pr.number) continue;
      queue.push({ repo, pr });
    }
  }
  if (o.only && queue.length === 0)
    out.push({
      repo: o.only.repo,
      pr: o.only.number,
      kind: "skipped",
      reason: "not an open pull request by a listed author",
    });

  for (const { repo, pr } of queue) {
    const skip = (reason: string) =>
      out.push({ repo, pr: pr.number, kind: "skipped", reason });
    if (!authors.has(pr.author.toLowerCase())) {
      skip("author not on the list");
      continue;
    }
    if (pr.draft && !o.only) {
      skip("draft");
      continue;
    }
    const key = `${repo}#${pr.number}@${pr.headSha}`;
    if (!o.only && (state.attempts[key] ?? 0) >= maxAttempts) {
      skip(`gave up on this head after ${maxAttempts} failed attempts`);
      continue;
    }
    if (reviewed >= maxReviews) {
      skip("review limit for this run reached; next run");
      continue;
    }
    try {
      if (
        !o.only &&
        (await reviewedAt(o.source.reader, repo, pr.number, pr.headSha, bots))
      ) {
        skip("already reviewed at this head");
        continue;
      }
    } catch (e) {
      out.push({
        repo,
        pr: pr.number,
        kind: "failed",
        reason: `could not read reviews (${e instanceof Error ? e.name : "Error"})`,
      });
      continue;
    }

    reviewed++;
    const resultFile = join(
      o.stateDir,
      "results",
      `${safeName(repo)}-${pr.number}-${pr.headSha.slice(0, 12)}.json`,
    );
    let snap: Awaited<ReturnType<typeof createSnapshotGit>> | null = null;
    let result: ReviewResult;
    let ok = true;
    try {
      // The author again, from the full record (the list may be stale).
      const info = await o.source.reader.getPr(repo, pr.number);
      if (!authors.has(info.author.toLowerCase())) {
        skip("author not on the list");
        reviewed--;
        continue;
      }
      const c = await o.source.commits(repo, pr.number);
      const tarballs: Record<string, Buffer> = {};
      for (const which of ["merge_base", "base", "head"] as const) {
        const want =
          which === "merge_base"
            ? c.mergeBase
            : which === "base"
              ? c.baseSha
              : c.headSha;
        if (tarballs[want]) continue;
        const t = await o.source.tarball(repo, pr.number, which);
        if (t.sha !== want)
          throw new Error("tarball commit changed during the run");
        tarballs[t.sha] = t.bytes;
      }
      snap = await createSnapshotGit(
        { mergeBase: c.mergeBase, base: c.baseSha, head: c.headSha, tarballs },
        o.workRoot,
      );
      result = await runReview({
        repo,
        prNumber: pr.number,
        actionDir: o.actionDir,
        actionVersion: o.actionVersion,
        inputs: { ...o.inputs, "bot-logins": o.botLogins.join(",") },
        gh: o.source.reader,
        git: snap,
        createAdapter: o.createAdapter,
        warn: log,
      });
    } catch (e) {
      ok = false;
      log(
        `${repo}#${pr.number}: review failed (${e instanceof Error ? e.name : "Error"})`,
      );
      result = errorResult(repo, pr.number, pr.headSha, "", e);
    } finally {
      snap?.dispose();
    }
    writeFileSync(resultFile, JSON.stringify(result, null, 2) + "\n", {
      mode: 0o600,
    });

    if (!ok || result.gate.conclusion === "neutral") {
      // Neutral or crashed: count an attempt. A neutral result is still
      // posted (it says why), unless the run crashed before a verdict.
      state.attempts[key] = (state.attempts[key] ?? 0) + 1;
    }
    if (!ok) {
      out.push({
        repo,
        pr: pr.number,
        kind: "failed",
        reason: "review crashed before a verdict; see the log",
      });
      continue;
    }
    let posted: "inline" | "body-only" | "summary-only" | "dry-run" = "dry-run";
    if (o.writer) {
      try {
        const r = await postReview(o.writer, result, {
          checkName: "sic-code-reviewer",
          setCheck: false,
          writeSummary: (md) =>
            writeFileSync(resultFile.replace(/\.json$/, ".md"), md, {
              mode: 0o600,
            }),
        });
        posted = r.delivered;
      } catch (e) {
        state.attempts[key] = (state.attempts[key] ?? 0) + 1;
        out.push({
          repo,
          pr: pr.number,
          kind: "failed",
          reason: `could not post (${e instanceof Error ? e.name : "Error"})`,
        });
        continue;
      }
    }
    out.push({
      repo,
      pr: pr.number,
      kind: "reviewed",
      headSha: result.headSha,
      conclusion: result.gate.conclusion,
      posted,
      resultFile,
    });
  }
  // Forget heads that are no longer open (keeps the file small).
  const live = new Set(
    queue.map(({ repo, pr }) => `${repo}#${pr.number}@${pr.headSha}`),
  );
  if (!o.only)
    for (const k of Object.keys(state.attempts))
      if (!live.has(k)) delete state.attempts[k];
  saveState(o.stateDir, state);
  return out;
}
