// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { computeRange, PRESET_KEYS, useDateRange, type UseDateRangeResult } from "./useDateRange";

function mountProbe() {
  const container = document.createElement("div");
  const root = createRoot(container);
  let latest: UseDateRangeResult | null = null;
  function Probe() {
    latest = useDateRange();
    return null;
  }
  flushSync(() => root.render(<Probe />));
  return {
    current: () => latest as UseDateRangeResult,
    unmount: () => flushSync(() => root.unmount()),
  };
}

describe("useDateRange", () => {
  it("defaults to the 24h preset and lists it leftmost", () => {
    const probe = mountProbe();
    expect(probe.current().preset).toBe("24h");
    expect(PRESET_KEYS[0]).toBe("24h");
    probe.unmount();
  });

  it("resolves the 24h preset to a rolling 24-hour window", () => {
    const before = Date.now();
    const { from, to } = computeRange("24h");
    const after = Date.now();
    const fromMs = new Date(from).getTime();
    const toMs = new Date(to).getTime();
    // `to` should be "now" and `from` should be ~24h earlier (allowing for
    // the wall-clock time that elapsed around the call).
    expect(toMs).toBeGreaterThanOrEqual(before);
    expect(toMs).toBeLessThanOrEqual(after);
    const windowMs = toMs - fromMs;
    expect(windowMs).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - (after - before) - 1000);
    expect(windowMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 1000);
  });

  it("switches to custom and gates readiness on both dates", () => {
    const probe = mountProbe();
    flushSync(() => probe.current().setPreset("custom"));
    const custom = probe.current();
    expect(custom.preset).toBe("custom");
    expect(custom.customReady).toBe(false);
    expect(custom.from).toBe("");
    expect(custom.to).toBe("");

    flushSync(() => {
      custom.setCustomFrom("2026-10-01");
      custom.setCustomTo("2026-10-02");
    });
    const ready = probe.current();
    expect(ready.customReady).toBe(true);
    // custom dates resolve to local-day boundaries (full day included)
    expect(ready.from).toBe(new Date("2026-10-01T00:00:00").toISOString());
    expect(ready.to).toBe(new Date("2026-10-02T23:59:59.999").toISOString());
    probe.unmount();
  });
});
