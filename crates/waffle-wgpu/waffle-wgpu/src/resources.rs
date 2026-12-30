//! GPU resource wrappers implementing `wgpu::custom::*Interface`.

use std::ops::Range;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use waffle_gpu_sys::{CompletionBody, WireHandle, WireReader, enums, object_kind, op};
use wgpu::custom::{
    BindGroupInterface, BindGroupLayoutInterface, BlasInterface, BufferInterface,
    BufferMappedRangeInterface, CommandBufferInterface, ComputePipelineInterface,
    DispatchBindGroupLayout, DispatchBufferMappedRange, DispatchTextureView,
    ExternalTextureInterface, PipelineCacheInterface, PipelineLayoutInterface, QuerySetInterface,
    QueueWriteBufferInterface, RayTracingPipelineInterface, RenderBundleInterface,
    RenderPipelineInterface, SamplerInterface, ShaderModuleInterface, TextureInterface,
    TextureViewInterface, TlasInterface,
};
use wgpu::{
    BlasAsyncError, BufferAddress, BufferAsyncError, BufferUsages, CompilationInfo,
    CompilationMessage, CompilationMessageType, Extent3d, MapMode, MapRangeError, QueryType,
    SourceLocation, TextureDimension, TextureFormat, TextureUsages, TextureViewDescriptor,
    TextureViewDimension, WriteOnly,
};

use crate::connection::{GpuConnection, MAX_WRITE_MAP_BYTES, OwnedGpuHandle};
use crate::convert;
use crate::map_request::{MapRequest, PendingMap, read_map_reply};
use crate::timeline::{LastUse, Timeline};

// wgpu 31 gives custom backends no public `MapRangeError` constructor. wgpu validates mapped ranges
// before dispatching here, so these failures are broken invariants.
pub(crate) fn make_map_range_error(msg: String) -> MapRangeError {
    panic!("waffle-wgpu mapped range invariant broken: {msg}")
}

macro_rules! simple_resource {
    ($name:ident, $trait_name:ident) => {
        #[derive(Debug)]
        pub struct $name {
            pub(crate) inner: OwnedGpuHandle,
        }

        impl $name {
            pub(crate) fn new(conn: Arc<GpuConnection>, kind: u32, handle: WireHandle) -> Self {
                Self {
                    inner: OwnedGpuHandle::new(conn, kind, handle),
                }
            }

            pub(crate) fn handle(&self) -> WireHandle {
                self.inner.handle
            }
        }

        impl $trait_name for $name {}
    };
}

simple_resource!(WaffleBindGroupLayout, BindGroupLayoutInterface);
simple_resource!(WaffleBindGroup, BindGroupInterface);
simple_resource!(WaffleTextureView, TextureViewInterface);
simple_resource!(WaffleSampler, SamplerInterface);
simple_resource!(WafflePipelineLayout, PipelineLayoutInterface);
simple_resource!(WaffleRenderBundle, RenderBundleInterface);

#[derive(Debug)]
pub struct WaffleCommandBuffer {
    inner: OwnedGpuHandle,
    /// The mappable buffers its commands use.
    mappable: Vec<LastUse>,
}

impl WaffleCommandBuffer {
    pub(crate) fn new(
        conn: Arc<GpuConnection>,
        handle: WireHandle,
        mappable: Vec<LastUse>,
    ) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::COMMAND_BUFFER, handle),
            mappable,
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }

    pub(crate) fn mappable(&self) -> &[LastUse] {
        &self.mappable
    }
}

impl CommandBufferInterface for WaffleCommandBuffer {}

#[derive(Debug)]
pub struct WaffleShaderModule {
    pub(crate) inner: OwnedGpuHandle,
}

impl WaffleShaderModule {
    pub(crate) fn new(conn: Arc<GpuConnection>, handle: WireHandle) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::SHADER_MODULE, handle),
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }
}

