/* tests/g5spawn.c —— G5 验收用的最小启动器。
 *
 * 为什么需要它：busybox ash 的 `&` 后台任务在 c6os 上不工作（子 shell 会在
 * 建立阶段就 exit，见 docs/linux-abi-g5-wayland-gaps.md），而 G5 验收要求
 * c6wl（合成器）和 Chrome 同时跑。这里自己 fork()+exec，绕开 shell 的后台
 * 任务机制；fork+exec 本身是经过验证可用的（`sh -c '...'` 就靠它）。
 *
 * 行为：
 *   1) fork → exec c6wl（Wayland 合成器，前台子进程）
 *   2) sleep 2 让 socket 就绪
 *   3) 打印 g5-ready（验收脚本看到它后开始 screendump）
 *   4) fork → exec Chrome（--ozone-platform=wayland，单进程模式）
 *   5) 等 Chrome 退出，打印 chrome-exit=<code>，kill c6wl，打印 g5-done
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
#include <sys/wait.h>

static const char *kUrl =
    "data:text/html;base64,"
    "PGJvZHkgc3R5bGU9Im1hcmdpbjowO2JhY2tncm91bmQ6I2ZmMDAwMCI+PHNjcmlwdD5hZGRFdmVu"
    "dExpc3RlbmVyKCJrZXlkb3duIiwoKT0+ZG9jdW1lbnQuYm9keS5zdHlsZS5iYWNrZ3JvdW5kPSIj"
    "MDBmZjAwIik8L3NjcmlwdD48L2JvZHk+";

int main(void)
{
    pid_t c6wl;
    pid_t chrome;
    int st = 0;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    /* c6wl 自带的请求日志：打开后每个 Wayland 请求都会打到 stderr，
     * 用来确认 Chrome 到底走到了哪一步（registry.bind? shm? xdg?）。 */
    setenv("C6WL_DEBUG", "1", 1);

    c6wl = fork();
    if (c6wl == 0) {
        execl("/usr/bin/c6wl", "c6wl",
              "--socket=/run/user/0/wayland-0", "--fb=/dev/fb0",
              "--input=/dev/input/event0", "--width=800", "--height=600",
              (char *)0);
        perror("g5spawn: exec c6wl");
        _exit(127);
    }
    if (c6wl < 0) {
        perror("g5spawn: fork c6wl");
        return 1;
    }
    printf("g5-compositor-up\n");

    sleep(2);
    printf("g5-ready\n");

    chrome = fork();
    if (chrome == 0) {
        execl("/usr/lib/chromium/chromium", "chromium",
              "--ozone-platform=wayland", "--no-sandbox",
              "--single-process", "--in-process-gpu", "--no-zygote",
              "--disable-gpu", "--disable-dev-shm-usage", "--disable-breakpad",
              "--disable-crash-reporter", "--no-first-run",
              "--no-default-browser-check",
              "--user-data-dir=/tmp/chrome",
              "--disk-cache-dir=/tmp/chrome/cache",

              "--window-size=800,600", "--enable-logging=stderr", "--v=1",
              kUrl, (char *)0);
        perror("g5spawn: exec chrome");
        _exit(127);
    }
    if (chrome < 0) {
        perror("g5spawn: fork chrome");
        kill(c6wl, SIGKILL);
        return 1;
    }

    if (waitpid(chrome, &st, 0) == chrome) {
        printf("chrome-exit=%d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
    } else {
        printf("chrome-exit=wait-failed\n");
    }
    kill(c6wl, SIGKILL);
    (void)waitpid(c6wl, &st, 0);
    printf("g5-done\n");
    return 0;
}
