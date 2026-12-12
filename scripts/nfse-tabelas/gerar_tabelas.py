"""
Gera as tabelas oficiais da NFS-e em src/assets/nfse/tabelas/*.json.

Uso (requer openpyxl):
  python3 -m venv /tmp/xv && /tmp/xv/bin/pip install openpyxl
  /tmp/xv/bin/python scripts/nfse-tabelas/gerar_tabelas.py <pasta-com-os-downloads> [AAAA-MM-DD]

Arquivos esperados na pasta (baixar das fontes listadas em
src/assets/nfse/MANIFESTO.md):
  anexoB.xlsx, anexoVII.xlsx, anexoVIII.xlsx,
  situacoes-tributarias.json, classificacoes-tributarias.json

Atualizações entram como mudança revisada: rode o script, confira o diff dos
JSON e rode `npx jest src/nfse/nfse-tabelas.spec.ts`.
"""

import hashlib
import json
import os
import re
import sys

import openpyxl

ORIGEM = sys.argv[1]
OBTIDO_EM = sys.argv[2] if len(sys.argv) > 2 else "2026-12-12"
DESTINO = os.path.join(os.path.dirname(__file__), "..", "..", "src", "assets", "nfse", "tabelas")
DOC = "https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/"
RTC = "https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc/"
CALC = "https://piloto-cbs.tributos.gov.br/servico/calculadora-consumo/api/calculadora/dados-abertos/"
NFSE_DFE = 91  # tipo do documento NFS-e na calculadora


def caminho(nome):
    return os.path.join(ORIGEM, nome)


