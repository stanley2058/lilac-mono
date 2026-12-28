ARG BASE_IMAGE=debian:13
ARG NODE_MAJOR=22
ARG CONTAINER_UID=1000

############################
# Stage 1: runtime tools
############################
FROM ${BASE_IMAGE} AS toolchain
ARG NODE_MAJOR
ENV LILAC_USER=lilac
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  && rm -rf /var/lib/apt/lists/*

RUN install -d -m 0755 /etc/apt/keyrings \
  && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
  && chmod a+r /etc/apt/keyrings/nodesource.gpg \
  && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list \
  && ARCH="$(dpkg --print-architecture)" \
  && if [ "$ARCH" = "amd64" ]; then \
       curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
         | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg; \
       chmod a+r /etc/apt/keyrings/google-chrome.gpg; \
       echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
         > /etc/apt/sources.list.d/google-chrome.list; \
     fi

RUN apt-get update && apt-get install -y --no-install-recommends \
  bash \
  build-essential \
  cmake \
  dnsutils \
  fd-find \
  ffmpeg \
  file \
  fonts-liberation \
  fonts-noto-cjk \
  fonts-noto-color-emoji \
  git \
  golang-go \
  gzip \
  imagemagick \
  iproute2 \
  iputils-ping \
  jq \
  libvulkan1 \
  mesa-vulkan-drivers \
  nodejs \
  openssh-client \
  pinentry-curses \
  python-is-python3 \
  python3 \
  python3-pip \
  python3-venv \
  ripgrep \
  sqlite3 \
  tar \
  tini \
  unzip \
  util-linux \
  vulkan-tools \
  && ARCH="$(dpkg --print-architecture)" \
  && if [ "$ARCH" = "amd64" ]; then \
       apt-get install -y --no-install-recommends google-chrome-stable; \
     fi \
  && rm -rf /var/lib/apt/lists/*

# Debian calls it "fdfind"
RUN ln -sf /usr/bin/fdfind /usr/local/bin/fd

ARG CONTAINER_UID

# Create a dedicated regular user instead of inheriting an image account's
# groups or account settings.
RUN case "$CONTAINER_UID" in \
      ''|*[!0-9]*) echo "CONTAINER_UID must be a numeric regular-user UID" >&2; exit 1 ;; \
    esac \
  && if [ "$CONTAINER_UID" -lt 1000 ] || [ "$CONTAINER_UID" -gt 60000 ]; then \
       echo "CONTAINER_UID must be between 1000 and 60000" >&2; exit 1; \
     fi \
  && if id -u "$LILAC_USER" >/dev/null 2>&1; then \
       userdel --remove "$LILAC_USER"; \
     fi \
  && if getent passwd "$CONTAINER_UID" >/dev/null 2>&1; then \
       echo "CONTAINER_UID is already assigned to a base-image account" >&2; exit 1; \
     fi \
  && if getent group "$LILAC_USER" >/dev/null 2>&1; then \
       groupdel "$LILAC_USER"; \
     fi \
  && if getent group "$CONTAINER_UID" >/dev/null 2>&1; then \
       echo "CONTAINER_UID is already assigned to a base-image group" >&2; exit 1; \
     fi \
  && groupadd --gid "$CONTAINER_UID" "$LILAC_USER" \
  && useradd --create-home --uid "$CONTAINER_UID" --gid "$LILAC_USER" \
       --shell /bin/bash "$LILAC_USER" \
  && [ "$(id -G "$LILAC_USER")" = "$CONTAINER_UID" ]
ENV HOME=/home/${LILAC_USER}
ENV DATA_DIR=/data
ENV TOOL_SERVER_BACKEND_SOCKET=/run/lilac/tool-server/server.sock
ENV LILAC_TOOL_WORKER_DIR=/run/lilac/tool-worker
ENV LILAC_WORKSPACE_DIR=${DATA_DIR}/workspace
ENV GIT_CONFIG_GLOBAL=${DATA_DIR}/.gitconfig
ENV GNUPGHOME=${DATA_DIR}/secret/gnupg
ENV BUN_INSTALL_GLOBAL_DIR=${DATA_DIR}/.bun/install/global
ENV BUN_INSTALL_BIN=${DATA_DIR}/bin
ENV BUN_INSTALL_CACHE_DIR=${DATA_DIR}/.bun/install/cache
ENV NPM_CONFIG_PREFIX=${DATA_DIR}/.npm-global
ENV XDG_CONFIG_HOME=${DATA_DIR}/.config
ENV PATH=/usr/local/sbin:/usr/local/bin:${BUN_INSTALL_BIN}:${NPM_CONFIG_PREFIX}/bin:${HOME}/.local/bin:${HOME}/.bun/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN mkdir -p $DATA_DIR $DATA_DIR/secret
RUN chown -R ${LILAC_USER}:$(id -gn "${LILAC_USER}") $DATA_DIR

FROM toolchain AS tools
USER ${LILAC_USER}

# uv (user-level)
RUN curl -LsSf https://astral.sh/uv/install.sh | sh
# bun (user-level), pinned to the workspace packageManager version.
COPY package.json /tmp/lilac-package.json
RUN BUN_VERSION="$(node -e 'const pm = require("/tmp/lilac-package.json").packageManager; const match = /^bun@(.+)$/.exec(pm ?? ""); if (!match) throw new Error(`packageManager must be bun@<version>, got ${pm}`); process.stdout.write(match[1]);')" \
  && case "$(dpkg --print-architecture)" in \
       amd64) BUN_ARCH=x64 ;; \
       arm64) BUN_ARCH=aarch64 ;; \
       *) echo "Unsupported Bun architecture" >&2; exit 1 ;; \
     esac \
  && (curl -fSL --retry 3 --connect-timeout 15 --max-time 120 \
        "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUN_ARCH}.zip" \
        -o /tmp/bun.zip \
      || curl -fSL --retry 3 --connect-timeout 15 --max-time 120 \
        "https://bun.sh/download/${BUN_VERSION}/linux/${BUN_ARCH}?avx2=true&profile=false" \
        -o /tmp/bun.zip) \
  && mkdir -p "$HOME/.bun/bin" \
  && unzip -qj /tmp/bun.zip '*/bun' -d "$HOME/.bun/bin" \
  && chmod 0755 "$HOME/.bun/bin/bun" \
  && [ "$("$HOME/.bun/bin/bun" --version)" = "$BUN_VERSION" ] \
  && rm /tmp/bun.zip
