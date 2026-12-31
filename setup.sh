#!/usr/bin/env bash
set -euo pipefail

VERSION="${THERMITE_VERSION:-v1.0.0-alpha.4}"
PORT="${THERMITE_PORT:-8800}"
NATS_PORT=4222
ENGINE="${THERMITE_ENGINE:-}"
DRY_RUN=0
CHECK_ONLY=0
NO_RUNNER=0
NO_THERMY=0
ASSUME_YES="${THERMITE_YES:-0}"

THERMITE_HOME="${THERMITE_HOME:-/opt/thermite}"
THERMITE_DATA="${THERMITE_DATA:-/var/lib/thermite}"
THERMITE_RUNNER_DATA="${THERMITE_RUNNER_DATA:-/var/lib/thermite-runner}"
THERMITE_ETC="${THERMITE_ETC:-/etc/thermite}"
THERMITE_SYSTEMD_DIR="${THERMITE_SYSTEMD_DIR:-/etc/systemd/system}"
THERMITE_BIN_LINK="${THERMITE_BIN_LINK:-/usr/local/bin/thermite}"
THERMITE_IMAGE_REPO="${THERMITE_IMAGE_REPO:-ghcr.io/iammrduncan/thermite}"
THERMITE_RELEASE_BASE_URL="${THERMITE_RELEASE_BASE_URL:-https://raw.githubusercontent.com/iammrduncan/thermite}"
THERMITE_SOURCE_DIR="${THERMITE_SOURCE_DIR:-}"
THERMITE_BUILD_LOCAL="${THERMITE_BUILD_LOCAL:-}"
THERMITE_INSTALL_URL="${THERMITE_INSTALL_URL:-}"
THERMITE_APP_TARBALL_URL="${THERMITE_APP_TARBALL_URL:-}"
THERMITE_NODE_VERSION="${THERMITE_NODE_VERSION:-22.23.4}"
THERMITE_NODE_DIST_URL="${THERMITE_NODE_DIST_URL:-https://nodejs.org/dist}"

if [[ -x "${THERMITE_HOME}/node/bin/node" ]]; then
  PATH="${THERMITE_HOME}/node/bin:${PATH}"
  export PATH
fi

VERSION_RE='^v?[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._-]+)?$'
PREFLIGHT_FAILURES=0
DETECTED_PKG_MGR=""
DETECTED_ENGINE=""
NODE_STATUS="missing"
LOCAL_IMAGE_BUILT=0
INSTALLED_PACKAGES=()

usage() {
  cat <<'EOF'
Thermite v1 One-Command Installer

Usage:
  curl -fsSL https://usethermite.com/setup.sh | sudo bash
  ./setup.sh [options] [version]

Options:
  --dry-run             Run preflight checks and print planned steps without modifying the host
  --check-only          Run non-destructive preflight checks and exit
  -y, --yes             Auto-approve the install plan without prompting (or THERMITE_YES=1)
  --port <port>         Loopback HTTP port for Control UI/API/MCP (default: 8800)
  --engine <engine>     Container engine: docker or podman (default: auto-detect)
  --install-url <url>   Override base URL for setup.sh / join.sh in Control UI (default: https://usethermite.com)
  --no-runner           Do not install or configure the local host runner service
  --no-thermy           Disable the bundled Thermy copilot and skip thermy_fxbot DB provisioning
  -h, --help            Show this help message

Positional arguments:
  [version]             Release tag to install (default: v1.0.0-alpha.4)
EOF
}

log_ok()   { printf '  [ok]   %s\n' "$*"; }
log_warn() { printf '  [warn] %s\n' "$*"; }
log_fail() { printf '  [fail] %s\n' "$*" >&2; PREFLIGHT_FAILURES=$((PREFLIGHT_FAILURES + 1)); }
die()      { printf 'setup.sh: error: %s\n' "$*" >&2; exit 1; }

parse_args() {
  local positional_set=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --check-only)
        CHECK_ONLY=1
        shift
        ;;
      --no-runner)
        NO_RUNNER=1
        shift
        ;;
      --no-thermy)
        NO_THERMY=1
        shift
        ;;
      -y|--yes)
        ASSUME_YES=1
        shift
        ;;
      --port)
        [[ $# -ge 2 ]] || die "--port requires a value."
        PORT="$2"
        shift 2
        ;;
      --port=*)
        PORT="${1#*=}"
        shift
        ;;
      --engine)
        [[ $# -ge 2 ]] || die "--engine requires a value (docker or podman)."
        ENGINE="$2"
        shift 2
        ;;
      --engine=*)
        ENGINE="${1#*=}"
        shift
        ;;
      --install-url)
        [[ $# -ge 2 ]] || die "--install-url requires an http:// or https:// base URL."
        THERMITE_INSTALL_URL="$2"
        shift 2
        ;;
      --install-url=*)
        THERMITE_INSTALL_URL="${1#*=}"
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
        if [[ "$positional_set" -eq 1 ]]; then
          die "Unexpected positional argument: $1"
        fi
        VERSION="$1"
        positional_set=1
        shift
        ;;
    esac
  done

  if [[ ! "$PORT" =~ ^[0-9]+$ ]] || [[ "$PORT" -lt 1 || "$PORT" -gt 65535 ]]; then
    die "Invalid --port '${PORT}': must be an integer between 1 and 65535."
  fi

  if [[ -n "$ENGINE" && "$ENGINE" != "docker" && "$ENGINE" != "podman" ]]; then
    die "Invalid --engine '${ENGINE}': expected 'docker' or 'podman'."
  fi

  if [[ ! "$VERSION" =~ $VERSION_RE ]]; then
    die "Invalid version '${VERSION}': expected semver (e.g. v1.0.0)."
  fi

  if [[ -n "$THERMITE_INSTALL_URL" ]]; then
    if [[ ! "$THERMITE_INSTALL_URL" =~ ^https?://[^[:space:]\'\"\`\$\;\&\|\<\>\\]+$ ]]; then
      die "Invalid --install-url / THERMITE_INSTALL_URL '${THERMITE_INSTALL_URL}': expected a clean http:// or https:// URL."
    fi
    THERMITE_INSTALL_URL="${THERMITE_INSTALL_URL%/}"
  fi

  if [[ -n "$THERMITE_APP_TARBALL_URL" ]]; then
    if [[ ! "$THERMITE_APP_TARBALL_URL" =~ ^https?://[^[:space:]\'\"\`\$\;\&\|\<\>\\]+$ ]]; then
      die "Invalid THERMITE_APP_TARBALL_URL '${THERMITE_APP_TARBALL_URL}': expected a clean http:// or https:// URL."
    fi
  fi
}

check_node_ge_22_19() {
  command -v node >/dev/null 2>&1 || return 1
  local ver clean maj rest min
  ver="$(node -v 2>/dev/null || true)"
  clean="${ver#v}"
  maj="${clean%%.*}"
  rest="${clean#*.}"
  min="${rest%%.*}"
  [[ "$maj" =~ ^[0-9]+$ && "$min" =~ ^[0-9]+$ ]] || return 1
  if [[ "$maj" -gt 22 ]] || [[ "$maj" -eq 22 && "$min" -ge 19 ]]; then
    return 0
  fi
  return 1
}

check_port_free() {
  local port="$1"
  local in_use=0
  if command -v ss >/dev/null 2>&1; then
    if ss -H -ltn 2>/dev/null | awk '{print $4}' | grep -qE "(^|:)${port}$"; then
      in_use=1
    fi
  elif command -v netstat >/dev/null 2>&1; then
    if netstat -ltn 2>/dev/null | awk '{print $4}' | grep -qE "(^|:)${port}$"; then
      in_use=1
    fi
  fi

  if [[ "$in_use" -eq 1 ]]; then
    if [[ -f "${THERMITE_HOME}/compose.yaml" ]]; then
      log_warn "port ${port} is already listening (existing Thermite install detected at ${THERMITE_HOME})"
    else
      log_fail "port ${port} is already in use; free it or pass --port <other>"
    fi
  else
    log_ok "port ${port} is available"
  fi
}

detect_pkg_manager() {
  local mgr
  for mgr in apt-get dnf zypper pacman; do
    if command -v "$mgr" >/dev/null 2>&1; then
      DETECTED_PKG_MGR="$mgr"
      return 0
    fi
  done
  DETECTED_PKG_MGR=""
}

run_preflight() {
  printf 'Running non-destructive preflight checks...\n'

  # 1. OS & architecture
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  if [[ "$os" == "Linux" ]]; then
    log_ok "OS: Linux"
  else
    log_fail "OS '${os}' is not Linux (for macOS runners use join.sh; for local dev run from a checkout)"
  fi

  case "$arch" in
    x86_64|aarch64|arm64)
      log_ok "arch: ${arch}"
      ;;
    *)
      log_fail "unsupported architecture '${arch}' (expected x86_64 or aarch64)"
      ;;
  esac

  # 2. systemd (with WSL2 hint)
  if [[ -d /run/systemd/system ]]; then
    log_ok "systemd: active"
  else
    if grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
      log_fail "systemd is not running (WSL2 detected: add '[boot]' and 'systemd=true' to /etc/wsl.conf, then run 'wsl --shutdown')"
    else
      log_fail "systemd is not running as PID 1 (/run/systemd/system missing)"
    fi
  fi

  # 3. Distro package manager
  detect_pkg_manager
  if [[ -n "$DETECTED_PKG_MGR" ]]; then
    log_ok "package manager: ${DETECTED_PKG_MGR}"
  else
    log_warn "no supported distro package manager found (apt-get/dnf/zypper/pacman); container engine must already be installed"
  fi

  # 4. Reject snap-Docker cleanly
  local snap_docker=0
  if [[ -x /snap/bin/docker ]]; then
    snap_docker=1
  elif command -v snap >/dev/null 2>&1 && snap list docker >/dev/null 2>&1; then
    snap_docker=1
  fi
  if [[ "$snap_docker" -eq 1 ]]; then
    log_fail "snap-installed Docker detected (/snap/bin/docker); remove it ('sudo snap remove docker') and install Podman or Docker CE instead"
  else
    log_ok "snap-Docker: not present"
  fi

  # 5. Container engine probe
  if [[ -n "$ENGINE" ]]; then
    DETECTED_ENGINE="$ENGINE"
    log_ok "container engine requested: ${DETECTED_ENGINE}"
  elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    DETECTED_ENGINE="docker"
    log_ok "container engine: reusing running docker + compose"
  elif command -v podman >/dev/null 2>&1 && (podman compose version >/dev/null 2>&1 || command -v podman-compose >/dev/null 2>&1); then
    DETECTED_ENGINE="podman"
    log_ok "container engine: reusing podman + compose"
  else
    DETECTED_ENGINE="podman"
    if [[ -n "$DETECTED_PKG_MGR" ]]; then
      log_ok "container engine: will install podman + compose via ${DETECTED_PKG_MGR}"
    else
      log_fail "no container engine (docker/podman + compose) found and no supported package manager available"
    fi
  fi

  # 6. Host Node.js >= 22.19 (for native host CLI and thermite-runner.service)
  local node_ver="${THERMITE_NODE_VERSION#v}"
  if check_node_ge_22_19; then
    NODE_STATUS="$(node -v)"
    log_ok "Node.js: ${NODE_STATUS} (>= 22.19)"
  elif command -v node >/dev/null 2>&1; then
    NODE_STATUS="$(node -v) (will install official Node.js v${node_ver} into ${THERMITE_HOME}/node)"
    log_warn "Node.js: $(node -v) (< 22.19; will install official Node.js v${node_ver} into ${THERMITE_HOME}/node)"
  else
    NODE_STATUS="missing (will install official Node.js v${node_ver} into ${THERMITE_HOME}/node)"
    log_ok "Node.js: not present yet (will install official Node.js v${node_ver} into ${THERMITE_HOME}/node)"
  fi

  # 7. Ports (Control HTTP + NATS)
  check_port_free "$PORT"
  check_port_free "$NATS_PORT"

  # 8. Free disk >= 3 GB on /var/lib (or / fallback)
  local check_dir="/var/lib"
  [[ -d "$check_dir" ]] || check_dir="/"
  local avail_kb avail_gb
  avail_kb="$(df -Pk "$check_dir" | awk 'NR==2 {print $4}')"
  avail_gb="$((avail_kb / 1048576))"
  if [[ "$avail_kb" -ge 3145728 ]]; then
    log_ok "disk free on ${check_dir}: ${avail_gb} GB (>= 3 GB required)"
  else
    log_fail "disk free on ${check_dir}: ${avail_gb} GB (< 3 GB required)"
  fi

  # 9. RAM warning if < 1 GB
  if [[ -r /proc/meminfo ]]; then
    local mem_kb mem_mb
    mem_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
    mem_mb="$((mem_kb / 1024))"
    if [[ "$mem_kb" -lt 1048576 ]]; then
      log_warn "memory: ${mem_mb} MB (< 1024 MB recommended for Control + Postgres + NATS)"
    else
      log_ok "memory: ${mem_mb} MB"
    fi
  fi
}

resolve_local_build_dir() {
  if [[ "$THERMITE_BUILD_LOCAL" == "0" ]]; then
    return 1
  fi
  if [[ -n "$THERMITE_SOURCE_DIR" && -f "${THERMITE_SOURCE_DIR}/deploy/Dockerfile" ]]; then
    printf '%s\n' "$THERMITE_SOURCE_DIR"
    return 0
  fi
  if [[ "$THERMITE_BUILD_LOCAL" == "1" ]]; then
    local script_dir=""
    if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
      script_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
    fi
    if [[ -n "$script_dir" && -f "${script_dir}/deploy/Dockerfile" ]]; then
      printf '%s\n' "$script_dir"
      return 0
    fi
  fi
  return 1
}

resolve_app_source_dir() {
  local script_dir=""
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    script_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  fi
  if [[ -n "$THERMITE_SOURCE_DIR" && -f "${THERMITE_SOURCE_DIR}/packages/cli/src/bin.ts" ]]; then
    printf '%s\n' "$THERMITE_SOURCE_DIR"
    return 0
  elif [[ -n "$script_dir" && -f "${script_dir}/packages/cli/src/bin.ts" ]]; then
    printf '%s\n' "$script_dir"
    return 0
  fi
  return 1
}

is_truthy_yes() {
  case "${1:-}" in
    1|true|TRUE|True|yes|YES|Yes) return 0 ;;
    *) return 1 ;;
  esac
}

