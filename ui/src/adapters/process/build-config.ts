import type { CreateConfigValues } from "../../components/AgentConfigForm";
import { parseArgList } from "../../lib/parse-arg-list";

export function buildProcessConfig(v: CreateConfigValues): Record<string, unknown> {
  const ac: Record<string, unknown> = {};
  if (v.cwd) ac.cwd = v.cwd;
  ac.timeoutSec = 0;
  ac.graceSec = 15;
  if (v.command) ac.command = v.command;
  if (v.args) ac.args = parseArgList(v.args);
  return ac;
}
