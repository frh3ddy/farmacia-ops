/**
 * Local-only demo for "Unir productos" (#21). Creates two duplicate products
 * ("DEMO Gasa 10x10 c/10" and "... (dup)") with the same units, FIFO lots at
 * two stores, sale items, a receiving, an adjustment, a supplier cost and an
 * extra barcode. Their catalog mappings are `local_*` only, so the merge skips
 * Square (product-merge.ts:115).
 *
 * Idempotent: re-running resets the DEMO pair. --clean removes it.
 * Refuses to run unless DATABASE_URL points at localhost.
 *
 * Usage: npx ts-node --transpile-only scripts/seed-merge-demo.ts [--clean]
 */
import 'dotenv/config';
import type { Prisma, PrismaClient } from '@prisma/client';

const KEPT_SKU = 'DEMO-MERGE-KEEP';
const MERGED_SKU = 'DEMO-MERGE-MERGE';
const KEPT_NAME = 'DEMO Gasa 10x10 c/10';
const MERGED_NAME = 'DEMO Gasa 10x10 c/10 (dup)';
const KEPT_GTIN = '7509999000028';
const MERGED_GTIN = '7509999000011';
const EXTRA_BARCODE = '7509999000098';
const SALE_PREFIX = 'demo-merge-pay-';
const SUPPLIER_NORMALIZED = 'demo-proveedor-gasa';
const DEMO_LOCATION_SQUARE_IDS = ['demo-seed-location-1', 'demo-seed-location-2'];

type Db = PrismaClient | Prisma.TransactionClient;

const fail = (message: string): never => {
  console.error(`\n${message}\n`);
  process.exit(1);
};

function requireLocalDatabaseUrl(): URL {
  const raw = process.env.DATABASE_URL;
  if (!raw) return fail('DATABASE_URL is not set. Load your local .env first.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('DATABASE_URL is not a valid URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return fail(`DATABASE_URL is ${url.protocol}, not postgres. Refusing to seed.`);
  }
  // pg lets ?host= / ?port= / ?hostaddr= override the URL's host, so none of them may appear.
  for (const k of ['host', 'hostaddr', 'port', 'service']) {
    if (url.searchParams.has(k)) return fail(`DATABASE_URL has a "${k}" query parameter. Refusing to seed.`);
  }
  if (url.pathname !== '/farmacia_db' || url.port !== '5432') {
    return fail('DATABASE_URL must be the local farmacia_db on an explicit port 5432 (a tunnel to another database would look local).');
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '').toLowerCase();
  const local = ['localhost', '127.0.0.1', '::1', '0.0.0.0'];
  if (!local.includes(host)) {
    return fail(`DATABASE_URL points at "${host}", not localhost. This seed only runs against the LOCAL database.`);
  }
  return url;
}

async function ensureStores(prisma: PrismaClient) {
  const existing = await prisma.location.findMany({
    where: { isActive: true },
    orderBy: { createdAt: 'asc' },
    take: 2,
    select: { id: true, name: true },
  });
  const stores = [...existing];
  for (let i = stores.length; i < 2; i++) {
    const squareId = DEMO_LOCATION_SQUARE_IDS[i];
    const location = await prisma.location.upsert({
      where: { squareId },
      create: { squareId, name: `DEMO Sucursal ${i + 1}`, isActive: true },
      update: { name: `DEMO Sucursal ${i + 1}`, isActive: true },
      select: { id: true, name: true },
    });
    stores.push(location);
  }
  return [stores[0], stores[1]] as const;
}

