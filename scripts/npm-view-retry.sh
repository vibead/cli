#!/usr/bin/env bash
# Retry `npm view` until its first line equals the expected value.
#
# Six attempts. NPM_VIEW_DELAYS (default "5 10 20 30 45 60") is the wait, in
# whole seconds, before each attempt. The waits add up to 170 seconds. A match
# returns at once and does not take the remaining waits. After six misses the
# last value is printed on stdout and the script exits 1. A value that is only
# a prefix of the expected value is a miss.
#
# This does not publish a package or move a dist-tag. Refs #74.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: npm-view-retry.sh EXPECTED npm-view-args..." >&2
  exit 2
fi
expected=$1
shift

IFS=' ' read -r -a delays <<< "${NPM_VIEW_DELAYS:-5 10 20 30 45 60}"
if [ "${#delays[@]}" -ne 6 ]; then
  echo "npm view retry needs exactly 6 delays" >&2
  exit 2
fi

last=""
for delay in "${delays[@]}"; do
  case "$delay" in
    ''|*[!0-9]*) echo "npm view retry delay is not a whole number of seconds" >&2; exit 2 ;;
  esac
  if [ "$delay" -gt 0 ]; then
    sleep "$delay"
  fi
  last=$(npm view "$@" 2>/dev/null || true)
  last=${last%%$'\n'*}
  last=${last//$'\r'/}
  last=${last#"${last%%[![:space:]]*}"}
  last=${last%"${last##*[![:space:]]}"}
  if [ "$last" = "$expected" ]; then
    printf '%s\n' "$last"
    exit 0
  fi
done

printf '%s\n' "$last"
echo "npm view $* is '${last}', want '${expected}'" >&2
exit 1
