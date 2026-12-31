#!/bin/sh
set -eu

# Thermite v1 Machine Join Bootstrapper (POSIX sh, Linux & macOS).
# Usage:
#   curl -fsSL https://usethermite.com/join.sh | sh -s -- <control-url> --token <tok> [options]

CONTROL_URL=""
JOIN_TOKEN=""
PAIR_TOKEN="" VIA_MODE="" SIGNAL_URL="" TURN_URL="" TS_KEY_FILE=""
RUNNER_NAME=""
WALL_MODE=""
CONFIG_DIR=""
CONFIG_DIR_EXPLICIT=0
DEVICE_PLUGINS=""
ARTIFACT_PLUGINS=""
NO_ARTIFACT_PLUGINS=0
REFRESH_CLI=0
UPGRADE_MODE=0
DRY_RUN=0
ASSUME_YES="${THERMITE_YES:-0}"
VERSION="${THERMITE_VERSION:-v1.0.0-alpha.5}"
THERMITE_SOURCE_DIR="${THERMITE_SOURCE_DIR:-}"
THERMITE_RUNNER_APP_DIR="${THERMITE_RUNNER_APP_DIR:-}"
THERMITE_APP_TARBALL_URL="${THERMITE_APP_TARBALL_URL:-}"
THERMITE_BIN_LINK="${THERMITE_BIN_LINK:-/usr/local/bin/thermite}"
THERMITE_SYSTEMD_DIR="${THERMITE_SYSTEMD_DIR:-/etc/systemd/system}"
THERMITE_LAUNCHD_PLIST="${THERMITE_LAUNCHD_PLIST:-/Library/LaunchDaemons/com.usethermite.runner.plist}"
THERMITE_NODE_VERSION="${THERMITE_NODE_VERSION:-22.23.4}"
THERMITE_NODE_DIST_URL="${THERMITE_NODE_DIST_URL:-https://nodejs.org/dist}"
THERMITE_WALL_IMAGE="${THERMITE_WALL_IMAGE:-docker.io/library/alpine:3.20}"
THERMITE_CDI_OUTPUT="${THERMITE_CDI_OUTPUT:-/etc/cdi/nvidia.yaml}"
THERMITE_LOCAL_HOST_JSON="${THERMITE_LOCAL_HOST_JSON:-/var/lib/thermite/data/local-host.json}"
THERMITE_LOCAL_RUNNER_DIR="${THERMITE_LOCAL_RUNNER_DIR:-/var/lib/thermite-runner}"

usage() {
  cat <<'EOF'
Thermite v1 Machine Join Bootstrapper

Usage:
  curl -fsSL https://usethermite.com/join.sh | sh -s -- --pair <thm_pair_v1_...> [options]
  curl -fsSL https://usethermite.com/join.sh | sh -s -- <control-url> --token <tok> [options]
  curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade [options]
  sh join.sh <control-url> --token <tok> [options]

Options:
  --upgrade             Upgrade an already-enrolled runner bundle in place (preserves runner.json/runner.nk; no token needed)
  --version <tag>       Release tag to install or upgrade to (default: THERMITE_VERSION or v1.0.0-alpha.5)
  --pair <tok>          One-time P2P pairing token (or THERMITE_PAIR_TOKEN); optional --via, --signal-url, --turn, --tailscale-auth-key-file
  --token <tok>         One-time join token minted by Control (required without --pair or --upgrade)
  --name <label>        Friendly machine label in Compute (default: hostname)
  --wall <mode>         Execution wall: container or host (default: container on Linux, host on macOS)
  --config-dir <dir>    Directory for runner.json and runner.nk (default: /var/lib/thermite/runner)
  --device-plugin <id>  Enable a runner device plugin (repeatable, e.g. device-rocm, device-vulkan)
  --artifact-plugin <id> Enable a runner artifact plugin (repeatable; overrides Control auto-recommend)
  --no-artifact-plugins Do not auto-enable recommended runner artifact plugins on join
  --refresh-cli         Re-install/refresh the runner CLI bundle instead of reusing an existing CLI
  --dry-run             Print preflight and join/upgrade plan without mutating disk or burning tokens
  -y, --yes             Auto-approve the join/upgrade plan without prompting (or THERMITE_YES=1)
  -h, --help            Show this help message
EOF
}

die() {
  printf 'join.sh: error: %s\n' "$*" >&2
  exit 1
}

info() {
  printf 'join.sh: %s\n' "$*"
}

is_yes_flag() {
  case "${1:-}" in
    1|true|TRUE|True|yes|YES|Yes) return 0 ;;
    *) return 1 ;;
  esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --upgrade)
      UPGRADE_MODE=1
      shift
      ;;
    --version)
      [ $# -ge 2 ] || die "--version requires a value."
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    --pair|--via|--signal-url|--turn|--tailscale-auth-key-file)
      [ $# -ge 2 ] || die "$1 requires a value."
      case "$1" in --pair) PAIR_TOKEN="$2";; --via) VIA_MODE="$2";; --signal-url) SIGNAL_URL="$2";; --turn) TURN_URL="$2";; *) TS_KEY_FILE="$2";; esac
      shift 2 ;;
    --pair=*|--via=*|--signal-url=*|--turn=*|--tailscale-auth-key-file=*)
      _v="${1#*=}"
      case "$1" in --pair=*) PAIR_TOKEN="$_v";; --via=*) VIA_MODE="$_v";; --signal-url=*) SIGNAL_URL="$_v";; --turn=*) TURN_URL="$_v";; *) TS_KEY_FILE="$_v";; esac
      shift ;;
    --token)
      [ $# -ge 2 ] || die "--token requires a value."
      JOIN_TOKEN="$2"
      shift 2
      ;;
    --token=*)
      JOIN_TOKEN="${1#*=}"
      shift
      ;;
    --name)
      [ $# -ge 2 ] || die "--name requires a value."
      RUNNER_NAME="$2"
      shift 2
      ;;
    --name=*)
      RUNNER_NAME="${1#*=}"
      shift
      ;;
    --wall)
      [ $# -ge 2 ] || die "--wall requires 'container' or 'host'."
      WALL_MODE="$2"
      shift 2
      ;;
    --wall=*)
      WALL_MODE="${1#*=}"
      shift
      ;;
    --config-dir)
      [ $# -ge 2 ] || die "--config-dir requires a directory path."
      CONFIG_DIR="$2"
      CONFIG_DIR_EXPLICIT=1
      shift 2
      ;;
    --config-dir=*)
      CONFIG_DIR="${1#*=}"
      CONFIG_DIR_EXPLICIT=1
      shift
      ;;
    --device-plugin)
      [ $# -ge 2 ] || die "--device-plugin requires a plugin slug."
      case "$2" in
        ''|[!a-z0-9]*|*[!a-z0-9-]*) die "Invalid --device-plugin '${2}'." ;;
      esac
      DEVICE_PLUGINS="${DEVICE_PLUGINS:+${DEVICE_PLUGINS} }$2"
      shift 2
      ;;
    --device-plugin=*)
      _dp="${1#*=}"
      case "$_dp" in
        ''|[!a-z0-9]*|*[!a-z0-9-]*) die "Invalid --device-plugin '${_dp}'." ;;
      esac
      DEVICE_PLUGINS="${DEVICE_PLUGINS:+${DEVICE_PLUGINS} }${_dp}"
      shift
      ;;
    --artifact-plugin)
      [ $# -ge 2 ] || die "--artifact-plugin requires a plugin slug."
      case "$2" in
        ''|[!a-z]*|*[!a-z0-9-]*) die "Invalid --artifact-plugin '${2}'." ;;
      esac
      ARTIFACT_PLUGINS="${ARTIFACT_PLUGINS:+${ARTIFACT_PLUGINS} }$2"
      shift 2
      ;;
    --artifact-plugin=*)
      _ap="${1#*=}"
      case "$_ap" in
        ''|[!a-z]*|*[!a-z0-9-]*) die "Invalid --artifact-plugin '${_ap}'." ;;
      esac
      ARTIFACT_PLUGINS="${ARTIFACT_PLUGINS:+${ARTIFACT_PLUGINS} }${_ap}"
      shift
      ;;
    --no-artifact-plugins)
      NO_ARTIFACT_PLUGINS=1
      shift
      ;;
    --refresh-cli)
      REFRESH_CLI=1
      shift
      ;;
    --)
      shift
      break
      ;;
    -*)
      die "Unknown option: $1 (try --help)"
      ;;
    *)
      if [ -n "$CONTROL_URL" ]; then
        die "Unexpected positional argument: $1"
      fi
      CONTROL_URL="$1"
      shift
      ;;
  esac
done

case "$VERSION" in
  ''|*[!A-Za-z0-9._+-]*) die "Invalid version '${VERSION}'." ;;
esac
if [ "$NO_ARTIFACT_PLUGINS" -eq 1 ] && [ -n "$ARTIFACT_PLUGINS" ]; then
  die "--artifact-plugin cannot be combined with --no-artifact-plugins."
