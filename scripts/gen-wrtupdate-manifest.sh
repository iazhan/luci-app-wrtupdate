#!/bin/bash
# Optional build-time helper: generate a wrtupdate.json release manifest.
# The plugin does NOT require this file; it is only an optional enhancement.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: gen-wrtupdate-manifest.sh --device ID --version VER --asset NAME --sha256 HASH \
       [--published-at TIME] [--notes TEXT] [--output FILE]

Writes the manifest to --output (default stdout).
EOF
}

device=''
version=''
asset=''
sha256=''
published_at=''
notes=''
output=''

while [ $# -gt 0 ]; do
  case "$1" in
    --device) device="${2:-}"; shift 2 ;;
    --version) version="${2:-}"; shift 2 ;;
    --asset) asset="${2:-}"; shift 2 ;;
    --sha256) sha256="${2:-}"; shift 2 ;;
    --published-at) published_at="${2:-}"; shift 2 ;;
    --notes) notes="${2:-}"; shift 2 ;;
    --output) output="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[ -n "$device" ] || { echo "missing --device" >&2; exit 2; }
[ -n "$version" ] || { echo "missing --version" >&2; exit 2; }
[ -n "$asset" ] || { echo "missing --asset" >&2; exit 2; }
if [ -n "$sha256" ] && ! printf '%s' "$sha256" | grep -Eq '^[0-9a-fA-F]{64}$'; then
  echo "--sha256 must be a 64-character hex digest" >&2
  exit 2
fi

render() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$device" "$version" "$asset" "$sha256" "$published_at" "$notes" <<'PY'
import json, sys
device, version, asset, sha256, published_at, notes = sys.argv[1:7]
data = {
    "device": device,
    "version": version,
    "asset": asset,
}
if sha256:
    data["sha256"] = sha256
if published_at:
    data["published_at"] = published_at
if notes:
    data["notes"] = notes
print(json.dumps(data, ensure_ascii=False, indent=2))
PY
  else
    # Fallback for minimal environments: values must not contain control chars.
    printf '{\n  "device": "%s",\n  "version": "%s",\n  "asset": "%s"' \
      "$device" "$version" "$asset"
    if [ -n "$sha256" ]; then
      printf ',\n  "sha256": "%s"' "$sha256"
    fi
    if [ -n "$published_at" ]; then
      printf ',\n  "published_at": "%s"' "$published_at"
    fi
    if [ -n "$notes" ]; then
      notes_escaped=$(printf '%s' "$notes" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | awk '{printf "%s\\n", $0}')
      notes_escaped="${notes_escaped%\\n}"
      printf ',\n  "notes": "%s"' "$notes_escaped"
    fi
    printf '\n}\n'
  fi
}

if [ -n "$output" ]; then
  mkdir -p "$(dirname "$output")"
  render > "$output"
else
  render
fi
