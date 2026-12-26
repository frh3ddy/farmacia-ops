import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../lib/apiFetch";
import { RecoveryCodes, UseRecoveryCode } from "./RecoveryCodes";

vi.mock("../../lib/apiFetch", () => ({
  apiFetch: vi.fn(async (path: string) =>
    path === "/auth/recovery-codes" ? { success: true, codes: ["AAAA-BBBB-CCCC-DDDD"] } : { success: true, message: "Listo" },
  ),
}));

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("recovery codes", () => {
  beforeEach(() => vi.mocked(apiFetch).mockClear());

  it("makes codes with the current password and shows them", async () => {
    render(<RecoveryCodes />);
    fireEvent.click(screen.getByText("Códigos de recuperación"));
    fill("Contraseña actual", "old-password");
    const button = screen.getByText<HTMLButtonElement>("Generar códigos");
    fireEvent.click(button);
    // A second tap while sending would replace the set being shown.
    expect(button.disabled).toBe(true);

    expect(await screen.findByText("AAAA-BBBB-CCCC-DDDD")).toBeTruthy();
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith("/auth/recovery-codes", {
      method: "POST",
      body: JSON.stringify({ currentPassword: "old-password" }),
    });
  });

  it("sets a new password with a code", async () => {
    render(<UseRecoveryCode />);
    fireEvent.click(screen.getByText("¿Olvidaste tu contraseña?"));
    fill("Correo de tu cuenta", "ana@x.mx");
    fill("Código de recuperación", "AAAA-BBBB-CCCC-DDDD");
    fill("Contraseña nueva", "new-password");
    fill("Repite la nueva", "new-password");
    fireEvent.click(screen.getByText("Cambiar"));

    expect(await screen.findByText("Listo")).toBeTruthy();
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith("/auth/password/recover", {
      method: "POST",
      body: JSON.stringify({ email: "ana@x.mx", code: "AAAA-BBBB-CCCC-DDDD", newPassword: "new-password" }),
    });
  });
});