fi
if [ "$UPGRADE_MODE" -eq 1 ]; then
  if [ -n "$PAIR_TOKEN" ] || [ -n "$JOIN_TOKEN" ]; then
    die "--upgrade cannot be combined with --token or --pair (existing enrollment is preserved without a join token)."
  fi
  if [ -n "$CONTROL_URL" ]; then
    die "--upgrade does not take a positional <control-url> (existing runner.json is preserved; use --version <tag> or THERMITE_VERSION to select a release)."
  fi
else
  [ -n "$PAIR_TOKEN$CONTROL_URL$JOIN_TOKEN" ] || PAIR_TOKEN="${THERMITE_PAIR_TOKEN:-}"
  case "$VIA_MODE" in ""|auto|direct|tailscale|wireguard|webrtc) ;; *) die "Invalid --via '${VIA_MODE}'." ;; esac
  case "$SIGNAL_URL" in ""|ws://*|wss://*) ;; *) die "Invalid --signal-url '${SIGNAL_URL}': must start with ws:// or wss://." ;; esac
  case "$TURN_URL" in ""|turn:*|turns:*) ;; *) die "Invalid --turn: must start with turn: or turns:." ;; esac
  if [ -n "$PAIR_TOKEN" ]; then
    case "$PAIR_TOKEN" in *[!A-Za-z0-9._:-]*) die "Invalid characters in --pair." ;; esac
  else
    [ -n "$CONTROL_URL" ] || die "Missing <control-url> (or --pair <tok>). Run with --help for usage."
    [ -n "$JOIN_TOKEN" ] || die "Missing required --token <tok>."
    case "$CONTROL_URL" in http://*|https://*) ;; *) die "Invalid <control-url> '${CONTROL_URL}': must start with http:// or https://." ;; esac
    CONTROL_URL="${CONTROL_URL%/}"
    case "$JOIN_TOKEN" in *[!A-Za-z0-9._:-]*) die "Invalid characters in --token." ;; esac
  fi
fi

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

case "$OS_NAME" in
  Linux)
    SERVICE_KIND="systemd"
    [ -n "$WALL_MODE" ] || WALL_MODE="container"
    [ -n "$CONFIG_DIR" ] || CONFIG_DIR="${THERMITE_RUNNER_CONFIG_DIR:-/var/lib/thermite/runner}"
    [ -n "$THERMITE_RUNNER_APP_DIR" ] || THERMITE_RUNNER_APP_DIR="/opt/thermite/app"
    ;;
  Darwin)
    SERVICE_KIND="launchd"
    [ -n "$WALL_MODE" ] || WALL_MODE="host"
    # Matches deploy/launchd/com.usethermite.runner.plist default config dir.
    [ -n "$CONFIG_DIR" ] || CONFIG_DIR="${THERMITE_RUNNER_CONFIG_DIR:-/var/lib/thermite/runner}"
    [ -n "$THERMITE_RUNNER_APP_DIR" ] || THERMITE_RUNNER_APP_DIR="/usr/local/lib/thermite/app"
    ;;
  *)
    die "Unsupported OS '${OS_NAME}'. Supported platforms: Linux and macOS."
    ;;
esac

case "$ARCH_NAME" in
  x86_64|amd64|aarch64|arm64) ;;
  *) die "Unsupported architecture '${ARCH_NAME}' (expected x86_64 or arm64/aarch64)." ;;
esac

case "$WALL_MODE" in
  container|host) ;;
  *) die "Invalid --wall '${WALL_MODE}': expected 'container' or 'host'." ;;
esac

