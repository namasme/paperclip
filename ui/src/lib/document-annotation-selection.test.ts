// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { projectMarkdownToText, verifyDocumentAnchorSelector } from "@paperclipai/shared";
import {
  buildAnchorFromContainerSelection,
  buildDomRangeSelector,
  getContainerTextOffset,
  rangesForNormalizedSpan,
  resolveDomRangeSelector,
} from "./document-annotation-selection";

const MARKDOWN = `# Plan

We **should** keep the current markdown stack for the first version.

- Highlight a text segment in a plan document.
- Anchor comments without mutating markdown.

## Acceptance

The annotation feature is ready when the basic flow works.`;

const RENDERED_HTML = `
<div>
  <h1>Plan</h1>
  <p>We should keep the current markdown stack for the first version.</p>
  <ul>
    <li>Highlight a text segment in a plan document.</li>
    <li>Anchor comments without mutating markdown.</li>
  </ul>
  <h2>Acceptance</h2>
  <p>The annotation feature is ready when the basic flow works.</p>
</div>
`;

function makeContainer(): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = RENDERED_HTML;
  document.body.appendChild(div);
  return div.firstElementChild as HTMLElement;
}

function selectText(container: HTMLElement, needle: string): Range {
  return selectNthText(container, needle, 1);
}

function selectNthText(container: HTMLElement, needle: string, occurrence: number): Range {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
  let node = walker.nextNode();
  let seen = 0;
  while (node) {
    const data = (node as Text).data;
    let index = data.indexOf(needle);
    while (index !== -1) {
      seen += 1;
      if (seen === occurrence) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + needle.length);
        return range;
      }
      index = data.indexOf(needle, index + 1);
    }
    node = walker.nextNode();
  }
  throw new Error(`Could not find occurrence ${occurrence} of "${needle}" in container`);
}

describe("buildAnchorFromContainerSelection", () => {
  it("produces a selector that verifies against the same markdown", () => {
    const container = makeContainer();
    const range = selectText(container, "current markdown stack");
    const offset = getContainerTextOffset(container, range);
    expect(offset).not.toBeNull();
    const anchor = buildAnchorFromContainerSelection({
      markdown: MARKDOWN,
      containerOffset: offset!,
    });
    expect(anchor).not.toBeNull();
    const verified = verifyDocumentAnchorSelector({
      markdown: MARKDOWN,
      selector: anchor!.selector,
    });
    expect(verified.ok).toBe(true);
    expect(verified.anchor?.selectedText).toBe("current markdown stack");
  });

  it("returns null for empty selections", () => {
    const container = makeContainer();
    const range = document.createRange();
    range.setStart(container, 0);
    range.setEnd(container, 0);
    const offset = getContainerTextOffset(container, range);
    expect(offset).toBeNull();
  });

  it("returns null when selection is outside container", () => {
    const container = makeContainer();
    const outside = document.createElement("div");
    outside.textContent = "outside";
    document.body.appendChild(outside);
    const range = document.createRange();
    range.selectNodeContents(outside);
    const offset = getContainerTextOffset(container, range);
    expect(offset).toBeNull();
  });
});