def sha(nome):
    with open(caminho(nome), "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def limpa(s):
    return re.sub(r"\s+", " ", str(s)).strip() if s is not None else ""


def cod6(v):
    return f"{int(v):06d}" if str(v).isdigit() else str(v)


def gravar(nome, fonte, arquivo, versao, itens):
    doc = {
        "tabela": nome,
        "fonte": fonte,
        "arquivo": arquivo,
        "sha256": sha(arquivo),
        "obtidoEm": OBTIDO_EM,
        "versao": versao,
        "itens": itens,
    }
    with open(os.path.join(DESTINO, f"{nome}.json"), "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
    print(nome, len(itens))


def lista_e_nbs():
    wb = openpyxl.load_workbook(caminho("anexoB.xlsx"), read_only=True, data_only=True)
    grupos, subitens, lista = {}, {}, []
    for _c, i, s, d, desc in list(wb["LISTA.SERV.NAC."].iter_rows(values_only=True))[1:]:
        if i is None:
            continue
        i, s, d = int(i), int(s), int(d)
        if s == 0:
            grupos[i] = limpa(desc)
        elif d == 0:
            subitens[(i, s)] = limpa(desc)
        else:
            lista.append({
                "codigo": f"{i:02d}{s:02d}{d:02d}",
                "item": f"{i:02d}.{s:02d}",
                "descricao": limpa(desc),
                "grupo": grupos.get(i, ""),
                "subitem": subitens.get((i, s), ""),
            })
    fonte = DOC + "anexo-b-nbs2-lista-servico-nacional-snnfse-v1.01-20260122.xlsx"
    gravar("lista-servicos-nacional", fonte, "anexoB.xlsx", "Anexo B v1.01 (22/01/2026)", lista)

    nbs, grupos_nbs = [], {}
    for c, desc in list(wb["LISTA.NBS_v2.0"].iter_rows(values_only=True))[1:]:
        d = re.sub(r"\D", "", str(c))
        if len(d) == 5:
            grupos_nbs[d] = limpa(desc)
        if len(d) == 9:
            nbs.append({"codigo": d, "formatado": str(c), "descricao": limpa(desc), "grupo": grupos_nbs.get(d[:5], "")})
    gravar("nbs", fonte, "anexoB.xlsx", "NBS 2.0 (Anexo B v1.01)", nbs)


def cindop():
    wb = openpyxl.load_workbook(caminho("anexoVII.xlsx"), read_only=True, data_only=True)
    itens = []
    for r in list(wb.worksheets[0].iter_rows(values_only=True))[1:]:
        if not r[0] or r[7] != "S":  # coluna indNFSe
            continue
        itens.append({
            "codigo": cod6(r[0]),
            "tipoOperacao": limpa(r[1]),
            "caracteristica": limpa(r[2]),
            "local": limpa(r[3]),
            "dispositivo": limpa(r[4]),
            "localIncidencia": limpa(r[9]),
        })
    gravar("cindop", RTC + "anexovii-indop_ibscbs_v1-03-00-nt009.xlsx", "anexoVII.xlsx", "Anexo VII v1.03.00 (NT 009)", itens)


def cst_e_cclasstrib():
    with open(caminho("situacoes-tributarias.json"), encoding="utf-8") as f:
        situacoes = json.load(f)
    with open(caminho("classificacoes-tributarias.json"), encoding="utf-8") as f:
        classificacoes = json.load(f)
    cst_desc = {x["codigo"]: x["descricao"] for x in situacoes}
    nfse = [x for x in classificacoes if any(t.get("tipo") == NFSE_DFE for t in x.get("tiposDfeClassificacao", []))]
    itens = [{
        "codigo": x["codigo"],
        "cst": x["codigo"][:3],
        "descricao": limpa(x["descricao"]),
        "tratamento": limpa(x.get("descricaoTratamentoTributario")),
        "tipoAliquota": x.get("tipoAliquota"),
        "reducaoCbs": x.get("percentualReducaoCbs"),
        "reducaoIbsUf": x.get("percentualReducaoIbsUf"),
        "reducaoIbsMun": x.get("percentualReducaoIbsMun"),
        "atualizadoEm": x.get("dataAtualizacao"),
    } for x in nfse]
    assert all(i["cst"] in cst_desc for i in itens)
    gravar("cclasstrib", f"{CALC}classificacoes-tributarias/cbs-ibs?data={OBTIDO_EM}", "classificacoes-tributarias.json",
           "Calculadora de tributos (dados abertos), filtrado para NFS-e", itens)
    usados = sorted({i["cst"] for i in itens})
    gravar("cst-ibscbs", f"{CALC}situacoes-tributarias/cbs-ibs?data={OBTIDO_EM}", "situacoes-tributarias.json",
           "Calculadora de tributos (dados abertos), CST com classificação para NFS-e",
           [{"codigo": k, "descricao": cst_desc[k]} for k in usados])


def correlacao():
    wb = openpyxl.load_workbook(caminho("anexoVIII.xlsx"), read_only=True, data_only=True)
    cor, atual = {}, None
    for r in list(wb["tabela geral"].iter_rows(values_only=True))[1:]:
        if r[0]:
            atual = limpa(r[0])
            cor.setdefault(atual, {"item": atual, "nbs": [], "cIndOp": set(), "cClassTrib": set()})
        if not atual:
            continue
        e = cor[atual]
        if r[2]:
            d = re.sub(r"\D", "", str(r[2]))
            if len(d) == 9 and d not in e["nbs"]:
                e["nbs"].append(d)
        if r[6]:
            e["cIndOp"].add(cod6(r[6]))
        if r[8]:
            e["cClassTrib"].add(str(r[8]).zfill(6))
    itens = [{**v, "cIndOp": sorted(v["cIndOp"]), "cClassTrib": sorted(v["cClassTrib"])} for v in cor.values()]
    gravar("correlacao-servico", RTC + "anexo_viii-tabela-correlacao-v01-02-00-20261026.xlsx", "anexoVIII.xlsx",
           "Anexo VIII v01.02.00 (26/10/2026) - material em elaboração; usar como sugestão", itens)


if __name__ == "__main__":
    lista_e_nbs()
    cindop()
    cst_e_cclasstrib()
    correlacao()
