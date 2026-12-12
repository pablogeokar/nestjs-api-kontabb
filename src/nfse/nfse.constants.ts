export const NFSE_AMBIENTES = ['SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO'] as const;
export type NfseAmbiente = (typeof NFSE_AMBIENTES)[number];

export const NFSE_PERFIS_FISCAIS = [
  'REGULAR',
  'SIMPLES_ME_EPP',
  'MEI',
] as const;
export type NfsePerfilFiscal = (typeof NFSE_PERFIS_FISCAIS)[number];

export const NFSE_RETENCOES_ISS = ['NAO_RETIDO', 'RETIDO_TOMADOR'] as const;
export type NfseRetencaoIss = (typeof NFSE_RETENCOES_ISS)[number];

/**
 * Ambiente fiscal vem somente da configuração confiável do servidor
 * (NFSE_AMBIENTE). Ausente ou desconhecido cai em SIMULACAO.
 */
export function ambienteDaImplantacao(): NfseAmbiente {
  const valor = process.env.NFSE_AMBIENTE;
  return valor === 'HOMOLOGACAO' || valor === 'PRODUCAO' ? valor : 'SIMULACAO';
}

/** Interruptor global de transmissão real (começa desligado). */
export function transmissaoGlobalAtiva(): boolean {
  return process.env.NFSE_TRANSMISSAO_ATIVA === 'true';
}
