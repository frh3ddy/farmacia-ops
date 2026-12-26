import { ConflictException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * 409 BARCODE_TAKEN when another product (archived included) owns one of `codes`
 * as its main, extra or retired code or its SKU. Pass only codes newly added:
 * products that already share one (Square import, merge) still save.
 * ponytail: checked in the app, not by a constraint, because those shared codes
 * exist; two writes at the same instant can still both pass.
 */
export async function refuseTakenBarcodes(prisma: PrismaService, codes: string[], productId: string | undefined) {
  const added = [...new Set(codes)];
  if (added.length === 0) return;
  const [asMain, asOther] = await Promise.all([
    prisma.product.findMany({ where: { OR: [{ gtin: { in: added } }, { sku: { in: added, mode: 'insensitive' } }], id: { not: productId } }, select: { id: true, name: true, gtin: true, sku: true, isDiscontinued: true } }),
    prisma.productBarcode.findMany({ where: { code: { in: added }, productId: { not: productId } }, select: { code: true, product: { select: { id: true, name: true, isDiscontinued: true } } } }),
  ]);
  const owners = new Map<string, { id: string; name: string; isDiscontinued: boolean }>();
  for (const o of asOther) owners.set(o.code, o.product);
  for (const o of asMain) for (const c of added) if (c === o.gtin || c.toLowerCase() === o.sku?.toLowerCase()) owners.set(c, o);
  const taken = added.find((c) => owners.has(c));
  if (!taken) return;
  const owner = owners.get(taken)!;
  throw new ConflictException({
    success: false,
    code: 'BARCODE_TAKEN',
    // An archived product is in no list or search, so the message says why it can't be found.
    message: `El código ${taken} ya es de otro producto: ${owner.name}${owner.isDiscontinued ? ' (archivado)' : ''}`,
    archived: owner.isDiscontinued,
    productId: owner.id,
    productName: owner.name,
  });
}
