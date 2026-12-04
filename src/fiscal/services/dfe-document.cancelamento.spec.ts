import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseManualFiscalXml } from './dfe-document.parser';

const FIXTURES = resolve(__dirname, '__fixtures__');
const CHAVE_CTE_1 = '31261169537189000152570010000001431000001432';
const CHAVE_CTE_2 = '31261169537189000152570010000001671000001671';
const PASTA_CTE262 = resolve(__dirname, '../../../../CTE262');

function evento(options: {
  tipo?: 'CTe' | 'NFe';
  tpEvento?: string;
  chave?: string;
  cnpj?: string;
  cStat?: string | null;
}) {
  const tipo = options.tipo ?? 'CTe';
  const chave = options.chave ?? CHAVE_CTE_1;
  const cnpj = options.cnpj ?? chave.substring(6, 20);
  const ret =
    options.cStat === null
      ? ''
      : `<ret${tipo === 'CTe' ? 'EventoCTe' : 'Evento'}><infEvento><cStat>${options.cStat ?? '135'}</cStat><ch${tipo}>${chave}</ch${tipo}><tpEvento>${options.tpEvento ?? '110111'}</tpEvento><dhRegEvento>2026-11-12T09:11:41-03:00</dhRegEvento><nProt>1</nProt></infEvento></ret${tipo === 'CTe' ? 'EventoCTe' : 'Evento'}>`;
  const inf = `<infEvento><CNPJ>${cnpj}</CNPJ><ch${tipo}>${chave}</ch${tipo}><tpEvento>${options.tpEvento ?? '110111'}</tpEvento></infEvento>`;
  return tipo === 'CTe'
    ? `<procEventoCTe><eventoCTe>${inf}</eventoCTe>${ret}</procEventoCTe>`
    : `<procEventoNFe><evento>${inf}</evento>${ret}</procEventoNFe>`;
}

describe('parseManualFiscalXml: evento de cancelamento', () => {
  it.each([
    ['31261169537189000152570010000001431000001432', '131265171980966'],
    ['31261169537189000152570010000001671000001671', null],
  ])('reconhece o evento real do CT-e %s', (chave, protocolo) => {
    const xml = readFileSync(
      resolve(FIXTURES, `${chave}-procEventoCTe.xml`),
      'utf8',
    );
    const parsed = parseManualFiscalXml(xml);
    expect(parsed).toMatchObject({
      status: 'CANCELAMENTO',
      evento: {
        tipoDocumento: 'CTE',
        chaveAcesso: chave,
        emitenteCnpj: '69537189000152',
      },
    });
    if (parsed.status === 'CANCELAMENTO' && protocolo) {
      expect(parsed.evento.protocolo).toBe(protocolo);
    }
    if (parsed.status === 'CANCELAMENTO') {
      expect(parsed.evento.dataEvento).toBeInstanceOf(Date);
    }
  });

  it('reconhece cancelamento de NF-e (procEventoNFe, chNFe)', () => {
    const chaveCompleta = '29240812345678000195550010000001231123456780';
    expect(
      parseManualFiscalXml(evento({ tipo: 'NFe', chave: chaveCompleta })),
    ).toMatchObject({
      status: 'CANCELAMENTO',
      evento: { tipoDocumento: 'NFE', chaveAcesso: chaveCompleta },
    });
  });

  it('ignora eventos de outros tipos', () => {
    expect(parseManualFiscalXml(evento({ tpEvento: '110110' })).status).toBe(
      'IGNORADO',
    );
  });

  it('ignora cancelamento sem registro homologado', () => {
    expect(parseManualFiscalXml(evento({ cStat: null })).status).toBe(
      'IGNORADO',
    );
    expect(parseManualFiscalXml(evento({ cStat: '573' })).status).toBe(
      'IGNORADO',
    );
  });

  it('rejeita chave inválida, modelo divergente e CNPJ divergente', () => {
    expect(parseManualFiscalXml(evento({ chave: '123' })).status).toBe(
      'INVALIDO',
    );
    expect(parseManualFiscalXml(evento({ chave: '3'.repeat(44) })).status).toBe(
      'INVALIDO',
    );
    expect(
      parseManualFiscalXml(evento({ cnpj: '11111111000191' })).status,
    ).toBe('INVALIDO');
  });

  it('rejeita DTD e XML malformado', () => {
    expect(
      parseManualFiscalXml(`<!DOCTYPE x [<!ENTITY a "b">]>${evento({})}`)
        .status,
    ).toBe('INVALIDO');
    expect(parseManualFiscalXml('<procEventoCTe><eventoCTe>').status).toBe(
      'INVALIDO',
    );
  });

  const pastaDisponivel = existsSync(PASTA_CTE262);
  (pastaDisponivel ? it : it.skip)(
    'pasta CTE262: total dos CT-e sem os 2 cancelados é 122.609,96',
    () => {
      const arquivos = readdirSync(PASTA_CTE262).filter((nome) =>
        nome.endsWith('.xml'),
      );
      const cancelados = new Set<string>();
      const documentos: Array<{ chave: string; centavos: number }> = [];
      for (const nome of arquivos) {
        const parsed = parseManualFiscalXml(
          readFileSync(resolve(PASTA_CTE262, nome), 'utf8'),
        );
        if (parsed.status === 'CANCELAMENTO') {
          cancelados.add(parsed.evento.chaveAcesso);
        } else if (parsed.status === 'DOCUMENTO') {
          expect(parsed.documento.situacao).toBe('AUTORIZADA');
          documentos.push({
            chave: parsed.documento.chaveAcesso,
            centavos: Math.round(Number(parsed.documento.valorTotal) * 100),
          });
        }
      }
      expect(documentos).toHaveLength(189);
      expect([...cancelados].sort()).toEqual([CHAVE_CTE_1, CHAVE_CTE_2]);
      const total = documentos
        .filter((doc) => !cancelados.has(doc.chave))
        .reduce((soma, doc) => soma + doc.centavos, 0);
      expect(total).toBe(12260996);
    },
  );
});
