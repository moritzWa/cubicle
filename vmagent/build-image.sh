#!/usr/bin/env bash
# Build the Cubicle Linux base image (official Ubuntu 24.04 arm64 cloud image + vmagent/image/provision-guest.sh).
# Boots a throwaway VM on QEMU/HVF, so it goes through heavy-job on this Mac. Output: ~/.cubicle/images/.
set -euo pipefail
cd "$(dirname "$0")/.."
exec bun src/backend/qemu-image.ts build "$@"
