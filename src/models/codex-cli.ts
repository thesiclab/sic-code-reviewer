// SPDX-License-Identifier: Apache-2.0
// A model through the official OpenAI Codex CLI (`codex exec`), with a custom
// model provider: any endpoint that speaks the OpenAI Responses protocol and
// takes a bearer key (for example Z.ai's GLM endpoint, which documents the
// Codex CLI as a supported tool, or OpenAI's own API with an API key).
//
// What this adapter never does: use Codex's own "Sign in with ChatGPT" login.
// Each call gets a fresh, empty CODEX_HOME, so no auth.json is ever read, and
// the provider is always the one the config names, with its key from the
// configured environment variable. (OpenAI's docs say ChatGPT-login CI is for
// trusted private automation and not for public or open-source repositories;
// a host that wants it builds that path itself, with its own checks.)
//
// Shape of one call:
//   - a fresh private dir (0700) is the child's cwd, HOME and CODEX_HOME, with
//     one config.toml written by code: the provider, the model, the role
//     prompt as developer instructions, read-only sandbox, approval never,
//     shell and other tools turned off, no web search, no history, no update
//     check, no analytics;
//   - `codex exec --json --ephemeral --skip-git-repo-check --output-schema
//     <file> --output-last-message <file> -` with the user text on stdin;
//   - the key goes ONLY in the child's environment under a fixed name; never
//     in argv, the config file or logs, and is scrubbed from error text;
//   - any tool use reported in the event stream (a command, a file change, an
//     MCP or web call) fails the call: the model must answer in text only;
//   - a hard timeout kills the process group.
// Errors, timeouts and unparseable output fail the call, so the role fails and
// the run goes neutral. Our own schema check runs on the answer either way.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelError, ModelRequest, ModelSpec } from "../types.js";
import type { CostMeter } from "../cost/index.js";
import { estimateTokens } from "../cost/index.js";
import {
  meterCharger,
  runComplete,
  shortMessage,
  toProviderSchema,
  isSubscriptionToken,
  type ModelAdapter,
  type SendResult,
} from "./adapters.js";
import { runChild } from "./claude-cli.js";

export interface CodexCliOptions {
  /** The provider key. Goes only into the child's environment. */
  apiKey: string;
  timeoutMs: number;
  meter: CostMeter;
  /** Executable to run. Default: "codex" looked up on `path`. */
  command?: string | (() => Promise<string>);
  /** PATH for the child. Default: this process's PATH. */
  path?: string;
  /** Parent directory for the per-call private dir. Default: os.tmpdir(). */
  tmpRoot?: string;
  /** Stdout cap (the JSONL event stream). Default 32 MiB. */
  maxStdoutBytes?: number;
  /** Reasoning effort passed to the provider (model_reasoning_effort). */
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
}

/** Fixed name of the key variable inside the child; never the host's own name. */
export const CODEX_KEY_ENV = "SIC_CODEX_PROVIDER_KEY";
const DEFAULT_MAX_STDOUT = 32 * 1024 * 1024;

/** Feature switches turned off in every call: no tool may run. */
export const CODEX_FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "js_repl",
  "code_mode",
  "web_search_request",
  "web_search_cached",
  "standalone_web_search",
  "search_tool",
  "memories",
  "codex_git_commit",
  "multi_agent",
  "multi_agent_v2",
  "goals",
  "default_mode_request_user_input",
  "collaboration_modes",
  "request_permissions_tool",
];

/** A TOML basic string (JSON escaping is a subset TOML accepts for these characters). */
function tomlString(s: string): string {
  // JSON.stringify escapes ", \ and control characters; TOML basic strings
  // accept the same escapes (\uXXXX included). DEL is escaped by hand.
  return JSON.stringify(s).replace(/\u007f/g, "\\u007F");
}

