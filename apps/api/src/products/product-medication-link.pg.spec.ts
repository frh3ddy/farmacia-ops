/**
 * Linking an existing product to a medication (#21 "Vincular a un medicamento"),
 * the definitions search and the form/route lists, against a real Postgres
 * engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductMedicationLinkService } from './product-medication-link';
import { ProductsService } from './products.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: ProductMedicationLinkService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new ProductMedicationLinkService(prisma);
}, 120_000);

afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const newProduct = (data: object = {}) => prisma.product.create({ data: { name: `Producto-${unique()}`, ...data } });
const failure = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().code ?? e.getResponse?.().message, e.getResponse?.().field],
  );
const newDefinition = async (ingredientName: string) =>
  service.link((await newProduct()).id, { definition: { form: 'TABLET', route: 'ORAL', strength: '500 mg', ingredients: [{ name: ingredientName }] } });

describe('ProductMedicationLinkService.link', () => {
  test('a new definition is built from ingredient names and linked; presentation is derived', async () => {
    const product = await newProduct({ quantity: 20 });
    const name = `Paracetamol-${unique()}`;

    const { definitionId } = await service.link(product.id, {
      definition: { form: 'TABLET', route: 'ORAL', strength: '500 mg', ingredients: [{ name, concentrationValue: 500, concentrationUnit: 'mg' }] },
    });
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    const definition = await prisma.medicationDefinition.findUniqueOrThrow({ where: { id: definitionId }, include: { ingredients: { include: { activeIngredient: true } } } });

    assert({
      given: 'an unlinked product and a new definition with one ingredient typed by name',
      should: 'link it, create the ingredient and the definition, keep the product name, and derive the presentación',
      actual: [saved.medicationDefinitionId, saved.name === product.name, definition.ingredients.map((i) => i.activeIngredient.name), definition.strength, saved.presentation],
      expected: [definitionId, true, [name], '500 mg', `Tableta ${500}mg`],
    });
  });

  test('the same definition twice reuses the row; an ingredient by id works', async () => {
    const ingredient = await prisma.activeIngredient.create({ data: { name: `Ibuprofeno-${unique()}` } });
    const a = await newProduct();
    const b = await newProduct();
    const input = { definition: { form: 'TABLET', route: 'ORAL', strength: '400 mg', ingredients: [{ activeIngredientId: ingredient.id, concentrationValue: 400, concentrationUnit: 'mg' }] } } as const;

    const first = await service.link(a.id, input as never);
    const second = await service.link(b.id, input as never);

    assert({
      given: 'two products linked with the same ingredient set, strength, form and route',
      should: 'share one definition',
      actual: first.definitionId === second.definitionId,
      expected: true,
    });
  });

  test('an existing definition by id; a presentation already on the product is kept as its manual one', async () => {
    const { definitionId } = await newDefinition(`Loratadina-${unique()}`);
    const product = await newProduct({ presentation: 'Caja con 10 tabletas' });

    await service.link(product.id, { definitionId });
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });

    assert({
      given: 'a product with its own presentación linked to an existing definition by id',
      should: 'link it and keep that presentación as the manual one',
      actual: [saved.medicationDefinitionId, saved.presentation, saved.manualPresentation],
      expected: [definitionId, 'Caja con 10 tabletas', 'Caja con 10 tabletas'],
    });
  });

  test('refusals carry a code and change nothing', async () => {
    const { definitionId } = await newDefinition(`Cetirizina-${unique()}`);
    const linked = await newProduct({ medicationDefinitionId: definitionId });
    const plain = await newProduct();
    const archived = await newProduct({ isDiscontinued: true });
    const good = { form: 'TABLET', route: 'ORAL', strength: '10 mg', ingredients: [{ name: 'Algo' }] };
    const results = [
      await failure(service.link(linked.id, { definitionId })),
      await failure(service.link(plain.id, { definitionId: 'missing-id' })),
      await failure(service.link(plain.id, { definitionId, definition: good } as never)),
      await failure(service.link(plain.id, {} as never)),
      await failure(service.link(plain.id, { definition: { ...good, form: 'NOPE' } } as never)),
      await failure(service.link(plain.id, { definition: { ...good, route: 'NOPE' } } as never)),
      await failure(service.link(plain.id, { definition: { ...good, strength: ' ' } } as never)),
      await failure(service.link(plain.id, { definition: { ...good, ingredients: [] } } as never)),
      await failure(service.link(plain.id, { definition: { ...good, ingredients: [{ name: ' ' }] } } as never)),
      await failure(service.link(plain.id, { definition: { ...good, ingredients: [{ activeIngredientId: 'missing-id' }] } } as never)),
      await failure(service.link(archived.id, { definitionId })),
      await failure(service.link('missing-id', { definitionId })),
    ];

    assert({
      given: 'an already linked product, unknown definition, both/neither input, bad form, route, strength and ingredients, an archived product and an unknown product',
      should: 'answer with the matching code and field, and leave the plain product unlinked',
      actual: [results, (await prisma.product.findUniqueOrThrow({ where: { id: plain.id } })).medicationDefinitionId],
      expected: [
        [
          [400, 'ALREADY_A_MEDICATION', undefined],
          [404, 'DEFINITION_NOT_FOUND', undefined],
          [400, 'DEFINITION_INVALID', 'definitionId'],
          [400, 'DEFINITION_INVALID', 'definition'],
          [400, 'DEFINITION_INVALID', 'form'],
          [400, 'DEFINITION_INVALID', 'route'],
          [400, 'DEFINITION_INVALID', 'strength'],
          [400, 'DEFINITION_INVALID', 'ingredients'],
          [400, 'DEFINITION_INVALID', 'ingredients'],
          [400, 'DEFINITION_INVALID', 'ingredients'],
          [400, 'PRODUCT_ARCHIVED', undefined],
          [404, 'Producto no encontrado', undefined],
        ],
        null,
      ],
    });
  });
});

describe('ProductMedicationLinkService.unlink', () => {
  test('detail shows the link after linking; unlinking clears it and keeps name, category, presentation and the shared definition', async () => {
    const category = await prisma.category.create({ data: { name: `Cat-${unique()}` } });
    const product = await newProduct({ categoryId: category.id, manualName: 'Mi nombre', presentation: 'Caja con 10', manualPresentation: 'Caja con 10' });
    const { definitionId } = await newDefinition(`Naproxeno-${unique()}`);
    const products = new ProductsService(prisma);

    await service.link(product.id, { definitionId });
    const linked = (await products.getProduct(product.id)).data.medicationDefinitionId;
    await service.unlink(product.id);
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });

    assert({
      given: 'a product linked, then unlinked',
      should: 'show the definition on the detail while linked, then clear it, keep name, category and manual presentation, and leave the definition row',
      actual: [linked, saved.medicationDefinitionId, saved.name === product.name, saved.categoryId, saved.manualName, saved.manualPresentation, !!(await prisma.medicationDefinition.findUnique({ where: { id: definitionId } }))],
      expected: [definitionId, null, true, category.id, 'Mi nombre', 'Caja con 10', true],
    });
  });

  test('unlinking also resets receta and controlado, so a stale true cannot stay on a non-medicine', async () => {
    const { definitionId } = await newDefinition(`Tramadol-${unique()}`);
    const product = await newProduct({ medicationDefinitionId: definitionId, requiresPrescription: true, isControlled: true });

    await service.unlink(product.id);
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });

    assert({
      given: 'a linked product marked receta and controlado, then unlinked',
      should: 'clear both flags',
      actual: [saved.requiresPrescription, saved.isControlled],
      expected: [false, false],
    });
  });

  test('two links at once: one wins, the other is told it is already a medication', async () => {
    const a = await newDefinition(`Diclofenaco-${unique()}`);
    const b = await newDefinition(`Ketorolaco-${unique()}`);
    const product = await newProduct();

    const results = await Promise.all([failure(service.link(product.id, { definitionId: a.definitionId })), failure(service.link(product.id, { definitionId: b.definitionId }))]);
    const linkedTo = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).medicationDefinitionId;

    assert({
      given: 'the same unlinked product linked to two definitions at the same moment',
      should: 'link it once and answer ALREADY_A_MEDICATION to the other',
      actual: [results.filter((r) => r === 'done').length, results.filter((r) => Array.isArray(r) && r[1] === 'ALREADY_A_MEDICATION').length, [a.definitionId, b.definitionId].includes(linkedTo as string)],
      expected: [1, 1, true],
    });
  });

  test('refusals carry a code', async () => {
    const plain = await newProduct();
    const { definitionId } = await newDefinition(`Omeprazol-${unique()}`);
    const archived = await newProduct({ isDiscontinued: true, medicationDefinitionId: definitionId });
    const results = [
      await failure(service.unlink(plain.id)),
      await failure(service.unlink(archived.id)),
      await failure(service.unlink('missing-id')),
    ];

    assert({
      given: 'a product with no link, an archived linked product and an unknown product',
      should: 'answer NOT_A_MEDICATION, PRODUCT_ARCHIVED and 404, and keep the archived link',
      actual: [results, (await prisma.product.findUniqueOrThrow({ where: { id: archived.id } })).medicationDefinitionId],
      expected: [[[400, 'NOT_A_MEDICATION', undefined], [400, 'PRODUCT_ARCHIVED', undefined], [404, 'Producto no encontrado', undefined]], definitionId],
    });
  });
});

describe('ProductMedicationLinkService — search and options', () => {
  test('search by definition or ingredient name, capped at 20, empty query is []', async () => {
    const tag = `Zzq${unique()}`;
    for (let i = 0; i < 22; i++) await newDefinition(`${tag}-${i}`);
    const { definitionId } = await newDefinition(`Unico-${tag}`);

    const many = await service.searchDefinitions(tag);
    const one = await service.searchDefinitions(`unico-${tag.toLowerCase()}`);

    assert({
      given: '23 definitions whose ingredient contains a tag, searched by it, by one ingredient in lower case, and with an empty query',
      should: 'cap at 20, find the one case-insensitively with its ingredient, and return nothing for an empty query',
      actual: [many.length, one.map((d) => d.id), one[0]?.ingredients[0]?.name, await service.searchDefinitions('  ')],
      expected: [20, [definitionId], `Unico-${tag}`, []],
    });
  });

  test('options list the schema enums', () => {
    const { forms, routes } = service.options();

    assert({
      given: 'the form and route lists',
      should: 'carry the enum values',
      actual: [forms.includes('TABLET'), forms.includes('OTHER'), routes.includes('ORAL'), routes.length > 5],
      expected: [true, true, true, true],
    });
  });
});
