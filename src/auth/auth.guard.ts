import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { exigirAcessoCliente, PRIMEIRO_ACESSO } from './cliente-acesso';
import { Reflector } from '@nestjs/core';
import { AuthService, type AuthorizedRequest } from './auth.service';
import { EXTENSION_ACCESS_KEY } from './extension-access.decorator';
import { RECENT_MFA_KEY, RECENT_MFA_WINDOW_MS } from './recent-mfa.decorator';
import { ROLES_KEY } from './roles.decorator';
import type { CurrentUser, UserRole } from '../common/types';
import { AppLogger } from '../common/logger.service';
import { SessionTokenService } from './session-token.service';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly authService: AuthService,
    private readonly reflector: Reflector,
    private readonly sessionTokenService: SessionTokenService,
    private readonly logger: AppLogger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthorizedRequest>();
    const credential = this.sessionTokenService.extractCredential(request);
    // A política de sessão vem antes de qualquer troca de contexto (prévia).
    const decision = await this.authService.authorizeRequest(
      credential,
      request,
    );
    if (!decision.ok) {
      const body = { code: decision.code, message: decision.message };
      throw decision.status === 403
        ? new ForbiddenException(body)
        : new UnauthorizedException(body);
    }
    const authSession = decision.session;
    let user: CurrentUser = decision.user;

    if (user.role === 'CLIENTE') {
      exigirAcessoCliente(
        decision.cliente,
        this.reflector.getAllAndOverride<boolean>(PRIMEIRO_ACESSO, [
          context.getHandler(),
        ]),
      );
    }

    const isExtension = authSession.tipo === 'EXTENSAO';
    if (isExtension) {
      const allowed = this.reflector.getAllAndOverride<boolean | undefined>(
        EXTENSION_ACCESS_KEY,
        [context.getHandler(), context.getClass()],
      );
      if (!allowed) {
        throw new ForbiddenException({
          code: 'EXTENSAO_ROTA_NAO_PERMITIDA',
          message: 'Rota não permitida para a extensão.',
        });
      }
    }

    const previewClientId = request.headers?.['x-client-preview-id'];
    if (previewClientId !== undefined) {
      if (isExtension) {
        throw new ForbiddenException({
          code: 'SEM_PERMISSAO',
          message: 'Prévia do cliente não autorizada.',
        });
      }
      const path = request.path ?? '';
      const isClientRoute = /^\/api\/(cliente|fiscal|guias|rh)(\/|$)/.test(
        path,
      );
      if (
        typeof previewClientId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          previewClientId,
        ) ||
        !isClientRoute ||
        (user.role !== 'ADMIN' && user.role !== 'COLABORADOR')
      ) {
        throw new ForbiddenException('Prévia do cliente não autorizada.');
      }

      const previewUser =
        await this.authService.getClientPreviewUser(previewClientId);
      if (!previewUser) {
        throw new ForbiddenException('Cliente indisponível para prévia.');
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        this.logger.info('client_preview_write_denied', {
          userId: user.id,
          entityType: 'cliente',
          entityId: previewClientId,
          operation: request.method,
        });
        throw new ForbiddenException({
          code: 'PREVIA_SOMENTE_LEITURA',
          message: 'A prévia permite apenas consultas.',
        });
      }
      exigirAcessoCliente(previewUser);
      user = {
        id: previewUser.id,
        email: previewUser.email,
        name: previewUser.name,
        role: 'CLIENTE',
        impersonatedBy: user.id,
      };
    }

    // Check roles if specified
    const requiredRoles = this.reflector.getAllAndOverride<
      UserRole[] | undefined
    >(ROLES_KEY, [context.getHandler(), context.getClass()]);

    if (requiredRoles && requiredRoles.length > 0) {
      if (!requiredRoles.includes(user.role)) {
        throw new ForbiddenException({
          code: 'SEM_PERMISSAO',
          message: 'Sem permissão.',
        });
      }
    }

    const requiresRecentMfa = this.reflector.getAllAndOverride<
      boolean | undefined
    >(RECENT_MFA_KEY, [context.getHandler(), context.getClass()]);
    if (requiresRecentMfa) {
      const confirmedAt = authSession.mfaConfirmadoEm?.getTime();
      if (
        confirmedAt === undefined ||
        Date.now() - confirmedAt > RECENT_MFA_WINDOW_MS
      ) {
        throw new ForbiddenException({
          code: 'MFA_RECENTE_NECESSARIO',
          message: 'Confirme o código do autenticador para continuar.',
        });
      }
    }

    request.user = user;
    return true;
  }
}
