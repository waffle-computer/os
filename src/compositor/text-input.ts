import type { WaylandConnection } from './connection'
import type { ProtocolObject } from './objects'
import type { Rect, TextInputCommitPayload } from './ports'
import {
  InterfaceName,
  WlDisplayError,
  ZwpTextInputManagerV3Request,
  ZwpTextInputV3Event,
  ZwpTextInputV3Request,
} from './protocol/enums'
import type { BoundSeat } from './seat-output'
import { asInt, asString, asUint, ProtocolError, type DecodedArg } from './wire'

const EMPTY_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 }

export interface TextInputState {
  readonly id: number
  readonly version: number
  readonly seatId: number
  destroyed: boolean
  enteredSurfaceId: number | null
  enabled: boolean
  pendingEnabled: boolean
  cursorRect: Rect
  pendingCursorRect: Rect
  surroundingText: string
  pendingSurroundingText: string
  surroundingCursor: number
  pendingSurroundingCursor: number
  surroundingAnchor: number
  pendingSurroundingAnchor: number
  commitSerial: number
}

export function createTextInputState(id: number, version: number, seatId: number): TextInputState {
  return {
    id,
    version,
    seatId,
    destroyed: false,
    enteredSurfaceId: null,
    enabled: false,
    pendingEnabled: false,
    cursorRect: EMPTY_RECT,
    pendingCursorRect: EMPTY_RECT,
    surroundingText: '',
    pendingSurroundingText: '',
    surroundingCursor: 0,
    pendingSurroundingCursor: 0,
    surroundingAnchor: 0,
    pendingSurroundingAnchor: 0,
    commitSerial: 0,
  }
}

export function handleTextInputManager(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === ZwpTextInputManagerV3Request.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === ZwpTextInputManagerV3Request.GetTextInput) {
    const id = asUint(args[0])
    const seatId = asUint(args[1])
    conn.objects.require<BoundSeat>(seatId, InterfaceName.WlSeat, obj.id)
    const state = createTextInputState(id, obj.version, seatId)
    conn.objects.registerClient(id, InterfaceName.ZwpTextInputV3, obj.version, state, obj.id)
    conn.textInputs.set(id, state)
    if (conn.focus.keyboardSurfaceId !== null) {
      sendTextInputEnter(conn, state, conn.focus.keyboardSurfaceId)
    }
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown zwp_text_input_manager_v3#${opcode}`,
  )
}

export function handleTextInput(
  conn: WaylandConnection,
  obj: ProtocolObject<TextInputState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const ti = obj.data
  if (opcode === ZwpTextInputV3Request.Destroy) {
    ti.destroyed = true
    const wasEnabled = ti.enabled
    ti.enabled = false
    conn.textInputs.delete(obj.id)
    conn.destroyClientObject(obj.id)
    if (wasEnabled) {
      conn.sink.onTextInputStateChanged?.({
        connectionGen: conn.connectionGen,
        surfaceId: ti.enteredSurfaceId,
        enabled: false,
        cursorRect: EMPTY_RECT,
      })
    }
    return
  }
  if (opcode === ZwpTextInputV3Request.Enable) {
    // Per zwp_text_input_v3 spec, enable resets all pending double-buffered state.
    ti.pendingEnabled = true
    ti.pendingCursorRect = EMPTY_RECT
    ti.pendingSurroundingText = ''
    ti.pendingSurroundingCursor = 0
    ti.pendingSurroundingAnchor = 0
    return
  }
  if (opcode === ZwpTextInputV3Request.Disable) {
    ti.pendingEnabled = false
    return
  }
  if (opcode === ZwpTextInputV3Request.SetSurroundingText) {
    ti.pendingSurroundingText = asString(args[0])
    ti.pendingSurroundingCursor = asInt(args[1])
    ti.pendingSurroundingAnchor = asInt(args[2])
    return
  }
  if (opcode === ZwpTextInputV3Request.SetCursorRectangle) {
    ti.pendingCursorRect = {
      x: asInt(args[0]),
      y: asInt(args[1]),
      width: Math.max(0, asInt(args[2])),
      height: Math.max(0, asInt(args[3])),
    }
    return
  }
  if (
    opcode === ZwpTextInputV3Request.SetTextChangeCause ||
    opcode === ZwpTextInputV3Request.SetContentType ||
    opcode === ZwpTextInputV3Request.SetAvailableActions ||
    opcode === ZwpTextInputV3Request.ShowInputPanel ||
    opcode === ZwpTextInputV3Request.HideInputPanel
  ) {
    return
  }
  if (opcode === ZwpTextInputV3Request.Commit) {
    ti.commitSerial = (ti.commitSerial + 1) >>> 0
    ti.enabled = ti.pendingEnabled && ti.enteredSurfaceId !== null
    ti.cursorRect = ti.pendingCursorRect
    ti.surroundingText = ti.pendingSurroundingText
    ti.surroundingCursor = ti.pendingSurroundingCursor
    ti.surroundingAnchor = ti.pendingSurroundingAnchor
    conn.sink.onTextInputStateChanged?.({
      connectionGen: conn.connectionGen,
      surfaceId: ti.enteredSurfaceId,
      enabled: ti.enabled,
      cursorRect: ti.cursorRect,
    })
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown zwp_text_input_v3#${opcode}`,
  )
}

