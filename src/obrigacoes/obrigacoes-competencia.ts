import { getBahiaDate } from '../common/document-status';

export const COMPETENCIA_ISO = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

const MESES = [
  'Jan',
  'Fev',
  'Mar',
  'Abr',
  'Mai',
  'Jun',
  'Jul',
  'Ago',
  'Set',
  'Out',
  'Nov',
  'Dez',
];

export function competenciaIsoToBr(iso: string): string {
  const [ano, mes] = iso.split('-');
  return `${mes}/${ano}`;
}

export function competenciaBrToIso(br: string): string {
  const [mes, ano] = br.split('/');
  return `${ano}-${mes}`;
}

export function gerarJanelaCompetencias(
  fimIso: string,
  quantidadeMeses: number,
) {
  const [anoFim, mesFim] = fimIso.split('-').map(Number);
  const fim = anoFim * 12 + mesFim - 1;

  return Array.from({ length: Math.min(quantidadeMeses, fim - 11) }, (_, i) => {
    const indice = Math.max(12, fim - quantidadeMeses + 1) + i;
    const ano = Math.floor(indice / 12);
    const mesNumero = (indice % 12) + 1;
    const iso = `${String(ano).padStart(4, '0')}-${String(mesNumero).padStart(2, '0')}`;
    return {
      iso,
      br: competenciaIsoToBr(iso),
      dateDia1: `${iso}-01`,
      mesNumero,
      ano,
      label: `${MESES[mesNumero - 1]}/${iso.slice(2, 4)}`,
    };
  });
}

export function calendarioObrigacoes(hoje = getBahiaDate()) {
  const mesCorrente = hoje.slice(0, 7);
  const [competenciaFechamento] = gerarJanelaCompetencias(mesCorrente, 2);
  return {
    hoje,
    mesCorrente,
    competenciaFechamento: competenciaFechamento.iso,
  };
}
