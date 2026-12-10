#!/usr/bin/env bash
set -euo pipefail

script="$(dirname "${BASH_SOURCE[0]}")/trigger-docs-deploy.sh"
build_id='00000000-0000-4000-8000-000000000001'
stub_hook='https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/test-only'

curl() {
  printf '%s\n' "$STUB_RESPONSE"
  return "$STUB_EXIT"
}
export -f curl

check() {
  local name=$1 expected=$2 response=$3 output actual=0
  output=$(STUB_RESPONSE="$response" STUB_EXIT="${4:-0}" DOCS_DEPLOY_HOOK="${5-$stub_hook}" bash "$script") || actual=$?
  if [[ $actual != "$expected" || $output == *"$stub_hook"* || $output == *'do-not-print-response'* ]]; then
    printf 'FAIL: %s (exit %s, expected %s)\n' "$name" "$actual" "$expected" >&2
    return 1
  fi
  if [[ $expected == 0 && $output != *"accepted build $build_id."* ]]; then
    printf 'FAIL: %s (missing build ID)\n' "$name" >&2
    return 1
  fi
}

check 'queued response without branch' 0 "{\"success\":true,\"result\":{\"build_uuid\":\"$build_id\",\"status\":\"queued\"}}"
check 'response with master' 0 "{\"success\":true,\"result\":{\"build_uuid\":\"$build_id\",\"branch\":\"master\"}}"
check 'mismatched branch' 1 "{\"success\":true,\"result\":{\"build_uuid\":\"$build_id\",\"branch\":\"develop\"}}"
check 'failure response' 1 "{\"success\":false,\"result\":{\"build_uuid\":\"$build_id\"}}"
check 'missing build ID' 1 '{"success":true,"result":{"branch":"master"}}'
check 'invalid build ID' 1 '{"success":true,"result":{"build_uuid":"do-not-print-response"}}'
check 'malformed JSON' 1 'do-not-print-response'
check 'HTTP error' 1 'do-not-print-response' 22
check 'missing hook' 1 '{}' 0 ''
printf 'Documentation deploy hook: 9 checks passed.\n'
