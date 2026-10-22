import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverPiModels,
  ensurePiModelConfiguredAndAvailable,
  listPiModels,
  resetPiModelsCacheForTests,
  resolvePiCommand,
} from "./models.js";

function createFakePiScript(
  mode: "always-sleep" | "sleep-once" | "fail" | "ok",
): { command: string; counterFile: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-models-test-"));
  const counterFile = join(dir, "count");
  const script = join(dir, "pi");
  const body = `#!/usr/bin/env bash
n=$(cat ${counterFile} 2>/dev/null || echo 0)
n=$((n+1))
echo "$n" > ${counterFile}
MODE=${mode}
if [ "$MODE" = "always-sleep" ]; then sleep 30; fi
if [ "$MODE" = "sleep-once" ] && [ "$n" -eq 1 ]; then sleep 30; fi
if [ "$MODE" = "fail" ]; then echo "boom" >&2; exit 1; fi
echo "provider  model  context  max-out" >&2
echo "xai  grok-4  256000  32000" >&2
`;
  writeFileSync(script, body);
  chmodSync(script, 0o755);
  return { command: script, counterFile, dir };
}

function invocationCount(counterFile: string): number {
  return Number(readFileSync(counterFile, "utf8").trim());
}

describe("pi models", () => {
  afterEach(() => {
    delete process.env.PAPERCLIP_PI_COMMAND;
    delete process.env.PAPERCLIP_PI_MODELS_TIMEOUT_SEC;
    delete process.env.PAPERCLIP_PI_MODELS_RETRY_DELAY_MS;
    resetPiModelsCacheForTests();
  });

  it("returns an empty list when discovery command is unavailable", async () => {
    process.env.PAPERCLIP_PI_COMMAND = "__paperclip_missing_pi_command__";
    await expect(listPiModels()).resolves.toEqual([]);
  });

  it("rejects when model is missing", async () => {
    await expect(
      ensurePiModelConfiguredAndAvailable({ model: "" }),
    ).rejects.toThrow("Pi requires `adapterConfig.model`");
  });

  it("rejects when discovery cannot run for configured model", async () => {
    process.env.PAPERCLIP_PI_COMMAND = "__paperclip_missing_pi_command__";
    await expect(
      ensurePiModelConfiguredAndAvailable({
        model: "xai/grok-4",
      }),
    ).rejects.toThrow();
  });

  it("parses models on a healthy probe", async () => {
    const fake = createFakePiScript("ok");
    try {
      process.env.PAPERCLIP_PI_COMMAND = fake.command;
      await expect(discoverPiModels()).resolves.toEqual([
        { id: "xai/grok-4", label: "xai/grok-4" },
      ]);
      expect(invocationCount(fake.counterFile)).toBe(1);
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("tolerates a transiently slow probe: the retry succeeds (STU-93)", async () => {
    const fake = createFakePiScript("sleep-once");
    try {
      process.env.PAPERCLIP_PI_COMMAND = fake.command;
      process.env.PAPERCLIP_PI_MODELS_TIMEOUT_SEC = "1";
      process.env.PAPERCLIP_PI_MODELS_RETRY_DELAY_MS = "50";
      await expect(discoverPiModels()).resolves.toEqual([
        { id: "xai/grok-4", label: "xai/grok-4" },
      ]);
      expect(invocationCount(fake.counterFile)).toBe(2);
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("rejects after exhausting the timeout retry, with two attempts (STU-93)", async () => {
    const fake = createFakePiScript("always-sleep");
    try {
      process.env.PAPERCLIP_PI_COMMAND = fake.command;
      process.env.PAPERCLIP_PI_MODELS_TIMEOUT_SEC = "1";
      process.env.PAPERCLIP_PI_MODELS_RETRY_DELAY_MS = "50";
      await expect(discoverPiModels()).rejects.toThrow("`pi --list-models` timed out.");
      expect(invocationCount(fake.counterFile)).toBe(2);
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("does not retry a probe that fails without timing out (STU-93)", async () => {
    const fake = createFakePiScript("fail");
    try {
      process.env.PAPERCLIP_PI_COMMAND = fake.command;
      process.env.PAPERCLIP_PI_MODELS_TIMEOUT_SEC = "1";
      process.env.PAPERCLIP_PI_MODELS_RETRY_DELAY_MS = "50";
      await expect(discoverPiModels()).rejects.toThrow("`pi --list-models` failed: boom");
      expect(invocationCount(fake.counterFile)).toBe(1);
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it("env override wins when no explicit command is configured (precedence fix)", async () => {
    // The bug this pins: execute.ts/test.ts used to resolve
    // asString(config.command, "pi") and pass the always-non-empty result
    // down, so PAPERCLIP_PI_COMMAND was unreachable on the run path —
    // only the /models route honored it. resolvePiCommand is now the
    // single resolution point for all three callers.
    const fake = createFakePiScript("ok");
    const explicit = createFakePiScript("ok");
    try {
      // 1. env override beats the "pi" default when input is undefined.
      process.env.PAPERCLIP_PI_COMMAND = fake.command;
      expect(resolvePiCommand(undefined)).toBe(fake.command);
      expect(resolvePiCommand("")).toBe(fake.command);
      // 2. explicit config command still beats the env override (herdr
      //    agents rely on this: adapterConfig.command = absolute shim path).
      expect(resolvePiCommand(explicit.command)).toBe(explicit.command);
      // 3. no env, no input -> "pi".
      delete process.env.PAPERCLIP_PI_COMMAND;
      expect(resolvePiCommand(undefined)).toBe("pi");
      // 4. End-to-end through the probe: an empty-string command (what
      //    execute.ts would previously have folded to "pi") must reach the
      //    env-var command.
      process.env.PAPERCLIP_PI_COMMAND = fake.command;
      await expect(discoverPiModels({ command: "" })).resolves.toEqual([
        { id: "xai/grok-4", label: "xai/grok-4" },
      ]);
      expect(invocationCount(fake.counterFile)).toBe(1);
      // The explicit-command fake must never have run: its counter file
      // only exists after a first invocation.
      expect(existsSync(explicit.counterFile)).toBe(false);
    } finally {
      rmSync(fake.dir, { recursive: true, force: true });
      rmSync(explicit.dir, { recursive: true, force: true });
    }
  });
  it("does not embed the model catalogue when the configured model is unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "paperclip-pi-models-"));
    const command = join(directory, "pi");
    const modelIds = Array.from({ length: 13 }, (_, index) => `provider/model-${index}`);
    await writeFile(
      command,
      `#!/bin/sh\nprintf 'provider  model\\n';\n${modelIds
        .map((id) => {
          const [provider, model] = id.split("/");
          return `printf '${provider}  ${model}\\n'`;
        })
        .join(";\n")}\n`,
    );
    await chmod(command, 0o755);

    try {
      await expect(
        ensurePiModelConfiguredAndAvailable({
          command,
          model: "provider/missing",
        }),
      ).rejects.toMatchObject({
        message:
          "Configured Pi model is unavailable: provider/missing. 13 models are available; list them with `pi --list-models`.",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
