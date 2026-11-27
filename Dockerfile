# Embassy in one container: the Node server in adapters/node, bundled with its
# dependencies, on the Postgres that DATABASE_URL names. Render, Railway, Cloud
# Run, docker-compose.yml and the AWS ECS target build this file. See
# docs/deploy-docker.md and docs/deploy-aws-ecs.md.

FROM node:24-slim AS build
WORKDIR /src
RUN npm install --global pnpm@12.14.0
COPY . .
RUN pnpm install --frozen-lockfile --filter '@embassys/node...' \
  && pnpm --filter @embassys/node build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000
# The bundle and the migrations it applies on start; nothing else is needed.
COPY --from=build /src/adapters/node/dist ./
# AWS's certificate authorities for RDS, which DATABASE_URL names with
# sslrootcert=/app/certs/rds-global-bundle.pem on the AWS ECS target.
COPY deploy/certs/rds-global-bundle.pem ./certs/
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
