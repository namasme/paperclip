import {
  createDocumentAnchorSelector,
  normalizeAnchorText,
  projectMarkdownToText,
  resolveProjectionRange,
  type DocumentAnnotationAnchorSelector,
  type DocumentAnnotationDomRangeSelector,
  type DocumentTextProjection,
  type DocumentTextRange,
} from "@paperclipai/shared";

/** Class on the rendered markdown root (MarkdownBody) — the anchoring root for DOM range selectors. */
const MARKDOWN_ROOT_CLASS = "paperclip-markdown";

/** Normalized context captured around an anchored fragment (≤48 chars per side). */
export interface AnchorContext {
  /** Normalized text immediately before the anchored occurrence. */
  prefix: string;
  /** Normalized text immediately after the anchored occurrence. */
  suffix: string;
}

/** Context window (chars) used for occurrence disambiguation — mirrors the server's DEFAULT_CONTEXT_LENGTH. */
const ANCHOR_CONTEXT_LENGTH = 48;

export interface ContainerTextOffset {
  /** Byte offset of the selection start within the flattened container text. */
  startOffset: number;
  /** Byte offset of the selection end within the flattened container text. */
  endOffset: number;
  /** Raw flattened text content of the container. */
  containerText: string;
  /** Raw text inside the selection. */
  selectedText: string;
}

export function getContainerTextOffset(
  container: HTMLElement,
  range: Range,
): ContainerTextOffset | null {
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  const preRange = document.createRange();
  preRange.selectNodeContents(container);
  preRange.setEnd(range.startContainer, range.startOffset);
  const startOffset = preRange.toString().length;
  preRange.setEnd(range.endContainer, range.endOffset);
  const endOffset = preRange.toString().length;
  if (endOffset <= startOffset) return null;
  return {
    startOffset,
    endOffset,
    containerText: container.textContent ?? "",
    selectedText: range.toString(),
  };
}

export interface SelectionAnchorResult {
  selector: DocumentAnnotationAnchorSelector;
  range: DocumentTextRange;
  projection: DocumentTextProjection;
}

export function buildAnchorFromContainerSelection(input: {
  markdown: string;
  containerOffset: ContainerTextOffset;
}): SelectionAnchorResult | null {
  const projection = projectMarkdownToText(input.markdown);
  const needle = normalizeAnchorText(input.containerOffset.selectedText);
  if (!needle) return null;

  const occurrences = findAllOccurrences(projection.text, needle);
  if (occurrences.length === 0) return null;

  const renderedTextLength = Math.max(1, normalizeAnchorText(input.containerOffset.containerText).length);
  const renderedRatio = input.containerOffset.startOffset / renderedTextLength;
  const projectionLength = Math.max(1, projection.text.length);
  const expectedNormalized = Math.round(renderedRatio * projectionLength);

  // Chrome text rendered inside the annotation container (popover quote echo,
  // composer buttons, "Copy" labels, …) skews any global length-ratio mapping,
  // so disambiguate repeated fragments by their local context first and fall
  // back to the ratio-derived position as a proximity tiebreak (STU-80).
  const selectionContext = extractSelectionContext(input.containerOffset);
  const best = pickOccurrenceByContext({
    haystack: projection.text,
    needleLength: needle.length,
    occurrences,
    context: selectionContext,
    expectedOffset: expectedNormalized,
  });
  if (best == null || best < 0) return null;

  const normalizedStart = best;
  const normalizedEnd = best + needle.length;
  const range = resolveProjectionRange(projection, normalizedStart, normalizedEnd);
  if (!range) return null;
  if (normalizeAnchorText(range.text) !== needle) return null;

  const selector = createDocumentAnchorSelector(projection, range);
  return { selector, range, projection };
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const out: number[] = [];
  let cursor = haystack.indexOf(needle);
  while (cursor !== -1) {
    out.push(cursor);
    cursor = haystack.indexOf(needle, cursor + 1);
  }
  return out;
}

