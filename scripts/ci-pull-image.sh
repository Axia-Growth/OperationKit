#!/usr/bin/env bash
# ci-pull-image.sh — pull a Docker Hub "library/*" image for a CI proof
# script, from a mirror first so an anonymous GitHub Actions runner does not
# hit Docker Hub's per-IP pull-rate limit (401/429 on auth.docker.io), with
# Docker Hub itself as the fallback for anyone running the script locally
# (e.g. behind a login or a private mirror of their own).
#
# Not a library someone imports into an unrelated tool: this is proof-script
# plumbing only, sourced by scripts/session-jail-proof.sh and
# scripts/docker-proxy-proof.sh (and referenced by the proof workflows that
# build Docker images FROM an official image, so the build finds it already
# tagged locally and never pulls it itself).
#
#   source "$(dirname "$0")/ci-pull-image.sh"
#   ci_pull_image debian:bookworm-slim          # pulls + leaves it tagged debian:bookworm-slim
#   ci_pull_image buildpack-deps:bookworm-scm
#
# Env overrides (mainly for tests):
#   CI_IMAGE_MIRROR        default: mirror.gcr.io/library/
#   CI_IMAGE_PULL_RETRIES  default: 3 (total attempts per source, mirror then Docker Hub)
#   CI_IMAGE_PULL_BASE_DELAY  default: 2 (seconds; doubles each retry)

CI_IMAGE_MIRROR="${CI_IMAGE_MIRROR:-mirror.gcr.io/library/}"
CI_IMAGE_PULL_RETRIES="${CI_IMAGE_PULL_RETRIES:-3}"
CI_IMAGE_PULL_BASE_DELAY="${CI_IMAGE_PULL_BASE_DELAY:-2}"

# _ci_pull_retry <image-ref> — docker pull with exponential backoff, no fallback.
_ci_pull_retry() {
  local image="$1" attempt=1 delay="$CI_IMAGE_PULL_BASE_DELAY"
  while [ "$attempt" -le "$CI_IMAGE_PULL_RETRIES" ]; do
    if docker pull -q "$image"; then
      return 0
    fi
    echo "ci-pull-image: attempt $attempt/$CI_IMAGE_PULL_RETRIES failed for $image" >&2
    if [ "$attempt" -lt "$CI_IMAGE_PULL_RETRIES" ]; then
      sleep "$delay"
      delay=$((delay * 2))
    fi
    attempt=$((attempt + 1))
  done
  return 1
}

# ci_pull_image <image:tag> — pull <image:tag> (an official "library/*" image,
# e.g. debian:bookworm-slim) from the mirror and tag the result as
# <image:tag>, so every later reference to that exact name resolves from the
# local cache with no further pull. Falls back to pulling <image:tag> straight
# from Docker Hub if the mirror pull fails. Prints one "image download
# failed: <image:tag>" line and returns non-zero if BOTH sources fail — the
# caller must stop the script right there, not run the rest of the proof rows
# against a missing image.
ci_pull_image() {
  local target="$1"
  if [ -z "$target" ]; then
    echo "ci-pull-image: ci_pull_image called with no image name" >&2
    return 2
  fi
  local mirror_image="${CI_IMAGE_MIRROR}${target}"
  if _ci_pull_retry "$mirror_image"; then
    docker tag "$mirror_image" "$target"
    echo "ci-pull-image: ok via mirror ($mirror_image) -> $target"
    return 0
  fi
  echo "ci-pull-image: mirror pull failed for $target, falling back to Docker Hub" >&2
  if _ci_pull_retry "$target"; then
    echo "ci-pull-image: ok via Docker Hub -> $target"
    return 0
  fi
  echo "image download failed: $target" >&2
  return 1
}
