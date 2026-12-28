import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Req,
  HttpCode,
  HttpStatus,
  HttpException,
  BadRequestException,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { ProductArchiveService } from './product-archive';
import { ProductMergeService } from './product-merge';
import { addSupplierQuote, clearPreferredSupplier, markPreferredSupplier } from './product-suppliers';
import { ProductBarcodeService, type BarcodeInput } from './product-barcodes';
import { ProductAttributeService, type Attribute } from './product-attributes';
import { ProductMedicationLinkService, type DefinitionInput, type LinkInput } from './product-medication-link';
import { ProductsService, CreateProductInput, UpdatePriceInput, withoutCosts, PRODUCT_LIST_FILTERS, ProductListFilter, PRODUCT_SORTS, ProductSort } from './products.service';
import { InventoryAgingService } from '../inventory-aging/inventory-aging.service';
import { CatalogSearchService } from './catalog-search.service';
import { ReferenceDataService } from './reference-data.service';
import { AuthGuard, LocationGuard, Roles, GuardedRequest, RoleGuardedRequest, isCashierAt, assertActingAtOwnStore } from '../auth/guards/auth.guard';
import { PrismaService } from '../prisma/prisma.service';

// DTOs
/** The create body: the service's input, with the location optional (defaults to the current one). */
type CreateProductDto = Omit<CreateProductInput, 'locationId'> & { locationId?: string };

interface UpdateProductDto {
  name?: string;
  description?: string;
  categoryId?: string;
  sku?: string;
  gtin?: string;
  /** Drop a medication's manual name and name it from its ingredients again. */
  useGeneratedName?: true;
  /** Marca: by id, or by name (found or created) when there's no id yet. */
  labId?: string;
  labName?: string;
  /** Medida, estéril, piezas — non-medication product info (#21). */
  size?: string;
  isSterile?: boolean;
  pieces?: number;
  /** Build `name` from baseName + nameParts instead of editing it directly (#21, not for medications). */
  nameMode?: 'WHOLE' | 'PARTS';
  baseName?: string;
  nameParts?: string[];
  /** A medication's own fields (#21 6b); 400 NOT_A_MEDICATION on any other product. '' on presentation drops the manual one. */
  presentation?: string;
  requiresPrescription?: boolean;
  isControlled?: boolean;
}

interface UpdatePriceDto {
  sellingPrice: number;
  locationId?: string;
  syncToSquare?: boolean;
  applyToAllLocations?: boolean;  // If true, update price at all Square locations
}

// Multer memory storage — files are never written to disk.
// The buffer is sent directly to Square and the Square-hosted URL is stored.
const productImageMemoryStorage = memoryStorage();

const imageFileFilter: MulterOptions['fileFilter'] = (_req, file, cb) => {
  if (file.mimetype.startsWith('image/')) {
    cb(null, true);
  } else {
    cb(new HttpException('Solo se permiten imágenes', HttpStatus.BAD_REQUEST), false);
  }
};


/** The board's facet params. A cashier never sees suppliers: asking for one is refused. */
function facetSelection(req: GuardedRequest, locationId: string | undefined, q: Record<string, unknown> | undefined) {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const attr = q?.attr;
  const supplierId = text(q?.supplierId);
  if (supplierId && isCashierAt(req, locationId)) {
    throw new HttpException({ success: false, code: 'SUPPLIER_FORBIDDEN', message: 'No tienes acceso a filtrar por proveedor' }, HttpStatus.FORBIDDEN);
  }
  return {
    categoryId: text(q?.categoryId),
    subcategoryId: text(q?.subcategoryId),
    supplierId,
    attrs: (Array.isArray(attr) ? attr : [attr]).filter((a): a is string => typeof a === 'string' && !!a),
  };
}

