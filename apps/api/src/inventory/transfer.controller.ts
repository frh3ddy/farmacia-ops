import { Controller, Post, Get, Body, Param, Query, Req, UseGuards, HttpException, HttpStatus, ForbiddenException } from '@nestjs/common';
import { TransferStatus } from '@prisma/client';
import { TransferService, ShipmentStatus } from './transfer.service';
import { AuthGuard, LocationGuard, Roles, scopedLocationId, assertLocationAccess, GuardedRequest, RoleGuardedRequest } from '../auth/guards/auth.guard';
import { readableSync, squareSyncReason } from '../square/square-sync-reason';

const MAX_STOCK_IDS = 100;

interface ShipTransferDto {
  productId: string;
  fromLocationId?: string;
  toLocationId: string;
  quantity: number;
  reason?: string;
  notes?: string;
}

interface ShipBatchDto {
  toLocationId: string;
  clientRequestId: string;
  /** Received in the same step it is sent; required. */
  receiveOnSend: boolean;
  items: { productId: string; quantity: number }[];
}

interface ReceiveShipmentDto {
  lines?: { transferLineId: string; quantityReceived: number }[];
}

interface ReceiveTransferDto {
  lineReceipts?: { transferLineId: string; quantityReceived: number }[];
  syncToSquare?: boolean;
}

/** Up to MAX_STOCK_IDS distinct product ids, or a 400. */
function checkedProductIds(ids: unknown): string[] {
  if (Array.isArray(ids) && ids.length > MAX_STOCK_IDS) {
    throw new HttpException(
      { success: false, code: 'TOO_MANY_PRODUCT_IDS', message: `Máximo ${MAX_STOCK_IDS} productos por consulta` },
      HttpStatus.BAD_REQUEST,
    );
  }
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string') || new Set(ids).size !== ids.length) {
    throw new HttpException(
      { success: false, code: 'INVALID_PRODUCT_IDS', message: 'La lista de productos debe tener ids distintos' },
      HttpStatus.BAD_REQUEST,
    );
  }
  return ids as string[];
}

@Controller('transfers')
@UseGuards(AuthGuard, LocationGuard)
export class TransferController {
  constructor(private readonly transferService: TransferService) {}

  /**
   * Create + ship a transfer in one call. OWNER/MANAGER only.
   * POST /transfers
   */
  @Post()
  @Roles('OWNER', 'MANAGER')
  async ship(@Body() body: ShipTransferDto, @Req() req: GuardedRequest) {
    const currentLocation = req.currentLocation;
    const currentEmployee = req.employee;
    const fromLocationId = body.fromLocationId || currentLocation?.locationId;

    if (!body.productId || !body.toLocationId || body.quantity === undefined) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: productId, toLocationId, quantity' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!fromLocationId) {
      throw new HttpException({ success: false, message: 'fromLocationId is required' }, HttpStatus.BAD_REQUEST);
    }
    // LocationGuard only reads `locationId`; shipping out needs access to the source.
    assertLocationAccess(req, fromLocationId);

    const result = await this.transferService.ship({
      productId: body.productId,
      fromLocationId,
      toLocationId: body.toLocationId,
      quantity: body.quantity,
      reason: body.reason,
      notes: body.notes,
      createdBy: currentEmployee?.id,
    });

