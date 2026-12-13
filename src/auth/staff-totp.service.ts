import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { Secret, TOTP } from 'otpauth';

const VERSAO = 'v1';
const HKDF_INFO = 'kontabb-staff-totp-v1';
const IV_BYTES = 12;
const PERIODO_SEGUNDOS = 30;
const JANELA = 1;
const EMISSOR = 'Kontabb';

export interface TotpAceito {
  /** Contador aceito = floor(now/30) + delta; é o que se grava como último. */
  contador: number;
}

/**
 * Segredo TOTP do staff: geração, cifra em repouso (AES-256-GCM, chave HKDF
 * dedicada, AAD = userId) e verificação com janela ±1.
 */
@Injectable()
export class StaffTotpService {
  constructor(private readonly config: ConfigService) {}

  gerarSegredo(): string {
    return new Secret({ size: 20 }).base32;
  }

  montarOtpauthUri(segredoBase32: string, email: string): string {
    return this.criarTotp(segredoBase32, email).toString();
  }

  cifrarSegredo(segredoBase32: string, userId: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.chave(), iv);
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const dados = Buffer.concat([
      cipher.update(segredoBase32, 'utf8'),
      cipher.final(),
    ]);
    return [
      VERSAO,
      iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      dados.toString('base64url'),
    ].join(':');
  }

  decifrarSegredo(cifrado: string, userId: string): string {
    const partes = cifrado.split(':');
    if (partes.length !== 4 || partes[0] !== VERSAO) {
      throw new Error('Segredo TOTP em formato inválido');
    }
    const iv = Buffer.from(partes[1], 'base64url');
    const tag = Buffer.from(partes[2], 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== 16) {
      throw new Error('Segredo TOTP em formato inválido');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.chave(), iv);
    decipher.setAAD(Buffer.from(userId, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(Buffer.from(partes[3], 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }

  /**
   * Verifica o código com janela ±1. Devolve o contador aceito ou null.
   * O chamador deve gravar o contador com `UPDATE ... WHERE ultimo < contador`.
   */
  verificarCodigo(
    segredoBase32: string,
    codigo: string,
    agora: number = Date.now(),
  ): TotpAceito | null {
    if (!/^\d{6}$/.test(codigo)) return null;
    const delta = this.criarTotp(segredoBase32).validate({
      token: codigo,
      timestamp: agora,
      window: JANELA,
    });
    if (delta === null) return null;
    return {
      contador: Math.floor(agora / 1000 / PERIODO_SEGUNDOS) + delta,
    };
  }

  private criarTotp(segredoBase32: string, email?: string): TOTP {
    return new TOTP({
      issuer: EMISSOR,
      label: email ?? EMISSOR,
      algorithm: 'SHA1',
      digits: 6,
      period: PERIODO_SEGUNDOS,
      secret: Secret.fromBase32(segredoBase32),
    });
  }

  private chave(): Buffer {
    const base = this.config.get<string>('STAFF_TOTP_ENCRYPTION_KEY');
    if (!base || base.length < 32) {
      throw new Error(
        'STAFF_TOTP_ENCRYPTION_KEY deve ter no mínimo 32 caracteres',
      );
    }
    return Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(base, 'utf8'),
        Buffer.alloc(0),
        HKDF_INFO,
        32,
      ),
    );
  }
}
