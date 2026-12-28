// What Chusai writes: one comment per pull request (rewritten on later runs), the review that requests changes when it
// could not resolve the conflict, and the job summary.
import type { ClaudeRun } from "./claude.ts";
import type { CommandResult } from "./commands.ts";
import { RUN_LABEL } from "./config.ts";
import { describeFindings, type FileFindings } from "./lines.ts";
import { fenced } from "./prompt.ts";

export type Outcome =
  // The branch already has every commit of the default branch.
  | "up-to-date"
  // It merges without conflicts.
  | "clean"
  // The last comment already asks a person about this same head; Claude is not asked again until the branch changes.
  | "waiting-human"
  | "resolved"
  | "needs-human"
  // Someone pushed to the branch meanwhile; that push starts another run.
  | "push-rejected"
  // Chusai's own run broke (Claude Code failed, the push was refused for another reason). The pull request is told, the
  // job fails, and the next run tries again.
  | "failed";

export interface Report {
  repository: string;
  number: number;
  title: string;
  url: string;
  branch: string;
  defaultBranch: string;
  headSha: string;
  mainSha: string;
  outcome: Outcome;
  // Why a person has to decide (needs-human), or what broke (failed).
  reason: string | null;
  conflicted: string[];
  claude: ClaudeRun | null;
  // The verify commands run on the commit that would be pushed.
  verify: CommandResult[];
  commit: string | null;
  pushed: boolean;
  dryRun: boolean;
  // The resolution as `git show --cc` prints it: the lines that differ from both parents.
  diff: string | null;
  // The line check of the resolved conflicts (null when there was no conflict, or it did not get that far).
  lines: FileFindings[] | null;
  runUrl: string | null;
}

// Chusai could not resolve the conflict: a person has to decide, or Chusai's own run broke.
export type StuckState = "needs-human" | "failed";
export type CommentState = "resolved" | "settled" | StuckState;

const STATES: readonly string[] = ["resolved", "settled", "needs-human", "failed"] satisfies CommentState[];

// Gasho.Epic's bot reads `state=needs-human` and `head` of this marker, in comments.
const MARKER_PATTERN = /<!-- chusai state=([\w-]+) head=([0-9a-f]+) main=([0-9a-f]+) -->/;

export function marker(state: CommentState, head: string, main: string): string {
  return `<!-- chusai state=${state} head=${head} main=${main} -->`;
}

export function parseMarker(body: string | undefined): { state: CommentState; head: string; main: string } | null {
  const match = body?.match(MARKER_PATTERN);
  if (!match) return null;
  const [, state, head, main] = match;
  if (!STATES.includes(state!)) return null;
  return { state: state as CommentState, head: head!, main: main! };
}

// A marker of its own, so that a review is never taken for the comment.
const REVIEW_MARKER_PATTERN = /<!-- chusai review state=(needs-human|failed) head=([0-9a-f]+) main=[0-9a-f]+ -->/;

export function parseReviewMarker(body: string | undefined): { state: StuckState; head: string } | null {
  const match = body?.match(REVIEW_MARKER_PATTERN);
  return match ? { state: match[1] as StuckState, head: match[2]! } : null;
}

const short = (sha: string) => sha.slice(0, 7);
const code = (text: string) => `\`${text.replaceAll("`", "'")}\``;

function verifyLine(results: CommandResult[]): string {
  return results
    .map((result) => `${code(result.command)} ${result.ok ? (result.flaky ? "通った（1 回目は落ち、流し直して通った）" : "通った") : "落ちた"}`)
    .join("、");
}

function cost(claude: ClaudeRun | null): string | null {
  if (!claude) return null;
  const parts = [
    claude.costUsd !== null ? `$${claude.costUsd.toFixed(2)}` : null,
    claude.turns !== null ? `${claude.turns} ターン` : null,
    `${Math.round(claude.durationMs / 60_000)} 分`,
  ].filter(Boolean);
  return `Claude: ${parts.join("・")}`;
}

function footer(report: Pick<Report, "claude" | "runUrl">): string {
  const parts = [cost(report.claude), report.runUrl ? `[実行のログ](${report.runUrl})` : null].filter(Boolean);
  return parts.length ? `<sub>${parts.join(" ・ ")}</sub>` : "";
}

