#!/usr/bin/env node
/**
 * Medição local do custo da autenticação de staff (consultas e escritas por
 * requisição, p50 e p95) contra o PostgreSQL local de teste
 * `kontabb_dispositivos_test`. Qualquer outro host ou banco é recusado antes de
 * abrir conexão. Os números NÃO substituem a medição em homologação.
 *
 * Uso (pelo pnpm, sem --env-file=.env):
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/kontabb_dispositivos_test \
 *   pnpm medir:auth -- --saida-arquivo /caminho/absoluto/novo.md [--volume-sessoes N]
 *
 * Cenários (50 aquecimentos + 300 requisições sequenciais cada):
 *   1. GET /api/auth/session, conta fora da exigência, sessão LEGADA (linha de base)
 *   2. GET /api/auth/session, conta sob a exigência, sessão WEB_STAFF + cookie de navegador
 *   3. GET /api/admin/guias, sessão LEGADA
 *   4. GET /api/admin/guias, sessão WEB_STAFF
 *   5. GET /api/admin/guias, sessão EXTENSAO por Bearer
 *
 * Tudo que é criado tem prefixo `perf-aud` e é apagado no fim (também em erro).
 * Nunca imprime cookie, Bearer, hash, parâmetro SQL, segredo nem corpo de resposta.
 */
import './e2e-dispositivos-ambiente';
import { createHmac, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { like, or, sql } from 'drizzle-orm';
import {
  gravarConviteEmArquivo,
  validarSaidaDoConvite,
} from '../src/auth/convite-saida-arquivo';
import { NavegadoresService } from '../src/auth/navegadores.service';
import { generateToken, sha256Hex } from '../src/auth/security-tokens';
import { deviceCookieName } from '../src/auth/session-policy';
import { DatabaseService } from '../src/database/database.service';
import * as schema from '../src/database/schema';
import type * as AppModuleTipos from '../src/app.module';
import { percentil, redigirPlano } from '../src/common/estatistica-medicao';
import { BANCO_DE_TESTE, validarBancoDeTeste } from './e2e-dispositivos-banco';

const PREFIXO = 'perf-aud';
const AQUECIMENTOS = 50;
const REQUISICOES = 300;
const EXT_FICTICIA = 'a'.repeat(32);

interface Contagem {
  consultas: number;
  escritas: number;
}

interface Cenario {
  nome: string;
  rota: string;
  headers: Record<string, string>;
}

interface Resultado {
  nome: string;
  rota: string;
  requisicoes: number;
  status: number;
  consultasPorRequisicao: number;
  consultasMin: number;
  consultasMax: number;
  escritasPorRequisicao: number;
  p50Ms: number;
  p95Ms: number;
}

function lerArgumentos(argv: string[]) {
  let saida: string | undefined;
  let volume = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--saida-arquivo') saida = argv[++i];
    else if (arg === '--volume-sessoes') {
      volume = Number(argv[++i]);
      if (!Number.isInteger(volume) || volume < 0 || volume > 5_000_000) {
        throw new Error(
          '--volume-sessoes deve ser um inteiro entre 0 e 5000000.',
        );
      }
    } else throw new Error(`Argumento desconhecido: ${arg}`);
  }
  if (!saida) throw new Error('Informe --saida-arquivo com caminho absoluto.');
  return { saida, volume };
}

const ehEscrita = (texto: string) =>
  /^\s*(insert|update|delete)\b/i.test(texto);

const arredondar = (n: number, casas = 2) => Number(n.toFixed(casas));

