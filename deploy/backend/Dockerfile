# GiaPha OS API (Rust + Axum). Built for linux/arm64 by .github/workflows/backend-deploy.yml and
# loaded on the server. The server has no buildx, so keep this file free of BuildKit-only syntax
# (RUN --mount): `docker compose build api migrate` there is the fallback of the deploy scripts.
# Stages:
#   build   - cargo build --release (dependencies in their own layer, cached by Cargo.lock)
#   runtime - the binary + prisma/migrations; the `migrate` tool service runs the same image
FROM rust:1-slim-bookworm AS build

WORKDIR /app

COPY backend/Cargo.toml backend/Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && touch src/lib.rs \
  && cargo build --release --locked \
  && rm -rf src

COPY backend/src ./src
# COPY keeps the checkout mtimes: touch so cargo rebuilds the crate instead of the stub above
RUN touch src/main.rs src/lib.rs && cargo build --release --locked --bin giapha-backend

FROM debian:bookworm-slim AS runtime

# ca-certificates: outbound HTTPS (OTP gateway, Cloudinary, Telegram); curl: compose healthcheck
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 1000 --create-home app

WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/target/release/giapha-backend /usr/local/bin/giapha-backend
# `giapha-backend migrate deploy` reads ./prisma/migrations
COPY backend/prisma/migrations ./prisma/migrations

USER app
EXPOSE 4000

CMD ["giapha-backend"]
