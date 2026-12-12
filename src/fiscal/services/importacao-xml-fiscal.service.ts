import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import {
  parseCompetenciaMensal,
  type CompetenciaRange,
} from '../fiscal-date.util';
import { AppLogger } from '../../common/logger.service';
import { DatabaseService } from '../../database/database.service';
import {
  cancelamentosFiscaisPendentes,
  clientes,
  documentosFiscais,
  eventosAuditoria,
} from '../../database/schema';
import { StorageService } from '../../storage/storage.service';
import {
  parseManualFiscalXml,
  type ParsedDocumentoFiscal,
  type ParsedEventoCancelamento,
} from './dfe-document.parser';
import { CfopService } from './cfop.service';
import {
  FiscalCteService,
  type CteEscrituracaoPreparada,
} from './fiscal-cte.service';
import { FiscalClosingService } from './fiscal-closing.service';
import {
  adquirirLockDocumento,
  resolverEscopoFechamentoDocumento,
} from './fiscal-lock-protocol';
import { reavaliarDocumentoPosReconciliacao } from './fiscal-aptidao-pos-reconciliacao';
import { aplicarDecisoesFuturasNoDocumento } from './aplicacao-decisao-cfop-futura';
import {
  aptidaoParaUpdate,
  decidirAptidaoDocumento,
} from './politica-aptidao-documento';
import { reconciliarItensDocumento } from './fiscal-item-reconciliation';
import type { RegimeTributario } from '../../clientes/clientes.types';
import {
  buildDocumentoFiscalSpedMetadata,
  documentoNfePrecisaRevisao,
} from './documento-fiscal-sped-metadata';
import type { CfopItemRevisao } from './cfop.service';
import { fiscalXmlObjectKey } from '../fiscal-xml-object-key';

const MAX_XML_FILE_SIZE = 10 * 1024 * 1024;
const ALLOWED_XML_MIMES = new Set([
  'application/xml',
  'text/xml',
  'application/x-xml',
  'application/octet-stream',
  'text/plain',
]);

type ImportStatus = 'IMPORTADO' | 'DUPLICADO' | 'IGNORADO' | 'ERRO';
type TargetStatus = 'IMPORTADO' | 'DUPLICADO' | 'ERRO';

interface ImportTarget {
  id: string;
  cnpj: string;
  razaoSocial: string;
  regimeTributario?: string | null;
  apuraIcms?: boolean;
}

export function prepararNfseEscrituracao(
  target: Pick<ImportTarget, 'cnpj'>,
  documento: ParsedDocumentoFiscal,
) {
  const targetTaxId = normalizeTaxId(target.cnpj);
  const prestadorTaxId = normalizeTaxId(documento.emitenteCnpjCpf);
  const tipoOperacaoEscriturada =
    targetTaxId === prestadorTaxId ? ('SAIDA' as const) : ('ENTRADA' as const);
  const prestadorUf = documento.emitente.uf.toUpperCase();
  const tomadorUf = documento.destinatario?.uf.toUpperCase() ?? '';
  const interestadual = Boolean(
    prestadorUf && tomadorUf && prestadorUf !== tomadorUf,
  );
  const cfop =
    tipoOperacaoEscriturada === 'SAIDA'
      ? interestadual
        ? '6933'
        : '5933'
      : interestadual
        ? '2933'
        : '1933';

  return {
    tipoOperacaoEscriturada,
    revisoes: [] as CfopItemRevisao[],
    itens: documento.itens.map((item) => ({
      ...item,
      cfopXml: cfop,
      cfop,
      tipoOperacaoEscriturada,
      cfopRevisaoNecessaria: false,
      cfopOrigemResolucao: 'NFSE_ABRASF',
      cfopMotivoResolucao:
        'CFOP contábil de serviço sujeito exclusivamente ao ISSQN.',
    })),
  };
}

interface TargetResult {
  cliente_id: string;
  razao_social: string;
  status: TargetStatus;
  pendente_revisao: boolean;
}

export interface FiscalXmlReviewItem {
  numero_item: number;
  descricao: string | null;
  cfop_xml: string;
  cfop_aplicado: string;
  cfop_sugerido: string | null;
}

export interface FiscalXmlReviewIssue {
  codigo:
    | 'CFOP_NAO_CADASTRADO'
    | 'CFOP_DESTINO_NAO_CADASTRADO'
    | 'CFOP_SAIDA_PENDENTE'
    | 'SENTIDO_INDETERMINADO'
    | 'INTEGRIDADE_XML_DIVERGENTE'
    | 'CTE_PENDENTE_REVISAO';
  mensagem: string;
  acao_recomendada: string;
  cliente_id: string;
  razao_social: string;
  numero_documento: string;
  chave_acesso: string;
  itens: FiscalXmlReviewItem[];
}

export interface FiscalXmlFileResult {
  arquivo: string;
  status: ImportStatus;
  mensagem: string;
  tipo_documento?: ParsedDocumentoFiscal['tipoDocumento'];
  chave_acesso?: string;
  importados: number;
  duplicados: number;
  erros: number;
  clientes: TargetResult[];
  revisoes: FiscalXmlReviewIssue[];
}

export interface FiscalXmlImportResult {
  total_arquivos: number;
  importados: number;
  duplicados: number;
  ignorados: number;
  erros: number;
  pendentes_revisao: number;
  resultados: FiscalXmlFileResult[];
}

export interface ExclusaoMovimentacaoMesResult {
  cliente_id: string;
  competencia: string;
  documentos_excluidos: number;
  por_tipo: Record<string, number>;
  /** Documentos do mês vindos da distribuição DF-e, mantidos de propósito. */
  documentos_preservados_sefaz: number;
  objetos_nao_removidos: number;
}

interface PersistDocumentResult {
  status: 'IMPORTADO' | 'DUPLICADO';
  revisoes: FiscalXmlReviewIssue[];
}