if [ "$UPGRADE_MODE" -eq 1 ]; then
  if [ "$CONFIG_DIR_EXPLICIT" -eq 0 ] && [ ! -f "${CONFIG_DIR}/runner.json" ] && [ -f "${THERMITE_LOCAL_RUNNER_DIR}/runner.json" ]; then
    CONFIG_DIR="$THERMITE_LOCAL_RUNNER_DIR"
  fi
  _cfg_norm="${CONFIG_DIR%/}"
  _app_norm="${THERMITE_RUNNER_APP_DIR%/}"
  case "$_cfg_norm" in
    "$_app_norm"|"$_app_norm"/*)
      die "Refusing --upgrade: CONFIG_DIR (${CONFIG_DIR}) must not equal or be inside THERMITE_RUNNER_APP_DIR (${THERMITE_RUNNER_APP_DIR})."
      ;;
  esac
  if [ ! -f "${CONFIG_DIR}/runner.json" ]; then
    die "No existing enrolled runner config found at ${CONFIG_DIR}/runner.json. Enroll this machine first without --upgrade, or pass --config-dir <dir>."
  fi
  if [ ! -f "${CONFIG_DIR}/runner.nk" ]; then
    die "No existing enrolled runner NKey found at ${CONFIG_DIR}/runner.nk. Enroll this machine first without --upgrade, or pass --config-dir <dir>."
  fi
  if [ ! -s "${CONFIG_DIR}/runner.json" ]; then
    die "Existing runner config at ${CONFIG_DIR}/runner.json is empty. Re-enroll this machine or restore runner.json before running --upgrade."
  fi
  if [ ! -s "${CONFIG_DIR}/runner.nk" ]; then
    die "Existing runner NKey at ${CONFIG_DIR}/runner.nk is empty. Re-enroll this machine or restore runner.nk before running --upgrade."
  fi
fi

if [ -x "/opt/thermite/node/bin/node" ]; then
  PATH="/opt/thermite/node/bin:${PATH}"
  export PATH
fi
if [ -x "${THERMITE_RUNNER_APP_DIR}/node/bin/node" ]; then
  PATH="${THERMITE_RUNNER_APP_DIR}/node/bin:${PATH}"
  export PATH
fi

check_node_version() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  _ver="$(node -v 2>/dev/null || true)"
  _clean="${_ver#v}"
  _maj="${_clean%%.*}"
  _rest="${_clean#*.}"
  _min="${_rest%%.*}"
  case "$_maj" in ''|*[!0-9]*) return 1 ;; esac
  case "$_min" in ''|*[!0-9]*) return 1 ;; esac
  if [ "$_maj" -gt 22 ]; then
    return 0
  fi
  if [ "$_maj" -eq 22 ] && [ "$_min" -ge 19 ]; then
    return 0
  fi
  return 1
}

_node_ver_label="${THERMITE_NODE_VERSION#v}"
NODE_STATUS="missing (will install official Node.js v${_node_ver_label} into ${THERMITE_RUNNER_APP_DIR}/node)"
if check_node_version; then
  NODE_STATUS="$(node -v)"
elif command -v node >/dev/null 2>&1; then
  NODE_STATUS="$(node -v) (needs >= 22.19; will install official Node.js v${_node_ver_label} into ${THERMITE_RUNNER_APP_DIR}/node)"
fi

THERMITE_BIN="${THERMITE_BIN:-}"
if [ "$REFRESH_CLI" -eq 1 ]; then
  THERMITE_BIN=""
elif [ -n "$THERMITE_BIN" ] && [ -x "$THERMITE_BIN" ]; then
  :
elif [ -n "$THERMITE_SOURCE_DIR" ]; then
  THERMITE_BIN=""
elif command -v thermite >/dev/null 2>&1; then
  THERMITE_BIN="$(command -v thermite)"
elif [ -x "$THERMITE_BIN_LINK" ]; then
  THERMITE_BIN="$THERMITE_BIN_LINK"
else
  THERMITE_BIN=""
fi

read_json_version_field() {
  [ -f "$1" ] || return 0
  sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" 2>/dev/null | head -n 1 || true
}

read_existing_cli_version() {
  _ver_cand=""
  if [ -n "$THERMITE_BIN" ] && [ -r "$THERMITE_BIN" ]; then
    _wrap_app="$(sed -n "s|.*'\([^']*\)/packages/cli/src/bin\.ts'.*|\1|p" "$THERMITE_BIN" 2>/dev/null | head -n 1 || true)"
    if [ -n "$_wrap_app" ]; then
      _ver_cand="$(read_json_version_field "${_wrap_app}/packages/runner/package.json")"
      [ -n "$_ver_cand" ] || _ver_cand="$(read_json_version_field "${_wrap_app}/package.json")"
    fi
  fi
  if [ -z "$_ver_cand" ]; then
    _ver_cand="$(read_json_version_field "${THERMITE_RUNNER_APP_DIR}/packages/runner/package.json")"
  fi
  if [ -z "$_ver_cand" ]; then
    _ver_cand="$(read_json_version_field "${THERMITE_RUNNER_APP_DIR}/package.json")"
  fi
  case "$_ver_cand" in
    ''|*[!A-Za-z0-9._+-]*) ;;
    *) printf '%s' "${_ver_cand#v}" ;;
  esac
}

detect_pkg_mgr() {
  if command -v apt-get >/dev/null 2>&1; then
    printf 'apt-get'
  elif command -v dnf >/dev/null 2>&1; then
    printf 'dnf'
  elif command -v zypper >/dev/null 2>&1; then
    printf 'zypper'
  elif command -v pacman >/dev/null 2>&1; then
    printf 'pacman'
  else
    printf ''
  fi
}

detect_container_engine() {
  if command -v podman >/dev/null 2>&1; then
    printf 'podman'
  elif command -v docker >/dev/null 2>&1; then
    printf 'docker'
  else
    printf ''
  fi
}

has_nvidia_gpu() {
  command -v nvidia-smi >/dev/null 2>&1 || [ -e /dev/nvidia0 ]
}

has_group_name() {
  if command -v getent >/dev/null 2>&1; then
    getent group "$1" >/dev/null 2>&1
  elif [ -r /etc/group ]; then
    awk -F: -v g="$1" '$1 == g { found = 1 } END { exit !found }' /etc/group
  else
    return 1
  fi
}

detect_device_summary() {
  _ds=""
  if [ "$OS_NAME" = "Darwin" ] && [ "$ARCH_NAME" = "arm64" ]; then
    _ds="Apple Metal (host wall)"
  fi
  if has_nvidia_gpu; then
    if [ -f "$THERMITE_CDI_OUTPUT" ] || [ -f /var/run/cdi/nvidia.yaml ]; then
      _cdi_st="CDI ready"
    elif [ "$WALL_MODE" = "container" ]; then
      _cdi_st="CDI missing (run: sudo nvidia-ctk cdi generate --output=${THERMITE_CDI_OUTPUT})"
    else
      _cdi_st="host wall"
    fi
    _ds="${_ds:+${_ds}, }NVIDIA CUDA (${_cdi_st})"
  fi
  if [ -e /dev/kfd ]; then
    if command -v rocm-smi >/dev/null 2>&1; then
      _ds="${_ds:+${_ds}, }AMD ROCm (/dev/kfd, rocm-smi ready — auto-enables device-rocm)"
    else
      _ds="${_ds:+${_ds}, }AMD ROCm (/dev/kfd, rocm-smi missing — CPU-only fallback)"
    fi
  elif [ -d /dev/dri ]; then
    _ds="${_ds:+${_ds}, }DRI/Vulkan (/dev/dri)"
  fi
  printf '%s' "${_ds:-CPU only (device-cpu)}"
}

print_join_plan() {
  _plan_node_ver="${THERMITE_NODE_VERSION#v}"
  _plan_dist_url="${THERMITE_NODE_DIST_URL%/}"
  case "$OS_NAME" in
    Linux) _plan_node_os="linux" ;;
    Darwin) _plan_node_os="darwin" ;;
    *) _plan_node_os="$OS_NAME" ;;
  esac
  case "$ARCH_NAME" in
    x86_64|amd64) _plan_node_arch="x64" ;;
    aarch64|arm64) _plan_node_arch="arm64" ;;
    *) _plan_node_arch="$ARCH_NAME" ;;
  esac
  _plan_node_dest="${THERMITE_RUNNER_APP_DIR%/}/node"
  _plan_node_url="${_plan_dist_url}/v${_plan_node_ver}/node-v${_plan_node_ver}-${_plan_node_os}-${_plan_node_arch}.tar.gz"

  if check_node_version; then
    _plan_node="already installed ($(node -v))"
  elif [ "$OS_NAME" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    _plan_node="install node@22 via Homebrew (fallback: download ${_plan_node_url}, SHA-256 verified -> ${_plan_node_dest})"
  else
    _plan_node="download ${_plan_node_url} (SHA-256 verified) -> ${_plan_node_dest}"
  fi

  if [ "$REFRESH_CLI" -eq 1 ]; then
    if [ -n "$THERMITE_SOURCE_DIR" ] && [ -f "${THERMITE_SOURCE_DIR}/packages/cli/src/bin.ts" ]; then
      _plan_cli="refresh bundle from ${THERMITE_SOURCE_DIR} (--refresh-cli) -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
    else
      _plan_tar_url="${THERMITE_APP_TARBALL_URL:-https://github.com/iammrduncan/thermite/archive/refs/tags/${VERSION}.tar.gz}"
      _plan_cli="refresh bundle from ${_plan_tar_url} (--refresh-cli) -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
    fi
  elif [ -n "$THERMITE_BIN" ]; then
    _existing_ver="$(read_existing_cli_version)"
    _want_ver="${VERSION#v}"
    if [ -n "$_existing_ver" ] && [ "$_existing_ver" != "$_want_ver" ]; then
      _plan_cli="reusing existing CLI: ${THERMITE_BIN} (installed v${_existing_ver}, requested ${VERSION} — pass --refresh-cli or --upgrade to update)"
    elif [ -n "$_existing_ver" ]; then
      _plan_cli="reusing existing CLI: ${THERMITE_BIN} (v${_existing_ver})"
    else
      _plan_cli="reusing existing CLI: ${THERMITE_BIN}"
    fi
  elif [ -f "${THERMITE_RUNNER_APP_DIR}/packages/cli/src/bin.ts" ]; then
    _plan_cli="reusing bundle at ${THERMITE_RUNNER_APP_DIR}; write wrapper -> ${THERMITE_RUNNER_APP_DIR}/bin/thermite + ${THERMITE_BIN_LINK}"
  elif [ -n "$THERMITE_SOURCE_DIR" ] && [ -f "${THERMITE_SOURCE_DIR}/packages/cli/src/bin.ts" ]; then
    if [ -d "${THERMITE_SOURCE_DIR}/node_modules" ]; then
      _plan_cli="copy from ${THERMITE_SOURCE_DIR} -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
    else
      _plan_cli="copy from ${THERMITE_SOURCE_DIR} + npm ci --omit=dev -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
    fi
  else
    _plan_tar_url="${THERMITE_APP_TARBALL_URL:-https://github.com/iammrduncan/thermite/archive/refs/tags/${VERSION}.tar.gz}"
    _plan_cli="download ${_plan_tar_url} + npm ci --omit=dev -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
  fi

  if [ -n "$PAIR_TOKEN" ]; then
    _plan_target="auto-negotiated via --pair"
  else
    _plan_target="${CONTROL_URL}"
  fi

  if command -v git >/dev/null 2>&1; then
    _plan_git="already installed ($(git --version 2>/dev/null || printf 'git'))"
  elif [ "$OS_NAME" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    _plan_git="install git via Homebrew"
  elif [ "$OS_NAME" = "Linux" ] && [ "$(id -u)" -eq 0 ]; then
    _plan_git_pm="$(detect_pkg_mgr)"
    if [ -n "$_plan_git_pm" ]; then
      _plan_git="install git via ${_plan_git_pm}"
    else
      _plan_git="missing (install git manually)"
    fi
  elif [ "$OS_NAME" = "Linux" ]; then
    _plan_git="missing (re-run with sudo so join.sh can install git, or install git manually)"
  else
    _plan_git="missing (install git manually)"
  fi

  _plan_engine_line=""
  if [ "$OS_NAME" = "Linux" ] && [ "$WALL_MODE" = "container" ]; then
    _plan_eng="$(detect_container_engine)"
    _plan_cdi=""
    if command -v nvidia-ctk >/dev/null 2>&1 && [ ! -f "$THERMITE_CDI_OUTPUT" ] && [ "$(id -u)" -eq 0 ]; then
      _plan_cdi=" + generate ${THERMITE_CDI_OUTPUT} via nvidia-ctk"
    fi
    if [ -n "$_plan_eng" ]; then
      _plan_engine="already installed (${_plan_eng})${_plan_cdi}"
    elif [ "$(id -u)" -eq 0 ]; then
      _plan_pm="$(detect_pkg_mgr)"
      if [ -n "$_plan_pm" ]; then
        _plan_engine="install podman via ${_plan_pm}${_plan_cdi} + pull ${THERMITE_WALL_IMAGE}"
      else
        _plan_engine="missing (install podman or docker manually, or pass --wall host)"
      fi
    else
      _plan_engine="missing (re-run with sudo so join.sh can install podman, install podman/docker manually, or pass --wall host)"
    fi
    _plan_engine_line="
  Container engine: ${_plan_engine}"
  fi

  _plan_devices="$(detect_device_summary)"
  _plan_service_line=""
  if [ "$SERVICE_KIND" = "systemd" ]; then
    if [ "$(id -u)" -eq 0 ] && has_systemd_runtime; then
      _plan_service_line="
  Service: install & start ${THERMITE_SYSTEMD_DIR}/thermite-runner.service"
    else
      _plan_service_line="
  Service: generate ${CONFIG_DIR}/service/thermite-runner.service (manual sudo activation)"
    fi
  fi

  cat <<EOF

Join plan (changes to be made on this machine):
  Node.js: ${_plan_node}
  Git: ${_plan_git}${_plan_engine_line}
  Devices / CDI: ${_plan_devices}
  Thermite runner CLI: ${_plan_cli}
  Enrollment target: ${CONFIG_DIR} (wall: ${WALL_MODE}, service: ${SERVICE_KIND}, control: ${_plan_target})${_plan_service_line}
EOF
}

has_systemd_runtime() {
  [ "$SERVICE_KIND" = "systemd" ] || return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  [ -d /run/systemd/system ] || [ "$THERMITE_SYSTEMD_DIR" != "/etc/systemd/system" ]
}

has_systemd_runner_service() {
  command -v systemctl >/dev/null 2>&1 || return 1
  _unit_out="$(systemctl list-unit-files thermite-runner.service 2>/dev/null || true)"
  case "$_unit_out" in
    *thermite-runner.service*) return 0 ;;
    *) return 1 ;;
  esac
}

detect_launchd_runner_target() {
  command -v launchctl >/dev/null 2>&1 || return 1
  if launchctl print system/com.usethermite.runner >/dev/null 2>&1; then
    printf 'system'
    return 0
  fi
  _uid="$(id -u 2>/dev/null || printf '')"
  if [ -n "$_uid" ] && launchctl print "gui/${_uid}/com.usethermite.runner" >/dev/null 2>&1; then
    printf 'gui/%s' "$_uid"
    return 0
  fi
  if [ -f "$THERMITE_LAUNCHD_PLIST" ]; then
    printf 'system-plist'
    return 0
  fi
  if [ -n "${HOME:-}" ] && [ -f "${HOME}/Library/LaunchAgents/com.usethermite.runner.plist" ]; then
    printf 'user-plist'
    return 0
  fi
  if launchctl list com.usethermite.runner >/dev/null 2>&1; then
    printf 'legacy'
    return 0
  fi
  return 1
}

restart_runner_service() {
  if [ "$SERVICE_KIND" = "systemd" ]; then
    if has_systemd_runner_service; then
      info "restarting systemd service thermite-runner.service"
      systemctl restart thermite-runner.service \
        || die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart thermite-runner.service. Restart manually with: sudo systemctl restart thermite-runner.service"
      info "restarted thermite-runner.service"
      systemctl --no-pager status thermite-runner.service || true
    else
      info "systemd service thermite-runner.service is not installed; restart your runner process to use the upgraded bundle"
    fi
    return 0
  fi

  _ld_target="$(detect_launchd_runner_target || true)"
  case "$_ld_target" in
    system)
      info "restarting launchd service system/com.usethermite.runner"
      if ! launchctl kickstart -k system/com.usethermite.runner >/dev/null 2>&1; then
        if [ -f "$THERMITE_LAUNCHD_PLIST" ]; then
          launchctl unload "$THERMITE_LAUNCHD_PLIST" >/dev/null 2>&1 || true
          launchctl load -w "$THERMITE_LAUNCHD_PLIST" \
            || die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart com.usethermite.runner. Run: sudo launchctl kickstart -k system/com.usethermite.runner"
        else
          die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart com.usethermite.runner. Run: sudo launchctl kickstart -k system/com.usethermite.runner"
        fi
      fi
      info "restarted launchd service com.usethermite.runner"
      ;;
    gui/*)
      info "restarting launchd service ${_ld_target}/com.usethermite.runner"
      if ! launchctl kickstart -k "${_ld_target}/com.usethermite.runner" >/dev/null 2>&1; then
        _user_plist="${HOME:-}/Library/LaunchAgents/com.usethermite.runner.plist"
        if [ -f "$_user_plist" ]; then
          launchctl unload "$_user_plist" >/dev/null 2>&1 || true
          launchctl load -w "$_user_plist" \
            || die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart com.usethermite.runner."
        else
          die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart com.usethermite.runner."
        fi
      fi
      info "restarted launchd service com.usethermite.runner"
      ;;
    system-plist)
      info "restarting launchd service from ${THERMITE_LAUNCHD_PLIST}"
      if ! launchctl kickstart -k system/com.usethermite.runner >/dev/null 2>&1; then
        launchctl unload "$THERMITE_LAUNCHD_PLIST" >/dev/null 2>&1 || true
        launchctl load -w "$THERMITE_LAUNCHD_PLIST" \
          || die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart com.usethermite.runner. Run: sudo launchctl kickstart -k system/com.usethermite.runner"
      fi
      info "restarted launchd service com.usethermite.runner"
      ;;
    user-plist)
      _user_plist="${HOME}/Library/LaunchAgents/com.usethermite.runner.plist"
      info "restarting launchd service from ${_user_plist}"
      _uid="$(id -u 2>/dev/null || printf '')"
      if [ -z "$_uid" ] || ! launchctl kickstart -k "gui/${_uid}/com.usethermite.runner" >/dev/null 2>&1; then
        launchctl unload "$_user_plist" >/dev/null 2>&1 || true
        launchctl load -w "$_user_plist" \
          || die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart com.usethermite.runner."
      fi
      info "restarted launchd service com.usethermite.runner"
      ;;
    legacy)
      info "restarting launchd service com.usethermite.runner"
      if ! launchctl kickstart -k system/com.usethermite.runner >/dev/null 2>&1; then
        launchctl stop com.usethermite.runner >/dev/null 2>&1 || true
        launchctl start com.usethermite.runner \
          || die "Runner bundle upgraded in ${THERMITE_RUNNER_APP_DIR}, but failed to restart com.usethermite.runner."
      fi
      info "restarted launchd service com.usethermite.runner"
      ;;
    *)
      info "launchd service com.usethermite.runner is not installed; restart your runner process to use the upgraded bundle"
      ;;
  esac
}

read_bundle_runner_version() {
  _pkg="${THERMITE_RUNNER_APP_DIR}/packages/runner/package.json"
  if [ -f "$_pkg" ] && command -v node >/dev/null 2>&1; then
    node --input-type=module -e 'import { readFileSync } from "node:fs"; const p = JSON.parse(readFileSync(process.argv[1], "utf8")); if (typeof p?.version === "string" && p.version.trim()) process.stdout.write(p.version.trim());' "$_pkg" 2>/dev/null || true
  fi
}

print_upgrade_plan() {
  _plan_node_ver="${THERMITE_NODE_VERSION#v}"
  _plan_dist_url="${THERMITE_NODE_DIST_URL%/}"
  case "$OS_NAME" in
    Linux) _plan_node_os="linux" ;;
    Darwin) _plan_node_os="darwin" ;;
    *) _plan_node_os="$OS_NAME" ;;
  esac
  case "$ARCH_NAME" in
    x86_64|amd64) _plan_node_arch="x64" ;;
    aarch64|arm64) _plan_node_arch="arm64" ;;
    *) _plan_node_arch="$ARCH_NAME" ;;
  esac
  _plan_node_dest="${THERMITE_RUNNER_APP_DIR%/}/node"
  _plan_node_url="${_plan_dist_url}/v${_plan_node_ver}/node-v${_plan_node_ver}-${_plan_node_os}-${_plan_node_arch}.tar.gz"

  if check_node_version; then
    _plan_node="already installed ($(node -v))"
  elif [ "$OS_NAME" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    _plan_node="install node@22 via Homebrew (fallback: download ${_plan_node_url}, SHA-256 verified -> ${_plan_node_dest})"
  else
    _plan_node="download ${_plan_node_url} (SHA-256 verified) -> ${_plan_node_dest}"
  fi

  if [ -n "$THERMITE_SOURCE_DIR" ] && [ -f "${THERMITE_SOURCE_DIR}/packages/cli/src/bin.ts" ]; then
    if [ -d "${THERMITE_SOURCE_DIR}/node_modules" ]; then
      _plan_bundle="refresh from ${THERMITE_SOURCE_DIR} -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
    else
      _plan_bundle="refresh from ${THERMITE_SOURCE_DIR} + npm ci --omit=dev -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
    fi
  else
    _plan_tar_url="${THERMITE_APP_TARBALL_URL:-https://github.com/iammrduncan/thermite/archive/refs/tags/${VERSION}.tar.gz}"
    _plan_bundle="download ${_plan_tar_url} + npm ci --omit=dev -> ${THERMITE_RUNNER_APP_DIR} + ${THERMITE_BIN_LINK}"
  fi

  if [ "$SERVICE_KIND" = "systemd" ]; then
    if has_systemd_runner_service; then
      _plan_svc="restart systemd service thermite-runner.service"
    else
      _plan_svc="thermite-runner.service not installed (manual restart)"
    fi
  else
    if detect_launchd_runner_target >/dev/null 2>&1; then
      _plan_svc="restart launchd service com.usethermite.runner"
    else
      _plan_svc="com.usethermite.runner not installed (manual restart)"
    fi
  fi

  cat <<EOF

Upgrade plan (non-destructive; existing enrollment preserved):
  Node.js: ${_plan_node}
  Thermite runner bundle: ${_plan_bundle}
  Preserved enrollment: ${CONFIG_DIR}/runner.json and ${CONFIG_DIR}/runner.nk (untouched; no join token required)
  Service restart: ${_plan_svc}
EOF
}

confirm_plan_prompt() {
  _plan_label="$1"
  printf '\n'
  if is_yes_flag "$ASSUME_YES"; then
    printf 'Auto-approved (--yes); proceeding.\n'
    return 0
  fi

  _reply=""
  if [ -t 0 ] || [ "${THERMITE_CONFIRM_STDIN:-0}" = "1" ]; then
    printf 'Proceed with downloading and installing the items above? [y/N] '
    IFS= read -r _reply || _reply=""
  elif [ -r /dev/tty ] && [ -w /dev/tty ] && (: </dev/tty >/dev/tty) 2>/dev/null; then
    printf 'Proceed with downloading and installing the items above? [y/N] ' >/dev/tty
    IFS= read -r _reply </dev/tty || _reply=""
  else
    printf 'join.sh: non-interactive shell detected; re-run with --yes (-y) to approve the %s plan above, or --dry-run to inspect.\n' "$_plan_label" >&2
    exit 1
  fi

  case "$_reply" in
    y|Y|[Yy][Ee][Ss])
      return 0
      ;;
    *)
      printf 'join.sh: cancelled by user; no changes were made.\n' >&2
      exit 1
      ;;
  esac
}

confirm_join_plan() {
  print_join_plan
  confirm_plan_prompt "join"
}

confirm_upgrade_plan() {
  print_upgrade_plan
  confirm_plan_prompt "upgrade"
}

is_sha256_hex() {
  case "$1" in
    ''|*[!0-9a-f]*) return 1 ;;
  esac
  [ "${#1}" -eq 64 ]
}

compute_sha256() {
  _sha_file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$_sha_file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$_sha_file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 < "$_sha_file" | awk '{print tolower($NF)}'
  else
    return 1
  fi
}

_NODE_DL_DIR=""
_NODE_STAGE_DIR=""
_NODE_OLD_DIR=""

cleanup_node_tmp() {
  if [ -n "${_NODE_DL_DIR:-}" ]; then
    rm -rf -- "$_NODE_DL_DIR"
    _NODE_DL_DIR=""
  fi
  if [ -n "${_NODE_STAGE_DIR:-}" ]; then
    rm -rf -- "$_NODE_STAGE_DIR"
    _NODE_STAGE_DIR=""
  fi
  if [ -n "${_NODE_OLD_DIR:-}" ]; then
    rm -rf -- "$_NODE_OLD_DIR"
    _NODE_OLD_DIR=""
  fi
}

install_official_node22() {
  _node_ver="${THERMITE_NODE_VERSION#v}"
  case "$_node_ver" in
    *[!0-9.]*|''|.*|*.|*..*|*.*.*.*)
      die "Invalid THERMITE_NODE_VERSION '${THERMITE_NODE_VERSION}' (expected major.minor.patch, e.g. 22.23.4)."
      ;;
    *.*.*) ;;
    *)
      die "Invalid THERMITE_NODE_VERSION '${THERMITE_NODE_VERSION}' (expected major.minor.patch, e.g. 22.23.4)."
      ;;
  esac

  case "$OS_NAME" in
    Linux) _node_os="linux" ;;
    Darwin) _node_os="darwin" ;;
    *) die "Unsupported OS '${OS_NAME}' for official Node.js binary install." ;;
  esac

  case "$ARCH_NAME" in
    x86_64|amd64) _node_arch="x64" ;;
    aarch64|arm64) _node_arch="arm64" ;;
    *) die "Unsupported architecture '${ARCH_NAME}' for official Node.js binary install." ;;
  esac

  command -v curl >/dev/null 2>&1 || die "curl is required to install Node.js v${_node_ver}."
  command -v tar >/dev/null 2>&1 || die "tar is required to install Node.js v${_node_ver}."

  _app_dir="${THERMITE_RUNNER_APP_DIR%/}"
  _node_dir="${_app_dir}/node"
  [ ! -L "$_app_dir" ] || die "Refusing symlinked path: ${_app_dir}"
  [ ! -L "$_node_dir" ] || die "Refusing symlinked path: ${_node_dir}"
  mkdir -p -- "$_app_dir"

  _dist_url="${THERMITE_NODE_DIST_URL%/}"
  _tarball_name="node-v${_node_ver}-${_node_os}-${_node_arch}.tar.gz"
  _shasums_url="${_dist_url}/v${_node_ver}/SHASUMS256.txt"
  _tarball_url="${_dist_url}/v${_node_ver}/${_tarball_name}"

  _tmp_root="${TMPDIR:-/tmp}"
  _tmp_root="${_tmp_root%/}"
  _NODE_DL_DIR="$(mktemp -d "${_tmp_root}/thermite-node-dl.XXXXXX")"
  _NODE_STAGE_DIR="$(mktemp -d "${_app_dir}/.node-stage.XXXXXX")"
  _NODE_OLD_DIR=""
  trap 'cleanup_node_tmp' EXIT
  trap 'cleanup_node_tmp; exit 130' INT
  trap 'cleanup_node_tmp; exit 143' TERM

  info "installing official Node.js v${_node_ver} (${_node_os}-${_node_arch}) into ${_node_dir}"
  _shasums_file="${_NODE_DL_DIR}/SHASUMS256.txt"
  _tarball_file="${_NODE_DL_DIR}/${_tarball_name}"
  curl -fsSL "$_shasums_url" -o "$_shasums_file" \
    || die "Failed to download Node.js checksums from ${_shasums_url}."
  curl -fsSL "$_tarball_url" -o "$_tarball_file" \
    || die "Failed to download Node.js tarball from ${_tarball_url}."

  _expected_sha="$(awk -v f="$_tarball_name" '
    {
      sub(/\r$/, "")
      name = $2
      sub(/^\*/, "", name)
      if (name == f) {
        print tolower($1)
        exit
      }
    }
  ' "$_shasums_file")"
  is_sha256_hex "$_expected_sha" \
    || die "Missing or invalid SHA-256 entry for ${_tarball_name} in SHASUMS256.txt."

  _actual_sha="$(compute_sha256 "$_tarball_file")" \
    || die "No SHA-256 verification tool found (sha256sum, shasum, or openssl required)."
  is_sha256_hex "$_actual_sha" \
    || die "Failed to compute SHA-256 checksum for ${_tarball_name}."
  if [ "$_actual_sha" != "$_expected_sha" ]; then
    die "SHA-256 checksum mismatch for ${_tarball_name} (expected ${_expected_sha}, got ${_actual_sha})."
  fi

  tar -xzf "$_tarball_file" --strip-components=1 -C "$_NODE_STAGE_DIR" \
    || die "Failed to extract ${_tarball_name}."
  chmod -R a+rX "$_NODE_STAGE_DIR"

  if [ -e "$_node_dir" ]; then
    _NODE_OLD_DIR="$(mktemp -d "${_app_dir}/.node-old.XXXXXX")"
    mv -f -- "$_node_dir" "${_NODE_OLD_DIR}/node"
  fi
  if ! mv -f -- "$_NODE_STAGE_DIR" "$_node_dir"; then
    if [ -n "$_NODE_OLD_DIR" ] && [ -d "${_NODE_OLD_DIR}/node" ]; then
      mv -f -- "${_NODE_OLD_DIR}/node" "$_node_dir" || true
    fi
    die "Failed to install Node.js into ${_node_dir}."
  fi
  _NODE_STAGE_DIR=""
  cleanup_node_tmp
  trap - EXIT INT TERM

  PATH="${_node_dir}/bin:${PATH}"
  export PATH
  hash -r 2>/dev/null || true
}

