//! Surface presentation, per-surface frame-credit pacing, and `waffle_webgpu_v1` ticket redemption.

use std::sync::{Arc, Mutex};

use waffle_gpu_sys::{CompletionBody, NO_PRESENT_TICKET, WireHandle, enums, object_kind, op};
use wgpu::custom::{
    DispatchAdapter, DispatchDevice, DispatchSurfaceOutputDetail, DispatchTexture,
    SurfaceInterface, SurfaceOutputDetailInterface,
};
use wgpu::{
    CompositeAlphaMode, Extent3d, PresentMode, SurfaceCapabilities, SurfaceColorSpaces,
    SurfaceConfiguration, SurfaceFormatCapabilities, SurfaceStatus, TextureDescriptor,
    TextureDimension, TextureFormat, TextureUsages,
};

use crate::connection::{GpuConnection, OwnedGpuHandle};
use crate::convert;
use crate::device::WaffleDevice;
use crate::resources::WaffleTexture;
use crate::wayland::WaylandSurfaceBridge;

const MAX_CREDIT_RETRIES: usize = 8;

#[derive(Debug, Clone)]
struct SurfaceConfigSnapshot {
    width: u32,
    height: u32,
    format: TextureFormat,
    usage: TextureUsages,
}

#[derive(Debug)]
pub struct WaffleSurface {
    pub(crate) inner: OwnedGpuHandle,
    wayland: Option<Arc<dyn WaylandSurfaceBridge>>,
    config: Mutex<Option<SurfaceConfigSnapshot>>,
}

impl WaffleSurface {
    pub(crate) fn new(
        conn: Arc<GpuConnection>,
        handle: WireHandle,
        wayland: Option<Arc<dyn WaylandSurfaceBridge>>,
    ) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::SURFACE, handle),
            wayland,
            config: Mutex::new(None),
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }

    fn configured_snapshot(&self) -> Option<SurfaceConfigSnapshot> {
        self.config.lock().unwrap().clone()
    }
}

impl Drop for WaffleSurface {
    fn drop(&mut self) {
        self.inner.conn.clear_surface_state(self.inner.handle);
    }
}

impl SurfaceInterface for WaffleSurface {
    fn get_capabilities(&self, _adapter: &DispatchAdapter) -> SurfaceCapabilities {
        let formats = vec![TextureFormat::Bgra8Unorm, TextureFormat::Rgba8Unorm];
        let format_capabilities = formats
            .iter()
            .copied()
            .map(|format| SurfaceFormatCapabilities {
                format,
                color_spaces: SurfaceColorSpaces::SRGB,
            })
            .collect();
        SurfaceCapabilities {
            formats,
            format_capabilities,
            present_modes: vec![PresentMode::Fifo],
            alpha_modes: vec![
                CompositeAlphaMode::Opaque,
                CompositeAlphaMode::PreMultiplied,
            ],
            usages: TextureUsages::RENDER_ATTACHMENT
                | TextureUsages::COPY_SRC
                | TextureUsages::COPY_DST
                | TextureUsages::TEXTURE_BINDING,
        }
    }

    fn configure(&self, device: &DispatchDevice, config: &SurfaceConfiguration) {
        let dev = device
            .as_custom::<WaffleDevice>()
            .expect("foreign wgpu device");
        let _ = self.inner.conn.write_command(op::SURFACE_CONFIGURE, |w| {
            w.write_handle(self.inner.handle);
            w.write_empty_chain();
            w.write_handle(dev.handle());
            w.write_u32(convert::texture_format(config.format));
            w.write_u64(convert::texture_usage(config.usage));
            w.write_u32(config.width);
            w.write_u32(config.height);
            w.write_u32(config.view_formats.len() as u32);
            for &vf in &config.view_formats {
                w.write_u32(convert::texture_format(vf));
            }
            w.write_u32(convert::alpha_mode(config.alpha_mode));
            w.write_u32(convert::present_mode(config.present_mode));
        });
        let _ = self.inner.conn.flush();
        *self.config.lock().unwrap() = Some(SurfaceConfigSnapshot {
            width: config.width,
            height: config.height,
            format: config.format,
            usage: config.usage,
        });
    }

