import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { GitHubApi, PullRequest } from "../src/github.ts";
import { selectTargets, type Trigger } from "../src/select.ts";
import { readWorkflow, simulate, type Situation } from "./workflow.ts";

const workflow = readWorkflow(".github/workflows/resolve.yml");

function pull(number: number, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number,
    title: "Add a feature",
    state: "open",
    draft: false,
    html_url: `https://github.com/o/r/pull/${number}`,
    user: { login: "someone" },
    labels: [],
    head: { sha: `head-${number}`, ref: `feat-${number}`, repo: { full_name: "o/r" } },
    base: { sha: "main-sha", ref: "main" },
    ...overrides,
  };
}

// The `select` command itself, on what GitHub says now.
function selecting(trigger: Trigger, pulls: PullRequest[], number?: number): Situation["select"] {
  const github = {
    repository: "o/r",
    pull: async (wanted: number) => pulls.find((item) => item.number === wanted)!,
    openPulls: async () => pulls,
    commitsBehind: async () => 1,
  } as unknown as GitHubApi;
  return async () => {
    const { targets } = await selectTargets({ github, config: DEFAULT_CONFIG, defaultBranch: "main", trigger, ...(number ? { number } : {}) });
    return targets.map((target) => target.number);
  };
}

function onPull(action: string, now: PullRequest, extra: { changes?: unknown; secrets?: Record<string, string>; event?: PullRequest } = {}): Situation {
  return {
    event: "pull_request",
    payload: { action, number: now.number, pull_request: extra.event ?? now, ...(extra.changes ? { changes: extra.changes } : {}) },
    ...(extra.secrets ? { secrets: extra.secrets } : {}),
    select: selecting("pull_request", [now], now.number),
  };
}

function onPush(pulls: PullRequest[], secrets?: Record<string, string>): Situation {
  return { event: "push", payload: { ref: "refs/heads/main" }, ...(secrets ? { secrets } : {}), select: selecting("push", pulls) };
}

const CHECKOUT = "actions/checkout";

test("1: a pull request event selects and resolves in one job", async () => {
  for (const action of ["opened", "reopened", "synchronize", "ready_for_review"]) {
    const ran = await simulate(workflow, onPull(action, pull(7)));
    assert.deepEqual(ran.map((job) => job.name), ["resolve (7)"], action);
    assert.deepEqual(ran[0]?.steps, ["secrets", "token", "select", CHECKOUT, "resolve"], action);
    assert.equal(ran[0]?.resolved, 7);
    assert.equal(ran[0]?.group, "chusai-o/r-7");
  }
});

test("2: a pull request that is not a target ends in success before the checkout, going by what GitHub says now", async () => {
  const before = pull(7);
  const cases: [string, PullRequest][] = [
    ["the skip label, put on after the event", pull(7, { labels: [{ name: "chusai:skip" }] })],
    ["a fork", pull(7, { head: { sha: "s", ref: "feat", repo: { full_name: "someone/r" } } })],
    ["closed after the event", pull(7, { state: "closed" })],
  ];
  for (const [name, now] of cases) {
    const ran = await simulate(workflow, onPull("synchronize", now, { event: before }));
    assert.deepEqual(ran.map((job) => [job.name, job.result]), [["resolve (7)", "success"]], name);
    assert.deepEqual(ran[0]?.steps, ["secrets", "token", "select"], name);
  }
});

test("a failed selection in a pull request event fails the job before the checkout", async () => {
  const ran = await simulate(workflow, { ...onPull("opened", pull(7)), select: () => Promise.reject(new Error("502")) });
  assert.deepEqual(ran.map((job) => job.result), ["failure"]);
  assert.deepEqual(ran[0]?.steps, ["secrets", "token", "select"]);
});

test("3: editing the title or the body starts no job", async () => {
  for (const changes of [{ title: { from: "Old" } }, { body: { from: "Old" } }, { title: { from: "Old" }, body: { from: "Old" } }]) {
    assert.deepEqual(await simulate(workflow, onPull("edited", pull(7), { changes })), []);
  }
});

test("4: retargeting a pull request to the default branch starts the job", async () => {
  const changes = { base: { ref: { from: "feat-6" }, sha: { from: "s" } } };
  const ran = await simulate(workflow, onPull("edited", pull(7), { changes }));
  assert.deepEqual(ran.map((job) => job.resolved), [7]);
  assert.ok(readWorkflow("examples/chusai.yml").on.pull_request?.types?.includes("edited"), "the example listens to edited");
});

test("a pull request whose base is not the default branch starts no job", async () => {
  const stacked = pull(7, { base: { sha: "s", ref: "feat-6" } });
  assert.deepEqual(await simulate(workflow, onPull("opened", stacked)), []);
  const changes = { base: { ref: { from: "main" }, sha: { from: "s" } } };
  assert.deepEqual(await simulate(workflow, onPull("edited", stacked, { changes })), []);
});

test("5: a push to the default branch selects the open pull requests and resolves each in a job of its own", async () => {
  const skipped = pull(8, { labels: [{ name: "chusai:skip" }] });
  const ran = await simulate(workflow, onPush([pull(7), skipped, pull(9)]));
  assert.deepEqual(ran.map((job) => job.name), ["select", "resolve (7)", "resolve (9)"]);
  assert.deepEqual(ran.map((job) => job.resolved), [null, 7, 9]);
  assert.deepEqual(ran.map((job) => job.group), [null, "chusai-o/r-7", "chusai-o/r-9"]);
  assert.ok(!ran[0]?.steps.includes(CHECKOUT));
  // The pull request is not selected again: its job goes straight on.
  assert.deepEqual(ran[1]?.steps.slice(-3), ["token", CHECKOUT, "resolve"]);
  assert.ok(!ran[1]?.steps.includes("select"));

  const { strategy, concurrency } = workflow.jobs.resolve!;
  assert.equal(strategy?.["max-parallel"], "${{ inputs.max-parallel }}");
  assert.equal(strategy?.["fail-fast"], false);
  assert.equal(concurrency?.["cancel-in-progress"], true);
});

test("a push with nothing to look at, or whose selection fails, resolves nothing", async () => {
  assert.deepEqual((await simulate(workflow, onPush([]))).map((job) => job.name), ["select"]);
  const failed = await simulate(workflow, { ...onPush([pull(7)]), select: () => Promise.reject(new Error("502")) });
  assert.deepEqual(failed.map((job) => [job.name, job.result]), [["select", "failure"]]);
});

test("6: without the credentials a run leaves a notice and succeeds", async () => {
  for (const secrets of [{}, { "app-id": "1", "app-private-key": "key" }, { "anthropic-api-key": "sk" }] as Record<string, string>[]) {
    for (const situation of [onPull("opened", pull(7), { secrets }), onPush([pull(7)], secrets)]) {
      const ran = await simulate(workflow, situation);
      assert.deepEqual(ran.map((job) => job.result), ["success"], situation.event);
      assert.deepEqual(ran[0]?.steps, ["secrets"], situation.event);
      assert.match(ran[0]?.output ?? "", /^::notice::The credentials for Chusai are not available here/);
    }
  }
});