engine_needs_install() {
  if [[ "$DETECTED_ENGINE" == "docker" ]]; then
    return 1
  fi
  if command -v podman >/dev/null 2>&1 && (podman compose version >/dev/null 2>&1 || command -v podman-compose >/dev/null 2>&1); then
    return 1
  fi
  return 0
}

print_install_summary() {
  local pkg_line
  if engine_needs_install; then
    pkg_line="install podman podman-compose openssl curl tar (via ${DETECTED_PKG_MGR:-package manager})"
  else
    pkg_line="none (reusing ${DETECTED_ENGINE})"
  fi

  local node_line
  if check_node_ge_22_19; then
    node_line="already installed ($(node -v))"
  else
    local node_ver="${THERMITE_NODE_VERSION#v}"
    local arch node_arch
    arch="$(uname -m)"
    case "$arch" in
      x86_64|amd64) node_arch="x64" ;;
      aarch64|arm64) node_arch="arm64" ;;
      *) node_arch="$arch" ;;
    esac
    local dist_url="${THERMITE_NODE_DIST_URL%/}"
    local tarball_url="${dist_url}/v${node_ver}/node-v${node_ver}-linux-${node_arch}.tar.gz"
    local link_dir="${THERMITE_NODE_BIN_LINK_DIR:-/usr/local/bin}"
    node_line="download ${tarball_url} (SHA-256 verified) -> ${THERMITE_HOME%/}/node + non-clobbering ${link_dir} symlinks"
  fi

  local app_src="" app_line
  if app_src="$(resolve_app_source_dir)"; then
    if [[ -d "${app_src}/node_modules" ]]; then
      app_line="copy from ${app_src} -> ${THERMITE_HOME%/}/app"
    else
      app_line="copy from ${app_src} + npm ci --omit=dev -> ${THERMITE_HOME%/}/app"
    fi
  else
    local app_tarball="${THERMITE_APP_TARBALL_URL:-https://github.com/iammrduncan/thermite/archive/refs/tags/${VERSION}.tar.gz}"
    app_line="download ${app_tarball} + npm ci --omit=dev -> ${THERMITE_HOME%/}/app"
  fi

  local image="${THERMITE_IMAGE_REPO}:${VERSION}"
  local build_dir="" control_image_line
  if build_dir="$(resolve_local_build_dir)"; then
    control_image_line="build locally from ${build_dir}/deploy/Dockerfile (${image})"
  else
    control_image_line="pull ${image}"
  fi

  local user_note=""
  if ! id -u thermite >/dev/null 2>&1; then
    user_note="create user 'thermite', "
  fi
  if [[ "$NO_RUNNER" -eq 0 ]] && ! id -u thermite-runner >/dev/null 2>&1; then
    user_note="${user_note}create user 'thermite-runner', "
  fi
  local units="thermite.service, thermite-control.{path,service}"
  local dirs_note="${THERMITE_ETC}, ${THERMITE_HOME}, ${THERMITE_DATA}"
  if [[ "$NO_RUNNER" -eq 0 ]]; then
    units="${units}, thermite-runner.service"
    dirs_note="${dirs_note}, ${THERMITE_RUNNER_DATA}"
  fi

  cat <<EOF

