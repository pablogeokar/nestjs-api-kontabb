import { Injectable } from '@nestjs/common';
import {
  and,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  or,
  type SQL,
} from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  session,
  tokensNaoFuiEu,
  user,
} from '../database/schema';
import { auditarSeguranca } from './staff-audit';
import { erroHttp } from './staff-errors';
import { generateToken, sha256Hex } from './security-tokens';
import { isStaffRole } from './session-policy';
import {
  StaffSecurityService,
  type DbTransaction,
} from './staff-security.service';

export const NAVEGADOR_TTL_NAO_ADMIN_MS = 30 * 24 * 60 * 60 * 1000;
export const NAVEGADOR_MFA_RECENTE_MS = 5 * 60 * 1000;

export const NAO_FUI_EU_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export type CriadoVia =
  'PRIMEIRO' | 'APROVACAO' | 'CONVITE' | 'ATIVACAO_CLIENTE' | 'RECUPERACAO';
/** Filtros da listagem administrativa de navegadores. */
export interface FiltroNavegadores {
  papel?: 'STAFF' | 'CLIENTE';
  busca?: string;
  limite?: number;
}
export const LISTA_NAVEGADORES_LIMITE_PADRAO = 200;
export const LISTA_NAVEGADORES_LIMITE_MAXIMO = 500;

export interface NavegadorListado {
  id: string;
  nome: string;
  criadoVia: string;
  criadoEm: Date;
  ultimoLoginEm: Date | null;
  expiraEm: Date | null;
  revogadoEm: Date | null;
  atual: boolean;
}

export interface NavegadorStaffListado extends NavegadorListado {
  userId: string;
  usuarioNome: string;
  usuarioEmail: string;
  usuarioRole: string;
}

export interface AtorRevogacao {
  id: string;
  role: string;
  /** Sessão atual: navegador e confirmação MFA (para ADMIN sobre outro titular). */
  navegadorId: string | null;
  mfaConfirmadoEm: Date | null;
}

@Injectable()
export class NavegadoresService {
  constructor(
    private readonly database: DatabaseService,
    private readonly security: StaffSecurityService,
  ) {}

  /** ADMIN e CLIENTE não têm prazo de confiança; COLABORADOR expira em 30 dias. */
  static semPrazo(role: string): boolean {
    return role === 'ADMIN' || role === 'CLIENTE';
  }
  /** `null` = sem expiração (ADMIN e CLIENTE). */
  static calcularExpiracao(role: string, agora = new Date()): Date | null {
    return NavegadoresService.semPrazo(role)
      ? null
      : new Date(agora.getTime() + NAVEGADOR_TTL_NAO_ADMIN_MS);
  }

  /**
   * Trava do primeiro cadastro: só quem insere a linha singleton ganha. O
   * perdedor espera o commit do vencedor e não insere. Nunca consulta
   * "existe navegador" em outra tabela.
   */
  async reivindicarPrimeiro(
    tx: DbTransaction,
    navegadorId: string,
    userId: string,
  ): Promise<boolean> {
    const rows = await tx
      .insert(navegadoresPrimeiroCadastro)
      .values({ navegadorId, userId })
      .onConflictDoNothing()
      .returning({ id: navegadoresPrimeiroCadastro.id });
    return rows.length === 1;
  }

  /**
   * Cria o navegador. Todo caminho de criação de staff grava o marco (sem efeito
   * se já existe), então "alguma vez existiu navegador" nunca fica falso;
   * navegador de CLIENTE não grava o marco (D10). Todo caminho também grava o
   * token do link "não fui eu" (só o hash vai ao banco) e o devolve cru ao
   * chamador, que o entrega ao e-mail depois do commit.
   */
  async criar(
    tx: DbTransaction,
    dados: {
      id?: string;
      userId: string;
      role: string;
      nome: string;
      segredoHash: string;
      criadoVia: CriadoVia;
      atorUserId: string | null;
      solicitacaoId?: string;
    },
  ): Promise<{ id: string; expiraEm: Date | null; naoFuiEuToken: string }> {
    const expiraEm = NavegadoresService.calcularExpiracao(dados.role);
    const [row] = await tx
      .insert(navegadoresAutorizados)
      .values({
        ...(dados.id ? { id: dados.id } : {}),
        userId: dados.userId,
        nome: dados.nome,
        segredoHash: dados.segredoHash,
        criadoVia: dados.criadoVia,
        expiraEm,
        ultimoLoginEm: null,
      })
      .returning({ id: navegadoresAutorizados.id });
    if (isStaffRole(dados.role)) {
      await tx
        .insert(navegadoresPrimeiroCadastro)
        .values({ navegadorId: row.id, userId: dados.userId })
        .onConflictDoNothing();
    }
    const naoFuiEuToken = generateToken();
    await tx.insert(tokensNaoFuiEu).values({
      navegadorId: row.id,
      userId: dados.userId,
      tokenHash: sha256Hex(naoFuiEuToken),
      expiraEm: new Date(Date.now() + NAO_FUI_EU_TTL_MS),
    });
    await auditarSeguranca(tx, {
      atorUserId: dados.atorUserId,
      acao: 'NAVEGADOR_CADASTRADO',
      entidadeTipo: 'navegador',
      entidadeId: row.id,
      dados: {
        navegadorId: row.id,
        criadoVia: dados.criadoVia,
        ...(dados.solicitacaoId ? { solicitacaoId: dados.solicitacaoId } : {}),
      },
    });
    return { id: row.id, expiraEm, naoFuiEuToken };
  }

