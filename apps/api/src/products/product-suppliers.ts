/**
 * A product's suppliers as set by hand: which one is preferred, and a quoted
 * price saved without receiving anything. Neither touches stock or lot costs.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

const refuse = (code: string, message: string) => ({ success: false, code, message });

/** A mark and a receiving of the same product take turns deciding who is preferred. */
export async function lockPreference(tx: Prisma.TransactionClient, productId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`preferred:${productId}`}))`;
}

/** The mark stays through receivings from other suppliers until cleared. */
export async function markPreferredSupplier(prisma: PrismaService, productId: string, supplierId: string): Promise<void> {
  if (typeof supplierId !== 'string' || !supplierId) throw new BadRequestException(refuse('SUPPLIER_REQUIRED', 'Elige un proveedor'));
  await prisma.$transaction(async (tx) => {
    const listed = await tx.supplierProduct.findUnique({ where: { supplierId_productId: { supplierId, productId } } });
    const supplier = await tx.supplier.findUnique({ where: { id: supplierId }, select: { isActive: true } });
    if (supplier && !supplier.isActive) throw new BadRequestException(refuse('SUPPLIER_INACTIVE', 'Ese proveedor está inactivo'));
    if (!listed) throw new NotFoundException(refuse('SUPPLIER_NOT_LISTED', 'Ese proveedor no está en este producto'));
    await preferByHand(tx, productId, supplierId);
  });
}

export async function preferByHand(tx: Prisma.TransactionClient, productId: string, supplierId: string): Promise<void> {
  await lockPreference(tx, productId);
  await tx.supplierProduct.updateMany({ where: { productId }, data: { isPreferred: false, preferredByHand: false } });
  await tx.supplierProduct.updateMany({ where: { productId, supplierId }, data: { isPreferred: true, preferredByHand: true } });
}

/** It stays preferred; the next receiving from someone else moves it again. */
export async function clearPreferredSupplier(prisma: PrismaService, productId: string): Promise<void> {
  await prisma.supplierProduct.updateMany({ where: { productId }, data: { preferredByHand: false } });
}

/** Adds the supplier to the product with their price, or replaces the price of one already listed. */
export async function addSupplierQuote(prisma: PrismaService, productId: string, supplierId: string, cost: number): Promise<void> {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) {
    throw new BadRequestException(refuse('INVALID_COST', 'El costo debe ser mayor que cero'));
  }
  if (typeof supplierId !== 'string' || !supplierId) throw new BadRequestException(refuse('SUPPLIER_REQUIRED', 'Elige un proveedor'));
  const [product, supplier] = await Promise.all([
    prisma.product.findUnique({ where: { id: productId }, select: { id: true } }),
    prisma.supplier.findUnique({ where: { id: supplierId }, select: { isActive: true } }),
  ]);
  if (!product) throw new NotFoundException(refuse('PRODUCT_NOT_FOUND', 'Producto no encontrado'));
  if (!supplier) throw new NotFoundException(refuse('SUPPLIER_NOT_FOUND', 'Proveedor no encontrado'));
  if (!supplier.isActive) throw new BadRequestException(refuse('SUPPLIER_INACTIVE', 'Ese proveedor está inactivo'));

  const key = { supplierId, productId };
  const price = new Prisma.Decimal(cost);
  await prisma.$transaction(async (tx) => {
    await tx.supplierProduct.upsert({ where: { supplierId_productId: key }, create: { ...key, cost: price }, update: { cost: price } });
    await tx.supplierCostHistory.updateMany({ where: { ...key, isCurrent: true }, data: { isCurrent: false } });
    await tx.supplierCostHistory.create({ data: { ...key, unitCost: price, effectiveAt: new Date(), source: 'MANUAL', isCurrent: true } });
  });
}
