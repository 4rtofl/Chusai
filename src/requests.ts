// What Chusai left on a pull request while it could not resolve the conflict: its one comment, and the reviews that
// request changes. A push does not dismiss such a review, so Chusai takes its own back once the conflict is gone.
import type { GitHubApi, IssueComment, Review } from "./github.ts";
import { parseMarker, parseReviewMarker, reviewBody, settledBody, type CommentState, type StuckState } from "./render.ts";

export interface LastComment {
  comment: IssueComment;
  state: CommentState;
  head: string;
}

export function lastChusaiComment(comments: IssueComment[]): LastComment | null {
  for (const comment of [...comments].reverse()) {
    if (comment.user?.type !== "Bot") continue;
    const found = parseMarker(comment.body);
    if (found) return { comment, state: found.state, head: found.head };
  }
  return null;
}

// Whether the comment still says that Chusai could not do it.
export function isStuck(state: CommentState | null): state is StuckState {
  return state === "needs-human" || state === "failed";
}

// Chusai's own reviews only: the App's account wrote them, and they carry its marker.
function ownReviews(reviews: Review[], botLogin: string) {
  return reviews.flatMap((review) => {
    const found = review.user?.login === botLogin ? parseReviewMarker(review.body) : null;
    return found ? [{ review, state: found.state, head: found.head }] : [];
  });
}

// All of them, not only the last: an older one counts again once the newer one is dismissed.
export function openRequests(reviews: Review[], botLogin: string): Review[] {
  return ownReviews(reviews, botLogin)
    .map(({ review }) => review)
    .filter((review) => review.state === "CHANGES_REQUESTED");
}

export async function dismissRequests(github: GitHubApi, number: number, requests: Review[], defaultBranch: string): Promise<void> {
  for (const review of requests) await github.dismissReview(number, review.id, `${defaultBranch} との衝突が無くなったので、取り下げます。`);
}

// Requests changes with the text of the comment, once per head and state: while Claude's limit lasts, every push to the
// default branch fails the same way on every pull request that conflicts. A person's dismissal stands too. `previous` is
// the comment before this run; when it was settled in between, the conflict is a new one, and is asked about again.
export async function requestChanges(params: {
  github: GitHubApi;
  number: number;
  botLogin: string;
  comment: string;
  previous: LastComment | null;
}): Promise<void> {
  const { github, number, botLogin, comment, previous } = params;
  const mark = parseMarker(comment);
  if (!mark || !isStuck(mark.state)) return;
  const { state, head } = mark;
  const unchanged = previous?.state === state && previous.head === head;
  const same = ownReviews(await github.reviews(number), botLogin).filter((own) => own.state === state && own.head === head);
  if (same.some(({ review }) => unchanged || review.state === "CHANGES_REQUESTED")) return;
  await github.requestChanges(number, head, reviewBody(comment));
}

export interface Leftovers {
  comment: IssueComment | null;
  requests: Review[];
}

// What is left to take back, or null.
export async function findLeftovers(github: GitHubApi, number: number, botLogin: string): Promise<Leftovers | null> {
  const [comments, reviews] = await Promise.all([github.issueComments(number), github.reviews(number)]);
  const last = lastChusaiComment(comments);
  const comment = last && isStuck(last.state) ? last.comment : null;
  const requests = openRequests(reviews, botLogin);
  return comment || requests.length ? { comment, requests } : null;
}

export async function clearLeftovers(params: {
  github: GitHubApi;
  number: number;
  leftovers: Leftovers;
  headSha: string;
  defaultBranch: string;
  runUrl: string | null;
}): Promise<void> {
  const { github, number, leftovers, headSha, defaultBranch, runUrl } = params;
  if (leftovers.comment) {
    const mainSha = await github.branchSha(defaultBranch);
    await github.updateComment(leftovers.comment.id, settledBody({ headSha, mainSha, defaultBranch, runUrl, claude: null }));
  }
  await dismissRequests(github, number, leftovers.requests, defaultBranch);
}
