import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { BarcodeKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';

type Dated = { code: string; since: Date };
export type BarcodeSet = { main: Dated | null; extra: (Dated & { retiredAt: null })[]; retired: (Dated & { retiredAt: Date })[] };
export type BarcodeInput = { main: string | null; extra: string[]; retired: string[]; allowDuplicate?: boolean };

/** 8, 12, 13 or 14 digits; a 0 before 13 digits is the same GTIN, saved as the 13 the register scans. */
function normalize(raw: string): string {
  const code = raw.trim();
  if (!/^(\d{8}|\d{12,14})$/.test(code)) throw new BadRequestException(`Código inválido: ${raw}`);
  return code.replace(/^0(\d{13})$/, '$1');
}

/**
 * A product's barcodes (#21). The main code is Product.gtin (Square's upc, sent
 * there first through Editar producto); extra and retired codes are app only.
 * Each code keeps the date it was added to the product.
 */
@Injectable()
export class ProductBarcodeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
  ) {}

  async getBarcodes(productId: string): Promise<BarcodeSet> {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { barcodes: { orderBy: { createdAt: 'asc' } } },
    });
    if (!product) throw new NotFoundException('Producto no encontrado');
    const others = product.barcodes.filter((b) => b.code !== product.gtin);
    return {
      main: product.gtin ? { code: product.gtin, since: product.gtinSince ?? product.createdAt } : null,
      extra: others.filter((b) => b.kind === 'EXTRA').map((b) => ({ code: b.code, since: b.createdAt, retiredAt: null })),
      retired: others.filter((b) => b.kind === 'RETIRED').map((b) => ({ code: b.code, since: b.createdAt, retiredAt: b.retiredAt ?? b.createdAt })),
    };
  }

  /**
   * A code newly added to this product that another product already owns (as its main,
   * extra or retired code or its SKU, archived included) is refused with 409 BARCODE_TAKEN, so a
   * typo or a wrong scan cannot quietly share a code. Codes the product already holds are
   * not checked, so a product that shares a code at rest (Square import, merge) still saves.
   */
  private async refuseCodesOfOtherProducts(productId: string, currentMain: string | null, known: Map<string, unknown>, wanted: string[]) {
    const added = [...new Set(wanted)].filter((c) => c !== currentMain && !known.has(c));
    if (added.length === 0) return;
    const [asMain, asOther] = await Promise.all([
      this.prisma.product.findMany({ where: { OR: [{ gtin: { in: added } }, { sku: { in: added, mode: 'insensitive' } }], id: { not: productId } }, select: { id: true, name: true, gtin: true, sku: true } }),
      this.prisma.productBarcode.findMany({ where: { code: { in: added }, productId: { not: productId } }, select: { code: true, product: { select: { id: true, name: true } } } }),
    ]);
    const owners = new Map<string, { id: string; name: string }>();
    for (const o of asOther) owners.set(o.code, o.product);
    for (const o of asMain) for (const c of added) if (c === o.gtin || c.toLowerCase() === o.sku?.toLowerCase()) owners.set(c, { id: o.id, name: o.name });
    const taken = added.find((c) => owners.has(c));
    if (!taken) return;
    const owner = owners.get(taken)!;
    throw new ConflictException({
      success: false,
      code: 'BARCODE_TAKEN',
      message: `El código ${taken} ya es de otro producto: ${owner.name}`,
      productId: owner.id,
      productName: owner.name,
    });
  }

  /** Replaces the whole set. A new main code goes to Square first; nothing changes if Square refuses. */
  async setBarcodes(productId: string, input: BarcodeInput): Promise<BarcodeSet> {
    const isCodes = (v: unknown) => Array.isArray(v) && v.every((c) => typeof c === 'string');
    if (!input || !(input.main === null || typeof input.main === 'string') || !isCodes(input.extra) || !isCodes(input.retired)) {
      throw new BadRequestException('Envía main, extra y retired');
    }
    const main = input.main?.trim() ? normalize(input.main) : null;
    const rows: { code: string; kind: BarcodeKind }[] = [
      ...input.extra.map((c) => ({ code: normalize(c), kind: 'EXTRA' as const })),
      ...input.retired.map((c) => ({ code: normalize(c), kind: 'RETIRED' as const })),
    ];
    const seen = new Set(main ? [main] : []);
    for (const { code } of rows) {
      if (seen.has(code)) throw new BadRequestException(`El código ${code} está repetido`);
      seen.add(code);
    }

    const product = await this.prisma.product.findUnique({ where: { id: productId }, include: { barcodes: true } });
    if (!product) throw new NotFoundException('Producto no encontrado');

    // When each code was added to this product, whatever its kind was.
    const known = new Map(product.barcodes.map((b) => [b.code, b]));
    const addedAt = (code: string) =>
      code === product.gtin ? (product.gtinSince ?? product.createdAt) : (known.get(code)?.createdAt ?? new Date());
    const mainSince = main && main !== product.gtin ? addedAt(main) : undefined;
    const dated = rows.map(({ code, kind }) => ({
      productId,
      code,
      kind,
      createdAt: addedAt(code),
      retiredAt: kind === 'RETIRED' ? ((known.get(code)?.kind === 'RETIRED' && known.get(code)?.retiredAt) || new Date()) : null,
    }));

    if (input.allowDuplicate !== true) await this.refuseCodesOfOtherProducts(productId, product.gtin, known, [...(main ? [main] : []), ...rows.map((r) => r.code)]);

    // Square first (Editar producto's path: upc on the live item, 502 and nothing saved if refused).
    if (main !== product.gtin) await this.products.updateProduct(productId, { gtin: main ?? '' });
    // ponytail: two steps; if this one fails after Square took the main code, resending the same set finishes it.
    await this.prisma.$transaction([
      this.prisma.productBarcode.deleteMany({ where: { productId } }),
      this.prisma.productBarcode.createMany({ data: dated }),
      ...(mainSince ? [this.prisma.product.update({ where: { id: productId }, data: { gtinSince: mainSince } })] : []),
    ]);
    return this.getBarcodes(productId);
  }
}
