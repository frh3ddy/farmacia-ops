import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  Req,
  HttpException,
  HttpStatus,
  UseGuards,
  Logger,
} from '@nestjs/common';
import { InventoryReceivingService } from './inventory-receiving.service';
import { nextMovementCursor } from './movement-list';
import { listLimit } from './list-limit';
import { parseBusinessDate, parseDateParam } from './business-date';
import { ProductsService } from '../products/products.service';
import { AuthGuard, LocationGuard, Roles, scopedLocationId, assertLocationAccess, GuardedRequest, RoleGuardedRequest } from '../auth/guards/auth.guard';
import { readableSync, squareSyncNote, squareSyncReason } from '../square/square-sync-reason';

// ============================================================================
// DTOs
// ============================================================================

interface ReceiveInventoryDto {
  locationId: string;
  productId: string;
  quantity: number;
  unitCost: number;
  supplierId?: string;
  invoiceNumber?: string;
  purchaseOrderId?: string;
  batchNumber?: string;
  expiryDate?: string;
  manufacturingDate?: string;
  notes?: string;
  syncToSquare?: boolean;
  clientRequestId?: string; // Dedup key for offline-queue replay (iOS)
  // Optional selling price update
  sellingPrice?: number;
  syncPriceToSquare?: boolean;
  /** The new price at every store, not only this one (owner only, like PATCH /products/:id/price). */
  applyPriceToAllLocations?: boolean;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// ============================================================================
// Controller
// ============================================================================

@Controller('inventory/receive')
@UseGuards(AuthGuard, LocationGuard)
export class InventoryReceivingController {
  private readonly logger = new Logger(InventoryReceivingController.name);
  
  constructor(
    private readonly receivingService: InventoryReceivingService,
    private readonly productsService: ProductsService,
  ) {}

  // --------------------------------------------------------------------------
  // Receive inventory - OWNER, MANAGER only
  // --------------------------------------------------------------------------
  @Post()
  @Roles('OWNER', 'MANAGER')
  async receiveInventory(@Body() body: ReceiveInventoryDto, @Req() req: RoleGuardedRequest) {
    const currentEmployee = req.employee;
    const currentLocation = req.currentLocation;

    const locationId = body.locationId || currentLocation.locationId;

    // Refused up front, before the receiving is saved: half-applying it would
    // leave stock in and the price change silently dropped.
    if (body.applyPriceToAllLocations === true && currentLocation?.role !== 'OWNER') {
      throw new HttpException(
        { success: false, message: 'Solo el dueño puede cambiar el precio de otras sucursales' },
        HttpStatus.FORBIDDEN,
      );
    }

    // quantity and unitCost are checked by the service
    if (!body.productId) {
      throw new HttpException(
        { success: false, message: 'Missing required field: productId' },
        HttpStatus.BAD_REQUEST
      );
    }

    let expiryDate: Date | undefined;
    let manufacturingDate: Date | undefined;

    if (body.expiryDate) {
      expiryDate = parseBusinessDate(body.expiryDate);
      if (isNaN(expiryDate.getTime())) {
        throw new HttpException(
          { success: false, message: 'La fecha de caducidad no es válida' },
          HttpStatus.BAD_REQUEST
        );
      }
    }

    if (body.manufacturingDate) {
      manufacturingDate = parseBusinessDate(body.manufacturingDate);
      if (isNaN(manufacturingDate.getTime())) {
        throw new HttpException(
          { success: false, message: 'La fecha de fabricación no es válida' },
          HttpStatus.BAD_REQUEST
        );
      }
    }

    const result = await this.receivingService.receiveInventory({
      locationId,
      productId: body.productId,
      quantity: body.quantity,
      unitCost: body.unitCost,
      supplierId: body.supplierId,
      invoiceNumber: body.invoiceNumber,
      purchaseOrderId: body.purchaseOrderId,
      batchNumber: body.batchNumber,
      expiryDate,
      manufacturingDate,
      receivedBy: currentEmployee.id,
      notes: body.notes,
      syncToSquare: body.syncToSquare,
      clientRequestId: body.clientRequestId,
    });

    let message = `Se recibieron ${body.quantity} unidades${squareSyncNote(result.squareSync)}`;

    let priceUpdate = null;
    // 0 or missing means no price change; anything else updatePrice validates.
    if (body.sellingPrice != null && body.sellingPrice !== 0) {
      try {
        const priceResult = await this.productsService.updatePrice({
          productId: body.productId,
          sellingPrice: body.sellingPrice,
          locationId,
          syncToSquare: body.syncPriceToSquare !== false, // Default true
          applyToAllLocations: body.applyPriceToAllLocations === true,
        });
        priceUpdate = {
          previousPrice: priceResult.previousPrice,
          newPrice: priceResult.newPrice,
          squareSynced: priceResult.squareSynced,
        };
        message += priceResult.squareSynced
          ? ` | Precio actualizado a $${body.sellingPrice} (sincronizado con Square)`
          : ` | Precio actualizado a $${body.sellingPrice} solo en la app`;
        this.logger.log(`[RECEIVING] Price updated for product ${body.productId}: $${body.sellingPrice} (squareSynced: ${priceResult.squareSynced})`);
      } catch (priceError) {
        this.logger.error(`[RECEIVING] Failed to update price: ${priceError}`);
        message += ` | No se actualizó el precio: ${getErrorMessage(priceError)}`;
        priceUpdate = { error: getErrorMessage(priceError) };
      }
    }

    // Fetch the updated product so the client has fresh data in one round-trip
    let updatedProduct = null;
    try {
      const productResult = await this.productsService.getProduct(
        body.productId,
        locationId,
      );
      updatedProduct = productResult.data;
    } catch (productError) {
      this.logger.error(`[RECEIVING] Failed to fetch updated product: ${productError}`);
      // Non-fatal — the receiving itself succeeded
    }

    return {
      success: true,
      message,
      data: {
        ...result,
        squareSync: result.squareSync && readableSync(result.squareSync),
        priceUpdate,
        product: updatedProduct,
      },
    };
  }

