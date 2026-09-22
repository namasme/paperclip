import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

// The herdr CLI is mocked for every test in this file: `spawn` from
// node:child_process is replaced with a scripted fake, so no live herdr
// server is ever contacted (live E2E runs separately against a real herdr
// install). Each scripted response matches on an argv prefix and drives the
// fake child process: emit stdout/stderr chunks, then exit with a code.
// Later-registered handlers win over earlier ones for the same prefix, so
// a test can layer behavior on top of the shared fixture.
const herdr = vi.hoisted(() => {
  interface RecordedCall {
    args: string[];
    stdin: string | null;
  }

  interface FakeChildProcess {
    readonly args: string[];
    readonly stdin: { end(data?: unknown): void };
    readonly stdout: { on(event: "data", listener: (chunk: unknown) => void): void };
    readonly stderr: { on(event: "data", listener: (chunk: unknown) => void): void };
    on(event: "close", listener: (code: number | null) => void): void;
    on(event: "error", listener: (error: Error) => void): void;
    emitStdout(chunk: string): void;
    emitStderr(chunk: string): void;
    exit(code: number): void;
    kill(signal?: string): void;
  }

  const calls: RecordedCall[] = [];
  const handlers: Array<{
    matches: (args: string[]) => boolean;
    run: (child: FakeChildProcess) => void;
  }> = [];

  function spawnFake(_command: string, args: string[]): FakeChildProcess {
    const stdoutListeners: Array<(chunk: unknown) => void> = [];
    const stderrListeners: Array<(chunk: unknown) => void> = [];
    const closeListeners: Array<(code: number | null) => void> = [];
    const callIndex = calls.length;
    calls.push({ args, stdin: null });

    const child: FakeChildProcess = {
      args,
      stdin: {
        end(data) {
          if (data != null) calls[callIndex].stdin = String(data);
        },
      },
      stdout: {
        on(_event, listener) {
          stdoutListeners.push(listener);
        },
      },
      stderr: {
        on(_event, listener) {
          stderrListeners.push(listener);
        },
      },
      on(event, listener) {
        if (event === "close") {
          closeListeners.push(listener as (code: number | null) => void);
        }
      },
      emitStdout(chunk) {
        for (const listener of [...stdoutListeners]) listener(chunk);
      },
      emitStderr(chunk) {
        for (const listener of [...stderrListeners]) listener(chunk);
      },
      exit(code) {
        for (const listener of [...closeListeners]) listener(code);
      },
      kill() {
        for (const listener of [...closeListeners]) listener(null);
      },
    };

    const handler = handlers.find((candidate) => candidate.matches(args));
    if (!handler) {
      throw new Error(`unexpected herdr CLI call in test: herdr ${args.join(" ")}`);
    }
    handler.run(child);
    return child;
  }

  function respond(prefix: string[], run: (child: FakeChildProcess) => void): void {
    // unshift: the most recently registered handler for a prefix wins.
    handlers.unshift({
      matches: (args) =>
        args.length >= prefix.length && prefix.every((token, index) => args[index] === token),
      run,
    });
  }

  function reset(): void {
    calls.length = 0;
    handlers.length = 0;
  }

  return { calls, respond, reset, spawnFake };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: herdr.spawnFake as unknown as typeof actual.spawn,
  };
});

// The runner's poll cadence sleeps via node:timers/promises setTimeout.
// Vitest's fake timers do NOT hijack that ESM-imported builtin (only the
// CJS-required timers module), so without this mock the 250ms poll sleeps
// would be real wall-clock waits and the frozen fake clock would never
// cross the command deadline. Re-routing it through globalThis.setTimeout
// puts the sleeps on the fake clock, keeping the tests deterministic and
// instant. The executor form is required: the single settle event comes
// from a timer callback, and the repo TS target (ES2023) lacks the
// Promise.withResolvers type.
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: (delayMs?: number) =>
      new Promise((resolve) => {
        globalThis.setTimeout(resolve, delayMs ?? 0);
      }),
  };
});

import {
  __herdrTesting,
  createHerdrCommandManagedRuntimeRunner,
  herdrWorkspaceLabel,
} from "./herdr.js";

const { buildSubmissionLine, shellQuoteSingle } = __herdrTesting;

const execFileAsync = promisify(execFile);

/** Run `script` with the real /bin/sh and capture its exact stdout bytes. */
async function shCapture(script: string): Promise<string> {
  const { stdout } = await execFileAsync("/bin/sh", ["-c", script]);
  return stdout;
}

/** Prove `line` is syntactically valid POSIX sh via `sh -n` (no execution). */
async function shSyntaxOk(line: string): Promise<void> {
  await execFileAsync("/bin/sh", ["-n", "-c", line]);
}

