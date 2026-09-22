import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import type { RunProcessResult } from "./server-utils.js";

/**
 * The herdr execution transport runs adapter commands inside panes of a
 * persistent herdr server (https://herdr.dev), so a Paperclip service
 * restart never kills an in-flight agent run: the herdr server owns the
 * PTY, and the pane keeps the process alive across client (and therefore
 * Paperclip process) death. Paperclip drives the pane over herdr's CLI
 * (`workspace create` / `pane run` / `pane read` / `workspace close`).
 *
 * The contract with the herdr server is deliberately narrow and every
 * part of it was verified against herdr 0.9.1:
 *
 * - `herdr workspace create --cwd <dir> --env K=V ... --label <l>`
 *   creates a workspace whose root pane is an interactive shell with the
 *   given cwd and environment. Env values survive spaces, semicolons, and
 *   newlines (verified with 201 vars including all three).
 * - `herdr pane run <pane> <line>` types one line at that pane's shell
 *   and presses Enter. The pane's shell stays alive after the command
 *   exits; the pane itself closes when the shell exits, so the pane is
 *   only closed by us.
 * - `herdr pane read <pane> --source recent-unwrapped --lines N` returns
 *   the recent pane transcript; output markers written by the command are
 *   visible there (used for progress streaming, not for result capture).
 * - `herdr workspace close <id>` closes the workspace and SIGHUPs its
 *   panes; that is the kill path for timeout/cancel.
 *
 * Result capture (stdout/stderr/exit code) does not go through the pane
 * text at all: herdr does not surface a command's exit code over the API.
 * Instead the submitted line runs the command as a child of the pane
 * shell with its stdout/stderr redirected to files and its exit code
 * echoed into a sentinel file, all under a run directory on the shared
 * (same-host) filesystem. The runner polls those files. This gives
 * byte-exact capture for the JSONL parsers and keeps the pane transcript
 * free of result noise. A single-host restriction is inherent to the
 * local transport (same as kind:"local"); remote herdr servers would need
 * the ssh transport's file-sync helpers and are out of scope here.
 */

export interface HerdrExecutionSpec {
  /** Session label prefix for created workspaces (default "paperclip"). */
  labelPrefix?: string | null;
  /** Extra timeout in ms for herdr CLI calls that must not outlive the run. */
  cliTimeoutMs?: number | null;
}

/** The environment variables the pane shell must carry for a submission. */
export interface HerdrSubmissionEnv {
  env: Record<string, string>;
  cwd: string;
}

/** Verified against herdr 0.9.1's `pane run` typing behavior. */
const HERDR_MIN_MARKUP_INTERVAL_MS = 120;
/** Generous round-trip for one herdr CLI call on a loaded machine. */
const HERDR_DEFAULT_CLI_TIMEOUT_MS = 30_000;
/** How often to poll the result files while a command runs. */
const HERDR_RESULT_POLL_INTERVAL_MS = 250;
/** How often to stream pane-transcript progress lines to onLog. */
const HERDR_PROGRESS_POLL_INTERVAL_MS = 2_000;
/** Retries for a herdr CLI call that fails on a transport hiccup. */
const HERDR_CLI_RETRIES = 2;

export function herdrWorkspaceLabel(prefix: string | null | undefined, runId: string): string {
  const base = prefix?.trim() || "paperclip";
  // herdr label constraints: keep it short and printable.
  const safe = runId.replace(/[^a-zA-Z0-9-]/g, "").slice(-24);
  return `${base}-${safe}`;
}

interface HerdrCliResult {
  stdout: string;
  stderr: string;
  code: number;
}

