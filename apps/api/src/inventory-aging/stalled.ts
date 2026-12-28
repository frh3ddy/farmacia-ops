/**
 * "Dinero detenido": stock at a store that isn't selling. The rule, per product:
 * stock on hand, not paused, and no sale in 90 days or none on record, unless
 * every unit really arrived under 90 days ago: a purchase, or the stock a new
 * product was created with. The go-live migration's lots and adjustments carry
 * a date that is not their arrival, so they are never recent.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { businessDay } from '../inventory/business-date';
import { salesLines } from '../sales-history/sales-history';

export const STALLED_GROUPS = ['OVER_180', 'DAYS_90_179', 'NO_SALE'] as const;
export type StalledGroup = (typeof STALLED_GROUPS)[number];
export type StalledAction = 'PRICE_REVIEW' | 'DISCOUNT' | 'STOP_REORDER' | 'TRANSFER' | 'REVIEW_ASSORTMENT';

const STALLED_DAYS = 90;
const DAY_MS = 86_400_000;

/** Whole store days between two moments. */
const daysBetween = (from: Date, to: Date) => (Date.parse(businessDay(to)) - Date.parse(businessDay(from))) / DAY_MS;

/** Each product's last sale at a store; a box also sells when its pieces do. */
async function lastSales(prisma: PrismaClient, locationId: string): Promise<Map<string, Date>> {
  const [rows, links] = await Promise.all([
    prisma.$queryRaw<Array<{ productId: string; at: Date }>>`
      SELECT "productId", max(at) AS at FROM (${salesLines(locationId)}) l WHERE quantity > 0 GROUP BY 1`,
    prisma.productLooseLink.findMany({ where: { locationId }, select: { boxProductId: true, looseProductId: true } }),
  ]);
  const last = new Map(rows.map((r) => [r.productId, r.at]));
  for (const { boxProductId, looseProductId } of links) {
    const loose = last.get(looseProductId);
    const own = last.get(boxProductId);
    if (loose && (!own || loose > own)) last.set(boxProductId, loose);
  }
  return last;
}

/**
 * The store's lots with stock. A transferred lot (or a piece of one) is what
 * its origin lot was, so moving stock neither makes it recent nor old.
 */
const lotsInStock = (prisma: PrismaClient, locationId: string) =>
  prisma.$queryRaw<
    Array<{ productId: string; name: string; quantity: number; cost: Prisma.Decimal; receivedAt: Date; source: string | null; migrationId: string | null }>
  >`
    WITH RECURSIVE chain AS (
      SELECT i.id AS lot, i.id AS cur, i."splitFromId" AS split_from, i.source, i."migrationId" AS migration_id
        FROM "Inventory" i WHERE i."locationId" = ${locationId} AND i.quantity > 0
      UNION ALL
      SELECT c.lot, o.id, o."splitFromId", o.source, o."migrationId"
        FROM chain c
        JOIN "TransferLine" t ON t."destinationInventoryId" = coalesce(c.split_from, c.cur)
        JOIN "Inventory" o ON o.id = t."sourceInventoryId"
    ),
    origin AS (
      SELECT c.lot, c.source, c.migration_id FROM chain c
       WHERE NOT EXISTS (SELECT 1 FROM "TransferLine" t WHERE t."destinationInventoryId" = coalesce(c.split_from, c.cur))
    )
    SELECT i."productId", p.name, i.quantity, i.quantity * i."unitCost" AS cost, i."receivedAt", origin.source, origin.migration_id AS "migrationId"
      FROM "Inventory" i
      JOIN origin ON origin.lot = i.id
      JOIN "Product" p ON p.id = i."productId"
     WHERE p."tracksInventory" AND NOT p."isDiscontinued"
       AND (p."soldOnlyAtLocationId" IS NULL OR p."soldOnlyAtLocationId" = ${locationId})
       AND NOT EXISTS (SELECT 1 FROM "ProductStoreStatus" s
                        WHERE s."productId" = p.id AND s."locationId" = ${locationId} AND s."pausedAt" IS NOT NULL)`;

