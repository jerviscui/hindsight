import { expect, it } from "vitest";
import { injectionNotice } from "./injection-display";

it("does not reveal memory without opt-in or announce an empty injection", () => {
  for (const mode of [undefined, "off"] as const) {
    expect(injectionNotice(mode, "private", "Smart Recall", "ready")).toBe("ready");
  }
  expect(injectionNotice("summary", "", "Coding Agent")).toBeUndefined();
  expect(injectionNotice("full", undefined, "Coding Agent", "ready")).toBe("ready");
});

it("appends only the source and size unless full text was requested", () => {
  const summary = injectionNotice("summary", "private", "Smart Recall", "ready");
  expect(summary).toBe("ready\nSmart Recall: injected 7 chars");
  expect(injectionNotice("full", "private", "Coding Agent", "ready")).toBe("ready\nprivate");
});
