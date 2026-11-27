#!/usr/bin/env bash
# Fails when tracked files, or the commits this branch adds, carry what stays
# out of a public repository (D234): agent session and thread links,
# attribution trailers in commit messages, a commit author address at a
# machine's own host name, an email address that is neither made up nor on
# scripts/privacy-emails.txt, or a word from the maintainers' private list.
#
#   bash scripts/privacy-check.sh
#
# PRIVACY_BASE names the commit the branch starts from (default: origin/main
# when it exists); without one, only the files are checked.
# The maintainers' private words (real names and addresses), matched as whole
# words without regard to case, come from PRIVACY_WORDS (separated by commas or
# new lines: a cloud environment's variable or a GitHub Actions secret) and from
# the file EMBASSY_PRIVATE_WORDS names, one per line (default: .privacy-words,
# which only the private repository has, D253). Without either, that part is
# skipped. The checkout's own .privacy-words is not searched; the export refuses
# a public tree that has it (scripts/export-public.ts).
set -euo pipefail
cd "$(dirname "$0")/.."

failed=0
fail() {
  printf 'privacy: %s\n' "$1" >&2
  failed=1
}

links='claude\.ai/(code|project|artifact|chat)/|\b(cmsg|chan)_0[0-9A-Za-z]{20,}|\bsession_0[0-9A-Za-z]{20,}'
trailers='^(claude-session|co-authored-by):'
self=':!scripts/privacy-check.sh'
email='[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
made_up='@([a-z0-9-]+\.)*(example\.(com|org|net)|test|invalid|localhost|example)$'
# Prints the addresses on standard input that are neither made up nor allowed.
unknown_emails() {
  grep -o -E "$email" | tr 'A-Z' 'a-z' | sort -u | grep -v -E "$made_up" |
    grep -v -x -F -f <(grep -v '^#' scripts/privacy-emails.txt) || true
}

if hits="$(git grep -I -n -i -E "$links" -- . "$self")"; then
  fail "agent session or thread links in files:"$'\n'"$hits"
fi

if hits="$(git grep -I -h -o -E "$email" -- . "$self" ':!scripts/privacy-emails.txt' | unknown_emails)" && [ -n "$hits" ]; then
  fail "email addresses that are not made up (use @example.com, or add a service's address to scripts/privacy-emails.txt):"$'\n'"$hits"
fi

base="${PRIVACY_BASE:-}"
if [ -z "$base" ] && git rev-parse --verify --quiet origin/main >/dev/null; then
  base="$(git merge-base HEAD origin/main)"
fi
if [ -n "$base" ]; then
  range="$base..HEAD"
  if hits="$(git log --format='%h %B' "$range" | grep -i -E "$trailers|$links")"; then
    fail "attribution trailers or session links in commit messages ($range):"$'\n'"$hits"
  fi
  if hits="$(git log --format='%B' "$range" | unknown_emails)" && [ -n "$hits" ]; then
    fail "email addresses that are not made up in commit messages ($range):"$'\n'"$hits"
  fi
  if hits="$(git log --format='%h %an <%ae>' "$range" | grep -i -E '\.(local|lan|home|localdomain)>|\(none\)>')"; then
    fail "commit authors at a machine's host name; set git config user.email ($range):"$'\n'"$hits"
  fi
else
  echo 'privacy: no base commit; commit messages and authors not checked'
fi

words="${EMBASSY_PRIVATE_WORDS:-.privacy-words}"
pattern="$(
  {
    printf '%s\n' "${PRIVACY_WORDS:-}" | tr ',' '\n'
    if [ -f "$words" ]; then cat "$words"; fi
  } | sed -E 's/^[[:space:]]+|[[:space:]]+$//g' | grep -v -E '^(#|$)' | paste -sd '|' - || true
)"
if [ -n "$pattern" ]; then
  list=':!.privacy-words'
  if git grep -I -q -i -w -E "$pattern" -- . "$self" "$list"; then
    fail "a private word in files: $(git grep -I -l -i -w -E "$pattern" -- . "$self" "$list" | tr '\n' ' ')"
  fi
  if [ -n "$base" ] && git log --format='%B%n%an <%ae>' "$base..HEAD" | grep -q -i -w -E "$pattern"; then
    fail "a private word in commit messages or authors ($base..HEAD)"
  fi
else
  echo 'privacy: no private words (PRIVACY_WORDS or .privacy-words); skipped'
fi

if [ "$failed" -ne 0 ]; then exit 1; fi
echo 'privacy: clean'
