import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseNfseNacionalXml } from '../fiscal/services/nfse-nacional.parser';
import { credencialSimulacao } from './dps/credencial-simulacao';
import { assinarXml, verificarAssinatura } from './dps/dps-assinatura';
import { validarEventoXsd } from './dps/dps-xsd.validator';
import {
  idPedidoEvento,
  serializarPedidoCancelamento,
} from './dps/evento-serializer';
import { gerarDanfse, REVISAO_DANFSE, URL_CONSULTA_PUBLICA } from './danfse';
import { NfseDocumentoService } from './nfse-documento.service';
import { ambienteDaImplantacao } from './nfse.constants';
import { proximaTentativaMs } from './nfse-worker.service';
import { chaveObjetoNfse, sha256 } from './nfse-armazenamento';

jest.setTimeout(60_000);

const fixture = readFileSync(
  resolve(
    __dirname,
    '../fiscal/services/__fixtures__/nacional/nfse-nacional-1.xml',
  ),
  'utf8',
);

function lerPdf(pdf: Buffer) {
  // O PDF.js usa importação dinâmica, indisponível no contexto padrão do Jest.
  const resultado = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { readFileSync } from 'node:fs';
    import { extractText, getDocumentProxy } from 'unpdf';
    const doc = await getDocumentProxy(new Uint8Array(readFileSync(0)));
    try {
      const texto = await extractText(doc, { mergePages: true });
      const pagina = await doc.getPage(1);
      const links = (await pagina.getAnnotations()).map(({ url }) => url).filter(Boolean);
      console.log(JSON.stringify({ ...texto, links }));
    } finally {
      await doc.destroy();
    }
  `,
    ],
    { cwd: resolve(__dirname, '../..'), input: pdf, encoding: 'utf8' },
  );
  return JSON.parse(resultado) as {
    text: string;
    totalPages: number;
    links: string[];
  };
}

describe('parser nacional e chave 1.02', () => {
  it('preserva o código nacional completo e a NBS para a apuração', () => {
    const nota = parseNfseNacionalXml(fixture);
    expect(nota?.nfseDados).toMatchObject({
      codigoTributacaoNacional: '140101',
      codigoNbs: '101069000',
      itemListaServico: '1401',
    });
  });
  it('aceita chave com código aleatório alfanumérico', () => {
    const original = /Id="NFS(\d{50})"/.exec(fixture)![1];
    const alfanumerica = `${original.slice(0, 45)}A1B2${original.slice(49)}`;
    const doc = parseNfseNacionalXml(fixture.replace(original, alfanumerica));
    expect(doc?.chaveAcesso).toBe(alfanumerica);
  });
  it('continua recusando NFS-e de homologação', () => {
    expect(
      parseNfseNacionalXml(
        fixture.replace(/<tpAmb>1<\/tpAmb>/, '<tpAmb>2</tpAmb>'),
      ),
    ).toBeNull();
  });
});

describe('pedido de cancelamento', () => {
  const chave = '29274082211222333000181000000000001261100001234567';
  const base = {
    ambiente: 'SIMULACAO' as const,
    versaoLeiaute: '1.02',
    chaveAcesso: chave,
    cnpjAutor: '11222333000181',
    dhEvento: '2026-12-07T10:00:00-03:00',
    verAplic: 'Kontabb-NFSe-1.0',
    motivoCodigo: '1' as const,
    motivo: 'Valor do serviço informado com erro',
  };
  it('serializa, assina e valida no pacote fixado', async () => {
    const cred = credencialSimulacao(base.cnpjAutor);
    const assinado = assinarXml(
      serializarPedidoCancelamento(base),
      cred,
      'infPedReg',
    );
    const id = idPedidoEvento(chave, '101101');
    expect(
      verificarAssinatura(assinado, id, cred.certificadoPem, 'infPedReg')
        .valida,
    ).toBe(true);
    const r = await validarEventoXsd(assinado, '1.02', 'SIMULACAO');
    expect(r.erros).toEqual([]);
  });
  it('recusa justificativa fora dos limites oficiais', () => {
    expect(() =>
      serializarPedidoCancelamento({ ...base, motivo: 'curto' }),
    ).toThrow();
    expect(() =>
      serializarPedidoCancelamento({ ...base, motivo: 'x'.repeat(256) }),
    ).toThrow();
  });
});

describe('DANFSe', () => {
  it('imprime a nota histórica em uma página com o leiaute nacional e consulta pela chave', async () => {
    const pdf = await gerarDanfse(Buffer.from(fixture), {
      cancelada: true,
      simulacao: false,
    });
    const { text, totalPages, links } = lerPdf(pdf);
    expect(totalPages).toBe(1);
    expect(text).toContain('DANFSe v2.1');
    expect(text).toContain('CANCELADA');
    expect(text).toContain('Feira de Santana / BA');
    expect(text).toContain('R$ 33.000,00');
    expect(text).toContain('Alíquota no Simples Nacional: 15,51 %');
    expect(text).toContain('Nº NFS-e / CHAVE NFS-e');
    const chave = /Id="NFS([A-Z0-9]{50})"/.exec(fixture)![1];
    expect(links).toContain(`${URL_CONSULTA_PUBLICA}${chave}`);
  });

  it('mantém os avisos de homologação e os totais da NFS-e em descrições extensas', async () => {
    const xml = fixture
      .replace('<tpAmb>1</tpAmb>', '<tpAmb>2</tpAmb>')
      .replace('<vLiq>33000.00</vLiq>', '<vLiq>32930.00</vLiq>')
      .replace(
        /<xDescServ>.*?<\/xDescServ>/s,
        `<xDescServ>${'Serviço de exemplo com descrição extensa.\n'.repeat(27)}FIM DA DESCRIÇÃO</xDescServ>`,
      );
    const pdf = await gerarDanfse(Buffer.from(xml), {
      cancelada: false,
      simulacao: true,
    });
    const { text, totalPages } = lerPdf(pdf);
    expect(totalPages).toBe(1);
    expect(text).toContain('NFS-e SEM VALIDADE JURÍDICA');
    expect(text).toContain('SIMULAÇÃO');
    expect(text).toContain('FIM DA DESCRIÇÃO');
    expect(text).toContain('R$ 32.930,00');
  });

  it('regenera o PDF guardado no cache anterior ao primeiro download', async () => {
    const xml = Buffer.from(fixture);
    const hash = sha256(xml);
    const ambiente = ambienteDaImplantacao();
    const prefixo = `nfse/${ambiente}/cliente/emissao/`;
    const arquivoNovo = `${prefixo}danfse-${REVISAO_DANFSE}-a-${hash.slice(0, 16)}.pdf`;
    const emissao = {
      id: 'emissao',
      clienteId: 'cliente',
      ambiente,
      estado: 'AUTORIZADA',
      nfseXmlKey: `${prefixo}nfse.xml`,
      nfseXmlHash: hash,
      danfseKey: `${prefixo}danfse-a-${hash.slice(0, 16)}.pdf`,
      numeroNfse: '1',
    };
    const persistir = jest.fn(({ danfseKey }: { danfseKey: string }) => ({
      where: () => {
        emissao.danfseKey = danfseKey;
      },
    }));
    const database = {
      db: {
        select: () => ({
          from: () => ({ where: () => ({ limit: () => [emissao] }) }),
        }),
        update: () => ({ set: persistir }),
      },
    };
    const objetos = new Map<string, Buffer>([[emissao.nfseXmlKey, xml]]);
    const storage = {
      download: jest.fn((chave: string) => objetos.get(chave)),
      uploadIfAbsent: jest.fn((chave: string, bytes: Buffer) => {
        objetos.set(chave, bytes);
        return true;
      }),
    };
    const documentos = new NfseDocumentoService(
      database as never,
      storage as never,
    );
    const primeiro = await documentos.danfse('cliente', 'emissao');
    const segundo = await documentos.danfse('cliente', 'emissao');
    expect(primeiro.dados.subarray(0, 4).toString()).toBe('%PDF');
    expect(segundo.dados).toEqual(primeiro.dados);
    expect(storage.download.mock.calls).toEqual([
      [emissao.nfseXmlKey],
      [arquivoNovo],
    ]);
    expect(storage.uploadIfAbsent).toHaveBeenCalledTimes(1);
    expect(persistir).toHaveBeenCalledWith({ danfseKey: arquivoNovo });
  });
  it('recusa XML com DTD', async () => {
    await expect(
      gerarDanfse(Buffer.from(`<!DOCTYPE x>${fixture}`), {
        cancelada: false,
        simulacao: true,
      }),
    ).rejects.toThrow();
  });
});

describe('fila e armazenamento', () => {
  it('backoff limitado e respeita Retry-After', () => {
    expect(proximaTentativaMs(1, 0)).toBe(30_000);
    expect(proximaTentativaMs(3, 0)).toBe(120_000);
    expect(proximaTentativaMs(30, 0)).toBe(3_600_000);
    expect(proximaTentativaMs(30, 2 * 86_400_000)).toBe(6 * 3_600_000);
    expect(proximaTentativaMs(1, 0, 90_000)).toBe(90_000);
  });
  it('chaves de objeto isoladas por ambiente e sem traversal', () => {
    expect(chaveObjetoNfse('PRODUCAO', 'c1', 'e1', 'nfse-ab.xml')).toBe(
      'nfse/PRODUCAO/c1/e1/nfse-ab.xml',
    );
    expect(() => chaveObjetoNfse('PRODUCAO', '../x', 'e1', 'a.xml')).toThrow();
    expect(() => chaveObjetoNfse('PRODUCAO', 'c1', 'e1', '../a.xml')).toThrow();
  });
});
