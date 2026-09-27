# Execution intents

Execution intents are the small, short-lived control plane used when Fitz can
infer what the user is about to do before the durable job exists. They are not
transcript messages, sessions, or jobs. A composer/tool declares an intent; the
host prepares the required route; the first real job adopts the reservation.

The lifecycle is deliberately engine-agnostic:

```text
declare → queued → preparing → ready
                             ↘ failed / cancelled / expired
                         job adopts → running work
```

`chat.generate` and `media.generate` currently use the system. Unknown intent
types are recorded as `not_required`, which leaves room for browser, indexing,
or other preparers without teaching the inference scheduler about UI commands.

## Control-plane API

- `POST /api/v1/intents` declares an idempotent client-generated intent.
- `GET /api/v1/intents` and `GET /api/v1/intents/:id` expose bounded status.
- `PATCH /api/v1/intents/:id` replaces its semantic payload and restarts prep.
- `DELETE /api/v1/intents/:id` cancels preparation and releases any hold.

Declarations are ephemeral and bounded. The host clamps reservation lifetime to
5 seconds–5 minutes (45 seconds by default). The lifecycle manager owns the
actual reservation token and automatically resumes ordinary eviction after the
token is adopted, released, or expires.

## Integration rules

- The desktop sends semantic changes from the composer, not model/engine
  commands. It waits only for declaration admission before submitting a real
  chat or media request.
- Agent and media routes adopt the intent before durable admission. If model
  preparation is still loading, adoption waits for that same preparation so a
  reservation cannot become orphaned.
- The scheduler remains the sole owner of local resource ordering. Preparation
  is a normal GPU-lane warm job, so it cannot race a chat or media switch.
- Queue ordering is intent-aware: `committed` reservations are selected ahead
  of speculative/background warmups while ordinary foreground/background work
  keeps the existing fair FIFO behavior.
- Remote routes resolve to `not_required`; no local reservation is invented for
  a cloud provider.
- The legacy `/api/v1/inference/warm` endpoint is a compatibility shim that
  declares a system chat intent. New callers should use the intent API.

The reservation id is an internal capability. It is forwarded only through the
trusted host-to-agent boundary and is never exposed by the intent HTTP API.

The shared rule definition lives in `@fitz/protocol` as
`ExecutionResidencyPolicy`. Host configuration resolves it once and passes the
result to both the intent manager and lifecycle manager; the desktop consumes
the same defaults for composer declarations. This is the extension point for
new residency rules, rather than adding another timeout to a caller. Terminal
media behavior is resolved by `mediaGenerationResidencyAction`, so the
scheduler only executes the policy decision.

## Residency rules

Intent preparation and model residency are separate decisions, but they share
one lifecycle owner:

1. Host startup pins the local `Default` recipe and enqueues a system
   `chat.generate` warm intent. The default chat runtime is therefore loaded as
   soon as the GPU lane is available and remains the pinned fallback.
2. When the composer commits a media command (for example, the `/image` bubble
   appears), the desktop declares a `media.generate` intent immediately. Its
   reservation keeps the resolved media recipe loaded while the prompt form is
   being completed.
3. After a local media generation emits a successful `completed` event, the
   lifecycle manager retains that media runtime for five minutes by default.
   Failed or cancelled generations do not receive this hold; they follow the
   normal eviction path (and restore the pinned Default when one exists). When
   the media hold expires, the host schedules the pinned Default again unless
   another committed intent still owns a live reservation. The
   value is configurable through the central `residencyPolicy.lifecycle`
   options and is bounded to ten minutes.

4. Resource pressure is policy-driven. Critical free-VRAM telemetry cancels
   queued background warmups (never active work or committed reservations) and
   reduces successful media residency to zero; elevated pressure applies the
   configured residency multiplier. Missing telemetry is treated as normal.

The timer is owned by the lifecycle manager, so adapters and schedulers do not
need engine-specific keep-alive code. A later job can still switch recipes
immediately; the residency is only an idle hold.
