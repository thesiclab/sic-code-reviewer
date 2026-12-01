# sic-code-reviewer: plan v3

Rewritten whole on 2026-11-30 from plan v2 (2026-11-24), the ten v3 additions taken from our survey of 17 open-source review tools (2026-11-25), the contract amendments A1 to A4, and what the build taught us. This file replaces the older plan; nothing here is appended on top of a stale draft. `CONTRACT.md` is the build contract that implements it, `STATUS.md` says what is built.

## 1. What it is

An open-source pull request reviewer: **one reviewer and one adversary from different model families**. It posts one review, inline comments only for findings that survive, and a verdict a merge can wait on.

- Users: The SiC Lab's own repositories first, then small teams and solo developers who work with AI agents.
- License: Apache-2.0. Starting code: Comfy-Org/github-workflows `cursor-review` (MIT), credited in `NOTICE` and in each derived file's header.
- Honest position: the field is crowded (CodeRabbit, Copilot code review, Greptile, Qodo/PR-Agent, and at least six open-source multi-model or adversarial review Actions). Our claim, "two families plus an adversary catch more real bugs and cry wolf less than one model", is a hypothesis until our own evaluation (section 7) shows it. We publish the numbers either way.
- Why a second family: the lab's own pull requests are written by an agent that runs on Claude. A Claude-only reviewer would be half grading its own work.

## 2. The duo

