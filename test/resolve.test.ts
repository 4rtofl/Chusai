import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { parseMarker } from "../src/render.ts";
import { FakeGitHub, Fixture, QUIET, fakeClaude, git, resolveIn, verdict } from "./helpers.ts";

let fixture: Fixture;
afterEach(() => fixture?.dispose());

// main and feat both change the same line of a.txt.
function conflicting(): Fixture {
  const made = new Fixture({ "a.txt": "one\n" });
  made.on("main", { "a.txt": "one from main\n" }, "main changes a");
  made.on("feat", { "a.txt": "one from feat\n" }, "feat changes a");
  return made;
}

const resolveBoth = () => {
  writeFileSync(path.join(fixture.work, "a.txt"), "one from main\none from feat\n");
  git(fixture.work, "add", "a.txt");
};

test("3: a resolved conflict is pushed as a merge of the old head and main, and the comment says so", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const head = fixture.remoteHead("feat");
  const main = fixture.remoteHead("main");
  const claude = fakeClaude(resolveBoth);

  const result = await resolveIn(fixture, github, claude.run);

  assert.equal(result.report?.outcome, "resolved");
  assert.equal(result.report?.pushed, true);
  const pushed = fixture.remoteHead("feat");
  assert.deepEqual(fixture.parents(pushed), [head, main]);
  assert.equal(fixture.show(pushed, "a.txt"), "one from main\none from feat");
  assert.equal(git(fixture.remote, "log", "-1", "--format=%an", pushed), "chusai[bot]");
  assert.match(claude.calls[0] ?? "", /a\.txt/);
  assert.equal(github.comments.length, 1);
  assert.deepEqual(parseMarker(github.comments[0]?.body), { state: "resolved", head: pushed, main });
});

test("the line check reports a line main added that the resolution dropped, and a line it doubled", async () => {
  fixture = new Fixture({ "a.txt": "first line\nsecond line\n" });
  fixture.on("main", { "a.txt": "first line from main\nsecond line\nshared new line\n" }, "main");
  fixture.on("feat", { "a.txt": "first line from feat\nsecond line\nshared new line\n" }, "feat");
  const github = new FakeGitHub(fixture);
  const claude = fakeClaude(() => {
    writeFileSync(path.join(fixture.work, "a.txt"), "first line from feat\nsecond line\nshared new line\nshared new line\n");
    git(fixture.work, "add", "a.txt");
  });

  const result = await resolveIn(fixture, github, claude.run, { dryRun: true });

  const [finding] = result.report?.lines ?? [];
  assert.deepEqual(finding?.droppedFromMain, ["first line from main"]);
  assert.deepEqual(finding?.droppedFromBranch, []);
  assert.deepEqual(finding?.duplicated, ["shared new line"]);
});

test("4: when Claude needs a person, nothing is pushed, and the same head is not given to Claude again", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const head = fixture.remoteHead("feat");
  const claude = fakeClaude(() => {}, verdict({ outcome: "needs_human", questions: ["a.txt の 1 行目はどちらを残しますか"] }));

  const first = await resolveIn(fixture, github, claude.run);
  assert.equal(first.report?.outcome, "needs-human");
  assert.equal(fixture.remoteHead("feat"), head);
  assert.match(github.comments[0]?.body ?? "", /a\.txt の 1 行目はどちらを残しますか/);
  assert.deepEqual(parseMarker(github.comments[0]?.body), { state: "needs-human", head, main: fixture.remoteHead("main") });
  assert.equal(github.blocking().length, 1);
  assert.match(github.blocking()[0] ?? "", /- `a\.txt`[\s\S]*a\.txt の 1 行目はどちらを残しますか/);
  assert.equal(parseMarker(github.blocking()[0]), null, "the comment's marker stays the comment's alone");
  assert.equal(git(fixture.work, "status", "--porcelain", "--untracked-files=no"), "", "the merge is aborted afterwards");

  const second = await resolveIn(fixture, github, claude.run);
  assert.equal(second.report?.outcome, "waiting-human");
  assert.equal(claude.calls.length, 1);
  assert.equal(github.reviewed.length, 1);

  const asked = await resolveIn(fixture, github, claude.run, { asked: true });
  assert.equal(asked.report?.outcome, "needs-human");
  assert.equal(claude.calls.length, 2, "unless somebody asks for it");
});

