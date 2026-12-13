const ORIGENS_PRODUCAO = [
  'https://www.kontabb.com.br',
  'https://kontabb.com.br',
];
const ORIGEM_DESENVOLVIMENTO = 'http://localhost:3000';

export interface TrustedOriginsOptions {
  appUrl: string;
  isProduction: boolean;
}

/**
 * Lista exata de origens do web aceitas pelo CORS e pelas rotas de segurança.
 * Origens de desenvolvimento só entram fora de produção.
 */
export function buildTrustedOrigins({
  appUrl,
  isProduction,
}: TrustedOriginsOptions): string[] {
  return [
    ...new Set([
      ...ORIGENS_PRODUCAO,
      appUrl,
      ...(isProduction ? [] : [ORIGEM_DESENVOLVIMENTO]),
    ]),
  ];
}

/** Comparação exata (sem prefixo, sem curinga) da origem informada. */
export function isTrustedOrigin(
  origin: string | undefined | null,
  trustedOrigins: readonly string[],
): boolean {
  return typeof origin === 'string' && trustedOrigins.includes(origin);
}
