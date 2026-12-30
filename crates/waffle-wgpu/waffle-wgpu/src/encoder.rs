//! Command encoder, render pass, compute pass, and render bundle encoder implementations.

use std::ops::Range;
use std::sync::{Arc, Mutex};

use waffle_gpu_sys::{WireHandle, WireWriter, enums, object_kind, op};
use wgpu::custom::{
    BufferInterface, CommandEncoderInterface, ComputePassInterface, DispatchBindGroup,
    DispatchBuffer, DispatchCommandBuffer, DispatchComputePass, DispatchComputePipeline,
    DispatchQuerySet, DispatchRayTracingPass, DispatchRayTracingPipeline, DispatchRenderBundle,
    DispatchRenderPass, DispatchRenderPipeline, DispatchTexture, DispatchTextureView,
    RayTracingPassInterface, RenderBundleEncoderInterface, RenderPassInterface,
};
use wgpu::{
    Blas, BlasBuildEntry, BufferAddress, BufferTransition, Color, ComputePassDescriptor,
    DynamicOffset, Extent3d, ImageSubresourceRange, IndexFormat, LoadOp, Operations,
    RayTracingPassDescriptor, RenderBundleDescriptor, RenderPassDescriptor, TexelCopyBufferInfo,
    TexelCopyTextureInfo, TextureTransition, Tlas,
};

use crate::connection::{GpuConnection, OwnedGpuHandle};
use crate::convert;
use crate::resources::{
    WaffleBindGroup, WaffleBuffer, WaffleCommandBuffer, WaffleComputePipeline, WaffleQuerySet,
    WaffleRenderBundle, WaffleRenderPipeline, WaffleTexture, WaffleTextureView,
};
use crate::timeline::LastUse;

fn api_buffer_handle(buf: &wgpu::Buffer) -> WireHandle {
    buf.as_custom::<WaffleBuffer>()
        .expect("foreign wgpu buffer")
        .handle()
}

fn api_texture_handle(tex: &wgpu::Texture) -> WireHandle {
    tex.as_custom::<WaffleTexture>()
        .expect("foreign wgpu texture")
        .handle()
}

fn api_view_handle(view: &wgpu::TextureView) -> WireHandle {
    view.as_custom::<WaffleTextureView>()
        .expect("foreign wgpu texture view")
        .handle()
}

fn api_query_set_handle(qs: &wgpu::QuerySet) -> WireHandle {
    qs.as_custom::<WaffleQuerySet>()
        .expect("foreign wgpu query set")
        .handle()
}

fn handle_of_buffer(buf: &DispatchBuffer) -> WireHandle {
    buf.as_custom::<WaffleBuffer>()
        .expect("foreign wgpu buffer")
        .handle()
}

fn handle_of_bind_group(group: Option<&DispatchBindGroup>) -> WireHandle {
    group
        .and_then(|g| g.as_custom::<WaffleBindGroup>())
        .map(WaffleBindGroup::handle)
        .unwrap_or(WireHandle::NULL)
}

fn handle_of_query_set(qs: &DispatchQuerySet) -> WireHandle {
    qs.as_custom::<WaffleQuerySet>()
        .expect("foreign wgpu query set")
        .handle()
}

/// A resource a recorded command refers to. Recording keeps it alive until the commands reach
/// the stream, so its release cannot precede the record that uses it.
#[cfg(not(target_family = "wasm"))]
pub(crate) trait Kept: std::any::Any + Send + Sync {}
#[cfg(not(target_family = "wasm"))]
impl<T: std::any::Any + Send + Sync> Kept for T {}
/// A resource a recorded command refers to. Recording keeps it alive until the commands reach
/// the stream, so its release cannot precede the record that uses it.
#[cfg(target_family = "wasm")]
pub(crate) trait Kept: std::any::Any {}
#[cfg(target_family = "wasm")]
impl<T: std::any::Any> Kept for T {}

/// Commands recorded by an encoder and its passes, with the resources they refer to.
#[derive(Default)]
pub(crate) struct Recording {
    writer: WireWriter,
    kept: Vec<Box<dyn Kept>>,
    /// The mappable buffers the commands use. Only copies and clears can use one.
    mappable: Vec<LastUse>,
}

impl std::fmt::Debug for Recording {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Recording")
            .field("bytes", &self.writer.len())
            .field("kept", &self.kept.len())
            .finish()
    }
}

impl Recording {
    fn keep(&mut self, resource: impl Kept) {
        self.kept.push(Box::new(resource));
    }

    /// Writes the recorded commands as one record and returns whether the record was written along
    /// with the kept resources so the caller can drop them after releasing the recording lock.
    /// Their releases follow that record on the stream.
    fn emit(
        &mut self,
        conn: &GpuConnection,
        opcode: u16,
        encoder: WireHandle,
    ) -> (bool, Vec<Box<dyn Kept>>) {
        let blob = self.writer.take();
        let written = conn
            .write_command(opcode, |w| {
                w.write_handle(encoder);
                w.write_bytes(&blob);
            })
            .is_ok();
        (written, core::mem::take(&mut self.kept))
    }
}

