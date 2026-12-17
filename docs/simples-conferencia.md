# Conferência do Simples Nacional · motor 16

Em **Fiscal → Simples Nacional**, use **Recalcular** para criar um novo rascunho. A equipe pode filtrar **A revisar**, conferir cada indicação e escolher **Salvar e recalcular**. A versão anterior e seu fundamento permanecem na memória da apuração. O cliente consulta o resultado e as justificativas em modo de leitura. Evite dados pessoais no fundamento.

## Serviços

O cálculo lê `codigoTributacaoNacional` e `codigoNbs` de `nfse_dados` e o item LC 116 e CNAE da escrituração. Usa os catálogos já versionados em [assets da NFS-e](../src/assets/nfse/MANIFESTO.md). A [correlação do Anexo VIII](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc) é indicativa. Ela ajuda a identificar o serviço, sem definir o anexo por si só. A decisão segue as atividades do art. 25 da [Resolução CGSN 140](https://normas.receita.fazenda.gov.br/sijut2consulta/link.action?idAto=92278).

| Código nacional | NBS | Atividade identificada | Regra |
| --- | --- | --- | --- |
| 170202 | 118064000 | Apoio administrativo | III direto |
| 170205 | 114110000 | Tradução | Fator R |
| 100501 | 110012100 | Corretagem de imóveis de terceiros | III direto |
| 100501 | 102010000 | Intermediação na distribuição de mercadorias | Fator R |
| 171901 | 113022100 | Serviços contábeis | III direto |
| 070201 | 101011100 | Execução de obra de construção | IV |

A NBS ausente permite enquadramento quando a atividade está suficientemente identificada. Notas municipais podem usar o item da LC 116. O CNAE é auxiliar e só substitui códigos ausentes em atividades determinadas. Um par divergente, um código desconhecido ou uma regra ambígua bloqueia o fechamento. Até a revisão o DAS é provisório e usa a sugestão disponível ou III na ausência de sugestão. Verifique o contrato e as condições de execução. O cadastro não cobre todas as atividades nem deduz automaticamente ISS fixo de escritório contábil.

A revisão escolhe III direto, IV ou atividade sujeita ao Fator R. Nesta última o motor usa folha e receita real da empresa, inclusive comércio, para resolver III a partir de 28% e V abaixo desse limite. Confira se a folha inclui os pagamentos e encargos necessários, inclusive pró-labore e CPP efetivamente recolhida. A ausência de folha automática pode significar histórico incompleto. Veja os [limites da fonte automática](simples-revisao-receita-2026.md).

Até dezembro de 2026 valem os 12 meses anteriores ao período de apuração, com regra própria no mês de abertura. A partir de janeiro de 2027, a janela da RBT12 e do Fator R termina dois meses antes do período. Para janeiro de 2027, por exemplo, vai de dezembro de 2025 a novembro de 2026. O editor mostra também dezembro de 2026 para a receita anual. Nos dois primeiros meses de atividade, usam-se a primeira faixa e o fator fixo de 28% quando aplicável. Referências nas questões 5.4 e 5.11 das [Perguntas e respostas da Receita](https://www8.receita.fazenda.gov.br/SimplesNacional/arquivos/manual/PerguntaoSN.pdf) e na [Resolução CGSN 190/2026](https://www.contadores.cnt.br/legislacoes/resolucao-cgsn-no-190-de-04-08-2026.html). A alteração da janela não substitui a atualização das tabelas e demais regras da transição tributária.

### Regras da empresa para os próximos meses

Em **Revisar grupo** ou **Alterar grupo**, escolha o tratamento e registre o fundamento. Para grupos completos com várias notas, **Próximas competências** vem com **Aplicar esta regra automaticamente**. A regra fica disponível ao salvar o rascunho. Uma atividade sujeita ao Fator R continua sujeita ao cálculo mensal, mesmo se o anexo resultante mudar. A indicação **Regra salva** identifica o mês de origem e mostra o fundamento.

- A correspondência exige a mesma empresa e os mesmos códigos normalizados de tributação nacional, NBS, item da LC 116 e CNAE. A ausência de um código também precisa coincidir. Para a nota municipal com item 08.02 e CNAE 8591100, por exemplo, a mesma combinação pode ser reconhecida nos próximos meses. O número da nota e o valor podem mudar.
- O item deve constar no catálogo. CNAE isolado, código nacional desconhecido, NBS inválida ou códigos em conflito impedem a memorização. Uma equipe pode esclarecer a atividade de um serviço ambíguo com códigos válidos. Se a empresa prestar serviços com tratamentos distintos sob os mesmos códigos, prefira **Ajustar só esta competência**.
- Uma revisão individual tem prioridade sobre a regra aprendida. **Ver notas** e buscas que selecionam apenas parte do grupo permitem exceções sem alterar os meses seguintes. Para um único documento, salvar a regra é opcional. **Esquecer a regra salva** restabelece o enquadramento pelo motor a partir do próximo mês, preservando a classificação escolhida para o atual.
- Uma nova regra substitui a anterior por ordem de competência e versão. Recalcular, inclusive com **Refazer sem revisões**, não revoga regras. Competências já salvas permanecem como estavam. Recalcule rascunhos posteriores à decisão para atualizá-los. O fechamento confere se o cálculo mudou. Revisões antigas sem indicação expressa de grupo não geram regras de serviço.

## Mercadorias

As quatro bases são receitas líquidas dos Anexos I e II, após os abatimentos por segregação. A quantia em conferência **já compõe** a receita com ICMS no DAS. ICMS-ST e impedimento por sublimite ficam separados. A isenção retira somente a parcela de ICMS, preserva a receita para o faturamento e mantém eventuais deduções monofásicas.

- CSOSN 103/203 e CST 40/30 indicam possível isenção ou tratamento especial. O CST 30 também pode ser não tributado. Base zero, NCM ou cBenef isolados não comprovam isenção. Ver a [tabela de códigos da Sefaz](https://www.fazenda.mg.gov.br/servicos/empresa/nfa/emitir-nota-fiscal-avulsa-eletronica-nfa-e/.elements/Cartilha-do-ICMS-2021-versao-1.0-Destinada-SIATs-e-Sindicatos.pdf#page=18).
- O [benefício estadual cadastrado](simples-beneficios-icms.md) continua sujeito a UF, vigência, atividade e limites. Uma isenção integral elegível resolve automaticamente o indício.
- Sem isenção integral comprovada, confira a norma estadual **específica do Simples** (questão 8.3 da Receita). Registre o fundamento para manter a tributação aplicável ou reconhecer a isenção. A decisão vale para o grupo da competência com mesmo produto, NCM, cBenef, situação tributária, anexo e tratamento monofásico. Confira que todas as vendas agrupadas atendem à norma. A ferramenta não possui um cadastro nacional de benefícios por NCM.
- **Refazer sem revisões** cria novo rascunho sem as decisões anteriores. Use quando os dados que fundamentaram as decisões mudaram.

### Memorizar uma isenção por mercadoria

Em **Revisar**, selecione **Isenção específica do Simples** e indique o fundamento estadual. Para um grupo identificado, **Aplicar esta regra automaticamente** vem selecionado. Ao salvar o rascunho, a decisão fica disponível para as próximas competências. **Ajustar só esta competência** preserva a configuração futura.

A regra só é aplicada se o grupo continuar com indício de isenção na escrituração e coincidir em empresa, UF, código do produto, NCM, CFOP, cBenef, CSOSN, CST, anexo, tratamento monofásico e regra estadual aplicável, inclusive versão. O NCM por si só não identifica uma mercadoria. O valor das vendas e os documentos podem mudar. O motor usa a receita líquida da nova competência após devoluções. Não aplica a regra sobre ICMS-ST, ICMS fora do DAS ou isenção integral já reconhecida por benefício cadastrado.

- Sem código de produto, NCM de oito dígitos, UF ou um único CFOP de venda do grupo, a revisão vale só para a competência. Quando os dados mudam, a classificação segue os dados atuais. A regra anterior continua disponível para a combinação original.
- O grupo mostra **Isenção salva em** com o mês de origem e o fundamento. Em **Ajustar**, selecione **Manter ICMS aplicável** para voltar a calcular o imposto do mês e escolha se deseja esquecer a isenção ou abrir uma exceção mensal. Para encerrar a regra somente a partir do mês seguinte, mantenha a isenção atual e selecione **Esquecer a regra salva**.
- A regra reproduz a decisão da equipe. O sistema não acompanha a vigência de normas citadas em texto livre. Revise as regras quando o benefício mudar. Não há conversão automática de revisões antigas. Recalcule rascunhos existentes para obter a identificação da regra ou refletir alterações de competências anteriores.

## Contrato e publicação

Publicar API e web em conjunto. Sem migration ou seed novo. Recalcular os rascunhos anteriores ao motor 16. Não há alteração retroativa das versões fechadas. Conferir o resultado no PGDAS-D antes de transmitir.

O POST de equipe `/admin/fiscal/simples/apurar` aceita `versaoAnterior` (0 para a prévia) e `revisoes` com a lista completa de decisões, cada uma com `chave`, `tratamento` e `fundamento`. Omitir a lista produz cálculo automático. As chaves vêm de `memoria_calculo.classificacao.servicos` e `.mercadorias`. O servidor verifica o contexto, calcula os valores e registra o ator. O fechamento recalcula as bases e a partilha e rejeita divergências antes de solicitar a guia. As leituras e o fechamento continuam em operações distintas. Evite editar os documentos simultaneamente ao fechamento.

Para gravar ou revogar uma regra, envie também `preferenciaServico` com `acao` igual a `SALVAR` ou `REMOVER` e a `chave` de uma das NFS-e efetivamente revisadas nesse envio. Nesse caso, `versaoAnterior` é obrigatória. A API determina os códigos e o tratamento na apuração. A ação fica registrada em `memoria_calculo.preferenciaServico` na mesma transação da revisão e da auditoria. O histórico inclui ações de versões substituídas, pois recalcular uma versão não desfaz uma preferência. Somente competências anteriores do cliente são consultadas. A aplicação automática preenche `regraAprendida` na linha, mantendo `revisao` nula. O campo `somenteCompetencia` sinaliza quando a decisão não pode ser memorizada.

Para mercadorias, envie `preferenciaMercadoria` com `chave`, `chaveRegra` e `acao` no mesmo POST da revisão, incluindo `versaoAnterior`. As duas chaves vêm de `memoria_calculo.classificacao.mercadorias`. A chave mensal identifica a revisão. A segunda identifica o contexto fiscal que a API recalcula antes de gravar. Somente `ICMS_ISENTO` admite `SALVAR`. Uma revisão explícita de mercadoria permite `REMOVER`. O envio aceita uma ação de preferência por vez e omitir as preferências conserva as regras. O registro da ação, a versão da apuração e a auditoria usam a mesma transação.
