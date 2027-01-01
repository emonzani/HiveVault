# syntax=docker/dockerfile:1
# HiveVault server image (docs/guides/cluster.md). One container = one node.
# Configuration comes from environment variables only (.env.example lists them): the image holds
# no secret and no .env. The server applies the database migrations when it starts (an advisory
# lock lets one node at a time do it), so no separate migration job is needed.
#
#   docker build --pull -t hivevault/server .
#   docker run --env-file cluster.env -p 3700:3700 -v brain-data:/data hivevault/server

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY . .
# Behind a proxy that inspects TLS, give its CA as a build secret (it does not stay in the image):
#   docker build --secret id=ca,src=company-ca.pem -t hivevault/server .
RUN --mount=type=secret,id=ca,required=false \
    if [ -s /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi \
 && npm ci --no-audit --no-fund \
 && npm run web:build

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3700 \
    DATA_DIR=/data \
    WEB_DIR=packages/web/dist
WORKDIR /app
# tsx runs the TypeScript sources: the development dependencies stay in the image
COPY --from=build --chown=node:node /app /app
# an old base image in the local cache does not pass: build again with --pull
RUN node scripts/check-node.mjs && mkdir -p /data && chown node:node /data
USER node
# exports and temporary files; with BLOB_STORE=fs also the original documents (then a shared volume)
VOLUME /data
EXPOSE 3700
# With TLS the certificate names the public host, not 127.0.0.1: the loopback check does not verify it
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 \
  CMD node -e "require(process.env.TLS_CERT_FILE?'https':'http').get({host:'127.0.0.1',port:process.env.PORT||3700,path:'/api/health',rejectUnauthorized:false,timeout:4000},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1)).on('timeout',()=>process.exit(1))"
CMD ["node", "node_modules/tsx/dist/cli.mjs", "packages/server/src/index.ts"]