test("6: when Claude Code itself fails, the pull request says so once, and the next run tries again", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const head = fixture.remoteHead("feat");
  const main = fixture.remoteHead("main");
  const claude = fakeClaude(() => {}, null, "Claude が判定を返しませんでした（success: API Error: Request rejected (429) · [sigw] sigw キーの今月の上限額に達しました）");

  const first = await resolveIn(fixture, github, claude.run);
  assert.equal(first.report?.outcome, "failed");
  assert.equal(fixture.remoteHead("feat"), head);
  // Not needs-human: that would keep the next run from trying again, and Gasho.Epic's bot waits on it.
  assert.deepEqual(parseMarker(github.comments[0]?.body), { state: "failed", head, main });
  assert.equal(github.blocking().length, 1);
  const [body = ""] = github.blocking();
  assert.match(body, /PR の中身のせいではなく/);
  assert.match(body, /利用の上限/);
  assert.match(body, /今月の上限額に達しました/);
  assert.match(body, /- `a\.txt`/);

  // Every push to main runs into the same limit until it is lifted: no second review for the same head.
  await resolveIn(fixture, github, claude.run);
  assert.equal(claude.calls.length, 2);
  assert.equal(github.comments.length, 1);
  assert.equal(github.reviewed.length, 1);

  // Not even after a person dismissed it.
  await github.dismissReview(1, github.reviewed[0]!.id);
  await resolveIn(fixture, github, claude.run);
  assert.equal(github.reviewed.length, 1);

  // Another head is another matter.
  fixture.on("feat", { "b.txt": "more\n" }, "feat goes on");
  await resolveIn(fixture, github, claude.run);
  assert.equal(github.reviewed.length, 2);
});

test("6: Claude Code that cannot be started is reported the same way", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);

  const result = await resolveIn(fixture, github, () => Promise.reject(new Error("could not install Claude Code 1.2.3")));

  assert.equal(result.report?.outcome, "failed");
  assert.match(github.blocking()[0] ?? "", /起動しませんでした[\s\S]*could not install Claude Code 1\.2\.3/);
});

test("conflict markers left behind are not pushed even when Claude says it resolved them", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const head = fixture.remoteHead("feat");
  const claude = fakeClaude(() => git(fixture.work, "add", "a.txt"));

  const result = await resolveIn(fixture, github, claude.run);

  assert.equal(result.report?.outcome, "needs-human");
  assert.match(result.report?.reason ?? "", /衝突の印/);
  assert.equal(fixture.remoteHead("feat"), head);
});

test("a resolution that fails the verify commands is not pushed", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const head = fixture.remoteHead("feat");
  const claude = fakeClaude(resolveBoth);

  const result = await resolveIn(fixture, github, claude.run, { config: { ...QUIET, verify: ["echo broken; false"] } });

  assert.equal(result.report?.outcome, "needs-human");
  assert.equal(fixture.remoteHead("feat"), head);
  assert.match(github.comments[0]?.body ?? "", /broken/);
  assert.match(github.blocking()[0] ?? "", /検証が通りませんでした/);
});

test("a push by someone else during the resolution wins: Chusai's push is refused, not forced", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const claude = fakeClaude(() => {
    resolveBoth();
    fixture.on("feat", { "b.txt": "meanwhile\n" }, "someone pushes meanwhile");
  });
  const theirs = () => fixture.remoteHead("feat");

  const result = await resolveIn(fixture, github, claude.run);

  assert.equal(result.report?.outcome, "push-rejected");
  assert.equal(fixture.show(theirs(), "b.txt"), "meanwhile");
  assert.equal(github.comments.length, 0);
});

test("a dry run resolves but writes nothing", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const head = fixture.remoteHead("feat");

  const result = await resolveIn(fixture, github, fakeClaude(resolveBoth).run, { dryRun: true });

  assert.equal(result.report?.outcome, "resolved");
  assert.equal(result.report?.pushed, false);
  assert.equal(fixture.remoteHead("feat"), head);
  assert.equal(github.comments.length, 0);
  assert.match(result.report?.diff ?? "", /one from feat/);
});

test("a dry run that cannot resolve writes no review either, and says what it would have written", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);

  const result = await resolveIn(fixture, github, fakeClaude(() => {}, verdict({ outcome: "needs_human", questions: ["どちら？"] })).run, { dryRun: true });

  assert.equal(github.comments.length + github.reviewed.length, 0);
  assert.match(result.review ?? "", /どちら？/);
});

