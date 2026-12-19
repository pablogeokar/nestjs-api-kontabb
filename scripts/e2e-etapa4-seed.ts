#!/usr/bin/env node
/**
 * Semente da validação ponta a ponta da Etapa 4 (web/playwright.etapa4.config.ts).
 * Só roda contra o PostgreSQL local de teste `kontabb_dispositivos_test`: outro
 * host ou banco é recusado antes de abrir conexão (mesmas travas do piloto).
 *
 * Uso (a partir do build, fora da pasta da API para não carregar o `.env`):
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test \
 *   STAFF_TOTP_ENCRYPTION_KEY=<a mesma chave da API do e2e> \
 *   node <api>/dist/scripts/e2e-etapa4-seed.js <caminho absoluto do JSON novo>
 *
 * Cria: ADMIN confiável (TOTP ativo, navegador inserido direto, sob a exigência
 * pela coluna), um segundo ADMIN que só ocupa o marco do primeiro cadastro,
 * COLABORADOR alvo da habilitação presencial, e três CLIENTEs com empresa e
 * e-mail real de teste (sem proteção, em empresa obrigatória e para o reset).
 * Senhas, segredos e cookies são aleatórios e vão só para o JSON (modo 0600).
 *
 * Com `--limpar` no lugar do JSON, remove os usuários, as empresas e o marco.
 */
import './e2e-dispositivos-ambiente';
import { randomBytes, scrypt } from 'node:crypto';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { inArray, or } from 'drizzle-orm';
import {
  gravarConviteEmArquivo,
  validarSaidaDoConvite,
} from '../src/auth/convite-saida-arquivo';
import { generateToken, sha256Hex } from '../src/auth/security-tokens';
import { StaffSecurityAdminService } from '../src/auth/staff-security-admin.service';
import { StaffSecurityModule } from '../src/auth/staff-security.module';
import { StaffTotpService } from '../src/auth/staff-totp.service';
import { DatabaseService } from '../src/database/database.service';
import {
  account,
  appRateLimits,
  clientes,
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  user,
  usuariosSeguranca,
} from '../src/database/schema';
import { BANCO_DE_TESTE, validarBancoDeTeste } from './e2e-dispositivos-banco';

type Chave =
  | 'adminConfiavel'
  | 'adminMarco'
  | 'colaboradorAlvo'
  | 'primeiroAcesso'
  | 'suspenso'
  | 'clienteLivre'
  | 'clienteObrigatorio'
  | 'clienteReset';

interface UsuarioFixo {
  chave: Chave;
  id: string;
  nome: string;
  email: string;
  role: 'ADMIN' | 'COLABORADOR' | 'CLIENTE';
  /** CLIENTE: CNPJ da empresa e e-mail real (clientes.emails[0]). */
  cnpj?: string;
  emailReal?: string;
  obrigatoria?: boolean;
}

/** IDs e CNPJs fixos, para a limpeza achar o que a execução anterior deixou. */
const USUARIOS: UsuarioFixo[] = [
  {
    chave: 'adminConfiavel',
    id: 'e2e-et4-admin',
    nome: 'Ana Confiável',
    email: 'e2e-et4-admin@kontabb.test',
    role: 'ADMIN',
  },
  {
    chave: 'adminMarco',
    id: 'e2e-et4-admin-marco',
    nome: 'Alice Marco',
    email: 'e2e-et4-admin-marco@kontabb.test',
    role: 'ADMIN',
  },
  {
    chave: 'colaboradorAlvo',
    id: 'e2e-et4-colab',
    nome: 'Caio Presencial',
    email: 'e2e-et4-colab@kontabb.test',
    role: 'COLABORADOR',
  },
  {
    chave: 'primeiroAcesso',
    id: 'e2e-et4-primeiro',
    nome: 'Empresa Primeiro Acesso',
    email: '99400000000404@kontabb.local',
    role: 'CLIENTE',
    cnpj: '99400000000404',
    emailReal: 'e2e-et4-primeiro@kontabb.test',
  },
  {
    chave: 'suspenso',
    id: 'e2e-et4-suspenso',
    nome: 'Empresa Suspensa',
    email: '99400000000505@kontabb.local',
    role: 'CLIENTE',
    cnpj: '99400000000505',
    emailReal: 'e2e-et4-suspenso@kontabb.test',
  },
  {
    chave: 'clienteLivre',
    id: 'e2e-et4-cliente-livre',
    nome: 'Empresa Livre',
    email: '99400000000101@kontabb.local',
    role: 'CLIENTE',
    cnpj: '99400000000101',
    emailReal: 'e2e-et4-livre@kontabb.test',
  },
  {
    chave: 'clienteObrigatorio',
    id: 'e2e-et4-cliente-obrig',
    nome: 'Empresa Obrigatória',
    email: '99400000000202@kontabb.local',
    role: 'CLIENTE',
    cnpj: '99400000000202',
    emailReal: 'e2e-et4-obrigatoria@kontabb.test',
    obrigatoria: true,
  },
  {
    chave: 'clienteReset',
    id: 'e2e-et4-cliente-reset',
    nome: 'Empresa Reset',
    email: '99400000000303@kontabb.local',
    role: 'CLIENTE',
    cnpj: '99400000000303',
    emailReal: 'e2e-et4-reset@kontabb.test',
  },
];

