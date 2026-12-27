#!/usr/bin/env bash
#
# Run a Mac release again for as long as it fails for want of a Mac
# (workflows/retry-release.yml). With --check, only say whether it would.
#
#   bash .github/retry-release.sh <run id> [--check]
set -euo pipefail

run=$1
repo=${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}
api="repos/$repo"
TRIES=12          # with the queue's 15 minutes each, most of five hours
PAUSE=300

# Every job that failed was one no machine ever took, and GitHub says so.
no_mac_free() {
  local failed id
  failed=$(gh api "$api/actions/runs/$run/jobs?filter=latest&per_page=100" \
    --jq '.jobs[] | select(.conclusion == "failure" or .conclusion == "cancelled" or .conclusion == "timed_out") | "\(.id) \(.steps | length)"')
  [ -n "$failed" ] || return 1
  while read -r id steps; do
    [ "$steps" = 0 ] || return 1
    gh api "$api/check-runs/$id/annotations" --jq '.[].message' | grep -q 'not acquired by Runner' || return 1
  done <<<"$failed"
}

# A newer release already holds this commit.
overtaken() {
  local sha newest
  sha=$(gh api "$api/actions/runs/$run" --jq .head_sha)
  newest=$(gh release list --repo "$repo" --limit 1 --json tagName --jq '.[0].tagName // ""')
  [ -n "$newest" ] || return 1
  case $(gh api "$api/compare/$sha...$newest" --jq .status) in ahead | identical) return 0 ;; *) return 1 ;; esac
}

for try in $(seq 1 $TRIES); do
  if [ "$(gh api "$api/actions/runs/$run" --jq .conclusion)" = success ]; then echo 'Released.'; exit 0; fi
  if ! no_mac_free; then echo 'It failed for another reason: not running it again.'; exit 0; fi
  if overtaken; then echo 'A newer release already has this commit.'; exit 0; fi
  if [ "${2:-}" = --check ]; then echo 'No Mac was free: it would be run again.'; exit 0; fi
  echo "No Mac was free. Try $try of $TRIES, in $((PAUSE / 60)) minutes."
  sleep $PAUSE
  gh run rerun "$run" --repo "$repo" --failed
  sleep 30
  gh run watch "$run" --repo "$repo" --interval 60 >/dev/null || true
done
echo "::error::No Mac was free in $TRIES tries. Run the release again from the Actions tab."
exit 1
