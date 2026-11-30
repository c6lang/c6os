/* magic.h - the two Linux filesystem magic numbers apk-tools 2.14 uses.
 *
 * The musl wasm32 sysroot intentionally does not ship kernel UAPI headers.
 * apk-tools' database.c only needs TMPFS_MAGIC and PROC_SUPER_MAGIC from
 * <linux/magic.h>; the values are the stable Linux UAPI constants.  fstatfs
 * and statfs return -ENOSYS in the wasm host, so these values are compiled in
 * but never observed on a real mount.
 */
#ifndef WASM_APK_LINUX_MAGIC_H
#define WASM_APK_LINUX_MAGIC_H

#define TMPFS_MAGIC 0x01021994
#define PROC_SUPER_MAGIC 0x9fa0

#endif
