//! The Wayland side of the example, over the static C `libwayland-client`.
//!
//! Every object uses `wl_proxy_add_dispatcher`, so events arrive as an opcode and an argument
//! array on the default queue. `waffle-wgpu` keeps its own objects on a private queue.

use core::cell::Cell;
use core::ffi::{CStr, c_char, c_int, c_void};
use core::ptr::{self, NonNull};

use crate::render::{Frame, Renderer};

const TITLE: &CStr = c"waffle-wgpu-triangle";
const DEFAULT_SIZE: u32 = 256;
/// Print a frame marker on the first frame and then once per this many frames.
const FRAME_MARKER_PERIOD: u64 = 60;

const WL_MARSHAL_FLAG_DESTROY: u32 = 1;
const WL_SEAT_CAPABILITY_POINTER: u32 = 1;
const WL_POINTER_BUTTON_STATE_PRESSED: u32 = 1;

const WL_DISPLAY_SYNC: u32 = 0;
const WL_DISPLAY_GET_REGISTRY: u32 = 1;
const WL_REGISTRY_BIND: u32 = 0;
const WL_REGISTRY_EVENT_GLOBAL: u32 = 0;
const WL_COMPOSITOR_CREATE_SURFACE: u32 = 0;
const WL_SURFACE_DESTROY: u32 = 0;
const WL_SURFACE_FRAME: u32 = 3;
const WL_SURFACE_COMMIT: u32 = 6;
const WL_CALLBACK_EVENT_DONE: u32 = 0;
const WL_SEAT_GET_POINTER: u32 = 0;
const WL_SEAT_EVENT_CAPABILITIES: u32 = 0;
const WL_POINTER_EVENT_BUTTON: u32 = 3;

const XDG_WM_BASE_DESTROY: u32 = 0;
const XDG_WM_BASE_GET_XDG_SURFACE: u32 = 2;
const XDG_WM_BASE_PONG: u32 = 3;
const XDG_WM_BASE_EVENT_PING: u32 = 0;
const XDG_SURFACE_DESTROY: u32 = 0;
const XDG_SURFACE_GET_TOPLEVEL: u32 = 1;
const XDG_SURFACE_ACK_CONFIGURE: u32 = 4;
const XDG_SURFACE_EVENT_CONFIGURE: u32 = 0;
const XDG_TOPLEVEL_DESTROY: u32 = 0;
const XDG_TOPLEVEL_SET_TITLE: u32 = 2;
const XDG_TOPLEVEL_SET_APP_ID: u32 = 3;
const XDG_TOPLEVEL_EVENT_CONFIGURE: u32 = 0;
const XDG_TOPLEVEL_EVENT_CLOSE: u32 = 1;

/// The highest versions this client implements.
const COMPOSITOR_VERSION: u32 = 4;
const XDG_WM_BASE_VERSION: u32 = 1;
const SEAT_VERSION: u32 = 1;

#[repr(C)]
struct WlProxy {
    _private: [u8; 0],
}

#[repr(C)]
#[derive(Clone, Copy)]
union WlArgument {
    i: i32,
    u: u32,
    s: *const c_char,
    o: *mut WlProxy,
    n: u32,
}

#[repr(C)]
struct WlMessage {
    name: *const c_char,
    signature: *const c_char,
    types: *const *const WlInterface,
}

#[repr(C)]
struct WlInterface {
    name: *const c_char,
    version: c_int,
    method_count: c_int,
    methods: *const WlMessage,
    event_count: c_int,
    events: *const WlMessage,
}

// SAFETY: Interface tables are immutable static data shared with libwayland.
unsafe impl Sync for WlMessage {}
unsafe impl Sync for WlInterface {}

type Dispatcher = unsafe extern "C" fn(
    data: *const c_void,
    target: *mut c_void,
    opcode: u32,
    message: *const WlMessage,
    args: *mut WlArgument,
) -> c_int;

