@tool
extends RefCounted
class_name MCPReservation

## Keeps one agent's playtest safe from the others.
##
## Clients take turns on the connection, so without this one agent could stop,
## restart or steer the game another is testing. Running the project reserves
## the editor for that client until the game stops, or until it has sent no
## command for TTL_MSEC. Others can still read editor and project data.

const TTL_MSEC := 120_000

## Servers from before client ids. They hold their connection for good, so two
## of them never compete.
const LEGACY_ID := "legacy"
const LEGACY_LABEL := "an older godot-mcp server"
const MAX_LABEL_LENGTH := 100

## Commands anyone may send at any time. A new command is blocked until it is
## listed here, so forgetting one is safe.
const OPEN_COMMANDS: Array[String] = [
	"mcp_handshake", "heartbeat",
	"get_editor_state", "get_selected_nodes", "get_log_messages", "get_game_output", "get_stack_trace",
	"capture_editor_screenshot",
	"get_project_info", "get_project_settings", "get_project_staleness",
	"get_scene_tree", "get_node_properties", "get_resource_info",
	"get_spatial_info", "get_scene_bounds",
	"list_animation_players", "get_animation_player_info", "get_animation_details",
	"get_track_keyframes",
	"list_tilemap_layers", "get_tilemap_layer_info", "get_tileset_info",
	"get_used_cells", "get_cell", "get_cells_in_region", "convert_coords",
	"list_gridmaps", "get_gridmap_info", "get_meshlib_info", "get_gridmap_used_cells",
	"get_gridmap_cell", "get_cells_by_item",
]

var _holder_id := ""
var _holder_label := ""
var _last_active_msec := 0


## Returns why `client_id` may not send `command` now, or "" if it may.
func blocked_reason(client_id: String, command: String, playing: bool, now_msec: int) -> String:
	if not playing:
		_holder_id = ""
	if _holder_id.is_empty() or client_id == _holder_id or command in OPEN_COMMANDS:
		return ""
	var idle := now_msec - _last_active_msec
	if idle >= TTL_MSEC:
		return ""
	return ("The editor is reserved by %s, which is playtesting (last command %ds ago). " % [_holder_label, idle / 1000]
		+ "It is free once that game stops, or after %ds without a command from it. " % (TTL_MSEC / 1000)
		+ "Until then you can still read editor and project data. Do not stop that game or its processes; try again later.")


## Called when `client_id` finishes a command: a run takes the reservation, and
## anything else keeps the holder's alive.
func note_command(client_id: String, client_label: String, command: String, succeeded: bool, now_msec: int) -> void:
	if command == "run_project" and succeeded:
		_holder_id = client_id
		_holder_label = client_label.left(MAX_LABEL_LENGTH)
	if client_id == _holder_id and command != "heartbeat":
		_last_active_msec = now_msec