function fileTable(report: Report): string[] {
  const files = report.claude?.verdict?.files ?? [];
  if (files.length === 0) return [];
  return ["| ファイル | 解消 |", "|---|---|", ...files.map((file) => `| ${code(file.path)} | ${file.decision.replaceAll("|", "\\|").replaceAll("\n", " ")} |`), ""];
}

function lineCheck(report: Report): string[] {
  if (!report.lines) return [];
  const count = report.lines.reduce((sum, file) => sum + file.droppedFromBranch.length + file.droppedFromMain.length + file.duplicated.length, 0);
  return [
    "<details>",
    `<summary>行の照合（両側が足した行が結果に残っているか${count ? `。${count} 行が当たった` : ""}）</summary>`,
    "",
    fenced(describeFindings(report.lines, report.defaultBranch)),
    "",
    "</details>",
    "",
  ];
}

function failedOutput(results: CommandResult[]): string[] {
  const failed = results.find((result) => !result.ok);
  if (!failed) return [];
  return ["<details>", `<summary>${code(failed.command)} の出力の末尾</summary>`, "", fenced(failed.tail), "", "</details>", ""];
}

// The pull request comment for an outcome, or null when the outcome does not change what the comment should say.
export function commentBody(report: Report, previous: CommentState | null): string | null {
  const main = `${code(report.defaultBranch)}（${code(short(report.mainSha))}）`;
  const verdict = report.claude?.verdict ?? null;
  if (report.outcome === "resolved" && report.pushed && report.commit) {
    return [
      marker("resolved", report.commit, report.mainSha),
      "### Chusai: main を取り込みました",
      "",
      `${main} をこのブランチにマージし、衝突した ${report.conflicted.length} ファイルを解消して push しました（${code(short(report.commit))}）。`,
      "",
      ...(verdict?.summary ? ["**解消の方針**", "", verdict.summary, ""] : []),
      ...fileTable(report),
      `検証: ${verifyLine(report.verify)}`,
      "",
      ...lineCheck(report),
      "手元のブランチは、push の前に `git pull` で取り込んでください。",
      "",
      footer(report),
    ].join("\n");
  }
  if (report.outcome === "needs-human") {
    const questions = verdict?.outcome === "needs_human" ? verdict.questions : [];
    return [
      marker("needs-human", report.headSha, report.mainSha),
      "### Chusai: main の取り込みに判断が要ります",
      "",
      `${main} をこのブランチにマージすると、次のファイルが衝突します。Chusai は push していません。`,
      "",
      ...report.conflicted.map((file) => `- ${code(file)}`),
      "",
      ...(report.reason ? [`**push しなかった理由**: ${report.reason}`, ""] : []),
      ...(questions.length ? ["**判断してほしいこと**", "", ...questions.map((question) => `- ${question}`), ""] : []),
      ...(verdict?.summary ? ["<details>", "<summary>Claude が試した解消</summary>", "", verdict.summary, "", ...fileTable(report), "</details>", ""] : []),
      ...failedOutput(report.verify),
      `手元で ${code(report.defaultBranch)} を取り込んで解消し、push してください。そのあとラベル ${code(RUN_LABEL)} を付けると、Chusai がすぐにもう一度確かめます（付けなければ次の回に確かめます）。`,
      "",
      footer(report),
    ].join("\n");
  }
  if (report.outcome === "failed") {
    return [
      marker("failed", report.headSha, report.mainSha),
      "### Chusai: 実行が途中で落ちたので、衝突を解いていません",
      "",
      `PR の中身のせいではなく、Chusai の側が落ちました。${main} をこのブランチにマージすると、次のファイルが衝突します。Chusai は push していません。`,
      "",
      ...report.conflicted.map((file) => `- ${code(file)}`),
      "",
      `**落ちたわけ**: ${failureCause(report.reason ?? "")}`,
      "",
      ...(report.reason ? [fenced(report.reason), ""] : []),
      "**取れる手**",
      "",
      `- 手元で ${code(report.defaultBranch)} を取り込んで衝突を解き、push する`,
      `- Chusai の次の回を待つ（ラベル ${code(RUN_LABEL)} を付けると、すぐにもう一度試します）`,
      "",
      footer(report),
    ].join("\n");
  }
  if ((report.outcome === "up-to-date" || report.outcome === "clean") && (previous === "needs-human" || previous === "failed")) {
    return settledBody(report);
  }
  return null;
}