fn write_nested_record<F>(nested: &Mutex<Recording>, opcode: u16, f: F)
where
    F: FnOnce(&mut WireWriter),
{
    let mut rec = nested.lock().unwrap();
    let w = &mut rec.writer;
    let start = w.begin_record(opcode);
    f(w);
    w.end_record(start);
}

fn keep(nested: &Mutex<Recording>, resource: impl Kept) {
    nested.lock().unwrap().keep(resource);
}

fn track_mappable(nested: &Mutex<Recording>, buffer: Option<&WaffleBuffer>) {
    if let Some(last_use) = buffer.and_then(WaffleBuffer::mappable) {
        nested.lock().unwrap().mappable.push(last_use.clone());
    }
}

fn write_timestamps_parts(
    w: &mut WireWriter,
    parts: Option<(&wgpu::QuerySet, Option<u32>, Option<u32>)>,
) {
    match parts {
        Some((qs, begin, end)) => {
            w.write_u32(1);
            convert::write_pass_timestamp_writes(w, api_query_set_handle(qs), begin, end);
        }
        None => w.write_u32(0),
    }
}

fn extract_attachment_ops<T: Copy>(
    ops: Option<&Operations<T>>,
    default_clear: T,
) -> (u32, u32, T, bool) {
    match ops {
        Some(o) => {
            let clear = match o.load {
                LoadOp::Clear(v) => v,
                _ => default_clear,
            };
            (
                convert::load_op(&o.load),
                convert::store_op(o.store),
                clear,
                false,
            )
        }
        None => (
            enums::LOAD_OP_UNDEFINED,
            enums::STORE_OP_UNDEFINED,
            default_clear,
            true,
        ),
    }
}

fn write_pass_render_pipeline(
    nested: &Mutex<Recording>,
    opcode: u16,
    pipeline: &DispatchRenderPipeline,
) {
    let p = pipeline
        .as_custom::<WaffleRenderPipeline>()
        .expect("foreign render pipeline")
        .handle();
    keep(nested, pipeline.clone());
    write_nested_record(nested, opcode, |w| w.write_handle(p));
}

fn write_pass_bind_group(
    nested: &Mutex<Recording>,
    opcode: u16,
    index: u32,
    bind_group: Option<&DispatchBindGroup>,
    offsets: &[DynamicOffset],
) {
    let bg = handle_of_bind_group(bind_group);
    if let Some(group) = bind_group {
        keep(nested, group.clone());
    }
    write_nested_record(nested, opcode, |w| {
        w.write_u32(index);
        w.write_handle(bg);
        w.write_u32(offsets.len() as u32);
        for &off in offsets {
            w.write_u32(off);
        }
    });
}

fn write_pass_index_buffer(
    nested: &Mutex<Recording>,
    opcode: u16,
    buffer: &DispatchBuffer,
    index_format: IndexFormat,
    offset: BufferAddress,
    size: Option<BufferAddress>,
) {
    let buf = handle_of_buffer(buffer);
    keep(nested, buffer.clone());
    write_nested_record(nested, opcode, |w| {
        w.write_handle(buf);
        w.write_u32(convert::index_format(Some(index_format)));
        w.write_u64(offset);
        w.write_u64(size.unwrap_or(u64::MAX));
    });
}

fn write_pass_vertex_buffer(
    nested: &Mutex<Recording>,
    opcode: u16,
    slot: u32,
    buffer: Option<&DispatchBuffer>,
    offset: BufferAddress,
    size: Option<BufferAddress>,
) {
    let buf = buffer.map(handle_of_buffer).unwrap_or(WireHandle::NULL);
    if let Some(buffer) = buffer {
        keep(nested, buffer.clone());
    }
    write_nested_record(nested, opcode, |w| {
        w.write_u32(slot);
        w.write_handle(buf);
        w.write_u64(offset);
        w.write_u64(size.unwrap_or(u64::MAX));
    });
}

fn write_pass_immediates(nested: &Mutex<Recording>, opcode: u16, offset: u32, data: &[u8]) {
    write_nested_record(nested, opcode, |w| {
        w.write_u32(offset);
        w.write_bytes(data);
    });
}

fn write_pass_draw(
    nested: &Mutex<Recording>,
    opcode: u16,
    vertices: Range<u32>,
    instances: Range<u32>,
) {
    write_nested_record(nested, opcode, |w| {
        w.write_u32(vertices.end.saturating_sub(vertices.start));
        w.write_u32(instances.end.saturating_sub(instances.start));
        w.write_u32(vertices.start);
        w.write_u32(instances.start);
    });
}