Install plan (changes to be made on this host):
  System packages: ${pkg_line}
  Node.js: ${node_line}
  Host CLI/runner bundle: ${app_line}
  Control image: ${control_image_line}
  Compose images: nats:2.15.1-alpine, pgvector/pgvector:0.8.7-pg18-trixie
  Host files & services: ${user_note}directories (${dirs_note}), ${THERMITE_BIN_LINK}, systemd units (${units})
EOF
}

confirm_install_plan() {
  print_install_summary
  printf '\n'
  if is_truthy_yes "$ASSUME_YES"; then
    printf 'Auto-approved (--yes); proceeding.\n'
    return 0
  fi

  local reply=""
  if [[ -t 0 || "${THERMITE_CONFIRM_STDIN:-0}" == "1" ]]; then
    printf 'Proceed with downloading and installing the items above? [y/N] '
    IFS= read -r reply || reply=""
  elif [[ -r /dev/tty && -w /dev/tty ]] && (: </dev/tty >/dev/tty) 2>/dev/null; then
    printf 'Proceed with downloading and installing the items above? [y/N] ' >/dev/tty
    IFS= read -r reply </dev/tty || reply=""
  else
    printf 'setup.sh: non-interactive shell detected; re-run with --yes (-y) to approve the install plan above, or --dry-run to inspect.\n' >&2
    exit 1
  fi

  case "$reply" in
    y|Y|[Yy][Ee][Ss])
      return 0
      ;;
    *)
      printf 'setup.sh: cancelled by user; no changes were made.\n' >&2
      exit 1
      ;;
  esac
}

print_dry_run_plan() {
  local image="${THERMITE_IMAGE_REPO}:${VERSION}"
  local build_dir="" image_plan="${image}"
  if build_dir="$(resolve_local_build_dir)"; then
    image_plan="${image} (build locally from ${build_dir}/deploy/Dockerfile)"
  fi
  local runner_plan="thermite-runner.service"
  if [[ "$NO_RUNNER" -eq 1 ]]; then
    runner_plan="disabled (--no-runner)"
  fi
  local thermy_plan="enabled (in-process, dedicated thermy_fxbot DB)"
  if [[ "$NO_THERMY" -eq 1 ]] || is_truthy_yes "${THERMITE_DISABLE_THERMY:-0}"; then
    thermy_plan="disabled (--no-thermy)"
  fi
  cat <<EOF

Dry-run plan (no files or services modified):
  Version:         ${VERSION}
  Control image:   ${image_plan}
  Container stack: ${DETECTED_ENGINE} compose (3 services: control, nats, db; zero host socket mounts)
  Host Node.js:    ${NODE_STATUS}
  Host CLI bundle: ${THERMITE_HOME}/app (powers thermite join/runner/init/run/pull)
  Control bind:    http://127.0.0.1:${PORT}
  NATS bind:       127.0.0.1:${NATS_PORT} (bootstrapped with NKey SYS/THERMITE auth before NATS start)
  Install dir:     ${THERMITE_HOME}/{compose.yaml,nats.conf,.env,thermite,app}
  CLI symlink:     ${THERMITE_BIN_LINK} -> ${THERMITE_HOME}/thermite
  Secrets & env:   ${THERMITE_ETC}/{secret.key (0400),thermite.env,runner.env,packages}
  Data dir:        ${THERMITE_DATA}/{data,nats (0755),backups (0700),control/{requests (0770),processed (root:root 0700),receipts (root:root 0700)}}
  Runner dir:      ${THERMITE_RUNNER_DATA} (0700, user thermite-runner)
  Systemd units:   thermite.service, thermite-control.path, thermite-control.service
  Local runner:    ${runner_plan}
  Thermy copilot:  ${thermy_plan}
EOF
}

record_packages() {
  local pkg_file="${THERMITE_ETC}/packages"
  mkdir -p -- "$THERMITE_ETC"
  touch "$pkg_file"
  local pkg
  for pkg in "$@"; do
    if ! grep -qxF "$pkg" "$pkg_file" 2>/dev/null; then
      printf '%s\n' "$pkg" >> "$pkg_file"
    fi
  done
  chmod 0644 "$pkg_file"
}

ensure_engine() {
  if [[ "$DETECTED_ENGINE" == "docker" ]]; then
    if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
      return 0
    fi
    die "Docker with Compose v2 not found. Install Docker CE first or omit --engine docker to install Podman."
  fi

  if command -v podman >/dev/null 2>&1 && (podman compose version >/dev/null 2>&1 || command -v podman-compose >/dev/null 2>&1); then
    return 0
  fi

  [[ -n "$DETECTED_PKG_MGR" ]] || die "Cannot install podman: no supported package manager detected."
  printf 'Installing podman and compose via %s...\n' "$DETECTED_PKG_MGR"

  case "$DETECTED_PKG_MGR" in
    apt-get)
      INSTALLED_PACKAGES=(podman podman-compose openssl curl tar)
      DEBIAN_FRONTEND=noninteractive apt-get update -qq
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${INSTALLED_PACKAGES[@]}"
      ;;
    dnf)
      INSTALLED_PACKAGES=(podman podman-compose openssl curl tar)
      dnf install -y -q "${INSTALLED_PACKAGES[@]}"
      ;;
    zypper)
      INSTALLED_PACKAGES=(podman podman-compose openssl curl tar)
      zypper --non-interactive install "${INSTALLED_PACKAGES[@]}"
      ;;
    pacman)
      INSTALLED_PACKAGES=(podman podman-compose openssl curl tar)
      pacman -Sy --noconfirm --needed "${INSTALLED_PACKAGES[@]}"
      ;;
    *)
      die "Unsupported package manager: ${DETECTED_PKG_MGR}"
      ;;
  esac

  record_packages "${INSTALLED_PACKAGES[@]}"
}

_NODE_DL_DIR=""
_NODE_STAGE_DIR=""
_NODE_OLD_DIR=""

cleanup_node_tmp() {
  if [[ -n "${_NODE_DL_DIR:-}" ]]; then
    rm -rf -- "$_NODE_DL_DIR"
    _NODE_DL_DIR=""
  fi
  if [[ -n "${_NODE_STAGE_DIR:-}" ]]; then
    rm -rf -- "$_NODE_STAGE_DIR"
    _NODE_STAGE_DIR=""
  fi
  if [[ -n "${_NODE_OLD_DIR:-}" ]]; then
    rm -rf -- "$_NODE_OLD_DIR"
    _NODE_OLD_DIR=""
  fi
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 < "$file" | awk '{print tolower($NF)}'
  else
    return 1
  fi
}

