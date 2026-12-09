#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME_DIR="$SCRIPT_DIR/.runtime"
LOCAL_NODE_DIR="$RUNTIME_DIR/node"
LOCAL_NODE_BIN="$LOCAL_NODE_DIR/bin"
LOCAL_NODE="$LOCAL_NODE_BIN/node"
NODE_VERSION="v22.21.1"

node_version_ok() {
  local bin="$1"
  "$bin" -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22?0:(v[0]===22?(v[1]>=19?0:1):1))" >/dev/null 2>&1
}

if [ -x "$LOCAL_NODE" ] && node_version_ok "$LOCAL_NODE"; then
  export PATH="$LOCAL_NODE_BIN:$PATH"
  exec "$LOCAL_NODE" "$SCRIPT_DIR/scripts/start.mjs" "$@"
fi

if command -v node >/dev/null 2>&1; then
  SYS_NODE="$(command -v node)"
  if node_version_ok "$SYS_NODE"; then
    exec "$SYS_NODE" "$SCRIPT_DIR/scripts/start.mjs" "$@"
  fi
fi

bootstrap_node() {
  local os_name arch_name platform_key archive_name dir_name expected_sha256
  os_name="$(uname -s)"
  arch_name="$(uname -m)"

  case "$os_name" in
    Darwin) os_name="darwin" ;;
    Linux)  os_name="linux" ;;
    *)
      echo "[Paper Cup] Unsupported OS for automatic Node.js bootstrap: $os_name" >&2
      echo "[Paper Cup] Please install Node.js >= 22.19.0 manually: https://nodejs.org/" >&2
      exit 1
      ;;
  esac

  case "$arch_name" in
    x86_64|amd64) arch_name="x64" ;;
    arm64|aarch64) arch_name="arm64" ;;
    *)
      echo "[Paper Cup] Unsupported CPU architecture for automatic Node.js bootstrap: $arch_name" >&2
      echo "[Paper Cup] Please install Node.js >= 22.19.0 manually: https://nodejs.org/" >&2
      exit 1
      ;;
  esac

  platform_key="${os_name}-${arch_name}"
  dir_name="node-${NODE_VERSION}-${platform_key}"
  archive_name="${dir_name}.tar.gz"

  case "$platform_key" in
    darwin-arm64) expected_sha256="c170d6554fba83d41d25a76cdbad85487c077e51fa73519e41ac885aa429d8af" ;;
    darwin-x64)   expected_sha256="8e3dc89614debe66c2a6ad2313a1adb06eb37db6cd6c40d7de6f7d987f7d1afd" ;;
    linux-x64)    expected_sha256="219a152ea859861d75adea578bdec3dce8143853c13c5187f40c40e77b0143b2" ;;
    linux-arm64)  expected_sha256="c86830dedf77f8941faa6c5a9c863bdfdd1927a336a46943decc06a38f80bfb2" ;;
    *)
      echo "[Paper Cup] No pinned Node.js binary for $platform_key" >&2
      exit 1
      ;;
  esac

  local mirrors=()
  if [ -n "${PAPERCUP_NODE_MIRROR:-}" ]; then
    local custom_item
    IFS=',' read -r -a custom_items <<< "${PAPERCUP_NODE_MIRROR//;/,}"
    for custom_item in "${custom_items[@]}"; do
      custom_item="${custom_item#"${custom_item%%[![:space:]]*}"}"
      custom_item="${custom_item%"${custom_item##*[![:space:]]}"}"
      custom_item="${custom_item%/}"
      if [ -n "$custom_item" ]; then
        mirrors+=("$custom_item")
      fi
    done
  fi
  mirrors+=(
    "https://npmmirror.com/mirrors/node"
    "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release"
    "https://nodejs.org/dist"
  )

  mkdir -p "$RUNTIME_DIR"
  local tmp_dir
  tmp_dir="$(mktemp -d "${RUNTIME_DIR}/node-bootstrap.XXXXXX")"
  local tmp_tar="${tmp_dir}/${archive_name}"
  local staging_dir="${tmp_dir}/staging"
  local backup_dir="${RUNTIME_DIR}/node-backup.$$"

  cleanup_bootstrap() {
    rm -rf "$tmp_dir"
  }
  trap cleanup_bootstrap EXIT

  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    echo "[Paper Cup] Neither sha256sum nor shasum is available to verify Node.js download integrity." >&2
    exit 1
  fi

  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    echo "[Paper Cup] Neither curl nor wget is available to download Node.js." >&2
    echo "[Paper Cup] Please install Node.js >= 22.19.0 manually: https://nodejs.org/" >&2
    exit 1
  fi

  echo "[Paper Cup] Node.js >= 22.19.0 not found. Downloading isolated Node.js ${NODE_VERSION} (${platform_key}) ..."
  local downloaded_ok=0
  local idx=0
  local total="${#mirrors[@]}"
  local base_url download_url actual_sha256
  for base_url in "${mirrors[@]}"; do
    idx=$((idx + 1))
    download_url="${base_url}/${NODE_VERSION}/${archive_name}"
    rm -f "$tmp_tar"
    echo "[Paper Cup] [${idx}/${total}] Downloading from ${download_url} ..."
    if command -v curl >/dev/null 2>&1; then
      if ! curl -fL --progress-bar --connect-timeout 15 --speed-time 20 --speed-limit 10240 --retry 1 --retry-delay 2 -o "$tmp_tar" "$download_url"; then
        echo "[Paper Cup] [${idx}/${total}] Download failed from ${download_url}." >&2
        continue
      fi
    else
      if ! wget --connect-timeout=15 --read-timeout=20 --tries=2 -O "$tmp_tar" "$download_url"; then
        echo "[Paper Cup] [${idx}/${total}] Download failed from ${download_url}." >&2
        continue
      fi
    fi

    actual_sha256=""
    if command -v sha256sum >/dev/null 2>&1; then
      actual_sha256="$(sha256sum "$tmp_tar" | awk '{print $1}')"
    else
      actual_sha256="$(shasum -a 256 "$tmp_tar" | awk '{print $1}')"
    fi

    if [ "$actual_sha256" != "$expected_sha256" ]; then
      echo "[Paper Cup] [${idx}/${total}] SHA-256 mismatch for ${archive_name} (expected ${expected_sha256}, got ${actual_sha256})." >&2
      rm -f "$tmp_tar"
      continue
    fi

    downloaded_ok=1
    break
  done

  if [ "$downloaded_ok" -ne 1 ]; then
    echo "[Paper Cup] Failed to download verified Node.js ${NODE_VERSION} from all mirrors." >&2
    echo "[Paper Cup] Please check your network/proxy, optionally set PAPERCUP_NODE_MIRROR, or install Node.js >= 22.19.0 manually: https://nodejs.org/" >&2
    exit 1
  fi

  mkdir -p "$staging_dir"
  tar -xzf "$tmp_tar" -C "$staging_dir"

  if [ ! -x "${staging_dir}/${dir_name}/bin/node" ]; then
    echo "[Paper Cup] Extracted archive is missing expected bin/node." >&2
    exit 1
  fi

  if [ -e "$LOCAL_NODE_DIR" ]; then
    mv "$LOCAL_NODE_DIR" "$backup_dir"
  fi
  if mv "${staging_dir}/${dir_name}" "$LOCAL_NODE_DIR"; then
    rm -rf "$backup_dir"
  else
    if [ -e "$backup_dir" ] && [ ! -e "$LOCAL_NODE_DIR" ]; then
      mv "$backup_dir" "$LOCAL_NODE_DIR"
    fi
    echo "[Paper Cup] Failed to place isolated Node.js into ${LOCAL_NODE_DIR}." >&2
    exit 1
  fi

  trap - EXIT
  cleanup_bootstrap
}

bootstrap_node
export PATH="$LOCAL_NODE_BIN:$PATH"
exec "$LOCAL_NODE" "$SCRIPT_DIR/scripts/start.mjs" "$@"
