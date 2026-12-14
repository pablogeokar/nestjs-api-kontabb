import { OBLIGATION_TYPE_LABELS } from '../common/types';

const GUIAS: Record<string, { prazo?: number; parcelamento?: true }> = {
  DAS: { prazo: 20 },
  FGTS: { prazo: 20 },
  DARF: { prazo: 20 },
  INSS: { prazo: 20 },
  ISS: { prazo: 20 },
  ICMS: { prazo: 20 },
  PIS: { prazo: 25 },
  COFINS: { prazo: 25 },
  CSLL: { prazo: 31 },
  IRPJ: { prazo: 31 },
  DAE: { prazo: 20 },
  'DAS-PARCSN': { prazo: 31, parcelamento: true },
  'DAS-PGFN': { prazo: 31, parcelamento: true },
  'PGFN-SISPAR': { prazo: 31, parcelamento: true },
  'TAXA-ASSISTENCIAL': { prazo: 20 },
  'DAS-COMPL': {},
  OUTROS: {},
};

const RH = [
  { codigo: 'FOLHA_MENSAL', label: 'Folha mensal', prazo: 5 },
  { codigo: 'FERIAS', label: 'Férias' },
  { codigo: 'RESCISAO', label: 'Rescisão' },
  { codigo: 'ADIANTAMENTO_13', label: 'Adiantamento do 13º' },
  { codigo: 'DECIMO_TERCEIRO_2', label: '2ª parcela do 13º' },
  { codigo: 'ADIANTAMENTO_SALARIAL', label: 'Adiantamento salarial' },
];

export const CATALOGO_OBRIGACOES = [
  ...Object.entries(GUIAS).map(([codigo, regra]) => ({
    categoria: 'GUIA',
    codigo,
    label:
      OBLIGATION_TYPE_LABELS[codigo as keyof typeof OBLIGATION_TYPE_LABELS],
    recorrente: regra.prazo !== undefined,
    prazo: regra.prazo ?? null,
    parcelamento: regra.parcelamento ?? false,
  })),
  ...RH.map(({ codigo, label, prazo }) => ({
    categoria: 'RH',
    codigo,
    label,
    recorrente: prazo !== undefined,
    prazo: prazo ?? null,
    parcelamento: false,
  })),
];

export const TIPOS_OBRIGACAO = CATALOGO_OBRIGACOES.map(({ codigo }) => codigo);
