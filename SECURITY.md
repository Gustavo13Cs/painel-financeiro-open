# Segurança e privacidade

Este é um projeto de finanças pessoais para um proprietário por instalação. Use a demonstração para testar com dados sintéticos. A configuração de desenvolvimento está preparada para acesso local.

- Guarde os arquivos de ambiente, chaves, identificadores do provedor, exportações e cópias de segurança fora do controle de versão. Use segredos distintos para sessão, integrações e tarefas agendadas.
- Mantenha as portas locais restritas ao próprio computador. O banco de desenvolvimento e o banco temporário da demonstração usam credenciais conhecidas. Não os exponha à internet.
- Confira o identificador do proprietário no provedor antes de usar dados reais. Para acesso fora do computador, revise transporte HTTPS, banco, cópias de segurança e autenticação.
- Use bancos separados e descartáveis para cada suíte de testes. As rotinas de teste limpam tabelas.
- Use uma planilha de exemplo para conferir a sincronização bidirecional antes de conectar suas fontes.
- Em relatos de problemas, utilize dados fictícios. Exclua cookies, tokens, links privados e identificadores de qualquer log compartilhado.

## Relatar um problema de segurança

Evite publicar dados de acesso, detalhes sensíveis ou exemplos que exponham outras pessoas em uma issue. Use o canal privado de segurança do GitHub se estiver habilitado. Se necessário, peça um canal privado ao mantenedor sem divulgar detalhes da falha.
