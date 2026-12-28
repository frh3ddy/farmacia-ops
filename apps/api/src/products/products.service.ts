import { sueltoCtes } from '../stock-alerts/suelto-links';
import { Injectable, Logger, BadRequestException, BadGatewayException, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Square, SquareClient } from 'square';
import { findSquareVariationId, isSquareMapping, preferredMapping } from '../inventory/square-sync';
import { assertCutOver } from '../inventory/cutover-gate';
import { createSquareClient } from '../square/square-client';
import { Prisma, PackagingType, PharmaceuticalForm, AdministrationRoute, Product } from '@prisma/client';
import { findOrCreateActiveIngredient, findOrCreateMedicationDefinition } from './medication-definition';
import { findOrCreateLaboratory } from './laboratory';
import { refuseTakenBarcodes } from './barcode-owner';
import { randomUUID } from 'crypto';
import { deriveName, derivePresentation, type Substance } from './derived-naming';
import { normalizeSearchAliases } from './catalog-search';
import { findSearchMatchIds, sortByIdOrder } from './product-search';
import { productsWithoutCostSql, type ProductWithoutCost } from './products-without-cost';
import { soldAt } from './catalog-product-view';
import { countFacets, hasFacets, matchesFacets, type FacetRow, type FacetSelection } from './product-facets';
import { nextSyncCursor, parseSyncCursor } from './product-sync-cursor';
import { businessDay, expiryDayStart, parseBusinessDate } from '../inventory/business-date';

/** The initial stock's lote, trimmed and capped like a count lot's; null when blank. */
const initialLotNumber = (batchNumber?: string) => batchNumber?.trim().slice(0, 100) || null;

// Currency constant - must match Square merchant account currency
// Square merchant is configured with USD
const CURRENCY = 'USD';

/** A product as a cashier sees it: stock and selling price, nothing the pharmacy paid (descriptions can hold typed-in costs). */
export function withoutCosts<
  T extends {
    averageCost?: unknown;
    squareDescription?: unknown;
    priceSince?: unknown; // only for the cost warning ("same price, cost went up")
    catalogMappings?: { priceChangedAt?: unknown }[];
    inventories?: { unitCost?: unknown; costSource?: unknown }[];
    receivings?: { unitCost?: unknown; totalCost?: unknown }[];
  },
>(product: T) {
  const { averageCost, squareDescription, priceSince, catalogMappings, inventories, receivings, ...rest } = product;
  return {
    ...rest,
    ...(catalogMappings && { catalogMappings: catalogMappings.map(({ priceChangedAt, ...mapping }) => mapping) }),
    ...(inventories && { inventories: inventories.map(({ unitCost, costSource, ...batch }) => batch) }),
    ...(receivings && { receivings: receivings.map(({ unitCost, totalCost, ...receiving }) => receiving) }),
  };
}

/**
 * The only Square location a new item is sold at: its one store's, or
 * undefined when it is sold everywhere (no store).
 */
function onlySquareLocation(soldOnlyAt: { squareId: string | null } | null): string | undefined {
  if (!soldOnlyAt) return undefined;
  if (!soldOnlyAt.squareId) {
    throw new BadRequestException('El producto se vende solo en esta sucursal, y la sucursal no está en Square');
  }
  return soldOnlyAt.squareId;
}

const isUniqueViolation = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

export interface CreateProductInput {
  name: string;
  sku?: string;
  gtin?: string; // the box barcode (8, 12, 13 or 14 digits), sent to Square as the variation upc
  description?: string;
  sellingPrice: number; // Price in dollars (e.g., 45.50)
  costPrice?: number; // Initial cost price in dollars
  initialStock?: number; // Initial inventory quantity
  batchNumber?: string; // The initial stock's lote (requires initialStock)
  expiryDate?: string; // The initial stock's caducidad, YYYY-MM-DD (requires initialStock)
  supplierId?: string; // Supplier the initial stock came from (requires initialStock + costPrice)
  locationId: string; // Required for inventory and Square sync
  syncToSquare?: boolean; // Default true
  categoryId?: string;
  labId?: string;
  medicationType?: 'GENERIC' | 'BRAND' | 'SIMILAR';
  medicationDefinitionId?: string;
  presentation?: string;
  requiresPrescription?: boolean;
  isControlled?: boolean;
  primaryPackaging?: PackagingType;
  secondaryPackaging?: PackagingType;
  quantity?: number;
  // Content of one primary package (e.g. ml per bottle) — see derived-naming.ts.
  primaryContent?: number;
  manualName?: string;
  manualPresentation?: string;
  // Sueltos: links this (box) product to its already-existing loose
  // counterpart Product, so break-bulk knows where converted stock goes.
  looseProductId?: string;
  // Brand-name search tags (e.g. a generic's known brand names: "Tylenol",
  // "Panadol") — matched in catalog-search.service.ts, not a Product relation.
  searchAliases?: string[];
  // Dedup key for a retried create: becomes the product's id.
  clientRequestId?: string;
  // false: sold only at the creating store (e.g. a single toy). Default true.
  soldAtAllLocations?: boolean;
  // Find-or-create by name when labId isn't already known.
  labName?: string;
  // Inline info to find-or-create a medication definition when medicationDefinitionId isn't known.
  medication?: {
    name: string;
    form: PharmaceuticalForm;
    route: AdministrationRoute;
    strength: string;
    activeIngredients: { name: string; concentrationValue?: number; concentrationUnit?: string }[];
  };
}

export interface UpdatePriceInput {
  productId: string;
  sellingPrice: number; // New price in dollars
  locationId: string;
  syncToSquare?: boolean;
  applyToAllLocations?: boolean; // If true, update price at all Square locations
}

type CreatedProduct = Prisma.ProductGetPayload<{
  include: { catalogMappings: { include: { location: true } }; inventories: true };
}>;

type PricedProduct = Prisma.ProductGetPayload<{
  include: { category: true; catalogMappings: { include: { location: true } }; inventories: true };
}> & { sellingPrice: number; currency: string; totalInventory: number; averageCost: number | null; hasSquareSync: boolean };

export interface ProductResult {
  product: CreatedProduct | null;
  squareSynced: boolean;
  squareItemId?: string;
  squareVariationId?: string;
  inventoryCreated: boolean;
  message: string;
}

export interface PriceUpdateResult {
  product: PricedProduct | null;
  previousPrice: number | null;
  newPrice: number;
  squareSynced: boolean;
  message: string;
}

export interface ImageUploadResult {
  imageUrl: string;
  squareSynced: boolean;
  squareImageId?: string;
  message: string;
}

/** A selling price from untyped JSON: "abc" or NaN would reach the catalog and Square. */
function assertSellingPrice(sellingPrice: unknown): void {
  if (typeof sellingPrice !== 'number' || !Number.isFinite(sellingPrice)) {
    throw new BadRequestException('El precio de venta debe ser un número');
  }
  if (sellingPrice < 0) {
    throw new BadRequestException('El precio de venta no puede ser negativo');
  }
}

const isOneOf = (values: readonly string[], value: unknown) => typeof value === 'string' && values.includes(value);
const medicationTypes = ['GENERIC', 'BRAND', 'SIMILAR'] as const;

/** Refuses the first field that is set but isn't what its name says. */
function assertFieldTypes(fields: Array<[value: unknown, isValid: (value: unknown) => boolean, message: string]>): void {
  const invalid = fields.find(([value, isValid]) => value != null && !isValid(value));
  if (invalid) throw new BadRequestException(invalid[2]);
}

const isWholeNumber = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0;

function assertWordList(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new BadRequestException(`${label} deben ser una lista de palabras`);
  }
}

/** The product-info chips Editar producto can fold into a PARTS name (#21). */
const NAME_PARTS = ['brand', 'size', 'sterile', 'pieces'] as const;

