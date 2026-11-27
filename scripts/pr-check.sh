#!/usr/bin/env bash
# Runs scripts/check.sh on a pull request's head commit, on this machine, and
# posts the result to the PR as the commit status `embassy/check`. Use it
# instead of CI while the repository has no GitHub Actions. Needs `gh` signed
# in with write access to the repository.
#
#   bash scripts/pr-check.sh <pr-number>                   the checks every change needs
#   bash scripts/pr-check.sh <pr-number> --live[=targets]  then the live run, with secrets
#                                                          from 1Password
#
# --live reads the op:// references from the file EMBASSY_LIVE_ENV names, by
# default .env.live.1password in this checkout (kept out of git; see
# docs/live-testing.md and .env.live.example).
#
# The PR's code runs on this machine. Only check PRs from this repository's own
# branches; forks are refused. Without --live, no secret from the environment
# reaches the check.
set -euo pipefail
invoked_from="$(pwd)"
cd "$(dirname "$0")/.."

context='embassy/check'
pr=''
live=''
for arg in "$@"; do
  case "$arg" in
    --live) live='--live' ;;
    --live=*) live="$arg" ;;
    [0-9]*) pr="$arg" ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
if [ -z "$pr" ]; then
  echo "usage: bash scripts/pr-check.sh <pr-number> [--live[=targets]]" >&2
  exit 2
fi

envfile=''
if [ -n "$live" ]; then
  # The check runs in a fresh worktree, where an ignored file does not exist,
  # so name the file by its absolute path from this checkout.
  envfile="${EMBASSY_LIVE_ENV:-$(pwd)/.env.live.1password}"
  case "$envfile" in /*) ;; *) envfile="$invoked_from/$envfile" ;; esac
  if [ ! -f "$envfile" ]; then
    echo "No live env file at $envfile. Create it from .env.live.example or set EMBASSY_LIVE_ENV (docs/live-testing.md)." >&2
    exit 2
  fi
fi

repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
info="$(gh pr view "$pr" --json headRefOid,isCrossRepository,state --jq '[.headRefOid, .isCrossRepository, .state] | @tsv')"
sha="$(printf '%s' "$info" | cut -f1)"
fork="$(printf '%s' "$info" | cut -f2)"
state="$(printf '%s' "$info" | cut -f3)"
if [ "$fork" = 'true' ]; then
  echo "PR #$pr comes from a fork; check it by hand after reading it." >&2
  exit 1
fi
if [ "$state" != 'OPEN' ]; then
  echo "PR #$pr is $state." >&2
  exit 1
fi

status() {
  gh api --silent -X POST "repos/$repo/statuses/$sha" \
    -f state="$1" -f context="$context" -f description="$2" >/dev/null
}

work="$(mktemp -d "${TMPDIR:-/tmp}/embassy-pr-$pr.XXXXXX")"
log="$work.log"
cleanup() {
  git worktree remove --force "$work" >/dev/null 2>&1 || rm -rf "$work"
  git worktree prune
}
trap cleanup EXIT

git fetch --quiet origin "pull/$pr/head"
if [ "$(git rev-parse FETCH_HEAD)" != "$sha" ]; then
  echo "PR #$pr moved while starting; run again." >&2
  exit 1
fi
git worktree add --quiet --detach "$work" "$sha"
# The privacy check compares the PR with main and reads the private word list
# from this checkout (D234, D253).
git fetch --quiet origin main
export PRIVACY_BASE="$(git merge-base "$sha" origin/main)"
words="${EMBASSY_PRIVATE_WORDS:-$(pwd)/.privacy-words}"
case "$words" in /*) ;; *) words="$invoked_from/$words" ;; esac
export EMBASSY_PRIVATE_WORDS="$words"

what="check.sh${live:+ $live}"
status pending "Running $what locally"
echo "Checking PR #$pr at ${sha:0:7} in $work (log: $log)"

started="$(date +%s)"
set +e
if [ -n "$live" ]; then
  (cd "$work" && op run --env-file "$envfile" -- bash scripts/check.sh "$live") 2>&1 | tee "$log"
else
  (cd "$work" && env -u OP_SERVICE_ACCOUNT_TOKEN bash scripts/check.sh) 2>&1 | tee "$log"
fi
code="${PIPESTATUS[0]}"
set -e
minutes=$((($(date +%s) - started + 59) / 60))

if [ "$code" -eq 0 ]; then
  status success "$what passed locally in ${minutes}m"
  echo "Posted success to PR #$pr."
else
  # The last step check.sh started names what failed.
  failed="$(grep '^== ' "$log" | tail -n 1 | sed 's/^== //')"
  status failure "$what failed locally at ${failed:-start}"
  echo "Posted failure to PR #$pr; full output in $log." >&2
fi
exit "$code"
