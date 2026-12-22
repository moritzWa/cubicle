# Egress: agents appear with your own IP

Sites see your normal home IP, not a datacenter IP. That avoids blocks and
reputation checks aimed at datacenter IPs. It does not guarantee you won't be
challenged: sites also look at behavior and browser fingerprints.

## Local computers

Local Cua QEMU VMs (`cua-qemu`) use user-mode NAT on your Mac. Their traffic leaves through
the Mac's connection, so sites already see your home IP. Nothing to configure.

Computers on the direct `qemu` backend have no NAT route at all (the guest cannot reach your
Mac or LAN). Their only way out is a SOCKS gateway on your Mac, so sites see your home IP
the same way, and there is no `direct` mode: `cubicle egress` does not apply to them. Chromium,
`curl`, `wget` and `apt` use the gateway; programs that ignore proxy settings, and anything that is
not TCP (ping, raw UDP, QUIC), cannot get out. Details: [backend-qemu](backend-qemu.md#guest-network).

Verified on Dec 15, 2026 from a fresh local Cubicle VM:
`curl https://api.ipify.org`, `curl https://ipv4.icanhazip.com` and headless
Chromium all returned 71.183.65.44, the same as the Mac's public IP (the
guest's default route is QEMU's NAT gateway, 10.0.2.2).

## Cloud (E2B) computers

An E2B sandbox's own IP belongs to a datacenter. By default, Cubicle sends the
cloud computer's browser traffic out through your Mac:

```text
Chromium (cloud) --socks5--> 127.0.0.1:1080 (cloud)
   == ssh reverse forward, over a WebSocket the Mac opens ==>
SOCKS server on the Mac (loopback only) --> the site
```

- **The Mac dials out.** E2B only exposes HTTPS ports, so the Mac opens a
  WebSocket to the sandbox (`wss://2222-<sandbox>.e2b.app/<token>`) and runs
  ssh over it. Nothing listens on your Mac's network, and no third-party proxy
  or relay is involved. The sandbox runs a loopback-only sshd that accepts one
  key and allows only one reverse forward. The Mac pins the sandbox's host key.
- **Why ssh:** OpenSSH handles encryption, authentication, multiplexing and
  keepalives, and it is already on every Mac and in the E2B image. Tailscale
  or WireGuard would need an install and an account on both ends.
- **DNS resolves on the Mac.** Chromium starts with
  `--proxy-server=socks5://127.0.0.1:1080`, which resolves hostnames at the
  proxy, plus `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"` so
  nothing is looked up in the sandbox. WebRTC is limited to proxied traffic
  (`WebRtcIPHandlingPolicy: disable_non_proxied_udp`), so it cannot reveal the
  cloud IP.
- **It fails closed.** Chromium has no direct fallback. If the tunnel is down,
  pages fail to load, and the browser tools refuse with `egress via your Mac
  unavailable` instead of browsing from the cloud IP. A Chromium started
  without the proxy is restarted before use. The tunnel process redials by
  itself (backoff up to 15 s), and the next browser call restarts it if it
  has exited.
- **Your home network stays private.** The SOCKS server on the Mac only dials
  public internet addresses. A page in the cloud computer cannot reach your
  Mac's local services, your router or other devices on your LAN, Tailscale
  addresses, or link-local addresses. It supports CONNECT only, so no UDP
  (QUIC falls back to TCP).
- **Scope:** the browser goes through the Mac. Other programs in the sandbox,
  such as `curl` in `computer_shell`, still use the cloud IP unless you point
  them at `socks5h://127.0.0.1:1080`.

What it costs you:

- Browsing bandwidth goes through your home connection: down to the Mac, then
  up to the sandbox.
- **The Mac must be awake and online** for a cloud computer to browse. While
  it sleeps, the browser is blocked. It does not fall back to the cloud IP.

Opt out per computer (the browser then uses the cloud IP):

```sh
cubicle egress <computer> direct     # or: mac, default
cubicle create <name> --owner <agent> --backend e2b --egress direct
```

The change takes effect on the next browser call; Chromium restarts with the
new setting and keeps its profile.

## Check it

`cubicle doctor` prints your Mac's public IP and the IP each running
computer's browser appears from. `cubicle doctor <computer>` checks one
computer. Doctor never boots a stopped computer.

```text
- Mac public IP   71.183.65.44
✓ egress research 71.183.65.44 via your Mac (same as this Mac); cloud IP 136.67.3.206 is not used by the browser
```

`bun test/e2e-egress.ts` runs the full check on a real E2B sandbox and kills
it afterwards (a few cents). On Dec 15, 2026 all 13 checks passed:

- browser IP 71.183.65.44, the same as the Mac (ipify and icanhazip), vs the
  sandbox's own 136.67.3.206;
- with the sandbox's DNS broken (`nameserver 127.0.0.9`), pages still loaded
  through the tunnel;
- `http://192.168.1.1` through the tunnel was refused;
- dropping the ssh link: no page loaded during the drop, and the tunnel was
  back in 2.4 s and 5.3 s in two runs;
- tunnel stopped: pages failed, the browser tools refused with `egress via
  your Mac unavailable`, doctor reported it, and the next browser call brought
  the tunnel back.

Files: `src/egress.ts` (tunnel and fail-closed logic), `src/socks.ts` (Mac
SOCKS server), `bin/ws-pipe.ts` (ssh ProxyCommand),
`vmagent/cubicle-egress-bridge.py` (WebSocket-to-sshd bridge in the sandbox).
Keys and tunnel logs: `~/.cubicle/egress/<computer-id>/`.
