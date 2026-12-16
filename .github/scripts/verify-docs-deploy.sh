#!/usr/bin/env bash
set -euo pipefail

# Accepting a deploy hook does not prove that the build reached production. Wait until the live
# home page offers the released version in its install command.
version=$(tr -d '[:space:]' < "${VERSION_FILE:-VERSION}")
site=${DOCS_SITE:-https://ketjs.dev/}
attempts=${DOCS_VERIFY_ATTEMPTS:-40}
delay=${DOCS_VERIFY_DELAY:-15}

for ((attempt = 1; attempt <= attempts; attempt++)); do
  if page=$(curl --fail --silent --proto '=https' --connect-timeout 10 --max-time 30 "$site") &&
    [[ $page == *"@faifoapp/ketjs@$version new"* ]]; then
    echo "ketjs.dev serves $version."
    exit 0
  fi
  ((attempt == attempts)) || sleep "$delay"
done

echo "::error::ketjs.dev does not serve $version. Check the latest Cloudflare Workers build, then run the Deploy documentation workflow."
exit 1
