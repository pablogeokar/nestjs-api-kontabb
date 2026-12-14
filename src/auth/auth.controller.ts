import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { createHmac, randomBytes } from 'crypto';
import type { Request, Response } from 'express';
import { AuthService, type AuthorizedRequest } from './auth.service';
import { ExtensionAccess } from './extension-access.decorator';
import { isStaffRole } from './session-policy';
import { StaffCookies } from './staff-cookies';
import { ProtecaoContaService } from './protecao-conta.service';
import { StaffLoginService } from './staff-login.service';
import { ChangePasswordDto, LoginDto } from './auth.dto';
import { AuthGuard } from './auth.guard';
import { SessionTokenService } from './session-token.service';
import { CurrentUser } from './current-user.decorator';
import type { CurrentUser as CurrentUserType } from '../common/types';
import { RateLimitService } from '../common/rate-limit.service';
import { AppLogger } from '../common/logger.service';
import { MailService } from '../mail/mail.service';
import { ClientesService } from '../clientes/clientes.service';

@ApiTags('Autenticação')
@Controller('auth')
export class AuthController {
  private readonly secret: string;
  private readonly isProduction: boolean;
  private readonly sessionExpiresInMs = 7 * 24 * 60 * 60 * 1000; // 7 days

  constructor(
    private readonly authService: AuthService,
    private readonly sessionTokenService: SessionTokenService,
    private readonly configService: ConfigService,
    private readonly rateLimit: RateLimitService,
    private readonly logger: AppLogger,
    private readonly mailService: MailService,
    private readonly clientesService: ClientesService,
    private readonly protecao: ProtecaoContaService,
    private readonly staffLogin: StaffLoginService,
    private readonly staffCookies: StaffCookies,
  ) {
    this.secret = this.configService.getOrThrow<string>('BETTER_AUTH_SECRET');
    this.isProduction =
      this.configService.get<string>('NODE_ENV') === 'production';
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Login',
    description:
      'Autentica o usuário com e-mail e senha. Retorna dados da sessão e define cookie de sessão.',
  })
  @ApiBody({ type: LoginDto })
  @ApiResponse({ status: 200, description: 'Login realizado com sucesso.' })
  @ApiResponse({ status: 401, description: 'Credenciais inválidas.' })
  @ApiResponse({ status: 429, description: 'Rate limit excedido.' })
  async login(
    @Body() body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const email = body.email?.trim().toLowerCase();
    const password = body.password;

    if (!email || !password) {
      throw new BadRequestException('E-mail e senha são obrigatórios.');
    }

    await this.rateLimit.consume({
      key: `auth-login:${email}`,
      limit: 5,
      windowMs: 60_000,
    });

    const result = await this.authService.authenticateUser(email, password);
    if (!result) {
      throw new UnauthorizedException('Credenciais inválidas.');
    }

    const etapa = await this.staffLogin.etapaDeLogin(result.id, result.role);
    if (etapa) {
      res.setHeader('Cache-Control', 'no-store');
      if (etapa === 'TOTP' && isStaffRole(result.role)) {
        const login = await this.staffLogin.entrarComNavegador(
          result.id,
          req,
          this.staffCookies.contexto(req),
        );
        if (login) {
          this.staffCookies.limparPreauth(res);
          this.staffCookies.definirLogin(res, login);
          this.logger.info('user_login', {
            userId: login.usuario.id,
            role: login.usuario.role,
          });
          return {
            status: login.status,
            user: login.usuario,
            session: { expiraEm: login.sessao.expiraEm.toISOString() },
          };
        }
      }
      const desafio = await this.staffLogin.iniciarLogin(result.id, etapa, req);
      this.staffCookies.definirPreauth(res, desafio.segredo, desafio.expiraEm);
      return {
        status: 'AUTENTICACAO_PENDENTE' as const,
        etapa: desafio.etapa,
        expiraEm: desafio.expiraEm.toISOString(),
      };
    }

    // Create a session
    const sessionToken = randomBytes(32).toString('base64url');
    const sessionId = randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + this.sessionExpiresInMs);

    await this.authService.createSession({
      id: sessionId,
      token: sessionToken,
      userId: result.id,
      expiresAt,
      ipAddress: req.ip ?? req.socket.remoteAddress ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });

    // Sign the token for cookie (same format as better-auth)
    const signedToken = this.signSessionToken(sessionToken);

    // Set the session cookie
    this.setSessionCookie(res, signedToken, expiresAt);

    this.logger.info('user_login', {
      userId: result.id,
      role: result.role,
    });

    // Include primeiroLogin + suspenso flags for CLIENTE users
    const isCliente = result.role === 'CLIENTE';
    const primeiroLogin = isCliente
      ? await this.clientesService.isFirstLogin(result.id)
      : undefined;
    const suspenso = isCliente
      ? await this.clientesService.isClientSuspended(result.id)
      : undefined;

    // Finding [MÉDIA] 7: browser logins rely on the httpOnly session cookie and
    // must NOT receive the raw session token in the JSON body (XSS could exfiltrate
    // it). Server-to-server Bearer integrations opt in by carrying an Authorization
    // header or the explicit x-auth-response-token:1 header, in which case we return
    // the raw token they need for the Bearer flow.
    const wantsResponseToken =
      req.headers['authorization'] !== undefined ||
      req.headers['x-auth-response-token'] === '1';

    return {
      user: {
        id: result.id,
        name: result.name,
        email: result.email,
        role: result.role,
        ...(primeiroLogin !== undefined && { primeiroLogin }),
        ...(suspenso !== undefined && { suspenso }),
      },
      session: {
        ...(wantsResponseToken && { token: sessionToken }),
        expiresAt: expiresAt.toISOString(),
      },
    };
  }

  @Post('extension/login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Login da extensão Kontabb',
    description:
      'Cria uma sessão Bearer de uma hora apenas para ADMIN ou COLABORADOR. Não define cookie.',
  })
  @ApiBody({ type: LoginDto })
  @ApiResponse({ status: 200, description: 'Sessão da extensão criada.' })
  @ApiResponse({ status: 401, description: 'Credenciais inválidas.' })
  @ApiResponse({ status: 403, description: 'Perfil não autorizado.' })
  async extensionLogin(@Body() body: LoginDto, @Req() req: Request) {
    const email = body.email?.trim().toLowerCase();
    const password = body.password;
    if (!email || !password) {
      throw new BadRequestException('E-mail e senha são obrigatórios.');
    }

    await this.rateLimit.consume({
      key: `auth-extension-login:${email}`,
      limit: 5,
      windowMs: 60_000,
    });

    const result = await this.authService.authenticateUser(email, password);
    if (!result) {
      throw new UnauthorizedException('Credenciais inválidas.');
    }
    if (result.role !== 'ADMIN' && result.role !== 'COLABORADOR') {
      throw new ForbiddenException('Perfil não autorizado para a extensão.');
    }
    // Contas do piloto usam o pareamento pelo painel, nunca a senha na extensão.
    if (await this.protecao.contaStaffExigida(result.id, result.role)) {
      throw new ForbiddenException({
        code: 'LOGIN_EXTENSAO_NAO_PERMITIDO',
        message: 'Esta conta deve autorizar a extensão pelo painel.',
      });
    }

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await this.authService.createSession({
      id: randomBytes(16).toString('hex'),
      token,
      userId: result.id,
      expiresAt,
      ipAddress: req.ip ?? req.socket.remoteAddress ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });

    this.logger.info('extension_user_login', {
      userId: result.id,
      role: result.role,
    });

    return {
      user: {
        id: result.id,
        name: result.name,
        email: result.email,
        role: result.role,
      },
      session: { token, expiresAt: expiresAt.toISOString() },
    };
  }

  @Post('logout')
  @ExtensionAccess()
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('session-token')
  @ApiOperation({
    summary: 'Logout',
    description: 'Invalida a sessão atual e remove o cookie de sessão.',
  })
  @ApiResponse({ status: 200, description: 'Logout realizado com sucesso.' })
  async logout(
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const credential = this.sessionTokenService.extractCredential(req);
    if (credential) {
      const decision = await this.authService.authorizeRequest(credential, req);
      if (decision.ok && decision.session.tipo !== 'LEGADA') {
        // Só a sessão apresentada; as EXTENSAO da origem caem por cascade.
        await this.authService.revokeSessionById(decision.session.id);
      } else if (decision.ok || decision.status === 401) {
        await this.authService.revokeSession(credential.token);
      } else {
        // Origem não autorizada: não revoga nem limpa nada.
        throw new ForbiddenException({
          code: decision.code,
          message: decision.message,
        });
      }
    }

    // Clear the session cookie
    this.clearSessionCookie(res);

    return { success: true };
  }

  @Get('session')
  @ExtensionAccess()
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('session-token')
  @ApiOperation({
    summary: 'Obter sessão atual',
    description:
      'Retorna os dados do usuário autenticado. Retorna null se não houver sessão válida.',
  })
  @ApiResponse({ status: 200, description: 'Dados da sessão ou null.' })
  async getSession(@Req() req: AuthorizedRequest) {
    const credential = this.sessionTokenService.extractCredential(req);
    const decision = await this.authService.authorizeRequest(credential, req);
    if (!decision.ok) {
      return { session: null, user: null };
    }
    const user = decision.user;

    // Include primeiroLogin + suspenso flags for CLIENTE users
    const isCliente = user.role === 'CLIENTE';
    const primeiroLogin = isCliente
      ? await this.clientesService.isFirstLogin(user.id)
      : undefined;
    const suspenso = isCliente
      ? await this.clientesService.isClientSuspended(user.id)
      : undefined;

    return {
      session: { active: true },
      features: { extensionPaymentDate: true, extensionPaidGuideReceipt: true },
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        ...(primeiroLogin !== undefined && { primeiroLogin }),
        ...(suspenso !== undefined && { suspenso }),
      },
    };
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  @ApiBearerAuth('session-token')
  @ApiOperation({
    summary: 'Alterar senha',
    description:
      'Altera a senha do usuário autenticado. Requer senha atual para confirmação.',
  })
  @ApiBody({ type: ChangePasswordDto })
  @ApiResponse({ status: 200, description: 'Senha alterada com sucesso.' })
  @ApiResponse({
    status: 400,
    description: 'Senha atual incorreta ou nova senha inválida.',
  })
  @ApiResponse({ status: 401, description: 'Não autorizado.' })
  @ApiResponse({ status: 429, description: 'Rate limit excedido.' })
  async changePassword(
    @Body() body: ChangePasswordDto,
    @CurrentUser() currentUser: CurrentUserType,
  ) {
    if (!body.currentPassword || !body.newPassword) {
      throw new BadRequestException(
        'Senha atual e nova senha são obrigatórias.',
      );
    }

    if (body.newPassword.length < 6) {
      throw new BadRequestException(
        'A nova senha deve ter pelo menos 6 caracteres.',
      );
    }

    if (body.currentPassword === body.newPassword) {
      throw new BadRequestException(
        'A nova senha deve ser diferente da senha atual.',
      );
    }

    await this.rateLimit.consume({
      key: `change-password:${currentUser.id}`,
      limit: 5,
      windowMs: 60_000,
    });

    const result = await this.authService.changePassword({
      userId: currentUser.id,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
    });

    if (!result.ok) {
      throw new BadRequestException('Senha atual incorreta.');
    }

    return { success: true, message: 'Senha alterada com sucesso.' };
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Solicitar redefinição de senha',
    description:
      'Envia um e-mail com link para redefinir a senha. Sempre retorna sucesso para não expor se o e-mail existe.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email'],
      properties: {
        email: { type: 'string', description: 'E-mail cadastrado do usuário' },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Se o e-mail existir, um link será enviado.',
  })
  @ApiResponse({ status: 429, description: 'Rate limit excedido.' })
  async forgotPassword(@Body() body: { email: string }) {
    const email = body.email?.trim().toLowerCase();
    if (!email) {
      throw new BadRequestException('E-mail é obrigatório.');
    }

    await this.rateLimit.consume({
      key: `forgot-password:${email}`,
      limit: 3,
      windowMs: 300_000, // 3 attempts per 5 minutes
    });

    // Generate token and send email (never reveal if user exists)
    const result = await this.authService.createPasswordResetToken(email);

    if (result) {
      const appUrl = this.configService.getOrThrow<string>('APP_URL');
      const resetLink = `${appUrl}/redefinir-senha?token=${result.token}`;

      // For @kontabb.local users (CLIENTE role), resolve the real email
      // from the clientes table instead of sending to the non-routable address.
      let deliveryEmail = email;
      if (email.endsWith('@kontabb.local')) {
        // Suspended clients do not receive any e-mail notifications.
        const suspended = await this.clientesService.isClientSuspended(
          result.userId,
        );
        if (suspended) {
          this.logger.warn('password_reset_client_suspended', {
            email,
            userId: result.userId,
          });
          return {
            success: true,
            message:
              'Se o e-mail estiver cadastrado, você receberá um link para redefinir sua senha.',
          };
        }
        const realEmail = await this.clientesService.getClientEmailByUserId(
          result.userId,
        );
        if (realEmail) {
          deliveryEmail = realEmail;
        } else {
          // No real email found — skip sending (cannot deliver)
          this.logger.warn('password_reset_no_client_email', {
            email,
            userId: result.userId,
          });
          return {
            success: true,
            message:
              'Se o e-mail estiver cadastrado, você receberá um link para redefinir sua senha.',
          };
        }
      }

      await this.mailService.sendPasswordResetEmail({
        to: deliveryEmail,
        resetLink,
      });
      this.logger.info('password_reset_requested', {
        email,
        deliveryEmail,
      });
    }

    return {
      success: true,
      message:
        'Se o e-mail estiver cadastrado, você receberá um link para redefinir sua senha.',
    };
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Redefinir senha com token',
    description:
      'Redefine a senha usando o token recebido por e-mail. O token expira em 1 hora.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['token', 'newPassword'],
      properties: {
        token: {
          type: 'string',
          description: 'Token de redefinição recebido por e-mail',
        },
        newPassword: {
          type: 'string',
          description: 'Nova senha (mín 6 caracteres)',
        },
      },
    },
  })
  @ApiResponse({ status: 200, description: 'Senha redefinida com sucesso.' })
  @ApiResponse({
    status: 400,
    description: 'Token inválido, expirado ou senha fraca.',
  })
  @ApiResponse({ status: 429, description: 'Rate limit excedido.' })
  async resetPassword(@Body() body: { token: string; newPassword: string }) {
    const { token, newPassword } = body;

    if (!token || !newPassword) {
      throw new BadRequestException('Token e nova senha são obrigatórios.');
    }

    if (newPassword.length < 6) {
      throw new BadRequestException(
        'A nova senha deve ter pelo menos 6 caracteres.',
      );
    }

    await this.rateLimit.consume({
      key: `reset-password:${token.slice(0, 8)}`,
      limit: 5,
      windowMs: 300_000,
    });

    const result = await this.authService.resetPasswordWithToken(
      token,
      newPassword,
    );

    if (!result.ok) {
      throw new BadRequestException(
        'Token inválido ou expirado. Solicite um novo link.',
      );
    }

    this.logger.info('password_reset_completed', { userId: result.userId });

    return {
      success: true,
      message: 'Senha redefinida com sucesso. Faça login com a nova senha.',
    };
  }

  private signSessionToken(token: string): string {
    const signature = createHmac('sha256', this.secret)
      .update(token)
      .digest('base64');
    return `${token}.${signature}`;
  }

  private setSessionCookie(
    res: Response,
    signedToken: string,
    expiresAt: Date,
  ): void {
    const cookieName = this.isProduction
      ? '__Secure-better-auth.session_token'
      : 'better-auth.session_token';

    res.cookie(cookieName, signedToken, {
      httpOnly: true,
      secure: this.isProduction,
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
    });
  }

  private clearSessionCookie(res: Response): void {
    const cookieNames = [
      'better-auth.session_token',
      '__Secure-better-auth.session_token',
    ];
    for (const name of cookieNames) {
      res.clearCookie(name, { path: '/' });
    }
  }
}
