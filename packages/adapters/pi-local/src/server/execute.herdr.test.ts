import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  state,
  runChildProcess,
  runProcess,
  ensureTargetCommandResolvable,
} = vi.hoisted(() => {
  // Toggled by the environment-test cases so both herdr-CLI PATH outcomes
  // are deterministic on any machine.
  const state = { herdrCliAvailable: true };
  return {
    state,
  // `runChildProcess` doubles as the local model probe (`pi --list-models`)
  // and the plain-local run fallback. The real pi is never spawned.
  runChildProcess: vi.fn(async (_runId: string, _command: string, args: string[]) => {
    if (args.includes("--list-models")) {
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        // Pi prints the model table to stderr in columnar form; the parser
        // splits on 2+ spaces to build "provider/model" ids.
        stdout: "",
        stderr: "openai  gpt-5.4-mini  200000  100000",
        pid: 123,
        startedAt: new Date().toISOString(),
      };
    }
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          content: "done",
          usage: {
            input: 10,
            output: 20,
            cacheRead: 0,
            cost: { total: 0.01 },
          },
        },
        toolResults: [],
      }),
      stderr: "",
      pid: 123,
      startedAt: new Date().toISOString(),
    };
  }),
  // `runAdapterExecutionTargetProcess` mocks as the dispatch seam: herdr
  // targets must route through it with the herdr-shaped target; the local
  // fallback path stays observable through its call args.
  runProcess: vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        content: "done",
        usage: {
          input: 10,
          output: 20,
          cacheRead: 0,
          cost: { total: 0.01 },
        },
      },
      toolResults: [],
    }),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  // The environment test's herdr PATH probe. Driven by the toggle so both
  // outcomes are deterministic on any machine (the real `herdr` binary may
  // or may not be installed where the tests run).
  ensureTargetCommandResolvable: vi.fn(async (command: string) => {
    if (command === "herdr" && !state.herdrCliAvailable) {
      throw new Error('Command not found in PATH: "herdr"');
    }
    return undefined;
  }),
  };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    runChildProcess,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    runAdapterExecutionTargetProcess: runProcess,
    ensureAdapterExecutionTargetCommandResolvable: ensureTargetCommandResolvable,
  };
});

import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

function buildCtx(overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
  return {
    runId: "run-herdr-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Pi Builder",
      adapterType: "pi_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: {
      command: "pi",
      model: "openai/gpt-5.4-mini",
    },
    context: {
      paperclipWorkspace: {
        cwd: workspaceDir,
        source: "project_primary",
      },
    },
    onLog: async () => {},
    ...overrides,
  } as AdapterExecutionContext;
}

let workspaceDir = "";

describe("pi herdr-supervised local execution", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("routes the agent command through a herdr target when config.execution asks for herdr supervision", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-herdr-"));
    cleanupDirs.push(rootDir);
    workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const logs: string[] = [];
    await execute(buildCtx({
      runId: "run-herdr-1",
      config: {
        command: "pi",
        model: "openai/gpt-5.4-mini",
        execution: {
          supervisor: "herdr",
          labelPrefix: "paperclip-ops",
          cliTimeoutMs: 45000,
        },
      },
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
    }));

    expect(runProcess).toHaveBeenCalledTimes(1);
    const call = runProcess.mock.calls[0] as unknown as
      | [string, { kind: string; supervisor?: string } | null | undefined, string, string[], unknown]
      | undefined;
    expect(call?.[1]).toMatchObject({
      kind: "local",
      supervisor: "herdr",
      labelPrefix: "paperclip-ops",
      cliTimeoutMs: 45000,
      environmentId: null,
      leaseId: null,
    });
    // The herdr mode must be visible to operators in the run log.
    expect(logs).toContain("[paperclip] Executing under herdr supervision (pane-attached).\n");
    // herdr is same-host, so the local model probe (`pi --list-models`) still
    // runs via runChildProcess; the agent command itself must never go through
    // the plain local spawn path (no --session args).
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(runChildProcess.mock.calls[0]?.[2]).toEqual(["--list-models"]);
  });

  it("keeps plain local behavior byte-identical when no herdr config is present", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-plain-"));
    cleanupDirs.push(rootDir);
    workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const logs: string[] = [];
    const result = await execute(buildCtx({
      runId: "run-plain-1",
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
    }));

    // Plain local: no supervision log line, dispatch stays on the plain local
    expect(runProcess).toHaveBeenCalledTimes(1);
    const call = runProcess.mock.calls[0] as unknown as
      | [string, { kind?: string; supervisor?: string } | null | undefined, string, string[], unknown]
      | undefined;
    // With no environment-driven target and no herdr config, the resolved
    // target is null — byte-identical to today's plain local behavior.
    expect(call?.[1]).toBeNull();
    // The local sessionParams carry no remoteExecution identity.
    expect(result.sessionParams?.remoteExecution).toBeUndefined();
    // Same-host probe aside, the agent command itself must never route
    // through the plain local spawn path with agent args.
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(runChildProcess.mock.calls[0]?.[2]).toEqual(["--list-models"]);
  });

  it("persists a herdr session identity so resume matching stays under herdr across runs", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-herdr-resume-"));
    cleanupDirs.push(rootDir);
    workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const first = await execute(buildCtx({
      runId: "run-herdr-resume-1",
      config: {
        command: "pi",
        model: "openai/gpt-5.4-mini",
        execution: { supervisor: "herdr" },
      },
    }));

    // The stored session params must carry the herdr supervisor identity so a
    // later run (still herdr-configured) resumes instead of starting fresh,
    // and a config flip away from herdr does not resume the herdr session.
    expect(first.sessionParams?.remoteExecution).toMatchObject({
      supervisor: "herdr",
      labelPrefix: null,
    });
    expect(first.sessionId).toBeTruthy();
  });

  it("reports the herdr CLI PATH state in the environment test when herdr supervision is configured", async () => {
    const baseCtx = {
      companyId: "company-1",
      adapterType: "pi_local",
      config: {
        command: "pi",
        model: "openai/gpt-5.4-mini",
        execution: { supervisor: "herdr" },
      },
    };

    state.herdrCliAvailable = true;
    const available = await testEnvironment(baseCtx as never);
    expect(
      available.checks.find((check) => check.code === "pi_herdr_cli_resolvable"),
    ).toMatchObject({ level: "info" });
    expect(
      available.checks.find((check) => check.code === "pi_herdr_cli_unresolvable"),
    ).toBeUndefined();

    state.herdrCliAvailable = false;
    const missing = await testEnvironment(baseCtx as never);
    expect(
      missing.checks.find((check) => check.code === "pi_herdr_cli_unresolvable"),
    ).toMatchObject({ level: "error" });
    expect(missing.status).toBe("fail");

    // Without herdr supervision configured, the check never appears.
    const plain = await testEnvironment({
      companyId: "company-1",
      adapterType: "pi_local",
      config: {
        command: "pi",
        model: "openai/gpt-5.4-mini",
      },
    } as never);
    expect(
      plain.checks.find((check) =>
        check.code === "pi_herdr_cli_resolvable" || check.code === "pi_herdr_cli_unresolvable",
      ),
    ).toBeUndefined();
    state.herdrCliAvailable = true;
  });
});
