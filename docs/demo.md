# Uma assinatura, uma única despesa

Compare o orçamento de janeiro de 2027 antes e depois de importar uma fatura
fictícia. A assinatura Clube de leitura custa R$ 100. O que muda é a origem
dessa despesa.

## Executar

Use Docker com contêineres Linux e Compose v2.24 ou posterior. A primeira
compilação precisa de internet para baixar imagens e dependências. Na raiz
do repositório, execute:

```sh
docker compose -f compose.demo.yaml up -d --build --wait
```

Abra [a demonstração local](http://127.0.0.1:3317/) e alterne entre **Antes**
e **Depois**. Não é preciso criar um arquivo de ambiente, fazer login ou
conectar serviços externos.

| O que observar | Antes | Depois |
| --- | --- | --- |
| Entradas da planilha simulada | R$ 1.000 | R$ 1.000 |
| Assinatura | Prevista | Cobrança identificada |
| Despesas previstas | R$ 100 | R$ 100 |
| Sobra projetada | R$ 900 | R$ 900 |
| Fatura | Ainda não importada | R$ 100 em aberto, R$ 0 pagos |

A regra confere o cartão, o mês e o nome da cobrança. Apenas uma
correspondência válida substitui a previsão. A sobra é uma projeção
orçamentária, sem representar saldo bancário disponível.

## Como funciona

- [O cenário](../demo/scenario.ts) aplica as migrações em um PostgreSQL
  temporário, insere células fictícias da planilha e calcula a primeira
  projeção. Em seguida, insere as observações de uma compra e sua fatura,
  processa a conciliação e simula a conferência de que nada foi pago.
- Os cálculos utilizam os serviços de [visão mensal](../src/server/overview-composition.ts)
  e [projeção de pagamentos](../src/server/payment-projection-composition.ts)
  do aplicativo. A inicialização falha se as despesas duplicarem, o estado
  da assinatura estiver incorreto ou houver baixa de pagamento.
- [A interface de leitura](../demo/start.ts) oferece apenas as duas páginas
  pré-calculadas, com os principais valores para comparar. Os dados das
  integrações são simulados localmente. Não há autorização Google, chamadas
  à Pluggy ou alterações nas regras de autenticação da aplicação completa.
- O Compose publica somente a porta local 3317. O banco fica em memória, em
  rede interna, e usa parâmetros exclusivos para esse ambiente descartável.
  Use a [instalação principal](../README.md) para configurar contas próprias.

## Encerrar

```sh
docker compose -f compose.demo.yaml down
```

Se a porta 3317 estiver em uso, altere apenas a porta do computador em
`127.0.0.1:3317:3317` no [Compose da demo](../compose.demo.yaml).
Para consultar falhas de inicialização, execute
`docker compose -f compose.demo.yaml logs demo`.
