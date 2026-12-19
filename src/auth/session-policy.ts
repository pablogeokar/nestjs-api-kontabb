import type { EstadoCliente } from './cliente-acesso';
import type { Request } from 'express';
import { safeEqual, sha256Hex } from './security-tokens';
import type { SessionTransport } from './session-token.service';
import type { CurrentUser, UserRole } from '../common/types';

export type SessionTipo = 'LEGADA' | 'WEB_STAFF' | 'WEB_CLIENTE' | 'EXTENSAO';

export type PolicyErrorCode =
  | 'SESSAO_INVALIDA'
  | 'NAVEGADOR_INVALIDO'
  | 'SESSAO_LEGADA_NAO_PERMITIDA'
  | 'CREDENCIAL_AMBIGUA'
  | 'ORIGEM_NAO_AUTORIZADA';

export interface PolicyFailure {
  ok: false;
  status: 401 | 403;
  code: PolicyErrorCode;
  message: string;
}

export interface AuthorizedSession {
  id: string;
  tipo: SessionTipo;
  transport: SessionTransport;
  navegadorId: string | null;
  mfaConfirmadoEm: Date | null;
}

export interface PolicySuccess {
  ok: true;
  user: CurrentUser;
  session: AuthorizedSession;
  cliente: EstadoCliente | null;
}

export type PolicyDecision = PolicySuccess | PolicyFailure;

/** Resultado da consulta única session ⟕ user ⟕ segurança ⟕ navegador ⟕ origem. */
export interface SessionRow {
  sessionId: string;
  tipo: string;
  userId: string;
  userName: string;
  userEmail: string;
  userRole: string;
  expiresAt: Date;
  navegadorId: string | null;
  versaoSeguranca: number | null;
  mfaConfirmadoEm: Date | null;
  sessaoOrigemId: string | null;
  /** usuarios_seguranca.versao_seguranca; null (sem linha) equivale a 1. */
  versaoAtual: number | null;
  /** usuarios_seguranca.totp_ativado_em: autenticador ativo. */
  totpAtivadoEm: Date | null;
  /** usuarios_seguranca.protecao_exigida_em: habilitação presencial do staff. */
  exigidaEm: Date | null;
  /** clientes.protecao_obrigatoria da empresa do usuário; null = sem empresa. */
  empresaObrigatoria: boolean | null;
  suspenso: boolean | null;
  primeiroLogin: boolean | null;
  navId: string | null;
  navUserId: string | null;
  navSegredoHash: string | null;
  navExpiraEm: Date | null;
  navRevogadoEm: Date | null;
  origId: string | null;
  origTipo: string | null;
  origUserId: string | null;
  origExpiresAt: Date | null;
  origNavegadorId: string | null;
  origVersaoSeguranca: number | null;
}

export interface PolicyInput {
  now: Date;
  transport: SessionTransport;
  ambiguous: boolean;
  /** Valor do cookie de navegador (segredo cru), se presente. */
  deviceSecret: string | null;
  /** Exigência de navegador por configuração (piloto ou enforce-all). */
  enforced: boolean;
}

const MENSAGEM_SESSAO = 'Sessão inválida ou expirada.';
const MENSAGEM_NAVEGADOR = 'Navegador não autorizado.';

export const HTTP_METHODS_SEGUROS = ['GET', 'HEAD', 'OPTIONS'] as const;

/** Nome do cookie do navegador: prefixo __Host- só em produção (Secure). */
export function deviceCookieName(
  isProduction: boolean,
  userId?: string,
): string {
  const base = isProduction ? '__Host-kontabb-device' : 'kontabb-device';
  return userId ? `${base}-${sha256Hex(userId).slice(0, 32)}` : base;
}

/** O id sempre vem da senha, desafio ou sessão validados pelo servidor.
 * O cookie anterior continua aceito até a migração no próximo login.
 * A consulta do navegador também exige que ele pertença ao titular. */
export function deviceSecretFor(
  cookies: Record<string, unknown>,
  isProduction: boolean,
  userId: string,
): string | null {
  const value =
    cookies[deviceCookieName(isProduction, userId)] ??
    cookies[deviceCookieName(isProduction)];
  return typeof value === 'string' && value ? value : null;
}

export function isStaffRole(role: string): role is 'ADMIN' | 'COLABORADOR' {
  return role === 'ADMIN' || role === 'COLABORADOR';
}

function falha(
  status: 401 | 403,
  code: PolicyErrorCode,
  message: string,
): PolicyFailure {
  return { ok: false, status, code, message };
}

const sessaoInvalida = () => falha(401, 'SESSAO_INVALIDA', MENSAGEM_SESSAO);
const navegadorInvalido = () =>
  falha(401, 'NAVEGADOR_INVALIDO', MENSAGEM_NAVEGADOR);

