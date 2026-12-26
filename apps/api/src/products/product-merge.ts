import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { BarcodeKind, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isSquareMapping } from '../inventory/square-sync';
import { ProductArchiveService } from './product-archive';
import { preferByHand } from './product-suppliers';

type Db = Prisma.TransactionClient | PrismaService;
type Loaded = Awaited<ReturnType<typeof load>>[number];

const load = (db: Db, ids: string[]) =>
  db.product.findMany({
    where: { id: { in: ids } },
    include: { catalogMappings: true, barcodes: true, soldOnlyAtLocation: { select: { name: true } } },
  });

/** The units a product is sold in; two products merge only when these match. */
const unitsKey = (p: Loaded) => JSON.stringify([p.primaryPackaging, p.secondaryPackaging, p.quantity]);
const unitsLabel = (p: Loaded) => p.presentation ?? (`${p.primaryPackaging ?? ''} c/${p.quantity ?? 1}`.trim());

/**
 * Merge (#21): one product entered twice. `mergedId` goes into `keptId`: its
 * stock, history, suppliers, codes and store settings move over in one
 * transaction (the kept product wins where both have one), its Square item is
 * archived first, its Square links are deleted, and it ends archived. No undo
 * (Fredy, 2026-12-01).
 */
@Injectable()
export class ProductMergeService {
  private readonly logger = new Logger(ProductMergeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly archive: ProductArchiveService,
  ) {}

  /** The pair, or the reason they can't merge. */
  private async checked(db: Db, mergedId: string, keptId: string) {
    if (mergedId === keptId) throw new BadRequestException('No se puede unir un producto consigo mismo');
    const found = await load(db, [mergedId, keptId]);
    const merged = found.find((p) => p.id === mergedId);
    const kept = found.find((p) => p.id === keptId);
    if (!merged || !kept) throw new NotFoundException('Producto no encontrado');
    for (const p of [merged, kept]) {
      if (!p.tracksInventory) throw new BadRequestException('Los productos de Yastás no se unen');
      if (p.isDiscontinued) throw new ConflictException(`${p.name} está archivado`);
    }
    const boxAndLoose = await db.productLooseLink.count({
      where: { OR: [{ boxProductId: mergedId, looseProductId: keptId }, { boxProductId: keptId, looseProductId: mergedId }] },
    });
    if (boxAndLoose || unitsKey(merged) !== unitsKey(kept)) {
      throw new ConflictException(`Las unidades no coinciden (${unitsLabel(merged)} vs ${unitsLabel(kept)}); no se pueden unir`);
    }
    for (const p of [merged, kept]) {
      const open =
        (await db.transfer.count({ where: { productId: p.id, status: { in: ['PENDING', 'IN_TRANSIT'] } } })) +
        (await db.stockCountEntry.count({ where: { productId: p.id, stockCount: { openLocationId: { not: null } } } }));
      if (open) throw new ConflictException(`Hay un traslado o conteo abierto con ${p.name}`);
    }
    if (kept.soldOnlyAtLocationId) {
      const elsewhere = await db.inventory.findFirst({
        where: { productId: mergedId, quantity: { gt: 0 }, locationId: { not: kept.soldOnlyAtLocationId } },
        select: { location: { select: { name: true } } },
      });
      if (elsewhere) {
        throw new ConflictException(`${kept.name} se vende solo en ${kept.soldOnlyAtLocation!.name} y ${merged.name} tiene existencias en ${elsewhere.location.name}`);
      }
    }
    return { merged, kept };
  }

  /** The merged product's codes the kept one doesn't have: its main code becomes extra, the rest keep their kind. */
  private movingCodes(merged: Loaded, kept: Loaded) {
    const keptHas = new Set([kept.gtin, ...kept.barcodes.map((b) => b.code)]);
    const codes = [
      ...(merged.gtin ? [{ code: merged.gtin, kind: 'EXTRA' as BarcodeKind, createdAt: merged.gtinSince ?? merged.createdAt, retiredAt: null as Date | null }] : []),
      ...merged.barcodes.filter((b) => b.code !== merged.gtin).map((b) => ({ code: b.code, kind: b.kind, createdAt: b.createdAt, retiredAt: b.retiredAt })),
    ];
    return codes.filter((c) => !keptHas.has(c.code));
  }

