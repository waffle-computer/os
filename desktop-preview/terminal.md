# Desktop preview terminal

## Prior art

[Ghostty's line editor](https://www.npmjs.com/package/@ghostty-webgpu/line-editor) supplies local editing and history. [Fastfetch](https://github.com/fastfetch-cli/fastfetch/wiki/Logo-options) can put a logo next to text using terminal cells. [ansi-img](https://github.com/panzi/ansi-img) and [termglyph](https://github.com/Sabbat-cloud/termglyph) pair two pixels in one Unicode block. Use that approach for the existing Waffle PNG. The browser already decodes the image, so the preview needs neither a native image converter nor [terminal-image](https://github.com/sindresorhus/terminal-image)'s Node dependencies.

## Ownership

The previous preview laid out commands, output and an input as separate HTML elements. They had different font weights, line heights and margins. Give every row to the existing Waffle terminal instead. Its prepared view opens before a boot, shares the page's emulator, measures the font and owns input, scrolling and selection. The desktop supplies the same appearance updates as it would for a booted terminal.

The preview supplies the example commands, their output and the two history shortcuts. It can reprint examples to fit the current columns and reflect the current layout and theme. The line editor owns the draft and history. Closing a window retires its read, detaches its appearance and disposes its view, including when opening finishes late.

## Threat model and non-goals

Only the bundled icon, validated theme values and fixture formatting supply terminal controls. The editor strips escape characters from typed and pasted text before display. Waffle disables terminal clipboard writes. The preview starts no shell or kernel, runs no entered program and persists no input. A booted desktop supplies its own terminal client.

## Delivery and checks

First align the existing rows with the reference. Then replace the HTML transcript and input with Ghostty in the preview entry alone. Check the pixel grid, row pitch, keyboard focus, history, touch input, changes to the font and theme, window resizing and disposal in Chromium and WebKit. Check the rendered screen through Ghostty's accessibility mirror. No renderer or window manager hot path changes.