ensure_node22() {
  if ! check_node_version; then
    if [ "$OS_NAME" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
      info "installing Node.js 22 via Homebrew"
      brew install node@22 >/dev/null 2>&1 || brew install node >/dev/null 2>&1 || true
      PATH="/opt/homebrew/opt/node@22/bin:/usr/local/opt/node@22/bin:$PATH"
      export PATH
      hash -r 2>/dev/null || true
    fi
  fi

  if ! check_node_version; then
    install_official_node22
  fi

  if ! check_node_version; then
    _found="none"
    if command -v node >/dev/null 2>&1; then
      _found="$(node -v 2>/dev/null || printf 'unknown')"
    fi
    die "Node.js >= 22.19 is required (found: ${_found}). Install Node 22 LTS and re-run join.sh."
  fi
}

install_thin_runner_bundle() {
  [ ! -L "$THERMITE_RUNNER_APP_DIR" ] || die "Refusing symlinked path: ${THERMITE_RUNNER_APP_DIR}"
  _parent="$(dirname -- "$THERMITE_RUNNER_APP_DIR")"
  mkdir -p -- "$_parent"
  _stage="$(mktemp -d "${_parent}/.thermite-runner-stage.XXXXXX")"
  _tar=""

  if [ -n "$THERMITE_SOURCE_DIR" ] && [ -f "${THERMITE_SOURCE_DIR}/packages/cli/src/bin.ts" ]; then
    mkdir -p -- "${_stage}/packages"
    cp -- "${THERMITE_SOURCE_DIR}/package.json" "${THERMITE_SOURCE_DIR}/package-lock.json" "${_stage}/"
    cp -R -- "${THERMITE_SOURCE_DIR}/packages/core" "${_stage}/packages/core"
    cp -R -- "${THERMITE_SOURCE_DIR}/packages/runner" "${_stage}/packages/runner"
    cp -R -- "${THERMITE_SOURCE_DIR}/packages/cli" "${_stage}/packages/cli"
    for _plugin_manifest in "${THERMITE_SOURCE_DIR}"/plugins/*/plugin.json; do
      [ -f "$_plugin_manifest" ] || continue
      if node --input-type=module -e 'import { readFileSync } from "node:fs"; const m = JSON.parse(readFileSync(process.argv[1], "utf8")); const r = m?.extensions?.["com.usethermite"]?.runner; process.exit(typeof r === "string" && r.trim() ? 0 : 1);' "$_plugin_manifest" >/dev/null 2>&1; then
        _plugin_dir="$(dirname -- "$_plugin_manifest")"
        _plugin="$(basename -- "$_plugin_dir")"
        mkdir -p -- "${_stage}/plugins"
        cp -R -- "$_plugin_dir" "${_stage}/plugins/${_plugin}"
      fi
    done
    if [ -d "${THERMITE_SOURCE_DIR}/node_modules" ]; then
      cp -a -- "${THERMITE_SOURCE_DIR}/node_modules" "${_stage}/node_modules"
    else
      for _pkg_json in "${THERMITE_SOURCE_DIR}"/packages/*/package.json; do
        [ -f "$_pkg_json" ] || continue
        _pkg_name="$(basename -- "$(dirname -- "$_pkg_json")")"
        if [ ! -f "${_stage}/packages/${_pkg_name}/package.json" ]; then
          mkdir -p -- "${_stage}/packages/${_pkg_name}"
          cp -- "$_pkg_json" "${_stage}/packages/${_pkg_name}/package.json"
        fi
      done
      if ! (cd "$_stage" && npm ci --omit=dev); then
        rm -rf -- "$_stage"
        die "Failed to install thin runner dependencies."
      fi
    fi
  else
    command -v curl >/dev/null 2>&1 || { rm -rf -- "$_stage"; die "curl is required to fetch Thermite thin runner bundle."; }
    command -v tar >/dev/null 2>&1 || { rm -rf -- "$_stage"; die "tar is required to extract Thermite thin runner bundle."; }
    _url="${THERMITE_APP_TARBALL_URL:-https://github.com/iammrduncan/thermite/archive/refs/tags/${VERSION}.tar.gz}"
    _tar="$(umask 077 && mktemp "${_parent}/.thermite-runner-tar.XXXXXX")"
    if ! curl -fsSL "$_url" -o "$_tar" || ! tar -xzf "$_tar" --strip-components=1 -C "$_stage"; then
      rm -rf -- "$_stage" "$_tar"
      die "Failed to fetch Thermite thin runner bundle from ${_url}."
    fi
    rm -f -- "$_tar"
    if ! (cd "$_stage" && npm ci --omit=dev); then
      rm -rf -- "$_stage"
      die "Failed to install thin runner Node dependencies."
    fi
  fi

  if [ ! -f "${_stage}/packages/cli/src/bin.ts" ]; then
    rm -rf -- "$_stage"
    die "Thin runner bundle missing packages/cli/src/bin.ts."
  fi

  _moved_node=0
  if [ ! -L "${THERMITE_RUNNER_APP_DIR}/node" ] && [ -d "${THERMITE_RUNNER_APP_DIR}/node" ] && [ ! -e "${_stage}/node" ]; then
    mv -f -- "${THERMITE_RUNNER_APP_DIR}/node" "${_stage}/node"
    _moved_node=1
  fi

  chmod -R a+rX "$_stage"

  _backup=""
  if [ -e "$THERMITE_RUNNER_APP_DIR" ]; then
    _backup="$(mktemp -d "${_parent}/.thermite-runner-old.XXXXXX")"
    if ! mv -f -- "$THERMITE_RUNNER_APP_DIR" "${_backup}/app"; then
      if [ "$_moved_node" -eq 1 ] && [ -d "${_stage}/node" ] && [ ! -e "${THERMITE_RUNNER_APP_DIR}/node" ]; then
        mv -f -- "${_stage}/node" "${THERMITE_RUNNER_APP_DIR}/node" || true
      fi
      rm -rf -- "$_stage" "$_backup"
      die "Failed to stage existing runner bundle at ${THERMITE_RUNNER_APP_DIR}."
    fi
  fi

  if ! mv -f -- "$_stage" "$THERMITE_RUNNER_APP_DIR"; then
    if [ -n "$_backup" ] && [ -d "${_backup}/app" ]; then
      mv -f -- "${_backup}/app" "$THERMITE_RUNNER_APP_DIR" || true
      if [ "$_moved_node" -eq 1 ] && [ -d "${_stage}/node" ] && [ ! -e "${THERMITE_RUNNER_APP_DIR}/node" ]; then
        mv -f -- "${_stage}/node" "${THERMITE_RUNNER_APP_DIR}/node" || true
      fi
    fi
    rm -rf -- "$_stage" "$_backup"
    die "Failed to swap refreshed runner bundle into ${THERMITE_RUNNER_APP_DIR}."
  fi

  if [ -n "$_backup" ]; then
    rm -rf -- "$_backup"
  fi
}

install_runner_wrapper() {
  _wrapper_dir="${THERMITE_RUNNER_APP_DIR}/bin"
  _wrapper="${_wrapper_dir}/thermite"
  mkdir -p -- "$_wrapper_dir"
  chmod 0755 "$_wrapper_dir"
  _escaped_app="$(printf '%s' "$THERMITE_RUNNER_APP_DIR" | sed "s/'/'\\\\''/g")"
  _w_tmp="$(mktemp "${_wrapper_dir}/.thermite-wrap.XXXXXX")"
  cat > "$_w_tmp" <<EOF
#!/bin/sh
set -eu
PATH='${_escaped_app}/node/bin:/opt/thermite/node/bin':"\${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"
export PATH
exec node --experimental-strip-types --disable-warning=ExperimentalWarning '${_escaped_app}/packages/cli/src/bin.ts' "\$@"
EOF
  chmod 0755 "$_w_tmp"
  mv -f -- "$_w_tmp" "$_wrapper"

  _preserve_host_wrapper=0
  _host_home="${THERMITE_HOME:-/opt/thermite}"
  _host_home="${_host_home%/}"
  _host_wrapper="${_host_home}/thermite"
  if [ -L "$THERMITE_BIN_LINK" ] && command -v readlink >/dev/null 2>&1; then
    _cur_link_target="$(readlink "$THERMITE_BIN_LINK" 2>/dev/null || true)"
    if [ "$_cur_link_target" = "/opt/thermite/thermite" ] || [ "$_cur_link_target" = "$_host_wrapper" ]; then
      _preserve_host_wrapper=1
    fi
  fi
  if [ "$_preserve_host_wrapper" -eq 0 ] && [ "$THERMITE_BIN_LINK" = "/usr/local/bin/thermite" ]; then
    if [ -f "/opt/thermite/compose.yaml" ] && [ -e "/opt/thermite/thermite" ]; then
      _preserve_host_wrapper=1
    fi
  fi
  if [ "$_preserve_host_wrapper" -eq 0 ] && [ -n "${THERMITE_HOME:-}" ]; then
    if [ -f "${_host_home}/compose.yaml" ] && [ -e "$_host_wrapper" ]; then
      _preserve_host_wrapper=1
    fi
  fi

  _link_dir="$(dirname -- "$THERMITE_BIN_LINK")"
  if [ "$_preserve_host_wrapper" -eq 1 ]; then
    if [ -x "$THERMITE_BIN_LINK" ]; then
      THERMITE_BIN="$THERMITE_BIN_LINK"
    else
      THERMITE_BIN="$_wrapper"
    fi
    info "installed runner CLI wrapper at ${_wrapper} (preserving existing host stack wrapper at ${THERMITE_BIN_LINK})"
  elif [ -d "$_link_dir" ] && [ -w "$_link_dir" ]; then
    ln -sf "$_wrapper" "$THERMITE_BIN_LINK"
    THERMITE_BIN="$THERMITE_BIN_LINK"
    info "installed runner CLI wrapper at ${_wrapper} (linked to ${THERMITE_BIN_LINK})"
  else
    THERMITE_BIN="$_wrapper"
    info "installed runner CLI wrapper at ${_wrapper}"
    info "symlink for systemd/launchd with: sudo ln -sf '${_wrapper}' '${THERMITE_BIN_LINK}'"
  fi
}

if [ "$UPGRADE_MODE" -eq 1 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    cat <<EOF
Thermite runner upgrade dry-run (no files modified, enrollment preserved):
  Platform:      ${OS_NAME} (${ARCH_NAME}, service: ${SERVICE_KIND})
  Node.js:       ${NODE_STATUS}
  Target ver:    ${VERSION}
  App dir:       ${THERMITE_RUNNER_APP_DIR}
  Config dir:    ${CONFIG_DIR} (runner.json and runner.nk preserved)
  Token needed:  none (--upgrade does not re-enroll)
EOF
    print_upgrade_plan
    exit 0
  fi

  confirm_upgrade_plan
  ensure_node22
  info "upgrading thin runner bundle in ${THERMITE_RUNNER_APP_DIR} (target: ${VERSION})"
  install_thin_runner_bundle
  install_runner_wrapper
  restart_runner_service

  _upgraded_ver="$(read_bundle_runner_version)"
  if [ -n "$_upgraded_ver" ]; then
    info "runner upgrade complete (v${_upgraded_ver} in ${THERMITE_RUNNER_APP_DIR}); preserved ${CONFIG_DIR}/runner.json and ${CONFIG_DIR}/runner.nk"
  else
    info "runner upgrade complete (${THERMITE_RUNNER_APP_DIR}); preserved ${CONFIG_DIR}/runner.json and ${CONFIG_DIR}/runner.nk"
  fi
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  EXTRA=""
  [ -z "$RUNNER_NAME" ] || EXTRA="${EXTRA} --name ${RUNNER_NAME}"
  [ -z "$VIA_MODE" ] || EXTRA="${EXTRA} --via ${VIA_MODE}"
  [ -z "$SIGNAL_URL" ] || EXTRA="${EXTRA} --signal-url ${SIGNAL_URL}"
  [ -z "$TURN_URL" ] || EXTRA="${EXTRA} --turn <redacted>"
  [ -z "$TS_KEY_FILE" ] || EXTRA="${EXTRA} --tailscale-auth-key-file ${TS_KEY_FILE}"
  for _dp in $DEVICE_PLUGINS; do
    EXTRA="${EXTRA} --device-plugin ${_dp}"
  done
  for _ap in $ARTIFACT_PLUGINS; do
    EXTRA="${EXTRA} --artifact-plugin ${_ap}"
  done
  [ "$NO_ARTIFACT_PLUGINS" -eq 0 ] || EXTRA="${EXTRA} --no-artifact-plugins"
  DRY_CTL="${CONTROL_URL}"
  DRY_PRE="GET ${CONTROL_URL}/v1/health
                 POST ${CONTROL_URL}/v1/machines/preflight"
  DRY_CMD="thermite join ${CONTROL_URL} --token <redacted> --wall ${WALL_MODE} --config-dir ${CONFIG_DIR}${EXTRA}"
  if [ -n "$PAIR_TOKEN" ]; then
    DRY_CTL="(auto-negotiated from --pair)"
    DRY_PRE="skipped (auto-negotiated via --pair)"
    DRY_CMD="thermite join --pair <redacted> --wall ${WALL_MODE} --config-dir ${CONFIG_DIR}${EXTRA}"
  fi
  cat <<EOF
Thermite join dry-run (no files modified, token not consumed):
  Platform:      ${OS_NAME} (${ARCH_NAME}, service: ${SERVICE_KIND})
  Node.js:       ${NODE_STATUS}
  CLI binary:    ${THERMITE_BIN:-will bootstrap runner bundle at ${THERMITE_RUNNER_APP_DIR}}
  Control URL:   ${DRY_CTL}
  Wall mode:     ${WALL_MODE}
  Config dir:    ${CONFIG_DIR}
  Machine name:  ${RUNNER_NAME:-$(hostname)}
  Preflight:     ${DRY_PRE}
  Enroll cmd:    ${DRY_CMD}
EOF
  print_join_plan
  exit 0
fi

if [ -z "$PAIR_TOKEN" ]; then
  command -v curl >/dev/null 2>&1 || die "curl is required."

  # Step 1: Non-destructive preflight BEFORE installing or burning the join token.
  info "checking Control health at ${CONTROL_URL}/v1/health"
  curl -fsS --max-time 10 "${CONTROL_URL}/v1/health" >/dev/null \
    || die "Control is unreachable at ${CONTROL_URL}/v1/health."

  info "running non-destructive token preflight (POST ${CONTROL_URL}/v1/machines/preflight)"
  PREFLIGHT_RESP="$(curl -fsS --max-time 10 \
    -X POST \
    -H "content-type: application/json" \
    -d "{\"token\":\"${JOIN_TOKEN}\"}" \
    "${CONTROL_URL}/v1/machines/preflight")" \
    || die "Join preflight failed; token was not consumed."

  PREFLIGHT_COMPACT="$(printf '%s' "$PREFLIGHT_RESP" | tr -d ' \t\r\n')"
  case "$PREFLIGHT_COMPACT" in
    *'"valid":true'*)
      info "preflight ok"
      ;;
    *)
      die "Join preflight rejected token: ${PREFLIGHT_RESP}"
      ;;
  esac
