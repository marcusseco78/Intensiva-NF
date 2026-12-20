# INTENSIVA! Fiscal

Pacote com duas pastas:

- `frontend/` → Firebase Hosting (PWA no celular)
- `backend/` → Google Cloud Run (e-CNPJ A1 + SEFIN)

## O que mudou
- HSA e HSI continuam sendo interpretados no celular.
- HSI diferencia repasse e plantão.
- Tributação recorrente configurada: ISS 2% retido, CST PIS/COFINS 01, PIS 0,65%, COFINS 3%, retenção tipo 3.
- Backend recebe os dados, monta/assina a DPS e transmite à **Produção Restrita**.
- Certificado PFX e senha ficam no Secret Manager/Cloud Run.
- Produção real continua bloqueada até o teste de homologação passar.

## Ordem
1. Publicar `frontend` no Firebase Hosting.
2. Criar os 3 secrets no Secret Manager.
3. Publicar `backend` no Cloud Run.
4. Colar URL do Cloud Run + chave do app na tela do INTENSIVA! Fiscal.
5. Testar `/certificate/status`.
6. Emitir uma DPS em homologação.
7. Somente depois liberar produção.
