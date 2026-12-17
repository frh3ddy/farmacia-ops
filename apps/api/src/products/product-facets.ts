/**
 * The Productos board's facets: which products a category / supplier / attribute
 * selection keeps, and the options with counts for the filter sheet. Pure, over
 * rows loaded once (ProductsService.facetRows).
 */

export interface FacetSelection {
  categoryId?: string;
  subcategoryId?: string;
  supplierId?: string;
  /** `Key:Value` pairs, split on the first colon. */
  attrs?: string[];
}

export interface FacetRow {
  id: string;
  categoryId: string | null;
  /** The category's parent: set when the product sits in a subcategory. */
  parentId: string | null;
  supplierIds: string[];
  attributes: { key: string; value: string }[];
}

export type FacetGroup = 'category' | 'supplier' | { attr: string };

const MAX_VALUES_PER_KEY = 30;
/** A pair that isn't `Key:Value` can match nothing (a typo must not show everything). */
const NEVER = '\u0000';

const norm = (s: string) => s.trim().toLowerCase();

/** key (lowercase) -> accepted values (lowercase): values of one key are ORed, keys ANDed. */
function parseAttrs(attrs: string[] = []) {
  const wanted = new Map<string, Set<string>>();
  for (const pair of attrs) {
    const at = pair.indexOf(':');
    const key = at > 0 ? norm(pair.slice(0, at)) : '';
    const value = at > 0 ? norm(pair.slice(at + 1)) : '';
    const [k, v] = key && value ? [key, value] : [NEVER, NEVER];
    wanted.set(k, (wanted.get(k) ?? new Set()).add(v));
  }
  return wanted;
}

export function hasFacets(sel: FacetSelection) {
  return !!(sel.categoryId || sel.subcategoryId || sel.supplierId || sel.attrs?.length);
}

/** Does the row satisfy the selection, leaving out one facet's own selection (`skip`)? */
export function matchesFacets(row: FacetRow, sel: FacetSelection, skip?: FacetGroup): boolean {
  if (skip !== 'category') {
    if (sel.categoryId && row.categoryId !== sel.categoryId && row.parentId !== sel.categoryId) return false;
    if (sel.subcategoryId && row.categoryId !== sel.subcategoryId) return false;
  }
  if (skip !== 'supplier' && sel.supplierId && !row.supplierIds.includes(sel.supplierId)) return false;
  for (const [key, values] of parseAttrs(sel.attrs)) {
    if (typeof skip === 'object' && skip.attr === key) continue;
    if (!row.attributes.some((a) => norm(a.key) === key && values.has(norm(a.value)))) return false;
  }
  return true;
}

export interface FacetCounts {
  /** Top-level categories (and, under them, subcategories) by product count; ids only, names are added by the caller. */
  categories: Map<string, { count: number; subcategories: Map<string, number> }>;
  suppliers: Map<string, number>;
  attributes: { key: string; values: { value: string; count: number }[] }[];
}

/** Counts for each facet among the rows that satisfy every OTHER facet's selection. */
export function countFacets(rows: FacetRow[], sel: FacetSelection): FacetCounts {
  const categories: FacetCounts['categories'] = new Map();
  const suppliers = new Map<string, number>();
  for (const row of rows) {
    if (row.categoryId && matchesFacets(row, sel, 'category')) {
      const top = row.parentId ?? row.categoryId;
      const entry = categories.get(top) ?? { count: 0, subcategories: new Map() };
      entry.count++;
      if (row.parentId) entry.subcategories.set(row.categoryId, (entry.subcategories.get(row.categoryId) ?? 0) + 1);
      categories.set(top, entry);
    }
    if (matchesFacets(row, sel, 'supplier')) {
      for (const id of new Set(row.supplierIds)) suppliers.set(id, (suppliers.get(id) ?? 0) + 1);
    }
  }

  const keys = new Map<string, string>(); // lowercase key -> the casing first seen
  for (const row of rows) for (const a of row.attributes) if (!keys.has(norm(a.key))) keys.set(norm(a.key), a.key);
  const attributes = [...keys].map(([lower, key]) => {
    const counts = new Map<string, { value: string; count: number }>();
    let products = 0;
    for (const row of rows) {
      if (!matchesFacets(row, sel, { attr: lower })) continue;
      const mine = row.attributes.filter((a) => norm(a.key) === lower);
      if (mine.length) products++;
      for (const a of mine) {
        const entry = counts.get(norm(a.value)) ?? { value: a.value, count: 0 };
        entry.count++;
        counts.set(norm(a.value), entry);
      }
    }
    const values = [...counts.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).slice(0, MAX_VALUES_PER_KEY);
    return { key, values, products };
  });
  return {
    categories,
    suppliers,
    attributes: attributes
      .filter((a) => a.values.length)
      .sort((a, b) => b.products - a.products || a.key.localeCompare(b.key))
      .map(({ key, values }) => ({ key, values })),
  };
}