USER root
# Keep the runtime Bun executable in a stable, root-owned tools layer.
RUN install -o root -g root -m 0755 \
     /home/${LILAC_USER}/.bun/bin/bun \
     /usr/local/bin/bun \
  && ln -s bun /usr/local/bin/bunx

# Isolate Go compilation from Bun, dependency manifests, and application metadata.
FROM toolchain AS native-launcher
WORKDIR /build
COPY apps/tool-bridge/native-launcher.go ./
RUN --mount=type=cache,target=/root/.cache/go-build \
    GOCACHE=/root/.cache/go-build CGO_ENABLED=0 go build \
      -trimpath -buildvcs=false -buildmode=pie -ldflags "-s -w" \
      -o /build/tools ./native-launcher.go

############################
# Stage 2: deps
############################

FROM tools AS deps
WORKDIR /app
# Copy only dependency manifests for layer caching
COPY package.json bun.lock ./
COPY apps/core/package.json apps/core/package.json
COPY apps/remote-runner/package.json apps/remote-runner/package.json
COPY apps/tui/package.json apps/tui/package.json
COPY packages/client/package.json packages/client/package.json
COPY apps/tool-bridge/package.json apps/tool-bridge/package.json
COPY packages/agent/package.json packages/agent/package.json
COPY packages/bash-safety/package.json packages/bash-safety/package.json
COPY packages/blob-storage/package.json packages/blob-storage/package.json
COPY packages/claude-code-bridge/package.json packages/claude-code-bridge/package.json
COPY packages/client-protocol/package.json packages/client-protocol/package.json
COPY packages/coding-tools/package.json packages/coding-tools/package.json
COPY packages/event-bus/package.json packages/event-bus/package.json
COPY packages/fs/package.json packages/fs/package.json
COPY packages/plugin-runtime/package.json packages/plugin-runtime/package.json
COPY packages/tool-results/package.json packages/tool-results/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/surface-contracts/package.json packages/surface-contracts/package.json
COPY packages/workflow/package.json packages/workflow/package.json
COPY packages/transcript/package.json packages/transcript/package.json
COPY packages/request-delivery/package.json packages/request-delivery/package.json
COPY packages/execution/package.json packages/execution/package.json
COPY packages/discord-store/package.json packages/discord-store/package.json
COPY packages/native-store/package.json packages/native-store/package.json
COPY packages/conversation-memory/package.json packages/conversation-memory/package.json
COPY packages/web-tools/package.json packages/web-tools/package.json
COPY packages/surface-github/package.json packages/surface-github/package.json
COPY packages/surface-discord/package.json packages/surface-discord/package.json
COPY packages/surface-native/package.json packages/surface-native/package.json
COPY packages/utils/package.json packages/utils/package.json
COPY patches patches

