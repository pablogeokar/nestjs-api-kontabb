import { PrimeiroAdminService } from './primeiro-admin.service';
import { Module, forwardRef } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthAdminClienteSegurancaController } from './auth-admin-cliente-seguranca.controller';
import { AuthClienteProtecaoController } from './auth-cliente-protecao.controller';
import { ClienteProtecaoService } from './cliente-protecao.service';
import { AuthExtensaoController } from './auth-extensao.controller';
import { AuthNaoFuiEuController } from './auth-nao-fui-eu.controller';
import { NaoFuiEuService } from './nao-fui-eu.service';
import { AuthMfaController } from './auth-mfa.controller';
import { AuthNavegadoresController } from './auth-navegadores.controller';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import { PareamentoExtensaoService } from './pareamento-extensao.service';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffExtensionConfig } from './staff-extension-config';
import { StaffCookies } from './staff-cookies';
import { ProtecaoContaService } from './protecao-conta.service';
import { StaffLoginService } from './staff-login.service';
import { StaffTotpService } from './staff-totp.service';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { SessionTokenService } from './session-token.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffSecurityAdminService } from './staff-security-admin.service';
import { StaffSecurityService } from './staff-security.service';
import { TrustedOriginGuard } from './trusted-origin.guard';
import { RequirePasswordChangedGuard } from './require-password-changed.guard';
import { MailModule } from '../mail/mail.module';
import { ClientesModule } from '../clientes/clientes.module';

@Module({
  imports: [MailModule, forwardRef(() => ClientesModule)],
  controllers: [
    AuthController,
    AuthMfaController,
    AuthNavegadoresController,
    AuthClienteProtecaoController,
    AuthAdminClienteSegurancaController,
    AuthNaoFuiEuController,
    AuthExtensaoController,
  ],
  providers: [
    PrimeiroAdminService,
    AuthGuard,
    AuthService,
    SessionTokenService,
    StaffDevicePolicyConfig,
    StaffExtensionConfig,
    StaffSecurityService,
    StaffSecurityAdminService,
    TrustedOriginGuard,
    RequirePasswordChangedGuard,
    ConvitesSegurancaService,
    PareamentoExtensaoService,
    DesafiosAutenticacaoService,
    NavegadoresService,
    SolicitacoesNavegadorService,
    StaffAvisosService,
    StaffCookies,
    StaffLoginService,
    ProtecaoContaService,
    ClienteProtecaoService,
    NaoFuiEuService,
    StaffTotpService,
  ],
  exports: [
    PrimeiroAdminService,
    StaffCookies,
    AuthGuard,
    AuthService,
    SessionTokenService,
    StaffDevicePolicyConfig,
    StaffSecurityService,
    StaffSecurityAdminService,
    TrustedOriginGuard,
    RequirePasswordChangedGuard,
    StaffLoginService,
    ProtecaoContaService,
    StaffTotpService,
    ConvitesSegurancaService,
    NavegadoresService,
  ],
})
export class AuthModule {}
