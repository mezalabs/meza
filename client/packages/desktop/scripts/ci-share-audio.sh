#!/bin/sh
# CI, in an Ubuntu 22.04 container (the oldest base the helper supports):
# build the share audio helper with warnings as errors, then run its tests
# under ASan and UBSan against that release's PipeWire (0.3.48) and session
# manager. The container is thrown away afterwards.
#
#   docker run --rm -v "$PWD:/desktop" -v "$NODE_DIR:/opt/node:ro" \
#     ubuntu:22.04 /desktop/scripts/ci-share-audio.sh
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  gcc libc6-dev pkg-config libpipewire-0.3-dev \
  pipewire pipewire-bin pipewire-media-session >/dev/null
export PATH="/opt/node/bin:$PATH"
cd /desktop
node scripts/build-share-audio.mjs
node scripts/build-share-audio.mjs --sanitize
# The outputs belong to whoever owns the checkout; the tests run as a user,
# as PipeWire's session manager doesn't serve root's streams.
chown -R "$(stat -c %u:%g /desktop)" native/out
useradd -m tester
su tester -c "PATH=$PATH MEZA_TEST_DISPOSABLE_MACHINE=1 \
  MEZA_TEST_SESSION_MANAGER=pipewire-media-session \
  node scripts/test-share-audio.mjs native/out/meza-share-audio-asan"
