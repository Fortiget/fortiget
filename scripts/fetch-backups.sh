#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# fetch-backups.sh - Fetch global YAML config backups
# ==============================================================================
# Usage:
#   ./fetch-backups.sh [OPTIONS]
#
# Targets (choose one):
#   -d, --device URL        Fetch from a single device URL
#   -t, --target PATH       Read target URLs from a newline-delimited file
#
# Credentials & Output:
#   -u, --user USER         Login username (default: admin)
#   -p, --password PASS     Login secret key (or pass via FETCH_PASSWORD)
#   -c, --config-file PATH  Source a configuration file
#   -o, --output PATH       Output directory (default: ./fortiget-output)
#
# Execution Options:
#       --sequential        Preserve target order instead of shuffling
#   -h, --help              Show this help message and exit
#
# Examples:
#   ./fetch-backups.sh -d https://192.168.1.1 -p 'MySecret' -o ./backups
#   ./fetch-backups.sh -t ./hosts.txt -u ops -p 'MySecret' -o ./backups
#   FETCH_PASSWORD='MySecret' ./fetch-backups.sh
# ==============================================================================

show_help() {
  sed -n '/^# Usage:/,/^# =====/p' "$0" | sed -E 's/^# ?//' | sed '$d'
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_CONFIG_FILE="$SCRIPT_DIR/config/fortiget.conf"
CONFIG_FILE=""
CLI_USER=""
CLI_PASS=""
CLI_OUTPUT=""
CLI_DEVICE=""
CLI_SEQUENTIAL=false
TARGET=""
SEQUENTIAL=false
fail_count=0

# Parse CLI flags
while [[ $# -gt 0 ]]; do
  case "$1" in
    -u|--user)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      CLI_USER="$2"
      shift 2
      ;;
    -p|--password)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      CLI_PASS="$2"
      shift 2
      ;;
    -d|--device)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      CLI_DEVICE="$2"
      shift 2
      ;;
    -t|--target)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      TARGET="$2"
      shift 2
      ;;
    -c|--config-file)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      CONFIG_FILE="$2"
      shift 2
      ;;
    -o|--output)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      CLI_OUTPUT="$2"
      shift 2
      ;;
    --sequential)
      CLI_SEQUENTIAL=true
      shift
      ;;
    -h|--help)
      show_help
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
    *)
      die "Unexpected positional argument: $1 (use -d for a single device or -t for a file)"
      ;;
  esac
done

source "$DEFAULT_CONFIG_FILE"
if [[ -n "$CONFIG_FILE" ]]; then
  [[ -f "$CONFIG_FILE" ]] || die "Config file not found: $CONFIG_FILE"
  source "$CONFIG_FILE"
fi

[[ -n "$CLI_USER" ]] && USER="$CLI_USER"
[[ -n "$CLI_PASS" ]] && PASS="$CLI_PASS"
[[ -n "$CLI_OUTPUT" ]] && OUTPUT_DIR="$CLI_OUTPUT"
[[ "$CLI_SEQUENTIAL" == "true" ]] && SEQUENTIAL=true
[[ -z "${PASS:-}" && -n "${FETCH_PASSWORD:-}" ]] && PASS="$FETCH_PASSWORD"

if [[ -n "$CLI_DEVICE" ]]; then
  devices=("$CLI_DEVICE")
elif [[ -n "$TARGET" ]]; then
  [[ -f "$TARGET" ]] || die "Target file not found: $TARGET"
  mapfile -t devices < "$TARGET"
fi

if [[ ${#devices[@]} -eq 0 ]]; then
  die "Nothing to do: no devices configured"
fi

mkdir -p "$OUTPUT_DIR"

if [[ "$SEQUENTIAL" != "true" ]]; then
  mapfile -t devices < <(printf '%s\n' "${devices[@]}" | shuf)
fi

for dev in "${devices[@]}"; do
  [[ -n "$dev" ]] || continue
  dev_user="${users[$dev]:-$USER}"
  dev_pass="${passwords[$dev]:-$PASS}"

  jar="$(mktemp)"
  output_name="$(printf '%s' "$dev" | sed -E 's#^[a-zA-Z]+://##; s#[^A-Za-z0-9._-]+#_#g')"
  output_file="$OUTPUT_DIR/$output_name.yaml"

  echo "Fetching: $dev"

  if curl --fail --silent --show-error --insecure \
    --cookie-jar "$jar" \
    --data-urlencode "username=$dev_user" \
    --data-urlencode "secretkey=$dev_pass" \
    --data "ajax=1" \
    "$dev/logincheck" --output /dev/null \
    && curl --fail --silent --show-error --insecure \
      --cookie "$jar" \
      "$dev/api/v2/monitor/system/config/backup?destination=file&file_format=yaml&scope=global" \
      --output "$output_file"; then
    echo "Saved: $output_file"
  else
    printf 'Error: failed to fetch backup from %s\n' "$dev" >&2
    ((fail_count += 1))
  fi

  rm -f "$jar"
  echo
done

echo "All finished."
(( fail_count == 0 ))
