//! Minimal unmodified `winit-wayland` + `waffle-wgpu` client fixture.
//!
//! Opens a Wayland toplevel via `winit-wayland`, creates a `wgpu` surface from
//! `RawDisplayHandle::Wayland` + `RawWindowHandle::Wayland` through `waffle-wgpu`'s
//! private Wayland queue, and renders an animated triangle with clean resize and close.

use dpi::LogicalSize;
use raw_window_handle::{HasDisplayHandle, HasWindowHandle};
use winit_core::application::ApplicationHandler;
use winit_core::event::WindowEvent;
use winit_core::event_loop::{ActiveEventLoop, EventLoopProvider};
use winit_core::window::{Window, WindowAttributes, WindowId};

const SHADER_WGSL: &str = r#"
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    var verts = array<vec2<f32>, 3>(
        vec2<f32>(0.0, 0.65),
        vec2<f32>(-0.65, -0.55),
        vec2<f32>(0.65, -0.55),
    );
    return vec4<f32>(verts[i], 0.0, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.95, 0.42, 0.18, 1.0);
}
"#;

struct GpuState {
    instance: wgpu::Instance,
    surface: Option<wgpu::Surface<'static>>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    config: wgpu::SurfaceConfiguration,
    frame_index: u32,
}

fn create_surface(instance: &wgpu::Instance, window: &dyn Window) -> wgpu::Surface<'static> {
    let raw_display_handle = Some(window.display_handle().expect("display handle").as_raw());
    let raw_window_handle = window.window_handle().expect("window handle").as_raw();
    unsafe {
        instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
            raw_display_handle,
            raw_window_handle,
        })
    }
    .expect("waffle_webgpu_v1 surface")
}

impl GpuState {
    fn new(window: &dyn Window, width: u32, height: u32) -> Self {
        let instance =
            waffle_wgpu::create_instance(&wgpu::InstanceDescriptor::new_without_display_handle());
        let surface = create_surface(&instance, window);

        let adapter =
            waffle_wgpu::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                compatible_surface: Some(&surface),
                ..Default::default()
            }))
            .expect("GPU adapter");
        let (device, queue) =
            waffle_wgpu::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                label: Some("winit-triangle"),
                ..Default::default()
            }))
            .expect("GPU device");

        let caps = surface.get_capabilities(&adapter);
        let format = caps
            .formats
            .first()
            .copied()
            .unwrap_or(wgpu::TextureFormat::Bgra8Unorm);
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: width.max(1),
            height: height.max(1),
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 2,
            alpha_mode: wgpu::CompositeAlphaMode::Opaque,
            view_formats: vec![],
            color_space: wgpu::SurfaceColorSpace::Auto,
        };
        surface.configure(&device, &config);

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("winit-triangle-wgsl"),
            source: wgpu::ShaderSource::Wgsl(SHADER_WGSL.into()),
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("winit-triangle-pipeline"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });

        Self {
            instance,
            surface: Some(surface),
            device,
            queue,
            pipeline,
            config,
            frame_index: 0,
        }
    }

    fn rebind(&mut self, window: &dyn Window, width: u32, height: u32) {
        if width == 0 || height == 0 {
            return;
        }
        // The compositor allows one waffle_webgpu_v1 binding per wl_surface; drop the old one first.
        self.surface = None;
        let surface = create_surface(&self.instance, window);
        self.config.width = width;
        self.config.height = height;
        surface.configure(&self.device, &self.config);
        self.surface = Some(surface);
    }

    fn render(&mut self, window: &dyn Window) {
        let Some(surface) = self.surface.as_ref() else {
            return;
        };
        let frame = match surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(tex)
            | wgpu::CurrentSurfaceTexture::Suboptimal(tex) => tex,
            wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => return,
            wgpu::CurrentSurfaceTexture::Outdated
            | wgpu::CurrentSurfaceTexture::Lost
            | wgpu::CurrentSurfaceTexture::Validation => {
                self.rebind(window, self.config.width, self.config.height);
                return;
            }
        };
        let phase = f64::from(self.frame_index % 60) / 60.0;
        self.frame_index = self.frame_index.wrapping_add(1);

        let view = frame.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("winit-triangle-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: 0.06 + 0.08 * phase,
                            g: 0.08,
                            b: 0.14,
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.pipeline);
            pass.draw(0..3, 0..1);
        }
        self.queue.submit(Some(encoder.finish()));
        self.queue.present(frame);
        let failed = surface
            .as_custom::<waffle_wgpu::WaffleSurface>()
            .is_some_and(waffle_wgpu::WaffleSurface::present_failed);
        if failed {
            self.rebind(window, self.config.width, self.config.height);
        }
    }
}

struct TriangleApp {
    window: Option<Box<dyn Window>>,
    gpu: Option<GpuState>,
}

impl ApplicationHandler for TriangleApp {
    fn can_create_surfaces(&mut self, event_loop: &dyn ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        let attrs = WindowAttributes::default()
            .with_title("Waffle wgpu Triangle")
            .with_surface_size(LogicalSize::new(320u32, 240u32));
        let window = event_loop
            .create_window(attrs)
            .expect("create Wayland window");
        let size = window.surface_size();
        let gpu = GpuState::new(window.as_ref(), size.width, size.height);
        window.request_redraw();
        self.gpu = Some(gpu);
        self.window = Some(window);
    }

    fn window_event(
        &mut self,
        event_loop: &dyn ActiveEventLoop,
        _window_id: WindowId,
        event: WindowEvent,
    ) {
        match event {
            WindowEvent::CloseRequested => {
                self.gpu = None;
                self.window = None;
                event_loop.exit();
            }
            WindowEvent::SurfaceResized(size) => {
                if let (Some(gpu), Some(window)) = (&mut self.gpu, &self.window) {
                    gpu.rebind(window.as_ref(), size.width, size.height);
                    window.request_redraw();
                }
            }
            WindowEvent::RedrawRequested => {
                if let (Some(gpu), Some(window)) = (&mut self.gpu, &self.window) {
                    gpu.render(window.as_ref());
                    window.request_redraw();
                }
            }
            _ => {}
        }
    }
}

fn main() {
    let event_loop = winit_wayland::EventLoop::new().expect("connect to Wayland compositor");
    Box::new(event_loop)
        .run_app(Box::new(TriangleApp {
            window: None,
            gpu: None,
        }))
        .expect("run Wayland event loop");
}
