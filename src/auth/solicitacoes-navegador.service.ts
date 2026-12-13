import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service';
import { solicitacoesNavegador, user } from '../database/schema';
import { NavegadoresService } from './navegadores.service';
import {
  generateShortCode,
  generateToken,
  normalizeShortCode,
  safeEqual,
  sha256Hex,
} from './security-tokens';
import { isStaffRole } from './session-policy';
import { auditarSeguranca } from './staff-audit';
import { erroHttp } from './staff-errors';
import {
  StaffSecurityService,
  type DbTransaction,
} from './staff-security.service';

export const SOLICITACAO_TTL_MS = 30 * 60 * 1000;
export const SOLICITACAO_MAX_TENTATIVAS_CODIGO = 5;

export interface ResultadoAprovacao {
  userId: string;
  navegadorId: string;
  /** Dados do aviso "novo navegador" (o token vai só ao e-mail). */
  aviso: {
    nomeNavegador: string;
    quando: Date;
    ip: string | null;
    userAgent: string | null;
    token: string;
  };
}
export type EstadoSolicitacao =
  'PENDENTE' | 'APROVADA' | 'RECUSADA' | 'CONSUMIDA' | 'CANCELADA';

export interface SolicitacaoPendenteListada {
  id: string;
  userId: string;
  usuarioNome: string;
  usuarioEmail: string;
  nome: string;
  ip: string | null;
  userAgent: string | null;
  criadaEm: Date;
  expiraEm: Date;
}

function hashCodigo(solicitacaoId: string, codigo: string): string {
  return sha256Hex(`${solicitacaoId}:${normalizeShortCode(codigo)}`);
}

@Injectable()
export class SolicitacoesNavegadorService {
  constructor(
    private readonly database: DatabaseService,
    private readonly security: StaffSecurityService,
    private readonly navegadores: NavegadoresService,
  ) {}

  /**
   * Cria a solicitação pendente. Uma pendente por conta: a anterior vira
   * CANCELADA na mesma transação, sem erro. O código só é devolvido aqui.
   */
  async criar(
    tx: DbTransaction,
    dados: {
      userId: string;
      nome: string;
      ip: string | null;
      userAgent: string | null;
    },
  ): Promise<{
    id: string;
    segredo: string;
    codigo: string;
    expiraEm: Date;
  }> {
    const agora = new Date();
    await tx
      .update(solicitacoesNavegador)
      .set({ estado: 'CANCELADA', decididaEm: agora })
      .where(
        and(
          eq(solicitacoesNavegador.userId, dados.userId),
          eq(solicitacoesNavegador.estado, 'PENDENTE'),
        ),
      );
    const id = randomUUID();
    const segredo = generateToken();
    const codigo = generateShortCode();
    const expiraEm = new Date(agora.getTime() + SOLICITACAO_TTL_MS);
    await tx.insert(solicitacoesNavegador).values({
      id,
      userId: dados.userId,
      segredoHash: sha256Hex(segredo),
      codigoHash: hashCodigo(id, codigo),
      nome: dados.nome,
      ip: dados.ip,
      userAgent: dados.userAgent?.slice(0, 300) ?? null,
      expiraEm,
    });
    await auditarSeguranca(tx, {
      atorUserId: dados.userId,
      acao: 'NAVEGADOR_SOLICITADO',
      entidadeTipo: 'solicitacao_navegador',
      entidadeId: id,
      dados: { solicitacaoId: id },
    });
    return { id, segredo, codigo, expiraEm };
  }

  async listarPendentes(): Promise<SolicitacaoPendenteListada[]> {
    return this.database.db
      .select({
        id: solicitacoesNavegador.id,
        userId: solicitacoesNavegador.userId,
        usuarioNome: user.name,
        usuarioEmail: user.email,
        nome: solicitacoesNavegador.nome,
        ip: solicitacoesNavegador.ip,
        userAgent: solicitacoesNavegador.userAgent,
        criadaEm: solicitacoesNavegador.criadaEm,
        expiraEm: solicitacoesNavegador.expiraEm,
      })
      .from(solicitacoesNavegador)
      .innerJoin(user, eq(user.id, solicitacoesNavegador.userId))
      .where(
        and(
          eq(solicitacoesNavegador.estado, 'PENDENTE'),
          gt(solicitacoesNavegador.expiraEm, new Date()),
          inArray(user.role, ['ADMIN', 'COLABORADOR']),
        ),
      )
      .orderBy(asc(solicitacoesNavegador.criadaEm));
  }

