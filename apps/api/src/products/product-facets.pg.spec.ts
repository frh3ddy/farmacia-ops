/**
 * The Productos board's facets: the list narrowed by category, subcategory,
 * supplier and attributes, and the facet values with counts, against a real
 * Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let products: ProductsService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  products = new ProductsService(prisma);
}, 120_000);

afterAll(() => stop?.());

const uid = () => Math.random().toString(36).slice(2, 8);

/**
 * A store with Medicamentos (Analgésicos, Antibióticos) and Higiene (Jabones):
 * five products, two suppliers, and Forma / Estéril attributes.
 */
async function board() {
  const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${uid()}`, name: 'Tablero' } });
  const tag = `T${uid()}`;
  const category = (name: string, parentId?: string) => prisma.category.create({ data: { name: `${name}-${tag}`, parentId } });
  const meds = await category('Medicamentos');
  const hygiene = await category('Higiene');
  const pain = await category('Analgésicos', meds.id);
  const antibiotics = await category('Antibióticos', meds.id);
  const soaps = await category('Jabones', hygiene.id);
  const supplierA = await prisma.supplier.create({ data: { name: `ProvA-${tag}`, normalizedName: `prova-${tag}` } });
  const supplierB = await prisma.supplier.create({ data: { name: `ProvB-${tag}`, normalizedName: `provb-${tag}` } });

  const product = async (name: string, categoryId: string, o: { suppliers?: string[]; attrs?: Record<string, string>; archived?: boolean } = {}) => {
    const { id } = await prisma.product.create({ data: { name: `${name} ${tag}`, categoryId, soldOnlyAtLocationId: locationId, isDiscontinued: o.archived ?? false } });
    for (const supplierId of o.suppliers ?? []) await prisma.supplierProduct.create({ data: { supplierId, productId: id, cost: 1 } });
    let position = 0;
    for (const [key, value] of Object.entries(o.attrs ?? {})) await prisma.productAttribute.create({ data: { productId: id, key, value, position: position++ } });
    return id;
  };
  const p = {
    paracetamol: await product('Paracetamol', pain.id, { suppliers: [supplierA.id], attrs: { Forma: 'Tabletas', 'Estéril': 'No' } }),
    ibuprofeno: await product('Ibuprofeno', pain.id, { suppliers: [supplierA.id, supplierB.id], attrs: { Forma: 'Cápsulas' } }),
    amoxicilina: await product('Amoxicilina', antibiotics.id, { suppliers: [supplierB.id], attrs: { Forma: 'Tabletas' } }),
    jabon: await product('Jabón', soaps.id, { attrs: { 'Estéril': 'Sí' } }),
    viejo: await product('Viejo', pain.id, { suppliers: [supplierA.id], attrs: { Forma: 'Tabletas' }, archived: true }),
  };
  return { locationId, tag, meds, hygiene, pain, antibiotics, soaps, supplierA, supplierB, p };
}

const names = (rows: { name: string }[], tag: string) => rows.map((r) => r.name.replace(` ${tag}`, '')).sort();

describe('GET /products facets', () => {
  test('category, subcategory and supplier', async () => {
    const b = await board();
    const list = async (o: object) => names((await products.getProducts(b.locationId, { limit: 50, ...o })).data, b.tag);

    assert({
      given: 'products in two top-level categories and two suppliers',
      should: 'narrow by a category (with its subcategories), a subcategory, a supplier, and all combined',
      actual: [
        await list({ categoryId: b.meds.id }),
        await list({ subcategoryId: b.antibiotics.id }),
        await list({ supplierId: b.supplierB.id }),
        await list({ categoryId: b.meds.id, supplierId: b.supplierA.id }),
        await list({ categoryId: 'unknown' }),
      ],
      expected: [['Amoxicilina', 'Ibuprofeno', 'Paracetamol'], ['Amoxicilina'], ['Amoxicilina', 'Ibuprofeno'], ['Ibuprofeno', 'Paracetamol'], []],
    });
  });

  test('attributes', async () => {
    const b = await board();
    const list = async (attrs: string[], search?: string) => names((await products.getProducts(b.locationId, { limit: 50, attrs, search })).data, b.tag);

    assert({
      given: 'products with Forma and Estéril attributes',
      should: 'match key and value case-insensitively, OR the values of one key, AND different keys, and combine with a search',
      actual: [
        await list(['Forma:Tabletas']),
        await list(['forma:tabletas', 'FORMA:cápsulas']),
        await list(['Forma:Tabletas', 'Estéril:No']),
        await list(['Forma:Tabletas'], 'Amoxicilina'),
        await list(['Forma:Nada']),
        await list(['sin-dos-puntos']),
      ],
      expected: [['Amoxicilina', 'Paracetamol'], ['Amoxicilina', 'Ibuprofeno', 'Paracetamol'], ['Paracetamol'], ['Amoxicilina'], [], []],
    });
  });
});

describe('GET /products/facets', () => {
  test('the options with counts, archived left out', async () => {
    const b = await board();
    const { data } = await products.getFacets(b.locationId, {}, true);

    assert({
      given: 'a store with five products, one archived',
      should: 'count listed products per category and subcategory, per supplier and per attribute value',
      actual: {
        categories: data.categories.map((c) => [c.name.split('-')[0], c.count, c.subcategories.map((s) => [s.name.split('-')[0], s.count])]).sort(),
        suppliers: data.suppliers?.map((s) => [s.name.split('-')[0], s.count]).sort(),
        attributes: data.attributes,
      },
      expected: {
        categories: [['Higiene', 1, [['Jabones', 1]]], ['Medicamentos', 3, [['Analgésicos', 2], ['Antibióticos', 1]]]],
        suppliers: [['ProvA', 2], ['ProvB', 2]],
        attributes: [
          { key: 'Forma', values: [{ value: 'Tabletas', count: 2 }, { value: 'Cápsulas', count: 1 }] },
          { key: 'Estéril', values: [{ value: 'No', count: 1 }, { value: 'Sí', count: 1 }] },
        ],
      },
    });
  });

  test("a facet's own selection does not hide its siblings", async () => {
    const b = await board();
    const own = (await products.getFacets(b.locationId, { categoryId: b.hygiene.id }, true)).data;
    const other = (await products.getFacets(b.locationId, { supplierId: b.supplierB.id }, true)).data;

    assert({
      given: 'Higiene selected, then supplier B selected',
      should: 'still list both categories while Higiene is chosen, and count categories and attributes among supplier B products only',
      actual: [
        own.categories.map((c) => [c.name.split('-')[0], c.count]).sort(),
        other.categories.map((c) => [c.name.split('-')[0], c.count]).sort(),
        other.attributes,
        own.suppliers?.map((s) => [s.name.split('-')[0], s.count]).sort(),
      ],
      expected: [
        [['Higiene', 1], ['Medicamentos', 3]],
        [['Medicamentos', 2]],
        [{ key: 'Forma', values: [{ value: 'Cápsulas', count: 1 }, { value: 'Tabletas', count: 1 }] }],
        [],
      ],
    });
  });

  test('a search narrows the counts, a cashier gets no suppliers', async () => {
    const b = await board();
    const searched = (await products.getFacets(b.locationId, { search: 'Paracetamol' }, true)).data;
    const cashier = (await products.getFacets(b.locationId, {}, false)).data;

    assert({
      given: 'a search for one product, and a caller who may not see suppliers',
      should: 'count only the match, and omit suppliers',
      actual: [searched.categories.map((c) => [c.name.split('-')[0], c.count]), 'suppliers' in cashier],
      expected: [[['Medicamentos', 1]], false],
    });
  });
});
