#!/usr/bin/env bash
# Deploy the Warden to Azure Container Apps (bleat-lyco).
#
# Creates (idempotently, safe to re-run):
#   rg-warden                       resource group (REGION)
#   wardenacr<suffix>               container registry (Basic)
#   stwarden<suffix>                 storage account + 'warden-saves' file share
#   warden-env                      container apps environment
#   warden                          the app: 1 replica, WS ingress, /data volume
#
# Prerequisites: az login; DEEPSEEK_API_KEY and OPENROUTER_API_KEY in the
# environment. WARDEN_ACCESS_TOKEN is generated here if not set — the script
# prints it at the end; it is never written to the repo.
set -euo pipefail

REGION="${AZURE_REGION:-westus2}"
RG="${AZURE_RG:-rg-warden}"
APP="warden"
# Defaults embed the HEAD short SHA so a first run cannot collide with another
# deployment's names. Re-runs (and CI) must pin AZURE_ACR/AZURE_STG to the
# names created on the first run, or each commit would provision duplicates.
SUFFIX="$(printf '%s' "$(git rev-parse --short HEAD 2>/dev/null || echo warden)" | tr -c 'a-z0-9' 'x' | cut -c1-6)"
ACR="${AZURE_ACR:-wardenacr${SUFFIX}}"
STG="${AZURE_STG:-stwarden${SUFFIX}}"
SHARE="warden-saves"

[[ -n "${DEEPSEEK_API_KEY:-}" ]] || { echo "DEEPSEEK_API_KEY not set" >&2; exit 1; }
[[ -n "${OPENROUTER_API_KEY:-}" ]] || { echo "OPENROUTER_API_KEY not set" >&2; exit 1; }
export WARDEN_ACCESS_TOKEN="${WARDEN_ACCESS_TOKEN:-$(openssl rand -hex 16)}"

echo "==> resource group"
az group create --name "$RG" --location "$REGION" --output none

echo "==> container registry ($ACR)"
az acr create --name "$ACR" --resource-group "$RG" --sku Basic --output none || true
az acr update --name "$ACR" --admin-enabled true --output none

echo "==> build and push the image (cloud build)"
az acr build --registry "$ACR" --image "warden:latest" --file Dockerfile . --output none

echo "==> storage ($STG / $SHARE)"
az storage account create --name "$STG" --resource-group "$RG" --location "$REGION" \
  --sku Standard_LRS --kind StorageV2 --output none
# az 2.94+ needs the full resource ID for the share, not the bare account name.
STG_ID="$(az storage account show --name "$STG" --resource-group "$RG" --query 'id' -o tsv)"
az storage share-rm create --storage-account "$STG_ID" --name "$SHARE" --quota 5 --output none
STORAGE_KEY="$(az storage account keys list --account-name "$STG" --resource-group "$RG" --query '[0].value' -o tsv)"

echo "==> container apps environment"
az containerapp env create --name warden-env --resource-group "$RG" --location "$REGION" --output none

# Managed environment storage: the app's volume references it by name
# (inline azureFile keys in the ARM volume block are rejected by the API).
az containerapp env storage set --storage-name "$SHARE" --name warden-env \
  --resource-group "$RG" --access-mode ReadWrite \
  --account-name "$STG" --azure-file-account-key "$STORAGE_KEY" \
  --azure-file-share-name "$SHARE" --output none

ACR_PASSWORD="$(az acr credential show --name "$ACR" --query 'passwords[0].value' -o tsv)"

echo "==> container app (ARM deployment)"
# The ARM template is deterministic where `az containerapp create --yaml`
# is not; secrets arrive as parameters and are never on disk.
az deployment group create --resource-group "$RG" \
  --template-file scripts/azure/containerapp.arm.json \
  --parameters "location=$REGION" "environmentName=warden-env" \
     "acrServer=$ACR.azurecr.io" "acrUsername=$ACR" "acrPassword=$ACR_PASSWORD" \
     "image=$ACR.azurecr.io/$APP:latest" \
     "deepseekKey=$DEEPSEEK_API_KEY" "openrouterKey=$OPENROUTER_API_KEY" \
     "accessToken=$WARDEN_ACCESS_TOKEN" --output none

URL="$(az containerapp show --name "$APP" --resource-group "$RG" --query 'properties.configuration.ingress.fqdn' -o tsv)"
echo ""
echo "deployed: https://$URL"
echo "table token: $WARDEN_ACCESS_TOKEN"
