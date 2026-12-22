# klura with the browser its tools need, for a server or a CI job.
#
#   docker build -f docker/Dockerfile -t klura docker
#   docker run --rm --security-opt seccomp=docker/seccomp-chromium.json \
#     -v klura-data:/data klura call open-meteo.search_locations --input '{"name":"Uppsala"}'
#
# Tools that use a browser need the seccomp profile: Chromium builds its
# sandbox from user namespaces, which Docker's default profile refuses, and
# klura does not start a browser without its sandbox.

FROM node:22-bookworm-slim

# What to install: a version from npm, or a tarball in the build context
# (`--build-arg KLURA_SPEC=/context/klura-runtime-0.7.15.tgz`).
ARG KLURA_SPEC=@klura/runtime

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers

RUN --mount=type=bind,target=/context \
    npm install --global "${KLURA_SPEC}" \
    && node /usr/local/lib/node_modules/@klura/runtime/node_modules/playwright/cli.js \
      install --with-deps --no-shell chromium \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /data && chown node:node /data

# Installed tools, sessions and run results live here; mount a volume to keep them.
ENV KLURA_HOME=/data
VOLUME /data

# Chromium's sandbox refuses to start as root.
USER node
WORKDIR /data
ENTRYPOINT ["klura"]
CMD ["--help"]
