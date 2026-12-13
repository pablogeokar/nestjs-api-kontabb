import { Injectable } from '@nestjs/common';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  desafiosAutenticacao,
  navegadoresAutorizados,
  session,
  solicitacoesNavegador,
  usuariosSeguranca,
  user,
} from '../database/schema';

export type DbTransaction = Parameters<
  Parameters<DatabaseService['db']['transaction']>[0]
>[0];

export interface InvalidateOptions {
  /** Revoga também os navegadores autorizados do usuário. */
  revokeBrowsers: boolean;
  motivo?: string;
  revokedBy?: string | null;
}

/**
 * Escritores de credencial e papel de staff chamam estes métodos na mesma
 * transação da alteração. `cliente.service.ts` só altera credenciais de
 * CLIENTE e por isso não entra na política.
 */
@Injectable()
export class StaffSecurityService {
  /**
   * Incrementa a versão de segurança. O SELECT ... FOR UPDATE na linha de
   * `usuarios_seguranca` serializa com a emissão de sessão. Não faz nada se o
   * usuário não existe.
   */
  async bumpVersion(tx: DbTransaction, userId: string): Promise<void> {
    await tx.execute(sql`
      INSERT INTO usuarios_seguranca (user_id)
      SELECT id FROM ${user} WHERE id = ${userId}
      ON CONFLICT (user_id) DO NOTHING
    `);
    const [row] = await tx
      .select({ versao: usuariosSeguranca.versaoSeguranca })
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, userId))
      .for('update');
    if (!row) return;
    await tx
      .update(usuariosSeguranca)
      .set({ versaoSeguranca: row.versao + 1 })
      .where(eq(usuariosSeguranca.userId, userId));
  }

  /**
   * Garante a linha serializadora e a trava com FOR UPDATE até o fim da
   * transação. Devolve o estado de segurança ou null se o usuário não existe.
   * Toda emissão de sessão, aprovação, revogação e confirmação de TOTP chama
   * este método antes de qualquer outra trava (ordem única, sem deadlock).
   */
  async travar(
    tx: DbTransaction,
    userId: string,
  ): Promise<{
    versaoSeguranca: number;
    totpSegredoCifrado: string | null;
    totpAtivadoEm: Date | null;
    totpUltimoContador: number | null;
  } | null> {
    await tx.execute(sql`
      INSERT INTO usuarios_seguranca (user_id)
      SELECT id FROM ${user} WHERE id = ${userId}
      ON CONFLICT (user_id) DO NOTHING
    `);
    const [row] = await tx
      .select({
        versaoSeguranca: usuariosSeguranca.versaoSeguranca,
        totpSegredoCifrado: usuariosSeguranca.totpSegredoCifrado,
        totpAtivadoEm: usuariosSeguranca.totpAtivadoEm,
        totpUltimoContador: usuariosSeguranca.totpUltimoContador,
      })
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, userId))
      .for('update');
    return row ?? null;
  }

  /**
   * Apaga sessões de tipos novos (as EXTENSAO caem por cascade da origem) e
   * desafios pendentes. Sessões LEGADA nunca são tocadas.
   */
  async invalidateStaffSessions(
    tx: DbTransaction,
    userId: string,
    options: InvalidateOptions,
  ): Promise<void> {
    await tx
      .delete(session)
      .where(and(eq(session.userId, userId), ne(session.tipo, 'LEGADA')));
    await tx
      .delete(desafiosAutenticacao)
      .where(
        and(
          eq(desafiosAutenticacao.userId, userId),
          isNull(desafiosAutenticacao.consumidoEm),
        ),
      );
    if (!options.revokeBrowsers) return;
    const now = new Date();
    await tx
      .update(navegadoresAutorizados)
      .set({
        revogadoEm: now,
        revogadoPor: options.revokedBy ?? null,
        motivoRevogacao: options.motivo ?? 'CREDENCIAL_ALTERADA',
      })
      .where(
        and(
          eq(navegadoresAutorizados.userId, userId),
          isNull(navegadoresAutorizados.revogadoEm),
        ),
      );
    await tx
      .update(solicitacoesNavegador)
      .set({ estado: 'CANCELADA', decididaEm: now })
      .where(
        and(
          eq(solicitacoesNavegador.userId, userId),
          eq(solicitacoesNavegador.estado, 'PENDENTE'),
        ),
      );
  }
}
