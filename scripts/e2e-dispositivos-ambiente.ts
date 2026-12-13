/**
 * Efeito colateral de importação, que precisa vir antes de qualquer módulo Nest:
 * o ConfigModule valida o ambiente ao ser carregado. Completa só variáveis que
 * a semente não usa de fato, com valores de teste; nunca toca em DATABASE_URL.
 */
import { randomBytes } from 'node:crypto';

const padroes: Record<string, string> = {
  NODE_ENV: 'development',
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  APP_URL: 'http://localhost:3421',
  R2_ACCOUNT_ID: 'teste',
  R2_ACCESS_KEY_ID: 'teste',
  R2_SECRET_ACCESS_KEY: 'teste',
  R2_BUCKET_NAME: 'teste',
  SEFAZ_AMBIENTE: 'HOMOLOGACAO',
  CERTIFICATE_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
};
for (const [nome, valor] of Object.entries(padroes)) {
  process.env[nome] ??= valor;
}
