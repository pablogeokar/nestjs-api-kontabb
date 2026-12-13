#!/usr/bin/env node
/**
 * Medição de latência HTTP para homologação (somente leitura: só GET).
 *
 * Uso:
 *   KONTABB_MEDICAO_COOKIE='<cabeçalho Cookie completo>' \
 *   KONTABB_MEDICAO_BEARER='<token Bearer da extensão>' \
 *   pnpm medir:latencia -- --url-base https://api.exemplo.com.br \
 *     --confirmo-host api.exemplo.com.br \
 *     --endpoint /api/auth/session --endpoint /api/admin/guias \
 *     --n 300 --concorrencia 1 --aquecimento 50 [--pagina /admin/guias]
 *
 * --pagina mede uma rota do painel (caminho completo pelo Next) com o cookie.
 * Credenciais só por variável de ambiente; nunca são impressas, e o corpo das
 * respostas é descartado. http só é aceito em localhost.
 */
import { performance } from 'node:perf_hooks';

function falhar(mensagem) {
  process.stderr.write(`Medição recusada: ${mensagem}\n`);
  process.exit(1);
}

function lerArgumentos(argv) {
  const opcoes = { endpoints: [], n: 300, concorrencia: 1, aquecimento: 50 };
  const inteiro = (nome, valor, min) => {
    const n = Number(valor);
    if (!Number.isInteger(n) || n < min) falhar(`${nome} inválido.`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const valor = () => {
      const v = argv[++i];
      if (v === undefined) falhar(`${arg} exige um valor.`);
      return v;
    };
    if (arg === '--') continue;
    else if (arg === '--url-base') opcoes.urlBase = valor();
    else if (arg === '--endpoint') opcoes.endpoints.push(valor());
    else if (arg === '--pagina') opcoes.pagina = valor();
    else if (arg === '--confirmo-host') opcoes.confirmoHost = valor();
    else if (arg === '--n') opcoes.n = inteiro('--n', valor(), 1);
    else if (arg === '--concorrencia') {
      opcoes.concorrencia = inteiro('--concorrencia', valor(), 1);
    } else if (arg === '--aquecimento') {
      opcoes.aquecimento = inteiro('--aquecimento', valor(), 0);
    } else falhar(`argumento desconhecido: ${arg}`);
  }
  return opcoes;
}

function percentil(valores, p) {
  const ordenados = [...valores].sort((a, b) => a - b);
  const posicao = Math.max(1, Math.ceil((p / 100) * ordenados.length));
  return ordenados[posicao - 1];
}

const opcoes = lerArgumentos(process.argv.slice(2));
if (!opcoes.urlBase) falhar('informe --url-base.');
if (opcoes.endpoints.length === 0 && !opcoes.pagina) {
  falhar('informe ao menos um --endpoint ou --pagina.');
}
let url;
try {
  url = new URL(opcoes.urlBase);
} catch {
  falhar('--url-base inválida.');
}
const local = ['localhost', '127.0.0.1'].includes(url.hostname);
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
  falhar('http só é aceito em localhost.');
}
if (opcoes.confirmoHost !== url.host && opcoes.confirmoHost !== url.hostname) {
  falhar('--confirmo-host precisa ser igual ao host da --url-base.');
}
for (const caminho of [
  ...opcoes.endpoints,
  ...(opcoes.pagina ? [opcoes.pagina] : []),
]) {
  if (!caminho.startsWith('/') || caminho.startsWith('//')) {
    falhar('endpoints e página devem ser caminhos iniciados por "/".');
  }
}
const cookie = process.env.KONTABB_MEDICAO_COOKIE;
const bearer = process.env.KONTABB_MEDICAO_BEARER;
if (cookie && bearer) {
  falhar(
    'use só KONTABB_MEDICAO_COOKIE ou só KONTABB_MEDICAO_BEARER por execução.',
  );
}
if (!cookie && !bearer) {
  falhar('defina KONTABB_MEDICAO_COOKIE ou KONTABB_MEDICAO_BEARER.');
}
if (bearer && opcoes.pagina) {
  falhar('--pagina usa o cookie da sessão web, não o Bearer.');
}
const headers = cookie ? { cookie } : { authorization: `Bearer ${bearer}` };

async function uma(alvo) {
  const ini = performance.now();
  try {
    const res = await fetch(alvo, { headers, redirect: 'manual' });
    await res.arrayBuffer(); // descarta o corpo
    return { status: res.status, ms: performance.now() - ini };
  } catch {
    return { status: 0, ms: performance.now() - ini };
  }
}

async function medir(caminho) {
  const alvo = new URL(caminho, url).toString();
  for (let i = 0; i < opcoes.aquecimento; i++) await uma(alvo);
  const medidas = [];
  let restantes = opcoes.n;
  const trabalhador = async () => {
    while (restantes > 0) {
      restantes -= 1;
      medidas.push(await uma(alvo));
    }
  };
  await Promise.all(Array.from({ length: opcoes.concorrencia }, trabalhador));
  const tempos = medidas.map((m) => m.ms);
  const porStatus = new Map();
  for (const m of medidas)
    porStatus.set(m.status, (porStatus.get(m.status) ?? 0) + 1);
  return {
    caminho,
    status: [...porStatus.entries()].map(([s, q]) => `${s}x${q}`).join(' '),
    n429: porStatus.get(429) ?? 0,
    p50: percentil(tempos, 50),
    p95: percentil(tempos, 95),
  };
}

const alvos = [...opcoes.endpoints, ...(opcoes.pagina ? [opcoes.pagina] : [])];
const linhas = [];
for (const caminho of alvos) linhas.push(await medir(caminho));
process.stdout.write(
  `Host: ${url.host}. n=${opcoes.n}, concorrência=${opcoes.concorrencia}, aquecimento=${opcoes.aquecimento}.\n`,
);
process.stdout.write(
  '| Rota | Status | 429 | p50 (ms) | p95 (ms) |\n|---|---|---|---|---|\n',
);
for (const l of linhas) {
  process.stdout.write(
    `| ${l.caminho} | ${l.status} | ${l.n429} | ${l.p50.toFixed(2)} | ${l.p95.toFixed(2)} |\n`,
  );
}
