# GiaPha OS API (Rust + Axum). Built ON the server (Oracle ARM64) from the repo root:
#   docker compose -f deploy/backend/docker-compose.yml build api migrate
# Stages:
#   build   - cargo build --release (registry and target dir kept in BuildKit cache mounts)
#   runtime - the binary + prisma/migrations; the `migrate` tool service runs the same image
FROM rust:1-slim-bookworm AS build

WORKDIR /app

COPY backend/Cargo.toml backend/Cargo.lock ./
COPY backend/src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    cargo build --release --locked --bin giapha-backend \
  && cp target/release/giapha-backend /usr/local/bin/giapha-backend

FROM debian:bookworm-slim AS runtime

# ca-certificates: outbound HTTPS (OTP gateway, Cloudinary, Telegram); curl: compose healthcheck
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 1000 --create-home app

WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /usr/local/bin/giapha-backend /usr/local/bin/giapha-backend
# `giapha-backend migrate deploy` reads ./prisma/migrations
COPY backend/prisma/migrations ./prisma/migrations

USER app
EXPOSE 4000

CMD ["giapha-backend"]