/** baseName + the chosen parts, in display order; a part with no value is left out. */
function buildPartsName(baseName: string, parts: string[], values: { brand: string | null; size: string | null; isSterile: boolean | null; pieces: number | null }): string {
  return [
    baseName,
    parts.includes('brand') && values.brand,
    parts.includes('size') && values.size,
    parts.includes('sterile') && values.isSterile && 'Estéril',
    parts.includes('pieces') && values.pieces && `c/${values.pieces}`,
  ]
    .filter((part): part is string => typeof part === 'string')
    .join(' ');
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The stock and margin chips over the product list (expiring and at-risk come from aging). */
export const PRODUCT_LIST_FILTERS = ['outOfStock', 'lowStock', 'inStock', 'paused', 'lowMargin', 'outAlert', 'lowAlert'] as const;
export type ProductListFilter = (typeof PRODUCT_LIST_FILTERS)[number];

/**
 * One row per stocked product this location sells (not Yastás services, not
 * discontinued, not another store's one-store product), with its stock,
 * whether its margin is under the store's lowMarginPct (default 20%), and its stock alert. The counts, the filtered
 * list and the rows' `stockAlert` all read it, so a chip's count is always the
 * length of its list.
 *
 * Stock alert (farmacia-ios docs/stock-alerts-design.md §3): only a regular
 * seller (sold in ≥ regularMinWeeks of the window's weeks) alerts, and a paused
 * one never does. Out at 0; low under its cover (rate × coverDays) and under its
 * typical stock, so one that normally sits at 1 doesn't alert at 1. Out ranks by
 * rate, low by rate ÷ stock. Its run at 0 is last night's (the nightly stats),
 * corrected for stock that moved since: none once restocked, and today for one
 * that was in stock last night (unknown when the stats aren't from today).
 * The level and priority read sellable stock: lots past their expiry day (as
 * aging's expiryDayStart) don't count until someone records the merma; lots with
 * no expiry do. qty (and the out-of-stock chip) stays real stock.
 */
export function catalogRowsSql(locationId: string, now = new Date()): Prisma.Sql {
  const today = parseBusinessDate(businessDay(now), 'start');
  return Prisma.sql`
    WITH inv AS (
      SELECT "productId", "locationId",
             SUM(quantity) AS qty,
             SUM(quantity) FILTER (WHERE "expiryDate" IS NULL OR "expiryDate" >= ${expiryDayStart(1, now)}) AS sellable,
             MIN("expiryDate") FILTER (WHERE quantity > 0 AND "expiryDate" >= ${expiryDayStart(1, now)}) AS first_good_expiry,
             SUM(quantity * "unitCost") AS total_cost
      FROM "Inventory"
      WHERE "locationId" = ${locationId}
      GROUP BY "productId", "locationId"
    ),
    ${sueltoCtes(Prisma.sql`k."locationId" = ${locationId}`)},
    -- What can be opened for each suelto, and the box Abrir caja would open: one with stock, soonest caducidad
    behind AS (
      SELECT l.loose,
             bool_or(l.listed) AS listed,
             SUM(COALESCE(i.sellable, 0))::int AS boxes,
             (array_agg(l.box ORDER BY COALESCE(i.sellable, 0) > 0 DESC, i.first_good_expiry, l.last_received DESC NULLS LAST, l.box))[1] AS box_id,
             (array_agg(l.pieces ORDER BY COALESCE(i.sellable, 0) > 0 DESC, i.first_good_expiry, l.last_received DESC NULLS LAST, l.box))[1] AS box_pieces
        FROM suelto_link l LEFT JOIN inv i ON i."productId" = l.box
       GROUP BY l.loose
    ),
    -- Same mapping preference as preferredMapping (square-sync.ts): real Square
    -- items before placeholders, then the location's, the global one, any other;
    -- another location's placeholder never counts
    mapping AS (
      SELECT DISTINCT ON ("productId") "productId", "priceCents", "squareVariationId", "locationId"
      FROM "CatalogMapping"
      WHERE "squareVariationId" NOT LIKE 'local_%' OR "locationId" = ${locationId} OR "locationId" IS NULL
      ORDER BY "productId",
               "squareVariationId" LIKE 'local_%',
               "locationId" IS DISTINCT FROM ${locationId},
               "locationId" IS NOT NULL,
               "createdAt" DESC
    ),
    rows AS (
      SELECT
        p.id,
        p."createdAt",
        COALESCE(inv.qty, 0) AS qty,
        COALESCE(inv.sellable, 0) AS sellable,
        COALESCE(
          m."priceCents" IS NOT NULL
            AND inv.qty IS NOT NULL
            AND inv.qty > 0
            AND (m."priceCents" / 100.0 - (inv.total_cost / inv.qty))
                / NULLIF(m."priceCents" / 100.0, 0) * 100 < COALESCE(cfg."lowMarginPct", 20),
          false
        ) AS low_margin,
        m."squareVariationId" AS square_variation_id,
        m."locationId" AS mapping_location_id,
        ps."productId" IS NOT NULL AS paused,
        ps."pauseReason" AS pause_reason,
        COALESCE(bh.listed OR bh.boxes > 0, false) AS is_suelto,
        COALESCE(bh.boxes, 0) AS boxes,
        bh.box_id,
        bh.box_pieces,
        COALESCE(bu.rate > 0, false) AS feeds_suelto,
        COALESCE(bu.others, 0) AS other_boxes,
        CASE WHEN COALESCE(inv.qty, 0) > 0 THEN NULL
             WHEN st."zeroSince" IS NOT NULL THEN st."zeroSince"
             -- in stock at the end of yesterday, by stats computed today (an older run can't say which day it ran out)
             WHEN st."stockAtEnd" > 0 AND st."computedAt" >= ${today}::timestamp THEN ${today}::timestamp
        END AS zero_since,
        COALESCE(GREATEST(st."weeksWithSales", bu.weeks) >= COALESCE(cfg."regularMinWeeks", 4), false) AS regular,
        CASE WHEN bu.rate IS NULL THEN st."unitsSold"::float8 / NULLIF(st."windowDays", 0)
             ELSE COALESCE(st."unitsSold"::float8 / NULLIF(st."windowDays", 0), 0) + bu.rate END AS rate,
        GREATEST(st."lastSoldAt", bu.last_sold_at) AS last_sold_at,
        st."typicalOnHand" AS typical,
        COALESCE(cfg."coverDays", 14) AS cover
      FROM "Product" p
      LEFT JOIN inv ON inv."productId" = p.id
      LEFT JOIN behind bh ON bh.loose = p.id
      LEFT JOIN box_use bu ON bu.box = p.id
      LEFT JOIN mapping m ON m."productId" = p.id
      LEFT JOIN "ProductStockStats" st ON st."productId" = p.id AND st."locationId" = ${locationId}
      LEFT JOIN "ProductStoreStatus" ps ON ps."productId" = p.id AND ps."locationId" = ${locationId} AND ps."pausedAt" IS NOT NULL
      LEFT JOIN "StockAlertSettings" cfg ON cfg."locationId" = ${locationId} -- defaults when a store has no row
      WHERE p."tracksInventory"
        AND NOT p."isDiscontinued"
        AND (p."soldOnlyAtLocationId" IS NULL OR p."soldOnlyAtLocationId" = ${locationId})
    ),
    leveled AS (
      SELECT *,
             -- a suelto never alerts: its box does
             CASE WHEN paused OR NOT regular OR is_suelto THEN 'none'
                  WHEN sellable + other_boxes <= 0 THEN 'out'
                  WHEN sellable + other_boxes < CEIL(rate * cover) AND sellable + other_boxes < typical THEN 'low'
                  ELSE 'none' END AS level
        FROM rows
    )
    SELECT *, CASE level WHEN 'out' THEN rate WHEN 'low' THEN rate / GREATEST(sellable + other_boxes, 1) ELSE 0 END AS priority
      FROM leveled
  `;
}

export interface StockAlert {
  level: 'none' | 'low' | 'out';
  priority: number;
  paused: boolean;
  pauseReason: string | null;
  zeroSince: string | null;
  /** Units sold a day over the nightly stats' window (0 with no sales there); null without stats. */
  rate: number | null;
  lastSoldAt: string | null;
  /** What the store normally has on hand (the stats' typical stock the low rule compares with); null without stats. */
  typicalOnHand: number | null;
}

/** A suelto's boxes that can be opened at the store; all null for any other product. */
export interface BoxesBehind {
  boxesAvailable: number | null;
  piecesPerBox: number | null;
  /** The box Abrir caja would open. */
  boxProductId: string | null;
}

const NO_BOXES: BoxesBehind = { boxesAvailable: null, piecesPerBox: null, boxProductId: null };

const NO_ALERT: StockAlert = { level: 'none', priority: 0, paused: false, pauseReason: null, zeroSince: null, rate: null, lastSoldAt: null, typicalOnHand: null };

/**
 * Each product's stock alert at a store. One the store's catalog leaves out
 * (Yastás, discontinued) has none and shows as not paused, even with a pause.
 * Its last sale is last night's stats' or a sale here today, whichever is
 * later, so a sale shows at once. Every sale moves a batch (a shortfall is
 * covered by a new one, sale.worker.ts), so the phones get the row again.
 * ponytail: after a missed night, sales between the last run and today wait
 * for the next run; read since the stats' computedAt if that matters.
 */
async function stockAlerts(prisma: PrismaService, locationId: string, ids: string[], now = new Date()): Promise<Map<string, StockAlert & { boxes: BoxesBehind }>> {
  if (!ids.length) return new Map();
  const today = parseBusinessDate(businessDay(now), 'start');
  const rows = await prisma.$queryRaw<
    Array<{ id: string; is_suelto: boolean; boxes: number; box_id: string | null; box_pieces: number | null; level: StockAlert['level']; priority: number; paused: boolean; pause_reason: string | null; zero_since: Date | null; rate: number | null; last_sold_at: Date | null ; typical: number | null }>
  >(Prisma.sql`
    WITH catalog AS (${catalogRowsSql(locationId, now)}),
    sold_today AS (
      SELECT i."productId", MAX(s."createdAt") AS at
        FROM "SaleItem" i JOIN "Sale" s ON s.id = i."saleId"
       WHERE s."locationId" = ${locationId} AND s."createdAt" >= ${today}::timestamp
         AND i.quantity > 0 AND i."productId" IN (${Prisma.join(ids)})
       GROUP BY 1
    )
    SELECT c.id, is_suelto, boxes, box_id, box_pieces, level, priority, paused, pause_reason, zero_since, rate, GREATEST(c.last_sold_at, t.at) AS last_sold_at, typical
      FROM catalog c LEFT JOIN sold_today t ON t."productId" = c.id
     WHERE c.id IN (${Prisma.join(ids)})
  `);
  return new Map(
    rows.map((r) => [
      r.id,
      { level: r.level, priority: r.priority, paused: r.paused, pauseReason: r.pause_reason, zeroSince: r.zero_since?.toISOString() ?? null, rate: r.rate, lastSoldAt: r.last_sold_at?.toISOString() ?? null, typicalOnHand: r.typical ?? null,
        boxes: r.is_suelto ? { boxesAvailable: r.boxes, piecesPerBox: r.box_pieces, boxProductId: r.box_id } : NO_BOXES },
    ]),
  );
}

/** A product row's `stockAlert` (null without a store) and boxes behind it. */
function alertFields(alerts: Awaited<ReturnType<typeof stockAlerts>> | null, id: string) {
  const found = alerts?.get(id);
  if (!found) return { stockAlert: alerts ? NO_ALERT : null, ...NO_BOXES };
  const { boxes, ...stockAlert } = found;
  return { stockAlert, ...boxes };
}

/**
 * Which catalog rows each filter keeps. A paused product is only in `paused`,
 * whatever its stock, so the phone's in stock = total − out − low − paused.
 * Out of stock is the stock state (any product at 0), low is the alert.
 * Alertas' lists (outAlert, lowAlert) are the alerting products only.
 */
const FILTER_SQL: Record<ProductListFilter, Prisma.Sql> = {
  outOfStock: Prisma.sql`qty <= 0 AND boxes = 0 AND NOT paused`,
  lowStock: Prisma.sql`level = 'low'`,
  inStock: Prisma.sql`(qty > 0 OR boxes > 0) AND level <> 'low' AND NOT paused`,
  paused: Prisma.sql`paused`,
  lowMargin: Prisma.sql`low_margin`,
  outAlert: Prisma.sql`level = 'out'`,
  lowAlert: Prisma.sql`level = 'low'`,
};

/**
 * A filtered list's order: newest first, out of stock by its latest stock-out (unknown last), Alertas' by lost sales a day.
 * Ties end on id: each page re-runs the query, and Postgres doesn't keep tied rows in the same order between runs.
 */
const FILTER_ORDER: Partial<Record<ProductListFilter, Prisma.Sql>> = {
  outOfStock: Prisma.sql`zero_since DESC NULLS LAST, "createdAt" DESC, id`,
  outAlert: Prisma.sql`priority DESC NULLS LAST, "createdAt" DESC, id`,
  lowAlert: Prisma.sql`priority DESC NULLS LAST, "createdAt" DESC, id`,
};

export const PRODUCT_SORTS = ['priceAsc', 'priceDesc', 'stockAsc', 'stockDesc'] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];