impl ShaderModuleInterface for WaffleShaderModule {
    fn get_compilation_info(&self) -> Pin<Box<dyn wgpu::custom::ShaderCompilationInfoFuture>> {
        let conn = self.inner.conn.clone();
        let handle = self.inner.handle;
        let info = query_compilation_info(&conn, handle).unwrap_or(CompilationInfo {
            messages: Vec::new(),
        });
        Box::pin(async move { info })
    }
}

fn query_compilation_info(conn: &GpuConnection, module: WireHandle) -> Option<CompilationInfo> {
    let token = conn.alloc_token().ok()?;
    conn.write_command(op::SHADER_MODULE_GET_COMPILATION_INFO, |w| {
        w.write_token(token);
        w.write_handle(module);
    })
    .ok()?;
    let record = conn.wait_for_token(token).ok()?;
    let (payload, length) = match record.body {
        CompletionBody::CompilationResult {
            payload, length, ..
        }
        | CompletionBody::CompilationInfo { payload, length } => (payload, length),
        _ => return None,
    };
    let bytes = conn.read_payload(payload, length).ok()?;
    decode_compilation_info(&bytes)
}

fn decode_compilation_info(bytes: &[u8]) -> Option<CompilationInfo> {
    let mut r = WireReader::new(bytes);
    let _chain = r.read_u32().ok()?;
    let count = r.read_u32().ok()? as usize;
    let mut messages = Vec::with_capacity(count);
    for _ in 0..count {
        let _mchain = r.read_u32().ok()?;
        let message = r.read_string().ok()?;
        let kind = r.read_u32().ok()?;
        let line_number = r.read_u64().ok()?;
        let line_position = r.read_u64().ok()?;
        let offset = r.read_u64().ok()?;
        let length = r.read_u64().ok()?;
        let message_type = match kind {
            enums::COMPILATION_MESSAGE_TYPE_ERROR => CompilationMessageType::Error,
            enums::COMPILATION_MESSAGE_TYPE_WARNING => CompilationMessageType::Warning,
            _ => CompilationMessageType::Info,
        };
        messages.push(CompilationMessage {
            message,
            message_type,
            location: Some(SourceLocation {
                line_number: line_number as u32,
                line_position: line_position as u32,
                offset: offset as u32,
                length: length as u32,
            }),
        });
    }
    Some(CompilationInfo { messages })
}

#[derive(Debug)]
pub struct WaffleRenderPipeline {
    pub(crate) inner: OwnedGpuHandle,
}

impl WaffleRenderPipeline {
    pub(crate) fn new(conn: Arc<GpuConnection>, handle: WireHandle) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::RENDER_PIPELINE, handle),
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }
}

fn get_pipeline_bind_group_layout(
    conn: &Arc<GpuConnection>,
    opcode: u16,
    pipeline: WireHandle,
    index: u32,
) -> DispatchBindGroupLayout {
    let layout_handle = conn.alloc_handle().expect("GPU handle table exhausted");
    let _ = conn.write_command(opcode, |w| {
        w.write_handle(layout_handle);
        w.write_handle(pipeline);
        w.write_u32(index);
    });
    DispatchBindGroupLayout::custom(WaffleBindGroupLayout::new(
        conn.clone(),
        object_kind::BIND_GROUP_LAYOUT,
        layout_handle,
    ))
}

impl RenderPipelineInterface for WaffleRenderPipeline {
    fn get_bind_group_layout(&self, index: u32) -> DispatchBindGroupLayout {
        get_pipeline_bind_group_layout(
            &self.inner.conn,
            op::RENDER_PIPELINE_GET_BIND_GROUP_LAYOUT,
            self.inner.handle,
            index,
        )
    }
}

#[derive(Debug)]
pub struct WaffleComputePipeline {
    pub(crate) inner: OwnedGpuHandle,
}

impl WaffleComputePipeline {
    pub(crate) fn new(conn: Arc<GpuConnection>, handle: WireHandle) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::COMPUTE_PIPELINE, handle),
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }
}