test("4: a question asked before Chusai wrote reviews, or whose review failed, gets its review without asking Claude again", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const claude = fakeClaude(() => {}, verdict({ outcome: "needs_human", questions: ["どちらを残しますか"] }));
  await resolveIn(fixture, github, claude.run);
  github.reviewed.length = 0;

  await resolveIn(fixture, github, claude.run);

  assert.equal(claude.calls.length, 1);
  assert.equal(github.blocking().length, 1);
  assert.match(github.blocking()[0] ?? "", /どちらを残しますか/);
});

test("5: when Chusai resolves the conflict on a later run, every change request of its own is dismissed, and nobody else's", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const stuck = fakeClaude(() => {}, verdict({ outcome: "needs_human", questions: ["?"] }));
  await resolveIn(fixture, github, stuck.run);
  fixture.on("feat", { "b.txt": "more\n" }, "feat goes on");
  await resolveIn(fixture, github, stuck.run);
  assert.equal(github.blocking().length, 2);
  fixture.on("feat", { "b.txt": "and on\n" }, "feat goes further");
  const quoted = github.blocking()[0]!;
  github.review("reviewer", quoted);
  github.review("other[bot]", quoted);

  const result = await resolveIn(fixture, github, fakeClaude(resolveBoth).run);

  assert.equal(result.report?.pushed, true);
  assert.deepEqual(github.reviewed.map((review) => [review.user?.login, review.state]), [
    ["chusai[bot]", "DISMISSED"],
    ["chusai[bot]", "DISMISSED"],
    ["reviewer", "CHANGES_REQUESTED"],
    ["other[bot]", "CHANGES_REQUESTED"],
  ]);
});

test("a conflict that comes back on the same head after it was gone is asked about again", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  const stuck = fakeClaude(() => {}, verdict({ outcome: "needs_human", questions: ["?"] }));
  await resolveIn(fixture, github, stuck.run);
  fixture.on("main", { "a.txt": "one\n" }, "main takes it back");
  await resolveIn(fixture, github, stuck.run);
  assert.equal(github.blocking().length, 0);
  fixture.on("main", { "a.txt": "one from main again\n" }, "main changes a again");

  await resolveIn(fixture, github, stuck.run);

  assert.equal(github.blocking().length, 1);
});

// main renames `old` to `new`; feat, made before that, starts using `old`. They merge without conflicts.
function drifting(): Fixture {
  const made = new Fixture({ "lib.txt": "def old\n", "app.txt": "", "check.sh": 'while read -r n; do grep -qx "def $n" lib.txt || { echo "missing $n"; exit 1; }; done < app.txt\n' });
  made.on("main", { "lib.txt": "def new\n" }, "main renames old to new");
  made.on("feat", { "app.txt": "old\n" }, "feat uses old");
  return made;
}

// Reached when GitHub did not say in time whether the pull request conflicts.
test("2: a clean merge is neither verified, nor given to Claude, nor pushed, and an old question is settled", async () => {
  fixture = drifting();
  const github = new FakeGitHub(fixture);
  const head = fixture.remoteHead("feat");
  await github.createComment(1, "<!-- chusai state=needs-human head=0000000 main=1111111 -->\nold question");
  const claude = fakeClaude(() => {});
  const ran = path.join(fixture.root, "ran");

  const result = await resolveIn(fixture, github, claude.run, { config: { ...QUIET, install: [`touch ${ran}`], verify: ["bash check.sh"] } });

  assert.equal(result.report?.outcome, "clean");
  assert.equal(existsSync(ran), false);
  assert.equal(claude.calls.length, 0);
  assert.equal(fixture.remoteHead("feat"), head);
  assert.equal(github.comments.length, 1);
  assert.equal(parseMarker(github.comments[0]?.body)?.state, "settled");
});

test("a pull request with the skip label is not touched", async () => {
  fixture = conflicting();
  const github = new FakeGitHub(fixture);
  github.labels = ["chusai:skip"];

  const result = await resolveIn(fixture, github, fakeClaude(resolveBoth).run);

  assert.match(result.skipped ?? "", /chusai:skip/);
  assert.equal(github.comments.length, 0);
});
