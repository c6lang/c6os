> **已归档（2026-12-07）**：本文件描述的是`weforpay.com` 这个已消失 AP 的换 AP 回退流程，无单独替代文档；现行入口见仓库根 [README.md](../../README.md) 的文档表。

# 换 AP 回退方案（如果 `weforpay.com` 再不出现）

> **触发条件**：用户确认目标 AP `weforpay.com` 已不在空中（断电/移位/停用），
> 或用户提供了现场另一台 AP 的口令。
> **本文目标**：把"换 AP"从一次需要重新设计的排查，降级为一次有清单的常规操作。

## 1. 现场可用的候选 AP（`§4482` 实测，`probe response` 盘点）

| rssi | ch | SSID | 备注 |
|---|---|---|---|
| **-54** | **6** | **CMCC-dGXx** | 最强、最稳，**首选候选** |
| **-54** | **1** | **CMCC-XsUc** | 次强，与上面同档 |
| -66 | 10 | MiFi-8910 | 便携热点，可能是用户自己的设备 |
| -66 | 6 / 7 | CMCC-dGXx（多 BSSID） | 同一台设备的其他频段/虚拟 AP |
| -67 | 9 / 8 / 10 | CMCC-ftCS | |
| -72 | 7 | ChinaNet-hVF5 | |
| -73 | 2 | CMCC-XsUc | |
| -74 | 3 | TCLTCL | |
| -75 | 6 | 307 / MiFi-8910 | |
| -75 | 11 | 星空时间_plu | |

**注意**：这些 AP **都能正常回应我们的 probe**（`§4481` 修复后实测 65 条响应），
说明我们的发射通路对它们是有效的。这是"换 AP 可行"的先决证据。

## 2. 换 AP 时必须改的东西（只有两处）

1. **凭据**：`port/s3/wpa_supp.c` 里的 SSID/口令常量
   （以及预计算的 PMK——若口令变了，**PMK 必须重算**，不能沿用）。
2. **无需改信道逻辑**：`§4483` 之后已改成"命中哪个信道就锁哪个"，
   所以换到 ch6 / ch1 的 AP **不需要额外改代码**。

> ⚠️ 唯一容易踩的坑：`§4480` 的 probe 闸门历史实现里出现过对 SSID 前缀
> `00 0C "we"` 的硬编码。`§4481` 已改成**只按 `fc=0x0040` 放行**，
> 换 SSID **不会**再触发"probe 被静默丢弃"。若换 AP 后出现零响应，
> **第一件事就是查这个闸门是否又被写回了 SSID 前缀判断**。

## 3. 执行步骤（一次构建 + 一次烧板）

```bash
cd /home/winger/rtos-c6/.git/dsh-worktrees/wifi-37300339-wt
# 1) 改 SSID/口令/PMK（见 §2）
# 2) 构建
rm -rf build/wifi/c99 build/wifi/tls build/wifi/obj
timeout 1500 bash /tmp/build-wt.sh > /tmp/b-swap.log 2>&1; echo build_rc=$?
grep -c "error:" /tmp/b-swap.log; md5sum build/wifi/c6os.bin
# 3) 烧
timeout 500 bash /tmp/run-c6c-wt.sh > /tmp/r-swap.log 2>&1; echo run_rc=$?
# 4) 抓第一轮，验证连通链
timeout 280 python3 tools/cap.py -t 200 --reset -o /tmp/capSwap1.txt
grep -aoE "\[(pr|chf|t7|ack|d6|w2|v4)\][^\n]{0,100}" /tmp/capSwap1.txt | head -40
grep -ac TRAP /tmp/capSwap1.txt
```

**成功判据（逐项）**：

```
[pr] HIT ch=6                     ← 命中新 AP 的信道
[chf] h=6 c=6                     ← 没有被打回 ch6 之外（§4483 守门）
[t7] ch=6                         ← 帧确实在命中信道上发射
[ack] … st!=0 & s=0               ← 收到 ACK
[d6] auth=1                       ← AUTH 被接受
recv assoc                        ← assoc response 到达
[w2]m1 → m2 → m3 → m4             ← WPA2 四步握手走完
connect status 1                  ← 库报告已连接
```

## 4. 连上之后的最后一段（已备好，无需再改）

烧 **`/tmp/c6os-https4.bin`**（`md5 e2f58a1742f431f6222efdd29f16a3d2`，763216 B）：

```
connect status 1 → DHCP → GOT_IP 192.168.68.120
  → HTTPS → status=200 → <title>腾讯网</title>
```

> 注意：`GOT_IP 192.168.68.120` 是**目标 AP 网段**的固定值；
> 换成 `CMCC-*` 等别的 AP 时**网段会不同**，此时验收应改为
> "打印 `GOT_IP ` + 任一合法点分 IP"，而非硬性要求 `.68.120`。
> `status=200` 与 `<title>腾讯网</title>` 则与 AP 无关（只要该 AP 能出公网）。

## 5. 如果换 AP 后仍然零响应

按顺序查（**不要**直接怀疑 AP）：

1. **probe 闸门是否被写回 SSID 前缀判断**（`§4481` 的回归）——
   看 `[p0k] tx=` 与实际发射条数是否对得上；
2. **`[chf] h=` 是否等于命中信道**（`§4483` 的回归）；
3. **`[plow] f=` 是否已被 432 B/条泄漏耗尽**（`docs/archive/EB-LEAK-FIX.md`）；
   长跑后每轮 boot 重置堆是唯一可靠手段。
