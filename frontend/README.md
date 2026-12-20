# INTENSIVA! Fiscal — Firebase Hosting

Esta versão está pronta para migrar do GitHub Pages para o Firebase Hosting.

## Importante
Para hospedar o HTML você NÃO precisa criar um bucket do Cloud Storage.
O Firebase Hosting já faz a hospedagem do site/PWA.

O Cloud Storage poderá ser útil depois para armazenar XML/PDF, mas isso é uma decisão separada.

## Publicação
No computador, com Node.js instalado:

    npm install -g firebase-tools
    firebase login
    firebase use --add
    firebase init hosting

No assistente do Firebase:

- Use an existing project → selecione o projeto da Intensiva
- Public directory → .
- Configure as a single-page app? → No
- Automatic builds/deploys with GitHub? → No
- Overwrite index.html? → No

Depois:

    firebase deploy --only hosting

O Firebase mostrará uma URL semelhante a:

    https://SEU-PROJETO.web.app

No Android, abra no Chrome e use “Adicionar à tela inicial / Instalar app”.

## Estrutura futura
Firebase Hosting → Cloud Run → e-CNPJ A1 → API NFS-e Nacional

O certificado e a senha nunca devem ser colocados no HTML, config.js ou repositório público.