ensure_node() {
  if check_node_ge_22_19; then
    return 0
  fi

  local node_ver="${THERMITE_NODE_VERSION#v}"
  if [[ ! "$node_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    die "Invalid THERMITE_NODE_VERSION '${THERMITE_NODE_VERSION}' (expected major.minor.patch, e.g. 22.23.4)."
  fi

  local arch node_arch
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64)
      node_arch="x64"
      ;;
    aarch64|arm64)
      node_arch="arm64"
      ;;
    *)
      die "Unsupported architecture '${arch}' for official Node.js binary install (expected x86_64 or aarch64)."
      ;;
  esac

  command -v curl >/dev/null 2>&1 || die "curl is required to install official Node.js v${node_ver}."
  command -v tar >/dev/null 2>&1 || die "tar is required to install official Node.js v${node_ver}."

  local home_dir="${THERMITE_HOME%/}"
  local node_dir="${home_dir}/node"
  [[ ! -L "$home_dir" ]] || die "Refusing symlinked path: ${home_dir}"
  [[ ! -L "$node_dir" ]] || die "Refusing symlinked path: ${node_dir}"
  mkdir -p -- "$home_dir"

  local dist_url="${THERMITE_NODE_DIST_URL%/}"
  local tarball_name="node-v${node_ver}-linux-${node_arch}.tar.gz"
  local shasums_url="${dist_url}/v${node_ver}/SHASUMS256.txt"
  local tarball_url="${dist_url}/v${node_ver}/${tarball_name}"

  _NODE_DL_DIR="$(mktemp -d)"
  _NODE_STAGE_DIR="$(mktemp -d "${home_dir}/.node-stage.XXXXXX")"
  _NODE_OLD_DIR=""
  trap cleanup_node_tmp EXIT
  trap 'cleanup_node_tmp; exit 130' INT
  trap 'cleanup_node_tmp; exit 143' TERM

  printf 'Installing official Node.js v%s (linux-%s) into %s...\n' "$node_ver" "$node_arch" "$node_dir"
  local shasums_file="${_NODE_DL_DIR}/SHASUMS256.txt"
  local tarball_file="${_NODE_DL_DIR}/${tarball_name}"
  curl -fsSL "$shasums_url" -o "$shasums_file" \
    || die "Failed to download Node.js checksums from ${shasums_url}."
  curl -fsSL "$tarball_url" -o "$tarball_file" \
    || die "Failed to download Node.js tarball from ${tarball_url}."

  local expected_sha actual_sha
  expected_sha="$(awk -v f="$tarball_name" '
    {
      sub(/\r$/, "")
      name = $2
      sub(/^\*/, "", name)
      if (name == f) {
        print tolower($1)
        exit
      }
    }
  ' "$shasums_file")"
  if [[ ! "$expected_sha" =~ ^[0-9a-f]{64}$ ]]; then
    die "Missing or invalid SHA-256 entry for ${tarball_name} in SHASUMS256.txt."
  fi

  actual_sha="$(compute_sha256 "$tarball_file")" \
    || die "No SHA-256 verification tool found (sha256sum, shasum, or openssl required)."
  if [[ ! "$actual_sha" =~ ^[0-9a-f]{64}$ ]]; then
    die "Failed to compute SHA-256 checksum for ${tarball_name}."
  fi
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    die "SHA-256 checksum mismatch for ${tarball_name} (expected ${expected_sha}, got ${actual_sha})."
  fi

  tar -xzf "$tarball_file" --strip-components=1 -C "$_NODE_STAGE_DIR" \
    || die "Failed to extract ${tarball_name}."
  chmod -R a+rX "$_NODE_STAGE_DIR"

  if [[ -e "$node_dir" ]]; then
    _NODE_OLD_DIR="$(mktemp -d "${home_dir}/.node-old.XXXXXX")"
    mv -f -- "$node_dir" "${_NODE_OLD_DIR}/node"
  fi
  if ! mv -f -- "$_NODE_STAGE_DIR" "$node_dir"; then
    if [[ -n "$_NODE_OLD_DIR" && -d "${_NODE_OLD_DIR}/node" ]]; then
      mv -f -- "${_NODE_OLD_DIR}/node" "$node_dir" || true
    fi
    die "Failed to install Node.js into ${node_dir}."
  fi
  _NODE_STAGE_DIR=""
  cleanup_node_tmp
  trap - EXIT INT TERM

  PATH="${node_dir}/bin:${PATH}"
  export PATH
  hash -r 2>/dev/null || true

  local link_dir="${THERMITE_NODE_BIN_LINK_DIR:-/usr/local/bin}"
  if [[ -d "$link_dir" && -w "$link_dir" ]]; then
    local link_node="${link_dir}/node"
    local should_link=0
    if [[ ! -e "$link_node" && ! -L "$link_node" ]]; then
      should_link=1
    elif [[ -L "$link_node" ]]; then
      local link_target
      link_target="$(readlink "$link_node" 2>/dev/null || true)"
      case "$link_target" in
        "${node_dir}/"*) should_link=1 ;;
      esac
    fi
    if [[ "$should_link" -eq 1 ]]; then
      local bin_name dest_link dest_target
      for bin_name in node npm npx; do
        [[ -x "${node_dir}/bin/${bin_name}" ]] || continue
        dest_link="${link_dir}/${bin_name}"
        if [[ ! -e "$dest_link" && ! -L "$dest_link" ]]; then
          ln -sfn "${node_dir}/bin/${bin_name}" "$dest_link"
        elif [[ -L "$dest_link" ]]; then
          dest_target="$(readlink "$dest_link" 2>/dev/null || true)"
          case "$dest_target" in
            "${node_dir}/"*) ln -sfn "${node_dir}/bin/${bin_name}" "$dest_link" ;;
          esac
        fi
      done
    fi
  fi

  if ! check_node_ge_22_19; then
    local found="none"
    command -v node >/dev/null 2>&1 && found="$(node -v 2>/dev/null || printf 'unknown')"
    die "Node.js >= 22.19 is required for host CLI and runner (found: ${found}). Install Node.js 22 LTS and re-run setup.sh."
  fi
}

install_asset() {
  local rel_path="$1"
  local dest="$2"
  local mode="$3"
  local script_dir=""
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    script_dir="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  fi

  mkdir -p -- "$(dirname -- "$dest")"
  if [[ -n "$THERMITE_SOURCE_DIR" && -f "${THERMITE_SOURCE_DIR}/${rel_path}" ]]; then
    install -m "$mode" "${THERMITE_SOURCE_DIR}/${rel_path}" "$dest"
  elif [[ -n "$script_dir" && -f "${script_dir}/${rel_path}" ]]; then
    install -m "$mode" "${script_dir}/${rel_path}" "$dest"
  else
    local tmp url
    url="${THERMITE_RELEASE_BASE_URL}/${VERSION}/${rel_path}"
    tmp="$(umask 077 && mktemp "${dest}.XXXXXX")"
    if ! curl -fsSL "$url" -o "$tmp" || ! chmod "$mode" "$tmp" || ! mv -f -- "$tmp" "$dest"; then
      rm -f -- "$tmp"
      die "Failed to fetch ${rel_path} from ${url}"
    fi
  fi
}

install_app_bundle() {
  local app_dir="${THERMITE_HOME}/app"
  local src_dir=""
  src_dir="$(resolve_app_source_dir || true)"

  local stage_dir tmp_tar=""
  stage_dir="$(mktemp -d "${THERMITE_HOME}/.app-stage.XXXXXX")"
  cleanup_stage() {
    rm -rf -- "$stage_dir"
    [[ -n "$tmp_tar" ]] && rm -f -- "$tmp_tar"
  }

  if [[ -n "$src_dir" ]]; then
    mkdir -p -- "${stage_dir}/packages"
    cp -- "${src_dir}/package.json" "${src_dir}/package-lock.json" "${src_dir}/tsconfig.base.json" "${src_dir}/tsconfig.json" "${stage_dir}/"
    local pkg
    for pkg in core runner cli; do
      cp -R -- "${src_dir}/packages/${pkg}" "${stage_dir}/packages/${pkg}"
    done
    local plugin_manifest plugin_dir plugin
    for plugin_manifest in "${src_dir}"/plugins/*/plugin.json; do
      [[ -f "$plugin_manifest" ]] || continue
      if node --input-type=module -e 'import { readFileSync } from "node:fs"; const m = JSON.parse(readFileSync(process.argv[1], "utf8")); const r = m?.extensions?.["com.usethermite"]?.runner; process.exit(typeof r === "string" && r.trim() ? 0 : 1);' "$plugin_manifest" >/dev/null 2>&1; then
        plugin_dir="$(dirname -- "$plugin_manifest")"
        plugin="$(basename -- "$plugin_dir")"
        mkdir -p -- "${stage_dir}/plugins"
        cp -R -- "$plugin_dir" "${stage_dir}/plugins/${plugin}"
      fi
    done
    if [[ -d "${src_dir}/node_modules" ]]; then
      cp -a -- "${src_dir}/node_modules" "${stage_dir}/node_modules"
    else
      local pkg_json pkg_name
      for pkg_json in "${src_dir}"/packages/*/package.json; do
        [[ -f "$pkg_json" ]] || continue
        pkg_name="$(basename -- "$(dirname -- "$pkg_json")")"
        if [[ ! -f "${stage_dir}/packages/${pkg_name}/package.json" ]]; then
          mkdir -p -- "${stage_dir}/packages/${pkg_name}"
          cp -- "$pkg_json" "${stage_dir}/packages/${pkg_name}/package.json"
        fi
      done
      if ! (cd "$stage_dir" && npm ci --omit=dev >/dev/null 2>&1); then
        cleanup_stage
        die "Failed to install runtime dependencies for ${app_dir}"
      fi
    fi
  else
    local tarball_url="${THERMITE_APP_TARBALL_URL:-https://github.com/iammrduncan/thermite/archive/refs/tags/${VERSION}.tar.gz}"
    tmp_tar="$(umask 077 && mktemp "${THERMITE_HOME}/.thermite-src-tar.XXXXXX")"
    if ! curl -fsSL "$tarball_url" -o "$tmp_tar" \
      || ! tar -xzf "$tmp_tar" --strip-components=1 -C "$stage_dir"; then
      cleanup_stage
      die "Failed to download or extract Thermite runtime bundle from ${tarball_url}"
    fi
    rm -f -- "$tmp_tar"
    tmp_tar=""
    if ! (cd "$stage_dir" && npm ci --omit=dev); then
      cleanup_stage
      die "Failed to install Node runtime dependencies in ${stage_dir}"
    fi
  fi

  if [[ ! -f "${stage_dir}/packages/cli/src/bin.ts" ]]; then
    cleanup_stage
    die "Runtime bundle is missing packages/cli/src/bin.ts"
  fi

  rm -rf -- "$app_dir"
  mv -f -- "$stage_dir" "$app_dir"
  chmod -R a+rX "$app_dir"
}