@Controller('products')
@UseGuards(AuthGuard, LocationGuard)
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    private readonly prisma: PrismaService,
    private readonly catalogSearchService: CatalogSearchService,
    private readonly referenceDataService: ReferenceDataService,
    private readonly inventoryAgingService: InventoryAgingService,
    private readonly productArchiveService: ProductArchiveService,
    private readonly productBarcodeService: ProductBarcodeService,
    private readonly productMergeService: ProductMergeService,
    private readonly productAttributeService: ProductAttributeService,
    private readonly productMedicationLinkService: ProductMedicationLinkService,
  ) {}

  /**
   * What a list chip (`?filter=`) narrows GET /products to. Stock and margin chips
   * run in SQL; expiring and at-risk take their ids from the aging service, the
   * same lists their chips count. Margin and at-risk come from cost: never a cashier.
   */
  private async listNarrowing(
    req: GuardedRequest,
    locationId: string | undefined,
    filter?: string,
  ): Promise<{ filter?: ProductListFilter; onlyIds?: string[]; archived?: boolean }> {
    if (!filter) return {};
    if (filter === 'archived') {
      if (req.currentLocation?.role !== 'OWNER') {
        throw new HttpException({ success: false, message: 'No tienes acceso a este filtro' }, HttpStatus.FORBIDDEN);
      }
      return { archived: true };
    }
    if ((filter === 'lowMargin' || filter === 'atRisk') && isCashierAt(req, locationId)) {
      throw new HttpException({ success: false, message: 'No tienes acceso a este filtro' }, HttpStatus.FORBIDDEN);
    }
    if ((PRODUCT_LIST_FILTERS as readonly string[]).includes(filter)) return { filter: filter as ProductListFilter };
    if (filter === 'expiring') {
      // Same window as the Por Vencer chip (GET /inventory/aging/expiring as the app calls it)
      const expiring = await this.inventoryAgingService.getExpiringProducts(locationId, 90, true);
      return { onlyIds: expiring.map((p) => p.productId) };
    }
    // "Dinero detenido": the same products as GET /inventory/aging/stalled.
    if (filter === 'atRisk') return { onlyIds: await this.inventoryAgingService.stalledIds(locationId) };
    throw new HttpException({ success: false, message: `Filtro desconocido: ${filter}` }, HttpStatus.BAD_REQUEST);
  }

  /**
   * Create a new product
   * POST /products
   * Roles: OWNER, MANAGER
   */
  @Post()
  @Roles('OWNER', 'MANAGER')
  @HttpCode(HttpStatus.CREATED)
  async createProduct(@Body() body: CreateProductDto, @Req() req: GuardedRequest) {
    // Use provided locationId or current location
    const locationId = body.locationId || req.currentLocation?.locationId;
    if (!locationId) {
      throw new HttpException(
        { success: false, message: 'Location ID is required' },
        HttpStatus.BAD_REQUEST,
      );
    }

    assertActingAtOwnStore(req, locationId);

    const result = await this.productsService.createProduct({ ...body, locationId });

    return {
      success: true,
      message: result.message,
      data: {
        product: result.product,
        squareSynced: result.squareSynced,
        squareItemId: result.squareItemId,
        squareVariationId: result.squareVariationId,
        inventoryCreated: result.inventoryCreated,
      },
    };
  }

  /**
   * Sync all local-only products to Square
   * POST /products/sync-to-square
   * Roles: OWNER, MANAGER
   */
  @Post('sync-to-square')
  @Roles('OWNER', 'MANAGER')
  async syncToSquare(@Body() body: { locationId?: string }, @Req() req: GuardedRequest) {
    const locationId = body.locationId || req.currentLocation?.locationId;
    if (!locationId) {
      throw new BadRequestException('Location ID is required');
    }
    assertActingAtOwnStore(req, locationId);

    const result = await this.productsService.syncUnsyncedProducts(locationId);
    return {
      success: true,
      message: `Synced ${result.synced}/${result.total} products to Square${result.failed > 0 ? ` (${result.failed} failed)` : ''}`,
      data: result,
    };
  }

  /**
   * Catalog search: brand/generic/active-ingredient/SKU lookup, with generic
   * alternatives surfaced when the requested brand is out of stock.
   * GET /products/catalog-search?q=...&locationId=...
   * NOTE: Must be BEFORE @Get(':id') so "catalog-search" is not captured as an id param.
   */
  @Get('catalog-search')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async catalogSearch(@Query('q') q: string, @Query('locationId') locationId: string, @Req() req: GuardedRequest) {
    const targetLocationId = locationId || req.currentLocation?.locationId;
    const result = await this.catalogSearchService.search(q || '', targetLocationId);
    return { success: true, ...result };
  }

  /**
   * List active ingredients (for the medication picker on Add Product)
   * GET /products/active-ingredients
   * NOTE: Must be BEFORE @Get(':id') so "active-ingredients" is not captured as an id param.
   */
  @Get('active-ingredients')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async listActiveIngredients() {
    const activeIngredients = await this.prisma.activeIngredient.findMany({
      select: { id: true, name: true, aliases: true },
      orderBy: { name: 'asc' },
    });
    return { success: true, activeIngredients };
  }

  /**
   * Suggest brand names / active ingredients from the static Mexican-pharmacy
   * reference dataset, for Add Product autocomplete — e.g. typing "Tempra"
   * suggests paracetamol + Analgésicos y antipiréticos; typing "paracetamol"
   * suggests known brand names to add as search-alias tags.
   * GET /products/reference-suggestions?brandName=&ingredient=
   * NOTE: Must be BEFORE @Get(':id') so "reference-suggestions" is not captured as an id param.
   */
  @Get('reference-suggestions')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async getReferenceSuggestions(@Query('brandName') brandName?: string, @Query('ingredient') ingredient?: string) {
    return {
      success: true,
      brandMatches: brandName ? this.referenceDataService.suggestByBrandName(brandName) : [],
      ingredientMatches: ingredient ? this.referenceDataService.suggestByIngredient(ingredient) : [],
    };
  }

  /**
   * List categories (flat, with parentId for building the category/subcategory cascade)
   * GET /products/categories
   * NOTE: Must be BEFORE @Get(':id') so "categories" is not captured as an id param.
   */
  @Get('categories')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async listCategories() {
    const categories = await this.prisma.category.findMany({
      select: { id: true, name: true, parentId: true, symptomKeywords: true },
      orderBy: { name: 'asc' },
    });
    return { success: true, categories };
  }

  /**
   * Create a category, or a subcategory with `parentId`.
   * POST /products/categories  { name, parentId? }
   * Roles: OWNER
   */
  @Post('categories')
  @Roles('OWNER')
  async createCategory(@Body() body: { name?: string; parentId?: string }) {
    return { success: true, data: { category: await this.productsService.createCategory(body) } };
  }

  /**
   * The picker for "Vincular a un medicamento": definitions whose name or an ingredient matches `q`
   * (max 20; empty `q` → []).
   * GET /products/medication-definitions?q=
   * NOTE: Must be BEFORE @Get(':id') so "medication-definitions" is not captured as an id param.
   */
  @Get('medication-definitions')
  @Roles('OWNER', 'MANAGER')
  async medicationDefinitions(@Query('q') q?: string) {
    return { success: true, data: await this.productMedicationLinkService.searchDefinitions(q ?? '') };
  }

  /**
   * Preview "Ya existe, usar el existente": the definition a `definition` body would link to, or null.
   * Same rule as create (ingredients, strength, form, route; "500mg" = "500 mg"). Creates nothing.
   * POST /products/medication-definitions/match  { form, route, strength, ingredients: [{ name | activeIngredientId, concentrationValue?, concentrationUnit? }] }
   *   ->  { data: { definition: { id, name, form, route, strength, productCount, ingredients } | null } }
   * Roles: OWNER, MANAGER. 400 DEFINITION_INVALID {field}.
   */
  @Post('medication-definitions/match')
  @Roles('OWNER', 'MANAGER')
  async matchMedicationDefinition(@Body() body: DefinitionInput) {
    return { success: true, data: await this.productMedicationLinkService.matchDefinition(body) };
  }

  /**
   * "Detectado del nombre" for a name being typed: the cutover's parser, read-only (writes nothing).
   * POST /products/parse-name  { name }  ->  { data: { suggestion: { source, ingredients: [{ name, concentrationValue, concentrationUnit, order }],
   *   form, route (enum values, as /medication-options), formOptions, routeOptions, concentrationOptions, presentation, brand, confidence } | null } }
   * null when it cannot tell. Roles: OWNER, MANAGER.
   */
  @Post('parse-name')
  @Roles('OWNER', 'MANAGER')
  parseName(@Body() body: { name?: string }) {
    return { success: true, data: this.productMedicationLinkService.suggestions.fromName(body?.name as string) };
  }

  /**
   * The allowed pharmaceutical forms and administration routes (schema enum values).
   * GET /products/medication-options  ->  { forms: string[], routes: string[] }
   * NOTE: Must be BEFORE @Get(':id') so "medication-options" is not captured as an id param.
   */
  @Get('medication-options')
  @Roles('OWNER', 'MANAGER')
  medicationOptions() {
    return { success: true, data: this.productMedicationLinkService.options() };
  }

  /**
   * Suggestion chips for "Agregar atributo": the category's template keys first, then
   * every used key by how many products carry it.
   * GET /products/attribute-keys?categoryId=
   * NOTE: Must be BEFORE @Get(':id') so "attribute-keys" is not captured as an id param.
   */
  @Get('attribute-keys')
  @Roles('OWNER', 'MANAGER')
  async attributeKeys(@Query('categoryId') categoryId?: string) {
    return { success: true, data: await this.productAttributeService.attributeKeys(categoryId || undefined) };
  }

  /**
   * A category's suggested attribute keys (a template, not a rule). GET: OWNER, MANAGER.
   * GET /products/categories/:id/attribute-template  ->  { keys: string[] }
   */
  @Get('categories/:id/attribute-template')
  @Roles('OWNER', 'MANAGER')
  async getAttributeTemplate(@Param('id') id: string) {
    return { success: true, data: await this.productAttributeService.getTemplate(id) };
  }

  /**
   * Replace a category's attribute template. Roles: OWNER.
   * PUT /products/categories/:id/attribute-template  { keys: string[] }
   * 400 ATTRIBUTE_INVALID | ATTRIBUTE_KEY_DUPLICATE | ATTRIBUTE_LIMIT (max 20); 404 unknown category.
   */
  @Put('categories/:id/attribute-template')
  @Roles('OWNER')
  async setAttributeTemplate(@Param('id') id: string, @Body() body: { keys?: string[] }) {
    return { success: true, data: await this.productAttributeService.setTemplate(id, body ?? {}) };
  }

  /**
   * Set (replace) a category's symptom search keywords (e.g. "fiebre",
   * "gripa" -> Analgésicos y antipiréticos), so typing a symptom in catalog
   * search surfaces products in that category. Roles: OWNER, MANAGER
   */
  @Patch('categories/:id/symptom-keywords')
  @Roles('OWNER', 'MANAGER')
  async setCategorySymptomKeywords(@Param('id') id: string, @Body() body: { symptomKeywords: string[] }) {
    const category = await this.productsService.setCategorySymptomKeywords(id, body.symptomKeywords ?? []);
    return { success: true, data: { category } };
  }

  /**
   * List laboratories/manufacturers
   * GET /products/laboratories
   * NOTE: Must be BEFORE @Get(':id') so "laboratories" is not captured as an id param.
   */
  @Get('laboratories')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async listLaboratories() {
    const laboratories = await this.prisma.laboratory.findMany({
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return { success: true, laboratories };
  }

  /**
   * Get products (supports pagination)
   * GET /products
   * Roles: All authenticated users
   *
   * Query params:
   *   locationId  - target location (falls back to current)
   *   page        - 1-based page number (default 1)
   *   limit       - items per page (default 50, max 200)
   *   search      - optional name/SKU search term
   *
   * sort=priceAsc|priceDesc|stockAsc|stockDesc orders the whole list before paging (no price last,
   * ties by name); ignored with a search or filter. The response repeats it only when applied.
   *
   * Response shape:
   *   { success, data, count, page, limit, totalCount, totalPages, hasMore, sort? }
   */
  @Get()
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async getProducts(
    @Query('locationId') locationId: string,
    @Query('page') pageStr: string,
    @Query('limit') limitStr: string,
    @Query('search') search: string,
    @Query('exact') exact: string,
    @Req() req: GuardedRequest,
    @Query('filter') filter?: string,
    @Query() facetQuery?: Record<string, unknown>,
    @Query('sort') sort?: string,
  ) {
    if (sort && !(PRODUCT_SORTS as readonly string[]).includes(sort)) {
      throw new HttpException({ success: false, code: 'INVALID_SORT', message: 'Orden no válido' }, HttpStatus.BAD_REQUEST);
    }
    // A search and a chip keep their own order.
    const applied = sort && !search?.trim() && !filter?.trim() ? (sort as ProductSort) : undefined;
    // Use query param or current location
    const targetLocationId = locationId || req.currentLocation?.locationId;
    const narrowing = await this.listNarrowing(req, targetLocationId, filter?.trim());
    const facets = facetSelection(req, targetLocationId, facetQuery);

    // Parse pagination params with sensible defaults
    const page = Math.max(1, parseInt(pageStr, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(limitStr, 10) || 50));

    const result = await this.productsService.getProducts(targetLocationId, {
      page,
      limit,
      search: search?.trim() || undefined,
      exact: exact === 'true',
      ...narrowing,
      ...facets,
      sort: applied,
    });
    const response = applied ? { ...result, sort: applied } : result;
    return isCashierAt(req, targetLocationId) ? { ...response, data: response.data.map(withoutCosts) } : response;
  }

  /**
   * The Productos board's filter sheet: categories (with subcategories), suppliers and attribute
   * values with counts at the store, honoring search, filter and every other facet's selection.
   * GET /products/facets?locationId=&search=&filter=&categoryId=&subcategoryId=&supplierId=&attr=Key:Value
   * NOTE: Must be BEFORE @Get(':id') so "facets" is not captured as an id param.
   */
  @Get('facets')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async getFacets(
    @Query('locationId') locationId: string,
    @Query('search') search: string,
    @Query('filter') filter: string,
    @Query() facetQuery: Record<string, unknown>,
    @Req() req: GuardedRequest,
  ) {
    const targetLocationId = locationId || req.currentLocation?.locationId;
    const narrowing = await this.listNarrowing(req, targetLocationId, filter?.trim());
    if (narrowing.archived) return { success: true, data: { categories: [], suppliers: [], attributes: [] } };
    return this.productsService.getFacets(
      targetLocationId,
      { search: typeof search === 'string' ? search.trim() || undefined : undefined, ...narrowing, ...facetSelection(req, targetLocationId, facetQuery) },
      !isCashierAt(req, targetLocationId),
    );
  }

  /**
   * Upload or replace product image
   * POST /products/:id/image
   * Roles: OWNER, MANAGER
   * Accepts multipart/form-data with an "image" field
   */
  @Post(':id/image')
  @Roles('OWNER', 'MANAGER')
  @UseInterceptors(
    FileInterceptor('image', {
      storage: productImageMemoryStorage,
      fileFilter: imageFileFilter,
      limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
    }),
  )
  async uploadProductImage(
    @Param('id') productId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file || !file.buffer) {
      throw new HttpException(
        { success: false, message: 'No se recibió ninguna imagen' },
        HttpStatus.BAD_REQUEST,
      );
    }

    // Send the in-memory buffer directly to Square — no disk writes
    const result = await this.productsService.uploadProductImage(
      productId,
      file.buffer,
      file.mimetype,
    );

    return {
      success: true,
      imageUrl: result.imageUrl,
      squareSynced: result.squareSynced,
      squareImageId: result.squareImageId,
      message: result.message,
    };
  }

  /**
   * Get all products available from a specific supplier (for purchase orders / shopping list)
   * GET /products/supplier-catalog/:supplierId
   * Returns products with current cost, stock levels, and preferred status
   */
  @Get('supplier-catalog/:supplierId')
  @Roles('OWNER', 'MANAGER')
  async getSupplierCatalog(
    @Param('supplierId') supplierId: string,
    @Query('locationId') locationId: string,
    @Req() req: GuardedRequest,
  ) {
    const targetLocationId = locationId || req.currentLocation?.locationId;
    return { success: true, products: await this.productsService.getSupplierCatalog(supplierId, targetLocationId) };
  }

  /**
   * Get suppliers for a product (from SupplierProduct table)
   * GET /products/:id/suppliers
   * Returns current cost per supplier, preferred status, and notes
   */
  @Get(':id/suppliers')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getProductSuppliers(@Param('id') productId: string) {
    return { success: true, suppliers: await this.productsService.getProductSuppliers(productId) };
  }

  /** A quoted price: adds the supplier to the product, or replaces their price. Receives nothing. */
  @Post(':id/suppliers')
  @Roles('OWNER', 'MANAGER')
  async addSupplierQuote(@Param('id') productId: string, @Body() body: { supplierId: string; cost: number }) {
    await addSupplierQuote(this.prisma, productId, body?.supplierId, body?.cost);
    return { success: true, suppliers: await this.productsService.getProductSuppliers(productId) };
  }

  /** The preferred supplier chosen by hand: receivings leave it where it is. */
  @Put(':id/preferred-supplier')
  @Roles('OWNER', 'MANAGER')
  async markPreferredSupplier(@Param('id') productId: string, @Body() body: { supplierId: string }) {
    await markPreferredSupplier(this.prisma, productId, body?.supplierId);
    return { success: true, suppliers: await this.productsService.getProductSuppliers(productId) };
  }

  @Delete(':id/preferred-supplier')
  @Roles('OWNER', 'MANAGER')
  async clearPreferredSupplier(@Param('id') productId: string) {
    await clearPreferredSupplier(this.prisma, productId);
    return { success: true, suppliers: await this.productsService.getProductSuppliers(productId) };
  }

  /**
   * Get cost history for a product across all suppliers (from SupplierCostHistory table)
   * GET /products/:id/cost-history
   * Returns cost timeline grouped by supplier
   */
  @Get(':id/cost-history')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT')
  async getProductCostHistory(@Param('id') productId: string) {
    return { success: true, suppliers: await this.productsService.getProductCostHistory(productId) };
  }

  /**
   * Square-synced products that never got a cost (no inventory batches)
   * GET /products/without-cost
   * Roles: OWNER, MANAGER
   * NOTE: Must be BEFORE @Get(':id') so "without-cost" is not captured as an id param.
   */
  @Get('without-cost')
  @Roles('OWNER', 'MANAGER')
  async getProductsWithoutCost() {
    return this.productsService.findWithoutCost();
  }

  /**
   * Lightweight stock/margin alert counts for a location
   * GET /products/counts?locationId=...
   * Roles: All authenticated users
   * NOTE: Must be BEFORE @Get(':id') so "counts" is not captured as an id param.
   */
  @Get('counts')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async getProductCounts(
    @Query('locationId') locationId: string,
    @Req() req: GuardedRequest,
  ) {
    const targetLocationId = locationId || req.currentLocation?.locationId;
    const result = await this.productsService.getProductCounts(targetLocationId);
    if (!isCashierAt(req, targetLocationId)) return result;
    // The low-margin count is worked out from cost; a cashier never sees costs.
    const { lowMargin, ...counts } = result.data;
    return { ...result, data: counts };
  }

  /**
   * The session store's box→suelto pairs, by box name.
   * GET /products/loose-links
   * NOTE: Must be BEFORE @Get(':id') so "loose-links" is not captured as an id param.
   */
  @Get('loose-links')
  @Roles('OWNER', 'MANAGER')
  async listLooseLinks(@Req() req: RoleGuardedRequest) {
    return this.productsService.listLooseLinks(req.currentLocation.locationId);
  }

  /**
   * The phone's product sync: what changed at the store since `cursor`
   * (none = everything), as product list rows plus removed ids. Page until
   * hasMore is false and keep the last cursor for next time.
   * GET /products/sync?locationId=...&cursor=...
   * NOTE: Must be BEFORE @Get(':id') so "sync" is not captured as an id param.
   */
  @Get('sync')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async syncProducts(@Query('locationId') locationId: string, @Query('cursor') cursor: string, @Req() req: GuardedRequest) {
    const targetLocationId = locationId || req.currentLocation?.locationId;
    if (!targetLocationId) throw new BadRequestException('Indica la sucursal');
    const result = await this.productsService.syncProducts(targetLocationId, cursor || undefined);
    return isCashierAt(req, targetLocationId) ? { ...result, data: result.data.map(withoutCosts) } : result;
  }

  /**
   * The product's on-hand quantity at every store, so staff can see who has it
   * without switching stores. Quantities only, so every role may read every
   * store — the one exception to "non-owners see only their own store".
   * GET /products/:id/stock
   */
  @Get(':id/stock')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async getStockByStore(@Param('id') id: string) {
    return this.productsService.getStockByStore(id);
  }

  /**
   * Get single product
   * GET /products/:id
   * Roles: All authenticated users
   * NOTE: Must be AFTER /products/:id/suppliers and /products/:id/cost-history
   * to prevent :id from catching those sub-routes
   */
  @Get(':id')
  @Roles('OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  async getProduct(
    @Param('id') id: string,
    @Query('locationId') locationId: string,
    @Req() req: GuardedRequest,
  ) {
    const targetLocationId = locationId || req.currentLocation?.locationId;
    const result = await this.productsService.getProduct(id, targetLocationId);
    return isCashierAt(req, targetLocationId) ? { ...result, data: withoutCosts(result.data) } : result;
  }

  /**
   * A product's barcodes: main (Square's upc), extra and retired, each with its date.
   * GET /products/:id/barcodes
   * Roles: OWNER, MANAGER
   */
  @Get(':id/barcodes')
  @Roles('OWNER', 'MANAGER')
  async getBarcodes(@Param('id') id: string) {
    return { success: true, data: await this.productBarcodeService.getBarcodes(id) };
  }

  /**
   * Replace a product's barcodes. A new main code goes to Square first.
   * PUT /products/:id/barcodes  { main: string | null, extra: string[], retired: string[] }
   * Roles: OWNER
   * 409 BARCODE_TAKEN {productId, productName} when a code added in this PUT is already
   * another product's (archived included). Codes the product
   * already holds are not rechecked, so removing or retiring codes never 409s.
   */
  @Put(':id/barcodes')
  @Roles('OWNER')
  async setBarcodes(@Param('id') id: string, @Body() body: BarcodeInput) {
    return { success: true, data: await this.productBarcodeService.setBarcodes(id, body) };
  }

  /**
   * Link a product to a medication (#21): an existing `definitionId`, or a `definition`
   * { name?, form, route, strength, ingredients: [{ name | activeIngredientId, concentrationValue?, concentrationUnit? }] }
   * found or created. The product keeps its name and category.
   * POST /products/:id/medication
   * Roles: OWNER. 400 ALREADY_A_MEDICATION {definitionId} | DEFINITION_INVALID {field} | PRODUCT_ARCHIVED;
   * 404 DEFINITION_NOT_FOUND or unknown product.
   */
  @Post(':id/medication')
  @Roles('OWNER')
  async linkMedication(@Param('id') id: string, @Body() body: LinkInput) {
    return { success: true, data: await this.productMedicationLinkService.link(id, body ?? {}) };
  }

  /**
   * Move a linked product to another definition in one call ("solo este producto"); same body as POST.
   * Receta and controlado stay. PUT /products/:id/medication
   * Roles: OWNER. 400 NOT_A_MEDICATION | DEFINITION_INVALID | PRODUCT_ARCHIVED | CHANGED_MEANWHILE; 404 DEFINITION_NOT_FOUND.
   */
  @Put(':id/medication')
  @Roles('OWNER')
  async relinkMedication(@Param('id') id: string, @Body() body: LinkInput) {
    return { success: true, data: await this.productMedicationLinkService.relink(id, body ?? {}) };
  }

  /**
   * The same suggestion for a product with no definition, from its Square variation's curated
   * medicine data when it has one, else from its current name.
   * GET /products/:id/medication-suggestion
   * Roles: OWNER. 400 ALREADY_A_MEDICATION {definitionId}; 404 unknown product.
   */
  @Get(':id/medication-suggestion')
  @Roles('OWNER')
  async medicationSuggestion(@Param('id') id: string) {
    return { success: true, data: await this.productMedicationLinkService.suggestions.forProduct(id) };
  }

  /**
   * Undo the link: clears medicationDefinitionId and the receta/controlado flags. Name, category and
   * presentación stay, and the shared definition is never deleted.
   * DELETE /products/:id/medication
   * Roles: OWNER. 400 NOT_A_MEDICATION (not linked) | PRODUCT_ARCHIVED.
   */
  @Delete(':id/medication')
  @Roles('OWNER')
  async unlinkMedication(@Param('id') id: string) {
    return { success: true, data: await this.productMedicationLinkService.unlink(id) };
  }

  /**
   * Replace a product's free-form attributes (the detail GET carries them as `attributes`).
   * PUT /products/:id/attributes  { attributes: [{ key, value }] }
   * Roles: OWNER. Max 20, key 1–40 chars (unique ignoring case), value 1–200 chars.
   * 400 ATTRIBUTE_INVALID {key?} | ATTRIBUTE_KEY_DUPLICATE {key} | ATTRIBUTE_LIMIT | PRODUCT_ARCHIVED.
   */
  @Put(':id/attributes')
  @Roles('OWNER')
  async setAttributes(@Param('id') id: string, @Body() body: { attributes?: Attribute[] }) {
    return { success: true, data: { attributes: await this.productAttributeService.setAttributes(id, body ?? {}) } };
  }

  /**
   * What merging this product into `into` would move, changing nothing.
   * GET /products/:id/merge-preview?into=<keptId>
   * Roles: OWNER
   */
  @Get(':id/merge-preview')
  @Roles('OWNER')
  async mergePreview(@Param('id') id: string, @Query('into') into: string) {
    return { success: true, data: await this.productMergeService.preview(id, into ?? '') };
  }

  /**
   * Merge this product into `intoProductId` (#21): its stock and history move over,
   * it is archived. No undo. Square first: when it refuses, nothing changes (502).
   * POST /products/:id/merge  { intoProductId }
   * Roles: OWNER
   */
  @Post(':id/merge')
  @Roles('OWNER')
  async mergeProduct(@Param('id') id: string, @Body() body: { intoProductId?: string }) {
    if (typeof body?.intoProductId !== 'string' || !body.intoProductId) throw new BadRequestException('Falta intoProductId');
    return { success: true, data: await this.productMergeService.merge(id, body.intoProductId) };
  }

  /**
   * Archive a product (#21): it leaves the list, search, scan and the phone's
   * sync; its history stays. Refused while any store has stock.
   * POST /products/:id/archive
   * Roles: OWNER. Square first: when it refuses, nothing changes (502).
   */
  @Post(':id/archive')
  @Roles('OWNER')
  async archiveProduct(@Param('id') id: string) {
    return { success: true, data: await this.productArchiveService.archive(id) };
  }

  /**
   * Bring an archived product back.
   * POST /products/:id/unarchive
   * Roles: OWNER
   */
  @Post(':id/unarchive')
  @Roles('OWNER')
  async unarchiveProduct(@Param('id') id: string) {
    return { success: true, data: await this.productArchiveService.unarchive(id) };
  }

  /**
   * Edit a product's name, description, category, SKU and barcode.
   * PATCH /products/:id
   * Roles: OWNER. `''` clears an optional field; a field left out stays.
   * Saved in Square first: when it refuses, nothing changes (502).
   * NOTE: After the `:id/...` routes, so `:id` does not catch them.
   */
  @Patch(':id')
  @Roles('OWNER')
  async updateProduct(@Param('id') id: string, @Body() body: UpdateProductDto) {
    const { product, squareSynced } = await this.productsService.updateProduct(id, body ?? {});
    return { success: true, data: { product, squareSynced } };
  }

  /**
   * Update product price
   * PATCH /products/:id/price
   * Roles: OWNER, MANAGER (a manager prices only their own location)
   */
  @Patch(':id/price')
  @Roles('OWNER', 'MANAGER')
  async updatePrice(
    @Param('id') id: string,
    @Body() body: UpdatePriceDto,
    @Req() req: GuardedRequest,
  ) {
    const locationId = body.locationId || req.currentLocation?.locationId;
    if (!locationId) {
      throw new HttpException(
        { success: false, message: 'Location ID is required' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (body.applyToAllLocations === true && req.currentLocation?.role !== 'OWNER') {
      throw new HttpException(
        { success: false, message: 'Solo el dueño puede cambiar el precio de otras sucursales' },
        HttpStatus.FORBIDDEN,
      );
    }
    assertActingAtOwnStore(req, locationId);

    const input: UpdatePriceInput = {
      productId: id,
      sellingPrice: body.sellingPrice,
      locationId,
      syncToSquare: body.syncToSquare !== false,
      applyToAllLocations: body.applyToAllLocations === true,
    };

    const result = await this.productsService.updatePrice(input);

    return {
      success: true,
      message: result.message,
      data: {
        product: result.product,
        previousPrice: result.previousPrice,
        newPrice: result.newPrice,
        squareSynced: result.squareSynced,
      },
    };
  }

  /**
   * Link a box to its suelto at a store, so break-bulk
   * (POST /inventory/break-bulk) there knows where converted stock goes.
   * Other stores keep their own links (locationId, default the session's store;
   * a manager only at their own). Pass looseProductId: null to remove
   * this store's link.
   * quantity (base units per box) is also settable here since break-bulk
   * needs both — pass it if the product doesn't already have one set.
   * Roles: OWNER, MANAGER
   */
  @Patch(':id/loose-link')
  @Roles('OWNER', 'MANAGER')
  async setLooseProductLink(
    @Param('id') id: string,
    @Body() body: { looseProductId: string | null; quantity?: number; locationId?: string },
    @Req() req: RoleGuardedRequest,
  ) {
    const locationId = body.locationId || req.currentLocation.locationId;
    assertActingAtOwnStore(req, locationId);
    const product = await this.productsService.setLooseProductLink(id, body.looseProductId, body.quantity, locationId);
    return { success: true, data: { product } };
  }

  /**
   * Set a product's brand-name search tags (e.g. a generic tagged with the
   * brand names customers ask for), so catalog search surfaces it even
   * when no branded Product exists at all. Replaces the full list.
   * Roles: OWNER, MANAGER
   */
  @Patch(':id/search-aliases')
  @Roles('OWNER', 'MANAGER')
  async setSearchAliases(@Param('id') id: string, @Body() body: { searchAliases: string[] }) {
    const product = await this.productsService.setSearchAliases(id, body.searchAliases ?? []);
    return { success: true, data: { product } };
  }

  /**
   * Mark (or unmark) a product as a Yastás per-employee service item.
   * Pass employeeId: null to revert to normal FIFO-tracked merchandise.
   * Roles: OWNER, MANAGER
   */
  @Patch(':id/yastas-mapping')
  @Roles('OWNER', 'MANAGER')
  async setYastasMapping(@Param('id') id: string, @Body() body: { employeeId: string | null }) {
    const product = await this.productsService.setYastasMapping(id, body.employeeId ?? null);
    return { success: true, data: { product } };
  }
}
