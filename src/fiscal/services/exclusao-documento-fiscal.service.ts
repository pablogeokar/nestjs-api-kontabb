import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { AppLogger } from '../../common/logger.service';
import { DatabaseService } from '../../database/database.service';
import {
  ciapAtivoPermanente,
  ciapMovimentos,
  documentosFiscais,
  documentosFiscaisCteEscrituracao,
  documentosFiscaisItens,
  eventosAuditoria,
  fiscalFechamentos,
} from '../../database/schema';
import { StorageService } from '../../storage/storage.service';
import { FiscalClosingService } from './fiscal-closing.service';
import {
  adquirirLockDocumento,
  resolverEscopoFechamentoDocumento,
} from './fiscal-lock-protocol';

/**
 * Política de exclusão individual de documento fiscal (decisão de
 * 05/12/2026): por enquanto, só CT-e em que a empresa não é tomadora nem
 * prestadora do serviço. Esse documento nunca será escriturado por ela, então
 * excluí-lo não apaga evidência de uma obrigação da empresa.
 */
export const MOTIVO_CTE_EXCLUIVEL = 'CLIENTE_NAO_E_TOMADOR_NEM_PRESTADOR';

export function documentoPodeSerExcluido(documento: {
  tipoDocumento: string;
  escrituracaoStatus: string;
  cteEscrituravel: boolean | null;
  cteMotivoNaoEscrituravel: string | null;
}): boolean {
  return (
    documento.tipoDocumento === 'CTE' &&
    documento.escrituracaoStatus === 'NAO_ESCRITURAVEL' &&
    documento.cteEscrituravel === false &&
    documento.cteMotivoNaoEscrituravel === MOTIVO_CTE_EXCLUIVEL
  );
}

/**
 * Condição SQL equivalente a `documentoPodeSerExcluido`, para a listagem
 * informar à tela onde mostrar o botão. O backend revalida na exclusão.
 */
export function documentoPodeSerExcluidoSql() {
  // Colunas qualificadas à mão: numa consulta de tabela única o Drizzle omite
  // o nome da tabela, e `"id"` dentro da subconsulta passaria a apontar para a
  // própria escrituração do CT-e (o EXISTS daria sempre falso).
  return sql<boolean>`(${sql.raw('"documentos_fiscais"."tipo_documento"')} = 'CTE'
    AND ${sql.raw('"documentos_fiscais"."escrituracao_status"')} = 'NAO_ESCRITURAVEL'
    AND EXISTS (
      SELECT 1 FROM documentos_fiscais_cte_escrituracao cte_exclusao
      WHERE cte_exclusao.documento_fiscal_id = ${sql.raw('"documentos_fiscais"."id"')}
        AND cte_exclusao.escrituravel = false
        AND cte_exclusao.motivo_nao_escrituravel = ${MOTIVO_CTE_EXCLUIVEL}
    ))`;
}

export interface ResultadoExclusaoDocumento {
  documento_id: string;
  tipo_documento: string;
  objetos_nao_removidos: number;
}

