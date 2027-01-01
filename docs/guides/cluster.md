# Cluster Installation Guide

This guide installs HiveVault on a cluster: two or more nodes that serve the same company memory. A node is a virtual machine or a Docker container. Read the [installation guide](installation.md) first. This guide gives only the differences.

## 1. What the cluster shares

| Part | Where | Who manages it |
|---|---|---|
| Database | One PostgreSQL 17, outside the nodes | The database team (§2) |
| Original documents | One S3-compatible store in the company network (MinIO, Ceph RGW) | The cluster team (§3) |
| Rate limits and model slots | One Redis | The cluster team (§4) |
| Models | HTTP model servers (llama-server) | The model team (§5) |
| Master key | The same `BRAIN_MASTER_KEY` on every node | The installer (§6) |

The nodes keep no state of their own. A load balancer sends each request to any node. Sticky sessions are not necessary.

## 2. Database requirements

The database is managed outside HiveVault. Give these requirements to the database team.

1. PostgreSQL 17.
2. The extensions `vector` (pgvector), `pg_trgm` and `pg_stat_statements` are available. Add `pg_stat_statements` to `shared_preload_libraries`.
3. The HiveVault account owns its database and can create the role `cb_reader` (the first migration creates it). It also needs `CREATE` on the database for the extensions, or the team creates the three extensions first.
4. `max_locks_per_transaction` is 1024 or more. Each vault has its own table partition, and a query takes one lock per partition.
5. The nodes connect directly or through a pooler in **session** mode. A pooler in transaction mode does not work: HiveVault uses `LISTEN/NOTIFY` for live events and for the task queue.
6. `max_connections` is at least 50 × number of nodes. Each node opens up to about 45 connections.
7. The database team makes the backups and the restore tests. HiveVault does not run pgBackRest when `EXTERNAL_DB=true`.

Before an update that has new migrations, ask the database team for a restore point.

## 3. S3-compatible store

Set:

```bash
BLOB_STORE=s3
S3_ENDPOINT=http://minio.company.local:9000
S3_BUCKET=hivevault
S3_ACCESS_KEY_ID=<access key>
S3_SECRET_ACCESS_KEY=<secret key>
S3_PREFIX=                 # optional folder in the bucket
S3_FORCE_PATH_STYLE=true   # MinIO and Ceph
```

- The S3 host must resolve to a private address. If it resolves to a public address, the node refuses the connection: documents never leave the company network.
- Create the bucket before you start the nodes. Give the account read, write and delete permission on the bucket only.
- The documents are encrypted before they go to S3 (AES-256-GCM, one key for each vault). The object names do not show which documents they hold.

**Move an existing installation to S3.** Start the server once on the old version, so that it renames old blob names. Then, on the old server:

```bash
npm run cb -- blobs copy-to-s3
```

The command copies the encrypted files as they are. You can run it again: it skips the objects that are already in S3. Then set `BLOB_STORE=s3` and restart.

## 4. Redis

Set `REDIS_URL=redis://redis.company.local:6379`. Redis holds only counters and model slots: it needs no persistence and no backup. The Redis host must resolve to a private address.

If Redis stops while the cluster runs:

- each node counts the request rate by itself (the limit applies per node);
- requests to the model servers wait until Redis is available again;
- a node does not start without Redis.

## 5. Models

In a cluster, the nodes do not start model processes. Set `LOCAL_MODELS_ENABLED=false` and give the model servers as URLs (`LLAMA_SERVER_URL`, `REMOTE_EMBED_URLS`, `REMOTE_RERANK_URLS`, `OCR_URLS`, `DOCLING_URLS`).

All the nodes share one limit for each model server:

```bash
MODELS_MAX_CONCURRENT=1                                   # requests at once to one server, default 1
MODELS_MAX_CONCURRENT_BY_URL=http://emb.company.local:8080=4   # a different limit for some servers
```

Set the limit to the number of parallel slots of the server (`llama-server -np`). With the default of 1, an embedding server with 4 slots works at a quarter of its speed: give it its own limit.

## 6. Configuration of each node

All the nodes use the same values. These are necessary in a cluster:

```bash
CLUSTER_MODE=true
EXTERNAL_DB=true
DATABASE_URL=postgres://hivevault:<password>@db.company.local:5432/hivevault
BRAIN_MASTER_KEY=<openssl rand -base64 32>   # the same on every node; keep a copy off the cluster
REDIS_URL=redis://redis.company.local:6379
BLOB_STORE=s3
LOCAL_MODELS_ENABLED=false
PUBLIC_URL=https://brain.company.local       # the address of the load balancer
TRUST_PROXY=10.0.0.10                        # address of the load balancer
```

With `CLUSTER_MODE=true`, a node does not start if `REDIS_URL` or `BRAIN_MASTER_KEY` is missing, or if `LOCAL_MODELS_ENABLED=true`. The log gives the reason.

The nodes apply the database migrations when they start. An advisory lock lets one node at a time do it. Update all the nodes to the same version.

## 7. Nodes as virtual machines

On each VM, do §3 of the [installation guide](installation.md) (Node.js; Docker is not necessary). Then:

```bash
export DATABASE_URL='postgres://hivevault:<password>@db.company.local:5432/hivevault'
bash scripts/install.sh --host brain.company.local --external-db
```

Then add the values of §6 to `.env` and restart the service. With `scripts/deploy.sh`, first write `~/hivevault/shared/.env` on the VM with the values of §6, then run:

```bash
bash scripts/deploy.sh --target <user>@<vm> --install --host brain.company.local --external-db
```

Updates use `scripts/deploy.sh` for each VM, one VM at a time. With `EXTERNAL_DB=true` the script does not make a backup.

## 8. Nodes as Docker containers

Build the image:

```bash
docker build --pull -t hivevault/server .
```

The image reads its configuration from environment variables only. It has no secrets. Each container needs:

- the values of §6 and of §3 to §5;
- a volume on `/data` (exports and temporary files);
- port 3700.

`docker-compose.cluster.yml` is an example with two nodes, Redis and an S3-compatible store (SeaweedFS). Adapt it to your orchestrator. The image has a health check on `/api/health`.

## 9. Load balancer

- Terminate TLS on the load balancer, or give the TLS certificate to each node.
- Set `TRUST_PROXY` to the address of the load balancer, and make the load balancer overwrite `X-Forwarded-For`.
- Do not buffer `/api/events`: it is a long event stream.
- Use `/api/health` for the health check.

## 10. Limits

- Vault exports are saved in the `/data` of the node that made them. The backup page shows only the exports of that node.
- The rate limit is exact while Redis works. Without Redis it applies per node.