#[link(name = "wayland-client")]
#[link(name = "ffi")]
unsafe extern "C" {
    static wl_registry_interface: WlInterface;
    static wl_compositor_interface: WlInterface;
    static wl_surface_interface: WlInterface;
    static wl_callback_interface: WlInterface;
    static wl_seat_interface: WlInterface;
    static wl_pointer_interface: WlInterface;

    fn wl_display_connect(name: *const c_char) -> *mut WlProxy;
    fn wl_display_disconnect(display: *mut WlProxy);
    fn wl_display_roundtrip(display: *mut WlProxy) -> c_int;
    fn wl_display_dispatch(display: *mut WlProxy) -> c_int;
    fn wl_display_dispatch_pending(display: *mut WlProxy) -> c_int;
    fn wl_display_flush(display: *mut WlProxy) -> c_int;
    fn wl_proxy_get_version(proxy: *mut WlProxy) -> u32;
    fn wl_proxy_destroy(proxy: *mut WlProxy);
    fn wl_proxy_marshal_array_flags(
        proxy: *mut WlProxy,
        opcode: u32,
        interface: *const WlInterface,
        version: u32,
        flags: u32,
        args: *mut WlArgument,
    ) -> *mut WlProxy;
    fn wl_proxy_add_dispatcher(
        proxy: *mut WlProxy,
        dispatcher: Dispatcher,
        dispatcher_data: *const c_void,
        data: *mut c_void,
    ) -> c_int;
}

/// A static pointer table entry. Null entries skip libwayland's object type checks.
#[repr(transparent)]
struct TypeRef(*const WlInterface);
// SAFETY: Points only at immutable static interface tables.
unsafe impl Sync for TypeRef {}

static NO_TYPES: [TypeRef; 4] = [
    TypeRef(ptr::null()),
    TypeRef(ptr::null()),
    TypeRef(ptr::null()),
    TypeRef(ptr::null()),
];

const fn message(name: &'static CStr, signature: &'static CStr) -> WlMessage {
    WlMessage {
        name: name.as_ptr(),
        signature: signature.as_ptr(),
        types: NO_TYPES.as_ptr().cast(),
    }
}

// Requests and events from stable xdg-shell, which libwayland-client does not ship.
static XDG_WM_BASE_REQUESTS: [WlMessage; 4] = [
    message(c"destroy", c""),
    message(c"create_positioner", c"n"),
    message(c"get_xdg_surface", c"no"),
    message(c"pong", c"u"),
];
static XDG_WM_BASE_EVENTS: [WlMessage; 1] = [message(c"ping", c"u")];
static XDG_WM_BASE_INTERFACE: WlInterface = WlInterface {
    name: c"xdg_wm_base".as_ptr(),
    version: XDG_WM_BASE_VERSION as c_int,
    method_count: XDG_WM_BASE_REQUESTS.len() as c_int,
    methods: XDG_WM_BASE_REQUESTS.as_ptr(),
    event_count: XDG_WM_BASE_EVENTS.len() as c_int,
    events: XDG_WM_BASE_EVENTS.as_ptr(),
};

static XDG_SURFACE_REQUESTS: [WlMessage; 5] = [
    message(c"destroy", c""),
    message(c"get_toplevel", c"n"),
    message(c"get_popup", c"n?oo"),
    message(c"set_window_geometry", c"iiii"),
    message(c"ack_configure", c"u"),
];
static XDG_SURFACE_EVENTS: [WlMessage; 1] = [message(c"configure", c"u")];
static XDG_SURFACE_INTERFACE: WlInterface = WlInterface {
    name: c"xdg_surface".as_ptr(),
    version: XDG_WM_BASE_VERSION as c_int,
    method_count: XDG_SURFACE_REQUESTS.len() as c_int,
    methods: XDG_SURFACE_REQUESTS.as_ptr(),
    event_count: XDG_SURFACE_EVENTS.len() as c_int,
    events: XDG_SURFACE_EVENTS.as_ptr(),
};

static XDG_TOPLEVEL_REQUESTS: [WlMessage; 14] = [
    message(c"destroy", c""),
    message(c"set_parent", c"?o"),
    message(c"set_title", c"s"),
    message(c"set_app_id", c"s"),
    message(c"show_window_menu", c"ouii"),
    message(c"move", c"ou"),
    message(c"resize", c"ouu"),
    message(c"set_max_size", c"ii"),
    message(c"set_min_size", c"ii"),
    message(c"set_maximized", c""),
    message(c"unset_maximized", c""),
    message(c"set_fullscreen", c"?o"),
    message(c"unset_fullscreen", c""),
    message(c"set_minimized", c""),
];
static XDG_TOPLEVEL_EVENTS: [WlMessage; 2] =
    [message(c"configure", c"iia"), message(c"close", c"")];
