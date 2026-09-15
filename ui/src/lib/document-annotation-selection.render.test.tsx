// @vitest-environment jsdom
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { projectMarkdownToText } from "@paperclipai/shared";
import { ThemeProvider } from "@/context/ThemeContext";
import { MarkdownBody } from "@/components/MarkdownBody";
import {
  buildAnchorFromContainerSelection,
  buildDomRangeSelector,
  getContainerTextOffset,
  rangesForNormalizedSpan,
} from "./document-annotation-selection";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/STU/issues/STU-80", search: "", hash: "", state: null }),
}));

const mockIssuesApi = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: mockIssuesApi }));

/**
 * The artifact the board used to reproduce STU-80: headings, a link, bullet
 * lists, an escaped `\[STAGING]`, and a fenced code block (which renders a
 * "Copy" button label as DOM text inside the container).
 */
const ARTIFACT = `# STU-55 validation artifact

This is a markdown artifact created for [STA-7](http://127.0.0.1:3101/STA/issues/STA-7 "STU-55 validation") (STU-55 validation).

## Purpose

* Demonstrate creating an artifact with markdown content.
* Link to it as part of a message.

## Content

A short markdown document with headings, a list, and a code block:

\`\`\`
# Example

- item one
- item two

\`\`\`

## Status

Created by \\[STAGING] Test Ops on the staging instance.
`;

function makeContainer(): HTMLElement {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>
        <MarkdownBody>{ARTIFACT}</MarkdownBody>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  return host.firstElementChild as HTMLElement;
}

/** Select the single character at `charOffset` inside the first `phrase` occurrence. */
function selectInPhrase(container: HTMLElement, phrase: string, charOffset: number, charLen: number): Range {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
  let node = walker.nextNode();
  while (node) {
    const data = (node as Text).data;
    const index = data.indexOf(phrase);
    if (index !== -1) {
      const range = document.createRange();
      range.setStart(node, index + charOffset);
      range.setEnd(node, index + charOffset + charLen);
      return range;
    }
    node = walker.nextNode();
  }
  throw new Error(`phrase "${phrase}" not found in container`);
}

/**
 * Simulate DocumentAnnotationPopover rendered inside the annotation container
 * while the composer is open: a quote echo of the selected fragment plus button
 * labels, all of it DOM text inside the same container.
 */
function appendPopoverChrome(container: HTMLElement, quoteEcho: string): HTMLElement {
  const chrome = document.createElement("div");
  chrome.textContent = `${quoteEcho} Cancel Comment`;
  container.appendChild(chrome);
  return chrome;
}

