import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../lib/apiFetch";
import { YastasScreen } from "./YastasScreen";

vi.mock("../../lib/useLocations", () => ({
  useLocations: () => ({ locations: [{ id: "loc-1", name: "Centro" }, { id: "loc-2", name: "Norte" }], loading: false, error: null }),
}));
vi.mock("../../lib/auth/AuthContext", () => ({
  useAuth: () => ({ user: { currentLocation: { locationId: "loc-1", role: "OWNER" } } }),
}));
vi.mock("../../lib/apiFetch", () => ({
  ApiError: class extends Error {},
  apiFetch: vi.fn(async (path: string) => {
    if (path === "/yastas/wallets/loc-1") return { data: { locationId: "loc-1", balance: "-40", updatedAt: "2026-12-27T12:00:00Z" } };
    if (path === "/yastas/wallets/loc-1/movements")
      return {
        data: [
          { id: "m1", type: "TRANSFER_IN", amount: "75", createdAt: "2026-12-27T12:00:00Z", transfer: { fromLocationId: "loc-2", toLocationId: "loc-1" } },
        ],
      };
    return { data: [] };
  }),
}));

describe("YastasScreen", () => {
  it("warns about a negative balance and records a top-up with a request id", async () => {
    render(<YastasScreen />);
    expect(await screen.findByText(/puede faltar registrar una recarga/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Monto de la recarga"), { target: { value: "500" } });
    fireEvent.click(screen.getByText("Registrar recarga"));

    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.some(([path]) => path === "/yastas/wallet-loads")).toBe(true));
    const [, init] = vi.mocked(apiFetch).mock.calls.find(([path]) => path === "/yastas/wallet-loads")!;
    expect(JSON.parse(init!.body as string)).toMatchObject({ locationId: "loc-1", amount: 500, clientRequestId: expect.any(String) });
  });

  it("shows what moved the balance", async () => {
    render(<YastasScreen />);
    expect(await screen.findByText("Recibido de Norte")).toBeTruthy();
  });
});
