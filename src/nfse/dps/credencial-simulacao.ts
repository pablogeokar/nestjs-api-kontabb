import forge from 'node-forge';
import type { CredencialA1 } from './dps-assinatura';

const cache = new Map<string, CredencialA1>();

/**
 * Credencial sintética autoassinada, gerada em memória, para assinar DPS em
 * SIMULACAO (desenvolvimento, CI e previews). Não é ICP-Brasil e nunca é
 * aceita fora da simulação.
 */
export function credencialSimulacao(cnpj: string): CredencialA1 {
  const pronta = cache.get(cnpj);
  if (pronta) return pronta;
  const chaves = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = chaves.publicKey;
  cert.serialNumber = '01';
  const agora = new Date();
  cert.validity.notBefore = new Date(agora.getTime() - 86_400_000);
  cert.validity.notAfter = new Date(agora.getTime() + 365 * 86_400_000);
  const nome = [
    { name: 'commonName', value: `SIMULACAO KONTABB:${cnpj}` },
    { name: 'organizationName', value: 'SIMULACAO - SEM VALIDADE' },
  ];
  cert.setSubject(nome);
  cert.setIssuer(nome);
  cert.sign(chaves.privateKey, forge.md.sha256.create());
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  const credencial: CredencialA1 = {
    chavePrivadaPem: forge.pki.privateKeyToPem(chaves.privateKey),
    certificadoPem: forge.pki.certificateToPem(cert),
    cnpj,
    validadeInicio: cert.validity.notBefore,
    validadeFim: cert.validity.notAfter,
    thumbprint: forge.md.sha1.create().update(der).digest().toHex(),
  };
  cache.set(cnpj, credencial);
  return credencial;
}
