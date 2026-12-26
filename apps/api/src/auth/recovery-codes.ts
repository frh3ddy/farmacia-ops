import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Injectable, Ip, Post, Req, UseGuards } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuthGuard, GuardedRequest } from './guards/auth.guard';
import { hashPassword, verifyPassword } from './password';

const COUNT = 10;
const WINDOW = 15 * 60 * 1000;
// 32 characters (no I, L, O, U), so a random byte maps onto them without bias. 16 of them are 80 bits.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const newCode = () => Array.from(randomBytes(16), (b) => ALPHABET[b % 32]).join('').replace(/(.{4})(?=.)/g, '$1-');
// A fast hash is enough: the codes are 80 random bits, not chosen by a person.
// O, I and L aren't in the alphabet, so a hand-copied one can only mean 0 or 1.
const codeHash = (code: string) =>
  createHash('sha256').update(code.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '')).digest('hex');

const refuse = (code: string, message: string, status = HttpStatus.BAD_REQUEST): never => {
  throw new HttpException({ success: false, message, code }, status);
};
const badCode = () => refuse('RECOVERY_CODE_INVALID', 'El correo o el código no son correctos');

/** One-time codes, made while signed in and kept on paper, to set a new password without email. */
@Injectable()
export class RecoveryCodeService {
  // ponytail: in memory, per process, like the other lockouts.
  private readonly attempts = new Map<string, { count: number; since: number }>();

  constructor(private readonly prisma: PrismaService) {}

  /** Counts the attempt before anything is read, so many sent at once cannot all pass. */
  private attempt(key: string, max: number) {
    if (this.attempts.size > 1000) for (const [k, e] of this.attempts) if (Date.now() - e.since >= WINDOW) this.attempts.delete(k);
    const old = this.attempts.get(key);
    const entry = old && Date.now() - old.since < WINDOW ? old : { count: 0, since: Date.now() };
    this.attempts.set(key, { ...entry, count: entry.count + 1 });
    if (entry.count >= max) refuse('TOO_MANY_ATTEMPTS', 'Demasiados intentos. Intenta de nuevo en 15 minutos.', HttpStatus.TOO_MANY_REQUESTS);
  }

  async remaining(employeeId: string): Promise<number> {
    return (await this.prisma.employee.findUniqueOrThrow({ where: { id: employeeId } })).recoveryCodeHashes.length;
  }

  /** Replaces the person's codes. Returned once; only their hashes are kept. */
  async generate(employeeId: string, currentPassword: unknown): Promise<string[]> {
    this.attempt(`generate:${employeeId}`, 5);
    const employee = await this.prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
    if (!employee.passwordHash) refuse('PASSWORD_NOT_SET', 'Tu cuenta no tiene contraseña');
    if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, employee.passwordHash!).valid) {
      refuse('CURRENT_PASSWORD_INVALID', 'La contraseña actual no es correcta');
    }
    const codes = Array.from({ length: COUNT }, newCode);
    await this.prisma.employee.update({ where: { id: employeeId }, data: { recoveryCodeHashes: codes.map(codeHash) } });
    await this.log(employeeId, 'GENERATE_RECOVERY_CODES');
    return codes;
  }

  /** Uses a code once, ends the person's sessions (activated devices stay) and does not sign them in. */
  async recover(email: unknown, code: unknown, newPassword: unknown, ip: string): Promise<void> {
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      refuse('PASSWORD_TOO_SHORT', 'La contraseña debe tener al menos 8 caracteres');
    }
    if (typeof email !== 'string' || typeof code !== 'string') badCode();
    const address = (email as string).trim().toLowerCase();
    // Per address only: a per-account limit let a stranger lock the owner out, and 80 random bits need none.
    this.attempt(`ip:${ip}`, 20);

    const hash = codeHash(code as string);
    // Matched on the code first: it is unique, so no pattern or casing rules on the address matter.
    const employee = await this.prisma.employee.findFirst({ where: { recoveryCodeHashes: { has: hash }, isActive: true } });
    if (!employee || employee.email?.toLowerCase() !== address) return badCode();

    // Checked and removed in one statement, so a code cannot be used twice.
    const used = await this.prisma.$executeRaw`
      UPDATE "Employee" SET "passwordHash" = ${hashPassword(newPassword as string)},
        "recoveryCodeHashes" = array_remove("recoveryCodeHashes", ${hash})
      WHERE "id" = ${employee.id} AND ${hash} = ANY("recoveryCodeHashes") AND "isActive"`;
    if (used !== 1) badCode();
    await this.prisma.employeeSession.deleteMany({ where: { employeeId: employee.id } });
    await this.log(employee.id, 'RECOVER_PASSWORD');
  }

  private log(employeeId: string, action: string) {
    return this.prisma.auditLog.create({ data: { employeeId, action, entityType: 'Employee', entityId: employeeId } });
  }
}

@Controller('auth')
export class RecoveryCodeController {
  constructor(private readonly recovery: RecoveryCodeService) {}

  @Get('recovery-codes')
  @UseGuards(AuthGuard)
  async remaining(@Req() req: GuardedRequest) {
    return { success: true, remaining: await this.recovery.remaining(req.employee.id) };
  }

  /** The current password is asked again, so an open session alone cannot make codes. */
  @Post('recovery-codes')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async generate(@Body() body: { currentPassword?: string }, @Req() req: GuardedRequest) {
    return { success: true, codes: await this.recovery.generate(req.employee.id, body?.currentPassword) };
  }

  /** Public by design: the caller has no session. */
  @Post('password/recover')
  @HttpCode(200)
  async recover(@Body() body: { email?: string; code?: string; newPassword?: string }, @Ip() ip: string) {
    await this.recovery.recover(body?.email, body?.code, body?.newPassword, ip);
    return { success: true, message: 'Contraseña actualizada. Si la activación estaba bloqueada por intentos fallidos, espera 15 minutos.' };
  }
}
