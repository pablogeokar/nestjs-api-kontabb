import { CfopService } from './cfop.service';

/**
 * Resultado pendente do motor de regras para item de entrada: o CFOP
 * escriturado provisório nunca fica com o código de saída do fornecedor.
 */
function servicoComMotor(avaliacao: Record<string, unknown>) {
  const ruleEngine = {
    evaluate: jest.fn().mockResolvedValue({
      apropriaCreditoIcms: false,
      apropriaCreditoIpi: false,
      exigeCiap: false,
      exigeDifalEntrada: false,
      ...avaliacao,
    }),
    evaluateManualCfop: jest.fn().mockResolvedValue(null),
  };
  return new CfopService({} as never, ruleEngine as never);
}

const pendenteComXml = (cfopXml: string) => ({
  cfopEscriturado: cfopXml,
  pendenteClassificacao: true,
  bloqueiaFallback: true,
  origemResolucao: 'PENDENTE_CLASSIFICACAO',
  motivoResolucao: 'Destinação não conclusiva.',
  motivosRevisao: ['DESTINACAO_AMBIGUA'],
  classificacao: {
    destinacao: null,
    confianca: 0.4,
    origem: 'INDETERMINADO',
    requerConfirmacao: true,
    justificativa: 'Histórico insuficiente.',
  },
});

describe('CFOP provisório de entrada pendente', () => {
  it.each([
    ['5102', '1949'],
    ['6102', '2949'],
    ['6101', '2949'],
    ['7101', '3949'],
  ])(
    'XML %s em entrada pendente vira o provisório %s, no sentido e na abrangência corretos',
    async (cfopXml, provisorio) => {
      const resolvido = await servicoComMotor(
        pendenteComXml(cfopXml),
      ).resolverCfopEquivalenteDetalhado({
        clienteId: 'c1',
        cfopXml,
        tipoOperacaoEscriturada: 'ENTRADA',
      });
      expect(resolvido).toMatchObject({
        cfop: provisorio,
        revisaoNecessaria: true,
        origemResolucao: 'PENDENTE_CLASSIFICACAO',
        motivosRevisao: ['DESTINACAO_AMBIGUA'],
      });
    },
  );

  it('o XML original continua disponível no item preparado', async () => {
    const { itens } = await servicoComMotor(
      pendenteComXml('6102'),
    ).prepararItensEscrituracao({
      clienteId: 'c1',
      clienteCnpjCpf: '12345678000195',
      emitenteCnpjCpf: '98765432000110',
      destinatarioCnpjCpf: '12345678000195',
      tpNfXml: '1',
      itens: [{ cfop: '6102', numeroItem: 1, codigoProduto: 'A' }],
    });
    expect(itens[0]).toMatchObject({
      cfopXml: '6102',
      cfop: '2949',
      cfopRevisaoNecessaria: true,
      tipoOperacaoEscriturada: 'ENTRADA',
    });
  });

  it('pendente que já está no sentido correto mantém o código do motor', async () => {
    const resolvido = await servicoComMotor({
      ...pendenteComXml('1102'),
      cfopEscriturado: '1102',
    }).resolverCfopEquivalenteDetalhado({
      clienteId: 'c1',
      cfopXml: '1102',
      tipoOperacaoEscriturada: 'ENTRADA',
    });
    expect(resolvido.cfop).toBe('1102');
  });

  it('decisão definitiva do motor não é tocada', async () => {
    const resolvido = await servicoComMotor({
      cfopEscriturado: '1403',
      pendenteClassificacao: false,
      origemResolucao: 'EQUIVALENCIA',
      motivoResolucao: 'Equivalência.',
    }).resolverCfopEquivalenteDetalhado({
      clienteId: 'c1',
      cfopXml: '5405',
      tipoOperacaoEscriturada: 'ENTRADA',
    });
    expect(resolvido).toMatchObject({ cfop: '1403', revisaoNecessaria: false });
  });
});
