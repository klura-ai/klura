FROM debian:bookworm-slim

ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64|arm64) ;; \
      *) echo 'Isolated Chrome supports linux/amd64 and linux/arm64 images.' >&2; exit 1 ;; \
    esac \
    && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && curl -fSL --retry 3 \
      "https://dl.google.com/linux/direct/google-chrome-stable_current_${TARGETARCH}.deb" \
      -o /tmp/google-chrome.deb \
    && apt-get install -y --no-install-recommends \
      /tmp/google-chrome.deb fonts-liberation openbox socat xvfb \
    && rm -rf /tmp/google-chrome.deb /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 klura

COPY --chmod=755 start-browser.sh /usr/local/bin/start-browser
ENV DISPLAY=:99
USER klura
ENTRYPOINT ["/usr/local/bin/start-browser"]
