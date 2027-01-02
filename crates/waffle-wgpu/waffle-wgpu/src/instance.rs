//! `WaffleInstance` implementing `wgpu::custom::InstanceInterface`.

use std::pin::Pin;
use std::sync::Arc;

use raw_window_handle::{RawDisplayHandle, RawWindowHandle};
use waffle_gpu_sys::{
    CompletionBody, RuntimeGpuTransport, SURFACE_SOURCE_WAFFLE, WireHandle, enums, object_kind, op,
};
use wgpu::custom::{
    DispatchAdapter, DispatchSurface, EnumerateAdapterFuture, InstanceInterface,
    RequestAdapterFuture,
};
use wgpu::{
    Backends, CreateSurfaceError, Instance, InstanceDescriptor, RequestAdapterError,
    RequestAdapterOptions, SurfaceTargetUnsafe,
};

use crate::connection::{ConnectionDriver, GpuConnection};
use crate::convert;
use crate::device::WaffleAdapter;
use crate::surface::WaffleSurface;
use crate::wayland::{LibWaylandBridgeFactory, WaylandBridgeFactory};

// wgpu 31 gives custom backends no public `CreateSurfaceError` constructor. Callers that need a typed
// failure use `WaffleInstance::create_surface_checked`.
fn make_create_surface_error(msg: String) -> CreateSurfaceError {
    panic!("waffle-wgpu surface creation failed: {msg}")
}

/// Typed surface creation error exposed by [`WaffleInstance::create_surface_checked`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaffleSurfaceError {
    pub message: String,
}

impl std::fmt::Display for WaffleSurfaceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for WaffleSurfaceError {}

/// Root `wgpu::custom::InstanceInterface` implementation for Waffle.
#[derive(Debug)]
pub struct WaffleInstance {
    driver: ConnectionDriver,
    wayland_factory: Arc<dyn WaylandBridgeFactory>,
}

impl WaffleInstance {
    /// Creates an instance backed by the production `runtime_gpu` imports and `libwayland-client`.
    pub fn new_default() -> Self {
        Self {
            driver: GpuConnection::new_default().driver(),
            wayland_factory: Arc::new(LibWaylandBridgeFactory),
        }
    }

    /// Creates an instance with injected `runtime_gpu` transport and Wayland bridge (for tests).
    pub fn with_ports(
        transport: Arc<dyn RuntimeGpuTransport>,
        wayland_factory: Arc<dyn WaylandBridgeFactory>,
    ) -> Self {
        Self {
            driver: GpuConnection::with_transport(transport).driver(),
            wayland_factory,
        }
    }

    /// Returns the shared `runtime_gpu` connection backing this instance.
    pub fn connection(&self) -> &Arc<GpuConnection> {
        self.driver.conn()
    }

    fn conn(&self) -> &Arc<GpuConnection> {
        self.driver.conn()
    }

    /// Validates raw Wayland handles, binds `waffle_webgpu_v1` on a private queue, and creates
    /// the corresponding `runtime_gpu` surface handle.
    ///
    /// # Safety
    /// Same requirements as [`InstanceInterface::create_surface`].
    pub unsafe fn create_surface_checked(
        &self,
        target: SurfaceTargetUnsafe,
    ) -> Result<WaffleSurface, WaffleSurfaceError> {
        let (display, surface) = match target {
            SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: Some(RawDisplayHandle::Wayland(d)),
                raw_window_handle: RawWindowHandle::Wayland(w),
            } => (d.display.as_ptr(), w.surface.as_ptr()),
            _ => {
                return Err(WaffleSurfaceError {
                    message:
                        "waffle-wgpu requires RawDisplayHandle::Wayland and RawWindowHandle::Wayland"
                            .to_string(),
                });
            }
        };

        // The compositor binds surfaces only for a process with an open GPU connection.
        let conn = self.conn();
        conn.open().map_err(|e| WaffleSurfaceError {
            message: e.to_string(),
        })?;
        let bridge = unsafe { self.wayland_factory.bind_surface(display, surface) }
            .map_err(|e| WaffleSurfaceError { message: e.message })?;
        let binding_id = bridge.binding_info().binding_id;
        if binding_id == 0 {
            return Err(WaffleSurfaceError {
                message: "waffle_webgpu_surface_v1 returned binding_id 0".to_string(),
            });
        }

        let surf_handle = conn.alloc_handle().map_err(|e| WaffleSurfaceError {
            message: e.to_string(),
        })?;
        conn.write_command(op::INSTANCE_CREATE_SURFACE, |w| {
            w.write_handle(surf_handle);
            w.write_handle(WireHandle::ROOT_INSTANCE);
            w.write_u32(1); // chain count
            w.write_u32(SURFACE_SOURCE_WAFFLE);
            w.write_u32(binding_id);
            w.write_string("");
        })
        .map_err(|e| {
            conn.reclaim_unpublished_handle(surf_handle);
            WaffleSurfaceError {
                message: e.to_string(),
            }
        })?;
        conn.flush().map_err(|e| {
            conn.release_handle(object_kind::SURFACE, surf_handle);
            WaffleSurfaceError {
                message: e.to_string(),
            }
        })?;

