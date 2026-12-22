#!/usr/bin/env bash
# Runs as root inside the throwaway build VM (see src/backend/qemu-image.ts). Turns the
# official Ubuntu 24.04 arm64 cloud image into a Cubicle computer image:
#   Xtigervnc on :1 (X server + VNC in one, loopback only), openbox, the tools
#   vmagent/cubicle-browser and vmagent/accessibility.py need, and a pinned Chromium
#   from the xtradeb PPA. No Cua software. Writes facts for the manifest to /tmp/manifest.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
mkdir -p /tmp/manifest

XTRADEB_FPR=5301FA4FD93244FBC6F6149982BB6851C64F6880

apt-get update -qq
for p in snapd lxd-agent-loader modemmanager apport; do
  if dpkg -s "$p" >/dev/null 2>&1; then apt-get purge -y --auto-remove "$p"; fi
done
systemctl disable apt-daily.timer apt-daily-upgrade.timer motd-news.timer unattended-upgrades.service 2>/dev/null || true
systemctl mask apt-daily.service apt-daily-upgrade.service motd-news.service unattended-upgrades.service 2>/dev/null || true

# Chromium: Ubuntu's own chromium package is a snap shim, so use the xtradeb PPA (as the Cua image did).
install -d -m 0755 /etc/apt/keyrings
tmpg=$(mktemp -d)
curl -fsSL "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x${XTRADEB_FPR}" -o "$tmpg/k.asc"
GNUPGHOME="$tmpg" gpg --batch --import "$tmpg/k.asc"
GNUPGHOME="$tmpg" gpg --batch --list-keys --with-colons | grep -q "fpr:::::::::${XTRADEB_FPR}:" \
  || { echo "xtradeb key fingerprint mismatch" >&2; exit 1; }
GNUPGHOME="$tmpg" gpg --batch --export "$XTRADEB_FPR" > /etc/apt/keyrings/xtradeb.gpg
rm -rf "$tmpg"
echo "deb [signed-by=/etc/apt/keyrings/xtradeb.gpg] https://ppa.launchpadcontent.net/xtradeb/apps/ubuntu noble main" > /etc/apt/sources.list.d/xtradeb-apps.list
# Packages from the PPA must only be chromium: pin everything else to Ubuntu.
cat > /etc/apt/preferences.d/xtradeb <<'EOF'
Package: *
Pin: release o=LP-PPA-xtradeb-apps
Pin-Priority: 1

Package: chromium chromium-common
Pin: release o=LP-PPA-xtradeb-apps
Pin-Priority: 600
EOF
apt-get update -qq

apt-get install -y --no-install-recommends \
  ca-certificates curl gnupg \
  tigervnc-standalone-server tigervnc-common openbox \
  x11-utils x11-xserver-utils xdotool wmctrl xclip xterm maim \
  python3-pyatspi at-spi2-core libatk-adaptor dbus-user-session dbus-x11 \
  fonts-dejavu-core fonts-liberation xdg-utils psmisc \
  chromium chromium-common
apt-mark hold chromium chromium-common >/dev/null
# Preserve session-only cookies on ordinary close/restore. Keep this separate from other policies.
mkdir -p /etc/chromium/policies/managed
printf '%s\n' '{"RestoreOnStartup":1}' > /etc/chromium/policies/managed/cubicle-session.json
# Ubuntu 24.04 blocks unprivileged user namespaces, which Chromium's sandbox needs; keep the sandbox on and lift the restriction.
echo 'kernel.apparmor_restrict_unprivileged_userns = 0' > /etc/sysctl.d/60-cubicle-userns.conf

# the desktop user
id cua >/dev/null 2>&1 || useradd -m -s /bin/bash cua
passwd -l cua >/dev/null
echo 'cua ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-cubicle
chmod 0440 /etc/sudoers.d/90-cubicle
loginctl enable-linger cua

