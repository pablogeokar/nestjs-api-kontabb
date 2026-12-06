import { FiscalItensService } from './fiscal-itens.service';

type Resposta = {
  escrituracao: {
    cfop_sugerido: string | null;
    cfop_sugerido_origem: string | null;
    motivos_revisao: string[];
    situacao_item: string;
    revisao_necessaria: boolean;
  };
};

function resposta(item: Record<string, unknown>): Resposta['escrituracao'] {
  const service = Object.create(FiscalItensService.prototype) as {
    toItemResponse(row: unknown): Resposta;
  };
  return service.toItemResponse({
    item: {
      id: 'i1',
      documentoFiscalId: 'd1',
      clienteId: 'c1',
      numeroItem: 1,
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5405',
      cfop: '1949',
      cfopRevisaoNecessaria: true,
      cfopManual: false,
      cfopOrigemResolucao: 'PENDENTE_CLASSIFICACAO',
      cfopSugerido: null,
      cfopMotivosRevisao: [],
      destinacaoConfianca: null,
      criadoEm: new Date('2026-10-05T12:00:00Z'),
      atualizadoEm: new Date('2026-10-05T12:00:00Z'),
      ...item,
    },
    dataEmissao: new Date('2026-10-05T12:00:00Z'),
    chaveAcesso: 'x',
    modelo: '55',
  }).escrituracao;
}

describe('contrato de item: sugestão persistida e motivos estáveis', () => {
  it('expõe a sugestão persistida, sem reconstruir por troca de prefixo', () => {
    const r = resposta({
      cfopSugerido: '1403',
      cfopMotivosRevisao: ['DESTINACAO_AMBIGUA'],
    });
    expect(r).toMatchObject({
      cfop_sugerido: '1403',
      cfop_sugerido_origem: 'PERSISTIDO',
      motivos_revisao: ['DESTINACAO_AMBIGUA'],
      situacao_item: 'REVISAO',
    });
  });

  it('item com contrato gravado e sem sugestão não ganha sugestão derivada', () => {
    const r = resposta({
      cfopOrigemResolucao: 'ALGORITMO',
      cfopMotivosRevisao: ['REFERENCIA_PENDENTE'],
    });
    expect(r.cfop_sugerido).toBeNull();
    expect(r.cfop_sugerido_origem).toBeNull();
  });

  it('item legado em revisão mantém a sugestão derivada, identificada como tal', () => {
    const r = resposta({ cfopOrigemResolucao: 'ALGORITMO', cfopXml: '5102' });
    expect(r.cfop_sugerido).toBe('1102');
    expect(r.cfop_sugerido_origem).toBe('DERIVADO_LEGADO');
  });

  it('item definitivo, manual e legado têm situações distintas', () => {
    const base = {
      cfopRevisaoNecessaria: false,
      cfopOrigemResolucao: 'GLOBAL',
    };
    expect(resposta(base).situacao_item).toBe('DEFINITIVO');
    expect(resposta({ ...base, cfopManual: true }).situacao_item).toBe(
      'MANUAL',
    );
    expect(resposta({ ...base, cfopOrigemResolucao: null }).situacao_item).toBe(
      'LEGADO',
    );
  });
});
