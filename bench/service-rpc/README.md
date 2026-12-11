# Service RPC transport benchmark

This private, opt-in deployment compares KetJS HTTP/JSON over HTTP/1.1, Connect unary JSON over
cleartext HTTP/2, and native gRPC Protobuf over cleartext HTTP/2. It uses the exported KetJS
`createServiceRpcClient`, the Connect Node client and independently decoded `@grpc/grpc-js` calls
against the same booted KetJS receiver. The HTTP/2 listener uses `createServiceRpcConnect` with
explicit mappings from [the benchmark proto](benchmark.proto). There is no in-process baseline.
Nothing here enables the Experiment for another deployment or changes a published API.

The [local baseline](BASELINE.md) records one full run and its limitations.

## Run

Use the repository Node version and lockfile plus a local PostgreSQL installation (`initdb`,
`pg_ctl`, `psql`, non-root user). Put the PostgreSQL binaries on `PATH` or set `PG_BIN`. Run on an
otherwise idle Linux or macOS host. The root build compiles the framework workspace because its
package exports target the compiled output. It does not run framework test suites.
Like the other standalone JavaScript deployments in `bench/`, this caller and receiver run from
source against the built package exports. They are outside the producer TypeScript projects.

```bash
# Run from: ketjs/
npm ci --ignore-scripts
npm run build
node bench/service-rpc/run.mjs
node --test bench/service-rpc/smoke.test.mjs bench/service-rpc/summary.test.mjs
```

Defaults are three repetitions per protocol and workload at 200, 1,500 and 12,000 offered calls/s,
3,000 ms per measurement, and 64 outstanding calls maximum. A quick bring-up uses one repetition
and small limits. It is not a performance baseline.

```bash
# Run from: ketjs/
node bench/service-rpc/run.mjs --rates 100 --duration 250 --repeats 1 --concurrency 8
```

`--rates`, `--duration` (milliseconds), `--repeats`, `--concurrency` and `--workloads` select the
matrix. Increase or insert offered rates if the high end does not show a plateau, errors or drops.
Choose a longer duration if a cell does not produce enough responses for p99. A complete matrix
rotates protocol order by repetition and cell. `--output` overrides `.artifacts/benchmarks/`.
The runner prints its timestamped run metadata directory and saves `report.json` and one
`*.json.gz` per trial. A raw array row is `[outcome, dispatchLatenessUs, callLatencyUs]` in offered
slot order. Unsent slots have null durations. Planned arrival is `index / rate` seconds into each
phase. The manifest includes raw file SHA-256 values, per-trial counts, parameters and process
versions. Store or share the ignored directory as one artifact. Nothing is uploaded automatically.

## What is held constant

| Workload | Unary operation | Request and response |
| --- | --- | --- |
| `echo-small` | Return the input without a datastore call in the handler | ID and 32 ASCII payload bytes, round-trip |
| `echo-representative` | Same echo handler | ID and 2,048 ASCII payload bytes, round-trip |
| `pg-read` | Look up one company-scoped model row by primary key | Fixed-width seeded ID in, ID and 2,048 bytes out |
| `pg-command` | Insert one company-scoped model row through an idempotent transaction | ID and 2,048 bytes in and out |

IDs, strings and order are deterministic and synthetic. Logical payload is held constant, not wire
bytes or framing. Each request carries the same benchmark identity, operation grant, tenant,
company, correlation ID and valid unsampled W3C trace context on each path. There is no log sink or
external tracing exporter. Production auth and tracing costs are out of scope. Real command
receipts are enabled. Each prime, warm-up and measured command has a distinct phase-prefixed ID and
idempotency key, and the runner does not retry. After receiver shutdown it audits stored rows and
receipts to distinguish acknowledgements from possible commits after a timeout. The separate smoke
test exercises replay on purpose.

One caller process starts a fresh receiver process per trial on the same host and runtime. No other
trial runs concurrently. Each case primes up to the concurrency cap and reuses warm connections.
It then schedules 200 warm-up calls over one second and drains them all, even if local timer jitter
extends that phase. Warm-up calls and overruns are outside measurement. The shared receiver cap is
128 and the client deadline is 1,000 ms. Connect uses one session manager; grpc-js uses one channel
with retries disabled. KetJS HTTP/JSON uses the runtime's default fetch pool, so HTTP/1.1 can open
multiple sockets for the same cap. Connection counts are reported, not forced to be equal across
HTTP versions. No TLS, proxy, WAN, compression, streaming or production data is involved.

The caller starts one owned PostgreSQL cluster on a private Unix socket with no TCP listener or
external connection URL. The receiver uses a pool of eight and starts each PostgreSQL trial with a
fresh database and 1,024 seeded rows for the granted company plus one ungranted row. Trial command
state includes equal counts of priming and warm-up writes. The PostgreSQL durability settings are
reported. The receiver and trial database close after each cell. The owned cluster and its scratch
directory are cleaned on normal exit, errors and catchable interrupts.

## Read the numbers

- `offered` is the complete schedule. `submitted` means a client call was launched. `client_cap`
  and `missed_window` are counted as load lost before the wire, not server failures. RPC failures,
  deadlines and response mismatches are accounted for separately. Successful responses are
  compared with the complete expected logical projection on every timed call.
- `successPerSecond` counts only validated completions inside the offered window. The raw samples
  also include calls that drained after it. End-to-end latency includes dispatch lateness, unlike
  `wireMs`, which starts at client invocation. There is no retry or histogram extrapolation.
  Nearest-rank p50/p95/p99 are calculated on successful calls. Loss must be read alongside them.
  Fewer than 1,000 successful samples flags weak p99 evidence, rather than selecting a best run.
- High dispatch lateness or caller event-loop utilization plus low receiver utilization can indicate
  a driver ceiling. High receiver utilization points toward the receiver. PostgreSQL CPU and timed
  handler operations help distinguish datastore work; the handler timer includes driver/pool time,
  but excludes command receipt and transaction work. PostgreSQL CPU is an approximate before/after
  process-tree delta, with exited processes flagged. Receiver RSS is sampled, not an allocation
  count. Receive-side CPU, caller CPU and database CPU share the same host and are not capacity
  estimates for separately provisioned machines.
- A single-host result only describes these clients, frameworks and settings. It cannot isolate
  encoding from HTTP version, pooling or framework overhead. A high load with capped submissions
  proves the end-to-end harness hit a limit, not that the receiver alone saturated.
