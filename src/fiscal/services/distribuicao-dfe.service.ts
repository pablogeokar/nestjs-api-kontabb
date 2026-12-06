import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  eq,
  and,
  count,
  sql,
  desc,
  asc,
  ilike,
  or,
  inArray,
  isNull,
  lt,
  gte,
  lte,
  ne,
  type SQL,
} from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import { StorageService } from '../../storage/storage.service';
import {
  ManifestacaoSefazRejectedError,
  NfeWizardService,
} from './nfewizard.service';
import { SefazConsultaAdiadaError } from './sefaz-consulta-control.service';
import {
  extractDfeDocZips,
  extractDfeResponseMetadata,
  parseDfeDocZip,
  parseNfeResumoDocZip,
  type ParsedDocumentoFiscal,
  type ParsedResumoNfe,
} from './dfe-document.parser';
import {
  controleNsu,
  documentosFiscais,
  documentosFiscaisItens,
  eventosFiscais,
  certificadosDigitais,
  clientes,
  spedConfiguracoes,
} from '../../database/schema';
import type { PaginationParams } from '../../common/types';
import { CfopService } from './cfop.service';
import { FiscalCteService } from './fiscal-cte.service';
import { motivosXmlDoDocumento } from './motivos-xml-documento';
import { documentoPodeSerExcluidoSql } from './exclusao-documento-fiscal.service';
import { reavaliarDocumentoPosReconciliacao } from './fiscal-aptidao-pos-reconciliacao';
import { reconciliarItensDocumento } from './fiscal-item-reconciliation';
import type { RegimeTributario } from '../../clientes/clientes.types';
import { fiscalXmlObjectKey } from '../fiscal-xml-object-key';
import {
  buildDocumentoFiscalSpedMetadata,
  documentoNfePrecisaRevisao,
} from './documento-fiscal-sped-metadata';
import {
  aptidaoParaUpdate,
  decidirAptidaoDocumento,
} from './politica-aptidao-documento';
import { FiscalClosingService } from './fiscal-closing.service';
import {
  adquirirLockDocumento,
  resolverEscopoFechamentoDocumento,
  travarFechamentoEscopo,
} from './fiscal-lock-protocol';
import { normalizeFiscalTaxId } from './fiscal-identifier';
import { devolucaoCompraDocumentoSql } from './documento-fiscal-operacao';

export interface FiscalSyncResult {
  status:
    | 'OK'
    | 'ADIADO'
    | 'EM_ANDAMENTO'
    | 'SCHEMA_ERROR'
    | 'CONSUMO_INDEVIDO'
    | 'ERRO';
  message?: string;
  cStat?: number;
  ultimoNsu?: number;
  maxNsu?: number;
  documentosRecebidos?: number;
  documentosProcessados: number;
  documentosIgnorados?: number;
  documentosComFalha?: number;
}

export function isFiscalSyncFailure(result: FiscalSyncResult) {
  return result.status === 'ERRO' || result.status === 'SCHEMA_ERROR';
}

export const FISCAL_SYNC_LOCK_TTL_MS = 15 * 60 * 1000;
const MAX_LOTES_POR_SINCRONIZACAO = 20;
const INTERVALO_SEFAZ_MS = 60 * 60 * 1000;
const MAX_RECUPERACOES_POR_CICLO = 5;

function isEventoNfe(schema: string) {
  const fileName = schema.trim().split(/[\\/]/).pop() ?? '';
  return /^(?:procEventoNFe|resEvento)_v[\d.]+\.xsd$/i.test(fileName);
}

/** Acesso ao XML pela SEFAZ não equivale a entrada ou saída fiscal da NF-e. */
export function nfePertenceAoCliente(
  cnpjCpfCliente: string,
  documento: Pick<
    ParsedDocumentoFiscal,
    'emitenteCnpjCpf' | 'destinatarioCnpjCpf'
  >,
): boolean {
  const cliente = normalizeFiscalTaxId(cnpjCpfCliente);
  return Boolean(
    cliente &&
    (cliente === normalizeFiscalTaxId(documento.emitenteCnpjCpf) ||
      cliente === normalizeFiscalTaxId(documento.destinatarioCnpjCpf)),
  );
}

export function isFiscalSyncLockActive(
  input: { sincronizacaoId: string | null; iniciadaEm: Date | null },
  now = Date.now(),
) {
  return Boolean(
    input.sincronizacaoId &&
    input.iniciadaEm &&
    input.iniciadaEm.getTime() > now - FISCAL_SYNC_LOCK_TTL_MS,
  );
}

@Injectable()
export class DistribuicaoDfeService {
  private readonly logger = new Logger(DistribuicaoDfeService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
    private readonly nfeWizard: NfeWizardService,
    private readonly cfopService: CfopService,
    private readonly fiscalCteService: FiscalCteService,
    private readonly closing: FiscalClosingService,
  ) {}

  /**
   * Executa a sincronização de documentos fiscais para um cliente.
   * Respeita o controle de NSU e frequência de consultas.
   */
  async sincronizarCliente(
    clienteId: string,
    tipoDocumento: 'NFE' | 'CTE' = 'NFE',
  ): Promise<FiscalSyncResult> {
    // 1. Buscar dados do cliente e certificado
    const clienteData = await this.database.db
      .select({
        id: clientes.id,
        cnpj: clientes.cnpj,
        uf: clientes.uf,
        regimeTributario: clientes.regimeTributario,
        apuraIcms: clientes.apuraIcms,
      })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);

    if (!clienteData[0]) {
      throw new Error(`Cliente ${clienteId} não encontrado.`);
    }

    const { cnpj, uf, regimeTributario, apuraIcms } = clienteData[0];

    // 2. Buscar ou criar controle de NSU
    let nsuControl = await this.database.db
      .select()
      .from(controleNsu)
      .where(
        and(
          eq(controleNsu.clienteId, clienteId),
          eq(controleNsu.tipoDocumento, tipoDocumento),
        ),
      )
      .limit(1);

    if (!nsuControl[0]) {
      await this.database.db
        .insert(controleNsu)
        .values({
          clienteId,
          cnpj,
          tipoDocumento,
          ultimoNsu: 0,
          maxNsu: 0,
        })
        .onConflictDoNothing();
      nsuControl = await this.database.db
        .select()
        .from(controleNsu)
        .where(
          and(
            eq(controleNsu.clienteId, clienteId),
            eq(controleNsu.tipoDocumento, tipoDocumento),
          ),
        )
        .limit(1);
    }

    const control = nsuControl[0];

    // 3. Verificar se podemos consultar (respeitar frequência)
    if (control.proximaConsultaEm && control.proximaConsultaEm > new Date()) {
      this.logger.log(
        `Consulta para ${cnpj}/${tipoDocumento} adiada até ${control.proximaConsultaEm.toISOString()}`,
      );
      return {
        status: 'ADIADO',
        message: `Próxima consulta permitida em ${control.proximaConsultaEm.toISOString()}`,
        documentosProcessados: 0,
      };
    }

    const sincronizacaoId = await this.tentarIniciarSincronizacao(control.id);
    if (!sincronizacaoId) {
      return {
        status: 'EM_ANDAMENTO',
        message:
          'Já existe uma sincronização em andamento para este tipo de documento.',
        documentosProcessados: 0,
      };
    }

