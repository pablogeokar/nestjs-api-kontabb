import { eventosAuditoria } from '../database/schema';
import type { DbTransaction } from './staff-security.service';

export type AcaoSegurancaStaff =
  | 'TOTP_ATIVADO'
  | 'NAVEGADOR_CADASTRADO'
  | 'NAVEGADOR_SOLICITADO'
  | 'NAVEGADOR_APROVADO'
  | 'NAVEGADOR_RECUSADO'
  | 'NAVEGADOR_REVOGADO'
  | 'MFA_REAUTENTICADO'
  | 'EXTENSAO_PAREADA'
  | 'CONVITE_SEGURANCA_EMITIDO'
  | 'RECUPERACAO_OPERACIONAL'
  | 'PROTECAO_CLIENTE_ATIVADA'
  | 'CODIGOS_RECUPERACAO_GERADOS'
  | 'CODIGO_RECUPERACAO_USADO'
  | 'PROTECAO_OBRIGATORIA_ALTERADA'
  | 'SEGURANCA_CLIENTE_REINICIADA'
  | 'HABILITACAO_STAFF_EMITIDA'
  | 'NAO_FUI_EU_CONFIRMADO';

/**
 * Auditoria na mesma transação do fato. `dados` só recebe identificadores e
 * rótulos: nunca segredo, código, convite, token ou texto livre. A única
 * identificação textual aceita é `operador` (executor + usuário do SO) nos
 * eventos operacionais; a justificativa fica só em `convites_seguranca`,
 * ligada ao evento por `conviteId`.
 */
export async function auditarSeguranca(
  tx: DbTransaction,
  evento: {
    atorUserId: string | null;
    acao: AcaoSegurancaStaff;
    entidadeTipo:
      'usuario' | 'cliente' | 'navegador' | 'solicitacao_navegador' | 'sessao';
    entidadeId: string;
    dados?: Record<string, string | number | boolean | null>;
  },
): Promise<void> {
  await tx.insert(eventosAuditoria).values({
    atorUserId: evento.atorUserId,
    acao: evento.acao,
    entidadeTipo: evento.entidadeTipo,
    entidadeId: evento.entidadeId,
    dados: evento.dados ?? {},
  });
}