  /** What `merge` would do, changing nothing (the board's confirmation sheet). */
  async preview(mergedId: string, keptId: string) {
    const { merged, kept } = await this.checked(this.prisma, mergedId, keptId);
    const lots = await this.prisma.inventory.findMany({ where: { productId: mergedId, quantity: { gt: 0 } }, include: { location: { select: { name: true } } } });
    const keptStock = await this.prisma.inventory.groupBy({ by: ['locationId'], where: { productId: keptId }, _sum: { quantity: true } });
    const stores = new Map<string, { locationId: string; name: string; units: number; keptBefore: number; keptAfter: number }>();
    for (const l of lots) {
      const before = keptStock.find((s) => s.locationId === l.locationId)?._sum.quantity ?? 0;
      const store = stores.get(l.locationId) ?? { locationId: l.locationId, name: l.location.name, units: 0, keptBefore: before, keptAfter: before };
      store.units += l.quantity;
      store.keptAfter += l.quantity;
      stores.set(l.locationId, store);
    }
    const where = { productId: mergedId };
    const keptSuppliers = new Set((await this.prisma.supplierProduct.findMany({ where: { productId: keptId } })).map((s) => s.supplierId));
    const suppliers = await this.prisma.supplierProduct.findMany({ where, include: { supplier: { select: { name: true } } } });
    return {
      barcodes: this.movingCodes(merged, kept).map((c) => ({ code: c.code, becomes: c.kind })),
      lots: { count: lots.length, units: lots.reduce((n, l) => n + l.quantity, 0), byStore: [...stores.values()] },
      movements: {
        saleItems: await this.prisma.saleItem.count({ where }),
        receivings: await this.prisma.inventoryReceiving.count({ where }),
        adjustments: await this.prisma.inventoryAdjustment.count({ where }),
        transfers: await this.prisma.transfer.count({ where }),
        countLines: await this.prisma.stockCountEntry.count({ where }),
      },
      supplierCosts: suppliers.filter((s) => !keptSuppliers.has(s.supplierId)).map((s) => ({ supplierName: s.supplier.name, cost: Number(s.cost) })),
      squareLinks: merged.catalogMappings.filter(isSquareMapping).length,
    };
  }

  async merge(mergedId: string, keptId: string) {
    const { merged } = await this.checked(this.prisma, mergedId, keptId);
    const variationIds = [...new Set(merged.catalogMappings.filter(isSquareMapping).map((m) => m.squareVariationId))];
    if (variationIds.length) {
      try {
        await this.archive.setArchivedInSquare(variationIds, true, null);
      } catch (error) {
        this.logger.error(`[PRODUCT] Square refused to archive ${mergedId} for a merge into ${keptId}: ${error}`);
        throw new BadGatewayException('No se pudo guardar en Square; no se cambió nada');
      }
    }
    try {
      const moved = await this.prisma.$transaction((tx) => this.moveAll(tx, mergedId, keptId), { timeout: 30_000 });
      const kept = await this.prisma.product.findUniqueOrThrow({ where: { id: keptId } });
      return { kept, mergedId, moved, squareLinks: variationIds.length };
    } catch (error) {
      if (variationIds.length) {
        await this.archive.setArchivedInSquare(variationIds, false, null).catch((e) =>
          this.logger.error(`[PRODUCT] ${mergedId} stays archived in Square after a failed merge; out of sync: ${e}`),
        );
      }
      throw error;
    }
  }

