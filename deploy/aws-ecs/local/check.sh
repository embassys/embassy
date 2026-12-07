#!/usr/bin/env bash
# Builds the Docker image and runs it as the ECS task does (compose.yaml next
# to this file), against a Postgres that accepts only TLS, then checks:
#
# - the setup container migrates and prepares embassy_app, and the server
#   starts as that role and answers;
# - every connection of the server is TLS, verified against the mounted
#   certificate authority and the host name: another authority or a name the
#   certificate does not cover is refused, and so is a connection without TLS;
# - embassy_app cannot change the schema or the audit trail;
# - setup runs again on an existing database, and run-jobs reaches /jobs/run.
#
#   bash deploy/aws-ecs/local/check.sh
#
# Needs Docker with Compose (or DOCKER_COMPOSE naming a docker-compose binary)
# and openssl. Passwords and the deploy secret are random,
# live only in this shell's environment and are never printed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
if [ -n "${DOCKER_COMPOSE:-}" ]; then
  compose=("$DOCKER_COMPOSE" -f "$here/compose.yaml")
elif docker compose version > /dev/null 2>&1; then
  compose=(docker compose -f "$here/compose.yaml")
else
  compose=(docker-compose -f "$here/compose.yaml")
fi

# Under this folder: Docker on a Mac may share only the home folder with its VM.
work="$(mktemp -d "$here/.work.XXXXXX")"
cleanup() {
  "${compose[@]}" --profile jobs down -v --remove-orphans > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$1"; }
fail() {
  echo "FAILED: $1" >&2
  "${compose[@]}" logs --no-color db setup server 2>&1 | tail -60 >&2 || true
  exit 1
}

step 'certificates'
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=embassy-local-ca \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2> /dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=db \
  -keyout "$work/server.key" -out "$work/server.csr" 2> /dev/null
printf 'subjectAltName=DNS:db\n' > "$work/san.ext"
openssl x509 -req -in "$work/server.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" \
  -CAcreateserial -days 1 -extfile "$work/san.ext" -out "$work/server.crt" 2> /dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=another-ca \
  -keyout "$work/other-ca.key" -out "$work/other-ca.crt" 2> /dev/null
# As rds.force_ssl: TLS or nothing over the network.
cat > "$work/pg_hba.conf" << 'EOF'
local all all trust
hostssl all all all scram-sha-256
hostnossl all all all reject
EOF
chmod 644 "$work"/*.crt "$work"/*.key "$work/pg_hba.conf"

CERTS="$work"
ADMIN_PASSWORD="$(openssl rand -hex 24)"
APP_PASSWORD="$(openssl rand -hex 24)"
EMBASSY_SECRET="$(openssl rand -hex 32)"
export CERTS ADMIN_PASSWORD APP_PASSWORD EMBASSY_SECRET
if [ -z "${PORT:-}" ]; then
  if command -v node > /dev/null 2>&1; then
    PORT="$(node -e "import('node:net').then(({createServer})=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close();});})")"
  else
    PORT=38770
  fi
fi
export PORT

step 'image'
docker build -t embassy-ecs-local:check "$root"

step 'setup and server'
"${compose[@]}" up -d server || fail 'the setup or the server did not start'
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/health" > /dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$PORT/health" > /dev/null || fail 'no answer at /health'
home="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' "http://127.0.0.1:$PORT/")"
echo "GET / -> $home"
case "$home" in
  3*/app/setup*) ;;
  *) fail "/ did not send to /app/setup ($home)" ;;
esac
if curl -sS "http://127.0.0.1:$PORT/app/setup" | grep -q 'This server cannot start'; then
  fail 'the server cannot start'
fi
echo 'the server answers as embassy_app'

admin_sql() { "${compose[@]}" exec -T db psql -U embassy_admin -d embassy -tA -v ON_ERROR_STOP=1 -c "$1"; }
app_sql() {
  "${compose[@]}" exec -T -e PGPASSWORD="$APP_PASSWORD" db \
    psql "host=localhost dbname=embassy user=embassy_app sslmode=require" -tA -v ON_ERROR_STOP=1 -c "$1"
}

step 'database'
[ "$(admin_sql "select tableowner from pg_tables where tablename = 'audit_events'")" = embassy_admin ] ||
  fail 'audit_events is not owned by the admin'
[ "$(admin_sql "select rolsuper or rolcreatedb or rolcreaterole from pg_roles where rolname = 'embassy_app'")" = f ] ||
  fail 'embassy_app has more than it should'
[ "$(admin_sql "select count(*) from pg_stat_activity a join pg_stat_ssl s using (pid) where a.usename = 'embassy_app' and not s.ssl")" = 0 ] ||
  fail 'a connection of embassy_app is not TLS'
[ "$(admin_sql "select count(*) > 0 from pg_stat_activity where usename = 'embassy_app'")" = t ] ||
  fail 'the server holds no connection'
stored="$(admin_sql "select left(rolpassword, 14) from pg_authid where rolname = 'embassy_app'")"
[ "$stored" = 'SCRAM-SHA-256$' ] || fail 'the password is not stored as SCRAM'
echo 'tables owned by embassy_admin; embassy_app plain, SCRAM, on TLS only'

for statement in \
  'drop trigger audit_events_append_only on audit_events' \
  'alter table audit_events disable trigger audit_events_append_only' \
  'drop table audit_events' \
  'truncate audit_events' \
  "update audit_events set action = 'x'" \
  'delete from audit_events' \
  'create table extra (id int)' \
  'alter table "user" add column extra text' \
  'set role embassy_admin'; do
  if app_sql "$statement" > /dev/null 2>&1; then fail "embassy_app could run: $statement"; fi
done
app_sql 'select count(*) from audit_events' > /dev/null || fail 'embassy_app cannot read audit_events'
echo 'embassy_app cannot change the schema or the audit trail'

if "${compose[@]}" exec -T -e PGPASSWORD="$APP_PASSWORD" db \
  psql "host=localhost dbname=embassy user=embassy_app sslmode=disable" -c 'select 1' > /dev/null 2>&1; then
  fail 'a connection without TLS was accepted'
fi
echo 'a connection without TLS is refused'

step 'TLS verification'
"${compose[@]}" run --rm --no-deps setup > /dev/null 2>&1 || fail 'setup did not run again'
echo 'setup runs again on the existing database'
if CA_FILE=other-ca.crt "${compose[@]}" run --rm --no-deps setup > "$work/other-ca.log" 2>&1; then
  fail 'a certificate from another authority was accepted'
fi
grep -qi 'certificate' "$work/other-ca.log" || fail 'refused for another reason than the certificate'
echo "another certificate authority is refused: $(grep -i -m1 'certificate' "$work/other-ca.log")"
if DB_HOST=db-unnamed "${compose[@]}" run --rm --no-deps setup > "$work/name.log" 2>&1; then
  fail 'a host name the certificate does not cover was accepted'
fi
grep -qi "altnames\|host name\|hostname" "$work/name.log" || fail 'refused for another reason than the name'
echo "a host name the certificate does not cover is refused: $(grep -i -m1 "altnames\|host name\|hostname" "$work/name.log")"

step 'hourly job'
"${compose[@]}" --profile jobs run --rm --no-deps jobs || fail 'run-jobs failed'

printf '\nThe image runs as the ECS task does.\n'
