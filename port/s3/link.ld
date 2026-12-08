/* ROM 函数表：WiFi/PHY 这些闭源库要调用 ROM 里的函数（memcpy、ets_delay_us…）。
 * IDF 官方就是用这几个 linker script 把符号直接钉到 ROM 地址上的，这里原样引用。 */
INCLUDE port/s3/rom/esp32s3.rom.ld
INCLUDE port/s3/rom/esp32s3.rom.api.ld
/* rom.libc.ld / rom.newlib.ld 必须保持关闭：它们把 memcpy/memset 钉到 ROM，
 * 实测运行期立刻 LoadProhibited（pc=0x40056fc0）。我们用自己的 rt/c6rt.c 实现。 */
INCLUDE port/s3/rom/esp32s3.rom.version.ld

ENTRY(_start)

MEMORY
{
  /* IRAM 只能用 0x403C9000..0x403D9500 这 66KB：再往上 0x403D9500 是 SRAM 坏区
     （DRAM 侧别名 0x3FCD9500，密集 CPU 访问会挂死 CPU，实测越过它的镜像根本
     启动不了）。所以 IDF 闭源大库（libphy/libpp/libnet80211）的代码要放 flash。 */
  IRAM (rx) : ORIGIN = 0x40378000, LENGTH = 0x10700
  /* 原来只用 DRAM 顶部 116KB（0x3FCE3000 起）。实测 0x3FCA0000 起、下方留 96KB
     给 ROM 之后，RAM-only 镜像在 app 运行期可自由读写整段，240x240 RGB565
     帧缓冲（115200B）因此可以放进内部 RAM。 */
  DRAM (rw) : ORIGIN = 0x3FCA0000, LENGTH = 0x4F000
}

