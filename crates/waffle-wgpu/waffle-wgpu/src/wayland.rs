//! Private-queue Wayland `waffle_webgpu_v1` client bridge.
//!
//! Uses `wl_display_create_queue` + `wl_proxy_create_wrapper` so `create_surface`,
//! `redeem_ticket`, `abandon_ticket`, and `wl_buffer.release` never dispatch or
//! re-enter the application's default Wayland event queue.

use core::ffi::c_void;
use core::fmt;
use std::sync::Arc;

/// Binding metadata received from `waffle_webgpu_surface_v1.bound`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WaylandBindingInfo {
    pub binding_id: u32,
    pub resize_generation: u32,
}

/// `waffle_webgpu_surface_v1.revoke_reason`: why the compositor revoked a binding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum WaylandRevokeReason {
    SurfaceLost = 0,
    GrantRevoked = 1,
    Resized = 2,
}

impl WaylandRevokeReason {
    /// Decodes the wire value. Unknown reasons mean the surface is lost.
    pub fn from_wire(value: u32) -> Self {
        match value {
            v if v == Self::GrantRevoked as u32 => Self::GrantRevoked,
            v if v == Self::Resized as u32 => Self::Resized,
            _ => Self::SurfaceLost,
        }
    }
}

/// Failure while binding or presenting through `waffle_webgpu_v1`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaylandBridgeError {
    pub message: String,
}

impl WaylandBridgeError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for WaylandBridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for WaylandBridgeError {}

/// Bound Wayland surface handle owned by a `WaffleSurface`.
pub trait WaylandSurfaceBridge: fmt::Debug + Send + Sync + 'static {
    fn binding_info(&self) -> WaylandBindingInfo;

    /// Redeems a positive GPU present ticket into a `wl_buffer`, attaches it to
    /// `wl_surface`, marks full buffer damage, commits, and flushes the display.
    fn redeem_and_commit(
        &self,
        ticket: u32,
        width: u32,
        height: u32,
    ) -> Result<(), WaylandBridgeError>;

    /// Abandons a ticket that was presented on the GPU side but not committed.
    fn abandon_ticket(&self, ticket: u32) -> Result<(), WaylandBridgeError>;

    /// Drains any pending events (`wl_buffer.release`, `revoked`) on the private queue.
    fn poll_private_queue(&self);

    /// Returns the reason from `waffle_webgpu_surface_v1.revoked`, if the compositor sent it.
    fn revoke_reason(&self) -> Option<WaylandRevokeReason>;
}

/// Factory that creates a private-queue `waffle_webgpu_v1` binding from raw Wayland pointers.
pub trait WaylandBridgeFactory: fmt::Debug + Send + Sync + 'static {
    /// # Safety
    /// `display` must be a valid `*mut wl_display` and `surface` a valid `*mut wl_surface`
    /// that outlive the returned bridge.
    unsafe fn bind_surface(
        &self,
        display: *mut c_void,
        surface: *mut c_void,
    ) -> Result<Arc<dyn WaylandSurfaceBridge>, WaylandBridgeError>;
}

/// Production factory backed by C `libwayland-client.a`.
#[derive(Debug, Default, Clone, Copy)]
pub struct LibWaylandBridgeFactory;

#[cfg(target_os = "waffle")]
mod sys {
    use super::*;
    use core::ffi::{CStr, c_char, c_int};
    use core::ptr;
    use std::sync::Mutex;

    pub const WL_MARSHAL_FLAG_DESTROY: u32 = 1;
    pub const WL_DISPLAY_GET_REGISTRY: u32 = 1;
    pub const WL_REGISTRY_BIND: u32 = 0;
    pub const WL_REGISTRY_EVENT_GLOBAL: u32 = 0;
    pub const WL_SURFACE_ATTACH: u32 = 1;
    pub const WL_SURFACE_DAMAGE: u32 = 2;
    pub const WL_SURFACE_COMMIT: u32 = 6;
    pub const WL_SURFACE_DAMAGE_BUFFER: u32 = 9;
    pub const WL_BUFFER_DESTROY: u32 = 0;
    pub const WL_BUFFER_EVENT_RELEASE: u32 = 0;

