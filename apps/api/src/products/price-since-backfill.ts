/**
 * One-time fill of `CatalogMapping.priceChangedAt` from the list of past price
 * dates built from Square's order history (2026-12-25). Writes that one field,
 * only where the price still is the list's and no date is known yet.
 */
import { Prisma, type PrismaClient } from '@prisma/client';

export interface PriceSinceRow {
  variationId: string;
  cents: number; // the list's current price
  since: string; // YYYY-MM-DD
  stores: string[]; // 'Lolita', 'Oriente'
  storesDiffer: boolean;
}

/** Left out: their old supplier cost looks wrong, so the app's "cost went up" line would be absurd. */
export const EXCLUDED_VARIATIONS = new Set([
  'U3PXM5V2XLZRGZLEN3NMOWJU', // Complejo-B, cost 0.05
  'NLXZBBRYZL7J6K6VSUWT2HRA', // Guaifenesina ped, cost 0.5
  'K62VFNMUGYFLALNPS6HBKTEA', // Levonorgestrel avivia, cost 0.75
  'MGDX2ECE2YNK6VJMACQQEOZQ', // Paracetamol+Fenilefrina+Dextrometorfano, cost 2.13
]);

export interface PriceSinceWrite { id: string; at: string }

function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

/** The header names of the columns read, by position. */
const COLUMNS: Array<[number, string]> = [[1, 'current price (Square)'], [2, 'same price since'], [7, 'store'], [9, 'flags'], [10, 'square variation id']];

/** A real calendar day, today at the latest. */
const isPastDay = (day: string) => {
  const at = new Date(`${day}T12:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day) && day <= new Date().toISOString().slice(0, 10);
};

/**
 * The list's CSV (quoted fields, BOM). Refuses the whole file on an unexpected
 * header or the first bad row, so another list is never half-read as this one.
 */
export function parsePriceSinceCsv(text: string): PriceSinceRow[] {
  const records: string[][] = [[]];
  for (const [, quoted, plain, end] of text.replace(/^\uFEFF/, '').matchAll(/(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r?\n|$)/g)) {
    records[records.length - 1].push(quoted !== undefined ? quoted.replace(/""/g, '"') : plain);
    if (end !== ',') records.push([]);
  }
  const [header, ...body] = records;
  const wrong = COLUMNS.find(([i, name]) => header[i] !== name);
  if (wrong) throw new Error(`Not the price-date list: column ${wrong[0] + 1} should be "${wrong[1]}", not "${header[wrong[0]] ?? ''}"`);
  return body.filter((r) => r.some(Boolean)).map((r, n) => {
    const cents = Math.round(Number(r[1]) * 100);
    if (r.length !== header.length || !(cents > 0) || !isPastDay(r[2]) || !r[7] || !r[10]) throw new Error(`Bad row ${n + 2}: ${r.join(',')}`);
    return { cents, since: r[2], stores: r[7].split('+'), storesDiffer: r[9].includes('stores have different prices'), variationId: r[10] };
  });
}

/**
 * Dry run unless `apply`. Counts are of price links, except `excluded`,
 * `notFound` and `storesDiffer`, which count list rows.
 */
export async function backfillPriceSince(
  prisma: PrismaClient,
  rows: PriceSinceRow[],
  { apply = false, beforeWrite }: { apply?: boolean; beforeWrite?: (plan: PriceSinceWrite[]) => void } = {},
) {
  const found = await prisma.catalogMapping.findMany({
    where: { squareVariationId: { in: rows.map((r) => r.variationId) }, employeeId: null },
    select: { id: true, squareVariationId: true, priceCents: true, priceChangedAt: true, location: { select: { name: true } } },
  });
  const byVariation = groupBy(found, (m) => m.squareVariationId);
  const counts = { wouldWrite: 0, priceDiffers: 0, alreadyDated: 0, notFound: 0, storesDiffer: 0, excluded: 0 };
  const plan: Array<{ id: string; cents: number; at: Date }> = [];

  for (const row of rows) {
    if (EXCLUDED_VARIATIONS.has(row.variationId)) { counts.excluded++; continue; }
    const all = byVariation.get(row.variationId) ?? [];
    const inRow = (m: (typeof all)[number]) => !!m.location && row.stores.some((s) => m.location!.name.includes(s));
    // A store's own link, or (when the stores agree) the one for every store.
    const links = all.filter((m) => inRow(m) || (!row.storesDiffer && !m.location));
    if (!links.length) { counts[row.storesDiffer && all.length ? 'storesDiffer' : 'notFound']++; continue; }
    for (const m of links) {
      if (Number(m.priceCents) !== row.cents) counts.priceDiffers++;
      else if (m.priceChangedAt) counts.alreadyDated++;
      // Noon UTC: the same calendar day at the stores.
      else plan.push({ id: m.id, cents: row.cents, at: new Date(`${row.since}T12:00:00Z`) });
    }
  }
  counts.wouldWrite = plan.length;

  let written: PriceSinceWrite[] = [];
  if (apply && plan.length) {
    // Saved first: if the run dies after the commit, this list still undoes it.
    beforeWrite?.(plan.map((p) => ({ id: p.id, at: p.at.toISOString() })));
    // One statement, so all or nothing; it re-checks both conditions against a change made since the read.
    const done = await prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE "CatalogMapping" m SET "priceChangedAt" = v.at
      FROM (VALUES ${Prisma.join(plan.map((p) => Prisma.sql`(${p.id}, ${p.cents}::numeric, ${p.at.toISOString().slice(0, -1)}::timestamp)`))}) AS v(id, cents, at)
      WHERE m.id = v.id AND m."priceChangedAt" IS NULL AND m."priceCents" = v.cents
      RETURNING m.id`;
    const ids = new Set(done.map((d) => d.id));
    written = plan.filter((p) => ids.has(p.id)).map((p) => ({ id: p.id, at: p.at.toISOString() }));
  }
  return { counts, written };
}

/** Back to unknown, only where the date is still the one written (a newer price change stays). */
export async function undoPriceSince(prisma: PrismaClient, written: PriceSinceWrite[]) {
  const results = await prisma.$transaction(
    [...groupBy(written, (w) => w.at)].map(([at, group]) =>
      prisma.catalogMapping.updateMany({ where: { id: { in: group.map((w) => w.id) }, priceChangedAt: new Date(at) }, data: { priceChangedAt: null } })),
  );
  return results.reduce((n, r) => n + r.count, 0);
}
