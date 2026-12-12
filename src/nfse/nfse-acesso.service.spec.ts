import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { NfseAcessoService } from './nfse-acesso.service';
import {
  normalizarModulos,
  temEmissaoNfse,
} from '../clientes/clientes.modulos';
import type { CurrentUser } from '../common/types';

const user = (extra: Partial<CurrentUser> = {}): CurrentUser => ({
  id: 'u1',
  name: 'n',
  email: 'e',
  role: 'CLIENTE',
  ...extra,
});
const cliente = (extra: Record<string, unknown> = {}) => ({
  id: 'c1',
  suspenso: false,
  primeiroLogin: false,
  modulosHabilitados: ['EMISSAO_NFSE'],
  ...extra,
});
const build = (c: unknown) =>
  new NfseAcessoService({
    getClientForUser: () => Promise.resolve(c),
  } as never);

describe('módulos legados e NFS-e', () => {
  it('nunca concede NFS-e por padrão, ausência ou malformação', () => {
    for (const v of [undefined, null, 'x', {}]) {
      expect(normalizarModulos(v)).not.toContain('EMISSAO_NFSE');
      expect(temEmissaoNfse(v)).toBe(false);
    }
    expect(normalizarModulos(undefined)).toHaveLength(4);
    expect(normalizarModulos([])).toEqual([]);
    expect(normalizarModulos(['EMISSAO_NFSE', 'X'])).toEqual(['EMISSAO_NFSE']);
  });
});

describe('NfseAcessoService', () => {
  it('autoriza cliente ativo com módulo habilitado', async () => {
    await expect(build(cliente()).autorizar(user())).resolves.toEqual({
      clienteId: 'c1',
    });
  });
  it.each([
    ['prévia', user({ impersonatedBy: 'a' }), cliente()],
    ['equipe', user({ role: 'ADMIN' }), cliente()],
    ['suspenso', user(), cliente({ suspenso: true })],
    ['primeiro login', user(), cliente({ primeiroLogin: true })],
    ['módulo desligado', user(), cliente({ modulosHabilitados: ['FISCAL'] })],
    ['dado legado nulo', user(), cliente({ modulosHabilitados: null })],
  ])('bloqueia %s', async (_n, u, c) => {
    await expect(build(c).autorizar(u)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it('404 sem vínculo', async () => {
    await expect(build(undefined).autorizar(user())).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
