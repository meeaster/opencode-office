# shellcheck shell=bash
# shellcheck disable=SC2034 # read by the scripts that source this
# Shared by run.sh and clean-stores.sh: both reserve a store by creating a
# container named STORE-run from this image, so only one of them holds it.
image=nixos/nix:2.36.0@sha256:746280551ddc1c72177d1a597c05eacac86dfaa18d5d649bf86411278bcd5470
# Docker does not record when a volume was last used.
store_records=$HOME/.local/state/office/test-stores
record_use() { mkdir -p "$store_records" && date +%s >"$store_records/$1"; }
