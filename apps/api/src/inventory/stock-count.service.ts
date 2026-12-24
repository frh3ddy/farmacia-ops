import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { listLimit } from './list-limit';
import { employeeNames } from './movement-list';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryAdjustmentService, assertNoteLengths } from './inventory-adjustment.service';
import { businessDay, daysUntilExpiry, parseBusinessDate } from './business-date';

/** A caducidad worth believing: 2000 up to 15 years from today. */
const plausibleExpiry = (d: Date) => d.getUTCFullYear() >= 2000 && d.getTime() <= Date.now() + 15 * 365.25 * 864e5;

/** A lot as the app sends it: caducidad as a calendar day, lote (optional) as printed. */
export interface CountLotInput {
  quantity: number;
  expiryDate: string;
  batchNumber?: string;
}
type CountLot = { quantity: number; expiryDate: Date; lotNumber: string | null };

/**
 * The lots a count sends, checked: each a whole number of units with its caducidad
 * (the lote is optional; user, 2026-11-05), adding up to no more than the count (the rest stays without lot info).
 */
function parseLots(lots: unknown, countedQuantity: number): CountLot[] | undefined {
  if (lots == null || (Array.isArray(lots) && lots.length === 0)) return undefined;
  if (!Array.isArray(lots)) throw new BadRequestException('Los lotes deben ser una lista');
  // Each lot can split a batch: a bounded list keeps the product's lock short.
  if (lots.length > 50) throw new BadRequestException('Un conteo puede tener como máximo 50 lotes');
  const parsed = lots.map((lot: CountLotInput): CountLot => {
    const lotNumber = typeof lot?.batchNumber === 'string' && lot.batchNumber.trim() ? lot.batchNumber.trim().slice(0, 100) : null;
    const expiryDate = typeof lot?.expiryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(lot.expiryDate) ? parseBusinessDate(lot.expiryDate) : null;
    if (!Number.isInteger(lot?.quantity) || lot.quantity <= 0) throw new BadRequestException('Cada lote debe tener una cantidad entera mayor que cero');
    if (!expiryDate || isNaN(expiryDate.getTime())) throw new BadRequestException('Cada lote necesita su caducidad como fecha AAAA-MM-DD');
    return { quantity: lot.quantity, expiryDate, lotNumber };
  });
  const total = parsed.reduce((sum, l) => sum + l.quantity, 0);
  if (total > countedQuantity) {
    throw new BadRequestException({
      success: false,
      code: 'LOTS_TOTAL_MISMATCH',
      message: `Los lotes suman ${total}, más que las ${countedQuantity} unidades contadas`,
    });
  }
  return parsed;
}

interface RecordCountInput {
  locationId: string;
  productId: string;
  countedQuantity: number;
  unitCost?: number; // An increase on a product with no cost on record
  countedBy?: string;
  clientRequestId?: string; // The app's dedup key: a retry after commit returns the first result
  onlyIfUncounted?: boolean; // "Poner en 0": skip a product counted since the list was loaded
  lots?: unknown; // CountLotInput[] from the app: replace the product's lots at the store
  reason?: string;
  notes?: string;
}

/** Trimmed text, or null when blank. */
const trimmedOrNull = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** A product someone counted after the No contados list was loaded. */
class AlreadyCountedError extends Error {
  constructor() {
    super('Ya se contó en este conteo');
  }
}

type UncountedRow = {
  productId: string;
  name: string;
  units: number;
  value: number;
};

/** Ending a count, or changing its choice, waits for the counts in flight (each up to Prisma's 5 s). */
const CHOICE_TIMEOUT = { timeout: 30_000, maxWait: 10_000 };

const countNotFound = () => new NotFoundException({ code: 'STOCK_COUNT_NOT_FOUND', message: 'No hay un conteo con ese id en esta sucursal' });

const stockOnly = () =>
  new ConflictException({ code: 'STOCK_COUNT_STOCK_ONLY', message: 'Este conteo empezó antes del cambio y solo puede corregir existencias.' });

