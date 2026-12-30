import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { GitHubApi, PullRequest } from "../src/github.ts";
import { selectTargets } from "../src/select.ts";
import { BOT } from "./helpers.ts";
import { readWorkflow, simulate, type Situation } from "./workflow.ts";

const workflow = readWorkflow(".github/workflows/resolve.yml");

function pull(number: number, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number,
    title: "Add a feature",
    state: "open",
    draft: false,
    mergeable: false,
    html_url: `https://github.com/o/r/pull/${number}`,
    user: { login: "someone" },
    labels: [],
    head: { sha: `head-${number}`, ref: `feat-${number}`, repo: { full_name: "o/r" } },
    base: { sha: "main-sha", ref: "main" },
    ...overrides,
  };
}

// The `select` command itself, on what GitHub says now.
function selecting(pulls: PullRequest[], number?: number): Situation["select"] {
  const github = {
    repository: "o/r",
    pull: async (wanted: number) => pulls.find((item) => item.number === wanted)!,
    openPulls: async () => pulls,
    issueComments: async () => [],
    reviews: async () => [],
  } as unknown as GitHubApi;
  return async () => {
    const params = { github, config: DEFAULT_CONFIG, defaultBranch: "main", botLogin: BOT, dryRun: false, runUrl: null, sleep: async () => {} };
    return (await selectTargets({ ...params, ...(number ? { number } : {}) })).targets;
  };
}

function onPull(action: string, now: PullRequest, extra: { changes?: unknown; secrets?: Record<string, string>; event?: PullRequest } = {}): Situation {
  return {
    event: "pull_request",
    payload: { action, number: now.number, pull_request: extra.event ?? now, ...(extra.changes ? { changes: extra.changes } : {}) },
    ...(extra.secrets ? { secrets: extra.secrets } : {}),
    select: selecting([now], now.number),
  };
}

function onPush(pulls: PullRequest[], secrets?: Record<string, string>): Situation {
  return { event: "push", payload: { ref: "refs/heads/main" }, ...(secrets ? { secrets } : {}), select: selecting(pulls) };
}

const CHECKOUT = "actions/checkout";

test("8: a pull request event selects and resolves in one job", async () => {
  for (const action of ["opened", "reopened", "synchronize", "ready_for_review"]) {
    const ran = await simulate(workflow, onPull(action, pull(7)));
    assert.deepEqual(ran.map((job) => job.name), ["resolve (7)"], action);
    assert.deepEqual(ran[0]?.steps, ["secrets", "target", "token", "select", CHECKOUT, "api-keys", "resolve"], action);
    assert.equal(ran[0]?.resolved, 7);
    assert.equal(ran[0]?.group, "chusai-o/r-7");
  }
});

test("a pull request that is not a target ends in success before the checkout, going by what GitHub says now", async () => {
  const before = pull(7);
  const cases: [string, PullRequest][] = [
    ["the skip label, put on after the event", pull(7, { labels: [{ name: "chusai:skip" }] })],
    ["a fork", pull(7, { head: { sha: "s", ref: "feat", repo: { full_name: "someone/r" } } })],
    ["closed after the event", pull(7, { state: "closed" })],
    ["made a draft after the event", pull(7, { draft: true })],
    ["no conflict", pull(7, { mergeable: true })],
  ];
  for (const [name, now] of cases) {
    const ran = await simulate(workflow, onPull("synchronize", now, { event: before }));
    assert.deepEqual(ran.map((job) => [job.name, job.result]), [["resolve (7)", "success"]], name);
    assert.deepEqual(ran[0]?.steps, ["secrets", "target", "token", "select"], name);
  }
});

test("a failed selection in a pull request event fails the job before the checkout", async () => {
  const ran = await simulate(workflow, { ...onPull("opened", pull(7)), select: () => Promise.reject(new Error("502")) });
  assert.deepEqual(ran.map((job) => job.result), ["failure"]);
  assert.deepEqual(ran[0]?.steps, ["secrets", "target", "token", "select"]);
});

