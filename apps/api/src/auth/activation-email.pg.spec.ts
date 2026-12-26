/** Device activation finds the account however the email's capitals are typed (real Postgres). */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { hashPassword } from './password';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  const location = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } });
  for (const [id, email, password] of [
    ['ana', 'Ana@x.mx', 'ana-password'],
    ['other', 'bobxx@x.mx', 'other-password'],
  ]) {
    await prisma.employee.create({
      data: { id, name: id, email, passwordHash: hashPassword(password), assignments: { create: { locationId: location.id, role: 'OWNER' } } },
    });
  }
}, 120_000);

afterAll(() => stop?.());

const activate = (email: string, password: string) =>
  new AuthService(prisma).activateDevice({ email, password, deviceName: 'caja' }).then(
    () => 'ok',
    (e: any) => e.getStatus(),
  );

describe('AuthService.activateDevice email (Postgres)', () => {
  test('capitals', async () => {
    assert({
      given: 'an email typed with different capitals',
      should: 'activate',
      actual: [await activate('ana@x.mx', 'ana-password'), await activate(' ANA@X.MX ', 'ana-password')],
      expected: ['ok', 'ok'],
    });
  });

  test('pattern characters', async () => {
    assert({
      given: '"_" and "%" typed where they would match another account',
      should: 'refuse',
      actual: [await activate('bob__@x.mx', 'other-password'), await activate('%', 'other-password')],
      expected: [401, 401],
    });
  });
});
