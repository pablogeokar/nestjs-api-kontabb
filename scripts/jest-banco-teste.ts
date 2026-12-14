/**
 * Roda o jest só contra o banco local de teste. Recusa, antes de abrir qualquer
 * conexão, DATABASE_URL/DISPOSITIVOS_TEST_URL ausentes, diferentes entre si, de
 * host não local ou de banco diferente do de teste, e exclui as suítes "(banco)"
 * do financeiro (semeiam tabelas e não pertencem a estas verificações).
 * Uso: DATABASE_URL=$TESTDB DISPOSITIVOS_TEST_URL=$TESTDB pnpm test:banco-teste [args do jest]
 */
import { spawnSync } from 'node:child_process';
import { validarBancoDeTeste } from './e2e-dispositivos-banco';

const SUITES_EXCLUIDAS = [
  'financeiro-dashboard.service.spec',
  'financeiro-faturas.service.spec',
  'financeiro-contratos.service.spec',
  'financeiro-baixas.service.spec',
];

function validarAmbiente(env: NodeJS.ProcessEnv): void {
  const quem = 'test:banco-teste';
  const dados = env.DATABASE_URL;
  const dispositivos = env.DISPOSITIVOS_TEST_URL;
  if (!dados || !dispositivos) {
    throw new Error(
      `${quem} recusado: defina DATABASE_URL e DISPOSITIVOS_TEST_URL explicitamente.`,
    );
  }
  if (dados !== dispositivos) {
    throw new Error(
      `${quem} recusado: DATABASE_URL e DISPOSITIVOS_TEST_URL devem ser iguais.`,
    );
  }
  validarBancoDeTeste(dados, quem);
  validarBancoDeTeste(dispositivos, quem);
}

function main(): void {
  try {
    validarAmbiente(process.env);
  } catch (erro) {
    console.error(erro instanceof Error ? erro.message : 'Ambiente inválido.');
    process.exit(1);
  }
  const jest = require.resolve('jest/bin/jest');
  // Os padrões de exclusão vêm por último: a opção é um array e engoliria
  // argumentos posicionais que a seguissem.
  const args = [
    jest,
    '--runInBand',
    ...process.argv.slice(2),
    '--testPathIgnorePatterns',
    ...SUITES_EXCLUIDAS,
  ];
  const resultado = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env: process.env,
  });
  process.exit(resultado.status ?? 1);
}

main();
