import {
  Controller,
  Get,
  Param,
  Query,
  Req,
  UseGuards,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { EmployeeRole } from '@prisma/client';
import { InventoryReportsService } from './inventory-reports.service';
import { businessDay, parseDateParam, startOfBusinessMonth } from './business-date';
import { reportDays } from './expense-period';
import { RecurringExpenseService } from './recurring-expense.service';
import { LaborService } from '../labor/labor.service';
import { AuthGuard, LocationGuard, Roles, scopedLocationId, reportLocationId, assertLocationAccess, roleAt, GuardedRequest, RoleGuardedRequest } from '../auth/guards/auth.guard';

const PROFIT_LOSS_ROLES: EmployeeRole[] = ['OWNER', 'ACCOUNTANT'];

/**
 * A dashboard as a cashier sees it — like withoutCosts on products: sales,
 * stock and counts, nothing the pharmacy paid (cost of sales, gross profit,
 * inventory value, aging value, adjustments and receivings valued at cost).
 */
export function dashboardWithoutCosts<
  T extends {
    sales: { totalRevenue: unknown; totalUnitsSold: unknown; totalSales: unknown };
    inventory: { totalUnits: unknown; totalProducts: unknown };
    adjustments: { totalAdjustments: unknown };
    receivings: { totalReceivings: unknown; totalQuantity: unknown };
  },
>({ sales, inventory, adjustments, receivings, shrinkage: _merma, ...rest }: T & { shrinkage?: unknown }) {
  return {
    ...rest,
    sales: { totalRevenue: sales.totalRevenue, totalUnitsSold: sales.totalUnitsSold, totalSales: sales.totalSales },
    inventory: { totalUnits: inventory.totalUnits, totalProducts: inventory.totalProducts },
    adjustments: { totalAdjustments: adjustments.totalAdjustments },
    receivings: { totalReceivings: receivings.totalReceivings, totalQuantity: receivings.totalQuantity },
  };
}

@Controller('inventory/reports')
@UseGuards(AuthGuard, LocationGuard)
export class InventoryReportsController {
  constructor(
    private readonly reportsService: InventoryReportsService,
    private readonly recurring: RecurringExpenseService,
    private readonly labor: LaborService,
  ) {}

  // --------------------------------------------------------------------------
  // COGS Report (Cost of Goods Sold) - OWNER, MANAGER, ACCOUNTANT
  // --------------------------------------------------------------------------
  @Get('cogs')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getCOGSReport(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('groupByCategory') groupByCategory?: string
  ) {
    const targetLocationId = reportLocationId(req, locationId);

    const report = await this.reportsService.getCOGSReport({
      locationId: targetLocationId,
      // Without dates, this month so far — not every sale ever recorded.
      startDate: parseDateParam(startDate, 'startDate', 'start') ?? (endDate ? undefined : startOfBusinessMonth()),
      endDate: parseDateParam(endDate, 'endDate', 'end'),
      groupByCategory: groupByCategory === 'true',
    });

    return {
      success: true,
      data: report,
    };
  }

  // --------------------------------------------------------------------------
  // Inventory Valuation Report - OWNER, MANAGER, ACCOUNTANT
  // --------------------------------------------------------------------------
  @Get('valuation')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getInventoryValuationReport(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('productId') productId?: string
  ) {
    const targetLocationId = reportLocationId(req, locationId);

    const report = await this.reportsService.getInventoryValuationReport({
      locationId: targetLocationId,
      productId,
    });

    return {
      success: true,
      data: report,
    };
  }

  // --------------------------------------------------------------------------
  // Profit Margin Report - OWNER, MANAGER, ACCOUNTANT
  // --------------------------------------------------------------------------
  @Get('profit-margin')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getProfitMarginReport(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const targetLocationId = reportLocationId(req, locationId);

    const report = await this.reportsService.getProfitMarginReport({
      locationId: targetLocationId,
      startDate: parseDateParam(startDate, 'startDate', 'start'),
      endDate: parseDateParam(endDate, 'endDate', 'end'),
    });

    return {
      success: true,
      data: report,
    };
  }

  // --------------------------------------------------------------------------
  // Adjustment Impact Report - OWNER, MANAGER
  // --------------------------------------------------------------------------
  @Get('adjustment-impact')
  @Roles('OWNER', 'MANAGER')
  async getAdjustmentImpactReport(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const targetLocationId = scopedLocationId(req, locationId);

    const report = await this.reportsService.getAdjustmentImpactReport({
      locationId: targetLocationId,
      startDate: parseDateParam(startDate, 'startDate', 'start'),
      endDate: parseDateParam(endDate, 'endDate', 'end'),
    });

    return {
      success: true,
      data: report,
    };
  }

  // --------------------------------------------------------------------------
  // Receiving Summary Report - OWNER, MANAGER
  // --------------------------------------------------------------------------
  @Get('receiving-summary')
  @Roles('OWNER', 'MANAGER')
  async getReceivingSummaryReport(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const targetLocationId = scopedLocationId(req, locationId);

    const report = await this.reportsService.getReceivingSummaryReport({
      locationId: targetLocationId,
      startDate: parseDateParam(startDate, 'startDate', 'start'),
      endDate: parseDateParam(endDate, 'endDate', 'end'),
    });

    return {
      success: true,
      data: report,
    };
  }

  // --------------------------------------------------------------------------
  // Profit & Loss Report (Income Statement) - OWNER, ACCOUNTANT
  // Includes: Revenue, COGS, Gross Profit, Operating Expenses, Net Profit
  // --------------------------------------------------------------------------
  @Get('profit-loss')
  @Roles(...PROFIT_LOSS_ROLES)
  async getProfitAndLossReport(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const targetLocationId = reportLocationId(req, locationId);

    const range = { startDate: parseDateParam(startDate, 'startDate', 'start'), endDate: parseDateParam(endDate, 'endDate', 'end') };
    const [startDay, endDay] = reportDays(range.startDate, range.endDate);
    const [report, pendingExpenses] = await Promise.all([
      this.reportsService.getProfitAndLossReport({ locationId: targetLocationId, ...range }),
      // "Faltan $X por registrar": unpaid recurring bills of the range, kept out of net profit.
      this.recurring.pending({
        locationId: targetLocationId, startDay, endDay, today: businessDay(new Date()),
        staff: (from, to) => this.labor.getShiftsByPerson(from, to),
      }),
    ]);

    return {
      success: true,
      data: { ...report, pendingExpenses },
    };
  }

  // --------------------------------------------------------------------------
  // Busy hours - OWNER, MANAGER
  // --------------------------------------------------------------------------
  /** GET /inventory/reports/busy-hours?locationId=&days=90: orders by day of week and hour. */
  @Get('busy-hours')
  @Roles('OWNER', 'MANAGER')
  async getBusyHours(@Req() req: RoleGuardedRequest, @Query('locationId') locationId?: string, @Query('days') days = '90') {
    const span = Number(days);
    if (!Number.isInteger(span) || span < 1 || span > 730) {
      throw new BadRequestException({ success: false, message: 'days debe ser un número entero de 1 a 730' });
    }
    const storeId = scopedLocationId(req, locationId) ?? req.currentLocation.locationId;
    return { success: true, data: await this.reportsService.getBusyHours(storeId, span) };
  }

  // --------------------------------------------------------------------------
  // Dashboard Summary (all key metrics in one call) - All authenticated users;
  // net profit and operating expenses only for OWNER, ACCOUNTANT
  // --------------------------------------------------------------------------
  @Get('dashboard')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async getDashboardSummary(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string
  ) {
    const targetLocationId = reportLocationId(req, locationId);

    // Without dates, this month so far — not every sale ever recorded.
    const parsedStartDate = parseDateParam(startDate, 'startDate', 'start') ?? startOfBusinessMonth();
    const parsedEndDate = parseDateParam(endDate, 'endDate', 'end');

    // Net profit and expenses (payroll, rent) only for the roles that may open
    // the P&L report itself, by the reader's role at the store being read.
    const role = roleAt(req, targetLocationId);
    const canSeeProfitLoss = !!role && PROFIT_LOSS_ROLES.includes(role);

    // Fetch all reports in parallel
    const [cogs, valuation, adjustments, receivings, profitLoss] = await Promise.all([
      this.reportsService.getCOGSReport({
        locationId: targetLocationId,
        startDate: parsedStartDate,
        endDate: parsedEndDate,
      }),
      this.reportsService.getInventoryValuationReport({ locationId: targetLocationId }),
      this.reportsService.getAdjustmentImpactReport({
        locationId: targetLocationId,
        startDate: parsedStartDate,
        endDate: parsedEndDate,
      }),
      this.reportsService.getReceivingSummaryReport({
        locationId: targetLocationId,
        startDate: parsedStartDate,
        endDate: parsedEndDate,
      }),
      canSeeProfitLoss
        ? this.reportsService.getProfitAndLossReport({
            locationId: targetLocationId,
            startDate: parsedStartDate,
            endDate: parsedEndDate,
          })
        : undefined,
    ]);

    const data = {
        period: { startDate: parsedStartDate, endDate: parsedEndDate },
        locationId: targetLocationId,
        // Net merma at cost, the P&L's figure: managers see it, though not expenses or net profit.
        shrinkage: adjustments.summary.shrinkage,
        sales: {
          totalRevenue: cogs.summary.totalRevenue,
          totalCOGS: cogs.summary.totalCOGS,
          grossProfit: cogs.summary.grossProfit,
          grossMarginPercent: cogs.summary.grossMarginPercent,
          totalUnitsSold: cogs.summary.totalUnitsSold,
          totalSales: cogs.summary.totalSales,
        },
        inventory: {
          totalUnits: valuation.summary.totalUnits,
          totalValue: valuation.summary.totalValue,
          totalProducts: valuation.summary.totalProducts,
          averageCostPerUnit: valuation.summary.averageCostPerUnit,
          aging: valuation.agingSummary,
        },
        adjustments: {
          totalAdjustments: adjustments.summary.totalAdjustments,
          totalLoss: adjustments.summary.totalLoss,
          totalGain: adjustments.summary.totalGain,
          netImpact: adjustments.summary.netImpact,
        },
        receivings: {
          totalReceivings: receivings.summary.totalReceivings,
          totalQuantity: receivings.summary.totalQuantity,
          totalCost: receivings.summary.totalCost,
        },
        ...(profitLoss && {
          // Operating Expenses (rent, payroll, utilities, etc.)
          operatingExpenses: {
            total: profitLoss.operatingExpenses.total,
            byType: profitLoss.operatingExpenses.byType,
            shrinkage: profitLoss.operatingExpenses.shrinkage,
            shrinkageLosses: profitLoss.operatingExpenses.shrinkageLosses,
            shrinkageRecovered: profitLoss.operatingExpenses.shrinkageRecovered,
          },
          // Net Profit (after all expenses), with the P&L lines behind it so a client
          // can show rows that add up: net profit includes Yastás service revenue (which
          // `sales` leaves out) and is computed from sale totals (`sales` sums sale
          // items — they differ when a discount is on the whole sale).
          netProfit: {
            amount: profitLoss.netProfit.amount,
            marginPercent: profitLoss.netProfit.marginPercent,
            yastasServiceRevenue: profitLoss.revenue.yastasServiceRevenue,
            // Net of returns, as net profit is; Ventas = salesRevenue + salesReturns, and
            // salesReturns is the period's Devoluciones (returns count when they came back).
            salesRevenue: profitLoss.revenue.netSales,
            salesReturns: profitLoss.revenue.returns,
            costOfSales: profitLoss.costOfGoodsSold.total, // net of the returned units' cost
          },
        }),
    };

    return {
      success: true,
      data: role === 'CASHIER' ? dashboardWithoutCosts(data) : data,
    };
  }

  // --------------------------------------------------------------------------
  // Batch Detail - Full history for a single FIFO batch
  // --------------------------------------------------------------------------
  @Get('batch/:batchId')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getBatchDetail(@Param('batchId') batchId: string, @Req() req: GuardedRequest) {
    const detail = await this.reportsService.getBatchDetail(batchId);

    if (!detail) {
      throw new NotFoundException(`Batch ${batchId} not found`);
    }
    // No locationId in the request for LocationGuard to check — check the batch's.
    assertLocationAccess(req, detail.locationId);

    return {
      success: true,
      data: detail,
    };
  }

  /** The latest nightly integrity run (apps/worker/src/integrity-run.ts), for the web banner; null before the first run. */
  @Get('integrity')
  @Roles('OWNER')
  async getLatestIntegrityRun() {
    return { success: true, data: await this.reportsService.getLatestIntegrityRun() };
  }
}
