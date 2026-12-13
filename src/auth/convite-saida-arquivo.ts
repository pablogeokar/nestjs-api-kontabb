import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

/**
 * Valida o destino antes de emitir o convite: caminho absoluto, pasta já
 * existente, arquivo inexistente e fora do repositório (onde o segredo poderia
 * ser versionado por engano). Devolve o caminho resolvido.
 */
export function validarSaidaDoConvite(
  caminho: string,
  raizRepositorio: string,
): string {
  if (!isAbsolute(caminho)) {
    throw new Error('--saida-arquivo exige caminho absoluto.');
  }
  const alvo = resolve(caminho);
  const final = join(realpathSync(dirname(alvo)), basename(alvo));
  const dentro = relative(realpathSync(raizRepositorio), final);
  const fora =
    dentro === '..' || dentro.startsWith('..' + sep) || isAbsolute(dentro);
  if (!fora) {
    throw new Error('--saida-arquivo não pode ficar dentro do repositório.');
  }
  if (existsSync(alvo)) {
    throw new Error('--saida-arquivo já existe e não é sobrescrito.');
  }
  return alvo;
}

/** Grava o convite em arquivo novo com modo 0600 (flag `wx`: nunca sobrescreve). */
export function gravarConviteEmArquivo(
  caminho: string,
  conteudo: string,
  raizRepositorio: string,
): string {
  const alvo = validarSaidaDoConvite(caminho, raizRepositorio);
  const fd = openSync(alvo, 'wx', 0o600);
  try {
    chmodSync(alvo, 0o600);
    writeSync(fd, `${conteudo}\n`);
  } finally {
    closeSync(fd);
  }
  return alvo;
}
