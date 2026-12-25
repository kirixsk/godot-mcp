@tool
class_name MCPBaseCommand
extends RefCounted

var _plugin: EditorPlugin


func setup(plugin: EditorPlugin) -> void:
	_plugin = plugin


func get_commands() -> Dictionary:
	return {}


func _success(result: Dictionary) -> Dictionary:
	return MCPUtils.success(result)


func _error(code: String, message: String) -> Dictionary:
	return MCPUtils.error(code, message)


func _get_node(path: String) -> Node:
	return MCPUtils.get_node_from_path(path)


func _serialize_value(value: Variant) -> Variant:
	return MCPUtils.serialize_value(value)


func _require_scene_open() -> Dictionary:
	var root := EditorInterface.get_edited_scene_root()
	if not root:
		return _error("NO_SCENE", "No scene is currently open")
	return {}

## Sends a request to the running game and waits for its answer. Returns the
## answer, or an error result.
func _ask_game(msg_type: String, params: Dictionary, timeout_sec: float) -> Dictionary:
	if not EditorInterface.is_playing_scene():
		return _error("NOT_RUNNING", "No game is currently running")
	var debugger_plugin = _plugin.get_debugger_plugin() if _plugin else null
	if debugger_plugin == null or not debugger_plugin.send_game_message(msg_type, [params]):
		return _error("NO_SESSION", "No active debug session")
	var start := Time.get_ticks_msec()
	while not debugger_plugin.has_response(msg_type):
		await Engine.get_main_loop().process_frame
		if not debugger_plugin.has_active_session():
			return _error("GAME_EXITED", "The game exited while waiting for %s (stopped, quit, or crashed)" % msg_type)
		if (Time.get_ticks_msec() - start) / 1000.0 > timeout_sec:
			debugger_plugin.clear_response(msg_type)
			return _error("TIMEOUT", "Timed out waiting for the game to answer %s" % msg_type)
	var response: Dictionary = debugger_plugin.get_response(msg_type)
	debugger_plugin.clear_response(msg_type)
	if response.has("error"):
		return _error("GAME_ERROR", str(response["error"]))
	return _success(response)