# Install only the main container's workspace graph.
RUN bun install --frozen-lockfile \
      --filter '@stanley2058/lilac-tool-bridge' \
      --filter '@stanley2058/lilac-tui' \
  && find /app ! -type l -perm /022 -exec chmod go-w {} +

############################
# Stage 3: build + runtime entry
############################

FROM deps AS tool-worker
WORKDIR /app
COPY tsconfig.json ./
COPY apps/tool-bridge/build.ts apps/tool-bridge/launcher.ts apps/tool-bridge/client.ts \
     apps/tool-bridge/build-artifacts.ts apps/tool-bridge/invocation-runtime.ts \
     apps/tool-bridge/wire-codecs.ts apps/tool-bridge/native-launcher.go \
     apps/tool-bridge/tsconfig.json apps/tool-bridge/
COPY packages/plugin-runtime/tool-server-client-arguments.ts \
     packages/plugin-runtime/tool-server-client-protocol.ts packages/plugin-runtime/types.ts \
     packages/plugin-runtime/tsconfig.json packages/plugin-runtime/
COPY packages/utils/build-info.ts packages/utils/find-root.ts packages/utils/runtime-utils.ts \
     packages/utils/tsconfig.json packages/utils/
RUN (cd apps/tool-bridge && bun build.ts --worker-only)

