import { Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  navegadoresAutorizados,
  pareamentosExtensao,
  session,
  user,
} from '../database/schema';
import { generateToken, safeEqual, sha256Hex } from './security-tokens';
import { isStaffRole } from './session-policy';
import { auditarSeguranca } from './staff-audit';
import { erroHttp } from './staff-errors';
import { StaffExtensionConfig } from './staff-extension-config';
import { StaffSecurityService } from './staff-security.service';

export const PAREAMENTO_TTL_MS = 60 * 1000;
export const SESSAO_EXTENSAO_TTL_MS = 60 * 60 * 1000;
const PAREAMENTO_LIMITE = 10;
const PAREAMENTO_JANELA_MS = 15 * 60 * 1000;
const RESGATE_LIMITE = 30;
const RESGATE_JANELA_MS = 60 * 1000;

const PAREAMENTO_INVALIDO = () =>
  erroHttp(401, 'PAREAMENTO_INVALIDO', 'Pareamento inválido ou expirado.');
const SESSAO_INVALIDA = () =>
  erroHttp(401, 'SESSAO_INVALIDA', 'Sessão inválida ou expirada.');

export interface ContextoResgate {
  ip: string | null;
  userAgent: string | null;
}

/**
 * Pareamento da extensão com a sessão web (PKCE S256, código de uso único de
 * 60 s). Toda confirmação trava `usuarios_seguranca` primeiro. Nenhum código,
 * verificador ou token vai a log, auditoria ou mensagem de erro.
 */
@Injectable()
export class PareamentoExtensaoService {
  constructor(
    private readonly database: DatabaseService,
    private readonly security: StaffSecurityService,
    private readonly extensoes: StaffExtensionConfig,
    private readonly rateLimit: RateLimitService,
  ) {}

