#!/usr/bin/env bash
# One-time, test-only POS publisher installation. Must be run by root from the VPS.
set -Eeuo pipefail
umask 077

readonly STAGE=/opt/customli-v5-ci/incoming/pos-test-release
readonly HELPER_SOURCE="$STAGE/customli-v5-publish-pos-test.py"
readonly HELPER_DEST=/usr/local/sbin/customli-v5-publish-pos-test
readonly SUDOERS_FILE=/etc/sudoers.d/customli-v5-pos-test-publisher
readonly RUNNER=customli-v5-deploy
readonly APP_USER=customli-v5-pos-test
readonly HELPER_SHA256=744f1986a06f646972dd64543f008e161f95a34ec54b66f247f24bd2fdcad231
readonly SUDOERS_LINE='customli-v5-deploy ALL=(root) NOPASSWD: /usr/local/sbin/customli-v5-publish-pos-test ""'

fail() { printf 'Setup stopped safely: %s\n' "$1" >&2; exit 1; }
[[ $EUID -eq 0 ]] || fail 'Run this script with sudo from the VPS terminal.'
command -v visudo >/dev/null || fail 'visudo is required to validate the restricted sudo rule.'
command -v sha256sum >/dev/null || fail 'sha256sum is required.'
[[ -d "$STAGE" && ! -L "$STAGE" ]] || fail 'Expected POS test release staging directory is missing or unsafe.'
[[ -f "$HELPER_SOURCE" && ! -L "$HELPER_SOURCE" ]] || fail 'Publisher helper is missing or unsafe.'
[[ $(stat -c '%U' "$HELPER_SOURCE") == "$RUNNER" ]] || fail 'Publisher helper is not owned by the deployment account.'
actual_sha=$(sha256sum "$HELPER_SOURCE" | cut -d' ' -f1)
[[ "$actual_sha" == "$HELPER_SHA256" ]] || fail 'Publisher helper checksum does not match the reviewed release.'

# Snapshot and authenticate the exact bytes that will be installed. O_NOFOLLOW
# prevents a runner-owned path swap to a symlink while root copies the helper.
helper_snapshot=$(mktemp /usr/local/sbin/.customli-v5-pos-test-helper.XXXXXX)
chmod 0600 "$helper_snapshot"
python3 - "$HELPER_SOURCE" "$helper_snapshot" <<'PY'
import os, sys
source = os.open(sys.argv[1], os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
destination = os.open(sys.argv[2], os.O_WRONLY | os.O_TRUNC)
try:
    while True:
        chunk = os.read(source, 1024 * 1024)
        if not chunk:
            break
        view = memoryview(chunk)
        while view:
            view = view[os.write(destination, view):]
finally:
    os.close(source)
    os.close(destination)
PY
snapshot_sha=$(sha256sum "$helper_snapshot" | cut -d' ' -f1)
[[ "$snapshot_sha" == "$HELPER_SHA256" ]] || { rm -f "$helper_snapshot"; fail 'Publisher changed while being copied; no helper was installed.'; }
chown root:root "$helper_snapshot"
trap 'rm -f "$helper_snapshot"' EXIT

runner_uid=$(id -u "$RUNNER") || fail 'Deployment account does not exist.'
[[ "$runner_uid" == 1003 ]] || fail 'Deployment account identity differs from the verified VPS runner.'
if getent passwd "$APP_USER" >/dev/null; then
  app_shell=$(getent passwd "$APP_USER" | cut -d: -f7)
  [[ "$app_shell" == /usr/sbin/nologin || "$app_shell" == /bin/false ]] || fail 'Existing POS test service account has an interactive shell.'
  [[ $(id -gn "$APP_USER") == "$APP_USER" ]] || fail 'Existing POS test service account has an unexpected primary group.'
else
  useradd --system --no-create-home --home-dir /var/lib/customli-v5-test --shell /usr/sbin/nologin --user-group "$APP_USER"
fi

if [[ -e "$HELPER_DEST" ]]; then
  [[ -f "$HELPER_DEST" && ! -L "$HELPER_DEST" ]] || fail 'An unexpected object already exists at the publisher path.'
  installed_sha=$(sha256sum "$HELPER_DEST" | cut -d' ' -f1)
  [[ "$installed_sha" == "$HELPER_SHA256" ]] || fail 'A different publisher is already installed; no files were replaced.'
else
  install -o root -g root -m 0755 "$helper_snapshot" "$HELPER_DEST"
fi

if [[ -e "$SUDOERS_FILE" ]]; then
  [[ -f "$SUDOERS_FILE" && ! -L "$SUDOERS_FILE" ]] || fail 'An unexpected object exists at the sudoers path.'
  [[ $(cat "$SUDOERS_FILE") == "$SUDOERS_LINE" ]] || fail 'The existing publisher sudo rule differs; no rule was changed.'
else
  temp_sudoers=$(mktemp /etc/sudoers.d/.customli-v5-pos-test.XXXXXX)
  printf '%s\n' "$SUDOERS_LINE" > "$temp_sudoers"
  chown root:root "$temp_sudoers"
  chmod 0440 "$temp_sudoers"
  visudo -cf "$temp_sudoers" >/dev/null
  install -o root -g root -m 0440 "$temp_sudoers" "$SUDOERS_FILE"
  rm -f "$temp_sudoers"
fi
visudo -cf "$SUDOERS_FILE" >/dev/null
sudo -l -U "$RUNNER" | grep -Fq '/usr/local/sbin/customli-v5-publish-pos-test ""' || fail 'Restricted publisher sudo rule did not verify.'

printf 'Installed the test-only POS publisher with the exact helper checksum.\n'
printf 'No application service or database was changed by setup.\n'
printf 'The failed POS test deployment workflow can now be rerun through GitHub Actions.\n'
