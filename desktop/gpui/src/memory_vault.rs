// The Memory Vault browser panel (`memoryVault` experiment):
// lets the user browse HMAC-verified vault files across Global, Projects and
// Repos, trigger the Librarian's background Dreamer sweep, and inspect +
// approve or dismiss pending Tier-1 rule proposals (with a line-level diff).
//
// Every action shows immediate progress: Dream now, Approve rule, and Dismiss
// spin and disable until the runner answers.
use crate::app::Threadbear;
use crate::home_page::mode_header;
use crate::shell::SidebarMode;
use crate::sidebar::{icon, palette, Palette, LEADING, OUTER_INSET, TRAILING};
use crate::spinner::Spinner;
use crate::style::px;
use crate::{call, call_action, style};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{
    h_flex, v_flex, ActiveTheme as _, Disableable as _, Sizable as _, StyledExt as _,
};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::collections::HashSet;
use threadbear_core::chrono::Local;
use threadbear_core::memory_vault::{
    self as rules, DiffKind, MemoryVaultStatus, VaultFile, VaultFileDetail, VaultProposal,
    VaultScope,
};

/// What is open in the Memory Vault main pane.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum MemorySelection {
    Overview,
    Proposal(String),
    File(String),
}

/// The Memory Vault browser's state (`Threadbear::memory_vault`).
pub(crate) struct MemoryVaultState {
    pub(crate) status: Option<MemoryVaultStatus>,
    pub(crate) selection: MemorySelection,
    pub(crate) detail: Option<VaultFileDetail>,
    pub(crate) loading_file: Option<String>,
    pub(crate) busy: HashSet<String>,
    /// Collapsed scope sections in the sidebar (Repos starts collapsed so
    /// vaults with hundreds of repo topics stay snappy and tidy).
    pub(crate) collapsed: HashSet<VaultScope>,
    list_scroll: ScrollHandle,
    home_scroll: ScrollHandle,
}

