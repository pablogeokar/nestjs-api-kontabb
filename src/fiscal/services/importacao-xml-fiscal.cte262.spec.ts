import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FiscalCteService } from './fiscal-cte.service';
import { ImportacaoXmlFiscalService } from './importacao-xml-fiscal.service';
import { parseManualFiscalXml } from './dfe-document.parser';
import { documentosFiscais } from '../../database/schema';

jest.mock('./fiscal-item-reconciliation', () => ({
  reconciliarItensDocumento: jest.fn().mockResolvedValue(undefined),
}));

const PASTA = resolve(__dirname, '../../../../CTE262');
const CANCELADAS = new Set([
  '31261169537189000152570010000001431000001432',
  '31261169537189000152570010000001671000001671',
]);
const describeSePasta = existsSync(PASTA) ? describe : describe.skip;

interface FakeDoc {
  id: string;
  clienteId: string;
  chaveAcesso: string;
  situacao: string;
  xmlKey: string;
  danfeKey: null;
  valorTotal: string;
  cteStatus?: string;
  tomador?: string;
}

/** Valores string/uuid dos parâmetros de uma expressão SQL do drizzle. */
function params(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => params(n, out));
  else if (node && typeof node === 'object') {
    const obj = node as { value?: unknown; queryChunks?: unknown };
    if (typeof obj.value === 'string') out.push(obj.value);
    if (obj.queryChunks) params(obj.queryChunks, out);
  }
  return out;
}

function buildHarness(clientes: Array<{ id: string; cnpj: string }>) {
  const docs = new Map<string, FakeDoc>();
  const pendentes: Array<{ clienteId: string | null; chaveAcesso: string }> =
    [];
  const xmls = new Map<string, Buffer>();
  let seq = 0;
  const clienteRow = (c: { id: string; cnpj: string }) => ({
    id: c.id,
    cnpj: c.cnpj,
    razaoSocial: c.cnpj,
    regimeTributario: 'LUCRO_REAL',
    apuraIcms: true,
  });
  const byChave = (chave: string) =>
    [...docs.values()].filter((d) => d.chaveAcesso === chave);

  const tx = {
    execute: jest.fn().mockResolvedValue(undefined),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (w: unknown) => ({
          returning: () => {
            const ids = params(w);
            const doc = [...docs.values()].find((d) => ids.includes(d.id));
            if (
              !doc ||
              (ids.includes('CANCELADA') && doc.situacao === 'CANCELADA')
            ) {
              // update condicional: cancelada não é atualizada de novo;
              // RESUMIDA/cancelamento superveniente segue o fluxo normal.
              if (!doc) return Promise.resolve([]);
            }
            Object.assign(doc, {
              situacao: values.situacao,
              valorTotal: values.valorTotal,
              xmlKey: values.xmlKey,
            });
            return Promise.resolve([{ id: doc.id }]);
          },
        }),
      }),
    }),
    insert: () => ({
      values: (values: Record<string, string>) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            const key = `${values.clienteId}|${values.chaveAcesso}`;
            if (docs.has(key)) return Promise.resolve([]);
            const doc: FakeDoc = {
              id: `doc-${++seq}`,
              clienteId: values.clienteId,
              chaveAcesso: values.chaveAcesso,
              situacao: values.situacao,
              xmlKey: values.xmlKey,
              danfeKey: null,
              valorTotal: values.valorTotal,
            };
            docs.set(key, doc);
            return Promise.resolve([{ id: doc.id }]);
          },
        }),
      }),
    }),
  };

  const db = {
    select: () => ({
      from: (table: unknown) => ({
        innerJoin: () => ({
          where: (w: unknown) =>
            Promise.resolve(
              byChave(params(w)[0]).map((d) =>
                clienteRow(clientes.find((c) => c.id === d.clienteId)!),
              ),
            ),
        }),
        where: (w: unknown) => ({
          limit: () => {
            const values = params(w);
            const chave = values.find((v) => v.length === 44)!;
            if (table === documentosFiscais) {
              const doc = docs.get(`${values[0]}|${chave}`);
              return Promise.resolve(doc ? [doc] : []);
            }
            return Promise.resolve(
              pendentes.some(
                (p) =>
                  p.chaveAcesso === chave &&
                  (p.clienteId === null || values.includes(p.clienteId)),
              )
                ? [{ id: 'pendente' }]
                : [],
            );
          },
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        if (table === documentosFiscais) return Promise.resolve();
        const chain = Promise.resolve();
        return Object.assign(chain, {
          onConflictDoNothing: () => ({
            returning: () => {
              const clienteId = (values.clienteId as string | null) ?? null;
              const chaveAcesso = values.chaveAcesso as string;
              if (
                pendentes.some(
                  (p) =>
                    p.clienteId === clienteId && p.chaveAcesso === chaveAcesso,
                )
              ) {
                return Promise.resolve([]);
              }
              pendentes.push({ clienteId, chaveAcesso });
              return Promise.resolve([{ id: `p-${pendentes.length}` }]);
            },
          }),
          catch: () => chain,
        });
      },
    }),
    transaction: (cb: (t: typeof tx) => Promise<void>) => cb(tx),
  };

  const storage = {
    uploadIfAbsent: jest.fn((key: string, body: Buffer) => {
      if (xmls.has(key)) return Promise.resolve(false);
      xmls.set(key, body);
      return Promise.resolve(true);
    }),
    upload: jest.fn((key: string, body: Buffer) => {
      xmls.set(key, body);
      return Promise.resolve();
    }),
    download: jest.fn((key: string) => Promise.resolve(xmls.get(key)!)),
    delete: jest.fn().mockResolvedValue(undefined),
  };

  const cteService = new FiscalCteService(
    {} as never,
    {
      resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
        cfop: '1352',
        revisaoNecessaria: false,
        apropriaCreditoIcms: true,
      }),
    } as never,
  );
  jest
    .spyOn(cteService, 'persistirEscrituracao')
    .mockImplementation((_tx, input) => {
      const doc = docs.get(`${input.clienteId}|${input.chaveAcesso}`)!;
      doc.cteStatus = input.preparada.escrituracaoStatus;
      doc.tomador = input.preparada.values.tomadorCnpjCpf ?? undefined;
      return Promise.resolve({
        status: input.preparada.escrituracaoStatus,
      } as never);
    });

  const service = new ImportacaoXmlFiscalService(
    { db } as never,
    storage as never,
    { error: jest.fn(), info: jest.fn() } as never,
    {} as never,
    cteService,
    {
      withEscopoLock: jest.fn(),
      sinalizarRevisaoPosFechamento: jest.fn(),
    } as never,
  );
  jest
    .spyOn(service as never, 'findClientesForDocument')
    .mockImplementation(((ids: string[]) =>
      Promise.resolve(
        clientes.filter((c) => ids.includes(c.cnpj)).map(clienteRow),
      )) as never);

  /**
   * Soma (centavos) dos CT-e não cancelados cujo cliente é o tomador e que
   * entram na escrituração (ESCRITURADO ou PENDENTE_REVISAO). Os demais
   * participantes do CT-e ficam NAO_ESCRITURAVEL.
   */
  const totalEscriturado = () =>
    [...docs.values()]
      .filter(
        (d) =>
          d.situacao !== 'CANCELADA' &&
          d.cteStatus !== 'NAO_ESCRITURAVEL' &&
          d.tomador === clientes.find((c) => c.id === d.clienteId)?.cnpj,
      )
      .reduce((sum, d) => sum + Math.round(Number(d.valorTotal) * 100), 0);

  return { service, docs, totalEscriturado };
}

