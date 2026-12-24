extends SceneTree

## Headless test for the playtest reservation (core/mcp_reservation.gd).
##
##   & "<godot.exe>" --headless --path "<project-with-addon>" \
##       --script "res://addons/godot_mcp/test/reservation_headless_test.gd"
##
## Exit code 0 = all checks passed, 1 = at least one failed.

const Reservation := preload("res://addons/godot_mcp/core/mcp_reservation.gd")
const CommandRouter := preload("res://addons/godot_mcp/command_router.gd")

var _count := 0
var _failures := 0


func _initialize() -> void:
	var ttl := Reservation.TTL_MSEC
	var r := Reservation.new()
	_check("nothing is blocked before a run", r.blocked_reason("b", "stop_project", true, 0) == "")

	r.note_command("a", "agent A", "run_project", false, 0)
	_check("a failed run reserves nothing", r.blocked_reason("b", "stop_project", true, 0) == "")

	r.note_command("a", "agent A", "run_project", true, 1000)
	_check("the holder is not blocked", r.blocked_reason("a", "stop_project", true, 1000) == "")
	for command in ["stop_project", "run_project", "restart_editor", "game_time_step", "exec_run",
			"execute_input_sequence", "open_scene", "a_command_added_later"]:
		_check("another client may not %s" % command, r.blocked_reason("b", command, true, 2000) != "")
	_check("the reason names the holder", "agent A" in r.blocked_reason("b", "stop_project", true, 2000))
	_check("another client may read editor state", r.blocked_reason("b", "get_editor_state", true, 2000) == "")
	_check("another client may connect", r.blocked_reason("b", "mcp_handshake", true, 2000) == "")

	r.note_command("b", "agent B", "get_editor_state", true, 50_000)
	_check("another client's reads do not extend it", r.blocked_reason("b", "stop_project", true, 1000 + ttl) == "")
	r.note_command("a", "agent A", "game_time_step", true, 60_000)
	_check("the holder's commands extend it", r.blocked_reason("b", "stop_project", true, 1000 + ttl) != "")
	r.note_command("a", "agent A", "heartbeat", true, 100_000)
	_check("heartbeats do not extend it", r.blocked_reason("b", "stop_project", true, 60_000 + ttl) == "")

	r.note_command("b", "agent B", "run_project", true, 200_000)
	_check("a run after expiry moves it", r.blocked_reason("a", "game_time_step", true, 200_001) != "")
	_check("it ends when the game stops", r.blocked_reason("a", "run_project", false, 200_002) == "")
	_check("and does not come back with the next game", r.blocked_reason("a", "stop_project", true, 200_003) == "")

	# A typo in the open list would block a harmless command unnoticed.
	var router := CommandRouter.new()
	router.setup(null)
	for command in Reservation.OPEN_COMMANDS:
		_check("%s is a real command" % command, router._commands.has(command))

	print("1..%d" % _count)
	if _failures == 0:
		print("ALL PASS — %d checks" % _count)
	else:
		printerr("FAILED — %d/%d checks failed" % [_failures, _count])
	quit(1 if _failures > 0 else 0)


func _check(label: String, ok: bool) -> void:
	_count += 1
	if not ok:
		_failures += 1
	print("%s %d - %s" % ["ok" if ok else "not ok", _count, label])
