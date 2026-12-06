import { totalIcmsDocumentos } from './efd-icms-ipi.builder';

function documento(
  regraApropriaCreditoIcms: boolean | null,
  over: Record<string, unknown> = {},
) {
  return {
    row: { tipoOperacaoEscriturada: 'ENTRADA' },
    itens: [
      {
        row: {
          cfop: '1102',
          cstIcms: '00',
          csosnIcms: null,
          valorIcms: '18.00',
          valorCreditoIcmsSn: null,
          regraAplicadaId: regraApropriaCreditoIcms === null ? null : 'r1',
          regraApropriaCreditoIcms,
          ...over,
        },
      },
    ],
  } as never;
}

describe('crédito de ICMS na EFD com regra explícita gravada no item', () => {
  it('regra que veda o crédito zera o admitido apesar de CFOP 1102 e CST 00', () => {
    expect(totalIcmsDocumentos([documento(false)], 'ENTRADA')).toBe(0n);
  });

  it('regra que permite, e item sem regra, mantêm o crédito documental', () => {
    expect(totalIcmsDocumentos([documento(true)], 'ENTRADA')).toBe(1800n);
    expect(totalIcmsDocumentos([documento(null)], 'ENTRADA')).toBe(1800n);
  });

  it('a vedação por regra vale também para o crédito do Simples (CSOSN 101)', () => {
    const csosn = documento(false, {
      cstIcms: null,
      csosnIcms: '101',
      valorIcms: null,
      valorCreditoIcmsSn: '5.00',
    });
    expect(totalIcmsDocumentos([csosn], 'ENTRADA')).toBe(0n);
  });

  it('saída não é afetada pela regra de crédito', () => {
    const saida = {
      row: { tipoOperacaoEscriturada: 'SAIDA' },
      itens: [{ row: { valorIcms: '18.00', regraApropriaCreditoIcms: false } }],
    } as never;
    expect(totalIcmsDocumentos([saida], 'SAIDA')).toBe(1800n);
  });
});
