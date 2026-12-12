import { createHash } from 'node:crypto';
import type { StorageService } from '../storage/storage.service';

const SEGMENTO = /^[0-9A-Za-z_-]{1,80}$/;

/**
 * Chave de objeto privada e imutável: nfse/<ambiente>/<empresa>/<emissão>/<nome>.
 * O prefixo de ambiente separa homologação e simulação de produção mesmo
 * dentro de um bucket compartilhado.
 */
export function chaveObjetoNfse(
  ambiente: string,
  clienteId: string,
  emissaoId: string,
  nome: string,
): string {
  for (const s of [ambiente, clienteId, emissaoId]) {
    if (!SEGMENTO.test(s)) throw new Error('Segmento de chave inválido.');
  }
  if (!/^[0-9A-Za-z_.-]{1,120}$/.test(nome) || nome.includes('..')) {
    throw new Error('Nome de objeto inválido.');
  }
  return `nfse/${ambiente}/${clienteId}/${emissaoId}/${nome}`;
}

export function sha256(dados: Buffer): string {
  return createHash('sha256').update(dados).digest('hex');
}

/**
 * Grava uma única vez (If-None-Match). Se a chave já existir, confere que o
 * conteúdo é o mesmo; conteúdo divergente é erro operacional.
 */
export async function gravarImutavel(
  storage: Pick<StorageService, 'uploadIfAbsent' | 'download'>,
  chave: string,
  dados: Buffer,
  tipo: string,
): Promise<void> {
  const criado = await storage.uploadIfAbsent(chave, dados, tipo);
  if (criado) return;
  const atual = await storage.download(chave);
  if (sha256(atual) !== sha256(dados)) {
    throw new Error('Objeto já existe com conteúdo diferente.');
  }
}

/** Lê e confere o hash gravado no banco. */
export async function lerVerificado(
  storage: Pick<StorageService, 'download'>,
  chave: string,
  hashEsperado: string | null,
): Promise<Buffer> {
  const dados = await storage.download(chave);
  if (hashEsperado && sha256(dados) !== hashEsperado) {
    throw new Error('Hash do artefato divergente.');
  }
  return dados;
}
