#!/usr/bin/env bash
set -euo pipefail

# Use a private test database directory and a short Unix socket path.
MYSQL_BASE="${MYSQL_BASE:-/usr/local/mysql}"
SCRATCH=$(mktemp -d /tmp/ketjs-mysql.XXXXXX)
MYSQL_PID=
cleanup() {
  if test -n "$MYSQL_PID"; then
    "$MYSQL_BASE/bin/mysqladmin" --no-defaults --socket="$SCRATCH/mysql.sock" -uroot shutdown >/dev/null 2>&1 ||
      kill "$MYSQL_PID" 2>/dev/null || true
    wait "$MYSQL_PID" 2>/dev/null || true
  fi
  rm -r -- "$SCRATCH"
}
trap cleanup EXIT

# Issue a disposable TLS certificate whose DNS identity is verified by mysql2.
openssl req -newkey rsa:2048 -nodes -x509 -days 1 -subj /CN=KetJS-Test-CA \
  -keyout "$SCRATCH/ca.key" -out "$SCRATCH/ca.pem" >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj /CN=localhost \
  -keyout "$SCRATCH/mysql.key" -out "$SCRATCH/mysql.csr" >/dev/null 2>&1
printf '%s\n' 'subjectAltName=DNS:localhost' 'extendedKeyUsage=serverAuth' > "$SCRATCH/cert.ext"
openssl x509 -req -in "$SCRATCH/mysql.csr" -CA "$SCRATCH/ca.pem" -CAkey "$SCRATCH/ca.key" \
  -CAcreateserial -days 1 -extfile "$SCRATCH/cert.ext" -out "$SCRATCH/mysql.pem"

# Start an isolated MySQL instance and set up the two separate test databases.
MYSQL_PORT=$(node -e 'require("node:net").createServer().listen(0, "127.0.0.1", function () { console.log(this.address().port); this.close() })')
"$MYSQL_BASE/bin/mysqld" --no-defaults --initialize-insecure \
  --basedir="$MYSQL_BASE" --datadir="$SCRATCH/data" --log-error="$SCRATCH/initialize.log"
"$MYSQL_BASE/bin/mysqld" --no-defaults --basedir="$MYSQL_BASE" --datadir="$SCRATCH/data" \
  --socket="$SCRATCH/mysql.sock" --port="$MYSQL_PORT" --bind-address=127.0.0.1 \
  --ssl-ca="$SCRATCH/ca.pem" --ssl-cert="$SCRATCH/mysql.pem" --ssl-key="$SCRATCH/mysql.key" \
  --mysqlx=OFF --skip-log-bin --log-error="$SCRATCH/server.log" &
MYSQL_PID=$!
for ATTEMPT in {1..30}; do
  if "$MYSQL_BASE/bin/mysqladmin" --no-defaults --socket="$SCRATCH/mysql.sock" -uroot ping >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$MYSQL_PID" 2>/dev/null; then
    tail -30 "$SCRATCH/server.log"
    exit 1
  fi
  sleep 1
done
"$MYSQL_BASE/bin/mysql" --no-defaults --socket="$SCRATCH/mysql.sock" -uroot <<'SQL'
SELECT VERSION();
CREATE DATABASE ket_adapter CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
CREATE DATABASE ket_deployment CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
CREATE DATABASE ket_jobs CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
CREATE USER 'ket_test'@'127.0.0.1' IDENTIFIED BY 'isolated-test-only' REQUIRE SSL;
CREATE USER 'ket_read'@'127.0.0.1' IDENTIFIED BY 'isolated-test-only' REQUIRE SSL;
GRANT ALL ON ket_adapter.* TO 'ket_test'@'127.0.0.1';
GRANT ALL ON ket_deployment.* TO 'ket_test'@'127.0.0.1';
GRANT ALL ON ket_jobs.* TO 'ket_test'@'127.0.0.1';
GRANT SELECT ON ket_deployment.* TO 'ket_read'@'127.0.0.1';
SQL

# Run only the native MySQL adapter, deployment and durable job tests.
export KET_TEST_MYSQL="mysql://ket_test:isolated-test-only@localhost:$MYSQL_PORT/ket_adapter"
export KET_TEST_MYSQL_DEPLOYMENT="mysql://ket_test:isolated-test-only@localhost:$MYSQL_PORT/ket_deployment"
export KET_TEST_MYSQL_DEPLOYMENT_READ_ONLY="mysql://ket_read:isolated-test-only@localhost:$MYSQL_PORT/ket_deployment"
export KET_TEST_MYSQL_JOBS="mysql://ket_test:isolated-test-only@localhost:$MYSQL_PORT/ket_jobs"
export KET_TEST_MYSQL_CA="$SCRATCH/ca.pem"
npm run test:one -- test/mysql-adapter.test.ts test/mysql-deployment.test.ts test/mysql-jobs.test.ts
