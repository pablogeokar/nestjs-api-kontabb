import { Module, forwardRef } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { SessionTokenService } from './session-token.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffSecurityService } from './staff-security.service';
import { TrustedOriginGuard } from './trusted-origin.guard';
import { RequirePasswordChangedGuard } from './require-password-changed.guard';
import { MailModule } from '../mail/mail.module';
import { ClientesModule } from '../clientes/clientes.module';

@Module({
  imports: [MailModule, forwardRef(() => ClientesModule)],
  controllers: [AuthController],
  providers: [
    AuthGuard,
    AuthService,
    SessionTokenService,
    StaffDevicePolicyConfig,
    StaffSecurityService,
    TrustedOriginGuard,
    RequirePasswordChangedGuard,
  ],
  exports: [
    AuthGuard,
    AuthService,
    SessionTokenService,
    StaffDevicePolicyConfig,
    StaffSecurityService,
    TrustedOriginGuard,
    RequirePasswordChangedGuard,
  ],
})
export class AuthModule {}
