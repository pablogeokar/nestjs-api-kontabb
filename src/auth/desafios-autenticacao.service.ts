import { Injectable } from '@nestjs/common';
import { and, eq, gt, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { desafiosAutenticacao } from '../database/schema';
import {
  generateShortCode,
  generateToken,
  normalizeShortCode,
  safeEqual,
  sha256Hex,
} from './security-tokens';
import type { DbTransaction } from './staff-security.service';

export const DESAFIO_TTL_MS = 5 * 60 * 1000;
/** Ativação de CLIENTE: o e-mail e o autenticador não cabem em 5 minutos. */
export const DESAFIO_ATIVACAO_CLIENTE_TTL_MS = 15 * 60 * 1000;
export const DESAFIO_MAX_TENTATIVAS = 5;
/** Código de e-mail da ativação de CLIENTE: validade, tentativas e reenvio. */
export const CODIGO_EMAIL_TTL_MS = 10 * 60 * 1000;
export const CODIGO_EMAIL_MAX_TENTATIVAS = 5;
export const CODIGO_EMAIL_REENVIO_MS = 60 * 1000;
export type FinalidadeDesafio = 'LOGIN_STAFF' | 'ATIVACAO_CLIENTE';

export interface DesafioCarregado {
  id: string;
  userId: string;
  finalidade: string;
  versaoSeguranca: number;
  segredoTotpPendenteCifrado: string | null;
  conviteId: string | null;
  expiraEm: Date;
}

function hashCodigoEmail(desafioId: string, codigo: string): string {
  return sha256Hex(`${desafioId}:${normalizeShortCode(codigo)}`);
}

/** Desafio de login de staff (cookie de pré-autenticação, 5 min, 5 tentativas). */
@Injectable()
export class DesafiosAutenticacaoService {
  constructor(private readonly database: DatabaseService) {}

  async criar(
    userId: string,
    versaoSeguranca: number,
    finalidade: FinalidadeDesafio = 'LOGIN_STAFF',
    executor: Pick<DbTransaction, 'insert'> = this.database.db,
  ): Promise<{ id: string; segredo: string; expiraEm: Date }> {
    const segredo = generateToken();
    const ttl =
      finalidade === 'ATIVACAO_CLIENTE'
        ? DESAFIO_ATIVACAO_CLIENTE_TTL_MS
        : DESAFIO_TTL_MS;
    const expiraEm = new Date(Date.now() + ttl);
    const [row] = await executor
      .insert(desafiosAutenticacao)
      .values({
        finalidade,
        userId,
        segredoHash: sha256Hex(segredo),
        versaoSeguranca,
        expiraEm,
      })
      .returning({ id: desafiosAutenticacao.id });
    return { id: row.id, segredo, expiraEm };
  }

  /** Desafio vigente (não consumido, não expirado, tentativas restantes). */
  async buscar(segredo: string): Promise<DesafioCarregado | null> {
    const [row] = await this.database.db
      .select({
        id: desafiosAutenticacao.id,
        userId: desafiosAutenticacao.userId,
        finalidade: desafiosAutenticacao.finalidade,
        versaoSeguranca: desafiosAutenticacao.versaoSeguranca,
        segredoTotpPendenteCifrado:
          desafiosAutenticacao.segredoTotpPendenteCifrado,
        conviteId: desafiosAutenticacao.conviteId,
        expiraEm: desafiosAutenticacao.expiraEm,
      })
      .from(desafiosAutenticacao)
      .where(
        and(
          eq(desafiosAutenticacao.segredoHash, sha256Hex(segredo)),
          isNull(desafiosAutenticacao.consumidoEm),
          gt(desafiosAutenticacao.expiraEm, new Date()),
          lt(desafiosAutenticacao.tentativas, DESAFIO_MAX_TENTATIVAS),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * Conta uma tentativa fora da transação de confirmação (um erro dentro da
   * transação desfaria a contagem). Atômico: UPDATE ... WHERE tentativas < 5.
   */
  async registrarTentativa(id: string): Promise<boolean> {
    const rows = await this.database.db
      .update(desafiosAutenticacao)
      .set({ tentativas: sql`${desafiosAutenticacao.tentativas} + 1` })
      .where(
        and(
          eq(desafiosAutenticacao.id, id),
          lt(desafiosAutenticacao.tentativas, DESAFIO_MAX_TENTATIVAS),
          isNull(desafiosAutenticacao.consumidoEm),
          gt(desafiosAutenticacao.expiraEm, new Date()),
        ),
      )
      .returning({ id: desafiosAutenticacao.id });
    return rows.length === 1;
  }

  /** Vincula o convite validado e o segredo TOTP pendente (cifrado) ao desafio. */
  async definirAtivacao(
    id: string,
    dados: { segredoTotpPendenteCifrado: string; conviteId: string },
  ): Promise<boolean> {
    const rows = await this.database.db
      .update(desafiosAutenticacao)
      .set(dados)
      .where(
        and(
          eq(desafiosAutenticacao.id, id),
          isNull(desafiosAutenticacao.consumidoEm),
          gt(desafiosAutenticacao.expiraEm, new Date()),
        ),
      )
      .returning({ id: desafiosAutenticacao.id });
    return rows.length === 1;
  }

  /** Consome o desafio; só uma confirmação vence. */
  async consumir(tx: DbTransaction, id: string): Promise<boolean> {
    const rows = await tx
      .update(desafiosAutenticacao)
      .set({ consumidoEm: new Date() })
      .where(
        and(
          eq(desafiosAutenticacao.id, id),
          isNull(desafiosAutenticacao.consumidoEm),
          gt(desafiosAutenticacao.expiraEm, new Date()),
        ),
      )
      .returning({ id: desafiosAutenticacao.id });
    return rows.length === 1;
  }

  /**
   * Emite um novo código de e-mail (invalida o anterior). Só reenvia depois de
   * 60 s do último envio; devolve null quando o desafio não está vigente ou o
   * reenvio é cedo demais. O código só existe aqui e no e-mail: o banco guarda
   * o hash.
   */
  async emitirCodigoEmail(
    id: string,
  ): Promise<{ codigo: string; expiraEm: Date } | null> {
    const agora = new Date();
    const codigo = generateShortCode();
    const expiraEm = new Date(agora.getTime() + CODIGO_EMAIL_TTL_MS);
    const rows = await this.database.db
      .update(desafiosAutenticacao)
      .set({
        codigoEmailHash: hashCodigoEmail(id, codigo),
        codigoEmailExpiraEm: expiraEm,
        codigoEmailTentativas: 0,
        codigoEmailEnviadoEm: agora,
        codigoEmailValidadoEm: null,
        codigoEmailConsumidoEm: null,
        segredoTotpPendenteCifrado: null,
      })
      .where(
        and(
          eq(desafiosAutenticacao.id, id),
          eq(desafiosAutenticacao.finalidade, 'ATIVACAO_CLIENTE'),
          isNull(desafiosAutenticacao.consumidoEm),
          gt(desafiosAutenticacao.expiraEm, agora),
          or(
            isNull(desafiosAutenticacao.codigoEmailEnviadoEm),
            lte(
              desafiosAutenticacao.codigoEmailEnviadoEm,
              new Date(agora.getTime() - CODIGO_EMAIL_REENVIO_MS),
            ),
          ),
        ),
      )
      .returning({ id: desafiosAutenticacao.id });
    return rows.length === 1 ? { codigo, expiraEm } : null;
  }

  /**
   * Confere o código de e-mail sem consumi-lo. Cada conferência conta uma
   * tentativa (UPDATE condicional, máx. 5 por código). Acerto marca o código
   * como validado.
   */
  async conferirCodigoEmail(id: string, codigo: string): Promise<boolean> {
    const agora = new Date();
    const [row] = await this.database.db
      .update(desafiosAutenticacao)
      .set({
        codigoEmailTentativas: sql`${desafiosAutenticacao.codigoEmailTentativas} + 1`,
      })
      .where(
        and(
          eq(desafiosAutenticacao.id, id),
          eq(desafiosAutenticacao.finalidade, 'ATIVACAO_CLIENTE'),
          isNull(desafiosAutenticacao.consumidoEm),
          gt(desafiosAutenticacao.expiraEm, agora),
          isNotNull(desafiosAutenticacao.codigoEmailHash),
          isNull(desafiosAutenticacao.codigoEmailConsumidoEm),
          gt(desafiosAutenticacao.codigoEmailExpiraEm, agora),
          lt(
            desafiosAutenticacao.codigoEmailTentativas,
            CODIGO_EMAIL_MAX_TENTATIVAS,
          ),
        ),
      )
      .returning({ hash: desafiosAutenticacao.codigoEmailHash });
    if (!row?.hash) return false;
    if (!safeEqual(hashCodigoEmail(id, codigo), row.hash)) return false;
    await this.database.db
      .update(desafiosAutenticacao)
      .set({ codigoEmailValidadoEm: agora })
      .where(eq(desafiosAutenticacao.id, id));
    return true;
  }

  /** Guarda o segredo TOTP pendente (cifrado) depois do código de e-mail validado. */
  async definirSegredoPendente(
    id: string,
    segredoTotpPendenteCifrado: string,
  ): Promise<boolean> {
    const agora = new Date();
    const rows = await this.database.db
      .update(desafiosAutenticacao)
      .set({ segredoTotpPendenteCifrado })
      .where(
        and(
          eq(desafiosAutenticacao.id, id),
          isNull(desafiosAutenticacao.consumidoEm),
          gt(desafiosAutenticacao.expiraEm, agora),
          isNotNull(desafiosAutenticacao.codigoEmailValidadoEm),
          isNull(desafiosAutenticacao.codigoEmailConsumidoEm),
          gt(desafiosAutenticacao.codigoEmailExpiraEm, agora),
        ),
      )
      .returning({ id: desafiosAutenticacao.id });
    return rows.length === 1;
  }

  /** Consome o código de e-mail validado; só uma confirmação vence. */
  async consumirCodigoEmail(tx: DbTransaction, id: string): Promise<boolean> {
    const agora = new Date();
    const rows = await tx
      .update(desafiosAutenticacao)
      .set({ codigoEmailConsumidoEm: agora })
      .where(
        and(
          eq(desafiosAutenticacao.id, id),
          isNotNull(desafiosAutenticacao.codigoEmailValidadoEm),
          isNull(desafiosAutenticacao.codigoEmailConsumidoEm),
          gt(desafiosAutenticacao.codigoEmailExpiraEm, agora),
        ),
      )
      .returning({ id: desafiosAutenticacao.id });
    return rows.length === 1;
  }
}