    pub const WAFFLE_WEBGPU_MANAGER_DESTROY: u32 = 0;
    pub const WAFFLE_WEBGPU_MANAGER_GET_SURFACE: u32 = 1;
    pub const WAFFLE_WEBGPU_SURFACE_DESTROY: u32 = 0;
    pub const WAFFLE_WEBGPU_SURFACE_REDEEM_TICKET: u32 = 1;
    pub const WAFFLE_WEBGPU_SURFACE_ABANDON_TICKET: u32 = 2;
    pub const WAFFLE_WEBGPU_SURFACE_EVENT_BOUND: u32 = 0;
    pub const WAFFLE_WEBGPU_SURFACE_EVENT_REVOKED: u32 = 1;

    #[repr(C)]
    pub struct WlDisplay {
        _private: [u8; 0],
    }
    #[repr(C)]
    pub struct WlEventQueue {
        _private: [u8; 0],
    }
    #[repr(C)]
    pub struct WlProxy {
        _private: [u8; 0],
    }
    #[repr(C)]
    pub struct WlObject {
        _private: [u8; 0],
    }
    #[repr(C)]
    pub struct WlArray {
        _private: [u8; 0],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub union WlArgument {
        pub i: i32,
        pub u: u32,
        pub f: i32,
        pub s: *const c_char,
        pub o: *mut WlObject,
        pub n: u32,
        pub a: *mut WlArray,
        pub h: i32,
    }

    #[repr(C)]
    pub struct WlMessage {
        pub name: *const c_char,
        pub signature: *const c_char,
        pub types: *const *const WlInterface,
    }

    #[repr(C)]
    pub struct WlInterface {
        pub name: *const c_char,
        pub version: c_int,
        pub method_count: c_int,
        pub methods: *const WlMessage,
        pub event_count: c_int,
        pub events: *const WlMessage,
    }

    // SAFETY: Wayland interface metadata tables are immutable C static data.
    unsafe impl Sync for WlMessage {}
    unsafe impl Sync for WlInterface {}

    pub type WlDispatcherFunc = unsafe extern "C" fn(
        impl_data: *const c_void,
        target: *mut c_void,
        opcode: u32,
        msg: *const WlMessage,
        args: *mut WlArgument,
    ) -> c_int;

    #[link(name = "wayland-client")]
    #[link(name = "ffi")]
    unsafe extern "C" {
        pub static wl_registry_interface: WlInterface;
        pub static wl_surface_interface: WlInterface;
        pub static wl_buffer_interface: WlInterface;

        pub fn wl_display_create_queue(display: *mut WlDisplay) -> *mut WlEventQueue;
        pub fn wl_event_queue_destroy(queue: *mut WlEventQueue);
        pub fn wl_display_roundtrip_queue(
            display: *mut WlDisplay,
            queue: *mut WlEventQueue,
        ) -> c_int;
        pub fn wl_display_dispatch_queue_pending(
            display: *mut WlDisplay,
            queue: *mut WlEventQueue,
        ) -> c_int;
        pub fn wl_display_flush(display: *mut WlDisplay) -> c_int;

        pub fn wl_proxy_create_wrapper(proxy: *mut c_void) -> *mut c_void;
        pub fn wl_proxy_wrapper_destroy(proxy_wrapper: *mut c_void);
        pub fn wl_proxy_set_queue(proxy: *mut WlProxy, queue: *mut WlEventQueue);
        pub fn wl_proxy_get_version(proxy: *mut WlProxy) -> u32;
        pub fn wl_proxy_destroy(proxy: *mut WlProxy);
        pub fn wl_proxy_marshal_array_flags(
            proxy: *mut WlProxy,
            opcode: u32,
            interface: *const WlInterface,
            version: u32,
            flags: u32,
            args: *mut WlArgument,
        ) -> *mut WlProxy;
        pub fn wl_proxy_add_dispatcher(
            proxy: *mut WlProxy,
            dispatcher_func: WlDispatcherFunc,
            dispatcher_data: *const c_void,
            data: *mut c_void,
        ) -> c_int;
    }

