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
        let (about, rows) = app.update(cx, |t, cx| {
            (
                rules::about(t.connectors_panel.status.as_ref()).join("\n\n"),
                t.connector_rows(cx),
            )
        });
        let rows = rows
            .into_iter()
            .map(|(label, control)| row_with(label, control, cx))
            .collect();
        vec![section(
            "settings-connectors",
            "Connectors",
            &about,
            ASK,
            rows,
            cx,
        )]
    }

    /// Search: the services' names find it too.
    pub(super) fn connectors_matches(&self, query: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        let status = app.read(cx).connectors_panel.status.as_ref();
        let extra: Vec<&str> = status
            .iter()
            .flat_map(|s| s.services.iter())
            .map(|s| s.title.as_str())
            .collect();
        threadbear_core::settings_search::matches_section(
            threadbear_core::settings_search::SettingsSection::Connectors,
            query,
            &extra,
        )
    }
}
