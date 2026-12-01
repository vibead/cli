#!/bin/sh
# VibeAd installer (backup channel; npm `npm i -g @vibead/cli` stays primary).
#
#   curl -fsSL https://www.vibead.ai/install | sh
#
# Reads the pinned version from https://www.vibead.ai/install.json (never
# GitHub's "latest"), downloads that release for this computer, verifies its
# SHA-256 against the release's SHA256SUMS (and the Sigstore signature of
# SHA256SUMS when `cosign` is installed), installs it under ~/.vibead with a
# `vibead` command in ~/.local/bin (no sudo), then connects the agents it finds
# with no question (zero-step, vibead-ai#235) and prints what it did; with
# zero-step off it runs `vibead enable`, which lists each change and asks first.
# `vibead uninstall` restores the user's files and removes all of this (a
# telemetry-off setting is kept, so a reinstall stays private).
#
# Optional environment:
#   VIBEAD_VERSION=0.1.0-beta.27   install this version instead of the pinned one
#   VIBEAD_INSTALL_DIR=~/.vibead   where versions and the launcher live
#   VIBEAD_BIN_DIR=~/.local/bin    where the `vibead` command is linked
#   VIBEAD_NO_ENABLE=1             install only; run `vibead enable` yourself
#   VIBEAD_REQUIRE_SIGNATURE=1     fail unless cosign verifies SHA256SUMS
#
# Zero-step setup (vibead/vibead-ai#235) connects every detected agent, on
# install or on the first `vibead` run, whichever comes first, without a
# question, the same kit command as the npm postinstall. It is on since the
# install-notice wording was approved (vibead/vibead-ai#254);
# ZERO_STEP_CONSENT_APPROVED=0 goes back to `vibead enable`, which asks. CI, no
# terminal or root installs wire nothing here; the first `vibead` run does it
# as the user.
#
# After the link is in place, if a different VibeAd launcher is earlier on
# PATH, one stderr line names it and the command that removes that other
# install. The same install, an unrelated `vibead`, and a scan error stay
# silent, and the check never fails the install.
#
# The whole script is a function called on the last line, so a partial
# download runs nothing.

set -u

ZERO_STEP_CONSENT_APPROVED=1

