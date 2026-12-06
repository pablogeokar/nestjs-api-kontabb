import type { CfopResolvido } from './cfop.service';
import { unirMotivos } from './motivos-item-fiscal';
import {
  abrangenciaFromCodigo,
  ehCfopDevolucaoVenda,
} from './documento-fiscal-operacao';
import {
  bloqueioRevisaoCfop,
  dataEmissaoDaFila,
} from './revisao-cfop-elegibilidade';

/**
 * Reaplicação de decisões de CFOP a itens futuros equivalentes: regras puras,
 * usadas na persistência (importação e DF-e) e no plano do reprocessamento,
 * para que todos os canais cheguem ao mesmo resultado.
 */

export type ModoDecisaoFutura = 'SUGERIR' | 'AUTOMATICO';

export interface VersaoDecisaoFutura {
  id: string;
  grupoId: string;
  versao: number;
  clienteId: string;
  contraparteCnpjCpf: string;
  codigoProduto: string;
  ncm: string;
  cfopXml: string;
  tipoOperacao: string;
  cstIcmsOrigem: string | null;
  csosnOrigem: string | null;
  cfopDestino: string;
  modo: string;
  dataInicio: string;
  ativadaEm: Date;
  encerradaEm: Date | null;
}

export interface ItemParaDecisao {
  codigoProduto: string;
  ncm: string | null;
  cfopXml: string | null;
  tipoOperacao: string;
  cstIcms: string | null;
  csosnIcms: string | null;
  revisaoNecessaria: boolean;
  motivos: readonly string[];
}

export interface DocumentoParaDecisao {
  clienteId: string;
  modelo: string;
  situacao: string;
  xmlLeituraStatus: string | null;
  contraparteCnpjCpf: string | null;
  /** Primeira entrada no acervo (`documentos_fiscais.criado_em`). */
  primeiraEntradaEm: Date;
  dataEmissaoFiscal: string | null;
  dataEmissao: Date | null;
}

export interface CfopCatalogo {
  ativo: boolean;
  tipoOperacao: string;
  abrangencia: string;
}

/** Contraparte do declarante, na mesma regra de `contraparteEhEmitente`. */
export function contraparteDoDocumento(doc: {
  tipoOperacaoEscriturada: string | null;
  modelo: string;
  tpNfXml: string | null;
  emitenteCnpjCpf: string | null;
  destinatarioCnpjCpf: string | null;
}): string | null {
  const ehEmitente =
    doc.tipoOperacaoEscriturada === 'ENTRADA' ||
    (doc.modelo === '55' && doc.tpNfXml === '0');
  return (
    (ehEmitente ? doc.emitenteCnpjCpf : doc.destinatarioCnpjCpf)?.trim() || null
  );
}

export interface CriteriosDecisaoFutura {
  contraparteCnpjCpf: string;
  codigoProduto: string;
  ncm: string;
  cfopXml: string;
  tipoOperacao: 'ENTRADA' | 'SAIDA';
  cstIcmsOrigem: string | null;
  csosnOrigem: string | null;
}

/**
 * Critérios de equivalência a partir de um item corrigido. Devolve o que
 * falta quando a identidade está incompleta: sem esses fatos, CFOP e NCM
 * iguais não bastam para reaplicar a decisão.
 */
export function criteriosDoItem(
  item: Omit<ItemParaDecisao, 'revisaoNecessaria' | 'motivos'>,
  contraparteCnpjCpf: string | null,
):
  | {
      ok: true;
      criterios: CriteriosDecisaoFutura;
      podeAutomatico: boolean;
      avisos: string[];
    }
  | { ok: false; faltam: string[] } {
  const faltam: string[] = [];
  if (!contraparteCnpjCpf) faltam.push('contraparte');
  if (!item.codigoProduto?.trim()) faltam.push('código do produto');
  if (!item.ncm || !/^\d{8}$/.test(item.ncm)) faltam.push('NCM');
  if (!item.cfopXml || !/^[1-7]\d{3}$/.test(item.cfopXml))
    faltam.push('CFOP do XML');
  if (item.tipoOperacao !== 'ENTRADA' && item.tipoOperacao !== 'SAIDA')
    faltam.push('sentido da operação');
  if (faltam.length) return { ok: false, faltam };
  const avisos: string[] = [];
  // A devolução depende da compra referenciada de cada nota.
  const devolucao = ehCfopDevolucaoVenda(item.cfopXml!);
  if (devolucao)
    avisos.push(
      'Devolução: o CFOP depende da compra referenciada de cada nota; só é possível sugerir.',
    );
  return {
    ok: true,
    podeAutomatico: !devolucao,
    avisos,
    criterios: {
      contraparteCnpjCpf: contraparteCnpjCpf!,
      codigoProduto: item.codigoProduto,
      ncm: item.ncm!,
      cfopXml: item.cfopXml!,
      tipoOperacao: item.tipoOperacao as 'ENTRADA' | 'SAIDA',
      cstIcmsOrigem: item.cstIcms ?? null,
      csosnOrigem: item.csosnIcms ?? null,
    },
  };
}

/** O item tem exatamente os fatos que a versão exige? */
export function itemAtendeCriterios(
  versao: VersaoDecisaoFutura,
  item: Omit<ItemParaDecisao, 'revisaoNecessaria' | 'motivos'>,
  contraparteCnpjCpf: string | null,
) {
  return (
    versao.contraparteCnpjCpf === contraparteCnpjCpf &&
    versao.codigoProduto === item.codigoProduto &&
    versao.ncm === item.ncm &&
    versao.cfopXml === item.cfopXml &&
    versao.tipoOperacao === item.tipoOperacao &&
    (versao.cstIcmsOrigem ?? null) === (item.cstIcms ?? null) &&
    (versao.csosnOrigem ?? null) === (item.csosnIcms ?? null)
  );
}

