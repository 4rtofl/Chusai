import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { PullRequest } from "../src/github.ts";
import { parseMarker } from "../src/render.ts";
import { selectTargets } from "../src/select.ts";
import { BOT, FakeGitHub, Fixture, fakeClaude, resolveIn, verdict } from "./helpers.ts";

let fixture: Fixture;
afterEach(() => fixture?.dispose());

function setUp(): FakeGitHub {
  fixture = new Fixture({ "a.txt": "one\n" });
  fixture.on("main", { "a.txt": "one from main\n" }, "main changes a");
  fixture.on("feat", { "a.txt": "one from feat\n" }, "feat changes a");
  return new FakeGitHub(fixture);
}

// `number` as after a pull request event or in a call that names the pull request; without it, as after a push.
async function select(github: FakeGitHub, number?: number, dryRun = false) {
  const waits: number[] = [];
  const selection = await selectTargets({
    github,
    config: DEFAULT_CONFIG,
    defaultBranch: "main",
    botLogin: BOT,
    dryRun,
    runUrl: null,
    sleep: async (ms) => void waits.push(ms),
    ...(number ? { number } : {}),
  });
  return { targets: selection.targets, reasons: selection.skipped.map((skip) => skip.reason), waits };
}

const BOTH = [undefined, 1];

test("1: a draft is not a target, after a push or a pull request event, whether it conflicts or not", async () => {
  for (const mergeable of [true, false, null]) {
    for (const number of BOTH) {
      const github = setUp();
      github.draft = true;
      github.mergeable = [mergeable];
      const { targets, reasons, waits } = await select(github, number);
      assert.deepEqual(targets, []);
      assert.match(reasons[0] ?? "", /Draft/);
      assert.deepEqual(waits, [], "nothing to wait for");
      fixture.dispose();
    }
  }
});

test("a draft somebody asked for is a target; chusai:skip still keeps it out", async () => {
  const github = setUp();
  github.draft = true;
  const params = { github, config: DEFAULT_CONFIG, defaultBranch: "main", botLogin: BOT, dryRun: false, runUrl: null, number: 1, asked: true };
  assert.deepEqual((await selectTargets(params)).targets, [1]);
  github.labels.push("chusai:skip");
  assert.deepEqual((await selectTargets(params)).targets, []);
});

test("2: a pull request that does not conflict is not a target", async () => {
  for (const number of BOTH) {
    const github = setUp();
    github.mergeable = [true];
    const { targets, reasons } = await select(github, number);
    assert.deepEqual(targets, []);
    assert.match(reasons[0] ?? "", /衝突していない/);
    assert.equal(github.comments.length, 0);
    fixture.dispose();
  }
});

test("3: a pull request that conflicts is a target", async () => {
  for (const number of BOTH) {
    const { targets, waits } = await select(setUp(), number);
    assert.deepEqual(targets, [1]);
    assert.deepEqual(waits, []);
    fixture.dispose();
  }
});

test("while GitHub is still working out whether it conflicts, it is read again; without an answer it is a target", async () => {
  for (const number of BOTH) {
    const github = setUp();
    github.mergeable = [null, null, true];
    const settled = await select(github, number);
    assert.deepEqual(settled.targets, []);
    assert.equal(settled.waits.length, 2);

    github.mergeable = [null];
    const unknown = await select(github, number);
    assert.deepEqual(unknown.targets, [1]);
    assert.ok(unknown.waits.length > 0 && unknown.waits.reduce((sum, ms) => sum + ms, 0) <= 60_000);
    fixture.dispose();
  }
});

async function stuck(github: FakeGitHub): Promise<void> {
  await resolveIn(fixture, github, fakeClaude(() => {}, verdict({ outcome: "needs_human", questions: ["どちら？"] })).run);
  assert.equal(github.blocking().length, 1);
}

test("5: once the conflict is gone, the selection itself dismisses Chusai's change request and settles its comment", async () => {
  const cases: [string, (github: FakeGitHub) => void][] = [
    ["ready", () => {}],
    ["draft", (github) => void (github.draft = true)],
    ["chusai:skip", (github) => github.labels.push("chusai:skip")],
  ];
  for (const [name, change] of cases) {
    for (const number of BOTH) {
      const github = setUp();
      await stuck(github);
      const theirs = github.review("reviewer", "これは直してください");
      change(github);
      const head = fixture.on("feat", { "a.txt": "one from main\n" }, "feat gives in");
      github.mergeable = [null, true];

      const { targets } = await select(github, number);

      assert.deepEqual(targets, [], name);
      assert.deepEqual(github.blocking(), [theirs.body], name);
      assert.deepEqual(parseMarker(github.comments[0]?.body), { state: "settled", head, main: fixture.remoteHead("main") }, name);
      fixture.dispose();
    }
  }
});

test("a comment that Claude Code failed is settled too once the conflict is gone", async () => {
  const github = setUp();
  await resolveIn(fixture, github, fakeClaude(() => {}, null).run);
  github.mergeable = [true];
  await select(github);
  assert.equal(github.blocking().length, 0);
  assert.equal(parseMarker(github.comments[0]?.body)?.state, "settled");
});

test("Chusai's change request stays while the conflict does, or may", async () => {
  for (const mergeable of [false, null]) {
    for (const draft of [false, true]) {
      const github = setUp();
      await stuck(github);
      github.draft = draft;
      github.mergeable = [mergeable];
      await select(github);
      assert.equal(github.blocking().length, 1);
      assert.equal(parseMarker(github.comments[0]?.body)?.state, "needs-human");
      fixture.dispose();
    }
  }
});

test("a dry run dismisses nothing", async () => {
  const github = setUp();
  await stuck(github);
  github.mergeable = [true];
  const { reasons } = await select(github, undefined, true);
  assert.equal(github.blocking().length, 1);
  assert.equal(parseMarker(github.comments[0]?.body)?.state, "needs-human");
  assert.match(reasons[0] ?? "", /dry-run/);
});

test("a change request that cannot be dismissed does not keep the other pull requests from being selected", async () => {
  const github = setUp();
  await stuck(github);
  const [first] = await github.openPulls();
  const other: PullRequest = { ...first!, number: 2 };
  github.openPulls = async () => [first!, other];
  github.pull = async (number) => ({ ...(number === 1 ? first! : other), mergeable: number === 1 });
  github.dismissReview = () => Promise.reject(new Error("403"));

  const { targets, reasons } = await select(github);

  assert.deepEqual(targets, [2]);
  assert.match(reasons[0] ?? "", /取り下げられなかった/);
});