fi

# Step 2: Confirm join/install plan before downloading runtimes, writing files, or burning the token.
confirm_join_plan

ensure_container_engine() {
  [ "$OS_NAME" = "Linux" ] && [ "$WALL_MODE" = "container" ] || return 0
  _eng="$(detect_container_engine)"
  if [ -z "$_eng" ]; then
    if [ "$(id -u)" -ne 0 ]; then
      die "Container wall requires podman or docker (neither found). Re-run with sudo so join.sh can install podman, install podman/docker manually, or pass --wall host."
    fi
    _pm="$(detect_pkg_mgr)"
    case "$_pm" in
      apt-get)
        info "installing podman via apt-get"
        DEBIAN_FRONTEND=noninteractive apt-get update -qq \
          && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq podman \
          || die "Failed to install podman via apt-get. Install podman/docker manually or pass --wall host."
        ;;
      dnf)
        info "installing podman via dnf"
        dnf install -y -q podman \
          || die "Failed to install podman via dnf. Install podman/docker manually or pass --wall host."
        ;;
      zypper)
        info "installing podman via zypper"
        zypper --non-interactive install -y podman \
          || die "Failed to install podman via zypper. Install podman/docker manually or pass --wall host."
        ;;
      pacman)
        info "installing podman via pacman"
        pacman -Sy --noconfirm --needed podman \
          || die "Failed to install podman via pacman. Install podman/docker manually or pass --wall host."
        ;;
      *)
        die "Container wall requires podman or docker (neither found and no supported package manager detected). Install podman/docker manually or pass --wall host."
        ;;
    esac
    hash -r 2>/dev/null || true
    _eng="$(detect_container_engine)"
    [ -n "$_eng" ] || die "podman installation completed, but neither podman nor docker was found on PATH."
  fi

  if [ ! -f "$THERMITE_CDI_OUTPUT" ] && [ ! -f /var/run/cdi/nvidia.yaml ]; then
    if command -v nvidia-ctk >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
      info "generating NVIDIA CDI spec at ${THERMITE_CDI_OUTPUT}"
      mkdir -p -- "$(dirname -- "$THERMITE_CDI_OUTPUT")"
      if ! nvidia-ctk cdi generate --output="$THERMITE_CDI_OUTPUT" >/dev/null 2>&1; then
        info "warning: nvidia-ctk cdi generate failed (continuing; run manually if GPU container passthrough is needed)"
      fi
    elif has_nvidia_gpu; then
      if command -v nvidia-ctk >/dev/null 2>&1; then
        info "warning: NVIDIA GPU detected but ${THERMITE_CDI_OUTPUT} is missing; run 'sudo nvidia-ctk cdi generate --output=${THERMITE_CDI_OUTPUT}'"
      else
        info "warning: NVIDIA GPU detected but nvidia-ctk was not found; install nvidia-container-toolkit and run 'sudo nvidia-ctk cdi generate --output=${THERMITE_CDI_OUTPUT}'"
      fi
    fi
  fi

  if ! "$_eng" image inspect "$THERMITE_WALL_IMAGE" >/dev/null 2>&1; then
    info "pulling container wall self-test image ${THERMITE_WALL_IMAGE} via ${_eng}"
    if ! "$_eng" pull "$THERMITE_WALL_IMAGE" >/dev/null 2>&1; then
      info "warning: pre-pull of ${THERMITE_WALL_IMAGE} failed; wall self-test will retry"
    fi
  fi
}

