import { Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { AppLogger } from '../common/logger.service';
import { DatabaseService } from '../database/database.service';
import {
  convitesSeguranca,
  desafiosAutenticacao,
  session,
  solicitacoesNavegador,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { MailService } from '../mail/mail.service';
import { generateToken, sha256Hex } from './security-tokens';
import { auditarSeguranca } from './staff-audit';
import { isStaffRole } from './session-policy';
import {
  StaffSecurityService,
  type DbTransaction,
} from './staff-security.service';

export type FinalidadeConviteAdmin = 'ATIVACAO_TOTP' | 'CADASTRO_NAVEGADOR';

export const VALIDADE_PADRAO_MINUTOS = 30;
export const VALIDADE_MAXIMA_MINUTOS = 24 * 60;

export class StaffSecurityAdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PedidoOperacao {
  email: string;
  operador: string;
  justificativa: string;
  /** Simulação valida tudo e não grava nada. */
  simular: boolean;
}

export interface PedidoConvite extends PedidoOperacao {
  finalidade: FinalidadeConviteAdmin;
  validadeMinutos?: number;
}

export interface ResultadoConvite {
  simulado: boolean;
  userId: string;
  finalidade: FinalidadeConviteAdmin;
  expiraEm: Date;
  /** Presente só quando gravado: o chamador mostra uma única vez. */
  conviteId?: string;
  convite?: string;
}

export interface ResultadoRecuperacao extends ResultadoConvite {
  sessoesApagadas: number;
}

/**
 * Operações administrativas de segurança de staff (convite e recuperação).
 * O segredo do convite só é devolvido ao chamador; no banco, na auditoria,
 * nos logs e no e-mail ele nunca aparece.
 */
@Injectable()
export class StaffSecurityAdminService {
  constructor(
    private readonly database: DatabaseService,
    private readonly security: StaffSecurityService,
    private readonly mail: MailService,
    private readonly logger: AppLogger,
  ) {}

  /** Banco e servidor reais da conexão, para o --expect-database do script. */
  async identidadeBanco(): Promise<{
    database: string;
    servidor: string | null;
  }> {
    const rows = await this.database.db.execute<{
      database: string;
      servidor: string | null;
    }>(
      sql`SELECT current_database() AS database, inet_server_addr()::text AS servidor`,
    );
    return { database: rows[0].database, servidor: rows[0].servidor };
  }

  private validarPedido(pedido: PedidoOperacao): void {
    if (!pedido.operador.trim())
      throw new StaffSecurityAdminError(
        'OPERADOR_OBRIGATORIO',
        'Informe o executor.',
      );
    if (!pedido.justificativa.trim())
      throw new StaffSecurityAdminError(
        'JUSTIFICATIVA_OBRIGATORIA',
        'Informe a justificativa.',
      );
  }

  private calcularExpiracao(validadeMinutos?: number): Date {
    const minutos = validadeMinutos ?? VALIDADE_PADRAO_MINUTOS;
    if (
      !Number.isInteger(minutos) ||
      minutos < 1 ||
      minutos > VALIDADE_MAXIMA_MINUTOS
    )
      throw new StaffSecurityAdminError(
        'VALIDADE_INVALIDA',
        `A validade deve ser um inteiro entre 1 e ${VALIDADE_MAXIMA_MINUTOS} minutos.`,
      );
    return new Date(Date.now() + minutos * 60_000);
  }

  private async buscarStaff(
    executor: Pick<DatabaseService['db'], 'select'>,
    email: string,
  ): Promise<{ id: string; role: string }> {
    const [titular] = await executor
      .select({ id: user.id, role: user.role })
      .from(user)
      .where(sql`lower(${user.email}) = ${email.trim().toLowerCase()}`)
      .limit(1);
    if (!titular || !isStaffRole(titular.role))
      throw new StaffSecurityAdminError(
        'USUARIO_NAO_ELEGIVEL',
        'Usuário inexistente ou que não é da equipe (ADMIN/COLABORADOR).',
      );
    return titular;
  }

  private async gravarConvite(
    tx: DbTransaction,
    userId: string,
    finalidade: FinalidadeConviteAdmin,
    expiraEm: Date,
    operador: string,
    justificativa: string,
  ): Promise<{ conviteId: string; convite: string }> {
    // Invalida o convite anterior da mesma finalidade.
    await tx
      .update(convitesSeguranca)
      .set({ consumidoEm: new Date() })
      .where(
        and(
          eq(convitesSeguranca.userId, userId),
          eq(convitesSeguranca.finalidade, finalidade),
          isNull(convitesSeguranca.consumidoEm),
        ),
      );
    const convite = `kvc_${generateToken()}`;
    const [row] = await tx
      .insert(convitesSeguranca)
      .values({
        userId,
        finalidade,
        segredoHash: sha256Hex(convite),
        expiraEm,
        operador,
        justificativa,
      })
      .returning({ id: convitesSeguranca.id });
    return { conviteId: row.id, convite };
  }

  async emitirConvite(pedido: PedidoConvite): Promise<ResultadoConvite> {
    this.validarPedido(pedido);
    const expiraEm = this.calcularExpiracao(pedido.validadeMinutos);
    const operador = pedido.operador.trim();
    const justificativa = pedido.justificativa.trim();

    const executar = async (
      tx: DbTransaction,
      gravar: boolean,
    ): Promise<ResultadoConvite> => {
      const titular = await this.buscarStaff(tx, pedido.email);
      const estado = await this.security.travar(tx, titular.id);
      if (pedido.finalidade === 'CADASTRO_NAVEGADOR') {
        if (titular.role !== 'ADMIN' || !estado?.totpAtivadoEm)
          throw new StaffSecurityAdminError(
            'CONVITE_NAVEGADOR_NAO_PERMITIDO',
            'Convite de navegador só para ADMIN com autenticador ativo.',
          );
      }
      if (!gravar)
        return {
          simulado: true,
          userId: titular.id,
          finalidade: pedido.finalidade,
          expiraEm,
        };
      const { conviteId, convite } = await this.gravarConvite(
        tx,
        titular.id,
        pedido.finalidade,
        expiraEm,
        operador,
        justificativa,
      );
      await auditarSeguranca(tx, {
        atorUserId: null,
        acao: 'CONVITE_SEGURANCA_EMITIDO',
        entidadeTipo: 'usuario',
        entidadeId: titular.id,
        dados: {
          operador,
          finalidade: pedido.finalidade,
          conviteId,
          justificativa,
        },
      });
      return {
        simulado: false,
        userId: titular.id,
        finalidade: pedido.finalidade,
        expiraEm,
        conviteId,
        convite,
      };
    };

    const resultado = await this.database.db
      .transaction(async (tx) => {
        const r = await executar(tx, !pedido.simular);
        // Simulação: valida dentro da transação e desfaz.
        if (pedido.simular) throw new SimulacaoConcluida(r);
        return r;
      })
      .catch((erro: unknown) => {
        if (erro instanceof SimulacaoConcluida) return erro.resultado;
        throw erro;
      });
    if (!resultado.simulado)
      this.logger.info('staff_convite_emitido', {
        userId: resultado.userId,
        conviteId: resultado.conviteId,
        finalidade: resultado.finalidade,
      });
    return resultado;
  }

  async recuperarAutenticador(
    pedido: PedidoOperacao & { validadeMinutos?: number },
  ): Promise<ResultadoRecuperacao> {
    this.validarPedido(pedido);
    const expiraEm = this.calcularExpiracao(pedido.validadeMinutos);
    const operador = pedido.operador.trim();
    const justificativa = pedido.justificativa.trim();

    const resultado = await this.database.db
      .transaction(async (tx) => {
        const titular = await this.buscarStaff(tx, pedido.email);
        await this.security.travar(tx, titular.id);
        if (pedido.simular)
          throw new SimulacaoConcluida({
            simulado: true,
            userId: titular.id,
            finalidade: 'ATIVACAO_TOTP',
            expiraEm,
            sessoesApagadas: 0,
          } satisfies ResultadoRecuperacao);

        const agora = new Date();
        await tx
          .update(usuariosSeguranca)
          .set({
            totpSegredoCifrado: null,
            totpAtivadoEm: null,
            totpUltimoContador: null,
            versaoSeguranca: sql`${usuariosSeguranca.versaoSeguranca} + 1`,
          })
          .where(eq(usuariosSeguranca.userId, titular.id));
        // Conta possivelmente comprometida: apaga todas as sessões (inclusive
        // LEGADA) e revoga navegadores. O marco do primeiro cadastro não é
        // tocado: nada disso reabre o auto-cadastro.
        const apagadas = await tx
          .delete(session)
          .where(eq(session.userId, titular.id))
          .returning({ id: session.id });
        await this.security.invalidateStaffSessions(tx, titular.id, {
          revokeBrowsers: true,
          motivo: 'RECUPERACAO_OPERACIONAL',
          revokedBy: null,
        });
        await tx
          .update(solicitacoesNavegador)
          .set({ estado: 'CANCELADA', decididaEm: agora })
          .where(
            and(
              eq(solicitacoesNavegador.userId, titular.id),
              inArray(solicitacoesNavegador.estado, ['PENDENTE', 'APROVADA']),
            ),
          );
        await tx
          .delete(desafiosAutenticacao)
          .where(
            and(
              eq(desafiosAutenticacao.userId, titular.id),
              isNull(desafiosAutenticacao.consumidoEm),
            ),
          );
        await tx
          .update(convitesSeguranca)
          .set({ consumidoEm: agora })
          .where(
            and(
              eq(convitesSeguranca.userId, titular.id),
              isNull(convitesSeguranca.consumidoEm),
            ),
          );
        const { conviteId, convite } = await this.gravarConvite(
          tx,
          titular.id,
          'ATIVACAO_TOTP',
          expiraEm,
          operador,
          justificativa,
        );
        await auditarSeguranca(tx, {
          atorUserId: null,
          acao: 'RECUPERACAO_OPERACIONAL',
          entidadeTipo: 'usuario',
          entidadeId: titular.id,
          dados: {
            operador,
            finalidade: 'ATIVACAO_TOTP',
            conviteId,
            justificativa,
          },
        });
        return {
          simulado: false,
          userId: titular.id,
          finalidade: 'ATIVACAO_TOTP',
          expiraEm,
          conviteId,
          convite,
          sessoesApagadas: apagadas.length,
        } satisfies ResultadoRecuperacao;
      })
      .catch((erro: unknown) => {
        if (erro instanceof SimulacaoConcluida)
          return erro.resultado as ResultadoRecuperacao;
        throw erro;
      });

    if (!resultado.simulado) {
      this.logger.info('staff_autenticador_recuperado', {
        userId: resultado.userId,
        conviteId: resultado.conviteId,
      });
      this.avisarTitular(resultado.userId);
    }
    return resultado;
  }

  /** Melhor esforço, depois do commit; texto fixo, sem convite nem códigos. */
  private avisarTitular(userId: string): void {
    void (async () => {
      try {
        const [titular] = await this.database.db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, userId))
          .limit(1);
        if (!titular) return;
        await this.mail.sendSecurityNoticeEmail({
          to: titular.email,
          assunto: 'Autenticador e navegadores redefinidos',
          texto:
            'Um administrador redefiniu o autenticador e os navegadores autorizados da sua conta no Kontabb. Será preciso ativar o autenticador novamente.',
        });
      } catch {
        this.logger.warn('staff_aviso_recuperacao_falhou', { userId });
      }
    })();
  }
}

/** Sinal interno para desfazer a transação da simulação. */
class SimulacaoConcluida extends Error {
  constructor(readonly resultado: ResultadoConvite | ResultadoRecuperacao) {
    super('simulacao');
  }
}
