import forge from 'node-forge';
import {
  carregarCredencialA1,
  CredencialInvalidaError,
} from './dps-assinatura';

jest.setTimeout(60_000);

const CNPJ = '11222333000181';
const chaves = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });

function pfx(opts: {
  cn: string;
  inicio: Date;
  fim: Date;
  senha: string;
  outraChave?: boolean;
}) {
  const cert = forge.pki.createCertificate();
  cert.publicKey = opts.outraChave
    ? forge.pki.rsa.generateKeyPair({ bits: 1024, e: 0x10001 }).publicKey
    : chaves.publicKey;
  cert.serialNumber = '02';
  cert.validity.notBefore = opts.inicio;
  cert.validity.notAfter = opts.fim;
  cert.setSubject([{ name: 'commonName', value: opts.cn }]);
  cert.setIssuer([{ name: 'commonName', value: 'AC TESTE' }]);
  cert.sign(chaves.privateKey, forge.md.sha256.create());
  const asn = forge.pkcs12.toPkcs12Asn1(chaves.privateKey, [cert], opts.senha, {
    algorithm: '3des',
  });
  return Buffer.from(forge.asn1.toDer(asn).getBytes(), 'binary');
}

const agora = new Date('2026-12-07T12:00:00Z');
const valido = {
  cn: `EMPRESA TESTE:${CNPJ}`,
  inicio: new Date('2026-01-01'),
  fim: new Date('2027-01-01'),
  senha: 's',
};

describe('carregarCredencialA1', () => {
  it('carrega certificado válido do titular', () => {
    const c = carregarCredencialA1(pfx(valido), 's', CNPJ, agora);
    expect(c.cnpj).toBe(CNPJ);
    expect(c.thumbprint).toMatch(/^[0-9a-f]{40}$/);
  });
  it.each([
    ['senha errada', valido, 'x', CNPJ, 'NFSE_CERTIFICADO_ILEGIVEL'],
    [
      'vencido',
      { ...valido, fim: new Date('2026-06-01') },
      's',
      CNPJ,
      'NFSE_CERTIFICADO_VENCIDO',
    ],
    [
      'outro titular',
      valido,
      's',
      '45723174000110',
      'NFSE_CERTIFICADO_TITULAR_DIVERGENTE',
    ],
    [
      'par trocado',
      { ...valido, outraChave: true },
      's',
      CNPJ,
      'NFSE_CERTIFICADO_PAR_INVALIDO',
    ],
  ] as const)('recusa %s', (_n, o, senha, cnpj, codigo) => {
    let erro: unknown;
    try {
      carregarCredencialA1(pfx(o), senha, cnpj, agora);
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(CredencialInvalidaError);
    expect((erro as CredencialInvalidaError).codigo).toBe(codigo);
  });
});
