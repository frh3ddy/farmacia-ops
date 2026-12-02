import {
  Controller,
  Get,
  Put,
  Delete,
  Body,
  Param,
  Query,
  HttpException,
  HttpStatus,
  UseGuards,
  Req,
} from '@nestjs/common';
import { LaborService } from './labor.service';
import { AuthGuard, Roles, GuardedRequest, scopedLocationId, reportLocationId, assertLocationAccess } from '../auth/guards/auth.guard';

interface UpdateShiftTimesDto {
  startAt?: string;
  endAt?: string | null;
}

/**
 * Labor / payroll endpoints backed by the Square Team + Labor APIs.
 *
 * Timezone note: all period boundaries are computed in the business timezone
 * (America/Mexico_City by default) and Square shift timestamps already carry
 * the location offset, so hour math never depends on the server timezone.
 */
@Controller('labor')
@UseGuards(AuthGuard)
export class LaborController {
  constructor(private readonly laborService: LaborService) {}

  // --------------------------------------------------------------------------
  // List Square team members - OWNER, MANAGER, ACCOUNTANT
  // A manager sees only the staff of the stores they manage (a cashier role
  // elsewhere doesn't count), each with only those stores.
  // --------------------------------------------------------------------------
  @Get('team-members')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async listTeamMembers(@Req() req: GuardedRequest) {
    let members = await this.laborService.listTeamMembers();
    if (req.currentLocation?.role === 'MANAGER') {
      const mine = new Set(
        (req.accessibleLocations ?? []).filter((a) => a.isActive && a.role !== 'CASHIER').map((a) => a.locationId),
      );
      members = members
        .map((m) => ({ ...m, locations: m.locations.filter((l) => mine.has(l.locationId)) }))
        .filter((m) => m.locations.length);
    }
    return { success: true, count: members.length, data: members };
  }

  /**
   * GET /labor/active-shifts?locationId= — who is clocked in now ("En turno ahora").
   * Scoped like payroll-summary: the owner sees every store unless naming one; anyone else gets their store.
   */
  @Get('active-shifts')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getActiveShifts(@Req() req: GuardedRequest, @Query('locationId') requestedLocationId?: string) {
    const locationId = scopedLocationId(req, requestedLocationId);
    if (locationId) assertLocationAccess(req, locationId);
    return { success: true, data: await this.laborService.getActiveShifts(locationId) };
  }

  // --------------------------------------------------------------------------
  // Payroll summary for a team member over a period
  // - ?teamMemberId=xxx (required)
  // - ?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD (custom range) OR
  // - ?weekOffset=0 (0 = current week, 1 = last week, ...) — default 0
  // - ?locationId=xxx: one store's shifts. The owner and the accountant may omit
  //   it (all stores). A manager who omits it gets their current store, and may
  //   name another only where they have active access (403 otherwise).
  // --------------------------------------------------------------------------
  @Get('payroll-summary')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getPayrollSummary(
    @Req() req: GuardedRequest,
    @Query('teamMemberId') teamMemberId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('weekOffset') weekOffset?: string,
    @Query('locationId') requestedLocationId?: string,
  ) {
    const locationId = reportLocationId(req, requestedLocationId);
    if (locationId) assertLocationAccess(req, locationId);

    if (!teamMemberId) {
      throw new HttpException(
        { success: false, message: 'teamMemberId is required' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    if (
      (startDate && !dateRegex.test(startDate)) ||
      (endDate && !dateRegex.test(endDate))
    ) {
      throw new HttpException(
        { success: false, message: 'startDate/endDate must be YYYY-MM-DD' },
        HttpStatus.BAD_REQUEST,
      );
    }

    if ((startDate && !endDate) || (!startDate && endDate)) {
      throw new HttpException(
        {
          success: false,
          message: 'Elige la fecha de inicio y la de fin para un rango personalizado',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    const summary = await this.laborService.getPayrollSummary(teamMemberId, {
      startDate,
      endDate,
      weekOffset:
        weekOffset !== undefined ? parseInt(weekOffset, 10) : undefined,
      locationId,
    });

    return { success: true, data: summary };
  }

  // --------------------------------------------------------------------------
  // Adjust shift start/end times - OWNER, MANAGER
  // Times must be full RFC3339 with offset (e.g. 2026-08-10T09:00:00-06:00)
  // --------------------------------------------------------------------------
  @Put('shifts/:id')
  @Roles('OWNER', 'MANAGER')
  async updateShiftTimes(
    @Req() req: GuardedRequest,
    @Param('id') id: string,
    @Body() body: UpdateShiftTimesDto,
  ) {
    const updated = await this.laborService.updateShiftTimes(
      id,
      { startAt: body.startAt, endAt: body.endAt },
      (locationId) => assertLocationAccess(req, locationId),
    );

    return {
      success: true,
      message: 'Shift updated',
      data: updated,
    };
  }

  // --------------------------------------------------------------------------
  // Delete a shift (e.g. accidental clock-in) - OWNER, MANAGER
  // --------------------------------------------------------------------------
  @Delete('shifts/:id')
  @Roles('OWNER', 'MANAGER')
  async deleteShift(@Req() req: GuardedRequest, @Param('id') id: string) {
    await this.laborService.deleteShift(id, (locationId) => assertLocationAccess(req, locationId));
    return { success: true, message: 'Shift deleted' };
  }
}
