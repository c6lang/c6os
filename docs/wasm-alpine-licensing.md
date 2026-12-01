# wasm Alpine Pages — 版权与许可证合规说明

状态：工程合规说明，**不是法律意见**（not legal advice）。商业分发、再分发或
对外提供服务前，请由合格法律顾问审查。

适用范围：`make wasm-pages` / `tools/wasm-browser/build-pages.mjs` 生成的
`web/dist/` 站点（根页面是 wasm Alpine BusyBox + apk TTY），以及提交在
`web/alpine/` 的预构建资产。旧 TUI 页面（`agent.html`）不在本说明的 Alpine
镜像范围内。

## 0. 结论先行

- **编译/翻译不改变版权归属。** BusyBox、apk-tools、musl、zlib 的版权仍属于
  各自作者；本仓库只是在构建期把它们编译/链接为 wasm32。
- **生成的 wasm 是上游程序的衍生作品/目标代码形式**，继续受上游许可证约束；
  不能因为“换了二进制形式”就当作本项目自有代码重新许可。
- **本镜像不是官方 Alpine**（not official Alpine; not an official Alpine Linux
  release），与 Alpine Linux 项目无隶属或背书关系；“Alpine”只作描述性使用。它没有
  官方 x86_64 包集、网络、TLS 或签名链。
- 本仓库自有代码（页面、Worker、`wasm/c6os.wasm`、compat/EVP shim 等）按仓库
  根 `LICENSE` 为 **Apache-2.0**；上游组件保持各自许可证（下表）。
- 本说明列出的 Alpine 镜像组件**不包含** AGPL 代码，也不包含 McSema、
  RetDec、rev.ng 等反编译框架代码。Alpine 镜像只含下表组件及 `image.json`
  列出的文件。
- 部署页面提供 `licenses/NOTICE.md` 和许可证全文；构建脚本会把这些文件复制
  到站点根 `licenses/`，但**不会**写进 guest 镜像清单 `image.json`。

## 1. 组件清单、版权与 pin

| 组件 | 使用的 pin | 许可证 | 版权持有者 / 上游 | 构建入口 |
| --- | --- | --- | --- | --- |
| BusyBox | **1.38.0** | **GPL-2.0-only** | BusyBox 作者们；`LICENSE` 明确“version 2 is the only version … may be distributed under”。上游 <https://busybox.net/>；源码 `https://busybox.net/downloads/busybox-1.38.0.tar.bz2`，sha256 `34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2` | `tools/wasm-linux/build-busybox.sh` |
| apk-tools | **2.14.13**（`2.14.13-r0`） | **GPL-2.0-only** | Natanael Copa、Timo Teräs 及 apk-tools/Alpine 贡献者；pinned APKBUILD 为 `license="GPL-2.0-only"`，源码 SPDX 头亦为 `GPL-2.0-only`。上游 <https://gitlab.alpinelinux.org/alpine/apk-tools>；源码 `https://gitlab.alpinelinux.org/alpine/apk-tools/-/archive/v2.14.13/apk-tools-v2.14.13.tar.gz`，sha512 `8156f4e726625703a2b12a6bfd71af01423fdc07cbfd12aaffda8c6f256da3434480301c78357967d9c2ae4fc7ab2d6178379a77a18334f10a06eccb27a4134e`，200996 B | `tools/wasm-apk/build-apk.sh` |
| libfetch（apk-tools 内） | 随 apk-tools 2.14.13 | **BSD-3-Clause** | Dag-Erling Smørgrav、Joerg Sonnenberger、Thomas Klausner、Noel Kuntze；`libfetch/{common,fetch,file,ftp,http}.c` 文件头 | 随 apk-tools 编译并链接进 `apk.wasm` |
| musl wasm32 端口 | commit `637b0d25dafa7e4740357f25fb0b5e3949f1ed1f` | **MIT** | Copyright © 2005-2020 Rich Felker, et al.；上游 <https://musl.libc.org/>；wasm32 端口 <https://github.com/tombl/musl.git> | `tools/wasm-linux/build-musl.sh` |
| zlib | **1.3.2** | **Zlib** | Copyright (C) 1995-2026 Jean-loup Gailly and Mark Adler；上游 <https://zlib.net/>；源码 `https://zlib.net/fossils/zlib-1.3.2.tar.gz`，sha512 `70963771ea5d763614278a69b474f09b7d237ef8f53b675a10fe31d9923aeef601504b35d7ebd1b1e7f347e9ebb048e6b3b47fffdf137e7bdc7e8d5eb4ec4692`，1502830 B | `tools/wasm-apk/build-apk.sh`（静态进 `apk.wasm`） |
| aports APKBUILD pin | `3.20-stable` @ `9d9c124fde0435b175731dd3170ee4899f810718` | 仅用于校验包元数据 | Alpine aports | `tools/wasm-apk/pins.env` |
| hello | **1.0-r0** | **MIT**（包元数据 `L:MIT`） | 本项目代码：`tools/wasm-apk/hello.c`；`/repo/wasm/wasm32/hello-1.0-r0.apk` 的 payload 是 wasm，不是 ELF | `tools/wasm-apk/mkrepo.mjs` |
| c6 工具链 | 构建期 | 按上游项目声明（本项目记录为 **MIT**） | c6 编译器源码树（`C6_ROOT`，默认 `../superc`）；**不进入** wasm 镜像，也不随站点分发；以其上游 `LICENSE` 为准 | `docs/toolchain.md` |
| 页面/Worker 代码、`wasm/c6os.wasm` | 本仓库 | **Apache-2.0** | 本仓库贡献者，见根 `LICENSE` | `tools/wasm-alpine-pages/browser/build.mjs`、内核构建 |
| xterm.js（旧 TUI） | 6.0.0 | **MIT** | The xterm.js authors、SourceLair、Christopher Jeffrey；`web/vendor/xterm/LICENSE` | 已 vendor，不属 Alpine 镜像 |