impl MemoryVaultState {
    pub(crate) fn new() -> Self {
        let mut collapsed = HashSet::new();
        collapsed.insert(VaultScope::Repo);
        Self {
            status: None,
            selection: MemorySelection::Overview,
            detail: None,
            loading_file: None,
            busy: HashSet::new(),
            collapsed,
            list_scroll: ScrollHandle::new(),
            home_scroll: ScrollHandle::new(),
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.status.as_ref().is_some_and(|s| s.enabled)
    }

    pub(crate) fn proposal_count(&self) -> usize {
        self.status.as_ref().map_or(0, |s| s.proposals.len())
    }
}

impl Threadbear {
    /// Loads vault file index, pending Tier-1 proposals, and Dreamer status.
    pub(crate) fn load_memory_vault(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let Ok(v) = call(client, "memoryVault.status", json!({})).await else {
                return;
            };
            this.update(cx, |this, cx| {
                let status = MemoryVaultStatus::decode(&v["memoryVault"]);
                if !status.enabled && this.mode == SidebarMode::Memory {
                    this.set_mode(SidebarMode::Inbox, cx);
                }
                if let MemorySelection::Proposal(ref id) = this.memory_vault.selection {
                    if !status.proposals.iter().any(|p| &p.id == id) {
                        this.memory_vault.selection = MemorySelection::Overview;
                    }
                }
                let reload_path = match &this.memory_vault.selection {
                    MemorySelection::File(path) => Some(path.clone()),
                    _ => None,
                };
                this.memory_vault.status = Some(status);
                if let Some(path) = reload_path {
                    this.load_memory_file(path, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn show_memory_vault(&mut self, cx: &mut Context<Self>) {
        self.set_mode(SidebarMode::Memory, cx);
        self.load_memory_vault(cx);
    }

    fn select_memory_overview(&mut self, cx: &mut Context<Self>) {
        self.memory_vault.selection = MemorySelection::Overview;
        self.memory_vault.detail = None;
        self.memory_vault.loading_file = None;
        cx.notify();
    }

    fn select_memory_proposal(&mut self, id: String, cx: &mut Context<Self>) {
        self.memory_vault.selection = MemorySelection::Proposal(id);
        self.memory_vault.detail = None;
        self.memory_vault.loading_file = None;
        cx.notify();
    }

    fn select_memory_file(&mut self, path: String, cx: &mut Context<Self>) {
        self.memory_vault.selection = MemorySelection::File(path.clone());
        self.load_memory_file(path, cx);
        cx.notify();
    }

    fn load_memory_file(&mut self, path: String, cx: &mut Context<Self>) {
        self.memory_vault.loading_file = Some(path.clone());
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "memoryVault.read", json!({ "path": path })).await;
            this.update(cx, |this, cx| {
                if this.memory_vault.loading_file.as_deref() == Some(path.as_str()) {
                    this.memory_vault.loading_file = None;
                }
                match res {
                    Ok(v) => {
                        if let Some(detail) = VaultFileDetail::decode(&v["file"]) {
                            if this.memory_vault.selection == MemorySelection::File(path) {
                                this.memory_vault.detail = Some(detail);
                            }
                        }
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn approve_memory_proposal(&mut self, id: String, cx: &mut Context<Self>) {
        let key = format!("approve:{id}");
        if !self.memory_vault.busy.insert(key.clone()) {
            return;
        }
        cx.notify();
        let going = call_action(
            self.client.clone(),
            "memoryVault.approveProposal",
            json!({ "id": id }),
        );
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.memory_vault.busy.remove(&key);
                match res {
                    Ok(v) => {
                        let status = MemoryVaultStatus::decode(&v["memoryVault"]);
                        this.memory_vault.status = Some(status);
                        if let Some(approved) = v["approved"].as_str() {
                            this.select_memory_file(approved.to_owned(), cx);
                        } else {
                            this.memory_vault.selection = MemorySelection::Overview;
                        }
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn dismiss_memory_proposal(&mut self, id: String, cx: &mut Context<Self>) {
        let key = format!("dismiss:{id}");
        if !self.memory_vault.busy.insert(key.clone()) {
            return;
        }
        cx.notify();
        let going = call_action(
            self.client.clone(),
            "memoryVault.dismissProposal",
            json!({ "id": id }),
        );
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.memory_vault.busy.remove(&key);
                match res {
                    Ok(v) => {
                        let status = MemoryVaultStatus::decode(&v["memoryVault"]);
                        this.memory_vault.status = Some(status);
                        if this.memory_vault.selection == MemorySelection::Proposal(id) {
                            this.memory_vault.selection = MemorySelection::Overview;
                        }
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn run_memory_dreamer(&mut self, cx: &mut Context<Self>) {
        if !self.memory_vault.busy.insert("dream".to_owned()) {
            return;
        }
        cx.notify();
        let going = call_action(self.client.clone(), "memoryVault.dream", json!({}));
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.memory_vault.busy.remove("dream");
                match res {
                    Ok(v) => {
                        this.memory_vault.status =
                            Some(MemoryVaultStatus::decode(&v["memoryVault"]));
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    // -------------------------------------------------------------- sidebar

    pub(crate) fn render_memory_list(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let side = p.side;
        let status = self.memory_vault.status.clone();
        let total = status.as_ref().map(|s| s.files.len());
        let header = mode_header("Memory", total, &p);

        let body: AnyElement = match status {
            None => div()
                .px(px(OUTER_INSET))
                .child(
                    div()
                        .pl(px(LEADING))
                        .pt(px(10.))
                        .text_size(px(style::size::SIDEBAR_PREVIEW))
                        .line_height(px(16.))
                        .text_color(p.secondary)
                        .child("Loading…"),
                )
                .into_any_element(),
            Some(status) => {
                let mut list = v_flex().px(px(OUTER_INSET)).pb(px(32.)).gap(px(2.));
                let overview_lit = self.memory_vault.selection == MemorySelection::Overview;
                list = list.child(self.memory_sidebar_row(
                    "memory-overview-row",
                    "Overview",
                    Some("house"),
                    overview_lit,
                    false,
                    &p,
                    cx.listener(|this, _: &ClickEvent, _, cx| this.select_memory_overview(cx)),
                    cx,
                ));

                if !status.proposals.is_empty() {
                    list = list.child(self.memory_scope_heading(
                        "memory-sec-proposals",
                        "Rule proposals",
                        status.proposals.len(),
                        None,
                        &p,
                        cx,
                    ));
                    for prop in &status.proposals {
                        let id = prop.id.clone();
                        let lit =
                            self.memory_vault.selection == MemorySelection::Proposal(id.clone());
                        list = list.child(self.memory_sidebar_row(
                            SharedString::from(format!("memory-prop-{}", prop.id)),
                            &prop.target_path,
                            Some("sparkles"),
                            lit,
                            true,
                            &p,
                            cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.select_memory_proposal(id.clone(), cx);
                            }),
                            cx,
                        ));
                    }
                }

                for scope in [VaultScope::Global, VaultScope::Project, VaultScope::Repo] {
                    let files: Vec<&VaultFile> =
                        status.files.iter().filter(|f| f.scope == scope).collect();
                    if files.is_empty() {
                        continue;
                    }
                    let collapsed = self.memory_vault.collapsed.contains(&scope);
                    list = list.child(self.memory_scope_heading(
                        SharedString::from(format!("memory-scope-{}", scope.label())),
                        scope.label(),
                        files.len(),
                        Some((scope, collapsed)),
                        &p,
                        cx,
                    ));
                    if !collapsed {
                        for file in files {
                            let path = file.path.clone();
                            let lit =
                                self.memory_vault.selection == MemorySelection::File(path.clone());
                            let sym = if file.tier == 1 {
                                "bookmark"
                            } else {
                                "doc.text"
                            };
                            list = list.child(self.memory_sidebar_row(
                                SharedString::from(format!("memory-file-{}", file.path)),
                                file.short_name(),
                                Some(sym),
                                lit,
                                false,
                                &p,
                                cx.listener(move |this, _: &ClickEvent, _, cx| {
                                    this.select_memory_file(path.clone(), cx);
                                }),
                                cx,
                            ));
                        }
                    }
                }
                list.into_any_element()
            }
        };

        v_flex()
            .size_full()
            .bg(side)
            .child(header)
            .child(
                div()
                    .id("memory-vault-list")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.memory_vault.list_scroll)
                    .child(body),
            )
            .into_any_element()
    }

    fn memory_scope_heading(
        &mut self,
        id: impl Into<ElementId>,
        title: &'static str,
        count: usize,
        toggle: Option<(VaultScope, bool)>,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut row = h_flex()
            .id(id)
            .mt(px(10.))
            .mb(px(2.))
            .pl(px(LEADING))
            .pr(px(TRAILING))
            .gap(px(5.))
            .items_center()
            .text_size(px(style::size::SIDEBAR_META))
            .line_height(px(15.))
            .font_medium()
            .text_color(p.secondary);
        if let Some((scope, collapsed)) = toggle {
            let sym = if collapsed {
                "chevron.right"
            } else {
                "chevron.down"
            };
            row = row
                .role(Role::Button)
                .aria_label(title)
                .aria_expanded(!collapsed)
                .cursor_pointer()
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if !this.memory_vault.collapsed.remove(&scope) {
                        this.memory_vault.collapsed.insert(scope);
                    }
                    cx.notify();
                }))
                .child(icon(sym, 10., p.faint));
        }
        row.child(title)
            .child(div().flex_1())
            .child(div().text_color(p.faint).child(count.to_string()))
            .into_any_element()
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "sidebar row builder mirrors existing sidebar helpers"
    )]
    fn memory_sidebar_row(
        &self,
        id: impl Into<ElementId>,
        label: &str,
        symbol: Option<&'static str>,
        lit: bool,
        accent_dot: bool,
        p: &Palette,
        on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
        cx: &App,
    ) -> AnyElement {
        let mut row = h_flex()
            .id(id)
            .role(Role::ListItem)
            .aria_label(label.to_owned())
            .aria_selected(lit)
            .w_full()
            .px(px(LEADING))
            .py(px(6.))
            .rounded(px(6.))
            .gap(px(7.))
            .items_center()
            .cursor_pointer()
            .text_size(px(style::size::SIDEBAR_TITLE))
            .line_height(px(17.))
            .text_color(if lit { p.fg } else { p.secondary })
            .when(lit, |d| d.bg(p.selected))
            .when(!lit, |d| d.hover(|s| s.bg(p.hover)))
            .on_click(on_click);
        if let Some(sym) = symbol {
            row = row.child(icon(sym, 13., if lit { p.fg } else { p.faint }));
        }
        row = row.child(div().flex_1().min_w_0().truncate().child(label.to_owned()));
        if accent_dot {
            row = row.child(
                div()
                    .w(px(7.))
                    .h(px(7.))
                    .rounded_full()
                    .bg(cx.theme().primary),
            );
        }
        row.into_any_element()
    }

    // ----------------------------------------------------------- main panel

    pub(crate) fn render_memory_home(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let content: AnyElement = match self.memory_vault.selection.clone() {
            MemorySelection::Overview => self.render_memory_overview(cx),
            MemorySelection::Proposal(id) => {
                let prop = self
                    .memory_vault
                    .status
                    .as_ref()
                    .and_then(|s| s.proposals.iter().find(|p| p.id == id).cloned());
                match prop {
                    Some(prop) => self.render_proposal_detail(prop, cx),
                    None => self.render_memory_overview(cx),
                }
            }
            MemorySelection::File(path) => self.render_file_detail(path, cx),
        };
        let inner = v_flex()
            .w_full()
            .max_w(px(1080.))
            .px(px(32.))
            .pt(px(28.))
            .pb(px(48.))
            .gap(px(20.))
            .child(content);
        div()
            .id("memory-vault-home")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.memory_vault.home_scroll)
            .child(h_flex().w_full().justify_center().child(inner))
            .into_any_element()
    }

    fn render_memory_overview(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let status = self.memory_vault.status.clone();
        let dreaming = self.memory_vault.busy.contains("dream")
            || status.as_ref().is_some_and(|s| s.dreamer.running);

        let header = h_flex()
            .w_full()
            .items_start()
            .gap(px(12.))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(6.))
                    .child(
                        div()
                            .text_size(px(24.))
                            .line_height(px(29.))
                            .font_semibold()
                            .child("Memory Vault"),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::LABEL))
                            .line_height(px(18.))
                            .text_color(secondary)
                            .child("Shared HMAC-verified Markdown memory across all models and runners. Standing rules require your approval before taking effect."),
                    ),
            )
            .child(
                h_flex()
                    .mt(px(4.))
                    .gap(px(8.))
                    .items_center()
                    .child(crate::projects_page::icon_push_button(
                        "memory-refresh-btn",
                        "arrow.clockwise",
                        "Refresh",
                        "Reload vault files and proposals",
                        false,
                        cx,
                        cx.listener(|this, _: &ClickEvent, _, cx| this.load_memory_vault(cx)),
                    ))
                    .child(
                        Button::new("memory-dream-btn")
                            .primary()
                            .small()
                            .label(if dreaming { "Dreaming…" } else { "Dream now" })
                            .loading(dreaming)
                            .disabled(dreaming)
                            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                this.run_memory_dreamer(cx);
                            })),
                    ),
            );

        let Some(status) = status else {
            return v_flex()
                .gap(px(18.))
                .child(header)
                .child(
                    div()
                        .text_size(px(style::size::LABEL))
                        .text_color(secondary)
                        .child("Loading memory vault…"),
                )
                .into_any_element();
        };

        let dream_text = if status.dreamer.running {
            "Running background extraction…".to_owned()
        } else if let Some(ref err) = status.dreamer.last_error {
            format!("Last run paused: {err}")
        } else if let Some(ref summary) = status.dreamer.last_summary {
            if let Some(ms) = status.dreamer.last_run_ms {
                let rel = threadbear_core::sidebar::relative_short(ms, &Local::now());
                format!("{summary} · {rel}")
            } else {
                summary.clone()
            }
        } else if status.dreamer.pending_threads > 0 {
            format!(
                "{} recent {} queued for next sweep",
                status.dreamer.pending_threads,
                if status.dreamer.pending_threads == 1 {
                    "thread"
                } else {
                    "threads"
                }
            )
        } else {
            "Up to date".to_owned()
        };

        let stats = h_flex()
            .w_full()
            .gap(px(12.))
            .child(self.memory_stat_card("Verified files", status.files.len().to_string(), cx))
            .child(self.memory_stat_card(
                "Pending rule proposals",
                status.proposals.len().to_string(),
                cx,
            ))
            .child(self.memory_stat_card("Librarian Dreamer", dream_text, cx));

        let mut page = v_flex().gap(px(20.)).child(header).child(stats);

        if status.proposals.is_empty() {
            page = page.child(
                div()
                    .p(px(16.))
                    .rounded(px(10.))
                    .border_1()
                    .border_color(cx.theme().border)
                    .text_size(px(style::size::LABEL))
                    .line_height(px(19.))
                    .text_color(secondary)
                    .child("No rule proposals waiting. Pick any file on the left to inspect its verified Markdown, or click Dream now to distill lessons from recent threads."),
            );
        } else {
            let mut list = v_flex().gap(px(10.)).child(
                div()
                    .text_size(px(15.))
                    .line_height(px(20.))
                    .font_semibold()
                    .child("Rule proposals waiting for approval"),
            );
            for prop in status.proposals {
                list = list.child(self.render_proposal_card(prop, cx));
            }
            page = page.child(list);
        }

        page.into_any_element()
    }

    fn memory_stat_card(&self, title: &str, value: String, cx: &App) -> AnyElement {
        v_flex()
            .flex_1()
            .min_w_0()
            .p(px(14.))
            .gap(px(4.))
            .rounded(px(10.))
            .border_1()
            .border_color(cx.theme().border)
            .bg(cx.theme().secondary.opacity(0.35))
            .child(
                div()
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(style::secondary_text(cx))
                    .child(title.to_owned()),
            )
            .child(
                div()
                    .text_size(px(15.))
                    .line_height(px(20.))
                    .font_semibold()
                    .truncate()
                    .child(value),
            )
            .into_any_element()
    }

    fn render_proposal_card(&mut self, prop: VaultProposal, cx: &mut Context<Self>) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let approving = self
            .memory_vault
            .busy
            .contains(&format!("approve:{}", prop.id));
        let dismissing = self
            .memory_vault
            .busy
            .contains(&format!("dismiss:{}", prop.id));
        let busy = approving || dismissing;
        let id_open = prop.id.clone();
        let id_approve = prop.id.clone();
        let id_dismiss = prop.id.clone();

        h_flex()
            .w_full()
            .p(px(14.))
            .gap(px(12.))
            .items_center()
            .rounded(px(10.))
            .border_1()
            .border_color(cx.theme().border)
            .bg(cx.theme().secondary.opacity(0.25))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_size(px(14.))
                            .line_height(px(19.))
                            .font_semibold()
                            .child(prop.target_path),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::LABEL))
                            .line_height(px(17.))
                            .text_color(secondary)
                            .truncate()
                            .child(prop.preview),
                    ),
            )
            .child(
                h_flex()
                    .flex_none()
                    .gap(px(6.))
                    .items_center()
                    .child(
                        Button::new(SharedString::from(format!("mem-inspect-{}", prop.id)))
                            .small()
                            .label("Inspect diff")
                            .disabled(busy)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.select_memory_proposal(id_open.clone(), cx);
                            })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("mem-dismiss-{}", prop.id)))
                            .small()
                            .label("Dismiss")
                            .loading(dismissing)
                            .disabled(busy)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.dismiss_memory_proposal(id_dismiss.clone(), cx);
                            })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("mem-approve-{}", prop.id)))
                            .primary()
                            .small()
                            .label("Approve rule")
                            .loading(approving)
                            .disabled(busy)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.approve_memory_proposal(id_approve.clone(), cx);
                            })),
                    ),
            )
            .into_any_element()
    }

    fn render_proposal_detail(
        &mut self,
        prop: VaultProposal,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let approving = self
            .memory_vault
            .busy
            .contains(&format!("approve:{}", prop.id));
        let dismissing = self
            .memory_vault
            .busy
            .contains(&format!("dismiss:{}", prop.id));
        let busy = approving || dismissing;
        let id_approve = prop.id.clone();
        let id_dismiss = prop.id.clone();

        let diff = rules::line_diff(&prop.current_text, &prop.proposed_text);
        let dark = cx.theme().is_dark();
        let add_bg = if dark {
            hsla(142. / 360., 0.55, 0.25, 0.35)
        } else {
            hsla(142. / 360., 0.65, 0.88, 0.7)
        };
        let del_bg = if dark {
            hsla(0., 0.60, 0.28, 0.35)
        } else {
            hsla(0., 0.70, 0.90, 0.7)
        };

        let mut diff_box = v_flex()
            .w_full()
            .p(px(12.))
            .rounded(px(10.))
            .border_1()
            .border_color(cx.theme().border)
            .bg(cx.theme().secondary.opacity(0.25))
            .font_family(cx.theme().mono_font_family.clone())
            .text_size(px(12.5))
            .line_height(px(19.));

        for line in diff {
            let (prefix, bg) = match line.kind {
                DiffKind::Added => ("+ ", Some(add_bg)),
                DiffKind::Removed => ("- ", Some(del_bg)),
                DiffKind::Same => ("  ", None),
            };
            diff_box = diff_box.child(
                div()
                    .w_full()
                    .px(px(6.))
                    .rounded(px(3.))
                    .when_some(bg, |d, c| d.bg(c))
                    .child(format!("{prefix}{}", line.text)),
            );
        }

        v_flex()
            .gap(px(16.))
            .child(
                h_flex()
                    .w_full()
                    .items_center()
                    .gap(px(10.))
                    .child(Button::new("mem-prop-back").small().label("Back").on_click(
                        cx.listener(|this, _: &ClickEvent, _, cx| {
                            this.select_memory_overview(cx);
                        }),
                    ))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(
                                div()
                                    .text_size(px(18.))
                                    .line_height(px(23.))
                                    .font_semibold()
                                    .child(prop.target_path),
                            )
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .line_height(px(16.))
                                    .text_color(secondary)
                                    .child(format!(
                                        "Tier-1 standing rule proposal · {}",
                                        rules::format_bytes(prop.bytes)
                                    )),
                            ),
                    )
                    .child(
                        Button::new("mem-detail-dismiss")
                            .small()
                            .label("Dismiss")
                            .loading(dismissing)
                            .disabled(busy)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.dismiss_memory_proposal(id_dismiss.clone(), cx);
                            })),
                    )
                    .child(
                        Button::new("mem-detail-approve")
                            .primary()
                            .small()
                            .label("Approve rule")
                            .loading(approving)
                            .disabled(busy)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.approve_memory_proposal(id_approve.clone(), cx);
                            })),
                    ),
            )
            .child(diff_box)
            .into_any_element()
    }

    fn render_file_detail(&mut self, path: String, cx: &mut Context<Self>) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let loading = self.memory_vault.loading_file.as_deref() == Some(path.as_str());
        let detail = self
            .memory_vault
            .detail
            .as_ref()
            .filter(|d| d.file.path == path)
            .cloned();

        let meta = match &detail {
            Some(d) => format!(
                "{} · HMAC verified · {}",
                if d.file.tier == 1 {
                    "Tier-1 rule"
                } else {
                    "Tier-2 memory"
                },
                rules::format_bytes(d.file.bytes)
            ),
            None => "Loading verified file…".to_owned(),
        };

        let body: AnyElement = if loading && detail.is_none() {
            h_flex()
                .gap(px(8.))
                .items_center()
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .child(Spinner::new().with_size(px(14.)))
                .child("Loading…")
                .into_any_element()
        } else if let Some(d) = detail {
            v_flex()
                .w_full()
                .p(px(16.))
                .rounded(px(10.))
                .border_1()
                .border_color(cx.theme().border)
                .bg(cx.theme().secondary.opacity(0.25))
                .font_family(cx.theme().mono_font_family.clone())
                .text_size(px(12.5))
                .line_height(px(19.))
                .child(d.content)
                .into_any_element()
        } else {
            div()
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .child("Could not load this file.")
                .into_any_element()
        };

        v_flex()
            .gap(px(16.))
            .child(
                h_flex()
                    .w_full()
                    .items_center()
                    .gap(px(10.))
                    .child(
                        Button::new("mem-file-back")
                            .small()
                            .label("Overview")
                            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                this.select_memory_overview(cx);
                            })),
                    )
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(
                                div()
                                    .text_size(px(18.))
                                    .line_height(px(23.))
                                    .font_semibold()
                                    .child(path),
                            )
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .line_height(px(16.))
                                    .text_color(secondary)
                                    .child(meta),
                            ),
                    ),
            )
            .child(body)
            .into_any_element()
    }
}
