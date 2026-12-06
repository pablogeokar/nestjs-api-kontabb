import {
  camposContratoItem,
  ehMotivoItemFiscal,
  MOTIVOS_ITEM_FISCAL,
  motivoDeAvisoNaImportacao,
  situacaoDoItem,
  unirMotivos,
} from './motivos-item-fiscal';

describe('contrato de motivos do item', () => {
  it('mantém os códigos estáveis exigidos pelo contrato', () => {
    // Lista completa e na ordem do catálogo. Mudou? Atualize também
    // web/components/fiscal/motivos-revisao.ts e o teste do frontend
    // (docs/fiscal-escrituracao-inteligente.md, "Catálogo de motivos").
    expect([...MOTIVOS_ITEM_FISCAL]).toEqual([
      'SENTIDO_INDETERMINADO',
      'XML_INDISPONIVEL',
      'XML_DIVERGENTE',
      'REFERENCIA_PENDENTE',
      'DESTINACAO_AMBIGUA',
      'REGRA_INATIVA',
      'REGRA_CONFLITANTE',
      'DECISAO_MANUAL_INCOMPATIVEL',
      'CLASSIFICACAO_PENDENTE',
      'CFOP_NAO_CADASTRADO',
      'CFOP_DESTINO_NAO_CADASTRADO',
      'CFOP_SAIDA_PENDENTE',
    ]);
    expect(ehMotivoItemFiscal('REGRA_CONFLITANTE')).toBe(true);
    expect(ehMotivoItemFiscal('qualquer')).toBe(false);
  });

  it('une motivos sem duplicar, em ordem estável do catálogo', () => {
    expect(
      unirMotivos(['REGRA_INATIVA', 'SENTIDO_INDETERMINADO'], undefined, [
        'REGRA_INATIVA',
      ]),
    ).toEqual(['SENTIDO_INDETERMINADO', 'REGRA_INATIVA']);
  });

  it('só grava sugestão e motivos quando o item está em revisão', () => {
    expect(
      camposContratoItem({
        revisaoNecessaria: true,
        cfopSugerido: '1403',
        motivosRevisao: ['DESTINACAO_AMBIGUA'],
      }),
    ).toEqual({
      cfopSugerido: '1403',
      cfopMotivosRevisao: ['DESTINACAO_AMBIGUA'],
    });
    expect(
      camposContratoItem({
        revisaoNecessaria: false,
        cfopSugerido: '1403',
        motivosRevisao: ['DESTINACAO_AMBIGUA'],
      }),
    ).toEqual({ cfopSugerido: null, cfopMotivosRevisao: [] });
  });

  it('situação do item não promove legado a definitivo', () => {
    const base = {
      cfopRevisaoNecessaria: false,
      cfopManual: false,
      cfopOrigemResolucao: 'GLOBAL',
    };
    expect(situacaoDoItem(base)).toBe('DEFINITIVO');
    expect(situacaoDoItem({ ...base, cfopOrigemResolucao: null })).toBe(
      'LEGADO',
    );
    expect(situacaoDoItem({ ...base, cfopManual: true })).toBe('MANUAL');
    expect(situacaoDoItem({ ...base, cfopRevisaoNecessaria: true })).toBe(
      'REVISAO',
    );
  });
  it('o aviso da importação sai da lista de motivos, pelo mais prioritário', () => {
    expect(
      motivoDeAvisoNaImportacao([
        'SENTIDO_INDETERMINADO',
        'CFOP_DESTINO_NAO_CADASTRADO',
      ]),
    ).toBe('CFOP_DESTINO_NAO_CADASTRADO');
    expect(
      motivoDeAvisoNaImportacao(['REFERENCIA_PENDENTE', 'CFOP_SAIDA_PENDENTE']),
    ).toBe('CFOP_SAIDA_PENDENTE');
    expect(motivoDeAvisoNaImportacao(['CLASSIFICACAO_PENDENTE'])).toBeNull();
    expect(motivoDeAvisoNaImportacao(undefined)).toBeNull();
  });
});
