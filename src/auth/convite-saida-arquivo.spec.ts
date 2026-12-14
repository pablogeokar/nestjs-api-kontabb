import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gravarConviteEmArquivo } from './convite-saida-arquivo';

describe('gravarConviteEmArquivo', () => {
  const base = mkdtempSync(join(tmpdir(), 'convite-'));
  const repo = mkdtempSync(join(tmpdir(), 'repo-'));
  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it('grava arquivo novo com modo 0600', () => {
    const caminho = join(base, 'novo.txt');
    expect(gravarConviteEmArquivo(caminho, 'kvc_x', repo)).toBe(caminho);
    expect(readFileSync(caminho, 'utf8')).toBe('kvc_x\n');
    expect(statSync(caminho).mode & 0o777).toBe(0o600);
  });

  it('nunca sobrescreve arquivo existente', () => {
    const caminho = join(base, 'existente.txt');
    writeFileSync(caminho, 'antigo');
    expect(() => gravarConviteEmArquivo(caminho, 'kvc_x', repo)).toThrow(
      'já existe',
    );
    expect(readFileSync(caminho, 'utf8')).toBe('antigo');
  });

  it('recusa caminho relativo', () => {
    expect(() => gravarConviteEmArquivo('convite.txt', 'kvc_x', repo)).toThrow(
      'caminho absoluto',
    );
  });

  it('recusa caminho dentro do repositório', () => {
    expect(() =>
      gravarConviteEmArquivo(join(repo, 'convite.txt'), 'kvc_x', repo),
    ).toThrow('dentro do repositório');
  });
  it('recusa pasta interna cujo nome começa com ".."', () => {
    mkdirSync(join(repo, '..algo'));
    expect(() =>
      gravarConviteEmArquivo(join(repo, '..algo', 'c.txt'), 'kvc_x', repo),
    ).toThrow('dentro do repositório');
  });
});
