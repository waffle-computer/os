//! Consumer-agnostic `wgpu 31` custom backend over Waffle's `runtime_gpu` stream
//! and the `waffle_webgpu_v1` private-queue Wayland extension.

pub mod connection;
pub mod convert;
pub mod device;
pub mod encoder;
pub mod instance;
mod map_request;
pub mod resources;
pub mod surface;
mod timeline;
pub mod wayland;

pub use connection::{ConnectionError, GpuConnection};
pub use instance::{
    WaffleInstance, WaffleSurfaceError, create_instance, create_instance_with_ports,
};
pub use surface::WaffleSurface;
pub use waffle_gpu_sys::{RuntimeGpuTransport, TransportError, WaffleRuntimeGpu};
pub use wayland::{
    LibWaylandBridgeFactory, WaylandBindingInfo, WaylandBridgeError, WaylandBridgeFactory,
    WaylandRevokeReason, WaylandSurfaceBridge,
};

/// Polls an immediately-settling `waffle-wgpu` future to completion without an async runtime.
pub fn block_on<F: core::future::Future>(mut fut: F) -> F::Output {
    use core::pin::Pin;
    use core::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
    fn noop(_: *const ()) {}
    fn clone(p: *const ()) -> RawWaker {
        RawWaker::new(p, &VTABLE)
    }
    static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
    // SAFETY: `VTABLE` functions are pure no-ops that never dereference the null data pointer.
    let waker = unsafe { Waker::from_raw(RawWaker::new(core::ptr::null(), &VTABLE)) };
    let mut cx = Context::from_waker(&waker);
    // SAFETY: `fut` is stack-pinned for the duration of this function and never moved again.
    let mut pinned = unsafe { Pin::new_unchecked(&mut fut) };
    loop {
        if let Poll::Ready(val) = pinned.as_mut().poll(&mut cx) {
            return val;
        }
    }
}
