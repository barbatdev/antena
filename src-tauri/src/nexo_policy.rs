#[cfg(any(windows, test))]
use serde_json::Value;

pub fn hub_menu_items() -> &'static [(&'static str, &'static str)] {
    &[
        ("open", "Abrir el panel"),
        ("prompter", "Abrir el prompter"),
        ("dock", "Abrir el dock"),
        ("browser", "Abrir en el navegador"),
    ]
}

#[derive(Debug, PartialEq, Eq)]
pub enum TrayAction {
    Open,
    Prompter,
    Dock,
    Browser,
    Stream,
    Record,
    Quit,
}

/// Widget icon of a Nexo hub item, mapped to the plugin's `MenuIcon` on Windows.
#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HubIcon {
    Open,
    Note,
    Play,
    Stop,
    Record,
}

/// One Nexo hub item. Ids are persisted by Nexo (disabled ids): never rename a shipped id.
#[cfg(any(windows, test))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HubItem {
    pub id: &'static str,
    pub label: &'static str,
    pub enabled: bool,
    pub icon: HubIcon,
    pub group: &'static str,
}

/// Confirmed stream and recording state; unknown or disconnected counts as not running.
#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LiveState {
    pub streaming: bool,
    pub recording: bool,
}

/// Everything the hub menu depends on: the stream and recording state and which hub windows exist.
#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HubState {
    pub live: LiveState,
    pub prompter_open: bool,
    pub dock_open: bool,
}

// Items stay enabled while the program is disconnected: Nexo only delivers a deferred action to an
// enabled item, and a clear failure message is better than a timeout on the Nexo side.
#[cfg(any(windows, test))]
pub fn hub_menu(state: HubState) -> Vec<HubItem> {
    const WINDOWS: &str = "Ventanas";
    const LIVE: &str = "Directo";
    let item = |id, label, icon, group| HubItem { id, label, enabled: true, icon, group };
    let icons = [HubIcon::Open, HubIcon::Note, HubIcon::Open, HubIcon::Open];
    let mut items: Vec<HubItem> = hub_menu_items().iter().zip(icons)
        .map(|(&(id, label), icon)| {
            // Only the prompter and the dock toggle: a window that is open offers to close.
            let label = match id {
                "prompter" if state.prompter_open => "Cerrar el prompter",
                "dock" if state.dock_open => "Cerrar el dock",
                _ => label,
            };
            item(id, label, icon, WINDOWS)
        })
        .collect();
    items.push(if state.live.streaming {
        item("stream", "Detener directo", HubIcon::Stop, LIVE)
    } else {
        item("stream", "Iniciar directo", HubIcon::Play, LIVE)
    });
    items.push(if state.live.recording {
        item("record", "Detener grabación", HubIcon::Stop, LIVE)
    } else {
        item("record", "Iniciar grabación", HubIcon::Record, LIVE)
    });
    items
}

/// What a hub action does to a window. Only the prompter and the dock toggle; the panel and the
/// browser always just open.
#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowToggle {
    OpenPrompter,
    ClosePrompter,
    OpenDock,
    CloseDock,
}

/// The direction follows `state`, which the caller reads from the real windows when the action runs:
/// the label the user saw may be stale.
#[cfg(any(windows, test))]
pub fn window_toggle(action: &TrayAction, state: HubState) -> Option<WindowToggle> {
    match action {
        TrayAction::Prompter => Some(if state.prompter_open { WindowToggle::ClosePrompter } else { WindowToggle::OpenPrompter }),
        TrayAction::Dock => Some(if state.dock_open { WindowToggle::CloseDock } else { WindowToggle::OpenDock }),
        _ => None,
    }
}

#[cfg(any(windows, test))]
fn connected_meld(status: &Value) -> Option<&Value> {
    status.get("meld").filter(|meld| meld.get("state").and_then(Value::as_str) == Some("conectado"))
}