    #[repr(transparent)]
    struct SyncPtr<T>(*const T);
    // SAFETY: Static C interface descriptor pointers are immutable for process lifetime.
    unsafe impl<T> Sync for SyncPtr<T> {}

    static NULL_TYPES: [SyncPtr<WlInterface>; 5] = [
        SyncPtr(ptr::null()),
        SyncPtr(ptr::null()),
        SyncPtr(ptr::null()),
        SyncPtr(ptr::null()),
        SyncPtr(ptr::null()),
    ];

    static GET_SURFACE_TYPES: [SyncPtr<WlInterface>; 2] = [
        SyncPtr(ptr::addr_of!(WAFFLE_WEBGPU_SURFACE_V1_INTERFACE)),
        SyncPtr(ptr::addr_of!(wl_surface_interface)),
    ];

    static REDEEM_TICKET_TYPES: [SyncPtr<WlInterface>; 5] = [
        SyncPtr(ptr::addr_of!(wl_buffer_interface)),
        SyncPtr(ptr::null()),
        SyncPtr(ptr::null()),
        SyncPtr(ptr::null()),
        SyncPtr(ptr::null()),
    ];

    static MANAGER_REQUESTS: [WlMessage; 2] = [
        WlMessage {
            name: c"destroy".as_ptr(),
            signature: c"".as_ptr(),
            types: NULL_TYPES.as_ptr().cast(),
        },
        WlMessage {
            name: c"get_surface".as_ptr(),
            signature: c"no".as_ptr(),
            types: GET_SURFACE_TYPES.as_ptr().cast(),
        },
    ];

    pub static WAFFLE_WEBGPU_MANAGER_V1_INTERFACE: WlInterface = WlInterface {
        name: c"waffle_webgpu_manager_v1".as_ptr(),
        version: 1,
        method_count: 2,
        methods: MANAGER_REQUESTS.as_ptr(),
        event_count: 0,
        events: ptr::null(),
    };

    static SURFACE_REQUESTS: [WlMessage; 3] = [
        WlMessage {
            name: c"destroy".as_ptr(),
            signature: c"".as_ptr(),
            types: NULL_TYPES.as_ptr().cast(),
        },
        WlMessage {
            name: c"redeem_ticket".as_ptr(),
            signature: c"nuuuu".as_ptr(),
            types: REDEEM_TICKET_TYPES.as_ptr().cast(),
        },
        WlMessage {
            name: c"abandon_ticket".as_ptr(),
            signature: c"uu".as_ptr(),
            types: NULL_TYPES.as_ptr().cast(),
        },
    ];

    static SURFACE_EVENTS: [WlMessage; 2] = [
        WlMessage {
            name: c"bound".as_ptr(),
            signature: c"uu".as_ptr(),
            types: NULL_TYPES.as_ptr().cast(),
        },
        WlMessage {
            name: c"revoked".as_ptr(),
            signature: c"u".as_ptr(),
            types: NULL_TYPES.as_ptr().cast(),
        },
    ];

    pub static WAFFLE_WEBGPU_SURFACE_V1_INTERFACE: WlInterface = WlInterface {
        name: c"waffle_webgpu_surface_v1".as_ptr(),
        version: 1,
        method_count: 3,
        methods: SURFACE_REQUESTS.as_ptr(),
        event_count: 2,
        events: SURFACE_EVENTS.as_ptr(),
    };

    struct RegistryProbe {
        manager_name: Option<u32>,
    }

