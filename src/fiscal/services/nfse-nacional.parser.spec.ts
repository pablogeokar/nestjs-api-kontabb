import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseManualFiscalXml } from './dfe-document.parser';
import { parseNfseNacionalXml } from './nfse-nacional.parser';

function fixture(numero: number) {
  return readFileSync(
    resolve(__dirname, `__fixtures__/nacional/nfse-nacional-${numero}.xml`),
    'utf8',
  );
}

describe('parseNfseNacionalXml', () => {
  it('extrai os campos fiscais da NFS-e Nacional do Simples Nacional', () => {
    const parsed = parseNfseNacionalXml(fixture(1));
    expect(parsed).toMatchObject({
      tipoDocumento: 'NFSE',
      modelo: 'NFSE',
      chaveAcesso: '29293052227762735000109000000000000126119326721750',
      numeroDocumento: '1',
      emitenteCnpjCpf: '27762735000109',
      destinatarioCnpjCpf: '52199103000126',
      valorTotal: '33000.00',
      dataEmissaoFiscal: '2026-11-03',
      situacao: 'AUTORIZADA',
      integridade: { status: 'CONFORME' },
    });
    expect(parsed?.emitente).toMatchObject({ uf: 'BA', codMun: '2929305' });
    expect(parsed?.destinatario).toMatchObject({ uf: 'BA', codMun: '2910800' });
    expect(parsed?.nfseDados).toMatchObject({
      provedor: 'NACIONAL',
      competencia: '2026-11-03',
      municipioIncidencia: '2929305',
      municipioPrestacao: '2910800',
      itemListaServico: '1401',
      codigoTributacaoNacional: '140101',
      optanteSimplesNacional: true,
      issRetido: false,
      valorIss: '0.00',
      valorLiquidoNfse: '33000.00',
    });
    expect(parsed?.itens[0]).toMatchObject({
      cnae: null,
      valorBrutoProduto: '33000.00',
    });
  });

  it('aceita tomador sem telefone e usa a competência declarada', () => {
    const parsed = parseNfseNacionalXml(fixture(4));
    expect(parsed?.nfseDados?.competencia).toBe('2026-11-04');
    expect(parsed?.valorTotal).toBe('48000.00');
  });

  it('é roteada pelo despachante de upload manual', () => {
    for (const numero of [1, 2, 3, 4, 5]) {
      const result = parseManualFiscalXml(fixture(numero));
      expect(result.status).toBe('DOCUMENTO');
    }
  });

  it('rejeita ambiente de homologação e status diferente de 100', () => {
    expect(
      parseNfseNacionalXml(
        fixture(1).replace('<tpAmb>1</tpAmb>', '<tpAmb>2</tpAmb>'),
      ),
    ).toBeNull();
    expect(
      parseNfseNacionalXml(
        fixture(1).replace('<cStat>100</cStat>', '<cStat>102</cStat>'),
      ),
    ).toBeNull();
  });

  it('marca ISS retido e calcula a alíquota informada', () => {
    const xml = fixture(1)
      .replace(
        '<tpRetISSQN>1</tpRetISSQN>',
        '<tpRetISSQN>2</tpRetISSQN><pAliq>2.00</pAliq>',
      )
      .replace('<vLiq>33000.00</vLiq>', '<vLiq>32340.00</vLiq>');
    const parsed = parseNfseNacionalXml(xml);
    expect(parsed?.nfseDados).toMatchObject({
      issRetido: true,
      aliquotaIss: '2.0000',
      valorIss: '660.00',
      valorIssRetido: '660.00',
    });
    expect(parsed?.integridade.status).toBe('CONFORME');
  });
});

describe('NFS-e Nacional substituta (cStat 101)', () => {
  it('aceita a nota e informa a chave substituída', () => {
    const parsed = parseNfseNacionalXml(fixture(9));
    expect(parsed?.situacao).toBe('AUTORIZADA');
    expect(parsed?.nfseDados?.chaveSubstituida).toBe(
      '29293052227762735000109000000000000726110980673392',
    );
  });
});
