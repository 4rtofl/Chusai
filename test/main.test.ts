// The commands as the action runs them: a process of its own, with GitHub's REST API played by a local server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, test } from "node:test";
import { parseMarker } from "../src/render.ts";
import { Fixture, git, verdict } from "./helpers.ts";

const TARGET = "o/target";
const CALLER = "o/caller";

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

let fixture: Fixture;
let server: Server | undefined;
afterEach(() => {
  server?.close();
  fixture?.dispose();
});

// Only the target repository exists. Its default branch is `main`; the caller's is `trunk`.
async function gitHub(config: unknown, mergeable: boolean, calls: Call[]): Promise<string> {
  const answer = (method: string, url: string): unknown => {
    const route = url.replace(`/repos/${TARGET}`, "").replace(/\?.*/, "");
    if (!url.startsWith(`/repos/${TARGET}`)) return undefined;
    if (method === "POST") return { id: 1 };
    if (route === "") return { default_branch: "main" };
    if (route === "/contents/.github/chusai.json") {
      return { type: "file", encoding: "base64", content: Buffer.from(JSON.stringify(config)).toString("base64") };
    }
    if (route === "/pulls/5") {
      return {
        number: 5,
        title: "Add a feature",
        state: "open",
        draft: false,
        mergeable,
        html_url: `https://github.com/${TARGET}/pull/5`,
        user: { login: "someone", type: "User" },
        labels: [],
        head: { sha: fixture.remoteHead("feat"), ref: "feat", repo: { full_name: TARGET } },
        base: { sha: fixture.remoteHead("main"), ref: "main" },
      };
    }
    if (route === "/git/ref/heads/main") return { object: { sha: fixture.remoteHead("main") } };
    if (route === "/issues/5/comments" || route === "/pulls/5/reviews") return [];
    return undefined;
  };
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const [method, url] = [request.method ?? "", request.url ?? ""];
      calls.push({ method, url, body: text ? (JSON.parse(text) as Record<string, unknown>) : null });
      const found = answer(method, url);
      response.writeHead(found === undefined ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(found ?? { message: "Not Found" }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function run(args: string[], env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(import.meta.dirname, "..", "src", "main.ts"), ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ code, output }));
  });
}

// In a workflow_dispatch run of the caller, whose event says nothing about the target.
function environment(api: string): Record<string, string> {
  const event = path.join(fixture.root, "event.json");
  writeFileSync(event, JSON.stringify({ repository: { default_branch: "trunk" }, inputs: { number: "5" } }));
  const output = path.join(fixture.root, "output");
  writeFileSync(output, "");
  return {
    GITHUB_API_URL: api,
    GITHUB_REPOSITORY: CALLER,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_EVENT_PATH: event,
    GITHUB_OUTPUT: output,
    CHUSAI_GITHUB_TOKEN: "token",
  };
}

function conflicting(): Fixture {
  const made = new Fixture({ "a.txt": "one\n" });
  made.on("main", { "a.txt": "one from main\n" }, "main changes a");
  made.on("feat", { "a.txt": "one from feat\n" }, "feat changes a");
  return made;
}

test("7: select, given a repository and a pull request, reads only that repository, and says its default branch", async () => {
  fixture = conflicting();
  const calls: Call[] = [];
  const env = environment(await gitHub({}, false, calls));

  const { code, output } = await run(["select", "--repo", TARGET, "--pr", "5"], env);

  assert.equal(code, 0, output);
  assert.equal(readFileSync(env.GITHUB_OUTPUT!, "utf8"), "targets=[5]\ndefault-branch=main\n");
  assert.deepEqual(calls.filter((call) => !call.url.startsWith(`/repos/${TARGET}`)), []);
});

// An executable that plays Claude Code: it runs `act` in the working copy and answers `answer`.
function claudeAt(act: string, answer: unknown): string {
  const file = path.join(fixture.root, "bin", "claude");
  mkdirSync(path.dirname(file), { recursive: true });
  const result = JSON.stringify({ type: "result", subtype: "success", structured_output: answer, total_cost_usd: 1, num_turns: 1 });
  writeFileSync(file, `#!/bin/bash\ncat > /dev/null\n${act}\ncat <<'EOF'\n${result}\nEOF\n`, { mode: 0o755 });
  return file;
}

test("7: resolve, given a repository and a pull request, fixes that pull request with that repository's settings", async () => {
  fixture = conflicting();
  const calls: Call[] = [];
  const ran = path.join(fixture.root, "ran");
  const env = environment(await gitHub({ install: [], verify: [`touch ${ran}`], lockfile: null }, false, calls));
  const claude = claudeAt("printf 'one from main\\none from feat\\n' > a.txt; git add a.txt", verdict());
  const before = fixture.remoteHead("feat");

  const { code, output } = await run(["resolve", "--repo", TARGET, "--pr", "5", "--workspace", fixture.work, "--claude", claude], env);

  assert.equal(code, 0, output);
  assert.deepEqual(fixture.parents(fixture.remoteHead("feat")), [before, fixture.remoteHead("main")]);
  readFileSync(ran); // the target's verify command
  assert.equal(git(fixture.remote, "show", "feat:a.txt"), "one from main\none from feat");
  const [comment, ...rest] = calls.filter((call) => call.method !== "GET");
  assert.equal(comment?.url, `/repos/${TARGET}/issues/5/comments`);
  assert.deepEqual(rest, []);
});

