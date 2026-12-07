import {
  ambienteDaImplantacao,
  transmissaoGlobalAtiva,
  type NfseAmbiente,
} from '../nfse.constants';
import type { ContextoChamada } from './nfse-autorizador';

export type OperacaoSefin =
  | 'ENVIAR_DPS'
  | 'CONSULTAR_DPS'
  | 'OBTER_NFSE'
  | 'REGISTRAR_EVENTO'
  | 'CONSULTAR_EVENTO';

/**
 * Destinos oficiais por ambiente e versão. É a única fonte de URL: nada vem
 * de variável de ambiente, banco, requisição ou WEB. `basePath = null`
 * significa contrato ainda não publicado/homologado e bloqueia a chamada.
 */
export interface DestinoOficial {
  ambiente: 'HOMOLOGACAO' | 'PRODUCAO';
  versaoLeiaute: string;
  host: string;
  basePath: string | null;
  fonte: string;
}

export const DESTINOS_OFICIAIS: readonly DestinoOficial[] = [
  {
    ambiente: 'HOMOLOGACAO',
    versaoLeiaute: '1.02',
    host: 'sefin.producaorestrita.nfse.gov.br',
    // Novos endpoints da 1.02 anunciados para 07/12/2026; caminho pendente.
    basePath: null,
    fonte:
      'https://www.gov.br/nfse/pt-br/noticias/releases-1-2-e-3-da-nota-tecnica-009-entram-em-producao-em-07-de-dezembro',
  },
  {
    ambiente: 'PRODUCAO',
    versaoLeiaute: '1.02',
    host: 'sefin.nfse.gov.br',
    basePath: null,
    fonte:
      'https://www.gov.br/nfse/pt-br/noticias/releases-1-2-e-3-da-nota-tecnica-009-entram-em-producao-em-07-de-dezembro',
  },
];

/** tpAmb derivado somente do ambiente de implantação. */
export function tpAmbDoAmbiente(ambiente: NfseAmbiente): '1' | '2' {
  return ambiente === 'PRODUCAO' ? '1' : '2';
}

export class DestinoBloqueadoError extends Error {
  constructor(
    readonly codigo:
      | 'NFSE_AMBIENTE_DIVERGENTE'
      | 'NFSE_CONTRATO_PENDENTE'
      | 'NFSE_DESTINO_INVALIDO'
      | 'NFSE_TRANSMISSAO_DESLIGADA'
      | 'NFSE_CONFIRMACAO_REAL_AUSENTE'
      | 'NFSE_CREDENCIAL_DIVERGENTE'
      | 'NFSE_SIMULACAO_SEM_DESTINO',
    mensagem: string,
  ) {
    super(mensagem);
  }
}

/**
 * Barreira obrigatória antes de carregar conexão ou enviar bytes. Confere
 * implantação, comando, documento, credencial, versão e destino. Qualquer
 * divergência bloqueia sem chamar o transporte.
 */
export function resolverDestino(
  ctx: ContextoChamada,
  operacao: OperacaoSefin,
  caminho: string,
  ambienteAdaptador: NfseAmbiente,
): URL {
  // A implantação vem sempre da configuração confiável do processo, nunca do
  // chamador. Um adaptador de outro ambiente é recusado.
  const implantacao = ambienteDaImplantacao();
  if (ambienteAdaptador !== implantacao) {
    throw new DestinoBloqueadoError(
      'NFSE_AMBIENTE_DIVERGENTE',
      'Adaptador de outro ambiente para esta implantação.',
    );
  }
  if (implantacao === 'SIMULACAO') {
    throw new DestinoBloqueadoError(
      'NFSE_SIMULACAO_SEM_DESTINO',
      'Implantação de simulação não tem destino oficial.',
    );
  }
  if (
    ctx.ambienteComando !== implantacao ||
    ctx.ambienteDocumento !== implantacao
  ) {
    throw new DestinoBloqueadoError(
      'NFSE_AMBIENTE_DIVERGENTE',
      'Comando ou documento de outro ambiente.',
    );
  }
  if (ctx.credencial.ambiente !== implantacao) {
    throw new DestinoBloqueadoError(
      'NFSE_CREDENCIAL_DIVERGENTE',
      'Credencial carregada para outro ambiente.',
    );
  }
  const destino = DESTINOS_OFICIAIS.find(
    (d) => d.ambiente === implantacao && d.versaoLeiaute === ctx.versaoLeiaute,
  );
  if (!destino || destino.basePath === null) {
    throw new DestinoBloqueadoError(
      'NFSE_CONTRATO_PENDENTE',
      `Contrato da versão ${ctx.versaoLeiaute} ainda não fixado para ${implantacao}.`,
    );
  }
  // Eventos com efeito fiscal têm a mesma barreira do envio da DPS.
  if (
    implantacao === 'PRODUCAO' &&
    (operacao === 'ENVIAR_DPS' || operacao === 'REGISTRAR_EVENTO')
  ) {
    if (!transmissaoGlobalAtiva()) {
      throw new DestinoBloqueadoError(
        'NFSE_TRANSMISSAO_DESLIGADA',
        'A transmissão em produção está desligada.',
      );
    }
    if (!ctx.confirmacaoOperacaoReal) {
      throw new DestinoBloqueadoError(
        'NFSE_CONFIRMACAO_REAL_AUSENTE',
        'Envio real sem confirmação do usuário autorizado.',
      );
    }
  }
  if (!/^\/[A-Za-z0-9/_.-]*$/.test(caminho) || caminho.includes('..')) {
    throw new DestinoBloqueadoError(
      'NFSE_DESTINO_INVALIDO',
      'Caminho de destino inválido.',
    );
  }
  const url = new URL(`https://${destino.host}${destino.basePath}${caminho}`);
  if (
    url.protocol !== 'https:' ||
    url.host !== destino.host ||
    !url.pathname.startsWith(destino.basePath) ||
    url.username ||
    url.password
  ) {
    throw new DestinoBloqueadoError(
      'NFSE_DESTINO_INVALIDO',
      'Destino fora da lista oficial.',
    );
  }
  return url;
}

/** Conferência de inicialização: falha cedo com configuração incoerente. */
export function validarConfiguracaoNaInicializacao(): {
  ambiente: NfseAmbiente;
  avisos: string[];
} {
  const bruto = process.env.NFSE_AMBIENTE;
  const ambiente = ambienteDaImplantacao();
  const avisos: string[] = [];
  if (bruto !== undefined && bruto !== ambiente) {
    avisos.push(`NFSE_AMBIENTE="${bruto}" não reconhecido; usando SIMULACAO.`);
  }
  if (ambiente !== 'PRODUCAO' && transmissaoGlobalAtiva()) {
    avisos.push('NFSE_TRANSMISSAO_ATIVA ignorado fora de produção.');
  }
  return { ambiente, avisos };
}
