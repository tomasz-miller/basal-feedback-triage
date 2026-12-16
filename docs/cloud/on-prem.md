# Running the feedback processor on-prem

Verified against vendor documentation in 2026-11.
Anything the sources did not confirm is marked `*(unverified)*`.
Model choice, languages and the changes every target needs are in [README.md](README.md); this page lists only what is specific to on-prem.
No cloud prices here: on-prem cost is hardware, power and operations, and none of that was priced.
On-prem is the self-hosted case: use it when customer data must not leave for an external provider; otherwise the hosted decision API is the default ([rule](README.md#recommendation)).

<a id="variants"></a>
## Two variants

| | A. Linux + NVIDIA GPU, vLLM | B. Mac with LM Studio as the Basal appliance |
|---|---|---|
| Basal runs | `vllm/vllm-openai` container in the compose stack | LM Studio on the Mac, MLX 8-bit, as in the demo |
| Code change | New vLLM `Transport`, bf16 calibration (see [common changes](README.md#common-changes)) | None for the model path; `LMSTUDIO_URL` points at the Mac |
| Calibration | Redo for bf16 ([recalibration](README.md#recalibration)) | The MLX calibration and the 55-ticket numbers stay valid (`README.md:100-108`; threshold 0.9 is still in-sample) |
| GPU | 24 GB class (L4, RTX class) `*(unverified)*` | Apple silicon unified memory |
| Basal endpoint auth | `--api-key` plus a private network | LM Studio token, or a reverse proxy (see below) |
| Rest of the stack | Compose as in the demo | Compose (or any container host) as in the demo |

Recommendation: variant B when the Mac already exists and the MLX certificate matters; variant A when a Linux GPU host is the standard and a recalibration is acceptable.
The rest of the pipeline (api, classifier, router, Kafka, Postgres) is the same container set in both.

<a id="variant-a"></a>
## Variant A: Linux + GPU with vLLM

Compose stays as it is; the LM Studio on the host dependency (`LMSTUDIO_URL`, `docker-compose.yml:14`) is replaced by a vLLM service.

```yaml
  basal:
    image: vllm/vllm-openai:latest   # pin a tested tag instead of latest
    command: ["--model", "Remek/basal-2.0-4.5B", "--dtype", "bfloat16"]
    environment:
      VLLM_API_KEY: ${VLLM_API_KEY:?set VLLM_API_KEY}   # the vLLM Transport must send it as a bearer token
    ipc: host
    volumes:
      - hf-cache:/root/.cache/huggingface
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: 1
              capabilities: [gpu]
```

Notes:

- The image and the `--model` argument follow the [vLLM Docker example][vllm-docker]; `--dtype` is an engine argument, the bf16 example is in the [vLLM docs][vllm-dtype].
  That vLLM loads Basal (`LlamaForCausalLM`) with these flags was not tested `*(unverified)*`.
- The GPU reservation is the [Compose GPU syntax][compose-gpu]: `capabilities` is required, and the Docker host needs the NVIDIA runtime configured.
- Weights are downloaded from the Hub on first start into the mounted cache; for an offline site, pre-seed the cache volume.
- The classifier talks to `http://basal:8000`.
  Pass the new base URL through a new env var, and do not publish port 8000 on the host.
- `${VLLM_API_KEY:?...}` makes Compose stop when the variable is unset or empty ([interpolation][compose-interp]); vLLM reads the variable as optional and what it does with an empty value is not documented `*(unverified)*`.
- `VLLM_API_KEY` (same as `--api-key`) "only authenticates endpoints under the `/v1`, `/v2`, and `/inference` path prefixes", and vLLM says not to rely on it alone ([vLLM serve][vllm-apikey]).
  Keeping the service on the compose network only is the real boundary.
- A 24 GB card fits bf16 weights of about 9.5 GB with room for KV cache (weights math in [README.md#recalibration](README.md#recalibration)); a specific card and its bf16 support are not confirmed here `*(unverified)*`.
  Use a card with compute capability 8.x or newer for bf16 (CUDA guide, linked in the recalibration section); a T4-class card means fp16.
- `/v1/models` is the model-list route to use; see common changes for `continue_final_message`.
- The first request after a start waits for the model load; the classifier already retries while Basal is down, so tickets wait in Kafka (`README.md`, "Licenses and limits").

<a id="variant-b"></a>
## Variant B: Mac with LM Studio as the Basal appliance

This is the only variant where the shipped calibration (`CALIBRATION.mlx.json`) and the `LmStudioTransport` stay exactly as they are.
The Mac is an appliance: it runs LM Studio with the MLX 8-bit model loaded and nothing else.

LM Studio on the LAN, from the [LM Studio docs][lms-network]:

- "Serve on Local Network" makes the API server reachable by other devices on the network; the CLI equivalent is `lms server start --bind 0.0.0.0`.
- The docs warn that any bind other than `127.0.0.1` exposes the server beyond localhost and recommend enabling authentication.
- By default the API server does not require authentication ([REST quickstart][lms-auth]).
- LM Studio can require an API token: the "Require Authentication" switch in the server settings, tokens generated on the Developer page, sent as `Authorization: Bearer <token>` ([authentication][lms-auth2]).
  When it is on, "all requests made through the REST API, Python SDK, or Typescript SDK" need a valid token.
- The docs read do not mention TLS `*(unverified)*`, so traffic is plain HTTP on the LAN.

Decision:

- Token on, and the classifier must send it: `LmStudioTransport` sends only `content-type` (`src/basal/transport/lmstudio.ts:93`), so this is a code change, not only configuration.
- Or a reverse proxy on the Mac: LM Studio stays bound to `127.0.0.1`, and the proxy listens on the LAN with TLS and checks a client credential (a token or mTLS) itself.
  Firewall the proxy port so only the classifier host reaches it.
  A proxy that only injects the LM Studio token for any caller is not authentication: whoever reaches the proxy gets the model.
- Either way, nothing else may reach the Mac: the model endpoint has no per-caller limits and answers any prompt.

Operations:

- LM Studio can run as a background service without the GUI: `llmster` (recommended) or the desktop app in headless mode; the desktop app has a "run the LLM server on login" option, and the last server state is restored on launch ([headless][lms-headless]).
  Start at boot, before anyone logs in, is not described on that page `*(unverified)*`; keep the Mac awake.
- Load the model at the context length the tickets need: a text over the loaded context is rejected (`README.md`, "Licenses and limits").
- One Mac is one Basal; a second Mac with a proxy in front is the only redundancy, and the classifier has a single `LMSTUDIO_URL`.
- LM Studio's licence terms for server or work use were not checked `*(unverified)*`.
- A Mac mini or Studio spec for this model (memory size, throughput) was not measured here `*(unverified)*`.

<a id="common"></a>
## Common to both variants

| Topic | What to do | Source |
|---|---|---|
| Redpanda licence | BSL 1.1: internal use is allowed; the grant excludes offering it as a streaming or queuing service to third parties | `README.md:150` |
| Broker swap | The code uses only the Kafka protocol, so another broker is possible | `README.md:150` |
| TLS and auth in front of the api | A reverse proxy terminates TLS and authenticates; the api has no auth (see [common changes](README.md#common-changes)) | `src/api/app.ts:91`, `:106`, `:122` (routes); the only hook is the Host check (`:85`) |
| Console | Off, or bound to localhost: it runs without authentication | `README.md:41` |
| Postgres backup | Scheduled `pg_dump -Fc`, restore with `pg_restore`; dumps are consistent while the database is in use ([pg_dump][pg-dump]) | `docker-compose.yml:90-105` |
| Lag monitoring | `rpk group describe <group>` shows members and lag ([rpk][rpk-group]); alert on growing lag of the classifier group | `src/classifier/main.ts` |
| Topic retention | Set `retention.ms` explicitly (see below) | [Redpanda][rp-topic] |

Details:

- Redpanda in the compose file is a single broker in `dev-container` mode with replication factor 1 (`docker-compose.yml:28-43`, `:63-64`).
  Production on-prem needs at least three brokers, or accepting that a broker or disk loss loses the topics; sizing it was not researched `*(unverified)*`.
- Backups cover Postgres only.
  Kafka topics are not backed up here; the `feedback.received` log is the replay source only while it is within retention.
- The Postgres port is bound to `127.0.0.1` in compose (`docker-compose.yml:96-97`); keep it that way, or use a private network.
- Secrets: do not ship the dev default `POSTGRES_PASSWORD` (`docker-compose.yml:10`, `:94`); use files or the host's secret store.
- Retention and personal data:
  - Ticket texts can hold personal data, and they sit in `feedback.received`, `feedback.classified`, `feedback.dlq`, `human-review`, the team topics and in Postgres (`GET /tickets` returns full text, `src/api/app.ts:106`).
  - The Redpanda `retention.ms` default is 604800000, one week ([Redpanda][rp-topic]), and the compose file sets none.
  - Pick one retention per topic from the data policy, shorter than or equal to what the policy allows, and remember that a router replay only covers events still within retention (`README.md:97`).
  - Deleting a customer's data means deleting rows and waiting out or purging topic retention; a per-record delete from a topic is not supported by retention `*(unverified)*`.
  - What the data policy requires is a decision for the owner, not for this document.

[vllm-docker]: https://docs.vllm.ai/en/stable/getting_started/installation/gpu/
[vllm-dtype]: https://docs.vllm.ai/en/stable/cli/serve/
[vllm-apikey]: https://docs.vllm.ai/en/stable/serving/online_serving/openai_compatible_server/
[compose-gpu]: https://docs.docker.com/compose/how-tos/gpu-support/
[compose-interp]: https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation
[lms-network]: https://lmstudio.ai/docs/developer/core/server/serve-on-network
[lms-auth]: https://lmstudio.ai/docs/developer/rest/quickstart
[lms-auth2]: https://lmstudio.ai/docs/developer/core/authentication
[lms-headless]: https://lmstudio.ai/docs/developer/core/headless
[pg-dump]: https://www.postgresql.org/docs/17/app-pgdump.html
[rpk-group]: https://docs.redpanda.com/current/reference/rpk/rpk-group/rpk-group-describe/
[rp-topic]: https://docs.redpanda.com/current/reference/properties/topic-properties/
