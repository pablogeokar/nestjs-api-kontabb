import { gunzipSync, gzipSync } from 'node:zlib';
import { DOMParser } from '@xmldom/xmldom';

/** Limite de descompressão da NFS-e recebida. */
export const LIMITE_XML_DESCOMPRIMIDO = 2_000_000;

export function compactarXml(xml: Buffer): string {
  return gzipSync(xml).toString('base64');
}

/** Descompacta com limite de tamanho; lança erro em entrada inválida. */
export function descompactarXml(b64: string): Buffer {
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new Error('Base64 inválido.');
  return gunzipSync(Buffer.from(b64, 'base64'), {
    maxOutputLength: LIMITE_XML_DESCOMPRIMIDO,
  });
}

export interface ResumoNfse {
  idNfse: string;
  dpsId: string;
  tpAmb: string;
  cnpjPrestador: string | null;
  nNFSe: string | null;
}

/**
 * Lê identidade mínima da NFS-e sem DTD/entidades. Retorna null quando a
 * estrutura não é uma NFS-e reconhecível.
 */
export function resumirNfse(xml: Buffer): ResumoNfse | null {
  const texto = xml.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(texto)) return null;
  let invalido = false;
  const doc = new DOMParser({
    errorHandler: {
      warning: () => undefined,
      error: () => {
        invalido = true;
      },
      fatalError: () => {
        invalido = true;
      },
    },
  }).parseFromString(texto, 'text/xml');
  if (invalido || doc.documentElement?.localName !== 'NFSe') return null;
  const primeiro = (nome: string) =>
    doc.getElementsByTagNameNS('*', nome)[0] ?? null;
  const infNfse = primeiro('infNFSe');
  const infDps = primeiro('infDPS');
  if (!infNfse || !infDps) return null;
  const prest = infDps.getElementsByTagNameNS('*', 'prest')[0];
  return {
    idNfse: infNfse.getAttribute('Id') ?? '',
    dpsId: infDps.getAttribute('Id') ?? '',
    tpAmb: infDps.getElementsByTagNameNS('*', 'tpAmb')[0]?.textContent ?? '',
    cnpjPrestador:
      prest?.getElementsByTagNameNS('*', 'CNPJ')[0]?.textContent ?? null,
    nNFSe: primeiro('nNFSe')?.textContent ?? null,
  };
}
