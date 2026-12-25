# Input Tools

Input injection for testing running games: named actions, joypad buttons, analog axes and stick vectors, raw keyboard keys with modifier combos, relative mouse-look, mouse clicks and drags, and text typing

## Tools

- [godot_input](#godot_input)

---

## godot_input

Inject input into a running Godot game for testing: named actions (with analog strength), joypad buttons, analog axes, stick vectors, raw keyboard keys (with modifier combos), relative mouse-look, and mouse clicks, moves, scrolls and drags at a viewport position. Use get_map to discover available input actions and their bindings, sequence to execute inputs with precise timing (optionally with an effect probe that proves the inputs changed game state), type_text to type into UI elements, or mouse_click / mouse_move / mouse_scroll / mouse_drag to use the mouse.

### Actions

#### `get_map`

List available input actions from the project Input Map

*No parameters.*

#### `sequence`

Execute an input timeline. While the game runs at real speed, keep tightly-timed inputs in ONE call — e.g. the run-starting menu press AND the gameplay that follows — because seconds of uncontrolled game time pass between two separate tool calls. For a window longer than one call can hold, drive input through godot_game_time step instead.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `inputs` | array | Yes | Array of inputs to execute. Each entry is one of: a named ACTION (action_name, optional analog strength), a joypad BUTTON (joy_button), an analog AXIS hold (axis + value), a STICK vector (stick + x/y), a raw KEY (key, e.g. "ctrl+s"), or relative mouse LOOK (look: [dx, dy]) — mix freely on one timeline. Joypad events drive bound actions (with real deadzone math), raw _input handlers, and the polled Input singletons (get_joy_axis / is_joy_button_pressed); key events likewise drive bound actions, _input/_unhandled_input, and Input.is_key_pressed; look events deliver InputEventMouseMotion.relative to _input/_unhandled_input for FPS-camera code (duration_ms >= 16 distributes the delta as a smooth sweep). No physical pad, keyboard, or mouse is needed. Limitation: Input.get_connected_joypads() never reports a virtual pad, so games that gate controller mode on pad DETECTION cannot be switched into it. |
| `report` | string[] | No | Optional effect probe: GDScript expressions evaluated once before the first input and again after the last, to prove the inputs actually changed something (vs. falling into the void — player dead, UI focus elsewhere, wrong action). Reference autoloads by name (e.g. "G.shots", "G.wave") plus `tree`/`root` (e.g. "tree.get_nodes_in_group('enemies').size()") and the engine singletons (Engine, Time, Performance, AudioServer, Input, DisplayServer, OS), same context as godot_game_time step_until. Each expression returns {before, after, changed}; the result also carries any_changed. Expressions do NOT short-circuit; a parse error rejects the call, while an expression that fails to evaluate reads as { error: message } on that side of the diff. The after-reading is sampled a couple frames past the final input, so only near-immediate effects register — for slower effects use godot_game_time or runtime_state watch. |
| `screenshot_at_ms` | integer[] | No | Optional: millisecond offsets (from sequence start) at which to capture a lossless PNG frame DURING the real-time run. The bridge owns the sequence clock, so it grabs each frame at the right moment and returns them with the result — letting you catch transient visuals (muzzle flashes, explosions, kill banners) that fade long before a separate screenshot call could land. Up to 8 frames, each returned as an image labeled with its actual offset; an offset (like the whole sequence) must fall within the 40000ms single-call window. COST: each frame is a SEPARATE image that persists in context every following turn and never decays; cost scales with resolution (~1 visual token per 28x28px patch), independent of format. Use multi-frame ONLY for transient/animated visuals — a static layout needs exactly ONE frame. Prefer a few frames at a modest screenshot_max_width over many large ones; for frozen/precise inspection use godot_game_time step + screenshot_game instead. |
| `screenshot_max_width` | integer | No | Max width in px for captured frames (default 640). Resolution is the real cost lever (~1 visual token per 28x28px patch; a 640px frame ≈ 300 tokens). 640 catches transient visuals cheaply; raise it when you need to READ text/detail in the frame, lower it only for pure motion where legibility does not matter. |

#### `type_text`

Type text into the focused UI element

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `text` | string | Yes | Text to type |
| `delay_ms` | integer | No | Delay between keystrokes in milliseconds (default 50) |
| `submit` | boolean | No | Press Enter after typing to submit (for LineEdit text_submitted) |

#### `mouse_click`

Click at a viewport position. The game must not be frozen.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `x` | number | Yes | X in viewport pixels, as in Control global positions. A position read off a screenshot must be scaled: screenshots are usually narrower than the viewport, whose size every mouse action reports. |
| `y` | number | Yes | Y in viewport pixels. |
| `button` | `left`, `right`, `middle` | No | Mouse button (default left) |
| `move_pointer` | boolean | No | Also move the real mouse pointer (default false). Needed only for game code that POLLS the cursor (get_mouse_position / get_global_mouse_position); UI controls and event.position work without it. It takes the pointer away from the person using this computer, so set it only when the result says the polled position did not match and the game reads it. |

#### `mouse_move`

Move the mouse to a viewport position without clicking, for hover states and tooltips.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `x` | number | Yes | X in viewport pixels, as in Control global positions. A position read off a screenshot must be scaled: screenshots are usually narrower than the viewport, whose size every mouse action reports. |
| `y` | number | Yes | Y in viewport pixels. |
| `move_pointer` | boolean | No | Also move the real mouse pointer (default false). Needed only for game code that POLLS the cursor (get_mouse_position / get_global_mouse_position); UI controls and event.position work without it. It takes the pointer away from the person using this computer, so set it only when the result says the polled position did not match and the game reads it. |

#### `mouse_scroll`

Turn the wheel at a viewport position.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `x` | number | Yes | X in viewport pixels, as in Control global positions. A position read off a screenshot must be scaled: screenshots are usually narrower than the viewport, whose size every mouse action reports. |
| `y` | number | Yes | Y in viewport pixels. |
| `direction` | `up`, `down` | No | Wheel direction (default down) |
| `clicks` | integer | No | Wheel notches (default 1) |
| `move_pointer` | boolean | No | Also move the real mouse pointer (default false). Needed only for game code that POLLS the cursor (get_mouse_position / get_global_mouse_position); UI controls and event.position work without it. It takes the pointer away from the person using this computer, so set it only when the result says the polled position did not match and the game reads it. |

#### `mouse_drag`

Press at (x, y), move to (to_x, to_y) with the button held, and release there.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `x` | number | Yes | X in viewport pixels, as in Control global positions. A position read off a screenshot must be scaled: screenshots are usually narrower than the viewport, whose size every mouse action reports. |
| `y` | number | Yes | Y in viewport pixels. |
| `to_x` | number | Yes | X where the button is released, in viewport pixels |
| `to_y` | number | Yes | Y where the button is released, in viewport pixels |
| `button` | `left`, `right`, `middle` | No | Mouse button (default left) |
| `duration_ms` | integer | No | How long the drag takes (default 200) |
| `steps` | integer | No | Motion events along the way (default 10) |
| `move_pointer` | boolean | No | Also move the real mouse pointer (default false). Needed only for game code that POLLS the cursor (get_mouse_position / get_global_mouse_position); UI controls and event.position work without it. It takes the pointer away from the person using this computer, so set it only when the result says the polled position did not match and the game reads it. |

### Examples

```json
// get_map
{
  "action": "get_map"
}
```

```json
// sequence
{
  "action": "sequence",
  "inputs": [
    {
      "action_name": "example"
    }
  ]
}
```

```json
// type_text
{
  "action": "type_text",
  "text": "example"
}
```

*4 more actions available: `mouse_click`, `mouse_move`, `mouse_scroll`, `mouse_drag`*

---