fn write_pass_draw_indexed(
    nested: &Mutex<Recording>,
    opcode: u16,
    indices: Range<u32>,
    base_vertex: i32,
    instances: Range<u32>,
) {
    write_nested_record(nested, opcode, |w| {
        w.write_u32(indices.end.saturating_sub(indices.start));
        w.write_u32(instances.end.saturating_sub(instances.start));
        w.write_u32(indices.start);
        w.write_i32(base_vertex);
        w.write_u32(instances.start);
    });
}

fn write_pass_indirect(
    nested: &Mutex<Recording>,
    opcode: u16,
    indirect_buffer: &DispatchBuffer,
    indirect_offset: BufferAddress,
) {
    let buf = handle_of_buffer(indirect_buffer);
    keep(nested, indirect_buffer.clone());
    write_nested_record(nested, opcode, |w| {
        w.write_handle(buf);
        w.write_u64(indirect_offset);
    });
}

fn write_pass_label(nested: &Mutex<Recording>, opcode: u16, label: &str) {
    write_nested_record(nested, opcode, |w| w.write_string(label));
}

#[derive(Debug)]
pub struct WaffleCommandEncoder {
    inner: OwnedGpuHandle,
    nested: Arc<Mutex<Recording>>,
    /// Pass handles created in the deferred stream. They only become known to the host when
    /// `OP_ENCODE` is written; if the encoder drops unfinished, they are reclaimed locally.
    pass_handles: Mutex<Vec<(u32, WireHandle)>>,
}

impl WaffleCommandEncoder {
    pub(crate) fn new(conn: Arc<GpuConnection>, handle: WireHandle) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::COMMAND_ENCODER, handle),
            nested: Arc::default(),
            pass_handles: Mutex::new(Vec::new()),
        }
    }

    fn keep_render_pass_targets(&self, desc: &RenderPassDescriptor<'_>) {
        let mut rec = self.nested.lock().unwrap();
        for att in desc.color_attachments.iter().flatten() {
            rec.keep(att.view.clone());
            if let Some(resolve) = att.resolve_target {
                rec.keep(resolve.clone());
            }
        }
        if let Some(ds) = &desc.depth_stencil_attachment {
            rec.keep(ds.view.clone());
        }
        if let Some(qs) = desc.occlusion_query_set {
            rec.keep(qs.clone());
        }
        if let Some(t) = &desc.timestamp_writes {
            rec.keep(t.query_set.clone());
        }
    }

    fn track_pass_handle(&self, kind: u32, handle: WireHandle) {
        self.pass_handles.lock().unwrap().push((kind, handle));
    }
}

impl Drop for WaffleCommandEncoder {
    fn drop(&mut self) {
        let unpublished = core::mem::take(&mut *self.pass_handles.lock().unwrap());
        for (_, handle) in unpublished {
            self.inner.conn.reclaim_unpublished_handle(handle);
        }
    }
}

impl CommandEncoderInterface for WaffleCommandEncoder {
    fn copy_buffer_to_buffer(
        &self,
        source: &DispatchBuffer,
        source_offset: BufferAddress,
        destination: &DispatchBuffer,
        destination_offset: BufferAddress,
        copy_size: Option<BufferAddress>,
    ) {
        let src = source.as_custom::<WaffleBuffer>().expect("foreign buffer");
        let dst = handle_of_buffer(destination);
        keep(&self.nested, source.clone());
        keep(&self.nested, destination.clone());
        track_mappable(&self.nested, source.as_custom());
        track_mappable(&self.nested, destination.as_custom());
        let size = copy_size.unwrap_or_else(|| src.size().saturating_sub(source_offset));
        write_nested_record(
            &self.nested,
            op::COMMAND_ENCODER_COPY_BUFFER_TO_BUFFER,
            |w| {
                w.write_handle(src.handle());
                w.write_u64(source_offset);
                w.write_handle(dst);
                w.write_u64(destination_offset);
                w.write_u64(size);
            },
        );
    }

    fn copy_buffer_to_texture(
        &self,
        source: TexelCopyBufferInfo<'_>,
        destination: TexelCopyTextureInfo<'_>,
        copy_size: Extent3d,
    ) {
        let src_buf = api_buffer_handle(source.buffer);
        let dst_tex = api_texture_handle(destination.texture);
        keep(&self.nested, source.buffer.clone());
        track_mappable(&self.nested, source.buffer.as_custom());
        keep(&self.nested, destination.texture.clone());
        write_nested_record(
            &self.nested,
            op::COMMAND_ENCODER_COPY_BUFFER_TO_TEXTURE,
            |w| {
                convert::write_texel_copy_buffer_layout(
                    w,
                    source.layout.offset,
                    source.layout.bytes_per_row,
                    source.layout.rows_per_image,
                );
                w.write_handle(src_buf);
                convert::write_texel_copy_texture_info(
                    w,
                    dst_tex,
                    destination.mip_level,
                    destination.origin,
                    destination.aspect,
                );
                convert::write_extent_3d(w, copy_size);
            },
        );
    }

