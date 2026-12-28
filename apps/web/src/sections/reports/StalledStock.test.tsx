import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../lib/apiFetch";
import { StalledStock } from "./StalledStock";

const item = (name: string, actionCodes: string[]) => ({
  productId: name, name, units: 4, cash: "41.50", lastSoldAt: null, daysWithoutSale: null, actionCodes,
});

vi.mock("../../lib/apiFetch", () => ({
  ApiError: class extends Error {},
  apiFetch: vi.fn(async (path: string) => ({
    total: { products: 2, cash: "81.50" },
    groups: [
      { group: "OVER_180", products: 1, cash: "41.50", items: path.includes("OVER_180") ? [item("Caro", ["DISCOUNT", "TRANSFER"])] : [] },
      { group: "DAYS_90_179", products: 0, cash: "0.00", items: [] },
      { group: "NO_SALE", products: 1, cash: "40.00", items: path.includes("NO_SALE") ? [item("Nunca", ["REVIEW_ASSORTMENT"])] : [] },
    ],
  })),
}));

describe("StalledStock", () => {
  it("asks for a store first", () => {
    render(<StalledStock locationId="" />);
    expect(screen.getByText(/Elige una sucursal/)).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("shows the totals and the chosen group with what to do", async () => {
    render(<StalledStock locationId="loc-1" />);
    expect(await screen.findByText("Caro")).toBeTruthy();
    expect(screen.getByText("Rebajar, Traspasar")).toBeTruthy();
    expect(screen.getByText("$81.50")).toBeTruthy();
    expect(screen.getByText("1 producto · $41.50")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Sin ventas registradas/ }));
    expect(await screen.findByText("Revisar surtido")).toBeTruthy();
  });
});