    unsafe extern "C" fn registry_dispatcher(
        _impl_data: *const c_void,
        _target: *mut c_void,
        opcode: u32,
        _msg: *const WlMessage,
        args: *mut WlArgument,
    ) -> c_int {
        if opcode != WL_REGISTRY_EVENT_GLOBAL {
            return 0;
        }
        // SAFETY: `impl_data` is a live `&mut RegistryProbe` during `wl_display_roundtrip_queue`.
        let probe = unsafe { &mut *(_impl_data as *mut RegistryProbe) };
        let name = unsafe { (*args.add(0)).u };
        let iface_ptr = unsafe { (*args.add(1)).s };
        if iface_ptr.is_null() {
            return 0;
        }
        let iface = unsafe { CStr::from_ptr(iface_ptr) };
        if iface == c"waffle_webgpu_manager_v1" {
            probe.manager_name = Some(name);
        }
        0
    }

    struct SurfaceEventsState {
        bound: Option<WaylandBindingInfo>,
        revoked: Option<WaylandRevokeReason>,
        live_buffers: Vec<*mut WlProxy>,
    }

    // SAFETY: Access to `SurfaceEventsState` is strictly serialized under `Mutex` on private-queue dispatch.
    unsafe impl Send for SurfaceEventsState {}

    unsafe extern "C" fn surface_dispatcher(
        impl_data: *const c_void,
        _target: *mut c_void,
        opcode: u32,
        _msg: *const WlMessage,
        args: *mut WlArgument,
    ) -> c_int {
        // SAFETY: `impl_data` points to the pinned Box<Mutex<SurfaceEventsState>> owned by LibWaylandSurface.
        let state_mutex = unsafe { &*(impl_data as *const Mutex<SurfaceEventsState>) };
        let mut state = state_mutex.lock().unwrap();
        if opcode == WAFFLE_WEBGPU_SURFACE_EVENT_BOUND {
            let binding_id = unsafe { (*args.add(0)).u };
            let resize_generation = unsafe { (*args.add(1)).u };
            state.bound = Some(WaylandBindingInfo {
                binding_id,
                resize_generation,
            });
        } else if opcode == WAFFLE_WEBGPU_SURFACE_EVENT_REVOKED {
            let reason = unsafe { (*args.add(0)).u };
            state.revoked = Some(WaylandRevokeReason::from_wire(reason));
        }
        0
    }

    unsafe extern "C" fn buffer_dispatcher(
        impl_data: *const c_void,
        target: *mut c_void,
        opcode: u32,
        _msg: *const WlMessage,
        _args: *mut WlArgument,
    ) -> c_int {
        if opcode != WL_BUFFER_EVENT_RELEASE {
            return 0;
        }
        let buf_proxy = target as *mut WlProxy;
        let state_mutex = unsafe { &*(impl_data as *const Mutex<SurfaceEventsState>) };
        if let Ok(mut state) = state_mutex.lock() {
            state.live_buffers.retain(|&p| p != buf_proxy);
        }
        // SAFETY: `buf_proxy` is a live `wl_buffer` proxy receiving `release`; destroy it cleanly.
        unsafe {
            wl_proxy_marshal_array_flags(
                buf_proxy,
                WL_BUFFER_DESTROY,
                ptr::null(),
                1,
                WL_MARSHAL_FLAG_DESTROY,
                ptr::null_mut(),
            );
        }
        0
    }

    pub struct LibWaylandSurface {
        display: *mut WlDisplay,
        wl_surface: *mut WlProxy,
        queue: *mut WlEventQueue,
        display_wrapper: *mut c_void,
        manager_proxy: *mut WlProxy,
        surface_proxy: *mut WlProxy,
        events: Box<Mutex<SurfaceEventsState>>,
        op_lock: Mutex<()>,
    }

    // SAFETY: All libwayland calls on this surface's private queue are serialized by `op_lock`.
    unsafe impl Send for LibWaylandSurface {}
    unsafe impl Sync for LibWaylandSurface {}

    impl fmt::Debug for LibWaylandSurface {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.debug_struct("LibWaylandSurface")
                .field("binding", &self.binding_info())
                .finish()
        }
    }