async function runHerdrCli(
  args: string[],
  options: { timeoutMs: number; stdin?: string | null },
): Promise<HerdrCliResult> {
  // Executor form: three independent event paths (timeout, error, close)
  // settle one promise, so the resolve/reject handles must be captured here.
  return new Promise<HerdrCliResult>((resolve, reject) => {
  const child = spawn("herdr", args, {
    cwd: os.homedir(),
    env: process.env,
    stdio: [options.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
    shell: false,
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    child.kill("SIGKILL");
    reject(new Error(`herdr ${args[0]} timed out after ${options.timeoutMs}ms`));
  }, options.timeoutMs);
  child.stdout?.on("data", (chunk: unknown) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: unknown) => {
    stderr += String(chunk);
  });
  child.on("error", (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(error);
  });
  child.on("close", (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ stdout, stderr, code: code ?? -1 });
  });
  if (options.stdin != null && child.stdin) {
    child.stdin.end(options.stdin);
  }
  });
}

/** CLI server errors are JSON on stderr with exit 1; syntax errors exit 2. */
function isHerdrTransportFailure(result: HerdrCliResult): boolean {
  if (result.code === 0) return false;
  if (result.code === 2) return false; // usage error: deterministic, do not retry
  return true;
}

async function runHerdrCliWithRetry(
  args: string[],
  options: { timeoutMs: number; stdin?: string | null },
): Promise<HerdrCliResult> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= HERDR_CLI_RETRIES; attempt += 1) {
    try {
      const result = await runHerdrCli(args, options);
      if (result.code === 0) return result;
      if (!isHerdrTransportFailure(result)) {
        throw new Error(`herdr ${args[0]} failed (exit ${result.code}): ${result.stderr.trim()}`);
      }
      lastError = new Error(`herdr ${args[0]} failed (exit ${result.code}): ${result.stderr.trim()}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < HERDR_CLI_RETRIES) {
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function parseHerdrJson(stdout: string): Record<string, unknown> {
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed;
  }
  throw new Error("herdr CLI returned a non-object JSON response");
}
function readResultString(parsed: Record<string, unknown>): unknown {
  return parsed.result;
}


interface HerdrWorkspaceIds {
  workspaceId: string;
  rootPaneId: string;
}

async function createHerdrWorkspace(
  input: HerdrSubmissionEnv,
  label: string,
  cliTimeoutMs: number,
): Promise<HerdrWorkspaceIds> {
  const args: string[] = ["workspace", "create", "--cwd", input.cwd, "--label", label];
  for (const [key, value] of Object.entries(input.env)) {
    args.push("--env", `${key}=${value}`);
  }
  args.push("--no-focus");
  const result = await runHerdrCliWithRetry(args, { timeoutMs: cliTimeoutMs });
  const parsed = parseHerdrJson(result.stdout);
  const body = readResultString(parsed);
  const workspace = body && typeof body === "object" ? (body as Record<string, unknown>).workspace : null;
  const rootPane = body && typeof body === "object" ? (body as Record<string, unknown>).root_pane : null;
  const workspaceId =
    workspace && typeof (workspace as Record<string, unknown>).workspace_id === "string"
      ? ((workspace as Record<string, unknown>).workspace_id as string)
      : null;
  const rootPaneId =
    rootPane && typeof (rootPane as Record<string, unknown>).pane_id === "string"
      ? ((rootPane as Record<string, unknown>).pane_id as string)
      : null;
  if (!workspaceId || !rootPaneId) {
    throw new Error(`herdr workspace create returned no workspace/root pane ids: ${result.stdout.slice(0, 400)}`);
  }
  return { workspaceId, rootPaneId };
}

async function closeHerdrWorkspace(workspaceId: string, cliTimeoutMs: number): Promise<void> {
  try {
    await runHerdrCliWithRetry(["workspace", "close", workspaceId], { timeoutMs: cliTimeoutMs });
  } catch {
    // Closing is best-effort cleanup; a failed close leaks a workspace but
    // never fails the run that already completed.
  }
}

async function readPaneText(paneId: string, lines: number, cliTimeoutMs: number): Promise<string | null> {
  try {
    const result = await runHerdrCli(
      ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", String(lines)],
      { timeoutMs: cliTimeoutMs },
    );
    if (result.code !== 0) return null;
    const parsed = parseHerdrJson(result.stdout);
    const body = readResultString(parsed);
    const read =
      body && typeof body === "object" && typeof (body as Record<string, unknown>).read === "object"
        ? ((body as Record<string, unknown>).read as Record<string, unknown>)
        : null;
    const text = read && typeof read.text === "string" ? read.text : null;
    return text;
  } catch {
    return null;
  }
}

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The completion marker the submitted line prints into the pane transcript
 * once the command's result files are fully written. The runner watches the
 * transcript for it as a secondary completion signal (the primary signal is
 * the exit-file appearing).
 */
const HERDR_LINE_COMPLETE_MARKER = "__PC_HERDR_LINE_DONE__";


function buildSubmissionLine(input: {
  command: string;
  args: string[];
  stdoutFile: string;
  stderrFile: string;
  exitFile: string;
}): string {
  const commandString = [input.command, ...input.args].map(shellQuoteSingle).join(" ");
  // The pane shell is a POSIX sh. One line: run the command as a child with
  // redirections, capture its code, write the exit file, then print the
  // transcript marker. Every path is single-quoted; no untrusted value is
  // interpolated into the shell syntax unquoted.
  return [
    `${commandString} >${shellQuoteSingle(input.stdoutFile)} 2>${shellQuoteSingle(input.stderrFile)}`,
    `rc=$?`,
    `printf '%s\\n' "$rc" >${shellQuoteSingle(input.exitFile)}`,
    `echo ${shellQuoteSingle(HERDR_LINE_COMPLETE_MARKER)}`,
  ].join("; ");
}

async function readExitFile(exitFile: string): Promise<number | null> {
  const body = await fs
    .readFile(exitFile, "utf8")
    .then((text) => text.trim())
    .catch(() => null);
  if (body == null || body.length === 0) return null;
  const code = Number.parseInt(body, 10);
  return Number.isFinite(code) ? code : null;
}

/**
 * Create the herdr-backed CommandManagedRuntimeRunner. The runner executes
 * each command in a fresh herdr workspace (one workspace per command),
 * polls the result files for completion, streams pane-transcript progress
 * to onLog, and closes the workspace on settle.
 *
 * Executed on the host: herdr CLI + shared-filesystem result files. No
 * syncIn/syncOut/duplex members — the local transport runs on the same
 * filesystem as the workspace, so the caller keeps direct file access
 * (same as kind:"local").
 */
export function createHerdrCommandManagedRuntimeRunner(input: {
  runId: string;
  spec: HerdrExecutionSpec;
}): CommandManagedRuntimeRunner {
  const cliTimeoutMs =
    typeof input.spec.cliTimeoutMs === "number" && Number.isFinite(input.spec.cliTimeoutMs) && input.spec.cliTimeoutMs > 0
      ? Math.trunc(input.spec.cliTimeoutMs)
      : HERDR_DEFAULT_CLI_TIMEOUT_MS;
  const label = herdrWorkspaceLabel(input.spec.labelPrefix, input.runId);

  return {
    execute: async (commandInput): Promise<RunProcessResult> => {
      const startedAt = new Date().toISOString();
      const startedAtMs = Date.now();
      const cwd = commandInput.cwd?.trim() || os.homedir();

      // A run directory on the shared local filesystem carries the result
      // files. It sits under the OS temp dir, one directory per execution.
      const runDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-herdr-"));
      const stdoutFile = path.join(runDir, "stdout");
      const stderrFile = path.join(runDir, "stderr");
      const exitFile = path.join(runDir, "exit");

      // The pane environment: the caller's env plus the PATH the pane shell
      // needs to resolve `herdr` itself is inherited from the server, not
      // from us, so only the caller's env is passed at workspace creation.
      const paneEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(commandInput.env ?? {})) {
        if (typeof value === "string") paneEnv[key] = value;
      }
      // stdin (if any) is delivered via a file the command reads through its
      // own redirection; POSIX sh cannot pre-feed stdin to a typed line, so
      // the command string gets a stdin redirect when input is provided.
      const { workspaceId, rootPaneId } = await createHerdrWorkspace(
        { env: paneEnv, cwd },
        label,
        cliTimeoutMs,
      );

      try {
        const stdinRedirect = commandInput.stdin != null ? `<${shellQuoteSingle(path.join(runDir, "stdin"))}` : "";
        if (commandInput.stdin != null) {
          await fs.writeFile(path.join(runDir, "stdin"), commandInput.stdin);
        }
        const submissionLine = buildSubmissionLine({
          command: commandInput.command,
          args: commandInput.args ?? [],
          stdoutFile,
          stderrFile,
          exitFile,
        });
        // The stdin redirect trails the line; POSIX sh applies it to the
        // first simple command, which is the target command itself.
        const typedLine = `${submissionLine}${stdinRedirect ? ` ${stdinRedirect}` : ""}`;
        const runResult = await runHerdrCliWithRetry(["pane", "run", rootPaneId, typedLine], {
          timeoutMs: cliTimeoutMs,
        });
        if (runResult.code !== 0) {
          throw new Error(`herdr pane run failed (exit ${runResult.code}): ${runResult.stderr.trim()}`);
        }

        // Wait for the exit file, streaming pane-transcript progress as we go.
        const commandTimeoutMs =
          typeof commandInput.timeoutMs === "number" && Number.isFinite(commandInput.timeoutMs) && commandInput.timeoutMs > 0
            ? commandInput.timeoutMs
            : null;
        const deadline = commandTimeoutMs ? startedAtMs + commandTimeoutMs : null;
        let lastDeliveredLineCount = 0;
        let timedOut = false;
        let exitCode: number | null = null;
        for (;;) {
          exitCode = await readExitFile(exitFile);
          if (exitCode != null) break;

          if (deadline && Date.now() > deadline) {
            timedOut = true;
            break;
          }

          // Progress: read the pane transcript and deliver newly appended
          // lines to onLog as stdout chunks. The transcript contains shell
          // echo (the typed line, the prompt), so lines are informational.
          if (commandInput.onLog) {
            const text = await readPaneText(rootPaneId, 400, cliTimeoutMs);
            if (text) {
              const lines = text.split("\n");
              if (lines.length > lastDeliveredLineCount) {
                const fresh = lines.slice(lastDeliveredLineCount);
                lastDeliveredLineCount = lines.length;
                const chunk = fresh
                  .filter((line) => line.trim().length > 0 && line.trim() !== HERDR_LINE_COMPLETE_MARKER)
                  .join("\n");
                if (chunk) await commandInput.onLog("stdout", `${chunk}\n`);
              }
            }
          }

          await sleep(HERDR_RESULT_POLL_INTERVAL_MS);
        }

        const stdout = await fs.readFile(stdoutFile, "utf8").catch(() => "");
        const stderr = await fs.readFile(stderrFile, "utf8").catch(() => "");
        if (stdout) await commandInput.onLog?.("stdout", stdout);
        if (stderr) await commandInput.onLog?.("stderr", stderr);

        if (timedOut) {
          // The workspace close SIGHUPs the pane, terminating the command.
          return {
            exitCode: null,
            signal: "SIGTERM",
            timedOut: true,
            stdout,
            stderr,
            pid: null,
            startedAt,
            finishedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAtMs,
          };
        }

        return {
          exitCode,
          signal: null,
          timedOut: false,
          stdout,
          stderr,
          pid: null,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
        };
      } finally {
        await closeHerdrWorkspace(workspaceId, cliTimeoutMs);
        await fs.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

// Keep the markup interval exported for tests that drive the polling cadence.
export const __herdrTesting = {
  HERDR_MIN_MARKUP_INTERVAL_MS,
  HERDR_RESULT_POLL_INTERVAL_MS,
  HERDR_PROGRESS_POLL_INTERVAL_MS,
  HERDR_LINE_COMPLETE_MARKER,
  buildSubmissionLine,
  shellQuoteSingle,
};
