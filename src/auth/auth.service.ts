import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { randomBytes } from 'crypto';
import type { Request } from 'express';
import { DatabaseService } from '../database/database.service';
import {
  account,
  clientes,
  navegadoresAutorizados,
  session,
  user,
  usuariosSeguranca,
  verification,
} from '../database/schema';
import type { CurrentUser, UserRole } from '../common/types';
import { buildTrustedOrigins } from '../common/trusted-origins';
import { sha256Hex } from './security-tokens';
import type { SessionCredential } from './session-token.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffSecurityService } from './staff-security.service';
import {
  deviceCookieName,
  evaluateSession,
  HTTP_METHODS_SEGUROS,
  isRequestOriginAllowed,
  requestOriginFailure,
  type PolicyDecision,
  type SessionRow,
} from './session-policy';

/** Request com a decisão de autorização cacheada para reuso entre guards. */
export type AuthorizedRequest = Request & {
  user?: CurrentUser;
  authDecision?: PolicyDecision;
};

@Injectable()
export class AuthService {
  private readonly isProduction: boolean;
  private readonly trustedOrigins: string[];

  constructor(
    private readonly database: DatabaseService,
    private readonly config: ConfigService,
    private readonly devicePolicy: StaffDevicePolicyConfig,
    private readonly staffSecurity: StaffSecurityService,
  ) {
    this.isProduction = this.config.get<string>('NODE_ENV') === 'production';
    this.trustedOrigins = buildTrustedOrigins({
      appUrl: this.config.get<string>('APP_URL') ?? '',
      isProduction: this.isProduction,
    });
  }

