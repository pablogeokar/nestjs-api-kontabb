import type { CfopResolvido } from './cfop.service';

/**
 * Colunas de efeito da regra fiscal gravadas no item (ver
 * `documentos_fiscais_itens.regra_*`).
 *
 * Só uma REGRA explícita (de cliente ou global) deixa efeito persistido. Os
 * demais caminhos (equivalência, algoritmo, pendência, decisão manual) devolvem
 * `null` em tudo: seus booleans vêm de um padrão do catálogo ou de um default
 * "falso" que significa "desconhecido", e gravá-los como vedação cortaria
 * crédito legítimo. Um CFOP confirmado à mão também zera o efeito, porque a
 * decisão humana substitui a regra que existia antes.
 */
export interface EfeitoRegraItem {
  regraAplicadaId: string | null;
  regraApropriaCreditoIcms: boolean | null;
  regraApropriaCreditoIpi: boolean | null;
  regraExigeCiap: boolean | null;
  regraExigeDifalEntrada: boolean | null;
}

export const SEM_EFEITO_DE_REGRA: EfeitoRegraItem = {
  regraAplicadaId: null,
  regraApropriaCreditoIcms: null,
  regraApropriaCreditoIpi: null,
  regraExigeCiap: null,
  regraExigeDifalEntrada: null,
};

export function efeitoRegraDoItem(
  resolvido: Pick<
    CfopResolvido,
    | 'origemResolucao'
    | 'regraAplicadaId'
    | 'apropriaCreditoIcms'
    | 'apropriaCreditoIpi'
    | 'exigeCiap'
    | 'exigeDifalEntrada'
  >,
): EfeitoRegraItem {
  const porRegra =
    resolvido.origemResolucao === 'REGRA_CLIENTE' ||
    resolvido.origemResolucao === 'REGRA_GLOBAL';
  if (!porRegra || !resolvido.regraAplicadaId) return SEM_EFEITO_DE_REGRA;
  return {
    regraAplicadaId: resolvido.regraAplicadaId,
    regraApropriaCreditoIcms: resolvido.apropriaCreditoIcms ?? null,
    regraApropriaCreditoIpi: resolvido.apropriaCreditoIpi ?? null,
    regraExigeCiap: resolvido.exigeCiap ?? null,
    regraExigeDifalEntrada: resolvido.exigeDifalEntrada ?? null,
  };
}
