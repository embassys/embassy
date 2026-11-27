#!/usr/bin/env bash
# Deploys Embassy on Google Cloud Run with a Cloud SQL Postgres database, in
# Cloud Shell. The README's Open in Cloud Shell link opens
# scripts/cloud-run/tutorial.md, whose one step runs it. Running it again keeps
# the database and deploys the current code. See docs/deploy-cloud-run.md.
#
#   bash scripts/cloud-run/deploy.sh [project]
#
# The project defaults to Cloud Shell's current one. Asks for the region and,
# on the first deploy, the deploy secret, unless GOOGLE_CLOUD_REGION and
# EMBASSY_SECRET are set. The service is named K_SERVICE (default embassy).
set -euo pipefail
cd "$(dirname "$0")/../.."

project="${1:-${GOOGLE_CLOUD_PROJECT:-$(gcloud config get-value project 2> /dev/null || true)}}"
service="${K_SERVICE:-embassy}"
instance="$service-db"
secret="$service-database-url"
if [ -z "$project" ]; then
  echo "Pick a project first: bash scripts/cloud-run/deploy.sh <project id>" >&2
  exit 1
fi

# Runs gcloud on the project, waiting and trying again for up to ten minutes
# while Google rate-limits the call (429) or an API turned on moments ago has
# not reached all of Google yet (403 SERVICE_DISABLED). Google's own Run on
# Google Cloud button stops at either, so this script replaces it (D75).
g() {
  local wait=5 waited=0 err status
  err="$(mktemp)"
  while true; do
    # stderr is shown and kept; stdout stays clean for $(g ...).
    status=0
    { gcloud "$@" --project "$project" --quiet 2>&1 1>&3 | tee "$err" >&2; } 3>&1 || status=$?
    if [ "$status" -eq 0 ]; then
      rm -f "$err"
      return 0
    fi
    if [ "$waited" -lt 600 ] && grep -qE 'RESOURCE_EXHAUSTED|rateLimitExceeded|SERVICE_DISABLED|accessNotConfigured|has not been used in project' "$err"; then
      echo "Google is not ready yet; trying again in ${wait}s" >&2
      sleep "$wait"
      waited=$((waited + wait))
      wait=$((wait < 60 ? wait * 2 : 60))
      continue
    fi
    if grep -qi 'billing' "$err"; then
      echo "Turn on billing for $project, then run this again: https://console.cloud.google.com/billing/linkedaccount?project=$project" >&2
    fi
    rm -f "$err"
    return "$status"
  done
}

echo "Turning on the Google Cloud services Embassy needs in $project"
g services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  compute.googleapis.com sqladmin.googleapis.com secretmanager.googleapis.com

region="${GOOGLE_CLOUD_REGION:-}"
deployed="$(g run services list --filter "metadata.name=$service" \
  --format 'value(metadata.labels."cloud.googleapis.com/location")' 2> /dev/null || true)"
if [ -n "$deployed" ]; then
  region="$deployed"
  echo "Updating $service in $region"
elif [ -z "$region" ]; then
  read -r -p "Region, for example us-central1, europe-west1 or asia-northeast1 [us-central1]: " region
  region="${region:-us-central1}"
fi

