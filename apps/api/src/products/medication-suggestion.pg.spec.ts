/**
 * "Detectado del nombre": the cutover's name parser (and its curated medicine-by-variation
 * data) exposed as a read-only suggestion for a typed name and for a product with no definition.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { MedicationSuggestionService } from './medication-suggestion';
import { ProductMedicationLinkService } from './product-medication-link';
import curated from '../inventory-migration/medicine-by-variation.json';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: MedicationSuggestionService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new MedicationSuggestionService(prisma);
}, 120_000);
afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const failure = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().code ?? e.getResponse?.().message],
  );

describe('MedicationSuggestionService.fromName', () => {
  test('a clear medicine name gives ingredients, form, route as enum values and a confidence', () => {
    const { suggestion } = service.fromName('Ibuprofeno 400 mg 10 cap');

    assert({
      given: 'a typed name with ingredient, strength, count and form',
      should: 'return the ingredient with its concentration, TABLET and ORAL, not LOW',
      actual: [suggestion?.ingredients[0]?.name.toLowerCase(), suggestion?.ingredients[0]?.concentrationValue, suggestion?.form, suggestion?.route, suggestion?.confidence !== 'LOW'],
      expected: ['ibuprofeno', 400, 'CAPSULE', 'ORAL', true],
    });
  });

  test('a name that is not a medicine, an empty name, and a non-string give no suggestion', () => {
    assert({
      given: 'candy, blank and a number',
      should: 'answer null each time',
      actual: [service.fromName('Skwinkles 24g').suggestion, service.fromName('   ').suggestion, service.fromName(5 as never).suggestion],
      expected: [null, null, null],
    });
  });
});

describe('MedicationSuggestionService.forProduct', () => {
  test('a product mapped to a curated variation gets the curated data, source CURATED', async () => {
    const [variationId, entry] = Object.entries(curated as Record<string, any>).find(([, e]) => e.esMedicamento && e.principios_activos?.length)!;
    const product = await prisma.product.create({ data: { name: `Producto-${unique()}` } });
    await prisma.catalogMapping.create({ data: { squareVariationId: variationId, productId: product.id } });

    const { suggestion } = await service.forProduct(product.id);

    assert({
      given: 'a product whose Square variation is in medicine-by-variation.json under another name',
      should: 'return its curated ingredients with source CURATED and HIGH confidence',
      actual: [suggestion?.source, suggestion?.confidence, suggestion?.ingredients.length, suggestion?.ingredients[0].name],
      expected: ['CURATED', 'HIGH', entry.principios_activos.length, entry.principios_activos[0].nombre],
    });
  });

  test('a product with no mapping is parsed from its current name', async () => {
    const product = await prisma.product.create({ data: { name: 'Ibuprofeno 400 mg 10 cap prueba' } });
    const { suggestion } = await service.forProduct(product.id);

    assert({
      given: 'an unmapped product named like a medicine',
      should: 'suggest from the name, source NAME',
      actual: [suggestion?.source, suggestion?.form],
      expected: ['NAME', 'CAPSULE'],
    });
  });

  test('a linked product, an unknown product and a plain product', async () => {
    const linked = await prisma.product.create({ data: { name: `Producto-${unique()}` } });
    await new ProductMedicationLinkService(prisma).link(linked.id, { definition: { form: 'TABLET', route: 'ORAL', strength: '1 mg', ingredients: [{ name: `Ing-${unique()}` }] } });
    const plain = await prisma.product.create({ data: { name: 'Skwinkles 24g' } });

    assert({
      given: 'a product already linked, a missing one, and a candy',
      should: 'answer 400 ALREADY_A_MEDICATION, 404, and a null suggestion',
      actual: [await failure(service.forProduct(linked.id)), await failure(service.forProduct('00000000-0000-0000-0000-000000000000')), (await service.forProduct(plain.id)).suggestion],
      expected: [[400, 'ALREADY_A_MEDICATION'], [404, 'Producto no encontrado'], null],
    });
  });
});
