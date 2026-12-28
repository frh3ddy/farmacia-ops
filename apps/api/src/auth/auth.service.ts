import { Injectable, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EmployeeRole } from '@prisma/client';
import * as crypto from 'crypto';
import { hashPassword, verifyPassword } from './password';
import { AuthErrorCode } from './auth-error-code';

// ============================================================================
// Types
// ============================================================================

interface DeviceActivationInput {
  email: string;
  password: string;
  deviceName: string;
  locationId?: string;  // Optional - auto-selects first OWNER/MANAGER location
  deviceType?: 'FIXED' | 'MOBILE' | 'WEB';
}

interface PINLoginInput {
  pin: string;
  deviceToken: string;
}

/** What validateSession returns: the session, its employee and their location access. */
type ValidatedSession = Awaited<ReturnType<AuthService['validateSession']>>;

type SwitchLocationInput = Pick<ValidatedSession, 'session' | 'employee' | 'currentLocation'> & {
  locationId: string;
};

interface LocationAccess {
  locationId: string;
  locationName: string;
  role: EmployeeRole;
}

// ============================================================================
// Constants
// ============================================================================

const SESSION_DURATION_MS = 4 * 60 * 60 * 1000; // 4 hours
const DEVICE_TOKEN_PREFIX = 'dt_';
const SESSION_TOKEN_PREFIX = 'st_';

