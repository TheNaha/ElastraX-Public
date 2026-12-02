ARG BUN_IMAGE=oven/bun:1.3.14-debian@sha256:9dba1a1b43ce28c9d7931bfc4eb00feb63b0114720a0277a8f939ae4dfc9db6f

# ffmpeg/ffprobe: BtbN's static build of the newest FFmpeg *release branch*,
# not a dated autobuild. Old `autobuild-*` releases are deleted upstream, which
# is what broke the previous pin; the `latest` tag's per-branch assets are
# replaced in place with each new build of that branch. Branches are retired
# too (n9.0 vanished while this pin still named it, and the download 404'd), so
# the pinned branch is only a preference: the resolver below falls back to the
# highest published nX.Y branch, then to master.
# Because the content moves, the download is checked against the sha256 GitHub
# publishes for the asset at build time instead of a hardcoded digest, and the
# resolved asset and version are printed into the build log. Docker caches this
# layer: a machine that already built the image keeps its ffmpeg until
# `--no-cache` (CI runners start clean on every run).
# Override the preferred branch (e.g. n8.1, master) with --build-arg FFMPEG_BRANCH=...
FROM ${BUN_IMAGE} AS fetch
ARG TARGETARCH
ARG FFMPEG_BRANCH=n9.1
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    ARCH="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$ARCH" in \
      amd64) FFMPEG_ARCH="linux64";; \
      arm64) FFMPEG_ARCH="linuxarm64";; \
      *) echo "Unsupported architecture: $ARCH"; exit 1;; \
    esac; \
    export FFMPEG_BRANCH FFMPEG_ARCH; \
    resolved=""; \
    for attempt in 1 2 3; do \
      resolved="$(bun -e 'const branch = process.env.FFMPEG_BRANCH; const arch = process.env.FFMPEG_ARCH; const res = await fetch("https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases/tags/latest", { headers: { Accept: "application/vnd.github+json", "User-Agent": "elastrax-docker" } }); if (!res.ok) { console.error(`GitHub API returned ${res.status}`); process.exit(1); } const data = await res.json(); const assets = (data.assets || []).filter((entry) => typeof entry.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(entry.digest)); const pick = (name) => assets.find((entry) => entry.name === name); const series = (name) => { const m = /^ffmpeg-n([0-9]+)[.]([0-9]+)-latest-/.exec(name); return m ? Number(m[1]) * 1000 + Number(m[2]) : -1; }; const wanted = `ffmpeg-${branch}-latest-${arch}-gpl-${branch.replace(/^n/, "")}.tar.xz`; const candidates = assets.filter((entry) => !entry.name.includes("shared") && /^ffmpeg-n[0-9]+[.][0-9]+-latest-[a-z0-9]+-gpl-[0-9]+[.][0-9]+[.]tar[.]xz$/.test(entry.name) && entry.name.includes(`-${arch}-`)); let asset = pick(wanted); if (!asset) { console.error(`Preferred branch asset ${wanted} is not published; using the newest release branch`); asset = candidates.sort((a, b) => series(b.name) - series(a.name))[0]; } if (!asset) asset = pick(`ffmpeg-master-latest-${arch}-gpl.tar.xz`); if (!asset) { console.error(`No usable gpl build published for ${arch}`); process.exit(1); } process.stdout.write(`${asset.name}|${asset.digest.replace(/^sha256:/, "")}`);')" || true; \
      if [ -n "$resolved" ]; then break; fi; \
      if [ "$attempt" -ge 3 ]; then echo "Could not resolve an ffmpeg release asset" >&2; exit 1; fi; \
      sleep $((attempt * 2)); \
    done; \
    FFMPEG_FILE="${resolved%%|*}"; \
    digest="${resolved##*|}"; \
    echo "Resolved ffmpeg asset: ${FFMPEG_FILE}"; \
    FFMPEG_URL="https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/${FFMPEG_FILE}"; \
    curl -fsSL --proto '=https' --tlsv1.2 --retry 5 --retry-delay 2 --retry-connrefused "$FFMPEG_URL" -o /tmp/ffmpeg.tar.xz; \
    printf '%s  %s\n' "$digest" /tmp/ffmpeg.tar.xz | sha256sum -c -; \
    FFMPEG_DIR="${FFMPEG_FILE%.tar.xz}"; \
    mkdir -p /tmp/ffmpeg; \
    tar -xJf /tmp/ffmpeg.tar.xz --strip-components=1 -C /tmp/ffmpeg \
      "${FFMPEG_DIR}/bin/ffmpeg" \
      "${FFMPEG_DIR}/bin/ffprobe"; \
    install -m 0755 /tmp/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg; \
    install -m 0755 /tmp/ffmpeg/bin/ffprobe /usr/local/bin/ffprobe; \
    ffmpeg -version | head -1; \
    rm -rf /tmp/ffmpeg.tar.xz /tmp/ffmpeg

FROM ${BUN_IMAGE} AS install
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN set -eu; \
    attempt=1; \
    until bun install --frozen-lockfile --production; do \
      if [ "$attempt" -ge 3 ]; then exit 1; fi; \
      attempt=$((attempt + 1)); \
      rm -rf node_modules; \
      sleep $((attempt * 2)); \
    done

FROM ${BUN_IMAGE} AS release
ARG YTDLP_VERSION=2026.08.19
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates python3 python3-pip zlib1g ghostscript; \
    rm -rf /var/lib/apt/lists/*; \
    update-ca-certificates; \
    pip3 install --no-cache-dir --break-system-packages "yt-dlp==${YTDLP_VERSION}"; \
    mkdir -p /app/data; \
    gs --version
WORKDIR /app
COPY --from=fetch /usr/local/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=fetch /usr/local/bin/ffprobe /usr/local/bin/ffprobe
COPY --from=install --chown=bun:bun /app/node_modules node_modules
COPY --chown=bun:bun package.json bun.lock bunfig.toml drizzle.config.ts ./
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun drizzle ./drizzle
ENV NODE_ENV=production \
    BUN_CONFIG_DISABLE_DOTENV=1 \
    ELASTRAX_DB_PATH=/app/data/bot.db \
    WEBHOOK_HOST=127.0.0.1 \
    WEBHOOK_PORT=3500
VOLUME ["/app/data"]
EXPOSE 3500
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.WEBHOOK_PORT || '3500') + '/ready').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"
USER bun
ENTRYPOINT ["bun", "run", "src/index.ts"]
