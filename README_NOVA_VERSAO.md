# INTENSIVA! NFS-e — versão 1.0.20

Atualização preparada em 09/09/2026 após a primeira emissão real da Intensiva.

## O que está funcionando

- Busca dos pedidos definitivos de HSA e HSI no Gmail, sem alterar as mensagens.
- Importação automática dos PDFs de produção anexados ao pedido.
- Interpretação do e-mail, cálculo e conferência das retenções.
- Histórico por pedido: NOVO, EM USO, HOMOLOGADO, EMITIDA, CANCELADA e SUBSTITUÍDA.
- Recuperação futura do XML autorizado e do DANFSe de cada nota.
- Substituição de NFS-e com preservação da nota anterior no histórico.
- Cancelamento disponível; o comportamento da base restrita ainda deve ser comparado com a produção real.
- Monitoramento automático do Gmail e notificações no computador e no celular.

## Novidades da v1.0.20

- Lista reorganizada como extrato, com cinco colunas fixas e cabeçalhos.
- NFS-e identificada como crédito e impostos/compromissos como débito.
- Débitos aparecem com sinal negativo e múltiplas DARFs ocupam linhas separadas.
- Data e situação permanecem em uma faixa própria acima das colunas.

## Novidades da v1.0.19

- Reconhece prazos escritos como “deve ser entregue até o dia ... às ...” no corpo do e-mail.
- Lê cada DARF anexada separadamente e mostra imposto, valor e vencimento em linhas próprias.
- Reprocessa os resumos gravados pela versão anterior para preencher os novos campos.

## Novidades da v1.0.18

- A lista lê automaticamente os PDFs dos pedidos sem exigir a abertura prévia.
- Valor bruto, vencimento e limite são extraídos em segundo plano e aparecem no cartão.
- O resumo é salvo no histórico; cada anexo é interpretado apenas uma vez.

## Novidades da v1.0.17

- O cartão do pedido é atualizado imediatamente depois da primeira montagem da DPS.
- Valor bruto, limite e vencimento passam a refletir os dados salvos sem precisar recarregar a lista.
- Quando o valor não estiver disponível, a indicação agora é “não identificado”.

## Novidades da v1.0.16

- Painel conjunto para pedidos de NFS-e, impostos e fechamento da folha.
- Avisos sem tributos em verde, guias pendentes em laranja e vencidas em vermelho.
- Leitura de competência, vencimento, valores e guias anexadas nos e-mails da Capital Contadores.
- Resposta na conversa original com comprovantes de pagamento em PDF ou imagem.

## Novidades da v1.0.15

- URL do Cloud Run e chave do aplicativo ficam protegidas no painel da engrenagem.
- A lista do Gmail mostra um cabeçalho resumido e expansível com pedido, tomador, bruto, limite de envio e vencimento.
- O nome do PDF e do XML pode ser editado antes do envio, gerado pelo padrão HSA/HSI ou copiado do assunto do e-mail.

## Novidade da v1.0.14

- A pasta-base do Google Drive pode ser alterada pela tela e vale para todos os aparelhos.
- O sistema cria automaticamente os níveis ausentes, mantém a organização por ano/mês e testa o acesso antes de salvar.
- Arquivos já arquivados não são movidos quando o destino é alterado.

## Correção da v1.0.13

- O número oficial da NFS-e (`nNFSe`) agora é extraído do XML autorizado, salvo no histórico e exibido no pedido e no resultado.

## Correção da v1.0.12

- O backend passa a persistir o estado CANCELADA junto com a confirmação da SEFIN.
- CANCELADA não pode mais ser sobrescrita por uma atualização antiga; somente uma nova chave emitida pela reemissão pode se tornar vigente.

## Novidade da v1.0.11

- Pedidos com nota cancelada passam a mostrar `Preparar nova NFS-e corrigida`.
- A reemissão preserva a chave cancelada no histórico e registra a nova chave como vigente.

## Correção da v1.0.10

- Reconhece `E0840` como confirmação oficial de que o cancelamento já está vinculado à NFS-e e atualiza o histórico local para CANCELADA.

## Correção da v1.0.9

- Reconhece `eventoXmlGZipB64` como confirmação de cancelamento aceita pela SEFIN.
- Antes de transmitir, consulta se o cancelamento já está registrado e, quando estiver, apenas reconcilia o histórico do pedido.
- Impede a retransmissão acidental do cancelamento e deixa de exibir o XML compactado como erro.