/**
 * Conteo inicial (tasks/opening-count-epic.md): a store-wide recount of the stock
 * the migration loaded. While a count is open, each product counted at the store
 * becomes an OPENING_COUNT adjustment (left out of shrinkage and the P&L) plus an
 * entry, so the products nobody counted can be listed and set to 0.
 */
@Injectable()
export class StockCountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adjustments: InventoryAdjustmentService,
  ) {}

  async start(locationId: string, startedBy: string) {
    try {
      return await this.prisma.stockCount.create({
        data: { locationId, openLocationId: locationId, startedBy, canAffectProfit: true },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Ya hay un conteo inicial abierto en esta sucursal');
      }
      throw error;
    }
  }

  /** The store's open count with how many products it has counted, or null. */
  async active(locationId: string) {
    const count = await this.prisma.stockCount.findUnique({
      where: { openLocationId: locationId },
      include: { _count: { select: { entries: true } } },
    });
    if (!count) return null;
    const { _count, openLocationId: _open, affectsProfit: _choice, uncountedAtEnd: _left, ...rest } = count;
    return { ...rest, countedProducts: _count.entries };
  }

  /**
   * Ends the count, dating all its differences now. `affectsProfit` turns them into
   * count corrections (shrinkage and the P&L); without it, or from an app that sends
   * nothing, they stay stock only. A repeat with the same choice does nothing.
   */
  async end(id: string, locationId: string, endedBy: string, affectsProfit?: boolean) {
    await this.prisma.$transaction(async (tx) => {
      const count = await this.locked(tx, id, locationId);
      if (count.openLocationId === null) {
        if (affectsProfit !== undefined && affectsProfit !== count.affectsProfit) {
          throw new ConflictException({ code: 'STOCK_COUNT_ALREADY_ENDED', message: 'Este conteo ya terminó con la otra opción. Puedes cambiarla desde el reporte.' });
        }
        return;
      }
      if (affectsProfit && !count.canAffectProfit) throw stockOnly();
      const endedAt = new Date();
      const uncountedAtEnd = await this.uncountedRows(tx, id, locationId);
      await tx.stockCount.update({
        where: { id },
        data: { openLocationId: null, endedAt, endedBy, affectsProfit: !!affectsProfit, uncountedAtEnd },
      });
      await tx.inventoryAdjustment.updateMany({ where: { stockCountId: id }, data: { effectiveDate: endedAt } });
      if (affectsProfit) await this.retype(tx, id, true);
    }, CHOICE_TIMEOUT);
  }

  /** Changes the choice of an ended count, which rewrites the P&L of the day it ended. */
  async setProfitChoice(id: string, locationId: string, affectsProfit: boolean, changedBy: string) {
    await this.prisma.$transaction(async (tx) => {
      const count = await this.locked(tx, id, locationId);
      if (count.openLocationId !== null) {
        throw new ConflictException({ code: 'STOCK_COUNT_OPEN', message: 'El conteo sigue abierto: la opción se elige al terminarlo.' });
      }
      if (affectsProfit && !count.canAffectProfit) throw stockOnly();
      if (count.affectsProfit === affectsProfit) return;
      await tx.stockCount.update({ where: { id }, data: { affectsProfit } });
      await this.retype(tx, id, affectsProfit);
      await tx.auditLog.create({
        data: { employeeId: changedBy, locationId, action: 'SET_STOCK_COUNT_PROFIT', entityType: 'StockCount', entityId: id, details: { affectsProfit } },
      });
    }, CHOICE_TIMEOUT);
  }

  /**
   * What the count found, per product and in all, netted over recounts. `units` and
   * `cost` are the change to stock (negative = missing); `netCost` is what it takes
   * from profit if it affects profit. `unknownCost` marks units valued at 0.
   */
  async report(id: string, locationId: string) {
    const count = await this.prisma.stockCount.findFirst({ where: { id, locationId } });
    if (!count) throw countNotFound();
    const [entries, adjustments] = await Promise.all([
      this.prisma.stockCountEntry.findMany({ where: { stockCountId: id }, include: { product: { select: { name: true } } } }),
      this.prisma.inventoryAdjustment.findMany({
        // Counts from before adjustments were linked only reach theirs through the entry.
        where: { OR: [{ stockCountId: id }, { stockCountEntry: { stockCountId: id } }] },
        include: { product: { select: { name: true } }, consumptions: { select: { unitCost: true } } },
      }),
    ]);

    const byProduct = new Map<string, { productId: string; name: string; units: number; cost: Prisma.Decimal; unknownCost: boolean }>();
    for (const a of adjustments) {
      const row = byProduct.get(a.productId) ?? { productId: a.productId, name: a.product.name, units: 0, cost: new Prisma.Decimal(0), unknownCost: false };
      row.units += a.quantity;
      row.cost = row.cost.add(a.quantity > 0 ? a.totalCost : a.totalCost.neg());
      row.unknownCost ||= a.unitCost.isZero() || a.consumptions.some((c) => c.unitCost.isZero());
      byProduct.set(a.productId, row);
    }
    const differences = [...byProduct.values()].filter((p) => p.units !== 0 || !p.cost.isZero()).sort((a, b) => a.name.localeCompare(b.name));
    const sum = (rows: typeof differences) => rows.reduce((n, p) => n.add(p.cost), new Prisma.Decimal(0)).toNumber();
    const missing = differences.filter((p) => p.units < 0);
    const extra = differences.filter((p) => p.units > 0);

    const open = count.openLocationId !== null;
    const uncounted = open
      ? await this.uncountedRows(this.prisma, id, locationId)
      : (count.uncountedAtEnd as UncountedRow[] | null);
    const zeroed = entries
      .filter((e) => e.countedQuantity === 0)
      .map((e) => ({ productId: e.productId, name: e.product.name }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      count: {
        id,
        locationId,
        startedAt: count.startedAt,
        endedAt: count.endedAt,
        affectsProfit: open ? null : count.affectsProfit,
        canAffectProfit: count.canAffectProfit,
        complete: count.canAffectProfit,
      },
      totals: {
        countedProducts: entries.length,
        missingUnits: -missing.reduce((n, p) => n + p.units, 0) || 0,
        missingCost: -sum(missing) || 0,
        extraUnits: extra.reduce((n, p) => n + p.units, 0),
        extraCost: sum(extra),
        netCost: -sum(differences) || 0,
        unknownCostProducts: differences.filter((p) => p.unknownCost).length,
        uncountedProducts: uncounted?.length ?? null,
        zeroedProducts: zeroed.length,
      },
      products: differences.map((p) => ({ ...p, cost: p.cost.toNumber() })),
      uncounted,
      zeroed,
    };
  }

  /** The store's counts, newest first, the open one included. */
  async list(locationId: string) {
    const rows = await this.prisma.stockCount.findMany({
      where: { locationId },
      include: { _count: { select: { entries: true } } },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: listLimit(undefined),
    });
    const nameOf = await employeeNames(this.prisma, rows.map((r) => r.endedBy));
    return rows.map((r) => ({
      id: r.id,
      locationId: r.locationId,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      endedByName: nameOf(r.endedBy),
      countedProducts: r._count.entries,
      affectsProfit: r.openLocationId === null ? r.affectsProfit : null,
      canAffectProfit: r.canAffectProfit,
    }));
  }

  /** The store's count, its row held so counts, the end and a change of choice take turns. */
  private async locked(tx: Prisma.TransactionClient, id: string, locationId: string) {
    await tx.$queryRaw`SELECT id FROM "StockCount" WHERE id = ${id} FOR UPDATE`;
    const count = await tx.stockCount.findFirst({ where: { id, locationId } });
    if (!count) throw countNotFound();
    return count;
  }

  private retype(tx: Prisma.TransactionClient, stockCountId: string, affectsProfit: boolean) {
    const [from, to] = affectsProfit ? (['OPENING_COUNT', 'COUNT_CORRECTION'] as const) : (['COUNT_CORRECTION', 'OPENING_COUNT'] as const);
    return tx.inventoryAdjustment.updateMany({ where: { stockCountId, type: from }, data: { type: to } });
  }

  /**
   * The counted total replaces the stock, as a Corrección de Conteo would, but as a
   * Conteo inicial. A count equal to the stock saves the entry alone; a replay
   * after the first copy applied is one of those, so it keeps the first's
   * adjustment and the stock it replaced.
   */
  async recordCount(id: string, input: RecordCountInput) {
    const { locationId, productId, countedQuantity, countedBy, clientRequestId } = input;
    if (!Number.isInteger(countedQuantity) || countedQuantity < 0) {
      throw new BadRequestException('El conteo debe ser un número entero de cero o más');
    }
    const lots = parseLots(input.lots, countedQuantity);
    const reason = trimmedOrNull(input.reason);
    const notes = trimmedOrNull(input.notes);
    assertNoteLengths(reason, notes);
    // A retry of a count that committed: re-applying the total would undo any sale since.
    if (clientRequestId) {
      const replayed = await this.replay(id, input);
      if (replayed) return replayed;
    }

    let committed;
    try {
      committed = await this.prisma.$transaction(async (tx) => {
        // Shared lock: the count can't end while this product is being counted.
        const open = await tx.$queryRaw<unknown[]>`
          SELECT id FROM "StockCount" WHERE id = ${id} AND "openLocationId" = ${locationId} FOR SHARE`;
        if (!open.length) throw new BadRequestException('El conteo inicial ya terminó');

        const key = { stockCountId_productId: { stockCountId: id, productId } };
        if (input.onlyIfUncounted && (await tx.stockCountEntry.findUnique({ where: key }))) {
          throw new AlreadyCountedError();
        }

        const previousQuantity = await this.adjustments.lockedStock(tx, productId, locationId);
        const change = countedQuantity - previousQuantity;
        const adjustment =
          change === 0
            ? null
            : await this.adjustments.createAdjustment(
                {
                  locationId,
                  productId,
                  type: 'OPENING_COUNT',
                  stockCountId: id,
                  quantity: change,
                  unitCost: input.unitCost,
                  adjustedBy: countedBy,
                  reason: reason ?? undefined,
                  notes: notes ?? undefined,
                },
                tx,
              );

        if (lots) await this.replaceLots(tx, { id, productId, locationId, countedBy }, lots);

        const counted = {
          countedQuantity,
          countedBy,
          countedAt: new Date(),
          clientRequestId,
          reason,
          notes,
        };
        const entry = await tx.stockCountEntry.upsert({
          where: key,
          create: {
            stockCountId: id,
            productId,
            previousQuantity,
            adjustmentId: adjustment?.adjustment.id,
            ...counted,
            firstCountedAt: counted.countedAt,
          },
          update: adjustment
            ? {
                previousQuantity,
                adjustmentId: adjustment.adjustment.id,
                ...counted,
              }
            : counted,
        });
        return { entry, adjustment };
      });
    } catch (error) {
      // Two copies of the same retry raced past the lookup; the loser hit the unique key.
      if (clientRequestId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const replayed = await this.replay(id, input);
        if (replayed) return replayed;
      }
      throw error;
    }
    const { entry, adjustment } = committed;

    // Inside the transaction createAdjustment left Square for after the commit.
    const squareSync = adjustment ? await this.adjustments.syncCommitted(adjustment.adjustment.id) : undefined;
    return {
      entry,
      adjustment: adjustment?.adjustment ?? null,
      inventoryImpact: adjustment?.inventoryImpact ?? null,
      squareSync,
    };
  }

  /** The first result of a request already applied, or null; a key reused for anything else is refused. */
  private async replay(id: string, input: RecordCountInput) {
    const entry = await this.prisma.stockCountEntry.findUnique({ where: { clientRequestId: input.clientRequestId } });
    if (!entry) return null;
    if (entry.stockCountId !== id || entry.productId !== input.productId || entry.countedQuantity !== input.countedQuantity) {
      throw new ConflictException({ success: false, code: 'CLIENT_REQUEST_ID_REUSED', message: 'Este clientRequestId ya se usó para otro conteo' });
    }
    return { entry, adjustment: null, inventoryImpact: null, squareSync: undefined };
  }

  /**
   * The product's stock at the store becomes exactly these lots, soonest caducidad
   * on the oldest units, so FIFO sells it first; units past the lots keep no lot.
   * A batch spanning lots is split: each piece keeps its cost, a millisecond later
   * than the one before so FIFO order holds, and the batch records what it gave
   * away (`splitOut`) for the books check. Runs under recordCount's lock.
   */
  private async replaceLots(
    tx: Prisma.TransactionClient,
    { id, productId, locationId, countedBy }: { id: string; productId: string; locationId: string; countedBy?: string },
    lots: CountLot[],
  ) {
    // The lots being replaced, logged so a wrong caducidad can be traced and restored.
    const previous = await this.lotsIn(tx, productId, locationId);
    const queue = [...lots]
      .sort((a, b) => a.expiryDate.getTime() - b.expiryDate.getTime())
      .map((lot) => ({ ...lot, left: lot.quantity }));
    const batches = await tx.inventory.findMany({
      where: { productId, locationId, quantity: { gt: 0 } },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
    });

    for (const batch of batches) {
      const pieces: Array<{ quantity: number; expiryDate: Date | null; lotNumber: string | null }> = [];
      for (let left = batch.quantity; left > 0; ) {
        const lot = queue.find((l) => l.left > 0);
        const quantity = lot ? Math.min(left, lot.left) : left;
        if (lot) lot.left -= quantity;
        pieces.push({ quantity, expiryDate: lot?.expiryDate ?? null, lotNumber: lot?.lotNumber ?? null });
        left -= quantity;
      }
      const [first, ...rest] = pieces;
      await tx.inventory.update({
        where: { id: batch.id },
        data: { ...first, splitOut: { increment: batch.quantity - first.quantity } },
      });
      for (const [i, piece] of rest.entries()) {
        await tx.inventory.create({
          data: {
            ...piece,
            productId,
            locationId,
            unitCost: batch.unitCost,
            receivedAt: new Date(batch.receivedAt.getTime() + i + 1),
            source: batch.source,
            costSource: batch.costSource,
            migrationId: batch.migrationId,
            splitFromId: batch.splitFromId ?? batch.id,
            splitInitialQuantity: piece.quantity,
          },
        });
      }
    }
    await this.logLots(tx, { id, productId, locationId, countedBy }, previous);
  }

  /** Kept last in replaceLots: the old and new lots of the product at the store. */
  private async logLots(
    tx: Prisma.TransactionClient,
    { id, productId, locationId, countedBy }: { id: string; productId: string; locationId: string; countedBy?: string },
    previous: Awaited<ReturnType<StockCountService['lotsIn']>>,
  ) {
    await tx.auditLog.create({
      data: {
        employeeId: countedBy,
        locationId,
        action: 'REPLACE_LOTS',
        entityType: 'Product',
        entityId: productId,
        details: { stockCountId: id, previous, lots: await this.lotsIn(tx, productId, locationId) },
      },
    });
  }

  /** The product's count in this session at this store, or null: the form's "Ya contado" line. */
  async entry(id: string, locationId: string, productId: string) {
    const entry = await this.prisma.stockCountEntry.findFirst({
      where: { stockCountId: id, productId, stockCount: { locationId } },
      select: { countedQuantity: true, countedAt: true, countedBy: true, reason: true, notes: true },
    });
    if (!entry) return null;
    const employee = entry.countedBy
      ? await this.prisma.employee.findUnique({ where: { id: entry.countedBy }, select: { name: true } })
      : null;
    return {
      countedQuantity: entry.countedQuantity,
      countedAt: entry.countedAt,
      countedByName: employee?.name ?? null,
      reason: entry.reason,
      notes: entry.notes,
    };
  }

  /**
   * The product's units at the store by lot, for the count form to pre-fill:
   * same caducidad day and lote merged, stock with no lot info left out,
   * soonest caducidad first and none last.
   */
  lots(productId: string, locationId: string) {
    return this.lotsIn(this.prisma, productId, locationId);
  }

  /**
   * Adds, changes or clears the caducidad of one existing lot (an Inventory batch).
   * Quantity, cost and the receiving's own record are untouched; the audit log keeps the old date.
   * `expiryDate` is a calendar day "yyyy-MM-dd" from 2000 to 15 years out (a typo can't make a lot never expire), or null to clear it; anything else is a 400.
   */
  async setLotExpiry(batchId: string, expiryDate: string | null, changedBy?: string, assertAccess?: (locationId: string) => void) {
    const next = expiryDate === null ? null : typeof expiryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expiryDate) ? parseBusinessDate(expiryDate) : undefined;
    if (next === undefined || (next && (businessDay(next) !== expiryDate || !plausibleExpiry(next)))) { // the round trip also catches 2027-02-31
      throw new BadRequestException({ success: false, code: 'INVALID_EXPIRY_DATE', message: 'La caducidad debe ser una fecha AAAA-MM-DD, o null para quitarla' });
    }
    const batch = await this.prisma.inventory.findUnique({ where: { id: batchId } });
    if (!batch) throw new NotFoundException({ success: false, code: 'BATCH_NOT_FOUND', message: 'No se encontró ese lote' });
    assertAccess?.(batch.locationId);

    const was = batch.expiryDate ? businessDay(batch.expiryDate) : null;
    if (was !== (next ? businessDay(next) : null)) {
      await this.prisma.$transaction([
        this.prisma.inventory.update({ where: { id: batchId }, data: { expiryDate: next } }),
        this.prisma.auditLog.create({
          data: {
            employeeId: changedBy,
            locationId: batch.locationId,
            action: 'SET_LOT_EXPIRY',
            entityType: 'Inventory',
            entityId: batchId,
            details: { productId: batch.productId, oldExpiryDate: was, newExpiryDate: next ? businessDay(next) : null },
          },
        }),
      ]);
    }
    const days = next ? daysUntilExpiry(next) : null;
    return {
      batchId,
      productId: batch.productId,
      locationId: batch.locationId,
      quantity: batch.quantity,
      expiryDate: next ? businessDay(next) : null,
      batchNumber: batch.lotNumber,
      daysUntilExpiry: days,
      isExpired: days !== null && days <= 0,
    };
  }

  private lotsIn(db: Prisma.TransactionClient | PrismaService, productId: string, locationId: string) {
    return db.$queryRaw<Array<{ quantity: number; expiryDate: string | null; batchNumber: string | null }>>`
      SELECT SUM(quantity)::int AS quantity, to_char("expiryDate", 'YYYY-MM-DD') AS "expiryDate", "lotNumber" AS "batchNumber"
      FROM "Inventory"
      WHERE "productId" = ${productId} AND "locationId" = ${locationId} AND quantity > 0
        AND ("expiryDate" IS NOT NULL OR "lotNumber" IS NOT NULL)
      GROUP BY 2, 3
      ORDER BY 2 ASC NULLS LAST, 3 ASC NULLS FIRST`;
  }

  /** Stock on hand of the products the count has no entry for, most valuable first. */
  private async uncountedRows(db: Prisma.TransactionClient, id: string, locationId: string): Promise<UncountedRow[]> {
    const rows = await db.$queryRaw<
      Array<{
        productId: string;
        name: string;
        units: number;
        value: Prisma.Decimal;
      }>
    >`
      SELECT i."productId", p.name, SUM(i.quantity)::int AS units, SUM(i.quantity * i."unitCost") AS value
      FROM "Inventory" i
      JOIN "Product" p ON p.id = i."productId"
      WHERE i."locationId" = ${locationId} AND i.quantity > 0
        AND NOT EXISTS (
          SELECT 1 FROM "StockCountEntry" e WHERE e."stockCountId" = ${id} AND e."productId" = i."productId"
        )
      GROUP BY i."productId", p.name
      ORDER BY value DESC, p.name`;
    return rows.map((r) => ({ ...r, value: Number(r.value) }));
  }

  /**
   * Products with stock at the store that this count hasn't reached, largest value at cost first.
   * receivedAt: when stock was last added to them since the count started (stockAddedDuringCount), else null.
   */
  async uncounted(id: string, locationId: string) {
    const rows = await this.uncountedRows(this.prisma, id, locationId);
    const received = await this.stockAddedDuringCount(id, locationId);
    return rows.map((r) => ({
      ...r,
      value: String(r.value),
      receivedAt: received.get(r.productId) ?? null,
    }));
  }

  /**
   * Each product's last stock added at the store since the count started: a receiving, or any
   * adjustment that adds units (customer return, box opened, transfer in, Encontrado, …). Not the
   * count's own corrections, nor the batch that covers a sale with no stock (it sells at once).
   */
  private async stockAddedDuringCount(id: string, locationId: string): Promise<Map<string, Date>> {
    const rows = await this.prisma.$queryRaw<Array<{ productId: string; at: Date }>>`
      WITH count AS (SELECT "startedAt" FROM "StockCount" WHERE id = ${id} AND "locationId" = ${locationId})
      SELECT "productId", max(at) AS at FROM (
        SELECT r."productId", r."receivedAt" AS at FROM "InventoryReceiving" r, count
         WHERE r."locationId" = ${locationId} AND r."receivedAt" >= count."startedAt"
        UNION ALL
        SELECT a."productId", a."adjustedAt" FROM "InventoryAdjustment" a, count
         WHERE a."locationId" = ${locationId} AND a."adjustedAt" >= count."startedAt"
           AND a.quantity > 0 AND a.type NOT IN ('OPENING_COUNT', 'AUTO_SALE_COVER')
      ) added
      GROUP BY 1`;
    return new Map(rows.map((r) => [r.productId, r.at]));
  }

  /**
   * Each product counted as 0, one at a time, so one failure doesn't stop the rest. A product
   * that got stock during the count is skipped unless includeReceived: its new units are on the shelf.
   */
  async zero(id: string, locationId: string, productIds: string[], countedBy: string, { includeReceived = false } = {}) {
    // Each product is a transaction plus a Square call: a store's whole list in one
    // request would outlast the app's 60 s timeout while the server kept zeroing.
    if (productIds.length > 100) throw new BadRequestException('Envía como máximo 100 productos por solicitud');
    const results: Array<{ productId: string; ok: boolean; code?: 'ALREADY_COUNTED' | 'RECEIVED_DURING_COUNT'; error?: string }> = [];
    const received = includeReceived ? new Map() : await this.stockAddedDuringCount(id, locationId);
    for (const productId of productIds) {
      if (received.has(productId)) {
        results.push({ productId, ok: false, code: 'RECEIVED_DURING_COUNT', error: 'Entró existencia durante el conteo: cuéntalo antes de ponerlo en 0' });
        continue;
      }
      try {
        await this.recordCount(id, {
          locationId,
          productId,
          countedQuantity: 0,
          countedBy,
          onlyIfUncounted: true,
        });
        results.push({ productId, ok: true });
      } catch (error) {
        results.push({
          productId,
          ok: false,
          // Stable for the app to show as skipped (it doesn't branch on message text).
          ...(error instanceof AlreadyCountedError && { code: 'ALREADY_COUNTED' as const }),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }
}
