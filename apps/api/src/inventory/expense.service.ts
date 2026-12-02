import { Injectable, Logger, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { listLimit } from './list-limit';
import { employeeNames } from './movement-list';
import { split, expensePeriodOverlaps, expenseShareDecimal, expenseSharesByMonth, reportDays } from './expense-period';
import { Prisma, ExpenseType } from '@prisma/client';

// ============================================================================
// Types
// ============================================================================

interface CreateExpenseInput {
  locationId: string | null; // null: general (business-wide)
  type: ExpenseType;
  amount: number;
  date: Date;
  periodStart?: string | null; // YYYY-MM-DD store days, both or neither; two nulls clear it on update
  periodEnd?: string | null;
  description?: string;
  vendor?: string;
  reference?: string;
  isPaid?: boolean;
  paidAt?: Date;
  notes?: string;
  createdBy?: string;
  clientRequestId?: string; // Dedup key for offline-queue replay (iOS)
}

interface ExpenseSummary {
  period: { startDate?: Date; endDate?: Date };
  locationId?: string | null;
  totals: {
    totalExpenses: string;
    expenseCount: number;
    paidExpenses: string;
    unpaidExpenses: string;
  };
  byType: Array<{
    type: ExpenseType;
    total: string;
    count: number;
    percentage: string;
  }>;
  byMonth?: Array<{
    month: string;
    total: string;
    count: number;
  }>;
}

/** The controller's DTO is a plain interface, so nothing has checked what the client sent. */
export function assertAmount(amount: unknown): asserts amount is number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    throw new BadRequestException('El monto del gasto debe ser un número mayor que cero');
  }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** The period as stored (@db.Date), or a 400 in Spanish. Neither end: no period. */
export function periodData(start?: string | null, end?: string | null) {
  if (!start && !end) return {};
  if (!start || !end) throw new BadRequestException('El periodo necesita inicio y fin');
  if (![start, end].every((d) => DATE_ONLY.test(d) && !isNaN(Date.parse(`${d}T00:00:00Z`)))) {
    throw new BadRequestException('El periodo debe tener fechas AAAA-MM-DD');
  }
  if (end < start) throw new BadRequestException('El fin del periodo no puede ser antes del inicio');
  return { periodStart: new Date(`${start}T00:00:00Z`), periodEnd: new Date(`${end}T00:00:00Z`) };
}

/** undefined: every store and general; null: general only; an id: that store. */
const locationWhere = (locationId?: string | null): Prisma.ExpenseWhereInput =>
  locationId === undefined ? {} : { locationId };

// ============================================================================
// Service
// ============================================================================

@Injectable()
export class ExpenseService {
  private readonly logger = new Logger(ExpenseService.name);

  constructor(private readonly prisma: PrismaService) {}

  // --------------------------------------------------------------------------
  // Create expense
  // --------------------------------------------------------------------------
  async createExpense(input: CreateExpenseInput) {
    this.logger.log(`[EXPENSE] Creating ${input.type} expense: $${input.amount}`);
    assertAmount(input.amount);
    const period = periodData(input.periodStart, input.periodEnd);

    // Idempotent replay: the offline-queue (iOS) may retry a write whose
    // original response was lost after it actually committed. Recognize the
    // client-supplied dedup key and return the existing row instead of
    // creating a duplicate expense.
    if (input.clientRequestId) {
      const existing = await this.findByClientRequestId(input);
      if (existing) {
        this.logger.log(`[EXPENSE] Duplicate clientRequestId ${input.clientRequestId} — returning existing expense ${existing.id}`);
        return existing;
      }
    }

    const expense = await this.prisma.expense.create({
      data: {
        locationId: input.locationId,
        type: input.type,
        amount: new Prisma.Decimal(input.amount),
        date: input.date,
        ...period,
        description: input.description,
        vendor: input.vendor,
        reference: input.reference,
        isPaid: input.isPaid ?? true,
        paidAt: input.paidAt,
        notes: input.notes,
        createdBy: input.createdBy,
        clientRequestId: input.clientRequestId,
      },
      include: {
        location: { select: { id: true, name: true } },
      },
    }).catch(async (error) => {
      // Two copies of the same replay raced past the lookup above; the loser's
      // insert hits the unique dedup key.
      if (input.clientRequestId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.findByClientRequestId(input);
        if (existing) return existing;
      }
      throw error;
    });

    return expense;
  }

