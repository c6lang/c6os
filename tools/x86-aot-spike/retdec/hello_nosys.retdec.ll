source_filename = "test"
target datalayout = "e-m:e-p:64:64-i64:64-f80:128-n8:16:32:64-S128"

@global_var_402000 = constant [37 x i8] c"hello from statically lifted x86_64\0A\00"

define i64 @_start() local_unnamed_addr {
dec_label_pc_401000:
  %0 = call i64 @__asm_syscall(i64 1, i8* getelementptr inbounds ([37 x i8], [37 x i8]* @global_var_402000, i64 0, i64 0), i64 36), !insn.addr !0
  %1 = call i64 @__asm_syscall(i64 0, i8* null, i64 0), !insn.addr !1
  ret i64 %1, !insn.addr !2

; uselistorder directives
  uselistorder i64 (i64, i8*, i64)* @__asm_syscall, { 1, 0 }
}

declare i64 @__asm_syscall(i64, i8*, i64) local_unnamed_addr

!0 = !{i64 4198418}
!1 = !{i64 4198433}
!2 = !{i64 4198435}
