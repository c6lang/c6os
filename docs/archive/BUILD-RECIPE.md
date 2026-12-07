> **已归档（2026-12-07）**：本文件描述的是冻结的 `/tmp/build-wt.sh` + `/tmp/run-c6c-wt.sh` 副本（其中的路径已失效），现行文档是 [Makefile](../../Makefile)。

# c6LOS 构建与烧写规程（BUILD RECIPE）

> **为什么要有这份文档**：实际可用的构建脚本一直是 `/tmp/build-wt.sh` 与
> `/tmp/run-c6c-wt.sh`。`/tmp` 会被清理，而这两个脚本里的宏组合（尤其是
> `FRONTIER` 与 `EXTRA` 的**分层**）是经过数十轮排查才收敛出来的——
> 丢失即等于丢失整个工程的构建知识。本文逐字固化它们，并说明哪些部分是
> **不能动**的地基。

## 1. 环境

| 项 | 值 |
|---|---|
| 工作区 | `/home/winger/rtos-c6/.git/dsh-worktrees/wifi-37300339-wt`（分支 `dsh/wifi-planA`） |
| c6 工具链源码 | `/home/winger/c6` |
| `LD_LIBRARY_PATH` | `/home/winger/c6/tcc`（c6c 编译器的运行库） |
| c6c | `~/.local/bin/c6c`（0.6.7，只用 `--emit-ctu` 后端） |
| Xtensa 工具链 | `/home/winger/.c6os/toolchain/xtensa-esp-elf/bin/xtensa-esp32s3-elf-{nm,objdump,addr2line,gcc}` |
| IDF 根 | `/media/winger/inst_26/esp/esp-idf` |
| Wi-Fi 闭源库 | `$(IDF_ROOT)/components/esp_wifi/lib/esp32s3` |
| 板子 | ESP32-S3，`/dev/ttyACM0`（**全机只有这一块**） |

**`/home/winger/c6` 若被切换分支，构建必挂**（编译器本身在演进）。已知可用：`main` @ `a1b3641`。

## 2. 构建（逐字固化 `/tmp/build-wt.sh`）

