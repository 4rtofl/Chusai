// Chusai's entry point. In GitHub Actions (see action.yml) everything comes from the environment:
//   node src/main.ts select [--pr <n>]  lists the pull requests that conflict (the `targets` output)
//   node src/main.ts resolve --pr <n>   brings the default branch into one of them
// `--repo` names another repository than the one the workflow runs in.
//
// To try a resolution locally without writing to GitHub, in a clone of its own (Chusai checks out and merges there):
//   CHUSAI_GITHUB_TOKEN=$(gh auth token) node src/main.ts resolve --repo 4rtofl/Gasho --pr 261 --workspace /tmp/gasho --dry-run
// Locally, Claude Code is the `claude` on PATH with its own login, unless --claude names another executable.
import { appendFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { CLAUDE_CODE_VERSION, installClaudeCode, runClaude, runClaudeWithKeys, startIdentityTokenFile } from "./claude.ts";
import { anthropicApiKeys, shuffleApiKeys, type Env } from "./commands.ts";
import { configFromText, RUN_LABEL, type Config } from "./config.ts";
import { Git } from "./git.ts";
import { GitHub, type GitHubApi } from "./github.ts";
import { summaryMarkdown } from "./render.ts";
import { resolvePull } from "./resolve.ts";
import { selectTargets } from "./select.ts";

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

interface Event {
  name: string | undefined;
  number: number | undefined;
  defaultBranch: string | undefined;
  // The label chusai:run was put on the pull request.
  asked: boolean;
}

// What the event says about `repository`: nothing, when the workflow runs in another one.
async function readEvent(env: Env, repository: string): Promise<Event> {
  const name = env.GITHUB_EVENT_NAME;
  const elsewhere = repository.toLowerCase() !== env.GITHUB_REPOSITORY?.toLowerCase();
  if (!env.GITHUB_EVENT_PATH || elsewhere) return { name, number: undefined, defaultBranch: undefined, asked: false };
  const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8")) as {
    action?: string;
    label?: { name?: string };
    pull_request?: { number?: number };
    repository?: { default_branch?: string };
  };
  const asked = event.action === "labeled" && event.label?.name === RUN_LABEL;
  return { name, number: event.pull_request?.number, defaultBranch: event.repository?.default_branch, asked };
}

function runUrlOf(env: Env): string | null {
  return env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;
}

// The account the App writes as, as GitHub shows it.
function botLoginOf(env: Env): string {
  return `${env.CHUSAI_APP_SLUG || "chusai"}[bot]`;
}

async function loadConfig(github: GitHubApi, file: string, defaultBranch: string): Promise<Config> {
  return configFromText(await github.fileAt(file, defaultBranch), `${github.repository}:${defaultBranch}:${file}`);
}

async function writeOutput(env: Env, name: string, value: string): Promise<void> {
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  else console.log(`${name}=${value}`);
}

async function writeSummary(env: Env, markdown: string): Promise<void> {
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  else console.log(markdown);
}

async function select(values: Record<string, string | boolean | undefined>, env: Env): Promise<void> {
  const repository = required("--repo or GITHUB_REPOSITORY", (values.repo as string | undefined) ?? env.GITHUB_REPOSITORY);
  const event = await readEvent(env, repository);
  const github = new GitHub(repository, required("CHUSAI_GITHUB_TOKEN", env.CHUSAI_GITHUB_TOKEN));
  const number = values.pr ? Number(values.pr) : event.number;
  // Without a pull request it looks at all open ones, which is for a schedule or a push to the default branch (and by hand).
  if (!number && event.name && event.name !== "push" && event.name !== "schedule") {
    throw new Error(`no pull request is named, and the event is "${event.name}", not a push or a schedule`);
  }
  const defaultBranch = event.defaultBranch ?? (await github.defaultBranch());
  const config = await loadConfig(github, (values.config as string | undefined) ?? env.CHUSAI_CONFIG ?? ".github/chusai.json", defaultBranch);
  const dryRun = values["dry-run"] === true || env.CHUSAI_DRY_RUN === "true";
  if (event.asked && number && !dryRun) {
    // Off again at once, whatever comes of it: putting it on is what starts a run, so the next request needs it gone.
    await github.removeLabel(number, RUN_LABEL).catch((error: unknown) => {
      console.log(`::warning::#${number}: could not take the label ${RUN_LABEL} off: ${String(error).replaceAll("\n", " ")}`);
    });
  }
  const selection = await selectTargets({
    github,
    config,
    defaultBranch,
    botLogin: botLoginOf(env),
    dryRun,
    runUrl: runUrlOf(env),
    asked: event.asked,
    ...(number ? { number } : {}),
  });
  await writeOutput(env, "targets", JSON.stringify(selection.targets));
  await writeOutput(env, "default-branch", defaultBranch);
  const lines = [
    "## Chusai: 衝突を解く PR",
    "",
    selection.targets.length ? selection.targets.map((target) => `- #${target}`).join("\n") : "なし",
  ];
  if (selection.skipped.length) {
    lines.push("", "外した PR:", "", ...selection.skipped.map((skip) => `- #${skip.number}: ${skip.reason}`));
  }
  await writeSummary(env, lines.join("\n"));
}

