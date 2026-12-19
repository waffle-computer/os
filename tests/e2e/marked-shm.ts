import type { ShadowMargins } from './wayland-resizable'

// The largest test surface, including its shadow, fits in this square.
export const STRIDE = 1440
export const MARK = { right: 2, bottom: 3 } as const

/** Every buffer ends at the same bottom-right pixel. A resize only changes the crop. */
export function markedPixels({ right, bottom }: ShadowMargins): string {
  return `
  (func $color (param $at i32) (result i32)
    (local $i i32) (local $x i32) (local $y i32)
    (local.set $i (i32.shr_u (local.get $at) (i32.const 2)))
    (local.set $x (i32.sub (i32.const ${STRIDE - right}) (i32.rem_u (local.get $i) (i32.const ${STRIDE}))))
    (local.set $y (i32.sub (i32.const ${STRIDE - bottom}) (i32.div_u (local.get $i) (i32.const ${STRIDE}))))
    ;; Magenta shadow, blue right edge, red bottom edge, green interior.
    (if (i32.or (i32.le_s (local.get $x) (i32.const 0)) (i32.le_s (local.get $y) (i32.const 0)))
      (then (return (i32.const 0xffff00ff))))
    (if (i32.le_s (local.get $x) (i32.const ${MARK.right})) (then (return (i32.const 0xff0000ff))))
    (if (i32.le_s (local.get $y) (i32.const ${MARK.bottom})) (then (return (i32.const 0xffff0000))))
    (i32.const 0xff10d040))
  `
}

export function selectBuffer(
  size: number,
  create: number,
  attach: number,
  destroy: number,
  first: number,
): string {
  return `
  (global $buffer (mut i32) (i32.const ${first}))
  (func $selectBuffer
    (local $w i32) (local $h i32) (local $start i32)
    (local.set $w (i32.load (i32.const ${size})))
    (local.set $h (i32.load (i32.const ${size + 4})))
    (local.set $start (i32.add
      (i32.sub (i32.const ${STRIDE}) (local.get $w))
      (i32.mul (i32.const ${STRIDE}) (i32.sub (i32.const ${STRIDE}) (local.get $h)))))
    (i32.store (i32.const ${create}) (global.get $buffer))
    (i32.store (i32.const ${create + 4}) (i32.mul (local.get $start) (i32.const 4)))
    (i32.store (i32.const ${create + 8}) (local.get $w))
    (i32.store (i32.const ${create + 12}) (local.get $h))
    (i32.store (i32.const ${attach}) (global.get $buffer))
    (i32.store (i32.const ${destroy}) (global.get $buffer))
    (global.set $buffer (i32.add (global.get $buffer) (i32.const 1))))
  `
}
