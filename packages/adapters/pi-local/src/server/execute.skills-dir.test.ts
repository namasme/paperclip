import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePiSkillsDir } from "./execute.js";

describe("resolvePiSkillsDir (skills-dir local patch)", () => {
  it("defaults to ~/.pi/agent/skills when PI_CODING_AGENT_DIR is unset", () => {
    expect(resolvePiSkillsDir({})).toBe(
      path.join(os.homedir(), ".pi", "agent", "skills"),
    );
  });

  it("resolves an absolute PI_CODING_AGENT_DIR to its skills subdir", () => {
    expect(
      resolvePiSkillsDir({ env: { PI_CODING_AGENT_DIR: "/opt/pi-profiles/agent-a" } }),
    ).toBe("/opt/pi-profiles/agent-a/skills");
  });

  it("expands a tilde PI_CODING_AGENT_DIR against the real home", () => {
    const dir = resolvePiSkillsDir({ env: { PI_CODING_AGENT_DIR: "~/.pi-profiles/agent-b" } });
    expect(dir).toBe(path.join(os.homedir(), ".pi-profiles/agent-b/skills"));
    expect(dir).not.toContain("~");
  });

  it("accepts the {value: string} wrapper form", () => {
    expect(
      resolvePiSkillsDir({ env: { PI_CODING_AGENT_DIR: { value: "/wrapped/agent-c" } } }),
    ).toBe("/wrapped/agent-c/skills");
  });

  it("falls back to the default when the value is blank or wrong-typed", () => {
    const fallback = path.join(os.homedir(), ".pi", "agent", "skills");
    expect(resolvePiSkillsDir({ env: { PI_CODING_AGENT_DIR: "   " } })).toBe(fallback);
    expect(resolvePiSkillsDir({ env: { PI_CODING_AGENT_DIR: 42 } })).toBe(fallback);
    expect(resolvePiSkillsDir({ env: { PI_CODING_AGENT_DIR: { value: "" } } })).toBe(fallback);
    expect(resolvePiSkillsDir({ env: [] })).toBe(fallback);
  });
});