export function sendTextInputEnter(
  conn: WaylandConnection,
  ti: TextInputState,
  surfaceId: number,
): void {
  if (ti.destroyed || ti.enteredSurfaceId === surfaceId) return
  ti.enteredSurfaceId = surfaceId
  conn.sendEvent(ti.id, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Event.Enter, [surfaceId])
}

export function sendTextInputLeave(
  conn: WaylandConnection,
  ti: TextInputState,
  surfaceId: number,
): void {
  if (ti.destroyed || ti.enteredSurfaceId !== surfaceId) return
  const wasEnabled = ti.enabled
  ti.enteredSurfaceId = null
  ti.enabled = false
  ti.pendingEnabled = false
  conn.sendEvent(ti.id, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Event.Leave, [surfaceId])
  if (wasEnabled) {
    conn.sink.onTextInputStateChanged?.({
      connectionGen: conn.connectionGen,
      surfaceId: null,
      enabled: false,
      cursorRect: EMPTY_RECT,
    })
  }
}

/** Reports that the client, which has the keyboard, has no text field that takes typing. */
export function reportNoTextField(conn: WaylandConnection): void {
  const surfaceId = conn.focus.keyboardSurfaceId
  if (surfaceId === null || Array.from(conn.textInputs.values()).some((ti) => ti.enabled)) return
  conn.sink.onTextInputStateChanged?.({
    connectionGen: conn.connectionGen,
    surfaceId,
    enabled: false,
    cursorRect: EMPTY_RECT,
  })
}

export function sendTextInputCommit(
  conn: WaylandConnection,
  ti: TextInputState,
  commit: TextInputCommitPayload,
): boolean {
  if (ti.destroyed || !ti.enabled || ti.enteredSurfaceId === null) return false
  if (commit.preeditText !== null) {
    conn.sendEvent(ti.id, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Event.PreeditString, [
      commit.preeditText,
      commit.preeditBeginByte,
      commit.preeditEndByte,
    ])
  }
  if (commit.deleteBeforeBytes > 0 || commit.deleteAfterBytes > 0) {
    conn.sendEvent(ti.id, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Event.DeleteSurroundingText, [
      commit.deleteBeforeBytes >>> 0,
      commit.deleteAfterBytes >>> 0,
    ])
  }
  if (commit.commitText !== null) {
    conn.sendEvent(ti.id, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Event.CommitString, [
      commit.commitText,
    ])
  }
  conn.sendEvent(ti.id, InterfaceName.ZwpTextInputV3, ZwpTextInputV3Event.Done, [ti.commitSerial])
  return true
}