impl ComputePipelineInterface for WaffleComputePipeline {
    fn get_bind_group_layout(&self, index: u32) -> DispatchBindGroupLayout {
        get_pipeline_bind_group_layout(
            &self.inner.conn,
            op::COMPUTE_PIPELINE_GET_BIND_GROUP_LAYOUT,
            self.inner.handle,
            index,
        )
    }

    fn get_subgroup_size(&self) -> Option<u32> {
        None
    }
}

#[derive(Debug)]
pub struct WaffleQuerySet {
    pub(crate) inner: OwnedGpuHandle,
    ty: QueryType,
    count: u32,
}

impl WaffleQuerySet {
    pub(crate) fn new(
        conn: Arc<GpuConnection>,
        handle: WireHandle,
        ty: QueryType,
        count: u32,
    ) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::QUERY_SET, handle),
            ty,
            count,
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }
}

impl QuerySetInterface for WaffleQuerySet {
    fn destroy(&self) {
        let _ = self.inner.conn.write_command(op::QUERY_SET_DESTROY, |w| {
            w.write_handle(self.inner.handle);
        });
    }

    fn ty(&self) -> QueryType {
        self.ty
    }

    fn count(&self) -> u32 {
        self.count
    }
}

/// The CPU image of a mapped buffer range. Views copy from it and write back into it, so every
/// view sees the latest bytes, and unmap sends each written byte once, in order.
#[derive(Debug, Default)]
pub(crate) struct BufferMappingState {
    mapped: bool,
    writable: bool,
    range_offset: u64,
    data: Vec<u8>,
    /// Written ranges relative to `range_offset`. They may overlap until unmap merges them.
    dirty: Vec<Range<usize>>,
    /// A `map_async` whose callback has not run yet.
    pub(crate) pending_map: Option<PendingMap>,
}

impl BufferMappingState {
    pub(crate) fn mapped(writable: bool, range_offset: u64, data: Vec<u8>) -> Self {
        Self {
            mapped: true,
            writable,
            range_offset,
            data,
            ..Self::default()
        }
    }

    pub(crate) fn pending_map(&mut self, id: u64) -> Option<&mut PendingMap> {
        self.pending_map.as_mut().filter(|pending| pending.id == id)
    }

    /// Copies `sub_range` out of the mapped image without holding the mutex across error paths.
    fn slice_copy(
        &self,
        sub_range: Range<BufferAddress>,
    ) -> Result<(usize, bool, Vec<u8>), &'static str> {
        if !self.mapped {
            return Err("buffer is not mapped");
        }
        let rel_start = sub_range
            .start
            .checked_sub(self.range_offset)
            .ok_or("sub_range starts before mapped range")? as usize;
        let rel_end = sub_range
            .end
            .checked_sub(self.range_offset)
            .ok_or("sub_range ends before mapped range")? as usize;
        if rel_end > self.data.len() || rel_start > rel_end {
            return Err("sub_range exceeds mapped buffer bounds");
        }
        Ok((
            rel_start,
            self.writable,
            self.data[rel_start..rel_end].to_vec(),
        ))
    }

    /// Sorted, non-overlapping, non-adjacent written ranges with their final bytes, as the
    /// runtime's write-back record requires.
    fn take_writes(&mut self) -> Vec<(u64, &[u8])> {
        let mut dirty = core::mem::take(&mut self.dirty);
        dirty.sort_by_key(|range| range.start);
        let mut merged: Vec<Range<usize>> = Vec::with_capacity(dirty.len());
        for range in dirty {
            match merged.last_mut() {
                Some(last) if range.start <= last.end => last.end = last.end.max(range.end),
                _ => merged.push(range),
            }
        }
        merged
            .into_iter()
            .filter(|range| !range.is_empty())
            .map(|range| (self.range_offset + range.start as u64, &self.data[range]))
            .collect()
    }
}

