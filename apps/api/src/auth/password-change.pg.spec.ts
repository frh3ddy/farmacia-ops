/**
 * Changing your own password (POST /auth/password/change) against a real
 * Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { EmployeeService } from './employee.service';
import { AuthController } from './auth.controller';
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
/** An employee with a password (unless null) and two open sessions. */
async function employee(password: string | null = 'old-password') {
  const id = `e${++serial}`;
  await prisma.employee.create({ data: { id, name: 'Ana', email: `${id}@x.mx`, passwordHash: password && hashPassword(password) } });
  for (const s of ['mine', 'other']) {
    await prisma.employeeSession.create({
      data: { id: `${id}-${s}`, employeeId: id, deviceToken: 'd', sessionToken: `${id}-${s}`, locationId: centro, expiresAt: new Date(Date.now() + 3_600_000) },
    });
  }
  return id;
}

const change = (auth: AuthService, id: string, currentPassword: unknown, newPassword: unknown) =>
  auth.changePassword({ employeeId: id, sessionId: `${id}-mine`, currentPassword, newPassword } as any).then(
    () => 'ok',
    (e: any) => [e.getStatus(), e.getResponse().code],
  );
const passwordIs = async (id: string, password: string) =>
  verifyPassword(password, (await prisma.employee.findUniqueOrThrow({ where: { id } })).passwordHash!).valid;
const sessions = async (id: string) => (await prisma.employeeSession.findMany({ where: { employeeId: id } })).map((s) => s.id);

describe('AuthService.changePassword (Postgres)', () => {
  test('with the right current password', async () => {
    const auth = new AuthService(prisma);
    const id = await employee();

    const actual = [await change(auth, id, 'old-password', 'new-password'), await passwordIs(id, 'new-password'), await sessions(id)];

    assert({
      given: 'the right current password and a new one',
      should: "save it, keep this session and end the person's others",
      actual,
      expected: ['ok', true, [`${id}-mine`]],
    });

    const log = await prisma.auditLog.findFirst({ where: { employeeId: id } });
    assert({
      given: 'a changed password',
      should: 'log it without the password',
      actual: [log?.action, JSON.stringify(log).includes('new-password')],
      expected: ['SET_PASSWORD', false],
    });
  });

  test('refusals', async () => {
    const auth = new AuthService(prisma);
    const id = await employee();
    const none = await employee(null);

    assert({
      given: 'a wrong current password, a short one, the same one, no password on the account and a non-text one',
      should: 'refuse each with a 400 and its code',
      actual: [
        await change(auth, id, 'wrong', 'new-password'),
        await change(auth, id, 'old-password', 'short'),
        await change(auth, id, 'old-password', 'old-password'),
        await change(auth, none, 'x', 'new-password'),
        await change(auth, id, 'old-password', 12345678),
      ],
      expected: [
        [400, 'CURRENT_PASSWORD_INVALID'],
        [400, 'PASSWORD_TOO_SHORT'],
        [400, 'PASSWORD_UNCHANGED'],
        [400, 'PASSWORD_NOT_SET'],
        [400, 'PASSWORD_TOO_SHORT'],
      ],
    });
    assert({
      given: 'only refused changes',
      should: 'keep the password and both sessions',
      actual: [await passwordIs(id, 'old-password'), (await sessions(id)).length],
      expected: [true, 2],
    });
  });

  test('repeated wrong current passwords', async () => {
    const auth = new AuthService(prisma);
    const id = await employee();
    for (let i = 0; i < AuthService.MAX_FAILED_LOGINS; i++) await change(auth, id, 'wrong', 'new-password');

    assert({
      given: 'five wrong current passwords, then the right one',
      should: 'lock the change for a while',
      actual: await change(auth, id, 'old-password', 'new-password'),
      expected: [429, 'TOO_MANY_ATTEMPTS'],
    });
  });
});

describe('AuthController.changePassword', () => {
  test("whose password it changes", async () => {
    const auth = { changePassword: vi.fn().mockResolvedValue(undefined) };
    const controller = new AuthController(auth as any, undefined as any, undefined as any);
    await controller.changePassword(
      { currentPassword: 'a', newPassword: 'b', employeeId: 'someone-else' } as any,
      { employee: { id: 'me' }, session: { id: 's1' } } as any,
    );

    assert({
      given: "a body naming another employee",
      should: "change the session's own",
      actual: auth.changePassword.mock.calls[0][0],
      expected: { employeeId: 'me', sessionId: 's1', currentPassword: 'a', newPassword: 'b' },
    });
  });
});

describe("POST /employees/:id/password on the caller's own account", () => {
  test('an owner with an open session', async () => {
    const id = await employee();
    const { EmployeeController } = await import('./employee.controller');
    const controller = new EmployeeController(new EmployeeService(prisma, new AuthService(prisma)) as any, undefined as any);

    const actual = await controller.setPassword(id, { password: 'taken-over' }, { employee: { id } } as any).then(
      () => 'ok',
      (e: any) => [e.getStatus(), e.getResponse().code],
    );

    assert({
      given: 'their own id',
      should: 'refuse, so the current password is always needed for it',
      actual: [actual, await passwordIs(id, 'old-password')],
      expected: [[400, 'CANNOT_SET_OWN_PASSWORD'], true],
    });
  });
});