# The native runner that Core starts here and uploads to SSH hosts. Linux targets link with rust-lld and macOS targets
# with zig, so one Linux builder produces all four binaries.
FROM rust:1.100-slim-trixie AS remote-runner
ARG ZIG_VERSION=0.17.1
RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  jq \
  xz-utils \
  && rm -rf /var/lib/apt/lists/*
RUN ZIG_PLATFORM="$(uname -m)-linux" \
  && INDEX="$(curl -fsSL https://ziglang.org/download/index.json)" \
  && URL="$(printf '%s' "$INDEX" | jq -er --arg v "$ZIG_VERSION" --arg p "$ZIG_PLATFORM" '.[$v][$p].tarball')" \
  && SHA="$(printf '%s' "$INDEX" | jq -er --arg v "$ZIG_VERSION" --arg p "$ZIG_PLATFORM" '.[$v][$p].shasum')" \
  && curl -fsSL "$URL" -o /tmp/zig.tar.xz \
  && echo "$SHA  /tmp/zig.tar.xz" | sha256sum -c - \
  && mkdir -p /opt/zig \
  && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 \
  && ln -s /opt/zig/zig /usr/local/bin/zig \
  && rm /tmp/zig.tar.xz
COPY --from=tools /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /build
COPY apps/remote-runner/Cargo.toml apps/remote-runner/Cargo.lock apps/remote-runner/binaries.ts \
     apps/remote-runner/
COPY apps/remote-runner/src apps/remote-runner/src
COPY scripts/build-remote-runner.ts scripts/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/apps/remote-runner/target \
    bun scripts/build-remote-runner.ts --all

# The library Core loads to check and compile workflow scripts. This image and the runtime image
# share a Debian release, so the library finds the glibc it was linked with.
FROM rust:1.100-slim-trixie AS workflow-parser
WORKDIR /build
COPY packages/workflow/native/workflow-parser/Cargo.toml packages/workflow/native/workflow-parser/Cargo.lock ./
COPY packages/workflow/native/workflow-parser/src src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/target \
    cargo build --release --locked \
  && install -D -m 0755 target/release/liblilac_workflow_parser.so dist/liblilac_workflow_parser.so

FROM deps AS web
WORKDIR /app
COPY apps/web/package.json apps/web/package.json
COPY packages/client/package.json packages/client/package.json
RUN bun install --frozen-lockfile --filter '@stanley2058/lilac-web'
COPY tsconfig.json ./
COPY apps/web apps/web
COPY packages/client packages/client
COPY packages/client-protocol packages/client-protocol
COPY apps/core/src/generated/config-schemas apps/core/src/generated/config-schemas
# The settings forms parse and patch config YAML and list catalog providers with these modules.
COPY packages/utils/config-document.ts packages/utils/config-schema.ts \
     packages/utils/runtime-utils.ts packages/utils/catalog-providers.ts packages/utils/
RUN bun run build:web \
  && find /app/apps/web/dist ! -type l -perm /022 -exec chmod go-w {} +

############################
# Stage 4: runtime
############################

FROM deps AS runtime
WORKDIR /app
COPY bunfig.toml tsconfig.json ./
COPY apps/core apps/core
COPY apps/tui apps/tui
COPY packages/client packages/client
COPY apps/tool-bridge apps/tool-bridge
COPY packages/agent packages/agent
COPY packages/bash-safety packages/bash-safety
COPY packages/blob-storage packages/blob-storage
COPY packages/claude-code-bridge packages/claude-code-bridge
COPY packages/client-protocol packages/client-protocol
COPY packages/coding-tools packages/coding-tools
COPY packages/event-bus packages/event-bus
COPY packages/fs packages/fs
COPY packages/plugin-runtime packages/plugin-runtime
COPY apps/remote-runner/binaries.ts apps/remote-runner/index.ts apps/remote-runner/package.json apps/remote-runner/
COPY apps/remote-runner/client apps/remote-runner/client
COPY packages/tool-results packages/tool-results
COPY packages/mcp packages/mcp
COPY packages/surface-contracts packages/surface-contracts
COPY packages/workflow packages/workflow
COPY packages/transcript packages/transcript
COPY packages/request-delivery packages/request-delivery
COPY packages/execution packages/execution
COPY packages/discord-store packages/discord-store
COPY packages/native-store packages/native-store
COPY packages/conversation-memory packages/conversation-memory
COPY packages/web-tools packages/web-tools
COPY packages/surface-github packages/surface-github
COPY packages/surface-discord packages/surface-discord
COPY packages/surface-native packages/surface-native
COPY packages/utils packages/utils
COPY --from=web /app/apps/web/dist /app/apps/web/dist
COPY --from=native-launcher /build/tools /app/apps/tool-bridge/dist/tools
COPY --from=tool-worker /app/apps/tool-bridge/dist/ /app/apps/tool-bridge/dist/
COPY --from=remote-runner /build/apps/remote-runner/dist/ /app/apps/remote-runner/dist/
COPY --from=workflow-parser /build/dist/ /app/packages/workflow/native/workflow-parser/dist/

# Keep the launcher and resident worker outside the lilac-writable application build tree.
COPY --from=native-launcher --chmod=0755 /build/tools /usr/local/bin/tools
COPY --from=tool-worker --chmod=0755 /app/apps/tool-bridge/dist/tools-worker /usr/local/bin/tools-worker
COPY --from=tool-worker --chmod=0644 /app/apps/tool-bridge/dist/tools-build-id /usr/local/bin/tools-build-id
RUN ln -s /app/build/build-info.json /usr/local/bin/tools-build-info.json \
  && ln -s /app/build/build-info.json /app/apps/tool-bridge/dist/tools-build-info.json

COPY --chmod=0755 docker/lilac-tui.sh /usr/local/bin/lilac-tui
COPY --chmod=0755 docker/direct-entrypoint.sh /usr/local/sbin/lilac-entrypoint
COPY docker/create-operator-token.mjs /usr/local/libexec/create-operator-token.mjs
# Build steps run as root, so hardening only needs to verify source permissions.
# Avoid recursively rewriting dependencies in a source-invalidated layer.
RUN writable_path="$(find /app ! -type l -perm /022 -print -quit)" \
  && if [ -n "$writable_path" ]; then \
       ls -ld "$writable_path" >&2; \
       exit 1; \
     fi

# Core and the tool client read the same image metadata without recompiling executables.
ARG LILAC_BUILD_VERSION=dev
ARG LILAC_BUILD_COMMIT=dev
ARG LILAC_BUILD_DIRTY=false
ARG LILAC_BUILD_AT=
RUN mkdir -p /app/build && BUILD_AT_FRAGMENT="" && if [ -n "$LILAC_BUILD_AT" ]; then BUILD_AT_FRAGMENT=$(printf ',\n  "builtAt": "%s"' "$LILAC_BUILD_AT"); fi && printf '{\n  "version": "%s",\n  "commit": "%s",\n  "dirty": %s%s\n}\n' "$LILAC_BUILD_VERSION" "$LILAC_BUILD_COMMIT" "$LILAC_BUILD_DIRTY" "$BUILD_AT_FRAGMENT" > /app/build/build-info.json

STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/sbin/lilac-entrypoint"]
CMD ["/usr/local/bin/bun", "apps/core/src/runtime/main.ts"]
