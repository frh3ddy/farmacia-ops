import { Controller, Get, Post, Body, Query, Req, UseGuards, HttpException, HttpStatus } from '@nestjs/common';
import { BreakBulkService } from './break-bulk.service';
import { parseDateParam } from './business-date';
import { AuthGuard, LocationGuard, Roles, GuardedRequest, RoleGuardedRequest, assertActingAtOwnStore } from '../auth/guards/auth.guard';

interface BreakBulkDto {
  boxProductId: string;
  locationId?: string;
  boxQuantity: number;
  reason?: string;
  notes?: string;
  syncToSquare?: boolean;
  clientRequestId?: string;
}

@Controller('inventory/break-bulk')
@UseGuards(AuthGuard, LocationGuard)
export class BreakBulkController {
  constructor(private readonly breakBulkService: BreakBulkService) {}

  /**
   * Open N boxes of a product and add them as loose units of its linked
   * loose product. OWNER/MANAGER only — this moves real stock and cost basis.
   */
  @Post()
  @Roles('OWNER', 'MANAGER')
  async breakBulk(@Body() body: BreakBulkDto, @Req() req: GuardedRequest) {
    const currentLocation = req.currentLocation;
    const currentEmployee = req.employee;
    const locationId = body.locationId || currentLocation?.locationId;

    if (!body.boxProductId || body.boxQuantity === undefined) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: boxProductId, boxQuantity' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (!locationId) {
      throw new HttpException({ success: false, message: 'Location ID is required' }, HttpStatus.BAD_REQUEST);
    }
    if (body.clientRequestId !== undefined && typeof body.clientRequestId !== 'string') {
      throw new HttpException({ success: false, message: 'clientRequestId must be a string' }, HttpStatus.BAD_REQUEST);
    }
    assertActingAtOwnStore(req, locationId);

    const result = await this.breakBulkService.breakBulk({
      boxProductId: body.boxProductId,
      locationId,
      boxQuantity: body.boxQuantity,
      reason: body.reason,
      notes: body.notes,
      syncToSquare: body.syncToSquare ?? true,
      adjustedBy: currentEmployee?.id,
      clientRequestId: body.clientRequestId,
    });

    return {
      success: true,
      message: `Broke ${body.boxQuantity} box(es) into ${result.looseUnitsCreated} loose units`,
      data: result,
    };
  }

  /**
   * GET ?locationId= (default the session's store)&since= (ISO time; only rows after it, so a count can clear once seen):
   * boxes opened by sales there, and shortfalls covered without a box.
   */
  @Get('automatic')
  @Roles('OWNER', 'MANAGER')
  async automatic(@Query('locationId') queryLocationId: string | undefined, @Req() req: RoleGuardedRequest, @Query('since') since?: string) {
    const locationId = queryLocationId || req.currentLocation.locationId;
    assertActingAtOwnStore(req, locationId);
    const after = parseDateParam(since, 'since', 'start');
    return { success: true, data: await this.breakBulkService.automaticOpenings(locationId, after) };
  }
}