static XDG_TOPLEVEL_INTERFACE: WlInterface = WlInterface {
    name: c"xdg_toplevel".as_ptr(),
    version: XDG_WM_BASE_VERSION as c_int,
    method_count: XDG_TOPLEVEL_REQUESTS.len() as c_int,
    methods: XDG_TOPLEVEL_REQUESTS.as_ptr(),
    event_count: XDG_TOPLEVEL_EVENTS.len() as c_int,
    events: XDG_TOPLEVEL_EVENTS.as_ptr(),
};

/// Sentinel for verifying `waffle-wgpu`'s private queue never dispatches the default queue.
#[derive(Default)]
struct SyncSentinel {
    done: Cell<bool>,
}

unsafe extern "C" fn on_sync_done(
    data: *const c_void,
    target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    _args: *mut WlArgument,
) -> c_int {
    if opcode != WL_CALLBACK_EVENT_DONE {
        return 0;
    }
    // SAFETY: `data` is the `SyncSentinel` registered in `queue_sync_sentinel`.
    let sentinel = unsafe { &*data.cast::<SyncSentinel>() };
    sentinel.done.set(true);
    unsafe { wl_proxy_destroy(target.cast()) };
    0
}

/// Queues a `wl_display.sync` callback on the application's default queue.
unsafe fn queue_sync_sentinel(
    connection: &Connection,
    sentinel: &SyncSentinel,
) -> Result<(), String> {
    let interface = &raw const wl_callback_interface;
    let mut args = [WlArgument { n: 0 }];
    let callback = unsafe { request(connection.ptr(), WL_DISPLAY_SYNC, interface, &mut args) };
    let callback = NonNull::new(callback).ok_or("wl_display.sync failed")?;
    sentinel.done.set(false);
    unsafe { listen(callback, on_sync_done, sentinel) };
    Ok(())
}

/// Verifies `sentinel` stayed queued on the default queue through a `waffle-wgpu` call and then
/// fires when the application dispatches its own default queue.
fn verify_sync_sentinel(
    connection: &Connection,
    sentinel: &SyncSentinel,
    phase: &str,
) -> Result<(), String> {
    if sentinel.done.get() {
        return Err(format!(
            "waffle-wgpu dispatched an application callback on the default queue during {phase}"
        ));
    }
    if unsafe { wl_display_dispatch_pending(connection.ptr()) } < 0 {
        return Err("wl_display_dispatch_pending failed".into());
    }
    if !sentinel.done.get() {
        return Err(format!(
            "application callback sentinel was not pending on the default queue after {phase}"
        ));
    }
    Ok(())
}

/// Rebinds the GPU surface while verifying the private queue does not re-enter default callbacks.
fn rebind_checked(
    connection: &Connection,
    renderer: &mut Renderer,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let sentinel = SyncSentinel::default();
    unsafe { queue_sync_sentinel(connection, &sentinel) }?;
    renderer.rebind(width, height)?;
    verify_sync_sentinel(connection, &sentinel, "surface rebind")
}

/// Globals from the registry: (name, version) for each interface the client binds.
#[derive(Default)]
struct Globals {
    compositor: Cell<Option<(u32, u32)>>,
    wm_base: Cell<Option<(u32, u32)>>,
    seat: Cell<Option<(u32, u32)>>,
    webgpu: Cell<bool>,
}

/// Window state written by event dispatchers and read by the frame loop.
#[derive(Default)]
struct Window {
    /// Size from the latest `xdg_toplevel.configure`, applied on `xdg_surface.configure`.
    pending: Cell<(u32, u32)>,
    size: Cell<(u32, u32)>,
    configured: Cell<bool>,
    closed: Cell<bool>,
    frame_done: Cell<bool>,
    seat: Cell<Option<NonNull<WlProxy>>>,
    pointer: Cell<Option<NonNull<WlProxy>>>,
}

