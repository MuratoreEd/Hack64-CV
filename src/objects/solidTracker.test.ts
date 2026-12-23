import { describe, expect, it } from "vitest";
import { ABSENT_MS, SolidTracker } from "./solidTracker";

describe("which live objects are solid", () => {
  it("drops an object missing from the pool in range, and remembers it out of range", () => {
    // The dead Whomp King: active, collision pointer set, never loaded again.
    const t = new SolidTracker();
    expect(t.observe("king", true, true, 0)).toBe(true); // fighting him
    expect(t.observe("king", true, false, 100)).toBe(true); // just died: not yet
    expect(t.observe("king", true, false, 100 + ABSENT_MS)).toBe(false);
    expect(t.observe("king", false, false, 5000)).toBe(false); // Mario walked off
    expect(t.observe("king", false, null, 6000)).toBe(false);
  });

  it("brings it back the moment the pool has it again", () => {
    const t = new SolidTracker();
    t.observe("box", true, false, 0);
    expect(t.observe("box", true, false, ABSENT_MS)).toBe(false);
    expect(t.observe("box", true, true, ABSENT_MS + 1)).toBe(true);
  });

  it("doesn't count a short or interrupted absence", () => {
    const t = new SolidTracker();
    // Just come into range: the pool hasn't caught up.
    expect(t.observe("plat", true, false, 0)).toBe(true);
    // Left range again: the streak starts over.
    expect(t.observe("plat", false, false, 300)).toBe(true);
    expect(t.observe("plat", true, false, 400)).toBe(true);
    expect(t.observe("plat", true, false, 400 + ABSENT_MS - 1)).toBe(true);
    // Never seen near Mario: solid by default.
    expect(t.observe("far", false, false, 10_000)).toBe(true);
  });

  it("forgets on reset", () => {
    const t = new SolidTracker();
    t.observe("king", true, false, 0);
    t.observe("king", true, false, ABSENT_MS);
    t.reset();
    expect(t.observe("king", false, null, 9999)).toBe(true);
  });
});
