import { BadRequestException } from '@nestjs/common';
import type {
  PreferenciaServicoDto,
  RevisaoSimplesDto,
} from '../dto/simples-nacional.dto';
import {
  servicoMemorizavel,
  type classificarServicoSimples,
  type RegraServico,
} from './simples-servicos';

type Servico = ReturnType<typeof classificarServicoSimples>;

export interface RegraAprendida {
  competenciaOrigem: string;
  tratamento: RegraServico;
  fundamento: string;
}

export interface PreferenciaServico {
  identidade: string;
  regra: RegraAprendida | null;
}

// O cliente é delimitado na consulta. Valor, documento, competência e
// resultado do Fator R não fazem parte da identidade do serviço.
export function identidadeServico({ nacional, nbs, item, cnae }: Servico) {
  return JSON.stringify([nacional, nbs, item, cnae]);
}

export function registrarPreferencia(
  pedido: PreferenciaServicoDto,
  competencia: string,
  servicos: (Servico & { chave: string; revisao: RevisaoSimplesDto | null })[],
): PreferenciaServico {
  const nota = servicos.find((s) => s.chave === pedido.chave);
  if (!nota?.revisao || !servicoMemorizavel(nota))
    throw new BadRequestException(
      'Selecione uma NFS-e revisada com identificação válida do serviço para salvar a regra.',
    );
  return {
    identidade: identidadeServico(nota),
    regra:
      pedido.acao === 'REMOVER'
        ? null
        : {
            competenciaOrigem: competencia,
            tratamento: nota.regra,
            fundamento: nota.revisao.fundamento,
          },
  };
}
