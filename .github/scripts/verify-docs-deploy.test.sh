#!/usr/bin/env bash
set -euo pipefail

script="$(dirname "${BASH_SOURCE[0]}")/verify-docs-deploy.sh"
version_file=$(mktemp)
trap 'rm -f "$version_file"' EXIT
printf '1.1.0\n' > "$version_file"

curl() {
  printf '%s\n' "$STUB_PAGE"
  return "$STUB_EXIT"
}
export -f curl

check() {
  local name=$1 expected=$2 page=$3 actual=0
  STUB_PAGE="$page" STUB_EXIT="${4:-0}" VERSION_FILE="$version_file" DOCS_VERIFY_ATTEMPTS=2 DOCS_VERIFY_DELAY=0 \
    bash "$script" > /dev/null || actual=$?
  if [[ $actual != "$expected" ]]; then
    printf 'FAIL: %s (exit %s, expected %s)\n' "$name" "$actual" "$expected" >&2
    return 1
  fi
}

check 'released version' 0 '<code>npx -y @faifoapp/ketjs@1.1.0 new my_app</code>'
check 'previous version' 1 '<code>npx -y @faifoapp/ketjs@1.0.0-rc.6 new my_app</code>'
check 'candidate of the released version' 1 '<code>npx -y @faifoapp/ketjs@1.1.0-rc.3 new my_app</code>'
check 'HTTP error' 1 '<code>npx -y @faifoapp/ketjs@1.1.0 new my_app</code>' 22
printf 'Documentation deployment: 4 checks passed.\n'
