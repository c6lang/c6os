#!/usr/bin/env python3
"""§3720 真板 vs 宿主 逐字节比对（WPA2 四步握手 M2 的 MIC）。

用法： tools/wpa_m2_check.py /tmp/cap-m3.txt
输入： 真板串口日志里 §3720 打出的 6 组转储
         [w2]I<off>: ...   Msg1 整条 EAPOL
         [w2]M<off>: ...   Msg2 整帧（802.11 头 + LLC + EAPOL）
         [w2]P<off>: ...   PMK 32B
         [w2]K<off>: ...   PTK 48B（KCK|KEK|TK）
         [w2]N<off>: ...   ANonce 32B
         [w2]S<off>: ...   SNonce 32B
         [w2]m1  ...       KeyInfo / replay / ANonce 前 8 字节
         [w2]m2  ...       Msg2 长度 / IE 长度 / rc
输出：  宿主独立复算（hashlib.pbkdf2_hmac / hmac）与真板值的逐项对比。
"""
import hashlib
import hmac
import re
import sys

PASS = "weforpay"
SSID = "weforpay.com"


def parse(path):
    dumps = {}
    m1 = m2 = None
    for line in open(path, "rb").read().decode("utf-8", "replace").splitlines():
        m = re.search(r"\[w2\]([IMPKNS])([0-9a-f]{2}):((?: [0-9a-f]{2})+)", line)
        if m:
            tag, off = m.group(1), int(m.group(2), 16)
            blob = dumps.setdefault(tag, bytearray())
            if len(blob) < off:
                blob.extend(b"\0" * (off - len(blob)))
            blob[off:off + len(m.group(3).split())] = bytes(
                int(x, 16) for x in m.group(3).split())
            continue
        if "[w2]m1 ki=" in line:
            m1 = line
        elif "[w2]m2 len=" in line:
            m2 = line
    return dumps, m1, m2


def prf(key, label, data, n):
    out, c = b"", 0
    while len(out) < n:
        out += hmac.new(key, label + b"\0" + data + bytes([c]), hashlib.sha1).digest()
        c += 1
    return out[:n]


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/cap-m3.txt"
    d, m1, m2 = parse(path)
    print("=== 真板自带行 ===")
    print(m1 or "(无 [w2]m1)")
    print(m2 or "(无 [w2]m2)")
    for t in "IMPKNS":
        b = d.get(t)
        print("dump %s: %s" % (t, b.hex() if b else "(缺)"))

    ok = True
    board_pmk = bytes(d.get("P", b""))
    pmk = hashlib.pbkdf2_hmac("sha1", PASS.encode(), SSID.encode(), 4096, 32)
    print("\n=== PMK ===")
    print("host :", pmk.hex())
    print("board:", board_pmk.hex() if board_pmk else "(缺)")
    if board_pmk:
        same = board_pmk == pmk
        ok &= same
        print("match:", same)

    eap = bytes(d.get("I", b""))
    frm = bytes(d.get("M", b""))
    an = bytes(d.get("N", b""))
    sn = bytes(d.get("S", b""))
    board_ptk = bytes(d.get("K", b""))
    if not (an and sn):
        print("\n(缺 ANonce/SNonce，无法复算 PTK)")
        return 0 if ok else 1

    ap = bytes.fromhex("dcd87c5a7a46")
    sta = bytes.fromhex("cc8da2ec99c4")
    if len(eap) >= 16:
        ap = eap[0:0] or ap
    data = min(ap, sta) + max(ap, sta) + min(an, sn) + max(an, sn)
    ptk = prf(pmk, b"Pairwise key expansion", data, 48)
    print("\n=== PTK (host) ===")
    print("PTK :", ptk.hex())
    print("board:", board_ptk.hex() if board_ptk else "(缺)")
    if board_ptk:
        same = board_ptk == ptk
        ok &= same
        print("match:", same)

    # ---- MIC：用真板 Msg2 整帧里 EAPOL 那一段重算 ----
    # 帧 = 802.11 头(24) + LLC(8) + EAPOL(4+95+ie)
    eo = 32
    if len(frm) >= 40 and frm[24] == 0xAA and frm[25] == 0xAA:
        eo = 32
    body = bytearray(frm[eo:])
    if len(body) >= 99:
        elen = 4 + int.from_bytes(body[2:4], "big")
        body = body[:elen]
        board_mic = bytes(body[81:97])
        body[81:97] = b"\0" * 16
        mic = hmac.new(ptk[0:16], bytes(body), hashlib.sha1).digest()[:16]
        print("\n=== Msg2 EAPOL ===")
        print("len      :", len(body))
        print("keyinfo  : 0x%04x (期望 0x010a)" % int.from_bytes(body[5:7], "big"))
        print("replay   :", body[9:17].hex(), " keylen:", int.from_bytes(body[7:9], "big"))
        print("snonce   :", body[17:49].hex())
        print("nonce==S :", body[17:49] == sn)
        print("kdlen    :", int.from_bytes(body[97:99], "big"), " ie:", body[99:].hex())
        print("board MIC:", board_mic.hex())
        print("host  MIC:", mic.hex())
        same = board_mic == mic
        ok &= same
        print("match    :", same)
        # 与 Msg1 的对应关系
        if len(eap) >= 99:
            print("\n=== Msg1 ===")
            print("keyinfo  : 0x%04x (期望 0x008a)" % int.from_bytes(eap[5:7], "big"))
            print("replay   :", eap[9:17].hex())
            print("anonce   :", eap[17:49].hex())
            print("anonce==N:", eap[17:49] == an)
            print("kdl      :", int.from_bytes(eap[97:99], "big"))
    print("\nRESULT:", "ALL MATCH" if ok else "MISMATCH")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
