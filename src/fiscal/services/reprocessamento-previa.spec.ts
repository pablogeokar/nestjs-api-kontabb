import type { ParsedDocumentoFiscal } from './dfe-document.parser';
import type { LeituraXmlArmazenado } from './leitura-xml-armazenado';
import {
  type DocumentoPreparadoDoPlano,
  projetarAptidaoDocumento,
  versaoDoPlano,
} from './reprocessamento-previa';

function preparado(opcoes: {
  leitura: LeituraXmlArmazenado;
  integridadeAnterior?: string;
  manifestacaoStatus?: string;
  itensDeclaradosAnterior?: number | null;
  itensPendentes?: boolean[];
}): DocumentoPreparadoDoPlano {
  const pendentes = opcoes.itensPendentes ?? [false];
  return {
    documento: {
      id: 'doc-1',
      chaveAcesso: 'chave',
      modelo: '55',
      numeroDocumento: '1',
      situacao: 'AUTORIZADA',
      manifestacaoStatus: opcoes.manifestacaoStatus ?? 'SEM_MANIFESTACAO',
      escrituracaoStatus: 'ESCRITURADO',
      integridadeStatus: opcoes.integridadeAnterior ?? 'NAO_CONFERIDA',
      quantidadeItensDeclaradaXml: opcoes.itensDeclaradosAnterior ?? null,
    },
    tipoOperacao: 'ENTRADA',
    tpNfXml: '1',
    parsed: opcoes.leitura.estado === 'LIDO' ? opcoes.leitura.parsed : null,
    leitura: opcoes.leitura,
    itens: pendentes.map((revisaoNecessaria, i) => ({
      id: `item-${i + 1}`,
      cstIcms: null,
      csosnIcms: null,
      resolvido: {
        cfop: '1102',
        revisaoNecessaria,
        origemResolucao: 'GLOBAL',
      },
    })),
  };
}

function lido(
  status: 'OK' | 'DIVERGENTE',
  quantidadeItensDeclarada: number,
): LeituraXmlArmazenado {
  return {
    estado: 'LIDO',
    parsed: {
      integridade: { status, verificacoes: [], divergencias: [] },
      quantidadeItensDeclarada,
    } as unknown as ParsedDocumentoFiscal,
  };
}

describe('projetarAptidaoDocumento', () => {
  it('XML indisponível sem conferência anterior deixa o documento em revisão', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({ leitura: { estado: 'XML_INDISPONIVEL' } }),
      ).escrituracaoStatus,
    ).toBe('PENDENTE_REVISAO');
  });

  it('XML indisponível preserva a conferência anterior OK', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({
          leitura: { estado: 'XML_INDISPONIVEL' },
          integridadeAnterior: 'OK',
        }),
      ).escrituracaoStatus,
    ).toBe('ESCRITURADO');
  });

  it('XML malformado mantém em revisão mesmo com conferência anterior OK', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({
          leitura: { estado: 'XML_MALFORMADO' },
          integridadeAnterior: 'OK',
        }),
      ).motivos,
    ).toEqual(['INTEGRIDADE_NAO_CONFERIDA']);
  });

  it('XML de outra identidade marca a integridade como divergente', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({
          leitura: {
            estado: 'IDENTIDADE_DIVERGENTE',
            divergencias: [{ campo: 'chaveAcesso' }],
          },
          integridadeAnterior: 'OK',
        }),
      ).escrituracaoStatus,
    ).toBe('PENDENTE_REVISAO');
  });

  it('item pendente deixa o documento em revisão', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({ leitura: lido('OK', 2), itensPendentes: [false, true] }),
      ).motivos,
    ).toEqual(['ITEM_PENDENTE']);
  });

  it('XML lido e íntegro, com todos os itens, libera a escrituração', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({
          leitura: lido('OK', 1),
          integridadeAnterior: 'DIVERGENTE',
        }),
      ).escrituracaoStatus,
    ).toBe('ESCRITURADO');
  });

  it('quantidade de itens diferente da declarada no XML marca divergência', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({ leitura: lido('OK', 3), itensPendentes: [false, false] }),
      ).motivos,
    ).toEqual(['INTEGRIDADE_NAO_CONFERIDA']);
  });

  it('sem XML, a quantidade declarada já gravada continua valendo', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({
          leitura: { estado: 'XML_INDISPONIVEL' },
          integridadeAnterior: 'OK',
          itensDeclaradosAnterior: 2,
        }),
      ).escrituracaoStatus,
    ).toBe('PENDENTE_REVISAO');
  });

  it('manifestação de operação não realizada bloqueia a escrituração', () => {
    expect(
      projetarAptidaoDocumento(
        preparado({
          leitura: lido('OK', 1),
          manifestacaoStatus: 'NAO_REALIZADA',
        }),
      ),
    ).toMatchObject({
      escriturado: false,
      escrituracaoStatus: 'NAO_ESCRITURAVEL',
    });
  });
});

describe('versaoDoPlano', () => {
  const filtro = { clienteId: 'c1' };
  it('não depende da ordem de leitura das entradas', () => {
    expect(
      versaoDoPlano(filtro, [
        ['a', 1],
        ['b', { x: 2 }],
      ]),
    ).toBe(
      versaoDoPlano(filtro, [
        ['b', { x: 2 }],
        ['a', 1],
      ]),
    );
  });
  it('muda quando uma decisão ou o filtro muda', () => {
    const base = versaoDoPlano(filtro, [['a', 1]]);
    expect(versaoDoPlano(filtro, [['a', 2]])).not.toBe(base);
    expect(versaoDoPlano({ clienteId: 'c2' }, [['a', 1]])).not.toBe(base);
    expect(
      versaoDoPlano({ ...filtro, dataInicio: new Date('2026-01-01') }, [
        ['a', 1],
      ]),
    ).not.toBe(base);
  });
});