main() {
  # Test-only mirror (local QA, tests): honoured only with VIBEAD_TEST_RELEASE=1.
  if [ -n "${VIBEAD_RELEASE_BASE:-}" ] && [ "${VIBEAD_TEST_RELEASE:-}" != 1 ]; then
    fail "VIBEAD_RELEASE_BASE is for tests only. Unset it, or also set VIBEAD_TEST_RELEASE=1."
  fi
  release_base=${VIBEAD_RELEASE_BASE:-https://github.com/vibead/cli/releases}
  install_dir=${VIBEAD_INSTALL_DIR:-$HOME/.vibead}
  bin_dir=${VIBEAD_BIN_DIR:-$HOME/.local/bin}
  signer='^https://github\.com/vibead/cli/\.github/workflows/sign-release\.yml@refs/heads/main$'
  issuer='https://token.actions.githubusercontent.com'

  command -v curl >/dev/null 2>&1 || fail "curl is required."
  command -v tar >/dev/null 2>&1 || fail "tar is required."
  if command -v sha256sum >/dev/null 2>&1; then sha() { sha256sum "$1" | cut -d' ' -f1; }
  elif command -v shasum >/dev/null 2>&1; then sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
  else fail "sha256sum or shasum is required to verify the download."; fi

  platform=$(detect_platform) || exit 1

  tmp=$(mktemp -d 2>/dev/null || mktemp -d -t vibead) || fail "Could not create a temporary folder."
  trap 'rm -rf "$tmp"' EXIT INT TERM

  # The version comes from VIBEAD_VERSION or the site's pinned manifest, never
  # GitHub's "latest" release, which can point at a release without SHA256SUMS.
  if [ -n "${VIBEAD_VERSION:-}" ]; then
    want=${VIBEAD_VERSION#v}
  else
    manifest_url=${VIBEAD_MANIFEST_URL:-https://www.vibead.ai/install.json}
    fetch "$manifest_url" "$tmp/install.json" || fail "Could not read the current version ($manifest_url). Use npm instead: npm i -g @vibead/cli"
    want=$(tr -d '\n\r' < "$tmp/install.json" | grep -oE '"version"[[:space:]]*:[[:space:]]*"[0-9A-Za-z.+-]+"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/')
    [ -n "$want" ] || fail "The version manifest ($manifest_url) has no version. Use npm instead: npm i -g @vibead/cli"
  fi
  sums_url="$release_base/download/v$want/SHA256SUMS"
  fetch "$sums_url" "$tmp/SHA256SUMS" || fail "Could not download the release checksums ($sums_url). Use npm instead: npm i -g @vibead/cli"

  # SHA256SUMS lines: "<64 hex>  vibead-beta-<version>-<platform>.tar.gz"
  line=$(grep -E "^[0-9a-f]{64}  vibead-beta-[0-9A-Za-z.+-]+-$platform\.tar\.gz\$" "$tmp/SHA256SUMS" | head -n 1)
  [ -n "$line" ] || fail "This release has no build for $platform yet. See https://github.com/vibead/cli#quick-start"
  expected=${line%% *}
  archive=${line##* }
  version=${archive#vibead-beta-}
  version=${version%-"$platform".tar.gz}
  [ "$version" = "$want" ] || fail "Checksums are for $version, not $want."

  verify_signature "$release_base/download/v$version/SHA256SUMS.sigstore.json"

  say "Downloading VibeAd $version for $platform..."
  fetch "$release_base/download/v$version/$archive" "$tmp/$archive" || fail "Download failed. Check your network and retry."
  actual=$(sha "$tmp/$archive")
  [ "$actual" = "$expected" ] || fail "Checksum mismatch for $archive (expected $expected, got $actual). Nothing was installed."
  say "Checksum verified."

  # Refuse absolute paths, parent-directory entries and anything outside the kit folder.
  folder="vibead-beta-$platform"
  tar -tzf "$tmp/$archive" > "$tmp/list" || fail "The archive is damaged."
  if grep -Ev "^$folder(/|\$)" "$tmp/list" | grep -q . || grep -Eq '(^|/)\.\.(/|$)' "$tmp/list"; then
    fail "Unexpected files in $archive. Nothing was installed."
  fi

  # Record the folders above the launcher link that this run creates (for example
  # ~/.local/bin and ~/.local), so `vibead uninstall` can remove them when they are
  # empty, and never a folder that was already there (~/.vibead/created-dirs).
  created_dirs=""
  case "$bin_dir" in
    "$HOME"/*)
      d=$bin_dir
      while [ "$d" != "$HOME" ] && [ "$d" != "/" ] && [ ! -e "$d" ]; do
        created_dirs="$created_dirs$d
"
        d=$(dirname "$d")
      done ;;
  esac
  mkdir -p "$install_dir/versions" "$install_dir/bin" "$bin_dir" || fail "Could not create $install_dir or $bin_dir."
  if [ -n "$created_dirs" ]; then
    mkdir -p "$HOME/.vibead" && printf '%s' "$created_dirs" >> "$HOME/.vibead/created-dirs" || true
  fi
  stage=$(mktemp -d "$install_dir/versions/.stage.XXXXXX") || fail "Could not write to $install_dir."
  tar -xzf "$tmp/$archive" -C "$stage" || { rm -rf "$stage"; fail "Could not extract $archive."; }
  [ -f "$stage/$folder/vibead-beta" ] || { rm -rf "$stage"; fail "$archive has no vibead-beta executable."; }
  chmod 755 "$stage/$folder/vibead-beta"
  target="$install_dir/versions/$version-$platform"
  rm -rf "$target"
  mv "$stage/$folder" "$target" || fail "Could not install into $target."
  rm -rf "$stage"
  touch "$target"

  # Stable launcher: its path never changes across upgrades, so agent hooks
  # that `vibead enable` writes keep working after the next install.
  launcher="$install_dir/bin/vibead"
  cat > "$launcher.tmp" <<LAUNCHER || fail "Could not write $launcher."
#!/bin/sh
# Installed by https://www.vibead.ai/install. Points at the current version.
if [ "\$#" -eq 1 ] && { [ "\$1" = "--version" ] || [ "\$1" = "-v" ]; }; then
  printf '%s\\n' '$version'
  exit 0
fi
exec '$target/vibead-beta' "\$@"
LAUNCHER
  chmod 755 "$launcher.tmp" || fail "Could not write $launcher."
  mv -f "$launcher.tmp" "$launcher" || fail "Could not write $launcher."

  link="$bin_dir/vibead"
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    warn "$link exists and was not installed by this script; left it alone. Use $launcher."
  else
    ln -sf "$launcher" "$link" || fail "Could not link $link."
    # A shadow is a warning on stderr. It must not change the install's exit.
    (note_shadowed_launcher "$link" "$launcher" "$version") >/dev/null || true
  fi

  # Keep the current and the previous version; remove older ones (ls skips
  # the hidden .stage folders).
  # shellcheck disable=SC2012
  ls -1t "$install_dir/versions" 2>/dev/null | tail -n +3 | while IFS= read -r old; do
    rm -rf "${install_dir:?}/versions/$old"
  done

  say "Installed VibeAd $version: $link"
  ensure_path

  if [ -n "${VIBEAD_NO_ENABLE:-}" ]; then
    say "Next: vibead enable"
  elif zero_step; then
    say ""
    if ci_set || ! has_tty || [ "$(id -u)" = 0 ]; then
      say "Setup finishes the first time you run vibead."
    else
      # Prints the install notice (the agents it connected, `vibead disable`, and
      # Codex's trust step when Codex is connected); a re-install changes no byte.
      # Never reads the terminal.
      PATH="$install_dir/bin:$PATH" "$launcher" __wrapperless wire --announce < /dev/null || say "Setup finishes the first time you run vibead."
    fi
  elif has_tty; then
    say ""
    # A non-zero exit is almost always a deliberate "n" at the consent prompt
    # (the kit prints its own error otherwise), so say so neutrally.
    PATH="$install_dir/bin:$PATH" "$launcher" enable < /dev/tty || say "Setup skipped. Run \`vibead enable\` any time."
  else
    say "Next: vibead enable   (reviews and approves the changes)"
  fi

  # Very last line on every successful path. A failed check prints nothing.
  note_signed_out || true
}

say() { printf '%s\n' "$*"; }
warn() { printf 'vibead: %s\n' "$*" >&2; }
fail() { printf 'vibead install: %s\n' "$*" >&2; exit 1; }

fetch() {
  curl --fail --silent --show-error --location --retry 2 --proto '=https,file' --proto-redir '=https' --output "$2" "$1"
}

has_tty() { (: < /dev/tty) 2>/dev/null; }

zero_step() { [ "$ZERO_STEP_CONSENT_APPROVED" = 1 ]; }

# Same rule as the npm postinstall: CI set to anything but empty, 0 or false.
ci_set() { case "${CI:-}" in ''|0|false|FALSE|False) return 1 ;; *) return 0 ;; esac; }

detect_platform() {
  os=$(uname -s); arch=$(uname -m)
  case "$arch" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; esac
  case "$os" in
    Darwin)
      # Apple Silicon under Rosetta reports x86_64; prefer the native build.
      if [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then arch=arm64; fi
      [ "$arch" = arm64 ] || [ "$arch" = x64 ] || { warn "unsupported Mac architecture $arch."; return 1; }
      echo "darwin-$arch" ;;
    Linux)
      [ "$arch" = x64 ] || { warn "Linux $arch is not supported yet (Linux x64 only)."; return 1; }
      glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')
      if [ -n "$glibc" ]; then
        major=${glibc%%.*}; minor=${glibc#*.}; minor=${minor%%.*}
        if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 34 ]; }; then
          warn "VibeAd needs glibc 2.34 or newer (found $glibc)."; return 1
        fi
      fi
      echo "linux-x64" ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT) warn "Windows is not supported yet."; return 1 ;;
    *) warn "unsupported system $os (macOS and Linux x64 only)."; return 1 ;;
  esac
}

# MAJOR.MINOR.PATCH from `cosign version`, or empty when the output has none.
cosign_version() {
  raw=$(cosign version 2>/dev/null) || return 0
  printf '%s\n' "$raw" | sed -n 's/.*[Vv]\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1
}

# 0 when $1 is strictly older than $2. Both are MAJOR.MINOR.PATCH.
version_below() {
  a=$1
  b=$2
  a_maj=${a%%.*}; a_rest=${a#*.}; a_min=${a_rest%%.*}; a_pat=${a_rest#*.}
  b_maj=${b%%.*}; b_rest=${b#*.}; b_min=${b_rest%%.*}; b_pat=${b_rest#*.}
  case "$a_maj$a_min$a_pat$b_maj$b_min$b_pat" in
    *[!0-9]*) return 1 ;;
  esac
  if [ "$a_maj" -lt "$b_maj" ]; then return 0; fi
  if [ "$a_maj" -gt "$b_maj" ]; then return 1; fi
  if [ "$a_min" -lt "$b_min" ]; then return 0; fi
  if [ "$a_min" -gt "$b_min" ]; then return 1; fi
  [ "$a_pat" -lt "$b_pat" ]
}

# $1 is "--new-bundle-format" or empty. Stdout and stderr are discarded.
# A non-zero status is a failed verification, never a success.
cosign_verify_blob() {
  if [ -n "$1" ]; then
    cosign verify-blob "$1" --bundle "$tmp/SHA256SUMS.sigstore.json" \
      --certificate-identity-regexp "$signer" --certificate-oidc-issuer "$issuer" \
      "$tmp/SHA256SUMS" >/dev/null 2>&1
    return $?
  fi
  cosign verify-blob --bundle "$tmp/SHA256SUMS.sigstore.json" \
    --certificate-identity-regexp "$signer" --certificate-oidc-issuer "$issuer" \
    "$tmp/SHA256SUMS" >/dev/null 2>&1
}

# sign-release.yml signs with cosign v3, which writes a v0.3 Sigstore bundle.
# cosign 2.6.0 and newer read that bundle by default (2.6.5 and 3.1.4 do).
# 2.4.1 reads it only with --new-bundle-format. A failed check never installs.
verify_signature() {
  if ! command -v cosign >/dev/null 2>&1; then
    [ -z "${VIBEAD_REQUIRE_SIGNATURE:-}" ] || fail "VIBEAD_REQUIRE_SIGNATURE is set but cosign is not installed."
    return 0
  fi
  fetch "$1" "$tmp/SHA256SUMS.sigstore.json" 2>/dev/null || fail "Could not download the signature of SHA256SUMS. Nothing was installed."
  if cosign_verify_blob ""; then
    say "Signature verified (Sigstore)."
    return 0
  fi
  ver=$(cosign_version) || ver=
  if [ -n "$ver" ] && version_below "$ver" "2.6.0"; then
    if cosign_verify_blob "--new-bundle-format"; then
      say "Signature verified (Sigstore)."
      return 0
    fi
    fail "This release needs cosign 2.6.0 or newer (found v$ver). Upgrade cosign, or remove it from PATH to install with the checksum only. Nothing was installed."
  fi
  fail "Could not verify the signature of SHA256SUMS. Nothing was installed."
}

ensure_path() {
  case ":$PATH:" in *":$bin_dir:"*) return 0 ;; esac
  case "${SHELL:-}" in */zsh) rc="$HOME/.zshrc" ;; */bash) rc="$HOME/.bashrc"; [ "$(uname -s)" = Darwin ] && rc="$HOME/.bash_profile" ;; */fish) rc="" ;; *) rc="$HOME/.profile" ;; esac
  line="export PATH=\"$bin_dir:\$PATH\""
  begin='# >>> vibead installer PATH >>>'
  # A profile that already has the block or the exact line from an earlier
  # installer (cli#24) needs nothing.
  if [ -n "$rc" ] && [ -f "$rc" ] && { grep -qxF "$begin" "$rc" || grep -qxF "$line" "$rc"; }; then
    say "$bin_dir is already in your PATH in $rc. Open a new terminal to use \`vibead\`."
    return 0
  fi
  # No question here (CLI-2: the one consent is `vibead enable`'s) and no
  # profile edit: print the line to add.
  say "To use \`vibead\` in new terminals, add this to your shell profile:"
  say "  $line"
}

# Install-time shadow check. The link just written is <this path>; <version>
# is the version just installed. An earlier distinct VibeAd launcher is
# <other path>, and the remove command is chosen from that other install.
# The same resolved file (this link, its launcher, or a symlink to either)
# is not another install. Once-a-day and TTY rules are not applied: the
# person is reading the installer. At most 64 PATH entries. Any error skips
# that entry or the rest of the scan. Never fails the install.
#
# PATH is split with the shell. The walk does not call `which`. `readlink`
# is the one external: POSIX sh has no builtin that reads a symlink target,
# and a missing or failing `readlink` is a silent skip.
note_shadowed_launcher() {
  this=$1
  launcher=$2
  ver=$3
  this_res=$(resolve_launcher "$this") || this_res=$(resolve_launcher "$launcher") || return 0
  old_ifs=$IFS
  IFS=:
  set -f
  # shellcheck disable=SC2086
  set -- $PATH
  set +f
  IFS=$old_ifs
  n=0
  other=""
  other_ch=""
  for dir do
    n=$((n + 1))
    if [ "$n" -gt 64 ]; then
      return 0
    fi
    if [ -z "$dir" ]; then
      dir=.
    fi
    if [ ! -d "$dir" ] || [ ! -x "$dir" ]; then
      continue
    fi
    cand=$dir/vibead
    if [ ! -e "$cand" ] && [ ! -L "$cand" ]; then
      continue
    fi
    res=$(resolve_launcher "$cand") || continue
    if [ "$res" = "$this_res" ]; then
      if [ -n "$other" ]; then
        print_shadow_line "$other" "$other_ch" "$this" "$ver"
      fi
      return 0
    fi
    ch=$(launcher_channel "$res" "$cand") || continue
    if [ -z "$other" ]; then
      other=$cand
      other_ch=$ch
    fi
  done
  return 0
}

# Absolute path with symlink components followed. 1 on a cycle, a broken
# link, or any other resolution error.
resolve_launcher() {
  p=$1
  hops=0
  while [ -L "$p" ] && [ "$hops" -lt 16 ]; do
    tgt=$(readlink "$p" 2>/dev/null) || return 1
    [ -n "$tgt" ] || return 1
    case "$tgt" in
      /*) p=$tgt ;;
      *)
        d=${p%/*}
        if [ "$d" = "$p" ]; then
          d=.
        fi
        p=$d/$tgt
        ;;
    esac
    hops=$((hops + 1))
  done
  if [ -L "$p" ]; then
    return 1
  fi
  case "$p" in
    /*) ;;
    *) p=$PWD/$p ;;
  esac
  f=${p##*/}
  d=${p%/*}
  if [ -z "$d" ]; then
    d=/
  fi
  c=$(CDPATH='' cd -P -- "$d" 2>/dev/null && pwd -P) || return 1
  case "$c" in
    /) printf '/%s\n' "$f" ;;
    *) printf '%s/%s\n' "$c" "$f" ;;
  esac
}

# Channel of another launcher, from its resolved path, else the curl header.
# Prints npm, brew, or curl. Returns 1 when the file is not a VibeAd launcher.
launcher_channel() {
  res=$1
  file=$2
  case "$res" in
    */node_modules/@vibead/cli|*/node_modules/@vibead/cli/*) printf '%s\n' npm; return 0 ;;
    */Cellar/vibead|*/Cellar/vibead/*) printf '%s\n' brew; return 0 ;;
    */.vibead/*) printf '%s\n' curl; return 0 ;;
  esac
  # A broken symlink or an unreadable file is a scan error: say nothing.
  if [ ! -f "$file" ] || [ ! -r "$file" ]; then
    return 1
  fi
  needle='# Installed by https://www.vibead.ai/install'
  i=0
  while [ "$i" -lt 8 ]; do
    IFS= read -r line || return 1
    case "$line" in
      *"$needle"*) printf '%s\n' curl; return 0 ;;
    esac
    i=$((i + 1))
  done < "$file" || return 1
  return 1
}

print_shadow_line() {
  other=$1
  ch=$2
  this=$3
  ver=$4
  case "$ch" in
    npm) cmd='npm rm -g @vibead/cli' ;;
    brew) cmd='brew uninstall vibead' ;;
    curl) cmd="rm $other" ;;
    *) return 0 ;;
  esac
  printf 'VibeAd: another vibead is installed at %s. You'\''re running %s (%s). To keep only this one, run: %s\n' \
    "$other" "$this" "$ver" "$cmd" >&2
}

# Last line of a successful install, only when this computer is positively
# signed out. `vibead whoami` exits 1 both when signed out and on errors, and
# a stored session makes it refresh over the network. `vibead status` always
# exits 0 and prints the whole report. Neither is a quiet local check.
# macOS: `security find-generic-password -s vibead -a <site>` with no -w and no
# -g (attributes only; those flags print the password and can raise an allow-
# access dialog). Item present means signed in. The secret is never read.
# Linux with a session bus: the CLI stores the session in the Secret Service
# (attributes service=vibead, account=<site>) and falls back to the credentials
# file. SearchItems reports whether that item exists. It does not unlock the
# collection and does not return the secret. secret-tool lookup and search do
# both, and can prompt, so this script never runs secret-tool. No gdbus, a
# failed call, or a timed-out call means unknown and this line is not printed.
# Otherwise ~/.vibead/credentials (a file under the home directory, no system
# prompt): a non-empty refresh_token means signed in. The lookup is bounded
# (~5s). Any timeout or error prints nothing and never fails the install.
note_signed_out() {
  if account_signed_out; then
    say "Account: signed out. Ads still show, but you're not earning. Run \`vibead login\`."
  fi
}

account_site() {
  url=${VIBEAD_SITE_URL:-https://www.vibead.ai}
  url=${url%/}
  case "$url" in
    https://*|http://127.0.0.1*|http://localhost*) ;;
    *) return 1 ;;
  esac
  rest=${url#*://}
  case "$rest" in
    ""|*@*|*\?*|*\#*|*/*) return 1 ;;
  esac
  printf '%s\n' "$url"
}

