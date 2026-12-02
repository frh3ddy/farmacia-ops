import { Injectable, Logger, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SquareClient, SquareError } from 'square';
import { createSquareClient } from '../square/square-client';
import type { Timecard } from 'square/api';

// ============================================================================
// Types
// ============================================================================

export interface PayrollPeriod {
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
}

export interface ShiftSummary {
  shiftId: string;
  date: string;            // Local date of the shift (YYYY-MM-DD)
  startAt: string;         // RFC3339 as returned by Square (location tz offset)
  endAt: string | null;    // null when the shift is still OPEN
  status: string | null;
  workedMinutes: number;
  hours: number;           // whole hours
  minutes: number;         // remainder minutes
  hourlyRate: number;      // dollars (major currency unit)
  currency: string;
  cost: number;            // pay for this shift, rounded to the cent
  jobTitle: string | null;
  locationId: string | null;   // our store; null if its Square location isn't one of ours
  locationName: string | null;
}

export interface StorePayroll {
  locationId: string | null;
  locationName: string | null;
  workedMinutes: number;
  cost: number;            // sum of its shifts' costs
}

export interface PayrollSummary {
  teamMemberId: string;
  period: PayrollPeriod;
  hourlyRate: number;      // most recent rate found in the period
  currency: string;
  totalWorkedMinutes: number;
  totalHours: number;
  totalMinutes: number;    // remainder minutes
  workedDays: number;      // distinct dates with at least one shift
  totalCost: number;       // sum of the stores' costs, so the rows on screen add up
  stores: StorePayroll[];
  shifts: ShiftSummary[];
}

interface TeamMemberSummary {
  id: string;
  givenName: string;
  familyName: string;
  fullName: string;
  status: string | null;
  /** Our open stores Square assigns them to. */
  locations: { locationId: string; locationName: string }[];
}

// ============================================================================
// Constants
// ============================================================================

// Default timezone used for Square workday queries. Square's own
// defaultTimezone in the workday filter is the location timezone, so we pass
// the business timezone explicitly to keep day boundaries deterministic and
// independent from the server timezone.
const DEFAULT_TIMEZONE = 'America/Mexico_City';
const DEFAULT_HOURLY_RATE_CENTS = 0;

/** The most recent hourly rate in a person's timecards (the rate for those without wage info). */
function latestRate(timecards: Timecard[]): { rateCents: number; currency: string } {
  let rateCents = DEFAULT_HOURLY_RATE_CENTS;
  let currency = 'USD';
  for (const card of timecards) {
    if (card.wage?.hourlyRate?.amount != null) {
      rateCents = Number(card.wage.hourlyRate.amount);
      currency = card.wage.hourlyRate.currency || currency;
    }
  }
  return { rateCents, currency };
}

/** Square answers an unknown timecard id with a 404 it throws. */
const isNotFound = (error: unknown) => error instanceof SquareError && error.statusCode === 404;

// ============================================================================
// Service
// ============================================================================

const badRequest = (message: string) => new HttpException({ success: false, message }, HttpStatus.BAD_REQUEST);

@Injectable()
export class LaborService {
  private readonly logger = new Logger(LaborService.name);
  private squareClient: SquareClient | null = null;

  constructor(private readonly prisma: PrismaService) {}

  // --------------------------------------------------------------------------
  // Square client (same pattern as CatalogService)
  // --------------------------------------------------------------------------