/// Sends a request. `interface` names the new object's interface for requests that create one.
///
/// # Safety
/// `proxy` must be live and `args` must match the request's signature.
unsafe fn request(
    proxy: *mut WlProxy,
    opcode: u32,
    interface: *const WlInterface,
    args: &mut [WlArgument],
) -> *mut WlProxy {
    unsafe {
        let version = wl_proxy_get_version(proxy);
        wl_proxy_marshal_array_flags(proxy, opcode, interface, version, 0, args.as_mut_ptr())
    }
}

/// Sends a destructor request and frees the proxy.
unsafe fn destroy(proxy: *mut WlProxy, opcode: u32) {
    unsafe {
        let version = wl_proxy_get_version(proxy);
        let flags = WL_MARSHAL_FLAG_DESTROY;
        wl_proxy_marshal_array_flags(proxy, opcode, ptr::null(), version, flags, ptr::null_mut());
    }
}

/// Binds a global at `version` from the registry.
unsafe fn bind(
    registry: *mut WlProxy,
    name: u32,
    interface: &'static WlInterface,
    version: u32,
) -> Result<NonNull<WlProxy>, String> {
    let mut args = [
        WlArgument { u: name },
        WlArgument { s: interface.name },
        WlArgument { u: version },
        WlArgument { n: 0 },
    ];
    let proxy = unsafe {
        wl_proxy_marshal_array_flags(
            registry,
            WL_REGISTRY_BIND,
            interface,
            version,
            0,
            args.as_mut_ptr(),
        )
    };
    NonNull::new(proxy).ok_or_else(|| format!("binding global {name} failed"))
}

unsafe fn listen<T>(proxy: NonNull<WlProxy>, dispatcher: Dispatcher, state: &T) {
    let data = (state as *const T).cast();
    unsafe { wl_proxy_add_dispatcher(proxy.as_ptr(), dispatcher, data, ptr::null_mut()) };
}

unsafe extern "C" fn on_registry(
    data: *const c_void,
    _target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    args: *mut WlArgument,
) -> c_int {
    if opcode != WL_REGISTRY_EVENT_GLOBAL {
        return 0;
    }
    // SAFETY: `data` is the `Globals` registered in `run`, and `global` carries (u, s, u).
    let globals = unsafe { &*data.cast::<Globals>() };
    let (name, interface, version) = unsafe { ((*args).u, (*args.add(1)).s, (*args.add(2)).u) };
    if interface.is_null() {
        return 0;
    }
    let interface = unsafe { CStr::from_ptr(interface) };
    let entry = Some((name, version));
    match interface.to_bytes() {
        b"wl_compositor" => globals.compositor.set(entry),
        b"xdg_wm_base" => globals.wm_base.set(entry),
        b"wl_seat" => globals.seat.set(entry),
        b"waffle_webgpu_manager_v1" => globals.webgpu.set(true),
        _ => {}
    }
    0
}

unsafe extern "C" fn on_wm_base(
    _data: *const c_void,
    target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    args: *mut WlArgument,
) -> c_int {
    if opcode != XDG_WM_BASE_EVENT_PING {
        return 0;
    }
    let mut pong = [WlArgument {
        u: unsafe { (*args).u },
    }];
    unsafe { request(target.cast(), XDG_WM_BASE_PONG, ptr::null(), &mut pong) };
    0
}

unsafe extern "C" fn on_xdg_surface(
    data: *const c_void,
    target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    args: *mut WlArgument,
) -> c_int {
    if opcode != XDG_SURFACE_EVENT_CONFIGURE {
        return 0;
    }
    // SAFETY: `data` is the `Window` registered in `run`.
    let window = unsafe { &*data.cast::<Window>() };
    let mut ack = [WlArgument {
        u: unsafe { (*args).u },
    }];
    unsafe {
        request(
            target.cast(),
            XDG_SURFACE_ACK_CONFIGURE,
            ptr::null(),
            &mut ack,
        )
    };
    window.size.set(window.pending.get());
    window.configured.set(true);
    0
}

