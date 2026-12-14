//! A Wayland window that draws an animated triangle with `wgpu` through `waffle-wgpu`.
//!
//! On `target_os = "waffle"` the example links the static C `libwayland-client`, maps an
//! `xdg_toplevel`, and hands the real `wl_display` and `wl_surface` pointers to `wgpu`. Each frame
//! clears to a shifting teal and draws a green triangle. Pointer presses print
//! `WGPU_TRIANGLE_CLICK`, frames print `WGPU_TRIANGLE_FRAME`, and `xdg_toplevel.close` prints
//! `WGPU_TRIANGLE_CLOSED` and exits with status 0.

#[cfg(target_os = "waffle")]
mod client;
#[cfg(target_os = "waffle")]
mod render;

#[cfg(target_os = "waffle")]
fn main() {
    if let Err(message) = client::run() {
        eprintln!("hello_triangle: {message}");
        std::process::exit(1);
    }
}

#[cfg(not(target_os = "waffle"))]
fn main() {
    eprintln!("hello_triangle needs a Wayland compositor on target_os = \"waffle\"");
}
