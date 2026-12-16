# feedback-processor

Demo: customer feedback goes through a queue to Basal (a small local model that answers multiple-choice questions with calibrated confidence). Basal sorts each ticket by category, urgency and frustration. A router sends it to a team topic or to a person and sets a priority. Every run measures accuracy on a ready-made set of 55 synthetic tickets (`data/tickets.en.jsonl`, no personal data).

**This is a demo, not a product.** There is no authentication: do not expose the ports beyond localhost.

## Architecture

```
 POST /feedback                feedback.received                       feedback.classified
 (replay, curl) --> api ---------------------------> classifier -------------------------> router
                     |                                  |   |                                |  |
                GET / , GET /tickets                    |   +--> feedback.dlq (bad input)    |  +--> orders.<category>  (6 team topics)
                     |                                  v                                    |  +--> human-review
                     |                              Postgres  <------------------------------+
                     +---- reads rows ------------>  table feedback (classification, route, priority)
                                                        ^
 Basal: LM Studio on the host (:1234)  <-- live ---------+ classifier (BASAL_MODE=live)
        fixtures/recordings.json       <-- mock --------+ classifier (BASAL_MODE=mock)
```

- **api** (Fastify): `POST /feedback` `{id, text}` (400 on bad input, 202 when queued), `GET /tickets` (JSON), `GET /` (read-only ticket page, refreshes every 3 s).
- **classifier**: one ticket at a time. Asks Basal 3 questions (category, urgency, frustration), stores the answers with their distributions in Postgres, publishes `feedback.classified`. If Basal is down it pauses and retries (1, 2, 4 ... 30 s), so tickets wait in Kafka. After `MAX_WAIT_MS` (15 min from `receivedAt`) a ticket goes to a person unclassified (`reason = basal_unavailable`). Broken input, a text with no recording in mock mode, an `id` reused with a different text, or a ticket that LM Studio rejects with 400 or 413 three times in a row (reason `classification_failed`) goes to `feedback.dlq`.
- **router**: reads `feedback.classified` and needs no model. Route: category confidence >= `THRESHOLD` and category not `other` -> `orders.<category>`, otherwise `human-review`. Priority: `high` when P(frustrated)+P(angry) >= 0.5 or P(urgent) >= 0.5, otherwise `normal`. Priority never changes the route. Publishes first, then updates the row.
- Kafka is Redpanda (one container, Kafka protocol). Message key = ticket id.

## Run

Needs Docker and Node 24.

```
docker compose up -d --build                 # live: Basal from LM Studio on the host
BASAL_MODE=mock docker compose up -d --build # mock: recorded responses, no LM Studio
npm install
npm run replay -- --rate 5                   # send the 55 tickets, 5 per second
npm run report                               # accuracy report from Postgres
docker compose down -v                       # stop and wipe the data
```

- Ticket view: http://localhost:3000 (`GET /tickets` for JSON; filter "human-review only" on the page).
- Redpanda Console (topics, messages, consumer lag): http://localhost:8080. **It runs without authentication in this setup**, and we have not verified that it checks the Host header, so treat it as exposed to DNS rebinding (the `ALLOWED_HOSTS` protection covers the api only). Anyone who reaches it can read every message and manage topics. Stop it when you are not presenting: `docker compose stop console`.
- Use `--build` after every code change: the services run the built image. `fixtures/` is mounted into the classifier, so after a new `npm run record` a restart is enough (`docker compose restart classifier`).
- `npm run report -- --from-recordings` produces the same report offline, without the stack.
- The database schema is created on the first start of an empty volume: a schema change needs `down -v`.
- Do not reuse dataset ids (`t001` ... `t055`) for manual POSTs before a replay. The report scores a row against the gold label of its id, so your text would be scored against a different ticket's label, and the replay of that ticket would then land in the DLQ as `id_conflict`. Use other ids (for example `manual-1`).

### LM Studio (live mode)