unsafe extern "C" fn on_toplevel(
    data: *const c_void,
    _target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    args: *mut WlArgument,
) -> c_int {
    // SAFETY: `data` is the `Window` registered in `run`.
    let window = unsafe { &*data.cast::<Window>() };
    if opcode == XDG_TOPLEVEL_EVENT_CLOSE {
        window.closed.set(true);
        return 0;
    }
    if opcode != XDG_TOPLEVEL_EVENT_CONFIGURE {
        return 0;
    }
    let (width, height) = unsafe { ((*args).i, (*args.add(1)).i) };
    // Zero leaves the size to the client. Keep the current size then.
    let current = window.size.get();
    let width = u32::try_from(width)
        .ok()
        .filter(|&w| w > 0)
        .unwrap_or(current.0);
    let height = u32::try_from(height)
        .ok()
        .filter(|&h| h > 0)
        .unwrap_or(current.1);
    window.pending.set((width, height));
    0
}

unsafe extern "C" fn on_frame_done(
    data: *const c_void,
    target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    _args: *mut WlArgument,
) -> c_int {
    if opcode != WL_CALLBACK_EVENT_DONE {
        return 0;
    }
    // SAFETY: `data` is the `Window` registered in `run`. The callback is single-use.
    let window = unsafe { &*data.cast::<Window>() };
    window.frame_done.set(true);
    unsafe { wl_proxy_destroy(target.cast()) };
    0
}

unsafe extern "C" fn on_seat(
    data: *const c_void,
    target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    args: *mut WlArgument,
) -> c_int {
    // SAFETY: `data` is the `Window` registered in `run`.
    let window = unsafe { &*data.cast::<Window>() };
    if opcode != WL_SEAT_EVENT_CAPABILITIES || window.pointer.get().is_some() {
        return 0;
    }
    if unsafe { (*args).u } & WL_SEAT_CAPABILITY_POINTER == 0 {
        return 0;
    }
    let mut args = [WlArgument { n: 0 }];
    let interface = &raw const wl_pointer_interface;
    let pointer = unsafe { request(target.cast(), WL_SEAT_GET_POINTER, interface, &mut args) };
    let Some(pointer) = NonNull::new(pointer) else {
        return 0;
    };
    unsafe { listen(pointer, on_pointer, window) };
    window.pointer.set(Some(pointer));
    0
}

unsafe extern "C" fn on_pointer(
    _data: *const c_void,
    _target: *mut c_void,
    opcode: u32,
    _message: *const WlMessage,
    args: *mut WlArgument,
) -> c_int {
    if opcode != WL_POINTER_EVENT_BUTTON {
        return 0;
    }
    // wl_pointer.button carries (serial, time, button, state).
    let (button, state) = unsafe { ((*args.add(2)).u, (*args.add(3)).u) };
    if state == WL_POINTER_BUTTON_STATE_PRESSED {
        println!("WGPU_TRIANGLE_CLICK button={button}");
    }
    0
}

/// Objects that make up the toplevel window, destroyed in reverse order.
struct Toplevel {
    surface: NonNull<WlProxy>,
    xdg_surface: NonNull<WlProxy>,
    toplevel: NonNull<WlProxy>,
}

impl Toplevel {
    unsafe fn create(
        compositor: NonNull<WlProxy>,
        wm_base: NonNull<WlProxy>,
        window: &Window,
    ) -> Result<Self, String> {
        let surface = unsafe {
            let interface = &raw const wl_surface_interface;
            request(
                compositor.as_ptr(),
                WL_COMPOSITOR_CREATE_SURFACE,
                interface,
                &mut [WlArgument { n: 0 }],
            )
        };
        let surface = NonNull::new(surface).ok_or("wl_compositor.create_surface failed")?;
        let mut args = [
            WlArgument { n: 0 },
            WlArgument {
                o: surface.as_ptr(),
            },
        ];
        let xdg_surface = unsafe {
            let interface = &raw const XDG_SURFACE_INTERFACE;
            request(
                wm_base.as_ptr(),
                XDG_WM_BASE_GET_XDG_SURFACE,
                interface,
                &mut args,
            )
        };
        let xdg_surface = NonNull::new(xdg_surface).ok_or("xdg_wm_base.get_xdg_surface failed")?;
        unsafe { listen(xdg_surface, on_xdg_surface, window) };
        let toplevel = unsafe {
            let interface = &raw const XDG_TOPLEVEL_INTERFACE;
            request(
                xdg_surface.as_ptr(),
                XDG_SURFACE_GET_TOPLEVEL,
                interface,
                &mut [WlArgument { n: 0 }],
            )
        };
        let toplevel = NonNull::new(toplevel).ok_or("xdg_surface.get_toplevel failed")?;
        unsafe { listen(toplevel, on_toplevel, window) };
        for opcode in [XDG_TOPLEVEL_SET_TITLE, XDG_TOPLEVEL_SET_APP_ID] {
            let mut args = [WlArgument { s: TITLE.as_ptr() }];
            unsafe { request(toplevel.as_ptr(), opcode, ptr::null(), &mut args) };
        }
        // The first commit carries no buffer and asks for the initial configure.
        unsafe { request(surface.as_ptr(), WL_SURFACE_COMMIT, ptr::null(), &mut []) };
        Ok(Self {
            surface,
            xdg_surface,
            toplevel,
        })
    }

