import { Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { desafiosAutenticacao } from '../database/schema';
import { generateToken, sha256Hex } from './security-tokens';
import type { DbTransaction } from './staff-security.service';

export const DESAFIO_TTL_MS = 5 * 60 * 1000;
/** Ativação de CLIENTE: o e-mail e o autenticador não cabem em 5 minutos. */
export const DESAFIO_ATIVACAO_CLIENTE_TTL_MS = 15 * 60 * 1000;
export const DESAFIO_MAX_TENTATIVAS = 5;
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

/** Desafio de login de staff (cookie de pré-autenticação, 5 min, 5 tentativas). */
@Injectable()
export class DesafiosAutenticacaoService {
  constructor(private readonly database: DatabaseService) {}

  async criar(
    userId: string,
    versaoSeguranca: number,
    finalidade: FinalidadeDesafio = 'LOGIN_STAFF',
  ): Promise<{ id: string; segredo: string; expiraEm: Date }> {
    const segredo = generateToken();
    const ttl =
      finalidade === 'ATIVACAO_CLIENTE'
        ? DESAFIO_ATIVACAO_CLIENTE_TTL_MS
        : DESAFIO_TTL_MS;
    const expiraEm = new Date(Date.now() + ttl);
    const [row] = await this.database.db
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
}