probe_local_host_devices() {
  local data_dir="${THERMITE_DATA}/data"
  local dest="${data_dir}/local-host.json"
  [[ ! -L "$data_dir" ]] || die "Refusing symlinked path: ${data_dir}"
  [[ ! -L "$dest" ]] || die "Refusing symlinked path: ${dest}"
  mkdir -p -- "$data_dir"

  local hw_json=""
  if ! hw_json="$(run_as_thermite_runner "$THERMITE_BIN_LINK" detect-devices --json 2>/dev/null)" || [[ -z "$hw_json" || "$hw_json" != \{* ]]; then
    log_warn "could not probe local host devices (continuing without ${dest})"
    return 0
  fi

  local detected_engine="" detected_wall="host"
  detected_engine="$(probe_runner_container_engine || true)"
  [[ -n "$detected_engine" ]] && detected_wall="container"

  local tmp
  tmp="$(umask 022 && mktemp "${data_dir}/.local-host.json.XXXXXX")"
  if ! (command -v node >/dev/null 2>&1 && node -e 'const o=JSON.parse(process.argv[1]);if(!o||typeof o!=="object"||Array.isArray(o))process.exit(1);o.wallMode=process.argv[2];o.containerEngine=(process.argv[3]==="docker"||process.argv[3]==="podman")?process.argv[3]:null;process.stdout.write(JSON.stringify(o,null,2)+"\n")' "$hw_json" "$detected_wall" "$detected_engine" > "$tmp" 2>/dev/null); then
    printf '%s\n' "$hw_json" > "$tmp"
  fi
  chmod 0644 "$tmp"
  if [[ "$(id -u)" -eq 0 ]] && id -u thermite >/dev/null 2>&1; then
    chown thermite:thermite "$tmp"
  fi
  mv -f -- "$tmp" "$dest"

  local summary=""
  if command -v node >/dev/null 2>&1; then
    summary="$(node -e '
      const fs = require("node:fs");
      try {
        const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const devs = Array.isArray(d.devices) ? d.devices : [];
        const parts = devs.map((x) => `${x.id} (${x.kind}: ${x.name})`);
        process.stdout.write(parts.length ? parts.join(", ") : "none");
      } catch {}
    ' "$dest" 2>/dev/null || true)"
  fi
  if [[ -n "$summary" ]]; then
    log_ok "detected local host devices: ${summary}"
  else
    log_ok "detected local host devices (saved to ${dest})"
  fi
}

sync_local_host_runner_metadata() {
  local fallback_wall="${1:-}"
  local data_dir="${THERMITE_DATA}/data"
  local dest="${data_dir}/local-host.json"
  local runner_cfg="${THERMITE_RUNNER_DATA}/runner.json"

  [[ ! -L "$THERMITE_DATA" ]] || die "Refusing symlinked path: ${THERMITE_DATA}"
  [[ ! -L "$data_dir" ]] || die "Refusing symlinked path: ${data_dir}"
  [[ ! -L "$dest" ]] || die "Refusing symlinked path: ${dest}"
  [[ ! -L "$THERMITE_RUNNER_DATA" ]] || die "Refusing symlinked path: ${THERMITE_RUNNER_DATA}"
  [[ ! -L "$runner_cfg" ]] || die "Refusing symlinked path: ${runner_cfg}"

  [[ -f "$runner_cfg" && -f "$dest" ]] || return 0
  command -v node >/dev/null 2>&1 || return 0

  local tmp
  tmp="$(umask 022 && mktemp "${data_dir}/.local-host.json.XXXXXX")"
  if node -e '
    const fs = require("node:fs");
    const readRegJson = (p) => {
      const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > 262144) process.exit(1);
        return JSON.parse(fs.readFileSync(fd, "utf8"));
      } finally {
        fs.closeSync(fd);
      }
    };
    const cfg = readRegJson(process.argv[1]);
    const host = readRegJson(process.argv[2]);
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) process.exit(1);
    if (!host || typeof host !== "object" || Array.isArray(host)) process.exit(1);
    if (typeof cfg.machineId === "string" && cfg.machineId.trim() && cfg.machineId.trim().length <= 128) {
      host.machineId = cfg.machineId.trim();
    }
    if (cfg.wallPlugin === "wall-container") {
      host.wallMode = "container";
    } else if (cfg.wallPlugin === "wall-host") {
      host.wallMode = "host";
    } else if (process.argv[3] === "container" || process.argv[3] === "host") {
      host.wallMode = process.argv[3];
    }
    process.stdout.write(JSON.stringify(host, null, 2) + "\n");
  ' "$runner_cfg" "$dest" "$fallback_wall" > "$tmp" 2>/dev/null; then
    chmod 0644 "$tmp"
    if [[ "$(id -u)" -eq 0 ]] && id -u thermite >/dev/null 2>&1; then
      chown thermite:thermite "$tmp"
    fi
    mv -f -- "$tmp" "$dest"
  else
    rm -f -- "$tmp"
  fi
}

