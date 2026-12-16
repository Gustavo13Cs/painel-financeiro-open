# Conecte o Google Sheets ao planejamento

Comece pela [configuração local](configuracao.md). O painel sincroniza uma
linha por mês e uma célula por categoria. Para testar nos dois sentidos,
use um arquivo privado em branco. Faça uma cópia de segurança antes de adaptar
uma planilha que já usa.

## 1. Crie a planilha do ano

Em **Arquivo → Configurações**, defina a [localidade como Brasil](https://support.google.com/docs/answer/58515?hl=pt-BR).
Nomeie a aba `Gastos Mensais` e cole o bloco inteiro em **A1**. Os campos são
separados por tabulações. Os valores de janeiro são fictícios.

```text
Meses	Salário	Ganhos Extras	Cartão	Água	Luz	Internet	Doações	TV	Outros	Parcela do veículo	Total de Gastos	Saldo do Mês
Janeiro	1000	0	100	0	0	0	0	0	0	0	=D2+E2+F2+G2+H2+I2+J2+K2	=B2+C2-L2
Fevereiro	0	0	0	0	0	0	0	0	0	0	=D3+E3+F3+G3+H3+I3+J3+K3	=B3+C3-L3
Março	0	0	0	0	0	0	0	0	0	0	=D4+E4+F4+G4+H4+I4+J4+K4	=B4+C4-L4
Abril	0	0	0	0	0	0	0	0	0	0	=D5+E5+F5+G5+H5+I5+J5+K5	=B5+C5-L5
Maio	0	0	0	0	0	0	0	0	0	0	=D6+E6+F6+G6+H6+I6+J6+K6	=B6+C6-L6
Junho	0	0	0	0	0	0	0	0	0	0	=D7+E7+F7+G7+H7+I7+J7+K7	=B7+C7-L7
Julho	0	0	0	0	0	0	0	0	0	0	=D8+E8+F8+G8+H8+I8+J8+K8	=B8+C8-L8
Agosto	0	0	0	0	0	0	0	0	0	0	=D9+E9+F9+G9+H9+I9+J9+K9	=B9+C9-L9
Setembro	0	0	0	0	0	0	0	0	0	0	=D10+E10+F10+G10+H10+I10+J10+K10	=B10+C10-L10
Outubro	0	0	0	0	0	0	0	0	0	0	=D11+E11+F11+G11+H11+I11+J11+K11	=B11+C11-L11
Novembro	0	0	0	0	0	0	0	0	0	0	=D12+E12+F12+G12+H12+I12+J12+K12	=B12+C12-L12
Dezembro	0	0	0	0	0	0	0	0	0	0	=D13+E13+F13+G13+H13+I13+J13+K13	=B13+C13-L13
```

Selecione **B2:M13** e use [Formatar → Número → Número](https://support.google.com/docs/answer/56470?hl=pt-BR)
com duas casas decimais. Confira se **B2** exibe `1.000,00`, **L2** exibe
`100,00` e **M2** exibe `900,00`.

| Intervalo | Como preencher |
| --- | --- |
| A1:M1 e A2:A13 | Mantenha os cabeçalhos e os meses por extenso, em ordem, como texto. |
| B2:C13 | Receitas em reais. Use zero quando não houver valor. |
| D2:K13 | Despesas previstas em reais, sempre positivas ou zero. |
| L2:M13 | Total de gastos e saldo de cada mês. Preserve as fórmulas. Só o saldo pode ser negativo. |

O painel confere os 12 meses, inclusive os que ainda não estão ativos.
Uma célula em branco, um valor digitado como texto ou um total divergente
impede a importação. A leitura cobre `A1:M14`. A linha 14 é opcional e fica
fora dos cálculos. O painel só escreve em células numéricas de **B2:K13**
sem fórmula nem regra de validação de dados.

## 2. Cadastre a fonte

1. No projeto Google Cloud usado para o login, [ative a Google Sheets API](https://developers.google.com/workspace/guides/enable-apis).
   Configure o escopo `https://www.googleapis.com/auth/spreadsheets` na tela
   de consentimento. Essa [permissão de leitura e edição](https://developers.google.com/workspace/sheets/api/scopes)
   é ampla. A aplicação limita as consultas às fontes configuradas.
2. Abra a aba e identifique os [dois IDs na URL](https://developers.google.com/workspace/sheets/api/guides/concepts).
   O trecho entre `/d/` e `/edit` identifica o arquivo. O número em `gid=`
   identifica a aba e pode ser zero.
3. Edite a linha abaixo em `.env.local`, sem o marcador de comentário.
   Troque os dois IDs e confira o ano, o título exato da aba e o rótulo
   que aparecerá no painel.

```dotenv
GOOGLE_SHEETS_SOURCES_JSON='[{"spreadsheetId":"SUBSTITUA_PELO_ID_DO_ARQUIVO","year":2027,"sheetId":0,"tabTitle":"Gastos Mensais","label":"Planejamento 2027"}]'
```

A lista aceita até dez arquivos distintos, um por ano entre 2000 e 2100.
Escolha os dados definitivos de cada fonte antes de vinculá-la. Alterar o
arquivo, a aba, o título ou o rótulo de uma fonte já registrada pode bloquear
a sincronização. Para um teste descartável, use uma instalação isolada.

## 3. Autorize e sincronize

Na raiz do projeto, execute novamente o comando de inicialização.

```sh
docker compose --env-file .env.local up -d --build --wait
```

No painel, abra **Integrações → Autorizar Google Sheets**. Use a conta
proprietária com acesso de edição ao arquivo. **Autorização salva** indica
que o painel guardou a credencial. Confira também a última consulta da fonte.

- **De 2027 em diante**, o painel pode ativar os meses automaticamente na
  consulta agendada ou ao abrir **Visão do mês** sem planejamento importado.
- **Para anos anteriores**, selecione o mês em **Planejamento** e use
  **Conferir prévia da planilha → Ativar sincronização deste mês**.
- No Docker local, o agendador consulta os meses ativos a cada cinco minutos.
  Em **Integrações**, use **Sincronizar agora** para antecipar a consulta.

### Teste nos dois sentidos

1. Selecione janeiro de 2027 em **Visão do mês**. Em **Planejamento**, confira
   o mesmo mês e localize **Outros**. Selecione **Editar valor**, informe
   `25,00` e use **Salvar na planilha**.
   Confira no Google se **J2** passou para `25,00` e **M2** para `875,00`.
2. Na planilha, volte **J2** para zero. Depois de salvar, sincronize no
   painel e confira se **Outros** voltou a zero.
3. Antes de preencher seu orçamento, substitua também os valores fictícios
   de **B2** e **D2**.

## Como interpretar os valores

Desde janeiro de 2027, **Visão do mês** combina o planejamento com as contas
e os cartões. Quando a cobertura dos cartões está completa, o painel substitui
a previsão agregada da coluna **Cartão** pelo total apurado. Assim, o mesmo
gasto entra uma vez. Um ajuste manual explícito tem prioridade. A previsão
não comprova pagamento nem determina o saldo bancário.

Em **Planejamento → Gerar contas mensais com vencimento**, defina um dia
padrão de 1 a 28. **Gerar e atualizar contas do ano** usa os valores positivos
sincronizados de **Água**, **Luz**, **Internet**, **TV** e **Parcela do veículo**
nos meses ativos a partir de 2027. **Doações** e **Outros** permanecem como
previsões avulsas.

## Conflitos e desconexão

Quando o mesmo valor muda dos dois lados, abra **Revisar conflito** e
compare os dados antes de escolher **Usar valor do Google** ou **Enviar meu
valor ao Google**. Evite editar a mesma célula simultaneamente nos dois locais.

Se a autorização expirar, refaça a conexão. Em projetos OAuth externos em
teste, o [token de renovação do Sheets expira em sete dias](https://developers.google.com/identity/protocols/oauth2#expiration).
**Desconectar do painel** remove a credencial local e preserva os valores
já sincronizados. Para revogar a permissão, use também sua conta Google.
