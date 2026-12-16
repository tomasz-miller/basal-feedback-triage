# Running the feedback processor in the cloud

Verified against vendor documentation in 2026-11.
Anything the sources did not confirm is marked `*(unverified)*`.

Files:

- [aws.md](aws.md): AWS (ECS on EC2 GPU, MSK, RDS).
- [azure.md](azure.md): Azure (Container Apps serverless GPU, Event Hubs, PostgreSQL flexible server).
- [on-prem.md](on-prem.md): Linux + GPU with vLLM, or a Mac with LM Studio.
- [../model-comparison.md](../model-comparison.md): Basal and Elephant-1 on the same 55 tickets.

<a id="how-to-read-this"></a>
## How to read this

The demo in [`../../README.md`](../../README.md) is a Fastify api, Kafka (Redpanda), a classifier that asks the local model Basal through LM Studio, a router, team topics and Postgres.
These documents describe what changes when the same pipeline runs on AWS, Azure or on-prem.
This page holds what all targets share: [model choice](#model-choice), [languages](#languages) and [common changes](#common-changes).
The AWS, Azure and on-prem pages link back here and only describe what is specific to each platform.
The pipeline never reads generated text, only the probabilities of the first answer token.
So the one hard requirement on any model path is a confidence signal that can be calibrated.

<a id="model-choice"></a>
## Model choice

Basal is a Llama-architecture decision model (`LlamaForCausalLM`, 4.76 B parameters, Polish and English): [Remek/basal-2.0-4.5B](https://hf.co/Remek/basal-2.0-4.5B).
The demo runs it as MLX 8-bit in LM Studio.
The classifier needs `top_logprobs` of the first token after an assistant prefill (`src/basal/transport/lmstudio.ts:91-103`).
Path E replaces the model with a hosted decision API; paths A to D keep or replace Basal on infrastructure we run or on a managed host.
Five ways to get a decision in the cloud (notes below the table):

| Path | What runs where | Confidence signal | Calibration | Ops effort | Cost shape | Verified? |
|---|---|---|---|---|---|---|
| A. Basal bf16 on vLLM in a GPU container (reference) | Our vLLM image on a GPU, e.g. [Container Apps serverless GPU][r1] | `top_logprobs` ([vLLM][r2]) | Redo for bf16 or fp16 (A1, A2) | Own image, GPU quota, cold start | GPU billed per second, scales to zero (A3); AWS options (A4) | Hosting and API: yes. Basal on vLLM: `*(unverified)*` |
| B. Basal on a managed model host | AWS Bedrock Custom Model Import; Azure Foundry managed compute (B1) | AWS: sampled-token logprobs only (B2). Azure: `*(unverified)*` | Redo on the host's numerics | Low: no GPU or runtime to run | AWS per model copy; Azure per accelerator-hour (B3) | AWS import of Basal: `*(unverified)*` (B4). Azure logprobs: `*(unverified)*` |
| C. General LLM API with logprobs | Azure OpenAI in Foundry; Bedrock Converse with Claude or Nova | Azure: `top_logprobs` 0 to 20 ([reference][r3], C2). Bedrock: `*(unverified)*` (C3) | None shipped: calibrate on our own tickets | Least infrastructure, most calibration work (C1) | Per token: `*(unverified)*` | Azure parameters: yes. Bedrock logprobs: `*(unverified)*` |
| E. Hosted decision API (recommended default) | Azure Foundry `Microsoft-Decision-1.1`; OpenRouter or Baseten `elephant-1`, Liquid `d1.2` (E1) | The API returns a probability per option (`choice`, `score`, `noul`); no logprobs (E2) | Calibrated by the vendor (Microsoft: strongest on familiar task types); thresholds still chosen on our own labelled tickets (E3) | Least: no GPU, no image, no cold start; needs a new client (E4) | Per 1M tokens, no GPU line (E5) | Foundry: yes (E1). AWS: no Bedrock decision model found (E6). OpenRouter prices and retention: `*(unverified)*` (E7) |
| D. Managed classifier service | AWS Comprehend custom classification; Azure custom text classification | A confidence score per class (D1) | Vendor score: measure it | Labels and retraining; replaces Basal (D2) | Comprehend: endpoint billed per second. Azure: `*(unverified)*` | Scores: yes. Azure retires it 2029-03-31 (D3) |

### Notes on the matrix

Path A:

- A1. Prefill uses vLLM `continue_final_message`; see [common changes](#common-changes).
- A2. Calibration is covered in "Recalibration" below.
- A3. Azure serverless GPUs: [per-second billing with scale down to zero](https://learn.microsoft.com/azure/container-apps/gpu-serverless-overview), T4 16 GB or A100 80 GB ([specs](https://learn.microsoft.com/azure/container-apps/gpu-types)).
- A4. AWS GPU container options (ECS on EC2 G6, SageMaker) are researched in [aws.md](aws.md#basal-on-gpu).

Path B:

- B1. AWS: [Custom Model Import](https://docs.aws.amazon.com/bedrock/latest/userguide/model-customization-import-model.html) supports Llama, Mistral and Qwen architectures, and eu-central-1.
- B1. Azure: [managed compute](https://learn.microsoft.com/azure/foundry/concepts/deployments-overview#managed-compute-deployment) runs vLLM, SGLang or NIM on A100, H100 or MI300X.
- B1. Azure: the [deployments overview](https://learn.microsoft.com/azure/foundry/concepts/deployments-overview) says managed compute hosts "open-source and custom-weight models".
- B1. The [managed compute overview](https://learn.microsoft.com/azure/foundry/concepts/managed-compute-overview) and [how-to](https://learn.microsoft.com/azure/foundry/how-to/deploy-models-managed) describe deployment from the Hugging Face Collection only.
- B1. Custom weights appear only as LoRA adapters (preview) on a compatible base model ([managed compute overview](https://learn.microsoft.com/azure/foundry/concepts/managed-compute-overview#serve-fine-tuned-lora-adapters-preview)).
- B1. No upload path for Basal's own weights is described, so whether Basal can be deployed there is `*(unverified)*`.
- B1. Foundry (classic) can deploy Hugging Face Hub models with limits ([Hugging Face deployment](https://learn.microsoft.com/azure/foundry-classic/how-to/deploy-models-managed-hugging-face)); see [azure.md](azure.md#basal-on-gpu).
- B2. `return_logprobs` exists since 2025-07-31, but the documented example returns the log probability of the generated token and of prompt tokens, not a top-k list ([AWS blog][r4]).
- B2. It is not a drop-in for `top_logprobs`.
- B3. AWS bills per active model copy in 5-minute windows and scales to zero after 5 idle minutes ([AWS blog](https://aws.amazon.com/blogs/machine-learning/deploy-qwen-models-with-amazon-bedrock-custom-model-import/)).
- B3. Azure managed compute is [billed hourly per accelerator](https://learn.microsoft.com/azure/foundry/concepts/managed-compute-overview#billing,-quota,-and-deployment-scopes).
- B4. Llama is a supported architecture, but Basal has `attention_bias: true` and `mlp_bias: true` (read from the `config.json` of a local copy of the MLX 8-bit model, not a file in this repo; the upstream model is [Remek/basal-2.0-4.5B](https://hf.co/Remek/basal-2.0-4.5B) on Hugging Face, and its own `config.json` was not re-checked `*(unverified)*`).
- B4. The docs do not say whether that imports.

Path C:

- C1. We also lose the typed-question format Basal was trained on.
- C2. Azure: the [reasoning page](https://learn.microsoft.com/azure/foundry/openai/how-to/reasoning) lists `logprobs` and `top_logprobs` as unsupported for reasoning models other than GPT-6 Astra.
- C2. The same page's GPT-6 table marks `logprobs` as supported for all listed GPT-6 models, which conflicts with that sentence for the other GPT-6 models.
- C2. Check the per-model table before choosing a reasoning model `*(unverified)*`.
- C3. Bedrock: the base Converse `inferenceConfig` has only `maxTokens`, `stopSequences`, `temperature` and `topP` ([Converse](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html)).
- C3. Logprobs through model-specific fields for Claude or Nova were not confirmed.

Path E:

- E1. Microsoft-Decision-1.1 is generally available in Foundry; the decision API is `<endpoint>/providers/microsoft/v1/systemone` with question types `noul`, `choice` and `score`, Entra ID or an API key, deployment types `DataZoneStandard` in selected regions and `GlobalStandard`, model version `1` ([how-to](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)).
- E1. `DataZoneStandard` lists these EU regions for it: `francecentral`, `germanywestcentral`, `italynorth`, `polandcentral`, `spaincentral`, `swedencentral`, `westeurope` ([region availability](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability)).
  That table marks `GlobalStandard` as not available (`-`) for it in its Asia Pacific and Middle East and Africa columns.
- E1. OpenRouter documents a Decisions API, `POST /api/alpha/decisions`, with models `typesafe/jev-1.14`, `cloudflare/clef-flash`, `inception/mercury-decide` and `liquid/d1.2` (and `d1.2-ultra`) ([OpenRouter](https://openrouter.ai/docs/guides/features/decisions)).
  That page does not mention `elephant-1` or a `/v1/systemone` path; `elephant-1` and `/api/v1/systemone` on OpenRouter are `*(unverified)*`.
- E1. [elephant-1](https://hf.co/baselabs/elephant-1) is a 9B model (Qwen3.5-9B base, MIT licence, English only, 16,384 tokens maximum sequence) that returns a probability for every option; its card says Baseten Model APIs run it with zero data retention by default.
  The same card says it was free on Baseten for one week ending 2026-10-27, so its price there now is `*(unverified)*`.
- E2. The decision API has no `top_logprobs` readout; the answer already carries the probabilities (the same shape as `basal-serve`'s `/v1/systemone`, see [why Basal](#why-basal)).
- E3. Microsoft's page says to validate the model on representative data and to set confidence thresholds from the cost of false positives and negatives.
  Our 55-ticket numbers do not carry over: [model comparison](../model-comparison.md) shows a confident hosted-style model can also be confidently wrong (`t055`).
- E4. The pipeline talks only to LM Studio through token logprobs (`src/basal/types.ts:143` `Transport`).
  A decision-API client is a required code change for path E and is a separate ticket (see [common changes](#common-changes)).
- E5. Microsoft's judge page says that with Microsoft-Decision-1 you pay for input tokens only ([judge page](https://learn.microsoft.com/azure/foundry/observability/how-to/decision-model-judge)); that page is about Decision-1, and the same billing for Decision-1.1 is `*(unverified)*`.
  Prices and a break-even against a GPU are in [aws.md](aws.md#hosted-api-cost) and [azure.md](azure.md#hosted-api-cost); the Decision-1.1 price is from the Azure Retail Prices API.
- E6. A search of the AWS documentation found no decision model hosted in Bedrock; on 2026-11-23 `bedrock ListFoundationModels` returned 59 models in eu-central-1 and 128 in us-east-1, none a decision model (no Microsoft, Elephant or Basal entries). Bedrock Marketplace was not checked `*(unverified)*` ([API example](https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock_example_bedrock_ListFoundationModels_section.html)).
  The only mentions are Jev (hosted by TypeSafe) and Strands Decider (open source, 2 B) as judges in AgentCore Evaluations ([AWS blog](https://aws.amazon.com/blogs/machine-learning/use-decision-models-with-amazon-bedrock-agentcore-evaluations/)).
  On AWS, path E therefore means an external API (OpenRouter or Baseten), or Foundry across clouds.
- E7. Retention, region and the data processing agreement of OpenRouter and its providers were not confirmed `*(unverified)*`.

Path D:

- D1. Azure returns a score between 0 and 1 ([Azure](https://learn.microsoft.com/azure/foundry/responsible-ai/language-service/custom-text-classification-characteristics-and-limitations#general-guidelines-to-understand-and-improve-performance)).
- D1. Comprehend returns a confidence score ([AWS blog](https://aws.amazon.com/blogs/machine-learning/active-learning-workflow-for-amazon-comprehend-custom-classification-part-2/)).
- D2. Frustration and urgency questions would each need their own classifier.
- D2. Comprehend [bills the endpoint per second, 60 s minimum, until it is deleted](https://aws.amazon.com/blogs/machine-learning/detect-email-phishing-attempts-using-amazon-comprehend/).
- D3. Azure custom text classification [retires on 2029-03-31](https://learn.microsoft.com/azure/ai-services/language-service/custom-text-classification/overview).
- D3. Comprehend custom classification is not in the list of features moving to maintenance; that list is Topic Modeling, Event Detection and Prompt Safety ([AWS](https://aws.amazon.com/about-aws/whats-new/2026/03/aws-service-availability/)).

<a id="recommendation"></a>
### Recommendation

**Use a hosted decision API (path E) by default.**
It has no GPU line, image or cold start; the deployment has a rate limit and quota (429, see [azure.md](azure.md#risks)).
The model is calibrated by its vendor (Microsoft: strongest on familiar task types).
On Azure that is `Microsoft-Decision-1.1` in `DataZoneStandard` in the EU; on AWS an external API, because no Bedrock decision model was found (E6).

**Self-host a model only when one of these applies**, strongest reason first:

1. **Customer data must not leave for an external provider.** Then run Basal on a GPU (path A; [aws.md](aws.md#basal-on-gpu), [azure.md](azure.md#basal-on-gpu)) or on a Mac with LM Studio ([on-prem.md](on-prem.md)).
2. **Language.** elephant-1 is English only; Microsoft-Decision-1.1 languages are not stated in the documentation `*(unverified)*`. Basal covers Polish and English (see [Languages](#languages)).
3. **Very high volume.** A GPU costs the same at any volume up to its throughput (not measured here `*(unverified)*`), an API per ticket. The break-even is in [aws.md](aws.md#hosted-api-cost) and [azure.md](azure.md#hosted-api-cost); below it the API is cheaper.
4. **Control over model version and calibration.** A hosted model can be replaced by the provider; pin the version, or own the weights and the calibration file.

Path A is the self-hosted reference: it is the only path where Basal keeps its first-token `top_logprobs` readout and prefill unchanged, and vLLM documents both.
Path B removes GPU operations once logprobs are confirmed: AWS returns a sampled-token logprob, Azure is `*(unverified)*`.
Path C is the fallback when the model must change language and no decision API covers it (see [Languages](#languages)).
Path D drops the decision model and is a different product.

<a id="why-basal"></a>
### Why Basal (when we do run a model ourselves)

- **Latest text version: Basal 2.0.** Mini 1.5B, 4.5B ("main model", best balance of accuracy and speed) and max 11B ([basal-2.0-max card](https://hf.co/Remek/basal-2.0-max)).
  `basal-omni-2.0-mini` is a preview only and says the final version may differ ([card](https://hf.co/Remek/basal-omni-2.0-mini-preview)).
- **4.5B is the choice here.** It is the model this repo is built and measured on, it covers Polish and English, and it runs on a laptop: [MLX 8-bit](https://hf.co/Remek/basal-2.0-4.5B-MLX-8bit) ships `CALIBRATION.mlx.json`.
  The licence is Apache-2.0 ([card](https://hf.co/Remek/basal-2.0-4.5B)).
- **`basal-2.0-max` (11B) was not tested here.**
- **Basal 2.0 is not available as a hosted API** `*(unverified)*`; an older version on Featherless was the only hosted one found.
- **`basal-serve` also exposes `/v1/systemone`** ([card](https://hf.co/Remek/basal-2.0-max)), so one decision-API client (path and `model` field set per provider) works for a self-hosted Basal on a GPU as well as for the hosted APIs.
- **Measured against elephant-1:** [model comparison](../model-comparison.md). On the 55 tickets Basal got 49 right against 51 and was sure about fewer of them (19 against 36 auto-routed at 0.9); in-sample, so no ranking.

<a id="recalibration"></a>
### Recalibration

Every path other than MLX needs recalibration.

- The thresholds in the demo come from the author's MLX certificate and our in-sample choice of 0.9.
- bf16 has different thresholds: `choice` 0.932 against 0.9767 (from the upstream Basal demo repository's recalibration notes, a local measurement that is not published or linked here `*(unverified)*`).
- The 55-ticket numbers (`README.md:100-108`) were measured on MLX, and the 0.9 threshold was chosen on the same data (in-sample). They do not carry over.
- The [NVIDIA T4 page](https://www.nvidia.com/en-us/data-center/tesla-t4/) lists FP32, FP16, INT8 and INT4 and no BF16, so a T4 means fp16, a third numeric format.
- The [CUDA guide](https://docs.nvidia.com/cuda/cuda-programming-guide/05-appendices/compute-capabilities.html) marks bfloat16 operations "No" for compute capability 7.x and "Yes" for 8.x.
- That the T4 is compute capability 7.x is not stated on either NVIDIA page `*(unverified)*`.
- Azure documents the T4 as Turing and the A100 as Ampere ([GPU types](https://learn.microsoft.com/azure/container-apps/gpu-types)).
- Basal weights in bf16 take about 9.5 GB (4757.3 M parameters x 2 bytes, [model card](https://hf.co/Remek/basal-2.0-4.5B)) before KV cache.

<a id="languages"></a>
## Languages

Basal is trained on Polish and English; other languages are accepted but their quality is not measured (`README.md:151`, [model card](https://hf.co/Remek/basal-2.0-4.5B): `pl`, `en`).
The hosted decision APIs (path E) change this: [elephant-1](https://hf.co/baselabs/elephant-1) is English only (`language: en` on its card), and the languages of `Microsoft-Decision-1.1` are not stated in its [documentation](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision) `*(unverified)*`.
For Polish tickets the hosted default needs a language check first.
Nordic research (Hugging Face Hub and model cards, 2026-11):

- **No Basal variant for Nordic languages exists on the Hub.**
  Search for `basal-2.0` returns Polish and English models only.
  Mini, 4.5B and max derive from Bielik ([Remek/basal-2.0-4.5B](https://hf.co/Remek/basal-2.0-4.5B)); the omni preview derives from Gemma 4 ([Remek/basal-omni-2.0-mini-preview](https://hf.co/Remek/basal-omni-2.0-mini-preview)).
  The `typed-decisions` tag finds English, Arabic and multilingual models, none Nordic-specific.
- **Nordic base language models exist, with no published calibration.**
  [Viking 7B/13B/33B](https://hf.co/LumiOpen/Viking-7B): Llama architecture, Finnish, English, Danish, Swedish, Norwegian, Icelandic, Apache-2.0.
  [NorMistral 11B](https://hf.co/ltg/normistral-11b-warm): Mistral architecture, Norwegian plus Danish, Swedish, Icelandic, Faroese and Sami, Apache-2.0, not instruction-tuned per its card.
  [GPT-SW3](https://hf.co/AI-Sweden-Models/gpt-sw3-20b): GPT-2 architecture, Swedish, Danish, Norwegian, Icelandic, English, licence `other` on most sizes.
  [Llama-Poro-2](https://hf.co/LumiOpen/Llama-Poro-2-8B-Instruct): Finnish and English.
  Logprobs come from the serving runtime, so vLLM gives them for any of these.
  The cards document no calibration or decision-task evaluation `*(unverified)*`.
- **Closest to a calibrated Nordic decision model: Laya Multilingual.**
  [convaiinnovations/laya-multilingual](https://hf.co/convaiinnovations/laya-multilingual) is a 322 M-parameter encoder that answers typed questions with probabilities in one forward pass.
  It lists `sv`, `da`, `nb`, `fi` and `is` among 50+ languages.
  Its card says it ships uncalibrated and is "systematically over-confident"; refitting one temperature on held-out data moved mean ECE from 0.314 to 0.106.
  It also says it is near chance on typed-decisions zero-shot.
  Per-language Nordic accuracy is not in the part of the card read `*(unverified)*`.
  It is not a Basal replacement without our own labelled data.
- **Fallback that works today:** an LLM that returns logprobs (a Nordic model above on vLLM, or Azure OpenAI as path C) plus our own calibration on labelled tickets in the target language.
  The threshold is chosen on held-out data, not in-sample.
  Cost: a labelled set per language, and the typed-question format with prefill must be re-validated, because Basal was trained on it and these models were not.

<a id="common-changes"></a>
## Changes every target needs

The demo is a single-broker, single-node, no-auth stack.
These changes apply on AWS, Azure and on-prem.

- **TLS and SASL for Kafka.**
  - `createPublisher` and `createGroupConsumer` pass only `bootstrapBrokers` (`src/kafka.ts:17-26`, `src/kafka.ts:48-53`), and `KAFKA_BROKERS` is host:port only (`src/config.ts`).
  - The client has `tls` and `sasl` options, with PLAIN, SCRAM-SHA-256/512 and OAUTHBEARER; the option enum also lists GSSAPI (`node_modules/@platformatic/kafka/dist/clients/base/options.d.ts:125-145`, `.../dist/protocol/sasl/`).
  - Event Hubs needs `SASL_SSL`, mechanism PLAIN, username `$ConnectionString`, port 9093 ([Azure](https://learn.microsoft.com/azure/event-hubs/azure-event-hubs-apache-kafka-overview#security-and-authentication)).
  - Event Hubs for Kafka is not supported on the Basic tier ([Azure][r5]); the migration guide recommends Premium for production Kafka workloads ([Azure][r6]).
  - MSK offers IAM, TLS certificate or SASL/SCRAM ([AWS](https://aws.amazon.com/msk/faqs/)); SCRAM maps to the client's mechanisms, MSK IAM through this client is `*(unverified)*`.
- **A decision-API client (required for path E, separate ticket).**
  - Shape: `state` plus typed `questions` in, probabilities out; the path and the `model` field differ per provider and must be configurable: Foundry `<endpoint>/providers/microsoft/v1/systemone` with `model` = the deployment name, OpenRouter `POST /api/alpha/decisions`, `basal-serve` and the elephant `serve.py` `/v1/systemone`.
  - Today the classifier only talks to LM Studio through token logprobs (`src/basal/types.ts:143` `Transport`, `src/classifier/main.ts:26-31`).
  - A decision API returns `choice`, `noul` and `score` answers with probabilities directly; `classify.ts` would consume those instead of reading logprobs.
  - Routing and confidence stay as they are: the category with the highest probability, and that probability.
  - Send the three questions in one request (the `state` is shared); [model comparison](../model-comparison.md) shows the request shape and `run.mjs` a working call.
  - Frustration needs its criteria as a list of levels (the `systemone` shape), not as the Basal option words.
  - Auth is Entra ID or an API key for Foundry ([how-to](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)); the pipeline has no secret for it yet (see secrets below).
  - New recordings for mock mode and a new threshold chosen on our own labelled data, not on the 55 tickets.
- **A new `Transport` for OpenAI-compatible vLLM (self-hosted path A only).**
  - `Transport` is the interface (`src/basal/types.ts:143-147`); the classifier picks `LmStudioTransport` or `MockTransport` at `src/classifier/main.ts:26-31`.
  - The vLLM transport sends the same `/v1/chat/completions` body, with the final assistant message as prefill.
  - `continue_final_message` is a field of the chat completions request, default false, and "the final message in the chat is open-ended" ([vLLM](https://docs.vllm.ai/en/stable/serving/online_serving/openai_compatible_server/)); the transport must send it as true.
  - It cannot be combined with `add_generation_prompt` ([vLLM](https://docs.vllm.ai/en/stable/api/vllm/entrypoints/openai/chat_completion/protocol/)).
  - Models are listed with `GET /v1/models` ([vLLM](https://docs.vllm.ai/en/stable/serving/online_serving/)).
  - The LM Studio transport probes `/api/v0/models` first (`src/basal/transport/lmstudio.ts:57`); vLLM documents only `/v1/models`, so use that.
  - Whether `max_tokens: 1` returns logprobs on vLLM was not confirmed `*(unverified)*`.
- **bf16 (or fp16) calibration and new recordings.**
  - The runtime profile (`topLogprobs: 10`, `maxTokens: 2`, `logprobStep: 0.125`, `src/basal/profiles.ts:38-40`) was measured on LM Studio MLX and must be re-measured on vLLM.
  - Calibration, the certified threshold and the accuracy report must be redone.
  - `fixtures/recordings.json` is keyed by exact prompt; mock mode needs `npm run record` against the new runtime (`README.md`, "Recordings").
- **Schema through a job, not `initdb`.**
  - `db/init.sql` runs only on the first start of an empty volume (`docker-compose.yml:100`, header of `db/init.sql`).
  - RDS and Flexible Server have no such hook.
  - Run it as a one-shot job before the services, like the `topics` service does for Kafka (`docker-compose.yml:52-76`).
- **Authentication in front of the api, Console off.**
  - The api has no auth and relies on a Host allow-list (`src/api/app.ts:84-87`, `ALLOWED_HOSTS` at `docker-compose.yml:20`).
  - `GET /tickets` returns full ticket text (`src/api/app.ts:106`).
  - Put an authenticating gateway in front of the api.
  - The Redpanda Console runs without authentication (`README.md:41`) and is not deployed.
- **Partitions above 1 and classifier concurrency.**
  - Topics are created with replication factor 1 (`-r 1`, `docker-compose.yml:63-64`) and no partition count.
  - The classifier handles one message at a time and commits in order (`src/classifier/main.ts:128-130`).
  - More replicas in one consumer group only help once topics have more than one partition.
  - In-order commit holds per partition (`src/kafka.ts:44`).
  - Event Hubs sets the partition count through the portal or API, not Kafka AdminClient ([Azure](https://learn.microsoft.com/azure/event-hubs/apache-kafka-configurations)).
- **Secrets from a secrets manager.**
  - `DATABASE_URL` embeds the Postgres password with a dev default (`docker-compose.yml:10`, `:94`).
  - Kafka credentials are new secrets.
  - Inject them from the platform's secrets manager, not from compose files or images.
- **Health checks.**
  - Only Redpanda and Postgres have a `healthcheck` (`docker-compose.yml:45`, `:101`).
  - The api, classifier and router have none, and the api has no health route (routes: `POST /feedback` at `src/api/app.ts:91`, `GET /tickets` at `:106`, `GET /` at `:122`).
  - Platform probes need a health route on the api and a liveness signal for the classifier and router.
  - Today they rely on `restart: on-failure` and a non-zero exit (`src/classifier/main.ts:150-154`).

[r1]: https://learn.microsoft.com/azure/container-apps/gpu-serverless-overview
[r2]: https://docs.vllm.ai/en/stable/api/vllm/entrypoints/openai/chat_completion/serving/
[r3]: https://learn.microsoft.com/azure/foundry/openai/reference#chat-completions
[r4]: https://aws.amazon.com/blogs/machine-learning/unlock-model-insights-with-log-probability-support-for-amazon-bedrock-custom-model-import/
[r5]: https://learn.microsoft.com/azure/event-hubs/event-hubs-quickstart-kafka-enabled-event-hubs
[r6]: https://learn.microsoft.com/azure/event-hubs/apache-kafka-migration-guide
