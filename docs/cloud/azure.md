# Running the feedback processor on Azure

Verified against Microsoft Learn and the Azure Retail Prices API in 2026-11, regions Sweden Central and West Europe unless stated.
Anything the sources did not confirm is marked `*(unverified)*`.
Model choice, languages and the changes every target needs are in [README.md](README.md); this page lists only what is specific to Azure.
The recommended model path is path E from the [model-choice matrix](README.md#model-choice): a hosted decision API, `Microsoft-Decision-1.1` in Foundry ([recommended path](#hosted-api)).
The self-hosted reference is path A: Basal on vLLM in a serverless GPU container, for when customer data must not leave ([rule](README.md#recommendation)).
The architecture diagram below still shows the self-hosted variant.

<a id="hosted-api"></a>
## Recommended path: hosted decision API

`Microsoft-Decision-1.1` is generally available in Foundry; the decision API is `<endpoint>/providers/microsoft/v1/systemone` with question types `noul`, `choice` and `score` ([how-to](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)).

```
 Container Apps environment (no GPU profile, no model container)
 +--------------------------------------------------------------+
 |  classifier --one request per ticket--> Foundry resource     |
 |   (managed identity, Entra token)       /providers/microsoft |
 |        |                                /v1/systemone        |
 |        v                                DataZoneStandard,    |
 |  Event Hubs --> router --> team topics  EU region            |
 |                                  PostgreSQL flexible server  |
 +--------------------------------------------------------------+
```

- **Deployment.** `az cognitiveservices account deployment create` with `--model-name "Microsoft-Decision-1.1"`, `--model-format Microsoft`, `--model-version "1"` and `--sku-name DataZoneStandard` (the page's example uses `GlobalStandard`; change it to keep processing in the data zone).
  Creating deployments needs a role such as Cognitive Services Contributor (same page).
- **Region.** `DataZoneStandard` lists `swedencentral`, `westeurope`, `polandcentral`, `germanywestcentral`, `francecentral`, `italynorth` and `spaincentral` for it ([region availability](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability)).
  Data Zone means prompts and responses are processed anywhere in the EU Data Zone, not only in the resource's region. The EU Data Zone follows the Azure EU Data Boundary, "which can include European Free Trade Association (EFTA) countries and regions such as Norway and Switzerland in addition to EU member states", and Microsoft can add regions to a data zone without prior notice ([deployment types](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/deployment-types#data-processing-locations)).
- **Auth.** Microsoft Entra ID is the recommended method, an API key the alternative; the token scope in the sample is `https://cognitiveservices.azure.com/.default`, the key goes in an `api-key` header.
  For the classifier use its managed identity with a role assignment on the Foundry resource; the troubleshooting table says a 403 means the identity lacks access to the deployment.
  Which built-in role is the minimum for calling the decision API is not stated on the page `*(unverified)*` (the judge page names Foundry User on the resource for evaluation calls, [judge page](https://learn.microsoft.com/azure/foundry/observability/how-to/decision-model-judge)).
  Keep the API key, if used, in Key Vault ([secrets](README.md#common-changes)).
- **Data.** Ticket text goes to the Foundry resource, inside the EU data zone with `DataZoneStandard`; confirm retention and the data processing terms of the Foundry deployment before sending customer data `*(unverified)*`.
  Pseudonymise personal data before sending where the questions do not need it.
- **Code.** Requires a decision-API client (path `<endpoint>/providers/microsoft/v1/systemone`, `model` = the deployment name), a separate ticket ([common changes](README.md#common-changes)).
- **Thresholds.** The page says to validate on your own labelled data and set thresholds from the cost of errors; the 0.9 of this demo is in-sample.
- **Languages.** Not stated for Microsoft-Decision-1.1 `*(unverified)*`; test Polish tickets before relying on it ([languages](README.md#languages)).

<a id="architecture"></a>
## Reference architecture (self-hosted variant)

```
                         Internet
                            |  HTTPS
              +-------------v--------------+   Easy Auth (Entra): sign-in link for browsers,
              | api  (external ingress)    |   bearer token for POST /feedback
              +-------------+--------------+
 Container Apps environment (workload profiles: Consumption + Consumption GPU)
 +------------------------------+-------------------------------------------------------------+
 |  api --> Event Hubs (Kafka) -------> classifier --> Event Hubs --------> router             |
 |           feedback.received            |   |         feedback.classified   |  |             |
 |                                        |   +--> feedback.dlq               |  +--> orders.*, |
 |                                        |                                   |      human-review|
 |                  Basal (HTTP, internal ingress)                           v                  |
 |   Container App, serverless GPU, vLLM <-- classifier      PostgreSQL flexible server 17     |
 |   (A100 in Sweden Central, T4 elsewhere)                  (api reads, classifier/router write)|
 |                                                                                              |
 |  Container Apps Jobs (Manual): schema, reprocess-dlq.  Event hubs created in IaC, not by job.|
 +----------------------------------------------------------------------------------------------+
  Key Vault (DB password, Event Hubs connection string) -> secret references, managed identity
  Log Analytics, Azure Monitor (Event Hubs ConsumerLag) -> replaces Redpanda Console
```

<a id="component-mapping"></a>
## Component mapping

| Compose service | Azure service | Why | Link |
|---|---|---|---|
| redpanda | Event Hubs Standard, 1 TU, Kafka endpoint on port 9093 (see [Event Hubs](#event-hubs)). Production: Premium | Basic has no Kafka. Standard allows 10 event hubs per namespace; the pipeline uses exactly 10. | [Kafka overview][eh-kafka], [Quotas][eh-quotas], [Migration][eh-migrate] |
| topics | Event hubs created in Bicep or `az eventhubs eventhub create` in the deployment pipeline, not by `rpk` | An event hub is a topic. Partition count and retention are properties of the event hub resource. | [Event hub properties][eh-props], [CLI][eh-cli] |
| console | Off. Azure Monitor and Log Analytics instead (see [lag monitoring](#lag-monitoring)) | Console has no auth (README.md:41). Event Hubs has a `ConsumerLag` log table for Kafka groups. | [Monitoring][eh-monitor-logs], [Reference][eh-monitor], [Environment logs][aca-env] |
| postgres | PostgreSQL flexible server 17, Burstable B1ms for the demo. Schema: Manual Container Apps Job running `db/init.sql` | Version 17 is supported (minor 17.11). A stopped server restarts itself after 7 days. | [Versions][pg-versions], [Stop][pg-stop], [Jobs][aca-jobs] |
| api | Container App, external ingress, Easy Auth with Entra, "Assignment required" (see [api authentication](#api-authentication)) | Browsers sign in. `POST /feedback` is called by programs and needs a bearer token. | [Authentication][aca-auth], [Entra][aca-entra], [Assignment][entra-assign] |
| classifier | Container App, no ingress, KEDA `kafka` scale rule on group `classifier`, 1 replica per partition | Without ingress it needs a scale rule or `minReplicas` 1, or it scales to zero and never restarts. | [Scale rules][aca-scale], [KEDA Kafka][keda-kafka] |
| router | Container App, no ingress, `kafka` scale rule on the router group | Plain container, outbound to Event Hubs and PostgreSQL. No model. | [Scale rules][aca-scale] |
| reprocess-dlq | Container Apps Job, trigger Manual, started with a YAML template that overrides `args` (`--dry-run`) | Jobs run to completion and start on demand. | [Jobs][aca-jobs] |
| Basal | Container App on a serverless GPU profile, internal ingress, vLLM. A100 in Sweden Central, T4 also in West Europe. Alternative: Foundry managed compute | See [Basal on GPU](#basal-on-gpu). | [GPU overview][aca-gpu], [GPU types][aca-gpu-types], [Managed compute][foundry-mc] |

Notes on the table:

- Serverless GPUs run only on Consumption workload profiles in a workload profiles environment ([GPU overview][aca-gpu]).
  Supported regions include Sweden Central (A100 and T4) and West Europe (T4 only); a T4 profile in West Europe needs a new environment.
- Apps in one environment reach each other as `http://<APP_NAME>` ([connect apps][aca-connect]); internal ingress is reachable only from the same environment, outside requests get 404 ([ingress][aca-ingress]).
- Without ingress and without a scale rule, a Container App "scales to zero and has no way of starting back up" ([scale rules][aca-scale]).
  Defaults: polling interval 30 s, cool down 300 s, scale to zero allowed.
- The KEDA Kafka scaler limits replicas to the number of partitions unless `allowIdleConsumers` is set ([KEDA][keda-kafka]).
  With the compose default of one partition, the classifier stays at one replica however large the lag is.
- Managed identity for scale rules is documented for scalers of Azure resources (Queue Storage, Service Bus, Event Hubs); the `kafka` rule authenticates with a Container Apps secret ([scale rules][aca-scale]).
  The `kafka` scaler with SASL `plaintext` and TLS against the Event Hubs endpoint was not tested `*(unverified)*`.
  KEDA's `azure-eventhub` scaler counts checkpoints in Blob Storage, not Kafka group offsets, so it does not fit this client `*(unverified)*`.
- Postgres and Container Apps networking (public access with firewall versus a virtual network) and Entra authentication to PostgreSQL were not evaluated `*(unverified)*`; the table uses a password from Key Vault.

<a id="event-hubs"></a>
### Event Hubs: tier, limits and authentication

Recommendation: Standard tier, 1 throughput unit, SAS (`PLAIN`) for the demo and business-hours scenarios; Premium, 1 processing unit, for production.
Reason: Standard is the cheapest tier with a Kafka endpoint (Basic has none), and `PLAIN` needs no new dependency.
The migration guide recommends Premium for production Kafka workloads and says Standard "has limitations that may affect some Kafka workloads" ([migration][eh-migrate]).

| | Basic | Standard | Premium |
|---|---|---|---|
| Kafka endpoint | No ([Kafka overview][eh-kafka]) | Yes | Yes |
| Event hubs per namespace | 10 | 10 | 100 per PU |
| Consumer groups per event hub | 1 | 20 | 100 |
| Kafka consumer groups per namespace | N/A | 1,000 | 1,000 |
| Max retention | 1 day | 7 days | 90 days |
| Partitions per event hub | 32 | 32 | 100 (200 per PU per namespace) |
| Partition count after creation | Fixed | Fixed | Can be increased ([properties][eh-props]) |

Numbers: [quotas][eh-quotas].

- **Ten event hubs is the Standard limit.**
  The pipeline has 10 topics (`docker-compose.yml:67-76`): `feedback.received`, `feedback.classified`, `feedback.dlq`, `human-review` and six `orders.*`.
  A new team topic does not fit; use a second namespace or Premium.
- **Consumer groups.**
  The pipeline uses three; Kafka groups need no creation ([quotas][eh-quotas]), but the README router replay uses a new id each time and whether the 20-per-hub Standard row counts Kafka groups is not stated `*(unverified)*`, so reuse names.
- **Offset commits are throttled to 2 calls per second per partition** ([Kafka troubleshooting][eh-trouble]).
  The classifier and the router commit after every message (`src/classifier/main.ts:144`, `src/router/main.ts:79`); `src/dlq/run.ts` commits once per partition per batch of 50 (`:3`, `:103`).
  The classifier is bounded by the model, but a router replay from the start of `feedback.classified` is capped near 2 messages per second per partition.
  What the client sees when a commit is throttled (delay or error) is not documented `*(unverified)*`.
- **Retention and offsets.**
  Committed offsets that age past retention are reset ("Unexpected offset reset", [Kafka configurations][eh-config]).
  The client falls back to the earliest offset for a group without offsets (`src/kafka.ts:62`), so an idle `dlq-reprocessor` group can re-read `feedback.dlq` from the start.
  Set `retention-time-in-hours` explicitly (168 is the Standard maximum) and keep the DLQ drained.
- **Partitions.**
  A Kafka-enabled namespace accepts an event hub with 1 partition, otherwise 2 to 32 ([CLI][eh-cli]).
  On Standard, set the count at creation ([properties][eh-props]); more than one is needed before the classifier can scale out (README.md#common-changes).

<a id="lag-monitoring"></a>
Lag monitoring (replaces Console):

- `ConsumerLag` is written to Log Analytics only when the diagnostic category `ApplicationMetricsLogs` is enabled on the namespace ([monitoring][eh-monitor-logs]); the ingestion is billed (see [cost](#cost-snapshot)).
- For Kafka it is commit lag, evaluated once a minute per partition, and emitted only if some group committed on that partition within the last hour ([reference][eh-monitor]).
  An idle batch window can therefore leave the lag table empty.

Authentication options:

| | SAS with `PLAIN` | Entra with `OAUTHBEARER` |
|---|---|---|
| Client setting | `sasl: { mechanism: 'PLAIN', username: '$ConnectionString', password: <connection string> }`, port 9093 | `sasl: { mechanism: 'OAUTHBEARER', token: <function> }`, port 9093 |
| Secrets | Connection string in Key Vault, injected as a Container Apps secret | None: managed identity token |
| Authorization | Shared access policy rights (Send, Listen, Manage); 12 authorization rules per namespace | Azure RBAC: Azure Event Hubs Data Sender, Data Receiver, Data Owner, assignable down to consumer group |
| New dependency | None | A token provider for the managed identity; the Node route was not evaluated `*(unverified)*` |
| Token | None | Resource `https://<namespace>.servicebus.windows.net` for Kafka clients; default validity 24 h |

Sources: [Kafka overview][eh-kafka], [authenticate application][eh-auth-app], [managed identity][eh-mi], [quotas][eh-quotas].

- Use one SAS policy per service with the narrowest rights, not `RootManageSharedAccessKey`.
- With SAS, "established connections aren't disconnected when the SAS key is regenerated" ([Kafka overview][eh-kafka]); restart the apps after rotation.
  Likewise a managed identity removed from a role keeps working until its token expires, so restart the app after removing the role ([managed identity][eh-mi]).
- The `token` option accepts a function (`node_modules/@platformatic/kafka/dist/clients/base/options.d.ts:176`).
  That Event Hubs accepts the OAUTHBEARER message `@platformatic/kafka` builds was not tested `*(unverified)*`.
- Switch to Entra once the token provider is approved as a dependency and tested with this client.

<a id="api-authentication"></a>
### api authentication: Easy Auth and machine clients

Container Apps built-in authentication ("Easy Auth") runs as a sidecar in front of an external ingress-enabled app and uses the same system as App Service ([authentication][aca-auth]); use it with HTTPS only and keep `allowInsecure` off.
Facts from Learn:

- The unauthenticated-client action is `AllowAnonymous`, `RedirectToLoginPage`, `Return401` or `Return403`; `Return401` applies to all requests (CLI `--unauthenticated-client-action Return401`, [MCP authentication][aca-mcp-auth], [CLI][aca-cli-auth]).
  With "Require authentication" a browser is redirected to `/.auth/login/<PROVIDER>` and a native-app request gets 401; how the two are told apart is not documented `*(unverified)*` ([authentication][aca-auth]).
- A daemon app gets a token with the client credentials grant and sends it in the `Authorization` header; Easy Auth "validates and uses the token as usual" ([Entra][aca-entra]).
  The api's client id is always an allowed audience.
- That flow lets "*any* client application in your Microsoft Entra tenant" authenticate, and the platform does not check app roles ([Entra][aca-entra]).
  Browser sign-in is open to every tenant user by default ([Entra assignment][entra-assign]), and `GET /tickets` returns full ticket text.
- `excludedPaths` skips Easy Auth: the CLI describes it as paths "excluded from authentication rules" ([CLI][aca-cli-auth], [authConfigs][aca-authconfigs]).

Design for this pipeline:

1. Entra provider on the api, unauthenticated action `Return401`.
   Browsers open `/.auth/login/aad` once and then use the cookie; machine clients never get a login redirect.
2. **Primary control: "Assignment required" on the api's enterprise application.**
   Users and services that are not assigned "won't be able to sign-in or obtain an access token" ([Entra assignment][entra-assign]).
   - Assign the browser users, or a group, to the app.
   - Assign the daemon registration (`replay` and other producers) with an app role; assigning a client app to a resource app is available only through the Graph API, not the admin center.
   - Grant admin consent: with assignment required, user consent is not allowed.
   - Global Administrators are not subject to assignment.
3. Machine-client control: `defaultAuthorizationPolicy.allowedApplications` in the Entra provider settings, a client-id allow-list checked against the token's `appid` or `azp` claim ([Entra authorize requests][aad-authz], [schema][aca-authconfigs-v1]).
   It does not protect the browser routes: the api's own client id must be on the list, and the Learn example for an app with interactive sign-in also sets "Allow requests from any identity" so that tenant users are not blocked ([App Service example][aad-authz-foundry]).
   So with this alone, `GET /tickets` stays readable by the whole tenant.
   For users, keep "Assignment required", or set `allowedPrincipals` with `identities` (object ids) or `groups` `*(unverified)*` (Learn does not say which claim `groups` evaluates) in the same policy ([authConfigs schema][aca-authconfigs-latest]).
   The policy is a logical AND of `allowedApplications` and `allowedPrincipals` for every request ([Entra authorize requests][aad-authz]), so listing only users makes the daemon's client-credentials token fail the principal check and `POST /feedback` return 403.
   The daemon's service principal object id must also be in `identities`, and the list is limited to 500 characters in total; a GUID is 36 characters plus a separator, so about 13 object ids (500 / 37 = 13.5, assuming the limit counts plain GUIDs and commas `*(unverified)*`).
   Whether Container Apps applies the policy identically to App Service was not tested `*(unverified)*`.
4. Defense in depth: check the `roles` claim in the api, on `POST /feedback` for the machine role and on `GET /` and `GET /tickets` for a user role.
   Easy Auth injects `X-MS-CLIENT-PRINCIPAL`, a Base64-encoded JSON object with a `claims` array of `typ` and `val`; claim names go through a mapping, so inspect a decoded sample first ([user identities][user-identities]).
   `X-MS-CLIENT-PRINCIPAL-NAME` and `-ID` do not carry roles.
   This is a small api change that the demo does not have today.
5. Alternative to `Return401`: `RedirectToLoginPage` with `excludedPaths` set to `/feedback` gives a real sign-in redirect on the browser routes.
   An excluded path skips Easy Auth, so `POST /feedback` would be anonymous unless the api validates the JWT itself.

<a id="basal-on-gpu"></a>
### Basal on GPU: serverless GPU versus Foundry managed compute

Self-hosted variant (when customer data must not leave for an external provider; otherwise use the [hosted decision API](#hosted-api)).

| | Container Apps serverless GPU (reference) | Foundry managed compute |
|---|---|---|
| Runs | Our vLLM image on a Consumption GPU profile | Microsoft-curated runtime (vLLM, SGLang, NIM) from a template |
| Models | Any image we build | Models from the Hugging Face Collection in the Foundry catalog; "Basal available in the catalog" `*(unverified)*` |
| GPU | T4 16 GB (Turing) or A100 80 GB (Ampere) | A100 80 GB, H100 80 GB, H200, MI300X; T4 not listed |
| Interface to classifier | Plain HTTP inside the environment; the vLLM `Transport` from common changes works unchanged | Foundry endpoint `/openai/v1/` route with Entra or key; `top_logprobs` passthrough `*(unverified)*` |
| Scale to zero | Yes, per-second billing | No: allocated GPU is billed while the deployment exists ("delete an unused deployment") |
| Cold start | Image pull plus model load, undocumented `*(unverified)*` | Not applicable (always on) |
| Quota | Managed environment GPU quota; enabled by default for EA and pay-as-you-go | Separate managed-compute quota per accelerator |

Sources: [GPU overview][aca-gpu], [GPU types][aca-gpu-types], [workload profiles][aca-profiles], [managed compute][foundry-mc], [deployments][foundry-deploy], [cost management][foundry-cost].

- Foundry managed compute "hosts open-source and custom-weight models" and "can deploy models from the Hugging Face Collection" ([deployments][foundry-deploy]).
  The [managed compute overview][foundry-mc] and the [how-to](https://learn.microsoft.com/azure/foundry/how-to/deploy-models-managed) describe deployment only from that collection (the `azure-huggingface` registry), and mention custom weights only as LoRA adapters (preview) on a compatible base model.
  No upload path for our own Basal weights is described in the pages read, so path B on Azure depends on Basal being in the catalog, which was not checked `*(unverified)*`.
  Foundry (classic) can also deploy Hugging Face Hub models to managed online endpoints; it needs a hub-based project, consumes VM core quota, and needs `Transformers`, `Diffusers` or `Sentence-Transformers` tags, a supported task, Safetensors weights without `trust_remote_code`, and a permissive licence; weights download from the Hub, and the registry is not covered by Microsoft support ([Hugging Face deployment][foundry-hf]).
  Whether Basal meets these, and whether the endpoint returns `top_logprobs`, was not checked `*(unverified)*`.
  It also starts at A100 80 GB, oversized for a 9.5 GB model (README.md#recalibration), and its price was not queried `*(unverified)*`.
- T4 has no bf16 in NVIDIA's table, so T4 means fp16, a third numeric format and a new calibration (README.md#recalibration).
  Use A100 in Sweden Central to stay in bf16.
- The profiles are `Consumption-GPU-NC24-A100` and `Consumption-GPU-NC8as-T4`, with 8 to 24 vCPU and 56 to 220 GiB per replica ([workload profiles][aca-profiles]).
- Only the first container gets the GPU; multi and fractional GPU replicas are not supported; "multiple apps can share the same GPU workload profile but each requires their own replica" ([GPU overview][aca-gpu]).
  Share the GPU by calling one Basal service from several apps.
- Idle charges do not apply to serverless GPU apps: "They're always billed for active usage" ([billing][aca-billing]).
- The platform GPU stack is moving from driver 570 and CUDA 12.x to driver 580 and CUDA 13.x, listed as "upcoming", with the rollout starting no earlier than 2026-05-23 ([GPU overview][aca-gpu]).
  Ship the CUDA runtime in the vLLM image and test it against both drivers.
- Cold start: no figure is documented `*(unverified)*`.
  Quota: create the workload profiles environment first, then check its Quota page; EA and pay-as-you-go subscriptions have A100 and T4 quota by default, others request "Managed Environment Consumption NCA100 GPUs" or "T4 GPUs" ([GPU overview][aca-gpu]).
  Levers are Azure Container Registry artifact streaming (premium registry) and model weights on a storage mount ([GPU overview][aca-gpu], [cold start][aca-cold]).
  With the default HTTP rule the first request wakes the app, and the classifier's 30 s call timeout is shorter than a cold start, so it retries as today (README, 1 s up to 30 s, 15 min limit).

<a id="batch-mode-on-azure"></a>
#### Batch mode on Azure

Batch mode starts the GPU about hourly, drains the Kafka backlog, then lets it scale to zero.

- **Scale-in follows the trigger.**
  Container Apps cool down is 300 s by default and applies when scaling in from the last replica ([scale rules][aca-scale]).
  KEDA's `cooldownPeriod` is the wait after the last time a trigger reported active, 300 s by default ([KEDA ScaledObject][keda-spec]).
  For `cron` that is 5 minutes after `end` ([KEDA cron][keda-cron]), so each window bills the span from `start` to `end` plus 5 minutes.
- **Trigger options.**
  - `cron` scaler: parameters `timezone` (IANA), `start`, `end`, `desiredReplicas`; start and end must differ ([KEDA cron][keda-cron]).
    A custom Container Apps rule accepts "any ScaledObject-based KEDA scaler" ([scale rules][aca-scale]), but `cron` is not named there and the bundled KEDA version is unknown `*(unverified)*`.
    Example: `start: 0 * * * *`, `end: 5 * * * *` (3 minutes cold start and 2 minutes drain inside the window), then 5 minutes cool down, so about 10 minutes of GPU per hour.
    With `end: 10 * * * *` the GPU is billed 15 minutes per window.
  - Kafka lag rule on the Basal app: starts the GPU on the first ticket, so it gives on-demand scale-to-zero, not batching.
  - Schedule job (cron, evaluated in UTC, [jobs][aca-jobs]) that changes the app's replica limits through the API `*(unverified)*`.
- **The classifier must also run in the window.**
  With a lag rule it wakes on the first ticket and retries against a stopped Basal for the rest of the hour; give it the same `cron` rule.
- **`MAX_WAIT_MS` must exceed the window plus cold start.**
  The compose default is 900000 (`docker-compose.yml:18`); for an hourly window set it above 3600000 plus the cold start, for example 4500000, or tickets reach `human-review` as `basal_unavailable`.
- **Classifier concurrency must go up.**
  It handles one message at a time (README.md#common-changes); the `end` time must fit the hourly backlog at that rate, which needs measuring `*(unverified)*`.
- **Risk.**
  Priority is known only after classification, so urgent tickets wait up to a full window.
- The cold start is not documented; the cost snapshot assumes 3 minutes, billed `*(unverified)*`.

<a id="code-changes"></a>
## Code changes

The common changes are in [README.md#common-changes](README.md#common-changes); only the Azure values differ.

- **Kafka connection.**
  - `tls: {}`, `sasl: { mechanism: 'PLAIN', username: '$ConnectionString', password: <connection string> }`, broker `<namespace>.servicebus.windows.net:9093`.
  - The client's `tls` option is an object, not a boolean (`node_modules/@platformatic/kafka/dist/clients/base/options.js:46`, type at `dist/network/connection.d.ts:54`); `tls: true` would fail validation.
  - SNI is set from the broker host name by default (`dist/network/connection.js:146-148`).
  - Event Hubs requires TLS on the Kafka endpoint ([Kafka overview][eh-kafka]).
  - Entra variant: `OAUTHBEARER` with a `token` function, see [Event Hubs](#event-hubs).
- **Client timeouts and idle connections** ([Kafka configurations][eh-config]).
  - Azure closes idle connections after 240 s: `connections.max.idle.ms` and `metadata.max.age.ms` must stay below 240000 (180000 recommended).
    The client's `metadataMaxAge` defaults to 5000 ms (`options.js:99`); `connectionsMaxIdle` (`options.js:44`) has no default: the socket timeout is set only when it is given (`dist/network/connection.js:540-541`), so unset means no client idle timeout; set it below 240000.
  - Producer `request.timeout.ms` must be above 20000, recommended 60000.
    `createPublisher` sets `requestTimeout: 4000`, `timeout: 3000` and `connectTimeout: 2000` so that the api answers 503 quickly (`src/kafka.ts:24-27`); against Event Hubs these values will probably need raising, and the 503 behaviour with them was not tested `*(unverified)*`.
  - Consumers keep the client `requestTimeout` default of 30000 (`dist/network/connection.js:31`); the troubleshooting guide recommends at least 60000 against constant rebalancing ([Kafka troubleshooting][eh-trouble]).
  - Consumer `session.timeout.ms` is recommended at 30000 (6000 to 300000 allowed); the client default is 60000 (`dist/clients/consumer/options.js:249`), which is inside the range.
  - Only `gzip` compression is supported; the client's compression default was not checked `*(unverified)*`.
- **Secrets.**
  - Container Apps secrets as Key Vault references (`keyVaultUrl` plus `identity`), exposed as environment variables with `secretref:` ([secrets][aca-secrets]).
  - The identity needs the role Key Vault Secrets User; a system-assigned identity cannot be used with `az containerapp create`, so use a user-assigned one or add the secret afterwards ([secrets][aca-secrets]).
  - A versionless secret URI is re-read within 30 minutes and active revisions that use it in an environment variable restart automatically ([secrets][aca-secrets]).
- **Topics.**
  - Create the 10 event hubs in IaC with explicit `partitionCount` and `retentionDescription.retentionTimeInHours` ([properties][eh-props]).
  - There is no replication factor to set, and Kafka AdminClient topic management is not supported ([Kafka configurations][eh-config]).
- **Basal endpoint.**
  - A new env var for the internal Basal base URL, `http://<basal app name>`, instead of LM Studio on the host.
  - The vLLM container needs a liveness probe that allows a long start ([cold start][aca-cold]).
- **api behind Easy Auth.**
  - `replay` sends a bearer token from the daemon registration with `POST /feedback` (`src/scripts/replay.ts:29-31` sends only `content-type` today).
  - Optional role check in the api, see [api authentication](#api-authentication).
  - Put the public host name in `ALLOWED_HOSTS` (`docker-compose.yml:20`); that the Host header reaching the container equals the public name was not confirmed `*(unverified)*`.

<a id="cost-snapshot"></a>
## Cost snapshot

Checked 2026-11-18, regions Sweden Central (`swedencentral`) and West Europe (`westeurope`), USD, pay-as-you-go retail prices.

Source: Azure Retail Prices API through the Azure MCP `pricing_get` command, with OData filters on `serviceName` (Azure Container Apps, Event Hubs, Azure Database for PostgreSQL, Log Analytics), `armRegionName` and `priceType eq 'Consumption'`.
The rate is `retailPrice` of the named meter.

| Item (meter name) | Unit | Sweden Central | West Europe |
|---|---|---|---|
| Container Apps A100: `Standard NC A100 v4 GPU Usage` | second | 0.000688 (2.4768 per h) | 0.000688, not offered ([GPU overview][aca-gpu]) |
| Container Apps T4: `Standard NC T4 v3 GPU Usage` | second | 0.000095 (0.342 per h) | 0.000095 |
| Container Apps `Standard vCPU Active Usage` | vCPU-second | 0.000024 | 0.000034 |
| Container Apps `Standard Memory Active Usage` | GiB-second | 0.000003 | 0.000004 |
| Container Apps `Standard Requests` | 1M | 0.40 | 0.56 |
| Container Apps `Environment Management Hour` | hour | 0.10 | 0.10 |
| Event Hubs `Standard Throughput Unit` | TU-hour | 0.03 | 0.03 |
| Event Hubs `Premium Processing Unit` | PU-hour | 1.336 | 1.336 |
| Event Hubs `Standard Ingress Events` | 1M events | 0.028 | 0.028 |
| Event Hubs `Standard Kafka Endpoint` | hour | not returned | 0.09 |
| PostgreSQL Burstable `B1MS` | hour | 0.0199 | 0.0199 |
| PostgreSQL General Purpose `Standard_D2ds_v5` | hour | 0.187 | 0.212 |
| PostgreSQL `Storage Data Stored` | GB-month | 0.1369 | 0.1369 |
| Log Analytics `Analytics Logs Data Ingestion` | GB | 2.99 | 2.99 |

Pricing pages: [Container Apps][p-aca] (linked from [billing][aca-billing]), [Event Hubs][p-eh] (linked from [quotas][eh-quotas]), [Foundry Models][p-foundry] (managed compute, not queried).

Assumptions:

- A month is 30 days for the demo (2 h/day) and 52/12 weeks for business hours (8 h x 5 days): demo 60 h, business hours 173 h, production 730 h.
- GPU: one replica, running only in those hours, billed from the GPU meter alone.
  Whether the vCPU and memory of a GPU replica are billed on top was not confirmed `*(unverified)*`; see the sensitivities.
- Container Apps: api, classifier and router at 0.5 vCPU and 1 GiB each, active rate, running in the scenario hours.
  The first 180,000 vCPU-seconds and 360,000 GiB-seconds per subscription and month are free ([billing][aca-billing]); the table subtracts them as if nothing else uses them.
  Requests (55 tickets) and one-shot jobs are negligible.
- Event Hubs: 1 Standard TU for the demo and business hours, 1 Premium PU for production, 730 h.
  The namespace bills per unit-hour, so the floor is the same in both small scenarios; a way to stop it was not found `*(unverified)*`.
- PostgreSQL: B1ms and 32 GB for demo and business hours (my sizing; minimum storage not checked), D2ds_v5 for production, single zone, no high availability.
  - Demo: stopped between demos, 60 h of compute.
    While stopped you "pay for provisioned storage and backup storage" ([backup FAQ][pg-backup]), so storage bills all month; a stopped server restarts after 7 days ([stop][pg-stop]), so add the restarts.
  - Business hours: left running, 730 h.
- Batch mode: hourly windows, GPU on for 10 minutes: 3 minutes cold start (my assumption, assumed billed `*(unverified)*`), 2 minutes drain (my assumption), 5 minutes cool down after `end` ([KEDA cron][keda-cron]).
  Business-hours batch is 8 x 5 x 52/12 = 173 windows, 28.83 GPU hours; production batch is 730 windows, 121.67 GPU hours.
  At 15 minutes per window (`end: 10`), the A100 line is 107.12 and 452.02, and the totals are 170.56 and 1681.05.
- Left out: Key Vault, Azure Container Registry (premium for artifact streaming), Log Analytics ingestion (needed for `ConsumerLag`), egress and ingress events as unsized; `Environment Management Hour` and the Kafka endpoint meter as unclear (see sensitivities).

Arithmetic, Sweden Central, USD per month:

| Line | Demo | Business hours | Business batch | Production | Production batch |
|---|---|---|---|---|---|
| GPU hours | 60 | 173 | 28.83 | 730 | 121.67 |
| A100: h x 3600 x 0.000688 | 148.61 | 428.49 | 71.41 | 1808.06 | 301.34 |
| T4: h x 3600 x 0.000095 | 20.52 | 59.17 | 9.86 | 249.66 | 41.61 |
| Container Apps, vCPU: (1.5 x h x 3600 - 180000) x 0.000024 | 3.46 | 18.10 | 18.10 | 90.29 | 90.29 |
| Container Apps, memory: (3 x h x 3600 - 360000) x 0.000003 | 0.86 | 4.53 | 4.53 | 22.57 | 22.57 |
| Event Hubs: 730 x 0.03 (Standard) or 730 x 1.336 (Premium) | 21.90 | 21.90 | 21.90 | 975.28 | 975.28 |
| PostgreSQL compute: h x 0.0199 (B1ms) or 730 x 0.187 (D2ds_v5) | 1.19 | 14.53 | 14.53 | 136.51 | 136.51 |
| PostgreSQL storage: 32 x 0.1369 | 4.38 | 4.38 | 4.38 | 4.38 | 4.38 |
| **Total with A100 (bf16)** | **180.40** | **491.92** | **134.85** | **3037.09** | **1530.37** |
| **Total with T4 (fp16)** | **52.31** | **122.60** | **73.29** | **1478.69** | **1270.64** |

Totals are computed unrounded, so a column can differ from its rounded lines by 0.01.
The Container Apps lines use the scenario hours of the three apps in the batch columns too (upper bound).

West Europe, T4 only (A100 is not offered there), same assumptions, USD per month: demo 54.04, business hours 131.65, business batch 82.35, production 1542.08, production batch 1334.03.
It differs by the vCPU and memory rates (0.000034 and 0.000004) and the D2ds_v5 rate (0.212).

Sensitivities, not in the totals:

- **`Environment Management Hour`**, 0.10 per hour, effective 2026-11-01: 730 x 0.10 = 73.00 a month if every environment pays it.
  The [billing page][aca-billing] ties a "Dedicated Plan Management" charge to private endpoints and planned maintenance, and does not mention this meter `*(unverified)*`.
- **Event Hubs `Standard Kafka Endpoint`**, 0.09 per hour (West Europe and the Global meter): 730 x 0.09 = 65.70 a month if billed.
  No such meter was returned for Sweden Central, and whether the endpoint is charged is not documented on the pages read `*(unverified)*`.
- **vCPU and memory on GPU replicas** at the active rates: an A100 profile (24 vCPU, 220 GiB) adds 0.001236 per second, 4.45 per hour, taking an A100 hour from 2.48 to 6.93.
  A T4 profile (8 vCPU, 56 GiB) adds 1.30 per hour, from 0.34 to 1.64 (Sweden Central rates, free grants ignored); the sizes are the ends of the documented ranges `*(unverified)*`.
- Event Hubs dominates production: Premium is 975.28 of 1478.69 (66 percent) with a T4, against 21.90 for Standard.
  With A100 the GPU is 148.61 of 180.40 (82 percent) of the demo total and 1808.06 of 3037.09 (60 percent) of production.

<a id="hosted-api-cost"></a>
### Hosted API cost and break-even

Checked 2026-11. The GPU lines above (A100 24/7 1808.06, T4 24/7 249.66, batch A100 301.34, batch T4 41.61) are the self-hosted cost; this section is the alternative.

- **Microsoft-Decision-1.1 price.** `Decision 1.1 DZ 1M Tokens` (`DataZoneStandard`, the EU recommendation) is $0.05 per 1M tokens in Sweden Central and West Europe; `Decision 1.1 Gl 1M Tokens` (`GlobalStandard`, may be processed in any supported Azure region) is $0.042 per 1M.
  Source: [Azure Retail Prices API](https://prices.azure.com/api/retail/prices) with the filter `contains(meterName,'Decision 1.1') and (armRegionName eq 'swedencentral' or armRegionName eq 'westeurope')`, checked 2026-11-20: productName "Microsoft Decision Models", service "Foundry Models", type `Consumption`, effective 2026-11-01, the same price in both regions; pricing page: [Foundry Models](https://azure.microsoft.com/pricing/details/ai-foundry-models/microsoft/).
  The Azure pricing MCP tool failed on this product family (it needs a SKU name and a deserialization error was seen on a service-family filter), so the public API was queried directly.
  The meter is a single "1M Tokens" meter: whether it charges input tokens only is not stated for 1.1 `*(unverified)*`.
  The judge page says "with Microsoft-Decision-1, you pay for input tokens only", which is about Decision-1 ([judge page](https://learn.microsoft.com/azure/foundry/observability/how-to/decision-model-judge)).
- **Secondary prices from OpenRouter**, as listed 2026-11, `*(unverified)*` (detail pages returned 404 to automated fetch): `elephant-1` $0.035 per million input tokens, `liquid/d1.2-ultra` $0.042, output $0 for both ([Decisions API guide](https://openrouter.ai/docs/guides/features/decisions) for the API).
- Assumption: one request per ticket with all three questions, 600 input tokens `*(unverified)*` (plain text: the measured median is 431 for Elephant-1 in docs/model-comparison.md; 600 is a round upper figure, not measured), API side at a 30-day month; the GPU lines above use 730 h a month, so the break-evens mix both.

| Price, per month | Per ticket | 300 per day (9,000) | 1 per second (2,592,000) |
|---|---|---|---|
| Decision-1.1 `DataZoneStandard` $0.05/M | 600 x 0.05 / 1,000,000 = $0.00003 | 9,000 x 0.00003 = $0.27 | 2,592,000 x 0.00003 = $77.76 |
| Decision-1.1 `GlobalStandard` $0.042/M | 600 x 0.042 / 1,000,000 = $0.0000252 | $0.23 | $65.32 |
| OpenRouter elephant-1 $0.035/M `*(unverified)*` | 600 x 0.035 / 1,000,000 = $0.000021 | $0.19 | $54.43 |
| OpenRouter liquid/d1.2-ultra $0.042/M `*(unverified)*` | 600 x 0.042 / 1,000,000 = $0.000025 | $0.23 | $65.32 |

Break-even against each GPU line alone (Event Hubs, PostgreSQL and the rest are paid in both variants), at the `DataZoneStandard` price, $0.00003 per ticket:

| GPU line | Tickets per month | Sustained per second |
|---|---|---|
| A100 24/7, 1808.06 | 1808.06 / 0.00003 = 60.27 million | 60,270,000 / 2,592,000 = 23.3 |
| T4 24/7, 249.66 | 249.66 / 0.00003 = 8.32 million | 8,320,000 / 2,592,000 = 3.2 |
| A100 batch, 301.34 | 301.34 / 0.00003 = 10.04 million | 10,040,000 / 2,592,000 = 3.9 |
| T4 batch, 41.61 | 41.61 / 0.00003 = 1.39 million | 1,390,000 / 2,592,000 = 0.54 |

- Below those volumes the hosted API is cheaper. This demo, 9,000 tickets a month, is below even the T4 batch break-even.
- That one replica can serve the break-even rate was not measured (Basal at 3 calls per ticket): the GPU line is the cost only up to its capacity `*(unverified)*`.
- At 431 tokens each break-even is 1.39 times higher (600 / 431). With `GlobalStandard` at $0.042 each is 1.19 times higher (0.05 / 0.042).

<a id="cost-levers"></a>
## Cost levers

- **Hosted decision API instead of a GPU (path E).**
  The first lever: it removes the GPU line (A100 1808.06 at 24/7, 301.34 in batch mode) and its cold start; `DataZoneStandard` is about 78 a month at 1 ticket a second (see [hosted API cost](#hosted-api-cost)).
  It needs a decision-API client.
- **GPU only in working hours.**
  Business hours cut the A100 line from 1808.06 to 428.49; scale-to-zero needs a rule that is quiet outside those hours (see [batch mode](#batch-mode-on-azure)).
- **Batch mode.**
  Hourly windows of about 10 GPU minutes cost 71.41 (business hours) or 301.34 (24/7) for an A100, against 428.49 and 1808.06.
  The price is latency: urgent tickets wait up to an hour, and `MAX_WAIT_MS` and classifier concurrency must change.
- **T4 instead of A100:** 0.342 against 2.4768 per GPU hour, at the price of fp16 and a new calibration (README.md#recalibration).
- **One Basal service for several apps**, because GPU replicas are not shared between apps ([GPU overview][aca-gpu]).
- **Existing Kafka or a cheaper broker.**
  Event Hubs Standard at 21.90 a month is the cheapest Kafka tier found; an existing namespace or Kafka cluster removes the line, within the 10-event-hub limit.
- **Path C, billed per token.**
  Azure OpenAI in Foundry with `top_logprobs` ([README.md](README.md#model-choice)) has no GPU line and no cold start.
  Its token price was not queried `*(unverified)*`, and it needs its own calibration.

<a id="risks"></a>
## Risks and gotchas

- **Hosted API: data leaves the pipeline.** Ticket text goes to the Foundry resource; with `DataZoneStandard` it stays in the EU data zone, which is wider than one region. Settle retention and terms first `*(unverified)*`, and pseudonymise where possible.
- **Hosted API: the provider can replace the model.** The deployment pins model version `1`; re-run the report (or your own labelled set) when the version changes.
- **Hosted API: 429.** Foundry documents 429 for an exceeded deployment rate limit, with retry and backoff or a quota request ([how-to](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)); tickets wait in Kafka meanwhile.
- **Hosted API: prompt injection with a confident model.** A sure model is also sure when wrong: elephant-1 routed the adversarial `t055` to `orders.return` with 0.94 ([model comparison](../model-comparison.md); in-sample, 4 tickets). Microsoft's page warns that scores depend on wording and option order.

- **GPU:** undocumented cold start, quota before the demo, changing driver and CUDA stack; see [Basal on GPU](#basal-on-gpu).
  The classifier already waits and retries while Basal is down (README, 1 s up to 30 s, 15 min limit), so tickets wait in Kafka.
- **Event Hubs:** limits, offset reset and client timeouts; see [Event Hubs](#event-hubs) and [code changes](#code-changes).
- **Authorization:** only assignment required, `allowedPrincipals`, or a principal or role check on the `GET` routes closes reads of ticket text; an allow-list of client ids covers only machine clients; see [api authentication](#api-authentication).
  Test `POST /feedback` with and without a token before the demo, because the browser versus native split is unverified.
- **No scale rule means no restart** ([scale rules][aca-scale]); **billing meters** in the sensitivities need a check in Cost Management on the first bill.
- **Recalibration:** everything in [README.md#recalibration](README.md#recalibration) applies; the 55-ticket numbers do not carry over to bf16 on an A100 or fp16 on a T4.

[eh-kafka]: https://learn.microsoft.com/azure/event-hubs/azure-event-hubs-apache-kafka-overview
[eh-quotas]: https://learn.microsoft.com/azure/event-hubs/event-hubs-quotas
[eh-migrate]: https://learn.microsoft.com/azure/event-hubs/apache-kafka-migration-guide
[eh-props]: https://learn.microsoft.com/azure/event-hubs/configure-event-hub-properties
[eh-cli]: https://learn.microsoft.com/cli/azure/eventhubs/eventhub?view=azure-cli-latest
[eh-monitor]: https://learn.microsoft.com/azure/event-hubs/monitor-event-hubs-reference
[eh-monitor-logs]: https://learn.microsoft.com/azure/event-hubs/monitor-event-hubs
[eh-trouble]: https://learn.microsoft.com/azure/event-hubs/apache-kafka-troubleshooting-guide
[eh-config]: https://learn.microsoft.com/azure/event-hubs/apache-kafka-configurations
[eh-auth-app]: https://learn.microsoft.com/azure/event-hubs/authenticate-application
[eh-mi]: https://learn.microsoft.com/azure/event-hubs/authenticate-managed-identity
[aca-env]: https://learn.microsoft.com/azure/container-apps/environment
[aca-jobs]: https://learn.microsoft.com/azure/container-apps/jobs
[aca-auth]: https://learn.microsoft.com/azure/container-apps/authentication
[aca-entra]: https://learn.microsoft.com/azure/container-apps/authentication-entra
[aca-authconfigs]: https://learn.microsoft.com/azure/templates/microsoft.app/2025-07-01/containerapps/authconfigs
[aca-authconfigs-v1]: https://learn.microsoft.com/azure/templates/microsoft.app/2022-10-01/containerapps/authconfigs
[aca-authconfigs-latest]: https://learn.microsoft.com/azure/templates/microsoft.app/containerapps/authconfigs
[aca-cli-auth]: https://learn.microsoft.com/cli/azure/containerapp/auth?view=azure-cli-latest
[aca-mcp-auth]: https://learn.microsoft.com/azure/container-apps/mcp-authentication
[aca-scale]: https://learn.microsoft.com/azure/container-apps/scale-app
[aca-connect]: https://learn.microsoft.com/azure/container-apps/connect-apps
[aca-ingress]: https://learn.microsoft.com/azure/container-apps/ingress-overview
[aca-secrets]: https://learn.microsoft.com/azure/container-apps/manage-secrets
[aca-gpu]: https://learn.microsoft.com/azure/container-apps/gpu-serverless-overview
[aca-gpu-types]: https://learn.microsoft.com/azure/container-apps/gpu-types
[aca-profiles]: https://learn.microsoft.com/azure/container-apps/workload-profiles-overview
[aca-cold]: https://learn.microsoft.com/azure/container-apps/cold-start
[aca-billing]: https://learn.microsoft.com/azure/container-apps/billing
[entra-assign]: https://learn.microsoft.com/entra/identity-platform/howto-restrict-your-app-to-a-set-of-users
[aad-authz]: https://learn.microsoft.com/azure/app-service/configure-authentication-provider-aad#authorize-requests
[aad-authz-foundry]: https://learn.microsoft.com/azure/app-service/configure-authentication-ai-foundry-openapi-tool#configure-microsoft-entra-authentication-for-your-app
[user-identities]: https://learn.microsoft.com/azure/app-service/configure-authentication-user-identities
[pg-versions]: https://learn.microsoft.com/azure/postgresql/configure-maintain/concepts-supported-versions
[pg-stop]: https://learn.microsoft.com/azure/postgresql/configure-maintain/how-to-stop-server
[pg-backup]: https://learn.microsoft.com/azure/postgresql/backup-restore/concepts-backup-restore#frequently-asked-questions
[foundry-mc]: https://learn.microsoft.com/azure/foundry/concepts/managed-compute-overview
[foundry-deploy]: https://learn.microsoft.com/azure/foundry/concepts/deployments-overview#managed-compute-deployment
[foundry-hf]: https://learn.microsoft.com/azure/foundry-classic/how-to/deploy-models-managed-hugging-face
[foundry-cost]: https://learn.microsoft.com/azure/foundry/fine-tuning/cost-management
[keda-kafka]: https://keda.sh/docs/2.21/scalers/apache-kafka/
[keda-cron]: https://keda.sh/docs/2.21/scalers/cron/
[keda-spec]: https://keda.sh/docs/2.21/reference/scaledobject-spec/
[p-aca]: https://azure.microsoft.com/pricing/details/container-apps/
[p-eh]: https://azure.microsoft.com/pricing/details/event-hubs/
[p-foundry]: https://azure.microsoft.com/pricing/details/ai-foundry-models/aoai/