    fn get_current_texture(
        &self,
        _desc: Option<TextureDescriptor<'static>>,
    ) -> (
        Option<DispatchTexture>,
        SurfaceStatus,
        DispatchSurfaceOutputDetail,
    ) {
        let Some(cfg) = self.configured_snapshot() else {
            return (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
        };
        if let Some(wl) = &self.wayland {
            wl.poll_private_queue();
            // A revoked binding stays inert, even after a resize. Recreating the surface binds anew.
            if wl.revoke_reason().is_some() {
                return (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
            }
        }
        if self.inner.conn.is_surface_lost(self.inner.handle) {
            return (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
        }

        for _ in 0..MAX_CREDIT_RETRIES {
            let Ok(tex_handle) = self.inner.conn.alloc_handle() else {
                return (None, SurfaceStatus::Validation, self.empty_detail(0, 0));
            };
            let Ok(token) = self.inner.conn.alloc_token() else {
                self.inner
                    .conn
                    .release_handle(object_kind::TEXTURE, tex_handle);
                return (None, SurfaceStatus::Validation, self.empty_detail(0, 0));
            };
            if self
                .inner
                .conn
                .write_command(op::SURFACE_GET_CURRENT_TEXTURE, |w| {
                    w.write_handle(tex_handle);
                    w.write_token(token);
                    w.write_handle(self.inner.handle);
                })
                .is_err()
            {
                self.inner
                    .conn
                    .release_handle(object_kind::TEXTURE, tex_handle);
                return (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
            }

            let Ok(reply) = self.inner.conn.wait_for_token(token) else {
                self.inner
                    .conn
                    .release_handle(object_kind::TEXTURE, tex_handle);
                return (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
            };

            let (returned_tex, status_raw) = match reply.body {
                CompletionBody::SurfaceTexture { texture, status } => (texture, status),
                _ => {
                    self.inner
                        .conn
                        .release_handle(object_kind::TEXTURE, tex_handle);
                    return (None, SurfaceStatus::Validation, self.empty_detail(0, 0));
                }
            };

            if status_raw == enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL
                || status_raw == enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_SUBOPTIMAL
            {
                let status =
                    if status_raw == enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL {
                        SurfaceStatus::Good
                    } else {
                        SurfaceStatus::Suboptimal
                    };
                let tex = WaffleTexture::new(
                    self.inner.conn.clone(),
                    returned_tex,
                    Extent3d {
                        width: cfg.width,
                        height: cfg.height,
                        depth_or_array_layers: 1,
                    },
                    1,
                    1,
                    TextureDimension::D2,
                    cfg.format,
                    cfg.usage,
                );
                let detail = DispatchSurfaceOutputDetail::custom(WaffleSurfaceOutputDetail::new(
                    self.inner.conn.clone(),
                    self.inner.handle,
                    self.wayland.clone(),
                    cfg.width,
                    cfg.height,
                ));
                return (Some(DispatchTexture::custom(tex)), status, detail);
            }

            // Release the exception handle reserved by the service before retrying or returning.
            self.inner
                .conn
                .release_handle(object_kind::TEXTURE, tex_handle);

            if status_raw == enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_TIMEOUT {
                match self.inner.conn.wait_for_frame_credit(self.inner.handle) {
                    Ok(true) => continue,
                    Ok(false) => return (None, SurfaceStatus::Lost, self.empty_detail(0, 0)),
                    Err(_) => return (None, SurfaceStatus::Lost, self.empty_detail(0, 0)),
                }
            }
            if status_raw == enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_OUTDATED {
                return (None, SurfaceStatus::Outdated, self.empty_detail(0, 0));
            }
            if status_raw == enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_LOST {
                return (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
            }
            return (None, SurfaceStatus::Validation, self.empty_detail(0, 0));
        }

        (None, SurfaceStatus::Timeout, self.empty_detail(0, 0))
    }
}

impl WaffleSurface {
    fn empty_detail(&self, width: u32, height: u32) -> DispatchSurfaceOutputDetail {
        DispatchSurfaceOutputDetail::custom(WaffleSurfaceOutputDetail::new(
            self.inner.conn.clone(),
            self.inner.handle,
            self.wayland.clone(),
            width,
            height,
        ))
    }
}

#[derive(Debug)]
struct PresentState {
    presented: bool,
    uncommitted_ticket: Option<u32>,
}

#[derive(Debug)]
pub struct WaffleSurfaceOutputDetail {
    conn: Arc<GpuConnection>,
    surface_handle: WireHandle,
    wayland: Option<Arc<dyn WaylandSurfaceBridge>>,
    width: u32,
    height: u32,
    state: Mutex<PresentState>,
}

impl WaffleSurfaceOutputDetail {
    pub(crate) fn new(
        conn: Arc<GpuConnection>,
        surface_handle: WireHandle,
        wayland: Option<Arc<dyn WaylandSurfaceBridge>>,
        width: u32,
        height: u32,
    ) -> Self {
        Self {
            conn,
            surface_handle,
            wayland,
            width,
            height,
            state: Mutex::new(PresentState {
                presented: false,
                uncommitted_ticket: None,
            }),
        }
    }

    /// Issues `surface.present`, waits for the completion ticket, and redeems it via `waffle_webgpu_v1`.
    pub(crate) fn present(&self) {
        {
            let mut state = self.state.lock().unwrap();
            if state.presented {
                return;
            }
            state.presented = true;
        }
        let Ok(token) = self.conn.alloc_token() else {
            return;
        };
        if self
            .conn
            .write_command(op::SURFACE_PRESENT, |w| {
                w.write_token(token);
                w.write_handle(self.surface_handle);
            })
            .is_err()
        {
            return;
        }
        let Ok(reply) = self.conn.wait_for_token(token) else {
            return;
        };
        let (status, ticket) = match reply.body {
            CompletionBody::Present { status, ticket } => (status, ticket),
            _ => return,
        };
        if status != enums::STATUS_SUCCESS || ticket == NO_PRESENT_TICKET {
            return;
        }
        let Some(wl) = &self.wayland else {
            return;
        };
        if wl
            .redeem_and_commit(ticket, self.width, self.height)
            .is_err()
        {
            let _ = wl.abandon_ticket(ticket);
        }
    }
}

impl SurfaceOutputDetailInterface for WaffleSurfaceOutputDetail {
    fn texture_discard(&self) {
        let ticket = self.state.lock().unwrap().uncommitted_ticket.take();
        if let (Some(t), Some(wl)) = (ticket, &self.wayland) {
            let _ = wl.abandon_ticket(t);
        }
    }

    fn texture_release(&self) {
        if let Some(wl) = &self.wayland {
            wl.poll_private_queue();
        }
    }
}
