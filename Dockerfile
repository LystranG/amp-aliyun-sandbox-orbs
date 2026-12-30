# syntax=docker/dockerfile:1
# Weekly rebuild intentionally tracks upstream amp-orb:latest
# hadolint ignore=DL3007
FROM us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest

ARG TARGETARCH

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

USER root

# Weekly rebuild intentionally tracks latest Debian 13 (trixie) security updates
# hadolint ignore=DL3008
RUN export DEBIAN_FRONTEND=noninteractive \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        docker-buildx-plugin \
        docker-compose-plugin \
        fd-find \
        git-delta \
        iputils-ping \
        just \
        pre-commit \
        shellcheck \
        sqlite3 \
        tree \
        zip \
    && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
    && rm -rf /var/lib/apt/lists/*

# Install mikefarah/yq (v4), hadolint, and hurl (official multi-arch releases)
# hadolint ignore=DL3008
RUN set -euo pipefail \
    && arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "${arch}" in \
        amd64) hadolint_arch="x86_64" ;; \
        arm64) hadolint_arch="arm64" ;; \
        *) echo "Unsupported arch: ${arch}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://github.com/mikefarah/yq/releases/latest/download/yq_linux_${arch}" \
        -o /usr/local/bin/yq \
    && chmod 0755 /usr/local/bin/yq \
    && curl -fsSL "https://github.com/hadolint/hadolint/releases/latest/download/hadolint-linux-${hadolint_arch}" \
        -o /usr/local/bin/hadolint \
    && chmod 0755 /usr/local/bin/hadolint \
    && hurl_tag="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/Orange-OpenSource/hurl/releases/latest | sed 's|.*/||')" \
    && hurl_ver="${hurl_tag#v}" \
    && curl -fsSL "https://github.com/Orange-OpenSource/hurl/releases/download/${hurl_tag}/hurl_${hurl_ver}_${arch}.deb" \
        -o /tmp/hurl.deb \
    && export DEBIAN_FRONTEND=noninteractive \
    && apt-get update \
    && apt-get install -y --no-install-recommends /tmp/hurl.deb \
    && rm -rf /tmp/hurl.deb /var/lib/apt/lists/*

# Install ast-grep CLI globally via existing Node/npm toolchain
# hadolint ignore=DL3016
RUN npm install -g @ast-grep/cli \
    && npm cache clean --force

# Ensure Amp default workspace mount dir exists and verify newly added CLIs
RUN mkdir -p /home/user/workspace \
    && chown user:user /home/user/workspace \
    && docker compose version \
    && docker buildx version \
    && just --version \
    && shellcheck --version \
    && fd --version \
    && yq --version \
    && hadolint --version \
    && hurl --version \
    && ast-grep --version

# Fetch the newest stable mise even when it was released less than a day ago.
ARG MISE_CACHE_BUST
RUN curl -fsSL https://mise.run | MISE_INSTALL_PATH=/usr/local/bin/mise MISE_SELF_UPDATE_MINIMUM_RELEASE_AGE=0s sh \
    && strip --strip-unneeded /usr/local/bin/mise

COPY --chmod=0755 orb-install-office /usr/local/bin/

# Keep named user so supplementary groups (sudo, docker, users) are preserved
# hadolint ignore=DL3066
USER user

RUN mise --version && bash -n /usr/local/bin/orb-install-office
