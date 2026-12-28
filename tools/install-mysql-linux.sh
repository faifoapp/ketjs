#!/usr/bin/env bash
set -euo pipefail

# Unpack a pinned official MySQL LTS server for tools/test-mysql-live.sh on Linux x86-64.
TARGET=${1:?Usage: tools/install-mysql-linux.sh DIRECTORY [8.4|9.7]}
SERIES=${2:-8.4}
case $SERIES in
8.4)
  RELEASE=mysql-8.4.10-linux-glibc2.28-x86_64-minimal
  SHA256=88ac9cc85bed076c4c8c6e816c3369a6febfbb5db13e6e174f1d8971161e0b77
  ;;
9.7)
  RELEASE=mysql-9.7.4-linux-glibc2.28-x86_64-minimal
  SHA256=1b022d85e2901e85d6f4df5482a03b036b5b2cf55ad786c9a788f805c6687665
  ;;
*)
  echo "Unsupported MySQL series: $SERIES" >&2
  exit 1
  ;;
esac

mkdir -p "$TARGET"
curl --fail --silent --show-error --location --retry 3 \
  --output "$TARGET/mysql.tar.xz" "https://cdn.mysql.com/archives/mysql-$SERIES/$RELEASE.tar.xz"
echo "$SHA256  $TARGET/mysql.tar.xz" | sha256sum --check --quiet
tar -xJf "$TARGET/mysql.tar.xz" -C "$TARGET" --strip-components=1
rm "$TARGET/mysql.tar.xz"
"$TARGET/bin/mysqld" --version
