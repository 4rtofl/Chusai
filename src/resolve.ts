// Brings the default branch into one pull request's branch: merges it, has Claude resolve the conflicts, verifies the
// result itself and pushes the merge commit. When it cannot vouch for the result, it pushes nothing, and says so in a
// comment and a review that requests changes.
import type { ClaudeRun } from "./claude.ts";
import { runAll, untrustedEnv, type Env } from "./commands.ts";
import type { Config } from "./config.ts";
import type { Git } from "./git.ts";
import type { GitHubApi } from "./github.ts";
import { checkLines } from "./lines.ts";
import { buildPrompt } from "./prompt.ts";
import { commentBody, reviewBody, type Report } from "./render.ts";
import { dismissRequests, lastChusaiComment, openRequests, requestChanges } from "./requests.ts";
import { exclusion } from "./select.ts";

export interface ResolveParams {
  github: GitHubApi;
  git: Git;
  config: Config;
  env: Env;
  defaultBranch: string;
  number: number;
  dryRun: boolean;
  // Somebody put the label chusai:run on it.
  asked?: boolean;
  runUrl: string | null;
  // The App's bot account: it signs the commits, and wrote the reviews that are Chusai's own.
  author: { name: string; email: string };
  // `reset` restores the working tree to the fresh conflicted merge before trying another API key.
  claude: (prompt: string, commands: string[], reset: () => Promise<void>) => Promise<ClaudeRun>;
  echo?: boolean;
}

export interface ResolveResult {
  report: Report | null;
  // The comment Chusai wrote, or in a dry run would have written.
  comment: string | null;
  // The same for the review that requests changes. (A real run writes none that is there already.)
  review: string | null;
  skipped: string | null;
}

