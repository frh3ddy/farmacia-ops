/**
 * Previewing the exact-match definition, relinking a product to another definition
 * in one call (PUT), and "500mg" = "500 mg" when a definition is found or created.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductMedicationLinkService } from './product-medication-link';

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
    (e: any) => [e.getStatus?.(), e.getResponse?.().code, e.getResponse?.().field, e.getResponse?.().definitionId],
  );
const def = (ingredient: string, strength = '500 mg', form: any = 'TABLET') => ({
  definition: { form, route: 'ORAL' as const, strength, ingredients: [{ name: ingredient, concentrationValue: 500, concentrationUnit: 'mg' }] },
});

describe('findOrCreateMedicationDefinition strength spacing', () => {
  test('"500mg" and "500 mg" are one definition', async () => {
    const name = `Paracetamol-${unique()}`;
    const a = await service.link((await newProduct()).id, def(name, '500 mg'));
    const b = await service.link((await newProduct()).id, def(name, '500mg'));

    assert({
      given: 'the same medicine sent once with a space and once without',
      should: 'share one definition',
      actual: a.definitionId === b.definitionId,
      expected: true,
    });
  });
});

describe('ProductMedicationLinkService.matchDefinition', () => {
  test('finds the exact definition ("500mg" = "500 mg") with how many products use it, and creates nothing', async () => {
    const name = `Metformina-${unique()}`;
    const { definitionId } = await service.link((await newProduct()).id, def(name, '500 mg'));
    await service.link((await newProduct()).id, { definitionId });

    const hit = await service.matchDefinition(def(name, '500mg').definition);

    assert({
      given: 'a definition used by two products and the same medicine typed without a space',
      should: 'return it with productCount 2',
      actual: [hit.definition?.id, hit.definition?.productCount],
      expected: [definitionId, 2],
    });
  });

  test('a different strength, or an ingredient that does not exist yet, is no match and creates nothing', async () => {
    const name = `Glibenclamida-${unique()}`;
    await service.link((await newProduct()).id, def(name, '5 mg'));
    const before = await prisma.activeIngredient.count();

    const otherStrength = await service.matchDefinition(def(name, '10 mg').definition);
    const newIngredient = await service.matchDefinition(def(`Nuevo-${unique()}`).definition);

    assert({
      given: 'another strength, and an ingredient name nobody has',
      should: 'answer null for both and add no ingredient',
      actual: [otherStrength.definition, newIngredient.definition, await prisma.activeIngredient.count()],
      expected: [null, null, before],
    });
  });
});

describe('ProductMedicationLinkService.relink', () => {
  test('moves a linked product to another definition in one call, keeping receta and controlado', async () => {
    const product = await newProduct();
    const from = await service.link(product.id, def(`A-${unique()}`));
    await prisma.product.update({ where: { id: product.id }, data: { requiresPrescription: true, isControlled: true } });
    const to = await service.link((await newProduct()).id, def(`B-${unique()}`));

    await service.relink(product.id, { definitionId: to.definitionId });
    const saved = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });

    assert({
      given: 'a linked, receta+controlado product relinked to another existing definition',
      should: 'point at the new one and keep both flags',
      actual: [saved.medicationDefinitionId === to.definitionId, saved.medicationDefinitionId === from.definitionId, saved.requiresPrescription, saved.isControlled],
      expected: [true, false, true, true],
    });
  });

  test('an unlinked product is refused', async () => {
    const other = await service.link((await newProduct()).id, def(`C-${unique()}`));
    assert({
      given: 'a product that is not a medication',
      should: 'answer 400 NOT_A_MEDICATION',
      actual: await failure(service.relink((await newProduct()).id, { definitionId: other.definitionId })),
      expected: [400, 'NOT_A_MEDICATION', undefined, undefined],
    });
  });
});

describe('review fixes', () => {
  test('the same ingredient twice is a 400, not a 500', async () => {
    const name = `Dup-${unique()}`;
    const product = await newProduct();
    assert({
      given: 'an ingredient listed twice (different case)',
      should: 'answer 400 DEFINITION_INVALID on ingredients, on link and on match',
      actual: [
        await failure(service.link(product.id, { definition: { form: 'TABLET', route: 'ORAL', strength: '1 mg', ingredients: [{ name }, { name: name.toUpperCase() }] } })),
        await failure(service.matchDefinition({ form: 'TABLET', route: 'ORAL', strength: '1 mg', ingredients: [{ name }, { name: name.toUpperCase() }] })),
      ],
      expected: [[400, 'DEFINITION_INVALID', 'ingredients', undefined], [400, 'DEFINITION_INVALID', 'ingredients', undefined]],
    });
  });

  test('a name that is not text is a 400, not a 500', async () => {
    assert({
      given: 'name: 5',
      should: 'answer 400 DEFINITION_INVALID on name',
      actual: await failure(service.link((await newProduct()).id, { definition: { ...def(`N-${unique()}`).definition, name: 5 as never } })),
      expected: [400, 'DEFINITION_INVALID', 'name', undefined],
    });
  });

  test('a repeated q gives no results, not a 500', async () => {
    assert({
      given: 'q sent twice (an array)',
      should: 'return an empty list',
      actual: await service.searchDefinitions(['a', 'b'] as never),
      expected: [],
    });
  });

  test('relink re-derives a derived presentación but keeps a manual one; an archived product is refused', async () => {
    const derived = await newProduct({ quantity: 20 });
    await service.link(derived.id, def(`P-${unique()}`));
    const manual = await newProduct({ quantity: 20, presentation: 'Mi caja' });
    await service.link(manual.id, def(`Q-${unique()}`));
    const target = await service.link((await newProduct()).id, def(`R-${unique()}`, '250 mg', 'CAPSULE'));

    await service.relink(derived.id, { definitionId: target.definitionId });
    await service.relink(manual.id, { definitionId: target.definitionId });
    const [d, m] = await Promise.all([derived.id, manual.id].map((id) => prisma.product.findUniqueOrThrow({ where: { id } })));
    const archived = await newProduct();
    await service.link(archived.id, def(`S-${unique()}`));
    await prisma.product.update({ where: { id: archived.id }, data: { isDiscontinued: true } });

    assert({
      given: 'a product with a derived presentación, one with a manual one, and an archived one',
      should: 'follow the new capsule, keep "Mi caja", and refuse the archived',
      actual: [d.presentation?.startsWith('Cápsula'), m.presentation, await failure(service.relink(archived.id, { definitionId: target.definitionId }))],
      expected: [true, 'Mi caja', [400, 'PRODUCT_ARCHIVED', undefined, undefined]],
    });
  });

  test('relink with a body that resolves to the current definition: identical is fine, a lost name or concentration edit is NO_CHANGE', async () => {
    const ingredient = `Zeta-${unique()}`;
    const product = await newProduct();
    await service.link(product.id, def(ingredient));

    const same = await service.relink(product.id, def(ingredient));
    const renamed = await failure(service.relink(product.id, { definition: { ...def(ingredient).definition, name: 'Otro nombre' } }));
    const dose = await failure(service.relink(product.id, { definition: { ...def(ingredient).definition, ingredients: [{ name: ingredient, concentrationValue: 650, concentrationUnit: 'mg' }] } }));

    assert({
      given: 'the same medicine sent again, with another name, and with another concentration',
      should: 'accept the identical one and refuse the other two with NO_CHANGE',
      actual: [!!same.definitionId, renamed, dose],
      expected: [true, [400, 'NO_CHANGE', undefined, undefined], [400, 'NO_CHANGE', undefined, undefined]],
    });
  });
});
