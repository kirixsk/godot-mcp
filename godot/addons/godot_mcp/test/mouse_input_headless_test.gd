extends SceneTree
## Checks game_bridge/mouse_input.gd: events land on the requested viewport point
## under a stretched window, buttons are always released, bad requests are refused.
##   godot --headless --path "<project>" --script "res://addons/godot_mcp/test/mouse_input_headless_test.gd"

const MouseInput := preload("../game_bridge/mouse_input.gd")

var _failures := 0
var _count := 0
var _replies: Array[Dictionary] = []


class Recorder extends Control:
	var events: Array[InputEvent] = []
	func _input(event: InputEvent) -> void:
		if event is InputEventMouse:
			events.append(event)
	func buttons(pressed: bool) -> Array:
		return events.filter(func(e): return e is InputEventMouseButton and e.pressed == pressed)


func _initialize() -> void:
	_run()


func _check(label: String, ok: bool, detail: Variant = "") -> void:
	_count += 1
	if not ok:
		_failures += 1
	print("%s %s %s" % ["ok  " if ok else "FAIL", label, "" if ok else str(detail)])


func _do(mouse: MouseInput, params: Dictionary) -> Dictionary:
	_replies.clear()
	mouse.start(params, root, func(r): _replies.append(r))
	var deadline := Time.get_ticks_msec() + 5000
	while mouse.is_active() and Time.get_ticks_msec() < deadline:
		await process_frame
		mouse.process()
	return _replies[0] if _replies.size() == 1 else {"replies": _replies.size()}


func _run() -> void:
	await process_frame
	root.content_scale_mode = Window.CONTENT_SCALE_MODE_CANVAS_ITEMS
	root.content_scale_aspect = Window.CONTENT_SCALE_ASPECT_KEEP
	root.content_scale_size = Vector2i(640, 480)
	root.size = Vector2i(1600, 900)  # scaled, and letterboxed at the sides
	var rec := Recorder.new()
	rec.mouse_filter = Control.MOUSE_FILTER_IGNORE
	root.add_child(rec)
	var clicked := [0]
	var control := Button.new()
	control.position = Vector2(100, 100)
	control.size = Vector2(80, 40)
	control.pressed.connect(func(): clicked[0] += 1)
	root.add_child(control)
	await process_frame
	_check("the test window is stretched", not root.get_final_transform().is_equal_approx(Transform2D.IDENTITY))

	var mouse := MouseInput.new()
	var r: Dictionary = await _do(mouse, {"kind": "click", "x": 140, "y": 120})
	_check("click answers once", r.get("completed", false), r)
	_check("click presses the button under it", clicked[0] == 1, clicked)
	_check("click lands on the point", rec.buttons(true).size() == 1 and rec.buttons(true)[0].position.distance_to(Vector2(140, 120)) < 0.1, rec.events)
	_check("click releases", rec.buttons(false).size() == 1 and not Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT))
	_check("reports the viewport size", r.get("viewport_size") == [640, 480], r)

	rec.events.clear()
	await _do(mouse, {"kind": "scroll", "x": 50, "y": 60, "direction": "up", "clicks": 3})
	_check("scroll sends every notch", rec.buttons(true).size() == 3 and rec.buttons(true)[0].button_index == MOUSE_BUTTON_WHEEL_UP, rec.events)

	rec.events.clear()
	await _do(mouse, {"kind": "drag", "x": 10, "y": 10, "to_x": 110, "to_y": 60, "steps": 5, "duration_ms": 0, "button": "right"})
	var moves := rec.events.filter(func(e): return e is InputEventMouseMotion and e.button_mask == MOUSE_BUTTON_MASK_RIGHT)
	_check("drag shows every step with the button held", moves.size() == 5, moves)
	_check("drag releases at the end", rec.buttons(false).size() == 1 and rec.buttons(false)[0].position.distance_to(Vector2(110, 60)) < 0.1, rec.events)

	rec.events.clear()
	r = await _do(mouse, {"kind": "click", "x": 9999, "y": 5})
	_check("a point outside is refused without events", r.has("error") and rec.events.is_empty(), r)
	r = await _do(mouse, {"kind": "click", "x": 5, "y": 5, "button": "side"})
	_check("an unknown button is refused", r.has("error"), r)

	_replies.clear()
	mouse.start({"kind": "drag", "x": 1, "y": 1, "to_x": 90, "to_y": 90, "duration_ms": 5000}, root, func(res): _replies.append(res))
	await process_frame
	_check("the button is held during a drag", Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT))
	mouse.cancel()
	_check("cancel releases and answers once", not Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT) and _replies.size() == 1 and _replies[0].has("error"), _replies)

	print("%d checks, %d failed" % [_count, _failures])
	quit(1 if _failures else 0)