ensure_git() {
  if command -v git >/dev/null 2>&1; then
    return 0
  fi
  if [ "$OS_NAME" = "Darwin" ]; then
    if command -v brew >/dev/null 2>&1; then
      info "installing git via Homebrew"
      brew install git \
        || die "Failed to install git via Homebrew. Install Xcode Command Line Tools (xcode-select --install) or git manually and re-run join.sh."
    else
      die "git is required on runner hosts to fetch candidate commits (not found on PATH). Install Xcode Command Line Tools (xcode-select --install) or Homebrew git and re-run join.sh."
    fi
  else
    if [ "$(id -u)" -ne 0 ]; then
      die "git is required on runner hosts to fetch candidate commits (not found on PATH). Re-run with sudo so join.sh can install git, or install git manually and re-run join.sh."
    fi
    _pm="$(detect_pkg_mgr)"
    case "$_pm" in
      apt-get)
        info "installing git via apt-get"
        DEBIAN_FRONTEND=noninteractive apt-get update -qq \
          && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git \
          || die "Failed to install git via apt-get. Install git manually and re-run join.sh."
        ;;
      dnf)
        info "installing git via dnf"
        dnf install -y -q git \
          || die "Failed to install git via dnf. Install git manually and re-run join.sh."
        ;;
      zypper)
        info "installing git via zypper"
        zypper --non-interactive install -y git \
          || die "Failed to install git via zypper. Install git manually and re-run join.sh."
        ;;
      pacman)
        info "installing git via pacman"
        pacman -Sy --noconfirm --needed git \
          || die "Failed to install git via pacman. Install git manually and re-run join.sh."
        ;;
      *)
        die "git is required on runner hosts to fetch candidate commits (not found and no supported package manager detected). Install git manually and re-run join.sh."
        ;;
    esac
  fi
  hash -r 2>/dev/null || true
  command -v git >/dev/null 2>&1 || die "git installation completed, but git was not found on PATH."
}