async function main() {
  const { saida, volume } = lerArgumentos(process.argv.slice(2));
  validarBancoDeTeste(process.env.DATABASE_URL, 'Medição');
  const raizApi = resolve(__dirname, '..');
  // Falha antes de tocar no banco se o destino for inválido.
  validarSaidaDoConvite(saida, raizApi);

  // Ambiente da medição, antes de carregar o AppModule. Nada é ativado:
  // STAFF_DEVICE_ENFORCE_ALL fica explicitamente 'false' e só o usuário
  // medido entra no piloto.
  const adminPiloto = `${PREFIXO}-admin-piloto`;
  const adminLegado = `${PREFIXO}-admin-legado`;
  process.env.THROTTLE_LIMIT_PER_MINUTE = '100000';
  process.env.STAFF_DEVICE_PILOT_USER_IDS = adminPiloto;
  process.env.STAFF_DEVICE_ENFORCE_ALL = 'false';
  process.env.STAFF_EXTENSION_IDS = EXT_FICTICIA;
  process.env.STAFF_TOTP_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  // O ConfigModule lê `.env` do diretório atual: sai da pasta da API para
  // nunca carregar api/.env (que aponta para bancos reais).
  process.chdir(tmpdir());

  // require (e não import estático): o módulo só pode carregar depois do
  // ambiente acima e do chdir.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AppModule } = require('../src/app.module') as typeof AppModuleTipos;

  const app: INestApplication = await NestFactory.create(AppModule, {
    logger: false,
  });
  const database = app.get(DatabaseService);
  const { db } = database;
  const cliente = db.$client;
  const segredoAssinatura = process.env.BETTER_AUTH_SECRET!;
  const navegadores = app.get(NavegadoresService, { strict: false });

  async function limpar() {
    const navs = await db
      .select({ id: schema.navegadoresAutorizados.id })
      .from(schema.navegadoresAutorizados)
      .where(like(schema.navegadoresAutorizados.userId, `${PREFIXO}%`));
    const idsNav = navs.map((n) => n.id);
    await db
      .delete(schema.eventosAuditoria)
      .where(
        or(
          like(schema.eventosAuditoria.atorUserId, `${PREFIXO}%`),
          like(schema.eventosAuditoria.entidadeId, `${PREFIXO}%`),
          ...idsNav.map(
            (id) => sql`${schema.eventosAuditoria.entidadeId} = ${id}`,
          ),
        ),
      );
    await db
      .delete(schema.appRateLimits)
      .where(like(schema.appRateLimits.key, `%${PREFIXO}%`));
    await db
      .delete(schema.navegadoresPrimeiroCadastro)
      .where(like(schema.navegadoresPrimeiroCadastro.userId, `${PREFIXO}%`));
    await db
      .delete(schema.session)
      .where(like(schema.session.userId, `${PREFIXO}%`));
    await db.delete(schema.user).where(like(schema.user.id, `${PREFIXO}%`));
  }

  let servidor: INestApplication | null = null;
  try {
    await limpar();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    servidor = app;
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');

    // ── Dados da medição ──
    const agora = Date.now();
    for (const [id, role] of [
      [adminLegado, 'ADMIN'],
      [adminPiloto, 'ADMIN'],
    ] as const) {
      await db.insert(schema.user).values({
        id,
        name: 'Medição de desempenho',
        email: `${id}@teste.local`,
        emailVerified: true,
        role,
      });
    }
    const assinar = (token: string) =>
      `${token}.${createHmac('sha256', segredoAssinatura).update(token).digest('base64')}`;
    const cookieSessao = (token: string) =>
      `better-auth.session_token=${encodeURIComponent(assinar(token))}`;

    // Linha de base: ADMIN fora da exigência com sessão LEGADA.
    const tokenLegado = generateToken();
    await db.insert(schema.session).values({
      id: `${PREFIXO}-sessao-legada`,
      tipo: 'LEGADA',
      token: tokenLegado,
      userId: adminLegado,
      expiresAt: new Date(agora + 3_600_000),
    });

    // ADMIN sob a exigência: navegador + sessão WEB_STAFF + sessão EXTENSAO.
    const segredoNavegador = generateToken();
    const navegador = await db.transaction((tx) =>
      navegadores.criar(tx, {
        userId: adminPiloto,
        role: 'ADMIN',
        nome: 'Navegador de medição',
        segredoHash: sha256Hex(segredoNavegador),
        criadoVia: 'PRIMEIRO',
        atorUserId: null,
      }),
    );
    const tokenWeb = generateToken();
    const sessaoWebId = `${PREFIXO}-sessao-web`;
    await db.insert(schema.session).values({
      id: sessaoWebId,
      tipo: 'WEB_STAFF',
      tokenHash: sha256Hex(tokenWeb),
      userId: adminPiloto,
      expiresAt: new Date(agora + 3_600_000),
      versaoSeguranca: 1,
      mfaConfirmadoEm: new Date(),
      navegadorId: navegador.id,
    });
    const tokenExt = generateToken();
    await db.insert(schema.session).values({
      id: `${PREFIXO}-sessao-ext`,
      tipo: 'EXTENSAO',
      tokenHash: sha256Hex(tokenExt),
      userId: adminPiloto,
      expiresAt: new Date(agora + 1_800_000),
      versaoSeguranca: 1,
      mfaConfirmadoEm: null,
      navegadorId: navegador.id,
      sessaoOrigemId: sessaoWebId,
    });

    if (volume > 0) {
      const usuarioVolume = `${PREFIXO}-vol-usuario`;
      await db.insert(schema.user).values({
        id: usuarioVolume,
        name: 'Volume de sessões',
        email: `${usuarioVolume}@teste.local`,
        emailVerified: true,
        role: 'ADMIN',
      });
      const LOTE = 50_000;
      for (let ini = 0; ini < volume; ini += LOTE) {
        const fim = Math.min(volume, ini + LOTE);
        await db.execute(sql`
          INSERT INTO session (id, expires_at, token, user_id, tipo)
          SELECT ${`${PREFIXO}-vol-`} || g, now() + interval '1 hour',
                 ${`${PREFIXO}-vol-tok-`} || g, ${usuarioVolume}, 'LEGADA'
          FROM generate_series(${ini + 1}::int, ${fim}::int) AS g
        `);
      }
      await db.execute(sql`ANALYZE session`);
    }

    const cookieWeb = `${cookieSessao(tokenWeb)}; ${deviceCookieName(false)}=${segredoNavegador}`;
    const cenarios: Cenario[] = [
      {
        nome: 'auth/session, LEGADA (linha de base)',
        rota: '/api/auth/session',
        headers: { cookie: cookieSessao(tokenLegado) },
      },
      {
        nome: 'auth/session, WEB_STAFF',
        rota: '/api/auth/session',
        headers: { cookie: cookieWeb },
      },
      {
        nome: 'admin/guias, LEGADA (linha de base)',
        rota: '/api/admin/guias',
        headers: { cookie: cookieSessao(tokenLegado) },
      },
      {
        nome: 'admin/guias, WEB_STAFF',
        rota: '/api/admin/guias',
        headers: { cookie: cookieWeb },
      },
      {
        nome: 'admin/guias, EXTENSAO (Bearer)',
        rota: '/api/admin/guias',
        headers: { authorization: `Bearer ${tokenExt}` },
      },
    ];

    // ── Contagem de consultas: só texto SQL sem parâmetros (e a contagem) ──
    let contando: Contagem | null = null;
    let capturaParametros: { texto: string; params: unknown[] } | null = null;
    let capturar = false;
    cliente.options.debug = (
      _conexao: number,
      texto: string,
      parametros: unknown[],
    ) => {
      if (!contando) return;
      contando.consultas += 1;
      if (ehEscrita(texto)) contando.escritas += 1;
      if (
        capturar &&
        !capturaParametros &&
        /from "session"/i.test(texto) &&
        /sessao_origem/i.test(texto)
      ) {
        // Só em memória, para o EXPLAIN; nunca vai para saída ou arquivo.
        capturaParametros = { texto, params: [...parametros] };
      }
    };

    async function chamar(c: Cenario): Promise<number> {
      const res = await fetch(`${base}${c.rota}`, { headers: c.headers });
      await res.arrayBuffer(); // consome sem guardar o corpo
      return res.status;
    }

    const resultados: Resultado[] = [];
    let textoSessao: { texto: string; params: unknown[] } | null = null;
    for (const c of cenarios) {
      for (let i = 0; i < AQUECIMENTOS; i++) {
        const status = await chamar(c);
        if (status !== 200) {
          throw new Error(
            `Cenário "${c.nome}" respondeu ${status} (esperado 200).`,
          );
        }
      }
      const tempos: number[] = [];
      const consultas: number[] = [];
      const escritas: number[] = [];
      let statusFinal = 0;
      capturaParametros = null;
      for (let i = 0; i < REQUISICOES; i++) {
        contando = { consultas: 0, escritas: 0 };
        capturar = i === 0 && c.nome.startsWith('auth/session, WEB_STAFF');
        const ini = performance.now();
        statusFinal = await chamar(c);
        tempos.push(performance.now() - ini);
        const atual: Contagem = contando;
        contando = null;
        if (statusFinal !== 200) {
          throw new Error(
            `Cenário "${c.nome}" respondeu ${statusFinal} (esperado 200).`,
          );
        }
        consultas.push(atual.consultas);
        escritas.push(atual.escritas);
      }
      capturar = false;
      const captura = capturaParametros as {
        texto: string;
        params: unknown[];
      } | null;
      if (captura) textoSessao = captura;
      const soma = (v: number[]) => v.reduce((a, b) => a + b, 0);
      resultados.push({
        nome: c.nome,
        rota: c.rota,
        requisicoes: REQUISICOES,
        status: statusFinal,
        consultasPorRequisicao: arredondar(soma(consultas) / REQUISICOES),
        consultasMin: Math.min(...consultas),
        consultasMax: Math.max(...consultas),
        escritasPorRequisicao: arredondar(soma(escritas) / REQUISICOES),
        p50Ms: arredondar(percentil(tempos, 50)),
        p95Ms: arredondar(percentil(tempos, 95)),
      });
      process.stdout.write(
        `Cenário concluído: ${c.nome} (status ${statusFinal}).\n`,
      );
    }
    cliente.options.debug = false;

    // ── EXPLAIN da consulta de sessão (só leitura; parâmetros só em memória) ──
    let plano = 'Consulta de sessão não capturada.';
    if (textoSessao) {
      const alvo = textoSessao;
      const linhas = await cliente.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS) ${alvo.texto}`,
        alvo.params as never[],
      );
      plano = redigirPlano(
        linhas
          .map((l) => String((l as Record<string, unknown>)['QUERY PLAN']))
          .join('\n'),
      );
    }

    const dados = {
      aviso:
        'Números locais de banco isolado (kontabb_dispositivos_test). NÃO substituem a medição em homologação.',
      banco: BANCO_DE_TESTE,
      geradoEm: new Date().toISOString(),
      aquecimentos: AQUECIMENTOS,
      requisicoesPorCenario: REQUISICOES,
      volumeSessoesExtras: volume,
      resultados,
      planoConsultaSessao: plano,
    };
    const tabela = [
      '| Cenário | Rota | Consultas/req | Mín–máx | Escritas/req | p50 (ms) | p95 (ms) |',
      '|---|---|---|---|---|---|---|',
      ...resultados.map(
        (r) =>
          `| ${r.nome} | ${r.rota} | ${r.consultasPorRequisicao} | ${r.consultasMin}–${r.consultasMax} | ${r.escritasPorRequisicao} | ${r.p50Ms} | ${r.p95Ms} |`,
      ),
    ].join('\n');
    const markdown = [
      '# Medição local de desempenho da autenticação',
      '',
      `> ${dados.aviso}`,
      '',
      `Banco: ${BANCO_DE_TESTE}. ${AQUECIMENTOS} aquecimentos e ${REQUISICOES} requisições sequenciais por cenário. Sessões extras de volume: ${volume}.`,
      '',
      tabela,
      '',
      '## Plano da consulta de sessão (EXPLAIN ANALYZE, BUFFERS; literais redigidos)',
      '',
      '```',
      plano,
      '```',
      '',
      '## JSON',
      '',
      '```json',
      JSON.stringify(dados, null, 2),
      '```',
    ].join('\n');
    const caminho = gravarConviteEmArquivo(saida, markdown, raizApi);
    process.stdout.write(
      `${tabela}\n\nRelatório gravado em ${caminho} (modo 0600).\n`,
    );
  } finally {
    cliente.options.debug = false;
    try {
      await limpar();
    } finally {
      if (servidor) await servidor.close();
      else await app.close();
    }
  }
}

void main().catch((erro: unknown) => {
  process.stderr.write(
    `Falha na medição: ${erro instanceof Error ? erro.message : 'erro desconhecido'}\n`,
  );
  process.exitCode = 1;
});