async function resolve(values: Record<string, string | boolean | undefined>, env: Env): Promise<void> {
  const repository = required("--repo or GITHUB_REPOSITORY", (values.repo as string | undefined) ?? env.GITHUB_REPOSITORY);
  const event = await readEvent(env, repository);
  const token = required("CHUSAI_GITHUB_TOKEN", env.CHUSAI_GITHUB_TOKEN);
  const github = new GitHub(repository, token);
  const number = Number(required("--pr", values.pr as string | undefined));
  const inActions = env.GITHUB_ACTIONS === "true";
  const dryRun = values["dry-run"] === true || env.CHUSAI_DRY_RUN === "true";
  const defaultBranch = event.defaultBranch ?? (await github.defaultBranch());
  const config = await loadConfig(github, (values.config as string | undefined) ?? env.CHUSAI_CONFIG ?? ".github/chusai.json", defaultBranch);
  const workspace = path.resolve((values.workspace as string | undefined) ?? env.GITHUB_WORKSPACE ?? ".");
  const model = (values.model as string | undefined) ?? env.CHUSAI_MODEL ?? "claude-opus-5-5";

  // The commits are the App's: `<slug>[bot]` with the bot account's noreply address, as GitHub shows App commits.
  const login = botLoginOf(env);
  const botId = inActions ? await github.botUserId(login) : null;
  const author = { name: login, email: botId ? `${botId}+${login}@users.noreply.github.com` : `${login}@users.noreply.github.com` };

  let executable = (values.claude as string | undefined) ?? env.CHUSAI_CLAUDE;
  const claude = async (prompt: string, commands: string[], reset: () => Promise<void>) => {
    executable ??= inActions ? await installClaudeCode(env.CHUSAI_CLAUDE_CODE_VERSION || CLAUDE_CODE_VERSION, env) : "claude";
    let extraEnv: Env = {};
    let stop = async () => {};
    if (env.ANTHROPIC_FEDERATION_RULE_ID) {
      required("ANTHROPIC_ORGANIZATION_ID", env.ANTHROPIC_ORGANIZATION_ID);
      const identity = await startIdentityTokenFile(env, path.join(env.RUNNER_TEMP ?? os.tmpdir(), "chusai-workload-identity"));
      extraEnv = identity.env;
      stop = identity.stop;
    }
    const keys = env.ANTHROPIC_FEDERATION_RULE_ID ? [] : shuffleApiKeys(anthropicApiKeys(env));
    if (inActions) {
      for (const key of keys) {
        for (const line of key.value.split(/\r?\n/)) {
          if (line) console.log(`::add-mask::${line}`);
        }
      }
    }
    try {
      return await runClaudeWithKeys({
        keys,
        reset,
        run: (key) =>
          runClaude({
            executable: executable!,
            cwd: workspace,
            prompt,
            model,
            maxBudgetUsd: config.maxBudgetUsd,
            timeoutMs: config.claudeTimeoutMinutes * 60_000,
            commands,
            // With federation configured, a leftover API key would take precedence over it in Claude Code.
            env: env.ANTHROPIC_FEDERATION_RULE_ID ? { ...env, ANTHROPIC_API_KEY: undefined } : key ? { ...env, ANTHROPIC_API_KEY: key.value } : env,
            extraEnv,
          }),
      });
    } finally {
      await stop();
    }
  };

  const result = await resolvePull({
    github,
    git: new Git(workspace, token),
    config,
    env,
    defaultBranch,
    number,
    dryRun,
    asked: event.asked,
    runUrl: runUrlOf(env),
    author,
    claude,
    echo: inActions,
  });
  if (result.skipped) {
    await writeSummary(env, `## #${number}\n\n外した: ${result.skipped}`);
    return;
  }
  if (!result.report) return;
  let summary = summaryMarkdown(result.report);
  if (dryRun && result.comment) {
    summary += `\n<details>\n<summary>PR に書くはずだったコメント（dry-run なので書いていません）</summary>\n\n${result.comment}\n\n</details>\n`;
  }
  if (dryRun && result.review) {
    summary += `\n<details>\n<summary>PR に出すはずだった Request changes のレビュー（dry-run なので出していません）</summary>\n\n${result.review}\n\n</details>\n`;
  }
  await writeSummary(env, summary);
  await writeOutput(env, "outcome", result.report.outcome);
  if (result.report.outcome === "failed") {
    console.error(`Chusai failed on #${number}: ${result.report.reason ?? ""}`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      pr: { type: "string" },
      workspace: { type: "string" },
      config: { type: "string" },
      model: { type: "string" },
      claude: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const env = process.env as Env;
  const command = positionals[0];
  if (command === "select") return select(values, env);
  if (command === "resolve") return resolve(values, env);
  throw new Error(`usage: node src/main.ts select|resolve [--pr <n>] ...（got "${command ?? ""}"）`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
