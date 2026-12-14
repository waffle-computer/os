//! `wgpu` state for the triangle: one device and pipeline, and a surface bound to the window.

use core::ffi::c_void;
use core::ptr::NonNull;

use raw_window_handle::{
    RawDisplayHandle, RawWindowHandle, WaylandDisplayHandle, WaylandWindowHandle,
};

/// Frames per full cycle of the background shade.
const SHADE_PERIOD: u64 = 90;

// A green triangle, (0.15, 0.85, 0.65) in an 8-bit unorm target is (38, 217, 166).
const TRIANGLE_WGSL: &str = "
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    var points = array<vec2<f32>, 3>(vec2(0.0, 0.75), vec2(-0.75, -0.75), vec2(0.75, -0.75));
    return vec4<f32>(points[i], 0.0, 1.0);
}
@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(0.15, 0.85, 0.65, 1.0); }
";

/// What happened to one frame.
pub enum Frame {
    /// The frame was presented and committed to the `wl_surface`.
    Presented,
    /// No texture this time (no credit or occluded). Nothing was committed.
    Skipped,
    /// The binding was revoked. Recreate the surface before the next frame.
    Lost,
}

pub struct Renderer {
    instance: wgpu::Instance,
    display: NonNull<c_void>,
    window: NonNull<c_void>,
    adapter: wgpu::Adapter,
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    surface: Option<wgpu::Surface<'static>>,
}

impl Renderer {
    /// # Safety
    /// `display` and `window` must be a live `wl_display` and `wl_surface` that outlive the
    /// renderer.
    pub unsafe fn new(
        display: NonNull<c_void>,
        window: NonNull<c_void>,
        width: u32,
        height: u32,
    ) -> Result<Self, String> {
        let instance =
            waffle_wgpu::create_instance(&wgpu::InstanceDescriptor::new_without_display_handle());
        let surface = unsafe { create_surface(&instance, display, window) }?;
        let adapter =
            waffle_wgpu::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                compatible_surface: Some(&surface),
                ..Default::default()
            }))
            .map_err(|error| format!("no WebGPU adapter: {error}"))?;
        let (device, queue) = waffle_wgpu::block_on(adapter.request_device(&Default::default()))
            .map_err(|error| format!("no WebGPU device: {error}"))?;
        let format = surface
            .get_default_config(&adapter, width, height)
            .ok_or("the surface supports no format")?
            .format;
        let pipeline = triangle_pipeline(&device, format);
        let renderer = Self {
            instance,
            display,
            window,
            adapter,
            device,
            queue,
            pipeline,
            surface: Some(surface),
        };
        renderer.configure(width, height)?;
        Ok(renderer)
    }

    /// Drops the old binding and binds the window again at a new size.
    pub fn rebind(&mut self, width: u32, height: u32) -> Result<(), String> {
        // The compositor allows one binding per wl_surface, so release the old one first.
        self.surface = None;
        let surface = unsafe { create_surface(&self.instance, self.display, self.window) }?;
        self.surface = Some(surface);
        self.configure(width, height)
    }

    fn configure(&self, width: u32, height: u32) -> Result<(), String> {
        let surface = self.surface.as_ref().ok_or("no surface")?;
        let config = surface
            .get_default_config(&self.adapter, width, height)
            .ok_or("the surface supports no format")?;
        surface.configure(&self.device, &config);
        Ok(())
    }

    /// Clears to a teal shade that moves with `index`, draws the triangle and presents.
    pub fn draw(&self, index: u64) -> Frame {
        let Some(surface) = &self.surface else {
            return Frame::Lost;
        };
        let texture = match surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(texture)
            | wgpu::CurrentSurfaceTexture::Suboptimal(texture) => texture,
            wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => {
                return Frame::Skipped;
            }
            wgpu::CurrentSurfaceTexture::Outdated
            | wgpu::CurrentSurfaceTexture::Lost
            | wgpu::CurrentSurfaceTexture::Validation => return Frame::Lost,
        };
        let view = texture.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("triangle"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(shade(index)),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(&self.pipeline);
            pass.draw(0..3, 0..1);
        }
        self.queue.submit(Some(encoder.finish()));
        self.queue.present(texture);
        if surface
            .as_custom::<waffle_wgpu::WaffleSurface>()
            .is_some_and(waffle_wgpu::WaffleSurface::present_failed)
        {
            return Frame::Lost;
        }
        Frame::Presented
    }
}

/// A teal background whose green and blue channels sweep over `SHADE_PERIOD` frames.
fn shade(index: u64) -> wgpu::Color {
    let phase = (index % SHADE_PERIOD) as f64 / SHADE_PERIOD as f64;
    let wave = (phase * core::f64::consts::TAU).sin() * 0.5 + 0.5;
    wgpu::Color {
        r: 0.02,
        g: 0.25 + 0.2 * wave,
        b: 0.3 + 0.15 * (1.0 - wave),
        a: 1.0,
    }
}

/// # Safety
/// Same as [`Renderer::new`].
unsafe fn create_surface(
    instance: &wgpu::Instance,
    display: NonNull<c_void>,
    window: NonNull<c_void>,
) -> Result<wgpu::Surface<'static>, String> {
    let target = wgpu::SurfaceTargetUnsafe::RawHandle {
        raw_display_handle: Some(RawDisplayHandle::Wayland(WaylandDisplayHandle::new(
            display,
        ))),
        raw_window_handle: RawWindowHandle::Wayland(WaylandWindowHandle::new(window)),
    };
    unsafe { instance.create_surface_unsafe(target) }
        .map_err(|error| format!("surface creation failed: {error}"))
}

fn triangle_pipeline(device: &wgpu::Device, format: wgpu::TextureFormat) -> wgpu::RenderPipeline {
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("triangle"),
        source: wgpu::ShaderSource::Wgsl(TRIANGLE_WGSL.into()),
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("triangle"),
        layout: None,
        vertex: wgpu::VertexState {
            module: &module,
            entry_point: Some("vs"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some("fs"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState::from(format))],
        }),
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    })
}