/** Mesmo formato scrypt aceito pelo AuthService (e usado por admin.seed.ts). */
function hashSenha(senha: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return new Promise((resolver, rejeitar) => {
    scrypt(
      senha.normalize('NFKC'),
      salt,
      64,
      { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 },
      (erro, chave) => {
        if (erro) rejeitar(erro);
        else resolver(`${salt}:${chave.toString('hex')}`);
      },
    );
  });
}

async function main() {
  const saida = process.argv[2];
  if (!saida) throw new Error('Informe o caminho absoluto do JSON de saída.');
  const limpar = saida === '--limpar';
  const host = validarBancoDeTeste(process.env.DATABASE_URL);
  if (!limpar) validarSaidaDoConvite(saida, resolve(__dirname, '..'));
  const chaveTotp = process.env.STAFF_TOTP_ENCRYPTION_KEY;
  if (!limpar && (!chaveTotp || chaveTotp.length < 32)) {
    throw new Error('Semente recusada: STAFF_TOTP_ENCRYPTION_KEY ausente.');
  }
  const app = await NestFactory.createApplicationContext(StaffSecurityModule, {
    logger: ['error'],
  });
  try {
    const identidade = await app
      .get(StaffSecurityAdminService)
      .identidadeBanco();
    if (identidade.database !== BANCO_DE_TESTE) {
      throw new Error(
        `Semente recusada: o servidor respondeu com o banco ${identidade.database}.`,
      );
    }
    const { db } = app.get(DatabaseService);
    const ids = USUARIOS.map((u) => u.id);
    const emails = USUARIOS.map((u) => u.email);
    const cnpjs = USUARIOS.flatMap((u) => (u.cnpj ? [u.cnpj] : []));
    const apagar = async (tx: Pick<typeof db, 'delete'>) => {
      await tx.delete(clientes).where(inArray(clientes.cnpj, cnpjs));
      await tx
        .delete(navegadoresPrimeiroCadastro)
        .where(inArray(navegadoresPrimeiroCadastro.userId, ids));
      // O delete do usuário leva junto, por cascata, conta, sessões, TOTP,
      // convites, navegadores, solicitações, desafios, códigos e tokens.
      await tx
        .delete(user)
        .where(or(inArray(user.id, ids), inArray(user.email, emails)));
    };
    if (limpar) {
      await db.transaction(async (tx) => apagar(tx));
      process.stdout.write(
        `Semente da Etapa 4 removida de ${host}/${BANCO_DE_TESTE}: usuários, empresas e marcador do primeiro cadastro.\n`,
      );
      return;
    }
    const totp = new StaffTotpService({
      get: (nome: string) => process.env[nome],
    } as unknown as ConfigService);
    const senhas = new Map<string, string>();
    const hashes = new Map<string, string>();
    for (const u of USUARIOS) {
      const senha = randomBytes(18).toString('base64url');
      senhas.set(u.id, senha);
      hashes.set(u.id, await hashSenha(senha));
    }
    const segredoTotp = totp.gerarSegredo();
    const empresas = new Map<string, string>();
    const cookieAdmin = generateToken();
    const cookieMarco = generateToken();
    await db.transaction(async (tx) => {
      await apagar(tx);
      await tx.delete(navegadoresPrimeiroCadastro);
      await tx.delete(appRateLimits);
      for (const u of USUARIOS) {
        await tx.insert(user).values({
          id: u.id,
          name: u.nome,
          email: u.email,
          emailVerified: true,
          role: u.role,
        });
        await tx.insert(account).values({
          id: `${u.id}-credencial`,
          accountId: u.id,
          providerId: 'credential',
          userId: u.id,
          password: hashes.get(u.id)!,
        });
        if (u.cnpj) {
          const [empresa] = await tx
            .insert(clientes)
            .values({
              cnpj: u.cnpj,
              razaoSocial: u.nome,
              emails: [u.emailReal!],
              userId: u.id,
              primeiroLogin: u.chave === 'primeiroAcesso',
              suspenso: u.chave === 'suspenso',
              suspensoEm: u.chave === 'suspenso' ? new Date() : null,
              protecaoObrigatoria: u.obrigatoria === true,
              protecaoObrigatoriaEm: u.obrigatoria ? new Date() : null,
            })
            .returning({ id: clientes.id });
          empresas.set(u.id, empresa.id);
        }
      }
      if (process.env.E2E_PRIMEIRO_ADMIN === '1') return;
      // ADMIN confiável: autenticador ativo, sob a exigência pela coluna e com
      // navegador inserido direto (não toca o marco do primeiro cadastro).
      await tx.insert(usuariosSeguranca).values({
        userId: 'e2e-et4-admin',
        totpSegredoCifrado: totp.cifrarSegredo(segredoTotp, 'e2e-et4-admin'),
        totpAtivadoEm: new Date(),
        protecaoExigidaEm: new Date(),
      });
      await tx.insert(navegadoresAutorizados).values({
        userId: 'e2e-et4-admin',
        nome: 'Chrome do escritório',
        segredoHash: sha256Hex(cookieAdmin),
        criadoVia: 'CONVITE',
        expiraEm: null,
      });
      // Segundo ADMIN: só ocupa o marco, fechando o auto-cadastro do primeiro.
      const [marco] = await tx
        .insert(navegadoresAutorizados)
        .values({
          userId: 'e2e-et4-admin-marco',
          nome: 'Navegador do marco',
          segredoHash: sha256Hex(cookieMarco),
          criadoVia: 'PRIMEIRO',
          expiraEm: null,
        })
        .returning({ id: navegadoresAutorizados.id });
      await tx.insert(navegadoresPrimeiroCadastro).values({
        navegadorId: marco.id,
        userId: 'e2e-et4-admin-marco',
      });
    });
    const conteudo = JSON.stringify(
      {
        usuarios: Object.fromEntries(
          USUARIOS.map((u) => [
            u.chave,
            {
              id: u.id,
              nome: u.nome,
              email: u.email,
              role: u.role,
              senha: senhas.get(u.id),
              ...(u.cnpj
                ? {
                    cnpj: u.cnpj,
                    emailReal: u.emailReal,
                    clienteId: empresas.get(u.id),
                  }
                : {}),
              ...(u.chave === 'adminConfiavel'
                ? { segredoTotp, cookieNavegador: cookieAdmin }
                : {}),
            },
          ]),
        ),
      },
      null,
      2,
    );
    const caminho = gravarConviteEmArquivo(
      saida,
      conteudo,
      resolve(__dirname, '..'),
    );
    process.stdout.write(
      `Semente da Etapa 4 aplicada em ${host}/${BANCO_DE_TESTE}: ${USUARIOS.length} usuários. Dados gravados em ${caminho} (modo 0600).\n`,
    );
  } finally {
    await app.close();
  }
}

void main().catch((erro: unknown) => {
  process.stderr.write(
    `Falha na semente: ${erro instanceof Error ? erro.message : 'erro desconhecido'}\n`,
  );
  process.exitCode = 1;
});
