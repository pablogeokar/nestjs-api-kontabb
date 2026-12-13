#!/usr/bin/env node
/**
 * Semente da validação ponta a ponta do piloto de navegadores confiáveis
 * (web/playwright.dispositivos.config.ts). Só roda contra o PostgreSQL local de
 * teste `kontabb_dispositivos_test`: qualquer outro host ou banco é recusado
 * antes de abrir conexão.
 *
 * Uso (a partir do build, fora da pasta da API para não carregar o `.env`):
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test \
 *   node <api>/dist/scripts/e2e-dispositivos-seed.js <caminho absoluto do JSON novo>
 *
 * Idempotente: recria os quatro usuários fixos e zera o estado de navegadores
 * (inclusive o marcador do primeiro cadastro) a cada execução. Senhas e
 * convites são aleatórios e vão só para o JSON (modo 0600), nunca para a saída.
 *
 * Com `--limpar` no lugar do JSON, só remove os usuários fixos e o marcador do
 * primeiro cadastro que eles ocuparam (teardown do Playwright), para o banco
 * voltar ao estado que os specs PostgreSQL da API esperam.
 */
import './e2e-dispositivos-ambiente';
import { randomBytes, scrypt } from 'node:crypto';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { inArray, or } from 'drizzle-orm';
import {
  gravarConviteEmArquivo,
  validarSaidaDoConvite,
} from '../src/auth/convite-saida-arquivo';
import { StaffSecurityAdminService } from '../src/auth/staff-security-admin.service';
import { StaffSecurityModule } from '../src/auth/staff-security.module';
import { DatabaseService } from '../src/database/database.service';
import {
  account,
  appRateLimits,
  navegadoresPrimeiroCadastro,
  user,
} from '../src/database/schema';

const BANCO_DE_TESTE = 'kontabb_dispositivos_test';
const HOSTS_LOCAIS = ['localhost', '127.0.0.1'];

interface UsuarioFixo {
  chave: 'adminPiloto' | 'colaboradorPiloto' | 'adminForaDoPiloto' | 'cliente';
  id: string;
  nome: string;
  email: string;
  role: 'ADMIN' | 'COLABORADOR' | 'CLIENTE';
  piloto: boolean;
}

/** IDs fixos: a config do Playwright os repete em STAFF_DEVICE_PILOT_USER_IDS. */
const USUARIOS: UsuarioFixo[] = [
  {
    chave: 'adminPiloto',
    id: 'e2e-disp-admin-piloto',
    nome: 'Ana Piloto',
    email: 'e2e-admin-piloto@kontabb.test',
    role: 'ADMIN',
    piloto: true,
  },
  {
    chave: 'colaboradorPiloto',
    id: 'e2e-disp-colab-piloto',
    nome: 'Caio Piloto',
    email: 'e2e-colab-piloto@kontabb.test',
    role: 'COLABORADOR',
    piloto: true,
  },
  {
    chave: 'adminForaDoPiloto',
    id: 'e2e-disp-admin-fora',
    nome: 'Alice Fora',
    email: 'e2e-admin-fora@kontabb.test',
    role: 'ADMIN',
    piloto: false,
  },
  {
    chave: 'cliente',
    id: 'e2e-disp-cliente',
    nome: 'Cliente Teste',
    email: 'e2e-cliente@kontabb.test',
    role: 'CLIENTE',
    piloto: false,
  },
];

/** Recusa tudo que não seja o banco de teste local, antes de qualquer conexão. */
function validarBancoDeTeste(databaseUrl: string | undefined): string {
  if (!databaseUrl) throw new Error('DATABASE_URL não configurada.');
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL inválida.');
  }
  if (!HOSTS_LOCAIS.includes(url.hostname)) {
    throw new Error(
      'Semente recusada: o host do banco não é local (localhost ou 127.0.0.1).',
    );
  }
  if (url.pathname !== `/${BANCO_DE_TESTE}`) {
    throw new Error(`Semente recusada: o banco deve ser ${BANCO_DE_TESTE}.`);
  }
  return url.hostname;
}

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
  // Falha antes de tocar no banco se o destino for inválido.
  if (!limpar) validarSaidaDoConvite(saida, resolve(__dirname, '..'));

  const app = await NestFactory.createApplicationContext(StaffSecurityModule, {
    logger: ['error'],
  });
  try {
    const admin = app.get(StaffSecurityAdminService);
    const identidade = await admin.identidadeBanco();
    if (identidade.database !== BANCO_DE_TESTE) {
      throw new Error(
        `Semente recusada: o servidor respondeu com o banco ${identidade.database}.`,
      );
    }
    const { db } = app.get(DatabaseService);
    const ids = USUARIOS.map((u) => u.id);
    const emails = USUARIOS.map((u) => u.email);
    if (limpar) {
      await db.transaction(async (tx) => {
        await tx
          .delete(navegadoresPrimeiroCadastro)
          .where(inArray(navegadoresPrimeiroCadastro.userId, ids));
        await tx
          .delete(user)
          .where(or(inArray(user.id, ids), inArray(user.email, emails)));
      });
      process.stdout.write(
        `Semente removida de ${host}/${BANCO_DE_TESTE}: usuários fixos e marcador do primeiro cadastro.\n`,
      );
      return;
    }

    const senhas = new Map<string, string>();
    const hashes = new Map<string, string>();
    for (const u of USUARIOS) {
      const senha = randomBytes(18).toString('base64url');
      senhas.set(u.id, senha);
      hashes.set(u.id, await hashSenha(senha));
    }

    await db.transaction(async (tx) => {
      // O delete do usuário leva junto, por cascata, conta, sessões, TOTP,
      // convites, navegadores, solicitações, desafios e pareamentos.
      await tx
        .delete(user)
        .where(or(inArray(user.id, ids), inArray(user.email, emails)));
      // Sem FK de propósito: sem isto o auto-cadastro do primeiro navegador
      // ficaria fechado depois da primeira execução.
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
      }
    });

    const convites = new Map<string, string>();
    for (const u of USUARIOS.filter((x) => x.piloto)) {
      const resultado = await admin.emitirConvite({
        email: u.email,
        finalidade: 'ATIVACAO_TOTP',
        operador: 'e2e-dispositivos-seed',
        justificativa: 'Validação automatizada do piloto em banco de teste',
        simular: false,
      });
      if (!resultado.convite) throw new Error('Convite não gerado.');
      convites.set(u.id, resultado.convite);
    }

    const conteudo = JSON.stringify(
      {
        pilotIds: USUARIOS.filter((u) => u.piloto)
          .map((u) => u.id)
          .join(','),
        usuarios: Object.fromEntries(
          USUARIOS.map((u) => [
            u.chave,
            {
              id: u.id,
              nome: u.nome,
              email: u.email,
              role: u.role,
              senha: senhas.get(u.id),
              ...(convites.has(u.id) ? { convite: convites.get(u.id) } : {}),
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
      `Semente aplicada em ${host}/${BANCO_DE_TESTE}: ${USUARIOS.length} usuários e ${convites.size} convites. Dados gravados em ${caminho} (modo 0600).\n`,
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