```bash
#!/bin/bash
export LD_LIBRARY_PATH=/home/winger/c6/tcc:$LD_LIBRARY_PATH
set -e
cd /home/winger/rtos-c6/.git/dsh-worktrees/wifi-37300339-wt
export LD_LIBRARY_PATH=/home/winger/c6/tcc:$LD_LIBRARY_PATH

BASE_CDEFS="-DS3_TICK_DEFER -DS3_AUTH_REPEAT -DS3_CLEAR_AP -DS3_GETCH -DS3_SET_TXPOWER \
-DS3_SCAN_CHAN39 -DS3_RC_SEED -DS3_RC_SEED_NEW -DS3_RC_DRIVE -DS3_RC_HANDOFF -DS3_SWEEP_PRINT \
-DS3_SKIP_FLASH_INIT -DS3_STA_CHANNEL6 -DS3_TICK_IN_ISR -DS3_TICK_TIMEOUT_SCAN -DS3_HOME_EARLY \
-DS3_PM_ATTACH -DS3_PMOFF_FORCE -DS3_SCAN_CB_FIX -DS3_SCAN_CB_SWEEP -DS3_PM_WAKE2 \
-DS3_TIMER_DISPATCH -DS3_SCAN_BITMAP -DS3_YIELD_IN_GUARD -DS3_PHYQUEUE_FIX -DS3_REAL_ASSOC_GATE"

FRONTIER="$BASE_CDEFS -DS3_QFALLBACK -DS3_RECV_CWRAP -DS3_IC16_FILL -DS3_SETCH_DIRECT \
-DS3_SCAN_FLAG_FIX -DS3_NO_DIRECT_PPATTACH -DS3_PHY_CAL_MODE=2 -DS3_PREFILL_MENUCONFIG \
-DS3_IC_MODE_BITS -DS3_MSG_PROCESS -DS3_SKIP_SETCFG"

EXTRA="-DS3_TICK_WAKE -DS3_PP_TRACE -DS3_CFG_INTO_MSG -DS3_EB_LIMIT_SWEEP -DS3_DIRECT_AUTH \
-DS3_EB_REBUILD -DS3_DMA_EN_CLR -DS3_MACEV_ALLEN -DS3_SET_COUNTRY -DS3_WIFI_RST_EN \
-DS3_SYNC_PP_POST -DS3_BLOCK_AFTER_SCAN -DS3_ADVANCE_NOYIELD -DS3_SPILL_SHELL \
-DS3_TRACE_SETCHAN -DS3_TRACE_SENDMGMT -DS3_NO_SWITCH_GUARDS -DS3_MACEV_SAMPLE -DS3_BODY_SPILL \
-DS3_KEEP_PPTASK -DS3_DRAIN_ACQ -DS3_PROFILE_ALWAYS -DS3_PROFILE_REAPPLY -DS3_NO_SCAN_APNUM \
-DS3_SEED_BEFORE_CONNECT -DS3_PHY_WIFI_SET -DS3_MAC_TXRX_INIT -DS3_MAC_CLK_FIX \
-DS3_TX_FORCE_STATE0 -DS3_TX_KICK-DS3_QEN_ONE -DS3_SEED_BSS -DS3_REGI2C_SNAP -DS3_PAT_SCAN \
-DS3_DW0_SCAN -DS3_QUIET_PHY -DS3_QUIET_SCANLOG -DS3_QUIET_PHY -DS3_MAC_IN_PHY -DS3_SNAP_PHY \
-DS3_MAC_IDF -DS3_LOCK_CH6_HERE -DS3_LATE_WALK -DS3_QCOUNT -DS3_MACEV_SAMPLE2 -DS3_TXQ_SAMPLE \
-DS3_AUTHDUMP -DS3_RX_RING -DS3_QUIET_SCANLOG -DS3_SCAN_FORCE -DS3_SET_CHANNEL_API \
-DS3_LOCK_CH6_HERE -DS3_QEN_MATCH -DS3_NO_HANDOFF_CALL -DS3_RC_HEAP -DS3_CSA_GUARD -DS3_RC_SLOT \
-DS3_RX_FEED -DS3_RX_DRAIN -DS3_ALLOW_ALL_Q -DS3_CNX_FROM_FLASH -DS3_MESH_ROOT_HACK \
-DS3_PP_TXQ_CALL -DS3_PP_TXSTART -DS3_PUMP_EVENTS -DS3_HW_START_DIRECT -DS3_DRAIN_AFTER_START \
-DS3_WIFI_ISR_POLL -DS3_PUMP_WAIT -DS3_REAL_DWELL -DS3_NVS_OFF -DS3_WPA_CB_DUMMY \
-DS3_XTAL_HZ=240000000 -DS3_APNUM_FLASH -DS3_CONNECT_IN_LOOP -DS3_DIRECT_SCAN_CALL \
-DS3_IOCTL_GUARD -DS3_RX_POLL -DS3_FORCE_SYNC_CONNECT -DS3_VIF_UNSCAN -DS3_CONNECT_GUARD \
-DS3_PROFILE_FIX -DS3_HANDOFF_VIF -DS3_CONNECT_NEXT_AP -DS3_SEND_AUTH -DS3_RAW_AUTH \
-DS3_RAW_AUTH_FIXED -DS3_EB_OFFSETS -DS3_RTC_CLEAR -DS3_MASK_EARLY -DS3_USE_REAL_IOCTL \
-DS3_MODE_REAL -DS3_CLR_245 -DS3_TOPAUTH -DS3_PP_NUDGE -DS3_TX_PROBE -DS3_AUTH_LATE \
-DS3_BSS_SEED -DS3_AUTH_PUSH2 -DS3_SCANPARAM_CH -DS3_MSG_RING -DS3_WRAP_STA_CONNECT \
-DS3_WRAP_IC_INIT -DS3_NO_DIRECT_PPATTACH -DS3_RF_SWEEP_ONLY -DS3_NO_APINFO -DS3_WAIT_REAL \
-DS3_WAIT_BLOCK -DS3_TXCHAN -DS3_QUEUE_SLACK -DS3_BSSID_DIRECT2 -DS3_DIRECTED_SCAN \
-DS3_REPLAY_PROBE -DS3_NO_TCPIP_TASK -DS3_RX_REARM -DS3_RX_STAT -DS3_PROMISC -DS3_WRAP_TXPPDU \
-DS3_ABC_EXP"

make C6_ROOT=/home/winger/c6 S3_APP_BASE=0x20000 S3_TARGET_BSSID=1 S3_NO_PREEMPT=1 \
  S3_CDEFS="$FRONTIER $EXTRA" \
  S3_C6FLAGS="-DS3_ONE_ABI -DS3_NO_WDT -DS3_NO_MON -DS3_SKIP_FLASH_INIT -DS3_TICK_DEFER" \
  https 2>&1 | tee /tmp/build-extra.log | tail -5
ls -l build/wifi/c6os.bin
```

## 3. 烧写（逐字固化 `/tmp/run-c6c-wt.sh`）

```bash
#!/bin/bash
cd /home/winger/rtos-c6/.git/dsh-worktrees/wifi-37300339-wt || exit 1
pkill -x openocd 2>/dev/null
sleep 1
sudo -n esptool --chip esp32s3 -p /dev/ttyACM0 -b 460800 \
  --before default-reset --after hard-reset \
  write_flash 0x20000 build/wifi/c6os.bin
RC=$?
echo "flash_rc=$RC"
exit $RC
```