/** Every stalled product at a store, most cash first. */
async function stalledAt(prisma: PrismaClient, locationId: string, now: Date) {
  const [lots, last] = await Promise.all([lotsInStock(prisma, locationId), lastSales(prisma, locationId)]);
  const products = new Map<string, { name: string; units: number; cash: Prisma.Decimal; allRecent: boolean }>();
  for (const lot of lots) {
    const p = products.get(lot.productId) ?? { name: lot.name, units: 0, cash: new Prisma.Decimal(0), allRecent: true };
    p.units += lot.quantity;
    p.cash = p.cash.add(lot.cost);
    const arrival = lot.source === 'PURCHASE' || (lot.source === 'OPENING_BALANCE' && !lot.migrationId);
    p.allRecent &&= arrival && daysBetween(lot.receivedAt, now) < STALLED_DAYS;
    products.set(lot.productId, p);
  }
  return [...products]
    .map(([productId, p]) => {
      const lastSoldAt = last.get(productId) ?? null;
      return { productId, ...p, lastSoldAt, daysWithoutSale: lastSoldAt && daysBetween(lastSoldAt, now) };
    })
    .filter((p) => !p.allRecent && (p.daysWithoutSale === null || p.daysWithoutSale >= STALLED_DAYS))
    .sort((a, b) => b.cash.cmp(a.cash) || a.productId.localeCompare(b.productId));
}

const groupOf = (days: number | null): StalledGroup => (days === null ? 'NO_SALE' : days >= 180 ? 'OVER_180' : 'DAYS_90_179');

/** Totals over every stalled product, and each group's first 3 items, or one group's page. */
export async function stalledStock(
  prisma: PrismaClient,
  locationId: string,
  page: { group?: StalledGroup; limit?: number; offset?: number } = {},
  now = new Date(),
) {
  const stalled = await stalledAt(prisma, locationId, now);
  const [from, size] = page.group ? [page.offset ?? 0, page.limit ?? 50] : [0, 3];

  // What sells at another store: worth moving there.
  const others = await prisma.location.findMany({ where: { isActive: true, id: { not: locationId } }, select: { id: true } });
  const elsewhere = new Set<string>();
  for (const { id } of others) {
    for (const [productId, at] of await lastSales(prisma, id)) {
      if (daysBetween(at, now) < STALLED_DAYS) elsewhere.add(productId);
    }
  }
  const actions = (group: StalledGroup, productId: string): StalledAction[] => {
    if (group === 'NO_SALE') return ['REVIEW_ASSORTMENT'];
    if (group === 'DAYS_90_179') return ['PRICE_REVIEW'];
    return ['DISCOUNT', elsewhere.has(productId) ? 'TRANSFER' : 'STOP_REORDER'];
  };
  const total = (items: typeof stalled) => ({
    products: items.length,
    cash: items.reduce((sum, p) => sum.add(p.cash), new Prisma.Decimal(0)).toFixed(2),
  });

  return {
    total: total(stalled),
    groups: STALLED_GROUPS.map((group) => {
      const inGroup = stalled.filter((p) => groupOf(p.daysWithoutSale) === group);
      const shown = page.group && page.group !== group ? [] : inGroup.slice(from, from + size);
      return {
        group,
        ...total(inGroup),
        items: shown.map((p) => ({
          productId: p.productId,
          name: p.name,
          units: p.units,
          cash: p.cash.toFixed(2),
          lastSoldAt: p.lastSoldAt?.toISOString() ?? null,
          daysWithoutSale: p.daysWithoutSale,
          actionCodes: actions(group, p.productId),
        })),
      };
    }),
  };
}

/** The stalled products' ids at a store, or at any active store. */
export async function stalledProductIds(prisma: PrismaClient, locationId?: string, now = new Date()): Promise<string[]> {
  const stores = locationId ? [{ id: locationId }] : await prisma.location.findMany({ where: { isActive: true }, select: { id: true } });
  const ids = new Set<string>();
  for (const { id } of stores) {
    for (const p of await stalledAt(prisma, id, now)) ids.add(p.productId);
  }
  return [...ids];
}
