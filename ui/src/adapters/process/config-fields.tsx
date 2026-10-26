import { configFieldsForSection } from "../config-sections";
import type { AdapterConfigFieldsProps } from "../types";
import {
  Field,
  DraftInput,
  DraftArgListInput,
  help,
} from "../../components/agent-config-primitives";
import { parseArgList, formatArgList } from "../../lib/parse-arg-list";

const inputClass =
  "w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40";

export function ProcessConfigFields({
  section,
  isCreate,
  values,
  set,
  config,
  eff,
  mark,
}: AdapterConfigFieldsProps) {
  return configFieldsForSection(section, (
    <>
      <Field configSection="advanced" label="Command" hint={help.command}>
        <DraftInput
          value={
            isCreate
              ? values!.command
              : eff("adapterConfig", "command", String(config.command ?? ""))
          }
          onCommit={(v) =>
            isCreate
              ? set!({ command: v })
              : mark("adapterConfig", "command", v || undefined)
          }
          immediate
          className={inputClass}
          placeholder="e.g. node, python"
        />
      </Field>
      <Field configSection="advanced" label="Args" hint={help.args}>
        <DraftArgListInput
          value={
            isCreate
              ? values!.args
              : eff("adapterConfig", "args", formatArgList(config.args))
          }
          onCommit={(v) =>
            isCreate
              ? set!({ args: v })
              : mark(
                  "adapterConfig",
                  "args",
                  v ? parseArgList(v) : undefined,
                )
          }
          /*
           * Immediate commit only in create mode. In edit mode the commit
           * re-seeds the textarea from the parsed+reformatted overlay value
           * (mark → eff → formatArgList), which would clobber the draft on
           * every keystroke and eat newlines / in-progress JSON mid-entry.
           * Blur-commit (edit) keeps the draft authoritative until the operator
           * leaves the field; the chips preview stays live via the local draft.
           */
          immediate={isCreate}
          testId="process-args-input"
          placeholder={'e.g. script.js, --flag — or ["--tools", "read,bash"], or one per line'}
        />
      </Field>
    </>
  ));
}