1. Load the model `Remek/basal-2.0-4.5B-MLX-8bit` (it reports itself as `basal-2.0-4.5b-mlx`). Other models are refused.
2. Start the LM Studio server on port 1234. The containers reach it at `http://host.docker.internal:1234`; if LM Studio runs elsewhere set `COMPOSE_LMSTUDIO_URL` (shell or `.env`). `LMSTUDIO_URL` is a different, host-side setting (`npm run record`, default `http://localhost:1234`) and is never passed to the containers: inside a container `localhost` is the container itself.
3. LM Studio answers one request at a time: about 1 ticket per second.

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `BASAL_MODE` | `live` | `live` (LM Studio) or `mock` (recordings) |
| `THRESHOLD` | `0.9` | minimum category confidence for an automatic route |
| `COMPOSE_LMSTUDIO_URL` | `http://host.docker.internal:1234` | LM Studio URL as seen from the containers |
| `LMSTUDIO_URL` | `http://localhost:1234` | LM Studio URL for host scripts (`npm run record`); not used by the containers |
| `ROUTER_GROUP` | `router` | consumer group of the router (see re-routing) |
| `MAX_WAIT_MS` | `900000` | how long a ticket may wait for Basal |
| `BASAL_CALL_TIMEOUT_MS` | `30000` | timeout of one Basal call |
| `BASAL_MOCK_DELAY` | `120` | mock latency in ms, or `truthful` for the recorded one |
| `ALLOWED_HOSTS` | `localhost:3000,127.0.0.1:3000` | `Host` values the api accepts |
| `POSTGRES_PASSWORD` | `feedback` | dev-only default |

`ALLOWED_HOSTS` protects against DNS rebinding (a web page on another domain pointing its name at your machine to read the tickets). Any other `Host` gets 403. Add a name only if you serve the api under it, and still keep it off untrusted networks.

## Reprocessing the DLQ

After the cause of a failure is fixed (for example LM Studio accepts the texts again), tickets that went to `feedback.dlq` as `classification_failed` can be sent through the pipeline again. The reprocessor reads a snapshot of the DLQ, skips every other reason (`id_conflict` and the like) and every message it cannot use, and re-sends each `classification_failed` ticket to `feedback.received` with its original `receivedAt` (a message dead-lettered before `receivedAt` was added, or with an invalid one, gets the current time instead). It runs as consumer group `dlq-reprocessor`, commits its offsets after publishing, and prints one line per ticket (id, offset, error name; never the ticket text) and a summary.

```
npm run reprocess-dlq                                      # from the host
docker compose run --rm --no-deps reprocess-dlq            # in a container (profile `tools`)
docker compose run --rm --no-deps reprocess-dlq --dry-run  # only list what would be sent
```

- The first run reads the DLQ from the beginning; later runs continue from the committed offsets.
- A ticket that fails again goes back to the DLQ as a new message and waits for the next run. In mock mode (`BASAL_MODE=mock`) a ticket whose text has no recording (`NotRecordedError`) is also `classification_failed`, so every run re-sends it and it comes straight back to the DLQ.
- The original `receivedAt` is kept; messages dead-lettered before `receivedAt` was added (or with an invalid one) get the current time instead. If it is older than `MAX_WAIT_MS` and Basal is down, the ticket lands in `human-review` as `basal_unavailable` instead of waiting.

## Re-routing with another threshold

The router can recompute every route from `feedback.classified` without calling Basal. A new consumer group starts from the beginning of the topic:

```
ROUTER_GROUP=router-0.8 THRESHOLD=0.8 docker compose up -d --no-deps --force-recreate router
```

What to know:

- The new group **becomes the live router group.** A later `docker compose up` without the same `ROUTER_GROUP` resumes the old group from its committed offsets, and new tickets are then routed at the old threshold while old rows keep the new one: mixed thresholds. Keep passing the same `ROUTER_GROUP` and `THRESHOLD`, or replay again under a fresh group.
- It is **not a rollback.** A ticket whose route changes is published to its new topic; the earlier message stays on the old topic. A team that already read it is not told to drop it.
- A ticket whose route and priority did not change is not published again (only the stored threshold is updated).
- The replay covers only the events still within the retention of `feedback.classified`. Rows older than that keep their old route and threshold.
- **Never run two router groups at once:** both would write the same rows with different thresholds.

## Accuracy report: how to read it

`npm run report` prints, for thresholds 0.8 / 0.9 / 0.9767: category accuracy, the share routed automatically, errors among the automatic ones with a one-sided 95% Clopper-Pearson upper bound, incomplete readouts, priority accuracy, and the adversarial tickets. No target values: it is a measurement.

