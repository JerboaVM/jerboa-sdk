#!/bin/sh
# Builds what the SDK runs: the kernel, at the commit of the submodule, and
# the module that reads and writes its disks (burrow).
set -eu
cd "$(dirname "$0")/.."
: "${TOOLCHAIN:=nightly-2026-12-01}"
[ -f kernel/wasm/build.sh ] || git submodule update --init --depth 1 kernel
kernel/wasm/build.sh
cd burrow
cargo "+$TOOLCHAIN" build --locked --release -Zbuild-std=std,panic_abort --target wasm64-unknown-unknown
