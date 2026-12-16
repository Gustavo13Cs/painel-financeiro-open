# Configure sua instalação local

Para explorar as telas com dados fictícios, use a [demonstração](demo.md).
Este guia configura **uma instalação para uma única conta Google**. É possível
registrar receitas, contas e cartões manualmente. Google Sheets e Meu Pluggy
são opcionais.

Use Docker com contêineres Linux e [Compose 2.24 ou superior](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/).
Execute os comandos na raiz do projeto, com as portas 3000 e 5432 livres.
O ambiente local usa o servidor de desenvolvimento e o PostgreSQL em loopback.
Use uma máquina de confiança e mantenha essas portas fora da internet.

## 1. Configure a conta proprietária

1. No Google Cloud, selecione um projeto que aceite credenciais de servidor e
   configure a [tela de consentimento](https://developers.google.com/workspace/guides/configure-oauth-consent).
   Para um aplicativo externo em teste, inclua sua conta entre os usuários de teste.
2. Crie um [cliente OAuth 2.0 do tipo Aplicativo da Web](https://developers.google.com/workspace/guides/create-credentials).
   Registre `http://localhost:3000/api/auth/callback/google` como URI de redirecionamento autorizada.
   Guarde o ID e o segredo do cliente em local privado.
3. Obtenha o identificador estável `sub` da conta, conforme o
   [OpenID Connect do Google](https://developers.google.com/identity/openid-connect/openid-connect).
   O painel só aceita o proprietário definido com antecedência. Um endereço
   de e-mail ou o ID do cliente OAuth nesse campo impede o acesso.

### Como consultar seu `sub`

Se já tem um ID token validado para sua conta Google, use o campo `sub`.
Outra opção é consultar seu próprio perfil no
[OAuth 2.0 Playground do Google](https://developers.google.com/oauthplayground/).

1. Mantenha as credenciais padrão do Playground. Em **Step 1**, informe
   `openid profile` no campo de escopos e clique em **Authorize APIs**.
   Selecione a mesma conta que usará no painel.
2. Em **Step 2**, clique em **Exchange authorization code for tokens**.
3. Em **Step 3**, envie um `GET` para `https://openidconnect.googleapis.com/v1/userinfo`.
   Copie somente o valor de `sub` da resposta, como texto. Feche a sessão do
   Playground e mantenha os tokens fora de logs, capturas e mensagens.

## 2. Prepare o ambiente

Copie [`.env.example`](../.env.example) para `.env.local` somente na primeira instalação.
Preserve os arquivos privados nas atualizações. Edite a cópia local com os valores abaixo.

| Variável | Valor |
| --- | --- |
| `NEXTAUTH_URL` | `http://localhost:3000` |
| `AUTH_OIDC_ISSUER` | `https://accounts.google.com` |
| `AUTH_OIDC_CLIENT_ID` e `AUTH_OIDC_CLIENT_SECRET` | ID e segredo do cliente web criado no Google Cloud |
| `APP_OWNER_SUBJECT` | O `sub` da conta proprietária |
| `AUTH_SECRET` | Segredo aleatório para as sessões, com pelo menos 32 caracteres |
| `CRON_SECRET` | Outro segredo aleatório, com pelo menos 32 caracteres, para os agendadores |
| `INTEGRATION_ENCRYPTION_KEY` | Chave de 32 bytes em Base64 que protege a credencial do Sheets |

Para gerar três valores independentes em um terminal privado, execute uma vez e
copie as linhas na ordem das três últimas variáveis. Guarde as chaves com segurança.

```sh
docker run --rm node:24-bookworm-slim node -e "for (const n of [48,48,32]) console.log(require('node:crypto').randomBytes(n).toString('base64'))"
```

O Compose configura a conexão interna da aplicação e das migrações com
`postgres:5432`. Os valores de exemplo do banco servem apenas ao desenvolvimento
local. Deixe `GOOGLE_SHEETS_SOURCES_JSON` comentada e os campos `PLUGGY_*` sem
credenciais até decidir conectar essas fontes.

## 3. Inicie e confira o acesso

```sh
docker compose --env-file .env.local up -d --build --wait
docker compose --env-file .env.local ps -a
```

O serviço `migrate` deve terminar com código 0. A aplicação, o banco e os
agendadores continuam ativos. O teste de saúde local verifica a configuração
do provedor. Para testar o login, abra [Entrar](http://localhost:3000/entrar)
e use a conta proprietária. Mantenha `localhost` no navegador e no callback.

Se o login falhar, confira a URI de redirecionamento, o cliente, a conta selecionada
e o `sub`. Valores de exemplo mantêm o acesso fechado. O comando acima usa
`compose.override.yaml` automaticamente. A imagem de produção do arquivo base
exige HTTPS para o login e configuração própria de infraestrutura.

## 4. Conecte as fontes que quiser usar

### Google Sheets

O [guia de planilha](planilha.md) inclui um modelo pronto para colar e um teste
de sincronização nos dois sentidos. A autorização é separada do login.

### Meu Pluggy

A versão atual exige **as duas conexões**, Nubank e Mercado Pago, com um
`itemId` distinto para cada instituição. Se só tiver uma, use o cadastro manual.
O [conector pessoal do Meu Pluggy](https://docs.pluggy.ai/en/docs/guides/meu-pluggy-personal-use)
é para uso próprio, sem finalidade comercial. A licença do código não altera
as condições dos provedores externos.

1. Conecte as duas instituições no [Meu Pluggy](https://meu.pluggy.ai/) e
   autorize o compartilhamento em cada instituição.
2. Na mesma conta do [Dashboard da Pluggy](https://dashboard.pluggy.ai/),
   abra **Applications → sua aplicação → Demo → Connect Account** e escolha
   **MeuPluggy**. Essa opção usa dados reais autorizados.
3. Em **Connected Items**, copie o `itemId` de cada conexão. Os IDs de conta,
   cartão e conector são campos diferentes. Obtenha o ID e o segredo da mesma
   aplicação seguindo o [guia do Dashboard](https://docs.pluggy.ai/en/docs/guides/dashboard-connectors).
4. Copie [`.env.pluggy.example`](../.env.pluggy.example) para `.env.pluggy.local`
   e preencha `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET`, `PLUGGY_NUBANK_ITEM_ID`
   e `PLUGGY_MERCADO_PAGO_ITEM_ID`. Repita o comando de inicialização.
5. Confira **Faturas → Consultar faturas** ou **Compras → Atualizar compras**.
   O agendador consulta o provedor a cada hora. A atualização na origem é diária,
   e uma nova consulta só obtém o que o Meu Pluggy já disponibilizou.

O painel registra informações e concilia cobranças. Os pagamentos continuam na
instituição. Em caso de autorização expirada, renove o consentimento e confira
os IDs antes de reconectar. A troca de um `itemId` já associado exige revisão
do histórico.

## Parar e atualizar

Para parar, execute `docker compose --env-file .env.local stop`. Para voltar,
repita os comandos da etapa 3. Antes de atualizar o código, faça uma cópia de
segurança do banco, guarde os arquivos privados e confira as migrações.
Após a atualização, repita a etapa 3 e valide o acesso.

O [Compose recria os serviços alterados](https://docs.docker.com/reference/cli/docker/compose/up/)
e mantém o volume `postgres-data`. Evite `down --volumes`, pois
[essa opção remove o volume do banco](https://docs.docker.com/reference/cli/docker/compose/down/).
