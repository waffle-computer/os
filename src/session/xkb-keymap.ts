// Prebuilt US QWERTY evdev XKB v1 keymap served over wl_keyboard.keymap.
// Modifier map indices match XkbModBit (Shift=0, Lock=1, Control=2, Mod1=3, Mod2=4, Mod4=6).
export const US_XKB_KEYMAP_TEXT = `xkb_keymap {
xkb_keycodes "evdev" {
\tminimum = 8;
\tmaximum = 255;
\t<ESC>  = 9;
\t<AE01> = 10; <AE02> = 11; <AE03> = 12; <AE04> = 13; <AE05> = 14;
\t<AE06> = 15; <AE07> = 16; <AE08> = 17; <AE09> = 18; <AE10> = 19;
\t<AE11> = 20; <AE12> = 21; <BKSP> = 22; <TAB>  = 23;
\t<AD01> = 24; <AD02> = 25; <AD03> = 26; <AD04> = 27; <AD05> = 28;
\t<AD06> = 29; <AD07> = 30; <AD08> = 31; <AD09> = 32; <AD10> = 33;
\t<AD11> = 34; <AD12> = 35; <RTRN> = 36; <LCTL> = 37;
\t<AC01> = 38; <AC02> = 39; <AC03> = 40; <AC04> = 41; <AC05> = 42;
\t<AC06> = 43; <AC07> = 44; <AC08> = 45; <AC09> = 46; <AC10> = 47;
\t<AC11> = 48; <TLDE> = 49; <LFSH> = 50; <BKSL> = 51;
\t<AB01> = 52; <AB02> = 53; <AB03> = 54; <AB04> = 55; <AB05> = 56;
\t<AB06> = 57; <AB07> = 58; <AB08> = 59; <AB09> = 60; <AB10> = 61;
\t<RTSH> = 62; <KPMU> = 63; <LALT> = 64; <SPCE> = 65; <CAPS> = 66;
\t<FK01> = 67; <FK02> = 68; <FK03> = 69; <FK04> = 70; <FK05> = 71;
\t<FK06> = 72; <FK07> = 73; <FK08> = 74; <FK09> = 75; <FK10> = 76;
\t<NMLK> = 77; <SCLK> = 78;
\t<FK11> = 95; <FK12> = 96;
\t<KPEN> = 104; <RCTL> = 105; <KPDV> = 106; <RALT> = 108;
\t<HOME> = 110; <UP>   = 111; <PGUP> = 112; <LEFT> = 113; <RGHT> = 114;
\t<END>  = 115; <DOWN> = 116; <PGDN> = 117; <INS>  = 118; <DELE> = 119;
\t<LWIN> = 133; <RWIN> = 134;
};
xkb_types "basic" {
\tvirtual_modifiers NumLock,Alt,Super;
\ttype "ONE_LEVEL" {
\t\tmodifiers = none;
\t\tlevel_name[Level1] = "Any";
\t};
\ttype "TWO_LEVEL" {
\t\tmodifiers = Shift;
\t\tmap[Shift] = Level2;
\t\tlevel_name[Level1] = "Base";
\t\tlevel_name[Level2] = "Shift";
\t};
\ttype "ALPHABETIC" {
\t\tmodifiers = Shift+Lock;
\t\tmap[Shift] = Level2;
\t\tmap[Lock] = Level2;
\t\tlevel_name[Level1] = "Base";
\t\tlevel_name[Level2] = "Caps";
\t};
};
xkb_compatibility "basic" {
\tvirtual_modifiers NumLock,Alt,Super;
\tinterpret.useModMapMods = AnyLevel;
\tinterpret Shift_L+AnyOf(all) { action = SetMods(modifiers=Shift); };
\tinterpret Shift_R+AnyOf(all) { action = SetMods(modifiers=Shift); };
\tinterpret Caps_Lock+AnyOf(all) { action = LockMods(modifiers=Lock); };
\tinterpret Control_L+AnyOf(all) { action = SetMods(modifiers=Control); };
\tinterpret Control_R+AnyOf(all) { action = SetMods(modifiers=Control); };
\tinterpret Alt_L+AnyOf(all) { action = SetMods(modifiers=Mod1); };
\tinterpret Alt_R+AnyOf(all) { action = SetMods(modifiers=Mod1); };
\tinterpret Num_Lock+AnyOf(all) { action = LockMods(modifiers=Mod2); };
\tinterpret Super_L+AnyOf(all) { action = SetMods(modifiers=Mod4); };
\tinterpret Super_R+AnyOf(all) { action = SetMods(modifiers=Mod4); };
};
xkb_symbols "pc+us" {
\tname[group1]="English (US)";
\tkey <ESC>  { [ Escape ] };
\tkey <AE01> { [ 1, exclam ] };
\tkey <AE02> { [ 2, at ] };
\tkey <AE03> { [ 3, numbersign ] };
\tkey <AE04> { [ 4, dollar ] };
\tkey <AE05> { [ 5, percent ] };
\tkey <AE06> { [ 6, asciicircum ] };
\tkey <AE07> { [ 7, ampersand ] };
\tkey <AE08> { [ 8, asterisk ] };
\tkey <AE09> { [ 9, parenleft ] };
\tkey <AE10> { [ 0, parenright ] };
\tkey <AE11> { [ minus, underscore ] };
\tkey <AE12> { [ equal, plus ] };
\tkey <BKSP> { [ BackSpace ] };
\tkey <TAB>  { [ Tab, ISO_Left_Tab ] };
\tkey <AD01> { [ q, Q ] };
\tkey <AD02> { [ w, W ] };
\tkey <AD03> { [ e, E ] };
\tkey <AD04> { [ r, R ] };
\tkey <AD05> { [ t, T ] };
\tkey <AD06> { [ y, Y ] };
\tkey <AD07> { [ u, U ] };
\tkey <AD08> { [ i, I ] };
\tkey <AD09> { [ o, O ] };
\tkey <AD10> { [ p, P ] };
\tkey <AD11> { [ bracketleft, braceleft ] };
\tkey <AD12> { [ bracketright, braceright ] };
\tkey <RTRN> { [ Return ] };
\tkey <LCTL> { [ Control_L ] };
\tkey <AC01> { [ a, A ] };
\tkey <AC02> { [ s, S ] };
\tkey <AC03> { [ d, D ] };
\tkey <AC04> { [ f, F ] };
\tkey <AC05> { [ g, G ] };
\tkey <AC06> { [ h, H ] };
\tkey <AC07> { [ j, J ] };
\tkey <AC08> { [ k, K ] };
\tkey <AC09> { [ l, L ] };
\tkey <AC10> { [ semicolon, colon ] };
\tkey <AC11> { [ apostrophe, quotedbl ] };
\tkey <TLDE> { [ grave, asciitilde ] };
\tkey <LFSH> { [ Shift_L ] };
\tkey <BKSL> { [ backslash, bar ] };
\tkey <AB01> { [ z, Z ] };
\tkey <AB02> { [ x, X ] };
\tkey <AB03> { [ c, C ] };
\tkey <AB04> { [ v, V ] };
\tkey <AB05> { [ b, B ] };
\tkey <AB06> { [ n, N ] };
\tkey <AB07> { [ m, M ] };
\tkey <AB08> { [ comma, less ] };
\tkey <AB09> { [ period, greater ] };
\tkey <AB10> { [ slash, question ] };
\tkey <RTSH> { [ Shift_R ] };
\tkey <KPMU> { [ KP_Multiply ] };
\tkey <LALT> { [ Alt_L ] };
\tkey <SPCE> { [ space ] };
\tkey <CAPS> { [ Caps_Lock ] };
\tkey <FK01> { [ F1 ] };
\tkey <FK02> { [ F2 ] };
\tkey <FK03> { [ F3 ] };
\tkey <FK04> { [ F4 ] };
\tkey <FK05> { [ F5 ] };
\tkey <FK06> { [ F6 ] };
\tkey <FK07> { [ F7 ] };
\tkey <FK08> { [ F8 ] };
\tkey <FK09> { [ F9 ] };
\tkey <FK10> { [ F10 ] };
\tkey <NMLK> { [ Num_Lock ] };
\tkey <SCLK> { [ Scroll_Lock ] };
\tkey <FK11> { [ F11 ] };
\tkey <FK12> { [ F12 ] };
\tkey <KPEN> { [ KP_Enter ] };
\tkey <RCTL> { [ Control_R ] };
\tkey <KPDV> { [ KP_Divide ] };
\tkey <RALT> { [ Alt_R ] };
\tkey <HOME> { [ Home ] };
\tkey <UP>   { [ Up ] };
\tkey <PGUP> { [ Prior ] };
\tkey <LEFT> { [ Left ] };
\tkey <RGHT> { [ Right ] };
\tkey <END>  { [ End ] };
\tkey <DOWN> { [ Down ] };
\tkey <PGDN> { [ Next ] };
\tkey <INS>  { [ Insert ] };
\tkey <DELE> { [ Delete ] };
\tkey <LWIN> { [ Super_L ] };
\tkey <RWIN> { [ Super_R ] };
\tmodifier_map Shift { <LFSH>, <RTSH> };
\tmodifier_map Lock { <CAPS> };
\tmodifier_map Control { <LCTL>, <RCTL> };
\tmodifier_map Mod1 { <LALT>, <RALT> };
\tmodifier_map Mod2 { <NMLK> };
\tmodifier_map Mod4 { <LWIN>, <RWIN> };
};
};
`

export function buildUsXkbKeymapBytes(): Uint8Array {
  const encoded = new TextEncoder().encode(US_XKB_KEYMAP_TEXT)
  const nulTerminated = new Uint8Array(encoded.byteLength + 1)
  nulTerminated.set(encoded, 0)
  return nulTerminated
}