    fn copy_texture_to_buffer(
        &self,
        source: TexelCopyTextureInfo<'_>,
        destination: TexelCopyBufferInfo<'_>,
        copy_size: Extent3d,
    ) {
        let src_tex = api_texture_handle(source.texture);
        let dst_buf = api_buffer_handle(destination.buffer);
        keep(&self.nested, source.texture.clone());
        keep(&self.nested, destination.buffer.clone());
        track_mappable(&self.nested, destination.buffer.as_custom());
        write_nested_record(
            &self.nested,
            op::COMMAND_ENCODER_COPY_TEXTURE_TO_BUFFER,
            |w| {
                convert::write_texel_copy_texture_info(
                    w,
                    src_tex,
                    source.mip_level,
                    source.origin,
                    source.aspect,
                );
                convert::write_texel_copy_buffer_layout(
                    w,
                    destination.layout.offset,
                    destination.layout.bytes_per_row,
                    destination.layout.rows_per_image,
                );
                w.write_handle(dst_buf);
                convert::write_extent_3d(w, copy_size);
            },
        );
    }

    fn copy_texture_to_texture(
        &self,
        source: TexelCopyTextureInfo<'_>,
        destination: TexelCopyTextureInfo<'_>,
        copy_size: Extent3d,
    ) {
        let src_tex = api_texture_handle(source.texture);
        let dst_tex = api_texture_handle(destination.texture);
        keep(&self.nested, source.texture.clone());
        keep(&self.nested, destination.texture.clone());
        write_nested_record(
            &self.nested,
            op::COMMAND_ENCODER_COPY_TEXTURE_TO_TEXTURE,
            |w| {
                convert::write_texel_copy_texture_info(
                    w,
                    src_tex,
                    source.mip_level,
                    source.origin,
                    source.aspect,
                );
                convert::write_texel_copy_texture_info(
                    w,
                    dst_tex,
                    destination.mip_level,
                    destination.origin,
                    destination.aspect,
                );
                convert::write_extent_3d(w, copy_size);
            },
        );
    }

    fn begin_compute_pass(&self, desc: &ComputePassDescriptor<'_>) -> DispatchComputePass {
        let pass_handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        if let Some(t) = &desc.timestamp_writes {
            keep(&self.nested, t.query_set.clone());
        }
        write_nested_record(&self.nested, op::COMMAND_ENCODER_BEGIN_COMPUTE_PASS, |w| {
            w.write_handle(pass_handle);
            w.write_u32(1);
            w.write_empty_label_header(desc.label);
            write_timestamps_parts(
                w,
                desc.timestamp_writes.as_ref().map(|t| {
                    (
                        t.query_set,
                        t.beginning_of_pass_write_index,
                        t.end_of_pass_write_index,
                    )
                }),
            );
        });
        self.track_pass_handle(object_kind::COMPUTE_PASS_ENCODER, pass_handle);
        DispatchComputePass::custom(WaffleComputePass {
            nested: self.nested.clone(),
        })
    }

    fn begin_render_pass(&self, desc: &RenderPassDescriptor<'_>) -> DispatchRenderPass {
        let pass_handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        self.keep_render_pass_targets(desc);
        write_nested_record(&self.nested, op::COMMAND_ENCODER_BEGIN_RENDER_PASS, |w| {
            w.write_handle(pass_handle);
            w.write_empty_label_header(desc.label);
            w.write_u32(desc.color_attachments.len() as u32);
            for slot in desc.color_attachments {
                w.write_empty_chain();
                match slot {
                    None => {
                        w.write_handle(WireHandle::NULL);
                        w.write_u32(u32::MAX);
                        w.write_handle(WireHandle::NULL);
                        w.write_u32(enums::LOAD_OP_UNDEFINED);
                        w.write_u32(enums::STORE_OP_UNDEFINED);
                        convert::write_color(w, Color::TRANSPARENT);
                    }
                    Some(att) => {
                        w.write_handle(api_view_handle(att.view));
                        w.write_u32(att.depth_slice.unwrap_or(u32::MAX));
                        let resolve = att
                            .resolve_target
                            .map(api_view_handle)
                            .unwrap_or(WireHandle::NULL);
                        w.write_handle(resolve);
                        let (load, store, clear, _) =
                            extract_attachment_ops(Some(&att.ops), Color::TRANSPARENT);
                        w.write_u32(load);
                        w.write_u32(store);
                        convert::write_color(w, clear);
                    }
                }
            }
            match &desc.depth_stencil_attachment {
                None => w.write_u32(0),
                Some(ds) => {
                    w.write_u32(1);
                    w.write_empty_chain();
                    w.write_handle(api_view_handle(ds.view));
                    let (d_load, d_store, d_clear, d_ro) =
                        extract_attachment_ops(ds.depth_ops.as_ref(), f32::NAN);
                    w.write_u32(d_load);
                    w.write_u32(d_store);
                    w.write_f32(d_clear);
                    w.write_bool(d_ro);
                    let (s_load, s_store, s_clear, s_ro) =
                        extract_attachment_ops(ds.stencil_ops.as_ref(), 0u32);
                    w.write_u32(s_load);
                    w.write_u32(s_store);
                    w.write_u32(s_clear);
                    w.write_bool(s_ro);
                }
            }
            let occlusion = desc
                .occlusion_query_set
                .map(api_query_set_handle)
                .unwrap_or(WireHandle::NULL);
            w.write_handle(occlusion);
            write_timestamps_parts(
                w,
                desc.timestamp_writes.as_ref().map(|t| {
                    (
                        t.query_set,
                        t.beginning_of_pass_write_index,
                        t.end_of_pass_write_index,
                    )
                }),
            );
        });
        self.track_pass_handle(object_kind::RENDER_PASS_ENCODER, pass_handle);
        DispatchRenderPass::custom(WaffleRenderPass {
            nested: self.nested.clone(),
        })
    }