#[derive(Debug)]
pub struct WaffleBuffer {
    pub(crate) inner: OwnedGpuHandle,
    timeline: Arc<Timeline>,
    last_use: LastUse,
    size: BufferAddress,
    usage: BufferUsages,
    mapping: Arc<Mutex<BufferMappingState>>,
}

impl WaffleBuffer {
    pub(crate) fn new(
        conn: Arc<GpuConnection>,
        timeline: Arc<Timeline>,
        handle: WireHandle,
        size: BufferAddress,
        usage: BufferUsages,
        mapped_at_creation: bool,
    ) -> Self {
        let mapping = if mapped_at_creation {
            BufferMappingState::mapped(true, 0, vec![0u8; size as usize])
        } else {
            BufferMappingState::default()
        };
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::BUFFER, handle),
            timeline,
            last_use: LastUse::default(),
            size,
            usage,
            mapping: Arc::new(Mutex::new(mapping)),
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }

    /// Where to note the submissions that use this buffer, if it can be mapped after them.
    pub(crate) fn mappable(&self) -> Option<&LastUse> {
        let mappable = BufferUsages::MAP_READ | BufferUsages::MAP_WRITE;
        self.usage.intersects(mappable).then_some(&self.last_use)
    }

    pub fn is_mapped(&self) -> bool {
        self.mapping.lock().unwrap().mapped
    }

    /// Stops waiting for the current part of a map that was taken out of `mapping`. Its bytes are
    /// still copied when they arrive, which frees their room, but no user code runs for them.
    fn discard_reply(&self, pending: &PendingMap) {
        let Some(token) = pending.token else {
            return;
        };
        let conn = Arc::downgrade(&self.inner.conn);
        let detached = self.inner.conn.detach_token_callback(
            token,
            Box::new(move |record| {
                let Some(conn) = conn.upgrade() else {
                    return;
                };
                if let Some(record) = record {
                    let _ = read_map_reply(&conn, record);
                }
                conn.map_reply_done(None);
            }),
        );
        drop(detached);
    }

    /// Runs the callback of a map that was taken out of `mapping`.
    fn fail_canceled_map(&self, pending: PendingMap) {
        self.timeline.finish_map(pending.id);
        (pending.callback)(Err(BufferAsyncError));
        self.inner.conn.run_ready_callbacks();
    }

    fn cancel_pending_map(&self) {
        let pending = self.mapping.lock().unwrap().pending_map.take();
        if let Some(pending) = pending {
            self.discard_reply(&pending);
            self.fail_canceled_map(pending);
        }
    }

    /// Encodes either `BUFFER_UNMAP` or `BUFFER_UNMAP_WRITES` (which also unmaps) from an owned
    /// snapshot of the mapping state, with no mutex held.
    fn write_unmap_records(&self, prev: &mut BufferMappingState) {
        let writes = prev.take_writes();
        if writes.is_empty() {
            let _ = self.inner.conn.write_command(op::BUFFER_UNMAP, |w| {
                w.write_handle(self.inner.handle);
            });
            return;
        }
        let _ = self.inner.conn.write_command(op::BUFFER_UNMAP_WRITES, |w| {
            w.write_handle(self.inner.handle);
            w.write_u32(writes.len() as u32);
            for (offset, bytes) in &writes {
                w.write_u64(*offset);
                w.write_bytes(bytes);
            }
        });
    }
}

impl Drop for WaffleBuffer {
    fn drop(&mut self) {
        self.cancel_pending_map();
    }
}

impl BufferInterface for WaffleBuffer {
    fn map_async(
        &self,
        mode: MapMode,
        range: Range<BufferAddress>,
        callback: wgpu::custom::BufferMapCallback,
    ) {
        self.cancel_pending_map();
        let conn = &self.inner.conn;
        let id = self.timeline.start_map(&self.last_use);
        let too_large = range.end.saturating_sub(range.start) > MAX_WRITE_MAP_BYTES;
        if conn.is_closed() || (mode == MapMode::Write && too_large) {
            let timeline = self.timeline.clone();
            conn.enqueue_user_callback(Box::new(move |_| {
                timeline.finish_map(id);
                callback(Err(BufferAsyncError));
            }));
            return;
        }
        let pending = PendingMap::new(id, mode, range, callback);
        let request = MapRequest::new(
            &pending,
            conn,
            &self.timeline,
            self.inner.handle,
            &self.mapping,
        );
        self.mapping.lock().unwrap().pending_map = Some(pending);
        conn.request_map(request);
    }