#[cfg(any(windows, test))]
fn known_flag(status: &Value, field: &str, known: &str) -> Option<bool> {
    let meld = connected_meld(status)?;
    if meld.get(known).and_then(Value::as_bool) != Some(true) { return None; }
    meld.get(field).and_then(Value::as_bool)
}

/// Read the state from the `/api/status` JSON.
#[cfg(any(windows, test))]
pub fn live_state(status: &Value) -> LiveState {
    LiveState {
        streaming: known_flag(status, "streaming", "streamingKnown") == Some(true),
        recording: known_flag(status, "recording", "recordingKnown") == Some(true),
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LiveRequest {
    pub path: &'static str,
    pub body: &'static str,
    pub start: bool,
}

/// The request follows the label the user saw (the last published state); the server rejects a
/// stream request that no longer matches the confirmed state.
#[cfg(any(windows, test))]
pub fn live_request(action: &TrayAction, published: LiveState) -> Option<LiveRequest> {
    match action {
        TrayAction::Stream => Some(if published.streaming {
            LiveRequest { path: "/api/program/stream", body: r#"{"action":"stop"}"#, start: false }
        } else {
            LiveRequest { path: "/api/program/stream", body: r#"{"action":"start"}"#, start: true }
        }),
        TrayAction::Record => Some(if published.recording {
            LiveRequest { path: "/api/program/command", body: r#"{"command":"meld.stopRecordingAction"}"#, start: false }
        } else {
            LiveRequest { path: "/api/program/command", body: r#"{"command":"meld.startRecordingAction"}"#, start: true }
        }),
        _ => None,
    }
}

/// The recording command route has no state guard, so check the fresh `/api/status` first.
#[cfg(any(windows, test))]
pub fn record_conflict(start: bool, status: &Value) -> Option<&'static str> {
    match (start, known_flag(status, "recording", "recordingKnown")) {
        (true, Some(true)) => Some("Ya hay una grabación en curso."),
        (false, Some(false)) => Some("No hay ninguna grabación en curso."),
        _ => None,
    }
}

/// Max characters of a result message shown by the Nexo widget.
#[cfg(any(windows, test))]
pub const MAX_RESULT_CHARS: usize = 200;

/// Turn the raw HTTP response (or its absence) into the widget result.
#[cfg(any(windows, test))]
pub fn action_outcome(request: &LiveRequest, response: Option<&[u8]>) -> (bool, String) {
    let Some(response) = response else { return (false, "Antena no respondió a tiempo.".into()) };
    let text = String::from_utf8_lossy(response);
    let status = text.split_whitespace().nth(1).and_then(|code| code.parse::<u16>().ok());
    if status == Some(200) {
        let message = match (request.path == "/api/program/stream", request.start) {
            (true, true) => "Iniciando el directo.",
            (true, false) => "Deteniendo el directo.",
            (false, true) => "Iniciando la grabación.",
            (false, false) => "Deteniendo la grabación.",
        };
        return (true, message.into());
    }
    let error = text.split_once("\r\n\r\n")
        .and_then(|(_, body)| serde_json::from_str::<Value>(body.trim()).ok())
        .and_then(|json| json.get("error").and_then(Value::as_str).map(str::to_owned))
        .filter(|error| !error.trim().is_empty())
        .unwrap_or_else(|| "Antena no pudo completar la acción.".into());
    (false, error.chars().take(MAX_RESULT_CHARS).collect())
}

pub fn tray_action(id: &str) -> Option<TrayAction> {
    match id {
        "open" => Some(TrayAction::Open),
        "prompter" => Some(TrayAction::Prompter),
        "dock" => Some(TrayAction::Dock),
        "browser" => Some(TrayAction::Browser),
        "stream" => Some(TrayAction::Stream),
        "record" => Some(TrayAction::Record),
        "quit" => Some(TrayAction::Quit),
        _ => None,
    }
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Eq)]
pub enum QuitDecision {
    Accept,
    Refuse(&'static str),
}

#[cfg(any(windows, test))]
pub fn quit_decision(persistence: Option<&Value>) -> QuitDecision {
    let values = |field| persistence
        .and_then(|value| value.get(field))
        .and_then(Value::as_object);
    let dirty = values("dirty").is_some_and(|entries| entries.values().any(|value| value.as_bool() == Some(true)));
    let pending = values("pending").is_some_and(|entries| entries.values().any(|value| value.as_u64().is_some_and(|count| count > 0)));
    if dirty || pending {
        QuitDecision::Refuse("Hay cambios sin guardar en antena; espera a que terminen de guardarse.")
    } else {
        QuitDecision::Accept
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hub_menu_has_the_existing_items_and_excludes_hub_quit() {
        let items = hub_menu_items();
        assert_eq!(items, &[
            ("open", "Abrir el panel"),
            ("prompter", "Abrir el prompter"),
            ("dock", "Abrir el dock"),
            ("browser", "Abrir en el navegador"),
        ]);
        assert!(items.len() <= 20);
        assert!(!items.iter().any(|(id, _)| *id == "quit"));
        for (i, (id, _)) in items.iter().enumerate() {
            assert!(!items[..i].iter().any(|(previous, _)| previous == id));
        }
    }

    #[test]
    fn tray_actions_preserve_all_native_routes_and_ignore_unknown_ids() {
        for (id, expected) in [
            ("open", Some(TrayAction::Open)),
            ("prompter", Some(TrayAction::Prompter)),
            ("dock", Some(TrayAction::Dock)),
            ("browser", Some(TrayAction::Browser)),
            ("quit", Some(TrayAction::Quit)),
            ("", None),
            ("Open", None),
            ("unknown", None),
        ] {
            assert_eq!(tray_action(id), expected, "{id}");
        }
    }

    fn hub(streaming: bool, recording: bool, prompter_open: bool, dock_open: bool) -> HubState {
        HubState { live: LiveState { streaming, recording }, prompter_open, dock_open }
    }

    /// Every combination of the four flags the hub menu depends on.
    fn every_hub_state() -> Vec<HubState> {
        (0..16u8).map(|bits| hub(bits & 1 != 0, bits & 2 != 0, bits & 4 != 0, bits & 8 != 0)).collect()
    }

    fn menu_rows(state: HubState) -> Vec<(&'static str, &'static str, HubIcon, &'static str)> {
        hub_menu(state).into_iter().map(|item| (item.id, item.label, item.icon, item.group)).collect()
    }

    #[test]
    fn hub_menu_keeps_shipped_ids_and_adds_stream_and_record_with_icons_and_groups() {
        assert_eq!(menu_rows(HubState::default()), vec![
            ("open", "Abrir el panel", HubIcon::Open, "Ventanas"),
            ("prompter", "Abrir el prompter", HubIcon::Note, "Ventanas"),
            ("dock", "Abrir el dock", HubIcon::Open, "Ventanas"),
            ("browser", "Abrir en el navegador", HubIcon::Open, "Ventanas"),
            ("stream", "Iniciar directo", HubIcon::Play, "Directo"),
            ("record", "Iniciar grabación", HubIcon::Record, "Directo"),
        ]);
        for state in every_hub_state() {
            let items = hub_menu(state);
            assert!(items.len() <= 20);
            assert!(items.iter().all(|item| item.enabled && item.group.chars().count() <= 40));
            assert!(!items.iter().any(|item| item.id == "quit"));
            // shipped ids are never renamed, whatever the state
            let ids: Vec<_> = items.iter().map(|item| item.id).collect();
            assert_eq!(ids, ["open", "prompter", "dock", "browser", "stream", "record"], "{state:?}");
        }
    }

    #[test]
    fn hub_menu_switches_labels_and_icons_while_streaming_or_recording() {
        let rows = menu_rows(hub(true, true, false, false));
        assert_eq!(rows[4], ("stream", "Detener directo", HubIcon::Stop, "Directo"));
        assert_eq!(rows[5], ("record", "Detener grabación", HubIcon::Stop, "Directo"));
        let rows = menu_rows(hub(false, true, false, false));
        assert_eq!(rows[4].1, "Iniciar directo");
        assert_eq!(rows[5].1, "Detener grabación");
    }

    #[test]
    fn hub_menu_offers_to_close_only_the_window_that_is_open() {
        let rows = menu_rows(hub(false, false, true, false));
        assert_eq!(rows[1], ("prompter", "Cerrar el prompter", HubIcon::Note, "Ventanas"));
        assert_eq!(rows[2], ("dock", "Abrir el dock", HubIcon::Open, "Ventanas"));
        let rows = menu_rows(hub(false, false, false, true));
        assert_eq!(rows[1], ("prompter", "Abrir el prompter", HubIcon::Note, "Ventanas"));
        assert_eq!(rows[2], ("dock", "Cerrar el dock", HubIcon::Open, "Ventanas"));
        let rows = menu_rows(hub(false, false, true, true));
        assert_eq!(rows[1], ("prompter", "Cerrar el prompter", HubIcon::Note, "Ventanas"));
        assert_eq!(rows[2], ("dock", "Cerrar el dock", HubIcon::Open, "Ventanas"));
    }

    #[test]
    fn window_state_and_live_state_switch_labels_independently() {
        for state in every_hub_state() {
            let HubState { live: LiveState { streaming, recording }, prompter_open, dock_open } = state;
            // `open` and `browser` never change; neither do ids, icons and groups of the toggles
            let expected = vec![
                ("open", "Abrir el panel", HubIcon::Open, "Ventanas"),
                ("prompter", if prompter_open { "Cerrar el prompter" } else { "Abrir el prompter" }, HubIcon::Note, "Ventanas"),
                ("dock", if dock_open { "Cerrar el dock" } else { "Abrir el dock" }, HubIcon::Open, "Ventanas"),
                ("browser", "Abrir en el navegador", HubIcon::Open, "Ventanas"),
                if streaming { ("stream", "Detener directo", HubIcon::Stop, "Directo") } else { ("stream", "Iniciar directo", HubIcon::Play, "Directo") },
                if recording { ("record", "Detener grabación", HubIcon::Stop, "Directo") } else { ("record", "Iniciar grabación", HubIcon::Record, "Directo") },
            ];
            assert_eq!(menu_rows(state), expected, "{state:?}");
        }
    }

    #[test]
    fn window_toggle_closes_an_open_window_and_opens_a_closed_one() {
        let closed = HubState::default();
        let prompter = hub(false, false, true, false);
        let dock = hub(false, false, false, true);
        let both = hub(false, false, true, true);
        assert_eq!(window_toggle(&TrayAction::Prompter, closed), Some(WindowToggle::OpenPrompter));
        assert_eq!(window_toggle(&TrayAction::Prompter, prompter), Some(WindowToggle::ClosePrompter));
        assert_eq!(window_toggle(&TrayAction::Dock, closed), Some(WindowToggle::OpenDock));
        assert_eq!(window_toggle(&TrayAction::Dock, dock), Some(WindowToggle::CloseDock));
        // each window follows only its own state
        assert_eq!(window_toggle(&TrayAction::Prompter, dock), Some(WindowToggle::OpenPrompter));
        assert_eq!(window_toggle(&TrayAction::Dock, prompter), Some(WindowToggle::OpenDock));
        assert_eq!(window_toggle(&TrayAction::Prompter, both), Some(WindowToggle::ClosePrompter));
        assert_eq!(window_toggle(&TrayAction::Dock, both), Some(WindowToggle::CloseDock));
        // and not the stream or recording state
        let live = LiveState { streaming: true, recording: true };
        assert_eq!(window_toggle(&TrayAction::Prompter, HubState { live, ..closed }), Some(WindowToggle::OpenPrompter));
        assert_eq!(window_toggle(&TrayAction::Dock, HubState { live, ..dock }), Some(WindowToggle::CloseDock));
    }

    #[test]
    fn window_toggle_is_none_for_actions_that_never_toggle_a_window() {
        for state in every_hub_state() {
            for action in [TrayAction::Open, TrayAction::Browser, TrayAction::Stream, TrayAction::Record, TrayAction::Quit] {
                assert_eq!(window_toggle(&action, state), None, "{action:?} {state:?}");
            }
        }
    }

    #[test]
    fn the_label_offered_and_the_window_action_taken_agree() {
        for state in every_hub_state() {
            for item in hub_menu(state) {
                let toggle = window_toggle(&tray_action(item.id).expect("every hub id routes"), state);
                assert_eq!(toggle.is_some(), matches!(item.id, "prompter" | "dock"), "{} {state:?}", item.id);
                let closes = matches!(toggle, Some(WindowToggle::ClosePrompter | WindowToggle::CloseDock));
                assert_eq!(item.label.starts_with("Cerrar"), closes, "{} {state:?}", item.id);
            }
        }
    }

    #[test]
    fn new_hub_ids_route_to_live_actions() {
        assert_eq!(tray_action("stream"), Some(TrayAction::Stream));
        assert_eq!(tray_action("record"), Some(TrayAction::Record));
    }

    #[test]
    fn live_state_trusts_only_known_values_of_a_connected_program() {
        let status = |meld| json!({"meld": meld});
        assert_eq!(live_state(&status(json!({"state":"conectado","streaming":true,"streamingKnown":true,"recording":true,"recordingKnown":true}))),
            LiveState { streaming: true, recording: true });
        assert_eq!(live_state(&status(json!({"state":"conectado","streaming":true,"streamingKnown":false,"recording":true,"recordingKnown":false}))),
            LiveState::default());
        assert_eq!(live_state(&status(json!({"state":"reintentando","streaming":true,"streamingKnown":true,"recording":true,"recordingKnown":true}))),
            LiveState::default());
        assert_eq!(live_state(&json!({})), LiveState::default());
    }

    #[test]
    fn live_request_follows_the_published_label() {
        let idle = LiveState::default();
        let live = LiveState { streaming: true, recording: true };
        assert_eq!(live_request(&TrayAction::Stream, idle), Some(LiveRequest { path: "/api/program/stream", body: r#"{"action":"start"}"#, start: true }));
        assert_eq!(live_request(&TrayAction::Stream, live), Some(LiveRequest { path: "/api/program/stream", body: r#"{"action":"stop"}"#, start: false }));
        assert_eq!(live_request(&TrayAction::Record, idle), Some(LiveRequest { path: "/api/program/command", body: r#"{"command":"meld.startRecordingAction"}"#, start: true }));
        assert_eq!(live_request(&TrayAction::Record, live), Some(LiveRequest { path: "/api/program/command", body: r#"{"command":"meld.stopRecordingAction"}"#, start: false }));
        assert_eq!(live_request(&TrayAction::Open, idle), None);
    }

    #[test]
    fn record_conflict_rejects_a_request_that_matches_the_current_state() {
        let connected = |recording| json!({"meld":{"state":"conectado","recording":recording,"recordingKnown":true}});
        assert_eq!(record_conflict(true, &connected(true)), Some("Ya hay una grabación en curso."));
        assert_eq!(record_conflict(false, &connected(false)), Some("No hay ninguna grabación en curso."));
        assert_eq!(record_conflict(true, &connected(false)), None);
        assert_eq!(record_conflict(false, &connected(true)), None);
        assert_eq!(record_conflict(true, &json!({"meld":{"state":"conectado","recording":true,"recordingKnown":false}})), None);
    }

    #[test]
    fn action_outcome_reports_success_or_the_server_error() {
        let stream_start = LiveRequest { path: "/api/program/stream", body: "", start: true };
        let record_stop = LiveRequest { path: "/api/program/command", body: "", start: false };
        let ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}";
        assert_eq!(action_outcome(&stream_start, Some(ok)), (true, "Iniciando el directo.".to_owned()));
        assert_eq!(action_outcome(&record_stop, Some(ok)), (true, "Deteniendo la grabación.".to_owned()));
        let conflict = "HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\n\r\n{\"error\":\"El programa de emisión ya está emitiendo.\"}";
        assert_eq!(action_outcome(&stream_start, Some(conflict.as_bytes())), (false, "El programa de emisión ya está emitiendo.".to_owned()));
        assert_eq!(action_outcome(&stream_start, Some(b"HTTP/1.1 500 X\r\n\r\nnot json")), (false, "Antena no pudo completar la acción.".to_owned()));
        assert_eq!(action_outcome(&stream_start, None), (false, "Antena no respondió a tiempo.".to_owned()));
        let long = format!("HTTP/1.1 409 Conflict\r\n\r\n{{\"error\":\"{}\"}}", "é".repeat(300));
        assert_eq!(action_outcome(&stream_start, Some(long.as_bytes())).1.chars().count(), 200);
    }

    #[test]
    fn only_stream_and_record_are_live_and_quit_is_never_offered() {
        for state in [HubState::default(), hub(true, true, true, true)] {
            for item in hub_menu(state) {
                let action = tray_action(item.id).expect("every hub id routes");
                assert_eq!(live_request(&action, state.live).is_some(), matches!(item.id, "stream" | "record"));
                assert_ne!(item.id, "quit");
            }
        }
    }

    #[test]
    fn every_fixed_result_message_fits_the_widget() {
        for recording in [true, false] {
            let status = json!({"meld":{"state":"conectado","recording":recording,"recordingKnown":true}});
            for start in [true, false] {
                if let Some(message) = record_conflict(start, &status) { assert!(message.chars().count() <= MAX_RESULT_CHARS); }
                for path in ["/api/program/stream", "/api/program/command"] {
                    let request = LiveRequest { path, body: "", start };
                    for response in [Some(&b"HTTP/1.1 200 OK\r\n\r\n"[..]), Some(&b"HTTP/1.1 500 X\r\n\r\n"[..]), None] {
                        assert!(action_outcome(&request, response).1.chars().count() <= MAX_RESULT_CHARS);
                    }
                }
            }
        }
    }

    #[test]
    fn quit_refuses_every_dirty_or_pending_persistence_kind() {
        const REASON: &str = "Hay cambios sin guardar en antena; espera a que terminen de guardarse.";
        for persistence in [
            json!({"dirty":{"config":true,"secrets":false},"pending":{"config":0,"secrets":0}}),
            json!({"dirty":{"config":false,"secrets":true},"pending":{"config":0,"secrets":0}}),
            json!({"dirty":{"other":true},"pending":{}}),
            json!({"dirty":{"config":false,"secrets":false},"pending":{"config":1,"secrets":0}}),
            json!({"dirty":{"config":false,"secrets":false},"pending":{"config":0,"secrets":2}}),
            json!({"dirty":{},"pending":{"other":1}}),
        ] {
            assert_eq!(quit_decision(Some(&persistence)), QuitDecision::Refuse(REASON), "{persistence}");
        }
    }

    #[test]
    fn quit_accepts_clean_or_unreadable_persistence() {
        for persistence in [
            json!({"dirty":{"config":false,"secrets":false},"pending":{"config":0,"secrets":0}}),
            json!({"dirty":{},"pending":{}}),
            json!(null),
        ] {
            assert_eq!(quit_decision(Some(&persistence)), QuitDecision::Accept, "{persistence}");
        }
        assert_eq!(quit_decision(None), QuitDecision::Accept);
    }
}
