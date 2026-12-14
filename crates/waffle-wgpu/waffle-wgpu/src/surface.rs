//! Surface presentation, per-surface frame-credit pacing, and `waffle_webgpu_v1` ticket redemption.

use std::sync::atomic::{AtomicBool, Ordering};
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

use crate::connection::{ConnectionDriver, OwnedGpuHandle};
use crate::convert;
use crate::device::WaffleDevice;
use crate::resources::WaffleTexture;
use crate::wayland::WaylandSurfaceBridge;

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
    /// Set by a `timeout` acquire. The surface asks again only after a frame credit arrives.
    awaiting_credit: AtomicBool,
    /// Set when a presentation failed. The surface reports `Lost` until it is recreated.
    present_failed: Arc<AtomicBool>,
    driver: ConnectionDriver,
}

impl WaffleSurface {
    pub(crate) fn new(
        driver: ConnectionDriver,
        handle: WireHandle,
        wayland: Option<Arc<dyn WaylandSurfaceBridge>>,
    ) -> Self {
        Self {
            inner: OwnedGpuHandle::new(driver.conn().clone(), object_kind::SURFACE, handle),
            wayland,
            config: Mutex::new(None),
            awaiting_credit: AtomicBool::new(false),
            present_failed: Arc::new(AtomicBool::new(false)),
            driver,
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }

    /// Returns true once a `queue.present` call failed synchronously or an asynchronous
    /// `PRESENT_FAILED` completion arrived for this surface. Callers that pace frames with
    /// `wl_surface.frame` can inspect this after `queue.present` so they do not wait on an
    /// uncommitted callback.
    pub fn present_failed(&self) -> bool {
        self.present_failed.load(Ordering::Acquire)
            || self.inner.conn.is_surface_present_failed(self.inner.handle)
    }

    fn is_lost(&self) -> bool {
        self.present_failed()
            || self.inner.conn.is_surface_lost(self.inner.handle)
            || self.inner.conn.is_closed()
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
        self.awaiting_credit.store(false, Ordering::Release);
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
        if self.inner.conn.poll(0).is_err() || self.is_lost() {
            return (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
        }
        if !self.ready_to_acquire() {
            return (None, SurfaceStatus::Timeout, self.empty_detail(0, 0));
        }
        self.acquire(&cfg)
    }
}

impl WaffleSurface {
    /// A surface that timed out acquires again only once its frame credit has arrived, so a
    /// hidden surface never blocks the guest or its other surfaces.
    fn ready_to_acquire(&self) -> bool {
        if !self.awaiting_credit.load(Ordering::Acquire) {
            return true;
        }
        if !self.inner.conn.take_frame_credit(self.inner.handle) {
            return false;
        }
        self.awaiting_credit.store(false, Ordering::Release);
        true
    }

    fn acquire(
        &self,
        cfg: &SurfaceConfigSnapshot,
    ) -> (
        Option<DispatchTexture>,
        SurfaceStatus,
        DispatchSurfaceOutputDetail,
    ) {
        let lost = || (None, SurfaceStatus::Lost, self.empty_detail(0, 0));
        let Ok(tex_handle) = self.inner.conn.alloc_handle() else {
            return (None, SurfaceStatus::Validation, self.empty_detail(0, 0));
        };
        let release = || {
            self.inner
                .conn
                .release_handle(object_kind::TEXTURE, tex_handle)
        };
        let Ok(token) = self.inner.conn.alloc_token() else {
            self.inner.conn.reclaim_unpublished_handle(tex_handle);
            return (None, SurfaceStatus::Validation, self.empty_detail(0, 0));
        };
        self.inner.conn.reset_frame_credits(self.inner.handle);
        let sent = self
            .inner
            .conn
            .write_command(op::SURFACE_GET_CURRENT_TEXTURE, |w| {
                w.write_handle(tex_handle);
                w.write_token(token);
                w.write_handle(self.inner.handle);
            });
        if sent.is_err() {
            self.inner.conn.reclaim_unpublished_handle(tex_handle);
            return lost();
        }
        let Ok(reply) = self.inner.conn.wait_for_token(token) else {
            release();
            return lost();
        };
        let CompletionBody::SurfaceTexture {
            texture,
            status: status_raw,
        } = reply.body
        else {
            release();
            return (None, SurfaceStatus::Validation, self.empty_detail(0, 0));
        };
        if let Some(wl) = &self.wayland {
            wl.poll_private_queue();
        }
        let revoked = self
            .wayland
            .as_ref()
            .is_some_and(|wl| wl.revoke_reason().is_some());
        if self.is_lost() || revoked {
            // `wait_for_token` may have routed a token-zero `PRESENT_FAILED`/`SURFACE_LOST` in
            // the same batch as this reply; release the reserved handle once and report `Lost`.
            let handle = if texture.is_null() {
                tex_handle
            } else {
                texture
            };
            self.inner.conn.release_handle(object_kind::TEXTURE, handle);
            return lost();
        }
        if let Some(status) = success_status(status_raw) {
            return self.acquired(cfg, texture, status);
        }
        // Release the exception handle the service reserved; the result carries no texture.
        release();
        let status = match status_raw {
            enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_TIMEOUT => {
                self.awaiting_credit.store(true, Ordering::Release);
                SurfaceStatus::Timeout
            }
            enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_OUTDATED => SurfaceStatus::Outdated,
            enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_LOST => SurfaceStatus::Lost,
            _ => SurfaceStatus::Validation,
        };
        (None, status, self.empty_detail(0, 0))
    }

    fn acquired(
        &self,
        cfg: &SurfaceConfigSnapshot,
        texture: WireHandle,
        status: SurfaceStatus,
    ) -> (
        Option<DispatchTexture>,
        SurfaceStatus,
        DispatchSurfaceOutputDetail,
    ) {
        let tex = WaffleTexture::new(
            self.inner.conn.clone(),
            texture,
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
        let detail = self.empty_detail(cfg.width, cfg.height);
        (Some(DispatchTexture::custom(tex)), status, detail)
    }

    fn empty_detail(&self, width: u32, height: u32) -> DispatchSurfaceOutputDetail {
        DispatchSurfaceOutputDetail::custom(WaffleSurfaceOutputDetail {
            driver: self.driver.clone(),
            surface_handle: self.inner.handle,
            wayland: self.wayland.clone(),
            width,
            height,
            presented: AtomicBool::new(false),
            failed: self.present_failed.clone(),
        })
    }
}

fn success_status(raw: u32) -> Option<SurfaceStatus> {
    match raw {
        enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL => Some(SurfaceStatus::Good),
        enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_SUBOPTIMAL => {
            Some(SurfaceStatus::Suboptimal)
        }
        _ => None,
    }
}

#[derive(Debug)]
pub struct WaffleSurfaceOutputDetail {
    surface_handle: WireHandle,
    wayland: Option<Arc<dyn WaylandSurfaceBridge>>,
    width: u32,
    height: u32,
    presented: AtomicBool,
    /// Shared with the surface, so a failed presentation reports `Lost` on the next acquire.
    failed: Arc<AtomicBool>,
    driver: ConnectionDriver,
}

impl WaffleSurfaceOutputDetail {
    /// Issues `surface.present`, waits for the completion ticket, and redeems it via
    /// `waffle_webgpu_v1`. A failure marks the surface lost and abandons the ticket, if any.
    pub(crate) fn present(&self) {
        if self.presented.swap(true, Ordering::AcqRel) {
            return;
        }
        if !self.try_present() {
            self.failed.store(true, Ordering::Release);
        }
    }

    fn try_present(&self) -> bool {
        let conn = self.driver.conn();
        let Ok(token) = conn.alloc_token() else {
            return false;
        };
        let sent = conn.write_command(op::SURFACE_PRESENT, |w| {
            w.write_token(token);
            w.write_handle(self.surface_handle);
        });
        if sent.is_err() {
            return false;
        }
        let Ok(reply) = conn.wait_for_token(token) else {
            return false;
        };
        let CompletionBody::Present { status, ticket } = reply.body else {
            return false;
        };
        if status != enums::STATUS_SUCCESS {
            return false;
        }
        let Some(wl) = &self.wayland else {
            return true;
        };
        if ticket == NO_PRESENT_TICKET {
            return false;
        }
        wl.poll_private_queue();
        if wl.revoke_reason().is_none()
            && wl
                .redeem_and_commit(ticket, self.width, self.height)
                .is_ok()
        {
            return true;
        }
        let _ = wl.abandon_ticket(ticket);
        false
    }
}

impl SurfaceOutputDetailInterface for WaffleSurfaceOutputDetail {
    // A discarded texture was never presented, so no ticket exists to abandon.
    fn texture_discard(&self) {}

    fn texture_release(&self) {
        if let Some(wl) = &self.wayland {
            wl.poll_private_queue();
        }
    }
}