read_env_file_value() {
  local env_file="$1"
  local key="$2"
  [[ -f "$env_file" ]] || return 0
  awk -v k="$key" '
    { sub(/\r$/, "") }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      idx = index($0, "=")
      if (idx == 0) next
      lhs = substr($0, 1, idx - 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", lhs)
      if (lhs == k) {
        val = substr($0, idx + 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
        if (length(val) >= 2 &&
            ((substr(val, 1, 1) == "\"" && substr(val, length(val), 1) == "\"") ||
             (substr(val, 1, 1) == "'"'"'" && substr(val, length(val), 1) == "'"'"'"))) {
          val = substr(val, 2, length(val) - 2)
        }
        found = val
      }
    }
    END { if (found != "") print found }
  ' "$env_file"
}

detect_host_lan_ip() {
  local cand=""
  if command -v ip >/dev/null 2>&1; then
    cand="$(ip -4 route get 192.0.2.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}' || true)"
    case "$cand" in
      127.*|169.254.*|100.6[4-9].*|100.[7-9][0-9].*|100.1[0-1][0-9].*|100.12[0-7].*|10.88.*|10.89.*|172.17.*)
        cand=""
        ;;
    esac
  fi
  if [[ -z "$cand" ]] && command -v hostname >/dev/null 2>&1; then
    local tok
    for tok in $(hostname -I 2>/dev/null || true); do
      case "$tok" in
        *:*|127.*|169.254.*|100.6[4-9].*|100.[7-9][0-9].*|100.1[0-1][0-9].*|100.12[0-7].*|10.88.*|10.89.*|172.17.*)
          continue
          ;;
        [0-9]*.[0-9]*.[0-9]*.[0-9]*)
          cand="$tok"
          break
          ;;
      esac
    done
  fi
  if [[ "$cand" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    printf '%s' "$cand"
  fi
}

url_encode_pw() {
  local raw="$1"
  if [[ "$raw" =~ ^[A-Za-z0-9._~-]+$ ]]; then
    printf '%s' "$raw"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(encodeURIComponent(process.argv[1]).replace(/[!\x27()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()))' "$raw"
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import sys, urllib.parse; sys.stdout.write(urllib.parse.quote(sys.argv[1], safe=""))' "$raw"
    return 0
  fi
  local LC_ALL=C i ch
  for ((i = 0; i < ${#raw}; i++)); do
    ch="${raw:i:1}"
    case "$ch" in
      [A-Za-z0-9._~-]) printf '%s' "$ch" ;;
      *) printf '%%%02X' "'$ch" ;;
    esac
  done
}

write_stack_env_file() {
  local t_uid="$1"
  local t_gid="$2"
  local env_file="${3:-${THERMITE_HOME}/.env}"
  local env_dir
  env_dir="$(dirname -- "$env_file")"

  [[ ! -L "$env_file" ]] || die "Refusing symlinked path: ${env_file}"
  mkdir -p -- "$env_dir"

  local pg_pass=""
  if [[ -f "$env_file" ]]; then
    pg_pass="$(read_env_file_value "$env_file" "THERMITE_PG_PASSWORD")"
  fi
  if [[ -z "$pg_pass" ]]; then
    pg_pass="$(openssl rand -hex 24)"
  fi

  local disable_thermy=""
  if [[ "$NO_THERMY" -eq 1 ]]; then
    disable_thermy="1"
  elif [[ -n "${THERMITE_DISABLE_THERMY+x}" ]]; then
    disable_thermy="${THERMITE_DISABLE_THERMY}"
  elif [[ -f "$env_file" ]]; then
    disable_thermy="$(read_env_file_value "$env_file" "THERMITE_DISABLE_THERMY")"
  fi
  if [[ -z "$disable_thermy" ]]; then
    disable_thermy="0"
  fi

  local thermy_pg_pass=""
  if [[ -f "$env_file" ]]; then
    thermy_pg_pass="$(read_env_file_value "$env_file" "THERMY_PG_PASSWORD")"
  fi
  if ! is_truthy_yes "$disable_thermy" && [[ -z "$thermy_pg_pass" ]]; then
    if command -v openssl >/dev/null 2>&1; then
      thermy_pg_pass="$(openssl rand -hex 24)"
    else
      thermy_pg_pass="$(od -An -tx1 -N 24 /dev/urandom | tr -d ' \t\r\n')"
    fi
  fi

  local thermy_db_url=""
  if is_truthy_yes "$disable_thermy"; then
    thermy_db_url=""
  elif [[ -n "${THERMITE_THERMY_DATABASE_URL+x}" ]]; then
    thermy_db_url="${THERMITE_THERMY_DATABASE_URL}"
  else
    if [[ -f "$env_file" ]]; then
      thermy_db_url="$(read_env_file_value "$env_file" "THERMITE_THERMY_DATABASE_URL")"
    fi
    if [[ -z "$thermy_db_url" || "$thermy_db_url" == postgres://thermy_fxbot:*@db:5432/thermy_fxbot ]]; then
      if [[ -n "$thermy_pg_pass" ]]; then
        thermy_db_url="postgres://thermy_fxbot:$(url_encode_pw "$thermy_pg_pass")@db:5432/thermy_fxbot"
      fi
    fi
  fi

  local public_url=""
  if [[ -n "${THERMITE_PUBLIC_URL+x}" ]]; then
    public_url="${THERMITE_PUBLIC_URL}"
  elif [[ -f "$env_file" ]]; then
    public_url="$(read_env_file_value "$env_file" "THERMITE_PUBLIC_URL")"
  fi

  local control_bind=""
  if [[ -n "${THERMITE_CONTROL_BIND:-}" ]]; then
    control_bind="${THERMITE_CONTROL_BIND}"
  elif [[ -f "$env_file" ]]; then
    control_bind="$(read_env_file_value "$env_file" "THERMITE_CONTROL_BIND")"
  fi

  local install_url=""
  if [[ -n "${THERMITE_INSTALL_URL:-}" ]]; then
    install_url="${THERMITE_INSTALL_URL}"
  elif [[ -f "$env_file" ]]; then
    install_url="$(read_env_file_value "$env_file" "THERMITE_INSTALL_URL")"
  fi

  local app_tarball_url=""
  if [[ -n "${THERMITE_APP_TARBALL_URL:-}" ]]; then
    app_tarball_url="${THERMITE_APP_TARBALL_URL}"
  elif [[ -f "$env_file" ]]; then
    app_tarball_url="$(read_env_file_value "$env_file" "THERMITE_APP_TARBALL_URL")"
  fi

  local enable_plugins=""
  if [[ -n "${THERMITE_ENABLE_PLUGINS+x}" ]]; then
    enable_plugins="${THERMITE_ENABLE_PLUGINS}"
  elif [[ -f "$env_file" ]]; then
    enable_plugins="$(read_env_file_value "$env_file" "THERMITE_ENABLE_PLUGINS")"
  fi
  if [[ -z "$enable_plugins" && -z "${THERMITE_ENABLE_PLUGINS+x}" ]]; then
    enable_plugins="p2p-webrtc,net-wireguard"
  fi

  local host_lan_ip=""
  if [[ -n "${THERMITE_HOST_LAN_IP+x}" ]]; then
    host_lan_ip="${THERMITE_HOST_LAN_IP}"
  elif [[ -f "$env_file" ]]; then
    host_lan_ip="$(read_env_file_value "$env_file" "THERMITE_HOST_LAN_IP")"
  fi
  if [[ -z "$host_lan_ip" && -z "${THERMITE_HOST_LAN_IP+x}" ]]; then
    host_lan_ip="$(detect_host_lan_ip)"
  fi

  local no_auth_loopback=""
  if [[ -n "${THERMITE_NO_AUTH_LOOPBACK+x}" ]]; then
    no_auth_loopback="${THERMITE_NO_AUTH_LOOPBACK}"
  elif [[ -f "$env_file" ]]; then
    no_auth_loopback="$(read_env_file_value "$env_file" "THERMITE_NO_AUTH_LOOPBACK")"
  fi
  if [[ -z "$no_auth_loopback" ]]; then
    no_auth_loopback="0"
  fi

  local env_tmp
  env_tmp="$(umask 077 && mktemp "${env_dir}/.env.XXXXXX")"
  if ! {
    printf 'THERMITE_IMAGE=%s:%s\n' "$THERMITE_IMAGE_REPO" "$VERSION"
    printf 'THERMITE_PORT=%s\n' "$PORT"
    printf 'THERMITE_NATS_BIND=127.0.0.1:%s\n' "$NATS_PORT"
    printf 'THERMITE_PG_PASSWORD=%s\n' "$pg_pass"
    printf 'THERMY_PG_PASSWORD=%s\n' "$thermy_pg_pass"
    printf 'THERMITE_THERMY_DATABASE_URL=%s\n' "$thermy_db_url"
    printf 'THERMITE_DISABLE_THERMY=%s\n' "$disable_thermy"
    printf 'THERMITE_UID=%s\n' "$t_uid"
    printf 'THERMITE_GID=%s\n' "$t_gid"
    printf 'THERMITE_PUBLIC_URL=%s\n' "$public_url"
    printf 'THERMITE_INSTALL_URL=%s\n' "$install_url"
    printf 'THERMITE_APP_TARBALL_URL=%s\n' "$app_tarball_url"
    printf 'THERMITE_ENABLE_PLUGINS=%s\n' "$enable_plugins"
    printf 'THERMITE_HOST_LAN_IP=%s\n' "$host_lan_ip"
    printf 'THERMITE_NO_AUTH_LOOPBACK=%s\n' "$no_auth_loopback"
    if [[ -n "$control_bind" ]]; then
      printf 'THERMITE_CONTROL_BIND=%s\n' "$control_bind"
    fi
    if [[ -f "$env_file" ]]; then
      awk '
        BEGIN {
          managed["THERMITE_IMAGE"] = 1
          managed["THERMITE_PORT"] = 1
          managed["THERMITE_NATS_BIND"] = 1
          managed["THERMITE_PG_PASSWORD"] = 1
          managed["THERMY_PG_PASSWORD"] = 1
          managed["THERMITE_THERMY_DATABASE_URL"] = 1
          managed["THERMITE_DISABLE_THERMY"] = 1
          managed["THERMITE_UID"] = 1
          managed["THERMITE_GID"] = 1
          managed["THERMITE_PUBLIC_URL"] = 1
          managed["THERMITE_CONTROL_BIND"] = 1
          managed["THERMITE_INSTALL_URL"] = 1
          managed["THERMITE_APP_TARBALL_URL"] = 1
          managed["THERMITE_ENABLE_PLUGINS"] = 1
          managed["THERMITE_HOST_LAN_IP"] = 1
          managed["THERMITE_NO_AUTH_LOOPBACK"] = 1
        }
        { sub(/\r$/, "") }
        /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
        {
          idx = index($0, "=")
          if (idx == 0) next
          lhs = substr($0, 1, idx - 1)
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", lhs)
          if (lhs != "" && !(lhs in managed)) {
            print $0
          }
        }
      ' "$env_file"
    fi
  } > "$env_tmp"; then
    rm -f -- "$env_tmp"
    return 1
  fi
  chmod 0600 "$env_tmp"
  mv -f -- "$env_tmp" "$env_file"
}

run_as_thermite_runner() {
  if [[ "$(id -u)" -eq 0 ]] && id -u thermite-runner >/dev/null 2>&1; then
    local r_uid; r_uid="$(id -u thermite-runner)"
    if command -v runuser >/dev/null 2>&1; then
      runuser -u thermite-runner -- env HOME="$THERMITE_RUNNER_DATA" XDG_RUNTIME_DIR="/run/user/${r_uid}" "$@"
    else
      su -s /bin/sh thermite-runner -c 'exec "$@"' _ env HOME="$THERMITE_RUNNER_DATA" XDG_RUNTIME_DIR="/run/user/${r_uid}" "$@"
    fi
  else
    "$@"
  fi
}

probe_runner_container_engine() {
  local pref="${THERMITE_ENGINE:-${ENGINE:-}}"
  local order=(podman docker)
  if [[ "$pref" == "docker" ]]; then
    order=(docker podman)
  fi
  local cand t=()
  command -v timeout >/dev/null 2>&1 && t=(timeout 5)
  for cand in "${order[@]}"; do
    command -v "$cand" >/dev/null 2>&1 || continue
    if run_as_thermite_runner "${t[@]}" "$cand" info >/dev/null 2>&1; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

probe_runner_container_reachability() {
  [[ -n "$(probe_runner_container_engine || true)" ]]
}

cleanup_runner_probe_tmp() {
  local tmp_dir="${1:-}"
  [[ -n "$tmp_dir" && -d "$tmp_dir" && ! -L "$tmp_dir" ]] || return 0
  local entry
  shopt -s nullglob
  for entry in "${tmp_dir}"/thermite-wall-* "${tmp_dir}"/thermite-selftest-*; do
    [[ ! -L "$entry" ]] || continue
    rm -rf -- "$entry" 2>/dev/null || true
  done
  shopt -u nullglob
}

setup_layout_and_secrets() {
  if ! id -u thermite >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$THERMITE_DATA" --shell /usr/sbin/nologin thermite
  fi

  local t_uid t_gid
  t_uid="$(id -u thermite)"
  t_gid="$(id -g thermite)"

  local p
  for p in \
    "$THERMITE_ETC" \
    "${THERMITE_ETC}/runner.env" \
    "$THERMITE_HOME" \
    "$THERMITE_DATA" \
    "$THERMITE_RUNNER_DATA" \
    "${THERMITE_RUNNER_DATA}/runner.json" \
    "${THERMITE_RUNNER_DATA}/runner.nk" \
    "${THERMITE_DATA}/nats" \
    "${THERMITE_DATA}/nats/users.conf" \
    "${THERMITE_DATA}/control" \
    "${THERMITE_DATA}/control/requests" \
    "${THERMITE_DATA}/control/processed" \
    "${THERMITE_DATA}/control/receipts"; do
    [[ ! -L "$p" ]] || die "Refusing symlinked path: ${p}"
  done

  mkdir -p -- \
    "$THERMITE_ETC" \
    "$THERMITE_HOME" \
    "${THERMITE_DATA}/data" \
    "${THERMITE_DATA}/nats" \
    "${THERMITE_DATA}/backups" \
    "${THERMITE_DATA}/control/requests" \
    "${THERMITE_DATA}/control/processed" \
    "${THERMITE_DATA}/control/receipts"

  chown root:thermite "$THERMITE_ETC"
  chmod 0750 "$THERMITE_ETC"

  # Strict privilege separation:
  # - /var/lib/thermite belongs to root:thermite 0750 (unreadable by thermite-runner).
  # - /var/lib/thermite-runner belongs exclusively to thermite-runner:thermite-runner 0700.
  chown root:thermite "$THERMITE_DATA"
  chmod 0750 "$THERMITE_DATA"
  chown -R thermite:thermite \
    "${THERMITE_DATA}/data" \
    "${THERMITE_DATA}/nats" \
    "${THERMITE_DATA}/backups"
  chmod 0755 "${THERMITE_DATA}/nats"
  chmod 0700 "${THERMITE_DATA}/backups"

  chown root:thermite "${THERMITE_DATA}/control"
  chmod 0750 "${THERMITE_DATA}/control"
  chown thermite:thermite "${THERMITE_DATA}/control/requests"
  chmod 0770 "${THERMITE_DATA}/control/requests"
  chown root:root "${THERMITE_DATA}/control/processed" "${THERMITE_DATA}/control/receipts"
  chmod 0700 "${THERMITE_DATA}/control/processed" "${THERMITE_DATA}/control/receipts"

  # Sealed master key (0400, idempotent — never overwrite an existing key).
  if [[ ! -f "${THERMITE_ETC}/secret.key" ]]; then
    local key_tmp
    key_tmp="$(umask 077 && mktemp "${THERMITE_ETC}/.secret.key.XXXXXX")"
    (umask 077 && openssl rand -hex 32 > "$key_tmp")
    chown thermite:thermite "$key_tmp"
    chmod 0400 "$key_tmp"
    mv -f -- "$key_tmp" "${THERMITE_ETC}/secret.key"
  fi

  # Non-secret host environment overrides.
  if [[ ! -f "${THERMITE_ETC}/thermite.env" ]]; then
    cat > "${THERMITE_ETC}/thermite.env" <<EOF
THERMITE_ENGINE=${DETECTED_ENGINE}
THERMITE_PORT=${PORT}
EOF
    chown root:thermite "${THERMITE_ETC}/thermite.env"
    chmod 0640 "${THERMITE_ETC}/thermite.env"
  fi

  # Install Compose stack, NATS config, host CLI, and runtime app bundle.
  install_asset "deploy/compose.yaml" "${THERMITE_HOME}/compose.yaml" 0644
  install_asset "deploy/nats.conf" "${THERMITE_HOME}/nats.conf" 0644
  install_asset "deploy/thermite" "${THERMITE_HOME}/thermite" 0755
  ln -sfn "${THERMITE_HOME}/thermite" "$THERMITE_BIN_LINK"
  install_app_bundle

  # Generate /opt/thermite/.env with strong PG password and preserved operator overrides.
  write_stack_env_file "$t_uid" "$t_gid"

  # Install systemd units and privilege-separate the local runner via deploy/thermite.
  install_asset "deploy/systemd/thermite.service" "${THERMITE_SYSTEMD_DIR}/thermite.service" 0644
  install_asset "deploy/systemd/thermite-control.path" "${THERMITE_SYSTEMD_DIR}/thermite-control.path" 0644
  install_asset "deploy/systemd/thermite-control.service" "${THERMITE_SYSTEMD_DIR}/thermite-control.service" 0644
  if [[ "$NO_RUNNER" -eq 0 ]]; then
    THERMITE_DATA="$THERMITE_DATA" THERMITE_RUNNER_DATA="$THERMITE_RUNNER_DATA" \
      THERMITE_ETC="$THERMITE_ETC" THERMITE_SYSTEMD_DIR="$THERMITE_SYSTEMD_DIR" \
      THERMITE_BIN_LINK="$THERMITE_BIN_LINK" \
      "$THERMITE_BIN_LINK" upgrade-local-runner --no-start
    probe_local_host_devices
  fi
}

build_local_image_if_needed() {
  local build_dir=""
  if build_dir="$(resolve_local_build_dir)"; then
    local image="${THERMITE_IMAGE_REPO}:${VERSION}"
    printf 'Building local Control image %s from %s/deploy/Dockerfile...\n' "$image" "$build_dir"
    if [[ "$DETECTED_ENGINE" == "docker" ]]; then
      docker build -f "${build_dir}/deploy/Dockerfile" -t "$image" "$build_dir"
    else
      podman build --format docker -f "${build_dir}/deploy/Dockerfile" -t "$image" "$build_dir"
    fi
    LOCAL_IMAGE_BUILT=1
  elif [[ "$THERMITE_BUILD_LOCAL" == "1" ]]; then
    die "THERMITE_BUILD_LOCAL=1 requires THERMITE_SOURCE_DIR (or a local checkout) containing deploy/Dockerfile."
  fi
}

warn_runner_journal() {
  if command -v journalctl >/dev/null 2>&1; then
    printf '\nRecent thermite-runner.service journal:\n' >&2
    journalctl -u thermite-runner.service -n 20 --no-pager >&2 || true
  fi
}

wait_runner_service_active() {
  local tries="${THERMITE_RUNNER_VERIFY_SECS:-5}"
  local interval="${THERMITE_RUNNER_VERIFY_INTERVAL:-1}"
  local i
  for i in $(seq 1 "$tries"); do
    sleep "$interval"
    if systemctl is-active --quiet thermite-runner.service; then
      return 0
    fi
  done
  return 1
}

start_and_verify() {
  local was_active=0
  if systemctl is-active --quiet thermite.service; then
    was_active=1
  fi
  systemctl daemon-reload
  if [[ "$was_active" -eq 0 ]]; then
    # Clear any stale containers from a prior failed boot (preserves volumes)
    # so Compose binds newly installed config file inodes cleanly.
    "$THERMITE_BIN_LINK" down >/dev/null 2>&1 || true
  fi
  printf 'Starting Thermite stack (first run pulls PostgreSQL + NATS images)...\n'
  # thermite.service runs `/usr/local/bin/thermite up`, which bootstraps authenticated
  # NATS NKeys + users.conf BEFORE starting NATS (zero unauthenticated boot window).
  if ! systemctl enable --now thermite.service thermite-control.path; then
    if command -v journalctl >/dev/null 2>&1; then
      printf '\nRecent thermite.service journal:\n' >&2
      journalctl -u thermite.service -n 40 --no-pager >&2 || true
    fi
    die "Failed to start thermite.service."
  fi
  if [[ "$was_active" -eq 1 && "$LOCAL_IMAGE_BUILT" -eq 1 ]]; then
    printf 'Restarting Thermite stack with rebuilt Control image...\n'
    if ! systemctl restart thermite.service; then
      if command -v journalctl >/dev/null 2>&1; then
        printf '\nRecent thermite.service journal:\n' >&2
        journalctl -u thermite.service -n 40 --no-pager >&2 || true
      fi
      die "Failed to restart thermite.service."
    fi
  fi

  local health_url="http://127.0.0.1:${PORT}/v1/health"
  printf 'Waiting for Control health at %s...\n' "$health_url"
  local i
  for i in $(seq 1 60); do
    if curl -fsS --max-time 3 "$health_url" >/dev/null 2>&1; then
      log_ok "Control is healthy at ${health_url}"
      break
    fi
    if [[ "$i" -eq 60 ]]; then
      printf '\nRecent control container logs:\n' >&2
      if ! "$THERMITE_BIN_LINK" logs --tail 40 control >&2; then
        if command -v journalctl >/dev/null 2>&1; then
          printf '\nRecent thermite.service journal:\n' >&2
          journalctl -u thermite.service -n 40 --no-pager >&2 || true
        fi
      fi
      die "Control did not become healthy within 60s. Check 'thermite logs control'."
    fi
    sleep 1
  done

  if [[ "$NO_RUNNER" -eq 0 ]]; then
    # Always enable thermite-runner.service (safe before runner.json exists because of ConditionPathExists,
    # and allows thermite-control.service to restart it under ProtectSystem=strict without calling enable).
    systemctl enable thermite-runner.service >/dev/null 2>&1 || true
    if [[ -f "${THERMITE_RUNNER_DATA}/runner.json" ]]; then
      sync_local_host_runner_metadata
      if systemctl restart thermite-runner.service && wait_runner_service_active; then
        log_ok "local host runner started (thermite-runner.service)"
      else
        log_warn "thermite-runner.service failed to stay active (check 'journalctl -u thermite-runner.service')"
        warn_runner_journal
      fi
    else
      if [[ -e "${THERMITE_RUNNER_DATA}/runner.nk" && ! -L "${THERMITE_RUNNER_DATA}/runner.nk" ]]; then
        rm -f -- "${THERMITE_RUNNER_DATA}/runner.nk"
      fi
      local local_token="${THERMITE_LOCAL_JOIN_TOKEN:-}"
      local mint_err=""
      if [[ -z "$local_token" ]]; then
        local mint_err_file
        mint_err_file="$(umask 077 && mktemp)"
        local_token="$("$THERMITE_BIN_LINK" mint-local-token 2>"$mint_err_file" || true)"
        mint_err="$(cat "$mint_err_file" 2>/dev/null || true)"
        rm -f -- "$mint_err_file"
      fi
      local local_wall="${THERMITE_LOCAL_WALL:-}" wall_auto=0
      if [[ -z "$local_wall" ]]; then
        wall_auto=1
        probe_runner_container_reachability && local_wall="container" || local_wall="host"
      fi
      if [[ "$local_token" =~ ^thm_join_[A-Za-z0-9_-]{8,128}$ ]]; then
        local runner_tmp="${THERMITE_RUNNER_DATA}/tmp"
        [[ ! -L "$THERMITE_RUNNER_DATA" ]] || die "Refusing symlinked path: ${THERMITE_RUNNER_DATA}"
        [[ ! -L "$runner_tmp" ]] || die "Refusing symlinked path: ${runner_tmp}"
        mkdir -p -- "$THERMITE_RUNNER_DATA" "$runner_tmp"
        if [[ "$(id -u)" -eq 0 ]] && id -u thermite-runner >/dev/null 2>&1; then
          chown thermite-runner:thermite-runner "$THERMITE_RUNNER_DATA" "$runner_tmp"
        fi
        chmod 0700 "$THERMITE_RUNNER_DATA" "$runner_tmp"
        local join_out="" enrolled_ok=0
        if join_out="$(run_as_thermite_runner env TMPDIR="$runner_tmp" "$THERMITE_BIN_LINK" join "http://127.0.0.1:${PORT}" --token "$local_token" --config-dir "$THERMITE_RUNNER_DATA" --wall "$local_wall" --skip-service 2>&1)"; then
          enrolled_ok=1
        elif [[ "$wall_auto" -eq 1 && "$local_wall" == "container" ]]; then
          log_warn "container wall preflight failed as thermite-runner; falling back to --wall host"
          local_wall="host"
          [[ ! -f "${THERMITE_RUNNER_DATA}/runner.json" && -e "${THERMITE_RUNNER_DATA}/runner.nk" && ! -L "${THERMITE_RUNNER_DATA}/runner.nk" ]] && rm -f -- "${THERMITE_RUNNER_DATA}/runner.nk"
          join_out="$(run_as_thermite_runner env TMPDIR="$runner_tmp" "$THERMITE_BIN_LINK" join "http://127.0.0.1:${PORT}" --token "$local_token" --config-dir "$THERMITE_RUNNER_DATA" --wall host --skip-service 2>&1)" && enrolled_ok=1
        fi
        cleanup_runner_probe_tmp "$runner_tmp"
        if [[ "$enrolled_ok" -eq 1 ]]; then
          if [[ "$(id -u)" -eq 0 ]] && id -u thermite-runner >/dev/null 2>&1; then
            chown -R thermite-runner:thermite-runner "$THERMITE_RUNNER_DATA" && chmod 0700 "$THERMITE_RUNNER_DATA" "$runner_tmp"
          fi
          sync_local_host_runner_metadata "$local_wall"
          THERMITE_DATA="$THERMITE_DATA" THERMITE_RUNNER_DATA="$THERMITE_RUNNER_DATA" THERMITE_ETC="$THERMITE_ETC" THERMITE_SYSTEMD_DIR="$THERMITE_SYSTEMD_DIR" THERMITE_BIN_LINK="$THERMITE_BIN_LINK" \
            "$THERMITE_BIN_LINK" upgrade-local-runner --sync-unit "$local_wall"
          if systemctl enable --now thermite-runner.service && wait_runner_service_active; then
            log_ok "local host runner enrolled and started (thermite-runner.service; wall=${local_wall}, user=thermite-runner)"
          else
            log_warn "local host runner enrolled, but thermite-runner.service failed to stay active (you can retry from Setup or Compute)"
            warn_runner_journal
          fi
        else
          if [[ ! -f "${THERMITE_RUNNER_DATA}/runner.json" && -e "${THERMITE_RUNNER_DATA}/runner.nk" && ! -L "${THERMITE_RUNNER_DATA}/runner.nk" ]]; then
            rm -f -- "${THERMITE_RUNNER_DATA}/runner.nk"
          fi
          log_warn "local host runner auto-enrollment failed; you can attach this machine from Setup or Compute"
          if [[ -n "$join_out" ]]; then
            printf '%s\n' "${join_out//"$local_token"/[redacted]}" >&2
          fi
        fi
      else
        log_warn "could not mint local runner join token; you can attach this machine from Setup or Compute"
        if [[ -n "$mint_err" ]]; then
          printf '%s\n' "$mint_err" >&2
        fi
      fi
    fi
  fi
}

print_finish() {
  cat <<EOF

Thermite ${VERSION} is running.

  Open locally:
    http://127.0.0.1:${PORT}

  Access over SSH tunnel:
    ssh -N -L ${PORT}:127.0.0.1:${PORT} <you>@<host>

  Expose over Tailscale (HTTPS + WSS /nats proxy):
    sudo tailscale serve --bg ${PORT}

  Useful commands:
    thermite status
    thermite logs control
    thermite backup
    thermite update <version>
EOF
}

main() {
  parse_args "$@"
  run_preflight

  if [[ "$DRY_RUN" -eq 1 ]]; then
    print_dry_run_plan
    print_install_summary
    exit 0
  fi

  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    if [[ "$PREFLIGHT_FAILURES" -gt 0 ]]; then
      printf '\nPreflight failed with %d issue(s).\n' "$PREFLIGHT_FAILURES" >&2
      exit 1
    fi
    printf '\nPreflight passed.\n'
    exit 0
  fi

  if [[ "$(id -u)" -ne 0 ]]; then
    die "setup.sh must be run as root (use: sudo bash setup.sh)."
  fi

  if [[ "$PREFLIGHT_FAILURES" -gt 0 ]]; then
    die "Preflight failed with ${PREFLIGHT_FAILURES} issue(s); no changes were made."
  fi

  confirm_install_plan
  ensure_engine
  ensure_node
  setup_layout_and_secrets
  build_local_image_if_needed
  start_and_verify
  print_finish
}

if [[ -z "${BASH_SOURCE[0]:-}" || "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
