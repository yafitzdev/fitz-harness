import { describe, expect, it } from "vitest";
import { localWorkerBudget } from "./agent-effort-policy.js";

describe("root agent effort policy", () => {
  it("scales worker capacity without imposing task-type research budgets", () => {
    expect(localWorkerBudget("light", 3)).toBe(0);
    expect(localWorkerBudget("normal", 3)).toBe(1);
    expect(localWorkerBudget("high", 3)).toBe(3);
  });
});
