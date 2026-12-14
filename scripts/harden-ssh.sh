#!/usr/bin/env bash
# SSH hardening for AlmaLinux 10.1 (Hetzner CX-series)
# Assumptions:
#   - Root login via SSH key is kept (Hetzner firewall restricts source IPs)
#   - Password authentication is disabled entirely
#   - Run as root

set -euo pipefail

umask 077
DROPIN="/etc/ssh/sshd_config.d/00-portal.conf"

# ── Sanity checks ─────────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  echo "ERROR: Run as root." >&2
  exit 1
fi

if ! ssh-keygen -l -f /root/.ssh/authorized_keys >/dev/null 2>&1; then
  echo "ERROR: /root/.ssh/authorized_keys is missing or empty."
  echo "       Add your public key before running this script or you will be locked out."
  exit 1
fi

# OpenSSH normally takes the first setting it sees. Use an early drop-in
# and check the effective policy before reloading the daemon.
sshd -t
backup=$(mktemp -d /etc/ssh/portal-backup.XXXXXXXX)
if [[ -f "$DROPIN" ]]; then
  cp -a "$DROPIN" "$backup/previous"
fi

rollback() {
  if [[ -f "$backup/previous" ]]; then
    mv -f "$backup/previous" "$DROPIN"
  else
    rm -f "$DROPIN"
  fi
  rm -f "$backup/new"
  rmdir "$backup"
  echo "Restored previous SSH configuration." >&2
}
trap rollback EXIT

cat > "$backup/new" << 'EOF'
# ── Authentication ────────────────────────────────────────────────────────────
PermitRootLogin             prohibit-password   # key-only root; no password
PubkeyAuthentication        yes
AuthenticationMethods       publickey
AuthorizedKeysFile          .ssh/authorized_keys
PasswordAuthentication      no
PermitEmptyPasswords        no
KbdInteractiveAuthentication no
UsePAM                      yes                 # keep PAM for account/session modules

# ── Unused auth methods ───────────────────────────────────────────────────────
GSSAPIAuthentication        no
HostbasedAuthentication     no
IgnoreRhosts                yes

# ── Session hardening ─────────────────────────────────────────────────────────
LoginGraceTime              20                  # seconds to authenticate
MaxAuthTries                3
MaxSessions                 5
MaxStartups                 5:30:10             # throttle unauthenticated connections

# ── Connection ────────────────────────────────────────────────────────────────
ClientAliveInterval         300                 # send keepalive every 5 min
ClientAliveCountMax         2                   # disconnect after 2 missed keepalives
TCPKeepAlive                no                  # rely on ClientAlive, not TCP-level keepalive

# ── Crypto (OpenSSH 9.x defaults on AlmaLinux 10 are already good; explicit for auditability) ──
KexAlgorithms               sntrup761x25519-sha512@openssh.com,curve25519-sha256,curve25519-sha256@libssh.org,diffie-hellman-group18-sha512,diffie-hellman-group16-sha512
Ciphers                     chacha20-poly1305@openssh.com,aes256-gcm@openssh.com,aes128-gcm@openssh.com
MACs                        hmac-sha2-512-etm@openssh.com,hmac-sha2-256-etm@openssh.com
HostKeyAlgorithms           ssh-ed25519,sk-ssh-ed25519@openssh.com,rsa-sha2-512,rsa-sha2-256

# ── Misc ──────────────────────────────────────────────────────────────────────
X11Forwarding               no
DisableForwarding           yes
AllowAgentForwarding        no
AllowTcpForwarding          no
PermitTunnel                no
PrintLastLog                yes
Banner                      none
EOF

mv -f "$backup/new" "$DROPIN"
restorecon "$DROPIN"
sshd -t
for user in root nodeapp; do
  effective=$(sshd -T -C "user=$user,host=localhost,addr=127.0.0.1")
  for required in 'authenticationmethods publickey' 'pubkeyauthentication yes' \
      'passwordauthentication no' 'kbdinteractiveauthentication no' 'disableforwarding yes'; do
    if ! grep -Fxq "$required" <<< "$effective"; then
      echo "Conflicting SSH policy for $user. Expected $required." >&2
      exit 1
    fi
  done
  if [[ "$user" == root ]]; then
    grep -Eq '^permitrootlogin (without-password|prohibit-password)$' <<< "$effective"
    grep -Fxq 'authorizedkeysfile .ssh/authorized_keys' <<< "$effective"
  fi
done

systemctl reload sshd
trap - EXIT
rm -f "$backup/previous"
rmdir "$backup"

echo ""
echo "Done. SSH is hardened:"
echo "  ✓ Root login: key-only (prohibit-password)"
echo "  ✓ Password auth: disabled"
echo "  ✓ Grace time: 20s, MaxAuthTries: 3"
echo "  ✓ Weak KEX/ciphers/MACs: removed"
echo ""
echo "Keep this session open and test login in a NEW terminal before closing."