  private async moveAll(tx: Prisma.TransactionClient, mergedId: string, keptId: string) {
    // Both rows locked, then checked again: nothing opened a transfer or count since the first check.
    await tx.$queryRaw`SELECT id FROM "Product" WHERE id IN (${mergedId}, ${keptId}) ORDER BY id FOR UPDATE`;
    const { merged, kept } = await this.checked(tx, mergedId, keptId);
    const from = { productId: mergedId };
    const to = { productId: keptId };

    const lots = (await tx.inventory.updateMany({ where: from, data: to })).count;
    const adjustments = (await tx.inventoryAdjustment.updateMany({ where: from, data: to })).count;
    const receivings = (await tx.inventoryReceiving.updateMany({ where: from, data: to })).count;
    const saleItems = (await tx.saleItem.updateMany({ where: from, data: to })).count;
    const transfers = (await tx.transfer.updateMany({ where: from, data: to })).count;
    await tx.supplierCostHistory.updateMany({ where: from, data: to });
    await tx.placement.updateMany({ where: from, data: to });
    await tx.salesHistoryLine.updateMany({ where: from, data: to });

    // One row per (count | cutover | supplier | store) and product: the kept product's wins.
    const keptCounts = (await tx.stockCountEntry.findMany({ where: to, select: { stockCountId: true } })).map((e) => e.stockCountId);
    await tx.stockCountEntry.deleteMany({ where: { ...from, stockCountId: { in: keptCounts } } });
    const countLines = (await tx.stockCountEntry.updateMany({ where: from, data: to })).count;
    const keptCutovers = (await tx.costApproval.findMany({ where: to, select: { cutoverId: true } })).map((c) => c.cutoverId);
    await tx.costApproval.deleteMany({ where: { ...from, cutoverId: { in: keptCutovers } } });
    await tx.costApproval.updateMany({ where: from, data: to });
    const keptSuppliers = await tx.supplierProduct.findMany({ where: to });
    // A mark made by hand beats a preference left by receivings; the kept product's mark beats both.
    const handPicked = keptSuppliers.some((s) => s.preferredByHand)
      ? null
      : await tx.supplierProduct.findFirst({ where: { ...from, preferredByHand: true } });
    await tx.supplierProduct.deleteMany({ where: { ...from, supplierId: { in: keptSuppliers.map((s) => s.supplierId) } } });
    const keptPrefers = keptSuppliers.some((s) => s.isPreferred);
    await tx.supplierProduct.updateMany({ where: from, data: { ...to, ...(keptPrefers && { isPreferred: false, preferredByHand: false }) } });
    if (handPicked) await preferByHand(tx, keptId, handPicked.supplierId);
    const keptStores = (await tx.productStoreStatus.findMany({ where: to, select: { locationId: true } })).map((s) => s.locationId);
    await tx.productStoreStatus.deleteMany({ where: { ...from, locationId: { in: keptStores } } });
    await tx.productStoreStatus.updateMany({ where: from, data: to });
    await tx.productStoreStatus.updateMany({ where: { replacedByProductId: mergedId }, data: { replacedByProductId: keptId } });
    await tx.productStoreStatus.updateMany({ where: { productId: keptId, replacedByProductId: keptId }, data: { replacedByProductId: null } });
    const keptBoxAt = (await tx.productLooseLink.findMany({ where: { boxProductId: keptId }, select: { locationId: true } })).map((l) => l.locationId);
    await tx.productLooseLink.deleteMany({ where: { boxProductId: mergedId, locationId: { in: keptBoxAt } } });
    await tx.productLooseLink.updateMany({ where: { boxProductId: mergedId }, data: { boxProductId: keptId } });
    await tx.productLooseLink.updateMany({ where: { looseProductId: mergedId }, data: { looseProductId: keptId } });
    await tx.pauseSuggestionDismissal.deleteMany({ where: from });
    // ponytail: the kept product's stock stats are stale until tonight's run recomputes them.
    await tx.productStockStats.deleteMany({ where: from });
    await this.addStockDays(tx, mergedId, keptId);

    const codes = this.movingCodes(merged, kept);
    await tx.productBarcode.deleteMany({ where: from });
    await tx.productBarcode.createMany({ data: codes.map((c) => ({ ...c, ...to })) });
    await tx.catalogMapping.deleteMany({ where: from });
    // Attributes: the kept product's win a clash (ignoring case); the rest follow, up to the 20 cap.
    const keptAttributes = await tx.productAttribute.findMany({ where: to });
    const have = new Set(keptAttributes.map((a) => a.key.toLowerCase()));
    const moving = (await tx.productAttribute.findMany({ where: from, orderBy: { position: 'asc' } }))
      .filter((a) => !have.has(a.key.toLowerCase()))
      .slice(0, Math.max(0, 20 - keptAttributes.length));
    await tx.productAttribute.deleteMany({ where: from });
    await tx.productAttribute.createMany({ data: moving.map((a, i) => ({ ...to, key: a.key, value: a.value, position: keptAttributes.length + i })) });
    await tx.product.update({ where: { id: mergedId }, data: { isDiscontinued: true } });

    return { lots, adjustments, receivings, saleItems, transfers, countLines, barcodes: codes.length };
  }

  /**
   * End-of-day stock is stored only on days it changed, so each product's level
   * carries forward to the next stored day. Added up on every day either one
   * changed; restocked when either was.
   */
  private async addStockDays(tx: Prisma.TransactionClient, mergedId: string, keptId: string) {
    const rows = await tx.stockDay.findMany({ where: { productId: { in: [mergedId, keptId] } }, orderBy: { day: 'asc' } });
    if (!rows.some((r) => r.productId === mergedId)) return;
    const combined: Prisma.StockDayCreateManyInput[] = [];
    for (const locationId of new Set(rows.map((r) => r.locationId))) {
      const level = { [mergedId]: 0, [keptId]: 0 };
      const days = new Map<number, { quantity: number; restocked: boolean }>();
      for (const r of rows.filter((x) => x.locationId === locationId)) {
        level[r.productId] = r.quantity;
        const day = days.get(r.day.getTime());
        days.set(r.day.getTime(), { quantity: level[mergedId] + level[keptId], restocked: r.restocked || (day?.restocked ?? false) });
      }
      for (const [time, d] of days) combined.push({ productId: keptId, locationId, day: new Date(time), ...d });
    }
    await tx.stockDay.deleteMany({ where: { productId: { in: [mergedId, keptId] } } });
    await tx.stockDay.createMany({ data: combined });
  }
}