  // --------------------------------------------------------------------------
  // Query endpoints - OWNER, MANAGER can view receivings
  // --------------------------------------------------------------------------
  @Get(':id')
  @Roles('OWNER', 'MANAGER')
  async getReceiving(@Param('id') id: string, @Req() req: GuardedRequest) {
    const receiving = await this.receivingService.getReceiving(id);
    // No locationId in the request for LocationGuard to check — check the record's.
    assertLocationAccess(req, receiving.locationId);
    return {
      success: true,
      data: {
        ...receiving,
        unitCost: receiving.unitCost.toString(),
        totalCost: receiving.totalCost.toString(),
        inventoryBatch: receiving.inventoryBatch
          ? {
              ...receiving.inventoryBatch,
              unitCost: receiving.inventoryBatch.unitCost.toString(),
            }
          : null,
      },
    };
  }

  @Get('location/:locationId')
  @Roles('OWNER', 'MANAGER')
  async getReceivingsByLocation(
    @Param('locationId') locationId: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('supplierId') supplierId?: string,
    @Query('productId') productId?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string
  ) {
    const receivings = await this.receivingService.getReceivingsByLocation(locationId, {
      startDate: parseDateParam(startDate, 'startDate', 'start'),
      endDate: parseDateParam(endDate, 'endDate', 'end'),
      supplierId,
      productId,
      limit: limit ? parseInt(limit, 10) : undefined,
      cursor,
    });
    return {
      success: true,
      count: receivings.length,
      nextCursor: nextMovementCursor(receivings, listLimit(limit ? parseInt(limit, 10) : undefined), 'receivedAt'),
      data: receivings.map(r => ({
        ...r,
        unitCost: r.unitCost.toString(),
        totalCost: r.totalCost.toString(),
      })),
    };
  }

  @Get('product/:productId')
  @Roles('OWNER', 'MANAGER')
  async getReceivingsByProduct(
    @Req() req: GuardedRequest,
    @Param('productId') productId: string,
    @Query('locationId') locationId?: string
  ) {
    const receivings = await this.receivingService.getReceivingsByProduct(productId, scopedLocationId(req, locationId));
    return {
      success: true,
      count: receivings.length,
      data: receivings.map(r => ({
        ...r,
        unitCost: r.unitCost.toString(),
        totalCost: r.totalCost.toString(),
      })),
    };
  }

  @Get('location/:locationId/summary')
  @Roles('OWNER', 'MANAGER')
  async getReceivingSummary(
    @Param('locationId') locationId: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const summary = await this.receivingService.getReceivingSummary(
      locationId,
      parseDateParam(startDate, 'startDate', 'start'),
      parseDateParam(endDate, 'endDate', 'end')
    );
    return {
      success: true,
      data: summary,
    };
  }

  // --------------------------------------------------------------------------
  // Correct a receiving saved with the wrong cost - OWNER only
  // --------------------------------------------------------------------------
  @Post(':id/cost')
  @Roles('OWNER')
  async correctCost(@Param('id') id: string, @Body() body: { unitCost: number }, @Req() req: RoleGuardedRequest) {
    await this.receivingService.correctCost(id, body?.unitCost, req.employee.id);
    return { success: true, message: 'Costo corregido' };
  }

  // What correcting the cost would change, before saving it. Writes nothing.
  @Get(':id/cost-preview')
  @Roles('OWNER')
  async costPreview(@Param('id') id: string, @Query('unitCost') unitCost: string) {
    // Number('') is 0: an empty cost must be refused, not previewed as free.
    return { success: true, data: await this.receivingService.previewCostCorrection(id, unitCost ? Number(unitCost) : NaN) };
  }

  // --------------------------------------------------------------------------
  // Undo a receiving made a few minutes ago ("Deshacer") - OWNER, MANAGER
  // --------------------------------------------------------------------------
  @Post(':id/reverse')
  @Roles('OWNER', 'MANAGER')
  async reverseReceiving(@Param('id') id: string, @Req() req: RoleGuardedRequest) {
    // The record's location isn't in the request for LocationGuard: the service checks it.
    const result = await this.receivingService.reverseReceiving(id, req.employee.id, (locationId) => assertLocationAccess(req, locationId));
    return {
      success: true,
      message: result.alreadyReversed ? 'La recepción ya estaba deshecha' : `Recepción deshecha${squareSyncNote(result.squareSync)}`,
      data: { ...result, squareSync: result.squareSync && readableSync(result.squareSync) },
    };
  }

  // --------------------------------------------------------------------------
  // Retry Square sync - OWNER only
  // --------------------------------------------------------------------------
  @Post(':id/retry-square-sync')
  @Roles('OWNER')
  async retrySquareSync(@Param('id') id: string) {
    const result = await this.receivingService.retrySquareSync(id);
    return {
      success: result.synced,
      message: result.synced
        ? 'Sincronizado con Square'
        : `No se sincronizó con Square: ${squareSyncReason(result.error)}`,
      data: readableSync(result),
    };
  }
}
