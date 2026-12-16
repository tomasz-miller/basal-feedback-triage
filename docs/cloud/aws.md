# Running the feedback processor on AWS

Verified against AWS documentation and the AWS Price List API in 2026-11, region eu-central-1 (Frankfurt) unless stated.
Anything the sources did not confirm is marked `*(unverified)*`.
Model choice, languages and the changes every target needs are in [README.md](README.md); this page lists only what is specific to AWS.
The recommended model path is path E from the [model-choice matrix](README.md#model-choice): a hosted decision API ([recommended path](#hosted-api)).
The self-hosted reference is path A: Basal bf16 on vLLM in a GPU container, for when customer data must not leave ([rule](README.md#recommendation)).
Prices below were checked in 2026-11; the architecture diagram still shows the self-hosted variant.

<a id="hosted-api"></a>
## Recommended path: hosted decision API

No decision model found in Bedrock: a search of the AWS documentation (2026-11) found only Jev and Strands Decider as judges in [AgentCore Evaluations](https://aws.amazon.com/blogs/machine-learning/use-decision-models-with-amazon-bedrock-agentcore-evaluations/), and on 2026-11-23 `bedrock ListFoundationModels` ([API example](https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock_example_bedrock_ListFoundationModels_section.html)) returned 59 models in eu-central-1 and 128 in us-east-1, none a decision model (no Microsoft, Elephant or Basal entries). Bedrock Marketplace was not checked `*(unverified)*`.
So on AWS path E means an external API that the classifier calls over the internet: OpenRouter ([Decisions API](https://openrouter.ai/docs/guides/features/decisions)) or Baseten ([elephant-1](https://hf.co/baselabs/elephant-1)), or Foundry in Azure ([how-to](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)) across clouds.

```
 VPC, private subnets (no GPU, no model container)
 +------------------------------------------------------------------+
 |  classifier (Fargate) --one request per ticket--> NAT gateway ---+--> external decision API
 |        |                    key from Secrets Manager             |    (HTTPS, /v1/systemone or
 |        v                                                         |     /api/alpha/decisions)
 |  MSK --> router --> team topics         RDS PostgreSQL           |
 +------------------------------------------------------------------+
```

- **Auth.** The provider's API key lives in Secrets Manager and is injected into the classifier container as an environment variable ([ECS secrets as environment variables](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)); it is not in the image or compose file.
  The value is read when the container starts: a rotated key needs a new task or a service update with "Force new deployment" (same page).
  Foundry across clouds: the simplest option is an API key in Secrets Manager. Entra workload identity federation avoids the stored key: an OIDC token from an AWS-side identity provider (for example Amazon Cognito) is exchanged for a Microsoft Entra access token ([Microsoft](https://learn.microsoft.com/azure/architecture/guide/aws/aws-azure-security-solutions#microsoft-entra-id), [concepts](https://learn.microsoft.com/entra/workload-id/workload-identity-federation)); this was not tried for ECS tasks `*(unverified)*`.
- **Network.** The classifier needs outbound HTTPS, so the NAT gateway already in this design carries it; per ticket the traffic is a few KB, far below the vLLM image pull.
- **Data.** Ticket text leaves the VPC. Before choosing a provider, get its data processing agreement, retention and processing region in writing.
  OpenRouter and Baseten retention and region were not confirmed `*(unverified)*`; elephant-1's card says Baseten Model APIs run with zero data retention by default.
  Pseudonymise names, e-mails, phones and addresses before sending where the questions do not need them.
- **Code.** Requires a decision-API client with the path and `model` field set per provider, a separate ticket ([common changes](README.md#common-changes)); the pipeline does not talk to these APIs today.
- **Language.** elephant-1 is English only; Polish tickets need another model or the self-hosted Basal ([languages](README.md#languages)).

<a id="architecture"></a>
## Reference architecture (self-hosted variant)

```
                         Internet
                            |  HTTPS
                  +---------v----------+   OIDC or Cognito login for browsers,
                  |  ALB (public)      |   JWT check for POST /feedback (HTTPS only)
                  +---------+----------+
 VPC, private subnets       |
 +--------------------------v--------------------------------------------------------------+
 |  ECS Fargate services                                                                   |
 |   api --> MSK topics ---------------> classifier -----> MSK topics ---> router          |
 |            feedback.received            |   |            feedback.classified |  |       |
 |                                         |   +--> feedback.dlq                |  +-->    |
 |                                                                  orders.*, human-review |
 |                       Basal (HTTP)      v                                    v          |
 |   ECS on EC2 GPU (g6.xlarge, vLLM) <----+          RDS for PostgreSQL 17 <----+         |
 |   via Service Connect                              (api reads, classifier/router write) |
 |                                                                                         |
 |  One-shot ECS tasks (RunTask): topics, schema, reprocess-dlq                            |
 +-----------------------------------------------------------------------------------------+
  Secrets Manager (DB password, Kafka SCRAM)  ->  injected into tasks at start
  CloudWatch (MSK metrics, ECS logs)          ->  replaces Redpanda Console
```

<a id="component-mapping"></a>
## Component mapping

| Compose service | AWS service | Why | Link |
|---|---|---|---|
| redpanda | Amazon MSK Standard `kafka.t3.small`, 2 brokers, SASL/SCRAM (see [MSK authentication](#msk-authentication)). Production: Express or `kafka.m7g.large` x3 | AWS: T3 is for low-cost development. Serverless is IAM only. | [Broker sizes][msk-sizes], [Broker types][msk-types] |
| topics | One-shot ECS task running a Kafka admin client | Same pattern as the compose `topics` service. MSK also has a topic API documented for Provisioned clusters. | [Create topics][msk-topics], [RunTask][ecs-runtask-api] |
| console | Off. MSK metrics in CloudWatch instead | Console has no auth (README.md:41). Topic-level consumer lag is in the default metric set. | [FAQ][msk-faq], [Consumer lag][msk-lag] |
| postgres | RDS for PostgreSQL 17, Single-AZ for the demo | RDS lists PostgreSQL 13 to 17. Schema through a one-shot task, not `initdb`. | [RDS FAQ][rds-faq], [Billing][rds-billing] |
| api | ECS Fargate service behind an ALB. Browser routes (`GET /`, `GET /tickets`): `authenticate-oidc` or `-cognito`. `POST /feedback`: JWT verification plus an extra claim | Browser login would redirect machine clients. The api stays unauthenticated. | [ALB auth][alb-auth], [JWT][alb-jwt] |
| classifier | ECS Fargate service in private subnets, Service Connect client of the Basal service | Reaches the GPU task by short name; no extra load balancer. | [Service Connect][ecs-sc], [Fargate networking][fargate-net] |
| router | ECS Fargate service in private subnets | Plain container, outbound to MSK and RDS. No model. | [Fargate networking][fargate-net] |
| reprocess-dlq | ECS `RunTask` with a `command` override (`--dry-run`) | One-shot, not a service. `containerOverrides[].command` replaces the container command. | [RunTask][ecs-runtask-api], [ContainerOverride][ecs-override] |
| Basal | ECS on EC2 GPU (`g6.xlarge`, NVIDIA L4, 22888 MiB usable) with vLLM. Alternative: SageMaker endpoint | ECS runs GPU tasks on EC2 container instances. See [Basal on GPU](#basal-on-gpu). | [ECS GPU][ecs-gpu], [G6][ec2-g6] |
| (curiosity) Basal as in the demo | EC2 Mac dedicated host with LM Studio | Same MLX 8-bit model, no recalibration. 24 h minimum per host allocation, $1.476 per host-hour. | [EC2 Mac][ec2-mac], [Mac FAQ][ec2-mac-faq] |

Notes on the table:

- G6 has `g6.xlarge` with 1 GPU, 4 vCPU and 16 GiB memory, sold as 24 GB GPU memory ([EC2 accelerated](https://aws.amazon.com/ec2/instance-types/accelerated-computing/)).
  `DescribeInstanceTypes` reports 22888 MiB (about 22.4 GiB) of GPU memory.
- G6 is offered in Europe (Frankfurt) ([instance types by Region](https://docs.aws.amazon.com/ec2/latest/instancetypes/ec2-instance-regions.html)); MSK Serverless is available there too.
  `get_regional_availability` lists MSK Serverless and RDS for PostgreSQL for eu-central-1.
  `DescribeInstanceTypeOfferings` in eu-central-1 returns `g6.xlarge`, `mac-m4.metal` and `mac2-m2.metal`.
  `DescribeDBEngineVersions` (postgres) in eu-central-1 returns 17.7 to 17.11.
- The Price List API has Frankfurt prices for Standard (`Kafka.t3.small`) and Express broker sizes, so both are offered there.
- Standard clusters take two or three subnets in different AZs in eu-central-1; Express needs three subnets in three AZs and spreads brokers evenly over them ([Create a cluster][msk-create]).
  So the table uses 2 Standard brokers (2 AZs) and 3 Express brokers.
  AWS recommends a replication factor of at least 2 for two-AZ clusters ([AWS](https://docs.aws.amazon.com/whitepapers/latest/big-data-analytics-options/amazon-msk.html)); the topics job must not keep `-r 1`.
- Express sizes: the CDK page lists sizes from `m7g.xlarge`, while the pricing API and the [quota table][msk-quota] list `express.m7g.large` and `express.m8g.large`.
- Why two listener behaviours on the ALB:
  - `authenticate-oidc` and `authenticate-cognito` work only on HTTPS listeners, and `OnUnauthenticatedRequest` defaults to `authenticate`, which redirects an unauthenticated request to the identity provider ([ALB auth][alb-auth], [best practices][alb-best]).
  - `POST /feedback` is called by `npm run replay` and other programs, which cannot log in, so a browser login breaks ingestion.
  - Split the listener rules by path: login for `GET /` and `GET /tickets`, and a JWT verification action for `POST /feedback` ([JWT][alb-jwt]).
  - JWT verification checks the signature (RS256 only), requires `iss` and `exp`, checks `nbf` and `iat` if present, and forwards the token as is; the JWKS endpoint must be public, at most 150 KB and 10 keys ([JWT][alb-jwt]).
  - **Configure an additional claim.** The page lists only those checks, so an issuer that signs tokens for other clients would pass every one of its RS256 tokens unless a claim narrows it (my reading of the page).
    Up to 10 additional claims can be validated, as `string`, space-separated or `string-array` (`AdditionalClaims` with `Name`, `Format`, `Values`, [JWT][alb-jwt]).
    Pick a claim that identifies this API or this client: `client_id`, `aud` or `scope`, whichever the issuer puts in the access token.
    The access token in an AWS example for Cognito client credentials carries `client_id` and `scope` and no `aud`, so use `client_id` or `scope` there ([AWS blog][lattice-blog]).
  - The client gets the token with the OAuth client-credentials grant: for Cognito a `POST` to the user pool `/oauth2/token` with a `Basic` header of client id and secret,
    `grant_type=client_credentials` and a custom scope ([token endpoint][cognito-token]; custom scopes only, [AWS blog][cognito-m2m]).
  - It then sends `Authorization: Bearer <JWT>`: the same AWS example has the client send `authorization: Bearer <JWT>` and the ALB validate it and forward it intact ([AWS blog][lattice-blog]).
    The ALB JWT page itself says only "include the JWT in a request header".
  - `src/scripts/replay.ts:29-31` sends only `content-type` today, so it needs the token fetch and the header.
  - ALB passes the claims in `x-amzn-oidc-*` headers; AWS says to verify the `x-amzn-oidc-data` JWT signature if the app uses it ([News Blog](https://aws.amazon.com/blogs/aws/built-in-authentication-in-alb/)). The api reads none of them today.
- Amazon Cognito user pools are available in eu-central-1 (`get_regional_availability`).
- ECS services can scale to a minimum of 0: for ECS services the minimum `MinCapacity` allowed is 0 ([RegisterScalableTarget][aas-min]).
  AWS "strongly recommends" a value above 0, because scaling policies need CloudWatch data points; use scheduled actions to go to 0 and back.

<a id="msk-authentication"></a>
### MSK authentication

Recommendation: Standard brokers `kafka.t3.small` with SASL/SCRAM for the demo and business-hours scenarios; Express or Standard `kafka.m7g.large` x3 with SASL/SCRAM for production (see [cost](#cost-snapshot)).
Reason: the cheapest Kafka in the cost table, no new dependency, and no client-compatibility test, while MSK IAM through `@platformatic/kafka` is untested.
AWS: "Use T3 brokers for low-cost development if you are testing small to medium streaming workloads" ([broker sizes][msk-sizes]).
AWS also says to "run a proof-of-concept test to determine if T3 brokers are sufficient for production" (same page).
A re:Post article says not to host production clusters on `t3.small` ([re:Post](https://repost.aws/knowledge-center/msk-cluster-healing-state)).
`kafka.t3.small` recommends at most 300 partitions per broker including replicas ([best practices](https://docs.aws.amazon.com/msk/latest/developerguide/bestpractices.html)); 10 topics with one partition each at replication factor 2 are 20 partition replicas across the cluster, 10 per broker.
A Standard cluster cannot move from `M7g.large` to `T3.small` later ([update broker size](https://docs.aws.amazon.com/msk/latest/developerguide/msk-update-broker-type.html)), and cannot change to Express without a new cluster ([broker types][msk-types]).

| | MSK Serverless | Standard or Express brokers |
|---|---|---|
| Client authentication | IAM only ([FAQ][msk-faq]) | IAM, SASL/SCRAM, mutual TLS, plaintext, Kafka ACLs, both types ([broker types][msk-types]) |
| Client change | OAUTHBEARER with a token signer: new dependency `aws-msk-iam-sasl-signer-js` ([IAM clients][msk-iam-clients]) | `sasl` option with SCRAM-SHA-512; client already supports it (README.md#common-changes) |
| Port inside AWS | 9098 (IAM) | 9096 (SCRAM), 9098 (IAM) ([troubleshooting][msk-repost]) |
| Secrets | None: IAM role | Secrets Manager secret per Kafka user ([SCRAM setup][msk-scram]) |
| Authorization | IAM policy | Kafka ACLs, managed separately ([AWS blog][msk-serverless-blog]) |
| Floor cost | Cluster-hour plus partition-hour | Standard: brokers plus provisioned storage. Express: 3 brokers (see [cost](#cost-snapshot)) |

Why not Serverless with IAM:

- It needs the signer package, and adding a dependency needs approval.
- The AWS example uses kafkajs; the OAUTHBEARER message `@platformatic/kafka` builds (`n,,\x01auth=Bearer <token>\x01\x01`, `dist/protocol/sasl/oauth-bearer.js`) was not tested against MSK `*(unverified)*`.
- The client's `token` option accepts a function, so a signer can feed it (`options.d.ts:138-175`).
- Token expiry against the client's re-authentication settings is not documented in the sources read `*(unverified)*`.

When IAM is the better choice: no static credentials, authorization in IAM policy.
Switch to it once the signer is tested with this client.

SCRAM requirements, from [SCRAM setup][msk-scram] and [limitations][msk-scram-lim]:

- Secret name starts with `AmazonMSK_`.
- Secret is encrypted with a customer managed KMS key, not the default key.
- Secret body is JSON `{"username": ..., "password": ...}`.
- MSK supports only SCRAM-SHA-512, up to 1000 users, and up to 10 secrets per `BatchAssociateScramSecret` call.
- Associate it with the cluster through the console or `BatchAssociateScramSecret`.

SCRAM authenticates; Kafka ACLs authorize, and they are not on by default:

- MSK sets `allow.everyone.if.no.acl.found` to true by default, so a topic without ACLs is open to every principal; once a topic has ACLs only the authorized principals reach it ([ACLs][msk-acls]).
  So every SCRAM user can read and write every topic until ACLs exist.
- With SCRAM the username is the ACL principal ([FAQ][msk-faq]).
  The ACL page says MSK configures brokers as super users, so they replicate whether or not `allow.everyone.if.no.acl.found` is set ([ACLs][msk-acls]); that does not hold once `Cluster` ACLs exist on SCRAM clusters (see the replication bullet below).
- One user per service, ACLs per topic: api writes `feedback.received`; classifier reads `feedback.received` and writes `feedback.classified`, `feedback.dlq`, `human-review`; router reads `feedback.classified` and writes `orders.*` and `human-review`.
  The consumer groups need a read ACL too (ACL command syntax and the group resource: [ACLs][msk-acls]; not tested here `*(unverified)*`).
- Create the ACLs in the topics job, with an admin user, through the bootstrap brokers.
- **Restrict who can change ACLs, or the scheme can be bypassed.**
  - By default all users may create or modify ACLs ([re:Post][msk-scram-issues]); a compromised service user could grant itself every topic.
  - In Kafka, creating or deleting ACLs needs `Alter` on the `Cluster` resource, and describing them needs `Describe` on `Cluster` ([Kafka authorization][kafka-acls]).
  - With `allow.everyone.if.no.acl.found` true, a resource with no ACLs is open, so `Cluster` is open until it has an ACL: add `Alter` and `Describe` on `Cluster` for the admin user only, but only after the `User:ANONYMOUS` grant in the next bullet (or in the same step): otherwise replication can break between the two steps.
  - Once `Cluster` has any ACL, every other cluster-level operation (for example `Create`) also needs an explicit ACL for its caller, so grant the admin user all and run the topics job and each service against it before relying on it.
  - That this closes the default on MSK was not tested `*(unverified)*`; also run Kafka commands through the bootstrap brokers, not ZooKeeper ([re:Post][msk-scram-issues]).
- **A `Cluster` ACL can stop replication on a SCRAM cluster. Grant `ANONYMOUS` first, then the admin `Cluster` ACLs above.**
  - The re:Post page says: with SASL/SCRAM on and ACLs on `CLUSTER` with `CLUSTER_ACTION`, brokers get the identity `ANONYMOUS` for inter-broker traffic and replication fails with `ClusterAuthorizationException ... is not authorized` (listener `REPLICATION_SECURE`).
    Its remedy: "you must grant permissions for ALL operations to the ANONYMOUS user" ([re:Post][msk-scram-issues]).
  - The page names `CLUSTER_ACTION`; the admin-only `Alter` and `Describe` ACLs above are also ACLs on `Cluster`, and I infer the same failure applies, because a resource with any ACL stops being open `*(unverified)*`.
  - Grant it as AWS gives it: `kafka-acls.sh ... --add --allow-principal User:ANONYMOUS --operation ALL --cluster` (the page's command uses the ZooKeeper connect string; use the bootstrap brokers instead, as above).
  - That grant also gives `ANONYMOUS` `Alter` on `Cluster`, so unauthenticated client access must stay off; this is my inference, not stated on the page `*(unverified)*`.
  - If the cluster also has a plaintext listener, its inter-broker traffic may also arrive as `ANONYMOUS`; not verified `*(unverified)*`.
  - Check replication after adding the ACLs: under-replicated partitions and broker logs for `ClusterAuthorizationException` (broker logs exist only if log delivery to CloudWatch Logs, S3 or Firehose is configured on the cluster, [BrokerLogs](https://docs.aws.amazon.com/msk/1.0/apireference/clusters-clusterarn-monitoring.html)), in addition to running the topics job and each service.
- **Producer ACLs.**
  - The publisher is not idempotent (`src/kafka.ts:32`), so `Write` on the topic is the ACL a normal produce needs ([Kafka authorization][kafka-acls]).
  - The same table lists `IdempotentWrite` on `Cluster` for an idempotent produce, while the Kafka Connect guide marks that ACL deprecated since 2.8; KIP-679 itself was not read `*(unverified)*`.
    If idempotence is turned on, test the producers with the `Cluster` ACLs in place.
- With IAM access control the setting has no effect and Kafka ACLs do not apply to IAM identities; IAM policies authorize ([IAM access control][msk-iam]).

<a id="basal-on-gpu"></a>
### Basal on GPU: ECS on EC2 versus SageMaker

Self-hosted variant (when customer data must not leave for an external provider; otherwise use the [hosted decision API](#hosted-api)).

| | ECS on EC2 GPU (reference) | SageMaker endpoint |
|---|---|---|
| Runs | Our vLLM image on `g6.xlarge`, GPU requested in the task definition | AWS-provided LMI container (DJL) or our own image |
| Interface to classifier | Plain HTTP inside the VPC; the vLLM `Transport` from common changes works unchanged | `/openai/v1/chat/completions` path with a short-lived SigV4 bearer token; the SageMaker vLLM container is supported ([OpenAI-compatible][sm-openai]) |
| Scale to zero | ECS service desired count 0; the EC2 side needs an ASG with minimum 0 behind a capacity provider; managed scaling from zero instances starts two (see [batch mode](#batch-mode-on-aws)) | Supported with inference components, `MinInstanceCount: 0` |
| Cold start | EC2 launch, full image pull, model load: minutes `*(unverified)*` | "Several minutes", and invocations error meanwhile |
| Quota | G and VT On-Demand vCPUs, default 0 | SageMaker instance quotas `*(unverified)*` |

- ECS GPU: tasks request GPUs in `resourceRequirements` (`type: GPU`) and run on container instances; ECS provides a GPU-optimized AMI ([ECS GPU][ecs-gpu], [GPU task definitions][ecs-gpu-spec]).
  The supported list includes `g6.xlarge`.
- Basal weights in bf16 take about 9.5 GB, about 8.8 GiB ([README.md#recalibration](README.md#recalibration)), so they fit in the 22888 MiB of GPU memory with room for KV cache.
- The classifier (Fargate) reaches the GPU service by short name through ECS Service Connect: it supports `awsvpc`, adds no charge and no load balancer ([Service Connect][ecs-sc], [compatibility][ecs-interconnect]).
  The GPU task must then be an ECS service, not a `RunTask` task; Service Connect support across Fargate and EC2 launch types in one namespace was not confirmed `*(unverified)*`.
  An internal load balancer is the alternative.
  Whether Service Connect's default request timeouts allow a long vLLM call (cold start, batch queue) was not checked `*(unverified)*`: check the `timeout` settings in the Service Connect service configuration before relying on it.
- The L4 is NVIDIA Ada Lovelace ([AWS Compute Blog](https://aws.amazon.com/blogs/compute/build-a-gpu-workstation-for-visual-effects-on-amazon-ec2-part-1-setup/)).
  That Ada has compute capability 8.x, and so bf16 as the CUDA guide lists it for 8.x, is not stated on the AWS pages read `*(unverified)*`; recalibrate in any case.
- SageMaker scale to zero needs an endpoint that hosts inference components and `MinInstanceCount` set to 0; the endpoint "can't respond" until it provisions an instance, which "takes several minutes" ([SageMaker][sm-zero]).
- The OpenAI-compatible path needs a container that implements `/v1/chat/completions`; the SageMaker vLLM container qualifies ([OpenAI-compatible][sm-openai]).
  Whether it passes `continue_final_message` and `top_logprobs` through was not confirmed `*(unverified)*` ([LMI][sm-lmi]).
- The bearer-token generator is documented for the Python SDK only; a Node signer for it was not found `*(unverified)*`.
- ECS on EC2 is the reference because the transport stays plain HTTP and the container is the same image that runs elsewhere.
- Fargate GPU: the ECS GPU docs describe GPUs on EC2 container instances, and Fargate GPU support was not found `*(unverified)*`.
  ECS Managed Instances appears in an AWS fractional-GPU example but was not evaluated `*(unverified)*`.

EC2 Mac (curiosity only):

- Frankfurt offers `mac1`, `mac2-m2` and `mac-m4` families ([instance types by Region](https://docs.aws.amazon.com/ec2/latest/instancetypes/ec2-instance-regions.html)).
  `mac-m4.metal` and `mac2-m2.metal` are Apple silicon with 24 GiB unified memory ([EC2 Mac][ec2-mac]).
- Mac instances run only on Dedicated Hosts with a 24-hour minimum allocation, one instance per host ([Mac FAQ][ec2-mac-faq]).
- The 24 hours start at allocation, not at instance launch ([AWS blog](https://aws.amazon.com/blogs/apn/implementing-macos-build-agents-into-teamcity-using-amazon-ec2-mac-instances/)).
- Running LM Studio headless on EC2 Mac was not confirmed `*(unverified)*`.

<a id="batch-mode-on-aws"></a>
### Batch mode on AWS

Batch mode starts the GPU about hourly, drains the Kafka backlog, then scales it to zero.
Two things set the GPU minutes per window: the EC2 side (below) and the cold start.

- **Documented behaviour of ECS managed scaling** ([managed scaling behavior][ecs-mscaling]):
  - "When a scale-out process is required and there are no currently running container instances, Amazon ECS always scales-out to two instances initially".
  - "Amazon ECS waits 15 minutes after a scale-out process before starting scale-in processes at all times."
  - "CloudWatch scale-in alarms require 15 data points (15 minutes) before the scale-in process for the Auto Scaling group starts."
  - So with managed scaling a window costs at least cold start + drain + 15 minutes per instance: about 27 instance-minutes with one instance (10 + 2 + 15), and more once the second instance is counted (about 42 if it runs 15 minutes).
    Cluster auto scaling also leaves the group's minimum and maximum alone ([re:Post](https://repost.aws/knowledge-center/ecs-instance-count-discrepancy)).
- **Recommended: schedule the Auto Scaling group itself.**
  - Create the capacity provider with managed scaling off; then "the user must manage the scaling of the Auto Scaling group" ([ManagedScaling][ecs-managedscaling-api]).
  - EC2 Auto Scaling scheduled actions change the group's minimum, maximum and desired capacity on a recurring schedule, in UTC by default ([scheduled scaling][asg-sched], [PutScheduledUpdateGroupAction][asg-put]).
    Open: `Recurrence` hourly, `MinSize=1,MaxSize=1,DesiredCapacity=1`.
    Close: a fixed offset later, `MinSize=0,MaxSize=0,DesiredCapacity=0`.
  - `MaxSize=1` also stops a second GPU instance from launching.
  - ECS service scheduled actions (Application Auto Scaling, `ecs:service:DesiredCount`) start and stop the Basal task around it ([ECS scheduled actions][aas-sched], [CLI][aas-cli]):
    `MinCapacity=1,MaxCapacity=1` to open, `0` and `0` to close, a few minutes before the group closes so the task stops cleanly.
    A time zone other than UTC is the `Timezone` field of the API, CLI `--timezone` ([ScheduledAction][aas-tz]).
  - A minimum of 0 is allowed for ECS services, with AWS recommending a value above 0 ([RegisterScalableTarget][aas-min]).
  - The window is a fixed length, not "until the queue is empty": a backlog bigger than the window is cut off until the next hour.
  - Whether this schedule gives a working GPU service (instance registers with the cluster, task placed, model loaded within the window) was not tested `*(unverified)*`.
- **Trigger 2: MSK consumer lag in CloudWatch.**
  - `SumOffsetLag`, `EstimatedMaxTimeLag` and related metrics exist per consumer group ([Consumer lag][msk-lag]).
  - A CloudWatch alarm on the classifier group's lag can drive a step scaling policy on the Basal service; with step scaling you create and manage the alarms ([step scaling][ecs-step]).
    The EC2 side then needs managed scaling or its own alarm on the group, and the 15-minute rules above apply to managed scaling.
    AWS recommends target tracking for metrics that fall as capacity rises; lag does, but target tracking from zero tasks was not checked `*(unverified)*`.
  - Metrics are emitted only while the group is STABLE or EMPTY and are absent if the group is unstable or has no committed offset ([Consumer lag][msk-lag]).
    Keep the classifier running through the window so the group stays STABLE, and expect an empty lag graph on an idle cluster.
  - A threshold on lag size gives batching by size; a threshold of 1 gives on-demand scale-to-zero, not batching.
    Scale-in needs a second alarm for lag 0.
    Whether Express clusters publish the same lag metrics was not checked `*(unverified)*`.
- **Cold start.**
  - EC2 launch, full image pull and model load, minutes, not measured `*(unverified)*`.
  - The cost snapshot assumes a fixed 15-minute window for the recommended schedule: 10 minutes cold start, 2 minutes drain, 3 minutes margin before the close action, all my assumptions `*(unverified)*`.
    EC2 bills per second with a 60-second minimum ([EC2 pricing][ec2-billing]).
  - Managed scaling is a sensitivity: 27 or 42 instance-minutes per window (see [cost snapshot](#cost-snapshot)).
- **`MAX_WAIT_MS` must exceed the window plus cold start.**
  - The classifier compares the ticket's age with `MAX_WAIT_MS` (`src/classifier/handle.ts:188`); the compose default is 900000 (`docker-compose.yml:18`).
  - For an hourly window set it above 3600000 plus the cold start, for example 4500000, or tickets reach `human-review` as `basal_unavailable`.
  - The classifier blocks on one message for up to that long; whether the Kafka client stays in the group meanwhile (heartbeat and poll timeouts, [re:Post][msk-rebalance]) was not tested `*(unverified)*`.
- **Classifier concurrency must go up.**
  It handles one message at a time (`src/classifier/main.ts:128-130`); the drain must fit the window at that rate, which needs measuring `*(unverified)*`.
- **Risk.**
  Priority is known only after classification, so urgent tickets wait up to a full window.

<a id="code-changes"></a>
## Code changes

The common changes are in [README.md#common-changes](README.md#common-changes); only the AWS values differ.

- **Kafka connection.**
  - `tls: {}`, `sasl: { mechanism: 'SCRAM-SHA-512', username, password }`, brokers on port 9096.
  - The client's `tls` option is an object, not a boolean (`node_modules/@platformatic/kafka/dist/clients/base/options.js:46`, type `TLSConnectionOptions` at `dist/network/connection.d.ts:54`); `tls: true` would fail validation.
  - SNI is set from the broker host name by default (`dist/network/connection.js:146-148`, `tlsServerName` defaults to on).
  - MSK supports only SCRAM-SHA-512 ([limitations][msk-scram-lim]).
  - MSK brokers use public certificates from Amazon Trust Services, so no custom CA bundle is needed ([Lambda docs](https://docs.aws.amazon.com/lambda/latest/dg/msk-cluster-auth.html)).
  - IAM variant: port 9098, `token` provider from `generateAuthToken({ region })`, `.token` ([AWS blog][msk-iam-blog]).
- **Secrets.**
  - ECS `secrets` with `valueFrom` the secret ARN, optionally `:json-key::` for one field ([ECS blog](https://aws.amazon.com/blogs/containers/latest-updates-to-aws-fargate-for-amazon-ecs/)).
  - Values are injected at container start; rotation needs a new task ([re:Post][ecs-secrets]).
  - re:Post advises that the password in the secret should not contain special characters ([re:Post][msk-repost]); use a long alphanumeric password.
- **Topics job.**
  - Standard on two AZs: replication factor 2 (`-r 2`) instead of `-r 1`.
  - Express creates every topic with replication factor 3 whatever you pass ([topic management blog][msk-topics-blog]).
  - Set the partition count explicitly (see common changes).
  - Consumer-group names must be ASCII and must not contain a colon, or CloudWatch has no lag metrics for them ([Consumer lag][msk-lag]).
  - `classifier` and `dlq-reprocessor` are ASCII; the router group comes from `config.routerGroup`.
- **Basal endpoint.**
  - A new env var for the internal Basal base URL (the GPU service) instead of LM Studio on the host.
  - SageMaker instead needs a bearer token generated from AWS credentials (`sagemaker:CallWithBearerToken` and `sagemaker:InvokeEndpoint`), valid up to 12 hours ([OpenAI-compatible][sm-openai]); a Node implementation is `*(unverified)*`.
- **api behind the ALB.**
  - Machine clients (`src/scripts/replay.ts`) send a JWT from the identity provider with `POST /feedback`.
  - Put the public hostname in `ALLOWED_HOSTS` (`docker-compose.yml:20`).
  - That the Host header reaching the task equals the public name was not confirmed `*(unverified)*`.
  - Restrict the task security group to the ALB, so the unauthenticated api is reachable only through the authenticating listener.

<a id="cost-snapshot"></a>
## Cost snapshot

Checked 2026-11, region eu-central-1 (location "EU (Frankfurt)"), USD, On-Demand.

Source: AWS Price List API, `pricing` `GetProducts` through `run_script` (`call_boto3`, region_name `us-east-1`, which is the API endpoint, not the priced region).
Every query filtered on `location = "EU (Frankfurt)"` plus the filters below; the rate is the `pricePerUnit` USD of the OnDemand term.

| Item | Filters (TERM_MATCH) | Unit | Rate | SKU |
|---|---|---|---|---|
| g6.xlarge | `AmazonEC2`: `instanceType=g6.xlarge`, `operatingSystem=Linux`, `tenancy=Shared`, `preInstalledSw=NA`, `capacitystatus=Used` | hour | 1.0064 (re-verified 2026-11-23, effective 2026-11-01) | `YM9WN4QE9HEHCXKP` |
| Fargate vCPU | `AmazonECS`: `usagetype=EUC1-Fargate-vCPU-Hours:perCPU` | vCPU-hour | 0.04656 | `CVZB3RCF48N5AH4A` |
| Fargate memory | `AmazonECS`: `usagetype=EUC1-Fargate-GB-Hours` | GB-hour | 0.00511 | `X7HM34A7GZK89N7Y` |
| MSK Standard `kafka.t3.small` | `AmazonMSK`: location only, picked `EUC1-Kafka.t3.small` | broker-hour | 0.0526 | `AC6UBCV6M6WQ4VP3` |
| MSK Standard `kafka.m7g.large` | `AmazonMSK`: `EUC1-Kafka.m7g.large` | broker-hour | 0.2445 | `UWRBGYGPH23N5YF2` |
| MSK Standard storage (GP2) | `AmazonMSK`: `EUC1-Kafka.Storage.GP2` | GB-month per broker | 0.119 | `47K4KWQDENXYRJC2` |
| MSK Express `express.m8g.large` | `AmazonMSK`: `EUC1-Express.m8g.large` | broker-hour | 0.4156 | `K6V8ANRP8P6FSDFG` |
| MSK Express storage | `AmazonMSK`: `EUC1-Express.Storage` | GB-month | 0.119 | `PYTKFS6DVCVJ4STE` |
| MSK Express ingest | `AmazonMSK`: `EUC1-Express.In-Bytes` | GB | 0.015 | `Y749KT5727MJ7KS6` |
| MSK Serverless cluster | `AmazonMSK`: `EUC1-KafkaServerless-ClusterHours` | hour | 0.90 | `7XYGM85XZGZAWJV2` |
| MSK Serverless partition | `AmazonMSK`: `EUC1-KafkaServerless-PartitionHours` | partition-hour | 0.0018 | `XRU6G4KNBYY6KZEU` |
| ALB | `AWSELB`: `productFamily=Load Balancer-Application`, `EUC1-LoadBalancerUsage` | hour | 0.027 | `UZQQFKE5Z4MCF9D5` |
| ALB LCU | same, `EUC1-LCUUsage` | LCU-hour | 0.008 | `9H4URPBEA563JK89` |
| NAT gateway | `AmazonEC2`: `productFamily=NAT Gateway`, `EUC1-NatGateway-Hours` | hour | 0.052 | `FY5BA3Q38RMNEMJS` |
| NAT data processed | same, `EUC1-NatGateway-Bytes` | GB | 0.052 | `AKVNMYU8AXRDW7H6` |
| RDS PostgreSQL `db.t4g.micro`, Single-AZ | `AmazonRDS`: `instanceType=db.t4g.micro`, `databaseEngine=PostgreSQL`, `deploymentOption=Single-AZ`, `EUC1-InstanceUsage` | hour | 0.019 | `Q2VA4XH2YFYXPGX4` |
| RDS PostgreSQL `db.m7g.large`, Single-AZ | `AmazonRDS`: `instanceType=db.m7g.large`, `databaseEngine=PostgreSQL`, `deploymentOption=Single-AZ`, `EUC1-InstanceUsage:db.m7g.large` | hour | 0.20 | `2VV63NC6YSHS65BF` |
| RDS gp3 storage | `AmazonRDS`: `databaseEngine=PostgreSQL`, `deploymentOption=Single-AZ`, `volumeType=General Purpose-GP3` | GB-month | 0.137 | `JN8MTUNBMV3GFTFY` |
| EC2 Mac host | `AmazonEC2`: `usagetype=EUC1-HostUsage:mac-m4` | host-hour | 1.476 | `SRVX9CH7GYFAXXEY` |

Pricing pages: [EC2][p-ec2], [ECS and Fargate][p-ecs], [MSK][p-msk], [ELB][p-elb], [VPC][p-vpc], [RDS][p-rds].

Assumptions:

- A month is 30 days for the demo (2 h/day) and 52/12 weeks for business hours (8 h x 5 days).
- Demo: 2 x 30 = 60 h. Business hours: 8 x 5 x 52/12 = 173.3 h, rounded to 173 h. Production: 730 h.
- GPU: one `g6.xlarge`, running only in those hours (all month in production).
- Fargate: api, classifier and router at 0.5 vCPU and 1 GB each, running only in those hours (scheduled scaling to 0, see above), 730 h in production.
- MSK, ALB and NAT cannot scale to zero: 730 h per month, the figure the AWS MSK pricing page uses.
- MSK Standard: 2 `kafka.t3.small` brokers and 10 GB of storage per broker (storage is billed per broker, my sizing). MSK Express: 3 `express.m8g.large` brokers and 10 GB-month. Serverless: 10 topics x 1 partition and 10 GB-month.
- Production Kafka: either 3 Standard `kafka.m7g.large` brokers (10 GB each, 30 GB; my sizing) or 3 Express `express.m8g.large` brokers; the `t3.small` rows stay for comparison only.
- Production has one GPU instance, one NAT gateway and a Single-AZ database: no high availability, like the RDS note below. A second GPU and Multi-AZ would add to these totals.
- RDS: `db.t4g.micro` (my choice, not sized) for demo and business hours, `db.m7g.large` Single-AZ for production (my sizing, no Multi-AZ), 20 GB gp3 billed all month.
  - Demo: stopped between demos, 60 h of instance time.
  - A stopped instance restarts by itself after 7 days ([StopDBInstance](https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_StopDBInstance.html)), so add the restarts.
  - Business hours: left running, 730 h.
  - Stopping it every night would save 557 x 0.019 = 10.58 a month and needs a scheduler that starts it before 08:00 and stops it after hours, so the table does not assume it.
- Batch mode, recommended schedule (Auto Scaling group scheduled actions, `MaxSize=1`, see [batch mode](#batch-mode-on-aws)): hourly windows with the GPU instance up for 15 minutes.
  That is 10 minutes cold start (EC2 launch, full image pull, model load), 2 minutes drain and 3 minutes margin, all my assumptions `*(unverified)*`.
  EC2 Linux bills per second with a 60-second minimum ([EC2 pricing][ec2-billing]).
  Business-hours batch is 173 windows x 0.25 h = 43.25 GPU hours; production batch is 730 x 0.25 = 182.5 GPU hours.
- Batch mode with ECS managed scaling is a sensitivity: the documented 15-minute scale-in wait gives at least 10 + 2 + 15 = 27 instance-minutes per window, and about 42 if the second instance that managed scaling starts from zero runs 15 minutes.
  Business-hours batch is then 173 x 27 / 60 = 77.85 h (78.35) or 173 x 42 / 60 = 121.10 h (121.88); production batch is 730 x 27 / 60 = 328.5 h (330.60) or 730 x 42 / 60 = 511 h (514.27).
  The Fargate, ALB, NAT and RDS lines keep the scenario hours (upper bound).
- Left out as negligible or unsized: Kafka ingest (55 tickets), ALB LCUs, NAT data processing, ECR and CloudWatch, Secrets Manager.

Arithmetic, USD per month:

| Line | Demo | Business hours | Business batch | Production | Production batch |
|---|---|---|---|---|---|
| GPU hours | 60 | 173 | 43.25 | 730 | 182.5 |
| GPU: hours x 1.0064 | 60.38 | 174.11 | 43.53 | 734.67 | 183.67 |
| Fargate vCPU: 3 x 0.5 x hours x 0.04656 | 90 x 0.04656 = 4.19 | 259.5 x 0.04656 = 12.08 | 12.08 | 1095 x 0.04656 = 50.98 | 50.98 |
| Fargate memory: 3 x 1 x hours x 0.00511 | 180 x 0.00511 = 0.92 | 519 x 0.00511 = 2.65 | 2.65 | 2190 x 0.00511 = 11.19 | 11.19 |
| ALB: 730 x 0.027 | 19.71 | 19.71 | 19.71 | 19.71 | 19.71 |
| NAT: 730 x 0.052 | 37.96 | 37.96 | 37.96 | 37.96 | 37.96 |
| RDS instance: hours x 0.019 (`t4g.micro`) or 730 x 0.20 (`m7g.large`) | 60 x 0.019 = 1.14 | 730 x 0.019 = 13.87 | 13.87 | 146.00 | 146.00 |
| RDS storage: 20 x 0.137 | 2.74 | 2.74 | 2.74 | 2.74 | 2.74 |
| **Subtotal without Kafka** | **127.04** | **263.12** | **132.54** | **1003.26** | **452.25** |
| MSK Standard, 2 x `kafka.t3.small`: 2 x 730 x 0.0526 = 76.80, storage 20 x 0.119 = 2.38 | 79.18 | 79.18 | 79.18 | 79.18 | 79.18 |
| **Total with MSK Standard `t3.small` (demo and business recommendation)** | **206.22** | **342.30** | **211.72** | 1082.43 | 531.43 |
| MSK Standard, 3 brokers `t3.small`: 3 x 730 x 0.0526 = 115.19, storage 30 x 0.119 = 3.57 | 118.76 | 118.76 | 118.76 | 118.76 | 118.76 |
| Total with 3 `t3.small` brokers | 245.81 | 381.89 | 251.31 | 1122.02 | 571.02 |
| MSK Standard, 3 x `kafka.m7g.large`: 3 x 730 x 0.2445 = 535.46, storage 30 x 0.119 = 3.57 | 539.03 | 539.03 | 539.03 | 539.03 | 539.03 |
| Total with 3 Standard `m7g.large` (production option) | 666.07 | 802.15 | 671.57 | **1542.28** | **991.28** |
| MSK Express, 3 x `express.m8g.large`: 3 x 730 x 0.4156 = 910.16, storage 10 x 0.119 = 1.19 | 911.35 | 911.35 | 911.35 | 911.35 | 911.35 |
| Total with MSK Express (production option) | 1038.40 | 1174.48 | 1043.90 | **1914.61** | **1363.61** |
| MSK Serverless: 730 x 0.90 = 657.00, partitions 10 x 730 x 0.0018 = 13.14, storage 1.19 | 671.33 | 671.33 | 671.33 | 671.33 | 671.33 |
| Total with MSK Serverless | 798.37 | 934.45 | 803.87 | 1674.59 | 1123.58 |

Totals are computed unrounded, so a column can differ from its rounded lines by 0.01.
The `t3.small` totals in the production columns are comparison only: AWS advises a proof of concept before production on T3 and a re:Post article says not to run production on `t3.small` (see [risks](#risks)).

- With Standard `t3.small`, Kafka is 79.18 of 206.22 (38 percent) of the demo total; the GPU (60.38) and NAT (37.96) are of similar size.
- With Express, Kafka is 911.35 of 1038.40 (88 percent) of the demo total: Express costs 832.17 a month more than Standard `t3.small` (911.35 - 79.18 from the rounded lines; 832.18 unrounded), in return for production sizing.
- Production 24/7: with Standard `m7g.large` x3 the total is 1542.28, of which the GPU is 734.67 (48 percent) and Kafka 539.03 (35 percent).
  With Express it is 1914.61, of which Kafka is 911.35 (48 percent) and the GPU 734.67 (38 percent).
  Standard `m7g.large` x3 is 372.32 a month cheaper than Express (911.35 - 539.03).
- Batch mode on the recommended schedule cuts the production GPU line from 734.67 to 183.67, so the production totals fall by 551.00 to 991.28 (Standard `m7g.large`) and 1363.61 (Express); see [batch mode](#batch-mode-on-aws).

Sensitivity, batch with ECS managed scaling instead of the scheduled group (GPU line and totals, USD per month):

| Case | GPU line | Business batch with `t3.small` | Production batch, Standard `m7g.large` | Production batch, Express |
|---|---|---|---|---|
| Recommended schedule, 15 min | 43.53 / 183.67 | 211.72 | 991.28 | 1363.61 |
| Managed scaling, 27 instance-min | 78.35 / 330.60 | 246.54 | 1138.21 | 1510.54 |
| Managed scaling, 42 instance-min | 121.88 / 514.27 | 290.07 | 1321.88 | 1694.21 |

The GPU line shows business batch / production batch.
Production batch with managed scaling is 330.60 or 514.27 against 734.67 for an always-on GPU, so batch still saves 404.07 or 220.40 (GPU line only).
- No MSK type stops: you pay for brokers or the cluster while it exists, so the floor is the same in both scenarios.
- Serverless data charges (0.12 per GB in, 0.06 per GB out) are not in the total, and it forces IAM authentication (see [MSK authentication](#msk-authentication)).
- Partitions: the compose topics have no partition count, and common changes ask for more than 1. On Serverless every extra partition costs 730 x 0.0018 = 1.31 a month. Standard and Express have no partition charge, but the `t3.small` guidance is 300 partitions per broker including replicas.
- EC2 Mac: one `mac-m4.metal` host has a 24 h minimum per allocation ([Mac FAQ][ec2-mac-faq]). 2 h/day allocated daily bills 30 x 24 = 720 h x 1.476 = 1062.72. 8 h x 5 days allocated each weekday bills 5 x 52/12 x 24 = 520 h x 1.476 = 767.52.

<a id="hosted-api-cost"></a>
### Hosted API cost and break-even

Checked 2026-11. The GPU lines in this section (24/7 734.67, batch 183.67) are the self-hosted cost; this table is the alternative.

Assumptions:

- One request per ticket with all three questions, 600 input tokens, no output charge `*(unverified)*` (plain text: the measured median is 431 for Elephant-1 in docs/model-comparison.md; 600 is a round upper figure, not measured; billing of output tokens for Decision-1.1 is not stated either).
- Foundry `Microsoft-Decision-1.1` called from AWS (cross-cloud): `Decision 1.1 DZ 1M Tokens` (DataZoneStandard, the EU recommendation) $0.05 per 1M tokens in Sweden Central and West Europe; `Decision 1.1 Gl 1M Tokens` (GlobalStandard, may be processed in any supported Azure region) $0.042 per 1M. Source: [Azure Retail Prices API](https://prices.azure.com/api/retail/prices) with the filter `contains(meterName,'Decision 1.1') and (armRegionName eq 'swedencentral' or armRegionName eq 'westeurope')`, checked 2026-11-20 (productName "Microsoft Decision Models", service "Foundry Models", type `Consumption`, effective 2026-11-01; the same price in both regions; pricing page: [Foundry Models](https://azure.microsoft.com/pricing/details/ai-foundry-models/microsoft/)).
- Prices as listed on OpenRouter, 2026-11, `*(unverified)*` (the listing could not be re-confirmed: detail pages returned 404 to automated fetch, and the [Decisions API guide](https://openrouter.ai/docs/guides/features/decisions) says billing varies by model and provider):
  `elephant-1` $0.035 per million input tokens, $0 output, 16,384 context; `liquid/d1.2-ultra` $0.042 per million input tokens, $0 output.
- The API side uses a 30-day month: 300 tickets a day is 9,000 a month; 1 ticket a second is 2,592,000 a month. The GPU lines use 730 h a month (734.67 = 730 x 1.0064), so the break-evens mix both.

| Hosted API, per month | Per ticket | 300 per day | 1 per second |
|---|---|---|---|
| Foundry Decision-1.1 DataZoneStandard at $0.05/M | 600 x 0.05 / 1,000,000 = $0.00003 | 9,000 x 0.00003 = $0.27 | 2,592,000 x 0.00003 = $77.76 |
| Foundry Decision-1.1 GlobalStandard at $0.042/M | 600 x 0.042 / 1,000,000 = $0.0000252 | $0.23 | $65.32 |
| OpenRouter elephant-1 at $0.035/M `*(unverified)*` | 600 x 0.035 / 1,000,000 = $0.000021 | $0.19 | $54.43 |
| OpenRouter liquid/d1.2-ultra at $0.042/M `*(unverified)*` | 600 x 0.042 / 1,000,000 = $0.000025 | $0.23 | $65.32 |

Break-even against the GPU line only (no Kafka, RDS or NAT, which both variants pay), at the Foundry DataZoneStandard price, $0.00003 per ticket:

| GPU line | Tickets per month | Sustained per second |
|---|---|---|
| 24/7 `g6.xlarge`, 734.67 | 734.67 / 0.00003 = 24.49 million | 24,490,000 / 2,592,000 = 9.4 |
| Batch mode, 183.67 | 183.67 / 0.00003 = 6.12 million | 6,120,000 / 2,592,000 = 2.4 |

- Below those volumes the hosted API is cheaper; this demo (300 a day, 9,000 a month) is about 2,700 times below the 24/7 break-even.
- That a `g6.xlarge` can serve the break-even rate was not measured: throughput of Basal at 3 calls per ticket on one GPU is `*(unverified)*`, so the GPU line is the cost only up to its capacity.
- At 431 tokens the break-evens are 1.39 times higher (24/7: 34.1 million a month, 13.2 a second); at the OpenRouter elephant-1 price and 600 tokens, 24/7 is 34.98 million (13.5 a second).
- The comparison ignores the engineering cost of a second model path, calibration on our own data and the price of Basal on a Mac, which is zero on a machine that already exists.
- A hosted price can change or end (elephant-1 was free on Baseten for one week ending 2026-10-27, per its card): recompute before deciding.

<a id="cost-levers"></a>
## Cost levers

- **Hosted decision API instead of a GPU (path E).**
  The first lever: it removes the whole GPU line, 734.67 a month at 24/7, 183.67 in batch mode, against about 78 a month at 1 ticket a second with Foundry DataZoneStandard (see [hosted API cost](#hosted-api-cost)).
  It needs a decision-API client and data that may leave the VPC.
- **GPU only in working hours.**
  Business hours cut the GPU line from 734.67 to 174.11; scale-to-zero needs a scheduled action or a lag alarm that is quiet outside those hours (see [batch mode](#batch-mode-on-aws)).
- **Batch mode.**
  On a scheduled Auto Scaling group, hourly windows of 15 instance-minutes (my assumption) cost 43.53 (business hours) or 183.67 (24/7) for a `g6.xlarge`, against 174.11 and 734.67.
  With ECS managed scaling the documented 15-minute scale-in wait and the two-instance start give 78.35 to 121.88 and 330.60 to 514.27 instead.
  Azure's batch figures assume 10 GPU minutes per window and per-second billing of the active replica, so the two documents are not like for like.
  The price is latency: urgent tickets wait up to an hour, and `MAX_WAIT_MS` and classifier concurrency must change.
- **One Basal service for several apps.**
  Other apps call the same Basal service by name through Service Connect ([Service Connect][ecs-sc]) instead of paying for their own `g6.xlarge`; sharing one GPU between separate tasks was not confirmed `*(unverified)*`.
- **Existing Kafka or a cheaper broker.**
  Standard `t3.small` x2 at 79.18 is the cheapest provisioned option found, for demo only; production Standard `m7g.large` x3 is 539.03 against 911.35 for Express.
  An existing MSK cluster removes the line.
- **SQS instead of Kafka (a code change, AWS only).**
  Checked 2026-11-11 in the AWS Price List offer file for `AWSQueueService`, `eu-central-1` ([offer file](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSQueueService/current/eu-central-1/index.json), [pricing page](https://aws.amazon.com/sqs/pricing/)): standard queues 0.40 per million requests (`EUC1-Requests-Tier1`), FIFO 0.50, and "All customers can make 1 million Amazon SQS requests for free each month".
  "Every Amazon SQS action counts as a request" and "Each 64 KB chunk of a payload is billed as 1 request" (pricing page); a ticket fits in one chunk.
  Requests at 300 tickets a day (9,000 a month), one consumer per queue, no batching:
  - Tickets: about 9 requests each (api send 1; classifier receive, delete, send 3; router receive, delete, send 3; team receive, delete 2), 9,000 x 9 = 81,000.
  - Empty receives: long polling waits at most 20 seconds ([long polling](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-short-and-long-polling.html)), so one idle consumer makes 30 x 24 x 3600 / 20 = 129,600 receives a month; 9 consumed queues (classifier, router, 6 `orders.*`, `human-review`) make 1,166,400.
  - Total 1,247,400; after the free million, 247,400 x 0.40 / 1,000,000 = 0.10 a month (0.50 without the free tier). At 1 ticket a second: 2,592,000 x 9 = 23,328,000 plus 1,166,400 at most, minus the free million, about 9.40 a month.
  - Against MSK Standard `t3.small` x2 at 79.18 this saves about 79 a month. Demo with the hosted API (no GPU line): 127.04 - 60.38 = 66.66 for the rest, so about 66.66 + 79.18 + 0.27 = 146.11 with MSK against 66.66 + 0.10 + 0.27 = 67.03 with SQS, 54 percent less. Traffic goes out through the NAT gateway already in the design; its data charge is left out as negligible, like Kafka ingest.
  - What it costs besides money: the router replay at a new threshold re-reads `feedback.classified` under a new consumer group (`README.md:86-97`); SQS deletes a message once it is processed, so that replay goes away. The Kafka protocol also runs on Event Hubs and on-prem, SQS only on AWS, so Azure and on-prem keep a second implementation. `src/kafka.ts` (api, classifier, router, `reprocess-dlq`) needs an SQS client, a new dependency, and local compose needs an SQS emulator or a real queue.
  - What it makes simpler: a dead-letter queue is a redrive policy with `maxReceiveCount` on the source queue ([dead-letter queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html)), which replaces `feedback.dlq`; the page also describes a dead-letter queue redrive, but not that it targets the source queue `*(unverified)*`.
  - On Azure the gap is smaller: Event Hubs Standard is 21.90 a month ([azure.md](azure.md#cost-snapshot)); Service Bus was not priced `*(unverified)*`.
- **Path C, billed per token.**
  A general LLM API with logprobs ([README.md](README.md#model-choice)) has no GPU line and no cold start.
  Bedrock logprobs were not confirmed and token prices were not queried `*(unverified)*`, and it needs its own calibration.

<a id="risks"></a>
## Risks and gotchas

- **Hosted API: data leaves the VPC.**
  - Ticket text goes to an external provider; DPA, retention and region must be settled first, and OpenRouter's are `*(unverified)*`.
  - Pseudonymise personal data before sending where possible.
- **Hosted API: the provider can replace the model.**
  - Pin the model version where the provider allows it, and re-run the 55-ticket report (or your own labelled set) when it changes.
  - Foundry's `Microsoft-Decision-1.1` has a model version `1` in the deployment ([how-to](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)); pinning on OpenRouter was not confirmed `*(unverified)*`.
- **Hosted API: 429.**
  - The provider rate-limits (Foundry documents 429 with retry and backoff); the classifier already retries and tickets wait in Kafka.
  - A limit for OpenRouter or Baseten was not found `*(unverified)*`.
- **Hosted API: prompt injection with a confident model.**
  - A model that is sure is also sure when it is wrong: elephant-1 routed the adversarial `t055` to `orders.return` with 0.94 ([model comparison](../model-comparison.md)); in-sample, 4 adversarial tickets.
  - Keep the fact-based urgency question and a human path for low confidence; do not lower the threshold because the model is confident.

- **GPU cold start.**
  - The EC2 launch, the vLLM image pull and the model load all happen before the first answer.
  - On EC2, images are pulled completely before start; SOCI lazy loading is documented for Fargate ([ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html)).
  - The classifier already waits and retries while Basal is down (`README.md`, 1 s up to 30 s, 15 min limit), so tickets wait in Kafka.
  - The total cold start time was not measured `*(unverified)*`.
- **GPU quota.**
  - "Running On-Demand G and VT instances" defaults to 0 vCPUs and is adjustable ([EC2 quotas](https://docs.aws.amazon.com/ec2/latest/instancetypes/ec2-instance-quotas.html)).
  - One `g6.xlarge` is 4 vCPUs (G6 note above); with an Auto Scaling group capped at `MaxSize=1` request 4; a rolling replacement needs `MaxSize=2` for its duration, so 8.
  - ECS managed scaling from zero instances starts two (see [batch mode](#batch-mode-on-aws)), which needs 8 vCPUs.
  - The quota is per Region, so request it in eu-central-1 before the demo day.
- **T3 brokers.**
  - T3 uses CPU credits to burst and AWS advises a proof of concept before production ([broker sizes][msk-sizes]).
  - A re:Post article says not to run production clusters on `t3.small`; use Express or Standard `m7g.large` for production.
- **MSK limits.**
  - Serverless: topic management APIs 2 per second, 3000 client connections, 2400 leader partitions ([MSK quota][msk-quota]).
  - Our 10 topics and four clients are far below those.
  - Serverless allows 10 clusters per account.
  - No MSK type stops: you pay while the cluster exists.
- **NAT cost.**
  - A NAT gateway bills per hour and per GB processed ([VPC pricing][p-vpc]).
  - A multi-GB vLLM image pulled through NAT is data processing.
  - ECR and Secrets Manager have interface VPC endpoints as an alternative ([Fargate networking][fargate-net], [Secrets in ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-app-secrets-manager.html)).
  - Endpoints have their own hourly charge `*(unverified)*`.
- **MSK authorization.**
  - SCRAM users can read every topic until ACLs exist, and can rewrite the ACLs unless `Alter` on `Cluster` is restricted (see [MSK authentication](#msk-authentication)).
- **ALB authentication.**
  - Without an additional claim, any RS256 token from the issuer passes JWT verification (see [component mapping](#component-mapping)).
  - If claims plus access token exceed 11K bytes the ALB returns HTTP 500 ([ALB auth][alb-auth]).
- **RDS stop.**
  - A stopped instance restarts after 7 days, so a "stopped" demo database costs hours anyway.
- **Recalibration.**
  - Everything in [README.md#recalibration](README.md#recalibration) applies; the 55-ticket numbers do not carry over to bf16 on an L4.

[msk-faq]: https://aws.amazon.com/msk/faqs/
[msk-acls]: https://docs.aws.amazon.com/msk/latest/developerguide/msk-acls.html
[msk-iam]: https://docs.aws.amazon.com/msk/latest/developerguide/iam-access-control.html
[msk-scram-issues]: https://repost.aws/knowledge-center/msk-sasl-scram-issues
[msk-rebalance]: https://repost.aws/knowledge-center/msk-consumer-group-rebalance
[cognito-token]: https://docs.aws.amazon.com/cognito/latest/developerguide/token-endpoint.html
[cognito-m2m]: https://aws.amazon.com/blogs/security/how-to-use-oauth-2-0-in-amazon-cognito-learn-about-the-different-oauth-2-0-grants/
[aas-sched]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/scheduled-action-create-policy.html
[aas-cli]: https://docs.aws.amazon.com/autoscaling/application/userguide/create-scheduled-actions.html
[ecs-step]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-autoscaling-stepscaling.html
[ecs-mscaling]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/managed-scaling-behavior.html
[ec2-billing]: https://aws.amazon.com/ec2/pricing/
[lattice-blog]: https://aws.amazon.com/blogs/networking-and-content-delivery/authenticate-external-grpc-clients-with-amazon-vpc-lattice/
[kafka-acls]: https://github.com/apache/kafka/blob/trunk/docs/security/authorization-and-acls.md
[ecs-managedscaling-api]: https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ManagedScaling.html
[asg-sched]: https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-scheduled-scaling.html
[asg-put]: https://docs.aws.amazon.com/autoscaling/ec2/APIReference/API_PutScheduledUpdateGroupAction.html
[aas-tz]: https://docs.aws.amazon.com/sdk-for-ruby/v3/api/Aws/ApplicationAutoScaling/Types/ScheduledAction.html
[msk-topics]: https://docs.aws.amazon.com/msk/latest/developerguide/msk-create-topic.html
[msk-topics-blog]: https://aws.amazon.com/blogs/big-data/streamline-apache-kafka-topic-management-with-amazon-msk/
[msk-lag]: https://docs.aws.amazon.com/msk/latest/developerguide/consumer-lag.html
[msk-scram]: https://docs.aws.amazon.com/msk/latest/developerguide/msk-password-tutorial.html
[msk-iam-clients]: https://docs.aws.amazon.com/msk/latest/developerguide/configure-clients-for-iam-access-control.html
[msk-iam-blog]: https://aws.amazon.com/blogs/big-data/amazon-msk-iam-authentication-now-supports-all-programming-languages/
[msk-repost]: https://repost.aws/knowledge-center/msk-cluster-iam-sasl-scram
[msk-serverless-blog]: https://aws.amazon.com/blogs/big-data/build-streaming-data-pipelines-with-amazon-msk-serverless-and-iam-authentication/
[msk-quota]: https://docs.aws.amazon.com/msk/latest/developerguide/limits.html
[ecs-runtask-api]: https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_RunTask.html
[ecs-override]: https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerOverride.html
[ecs-sc]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-connect.html
[ecs-interconnect]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/interconnecting-services.html
[alb-jwt]: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-verify-jwt.html
[msk-types]: https://docs.aws.amazon.com/msk/latest/developerguide/broker-instance-types.html
[msk-sizes]: https://docs.aws.amazon.com/msk/latest/developerguide/broker-instance-sizes.html
[msk-create]: https://docs.aws.amazon.com/msk/latest/developerguide/msk-create-cluster.html
[msk-scram-lim]: https://docs.aws.amazon.com/msk/latest/developerguide/msk-password-limitations.html
[aas-min]: https://docs.aws.amazon.com/sdk-for-kotlin/api/latest/applicationautoscaling/aws.sdk.kotlin.services.applicationautoscaling.model/-register-scalable-target-request/min-capacity.html
[ecs-gpu]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-gpu.html
[ecs-gpu-spec]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-gpu-specifying.html
[ecs-secrets]: https://repost.aws/knowledge-center/ecs-manage-secrets-access-keys
[fargate-net]: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html
[rds-faq]: https://aws.amazon.com/rds/postgresql/faqs/
[rds-billing]: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/User_DBInstanceBilling.html
[alb-auth]: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html
[alb-best]: https://aws.amazon.com/blogs/networking-and-content-delivery/security-best-practices-when-using-alb-authentication/
[ec2-g6]: https://aws.amazon.com/ec2/instance-types/g6/
[ec2-mac]: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-mac-instances.html
[ec2-mac-faq]: https://aws.amazon.com/ec2/instance-types/mac/faqs/
[sm-zero]: https://docs.aws.amazon.com/sagemaker/latest/dg/endpoint-auto-scaling-zero-instances.html
[sm-lmi]: https://docs.aws.amazon.com/sagemaker/latest/dg/large-model-inference-container-docs.html
[sm-openai]: https://docs.aws.amazon.com/sagemaker/latest/dg/realtime-endpoints-openai-compatible.html
[p-ec2]: https://aws.amazon.com/ec2/pricing/on-demand/
[p-ecs]: https://aws.amazon.com/ecs/pricing/
[p-msk]: https://aws.amazon.com/msk/pricing/
[p-elb]: https://aws.amazon.com/elasticloadbalancing/pricing/
[p-vpc]: https://aws.amazon.com/vpc/pricing/
[p-rds]: https://aws.amazon.com/rds/postgresql/pricing/
