import { readFile } from "node:fs/promises";
import { CHECK_LINES } from "./claude.ts";
import type { Config } from "./config.ts";

const TEMPLATE = new URL("../prompts/resolve.md", import.meta.url);

export interface PromptContext {
  repository: string;
  number: number;
  title: string;
  branch: string;
  headSha: string;
  defaultBranch: string;
  mainSha: string;
  // The files that conflict.
  files: string[];
  config: Config;
}

const code = (text: string) => `\`${text.replaceAll("`", "'")}\``;

// A fence longer than any run of backticks in the text, so that test output cannot close it early.
export function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

export function taskSection(files: string[], defaultBranch: string): string {
  return [
    "## やること",
    "",
    `\`${defaultBranch}\` とのマージで、次のファイルが衝突しています。解消してください。`,
    "",
    ...files.map((file) => `- ${code(file)}`),
    "",
    "衝突していないファイルでも、手順 4 の食い違いを見てください。",
  ].join("\n");
}

export async function buildPrompt(context: PromptContext): Promise<string> {
  const template = await readFile(TEMPLATE, "utf8");
  const list = (commands: string[]) => (commands.length ? commands.map(code).join("、") : "なし");
  const values: Record<string, string> = {
    repository: context.repository,
    number: String(context.number),
    title: context.title.replaceAll("\n", " "),
    branch: context.branch,
    headSha: context.headSha,
    defaultBranch: context.defaultBranch,
    mainSha: context.mainSha,
    task: taskSection(context.files, context.defaultBranch),
    install: list(context.config.install),
    verify: list(context.config.verify),
    lockfile: context.config.lockfile ? code(context.config.lockfile) : "なし",
    checkLines: CHECK_LINES,
  };
  // One pass, so that text from the pull request (its title, test output) is never itself expanded.
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => values[key] ?? match);
}
