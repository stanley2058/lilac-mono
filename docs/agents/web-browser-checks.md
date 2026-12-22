# Browser checks for the web app

Default headless Chrome differs from the user's desktop browser in two ways that change what you see.

## Hover

Headless Chrome reports `hover: none`, so it shows the touch-only controls. For desktop screenshots, start it with:

```sh
--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4
```

`agent-browser --args` splits on commas and breaks this flag. Start Chrome yourself with `--remote-debugging-port`
and attach with `agent-browser --cdp <port>`.

## Scrolling and repaint

Headless Chrome gives every scroller its own compositor layer. A desktop browser can keep a transparent scroller in
the parent layer to preserve subpixel text, so scroll jank there does not show in headless Chrome. For any scroll or
repaint measurement, add:

```sh
--disable-prefer-compositing-to-lcd-text --enable-lcd-text
```

To confirm which case you have, look for `OverflowScrolling` in the CDP result of `LayerTree.compositingReasons`.
