# Importação manual de XML fiscal

A interface do módulo fiscal permite selecionar todos os XMLs de uma única vez,
inclusive milhares de arquivos. Na hospedagem atual da API em Vercel Functions,
o navegador divide a seleção em lotes internos de até 20 arquivos e até 3 MiB
de conteúdo por requisição, deixando margem para o multipart sob o limite de
4,5 MB da plataforma. Os lotes são enviados sequencialmente. Falhas de
transporte são divididas em lotes menores e arquivos individuais recebem
tentativas adicionais. Cada requisição tem timeout de 90 segundos no navegador;
se a API não responder, o lote é dividido para nova tentativa. Arquivos acima
de 3 MiB são identificados e não enviados
por esta tela; exigem um fluxo de upload direto ao R2. O serviço NestJS aceita
XMLs de até 10 MB quando o transporte permite.

Ao terminar, a interface mantém selecionados os XMLs com erro para uma nova
tentativa na mesma aba. Os documentos já persistidos continuam idempotentes.

Os lotes internos são enviados pelos endpoints autenticados:

- `POST /api/admin/fiscal/documentos/importar-xml`: disponível para staff e
  associa cada documento aos clientes cadastrados encontrados entre seus
  participantes fiscais;
- `POST /api/fiscal/documentos/importar-xml`: disponível para cliente e aceita
  somente documentos dos quais o CNPJ/CPF da empresa logada participa.

O corpo usa `multipart/form-data`, com os arquivos no campo `files`. O limite de
20 itens existe somente por requisição para controlar memória e tempo de
processamento da API; não é um limite da operação apresentada ao usuário. A
operação ainda depende de a aba e o computador permanecerem ativos; não há fila
persistente de importação em segundo plano.

## Classificação

São importados somente documentos processados e com protocolo fiscal válido:

- `nfeProc`, modelo 55: NF-e;
- `nfeProc`, modelo 65: NFC-e;
- `cteProc`, modelo 57: CT-e.

Resumos, CT-e OS e outros modelos são descartados, assim como eventos que não
sejam de cancelamento. XML malformado,
sem protocolo válido, com DTD/entidade, chave inválida ou associação indevida
ao cliente retorna erro individual sem interromper os demais arquivos do lote.

No CT-e, participar do documento não basta para produzir fato fiscal. O XML é
armazenado para todos os clientes-alvo encontrados, mas a escrituração só é
ativada quando o CNPJ/CPF do cliente coincide com o tomador resolvido por
`toma3` ou `toma4`. A decisão e o motivo ficam disponíveis nas consultas de
CT-e; remetente, expedidor, recebedor ou destinatário que não seja o tomador
permanece fora da apuração.
Quando o cliente é o emitente do CT-e (prestação própria, saída), `tpServ` 1, 2 e 3
(subcontratação, redespacho) não gera revisão de escrituração. Como tomador, o
`tpServ` 1–3 continua marcando revisão e bloqueia o crédito automático. A flag
`revisao_necessaria` é gravada na importação/reprocessamento; CT-e já gravados
antes desta regra precisam ser reprocessados.

A chave do protocolo é lida de `protNFe`/`protCTe`. CT-e de subcontratação
traz outro `chCTe` em `infCteSub`, que não identifica o documento.

## Eventos de cancelamento (CT-e e NF-e)
O evento de cancelamento (`procEventoCTe`/`procEventoNFe`, `tpEvento` 110111,
chave em `chCTe`/`chNFe`) é reconhecido em vez de descartado. Ele só vale com
retorno de registro da SEFAZ (`cStat` 135, 136 ou 155), chave de 44 dígitos com
modelo coerente (57 para CT-e; 55 ou 65 para NF-e), CNPJ do evento igual ao
emitente da chave, XML bem-formado e sem DTD/entidade. Outros eventos continuam
ignorados. O XML do próprio documento segue com `cStat` 100, por isso o
cancelamento só chega por este evento.