test("editing the title or the body starts no job", async () => {
  for (const changes of [{ title: { from: "Old" } }, { body: { from: "Old" } }, { title: { from: "Old" }, body: { from: "Old" } }]) {
    assert.deepEqual(await simulate(workflow, onPull("edited", pull(7), { changes })), []);
  }
});

test("retargeting a pull request to the default branch starts the job", async () => {
  const changes = { base: { ref: { from: "feat-6" }, sha: { from: "s" } } };
  const ran = await simulate(workflow, onPull("edited", pull(7), { changes }));
  assert.deepEqual(ran.map((job) => job.resolved), [7]);
});

test("a pull request whose base is not the default branch starts no job", async () => {
  const stacked = pull(7, { base: { sha: "s", ref: "feat-6" } });
  assert.deepEqual(await simulate(workflow, onPull("opened", stacked)), []);
  const changes = { base: { ref: { from: "main" }, sha: { from: "s" } } };
  assert.deepEqual(await simulate(workflow, onPull("edited", stacked, { changes })), []);
});

test("8: a push to the default branch selects the open pull requests and resolves each in a job of its own", async () => {
  const skipped = pull(8, { labels: [{ name: "chusai:skip" }] });
  const others = [skipped, pull(10, { draft: true }), pull(11, { mergeable: true })];
  const ran = await simulate(workflow, onPush([pull(7), ...others, pull(9)]));
  assert.deepEqual(ran.map((job) => job.name), ["select", "resolve (7)", "resolve (9)"]);
  assert.deepEqual(ran.map((job) => job.resolved), [null, 7, 9]);
  assert.deepEqual(ran.map((job) => job.group), [null, "chusai-o/r-7", "chusai-o/r-9"]);
  assert.ok(!ran[0]?.steps.includes(CHECKOUT));
  // The pull request is not selected again: its job goes straight on.
  assert.deepEqual(ran[1]?.steps.slice(-4), ["token", CHECKOUT, "api-keys", "resolve"]);
  assert.ok(!ran[1]?.steps.includes("select"));

  // Everything is about the repository that called.
  for (const job of ran) {
    assert.equal(job.given.token?.owner, "o");
    assert.equal(job.given.token?.repositories, "r");
  }
  assert.equal(ran[1]?.given[CHECKOUT]?.repository, "o/r");
  assert.equal(ran[1]?.given[CHECKOUT]?.ref, "main");
  assert.equal(ran[1]?.given.resolve?.repository, "o/r");

  const { strategy, concurrency } = workflow.jobs.resolve!;
  assert.equal(strategy?.["max-parallel"], "${{ inputs.max-parallel }}");
  assert.equal(strategy?.["fail-fast"], false);
  assert.equal(concurrency?.["cancel-in-progress"], true);
});

test("a schedule does what a push does, though its event does not say which repository it is", async () => {
  const pulls = [pull(7), pull(10, { draft: true }), pull(11, { mergeable: true })];
  const ran = await simulate(workflow, { event: "schedule", payload: { schedule: "7 19 * * *", repository: undefined }, select: selecting(pulls) });
  assert.deepEqual(ran.map((job) => job.name), ["select", "resolve (7)"]);
  assert.equal(ran[0]?.given.token?.repositories, "r");
  assert.equal(ran[1]?.given.token?.repositories, "r");
  assert.equal(ran[1]?.given[CHECKOUT]?.ref, "main");
  assert.equal(ran[1]?.resolved, 7);
});

function onLabel(name: string, now: PullRequest): Situation {
  const { payload } = onPull("labeled", now);
  return { event: "pull_request_target", payload: { ...payload, label: { name } }, select: async () => [now.number] };
}

test("the label chusai:run starts the job, for a draft too; another label starts none", async () => {
  for (const draft of [false, true]) {
    const ran = await simulate(workflow, onLabel("chusai:run", pull(7, { draft })));
    assert.deepEqual(ran.map((job) => job.resolved), [7]);
    assert.deepEqual(await simulate(workflow, onLabel("bug", pull(7, { draft }))), []);
  }
  const stacked = pull(7, { base: { sha: "s", ref: "feat-6" } });
  assert.deepEqual(await simulate(workflow, onLabel("chusai:run", stacked)), []);
});

