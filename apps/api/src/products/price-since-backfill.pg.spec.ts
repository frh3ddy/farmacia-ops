/** The one-time fill of past price dates (see price-since-backfill.ts). */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { backfillPriceSince, parsePriceSinceCsv, undoPriceSince, type PriceSinceRow } from './price-since-backfill';

let prisma: PrismaService;
let stop: () => Promise<void>;
let lolita: string;
let oriente: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  ({ id: lolita } = await prisma.location.create({ data: { squareId: 'SQ-L', name: 'Farmacia Lolita' } }));
  ({ id: oriente } = await prisma.location.create({ data: { squareId: 'SQ-O', name: 'Oriente' } }));
}, 120_000);

afterAll(() => stop?.());

async function link(variationId: string, o: { cents?: number; locationId?: string; at?: Date } = {}) {
  const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
  return (await prisma.catalogMapping.create({
    data: { productId, squareVariationId: variationId, locationId: o.locationId ?? null, priceCents: o.cents ?? 700, currency: 'MXN', priceChangedAt: o.at ?? null },
  })).id;
}
const row = (variationId: string, o: Partial<PriceSinceRow> = {}): PriceSinceRow => ({ variationId, cents: 700, since: '2026-01-15', stores: ['Lolita', 'Oriente'], storesDiffer: false, ...o });
const read = async (id: string) => {
  const m = await prisma.catalogMapping.findUniqueOrThrow({ where: { id } });
  return [m.priceChangedAt?.toISOString() ?? null, Number(m.priceCents)];
};
const AT = '2026-01-15T12:00:00.000Z';
const NEWER = new Date('2026-12-01T00:00:00Z');

describe('backfillPriceSince', () => {
  test('dry run, apply and undo', async () => {
    const plain = await link('V-PLAIN');
    const changed = await link('V-CHANGED', { cents: 800 });
    const dated = await link('V-DATED', { at: NEWER });
    const excluded = await link('U3PXM5V2XLZRGZLEN3NMOWJU');
    const rows = ['V-PLAIN', 'V-CHANGED', 'V-DATED', 'V-GONE', 'U3PXM5V2XLZRGZLEN3NMOWJU'].map((v) => row(v));

    const dry = await backfillPriceSince(prisma, rows);
    assert({
      given: 'a dry run over a fitting link, a changed price, a dated one, a missing one and an excluded one',
      should: 'count each and write nothing',
      actual: [dry.counts, dry.written, await read(plain)],
      expected: [{ wouldWrite: 1, priceDiffers: 1, alreadyDated: 1, notFound: 1, storesDiffer: 0, excluded: 1 }, [], [null, 700]],
    });

    const done = await backfillPriceSince(prisma, rows, { apply: true });
    assert({
      given: 'the same run applied',
      should: 'date only the fitting link, leaving prices alone',
      actual: [done.written, await read(plain), await read(changed), await read(dated), await read(excluded)],
      expected: [[{ id: plain, at: AT }], [AT, 700], [null, 800], [NEWER.toISOString(), 700], [null, 700]],
    });

    assert({
      given: 'the saved list undone',
      should: 'leave the written link unknown again',
      actual: [await undoPriceSince(prisma, done.written), await read(plain), await read(dated)],
      expected: [1, [null, 700], [NEWER.toISOString(), 700]],
    });
  });

  test('undo after a newer price change', async () => {
    const id = await link('V-LATER');
    const { written } = await backfillPriceSince(prisma, [row('V-LATER')], { apply: true });
    await prisma.catalogMapping.update({ where: { id }, data: { priceCents: 900 } });
    assert({ given: 'a price changed after the fill', should: 'keep that change\'s date', actual: [await undoPriceSince(prisma, written), (await read(id))[0] !== null], expected: [0, true] });
  });

  test('stores with different prices', async () => {
    const shared = await link('V-SHARED');
    const own = await link('V-OWN', { locationId: oriente });
    const other = await link('V-OWN', { locationId: lolita, cents: 900 });
    const rows = [row('V-SHARED', { stores: ['Oriente'], storesDiffer: true }), row('V-OWN', { stores: ['Oriente'], storesDiffer: true })];
    const { counts } = await backfillPriceSince(prisma, rows, { apply: true });
    assert({
      given: 'a row for one of two differing stores, with a shared link and with the store\'s own',
      should: 'write only the store\'s own link',
      actual: [counts.storesDiffer, await read(shared), await read(own), await read(other)],
      expected: [1, [null, 700], [AT, 700], [null, 900]],
    });
  });

  test('the list saved before writing', async () => {
    const id = await link('V-PLAN');
    let seen: unknown;
    const failed = await backfillPriceSince(prisma, [row('V-PLAN')], { apply: true, beforeWrite: (plan) => { seen = plan; throw new Error('disk full'); } })
      .then(() => false, () => true);
    assert({ given: 'an undo list that cannot be saved', should: 'have been handed the plan, and write nothing', actual: [failed, seen, await read(id)], expected: [true, [{ id, at: AT }], [null, 700]] });
  });

  const HEADER = 'name,current price (Square),same price since,a,b,c,d,store,old,flags,square variation id';
  const csv = (since: string, header = HEADER) => `\uFEFF${header}\r\n"Uno, ""dos""",7.00,${since},,,3,2026-02-01,Lolita+Oriente,yes,,V1\r\n`;
  const refused = (text: string) => { try { parsePriceSinceCsv(text); return false; } catch { return true; } };

  test('the list file', () => {
    assert({ given: 'a CSV with a BOM and a quoted name holding commas and quotes', should: 'read the columns it needs', actual: parsePriceSinceCsv(csv('2026-01-15')), expected: [row('V1')] });
    assert({
      given: "the first list's header, a month without a day, a day that doesn't exist and one in the future",
      should: 'refuse each',
      actual: [refused(csv('2026-01-15', HEADER.replace('same price since', 'same price since (month)'))), refused(csv('2020-08')), refused(csv('2026-02-30')), refused(csv('2099-01-01'))],
      expected: [true, true, true, true],
    });
  });
});