function respondOk(prefix: string[], stdout: string, code = 0): void {
  herdr.respond(prefix, (child) => {
    // Deferred one microtask: production attaches its data/close listeners
    // synchronously after spawn() returns, so emission must come after them.
    queueMicrotask(() => {
      if (stdout) child.emitStdout(stdout);
      child.exit(code);
    });
  });
}

// The standard scripted-CLI fixture: a workspace that creates cleanly, a
// root pane that accepts typed lines, and a close that succeeds.
function scriptHerdrWorkspace(): void {
  respondOk(
    ["workspace", "create"],
    JSON.stringify({
      result: {
        workspace: { workspace_id: "ws-1" },
        root_pane: { pane_id: "pane-1" },
      },
    }),
  );
  respondOk(["pane", "run"], JSON.stringify({ result: { ok: true } }));
  respondOk(["workspace", "close"], "");
}

/**
 * Yield one real event-loop turn. The stat() round trip is threadpool I/O:
 * fake timers cannot delay it, so pending filesystem callbacks and the
 * queued microtasks behind them run — exactly what the runner's real-fs
 * result-file polling needs between fake-time advances.
 */
async function yieldRealLoop(): Promise<void> {
  await stat(os.tmpdir());
}

/**
 * Drive `promise` to settlement under fake timers. Each iteration first
 * yields real turns — threadpool filesystem work (run-dir creation,
 * exit-file polls) settles there, advancing the fake clock by zero — and
 * only advances fake time when a fake timer is actually pending (the 250ms
 * poll sleep or a CLI retry backoff). Without that gate, every real
 * event-loop turn would also burn 250ms of fake time, so setup I/O could
 * eat the command deadline before the poll loop even starts. The 2000-loop
 * bound turns a stalled execute() into a test failure, not a suite hang.
 */
async function driveToSettle<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const guarded = promise.then(
    (value) => {
      settled = true;
      return value;
    },
    (error) => {
      settled = true;
      throw error;
    },
  );
  for (let i = 0; i < 2000 && !settled; i += 1) {
    await yieldRealLoop();
    if (vi.getTimerCount() > 0) {
      await vi.advanceTimersByTimeAsync(250);
    }
  }
  if (!settled) {
    throw new Error(
      `execute() did not settle under fake-time advance; CLI calls so far: ${herdr.calls
        .map((call) => call.args.slice(0, 2).join("/"))
        .join(",")}`,
    );
  }
  return await guarded;
}