    try {
      let cursor = control.ultimoNsu;
      let maxNsuConhecido = control.maxNsu;
      let documentosProcessados = 0;
      let documentosIgnorados = 0;
      let documentosComFalha = 0;
      let documentosRecebidos = 0;
      let ultimoStatus = 0;

      if (tipoDocumento === 'NFE') {
        await this.manifestarResumosPendentes(clienteId, cnpj, uf || 'SP');
      }

      for (let lote = 0; lote < MAX_LOTES_POR_SINCRONIZACAO; lote += 1) {
        // 4. Consultar SEFAZ
        let resposta: unknown;
        try {
          if (tipoDocumento === 'NFE') {
            resposta = await this.nfeWizard.consultarDistribuicaoDFe({
              clienteId,
              cnpj,
              uf: uf || 'SP',
              ultimoNsu: cursor,
            });
          } else {
            resposta = await this.nfeWizard.consultarDistribuicaoCTe({
              clienteId,
              cnpj,
              uf: uf || 'SP',
              ultimoNsu: cursor,
            });
          }
        } catch (error: unknown) {
          if (error instanceof SefazConsultaAdiadaError) {
            await this.atualizarControleNsu(control.id, {
              statusSefaz: error.motivo === 'CONSUMO_INDEVIDO' ? 656 : 999,
              motivoSefaz: error.message,
              proximaConsultaEm: error.retryAt,
            });
            return {
              status: 'ADIADO',
              message: error.message,
              documentosProcessados,
            };
          }
          const errorMessage = this.getRootCauseMessage(error);
          this.logger.error(
            `Erro na consulta SEFAZ para ${cnpj}: ${errorMessage}`,
          );

          // Se for erro de validação de schema XSD, apenas pular (não bloquear)
          const isSchemaError =
            errorMessage.includes('Validação do XML') ||
            errorMessage.includes('No matching global declaration') ||
            errorMessage.includes('SchemaValidat');

          if (isSchemaError) {
            this.logger.warn(
              `Validação de schema falhou para ${cnpj}/${tipoDocumento} — pulando. ` +
                `Isso geralmente indica XSD desatualizado na lib.`,
            );
            await this.atualizarControleNsu(control.id, {
              statusSefaz: 998,
              motivoSefaz: `Schema validation error: ${errorMessage.substring(0, 200)}`,
              proximaConsultaEm: new Date(Date.now() + 60 * 60 * 1000),
            });
            return {
              status: 'SCHEMA_ERROR',
              message: `Erro de validação de schema XSD para ${tipoDocumento}. Consulta será retentada posteriormente.`,
              documentosProcessados: 0,
            };
          }

          // Consumo Indevido (cStat 656) — SEFAZ pede para aguardar 1 hora
          const isConsumoIndevido =
            errorMessage.includes('Consumo Indevido') ||
            errorMessage.includes('656');

          if (isConsumoIndevido) {
            this.logger.warn(
              `Consumo Indevido para ${cnpj}/${tipoDocumento} — aguardando 1 hora.`,
            );
            await this.atualizarControleNsu(control.id, {
              statusSefaz: 656,
              motivoSefaz: 'Consumo Indevido - aguardar 1 hora',
              proximaConsultaEm: new Date(Date.now() + 60 * 60 * 1000),
            });
            return {
              status: 'CONSUMO_INDEVIDO',
              message:
                'SEFAZ rejeitou por Consumo Indevido. Próxima tentativa em 1 hora.',
              documentosProcessados: 0,
            };
          }

          // Agendar próxima consulta para daqui 30 minutos em caso de erro
          await this.atualizarControleNsu(control.id, {
            statusSefaz: 999,
            motivoSefaz: errorMessage,
            proximaConsultaEm: new Date(Date.now() + 30 * 60 * 1000),
          });
          throw error;
        }

        // 5. Processar resposta da SEFAZ
        const metadata = extractDfeResponseMetadata(resposta);
        const { cStat, ultimoNsu: ultNSU, maxNsu: maxNSU } = metadata;

        this.logger.log(
          `SEFAZ response for ${cnpj}/${tipoDocumento}: cStat=${cStat}, ultNSU=${ultNSU}, maxNSU=${maxNSU}`,
        );
        ultimoStatus = cStat;
        maxNsuConhecido = Math.max(maxNsuConhecido, maxNSU);

        if (cStat === 656 || cStat === 137) {
          await this.atualizarControleNsu(control.id, {
            statusSefaz: cStat,
            motivoSefaz: metadata.motivo,
            maxNsu: maxNsuConhecido,
            proximaConsultaEm: new Date(Date.now() + INTERVALO_SEFAZ_MS),
          });
          // cStat 137 só bloqueia nova consulta por NSU. Resumos já
          // manifestados continuam elegíveis à consulta por chave.
          if (cStat === 137 && tipoDocumento === 'NFE') {
            documentosProcessados += await this.recuperarResumosManifestados(
              clienteId,
              cnpj,
              uf || 'SP',
              {
                regimeTributario: regimeTributario as RegimeTributario | null,
                apuraIcms,
              },
            );
          }
          return {
            status: cStat === 656 ? 'CONSUMO_INDEVIDO' : 'OK',
            cStat,
            ultimoNsu: cursor,
            maxNsu: maxNsuConhecido,
            documentosRecebidos,
            documentosProcessados,
            documentosIgnorados,
            documentosComFalha,
          };
        }

        // Um lote sem documentos ou sem NSU válido não pode mover o cursor:
        // isso esconderia documentos que a biblioteca não conseguiu converter.
        if (cStat !== 138 || ultNSU <= cursor || maxNSU < ultNSU) {
          await this.atualizarControleNsu(control.id, {
            statusSefaz: 999,
            motivoSefaz: `Retorno inconsistente da distribuição: cStat=${cStat}, ultNSU=${ultNSU}, maxNSU=${maxNSU}`,
            proximaConsultaEm: new Date(Date.now() + 30 * 60 * 1000),
          });
          return {
            status: 'ERRO',
            message:
              'Retorno inconsistente da SEFAZ. O último NSU seguro foi preservado.',
            cStat,
            ultimoNsu: cursor,
            maxNsu: maxNsuConhecido,
            documentosRecebidos,
            documentosProcessados,
            documentosIgnorados,
            documentosComFalha: documentosComFalha + 1,
          };
        }

        // 6. Processar documentos retornados
        const docZips = extractDfeDocZips(resposta);
        documentosRecebidos += docZips.length;
        let ultimoNsuSeguro = cursor;

        for (const docZip of [...docZips].sort((a, b) => a.nsu - b.nsu)) {
          try {
            if (docZip.nsu <= cursor || docZip.nsu > ultNSU) {
              throw new Error(`NSU fora do lote: ${docZip.nsu}`);
            }
            const parsed = parseDfeDocZip(docZip, tipoDocumento);
            if (!parsed) {
              const resumo =
                tipoDocumento === 'NFE' ? parseNfeResumoDocZip(docZip) : null;
              if (resumo) {
                if (await this.salvarResumoNfe(clienteId, cnpj, resumo)) {
                  documentosProcessados += 1;
                }
                ultimoNsuSeguro = Math.max(ultimoNsuSeguro, docZip.nsu);
                continue;
              }
              if (tipoDocumento === 'CTE' || isEventoNfe(docZip.schema)) {
                documentosIgnorados++;
                ultimoNsuSeguro = Math.max(ultimoNsuSeguro, docZip.nsu);
                continue;
              }
              throw new Error(
                `docZip não interpretado: NSU=${docZip.nsu}, schema=${docZip.schema || 'desconhecido'}`,
              );
            }

            if (
              tipoDocumento === 'NFE' &&
              !nfePertenceAoCliente(cnpj, parsed)
            ) {
              documentosIgnorados += 1;
              ultimoNsuSeguro = Math.max(ultimoNsuSeguro, docZip.nsu);
              continue;
            }

            if (
              await this.salvarDocumento(clienteId, cnpj, parsed, {
                regimeTributario: regimeTributario as RegimeTributario | null,
                apuraIcms,
              })
            ) {
              documentosProcessados += 1;
            }
            ultimoNsuSeguro = Math.max(ultimoNsuSeguro, docZip.nsu);
          } catch (error: unknown) {
            documentosComFalha += 1;
            this.logger.error(
              `Falha ao persistir docZip NSU ${docZip.nsu}: ${this.getRootCauseMessage(error)}`,
            );
            break;
          }
        }

        // O cursor só pode alcançar ultNSU se todos os docZip do lote foram
        // interpretados. Se a biblioteca omitir um deles, o lote será refeito.
        const houveFalha = documentosComFalha > 0 || ultimoNsuSeguro !== ultNSU;
        if (ultimoNsuSeguro !== ultNSU && documentosComFalha === 0) {
          documentosComFalha += 1;
          this.logger.error(
            `Lote incompleto para ${cnpj}/${tipoDocumento}: último docZip=${ultimoNsuSeguro}, ultNSU=${ultNSU}`,
          );
        }
        cursor = ultimoNsuSeguro;
        await this.atualizarControleNsu(control.id, {
          ultimoNsu: cursor,
          maxNsu: maxNsuConhecido,
          statusSefaz: houveFalha ? 999 : cStat,
          motivoSefaz: houveFalha
            ? 'Lote incompleto ou documento fiscal não interpretado. Consulta será retomada do último NSU seguro.'
            : metadata.motivo,
          proximaConsultaEm:
            houveFalha || cursor < maxNsuConhecido
              ? null
              : new Date(Date.now() + INTERVALO_SEFAZ_MS),
        });
        if (houveFalha) {
          return {
            status: 'ERRO',
            message:
              'Lote fiscal incompleto. A próxima consulta retomará do último NSU seguro.',
            cStat,
            ultimoNsu: cursor,
            maxNsu: maxNsuConhecido,
            documentosRecebidos,
            documentosProcessados,
            documentosIgnorados,
            documentosComFalha,
          };
        }
        if (cursor >= maxNsuConhecido) break;
      }

      // Resumos manifestados ainda podem demorar a receber um novo NSU com
      // procNFe. A consulta pontual por chave independe do cursor de NSU.
      if (tipoDocumento === 'NFE') {
        await this.manifestarResumosPendentes(clienteId, cnpj, uf || 'SP');
        documentosProcessados += await this.recuperarResumosManifestados(
          clienteId,
          cnpj,
          uf || 'SP',
          {
            regimeTributario: regimeTributario as RegimeTributario | null,
            apuraIcms,
          },
        );
      }

      return {
        status: 'OK',
        cStat: ultimoStatus,
        ultimoNsu: cursor,
        maxNsu: maxNsuConhecido,
        documentosRecebidos,
        documentosProcessados,
        documentosIgnorados,
        documentosComFalha,
      };
    } finally {
      try {
        await this.finalizarSincronizacao(control.id, sincronizacaoId);
      } catch (error: unknown) {
        this.logger.error(
          `Falha ao liberar controle de sincronização ${control.id}: ${this.getRootCauseMessage(error)}`,
        );
      }
    }
  }

  /**
   * Sincroniza todos os clientes com certificados ativos.
   */
  async sincronizarTodos() {
    const clientesAtivos = await this.database.db
      .selectDistinct({
        clienteId: certificadosDigitais.clienteId,
      })
      .from(certificadosDigitais)
      .where(
        inArray(certificadosDigitais.status, ['ATIVO', 'PRESTES_A_EXPIRAR']),
      );

    const resultados: Array<{
      clienteId: string;
      nfe: FiscalSyncResult;
      cte: FiscalSyncResult;
    }> = [];

    for (const { clienteId } of clientesAtivos) {
      try {
        const nfe = await this.sincronizarCliente(clienteId, 'NFE');
        let cte: FiscalSyncResult;
        try {
          cte = await this.sincronizarCliente(clienteId, 'CTE');
        } catch {
          cte = {
            status: 'ERRO',
            message: 'Não foi possível concluir a consulta de CT-e à SEFAZ.',
            documentosProcessados: 0,
          };
        }
        resultados.push({ clienteId, nfe, cte });
      } catch (error: unknown) {
        this.logger.error(
          `Erro ao sincronizar cliente ${clienteId}: ${this.getRootCauseMessage(error)}`,
        );
        resultados.push({
          clienteId,
          nfe: {
            status: 'ERRO',
            message: 'Não foi possível concluir a consulta de NF-e à SEFAZ.',
            documentosProcessados: 0,
          },
          cte: {
            status: 'ERRO',
            message: 'Não foi possível concluir a consulta de CT-e à SEFAZ.',
            documentosProcessados: 0,
          },
        });
      }
    }

    return resultados;
  }

  /**
   * Lista as empresas do módulo fiscal para o seletor do painel
   * administrativo. Não conta documentos: a contagem por cliente varre
   * `documentos_fiscais` inteira e a tela não a utiliza.
   */
  async listClientesComDocumentosFiscais() {
    const rows = await this.database.db
      .select({
        id: clientes.id,
        razaoSocial: clientes.razaoSocial,
        cnpj: clientes.cnpj,
        inscricaoEstadual: clientes.inscricaoEstadual,
        inscricaoMunicipal: clientes.inscricaoMunicipal,
        municipio: clientes.municipio,
        uf: clientes.uf,
        regimeTributario: clientes.regimeTributario,
        apuraIcms: clientes.apuraIcms,
        optanteSimplesNacional: clientes.optanteSimplesNacional,
        logoKey: clientes.logoKey,
        obrigadoEfdIcmsIpi: sql<boolean>`coalesce(${spedConfiguracoes.obrigadoEfdIcmsIpi}, false)`,
      })
      .from(clientes)
      .leftJoin(spedConfiguracoes, eq(spedConfiguracoes.clienteId, clientes.id))
      .orderBy(asc(clientes.razaoSocial));

    return Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        razao_social: row.razaoSocial,
        cnpj: row.cnpj,
        inscricao_estadual: row.inscricaoEstadual,
        inscricao_municipal: row.inscricaoMunicipal,
        municipio: row.municipio,
        uf: row.uf,
        regime_tributario: row.regimeTributario,
        apura_icms: row.apuraIcms,
        optante_simples_nacional: row.optanteSimplesNacional,
        obrigado_efd_icms_ipi: row.obrigadoEfdIcmsIpi,
        logo_url: row.logoKey
          ? await this.storage.getSignedUrl(row.logoKey).catch(() => null)
          : null,
      })),
    );
  }

  /**
   * Lista documentos fiscais com filtros e paginação.
   */
  async listDocumentosFiscais(input: {
    clienteId?: string;
    tipoDocumento?: string;
    excluirTipoDocumento?: string;
    situacao?: string;
    tipoOperacao?: string;
    manifestacaoStatus?: string;
    dataInicio?: Date;
    dataFim?: Date;
    search?: string;
    revisaoNecessaria?: boolean;
    pagination: PaginationParams;
  }) {
    const conditions: SQL[] = [];
    // Condições que definem o segmento (operação/tipo) ficam fora do filtro
    // comum para que as contagens por segmento respeitem os demais filtros.
    const segmentConditions: SQL[] = [];
    if (input.clienteId) {
      conditions.push(eq(documentosFiscais.clienteId, input.clienteId));
    }
    if (input.tipoDocumento) {
      segmentConditions.push(
        eq(documentosFiscais.tipoDocumento, input.tipoDocumento),
      );
    }
    if (input.excluirTipoDocumento) {
      segmentConditions.push(
        ne(documentosFiscais.tipoDocumento, input.excluirTipoDocumento),
      );
    }
    if (input.situacao) {
      conditions.push(eq(documentosFiscais.situacao, input.situacao));
    }
    if (input.tipoOperacao) {
      segmentConditions.push(
        eq(documentosFiscais.tipoOperacaoEscriturada, input.tipoOperacao),
      );
    }
    if (input.manifestacaoStatus) {
      conditions.push(
        eq(documentosFiscais.manifestacaoStatus, input.manifestacaoStatus),
      );
    }
    if (input.dataInicio) {
      conditions.push(gte(documentosFiscais.dataEmissao, input.dataInicio));
    }
    if (input.dataFim) {
      conditions.push(lte(documentosFiscais.dataEmissao, input.dataFim));
    }
    if (input.search) {
      const searchTerm = `%${input.search}%`;
      const searchCondition = or(
        ilike(documentosFiscais.chaveAcesso, searchTerm),
        ilike(documentosFiscais.emitenteRazaoSocial, searchTerm),
        ilike(documentosFiscais.emitenteCnpjCpf, searchTerm),
        ilike(documentosFiscais.destinatarioRazaoSocial, searchTerm),
        ilike(documentosFiscais.numeroDocumento, searchTerm),
      );
      if (searchCondition) conditions.push(searchCondition);
    }
    if (input.revisaoNecessaria !== undefined) {
      const possuiRevisao = sql<boolean>`(
        EXISTS (
          SELECT 1 FROM documentos_fiscais_itens itens_revisao
          WHERE itens_revisao.documento_fiscal_id = ${documentosFiscais.id}
            AND itens_revisao.cfop_revisao_necessaria = true
        ) OR EXISTS (
          SELECT 1 FROM documentos_fiscais_cte_escrituracao cte_revisao
          WHERE cte_revisao.documento_fiscal_id = ${documentosFiscais.id}
            AND cte_revisao.cfop_revisao_necessaria = true
        )
      )`;
      conditions.push(
        input.revisaoNecessaria ? possuiRevisao : sql`NOT ${possuiRevisao}`,
      );
    }

    const where = and(...conditions, ...segmentConditions);
    const commonWhere = conditions.length > 0 ? and(...conditions) : undefined;
    // Respeita um tipo de documento escolhido (ex.: CT-e), exceto NFS-e, que
    // pertence ao próprio segmento "Serviços Prestados".
    const tipoEscolhido =
      input.tipoDocumento && input.tipoDocumento !== 'NFSE'
        ? sql`${documentosFiscais.tipoDocumento} = ${input.tipoDocumento}`
        : sql`true`;
    const [summaryResult, segmentResult, rows] = await Promise.all([
      this.database.db
        .select({
          count: sql<number>`count(*)`,
          valorTotal: sql<string>`coalesce(sum(${documentosFiscais.valorTotal}), 0)::text`,
          valorTotalAutorizado: sql<string>`coalesce(sum(${documentosFiscais.valorTotal}) filter (where ${documentosFiscais.situacao} = 'AUTORIZADA'), 0)::text`,
        })
        .from(documentosFiscais)
        .where(where),
      this.database.db
        .select({
          entrada: sql<number>`count(*) filter (where ${documentosFiscais.tipoOperacaoEscriturada} = 'ENTRADA' and ${tipoEscolhido})`,
          saida: sql<number>`count(*) filter (where ${documentosFiscais.tipoOperacaoEscriturada} = 'SAIDA' and ${documentosFiscais.tipoDocumento} <> 'NFSE' and ${tipoEscolhido})`,
          servicos: sql<number>`count(*) filter (where ${documentosFiscais.tipoOperacaoEscriturada} = 'SAIDA' and ${documentosFiscais.tipoDocumento} = 'NFSE')`,
        })
        .from(documentosFiscais)
        .where(commonWhere),
      this.database.db
        .select({
          id: documentosFiscais.id,
          clienteId: documentosFiscais.clienteId,
          chaveAcesso: documentosFiscais.chaveAcesso,
          nsu: documentosFiscais.nsu,
          tipoDocumento: documentosFiscais.tipoDocumento,
          modelo: documentosFiscais.modelo,
          serie: documentosFiscais.serie,
          numeroDocumento: documentosFiscais.numeroDocumento,
          emitenteCnpjCpf: documentosFiscais.emitenteCnpjCpf,
          emitenteRazaoSocial: documentosFiscais.emitenteRazaoSocial,
          emitenteUf: sql<
            string | null
          >`NULLIF(UPPER(BTRIM(${sql.raw('"documentos_fiscais"."emitente_dados"')} ->> 'uf')), '')`,
          ufOrigem: sql<string | null>`COALESCE(
            (
              SELECT CASE LEFT(cte_origem.codigo_municipio_origem, 2) WHEN '11' THEN 'RO' WHEN '12' THEN 'AC' WHEN '13' THEN 'AM' WHEN '14' THEN 'RR' WHEN '15' THEN 'PA' WHEN '16' THEN 'AP' WHEN '17' THEN 'TO' WHEN '21' THEN 'MA' WHEN '22' THEN 'PI' WHEN '23' THEN 'CE' WHEN '24' THEN 'RN' WHEN '25' THEN 'PB' WHEN '26' THEN 'PE' WHEN '27' THEN 'AL' WHEN '28' THEN 'SE' WHEN '29' THEN 'BA' WHEN '31' THEN 'MG' WHEN '32' THEN 'ES' WHEN '33' THEN 'RJ' WHEN '35' THEN 'SP' WHEN '41' THEN 'PR' WHEN '42' THEN 'SC' WHEN '43' THEN 'RS' WHEN '50' THEN 'MS' WHEN '51' THEN 'MT' WHEN '52' THEN 'GO' WHEN '53' THEN 'DF' END
              FROM documentos_fiscais_cte_escrituracao cte_origem
              WHERE cte_origem.documento_fiscal_id = ${sql.raw('"documentos_fiscais"."id"')}
            ),
            NULLIF(UPPER(BTRIM(${sql.raw('"documentos_fiscais"."emitente_dados"')} ->> 'uf')), '')
          )`,
          cfopsEscriturados: sql<string[]>`CASE
            WHEN ${sql.raw('"documentos_fiscais"."modelo"')} = '57' THEN COALESCE((
              SELECT array_agg(DISTINCT cte_cfop.cfop ORDER BY cte_cfop.cfop)
              FROM documentos_fiscais_cte_escrituracao cte_cfop
              WHERE cte_cfop.documento_fiscal_id = ${sql.raw('"documentos_fiscais"."id"')}
            ), ARRAY[]::varchar[])
            ELSE COALESCE((
              SELECT array_agg(DISTINCT item_cfop.cfop ORDER BY item_cfop.cfop)
              FROM documentos_fiscais_itens item_cfop
              WHERE item_cfop.documento_fiscal_id = ${sql.raw('"documentos_fiscais"."id"')}
            ), ARRAY[]::varchar[])
          END`,
          cfopRevisaoPendente: sql<boolean>`CASE
            WHEN ${sql.raw('"documentos_fiscais"."modelo"')} = '57' THEN COALESCE((
              SELECT bool_or(cte_revisao.cfop_revisao_necessaria)
              FROM documentos_fiscais_cte_escrituracao cte_revisao
              WHERE cte_revisao.documento_fiscal_id = ${sql.raw('"documentos_fiscais"."id"')}
            ), false)
            ELSE COALESCE((
              SELECT bool_or(item_revisao.cfop_revisao_necessaria)
              FROM documentos_fiscais_itens item_revisao
              WHERE item_revisao.documento_fiscal_id = ${sql.raw('"documentos_fiscais"."id"')}
            ), false)
          END`,
          devolucaoCompra: devolucaoCompraDocumentoSql(),
          destinatarioCnpjCpf: documentosFiscais.destinatarioCnpjCpf,
          destinatarioRazaoSocial: documentosFiscais.destinatarioRazaoSocial,
          codigoVerificacao: documentosFiscais.codigoVerificacao,
          competenciaDeclarada: documentosFiscais.competenciaDeclarada,
          municipioIncidencia: documentosFiscais.municipioIncidencia,
          regimeEspecialTributacao: documentosFiscais.regimeEspecialTributacao,
          optanteSimplesNacionalXml:
            documentosFiscais.optanteSimplesNacionalXml,
          nfseDados: documentosFiscais.nfseDados,
          dataEmissao: documentosFiscais.dataEmissao,
          valorTotal: documentosFiscais.valorTotal,
          situacao: documentosFiscais.situacao,
          manifestacaoStatus: documentosFiscais.manifestacaoStatus,
          tipoOperacaoEscriturada: documentosFiscais.tipoOperacaoEscriturada,
          tpNfXml: documentosFiscais.tpNfXml,
          escriturado: documentosFiscais.escriturado,
          escrituracaoStatus: documentosFiscais.escrituracaoStatus,
          integridadeStatus: documentosFiscais.integridadeStatus,
          // Só as divergências: as verificações completas podem ser grandes.
          integridadeDetalhes: sql<Record<
            string,
            unknown
          > | null>`jsonb_build_object('divergencias', ${documentosFiscais.integridadeDetalhes} -> 'divergencias')`,
          xmlLeituraStatus: documentosFiscais.xmlLeituraStatus,
          xmlLeituraEm: documentosFiscais.xmlLeituraEm,
          exclusaoPermitida: documentoPodeSerExcluidoSql(),
          criadoEm: documentosFiscais.criadoEm,
        })
        .from(documentosFiscais)
        .where(where)
        .orderBy(desc(documentosFiscais.dataEmissao))
        .limit(input.pagination.limit)
        .offset(input.pagination.offset),
    ]);

    const data = rows.map((row) => ({
      id: row.id,
      cliente_id: row.clienteId,
      chave_acesso: row.chaveAcesso,
      nsu: row.nsu,
      tipo_documento: row.tipoDocumento,
      modelo: row.modelo,
      serie: row.serie,
      numero_documento: row.numeroDocumento,
      emitente_cnpj_cpf: row.emitenteCnpjCpf,
      emitente_razao_social: row.emitenteRazaoSocial,
      emitente_uf: row.emitenteUf,
      uf_origem: row.ufOrigem,
      cfops_escriturados: row.cfopsEscriturados,
      cfop_revisao_pendente: row.cfopRevisaoPendente,
      devolucao_compra: row.devolucaoCompra,
      destinatario_cnpj_cpf: row.destinatarioCnpjCpf,
      destinatario_razao_social: row.destinatarioRazaoSocial,
      codigo_verificacao: row.codigoVerificacao,
      competencia_declarada: row.competenciaDeclarada,
      municipio_incidencia: row.municipioIncidencia,
      regime_especial_tributacao: row.regimeEspecialTributacao,
      optante_simples_nacional_xml: row.optanteSimplesNacionalXml,
      nfse_dados: row.nfseDados,
      data_emissao: row.dataEmissao.toISOString(),
      valor_total: row.valorTotal,
      situacao: row.situacao,
      manifestacao_status: row.manifestacaoStatus,
      tipo_operacao_escriturada: row.tipoOperacaoEscriturada,
      tp_nf_xml: row.tpNfXml,
      escriturado: row.escriturado,
      escrituracao_status: row.escrituracaoStatus,
      integridade_status: row.integridadeStatus,
      // Política de exclusão individual (só a equipe pode executar).
      exclusao_permitida: Boolean(row.exclusaoPermitida),
      xml: {
        leitura_status: row.xmlLeituraStatus,
        ultima_tentativa_em: row.xmlLeituraEm?.toISOString() ?? null,
        motivos: motivosXmlDoDocumento({
          modelo: row.modelo,
          integridadeStatus: row.integridadeStatus,
          integridadeDetalhes: row.integridadeDetalhes,
          xmlLeituraStatus: row.xmlLeituraStatus,
        }),
      },
      criado_em: row.criadoEm.toISOString(),
    }));

    const total = Number(summaryResult[0]?.count ?? 0);
    return {
      total,
      resumo: {
        quantidade_documentos: total,
        valor_total: summaryResult[0]?.valorTotal ?? '0.00',
        valor_total_autorizado:
          summaryResult[0]?.valorTotalAutorizado ?? '0.00',
        por_segmento: {
          ENTRADA: Number(segmentResult[0]?.entrada ?? 0),
          SAIDA: Number(segmentResult[0]?.saida ?? 0),
          SERVICOS_PRESTADOS: Number(segmentResult[0]?.servicos ?? 0),
        },
      },
      data,
    };
  }

  /**
   * Retorna URL assinada para download do XML de um documento fiscal.
   */
  async getXmlDownloadUrl(documentoId: string, clienteId?: string) {
    const conditions: SQL[] = [eq(documentosFiscais.id, documentoId)];
    if (clienteId) {
      conditions.push(eq(documentosFiscais.clienteId, clienteId));
    }

    const doc = await this.database.db
      .select({
        xmlKey: documentosFiscais.xmlKey,
        situacao: documentosFiscais.situacao,
      })
      .from(documentosFiscais)
      .where(and(...conditions))
      .limit(1);

    if (!doc[0] || doc[0].situacao === 'RESUMIDA') return null;
    return this.storage.getSignedUrl(doc[0].xmlKey, 600);
  }

  /**
   * Retorna somente os campos necessários para validar uma manifestação.
   * O filtro por cliente evita que um usuário manifeste documento de outra empresa.
   */
  async getDocumentoParaManifestacao(documentoId: string, clienteId: string) {
    const rows = await this.database.db
      .select({
        id: documentosFiscais.id,
        chaveAcesso: documentosFiscais.chaveAcesso,
        tipoDocumento: documentosFiscais.tipoDocumento,
        modelo: documentosFiscais.modelo,
        manifestacaoStatus: documentosFiscais.manifestacaoStatus,
      })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.id, documentoId),
          eq(documentosFiscais.clienteId, clienteId),
        ),
      )
      .limit(1);

    return rows[0] ?? null;
  }

  /** Retorna o estado operacional das consultas à SEFAZ sem expor credenciais. */
  async getStatusSincronizacao(clienteId?: string) {
    const conditions = clienteId ? [eq(controleNsu.clienteId, clienteId)] : [];
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await this.database.db
      .select({
        clienteId: controleNsu.clienteId,
        razaoSocial: clientes.razaoSocial,
        tipoDocumento: controleNsu.tipoDocumento,
        ultimoNsu: controleNsu.ultimoNsu,
        maxNsu: controleNsu.maxNsu,
        statusSefaz: controleNsu.statusSefaz,
        motivoSefaz: controleNsu.motivoSefaz,
        ultimaConsultaEm: controleNsu.ultimaConsultaEm,
        proximaConsultaEm: controleNsu.proximaConsultaEm,
        sincronizacaoId: controleNsu.sincronizacaoId,
        sincronizacaoIniciadaEm: controleNsu.sincronizacaoIniciadaEm,
      })
      .from(controleNsu)
      .innerJoin(clientes, eq(clientes.id, controleNsu.clienteId))
      .where(where)
      .orderBy(desc(controleNsu.ultimaConsultaEm));

    const resumos = await this.database.db
      .select({
        clienteId: documentosFiscais.clienteId,
        semManifestacao: sql<number>`count(*) filter (where ${documentosFiscais.manifestacaoStatus} = 'SEM_MANIFESTACAO')`,
        aguardandoXml: sql<number>`count(*) filter (where ${documentosFiscais.manifestacaoStatus} in ('CIENCIA', 'CONFIRMADA'))`,
        proximaTentativa:
          sql<Date | null>`min(${documentosFiscais.proximaTentativaXmlEm})`.mapWith(
            documentosFiscais.proximaTentativaXmlEm,
          ),
        proximaCiencia:
          sql<Date | null>`min(${documentosFiscais.proximaTentativaCienciaEm})`.mapWith(
            documentosFiscais.proximaTentativaCienciaEm,
          ),
      })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.situacao, 'RESUMIDA'),
          ...(clienteId ? [eq(documentosFiscais.clienteId, clienteId)] : []),
        ),
      )
      .groupBy(documentosFiscais.clienteId);
    const resumosPorCliente = new Map(
      resumos.map((row) => [row.clienteId, row]),
    );

    return rows.map((row) => {
      const pendencias = resumosPorCliente.get(row.clienteId);
      const sincronizacaoEmAndamento = isFiscalSyncLockActive({
        sincronizacaoId: row.sincronizacaoId,
        iniciadaEm: row.sincronizacaoIniciadaEm,
      });
      return {
        cliente_id: row.clienteId,
        razao_social: row.razaoSocial,
        tipo_documento: row.tipoDocumento,
        ultimo_nsu: row.ultimoNsu,
        max_nsu: row.maxNsu,
        status_sefaz: row.statusSefaz,
        motivo_sefaz: this.getMotivoSefazPublico(
          row.statusSefaz,
          row.motivoSefaz,
        ),
        ultima_consulta_em: row.ultimaConsultaEm?.toISOString() ?? null,
        proxima_consulta_em: row.proximaConsultaEm?.toISOString() ?? null,
        sincronizacao_em_andamento: sincronizacaoEmAndamento,
        sincronizacao_iniciada_em: sincronizacaoEmAndamento
          ? (row.sincronizacaoIniciadaEm?.toISOString() ?? null)
          : null,
        ...(row.tipoDocumento === 'NFE' && {
          nfe_resumos_sem_manifestacao: Number(
            pendencias?.semManifestacao ?? 0,
          ),
          nfe_resumos_aguardando_xml: Number(pendencias?.aguardandoXml ?? 0),
          proxima_tentativa_xml_em:
            pendencias?.proximaTentativa?.toISOString() ?? null,
          proxima_tentativa_ciencia_em:
            pendencias?.proximaCiencia?.toISOString() ?? null,
        }),
      };
    });
  }

  /**
   * Registra evento de manifestação no banco.
   */
  /**
   * Locks do protocolo (documento → fechamento) e aptidão decidida sobre o
   * estado de manifestação lido SOB o lock. A leitura feita antes da
   * transação pode estar obsoleta se uma manifestação concorrente confirmou
   * ciência, desconhecimento ou operação não realizada nesse intervalo.
   */
  private async travarDocumentoParaPersistir(
    tx: Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0],
    clienteId: string,
    parsed: {
      chaveAcesso: string;
      tipoDocumento: string;
      situacao: string;
      dataEmissao: Date;
    },
    dataEmissaoFiscal: string | null,
    nfePendenteRevisao: boolean,
  ) {
    await adquirirLockDocumento(tx, clienteId, parsed.chaveAcesso);
    const escopo = resolverEscopoFechamentoDocumento({
      clienteId,
      dataEmissaoFiscal,
      dataEmissao: parsed.dataEmissao,
    });
    if (escopo) await travarFechamentoEscopo(this.closing, tx, escopo);
    const [atual] = await tx
      .select({ manifestacaoStatus: documentosFiscais.manifestacaoStatus })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          eq(documentosFiscais.chaveAcesso, parsed.chaveAcesso),
        ),
      )
      .limit(1);
    return decidirAptidaoDocumento({
      situacao: parsed.situacao,
      manifestacaoStatus: atual?.manifestacaoStatus,
      itensPendentes: nfePendenteRevisao ? 1 : 0,
    });
  }

  async registrarManifestacao(input: {
    documentoId: string;
    tipoEvento: string;
    codigoEvento: string;
    protocolo?: string;
    statusSefaz?: number;
    motivoSefaz?: string;
    xmlEventoKey?: string;
  }) {
    const manifestacaoMap: Record<string, string> = {
      '210210': 'CIENCIA',
      '210200': 'CONFIRMADA',
      '210220': 'DESCONHECIDA',
      '210240': 'NAO_REALIZADA',
    };

    const novoStatus = manifestacaoMap[input.codigoEvento];
    await this.database.db.transaction(async (tx) => {
      // Protocolo de locks (fiscal-lock-protocol.ts): manifestar altera o mesmo
      // documento lógico da importação, então usa o lock de DOCUMENTO e depois
      // o de fechamento, nessa ordem. Chave, cliente e datas de emissão são
      // dados de identidade do documento, lidos antes do lock apenas para
      // montar as chaves.
      const [identidade] = await tx
        .select({
          clienteId: documentosFiscais.clienteId,
          chaveAcesso: documentosFiscais.chaveAcesso,
          tipoDocumento: documentosFiscais.tipoDocumento,
          dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
          dataEmissao: documentosFiscais.dataEmissao,
        })
        .from(documentosFiscais)
        .where(eq(documentosFiscais.id, input.documentoId))
        .limit(1);
      if (identidade) {
        await adquirirLockDocumento(
          tx,
          identidade.clienteId,
          identidade.chaveAcesso,
        );
        const escopo =
          novoStatus && identidade.tipoDocumento !== 'NFSE'
            ? resolverEscopoFechamentoDocumento(identidade)
            : null;
        if (escopo) await travarFechamentoEscopo(this.closing, tx, escopo);
      }
      const ultimoEvento = await tx
        .select({ seq: eventosFiscais.sequenciaEvento })
        .from(eventosFiscais)
        .where(
          and(
            eq(eventosFiscais.documentoFiscalId, input.documentoId),
            eq(eventosFiscais.tipoEvento, input.tipoEvento),
          ),
        )
        .orderBy(desc(eventosFiscais.sequenciaEvento))
        .limit(1);

      await tx.insert(eventosFiscais).values({
        documentoFiscalId: input.documentoId,
        tipoEvento: input.tipoEvento,
        codigoEvento: input.codigoEvento,
        sequenciaEvento: (ultimoEvento[0]?.seq ?? 0) + 1,
        protocolo: input.protocolo,
        statusSefaz: input.statusSefaz,
        motivoSefaz: input.motivoSefaz,
        xmlEventoKey: input.xmlEventoKey,
      });

      if (novoStatus) {
        // A aptidão é decidida pela política única, com o estado atual do
        // documento e dos itens lido dentro desta transação (sob o lock acima).
        const [documento] = await tx
          .select({
            situacao: documentosFiscais.situacao,
            integridadeStatus: documentosFiscais.integridadeStatus,
          })
          .from(documentosFiscais)
          .where(eq(documentosFiscais.id, input.documentoId))
          .limit(1);
        const [pendencias] = await tx
          .select({ total: count() })
          .from(documentosFiscaisItens)
          .where(
            and(
              eq(documentosFiscaisItens.documentoFiscalId, input.documentoId),
              eq(documentosFiscaisItens.cfopRevisaoNecessaria, true),
            ),
          );
        const aptidao = decidirAptidaoDocumento({
          situacao: documento?.situacao,
          manifestacaoStatus: novoStatus,
          integridadeStatus: documento?.integridadeStatus,
          itensPendentes: Number(pendencias?.total ?? 0),
        });
        await tx
          .update(documentosFiscais)
          .set({
            manifestacaoStatus: novoStatus,
            ...aptidaoParaUpdate(aptidao),
            atualizadoEm: new Date(),
          })
          .where(eq(documentosFiscais.id, input.documentoId));
      }
    });
  }

  /**
   * Reaproveita o pipeline transacional da distribuição para documentos
   * obtidos por consulta pontual de chave. Mantém uma única regra de
   * armazenamento, reconciliação de itens e escrituração.
   */
  async salvarDocumentoConsultado(input: {
    clienteId: string;
    cnpj: string;
    documento: ParsedDocumentoFiscal;
    regimeTributario: RegimeTributario | null;
    apuraIcms: boolean;
  }): Promise<boolean> {
    return this.salvarDocumento(input.clienteId, input.cnpj, input.documento, {
      regimeTributario: input.regimeTributario,
      apuraIcms: input.apuraIcms,
    });
  }

  /** Persiste o resumo recebido antes da manifestação do destinatário. */
  async salvarResumoConsultado(input: {
    clienteId: string;
    cnpj: string;
    resumo: ParsedResumoNfe;
  }): Promise<boolean> {
    return this.salvarResumoNfe(input.clienteId, input.cnpj, input.resumo);
  }

  /**
   * Tenta obter o XML completo logo apos uma manifestacao que o disponibiliza.
   * A manifestacao permanece valida se a propagacao da SEFAZ ainda nao terminou.
   */
  async buscarXmlCompletoAposManifestacao(input: {
    documentoId: string;
    clienteId: string;
    cnpj: string;
    uf: string;
    chaveAcesso: string;
  }): Promise<'OBTIDO' | 'PENDENTE'> {
    const agora = new Date();
    await this.database.db
      .update(documentosFiscais)
      .set({
        ultimaTentativaXmlEm: agora,
        proximaTentativaXmlEm: new Date(agora.getTime() + INTERVALO_SEFAZ_MS),
        tentativasXml: sql`${documentosFiscais.tentativasXml} + 1`,
      })
      .where(
        and(
          eq(documentosFiscais.id, input.documentoId),
          eq(documentosFiscais.clienteId, input.clienteId),
          eq(documentosFiscais.situacao, 'RESUMIDA'),
        ),
      );
    const resposta = await this.nfeWizard.consultarPorChave({
      clienteId: input.clienteId,
      cnpj: input.cnpj,
      uf: input.uf,
      chaveAcesso: input.chaveAcesso,
    });
    const completo = extractDfeDocZips(resposta)
      .map((docZip) => parseDfeDocZip(docZip, 'NFE'))
      .find((documento) => documento?.chaveAcesso === input.chaveAcesso);
    if (!completo) return 'PENDENTE';
    if (!nfePertenceAoCliente(input.cnpj, completo)) return 'PENDENTE';

    const cliente = await this.database.db
      .select({
        regimeTributario: clientes.regimeTributario,
        apuraIcms: clientes.apuraIcms,
      })
      .from(clientes)
      .where(eq(clientes.id, input.clienteId))
      .limit(1);
    await this.salvarDocumento(input.clienteId, input.cnpj, completo, {
      regimeTributario: cliente[0]?.regimeTributario as RegimeTributario | null,
      apuraIcms: cliente[0]?.apuraIcms ?? false,
    });
    return 'OBTIDO';
  }

  /**
   * Busca sob demanda o XML completo de uma NF-e resumida. Se a Ciência da
   * Operação ainda não foi registrada, registra antes de consultar a chave,
   * pois a SEFAZ só libera o XML ao interessado depois dela.
   * `clienteId` restringe o documento à empresa do usuário (visão do cliente).
   */
  async buscarXmlCompletoDoDocumento(input: {
    documentoId: string;
    clienteId?: string;
  }): Promise<{
    xmlStatus: 'OBTIDO' | 'PENDENTE';
    cienciaRegistrada: boolean;
  }> {
    const rows = await this.database.db
      .select({
        id: documentosFiscais.id,
        clienteId: documentosFiscais.clienteId,
        chaveAcesso: documentosFiscais.chaveAcesso,
        tipoDocumento: documentosFiscais.tipoDocumento,
        modelo: documentosFiscais.modelo,
        situacao: documentosFiscais.situacao,
        manifestacaoStatus: documentosFiscais.manifestacaoStatus,
        cnpj: clientes.cnpj,
        uf: clientes.uf,
      })
      .from(documentosFiscais)
      .innerJoin(clientes, eq(clientes.id, documentosFiscais.clienteId))
      .where(
        and(
          eq(documentosFiscais.id, input.documentoId),
          ...(input.clienteId
            ? [eq(documentosFiscais.clienteId, input.clienteId)]
            : []),
        ),
      )
      .limit(1);
    const doc = rows[0];
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');
    if (doc.tipoDocumento !== 'NFE' || doc.modelo !== '55') {
      throw new BadRequestException(
        'A busca do XML completo está disponível somente para NF-e modelo 55.',
      );
    }
    if (doc.situacao !== 'RESUMIDA') {
      throw new BadRequestException('Este documento já possui o XML completo.');
    }
    if (!doc.uf || !/^[A-Z]{2}$/.test(doc.uf)) {
      throw new BadRequestException(
        'Informe uma UF válida no cadastro da empresa antes de consultar a SEFAZ.',
      );
    }

    let cienciaRegistrada = false;
    let etapa: 'ciência' | 'consulta por chave' = 'ciência';
    try {
      if (doc.manifestacaoStatus === 'SEM_MANIFESTACAO') {
        const resultado = await this.nfeWizard.enviarManifestacao({
          clienteId: doc.clienteId,
          cnpj: doc.cnpj,
          uf: doc.uf,
          chaveAcesso: doc.chaveAcesso,
          tipoEvento: '210210',
        });
        await this.registrarManifestacao({
          documentoId: doc.id,
          tipoEvento: 'MANIFESTACAO_CIENCIA',
          codigoEvento: '210210',
          protocolo: resultado.protocolo,
          statusSefaz: resultado.status,
          motivoSefaz: resultado.motivo,
        });
        cienciaRegistrada = true;
      }
      etapa = 'consulta por chave';
      const xmlStatus = await this.buscarXmlCompletoAposManifestacao({
        documentoId: doc.id,
        clienteId: doc.clienteId,
        cnpj: doc.cnpj,
        uf: doc.uf,
        chaveAcesso: doc.chaveAcesso,
      });
      return { xmlStatus, cienciaRegistrada };
    } catch (error: unknown) {
      if (error instanceof ManifestacaoSefazRejectedError) {
        throw new BadRequestException(error.message);
      }
      if (error instanceof SefazConsultaAdiadaError) {
        throw new ServiceUnavailableException(error.message);
      }
      this.logger.warn(
        `Busca manual de XML ${doc.chaveAcesso} (etapa: ${etapa}): ${this.getRootCauseMessage(error)}`,
      );
      // A Ciência já está registrada: a falha é só da consulta e o XML será
      // retomado pelas sincronizações, como no fluxo de manifestação.
      if (cienciaRegistrada)
        return { xmlStatus: 'PENDENTE', cienciaRegistrada };
      throw new ServiceUnavailableException(
        etapa === 'ciência'
          ? 'A SEFAZ não aceitou o registro da Ciência da Operação agora. Tente novamente em alguns minutos.'
          : 'Não foi possível consultar a SEFAZ agora. Tente novamente em alguns minutos.',
      );
    }
  }

  /**
   * Retorna estatísticas do módulo fiscal para o dashboard.
   */
  async getDashboardStats(
    clienteId?: string,
    dataInicio?: Date,
    dataFim?: Date,
  ) {
    const conditions: SQL[] = [];

    if (dataInicio) {
      conditions.push(gte(documentosFiscais.dataEmissao, dataInicio));
    } else {
      // Sem filtro de data: usa o mês atual como padrão
      const mesAtual = new Date();
      const inicioMes = new Date(
        mesAtual.getFullYear(),
        mesAtual.getMonth(),
        1,
      );
      conditions.push(gte(documentosFiscais.criadoEm, inicioMes));
    }
    if (dataFim) {
      conditions.push(lte(documentosFiscais.dataEmissao, dataFim));
    }
    if (clienteId) {
      conditions.push(eq(documentosFiscais.clienteId, clienteId));
    }

    const where = and(...conditions);

    const [totalDocsResult, volumeResult] = await Promise.all([
      this.database.db
        .select({ count: sql<number>`count(*)` })
        .from(documentosFiscais)
        .where(where),
      this.database.db
        .select({
          total: sql<string>`COALESCE(SUM(${documentosFiscais.valorTotal}), 0)`,
        })
        .from(documentosFiscais)
        .where(where),
    ]);

    // Certificados
    const certConditions: SQL[] = [];
    if (clienteId) {
      certConditions.push(eq(certificadosDigitais.clienteId, clienteId));
    }

    const [certAtivos, certExpirando] = await Promise.all([
      this.database.db
        .select({ count: sql<number>`count(*)` })
        .from(certificadosDigitais)
        .where(
          and(
            eq(certificadosDigitais.status, 'ATIVO'),
            ...(certConditions.length ? certConditions : []),
          ),
        ),
      this.database.db
        .select({ count: sql<number>`count(*)` })
        .from(certificadosDigitais)
        .where(
          and(
            eq(certificadosDigitais.status, 'PRESTES_A_EXPIRAR'),
            ...(certConditions.length ? certConditions : []),
          ),
        ),
    ]);

    return {
      documentos_mes: Number(totalDocsResult[0]?.count ?? 0),
      volume_financeiro: volumeResult[0]?.total ?? '0',
      certificados_ativos: Number(certAtivos[0]?.count ?? 0),
      certificados_expirando: Number(certExpirando[0]?.count ?? 0),
    };
  }

  // ─── Private Methods ────────────────────────────────────────────────────────

  private async salvarResumoNfe(
    clienteId: string,
    cnpj: string,
    resumo: ParsedResumoNfe,
  ): Promise<boolean> {
    const existing = await this.database.db
      .select({
        id: documentosFiscais.id,
        situacao: documentosFiscais.situacao,
      })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          eq(documentosFiscais.chaveAcesso, resumo.chaveAcesso),
        ),
      )
      .limit(1);
    if (
      existing[0]?.situacao !== undefined &&
      existing[0].situacao !== 'RESUMIDA'
    ) {
      return false;
    }

    const ano = String(resumo.dataEmissao.getUTCFullYear());
    const mes = String(resumo.dataEmissao.getUTCMonth() + 1).padStart(2, '0');
    const xmlKey = `clientes/${cnpj}/fiscais/${ano}/${mes}/resumos/nfe/${resumo.chaveAcesso}.xml`;
    await this.storage.upload(
      xmlKey,
      Buffer.from(resumo.xmlContent, 'utf8'),
      'application/xml',
    );

    try {
      await this.database.db.transaction(async (tx) => {
        await adquirirLockDocumento(tx, clienteId, resumo.chaveAcesso);
        await tx
          .insert(documentosFiscais)
          .values({
            clienteId,
            chaveAcesso: resumo.chaveAcesso,
            nsu: resumo.nsu,
            tipoDocumento: 'NFE',
            modelo: '55',
            serie: resumo.serie,
            numeroDocumento: resumo.numeroDocumento,
            emitenteCnpjCpf: resumo.emitenteCnpjCpf,
            emitenteRazaoSocial: resumo.emitenteRazaoSocial,
            destinatarioCnpjCpf: cnpj,
            dataEmissao: resumo.dataEmissao,
            dataEmissaoFiscal: resumo.dataEmissaoFiscal,
            valorTotal: resumo.valorTotal,
            situacao: 'RESUMIDA',
            tipoOperacaoEscriturada: 'ENTRADA',
            tpNfXml: resumo.tpNfXml,
            escriturado: false,
            escrituracaoStatus: 'NAO_ESCRITURAVEL',
            xmlKey,
          })
          .onConflictDoUpdate({
            target: [
              documentosFiscais.clienteId,
              documentosFiscais.chaveAcesso,
            ],
            set: {
              nsu: resumo.nsu,
              emitenteCnpjCpf: resumo.emitenteCnpjCpf,
              emitenteRazaoSocial: resumo.emitenteRazaoSocial,
              dataEmissao: resumo.dataEmissao,
              dataEmissaoFiscal: resumo.dataEmissaoFiscal,
              valorTotal: resumo.valorTotal,
              tpNfXml: resumo.tpNfXml,
              xmlKey,
              atualizadoEm: new Date(),
            },
            setWhere: eq(documentosFiscais.situacao, 'RESUMIDA'),
          });
      });
      return !existing[0];
    } catch (error) {
      if (!existing[0]) {
        try {
          await this.storage.delete(xmlKey);
        } catch (cleanupError: unknown) {
          this.logger.warn(
            `Resumo NF-e orfao nao removido (${xmlKey}): ${this.getRootCauseMessage(cleanupError)}`,
          );
        }
      }
      throw error;
    }
  }

  private async manifestarResumosPendentes(
    clienteId: string,
    cnpj: string,
    uf: string,
  ): Promise<void> {
    const pendentes = await this.database.db
      .select({
        id: documentosFiscais.id,
        chaveAcesso: documentosFiscais.chaveAcesso,
      })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          eq(documentosFiscais.situacao, 'RESUMIDA'),
          eq(documentosFiscais.manifestacaoStatus, 'SEM_MANIFESTACAO'),
          or(
            isNull(documentosFiscais.proximaTentativaCienciaEm),
            lte(documentosFiscais.proximaTentativaCienciaEm, new Date()),
          ),
        ),
      )
      .orderBy(
        asc(documentosFiscais.proximaTentativaCienciaEm),
        asc(documentosFiscais.criadoEm),
      )
      .limit(10);

    for (const pendente of pendentes) {
      const agora = new Date();
      const reservado = await this.database.db
        .update(documentosFiscais)
        .set({
          ultimaTentativaCienciaEm: agora,
          proximaTentativaCienciaEm: new Date(
            agora.getTime() + INTERVALO_SEFAZ_MS,
          ),
          tentativasCiencia: sql`${documentosFiscais.tentativasCiencia} + 1`,
        })
        .where(
          and(
            eq(documentosFiscais.id, pendente.id),
            eq(documentosFiscais.situacao, 'RESUMIDA'),
            eq(documentosFiscais.manifestacaoStatus, 'SEM_MANIFESTACAO'),
            or(
              isNull(documentosFiscais.proximaTentativaCienciaEm),
              lte(documentosFiscais.proximaTentativaCienciaEm, agora),
            ),
          ),
        )
        .returning({ id: documentosFiscais.id });
      if (!reservado[0]) continue;

      try {
        const resultado = await this.nfeWizard.enviarManifestacao({
          clienteId,
          cnpj,
          uf,
          chaveAcesso: pendente.chaveAcesso,
          tipoEvento: '210210',
        });
        await this.registrarManifestacao({
          documentoId: pendente.id,
          tipoEvento: 'MANIFESTACAO_CIENCIA',
          codigoEvento: '210210',
          protocolo: resultado.protocolo,
          statusSefaz: resultado.status,
          motivoSefaz: resultado.motivo,
        });
        await this.database.db
          .update(documentosFiscais)
          .set({
            proximaTentativaXmlEm: new Date(Date.now() + INTERVALO_SEFAZ_MS),
            proximaTentativaCienciaEm: null,
          })
          .where(eq(documentosFiscais.id, pendente.id));
        this.logger.log(
          `Ciência automática registrada para NF-e ${pendente.chaveAcesso}`,
        );
      } catch (error: unknown) {
        const motivo = this.getRootCauseMessage(error);
        this.logger.warn(
          `Ciência automática pendente para ${pendente.chaveAcesso}: ${motivo}`,
        );
        if (/consumo indevido|\b656\b/i.test(motivo)) break;
      }
      if (pendentes.length > 1) {
        await new Promise((resolve) => setTimeout(resolve, 1_200));
      }
    }
  }

  /**
   * Tenta obter o XML completo dos resumos já manifestados, até
   * MAX_RECUPERACOES_POR_CICLO chaves por ciclo. Cada tentativa reserva a
   * chave por uma hora, então cada volta pega a próxima elegível (sem
   * elegível, a volta termina após uma consulta ao banco).
   */
  private async recuperarResumosManifestados(
    clienteId: string,
    cnpj: string,
    uf: string,
    fiscalConfig: {
      regimeTributario: RegimeTributario | null;
      apuraIcms: boolean;
    },
  ): Promise<number> {
    let recuperados = 0;
    for (let i = 0; i < MAX_RECUPERACOES_POR_CICLO; i += 1) {
      try {
        const tentou = await this.recuperarUmResumoManifestado(
          clienteId,
          cnpj,
          uf,
          fiscalConfig,
        );
        if (tentou) recuperados += 1;
      } catch (error: unknown) {
        this.logger.warn(
          `Recuperação de XML pendente para ${cnpj}: ${this.getRootCauseMessage(error)}`,
        );
        // Limite local ou consumo indevido: insistir só agrava o bloqueio.
        if (error instanceof SefazConsultaAdiadaError) break;
        if (/consumo indevido|\b656\b/i.test(this.getRootCauseMessage(error)))
          break;
      }
    }
    return recuperados;
  }

  private async recuperarUmResumoManifestado(
    clienteId: string,
    cnpj: string,
    uf: string,
    fiscalConfig: {
      regimeTributario: RegimeTributario | null;
      apuraIcms: boolean;
    },
  ): Promise<boolean> {
    const pendente = await this.database.db
      .select({ chaveAcesso: documentosFiscais.chaveAcesso })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          eq(documentosFiscais.situacao, 'RESUMIDA'),
          inArray(documentosFiscais.manifestacaoStatus, [
            'CIENCIA',
            'CONFIRMADA',
          ]),
          or(
            isNull(documentosFiscais.proximaTentativaXmlEm),
            lte(documentosFiscais.proximaTentativaXmlEm, new Date()),
          ),
        ),
      )
      .orderBy(
        asc(documentosFiscais.proximaTentativaXmlEm),
        asc(documentosFiscais.criadoEm),
      )
      .limit(1);
    if (!pendente[0]) return false;

    const chaveAcesso = pendente[0].chaveAcesso;
    const agora = new Date();
    const reserva = await this.database.db
      .update(documentosFiscais)
      .set({
        ultimaTentativaXmlEm: agora,
        proximaTentativaXmlEm: new Date(agora.getTime() + INTERVALO_SEFAZ_MS),
        tentativasXml: sql`${documentosFiscais.tentativasXml} + 1`,
      })
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          eq(documentosFiscais.chaveAcesso, chaveAcesso),
          eq(documentosFiscais.situacao, 'RESUMIDA'),
          or(
            isNull(documentosFiscais.proximaTentativaXmlEm),
            lte(documentosFiscais.proximaTentativaXmlEm, agora),
          ),
        ),
      )
      .returning({ id: documentosFiscais.id });
    if (!reserva[0]) return false;

    const resposta = await this.nfeWizard.consultarPorChave({
      clienteId,
      cnpj,
      uf,
      chaveAcesso,
    });
    const metadata = extractDfeResponseMetadata(resposta);
    if (metadata.cStat === 656) {
      throw new Error(
        'SEFAZ retornou consumo indevido (656) na recuperação do XML.',
      );
    }
    const completo = extractDfeDocZips(resposta)
      .map((docZip) => parseDfeDocZip(docZip, 'NFE'))
      .find((documento) => documento?.chaveAcesso === chaveAcesso);
    if (!completo) return false;
    if (!nfePertenceAoCliente(cnpj, completo)) return false;
    await this.salvarDocumento(clienteId, cnpj, completo, fiscalConfig);
    return true;
  }

  private async salvarDocumento(
    clienteId: string,
    cnpj: string,
    parsed: ParsedDocumentoFiscal,
    fiscalConfig: {
      regimeTributario: RegimeTributario | null;
      apuraIcms: boolean;
    } = { regimeTributario: null, apuraIcms: false },
  ): Promise<boolean> {
    if (
      (parsed.tipoDocumento === 'NFE' || parsed.tipoDocumento === 'NFCE') &&
      !nfePertenceAoCliente(cnpj, parsed)
    ) {
      return false;
    }
    const ctePreparada = parsed.cteEscrituracao
      ? await this.fiscalCteService.prepararEscrituracao({
          clienteId,
          clienteCnpjCpf: cnpj,
          regimeTributario: fiscalConfig.regimeTributario,
          apuraIcms: fiscalConfig.apuraIcms,
          situacao: parsed.situacao,
          cte: parsed.cteEscrituracao,
          emitenteUf: parsed.emitente.uf || null,
        })
      : null;
    if (parsed.tipoDocumento === 'CTE' && !ctePreparada) {
      throw new Error('Dados de escrituração do CT-e não foram extraídos.');
    }
    const escrituracao =
      parsed.tipoDocumento === 'CTE'
        ? { tipoOperacaoEscriturada: 'ENTRADA' as const, itens: [] }
        : await this.cfopService.prepararItensEscrituracao({
            clienteId,
            clienteCnpjCpf: cnpj,
            emitenteCnpjCpf: parsed.emitenteCnpjCpf,
            destinatarioCnpjCpf: parsed.destinatarioCnpjCpf,
            emitenteUf: parsed.emitente.uf || null,
            tpNfXml: parsed.tpNfXml,
            documentosReferenciados: parsed.documentosReferenciados,
            itens: parsed.itens,
          });
    const spedMetadata = buildDocumentoFiscalSpedMetadata(parsed);
    const nfePendenteRevisao =
      parsed.tipoDocumento !== 'CTE' &&
      documentoNfePrecisaRevisao(parsed, escrituracao.itens);
    // Um resumo/evento salvo por uma versao anterior deve ser substituido
    // quando o XML fiscal completo chegar para o mesmo cliente.
    const existing = await this.database.db
      .select({
        id: documentosFiscais.id,
        nsu: documentosFiscais.nsu,
        situacao: documentosFiscais.situacao,
        manifestacaoStatus: documentosFiscais.manifestacaoStatus,
        xmlKey: documentosFiscais.xmlKey,
      })
      .from(documentosFiscais)
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          eq(documentosFiscais.chaveAcesso, parsed.chaveAcesso),
        ),
      )
      .limit(1);

    const isDuplicate =
      existing[0]?.nsu === parsed.nsu && existing[0]?.situacao !== 'RESUMIDA';
    if (isDuplicate) {
      await this.database.db.transaction(async (tx) => {
        // F01: serializa reimportações concorrentes do mesmo documento
        // (manual × DF-e) por cliente + chave, evitando corrida na reconciliação.
        const aptidao = await this.travarDocumentoParaPersistir(
          tx,
          clienteId,
          parsed,
          spedMetadata.dataEmissaoFiscal,
          nfePendenteRevisao,
        );
        await tx
          .update(documentosFiscais)
          .set({
            tipoOperacaoEscriturada: escrituracao.tipoOperacaoEscriturada,
            tpNfXml: parsed.tpNfXml,
            ...spedMetadata,
            // F01/R1.5: um evento de cancelamento reprocessa o documento já
            // persistido. A situação DEVE convergir para CANCELADA (ou o valor
            // corrente do XML) via UPDATE — nunca deletando a linha original
            // nem seus itens. A reconciliação abaixo preserva ids e decisões.
            situacao: parsed.situacao,
            ...(parsed.tipoDocumento !== 'CTE' && aptidaoParaUpdate(aptidao)),
            atualizadoEm: new Date(),
          })
          .where(eq(documentosFiscais.id, existing[0].id));
        // F01: reconciliação idempotente por numeroItem — preserva ids dos
        // itens e as decisões humanas (cfop manual, destinação). Não deleta em
        // massa, portanto não aciona o cascade sobre o aprendizado de
        // classificação nem quebra o vínculo com o CIAP.
        await reconciliarItensDocumento(tx, {
          documentoFiscalId: existing[0].id,
          clienteId,
          itens: escrituracao.itens,
        });
        if (parsed.tipoDocumento !== 'CTE')
          await reavaliarDocumentoPosReconciliacao(tx, existing[0].id);
        if (ctePreparada) {
          await this.fiscalCteService.persistirEscrituracao(tx, {
            documentoFiscalId: existing[0].id,
            clienteId,
            chaveAcesso: parsed.chaveAcesso,
            preparada: ctePreparada,
          });
        }
      });
      this.logger.debug(
        `Documento ${parsed.chaveAcesso} já existe; itens fiscais reconciliados sem apagar decisões.`,
      );
      return false;
    }

    // Upload XML ao R2
    const xmlKey = fiscalXmlObjectKey({
      cnpj,
      dataEmissao: parsed.dataEmissao,
      tipoDocumento: parsed.tipoDocumento,
      chaveAcesso: parsed.chaveAcesso,
    });

    const xmlBody = Buffer.from(parsed.xmlContent, 'utf-8');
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

    const values = {
      clienteId,
      chaveAcesso: parsed.chaveAcesso,
      nsu: parsed.nsu,
      tipoDocumento: parsed.tipoDocumento,
      modelo: parsed.modelo,
      serie: parsed.serie,
      numeroDocumento: parsed.numeroDocumento,
      emitenteCnpjCpf: parsed.emitenteCnpjCpf,
      emitenteRazaoSocial: parsed.emitenteRazaoSocial,
      destinatarioCnpjCpf: parsed.destinatarioCnpjCpf,
      destinatarioRazaoSocial: parsed.destinatarioRazaoSocial,
      dataEmissao: parsed.dataEmissao,
      valorTotal: parsed.valorTotal,
      ...spedMetadata,
      situacao: parsed.situacao,
      tipoOperacaoEscriturada: escrituracao.tipoOperacaoEscriturada,
      tpNfXml: parsed.tpNfXml,
      xmlKey,
    };

    await this.database.db.transaction(async (tx) => {
      // F01/R1.6/R1.7: serializa reimportações concorrentes do mesmo
      // documento (manual × DF-e) por cliente + chave, evitando corrida na
      // reconciliação também no caminho de substituição (`onConflictDoUpdate`).
      // A chave do lock DEVE ser cliente + chaveAcesso (NÃO o NSU) para que os
      // dois canais convirjam para o mesmo documento lógico.
      const aptidao = await this.travarDocumentoParaPersistir(
        tx,
        clienteId,
        parsed,
        spedMetadata.dataEmissaoFiscal,
        nfePendenteRevisao,
      );
      const persisted = await tx
        .insert(documentosFiscais)
        .values({
          ...values,
          ...(parsed.tipoDocumento === 'CTE'
            ? {
                escriturado: false,
                escrituracaoStatus: 'NAO_ESCRITURAVEL' as const,
              }
            : aptidaoParaUpdate(aptidao)),
        })
        .onConflictDoUpdate({
          target: [documentosFiscais.clienteId, documentosFiscais.chaveAcesso],
          set: {
            nsu: parsed.nsu,
            tipoDocumento: parsed.tipoDocumento,
            modelo: parsed.modelo,
            serie: parsed.serie,
            numeroDocumento: parsed.numeroDocumento,
            emitenteCnpjCpf: parsed.emitenteCnpjCpf,
            emitenteRazaoSocial: parsed.emitenteRazaoSocial,
            destinatarioCnpjCpf: parsed.destinatarioCnpjCpf,
            destinatarioRazaoSocial: parsed.destinatarioRazaoSocial,
            dataEmissao: parsed.dataEmissao,
            valorTotal: parsed.valorTotal,
            ...spedMetadata,
            situacao: parsed.situacao,
            tipoOperacaoEscriturada: escrituracao.tipoOperacaoEscriturada,
            tpNfXml: parsed.tpNfXml,
            ...(parsed.tipoDocumento === 'CTE'
              ? {
                  escriturado: false,
                  escrituracaoStatus: 'NAO_ESCRITURAVEL' as const,
                }
              : aptidaoParaUpdate(aptidao)),
            xmlKey,
            danfeKey: null,
            proximaTentativaXmlEm: null,
            atualizadoEm: new Date(),
          },
        })
        .returning({ id: documentosFiscais.id });
      const documentoFiscalId = persisted[0].id;

      // F01: reconciliação idempotente por numeroItem — preserva ids dos
      // itens e as decisões humanas (cfop manual, destinação) mesmo no
      // caminho de substituição (`onConflictDoUpdate`), em que o documento
      // pode já existir com itens. Não deleta em massa, portanto não aciona
      // o cascade sobre o aprendizado de classificação nem quebra o vínculo
      // com o CIAP.
      await reconciliarItensDocumento(tx, {
        documentoFiscalId,
        clienteId,
        itens: escrituracao.itens,
      });
      if (parsed.tipoDocumento !== 'CTE')
        await reavaliarDocumentoPosReconciliacao(tx, documentoFiscalId);
      if (ctePreparada) {
        await this.fiscalCteService.persistirEscrituracao(tx, {
          documentoFiscalId,
          clienteId,
          chaveAcesso: parsed.chaveAcesso,
          preparada: ctePreparada,
        });
      }
    });

    if (existing[0]?.xmlKey && existing[0].xmlKey !== xmlKey) {
      try {
        await this.storage.delete(existing[0].xmlKey);
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : 'erro desconhecido';
        this.logger.warn(
          `XML fiscal antigo nao removido (${existing[0].xmlKey}): ${message}`,
        );
      }
    }

    return true;
  }

  private async tentarIniciarSincronizacao(controlId: string) {
    const sincronizacaoId = crypto.randomUUID();
    const staleBefore = new Date(Date.now() - FISCAL_SYNC_LOCK_TTL_MS);
    const claimed = await this.database.db
      .update(controleNsu)
      .set({
        sincronizacaoId,
        sincronizacaoIniciadaEm: new Date(),
        atualizadoEm: new Date(),
      })
      .where(
        and(
          eq(controleNsu.id, controlId),
          or(
            isNull(controleNsu.sincronizacaoIniciadaEm),
            lt(controleNsu.sincronizacaoIniciadaEm, staleBefore),
          ),
        ),
      )
      .returning({ id: controleNsu.id });

    return claimed[0] ? sincronizacaoId : null;
  }

  private async finalizarSincronizacao(
    controlId: string,
    sincronizacaoId: string,
  ) {
    await this.database.db
      .update(controleNsu)
      .set({
        sincronizacaoId: null,
        sincronizacaoIniciadaEm: null,
        atualizadoEm: new Date(),
      })
      .where(
        and(
          eq(controleNsu.id, controlId),
          eq(controleNsu.sincronizacaoId, sincronizacaoId),
        ),
      );
  }

  private async atualizarControleNsu(
    controlId: string,
    data: {
      ultimoNsu?: number;
      maxNsu?: number;
      statusSefaz?: number;
      motivoSefaz?: string;
      proximaConsultaEm?: Date | null;
    },
  ) {
    await this.database.db
      .update(controleNsu)
      .set({
        ...(data.ultimoNsu !== undefined && { ultimoNsu: data.ultimoNsu }),
        ...(data.maxNsu !== undefined && { maxNsu: data.maxNsu }),
        ...(data.statusSefaz !== undefined && {
          statusSefaz: data.statusSefaz,
        }),
        ...(data.motivoSefaz !== undefined && {
          motivoSefaz: data.motivoSefaz,
        }),
        ...(data.proximaConsultaEm !== undefined && {
          proximaConsultaEm: data.proximaConsultaEm,
        }),
        ultimaConsultaEm: new Date(),
        atualizadoEm: new Date(),
      })
      .where(eq(controleNsu.id, controlId));
  }

  private getRootCauseMessage(error: unknown) {
    let current: unknown = error;
    let message = 'erro desconhecido';

    for (let depth = 0; depth < 5 && current; depth += 1) {
      if (current instanceof Error) {
        message = current.message;
        current = (current as Error & { cause?: unknown }).cause;
        continue;
      }
      break;
    }

    return message;
  }

  private getMotivoSefazPublico(status: number | null, motivo: string | null) {
    if (status === 998) {
      return 'Falha temporária na validação do retorno da SEFAZ.';
    }
    if (status === 999) {
      return 'Falha temporária na comunicação com a SEFAZ.';
    }
    return motivo;
  }
}
