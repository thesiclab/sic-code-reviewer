// SPDX-License-Identifier: Apache-2.0
// Library entry for hosts that run the reviewer themselves (the local
// runner): `npm run build`, then import dist/lib.js. The GitHub Action does
// not use this file; it runs dist/entry/main.js.
export { runLocal } from "./local/index.js";
export type {
  LocalOutcome,
  LocalRunOptions,
  OpenPr,
  PrSource,
} from "./local/index.js";
export { runReview, errorResult } from "./entry/review.js";
export type { ReviewDeps } from "./entry/review.js";
export { createSnapshotGit, unpackTarball } from "./diff/snapshot.js";
export type { SnapshotGit, SnapshotInput } from "./diff/snapshot.js";
export {
  createAnthropicAdapter,
  createClaudeCliAdapter,
  createCodexCliAdapter,
  createOpenAICompatAdapter,
  CODEX_KEY_ENV,
} from "./models/index.js";
export type {
  ClaudeCliOptions,
  CodexCliOptions,
  ModelAdapter,
} from "./models/index.js";
export { createMeter } from "./cost/index.js";
export type { CostMeter } from "./cost/index.js";
export {
  postReview,
  renderReview,
  validateReviewResult,
} from "./output/index.js";
export type {
  GitHubWriter,
  ReviewComment,
  WriteResult,
} from "./output/index.js";
export type {
  GitHubReader,
  PrInfo,
  ReviewRecord,
  ReviewThread,
} from "./github/index.js";
export type { ModelSpec, ReviewResult } from "./types.js";
