# Backend — Intensiva NF v0.5

## Estado
A emissão está configurada para **Produção Restrita / homologação**. Produção real fica bloqueada por duas travas.

A API oficial da SEFIN recebe uma DPS no `POST /nfse`; a geração é síncrona e devolve a chave/XML quando aceita. O backend usa o e-CNPJ A1 para mTLS e assinatura, por meio da biblioteca `@useinvio/nfse-sdk` fixada na versão 2.2.0.

## Secrets (Google Secret Manager)

Crie três secrets:

- `NFSE_PFX` → conteúdo binário do arquivo `.pfx` da Intensiva.
- `NFSE_PFX_PASSWORD` → senha do PFX.
- `INTENSIVA_APP_API_KEY` → uma chave aleatória longa, usada para impedir chamadas anônimas ao backend.

**Nunca** coloque PFX ou senha no GitHub/Firebase.

Exemplo para gerar a chave do app no Cloud Shell:

    openssl rand -hex 32

## Upload do PFX pelo Cloud Shell

Faça upload do arquivo PFX para a sessão do Cloud Shell e execute:

    gcloud secrets create NFSE_PFX --data-file="./intensiva-ecnpj-a1.pfx"
    printf '%s' 'SUA_SENHA_DO_PFX' | gcloud secrets create NFSE_PFX_PASSWORD --data-file=-
    openssl rand -hex 32 | tr -d '\n' | gcloud secrets create INTENSIVA_APP_API_KEY --data-file=-

Se os secrets já existirem, adicione novas versões:

    gcloud secrets versions add NFSE_PFX --data-file="./intensiva-ecnpj-a1.pfx"

## Deploy

    gcloud run deploy intensiva-nf-api       --source .       --region southamerica-east1       --allow-unauthenticated       --min 0 --max 1       --memory 512Mi       --set-env-vars "NFSE_MODE=restrita,ALLOW_PRODUCTION=false,NFSE_PFX_PATH=/secrets/ecnpj.pfx,NFSE_DPS_SERIE=90001,ALLOWED_ORIGINS=https://SEU-PROJETO.web.app"       --set-secrets "/secrets/ecnpj.pfx=NFSE_PFX:latest,NFSE_PFX_PASSWORD=NFSE_PFX_PASSWORD:latest,APP_API_KEY=INTENSIVA_APP_API_KEY:latest"

Depois copie a URL `https://...run.app`.

## Segurança
O serviço fica acessível pela internet, mas `/nfse/*` exige a chave `X-Intensiva-Key`.
No frontend, essa chave fica apenas no `localStorage` do seu celular; ela não é embutida no código público.

## Produção
Só após uma emissão correta em homologação:
- `NFSE_MODE=producao`
- `ALLOW_PRODUCTION=true`

Mesmo assim o backend exige a frase `EMITIR NOTA REAL` em cada chamada de produção.

## Gmail e Drive

A integração usa OAuth 2.0 no backend para ler os pedidos, responder no mesmo tópico
com DANFSe e XML e arquivar os dois documentos no Drive. O envio exige confirmação
explícita na tela e é idempotente: um pedido já registrado como enviado não é reenviado.

Escopos necessários no refresh token:

- `https://www.googleapis.com/auth/gmail.readonly`
- `https://www.googleapis.com/auth/gmail.send`
- `https://www.googleapis.com/auth/drive.file`

Configuração necessária no projeto `intensiva--nf`:

1. Habilitar a Gmail API.
2. Criar um cliente OAuth 2.0 para aplicativo da Web.
3. Autorizar a conta `intensiva@intensivaneonatal.com` e obter um refresh token.
4. Guardar `GMAIL_CLIENT_SECRET` e `GMAIL_REFRESH_TOKEN` no Secret Manager.
5. Informar `GMAIL_CLIENT_ID` e `GMAIL_ACCOUNT` como variáveis do Cloud Run.

O Drive cria automaticamente a estrutura `Intensiva NFS-e/AAAA/MM`. Os destinatários
são extraídos somente do texto atual que solicita o envio; quando nenhum é encontrado,
o sistema usa apenas o remetente do pedido. A tela sempre mostra a prévia antes de enviar.

Endpoints protegidos pela chave do aplicativo:

- `GET /gmail/status`
- `GET /gmail/messages`
- `GET /gmail/messages/:id`

## Histórico dos pedidos

O andamento é persistido na coleção `gmailOrders` do Firestore, usando o ID permanente
da mensagem do Gmail. O Gmail continua exclusivamente em modo de leitura. Situações:
`novo`, `em_uso`, `homologado`, `nf_gerada` e `enviado`.

## Próxima etapa: PDF da NFS-e

Gerar um PDF próprio para encaminhamento ao tomador, com leitura visual inspirada no
SIMPLISS Blumenau e todos os dados fiscais oficiais retornados pela NFS-e nacional.
