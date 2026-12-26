/**
 * A PIN two people in one store share, against a real Postgres engine (see
 * testing/pglite.ts). The PIN alone picks the person, so it must pick only one.
 */
import { createHash } from 'crypto';
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

let serial = 0;
/** A store with one activated device. */
async function store() {
  const id = `s${++serial}`;
  await prisma.location.create({ data: { id, squareId: `SQ-${id}`, name: id } });
  await prisma.device.create({
    data: { locationId: id, name: 'caja', activatedBy: 'x', deviceToken: createHash('sha256').update(`dt_${id}`).digest('hex') },
  });
  return { id, token: `dt_${id}` };
}

async function person(auth: AuthService, locationId: string, pin: string, role: 'OWNER' | 'CASHIER' = 'CASHIER') {
  const id = `p${++serial}`;
  await prisma.employee.create({
    data: { id, name: id, email: `${id}@x.mx`, pin: auth.hashPIN(pin, id), pinSalt: id, assignments: { create: { locationId, role } } },
  });
  return id;
}

const signIn = (auth: AuthService, deviceToken: string, pin: string) =>
  auth.loginWithPIN({ pin, deviceToken }).then(
    (r: any) => r.employee.id,
    (e: any) => [e.getStatus(), e.getResponse().code],
  );

describe('AuthService.loginWithPIN with a shared PIN (Postgres)', () => {
  test('two people in one store', async () => {
    const auth = new AuthService(prisma);
    const { id, token } = await store();
    const owner = await person(auth, id, '1234', 'OWNER');
    const cashier = await person(auth, id, '1234');

    const attempts: unknown[] = [];
    for (let i = 0; i <= AuthService.MAX_FAILED_LOGINS; i++) attempts.push(await signIn(auth, token, '1234'));

    assert({
      given: 'a PIN two people of the store have, tried more times than the lockout allows',
      should: 'refuse it every time without locking the device',
      actual: attempts,
      expected: attempts.map(() => [409, 'PIN_SHARED']),
    });
    assert({
      given: 'a refused shared PIN',
      should: 'open no session',
      actual: await prisma.employeeSession.count({ where: { employeeId: { in: [owner, cashier] } } }),
      expected: 0,
    });
  });

  test('the same PIN in different stores', async () => {
    const auth = new AuthService(prisma);
    const [a, b] = [await store(), await store()];
    const inA = await person(auth, a.id, '5678');
    const inB = await person(auth, b.id, '5678');

    assert({
      given: 'one person with the PIN in each of two stores',
      should: 'sign each in at their own',
      actual: [await signIn(auth, a.token, '5678'), await signIn(auth, b.token, '5678')],
      expected: [inA, inB],
    });
  });

  test('one of the two is locked out', async () => {
    const auth = new AuthService(prisma);
    const { id, token } = await store();
    const locked = await person(auth, id, '4321', 'OWNER');
    await person(auth, id, '4321');
    await prisma.employee.update({ where: { id: locked }, data: { pinLockedUntil: new Date(Date.now() + 60_000) } });

    assert({
      given: 'a shared PIN whose other holder is locked out',
      should: 'still refuse it as shared',
      actual: await signIn(auth, token, '4321'),
      expected: [409, 'PIN_SHARED'],
    });
  });
});