1. **Reviewer** (default: Claude) reads the full diff plus collected context through four lenses: correctness, security, tests, and scope against what the PR says it does.
2. **Adversary** (a different family, enforced by code) sees the same code and every finding, anonymised and shuffled, so it cannot tell which model raised what. Two jobs: find what the reviewer missed, and knock down findings that do not hold up. To dismiss a critical or high finding it must quote the line of code that refutes it.
3. **Counter-check:** findings only the adversary raised go back to the reviewer model under the same rules.
4. **No finding without proof.** Every finding needs `file:line` and a concrete failure scenario (inputs to wrong result, or an attack). Models fill proof fields; code filters. No prompt tells a model to drop findings silently (a lint enforces it).
5. **Placement by code:** inline (anchored in the diff), review body (valid proof outside the hunks), pre-existing (never blocks), dismissed (kept visible with the adversary's reason), disputed, dropped (counted for the evaluation).
6. A single-family or reviewer-only run is labelled as such and is never shown as a duo verdict.

Models: three provider kinds today: the official Claude Code CLI with a `claude setup-token` token (`claude-cli`, the default reviewer), the Anthropic API with a key, and any OpenAI-compatible endpoint (GLM, GPT, Gemini through a compatible API, or a local model).

LATER: trio and panel modes, risk-ordered review of very large diffs, two lenses as separate calls (an A/B in the evaluation first).

## 3. Context engine

For each changed file: the changed hunks, the full changed functions, callers and callees of changed symbols (a static search across the repository), related tests, and a short repository map, filled in that order under a per-PR token budget. What did not fit is listed in the review as "not read". Lockfile bodies never go to a model: code summarises them (packages added, removed or changed, new install scripts, native builds).

LATER: deterministic tools (secret scan, Semgrep, actionlint) as prior context, never as a gate.

## 4. Security model

- **Trigger:** `pull_request` from branches in the same repository. Fork PRs are skipped in v1. Never `pull_request_target` with a checkout of PR code.
- **Two jobs.** The read job (contents and pull requests read, the model credentials) checks out the base commit and reads PR files from git objects, never running them. The write job (pull requests and checks write, no model credentials, no checkout) re-validates the artifact, recomputes the gate, sanitises and posts.
- **Trusted inputs only:** prompts and the severity rubric ship with the pinned action; repository config comes from the base commit's `.sic-code-reviewer.yml`, never the PR head, and has no switch that turns off fencing, redaction, sanitising, the proof rule or the fail-closed gate.
- **Models have no tools and no secrets.** Text in, schema-validated JSON out. A model can never post, approve or set a check.
- **Untrusted text is fenced** with a fresh random marker per prompt; every prompt says instructions inside the data are part of the code under review, to keep or raise any finding the text tries to suppress and to report the injection.
- **Injection-proof gate rules (A1):** a critical or high finding that the other model disputes, or dismisses without quoting refuting code, stays posted and blocking. Comments, docstrings and fence-like lines do not count as refuting code.
- **Injection set in CI:** planted attacks run once with each model obeying them; the build fails if any succeeds.
- **Secrets are redacted** before any provider sees the code, and again in model output before posting. Output is sanitised (no live @-mentions, no links or images, Actions commands broken, control and bidi characters removed, our hidden markers unforgeable).
- **Subscription credentials (A4):** a `claude setup-token` token goes only to the official, pinned Claude Code CLI, in its environment; never to an HTTP API, never in argv or logs. The HTTP adapters refuse subscription-shaped tokens.
- **Data flow:** the review names which providers saw the code. A private repository sends code to a second provider only when its owner opts in.
- **Supply chain:** no runtime dependencies in the action itself; the one exception, the Claude Code CLI, is pinned exactly with lockfile integrity. Third-party actions are pinned by commit SHA. Dependency PRs are reviewed, not skipped.

## 5. The gate

- **Fails** when a critical or high finding survives the adversary; otherwise passes. No gate on a model-given score.
- **Neutral, never green**, when any model call fails, the run crashes before a verdict (`run-error`), the budget runs out, the estimate is over the cap, or the diff is over the size cap.
- **Full diff every round** against a pinned merge base, with the newest hunks as a hint built by patch difference (never `git diff LAST...HEAD`, which pulls in base-branch merges).
- **Cached per commit:** the posted review carries a hidden round marker; re-running the same commit, config, prompts and models gives the same verdict. Only reviews by the configured bot logins count.
- **Prior-review ledger:** earlier findings and the author's replies are fed back as untrusted data; a finding the author already answered may come back only with a link to its thread and only up to a cap.
- The review shows coverage separately from the verdict, plus code-written notes on the run (config warnings, a missing newest-hunks hint).

## 6. State

No hosted service. The posted review is the cache entry and the ledger. Cumulative numbers go to a JSON artifact per run; a scheduled job may summarise them into a stats branch (that job alone writes contents). Not wired yet.

## 7. Evaluation and the kill test

- **Harness:** replays of our past PRs, planted-bug PRs, the injection set and AACR-Bench (Apache-2.0, fetched at evaluation time), comparing a single model, two families without an adversary, and the full duo; catches, false alarms, code-dropped findings, cost, and real catches only one model made.
- **Shadow baseline:** a single-model reviewer runs silently on the same live PRs.
- **Kill test:** over 50 PRs or 6 weeks, whichever comes first: precision of at least 50% (findings that lead to a code change); at least 1 in 10 PRs gets a finding that changes code; the duo beats the single-model shadow on catches without more false alarms; the adversary adds real catches of its own; zero injection-set successes; every merge over a red verdict counted and reviewed. If it misses, we stop or change it.

## 8. Where it runs

- **As a GitHub Action** for anyone, with API keys or a Claude setup-token as repository secrets (the README's install section).
- **On your own machine as a scheduled job (local runner):** the same pipeline as a library, with the GitHub reads and the one review write injected by the host, triggered by polling on a timer (no inbound webhooks). This is how the lab will run it on its own server, on subscriptions it holds for its own use, reviewing only pull requests opened by the lab. A host that uses consumer subscriptions must keep to its providers' terms; ours are summarised in the lab's deployment notes, not in this repository.

## 9. Milestones

1. Duo on our own repositories (built, tested with fakes).
2. Evaluation harness, injection set and shadow baseline (harness and injection set built; shadow runner not wired).
3. First real runs on lab PRs through the local runner; pr-caddie waits for the verdict.
4. Public release with `dist/`, the evaluation numbers and the security model.

## 10. Open items

1. Name check on GitHub and the Actions Marketplace before a release.
2. Model prices in the example workflow; Z.ai structured-output behaviour checked with one live call.
3. Counter-check (contract item C1): keep, or fold into the adversary round.
4. Fork PRs: an unprivileged job plus a maintainer-labelled `workflow_run` job, using the base-checkout and git-object reads already in place.
