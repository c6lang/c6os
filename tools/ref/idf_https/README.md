# IDF 参照实现：真板取 https://www.qq.com

用途：**证明这块板 + 这套 AP + 这条 TLS 链路本身是通的**，给 c6LOS 端口做对照基准。
（c6LOS 端口当前卡在"收不到目标 AP 的帧/connect 消息进不了状态机"，见
`docs/wifi-plan.md` §1864~§1871。）

## 构建 / 烧写

```sh
export IDF_TOOLS_PATH=/media/winger/inst_26/esp/.espressif
. $IDF_PATH/export.sh
cd tools/ref/idf_https
idf.py set-target esp32s3
idf.py build
```

烧写（注意：IDF app 落在 0x10000 会**盖掉** c6LOS 的 0x20000 app 区，
跑完参照实验后用 `tools/ref/idfref/build/bootloader/bootloader.bin` +
`tools/ref/partitions.csv` 生成的 partition-table + `build/wifi/c6os.bin`
三件套把板子恢复成 c6LOS）：

```sh
esptool --chip esp32s3 -p /dev/ttyACM1 -b 460800 --before default-reset \
  write-flash 0x0 build/bootloader/bootloader.bin \
              0x8000 build/partition_table/partition-table.bin \
              0x10000 build/idf_https.bin
```

## 真板实测结果（README-run.log 原文）

```
[w] STA_START -> connect
[w] GOT_IP 192.168.68.120 gw 192.168.68.1
[https] GET https://www.qq.com ...
I (2537) esp-x509-crt-bundle: Certificate validated
[https] status=200 content_len=133272 hdr=133272
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <title>腾讯网</title>
  ...
[https] OK body=1024 bytes
```

⇒ **关联、DHCP、DNS、TLS（证书校验通过）、HTTP 200、正文全部拿到**。

关键点（两条踩坑记录）：
1. TLS 必须跑在**大栈任务**里，默认 `main` 任务 3584 字节 → `stack overflow in task main`。
2. `esp_http_client_perform()` 会把正文读掉丢掉；要正文得用
   `open` + `fetch_headers` + `read` 的流式接口。