test("the example listens to the label with the event that GitHub sends for a pull request that conflicts", () => {
  const { on } = readWorkflow("examples/chusai.yml");
  assert.deepEqual(Object.keys(on), ["schedule", "pull_request_target"]);
  assert.deepEqual(on.pull_request_target?.types, ["labeled"]);
});

test("1: an event on a draft starts no job; taking it out of draft does", async () => {
  for (const action of ["opened", "synchronize"]) assert.deepEqual(await simulate(workflow, onPull(action, pull(7, { draft: true }))), [], action);
  const ran = await simulate(workflow, onPull("ready_for_review", pull(7)));
  assert.deepEqual(ran.map((job) => job.resolved), [7]);
});

test("a push with nothing to look at, or whose selection fails, resolves nothing", async () => {
  assert.deepEqual((await simulate(workflow, onPush([]))).map((job) => job.name), ["select"]);
  const failed = await simulate(workflow, { ...onPush([pull(7)]), select: () => Promise.reject(new Error("502")) });
  assert.deepEqual(failed.map((job) => [job.name, job.result]), [["select", "failure"]]);
});

// Gasho.Epic (here o/r) naming a pull request of another repository, whose default branch is `trunk`.
function onCall(event: string, inputs: Record<string, unknown>, payload: Record<string, unknown> = {}, select = async () => [42]): Situation {
  return { event, payload, inputs, select, defaultBranch: "trunk" };
}

test("7: a call that names a repository and a pull request works on that one, whatever event the caller runs on", async () => {
  const inputs = { repository: "p/other.repo", "pull-request": 42 };
  const events: [string, Record<string, unknown>][] = [
    ["workflow_dispatch", {}],
    ["schedule", {}],
    ["push", { ref: "refs/heads/main" }],
    ["pull_request", { action: "edited", pull_request: pull(7, { draft: true }), changes: { title: { from: "Old" } } }],
  ];
  for (const [event, payload] of events) {
    const ran = await simulate(workflow, onCall(event, inputs, payload));
    assert.deepEqual(ran.map((job) => [job.name, job.result, job.resolved]), [["resolve (42)", "success", 42]], event);
    const { given, steps, group } = ran[0]!;
    assert.deepEqual(steps, ["secrets", "target", "token", "select", CHECKOUT, "api-keys", "resolve"], event);
    assert.equal(given.token?.owner, "p");
    assert.equal(given.token?.repositories, "other.repo");
    assert.equal(given.select?.repository, "p/other.repo");
    assert.equal(given.select?.pr, "42");
    assert.equal(given[CHECKOUT]?.repository, "p/other.repo");
    assert.equal(given[CHECKOUT]?.ref, "trunk");
    assert.equal(given.resolve?.repository, "p/other.repo");
    assert.equal(group, "chusai-p/other.repo-42");
  }
});

test("7: a call for a pull request that is not a target ends in success before the checkout", async () => {
  const ran = await simulate(workflow, onCall("workflow_dispatch", { repository: "p/other", "pull-request": 42 }, {}, async () => []));
  assert.deepEqual(ran.map((job) => [job.result, job.steps]), [["success", ["secrets", "target", "token", "select"]]]);
});

test("a call with a pull request alone means the caller's own repository", async () => {
  const ran = await simulate(workflow, onCall("workflow_dispatch", { "pull-request": 42 }));
  assert.equal(ran[0]?.resolved, 42);
  assert.equal(ran[0]?.given[CHECKOUT]?.repository, "o/r");
});

test("a call with a repository alone, or a malformed one, fails before a token is made", async () => {
  const events: [string, Record<string, unknown>][] = [["push", {}], ["pull_request", { action: "opened", pull_request: pull(7) }]];
  for (const [event, payload] of events) {
    const ran = await simulate(workflow, onCall(event, { repository: "p/other" }, payload));
    assert.deepEqual(ran.map((job) => [job.result, job.steps]), [["failure", ["secrets", "target"]]], event);
  }
  for (const repository of ["other", "p/other/x", "p/o ther", "p/other\nname=x"]) {
    const ran = await simulate(workflow, onCall("workflow_dispatch", { repository, "pull-request": 42 }));
    assert.deepEqual(ran.map((job) => [job.result, job.steps]), [["failure", ["secrets", "target"]]], repository);
  }
});

