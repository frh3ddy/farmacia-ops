import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import { Prisma, WalletMovementType, YastasOperationDirection } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// ============================================================================
// Yastás banking-correspondent ledger — OUT operations, wallet transfers,
// settlements, and the read endpoints a future UI needs. IN operations are
// written by the sale worker (apps/worker/src/sale.worker.ts), not here.
// Never touches Sale/SaleItem/InventoryConsumption/FIFO.
// ============================================================================

@Injectable()
export class YastasService {
  constructor(private readonly prisma: PrismaService) {}

  private async getWalletOrThrow(locationId: string) {
    const wallet = await this.prisma.yastasWallet.findUnique({ where: { locationId } });
    if (!wallet) {
      throw new HttpException(
        { success: false, message: `No YastasWallet for location ${locationId} — run the opening-balance cutover first` },
        HttpStatus.NOT_FOUND,
      );
    }
    return wallet;
  }

  /**
   * Books a request once: a resend of `clientRequestId` answers with what the
   * first one recorded, also when both arrive together (the loser of the unique
   * index finds the winner's row). The same id with other data is refused.
   */
  private async once<T>(
    clientRequestId: string | undefined,
    find: (id: string) => Promise<T | null>,
    same: (done: T) => boolean,
    write: () => Promise<T>,
  ): Promise<T> {
    const replay = async () => {
      const done = clientRequestId ? await find(clientRequestId) : null;
      if (done && !same(done)) {
        throw new HttpException(
          { success: false, message: 'Esa solicitud ya se registró con otros datos' },
          HttpStatus.CONFLICT,
        );
      }
      return done;
    };
    const done = await replay();
    if (done) return done;
    try {
      return await write();
    } catch (error) {
      const raced = await replay();
      if (raced) return raced;
      throw error;
    }
  }

  // --------------------------------------------------------------------------
  // Top-up — float added at Yastás.
  // --------------------------------------------------------------------------
  async recordLoad(input: { locationId: string; amount: number; createdBy: string; clientRequestId?: string }) {
    if (!(Number(input.amount) > 0)) {
      throw new HttpException(
        { success: false, message: 'El monto debe ser mayor que cero' },
        HttpStatus.BAD_REQUEST,
      );
    }
    const amount = new Prisma.Decimal(input.amount);

    return this.once(
      input.clientRequestId,
      (clientRequestId) => this.prisma.walletMovement.findUnique({ where: { clientRequestId }, include: { wallet: true } }),
      (done) => done.wallet.locationId === input.locationId && done.amount.eq(amount),
      async () => {
        const wallet = await this.prisma.yastasWallet.findFirst({
          where: { locationId: input.locationId, movements: { some: { type: WalletMovementType.OPENING_BALANCE } } },
        });
        if (!wallet) {
          throw new HttpException(
            { success: false, message: 'Esta sucursal todavía no tiene saldo inicial de Yastás' },
            HttpStatus.NOT_FOUND,
          );
        }
        return this.prisma.$transaction(async (tx) => {
          const movement = await tx.walletMovement.create({
            data: {
              walletId: wallet.id,
              type: WalletMovementType.LOAD,
              amount,
              createdBy: input.createdBy,
              clientRequestId: input.clientRequestId || null, // "" is no id
            },
          });
          const updated = await tx.yastasWallet.update({ where: { id: wallet.id }, data: { balance: { increment: amount } } });
          return { ...movement, wallet: updated };
        });
      },
    );
  }

