# Trickstarr container image. See docs/container.md and docs/adr/012-container-distribution.md.
#
# Every input is pinned: base images and archives by digest, npm packages by the lockfile and
# Debian packages by an archive snapshot. No build argument may ever hold a secret.

FROM node:26.15.1-trixie@sha256:92161bd46fb90ae229ff170d73c37f231bb152f52d2264b72b8ac5d00c760f21 AS toolchain
WORKDIR /app
ADD --checksum=sha256:e1e379211d52c551571212c14ec5def5de6634ca3833e522088ae0ef9b796bc9 \
    https://registry.npmjs.org/pnpm/-/pnpm-10.34.10.tgz /tmp/pnpm.tgz
RUN npm install --global --ignore-scripts --no-audit --no-fund /tmp/pnpm.tgz

FROM toolchain AS manifests
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/sdk/package.json packages/sdk/
COPY packages/provider-testing/package.json packages/provider-testing/
COPY providers/mock/package.json providers/mock/

# Production dependencies of the server only.
FROM manifests AS dependencies
RUN pnpm install --frozen-lockfile --prod --filter-prod "@trickstarr/server..." \
  # Holds timestamps and build paths, which would differ in every build.
  && find . -name .modules.yaml -o -name .pnpm-workspace-state-v1.json | xargs rm -f \
  # Playwright's tools for people: trace viewer, recorder and dashboard.
  && rm -rf apps/server/node_modules/playwright-core/lib/vite

FROM manifests AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/sdk/tsconfig.build.json packages/sdk/
COPY packages/sdk/src packages/sdk/src
COPY apps/server/tsconfig.build.json apps/server/
COPY apps/server/src apps/server/src
RUN pnpm exec tsc -b apps/server/tsconfig.build.json \
  && find apps packages -path '*/dist/*' \( -name '*.d.ts' -o -name '*.map' -o -name .tsbuildinfo \) -delete
COPY apps/web/index.html apps/web/tsconfig.json apps/web/vite.config.ts apps/web/
COPY apps/web/public apps/web/public
COPY apps/web/src apps/web/src
# The notices of what is in the bundle go to the other licenses instead of to the browser.
RUN pnpm --filter @trickstarr/web build \
  && mkdir -p licenses/web && mv apps/web/dist/.vite/license.md licenses/web/ \
  && rm -r apps/web/dist/.vite

# playwright-core looks for the browser it would download itself. This leads it to Debian's.
FROM dependencies AS browser
COPY docker/install-browser.mjs /tmp/
RUN node /tmp/install-browser.mjs \
      /app/apps/server/node_modules/playwright-core /opt/browsers /usr/lib/chromium/chromium-headless-shell

# EasyList and EasyPrivacy, under the terms in docs/licensing.md. The digests in filters.lock.json are
# verified here and again at startup.
FROM toolchain AS filters
COPY scripts/fetch-filters.mjs scripts/
COPY apps/server/assets/filters apps/server/assets/filters
RUN node scripts/fetch-filters.mjs

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS runtime
# The MVP supports amd64 only.
ARG TARGETARCH
RUN test "$TARGETARCH" = amd64
# Move both forward to take security updates. See "Keep it current" in docs/supply-chain.md.
ARG DEBIAN_SNAPSHOT=20261226T000000Z
ARG CHROMIUM_VERSION=156.0.8078.159-1~deb13u1
# The certificates are only needed to reach the archive, and are not kept. Files that record the
# time of the build are removed. An old snapshot is what is wanted, so its age is no error.
# tini gets the variables of the server too, so it is only executable, like Node.js below.
RUN --mount=type=bind,from=toolchain,source=/etc/ssl/certs/ca-certificates.crt,target=/run/build-ca.crt \
    set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    rm -f /etc/apt/sources.list.d/*; \
    for archive in 'debian trixie trixie-updates' 'debian-security trixie-security'; do \
      printf 'Types: deb\nURIs: https://snapshot.debian.org/archive/%s/%s\nSuites: %s\nComponents: main\nCheck-Valid-Until: no\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\n\n' \
        "${archive%% *}" "$DEBIAN_SNAPSHOT" "${archive#* }"; \
    done > /etc/apt/sources.list.d/debian.sources; \
    printf 'Acquire::https::CaInfo "/run/build-ca.crt";\nAcquire::Retries "5";\n' > /etc/apt/apt.conf.d/99build; \
    apt-get update; \
    apt-get upgrade -y; \
    apt-get install -y --no-install-recommends \
      "chromium-headless-shell=$CHROMIUM_VERSION" fonts-liberation libatomic1 tini; \
    find / -xdev -type f -perm /6000 -exec chmod a-s {} +; \
    chmod 0711 /usr/bin/tini; \
    rm -rf /etc/apt/apt.conf.d/99build /var/lib/apt/lists/* /var/cache/apt/* /var/cache/debconf/* \
      /var/cache/ldconfig/* /var/cache/fontconfig/* /var/log/*; \
    echo 'trickstarr:x:10001:10001::/tmp:/usr/sbin/nologin' >> /etc/passwd; \
    echo 'trickstarr:x:10001:' >> /etc/group; \
    mkdir -p /data /plugins /licenses; \
    chown 10001:10001 /data

# Executable, but not readable: the kernel then keeps the variables and the memory of its processes from others of the
# same user, which plugins are. See "What the image adds" in docs/adr/035-plugin-processes.md.
COPY --from=toolchain --chmod=0711 /usr/local/bin/node /usr/local/bin/node
COPY --from=browser /opt/browsers /opt/browsers
RUN test -x /opt/browsers/*/*/chrome-headless-shell

