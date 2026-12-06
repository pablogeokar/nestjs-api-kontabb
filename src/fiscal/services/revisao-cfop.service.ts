import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PaginationParams } from '../../common/types';
import { DatabaseService } from '../../database/database.service';
import {
  cfops,
  clientes,
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';
import {
  contraparteNome,
  contraparteUf,
  sugestaoCfopDoItem,
} from './fiscal-itens.service';
import {
  RegrasFiscaisService,
  type ItemSobLock,
} from './regras-fiscais.service';
import {
  bloqueioSql,
  condicaoFiltros,
  condicaoRecorte,
  dataEmissaoFilaSql,
  type FiltrosRevisaoCfop,
} from './revisao-cfop-consulta';
import { listarGruposRevisao } from './revisao-cfop-grupos';
import {
  BLOQUEIOS_REVISAO_CFOP,
  bloqueioRevisaoCfop,
  type BloqueioRevisaoCfop,
  dataEmissaoDaFila,
  dentroDoRecorte,
  type RecorteRevisaoCfop,
  validarRecorteRevisaoCfop,
} from './revisao-cfop-elegibilidade';

export type { FiltrosRevisaoCfop };
const cfopsXml = alias(cfops, 'cfops_xml_revisao');
const cfopsAtual = alias(cfops, 'cfops_atual_revisao');

/**
 * Fila administrativa de revisão de CFOP: itens correntes de NF-e e NFC-e com
 * pendência de CFOP numa empresa e num intervalo de emissão da competência.
 * A correção pela tabela usa o mesmo núcleo da edição no detalhe do documento
 * (`RegrasFiscaisService.editarCfopItem`), com as pré-condições da fila
 * verificadas de novo sob lock.
 */
@Injectable()
export class RevisaoCfopService {
  constructor(
    private readonly database: DatabaseService,
    private readonly regrasFiscais: RegrasFiscaisService,
  ) {}

  async listar(
    input: RecorteRevisaoCfop & {
      filtros: FiltrosRevisaoCfop;
      pagination: PaginationParams;
    },
  ) {
    validarRecorteRevisaoCfop(input);
    const [cliente] = await this.database.db
      .select({ id: clientes.id })
      .from(clientes)
      .where(eq(clientes.id, input.clienteId))
      .limit(1);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const where = and(
      condicaoRecorte(input),
      ...(await condicaoFiltros(this.database.db, input, input.filtros)),
    );
    const [totais] = await this.database.db
      .select({
        itens: sql<number>`count(*)::int`,
        documentos: sql<number>`count(DISTINCT ${documentosFiscais.id})::int`,
        elegiveis: sql<number>`(count(*) FILTER (WHERE (${bloqueioSql}) IS NULL))::int`,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(where);
    const linhas = await this.database.db
      .select({
        item: {
          id: documentosFiscaisItens.id,
          numeroItem: documentosFiscaisItens.numeroItem,
          codigoProduto: documentosFiscaisItens.codigoProduto,
          descricao: documentosFiscaisItens.descricao,
          ncm: documentosFiscaisItens.ncm,
          cfopXml: documentosFiscaisItens.cfopXml,
          cfop: documentosFiscaisItens.cfop,
          cfopSugerido: documentosFiscaisItens.cfopSugerido,
          cfopManual: documentosFiscaisItens.cfopManual,
          cfopOrigemResolucao: documentosFiscaisItens.cfopOrigemResolucao,
          cfopMotivoResolucao: documentosFiscaisItens.cfopMotivoResolucao,
          cfopRevisaoNecessaria: documentosFiscaisItens.cfopRevisaoNecessaria,
          cfopMotivosRevisao: documentosFiscaisItens.cfopMotivosRevisao,
          cfopDecisaoFuturaId: documentosFiscaisItens.cfopDecisaoFuturaId,
          tipoOperacaoEscriturada:
            documentosFiscaisItens.tipoOperacaoEscriturada,
          cstIcms: documentosFiscaisItens.cstIcms,
          csosnIcms: documentosFiscaisItens.csosnIcms,
          destinacaoMercadoria: documentosFiscaisItens.destinacaoMercadoria,
          destinacaoInferida: documentosFiscaisItens.destinacaoInferida,
          destinacaoConfianca: documentosFiscaisItens.destinacaoConfianca,
        },
        versao: sql<string>`${documentosFiscaisItens.atualizadoEm}::text`,
        documento: {
          id: documentosFiscais.id,
          modelo: documentosFiscais.modelo,
          serie: documentosFiscais.serie,
          numero: documentosFiscais.numeroDocumento,
          situacao: documentosFiscais.situacao,
          integridadeStatus: documentosFiscais.integridadeStatus,
          escrituracaoStatus: documentosFiscais.escrituracaoStatus,
        },
        dataEmissao: dataEmissaoFilaSql,
        contraparteNome,
        contraparteUf,
        cfopXmlDescricao: cfopsXml.descricao,
        cfopDescricao: cfopsAtual.descricao,
        bloqueio: bloqueioSql,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .leftJoin(cfopsXml, eq(cfopsXml.codigo, documentosFiscaisItens.cfopXml))
      .leftJoin(cfopsAtual, eq(cfopsAtual.codigo, documentosFiscaisItens.cfop))
      .where(where)
      .orderBy(
        asc(dataEmissaoFilaSql),
        asc(documentosFiscais.numeroDocumento),
        asc(documentosFiscais.id),
        asc(documentosFiscaisItens.numeroItem),
        asc(documentosFiscaisItens.id),
      )
      .limit(input.pagination.limit)
      .offset(input.pagination.offset);
    return {
      totais: {
        itens: Number(totais?.itens ?? 0),
        documentos: Number(totais?.documentos ?? 0),
        elegiveis: Number(totais?.elegiveis ?? 0),
      },
      data: linhas.map((linha) => {
        const sugestao = sugestaoCfopDoItem(linha.item);
        const bloqueio = (BLOQUEIOS_REVISAO_CFOP as readonly string[]).includes(
          linha.bloqueio ?? '',
        )
          ? linha.bloqueio
          : null;
        return {
          id: linha.item.id,
          versao: linha.versao,
          documento: {
            id: linha.documento.id,
            modelo: linha.documento.modelo,
            serie: linha.documento.serie,
            numero: linha.documento.numero,
            data_emissao: linha.dataEmissao,
            situacao: linha.documento.situacao,
            integridade_status: linha.documento.integridadeStatus,
            escrituracao_status: linha.documento.escrituracaoStatus,
          },
          numero_item: linha.item.numeroItem,
          produto: {
            codigo: linha.item.codigoProduto,
            descricao: linha.item.descricao,
            ncm: linha.item.ncm,
          },
          operacao: {
            tipo: linha.item.tipoOperacaoEscriturada,
            contraparte_nome: linha.contraparteNome,
            contraparte_uf: linha.contraparteUf,
            cst_icms: linha.item.cstIcms,
            csosn_icms: linha.item.csosnIcms,
            destinacao_mercadoria: linha.item.destinacaoMercadoria,
            destinacao_inferida: linha.item.destinacaoInferida,
            destinacao_confianca: linha.item.destinacaoConfianca,
          },
          cfop_xml: linha.item.cfopXml,
          cfop_xml_descricao: linha.cfopXmlDescricao ?? null,
          cfop: linha.item.cfop,
          cfop_descricao: linha.cfopDescricao ?? null,
          // Item em revisão: o CFOP gravado é provisório e fica fora de livros e EFD.
          cfop_provisorio: linha.item.cfopRevisaoNecessaria,
          cfop_sugerido: sugestao.cfopSugerido,
          cfop_sugerido_origem: sugestao.origem,
          decisao_futura_id: linha.item.cfopDecisaoFuturaId,
          motivos_revisao: linha.item.cfopMotivosRevisao,
          origem_resolucao: linha.item.cfopOrigemResolucao,
          motivo_resolucao: linha.item.cfopMotivoResolucao,
          elegivel: bloqueio === null,
          bloqueio,
        };
      }),
      total: Number(totais?.itens ?? 0),
    };
  }

  /** Fila agrupada por produto do fornecedor (ver `listarGruposRevisao`). */
  async listarGrupos(
    input: RecorteRevisaoCfop & {
      filtros: FiltrosRevisaoCfop;
      pagination: PaginationParams;
    },
  ) {
    validarRecorteRevisaoCfop(input);
    const [cliente] = await this.database.db
      .select({ id: clientes.id })
      .from(clientes)
      .where(eq(clientes.id, input.clienteId))
      .limit(1);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    return listarGruposRevisao(this.database.db, input);
  }

  /**
   * Corrige o CFOP de um item pela fila. Usa o núcleo da edição individual e
   * exige, sob lock, que o item siga na empresa e no recorte, continue
   * elegível e não tenha mudado desde a versão exibida.
   */
  async corrigirItem(
    input: RecorteRevisaoCfop & {
      itemId: string;
      cfop: string;
      versao: string;
      motivo?: string;
      actorUserId: string;
    },
  ) {
    validarRecorteRevisaoCfop(input);
    return this.regrasFiscais.editarCfopItem({
      itemId: input.itemId,
      cfop: input.cfop,
      motivo: input.motivo,
      actorUserId: input.actorUserId,
      origem: 'REVISAO_CFOP',
      verificar: (registro) => exigirItemNaFila(input, registro),
    });
  }
}

/** Pré-condições da fila sobre o item relido sob lock. */
export function exigirItemNaFila(
  recorte: RecorteRevisaoCfop & { versao: string },
  registro: ItemSobLock,
) {
  // Outra empresa ou fora do recorte: não revela o item.
  if (
    registro.item.clienteId !== recorte.clienteId ||
    !dentroDoRecorte(
      recorte,
      dataEmissaoDaFila(registro.dataEmissaoFiscal, registro.dataEmissao),
    )
  )
    throw new NotFoundException('Item fiscal não encontrado.');
  if (registro.revisao !== recorte.versao)
    throw new ConflictException({
      code: 'REVISAO_CFOP_ITEM_ALTERADO',
      message:
        'O item foi alterado depois que a lista foi carregada. Recarregue a fila e confira antes de salvar.',
    });
  const bloqueio = bloqueioRevisaoCfop({
    modelo: registro.modelo,
    situacao: registro.situacao,
    xmlLeituraStatus: registro.xmlLeituraStatus,
    cfopRevisaoNecessaria: registro.item.cfopRevisaoNecessaria,
    motivos: registro.item.cfopMotivosRevisao,
  });
  if (bloqueio)
    throw new UnprocessableEntityException({
      code: `REVISAO_CFOP_${bloqueio}`,
      message: MENSAGEM_BLOQUEIO[bloqueio],
    });
}

export const MENSAGEM_BLOQUEIO: Record<BloqueioRevisaoCfop, string> = {
  SITUACAO_IMPEDITIVA:
    'A nota não está autorizada; o CFOP não pode ser corrigido pela fila.',
  XML_IDENTIDADE_DIVERGENTE:
    'O XML armazenado é de outro documento. Regularize o XML antes de corrigir o CFOP.',
  SENTIDO_INDETERMINADO:
    'O sentido da operação não foi determinado. Confira a nota no detalhe do documento.',
  REFERENCIA_PENDENTE:
    'A devolução depende da compra de origem. Importe a nota referenciada ou corrija pelo detalhe do documento.',
  DECISAO_MANUAL_INCOMPATIVEL:
    'Há uma decisão manual anterior que já não serve ao contexto. Confira no detalhe do documento.',
  FORA_DO_ESCOPO: 'O item não tem pendência de CFOP para esta fila.',
};
