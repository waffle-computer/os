//! GPU resource wrappers implementing `wgpu::custom::*Interface`.

use std::ops::Range;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use waffle_gpu_sys::{
    CompletionBody, WireHandle, WireReader, bitflags, enums, object_kind, op,
};
use wgpu::custom::{
    BindGroupInterface, BindGroupLayoutInterface, BlasInterface, BufferInterface,
    BufferMappedRangeInterface, CommandBufferInterface, ComputePipelineInterface,
    DispatchBindGroupLayout, DispatchBufferMappedRange, DispatchTextureView,
    ExternalTextureInterface, PipelineCacheInterface, PipelineLayoutInterface,
    QuerySetInterface, QueueWriteBufferInterface, RayTracingPipelineInterface,
    RenderBundleInterface, RenderPipelineInterface, SamplerInterface, ShaderModuleInterface,
    TextureInterface, TextureViewInterface, TlasInterface,
};
use wgpu::{
    BlasAsyncError, BufferAddress, BufferAsyncError, BufferUsages, CompilationInfo,
    CompilationMessage, CompilationMessageType, Extent3d, MapMode, MapRangeError, QueryType,
    SourceLocation, TextureDimension, TextureFormat, TextureUsages, TextureViewDescriptor,
    TextureViewDimension, WriteOnly,
};

use crate::connection::{GpuConnection, OwnedGpuHandle};
use crate::convert;

#[cfg(any(target_os = "waffle", feature = "wgpu-custom-errors"))]
pub(crate) fn make_map_range_error(msg: String) -> MapRangeError {
    MapRangeError::from_message(msg)
}

#[cfg(not(any(target_os = "waffle", feature = "wgpu-custom-errors")))]
pub(crate) fn make_map_range_error(msg: String) -> MapRangeError {
    panic!("MapRangeError on unmodified host wgpu: {msg}")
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
simple_resource!(WaffleCommandBuffer, CommandBufferInterface);
simple_resource!(WaffleRenderBundle, RenderBundleInterface);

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
    fn get_compilation_info(
        &self,
    ) -> Pin<Box<dyn wgpu::custom::ShaderCompilationInfoFuture>> {
        let conn = self.inner.conn.clone();
        let handle = self.inner.handle;
        let info = query_compilation_info(&conn, handle).unwrap_or(CompilationInfo {
            messages: Vec::new(),
        });
        Box::pin(async move { info })
    }
}