ensure_device_groups() {
  [ "$OS_NAME" = "Linux" ] || return 0
  _grp_user="${THERMITE_RUNNER_USER:-${SUDO_USER:-}}"
  if [ -z "$_grp_user" ] && [ "$(id -u)" -ne 0 ]; then
    _grp_user="$(id -un 2>/dev/null || printf '')"
  fi
  if [ "$(id -u)" -eq 0 ] && [ -n "$_grp_user" ] && [ "$_grp_user" != "root" ] && command -v usermod >/dev/null 2>&1; then
    _cur_grps=" $(id -nG "$_grp_user" 2>/dev/null || printf '') "
    for _g in video render dialout; do
      if has_group_name "$_g"; then
        case "$_cur_grps" in
          *" ${_g} "*) ;;
          *)
            info "adding ${_grp_user} to ${_g} group for device access"
            usermod -aG "$_g" "$_grp_user" >/dev/null 2>&1 || true
            ;;
        esac
      fi
    done
  elif [ "$(id -u)" -ne 0 ] && { [ -e /dev/kfd ] || [ -d /dev/dri ]; }; then
    _cur_grps=" $(id -nG 2>/dev/null || printf '') "
    case "$_cur_grps" in
      *" video "*" render "*|*" render "*" video "*) ;;
      *) info "note: for GPU device nodes (/dev/kfd, /dev/dri), ensure user '${_grp_user:-runner}' is in video and render groups" ;;
    esac
  fi
}

