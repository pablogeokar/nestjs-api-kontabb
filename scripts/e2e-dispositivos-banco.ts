/** Trava compartilhada pelos scripts que só podem tocar o banco local de teste. */
export const BANCO_DE_TESTE = 'kontabb_dispositivos_test';
export const HOSTS_LOCAIS = ['localhost', '127.0.0.1'];

/**
 * Recusa tudo que não seja o banco de teste local, antes de qualquer conexão.
 * `quem` só personaliza o início da mensagem de recusa.
 */
export function validarBancoDeTeste(
  databaseUrl: string | undefined,
  quem = 'Semente',
): string {
  if (!databaseUrl) throw new Error('DATABASE_URL não configurada.');
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL inválida.');
  }
  if (!HOSTS_LOCAIS.includes(url.hostname)) {
    throw new Error(
      `${quem} recusada: o host do banco não é local (localhost ou 127.0.0.1).`,
    );
  }
  if (url.pathname !== `/${BANCO_DE_TESTE}`) {
    throw new Error(`${quem} recusada: o banco deve ser ${BANCO_DE_TESTE}.`);
  }
  return url.hostname;
}