export function settledBody(now: Pick<Report, "headSha" | "mainSha" | "defaultBranch" | "claude" | "runUrl">): string {
  return [
    marker("settled", now.headSha, now.mainSha),
    `### Chusai: ${now.defaultBranch} との衝突は無くなりました`,
    "",
    `${code(short(now.headSha))} は、${code(now.defaultBranch)}（${code(short(now.mainSha))}）と衝突していません。`,
    "",
    footer(now),
  ].join("\n");
}

// What broke, in words; the message itself is printed below it.
function failureCause(reason: string): string {
  if (reason.startsWith("push できませんでした")) return "PR のブランチへの push が拒否されました";
  if (reason.startsWith("Claude Code を起動できませんでした")) return "Claude Code が起動しませんでした";
  if (/\b429\b|上限|usage limit|credit balance/i.test(reason)) return "Claude API の利用の上限に達しました";
  if (/API Error/i.test(reason)) return "Claude API がエラーを返しました";
  return "Claude Code が途中で終わりました";
}

// The review says what the comment says, without the folded details.
export function reviewBody(comment: string): string {
  const text = comment.replace("<!-- chusai state=", "<!-- chusai review state=").replace(/<details>[\s\S]*<\/details>\n*/, "");
  return `${text.trimEnd()}\n\n衝突が無くなると、Chusai がこのレビューを取り下げます。\n`;
}

const OUTCOME_TEXT: Record<Outcome, string> = {
  "up-to-date": "取り込み済み（何もしない）",
  clean: "衝突なし（何もしない）",
  "waiting-human": "前回人の判断を求めたまま PR が変わっていないので、Claude を呼ばない",
  resolved: "解消した",
  "needs-human": "人の判断が要る（push しない）",
  "push-rejected": "push の前に、ほかの push でブランチが進んだ（何もしない）",
  failed: "Chusai の実行が失敗した（push しない。次の実行でやり直す）",
};

const MAX_DIFF_CHARS = 60_000;

export function summaryMarkdown(report: Report): string {
  const verdict = report.claude?.verdict ?? null;
  let outcome = OUTCOME_TEXT[report.outcome];
  if (report.outcome === "resolved") outcome = report.pushed ? `解消して push した（${code(short(report.commit ?? ""))}）` : "解消した（dry-run なので push しない）";
  const lines = [
    `## #${report.number} ${report.title.replaceAll("\n", " ")}`,
    "",
    `- 結果: **${outcome}**${report.dryRun ? "（dry-run）" : ""}`,
    `- ブランチ: ${code(report.branch)}（${code(short(report.headSha))}） ← ${code(report.defaultBranch)}（${code(short(report.mainSha))}）`,
  ];
  if (report.reason) lines.push(`- 理由: ${report.reason}`);
  if (report.conflicted.length) lines.push(`- 衝突したファイル: ${report.conflicted.map(code).join("、")}`);
  if (report.verify.length) lines.push(`- 解消後の検証: ${verifyLine(report.verify)}`);
  const claudeLine = cost(report.claude);
  if (claudeLine) lines.push(`- ${claudeLine}`);
  if (report.claude?.error) lines.push(`- Claude のエラー: ${report.claude.error}`);
  lines.push("");
  if (verdict) {
    lines.push(`**Claude の判定**: ${verdict.outcome === "resolved" ? "解消した" : "人の判断が要る"}`, "", verdict.summary, "");
    lines.push(...fileTable(report));
    if (verdict.questions.length) lines.push("**判断してほしいこと**", "", ...verdict.questions.map((question) => `- ${question}`), "");
  }
  lines.push(...lineCheck(report));
  lines.push(...failedOutput(report.verify));
  if (report.diff) {
    const diff = report.diff.length > MAX_DIFF_CHARS ? `${report.diff.slice(0, MAX_DIFF_CHARS)}\n…（${report.diff.length - MAX_DIFF_CHARS} 文字を省略）` : report.diff;
    lines.push("<details>", "<summary>解消の差分（両方の親と違う行。<code>git show --cc</code>）</summary>", "", fenced(diff), "", "</details>", "");
  }
  return lines.join("\n");
}
