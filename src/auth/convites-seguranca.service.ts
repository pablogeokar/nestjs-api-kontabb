import { Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { convitesSeguranca } from '../database/schema';
import { normalizeInvite, sha256Hex } from './security-tokens';
import type { DbTransaction } from './staff-security.service';

export type FinalidadeConvite = 'ATIVACAO_TOTP' | 'CADASTRO_NAVEGADOR';

export interface ConviteValido {
  id: string;
  finalidade: FinalidadeConvite;
}

/** Validação e consumo de convites operacionais (só o sha256 fica no banco). */
@Injectable()
export class ConvitesSegurancaService {
  constructor(private readonly database: DatabaseService) {}

  private condicao(
    userId: string,
    finalidades: readonly FinalidadeConvite[],
    convite: string,
  ) {
    return and(
      eq(convitesSeguranca.userId, userId),
      eq(convitesSeguranca.segredoHash, sha256Hex(normalizeInvite(convite))),
      inArray(convitesSeguranca.finalidade, [...finalidades]),
      isNull(convitesSeguranca.consumidoEm),
      gt(convitesSeguranca.expiraEm, new Date()),
    );
  }

  /** Valida sem consumir. */
  async validar(
    userId: string,
    finalidades: readonly FinalidadeConvite[],
    convite: string,
    tx?: DbTransaction,
  ): Promise<ConviteValido | null> {
    const executor = tx ?? this.database.db;
    const [row] = await executor
      .select({
        id: convitesSeguranca.id,
        finalidade: convitesSeguranca.finalidade,
      })
      .from(convitesSeguranca)
      .where(this.condicao(userId, finalidades, convite))
      .limit(1);
    return row
      ? { id: row.id, finalidade: row.finalidade as FinalidadeConvite }
      : null;
  }

  /** Consome com UPDATE condicional: no máximo uma confirmação vence. */
  async consumir(
    tx: DbTransaction,
    userId: string,
    finalidades: readonly FinalidadeConvite[],
    convite: string,
  ): Promise<ConviteValido | null> {
    const [row] = await tx
      .update(convitesSeguranca)
      .set({ consumidoEm: new Date() })
      .where(this.condicao(userId, finalidades, convite))
      .returning({
        id: convitesSeguranca.id,
        finalidade: convitesSeguranca.finalidade,
      });
    return row
      ? { id: row.id, finalidade: row.finalidade as FinalidadeConvite }
      : null;
  }

  /** Consome um convite já validado (vinculado ao desafio) pelo id. */
  async consumirPorId(
    tx: DbTransaction,
    userId: string,
    conviteId: string,
    finalidade: FinalidadeConvite,
  ): Promise<boolean> {
    const rows = await tx
      .update(convitesSeguranca)
      .set({ consumidoEm: new Date() })
      .where(
        and(
          eq(convitesSeguranca.id, conviteId),
          eq(convitesSeguranca.userId, userId),
          eq(convitesSeguranca.finalidade, finalidade),
          isNull(convitesSeguranca.consumidoEm),
          gt(convitesSeguranca.expiraEm, new Date()),
        ),
      )
      .returning({ id: convitesSeguranca.id });
    return rows.length === 1;
  }
}
