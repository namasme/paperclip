import { describe, expect, it } from "vitest";
import type { CreateConfigValues } from "@paperclipai/adapter-utils";
import { buildProcessConfig } from "./process/build-config";
import { buildSchemaAdapterConfig } from "./schema-config-fields";
import { buildPiLocalConfig } from "../../../packages/adapters/pi-local/src/ui/build-config";
import { buildClaudeLocalConfig } from "../../../packages/adapters/claude-local/src/ui/build-config";
import { buildHermesConfig } from "../../../packages/adapters/hermes/src/ui/build-config";
import { buildCodexLocalConfig } from "../../../packages/adapters/codex-local/src/ui/build-config";

function baseValues(overrides: Partial<CreateConfigValues>): CreateConfigValues {
  return {
    adapterType: "pi_local",
    cwd: "",
    promptTemplate: "",
    model: "",
    thinkingEffort: "",
    chrome: false,
    dangerouslySkipPermissions: false,
    dangerouslyBypassSandbox: false,
    search: false,
    fastMode: false,
    name: "",
    command: "",
    args: "",
    extraArgs: "",
    ...overrides,
  } as CreateConfigValues;
}

describe("buildProcessConfig args parsing", () => {
  it("parses a JSON string array verbatim", () => {
    const config = buildProcessConfig(
      baseValues({ command: "node", args: '["--tools", "read,bash,edit"]' }),
    );
    expect(config.args).toEqual(["--tools", "read,bash,edit"]);
  });

  it("parses one item per line", () => {
    const config = buildProcessConfig(
      baseValues({ command: "node", args: "script.js\n--flag,a,b\n" }),
    );
    expect(config.args).toEqual(["script.js", "--flag,a,b"]);
  });

  it("keeps legacy comma-separated parsing", () => {
    const config = buildProcessConfig(
      baseValues({ command: "node", args: "script.js, --flag" }),
    );
    expect(config.args).toEqual(["script.js", "--flag"]);
  });

  it("omits args when the entry is empty", () => {
    const config = buildProcessConfig(baseValues({ command: "node", args: "" }));
    expect(config.args).toBeUndefined();
  });
});

describe("buildSchemaAdapterConfig extraArgs parsing", () => {
  it("parses a JSON string array verbatim", () => {
    const config = buildSchemaAdapterConfig(
      baseValues({ extraArgs: '["--tools", "read,bash,edit,write,grep,find,ls,subagent"]' }),
    );
    expect(config.extraArgs).toEqual([
      "--tools",
      "read,bash,edit,write,grep,find,ls,subagent",
    ]);
  });

  it("parses one item per line", () => {
    const config = buildSchemaAdapterConfig(
      baseValues({ extraArgs: "--tools\nread,bash,edit" }),
    );
    expect(config.extraArgs).toEqual(["--tools", "read,bash,edit"]);
  });

  it("keeps legacy whitespace-separated parsing for comma-free values", () => {
    const config = buildSchemaAdapterConfig(
      baseValues({ extraArgs: "--verbose --search" }),
    );
    expect(config.extraArgs).toEqual(["--verbose", "--search"]);
  });

  it("keeps legacy comma-separated parsing for values containing commas", () => {
    const config = buildSchemaAdapterConfig(
      baseValues({ extraArgs: "--verbose, --foo=bar" }),
    );
    expect(config.extraArgs).toEqual(["--verbose", "--foo=bar"]);
  });

  it("omits extraArgs when the entry is empty", () => {
    const config = buildSchemaAdapterConfig(baseValues({ extraArgs: "" }));
    expect(config.extraArgs).toBeUndefined();
  });
});

/*
 * The real create-flow builders live in packages/adapters/<adapter>/src/ui/build-config.ts
 * (imported by ui/src/adapters/<adapter>/index.ts), not in buildSchemaAdapterConfig.
 * These tests pin the shared parseArgList behavior on those paths so a
 * comma-containing argv element is enterable for every registered adapter, not
 * just the ones rendered inside ui/src.
 */
describe("adapter package create-flow builders parse extraArgs with parseArgList", () => {
  const stu124Payload = '["--tools", "read,bash,edit,write,grep,find,ls,subagent"]';

  it("buildPiLocalConfig stores the STU-124 --tools payload as a real array (was: raw string dropped by asStringArray)", () => {
    const config = buildPiLocalConfig(baseValues({ extraArgs: stu124Payload }));
    expect(config.extraArgs).toEqual([
      "--tools",
      "read,bash,edit,write,grep,find,ls,subagent",
    ]);
  });

  it("buildClaudeLocalConfig parses a JSON string array verbatim", () => {
    const config = buildClaudeLocalConfig(baseValues({ extraArgs: stu124Payload }));
    expect(config.extraArgs).toEqual([
      "--tools",
      "read,bash,edit,write,grep,find,ls,subagent",
    ]);
  });

  it("buildClaudeLocalConfig keeps legacy comma-separated back-compat", () => {
    const config = buildClaudeLocalConfig(baseValues({ extraArgs: "--verbose, --foo=bar" }));
    expect(config.extraArgs).toEqual(["--verbose", "--foo=bar"]);
  });

  it("buildCodexLocalConfig parses one item per line", () => {
    const config = buildCodexLocalConfig(baseValues({ extraArgs: "--tools\nread,bash,edit" }));
    expect(config.extraArgs).toEqual(["--tools", "read,bash,edit"]);
  });

  it("buildHermesConfig no longer whitespace-splits comma-containing values (was: split(/\\s+/))", () => {
    const config = buildHermesConfig(baseValues({ extraArgs: stu124Payload }));
    expect(config.extraArgs).toEqual([
      "--tools",
      "read,bash,edit,write,grep,find,ls,subagent",
    ]);
  });

  it("buildPiLocalConfig parses one-per-line args", () => {
    const config = buildPiLocalConfig(baseValues({ args: "script.js\n--flag,a,b" }));
    expect(config.args).toEqual(["script.js", "--flag,a,b"]);
  });
});
