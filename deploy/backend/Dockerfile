# GiaPha OS NestJS API. Built ON the server (Oracle ARM64) from the repo root:
#   docker compose -f deploy/backend/docker-compose.yml build api migrate
# Stages:
#   build   - full deps (incl. dev: nest CLI, prisma CLI); also used by the `migrate` tool service
#   runtime - production deps + generated Prisma client + dist only
FROM node:22-bookworm-slim AS base

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

FROM base AS build

COPY backend/package.json backend/package-lock.json ./
RUN npm ci

COPY backend/prisma ./prisma
RUN npx prisma generate

COPY backend/nest-cli.json backend/tsconfig.json backend/tsconfig.build.json ./
COPY backend/src ./src
RUN npm run build

FROM base AS runtime

ENV NODE_ENV=production

COPY backend/package.json backend/package-lock.json ./
# --ignore-scripts: @prisma/client's postinstall needs the prisma CLI (dev dep); the generated
# client is copied from the build stage instead.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/dist ./dist

USER node
EXPOSE 4000

CMD ["node", "dist/main.js"]
