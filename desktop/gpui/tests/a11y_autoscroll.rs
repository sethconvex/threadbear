#![cfg(feature = "automation")]
#![expect(
    clippy::unwrap_used,
    reason = "test helpers: a failure there is the test failing"
)]

// Debug builds abort on a repeated accessibility id.

use gpui_kit::{
    canvas, div, list, point, px, AppContext as _, Bounds, Context, InteractiveElement as _,
    IntoElement, ListAlignment, ListState, ParentElement as _, Render, Role,
    StatefulInteractiveElement as _, Styled as _, TestAppContext, Window,
};

struct Transcript(ListState);

impl Render for Transcript {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().id("transcript").role(Role::List).size_full().child(
            list(self.0.clone(), |ix, _, _| {
                div()
                    .h(px(400.))
                    .w_full()
                    .child(div().id(("copy", ix)).role(Role::Button).size(px(20.)))
                    .child(
                        canvas(
                            move |bounds, window, _| {
                                if ix == 1 {
                                    window.request_autoscroll(Bounds::from_corners(
                                        point(bounds.left(), bounds.top() + px(360.)),
                                        point(bounds.right(), bounds.top() + px(380.)),
                                    ));
                                }
                            },
                            |_, (), _, _| {},
                        )
                        .size_full(),
                    )
                    .into_any_element()
            })
            .size_full(),
        )
    }
}

#[gpui_kit::test]
fn rows_drawn_again_to_autoscroll_keep_one_accessibility_node_each(cx: &mut TestAppContext) {
    let state = ListState::new(4, ListAlignment::Top, px(10.));
    let shown = state.clone();
    let (_, cx) = cx.add_window_view(move |window, _| {
        window.activate_a11y_for_test();
        Transcript(shown)
    });
    cx.simulate_resize(gpui_kit::size(px(300.), px(600.)));
    cx.run_until_parked();
    state.scroll_to(gpui_kit::ListOffset {
        item_ix: 0,
        offset_in_item: px(0.),
    });
    let jumps = state.jumps();
    cx.update(|window, _| window.refresh());
    cx.run_until_parked();
    assert!(
        state.jumps() > jumps,
        "the list drew its rows a second time"
    );

    let tree = cx
        .update(|window, _| window.debug_a11y_tree_json())
        .unwrap();
    assert_eq!(tree.matches("Button").count(), 2, "{tree}");
}
