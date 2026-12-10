FROM rust:1.91.0-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release -p raemote-push-relay

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin raemote \
    && mkdir -p /data \
    && chown raemote:raemote /data
COPY --from=build /src/target/release/raemote-push-relay /usr/local/bin/raemote-push-relay
USER raemote
VOLUME ["/data"]
EXPOSE 8787
ENTRYPOINT ["raemote-push-relay"]
CMD ["--listen", "0.0.0.0:8787", "--database", "/data/relay.sqlite"]