fn query_compilation_info(
    conn: &GpuConnection,
    module: WireHandle,
) -> Option<CompilationInfo> {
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

#[derive(Debug)]
struct BufferMappingState {
    mapped: bool,
    writable: bool,
    range_offset: u64,
    data: Vec<u8>,
    dirty_writes: Vec<(u64, Vec<u8>)>,
}

#[derive(Debug)]
pub struct WaffleBuffer {
    pub(crate) inner: OwnedGpuHandle,
    size: BufferAddress,
    usage: BufferUsages,
    mapping: Arc<Mutex<BufferMappingState>>,
}

impl WaffleBuffer {
    pub(crate) fn new(
        conn: Arc<GpuConnection>,
        handle: WireHandle,
        size: BufferAddress,
        usage: BufferUsages,
        mapped_at_creation: bool,
    ) -> Self {
        let data = if mapped_at_creation {
            vec![0u8; size as usize]
        } else {
            Vec::new()
        };
        Self {
            inner: OwnedGpuHandle::new(conn, object_kind::BUFFER, handle),
            size,
            usage,
            mapping: Arc::new(Mutex::new(BufferMappingState {
                mapped: mapped_at_creation,
                writable: mapped_at_creation,
                range_offset: 0,
                data,
                dirty_writes: Vec::new(),
            })),
        }
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }
}

impl BufferInterface for WaffleBuffer {
    fn map_async(
        &self,
        mode: MapMode,
        range: Range<BufferAddress>,
        callback: wgpu::custom::BufferMapCallback,
    ) {
        let Ok(token) = self.inner.conn.alloc_token() else {
            callback(Err(BufferAsyncError));
            return;
        };
        let mode_bits = match mode {
            MapMode::Read => bitflags::MAP_MODE_READ,
            MapMode::Write => bitflags::MAP_MODE_WRITE,
        };
        let size = range.end.saturating_sub(range.start);
        if self
            .inner
            .conn
            .write_command(op::BUFFER_MAP_ASYNC, |w| {
                w.write_token(token);
                w.write_handle(self.inner.handle);
                w.write_u64(mode_bits);
                w.write_u64(range.start);
                w.write_u64(size);
            })
            .is_err()
        {
            callback(Err(BufferAsyncError));
            return;
        }
        let conn = self.inner.conn.clone();
        let mapping = self.mapping.clone();
        let start = range.start;
        let writable = mode == MapMode::Write;
        self.inner.conn.register_token_callback(
            token,
            Box::new(move |record| {
                let (ok, payload, length) = match record.body {
                    CompletionBody::MapResult {
                        status,
                        payload,
                        length,
                        ..
                    } => (status == enums::MAP_ASYNC_STATUS_SUCCESS, payload, length),
                    CompletionBody::Mapped { payload, length } => (true, payload, length),
                    _ => (false, WireHandle::NULL, 0),
                };
                if !ok {
                    callback(Err(BufferAsyncError));
                    return;
                }
                let bytes = if writable {
                    vec![0u8; size as usize]
                } else {
                    match conn.read_payload(payload, length) {
                        Ok(b) => b,
                        Err(_) => {
                            callback(Err(BufferAsyncError));
                            return;
                        }
                    }
                };
                let mut state = mapping.lock().unwrap();
                state.mapped = true;
                state.writable = writable;
                state.range_offset = start;
                state.data = bytes;
                state.dirty_writes.clear();
                drop(state);
                callback(Ok(()));
            }),
        );
    }

    fn get_mapped_range(
        &self,
        sub_range: Range<BufferAddress>,
    ) -> Result<DispatchBufferMappedRange, MapRangeError> {
        let state = self.mapping.lock().unwrap();
        if !state.mapped {
            return Err(make_map_range_error("buffer is not mapped".to_string()));
        }
        let rel_start = sub_range
            .start
            .checked_sub(state.range_offset)
            .ok_or_else(|| make_map_range_error("sub_range starts before mapped range".into()))?
            as usize;
        let rel_end = sub_range
            .end
            .checked_sub(state.range_offset)
            .ok_or_else(|| make_map_range_error("sub_range ends before mapped range".into()))?
            as usize;
        if rel_end > state.data.len() || rel_start > rel_end {
            return Err(make_map_range_error(
                "sub_range exceeds mapped buffer bounds".into(),
            ));
        }
        let slice_data = state.data[rel_start..rel_end].to_vec();
        let writable = state.writable;
        drop(state);
        Ok(DispatchBufferMappedRange::custom(WaffleBufferMappedRange {
            mapping: self.mapping.clone(),
            offset: sub_range.start,
            writable,
            data: slice_data,
        }))
    }

    fn unmap(&self) {
        let writes = {
            let mut state = self.mapping.lock().unwrap();
            if !state.mapped {
                return;
            }
            state.mapped = false;
            state.data.clear();
            core::mem::take(&mut state.dirty_writes)
        };
        if !writes.is_empty() {
            let _ = self
                .inner
                .conn
                .write_command(op::BUFFER_UNMAP_WRITES, |w| {
                    w.write_handle(self.inner.handle);
                    w.write_u32(writes.len() as u32);
                    for (offset, bytes) in &writes {
                        w.write_u64(*offset);
                        w.write_bytes(bytes);
                    }
                });
        }
        let _ = self.inner.conn.write_command(op::BUFFER_UNMAP, |w| {
            w.write_handle(self.inner.handle);
        });
    }

    fn destroy(&self) {
        let _ = self.inner.conn.write_command(op::BUFFER_DESTROY, |w| {
            w.write_handle(self.inner.handle);
        });
    }

    fn size(&self) -> BufferAddress {
        self.size
    }

    fn usage(&self) -> BufferUsages {
        self.usage
    }
}

#[derive(Debug)]
pub struct WaffleBufferMappedRange {
    mapping: Arc<Mutex<BufferMappingState>>,
    offset: u64,
    writable: bool,
    data: Vec<u8>,
}

impl Drop for WaffleBufferMappedRange {
    fn drop(&mut self) {
        if self.writable && !self.data.is_empty() {
            let mut state = self.mapping.lock().unwrap();
            if state.mapped {
                state
                    .dirty_writes
                    .push((self.offset, core::mem::take(&mut self.data)));
            }
        }
    }
}

impl BufferMappedRangeInterface for WaffleBufferMappedRange {
    unsafe fn read_slice(&self) -> &[u8] {
        &self.data
    }

    unsafe fn write_slice(&mut self) -> WriteOnly<'_, [u8]> {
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
            w.write_u64(
                desc.usage
                    .map(convert::texture_usage)
                    .unwrap_or(0),
            );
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
