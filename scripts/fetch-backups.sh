#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# fetch-configs.sh - Fetch global YAML config backups over HTTPS
# ==============================================================================
# Usage:
#   ./fetch-configs.sh [OPTIONS]
#
# Targets (choose one):
#   -d, --device HOST       Fetch from a single target host/IP
#   -f, --file PATH         Read targets from a newline-delimited file (default: ../devices.txt)
#
# Credentials & Output:
#   -u, --user USER         Login username (default: admin)
#   -p, --password PASS     Login secretkey (or pass via FETCH_PASSWORD env var)
#   -o, --output PATH       Output directory (for multiple devices) or output file path
#                           (when -d/--device is used; default: . for dir, <dev>.yaml for file)
#
# Execution Options:
#       --no-shuffle        Preserve device list order instead of shuffling
#   -h, --help              Show this help message and exit
#
# Examples:
#   ./fetch-configs.sh -d 192.168.1.1 -p 'MySecret' -o fw1.yaml
#   ./fetch-configs.sh -f ./hosts.txt -u ops -p 'MySecret' -o ./backups --insecure
# ==============================================================================

show_help() {
  sed -n '/^# Usage:/,/^# =====/p' "$0" | sed -E 's/^# ?//' | sed '$d'
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

DEFAULT_CONFIG_FILE="config/fortiget.conf"

# Parse CLI flags
while [[ $# -gt 0 ]]; do
  case "$1" in
    -u|--user)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      USER="$2"
      shift 2
      ;;
    -p|--password)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      PASS="$2"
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
    -o|--output)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      OUTPUT_DIR"$2"
      shift 2
      ;;
    --sequential)
      SEQUENTIAL=true
      shift 2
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
      die "Unexpected positional argument: $1 (use -d for a single device or -f for a file)"
      ;;
  esac
done

source "$DEFAULT_CONFIG_FILE"
source "$CONFIG_FILE"

if [[ ${#devices[@]} -eq 0 ]]; then
  echo "Nothing to do." >&2
  exit 1
fi

mkdir -p "$OUTPUT_DIR"

for dev in "${devices[@]}"; do
  dev_user="${users[$dev]:-$USER}"
  dev_pass="${passwords[$dev]:-$PASS}"

  jar="$(mktemp)"
  trap 'rm -f "$jar"' RETURN
    
  echo "Target: $dev (user=${dev_user:-<none>})"
  curl -k -c $jar --data-urlencode "username=$dev_user" --data-urlencode "secretkey=$dev_pass" -d ajax=1 https://$dev/logincheck -o /dev/null \
  && curl -k -b $jar "https://$dev/api/v2/monitor/system/config/backup?destination=file&file_format=yaml&scope=global" -o "$OUTPUT_DIR/$dev.yaml"
  echo ""
done
 
echo "All finished."
(( fail_count == 0 ))