test("4: the change request goes to GitHub as a review of the head that conflicts", async () => {
  fixture = conflicting();
  const calls: Call[] = [];
  const env = environment(await gitHub({ install: [], verify: ["true"], lockfile: null }, false, calls));
  const claude = claudeAt("", verdict({ outcome: "needs_human", questions: ["どちら？"] }));
  const head = fixture.remoteHead("feat");

  const { code, output } = await run(["resolve", "--repo", TARGET, "--pr", "5", "--workspace", fixture.work, "--claude", claude], env);

  assert.equal(code, 0, output);
  const [comment, review] = calls.filter((call) => call.method !== "GET");
  assert.equal(parseMarker(String(comment?.body?.body))?.state, "needs-human");
  assert.equal(`${review?.method} ${review?.url}`, `POST /repos/${TARGET}/pulls/5/reviews`);
  assert.equal(review?.body?.event, "REQUEST_CHANGES");
  assert.equal(review?.body?.commit_id, head);
  assert.match(String(review?.body?.body), /どちら？/);
});

test("the label chusai:run is taken off as the run it asked for starts, but not in a dry run", async () => {
  fixture = conflicting();
  const calls: Call[] = [];
  const env: Record<string, string> = { ...environment(await gitHub({}, false, calls)), GITHUB_REPOSITORY: TARGET, GITHUB_EVENT_NAME: "pull_request_target" };
  const event = { action: "labeled", label: { name: "chusai:run" }, pull_request: { number: 5 }, repository: { default_branch: "main" } };
  writeFileSync(env.GITHUB_EVENT_PATH!, JSON.stringify(event));

  await run(["select", "--dry-run"], env);
  assert.deepEqual(calls.filter((call) => call.method !== "GET"), []);

  // The server answers 404, as GitHub does when somebody took it off already.
  const { code, output } = await run(["select"], env);
  assert.equal(code, 0, output);
  assert.doesNotMatch(output, /::warning::/);
  assert.deepEqual(calls.filter((call) => call.method !== "GET").map((call) => `${call.method} ${call.url}`), [`DELETE /repos/${TARGET}/issues/5/labels/chusai%3Arun`]);
  assert.match(readFileSync(env.GITHUB_OUTPUT!, "utf8"), /targets=\[5\]/);
});

test("select without a pull request runs on a push or a schedule only", async () => {
  fixture = conflicting();
  const env = environment(await gitHub({}, false, []));
  const { code, output } = await run(["select", "--repo", TARGET], env);
  assert.equal(code, 1);
  assert.match(output, /workflow_dispatch/);
});

test("resolve retries with another ANTHROPIC_API_KEY_* after 429, resets partial edits, and hides the other keys", async () => {
  fixture = conflicting();
  const calls: Call[] = [];
  const env = {
    ...environment(await gitHub({ install: [], verify: ["true"], lockfile: null }, false, calls)),
    ANTHROPIC_API_KEY_1: "sgk_first.sgu_1",
    ANTHROPIC_API_KEY_2: "sgk_second.sgu_2",
  };
  const seenKeys = path.join(fixture.root, "seen-keys");
  const leaked = path.join(fixture.root, "leaked");
  const file = path.join(fixture.root, "bin", "claude");
  mkdirSync(path.dirname(file), { recursive: true });
  const okResult = JSON.stringify({ type: "result", subtype: "success", structured_output: verdict(), total_cost_usd: 0.5, num_turns: 2 });
  const limitResult = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "API Error: Request rejected (429) · [sigw] sigw キーの今月の上限額に達しました",
    total_cost_usd: 0,
    num_turns: 0,
  });
  // Fail on the first key after dirtying a.txt and adding an untracked file; succeed on the second key only if the
  // working tree was restored to the original conflict markers and no sibling ANTHROPIC_API_KEY_* leaked.
  writeFileSync(
    file,
    `#!/bin/bash
cat > /dev/null
env | grep '^ANTHROPIC_API_KEY_' >> "${leaked}" || true
echo "$ANTHROPIC_API_KEY" >> "${seenKeys}"
if [ "$(wc -l < "${seenKeys}")" -eq 1 ]; then
  printf 'dirty partial edit\\n' > a.txt
  printf 'leftover\\n' > stray.txt
  cat <<'EOF'
${limitResult}
EOF
  exit 0
fi
if [ -e stray.txt ] || ! grep -q '<<<<<<<' a.txt; then
  echo "working tree was not reset before retry" >&2
  exit 1
fi
printf 'one from main\\none from feat\\n' > a.txt
git add a.txt
cat <<'EOF'
${okResult}
EOF
`,
    { mode: 0o755 },
  );

  const { code, output } = await run(["resolve", "--repo", TARGET, "--pr", "5", "--workspace", fixture.work, "--claude", file], env);

  assert.equal(code, 0, output);
  const used = readFileSync(seenKeys, "utf8").trim().split("\n");
  assert.equal(used.length, 2);
  assert.deepEqual([...used].sort(), ["sgk_first.sgu_1", "sgk_second.sgu_2"]);
  assert.equal(readFileSync(leaked, "utf8").trim(), "", "other ANTHROPIC_API_KEY_* must not reach Claude Code");
  assert.equal(git(fixture.remote, "show", "feat:a.txt"), "one from main\none from feat");
});