/** Include for a box's suelto at one store; without a store, none (`in: []` matches no row). */
const looseLinkAt = (locationId: string | undefined) => ({
  where: locationId ? { locationId } : { id: { in: [] as string[] } },
  select: { looseProductId: true },
});

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);
  private squareClient: SquareClient | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get or create Square client
   */
  private getSquareClient(): SquareClient {
    this.squareClient ??= createSquareClient();
    if (!this.squareClient) {
      throw new Error('SQUARE_ACCESS_TOKEN environment variable is not set');
    }
    return this.squareClient;
  }

  /**
   * Convert dollar amount to cents (Square uses smallest currency unit)
   */
  private toCents(amount: number): bigint {
    return BigInt(Math.round(amount * 100));
  }

  /**
   * Convert cents to dollars
   */
  private fromCents(cents: number | bigint | null): number | null {
    if (cents === null || cents === undefined) return null;
    return Number(cents) / 100;
  }

  /**
   * Create a new product and optionally sync to Square
   */
  /** The product a retried create already made under its clientRequestId, if any. */
  private async replayCreate({ clientRequestId, locationId }: CreateProductInput): Promise<ProductResult | null> {
    if (!clientRequestId) return null;
    const replayed = await this.prisma.product.findUnique({
      where: { id: clientRequestId },
      include: { catalogMappings: { include: { location: true } }, inventories: true },
    });
    if (!replayed) return null;
    const mapping = preferredMapping(replayed.catalogMappings, locationId);
    return {
      product: replayed,
      squareSynced: mapping ? isSquareMapping(mapping) : false,
      squareVariationId: mapping && isSquareMapping(mapping) ? mapping.squareVariationId : undefined,
      inventoryCreated: replayed.inventories.length > 0,
      message: `Producto "${replayed.name}" ya creado`,
    };
  }

  async createProduct(input: CreateProductInput): Promise<ProductResult> {
    const replayed = await this.replayCreate(input);
    if (replayed) return replayed;

    const {
      name,
      sku,
      description,
      sellingPrice,
      costPrice,
      initialStock,
      supplierId,
      locationId,
      syncToSquare = true,
      categoryId,
      medicationType,
      presentation,
      requiresPrescription,
      isControlled,
      primaryPackaging,
      secondaryPackaging,
      quantity,
      primaryContent,
      manualName,
      manualPresentation,
      looseProductId,
      searchAliases,
      clientRequestId,
      soldAtAllLocations = true,
      labName,
      medication,
    } = input;

    this.logger.log(`[PRODUCT] Creating product: ${name}, SKU: ${sku || 'none'}, Price: $${sellingPrice} ${CURRENCY}`);

    const { location } = await this.assertCreatable(input);
    const trimmedSku = sku?.trim() || undefined;
    // A 0 before 13 digits is the same GTIN (a phone can read an EAN-13 as
    // GTIN-14); keep the printed 13, which the Square register scans.
    const trimmedGtin = input.gtin?.trim().replace(/^0(\d{13})$/, '$1') || undefined;
    const productId = clientRequestId ?? randomUUID();

    const labId = input.labId || (labName ? await findOrCreateLaboratory(this.prisma, labName) : undefined);
    let medicationDefinitionId = input.medicationDefinitionId;
    if (!medicationDefinitionId && medication) {
      const ingredients = await Promise.all(
        medication.activeIngredients.map(async (i) => ({
          activeIngredientId: await findOrCreateActiveIngredient(this.prisma, i.name),
          concentrationValue: i.concentrationValue,
          concentrationUnit: i.concentrationUnit,
        })),
      );
      medicationDefinitionId = await findOrCreateMedicationDefinition(this.prisma, {
        name: medication.name,
        form: medication.form,
        route: medication.route,
        strength: medication.strength,
        ingredients,
      });
    }

    // Derived naming/presentación: only for medicamento products
    // (medicationDefinitionId set). 'otro' products keep the directly
    // entered name/presentation untouched. Manual overrides always win.
    let resolvedName = name.trim();
    let resolvedPresentation = presentation?.trim() || null;
    if (medicationDefinitionId) {
      const found = await this.medicationSubstances(medicationDefinitionId);
      if (found) {
        const { definition, substances } = found;
        resolvedName = manualName?.trim() || deriveName(substances, definition.form);
        resolvedPresentation =
          manualPresentation?.trim() ||
          derivePresentation(
            definition.form,
            substances,
            quantity ?? null,
            primaryPackaging ?? null,
            secondaryPackaging ?? null,
            primaryContent ?? null,
          );
      }
    }

    let squareItemId: string | undefined;
    let squareVariationId: string | undefined;
    let squareSynced = false;
    let squareError: string | undefined;

    // Step 1: Create in Square (if enabled)
    if (syncToSquare) {
      try {
        const squareResult = await this.createProductInSquare({
          name: resolvedName,
          sku: trimmedSku,
          gtin: trimmedGtin,
          description,
          sellingPrice,
          onlyAtSquareLocationId: onlySquareLocation(soldAtAllLocations ? null : location),
        });
        squareItemId = squareResult.itemId;
        squareVariationId = squareResult.variationId;
        squareSynced = true;
        this.logger.log(`[PRODUCT] Created in Square: Item=${squareItemId}, Variation=${squareVariationId}`);
      } catch (error) {
        squareError = error instanceof Error ? error.message : String(error);
        this.logger.error(`[PRODUCT] Failed to create in Square: ${squareError}`);
        // Continue without Square sync - product will be local only
      }
    }

    // Step 2: The product, its price, initial stock and supplier cost, all or nothing
    const priceCents = new Prisma.Decimal(this.toCents(sellingPrice).toString());
    const inventoryCreated = !!initialStock;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.product.create({
          data: {
            id: productId,
            name: resolvedName,
            sku: trimmedSku ?? null,
            gtin: trimmedGtin ?? null,
            squareProductName: resolvedName,
            squareDescription: description || null,
            squareVariationName: 'Regular', // Simple product
            squareDataSyncedAt: squareSynced ? new Date() : null,
            categoryId: categoryId || null,
            labId: labId || null,
            medicationType: medicationType || null,
            medicationDefinitionId: medicationDefinitionId || null,
            presentation: resolvedPresentation,
            requiresPrescription: requiresPrescription ?? false,
            isControlled: isControlled ?? false,
            primaryPackaging: primaryPackaging || null,
            secondaryPackaging: secondaryPackaging || null,
            quantity: quantity ?? null,
            primaryContent: primaryContent ?? null,
            manualName: manualName?.trim() || null,
            manualPresentation: manualPresentation?.trim() || null,
            searchAliases: searchAliases ? normalizeSearchAliases(searchAliases) : [],
            soldOnlyAtLocationId: soldAtAllLocations ? null : locationId,
          },
        });

        // Linked at the store it was created at; another store links its own suelto.
        if (looseProductId) {
          await tx.productLooseLink.create({ data: { locationId, boxProductId: productId, looseProductId } });
        }

        await tx.catalogMapping.create({
          data: {
            squareVariationId: squareVariationId ?? `local_${productId}`,
            productId,
            // No store: sold everywhere, so the worker matches its sales at any store.
            locationId: soldAtAllLocations ? null : locationId,
            priceCents,
            currency: CURRENCY,
            priceSyncedAt: new Date(),
            priceChangedAt: new Date(), // a new product: its price starts now (a link written later has no known date)
          },
        });

        if (initialStock && costPrice != null) {
          await tx.inventory.create({
            data: {
              locationId,
              productId,
              quantity: initialStock,
              unitCost: new Prisma.Decimal(costPrice),
              receivedAt: new Date(),
              source: 'OPENING_BALANCE',
              costSource: 'MANUAL_INPUT',
              lotNumber: initialLotNumber(input.batchNumber),
              expiryDate: input.expiryDate ? parseBusinessDate(input.expiryDate) : null,
            },
          });

          // During a Conteo inicial the new stock is already counted (it was just
          // entered), so "Poner todos en 0" must not take it for migration stock.
          const openCount = await tx.stockCount.findUnique({ where: { openLocationId: locationId }, select: { id: true } });
          if (openCount) {
            await tx.stockCountEntry.upsert({
              where: { stockCountId_productId: { stockCountId: openCount.id, productId } },
              create: { stockCountId: openCount.id, productId, countedQuantity: initialStock, previousQuantity: 0 },
              update: {},
            });
          }

          if (supplierId) {
            await tx.supplierProduct.create({
              data: {
                supplierId,
                productId,
                cost: new Prisma.Decimal(costPrice),
                isPreferred: true,
                notes: `Auto-created from initial stock on product creation`,
              },
            });
            await tx.supplierCostHistory.create({
              data: {
                productId,
                supplierId,
                unitCost: new Prisma.Decimal(costPrice),
                effectiveAt: new Date(),
                source: 'MANUAL',
                isCurrent: true,
              },
            });
          }
        }
      });
    } catch (error) {
      if (squareItemId) {
        await this.getSquareClient().catalog.batchDelete({ objectIds: [squareItemId] }).catch((deleteError) =>
          this.logger.error(`[PRODUCT] Failed to delete Square item ${squareItemId} after a failed create: ${deleteError}`),
        );
      }
      // The same retry arriving twice at once: the other request saved it first.
      const replayedRace = isUniqueViolation(error) ? await this.replayCreate(input) : null;
      if (replayedRace) return replayedRace;
      throw error;
    }

    if (inventoryCreated) {
      this.logger.log(`[PRODUCT] Created initial inventory: ${initialStock} units @ $${costPrice} ${CURRENCY}`);
      if (squareVariationId && location.squareId) {
        try {
          await this.setInitialInventoryInSquare(squareVariationId, location.squareId, initialStock!, productId);
          this.logger.log(`[PRODUCT] Pushed initial stock to Square: ${initialStock} units`);
        } catch (error) {
          this.logger.error(`[PRODUCT] Failed to push initial stock to Square: ${error}`);
        }
      }
    }

    // Fetch complete product with relations
    const completeProduct = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        catalogMappings: {
          include: { location: true },
        },
        inventories: true,
      },
    });

    return {
      product: completeProduct,
      squareSynced,
      squareItemId,
      squareVariationId,
      inventoryCreated,
      message: squareSynced
        ? `Producto "${resolvedName}" creado y enviado a Square`
        : `Producto "${resolvedName}" creado solo en la app (${syncToSquare ? `Square no lo aceptó: ${squareError}` : 'sin enviar a Square'})`,
    };
  }

  /**
   * Refuses a create that would fail part-way, before anything is written in
   * Square or the database (laboratories and medication definitions included).
   */
  private async assertCreatable(input: CreateProductInput) {
    const { name, sku, sellingPrice, costPrice, initialStock, quantity, supplierId, locationId, clientRequestId } = input;
    if (!name || name.trim().length === 0) {
      throw new BadRequestException('El nombre del producto es obligatorio');
    }
    assertSellingPrice(sellingPrice);
    if (costPrice != null && (typeof costPrice !== 'number' || !Number.isFinite(costPrice) || costPrice < 0)) {
      throw new BadRequestException('El costo debe ser un número de 0 o más');
    }
    if (initialStock != null && !isWholeNumber(initialStock)) {
      throw new BadRequestException('Las existencias iniciales deben ser un número entero de 0 o más');
    }
    if (quantity != null && !isWholeNumber(quantity)) {
      throw new BadRequestException('La cantidad por caja debe ser un número entero de 0 o más');
    }
    if (initialStock && costPrice == null) {
      throw new BadRequestException('Las existencias iniciales necesitan un costo');
    }
    const { batchNumber, expiryDate } = input;
    if (batchNumber != null && typeof batchNumber !== 'string') {
      throw new BadRequestException('El lote debe ser texto');
    }
    if (expiryDate != null && !(typeof expiryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expiryDate) && !isNaN(parseBusinessDate(expiryDate).getTime()))) {
      throw new BadRequestException('La caducidad debe ser una fecha AAAA-MM-DD');
    }
    // Dropping them silently is how the app lost the initial stock's details before.
    if ((initialLotNumber(batchNumber) || expiryDate) && !initialStock) {
      throw new BadRequestException('El lote y la caducidad necesitan existencias iniciales');
    }
    const isBoolean = (value: unknown) => typeof value === 'boolean';
    const isText = (value: unknown) => typeof value === 'string';
    const isGtin = (value: unknown) => typeof value === 'string' && (!value.trim() || /^(\d{8}|\d{12,14})$/.test(value.trim()));
    const isPackaging = (value: unknown) => isOneOf(Object.values(PackagingType), value);
    assertFieldTypes([
      [sku, isText, 'El SKU debe ser texto'],
      [input.gtin, isGtin, 'El código de barras debe tener 8, 12, 13 o 14 dígitos'],
      [input.medicationType, (v) => isOneOf(medicationTypes, v), 'El tipo de medicamento no es válido'],
      [input.primaryPackaging, isPackaging, 'El empaque primario no es válido'],
      [input.secondaryPackaging, isPackaging, 'El empaque secundario no es válido'],
      [input.requiresPrescription, isBoolean, '"Requiere receta" debe ser sí o no'],
      [input.isControlled, isBoolean, '"Sustancia controlada" debe ser sí o no'],
      [input.syncToSquare, isBoolean, '"Enviar a Square" debe ser sí o no'],
      [input.soldAtAllLocations, isBoolean, '"Vender en todas las sucursales" debe ser sí o no'],
    ]);
    if (input.medication) {
      const { name, strength, form, route, activeIngredients } = input.medication;
      if (!Array.isArray(activeIngredients)) {
        throw new BadRequestException('El medicamento necesita su lista de principios activos');
      }
      if (!activeIngredients.every((i) => typeof i?.name === 'string' && i.name.trim())) {
        throw new BadRequestException('Cada principio activo necesita un nombre');
      }
      if (!isOneOf(Object.values(PharmaceuticalForm), form) || !isOneOf(Object.values(AdministrationRoute), route)) {
        throw new BadRequestException('La forma o la vía del medicamento no son válidas');
      }
      if (typeof name !== 'string' || typeof strength !== 'string') {
        throw new BadRequestException('El medicamento necesita nombre y concentración');
      }
    }
    if (clientRequestId !== undefined && (typeof clientRequestId !== 'string' || !UUID.test(clientRequestId))) {
      throw new BadRequestException('clientRequestId must be a UUID');
    }

    const location = await this.prisma.location.findUnique({ where: { id: locationId } });
    if (!location) {
      throw new NotFoundException(`Location ${locationId} not found`);
    }
    if (initialStock) {
      await assertCutOver(this.prisma, locationId);
    }

    const trimmedSku = sku?.trim();
    if (trimmedSku) {
      const existingProduct = await this.prisma.product.findUnique({ where: { sku: trimmedSku } });
      if (existingProduct && existingProduct.id !== clientRequestId) {
        throw new BadRequestException(`Ya existe un producto con el SKU "${trimmedSku}"`);
      }
    }

    const trimmedGtin = input.gtin?.trim().replace(/^0(\d{13})$/, '$1');
    if (trimmedGtin) await refuseTakenBarcodes(this.prisma, [trimmedGtin], clientRequestId);

    if (supplierId) {
      const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
      if (!supplier) {
        throw new NotFoundException(`Supplier ${supplierId} not found`);
      }
    }

    const references: Array<[id: string | undefined, find: (id: string) => Promise<unknown>, message: string]> = [
      [input.categoryId, (id) => this.prisma.category.findUnique({ where: { id } }), 'La categoría no existe'],
      [input.labId, (id) => this.prisma.laboratory.findUnique({ where: { id } }), 'El laboratorio no existe'],
      [input.medicationDefinitionId, (id) => this.prisma.medicationDefinition.findUnique({ where: { id } }), 'El medicamento no existe'],
      [input.looseProductId, (id) => this.prisma.product.findUnique({ where: { id } }), 'El producto suelto no existe'],
    ];
    for (const [id, find, message] of references) {
      if (id && !(await find(id))) throw new BadRequestException(message);
    }
    if (input.looseProductId) {
      const loose = await this.prisma.product.findUniqueOrThrow({ where: { id: input.looseProductId } });
      if (loose.soldOnlyAtLocationId && loose.soldOnlyAtLocationId !== input.locationId) {
        throw new BadRequestException(`${loose.name} no se vende en ${location.name}`);
      }
    }

    return { location };
  }

  /**
   * Sync all local-only products to Square
   * Finds products with local_ prefix in their catalog mapping and creates them in Square
   */
  async syncUnsyncedProducts(locationId: string): Promise<{
    total: number;
    synced: number;
    failed: number;
    results: Array<{ productId: string; name: string; success: boolean; error?: string }>;
  }> {
    this.logger.log(`[SYNC] Starting bulk sync of unsynced products for location ${locationId}`);

    // Placeholders for this store, and store-less ones for products sold here
    const localMappings = await this.prisma.catalogMapping.findMany({
      where: {
        squareVariationId: { startsWith: 'local_' },
        OR: [
          { locationId },
          { locationId: null, product: { OR: [{ soldOnlyAtLocationId: null }, { soldOnlyAtLocationId: locationId }] } },
        ],
      },
      include: {
        product: { include: { soldOnlyAtLocation: true } },
        location: true,
      },
    });

    if (localMappings.length === 0) {
      return { total: 0, synced: 0, failed: 0, results: [] };
    }

    this.logger.log(`[SYNC] Found ${localMappings.length} unsynced products`);

    const results: Array<{ productId: string; name: string; success: boolean; error?: string }> = [];
    let synced = 0;
    let failed = 0;

    for (const mapping of localMappings) {
      const product = mapping.product;

      try {
        const existingVariationId = await findSquareVariationId(this.prisma, product.id, locationId);
        if (existingVariationId) {
          await this.adoptPlaceholder(mapping, existingVariationId);
          synced++;
          results.push({ productId: product.id, name: product.name, success: true });
          this.logger.log(`[SYNC] ✅ ${product.name} already in Square → variation ${existingVariationId}`);
          continue;
        }

        if (mapping.priceCents === null) {
          throw new BadRequestException('No tiene precio de venta: ponle precio antes de enviarlo a Square');
        }
        const squareResult = await this.createProductInSquare({
          name: product.name,
          sku: product.sku || undefined,
          gtin: product.gtin || undefined,
          description: product.squareDescription || undefined,
          sellingPrice: Number(mapping.priceCents) / 100,
          onlyAtSquareLocationId: onlySquareLocation(product.soldOnlyAtLocation),
          productId: product.id,
        });

        // Update catalog mapping with real Square ID
        await this.prisma.catalogMapping.update({
          where: { id: mapping.id },
          data: {
            squareVariationId: squareResult.variationId,
            priceSyncedAt: new Date(),
          },
        });

        // Update product sync timestamp
        await this.prisma.product.update({
          where: { id: product.id },
          data: { squareDataSyncedAt: new Date() },
        });

        synced++;
        results.push({ productId: product.id, name: product.name, success: true });
        this.logger.log(`[SYNC] ✅ ${product.name} → Square variation ${squareResult.variationId}`);
      } catch (error) {
        failed++;
        const errorMsg = error instanceof Error ? error.message : String(error);
        results.push({ productId: product.id, name: product.name, success: false, error: errorMsg });
        this.logger.error(`[SYNC] ❌ ${product.name} failed: ${errorMsg}`);
      }
    }

    this.logger.log(`[SYNC] Bulk sync complete: ${synced} synced, ${failed} failed out of ${localMappings.length}`);

    return {
      total: localMappings.length,
      synced,
      failed,
      results,
    };
  }

  /**
   * Create product in Square
   */
  private async createProductInSquare(input: {
    name: string;
    sku?: string;
    gtin?: string;
    description?: string;
    sellingPrice: number;
    // Sold only at this Square location; omitted, sold everywhere.
    onlyAtSquareLocationId?: string;
    // Keys the Square call to this local product's own id so a retry (e.g.
    // the bulk unsynced-products sweep or a re-run of updatePrice's backfill
    // path) replays the same idempotency key instead of creating a second
    // duplicate Square item. Omitted only when called from createProduct(),
    // before the local Product row exists to key off of.
    productId?: string;
  }): Promise<{ itemId: string; variationId: string }> {
    const client = this.getSquareClient();
    const idempotencyKey = input.productId ?? randomUUID();

    // Generate temporary IDs for the request
    const tempItemId = `#item_${idempotencyKey}`;
    const tempVariationId = `#variation_${idempotencyKey}`;
    // The variation is sold exactly where its item is: Square rejects a variation present beyond its item.
    const presence = input.onlyAtSquareLocationId
      ? { presentAtAllLocations: false, presentAtLocationIds: [input.onlyAtSquareLocationId] }
      : {};

    const response = await client.catalog.object.upsert({
      idempotencyKey,
      object: {
        type: 'ITEM',
        id: tempItemId,
        ...presence,
        itemData: {
          name: input.name,
          description: input.description || undefined,
          variations: [
            {
              type: 'ITEM_VARIATION',
              id: tempVariationId,
              ...presence,
              itemVariationData: {
                itemId: tempItemId,
                name: 'Regular', // Simple product - single variation
                sku: input.sku || undefined,
                upc: input.gtin || undefined,
                pricingType: 'FIXED_PRICING',
                priceMoney: {
                  amount: this.toCents(input.sellingPrice),
                  currency: CURRENCY,
                },
                trackInventory: true,
              },
            },
          ],
        },
      },
    });

    // Extract real IDs from response
    const catalogObject = response.catalogObject;
    if (!catalogObject) {
      throw new Error('No catalog object returned from Square');
    }

    const itemId = catalogObject.id;
    const variationId = catalogObject.type === 'ITEM' ? catalogObject.itemData?.variations?.[0]?.id : undefined;

    if (!itemId || !variationId) {
      throw new Error('Failed to get item/variation IDs from Square response');
    }

    return { itemId, variationId };
  }

  /**
   * Set the opening physical count for a newly created variation in Square.
   * Keyed off the local product id so a retry replays the same idempotency key.
   */
  private async setInitialInventoryInSquare(
    variationId: string,
    squareLocationId: string,
    quantity: number,
    productId: string,
  ): Promise<void> {
    const client = this.getSquareClient();

    await client.inventory.batchCreateChanges({
      idempotencyKey: `initial_stock_${productId}`,
      changes: [
        {
          type: 'PHYSICAL_COUNT',
          physicalCount: {
            catalogObjectId: variationId,
            state: 'IN_STOCK',
            locationId: squareLocationId,
            quantity: quantity.toString(),
            occurredAt: new Date().toISOString(),
          },
        },
      ],
    });
  }

  /**
   * Update product selling price and sync to Square: the base price for every
   * location, or one location's own price. Never changes where the item is sold.
   */
  async updatePrice(input: UpdatePriceInput): Promise<PriceUpdateResult> {
    const { productId, sellingPrice, locationId, syncToSquare = true, applyToAllLocations = false } = input;

    this.logger.log(`[PRODUCT] Updating price for product ${productId} to $${sellingPrice} ${CURRENCY}${applyToAllLocations ? ' (all locations)' : ''}`);

    assertSellingPrice(sellingPrice);

    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { catalogMappings: { orderBy: { createdAt: 'desc' } }, soldOnlyAtLocation: true },
    });

    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }
    if (product.catalogMappings.some((m) => m.employeeId)) {
      throw new BadRequestException('Los productos Yastás no tienen precio fijo: su ingreso se registra en la pantalla de Yastás');
    }

    const shown = preferredMapping(product.catalogMappings, locationId);
    const previousPrice = shown ? this.fromCents(Number(shown.priceCents)) : null;
    const placeholder = preferredMapping(product.catalogMappings.filter((m) => !isSquareMapping(m)), locationId);
    let squareVariationId = preferredMapping(product.catalogMappings.filter(isSquareMapping), locationId)?.squareVariationId;

    const location = await this.prisma.location.findUnique({
      where: { id: locationId },
    });

    // Step 1: Send to Square when the change has somewhere to go there; a
    // rejected change is refused, so the app never shows a price the register doesn't charge.
    const reachesSquare =
      syncToSquare &&
      (squareVariationId
        ? applyToAllLocations || !!location?.squareId
        : !!placeholder && (!product.soldOnlyAtLocation || !!product.soldOnlyAtLocation.squareId));
    if (reachesSquare) {
      try {
        if (squareVariationId) {
          await this.updatePriceInSquare(squareVariationId, sellingPrice, applyToAllLocations ? undefined : location!.squareId!);
          this.logger.log(`[PRODUCT] Price updated in Square for variation ${squareVariationId}${applyToAllLocations ? ' (all locations)' : ''}`);
        } else {
          const squareResult = await this.createProductInSquare({
            name: product.name,
            sku: product.sku || undefined,
            gtin: product.gtin || undefined,
            description: product.squareDescription || undefined,
            sellingPrice,
            onlyAtSquareLocationId: onlySquareLocation(product.soldOnlyAtLocation),
            productId,
          });
          squareVariationId = squareResult.variationId;
          this.logger.log(`[PRODUCT] Product synced to Square: Item=${squareResult.itemId}, Variation=${squareResult.variationId}`);
        }
      } catch (error) {
        this.logger.error(`[PRODUCT] Square refused the price change for ${productId}: ${error}`);
        throw new BadGatewayException('Square no aceptó el cambio de precio, así que el precio no cambió. Inténtalo de nuevo.');
      }
    }
    const squareSynced = reachesSquare;

    // Step 2: Update the cached prices
    if (placeholder && squareVariationId) {
      await this.adoptPlaceholder(placeholder, squareVariationId);
    }
    const priced = {
      priceCents: new Prisma.Decimal(this.toCents(sellingPrice).toString()),
      priceSyncedAt: new Date(),
    };
    const { count } = applyToAllLocations
      ? await this.prisma.catalogMapping.updateMany({ where: { productId }, data: priced })
      : { count: 0 };
    if (count === 0) {
      const ownVariationId = squareVariationId ?? `local_${productId}`;
      await this.prisma.catalogMapping.upsert({
        where: { squareVariationId_locationId: { squareVariationId: ownVariationId, locationId } },
        update: priced,
        // A store's first own price: new only if it differs from the one it showed until now.
        create: {
          ...priced, squareVariationId: ownVariationId, productId, locationId, currency: CURRENCY,
          priceChangedAt: previousPrice !== null && previousPrice !== sellingPrice ? new Date() : (shown?.priceChangedAt ?? null),
        },
      });
    }

    // Fetch updated product with all required fields including inventory
    const updatedProduct = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        category: true,
        catalogMappings: {
          orderBy: { createdAt: 'desc' },
          include: { location: true },
        },
        inventories: {
          where: { locationId },
        },
      },
    });

    // Calculate total inventory
    const totalInventory = updatedProduct?.inventories.reduce((sum, inv) => sum + inv.quantity, 0) || 0;
    
    // Calculate average cost from inventory
    const totalCost = updatedProduct?.inventories.reduce(
      (sum, inv) => sum + (inv.quantity * Number(inv.unitCost)),
      0
    ) || 0;
    const averageCost = totalInventory > 0 ? totalCost / totalInventory : null;

    const responseMapping = updatedProduct && preferredMapping(updatedProduct.catalogMappings, locationId);

    return {
      product: updatedProduct ? {
        ...updatedProduct,
        sellingPrice,
        currency: CURRENCY,
        totalInventory,
        averageCost,
        hasSquareSync: responseMapping ? isSquareMapping(responseMapping) : false,
      } : null,
      previousPrice,
      newPrice: sellingPrice,
      squareSynced,
      message: squareSynced
        ? `Precio actualizado a $${sellingPrice} ${CURRENCY} y enviado a Square`
        : `Precio actualizado a $${sellingPrice} ${CURRENCY} solo en la app (no se envió a Square)`,
    };
  }

  /**
   * Points a `local_` placeholder at the product's real Square item, or drops
   * it when the location already has a mapping to that item.
   */
  private async adoptPlaceholder(placeholder: { id: string; locationId: string | null }, squareVariationId: string) {
    const taken = await this.prisma.catalogMapping.findFirst({
      where: { squareVariationId, locationId: placeholder.locationId },
    });
    if (taken) {
      await this.prisma.catalogMapping.delete({ where: { id: placeholder.id } });
    } else {
      await this.prisma.catalogMapping.update({ where: { id: placeholder.id }, data: { squareVariationId } });
    }
  }

  /**
   * Sets a variation's price in Square: one location's own price when
   * `squareLocationId` is given, else the base price for every location
   * (dropping the locations' own prices). Everything else on the variation,
   * including where it is sold, is sent back as Square returned it.
   */
  private async updatePriceInSquare(variationId: string, newPrice: number, squareLocationId?: string): Promise<void> {
    const client = this.getSquareClient();
    const { object } = await client.catalog.object.get({ objectId: variationId });
    if (object?.type !== 'ITEM_VARIATION' || !object.itemVariationData) {
      throw new Error(`Variation ${variationId} not found in Square`);
    }
    const variationData = object.itemVariationData;

    const price = { amount: this.toCents(newPrice), currency: CURRENCY } as const;
    const overrides = variationData.locationOverrides ?? [];
    const itemVariationData: Square.CatalogItemVariation = squareLocationId
      ? {
          ...variationData,
          locationOverrides: [
            ...overrides.filter((o) => o.locationId !== squareLocationId),
            { ...overrides.find((o) => o.locationId === squareLocationId), locationId: squareLocationId, priceMoney: price, pricingType: 'FIXED_PRICING' },
          ],
        }
      : {
          ...variationData,
          pricingType: 'FIXED_PRICING',
          priceMoney: price,
          locationOverrides: overrides
            .map(({ priceMoney, pricingType, ...rest }) => rest)
            .filter((o) => Object.keys(o).some((key) => key !== 'locationId')),
        };

    this.logger.log(`[PRODUCT] Updating price for variation ${variationId} ${squareLocationId ? `at location ${squareLocationId}` : 'at all locations'}`);
    await client.catalog.object.upsert({
      idempotencyKey: randomUUID(),
      object: { ...object, itemVariationData },
    });
  }

  /**
   * `Product`/`CatalogMapping` only ever store the ITEM_VARIATION id — never
   * the parent ITEM id — so every operation that needs the parent (delete,
   * rename) resolves it the same way: fetch the variation object and read
   * itemVariationData.itemId off it.
   */
  private async resolveParentItemId(variationId: string): Promise<string> {
    const client = this.getSquareClient();
    const { object } = await client.catalog.object.get({ objectId: variationId });
    const parentItemId = object?.type === 'ITEM_VARIATION' ? object.itemVariationData?.itemId : undefined;
    if (!parentItemId) {
      throw new Error(`Could not resolve parent item for Square variation ${variationId}`);
    }
    return parentItemId;
  }

  /**
   * Retires discontinued variations in Square. Deleting an item deletes all its
   * variations, so a whole item goes only when every variation on it is being
   * retired; otherwise just those variations, and siblings still for sale stay.
   * Returns the variation ids now gone from Square (including ones already gone).
   */
  async retireVariations(variationIds: string[]): Promise<Set<string>> {
    const client = this.getSquareClient();
    const retiring = new Set(variationIds);
    const found = new Map<string, string>(); // variation -> its item
    const itemVariations = new Map<string, string[]>();
    for (let i = 0; i < variationIds.length; i += 1000) {
      const { objects = [], relatedObjects = [] } = await client.catalog.batchGet({ objectIds: variationIds.slice(i, i + 1000), includeRelatedObjects: true });
      for (const o of objects) if (o.type === 'ITEM_VARIATION' && o.id && o.itemVariationData?.itemId) found.set(o.id, o.itemVariationData.itemId);
      for (const o of relatedObjects) {
        if (o.type === 'ITEM' && o.id) itemVariations.set(o.id, (o.itemData?.variations ?? []).flatMap((v) => (v.id ? [v.id] : [])));
      }
    }

    const retired = new Set(variationIds.filter((v) => !found.has(v))); // not in Square any more
    const deletions: { objectId: string; covers: string[] }[] = [];
    const wholeItems = new Set<string>();
    for (const [variationId, itemId] of found) {
      const siblings = itemVariations.get(itemId) ?? [variationId];
      if (siblings.every((v) => retiring.has(v))) {
        if (!wholeItems.has(itemId)) deletions.push({ objectId: itemId, covers: siblings.filter((v) => found.has(v)) });
        wholeItems.add(itemId);
      } else {
        deletions.push({ objectId: variationId, covers: [variationId] });
      }
    }

    for (let i = 0; i < deletions.length; i += 200) {
      const chunk = deletions.slice(i, i + 200);
      try {
        await client.catalog.batchDelete({ objectIds: chunk.map((d) => d.objectId) });
        for (const d of chunk) d.covers.forEach((v) => retired.add(v));
      } catch (error) {
        this.logger.warn(`[PRODUCT] Failed to retire ${chunk.length} Square catalog objects: ${error}`);
      }
    }
    this.logger.log(`[PRODUCT] Retired ${retired.size} of ${variationIds.length} Square variations`);
    return retired;
  }

  /**
   * Renames the parent ITEM in Square. Upsert replaces the whole object, so
   * the item goes back as Square returned it (variations, images, custom
   * attributes, where it is sold) with only its name changed.
   */
  async renameProductInSquare(variationId: string, newName: string): Promise<void> {
    const client = this.getSquareClient();
    const parentItemId = await this.resolveParentItemId(variationId);

    const { object } = await client.catalog.object.get({ objectId: parentItemId });
    if (object?.type !== 'ITEM' || !object.itemData) {
      throw new Error(`Item ${parentItemId} not found in Square`);
    }

    await client.catalog.object.upsert({
      idempotencyKey: randomUUID(),
      object: { ...object, itemData: { ...object.itemData, name: newName } },
    });
    this.logger.log(`[PRODUCT] Renamed Square item ${parentItemId} (via variation ${variationId}) to "${newName}"`);
  }

  /**
   * Saves a product's name, description, SKU and barcode on its Square item.
   * `undefined` leaves a field as it is, `null` clears it. The name and description
   * are the item's. The SKU and barcode go on each given variation, and siblings
   * keep theirs. Several variations of one item save the item once, and it goes back
   * as Square returned it, so images, custom attributes and where it is sold stay.
   */
  async updateItemInSquare(
    variationIds: string[],
    fields: { name?: string; description?: string | null; sku?: string | null; upc?: string | null },
  ): Promise<void> {
    const client = this.getSquareClient();
    const parentItemId = await this.resolveParentItemId(variationIds[0]);
    const { object } = await client.catalog.object.get({ objectId: parentItemId });
    if (object?.type !== 'ITEM' || !object.itemData) {
      throw new Error(`Item ${parentItemId} not found in Square`);
    }
    // ponytail: refuses a product split across Square items; group variation ids by item if those need editing.
    const onItem = new Set((object.itemData.variations ?? []).map((v) => v.id));
    if (variationIds.some((id) => !onItem.has(id))) {
      throw new BadGatewayException('Este producto está en más de un artículo de Square; no se cambió nada');
    }

    // null drops the key: Square clears a field it is not sent.
    const set = <T extends object>(data: T, key: string, value: string | null | undefined): T => {
      if (value === undefined) return data;
      const { [key]: _old, ...rest } = data as Record<string, unknown>;
      return (value === null ? rest : { ...rest, [key]: value }) as T;
    };
    const mine = new Set(variationIds);
    const variations = (object.itemData.variations ?? []).map((variation) => {
      if (!variation.id || !mine.has(variation.id) || variation.type !== 'ITEM_VARIATION') return variation;
      let itemVariationData = set(variation.itemVariationData ?? {}, 'sku', fields.sku);
      itemVariationData = set(itemVariationData, 'upc', fields.upc);
      return { ...variation, itemVariationData };
    });
    // Square keeps descriptionHtml over the deprecated description, and makes descriptionPlaintext itself.
    let itemData = object.itemData;
    if (fields.description !== undefined) {
      const { description: _text, descriptionHtml: _html, descriptionPlaintext: _plain, ...rest } = itemData;
      const html = fields.description?.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');
      itemData = fields.description === null ? rest : { ...rest, description: fields.description, descriptionHtml: `<p>${html}</p>` };
    }
    if (fields.name !== undefined) itemData = { ...itemData, name: fields.name };

    await client.catalog.object.upsert({
      idempotencyKey: randomUUID(),
      object: { ...object, itemData: { ...itemData, variations } },
    });
    this.logger.log(`[PRODUCT] Updated Square item ${parentItemId} (via variations ${variationIds.join(', ')})`);
  }

  /**
   * The list row's view of each linked medication, for one page in a single query:
   * definitionId -> the `medicationDefinition` and `generatedName` GET /products/:id sends
   * (without productCount, which would be a count per row).
   */
  private async medicationReadouts(definitionIds: (string | null)[]) {
    const ids = [...new Set(definitionIds.filter((id): id is string => !!id))];
    const found = ids.length
      ? await this.prisma.medicationDefinition.findMany({
          where: { id: { in: ids } },
          include: { ingredients: { include: { activeIngredient: true }, orderBy: { order: 'asc' } } },
        })
      : [];
    return new Map(
      found.map((d) => {
        const substances: Substance[] = d.ingredients.map((i) => ({
          name: i.activeIngredient.name,
          value: i.concentrationValue !== null ? Number(i.concentrationValue) : null,
          unit: i.concentrationUnit,
          order: i.order,
        }));
        return [
          d.id,
          {
            medicationDefinition: {
              id: d.id,
              name: d.name,
              form: d.form,
              route: d.route,
              strength: d.strength,
              ingredients: substances.map(({ name, value, unit, order }) => ({ name, concentrationValue: value, concentrationUnit: unit, order })),
            },
            generatedName: substances.length ? deriveName(substances, d.form) : null,
          },
        ] as const;
      }),
    );
  }

  /** A medication definition with its ingredients as the Substance[] the derived names are built from. */
  private async medicationSubstances(definitionId: string) {
    const definition = await this.prisma.medicationDefinition.findUnique({
      where: { id: definitionId },
      include: { ingredients: { include: { activeIngredient: true }, orderBy: { order: 'asc' } } },
    });
    if (!definition) return null;
    const substances: Substance[] = definition.ingredients.map((i) => ({
      name: i.activeIngredient.name,
      value: i.concentrationValue !== null ? Number(i.concentrationValue) : null,
      unit: i.concentrationUnit,
      order: i.order,
    }));
    return { definition, substances };
  }

  /**
   * Edits a product's name, description, category, SKU and barcode. `''` clears the
   * optional ones; a field left out stays. Square is saved first, so when it refuses
   * nothing changes here. Category is the app's own (Square has no id for it here).
   * A medication's new name is kept as its manual name, so it is not derived again;
   * `useGeneratedName` drops that manual name and names it from its ingredients again.
   * When the app refuses an edit Square already saved, Square gets the old values back.
   */
  async updateProduct(
    productId: string,
    input: {
      name?: string;
      description?: string;
      categoryId?: string;
      sku?: string;
      gtin?: string;
      useGeneratedName?: true;
      labId?: string;
      labName?: string;
      size?: string;
      isSterile?: boolean;
      pieces?: number;
      nameMode?: 'WHOLE' | 'PARTS';
      baseName?: string;
      nameParts?: string[];
      /** A medication's own fields (#21 6b); the shared MedicationDefinition is never edited. */
      presentation?: string;
      requiresPrescription?: boolean;
      isControlled?: boolean;
    },
  ): Promise<{ product: Product; squareSynced: boolean }> {
    const isText = (value: unknown) => typeof value === 'string';
    const isBoolean = (value: unknown) => typeof value === 'boolean';
    // assertFieldTypes lets null through; here null is not "clear" (that is ''), so it is
    // refused — isSterile has no clear path, so a null there is refused the same way.
    if (Object.values(input).some((value) => value === null)) {
      throw new BadRequestException("Un campo vacío se manda como ''; null no es válido");
    }
    assertFieldTypes([
      [input.name, isText, 'El nombre debe ser texto'],
      [input.description, isText, 'La descripción debe ser texto'],
      [input.categoryId, isText, 'La categoría debe ser texto'],
      [input.sku, isText, 'El SKU debe ser texto'],
      [input.gtin, (v) => typeof v === 'string' && (!v.trim() || /^(\d{8}|\d{12,14})$/.test(v.trim())), 'El código de barras debe tener 8, 12, 13 o 14 dígitos'],
      [input.labId, isText, 'El laboratorio debe ser texto'],
      [input.labName, isText, 'El laboratorio debe ser texto'],
      [input.size, isText, 'La medida debe ser texto'],
      [input.isSterile, isBoolean, 'Estéril debe ser verdadero o falso'],
      [input.pieces, (v) => isWholeNumber(v) && (v as number) > 0, 'Las piezas deben ser un número entero mayor que cero'],
      [input.nameMode, (v) => v === 'WHOLE' || v === 'PARTS', 'nameMode debe ser WHOLE o PARTS'],
      [input.baseName, isText, 'El nombre base debe ser texto'],
      [input.presentation, isText, 'La presentación debe ser texto'],
      [input.requiresPrescription, isBoolean, '"Requiere receta" debe ser sí o no'],
      [input.isControlled, isBoolean, '"Sustancia controlada" debe ser sí o no'],
    ]);
    if (input.nameParts !== undefined) {
      assertWordList(input.nameParts, 'nameParts');
      const bad = input.nameParts.find((p) => !(NAME_PARTS as readonly string[]).includes(p));
      if (bad) throw new BadRequestException(`nameParts inválido: ${bad}`);
    }
    if (input.useGeneratedName !== undefined && input.useGeneratedName !== true) {
      throw new BadRequestException('useGeneratedName solo puede ser true');
    }
    if (input.useGeneratedName && input.name !== undefined) {
      throw new BadRequestException('Manda el nombre o usa el nombre generado, no ambos');
    }
    const sent = (
      ['name', 'description', 'categoryId', 'sku', 'gtin', 'useGeneratedName', 'labId', 'labName', 'size', 'isSterile', 'pieces', 'nameMode', 'baseName', 'nameParts', 'presentation', 'requiresPrescription', 'isControlled'] as const
    ).filter((key) => input[key] !== undefined);
    if (sent.length === 0) throw new BadRequestException('No hay nada que cambiar');
    let name = input.name?.trim();
    if (name === '') throw new BadRequestException('El nombre no puede estar vacío');

    const product = await this.prisma.product.findUnique({ where: { id: productId }, include: { catalogMappings: true, laboratory: true } });
    if (!product) throw new NotFoundException('Producto no encontrado');

    // Checked against the EFFECTIVE mode (a stored PARTS product with no nameMode in
    // this request is still PARTS), so a bare rename never silently gets overwritten
    // by the built name below.
    const nameMode = input.nameMode ?? product.nameMode;
    if (nameMode === 'PARTS' && (input.name !== undefined || input.useGeneratedName)) {
      throw new BadRequestException('En modo de partes el nombre se construye solo; no mandes name ni useGeneratedName');
    }
    if (nameMode === 'PARTS' && product.medicationDefinitionId) {
      throw new BadRequestException('Los medicamentos no usan nombre por partes');
    }

    // Receta, controlado and presentación belong to a medication; '' on presentación drops
    // the manual one and the derived presentación comes back.
    let presentationUpdate: { presentation: string | null; manualPresentation: string | null } | undefined;
    if (input.presentation !== undefined || input.requiresPrescription !== undefined || input.isControlled !== undefined) {
      if (!product.medicationDefinitionId) {
        throw new BadRequestException({ success: false, code: 'NOT_A_MEDICATION', message: 'Este producto no es un medicamento' });
      }
      if (input.presentation !== undefined) {
        const manual = input.presentation.trim() || null;
        let shown = manual;
        if (!shown) {
          const found = await this.medicationSubstances(product.medicationDefinitionId);
          shown = found
            ? derivePresentation(found.definition.form, found.substances, product.quantity, product.primaryPackaging, product.secondaryPackaging, product.primaryContent)
            : null;
        }
        presentationUpdate = { presentation: shown, manualPresentation: manual };
      }
    }

    // The generated name only; a manual presentación is a separate choice and stays.
    if (input.useGeneratedName) {
      const found = product.medicationDefinitionId ? await this.medicationSubstances(product.medicationDefinitionId) : null;
      if (!found?.substances.length) throw new BadRequestException('Este producto no tiene un nombre generado');
      name = deriveName(found.substances, found.definition.form);
    }

    // '' clears; a 0 before 13 digits is the same GTIN, and the register scans the 13.
    const blankToNull = (value: string | undefined) => (value === undefined ? undefined : value.trim() || null);
    const description = blankToNull(input.description);
    const sku = blankToNull(input.sku);
    const gtin = input.gtin === undefined ? undefined : input.gtin.trim().replace(/^0(\d{13})$/, '$1') || null;
    const categoryId = blankToNull(input.categoryId);
    const size = blankToNull(input.size);
    const baseNameInput = blankToNull(input.baseName);

    if (categoryId && !(await this.prisma.category.findUnique({ where: { id: categoryId } }))) {
      throw new BadRequestException('La categoría no existe');
    }

    // Marca: by id (must exist), or found-or-created by name; '' on either clears it.
    let labId: string | null | undefined;
    let brandName: string | null = product.laboratory?.name ?? null;
    if (input.labId !== undefined) {
      labId = blankToNull(input.labId);
      if (labId) {
        const lab = await this.prisma.laboratory.findUnique({ where: { id: labId } });
        if (!lab) throw new BadRequestException('El laboratorio no existe');
        brandName = lab.name;
      } else brandName = null;
    } else if (input.labName !== undefined) {
      const trimmedLabName = input.labName.trim();
      if (trimmedLabName) {
        labId = await findOrCreateLaboratory(this.prisma, trimmedLabName);
        // findOrCreateLaboratory matches case-insensitively; use the stored name
        // ("Bayer"), not what was typed ("bayer"), so a PARTS build and Square agree with it.
        brandName = (await this.prisma.laboratory.findUniqueOrThrow({ where: { id: labId } })).name;
      } else {
        labId = null;
        brandName = null;
      }
    }
    const skuTaken = async () => {
      const owner = sku ? await this.prisma.product.findUnique({ where: { sku } }) : null;
      if (!owner || owner.id === productId) return null;
      return new ConflictException({
        success: false,
        code: 'SKU_TAKEN',
        message: `Ya existe un producto con el SKU "${sku}": ${owner.name}`,
        productId: owner.id,
        productName: owner.name,
      });
    };
    const taken = await skuTaken();
    if (taken) throw taken;
    // A code this product already holds (main or extra) passes, even if shared at rest.
    if (gtin && gtin !== product.gtin && !(await this.prisma.productBarcode.findFirst({ where: { productId, code: gtin } }))) {
      await refuseTakenBarcodes(this.prisma, [gtin], productId);
    }

    // PARTS mode: the name is always the built one, never edited directly (checked above).
    if (nameMode === 'PARTS') {
      const effectiveBaseName = baseNameInput !== undefined ? baseNameInput : product.baseName;
      if (!effectiveBaseName) throw new BadRequestException('Escribe el nombre base');
      name = buildPartsName(effectiveBaseName, input.nameParts ?? product.nameParts, {
        brand: brandName,
        size: size !== undefined ? size : product.size,
        isSterile: input.isSterile !== undefined ? input.isSterile : product.isSterile,
        pieces: input.pieces !== undefined ? input.pieces : product.pieces,
      });
    }

    // Square gets only what changed. Yastás service items and unsynced products stay in the app.
    const toSquare: { name?: string; description?: string | null; sku?: string | null; upc?: string | null } = {};
    if (name !== undefined && name !== product.name) toSquare.name = name;
    if (description !== undefined && description !== product.squareDescription) toSquare.description = description;
    if (sku !== undefined && sku !== product.sku) toSquare.sku = sku;
    if (gtin !== undefined && gtin !== product.gtin) toSquare.upc = gtin;
    const variationIds = product.tracksInventory
      ? product.catalogMappings.map((m) => m.squareVariationId).filter((id) => !id.startsWith('local_'))
      : [];
    const squareSynced = variationIds.length > 0 && Object.keys(toSquare).length > 0;
    if (squareSynced) {
      try {
        await this.updateItemInSquare(variationIds, toSquare);
      } catch (error) {
        this.logger.error(`[PRODUCT] Square refused the edit of ${productId}: ${error}`);
        if (error instanceof BadGatewayException) throw error;
        throw new BadGatewayException('No se pudo guardar en Square; no se cambió nada');
      }
    }

    try {
      const updated = await this.prisma.product.update({
        where: { id: productId },
        data: {
          // A resent unchanged name is not pinned as the manual name.
          // squareProductName is the list's copy of the Square item name, which this edit just set.
          ...(name !== undefined && name !== product.name && { name, squareProductName: name, ...(product.medicationDefinitionId && { manualName: name }) }),
          ...(input.useGeneratedName && { manualName: null }),
          ...(description !== undefined && { squareDescription: description }),
          ...(categoryId !== undefined && { categoryId }),
          ...(sku !== undefined && { sku }),
          ...(gtin !== undefined && { gtin }),
          ...(gtin !== undefined && gtin !== product.gtin && { gtinSince: new Date() }),
          ...(labId !== undefined && { labId }),
          ...(size !== undefined && { size }),
          ...(input.isSterile !== undefined && { isSterile: input.isSterile }),
          ...(input.pieces !== undefined && { pieces: input.pieces }),
          ...(input.nameMode !== undefined && { nameMode: input.nameMode }),
          ...(baseNameInput !== undefined && { baseName: baseNameInput }),
          ...(input.nameParts !== undefined && { nameParts: input.nameParts }),
          ...presentationUpdate,
          ...(input.requiresPrescription !== undefined && { requiresPrescription: input.requiresPrescription }),
          ...(input.isControlled !== undefined && { isControlled: input.isControlled }),
        },
      });
      return { product: updated, squareSynced };
    } catch (error) {
      if (squareSynced) await this.putBackInSquare(productId, variationIds, toSquare, product);
      // Another edit took the SKU after the check above.
      throw (isUniqueViolation(error) && (await skuTaken())) || error;
    }
  }

  /** Puts back in Square the values the app kept, after the app refused an edit Square saved. */
  private async putBackInSquare(
    productId: string,
    variationIds: string[],
    changed: { name?: string; description?: string | null; sku?: string | null; upc?: string | null },
    old: Pick<Product, 'name' | 'squareDescription' | 'sku' | 'gtin'>,
  ): Promise<void> {
    const before = { name: old.name, description: old.squareDescription, sku: old.sku, upc: old.gtin };
    const fields = Object.keys(changed) as (keyof typeof before)[];
    try {
      await this.updateItemInSquare(variationIds, Object.fromEntries(fields.map((f) => [f, before[f]])));
    } catch (error) {
      this.logger.error(`[PRODUCT] Square kept the edit of ${productId} the app refused; out of sync: ${fields.join(', ')}: ${error}`);
    }
  }

  /**
   * Upload product image — stream directly to Square, no disk storage.
   * The image buffer is sent to Square's Catalog API and the returned
   * Square-hosted URL is persisted in the database.
   */
  async uploadProductImage(
    productId: string,
    imageBuffer: Buffer,
    mimeType: string,
  ): Promise<ImageUploadResult> {
    // Verify product exists
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        catalogMappings: true,
      },
    });
    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }

    let squareSynced = false;
    let squareImageId: string | undefined;
    let finalImageUrl: string | null = null;

    // Find the Square variation ID (skip local-only mappings)
    const squareMapping = product.catalogMappings.find(
      (m) => !m.squareVariationId.startsWith('local_'),
    );

    if (squareMapping) {
      try {
        const result = await this.uploadImageToSquare(
          squareMapping.squareVariationId,
          imageBuffer,
          mimeType,
          product.name,
        );
        squareSynced = true;
        squareImageId = result.imageId;
        if (result.imageUrl) {
          finalImageUrl = result.imageUrl;
        }
        this.logger.log(
          `[PRODUCT] Image uploaded to Square: imageId=${squareImageId}, url=${finalImageUrl}`,
        );
      } catch (error) {
        this.logger.error(`[PRODUCT] Failed to upload image to Square: ${error}`);
        // No fallback — we don't store files locally anymore.
        // The product keeps its existing image (if any).
        return {
          imageUrl: product.squareImageUrl || '',
          squareSynced: false,
          message: `Failed to upload image to Square: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } else {
      // Product has no Square catalog mapping — cannot upload
      return {
        imageUrl: product.squareImageUrl || '',
        squareSynced: false,
        message: 'Product is not synced to Square. Image upload requires a Square catalog mapping.',
      };
    }

    // Update product with the Square-hosted image URL
    if (finalImageUrl) {
      await this.prisma.product.update({
        where: { id: productId },
        data: { squareImageUrl: finalImageUrl },
      });
    }

    return {
      imageUrl: finalImageUrl || product.squareImageUrl || '',
      squareSynced,
      squareImageId,
      message: 'Product image uploaded to Square',
    };
  }

  /**
   * Upload image to Square and attach to the parent catalog item.
   * Accepts a raw Buffer — no file system access needed.
   */
  private async uploadImageToSquare(
    squareVariationId: string,
    imageBuffer: Buffer,
    mimeType: string,
    productName: string,
  ): Promise<{ imageId: string; imageUrl: string | null }> {
    const client = this.getSquareClient();

    // Step 1: Retrieve the variation to get the parent item ID
    const variationResponse = await client.catalog.object.get({
      objectId: squareVariationId,
    });

    const variationObject = variationResponse.object;
    if (!variationObject) {
      throw new Error(
        `Variation ${squareVariationId} not found in Square`,
      );
    }

    const parentItemId = variationObject.type === 'ITEM_VARIATION' ? variationObject.itemVariationData?.itemId : undefined;
    if (!parentItemId) {
      throw new Error(
        `Cannot determine parent item for variation ${squareVariationId}`,
      );
    }

    // Step 2: Upload image directly from the in-memory buffer
    const idempotencyKey = randomUUID();

    // Ensure MIME type is one Square accepts
    const allowedMimes = ['image/jpeg', 'image/pjpeg', 'image/png', 'image/x-png', 'image/gif'];
    const safeMime = allowedMimes.includes(mimeType) ? mimeType : 'image/jpeg';
    const imageFile = new Blob([new Uint8Array(imageBuffer)], { type: safeMime });

    const response = await client.catalog.images.create({
      request: {
        idempotencyKey,
        objectId: parentItemId,
        image: {
          type: 'IMAGE',
          id: `#image_${idempotencyKey}`,
          imageData: {
            name: productName,
            caption: productName,
          },
        },
        isPrimary: true,
      },
      imageFile,
    });

    const catalogImage = response.image;
    const imageId = catalogImage?.id || '';
    const imageUrl = (catalogImage?.type === 'IMAGE' && catalogImage.imageData?.url) || null;

    return { imageId, imageUrl };
  }

  /** Square-synced products with no cost yet — see products-without-cost.ts. */
  async findWithoutCost(): Promise<{ success: true; data: ProductWithoutCost[] }> {
    return { success: true, data: await this.prisma.$queryRaw<ProductWithoutCost[]>(productsWithoutCostSql) };
  }

  /** Ranked product ids for a free-text search — see product-search.ts. */
  private findSearchMatchIds(search: string, locationId?: string): Promise<string[]> {
    return findSearchMatchIds(search, (sql) => this.prisma.$queryRaw<{ id: string }[]>(sql), locationId);
  }

  /**
   * The phone's sync: products and removals stamped after `cursor`, in stamp
   * order, products in the list's row shape (see product-sync-cursor.ts). A
   * changed product this store doesn't sell is reported as removed.
   */
  async syncProducts(locationId: string, cursor: string | undefined, limit = 200) {
    const from = parseSyncCursor(cursor);
    // Taken before the read: anything running now is resent from this floor.
    const [{ xmin }] = await this.prisma.$queryRaw<{ xmin: string }[]>`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin`;
    const rows = await this.prisma.$queryRaw<{ id: string; xid: string; removed: boolean }[]>`
      SELECT id, xid::text AS xid, removed FROM (
        SELECT id, "changeXid" AS xid, false AS removed FROM "Product"
        UNION ALL
        SELECT "productId", "changeXid", true FROM "ProductRemoval"
      ) stamped
      WHERE (xid, id) > (${from.after.xid.toString()}::xid8, ${from.after.id})
      ORDER BY stamped.xid, stamped.id -- the column (xid8), not the xid::text output name: text order puts 100 before 9
      LIMIT ${limit + 1}
    `;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    const liveIds = page.filter((r) => !r.removed).map((r) => r.id);
    const { data } = liveIds.length
      ? await this.getProducts(locationId, { onlyIds: liveIds, limit: liveIds.length })
      : { data: [] };
    const sent = new Set(data.map((p) => p.id));
    const last = page[page.length - 1];

    return {
      success: true,
      data,
      removedIds: page.filter((r) => !sent.has(r.id)).map((r) => r.id),
      cursor: nextSyncCursor(from, { snapshotXmin: BigInt(xmin), last: last ? { xid: BigInt(last.xid), id: last.id } : null, hasMore }),
      hasMore,
    };
  }

  /**
   * Get products with optional pagination and search
   *
   * When page/limit are provided the response includes pagination metadata:
   *   { success, data, count, page, limit, totalCount, totalPages, hasMore }
   *
   * This keeps backward-compatibility: the old un-paginated call returns the
   * same { success, data, count } shape (plus the new fields, which older
   * clients simply ignore).
   */
  async getProducts(
    locationId?: string,
    options?: {
      page?: number;
      limit?: number;
      search?: string;
      exact?: boolean;
      /** Only products matching a stock/margin chip (same rows the counts use). */
      filter?: ProductListFilter;
      /** Only these products, in this order (e.g. what the aging service flagged). */
      onlyIds?: string[];
      /** The archived products instead of the listed ones (#21); no search or chip applies. */
      archived?: boolean;
      /** The board's category / subcategory / supplier / attribute selection, ANDed with the rest. */
      categoryId?: string;
      subcategoryId?: string;
      supplierId?: string;
      attrs?: string[];
      /** The plain catalog by a row figure; the caller leaves it out with a search or a chip. */
      sort?: ProductSort;
    },
  ) {
    const page = options?.page ?? 1;
    const limit = options?.limit ?? 50;
    const archived = options?.archived ?? false;
    const search = archived ? undefined : options?.search;
    const exact = options?.exact ?? false;
    const skip = (page - 1) * limit;
    // An archived product leaves the list, search and scan (and so the phone's sync).
    const listed: Prisma.ProductWhereInput = { isDiscontinued: archived };

    // What each listed product carries: category, mappings (for its price) and the location's batches
    const includeBlock = {
      category: true,
      catalogMappings: {
        orderBy: { createdAt: 'desc' as const },
        include: {
          location: true,
        },
      },
      inventories: locationId
        ? {
            where: { locationId },
          }
        : true,
      looseLinks: looseLinkAt(locationId),
      // Extra and retired codes, so the phone scans them offline too.
      barcodes: { select: { code: true, kind: true }, orderBy: { createdAt: 'asc' as const } },
    };

    // Build a `where` clause for optional search
    let where: Prisma.ProductWhereInput = {};
    let exactMatch = false;
    // Ids of a text search, already in relevance order (null = not a text
    // search). Ranking has to happen in SQL — see product-search.ts — so the
    // requested page is sliced out of this list and `findMany` only hydrates
    // those rows, keeping the order via sortByIdOrder below.
    let rankedIds: string[] | null = null;

    if (search && exact) {
      // EXACT mode: first try the SKU (case-insensitive) or the box's barcode
      // (digits, so a plain equals that can use its index)
      const exactWhere: Prisma.ProductWhereInput = {
        OR: [{ sku: { equals: search, mode: 'insensitive' } }, { gtin: search }, { barcodes: { some: { code: search } } }],
      };

      const exactCount = await this.prisma.product.count({ where: { AND: [exactWhere, listed] } });

      if (exactCount > 0) {
        // Found exact SKU match(es)
        where = exactWhere;
        exactMatch = true;
      } else {
        // Misread/partial barcode — fall back to the same ranked fuzzy search
        // the product list uses, so the scanner's candidate list is useful.
        rankedIds = await this.findSearchMatchIds(search, locationId);
        exactMatch = false;
      }
    } else if (search) {
      rankedIds = await this.findSearchMatchIds(search, locationId);
    }

    // A chip narrows the list (and a search within it) to the products it counts.
    const narrowIds = exact || archived ? null : await this.findNarrowingIds(locationId, options?.filter, options?.onlyIds);
    if (narrowIds) {
      const keep = new Set(narrowIds);
      rankedIds = rankedIds ? rankedIds.filter((id) => keep.has(id)) : narrowIds;
    }

    if (options?.sort) rankedIds = await this.sortedIds(locationId, options.sort);

    // The board's facets keep the products that satisfy them, in the order the list already has.
    const selection: FacetSelection = { categoryId: options?.categoryId, subcategoryId: options?.subcategoryId, supplierId: options?.supplierId, attrs: options?.attrs };
    if (!exact && !archived && hasFacets(selection)) {
      const rows = await this.facetRows(locationId, rankedIds);
      const kept = rows.filter((r) => matchesFacets(r, selection)).map((r) => r.id);
      rankedIds = kept;
    }

    if (rankedIds) {
      where = { id: { in: rankedIds.slice(skip, skip + limit) } };
    }
    // Ranked ids are already limited to the location's products, in SQL.
    where = { AND: [where, soldAt(locationId), listed] };

    // Fetch total count and page of products in parallel
    const [totalCount, products] = await Promise.all([
      rankedIds ? Promise.resolve(rankedIds.length) : this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        include: includeBlock,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        // The page was already sliced out of rankedIds above.
        skip: rankedIds ? 0 : skip,
        take: limit,
      }),
    ]);

    const alerts = locationId ? await stockAlerts(this.prisma, locationId, products.map((p) => p.id)) : null;
    const medications = await this.medicationReadouts(products.map((p) => p.medicationDefinitionId));

    // Transform products to include computed fields
    const transformedProducts = (rankedIds ? sortByIdOrder(products, rankedIds) : products).map((product) => {
      const mapping = preferredMapping(product.catalogMappings, locationId);
      const totalInventory = product.inventories.reduce((sum, inv) => sum + inv.quantity, 0);
      // Average cost across the location's FIFO batches (same formula as getProduct)
      const totalCost = product.inventories.reduce(
        (sum, inv) => sum + inv.quantity * Number(inv.unitCost),
        0,
      );
      const averageCost = totalInventory > 0 ? totalCost / totalInventory : null;
      const { looseLinks, ...row } = product;

      return {
        ...row,
        medicationDefinition: medications.get(row.medicationDefinitionId ?? '')?.medicationDefinition ?? null,
        generatedName: medications.get(row.medicationDefinitionId ?? '')?.generatedName ?? null,
        looseProductId: looseLinks[0]?.looseProductId ?? null,
        sellingPrice: mapping?.priceCents != null ? this.fromCents(Number(mapping.priceCents)) : null,
        currency: mapping?.currency || CURRENCY,
        totalInventory,
        averageCost,
        hasSquareSync: mapping ? isSquareMapping(mapping) : false,
        ...alertFields(alerts, product.id),
      };
    });

    const totalPages = Math.ceil(totalCount / limit);

    return {
      success: true,
      data: transformedProducts,
      count: transformedProducts.length,
      // Pagination metadata
      page,
      limit,
      totalCount,
      totalPages,
      hasMore: page < totalPages,
      // Barcode scanner hint: true if exact SKU matched, false if fell back to contains
      exactMatch,
    };
  }

  /**
   * Every listed product at a store ordered by the row's sellingPrice or totalInventory, worked out
   * the same way as the rows; no price goes last in both directions, ties by name then id.
   */
  private async sortedIds(locationId: string | undefined, sort: ProductSort): Promise<string[]> {
    // ponytail: reads the whole catalog per page (~3,400 products); move to SQL if it gets slow.
    const rows = await this.prisma.product.findMany({
      where: { AND: [soldAt(locationId), { isDiscontinued: false }] },
      select: {
        id: true,
        name: true,
        catalogMappings: { orderBy: { createdAt: 'desc' }, select: { locationId: true, squareVariationId: true, priceCents: true } },
        inventories: { where: locationId ? { locationId } : {}, select: { quantity: true } },
      },
    });
    const byPrice = sort.startsWith('price');
    const direction = sort.endsWith('Asc') ? 1 : -1;
    const value = (row: (typeof rows)[number]) => {
      if (!byPrice) return row.inventories.reduce((sum, inv) => sum + inv.quantity, 0);
      const mapping = preferredMapping(row.catalogMappings, locationId);
      return mapping?.priceCents != null ? Number(mapping.priceCents) : null;
    };
    return rows
      .map((row) => ({ id: row.id, name: row.name, value: value(row) }))
      .sort(
        (a, b) =>
          Number(a.value === null) - Number(b.value === null) ||
          direction * ((a.value ?? 0) - (b.value ?? 0)) ||
          a.name.localeCompare(b.name, 'es') ||
          a.id.localeCompare(b.id),
      )
      .map((row) => row.id);
  }

  /** The listed products at a store (newest first, or just `within`, in that order) with what the facets read. */
  private async facetRows(locationId: string | undefined, within: string[] | null): Promise<FacetRow[]> {
    const rows = await this.prisma.product.findMany({
      where: { AND: [within ? { id: { in: within } } : {}, soldAt(locationId), { isDiscontinued: false }] },
      select: {
        id: true,
        categoryId: true,
        category: { select: { parentId: true } },
        suppliers: { select: { supplierId: true } },
        attributes: { select: { key: true, value: true } },
      },
      orderBy: within ? undefined : [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    const mapped = rows.map((r) => ({
      id: r.id,
      categoryId: r.categoryId,
      parentId: r.category?.parentId ?? null,
      supplierIds: r.suppliers.map((x) => x.supplierId),
      attributes: r.attributes,
    }));
    if (!within) return mapped;
    const at = new Map(within.map((id, i) => [id, i]));
    return mapped.sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  }

  /**
   * The filter sheet's options at a store: categories (with subcategories), suppliers and attribute
   * values, each counted among the products that satisfy the search, the chip and every OTHER facet's
   * selection, so choosing one never hides its siblings. Suppliers only when the caller may see them.
   */
  async getFacets(
    locationId: string | undefined,
    options: { search?: string; filter?: ProductListFilter; onlyIds?: string[] } & FacetSelection,
    includeSuppliers: boolean,
  ) {
    let within: string[] | null = options.search ? await this.findSearchMatchIds(options.search, locationId) : null;
    const narrow = await this.findNarrowingIds(locationId, options.filter, options.onlyIds);
    if (narrow) {
      const keep = new Set(narrow);
      within = within ? within.filter((id) => keep.has(id)) : narrow;
    }
    const rows = await this.facetRows(locationId, within);
    const counts = countFacets(rows, options);

    const [categories, suppliers] = await Promise.all([
      this.prisma.category.findMany({ where: { OR: [{ id: { in: [...counts.categories.keys()] } }, { parentId: { in: [...counts.categories.keys()] } }] }, select: { id: true, name: true } }),
      includeSuppliers && counts.suppliers.size
        ? this.prisma.supplier.findMany({ where: { id: { in: [...counts.suppliers.keys()] } }, select: { id: true, name: true } })
        : Promise.resolve([]),
    ]);
    const nameOf = new Map([...categories, ...suppliers].map((x) => [x.id, x.name]));
    const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);

    return {
      success: true,
      data: {
        categories: [...counts.categories]
          .map(([id, c]) => ({
            id,
            name: nameOf.get(id) ?? '',
            count: c.count,
            subcategories: [...c.subcategories].map(([subId, count]) => ({ id: subId, name: nameOf.get(subId) ?? '', count })).sort(byName),
          }))
          .sort(byName),
        ...(includeSuppliers && { suppliers: [...counts.suppliers].map(([id, count]) => ({ id, name: nameOf.get(id) ?? '', count })).sort(byName) }),
        attributes: counts.attributes,
      },
    };
  }

  /**
   * Ids a chip limits the list to, in list order, or null for no chip: a
   * stock/margin filter (newest first, like the unfiltered list) or a given set
   * of ids (kept in that order, limited to products sold at the location).
   */
  private async findNarrowingIds(locationId: string | undefined, filter?: ProductListFilter, onlyIds?: string[]) {
    if (filter) {
      if (!locationId) throw new BadRequestException('Location ID is required to filter');
      const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        WITH catalog AS (${catalogRowsSql(locationId)})
        SELECT id FROM catalog WHERE ${FILTER_SQL[filter]} ORDER BY ${FILTER_ORDER[filter] ?? Prisma.sql`"createdAt" DESC, id`}
      `);
      return rows.map((r) => r.id);
    }
    if (onlyIds) {
      const found = await this.prisma.product.findMany({
        where: { AND: [{ id: { in: onlyIds } }, soldAt(locationId)] },
        select: { id: true },
      });
      const present = new Set(found.map((p) => p.id));
      return onlyIds.filter((id) => present.has(id));
    }
    return null;
  }

  /**
   * Lightweight stock/margin alert counts for a location (Dashboard alerts).
   * Uses SQL aggregates + window functions instead of transferring full product
   * rows. outOfStock, lowStock, paused and outAlert as their filters (FILTER_SQL),
   * lowMargin under the store's lowMarginPct (margin computed from selling price vs weighted average cost
   * of the location's FIFO batches).
   */
  async getProductCounts(locationId?: string) {
    if (!locationId) {
      throw new BadRequestException('Location ID is required');
    }

    const stats = await this.prisma.$queryRaw<
      Array<{
        total: bigint;
        out_of_stock: bigint;
        low_stock: bigint;
        paused: bigint;
        out_alert: bigint;
        low_margin: bigint;
        synced: bigint;
        local: bigint;
      }>
    >(Prisma.sql`
      WITH catalog AS (${catalogRowsSql(locationId)})
      SELECT
        COUNT(*)::bigint AS total,
        COUNT(*) FILTER (WHERE ${FILTER_SQL.outOfStock})::bigint AS out_of_stock,
        COUNT(*) FILTER (WHERE ${FILTER_SQL.lowStock})::bigint AS low_stock,
        COUNT(*) FILTER (WHERE ${FILTER_SQL.paused})::bigint AS paused,
        COUNT(*) FILTER (WHERE ${FILTER_SQL.outAlert})::bigint AS out_alert,
        COUNT(*) FILTER (WHERE ${FILTER_SQL.lowMargin})::bigint AS low_margin,
        COUNT(*) FILTER (WHERE square_variation_id IS NOT NULL AND NOT square_variation_id LIKE 'local_%')::bigint AS synced,
        -- Must match what syncUnsyncedProducts can push: location-scoped local_ mappings only.
        -- Unmapped products have no price to send, so they are not "pending sync".
        COUNT(*) FILTER (WHERE mapping_location_id IS NOT NULL AND square_variation_id LIKE 'local_%')::bigint AS local
      FROM catalog
    `);

    const row = stats[0];
    return {
      success: true,
      data: {
        total: Number(row?.total ?? 0),
        outOfStock: Number(row?.out_of_stock ?? 0),
        lowStock: Number(row?.low_stock ?? 0),
        paused: Number(row?.paused ?? 0),
        /** Alertas' Sin stock; its Stock bajo is lowStock. */
        outAlert: Number(row?.out_alert ?? 0),
        lowMargin: Number(row?.low_margin ?? 0),
        synced: Number(row?.synced ?? 0),
        local: Number(row?.local ?? 0),
      },
    };
  }

  /** The products a supplier provides, with its last cost and the location's stock. */
  async getSupplierCatalog(supplierId: string, targetLocationId?: string) {
    // Get all products this supplier provides
    const supplierProducts = await this.prisma.supplierProduct.findMany({
      where: { supplierId },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            squareProductName: true,
            squareVariationName: true,
            squareImageUrl: true,
            inventories: targetLocationId
              ? { where: { locationId: targetLocationId } }
              : true,
          },
        },
      },
      orderBy: {
        product: { name: 'asc' },
      },
    });

    return supplierProducts.map((sp) => {
      const totalStock = sp.product.inventories.reduce((sum, inv) => sum + inv.quantity, 0);
      return {
        productId: sp.product.id,
        productName: sp.product.squareProductName || sp.product.name,
        sku: sp.product.sku,
        imageUrl: sp.product.squareImageUrl,
        lastCost: sp.cost.toString(),
        isPreferred: sp.isPreferred,
        notes: sp.notes,
        currentStock: totalStock,
      };
    });
  }

  /** Each supplier's current cost for a product, with its contact details. */
  async getProductSuppliers(productId: string) {
    const supplierProducts = await this.prisma.supplierProduct.findMany({
      where: { productId },
      include: {
        supplier: {
          select: {
            id: true,
            name: true,
            contactInfo: true,
            isActive: true,
          },
        },
      },
      orderBy: {
        supplier: { name: 'asc' },
      },
    });

    return supplierProducts.map((sp) => ({
      id: sp.supplier.id,
      name: sp.supplier.name,
      contactInfo: sp.supplier.contactInfo,
      isActive: sp.supplier.isActive,
      cost: sp.cost.toString(),
      isPreferred: sp.isPreferred,
      preferredByHand: sp.preferredByHand,
      notes: sp.notes,
    }));
  }

  /** A product's cost timeline, grouped by supplier. */
  async getProductCostHistory(productId: string) {
    const costHistories = await this.prisma.supplierCostHistory.findMany({
      where: { productId },
      include: {
        supplier: {
          select: { id: true, name: true },
        },
      },
      orderBy: [
        { supplier: { name: 'asc' } },
        { effectiveAt: 'desc' },
      ],
    });

    // Group by supplier
    const groupedBySupplier = new Map<
      string,
      Array<{
        id: string;
        cost: string;
        effectiveAt: string;
        createdAt: string;
        source: string;
        isCurrent: boolean;
      }>
    >();

    for (const entry of costHistories) {
      const supplierId = entry.supplierId;
      if (!groupedBySupplier.has(supplierId)) {
        groupedBySupplier.set(supplierId, []);
      }
      groupedBySupplier.get(supplierId)!.push({
        id: entry.id,
        cost: entry.unitCost.toString(),
        effectiveAt: entry.effectiveAt.toISOString(),
        createdAt: entry.createdAt.toISOString(),
        source: entry.source,
        isCurrent: entry.isCurrent,
      });
    }

    // Convert to array format with supplier info
    return Array.from(groupedBySupplier.entries()).map(([supplierId, history]) => {
      const firstEntry = costHistories.find((e) => e.supplierId === supplierId);
      return {
        supplierId,
        supplierName: firstEntry?.supplier.name || 'Unknown',
        costHistory: history,
      };
    });
  }

  /**
   * The product's on-hand quantity at every open store that sells it, from the
   * app's own batches (Square's counts stopped being the truth at cutover).
   * Quantities only — every role reads this, cashiers included. A Yastás
   * service product has no stock, so no store is listed.
   */
  async getStockByStore(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { soldOnlyAtLocationId: true, tracksInventory: true },
    });
    if (!product) throw new NotFoundException('Producto no encontrado');
    if (!product.tracksInventory) return { success: true, data: [] };
    const [stores, sums, links] = await Promise.all([
      this.prisma.location.findMany({
        where: { isActive: true, ...(product.soldOnlyAtLocationId && { id: product.soldOnlyAtLocationId }) },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.inventory.groupBy({ by: ['locationId'], where: { productId }, _sum: { quantity: true } }),
      this.prisma.productLooseLink.findMany({
        where: { looseProductId: productId, boxProduct: { quantity: { gt: 0 } } },
        select: {
          locationId: true,
          boxProduct: {
            select: {
              tracksInventory: true,
              isDiscontinued: true,
              soldOnlyAtLocationId: true,
              inventories: { where: { quantity: { gt: 0 }, OR: [{ expiryDate: null }, { expiryDate: { gte: expiryDayStart(1) } }] }, select: { locationId: true, quantity: true } },
            },
          },
        },
      }),
    ]);
    const onHand = new Map(sums.map((s) => [s.locationId, s._sum.quantity ?? 0]));
    // As the product rows' boxesAvailable (suelto-links.ts): null unless a box there is listed or has stock.
    const boxesAt = (locationId: string) => {
      const boxes = links.filter((l) => l.locationId === locationId).map(({ boxProduct: b }) => ({
        listed: b.tracksInventory && !b.isDiscontinued && (!b.soldOnlyAtLocationId || b.soldOnlyAtLocationId === locationId),
        stock: b.inventories.reduce((n, i) => (i.locationId === locationId ? n + i.quantity : n), 0),
      }));
      return boxes.some((b) => b.listed || b.stock > 0) ? boxes.reduce((n, b) => n + b.stock, 0) : null;
    };
    return {
      success: true,
      data: stores.map((s) => ({ locationId: s.id, locationName: s.name, quantity: onHand.get(s.id) ?? 0, boxesAvailable: boxesAt(s.id) })),
    };
  }

  /** The store's box→suelto pairs by box name, each side a product list row. */
  async listLooseLinks(locationId: string) {
    const links = await this.prisma.productLooseLink.findMany({
      where: { locationId },
      orderBy: { boxProduct: { name: 'asc' } },
      select: { boxProductId: true, looseProductId: true },
    });
    const onlyIds = [...new Set(links.flatMap((l) => [l.boxProductId, l.looseProductId]))];
    const { data: rows } = await this.getProducts(locationId, { onlyIds, limit: onlyIds.length });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      success: true,
      // A side not sold at the store isn't listed; linking refuses that, so only a hand edit leaves one.
      data: links.map((l) => ({ box: byId.get(l.boxProductId), loose: byId.get(l.looseProductId) })).filter((p) => p.box && p.loose),
    };
  }

  /**
   * Get single product by ID
   */
  async getProduct(productId: string, locationId?: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        category: true,
        laboratory: true,
        catalogMappings: {
          orderBy: { createdAt: 'desc' },
          include: {
            location: true,
          },
        },
        inventories: locationId
          ? {
              where: { locationId },
            }
          : true,
        receivings: {
          where: locationId ? { locationId } : undefined,
          take: 10,
          orderBy: { receivedAt: 'desc' },
        },
        looseLinks: looseLinkAt(locationId),
        attributes: { orderBy: { position: 'asc' } },
      },
    });

    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }

    const mapping = preferredMapping(product.catalogMappings, locationId);
    const totalInventory = product.inventories.reduce((sum, inv) => sum + inv.quantity, 0);
    
    // Calculate average cost from inventory
    const totalCost = product.inventories.reduce(
      (sum, inv) => sum + (inv.quantity * Number(inv.unitCost)),
      0
    );
    const averageCost = totalInventory > 0 ? totalCost / totalInventory : null;
    const { looseLinks, attributes, ...row } = product;
    const found = product.medicationDefinitionId ? await this.medicationSubstances(product.medicationDefinitionId) : null;

    return {
      success: true,
      data: {
        ...row,
        // Read-only view of the linked medication, and the name "Usar nombre generado" would save.
        medicationDefinition: found
          ? {
              id: found.definition.id,
              name: found.definition.name,
              form: found.definition.form,
              route: found.definition.route,
              strength: found.definition.strength,
              productCount: await this.prisma.product.count({ where: { medicationDefinitionId: found.definition.id } }),
              ingredients: found.substances.map(({ name, value, unit, order }) => ({ name, concentrationValue: value, concentrationUnit: unit, order })),
            }
          : null,
        generatedName: found?.substances.length ? deriveName(found.substances, found.definition.form) : null,
        attributes: attributes.map(({ key, value }) => ({ key, value })),
        looseProductId: looseLinks[0]?.looseProductId ?? null,
        sellingPrice: mapping?.priceCents != null ? this.fromCents(Number(mapping.priceCents)) : null,
        currency: mapping?.currency || CURRENCY,
        priceSince: mapping?.priceChangedAt ?? null,
        totalInventory,
        averageCost,
        hasSquareSync: mapping ? isSquareMapping(mapping) : false,
        ...alertFields(locationId ? await stockAlerts(this.prisma, locationId, [product.id]) : null, product.id),
      },
    };
  }

  /**
   * Link (or unlink, with null) a box to its suelto at one store, leaving every
   * other store's link as it was. `quantity`, the box's pieces, is the same at
   * every store, so it is set on the box itself.
   */
  async setLooseProductLink(productId: string, looseProductId: string | null, quantity: number | undefined, locationId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }
    if (quantity !== undefined && !(isWholeNumber(quantity) && quantity > 0)) {
      throw new BadRequestException('La cantidad debe ser un número entero mayor que cero');
    }

    if (looseProductId) {
      if (looseProductId === productId) {
        throw new BadRequestException('Un producto no puede ser su propio producto suelto');
      }
      const looseProduct = await this.prisma.product.findUnique({ where: { id: looseProductId } });
      if (!looseProduct) {
        throw new NotFoundException(`Product ${looseProductId} not found`);
      }
      for (const p of [product, looseProduct]) {
        if (p.soldOnlyAtLocationId && p.soldOnlyAtLocationId !== locationId) {
          const store = await this.prisma.location.findUnique({ where: { id: locationId }, select: { name: true } });
          throw new BadRequestException(`${p.name} no se vende en ${store?.name ?? 'esta sucursal'}`);
        }
      }
      // Walk the suelto's own chain at this store: reaching this product would loop
      // break-bulk. Stop at a product seen twice, a loop saved before this check.
      const seen = new Set<string>();
      for (let next = await this.looseProductIdAt(looseProductId, locationId); next && !seen.has(next); ) {
        if (next === productId) {
          throw new BadRequestException('El producto suelto ya lleva de vuelta a este producto');
        }
        seen.add(next);
        next = await this.looseProductIdAt(next, locationId);
      }
    }

    const at = { locationId_boxProductId: { locationId, boxProductId: productId } };
    const [updated] = await this.prisma.$transaction([
      this.prisma.product.update({ where: { id: productId }, data: quantity !== undefined ? { quantity } : {} }),
      looseProductId
        ? this.prisma.productLooseLink.upsert({ where: at, create: { locationId, boxProductId: productId, looseProductId }, update: { looseProductId } })
        : this.prisma.productLooseLink.deleteMany({ where: { locationId, boxProductId: productId } }),
    ]);
    return { ...updated, looseProductId };
  }

  /** The box's suelto at this store, or null. */
  private async looseProductIdAt(boxProductId: string, locationId: string): Promise<string | null> {
    const link = await this.prisma.productLooseLink.findUnique({ where: { locationId_boxProductId: { locationId, boxProductId } } });
    return link?.looseProductId ?? null;
  }

  /**
   * Set (replace) a product's brand-name search tags — e.g. tagging a
   * generic with the brand names customers actually ask for, so catalog
   * search surfaces it even when no branded Product row exists at all.
   */
  async setSearchAliases(productId: string, searchAliases: string[]) {
    assertWordList(searchAliases, 'Los alias de búsqueda');
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }

    return this.prisma.product.update({
      where: { id: productId },
      data: { searchAliases: normalizeSearchAliases(searchAliases) },
    });
  }

  /**
   * Mark (or unmark) a product as a Yastás per-employee service item:
   * sets tracksInventory and the employeeId on every CatalogMapping row for
   * this product (mirrors scripts/set-yastas-employee-mapping.ts, keyed by
   * productId instead of a raw Square variation id). Pass employeeId: null
   * to revert the product back to normal FIFO-tracked merchandise.
   */
  async setYastasMapping(productId: string, employeeId: string | null) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }

    if (employeeId) {
      const employee = await this.prisma.employee.findUnique({ where: { id: employeeId } });
      if (!employee) {
        throw new NotFoundException(`Employee ${employeeId} not found`);
      }
      const { _sum } = await this.prisma.inventory.aggregate({ where: { productId }, _sum: { quantity: true } });
      if ((_sum.quantity ?? 0) > 0) {
        throw new BadRequestException('Este producto tiene existencias: dales salida antes de marcarlo como servicio Yastás');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.catalogMapping.updateMany({ where: { productId }, data: { employeeId } });
      return tx.product.update({
        where: { id: productId },
        data: { tracksInventory: employeeId === null },
        include: { catalogMappings: true },
      });
    });
  }

  /** Set (replace) a category's symptom search keywords. */
  /** A new category, or a subcategory under `parentId` (#21 "+ Nueva categoría"). Names compare without accents or case. */
  async createCategory(input: { name?: unknown; parentId?: unknown }) {
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name) throw new BadRequestException('Escribe el nombre de la categoría');
    const parentId = typeof input.parentId === 'string' && input.parentId ? input.parentId : null;
    if (parentId && !(await this.prisma.category.findUnique({ where: { id: parentId } }))) {
      throw new NotFoundException('Categoría no encontrada');
    }
    const plain = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const siblings = await this.prisma.category.findMany({ where: { parentId }, select: { name: true } });
    if (siblings.some((c) => plain(c.name) === plain(name))) throw new ConflictException('Ya existe esa categoría');
    // ponytail: checked, not locked; two owners adding the same name in one instant get two.
    return this.prisma.category.create({ data: { name, parentId } });
  }

  async setCategorySymptomKeywords(categoryId: string, symptomKeywords: string[]) {
    assertWordList(symptomKeywords, 'Los síntomas');
    const category = await this.prisma.category.findUnique({ where: { id: categoryId } });
    if (!category) {
      throw new NotFoundException(`Category ${categoryId} not found`);
    }

    return this.prisma.category.update({
      where: { id: categoryId },
      data: { symptomKeywords: normalizeSearchAliases(symptomKeywords) },
    });
  }
}
