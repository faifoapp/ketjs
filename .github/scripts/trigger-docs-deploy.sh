#!/usr/bin/env bash
set -euo pipefail

hook=${DOCS_DEPLOY_HOOK:-}
hook=${hook%$'\n'}
hook=${hook%$'\r'}
if [[ ! $hook =~ ^https://api\.cloudflare\.com/client/v4/workers/builds/deploy_hooks/[A-Za-z0-9_-]+$ ]]; then
  echo '::error::Set KETJS_DOCS_DEPLOY_HOOK to a Cloudflare Workers Builds deploy hook for master.'
  exit 1
fi

# Neither the response body nor curl diagnostics should enter the Actions log.
if ! response=$(curl --fail --silent --proto '=https' --connect-timeout 10 --max-time 30 --request POST "$hook"); then
  echo '::error::Cloudflare Workers Builds did not accept the deploy hook request.'
  exit 1
fi

if ! jq -e '.success == true and .result.branch == "master"' >/dev/null 2>&1 <<< "$response"; then
  echo '::error::Cloudflare did not confirm a build for master. Check the deploy hook branch in Cloudflare.'
  exit 1
fi

echo 'Cloudflare Workers Builds accepted the master build.'