describeSePasta('Importação manual da pasta CTE262 pelo serviço', () => {
  const nomes = existsSync(PASTA)
    ? readdirSync(PASTA)
        .filter((n) => n.toLowerCase().endsWith('.xml'))
        .sort()
    : [];
  const arquivos = nomes.map((nome) => {
    const buffer = readFileSync(resolve(PASTA, nome));
    return {
      originalname: nome,
      mimetype: 'application/xml',
      size: buffer.length,
      buffer,
    } as Express.Multer.File;
  });
  const tomadores = new Set<string>();
  for (const f of arquivos.filter((a) => a.originalname.endsWith('-cte.xml'))) {
    const parsed = parseManualFiscalXml(f.buffer.toString('utf8'));
    if (parsed.status === 'DOCUMENTO' && parsed.documento.cteEscrituracao) {
      tomadores.add(parsed.documento.cteEscrituracao.tomadorCnpjCpf);
    }
  }
  const clientes = [...tomadores].map((cnpj, i) => ({ id: `cli-${i}`, cnpj }));
  const isEvento = (f: Express.Multer.File) =>
    f.originalname.includes('procEventoCTe');

  const ordens: Array<
    [string, (a: Express.Multer.File[]) => Express.Multer.File[]]
  > = [
    ['ordem alfabética (CT-e antes do evento)', (a) => a],
    [
      'eventos primeiro',
      (a) => [...a.filter(isEvento), ...a.filter((f) => !isEvento(f))],
    ],
    ['ordem inversa', (a) => [...a].reverse()],
  ];

  it.each(ordens)(
    'total dos CT-e escriturados sem cancelados: %s',
    async (_n, ordenar) => {
      const { service, docs, totalEscriturado } = buildHarness(clientes);
      const resultados: Array<{ status: string }> = [];
      const ordenados = ordenar(arquivos);
      for (let i = 0; i < ordenados.length; i += 20) {
        const r = await service.importar({
          files: ordenados.slice(i, i + 20),
          actorUserId: 'u',
          requestId: 'r',
        });
        resultados.push(...r.resultados);
      }
      expect(resultados.filter((r) => r.status === 'ERRO')).toHaveLength(0);
      expect(new Set([...docs.values()].map((d) => d.chaveAcesso)).size).toBe(
        189,
      );
      const canceladas = [...docs.values()]
        .filter((d) => d.situacao === 'CANCELADA')
        .map((d) => d.chaveAcesso);
      expect(new Set(canceladas)).toEqual(CANCELADAS);
      expect(totalEscriturado()).toBe(12260996);
    },
  );
});
