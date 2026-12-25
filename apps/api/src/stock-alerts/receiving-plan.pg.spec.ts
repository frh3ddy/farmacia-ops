/** "Quién recibe a los proveedores": one choice for the whole business, saved in one go (see testing/pglite.ts). */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { receivingPlan, setReceivingPlan, stockAlertSettingsOf, updateStockAlertSettings } from './stock-alert-settings';
import { ReceivingPlanController } from './stock-alert-settings.controller';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

/** Three open stores and a closed one that still buys through the second. */
async function stores() {
  await prisma.location.updateMany({ data: { isActive: false } });
  await prisma.stockAlertSettings.deleteMany();
  const make = async (name: string, isActive = true) => (await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name, isActive } })).id;
  const [a, b, c, closed] = [await make('A'), await make('B'), await make('C'), await make('Cerrada', false)];
  await prisma.stockAlertSettings.create({ data: { locationId: a, coverDays: 21 } });
  await prisma.stockAlertSettings.create({ data: { locationId: c, receivingLocationId: b } });
  await prisma.stockAlertSettings.create({ data: { locationId: closed, receivingLocationId: b } });
  return { a, b, c, closed };
}

const through = async (ids: string[]) =>
  Promise.all(ids.map(async (locationId) => (await prisma.stockAlertSettings.findUnique({ where: { locationId } }))?.receivingLocationId ?? null));
const refusal = (p: Promise<unknown>) => p.then(() => 'done', (e: any) => [e.status, e.getResponse().code]);

describe('setReceivingPlan', () => {
  test('one store receives for all', async () => {
    const s = await stores();
    // B buys through C today, the reverse of the plan: no store-by-store order would allow it in one step.
    const plan = await setReceivingPlan(prisma, s.a, 'owner-1');
    const reviewed = await Promise.all([s.a, s.b, s.c].map(async (id) => (await stockAlertSettingsOf(prisma, id)).receivingReviewed != null));

    assert({
      given: 'a new receiving store, with others pointing elsewhere and a closed one still pointing',
      should: 'point every other open store at it, clear the closed one, mark it reviewed and keep other settings',
      actual: [plan, await through([s.a, s.b, s.c, s.closed]), reviewed, (await stockAlertSettingsOf(prisma, s.a)).coverDays],
      expected: [
        { stores: [{ locationId: s.a, name: 'A', receivingLocationId: null }, { locationId: s.b, name: 'B', receivingLocationId: s.a }, { locationId: s.c, name: 'C', receivingLocationId: s.a }] },
        [null, s.a, s.a, null],
        [true, true, true],
        21,
      ],
    });
  });

  test('each store buys for itself, and again with nothing to change', async () => {
    const s = await stores();
    await setReceivingPlan(prisma, null, 'owner-1');
    const first = (await stockAlertSettingsOf(prisma, s.a)).receivingReviewed!.at;
    await setReceivingPlan(prisma, null, 'owner-1');

    assert({
      given: 'no receiving store, sent twice',
      should: 'clear every link and mark the choice reviewed each time',
      actual: [await through([s.a, s.b, s.c, s.closed]), (await stockAlertSettingsOf(prisma, s.a)).receivingReviewed!.at >= first],
      expected: [[null, null, null, null], true],
    });
  });

  test('a store that cannot receive', async () => {
    const s = await stores();

    assert({
      given: 'a closed store, an unknown one, and nothing sent',
      should: 'refuse and change nothing',
      actual: [
        await refusal(setReceivingPlan(prisma, s.closed)),
        await refusal(setReceivingPlan(prisma, 'nope')),
        await refusal(setReceivingPlan(prisma, undefined)),
        await through([s.c, s.closed]),
        (await stockAlertSettingsOf(prisma, s.a)).receivingReviewed,
      ],
      expected: [[400, 'INVALID_RECEIVING_STORE'], [400, 'INVALID_RECEIVING_STORE'], [400, 'INVALID_RECEIVING_STORE'], [s.b, s.b], null],
    });
  });

  test('a failure part way', async () => {
    const s = await stores();
    await prisma.$executeRawUnsafe(`CREATE FUNCTION fail_c() RETURNS trigger AS $$ BEGIN IF NEW."locationId" = '${s.c}' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER fail_c BEFORE INSERT OR UPDATE ON "StockAlertSettings" FOR EACH ROW EXECUTE FUNCTION fail_c()`);
    const failed = await setReceivingPlan(prisma, s.a).then(() => false, () => true);
    await prisma.$executeRawUnsafe(`DROP TRIGGER fail_c ON "StockAlertSettings"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION fail_c()`);

    assert({
      given: 'the save failing at one store',
      should: 'change none of them',
      actual: [failed, await through([s.b, s.c, s.closed]), (await stockAlertSettingsOf(prisma, s.a)).receivingReviewed],
      expected: [true, [null, s.b, s.b], null],
    });
  });

  test('the one-store PATCH', async () => {
    const s = await stores();
    const code = await updateStockAlertSettings(prisma, s.a, { receivingLocationId: null } as never).then(() => 'done', (e) => e.getResponse().code);

    assert({
      given: 'the old per-store way to set who receives',
      should: 'refuse it and leave the plan as it was',
      actual: [code, (await receivingPlan(prisma)).stores.map((x) => x.receivingLocationId)],
      expected: ['RECEIVING_STORE_NOT_HERE', [null, null, s.b]],
    });
  });
});

describe('ReceivingPlanController', () => {
  test('who may read and change the plan', () => {
    assert({
      given: 'the two routes',
      should: 'be OWNER only',
      actual: (['get', 'put'] as const).map((h) => Reflect.getMetadata('roles', ReceivingPlanController.prototype[h])),
      expected: [['OWNER'], ['OWNER']],
    });
  });
});
