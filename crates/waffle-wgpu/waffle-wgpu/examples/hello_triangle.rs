//! Minimal standalone `waffle-wgpu` clear-and-draw example for Waffle target link/admission proofs.

use core::ffi::c_void;
use core::ptr::NonNull;
use raw_window_handle::{
    RawDisplayHandle, RawWindowHandle, WaylandDisplayHandle, WaylandWindowHandle,
};

const CLEAR_AND_QUAD_WGSL: &str =
    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> { \
     let x = f32(i & 1u) * 1.2 - 0.6; let y = f32((i >> 1u) & 1u) * 1.2 - 0.6; \
     return vec4<f32>(x, y, 0.0, 1.0); } \
     @fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(0.15, 0.85, 0.65, 1.0); }";

#[cfg(target_os = "waffle")]
#[link(name = "wayland-client")]
unsafe extern "C" {
    fn wl_display_connect(name: *const core::ffi::c_char) -> *mut c_void;
    fn wl_display_disconnect(display: *mut c_void);
}

fn draw_single_frame(display: NonNull<c_void>, surface_ptr: NonNull<c_void>) {
    let instance =
        waffle_wgpu::create_instance(&wgpu::InstanceDescriptor::new_without_display_handle());
    let target = wgpu::SurfaceTargetUnsafe::RawHandle {
        raw_display_handle: Some(RawDisplayHandle::Wayland(WaylandDisplayHandle::new(
            display,
        ))),
        raw_window_handle: RawWindowHandle::Wayland(WaylandWindowHandle::new(surface_ptr)),
    };
    let surface = unsafe { instance.create_surface_unsafe(target) }.expect("surface");
    let adapter = waffle_wgpu::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        compatible_surface: Some(&surface),
        ..Default::default()
    }))
    .expect("adapter");
    let (device, queue) = waffle_wgpu::block_on(adapter.request_device(&Default::default()))
        .expect("device");

    let cfg = surface
        .get_default_config(&adapter, 256, 256)
        .expect("default surface config");
    surface.configure(&device, &cfg);

    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("smoke"),
        source: wgpu::ShaderSource::Wgsl(CLEAR_AND_QUAD_WGSL.into()),
    });
    let target_state = [Some(wgpu::ColorTargetState::from(cfg.format))];
    let vertex = wgpu::VertexState {
        module: &module,
        entry_point: Some("vs"),
        compilation_options: Default::default(),
        buffers: &[],
    };
    let fragment = wgpu::FragmentState {
        module: &module,
        entry_point: Some("fs"),
        compilation_options: Default::default(),
        targets: &target_state,
    };
    let pipe = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("smoke-strip"),
        layout: None,
        vertex,
        primitive: wgpu::PrimitiveState {
            topology: wgpu::PrimitiveTopology::TriangleStrip,
            ..Default::default()
        },
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        fragment: Some(fragment),
        multiview_mask: None,
        cache: None,
    });

    if let wgpu::CurrentSurfaceTexture::Success(frame) = surface.get_current_texture() {
        let view = frame.texture.create_view(&Default::default());
        let mut enc = device.create_command_encoder(&Default::default());
        let color = wgpu::RenderPassColorAttachment {
            view: &view,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations {
                load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                store: wgpu::StoreOp::Store,
            },
        };
        {
            let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[Some(color)],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            rp.set_pipeline(&pipe);
            rp.draw(0..3, 0..1);
        }
        queue.submit(Some(enc.finish()));
        queue.present(frame);
    }
}

fn main() {
    #[cfg(target_os = "waffle")]
    {
        let display = unsafe { wl_display_connect(core::ptr::null()) };
        if let Some(d) = NonNull::new(display) {
            draw_single_frame(d, NonNull::dangling());
            unsafe { wl_display_disconnect(display) };
        }
    }
    #[cfg(not(target_os = "waffle"))]
    {
        let _ = draw_single_frame as fn(NonNull<c_void>, NonNull<c_void>);
    }
}
