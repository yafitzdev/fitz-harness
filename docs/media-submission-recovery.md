# Media submission and recovery

`/image`, `/video`, and `/audio` are explicit media commands. The composer and
submission controller share normalization, including raw strings from inline
message edits, restored drafts, and history. A media command opens a review card
and submits to the media job API. It never starts an agent chat run.

When editing a transcript message, its saved attachments supply the references.
The composer draft, attachments, and preparation intent belong to a different
potential request and are not consumed. Image references select image editing;
one image selects video animation; mixed video references select reference
generation. Review cards retain source selection and reference names.

Each review card owns its preparation intent. A newer draft gets another intent.
Replacing or cancelling an unsubmitted card releases its reservation. Only one
admission can be pending per form, and late responses cannot dismiss a newer
card or render a result in another session. Submitted composer attachments are
consumed only after admission; rejected submissions retain them for retry.

Native generation and image edit, animation, and regeneration actions use
`clientRequestId`. A lost response is retried with the same identity. The host
coalesces concurrent admissions before materializing references or adopting a
reservation, then persists a unique durable job. New deliberate actions get new
identities. Host shutdown stops admission and drains pending reference reads
before closing storage.

The host job record is authoritative for terminal status. Polling errors show a
reconnection notice and retry with bounded backoff; they never manufacture a
failed generation. Result delivery is retried if artifact loading fails. A
preview failure does not change the saved job's success. Session reset invalidates
pending UI updates, stops polling timers, and invalidates prompt proposals.

Regression coverage lives in the desktop command, prompt submission, creation
form, intent client, action client, job feed, and job tracker tests, together with
host media job and media pipeline integration tests. These tests use fake engine
adapters and local fixture servers, without loading production models.