// ============================================================================
// Service
// ============================================================================

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly failedLogins = new Map<string, { count: number; since: number }>();
  static readonly MAX_FAILED_LOGINS = 5;
  static readonly LOGIN_LOCK_MS = 15 * 60 * 1000;

  constructor(private readonly prisma: PrismaService) {}

  // Failed device-activation logins per email, in a 15-min window. 5 misses
  // lock it until the window ends, so a password can't be guessed online
  // (PIN login has its own DB lockout).
  // ponytail: in-memory, per api instance and reset on restart; move to Redis
  // or the Employee row if the api ever runs more than one replica.
  private isLoginLocked(key: string): boolean {
    const entry = this.failedLogins.get(key);
    if (entry && Date.now() - entry.since >= AuthService.LOGIN_LOCK_MS) this.failedLogins.delete(key);
    else if (entry && entry.count >= AuthService.MAX_FAILED_LOGINS) return true;
    return false;
  }

  private assertLoginNotLocked(key: string) {
    if (this.isLoginLocked(key)) {
      const lockedUntil = new Date(this.failedLogins.get(key)!.since + AuthService.LOGIN_LOCK_MS);
      throw new HttpException(
        {
          success: false,
          message: 'Demasiados intentos fallidos. Intenta de nuevo en 15 minutos.',
          code: AuthErrorCode.TOO_MANY_ATTEMPTS,
          lockedUntil,
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }
  }

  private recordFailedLogin(key: string) {
    // Bound memory against random-email spam: drop windows that have ended.
    if (this.failedLogins.size > 1000) {
      for (const [k, e] of this.failedLogins) if (Date.now() - e.since >= AuthService.LOGIN_LOCK_MS) this.failedLogins.delete(k);
    }
    const entry = this.failedLogins.get(key);
    this.failedLogins.set(key, { count: (entry?.count ?? 0) + 1, since: entry?.since ?? Date.now() });
  }

  // --------------------------------------------------------------------------
  // Change own password
  // --------------------------------------------------------------------------

  /** Keeps the session that asked and ends the person's others; activated devices stay. */
  async changePassword(input: { employeeId: string; sessionId: string; currentPassword: unknown; newPassword: unknown }) {
    const { employeeId, sessionId, currentPassword, newPassword } = input;
    // Its own key: wrong guesses in an open session must not lock device activation too.
    const lockKey = `change:${employeeId}`;
    this.assertLoginNotLocked(lockKey);
    const refuse = (code: string, message: string): never => {
      throw new HttpException({ success: false, message, code }, HttpStatus.BAD_REQUEST);
    };
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      refuse(AuthErrorCode.PASSWORD_TOO_SHORT, 'La contraseña debe tener al menos 8 caracteres');
    }
    const employee = await this.prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
    if (!employee.passwordHash) {
      refuse(AuthErrorCode.PASSWORD_NOT_SET, 'Tu cuenta no tiene contraseña; pide a un propietario que te ponga una');
    }
    if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, employee.passwordHash!).valid) {
      this.recordFailedLogin(lockKey);
      refuse(AuthErrorCode.CURRENT_PASSWORD_INVALID, 'La contraseña actual no es correcta');
    }
    if (newPassword === currentPassword) {
      refuse(AuthErrorCode.PASSWORD_UNCHANGED, 'La contraseña nueva debe ser distinta de la actual');
    }
    this.failedLogins.delete(lockKey);
    await this.prisma.$transaction([
      this.prisma.employee.update({ where: { id: employeeId }, data: { passwordHash: hashPassword(newPassword as string) } }),
      this.prisma.employeeSession.deleteMany({ where: { employeeId, id: { not: sessionId } } }),
    ]);
    await this.logAction({ employeeId, action: 'SET_PASSWORD', entityType: 'Employee', entityId: employeeId });
  }

  // --------------------------------------------------------------------------
  // PIN Hashing
  // --------------------------------------------------------------------------

  hashPIN(pin: string, salt: string): string {
    return crypto
      .pbkdf2Sync(pin, salt, 10000, 32, 'sha256')
      .toString('hex');
  }

  verifyPIN(pin: string, hash: string, salt: string): boolean {
    const computedHash = this.hashPIN(pin, salt);
    return crypto.timingSafeEqual(
      Buffer.from(computedHash),
      Buffer.from(hash)
    );
  }

  // --------------------------------------------------------------------------
  // Token Generation
  // --------------------------------------------------------------------------

  private generateDeviceToken(): string {
    return `${DEVICE_TOKEN_PREFIX}${crypto.randomUUID()}`;
  }

  private generateSessionToken(): string {
    return `${SESSION_TOKEN_PREFIX}${crypto.randomUUID()}`;
  }

  // --------------------------------------------------------------------------
  // Device Activation
  // --------------------------------------------------------------------------

  async activateDevice(input: DeviceActivationInput) {
    const { email, password, deviceName, locationId: requestedLocationId, deviceType = 'FIXED' } = input;
    const loginKey = email.trim().toLowerCase();
    this.assertLoginNotLocked(loginKey);

    // Find employee by email
    const include = { assignments: { where: { isActive: true }, include: { location: true } } };
    // Exact first; otherwise whatever its capitals, as password recovery does. Case-insensitive
    // equals is an ILIKE, so "_" and "%" are escaped to match only themselves.
    const employee =
      (await this.prisma.employee.findUnique({ where: { email }, include })) ??
      (await this.prisma.employee.findFirst({
        where: { email: { equals: email.trim().replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } },
        include,
      }));

    if (!employee) {
      this.recordFailedLogin(loginKey);
      throw new HttpException(
        { success: false, message: 'Correo o contraseña incorrectos', code: AuthErrorCode.CREDENTIALS_INVALID },
        HttpStatus.UNAUTHORIZED
      );
    }

    if (!employee.isActive) {
      throw new HttpException(
        { success: false, message: 'La cuenta del empleado está desactivada', code: AuthErrorCode.EMPLOYEE_INACTIVE },
        HttpStatus.UNAUTHORIZED
      );
    }

    // Verify password
    if (!employee.passwordHash) {
      throw new HttpException(
        { success: false, message: 'Account not set up for device activation. Contact administrator.', code: AuthErrorCode.ACTIVATION_NOT_ALLOWED },
        HttpStatus.UNAUTHORIZED
      );
    }

    const { valid, needsRehash } = verifyPassword(password, employee.passwordHash);
    if (!valid) {
      this.recordFailedLogin(loginKey);
      throw new HttpException(
        { success: false, message: 'Correo o contraseña incorrectos', code: AuthErrorCode.CREDENTIALS_INVALID },
        HttpStatus.UNAUTHORIZED
      );
    }
    this.failedLogins.delete(loginKey);
    if (needsRehash) {
      await this.prisma.employee.update({ where: { id: employee.id }, data: { passwordHash: hashPassword(password) } });
    }

    // Find valid location assignment (OWNER or MANAGER only)
    const validAssignments = employee.assignments.filter(
      a => a.isActive && ['OWNER', 'MANAGER'].includes(a.role) && a.location.isActive
    );

    if (validAssignments.length === 0) {
      throw new HttpException(
        { success: false, message: 'Solo propietarios o gerentes pueden activar dispositivos' },
        HttpStatus.FORBIDDEN
      );
    }

    // Determine which location to use
    let locationAssignment;
    if (requestedLocationId) {
      // User specified a location - verify they have access
      locationAssignment = validAssignments.find(a => a.locationId === requestedLocationId);
      if (!locationAssignment) {
        throw new HttpException(
          { success: false, message: 'No tienes acceso de propietario o gerente a esta sucursal' },
          HttpStatus.FORBIDDEN
        );
      }
    } else {
      // Auto-select first valid location (prefer OWNER over MANAGER)
      locationAssignment = validAssignments.find(a => a.role === 'OWNER') || validAssignments[0];
    }

    const location = locationAssignment.location;
    const locationId = location.id;

    // Create device
    const deviceToken = this.generateDeviceToken();
    const device = await this.prisma.device.create({
      data: {
        locationId,
        name: deviceName,
        deviceToken: hashToken(deviceToken),
        type: deviceType,
        activatedBy: employee.id,
      },
      include: {
        location: true,
      },
    });

    // Log the activation
    await this.logAction({
      employeeId: employee.id,
      deviceId: device.id,
      locationId,
      action: 'DEVICE_ACTIVATED',
      details: { deviceName, deviceType },
    });

    return {
      deviceToken,
      device: {
        id: device.id,
        name: device.name,
        type: device.type,
        activatedAt: device.activatedAt,
      },
      location: {
        id: location.id,
        name: location.name,
      },
      activatedBy: {
        id: employee.id,
        name: employee.name,
      },
    };
  }

  // --------------------------------------------------------------------------
  // Device Deactivation
  // --------------------------------------------------------------------------

  // Shared by deactivateDevice and getActiveDevicesForOwner — device
  // management (viewing or revoking) is OWNER-only, scoped to the device's
  // own location, same rule both actions need.
  private async assertOwnerForLocation(employeeId: string, locationId: string) {
    const assignment = await this.prisma.employeeLocationAssignment.findFirst({
      where: {
        employeeId,
        locationId,
        role: 'OWNER',
        isActive: true,
      },
    });

    if (!assignment) {
      throw new HttpException(
        { success: false, message: 'Solo los propietarios pueden administrar los dispositivos de esta sucursal' },
        HttpStatus.FORBIDDEN
      );
    }
  }

  async deactivateDevice(deviceId: string, employeeId: string) {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
    });

    if (!device) {
      throw new HttpException(
        { success: false, message: 'Device not found' },
        HttpStatus.NOT_FOUND
      );
    }

    await this.assertOwnerForLocation(employeeId, device.locationId);

    // Deactivate the device
    await this.prisma.device.update({
      where: { id: deviceId },
      data: { isActive: false },
    });

    // Invalidate all sessions for this device
    await this.prisma.employeeSession.deleteMany({
      where: { deviceToken: device.deviceToken },
    });

    // Log the deactivation
    await this.logAction({
      employeeId,
      deviceId,
      locationId: device.locationId,
      action: 'DEVICE_DEACTIVATED',
    });

    return { success: true };
  }

  // --------------------------------------------------------------------------
  // Validate Device Token
  // --------------------------------------------------------------------------

  async validateDeviceToken(deviceToken: string) {
    const device = await this.prisma.device.findUnique({
      where: { deviceToken: hashToken(deviceToken) },
      include: { location: true },
    });

    if (!device || !device.isActive) {
      throw new HttpException(
        { success: false, message: 'Invalid or deactivated device', code: AuthErrorCode.DEVICE_INVALID },
        HttpStatus.UNAUTHORIZED
      );
    }

    // Update last active time
    await this.prisma.device.update({
      where: { id: device.id },
      data: { lastActiveAt: new Date() },
    });

    return device;
  }

  // --------------------------------------------------------------------------
  // PIN Login
  // --------------------------------------------------------------------------

  async loginWithPIN(input: PINLoginInput) {
    const { pin, deviceToken } = input;

    // Validate device
    const device = await this.validateDeviceToken(deviceToken);
    // A wrong PIN names no employee (the PIN is what picks one), so the
    // device is what gets locked out: 5 wrong PINs per 15 minutes.
    const lockoutKey = pinLockoutKey(device.id);
    this.assertLoginNotLocked(lockoutKey);

    // Find employee by PIN at this location
    // We need to check all employees with assignments to this location
    const employees = await this.prisma.employee.findMany({
      where: {
        isActive: true,
        pin: { not: null },
        assignments: {
          some: {
            locationId: device.locationId,
            isActive: true,
          },
        },
      },
      include: {
        assignments: {
          where: { isActive: true },
          include: { location: true },
        },
      },
    });

    // Find matching employee. The PIN alone picks the person, so every match
    // counts: with two, either one would get the other's session and role.
    const matches = employees.filter((e) => e.pin && e.pinSalt && this.verifyPIN(pin, e.pin, e.pinSalt));
    if (matches.length > 1) {
      // Not a failed attempt: the PIN is right, and locking the device would not fix it.
      throw new HttpException(
        { success: false, message: 'Ese PIN lo usa más de una persona en esta sucursal. Pídele al dueño que te ponga uno nuevo.', code: AuthErrorCode.PIN_SHARED },
        HttpStatus.CONFLICT
      );
    }
    // A locked-out employee reads as no match, as before.
    const matchedEmployee = matches.find((e) => !e.pinLockedUntil || new Date() >= e.pinLockedUntil) ?? null;

    if (!matchedEmployee) {
      this.recordFailedLogin(lockoutKey);
      throw new HttpException(
        { success: false, message: 'PIN incorrecto', code: AuthErrorCode.PIN_INVALID },
        HttpStatus.UNAUTHORIZED
      );
    }

    // Check if employee is locked out
    if (matchedEmployee.pinLockedUntil && new Date() < matchedEmployee.pinLockedUntil) {
      const remainingSeconds = Math.ceil(
        (matchedEmployee.pinLockedUntil.getTime() - Date.now()) / 1000
      );
      throw new HttpException(
        {
          success: false,
          message: 'Cuenta bloqueada',
          lockedUntil: matchedEmployee.pinLockedUntil,
          secondsRemaining: remainingSeconds,
        },
        HttpStatus.UNAUTHORIZED
      );
    }

    this.failedLogins.delete(lockoutKey);

    // Reset failed attempts on successful login
    await this.prisma.employee.update({
      where: { id: matchedEmployee.id },
      data: {
        pinFailedAttempts: 0,
        pinLockedUntil: null,
        lastLoginAt: new Date(),
      },
    });

    // Create session
    const sessionToken = this.generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);

    await this.prisma.employeeSession.create({
      data: {
        employeeId: matchedEmployee.id,
        deviceToken: device.deviceToken,
        sessionToken: hashToken(sessionToken),
        locationId: device.locationId,
        expiresAt,
      },
    });

    // Get accessible locations
    const accessibleLocations: LocationAccess[] = matchedEmployee.assignments
      .filter(a => a.isActive)
      .map(a => ({
        locationId: a.locationId,
        locationName: a.location.name,
        role: a.role,
      }));

    // Get current location assignment
    const currentAssignment = matchedEmployee.assignments.find(
      a => a.locationId === device.locationId
    );

    // Log the login
    await this.logAction({
      employeeId: matchedEmployee.id,
      deviceId: device.id,
      locationId: device.locationId,
      action: 'LOGIN',
    });

    return {
      sessionToken,
      expiresAt,
      employee: {
        id: matchedEmployee.id,
        name: matchedEmployee.name,
      },
      accessibleLocations,
      currentLocation: currentAssignment
        ? {
            locationId: currentAssignment.locationId,
            locationName: currentAssignment.location.name,
            role: currentAssignment.role,
          }
        : null,
    };
  }

  // --------------------------------------------------------------------------
  // Validate Session
  // --------------------------------------------------------------------------

  /**
   * Pass `device` to also require that the request comes from the device the
   * session was created on (AuthGuard does). It is checked before the session
   * is touched, and a mismatch answers exactly like an unknown token.
   */
  async validateSession(sessionToken: string, device?: { deviceToken: string | undefined }) {
    const session = await this.prisma.employeeSession.findUnique({
      where: { sessionToken: hashToken(sessionToken) },
      include: {
        employee: {
          include: {
            assignments: {
              where: { isActive: true },
              include: { location: true },
            },
          },
        },
      },
    });

    const wrongDevice = !!session && !!device && !sameToken(device.deviceToken && hashToken(device.deviceToken), session.deviceToken);
    if (wrongDevice) {
      this.logger.warn(`[AUTH] Session ${session!.id} used from a different device (employee ${session!.employeeId})`);
    }
    if (!session || wrongDevice) {
      throw new HttpException(
        { success: false, message: 'Invalid session', code: AuthErrorCode.SESSION_INVALID },
        HttpStatus.UNAUTHORIZED
      );
    }

    if (new Date() > session.expiresAt) {
      // Clean up expired session
      await this.prisma.employeeSession.delete({
        where: { id: session.id },
      });
      throw new HttpException(
        { success: false, message: 'Session expired', code: AuthErrorCode.SESSION_EXPIRED },
        HttpStatus.UNAUTHORIZED
      );
    }

    if (!session.employee.isActive) {
      throw new HttpException(
        { success: false, message: 'La cuenta del empleado está desactivada', code: AuthErrorCode.EMPLOYEE_INACTIVE },
        HttpStatus.UNAUTHORIZED
      );
    }

    // Update last activity
    await this.prisma.employeeSession.update({
      where: { id: session.id },
      data: { lastActivityAt: new Date() },
    });

    // Get current location assignment
    const currentAssignment = session.employee.assignments.find(
      a => a.locationId === session.locationId
    );

    return {
      session,
      employee: session.employee,
      currentLocation: currentAssignment,
      accessibleLocations: session.employee.assignments,
    };
  }

  // --------------------------------------------------------------------------
  // Refresh Session
  // --------------------------------------------------------------------------

  /** Rotates the token of a session AuthGuard already validated. */
  async refreshSession(sessionId: string) {
    // Create new session token
    const newSessionToken = this.generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);

    // Update session
    await this.prisma.employeeSession.update({
      where: { id: sessionId },
      data: {
        sessionToken: hashToken(newSessionToken),
        expiresAt,
        lastActivityAt: new Date(),
      },
    });

    return {
      sessionToken: newSessionToken,
      expiresAt,
    };
  }

  // --------------------------------------------------------------------------
  // Switch Location
  // --------------------------------------------------------------------------

  async switchLocation(input: SwitchLocationInput) {
    const { locationId, session, employee, currentLocation } = input;

    // Check employee has access to new location
    const newAssignment = employee.assignments.find(
      a => a.locationId === locationId && a.isActive
    );

    if (!newAssignment) {
      throw new HttpException(
        { success: false, message: 'No tienes acceso a esta sucursal' },
        HttpStatus.FORBIDDEN
      );
    }

    // Update session location
    await this.prisma.employeeSession.update({
      where: { id: session.id },
      data: { locationId },
    });

    // Log the switch
    await this.logAction({
      employeeId: employee.id,
      locationId,
      action: 'SWITCH_LOCATION',
      details: {
        fromLocationId: currentLocation?.locationId,
        toLocationId: locationId,
      },
    });

    return {
      previousLocation: currentLocation
        ? {
            locationId: currentLocation.locationId,
            locationName: currentLocation.location.name,
            role: currentLocation.role,
          }
        : null,
      currentLocation: {
        locationId: newAssignment.locationId,
        locationName: newAssignment.location.name,
        role: newAssignment.role,
      },
    };
  }

  // --------------------------------------------------------------------------
  // Logout
  // --------------------------------------------------------------------------

  async logout(sessionToken: string) {
    const session = await this.prisma.employeeSession.findUnique({
      where: { sessionToken: hashToken(sessionToken) },
    });

    if (session) {
      // Log before deleting
      await this.logAction({
        employeeId: session.employeeId,
        locationId: session.locationId,
        action: 'LOGOUT',
      });

      await this.prisma.employeeSession.delete({
        where: { id: session.id },
      });
    }

    return { success: true };
  }

  // --------------------------------------------------------------------------
  // Get Active Devices
  // --------------------------------------------------------------------------

  /** `sessionDevice`: the asking session's stored device hash, to mark that device. */
  async getActiveDevices(locationId: string, sessionDevice?: string | null) {
    const devices = await this.prisma.device.findMany({
      where: {
        locationId,
        isActive: true,
      },
      orderBy: { lastActiveAt: 'desc' },
    });
    // The stored hash is compared here and never sent.
    return devices.map(({ deviceToken, ...d }) => ({
      ...d,
      pinLocked: this.isLoginLocked(pinLockoutKey(d.id)),
      isCurrent: !!sessionDevice && deviceToken === sessionDevice,
    }));
  }

  /** Lets an owner clear a device's wrong-PIN lockout before its 15 minutes run out. */
  async unlockDevicePin(deviceId: string, employeeId: string) {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId } });
    if (!device) {
      throw new HttpException({ success: false, message: 'Device not found' }, HttpStatus.NOT_FOUND);
    }
    await this.assertOwnerForLocation(employeeId, device.locationId);

    this.failedLogins.delete(pinLockoutKey(deviceId));
    await this.logAction({ employeeId, deviceId, locationId: device.locationId, action: 'DEVICE_PIN_UNLOCKED' });
    return { success: true };
  }

  async getActiveDevicesForOwner(employeeId: string, locationId: string, sessionDevice?: string | null) {
    await this.assertOwnerForLocation(employeeId, locationId);
    return this.getActiveDevices(locationId, sessionDevice);
  }

  // --------------------------------------------------------------------------
  // Audit Logging
  // --------------------------------------------------------------------------

  async logAction(params: {
    employeeId?: string;
    deviceId?: string;
    locationId?: string;
    action: string;
    entityType?: string;
    entityId?: string;
    details?: any;
    ipAddress?: string;
    userAgent?: string;
  }) {
    return this.prisma.auditLog.create({
      data: {
        employeeId: params.employeeId,
        deviceId: params.deviceId,
        locationId: params.locationId,
        action: params.action,
        entityType: params.entityType,
        entityId: params.entityId,
        details: params.details,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
    });
  }

  // --------------------------------------------------------------------------
  // Get Audit Logs
  // --------------------------------------------------------------------------

  async getAuditLogs(options: {
    locationId?: string;
    employeeId?: string;
    action?: string;
    startDate?: Date;
    endDate?: Date;
    limit?: number;
  }) {
    const where: any = {};

    if (options.locationId) where.locationId = options.locationId;
    if (options.employeeId) where.employeeId = options.employeeId;
    if (options.action) where.action = options.action;
    if (options.startDate || options.endDate) {
      where.timestamp = {};
      if (options.startDate) where.timestamp.gte = options.startDate;
      if (options.endDate) where.timestamp.lte = options.endDate;
    }

    return this.prisma.auditLog.findMany({
      where,
      include: {
        employee: {
          select: { id: true, name: true },
        },
      },
      orderBy: { timestamp: 'desc' },
      take: options.limit || 100,
    });
  }

  // --------------------------------------------------------------------------
  // Clean up expired sessions (should be run periodically)
  // --------------------------------------------------------------------------

  async cleanupExpiredSessions() {
    const result = await this.prisma.employeeSession.deleteMany({
      where: {
        expiresAt: { lt: new Date() },
      },
    });

    return { deletedCount: result.count };
  }
}

/**
 * What the database stores for a session or device token: its SHA-256 (hex),
 * never the token itself. The tokens are random UUIDs, so an unsalted fast
 * hash is enough — there is nothing to brute-force.
 */
function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** The failed-login counter key for wrong PINs entered on a device. */
function pinLockoutKey(deviceId: string): string {
  return `pin:${deviceId}`;
}

/** Constant-time equality for two tokens; a missing one never matches. */
export function sameToken(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
