// Which pull requests a run resolves: those that conflict with the default branch and are not drafts. A schedule or a
// push to the default branch looks at all open pull requests; a pull request event, or a call that names a pull request,
// only at that one. The label chusai:run is a person asking for that pull request now, so a draft is resolved too.
//
// The others get nothing brought in, but when the conflict Chusai could not resolve is gone, what it left on them is
// taken back here, with the API alone: no pull request gets a runner for it.
import { setTimeout as wait } from "node:timers/promises";
import type { Config } from "./config.ts";
import type { GitHubApi, PullRequest } from "./github.ts";
import { clearLeftovers, findLeftovers } from "./requests.ts";

// Pull requests that are none of Chusai's business, whatever it may have written there before.
function outOfReach(pull: PullRequest, repository: string, defaultBranch: string): string | null {
  if (pull.state !== "open") return "閉じている";
  // A fork's branch cannot be pushed to with the App's token, and its runs get no secrets.
  if (pull.head.repo?.full_name.toLowerCase() !== repository.toLowerCase()) return "fork からの PR";
  if (pull.base.ref !== defaultBranch) return `base が ${defaultBranch} ではない（${pull.base.ref}）`;
  return null;
}

// Why a pull request is left alone even if it conflicts, or null. `asked`: somebody put the label chusai:run on it.
export function exclusion(pull: PullRequest, repository: string, defaultBranch: string, config: Config, asked = false): string | null {
  const reason = outOfReach(pull, repository, defaultBranch);
  if (reason) return reason;
  if (pull.labels.some((label) => label.name === config.skipLabel)) return `ラベル ${config.skipLabel} が付いている`;
  if (pull.draft && !asked) return "Draft";
  return null;
}

// GitHub works out `mergeable` in the background, anew after every push to either branch, and says null until then.
const WAITS_MS = [2_000, 3_000, 5_000, 10_000, 10_000];

async function readMergeable(github: GitHubApi, listed: PullRequest, sleep: (ms: number) => Promise<unknown>): Promise<PullRequest> {
  let pull = listed.mergeable === undefined ? await github.pull(listed.number) : listed;
  for (const ms of WAITS_MS) {
    if (typeof pull.mergeable === "boolean") break;
    await sleep(ms);
    pull = await github.pull(listed.number);
  }
  return pull;
}

export interface Selection {
  targets: number[];
  skipped: { number: number; reason: string }[];
}

export async function selectTargets(params: {
  github: GitHubApi;
  config: Config;
  defaultBranch: string;
  // The account Chusai writes as (`<slug>[bot]`), to know its own reviews.
  botLogin: string;
  dryRun: boolean;
  runUrl: string | null;
  // The one pull request to look at. Without it, all open ones.
  number?: number;
  asked?: boolean;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<Selection> {
  const { github, config, defaultBranch, botLogin, dryRun, runUrl, sleep = wait } = params;

  const takeBack = async (pull: PullRequest): Promise<string> => {
    try {
      const leftovers = await findLeftovers(github, pull.number, botLogin);
      if (!leftovers) return "";
      if (dryRun) return "。前の変更依頼とコメントが残っている（dry-run なので取り下げない）";
      await clearLeftovers({ github, number: pull.number, leftovers, headSha: pull.head.sha, defaultBranch, runUrl });
      return "。前の変更依頼とコメントを取り下げた";
    } catch (error) {
      // The other pull requests are not to wait for this one; the next run tries again.
      console.log(`::warning::#${pull.number}: could not take back Chusai's change request: ${String(error).replaceAll("\n", " ")}`);
      return "。前の変更依頼を取り下げられなかった（次の回でやり直す）";
    }
  };

  // Null for a target, or why it is none.
  const judge = async (listed: PullRequest): Promise<string | null> => {
    const reason = exclusion(listed, github.repository, defaultBranch, config, params.asked);
    if (reason) {
      if (outOfReach(listed, github.repository, defaultBranch)) return reason;
      // Whether a draft conflicts matters only when there is something to take back.
      const left = await findLeftovers(github, listed.number, botLogin);
      if (!left) return reason;
    }
    const pull = await readMergeable(github, listed, sleep);
    if (pull.mergeable === true) return `${reason ?? `${defaultBranch} と衝突していない`}${await takeBack(pull)}`;
    return reason;
  };

  // Read again rather than trusting a pull request event: labels may have changed since it was sent.
  const pulls = params.number ? [await github.pull(params.number)] : await github.openPulls(defaultBranch);
  const reasons = await Promise.all(pulls.map(judge));
  const selection: Selection = { targets: [], skipped: [] };
  for (const [index, { number }] of pulls.entries()) {
    const reason = reasons[index];
    if (reason) selection.skipped.push({ number, reason });
    else selection.targets.push(number);
  }
  return selection;
}