export async function resolvePull(params: ResolveParams): Promise<ResolveResult> {
  const { github, git, config, defaultBranch, number, dryRun } = params;
  const pull = await github.pull(number);
  const excluded = exclusion(pull, github.repository, defaultBranch, config, params.asked);
  if (excluded) return { report: null, comment: null, review: null, skipped: excluded };
  if (!(await git.isClean())) throw new Error(`${git.cwd} has uncommitted changes; Chusai needs a checkout of its own`);

  const branch = pull.head.ref;
  await git.fetch(defaultBranch, branch);
  const headSha = await git.checkoutDetached(`refs/remotes/origin/${branch}`);
  const mainSha = await git.rev(`refs/remotes/origin/${defaultBranch}`);
  const commands = [...config.install, ...config.verify, ...(config.lockfile ? [config.lockfile] : [])];
  const env = untrustedEnv(params.env);
  const timeoutMs = config.commandTimeoutMinutes * 60_000;
  const echo = params.echo ?? false;

  const report: Report = {
    repository: github.repository,
    number,
    title: pull.title,
    url: pull.html_url,
    branch,
    defaultBranch,
    headSha,
    mainSha,
    outcome: "clean",
    reason: null,
    conflicted: [],
    claude: null,
    verify: [],
    commit: null,
    pushed: false,
    dryRun,
    diff: null,
    lines: null,
    runUrl: params.runUrl,
  };

  const previous = lastChusaiComment(await github.issueComments(number));
  const botLogin = params.author.name;
  const finish = async (): Promise<ResolveResult> => {
    await git.abortMerge();
    const body = commentBody(report, previous?.state ?? null);
    // Asked about this head before: the review repeats that comment, if it is not there yet.
    const stuck = report.outcome === "waiting-human" ? (previous?.comment.body ?? null) : report.outcome === "needs-human" || report.outcome === "failed" ? body : null;
    if (!dryRun) {
      if (body) {
        if (previous) await github.updateComment(previous.comment.id, body);
        else await github.createComment(number, body);
      }
      if (stuck) await requestChanges({ github, number, botLogin, comment: stuck, previous });
      const conflictGone = report.pushed || report.outcome === "up-to-date" || report.outcome === "clean";
      if (conflictGone) await dismissRequests(github, number, openRequests(await github.reviews(number), botLogin), defaultBranch);
    }
    return { report, comment: body, review: stuck && reviewBody(stuck), skipped: null };
  };

  if (await git.isAncestor(mainSha, headSha)) {
    report.outcome = "up-to-date";
    return finish();
  }

  try {
    const { conflicted } = await git.merge(`refs/remotes/origin/${defaultBranch}`, params.author);
    report.conflicted = conflicted;
    // GitHub had not said in time whether it conflicts. A merge that breaks something without a conflict is for the CI.
    if (conflicted.length === 0) return await finish();
    if (previous?.state === "needs-human" && previous.head === headSha && !params.asked) {
      report.outcome = "waiting-human";
      return await finish();
    }

    const prompt = await buildPrompt({
      repository: github.repository,
      number,
      title: pull.title,
      branch,
      headSha,
      defaultBranch,
      mainSha,
      files: conflicted,
      config,
    });
    const resetMerge = async (): Promise<void> => {
      await git.abortMerge();
      await git.raw(["reset", "--hard", headSha]);
      await git.raw(["clean", "-fd"]);
      await git.merge(`refs/remotes/origin/${defaultBranch}`, params.author);
    };
    report.claude = await params.claude(prompt, commands, resetMerge).catch(
      (error: unknown): ClaudeRun => ({
        verdict: null,
        error: `Claude Code を起動できませんでした: ${error instanceof Error ? error.message : String(error)}`,
        stoppedBy: "failure",
        costUsd: null,
        turns: null,
        durationMs: 0,
      }),
    );
    const verdict = report.claude.verdict;
    if (!verdict && report.claude.stoppedBy === "failure") {
      report.outcome = "failed";
      report.reason = report.claude.error;
      return await finish();
    }
    if (!verdict || verdict.outcome === "needs_human") {
      report.outcome = "needs-human";
      report.reason = report.claude.error ?? "Claude が、どちらの変更を残すかをコードとコミットから決められませんでした。";
      return await finish();
    }

    const problem = await checkResolution(git, headSha, mainSha, conflicted);
    if (problem) {
      report.outcome = "needs-human";
      report.reason = problem;
      return await finish();
    }
    report.lines = await checkLines(git, conflicted);
    const message = `Merge branch '${defaultBranch}' into ${branch}\n\n${verdict.summary}`;
    report.commit = await git.commit(message, params.author);
    report.diff = (await git.raw(["show", "--cc", "--no-color", "--format=", "HEAD"])).stdout.trim() || null;
    report.verify = await runAll([...config.install, ...config.verify], { cwd: git.cwd, env, timeoutMs, echo });
    if (report.verify.some((result) => !result.ok)) {
      report.outcome = "needs-human";
      report.reason = "Claude は解消したと判定しましたが、解消した結果で検証が通りませんでした。";
      return await finish();
    }
    report.outcome = "resolved";
    if (!dryRun) {
      const push = await git.push(branch);
      if (!push.pushed) {
        console.log(push.message);
        // A race with someone's push is expected and settles itself; any other refusal (permissions, a protected
        // branch) needs someone to look at the run.
        const race = /non-fast-forward|fetch first|stale info/.test(push.message);
        report.outcome = race ? "push-rejected" : "failed";
        if (!race) report.reason = `push できませんでした: ${push.message.split("\n").slice(-3).join(" / ")}`;
        return await finish();
      }
      report.pushed = true;
    }
    return await finish();
  } finally {
    await git.abortMerge();
  }
}

// What is wrong with the merge Claude left, or null when it can be committed.
async function checkResolution(git: Git, headSha: string, mainSha: string, conflicted: string[]): Promise<string | null> {
  if ((await git.rev("HEAD")) !== headSha || (await git.mergeHead()) !== mainSha) {
    return "Claude がマージの途中の状態を変えました（commit・abort など）。";
  }
  await git.stageTracked();
  const unmerged = await git.unmerged();
  if (unmerged.length) return `未解消のファイルが残っています: ${unmerged.join(", ")}`;
  const marked = await git.withMarkers(conflicted);
  if (marked.length) return `衝突の印（<<<<<<< / >>>>>>>）が残っています: ${marked.join(", ")}`;
  return null;
}