afterEach(() => {
  herdr.reset();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("shellQuoteSingle", () => {
  it("wraps a plain value in single quotes", () => {
    expect(shellQuoteSingle("plain")).toBe("'plain'");
  });

  it("escapes embedded single quotes with the '\\'' idiom", () => {
    expect(shellQuoteSingle("it's")).toBe("'it'\\''s'");
    expect(shellQuoteSingle("a'b'c")).toBe("'a'\\''b'\\''c'");
  });

  it("keeps spaces, double quotes, and dollar signs literal inside the quotes", () => {
    expect(shellQuoteSingle('$x "y"  z')).toBe("'$x \"y\"  z'");
  });

  it("round-trips hostile values through a real POSIX sh word", async () => {
    // The definitive property: embedding the quoted word in a shell line
    // yields the original string byte-for-byte, verified against /bin/sh.
    const hostile = [
      "plain",
      "it's",
      "'quoted'",
      "a''b",
      "with space",
      "$HOME",
      "new\nline",
      "; rm -rf /",
      "echo `whoami` $(id)",
    ];
    for (const value of hostile) {
      expect(await shCapture(`printf '%s' ${shellQuoteSingle(value)}`)).toBe(value);
    }
  });
});

describe("herdrWorkspaceLabel", () => {
  it("defaults the prefix to 'paperclip' when absent or blank", () => {
    expect(herdrWorkspaceLabel(undefined, "run-1")).toBe("paperclip-run-1");
    expect(herdrWorkspaceLabel(null, "run-1")).toBe("paperclip-run-1");
    expect(herdrWorkspaceLabel("   ", "run-1")).toBe("paperclip-run-1");
  });

  it("uses a trimmed non-empty prefix", () => {
    expect(herdrWorkspaceLabel("agent", "run-1")).toBe("agent-run-1");
    expect(herdrWorkspaceLabel("  agent  ", "run-1")).toBe("agent-run-1");
  });

  it("strips every non-alphanumeric character except hyphens from the run id", () => {
    expect(herdrWorkspaceLabel(null, "run_123/abc")).toBe("paperclip-run123abc");
    expect(herdrWorkspaceLabel(null, "run 42")).toBe("paperclip-run42");
    expect(herdrWorkspaceLabel(null, "run-42")).toBe("paperclip-run-42");
  });

  it("caps the sanitized run id at its trailing 24 characters", () => {
    expect(herdrWorkspaceLabel(null, "r".repeat(40))).toBe(`paperclip-${"r".repeat(24)}`);
    // A long id keeps exactly its trailing 24 characters, distinctive tail
    // included: 30 x's + "tail-end" (8) = 38 chars, so 14 leading x's drop.
    expect(herdrWorkspaceLabel(null, `${"x".repeat(30)}tail-end`)).toBe(
      `paperclip-${"x".repeat(16)}tail-end`,
    );
  });
});

describe("buildSubmissionLine", () => {
  const input = {
    command: "pi",
    args: ["--mode", "json", "-p"],
    stdoutFile: "/tmp/herdr-run/stdout",
    stderrFile: "/tmp/herdr-run/stderr",
    exitFile: "/tmp/herdr-run/exit",
  };

  it("single-quotes the command and every argument", () => {
    const line = buildSubmissionLine(input);
    expect(line).toContain("'pi' '--mode' 'json' '-p'");
  });

  it("single-quotes the stdout, stderr, and exit-file redirection targets", () => {
    const line = buildSubmissionLine(input);
    expect(line).toContain(`>'${input.stdoutFile}'`);
    expect(line).toContain(`2>'${input.stderrFile}'`);
    expect(line).toContain(`>'${input.exitFile}'`);
  });

  it("captures rc=$?, writes it to the exit file, and echoes the marker", () => {
    const line = buildSubmissionLine(input);
    expect(line).toContain("rc=$?");
    expect(line).toContain(`printf '%s\\n' "$rc" >'${input.exitFile}'`);
    expect(line).toContain("echo '__PC_HERDR_LINE_DONE__'");
  });

  it("survives a command argument that itself contains a single quote", () => {
    const line = buildSubmissionLine({ ...input, args: ["it's", "plain"] });
    expect(line).toContain("'it'\\''s'");
    expect(line).toContain("'plain'");
  });

  it("emits a line /bin/sh accepts, including hostile arguments (sh -n, no execution)", async () => {
    const line = buildSubmissionLine({
      command: "printf",
      args: ["it's %s", "a b", "multi\nline"],
      stdoutFile: "/tmp/herdr-run/stdout",
      stderrFile: "/tmp/herdr-run/stderr",
      exitFile: "/tmp/herdr-run/exit",
    });
    await shSyntaxOk(line);
  });
});

// ---------------------------------------------------------------------------
// Runner execute() against the scripted CLI
// ---------------------------------------------------------------------------

describe("createHerdrCommandManagedRuntimeRunner", () => {
  it("runs the happy path: create workspace, type the line, settle on the exit file, read results back", async () => {
    scriptHerdrWorkspace();
    // Act as the pane shell would: the typed line embeds the result-file
    // paths, so the shell-side command runs and writes them before the pane
    // run call returns. The run dir is extracted from the line's own
    // exit-file redirect, so the test cannot drift from the real paths.
    herdr.respond(["pane", "run"], (child) => {
      const line = child.args[3] ?? "";
      const exitFileMatch = />'([^']*\/exit)'/.exec(line);
      if (!exitFileMatch) {
        throw new Error(`pane run line did not embed an exit-file redirect: ${line}`);
      }
      const runDir = path.dirname(exitFileMatch[1]);
      writeFileSync(path.join(runDir, "stdout"), "stdout-body");
      writeFileSync(path.join(runDir, "stderr"), "stderr-body");
      writeFileSync(path.join(runDir, "exit"), "0\n");
      queueMicrotask(() => {
        child.emitStdout(JSON.stringify({ result: { ok: true } }));
        child.exit(0);
      });
    });

    const runner = createHerdrCommandManagedRuntimeRunner({
      runId: "run-happy",
      spec: { labelPrefix: "agent" },
    });
    const onLog = vi.fn(async () => {});

    const result = await runner.execute({
      command: "pi",
      args: ["--mode", "json"],
      cwd: "/workspace/agent",
      env: { CUSTOM: "value" },
      timeoutMs: 5_000,
      onLog,
    });

    expect(result).toMatchObject({
      exitCode: 0,
      signal: null,
      timedOut: false,
      pid: null,
      stdout: "stdout-body",
      stderr: "stderr-body",
    });

    // The workspace was created with the caller's cwd, the spec-derived
    // label, the pane env, and no focus.
    const createCall = herdr.calls.find(
      (call) => call.args[0] === "workspace" && call.args[1] === "create",
    );
    expect(createCall?.args).toEqual([
      "workspace",
      "create",
      "--cwd",
      "/workspace/agent",
      "--label",
      "agent-run-happy",
      "--env",
      "CUSTOM=value",
      "--no-focus",
    ]);

    // The typed line targets the root pane and carries a fully-quoted argv.
    const runCall = herdr.calls.find(
      (call) => call.args[0] === "pane" && call.args[1] === "run",
    );
    expect(runCall?.args[2]).toBe("pane-1");
    expect(runCall?.args[3]).toContain("'pi' '--mode' 'json'");

    // The exit file settles on the first poll, so the pane transcript is
    // never read and the run never enters its poll/sleep cadence.
    expect(herdr.calls.some((call) => call.args[0] === "pane" && call.args[1] === "read")).toBe(
      false,
    );

    // The final stdout/stderr file bodies are delivered to onLog.
    expect(onLog).toHaveBeenCalledWith("stdout", "stdout-body");
    expect(onLog).toHaveBeenCalledWith("stderr", "stderr-body");

    // Cleanup: the workspace was closed with the created id, after the run.
    const closeCall = herdr.calls.find(
      (call) => call.args[0] === "workspace" && call.args[1] === "close",
    );
    expect(closeCall?.args).toEqual(["workspace", "close", "ws-1"]);
    expect(herdr.calls.indexOf(closeCall!)).toBeGreaterThan(herdr.calls.indexOf(runCall!));
  });

  it("times out, reports SIGTERM, and closes the workspace when the exit file never appears", async () => {
    vi.useFakeTimers();
    scriptHerdrWorkspace();
    // The pane transcript carries the typed line plus a progress line, so
    // the run streams progress while the (never-written) exit file is awaited.
    respondOk(
      ["pane", "read"],
      JSON.stringify({
        result: { read: { text: "$ 'pi' --mode json\nprogress line\n" } },
      }),
    );

    const runner = createHerdrCommandManagedRuntimeRunner({
      runId: "run-timeout",
      spec: {},
    });
    const onLog = vi.fn(async () => {});

    const result = await driveToSettle(
      runner.execute({
        command: "pi",
        args: ["--mode", "json"],
        cwd: "/workspace/agent",
        env: {},
        timeoutMs: 1_000,
        onLog,
      }),
    );

    expect(result).toMatchObject({
      exitCode: null,
      signal: "SIGTERM",
      timedOut: true,
      stdout: "",
      stderr: "",
      pid: null,
    });

    // Progress was streamed from the pane transcript while the command ran.
    expect(herdr.calls.some((call) => call.args[0] === "pane" && call.args[1] === "read")).toBe(
      true,
    );
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("progress line"));

    // The kill path ran: the workspace (and its pane) was closed.
    const closeCall = herdr.calls.find(
      (call) => call.args[0] === "workspace" && call.args[1] === "close",
    );
    expect(closeCall?.args).toEqual(["workspace", "close", "ws-1"]);
  });

  it("rejects when workspace create keeps failing after its CLI retries", async () => {
    vi.useFakeTimers();
    // Server-style failure: non-zero exit with a JSON error on stderr. This
    // is a transport-class failure, so the runner retries before giving up.
    herdr.respond(["workspace", "create"], (child) => {
      queueMicrotask(() => {
        child.emitStderr(JSON.stringify({ error: "herdr server unavailable" }));
        child.exit(1);
      });
    });

    const runner = createHerdrCommandManagedRuntimeRunner({
      runId: "run-create-fails",
      spec: {},
    });

    const outcome = await driveToSettle(
      runner
        .execute({
          command: "pi",
          args: [],
          cwd: "/workspace/agent",
          env: {},
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      throw new Error("unreachable");
    }
    expect(outcome.error).toBeInstanceOf(Error);
    expect((outcome.error as Error).message).toContain("herdr workspace failed (exit 1)");
    expect((outcome.error as Error).message).toContain("herdr server unavailable");

    // HERDR_CLI_RETRIES = 2 transport retries, so three create attempts total.
    expect(
      herdr.calls.filter((call) => call.args[0] === "workspace" && call.args[1] === "create"),
    ).toHaveLength(3);

    // No workspace id exists yet, so nothing was closed and no pane was touched.
    expect(
      herdr.calls.some((call) => call.args[0] === "workspace" && call.args[1] === "close"),
    ).toBe(false);
    expect(herdr.calls.some((call) => call.args[0] === "pane")).toBe(false);
  });
});
