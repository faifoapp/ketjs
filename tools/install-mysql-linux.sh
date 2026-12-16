#!/usr/bin/env bash
set -euo pipefail

# Unpack a pinned official MySQL 8.4 server for tools/test-mysql-live.sh on Linux x86-64.
TARGET=${1:?Usage: tools/install-mysql-linux.sh DIRECTORY}
RELEASE=mysql-8.4.10-linux-glibc2.28-x86_64-minimal
SHA256=88ac9cc85bed076c4c8c6e816c3369a6febfbb5db13e6e174f1d8971161e0b77

mkdir -p "$TARGET"
curl --fail --silent --show-error --location --retry 3 \
  --output "$TARGET/mysql.tar.xz" "https://cdn.mysql.com/archives/mysql-8.4/$RELEASE.tar.xz"
echo "$SHA256  $TARGET/mysql.tar.xz" | sha256sum --check --quiet
tar -xJf "$TARGET/mysql.tar.xz" -C "$TARGET" --strip-components=1
rm "$TARGET/mysql.tar.xz"
"$TARGET/bin/mysqld" --version
