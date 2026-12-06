import {
  criteriosDoItem,
  decidirPorDecisoesFuturas,
  documentoNaVigencia,
  type DocumentoParaDecisao,
  type ItemParaDecisao,
  type VersaoDecisaoFutura,
} from './decisao-cfop-futura';

const ativacao = new Date('2026-10-10T12:00:00Z');
const versao: VersaoDecisaoFutura = {
  id: 'v1',
  grupoId: 'g1',
  versao: 1,
  clienteId: 'c1',
  contraparteCnpjCpf: '12345678000195',
  codigoProduto: 'FONTE-12V',
  ncm: '85044010',
  cfopXml: '5102',
  tipoOperacao: 'ENTRADA',
  cstIcmsOrigem: '00',
  csosnOrigem: null,
  cfopDestino: '1102',
  modo: 'AUTOMATICO',
  dataInicio: '2026-10-01',
  ativadaEm: ativacao,
  encerradaEm: null,
};
const item: ItemParaDecisao = {
  codigoProduto: 'FONTE-12V',
  ncm: '85044010',
  cfopXml: '5102',
  tipoOperacao: 'ENTRADA',
  cstIcms: '00',
  csosnIcms: null,
  revisaoNecessaria: true,
  motivos: ['DESTINACAO_AMBIGUA'],
};
const doc: DocumentoParaDecisao = {
  clienteId: 'c1',
  modelo: '55',
  situacao: 'AUTORIZADA',
  xmlLeituraStatus: 'LIDO',
  contraparteCnpjCpf: '12345678000195',
  primeiraEntradaEm: new Date('2026-10-11T08:00:00Z'),
  dataEmissaoFiscal: '2026-10-11',
  dataEmissao: new Date('2026-10-11T08:00:00Z'),
};
const catalogo = new Map([
  ['1102', { ativo: true, tipoOperacao: 'ENTRADA', abrangencia: 'ESTADUAL' }],
  [
    '2102',
    { ativo: true, tipoOperacao: 'ENTRADA', abrangencia: 'INTERESTADUAL' },
  ],
  ['1556', { ativo: true, tipoOperacao: 'ENTRADA', abrangencia: 'ESTADUAL' }],
  ['5202', { ativo: true, tipoOperacao: 'SAIDA', abrangencia: 'ESTADUAL' }],
]);
const decidir = (
  i: Partial<ItemParaDecisao> = {},
  d: Partial<DocumentoParaDecisao> = {},
  v: VersaoDecisaoFutura[] = [versao],
) =>
  decidirPorDecisoesFuturas({ ...item, ...i }, { ...doc, ...d }, v, catalogo);

describe('decisões de CFOP reaplicadas a itens futuros', () => {
  it('completa automaticamente o item pendente equivalente de nota nova', () => {
    expect(decidir()).toMatchObject({
      tipo: 'AUTOMATICO',
      versao: { id: 'v1' },
    });
  });
  it('modo sugestão não decide: só sugere', () => {
    expect(decidir({}, {}, [{ ...versao, modo: 'SUGERIR' }])).toMatchObject({
      tipo: 'SUGERIR',
    });
  });
  it.each([
    [
      'outro produto com o mesmo CFOP e NCM',
      { codigoProduto: 'CARREGADOR' },
      {},
    ],
    ['outra contraparte', {}, { contraparteCnpjCpf: '11222333000181' }],
    ['outro CST de origem', { cstIcms: '60' }, {}],
    ['outro sentido', { tipoOperacao: 'SAIDA' }, {}],
    ['item já conclusivo', { revisaoNecessaria: false }, {}],
    ['sentido indeterminado', { motivos: ['SENTIDO_INDETERMINADO'] }, {}],
    ['referência pendente', { motivos: ['REFERENCIA_PENDENTE'] }, {}],
    ['nota cancelada', {}, { situacao: 'CANCELADA' }],
    ['outra empresa', {}, { clienteId: 'c2' }],
  ])('não aplica: %s', (_caso, i, d) => {
    expect(decidir(i, d)).toEqual({ tipo: 'NENHUMA' });
  });
  it('vigência prospectiva: primeira entrada na janela e emissão desde o início', () => {
    // Nota conhecida antes da ativação (inclusive resumo) é histórico.
    expect(
      documentoNaVigencia(versao, {
        ...doc,
        primeiraEntradaEm: new Date('2026-10-09T00:00:00Z'),
      }),
    ).toBe(false);
    // Nota antiga recebida depois da ativação.
    expect(
      documentoNaVigencia(versao, {
        ...doc,
        dataEmissaoFiscal: '2026-09-28',
      }),
    ).toBe(false);
    // Pausada: documentos depois do encerramento ficam de fora; os de antes, não.
    const pausada = {
      ...versao,
      encerradaEm: new Date('2026-10-20T00:00:00Z'),
    };
    expect(documentoNaVigencia(pausada, doc)).toBe(true);
    expect(
      documentoNaVigencia(pausada, {
        ...doc,
        primeiraEntradaEm: new Date('2026-10-21T00:00:00Z'),
      }),
    ).toBe(false);
  });
  it('duas decisões aplicáveis divergentes são conflito', () => {
    expect(
      decidir({}, {}, [versao, { ...versao, id: 'v2', cfopDestino: '1556' }]),
    ).toMatchObject({ tipo: 'CONFLITO' });
  });
  it('regra em conflito e devolução ficam como sugestão; destino inválido não age', () => {
    expect(decidir({ motivos: ['REGRA_CONFLITANTE'] })).toMatchObject({
      tipo: 'SUGERIR',
    });
    expect(
      decidir({ cfopXml: '1202', tipoOperacao: 'SAIDA' }, {}, [
        {
          ...versao,
          cfopXml: '1202',
          tipoOperacao: 'SAIDA',
          cfopDestino: '5202',
        },
      ]),
    ).toMatchObject({ tipo: 'SUGERIR' });
    expect(decidir({}, {}, [{ ...versao, cfopDestino: '2102' }])).toEqual({
      tipo: 'NENHUMA',
    });
  });
  it('identidade incompleta não vira critério; devolução só admite sugestão', () => {
    expect(criteriosDoItem({ ...item, ncm: null }, '123')).toEqual({
      ok: false,
      faltam: ['NCM'],
    });
    expect(criteriosDoItem(item, null)).toMatchObject({
      ok: false,
      faltam: ['contraparte'],
    });
    expect(
      criteriosDoItem(
        { ...item, cfopXml: '1202', tipoOperacao: 'SAIDA' },
        '123',
      ),
    ).toMatchObject({ ok: true, podeAutomatico: false });
  });
});
