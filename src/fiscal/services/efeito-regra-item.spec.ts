import { efeitoRegraDoItem, SEM_EFEITO_DE_REGRA } from './efeito-regra-item';

const regra = {
  regraAplicadaId: '11111111-1111-1111-1111-111111111111',
  apropriaCreditoIcms: false,
  apropriaCreditoIpi: false,
  exigeCiap: false,
  exigeDifalEntrada: true,
};

describe('efeitoRegraDoItem', () => {
  it.each(['REGRA_CLIENTE', 'REGRA_GLOBAL'] as const)(
    'grava o efeito quando a origem é %s',
    (origemResolucao) => {
      expect(efeitoRegraDoItem({ ...regra, origemResolucao })).toEqual({
        regraAplicadaId: regra.regraAplicadaId,
        regraApropriaCreditoIcms: false,
        regraApropriaCreditoIpi: false,
        regraExigeCiap: false,
        regraExigeDifalEntrada: true,
      });
    },
  );

  it.each([
    'EQUIVALENCIA',
    'ALGORITMO',
    'PENDENTE_CLASSIFICACAO',
    'FALLBACK',
    'MANUAL',
    'MANTIDO',
    'DESTINACAO_NCM',
  ] as const)(
    'não grava vedação derivada de origem %s (false significa desconhecido)',
    (origemResolucao) => {
      expect(efeitoRegraDoItem({ ...regra, origemResolucao })).toEqual(
        SEM_EFEITO_DE_REGRA,
      );
    },
  );

  it('sem identificador de regra não grava efeito', () => {
    expect(
      efeitoRegraDoItem({
        ...regra,
        regraAplicadaId: undefined,
        origemResolucao: 'REGRA_GLOBAL',
      }),
    ).toEqual(SEM_EFEITO_DE_REGRA);
  });
});
