import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateXML } from 'xmllint-wasm';
import type { NfseAmbiente } from '../nfse.constants';
import {
  diretorioPacote,
  pacoteParaVersao,
  type PacoteXsd,
} from './nfse-artefatos';

export interface ResultadoXsd {
  valido: boolean;
  pacote: string | null;
  erros: string[];
}

/** Limite de entrada para validação (bytes). */
export const LIMITE_XML_BYTES = 1_000_000;

const cache = new Map<string, { fileName: string; contents: string }[]>();

/** Carrega os XSD do pacote em memória e confere o SHA-256 de cada arquivo. */
export function carregarPacote(pacote: PacoteXsd) {
  const pronto = cache.get(pacote.id);
  if (pronto) return pronto;
  const dir = diretorioPacote(pacote.id);
  const arquivos = Object.entries(pacote.arquivos).map(([nome, hash]) => {
    const conteudo = readFileSync(join(dir, nome));
    const real = createHash('sha256').update(conteudo).digest('hex');
    if (real !== hash) {
      throw new Error(`Hash divergente no artefato ${pacote.id}/${nome}`);
    }
    return { fileName: nome, contents: conteudo.toString('utf8') };
  });
  cache.set(pacote.id, arquivos);
  return arquivos;
}

/**
 * Valida a DPS contra o pacote fixo da versão. Sem pacote autorizado para o
 * par versão/ambiente, falha fechado. A validação roda em sistema de arquivos
 * em memória (WASM), sem rede, e com --nonet.
 */
export async function validarDpsXsd(
  xml: string,
  versao: string,
  ambiente: NfseAmbiente,
): Promise<ResultadoXsd> {
  return validarXsd(xml, versao, ambiente, 'DPS');
}

export async function validarEventoXsd(
  xml: string,
  versao: string,
  ambiente: NfseAmbiente,
): Promise<ResultadoXsd> {
  return validarXsd(xml, versao, ambiente, 'EVENTO');
}

async function validarXsd(
  xml: string,
  versao: string,
  ambiente: NfseAmbiente,
  tipo: 'DPS' | 'EVENTO',
): Promise<ResultadoXsd> {
  const pacote = pacoteParaVersao(versao, ambiente);
  if (!pacote) {
    return {
      valido: false,
      pacote: null,
      erros: [`Sem pacote XSD autorizado para ${versao} em ${ambiente}.`],
    };
  }
  if (Buffer.byteLength(xml, 'utf8') > LIMITE_XML_BYTES) {
    return {
      valido: false,
      pacote: pacote.id,
      erros: ['XML acima do limite.'],
    };
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    return { valido: false, pacote: pacote.id, erros: ['DTD não permitido.'] };
  }
  const arquivos = carregarPacote(pacote);
  const nomeRaiz = tipo === 'DPS' ? pacote.raizDps : pacote.raizEvento;
  const raiz = arquivos.find((a) => a.fileName === nomeRaiz)!;
  const resultado = await validateXML({
    xml: [{ fileName: 'documento.xml', contents: xml }],
    schema: [raiz],
    preload: arquivos.filter((a) => a !== raiz),
    modifyArguments: (args) => ['--nonet', ...args],
  });
  return {
    valido: resultado.valid,
    pacote: pacote.id,
    erros: resultado.errors.map((e) => e.message.trim()),
  };
}
