import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { CfopResolvido } from './cfop.service';
import type { ParsedDocumentoFiscal } from './dfe-document.parser';
import { avaliarDocumentoPersistido } from './fiscal-aptidao-pos-reconciliacao';
import {
  integridadeParaLeituraFalha,
  type LeituraXmlArmazenado,
} from './leitura-xml-armazenado';

export interface FiltroReprocessamento {
  clienteId: string;
  documentoId?: string;
  dataInicio?: Date;
  dataFim?: Date;
}

/** Recusa intervalos inválidos antes de qualquer leitura. */
export function validarFiltro(filtro: FiltroReprocessamento) {
  for (const [nome, data] of [
    ['inicial', filtro.dataInicio],
    ['final', filtro.dataFim],
  ] as const)
    if (data && Number.isNaN(data.getTime()))
      throw new BadRequestException(`A data ${nome} é inválida.`);
  if (
    filtro.dataInicio &&
    filtro.dataFim &&
    filtro.dataInicio.getTime() > filtro.dataFim.getTime()
  )
    throw new BadRequestException(
      'A data inicial não pode ser posterior à data final.',
    );
}

/**
 * Identidade do plano: filtro + revisão de cada documento e item lidos +
 * decisão calculada para cada um. Muda se os dados mudarem, se uma regra ou
 * evidência mudar o resultado, ou se o XML passar a ser lido de outra forma.
 * Cada entrada é serializada uma vez; a ordem de leitura não afeta a versão.
 */
export function versaoDoPlano(
  filtro: FiltroReprocessamento,
  conteudo: unknown[],
): string {
  const hash = createHash('sha256').update(
    JSON.stringify([
      filtro.clienteId,
      filtro.documentoId ?? null,
      filtro.dataInicio?.toISOString() ?? null,
      filtro.dataFim?.toISOString() ?? null,
    ]),
  );
  for (const linha of conteudo.map((entrada) => JSON.stringify(entrada)).sort())
    hash.update('\n').update(linha);
  return hash.digest('hex').slice(0, 32);
}
export interface DocumentoDoPlano {
  id: string;
  chaveAcesso: string;
  modelo: string;
  numeroDocumento: string;
  situacao: string;
  manifestacaoStatus: string;
  escrituracaoStatus: string;
  integridadeStatus: string;
  quantidadeItensDeclaradaXml: number | null;
}

export interface ItemOriginalDoPlano {
  id: string;
  documentoFiscalId: string;
  numeroItem: number;
  cfop: string;
  cstIcms: string | null;
  csosnIcms: string | null;
  cfopRevisaoNecessaria: boolean;
  cfopMotivosRevisao: string[];
  cfopSugerido: string | null;
  tipoOperacaoEscriturada: string;
}

export interface DocumentoPreparadoDoPlano {
  documento: DocumentoDoPlano;
  tipoOperacao: string;
  tpNfXml: string;
  parsed: ParsedDocumentoFiscal | null;
  leitura: LeituraXmlArmazenado;
  itens: Array<{
    id: string;
    cstIcms: string | null;
    csosnIcms: string | null;
    resolvido: CfopResolvido;
  }>;
}

export interface PlanoParaResumo {
  versao: string;
  itens: ItemOriginalDoPlano[];
  documentosPreparados: DocumentoPreparadoDoPlano[];
  ctesPreparadas: unknown[];
  ctesComFalha: number;
}

/**
 * Aptidão que o documento terá depois de o reprocessamento gravar: projeta o
 * estado gravado (integridade, leitura do XML, itens) e aplica a mesma regra
 * de `reavaliarDocumentoPosReconciliacao`. A prévia usa esta projeção; a
 * aplicação grava e reavalia, chegando ao mesmo resultado.
 */
export function projetarAptidaoDocumento(preparado: DocumentoPreparadoDoPlano) {
  const { documento, parsed, leitura } = preparado;
  const integridadeStatus = parsed
    ? parsed.integridade.status === 'DIVERGENTE'
      ? 'DIVERGENTE'
      : 'OK'
    : leitura.estado === 'LIDO'
      ? documento.integridadeStatus
      : (integridadeParaLeituraFalha(leitura)?.integridadeStatus ??
        documento.integridadeStatus);
  return avaliarDocumentoPersistido({
    situacao: documento.situacao,
    manifestacaoStatus: documento.manifestacaoStatus,
    integridadeStatus,
    xmlLeituraStatus: leitura.estado,
    itensDeclarados: parsed
      ? parsed.quantidadeItensDeclarada
      : documento.quantidadeItensDeclaradaXml,
    itensPersistidos: preparado.itens.length,
    itensPendentes: preparado.itens.filter(
      (item) => item.resolvido.revisaoNecessaria,
    ).length,
  }).aptidao;
}
function mascarar(chave: string) {
  return chave.length > 12 ? `${chave.slice(0, 6)}…${chave.slice(-4)}` : '…';
}

