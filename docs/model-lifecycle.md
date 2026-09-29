# Local model ownership

Fitz owns at most one local model, including during loading and eviction. Engines
are black boxes behind `EngineAdapter` / `MediaEngineAdapter`; neither scheduling
nor lifecycle policy branches on an engine or model name.

The ordinary switch is:

`READY(A) → DRAINING(A) → EVICTING(A) → UNLOADED → PREPARING(B) → LOADING(B) → READY(B)`

## Authority and admission

Execution intents describe desired work. The scheduler orders that work and the
lifecycle manager owns its resources. Local chat calls may run concurrently only
on the same recipe, within its declared concurrency. Media, warmups, reservations,
and model switches enter the local lane exclusively. A pending switch cannot be
starved by admitting more calls on the old model.

A foreground/committed request cancels conflicting background warmups. Cancellation
must finish the current process cleanup before the next job is admitted. Every
awaited startup boundary rechecks cancellation before launching or publishing
readiness. Reservations are published in the same transaction as readiness.
Background reservations cannot displace a committed reservation.

Media failure delivery does not await Default loading. Recovery is scheduled only
after admitted local work drains, consults current host intents, and runs at
background priority. Successful media keeps the residency selected by policy.

## Adapter contract

- `prepare` must not start model-bearing processes or allocate model VRAM.
- `start` returns ownership of the process even if cancellation arrives just
  after spawn. An exception before returning a handle must not leave a process.
- `waitUntilReady` must establish usable engine readiness, not launcher readiness.
- `stop({…})` returning `stopped: true` certifies that all owned model processes
  and workers terminated. A submitted signal, closed socket, unhealthy endpoint,
  or exited transport does not certify resource release.
- `recoverLocalResources`, when provided, reconciles persisted ownership from a
  previous host before any new local load. It must use identity records, never
  broad process-name matching.

A false, failed, or timed-out stop retains the old owner in `FAILED`. A replacement
cannot launch until that owner is verifiably released. Concurrent attempts join
the pending stop. A late release or eviction timer from an old instance cannot
alter the new instance's leases or evict its model.

The resource governor takes a fresh snapshot before launch. After an eviction or
host recovery it allows up to ten seconds for driver memory accounting to settle;
it does not reduce the next model's memory budget or the configured reserve.

## Shared process supervision

Managed adapters use the same OS process supervisor. WSL launches receive a
dedicated process group, a runtime lock, and a PID plus process-start-time receipt.
The receipt is written before the model command executes and is scoped to the
host data directory. Following a host restart, the singleton host reclaims only
its own recorded groups. A stopped WSL distribution needs no process cleanup.

Eviction signals the guest group, escalates from TERM to KILL when necessary, and
waits until all live group members exit and the runtime lock is released before
closing the Windows transport.
PID reuse, partial log chunks, transport exit, and WSL command failures do not
produce false eviction acknowledgements. Native Windows shutdown targets the
owned process tree. Externally managed local ComfyUI endpoints cannot certify
automatic eviction and therefore block a switch; use a managed recipe when Fitz
must own local model loading and unloading. Remote providers own no local slot.

## Verification

`lifecycle-ownership.test.ts`, `managed-process.test.ts`, resource tests, and media
tests cover failed and slow eviction, cancellation, conflicting intents, atomic
reservations, concurrent calls, recovery ordering, and stale callbacks.

For a real WSL test without loading any model or allocating GPU memory, build the
workspace and run `scripts/smoke-managed-process.mjs` with
`FITZ_PROCESS_SMOKE_DISTRO` set to an available distribution. It uses isolated
ownership records and dummy workers to check exclusive admission, bridge-loss
cleanup, and recovery after a simulated host crash.

For the actual configured development models, stop the app and run
`scripts/live-lifecycle-switch-smoke.mjs` with `FITZ_ALLOW_LIVE_SWITCH=1`. It loads
text, generates and edits a small image on the same image-engine instance, then
switches back to text and verifies exactly three loads. It evicts every test model
in its cleanup path. `FITZ_DATA_ROOT` can select a different host data directory.
