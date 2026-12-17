import { classificarServicoSimples } from './simples-servicos';
import { segregacaoMercadoriaSimples } from './simples-receita';

describe('classificação por serviço efetivo', () => {
  it.each([
    ['17.19.01', '1.1302.21.00', 'ANEXO_III'],
    ['170202', '118064000', 'ANEXO_III'],
    ['170205', '114110000', 'FATOR_R'],
    ['100501', '110012100', 'ANEXO_III'],
    ['100501', '102010000', 'FATOR_R'],
    ['041601', '123019800', 'FATOR_R'],
    ['010601', '115011000', 'FATOR_R'],
    ['070201', '101011100', 'ANEXO_IV'],
    ['171401', null, 'ANEXO_IV'],
    ['070106', null, 'ANEXO_IV'],
    ['070104', null, 'FATOR_R'],
    ['060401', '122051200', 'FATOR_R'],
    ['080201', '122051300', 'ANEXO_III'],
  ])(
    '%s + %s → %s apesar do CNAE amplo',
    (codigoTributacaoNacional, codigoNbs, regra) => {
      expect(
        classificarServicoSimples({
          codigoTributacaoNacional,
          codigoNbs,
          itemListaServico: null,
          cnae: '6920601',
        }),
      ).toMatchObject({ regra, alerta: null });
    },
  );
  it.each([
    ['170202', '114110000', '17.02'],
    ['170205', '118064000', '1702'],
    ['170205', '123019800', '1702'],
    ['170205', '000000000', '1702'],
    ['170205', '114110000', '01.01'],
    ['999999', null, null],
    [null, null, '17.02'],
    [null, '114110000', '04.16'],
    [null, null, null],
    ['070501', '101073000', '07.05'],
  ])(
    'revisa %s %s %s',
    (codigoTributacaoNacional, codigoNbs, itemListaServico) => {
      expect(
        classificarServicoSimples({
          codigoTributacaoNacional,
          codigoNbs,
          itemListaServico,
          cnae: null,
        }).alerta,
      ).toBeTruthy();
    },
  );
});

describe('indícios de isenção no XML', () => {
  it.each([
    ['103', null, true],
    ['203', null, true],
    [null, '040', true],
    [null, '40', true],
    [null, '30', true],
    ['300', null, false],
    ['400', null, false],
    ['500', '40', false],
    [null, '41', false],
    ['102', null, false],
  ])('%s / %s', (csosn, cstIcms, esperado) => {
    expect(
      Boolean(
        segregacaoMercadoriaSimples('5102', {
          csosn,
          cstIcms,
          codigoBeneficioFiscal: 'BA000',
          cstPis: null,
          cstCofins: null,
        }).indicio,
      ),
    ).toBe(esperado);
  });
});