    fn get_mapped_range(
        &self,
        sub_range: Range<BufferAddress>,
    ) -> Result<DispatchBufferMappedRange, MapRangeError> {
        let range = self.mapping.lock().unwrap().slice_copy(sub_range);
        let (start, writable, data) = match range {
            Ok(parts) => parts,
            Err(msg) => return Err(make_map_range_error(msg.to_string())),
        };
        Ok(DispatchBufferMappedRange::custom(WaffleBufferMappedRange {
            mapping: self.mapping.clone(),
            start,
            writable,
            dirty: false,
            data,
        }))
    }

    fn unmap(&self) {
        // Take the state out of the mutex first so neither `write_command` auto-flush failures nor
        // canceled callbacks can deadlock re-entering this buffer.
        let mut prev = core::mem::take(&mut *self.mapping.lock().unwrap());
        let pending = prev.pending_map.take();
        if let Some(pending) = &pending {
            self.discard_reply(pending);
        }
        // Emit UNMAP / UNMAP_WRITES before invoking the canceled user callback so any retry
        // `map_async` from that callback lands on the wire strictly after UNMAP.
        if prev.mapped || pending.is_some() {
            self.write_unmap_records(&mut prev);
        }
        if let Some(pending) = pending {
            self.fail_canceled_map(pending);
        }
    }

    fn destroy(&self) {
        let pending = core::mem::take(&mut *self.mapping.lock().unwrap()).pending_map;
        if let Some(pending) = &pending {
            self.discard_reply(pending);
        }
        let _ = self.inner.conn.write_command(op::BUFFER_DESTROY, |w| {
            w.write_handle(self.inner.handle);
        });
        if let Some(pending) = pending {
            self.fail_canceled_map(pending);
        }
    }

    fn size(&self) -> BufferAddress {
        self.size
    }

    fn usage(&self) -> BufferUsages {
        self.usage
    }
}

/// A view of a mapped range. Writes land in the buffer's mapped image when the view drops.
#[derive(Debug)]
pub struct WaffleBufferMappedRange {
    mapping: Arc<Mutex<BufferMappingState>>,
    /// Offset of `data` within the mapped image.
    start: usize,
    writable: bool,
    dirty: bool,
    data: Vec<u8>,
}

impl Drop for WaffleBufferMappedRange {
    fn drop(&mut self) {
        if !self.writable || !self.dirty || self.data.is_empty() {
            return;
        }
        let mut state = self.mapping.lock().unwrap();
        let end = self.start + self.data.len();
        if !state.mapped || end > state.data.len() {
            return;
        }
        state.data[self.start..end].copy_from_slice(&self.data);
        state.dirty.push(self.start..end);
    }
}

impl BufferMappedRangeInterface for WaffleBufferMappedRange {
    unsafe fn read_slice(&self) -> &[u8] {
        &self.data
    }

    unsafe fn write_slice(&mut self) -> WriteOnly<'_, [u8]> {
        self.dirty = true;
        WriteOnly::from_mut(&mut *self.data)
    }
}

#[derive(Debug)]
pub struct WaffleQueueWriteBuffer {
    pub(crate) data: Vec<u8>,
}

impl QueueWriteBufferInterface for WaffleQueueWriteBuffer {
    fn len(&self) -> usize {
        self.data.len()
    }

    unsafe fn write_slice(&mut self) -> WriteOnly<'_, [u8]> {
        WriteOnly::from_mut(&mut *self.data)
    }
}

