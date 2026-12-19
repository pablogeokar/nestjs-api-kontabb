import type { EstadoCliente } from './cliente-acesso';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq, and, or, gt } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { randomBytes, scrypt, timingSafeEqual } from 'crypto';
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
import {
  StaffSecurityService,
  RESET_PREFIX,
  type DbTransaction,
} from './staff-security.service';
import {
  deviceSecretFor,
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
  async getClientPreviewUser(
    clientId: string,
  ): Promise<(CurrentUser & EstadoCliente) | null> {
    const [row] = await this.database.db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        suspenso: clientes.suspenso,
        primeiroLogin: clientes.primeiroLogin,
      })
      .from(clientes)
      .innerJoin(user, eq(clientes.userId, user.id))
      .where(and(eq(clientes.id, clientId), eq(user.role, 'CLIENTE')))
      .limit(1);

    return row ? { ...row, role: 'CLIENTE' } : null;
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
    const decision = evaluateSession(row, {
      now: new Date(),
      transport: credential.transport,
      ambiguous: credential.ambiguous,
      deviceSecret: row
        ? deviceSecretFor(cookies, this.isProduction, row.userId)
        : null,
      enforced: row ? this.devicePolicy.isEnforced(row.userId) : false,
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
        suspenso: clientes.suspenso,
        primeiroLogin: clientes.primeiroLogin,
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
    if (!decision.ok || decision.session.tipo === 'EXTENSAO') return null;
    if (
      decision.user.role === 'CLIENTE' &&
      (!decision.cliente ||
        decision.cliente.primeiroLogin ||
        decision.cliente.suspenso)
    )
      return null;
    return decision.user;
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
    versaoSeguranca: number;
  } | null> {
    const result = await this.database.db
      .select({
        userId: user.id,
        userName: user.name,
        userEmail: user.email,
        userRole: user.role,
        password: account.password,
        versao: usuariosSeguranca.versaoSeguranca,
      })
      .from(user)
      .innerJoin(
        account,
        and(eq(account.userId, user.id), eq(account.providerId, 'credential')),
      )
      .leftJoin(usuariosSeguranca, eq(usuariosSeguranca.userId, user.id))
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
      versaoSeguranca: row.versao ?? 1,
    };
  }

  /**
   * Create a new session in the database.
   */
  async createSession(
    input: {
      id: string;
      token: string;
      userId: string;
      expiresAt: Date;
      ipAddress: string | null;
      userAgent: string | null;
    },
    versaoEsperada: number,
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const estado = await this.staffSecurity.travar(tx, input.userId);
      if (estado?.versaoSeguranca !== versaoEsperada)
        throw new UnauthorizedException('Faça login novamente.');
      await tx.insert(session).values(input);
    });
  }

  async invalidateAccountAccess(tx: DbTransaction, userId: string) {
    await this.staffSecurity.bumpVersion(tx, userId);
    await this.staffSecurity.invalidateStaffSessions(tx, userId, {
      revokeBrowsers: false,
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
    const oldHash = acc.password;
    return this.database.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(account)
        .set({ password: newHash, updatedAt: new Date() })
        .where(
          and(
            eq(account.userId, input.userId),
            eq(account.providerId, 'credential'),
            eq(account.password, oldHash),
          ),
        )
        .returning({ id: account.id });
      if (!updated) return { ok: false };
      await this.invalidateAccountAccess(tx, input.userId);
      return { ok: true };
    });
  }

  /**
   * Hash password using scrypt (compatible with better-auth).
   * Format: "salt:derivedKey" where salt is 16 random bytes hex-encoded,
   * and derivedKey is 64 bytes hex-encoded.
   * Parameters: N=16384, r=16, p=1.
   */
  async hashPassword(password: string): Promise<string> {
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
      .select({ id: user.id, role: user.role, suspenso: clientes.suspenso })
      .from(user)
      .leftJoin(clientes, eq(clientes.userId, user.id))
      .where(eq(user.email, email))
      .limit(1);

    if (
      !existingUser ||
      (existingUser.role === 'CLIENTE' && existingUser.suspenso !== false)
    )
      return null;

    const token = randomBytes(32).toString('base64url');
    const id = randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    const value = sha256Hex(token);
    await this.database.db
      .insert(verification)
      .values({
        id,
        identifier: RESET_PREFIX + existingUser.id,
        value,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: verification.identifier,
        set: { value, expiresAt, updatedAt: new Date() },
      });
    return { token, userId: existingUser.id };
  }

  /** Leitura barata antes do scrypt. O DELETE condicional decide o único vencedor. */
  async resetPasswordWithToken(
    token: string,
    newPassword: string,
  ): Promise<{ ok: boolean; userId?: string }> {
    const digest = sha256Hex(token);
    const [record] = await this.database.db
      .select({ identifier: verification.identifier })
      .from(verification)
      .where(
        and(
          eq(verification.value, digest),
          gt(verification.expiresAt, new Date()),
        ),
      )
      .limit(1);
    if (!record?.identifier.startsWith(RESET_PREFIX)) return { ok: false };
    const userId = record.identifier.slice(RESET_PREFIX.length);
    const password = await this.hashPassword(newPassword);
    return this.database.db.transaction(async (tx) => {
      const [credencial] = await tx
        .select({ id: account.id })
        .from(account)
        .where(
          and(eq(account.userId, userId), eq(account.providerId, 'credential')),
        )
        .for('update');
      if (!credencial) return { ok: false };
      const estado = await this.staffSecurity.travar(tx, userId);
      if (!estado) return { ok: false };
      const [consumido] = await tx
        .delete(verification)
        .where(
          and(
            eq(verification.identifier, record.identifier),
            eq(verification.value, digest),
            gt(verification.expiresAt, new Date()),
          ),
        )
        .returning({ id: verification.id });
      if (!consumido) return { ok: false };
      await tx
        .update(account)
        .set({ password, updatedAt: new Date() })
        .where(eq(account.id, credencial.id));
      await this.staffSecurity.bumpVersion(tx, userId);
      await this.staffSecurity.invalidateStaffSessions(tx, userId, {
        revokeBrowsers: true,
        motivo: 'SENHA_REDEFINIDA',
      });
      return { ok: true, userId };
    });
  }
}