  /** Resolves the client identity used by an authenticated staff preview. */
  async getClientPreviewUser(clientId: string): Promise<CurrentUser | null> {
    const [row] = await this.database.db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      })
      .from(clientes)
      .innerJoin(user, eq(clientes.userId, user.id))
      .where(and(eq(clientes.id, clientId), eq(user.role, 'CLIENTE')))
      .limit(1);

    return row
      ? { id: row.id, name: row.name, email: row.email, role: 'CLIENTE' }
      : null;
  }

  /**
   * Política única de autorização de sessão (guard e GET /auth/session).
   * Faz uma consulta, aplica as regras de tipo, transporte, navegador, versão
   * e sessão de origem, e guarda a decisão em `request` para reuso por mais de
   * um guard.
   */
  async authorizeRequest(
    credential: SessionCredential | null,
    request: AuthorizedRequest,
  ): Promise<PolicyDecision> {
    if (request.authDecision) return request.authDecision;
    const decision = await this.decide(credential, request);
    request.authDecision = decision;
    return decision;
  }

  private async decide(
    credential: SessionCredential | null,
    request: AuthorizedRequest,
  ): Promise<PolicyDecision> {
    if (!credential) {
      return {
        ok: false,
        status: 401,
        code: 'SESSAO_INVALIDA',
        message: 'Não autorizado.',
      };
    }
    const row = await this.findSessionRow(credential.token);
    const cookies = (request.cookies ?? {}) as Record<string, unknown>;
    const device = cookies[deviceCookieName(this.isProduction)];
    const decision = evaluateSession(row, {
      now: new Date(),
      transport: credential.transport,
      ambiguous: credential.ambiguous,
      deviceSecret: typeof device === 'string' && device ? device : null,
      enforced: row ? this.devicePolicy.isEnforced(row.userId) : false,
      clienteProtecaoHabilitada: this.devicePolicy.clienteProtecaoHabilitada,
    });
    if (
      decision.ok &&
      (decision.session.tipo === 'WEB_STAFF' ||
        decision.session.tipo === 'WEB_CLIENTE') &&
      !(HTTP_METHODS_SEGUROS as readonly string[]).includes(request.method) &&
      !isRequestOriginAllowed(request, this.trustedOrigins)
    ) {
      return requestOriginFailure();
    }
    return decision;
  }

  private async findSessionRow(rawToken: string): Promise<SessionRow | null> {
    const origem = alias(session, 'sessao_origem');
    const [row] = await this.database.db
      .select({
        sessionId: session.id,
        tipo: session.tipo,
        userId: session.userId,
        userName: user.name,
        userEmail: user.email,
        userRole: user.role,
        expiresAt: session.expiresAt,
        navegadorId: session.navegadorId,
        versaoSeguranca: session.versaoSeguranca,
        mfaConfirmadoEm: session.mfaConfirmadoEm,
        sessaoOrigemId: session.sessaoOrigemId,
        versaoAtual: usuariosSeguranca.versaoSeguranca,
        totpAtivadoEm: usuariosSeguranca.totpAtivadoEm,
        exigidaEm: usuariosSeguranca.protecaoExigidaEm,
        empresaObrigatoria: clientes.protecaoObrigatoria,
        navId: navegadoresAutorizados.id,
        navUserId: navegadoresAutorizados.userId,
        navSegredoHash: navegadoresAutorizados.segredoHash,
        navExpiraEm: navegadoresAutorizados.expiraEm,
        navRevogadoEm: navegadoresAutorizados.revogadoEm,
        origId: origem.id,
        origTipo: origem.tipo,
        origUserId: origem.userId,
        origExpiresAt: origem.expiresAt,
        origNavegadorId: origem.navegadorId,
        origVersaoSeguranca: origem.versaoSeguranca,
      })
      .from(session)
      .innerJoin(user, eq(session.userId, user.id))
      .leftJoin(usuariosSeguranca, eq(usuariosSeguranca.userId, user.id))
      .leftJoin(clientes, eq(clientes.userId, user.id))
      .leftJoin(
        navegadoresAutorizados,
        eq(navegadoresAutorizados.id, session.navegadorId),
      )
      .leftJoin(origem, eq(origem.id, session.sessaoOrigemId))
      .where(
        or(
          eq(session.token, rawToken),
          eq(session.tokenHash, sha256Hex(rawToken)),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * Adaptador legado: valida só o token (sem cookie de navegador nem
   * request). Sessões que exigem cookie de navegador nunca passam aqui.
   */
  async validateSession(token: string): Promise<CurrentUser | null> {
    if (!token) return null;
    const request = {
      headers: {},
      cookies: {},
      method: 'GET',
    } as unknown as AuthorizedRequest;
    const decision = await this.authorizeRequest(
      { token, transport: 'bearer', ambiguous: false },
      request,
    );
    return decision.ok ? decision.user : null;
  }

  /**
   * Authenticate a user with email and password.
   * Returns the user record if credentials are valid, null otherwise.
   */
  async authenticateUser(
    email: string,
    password: string,
  ): Promise<{
    id: string;
    name: string;
    email: string;
    role: UserRole;
  } | null> {
    const result = await this.database.db
      .select({
        userId: user.id,
        userName: user.name,
        userEmail: user.email,
        userRole: user.role,
        password: account.password,
      })
      .from(user)
      .innerJoin(
        account,
        and(eq(account.userId, user.id), eq(account.providerId, 'credential')),
      )
      .where(eq(user.email, email))
      .limit(1);

    const row = result[0];
    if (!row?.password) return null;

    const valid = await this.verifyPassword(password, row.password);
    if (!valid) return null;

    return {
      id: row.userId,
      name: row.userName,
      email: row.userEmail,
      role: row.userRole as UserRole,
    };
  }

  /**
   * Create a new session in the database.
   */
  async createSession(input: {
    id: string;
    token: string;
    userId: string;
    expiresAt: Date;
    ipAddress: string | null;
    userAgent: string | null;
  }): Promise<void> {
    await this.database.db.insert(session).values({
      id: input.id,
      token: input.token,
      userId: input.userId,
      expiresAt: input.expiresAt,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
  }

  /**
   * Revoke (delete) only the session presented, by raw token or token hash.
   */
  async revokeSession(token: string): Promise<void> {
    await this.database.db
      .delete(session)
      .where(
        or(eq(session.token, token), eq(session.tokenHash, sha256Hex(token))),
      );
  }

  /** Revoga uma sessão de tipo novo por id (EXTENSAO da origem caem em cascade). */
  async revokeSessionById(sessionId: string): Promise<void> {
    await this.database.db.delete(session).where(eq(session.id, sessionId));
  }

  /**
   * Change a user's password after verifying the current one.
   */
  async changePassword(input: {
    userId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<{ ok: boolean }> {
    const [acc] = await this.database.db
      .select({ password: account.password })
      .from(account)
      .where(
        and(
          eq(account.userId, input.userId),
          eq(account.providerId, 'credential'),
        ),
      )
      .limit(1);

    if (!acc?.password) return { ok: false };

    const valid = await this.verifyPassword(
      input.currentPassword,
      acc.password,
    );
    if (!valid) return { ok: false };

    const newHash = await this.hashPassword(input.newPassword);
    await this.database.db.transaction(async (tx) => {
      await tx
        .update(account)
        .set({ password: newHash, updatedAt: new Date() })
        .where(
          and(
            eq(account.userId, input.userId),
            eq(account.providerId, 'credential'),
          ),
        );
      // Mesma transação: sessões de tipos novos caem; TOTP e navegadores ficam.
      await this.staffSecurity.bumpVersion(tx, input.userId);
      await this.staffSecurity.invalidateStaffSessions(tx, input.userId, {
        revokeBrowsers: false,
      });
    });
    return { ok: true };
  }

  /**
   * Hash password using scrypt (compatible with better-auth).
   * Format: "salt:derivedKey" where salt is 16 random bytes hex-encoded,
   * and derivedKey is 64 bytes hex-encoded.
   * Parameters: N=16384, r=16, p=1.
   */
  async hashPassword(password: string): Promise<string> {
    const { scrypt, randomBytes } = await import('crypto');
    return new Promise((resolve, reject) => {
      const salt = randomBytes(16).toString('hex');
      scrypt(
        password.normalize('NFKC'),
        salt,
        64,
        { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 },
        (err, key) => {
          if (err) reject(err);
          else resolve(`${salt}:${key.toString('hex')}`);
        },
      );
    });
  }

  /**
   * Verify password against hash.
   * Supports both scrypt format ("salt:hash") from better-auth
   * and bcrypt format ("$2b$..." or "$2a$...") for backward compatibility.
   */
  async verifyPassword(password: string, hash: string): Promise<boolean> {
    // Detect bcrypt hashes (start with $2a$ or $2b$)
    if (hash.startsWith('$2a$') || hash.startsWith('$2b$')) {
      const bcrypt = await import('bcrypt');
      return bcrypt.compare(password, hash);
    }

    // scrypt format: "salt:derivedKeyHex"
    const separatorIndex = hash.indexOf(':');
    if (separatorIndex === -1) return false;

    const salt = hash.slice(0, separatorIndex);
    const storedKey = hash.slice(separatorIndex + 1);

    const { scrypt, timingSafeEqual } = await import('crypto');
    return new Promise((resolve, reject) => {
      scrypt(
        password.normalize('NFKC'),
        salt,
        64,
        { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 },
        (err, derivedKey) => {
          if (err) {
            reject(err);
            return;
          }
          const storedBuffer = Buffer.from(storedKey, 'hex');
          if (storedBuffer.length !== derivedKey.length) {
            resolve(false);
            return;
          }
          resolve(timingSafeEqual(derivedKey, storedBuffer));
        },
      );
    });
  }

  /**
   * Create a password reset token for the given email.
   * Returns the token and userId if the user exists, null otherwise.
   * Token expires in 1 hour.
   */
  async createPasswordResetToken(
    email: string,
  ): Promise<{ token: string; userId: string } | null> {
    const [existingUser] = await this.database.db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email))
      .limit(1);

    if (!existingUser) return null;

    const token = randomBytes(32).toString('base64url');
    const id = randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Delete any existing reset tokens for this email
    await this.database.db
      .delete(verification)
      .where(eq(verification.identifier, `password-reset:${email}`));

    // Create new token
    await this.database.db.insert(verification).values({
      id,
      identifier: `password-reset:${email}`,
      value: token,
      expiresAt,
    });

    return { token, userId: existingUser.id };
  }

  /**
   * Reset password using a valid reset token.
   * Deletes the token after use.
   */
  async resetPasswordWithToken(
    token: string,
    newPassword: string,
  ): Promise<{ ok: boolean; userId?: string }> {
    const now = new Date();
    const [record] = await this.database.db
      .select({
        id: verification.id,
        identifier: verification.identifier,
        expiresAt: verification.expiresAt,
      })
      .from(verification)
      .where(eq(verification.value, token))
      .limit(1);

    if (!record) return { ok: false };

    // Check expiration
    if (record.expiresAt < now) {
      await this.database.db
        .delete(verification)
        .where(eq(verification.id, record.id));
      return { ok: false };
    }

    // Extract email from identifier (format: "password-reset:email@example.com")
    const prefix = 'password-reset:';
    if (!record.identifier.startsWith(prefix)) return { ok: false };
    const email = record.identifier.slice(prefix.length);

    // Find the user
    const [existingUser] = await this.database.db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email))
      .limit(1);

    if (!existingUser) return { ok: false };

    // Update password
    const newHash = await this.hashPassword(newPassword);
    await this.database.db.transaction(async (tx) => {
      await tx
        .update(account)
        .set({ password: newHash, updatedAt: new Date() })
        .where(
          and(
            eq(account.userId, existingUser.id),
            eq(account.providerId, 'credential'),
          ),
        );
      // Redefinição por e-mail: invalida também os navegadores; TOTP preservado.
      await this.staffSecurity.bumpVersion(tx, existingUser.id);
      await this.staffSecurity.invalidateStaffSessions(tx, existingUser.id, {
        revokeBrowsers: true,
        motivo: 'SENHA_REDEFINIDA',
      });
      // Delete the used token
      await tx.delete(verification).where(eq(verification.id, record.id));
    });
    return { ok: true, userId: existingUser.id };
  }
}
