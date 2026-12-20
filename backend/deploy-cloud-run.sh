#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${1:?Uso: ./deploy-cloud-run.sh PROJECT_ID REGION}"
REGION="${2:-southamerica-east1}"
SERVICE="intensiva-nf-api"

gcloud config set project "$PROJECT_ID"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com

echo "Deploy do código. Os secrets devem existir antes."
gcloud run deploy "$SERVICE" \
  --source . \
  --region "$REGION" \
  --allow-unauthenticated \
  --min 0 \
  --max 1 \
  --memory 512Mi \
  --cpu 1 \
  --set-env-vars "NFSE_MODE=restrita,ALLOW_PRODUCTION=false,NFSE_PFX_PATH=/secrets/ecnpj.pfx,NFSE_DPS_SERIE=90001" \
  --set-secrets "/secrets/ecnpj.pfx=NFSE_PFX:latest,NFSE_PFX_PASSWORD=NFSE_PFX_PASSWORD:latest,APP_API_KEY=INTENSIVA_APP_API_KEY:latest"