@Injectable()
export class ExclusaoDocumentoFiscalService {
  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
    private readonly logger: AppLogger,
    private readonly closing: FiscalClosingService,
  ) {}

  /**
   * Exclui o documento, seus dados dependentes (escrituração do CT-e, eventos,
   * itens) e, depois do commit, o XML e o PDF no storage. A elegibilidade é
   * relida sob o lock do documento. Recusa quando a competência tem fechamento
   * fechado ou quando há vínculo com o CIAP.
   */
  async excluir(input: {
    documentoId: string;
    actorUserId: string;
    requestId: string;
  }): Promise<ResultadoExclusaoDocumento> {
    const [previo] = await this.database.db
      .select({
        clienteId: documentosFiscais.clienteId,
        chaveAcesso: documentosFiscais.chaveAcesso,
      })
      .from(documentosFiscais)
      .where(eq(documentosFiscais.id, input.documentoId))
      .limit(1);
    if (!previo)
      throw new NotFoundException('Documento fiscal não encontrado.');

    const removido = await this.database.db.transaction(async (tx) => {
      // Protocolo de locks: documento, depois fechamento.
      await adquirirLockDocumento(tx, previo.clienteId, previo.chaveAcesso);
      const [documento] = await tx
        .select({
          id: documentosFiscais.id,
          clienteId: documentosFiscais.clienteId,
          tipoDocumento: documentosFiscais.tipoDocumento,
          modelo: documentosFiscais.modelo,
          nsu: documentosFiscais.nsu,
          escrituracaoStatus: documentosFiscais.escrituracaoStatus,
          dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
          dataEmissao: documentosFiscais.dataEmissao,
          xmlKey: documentosFiscais.xmlKey,
          danfeKey: documentosFiscais.danfeKey,
          cteEscrituravel: documentosFiscaisCteEscrituracao.escrituravel,
          cteMotivoNaoEscrituravel:
            documentosFiscaisCteEscrituracao.motivoNaoEscrituravel,
        })
        .from(documentosFiscais)
        .leftJoin(
          documentosFiscaisCteEscrituracao,
          eq(
            documentosFiscaisCteEscrituracao.documentoFiscalId,
            documentosFiscais.id,
          ),
        )
        .where(eq(documentosFiscais.id, input.documentoId))
        .limit(1);
      if (!documento)
        throw new NotFoundException('Documento fiscal não encontrado.');
      if (!documentoPodeSerExcluido(documento))
        throw new UnprocessableEntityException(
          'Só é possível excluir CT-e em que a empresa não é tomadora nem prestadora do serviço.',
        );

      const escopo = resolverEscopoFechamentoDocumento(documento);
      if (escopo) {
        await this.closing.withEscopoLock(tx, escopo, async () => {
          const [fechado] = await tx
            .select({ obrigacao: fiscalFechamentos.obrigacao })
            .from(fiscalFechamentos)
            .where(
              and(
                eq(fiscalFechamentos.clienteId, documento.clienteId),
                eq(fiscalFechamentos.competencia, `${escopo.competencia}-01`),
                eq(fiscalFechamentos.estado, 'FECHADO'),
                eq(fiscalFechamentos.corrente, true),
              ),
            )
            .limit(1);
          if (fechado)
            throw new ConflictException(
              `A competência ${escopo.competencia} possui fechamento fiscal (${fechado.obrigacao}) já fechado. Reabra o fechamento antes de excluir o documento.`,
            );
        });
      }

      // Vínculo com o CIAP (pelo documento ou por item) impede a exclusão: a
      // FK anularia o vínculo em silêncio.
      const itens = await tx
        .select({ id: documentosFiscaisItens.id })
        .from(documentosFiscaisItens)
        .where(eq(documentosFiscaisItens.documentoFiscalId, documento.id));
      const idsItens = itens.map((i) => i.id);
      const comCiap = await tx
        .select({ id: ciapAtivoPermanente.id })
        .from(ciapAtivoPermanente)
        .where(eq(ciapAtivoPermanente.documentoFiscalId, documento.id))
        .limit(1);
      const movimentos = await tx
        .select({ id: ciapMovimentos.id })
        .from(ciapMovimentos)
        .where(
          idsItens.length
            ? or(
                eq(ciapMovimentos.documentoFiscalId, documento.id),
                inArray(ciapMovimentos.documentoFiscalItemId, idsItens),
              )
            : eq(ciapMovimentos.documentoFiscalId, documento.id),
        )
        .limit(1);
      if (comCiap.length > 0 || movimentos.length > 0)
        throw new ConflictException(
          'O documento está vinculado ao CIAP e não pode ser excluído.',
        );

      await tx
        .delete(documentosFiscais)
        .where(eq(documentosFiscais.id, documento.id));
      return documento;
    });

    await this.database.db
      .insert(eventosAuditoria)
      .values({
        atorUserId: input.actorUserId,
        acao: 'DOCUMENTO_FISCAL_EXCLUIDO',
        entidadeTipo: 'CLIENTE',
        entidadeId: removido.clienteId,
        dados: {
          documentoId: removido.id,
          tipoDocumento: removido.tipoDocumento,
          modelo: removido.modelo,
          origem: removido.nsu > 0 ? 'DISTRIBUICAO_SEFAZ' : 'IMPORTACAO',
          motivo: MOTIVO_CTE_EXCLUIVEL,
          requestId: input.requestId,
        },
      })
      .catch((error: unknown) => {
        this.logger.error('fiscal_document_delete_audit_failed', error, {
          requestId: input.requestId,
          userId: input.actorUserId,
          entityType: 'CLIENTE',
          entityId: removido.clienteId,
          operation: 'excluir_documento_fiscal',
        });
      });

    // Storage depois do commit: falha aqui não desfaz a exclusão (objeto
    // órfão é preferível a registro sem XML) e fica registrada em log.
    const chaves = [removido.xmlKey, removido.danfeKey].filter(
      (chave): chave is string => Boolean(chave),
    );
    const { failedKeys } = await this.storage.deleteMany(chaves);
    if (failedKeys.length > 0)
      this.logger.error(
        'fiscal_document_delete_cleanup_failed',
        new Error(`${failedKeys.length} objeto(s) não removido(s) do R2`),
        {
          requestId: input.requestId,
          userId: input.actorUserId,
          entityType: 'CLIENTE',
          entityId: removido.clienteId,
          operation: 'excluir_documento_fiscal',
        },
      );

    return {
      documento_id: removido.id,
      tipo_documento: removido.tipoDocumento,
      objetos_nao_removidos: failedKeys.length,
    };
  }
}