async function resetDemo(db: Db) {
  const products = await db.product.findMany({
    where: { sku: { in: [KEPT_SKU, MERGED_SKU] } },
    select: { id: true },
  });
  const ids = products.map((p) => p.id);
  if (ids.length === 0) return ids;

  const lots = await db.inventory.findMany({ where: { productId: { in: ids } }, select: { id: true } });
  const lotIds = lots.map((l) => l.id);
  const adjustments = await db.inventoryAdjustment.findMany({ where: { productId: { in: ids } }, select: { id: true } });
  const adjustmentIds = adjustments.map((a) => a.id);
  const sales = await db.sale.findMany({ where: { squareId: { startsWith: SALE_PREFIX } }, select: { id: true } });
  const saleIds = sales.map((s) => s.id);
  const saleItems = await db.saleItem.findMany({
    where: { OR: [{ productId: { in: ids } }, { saleId: { in: saleIds } }] },
    select: { id: true },
  });
  const saleItemIds = saleItems.map((s) => s.id);
  // A real product merged into a demo one would carry real sales here; never delete those.
  const foreign = await db.saleItem.count({ where: { productId: { in: ids }, saleId: { notIn: saleIds } } });
  if (foreign > 0) throw new Error(`${foreign} sale items of the demo products belong to non-demo sales (a real product was merged in). Not resetting.`);
  // Same for stock history: a real product merged in brings receivings/adjustments the seed never wrote.
  const foreignHistory =
    (await db.inventoryReceiving.count({ where: { productId: { in: ids }, OR: [{ invoiceNumber: null }, { invoiceNumber: { not: 'DEMO-F-0001' } }] } })) +
    (await db.inventoryAdjustment.count({ where: { productId: { in: ids }, OR: [{ reason: null }, { reason: { not: 'Producto dañado (demo)' } }] } }));
  if (foreignHistory > 0) throw new Error(`${foreignHistory} receivings/adjustments of the demo products are not demo rows (a real product was merged in). Not resetting.`);
  const transfers = await db.transfer.findMany({ where: { productId: { in: ids } }, select: { id: true } });
  const transferIds = transfers.map((t) => t.id);
  const returnItems = await db.saleReturnItem.findMany({
    where: { OR: [{ saleItemId: { in: saleItemIds } }, { adjustmentId: { in: adjustmentIds } }] },
    select: { returnId: true },
  });
  const returnIds = [...new Set(returnItems.map((r) => r.returnId))];

  await db.inventoryConsumption.deleteMany({
    where: {
      OR: [
        { inventoryId: { in: lotIds } },
        { saleItemId: { in: saleItemIds } },
        { adjustmentId: { in: adjustmentIds } },
      ],
    },
  });
  await db.saleReturnItem.deleteMany({
    where: { OR: [{ saleItemId: { in: saleItemIds } }, { adjustmentId: { in: adjustmentIds } }] },
  });
  await db.saleReturn.deleteMany({ where: { id: { in: returnIds } } });
  await db.unmatchedSaleLine.deleteMany({ where: { saleId: { in: saleIds } } });
  await db.transferLine.deleteMany({
    where: {
      OR: [
        { transferId: { in: transferIds } },
        { sourceInventoryId: { in: lotIds } },
        { destinationInventoryId: { in: lotIds } },
      ],
    },
  });
  await db.transfer.deleteMany({ where: { id: { in: transferIds } } });
  await db.inventoryReceiving.deleteMany({
    where: { OR: [{ productId: { in: ids } }, { inventoryBatchId: { in: lotIds } }] },
  });
  await db.stockCountEntry.deleteMany({ where: { productId: { in: ids } } });
  await db.inventoryAdjustment.deleteMany({ where: { productId: { in: ids } } });
  await db.saleItem.deleteMany({ where: { id: { in: saleItemIds } } });
  await db.sale.deleteMany({ where: { id: { in: saleIds } } });
  await db.inventory.deleteMany({ where: { productId: { in: ids } } });
  await db.supplierCostHistory.deleteMany({ where: { productId: { in: ids } } });
  await db.supplierProduct.deleteMany({ where: { productId: { in: ids } } });
  await db.productBarcode.deleteMany({ where: { productId: { in: ids } } });
  await db.catalogMapping.deleteMany({ where: { productId: { in: ids } } });
  await db.costApproval.deleteMany({ where: { productId: { in: ids } } });
  await db.productLooseLink.deleteMany({
    where: { OR: [{ boxProductId: { in: ids } }, { looseProductId: { in: ids } }] },
  });
  await db.placement.deleteMany({ where: { productId: { in: ids } } });
  await db.salesHistoryLine.deleteMany({ where: { productId: { in: ids } } });
  await db.stockDay.deleteMany({ where: { productId: { in: ids } } });
  await db.productStockStats.deleteMany({ where: { productId: { in: ids } } });
  await db.pauseSuggestionDismissal.deleteMany({ where: { productId: { in: ids } } });
  await db.productStoreStatus.deleteMany({
    where: { OR: [{ productId: { in: ids } }, { replacedByProductId: { in: ids } }] },
  });

  return ids;
}