function navegadorValido(row: SessionRow, now: Date): boolean {
  if (!row.navId || row.navUserId !== row.userId) return false;
  if (row.navegadorId !== row.navId || row.navRevogadoEm) return false;
  // expira_em nulo só vale para ADMIN e CLIENTE; os demais exigem prazo.
  if (row.navExpiraEm === null) {
    return row.userRole === 'ADMIN' || row.userRole === 'CLIENTE';
  }
  return row.navExpiraEm.getTime() > now.getTime();
}

function origemValida(row: SessionRow, now: Date): boolean {
  return (
    row.origId !== null &&
    row.origId === row.sessaoOrigemId &&
    row.origTipo === 'WEB_STAFF' &&
    row.origUserId === row.userId &&
    row.origNavegadorId !== null &&
    row.origNavegadorId === row.navegadorId &&
    row.origVersaoSeguranca === row.versaoSeguranca &&
    row.origExpiresAt !== null &&
    row.origExpiresAt.getTime() > now.getTime() &&
    row.expiresAt.getTime() <= row.origExpiresAt.getTime()
  );
}

/**
 * Regras de autorização de sessão (tipo emitido pelo servidor, transporte,
 * navegador, versão e sessão de origem). Pura: não acessa o banco.
 */
export function evaluateSession(
  row: SessionRow | null,
  input: PolicyInput,
): PolicyDecision {
  if (!row || row.expiresAt.getTime() <= input.now.getTime()) {
    return sessaoInvalida();
  }
  const user: CurrentUser = {
    id: row.userId,
    name: row.userName,
    email: row.userEmail,
    role: row.userRole as UserRole,
  };
  const cliente =
    row.userRole === 'CLIENTE' &&
    row.suspenso !== null &&
    row.primeiroLogin !== null
      ? { suspenso: row.suspenso, primeiroLogin: row.primeiroLogin }
      : null;
  const tipo = row.tipo as SessionTipo;
  const session: AuthorizedSession = {
    id: row.sessionId,
    tipo,
    transport: input.transport,
    navegadorId: row.navegadorId,
    mfaConfirmadoEm: row.mfaConfirmadoEm,
  };

  if (tipo === 'LEGADA') {
    const staffExigido =
      isStaffRole(row.userRole) && (input.enforced || row.exigidaEm !== null);
    const clienteProtegido =
      row.userRole === 'CLIENTE' &&
      (row.totpAtivadoEm !== null || row.empresaObrigatoria === true);
    if (staffExigido || clienteProtegido) {
      return falha(
        401,
        'SESSAO_LEGADA_NAO_PERMITIDA',
        'Sessão legada não permitida para esta conta.',
      );
    }
    return { ok: true, user, session, cliente };
  }

  if (tipo !== 'WEB_STAFF' && tipo !== 'WEB_CLIENTE' && tipo !== 'EXTENSAO') {
    return sessaoInvalida();
  }
  if (input.ambiguous) {
    return falha(
      401,
      'CREDENCIAL_AMBIGUA',
      'Mais de uma credencial de sessão foi apresentada.',
    );
  }
  if (tipo === 'WEB_CLIENTE') {
    if (row.userRole !== 'CLIENTE') return sessaoInvalida();
  } else if (!isStaffRole(row.userRole)) {
    return sessaoInvalida();
  }
  if (
    row.versaoSeguranca === null ||
    row.versaoSeguranca !== (row.versaoAtual ?? 1)
  ) {
    return sessaoInvalida();
  }

  if (tipo === 'WEB_STAFF' || tipo === 'WEB_CLIENTE') {
    if (input.transport !== 'cookie') return sessaoInvalida();
    if (!navegadorValido(row, input.now)) return navegadorInvalido();
    if (
      !input.deviceSecret ||
      !row.navSegredoHash ||
      !safeEqual(sha256Hex(input.deviceSecret), row.navSegredoHash)
    ) {
      return navegadorInvalido();
    }
    return { ok: true, user, session, cliente };
  }

  // EXTENSAO: só Bearer, ligada à sessão web de origem e ao mesmo navegador.
  if (input.transport !== 'bearer') return sessaoInvalida();
  if (!navegadorValido(row, input.now)) return navegadorInvalido();
  if (!origemValida(row, input.now)) return sessaoInvalida();
  return { ok: true, user, session, cliente };
}

/**
 * Origin/Sec-Fetch-Site: Origin presente tem de estar na lista exata; sem
 * Origin só passa Sec-Fetch-Site ausente, same-origin ou none.
 */
export function isRequestOriginAllowed(
  request: Pick<Request, 'headers'>,
  trustedOrigins: readonly string[],
): boolean {
  const origin = request.headers?.origin;
  if (origin !== undefined) {
    return typeof origin === 'string' && trustedOrigins.includes(origin);
  }
  const site = request.headers?.['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

export function requestOriginFailure(): PolicyFailure {
  return falha(403, 'ORIGEM_NAO_AUTORIZADA', 'Origem não autorizada.');
}
