/**
 * Recovery codes (one-time codes to set a new password without email) against a
 * real Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { RecoveryCodeService } from './recovery-codes';
import { AuthService } from './auth.service';
import { EmployeeService } from './employee.service';
import { hashPassword, verifyPassword } from './password';

let prisma: PrismaService;
let stop: () => Promise<void>;
let centro: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  ({ id: centro } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
}, 120_000);

afterAll(() => stop?.());

let serial = 0;
async function employee(data: { isActive?: boolean; password?: string | null } = {}) {
  const id = `e${++serial}`;
  const { password = 'old-password', isActive = true } = data;
  await prisma.employee.create({ data: { id, name: 'Ana', email: `${id}@x.mx`, isActive, passwordHash: password && hashPassword(password) } });
  await prisma.employeeSession.create({
    data: { employeeId: id, deviceToken: 'd', sessionToken: `s-${id}`, locationId: centro, expiresAt: new Date(Date.now() + 3_600_000) },
  });
  return { id, email: `${id}@x.mx` };
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => [e.getStatus(), e.getResponse().code]);
const row = (id: string) => prisma.employee.findUniqueOrThrow({ where: { id } });
const passwordIs = async (id: string, password: string) => verifyPassword(password, (await row(id)).passwordHash!).valid;
const BAD = [400, 'RECOVERY_CODE_INVALID'];

describe('RecoveryCodeService.generate (Postgres)', () => {
  test('with the current password', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id } = await employee();

    const codes = await service.generate(id, 'old-password');
    const stored = (await row(id)).recoveryCodeHashes;

    assert({
      given: 'the current password',
      should: 'return ten different codes and store only hashes of them',
      actual: [new Set(codes).size, codes.every((c) => /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/.test(c)), stored.length, stored.some((h) => codes.includes(h))],
      expected: [10, true, 10, false],
    });
    assert({ given: 'codes just made', should: 'count ten left', actual: await service.remaining(id), expected: 10 });
  });

  test('without it', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id } = await employee();
    const none = await employee({ password: null });

    assert({
      given: 'a wrong password, a missing one and an account with none',
      should: 'make no codes, so an open session alone cannot mint a way in',
      actual: [await code(service.generate(id, 'wrong')), await code(service.generate(id, undefined)), await code(service.generate(none.id, 'x')), (await row(id)).recoveryCodeHashes.length],
      expected: [[400, 'CURRENT_PASSWORD_INVALID'], [400, 'CURRENT_PASSWORD_INVALID'], [400, 'PASSWORD_NOT_SET'], 0],
    });
  });
});

describe('RecoveryCodeService.recover (Postgres)', () => {
  test('a good code, typed loosely', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id, email } = await employee();
    const [first, second] = await service.generate(id, 'old-password');

    await service.recover(` ${email.toUpperCase()} `, first.toLowerCase().replace(/-/g, ' '), 'new-password', '1.1.1.1');

    assert({
      given: 'a code in lower case with spaces',
      should: 'save the new password, end every session and use up that code only',
      actual: [await passwordIs(id, 'new-password'), await prisma.employeeSession.count({ where: { employeeId: id } }), await service.remaining(id)],
      expected: [true, 0, 9],
    });
    assert({
      given: 'the used code again, then an unused one',
      should: 'refuse the used one only',
      actual: [await code(service.recover(email, first, 'third-password', '1.1.1.1')), await code(service.recover(email, second, 'third-password', '1.1.1.1'))],
      expected: [BAD, 'ok'],
    });
  });

  test('everything else', async () => {
    const service = new RecoveryCodeService(prisma);
    const mine = await employee();
    const other = await employee();
    const gone = await employee();
    const [mineCode] = await service.generate(mine.id, 'old-password');
    const [goneCode] = await service.generate(gone.id, 'old-password');
    await service.generate(mine.id, 'old-password');
    const [otherCode] = await service.generate(other.id, 'old-password');
    await prisma.employee.update({ where: { id: gone.id }, data: { isActive: false } });

    assert({
      given: "a replaced code, someone else's, an inactive account, an unknown address and no code",
      should: 'answer the same refusal to all',
      actual: [
        await code(service.recover(mine.email, mineCode, 'new-password', '2.1')),
        await code(service.recover(mine.email, otherCode, 'new-password', '2.2')),
        await code(service.recover(gone.email, goneCode, 'new-password', '2.3')),
        await code(service.recover('nobody@x.mx', otherCode, 'new-password', '2.4')),
        await code(service.recover(mine.email, undefined, 'new-password', '2.5')),
      ],
      expected: Array(5).fill(BAD),
    });
  });

  test('a short new password', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id, email } = await employee();
    const [one] = await service.generate(id, 'old-password');

    assert({
      given: 'a new password under 8 characters',
      should: 'refuse it without using the code up',
      actual: [await code(service.recover(email, one, 'short', '3.1')), await service.remaining(id)],
      expected: [[400, 'PASSWORD_TOO_SHORT'], 10],
    });
  });

  test('guessing', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id, email } = await employee();
    const [good] = await service.generate(id, 'old-password');

    // All at once: each must be counted before the database is read.
    const wrong = await Promise.all([...Array(25)].map(() => code(service.recover(email, 'AAAA-AAAA-AAAA-AAAA', 'new-password', '4.4'))));

    assert({
      given: "25 wrong codes sent together from one address, then the owner's right one from another",
      should: 'check twenty from that address and still let the owner in',
      actual: [wrong.filter((r: any) => r[0] === 400).length, await code(service.recover(email, good, 'new-password', '4.9'))],
      expected: [20, 'ok'],
    });
  });
});

describe('RecoveryCodeService review findings (Postgres)', () => {
  test('an owner sets a new password on the account', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id, email } = await employee();
    const [old] = await service.generate(id, 'old-password');

    await new EmployeeService(prisma, new AuthService(prisma)).setPassword(id, 'set-by-owner');

    assert({
      given: 'codes made before an owner replaced the password',
      should: 'stop working',
      actual: [await service.remaining(id), await code(service.recover(email, old, 'taken-back', '5.1'))],
      expected: [0, BAD],
    });
  });

  test('a code copied by hand with O and I for 0 and 1', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id, email } = await employee();
    let typed = '';
    let codes: string[] = [];
    while (!typed) {
      codes = await service.generate(id, 'old-password').catch(() => codes);
      const found = codes.find((c) => c.includes('0') || c.includes('1'));
      if (found) typed = found.replace(/0/g, 'O').replace(/1/g, 'l');
    }

    assert({
      given: 'the look-alike letters',
      should: 'accept the code',
      actual: await code(service.recover(email, typed, 'new-password', '6.1')),
      expected: 'ok',
    });
  });

  test('guessing the password to make codes', async () => {
    const service = new RecoveryCodeService(prisma);
    const { id } = await employee();
    const results = await Promise.all([...Array(7)].map(() => code(service.generate(id, 'wrong'))));

    assert({
      given: 'seven wrong passwords',
      should: 'check five',
      actual: results.filter((r: any) => r[0] === 400).length,
      expected: 5,
    });
  });

});