    impl LibWaylandSurface {
        pub unsafe fn bind(
            display_raw: *mut c_void,
            surface_raw: *mut c_void,
        ) -> Result<Self, WaylandBridgeError> {
            if display_raw.is_null() || surface_raw.is_null() {
                return Err(WaylandBridgeError::new(
                    "Wayland display or surface pointer is null",
                ));
            }
            let display = display_raw as *mut WlDisplay;
            let wl_surface = surface_raw as *mut WlProxy;
            let queue = unsafe { wl_display_create_queue(display) };
            if queue.is_null() {
                return Err(WaylandBridgeError::new(
                    "wl_display_create_queue returned null",
                ));
            }
            let display_wrapper = unsafe { wl_proxy_create_wrapper(display_raw) };
            if display_wrapper.is_null() {
                unsafe { wl_event_queue_destroy(queue) };
                return Err(WaylandBridgeError::new(
                    "wl_proxy_create_wrapper returned null",
                ));
            }
            unsafe { wl_proxy_set_queue(display_wrapper as *mut WlProxy, queue) };

            let mut reg_args = [WlArgument { n: 0 }];
            let registry = unsafe {
                wl_proxy_marshal_array_flags(
                    display_wrapper as *mut WlProxy,
                    WL_DISPLAY_GET_REGISTRY,
                    ptr::addr_of!(wl_registry_interface),
                    1,
                    0,
                    reg_args.as_mut_ptr(),
                )
            };
            if registry.is_null() {
                unsafe {
                    wl_proxy_wrapper_destroy(display_wrapper);
                    wl_event_queue_destroy(queue);
                }
                return Err(WaylandBridgeError::new("wl_display.get_registry failed"));
            }

            let mut probe = RegistryProbe { manager_name: None };
            unsafe {
                wl_proxy_add_dispatcher(
                    registry,
                    registry_dispatcher,
                    (&mut probe as *mut RegistryProbe).cast(),
                    ptr::null_mut(),
                );
            }
            if unsafe { wl_display_roundtrip_queue(display, queue) } < 0 {
                unsafe {
                    wl_proxy_destroy(registry);
                    wl_proxy_wrapper_destroy(display_wrapper);
                    wl_event_queue_destroy(queue);
                }
                return Err(WaylandBridgeError::new(
                    "wl_display_roundtrip_queue failed while probing globals",
                ));
            }

            let Some(manager_name) = probe.manager_name else {
                unsafe {
                    wl_proxy_destroy(registry);
                    wl_proxy_wrapper_destroy(display_wrapper);
                    wl_event_queue_destroy(queue);
                }
                return Err(WaylandBridgeError::new(
                    "compositor did not advertise waffle_webgpu_manager_v1",
                ));
            };

            let mut bind_args = [
                WlArgument { u: manager_name },
                WlArgument {
                    s: WAFFLE_WEBGPU_MANAGER_V1_INTERFACE.name,
                },
                WlArgument { u: 1 },
                WlArgument { n: 0 },
            ];
            let manager_proxy = unsafe {
                wl_proxy_marshal_array_flags(
                    registry,
                    WL_REGISTRY_BIND,
                    ptr::addr_of!(WAFFLE_WEBGPU_MANAGER_V1_INTERFACE),
                    1,
                    0,
                    bind_args.as_mut_ptr(),
                )
            };
            unsafe { wl_proxy_destroy(registry) };
            if manager_proxy.is_null() {
                unsafe {
                    wl_proxy_wrapper_destroy(display_wrapper);
                    wl_event_queue_destroy(queue);
                }
                return Err(WaylandBridgeError::new(
                    "failed to bind waffle_webgpu_manager_v1",
                ));
            }

            let mut get_surface_args = [
                WlArgument { n: 0 },
                WlArgument {
                    o: wl_surface as *mut WlObject,
                },
            ];
            let surface_proxy = unsafe {
                wl_proxy_marshal_array_flags(
                    manager_proxy,
                    WAFFLE_WEBGPU_MANAGER_GET_SURFACE,
                    ptr::addr_of!(WAFFLE_WEBGPU_SURFACE_V1_INTERFACE),
                    1,
                    0,
                    get_surface_args.as_mut_ptr(),
                )
            };
            if surface_proxy.is_null() {
                unsafe {
                    wl_proxy_marshal_array_flags(
                        manager_proxy,
                        WAFFLE_WEBGPU_MANAGER_DESTROY,
                        ptr::null(),
                        1,
                        WL_MARSHAL_FLAG_DESTROY,
                        ptr::null_mut(),
                    );
                    wl_proxy_wrapper_destroy(display_wrapper);
                    wl_event_queue_destroy(queue);
                }
                return Err(WaylandBridgeError::new(
                    "waffle_webgpu_manager_v1.get_surface failed",
                ));
            }

            let events = Box::new(Mutex::new(SurfaceEventsState {
                bound: None,
                revoked: None,
                live_buffers: Vec::new(),
            }));
            unsafe {
                wl_proxy_add_dispatcher(
                    surface_proxy,
                    surface_dispatcher,
                    (&*events as *const Mutex<SurfaceEventsState>).cast(),
                    ptr::null_mut(),
                );
            }
            let rt = unsafe { wl_display_roundtrip_queue(display, queue) };
            let bound = events.lock().unwrap().bound;
            if rt < 0 || bound.is_none() {
                let this = Self {
                    display,
                    wl_surface,
                    queue,
                    display_wrapper,
                    manager_proxy,
                    surface_proxy,
                    events,
                    op_lock: Mutex::new(()),
                };
                drop(this);
                return Err(WaylandBridgeError::new(
                    "waffle_webgpu_surface_v1.bound not received",
                ));
            }

            Ok(Self {
                display,
                wl_surface,
                queue,
                display_wrapper,
                manager_proxy,
                surface_proxy,
                events,
                op_lock: Mutex::new(()),
            })
        }
    }

