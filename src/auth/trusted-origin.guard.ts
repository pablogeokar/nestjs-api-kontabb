import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { buildTrustedOrigins } from '../common/trusted-origins';
import { isRequestOriginAllowed } from './session-policy';

export const TRUSTED_ORIGIN_KEY = 'trustedOriginOnly';

/**
 * Marca endpoints de login, ativação e pareamento: exigem origem confiável em
 * qualquer método. A mutação por cookie WEB_STAFF é tratada dentro da política.
 */
export const TrustedOriginOnly = () => SetMetadata(TRUSTED_ORIGIN_KEY, true);

/** Aplicado só às rotas marcadas com @TrustedOriginOnly(); não é global. */
@Injectable()
export class TrustedOriginGuard implements CanActivate {
  private readonly trustedOrigins: string[];

  constructor(
    config: ConfigService,
    private readonly reflector: Reflector,
  ) {
    this.trustedOrigins = buildTrustedOrigins({
      appUrl: config.get<string>('APP_URL') ?? '',
      isProduction: config.get<string>('NODE_ENV') === 'production',
    });
  }

  canActivate(context: ExecutionContext): boolean {
    const marcado = this.reflector.getAllAndOverride<boolean | undefined>(
      TRUSTED_ORIGIN_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!marcado) return true;
    const request = context.switchToHttp().getRequest<Request>();
    if (!isRequestOriginAllowed(request, this.trustedOrigins)) {
      throw new ForbiddenException({
        code: 'ORIGEM_NAO_AUTORIZADA',
        message: 'Origem não autorizada.',
      });
    }
    return true;
  }
}