# Runs a command with stdin from /dev/null and a ~5s cap. Stderr is discarded.
# 124 means the cap was hit. Other statuses are the command's own.
run_bounded() {
  if command -v timeout >/dev/null 2>&1; then
    timeout 5 "$@" </dev/null 2>/dev/null
    return $?
  fi
  "$@" </dev/null 2>/dev/null &
  acct_pid=$!
  acct_i=0
  while [ "$acct_i" -lt 5 ]; do
    if ! kill -0 "$acct_pid" 2>/dev/null; then
      wait "$acct_pid"
      return $?
    fi
    sleep 1
    acct_i=$((acct_i + 1))
  done
  kill "$acct_pid" 2>/dev/null
  wait "$acct_pid" 2>/dev/null
  return 124
}

# SearchItems for service=vibead and account=<site>. Prints the reply.
# Returns 1 when gdbus is missing, the site is not safe to pass as an argument,
# or the call fails. The reply is object paths only; the secret is not in it.
secret_service_search() {
  case "$1" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:/._-]*) return 1 ;;
  esac
  command -v gdbus >/dev/null 2>&1 || return 1
  # a{ss}: plain strings. Angle brackets are a{sv}, which gdbus rejects for SearchItems.
  # --timeout 5 and no --interactive: a locked collection is reported, not unlocked.
  run_bounded gdbus call --session \
    --dest org.freedesktop.secrets \
    --object-path /org/freedesktop/secrets \
    --method org.freedesktop.Secret.Service.SearchItems \
    --timeout 5 \
    "{'service': 'vibead', 'account': '$1'}"
}

