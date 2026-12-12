import { perfilNfseNaCompetencia } from './nfse-perfil';

const linha = (inicio: string, fim: string | null, regime: string) => ({
  vigenciaInicio: inicio,
  vigenciaFim: fim,
  uf: 'BA',
  inscricaoEstadual: null,
  regimeTributario: regime,
  origem: 'ALTERACAO_CADASTRAL',
});

describe('perfilNfseNaCompetencia', () => {
  const historico = [
    linha('2025-01-01', '2026-06-30', 'LUCRO_PRESUMIDO'),
    linha('2026-07-01', null, 'SIMPLES_NACIONAL'),
  ];
  it('usa o regime vigente na competência, não o atual', () => {
    expect(
      perfilNfseNaCompetencia(
        historico,
        '2026-05-01',
        'SIMPLES_NACIONAL',
        false,
      ),
    ).toMatchObject({
      perfil: 'REGULAR',
      regimeCadastro: 'LUCRO_PRESUMIDO',
      fonte: 'HISTORICO',
      confianca: 'ALTA',
    });
    expect(
      perfilNfseNaCompetencia(
        historico,
        '2026-12-01',
        'SIMPLES_NACIONAL',
        false,
      ).perfil,
    ).toBe('SIMPLES_ME_EPP');
  });
  it('distingue MEI pela configuração somente dentro do Simples', () => {
    expect(
      perfilNfseNaCompetencia(historico, '2026-12-01', null, true).perfil,
    ).toBe('MEI');
    expect(
      perfilNfseNaCompetencia(historico, '2026-05-01', null, true).perfil,
    ).toBe('REGULAR');
  });
  it('cai no cadastro atual sem histórico e devolve null sem regime', () => {
    expect(
      perfilNfseNaCompetencia([], '2026-12-01', 'LUCRO_REAL', false),
    ).toMatchObject({
      perfil: 'REGULAR',
      fonte: 'CADASTRO_ATUAL_SEM_HISTORICO',
      confianca: 'BAIXA',
    });
    expect(
      perfilNfseNaCompetencia([], '2026-12-01', null, false).perfil,
    ).toBeNull();
  });
});
