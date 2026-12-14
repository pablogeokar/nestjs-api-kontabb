import 'reflect-metadata';
import { UsuariosController } from '../usuarios/usuarios.controller';
import { AuthAdminClienteSegurancaController } from './auth-admin-cliente-seguranca.controller';
import { AuthClienteProtecaoController } from './auth-cliente-protecao.controller';
import { AuthMfaController } from './auth-mfa.controller';
import { TRUSTED_ORIGIN_KEY, TrustedOriginGuard } from './trusted-origin.guard';

type Classe = { prototype: object };
const rotas: Array<[Classe, string]> = [
  [AuthMfaController, 'solicitarNavegadorCliente'],
  [AuthClienteProtecaoController, 'abrir'],
  [AuthClienteProtecaoController, 'codigo'],
  [AuthClienteProtecaoController, 'iniciar'],
  [AuthClienteProtecaoController, 'confirmar'],
  [AuthClienteProtecaoController, 'regenerar'],
  [AuthClienteProtecaoController, 'aprovar'],
  [AuthClienteProtecaoController, 'recusar'],
  [AuthAdminClienteSegurancaController, 'definirObrigatoria'],
  [AuthAdminClienteSegurancaController, 'resetar'],
];

function guardas(alvo: object): unknown[] {
  return (
    (Reflect.getMetadata('__guards__', alvo) as unknown[] | undefined) ?? []
  );
}

describe('rotas de mutação da etapa 4 exigem Origin confiável', () => {
  it.each(rotas)(
    '%p.%s está marcada com @TrustedOriginOnly',
    (classe, nome) => {
      const handler = Reflect.get(classe.prototype, nome) as object;
      expect(handler).toBeDefined();
      expect(Reflect.getMetadata(TRUSTED_ORIGIN_KEY, handler)).toBe(true);
      expect(
        [...guardas(classe), ...guardas(handler)].includes(TrustedOriginGuard),
      ).toBe(true);
    },
  );

  it('habilitar-seguranca (UsuariosController) está marcada com @TrustedOriginOnly', () => {
    const handler = Reflect.get(
      UsuariosController.prototype,
      'habilitarSeguranca',
    ) as object;
    expect(handler).toBeDefined();
    expect(Reflect.getMetadata(TRUSTED_ORIGIN_KEY, handler)).toBe(true);
    expect(
      [...guardas(UsuariosController), ...guardas(handler)].includes(
        TrustedOriginGuard,
      ),
    ).toBe(true);
  });
});