/** The config.toml for one call. Exported for tests; never contains the key. */
export function buildCodexConfig(
  spec: ModelSpec,
  systemPrompt: string,
  reasoningEffort?: CodexCliOptions["reasoningEffort"],
): string {
  if (!spec.baseUrl) throw new Error("codex-cli needs a base URL");
  const lines = [
    "# Written by sic-code-reviewer for one call; removed after it.",
    `model = ${tomlString(spec.model)}`,
    `model_provider = "sic"`,
    `approval_policy = "never"`,
    `sandbox_mode = "read-only"`,
    `web_search = "disabled"`,
    `check_for_update_on_startup = false`,
    `hide_agent_reasoning = true`,
    `include_permissions_instructions = false`,
    `include_environment_context = false`,
    `developer_instructions = ${tomlString(systemPrompt)}`,
  ];
  if (reasoningEffort)
    lines.push(`model_reasoning_effort = ${tomlString(reasoningEffort)}`);
  lines.push(
    "",
    "[model_providers.sic]",
    `name = "sic-code-reviewer provider"`,
    `base_url = ${tomlString(spec.baseUrl)}`,
    `env_key = "${CODEX_KEY_ENV}"`,
    `wire_api = "responses"`,
    "",
    "[features]",
    ...CODEX_FEATURES_OFF.map((f) => `${f} = false`),
    "",
    "[history]",
    `persistence = "none"`,
    "",
    "[analytics]",
    "enabled = false",
    "",
  );
  return lines.join("\n");
}

/** The argv for one call. Exported for tests; never contains the key or the prompt. */
export function buildCodexArgs(schemaFile: string, lastFile: string): string[] {
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    "--output-schema",
    schemaFile,
    "--output-last-message",
    lastFile,
    "-",
  ];
}

/** The child's whole environment. Exported for tests. */
export function buildCodexEnv(
  apiKey: string,
  workDir: string,
  path: string,
): Record<string, string> {
  return {
    PATH: path,
    HOME: workDir,
    CODEX_HOME: workDir,
    XDG_CONFIG_HOME: join(workDir, ".config"),
    TMPDIR: workDir,
    LANG: "C.UTF-8",
    NO_COLOR: "1",
    [CODEX_KEY_ENV]: apiKey,
  };
}

export function scrubKey(text: string, key: string): string {
  let t = text;
  if (key && key.length >= 8) t = t.split(key).join("[redacted]");
  t = t.replace(/\b(sk|sess|rt|eyJ)[A-Za-z0-9._-]{16,}/g, "[redacted]");
  return shortMessage(t);
}

const TOOL_ITEMS = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "collab_tool_call",
  "web_search",
]);

export interface CodexEvents {
  /** Final agent message text, if any item carried one. */
  lastMessage: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  /** Item types that mean a tool ran (must be empty). */
  toolItems: string[];
  /** Error text from turn.failed / error events. */
  errors: string[];
  completed: boolean;
}

const nonNeg = (x: unknown): number =>
  typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0;

/** Parse the `--json` event stream (one JSON object per line). Exported for tests. */
export function parseCodexEvents(stdout: string): CodexEvents {
  const ev: CodexEvents = {
    lastMessage: null,
    usage: null,
    toolItems: [],
    errors: [],
    completed: false,
  };
  let inTok = 0;
  let outTok = 0;
  let sawUsage = false;
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = o.type;
    if (type === "turn.completed") {
      ev.completed = true;
      const u = (o.usage ?? {}) as Record<string, unknown>;
      if (
        typeof u.input_tokens === "number" &&
        typeof u.output_tokens === "number"
      ) {
        sawUsage = true;
        inTok += nonNeg(u.input_tokens) + nonNeg(u.cache_write_input_tokens);
        outTok += nonNeg(u.output_tokens);
      }
    } else if (type === "turn.failed") {
      const e = (o.error ?? {}) as Record<string, unknown>;
      ev.errors.push(typeof e.message === "string" ? e.message : "turn failed");
    } else if (type === "error") {
      ev.errors.push(typeof o.message === "string" ? o.message : "error");
    } else if (
      type === "item.started" ||
      type === "item.updated" ||
      type === "item.completed"
    ) {
      const item = (o.item ?? {}) as Record<string, unknown>;
      const it = typeof item.type === "string" ? item.type : "";
      if (TOOL_ITEMS.has(it) && !ev.toolItems.includes(it))
        ev.toolItems.push(it);
      if (
        type === "item.completed" &&
        it === "agent_message" &&
        typeof item.text === "string"
      )
        ev.lastMessage = item.text;
    }
  }
  if (sawUsage) ev.usage = { inputTokens: inTok, outputTokens: outTok };
  return ev;
}

