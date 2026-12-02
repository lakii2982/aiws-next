#!/usr/bin/env bash
# Print the commit actually distributed to existing DSH users for this upgrade path.
set -euo pipefail
tag=${1:?expected a candidate version tag}
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
gh api --paginate --slurp "repos/${GITHUB_REPOSITORY:?}/releases?per_page=100" > "$scratch/releases.json"
git show refs/remotes/origin/market:index.json > "$scratch/market.json"
metadata=$(node scripts/release-preflight.mjs --tag "$tag" --releases "$scratch/releases.json" --market "$scratch/market.json")
baseline_tag=$(jq -er .tag <<< "$metadata")
commit=$(jq -er .commit <<< "$metadata")
test "$commit" = "$(git rev-parse "refs/tags/$baseline_tag^{commit}")"
printf '%s\n' "$commit"
