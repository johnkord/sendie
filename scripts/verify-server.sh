#!/bin/sh
#
# Container hardening checks for the actual server runtime.
#
# The local V2 gate passes this to /bin/sh inside its own server container.
#
# The script is shell-only (no bash) so it works in the slim aspnet image
# without us having to install anything. Exits 0 on success.

set -eu

red()    { printf '\033[0;31m%s\033[0m\n' "$*"; }
green()  { printf '\033[0;32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[0;33m%s\033[0m\n' "$*"; }

fail_count=0
ok()    { green "  OK: $*"; }
fail()  { red "  FAIL: $*"; fail_count=$((fail_count+1)); }
warn()  { yellow "  WARN: $*"; }

echo '----- Server container identity -----'
uid="$(id -u)"
gid="$(id -g)"
expected_uid="${APP_UID:-1654}"
if [ "$uid" = "$expected_uid" ]; then
    ok "running as built-in app uid $expected_uid (non-root)"
else
    fail "running as uid $uid; expected built-in APP_UID $expected_uid"
fi
if [ "$gid" = "$expected_uid" ]; then
    ok "primary gid is $expected_uid"
else
    warn "gid is $gid; expected $expected_uid but fsGroup may have remapped"
fi

echo '----- Filesystem permissions on Data Protection keys -----'
keys_dir='/app/data/keys'
if [ -d "$keys_dir" ]; then
    perms="$(stat -c '%a' "$keys_dir" 2>/dev/null || echo unknown)"
    owner="$(stat -c '%U:%G' "$keys_dir" 2>/dev/null || echo unknown)"
    case "$owner" in
        app:app|1654:1654|*:app|*:1654)
            case "$perms" in
                700|750|770) ok "$keys_dir is private and app-accessible ($owner, mode $perms)" ;;
                *) fail "$keys_dir mode is $perms; expected no world access (700, 750, or 770)" ;;
            esac
            ;;
        *)
            fail "$keys_dir is not app-accessible (owner=$owner, mode=$perms)"
            ;;
    esac

    for key_file in "$keys_dir"/*; do
        [ -e "$key_file" ] || continue
        perms="$(stat -c '%a' "$key_file" 2>/dev/null || echo unknown)"
        case "$perms" in
            600|640|660) ok "$(basename "$key_file") is not world-accessible (mode $perms)" ;;
            *) fail "$key_file mode is $perms; expected 600, 640, or 660" ;;
        esac
    done
else
    fail "$keys_dir does not exist; Data Protection cannot persist keys"
fi

# allowlist.json: same logic
if [ -f /app/data/allowlist.json ]; then
    owner="$(stat -c '%U:%G' /app/data/allowlist.json 2>/dev/null || echo unknown)"
    perms="$(stat -c '%a' /app/data/allowlist.json 2>/dev/null || echo unknown)"
    case "$owner" in
        app:app|1654:1654|*:app|*:1654)
            case "$perms" in
                600|640|660) ok "/app/data/allowlist.json is private and app-accessible ($owner, mode $perms)" ;;
                *) fail "/app/data/allowlist.json mode is $perms; expected 600, 640, or 660" ;;
            esac
            ;;
        *)
            fail "/app/data/allowlist.json not app-accessible (owner=$owner)"
            ;;
    esac
fi

echo '----- Process capabilities -----'
if [ -r /proc/1/status ]; then
    capbnd="$(awk '/^CapBnd:/ {print $2}' /proc/1/status)"
    # 0000000000000000 means all capabilities have been dropped.
    if [ "$capbnd" = "0000000000000000" ]; then
        ok "all capabilities dropped (CapBnd=$capbnd)"
    else
        fail "CapBnd=$capbnd; expected all capabilities dropped"
    fi
fi

echo '----- Listening ports -----'
# /proc/net/tcp stores IPv4 octets in host byte order: 0100007F is 127.0.0.1.
if awk '$4 == "0A" && $2 ~ /:1F90$/ { if ($2 == "0100007F:1F90") local_only++; else other++ }
        END { exit !(local_only == 1 && !other) }' /proc/net/tcp /proc/net/tcp6; then
    ok "the only listener on 8080 is 127.0.0.1"
else
    fail "missing, wildcard, or otherwise unexpected HTTP origin"
fi

echo
if [ $fail_count -gt 0 ]; then
    red "Server container verification FAILED: $fail_count failure(s)"
    exit 1
fi
green "Server container verification PASSED"
