// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftArgListInput } from "./agent-config-primitives";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function act(callback: () => void) {
  flushSync(callback);
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

const roots: Root[] = [];

function renderInput(props: { value: string; onCommit: (v: string) => void; immediate?: boolean }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<DraftArgListInput {...props} />);
  });
  return container;
}

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.innerHTML = "";
});

function previewItems(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll('[data-testid="arg-list-item"]'),
  ).map((item) => item.textContent ?? "");
}

describe("DraftArgListInput", () => {
  it("previews a JSON string array as separate items without splitting commas", () => {
    const container = renderInput({ value: "", onCommit: vi.fn() });
    const textarea = container.querySelector("textarea")!;
    act(() => setTextareaValue(textarea, '["--tools", "read,bash,edit,write"]'));
    expect(previewItems(container)).toEqual(["--tools", "read,bash,edit,write"]);
  });

  it("previews one-per-line entry, preserving commas inside lines", () => {
    const container = renderInput({ value: "", onCommit: vi.fn() });
    const textarea = container.querySelector("textarea")!;
    act(() => setTextareaValue(textarea, "--tools\nread,bash,edit\n\n--verbose\n"));
    expect(previewItems(container)).toEqual(["--tools", "read,bash,edit", "--verbose"]);
  });

  it("previews legacy comma-separated entry", () => {
    const container = renderInput({ value: "", onCommit: vi.fn() });
    const textarea = container.querySelector("textarea")!;
    act(() => setTextareaValue(textarea, "--verbose, --foo=bar"));
    expect(previewItems(container)).toEqual(["--verbose", "--foo=bar"]);
  });

  it("previews legacy whitespace-separated entry", () => {
    const container = renderInput({ value: "", onCommit: vi.fn() });
    const textarea = container.querySelector("textarea")!;
    act(() => setTextareaValue(textarea, "--verbose --search"));
    expect(previewItems(container)).toEqual(["--verbose", "--search"]);
  });

  it("shows no preview items for an empty draft", () => {
    const container = renderInput({ value: "", onCommit: vi.fn() });
    expect(container.querySelector('[data-testid="arg-list-preview"]')).toBeNull();
  });

  it("previews the seeded stored value, including comma-containing items", () => {
    const container = renderInput({
      value: '["--tools", "read,bash,edit"]',
      onCommit: vi.fn(),
    });
    expect(previewItems(container)).toEqual(["--tools", "read,bash,edit"]);
  });

  it("coerces a seeded array value to editable text and previews its items", () => {
    // eff() passes the raw stored array straight through as the field value.
    const container = renderInput({
      value: ["--tools", "read,bash,edit"] as unknown as string,
      onCommit: vi.fn(),
    });
    const textarea = container.querySelector("textarea")!;
    expect(textarea.value).toBe('["--tools","read,bash,edit"]');
    expect(previewItems(container)).toEqual(["--tools", "read,bash,edit"]);
  });

  it("commits the raw draft text on blur so callers apply their own parsing", () => {
    const onCommit = vi.fn();
    const container = renderInput({ value: "", onCommit });
    const textarea = container.querySelector("textarea")!;
    act(() => setTextareaValue(textarea, '["--tools", "read,bash,edit"]'));
    act(() => {
      // React's onBlur listens to the bubbling focusout event.
      textarea.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(onCommit).toHaveBeenCalledWith('["--tools", "read,bash,edit"]');
  });

  it("commits on every keystroke when immediate is set", () => {
    const onCommit = vi.fn();
    const container = renderInput({ value: "", onCommit, immediate: true });
    const textarea = container.querySelector("textarea")!;
    act(() => setTextareaValue(textarea, "--verbose"));
    act(() => setTextareaValue(textarea, "--verbose --search"));
    expect(onCommit).toHaveBeenLastCalledWith("--verbose --search");
    expect(previewItems(container)).toEqual(["--verbose", "--search"]);
  });
});