const iguais = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((valor, i) => valor === b[i]);

export type TipoMudancaItem =
  'CFOP' | 'CST_CSOSN' | 'SENTIDO' | 'REVISAO' | 'MOTIVOS' | 'SUGESTAO';

/**
 * Mudanças que alteram a escrituração (o que vai para livros e EFD). As demais
 * (motivos e sugestão) só registram a explicação de uma revisão que já existia,
 * como no primeiro reprocessamento depois do contrato de motivos.
 */
const TIPOS_FISCAIS: ReadonlySet<TipoMudancaItem> = new Set([
  'CFOP',
  'CST_CSOSN',
  'SENTIDO',
  'REVISAO',
]);

/**
 * Resume o plano sem expor chaves completas, XML ou conteúdo de documentos.
 * Os documentos listados são só os que mudam, em ordem estável de chave.
 */
export function resumirPlano(
  filtro: FiltroReprocessamento & {
    pagina?: number;
    tamanhoPagina?: number;
    /** Lista só documentos com mudança fiscal (contagens e versão não mudam). */
    somenteFiscais?: boolean;
  },
  plano: PlanoParaResumo | { vazio: true; versao: string },
) {
  const pagina = Math.max(1, Math.floor(filtro.pagina ?? 1));
  const tamanho = Math.min(
    100,
    Math.max(1, Math.floor(filtro.tamanhoPagina ?? 25)),
  );
  const base = {
    versao: plano.versao,
    gerado_em: new Date().toISOString(),
    filtro: {
      cliente_id: filtro.clienteId,
      documento_id: filtro.documentoId ?? null,
      data_inicio: filtro.dataInicio?.toISOString() ?? null,
      data_fim: filtro.dataFim?.toISOString() ?? null,
      // O recorte é a data de emissão do documento, não a data fiscal da obrigação.
      data_filtrada: 'EMISSAO' as const,
      somente_fiscais: Boolean(filtro.somenteFiscais),
    },
  };
  if ('vazio' in plano && plano.vazio)
    return {
      ...base,
      contagens: contagensVazias(),
      motivos: {} as Record<string, number>,
      mudancas_por_tipo: {} as Record<string, number>,
      documentos: { pagina, tamanho_pagina: tamanho, total: 0, itens: [] },
    };
  const p = plano as PlanoParaResumo;
  const originais = new Map(p.itens.map((item) => [item.id, item]));
  const motivos: Record<string, number> = {};
  const porTipo: Record<string, number> = {};
  const contagens = contagensVazias();
  contagens.documentos_analisados =
    p.documentosPreparados.length + p.ctesPreparadas.length;
  contagens.ctes_analisados = p.ctesPreparadas.length;
  contagens.ctes_com_falha = p.ctesComFalha;
  const documentosMudados: Array<{
    fiscal: boolean;
    ordem: string;
    linha: unknown;
  }> = [];

  for (const preparado of p.documentosPreparados) {
    const itensAlterados: Array<Record<string, unknown>> = [];
    for (const item of preparado.itens) {
      const antes = originais.get(item.id);
      if (!antes) continue;
      contagens.itens_analisados += 1;
      const r = item.resolvido;
      const cstDepois = r.cstIcmsEscriturado
        ? r.cstIcmsEscriturado
        : r.csosnEscriturado
          ? null
          : antes.cstIcms;
      const csosnDepois = r.csosnEscriturado
        ? r.csosnEscriturado
        : r.cstIcmsEscriturado
          ? null
          : antes.csosnIcms;
      const motivosDepois = r.revisaoNecessaria
        ? [...(r.motivosRevisao ?? [])].sort()
        : [];
      const sugestaoDepois = r.revisaoNecessaria
        ? (r.cfopSugerido ?? null)
        : null;
      const tipos: TipoMudancaItem[] = [];
      if (r.cfop !== antes.cfop) tipos.push('CFOP');
      if (cstDepois !== antes.cstIcms || csosnDepois !== antes.csosnIcms)
        tipos.push('CST_CSOSN');
      if (preparado.tipoOperacao !== antes.tipoOperacaoEscriturada)
        tipos.push('SENTIDO');
      if (r.revisaoNecessaria !== antes.cfopRevisaoNecessaria)
        tipos.push('REVISAO');
      if (!iguais(motivosDepois, [...antes.cfopMotivosRevisao].sort()))
        tipos.push('MOTIVOS');
      if (sugestaoDepois !== antes.cfopSugerido) tipos.push('SUGESTAO');
      if (r.revisaoNecessaria) {
        contagens.itens_em_revisao_depois += 1;
        if (!antes.cfopRevisaoNecessaria) contagens.itens_novos_em_revisao += 1;
        for (const m of motivosDepois) motivos[m] = (motivos[m] ?? 0) + 1;
      }
      if (tipos.length === 0) {
        contagens.itens_inalterados += 1;
        continue;
      }
      contagens.itens_alterados += 1;
      const fiscal = tipos.some((t) => TIPOS_FISCAIS.has(t));
      if (fiscal) contagens.itens_com_mudanca_fiscal += 1;
      else contagens.itens_so_registro += 1;
      for (const t of tipos) porTipo[t] = (porTipo[t] ?? 0) + 1;
      itensAlterados.push({
        numero_item: antes.numeroItem,
        cfop_antes: antes.cfop,
        cfop_depois: r.cfop,
        revisao_antes: antes.cfopRevisaoNecessaria,
        revisao_depois: r.revisaoNecessaria,
        motivos_depois: motivosDepois,
        origem_depois: r.origemResolucao,
        sugestao_depois: sugestaoDepois,
        tipos_mudanca: tipos,
        mudanca_fiscal: fiscal,
      });
    }
    const aptidao = projetarAptidaoDocumento(preparado);
    if (aptidao.escrituracaoStatus === 'PENDENTE_REVISAO')
      contagens.documentos_pendentes_depois += 1;
    if (aptidao.motivos.includes('MANIFESTACAO_BLOQUEANTE'))
      contagens.documentos_bloqueados += 1;
    const estado = preparado.leitura.estado;
    if (estado === 'XML_INDISPONIVEL')
      contagens.documentos_com_xml_indisponivel += 1;
    if (estado === 'XML_MALFORMADO')
      contagens.documentos_com_xml_malformado += 1;
    if (estado === 'IDENTIDADE_DIVERGENTE')
      contagens.documentos_com_identidade_divergente += 1;
    const aptidaoMuda =
      aptidao.escrituracaoStatus !== preparado.documento.escrituracaoStatus;
    // Só documentos que mudam entram na lista. XML indisponível sem mudança
    // aparece apenas na contagem: num bucket sem os arquivos, listar todos
    // esconderia as mudanças reais.
    if (itensAlterados.length > 0 || aptidaoMuda) {
      contagens.documentos_alterados += 1;
      const itensFiscais = itensAlterados.filter(
        (i) => i.mudanca_fiscal,
      ).length;
      const mudancaFiscal = itensFiscais > 0 || aptidaoMuda;
      if (mudancaFiscal) contagens.documentos_com_mudanca_fiscal += 1;
      documentosMudados.push({
        fiscal: mudancaFiscal,
        ordem: preparado.documento.chaveAcesso,
        linha: {
          documento_id: preparado.documento.id,
          numero_documento: preparado.documento.numeroDocumento,
          modelo: preparado.documento.modelo,
          chave_mascarada: mascarar(preparado.documento.chaveAcesso),
          aptidao_antes: preparado.documento.escrituracaoStatus,
          aptidao_depois: aptidao.escrituracaoStatus,
          motivos_aptidao: aptidao.motivos,
          leitura_xml: estado,
          itens_alterados: itensAlterados.length,
          itens_com_mudanca_fiscal: itensFiscais,
          mudanca_fiscal: mudancaFiscal,
          // Mudanças fiscais primeiro dentro do documento.
          itens: [...itensAlterados].sort(
            (a, b) => Number(b.mudanca_fiscal) - Number(a.mudanca_fiscal),
          ),
        },
      });
    }
  }
  // Documentos com mudança fiscal primeiro; depois a ordem estável da chave.
  documentosMudados.sort((a, b) =>
    a.fiscal !== b.fiscal ? (a.fiscal ? -1 : 1) : a.ordem < b.ordem ? -1 : 1,
  );
  const listados = filtro.somenteFiscais
    ? documentosMudados.filter((d) => d.fiscal)
    : documentosMudados;
  const inicio = (pagina - 1) * tamanho;
  return {
    ...base,
    contagens,
    motivos,
    mudancas_por_tipo: porTipo,
    documentos: {
      pagina,
      tamanho_pagina: tamanho,
      total: listados.length,
      itens: listados.slice(inicio, inicio + tamanho).map((d) => d.linha),
    },
  };
}

function contagensVazias() {
  return {
    documentos_analisados: 0,
    itens_analisados: 0,
    itens_alterados: 0,
    itens_com_mudanca_fiscal: 0,
    itens_so_registro: 0,
    itens_inalterados: 0,
    itens_em_revisao_depois: 0,
    itens_novos_em_revisao: 0,
    documentos_alterados: 0,
    documentos_com_mudanca_fiscal: 0,
    documentos_pendentes_depois: 0,
    documentos_bloqueados: 0,
    documentos_com_xml_indisponivel: 0,
    documentos_com_xml_malformado: 0,
    documentos_com_identidade_divergente: 0,
    ctes_analisados: 0,
    ctes_com_falha: 0,
  };
}
