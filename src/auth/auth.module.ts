import { Module, forwardRef } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthMfaController } from './auth-mfa.controller';
import { AuthNavegadoresController } from './auth-navegadores.controller';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffCookies } from './staff-cookies';
import { StaffLoginService } from './staff-login.service';
import { StaffTotpService } from './staff-totp.service';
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
  controllers: [AuthController, AuthMfaController, AuthNavegadoresController],
  providers: [
    AuthGuard,
    AuthService,
    SessionTokenService,
    StaffDevicePolicyConfig,
    StaffSecurityService,
    TrustedOriginGuard,
    RequirePasswordChangedGuard,
    ConvitesSegurancaService,
    DesafiosAutenticacaoService,
    NavegadoresService,
    SolicitacoesNavegadorService,
    StaffAvisosService,
    StaffCookies,
    StaffLoginService,
    StaffTotpService,
  ],
  exports: [
    AuthGuard,
    AuthService,
    SessionTokenService,
    StaffDevicePolicyConfig,
    StaffSecurityService,
    TrustedOriginGuard,
    RequirePasswordChangedGuard,
    StaffLoginService,
    StaffTotpService,
    ConvitesSegurancaService,
    NavegadoresService,
  ],
})
export class AuthModule {}
