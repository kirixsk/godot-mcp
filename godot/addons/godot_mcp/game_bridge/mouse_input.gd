extends RefCounted
## Absolute mouse input for the game bridge: click, move, scroll and drag at a
## viewport coordinate.
##
## Events alone reach everything that reads `event.position` (Controls, _input).
## Code that POLLS the cursor (get_mouse_position / get_global_mouse_position)
## reads the real OS pointer, which only warp_mouse moves. That takes the pointer
## away from whoever is using the computer, so it happens only when the caller
## asks for it with move_pointer (see docs/design/mouse-input-spike.md).
##
## A gesture spans frames, so it is a timeline drained from the bridge's _process:
## the release belongs to the frame loop and cannot be lost mid-gesture.
##
## Approach adapted from Gread/godot-mcp (commit 333c38f).

const CLICK_HOLD_MS := 50
# Frames to let the game react (hover, polled reads) before answering.
const SETTLE_FRAMES := 2
const MAX_DRAG_STEPS := 120
const MAX_SCROLL_CLICKS := 32
const BUTTONS := {
	"left": MOUSE_BUTTON_LEFT, "right": MOUSE_BUTTON_RIGHT, "middle": MOUSE_BUTTON_MIDDLE,
}
const WHEEL := {"up": MOUSE_BUTTON_WHEEL_UP, "down": MOUSE_BUTTON_WHEEL_DOWN}

var _viewport: Viewport
var _reply: Callable
var _active := false
var _move_pointer := false
var _steps: Array[Dictionary] = []
var _start_ms := 0
var _settle := 0
var _held := MOUSE_BUTTON_NONE
var _at := Vector2.ZERO  # window pixels


func is_active() -> bool:
	return _active


## Starts a gesture. `reply` gets one Dictionary, now if the request is invalid
## and otherwise when the gesture has finished.
func start(params: Dictionary, viewport: Viewport, reply: Callable) -> void:
	cancel()
	var from := Vector2(float(params.get("x", 0.0)), float(params.get("y", 0.0)))
	var to := Vector2(float(params.get("to_x", from.x)), float(params.get("to_y", from.y)))
	var area := viewport.get_visible_rect()
	for point: Vector2 in [from, to]:
		if not area.has_point(point):
			reply.call({"error": "(%s, %s) is outside the game's viewport, which covers %s to %s" % [
				point.x, point.y, area.position, area.end]})
			return
	var kind := str(params.get("kind", ""))
	var button: int = BUTTONS.get(str(params.get("button", "left")), MOUSE_BUTTON_NONE)
	if button == MOUSE_BUTTON_NONE:
		reply.call({"error": "Unknown mouse button: %s" % params.get("button")})
		return
	if not kind in ["click", "move", "scroll", "drag"]:
		reply.call({"error": "Unknown mouse action: %s" % kind})
		return

	_viewport = viewport
	_reply = reply
	_move_pointer = bool(params.get("move_pointer", false))
	_steps = []
	_settle = SETTLE_FRAMES
	_start_ms = Time.get_ticks_msec()
	_active = true

	# The root viewport undoes this transform on every incoming event, so the
	# event arrives at exactly the requested point under any stretch mode.
	# get_screen_transform() would add the window's place on the screen.
	var to_window := viewport.get_final_transform()
	var start_pos := to_window * from
	var end_pos := to_window * to
	_at = start_pos
	_move_to(start_pos)
	match kind:
		"click":
			_press(button)
			_steps.append({"time": CLICK_HOLD_MS})
		"scroll":
			var wheel: int = WHEEL.get(str(params.get("direction", "down")), MOUSE_BUTTON_WHEEL_DOWN)
			for i in clampi(int(params.get("clicks", 1)), 1, MAX_SCROLL_CLICKS):
				_send_button(wheel, true)
				_send_button(wheel, false)
		"drag":
			_press(button)
			var duration := maxi(int(params.get("duration_ms", 200)), 0)
			var count := clampi(int(params.get("steps", 10)), 1, MAX_DRAG_STEPS)
			for i in range(1, count + 1):
				_steps.append({"time": duration * i / count, "pos": start_pos.lerp(end_pos, float(i) / count)})
			_steps.append({"time": duration + CLICK_HOLD_MS})


## Drives the gesture; call once per frame.
func process() -> void:
	if not _active:
		return
	# One step per frame, so the game sees every point of a drag even when a slow
	# frame makes several due at once.
	if not _steps.is_empty():
		if Time.get_ticks_msec() - _start_ms < int(_steps[0]["time"]):
			return
		var step: Dictionary = _steps.pop_front()
		if step.has("pos"):
			_move_to(step["pos"])
		else:
			_release()
		return
	if _settle > 0:
		_settle -= 1
		return
	_finish({"completed": true})


## Ends a running gesture early. The button is always released.
func cancel() -> void:
	if not _active:
		return
	_release()
	Input.flush_buffered_events()
	_finish({"error": "The mouse action was interrupted before it finished"})


func _finish(result: Dictionary) -> void:
	_active = false
	_steps = []
	if is_instance_valid(_viewport) and not result.has("error"):
		var target := _viewport.get_final_transform().affine_inverse() * _at
		var polled := _viewport.get_mouse_position()
		var size := _viewport.get_visible_rect().size
		result["viewport_size"] = [int(size.x), int(size.y)]
		result["polled_position"] = [polled.x, polled.y]
		result["polled_matches"] = polled.distance_to(target) <= 2.0
	var reply := _reply
	_reply = Callable()
	reply.call(result)


func _move_to(pos: Vector2) -> void:
	if _move_pointer:
		_viewport.get_window().warp_mouse(pos)
	var motion := InputEventMouseMotion.new()
	motion.position = pos
	motion.global_position = pos
	motion.relative = pos - _at
	motion.screen_relative = pos - _at
	motion.button_mask = _mask(_held)
	_at = pos
	Input.parse_input_event(motion)


func _press(button: int) -> void:
	_held = button as MouseButton
	_send_button(button, true)


func _release() -> void:
	if _held == MOUSE_BUTTON_NONE:
		return
	var button := _held
	_held = MOUSE_BUTTON_NONE
	_send_button(button, false)


func _send_button(button: int, pressed: bool) -> void:
	var event := InputEventMouseButton.new()
	event.button_index = button as MouseButton
	event.pressed = pressed
	event.factor = 1.0
	event.button_mask = _mask(button) if pressed else 0
	event.position = _at
	event.global_position = _at
	Input.parse_input_event(event)


static func _mask(button: int) -> int:
	return 0 if button == MOUSE_BUTTON_NONE else 1 << (button - 1)
