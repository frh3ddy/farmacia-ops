import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../lib/apiFetch";
import { ChangePassword } from "./ChangePassword";

vi.mock("../../lib/apiFetch", () => ({ apiFetch: vi.fn(async () => ({ success: true })) }));

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = (current: string, next: string, again: string) => {
  fill("Contraseña actual", current);
  fill("Contraseña nueva", next);
  fill("Repite la nueva", again);
  fireEvent.click(screen.getByText("Guardar"));
};

describe("ChangePassword", () => {
  it("sends the current and new password, and refuses a mistyped repeat without sending", async () => {
    render(<ChangePassword />);
    fireEvent.click(screen.getByText("Cambiar contraseña"));

    submit("old-password", "new-password", "new-passwrd");
    expect(screen.getByRole("status").textContent).toBe("Las contraseñas nuevas no coinciden");
    expect(vi.mocked(apiFetch)).not.toHaveBeenCalled();

    submit("old-password", "new-password", "new-password");
    expect(await screen.findByText(/^Contraseña actualizada/)).toBeTruthy();
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith("/auth/password/change", {
      method: "POST",
      body: JSON.stringify({ currentPassword: "old-password", newPassword: "new-password" }),
    });
  });
});