#[derive(Debug)]
pub struct WaffleTexture {
    pub(crate) inner: OwnedGpuHandle,
    size: Extent3d,
    mip_level_count: u32,
    sample_count: u32,
    dimension: TextureDimension,
    format: TextureFormat,
    usage: TextureUsages,
}

impl WaffleTexture {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        conn: Arc<GpuConnection>,
        handle: WireHandle,
        size: Extent3d,
        mip_level_count: u32,
        sample_count: u32,
        dimension: TextureDimension,
        format: TextureFormat,
        usage: TextureUsages,
    ) -> Self {
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::TEXTURE, handle),
            size,
            mip_level_count,
            sample_count,
            dimension,
            format,
            usage,
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }
}

impl TextureInterface for WaffleTexture {
    fn create_view(&self, desc: &TextureViewDescriptor<'_>) -> DispatchTextureView {
        let view_handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self.inner.conn.write_command(op::TEXTURE_CREATE_VIEW, |w| {
            w.write_handle(view_handle);
            w.write_handle(self.inner.handle);
            w.write_u32(1); // descriptor present
            w.write_empty_label_header(desc.label);
            w.write_u32(
                desc.format
                    .map(convert::texture_format)
                    .unwrap_or(enums::TEXTURE_FORMAT_UNDEFINED),
            );
            w.write_u32(convert::texture_view_dimension(desc.dimension));
            w.write_u32(desc.base_mip_level);
            w.write_u32(desc.mip_level_count.unwrap_or(u32::MAX));
            w.write_u32(desc.base_array_layer);
            w.write_u32(desc.array_layer_count.unwrap_or(u32::MAX));
            w.write_u32(convert::texture_aspect(desc.aspect));
            w.write_u64(desc.usage.map(convert::texture_usage).unwrap_or(0));
        });
        DispatchTextureView::custom(WaffleTextureView::new(
            self.inner.conn.clone(),
            object_kind::TEXTURE_VIEW,
            view_handle,
        ))
    }

    fn destroy(&self) {
        let _ = self.inner.conn.write_command(op::TEXTURE_DESTROY, |w| {
            w.write_handle(self.inner.handle);
        });
    }

    fn size(&self) -> Extent3d {
        self.size
    }

    fn mip_level_count(&self) -> u32 {
        self.mip_level_count
    }

    fn sample_count(&self) -> u32 {
        self.sample_count
    }

    fn dimension(&self) -> TextureDimension {
        self.dimension
    }

    fn format(&self) -> TextureFormat {
        self.format
    }

    fn usage(&self) -> TextureUsages {
        self.usage
    }

    fn texture_binding_view_dimension(&self) -> Option<TextureViewDimension> {
        None
    }
}

#[derive(Debug)]
pub(crate) struct UnsupportedExternalTexture;
impl ExternalTextureInterface for UnsupportedExternalTexture {
    fn destroy(&self) {}
}

#[derive(Debug)]
pub(crate) struct UnsupportedBlas;
impl BlasInterface for UnsupportedBlas {
    fn prepare_compact_async(&self, callback: wgpu::custom::BlasCompactCallback) {
        callback(Err(BlasAsyncError));
    }
    fn ready_for_compaction(&self) -> bool {
        false
    }
}

#[derive(Debug)]
pub(crate) struct UnsupportedTlas;
impl TlasInterface for UnsupportedTlas {}

#[derive(Debug)]
pub(crate) struct UnsupportedRayTracingPipeline;
impl RayTracingPipelineInterface for UnsupportedRayTracingPipeline {
    fn get_bind_group_layout(&self, _index: u32) -> DispatchBindGroupLayout {
        unimplemented!("ray tracing pipelines are not supported on WebGPU")
    }
}

#[derive(Debug)]
pub(crate) struct UnsupportedPipelineCache;
impl PipelineCacheInterface for UnsupportedPipelineCache {
    fn get_data(&self) -> Option<Vec<u8>> {
        None
    }
}
