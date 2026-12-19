/**
 * What X.Org's `keysymdef.h` has for keys that type nothing, and for the keypad. A keymap may name no
 * others: libxkbcommon leaves a key without a symbol if it does not know the name.
 */
const NAMES = `
  BackSpace Tab Linefeed Clear Return Pause Scroll_Lock Sys_Req Escape Delete Multi_key Hiragana
  Home Left Up Right Down Prior Page_Up Next Page_Down End Begin Select Print Execute Insert Undo
  Redo Menu Find Cancel Help Break ISO_Group_Shift Num_Lock KP_Space KP_Tab KP_Enter KP_F1 KP_F2
  KP_F3 KP_F4 KP_Home KP_Left KP_Up KP_Right KP_Down KP_Prior KP_Page_Up KP_Next KP_Page_Down
  KP_End KP_Begin KP_Insert KP_Delete KP_Equal KP_Multiply KP_Add KP_Separator KP_Subtract
  KP_Decimal KP_Divide KP_0 KP_1 KP_2 KP_3 KP_4 KP_5 KP_6 KP_7 KP_8 KP_9 F1 F2 F3 F4 F5 F6 F7 F8
  F9 F10 F11 F12 F13 F14 F15 F16 F17 F18 F19 F20 F21 F22 F23 F24 F25 F26 F27 F28 F29 F30 F31 F32
  F33 F34 F35 Shift_L Shift_R Control_L Control_R Caps_Lock Shift_Lock Meta_L Meta_R Alt_L Alt_R
  Super_L Super_R Hyper_L Hyper_R ISO_Lock ISO_Level2_Latch ISO_Level3_Shift ISO_Level3_Latch
  ISO_Level3_Lock ISO_Group_Latch ISO_Group_Lock ISO_Next_Group ISO_Next_Group_Lock ISO_Prev_Group
  ISO_Prev_Group_Lock ISO_First_Group ISO_First_Group_Lock ISO_Last_Group ISO_Last_Group_Lock
  ISO_Level5_Shift ISO_Level5_Latch ISO_Level5_Lock ISO_Left_Tab ISO_Enter
`
const NAMED = new Set(NAMES.trim().split(/\s+/))
/** A Unicode character is named by its number. */
const CHARACTER = /^U[0-9A-F]{4,6}$/
const NO_SYMBOL = 'NoSymbol'

export function isKeysymName(name: string): boolean {
  return name === NO_SYMBOL || NAMED.has(name) || CHARACTER.test(name)
}
