import { Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { desafiosAutenticacao } from '../database/schema';
import { generateToken, sha256Hex } from './security-tokens';
import type { DbTransaction } from './staff-security.service';

export const DESAFIO_TTL_MS = 5 * 60 * 1000;
export const DESAFIO_MAX_TENTATIVAS = 5;

export interface DesafioCarregado {
  id: string;
  userId: string;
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
  ): Promise<{ id: string; segredo: string; expiraEm: Date }> {
    const segredo = generateToken();
    const expiraEm = new Date(Date.now() + DESAFIO_TTL_MS);
    const [row] = await this.database.db
      .insert(desafiosAutenticacao)
      .values({
        finalidade: 'LOGIN_STAFF',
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