  private getSquareClient(): SquareClient {
    this.squareClient ??= createSquareClient();
    if (!this.squareClient) {
      throw new HttpException(
        { success: false, message: 'SQUARE_ACCESS_TOKEN environment variable is not set' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    return this.squareClient;
  }

  // --------------------------------------------------------------------------
  // Date helpers (timezone-safe)
  // --------------------------------------------------------------------------

  /**
   * Get the current local date (YYYY-MM-DD) in the business timezone.
   * Uses the Intl API so the result does not depend on the server timezone.
   */
  private nowInTimezone(timeZone: string = DEFAULT_TIMEZONE): {
    year: number;
    month: number;
    day: number;
  } {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());

    const get = (type: string) =>
      parseInt(parts.find(p => p.type === type)?.value || '0', 10);

    return { year: get('year'), month: get('month'), day: get('day') };
  }

  /**
   * Build a YYYY-MM-DD date string from y/m/d parts (no Date object, so no
   * timezone conversion can shift the day).
   */
  private toDateString(year: number, month: number, day: number): string {
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return `${year}-${mm}-${dd}`;
  }

  /**
   * Day-of-week of a local date without timezone interference.
   * Noon UTC is used so the weekday is the same regardless of the server tz.
   * Returns 0 = Monday ... 6 = Sunday (ISO week).
   */
  private weekdayOf(dateStr: string): number {
    const d = new Date(`${dateStr}T12:00:00Z`);
    return (d.getUTCDay() + 6) % 7; // ISO: Monday = 0
  }

  /** Add (or subtract) days to a YYYY-MM-DD string. Noon UTC is safe. */
  private addDays(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  /**
   * Resolve the requested pay period:
   * - explicit startDate/endDate win
   * - weekOffset N means "N weeks ago" (0 = current week, Monday-Sunday)
   * - default: current week (Monday-Sunday)
   */
  private resolvePeriod(options: {
    startDate?: string;
    endDate?: string;
    weekOffset?: number;
  }): PayrollPeriod {
    if (options.startDate && options.endDate) {
      return { startDate: options.startDate, endDate: options.endDate };
    }

    const now = this.nowInTimezone();
    const today = this.toDateString(now.year, now.month, now.day);
    const offset = options.weekOffset ?? 0;

    // Monday of the requested week
    const monday = this.addDays(today, -this.weekdayOf(today) - offset * 7);
    const sunday = this.addDays(monday, 6);

    return { startDate: monday, endDate: sunday };
  }

  /**
   * Extract the local date (YYYY-MM-DD) from an RFC3339 timestamp. Square
   * returns shift times already offset to the location timezone, so the date
   * portion of the string is the local business date. If the string carries a
   * different offset (e.g. UTC), convert it into the business timezone.
   */
  private localDateOf(rfc3339: string, timeZone: string): string {
    // Square location-tz timestamps look like "2019-01-25T03:11:00-05:00"
    // and endAt/createdAt in UTC look like "2020-02-07T23:11:00Z".
    const match = rfc3339.match(
      /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2})?(Z|[+-]\d{2}:\d{2})?$/,
    );

    if (match && match[2] && match[2] !== 'Z') {
      // The timestamp already carries a location offset. Take the date part
      // as-is — Square guarantees it is shifted to the location timezone.
      return match[1];
    }

    // Fallback: convert to the business timezone using the Intl API.
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(rfc3339));
    const get = (type: string) =>
      parts.find(p => p.type === type)?.value || '00';
    return `${get('year')}-${get('month')}-${get('day')}`;
  }

  // --------------------------------------------------------------------------
  // Labor math
  // --------------------------------------------------------------------------

  private minutesBetween(startAt: string, endAt?: string | null): number {
    const start = new Date(startAt).getTime();
    const end = endAt ? new Date(endAt).getTime() : Date.now();
    return Math.max(0, Math.round((end - start) / 60000));
  }

  /** A Square timecard in the payroll's shape (still named for shifts: the apps read `shiftId`). */
  private toShiftSummary(
    shift: Timecard,
    timeZone: string,
    fallbackRateCents: number,
    currency: string,
    store?: { id: string; name: string },
  ): ShiftSummary {
    const rateCents =
      shift.wage?.hourlyRate?.amount != null
        ? Number(shift.wage.hourlyRate.amount)
        : fallbackRateCents;

    const workedMinutes = this.minutesBetween(shift.startAt, shift.endAt);
    const hourlyRate = rateCents / 100;
    const cost = Math.round(((workedMinutes / 60) * hourlyRate) * 100) / 100;

    return {
      shiftId: shift.id || '',
      date: this.localDateOf(shift.startAt, timeZone),
      startAt: shift.startAt,
      endAt: shift.endAt ?? null,
      status: shift.status ?? null,
      workedMinutes,
      hours: Math.floor(workedMinutes / 60),
      minutes: workedMinutes % 60,
      hourlyRate,
      currency,
      cost,
      jobTitle: shift.wage?.title ?? null,
      locationId: store?.id ?? null,
      locationName: store?.name ?? null,
    };
  }

