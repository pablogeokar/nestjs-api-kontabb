import { motivosXmlDoDocumento } from './motivos-xml-documento';

const base = {
  modelo: '55',
  integridadeStatus: 'OK',
  integridadeDetalhes: null,
  xmlLeituraStatus: 'LIDO',
};

describe('motivosXmlDoDocumento', () => {
  it('documento conferido e lido não tem motivo de XML', () => {
    expect(motivosXmlDoDocumento(base)).toEqual([]);
  });

  it('documento nunca conferido é XML_INDISPONIVEL sem conferência preservada', () => {
    expect(
      motivosXmlDoDocumento({
        ...base,
        integridadeStatus: 'NAO_CONFERIDA',
        xmlLeituraStatus: null,
      }),
    ).toEqual([
      {
        codigo: 'XML_INDISPONIVEL',
        detalhes: ['O documento ainda não teve o XML conferido.'],
        conferencia_anterior_preservada: false,
      },
    ]);
  });

  it('falha temporária com integridade OK preserva a conferência anterior', () => {
    const [motivo] = motivosXmlDoDocumento({
      ...base,
      xmlLeituraStatus: 'XML_INDISPONIVEL',
    });
    expect(motivo).toMatchObject({
      codigo: 'XML_INDISPONIVEL',
      conferencia_anterior_preservada: true,
    });
  });

  it('XML malformado é descrito sem expor conteúdo', () => {
    const [motivo] = motivosXmlDoDocumento({
      ...base,
      integridadeStatus: 'NAO_CONFERIDA',
      xmlLeituraStatus: 'XML_MALFORMADO',
    });
    expect(motivo.detalhes).toEqual([
      'O arquivo foi lido, mas não é um documento fiscal válido.',
    ]);
    expect(motivo.conferencia_anterior_preservada).toBe(false);
  });

  it('XML de outra chave é XML_DIVERGENTE e não acumula indisponibilidade', () => {
    const motivos = motivosXmlDoDocumento({
      ...base,
      integridadeStatus: 'DIVERGENTE',
      xmlLeituraStatus: 'IDENTIDADE_DIVERGENTE',
      integridadeDetalhes: {
        divergencias: [
          { codigo: 'IDENTIDADE_XML_DIVERGENTE', campo: 'chaveAcesso' },
        ],
      },
    });
    expect(motivos).toEqual([
      {
        codigo: 'XML_DIVERGENTE',
        detalhes: [
          'Identidade: a chave de acesso do XML não é a do documento.',
        ],
        conferencia_anterior_preservada: false,
      },
    ]);
  });

  it('diferença entre itens declarados e persistidos explica os números', () => {
    const [motivo] = motivosXmlDoDocumento({
      ...base,
      integridadeStatus: 'DIVERGENTE',
      integridadeDetalhes: {
        divergencias: [
          {
            codigo: 'ITENS_PERSISTIDOS_DIVERGENTES',
            declarado: 1,
            persistido: 2,
          },
        ],
      },
    });
    expect(motivo.detalhes).toEqual([
      'Itens: o XML declara 1 e a escrituração tem 2.',
    ]);
  });

  it('divergência do parser usa a mensagem e sem detalhes cai no texto padrão', () => {
    expect(
      motivosXmlDoDocumento({
        ...base,
        integridadeStatus: 'DIVERGENTE',
        integridadeDetalhes: {
          divergencias: [{ mensagem: 'vNF difere da soma.' }],
        },
      })[0].detalhes,
    ).toEqual(['vNF difere da soma.']);
    expect(
      motivosXmlDoDocumento({
        ...base,
        integridadeStatus: 'DIVERGENTE',
        integridadeDetalhes: null,
      })[0].detalhes,
    ).toEqual(['O XML diverge do documento registrado.']);
  });

  it('NFS-e não recebe motivos de XML de NF-e', () => {
    expect(
      motivosXmlDoDocumento({
        ...base,
        modelo: 'NFSE',
        integridadeStatus: 'NAO_CONFERIDA',
        xmlLeituraStatus: null,
      }),
    ).toEqual([]);
  });
});
