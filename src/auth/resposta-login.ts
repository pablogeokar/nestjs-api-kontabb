import type { ClientesService } from '../clientes/clientes.service';
import type { ResultadoAutenticado } from './staff-login.service';

/** Resposta pública comum ao login com navegador reconhecido e ao login com TOTP. */
export async function respostaLogin(
  resultado: ResultadoAutenticado,
  clientes: ClientesService,
) {
  // CLIENTE: o web decide a troca de senha e a suspensão por estas flags.
  const cliente = resultado.usuario.role === 'CLIENTE';
  const primeiroLogin = cliente
    ? await clientes.isFirstLogin(resultado.usuario.id)
    : undefined;
  const suspenso = cliente
    ? await clientes.isClientSuspended(resultado.usuario.id)
    : undefined;
  return {
    status: resultado.status,
    user: {
      id: resultado.usuario.id,
      name: resultado.usuario.name,
      email: resultado.usuario.email,
      role: resultado.usuario.role,
      ...(primeiroLogin !== undefined && { primeiroLogin }),
      ...(suspenso !== undefined && { suspenso }),
    },
    session: { expiraEm: resultado.sessao.expiraEm.toISOString() },
  };
}
