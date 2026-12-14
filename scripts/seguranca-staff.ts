#!/usr/bin/env node
import { resolve } from 'node:path';
import { userInfo } from 'node:os';
import { NestFactory } from '@nestjs/core';
import {
  gravarConviteEmArquivo,
  validarSaidaDoConvite,
} from '../src/auth/convite-saida-arquivo';
import { StaffSecurityAdminService } from '../src/auth/staff-security-admin.service';
import { StaffSecurityModule } from '../src/auth/staff-security.module';

type Subcomando = 'emitir-convite' | 'recuperar-autenticador';
interface Options {
  subcomando: Subcomando;
  execute: boolean;
  confirmoIdentidade: boolean;
  email?: string;
  tipo?: 'ativacao' | 'navegador';
  executor?: string;
  justificativa?: string;
  validadeMinutos?: number;
  expectDatabase?: string;
  expectHost?: string;
  saidaArquivo?: string;
}

const USO = `Uso:
  seguranca-staff.ts emitir-convite --email <staff> --tipo ativacao|navegador --executor "<nome>" --justificativa "<texto>" --confirmo-identidade [--validade-minutos 30] [--saida-arquivo <caminho absoluto>] [--execute --expect-database <banco> --expect-host <host>]
  seguranca-staff.ts recuperar-autenticador --email <staff> --executor "<nome>" --justificativa "<texto>" --confirmo-identidade [--validade-minutos 30] [--saida-arquivo <caminho absoluto>] [--execute --expect-database <banco> --expect-host <host>]
Sem --execute o comando só simula e não grava nada.`;

function parseOptions(argv: string[]): Options {
  const [subcomando, ...resto] = argv;
  if (
    subcomando !== 'emitir-convite' &&
    subcomando !== 'recuperar-autenticador'
  )
    throw new Error(`Subcomando inválido.\n${USO}`);
  const options: Options = {
    subcomando,
    execute: false,
    confirmoIdentidade: false,
  };
  for (let index = 0; index < resto.length; index++) {
    const arg = resto[index];
    if (arg === '--execute') {
      options.execute = true;
      continue;
    }
    if (arg === '--confirmo-identidade') {
      options.confirmoIdentidade = true;
      continue;
    }
    const value = resto[++index];
    if (!value) throw new Error(`Falta o valor de ${arg}.`);
    if (arg === '--email') options.email = value;
    else if (arg === '--tipo') {
      if (value !== 'ativacao' && value !== 'navegador')
        throw new Error('--tipo deve ser ativacao ou navegador.');
      options.tipo = value;
    } else if (arg === '--executor') options.executor = value;
    else if (arg === '--justificativa') options.justificativa = value;
    else if (arg === '--validade-minutos') {
      if (!/^\d+$/.test(value))
        throw new Error('--validade-minutos deve ser um inteiro.');
      options.validadeMinutos = Number(value);
    } else if (arg === '--expect-database') options.expectDatabase = value;
    else if (arg === '--expect-host') options.expectHost = value;
    else if (arg === '--saida-arquivo') options.saidaArquivo = value;
    else throw new Error(`Argumento inválido: ${arg}.`);
  }
  return options;
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (!options.email) throw new Error('Falta --email.');
  if (!options.executor) throw new Error('Falta --executor.');
  if (!options.justificativa) throw new Error('Falta --justificativa.');
  if (!options.confirmoIdentidade)
    throw new Error(
      '--confirmo-identidade é obrigatório: confirme a identidade do titular por um canal independente antes de emitir.',
    );
  if (options.subcomando === 'emitir-convite' && !options.tipo)
    throw new Error('Falta --tipo ativacao|navegador.');
  // Falha antes de emitir: o convite só existe depois do commit.
  if (options.saidaArquivo)
    validarSaidaDoConvite(options.saidaArquivo, resolve(__dirname, '..'));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL não configurada.');
  const host = new URL(databaseUrl).hostname;
  if (options.execute && (!options.expectDatabase || !options.expectHost))
    throw new Error('--execute exige --expect-database e --expect-host.');

  const app = await NestFactory.createApplicationContext(StaffSecurityModule, {
    logger: ['error'],
  });
  try {
    const admin = app.get(StaffSecurityAdminService);
    const identidade = await admin.identidadeBanco();
    process.stdout.write(
      `${JSON.stringify({ host, database: identidade.database, servidor: identidade.servidor }, null, 2)}\n`,
    );
    if (
      options.expectDatabase &&
      options.expectDatabase !== identidade.database
    )
      throw new Error('O nome do banco não corresponde a --expect-database.');
    if (options.expectHost && options.expectHost !== host)
      throw new Error('O host não corresponde a --expect-host.');

    const pedido = {
      email: options.email,
      operador: `${options.executor} (so:${userInfo().username})`,
      justificativa: options.justificativa,
      validadeMinutos: options.validadeMinutos,
      simular: !options.execute,
    };
    const resultado =
      options.subcomando === 'emitir-convite'
        ? await admin.emitirConvite({
            ...pedido,
            finalidade:
              options.tipo === 'navegador'
                ? 'CADASTRO_NAVEGADOR'
                : 'ATIVACAO_TOTP',
          })
        : await admin.recuperarAutenticador(pedido);

    if (resultado.simulado) {
      process.stdout.write(
        `MODO SIMULAÇÃO: nada foi gravado. Usuário ${resultado.userId}, finalidade ${resultado.finalidade}, validade até ${resultado.expiraEm.toISOString()}. Para aplicar, repita com --execute --expect-database <banco> --expect-host <host>.\n`,
      );
      return;
    }
    if (options.saidaArquivo && resultado.convite) {
      const caminho = gravarConviteEmArquivo(
        options.saidaArquivo,
        resultado.convite,
        resolve(__dirname, '..'),
      );
      process.stdout.write(
        `Convite ${resultado.conviteId} (${resultado.finalidade}) emitido para o usuário ${resultado.userId}; expira em ${resultado.expiraEm.toISOString()}. Gravado em ${caminho} (modo 0600). Repasse ao titular por canal separado do e-mail e apague o arquivo depois.\n`,
      );
      return;
    }
    process.stdout.write(
      [
        `Convite ${resultado.conviteId} (${resultado.finalidade}) emitido para o usuário ${resultado.userId}; expira em ${resultado.expiraEm.toISOString()}.`,
        'ATENÇÃO: o convite abaixo é mostrado UMA ÚNICA VEZ e não pode ser recuperado. Repasse ao titular por um canal separado do e-mail e não o registre em chat, ticket ou log.',
        resultado.convite,
        '',
      ].join('\n'),
    );
  } finally {
    await app.close();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `Falha no comando de segurança: ${error instanceof Error ? error.message : 'erro desconhecido'}\n`,
  );
  process.exitCode = 1;
});