// The board's exact follow-up report on STU-80: with the composer popover open,
// single-character comments mis-anchor onto a neighbouring occurrence
// ("a" in "a list" → highlighted "a" in "a code block"; "a" in "a code block"
// → highlighted "a" in "Example"; "a" in "markdown" still worked).
describe("single-character anchoring with the real MarkdownBody renderer (STU-80 follow-up)", () => {
  const CASES = [
    { phrase: "a list", charOffset: 0 },
    { phrase: "a code", charOffset: 0 },
    { phrase: "markdown", charOffset: 1 },
    { phrase: "Example", charOffset: 2 },
  ] as const;

  it.each(CASES)("anchors and highlights the 'a' in %s even with popover chrome open", ({ phrase, charOffset }) => {
    const container = makeContainer();
    const projection = projectMarkdownToText(ARTIFACT);

    // Where the fragment's character lives in the projection text.
    const phraseStart = projection.text.indexOf(phrase);
    expect(phraseStart).toBeGreaterThanOrEqual(0);
    const target = phraseStart + charOffset;

    // User selects the character.
    const range = selectInPhrase(container, phrase, charOffset, 1);
    const offset = getContainerTextOffset(container, range);
    expect(offset).not.toBeNull();

    // Creation stores the selected occurrence…
    const anchor = buildAnchorFromContainerSelection({ markdown: ARTIFACT, containerOffset: offset! });
    expect(anchor).not.toBeNull();
    expect(anchor!.selector.position.normalizedStart).toBe(target);

    // …and the composer popover opens (chrome text inside the container).
    const chrome = appendPopoverChrome(container, offset!.selectedText);

    // Render with the stored quote context (thread prefixText/suffixText):
    // must highlight the occurrence the user selected.
    const highlighted = rangesForNormalizedSpan({
      container,
      selectedText: "a",
      expectedNormalizedStart: anchor!.selector.position.normalizedStart,
      projectionTextLength: projection.text.length,
      anchorContext: {
        prefix: anchor!.selector.quote.prefix,
        suffix: anchor!.selector.quote.suffix,
      },
    });
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]!.toString()).toBe("a");
    const nodeText = highlighted[0]!.startContainer.textContent ?? "";
    const at = highlighted[0]!.startOffset;
    expect(nodeText.slice(Math.max(0, at - phrase.length), at + phrase.length)).toContain(phrase);

    chrome.remove();
    container.remove();
  });

  it("demonstrates the skew the context fix removes: position hint alone mis-anchors with chrome open", () => {
    const container = makeContainer();
    const projection = projectMarkdownToText(ARTIFACT);

    const phrase = "a list";
    const target = projection.text.indexOf(phrase);
    expect(target).toBeGreaterThanOrEqual(0);

    const range = selectInPhrase(container, phrase, 0, 1);
    const offset = getContainerTextOffset(container, range);
    const anchor = buildAnchorFromContainerSelection({ markdown: ARTIFACT, containerOffset: offset! });
    expect(anchor!.selector.position.normalizedStart).toBe(target);

    const chrome = appendPopoverChrome(container, "a");

    // Legacy path (position hint only): the popover chrome inflates the
    // container text, the ratio maps the stored position past the neighbouring
    // occurrence, and the highlight jumps — the reported bug.
    const legacy = rangesForNormalizedSpan({
      container,
      selectedText: "a",
      expectedNormalizedStart: anchor!.selector.position.normalizedStart,
      projectionTextLength: projection.text.length,
    });
    expect(legacy).toHaveLength(1);
    const legacyNode = legacy[0]!.startContainer.textContent ?? "";
    const legacyAt = legacy[0]!.startOffset;
    expect(legacyNode.slice(Math.max(0, legacyAt - phrase.length), legacyAt + phrase.length)).not.toContain(phrase);

    // With the stored context the highlight lands back on the selected fragment.
    const fixed = rangesForNormalizedSpan({
      container,
      selectedText: "a",
      expectedNormalizedStart: anchor!.selector.position.normalizedStart,
      projectionTextLength: projection.text.length,
      anchorContext: { prefix: anchor!.selector.quote.prefix, suffix: anchor!.selector.quote.suffix },
    });
    const fixedNode = fixed[0]!.startContainer.textContent ?? "";
    const fixedAt = fixed[0]!.startOffset;
    expect(fixedNode.slice(Math.max(0, fixedAt - phrase.length), fixedAt + phrase.length)).toContain(phrase);

    chrome.remove();
    container.remove();
  });

  // STU-80 (board follow-up): the exact answer to "reliably injecting the exact
  // values for the range of the selection, without having to guess" — the W3C
  // Web Annotation RangeSelector pattern. The live selection's DOM location is
  // captured at creation (child-index paths + offsets from the rendered
  // `.paperclip-markdown` root) and resolves to the *identical* text node and
  // offsets at render time. No text search, no occurrence scoring, and chrome
  // text inside the container is irrelevant to the outcome.
  it.each(CASES)("resolves the 'a' in %s to the exact captured DOM range — zero guessing", ({ phrase, charOffset }) => {
    const container = makeContainer();

    // User selects the character (the live DOM Range the browser produced).
    const selection = selectInPhrase(container, phrase, charOffset, 1);
    const offset = getContainerTextOffset(container, selection);
    expect(offset).not.toBeNull();
    const anchor = buildAnchorFromContainerSelection({ markdown: ARTIFACT, containerOffset: offset! });
    expect(anchor).not.toBeNull();

    // What the annotation layer now captures and persists (selector.range):
    const domRange = buildDomRangeSelector(container, selection);
    expect(domRange).not.toBeNull();

    // The composer popover opens — chrome text inside the container, even a
    // quote echo of the very same character.
    const chrome = appendPopoverChrome(container, offset!.selectedText);

    // Render resolves the exact range — the very node and offset the user
    // selected, not a content match.
    const ranges = rangesForNormalizedSpan({
      container,
      selectedText: "a",
      domRange,
    });
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.startContainer).toBe(selection.startContainer);
    expect(ranges[0]!.startOffset).toBe(selection.startOffset);
    expect(ranges[0]!.endContainer).toBe(selection.endContainer);
    expect(ranges[0]!.endOffset).toBe(selection.endOffset);
    expect(ranges[0]!.toString()).toBe("a");

    // A stale range (document body changed shape) must never silently win —
    // resolution validates and falls back to the selector-based path, which
    // still lands on the right occurrence.
    const stale = { ...domRange!, startPath: [999, 999] };
    const fallback = rangesForNormalizedSpan({
      container,
      selectedText: "a",
      expectedNormalizedStart: anchor!.selector.position.normalizedStart,
      projectionTextLength: projectMarkdownToText(ARTIFACT).text.length,
      anchorContext: {
        prefix: anchor!.selector.quote.prefix,
        suffix: anchor!.selector.quote.suffix,
      },
      domRange: stale,
    });
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.toString()).toBe("a");
    const fallbackNode = fallback[0]!.startContainer.textContent ?? "";
    const fallbackAt = fallback[0]!.startOffset;
    expect(fallbackNode.slice(Math.max(0, fallbackAt - phrase.length), fallbackAt + phrase.length)).toContain(phrase);

    chrome.remove();
    container.remove();
  });
});