说明：

- BusyBox 的顶层 `LICENSE` 规定该版本只能按 GPL 第 2 版分发；树内个别文件可能
  带有“or later”或第三方声明，但本镜像按 `GPL-2.0-only` 处理并保留上游文件头。
- apk-tools 的 `LICENSE` 是 GPL-2.0 全文；`libfetch` 文件带 BSD-3-Clause 头，
  已在 `web/alpine/licenses/apk-tools-libfetch-BSD.txt` 单独保留。
- `evp-shim`（MD5/SHA1/SHA256/SHA512）与 `compat/` 是本项目自写代码，用于替代
  OpenSSL 表面；它们按仓库 Apache-2.0 提供，并静态链接进 `apk.wasm`。
- `hello` 的源码属于本仓库，但包元数据明确声明 `L:MIT`；其许可证文本按此提供。
  本文件不对“仓库整体 Apache-2.0 与单个包 MIT”之间的关系作法律判断。

## 2. 部署页面上的 NOTICE

实际部署的文件在 `web/alpine/licenses/`，由 `tools/wasm-browser/build-pages.mjs`
原样复制到站点根 `licenses/`：

| 文件 | 内容 |
| --- | --- |
| `NOTICE.md` | 组件、pin、版权、GPL 源码获取、书面 offer、法律声明 |
| `BusyBox-GPL-2.0.txt` | BusyBox 1.38.0 的完整 GPL-2.0 文本（上游 `LICENSE` 原样） |
| `apk-tools-GPL-2.0.txt` | apk-tools 2.14.13 的完整 GPL-2.0 文本（上游 `LICENSE` 原样） |
| `apk-tools-libfetch-BSD.txt` | 链接进 `apk.wasm` 的 libfetch BSD-3-Clause 文本 |
| `musl-MIT.txt` | musl MIT 文本及作者列表（`tools/wasm-linux/LICENSE.musl` 原样） |
| `zlib.txt` | zlib 1.3.2 许可证（上游 `LICENSE` 原样） |
| `hello-MIT.txt` | `hello` 包的 MIT 文本 |
| `c6os-Apache-2.0.txt` | 本仓库页面/Worker/`c6os.wasm` 的 Apache-2.0 文本（根 `LICENSE` 原样） |

页面 footer 有一个指向 `./licenses/NOTICE.md` 的短链接；它不影响终端输入。
`tools/wasm-browser/check-pages-alpine.mjs` 会校验上述文件存在、关键文本正确、
页面有链接，并断言 `image.json` **没有**把 `licenses/` 当成 guest 镜像文件。

## 3. GPL-2.0 对应源码获取

本镜像分发的 GPL-2.0-only 组件是 **BusyBox 1.38.0** 与 **apk-tools 2.14.13**
（含 libfetch）。完整对应源码由两部分组成：

1. **上游源码**：按上表 URL 下载，构建脚本对每个 tarball 校验 sha256/sha512；
   BusyBox 的 URL 与 digest 在 `tools/wasm-linux/build-busybox.sh`，
   apk-tools/zlib/aports 的 pin 在 `tools/wasm-apk/pins.env`。