Aplicação, em qualquer ordem e em requisições distintas:
- O cancelamento é gravado em `cancelamentos_fiscais_pendentes`, único por
  `(cliente_id, chave_acesso)`. Com cliente informado, o evento vale para ele.
  Sem cliente informado (o tomador do CT-e não consta no evento), o evento é
  gravado como pendente global (`cliente_id` nulo, único por `chave_acesso`) e
  vale para qualquer empresa que importe o documento dessa chave; também é
  aplicado às empresas cadastradas com o CNPJ do emitente da chave ou que já
  possuem o documento.
- Se o documento já existe (e não está resumido), é atualizado pelo fluxo normal
  de importação para `CANCELADA`, com escrituração desativada
  (`NAO_ESCRITURAVEL`) e valores zerados nos livros. A auditoria registra
  `DOCUMENTO_FISCAL_CANCELADO`.
- Se o documento chega depois, a importação consulta o cancelamento pendente (da empresa ou global) e
  grava o documento já como `CANCELADA`.
- Reimportar o mesmo evento retorna `DUPLICADO` e não repete a auditoria
  `DOCUMENTO_FISCAL_CANCELAMENTO_EVENTO_IMPORTADO`.

## Idempotência e storage

A unicidade `(cliente_id, chave_acesso)` continua sendo a autoridade contra
duplicidade. O XML fica em
`clientes/{cnpj}/fiscais/{ano}/{mes}/{tipo}/{chave}.xml`, inclusive nas
reimportações. A criação usa uma escrita condicional para evitar sobrescrever
uma chave ocupada. Se a gravação no banco falhar, o XML canônico não é removido
automaticamente, pois outro processo pode já estar usando a mesma chave. Um
registro resumido existente pode ser substituído pelo XML completo, e o objeto
anterior é limpo após a gravação.

A importação manual usa `nsu = 0` e não altera o controle de NSU da distribuição
automática. Importações de rotina são registradas nos próprios documentos e
dispensam uma linha em `eventos_auditoria`. A trilha de auditoria registra
cancelamentos, exclusões e correções manuais de CFOP.

Para migrar os caminhos antigos no ambiente local (`DATABASE_URL` em localhost
e bucket R2 `teste`), execute `node --env-file=.env
scripts/migrate-fiscal-xml-keys.mjs` para a prévia e acrescente `--apply` para
copiar e atualizar. O script confere o SHA-256 da cópia, atualiza `xml_key`
condicionalmente e só então remove o objeto antigo. Pode ser executado de novo
para retomar registros pendentes. Chaves antigas sem objeto no R2 permanecem
intactas e precisam do XML original ou de acesso ao bucket de origem.

O resultado da escrituração de CT-e fica registrado por documento em
`documentos_fiscais_cte_escrituracao`, separada dos itens de mercadoria de
NF-e/NFC-e.

## Exclusão da movimentação do mês

Para refazer a importação de uma competência, a movimentação importada pode ser
excluída somente pela equipe interna (staff), pelo endpoint:

- `DELETE /api/admin/fiscal/documentos/movimentacao?clienteId={uuid}&competencia=AAAA-MM`.

O perfil CLIENTE não pode excluir a movimentação: não há endpoint equivalente
em `/api/fiscal`.

São removidos somente os documentos importados manualmente (`nsu = 0`) do mês:
NF-e, NFC-e e CT-e pela data de emissão e NFS-e pela competência declarada
(ou data de emissão, se ausente). Documentos da distribuição automática da
SEFAZ são preservados, pois não seriam recuperados pelo controle de NSU. Itens,
escrituração de CT-e, eventos fiscais e decisões de crédito saem em cascata;
vínculos do CIAP ficam com o documento anulado.

A operação usa o mesmo lock de escopo do fechamento EFD e retorna `409` se
houver fechamento `FECHADO` corrente na competência. Os XMLs/PDFs são apagados
do R2 após o commit; falhas nessa limpeza são registradas em log e contadas em
`objetos_nao_removidos`, sem desfazer a exclusão. O evento
`MOVIMENTACAO_FISCAL_MES_EXCLUIDA` é gravado na mesma transação da exclusão.

## Resposta

A resposta informa totais de registros importados e duplicados, arquivos
ignorados, erros e o resultado detalhado de cada arquivo. Um mesmo XML pode
gerar mais de um registro no fluxo administrativo quando mais de um cliente
cadastrado participa da operação.
