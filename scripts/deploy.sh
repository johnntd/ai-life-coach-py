#!/usr/bin/env bash
set -euo pipefail

# =========================
# Config (override via env)
# =========================
PROJECT="${PROJECT:-ai-life-coach-694f9}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-ai-life-coach-py}"

# Comma-separated list for CORS in your FastAPI app
ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-*}"

# Model knobs (already respected by server/main.py)
PRIMARY_MODEL="${PRIMARY_MODEL:-gpt-5-2025-08-07}"
FALLBACK_MODEL="${FALLBACK_MODEL:-gpt-4o}"
TTS_MODEL="${TTS_MODEL:-gpt-4o-mini-tts}"
TTS_VOICE="${TTS_VOICE:-alloy}"

# Name of the Secret Manager secret that stores your OpenAI key
OPENAI_SECRET_NAME="${OPENAI_SECRET_NAME:-openai-api-key}"

# If you already have a valid secret version and do NOT want to add a new one, set:
#   SKIP_SECRET_VERSION=1 ./deploy.sh
SKIP_SECRET_VERSION="${SKIP_SECRET_VERSION:-0}"

# =========================
# Helpers
# =========================
log()  { printf "\033[1;34m[deploy]\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m[warn]\033[0m %s\n" "$*" >&2; }
die()  { printf "\033[1;31m[error]\033[0m %s\n" "$*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || die "Missing dependency: $1"; }

# =========================
# Pre-flight checks
# =========================
need gcloud
need curl

log "Project: $PROJECT"
log "Region:  $REGION"
log "Service: $SERVICE"

# Make sure required services are enabled (idempotent).
log "Enabling required services (Cloud Run, Secret Manager, Cloud Build)…"
gcloud services enable run.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com \
  --project "$PROJECT" >/dev/null

# =========================
# Secret Manager (OpenAI key)
# =========================
if ! gcloud secrets describe "$OPENAI_SECRET_NAME" --project "$PROJECT" >/dev/null 2>&1; then
  log "Creating Secret Manager secret: $OPENAI_SECRET_NAME"
  gcloud secrets create "$OPENAI_SECRET_NAME" --replication-policy="automatic" --project "$PROJECT"
else
  log "Secret exists: $OPENAI_SECRET_NAME"
fi

# Bind the Cloud Run runtime service account to access the secret (idempotent).
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
SA="service-$PROJECT_NUMBER@serverless-robot-prod.iam.gserviceaccount.com"
log "Granting secret accessor to Cloud Run runtime SA: $SA"
gcloud secrets add-iam-policy-binding "$OPENAI_SECRET_NAME" \
  --member="serviceAccount:$SA" \
  --role="roles/secretmanager.secretAccessor" \
  --project "$PROJECT" >/dev/null

# Add a new secret version unless explicitly skipped
if [[ "$SKIP_SECRET_VERSION" != "1" ]]; then
  if [[ -n "${OPENAI_API_KEY:-}" ]]; then
    log "Adding new secret version from OPENAI_API_KEY env var"
    printf '%s' "$OPENAI_API_KEY" | gcloud secrets versions add "$OPENAI_SECRET_NAME" --data-file=- --project "$PROJECT" >/dev/null
  else
    warn "OPENAI_API_KEY env var not set. You can paste it now (input hidden)."
    read -s -p "Paste OPENAI_API_KEY: " OPENAI_KEY; echo
    if [[ -z "$OPENAI_KEY" ]]; then
      die "No key provided."
    fi
    printf '%s' "$OPENAI_KEY" | gcloud secrets versions add "$OPENAI_SECRET_NAME" --data-file=- --project "$PROJECT" >/dev/null
    unset OPENAI_KEY
    log "Added secret version."
  fi
else
  log "SKIP_SECRET_VERSION=1 — not adding a new secret version."
fi

# =========================
# Deploy to Cloud Run (source deploy)
# =========================
log "Deploying to Cloud Run (this uses Cloud Build; may take a few minutes)…"

gcloud run deploy "$SERVICE" \
  --source . \
  --region "$REGION" \
  --project "$PROJECT" \
  --allow-unauthenticated \
  --set-build-env-vars GOOGLE_ENTRYPOINT='uvicorn server.main:app --host 0.0.0.0 --port $PORT' \
  --set-secrets OPENAI_API_KEY="${OPENAI_SECRET_NAME}:latest" \
  --set-env-vars "TTS_MODEL=${TTS_MODEL},TTS_VOICE=${TTS_VOICE},PRIMARY_MODEL=${PRIMARY_MODEL},FALLBACK_MODEL=${FALLBACK_MODEL},ALLOWED_ORIGINS=${ALLOWED_ORIGINS}" \
  >/dev/null

SVC_URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --project "$PROJECT" --format='value(status.url)')"
log "Service URL: $SVC_URL"

# =========================
# Smoke test
# =========================
log "Running health check…"
if curl -fsS "$SVC_URL/health" >/dev/null; then
  log "Health endpoint OK."
else
  warn "Health endpoint not reachable yet. Cloud Run may still be warming."
fi

# Optional network/OpenAI check (requires Python for pretty-printing)
if command -v python >/dev/null 2>&1; then
  log "Checking outbound + OpenAI reachability (health?net=1)…"
  set +e
  curl -s "$SVC_URL/health?net=1" | python - <<'PY'
import sys, json
raw = sys.stdin.read().strip()
if not raw:
    print("No response from service yet.")
else:
    try:
        print(json.dumps(json.loads(raw), indent=2))
    except Exception as e:
        print("Raw response:", raw[:500], "\nParse error:", e)
PY
  set -e
else
  warn "Python not found; skipping pretty-printed health output."
  curl -s "$SVC_URL/health?net=1" || true
fi

log "Done."