    fn begin_ray_tracing_pass(
        &self,
        _desc: &RayTracingPassDescriptor<'_>,
    ) -> DispatchRayTracingPass {
        DispatchRayTracingPass::custom(UnsupportedRayTracingPass)
    }

    fn finish(&mut self) -> DispatchCommandBuffer {
        let cmd_buf_handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        write_nested_record(&self.nested, op::COMMAND_ENCODER_FINISH, |w| {
            w.write_handle(cmd_buf_handle);
            w.write_u32(0);
        });
        let mut nested = self.nested.lock().unwrap();
        let (written, kept) = nested.emit(&self.inner.conn, op::ENCODE, self.inner.handle);
        let mappable = core::mem::take(&mut nested.mappable);
        drop(nested);
        drop(kept);
        let pass_handles = core::mem::take(&mut *self.pass_handles.lock().unwrap());
        for (kind, handle) in pass_handles {
            if written {
                self.inner.conn.release_handle(kind, handle);
            } else {
                self.inner.conn.reclaim_unpublished_handle(handle);
            }
        }
        DispatchCommandBuffer::custom(WaffleCommandBuffer::new(
            self.inner.conn.clone(),
            cmd_buf_handle,
            mappable,
        ))
    }

    fn clear_texture(
        &self,
        _texture: &DispatchTexture,
        _subresource_range: &ImageSubresourceRange,
    ) {
    }

    fn clear_buffer(
        &self,
        buffer: &DispatchBuffer,
        offset: BufferAddress,
        size: Option<BufferAddress>,
    ) {
        let buf = handle_of_buffer(buffer);
        keep(&self.nested, buffer.clone());
        track_mappable(&self.nested, buffer.as_custom());
        write_nested_record(&self.nested, op::COMMAND_ENCODER_CLEAR_BUFFER, |w| {
            w.write_handle(buf);
            w.write_u64(offset);
            w.write_u64(size.unwrap_or(u64::MAX));
        });
    }

    fn insert_debug_marker(&self, label: &str) {
        write_pass_label(&self.nested, op::COMMAND_ENCODER_INSERT_DEBUG_MARKER, label);
    }

    fn push_debug_group(&self, label: &str) {
        write_pass_label(&self.nested, op::COMMAND_ENCODER_PUSH_DEBUG_GROUP, label);
    }

    fn pop_debug_group(&self) {
        write_nested_record(&self.nested, op::COMMAND_ENCODER_POP_DEBUG_GROUP, |_| {});
    }

    fn write_timestamp(&self, _query_set: &DispatchQuerySet, _query_index: u32) {}

    fn resolve_query_set(
        &self,
        query_set: &DispatchQuerySet,
        first_query: u32,
        query_count: u32,
        destination: &DispatchBuffer,
        destination_offset: BufferAddress,
    ) {
        let qs = handle_of_query_set(query_set);
        let dst = handle_of_buffer(destination);
        keep(&self.nested, query_set.clone());
        keep(&self.nested, destination.clone());
        write_nested_record(&self.nested, op::COMMAND_ENCODER_RESOLVE_QUERY_SET, |w| {
            w.write_handle(qs);
            w.write_u32(first_query);
            w.write_u32(query_count);
            w.write_handle(dst);
            w.write_u64(destination_offset);
        });
    }

    fn mark_acceleration_structures_built<'a>(
        &self,
        _blas: &mut dyn Iterator<Item = &'a Blas>,
        _tlas: &mut dyn Iterator<Item = &'a Tlas>,
    ) {
    }

    fn build_acceleration_structures<'a>(
        &self,
        _blas: &mut dyn Iterator<Item = &'a BlasBuildEntry<'a>>,
        _tlas: &mut dyn Iterator<Item = &'a Tlas>,
    ) {
    }

    fn transition_resources<'a>(
        &mut self,
        _buffer_transitions: &mut dyn Iterator<Item = BufferTransition<&'a DispatchBuffer>>,
        _texture_transitions: &mut dyn Iterator<Item = TextureTransition<&'a DispatchTexture>>,
    ) {
    }
}

