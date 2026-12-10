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

# The hook is configured for master in Cloudflare. Current responses return an ID without a branch.
if ! build_id=$(jq -er '
  select(.success == true)
  | .result
  | objects
  | select(if has("branch") then .branch == "master" else true end)
  | .build_uuid
  | strings
  | select(test("^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$"))
' 2>/dev/null <<< "$response"); then
  echo '::error::Cloudflare did not confirm a build for the documentation deploy hook.'
  exit 1
fi

echo "Cloudflare Workers Builds accepted build $build_id. Check Cloudflare for the deployment result."
