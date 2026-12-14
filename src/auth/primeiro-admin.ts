import { and, eq, isNotNull, sql } from 'drizzle-orm';
import {
  convitesSeguranca,
  navegadoresPrimeiroCadastro,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { sha256Hex } from './security-tokens';
import type { DbTransaction } from './staff-security.service';
import { erroHttp } from './staff-errors';

export const OPERADOR_INICIAL = 'sistema:primeiro-admin';
export const vinculoInicial = (desafioId: string, email: string) =>
  sha256Hex(JSON.stringify([desafioId, email]));

export async function primeiroAdminDisponivel(
  db: Pick<DbTransaction, 'select'>,
) {
  const [marco] = await db
    .select({ id: navegadoresPrimeiroCadastro.id })
    .from(navegadoresPrimeiroCadastro)
    .limit(1);
  if (marco) return false;
  const [ativo] = await db
    .select({ id: user.id })
    .from(user)
    .innerJoin(usuariosSeguranca, eq(user.id, usuariosSeguranca.userId))
    .where(
      and(eq(user.role, 'ADMIN'), isNotNull(usuariosSeguranca.totpAtivadoEm)),
    )
    .limit(1);
  return !ativo;
}

export function indisponivel() {
  return erroHttp(
    409,
    'ATIVACAO_INICIAL_INDISPONIVEL',
    'Ativação inicial indisponível.',
  );
}

// Serializa a primeira ativação com outras confirmações de staff. A exigência
// e o primeiro navegador só persistem se toda a confirmação for concluída.
export async function prepararPrimeiroAdmin(
  tx: DbTransaction,
  desafio: { id: string; userId: string; conviteId: string | null },
) {
  if (!desafio.conviteId) return false;
  await tx.execute(sql`select pg_advisory_xact_lock(731452, 1)`);
  const [convite] = await tx
    .select({ vinculo: convitesSeguranca.justificativa })
    .from(convitesSeguranca)
    .where(
      and(
        eq(convitesSeguranca.id, desafio.conviteId),
        eq(convitesSeguranca.userId, desafio.userId),
        eq(convitesSeguranca.operador, OPERADOR_INICIAL),
      ),
    );
  if (!convite) return false;
  const [admin] = await tx
    .select({ email: user.email })
    .from(user)
    .where(and(eq(user.id, desafio.userId), eq(user.role, 'ADMIN')))
    .for('share');
  if (
    !admin ||
    convite.vinculo !== vinculoInicial(desafio.id, admin.email) ||
    !(await primeiroAdminDisponivel(tx))
  )
    throw indisponivel();
  await tx
    .update(usuariosSeguranca)
    .set({ protecaoExigidaEm: new Date() })
    .where(eq(usuariosSeguranca.userId, desafio.userId));
  return true;
}
