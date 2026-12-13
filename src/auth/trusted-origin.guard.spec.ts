import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { TrustedOriginGuard, TrustedOriginOnly } from './trusted-origin.guard';

class Controller {
  @TrustedOriginOnly()
  marcado() {}
  livre() {}
}

function contexto(handler: () => void, headers: Record<string, string>) {
  return {
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
    getHandler: () => handler,
    getClass: () => Controller,
  } as unknown as ExecutionContext;
}

describe('TrustedOriginGuard', () => {
  const guard = new TrustedOriginGuard(
    new ConfigService({ APP_URL: 'https://app.kontabb.com.br' }),
    new Reflector(),
  );
  // O Reflector lê os metadados da função original, por isso sem bind.
  /* eslint-disable @typescript-eslint/unbound-method */
  const marcado = Controller.prototype.marcado;
  const livre = Controller.prototype.livre;
  /* eslint-enable @typescript-eslint/unbound-method */

  it('não afeta rotas sem a marca', () => {
    expect(
      guard.canActivate(contexto(livre, { origin: 'https://evil.example' })),
    ).toBe(true);
  });
  it('aceita origem confiável nas rotas marcadas', () => {
    expect(
      guard.canActivate(
        contexto(marcado, { origin: 'https://app.kontabb.com.br' }),
      ),
    ).toBe(true);
  });
  it('recusa origem fora da lista com 403 ORIGEM_NAO_AUTORIZADA', () => {
    try {
      guard.canActivate(contexto(marcado, { origin: 'https://evil.example' }));
      throw new Error('esperava falha');
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: 'ORIGEM_NAO_AUTORIZADA',
      });
    }
  });
  it('sem Origin recusa Sec-Fetch-Site cross-site', () => {
    expect(() =>
      guard.canActivate(contexto(marcado, { 'sec-fetch-site': 'cross-site' })),
    ).toThrow(ForbiddenException);
    expect(guard.canActivate(contexto(marcado, {}))).toBe(true);
  });
});
