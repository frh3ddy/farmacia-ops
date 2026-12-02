import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Product } from '@prisma/client';
import type { SquareClient } from 'square';
import { PrismaService } from '../prisma/prisma.service';
import { createSquareClient } from '../square/square-client';
import { isSquareMapping } from '../inventory/square-sync';

/**
 * Archive (#21): an archived product (`isDiscontinued`) leaves the product list,
 * search, scan and the phone's sync; its history stays. Owner only. Square first:
 * when Square refuses, nothing changes in the app.
 */
@Injectable()
export class ProductArchiveService {
  private readonly logger = new Logger(ProductArchiveService.name);
  private squareClient: SquareClient | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private getSquareClient(): SquareClient {
    this.squareClient ??= createSquareClient();
    if (!this.squareClient) throw new Error('SQUARE_ACCESS_TOKEN environment variable is not set');
    return this.squareClient;
  }

  archive(productId: string) {
    return this.setArchived(productId, true);
  }

  unarchive(productId: string) {
    return this.setArchived(productId, false);
  }

  private async setArchived(productId: string, archived: boolean): Promise<{ product: Product }> {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, include: { catalogMappings: true } });
    if (!product) throw new NotFoundException('Producto no encontrado');
    if (!product.tracksInventory) throw new BadRequestException('Los productos de Yastás no se archivan');
    if (product.isDiscontinued === archived) throw new ConflictException(archived ? 'Ya está archivado' : 'No está archivado');
    if (archived) {
      // ponytail: checked before Square, not locked; a receiving in that moment lands on an archived product (still counted, unarchive shows it).
      const { _sum } = await this.prisma.inventory.aggregate({ where: { productId }, _sum: { quantity: true } });
      if ((_sum.quantity ?? 0) > 0) throw new ConflictException('Tiene existencias; ajústalas antes de archivar');
    }

    const variationIds = [...new Set(product.catalogMappings.filter(isSquareMapping).map((m) => m.squareVariationId))];
    if (variationIds.length) {
      try {
        await this.setArchivedInSquare(variationIds, archived);
      } catch (error) {
        this.logger.error(`[PRODUCT] Square refused to ${archived ? 'archive' : 'unarchive'} ${productId}: ${error}`);
        throw new BadGatewayException('No se pudo guardar en Square; no se cambió nada');
      }
    }

    try {
      return { product: await this.prisma.product.update({ where: { id: productId }, data: { isDiscontinued: archived } }) };
    } catch (error) {
      if (variationIds.length) {
        await this.setArchivedInSquare(variationIds, !archived).catch((e) =>
          this.logger.error(`[PRODUCT] Square kept ${productId} ${archived ? 'archived' : 'unarchived'} after the app refused; out of sync: ${e}`),
        );
      }
      throw error;
    }
  }

  /**
   * Archives (or brings back) the product's Square items. An item is archived only
   * when every variation on it is the product's; on an item shared with other
   * products, just the product's variations leave (or return to) every store, so
   * the siblings stay on the register. Each item goes back as Square returned it.
   */
  async setArchivedInSquare(variationIds: string[], archived: boolean): Promise<void> {
    const client = this.getSquareClient();
    const { objects = [], relatedObjects = [] } = await client.catalog.batchGet({ objectIds: variationIds, includeRelatedObjects: true });
    const mine = new Set(objects.map((o) => o.id)); // a variation deleted in Square is skipped
    const itemIds = new Set(objects.flatMap((o) => (o.type === 'ITEM_VARIATION' && o.itemVariationData?.itemId ? [o.itemVariationData.itemId] : [])));

    for (const item of relatedObjects) {
      if (item.type !== 'ITEM' || !itemIds.has(item.id) || !item.itemData) continue;
      const variations = item.itemData.variations ?? [];
      const whole = variations.every((v) => mine.has(v.id));
      const object = whole
        ? { ...item, itemData: { ...item.itemData, isArchived: archived } }
        : {
            ...item,
            itemData: {
              ...item.itemData,
              variations: variations.map((v) =>
                mine.has(v.id)
                  ? { ...v, presentAtAllLocations: !archived, presentAtLocationIds: archived ? [] : undefined, absentAtLocationIds: undefined }
                  : v,
              ),
            },
          };
      // Bringing back a whole item also puts back a variation an older archive hid.
      if (whole && !archived) {
        object.itemData.variations = variations.map((v) =>
          v.presentAtAllLocations || v.presentAtLocationIds?.length ? v : { ...v, presentAtAllLocations: true },
        );
      }
      await client.catalog.object.upsert({ idempotencyKey: randomUUID(), object });
    }
  }
}