  private async findByClientRequestId(input: CreateExpenseInput) {
    const existing = await this.prisma.expense.findUnique({
      where: { clientRequestId: input.clientRequestId },
      include: { location: { select: { id: true, name: true } } },
    });
    if (!existing) return null;
    // A replay repeats its request exactly. Anything else reusing the key is a
    // client bug — or a probe for another location's expense.
    const sameRequest = existing.locationId === input.locationId
      && existing.type === input.type
      && existing.amount.equals(input.amount);
    if (!sameRequest) {
      throw new ConflictException({ success: false, code: 'CLIENT_REQUEST_ID_REUSED', message: 'This clientRequestId was already used for a different expense' });
    }
    return existing;
  }

  // --------------------------------------------------------------------------
  // Payroll: one expense per store, by the minutes worked there
  // --------------------------------------------------------------------------
  async createPayrollExpenses(input: {
    teamMemberId: string;
    periodStart?: string;
    periodEnd?: string;
    amount: number;
    date: Date;
    reference?: string;
    createdBy?: string;
    clientRequestId?: string;
    /** Book only this store's minutes; `amount` is then that store's part. */
    locationId?: string;
    /** Minutes per store in the period (the labor payroll summary); asked only once the request is valid. */
    hours: () => Promise<{ locationId: string; workedMinutes: number }[]>;
    /** Throws unless the payer may book at this store. */
    assertAccess: (locationId: string) => void;
    /** The person's name, for refusals. */
    personName: () => Promise<string>;
  }) {
    // A replay's expenses carry "<clientRequestId>:<locationId>" (the column is
    // unique). Found by the prefix, before asking Square: the hours may have
    // changed since (or Square may be down), and the payment was already booked.
    const replayed = async (db: Pick<Prisma.TransactionClient, 'expense'> = this.prisma) => {
      if (!input.clientRequestId) return [];
      const existing = await db.expense.findMany({
        where: { clientRequestId: { startsWith: `${input.clientRequestId}:` } },
        orderBy: { createdAt: 'asc' },
      });
      // A replay repeats its request: same person, same total.
      const total = existing.reduce((sum, e) => sum.add(e.amount), new Prisma.Decimal(0));
      if (existing.length && (existing.some((e) => e.teamMemberId !== input.teamMemberId) || !total.equals(input.amount))) {
        throw new ConflictException({ success: false, code: 'CLIENT_REQUEST_ID_REUSED', message: 'This clientRequestId was already used for a different expense' });
      }
      return existing;
    };
    const existing = await replayed();
    if (existing.length) return existing;

    assertAmount(input.amount);
    const period = periodData(input.periodStart ?? null, input.periodEnd ?? null);
    if (!period.periodStart) throw new BadRequestException('El periodo necesita inicio y fin');
    const storeName = async (id: string) => (await this.prisma.location.findUnique({ where: { id }, select: { name: true } }))?.name;
    if (input.locationId) {
      // Access first: a payer without access gets the same 403 for an unknown id
      // as for a real store they can't reach, so ids can't be probed.
      input.assertAccess(input.locationId);
      if (!(await storeName(input.locationId))) throw new NotFoundException('Sucursal no encontrada');
    }

    // A fixed salary is booked whole at the home store, without asking Square,
    // whatever locationId was sent (iOS managers send their session store, as
    // they can't read payroll-config).
    const config = await this.prisma.payrollConfig.findUnique({ where: { teamMemberId: input.teamMemberId } });
    let worked: { locationId: string; workedMinutes: number }[];
    if (config?.mode === 'FIXED' && config.homeLocationId) {
      const home = config.homeLocationId;
      // Access first: nothing about the home store is looked up or revealed before it.
      input.assertAccess(home);
      // One store with a token minute, so the minute split gives it the whole amount.
      worked = [{ locationId: home, workedMinutes: 1 }];
    } else if (input.locationId) {
      worked = (await input.hours()).filter((s) => s.locationId === input.locationId && s.workedMinutes > 0);
      if (!worked.length) throw new BadRequestException(`Sin horas registradas en ${await storeName(input.locationId)} en el periodo`);
    } else {
      worked = (await input.hours()).filter((s) => s.workedMinutes > 0);
      if (!worked.length) throw new BadRequestException('Sin horas registradas en el periodo');
      for (const s of worked) input.assertAccess(s.locationId);
    }
    const keys = input.clientRequestId ? worked.map((s) => `${input.clientRequestId}:${s.locationId}`) : [];

    const cents = split(BigInt(new Prisma.Decimal(input.amount).mul(100).toFixed(0)), worked.map((s) => BigInt(s.workedMinutes)));
    // The same lock as /upcoming/:id/pay, so the two paths never book one person twice.
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('payroll-pay'))`;
      // A copy of this request may have committed while we waited for the lock:
      // its rows would read as already paid below.
      const committed = await replayed(tx);
      if (committed.length) return { created: committed };
      const paid = await tx.expense.findFirst({
        where: {
          type: 'PAYROLL', teamMemberId: input.teamMemberId, locationId: { in: worked.map((s) => s.locationId) },
          periodStart: { lte: period.periodEnd! }, periodEnd: { gte: period.periodStart! },
        },
        select: { locationId: true, location: { select: { name: true } } },
      });
      // The name comes from Square: ask it after the lock is let go (below).
      if (paid) return { paidAt: paid.location?.name };
      const created = [];
      for (const [i, s] of worked.entries()) {
        created.push(await tx.expense.create({
          data: {
            locationId: s.locationId,
            type: 'PAYROLL',
            amount: new Prisma.Decimal(cents[i].toString()).div(100),
            date: input.date,
            ...period,
            teamMemberId: input.teamMemberId,
            reference: input.reference,
            createdBy: input.createdBy,
            clientRequestId: keys[i],
          },
        }));
      }
      return { created };
    }).catch(async (error) => {
      // Copies of this request are caught by the lookup inside the lock; this is a
      // key reused by a write outside the lock (createExpense) racing this insert.
      if (keys.length && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await replayed();
        if (existing.length) return { created: existing };
      }
      throw error;
    });
    if ('paidAt' in result) {
      throw new ConflictException(`Ya se le pagó a ${await input.personName()} en ${result.paidAt} por un periodo que se cruza`);
    }
    return result.created;
  }

  // --------------------------------------------------------------------------
  // Update expense
  // --------------------------------------------------------------------------
  async updateExpense(id: string, updates: Partial<CreateExpenseInput>) {
    if (updates.amount !== undefined) assertAmount(updates.amount);
    // Both ends are sent together; two nulls clear the period.
    const period = updates.periodStart !== undefined || updates.periodEnd !== undefined
      ? { periodStart: null, periodEnd: null, ...periodData(updates.periodStart, updates.periodEnd) }
      : {};
    const expense = await this.prisma.expense.update({
      where: { id },
      data: {
        ...(updates.type && { type: updates.type }),
        ...(updates.amount !== undefined && { amount: new Prisma.Decimal(updates.amount) }),
        ...(updates.date && { date: updates.date }),
        ...period,
        ...(updates.description !== undefined && { description: updates.description }),
        ...(updates.vendor !== undefined && { vendor: updates.vendor }),
        ...(updates.reference !== undefined && { reference: updates.reference }),
        ...(updates.isPaid !== undefined && { isPaid: updates.isPaid }),
        ...(updates.paidAt !== undefined && { paidAt: updates.paidAt }),
        ...(updates.notes !== undefined && { notes: updates.notes }),
      },
      include: {
        location: { select: { id: true, name: true } },
      },
    });

    return expense;
  }

  // --------------------------------------------------------------------------
  // Delete expense
  // --------------------------------------------------------------------------
  async deleteExpense(id: string) {
    await this.prisma.expense.delete({ where: { id } });
    return { success: true };
  }

  // --------------------------------------------------------------------------
  // Get expense
  // --------------------------------------------------------------------------
  async getExpense(id: string) {
    const expense = await this.prisma.expense.findUnique({
      where: { id },
      include: {
        location: { select: { id: true, name: true } },
      },
    });

    if (!expense) {
      throw new NotFoundException(`Expense ${id} not found`);
    }

    const [named] = await this.withCreatorNames([expense]);
    return named;
  }

  /** Who recorded each expense, by name (null when unknown). */
  private async withCreatorNames<T extends { createdBy: string | null }>(rows: T[]) {
    const nameOf = await employeeNames(this.prisma, rows.map((r) => r.createdBy));
    return rows.map((r) => ({ ...r, createdByName: nameOf(r.createdBy) }));
  }

  // --------------------------------------------------------------------------
  // List expenses
  // --------------------------------------------------------------------------
  async listExpenses(options: {
    locationId?: string | null;
    type?: ExpenseType;
    startDate?: Date;
    endDate?: Date;
    isPaid?: boolean;
    limit?: number;
  }) {
    const { locationId, type, startDate, endDate, isPaid, limit } = options;

    const expenses = await this.prisma.expense.findMany({
      where: {
        ...locationWhere(locationId),
        ...(type && { type }),
        ...expensePeriodOverlaps(startDate, endDate),
        ...(isPaid !== undefined && { isPaid }),
      },
      include: {
        location: { select: { id: true, name: true } },
      },
      orderBy: { date: 'desc' },
      take: listLimit(limit),
    });
    return this.withCreatorNames(expenses);
  }

  // --------------------------------------------------------------------------
  // Get expense summary
  // --------------------------------------------------------------------------
  async getExpenseSummary(options: {
    locationId?: string | null;
    startDate?: Date;
    endDate?: Date;
    includeMonthly?: boolean;
  }): Promise<ExpenseSummary> {
    const { locationId, startDate, endDate, includeMonthly } = options;

    const expenses = await this.prisma.expense.findMany({
      where: { ...locationWhere(locationId), ...expensePeriodOverlaps(startDate, endDate) },
    });
    const [startDay, endDay] = reportDays(startDate, endDate);

    // Calculate totals
    let totalExpenses = new Prisma.Decimal(0);
    let paidExpenses = new Prisma.Decimal(0);
    let unpaidExpenses = new Prisma.Decimal(0);

    const byTypeMap = new Map<ExpenseType, { total: Prisma.Decimal; count: number }>();
    const byMonthMap = new Map<string, { total: Prisma.Decimal; count: number }>();

    for (const expense of expenses) {
      // Only the part of its period inside the range counts.
      const share = expenseShareDecimal(expense, startDay, endDay);
      totalExpenses = totalExpenses.add(share);

      if (expense.isPaid) {
        paidExpenses = paidExpenses.add(share);
      } else {
        unpaidExpenses = unpaidExpenses.add(share);
      }

      // By type
      const typeEntry = byTypeMap.get(expense.type);
      if (typeEntry) {
        typeEntry.total = typeEntry.total.add(share);
        typeEntry.count++;
      } else {
        byTypeMap.set(expense.type, { total: share, count: 1 });
      }

      // By month: a period across months counts in each, by its share.
      if (includeMonthly) {
        for (const [monthKey, monthShare] of expenseSharesByMonth(expense, startDay, endDay)) {
          const monthEntry = byMonthMap.get(monthKey);
          if (monthEntry) {
            monthEntry.total = monthEntry.total.add(monthShare);
            monthEntry.count++;
          } else {
            byMonthMap.set(monthKey, { total: new Prisma.Decimal(monthShare), count: 1 });
          }
        }
      }
    }

    // Build by-type array with percentages
    const byType = Array.from(byTypeMap.entries())
      .map(([type, data]) => ({
        type,
        total: data.total.toString(),
        count: data.count,
        percentage: totalExpenses.gt(0)
          ? data.total.div(totalExpenses).mul(100).toFixed(2)
          : '0.00',
      }))
      .sort((a, b) => parseFloat(b.total) - parseFloat(a.total));

    // Build by-month array
    const byMonth = includeMonthly
      ? Array.from(byMonthMap.entries())
          .map(([month, data]) => ({
            month,
            total: data.total.toString(),
            count: data.count,
          }))
          .sort((a, b) => a.month.localeCompare(b.month))
      : undefined;

    return {
      period: { startDate, endDate },
      locationId,
      totals: {
        totalExpenses: totalExpenses.toString(),
        expenseCount: expenses.length,
        paidExpenses: paidExpenses.toString(),
        unpaidExpenses: unpaidExpenses.toString(),
      },
      byType,
      byMonth,
    };
  }

  // --------------------------------------------------------------------------
  // Get expense types
  // --------------------------------------------------------------------------
  getExpenseTypes() {
    return Object.values(ExpenseType).map(type => ({
      value: type,
      label: type.replace(/_/g, ' ').toLowerCase().replace(/^\w/, c => c.toUpperCase()),
    }));
  }
}