    /// Requests a frame callback that the next commit carries.
    unsafe fn request_frame(&self, window: &Window) -> Result<(), String> {
        let interface = &raw const wl_callback_interface;
        let mut args = [WlArgument { n: 0 }];
        let callback = unsafe {
            request(
                self.surface.as_ptr(),
                WL_SURFACE_FRAME,
                interface,
                &mut args,
            )
        };
        let callback = NonNull::new(callback).ok_or("wl_surface.frame failed")?;
        window.frame_done.set(false);
        unsafe { listen(callback, on_frame_done, window) };
        Ok(())
    }

    unsafe fn commit(&self) {
        unsafe {
            request(
                self.surface.as_ptr(),
                WL_SURFACE_COMMIT,
                ptr::null(),
                &mut [],
            )
        };
    }
}

impl Drop for Toplevel {
    fn drop(&mut self) {
        unsafe {
            destroy(self.toplevel.as_ptr(), XDG_TOPLEVEL_DESTROY);
            destroy(self.xdg_surface.as_ptr(), XDG_SURFACE_DESTROY);
            destroy(self.surface.as_ptr(), WL_SURFACE_DESTROY);
        }
    }
}

/// Owns the display connection and disconnects last.
struct Connection(NonNull<WlProxy>);

impl Connection {
    fn open() -> Result<Self, String> {
        let display = unsafe { wl_display_connect(ptr::null()) };
        NonNull::new(display)
            .map(Self)
            .ok_or_else(|| "cannot connect to the Wayland display".into())
    }

    fn ptr(&self) -> *mut WlProxy {
        self.0.as_ptr()
    }

    /// Blocks for the next batch of events and dispatches them.
    fn dispatch(&self) -> Result<(), String> {
        if unsafe { wl_display_dispatch(self.ptr()) } < 0 {
            return Err("the Wayland connection failed".into());
        }
        Ok(())
    }

    fn roundtrip(&self) -> Result<(), String> {
        if unsafe { wl_display_roundtrip(self.ptr()) } < 0 {
            return Err("the Wayland roundtrip failed".into());
        }
        Ok(())
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        unsafe {
            wl_display_flush(self.ptr());
            wl_display_disconnect(self.ptr());
        }
    }
}

fn global(entry: Option<(u32, u32)>, name: &str) -> Result<(u32, u32), String> {
    entry.ok_or_else(|| format!("the compositor does not offer {name}"))
}