macro_rules! impl_pass_bind_and_debug {
    ($bind_op:expr, $imm_op:expr, $marker_op:expr, $push_op:expr, $pop_op:expr) => {
        fn set_bind_group(
            &mut self,
            index: u32,
            bind_group: Option<&DispatchBindGroup>,
            offsets: &[DynamicOffset],
        ) {
            write_pass_bind_group(&self.nested, $bind_op, index, bind_group, offsets);
        }
        fn set_immediates(&mut self, offset: u32, data: &[u8]) {
            write_pass_immediates(&self.nested, $imm_op, offset, data);
        }
        fn insert_debug_marker(&mut self, label: &str) {
            write_pass_label(&self.nested, $marker_op, label);
        }
        fn push_debug_group(&mut self, group_label: &str) {
            write_pass_label(&self.nested, $push_op, group_label);
        }
        fn pop_debug_group(&mut self) {
            write_nested_record(&self.nested, $pop_op, |_| {});
        }
    };
}

macro_rules! impl_render_buffer_and_draw {
    ($idx_op:expr, $vtx_op:expr, $draw_op:expr, $draw_idx_op:expr, $ind_op:expr, $ind_idx_op:expr) => {
        fn set_index_buffer(
            &mut self,
            buffer: &DispatchBuffer,
            index_format: IndexFormat,
            offset: BufferAddress,
            size: Option<BufferAddress>,
        ) {
            write_pass_index_buffer(&self.nested, $idx_op, buffer, index_format, offset, size);
        }
        fn set_vertex_buffer(
            &mut self,
            slot: u32,
            buffer: Option<&DispatchBuffer>,
            offset: BufferAddress,
            size: Option<BufferAddress>,
        ) {
            write_pass_vertex_buffer(&self.nested, $vtx_op, slot, buffer, offset, size);
        }
        fn draw(&mut self, vertices: Range<u32>, instances: Range<u32>) {
            write_pass_draw(&self.nested, $draw_op, vertices, instances);
        }
        fn draw_indexed(&mut self, indices: Range<u32>, base_vertex: i32, instances: Range<u32>) {
            write_pass_draw_indexed(&self.nested, $draw_idx_op, indices, base_vertex, instances);
        }
        fn draw_indirect(
            &mut self,
            indirect_buffer: &DispatchBuffer,
            indirect_offset: BufferAddress,
        ) {
            write_pass_indirect(&self.nested, $ind_op, indirect_buffer, indirect_offset);
        }
        fn draw_indexed_indirect(
            &mut self,
            indirect_buffer: &DispatchBuffer,
            indirect_offset: BufferAddress,
        ) {
            write_pass_indirect(&self.nested, $ind_idx_op, indirect_buffer, indirect_offset);
        }
    };
}

#[derive(Debug)]
pub struct WaffleRenderPass {
    nested: Arc<Mutex<Recording>>,
}

impl Drop for WaffleRenderPass {
    fn drop(&mut self) {
        write_nested_record(&self.nested, op::RENDER_PASS_ENCODER_END, |_| {});
    }
}

impl RenderPassInterface for WaffleRenderPass {
    fn set_pipeline(&mut self, pipeline: &DispatchRenderPipeline) {
        write_pass_render_pipeline(&self.nested, op::RENDER_PASS_ENCODER_SET_PIPELINE, pipeline);
    }

    impl_pass_bind_and_debug!(
        op::RENDER_PASS_ENCODER_SET_BIND_GROUP,
        op::RENDER_PASS_ENCODER_SET_IMMEDIATES,
        op::RENDER_PASS_ENCODER_INSERT_DEBUG_MARKER,
        op::RENDER_PASS_ENCODER_PUSH_DEBUG_GROUP,
        op::RENDER_PASS_ENCODER_POP_DEBUG_GROUP
    );
    impl_render_buffer_and_draw!(
        op::RENDER_PASS_ENCODER_SET_INDEX_BUFFER,
        op::RENDER_PASS_ENCODER_SET_VERTEX_BUFFER,
        op::RENDER_PASS_ENCODER_DRAW,
        op::RENDER_PASS_ENCODER_DRAW_INDEXED,
        op::RENDER_PASS_ENCODER_DRAW_INDIRECT,
        op::RENDER_PASS_ENCODER_DRAW_INDEXED_INDIRECT
    );

    fn set_blend_constant(&mut self, color: Color) {
        write_nested_record(
            &self.nested,
            op::RENDER_PASS_ENCODER_SET_BLEND_CONSTANT,
            |w| convert::write_color(w, color),
        );
    }

    fn set_scissor_rect(&mut self, x: u32, y: u32, width: u32, height: u32) {
        write_nested_record(
            &self.nested,
            op::RENDER_PASS_ENCODER_SET_SCISSOR_RECT,
            |w| {
                w.write_u32(x);
                w.write_u32(y);
                w.write_u32(width);
                w.write_u32(height);
            },
        );
    }

