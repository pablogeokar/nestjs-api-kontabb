import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  NfseTabelasService,
  TABELAS_NFSE,
  type ItemCClassTrib,
} from './nfse-tabelas.service';

const s = new NfseTabelasService();
const DIR = join(__dirname, '..', 'assets', 'nfse', 'tabelas');

describe('tabelas oficiais da NFS-e', () => {
  it('registram fonte, versão e itens com códigos no formato do leiaute', () => {
    const formatos: Record<string, RegExp> = {
      'lista-servicos-nacional': /^\d{6}$/,
      nbs: /^\d{9}$/,
      cindop: /^\d{6}$/,
      cclasstrib: /^\d{6}$/,
      'cst-ibscbs': /^\d{3}$/,
    };
    for (const t of TABELAS_NFSE) {
      const a = JSON.parse(readFileSync(join(DIR, `${t}.json`), 'utf8')) as {
        fonte: string;
        versao: string;
        itens: { codigo: string }[];
      };
      expect(a.fonte).toMatch(/^https:\/\//);
      expect(a.versao).toBeTruthy();
      expect(a.itens.length).toBeGreaterThan(5);
      for (const i of a.itens) expect(i.codigo).toMatch(formatos[t]);
      expect(new Set(a.itens.map((i) => i.codigo)).size).toBe(a.itens.length);
    }
  });

  it('cClassTrib sempre pertence a um CST da tabela', () => {
    const csts = new Set(s.buscar('cst-ibscbs', '').data.map((c) => c.codigo));
    const todos = s.buscar('cclasstrib', '').total;
    expect(todos).toBeGreaterThan(30);
    for (const c of s.buscar('cclasstrib', '').data as ItemCClassTrib[]) {
      expect(c.codigo.startsWith(c.cst)).toBe(true);
      expect(csts.has(c.cst)).toBe(true);
    }
  });

  it('busca por código com ou sem pontuação e por palavra sem acento', () => {
    expect(s.buscar('lista-servicos-nacional', '010101').data[0].codigo).toBe(
      '010101',
    );
    expect(s.buscar('nbs', '1.1502.10.00').data[0].codigo).toBe('115021000');
    const analise = s.buscar('lista-servicos-nacional', 'analise sistemas');
    expect(analise.data.map((i) => i.codigo)).toContain('010101');
    expect(s.buscar('lista-servicos-nacional', 'zzzz inexistente').total).toBe(
      0,
    );
    const integral = s.buscar('cclasstrib', '', { cst: '000' });
    expect(
      integral.data.every((c) => (c as ItemCClassTrib).cst === '000'),
    ).toBe(true);
    expect(() => s.buscar('outra', '')).toThrow(NotFoundException);
  });

  it('sugere NBS, cIndOp e cClassTrib válidos a partir do serviço', () => {
    const r = s.sugestoes('010101');
    expect(r.servico.descricao).toMatch(/desenvolvimento de sistemas/i);
    expect(r.nbs.map((n) => n.codigo)).toContain('115021000');
    expect(r.cIndOp.map((c) => c.codigo)).toContain('100301');
    expect(r.cClassTrib.map((c) => c.codigo)).toContain('000001');
    expect(() => s.sugestoes('999999')).toThrow(NotFoundException);
  });

  it('recusa códigos fora das tabelas e CST divergente do cClassTrib', () => {
    expect(() =>
      s.validarServico({
        codigo_tributacao_nacional: '010101',
        codigo_nbs: '115021000',
        ibscbs_cst: '000',
        ibscbs_class_trib: '000001',
        ibscbs_ind_op: '100301',
      }),
    ).not.toThrow();
    try {
      s.validarServico({
        codigo_tributacao_nacional: '999998',
        codigo_nbs: '100000000',
        ibscbs_cst: '200',
        ibscbs_class_trib: '000001',
        ibscbs_ind_op: '999999',
      });
      throw new Error('esperava erro');
    } catch (e) {
      expect(e).toBeInstanceOf(UnprocessableEntityException);
      const campos = (
        (e as UnprocessableEntityException).getResponse() as {
          errors: { campo: string }[];
        }
      ).errors.map((x) => x.campo);
      expect(campos).toEqual([
        'codigo_tributacao_nacional',
        'codigo_nbs',
        'ibscbs_ind_op',
        'ibscbs_class_trib',
      ]);
    }
  });

  it('restringe NBS, cIndOp e cClassTrib aos códigos ligados ao serviço', () => {
    const rel = s.relacionados('010101');
    expect(rel.nbs).toContain('115021000');
    // NBS de construção civil não pertence a "análise de sistemas".
    expect(rel.nbs).not.toContain('101011100');
    const nbs = s.buscar('nbs', '', { codigos: rel.nbs ?? undefined });
    expect(nbs.data.every((n) => rel.nbs?.includes(n.codigo))).toBe(true);
    try {
      s.validarServico({
        codigo_tributacao_nacional: '010101',
        codigo_nbs: '101011100',
        ibscbs_class_trib: '200046',
        ibscbs_cst: '200',
      });
      throw new Error('esperava erro');
    } catch (e) {
      const campos = (
        (e as UnprocessableEntityException).getResponse() as {
          errors: { campo: string }[];
        }
      ).errors.map((x) => x.campo);
      expect(campos).toEqual(['codigo_nbs', 'ibscbs_class_trib']);
    }
  });
});