## Correção da v1.0.8

- Adapta o identificador do pedido de cancelamento ao esquema RTC atualmente aplicado pela SEFIN: `PRE` + chave da NFS-e (50 dígitos) + código do evento (6 dígitos).
- Remove do pedido o antigo sequencial de três dígitos e o elemento `nPedRegEvento`, retirados do esquema atual.

## Correções da v1.0.7

- A competência fiscal passa a ser sempre o primeiro dia do mês da emissão. O mês dos serviços permanece somente na descrição.
- Em produção, o backend bloqueia uma competência de outro mês para evitar nova divergência na guia municipal de ISS.
- Corrige o nome do campo JSON do pedido de cancelamento conforme a especificação oficial da SEFIN (`pedidoRegistroEventoXmlGZipB64`).
- Mostra código, descrição e complemento devolvidos pela SEFIN quando um evento for rejeitado.

## Correção da v1.0.6

- Corrige a estrutura e o sequencial obrigatório do evento de cancelamento.
- Melhora o registro de erros devolvidos durante o cancelamento.

## Novidade da v1.0.5

Após uma NFS-e real ser emitida e vinculada a um pedido do Gmail, o resultado mostra
`Enviar ao hospital e guardar no Drive`.

- A tela apresenta destinatários, assunto, mensagem e os dois anexos antes do envio.
- São aceitos somente endereços solicitados no texto atual do pedido.
- Se o texto não indicar destinatários, a resposta vai somente ao remetente.
- A DANFSe e o XML são anexados à resposta no mesmo tópico do Gmail.
- Os mesmos arquivos são arquivados em `Intensiva NFS-e/AAAA/MM` no Drive.
- O pedido passa a `ENVIADO` e não pode ser reenviado por engano.
- XMLs reais agora são baixados com o nome `NFS-e-CHAVE.xml`.

Para essa função, o token Google precisa conter `gmail.readonly`, `gmail.send` e
`drive.file`. Sem a nova autorização, a emissão e os downloads continuam funcionando,
mas o envio/arquivamento permanece indisponível.

## Novidade anterior da v1.0.1

A notificação agora funciona como atalho para o pedido:

- quando existe um único pedido novo, tocar na notificação abre o e-mail correspondente, importa os PDFs e inicia a interpretação;
- quando existem vários pedidos novos, o aplicativo abre a lista já atualizada;
- pedidos ainda não utilizados aparecem com a marca NOVO;
- funciona com o aplicativo fechado ou já aberto.

Uma notificação recebida antes da publicação da v1.0.1 continuará usando o comportamento antigo.

## Publicação

### 1. Backend

No PowerShell:

```powershell
cd "C:\Users\marcu\OneDrive\Documents\ChatGPT\Intensiva! NF\backend"

& "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd" run deploy intensiva-nf-api --source . --region southamerica-east1 --project intensiva--nf --allow-unauthenticated
```

Esse comando preserva a configuração e os segredos existentes do serviço.

### 2. Aplicativo

```powershell
cd "C:\Users\marcu\OneDrive\Documents\ChatGPT\Intensiva! NF\frontend"

firebase.cmd deploy --only hosting --project intensiva--nf
```

Se o Firebase informar que a credencial venceu, execute `firebase login --reauth` e repita o segundo bloco.

## Teste após a publicação

1. Abra `https://intensiva--nf.web.app/?novos=1`.
2. A lista do Gmail deve carregar automaticamente.
3. Confira se os pedidos virgens estão marcados como NOVO.
4. O teste de abertura direta ocorrerá na próxima notificação gerada pelo monitor.

## Segurança da produção real

- O certificado A1, a senha, a chave do aplicativo e os tokens do Gmail permanecem no Secret Manager/Cloud Run e não estão neste ZIP.
- A emissão real exige a confirmação digitada `EMITIR NOTA REAL`.
- O cancelamento real exige sua confirmação específica.
- Antes da primeira emissão, confira tomador, competência, descrição, valor bruto e retenções.

## Estrutura do pacote

- `frontend/`: aplicativo instalado no computador/celular e publicado no Firebase Hosting.
- `backend/`: integração segura com Gmail, Firestore, certificado A1 e NFS-e Nacional no Cloud Run.
- `README_NOVA_VERSAO.md`: este resumo de atualização.