        Ok(WaffleSurface::new(
            self.driver.clone(),
            surf_handle,
            Some(bridge),
        ))
    }

    fn request_adapter_sync(
        &self,
        options: &RequestAdapterOptions<'_, '_>,
    ) -> Result<DispatchAdapter, RequestAdapterError> {
        let conn = self.conn();
        let adapter_handle = conn.alloc_handle().map_err(|_| not_found_error())?;
        let token = conn.alloc_token().map_err(|_| {
            conn.reclaim_unpublished_handle(adapter_handle);
            not_found_error()
        })?;

        let compat_surface = options
            .compatible_surface
            .and_then(|s| s.as_custom::<WaffleSurface>())
            .map(WaffleSurface::handle)
            .unwrap_or(WireHandle::NULL);

        let write_res = conn.write_command(op::INSTANCE_REQUEST_ADAPTER, |w| {
            w.write_handle(adapter_handle);
            w.write_token(token);
            w.write_handle(WireHandle::ROOT_INSTANCE);
            w.write_u32(1); // options present
            w.write_empty_chain();
            w.write_u32(enums::FEATURE_LEVEL_CORE);
            w.write_u32(convert::power_preference(options.power_preference));
            w.write_bool(options.force_fallback_adapter);
            w.write_u32(enums::BACKEND_TYPE_UNDEFINED);
            w.write_handle(compat_surface);
        });
        if write_res.is_err() {
            conn.reclaim_unpublished_handle(adapter_handle);
            return Err(not_found_error());
        }

        let Ok(reply) = conn.wait_for_token(token) else {
            conn.release_handle(object_kind::ADAPTER, adapter_handle);
            return Err(not_found_error());
        };
        let (status, returned_adapter) = match reply.body {
            CompletionBody::Adapter {
                status, adapter, ..
            } => (status, adapter),
            _ => {
                conn.release_handle(object_kind::ADAPTER, adapter_handle);
                return Err(not_found_error());
            }
        };
        if status != enums::REQUEST_ADAPTER_STATUS_SUCCESS || returned_adapter.is_null() {
            conn.release_handle(object_kind::ADAPTER, adapter_handle);
            return Err(not_found_error());
        }
        Ok(DispatchAdapter::custom(WaffleAdapter::new(
            self.driver.clone(),
            returned_adapter,
        )))
    }
}

fn not_found_error() -> RequestAdapterError {
    RequestAdapterError::NotFound {
        active_backends: Backends::BROWSER_WEBGPU,
        requested_backends: Backends::BROWSER_WEBGPU,
        supported_backends: Backends::BROWSER_WEBGPU,
        no_fallback_backends: Backends::empty(),
        no_adapter_backends: Backends::BROWSER_WEBGPU,
        incompatible_surface_backends: Backends::empty(),
    }
}

impl InstanceInterface for WaffleInstance {
    fn new(_desc: InstanceDescriptor) -> Self
    where
        Self: Sized,
    {
        Self::new_default()
    }

    unsafe fn create_surface(
        &self,
        target: SurfaceTargetUnsafe,
    ) -> Result<DispatchSurface, CreateSurfaceError> {
        let surface = unsafe { self.create_surface_checked(target) }
            .map_err(|e| make_create_surface_error(e.message))?;
        Ok(DispatchSurface::custom(surface))
    }

    fn request_adapter(
        &self,
        options: &RequestAdapterOptions<'_, '_>,
    ) -> Pin<Box<dyn RequestAdapterFuture>> {
        let res = self.request_adapter_sync(options);
        Box::pin(async move { res })
    }

    fn poll_all_devices(&self, force_wait: bool) -> bool {
        let conn = self.conn();
        // A lost connection has ended all work, so it is idle once its callbacks ran.
        let _ = if force_wait {
            conn.wait_for_started_work()
        } else {
            conn.poll(0)
        };
        conn.is_idle()
    }

    fn wgsl_language_features(&self) -> wgpu::WgslLanguageFeatures {
        wgpu::WgslLanguageFeatures::empty()
    }

    fn enumerate_adapters(&self, _backends: Backends) -> Pin<Box<dyn EnumerateAdapterFuture>> {
        let res = self
            .request_adapter_sync(&RequestAdapterOptions::default())
            .into_iter()
            .collect();
        Box::pin(async move { res })
    }
}

/// Constructs a `wgpu::Instance` backed by Waffle's `runtime_gpu` and `waffle_webgpu_v1`.
pub fn create_instance(_desc: &InstanceDescriptor) -> Instance {
    Instance::from_custom(WaffleInstance::new_default())
}

/// Constructs a `wgpu::Instance` with injected transport and Wayland bridge ports.
pub fn create_instance_with_ports(
    transport: Arc<dyn RuntimeGpuTransport>,
    wayland_factory: Arc<dyn WaylandBridgeFactory>,
) -> Instance {
    Instance::from_custom(WaffleInstance::with_ports(transport, wayland_factory))
}