/**
 * A versão alcança o documento? Prospectiva: primeira entrada no acervo
 * dentro da janela da versão e emissão fiscal a partir da data de início.
 */
export function documentoNaVigencia(
  versao: Pick<VersaoDecisaoFutura, 'ativadaEm' | 'encerradaEm' | 'dataInicio'>,
  doc: Pick<
    DocumentoParaDecisao,
    'primeiraEntradaEm' | 'dataEmissaoFiscal' | 'dataEmissao'
  >,
) {
  const emissao = dataEmissaoDaFila(doc.dataEmissaoFiscal, doc.dataEmissao);
  return (
    emissao !== null &&
    emissao >= versao.dataInicio &&
    doc.primeiraEntradaEm.getTime() >= versao.ativadaEm.getTime() &&
    (versao.encerradaEm === null ||
      doc.primeiraEntradaEm.getTime() < versao.encerradaEm.getTime())
  );
}

export type ResultadoDecisaoFutura =
  | { tipo: 'NENHUMA' }
  | { tipo: 'CONFLITO'; versoes: VersaoDecisaoFutura[] }
  | { tipo: 'SUGERIR'; versao: VersaoDecisaoFutura; motivo: string | null }
  | { tipo: 'AUTOMATICO'; versao: VersaoDecisaoFutura };

/**
 * Contribuição das decisões futuras para um item. Só age sobre item ainda
 * pendente e elegível pela política da fila: decisões manuais e classificações
 * conclusivas não são tocadas. No modo automático, o destino é validado no
 * catálogo (ativo, sentido e abrangência) no momento da execução.
 */
export function decidirPorDecisoesFuturas(
  item: ItemParaDecisao,
  doc: DocumentoParaDecisao,
  versoes: readonly VersaoDecisaoFutura[],
  catalogo: ReadonlyMap<string, CfopCatalogo>,
): ResultadoDecisaoFutura {
  if (!item.revisaoNecessaria) return { tipo: 'NENHUMA' };
  if (
    bloqueioRevisaoCfop({
      modelo: doc.modelo,
      situacao: doc.situacao,
      xmlLeituraStatus: doc.xmlLeituraStatus,
      cfopRevisaoNecessaria: item.revisaoNecessaria,
      motivos: item.motivos,
    }) !== null
  )
    return { tipo: 'NENHUMA' };
  const aplicaveis = versoes.filter(
    (v) =>
      v.clienteId === doc.clienteId &&
      itemAtendeCriterios(v, item, doc.contraparteCnpjCpf) &&
      documentoNaVigencia(v, doc),
  );
  if (aplicaveis.length === 0) return { tipo: 'NENHUMA' };
  if (new Set(aplicaveis.map((v) => v.cfopDestino)).size > 1)
    return { tipo: 'CONFLITO', versoes: aplicaveis };
  const versao = [...aplicaveis].sort(
    (a, b) => b.ativadaEm.getTime() - a.ativadaEm.getTime(),
  )[0];
  const destino = catalogo.get(versao.cfopDestino);
  if (
    !destino?.ativo ||
    destino.tipoOperacao !== item.tipoOperacao ||
    (item.cfopXml &&
      abrangenciaFromCodigo(item.cfopXml) !== destino.abrangencia)
  )
    return { tipo: 'NENHUMA' };
  if (versao.modo !== 'AUTOMATICO')
    return { tipo: 'SUGERIR', versao, motivo: null };
  if (item.motivos.includes('REGRA_CONFLITANTE'))
    return {
      tipo: 'SUGERIR',
      versao,
      motivo:
        'Há regras em conflito para o item; a decisão fica como sugestão.',
    };
  if (item.cfopXml && ehCfopDevolucaoVenda(item.cfopXml))
    return {
      tipo: 'SUGERIR',
      versao,
      motivo:
        'Devolução depende da compra referenciada; a decisão fica como sugestão.',
    };
  return { tipo: 'AUTOMATICO', versao };
}

export function motivoResolucaoDecisaoFutura(versao: VersaoDecisaoFutura) {
  return `CFOP reaplicado pela decisão futura (versão ${versao.versao}) confirmada pela equipe fiscal.`;
}

/**
 * Resolução do item depois da contribuição das decisões futuras, para o plano
 * do reprocessamento (mesma regra de `aplicarDecisoesFuturasNoDocumento`).
 */
export function comDecisaoFutura(
  resolvido: CfopResolvido,
  item: ItemParaDecisao,
  doc: DocumentoParaDecisao,
  versoes: readonly VersaoDecisaoFutura[],
  catalogo: ReadonlyMap<string, CfopCatalogo>,
): CfopResolvido {
  if (versoes.length === 0) return resolvido;
  const decisao = decidirPorDecisoesFuturas(item, doc, versoes, catalogo);
  if (decisao.tipo === 'AUTOMATICO')
    return {
      cfop: decisao.versao.cfopDestino,
      revisaoNecessaria: false,
      origemResolucao: 'DECISAO_FUTURA',
      motivoResolucao: motivoResolucaoDecisaoFutura(decisao.versao),
      motivosRevisao: [],
      classificacao: resolvido.classificacao,
      decisaoFuturaId: decisao.versao.id,
    };
  if (decisao.tipo === 'SUGERIR')
    return {
      ...resolvido,
      cfopSugerido: decisao.versao.cfopDestino,
      decisaoFuturaId: decisao.versao.id,
    };
  if (decisao.tipo === 'CONFLITO')
    return {
      ...resolvido,
      motivosRevisao: unirMotivos(resolvido.motivosRevisao, [
        'REGRA_CONFLITANTE',
      ]),
    };
  return resolvido;
}