function pickClosestOccurrence(occurrences: number[], expected: number): number | null {
  if (occurrences.length === 0) return null;
  if (occurrences.length === 1) return occurrences[0] ?? null;
  let best = occurrences[0] ?? 0;
  let bestDistance = Math.abs(best - expected);
  for (const candidate of occurrences) {
    const distance = Math.abs(candidate - expected);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** Normalized context windows around the selection, from the raw container text. */
function extractSelectionContext(containerOffset: ContainerTextOffset): AnchorContext {
  const rawBefore = containerOffset.containerText.slice(0, containerOffset.startOffset);
  const rawAfter = containerOffset.containerText.slice(containerOffset.endOffset);
  return {
    prefix: normalizeAnchorText(rawBefore).slice(-ANCHOR_CONTEXT_LENGTH),
    suffix: normalizeAnchorText(rawAfter).slice(0, ANCHOR_CONTEXT_LENGTH),
  };
}

/**
 * Longest head-overlap of `actual` against `expected` (0–1), 0.5 when expected is empty.
 * Mirrors the server's `prefixOverlapScore` (packages/shared/src/document-anchors.ts).
 */
function prefixOverlapScore(expectedPrefix: string, actualPrefix: string): number {
  const expected = normalizeAnchorText(expectedPrefix);
  const actual = normalizeAnchorText(actualPrefix);
  if (!expected) return 0.5;
  for (let size = Math.min(expected.length, actual.length); size > 0; size -= 1) {
    if (expected.slice(0, size) === actual.slice(0, size)) return size / expected.length;
  }
  return 0;
}

/**
 * Longest tail-overlap of `actual` against `expected` (0–1), 0.5 when expected is empty.
 * Mirrors the server's `suffixOverlapScore` (packages/shared/src/document-anchors.ts).
 */
function suffixOverlapScore(expectedPrefix: string, actualPrefix: string): number {
  const expected = normalizeAnchorText(expectedPrefix);
  const actual = normalizeAnchorText(actualPrefix);
  if (!expected) return 0.5;
  for (let size = Math.min(expected.length, actual.length); size > 0; size -= 1) {
    if (expected.slice(-size) === actual.slice(-size)) return size / expected.length;
  }
  return 0;
}

/**
 * Pick the occurrence of a repeated fragment whose local context matches best.
 * Mirrors the server's `scoreCandidate` (packages/shared/src/document-anchors.ts):
 * prefix/suffix context carry 0.35 each and the position proximity (when known)
 * carries 0.30, so clean context always beats a ratio-skewed position guess.
 */
function pickOccurrenceByContext(input: {
  haystack: string;
  needleLength: number;
  occurrences: number[];
  context: AnchorContext;
  expectedOffset?: number | null;
}): number | null {
  const { haystack, occurrences, context } = input;
  if (occurrences.length === 0) return null;
  if (occurrences.length === 1) return occurrences[0] ?? null;
  const expected = typeof input.expectedOffset === "number" && Number.isFinite(input.expectedOffset) && input.expectedOffset >= 0
    ? input.expectedOffset
    : null;
  let best = occurrences[0] ?? -1;
  let bestScore = -Infinity;
  for (const occurrence of occurrences) {
    const before = haystack.slice(Math.max(0, occurrence - ANCHOR_CONTEXT_LENGTH), occurrence);
    const after = haystack.slice(
      occurrence + input.needleLength,
      occurrence + input.needleLength + ANCHOR_CONTEXT_LENGTH,
    );
    const prefixScore = suffixOverlapScore(context.prefix, before);
    const suffixScore = prefixOverlapScore(context.suffix, after);
    const proximity = expected != null ? 1 / (1 + Math.abs(occurrence - expected) / 200) : 0.5;
    const score = prefixScore * 0.35 + suffixScore * 0.35 + proximity * 0.3;
    if (score > bestScore) {
      bestScore = score;
      best = occurrence;
    }
  }
  return best;
}

export interface RangesForNormalizedSpanInput {
  container: HTMLElement;
  selectedText: string;
  /**
   * Start of the anchored occurrence in the markdown projection's normalized
   * text (the thread's stored selector position). When the fragment appears
   * multiple times in the rendered document, this decides *which* occurrence
   * the highlight covers — without it we degenerate to the first match,
   * which strands every comment on a repeated fragment onto its first
   * occurrence (STU-80).
   */
  expectedNormalizedStart?: number | null;
  /** Total length of the markdown projection's normalized text (`projection.text.length`). */
  projectionTextLength?: number | null;
  /**
   * Stored context around the anchored occurrence (thread `prefixText`/
   * `suffixText`, or the pending anchor's quote). When the fragment appears
   * multiple times in the rendered container, context matching decides which
   * occurrence the highlight covers — global length ratios get skewed by any
   * chrome text rendered inside the container (popover echo, composer
   * buttons, "Copy" labels, …) and mis-anchor single-character fragments
   * (STU-80 follow-up).
   */
  anchorContext?: AnchorContext | null;
  /**
   * Exact DOM range selector captured at creation time (W3C Web Annotation
   * RangeSelector pattern). When present and resolvable against the current
   * DOM, it yields the highlighted range directly — no text search, no
   * guessing, immune to any chrome text inside the container. Falls back to
   * context/quote matching when the DOM shape changed (STU-80).
   */
  domRange?: DocumentAnnotationDomRangeSelector | null;
}

/**
 * Capture the exact DOM anchoring of a live selection: child-index paths
 * from the rendered `.paperclip-markdown` root to the selection's start and
 * end text nodes, plus the offsets within them. Returns null when the
 * selection does not live inside a rendered markdown root (unsupported
 * surface — the caller just stores no range and falls back to selectors).
 */
export function buildDomRangeSelector(
  container: HTMLElement,
  range: Range,
): DocumentAnnotationDomRangeSelector | null {
  const root = markdownRootForSelection(container, range);
  if (!root) return null;
  const startPath = childPathToNode(root, range.startContainer);
  const endPath = childPathToNode(root, range.endContainer);
  if (!startPath || !endPath) return null;
  return {
    startPath,
    startOffset: range.startOffset,
    endPath,
    endOffset: range.endOffset,
  };
}

/**
 * Resolve a stored DOM range selector against the container's rendered
 * markdown and return the exact `Range` — but only when it still points at
 * the expected text (validated, so a stale path can never silently highlight
 * the wrong node). Null when the path no longer applies.
 */
export function resolveDomRangeSelector(
  container: HTMLElement,
  domRange: DocumentAnnotationDomRangeSelector,
  expectedText: string,
): Range | null {
  const roots = markdownRootsIn(container);
  for (const root of roots) {
    const startNode = resolveChildPath(root, domRange.startPath);
    const endNode = resolveChildPath(root, domRange.endPath);
    if (!startNode || !endNode) continue;
    if (startNode.nodeType !== Node.TEXT_NODE || endNode.nodeType !== Node.TEXT_NODE) continue;
    const startText = (startNode as Text).data;
    const endText = (endNode as Text).data;
    if (
      domRange.startOffset < 0
      || domRange.endOffset < 0
      || domRange.startOffset > startText.length
      || domRange.endOffset > endText.length
    ) continue;
    const range = document.createRange();
    try {
      range.setStart(startNode, domRange.startOffset);
      range.setEnd(endNode, domRange.endOffset);
    } catch {
      continue;
    }
    if (normalizeAnchorText(range.toString()) !== normalizeAnchorText(expectedText)) continue;
    return range;
  }
  return null;
}

function markdownRootForSelection(container: HTMLElement, range: Range): HTMLElement | null {
  const startElement = range.startContainer.nodeType === Node.TEXT_NODE
    ? range.startContainer.parentElement
    : (range.startContainer as Element);
  const root = startElement?.closest(`.${MARKDOWN_ROOT_CLASS}`) ?? null;
  return root instanceof HTMLElement && container.contains(root) ? root : null;
}

function markdownRootsIn(container: HTMLElement): HTMLElement[] {
  const roots: HTMLElement[] = [];
  if (container.classList.contains(MARKDOWN_ROOT_CLASS)) roots.push(container);
  for (const element of Array.from(container.querySelectorAll(`.${MARKDOWN_ROOT_CLASS}`))) {
    if (element instanceof HTMLElement) roots.push(element);
  }
  return roots;
}

function childPathToNode(root: Node, target: Node): number[] | null {
  const path: number[] = [];
  let current: Node | null = target;
  while (current && current !== root) {
    const parent: Node | null = current.parentNode;
    if (!parent) return null;
    let index = -1;
    for (let i = 0; i < parent.childNodes.length; i += 1) {
      if (parent.childNodes[i] === current) {
        index = i;
        break;
      }
    }
    if (index < 0) return null;
    path.unshift(index);
    current = parent;
  }
  return current === root ? path : null;
}

function resolveChildPath(root: Node, path: number[]): Node | null {
  let current: Node = root;
  for (const index of path) {
    if (index < 0 || index >= current.childNodes.length) return null;
    current = current.childNodes[index]!;
  }
  return current;
}

/**
 * Walk text nodes inside `container` and return a list of `Range`s that cover the
 * normalized-text span `[normalizedStart, normalizedEnd)`. Each Range can be
 * rectangle-projected to draw a highlight overlay.
 */
export function rangesForNormalizedSpan(input: RangesForNormalizedSpanInput): Range[] {
  // Exact path first (STU-80): a stored DOM range selector that still resolves
  // against the current tree yields the exact range — no occurrence search at
  // all. Anything else (missing selector, changed DOM shape, stale path) falls
  // through to the context/position/quote resolution below.
  if (input.domRange) {
    const exact = resolveDomRangeSelector(input.container, input.domRange, input.selectedText);
    if (exact) return [exact];
  }
  const normalizedNeedle = normalizeAnchorText(input.selectedText);
  if (!normalizedNeedle) return [];
  const containerText = input.container.textContent ?? "";
  const normalizedContainerText = normalizeAnchorText(containerText);
  const occurrences = findAllOccurrences(normalizedContainerText, normalizedNeedle);
  if (occurrences.length === 0) return [];
  let containerOccurrenceIndex = occurrences[0] ?? -1;
  const hasPositionHint =
    typeof input.expectedNormalizedStart === "number"
    && Number.isFinite(input.expectedNormalizedStart)
    && input.expectedNormalizedStart >= 0
    && typeof input.projectionTextLength === "number"
    && input.projectionTextLength > 0;
  if (input.anchorContext && occurrences.length > 1) {
    // Context first, position proximity as tiebreak — see buildAnchorFromContainerSelection.
    const expectedContainerOffset = hasPositionHint
      ? Math.round((input.expectedNormalizedStart! / input.projectionTextLength!) * normalizedContainerText.length)
      : null;
    const best = pickOccurrenceByContext({
      haystack: normalizedContainerText,
      needleLength: normalizedNeedle.length,
      occurrences,
      context: input.anchorContext,
      expectedOffset: expectedContainerOffset,
    });
    if (best != null && best >= 0) containerOccurrenceIndex = best;
  } else if (
    occurrences.length > 1
    && hasPositionHint
  ) {
    // Mirror of the creation-time heuristic in `buildAnchorFromContainerSelection`:
    // map the projection-relative offset into the rendered container text via
    // ratio, then pick the occurrence closest to it.
    const expected = Math.round(
      (input.expectedNormalizedStart! / input.projectionTextLength!) * normalizedContainerText.length,
    );
    const closest = pickClosestOccurrence(occurrences, expected);
    if (closest != null) containerOccurrenceIndex = closest;
  }

  // Convert from normalized container offset back to raw container offset
  // by walking the raw text and matching whitespace squashing.
  const rawIndex = mapNormalizedOffsetToRaw(containerText, containerOccurrenceIndex);
  if (rawIndex < 0) return [];

  const rawNeedleLength = matchRawLengthForNormalized(
    containerText.slice(rawIndex),
    normalizedNeedle.length,
  );
  if (rawNeedleLength <= 0) return [];

  const rawStart = rawIndex;
  const rawEnd = rawIndex + rawNeedleLength;
  return buildRangesForRawSpan(input.container, rawStart, rawEnd);
}

function mapNormalizedOffsetToRaw(rawText: string, normalizedOffset: number): number {
  let normalizedCursor = 0;
  let lastWasWhitespace = true; // mimic trim() at start
  for (let index = 0; index < rawText.length; index += 1) {
    const char = rawText[index] ?? "";
    if (/\s/.test(char)) {
      if (!lastWasWhitespace) {
        if (normalizedCursor === normalizedOffset) return index;
        normalizedCursor += 1;
        lastWasWhitespace = true;
      }
      continue;
    }
    if (normalizedCursor === normalizedOffset) return index;
    normalizedCursor += 1;
    lastWasWhitespace = false;
  }
  return -1;
}

function matchRawLengthForNormalized(rawTail: string, normalizedLength: number): number {
  let normalizedCount = 0;
  let lastWasWhitespace = false;
  for (let index = 0; index < rawTail.length; index += 1) {
    const char = rawTail[index] ?? "";
    if (/\s/.test(char)) {
      if (!lastWasWhitespace) {
        normalizedCount += 1;
        if (normalizedCount >= normalizedLength) return index;
        lastWasWhitespace = true;
      }
    } else {
      normalizedCount += 1;
      lastWasWhitespace = false;
      if (normalizedCount >= normalizedLength) return index + 1;
    }
  }
  return rawTail.length;
}

function buildRangesForRawSpan(container: HTMLElement, rawStart: number, rawEnd: number): Range[] {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
  const ranges: Range[] = [];
  let cursor = 0;
  let node: Node | null = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    const length = textNode.data.length;
    const nodeStart = cursor;
    const nodeEnd = cursor + length;
    if (nodeEnd > rawStart && nodeStart < rawEnd) {
      const startWithin = Math.max(0, rawStart - nodeStart);
      const endWithin = Math.min(length, rawEnd - nodeStart);
      if (endWithin > startWithin) {
        const range = document.createRange();
        range.setStart(textNode, startWithin);
        range.setEnd(textNode, endWithin);
        ranges.push(range);
      }
    }
    cursor = nodeEnd;
    if (cursor >= rawEnd) break;
    node = walker.nextNode();
  }
  return ranges;
}
