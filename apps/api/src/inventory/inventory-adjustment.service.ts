import { Injectable, Logger, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { endOfBusinessDay, expiryDayStart } from './business-date';
import { Prisma, AdjustmentType } from '@prisma/client';
import { SquareClient } from 'square';
import { createSquareClient } from '../square/square-client';
import { findSquareVariationId, sendInventoryChanges } from './square-sync';
import { assertCutOver } from './cutover-gate';
import { assertSoldAtLocation } from './sold-at-location';
import { listLimit } from './list-limit';
import { afterCursor, employeeNames, parseMovementCursor } from './movement-list';

// ============================================================================
// Types
// ============================================================================

/** Reason and notes fit what staff screens show: 500 characters each. */
export function assertNoteLengths(reason?: string | null, notes?: string | null): void {
  if ((reason?.length ?? 0) > 500 || (notes?.length ?? 0) > 500) {
    throw new BadRequestException('El motivo y las notas deben tener 500 caracteres o menos');
  }
}

interface CreateAdjustmentInput {
  locationId: string;
  productId: string;
  type: AdjustmentType;
  quantity: number; // Positive = add, Negative = remove
  reason?: string;
  notes?: string;
  unitCost?: number; // Additions only (falls back to the last known cost); removals always use FIFO
  effectiveDate?: Date;
  adjustedBy?: string;
  syncToSquare?: boolean; // Whether to sync this adjustment to Square
  clientRequestId?: string; // Dedup key for offline-queue replay (iOS)
  stockCountId?: string; // Set by a Conteo only, never from a request body
  skipExpiredLots?: boolean; // Removals: take from lots not yet expired only (a box opened by a sale)
  expiryDate?: Date; // Additions only: the new batch's caducidad (break-bulk carries the boxes')
}

/** A count correction by the total counted on the shelf; the server derives the change. */
type CountedCorrectionInput = Omit<CreateAdjustmentInput, 'type' | 'quantity'> & {
  type: 'COUNT_CORRECTION';
  countedQuantity: number;
  quantity?: number; // Ignored: a client's change was computed from a stock snapshot
};

interface AdjustmentResult {
  /** Set when this answers a repeated clientRequestId: nothing was applied by this call. */
  replayed?: true;
  adjustment: {
    id: string;
    type: AdjustmentType;
    quantity: number;
    unitCost: string;
    totalCost: string;
    reason: string | null;
    notes: string | null;
    adjustedAt: Date;
    effectiveDate: Date;
  };
  inventoryImpact: {
    previousTotal: number;
    newTotal: number;
    batchesConsumed?: number; // For negative adjustments
    batchCreated?: string; // For positive adjustments
  };
  consumptions?: Array<{
    inventoryId: string;
    quantity: number;
    unitCost: string;
  }>;
  squareSync?: {
    synced: boolean;
    error?: string;
  };
}

interface ConsumedBatch {
  batchId: string;
  quantityConsumed: number;
  unitCost: Prisma.Decimal;
  costContribution: Prisma.Decimal;
}

// ============================================================================
// Service
// ============================================================================

@Injectable()
export class InventoryAdjustmentService {
  private readonly logger = new Logger(InventoryAdjustmentService.name);
  private squareClient: SquareClient | null = null;

  constructor(private readonly prisma: PrismaService) {}

  // --------------------------------------------------------------------------
  // Square Client
  // --------------------------------------------------------------------------
  private getSquareClient(): SquareClient | null {
    return (this.squareClient ??= createSquareClient());
  }

  // --------------------------------------------------------------------------
  // Square Inventory Sync
  // --------------------------------------------------------------------------
  private async syncToSquare(
    adjustmentId: string,
    locationId: string,
    productId: string,
    quantityChange: number,
    adjustmentType: string
  ): Promise<{ synced: boolean; error?: string }> {
    // A transfer's legs aren't pushed one by one: receiving the transfer sends
    // Square a single cross-location move (TransferService.syncReceiveToSquare),
    // so the shipment never shows up as waste. No error, so nothing offers a retry.
    if (adjustmentType === 'TRANSFER_OUT' || adjustmentType === 'TRANSFER_IN') {
      return { synced: false };
    }

    const client = this.getSquareClient();
    if (!client) {
      return { synced: false, error: 'Square client not configured' };
    }

    try {
      const location = await this.prisma.location.findUnique({
        where: { id: locationId },
        select: { squareId: true },
      });

      if (!location?.squareId) {
        return { synced: false, error: 'Location not linked to Square' };
      }

      const catalogObjectId = await findSquareVariationId(this.prisma, productId, locationId);
      if (!catalogObjectId) {
        return { synced: false, error: 'Product not mapped to Square catalog' };
      }

      // Square's state transitions (Inventory API "Supported state transitions"):
      // - UNLINKED_RETURN → IN_STOCK: a customer return
      // - NONE → IN_STOCK: any other stock added (found, loose units, count up)
      // - IN_STOCK → NONE: boxes broken into loose units, or a Conteo inicial
      //   down (migration stock that was never there) — removed from
      //   tracking, not lost, so they stay out of Square's waste reports
      // - IN_STOCK → WASTE: damage, theft, expired, write-off, count down
      let fromState: 'NONE' | 'IN_STOCK' | 'UNLINKED_RETURN';
      let toState: 'IN_STOCK' | 'WASTE' | 'NONE';
      if (quantityChange > 0) {
        fromState = adjustmentType === 'RETURN' ? 'UNLINKED_RETURN' : 'NONE';
        toState = 'IN_STOCK';
      } else {
        fromState = 'IN_STOCK';
        toState = adjustmentType === 'BREAK_BULK_OUT' || adjustmentType === 'OPENING_COUNT' ? 'NONE' : 'WASTE';
      }

      this.logger.log(`[SQUARE_SYNC] Syncing adjustment: catalogObjectId=${catalogObjectId}, locationId=${location.squareId}, quantity=${Math.abs(quantityChange)}, ${fromState} → ${toState}, type=${adjustmentType}`);
      
      return await sendInventoryChanges(client, {
        // Keyed on the adjustment record itself (not randomUUID()) so a
        // retry (retrySquareSync) replays the same key — Square returns the
        // original result instead of double-applying the stock change.
        idempotencyKey: adjustmentId,
        changes: [
          {
            type: 'ADJUSTMENT',
            adjustment: {
              catalogObjectId,
              // Same location on both sides: it changes state, not place.
              fromLocationId: location.squareId,
              toLocationId: location.squareId,
              quantity: Math.abs(quantityChange).toString(),
              fromState,
              toState,
              occurredAt: new Date().toISOString(),
              referenceId: `adjustment-${adjustmentType}-${adjustmentId}`,
            },
          },
        ],
      }, this.logger, 'adjustment');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(`[SQUARE_SYNC] Failed to sync to Square: ${errorMessage}`);
      return { synced: false, error: errorMessage };
    }
  }

  // --------------------------------------------------------------------------
  // Main adjustment method
  // --------------------------------------------------------------------------
  /**
   * Given the caller's transaction `tx`, everything runs inside it and Square
   * isn't called: the caller syncs (`syncCommitted(id)`) once its transaction commits.
   */
  async createAdjustment(input: CreateAdjustmentInput | CountedCorrectionInput, tx?: Prisma.TransactionClient): Promise<AdjustmentResult> {
    if ('countedQuantity' in input && input.countedQuantity != null) {
      return this.createCountedCorrection(input, tx);
    }
    input = input as CreateAdjustmentInput;
    const db = tx ?? this.prisma;
    this.logger.log(`[ADJUSTMENT] Creating ${input.type} adjustment for product ${input.productId} at location ${input.locationId}, qty: ${input.quantity}`);

    // Validate input — the controller's DTO is a plain interface, so nothing
    // has checked the runtime types of what the client sent.
    if (!Number.isInteger(input.quantity) || input.quantity === 0) {
      throw new BadRequestException('La cantidad debe ser un número entero distinto de cero');
    }
    if (input.unitCost != null && !(typeof input.unitCost === 'number' && input.unitCost >= 0)) {
      throw new BadRequestException('El costo unitario debe ser cero o mayor');
    }
    if (input.type === 'OTHER' && !input.notes?.trim()) {
      throw new BadRequestException('Escribe una nota para un ajuste de tipo Otro');
    }
    assertNoteLengths(input.reason, input.notes);
    await this.refuseCorrectionDuringOpeningCount(input, db);

    // Idempotent replay: the offline-queue (iOS) may retry a write whose
    // original response was lost after it actually committed. Recognize the
    // client-supplied dedup key and return the existing result instead of
    // applying the delta twice.
    if (input.clientRequestId) {
      const existing = await this.findByClientRequestId(input, db);
      if (existing) {
        this.logger.log(`[ADJUSTMENT] Duplicate clientRequestId ${input.clientRequestId} — returning existing adjustment ${existing.adjustment.id}`);
        return existing;
      }
    }

    const product = await db.product.findUnique({
      where: { id: input.productId },
    });
    if (!product) {
      throw new NotFoundException(`Product ${input.productId} not found`);
    }

    const location = await db.location.findUnique({
      where: { id: input.locationId },
    });
    if (!location) {
      throw new NotFoundException(`Location ${input.locationId} not found`);
    }

    // A positive adjustment's batch is received at effectiveDate, so a future
    // date would park it at the back of the FIFO line. Past dates are fine.
    // End of today in Mexico City, so a date-only "today", parsed as noon,
    // still passes in the morning.
    const endOfToday = endOfBusinessDay();
    if (input.effectiveDate && input.effectiveDate > endOfToday) {
      throw new BadRequestException('La fecha del ajuste no puede ser futura');
    }

    await assertCutOver(db, input.locationId, input.effectiveDate);

    try {
      if (input.quantity < 0) {
        return await this.processNegativeAdjustment(input, tx);
      }
      assertSoldAtLocation(product, input.locationId);

      const currentInventory = await db.inventory.aggregate({
        where: {
          productId: input.productId,
          locationId: input.locationId,
          quantity: { gt: 0 },
        },
        _sum: { quantity: true },
      });
      return await this.processPositiveAdjustment(input, currentInventory._sum.quantity || 0, tx);
    } catch (error) {
      // Two copies of the same replay raced past the lookup above; the loser's
      // insert hits the unique dedup key and its transaction rolled back.
      // (meta.target's shape varies with the driver adapter, so look the key up instead.)
      if (input.clientRequestId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.findByClientRequestId(input);
        if (existing) return existing;
      }
      throw error;
    }
  }

  /**
   * The change is the counted total minus the stock on hand now, not a client's
   * snapshot of it. Replays are matched first: once the first copy applied,
   * stock already equals the count.
   */
  private async createCountedCorrection(input: CountedCorrectionInput, tx?: Prisma.TransactionClient): Promise<AdjustmentResult> {
    const { countedQuantity, quantity: _ignored, ...rest } = input;
    if (!Number.isInteger(countedQuantity) || countedQuantity < 0) {
      throw new BadRequestException('El conteo debe ser un número entero de cero o más');
    }
    await this.refuseCorrectionDuringOpeningCount(input, tx ?? this.prisma);
    if (rest.clientRequestId) {
      const existing = await this.findByClientRequestId(rest);
      if (existing) return existing;
    }

    const result = await this.inTransaction(tx, async (tx) => {
      const change = countedQuantity - (await this.lockedStock(tx, rest.productId, rest.locationId));
      // A copy of this request may have committed while this one waited for the lock.
      if (rest.clientRequestId) {
        const existing = await this.findByClientRequestId(rest, tx);
        if (existing) return existing;
      }
      if (change === 0) {
        throw new BadRequestException('El conteo coincide con el inventario actual; no hay nada que ajustar');
      }
      return this.createAdjustment({ ...rest, quantity: change }, tx);
    });
    // Inside a transaction createAdjustment leaves Square to the caller.
    if (rest.syncToSquare && !tx && !result.replayed) {
      result.squareSync = await this.syncCommitted(result.adjustment.id);
    }
    return result;
  }

  // --------------------------------------------------------------------------
  // Negative adjustment (consume inventory via FIFO)
  // --------------------------------------------------------------------------
  private async processNegativeAdjustment(input: CreateAdjustmentInput, callerTx?: Prisma.TransactionClient): Promise<AdjustmentResult> {
    const quantityToRemove = Math.abs(input.quantity);
    const consumedBatches: ConsumedBatch[] = [];
    let totalCost = new Prisma.Decimal(0);
    let previousTotal = 0;

    // Batches are read and decremented in the same transaction, and each
    // decrement only applies if the batch still holds that much — a sale or
    // another adjustment taking the same stock in between rolls this back
    // instead of driving the batch negative.
    const result = await this.inTransaction(callerTx, async (tx) => {
      // Get inventory batches (FIFO order - oldest first)
      const batches = await tx.inventory.findMany({
        where: {
          productId: input.productId,
          locationId: input.locationId,
          quantity: { gt: 0 },
        },
        orderBy: { receivedAt: 'asc' },
      });

      previousTotal = batches.reduce((sum, b) => sum + b.quantity, 0);
      // What can be taken: all of it, unless expired lots are to be left.
      const expiredBefore = expiryDayStart(1);
      const usable = input.skipExpiredLots ? batches.filter((b) => !b.expiryDate || b.expiryDate >= expiredBefore) : batches;
      const available = usable.reduce((sum, b) => sum + b.quantity, 0);
      if (quantityToRemove > available) {
        throw new BadRequestException({
          success: false,
          code: 'INSUFFICIENT_STOCK',
          message: `No hay suficientes existencias: se pidieron ${quantityToRemove} y hay ${available}`,
          productId: input.productId,
          requested: quantityToRemove,
          available,
        });
      }

      // Calculate FIFO consumption
      let remainingToConsume = quantityToRemove;
      for (const batch of usable) {
        if (remainingToConsume <= 0) break;

        const quantityFromBatch = Math.min(batch.quantity, remainingToConsume);
        const costContribution = batch.unitCost.mul(quantityFromBatch);

        consumedBatches.push({
          batchId: batch.id,
          quantityConsumed: quantityFromBatch,
          unitCost: batch.unitCost,
          costContribution,
        });

        totalCost = totalCost.add(costContribution);
        remainingToConsume -= quantityFromBatch;
      }

      const weightedUnitCost = totalCost.div(quantityToRemove);

      // 1. Create the adjustment record
      const adjustment = await tx.inventoryAdjustment.create({
        data: {
          locationId: input.locationId,
          productId: input.productId,
          type: input.type,
          quantity: input.quantity, // Negative value
          reason: input.reason,
          notes: input.notes,
          // Always FIFO: a client-supplied cost would disagree with totalCost.
          unitCost: weightedUnitCost,
          totalCost: totalCost,
          effectiveDate: input.effectiveDate || new Date(),
          adjustedBy: input.adjustedBy,
          clientRequestId: input.clientRequestId,
          stockCountId: input.stockCountId,
        },
      });

      // 2. Deduct from inventory batches
      for (const consumed of consumedBatches) {
        const { count } = await tx.inventory.updateMany({
          where: { id: consumed.batchId, quantity: { gte: consumed.quantityConsumed } },
          data: {
            quantity: { decrement: consumed.quantityConsumed },
          },
        });
        if (count === 0) {
          throw new ConflictException('Las existencias cambiaron mientras se registraba el ajuste. Inténtalo de nuevo.');
        }
      }

      // 3. Create consumption records for audit trail
      await tx.inventoryConsumption.createMany({
        data: consumedBatches.map((c) => ({
          inventoryId: c.batchId,
          adjustmentId: adjustment.id,
          quantity: c.quantityConsumed,
          unitCost: c.unitCost,
          totalCost: c.costContribution,
        })),
      });

      return adjustment;
    });

    this.logger.log(
      `[ADJUSTMENT] Negative adjustment ${result.id}: removed ${quantityToRemove} units from ${consumedBatches.length} batches, total cost ${totalCost.toString()}`
    );

    const squareSync = input.syncToSquare && !callerTx ? await this.recordSquareSync(result) : undefined;

    return {
      adjustment: {
        id: result.id,
        type: result.type,
        quantity: result.quantity,
        unitCost: result.unitCost.toString(),
        totalCost: result.totalCost.toString(),
        reason: result.reason,
        notes: result.notes,
        adjustedAt: result.adjustedAt,
        effectiveDate: result.effectiveDate,
      },
      inventoryImpact: {
        previousTotal,
        newTotal: previousTotal - quantityToRemove,
        batchesConsumed: consumedBatches.length,
      },
      consumptions: consumedBatches.map((c) => ({
        inventoryId: c.batchId,
        quantity: c.quantityConsumed,
        unitCost: c.unitCost.toString(),
      })),
      squareSync,
    };
  }

  // --------------------------------------------------------------------------
  // Positive adjustment (create new inventory batch)
  // --------------------------------------------------------------------------
  private async processPositiveAdjustment(
    input: CreateAdjustmentInput,
    previousTotal: number,
    callerTx?: Prisma.TransactionClient
  ): Promise<AdjustmentResult> {
    // Unit cost is required for positive adjustments; fall back to the last known
    // cost (a looked-up 0 is no cost — only the caller can say an item is free)
    const unitCostValue = input.unitCost ?? ((await this.getLastKnownCost(input.productId, input.locationId, callerTx)) || null);
    if (unitCostValue == null) {
      // The code lets the app reveal its cost field instead of matching this text.
      throw new BadRequestException({
        success: false,
        code: 'UNIT_COST_REQUIRED',
        message: 'Indica el costo unitario: este producto no tiene un costo anterior registrado.',
      });
    }
    const unitCost = new Prisma.Decimal(unitCostValue);
    const totalCost = unitCost.mul(input.quantity);

    const result = await this.inTransaction(callerTx, async (tx) => {
      // 1. Create new inventory batch
      const inventoryBatch = await tx.inventory.create({
        data: {
          locationId: input.locationId,
          productId: input.productId,
          quantity: input.quantity,
          receivedAt: input.effectiveDate || new Date(),
          unitCost,
          source: 'ADJUSTMENT',
          expiryDate: input.expiryDate,
        },
      });

      // 2. Create adjustment record (with reference to created batch)
      const adjustment = await tx.inventoryAdjustment.create({
        data: {
          locationId: input.locationId,
          productId: input.productId,
          type: input.type,
          quantity: input.quantity,
          reason: input.reason,
          notes: input.notes,
          unitCost,
          totalCost: totalCost,
          createdBatchId: inventoryBatch.id,
          effectiveDate: input.effectiveDate || new Date(),
          adjustedBy: input.adjustedBy,
          clientRequestId: input.clientRequestId,
          stockCountId: input.stockCountId,
        },
      });

      return { adjustment, inventoryBatch };
    });

    this.logger.log(
      `[ADJUSTMENT] Positive adjustment ${result.adjustment.id}: added ${input.quantity} units as batch ${result.inventoryBatch.id}, cost ${totalCost.toString()}`
    );

    const squareSync = input.syncToSquare && !callerTx ? await this.recordSquareSync(result.adjustment) : undefined;

    return {
      adjustment: {
        id: result.adjustment.id,
        type: result.adjustment.type,
        quantity: result.adjustment.quantity,
        unitCost: result.adjustment.unitCost.toString(),
        totalCost: result.adjustment.totalCost.toString(),
        reason: result.adjustment.reason,
        notes: result.adjustment.notes,
        adjustedAt: result.adjustment.adjustedAt,
        effectiveDate: result.adjustment.effectiveDate,
      },
      inventoryImpact: {
        previousTotal,
        newTotal: previousTotal + input.quantity,
        batchCreated: result.inventoryBatch.id,
      },
      squareSync,
    };
  }

  // --------------------------------------------------------------------------
  // Retry Square sync
  // --------------------------------------------------------------------------

  /** First send of an adjustment committed in a transaction (count correction, break-bulk). */
  async syncCommitted(adjustmentId: string): Promise<{ synced: boolean; error?: string }> {
    return this.recordSquareSync(await this.prisma.inventoryAdjustment.findUniqueOrThrow({ where: { id: adjustmentId } }));
  }

  /**
   * Resends an adjustment whose Square sync failed. Only a recorded failure is
   * retried, as with transfers: one never sent (or sent before results were
   * recorded) may already be in Square.
   */
  async retrySquareSync(adjustmentId: string): Promise<{ synced: boolean; error?: string }> {
    const adjustment = await this.prisma.inventoryAdjustment.findUnique({
      where: { id: adjustmentId },
    });

    if (!adjustment) {
      throw new NotFoundException(`Adjustment ${adjustmentId} not found`);
    }

    if (adjustment.squareSynced) {
      return { synced: true };
    }
    if (adjustment.type === 'TRANSFER_OUT' || adjustment.type === 'TRANSFER_IN') {
      throw new BadRequestException('Transfer adjustments sync to Square when the transfer is received, not one by one');
    }
    if (!adjustment.squareSyncError) {
      throw new BadRequestException('Este ajuste no tiene un envío fallido a Square que reintentar');
    }
    return this.recordSquareSync(adjustment);
  }

  /** Pushes a committed adjustment to Square and records the outcome on it. */
  private async recordSquareSync(adjustment: {
    id: string; locationId: string; productId: string; quantity: number; type: AdjustmentType; stockCountId?: string | null;
  }): Promise<{ synced: boolean; error?: string }> {
    const result = await this.syncToSquare(
      adjustment.id,
      adjustment.locationId,
      adjustment.productId,
      adjustment.quantity,
      // A count's adjustment is a count to Square even once retyped to affect profit:
      // a retry must send the same move, not waste.
      adjustment.stockCountId ? 'OPENING_COUNT' : adjustment.type
    );
    await this.prisma.inventoryAdjustment.update({
      where: { id: adjustment.id },
      data: {
        squareSynced: result.synced,
        squareSyncedAt: result.synced ? new Date() : null,
        squareSyncError: result.error || null,
      },
    });
    return result;
  }

  // --------------------------------------------------------------------------
  // Helper methods
  // --------------------------------------------------------------------------

  /**
   * A product's stock at a store, locking its batches until `tx` commits, so a
   * sale waits instead of landing between this read and the count's write, where
   * it would be counted in the stock read here and again when it decrements.
   */
  async lockedStock(tx: Prisma.TransactionClient, productId: string, locationId: string): Promise<number> {
    // Row locks alone miss a batch another count inserted while this one waited
    // (and lock nothing at 0 stock), so two counts would both add: counts of the
    // same product at the same store take turns on this lock.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`count:${productId}:${locationId}`}))`;
    const batches = await tx.$queryRaw<Array<{ quantity: number }>>`
      SELECT quantity FROM "Inventory"
      WHERE "productId" = ${productId} AND "locationId" = ${locationId} AND quantity > 0
      FOR UPDATE`;
    return batches.reduce((sum, b) => sum + b.quantity, 0);
  }

  /**
   * A client that doesn't know about an open Conteo inicial would book a
   * migration fix as shrinkage; counts at that store go to the open count instead.
   */
  private async refuseCorrectionDuringOpeningCount(input: { type: AdjustmentType | string; locationId: string }, db: Prisma.TransactionClient | PrismaService) {
    if (input.type === 'COUNT_CORRECTION' && (await db.stockCount.findUnique({ where: { openLocationId: input.locationId } }))) {
      throw new ConflictException('Hay un conteo inicial abierto en esta sucursal; registra el conteo ahí');
    }
  }

  /** Runs `fn` in the caller's transaction when there is one, else in a new one. */
  private inTransaction<T>(tx: Prisma.TransactionClient | undefined, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return tx ? fn(tx) : this.prisma.$transaction(fn);
  }

  private async findByClientRequestId(input: Omit<CreateAdjustmentInput, 'quantity'> & { quantity?: number }, db: Prisma.TransactionClient = this.prisma): Promise<AdjustmentResult | null> {
    const existing = await db.inventoryAdjustment.findUnique({
      where: { clientRequestId: input.clientRequestId },
      include: { createdBatch: true, consumptions: true },
    });
    if (!existing) return null;
    // A replay repeats its request exactly. Anything else reusing the key is a
    // client bug — or a probe for another location's adjustment.
    const sameRequest = existing.locationId === input.locationId
      && existing.productId === input.productId
      && existing.type === input.type
      // A counted correction's change is derived, so it has none to compare.
      && (input.quantity === undefined || existing.quantity === input.quantity);
    if (!sameRequest) {
      throw new ConflictException({ success: false, code: 'CLIENT_REQUEST_ID_REUSED', message: 'Esta operación ya se registró con otros datos. Revisa Movimientos antes de repetirla.' });
    }

    const currentTotal = await db.inventory.aggregate({
      where: { productId: existing.productId, locationId: existing.locationId, quantity: { gt: 0 } },
      _sum: { quantity: true },
    });
    const newTotal = currentTotal._sum.quantity || 0;

    return {
      replayed: true,
      adjustment: {
        id: existing.id,
        type: existing.type,
        quantity: existing.quantity,
        unitCost: existing.unitCost.toString(),
        totalCost: existing.totalCost.toString(),
        reason: existing.reason,
        notes: existing.notes,
        adjustedAt: existing.adjustedAt,
        effectiveDate: existing.effectiveDate,
      },
      inventoryImpact: {
        previousTotal: newTotal - existing.quantity,
        newTotal,
        batchesConsumed: existing.consumptions.length || undefined,
        batchCreated: existing.createdBatch?.id,
      },
      consumptions: existing.consumptions.length
        ? existing.consumptions.map((c) => ({
            inventoryId: c.inventoryId,
            quantity: c.quantity,
            unitCost: c.unitCost.toString(),
          }))
        : undefined,
    };
  }

  private async getLastKnownCost(productId: string, locationId: string, tx?: Prisma.TransactionClient): Promise<number | null> {
    const db = tx ?? this.prisma;
    // What this location last actually paid comes first; zero-cost batches
    // (test or uncosted stock) would make the added stock free.
    const lastBatch = await db.inventory.findFirst({
      where: { productId, locationId, unitCost: { gt: 0 } },
      orderBy: { receivedAt: 'desc' },
    });
    if (lastBatch) {
      return Number(lastBatch.unitCost);
    }

    // Then the preferred supplier's list cost
    const supplierProduct = await db.supplierProduct.findFirst({
      where: { productId, isPreferred: true },
      orderBy: { cost: 'desc' },
    });
    if (supplierProduct) {
      return Number(supplierProduct.cost);
    }

    // Try cost approval
    const approval = await db.costApproval.findFirst({
      where: { productId, migrationStatus: 'APPROVED' },
      orderBy: { approvedAt: 'desc' },
    });
    if (approval) {
      return Number(approval.approvedCost);
    }

    return null;
  }

  // --------------------------------------------------------------------------
  // Query methods
  // --------------------------------------------------------------------------

  async getAdjustment(adjustmentId: string) {
    const adjustment = await this.prisma.inventoryAdjustment.findUnique({
      where: { id: adjustmentId },
      include: {
        location: { select: { id: true, name: true } },
        product: { select: { id: true, name: true, sku: true } },
        consumptions: {
          select: {
            inventoryId: true,
            quantity: true,
            unitCost: true,
            totalCost: true,
            consumedAt: true,
          },
        },
        createdBatch: {
          select: { id: true, quantity: true, unitCost: true, receivedAt: true },
        },
      },
    });

    if (!adjustment) {
      throw new NotFoundException(`Adjustment ${adjustmentId} not found`);
    }

    return adjustment;
  }

  async getAdjustmentsByProduct(productId: string, locationId?: string) {
    const rows = await this.prisma.inventoryAdjustment.findMany({
      where: {
        productId,
        ...(locationId && { locationId }),
      },
      include: {
        location: { select: { id: true, name: true } },
        consumptions: {
          select: { inventoryId: true, quantity: true, unitCost: true },
        },
      },
      orderBy: [{ adjustedAt: 'desc' }, { id: 'desc' }],
      take: listLimit(undefined),
    });
    return this.withNames(rows);
  }

  async getAdjustmentsByLocation(locationId: string, options?: {
    startDate?: Date;
    endDate?: Date;
    type?: AdjustmentType;
    limit?: number;
    cursor?: string;
  }) {
    const cursor = parseMovementCursor(options?.cursor);
    const rows = await this.prisma.inventoryAdjustment.findMany({
      where: {
        locationId,
        ...afterCursor(cursor, 'adjustedAt'),
        ...((options?.startDate || options?.endDate) && {
          adjustedAt: {
            ...(options?.startDate && { gte: options.startDate }),
            ...(options?.endDate && { lte: options.endDate }),
          },
        }),
        ...(options?.type && { type: options.type }),
      },
      include: {
        product: { select: { id: true, name: true, sku: true } },
        consumptions: {
          select: { quantity: true, unitCost: true },
        },
      },
      orderBy: [{ adjustedAt: 'desc' }, { id: 'desc' }],
      take: listLimit(options?.limit),
    });
    return this.withNames(rows);
  }

  private async withNames<T extends { adjustedBy: string | null }>(rows: T[]) {
    const nameOf = await employeeNames(this.prisma, rows.map((r) => r.adjustedBy));
    return rows.map((r) => ({ ...r, adjustedByName: nameOf(r.adjustedBy) }));
  }
}
