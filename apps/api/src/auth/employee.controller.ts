import { AuthErrorCode } from './auth-error-code';
import {
  Controller,
  Post,
  Get,
  Put,
  Delete,
  Body,
  Query,
  Param,
  Req,
  HttpException,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { EmployeeService } from './employee.service';
import { EmployeeRole } from '@prisma/client';
import { AuthGuard, Roles, Public, GuardedRequest, RoleGuardedRequest } from './guards/auth.guard';
import { LaborService } from '../labor/labor.service';

// ============================================================================
// DTOs
// ============================================================================

interface CreateEmployeeDto {
  name: string;
  email?: string;
  password?: string;
  pin?: string;
  locationId: string;
  role: EmployeeRole;
  squareTeamMemberId?: string | null;
}

interface UpdateEmployeeDto {
  name?: string;
  email?: string;
  isActive?: boolean;
  squareTeamMemberId?: string | null; // null unlinks
}

interface SetPINDto {
  pin: string;
}

interface SetPasswordDto {
  password: string;
}

interface AssignLocationDto {
  locationId: string;
  role: EmployeeRole;
}

interface UpdateAssignmentDto {
  role?: EmployeeRole;
  isActive?: boolean;
}

// Role hierarchy for permission checks
const ROLE_HIERARCHY: Record<EmployeeRole, number> = {
  OWNER: 4,
  MANAGER: 3,
  ACCOUNTANT: 2,
  CASHIER: 1,
};

/** A name for matching: lowercase, no accents, single spaces. */
const nameKey = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

// ============================================================================
// Controller
// ============================================================================

@Controller('employees')
@UseGuards(AuthGuard)
export class EmployeeController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly labor: LaborService,
  ) {}

  /**
   * Adds squareTeamMemberName (null when unlinked, or Square doesn't know the
   * member or is down) and, for an unlinked employee, suggestedSquareTeamMember:
   * the one member not linked to anyone whose name matches theirs exactly
   * (case and accents aside), else null.
   */
  private async withTeamMembers<T extends { name: string; squareTeamMemberId: string | null }>(employees: T[]) {
    const [directory, linked] = await Promise.all([this.labor.teamMemberDirectory(), this.employeeService.linkedSquareTeamMemberIds()]);
    const members = directory ?? [];
    const taken = new Set(linked);
    return employees.map((e) => {
      const matches = e.squareTeamMemberId ? [] : members.filter((m) => !taken.has(m.id) && nameKey(m.fullName) === nameKey(e.name));
      return {
        ...e,
        squareTeamMemberName: members.find((m) => m.id === e.squareTeamMemberId)?.fullName ?? null,
        suggestedSquareTeamMember: matches.length === 1 ? matches[0] : null,
      };
    });
  }

  // --------------------------------------------------------------------------
  // Create Employee
  // --------------------------------------------------------------------------
  @Post()
  @Roles('OWNER')
  async createEmployee(
    @Body() body: CreateEmployeeDto,
    @Req() req: RoleGuardedRequest
  ) {
    const currentEmployee = req.employee;
    const currentLocation = req.currentLocation;

    // Validate required fields
    if (!body.name || !body.locationId || !body.role) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: name, locationId, role' },
        HttpStatus.BAD_REQUEST
      );
    }

    // Validate role
    const validRoles = Object.values(EmployeeRole);
    if (!validRoles.includes(body.role)) {
      throw new HttpException(
        { success: false, message: `Invalid role. Must be one of: ${validRoles.join(', ')}` },
        HttpStatus.BAD_REQUEST
      );
    }

    // Only OWNER can create other OWNERs
    if (body.role === 'OWNER' && currentLocation.role !== 'OWNER') {
      throw new HttpException(
        { success: false, message: 'Solo los propietarios pueden crear otros propietarios' },
        HttpStatus.FORBIDDEN
      );
    }

    const result = await this.employeeService.createEmployee({
      name: body.name,
      email: body.email,
      password: body.password,
      pin: body.pin,
      locationId: body.locationId,
      role: body.role,
      createdBy: currentEmployee.id,
      squareTeamMemberId: body.squareTeamMemberId,
    });

    return {
      success: true,
      message: `Employee "${body.name}" created successfully`,
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Get Employee
  // --------------------------------------------------------------------------
  @Get(':id')
  @Roles('OWNER', 'MANAGER')
  async getEmployee(
    @Param('id') employeeId: string
  ) {
    const employee = await this.employeeService.getEmployee(employeeId);
    const [named] = await this.withTeamMembers([employee]);

    return {
      success: true,
      data: named,
    };
  }

  // --------------------------------------------------------------------------
  // List Employees
  // --------------------------------------------------------------------------
  @Get()
  @Roles('OWNER', 'MANAGER')
  async listEmployees(
    @Req() req: RoleGuardedRequest,
    @Query('locationId') locationId?: string,
    @Query('role') role?: EmployeeRole,
    @Query('isActive') isActive?: string,
    @Query('limit') limit?: string
  ) {
    const currentLocation = req.currentLocation;

    // If not OWNER, restrict to current location
    const targetLocationId = 
      currentLocation.role === 'OWNER' ? locationId : currentLocation.locationId;

    const employees = await this.employeeService.listEmployees({
      locationId: targetLocationId,
      role,
      isActive: isActive !== undefined ? isActive === 'true' : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });

    return {
      success: true,
      count: employees.length,
      data: await this.withTeamMembers(employees),
    };
  }

  // --------------------------------------------------------------------------
  // Update Employee
  // --------------------------------------------------------------------------
  @Put(':id')
  @Roles('OWNER')
  async updateEmployee(
    @Param('id') employeeId: string,
    @Body() body: UpdateEmployeeDto,
    @Req() req: RoleGuardedRequest
  ) {
    const currentEmployee = req.employee;

    const result = await this.employeeService.updateEmployee(
      employeeId,
      body,
      currentEmployee.id
    );

    return {
      success: true,
      message: 'Employee updated',
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Deactivate Employee
  // --------------------------------------------------------------------------
  @Delete(':id')
  @Roles('OWNER')
  async deactivateEmployee(
    @Param('id') employeeId: string,
    @Req() req: RoleGuardedRequest
  ) {
    const currentEmployee = req.employee;

    // Prevent self-deactivation
    if (employeeId === currentEmployee.id) {
      throw new HttpException(
        { success: false, message: 'No puedes desactivarte a ti mismo' },
        HttpStatus.BAD_REQUEST
      );
    }

    await this.employeeService.deactivateEmployee(employeeId, currentEmployee.id);

    return {
      success: true,
      message: 'Employee deactivated',
    };
  }

  // --------------------------------------------------------------------------
  // Set PIN
  // --------------------------------------------------------------------------
  @Post(':id/pin')
  @Roles('OWNER', 'MANAGER')
  async setPIN(
    @Param('id') employeeId: string,
    @Body() body: SetPINDto,
    @Req() req: RoleGuardedRequest
  ) {
    const currentEmployee = req.employee;
    const currentLocation = req.currentLocation;

    // Validate PIN format
    if (!body.pin || !/^\d{4,6}$/.test(body.pin)) {
      throw new HttpException(
        { success: false, message: 'El PIN debe tener de 4 a 6 dígitos' },
        HttpStatus.BAD_REQUEST
      );
    }

    // Employees can set their own PIN, or OWNER/MANAGER can set for others
    if (employeeId !== currentEmployee.id) await this.assertMayManage(employeeId, currentLocation);

    await this.employeeService.setPIN(
      { employeeId, pin: body.pin },
      currentEmployee.id
    );

    return {
      success: true,
      message: 'PIN set successfully',
    };
  }

  // --------------------------------------------------------------------------
  // Reset PIN Lockout
  // --------------------------------------------------------------------------
  @Post(':id/pin/reset-lockout')
  @Roles('OWNER', 'MANAGER')
  async resetPINLockout(
    @Param('id') employeeId: string,
    @Req() req: RoleGuardedRequest
  ) {
    const currentEmployee = req.employee;

    // Same rule as setting a PIN; the owner may unlock anyone, at any store.
    if (req.currentLocation.role !== 'OWNER' && employeeId !== currentEmployee.id) {
      await this.assertMayManage(employeeId, req.currentLocation);
    }

    await this.employeeService.resetPINLockout(employeeId, currentEmployee.id);

    return {
      success: true,
      message: 'PIN lockout reset',
    };
  }

  // --------------------------------------------------------------------------
  // Set Password (for device activation capability)
  // --------------------------------------------------------------------------
  @Post(':id/password')
  @Roles('OWNER')
  async setPassword(
    @Param('id') employeeId: string,
    @Body() body: SetPasswordDto,
    @Req() req: GuardedRequest
  ) {
    const currentEmployee = req.employee;

    // An open session alone must not replace its owner's password: POST /auth/password/change asks for the current one.
    if (employeeId === currentEmployee.id) {
      throw new HttpException(
        { success: false, message: 'Para cambiar tu propia contraseña usa "Cambiar contraseña"', code: AuthErrorCode.CANNOT_SET_OWN_PASSWORD },
        HttpStatus.BAD_REQUEST
      );
    }

    if (!body.password || body.password.length < 8) {
      throw new HttpException(
        { success: false, message: 'La contraseña debe tener al menos 8 caracteres' },
        HttpStatus.BAD_REQUEST
      );
    }

    await this.employeeService.setPassword(
      employeeId,
      body.password,
      currentEmployee.id
    );

    return {
      success: true,
      message: 'Password set successfully',
    };
  }

  // --------------------------------------------------------------------------
  // Assign to Location
  // --------------------------------------------------------------------------
  @Post(':id/locations')
  @Roles('OWNER')
  async assignLocation(
    @Param('id') employeeId: string,
    @Body() body: AssignLocationDto,
    @Req() req: GuardedRequest
  ) {
    const currentEmployee = req.employee;

    if (!body.locationId || !body.role) {
      throw new HttpException(
        { success: false, message: 'Missing required fields: locationId, role' },
        HttpStatus.BAD_REQUEST
      );
    }

    const result = await this.employeeService.assignLocation({
      employeeId,
      locationId: body.locationId,
      role: body.role,
      assignedBy: currentEmployee.id,
    });

    return {
      success: true,
      message: `Assigned to ${result.locationName} as ${result.role}`,
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Update Location Assignment
  // --------------------------------------------------------------------------
  @Put(':id/locations/:locationId')
  @Roles('OWNER')
  async updateLocationAssignment(
    @Param('id') employeeId: string,
    @Param('locationId') locationId: string,
    @Body() body: UpdateAssignmentDto,
    @Req() req: GuardedRequest
  ) {
    const currentEmployee = req.employee;

    const result = await this.employeeService.updateLocationAssignment(
      employeeId,
      locationId,
      body,
      currentEmployee.id
    );

    return {
      success: true,
      message: 'Assignment updated',
      data: result,
    };
  }

  // --------------------------------------------------------------------------
  // Remove Location Assignment
  // --------------------------------------------------------------------------
  @Delete(':id/locations/:locationId')
  @Roles('OWNER')
  async removeLocationAssignment(
    @Param('id') employeeId: string,
    @Param('locationId') locationId: string,
    @Req() req: GuardedRequest
  ) {
    const currentEmployee = req.employee;

    await this.employeeService.removeLocationAssignment(
      employeeId,
      locationId,
      currentEmployee.id
    );

    return {
      success: true,
      message: 'Location assignment removed',
    };
  }

  /**
   * Throws unless the target is active at the session's store (404) with a lower
   * role than the session's there (403; the owner may manage any role).
   */
  private async assertMayManage(employeeId: string, currentLocation: RoleGuardedRequest['currentLocation']) {
    const targetEmployee = await this.employeeService.getEmployee(employeeId);
    const targetAssignment = targetEmployee.assignments.find(
      a => a.locationId === currentLocation.locationId && a.isActive
    );

    if (!targetAssignment) {
      throw new HttpException(
        { success: false, message: 'Ese empleado no trabaja en esta sucursal' },
        HttpStatus.NOT_FOUND
      );
    }

    if (
      currentLocation.role !== 'OWNER' &&
      ROLE_HIERARCHY[targetAssignment.role as EmployeeRole] >= ROLE_HIERARCHY[currentLocation.role as EmployeeRole]
    ) {
      throw new HttpException(
        { success: false, message: 'No puedes administrar empleados con un rol igual o superior al tuyo' },
        HttpStatus.FORBIDDEN
      );
    }
  }

  // --------------------------------------------------------------------------
  // Get Employee Roles (for dropdowns) - Public endpoint
  // --------------------------------------------------------------------------
  @Get('roles/list')
  @Public()
  async getEmployeeRoles() {
    return {
      success: true,
      data: this.employeeService.getEmployeeRoles(),
    };
  }
}