export function createCodexCliAdapter(
  spec: ModelSpec,
  opts: CodexCliOptions,
): ModelAdapter {
  const key = opts.apiKey;
  const fail = (error: ModelError): SendResult => ({ ok: false, error });
  const send = async (req: ModelRequest): Promise<SendResult> => {
    if (!key)
      return fail({
        kind: "config",
        message: "no provider key in the configured environment variable",
      });
    if (isSubscriptionToken(key))
      return fail({
        kind: "config",
        message: "a Claude subscription token can only be used with provider claude-cli",
      });
    if (!spec.baseUrl)
      return fail({
        kind: "config",
        message:
          "codex-cli needs base-url (a Responses endpoint); Codex's own ChatGPT login is never used",
      });
    let command: string;
    try {
      command =
        typeof opts.command === "function"
          ? await opts.command()
          : (opts.command ?? "codex");
    } catch (e) {
      return fail({
        kind: "config",
        message: scrubKey(
          `codex CLI not available: ${e instanceof Error ? e.message : "error"}`,
          key,
        ),
      });
    }
    const workDir = mkdtempSync(join(opts.tmpRoot ?? tmpdir(), "sic-codex-"));
    try {
      const schemaFile = join(workDir, "schema.json");
      const lastFile = join(workDir, "last-message.txt");
      writeFileSync(
        join(workDir, "config.toml"),
        buildCodexConfig(spec, req.system, opts.reasoningEffort),
        { encoding: "utf8", mode: 0o600 },
      );
      writeFileSync(schemaFile, JSON.stringify(toProviderSchema(req.schema)), {
        encoding: "utf8",
        mode: 0o600,
      });
      const outcome = await runChild(
        command,
        buildCodexArgs(schemaFile, lastFile),
        buildCodexEnv(key, workDir, opts.path ?? process.env.PATH ?? ""),
        workDir,
        req.user,
        opts.timeoutMs,
        opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT,
        req.signal,
      );
      if (outcome.kind === "spawn-error")
        return fail({
          kind: "config",
          message: `codex CLI could not start (${outcome.code.replace(/[^A-Z0-9_]/gi, "")})`,
        });
      if (outcome.kind === "timeout")
        return fail({
          kind: "timeout",
          message: `codex CLI gave no result within ${opts.timeoutMs} ms`,
        });
      if (outcome.kind === "aborted")
        return fail({ kind: "timeout", message: "aborted" });
      if (outcome.kind === "too-big")
        return fail({
          kind: "invalid-json",
          message: "codex CLI output over the size cap",
        });

      const ev = parseCodexEvents(outcome.stdout);
      const inputTokens =
        ev.usage?.inputTokens ??
        estimateTokens(req.system + req.user + JSON.stringify(req.schema));
      const outputTokens = ev.usage?.outputTokens ?? req.maxOutputTokens;
      if (ev.toolItems.length)
        return fail({
          kind: "http",
          message: `codex CLI used a tool (${ev.toolItems.join(", ")}); tools are off for review roles`,
        });
      if (outcome.code !== 0 || ev.errors.length || !ev.completed)
        return fail({
          kind: "http",
          message: scrubKey(
            `codex CLI failed${outcome.code ? ` (exit ${outcome.code})` : ""}: ${ev.errors[0] ?? (outcome.stderr.trim() || "no completed turn")}`,
            key,
          ),
        });
      let text = "";
      try {
        text = readFileSync(lastFile, "utf8");
      } catch {
        text = ev.lastMessage ?? "";
      }
      if (!text.trim()) text = ev.lastMessage ?? "";
      return { ok: true, text, inputTokens, outputTokens };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  };
  const charger = meterCharger(spec, opts.meter);
  return {
    spec,
    complete: (req, validate) => runComplete(charger, send, req, validate),
  };
}
