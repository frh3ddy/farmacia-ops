/**
 * The list and the phone's sync carry each medicine's definition and generated name
 * (what GET /products/:id already sends), and editing a definition, its ingredients or an
 * ingredient's name re-stamps the products that use it so the sync resends them.
 * Against a real Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductMedicationLinkService } from './product-medication-link';
import { ProductsService } from './products.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let products: ProductsService;
let centro: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  products = new ProductsService(prisma);
  ({ id: centro } = await prisma.location.create({ data: { name: 'Centro', squareId: 'SQ-CENTRO' } }));
}, 120_000);
afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

/** A product on sale at Centro, optionally linked to a one- or two-ingredient tablet. */
async function medicine(ingredients: { name: string; value: number }[] = []) {
  const p = await prisma.product.create({ data: { name: `Med-${unique()}` } });
  await prisma.inventory.create({ data: { productId: p.id, locationId: centro, quantity: 3, receivedAt: new Date(), unitCost: 2 } });
  if (ingredients.length) {
    await new ProductMedicationLinkService(prisma).link(p.id, {
      definition: {
        form: 'TABLET',
        route: 'ORAL',
        strength: ingredients.map((i) => `${i.value} mg`).join(' + '),
        ingredients: ingredients.map((i) => ({ name: i.name, concentrationValue: i.value, concentrationUnit: 'mg' })),
      },
    });
  }
  return p;
}

/** Every page of one sync walk from `cursor`: the rows it sent and the cursor it ends on. */
async function walk(cursor?: string) {
  const rows: any[] = [];
  for (;;) {
    const page = await products.syncProducts(centro, cursor, 50);
    rows.push(...page.data);
    cursor = page.cursor;
    if (!page.hasMore) return { rows, cursor };
  }
}

describe('medicationDefinition and generatedName on the list and the sync', () => {
  test('a linked medicine and a plain product', async () => {
    const [a, b] = [`Paracetamol-${unique()}`, `Cafeína-${unique()}`];
    const linked = await medicine([{ name: a, value: 500 }, { name: b, value: 65 }]);
    const plain = await medicine();
    const listed = (await products.getProducts(centro, { onlyIds: [linked.id, plain.id], limit: 10 })) as any;
    const synced = (await walk()).rows;
    const row = (rows: any[], id: string) => rows.find((r) => r.id === id);
    const definition = row(listed.data, linked.id).medicationDefinition;

    assert({
      given: 'a two-ingredient tablet and a product with no definition',
      should: 'send the definition (ingredients in order, no productCount) and a generated name, null for the plain one, on the list and the sync alike',
      actual: [
        definition.form,
        definition.route,
        definition.strength,
        definition.ingredients,
        'productCount' in definition,
        typeof row(listed.data, linked.id).generatedName,
        row(listed.data, plain.id).medicationDefinition,
        row(listed.data, plain.id).generatedName,
        row(synced, linked.id).medicationDefinition,
        row(synced, linked.id).generatedName,
        row(synced, plain.id).generatedName,
      ],
      expected: [
        'TABLET',
        'ORAL',
        '500 mg + 65 mg',
        [
          { name: a, concentrationValue: 500, concentrationUnit: 'mg', order: 1 },
          { name: b, concentrationValue: 65, concentrationUnit: 'mg', order: 2 },
        ],
        false,
        'string',
        null,
        null,
        definition,
        row(listed.data, linked.id).generatedName,
        null,
      ],
    });
  });

  test('definitions are read in one query for the page', async () => {
    const [one, two] = [await medicine([{ name: `Uno-${unique()}`, value: 5 }]), await medicine([{ name: `Dos-${unique()}`, value: 7 }])];
    const batch = vi.spyOn(prisma.medicationDefinition, 'findMany');
    const single = vi.spyOn(prisma.medicationDefinition, 'findUnique');
    await products.getProducts(centro, { onlyIds: [one.id, two.id], limit: 10 });
    const calls = [batch.mock.calls.length, single.mock.calls.length];
    batch.mockRestore();
    single.mockRestore();

    assert({
      given: 'a page of two linked medicines',
      should: 'load their definitions with one findMany and no per-product lookups',
      actual: calls,
      expected: [1, 0],
    });
  });
});

describe('editing a definition re-stamps its products for the sync', () => {
  /** Changes the medicine's definition world with `edit`, then walks from the cursor taken before. */
  async function resent(edit: (p: { definitionId: string; ingredientId: string }) => Promise<unknown>) {
    const name = `Ibuprofeno-${unique()}`;
    const target = await medicine([{ name, value: 400 }]);
    const other = await medicine([{ name: `Otro-${unique()}`, value: 1 }]);
    const definitionId = (await prisma.product.findUniqueOrThrow({ where: { id: target.id } })).medicationDefinitionId!;
    const ingredientId = (await prisma.activeIngredient.findUniqueOrThrow({ where: { name } })).id;
    const { cursor } = await walk();
    await edit({ definitionId, ingredientId });
    const next = await walk(cursor);
    return { sent: next.rows.map((r) => r.id), target: target.id, other: other.id };
  }

  test('the definition itself', async () => {
    const r = await resent(({ definitionId }) => prisma.medicationDefinition.update({ where: { id: definitionId }, data: { strength: '400 mg (nuevo)' } }));
    assert({ given: 'a definition whose strength changed', should: 'resend its product and not an unrelated one', actual: [r.sent.includes(r.target), r.sent.includes(r.other)], expected: [true, false] });
  });

  test("an ingredient's concentration", async () => {
    const r = await resent(({ definitionId, ingredientId }) =>
      prisma.medicationDefinitionIngredient.update({
        where: { medicationDefinitionId_activeIngredientId: { medicationDefinitionId: definitionId, activeIngredientId: ingredientId } },
        data: { concentrationValue: 600 },
      }),
    );
    assert({ given: "an ingredient's concentration changed", should: 'resend its product and not an unrelated one', actual: [r.sent.includes(r.target), r.sent.includes(r.other)], expected: [true, false] });
  });

  test("an ingredient's name", async () => {
    const r = await resent(({ ingredientId }) => prisma.activeIngredient.update({ where: { id: ingredientId }, data: { name: `Renombrado-${unique()}` } }));
    assert({ given: 'an active ingredient renamed', should: 'resend the products that use it and not an unrelated one', actual: [r.sent.includes(r.target), r.sent.includes(r.other)], expected: [true, false] });
  });
});

describe('GET /products/:id ingredient order', () => {
  test('a combination drug whose rows were stored out of order', async () => {
    const [first, second] = [`Amoxicilina-${unique()}`, `Clavulánico-${unique()}`];
    const definition = await prisma.medicationDefinition.create({ data: { name: `Combo-${unique()}`, form: 'TABLET', route: 'ORAL', strength: '500 mg + 125 mg' } });
    // Stored second-first, so only an ORDER BY can put them right.
    for (const [name, order] of [[second, 2], [first, 1]] as const) {
      const ing = await prisma.activeIngredient.create({ data: { name } });
      await prisma.medicationDefinitionIngredient.create({ data: { medicationDefinitionId: definition.id, activeIngredientId: ing.id, order } });
    }
    const product = await prisma.product.create({ data: { name: `Combo-${unique()}`, medicationDefinitionId: definition.id } });
    const detail = ((await products.getProduct(product.id)) as any).data.medicationDefinition.ingredients.map((i: { name: string }) => i.name);

    assert({
      given: 'a definition whose ingredient rows were inserted in reverse of their render order',
      should: 'list them by `order` on the product detail, like the list does',
      actual: detail,
      expected: [first, second],
    });
  });
});