2. **构建/修改脚本**（“用以控制编译和安装的脚本”）：
   - `tools/wasm-linux/build-busybox.sh`、`tools/wasm-linux/build-musl.sh`；
   - `tools/wasm-alpine-v4/pins.env`（BusyBox 1.38.0 / musl / WASI SDK pin
     的交叉记录）；
   - `tools/wasm-linux/busybox-compat/`、`tools/wasm-linux/forkshim.c`、
     `tools/wasm-linux/asyncify.mjs`；
   - `tools/wasm-apk/build-apk.sh`、`tools/wasm-apk/pins.env`、
     `tools/wasm-apk/patches/0001-apk-defines-wasm32-arch.patch`；
   - `tools/wasm-apk/compat/`、`tools/wasm-apk/evp-shim/`；
   - `tools/wasm-alpine-image/build-image.sh`、
     `tools/wasm-alpine-pages/browser/build.mjs`、
     `tools/wasm-browser/build-pages.mjs`。

上游源码树没有整棵 vendored 进本仓库；脚本按 pin 下载并校验。仓库中的
patch/compat/shim 清楚标出了本项目的修改。

**GPL-2.0 §3(b) 书面 offer（written source offer）：**

> c6os 项目向任何第三方提供本镜像中 GPL-2.0-only 组件（BusyBox 1.38.0、
> apk-tools 2.14.13）的完整、机器可读的对应源码。请通过
> <https://github.com/c6lang/c6os/issues> 提交 issue，写明组件和版本。
> 该 offer 自分发之日起至少三年有效，仅收取实际执行源码分发（介质/传输）的
> 成本。

如果部署者不是本仓库维护者，应自行保留同样的书面 offer，或随分发提供完整
源码；不要把本仓库的 GitHub issue 地址当作部署者自己的地址，除非部署者确实
控制该仓库。

## 4. 为什么“换了二进制形式”不改变版权

- 版权法保护的是表达，不是载体。把 C 源码编译成 wasm、把 x86 指令翻译成
  wasm/IR，都是对原作品的复制/改编/翻译，不会产生新的、可自由再许可的版权。
- 上游许可证约束的是**分发行为**：分发 wasm 二进制时，GPL-2.0 的许可证文本、
  版权声明、源码获取义务仍然适用；MIT/BSD/Zlib 的版权与许可声明也必须保留。
- 接收者得到的只是该二进制在相应许可证下的**使用权**（即用户所说的
  “另一种形式的二进制使用权”），不是版权所有权，也不是对上游代码的再许可权；
  “换一种二进制形式”不会产生新的版权，也不会扩大到上游源码的授权范围。
- 本项目的原创贡献（wasm32 端口脚本、VFS/host shim、页面/Worker、c6os 内核）
  才按本仓库许可证（Apache-2.0）授权；它不能覆盖上游代码。
- “Alpine”名称和上游包名是描述性引用；本镜像不是 Alpine 官方发布，也不应
  暗示 Alpine 项目为其背书。

## 5. 当前边界与法律审查点

本文件只做工程侧记录，不对以下问题下结论，商业分发前必须由律师审查：

- 本仓库 Apache-2.0 的项目代码（尤其静态链接进 `apk.wasm` 的 compat/EVP
  shim）与 GPL-2.0-only 上游组件的组合是否满足所有分发场景；
- 书面 offer 的措辞、期限与部署者身份是否满足 GPL-2.0 §3；
- wasm 端口修改是否需要在文件中逐项标注，以及“对应源码”应包含哪些工具链
  组件；
- Alpine 名称/商标使用的边界；
- 是否需要对 `uya-agent.wasm`（旧 TUI，独立项目）另行提供 NOTICE。

**再次强调：本说明不是法律意见（not legal advice）。**

## 6. 相关文件

- `web/alpine/licenses/NOTICE.md` — 部署站点上的 NOTICE；
- `web/alpine/README.md` — 镜像/页面说明与许可证段；
- `web/README.md` — 部署说明中的 `licenses/`；
- `tools/wasm-browser/build-pages.mjs`、`tools/wasm-browser/check-pages-alpine.mjs`
  — 复制与静态验收；
- `tools/wasm-apk/pins.env`、`tools/wasm-linux/build-busybox.sh` — 上游 pin；
- `web/alpine/image.json` — guest 镜像清单（不含 `licenses/`）。