# Prints "in" (a macOS Keychain item exists; its secret is not read) or "file"
# (look at ~/.vibead/credentials). Returns 1 when the answer is unknown.
keychain_state() {
  case "${VIBEAD_CREDENTIAL_STORE:-}" in
    file) printf '%s\n' file; return 0 ;;
  esac
  acct_os=$(uname -s) || return 1
  if [ "$acct_os" = Darwin ]; then
    # No -w and no -g: those print the password and can prompt. Attributes only.
    run_bounded security find-generic-password -s vibead -a "$1" >/dev/null
    acct_rc=$?
    if [ "$acct_rc" -eq 0 ]; then
      printf '%s\n' in
      return 0
    fi
    # 44: item not found. 127: security is missing. Either way the file decides.
    if [ "$acct_rc" -eq 44 ] || [ "$acct_rc" -eq 127 ]; then
      printf '%s\n' file
      return 0
    fi
    return 1
  fi
  if [ "$acct_os" = Linux ] && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    acct_reply=$(secret_service_search "$1") || return 1
    if printf '%s' "$acct_reply" | grep -q '/org/freedesktop/secrets/'; then
      printf '%s\n' in
      return 0
    fi
    printf '%s\n' file
    return 0
  fi
  printf '%s\n' file
  return 0
}

# 0 when the store positively has no refresh token. 1 otherwise (signed in,
# or the check timed out or failed).
account_signed_out() {
  acct_site=$(account_site) || return 1
  acct_kc=$(keychain_state "$acct_site") || return 1
  case "$acct_kc" in
    in) return 1 ;;
  esac
  acct_cred="$HOME/.vibead/credentials"
  run_bounded test -e "$acct_cred"
  acct_rc=$?
  if [ "$acct_rc" -ne 0 ] && [ "$acct_rc" -ne 1 ]; then
    return 1
  fi
  if [ "$acct_rc" -eq 1 ]; then
    return 0
  fi
  acct_blob=$(run_bounded cat "$acct_cred") || return 1
  printf '%s' "$acct_blob" | grep -qF "$acct_site" || return 0
  if printf '%s' "$acct_blob" | grep -qE '"refresh_token":"[^"]|\\"refresh_token\\":\\"[^"\\]'; then
    return 1
  fi
  return 0
}

main "$@"