async function seedDemo(prisma: PrismaClient) {
  const [centro, norte] = await ensureStores(prisma);

  const { kept, merged } = await prisma.$transaction(
    async (tx) => {
      await resetDemo(tx);

      const units = {
        primaryPackaging: 'BOX' as const,
        secondaryPackaging: null,
        quantity: 10,
        presentation: 'Caja c/10',
        nameMode: 'WHOLE' as const,
        tracksInventory: true,
        isDiscontinued: false,
        soldOnlyAtLocationId: null,
        requiresPrescription: false,
        isControlled: false,
        gtinSince: null,
      };

      const kept = await tx.product.upsert({
        where: { sku: KEPT_SKU },
        create: { sku: KEPT_SKU, name: KEPT_NAME, gtin: KEPT_GTIN, ...units },
        update: { name: KEPT_NAME, gtin: KEPT_GTIN, ...units },
      });
      const merged = await tx.product.upsert({
        where: { sku: MERGED_SKU },
        create: { sku: MERGED_SKU, name: MERGED_NAME, gtin: MERGED_GTIN, ...units },
        update: { name: MERGED_NAME, gtin: MERGED_GTIN, ...units },
      });

      await tx.catalogMapping.createMany({
        data: [
          { productId: kept.id, squareVariationId: 'local_demo_merge_keep', locationId: null, priceCents: 1850, currency: 'MXN' },
          { productId: merged.id, squareVariationId: 'local_demo_merge_dup', locationId: null, priceCents: 1850, currency: 'MXN' },
        ],
      });

      const lot = (productId: string, locationId: string, quantity: number, unitCost: number, receivedAt: string) =>
        tx.inventory.create({
          data: {
            productId,
            locationId,
            quantity,
            unitCost,
            receivedAt: new Date(receivedAt),
            source: 'PURCHASE',
            costSource: 'MANUAL_INPUT',
          },
        });

      await lot(kept.id, centro.id, 12, 6.5, '2026-09-15T00:00:00Z');
      await lot(kept.id, centro.id, 8, 7.0, '2026-10-20T00:00:00Z');
      await lot(kept.id, norte.id, 5, 7.1, '2026-10-25T00:00:00Z');

      await lot(merged.id, centro.id, 6, 6.8, '2026-09-10T00:00:00Z');
      const receivedLot = await lot(merged.id, centro.id, 4, 7.2, '2026-10-15T00:00:00Z');
      await lot(merged.id, norte.id, 3, 7.3, '2026-11-01T00:00:00Z');

      const supplier = await tx.supplier.upsert({
        where: { normalizedName: SUPPLIER_NORMALIZED },
        create: { name: 'DEMO Proveedor Gasa', normalizedName: SUPPLIER_NORMALIZED, isActive: true },
        update: { name: 'DEMO Proveedor Gasa', isActive: true },
      });

      await tx.inventoryReceiving.create({
        data: {
          locationId: centro.id,
          productId: merged.id,
          supplierId: supplier.id,
          quantity: 4,
          unitCost: 7.2,
          totalCost: 28.8,
          invoiceNumber: 'DEMO-F-0001',
          batchNumber: 'DEMO-LOTE-A',
          expiryDate: new Date('2027-10-15T00:00:00Z'),
          receivedAt: new Date('2026-10-15T00:00:00Z'),
          inventoryBatchId: receivedLot.id,
          notes: 'Demo de unión de productos',
        },
      });

      await tx.inventoryAdjustment.create({
        data: {
          locationId: centro.id,
          productId: merged.id,
          type: 'DAMAGE',
          quantity: -1,
          reason: 'Producto dañado (demo)',
          unitCost: 7.2,
          totalCost: 7.2,
          adjustedAt: new Date('2026-11-05T00:00:00Z'),
          effectiveDate: new Date('2026-11-05T00:00:00Z'),
        },
      });

      const sale = async (n: number, quantity: number, price: number, cost: number, at: string) => {
        const created = await tx.sale.create({
          data: {
            squareId: `${SALE_PREFIX}${n}`,
            locationId: centro.id,
            totalRevenue: price * quantity,
            totalCost: cost * quantity,
            grossProfit: (price - cost) * quantity,
            createdAt: new Date(at),
          },
        });
        await tx.saleItem.create({
          data: {
            saleId: created.id,
            productId: merged.id,
            quantity,
            price,
            cost,
            squareLineUid: `${SALE_PREFIX}line-${n}`,
          },
        });
      };
      await sale(1, 1, 18.5, 7.2, '2026-11-10T18:00:00Z');
      await sale(2, 2, 18.5, 7.2, '2026-11-18T12:30:00Z');

      await tx.supplierProduct.create({
        data: { supplierId: supplier.id, productId: merged.id, cost: 8.75, isPreferred: true, notes: 'Demo de unión' },
      });
      await tx.supplierCostHistory.create({
        data: {
          productId: merged.id,
          supplierId: supplier.id,
          unitCost: 8.75,
          effectiveAt: new Date('2026-10-15T00:00:00Z'),
          source: 'MANUAL',
          isCurrent: true,
        },
      });
      await tx.productBarcode.create({ data: { productId: merged.id, code: EXTRA_BARCODE, kind: 'EXTRA' } });

      return { kept, merged };
    },
    { timeout: 30_000 },
  );

  console.log('Merge demo data ready (local database).\n');
  console.log(`  Keep  (kept):   ${kept.id}  ${kept.name}`);
  console.log(`  Merge (merged): ${merged.id}  ${merged.name}`);
  console.log(`  Stores:         ${centro.name} / ${norte.name}`);
  console.log('');
  console.log('  Merged product carries 3 lots (13 units across 2 stores), 2 sale items,');
  console.log('  1 receiving, 1 adjustment, 1 supplier cost and 2 barcodes (gtin + extra).');
  console.log('  catalogMappings are local_* only, so Square is skipped.');
  console.log('');
  console.log(`  Preview: GET  /products/${merged.id}/merge-preview?into=${kept.id}`);
  console.log(`  Merge:   POST /products/${merged.id}/merge  { "intoProductId": "${kept.id}" }`);
  console.log('');
  console.log('  The local API must run 58cc20f for these routes; restart it if it was already up.');
  console.log('  Clean up with: npx ts-node --transpile-only scripts/seed-merge-demo.ts --clean');
}

