// Runs .github/workflows/resolve.yml on paper: which jobs an event starts, and which steps each of them gets to. The
// conditions go through GitHub's own expression evaluator, the credentials check through bash, and the `select` command
// through the function a test passes in. Every other step only counts as having run.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Evaluator, Lexer, Parser, data } from "@actions/expressions";
import type { FunctionDefinition } from "@actions/expressions/funcs/info";
import { parse } from "yaml";

export interface Step {
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

export interface Job {
  needs?: string;
  if?: string;
  outputs?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; "max-parallel"?: string; matrix: Record<string, string> };
  concurrency?: { group: string; "cancel-in-progress"?: boolean };
  steps: Step[];
}

export interface Workflow {
  on: Record<string, { types?: string[]; branches?: string[]; inputs?: Record<string, { type: string; default?: unknown }> }>;
  jobs: Record<string, Job>;
}

export function readWorkflow(file: string): Workflow {
  return parse(readFileSync(path.join(import.meta.dirname, "..", file), "utf8")) as Workflow;
}

export interface Situation {
  event: string;
  payload: Record<string, unknown>;
  secrets?: Record<string, string>;
  // What the caller passes in `with`; the rest is at its default.
  inputs?: Record<string, unknown>;
  // The numbers the `select` command finds. A throw is a failed step.
  select: () => Promise<number[]>;
  // The default branch `select` reads from the repository it looks at.
  defaultBranch?: string;
}

// One job that took a runner.
export interface Ran {
  name: string;
  result: "success" | "failure";
  steps: string[];
  output: string;
  group: string | null;
  // What the `resolve` command was given, when it ran.
  resolved: number | null;
  // The `with` of each step that ran, by the step's name.
  given: Record<string, Record<string, string>>;
}

type Result = "success" | "failure" | "skipped";

const CREDENTIALS = { "app-id": "1", "app-private-key": "key", "anthropic-api-key": "sk" };

function toData(value: unknown): data.ExpressionData {
  return JSON.parse(JSON.stringify(value ?? null), data.reviver) as data.ExpressionData;
}

function evaluate(expression: string, contexts: Record<string, unknown>, status: Result[] = []): data.ExpressionData {
  const answer = (name: string, value: boolean): FunctionDefinition => ({
    name,
    minArgs: 0,
    maxArgs: 0,
    call: () => new data.BooleanData(value),
  });
  const functions = [
    answer("always", true),
    answer("cancelled", false),
    answer("failure", status.includes("failure")),
    answer("success", status.every((result) => result === "success")),
  ];
  const parsed = new Parser(new Lexer(expression).lex().tokens, Object.keys(contexts), functions).parse();
  const context = toData(contexts) as data.Dictionary;
  return new Evaluator(parsed, context, new Map(functions.map((item) => [item.name, item]))).evaluate();
}

// An `if` without a status function also asks for success(), which a skipped need is not.
function holds(condition: string | undefined, contexts: Record<string, unknown>, status: Result[]): boolean {
  const bare = String(condition ?? "success()").replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1");
  const asksStatus = /\b(always|cancelled|failure|success)\s*\(/.test(bare);
  const value = evaluate(asksStatus ? bare : `success() && (${bare})`, contexts, status);
  // Truthy as GitHub sees it: `!!` gives a boolean.
  return !["false", "0", "", "null"].includes(value.kind === data.Kind.Dictionary ? "true" : value.coerceString());
}

function fill(text: string, contexts: Record<string, unknown>): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) => evaluate(expression, contexts).coerceString());
}

function bash(script: string, env: Record<string, string>): { ok: boolean; stdout: string; outputs: Record<string, string> } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "chusai-step-"));
  try {
    const file = path.join(dir, "output");
    writeFileSync(file, "");
    const done = spawnSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH, ...env, GITHUB_OUTPUT: file }, encoding: "utf8" });
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const outputs = Object.fromEntries(lines.map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]));
    return { ok: done.status === 0, stdout: done.stdout, outputs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function simulate(workflow: Workflow, situation: Situation): Promise<Ran[]> {
  const github = {
    event_name: situation.event,
    event: { repository: { name: "r", default_branch: "main" }, ...situation.payload },
    repository: "o/r",
    repository_owner: "o",
    token: "job-token",
  };
  const declared = Object.entries(workflow.on.workflow_call?.inputs ?? {});
  const defaults = Object.fromEntries(declared.map(([name, input]) => [name, input.default ?? null]));
  const base = { github, inputs: { ...defaults, ...situation.inputs }, secrets: situation.secrets ?? CREDENTIALS };
  const needs: Record<string, { result: Result; outputs: Record<string, string> }> = {};
  const ran: Ran[] = [];

  for (const [id, job] of Object.entries(workflow.jobs)) {
    const contexts = { ...base, needs: job.needs ? { [job.needs]: needs[job.needs] } : {} };
    const status = job.needs ? [needs[job.needs]!.result] : [];
    needs[id] = { result: "skipped", outputs: {} };
    if (!holds(job.if, contexts, status)) continue;

    const [key, values] = Object.entries(job.strategy?.matrix ?? {})[0] ?? [];
    const cells = key && values ? (JSON.parse(fill(values.replace(/fromJSON\(([\s\S]*)\)/, "$1"), contexts)) as unknown[]) : [null];
    const results: Result[] = [];
    for (const cell of cells) {
      const inJob = { ...contexts, matrix: key ? { [key]: cell } : {} };
      const steps: Record<string, { outputs: Record<string, string> }> = {};
      const one: Ran = {
        name: cell === null ? id : `${id} (${cell})`,
        result: "success",
        steps: [],
        output: "",
        group: job.concurrency ? fill(job.concurrency.group, inJob) : null,
        resolved: null,
        given: {},
      };
      for (const step of job.steps) {
        const now = { ...inJob, steps };
        if (!holds(step.if, now, [one.result])) continue;
        const given = Object.fromEntries(Object.entries(step.with ?? {}).map(([name, value]) => [name, fill(String(value), { ...now })]));
        let name = step.id ?? step.uses?.replace(/@.*/, "") ?? "run";
        let outputs: Record<string, string> = {};
        if (step.run) {
          const done = bash(step.run, Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, fill(String(v), now)])));
          one.output += done.stdout;
          outputs = done.outputs;
          if (!done.ok) one.result = "failure";
        } else if (step.uses?.startsWith("4rtofl/Chusai@")) {
          name = given.command ?? "";
          if (name === "resolve") one.resolved = Number(given.pr);
          if (name === "select") {
            try {
              outputs = { targets: JSON.stringify(await situation.select()), "default-branch": situation.defaultBranch ?? "main" };
            } catch {
              one.result = "failure";
            }
          }
        }
        one.steps.push(name);
        one.given[name] = given;
        if (step.id) steps[step.id] = { outputs };
      }
      if (job.outputs) {
        needs[id].outputs = Object.fromEntries(Object.entries(job.outputs).map(([name, value]) => [name, fill(value, { ...inJob, steps })]));
      }
      results.push(one.result);
      ran.push(one);
    }
    needs[id].result = results.includes("failure") ? "failure" : "success";
  }
  return ran;
}
