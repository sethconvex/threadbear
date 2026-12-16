// Settings › Connectors: the Connectors gateway's services, whether each is
// signed in, and Connect for one that isn't. What the rows say and do is the
// app's (connectors_panel.rs), which asks the runner again as this comes on
// show (`settings_section_shown`). The words are threadbear_core::connectors.
use super::{plain_note, row_with, section, SettingsWindow};
use gpui_kit::*;
use threadbear_core::connectors as rules;

const ASK: &str = "set up a gateway, or add a service to it.";

impl SettingsWindow {
    pub(super) fn render_connectors(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(app) = self.app.upgrade() else {
            return vec![plain_note("Not connected to the runner.", cx)];
        };
        let (about, rows, shared, external) = app.update(cx, |t, cx| {
            (
                rules::about(t.connectors_panel.status.as_ref()).join("\n\n"),
                t.connector_rows(cx),
                t.shared_rows(cx),
                t.connectors_panel
                    .status
                    .as_ref()
                    .is_some_and(|s| s.state != "off"),
            )
        });
        let rows = rows
            .into_iter()
            .map(|(label, control)| row_with(label, control, cx))
            .collect();
        let mut sections = Vec::new();
        if let Some(items) = shared {
            let help = "Connect once to use the same account across agents on this runner. Changes apply to new sessions. Your provider settings stay the same.";
            sections.push(section(
                "settings-shared",
                "Shared connections",
                help,
                "help me share a service across agents.",
                items.into_iter().map(|(l, c)| row_with(l, c, cx)).collect(),
                cx,
            ));
        }
        if external || sections.is_empty() {
            sections.push(section(
                "settings-connectors",
                "Other connections",
                &about,
                ASK,
                rows,
                cx,
            ));
        }
        sections
    }

    /// Search: the services' names find it too.
    pub(super) fn connectors_matches(&self, query: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        let status = app.read(cx).connectors_panel.status.as_ref();
        let mut extra: Vec<&str> = status
            .iter()
            .flat_map(|s| s.services.iter())
            .map(|s| s.title.as_str())
            .collect();
        extra.extend(["Shared connections", "MCP", "PlugBear"]);
        if let Some(shared) = &app.read(cx).connectors_panel.shared {
            extra.extend(
                shared["services"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| s["title"].as_str()),
            );
        }
        threadbear_core::settings_search::matches_section(
            threadbear_core::settings_search::SettingsSection::Connectors,
            query,
            &extra,
        )
    }
}
