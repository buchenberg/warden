#!/usr/bin/env bash
# Deploy the Warden to Azure Container Apps (bleat-lyco, bleat-xojg).
#
# Creates (idempotently, safe to re-run):
#   rg-warden                       resource group (REGION)
#   wardenacr<suffix>               container registry (Basic)
#   warden-pg-<suffix>              Azure Database for PostgreSQL Flexible Server
#                                   (Burstable B1ms) + 'warden' database + pgvector
#   warden-env                      container apps environment
#   warden                          the app: 1 replica, WS ingress
#
# Persistence: PostgreSQL (DATABASE_URL), shared by every campaign. The app
# creates its own schema on first use.
#
# Prerequisites: az login; DEEPSEEK_API_KEY, OPENROUTER_API_KEY and
# WARDEN_PG_PASSWORD in the environment (min 8 chars, 3 of upper/lower/digit/
# special). WARDEN_ACCESS_TOKEN is generated here if not set — the script
# prints it at the end; it is never written to the repo.
set -euo pipefail

REGION="${AZURE_REGION:-westus2}"
PG_REGION="${AZURE_PG_REGION:-westus}" # westus2 cannot host flexible servers on this offer
RG="${AZURE_RG:-rg-warden}"
APP="warden"
# Defaults embed the HEAD short SHA so a first run cannot collide with another
# deployment's names. Re-runs (and CI) must pin AZURE_ACR/AZURE_PG to the
# names created on the first run, or each commit would provision duplicates.
SUFFIX="$(printf '%s' "$(git rev-parse --short HEAD 2>/dev/null || echo warden)" | tr -c 'a-z0-9' 'x' | cut -c1-6)"
ACR="${AZURE_ACR:-wardenacr${SUFFIX}}"
PG="${AZURE_PG:-warden-pg-${SUFFIX}}"
PG_USER="${AZURE_PG_USER:-wardenapp}"
PG_DB="warden"

[[ -n "${DEEPSEEK_API_KEY:-}" ]] || { echo "DEEPSEEK_API_KEY not set" >&2; exit 1; }
[[ -n "${OPENROUTER_API_KEY:-}" ]] || { echo "OPENROUTER_API_KEY not set" >&2; exit 1; }
[[ -n "${WARDEN_PG_PASSWORD:-}" ]] || { echo "WARDEN_PG_PASSWORD not set (min 8 chars, 3 of upper/lower/digit/special)" >&2; exit 1; }
export WARDEN_ACCESS_TOKEN="${WARDEN_ACCESS_TOKEN:-$(openssl rand -hex 16)}"

echo "==> resource group"
az group create --name "$RG" --location "$REGION" --output none

echo "==> container registry ($ACR)"
az acr create --name "$ACR" --resource-group "$RG" --sku Basic --output none || true
az acr update --name "$ACR" --admin-enabled true --output none

echo "==> build and push the image (cloud build)"
# Tag per commit, not :latest. Container Apps pins the digest when a revision
# is created; re-deploying the same mutable tag with unchanged config is a
# no-op — the build lands in ACR but the app keeps running the old image. A
# commit-unique tag changes the config every deploy, so every CI run really
# rolls the app forward.
TAG="$(git rev-parse --short HEAD)"
az acr build --registry "$ACR" --image "warden:${TAG}" --file Dockerfile . --output none

echo "==> postgres ($PG in $PG_REGION)"
if ! az postgres flexible-server show --name "$PG" --resource-group "$RG" --query name -o tsv >/dev/null 2>&1; then
  az postgres flexible-server create --name "$PG" --resource-group "$RG" \
    --location "$PG_REGION" --tier Burstable --sku-name Standard_B1ms \
    --version 16 --storage-size 32 --admin-user "$PG_USER" \
    --admin-password "$WARDEN_PG_PASSWORD" --public-access 0.0.0.0 --output none
fi
az postgres flexible-server firewall-rule create --resource-group "$RG" --server-name "$PG" \
  --name allow-all --start-ip-address 0.0.0.0 --end-ip-address 255.255.255.255 --output none || true
# pgvector ships with Flexible Server but must be named in azure.extensions first.
az postgres flexible-server parameter set --resource-group "$RG" --server-name "$PG" \
  --name azure.extensions --value vector --output none
az postgres flexible-server db create --resource-group "$RG" --server-name "$PG" \
  --database-name "$PG_DB" --output none || true
docker run --rm -e PGPASSWORD="$WARDEN_PG_PASSWORD" pgvector/pgvector:0.8.1-pg16 \
  psql "host=${PG}.postgres.database.azure.com port=5432 dbname=${PG_DB} user=${PG_USER} sslmode=require" \
  -c "CREATE EXTENSION IF NOT EXISTS vector" >/dev/null
# The store's lazy schema init does the rest on first use.
DATABASE_URL="postgres://${PG_USER}:$(node -e 'console.log(encodeURIComponent(process.argv[1]))' "$WARDEN_PG_PASSWORD")@${PG}.postgres.database.azure.com:5432/${PG_DB}?sslmode=require"

echo "==> container apps environment"
az containerapp env create --name warden-env --resource-group "$RG" --location "$REGION" --output none

ACR_PASSWORD="$(az acr credential show --name "$ACR" --query 'passwords[0].value' -o tsv)"

echo "==> container app (ARM deployment)"
# The ARM template is deterministic where `az containerapp create --yaml`
# is not; secrets arrive as parameters and are never on disk.
az deployment group create --resource-group "$RG" \
  --template-file scripts/azure/containerapp.arm.json \
  --parameters "location=$REGION" "environmentName=warden-env" \
     "acrServer=$ACR.azurecr.io" "acrUsername=$ACR" "acrPassword=$ACR_PASSWORD" \
     "image=$ACR.azurecr.io/$APP:${TAG}" \
     "deepseekKey=$DEEPSEEK_API_KEY" "openrouterKey=$OPENROUTER_API_KEY" \
     "accessToken=$WARDEN_ACCESS_TOKEN" "databaseUrl=$DATABASE_URL" --output none

URL="$(az containerapp show --name "$APP" --resource-group "$RG" --query 'properties.configuration.ingress.fqdn' -o tsv)"
echo ""
echo "deployed: https://$URL"
echo "table token: $WARDEN_ACCESS_TOKEN"