    impl WaylandSurfaceBridge for LibWaylandSurface {
        fn binding_info(&self) -> WaylandBindingInfo {
            self.events
                .lock()
                .unwrap()
                .bound
                .unwrap_or(WaylandBindingInfo {
                    binding_id: 0,
                    resize_generation: 0,
                })
        }

        fn redeem_and_commit(
            &self,
            ticket: u32,
            width: u32,
            height: u32,
        ) -> Result<(), WaylandBridgeError> {
            let _guard = self.op_lock.lock().unwrap();
            unsafe { wl_display_dispatch_queue_pending(self.display, self.queue) };
            let info = self.binding_info();
            if self.revoke_reason().is_some() || info.binding_id == 0 {
                return Err(WaylandBridgeError::new("waffle_webgpu_surface_v1 revoked"));
            }

            let mut redeem_args = [
                WlArgument { n: 0 },
                WlArgument { u: ticket },
                WlArgument {
                    u: info.resize_generation,
                },
                WlArgument { u: width },
                WlArgument { u: height },
            ];
            let buffer_proxy = unsafe {
                wl_proxy_marshal_array_flags(
                    self.surface_proxy,
                    WAFFLE_WEBGPU_SURFACE_REDEEM_TICKET,
                    ptr::addr_of!(wl_buffer_interface),
                    1,
                    0,
                    redeem_args.as_mut_ptr(),
                )
            };
            if buffer_proxy.is_null() {
                return Err(WaylandBridgeError::new(
                    "waffle_webgpu_surface_v1.redeem_ticket returned null",
                ));
            }

            unsafe {
                wl_proxy_add_dispatcher(
                    buffer_proxy,
                    buffer_dispatcher,
                    (&*self.events as *const Mutex<SurfaceEventsState>).cast(),
                    ptr::null_mut(),
                );
            }
            self.events.lock().unwrap().live_buffers.push(buffer_proxy);

            let surface_ver = unsafe { wl_proxy_get_version(self.wl_surface) }.max(1);
            let mut attach_args = [
                WlArgument {
                    o: buffer_proxy as *mut WlObject,
                },
                WlArgument { i: 0 },
                WlArgument { i: 0 },
            ];
            unsafe {
                wl_proxy_marshal_array_flags(
                    self.wl_surface,
                    WL_SURFACE_ATTACH,
                    ptr::null(),
                    surface_ver,
                    0,
                    attach_args.as_mut_ptr(),
                );
            }

            let damage_op = if surface_ver >= 4 {
                WL_SURFACE_DAMAGE_BUFFER
            } else {
                WL_SURFACE_DAMAGE
            };
            let mut damage_args = [
                WlArgument { i: 0 },
                WlArgument { i: 0 },
                WlArgument { i: width as i32 },
                WlArgument { i: height as i32 },
            ];
            unsafe {
                wl_proxy_marshal_array_flags(
                    self.wl_surface,
                    damage_op,
                    ptr::null(),
                    surface_ver,
                    0,
                    damage_args.as_mut_ptr(),
                );
                wl_proxy_marshal_array_flags(
                    self.wl_surface,
                    WL_SURFACE_COMMIT,
                    ptr::null(),
                    surface_ver,
                    0,
                    ptr::null_mut(),
                );
                wl_display_flush(self.display);
            }
            Ok(())
        }

