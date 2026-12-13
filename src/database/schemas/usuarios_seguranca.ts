import { bigint, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { user } from './user';

// Linha serializadora de segurança por usuário: emissão de sessão e invalidação
// fazem SELECT ... FOR UPDATE nela. Ausência de linha = versão 1 sem TOTP.
export const usuariosSeguranca = pgTable('usuarios_seguranca', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  versaoSeguranca: integer('versao_seguranca').notNull().default(1),
  totpSegredoCifrado: text('totp_segredo_cifrado'),
  totpAtivadoEm: timestamp('totp_ativado_em'),
  totpUltimoContador: bigint('totp_ultimo_contador', { mode: 'number' }),
  // Habilitação presencial pelo painel: não nulo = conta sob a exigência.
  protecaoExigidaEm: timestamp('protecao_exigida_em'),
});
