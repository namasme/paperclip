import { describe, expect, it } from "vitest";
import {
  createDocumentAnnotationThreadSchema,
  documentAnnotationAnchorSelectorSchema,
} from "./document-annotation.js";

const baseSelector = {
  quote: { exact: "a list", prefix: "with headings, ", suffix: ", and a code block:" },
  position: { normalizedStart: 240, normalizedEnd: 246, markdownStart: 220, markdownEnd: 226 },
};

describe("documentAnnotationAnchorSelectorSchema", () => {
  it("accepts legacy selectors without a DOM range (pre-STU-80 threads)", () => {
    const result = documentAnnotationAnchorSelectorSchema.safeParse(baseSelector);
    expect(result.success).toBe(true);
  });

  it("accepts selectors carrying an exact DOM range (STU-80 RangeSelector pattern)", () => {
    const result = documentAnnotationAnchorSelectorSchema.safeParse({
      ...baseSelector,
      range: {
        startPath: [3, 1, 0],
        startOffset: 41,
        endPath: [3, 1, 0],
        endOffset: 42,
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts an explicitly null range", () => {
    const result = documentAnnotationAnchorSelectorSchema.safeParse({ ...baseSelector, range: null });
    expect(result.success).toBe(true);
  });

  it("rejects malformed DOM ranges", () => {
    const bad = [
      { startPath: [], startOffset: 1, endPath: [0], endOffset: 2 }, // empty start path
      { startPath: [-1], startOffset: 1, endPath: [0], endOffset: 2 }, // negative index
      { startPath: [0.5], startOffset: 1, endPath: [0], endOffset: 2 }, // fractional index
      { startPath: [0], startOffset: -1, endPath: [0], endOffset: 2 }, // negative offset
      { startPath: [0], startOffset: 1, endPath: [0], endOffset: 0 }, // end before start, same node
    ];
    for (const range of bad) {
      const result = documentAnnotationAnchorSelectorSchema.safeParse({ ...baseSelector, range });
      expect(result.success).toBe(false);
    }
  });
});

describe("createDocumentAnnotationThreadSchema", () => {
  it("accepts a create payload whose selector carries the captured DOM range", () => {
    const result = createDocumentAnnotationThreadSchema.safeParse({
      baseRevisionId: "4a4b6c9e-0000-4000-8000-000000000001",
      baseRevisionNumber: 1,
      selector: {
        ...baseSelector,
        range: { startPath: [1, 0], startOffset: 6, endPath: [1, 0], endOffset: 10 },
      },
      body: "This occurrence, not the first match.",
    });
    expect(result.success).toBe(true);
  });

  it("still rejects unknown extra keys on the selector", () => {
    const result = createDocumentAnnotationThreadSchema.safeParse({
      baseRevisionId: "4a4b6c9e-0000-4000-8000-000000000001",
      baseRevisionNumber: 1,
      selector: { ...baseSelector, guesswork: true },
      body: "nope",
    });
    expect(result.success).toBe(false);
  });
});