test("both selections are told about a dry run and the App, since they may dismiss a review", async () => {
  const inputs = { "dry-run": true };
  const pushed = await simulate(workflow, { ...onPush([pull(7)]), inputs });
  const event = await simulate(workflow, { ...onPull("opened", pull(7)), inputs });
  for (const job of [pushed[0], event[0]]) {
    assert.equal(job?.given.select?.["dry-run"], "true");
    assert.ok(job?.given.select && "app-slug" in job.given.select);
  }
});

test("without the credentials a run leaves a notice and succeeds", async () => {
  for (const secrets of [{}, { "app-id": "1", "app-private-key": "key" }, { "anthropic-api-key": "sk" }] as Record<string, string>[]) {
    for (const situation of [onPull("opened", pull(7), { secrets }), onPush([pull(7)], secrets)]) {
      const ran = await simulate(workflow, situation);
      assert.deepEqual(ran.map((job) => job.result), ["success"], situation.event);
      assert.deepEqual(ran[0]?.steps, ["secrets"], situation.event);
      assert.match(ran[0]?.output ?? "", /^::notice::The credentials for Chusai are not available here/);
    }
  }
});

test("inherited CHUSAI_ANTHROPIC_API_KEY_* secrets are forwarded as ANTHROPIC_API_KEY_* without unrelated secrets", async () => {
  const secrets = {
    CHUSAI_APP_ID: "42",
    CHUSAI_APP_PRIVATE_KEY: "pem",
    CHUSAI_ANTHROPIC_API_KEY: "sgk_0.sgu_0",
    CHUSAI_ANTHROPIC_API_KEY_1: "sgk_1.sgu_1",
    CHUSAI_ANTHROPIC_API_KEY_TOTOSUKI: "sgk_2.sgu_2",
    UNRELATED_TOKEN: "must-not-leak",
  };
  for (const situation of [onPull("opened", pull(7), { secrets }), onPush([pull(7)], secrets)]) {
    const ran = await simulate(workflow, situation);
    const resolveJob = ran.find((job) => job.name === "resolve (7)");
    assert.equal(resolveJob?.result, "success");
    assert.equal(resolveJob?.given.token?.["app-id"], "42");
    assert.equal(resolveJob?.given.resolve?.["anthropic-api-key"], "sgk_0.sgu_0");
    assert.deepEqual(resolveJob?.env, {
      ANTHROPIC_API_KEY_1: "sgk_1.sgu_1",
      ANTHROPIC_API_KEY_TOTOSUKI: "sgk_2.sgu_2",
    });
    assert.match(resolveJob?.output ?? "", /::add-mask::sgk_1\.sgu_1/);
    assert.match(resolveJob?.output ?? "", /::add-mask::sgk_2\.sgu_2/);
    assert.doesNotMatch(resolveJob?.output ?? "", /must-not-leak/);
  }

  // Named keys alone (without CHUSAI_ANTHROPIC_API_KEY) also satisfy the credentials check.
  const namedOnly = {
    CHUSAI_APP_ID: "42",
    CHUSAI_APP_PRIVATE_KEY: "pem",
    CHUSAI_ANTHROPIC_API_KEY_A: "sgk_a.sgu_a",
  };
  const ranNamedOnly = await simulate(workflow, onPull("opened", pull(7), { secrets: namedOnly }));
  assert.equal(ranNamedOnly[0]?.resolved, 7);
  assert.deepEqual(ranNamedOnly[0]?.env, { ANTHROPIC_API_KEY_A: "sgk_a.sgu_a" });

  // With WIF configured, api-keys is skipped so no API key is exported.
  const ranWif = await simulate(workflow, {
    ...onPull("opened", pull(7), { secrets }),
    inputs: { "anthropic-federation-rule-id": "fdrl_123" },
  });
  assert.ok(!ranWif[0]?.steps.includes("api-keys"));
  assert.deepEqual(ranWif[0]?.env, {});
});