  /** Solicitação pelo segredo do cookie (sem filtrar estado). */
  async buscarPorSegredo(segredo: string): Promise<{
    id: string;
    userId: string;
  } | null> {
    const [row] = await this.database.db
      .select({
        id: solicitacoesNavegador.id,
        userId: solicitacoesNavegador.userId,
      })
      .from(solicitacoesNavegador)
      .where(eq(solicitacoesNavegador.segredoHash, sha256Hex(segredo)))
      .limit(1);
    return row ?? null;
  }

  /**
   * Aprovação por ADMIN com sessão. O código digitado é conferido por hash,
   * com até 5 tentativas contadas fora da transação (um erro não desfaz a
   * contagem). O papel ADMIN é revalidado dentro da transação.
   */
  async aprovar(
    aprovadorId: string,
    solicitacaoId: string,
    codigoVerificacao: string,
    /** `titular`: o próprio CLIENTE aprova a sua solicitação (nunca um ADMIN). */
    opcoes: { titular?: boolean } = {},
  ): Promise<ResultadoAprovacao> {
    const titularModo = opcoes.titular === true;
    const [tentativa] = await this.database.db
      .update(solicitacoesNavegador)
      .set({
        tentativasCodigo: sql`${solicitacoesNavegador.tentativasCodigo} + 1`,
      })
      .where(
        and(
          eq(solicitacoesNavegador.id, solicitacaoId),
          eq(solicitacoesNavegador.estado, 'PENDENTE'),
          gt(solicitacoesNavegador.expiraEm, new Date()),
          ...(titularModo
            ? [eq(solicitacoesNavegador.userId, aprovadorId)]
            : []),
          lt(
            solicitacoesNavegador.tentativasCodigo,
            SOLICITACAO_MAX_TENTATIVAS_CODIGO,
          ),
        ),
      )
      .returning({
        userId: solicitacoesNavegador.userId,
        codigoHash: solicitacoesNavegador.codigoHash,
        segredoHash: solicitacoesNavegador.segredoHash,
        nome: solicitacoesNavegador.nome,
        ip: solicitacoesNavegador.ip,
        userAgent: solicitacoesNavegador.userAgent,
      });
    if (!tentativa) {
      throw erroHttp(
        409,
        'SOLICITACAO_INDISPONIVEL',
        'Solicitação indisponível para aprovação.',
      );
    }
    if (
      !safeEqual(
        hashCodigo(solicitacaoId, codigoVerificacao),
        tentativa.codigoHash,
      )
    ) {
      throw erroHttp(400, 'CODIGO_INVALIDO', 'Código de verificação inválido.');
    }
    return this.database.db.transaction(async (tx) => {
      // Mesma ordem de trava de uma mudança de papel (linha de user, depois
      // usuarios_seguranca): um rebaixamento em curso termina antes de o papel
      // ser lido, e o aprovador e o titular são travados em ordem fixa de id.
      const [aprovador] = await tx
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, aprovadorId))
        .limit(1)
        .for('share');
      for (const id of [...new Set([aprovadorId, tentativa.userId])].sort()) {
        await this.security.travar(tx, id);
      }
      if (aprovador?.role !== (titularModo ? 'CLIENTE' : 'ADMIN')) {
        throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
      }
      const [titular] = await tx
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, tentativa.userId))
        .limit(1);
      if (
        !titular ||
        (titularModo ? titular.role !== 'CLIENTE' : !isStaffRole(titular.role))
      ) {
        throw erroHttp(
          409,
          'SOLICITACAO_INDISPONIVEL',
          'Solicitação indisponível para aprovação.',
        );
      }
      const agora = new Date();
      const aprovadas = await tx
        .update(solicitacoesNavegador)
        .set({
          estado: 'APROVADA',
          aprovadorId,
          viaAprovacao: 'SESSAO',
          decididaEm: agora,
        })
        .where(
          and(
            eq(solicitacoesNavegador.id, solicitacaoId),
            eq(solicitacoesNavegador.estado, 'PENDENTE'),
            gt(solicitacoesNavegador.expiraEm, agora),
          ),
        )
        .returning({ id: solicitacoesNavegador.id });
      if (aprovadas.length === 0) {
        throw erroHttp(
          409,
          'SOLICITACAO_INDISPONIVEL',
          'Solicitação indisponível para aprovação.',
        );
      }
      const navegador = await this.navegadores.criar(tx, {
        userId: tentativa.userId,
        role: titular.role,
        nome: tentativa.nome,
        segredoHash: tentativa.segredoHash,
        criadoVia: 'APROVACAO',
        atorUserId: aprovadorId,
        solicitacaoId,
      });
      await tx
        .update(solicitacoesNavegador)
        .set({ navegadorId: navegador.id })
        .where(eq(solicitacoesNavegador.id, solicitacaoId));
      await auditarSeguranca(tx, {
        atorUserId: aprovadorId,
        acao: 'NAVEGADOR_APROVADO',
        entidadeTipo: 'solicitacao_navegador',
        entidadeId: solicitacaoId,
        dados: {
          solicitacaoId,
          navegadorId: navegador.id,
          via: 'SESSAO',
          status: 'APROVADA',
        },
      });
      return {
        userId: tentativa.userId,
        navegadorId: navegador.id,
        aviso: {
          nomeNavegador: tentativa.nome,
          quando: agora,
          ip: tentativa.ip,
          userAgent: tentativa.userAgent,
          token: navegador.naoFuiEuToken,
        },
      };
    });
  }

  /** Solicitações pendentes do próprio titular (CLIENTE aprova ou recusa as suas). */
  async listarDoTitular(userId: string): Promise<SolicitacaoPendenteListada[]> {
    return this.database.db
      .select({
        id: solicitacoesNavegador.id,
        userId: solicitacoesNavegador.userId,
        usuarioNome: user.name,
        usuarioEmail: user.email,
        nome: solicitacoesNavegador.nome,
        ip: solicitacoesNavegador.ip,
        userAgent: solicitacoesNavegador.userAgent,
        criadaEm: solicitacoesNavegador.criadaEm,
        expiraEm: solicitacoesNavegador.expiraEm,
      })
      .from(solicitacoesNavegador)
      .innerJoin(user, eq(user.id, solicitacoesNavegador.userId))
      .where(
        and(
          eq(solicitacoesNavegador.userId, userId),
          eq(solicitacoesNavegador.estado, 'PENDENTE'),
          gt(solicitacoesNavegador.expiraEm, new Date()),
        ),
      )
      .orderBy(asc(solicitacoesNavegador.criadaEm));
  }

  async recusar(
    aprovadorId: string,
    solicitacaoId: string,
    /** `titular`: o próprio CLIENTE recusa a sua solicitação. */
    opcoes: { titular?: boolean } = {},
  ): Promise<{ userId: string }> {
    const titularModo = opcoes.titular === true;
    return this.database.db.transaction(async (tx) => {
      const [aprovador] = await tx
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, aprovadorId))
        .limit(1);
      if (aprovador?.role !== (titularModo ? 'CLIENTE' : 'ADMIN')) {
        throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
      }
      const agora = new Date();
      const [recusada] = await tx
        .update(solicitacoesNavegador)
        .set({
          estado: 'RECUSADA',
          aprovadorId,
          decididaEm: agora,
        })
        .where(
          and(
            eq(solicitacoesNavegador.id, solicitacaoId),
            eq(solicitacoesNavegador.estado, 'PENDENTE'),
            gt(solicitacoesNavegador.expiraEm, agora),
            ...(titularModo
              ? [eq(solicitacoesNavegador.userId, aprovadorId)]
              : []),
          ),
        )
        .returning({ userId: solicitacoesNavegador.userId });
      if (!recusada) {
        throw erroHttp(
          409,
          'SOLICITACAO_INDISPONIVEL',
          'Solicitação indisponível.',
        );
      }
      await auditarSeguranca(tx, {
        atorUserId: aprovadorId,
        acao: 'NAVEGADOR_RECUSADO',
        entidadeTipo: 'solicitacao_navegador',
        entidadeId: solicitacaoId,
        dados: { solicitacaoId, status: 'RECUSADA' },
      });
      return { userId: recusada.userId };
    });
  }
}
