import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verificarAssinaturaDps, assinarDps } from './dps-assinatura';
import type { DpsDados } from './dps-dados';
import { avaliarMatrizPiloto } from './dps-matriz';
import { prepararDps } from './dps-preparacao';
import { decimalXsd, serializarDpsV102 } from './dps-serializer-v102';
import { validarDpsXsd } from './dps-xsd.validator';
import { credencialSimulacao } from './credencial-simulacao';
import {
  diretorioPacote,
  PACOTES_XSD,
  pacoteParaVersao,
} from './nfse-artefatos';
import { montarDpsId } from '../nfse-documentos';

const CNPJ = '11222333000181';
const dpsId = montarDpsId({
  municipioIbge: '2927408',
  cnpj: CNPJ,
  serie: '1',
  numero: 42,
})!;

const base = (extra: Partial<DpsDados> = {}): DpsDados => ({
  ambiente: 'SIMULACAO',
  versaoLeiaute: '1.02',
  dpsId,
  dhEmi: '2026-12-07T10:00:00-03:00',
  verAplic: 'Kontabb-NFSe-1.0',
  serie: '1',
  numero: 42,
  competencia: '2026-12-01',
  municipioEmissaoIbge: '2927408',
  prestador: {
    cnpj: CNPJ,
    inscricaoMunicipal: '12345',
    perfilFiscal: 'SIMPLES_ME_EPP',
    regimeApuracaoSn: 1,
  },
  tomador: {
    tipo: 'CPF',
    documento: '52998224725',
    nome: 'Fulano & Cia <Teste>',
  },
  servico: {
    localPrestacaoIbge: '2927408',
    codigoTributacaoNacional: '010101',
    codigoTributacaoMunicipal: null,
    codigoNbs: '115021000',
    descricao: 'Consultoria "fiscal" & contábil',
  },
  valores: {
    valorServico: '1500.5',
    aliquotaIss: '2.00',
    retencaoIss: 'NAO_RETIDO',
  },
  ibscbs: { cst: '000', cClassTrib: '000001', cIndOp: '030101' },
  ...extra,
});

jest.setTimeout(60_000);

describe('artefatos XSD', () => {
  it('confere os hashes de todos os arquivos', () => {
    for (const pacote of PACOTES_XSD) {
      for (const [nome, hash] of Object.entries(pacote.arquivos)) {
        const real = createHash('sha256')
          .update(readFileSync(join(diretorioPacote(pacote.id), nome)))
          .digest('hex');
        expect(`${pacote.id}/${nome}:${real}`).toBe(
          `${pacote.id}/${nome}:${hash}`,
        );
      }
    }
  });
  it('oferece o pacote oficial 1.02 em todos os ambientes e recusa versões não serializáveis', () => {
    for (const amb of ['SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO'] as const) {
      expect(pacoteParaVersao('1.02', amb)?.id).toBe('v1.02');
    }
    expect(pacoteParaVersao('1.02', 'SIMULACAO')?.oficial).toBe(true);
    expect(pacoteParaVersao('1.00', 'PRODUCAO')).toBeNull();
  });
});

describe('serializador DPS 1.02', () => {
  it('escapa texto, normaliza decimais e segue a ordem do leiaute', () => {
    const xml = serializarDpsV102(base());
    expect(
      xml.startsWith(
        '<DPS xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.02">',
      ),
    ).toBe(true);
    expect(xml).toContain('<xNome>Fulano &amp; Cia &lt;Teste&gt;</xNome>');
    expect(xml).toContain('<vServ>1500.50</vServ>');
    expect(/<prest>(.*?)<\/prest>/.exec(xml)?.[1]).not.toMatch(/<xNome>|<end>/);
    const ordem = [
      'tpAmb',
      'dhEmi',
      'verAplic',
      'serie',
      'nDPS',
      'dCompet',
      'tpEmit',
      'finNFSe',
      'cLocEmi',
      'prest',
      'toma',
      'indDest',
      'serv',
      'valores',
      'IBSCBS',
    ];
    const pos = ordem.map((t) => xml.indexOf(`<${t}>`));
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(pos.every((p) => p > 0)).toBe(true);
  });
  it('preserva zeros à esquerda dos códigos', () => {
    expect(serializarDpsV102(base())).toContain('<cTribNac>010101</cTribNac>');
  });
  it('rejeita decimal fora do formato', () => {
    expect(() => decimalXsd('1,50')).toThrow();
    expect(decimalXsd('0001.5')).toBe('1.50');
  });
});

