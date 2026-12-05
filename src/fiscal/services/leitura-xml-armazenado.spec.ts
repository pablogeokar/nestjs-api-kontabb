import {
  integridadeParaLeituraFalha,
  lerXmlArmazenado,
  verificarIdentidadeXml,
} from './leitura-xml-armazenado';

function chaveValida(modelo: string, nnf = '000000123'): string {
  const base = `29240812345678000195${modelo}001${nnf}112345678`;
  let weight = 2;
  let sum = 0;
  for (let index = 42; index >= 0; index--) {
    sum += Number(base[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  const digit = remainder === 0 || remainder === 1 ? 0 : 11 - remainder;
  return `${base}${digit}`;
}

function nfeProc(chave: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
      <NFe>
        <infNFe Id="NFe${chave}" versao="4.00">
          <ide><mod>55</mod><serie>1</serie><nNF>123</nNF><dhEmi>2024-08-15T10:45:00-03:00</dhEmi><tpNF>1</tpNF></ide>
          <emit><CNPJ>12345678000195</CNPJ><xNome>Emitente</xNome></emit>
          <dest><CNPJ>98765432000110</CNPJ><xNome>Destinatário</xNome></dest>
          <det nItem="1"><prod>
            <cProd>P1</cProd><cEAN>SEM GTIN</cEAN><xProd>Produto</xProd><NCM>84713012</NCM>
            <CFOP>5102</CFOP><uCom>UN</uCom><qCom>1.0000</qCom><vUnCom>150.7500000000</vUnCom>
            <vProd>150.75</vProd><cEANTrib>SEM GTIN</cEANTrib><uTrib>UN</uTrib>
            <qTrib>1.0000</qTrib><vUnTrib>150.7500000000</vUnTrib><indTot>1</indTot>
          </prod><imposto /></det>
          <total><ICMSTot><vNF>150.75</vNF></ICMSTot></total>
        </infNFe>
      </NFe>
      <protNFe><infProt><chNFe>${chave}</chNFe><cStat>100</cStat></infProt></protNFe>
    </nfeProc>`;
}

describe('lerXmlArmazenado', () => {
  const chave = chaveValida('55');
  const documento = { chaveAcesso: chave, modelo: '55', xmlKey: 'k' };

  it('lê o XML que pertence ao documento', async () => {
    const leitura = await lerXmlArmazenado(documento, () =>
      Promise.resolve(Buffer.from(nfeProc(chave))),
    );
    expect(leitura.estado).toBe('LIDO');
  });

  it.each(['404 NoSuchKey', 'timeout', '403 AccessDenied'])(
    'falha de storage (%s) é indisponibilidade, não evidência contra o documento',
    async (mensagem) => {
      const leitura = await lerXmlArmazenado(documento, () =>
        Promise.reject(new Error(mensagem)),
      );
      expect(leitura).toEqual({ estado: 'XML_INDISPONIVEL' });
      expect(integridadeParaLeituraFalha(leitura as never)).toBeNull();
    },
  );

  it('conteúdo que não é documento fiscal é XML malformado', async () => {
    const leitura = await lerXmlArmazenado(documento, () =>
      Promise.resolve(Buffer.from('<html>erro</html>')),
    );
    expect(leitura).toEqual({ estado: 'XML_MALFORMADO' });
    expect(integridadeParaLeituraFalha(leitura as never)).toBeNull();
  });

  it('XML válido de outra chave é rejeitado para este registro e marca divergência', async () => {
    const outra = chaveValida('55', '000000999');
    const leitura = await lerXmlArmazenado(documento, () =>
      Promise.resolve(Buffer.from(nfeProc(outra))),
    );
    expect(leitura).toEqual({
      estado: 'IDENTIDADE_DIVERGENTE',
      divergencias: [{ campo: 'chaveAcesso' }],
    });
    expect(integridadeParaLeituraFalha(leitura as never)).toMatchObject({
      integridadeConferida: true,
      integridadeStatus: 'DIVERGENTE',
    });
  });
});

describe('verificarIdentidadeXml', () => {
  it('não compara chave de NFS-e, que não segue a chave SEFAZ', () => {
    expect(
      verificarIdentidadeXml(
        { chaveAcesso: 'abc', modelo: 'NFSE' },
        { chaveAcesso: 'xyz', modelo: 'NFSE' },
      ),
    ).toEqual([]);
  });

  it('aponta chave e modelo divergentes', () => {
    expect(
      verificarIdentidadeXml(
        { chaveAcesso: '1', modelo: '55' },
        { chaveAcesso: '2', modelo: '65' },
      ),
    ).toEqual([{ campo: 'chaveAcesso' }, { campo: 'modelo' }]);
  });
});
