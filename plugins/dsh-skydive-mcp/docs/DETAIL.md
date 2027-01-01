# Skydive desktop control

This bundle gives the agent a practical Windows desktop-control surface without DeskDive's Windows Graphics Capture dependency.

## Tools

- `desktop_screenshot`: captures the complete virtual desktop as PNG using GDI.
- `window_list`: lists visible windows and their bounds.
- `window_focus`: focuses a window by title substring.
- `mouse_click`: moves and clicks at screen coordinates.
- `keyboard_type`: types text into the focused window.
- `keyboard_key`: sends a key or key combination.

The tools operate the current interactive Windows session. Use screenshot and window discovery before coordinate actions. Keyboard and mouse actions can change user-visible state.
