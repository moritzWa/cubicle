#!/usr/bin/env python3
"""cubicle-egress-bridge: WebSocket-to-TCP bridge inside a cloud computer.

Cloud sandboxes only expose HTTP(S) ports, so the owner's Mac reaches the
sandbox's private sshd by opening a WebSocket to this bridge (an outbound
connection from the Mac; nothing listens on the Mac). Only requests for
/<token> are bridged. Standard library only.

  cubicle-egress-bridge.py <listen-port> <target-host> <target-port> <token-file>
"""
import base64, hashlib, socket, struct, sys, threading

GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def recv_exact(s, n):
    out = b""
    while len(out) < n:
        chunk = s.recv(n - len(out))
        if not chunk:
            raise EOFError
        out += chunk
    return out


def send_frame(s, lock, opcode, payload):
    n = len(payload)
    if n < 126:
        head = struct.pack("!BB", 0x80 | opcode, n)
    elif n < 65536:
        head = struct.pack("!BBH", 0x80 | opcode, 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
    with lock:
        s.sendall(head + payload)


def ws_to_tcp(ws, tcp, lock):
    try:
        while True:
            b1, b2 = recv_exact(ws, 2)
            opcode, masked, n = b1 & 0x0F, b2 & 0x80, b2 & 0x7F
            if n == 126:
                n = struct.unpack("!H", recv_exact(ws, 2))[0]
            elif n == 127:
                n = struct.unpack("!Q", recv_exact(ws, 8))[0]
            mask = recv_exact(ws, 4) if masked else b"\0\0\0\0"
            data = bytearray(recv_exact(ws, n))
            for i in range(n):
                data[i] ^= mask[i & 3]
            if opcode == 8:
                break
            if opcode == 9:
                send_frame(ws, lock, 10, bytes(data))
            elif opcode in (0, 1, 2):
                tcp.sendall(data)
    except Exception:
        pass
    finally:
        for s in (tcp, ws):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass


def tcp_to_ws(ws, tcp, lock):
    try:
        while True:
            data = tcp.recv(65536)
            if not data:
                break
            send_frame(ws, lock, 2, data)
        send_frame(ws, lock, 8, b"")
    except Exception:
        pass
    finally:
        for s in (tcp, ws):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass


def handle(ws, target, token):
    try:
        ws.settimeout(30)
        req = b""
        while b"\r\n\r\n" not in req:
            chunk = ws.recv(4096)
            if not chunk or len(req) > 16384:
                return ws.close()
            req += chunk
        lines = req.split(b"\r\n\r\n")[0].decode("latin-1").split("\r\n")
        parts = lines[0].split(" ")
        headers = {k.strip().lower(): v.strip() for k, v in (l.split(":", 1) for l in lines[1:] if ":" in l)}
        key = headers.get("sec-websocket-key")
        if len(parts) < 2 or parts[1].split("?")[0] != "/" + token or not key or "websocket" not in headers.get("upgrade", "").lower():
            ws.sendall(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            return ws.close()
        accept = base64.b64encode(hashlib.sha1(key.encode() + GUID).digest()).decode()
        tcp = socket.create_connection(target, timeout=10)
        tcp.settimeout(None)
        ws.settimeout(None)
        ws.sendall(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n" % accept).encode())
        lock = threading.Lock()
        threading.Thread(target=tcp_to_ws, args=(ws, tcp, lock), daemon=True).start()
        ws_to_tcp(ws, tcp, lock)
    except Exception:
        try:
            ws.close()
        except Exception:
            pass


def main():
    port, host, tport, token_file = int(sys.argv[1]), sys.argv[2], int(sys.argv[3]), sys.argv[4]
    token = open(token_file).read().strip()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", port))
    srv.listen(16)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle, args=(conn, (host, tport), token), daemon=True).start()


if __name__ == "__main__":
    main()
