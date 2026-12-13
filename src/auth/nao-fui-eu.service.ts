import { Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  navegadoresAutorizados,
  session,
  solicitacoesNavegador,
  tokensNaoFuiEu,
} from '../database/schema';
import { sha256Hex } from './security-tokens';
import { auditarSeguranca } from './staff-audit';
import { StaffAvisosService } from './staff-avisos.service';
import { erroHttp } from './staff-errors';
import { StaffSecurityService } from './staff-security.service';

const FORMATO_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LIMITE_POR_TOKEN = 5;
const JANELA_POR_TOKEN_MS = 60 * 60 * 1000;

/** Um só erro para token inexistente, expirado, reutilizado ou malformado. */
const LINK_INVALIDO = () =>
  erroHttp(400, 'LINK_INVALIDO', 'Link inválido ou expirado.');

/**
 * Link "não fui eu" (D13): o titular contesta o cadastro de um navegador.
 * Confirmar revoga o navegador e apaga as sessões dele, cancela solicitações
 * da conta e consome o token. Não autentica nem cria sessão.
 */
@Injectable()
export class NaoFuiEuService {
  constructor(
    private readonly database: DatabaseService,
    private readonly security: StaffSecurityService,
    private readonly avisos: StaffAvisosService,
    private readonly rateLimit: RateLimitService,
  ) {}

  async confirmar(token: string): Promise<{ revogado: true }> {
    if (typeof token !== 'string' || !FORMATO_TOKEN.test(token)) {
      throw LINK_INVALIDO();
    }
    const hash = sha256Hex(token);
    await this.rateLimit.consume({
      key: `nao-fui-eu:${hash.slice(0, 32)}`,
      limit: LIMITE_POR_TOKEN,
      windowMs: JANELA_POR_TOKEN_MS,
    });
    // Descobre o titular sem travar; a trava de segurança vem antes da do token.
    const [previa] = await this.database.db
      .select({ userId: tokensNaoFuiEu.userId })
      .from(tokensNaoFuiEu)
      .where(eq(tokensNaoFuiEu.tokenHash, hash))
      .limit(1);
    if (!previa) throw LINK_INVALIDO();
    const resultado = await this.database.db.transaction(async (tx) => {
      await this.security.travar(tx, previa.userId);
      const agora = new Date();
      // UPDATE condicional: dois POST paralelos, só um consome o token.
      const [consumido] = await tx
        .update(tokensNaoFuiEu)
        .set({ usadoEm: agora })
        .where(
          and(
            eq(tokensNaoFuiEu.tokenHash, hash),
            isNull(tokensNaoFuiEu.usadoEm),
            gt(tokensNaoFuiEu.expiraEm, agora),
          ),
        )
        .returning({
          navegadorId: tokensNaoFuiEu.navegadorId,
          userId: tokensNaoFuiEu.userId,
        });
      if (!consumido) throw LINK_INVALIDO();
      await tx
        .update(navegadoresAutorizados)
        .set({
          revogadoEm: agora,
          revogadoPor: null,
          motivoRevogacao: 'NAO_FUI_EU',
        })
        .where(
          and(
            eq(navegadoresAutorizados.id, consumido.navegadorId),
            isNull(navegadoresAutorizados.revogadoEm),
          ),
        );
      await tx
        .delete(session)
        .where(eq(session.navegadorId, consumido.navegadorId));
      await tx
        .update(solicitacoesNavegador)
        .set({ estado: 'CANCELADA', decididaEm: agora })
        .where(
          and(
            eq(solicitacoesNavegador.userId, consumido.userId),
            inArray(solicitacoesNavegador.estado, ['PENDENTE', 'APROVADA']),
          ),
        );
      await auditarSeguranca(tx, {
        atorUserId: null,
        acao: 'NAO_FUI_EU_CONFIRMADO',
        entidadeTipo: 'navegador',
        entidadeId: consumido.navegadorId,
        dados: {
          navegadorId: consumido.navegadorId,
          usuarioId: consumido.userId,
        },
      });
      return consumido;
    });
    this.avisos.avisarTitular(resultado.userId, 'NAO_FUI_EU');
    this.avisos.avisarAdminsNaoFuiEu(resultado.userId);
    return { revogado: true };
  }
}