@Injectable()
export class ImportacaoXmlFiscalService {
  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
    private readonly logger: AppLogger,
    private readonly cfopService: CfopService,
    private readonly fiscalCteService: FiscalCteService,
    private readonly closing: FiscalClosingService,
  ) {}

  async importar(input: {
    files: Express.Multer.File[];
    actorUserId: string;
    usuarioRepresentadoId?: string;
    requestId: string;
    clienteId?: string;
  }): Promise<FiscalXmlImportResult> {
    const fixedTarget = input.clienteId
      ? await this.findClienteById(input.clienteId)
      : null;
    if (input.clienteId && !fixedTarget) {
      throw new NotFoundException('Empresa não encontrada.');
    }

    const resultados: FiscalXmlFileResult[] = [];
    for (const file of input.files) {
      resultados.push(
        await this.processFile(file, {
          actorUserId: input.actorUserId,
          usuarioRepresentadoId: input.usuarioRepresentadoId,
          requestId: input.requestId,
          fixedTarget,
        }),
      );
    }

    return {
      total_arquivos: resultados.length,
      importados: resultados.reduce((sum, item) => sum + item.importados, 0),
      duplicados: resultados.reduce((sum, item) => sum + item.duplicados, 0),
      ignorados: resultados.filter((item) => item.status === 'IGNORADO').length,
      erros: resultados.reduce((sum, item) => sum + item.erros, 0),
      pendentes_revisao: resultados.reduce(
        (sum, item) =>
          sum +
          item.clientes.filter((cliente) => cliente.pendente_revisao).length,
        0,
      ),
      resultados,
    };
  }

  /**
   * Ingestão interna e idempotente da NFS-e emitida pelo módulo de emissão.
   * Restrita à empresa prestadora: o emitente do XML precisa ser o cliente.
   * Reusa a mesma persistência, escrituração, fechamento e unicidade da
   * importação manual. `cancelada` aplica o evento oficial de cancelamento.
   */
  async projetarNfseEmitida(input: {
    clienteId: string;
    xml: Buffer;
    cancelada: boolean;
    actorUserId: string;
    requestId: string;
  }): Promise<
    | { status: 'IMPORTADO' | 'DUPLICADO'; documentoId: string | null }
    | { status: 'CONFLITO'; motivo: string }
  > {
    const target = await this.findClienteById(input.clienteId);
    if (!target)
      return { status: 'CONFLITO', motivo: 'EMPRESA_NAO_ENCONTRADA' };
    const parsed = parseManualFiscalXml(
      this.normalizeXmlEncoding(this.decodeXml(input.xml)),
    );
    if (
      parsed.status !== 'DOCUMENTO' ||
      parsed.documento.tipoDocumento !== 'NFSE'
    ) {
      return { status: 'CONFLITO', motivo: 'XML_NAO_RECONHECIDO' };
    }
    if (parsed.documento.emitenteCnpjCpf !== target.cnpj) {
      return { status: 'CONFLITO', motivo: 'PRESTADOR_DIVERGENTE' };
    }
    let resultado: PersistDocumentResult;
    try {
      resultado = await this.persistirDocumento({
        target,
        documento: input.cancelada
          ? { ...parsed.documento, situacao: 'CANCELADA' }
          : parsed.documento,
        actorUserId: input.actorUserId,
        requestId: input.requestId,
      });
    } catch (error: unknown) {
      this.logger.error('nfse_projecao_falhou', error, {
        requestId: input.requestId,
        entityType: 'DOCUMENTO_FISCAL',
        operation: 'projetar_nfse_emitida',
      });
      return { status: 'CONFLITO', motivo: 'PERSISTENCIA_FALHOU' };
    }
    const [doc] = await this.database.db
      .select({ id: documentosFiscais.id })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, target.id),
          eq(documentosFiscais.chaveAcesso, parsed.documento.chaveAcesso),
        ),
      )
      .limit(1);
    return { status: resultado.status, documentoId: doc?.id ?? null };
  }

  /**
   * Exclui a movimentação fiscal IMPORTADA MANUALMENTE (nsu = 0) de um mês para
   * que o usuário possa reimportar os XMLs. Documentos obtidos pela distribuição
   * da SEFAZ (nsu > 0) são preservados, pois não seriam recuperáveis pelo
   * controle de NSU. Itens, escrituração de CT-e, eventos e decisões saem em
   * cascata; vínculos do CIAP são anulados (`set null`).
   *
   * Recusa a operação (409) quando alguma obrigação do mês possui fechamento
   * FECHADO corrente, para não invalidar uma entrega congelada.
   */
  async excluirMovimentacaoMes(input: {
    clienteId: string;
    competencia: string;
    actorUserId: string;
    requestId: string;
  }): Promise<ExclusaoMovimentacaoMesResult> {
    let range: CompetenciaRange;
    try {
      range = parseCompetenciaMensal(input.competencia);
    } catch (error: unknown) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Competência inválida.',
      );
    }

    const cliente = await this.findClienteById(input.clienteId);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');

    // O escopo do fechamento recebe 'AAAA-MM' (o serviço normaliza para dia 1);
    // `range.competencia` ('AAAA-MM-01') é usado só na coluna date.
    const escopoFechamento = {
      clienteId: cliente.id,
      obrigacao: 'EFD_ICMS_IPI' as const,
      competencia: input.competencia,
    };

    // NFS-e usa a competência declarada; os demais, o mês de emissão (mesma
    // regra de escopo do fechamento na importação).
    const doMes = and(
      eq(documentosFiscais.clienteId, cliente.id),
      or(
        and(
          ne(documentosFiscais.tipoDocumento, 'NFSE'),
          gte(documentosFiscais.dataEmissao, range.inicio),
          lte(documentosFiscais.dataEmissao, range.fim),
        ),
        and(
          eq(documentosFiscais.tipoDocumento, 'NFSE'),
          or(
            eq(documentosFiscais.competenciaDeclarada, range.competencia),
            and(
              isNull(documentosFiscais.competenciaDeclarada),
              gte(documentosFiscais.dataEmissao, range.inicio),
              lte(documentosFiscais.dataEmissao, range.fim),
            ),
          ),
        ),
      ),
    );

    const { removidos, preservadosSefaz, porTipo } =
      await this.database.db.transaction(
        async (tx) => {
          await this.closing.exigirCompetenciaAbertaParaExclusao(
            tx,
            escopoFechamento,
            'a movimentação',
          );
          const deleted = await tx
            .delete(documentosFiscais)
            .where(and(doMes, eq(documentosFiscais.nsu, 0)))
            .returning({
              id: documentosFiscais.id,
              xmlKey: documentosFiscais.xmlKey,
              danfeKey: documentosFiscais.danfeKey,
              tipoDocumento: documentosFiscais.tipoDocumento,
            });
          // Documentos da distribuição DF-e (nsu > 0) permanecem; informa a
          // quantidade para o usuário entender por que ainda aparecem na lista.
          const [preservados] = await tx
            .select({ total: sql<number>`count(*)::int` })
            .from(documentosFiscais)
            .where(and(doMes, ne(documentosFiscais.nsu, 0)));
          const porTipo: Record<string, number> = {};
          for (const doc of deleted) {
            porTipo[doc.tipoDocumento] = (porTipo[doc.tipoDocumento] ?? 0) + 1;
          }
          if (deleted.length > 0) {
            await tx.insert(eventosAuditoria).values({
              atorUserId: input.actorUserId,
              acao: 'MOVIMENTACAO_FISCAL_MES_EXCLUIDA',
              entidadeTipo: 'CLIENTE',
              entidadeId: cliente.id,
              dados: {
                competencia: input.competencia,
                totalDocumentos: deleted.length,
                porTipo,
                requestId: input.requestId,
              },
            });
          }
          return {
            removidos: deleted,
            preservadosSefaz: Number(preservados?.total ?? 0),
            porTipo,
          };
        },
        { isolationLevel: 'repeatable read' },
      );

    // Limpeza do storage após o commit: falha aqui não desfaz a exclusão
    // (objeto órfão é preferível a registro sem XML) e fica registrada em log.
    const keys = new Set<string>();
    for (const doc of removidos) {
      if (doc.xmlKey) keys.add(doc.xmlKey);
      if (doc.danfeKey) keys.add(doc.danfeKey);
    }
    // Exclusão em lote (DeleteObjects): uma chamada ao R2 por 1000 arquivos,
    // para a resposta não exceder o timeout do proxy em meses volumosos.
    const { failedKeys } = await this.storage.deleteMany(Array.from(keys));
    if (failedKeys.length > 0) {
      this.logger.error(
        'fiscal_month_delete_cleanup_failed',
        new Error(`${failedKeys.length} objeto(s) não removido(s) do R2`),
        {
          requestId: input.requestId,
          userId: input.actorUserId,
          entityType: 'CLIENTE',
          entityId: cliente.id,
          operation: 'excluir_movimentacao_mes',
          failedKeys: failedKeys.slice(0, 50).join(','),
        },
      );
    }

    return {
      cliente_id: cliente.id,
      competencia: input.competencia,
      documentos_excluidos: removidos.length,
      por_tipo: porTipo,
      documentos_preservados_sefaz: preservadosSefaz,
      objetos_nao_removidos: failedKeys.length,
    };
  }

  private async processFile(
    file: Express.Multer.File,
    context: {
      actorUserId: string;
      usuarioRepresentadoId?: string;
      requestId: string;
      fixedTarget: ImportTarget | null;
    },
  ): Promise<FiscalXmlFileResult> {
    const arquivo = this.publicFileName(file.originalname);
    const fileError = this.validateFile(file);
    if (fileError) return this.errorResult(arquivo, fileError);

    const xml = this.normalizeXmlEncoding(this.decodeXml(file.buffer));
    if (!xml.trimStart().startsWith('<')) {
      return this.errorResult(
        arquivo,
        'O conteúdo do arquivo não corresponde a um XML válido.',
      );
    }

    const parsed = parseManualFiscalXml(xml);
    if (parsed.status === 'IGNORADO') {
      return {
        arquivo,
        status: 'IGNORADO',
        mensagem: parsed.motivo,
        importados: 0,
        duplicados: 0,
        erros: 0,
        clientes: [],
        revisoes: [],
      };
    }
    if (parsed.status === 'INVALIDO') {
      return this.errorResult(arquivo, parsed.motivo);
    }
    if (parsed.status === 'CANCELAMENTO') {
      return this.processCancelamento(arquivo, parsed.evento, context);
    }

    const documento = parsed.documento;
    let targets: ImportTarget[];
    if (context.fixedTarget) {
      const targetTaxId = context.fixedTarget.cnpj
        .replace(/[^0-9A-Za-z]/g, '')
        .toUpperCase();
      if (!documento.participantesCnpjCpf.includes(targetTaxId)) {
        return this.errorResult(
          arquivo,
          'O CNPJ/CPF da empresa não consta entre os participantes do documento fiscal.',
          documento,
        );
      }
      targets = [context.fixedTarget];
    } else {
      targets = await this.findClientesForDocument(
        documento.participantesCnpjCpf,
      );
      if (targets.length === 0) {
        return {
          arquivo,
          status: 'IGNORADO',
          mensagem:
            'Nenhum participante do XML corresponde a uma empresa cadastrada.',
          tipo_documento: documento.tipoDocumento,
          chave_acesso: documento.chaveAcesso,
          importados: 0,
          duplicados: 0,
          erros: 0,
          clientes: [],
          revisoes: [],
        };
      }
    }

    const clientesResult: TargetResult[] = [];
    const revisoes: FiscalXmlReviewIssue[] = [];
    for (const target of targets) {
      try {
        const result = await this.persistirDocumento({
          target,
          documento,
          actorUserId: context.actorUserId,
          usuarioRepresentadoId: context.usuarioRepresentadoId,
          requestId: context.requestId,
        });
        revisoes.push(...result.revisoes);
        clientesResult.push({
          cliente_id: target.id,
          razao_social: target.razaoSocial,
          status: result.status,
          pendente_revisao: result.revisoes.length > 0,
        });
      } catch (error: unknown) {
        this.logger.error('fiscal_xml_import_failed', error, {
          requestId: context.requestId,
          userId: context.actorUserId,
          entityType: 'DOCUMENTO_FISCAL',
          entityId: documento.chaveAcesso,
          clienteId: target.id,
          operation: 'importar_xml_fiscal',
        });
        clientesResult.push({
          cliente_id: target.id,
          razao_social: target.razaoSocial,
          status: 'ERRO',
          pendente_revisao: false,
        });
      }
    }

    const importados = clientesResult.filter(
      (item) => item.status === 'IMPORTADO',
    ).length;
    const duplicados = clientesResult.filter(
      (item) => item.status === 'DUPLICADO',
    ).length;
    const erros = clientesResult.filter(
      (item) => item.status === 'ERRO',
    ).length;
    const status: ImportStatus =
      erros > 0 ? 'ERRO' : importados > 0 ? 'IMPORTADO' : 'DUPLICADO';

    return {
      arquivo,
      status,
      mensagem: this.buildResultMessage({ importados, duplicados, erros }),
      tipo_documento: documento.tipoDocumento,
      chave_acesso: documento.chaveAcesso,
      importados,
      duplicados,
      erros,
      clientes: clientesResult,
      revisoes,
    };
  }

  /**
   * Evento de cancelamento (110111) de CT-e/NF-e. Registra o cancelamento por
   * cliente + chave (aplicado quando o documento for importado) e, se o
   * documento já existe, atualiza-o para CANCELADA pelo mesmo fluxo da
   * importação (escrituração desativada, auditoria de cancelamento).
   */
  private async processCancelamento(
    arquivo: string,
    evento: ParsedEventoCancelamento,
    context: {
      actorUserId: string;
      usuarioRepresentadoId?: string;
      requestId: string;
      fixedTarget: ImportTarget | null;
    },
  ): Promise<FiscalXmlFileResult> {
    const base = {
      arquivo,
      tipo_documento: evento.tipoDocumento,
      chave_acesso: evento.chaveAcesso,
    };
    let targets: ImportTarget[] = [];
    let globalStatus: TargetStatus | null = null;
    if (context.fixedTarget) {
      targets = [context.fixedTarget];
    } else {
      // Sem cliente fixo o tomador (CT-e) não é identificável pelo evento:
      // registra o cancelamento por chave, aplicado a qualquer cliente que
      // importe o documento, e também aplica às empresas já conhecidas.
      try {
        globalStatus = await this.registrarCancelamentoPendente(
          null,
          evento,
          context,
        );
        targets = await this.findClientesForCancelamento(evento);
      } catch (error: unknown) {
        this.logger.error('fiscal_xml_cancelamento_failed', error, {
          requestId: context.requestId,
          userId: context.actorUserId,
          entityType: 'DOCUMENTO_FISCAL',
          entityId: evento.chaveAcesso,
          operation: 'importar_evento_cancelamento',
        });
        return this.errorResult(
          arquivo,
          'Não foi possível registrar o evento de cancelamento.',
        );
      }
    }
    if (targets.length === 0 && globalStatus) {
      return {
        ...base,
        status: globalStatus,
        mensagem:
          globalStatus === 'IMPORTADO'
            ? 'Cancelamento registrado; será aplicado quando o documento for importado.'
            : 'Cancelamento já registrado anteriormente.',
        importados: globalStatus === 'IMPORTADO' ? 1 : 0,
        duplicados: globalStatus === 'IMPORTADO' ? 0 : 1,
        erros: 0,
        clientes: [],
        revisoes: [],
      };
    }
    const clientesResult: TargetResult[] = [];
    for (const target of targets) {
      try {
        const status = await this.aplicarCancelamento(target, evento, context);
        clientesResult.push({
          cliente_id: target.id,
          razao_social: target.razaoSocial,
          status,
          pendente_revisao: false,
        });
      } catch (error: unknown) {
        this.logger.error('fiscal_xml_cancelamento_failed', error, {
          requestId: context.requestId,
          userId: context.actorUserId,
          entityType: 'DOCUMENTO_FISCAL',
          entityId: evento.chaveAcesso,
          clienteId: target.id,
          operation: 'importar_evento_cancelamento',
        });
        clientesResult.push({
          cliente_id: target.id,
          razao_social: target.razaoSocial,
          status: 'ERRO',
          pendente_revisao: false,
        });
      }
    }
    const importados = clientesResult.filter(
      (item) => item.status === 'IMPORTADO',
    ).length;
    const duplicados = clientesResult.filter(
      (item) => item.status === 'DUPLICADO',
    ).length;
    const erros = clientesResult.filter(
      (item) => item.status === 'ERRO',
    ).length;
    return {
      ...base,
      status: erros > 0 ? 'ERRO' : importados > 0 ? 'IMPORTADO' : 'DUPLICADO',
      mensagem: `Evento de cancelamento: ${this.buildResultMessage({ importados, duplicados, erros })}`,
      importados,
      duplicados,
      erros,
      clientes: clientesResult,
      revisoes: [],
    };
  }

  private async aplicarCancelamento(
    target: ImportTarget,
    evento: ParsedEventoCancelamento,
    context: {
      actorUserId: string;
      usuarioRepresentadoId?: string;
      requestId: string;
    },
  ): Promise<TargetStatus> {
    const inserted =
      (await this.registrarCancelamentoPendente(target, evento, context)) ===
      'IMPORTADO';
    const [existing] = await this.database.db
      .select({
        situacao: documentosFiscais.situacao,
        xmlKey: documentosFiscais.xmlKey,
      })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, target.id),
          eq(documentosFiscais.chaveAcesso, evento.chaveAcesso),
        ),
      )
      .limit(1);
    // RESUMIDA ainda não tem XML completo: o pendente é aplicado quando o XML
    // do documento chegar.
    if (
      existing &&
      existing.situacao !== 'CANCELADA' &&
      existing.situacao !== 'RESUMIDA'
    ) {
      const stored = await this.storage.download(existing.xmlKey);
      const parsed = parseManualFiscalXml(stored.toString('utf8'));
      if (parsed.status !== 'DOCUMENTO') {
        throw new Error('XML armazenado do documento não pôde ser lido.');
      }
      const result = await this.persistirDocumento({
        target,
        documento: { ...parsed.documento, situacao: 'CANCELADA' },
        actorUserId: context.actorUserId,
        usuarioRepresentadoId: context.usuarioRepresentadoId,
        requestId: context.requestId,
      });
      return result.status;
    }
    return inserted ? 'IMPORTADO' : 'DUPLICADO';
  }

  /** Grava o pendente (cliente ou global) e audita; DUPLICADO se já existia. */
  private async registrarCancelamentoPendente(
    target: ImportTarget | null,
    evento: ParsedEventoCancelamento,
    context: {
      actorUserId: string;
      usuarioRepresentadoId?: string;
      requestId: string;
    },
  ): Promise<TargetStatus> {
    const inserted = await this.database.db
      .insert(cancelamentosFiscaisPendentes)
      .values({
        clienteId: target?.id ?? null,
        chaveAcesso: evento.chaveAcesso,
        tipoDocumento: evento.tipoDocumento,
        protocolo: evento.protocolo,
        dataEvento: evento.dataEvento,
      })
      .onConflictDoNothing(
        target
          ? {
              target: [
                cancelamentosFiscaisPendentes.clienteId,
                cancelamentosFiscaisPendentes.chaveAcesso,
              ],
            }
          : {
              target: cancelamentosFiscaisPendentes.chaveAcesso,
              where: isNull(cancelamentosFiscaisPendentes.clienteId),
            },
      )
      .returning({ id: cancelamentosFiscaisPendentes.id });
    if (inserted.length === 0) return 'DUPLICADO';
    await this.database.db
      .insert(eventosAuditoria)
      .values({
        atorUserId: context.actorUserId,
        acao: 'DOCUMENTO_FISCAL_CANCELAMENTO_EVENTO_IMPORTADO',
        entidadeTipo: target ? 'CLIENTE' : 'DOCUMENTO_FISCAL',
        entidadeId: target?.id ?? evento.chaveAcesso,
        dados: {
          origem: 'UPLOAD_MANUAL',
          usuarioRepresentadoId: context.usuarioRepresentadoId,
          tipoDocumento: evento.tipoDocumento,
          chaveAcesso: evento.chaveAcesso,
          protocolo: evento.protocolo,
          requestId: context.requestId,
        },
      })
      .catch((error: unknown) => {
        this.logger.error('fiscal_xml_cancelamento_audit_failed', error, {
          requestId: context.requestId,
          userId: context.actorUserId,
          entityType: target ? 'CLIENTE' : 'DOCUMENTO_FISCAL',
          entityId: target?.id ?? evento.chaveAcesso,
          operation: 'registrar_auditoria_cancelamento',
        });
      });
    return 'IMPORTADO';
  }
  /** Empresas do emitente (pela chave) e as que já possuem o documento. */
  private async findClientesForCancelamento(
    evento: ParsedEventoCancelamento,
  ): Promise<ImportTarget[]> {
    const columns = {
      id: clientes.id,
      cnpj: clientes.cnpj,
      razaoSocial: clientes.razaoSocial,
      regimeTributario: clientes.regimeTributario,
      apuraIcms: clientes.apuraIcms,
    };
    const [doEmitente, comDocumento] = await Promise.all([
      this.findClientesForDocument([evento.emitenteCnpj]),
      this.database.db
        .select(columns)
        .from(documentosFiscais)
        .innerJoin(clientes, eq(clientes.id, documentosFiscais.clienteId))
        .where(eq(documentosFiscais.chaveAcesso, evento.chaveAcesso)),
    ]);
    const byId = new Map<string, ImportTarget>();
    for (const item of [...doEmitente, ...comDocumento]) {
      byId.set(item.id, item);
    }
    return [...byId.values()];
  }

  private validateFile(file: Express.Multer.File): string | null {
    if (!file.originalname.toLowerCase().endsWith('.xml')) {
      return 'Apenas arquivos com extensão .xml são aceitos.';
    }
    const mime = file.mimetype.toLowerCase().split(';')[0].trim();
    if (mime && !ALLOWED_XML_MIMES.has(mime)) {
      return 'O tipo declarado do arquivo não é compatível com XML.';
    }
    if (!file.buffer.length) return 'O arquivo está vazio.';
    if (
      file.size > MAX_XML_FILE_SIZE ||
      file.buffer.length > MAX_XML_FILE_SIZE
    ) {
      return 'O arquivo excede o limite de 10 MB.';
    }
    return null;
  }

  private decodeXml(buffer: Buffer): string {
    if (buffer[0] === 0xff && buffer[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(buffer.subarray(2));
    }
    if (buffer[0] === 0xfe && buffer[1] === 0xff) {
      const swapped = Buffer.allocUnsafe(buffer.length - 2);
      for (let index = 2; index + 1 < buffer.length; index += 2) {
        swapped[index - 2] = buffer[index + 1];
        swapped[index - 1] = buffer[index];
      }
      return new TextDecoder('utf-16le').decode(swapped);
    }

    const declaration = buffer.subarray(0, 256).toString('latin1');
    if (
      /encoding\s*=\s*["'](?:iso-8859-1|windows-1252)["']/i.test(declaration)
    ) {
      return new TextDecoder('windows-1252').decode(buffer);
    }
    return buffer.toString('utf8').replace(/^\uFEFF/, '');
  }

  private normalizeXmlEncoding(xml: string) {
    return xml.replace(
      /^(\s*<\?xml\b[^>]*\bencoding\s*=\s*)(["'])[^"']+\2/i,
      '$1"UTF-8"',
    );
  }

  private async findClienteById(clienteId: string) {
    const rows = await this.database.db
      .select({
        id: clientes.id,
        cnpj: clientes.cnpj,
        razaoSocial: clientes.razaoSocial,
        regimeTributario: clientes.regimeTributario,
        apuraIcms: clientes.apuraIcms,
      })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);
    return rows[0] ?? null;
  }

  private async findClientesForDocument(participantIds: string[]) {
    if (participantIds.length === 0) return [];
    return this.database.db
      .select({
        id: clientes.id,
        cnpj: clientes.cnpj,
        razaoSocial: clientes.razaoSocial,
        regimeTributario: clientes.regimeTributario,
        apuraIcms: clientes.apuraIcms,
      })
      .from(clientes)
      .where(inArray(clientes.cnpj, participantIds));
  }

  private async persistirDocumento(input: {
    target: ImportTarget;
    documento: ParsedDocumentoFiscal;
    actorUserId: string;
    usuarioRepresentadoId?: string;
    requestId: string;
  }): Promise<PersistDocumentResult> {
    const { target } = input;
    let { documento } = input;
    // Cancelamento importado antes do documento (evento 110111 pendente).
    if (documento.situacao !== 'CANCELADA') {
      const [pendente] = await this.database.db
        .select({ id: cancelamentosFiscaisPendentes.id })
        .from(cancelamentosFiscaisPendentes)
        .where(
          and(
            or(
              eq(cancelamentosFiscaisPendentes.clienteId, target.id),
              isNull(cancelamentosFiscaisPendentes.clienteId),
            ),
            eq(
              cancelamentosFiscaisPendentes.chaveAcesso,
              documento.chaveAcesso,
            ),
          ),
        )
        .limit(1);
      if (pendente) documento = { ...documento, situacao: 'CANCELADA' };
    }
    const ctePreparada = documento.cteEscrituracao
      ? await this.fiscalCteService.prepararEscrituracao({
          clienteId: target.id,
          clienteCnpjCpf: target.cnpj,
          regimeTributario:
            (target.regimeTributario as RegimeTributario | null) ?? null,
          apuraIcms: target.apuraIcms ?? false,
          situacao: documento.situacao,
          cte: documento.cteEscrituracao,
          emitenteUf: documento.emitente.uf || null,
        })
      : null;
    if (documento.tipoDocumento === 'CTE' && !ctePreparada) {
      throw new Error('Dados de escrituração do CT-e não foram extraídos.');
    }
    const escrituracao =
      documento.tipoDocumento === 'CTE'
        ? {
            tipoOperacaoEscriturada: 'ENTRADA' as const,
            itens: [],
            revisoes: [] as CfopItemRevisao[],
          }
        : documento.tipoDocumento === 'NFSE'
          ? prepararNfseEscrituracao(target, documento)
          : await this.cfopService.prepararItensEscrituracao({
              clienteId: target.id,
              clienteCnpjCpf: target.cnpj,
              emitenteCnpjCpf: documento.emitenteCnpjCpf,
              destinatarioCnpjCpf: documento.destinatarioCnpjCpf,
              emitenteUf: documento.emitente.uf || null,
              tpNfXml: documento.tpNfXml,
              documentosReferenciados: documento.documentosReferenciados,
              itens: documento.itens,
            });
    const spedMetadata = buildDocumentoFiscalSpedMetadata(documento);
    const nfsePendenteRevisao =
      documento.tipoDocumento === 'NFSE' &&
      documentoNfePrecisaRevisao(documento, escrituracao.itens);
    const revisoes = this.buildReviewIssues({
      target,
      documento,
      cfopRevisoes: escrituracao.revisoes,
      ctePreparada,
    });
    const existingRows = await this.database.db
      .select({
        id: documentosFiscais.id,
        situacao: documentosFiscais.situacao,
        xmlKey: documentosFiscais.xmlKey,
        danfeKey: documentosFiscais.danfeKey,
      })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, target.id),
          eq(documentosFiscais.chaveAcesso, documento.chaveAcesso),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    const cancelamentoSuperveniente = Boolean(
      existing &&
      documento.situacao === 'CANCELADA' &&
      existing.situacao !== 'CANCELADA',
    );
    if (
      existing &&
      existing.situacao !== 'RESUMIDA' &&
      !cancelamentoSuperveniente
    ) {
      // Reimportação idempotente: não apaga identidades, decisões ou evidências.
      // Atualizações de escrituração passam pelo reprocessamento explícito.
      return { status: 'DUPLICADO', revisoes };
    }

    const xmlKey = fiscalXmlObjectKey({
      cnpj: target.cnpj,
      dataEmissao: documento.dataEmissao,
      tipoDocumento: documento.tipoDocumento,
      chaveAcesso: documento.chaveAcesso,
    });
    const xmlBody = Buffer.from(documento.xmlContent, 'utf8');
    // Se o registro já aponta para a chave final, preserve o conteúdo anterior
    // para restaurá-lo caso a transação falhe (ex.: XML de cancelamento).
    const previousXml =
      existing?.xmlKey === xmlKey ? await this.storage.download(xmlKey) : null;
    if (previousXml) {
      await this.storage.upload(xmlKey, xmlBody, 'application/xml');
    } else {
      const created = await this.storage.uploadIfAbsent(
        xmlKey,
        xmlBody,
        'application/xml',
      );
      if (!created) {
        const current = await this.storage.download(xmlKey);
        if (!current.equals(xmlBody)) {
          throw new Error(`Chave XML já ocupada por outro conteúdo: ${xmlKey}`);
        }
      }
    }

    const values = {
      clienteId: target.id,
      chaveAcesso: documento.chaveAcesso,
      nsu: 0,
      tipoDocumento: documento.tipoDocumento,
      modelo: documento.modelo,
      serie: documento.serie,
      numeroDocumento: documento.numeroDocumento,
      emitenteCnpjCpf: documento.emitenteCnpjCpf,
      emitenteRazaoSocial: documento.emitenteRazaoSocial,
      destinatarioCnpjCpf: documento.destinatarioCnpjCpf,
      destinatarioRazaoSocial: documento.destinatarioRazaoSocial,
      dataEmissao: documento.dataEmissao,
      valorTotal: documento.valorTotal,
      ...spedMetadata,
      codigoVerificacao: documento.nfseDados?.codigoVerificacao || null,
      competenciaDeclarada: documento.nfseDados?.competencia ?? null,
      municipioIncidencia: documento.nfseDados?.municipioIncidencia ?? null,
      regimeEspecialTributacao:
        documento.nfseDados?.regimeEspecialTributacao ?? null,
      optanteSimplesNacionalXml:
        documento.nfseDados?.optanteSimplesNacional ?? null,
      nfseDados: documento.nfseDados ? { ...documento.nfseDados } : null,
      situacao: documento.situacao,
      tipoOperacaoEscriturada: escrituracao.tipoOperacaoEscriturada,
      tpNfXml: documento.tpNfXml,
      // NF-e/NFC-e: valor provisório, recalculado por
      // `reavaliarDocumentoPosReconciliacao` na mesma transação, depois de
      // gravar os itens. CT-e não é escriturável neste fluxo; NFS-e não tem
      // itens de mercadoria nem manifestação.
      ...(documento.tipoDocumento === 'NFSE'
        ? aptidaoParaUpdate(
            decidirAptidaoDocumento({
              situacao: documento.situacao,
              itensPendentes: nfsePendenteRevisao ? 1 : 0,
            }),
          )
        : {
            escriturado: false,
            escrituracaoStatus: 'NAO_ESCRITURAVEL' as const,
          }),
      xmlKey,
      danfeKey: null,
      atualizadoEm: new Date(),
    };

    // R1.6: a competência de fechamento afetada é o mês de EMISSÃO do
    // documento (a importação muda o universo elegível daquela EFD ICMS/IPI).
    // A mesma derivação (data fiscal, com fallback para o mês UTC) é usada por
    // edição de CFOP, DF-e e reprocessamento; escopos diferentes para o mesmo
    // documento quebrariam a serialização do protocolo de locks.
    const escopoFechamento = resolverEscopoFechamentoDocumento({
      clienteId: target.id,
      dataEmissaoFiscal: documento.dataEmissaoFiscal,
      dataEmissao: documento.dataEmissao,
    })!;

    try {
      let persisted: Array<{ id: string }> = [];
      await this.database.db.transaction(
        async (tx) => {
          // F01/R1.6/R1.7: serializa reimportações concorrentes do mesmo
          // documento (manual × DF-e) por cliente + chave, evitando corrida na
          // reconciliação de itens. A chave do lock DEVE ser cliente +
          // chaveAcesso (NÃO o NSU) para que os canais manual e DF-e convirjam
          // para o mesmo documento lógico. Usa o mesmo formato de chave do
          // caminho de distribuição (`fiscal-doc:${clienteId}:${chaveAcesso}`).
          await adquirirLockDocumento(tx, target.id, documento.chaveAcesso);
          // R1.6: ALÉM do lock por documento, a importação participa do lock de
          // ESCOPO DO FECHAMENTO (cliente/obrigação/competência) — o mesmo da
          // geração/fechamento EFD — para serializar contra apuração, baixa de
          // bem e a própria geração do SPED daquela competência.
          if (documento.tipoDocumento !== 'NFSE') {
            await this.closing.withEscopoLock(
              tx,
              escopoFechamento,
              async () => {
                // R1.3/R1.4: documento importado numa competência já FECHADA não
                // altera a entrega congelada; abre (ou reutiliza) uma versão de
                // revisão RASCUNHO carregando os snapshots da corrente fechada
                // adiante (tarefa 3.5). A persistência do documento prossegue; a
                // entrega fechada permanece imutável até a revisão ser aprovada.
                await this.closing.sinalizarRevisaoPosFechamento(
                  tx,
                  escopoFechamento,
                );
              },
            );
          }
          if (documento.nfseDados?.provedor === 'NACIONAL') {
            // NFS-e Nacional substituta: a nota substituída deixa de compor a
            // escrituração, em qualquer ordem de importação.
            const [substituta] = await tx
              .select({ id: documentosFiscais.id })
              .from(documentosFiscais)
              .where(
                and(
                  eq(documentosFiscais.clienteId, target.id),
                  eq(documentosFiscais.tipoDocumento, 'NFSE'),
                  sql`${documentosFiscais.nfseDados}->>'chaveSubstituida' = ${documento.chaveAcesso}`,
                ),
              )
              .limit(1);
            if (substituta) values.situacao = 'CANCELADA';
          }
          if (existing) {
            const updateCondition =
              documento.situacao === 'CANCELADA'
                ? and(
                    eq(documentosFiscais.id, existing.id),
                    ne(documentosFiscais.situacao, 'CANCELADA'),
                  )
                : and(
                    eq(documentosFiscais.id, existing.id),
                    eq(documentosFiscais.situacao, 'RESUMIDA'),
                  );
            persisted = await tx
              .update(documentosFiscais)
              .set(values)
              .where(updateCondition)
              .returning({ id: documentosFiscais.id });
          }

          if (persisted.length === 0) {
            persisted = await tx
              .insert(documentosFiscais)
              .values(values)
              .onConflictDoNothing({
                target: [
                  documentosFiscais.clienteId,
                  documentosFiscais.chaveAcesso,
                ],
              })
              .returning({ id: documentosFiscais.id });
          }

          if (persisted.length > 0) {
            const documentoFiscalId = persisted[0].id;
            const chaveSubstituida = documento.nfseDados?.chaveSubstituida;
            if (chaveSubstituida) {
              await tx
                .update(documentosFiscais)
                .set({ situacao: 'CANCELADA' })
                .where(
                  and(
                    eq(documentosFiscais.clienteId, target.id),
                    eq(documentosFiscais.tipoDocumento, 'NFSE'),
                    eq(documentosFiscais.chaveAcesso, chaveSubstituida),
                    ne(documentosFiscais.situacao, 'CANCELADA'),
                  ),
                );
            }
            // F01: reconciliação idempotente por numeroItem+codigoProduto —
            // preserva os ids dos itens e as decisões humanas (cfop manual,
            // destinação confirmada) na reimportação. Não deleta em massa,
            // portanto não aciona o cascade sobre o aprendizado de classificação
            // nem quebra o vínculo com o CIAP.
            await reconciliarItensDocumento(tx, {
              documentoFiscalId,
              clienteId: target.id,
              itens: escrituracao.itens,
            });
            // A aptidão calculada antes da reconciliação vem dos itens recém
            // resolvidos; a final depende dos itens que de fato permaneceram.
            if (
              documento.tipoDocumento === 'NFE' ||
              documento.tipoDocumento === 'NFCE'
            ) {
              // Decisões reaplicadas da empresa completam itens pendentes.
              await aplicarDecisoesFuturasNoDocumento(tx, documentoFiscalId);
              await reavaliarDocumentoPosReconciliacao(tx, documentoFiscalId);
            }
            if (ctePreparada) {
              await this.fiscalCteService.persistirEscrituracao(tx, {
                documentoFiscalId,
                clienteId: target.id,
                chaveAcesso: documento.chaveAcesso,
                preparada: ctePreparada,
              });
            }
            if (values.situacao === 'CANCELADA') {
              await tx.insert(eventosAuditoria).values({
                atorUserId: input.actorUserId,
                acao: 'DOCUMENTO_FISCAL_CANCELADO',
                entidadeTipo: 'DOCUMENTO_FISCAL',
                entidadeId: documentoFiscalId,
                dados: {
                  origem: 'UPLOAD_MANUAL',
                  usuarioRepresentadoId: input.usuarioRepresentadoId,
                  tipoDocumento: documento.tipoDocumento,
                  chaveAcesso: documento.chaveAcesso,
                  clienteId: target.id,
                  requestId: input.requestId,
                },
              });
            }
          }
        },
        // R1.6: mesma política de isolamento da geração/fechamento EFD, para
        // que a leitura das entradas e a decisão de revisão sejam estáveis
        // dentro da transação da importação.
        { isolationLevel: 'repeatable read' },
      );

      if (persisted.length === 0) {
        if (previousXml) {
          await this.storage.upload(xmlKey, previousXml, 'application/xml');
        }
        return { status: 'DUPLICADO', revisoes };
      }

      if (existing) {
        await this.deletePreviousObjects(
          [existing.xmlKey, existing.danfeKey].filter(
            (key): key is string => Boolean(key) && key !== xmlKey,
          ),
          input,
        );
      }
      return { status: 'IMPORTADO', revisoes };
    } catch (error: unknown) {
      if (previousXml) {
        await this.storage.upload(xmlKey, previousXml, 'application/xml');
      }
      throw error;
    }
  }

  private async deletePreviousObjects(
    keys: string[],
    context: {
      actorUserId: string;
      requestId: string;
      documento: ParsedDocumentoFiscal;
    },
  ) {
    for (const key of keys) {
      try {
        await this.storage.delete(key);
      } catch (error: unknown) {
        this.logger.error('fiscal_xml_import_cleanup_failed', error, {
          requestId: context.requestId,
          userId: context.actorUserId,
          entityType: 'DOCUMENTO_FISCAL',
          entityId: context.documento.chaveAcesso,
          operation: 'limpar_objeto_fiscal',
        });
      }
    }
  }

  private buildReviewIssues(input: {
    target: ImportTarget;
    documento: ParsedDocumentoFiscal;
    cfopRevisoes: CfopItemRevisao[];
    ctePreparada: CteEscrituracaoPreparada | null;
  }): FiscalXmlReviewIssue[] {
    const common = {
      cliente_id: input.target.id,
      razao_social: input.target.razaoSocial,
      numero_documento: input.documento.numeroDocumento,
      chave_acesso: input.documento.chaveAcesso,
    };
    const issues: FiscalXmlReviewIssue[] = [];
    const groupedCfops = new Map<
      CfopItemRevisao['motivo'],
      CfopItemRevisao[]
    >();

    for (const revisao of input.cfopRevisoes) {
      const current = groupedCfops.get(revisao.motivo) ?? [];
      current.push(revisao);
      groupedCfops.set(revisao.motivo, current);
    }

    for (const [codigo, revisoes] of groupedCfops) {
      const mappings = Array.from(
        new Set(
          revisoes.flatMap((item) =>
            item.cfopSugerido ? [`${item.cfopXml} → ${item.cfopSugerido}`] : [],
          ),
        ),
      ).join(', ');
      const missingCfops = Array.from(
        new Set(revisoes.map((item) => item.cfopSugerido)),
      ).join(', ');
      issues.push({
        codigo,
        mensagem:
          codigo === 'CFOP_SAIDA_PENDENTE'
            ? 'A nota corresponde a uma saída para a empresa. O CFOP de saída requer confirmação e foi aplicado um código genérico temporário.'
            : codigo === 'SENTIDO_INDETERMINADO'
              ? 'Não foi possível concluir se a nota é entrada ou saída para a empresa. O CFOP aplicado é provisório.'
              : codigo === 'CFOP_DESTINO_NAO_CADASTRADO'
                ? `A conversão de CFOP (${mappings}) não encontrou um destino ativo no catálogo. Um CFOP genérico foi aplicado temporariamente.`
                : `O CFOP ${missingCfops} não está ativo no catálogo da escrituração. Um CFOP genérico foi aplicado temporariamente.`,
        acao_recomendada:
          codigo === 'CFOP_SAIDA_PENDENTE'
            ? 'Confira a operação original e defina o CFOP de saída na revisão do item.'
            : codigo === 'SENTIDO_INDETERMINADO'
              ? 'Confira a operação original e defina o CFOP na revisão do item.'
              : 'Cadastre ou ative o CFOP sugerido em Fiscal > Regras CFOP e reprocese o período antes de gerar o SPED.',
        ...common,
        itens: revisoes.map((item) => ({
          numero_item: item.numeroItem,
          descricao: item.descricao,
          cfop_xml: item.cfopXml,
          cfop_aplicado: item.cfopAplicado,
          cfop_sugerido: item.cfopSugerido,
        })),
      });
    }

    if (input.documento.integridade.status === 'DIVERGENTE') {
      issues.push({
        codigo: 'INTEGRIDADE_XML_DIVERGENTE',
        mensagem:
          'Os totais ou a quantidade de itens calculados não conferem com os valores declarados no XML.',
        acao_recomendada:
          'Revise as divergências do documento antes de incluí-lo na escrituração e no SPED.',
        ...common,
        itens: [],
      });
    }

    if (input.ctePreparada?.escrituracaoStatus === 'PENDENTE_REVISAO') {
      const values = input.ctePreparada.values;
      issues.push({
        codigo: 'CTE_PENDENTE_REVISAO',
        mensagem:
          'O CT-e foi importado, mas sua classificação fiscal exige revisão antes de compor o SPED.',
        acao_recomendada:
          'Revise o tipo de serviço e o CFOP do CT-e e reprocese o período.',
        ...common,
        itens: values.cfopRevisaoNecessaria
          ? [
              {
                numero_item: 1,
                descricao: 'Prestação de serviço de transporte',
                cfop_xml: values.cfopXml,
                cfop_aplicado: values.cfop,
                cfop_sugerido: values.cfop,
              },
            ]
          : [],
      });
    }

    return issues;
  }

  private errorResult(
    arquivo: string,
    mensagem: string,
    documento?: ParsedDocumentoFiscal,
  ): FiscalXmlFileResult {
    return {
      arquivo,
      status: 'ERRO',
      mensagem,
      ...(documento && {
        tipo_documento: documento.tipoDocumento,
        chave_acesso: documento.chaveAcesso,
      }),
      importados: 0,
      duplicados: 0,
      erros: 1,
      clientes: [],
      revisoes: [],
    };
  }

  private publicFileName(value: string) {
    return value.replace(/[\r\n\0]/g, '').slice(0, 180) || 'arquivo.xml';
  }

  private buildResultMessage(input: {
    importados: number;
    duplicados: number;
    erros: number;
  }) {
    const parts: string[] = [];
    if (input.importados) parts.push(`${input.importados} importado(s)`);
    if (input.duplicados) parts.push(`${input.duplicados} já existente(s)`);
    if (input.erros) parts.push(`${input.erros} com falha`);
    return parts.join(', ') || 'Nenhum registro processado.';
  }
}

function normalizeTaxId(value: string) {
  return value.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}
