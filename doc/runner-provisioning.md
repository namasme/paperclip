# Gate runner provisioning

`pc-pipe` (`~/pc-pipeline/tools/pc-pipe/`) *verifies* the remote gate
runner's toolchain before every run (`[gates.runner]` in `pc-pipe.toml`).
This is the reproducible recipe for a human to *create* one from a fresh
host — the phase-D manual setup on `workspace-nachomas-omnigent`, written
down so the next runner doesn't require rediscovering it.

## Host

Ubuntu 24.04 aarch64 assumed (the current runner: 16 vCPU). Reachable over
SSH with agent-forwarding available (see the signing gotcha below); no
inbound access needed beyond SSH.

## Toolchain

- **Node ≥24** — installed under `~/opt/node24` (not the system PATH).
  `pc-pipe.toml`'s `path_prefix = ["~/opt/node24/bin"]` puts it on PATH
  only for gate runs; a bare interactive shell on the runner does not see
  it. Record the exact installed version (`~/opt/node24/bin/node -v`) when
  provisioning a new host — the repo pins `>=24.11.0` in `package.json`
  and `24` in `.nvmrc`.
- **corepack pnpm 9.15.4** — `corepack enable && corepack prepare
  pnpm@9.15.4 --activate`, resolved from the same `~/opt/node24` install.
  Must match `package.json`'s `packageManager` field exactly; a drift here
  is a silent lockfile-format mismatch, not a loud error.
- **rustup + cargo** — the `build` lane runs `pnpm build`, which compiles
  `packages/paperclip-runner`'s Rust binary. Pin the channel the repo's
  `rust-toolchain` file names (`1.97.1` as of phase E); `rustup` picks it
  up automatically via the toolchain file once cargo is on PATH.
- **rsync** — required by `pc-pipe`'s tree sync (`remote_gate.py`); most
  distros ship it, verify explicitly (`rsync --version`) since a missing
  binary fails deep inside a gate run rather than at provisioning time.

## Two runner-side git gotchas

1. **Managed `commit.gpgSign=true` breaks tests that commit/push.** The
   runner's Datadog-managed git config sets `commit.gpgSign=true` with an
   SSH key; test shells have no agent socket, so any test that commits
   fails with a signing error. `pc-pipe` neutralizes this per-lane via
   `GIT_CONFIG_GLOBAL=/dev/null` / `GIT_CONFIG_SYSTEM=/dev/null` (the
   **file-replacement** form, not `GIT_CONFIG_COUNT`/`KEY`/`VALUE` — the
   command-line-equivalent form wins over repo-local config unconditionally
   and silently breaks tests that set their own repo-local
   `core.hooksPath`; the file-replacement form only removes the
   global/system layer, so repo-local config still wins by normal
   precedence). Automated by `pc-pipe.toml`'s per-lane `env` blocks;
   documented here for anyone running the suite by hand on the runner —
   without it, expect the same signing failures the gate exists to avoid.
2. **Signing failures in scripts → check agent socket forwarding.** If a
   script (not a test — those are covered by gotcha 1) needs to sign a
   commit or push on the runner, the failure mode is a hang or an opaque
   "no such identity" error; check `ssh -A` / `SSH_AUTH_SOCK` before
   assuming a config problem.

## Gate trees live outside every home directory

`[gates.runner] remote_root` is `/var/tmp/pc-gate`, **not** `~/paperclip` or
any other path under a home directory. Reason: the server's
`assertManagedAiProjectAuth` walks up from `process.cwd()` to `/`, reading
`.claude/settings.json` at every level. Under `/home/<user>` that walk
always finds the runner's *own* `~/.claude/settings.json`
(`apiKeyHelper`) and flags every `ai-connections` test as an auth conflict,
regardless of the tree under test — repointing `HOME` does not fix it (the
walk is directory ancestry, never `os.homedir()`). `/var/tmp` (not `/tmp`:
survives reboots; not `/dev/shm`: size-capped tmpfs) is world-writable and
outside every home, so the walk reaches `/` clean. The pnpm store
(`~/.local/share/pnpm`) stays under the runner's home on purpose — it was
never in the auth-conflict walk's path; only the gate *trees* need
relocating on a fresh host.

## Pre-gate hygiene (before the first run on a fresh host, and after any run that was killed hard)

- **`/tmp` and `/dev/shm` headroom.** `pc-pipe` runs a fast free-space
  precheck before any lane starts and refuses fail-closed if either is
  low, but on a brand-new host verify by hand once: `/dev/shm` defaults to
  a small tmpfs and fills with leaked `PostgreSQL.*` segments from
  SIGKILLed embedded-Postgres test runs; `/tmp` fills with stale `pcvt-*`
  dirs from killed pnpm/vitest processes. Both used to surface ~45 minutes
  into a run as an opaque failure before the precheck existed.
- **Stray listeners on test-reserved ports.** At least one suite hardcodes
  a port (`3199` observed) that a long-lived, unrelated experiment can
  squat on for days without anyone noticing — `lsof -i :3199` (or the
  port the failing test names) before assuming a code regression.
- **Orphaned paperclip processes.** A killed gate run can leave `node`/
  `@embedded-postgres` children running under the runner user; `ps aux |
  grep -E 'paperclip|embedded-postgres'` and reap anything with no live
  parent gate run before starting a new one — these are exactly the
  processes that also drive the `/dev/shm`/`/tmp` exhaustion above.

## What this runbook does not cover

Repo-side gate lane config (which suites run, sharding, quarantines) lives
in `tools/pc-pipe/pc-pipe.toml` in `~/pc-pipeline`, not here — this file is
host provisioning only. See `~/pc-pipeline/docs/OUTSTANDING.md` and
`~/pc-pipeline/docs/spec.md` for the pipeline side.
