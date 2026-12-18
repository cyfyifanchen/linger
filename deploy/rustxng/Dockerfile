# Build stage: compiles pinned RustXNG v0.40.1 from the verified source archive.
FROM rust:1.99.1-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd AS build
ARG RUSTXNG_VERSION=0.40.1
ARG RUSTXNG_TARBALL_URL=https://gitlab.com/sahenjp/rustxng-mirror/-/archive/v${RUSTXNG_VERSION}/rustxng-mirror-v${RUSTXNG_VERSION}.tar.gz
ARG RUSTXNG_TARBALL_SHA256=b8220a2f718d4d1f52cbd986df4f5e390dee3b351017786646f67b506975c716

WORKDIR /src
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL "${RUSTXNG_TARBALL_URL}" -o rustxng.tar.gz \
    && echo "${RUSTXNG_TARBALL_SHA256}  rustxng.tar.gz" | sha256sum -c - \
    && tar -xzf rustxng.tar.gz --strip-components=1 \
    && rm -f rustxng.tar.gz \
    && cargo build --release --locked --bin rustxng

# Runtime stage: minimal Debian image running unprivileged RustXNG with Linger's settings overlay.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home rustxng

WORKDIR /app
COPY --chmod=755 --from=build /src/target/release/rustxng /usr/local/bin/rustxng
COPY --chmod=644 --from=build /src/LICENSE /src/NOTICE /app/
COPY --chmod=644 settings.toml /app/settings.toml

USER rustxng
ENV SEARXNG_SETTINGS_PATH=/app/settings.toml
EXPOSE 29483
ENTRYPOINT ["/usr/local/bin/rustxng"]
CMD ["--bind", "0.0.0.0", "--port", "29483"]
