import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type {
  PreferenciaMercadoriaDto,
  RevisaoSimplesDto,
} from '../dto/simples-nacional.dto';
import type { segregacaoMercadoriaSimples } from './simples-receita';

type Indicio = NonNullable<
  ReturnType<typeof segregacaoMercadoriaSimples>['indicio']
>;

export interface IsencaoAprendida {
  competenciaOrigem: string;
  tratamento: 'ICMS_ISENTO';
  fundamento: string;
}

export interface PreferenciaMercadoria {
  identidade: string;
  regra: IsencaoAprendida | null;
}

// Esta identidade não contém o valor mensal. O agrupamento das devoluções
// continua independente do CFOP para preservar a conciliação com as entradas.
export function chaveRegraMercadoria(
  clienteId: string,
  item: Indicio,
  uf: string | null,
  cfop: string | null,
  anexo: string,
  monofasico: boolean,
  regraEstadual: string | null,
) {
  if (
    !uf ||
    !cfop ||
    !/^[56]\d{3}$/.test(cfop) ||
    !item.produto.trim() ||
    !/^\d{8}$/.test(item.ncm) ||
    item.ncm === '00000000'
  )
    return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'ICMS_ISENTO',
        clienteId,
        uf,
        cfop,
        item.produto,
        item.ncm,
        item.beneficio,
        item.csosn,
        item.cst,
        anexo,
        monofasico,
        regraEstadual,
      ]),
    )
    .digest('hex');
}

export function registrarPreferenciaMercadoria(
  pedido: PreferenciaMercadoriaDto,
  competencia: string,
  mercadorias: {
    chave: string;
    chaveRegra?: string;
    revisao: RevisaoSimplesDto | null;
  }[],
): PreferenciaMercadoria {
  const item = mercadorias.find((m) => m.chave === pedido.chave);
  if (
    !item?.revisao ||
    !item.chaveRegra ||
    item.chaveRegra !== pedido.chaveRegra
  )
    throw new BadRequestException(
      'Confira o produto e os códigos fiscais na prévia antes de alterar a regra de ICMS.',
    );
  if (pedido.acao === 'SALVAR' && item.revisao.tratamento !== 'ICMS_ISENTO')
    throw new BadRequestException(
      'Só é possível memorizar uma isenção de ICMS confirmada.',
    );
  return {
    identidade: item.chaveRegra,
    regra:
      pedido.acao === 'REMOVER'
        ? null
        : {
            competenciaOrigem: competencia,
            tratamento: 'ICMS_ISENTO',
            fundamento: item.revisao.fundamento,
          },
  };
}
