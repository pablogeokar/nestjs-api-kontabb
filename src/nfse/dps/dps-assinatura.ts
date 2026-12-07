import { DOMParser } from '@xmldom/xmldom';
import forge from 'node-forge';
import { SignedXml } from 'xml-crypto';

/**
 * Perfil XMLDSig da DPS: assinatura envelopada de infDPS (Reference URI =
 * #Id), C14N 1.0 sem comentários, RSA-SHA256/SHA-256 e X509Certificate no
 * KeyInfo. Sem prefixo de namespace (regra E1228). Confirmar na homologação.
 */
export const PERFIL_ASSINATURA = {
  canonicalizacao: 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
  assinatura: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  digest: 'http://www.w3.org/2001/04/xmlenc#sha256',
  transforms: [
    'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
    'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
  ],
} as const;

export interface CredencialA1 {
  chavePrivadaPem: string;
  certificadoPem: string;
  cnpj: string | null;
  validadeInicio: Date;
  validadeFim: Date;
  thumbprint: string;
}

export class CredencialInvalidaError extends Error {
  constructor(
    readonly codigo:
      | 'NFSE_CERTIFICADO_ILEGIVEL'
      | 'NFSE_CERTIFICADO_VENCIDO'
      | 'NFSE_CERTIFICADO_TITULAR_DIVERGENTE'
      | 'NFSE_CERTIFICADO_PAR_INVALIDO',
    mensagem: string,
  ) {
    super(mensagem);
  }
}

const OID_CNPJ_ICP = '2.16.76.1.3.3';

function cnpjDoCertificado(cert: forge.pki.Certificate): string | null {
  const san: unknown = cert.getExtension('subjectAltName');
  const valorSan =
    san &&
    typeof san === 'object' &&
    'value' in san &&
    typeof san.value === 'string'
      ? san.value
      : null;
  if (valorSan) {
    try {
      const pilha = [forge.asn1.fromDer(valorSan)];
      let anteriorOid = '';
      while (pilha.length) {
        const no = pilha.shift()!;
        if (Array.isArray(no.value)) {
          pilha.unshift(...no.value);
          continue;
        }
        if (no.type === forge.asn1.Type.OID) {
          anteriorOid = forge.asn1.derToOid(no.value);
          continue;
        }
        if (anteriorOid === OID_CNPJ_ICP && typeof no.value === 'string') {
          const digitos = no.value.replace(/\D/g, '');
          if (/^\d{14}$/.test(digitos)) return digitos;
        }
      }
    } catch {
      // segue para o CN
    }
  }
  const cn = cert.subject.getField('CN') as { value?: string } | null;
  const encontrado = /(\d{14})\s*$/.exec(String(cn?.value ?? ''));
  return encontrado ? encontrado[1] : null;
}

/** Lê o PFX e valida titularidade, par de chaves e validade no instante. */
export function carregarCredencialA1(
  pfx: Buffer,
  senha: string,
  cnpjEsperado: string,
  agora: Date,
): CredencialA1 {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(
      forge.asn1.fromDer(pfx.toString('binary')),
      senha,
    );
  } catch {
    throw new CredencialInvalidaError(
      'NFSE_CERTIFICADO_ILEGIVEL',
      'Não foi possível ler o certificado A1.',
    );
  }
  const certBag = p12
    .getBags({ bagType: forge.pki.oids.certBag })
    [forge.pki.oids.certBag]?.find((b) => b.cert);
  const keyBag =
    p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
      forge.pki.oids.pkcs8ShroudedKeyBag
    ]?.[0] ??
    p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]?.[0];
  if (!certBag?.cert || !keyBag?.key) {
    throw new CredencialInvalidaError(
      'NFSE_CERTIFICADO_ILEGIVEL',
      'Certificado ou chave ausente no arquivo A1.',
    );
  }
  const cert = certBag.cert;
  const chave = keyBag.key;
  const publica = cert.publicKey as forge.pki.rsa.PublicKey;
  if (chave.n.compareTo(publica.n) !== 0) {
    throw new CredencialInvalidaError(
      'NFSE_CERTIFICADO_PAR_INVALIDO',
      'A chave privada não corresponde ao certificado.',
    );
  }
  if (agora < cert.validity.notBefore || agora > cert.validity.notAfter) {
    throw new CredencialInvalidaError(
      'NFSE_CERTIFICADO_VENCIDO',
      'O certificado A1 está fora do período de validade.',
    );
  }
  const cnpj = cnpjDoCertificado(cert);
  if (cnpj !== cnpjEsperado) {
    throw new CredencialInvalidaError(
      'NFSE_CERTIFICADO_TITULAR_DIVERGENTE',
      'O certificado não pertence ao prestador.',
    );
  }
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  return {
    chavePrivadaPem: forge.pki.privateKeyToPem(chave),
    certificadoPem: forge.pki.certificateToPem(cert),
    cnpj,
    validadeInicio: cert.validity.notBefore,
    validadeFim: cert.validity.notAfter,
    thumbprint: forge.md.sha1.create().update(der).digest().toHex(),
  };
}