WORKDIR /app
COPY --from=toolchain /usr/local/LICENSE /licenses/node/LICENSE
COPY LICENSE docs/licensing.md /licenses/
# Every package has its notices, and the exact source code behind the image is listed: the Debian packages, also of
# rebuilds and of what was linked in statically, and the MPL packages of the table in licensing.md. The digest of the
# list names the release with this source code. If it changes, publish that: docs/supply-chain.md#publish-the-source-code
ARG SOURCE_SET=93c624a555c87b69f257efa7fba32f5854525a6db984b1f877f6b05b571d9ad5
RUN set -eu; \
    dpkg-query -W -f '${Package}\n' | while read -r name; do test -s "/usr/share/doc/$name/copyright"; done; \
    dpkg-query -W -f '${source:Package} (= ${source:Version}), ${Built-Using}, ${Static-Built-Using}\n' \
      | tr ',' '\n' | sed -nE 's/^ *([^ ]+) \(= ([^ ]+)\) *$/\1=\2/p' | LC_ALL=C sort -u > /licenses/sources.txt; \
    test -s /licenses/sources.txt; \
    grep -oE 'https://github\.com/[^/)]+/[^/)]+/archive/[0-9a-f]{40}\.tar\.gz' /licenses/licensing.md > /tmp/mpl; \
    LC_ALL=C sort -u /tmp/mpl >> /licenses/sources.txt; \
    rm /tmp/mpl; \
    actual=$(sha256sum /licenses/sources.txt | cut -d ' ' -f 1); \
    test "$actual" = "$SOURCE_SET" || { echo "The packages have changed: set SOURCE_SET to $actual"; exit 1; }
COPY docs/licenses/swagger-ui /licenses/swagger-ui
COPY --from=build /app/licenses/web /licenses/web
COPY --from=dependencies /app/node_modules node_modules
COPY --from=dependencies /app/packages/sdk packages/sdk
COPY --from=dependencies /app/apps/server apps/server
COPY --from=build /app/packages/sdk/dist packages/sdk/dist
COPY --from=build /app/apps/server/dist apps/server/dist
# Static files only. Nothing that built them, and no dependency of theirs, gets into the image.
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=filters /app/apps/server/assets/filters apps/server/assets/filters
COPY docker/healthcheck.mjs docker/

# The environment overrides a mounted configuration file, so address and port are set here only.
ENV NODE_ENV=production \
    HOME=/tmp \
    PLAYWRIGHT_BROWSERS_PATH=/opt/browsers \
    TRICKSTARR_HOST=0.0.0.0 \
    TRICKSTARR_PORT=8080

ARG VERSION=0.0.0-dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Trickstarr" \
      org.opencontainers.image.description="Discovery and torrent metadata resolution for authorized sources" \
      org.opencontainers.image.url="https://github.com/jfxdev/trickstarr" \
      org.opencontainers.image.source="https://github.com/jfxdev/trickstarr" \
      org.opencontainers.image.documentation="https://github.com/jfxdev/trickstarr/blob/main/docs/container.md" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$REVISION" \
      io.github.jfxdev.trickstarr.sources="https://github.com/jfxdev/trickstarr/releases/tag/sources-$SOURCE_SET"
# What the server and the web UI say about themselves. A file, so that no variable can change it.
RUN printf '{"version":"%s","revision":"%s"}\n' "$VERSION" "$REVISION" > /app/apps/server/build.json

USER 10001:10001
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --start-interval=1s --retries=3 \
  CMD ["node", "--disable-sigusr1", "/app/docker/healthcheck.mjs"]
# tini forwards signals and reaps the processes Chromium leaves behind. Without the option, a signal from any process
# of the same user opens the debugger of Node.js, which reads everything.
ENTRYPOINT ["/usr/bin/tini", "--", "node", "--disable-sigusr1"]
CMD ["/app/apps/server/dist/main.js"]
