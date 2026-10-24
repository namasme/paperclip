import { describe, expect, it } from "vitest";
import { formatArgList, parseArgList } from "./parse-arg-list";

describe("parseArgList", () => {
  it("returns an empty array for empty or whitespace-only input", () => {
    expect(parseArgList("")).toEqual([]);
    expect(parseArgList("   ")).toEqual([]);
    expect(parseArgList("\n\t  \n")).toEqual([]);
  });

  it("passes a JSON string array through verbatim, including comma-containing items", () => {
    expect(parseArgList('["--tools", "read,bash,edit,write,grep,find,ls,subagent"]')).toEqual([
      "--tools",
      "read,bash,edit,write,grep,find,ls,subagent",
    ]);
  });

  it("keeps spaces inside JSON array items verbatim", () => {
    expect(parseArgList('["--msg", "hello world"]')).toEqual(["--msg", "hello world"]);
  });

  it("accepts whitespace around the JSON array", () => {
    expect(parseArgList('  ["--tools", "read,bash"]  \n')).toEqual(["--tools", "read,bash"]);
  });

  it("falls back to text parsing when the value starts with [ but is not a JSON string array", () => {
    // Invalid JSON.
    expect(parseArgList("[--tools read")).toEqual(["[--tools", "read"]);
    // Valid JSON but not an array of strings.
    expect(parseArgList("[1, 2]")).toEqual(["[1", "2]"]);
    expect(parseArgList('["--tools", 3]')).toEqual(["[\"--tools\"", "3]"]);
  });

  it("parses one item per line, preserving commas inside items", () => {
    expect(parseArgList("--tools\nread,bash,edit\n\n  --verbose  \n")).toEqual([
      "--tools",
      "read,bash,edit",
      "--verbose",
    ]);
  });

  it("keeps legacy comma-separated parsing for values containing commas", () => {
    expect(parseArgList(" --verbose , --foo=bar ,,")).toEqual(["--verbose", "--foo=bar"]);
  });

  it("keeps legacy whitespace-separated parsing for comma-free values", () => {
    expect(parseArgList("--verbose --search")).toEqual(["--verbose", "--search"]);
    expect(parseArgList("script.js")).toEqual(["script.js"]);
  });

  it("prefers the JSON form over line form", () => {
    // Newlines inside the JSON array do not switch to line mode.
    expect(parseArgList('["a",\n"b"]')).toEqual(["a", "b"]);
  });

  it("prefers the line form over comma form", () => {
    expect(parseArgList("a b,c\nd,e")).toEqual(["a b,c", "d,e"]);
  });
});

describe("formatArgList", () => {
  it("joins plain items with commas", () => {
    expect(formatArgList(["--verbose", "--foo=bar"])).toBe("--verbose, --foo=bar");
  });

  it("round-trips comma-containing items as a JSON array so a re-save cannot mangle them", () => {
    const stored = ["--tools", "read,bash,edit"];
    const rendered = formatArgList(stored);
    expect(rendered).toBe(JSON.stringify(stored));
    expect(parseArgList(rendered)).toEqual(stored);
  });

  it("round-trips newline-containing items as a JSON array", () => {
    const stored = ["a\nb"];
    expect(parseArgList(formatArgList(stored))).toEqual(stored);
  });

  it("renders an empty array as an empty string and passes strings through", () => {
    expect(formatArgList([])).toBe("");
    expect(formatArgList("--verbose")).toBe("--verbose");
    expect(formatArgList(42)).toBe("");
    expect(formatArgList(null)).toBe("");
  });

  it("drops non-string entries when formatting", () => {
    expect(formatArgList(["--verbose", 3, null])).toBe("--verbose");
  });
});
