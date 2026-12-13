import {
  calendarioObrigacoes,
  competenciaBrToIso,
  competenciaIsoToBr,
  gerarJanelaCompetencias,
} from './obrigacoes-competencia';

describe('competências do mapa de obrigações', () => {
  it('converte os formatos usados pela API e pelo banco', () => {
    expect(competenciaIsoToBr('2026-12')).toBe('12/2026');
    expect(competenciaBrToIso('12/2026')).toBe('2026-12');
  });

  it('ordena a janela e atravessa dezembro', () => {
    expect(gerarJanelaCompetencias('2027-01', 3)).toEqual([
      {
        iso: '2026-11',
        br: '11/2026',
        dateDia1: '2026-11-01',
        mesNumero: 11,
        ano: 2026,
        label: 'Nov/26',
      },
      {
        iso: '2026-12',
        br: '12/2026',
        dateDia1: '2026-12-01',
        mesNumero: 12,
        ano: 2026,
        label: 'Dez/26',
      },
      {
        iso: '2027-01',
        br: '01/2027',
        dateDia1: '2027-01-01',
        mesNumero: 1,
        ano: 2027,
        label: 'Jan/27',
      },
    ]);
  });

  it('usa a virada de mês na Bahia', () => {
    const agora = new Date('2027-01-01T02:59:59Z');
    jest.useFakeTimers({ now: agora });
    try {
      expect(calendarioObrigacoes()).toEqual({
        hoje: '2026-12-31',
        mesCorrente: '2026-12',
        competenciaFechamento: '2026-11',
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
