import { Module, forwardRef } from '@nestjs/common';
import { AuthService } from './auth.service';
import { EmployeeService } from './employee.service';
import { AuthController } from './auth.controller';
import { EmployeeController } from './employee.controller';
import { PrismaService } from '../prisma/prisma.service';
import { LocationsModule } from '../locations/locations.module';
import { LaborService } from '../labor/labor.service';
import { RecoveryCodeController, RecoveryCodeService } from './recovery-codes';
import {
  DeviceGuard,
  AuthGuard,
  LocationGuard,
} from './guards/auth.guard';

@Module({
  imports: [forwardRef(() => LocationsModule)],
  controllers: [AuthController, EmployeeController, RecoveryCodeController],
  providers: [
    PrismaService,
    AuthService,
    EmployeeService,
    LaborService, // EmployeeController names Square team members (LaborModule imports this module, so not the other way)
    DeviceGuard,
    AuthGuard,
    LocationGuard,
    RecoveryCodeService,
  ],
  exports: [
    AuthService,
    EmployeeService,
    DeviceGuard,
    AuthGuard,
    LocationGuard,
  ],
})
export class AuthModule {}