async function cleanDemo(prisma: PrismaClient) {
  const ids = await prisma.$transaction(
    async (tx) => {
      const ids = await resetDemo(tx);
      if (ids.length > 0) await tx.product.deleteMany({ where: { id: { in: ids } } });
      return ids;
    },
    { timeout: 30_000 },
  );

  let supplierRemoved = 0;
  try {
    supplierRemoved = (await prisma.supplier.deleteMany({ where: { normalizedName: SUPPLIER_NORMALIZED } })).count;
  } catch (error) {
    console.warn(`Could not remove the demo supplier: ${(error as Error).message}`);
  }
  let storesRemoved = 0;
  try {
    storesRemoved = (await prisma.location.deleteMany({ where: { squareId: { in: DEMO_LOCATION_SQUARE_IDS } } })).count;
  } catch (error) {
    console.warn(`Could not remove the demo stores: ${(error as Error).message}`);
  }

  if (ids.length === 0 && supplierRemoved === 0 && storesRemoved === 0) {
    console.log('No merge demo data to clean.');
    return;
  }
  console.log(`Cleaned merge demo data: ${ids.length} product(s), ${supplierRemoved} supplier(s), ${storesRemoved} demo store(s).`);
}

async function main() {
  const clean = process.argv.includes('--clean');
  requireLocalDatabaseUrl();
  const { default: prisma } = await import('../prisma/client');
  try {
    if (clean) await cleanDemo(prisma);
    else await seedDemo(prisma);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