  async autorizar(
    ator: { userId: string; sessionId: string },
    extensaoId: string,
    desafio: string,
  ): Promise<{ codigo: string; expiraEm: Date }> {
    if (!this.extensoes.isAllowed(extensaoId)) {
      throw erroHttp(
        403,
        'EXTENSAO_NAO_PERMITIDA',
        'Extensão não permitida neste ambiente.',
      );
    }
    await this.rateLimit.consume({
      key: `ext-pareamento:${ator.userId}`,
      limit: PAREAMENTO_LIMITE,
      windowMs: PAREAMENTO_JANELA_MS,
    });
    return this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, ator.userId);
      if (!seg) throw SESSAO_INVALIDA();
      const agora = new Date();
      const [origem] = await tx
        .select({
          tipo: session.tipo,
          expiresAt: session.expiresAt,
          versao: session.versaoSeguranca,
          navegadorId: session.navegadorId,
          role: user.role,
        })
        .from(session)
        .innerJoin(user, eq(user.id, session.userId))
        .where(
          and(eq(session.id, ator.sessionId), eq(session.userId, ator.userId)),
        );
      if (
        !origem ||
        origem.tipo !== 'WEB_STAFF' ||
        !isStaffRole(origem.role) ||
        origem.expiresAt.getTime() <= agora.getTime() ||
        origem.versao !== seg.versaoSeguranca ||
        !origem.navegadorId
      ) {
        throw SESSAO_INVALIDA();
      }
      // Um único código pendente por sessão web.
      await tx
        .delete(pareamentosExtensao)
        .where(
          and(
            eq(pareamentosExtensao.sessaoOrigemId, ator.sessionId),
            isNull(pareamentosExtensao.consumidoEm),
          ),
        );
      const codigo = generateToken();
      const expiraEm = new Date(agora.getTime() + PAREAMENTO_TTL_MS);
      await tx.insert(pareamentosExtensao).values({
        userId: ator.userId,
        sessaoOrigemId: ator.sessionId,
        navegadorId: origem.navegadorId,
        extensaoId,
        desafio,
        codigoHash: sha256Hex(codigo),
        versaoSeguranca: seg.versaoSeguranca,
        expiraEm,
      });
      return { codigo, expiraEm };
    });
  }

  /** Toda falha vira 401 PAREAMENTO_INVALIDO, sem distinguir o motivo. */
  async resgatar(
    extensaoIdDaOrigem: string,
    codigo: string,
    verificador: string,
    ctx: ContextoResgate,
  ): Promise<{
    sessao: { token: string; expiraEm: Date };
    usuario: { id: string; name: string; email: string; role: string };
  }> {
    if (!this.extensoes.isAllowed(extensaoIdDaOrigem)) {
      throw PAREAMENTO_INVALIDO();
    }
    // Limite por extensão permitida (nunca por IP, código ou verificador).
    await this.rateLimit.consume({
      key: `ext-resgate:${extensaoIdDaOrigem}`,
      limit: RESGATE_LIMITE,
      windowMs: RESGATE_JANELA_MS,
    });
    const codigoHash = sha256Hex(codigo);
    const resultado = await this.database.db.transaction(async (tx) => {
      // Ordem única de travas: usuário de segurança antes do código.
      const [previa] = await tx
        .select({ userId: pareamentosExtensao.userId })
        .from(pareamentosExtensao)
        .where(eq(pareamentosExtensao.codigoHash, codigoHash));
      if (!previa) return null;
      const seg = await this.security.travar(tx, previa.userId);
      const [par] = await tx
        .select()
        .from(pareamentosExtensao)
        .where(eq(pareamentosExtensao.codigoHash, codigoHash))
        .for('update');
      const agora = new Date();
      if (
        !seg ||
        !par ||
        par.consumidoEm !== null ||
        par.expiraEm.getTime() <= agora.getTime()
      ) {
        return null;
      }
      // Qualquer falha a partir daqui queima o código (commit, sem lançar).
      const queimar = async () => {
        await tx
          .update(pareamentosExtensao)
          .set({ consumidoEm: agora })
          .where(eq(pareamentosExtensao.id, par.id));
        return null;
      };
      const desafioCalculado = createHash('sha256')
        .update(verificador, 'utf8')
        .digest('base64url');
      if (
        par.extensaoId !== extensaoIdDaOrigem ||
        !safeEqual(desafioCalculado, par.desafio)
      ) {
        return queimar();
      }
      const [origem] = await tx
        .select({
          tipo: session.tipo,
          expiresAt: session.expiresAt,
          versao: session.versaoSeguranca,
          navegadorId: session.navegadorId,
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          navRevogadoEm: navegadoresAutorizados.revogadoEm,
          navExpiraEm: navegadoresAutorizados.expiraEm,
        })
        .from(session)
        .innerJoin(user, eq(user.id, session.userId))
        .innerJoin(
          navegadoresAutorizados,
          and(
            eq(navegadoresAutorizados.id, par.navegadorId),
            eq(navegadoresAutorizados.userId, par.userId),
          ),
        )
        .where(
          and(
            eq(session.id, par.sessaoOrigemId),
            eq(session.userId, par.userId),
          ),
        );
      const navegadorAtivo =
        !!origem &&
        origem.navRevogadoEm === null &&
        (origem.navExpiraEm === null
          ? origem.role === 'ADMIN'
          : origem.navExpiraEm.getTime() > agora.getTime());
      if (
        !origem ||
        origem.tipo !== 'WEB_STAFF' ||
        !isStaffRole(origem.role) ||
        origem.expiresAt.getTime() <= agora.getTime() ||
        origem.versao !== seg.versaoSeguranca ||
        par.versaoSeguranca !== seg.versaoSeguranca ||
        origem.navegadorId !== par.navegadorId ||
        !navegadorAtivo
      ) {
        return queimar();
      }
      const token = generateToken();
      const expiraEm = new Date(
        Math.min(
          agora.getTime() + SESSAO_EXTENSAO_TTL_MS,
          origem.expiresAt.getTime(),
        ),
      );
      const sessaoId = randomBytes(16).toString('hex');
      await tx.insert(session).values({
        id: sessaoId,
        tipo: 'EXTENSAO',
        tokenHash: sha256Hex(token),
        userId: par.userId,
        expiresAt: expiraEm,
        ipAddress: ctx.ip,
        userAgent: ctx.userAgent,
        versaoSeguranca: seg.versaoSeguranca,
        mfaConfirmadoEm: null,
        navegadorId: par.navegadorId,
        sessaoOrigemId: par.sessaoOrigemId,
      });
      await tx
        .update(pareamentosExtensao)
        .set({ consumidoEm: agora })
        .where(eq(pareamentosExtensao.id, par.id));
      await auditarSeguranca(tx, {
        atorUserId: par.userId,
        acao: 'EXTENSAO_PAREADA',
        entidadeTipo: 'sessao',
        entidadeId: sessaoId,
        dados: { navegadorId: par.navegadorId },
      });
      return {
        sessao: { token, expiraEm },
        usuario: {
          id: origem.id,
          name: origem.name,
          email: origem.email,
          role: origem.role,
        },
      };
    });
    if (!resultado) throw PAREAMENTO_INVALIDO();
    return resultado;
  }
}
