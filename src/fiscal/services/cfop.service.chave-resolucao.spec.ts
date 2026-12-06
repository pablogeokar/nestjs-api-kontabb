import { chaveDeResolucao } from './cfop.service';

const base = {
  clienteId: 'c1',
  cfopXml: '5102',
  tipoOperacaoEscriturada: 'ENTRADA' as const,
  ncm: '84713012',
  codigoProduto: 'A',
  descricao: 'Produto',
  destinacaoMercadoria: null,
  emitenteCnpjCpf: '98765432000110',
  emitenteUf: 'SP',
  cstIcmsXml: '00',
  csosnXml: null,
  compraReferenciada: null,
};

describe('chaveDeResolucao', () => {
  it('itens com o mesmo contexto compartilham a decisão, independente do id e do cache', () => {
    expect(
      chaveDeResolucao({ ...base, itemId: 'i1', perfilCache: new Map() }),
    ).toBe(chaveDeResolucao({ ...base, itemId: 'i2' }));
  });

  it('não depende da ordem dos campos', () => {
    const invertido = Object.fromEntries(
      Object.entries(base).reverse(),
    ) as typeof base;
    expect(chaveDeResolucao(invertido)).toBe(chaveDeResolucao(base));
  });

  it('ausente e nulo são o mesmo contexto', () => {
    const { csosnXml: _c, ...semCsosn } = base;
    void _c;
    expect(chaveDeResolucao(semCsosn)).toBe(chaveDeResolucao(base));
  });

  it.each(Object.keys(base).filter((k) => k !== 'clienteId'))(
    'qualquer parâmetro da decisão separa a chave: %s',
    (campo) => {
      const alterado = {
        ...base,
        [campo]:
          campo === 'compraReferenciada'
            ? { cfop: '1403', destinacaoSugerida: null }
            : campo === 'tipoOperacaoEscriturada'
              ? 'SAIDA'
              : campo === 'destinacaoMercadoria'
                ? 'USO_CONSUMO'
                : 'X',
      };
      expect(chaveDeResolucao(alterado as typeof base)).not.toBe(
        chaveDeResolucao(base),
      );
    },
  );
});