    return { success: true, message: `Shipped ${body.quantity} unit(s)`, data: result };
  }

  /**
   * Send several products from the session's store in one go, all or nothing.
   * Receiving on send needs access to the destination too (OWNER: any).
   * POST /transfers/batch
   */
  @Post('batch')
  @Roles('OWNER', 'MANAGER')
  async shipBatch(@Body() body: ShipBatchDto, @Req() req: GuardedRequest) {
    const fromLocationId = req.currentLocation?.locationId;
    if (!fromLocationId) throw new HttpException({ success: false, message: 'fromLocationId is required' }, HttpStatus.BAD_REQUEST);
    if (!body.toLocationId) throw new HttpException({ success: false, message: 'toLocationId is required' }, HttpStatus.BAD_REQUEST);
    assertLocationAccess(req, fromLocationId);
    if (typeof body.receiveOnSend !== 'boolean') {
      throw new HttpException({ success: false, message: 'receiveOnSend must be true or false' }, HttpStatus.BAD_REQUEST);
    }
    const receiveOnSend = body.receiveOnSend;
    if (receiveOnSend) {
      try {
        assertLocationAccess(req, body.toLocationId);
      } catch {
        throw new ForbiddenException({
          success: false,
          code: 'RECEIVE_ON_SEND_NOT_ALLOWED',
          message: 'No tienes acceso a la sucursal de destino: envíala para confirmar al llegar',
        });
      }
    }

    const data = await this.transferService.shipBatch({
      fromLocationId,
      toLocationId: body.toLocationId,
      clientRequestId: body.clientRequestId,
      receiveOnSend,
      items: body.items,
      createdBy: req.employee?.id,
    });
    return { success: true, data };
  }

  /**
   * On hand at a store for up to 100 products, for the phone's Transferencias
   * list to refresh in one call. Unknown ids are left out. POST because the ids
   * don't fit in a URL.
   * POST /transfers/stock  { locationId, productIds }
   */
  @Post('stock')
  @Roles('OWNER', 'MANAGER')
  async getStock(@Body() body: { locationId?: string; productIds?: unknown }, @Req() req: GuardedRequest) {
    if (!body.locationId) {
      throw new HttpException({ success: false, code: 'LOCATION_REQUIRED', message: 'Falta la sucursal' }, HttpStatus.BAD_REQUEST);
    }
    const ids = checkedProductIds(body.productIds);
    assertLocationAccess(req, body.locationId);
    return { success: true, data: await this.transferService.stockAt(body.locationId, ids) };
  }

  /**
   * Stock, expiry and the destination's sales for up to 100 products sent from the session's
   * store (TransferService.positions). Unknown ids are left out. POST as `stock` is.
   * POST /transfers/positions  { toLocationId?, productIds }
   */
  @Post('positions')
  @Roles('OWNER', 'MANAGER')
  async positions(@Body() body: { toLocationId?: string; productIds?: unknown }, @Req() req: GuardedRequest) {
    const from = req.currentLocation?.locationId;
    if (!from) throw new HttpException({ success: false, code: 'LOCATION_REQUIRED', message: 'Falta la sucursal' }, HttpStatus.BAD_REQUEST);
    const ids = checkedProductIds(body.productIds);
    if (body.toLocationId === from) {
      throw new HttpException({ success: false, code: 'SAME_LOCATION', message: 'La sucursal de origen y la de destino deben ser distintas' }, HttpStatus.BAD_REQUEST);
    }
    assertLocationAccess(req, from);
    return { success: true, data: await this.transferService.positions({ fromLocationId: from, toLocationId: body.toLocationId || undefined, productIds: ids }) };
  }

  /**
   * What a store can send to the others (transfer-suggestions.ts), computed on
   * request. Owners and managers with access to the origin (owners anywhere).
   * GET /transfers/suggestions?fromLocationId=&toLocationId=&productIds=a,b (up to 200)
   */
  @Get('suggestions')
  @Roles('OWNER', 'MANAGER')
  async suggestions(
    @Query('fromLocationId') fromLocationId: string | undefined,
    @Query('toLocationId') toLocationId: string | undefined,
    @Query('productIds') productIds: string | undefined,
    @Req() req: GuardedRequest,
  ) {
    const from = fromLocationId || req.currentLocation?.locationId;
    if (!from) throw new HttpException({ success: false, message: 'Falta la sucursal' }, HttpStatus.BAD_REQUEST);
    assertLocationAccess(req, from);
    const ids = productIds?.split(',').map((id) => id.trim()).filter(Boolean);
    if (ids && ids.length > 200) throw new HttpException({ success: false, message: 'Envía hasta 200 productos' }, HttpStatus.BAD_REQUEST);
    return { success: true, data: await this.transferService.suggestions({ fromLocationId: from, toLocationId: toLocationId || undefined, productIds: ids }) };
  }

  /**
   * Shipments to or from a store, newest first. Scoped like GET /transfers.
   * GET /transfers/shipments?locationId=&status=IN_TRANSIT|RECEIVED
   */
  @Get('shipments')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getShipments(@Query('locationId') locationId: string, @Query('status') status: string, @Req() req: RoleGuardedRequest) {
    if (status && status !== 'IN_TRANSIT' && status !== 'RECEIVED') {
      throw new HttpException({ success: false, message: 'Invalid status. Must be one of: IN_TRANSIT, RECEIVED' }, HttpStatus.BAD_REQUEST);
    }
    const data = await this.transferService.getShipments({
      locationId: scopedLocationId(req, locationId) || undefined,
      status: (status as ShipmentStatus) || undefined,
    });
    return { success: true, data };
  }

  /**
   * Receive every product of a shipment still in transit; a line not listed
   * arrives at its sent quantity.
   * POST /transfers/shipments/:id/receive
   */
  @Post('shipments/:id/receive')
  @Roles('OWNER', 'MANAGER')
  async receiveShipment(@Param('id') id: string, @Body() body: ReceiveShipmentDto, @Req() req: GuardedRequest) {
    const data = await this.transferService.receiveShipment({
      shipmentId: id,
      lineReceipts: body.lines,
      receivedBy: req.employee?.id,
      assertAccess: (toLocationId) => assertLocationAccess(req, toLocationId),
    });
    return { success: true, data };
  }

  /**
   * Receive an in-transit transfer, optionally with per-line partial quantities.
   * POST /transfers/:id/receive
   */
  @Post(':id/receive')
  @Roles('OWNER', 'MANAGER')
  async receive(@Param('id') id: string, @Body() body: ReceiveTransferDto, @Req() req: GuardedRequest) {
    const currentEmployee = req.employee;
    const result = await this.transferService.receive({
      transferId: id,
      lineReceipts: body.lineReceipts,
      syncToSquare: body.syncToSquare ?? true,
      receivedBy: currentEmployee?.id,
      assertAccess: (toLocationId) => assertLocationAccess(req, toLocationId),
    });

    return { success: true, message: `Received ${result.totalReceived} unit(s)`, data: result };
  }

  /**
   * Resend a received transfer whose Square sync failed. OWNER only.
   * POST /transfers/:id/retry-square-sync
   */
  @Post(':id/retry-square-sync')
  @Roles('OWNER')
  async retrySquareSync(@Param('id') id: string) {
    const result = await this.transferService.retrySquareSync(id);
    return {
      success: result.synced,
      message: result.synced ? 'Sincronizado con Square' : `No se sincronizó con Square: ${squareSyncReason(result.error)}`,
      data: readableSync(result),
    };
  }

  /**
   * List transfers. Non-owners are pinned to their own location (either
   * side of the transfer); owners can pass any locationId or omit it for all.
   * GET /transfers?locationId=&status=
   */
  @Get()
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getTransfers(@Query('locationId') locationId: string, @Query('status') status: string, @Req() req: RoleGuardedRequest) {
    if (status && !Object.values<string>(TransferStatus).includes(status)) {
      throw new HttpException(
        { success: false, message: `Invalid status. Must be one of: ${Object.keys(TransferStatus).join(', ')}` },
        HttpStatus.BAD_REQUEST,
      );
    }
    const targetLocationId = scopedLocationId(req, locationId);

    const transfers = await this.transferService.getTransfers({
      locationId: targetLocationId || undefined,
      status: (status as TransferStatus) || undefined,
    });

    return { success: true, data: transfers };
  }
}
