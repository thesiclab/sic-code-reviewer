// SPDX-License-Identifier: Apache-2.0
// The Codex CLI adapter against a fake `codex` executable, plus the claude CLI
// adapter's host options (local runner). No real CLI, no network.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildCodexConfig,
  createClaudeCliAdapter,
  createCodexCliAdapter,
  parseCodexEvents,
  CODEX_KEY_ENV,
  type SchemaCheck,
} from "../../src/models/index.js";
import { checkHostEnv } from "../../src/models/claude-cli.js";
import { createMeter } from "../../src/cost/index.js";
import { loadConfig } from "../../src/config/index.js";
import { postReview, type GitHubWriter } from "../../src/output/index.js";
import type { ModelRequest, ModelSpec } from "../../src/types.js";
import { result } from "../helpers/fixtures.js";

const KEY = ["fake", "provider", "key", "0123456789abcdef"].join("-");
const TOKEN = ["sk", "ant", "oat01", "FAKEfakeFAKEfake0123456789abcdef"].join(
  "-",
);

// Records argv, env, cwd, stdin and the config file it was given; prints a
// JSONL event stream chosen by the model name in config.toml.
const FAKE_CODEX = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  const home = process.env.CODEX_HOME;
  const config = fs.readFileSync(path.join(home, "config.toml"), "utf8");
  const model = /^model = "([^"]+)"/m.exec(config)[1];
  const last = args[args.indexOf("--output-last-message") + 1];
  fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify({ args, env: process.env, cwd: process.cwd(), stdin, config, homeFiles: fs.readdirSync(home) }) + "\n");
  const ev = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const usage = { input_tokens: 900, cached_input_tokens: 100, cache_write_input_tokens: 50, output_tokens: 300, reasoning_output_tokens: 40 };
  ev({ type: "thread.started", thread_id: "t1" });
  ev({ type: "turn.started" });
  switch (model) {
    case "glm-ok":
      ev({ type: "item.completed", item: { id: "i1", type: "agent_message", text: '{"verdict":"ok"}' } });
      fs.writeFileSync(last, '{"verdict":"ok"}');
      ev({ type: "turn.completed", usage });
      break;
    case "glm-tool":
      ev({ type: "item.started", item: { id: "i0", type: "command_execution", command: "cat /etc/passwd" } });
      fs.writeFileSync(last, '{"verdict":"ok"}');
      ev({ type: "turn.completed", usage });
      break;
    case "glm-fail":
      ev({ type: "turn.failed", error: { message: "401 bad key " + process.env.${CODEX_KEY_ENV} } });
      process.exit(1);
    case "glm-nousage":
      fs.writeFileSync(last, '{"verdict":"ok"}');
      ev({ type: "turn.completed", usage: {} });
      break;
    case "glm-hang": setTimeout(() => {}, 60000); return;
    default: process.exit(3);
  }
});
`;

let root: string;
let fakeDir: string;
let workRoot: string;
let PATH: string;

const schema = {
  type: "object",
  properties: { verdict: { type: "string", minLength: 1 } },
  required: ["verdict"],
};
const validate = (v: unknown): SchemaCheck<{ verdict: string }> => {
  const o = v as { verdict?: unknown };
  return o &&
    typeof o === "object" &&
    typeof o.verdict === "string" &&
    o.verdict
    ? { ok: true, value: { verdict: o.verdict } }
    : { ok: false, errors: ["verdict: required string"] };
};
const req = (): ModelRequest => ({
  system: 'You are the adversary. "Quotes" and \\ backslashes SYSTEM-MARKER',
  user: "the diff USER-MARKER",
  schema,
  schemaName: "adversary",
  maxOutputTokens: 4000,
});
const spec = (
  model: string,
  baseUrl = "http://127.0.0.1:8088/zai/api/v1",
): ModelSpec => ({
  provider: "codex-cli",
  model,
  family: "glm",
  apiKeyEnv: "ZAI_KEY",
  baseUrl,
  maxOutputTokens: 4000,
  priceInPerMTok: 1,
  priceOutPerMTok: 2,
});
const calls = () => {
  const f = join(fakeDir, "calls.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .trim()
    .split("\n")
    .map(
      (l) =>
        JSON.parse(l) as {
          args: string[];
          env: Record<string, string>;
          cwd: string;
          stdin: string;
          config: string;
          homeFiles: string[];
        },
    );
};
const adapter = (model: string, timeoutMs = 20_000, key = KEY) =>
  createCodexCliAdapter(spec(model), {
    apiKey: key,
    timeoutMs,
    meter: createMeter(100),
    path: PATH,
    tmpRoot: workRoot,
  });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sic-codex-test-"));
  fakeDir = join(root, "bin");
  workRoot = join(root, "work");
  mkdirSync(fakeDir);
  mkdirSync(workRoot);
  writeFileSync(join(fakeDir, "codex"), FAKE_CODEX);
  chmodSync(join(fakeDir, "codex"), 0o755);
  PATH = `${fakeDir}:${dirname(process.execPath)}`;
});
afterEach(() => rmSync(join(fakeDir, "calls.jsonl"), { force: true }));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("codex CLI adapter", () => {
  it("success: last message passes our schema check; usage is charged", async () => {
    const r = await adapter("glm-ok").complete(req(), validate);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ verdict: "ok" });
    expect(r.usage.inputTokens).toBe(950);
    expect(r.usage.outputTokens).toBe(300);
  });

  it("runs codex exec with fixed flags, prompt on stdin, key only in env, a fresh CODEX_HOME", async () => {
    await adapter("glm-ok").complete(req(), validate);
    const [c] = calls();
    expect(c).toBeDefined();
    expect(c!.args.slice(0, 4)).toEqual([
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
    ]);
    expect(c!.args[c!.args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(c!.args.at(-1)).toBe("-");
    expect(c!.stdin).toContain("USER-MARKER");
    expect(JSON.stringify(c!.args)).not.toContain(KEY);
    expect(JSON.stringify(c!.args)).not.toContain("SYSTEM-MARKER");
    expect(c!.env[CODEX_KEY_ENV]).toBe(KEY);
    expect(c!.env.CODEX_HOME).toBe(c!.cwd);
    expect(c!.env.HOME).toBe(c!.cwd);
    expect(Object.keys(c!.env).sort()).toEqual(
      [
        "CODEX_HOME",
        "HOME",
        "LANG",
        "NO_COLOR",
        "PATH",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        CODEX_KEY_ENV,
      ].sort(),
    );
    // No ChatGPT login is ever present or read.
    expect(c!.homeFiles).not.toContain("auth.json");
    expect(c!.config).not.toContain(KEY);
    expect(c!.config).toContain('wire_api = "responses"');
    expect(c!.config).toContain(`env_key = "${CODEX_KEY_ENV}"`);
    expect(c!.config).toContain("shell_tool = false");
    expect(c!.config).toContain('sandbox_mode = "read-only"');
    expect(c!.config).toContain("SYSTEM-MARKER");
    // The per-call folder is removed.
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it("a tool call in the event stream fails the call", async () => {
    const r = await adapter("glm-tool").complete(req(), validate);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toContain("command_execution");
  });

  it("a failed turn fails the call and the key is scrubbed", async () => {
    const r = await adapter("glm-fail").complete(req(), validate);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).not.toContain(KEY);
    expect(r.error.message).toContain("[redacted]");
  });

  it("missing usage is charged at the worst case", async () => {
    const r = await adapter("glm-nousage").complete(req(), validate);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.usage.outputTokens).toBe(4000);
  });

  it("timeout kills the child and fails", async () => {
    const r = await adapter("glm-hang", 500).complete(req(), validate);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("timeout");
  });

  it("refuses a Claude subscription token and a missing base URL", async () => {
    const t = await adapter("glm-ok", 20_000, TOKEN).complete(req(), validate);
    expect(t.ok).toBe(false);
    const noUrl = createCodexCliAdapter(
      { ...spec("glm-ok"), baseUrl: undefined } as unknown as ModelSpec,
      {
        apiKey: KEY,
        timeoutMs: 5000,
        meter: createMeter(100),
        path: PATH,
        tmpRoot: workRoot,
      },
    );
    expect((await noUrl.complete(req(), validate)).ok).toBe(false);
    expect(calls()).toEqual([]);
  });

  it("the TOML string survives quotes, backslashes, newlines and control characters", () => {
    const toml = buildCodexConfig(spec("glm-x"), 'a "b" \\ c\nd\u0001e\u007f');
    expect(toml).toContain(
      'developer_instructions = "a \\"b\\" \\\\ c\\nd\\u0001e\\u007F"',
    );
  });

  it("parseCodexEvents ignores non-JSON lines and sums usage", () => {
    const ev = parseCodexEvents(
      [
        "Reading prompt from stdin...",
        '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":2}}',
        "{bad",
      ].join("\n"),
    );
    expect(ev.completed).toBe(true);
    expect(ev.usage).toEqual({ inputTokens: 5, outputTokens: 2 });
  });
});

describe("config: codex-cli", () => {
  const base = {
    "reviewer-provider": "claude-cli",
    "reviewer-model": "claude-sonnet-5-5",
    "reviewer-price-in-per-mtok": "3",
    "reviewer-price-out-per-mtok": "15",
    "adversary-provider": "codex-cli",
    "adversary-model": "glm-5.4",
    "adversary-api-key-env": "ZAI_KEY",
    "adversary-price-in-per-mtok": "1",
    "adversary-price-out-per-mtok": "2",
  };
  it("needs a base URL and resolves the family from the model id", () => {
    expect(() => loadConfig(base, null)).toThrow(
      /base-url is required for codex-cli/,
    );
    const { config } = loadConfig(
      { ...base, "adversary-base-url": "https://api.z.ai/api/v1" },
      null,
    );
    expect(config.adversary?.provider).toBe("codex-cli");
    expect(config.adversary?.family).toBe("glm");
  });
  it("the Action does not run codex-cli (no pinned binary there)", async () => {
    const { realAdapterFactory } = await import("../../src/entry/review.js");
    const make = realAdapterFactory({ ZAI_KEY: KEY, PATH }, fetch);
    const r = await make(spec("glm-ok"), createMeter(10)).complete(
      req(),
      validate,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toContain("local runner");
  });
});

describe("claude CLI adapter: host options (local runner)", () => {
  it("checkHostEnv allows a loopback pass-through and off-switches only", () => {
    expect(() =>
      checkHostEnv({
        ANTHROPIC_BASE_URL: "http://127.0.0.1:8088/anthropic",
        DISABLE_TELEMETRY: "1",
      }),
    ).not.toThrow();
    for (const bad of [
      { ANTHROPIC_BASE_URL: "https://api.example.com" },
      { ANTHROPIC_BASE_URL: "http://10.0.0.5:8080" },
      { ANTHROPIC_API_KEY: "x" },
      { ANTHROPIC_AUTH_TOKEN: "x" },
      { CLAUDE_CODE_OAUTH_TOKEN: "x" },
      { DISABLE_TELEMETRY: "1\nX=2" },
    ])
      expect(() => checkHostEnv(bad as Record<string, string>)).toThrow();
  });

  it("a refused host env fails the call before any process starts", async () => {
    const a = createClaudeCliAdapter(
      {
        provider: "claude-cli",
        model: "m",
        family: "claude",
        maxOutputTokens: 100,
        priceInPerMTok: 1,
        priceOutPerMTok: 1,
      },
      {
        token: TOKEN,
        timeoutMs: 1000,
        meter: createMeter(1),
        path: PATH,
        tmpRoot: workRoot,
        hostEnv: { ANTHROPIC_API_KEY: "x" },
      },
    );
    const r = await a.complete(req(), validate);
    expect(r.ok).toBe(false);
    expect(readdirSync(workRoot)).toEqual([]);
  });
});

describe("postReview without a check run", () => {
  it("posts the review and never calls createCheckRun", async () => {
    let checks = 0;
    const reviews: { body: string }[] = [];
    const w: GitHubWriter = {
      createReview: async (_r, _p, _s, body) => {
        reviews.push({ body });
        return { ok: true };
      },
      listReviews: async () => [],
      createCheckRun: async () => {
        checks++;
        return { ok: true };
      },
    };
    const r = await postReview(w, result(), {
      checkName: "x",
      setCheck: false,
      writeSummary: () => {},
    });
    expect(r.delivered).toBe("inline");
    expect(reviews).toHaveLength(1);
    expect(checks).toBe(0);
  });
});