- **只写 `0x20000`**。`0x0`（bootloader）与 `0x8000`（分区表）保持板上原样。
- **抓包必须从本脚本拆出**：旧版在后台同时起 `cap.py` 与 `esptool` 抢同一个 tty，
  且 `cap.py` 复位后重开 `/dev/ttyACM*`（`open` 拉高 DTR/RTS）会打断 WPA2 的 PBKDF2。
  现在：本脚本只烧录，抓包另起 `tools/cap.py`（**单次 open、不重开、不碰控制线**）。

## 4. 抓包

```bash
python3 tools/cap.py -t 200 --reset -o /tmp/capN.txt   # 务必用 -o，别用 /tmp/cap-eb.txt（历史残留）
```

## 5. 关键常量（改动前先想清楚）

| 常量 / 开关 | 值 | 说明 |
|---|---|---|
| `S3_APP_BASE` | `0x20000` | 只烧 app，不动 bootloader/分区表 |
| `S3_ABI` | 默认 `call0`（**不要**设成 windowed） | 混合 ABI：kernel call0 + port windowed |
| `S3_SHIM_ABI`（port 侧） | `windowed` | 同上 |
| `S3_ONE_ABI` | **绝对不要加**到 `S3_CDEFS` | 只在 `S3_C6FLAGS` 里作编译器驱动标志 |
| `S3_NO_PREEMPT` | `1` | 协作式调度：`port/s3/irq.c` 返回 0，ISR 不得调 windowed 代码 |
| `S3_TARGET_BSSID` | `1` | 锁定目标 BSSID |
| `-DS3_NO_TCPIP_TASK` | **默认开启** | 守候阶段省堆；要跑 DHCP/HTTPS 时才去掉（见下） |
| `S3_CC_PER_MS` | **`80000u`** 显式常量 | 实测 ccount ≈ 80 MHz。**不要**由 `S3_XTAL_HZ` 推导（那个宏是 240 M，与 ccount 不符，曾因此让所有驻留短 3 倍） |
| 正确构建指纹 | `.text` base = `0x4037847c` | 构建后若基址不符，说明 ABI 宏被污染 |

## 6. 两种构建配置

### 6.1 守候/连通（默认，本次主线）
带 `-DS3_NO_TCPIP_TASK`，跳过 lwip/DHCP/poll/HTTPS，堆留给 AUTH/assoc/握手。
每 boot 只有 **36 条定向 probe** 的堆预算（约 432 B/条），之后堆闸门
`[plow] f=6880` 停发——这是设计行为，不是故障。

### 6.2 完整联网（DHCP + HTTPS）
在 §6.1 基础上：
- **去掉** `-DS3_NO_TCPIP_TASK`（让 `port/s3/win_island.c` 走 lwip/DHCP/poll 分支）；
- **加上** `-DS3_HTTPS_DEMO`（把 `c6_https_demo` 接到"连接成功"之后）；
- 保留 `LWIP_DNS=1`；TLS 用自研 `libtls.a`（支持 SNI，**不校验证书链**）。

## 7. 每次构建的检查清单

```bash
cd /home/winger/rtos-c6/.git/dsh-worktrees/wifi-37300339-wt
git status --short; git log --oneline -1
rm -rf build/wifi/c99 build/wifi/tls build/wifi/obj        # 必须清，否则可能复用旧 .o
timeout 1500 bash /tmp/build-wt.sh > /tmp/b.log 2>&1; echo build_rc=$?
grep -c "error:" /tmp/b.log; grep -c "undefined reference" /tmp/b.log
md5sum build/wifi/c6os.bin; ls -l build/wifi/c6os.bin
```

- `build_rc=0`、`error: 0`、`undefined reference: 0` 三者同时成立才算成功。
- 同一份源码两次构建应得到**相同 md5**（可复现）。

## 8. 不要做的事

- 不要用 `idf.py`（`idf_component_tools.semver` 有 `TypeError`）；IDF 参考工程用 `ninja`。
- 不要在 `/tmp/build-wt.sh` 本体上改宏；用 `sed` 派生到 `/tmp/build-*.sh`。
- 不要把 `S3_ONE_ABI` 放进 `S3_CDEFS`。
- 不要在 ISR 里调 windowed 代码（会导致 `EXCCAUSE=0x14`，`ret.n` 跳到未映射地址）。
- 不要从端口调 `lmacProcessTxComplete()`（200 ms 内必 `TRAP vaddr=00000004`）；
  只能物理读 PMD + W1C。
- JTAG 单次 halt 不要超过 2 s（会触发看门狗复位，读到全 0 的伪造值）；
  必须 <0.5 s/块，且 `pc` 要落在 app 符号内才算有效证据。