SECTIONS
{
  /* §289：__app_base=0 表示"镜像当二级 bootloader 用、直接放 flash 0x0"；
     传 0x20000 表示"应用镜像、由 IDF 的二级 bootloader 从 0x20000 加载"。
     只影响 flash 段的 LMA，VMA 一律不动。 */
  PROVIDE(__app_base = 0);
  /* IDF 闭源库的代码放 flash（IROM 0x42000000，LMA 在 flash 0x20000）。
     只在真的链接了这些库时才非空，普通构建里是空段、不产生 flash 段。
     注意字面量池必须跟代码一起搬：l32r 是 PC 相对（往低地址 ±256KB），
     代码和字面量都在 flash 段里就没问题。 */
  /* 放在镜像最前面：VMA 的页内偏移必须和 flash 偏移一致（这里都是 0x20，
     IDF 的 IROM 段也是从 0x42000020 开始），否则 ROM 建 MMU 映射会错位。
     放在最前面还能避免 elf2image 为了对齐插入"load 地址=0"的 PADDING 段
     （那个段会让 ROM 往地址 0 写数据，直接挂）。 */
  /* 先是 DROM（0x3C000000），开头必须是 256 字节的 esp_app_desc_t；
     LMA 从 0x20 开始（镜像头之后）。 */
  .flash.rodata 0x3C000020 : AT (0x20 + __app_base)
  {
    _flash_rodata_lma = LOADADDR(.flash.rodata);
    _flash_rodata_start = .;
    *(.flash.rodata.desc)
    *(.flash.rodata) *(.flash.rodata.*)
    *(.rodata.flash*)
    /* §4014 ★★★★★ DRAM **零余量**：`.rodata`（含全部格式串/中文字面量）默认落在
     * `.data` 输出段里（见下面 `.data : { *(.rodata*) … } > DRAM`），
     * 而本镜像在 link.ld:196 的 `ASSERT(_stack_limit + 0x1000 <= _stack_top)` 上
     * 只剩几百字节。给 lwIP 接上 tcpip 线程 + HTTPS 验收打印（新增十余条格式串）
     * 之后，链接直接以 `ld: S3 main stack < 6KB` 失败 —— 这不是栈不够，
     * 是 .bss/.data 涨了、把主栈顶掉了。
     *
     * 这几条把**只读数据**搬进 DROM（0x3C000020，flash 映射段，运行时可直接读）：
     * 同一段里已经有 wifi_glue.c 的 §3401 格式串（真板长期验证可用），
     * 所以这只是"多放几个输入段进去"，不引入新的段/新的映射方式。
     * 选中这三个目标文件是因为它们是本轮新增字符串最多的：
     *   c6_https_demo.o —— HTTPS 验收的 status/title/DNS/TCP 打印
     *   c6_lwip_port.o  —— GOT_IP / dhcp post / 地址打印
     *   win_island.o    —— [https] skipped / dhcp skipped 闸门
     * 目标是把 DRAM 余量从"负数"拉回 2KB 量级。 */
    *c6_https_demo.o(.rodata .rodata.*)
    *c6_lwip_port.o(.rodata .rodata.*)
    *win_island.o(.rodata .rodata.*)
    _flash_rodata_end = .;
    /* 把 DROM 用零填到 IROM 的 LMA：否则 esptool elf2image 为了 64KB 对齐会在
     * DROM 和 IROM 之间插一个 "load addr 0" 的 PADDING 段。ROM 真的会去加载
     * 那个段并往地址 0 写数据 —— 实测就是 StoreProhibited 复位循环
     * （load:0x00000000,len:0x3ef0 → EXCVADDR 0x00000000）。
     * 代价是约 61KB 的零 flash，16MB 的片子完全无所谓。
     * 注意：输出段里的 `.` 是**相对段首的偏移**（不是绝对地址）。镜像文件里
     * DROM 数据从 0x20 开始，IROM 的 8 字节段头必须正好落在 0xFFF8
     * （这样 IROM 数据才在 0x10000，段头+数据=(f.tell()+8) 对齐 64KB），
     * 所以 DROM 长度 = (0x10000 + __app_base) - 0x20 - 8。 */
    . = (0x10000 + __app_base) - 0x28;
  }

  /* flash 代码段：虚拟地址 0x42010000 / LMA 0x10000（IDF 的标准 IROM 布局）。
   *
   * ★ 这里有一条硬约束（§202 真板实测）：**LMA 必须等于这段数据在镜像文件里
   * 的实际 flash 偏移**。原因：
   *   - ROM 直接引导（我们没有二级 bootloader）建 MMU 映射时，用的是段头里的
   *     load addr（也就是 LMA）>>16 当物理页号；
   *   - 而 esptool 排布镜像文件时对 flash 段做 0x10000 对齐，第 3 段
   *     （DROM 0x10c + DRAM 0xfec4 之后）正好落在文件偏移 0x10000。
   * 以前这里写 0x30000，于是 ROM 把 0x42030000 映射到 flash 0x30000，
   * 而真正的代码在 flash 0x10000 —— 取指拿到的是别处的字节，表现成
   * "从 flash 执行必炸 / IllegalInstruction / 跳到地址 1"。
   * 另外 VMA/LMA 必须 mod 0x10000 同余（MMU 页 64KB）。
   * 用 tools/chkimg.py 在构建后校验这条不变量。 */
  .flash.text 0x42010000 : AT (0x10000 + __app_base)
  {
    _flash_text_lma = LOADADDR(.flash.text);
    _flash_text_start = .;
    *(.flash.text .flash.text.* .flash.rodata .flash.rodata.*)
    /* 内核的同步原语（WiFi OSI 层要用）放 flash 文本段，给 IRAM 腾地方。
     * IROM 取指这条路已经验证过（libpp/libnet80211 等闭源库全跑在 flash 里）。 */
    *sem.o(.literal .literal.* .text .text.*)
    *queue.o(.literal .literal.* .text .text.*)
    *event.o(.literal .literal.* .text .text.*)
    *mutex.o(.literal .literal.* .text .text.*)
    *heap.o(.literal .literal.* .text .text.*)
    *timeout.o(.literal .literal.* .text .text.*)
    /* w2c 壳只被 WiFi 胶水层调用，不参与中断路径，放 flash 省 IRAM */
    *w2c.o(.literal .literal.* .text .text.*)
    *tick.o(.literal .literal.* .text .text.*)
    *timer.o(.literal .literal.* .text .text.*)
    /* kprintf 只被日志/panic 打印用，不参与中断路径；WiFi 全量镜像里 IRAM
     * 只剩几十字节余量（§202），把它挪到 flash 换出 1KB。 */
    *kprintf.o(.literal .literal.* .text .text.*)
    /* §§1116：腾 IRAM 给占调度。idf_shim 不在中断路径上。 */
    *idf_shim.o(.literal .literal.* .text .text.*)
    /* 调度器内核代码放 flash：WiFi 全量镜像 IRAM 只剩一两百字节余量，task.o
     * 有 11KB。port_task_switch/yield 在 ctx.S（仍留 IRAM），中断入口在 irq.S，
     * 所以切换路径本身不经过 flash。 */
    *task.o(.literal .literal.* .text .text.*)
    *libpp.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libnet80211.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libcore.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libwapi.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libphy.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libphy_win.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libmesh.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libespnow.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    *libidfwifi.a:*(.literal .literal.* .text .text.* .iram1* .iram.*)
    /* lwIP（IP 栈，§210）：71KB 代码必须进 flash。IRAM 预算只剩几 KB，
     * 让它掉进 .text 会直接把 IRAM 撑爆。三个粘合目标文件也一起进来，
     * 免得它们单独落进 IRAM。 */
    *liblwip.a:*(.literal .literal.* .text .text.*)
    /* TLS 1.2 客户端（.c6 编成的 windowed 静态库，§214）：同样必须进 flash，
     * 否则 20KB+ 的代码会把 IRAM 撑爆（实测溢出 22048 字节）。 */
    *libtls.a:*(.literal .literal.* .text .text.*)
    *c6_https_demo.o(.literal .literal.* .text .text.*)
    /* WPA 加密回调（AES-128/CBC/CMAC/GMAC 的 C 实现，§222）：纯软件、不在中断
     * 路径上，放 flash 省 IRAM（不放会 IRAM 溢出）。 */
    *wpa_crypto.o(.literal .literal.* .text .text.*)
    *c6_lwip_port.o(.literal .literal.* .text .text.*)
    *c6_lwip_posix.o(.literal .literal.* .text .text.*)
    *sys_arch.o(.literal .literal.* .text .text.*)
    *(.flashend.test)

    /* IDF 闭源 WiFi 库的代码也放 flash（与 .flash.text 连续，bootloader 才会一起映射） */
    /* 闭源库暂时**放回 IRAM**（放 flash 需要 IROM 取指，还没打通）：
     * LEAN 构建下 libphy 闭包约 38KB、我们自己的代码约 26KB，合计约 64KB，
     * 正好在 IRAM 预算（66.8KB，坏区 0x403D9500 以下）之内。 */
    _flash_text_end = .;
  }

  /* 字面量池必须在使用它的 l32r 之前；内核镜像 <256KB 时全局前置是安全的
     （M1 之后代码变大时改用 -mno-text-section-literals + --auto-litpools）。 */
  /* 全部可加载段的 LMA 都排在 flash 里（标准 ESP app 镜像布局，
     这样镜像里没有巨大的空洞、IDF bootloader 才会接受）。 */
  .vector : AT (LOADADDR(.flash.text) + SIZEOF(.flash.text))
  {
    . = ALIGN(1024);
    KEEP(*(.vector))
  } > IRAM

  .text : AT (LOADADDR(.vector) + SIZEOF(.vector))
  {
    *(.literal.start)
    *(.text.start)
    /* **关键**：literal 与 text 必须按"同一个输入目标文件"成对放置，
     * 否则 Xtensa 的 l32r（±256KB 字面量池）会 out of range。
     * 用一个模式同时匹配 .literal/.text 就能让 ld 对每个 .o 就地配对。 */
    *(.literal .literal.* .text .text.*)
    /* IDF 闭源库（libphy/libpp/libnet80211…）把自己的代码放在 .iram1 里，
     * 不显式收集就会变成"孤儿段"，被链接器塞到段尾甚至不该去的地方。 */
    /* WiFi 闭源库自带的段（睡眠/RX 用的 IRAM），不收集会成为孤儿段导致 LMA 重叠 */
    *(SORT_BY_NAME(.wifi*))
    *(.iram1*)
    *(.iram.*)
    *(.iram0*)
  } > IRAM

  .data : AT (LOADADDR(.text) + SIZEOF(.text))
  {
    . = ALIGN(16);
    *(.rodata*)
    *(.data*)
    *(.dram1*)
    *(.dram0.data*)
    *(.ext_ram.data*)
    . = ALIGN(16);
  } > DRAM

  .bss (NOLOAD) : {
    . = ALIGN(16);
    _bss_start = .;
    *(.bss*)
    *(.dram0.bss*)
    *(.ext_ram.bss*)
    *(COMMON)
    _bss_end = .;
    . = ALIGN(16);
  } > DRAM

  /* 主栈从 0x3FCEF000 向下；链接期强制给栈留 8KB 安全垫，
     防止 BSS 增长后静默压栈。 */
  /* **重要**：这块板子的 DRAM 从 0x3FCD9500 往上是不稳定的（纯填充实验证明：
     代码/数据越过它就起不来）。栈顶原来设在 0x3FCEF000，等于把栈的高端
     ~106KB 放进了坏区 —— 我们自己用栈浅，没踩到；但闭源 PHY 初始化调用很深
     （寄存器窗口 spill 会一路往下写），写到坏区就丢数据，`retw` 恢复出错误
     返回地址，表现就是 "PC 落在指令中间" 的 IllegalInstruction。
     因此栈顶压到坏区以下，栈区间 = [_bss_end+0x1F00, 0x3FCD9000)。 */
  /* 栈顶可由构建选项覆盖（Makefile 的 S3_STACK_TOP）：
   *   - 普通/音频图像构建（bss 很大）：默认 0x3FCEF000
   *   - PHY/闭源库调试构建（深调用）：用 make wphy 传 0x3FCD9000，避开坏区 */
  /* §2400 栈顶之上独立堆区（GDB 实测可读写，上界受 ROM 数据区 0x3FCE2820 限制） */
  .extheap S3_EXT_HEAP_ADDR (NOLOAD) : {
    _extheap_start = .;
    KEEP(*(.extheap))
    . = ALIGN(16);
    _extheap_end = .;
  } > DRAM

  _stack_top = S3_STACK_TOP;   /* 由 Makefile 用 --defsym 传入，永远有值 */
  _stack_limit = _bss_end + 0x800;   /* 2KB 护栏；大 bss 的构建（音频/图像）也能容下 */
  ASSERT(_stack_limit <= _stack_top, "S3 BSS/stack collision")
  /* §3200（本轮 A1）：主栈（boot/ROM PHY 初始化用的那条，从 _stack_top 向下）
   * **至少留 6KB 有效空间**。https 目标实测 _bss_end=0x3fcdb252、
   * _stack_top=0x3fcdd000，只剩 0x1DAE=7598 字节；而 ctx.c 的 S3_STACK_POOL
   * 已经算过"涨 4KB 池子就只剩 3.5KB 主栈"。以后谁再往 .bss/.data 里塞
   * 全局数组，这里直接挡下来，而不是等到 PHY 初始化把主栈压穿。 */
  ASSERT(_stack_limit + 0x1000 <= _stack_top, "S3 main stack < 6KB")
  ASSERT(_extheap_end <= 0x3FCE2820, "S3 extheap runs into ROM data")

  /* C 代码默认带 -fasynchronous-unwind-tables，会生成 .eh_frame；
     我们没有展开栈回溯器，直接丢弃，否则它会挤进 .data 的 LMA 区间。 */
  /DISCARD/ : { *(.eh_frame) *(.eh_frame_hdr) *(.note.GNU-stack) *(.comment) }

  _text_start = ADDR(.text);
  _text_end = ADDR(.text) + SIZEOF(.text);
  _data_start = ADDR(.data);
  _data_end = ADDR(.data) + SIZEOF(.data);
}
