# Local Service RPC transport baseline

Measured 2026-12-10 against clean source `138e19d104e49ae0b3fb6648e60c3e83cd7b73d1`. This is
one synthetic deployment on one host. It is not an RC3 release measurement or a performance gate.

## Reproduce and inspect

Use the setup in [the benchmark guide](README.md) and run from the measured revision. No CLI
overrides were used. This run used the binaries of PostgreSQL 17.2 via `PG_BIN`. For a new run,
substitute its printed output directory in the summary command.

```bash
# Run from: ketjs/
node bench/service-rpc/run.mjs
node bench/service-rpc/summary.mjs .artifacts/benchmarks/service-rpc-U3o1rs/report.json
```

Download the [original baseline archive](https://raw.githubusercontent.com/faifoapp/ketjs/7f323df59ce96076a9caa26ce9c5a8ec8088e511/service-rpc-baseline-138e19d1.tar.gz)
from the pinned data commit. It does not require a GitHub login and is kept off the benchmark code
branch. Verify its SHA-256 before unpacking and reading the report.

```bash
# Run from: ketjs/
scratch=$(mktemp -d)
archive="$scratch/service-rpc-baseline-138e19d1.tar.gz"
digest=24715a8853daeef2322d7121f8dd75c550ce2b8c0350aef83c3439a1c664cd00
url=https://raw.githubusercontent.com/faifoapp/ketjs/7f323df59ce96076a9caa26ce9c5a8ec8088e511/service-rpc-baseline-138e19d1.tar.gz
curl -fsSL -o "$archive" "$url" &&
  printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 -c &&
  tar -xzf "$archive" -C "$scratch" &&
  node bench/service-rpc/summary.mjs "$scratch/service-rpc-U3o1rs/report.json"
```

The archive contains `report.json` (SHA-256
`821c3aed796541e83fd3cabd2ecc98f77e16e4d4d53074c5976b9085becac8d6`), the original `summary.md` with
all 36 groups, and 108 per-trial sample files. Every sample hash, recomputed trial summary, trial
order and terminal command/receipt count in the downloaded bundle was verified. At the measured
revision the summary reproduces the archived Markdown. The corrected formatter preserves all 36
SLO classifications and rounds one displayed loss range endpoint from 37.8% to 37.9%.

- Apple M1 Pro, 10 logical CPUs, 32 GiB RAM, Darwin arm64 kernel 25.2.0. Node v26.15.0 and Undici
  8.14.1. The two Node processes and PostgreSQL clustered on the same host and ran one trial at a
  time. Host load was not idle (one-minute load average 7.1 at start and 23.6 at finish), so outside
  contention is a plausible contributor to variance. Process CPU and local resource counters do
  not eliminate this confounder.
- KetJS workspace version `1.0.0-rc.3` is a manifest label. HTTP/JSON adapter source was last
  changed in `21c92469d8b02cb88ce4db424817ea798433904e`, and the Connect/gRPC adapter in
  `8da1456117613b3a80ed380a136e21b9b82dc31f`. Connect client and node transport 2.3.2, Protobuf-ES
  2.17.0, grpc-js 1.14.7, proto-loader 0.8.1 and PostgreSQL driver 3.4.9 came from the lockfile.
- Three 3-second repeats per cell, at 200, 1,500 and 12,000 offered calls/s. Each protocol occupied
  every order position once per workload and rate. Max 64 in-flight on the caller, eight PostgreSQL
  pool connections and one HTTP/2 session per Connect/gRPC trial. HTTP/1.1 opened 64–82 total
  sockets per trial, including priming and reconnects. No TLS or network hops beyond loopback.
  PostgreSQL used `fsync=on` and `synchronous_commit=on`. Receiver processes, trial databases and
  the owned cluster were cleaned up.

## Results and scope

At 1,500 offered/s the table shows end-to-end p99 in milliseconds, as median [min–max] across the
three repeats. **Met** means p99 ≤ 25 ms and at least 99% validated completions inside the offer
window in every repeat. These are illustrative thresholds, not production or release requirements.

| Workload | KetJS HTTP/JSON | Connect unary JSON | Native gRPC Protobuf |
| --- | --- | --- | --- |
| Echo, 32 B | 3.9 [2.7–7.0], **met** | 6.6 [3.4–8.8], **met** | 5.0 [4.1–7.1], **met** |
| Echo, 2 KiB | 6.9 [3.5–7.3], **met** | 26.1 [7.3–29.1], latency miss | 31.2 [8.5–64.3], loss miss |
| PostgreSQL read | 20.7 [4.3–234.9], loss miss | 9.3 [4.2–24.8], **met** | 16.5 [5.3–17.8], **met** |
| PostgreSQL command | 53.3 [14.6–86.7], loss miss | 69.7 [55.7–228.3], loss miss | 65.7 [8.3–127.5], loss miss |

At 200 offered/s, all repeats delivered at least 199.3 good calls/s, but had at most 600 validated
samples. All p99s at that load are flagged weak. At 12,000 offered/s every cell missed the loss
threshold. Good calls/s at that load, rounded to whole calls, show how wide the saturation ranges
were. Calls not sent because the driver reached its concurrency cap or missed the window were not
counted as RPC errors.

| Workload | KetJS HTTP/JSON | Connect unary JSON | Native gRPC Protobuf |
| --- | ---: | ---: | ---: |
| Echo, 32 B | 10,059 [5,106–11,102] | 6,583 [5,459–8,595] | 6,925 [5,822–7,458] |
| Echo, 2 KiB | 6,135 [3,894–10,255] | 5,782 [4,594–6,472] | 3,128 [2,594–5,602] |
| PostgreSQL read | 6,949 [6,560–7,638] | 5,675 [4,901–5,920] | 4,066 [3,286–4,455] |
| PostgreSQL command | 2,808 [1,579–3,152] | 2,053 [1,260–3,026] | 1,694 [1,137–2,677] |

Across all 108 trials, 1,479,600 arrivals were scheduled, 736,039 completed and matched the expected
value (2,128 outside the offer window), and 743,561 were never submitted. No submitted RPC failed
or timed out in this run. All submitted command calls reconciled to exactly one row and completed
receipt after shutdown, excluding the separately counted warm-up and priming writes.

At 12,000/s the echo caller event-loop utilization ranged from 41% to nearly 100%, so the driver and
shared host can limit a cell. The PostgreSQL receiver loop was 97–100% utilized, versus 34–91% for
the caller across the two database workloads. Receiver RSS peaks across high-rate cells were
200–303 MiB. PostgreSQL consumed approximately 0.31–0.51 CPU cores for reads and 0.42–0.87 for
commands. Read handler elapsed means were 4.73–15.98 ms, including driver/pool waiting. The write
handler counter excludes the transaction and receipt bookends. Those counters do not identify a
database-only ceiling or rule out I/O and queueing. The report retains receiver and caller CPU, RSS,
percentiles, absolute counts, and measured per-trial sample sizes.

The decision depends on payload and target. All three paths were viable for the small echo at
1,500/s in this run, Connect and gRPC met the read SLO in all repeats, and none met the command SLO.
At an offered 12,000/s the full deployment saturated, not necessarily any server alone. Before
choosing for a real topology, lengthen the low-rate trials, add rates around the first failing SLO,
and repeat on an idle or separately provisioned host with the intended TLS and connection policy.
