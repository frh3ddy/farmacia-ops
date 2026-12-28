import { useEffect, useState } from "react";
import { Table, type Column } from "../../components/ui/Table";
import { apiFetch, ApiError } from "../../lib/apiFetch";

type Group = "OVER_180" | "DAYS_90_179" | "NO_SALE";
type Item = {
  productId: string;
  name: string;
  units: number;
  cash: string;
  lastSoldAt: string | null;
  daysWithoutSale: number | null;
  actionCodes: string[];
};
type Stalled = {
  total: { products: number; cash: string };
  groups: Array<{ group: Group; products: number; cash: string; items: Item[] }>;
};

const GROUP_LABELS: Record<Group, string> = {
  OVER_180: "180 días o más sin venta",
  DAYS_90_179: "90 a 179 días sin venta",
  NO_SALE: "Sin ventas registradas",
};
const ACTION_LABELS: Record<string, string> = {
  PRICE_REVIEW: "Revisar precio",
  DISCOUNT: "Rebajar",
  STOP_REORDER: "No resurtir",
  TRANSFER: "Traspasar",
  REVIEW_ASSORTMENT: "Revisar surtido",
};
const PAGE = 50;
const products = (n: number) => `${n} ${n === 1 ? "producto" : "productos"}`;

const columns: Column<Item>[] = [
  { key: "name", header: "Producto" },
  { key: "units", header: "Unidades", align: "right" },
  { key: "cash", header: "Costo detenido", align: "right", render: v => <span className="tabular">${v as string}</span> },
  { key: "daysWithoutSale", header: "Días sin venta", align: "right", render: v => (v as number | null) ?? "-" },
  { key: "actionCodes", header: "Qué hacer", render: v => (v as string[]).map(code => ACTION_LABELS[code] ?? code).join(", ") },
];

/** "Dinero detenido": what a store has on the shelf that isn't selling. */
export function StalledStock({ locationId }: { locationId: string }) {
  const [group, setGroup] = useState<Group>("OVER_180");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<Stalled | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setOffset(0), [locationId]);

  useEffect(() => {
    if (!locationId) return;
    let current = true;
    setError(null);
    setData(null);
    apiFetch<Stalled>(`/inventory/aging/stalled?locationId=${locationId}&group=${group}&limit=${PAGE}&offset=${offset}`)
      .then(body => current && setData(body))
      .catch((err: unknown) => current && setError(err instanceof ApiError ? err.message : "No se pudo cargar el dinero detenido"));
    return () => {
      current = false;
    };
  }, [locationId, group, offset]);

  if (!locationId) return <p className="py-8 text-center text-sm text-(--color-ink-tertiary)">Elige una sucursal arriba.</p>;
  if (error) return <p className="text-sm text-(--color-destructive)">{error}</p>;
  if (!data) return <p className="py-8 text-center text-sm text-(--color-ink-tertiary)">Cargando…</p>;

  const shown = data.groups.find(g => g.group === group)!;
  return (
    <div className="space-y-4">
      <p className="text-sm text-(--color-ink-secondary)">
        <span className="tabular text-2xl font-semibold text-(--color-ink)">${data.total.cash}</span> al costo en {products(data.total.products)}
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {data.groups.map(g => (
          <button
            key={g.group}
            onClick={() => {
              setGroup(g.group);
              setOffset(0);
            }}
            className={`rounded-md border p-3 text-left text-sm ${
              g.group === group ? "border-(--color-accent)" : "border-(--color-border-standard)"
            } bg-(--color-surface-raised) text-(--color-ink)`}
          >
            <span className="block font-medium">{GROUP_LABELS[g.group]}</span>
            <span className="tabular text-(--color-ink-tertiary)">
              {products(g.products)} · ${g.cash}
            </span>
          </button>
        ))}
      </div>
      <Table data={shown.items} columns={columns} keyExtractor={i => i.productId} emptyMessage="Nada detenido aquí." />
      {shown.products > PAGE && (
        <div className="flex justify-end gap-4 text-sm text-(--color-accent)">
          <button disabled={offset === 0} onClick={() => setOffset(offset - PAGE)} className="disabled:opacity-40">
            Anteriores
          </button>
          <button disabled={offset + PAGE >= shown.products} onClick={() => setOffset(offset + PAGE)} className="disabled:opacity-40">
            Siguientes
          </button>
        </div>
      )}
    </div>
  );
}