  /** Navegador do titular identificado pelo segredo do cookie, ainda válido. */
  async buscarConhecido(
    tx: DbTransaction,
    userId: string,
    role: string,
    segredo: string,
  ): Promise<{ id: string; expiraEm: Date | null } | null> {
    const agora = new Date();
    const [row] = await tx
      .select({
        id: navegadoresAutorizados.id,
        expiraEm: navegadoresAutorizados.expiraEm,
      })
      .from(navegadoresAutorizados)
      .where(
        and(
          eq(navegadoresAutorizados.userId, userId),
          eq(navegadoresAutorizados.segredoHash, sha256Hex(segredo)),
          isNull(navegadoresAutorizados.revogadoEm),
          NavegadoresService.semPrazo(role)
            ? or(
                isNull(navegadoresAutorizados.expiraEm),
                gt(navegadoresAutorizados.expiraEm, agora),
              )
            : gt(navegadoresAutorizados.expiraEm, agora),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** Navegador por id, usado após aprovação (precisa estar vigente). */
  async buscarVigente(
    tx: DbTransaction,
    userId: string,
    role: string,
    navegadorId: string,
  ): Promise<{
    id: string;
    expiraEm: Date | null;
    segredoHash: string;
  } | null> {
    const agora = new Date();
    const [row] = await tx
      .select({
        id: navegadoresAutorizados.id,
        expiraEm: navegadoresAutorizados.expiraEm,
        segredoHash: navegadoresAutorizados.segredoHash,
      })
      .from(navegadoresAutorizados)
      .where(
        and(
          eq(navegadoresAutorizados.id, navegadorId),
          eq(navegadoresAutorizados.userId, userId),
          isNull(navegadoresAutorizados.revogadoEm),
          NavegadoresService.semPrazo(role)
            ? or(
                isNull(navegadoresAutorizados.expiraEm),
                gt(navegadoresAutorizados.expiraEm, agora),
              )
            : gt(navegadoresAutorizados.expiraEm, agora),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async registrarLogin(tx: DbTransaction, navegadorId: string): Promise<void> {
    await tx
      .update(navegadoresAutorizados)
      .set({ ultimoLoginEm: new Date() })
      .where(eq(navegadoresAutorizados.id, navegadorId));
  }

  async listarProprios(
    userId: string,
    navegadorAtualId: string | null,
  ): Promise<NavegadorListado[]> {
    const rows = await this.database.db
      .select({
        id: navegadoresAutorizados.id,
        nome: navegadoresAutorizados.nome,
        criadoVia: navegadoresAutorizados.criadoVia,
        criadoEm: navegadoresAutorizados.criadoEm,
        ultimoLoginEm: navegadoresAutorizados.ultimoLoginEm,
        expiraEm: navegadoresAutorizados.expiraEm,
        revogadoEm: navegadoresAutorizados.revogadoEm,
      })
      .from(navegadoresAutorizados)
      .where(eq(navegadoresAutorizados.userId, userId))
      .orderBy(desc(navegadoresAutorizados.criadoEm));
    return rows.map((row) => ({ ...row, atual: row.id === navegadorAtualId }));
  }

  /** ADMIN: navegadores de staff ou de clientes, com busca por nome/e-mail. */
  async listar(
    navegadorAtualId: string | null,
    filtro: FiltroNavegadores = {},
  ): Promise<NavegadorStaffListado[]> {
    const papeis =
      filtro.papel === 'CLIENTE' ? ['CLIENTE'] : ['ADMIN', 'COLABORADOR'];
    const condicoes: SQL[] = [inArray(user.role, papeis)];
    const busca = filtro.busca?.trim();
    if (busca) {
      const padrao = `%${busca.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const achado = or(ilike(user.name, padrao), ilike(user.email, padrao));
      if (achado) condicoes.push(achado);
    }
    const limite = Math.min(
      Math.max(filtro.limite ?? LISTA_NAVEGADORES_LIMITE_PADRAO, 1),
      LISTA_NAVEGADORES_LIMITE_MAXIMO,
    );
    const rows = await this.database.db
      .select({
        id: navegadoresAutorizados.id,
        userId: navegadoresAutorizados.userId,
        nome: navegadoresAutorizados.nome,
        criadoVia: navegadoresAutorizados.criadoVia,
        criadoEm: navegadoresAutorizados.criadoEm,
        ultimoLoginEm: navegadoresAutorizados.ultimoLoginEm,
        expiraEm: navegadoresAutorizados.expiraEm,
        revogadoEm: navegadoresAutorizados.revogadoEm,
        usuarioNome: user.name,
        usuarioEmail: user.email,
        usuarioRole: user.role,
      })
      .from(navegadoresAutorizados)
      .innerJoin(user, eq(user.id, navegadoresAutorizados.userId))
      .where(and(...condicoes))
      .orderBy(desc(navegadoresAutorizados.criadoEm))
      .limit(limite);
    return rows.map((row) => ({ ...row, atual: row.id === navegadorAtualId }));
  }

  /**
   * Revoga o navegador e apaga as sessões dele (as EXTENSAO caem em cascade).
   * O titular revoga o próprio; ADMIN revoga os de qualquer papel com MFA recente. A
   * trava da linha de segurança do titular serializa com a emissão de sessão.
   */
  async revogar(
    ator: AtorRevogacao,
    navegadorId: string,
  ): Promise<{ titularId: string }> {
    const [alvo] = await this.database.db
      .select({
        userId: navegadoresAutorizados.userId,
      })
      .from(navegadoresAutorizados)
      .where(eq(navegadoresAutorizados.id, navegadorId))
      .limit(1);
    if (!alvo) {
      throw erroHttp(
        404,
        'NAVEGADOR_NAO_ENCONTRADO',
        'Navegador não encontrado.',
      );
    }
    return this.database.db.transaction(async (tx) => {
      await this.security.travar(tx, alvo.userId);
      const [dono] = await tx
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, alvo.userId))
        .limit(1);
      const proprio = alvo.userId === ator.id;
      if (!proprio) {
        const mfaRecente =
          ator.mfaConfirmadoEm !== null &&
          Date.now() - ator.mfaConfirmadoEm.getTime() <=
            NAVEGADOR_MFA_RECENTE_MS;
        if (ator.role !== 'ADMIN' || !dono) {
          throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
        }
        if (!mfaRecente) {
          throw erroHttp(
            403,
            'MFA_RECENTE_NECESSARIO',
            'Confirme o código do autenticador para continuar.',
          );
        }
      }
      const revogados = await tx
        .update(navegadoresAutorizados)
        .set({
          revogadoEm: new Date(),
          revogadoPor: ator.id,
          motivoRevogacao: proprio
            ? 'REVOGADO_PELO_TITULAR'
            : 'REVOGADO_POR_ADMIN',
        })
        .where(
          and(
            eq(navegadoresAutorizados.id, navegadorId),
            isNull(navegadoresAutorizados.revogadoEm),
          ),
        )
        .returning({ id: navegadoresAutorizados.id });
      if (revogados.length === 0) {
        throw erroHttp(409, 'NAVEGADOR_JA_REVOGADO', 'Navegador já revogado.');
      }
      await tx.delete(session).where(eq(session.navegadorId, navegadorId));
      await auditarSeguranca(tx, {
        atorUserId: ator.id,
        acao: 'NAVEGADOR_REVOGADO',
        entidadeTipo: 'navegador',
        entidadeId: navegadorId,
        dados: {
          navegadorId,
          motivo: proprio ? 'REVOGADO_PELO_TITULAR' : 'REVOGADO_POR_ADMIN',
        },
      });
      return { titularId: alvo.userId };
    });
  }

  novoSegredo(): { segredo: string; hash: string } {
    const segredo = generateToken();
    return { segredo, hash: sha256Hex(segredo) };
  }
}