  // --------------------------------------------------------------------------
  // Team members
  // --------------------------------------------------------------------------

  async listTeamMembers(): Promise<TeamMemberSummary[]> {
    const client = this.getSquareClient();

    try {
      const response = await client.teamMembers.search({
        query: {
          filter: {
            status: 'ACTIVE',
            isOwner: false,
          },
        },
      });

      const members = response.teamMembers || [];
      const openStores = (await this.prisma.location.findMany({ select: { id: true, squareId: true, name: true, isActive: true } }))
        .filter((l) => l.isActive && l.squareId)
        .map((l) => ({ squareId: l.squareId, locationId: l.id, locationName: l.name }));

      return members.map(m => {
        const assigned = m.assignedLocations;
        const stores = assigned?.assignmentType === 'ALL_CURRENT_AND_FUTURE_LOCATIONS'
          ? openStores
          : openStores.filter((s) => assigned?.locationIds?.includes(s.squareId!));
        return {
          id: m.id || '',
          givenName: m.givenName || '',
          familyName: m.familyName || '',
          fullName: [m.givenName, m.familyName].filter(Boolean).join(' ').trim(),
          status: m.status ?? null,
          locations: stores.map(({ locationId, locationName }) => ({ locationId, locationName })),
        };
      });
    } catch (error) {
      this.logger.error('[LABOR] Failed to list team members', error);
      throw new HttpException(
        { success: false, message: 'Failed to fetch team members from Square' },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  /**
   * Every Square team member, active or not (a link may point to someone who
   * left), by id and full name. Null when Square fails, so the employee screens
   * still load without names.
   */
  async teamMemberDirectory(): Promise<{ id: string; fullName: string }[] | null> {
    try {
      // ponytail: one page of 200, as getShiftsByPerson.
      const { teamMembers = [] } = await this.getSquareClient().teamMembers.search({ limit: 200 });
      return teamMembers.map((m) => ({ id: m.id!, fullName: [m.givenName, m.familyName].filter(Boolean).join(' ').trim() }));
    } catch (error) {
      this.logger.error('[LABOR] Failed to read the team member directory', error);
      return null;
    }
  }

  /** Who is clocked in now (open timecards) at one store of ours, or at all of them. */
  async getActiveShifts(locationId?: string) {
    const locations = await this.prisma.location.findMany({ select: { id: true, squareId: true, name: true } });
    const storeBySquareId = new Map(locations.map((l) => [l.squareId, l]));
    const store = locationId ? locations.find((l) => l.id === locationId && l.squareId) : undefined;
    if (locationId && !store) throw new NotFoundException(`No se encontró la sucursal ${locationId}`);

    const client = this.getSquareClient();
    try {
      // ponytail: one page of 200 open timecards — more people than that never clock in at once.
      const { timecards = [] } = await client.labor.searchTimecards({
        query: { filter: { status: 'OPEN', ...(store && { locationIds: [store.squareId!] }) } },
        limit: 200,
      });
      const ours = timecards.filter((t) => storeBySquareId.has(t.locationId));
      const ids = [...new Set(ours.map((t) => t.teamMemberId))];
      const members = await Promise.all(ids.map((teamMemberId) => client.teamMembers.get({ teamMemberId })));
      const nameOf = new Map(members.map(({ teamMember: m }) => [m?.id, [m?.givenName, m?.familyName].filter(Boolean).join(' ')]));
      return ours.map((t) => ({
        teamMemberId: t.teamMemberId,
        name: nameOf.get(t.teamMemberId) || null,
        locationId: storeBySquareId.get(t.locationId)!.id,
        startAt: t.startAt,
      }));
    } catch (error) {
      this.logger.error('[LABOR] Failed to list active shifts', error);
      throw new HttpException({ success: false, message: 'Failed to fetch active shifts from Square' }, HttpStatus.BAD_GATEWAY);
    }
  }

  // --------------------------------------------------------------------------
  // Timecards + payroll summary
  // --------------------------------------------------------------------------

  async getPayrollSummary(
    teamMemberId: string,
    options: { startDate?: string; endDate?: string; weekOffset?: number; locationId?: string },
  ): Promise<PayrollSummary> {
    if (!teamMemberId) {
      throw new HttpException(
        { success: false, message: 'teamMemberId is required' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const period = this.resolvePeriod(options);

    if (period.startDate > period.endDate) {
      throw new HttpException(
        { success: false, message: 'La fecha de inicio debe ser anterior o igual a la de fin' },
        HttpStatus.BAD_REQUEST,
      );
    }

    const locations = await this.prisma.location.findMany({ select: { id: true, squareId: true, name: true } });
    const storeBySquareId = new Map(locations.map((l) => [l.squareId, l]));
    const store = options.locationId ? locations.find((l) => l.id === options.locationId && l.squareId) : undefined;
    if (options.locationId && !store) throw new NotFoundException(`No se encontró la sucursal ${options.locationId}`);

    const client = this.getSquareClient();
    const timeZone = DEFAULT_TIMEZONE;

    this.logger.log(
      `[LABOR] Searching timecards: teamMemberId=${teamMemberId} period=${period.startDate}..${period.endDate}`,
    );

    try {
      const shifts = await this.searchTimecards(client, period, {
        teamMemberIds: [teamMemberId],
        ...(store && { locationIds: [store.squareId!] }),
      });

      this.logger.log(
        `[LABOR] Found ${shifts.length} timecard(s) for ${teamMemberId} in ${period.startDate}..${period.endDate}`,
      );

      if (shifts.length === 0) {
        // Diagnostic: fetch without workday filter to see if the team member
        // has ANY timecards at all (helps distinguish "none ever" from
        // "workday filter excluded them").
        const probe = await client.labor.searchTimecards({
          query: {
            filter: { teamMemberIds: [teamMemberId] },
            sort: { field: 'START_AT', order: 'DESC' },
          },
          limit: 10,
        });
        const probeShifts = probe.timecards || [];
        this.logger.warn(
          `[LABOR] No timecards in period ${period.startDate}..${period.endDate}. ` +
            `Team member has ${probeShifts.length} total timecard(s) (latest 10). ` +
            `Dates: ${probeShifts.map(s => (s.startAt || '').slice(0, 10)).join(', ') || 'none'}; ` +
            `Locations: ${[...new Set(probeShifts.map(s => s.locationId))].join(', ') || 'none'}; ` +
            `Statuses: ${[...new Set(probeShifts.map(s => s.status))].join(', ') || 'none'}`,
        );
      }

      // Most recent hourly rate found in the period (used as the payroll rate
      // and as fallback for shifts without wage info).
      const { rateCents, currency } = latestRate(shifts);

      const summaries = shifts.map(s =>
        this.toShiftSummary(s, timeZone, rateCents, currency, storeBySquareId.get(s.locationId)),
      );

      // Added in cents, so a store is exactly its shifts and the total exactly its stores.
      const byStore = new Map<string | null, StorePayroll & { cents: number }>();
      for (const s of summaries) {
        const row = byStore.get(s.locationId) ?? { locationId: s.locationId, locationName: s.locationName, workedMinutes: 0, cost: 0, cents: 0 };
        row.workedMinutes += s.workedMinutes;
        row.cents += Math.round(s.cost * 100);
        byStore.set(s.locationId, row);
      }
      const stores = [...byStore.values()].map(({ cents, ...row }) => ({ ...row, cost: cents / 100 }));

      const totalWorkedMinutes = summaries.reduce(
        (acc, s) => acc + s.workedMinutes,
        0,
      );
      const workedDays = new Set(summaries.map(s => s.date)).size;
      const hourlyRate = rateCents / 100;
      const totalCost = [...byStore.values()].reduce((acc, row) => acc + row.cents, 0) / 100;

      return {
        teamMemberId,
        period,
        hourlyRate,
        currency,
        totalWorkedMinutes,
        totalHours: Math.floor(totalWorkedMinutes / 60),
        totalMinutes: totalWorkedMinutes % 60,
        workedDays,
        totalCost,
        stores,
        shifts: summaries,
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error('[LABOR] Failed to search timecards', error);
      throw new HttpException(
        { success: false, message: 'Failed to fetch timecards from Square' },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  /** Every timecard in the period's workdays (store clock) matching `filter`, all pages. */
  private async searchTimecards(
    client: SquareClient,
    period: { startDate: string; endDate: string },
    filter: { teamMemberIds?: string[]; locationIds?: string[] },
  ): Promise<Timecard[]> {
    const timecards: Timecard[] = [];
    let cursor: string | undefined = undefined;
    do {
      const response = await client.labor.searchTimecards({
        query: {
          filter: {
            ...filter,
            workday: {
              dateRange: { startDate: period.startDate, endDate: period.endDate },
              matchTimecardsBy: 'START_AT',
              defaultTimezone: DEFAULT_TIMEZONE,
            },
          },
          sort: { field: 'START_AT', order: 'ASC' },
        },
        limit: 200,
        ...(cursor && { cursor }),
      });
      timecards.push(...(response.timecards || []));
      cursor = response.cursor || undefined;
    } while (cursor);
    return timecards;
  }

  /**
   * Everyone's shifts in the period at every store, by person: one timecard
   * search for all of them. Someone deactivated in Square is listed while they
   * have shifts (they're still owed); active people are listed even with none
   * (a fixed salary doesn't need them).
   */
  async getShiftsByPerson(startDate: string, endDate: string): Promise<{ teamMemberId: string; name: string; shifts: ShiftSummary[] }[]> {
    const locations = await this.prisma.location.findMany({ select: { id: true, squareId: true, name: true } });
    const storeBySquareId = new Map(locations.map((l) => [l.squareId, l]));
    const client = this.getSquareClient();
    try {
      // ponytail: one page of 200 team members; follow the cursor if the staff ever grows past it.
      const [timecards, { teamMembers = [] }] = await Promise.all([
        this.searchTimecards(client, { startDate, endDate }, {}),
        client.teamMembers.search({ limit: 200 }),
      ]);
      const byPerson = new Map<string, Timecard[]>();
      for (const card of timecards) {
        if (!byPerson.has(card.teamMemberId!)) byPerson.set(card.teamMemberId!, []);
        byPerson.get(card.teamMemberId!)!.push(card);
      }
      const names = new Map(teamMembers.map((m) => [m.id!, [m.givenName, m.familyName].filter(Boolean).join(' ').trim()]));
      const ids = [...new Set([...teamMembers.filter((m) => m.status === 'ACTIVE' || byPerson.has(m.id!)).map((m) => m.id!), ...byPerson.keys()])];
      return ids.map((id) => {
        const cards = byPerson.get(id) ?? [];
        const { rateCents, currency } = latestRate(cards);
        return {
          teamMemberId: id,
          name: names.get(id) || id,
          shifts: cards.map((c) => this.toShiftSummary(c, DEFAULT_TIMEZONE, rateCents, currency, storeBySquareId.get(c.locationId))),
        };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error('[LABOR] Failed to read timecards by person', error);
      throw new HttpException({ success: false, message: 'Failed to fetch timecards from Square' }, HttpStatus.BAD_GATEWAY);
    }
  }

  // --------------------------------------------------------------------------
  // Shift time adjustment
  // --------------------------------------------------------------------------

  async updateShiftTimes(
    shiftId: string,
    updates: { startAt?: string; endAt?: string | null },
    assertAccess: (locationId: string) => void,
  ) {
    if (updates.startAt === undefined && updates.endAt === undefined) {
      throw badRequest('Indica la hora de entrada, la de salida o ambas');
    }
    const client = this.getSquareClient();
    const { timecard, store } = await this.shiftAt(shiftId, assertAccess);

    const startAt = updates.startAt ?? timecard.startAt;
    const endAt = updates.endAt !== undefined ? updates.endAt : (timecard.endAt ?? null);
    const start = Date.parse(startAt ?? '');
    const end = endAt === null ? null : Date.parse(endAt);
    if (isNaN(start) || (end !== null && isNaN(end))) {
      throw badRequest('Hora no válida: usa fecha y hora con zona, p. ej. 2026-10-20T09:00:00-06:00');
    }
    if (end === null && timecard.endAt) throw badRequest('Un turno cerrado necesita hora de salida');
    if (end !== null && end <= start) throw badRequest('La salida debe ser después de la entrada');
    // ponytail: one minute of slack for a phone clock a little ahead; widen it if real clocks drift more.
    if (Math.max(start, end ?? 0) > Date.now() + 60_000) throw badRequest('No puedes registrar horas futuras');

    try {
      // Square requires full precision RFC3339 with offset; seconds are
      // truncated by Square. The version guards against a concurrent edit.
      const result = await client.labor.updateTimecard({
        id: shiftId,
        timecard: { ...timecard, startAt, endAt, version: timecard.version },
      });
      const saved = result.timecard;
      if (!saved) throw new Error('Square did not return the updated timecard');

      const rateCents =
        saved.wage?.hourlyRate?.amount != null ? Number(saved.wage.hourlyRate.amount) : DEFAULT_HOURLY_RATE_CENTS;
      return this.toShiftSummary(saved, saved.timezone || DEFAULT_TIMEZONE, rateCents, saved.wage?.hourlyRate?.currency || 'USD', store);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isNotFound(error)) throw this.timecardNotFound(shiftId);
      this.logger.error(`[LABOR] Failed to update timecard ${shiftId}`, error);
      throw new HttpException(
        { success: false, message: 'Square no aceptó el cambio del turno; no se cambió nada' },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  /** The timecard and our store for it, once the caller may touch that store (404 for an unknown id). */
  private async shiftAt(shiftId: string, assertAccess: (locationId: string) => void) {
    if (!shiftId) throw badRequest('shiftId is required');
    let timecard: Timecard | undefined;
    try {
      ({ timecard } = await this.getSquareClient().labor.retrieveTimecard({ id: shiftId }));
    } catch (error) {
      if (isNotFound(error)) throw this.timecardNotFound(shiftId);
      this.logger.error(`[LABOR] Failed to read timecard ${shiftId}`, error);
      throw new HttpException(
        { success: false, message: 'No pudimos leer el turno en Square; inténtalo de nuevo' },
        HttpStatus.BAD_GATEWAY,
      );
    }
    if (!timecard) throw this.timecardNotFound(shiftId);
    const stores = await this.prisma.location.findMany({ select: { id: true, squareId: true, name: true } });
    const store = stores.find((l) => l.squareId && l.squareId === timecard.locationId);
    assertAccess(store?.id ?? ''); // a Square location we don't know: only the owner may touch it
    return { timecard, store: store && { id: store.id, name: store.name } };
  }

  private timecardNotFound(id: string): HttpException {
    return new HttpException(
      { success: false, message: `No se encontró el turno ${id} en Square` },
      HttpStatus.NOT_FOUND,
    );
  }

  // --------------------------------------------------------------------------
  // Shift deletion (e.g. accidental clock-in)
  // --------------------------------------------------------------------------

  async deleteShift(shiftId: string, assertAccess: (locationId: string) => void): Promise<void> {
    await this.shiftAt(shiftId, assertAccess);
    try {
      await this.getSquareClient().labor.deleteTimecard({ id: shiftId });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isNotFound(error)) throw this.timecardNotFound(shiftId);
      this.logger.error(`[LABOR] Failed to delete timecard ${shiftId}`, error);
      throw new HttpException(
        { success: false, message: 'Square no borró el turno; inténtalo de nuevo' },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }
}
