/**
 * Smart parser for string-array adapter config values (extraArgs, args).
 *
 * The legacy UI parsed these fields with a plain `split(",")` (or
 * `split(/\s+/)`), which made any argv element that itself contains a comma
 * (e.g. pi's `--tools` list value `read,bash,edit,write`) impossible to enter
 * through the agent settings form.
 *
 * Entry styles, in priority order:
 *
 * 1. Empty / whitespace-only → `[]`.
 * 2. JSON string array: if the trimmed value starts with `[` and JSON-parses
 *    to an array whose entries are all strings, it is used VERBATIM — items
 *    may contain commas, spaces, or anything else.
 * 3. One item per line: if the value contains a newline, each non-empty
 *    trimmed line is one item; commas inside a line are preserved.
 * 4. Legacy comma-separated (value contains a comma): back-compat with the
 *    old `parseCommaArgs` split.
 * 5. Legacy whitespace-separated (no commas at all): back-compat with the
 *    create-flow `split(/\s+/)` behavior in buildSchemaAdapterConfig.
 *
 * This is the single canonical implementation: the UI form preview
 * (DraftArgListInput) renders this exact function on the live draft, and
 * every adapter create-flow builder (packages/adapters/<adapter>/src/ui/build-config.ts)
 * parses string-array fields through it, so what the operator sees as chips is
 * exactly what gets stored.
 */
export function parseArgList(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.every((item) => typeof item === "string")
      ) {
        return parsed;
      }
    } catch {
      // Not a valid JSON string array → fall through to the text modes.
    }
  }

  if (trimmed.includes("\n")) {
    return trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  if (trimmed.includes(",")) {
    return trimmed
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return trimmed.split(/\s+/).filter(Boolean);
}

/**
 * Render a stored string array back into the editable text form.
 *
 * Round-trip safety: when any stored item itself contains a comma or a
 * newline, the value is serialized as a JSON string array so that a
 * subsequent save cannot silently re-split it (the STU-124 extraArgs payload
 * `["--tools", "read,bash,edit"]` must survive a UI edit unchanged).
 * Plain items keep the historical comma-joined display.
 */
export function formatArgList(value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.filter(
      (item): item is string => typeof item === "string",
    );
    if (items.some((item) => item.includes(",") || item.includes("\n"))) {
      return JSON.stringify(items);
    }
    return items.join(", ");
  }
  return typeof value === "string" ? value : "";
}
