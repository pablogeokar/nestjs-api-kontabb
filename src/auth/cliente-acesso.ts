import { ForbiddenException, SetMetadata } from '@nestjs/common';

export type EstadoCliente = { suspenso: boolean; primeiroLogin: boolean };
export const PRIMEIRO_ACESSO = 'primeiroAcesso';
export const PermitirPrimeiroAcesso = () => SetMetadata(PRIMEIRO_ACESSO, true);

/** A sessão mínima e o logout são resolvidos diretamente no AuthController. */
export function exigirAcessoCliente(
  estado: EstadoCliente | null,
  permitirPrimeiroAcesso = false,
): void {
  if (
    !estado ||
    typeof estado.suspenso !== 'boolean' ||
    typeof estado.primeiroLogin !== 'boolean'
  ) {
    throw new ForbiddenException({
      code: 'CLIENTE_SEM_VINCULO',
      message: 'Cliente indisponível.',
    });
  }
  if (estado.suspenso) {
    throw new ForbiddenException({
      code: 'CLIENTE_SUSPENSO',
      message: 'Atendimento suspenso.',
    });
  }
  if (estado.primeiroLogin && !permitirPrimeiroAcesso) {
    throw new ForbiddenException({
      code: 'PRIMEIRO_ACESSO_OBRIGATORIO',
      message: 'Altere a senha provisória antes de continuar.',
    });
  }
}