describe("rangesForNormalizedSpan", () => {
  it("walks DOM text nodes to find span ranges", () => {
    const container = makeContainer();
    const ranges = rangesForNormalizedSpan({
      container,
      selectedText: "Highlight a text segment",
    });
    expect(ranges.length).toBeGreaterThan(0);
    const merged = ranges.map((range) => range.toString()).join("");
    expect(merged.replace(/\s+/g, " ")).toContain("Highlight a text segment");
  });

  it("returns an empty array if selected text is missing", () => {
    const container = makeContainer();
    const ranges = rangesForNormalizedSpan({
      container,
      selectedText: "this string does not exist in the document",
    });
    expect(ranges).toEqual([]);
  });

  // STU-80: a comment on a repeated fragment must highlight the occurrence the
  // user actually selected (stored anchor position), not the first match.
  describe("repeated fragments (STU-80)", () => {
    const REPEATED_MARKDOWN = "alpha beta gamma delta beta omega beta close";

    function makeRepeatedContainer(): HTMLElement {
      const div = document.createElement("div");
      div.innerHTML = `<p>${REPEATED_MARKDOWN}</p>`;
      document.body.appendChild(div);
      return div.firstElementChild as HTMLElement;
    }

    function occurrenceStarts(haystack: string, needle: string): number[] {
      const starts: number[] = [];
      let cursor = haystack.indexOf(needle);
      while (cursor !== -1) {
        starts.push(cursor);
        cursor = haystack.indexOf(needle, cursor + 1);
      }
      return starts;
    }

    it("resolves the anchored occurrence when the position hint is provided", () => {
      const container = makeRepeatedContainer();
      const projection = projectMarkdownToText(REPEATED_MARKDOWN);
      const starts = occurrenceStarts(projection.text, "beta");
      expect(starts).toHaveLength(3);
      const second = starts[1]!;
      const third = starts[2]!;

      const hintSecond = rangesForNormalizedSpan({
        container,
        selectedText: "beta",
        expectedNormalizedStart: second,
        projectionTextLength: projection.text.length,
      });
      expect(hintSecond).toHaveLength(1);
      expect(hintSecond[0]!.startOffset).toBe(second);

      const hintThird = rangesForNormalizedSpan({
        container,
        selectedText: "beta",
        expectedNormalizedStart: third,
        projectionTextLength: projection.text.length,
      });
      expect(hintThird).toHaveLength(1);
      expect(hintThird[0]!.startOffset).toBe(third);
    });

    it("still resolves the first occurrence without a position hint (legacy callers)", () => {
      const container = makeRepeatedContainer();
      const first = REPEATED_MARKDOWN.indexOf("beta");
      const ranges = rangesForNormalizedSpan({
        container,
        selectedText: "beta",
      });
      expect(ranges).toHaveLength(1);
      expect(ranges[0]!.startOffset).toBe(first);
    });

    // Full user-flow round trip: actually SELECT the 2nd/3rd occurrence in the
    // rendered DOM, create the anchor, and prove both the stored selector and
    // the rendered highlight land on the occurrence that was selected —
    // exactly the reported bug (STU-80).
    // STU-80 follow-up: the real annotation container also renders chrome
    // text — the composer popover (quote echo + Cancel/Comment buttons), the
    // selection toolbar, code-block "Copy" labels, … — inside the same DOM.
    // Global length-ratio mapping gets skewed by that text and mis-anchors
    // single-character fragments onto a neighbouring occurrence. Context
    // matching must stay correct regardless of chrome text.
    describe("chrome text inside the container (STU-80 follow-up)", () => {
      function makeChromedContainer(): HTMLElement {
        const div = document.createElement("div");
        div.innerHTML = `<p>${REPEATED_MARKDOWN}</p>`;
        // Simulate DocumentAnnotationPopover rendered inside the container while
        // the composer is open: quote echo + button labels, all DOM text.
        const chrome = document.createElement("div");
        chrome.textContent = "a Cancel Comment Write a comment Reply Resolve Copy link";
        div.appendChild(chrome);
        document.body.appendChild(div);
        return div.firstElementChild as HTMLElement;
      }

      it("creation still stores the selected occurrence when chrome text inflates the container", () => {
        const container = makeChromedContainer();
        const projection = projectMarkdownToText(REPEATED_MARKDOWN);
        const starts = occurrenceStarts(projection.text, "beta");
        const target = starts[2]!;

        const range = selectNthText(container, "beta", 3);
        const offset = getContainerTextOffset(container, range);
        expect(offset).not.toBeNull();
        const anchor = buildAnchorFromContainerSelection({
          markdown: REPEATED_MARKDOWN,
          containerOffset: offset!,
        });
        expect(anchor).not.toBeNull();
        expect(anchor!.selector.position.normalizedStart).toBe(target);
      });

      it("render resolves the stored occurrence with anchorContext despite chrome text", () => {
        const container = makeChromedContainer();
        const projection = projectMarkdownToText(REPEATED_MARKDOWN);
        const starts = occurrenceStarts(projection.text, "beta");
        const target = starts[1]!;
        const context = {
          prefix: projection.text.slice(Math.max(0, target - 48), target),
          suffix: projection.text.slice(target + 4, target + 4 + 48),
        };

        const ranges = rangesForNormalizedSpan({
          container,
          selectedText: "beta",
          expectedNormalizedStart: target,
          projectionTextLength: projection.text.length,
          anchorContext: context,
        });
        expect(ranges).toHaveLength(1);
        expect(ranges[0]!.startOffset).toBe(target);
        expect(ranges[0]!.toString()).toBe("beta");
      });

      it("anchorContext disambiguates even without a position hint", () => {
        const container = makeRepeatedContainer();
        const projection = projectMarkdownToText(REPEATED_MARKDOWN);
        const starts = occurrenceStarts(projection.text, "beta");
        const target = starts[2]!;
        const context = {
          prefix: projection.text.slice(Math.max(0, target - 48), target),
          suffix: projection.text.slice(target + 4, target + 4 + 48),
        };

        const ranges = rangesForNormalizedSpan({
          container,
          selectedText: "beta",
          anchorContext: context,
        });
        expect(ranges).toHaveLength(1);
        expect(ranges[0]!.startOffset).toBe(target);
      });

      it("empty anchorContext degrades to the position-hint behavior", () => {
        const container = makeRepeatedContainer();
        const projection = projectMarkdownToText(REPEATED_MARKDOWN);
        const starts = occurrenceStarts(projection.text, "beta");
        const target = starts[1]!;

        const ranges = rangesForNormalizedSpan({
          container,
          selectedText: "beta",
          expectedNormalizedStart: target,
          projectionTextLength: projection.text.length,
          anchorContext: { prefix: "", suffix: "" },
        });
        expect(ranges).toHaveLength(1);
        expect(ranges[0]!.startOffset).toBe(target);
      });
    });

    it.each([[2], [3]])("creation → stored position → highlight all resolve occurrence %i of a repeated fragment", (occurrence) => {
      const container = makeRepeatedContainer();
      const projection = projectMarkdownToText(REPEATED_MARKDOWN);
      const starts = occurrenceStarts(projection.text, "beta");
      const target = starts[occurrence - 1]!;

      const range = selectNthText(container, "beta", occurrence);
      const offset = getContainerTextOffset(container, range);
      expect(offset).not.toBeNull();
      const anchor = buildAnchorFromContainerSelection({
        markdown: REPEATED_MARKDOWN,
        containerOffset: offset!,
      });
      expect(anchor).not.toBeNull();
      // Creation must store the selected occurrence, not the first match:
      expect(anchor!.selector.position.normalizedStart).toBe(target);

      // And the render path must highlight that stored occurrence:
      const highlight = rangesForNormalizedSpan({
        container,
        selectedText: anchor!.selector.quote.exact,
        expectedNormalizedStart: anchor!.selector.position.normalizedStart,
        projectionTextLength: projection.text.length,
      });
      expect(highlight).toHaveLength(1);
      expect(highlight[0]!.startOffset).toBe(target);
      expect(highlight[0]!.endOffset).toBe(target + "beta".length);
      expect(highlight[0]!.toString()).toBe("beta");
    });
  });

  // STU-80 (board follow-up): exact DOM anchoring, the RangeSelector pattern
  // used by hypothes.is/W3C Web Annotations. The selection's DOM location is
  // captured at creation and resolved verbatim at render — no text search,
  // no occurrence scoring, immune to chrome text inside the container.
  describe("exact DOM range selectors (STU-80)", () => {
    it("round-trips a selection to the exact same text node and offsets, even with container chrome", () => {
      const div = document.createElement("div");
      div.innerHTML = `<div class="paperclip-markdown"><p>alpha beta gamma delta beta omega</p></div>`;
      // Chrome inside the container but outside the markdown root (popover).
      const chrome = document.createElement("div");
      chrome.textContent = "beta Cancel Comment";
      div.appendChild(chrome);
      document.body.appendChild(div);
      const container = div;
      const markdownRoot = container.firstElementChild as HTMLElement;

      const range = selectNthText(markdownRoot, "beta", 2);
      const domRange = buildDomRangeSelector(container, range);
      expect(domRange).not.toBeNull();

      const resolved = resolveDomRangeSelector(container, domRange!, "beta");
      expect(resolved).not.toBeNull();
      expect(resolved!.startContainer).toBe(range.startContainer);
      expect(resolved!.startOffset).toBe(range.startOffset);
      expect(resolved!.endContainer).toBe(range.endContainer);
      expect(resolved!.endOffset).toBe(range.endOffset);

      // And the highlight fast path uses it directly:
      const ranges = rangesForNormalizedSpan({
        container,
        selectedText: "beta",
        domRange,
      });
      expect(ranges).toHaveLength(1);
      expect(ranges[0]!.toString()).toBe("beta");
      expect(ranges[0]!.startContainer).toBe(range.startContainer);
      expect(ranges[0]!.startOffset).toBe(range.startOffset);
    });

    it("captures multi-node selections and resolves them exactly", () => {
      const div = document.createElement("div");
      // "ha bold be" spans text nodes around a <strong> boundary.
      div.innerHTML = `<div class="paperclip-markdown"><p>alpha <strong>bold</strong> beta gamma</p></div>`;
      document.body.appendChild(div);
      const container = div;
      const markdownRoot = container.firstElementChild as HTMLElement;

      const range = document.createRange();
      const walker = document.createTreeWalker(markdownRoot, NodeFilter.SHOW_TEXT, null);
      const firstText = walker.nextNode() as Text; // "alpha "
      const boldText = walker.nextNode() as Text; // "bold"
      const afterText = walker.nextNode() as Text; // " beta gamma"
      range.setStart(firstText, 3);
      range.setEnd(afterText, 3);
      expect(range.toString()).toBe("ha bold be");

      const domRange = buildDomRangeSelector(container, range);
      expect(domRange).not.toBeNull();
      const resolved = resolveDomRangeSelector(container, domRange!, "ha bold be");
      expect(resolved).not.toBeNull();
      expect(resolved!.startContainer).toBe(firstText);
      expect(resolved!.startOffset).toBe(3);
      expect(resolved!.endContainer).toBe(afterText);
      expect(resolved!.endOffset).toBe(3);
    });

    it("returns null for a stale path (changed DOM shape) so callers fall back", () => {
      const div = document.createElement("div");
      div.innerHTML = `<div class="paperclip-markdown"><p>alpha beta gamma</p></div>`;
      document.body.appendChild(div);
      const container = div;
      const markdownRoot = container.firstElementChild as HTMLElement;

      const range = selectText(markdownRoot, "beta");
      const domRange = buildDomRangeSelector(container, range);
      expect(domRange).not.toBeNull();

      // The document is edited — the paragraph is replaced, so the captured
      // path no longer resolves to the same text.
      markdownRoot.innerHTML = `<p>completely rewritten content</p>`;
      expect(resolveDomRangeSelector(container, domRange!, "beta")).toBeNull();

      // And the highlight path falls back to quote/context resolution:
      const ranges = rangesForNormalizedSpan({
        container,
        selectedText: "beta",
        domRange,
      });
      expect(ranges).toHaveLength(0);
    });

    it("returns null when the selection lives outside a rendered markdown root", () => {
      const div = document.createElement("div");
      div.innerHTML = `<div><p>no markdown root class here</p></div>`;
      document.body.appendChild(div);
      const range = document.createRange();
      const textNode = div.querySelector("p")!.firstChild!;
      range.selectNodeContents(textNode);
      expect(buildDomRangeSelector(div, range)).toBeNull();
    });
  });
});;
