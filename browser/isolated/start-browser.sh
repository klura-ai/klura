#!/bin/sh
set -eu

# Real Chrome windows live on this display, which is only visible in the VM.
Xvfb "$DISPLAY" -screen 0 1440x1000x24 -nolisten tcp &
xvfb_pid=$!
while [ ! -S /tmp/.X11-unix/X99 ]; do
  kill -0 "$xvfb_pid"
  sleep 0.1
done
openbox &

# Chrome binds DevTools to loopback even inside the VM. Forward it to the
# container port, which the runner publishes on macOS loopback only.
socat TCP-LISTEN:9223,reuseaddr,fork TCP:127.0.0.1:9222 &
exec google-chrome-stable \
  --no-sandbox \
  --no-first-run \
  --no-default-browser-check \
  --remote-debugging-port=9222 \
  --user-data-dir=/home/klura/chrome-profile \
  about:blank
