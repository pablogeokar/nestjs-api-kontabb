import {
  perfilNaData,
  type FontePerfil,
  type PerfilFiscalLinha,
} from '../fiscal/services/estabelecimento-perfil';
import type { NfsePerfilFiscal } from './nfse.constants';

export interface PerfilNfseResolvido {
  perfil: NfsePerfilFiscal | null;
  regimeCadastro: string | null;
  fonte: FontePerfil;
  confianca: 'ALTA' | 'BAIXA';
}

/**
 * Perfil fiscal da NFS-e na competência, derivado do regime do cadastro
 * (histórico `clientes_perfis_fiscais`, com fallback no cadastro atual).
 * O cadastro não distingue MEI dentro do Simples: essa marca vem da
 * configuração do emissor. Regime ausente resulta em perfil null.
 */
export function perfilNfseNaCompetencia(
  historico: readonly PerfilFiscalLinha[],
  competencia: string,
  regimeAtual: string | null,
  optanteMei: boolean,
): PerfilNfseResolvido {
  const r = perfilNaData(historico, competencia, {
    uf: null,
    regimeTributario: regimeAtual,
  });
  const regime = r.regimeTributario;
  const perfil: NfsePerfilFiscal | null =
    regime === 'SIMPLES_NACIONAL'
      ? optanteMei
        ? 'MEI'
        : 'SIMPLES_ME_EPP'
      : regime === 'LUCRO_PRESUMIDO' || regime === 'LUCRO_REAL'
        ? 'REGULAR'
        : null;
  return {
    perfil,
    regimeCadastro: regime,
    fonte: r.fonte,
    confianca: r.confianca,
  };
}
