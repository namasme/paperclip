/**
 * String-array adapter config parsing (extraArgs, args).
 *
 * The canonical implementation lives in `@paperclipai/adapter-utils`
 * (parse-arg-list.ts) so that the UI form and every adapter create-flow
 * builder (packages/adapters/<adapter>/src/ui/build-config.ts) share one parser —
 * what the DraftArgListInput preview shows is exactly what gets stored on
 * every create path, not just the ones rendered inside ui/src.
 *
 * See the package implementation for the documented entry-style precedence
 * (JSON string array verbatim → one per line → legacy comma → whitespace).
 */
export { parseArgList, formatArgList } from "@paperclipai/adapter-utils";
