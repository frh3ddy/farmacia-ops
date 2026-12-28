import { describe, expect, it } from "vitest";
import type { ActionableSignal } from "../../lib/reports/types";
import { mergeSignals } from "./InventoryAgingScreen";

const signal = (entityId: string, severity: string, cashAtRisk: number) => ({ entityId, severity, cashAtRisk }) as ActionableSignal;

describe("mergeSignals", () => {
  it("orders by severity, then money, and cuts to the limit", () => {
    const merged = mergeSignals([[signal("low", "LOW", 900), signal("high", "HIGH", 10)], [signal("crit", "CRITICAL", 1), signal("high2", "HIGH", 20)]], 3);
    expect(merged.map(s => s.entityId)).toEqual(["crit", "high2", "high"]);
  });
});
