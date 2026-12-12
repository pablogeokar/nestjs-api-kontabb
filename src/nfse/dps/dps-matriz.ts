import type { DpsDados } from './dps-dados';

export interface PendenciaDps {
  codigo: string;
  campo: string;
  mensagem: string;
}

/**
 * Obrigatoriedade do grupo IBS/CBS adotada pelo Kontabb, por perfil e
 * competência. Mais restritiva que a validação técnica do ambiente: exige o
 * grupo a partir da data de obrigatoriedade mesmo quando a omissão ainda
 * passaria. Fontes: Ato Conjunto RFB/CGIBS 4/2026 alterado pelo Ato Conjunto
 * 7 (11/11/2026). Datas a confirmar com a contabilidade antes da ativação.
 */
export const OBRIGATORIEDADE_IBSCBS: Readonly<
  Record<DpsDados['prestador']['perfilFiscal'], string | null>
> = {
  REGULAR: '2026-10-01',
  SIMPLES_ME_EPP: '2027-01-01',
  // MEI tem regra própria ainda não modelada: grupo opcional.
  MEI: null,
};

/**
 * Matriz de capacidades do piloto. Qualquer combinação fora dela bloqueia a
 * transmissão com pendência explicada.
 */
export function avaliarMatrizPiloto(dados: DpsDados): PendenciaDps[] {
  const p: PendenciaDps[] = [];
  const add = (codigo: string, campo: string, mensagem: string) =>
    p.push({ codigo, campo, mensagem });

  if (dados.prestador.perfilFiscal === 'REGULAR') {
    add(
      'NFSE_PERFIL_SEM_COBERTURA',
      'prestador.perfilFiscal',
      'O regime regular ainda não faz parte do piloto.',
    );
  }
  if (
    dados.prestador.perfilFiscal === 'SIMPLES_ME_EPP' &&
    !dados.prestador.regimeApuracaoSn
  ) {
    add(
      'NFSE_CONFIGURACAO_INCOMPLETA',
      'prestador.regimeApuracaoSn',
      'Informe o regime de apuração do Simples Nacional na configuração.',
    );
  }
  if (!/^\d{14}$/.test(dados.prestador.cnpj)) {
    add(
      'NFSE_PERFIL_SEM_COBERTURA',
      'prestador.cnpj',
      'O piloto atende prestador com CNPJ numérico.',
    );
  }
  if (
    dados.prestador.inscricaoMunicipal &&
    dados.prestador.inscricaoMunicipal.length > 15
  ) {
    add(
      'NFSE_CONFIGURACAO_INCOMPLETA',
      'prestador.inscricaoMunicipal',
      'A inscrição municipal deve ter até 15 caracteres.',
    );
  }
  if (dados.valores.aliquotaIss !== null) {
    const aliquota = Number(dados.valores.aliquotaIss);
    if (!(aliquota >= 0 && aliquota < 10)) {
      add(
        'NFSE_VALIDACAO',
        'valores.aliquotaIss',
        'A alíquota do ISS deve ser menor que 10%.',
      );
    }
  }
  const inicio = OBRIGATORIEDADE_IBSCBS[dados.prestador.perfilFiscal];
  if (inicio && dados.competencia >= inicio && !dados.ibscbs) {
    add(
      'NFSE_IBSCBS_OBRIGATORIO',
      'servico.ibscbs',
      'Para esta competência, o serviço precisa da classificação IBS/CBS (CST e cClassTrib).',
    );
  }
  if (dados.ibscbs && !dados.ibscbs.cIndOp) {
    add(
      'NFSE_IBSCBS_INCOMPLETO',
      'servico.ibscbs.cIndOp',
      'Informe o indicador da operação (cIndOp) do serviço.',
    );
  }
  if (dados.tomador.nome.length > 150) {
    add(
      'NFSE_VALIDACAO',
      'tomador.nome',
      'Nome do tomador até 150 caracteres.',
    );
  }
  return p;
}
