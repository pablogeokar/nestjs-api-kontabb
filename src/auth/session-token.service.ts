import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { verifyBetterAuthSessionCookie } from './session-token';

const SESSION_COOKIE_NAMES = [
  'better-auth.session_token',
  '__Secure-better-auth.session_token',
] as const;

export type SessionTransport = 'cookie' | 'bearer';

export interface SessionCredential {
  token: string;
  transport: SessionTransport;
  /** Há cookie de sessão válido e Bearer ao mesmo tempo. */
  ambiguous: boolean;
}

@Injectable()
export class SessionTokenService {
  private readonly secret: string;

  constructor(configService: ConfigService) {
    this.secret = configService.getOrThrow<string>('BETTER_AUTH_SECRET');
  }

  /** Precedência legada (Bearer antes do cookie), sem informar o transporte. */
  extract(request: Request): string | null {
    return this.extractCredential(request)?.token ?? null;
  }

  /**
   * Credencial apresentada com o transporte e o sinal de ambiguidade. Mantém a
   * precedência legada (Bearer antes do cookie); a política decide se a
   * ambiguidade é recusada.
   */
  extractCredential(request: Request): SessionCredential | null {
    const bearerToken = this.extractBearerToken(request);
    const cookieToken = this.extractCookieToken(request);
    if (bearerToken) {
      return {
        token: bearerToken,
        transport: 'bearer',
        ambiguous: cookieToken !== null,
      };
    }
    if (cookieToken) {
      return { token: cookieToken, transport: 'cookie', ambiguous: false };
    }
    return null;
  }

  private extractCookieToken(request: Request): string | null {
    const cookies = (request.cookies ?? {}) as Record<string, unknown>;
    for (const cookieName of SESSION_COOKIE_NAMES) {
      const cookieValue = cookies[cookieName];
      if (typeof cookieValue !== 'string' || !cookieValue) continue;
      const token = verifyBetterAuthSessionCookie(cookieValue, this.secret);
      if (token) return token;
    }
    return null;
  }

  private extractBearerToken(request: Request): string | null {
    const authorization = request.headers.authorization;
    if (!authorization) return null;
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();
    // Bearer authentication intentionally accepts the raw database session
    // token. Browser authentication must use a signed Better Auth cookie.
    return token || null;
  }
}