        fn abandon_ticket(&self, ticket: u32) -> Result<(), WaylandBridgeError> {
            let _guard = self.op_lock.lock().unwrap();
            let info = self.binding_info();
            let mut args = [
                WlArgument { u: ticket },
                WlArgument {
                    u: info.resize_generation,
                },
            ];
            unsafe {
                wl_proxy_marshal_array_flags(
                    self.surface_proxy,
                    WAFFLE_WEBGPU_SURFACE_ABANDON_TICKET,
                    ptr::null(),
                    1,
                    0,
                    args.as_mut_ptr(),
                );
                wl_display_flush(self.display);
            }
            Ok(())
        }

        fn poll_private_queue(&self) {
            let _guard = self.op_lock.lock().unwrap();
            unsafe { wl_display_dispatch_queue_pending(self.display, self.queue) };
        }

        fn revoke_reason(&self) -> Option<WaylandRevokeReason> {
            self.events.lock().unwrap().revoked
        }
    }

    impl Drop for LibWaylandSurface {
        fn drop(&mut self) {
            let _guard = self.op_lock.lock().unwrap();
            unsafe { wl_display_dispatch_queue_pending(self.display, self.queue) };
            let remaining: Vec<*mut WlProxy> =
                core::mem::take(&mut self.events.lock().unwrap().live_buffers);
            for buf_proxy in remaining {
                unsafe {
                    wl_proxy_marshal_array_flags(
                        buf_proxy,
                        WL_BUFFER_DESTROY,
                        ptr::null(),
                        1,
                        WL_MARSHAL_FLAG_DESTROY,
                        ptr::null_mut(),
                    );
                }
            }
            unsafe {
                wl_proxy_marshal_array_flags(
                    self.surface_proxy,
                    WAFFLE_WEBGPU_SURFACE_DESTROY,
                    ptr::null(),
                    1,
                    WL_MARSHAL_FLAG_DESTROY,
                    ptr::null_mut(),
                );
                wl_proxy_marshal_array_flags(
                    self.manager_proxy,
                    WAFFLE_WEBGPU_MANAGER_DESTROY,
                    ptr::null(),
                    1,
                    WL_MARSHAL_FLAG_DESTROY,
                    ptr::null_mut(),
                );
                wl_display_flush(self.display);
                wl_proxy_wrapper_destroy(self.display_wrapper);
                wl_event_queue_destroy(self.queue);
            }
        }
    }
}

impl WaylandBridgeFactory for LibWaylandBridgeFactory {
    unsafe fn bind_surface(
        &self,
        display: *mut c_void,
        surface: *mut c_void,
    ) -> Result<Arc<dyn WaylandSurfaceBridge>, WaylandBridgeError> {
        #[cfg(target_os = "waffle")]
        {
            let bound = unsafe { sys::LibWaylandSurface::bind(display, surface)? };
            Ok(Arc::new(bound))
        }
        #[cfg(not(target_os = "waffle"))]
        {
            let _ = (display, surface);
            Err(WaylandBridgeError::new(
                "LibWaylandBridgeFactory requires target_os = \"waffle\"; inject a custom WaylandBridgeFactory in host tests",
            ))
        }
    }
}
