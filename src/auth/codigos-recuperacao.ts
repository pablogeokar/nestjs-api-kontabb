import { randomBytes } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { codigosRecuperacao } from '../database/schema';
import { sha256Hex } from './security-tokens';
import type { DbTransaction } from './staff-security.service';

export const CODIGOS_RECUPERACAO_QUANTIDADE = 10;
// Mesmo alfabeto de 32 símbolos dos códigos curtos (`byte & 31` sem viés).
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TAMANHO = 12;

/** Código canônico XXXX-XXXX-XXXX a partir da digitação do cliente. */
export function normalizarCodigoRecuperacao(entrada: string): string {
  const compacto = entrada.replace(/[\s-]/g, '').toUpperCase();
  return compacto.length === TAMANHO
    ? `${compacto.slice(0, 4)}-${compacto.slice(4, 8)}-${compacto.slice(8)}`
    : compacto;
}

export function hashCodigoRecuperacao(userId: string, codigo: string): string {
  return sha256Hex(`${userId}:${normalizarCodigoRecuperacao(codigo)}`);
}

function gerarCodigo(): string {
  const bytes = randomBytes(TAMANHO);
  let texto = '';
  for (let i = 0; i < TAMANHO; i += 1) texto += ALFABETO[bytes[i] & 31];
  return `${texto.slice(0, 4)}-${texto.slice(4, 8)}-${texto.slice(8)}`;
}

/**
 * Apaga os códigos anteriores e grava 10 novos (só o hash). Devolve os
 * códigos em claro uma única vez, para a resposta ao titular.
 */
export async function substituirCodigosRecuperacao(
  tx: DbTransaction,
  userId: string,
): Promise<string[]> {
  await tx
    .delete(codigosRecuperacao)
    .where(eq(codigosRecuperacao.userId, userId));
  const codigos = new Set<string>();
  while (codigos.size < CODIGOS_RECUPERACAO_QUANTIDADE) {
    codigos.add(gerarCodigo());
  }
  const lista = [...codigos];
  await tx.insert(codigosRecuperacao).values(
    lista.map((codigo) => ({
      userId,
      codigoHash: hashCodigoRecuperacao(userId, codigo),
    })),
  );
  return lista;
}

/** Uso único: `UPDATE ... WHERE usado_em IS NULL`; só uma chamada vence. */
export async function consumirCodigoRecuperacao(
  tx: DbTransaction,
  userId: string,
  codigo: string,
): Promise<boolean> {
  const rows = await tx
    .update(codigosRecuperacao)
    .set({ usadoEm: new Date() })
    .where(
      and(
        eq(codigosRecuperacao.userId, userId),
        eq(
          codigosRecuperacao.codigoHash,
          hashCodigoRecuperacao(userId, codigo),
        ),
        isNull(codigosRecuperacao.usadoEm),
      ),
    )
    .returning({ id: codigosRecuperacao.id });
  return rows.length === 1;
}

export async function contarCodigosRestantes(
  leitor: Pick<DbTransaction, 'select'>,
  userId: string,
): Promise<number> {
  const [row] = await leitor
    .select({ total: sql<number>`count(*)::int` })
    .from(codigosRecuperacao)
    .where(
      and(
        eq(codigosRecuperacao.userId, userId),
        isNull(codigosRecuperacao.usadoEm),
      ),
    );
  return Number(row?.total ?? 0);
}
