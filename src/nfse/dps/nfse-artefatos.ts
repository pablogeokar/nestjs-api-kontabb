import { join } from 'node:path';
import type { NfseAmbiente } from '../nfse.constants';

/**
 * Manifesto dos pacotes XSD fixos. `oficial = false` impede o uso fora de
 * SIMULACAO. Hashes conferidos em teste (nfse-artefatos.spec.ts).
 */
export interface PacoteXsd {
  id: string;
  versaoLeiaute: string;
  oficial: boolean;
  ambientesPermitidos: readonly NfseAmbiente[];
  fonte: string;
  obtidoEm: string;
  namespace: string;
  /** Arquivo raiz da DPS e demais arquivos carregados em memória. */
  raizDps: string;
  /** Raiz do pedido de registro de evento. */
  raizEvento: string;
  arquivos: Readonly<Record<string, string>>;
}

export const NFSE_NAMESPACE = 'http://www.sped.fazenda.gov.br/nfse';

const ARQUIVOS_PR_20261124 = {
  'CNC_v1.00.xsd':
    '7032188bb6f137d52b16512583b739a361e6b1434c42cb539a29b8efa32f8321',
  'DPS_v1.01.xsd':
    'fe45e5250a48e519aba89fc6a472863b8e602ed957778fb64692804933a00d0c',
  'NFSe_v1.01.xsd':
    'af0bd2d8c50acba3d9c3f3f515426eca083b3f66e3211ce8dd48a7cf101818b8',
  'evento_v1.01.xsd':
    '986d0a1c4d27454f712169849aa7c2380aaa4560bd9c920e0ff03ba6599ae28b',
  'pedRegEvento_v1.01.xsd':
    'e90b6816d29cca0bd5ed8f86ad98d3b7b0d8bbfc11a7583e6ff8f98170fd4009',
  'tiposCnc_v1.00.xsd':
    'af606b7317824fa8fa7ad8e44bac2ad8530cd5d162ebcdec647205473c41d525',
  'tiposComplexos_v1.01.xsd':
    '3e72f4d443dfefb6c9eb97c97719261e2c0bba7a1542193729a1799ac3abdb96',
  'tiposEventos_v1.01.xsd':
    '1b32bea21089dc232d78b62d805e9c07382f440d4e0ea2cb3fb6b82ebde68c11',
  'tiposSimples_v1.01.xsd':
    'e20074f552b2000227adcc89492ed9485b776ea96695b693444001d70c441e0c',
  'xmldsig-core-schema.xsd':
    '8c9792a056aedcadfc95bf16f2d7448a35da40df71533e20aea37d0329980c48',
} as const;

const ARQUIVOS_V102 = {
  'CNC_v1.00.xsd':
    'eec2bfbf7b00e1b098f72d097a2d7a1bb103340ccd760bdfea1d539a5f7b6826',
  'DPS_v1.02.xsd':
    '9a63a03fc220eb1859075354fd32e7acd96c0903ee905c5dd0ca928074c25a07',
  'NFSe_v1.02.xsd':
    'c0ff9343af22ba9672882eddffa1f0c8a5718da6aa00e644dfbb436088898d90',
  'evento_v1.02.xsd':
    '72152f2610bc515d3b7a7ea51def03b2786c09c3c8d57487e7c62493e5de9e38',
  'pedRegEvento_v1.02.xsd':
    '4577cd8b7ecfa97cf7feb48b34be9c03c67732895768528cc7d7833f37357a03',
  'tiposCnc_v1.02.xsd':
    '9c71b0764f40c4e0265ce4175e31b8f1654880fbd2f5739fc7c2b44981b709f8',
  'tiposComplexos_v1.02.xsd':
    'e54883863f2add2dd7e14586cfc56519e2a79422e0d8bca113e962b921effe77',
  'tiposEventos_v1.02.xsd':
    '4e9ddebf9b88fc1841bda6658d8fce74a86041609372eb73b2add73bfc20faf0',
  'tiposSimples_v1.02.xsd':
    '62b3de90b9678a587b00da737866399157c11368e3a673686d6ea65f275b9a6a',
  'xmldsig-core-schema.xsd':
    '8c9792a056aedcadfc95bf16f2d7448a35da40df71533e20aea37d0329980c48',
} as const;
export const PACOTES_XSD: readonly PacoteXsd[] = [
  {
    id: 'pr-20261124',
    versaoLeiaute: '1.01',
    oficial: true,
    ambientesPermitidos: ['SIMULACAO', 'HOMOLOGACAO'],
    fonte:
      'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/esquemas-xsd-producao-restrita-20261124.zip',
    obtidoEm: '2026-12-07',
    namespace: NFSE_NAMESPACE,
    raizDps: 'DPS_v1.01.xsd',
    raizEvento: 'pedRegEvento_v1.01.xsd',
    arquivos: ARQUIVOS_PR_20261124,
  },
  {
    id: 'v1.02',
    versaoLeiaute: '1.02',
    oficial: true,
    ambientesPermitidos: ['SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO'],
    fonte:
      'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/esquemas-xsd-v1.02-20261208.zip',
    obtidoEm: '2026-12-10',
    namespace: NFSE_NAMESPACE,
    raizDps: 'DPS_v1.02.xsd',
    raizEvento: 'pedRegEvento_v1.02.xsd',
    arquivos: ARQUIVOS_V102,
  },
];

/** Versões de leiaute que o Kontabb serializa. */
export const VERSOES_SERIALIZAVEIS = ['1.02'] as const;
export type VersaoSerializavel = (typeof VERSOES_SERIALIZAVEIS)[number];

export function diretorioPacote(id: string): string {
  return join(__dirname, '..', '..', 'assets', 'nfse', id);
}

/**
 * Pacote XSD aplicável a versão e ambiente. Retorna null quando não há pacote
 * autorizado (ex.: 1.02 fora de SIMULACAO até a publicação oficial).
 */
export function pacoteParaVersao(
  versao: string,
  ambiente: NfseAmbiente,
): PacoteXsd | null {
  return (
    PACOTES_XSD.find(
      (p) =>
        p.versaoLeiaute === versao &&
        p.ambientesPermitidos.includes(ambiente) &&
        (p.oficial || ambiente === 'SIMULACAO'),
    ) ?? null
  );
}
