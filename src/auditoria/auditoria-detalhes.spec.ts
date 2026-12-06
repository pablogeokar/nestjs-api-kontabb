import { detalhesAuditoria } from './auditoria-detalhes';

describe('detalhesAuditoria', () => {
  it('retorna os metadados autorizados e omite campos internos, inclusive nos objetos aninhados', () => {
    expect(
      detalhesAuditoria({
        motivo: 'Ajuste da classificação',
        token: 'segredo',
        antes: { cfopDestino: '5102', fornecedorCnpjCpf: '12345678000195' },
        depois: { cfopDestino: '5405', observacaoFiscal: null },
        certificadosAnteriores: [
          { id: 'certificado-1', thumbprint: 'ABC', arquivoKey: 'interno' },
        ],
        porTipo: { NFE: 4, outroCampo: 1 },
      }),
    ).toEqual({
      campos: { motivo: 'Ajuste da classificação' },
      antes: { cfopDestino: '5102' },
      depois: { cfopDestino: '5405', observacaoFiscal: null },
      certificadosAnteriores: [{ id: 'certificado-1', thumbprint: 'ABC' }],
      documentosPorTipo: { NFE: 4 },
    });
  });

  it('aceita eventos históricos sem um objeto de metadados', () => {
    expect(detalhesAuditoria(null)).toEqual({
      campos: {},
      antes: {},
      depois: {},
      documentosPorTipo: {},
      certificadosAnteriores: [],
    });
  });
});