pub fn run() -> Result<(), String> {
    let connection = Connection::open()?;
    let display = connection.ptr();
    let globals = Globals::default();
    let window = Window {
        size: Cell::new((DEFAULT_SIZE, DEFAULT_SIZE)),
        pending: Cell::new((DEFAULT_SIZE, DEFAULT_SIZE)),
        ..Default::default()
    };

    let mut args = [WlArgument { n: 0 }];
    let registry = unsafe {
        let interface = &raw const wl_registry_interface;
        request(display, WL_DISPLAY_GET_REGISTRY, interface, &mut args)
    };
    let registry = NonNull::new(registry).ok_or("wl_display.get_registry failed")?;
    unsafe { listen(registry, on_registry, &globals) };
    connection.roundtrip()?;
    if !globals.webgpu.get() {
        return Err("the compositor does not offer waffle_webgpu_manager_v1".into());
    }

    let (name, version) = global(globals.compositor.get(), "wl_compositor")?;
    let compositor = unsafe {
        bind(
            registry.as_ptr(),
            name,
            &wl_compositor_interface,
            version.min(COMPOSITOR_VERSION),
        )
    }?;
    let (name, version) = global(globals.wm_base.get(), "xdg_wm_base")?;
    let wm_base = unsafe {
        bind(
            registry.as_ptr(),
            name,
            &XDG_WM_BASE_INTERFACE,
            version.min(XDG_WM_BASE_VERSION),
        )
    }?;
    unsafe { listen(wm_base, on_wm_base, &window) };
    if let Some((name, version)) = globals.seat.get() {
        let seat = unsafe {
            bind(
                registry.as_ptr(),
                name,
                &wl_seat_interface,
                version.min(SEAT_VERSION),
            )
        }?;
        unsafe { listen(seat, on_seat, &window) };
        window.seat.set(Some(seat));
    }

    let toplevel = unsafe { Toplevel::create(compositor, wm_base, &window) }?;
    while !window.configured.get() {
        connection.dispatch()?;
    }

    let (width, height) = window.size.get();
    let startup_sentinel = SyncSentinel::default();
    unsafe { queue_sync_sentinel(&connection, &startup_sentinel) }?;
    let mut renderer =
        unsafe { Renderer::new(connection.0.cast(), toplevel.surface.cast(), width, height) }?;
    if startup_sentinel.done.get() {
        return Err(
            "waffle-wgpu dispatched an application callback on the default queue during surface bind"
                .into(),
        );
    }
    let result = frame_loop(
        &connection,
        &toplevel,
        &window,
        &mut renderer,
        &startup_sentinel,
    );
    drop(renderer);
    drop(toplevel);
    release_input(&window);
    unsafe {
        destroy(wm_base.as_ptr(), XDG_WM_BASE_DESTROY);
        wl_proxy_destroy(compositor.as_ptr());
        wl_proxy_destroy(registry.as_ptr());
    }
    result?;
    println!("WGPU_TRIANGLE_CLOSED");
    Ok(())
}

fn release_input(window: &Window) {
    // Version 1 seats and pointers have no destructor requests.
    for proxy in [window.pointer.take(), window.seat.take()]
        .into_iter()
        .flatten()
    {
        unsafe { wl_proxy_destroy(proxy.as_ptr()) };
    }
}

/// Draws one frame per `wl_surface.frame` callback until the toplevel is closed.
fn frame_loop(
    connection: &Connection,
    toplevel: &Toplevel,
    window: &Window,
    renderer: &mut Renderer,
    startup_sentinel: &SyncSentinel,
) -> Result<(), String> {
    let mut drawn = window.size.get();
    let mut index = 0u64;
    let mut verify_startup = true;
    while !window.closed.get() {
        let size = window.size.get();
        if size != drawn {
            rebind_checked(connection, renderer, size.0, size.1)?;
            drawn = size;
        }
        unsafe { toplevel.request_frame(window) }?;
        let frame = renderer.draw(index);
        if verify_startup {
            verify_startup = false;
            verify_sync_sentinel(connection, startup_sentinel, "first draw and present")?;
        }
        match frame {
            Frame::Presented => {
                index += 1;
                report_frame(index);
            }
            // Commit without a buffer so the frame callback still arrives.
            Frame::Skipped => unsafe { toplevel.commit() },
            Frame::Lost => {
                unsafe {
                    toplevel.commit();
                    wl_display_dispatch_pending(connection.ptr());
                }
                if window.closed.get() {
                    break;
                }
                let current = window.size.get();
                rebind_checked(connection, renderer, current.0, current.1)?;
                drawn = current;
            }
        }
        unsafe { wl_display_flush(connection.ptr()) };
        while !window.frame_done.get() && !window.closed.get() {
            connection.dispatch()?;
        }
        unsafe { wl_display_dispatch_pending(connection.ptr()) };
    }
    Ok(())
}

fn report_frame(index: u64) {
    if index == 1 || index % FRAME_MARKER_PERIOD == 0 {
        println!("WGPU_TRIANGLE_FRAME {index}");
    }
}
