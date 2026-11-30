; Minimal host-syscall shim for RetDec's __asm_syscall helper.
; RetDec models x86 `syscall` as __asm_syscall(i64 a, i8* b, i64 c); for stdout
; writes we map (1, ptr, len) to host syscall(1,1,ptr,len). Other calls are
; forwarded with a=0 to avoid pretending we recovered rax (the syscall number).
declare i64 @syscall(i64, i64, i64, i64, i64, i64)

define i64 @__asm_syscall(i64 %a, ptr %b, i64 %c) {
entry:
  %bi = ptrtoint ptr %b to i64
  %iswrite = icmp eq i64 %a, 1
  br i1 %iswrite, label %write, label %other
write:
  %w = call i64 @syscall(i64 1, i64 1, i64 %bi, i64 %c, i64 0, i64 0)
  ret i64 %w
other:
  ret i64 0
}
