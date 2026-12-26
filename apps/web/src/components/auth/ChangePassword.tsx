import { useState, type FormEvent } from "react";
import { apiFetch } from "../../lib/apiFetch";

const inputClass =
  "w-full rounded-md border border-(--color-border-standard) bg-(--color-surface-raised) px-2 py-1.5 text-sm text-(--color-ink)";
const FIELDS = [
  ["current", "Contraseña actual", "current-password"],
  ["next", "Contraseña nueva", "new-password"],
  ["again", "Repite la nueva", "new-password"],
] as const;
const EMPTY = { current: "", next: "", again: "" };

/** The signed-in person's own password; the server ends their other sessions. */
export function ChangePassword() {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(EMPTY);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (values.next !== values.again) return setMessage("Las contraseñas nuevas no coinciden");
    setSaving(true);
    try {
      await apiFetch("/auth/password/change", {
        method: "POST",
        body: JSON.stringify({ currentPassword: values.current, newPassword: values.next }),
      });
      setValues(EMPTY);
      setMessage("Contraseña actualizada. Si alguien más sabía la anterior, genera códigos de recuperación nuevos.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "No se pudo cambiar la contraseña");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3">
      <button type="button" onClick={() => setOpen(!open)} className="text-sm text-(--color-ink-tertiary) hover:text-(--color-ink)">
        Cambiar contraseña
      </button>
      {open && (
        <form onSubmit={save} className="mt-2 space-y-2">
          {FIELDS.map(([key, label, autoComplete]) => (
            <label key={key} className="block text-xs text-(--color-ink-tertiary)">
              {label}
              <input
                type="password"
                autoComplete={autoComplete}
                required
                minLength={key === "current" ? undefined : 8}
                value={values[key]}
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                className={inputClass}
              />
            </label>
          ))}
          {message && <p role="status" className="text-xs text-(--color-ink)">{message}</p>}
          <button type="submit" disabled={saving} className="text-sm font-medium text-(--color-accent) disabled:opacity-50">
            Guardar
          </button>
        </form>
      )}
    </div>
  );
}