    fn set_viewport(
        &mut self,
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        min_depth: f32,
        max_depth: f32,
    ) {
        write_nested_record(&self.nested, op::RENDER_PASS_ENCODER_SET_VIEWPORT, |w| {
            w.write_f32(x);
            w.write_f32(y);
            w.write_f32(width);
            w.write_f32(height);
            w.write_f32(min_depth);
            w.write_f32(max_depth);
        });
    }

    fn set_stencil_reference(&mut self, reference: u32) {
        write_nested_record(
            &self.nested,
            op::RENDER_PASS_ENCODER_SET_STENCIL_REFERENCE,
            |w| w.write_u32(reference),
        );
    }

    fn draw_mesh_tasks(&mut self, _x: u32, _y: u32, _z: u32) {}
    fn draw_mesh_tasks_indirect(&mut self, _b: &DispatchBuffer, _o: BufferAddress) {}
    fn multi_draw_indirect(&mut self, _b: &DispatchBuffer, _o: BufferAddress, _c: u32) {}
    fn multi_draw_indexed_indirect(&mut self, _b: &DispatchBuffer, _o: BufferAddress, _c: u32) {}
    fn multi_draw_indirect_count(
        &mut self,
        _b: &DispatchBuffer,
        _o: BufferAddress,
        _cb: &DispatchBuffer,
        _co: BufferAddress,
        _m: u32,
    ) {
    }
    fn multi_draw_mesh_tasks_indirect(&mut self, _b: &DispatchBuffer, _o: BufferAddress, _c: u32) {}
    fn multi_draw_indexed_indirect_count(
        &mut self,
        _b: &DispatchBuffer,
        _o: BufferAddress,
        _cb: &DispatchBuffer,
        _co: BufferAddress,
        _m: u32,
    ) {
    }
    fn multi_draw_mesh_tasks_indirect_count(
        &mut self,
        _b: &DispatchBuffer,
        _o: BufferAddress,
        _cb: &DispatchBuffer,
        _co: BufferAddress,
        _m: u32,
    ) {
    }

    fn write_timestamp(&mut self, _query_set: &DispatchQuerySet, _query_index: u32) {}

    fn begin_occlusion_query(&mut self, query_index: u32) {
        write_nested_record(
            &self.nested,
            op::RENDER_PASS_ENCODER_BEGIN_OCCLUSION_QUERY,
            |w| w.write_u32(query_index),
        );
    }

    fn end_occlusion_query(&mut self) {
        write_nested_record(
            &self.nested,
            op::RENDER_PASS_ENCODER_END_OCCLUSION_QUERY,
            |_| {},
        );
    }

    fn begin_pipeline_statistics_query(&mut self, _qs: &DispatchQuerySet, _qi: u32) {}
    fn end_pipeline_statistics_query(&mut self) {}

    fn execute_bundles(&mut self, render_bundles: &mut dyn Iterator<Item = &DispatchRenderBundle>) {
        let mut handles = Vec::new();
        for bundle in render_bundles {
            handles.push(
                bundle
                    .as_custom::<WaffleRenderBundle>()
                    .expect("foreign render bundle")
                    .handle(),
            );
            keep(&self.nested, bundle.clone());
        }
        write_nested_record(&self.nested, op::RENDER_PASS_ENCODER_EXECUTE_BUNDLES, |w| {
            w.write_u32(handles.len() as u32);
            for h in handles {
                w.write_handle(h);
            }
        });
    }
}

#[derive(Debug)]
pub struct WaffleComputePass {
    nested: Arc<Mutex<Recording>>,
}

impl Drop for WaffleComputePass {
    fn drop(&mut self) {
        write_nested_record(&self.nested, op::COMPUTE_PASS_ENCODER_END, |_| {});
    }
}

impl ComputePassInterface for WaffleComputePass {
    fn set_pipeline(&mut self, pipeline: &DispatchComputePipeline) {
        let p = pipeline
            .as_custom::<WaffleComputePipeline>()
            .expect("foreign compute pipeline")
            .handle();
        keep(&self.nested, pipeline.clone());
        write_nested_record(&self.nested, op::COMPUTE_PASS_ENCODER_SET_PIPELINE, |w| {
            w.write_handle(p);
        });
    }

    impl_pass_bind_and_debug!(
        op::COMPUTE_PASS_ENCODER_SET_BIND_GROUP,
        op::COMPUTE_PASS_ENCODER_SET_IMMEDIATES,
        op::COMPUTE_PASS_ENCODER_INSERT_DEBUG_MARKER,
        op::COMPUTE_PASS_ENCODER_PUSH_DEBUG_GROUP,
        op::COMPUTE_PASS_ENCODER_POP_DEBUG_GROUP
    );