# the desktop: one X server that is also the VNC server, listening on 127.0.0.1 only
cat > /usr/local/bin/cubicle-session <<'EOF'
#!/bin/bash
export DISPLAY=:1
for _ in $(seq 1 100); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
xset s off -dpms s noblank
xsetroot -solid '#35495e'
vncconfig -nowin &
(/usr/libexec/at-spi-bus-launcher --launch-immediately >/dev/null 2>&1 &)
exec openbox
EOF
chmod 0755 /usr/local/bin/cubicle-session
cat > /etc/systemd/user/cubicle-desktop.service <<'EOF'
[Unit]
Description=Cubicle desktop (Xtigervnc on :1, VNC on 127.0.0.1:5901)
[Service]
ExecStart=/usr/bin/Xtigervnc :1 -geometry 1280x800 -depth 24 -rfbport 5901 -localhost=1 -SecurityTypes None -AlwaysShared -ac -nolisten tcp -desktop cubicle
Restart=always
RestartSec=1
[Install]
WantedBy=default.target
EOF
cat > /etc/systemd/user/cubicle-wm.service <<'EOF'
[Unit]
Description=Cubicle window manager and clipboard bridge
Requires=cubicle-desktop.service
After=cubicle-desktop.service
[Service]
Environment=DISPLAY=:1
ExecStart=/usr/local/bin/cubicle-session
Restart=always
RestartSec=1
[Install]
WantedBy=default.target
EOF
systemctl --global enable cubicle-desktop.service cubicle-wm.service

# facts for the manifest
. /etc/os-release
echo "$PRETTY_NAME" > /tmp/manifest/os.txt
uname -r > /tmp/manifest/kernel.txt
dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\n' | sort > /tmp/manifest/packages.tsv
chromium --version > /tmp/manifest/chromium.txt
for p in chromium chromium-common; do
  v=$(dpkg-query -W -f='${Version}' $p)
  echo "$p $v $(apt-cache show $p=$v | awk '/^SHA256:/{print $2; exit}') $(apt-cache show $p=$v | awk '/^Filename:/{print $2; exit}')"
done > /tmp/manifest/chromium-debs.txt
Xtigervnc -version 2>&1 | head -3 > /tmp/manifest/xtigervnc.txt || true
python3 - <<'EOF'
import glob, json, re
lic, bad = {}, []
pat = re.compile(r'(Functional Source License|Fair Source|FSL-1|Business Source|BUSL|SSPL|Server Side Public|Elastic License|Commons Clause|PolyForm|cua-spacesd)', re.I)
for f in sorted(glob.glob('/usr/share/doc/*/copyright')):
    pkg = f.split('/')[4]
    try: txt = open(f, errors='replace').read()
    except Exception: continue
    found = sorted({m.strip() for m in re.findall(r'^License:\s*(\S[^\n]*)', txt, re.M)})
    if not found:
        for k, v in (('GNU General Public', 'GPL'), ('GNU Lesser', 'LGPL'), ('Apache License', 'Apache-2.0'), ('MIT', 'MIT'), ('BSD', 'BSD'), ('Mozilla Public', 'MPL')):
            if k in txt: found.append(v)
    lic[pkg] = found[:12]
    if pat.search(txt): bad.append(pkg)
json.dump({'licenses': lic, 'fsl_pattern_matches': bad}, open('/tmp/manifest/licenses.json', 'w'), indent=1)
EOF
{ dpkg-query -W -f='${Package}\n' | grep -E '^(cua|cua-.*|.*spacesd.*|lume|lume-.*)$' || true; find / -xdev -not -path '/tmp/*' -not -path '/proc/*' \( -iname '*spacesd*' -o -name 'cua-*' -o -name '.cua' \) 2>/dev/null || true; } > /tmp/manifest/cua-scan.txt

# slim down
apt-get clean
rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /tmp/*.deb
journalctl --rotate >/dev/null 2>&1 || true
journalctl --vacuum-time=1s >/dev/null 2>&1 || true
echo PROVISIONED