# The admin page's Update now button opens the same link again (D179). gcloud
# splits the variables at @ (`^@^`) here, since the link holds = and &.
update_url='https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https://github.com/embassys/embassy&cloudshell_git_branch=release&cloudshell_workspace=.&cloudshell_tutorial=scripts/cloud-run/tutorial.md&show=terminal'
update_steps="Cloud Shell opens Embassy's walkthrough: run its one command. It updates this server to the latest release without asking anything."
env_flags=(--update-env-vars "^@^EMBASSY_UPDATE_URL=$update_url@EMBASSY_UPDATE_STEPS=$update_steps")
env_file=''
if [ -z "$deployed" ]; then
  # The server's own rule (secretProblem in packages/core/src/keyring.ts).
  secret_problem() {
    if [ "${#1}" -lt 32 ]; then
      echo "That is ${#1} characters; it needs 32 or more."
    elif printf '%s' "$1" | grep -Eiq 'replace|example|change.?me|secret-secret' ||
      [ "$(printf '%s' "$1" | fold -w1 | sort -u | wc -l)" -lt 12 ]; then
      echo "That looks like an example or typed value; it needs to be random."
    fi
  }
  key="${EMBASSY_SECRET:-}"
  if [ -n "$key" ] && [ -n "$(secret_problem "$key")" ]; then
    echo "EMBASSY_SECRET: $(secret_problem "$key")"
    key=''
  fi
  while [ -z "$key" ]; do
    echo "The deploy secret is the server's master key. Press Enter to generate one, or paste"
    echo "a password of 32 or more characters from your password manager (it is not shown)."
    read -r -s -p "Deploy secret: " key
    echo
    if [ -z "$key" ]; then
      # 36 random bytes are 48 base64url characters, as pnpm dev:init makes.
      key="$(head -c 36 /dev/urandom | base64 | tr '+/' '-_' | tr -d '\n=')"
      echo
      echo "Your deploy secret, shown only now. Save it in your password manager before going on:"
      echo
      echo "  $key"
      echo
      read -r -p "Press Enter once it is saved. " _
    elif [ -n "$(secret_problem "$key")" ]; then
      secret_problem "$key"
      key=''
    fi
  done
  # The first deploy sets every variable from a file, where no character of
  # the secret can split the list, as YAML's double-quoted strings.
  quoted() {
    local value="${1//\\/\\\\}"
    printf '"%s"' "${value//\"/\\\"}"
  }
  env_file="$(mktemp)"
  trap 'rm -f "$env_file"' EXIT
  printf 'EMBASSY_SECRET: %s\nEMBASSY_UPDATE_URL: %s\nEMBASSY_UPDATE_STEPS: %s\n' \
    "$(quoted "$key")" "$(quoted "$update_url")" "$(quoted "$update_steps")" > "$env_file"
  env_flags=(--env-vars-file "$env_file")
fi

# Cloud Run builds and runs as the project's default compute service account.
number="$(g projects describe "$project" --format 'value(projectNumber)')"
account="serviceAccount:$number-compute@developer.gserviceaccount.com"
for role in roles/cloudbuild.builds.builder roles/cloudsql.client; do
  g projects add-iam-policy-binding "$project" --member "$account" --role "$role" --condition None > /dev/null
done

if ! g sql instances describe "$instance" > /dev/null 2>&1; then
  echo "Creating the Cloud SQL database $instance in $region (this takes several minutes)"
  # The smallest shared-core machine. It has a public address but no
  # authorized networks: only Cloud Run's Cloud SQL connection reaches it.
  g sql instances create "$instance" --region "$region" \
    --database-version POSTGRES_17 --edition enterprise --tier db-f1-micro \
    --storage-size 10 --storage-auto-increase > /dev/null
fi
if ! g sql databases describe embassy --instance "$instance" > /dev/null 2>&1; then
  g sql databases create embassy --instance "$instance" > /dev/null
fi

# The connection string, with a random password, lives only in Secret Manager.
if ! g secrets describe "$secret" > /dev/null 2>&1; then
  password="$(openssl rand -hex 24)"
  if g sql users list --instance "$instance" --format 'value(name)' | grep -qx embassy; then
    g sql users set-password embassy --instance "$instance" --password "$password"
  else
    g sql users create embassy --instance "$instance" --password "$password"
  fi
  # A file, not stdin, so a retried call reads it again.
  url_file="$(mktemp)"
  trap 'rm -f "$url_file" "$env_file"' EXIT
  printf '%s' "postgres://embassy:$password@/embassy?host=/cloudsql/$project:$region:$instance" > "$url_file"
  g secrets create "$secret" --data-file "$url_file" --replication-policy automatic
  rm -f "$url_file"
fi
g secrets add-iam-policy-binding "$secret" --member "$account" \
  --role roles/secretmanager.secretAccessor > /dev/null

echo "Building and deploying $service (this takes a few minutes)"
g run deploy "$service" --source . --region "$region" --allow-unauthenticated \
  --memory 512Mi --cpu 1 --max-instances 4 \
  --add-cloudsql-instances "$project:$region:$instance" \
  --set-secrets "DATABASE_URL=$secret:latest" "${env_flags[@]}"

# The address gcloud prints above; the service also answers on an older
# random one, which would only confuse.
url="https://$service-$number.$region.run.app"
echo
echo "Embassy is running at $url"
echo "Open it, paste the deploy secret and create your account, which becomes the admin."
