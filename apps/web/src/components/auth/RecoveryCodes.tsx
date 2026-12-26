import { useState, type FormEvent } from "react";
import { apiFetch } from "../../lib/apiFetch";

const inputClass =
  "w-full rounded-md border border-(--color-border-standard) bg-(--color-surface-raised) px-3 py-2 text-sm text-(--color-ink)";
const linkClass = "text-sm font-medium text-(--color-accent) disabled:opacity-50";

function Field({ label, type = "password", value, onChange, ...rest }: {
  label: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  minLength?: number;
}) {
  return (
    <label className="block text-xs text-(--color-ink-tertiary)">
      {label}
      <input type={type} required value={value} onChange={(e) => onChange(e.target.value)} className={inputClass} {...rest} />
    </label>
  );
}

const Message = ({ text }: { text: string }) => (text ? <p role="status" className="text-sm text-(--color-ink)">{text}</p> : null);
const errorText = (err: unknown) => (err instanceof Error ? err.message : "No se pudo completar");

/** Signed in: make a new set of codes. They are shown only now. */
export function RecoveryCodes() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const generate = async (e: FormEvent) => {
    e.preventDefault();
    setMessage("");
    setBusy(true);
    try {
      const res = await apiFetch<{ codes: string[] }>("/auth/recovery-codes", { method: "POST", body: JSON.stringify({ currentPassword: password }) });
      setCodes(res.codes);
      setPassword("");
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3">
      {/* Closing forgets the codes: they are not shown again. */}
      <button type="button" onClick={() => (setOpen(!open), setCodes([]))} className="text-sm text-(--color-ink-tertiary) hover:text-(--color-ink)">
        Códigos de recuperación
      </button>
      {open &&
        (codes.length ? (
          <div className="mt-2 space-y-2">
            <p className="text-xs text-(--color-ink)">Anótalos o imprímelos ahora: no se vuelven a mostrar. Cada uno sirve una vez.</p>
            <ul className="font-mono text-xs text-(--color-ink)">
              {codes.map((c) => <li key={c}>{c}</li>)}
            </ul>
          </div>
        ) : (
          <form onSubmit={generate} className="mt-2 space-y-2">
            <p className="text-xs text-(--color-ink-tertiary)">Sirven para entrar si olvidas tu contraseña. Generar nuevos anula los anteriores.</p>
            <Field label="Contraseña actual" autoComplete="current-password" value={password} onChange={setPassword} />
            <Message text={message} />
            <button type="submit" disabled={busy} className={linkClass}>Generar códigos</button>
          </form>
        ))}
    </div>
  );
}

const EMPTY = { email: "", code: "", next: "", again: "" };

/** Signed out: a code and a new password. */
export function UseRecoveryCode() {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(EMPTY);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof EMPTY) => (value: string) => setValues((v) => ({ ...v, [key]: value }));

  const recover = async (e: FormEvent) => {
    e.preventDefault();
    if (values.next !== values.again) return setMessage("Las contraseñas nuevas no coinciden");
    setMessage("");
    setBusy(true);
    try {
      const res = await apiFetch<{ message: string }>("/auth/password/recover", {
        method: "POST",
        body: JSON.stringify({ email: values.email, code: values.code, newPassword: values.next }),
      });
      setValues(EMPTY);
      setMessage(res.message);
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4">
      <button type="button" onClick={() => setOpen(!open)} className={linkClass}>
        ¿Olvidaste tu contraseña?
      </button>
      {open && (
        <form onSubmit={recover} className="mt-3 space-y-2">
          <Field label="Correo de tu cuenta" type="email" autoComplete="email" value={values.email} onChange={set("email")} />
          <Field label="Código de recuperación" type="text" autoComplete="off" value={values.code} onChange={set("code")} />
          <Field label="Contraseña nueva" autoComplete="new-password" minLength={8} value={values.next} onChange={set("next")} />
          <Field label="Repite la nueva" autoComplete="new-password" minLength={8} value={values.again} onChange={set("again")} />
          <Message text={message} />
          <button type="submit" disabled={busy} className={linkClass}>Cambiar</button>
        </form>
      )}
    </div>
  );
}
