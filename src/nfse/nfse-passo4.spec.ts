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
import { gerarDanfse } from './danfse';
import { proximaTentativaMs } from './nfse-worker.service';
import { chaveObjetoNfse } from './nfse-armazenamento';

jest.setTimeout(60_000);

const fixture = readFileSync(
  resolve(
    __dirname,
    '../fiscal/services/__fixtures__/nacional/nfse-nacional-1.xml',
  ),
  'utf8',
);

describe('parser nacional e chave 1.02', () => {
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
  it('gera PDF a partir do XML autorizado', async () => {
    const pdf = await gerarDanfse(Buffer.from(fixture), {
      cancelada: true,
      simulacao: false,
    });
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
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
