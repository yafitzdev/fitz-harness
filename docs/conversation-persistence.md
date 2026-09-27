# Conversation persistence

## Ownership

- SQLite owns sent messages, agent events, lifecycle state, plans, approvals,
  media jobs, and the timeline. The desktop renders these records.
- `appendAgentEvent` projects lifecycle state and partial output in the same
  transaction as the event and checkpoint. Do not add a second transcript
  writer to the host coordinator.
- Streaming text keeps one entry ID until a tool, steering, or completion
  boundary. Resume uses the committed event cursor and continues that entry.
- Media jobs, approvals and plans have stable transcript references. Their
  authoritative records are hydrated by the session query service. They share
  transcript pagination; do not restore them via a separate latest-N list.
- Media transitions commit specialized state, common job state and events
  together. Startup steps belong to the media job, never to a desktop health
  snapshot.
- Generated files derive from successful tool results across the entire
  surviving transcript. Local storage and the visible page are not history.
- A saved send includes its admission request and client identity. An admitted
  run claims that identity transactionally. An unadmitted send can be recovered
  on chat selection through the normal authorization/admission endpoint.
- Unsent drafts have a separate, explicitly local owner: IndexedDB. Text,
  references, media command and File/Blob attachment bytes are stored together
  per session (or new-chat project scope). DOM nodes and object URLs are views.

## Navigation and history

Async callbacks must validate the selection generation, not only session ID:
A -> B -> A must invalidate the first A callback. Artifact responses and draft
reads must also retain the scope in which they began.

Historical entity references are backfilled once by migration 38. It rebases
transcript sequence numbers and compaction coverage in one transaction. Never
rebuild deleted timeline rows during normal reads. Migration 39 adds durable
media startup steps.

## Regression coverage

Storage tests cover transaction rollback, partial output recovery, media pages
beyond 100 jobs, resolved approvals, generated files outside the visible page,
branch deletion, pending admission, and migration/reopen with compaction.
Desktop tests cover stream continuation, stale navigation, restored admission,
chat-scoped drafts and attachment bytes, and host-owned file history.

Plan references preserve history without adding a Tasks panel to the reasoning
stream. Live plan updates and session restoration use the single Tasks panel
above the composer.
