;; Preview 1 guest using the same runtime_proc calls as Waffle's tests/page/terminals/programs.ts.
(module
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "tty_ioctl" (func $ioctl (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
  (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
  (import "runtime_proc" "process_id" (func $pid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (memory (export "memory") 2)
  (global $TCGETS i32 (i32.const 0x5401))
  (global $TCSETS i32 (i32.const 0x5402))
  (global $TIOCGWINSZ i32 (i32.const 0x5413))
  (global $SIGWINCH i32 (i32.const 28))
  (global $SIGKILL i32 (i32.const 9))
  (global $CATCH i32 (i32.const 2))
  (global $EINTR i32 (i32.const 27))
  (data (i32.const 128) "\1b[?1hRAW\0d\0a")
  (data (i32.const 144) "size 000x000\0d\0a")
  (data (i32.const 160) "000 ")
  (data (i32.const 168) "intact\0d\0a")

  (data (i32.const 176) "\0d\0aCPR\0d\0a")
  ;; After the 4096-byte read buffer at 256, clear of both saved termios records.
  (data (i32.const 4352) "\1b[?2004h\1b[6n")
  (global $QUERY i32 (i32.const 118)) ;; v
  (global $REPORT_END i32 (i32.const 82)) ;; R

  ;; One iovec at 0, count at 8, winsize at 16, termios at 32, 24 bytes of signal info at 96.
  (func $claimResize (result i32)
    (i32.eq (call $claim (i32.const 96)) (global.get $SIGWINCH)))

  ;; Finish the record before reporting SIGWINCH. A size report shares both
  ;; the iovec and, when interrupted itself, the formatted size bytes.
  (func $writeAll (param $ptr i32) (param $len i32) (result i32)
    (local $err i32) (local $written i32) (local $resized i32)
    (loop $retry
      (i32.store (i32.const 0) (local.get $ptr))
      (i32.store (i32.const 4) (local.get $len))
      (local.set $err (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (if (call $claimResize) (then (local.set $resized (i32.const 1))))
      (br_if $retry (i32.eq (local.get $err) (global.get $EINTR)))
      (if (local.get $err) (then unreachable))
      (local.set $written (i32.load (i32.const 8)))
      (if (i32.eqz (local.get $written)) (then unreachable))
      (local.set $ptr (i32.add (local.get $ptr) (local.get $written)))
      (br_if $retry (local.tee $len (i32.sub (local.get $len) (local.get $written)))))
    (local.get $resized))
  (func $print (param $ptr i32) (param $len i32)
    (if (call $writeAll (local.get $ptr) (local.get $len)) (then (call $size))))
  (func $decimal (param $ptr i32) (param $number i32)
    (local $n i32)
    (local.set $n (i32.const 3))
    (loop $digit
      (local.set $n (i32.sub (local.get $n) (i32.const 1)))
      (i32.store8 (i32.add (local.get $ptr) (local.get $n))
        (i32.add (i32.const 48) (i32.rem_u (local.get $number) (i32.const 10))))
      (local.set $number (i32.div_u (local.get $number) (i32.const 10)))
      (br_if $digit (local.get $n))))
  (func $size
    (loop $report
      (if (call $ioctl (i32.const 0) (global.get $TIOCGWINSZ) (i32.const 16)) (then unreachable))
      (call $decimal (i32.const 149) (i32.load16_u (i32.const 18)))
      (call $decimal (i32.const 153) (i32.load16_u (i32.const 16)))
      (br_if $report (call $writeAll (i32.const 144) (i32.const 14)))))
  (func $receive (param $length i32) (result i32)
    (local $err i32) (local $count i32)
    (loop $retry
      (i32.store (i32.const 0) (i32.const 256))
      (i32.store (i32.const 4) (local.get $length))
      (local.set $err (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
      ;; A resize report writes its own byte count to the same slot.
      (local.set $count (i32.load (i32.const 8)))
      (if (call $claimResize) (then (call $size)))
      (br_if $retry (i32.eq (local.get $err) (global.get $EINTR))))
    (if (local.get $err) (then unreachable))
    (local.get $count))
  ;; Check 128 KiB of alternating a/b across short reads.
  (func $paste
    (local $total i32) (local $i i32) (local $count i32)
    (loop $block
      (local.set $count (call $receive (i32.const 4096)))
      (local.set $i (i32.const 0))
      (loop $byte
        (if (i32.ne (i32.load8_u offset=256 (local.get $i))
          (i32.add (i32.const 97) (i32.and (local.get $total) (i32.const 1)))) (then unreachable))
        (local.set $total (i32.add (local.get $total) (i32.const 1)))
        (br_if $byte (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (local.get $count))))
      (br_if $block (i32.lt_u (local.get $total) (i32.const 131072))))
    (call $print (i32.const 168) (i32.const 8)))
  (func (export "_start")
    (local $key i32)
    (if (call $ioctl (i32.const 0) (global.get $TCGETS) (i32.const 192)) (then unreachable))
    (if (call $ioctl (i32.const 0) (global.get $TCGETS) (i32.const 32)) (then unreachable))
    ;; Clear input, output and local flags. Keep the default VMIN=1 and VTIME=0.
    (i32.store (i32.const 32) (i32.const 0))
    (i32.store (i32.const 36) (i32.const 0))
    (i32.store (i32.const 44) (i32.const 0))
    (if (call $ioctl (i32.const 0) (global.get $TCSETS) (i32.const 32)) (then unreachable))
    (drop (call $signal (global.get $SIGWINCH) (global.get $CATCH)))
    (drop (call $writeAll (i32.const 128) (i32.const 10)))
    (call $size)
    (loop $next
      (drop (call $receive (i32.const 1)))
      (local.set $key (i32.load8_u (i32.const 256)))
      ;; q restores saved termios and exits; k dies via SIGKILL without restoring termios; p checks a paste.
      (if (i32.eq (local.get $key) (i32.const 113))
        (then
          (if (call $ioctl (i32.const 0) (global.get $TCSETS) (i32.const 192)) (then unreachable))
          (return)))
      (if (i32.eq (local.get $key) (i32.const 107))
        (then (drop (call $kill (call $pid) (global.get $SIGKILL)))))
      (if (i32.eq (local.get $key) (i32.const 112)) (then (call $paste) (br $next)))
      ;; Enable bracketed paste for replay. Print the grid before the cursor
      ;; query and as soon as the answer ends.
      (if (i32.eq (local.get $key) (global.get $QUERY))
        (then
          (drop (call $writeAll (i32.const 176) (i32.const 7)))
          (call $size)
          (call $print (i32.const 4352) (i32.const 12))
          (br $next)))
      (call $decimal (i32.const 160) (local.get $key))
      (call $print (i32.const 160) (i32.const 4))
      (if (i32.eq (local.get $key) (global.get $REPORT_END))
        (then
          (drop (call $writeAll (i32.const 176) (i32.const 2)))
          (call $size)))
      (br $next))))
