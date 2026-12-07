import type { NfseAmbiente, NfsePerfilFiscal } from '../nfse.constants';

/**
 * Dados fiscais da DPS, independentes dos caminhos XML. Cada versão de
 * leiaute tem um serializador próprio que mapeia este DTO.
 */
export interface DpsDados {
  ambiente: Exclude<NfseAmbiente, 'SIMULACAO'> | 'SIMULACAO';
  versaoLeiaute: string;
  dpsId: string;
  /** ISO com offset, ex.: 2026-12-07T10:15:00-03:00 */
  dhEmi: string;
  verAplic: string;
  serie: string;
  numero: number;
  competencia: string;
  municipioEmissaoIbge: string;
  prestador: {
    cnpj: string;
    inscricaoMunicipal: string | null;
    perfilFiscal: NfsePerfilFiscal;
    regimeApuracaoSn: number | null;
  };
  tomador: {
    tipo: 'CPF' | 'CNPJ';
    documento: string;
    nome: string;
    email?: string;
  };
  servico: {
    localPrestacaoIbge: string;
    codigoTributacaoNacional: string;
    codigoTributacaoMunicipal: string | null;
    codigoNbs: string | null;
    descricao: string;
  };
  valores: {
    /** Decimal canônico com 2 casas, ex.: "1500.00" */
    valorServico: string;
    /** Percentual com 2 casas ou null */
    aliquotaIss: string | null;
    retencaoIss: 'NAO_RETIDO' | 'RETIDO_TOMADOR';
  };
  ibscbs: {
    cst: string;
    cClassTrib: string;
    cIndOp: string | null;
  } | null;
}
