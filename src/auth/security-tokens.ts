import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Sem I, O, 0 e 1 para evitar ambiguidade na digitação. 32 símbolos, então
// `byte & 31` não introduz viés.
const ALFABETO_CODIGO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TAMANHO_CODIGO = 8;
const TAMANHO_CONVITE_CURTO = 10;

/** Token aleatório de 32 bytes em base64url (segredo de cookie, convite etc.). */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/** SHA-256 em hex. Só o hash de tokens de alta entropia vai ao banco. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Comparação em tempo constante de duas strings (hashes hex, por exemplo). */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a, 'utf8').digest();
  const right = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(left, right);
}

/** Código curto de 8 caracteres no formato XXXX-XXXX. */
export function generateShortCode(): string {
  const bytes = randomBytes(TAMANHO_CODIGO);
  let code = '';
  for (let i = 0; i < TAMANHO_CODIGO; i += 1) {
    code += ALFABETO_CODIGO[bytes[i] & 31];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Normaliza a digitação do código curto para o formato canônico XXXX-XXXX. */
export function normalizeShortCode(input: string): string {
  const compact = input.replace(/[\s-]/g, '').toUpperCase();
  return compact.length === TAMANHO_CODIGO
    ? `${compact.slice(0, 4)}-${compact.slice(4)}`
    : compact;
}

/**
 * Convite curto digitável (XXXXX-XXXXX, 50 bits) emitido pelo painel para a
 * habilitação presencial. Uso único, 15 minutos, 5 tentativas por desafio.
 */
export function generateInviteCode(): string {
  const bytes = randomBytes(TAMANHO_CONVITE_CURTO);
  let code = '';
  for (let i = 0; i < TAMANHO_CONVITE_CURTO; i += 1) {
    code += ALFABETO_CODIGO[bytes[i] & 31];
  }
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/**
 * Forma canônica do convite que vai ao hash: convites `kvc_` (comando
 * operacional) ficam como estão; o código curto perde espaços e hífen, vai
 * para maiúsculas e volta ao formato XXXXX-XXXXX.
 */
export function normalizeInvite(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith('kvc_')) return trimmed;
  const compact = trimmed.replace(/[\s-]/g, '').toUpperCase();
  return compact.length === TAMANHO_CONVITE_CURTO
    ? `${compact.slice(0, 5)}-${compact.slice(5)}`
    : compact;
}
