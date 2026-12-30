import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { claudeArgs, parseVerdict, runClaudeWithKeys, shouldRetryWithAnotherKey, startIdentityTokenFile, type ClaudeRun } from "../src/claude.ts";
import { anthropicApiKeys, claudeAuthEnv, runAll, shuffleApiKeys, untrustedEnv } from "../src/commands.ts";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.ts";
import { buildPrompt } from "../src/prompt.ts";

test("Claude may stage and run the repository's commands, but not commit, push or reach the network", () => {
  const args = claudeArgs({ model: "claude-opus-5-5", maxBudgetUsd: 5, commands: ["npm ci", "npm test"] });
  const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
  assert.ok(allowed.includes("Bash(git add:*)"));
  assert.ok(allowed.includes("Bash(npm test:*)"));
  assert.ok(!allowed.some((tool) => /push|commit|curl|^Bash\(gh /.test(tool)));
  assert.ok(!allowed.includes("WebFetch") && !allowed.includes("Bash"));
  const denied = args.slice(args.indexOf("--disallowedTools") + 1);
  for (const tool of ["Bash(git commit:*)", "Bash(git push:*)", "Bash(git merge:*)", "Bash(git reset:*)"]) assert.ok(denied.includes(tool), tool);
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
});

test("the pull request's commands get no GitHub or Claude credentials; Claude Code gets only the Claude settings that are set", () => {
  const given = {
    CHUSAI_GITHUB_TOKEN: "t",
    GH_TOKEN: "t",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t",
    SECRETS_JSON: '{"OTHER":"x"}',
    ANTHROPIC_API_KEY: "sgk_a.sgu_b",
    ANTHROPIC_API_KEY_1: "sgk_1.sgu_1",
    ANTHROPIC_API_KEY_2: "sgk_2.sgu_2",
    CHUSAI_ANTHROPIC_API_KEY_EXTRA: "sgk_e.sgu_e",
    ANTHROPIC_BASE_URL: "https://si.sigw.4rtofl.org/anthropic",
    ANTHROPIC_FEDERATION_RULE_ID: "",
    NODE_AUTH_TOKEN: "read-packages",
    PATH: "/bin",
  };
  assert.deepEqual(untrustedEnv(given), { NODE_AUTH_TOKEN: "read-packages", PATH: "/bin" });
  assert.deepEqual(claudeAuthEnv(given), { ANTHROPIC_API_KEY: "sgk_a.sgu_b", ANTHROPIC_BASE_URL: "https://si.sigw.4rtofl.org/anthropic" });
});

test("multiple API keys are collected from ANTHROPIC_API_KEY and ANTHROPIC_API_KEY_*, deduplicated, and shuffled", () => {
  const keys = anthropicApiKeys({
    ANTHROPIC_API_KEY_B: " sgk_b.sgu_b ",
    ANTHROPIC_API_KEY: "sgk_a.sgu_a",
    ANTHROPIC_API_KEY_A: "sgk_a.sgu_a",
    ANTHROPIC_API_KEY_EMPTY: "   ",
    ANTHROPIC_API_KEY_C: "sgk_c.sgu_c",
    OTHER_KEY: "ignored",
  });
  assert.deepEqual(keys, [
    { name: "ANTHROPIC_API_KEY", value: "sgk_a.sgu_a" },
    { name: "ANTHROPIC_API_KEY_B", value: "sgk_b.sgu_b" },
    { name: "ANTHROPIC_API_KEY_C", value: "sgk_c.sgu_c" },
  ]);
  // Always picking index 0 rotates the array predictably under Fisher-Yates.
  assert.deepEqual(
    shuffleApiKeys(keys, () => 0).map((key) => key.name),
    ["ANTHROPIC_API_KEY_B", "ANTHROPIC_API_KEY_C", "ANTHROPIC_API_KEY"],
  );
});

test("runClaudeWithKeys retries with remaining keys on API/quota failures, resets before retry, and stops on non-key failures", async () => {
  const keys = [
    { name: "ANTHROPIC_API_KEY_1", value: "k1" },
    { name: "ANTHROPIC_API_KEY_2", value: "k2" },
    { name: "ANTHROPIC_API_KEY_3", value: "k3" },
  ];
  const tried: string[] = [];
  let resets = 0;
  const logs: string[] = [];
  const ok = await runClaudeWithKeys({
    keys,
    log: (line) => logs.push(line),
    reset: async () => {
      resets++;
    },
    run: async (key): Promise<ClaudeRun> => {
      tried.push(key?.name ?? "none");
      if (key?.name === "ANTHROPIC_API_KEY_1") {
        return {
          verdict: null,
          error: "Claude が判定を返しませんでした（success: API Error: Request rejected (429) · [sigw] sigw キーの今月の上限額に達しました）",
          stoppedBy: "failure",
          costUsd: 0.1,
          turns: 1,
          durationMs: 1000,
        };
      }
      return {
        verdict: { outcome: "resolved", summary: "ok", files: [], questions: [] },
        error: null,
        stoppedBy: null,
        costUsd: 0.25,
        turns: 3,
        durationMs: 2000,
      };
    },
  });
  assert.deepEqual(tried, ["ANTHROPIC_API_KEY_1", "ANTHROPIC_API_KEY_2"]);
  assert.equal(resets, 1);
  assert.equal(ok.verdict?.outcome, "resolved");
  assert.equal(ok.costUsd, 0.35);
  assert.equal(ok.turns, 4);
  assert.equal(ok.durationMs, 3000);
  // Logs show key names, never key values.
  assert.ok(logs.every((line) => !line.includes("k1") && !line.includes("k2")));

  // Budget/timeout limits and launch failures do not retry another key.
  assert.equal(shouldRetryWithAnotherKey({ verdict: null, error: "上限に達しました", stoppedBy: "limit", costUsd: null, turns: null, durationMs: 0 }), false);
  assert.equal(
    shouldRetryWithAnotherKey({ verdict: null, error: "Claude Code を起動できませんでした: ENOENT", stoppedBy: "failure", costUsd: null, turns: null, durationMs: 0 }),
    false,
  );
  const limitTried: string[] = [];
  await runClaudeWithKeys({
    keys,
    log: () => {},
    run: async (key) => {
      limitTried.push(key?.name ?? "none");
      return { verdict: null, error: "費用の上限に達しました", stoppedBy: "limit", costUsd: 5, turns: 10, durationMs: 100 };
    },
  });
  assert.deepEqual(limitTried, ["ANTHROPIC_API_KEY_1"]);
});

test("a command that fails once and then passes counts as passed; one that keeps failing does not", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "chusai-flaky-"));
  try {
    const options = { cwd: dir, env: process.env, timeoutMs: 10_000 };
    const [flaky] = await runAll(["if [ -e seen ]; then exit 0; else touch seen; echo first; exit 1; fi"], options);
    assert.equal(flaky?.ok, true);
    assert.equal(flaky?.flaky, true);
    assert.match(flaky?.tail ?? "", /first/);
    const results = await runAll(["false", "true"], options);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the identity token file holds a GitHub OIDC token for the Claude API audience", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "chusai-wif-"));
  const requested: URL[] = [];
  const fakeFetch = (async (url: URL) => {
    requested.push(url);
    return new Response(JSON.stringify({ value: "jwt-1" }));
  }) as typeof fetch;
  const identity = await startIdentityTokenFile({ ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/x?a=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "r" }, dir, fakeFetch);
  try {
    assert.equal(requested[0]?.searchParams.get("audience"), "https://api.anthropic.com");
    assert.equal(requested[0]?.searchParams.get("a"), "1");
    assert.equal(readFileSync(identity.env.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "", "utf8"), "jwt-1");
    assert.equal(identity.env.ANTHROPIC_PROFILE, "default");
  } finally {
    await identity.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a verdict without the required fields is no verdict", () => {
  assert.equal(parseVerdict({ outcome: "resolved", summary: "x", files: [] }), null);
  assert.equal(parseVerdict({ outcome: "maybe", summary: "x", files: [], questions: [] }), null);
  assert.equal(parseVerdict({ outcome: "needs_human", summary: "x", files: [], questions: ["q"] })?.questions[0], "q");
});

test("text from the pull request is not expanded as a placeholder", async () => {
  const prompt = await buildPrompt({
    repository: "o/r",
    number: 1,
    title: "{{task}} in the title",
    branch: "feat",
    headSha: "a",
    defaultBranch: "main",
    mainSha: "b",
    files: ["x.ts"],
    config: DEFAULT_CONFIG,
  });
  assert.match(prompt, /「\{\{task\}\} in the title」/);
  assert.doesNotMatch(prompt, /\{\{(?!task\}\} in)/);
});

test("settings: defaults for missing keys, and mistakes are rejected", () => {
  assert.deepEqual(parseConfig({}, "c.json"), DEFAULT_CONFIG);
  assert.equal(parseConfig({ lockfile: null }, "c.json").lockfile, null);
  assert.throws(() => parseConfig({ verfy: [] }, "c.json"), /unknown key "verfy"/);
  assert.throws(() => parseConfig({ verify: [] }, "c.json"), /at least one/);
  assert.throws(() => parseConfig({ install: "npm ci" }, "c.json"), /array of commands/);
  assert.throws(() => parseConfig({ maxBudgetUsd: 0 }, "c.json"), /positive number/);
});