export type ElementoAssinado = 'infDPS' | 'infPedReg';

/** Assina o elemento (infDPS ou infPedReg) e devolve o XML final. */
export function assinarXml(
  xml: string,
  credencial: CredencialA1,
  elemento: ElementoAssinado,
): string {
  const xpath = `//*[local-name(.)='${elemento}']`;
  const sig = new SignedXml({
    privateKey: credencial.chavePrivadaPem,
    publicCert: credencial.certificadoPem,
    signatureAlgorithm: PERFIL_ASSINATURA.assinatura,
    canonicalizationAlgorithm: PERFIL_ASSINATURA.canonicalizacao,
  });
  sig.addReference({
    xpath,
    digestAlgorithm: PERFIL_ASSINATURA.digest,
    transforms: [...PERFIL_ASSINATURA.transforms],
  });
  sig.computeSignature(xml, {
    location: { reference: xpath, action: 'after' },
  });
  return sig.getSignedXml();
}

/** Assina infDPS e devolve o XML final (bytes a preservar até o envio). */
export function assinarDps(xml: string, credencial: CredencialA1): string {
  return assinarXml(xml, credencial, 'infDPS');
}

export interface VerificacaoAssinatura {
  valida: boolean;
  motivo?: string;
}

/**
 * Verifica a forma final assinada sem ambiguidade: uma única Signature, uma
 * única Reference para #Id, um único elemento com esse Id (o elemento
 * esperado) e assinatura válida com o certificado informado.
 */
export function verificarAssinatura(
  xml: string,
  idEsperado: string,
  certificadoPem: string,
  elemento: ElementoAssinado,
): VerificacaoAssinatura {
  const doc = new DOMParser({
    errorHandler: {
      warning: () => undefined,
      error: () => undefined,
      fatalError: () => undefined,
    },
  }).parseFromString(xml, 'text/xml');
  const assinaturas = doc.getElementsByTagNameNS(
    'http://www.w3.org/2000/09/xmldsig#',
    'Signature',
  );
  if (assinaturas.length !== 1) {
    return { valida: false, motivo: 'Quantidade de assinaturas inválida.' };
  }
  const refs = doc.getElementsByTagNameNS(
    'http://www.w3.org/2000/09/xmldsig#',
    'Reference',
  );
  if (refs.length !== 1 || refs[0].getAttribute('URI') !== `#${idEsperado}`) {
    return { valida: false, motivo: 'Referência da assinatura inválida.' };
  }
  const comId = Array.from(doc.getElementsByTagName('*')).filter(
    (n) => n.getAttribute('Id') === idEsperado,
  );
  if (comId.length !== 1 || comId[0].localName !== elemento) {
    return { valida: false, motivo: 'Identificador ambíguo.' };
  }
  const verificador = new SignedXml({ publicCert: certificadoPem });
  verificador.loadSignature(assinaturas[0]);
  try {
    return verificador.checkSignature(xml)
      ? { valida: true }
      : { valida: false, motivo: 'Assinatura inválida.' };
  } catch (error: unknown) {
    return {
      valida: false,
      motivo: error instanceof Error ? error.message : 'Assinatura inválida.',
    };
  }
}

export function verificarAssinaturaDps(
  xml: string,
  idEsperado: string,
  certificadoPem: string,
): VerificacaoAssinatura {
  return verificarAssinatura(xml, idEsperado, certificadoPem, 'infDPS');
}
