import { detalhesAuditoria } from './auditoria-detalhes';

describe('detalhesAuditoria', () => {
  it('retorna os metadados autorizados e omite campos internos, inclusive nos objetos aninhados', () => {
    expect(
      detalhesAuditoria({
        motivo: 'Ajuste da classificação',
        token: 'segredo',
        requestId: 'req-interna',
        clienteId: 'cliente-interno',
        usuarioRepresentadoId: 'usuario-interno',
        documentoId: 'doc-interno',
        chaveAcesso: 'chave-interna',
        antes: { cfopDestino: '5102', fornecedorCnpjCpf: '12345678000195' },
        depois: { cfopDestino: '5405', observacaoFiscal: null },
        certificadosAnteriores: [
          { id: 'certificado-1', thumbprint: 'ABC', arquivoKey: 'interno' },
        ],
        porTipo: { NFE: 4, outroCampo: 1 },
      }),
    ).toEqual({
      campos: {
        motivo: 'Ajuste da classificação',
        quantidadeCertificadosAnteriores: 1,
      },
      antes: { cfopDestino: '5102' },
      depois: { cfopDestino: '5405', observacaoFiscal: null },
      documentosPorTipo: { NFE: 4 },
      certificadosAnteriores: [],
    });
  });

  it('exibe só os campos não sensíveis dos eventos de navegador e MFA', () => {
    expect(
      detalhesAuditoria({
        navegadorId: 'nav-1',
        solicitacaoId: 'sol-1',
        finalidade: 'CADASTRO_NAVEGADOR',
        via: 'CONVITE',
        criadoVia: 'APROVACAO',
        segredoHash: 'hash',
        codigo: '123456',
        convite: 'kvc_x',
      }).campos,
    ).toEqual({
      navegadorId: 'nav-1',
      solicitacaoId: 'sol-1',
      finalidade: 'CADASTRO_NAVEGADOR',
      via: 'CONVITE',
      criadoVia: 'APROVACAO',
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
