import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  Req,
  HttpException,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { YastasOperationDirection } from '@prisma/client';
import { YastasService } from './yastas.service';
import { AuthGuard, LocationGuard, Roles, assertLocationAccess, scopedLocationId, GuardedRequest } from '../auth/guards/auth.guard';

// ============================================================================
// DTOs
// ============================================================================

interface RecordOutOperationDto {
  clientRequestId?: string;
  locationId: string;
  faceAmount: number;
  yastasReceiptRef?: string;
}

interface RecordLoadDto {
  locationId: string;
  amount: number;
  clientRequestId?: string;
}

interface SetOpeningBalanceDto {
  amount: number;
}

interface CreateWalletTransferDto {
  clientRequestId?: string;
  fromLocationId: string;
  toLocationId: string;
  amount: number;
}

interface CreateSettlementDto {
  clientRequestId?: string;
  locationId: string;
  periodStart: string;
  periodEnd: string;
  amountEarned: number;
  notes?: string;
}

interface UpdateSettlementDto {
  status?: 'PROVISIONAL' | 'CONFIRMED';
  reportedAt?: string;
  paidAt?: string;
}

// ============================================================================
// Controller
// ============================================================================

@Controller('yastas')
@UseGuards(AuthGuard, LocationGuard)
export class YastasController {
  constructor(private readonly yastasService: YastasService) {}

  // --------------------------------------------------------------------------
  // Log an OUT operation (withdrawal) — any authenticated employee, PIN
  // session supplies employeeId. Never touches Square.
  // --------------------------------------------------------------------------
  @Post('operations/out')
  async recordOutOperation(@Body() body: RecordOutOperationDto, @Req() req: GuardedRequest) {
    const currentEmployee = req.employee;

    if (!body.locationId || body.faceAmount === undefined) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: locationId, faceAmount' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const result = await this.yastasService.recordOutOperation({
      locationId: body.locationId,
      employeeId: currentEmployee.id,
      faceAmount: body.faceAmount,
      yastasReceiptRef: body.yastasReceiptRef,
      clientRequestId: body.clientRequestId,
    });

    return { success: true, data: result };
  }

  // --------------------------------------------------------------------------
  // Wallet transfer between locations — OWNER, MANAGER, ACCOUNTANT only.
  // --------------------------------------------------------------------------
  @Post('wallet-transfers')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async createWalletTransfer(@Body() body: CreateWalletTransferDto, @Req() req: GuardedRequest) {
    const currentEmployee = req.employee;

    if (!body.fromLocationId || !body.toLocationId || body.amount === undefined) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: fromLocationId, toLocationId, amount' },
        HttpStatus.BAD_REQUEST,
      );
    }
    // LocationGuard only reads `locationId`; moving money out needs access to the source.
    assertLocationAccess(req, body.fromLocationId);

    const transfer = await this.yastasService.createWalletTransfer({
      fromLocationId: body.fromLocationId,
      toLocationId: body.toLocationId,
      amount: body.amount,
      createdBy: currentEmployee.id,
      clientRequestId: body.clientRequestId,
    });

    return { success: true, data: transfer };
  }

  // --------------------------------------------------------------------------
  // Top-up (float added at Yastás) — LocationGuard checks access and role there.
  // --------------------------------------------------------------------------
  @Post('wallet-loads')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async recordLoad(@Body() body: RecordLoadDto, @Req() req: GuardedRequest) {
    if (!body.locationId || body.amount === undefined) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: locationId, amount' },
        HttpStatus.BAD_REQUEST,
      );
    }
    const load = await this.yastasService.recordLoad({
      locationId: body.locationId,
      amount: body.amount,
      createdBy: req.employee.id,
      clientRequestId: body.clientRequestId,
    });

    return { success: true, data: load };
  }

  // --------------------------------------------------------------------------
  // Settlements — manual entry, OWNER/MANAGER/ACCOUNTANT only.
  // --------------------------------------------------------------------------
  @Post('settlements')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async createSettlement(@Body() body: CreateSettlementDto, @Req() req: GuardedRequest) {
    const currentEmployee = req.employee;

    if (!body.locationId || !body.periodStart || !body.periodEnd || body.amountEarned === undefined) {
      throw new HttpException(
        {
          success: false,
          message: 'Missing required fields: locationId, periodStart, periodEnd, amountEarned',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    const settlement = await this.yastasService.createSettlement({
      locationId: body.locationId,
      periodStart: new Date(body.periodStart),
      periodEnd: new Date(body.periodEnd),
      amountEarned: body.amountEarned,
      notes: body.notes,
      createdBy: currentEmployee.id,
      clientRequestId: body.clientRequestId,
    });

    return { success: true, data: settlement };
  }

  @Patch('settlements/:id')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async updateSettlement(@Param('id') id: string, @Body() body: UpdateSettlementDto, @Req() req: GuardedRequest) {
    const settlement = await this.yastasService.updateSettlement(
      id,
      {
        status: body.status,
        reportedAt: body.reportedAt ? new Date(body.reportedAt) : undefined,
        paidAt: body.paidAt ? new Date(body.paidAt) : undefined,
      },
      (locationId) => assertLocationAccess(req, locationId),
    );

    return { success: true, data: settlement };
  }

  // --------------------------------------------------------------------------
  // Opening balance cutover — one-time per location, go-live seed.
  // OWNER only: same significance as the historical-cost cutover approval.
  // --------------------------------------------------------------------------
  @Post('wallets/:locationId/opening-balance')
  @Roles('OWNER')
  async setOpeningBalance(@Param('locationId') locationId: string, @Body() body: SetOpeningBalanceDto) {
    if (body.amount === undefined) {
      throw new HttpException(
        { success: false, message: 'Missing required field: amount' },
        HttpStatus.BAD_REQUEST,
      );
    }
    const wallet = await this.yastasService.setOpeningBalance(locationId, body.amount);
    return { success: true, data: wallet };
  }

  // --------------------------------------------------------------------------
  // Read endpoints — minimal, for a future balance/history screen.
  // --------------------------------------------------------------------------
  @Get('wallets/:locationId')
  async getWallet(@Param('locationId') locationId: string) {
    const wallet = await this.yastasService.getWallet(locationId);
    return { success: true, data: wallet };
  }

  @Get('wallets/:locationId/movements')
  async listMovements(@Param('locationId') locationId: string) {
    const movements = await this.yastasService.listMovements(locationId);
    return { success: true, count: movements.length, data: movements };
  }

  @Get('operations')
  async listOperations(
    @Req() req: GuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('direction') direction?: YastasOperationDirection,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const operations = await this.yastasService.listOperations({
      locationId: scopedLocationId(req, locationId),
      employeeId,
      direction,
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
    });

    return { success: true, count: operations.length, data: operations };
  }

  @Get('settlements')
  async listSettlements(@Req() req: GuardedRequest, @Query('locationId') locationId?: string) {
    const settlements = await this.yastasService.listSettlements(scopedLocationId(req, locationId));
    return { success: true, count: settlements.length, data: settlements };
  }
}