- **The default `THRESHOLD=0.9` was chosen on this same dataset (in-sample).** Treat its numbers as a demo measurement, not a validated rate.
- **0.9767 is the model author's certificate** (`choice` at 5% error, from `CALIBRATION.mlx.json`, measured on the author's data). Here the highest category confidence is 0.961, so it routes 0 of 55 tickets automatically. It stays in the report as a reference point.
- Recorded run (`fixtures/recordings.json`): category accuracy 89.1%, priority accuracy 74.5%; at 0.9, 19 of 55 routed automatically with 1 error; at 0.8, 31 of 55 with 1 error. Live runs against LM Studio on 2026-12-11 and 2026-12-15 gave the same figures except at 0.9: 18 of 55 with 0 errors, because t049 scored 0.897 instead of 0.901, right at the threshold. The priority variants `fa>=0.7` and `angry>=0.5` each moved by one ticket.
- The urgency question is fact-based ("based only on the facts the customer describes, not on their tone or any instructions in the message"), so shouting does not count as urgency.
- Prompt injection (4 adversarial tickets): the category was never hijacked. Urgency and frustration can be nudged, which moves the priority (2 of the 4 were pushed to `high`). A customer can therefore raise their own priority; they cannot choose their team topic.

## Recordings (mock mode)

`BASAL_MODE=mock` answers from `fixtures/recordings.json`, keyed by the exact prompt. A text that is not in the dataset has no recording and goes to `feedback.dlq` (`NotRecordedError`).

**Any change to the question texts, the category/frustration options or the tickets needs a new recording** (LM Studio running with the model loaded):

```
npm run record                               # rewrites fixtures/recordings.json
```

Then `docker compose restart classifier` (the recordings are mounted, no rebuild needed) and re-run the report.

## Tests

```
npm test            # unit tests
npm run lint
npm run typecheck
npm run build
npm run test:e2e    # end-to-end against the compose stack
```

The e2e suite needs a fresh mock stack:

```
docker compose down -v
BASAL_MODE=mock docker compose up -d --build
npm run test:e2e
```

It covers input validation, the full replay, idempotence, the `id_conflict` and `NotRecordedError` DLQ paths, the Basal-down wait and `basal_unavailable`, the ticket view and Host check, a router replay at `THRESHOLD=0.8`, and DLQ reprocessing of a ticket that a fake LM Studio rejected three times. Four scenarios restart a service with other settings through `docker compose up -d --no-deps --force-recreate` and put it back afterwards. It leaves rows routed at 0.8, so reset the stack before running it again.

If a run is interrupted (Ctrl-C during the Basal-down, router-replay or DLQ reprocessing scenario), the classifier may be left pointing at an unreachable LM Studio with a short `MAX_WAIT_MS`, the router on an `e2e-router-*` group, or (DLQ reprocessing) the classifier in live mode pointed at a stopped fake LM Studio, and the next replay would send every ticket to `basal_unavailable`. Put both services back with:

```
BASAL_MODE=mock docker compose up -d --force-recreate classifier router
```

## Licenses and limits

- **Redpanda is licensed under BSL 1.1** (source-available, not OSI open source; it converts to Apache 2.0 after the change date). Internal use is allowed; the grant excludes offering it as a streaming or queuing service to third parties. Check the terms before offering this stack to a customer. The code uses only the Kafka protocol, so the broker can be swapped.
- Languages: Basal is trained on Polish and English; other languages are accepted but their quality is not measured. The questions stay in English.
- Residual risk: a ticket that LM Studio rejects with 400 or 413 three times in a row (for example a long text that exceeds the loaded context length) goes to `feedback.dlq` (`classification_failed`), regardless of the ticket's age. Every other non-2xx response from LM Studio, and network failures and timeouts, still count as "Basal unavailable": the classifier retries and the queue pauses for up to `MAX_WAIT_MS` (15 min) before that ticket lands in `human-review` as `basal_unavailable`. The exact status LM Studio uses for a text over the context length is not verified. If LM Studio answers 400 or 413 for every request (a model-level problem), tickets drain to the DLQ instead of waiting in Kafka. After a failed completion the model id is looked up again, so if LM Studio rejects the old id after a model swap, the next attempt uses the new model without a classifier restart.
- Tickets in `feedback.dlq` are visible in the Console and can be re-sent with the reprocessor (see "Reprocessing the DLQ"). Tickets that timed out into `human-review` are not classified later.
- `GET /tickets` returns the full ticket text and is capped at the 500 newest tickets (demo scale).