    fn write_timestamp(&mut self, _qs: &DispatchQuerySet, _qi: u32) {}
    fn begin_pipeline_statistics_query(&mut self, _qs: &DispatchQuerySet, _qi: u32) {}
    fn end_pipeline_statistics_query(&mut self) {}

    fn dispatch_workgroups(&mut self, x: u32, y: u32, z: u32) {
        write_nested_record(
            &self.nested,
            op::COMPUTE_PASS_ENCODER_DISPATCH_WORKGROUPS,
            |w| {
                w.write_u32(x);
                w.write_u32(y);
                w.write_u32(z);
            },
        );
    }

    fn dispatch_workgroups_indirect(
        &mut self,
        indirect_buffer: &DispatchBuffer,
        indirect_offset: BufferAddress,
    ) {
        write_pass_indirect(
            &self.nested,
            op::COMPUTE_PASS_ENCODER_DISPATCH_WORKGROUPS_INDIRECT,
            indirect_buffer,
            indirect_offset,
        );
    }

    fn transition_resources<'a>(
        &mut self,
        _bt: &mut dyn Iterator<Item = BufferTransition<&'a DispatchBuffer>>,
        _tt: &mut dyn Iterator<Item = TextureTransition<&'a DispatchTextureView>>,
    ) {
    }
}

#[derive(Debug)]
pub struct WaffleRenderBundleEncoder {
    inner: OwnedGpuHandle,
    nested: Mutex<Recording>,
}

impl WaffleRenderBundleEncoder {
    pub(crate) fn new(conn: Arc<GpuConnection>, handle: WireHandle) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::RENDER_BUNDLE_ENCODER, handle),
            nested: Mutex::default(),
        }
    }
}

impl RenderBundleEncoderInterface for WaffleRenderBundleEncoder {
    fn set_pipeline(&mut self, pipeline: &DispatchRenderPipeline) {
        write_pass_render_pipeline(
            &self.nested,
            op::RENDER_BUNDLE_ENCODER_SET_PIPELINE,
            pipeline,
        );
    }

    impl_pass_bind_and_debug!(
        op::RENDER_BUNDLE_ENCODER_SET_BIND_GROUP,
        op::RENDER_BUNDLE_ENCODER_SET_IMMEDIATES,
        op::RENDER_BUNDLE_ENCODER_INSERT_DEBUG_MARKER,
        op::RENDER_BUNDLE_ENCODER_PUSH_DEBUG_GROUP,
        op::RENDER_BUNDLE_ENCODER_POP_DEBUG_GROUP
    );
    impl_render_buffer_and_draw!(
        op::RENDER_BUNDLE_ENCODER_SET_INDEX_BUFFER,
        op::RENDER_BUNDLE_ENCODER_SET_VERTEX_BUFFER,
        op::RENDER_BUNDLE_ENCODER_DRAW,
        op::RENDER_BUNDLE_ENCODER_DRAW_INDEXED,
        op::RENDER_BUNDLE_ENCODER_DRAW_INDIRECT,
        op::RENDER_BUNDLE_ENCODER_DRAW_INDEXED_INDIRECT
    );

    fn finish(self, desc: &RenderBundleDescriptor<'_>) -> DispatchRenderBundle {
        let bundle_handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        write_nested_record(&self.nested, op::RENDER_BUNDLE_ENCODER_FINISH, |w| {
            w.write_handle(bundle_handle);
            match desc.label {
                Some(label) => {
                    w.write_u32(1);
                    w.write_empty_label_header(Some(label));
                }
                None => w.write_u32(0),
            }
        });
        let (_, kept) = self.nested.lock().unwrap().emit(
            &self.inner.conn,
            op::RENDER_BUNDLE,
            self.inner.handle,
        );
        drop(kept);
        DispatchRenderBundle::custom(WaffleRenderBundle::new(
            self.inner.conn.clone(),
            object_kind::RENDER_BUNDLE,
            bundle_handle,
        ))
    }

    fn finish_boxed(self: Box<Self>, desc: &RenderBundleDescriptor<'_>) -> DispatchRenderBundle {
        (*self).finish(desc)
    }
}

#[derive(Debug)]
struct UnsupportedRayTracingPass;
impl Drop for UnsupportedRayTracingPass {
    fn drop(&mut self) {}
}
impl RayTracingPassInterface for UnsupportedRayTracingPass {
    fn set_pipeline(&mut self, _p: &DispatchRayTracingPipeline) {}
    fn set_bind_group(&mut self, _i: u32, _bg: Option<&DispatchBindGroup>, _o: &[DynamicOffset]) {}
    fn set_immediates(&mut self, _o: u32, _d: &[u8]) {}
    fn insert_debug_marker(&mut self, _l: &str) {}
    fn push_debug_group(&mut self, _l: &str) {}
    fn pop_debug_group(&mut self) {}
    fn trace_rays(&mut self, _x: u32, _y: u32, _z: u32) {}
    fn trace_rays_indirect(&mut self, _b: &DispatchBuffer, _o: BufferAddress) {}
}