describe('validação XSD em memória', () => {
  it('aceita a DPS do piloto', async () => {
    const r = await validarDpsXsd(
      serializarDpsV102(base()),
      '1.02',
      'SIMULACAO',
    );
    expect(r.erros).toEqual([]);
    expect(r.valido).toBe(true);
  });
  it('recusa estrutura fora da ordem, versão errada e DTD', async () => {
    const xml = serializarDpsV102(base());
    const trocado = xml.replace(
      /<tpAmb>2<\/tpAmb>(<dhEmi>[^<]*<\/dhEmi>)/,
      '$1<tpAmb>2</tpAmb>',
    );
    expect((await validarDpsXsd(trocado, '1.02', 'SIMULACAO')).valido).toBe(
      false,
    );
    expect(
      (
        await validarDpsXsd(
          xml.replace('versao="1.02"', 'versao="1.01"'),
          '1.02',
          'SIMULACAO',
        )
      ).valido,
    ).toBe(false);
    expect(
      (
        await validarDpsXsd(
          `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${xml}`,
          '1.02',
          'SIMULACAO',
        )
      ).valido,
    ).toBe(false);
  });
  it('valida com o pacote oficial em homologação e falha fechado para versão sem pacote', async () => {
    const xml = serializarDpsV102(base({ ambiente: 'HOMOLOGACAO' }));
    expect((await validarDpsXsd(xml, '1.02', 'HOMOLOGACAO')).valido).toBe(true);
    expect((await validarDpsXsd(xml, '1.01', 'PRODUCAO')).valido).toBe(false);
  });
});

describe('assinatura XMLDSig', () => {
  const cred = credencialSimulacao(CNPJ);
  it('assina, valida e detecta alteração após a assinatura', () => {
    const assinado = assinarDps(serializarDpsV102(base()), cred);
    expect(assinado).toContain(
      '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#">',
    );
    expect(assinado).not.toContain('ds:');
    expect(
      verificarAssinaturaDps(assinado, dpsId, cred.certificadoPem).valida,
    ).toBe(true);
    const adulterado = assinado.replace(
      '<vServ>1500.50</vServ>',
      '<vServ>15.00</vServ>',
    );
    expect(
      verificarAssinaturaDps(adulterado, dpsId, cred.certificadoPem).valida,
    ).toBe(false);
  });
  it('recusa Id duplicado (wrapping)', () => {
    const assinado = assinarDps(serializarDpsV102(base()), cred);
    const duplicado = assinado.replace(
      '</DPS>',
      `<infDPS Id="${dpsId}"/></DPS>`,
    );
    expect(
      verificarAssinaturaDps(duplicado, dpsId, cred.certificadoPem).valida,
    ).toBe(false);
  });
});

describe('pipeline de preparação', () => {
  const cred = credencialSimulacao(CNPJ);
  it('gera XML assinado válido com hash estável dos bytes', async () => {
    const r = await prepararDps(base(), cred);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sha256).toBe(createHash('sha256').update(r.xml).digest('hex'));
      expect(r.pacoteXsd).toBe('v1.02');
    }
  });
  it('bloqueia versão antiga, perfil fora do piloto e certificado de outro titular', async () => {
    expect(
      await prepararDps(base({ versaoLeiaute: '1.01' }), cred),
    ).toMatchObject({
      ok: false,
      pendencias: [{ codigo: 'NFSE_VERSAO_DESATUALIZADA' }],
    });
    const regular = await prepararDps(
      base({ prestador: { ...base().prestador, perfilFiscal: 'REGULAR' } }),
      cred,
    );
    expect(regular).toMatchObject({ ok: false });
    const outro = await prepararDps(base(), {
      ...cred,
      cnpj: '45723174000110',
    });
    expect(outro).toMatchObject({
      ok: false,
      pendencias: [{ codigo: 'NFSE_CERTIFICADO_INVALIDO' }],
    });
  });
});

describe('matriz de capacidades e vigência IBS/CBS', () => {
  it('exige IBS/CBS do ME/EPP a partir de 2027-01-01', () => {
    const semGrupo = (competencia: string) =>
      avaliarMatrizPiloto(base({ competencia, ibscbs: null })).map(
        (p) => p.codigo,
      );
    expect(semGrupo('2026-12-31')).not.toContain('NFSE_IBSCBS_OBRIGATORIO');
    expect(semGrupo('2027-01-01')).toContain('NFSE_IBSCBS_OBRIGATORIO');
  });
  it('valida grupo preenchido voluntariamente', () => {
    const r = avaliarMatrizPiloto(
      base({ ibscbs: { cst: '000', cClassTrib: '000001', cIndOp: null } }),
    );
    expect(r.map((p) => p.codigo)).toContain('NFSE_IBSCBS_INCOMPLETO');
  });
  it('exige regime de apuração do ME/EPP', () => {
    const r = avaliarMatrizPiloto(
      base({ prestador: { ...base().prestador, regimeApuracaoSn: null } }),
    );
    expect(r.map((p) => p.campo)).toContain('prestador.regimeApuracaoSn');
  });
});