ensure_container_engine
ensure_git
ensure_device_groups
info "device preflight: $(detect_device_summary)"

# Verify Node.js >= 22.19 and ensure thin runner CLI bundle is available.
ensure_node22

if [ "$REFRESH_CLI" -eq 1 ]; then
  info "refreshing thin runner bundle in ${THERMITE_RUNNER_APP_DIR} (--refresh-cli)"
  install_thin_runner_bundle
  install_runner_wrapper
elif [ -n "$THERMITE_BIN" ]; then
  _existing_ver="$(read_existing_cli_version)"
  _want_ver="${VERSION#v}"
  if [ -n "$_existing_ver" ] && [ "$_existing_ver" != "$_want_ver" ]; then
    info "warning: existing CLI ${THERMITE_BIN} reports v${_existing_ver} (requested ${VERSION}); pass --refresh-cli or run join.sh --upgrade to update"
  fi
elif [ -f "${THERMITE_RUNNER_APP_DIR}/packages/cli/src/bin.ts" ]; then
  install_runner_wrapper
else
  info "installing thin runner bundle to ${THERMITE_RUNNER_APP_DIR}"
  install_thin_runner_bundle
  install_runner_wrapper
fi

# Step 3: Enroll runner with thermite join (NKey generated locally; private seed never leaves host).
export THERMITE_RUNNER_WALL="$WALL_MODE"
export THERMITE_RUNNER_CONFIG_DIR="$CONFIG_DIR"

if [ -n "$PAIR_TOKEN" ]; then
  set -- join --pair "$PAIR_TOKEN" --wall "$WALL_MODE" --config-dir "$CONFIG_DIR"
  [ -z "$VIA_MODE" ] || set -- "$@" --via "$VIA_MODE"
  [ -z "$SIGNAL_URL" ] || set -- "$@" --signal-url "$SIGNAL_URL"
  [ -z "$TURN_URL" ] || set -- "$@" --turn "$TURN_URL"
  [ -z "$TS_KEY_FILE" ] || set -- "$@" --tailscale-auth-key-file "$TS_KEY_FILE"
else
  set -- join "$CONTROL_URL" --token "$JOIN_TOKEN" --wall "$WALL_MODE" --config-dir "$CONFIG_DIR"
fi
if [ -n "$RUNNER_NAME" ]; then
  set -- "$@" --name "$RUNNER_NAME"
fi
for _dp in $DEVICE_PLUGINS; do
  set -- "$@" --device-plugin "$_dp"
done
for _ap in $ARTIFACT_PLUGINS; do
  set -- "$@" --artifact-plugin "$_ap"
done
if [ "$NO_ARTIFACT_PLUGINS" -eq 1 ]; then
  set -- "$@" --no-artifact-plugins
fi

info "enrolling runner via ${THERMITE_BIN} join"
"$THERMITE_BIN" "$@"

sync_local_host_json() {
  [ "$(id -u)" -eq 0 ] || return 0
  _lh_file="$THERMITE_LOCAL_HOST_JSON"
  _lh_dir="$(dirname -- "$_lh_file")"
  _rj_file="${CONFIG_DIR}/runner.json"
  [ ! -L "$_lh_dir" ] && [ -d "$_lh_dir" ] && [ -w "$_lh_dir" ] || return 0
  [ ! -L "$_lh_file" ] && [ -f "$_lh_file" ] || return 0
  [ ! -L "$CONFIG_DIR" ] && [ -d "$CONFIG_DIR" ] || return 0
  [ ! -L "$_rj_file" ] && [ -f "$_rj_file" ] || return 0
  command -v node >/dev/null 2>&1 || return 0

  _lh_tmp="$(umask 022 && mktemp "${_lh_dir}/.local-host.json.XXXXXX" 2>/dev/null)" || return 0
  if node -e '
    const fs = require("node:fs");
    const readReg = (p) => {
      const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > 262144) process.exit(1);
        return JSON.parse(fs.readFileSync(fd, "utf8"));
      } finally {
        fs.closeSync(fd);
      }
    };
    const r = readReg(process.argv[1]);
    const h = readReg(process.argv[2]);
    if (!r || typeof r !== "object" || Array.isArray(r)) process.exit(1);
    if (!h || typeof h !== "object" || Array.isArray(h)) process.exit(1);
    const mid = typeof r.machineId === "string" ? r.machineId.trim() : "";
    const wp = typeof r.wallPlugin === "string" ? r.wallPlugin.trim() : "";
    if (!mid || mid.length > 128 || !wp) process.exit(1);
    h.machineId = mid;
    h.wallMode = wp === "wall-container" ? "container" : "host";
    process.stdout.write(JSON.stringify(h, null, 2) + "\n");
  ' "$_rj_file" "$_lh_file" > "$_lh_tmp" 2>/dev/null; then
    chmod 0644 "$_lh_tmp" 2>/dev/null || { rm -f -- "$_lh_tmp"; return 0; }
    if id -u thermite >/dev/null 2>&1; then
      chown thermite:thermite "$_lh_tmp" 2>/dev/null || true
    fi
    if [ ! -L "$_lh_file" ]; then
      mv -f -- "$_lh_tmp" "$_lh_file" 2>/dev/null || rm -f -- "$_lh_tmp"
    else
      rm -f -- "$_lh_tmp"
    fi
  else
    rm -f -- "$_lh_tmp"
  fi
  return 0
}

sync_local_host_json || true

# Step 4: Service status & activation summary.
if [ ! -x "$THERMITE_BIN_LINK" ] && [ -x "${THERMITE_RUNNER_APP_DIR}/bin/thermite" ]; then
  info "before enabling service, link CLI globally: sudo ln -sf '${THERMITE_RUNNER_APP_DIR}/bin/thermite' '${THERMITE_BIN_LINK}'"
fi
if [ "$SERVICE_KIND" = "systemd" ]; then
  _gen_unit="${CONFIG_DIR}/service/thermite-runner.service"
  _sys_unit="${THERMITE_SYSTEMD_DIR}/thermite-runner.service"
  if [ "$(id -u)" -eq 0 ] && [ -f "$_gen_unit" ] && [ ! -L "$_gen_unit" ] && has_systemd_runtime; then
    [ ! -L "$THERMITE_SYSTEMD_DIR" ] || die "Refusing symlinked systemd directory: ${THERMITE_SYSTEMD_DIR}"
    [ ! -L "$_sys_unit" ] || die "Refusing symlinked systemd unit: ${_sys_unit}"
    mkdir -p -- "$THERMITE_SYSTEMD_DIR"
    cp -- "$_gen_unit" "$_sys_unit"
    chmod 0644 "$_sys_unit"
    info "installed systemd unit at ${_sys_unit}"
    systemctl daemon-reload
    if systemctl is-active --quiet thermite-runner.service 2>/dev/null; then
      systemctl enable thermite-runner.service >/dev/null 2>&1 || true
      if ! systemctl restart thermite-runner.service; then
        if command -v journalctl >/dev/null 2>&1; then
          journalctl -u thermite-runner.service -n 20 --no-pager >&2 || true
        fi
        die "Updated ${_sys_unit}, but failed to restart thermite-runner.service."
      fi
      info "restarted thermite-runner.service"
    else
      if ! systemctl enable --now thermite-runner.service; then
        if command -v journalctl >/dev/null 2>&1; then
          journalctl -u thermite-runner.service -n 20 --no-pager >&2 || true
        fi
        die "Installed ${_sys_unit}, but failed to start thermite-runner.service."
      fi
      info "enabled and started thermite-runner.service"
    fi
    info "systemd service status:"
    systemctl --no-pager status thermite-runner.service || true
  elif has_systemd_runner_service; then
    info "systemd service status:"
    systemctl --no-pager status thermite-runner.service || true
  else
    info "generated systemd unit at ${_gen_unit}"
    info "activate with: sudo cp ${_gen_unit} ${_sys_unit} && sudo systemctl daemon-reload && sudo systemctl enable --now thermite-runner.service"
  fi
else
  if command -v launchctl >/dev/null 2>&1; then
    info "generated launchd plist at ${CONFIG_DIR}/service/com.usethermite.runner.plist"
    info "activate with: sudo cp ${CONFIG_DIR}/service/com.usethermite.runner.plist /Library/LaunchDaemons/ && sudo launchctl load -w /Library/LaunchDaemons/com.usethermite.runner.plist"
    launchctl list com.usethermite.runner 2>/dev/null || true
  fi
fi
