import {
  Controller,
  Post,
  Get,
  Body,
  Headers,
  Query,
  Param,
  HttpException,
  HttpStatus,
  Req,
  UseGuards,
  HttpCode,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { EmployeeService } from './employee.service';
import { LocationsService } from '../locations/locations.service';
import { DeviceType } from '@prisma/client';
import { AuthGuard, Roles, GuardedRequest, bearerToken } from './guards/auth.guard';
import { AuthErrorCode } from './auth-error-code';

// ============================================================================
// DTOs
// ============================================================================

interface ActivateDeviceDto {
  email: string;
  password: string;
  deviceName: string;
  locationId?: string;  // Optional - auto-selects first location if not provided
  deviceType?: DeviceType;
}

interface PINLoginDto {
  pin: string;
}

interface SwitchLocationDto {
  locationId: string;
}

// ============================================================================
// Controller
// ============================================================================

// Setup DTO
interface InitialSetupDto {
  ownerName: string;
  ownerEmail: string;
  ownerPassword: string;
  ownerPin: string;
  locationId?: string;        // Use existing location
  locationName?: string;      // Create new location
  squareLocationId?: string;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly employeeService: EmployeeService,
    private readonly locationsService: LocationsService,
  ) {}

  // --------------------------------------------------------------------------
  // Setup Status - Check if initial setup is needed (PUBLIC)
  // --------------------------------------------------------------------------
  @Get('setup/status')
  async getSetupStatus() {
    const status = await this.employeeService.getSetupStatus();
    return {
      success: true,
      data: status,
    };
  }

  // --------------------------------------------------------------------------
  // Fetch Square Locations - For setup screen (PUBLIC, only works if no employees exist)
  // --------------------------------------------------------------------------
  @Get('setup/square-locations')
  async getSquareLocations() {
    // Only allow this if setup is needed (no employees exist)
    const status = await this.employeeService.getSetupStatus();
    if (!status.needsSetup) {
      throw new HttpException(
        { success: false, message: 'Setup already completed. Use authenticated endpoints.' },
        HttpStatus.FORBIDDEN
      );
    }

    const result = await this.locationsService.fetchSquareLocations();
    return {
      success: true,
      data: result.locations,
      count: result.locations.length,
    };
  }

  // --------------------------------------------------------------------------
  // Sync Square Locations and Create in DB - For setup screen (PUBLIC, only works if no employees exist)
  // --------------------------------------------------------------------------
  @Post('setup/sync-locations')
  async syncSquareLocationsForSetup() {
    // Only allow this if setup is needed (no employees exist)
    const status = await this.employeeService.getSetupStatus();
    if (!status.needsSetup) {
      throw new HttpException(
        { success: false, message: 'Setup already completed. Use authenticated endpoints.' },
        HttpStatus.FORBIDDEN
      );
    }

    const result = await this.locationsService.syncLocationsFromSquare();
    
    // Fetch the newly synced locations
    const updatedStatus = await this.employeeService.getSetupStatus();
    
    return {
      success: true,
      message: `Synced ${result.total} locations: ${result.created} created, ${result.updated} updated`,
      data: {
        ...result,
        locations: updatedStatus.locations,
      },
    };
  }

  // --------------------------------------------------------------------------
  // Initial Setup - Create first owner account (PUBLIC, only works if no employees exist)
  // --------------------------------------------------------------------------
  @Post('setup/initial')
  async initialSetup(@Body() body: InitialSetupDto) {
    const result = await this.employeeService.initialSetup({
      ownerName: body.ownerName,
      ownerEmail: body.ownerEmail,
      ownerPassword: body.ownerPassword,
      ownerPin: body.ownerPin,
      locationId: body.locationId,
      locationName: body.locationName,
      squareLocationId: body.squareLocationId,
    });
    return result;
  }

  // --------------------------------------------------------------------------
  // Device Activation
  // --------------------------------------------------------------------------
  @Post('device/activate')
  async activateDevice(@Body() body: ActivateDeviceDto) {
    // Validate required fields
    if (!body.email || !body.password || !body.deviceName) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: email, password, deviceName' },
        HttpStatus.BAD_REQUEST
      );
    }

    const result = await this.authService.activateDevice({
      email: body.email,
      password: body.password,
      deviceName: body.deviceName,
      locationId: body.locationId,  // Optional - service will auto-select
      deviceType: body.deviceType,
    });

    return {
      success: true,
      message: `Device "${body.deviceName}" activated successfully`,
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Device Deactivation
  // --------------------------------------------------------------------------
  @Post('device/:deviceId/deactivate')
  @UseGuards(AuthGuard)
  async deactivateDevice(@Param('deviceId') deviceId: string, @Req() req: GuardedRequest) {
    await this.authService.deactivateDevice(deviceId, req.employee.id);

    return {
      success: true,
      message: 'Device deactivated successfully',
    };
  }

  @Post('device/:deviceId/unlock')
  @UseGuards(AuthGuard)
  async unlockDevicePin(@Param('deviceId') deviceId: string, @Req() req: GuardedRequest) {
    await this.authService.unlockDevicePin(deviceId, req.employee.id);

    return {
      success: true,
      message: 'Device unlocked',
    };
  }

  // --------------------------------------------------------------------------
  // Get Active Devices
  // --------------------------------------------------------------------------
  @Get('devices')
  @UseGuards(AuthGuard)
  async getActiveDevices(@Req() req: GuardedRequest, @Query('locationId') locationId?: string) {
    const { employee, currentLocation } = req;
    const targetLocationId = locationId || currentLocation?.locationId;
    if (!targetLocationId) {
      throw new HttpException(
        { success: false, message: 'No location context' },
        HttpStatus.BAD_REQUEST
      );
    }

    const devices = await this.authService.getActiveDevicesForOwner(employee.id, targetLocationId, req.session?.deviceToken);

    return {
      success: true,
      count: devices.length,
      data: devices.map(d => ({
        id: d.id,
        name: d.name,
        type: d.type,
        isActive: d.isActive,
        lastActiveAt: d.lastActiveAt,
        activatedAt: d.activatedAt,
        pinLocked: d.pinLocked,
        isCurrent: d.isCurrent,
      })),
    };
  }

  // --------------------------------------------------------------------------
  // PIN Login
  // --------------------------------------------------------------------------
  @Post('pin')
  async loginWithPIN(
    @Body() body: PINLoginDto,
    @Headers('authorization') authorization: string
  ) {
    // Validate PIN format
    if (!body.pin || !/^\d{4,6}$/.test(body.pin)) {
      throw new HttpException(
        { success: false, message: 'El PIN debe tener de 4 a 6 dígitos' },
        HttpStatus.BAD_REQUEST
      );
    }

    // Extract device token from Authorization header
    const deviceToken = bearerToken(authorization);
    if (!deviceToken) {
      throw new HttpException(
        { success: false, message: 'Device token required in Authorization header', code: AuthErrorCode.DEVICE_REQUIRED },
        HttpStatus.UNAUTHORIZED
      );
    }

    const result = await this.authService.loginWithPIN({
      pin: body.pin,
      deviceToken,
    });

    return {
      success: true,
      message: `Welcome, ${result.employee.name}`,
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Refresh Session
  // --------------------------------------------------------------------------
  @Post('pin/refresh')
  @UseGuards(AuthGuard)
  async refreshSession(@Req() req: GuardedRequest) {
    const result = await this.authService.refreshSession(req.session.id);

    return {
      success: true,
      message: 'Session refreshed',
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Switch Location
  // --------------------------------------------------------------------------
  @Post('switch-location')
  @UseGuards(AuthGuard)
  async switchLocation(
    @Body() body: SwitchLocationDto,
    @Req() req: GuardedRequest
  ) {
    if (!body.locationId) {
      throw new HttpException(
        { success: false, message: 'locationId is required' },
        HttpStatus.BAD_REQUEST
      );
    }

    const result = await this.authService.switchLocation({
      locationId: body.locationId,
      session: req.session,
      employee: req.employee,
      currentLocation: req.currentLocation,
    });

    return {
      success: true,
      message: `Switched to ${result.currentLocation.locationName}`,
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Get Current Session
  // --------------------------------------------------------------------------
  @Get('me')
  @UseGuards(AuthGuard)
  async getCurrentSession(@Req() req: GuardedRequest) {
    const { session, employee, currentLocation, accessibleLocations } = req;

    return {
      success: true,
      data: {
        employee: {
          id: employee.id,
          name: employee.name,
          email: employee.email,
        },
        session: {
          expiresAt: session.expiresAt,
          lastActivityAt: session.lastActivityAt,
        },
        currentLocation: currentLocation
          ? {
              locationId: currentLocation.locationId,
              locationName: currentLocation.location.name,
              role: currentLocation.role,
            }
          : null,
        accessibleLocations: accessibleLocations.map(a => ({
          locationId: a.locationId,
          locationName: a.location.name,
          role: a.role,
        })),
      },
    };
  }

  // --------------------------------------------------------------------------
  // Logout
  // --------------------------------------------------------------------------
  @Post('logout')
  async logout(@Headers('x-session-token') sessionToken: string) {
    try {
      if (!sessionToken) {
        // Already logged out
        return {
          success: true,
          message: 'Logged out',
        };
      }

      await this.authService.logout(sessionToken);

      return {
        success: true,
        message: 'Logged out successfully',
      };
    } catch (error) {
      // Even if logout fails, return success (user wanted to logout)
      return {
        success: true,
        message: 'Logged out',
      };
    }
  }

  // --------------------------------------------------------------------------
  // Change own password
  // --------------------------------------------------------------------------
  /**
   * POST /auth/password/change { currentPassword, newPassword }, any role, always the
   * session's own employee. 400 CURRENT_PASSWORD_INVALID (not 401: the session is fine),
   * PASSWORD_TOO_SHORT, PASSWORD_UNCHANGED, PASSWORD_NOT_SET; 429 TOO_MANY_ATTEMPTS.
   */
  @Post('password/change')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async changePassword(@Body() body: { currentPassword?: string; newPassword?: string }, @Req() req: GuardedRequest) {
    await this.authService.changePassword({
      employeeId: req.employee.id,
      sessionId: req.session.id,
      currentPassword: body?.currentPassword,
      newPassword: body?.newPassword,
    });
    return { success: true, message: 'Contraseña actualizada' };
  }

  // --------------------------------------------------------------------------
  // Get Audit Logs
  // --------------------------------------------------------------------------
  // Owner-only read of AuditLog, filterable by action (e.g. REPLACE_LOTS,
  // BACKFILL_LOT_PIECE, RELABEL_ADJUSTMENT_TYPE). Default 100 rows, newest first.
  // ponytail: `limit` has no maximum; cap it if the log grows large or a
  // non-owner role ever gets this route.
  @Get('audit-logs')
  @UseGuards(AuthGuard)
  @Roles('OWNER')
  async getAuditLogs(
    @Query('locationId') locationId?: string,
    @Query('employeeId') employeeId?: string,
    @Query('action') action?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('limit') limit?: string
  ) {
    const logs = await this.authService.getAuditLogs({
      locationId,
      employeeId,
      action,
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });

    return {
      success: true,
      count: logs.length,
      data: logs,
    };
  }

  // --------------------------------------------------------------------------
  // Cleanup Expired Sessions (admin endpoint)
  // --------------------------------------------------------------------------
  @Post('sessions/cleanup')
  @UseGuards(AuthGuard)
  @Roles('OWNER')
  async cleanupExpiredSessions() {
    const result = await this.authService.cleanupExpiredSessions();

    return {
      success: true,
      message: `Cleaned up ${result.deletedCount} expired sessions`,
      data: result,
    };
  }
}