  /** What moved a store's balance, newest first. */
  async listMovements(locationId: string) {
    return this.prisma.walletMovement.findMany({
      where: { wallet: { locationId } },
      include: { transfer: { select: { fromLocationId: true, toLocationId: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  // --------------------------------------------------------------------------
  // Opening balance cutover — one-time per location, go-live seed. Mirrors
  // scripts/seed-yastas-opening-balance.ts; refuses a second OPENING_BALANCE
  // movement for the same wallet (app-enforced, not a DB constraint).
  // --------------------------------------------------------------------------
  async setOpeningBalance(locationId: string, amount: number) {
    if (!(Number(amount) >= 0) || amount === null) {
      throw new HttpException(
        { success: false, message: 'El monto no puede ser negativo' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const location = await this.prisma.location.findUnique({ where: { id: locationId } });
    if (!location) {
      throw new HttpException(
        { success: false, message: `Location ${locationId} not found` },
        HttpStatus.NOT_FOUND,
      );
    }

    const existingWallet = await this.prisma.yastasWallet.findUnique({ where: { locationId } });
    if (existingWallet) {
      const existingOpening = await this.prisma.walletMovement.findFirst({
        where: { walletId: existingWallet.id, type: WalletMovementType.OPENING_BALANCE },
      });
      if (existingOpening) {
        throw new HttpException(
          { success: false, message: `${location.name} ya tiene un saldo inicial (${existingOpening.id}); no se puede registrar otro` },
          HttpStatus.CONFLICT,
        );
      }
    }

    const decimalAmount = new Prisma.Decimal(amount);
    return this.prisma.$transaction(async (tx) => {
      const wallet = await tx.yastasWallet.upsert({
        where: { locationId },
        create: { locationId, balance: decimalAmount },
        update: { balance: decimalAmount },
      });
      await tx.walletMovement.create({
        data: { walletId: wallet.id, type: WalletMovementType.OPENING_BALANCE, amount: decimalAmount },
      });
      return wallet;
    });
  }

  // --------------------------------------------------------------------------
  // OUT operation — cash handed to the client, never touches Square.
  // --------------------------------------------------------------------------
  async recordOutOperation(input: {
    locationId: string;
    employeeId: string;
    faceAmount: number;
    yastasReceiptRef?: string;
    clientRequestId?: string;
  }) {
    if (!input.faceAmount || input.faceAmount <= 0) {
      throw new HttpException(
        { success: false, message: 'El monto debe ser mayor que cero' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const faceAmount = new Prisma.Decimal(input.faceAmount);

    return this.once(
      input.clientRequestId,
      async (clientRequestId) => {
        const operation = await this.prisma.yastasOperation.findUnique({ where: { clientRequestId } });
        return operation && { operation, wallet: await this.getWalletOrThrow(operation.locationId) };
      },
      ({ operation }) =>
        operation.locationId === input.locationId && operation.faceAmount.eq(faceAmount) &&
        (operation.yastasReceiptRef ?? null) === (input.yastasReceiptRef ?? null),
      async () => {
        const wallet = await this.getWalletOrThrow(input.locationId);
        return this.prisma.$transaction(async (tx) => {
          const operation = await tx.yastasOperation.create({
            data: {
              employeeId: input.employeeId,
              locationId: input.locationId,
              direction: YastasOperationDirection.OUT,
              faceAmount,
              yastasReceiptRef: input.yastasReceiptRef,
              clientRequestId: input.clientRequestId || null, // "" is no id
            },
          });
          await tx.walletMovement.create({
            data: {
              walletId: wallet.id,
              type: WalletMovementType.OPERATION_CREDIT,
              amount: faceAmount,
              relatedOperationId: operation.id,
              createdBy: input.employeeId,
            },
          });
          const updatedWallet = await tx.yastasWallet.update({
            where: { id: wallet.id },
            data: { balance: { increment: faceAmount } },
          });
          return { operation, wallet: updatedWallet };
        });
      },
    );
  }

  // --------------------------------------------------------------------------
  // Wallet transfer — instant, both movements posted atomically.
  // --------------------------------------------------------------------------
  async createWalletTransfer(input: {
    fromLocationId: string;
    toLocationId: string;
    amount: number;
    createdBy: string;
    clientRequestId?: string;
  }) {
    if (input.fromLocationId === input.toLocationId) {
      throw new HttpException(
        { success: false, message: 'La sucursal de origen y la de destino deben ser distintas' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!input.amount || input.amount <= 0) {
      throw new HttpException(
        { success: false, message: 'El monto debe ser mayor que cero' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const amount = new Prisma.Decimal(input.amount);

    return this.once(
      input.clientRequestId,
      (clientRequestId) => this.prisma.yastasWalletTransfer.findUnique({ where: { clientRequestId } }),
      (done) => done.fromLocationId === input.fromLocationId && done.toLocationId === input.toLocationId && done.amount.eq(amount),
      async () => {
        const [fromWallet, toWallet] = await Promise.all([
          this.getWalletOrThrow(input.fromLocationId),
          this.getWalletOrThrow(input.toLocationId),
        ]);
        return this.prisma.$transaction(async (tx) => {
          const transfer = await tx.yastasWalletTransfer.create({
            data: {
              fromLocationId: input.fromLocationId,
              toLocationId: input.toLocationId,
              amount,
              createdBy: input.createdBy,
              clientRequestId: input.clientRequestId || null, // "" is no id
            },
          });
          // The balance is checked by the write itself, so two transfers can't both spend it.
          const { count } = await tx.yastasWallet.updateMany({
            where: { id: fromWallet.id, balance: { gte: amount } },
            data: { balance: { decrement: amount } },
          });
          if (count === 0) {
            throw new HttpException(
              { success: false, message: 'No hay saldo suficiente en la sucursal de origen' },
              HttpStatus.BAD_REQUEST,
            );
          }
          await tx.yastasWallet.update({ where: { id: toWallet.id }, data: { balance: { increment: amount } } });
          await tx.walletMovement.create({
            data: {
              walletId: fromWallet.id,
              type: WalletMovementType.TRANSFER_OUT,
              amount: amount.neg(),
              relatedTransferId: transfer.id,
              createdBy: input.createdBy,
            },
          });
          await tx.walletMovement.create({
            data: {
              walletId: toWallet.id,
              type: WalletMovementType.TRANSFER_IN,
              amount,
              relatedTransferId: transfer.id,
              createdBy: input.createdBy,
            },
          });
          return transfer;
        });
      },
    );
  }

  // --------------------------------------------------------------------------
  // Settlements — manual entry, no importer for v1.
  // --------------------------------------------------------------------------
  async createSettlement(input: {
    locationId: string;
    periodStart: Date;
    periodEnd: Date;
    amountEarned: number;
    notes?: string;
    createdBy?: string;
    clientRequestId?: string;
  }) {
    const amountEarned = new Prisma.Decimal(input.amountEarned);
    return this.once(
      input.clientRequestId,
      (clientRequestId) => this.prisma.yastasSettlement.findUnique({ where: { clientRequestId } }),
      (done) =>
        done.locationId === input.locationId && done.amountEarned.eq(amountEarned) &&
        done.periodStart.getTime() === input.periodStart.getTime() && done.periodEnd.getTime() === input.periodEnd.getTime() &&
        (done.notes ?? null) === (input.notes ?? null),
      () =>
        this.prisma.yastasSettlement.create({
          data: {
            locationId: input.locationId,
            periodStart: input.periodStart,
            periodEnd: input.periodEnd,
            amountEarned,
            notes: input.notes,
            createdBy: input.createdBy,
            clientRequestId: input.clientRequestId || null, // "" is no id
          },
        }),
    );
  }

  async updateSettlement(
    id: string,
    updates: { status?: 'PROVISIONAL' | 'CONFIRMED'; reportedAt?: Date; paidAt?: Date },
    assertAccess: (locationId: string) => void = () => {},
  ) {
    const existing = await this.prisma.yastasSettlement.findUnique({ where: { id } });
    if (!existing) {
      throw new HttpException(
        { success: false, message: `Settlement ${id} not found` },
        HttpStatus.NOT_FOUND,
      );
    }
    assertAccess(existing.locationId);
    return this.prisma.yastasSettlement.update({ where: { id }, data: updates });
  }

  // --------------------------------------------------------------------------
  // Read endpoints — minimal, unblock a future screen.
  // --------------------------------------------------------------------------
  async getWallet(locationId: string) {
    const wallet = await this.getWalletOrThrow(locationId);
    return { locationId: wallet.locationId, balance: wallet.balance, updatedAt: wallet.updatedAt };
  }

  async listOperations(filter: {
    locationId?: string;
    employeeId?: string;
    direction?: YastasOperationDirection;
    startDate?: Date;
    endDate?: Date;
  }) {
    const where: Prisma.YastasOperationWhereInput = {
      ...(filter.locationId && { locationId: filter.locationId }),
      ...(filter.employeeId && { employeeId: filter.employeeId }),
      ...(filter.direction && { direction: filter.direction }),
      ...((filter.startDate || filter.endDate) && {
        occurredAt: {
          ...(filter.startDate && { gte: filter.startDate }),
          ...(filter.endDate && { lte: filter.endDate }),
        },
      }),
    };
    return this.prisma.yastasOperation.findMany({ where, orderBy: { occurredAt: 'desc' }, take: 200 });
  }

  async listSettlements(locationId?: string) {
    return this.prisma.yastasSettlement.findMany({
      where: { ...(locationId && { locationId }) },
      orderBy: { periodStart: 'desc' },
      take: 100,
    });
  }
}
