//! `WaffleAdapter`, `WaffleDevice`, and `WaffleQueue` implementations.

use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use waffle_gpu_sys::{
    CompletionBody, CompletionRecord, WireHandle, WireWriter, enums, object_kind, op,
};
use wgpu::custom::{
    AdapterInterface, BoxDeviceLostCallback, BoxSubmittedWorkDoneCallback, DeviceInterface,
    DispatchBindGroup, DispatchBindGroupLayout, DispatchBlas, DispatchBuffer,
    DispatchCommandBuffer, DispatchCommandEncoder, DispatchComputePipeline, DispatchDevice,
    DispatchExternalTexture, DispatchPipelineCache, DispatchPipelineLayout, DispatchQuerySet,
    DispatchQueue, DispatchQueueWriteBuffer, DispatchRayTracingPipeline,
    DispatchRenderBundleEncoder, DispatchRenderPipeline, DispatchSampler, DispatchShaderModule,
    DispatchSurface, DispatchSurfaceOutputDetail, DispatchTexture, DispatchTlas,
    PopErrorScopeFuture, QueueInterface, RequestDeviceFuture,
};
use wgpu::{
    AdapterInfo, AllocatorReport, Backend, BindGroupDescriptor, BindGroupLayoutDescriptor,
    BindingResource, BindingType, BlasGeometrySizeDescriptors, BufferAddress, BufferBindingType,
    BufferDescriptor, BufferSize, CommandEncoderDescriptor, ComputePipelineDescriptor,
    CreateBlasDescriptor, CreateTlasDescriptor, DeviceDescriptor, DeviceLostReason, DeviceType,
    DownlevelCapabilities, Error, ErrorFilter, ExternalTextureDescriptor, Features,
    InternalCounters, Limits, MeshPipelineDescriptor, PipelineCacheDescriptor,
    PipelineLayoutDescriptor, PollError, PollStatus, PresentationTimestamp, QuerySetDescriptor,
    QueryType, RayTracingPipelineDescriptor, RenderBundleEncoderDescriptor,
    RenderPipelineDescriptor, RequestDeviceError, SamplerBindingType, SamplerDescriptor,
    ShaderModuleDescriptor, ShaderModuleDescriptorPassthrough, ShaderRuntimeChecks, ShaderSource,
    StorageTextureAccess, TexelCopyTextureInfo, TextureDescriptor, TextureFormat,
    TextureFormatFeatureFlags, TextureFormatFeatures, TextureSampleType, TextureUsages,
    UncapturedErrorHandler,
};

use crate::connection::{ConnectionDriver, GpuConnection, OwnedGpuHandle};
use crate::convert;
use crate::encoder::{WaffleCommandEncoder, WaffleRenderBundleEncoder};
use crate::resources::{
    UnsupportedBlas, UnsupportedExternalTexture, UnsupportedPipelineCache,
    UnsupportedRayTracingPipeline, UnsupportedTlas, WaffleBindGroup, WaffleBindGroupLayout,
    WaffleBuffer, WaffleCommandBuffer, WaffleComputePipeline, WafflePipelineLayout, WaffleQuerySet,
    WaffleQueueWriteBuffer, WaffleRenderPipeline, WaffleSampler, WaffleShaderModule, WaffleTexture,
    WaffleTextureView,
};
use crate::surface::WaffleSurfaceOutputDetail;

fn default_adapter_info() -> AdapterInfo {
    AdapterInfo {
        name: "Waffle WebGPU".to_string(),
        vendor: 0,
        device: 0,
        device_type: DeviceType::Other,
        device_pci_bus_id: String::new(),
        driver: String::new(),
        driver_info: String::new(),
        backend: Backend::BrowserWebGpu,
        subgroup_min_size: 4,
        subgroup_max_size: 128,
        transient_saves_memory: Some(false),
        limit_bucket: None,
    }
}

fn query_bytes(conn: &GpuConnection, opcode: u16, receiver: WireHandle) -> Option<Vec<u8>> {
    let token = conn.alloc_token().ok()?;
    conn.write_command(opcode, |w| {
        w.write_token(token);
        w.write_handle(receiver);
    })
    .ok()?;
    let reply = conn.wait_for_token(token).ok()?;
    match reply.body {
        CompletionBody::QueryResult {
            payload, length, ..
        } => conn.read_payload(payload, length).ok(),
        _ => None,
    }
}

#[derive(Debug)]
pub struct WaffleAdapter {
    pub(crate) inner: OwnedGpuHandle,
    info: AdapterInfo,
    features: Features,
    limits: Limits,
    driver: ConnectionDriver,
}

impl WaffleAdapter {
    pub(crate) fn new(driver: ConnectionDriver, handle: WireHandle) -> Self {
        let conn = driver.conn();
        let info = query_bytes(conn, op::ADAPTER_GET_INFO, handle)
            .and_then(|b| convert::decode_adapter_info_payload(&b).ok())
            .unwrap_or_else(default_adapter_info);
        let features = query_bytes(conn, op::ADAPTER_GET_FEATURES, handle)
            .and_then(|b| convert::decode_features_payload(&b).ok())
            .unwrap_or_else(Features::empty);
        let limits = query_bytes(conn, op::ADAPTER_GET_LIMITS, handle)
            .and_then(|b| convert::decode_limits_payload(&b).ok())
            .unwrap_or_else(Limits::downlevel_webgl2_defaults);
        Self {
            inner: OwnedGpuHandle::new(conn.clone(), object_kind::ADAPTER, handle),
            info,
            features,
            limits,
            driver,
        }
    }
}

impl AdapterInterface for WaffleAdapter {
    fn request_device(&self, desc: &DeviceDescriptor<'_>) -> Pin<Box<dyn RequestDeviceFuture>> {
        let driver = self.driver.clone();
        let conn = self.inner.conn.clone();
        let adapter_handle = self.inner.handle;
        let label = desc.label.map(str::to_string);
        let adapter_info = self.info.clone();
        let req_limits = desc.required_limits.clone();

        let result = (|| -> Result<(DispatchDevice, DispatchQueue), RequestDeviceError> {
            let device_handle = conn
                .alloc_handle()
                .map_err(|e| RequestDeviceError::from_message(e.to_string()))?;
            let token = conn
                .alloc_token()
                .map_err(|e| RequestDeviceError::from_message(e.to_string()))?;
            conn.write_command(op::ADAPTER_REQUEST_DEVICE, |w| {
                w.write_handle(device_handle);
                w.write_token(token);
                w.write_handle(adapter_handle);
                w.write_u32(1); // descriptor present
                w.write_empty_label_header(label.as_deref());
                w.write_u32(0); // required features (core default)
                w.write_u32(1); // required limits present
                convert::write_limits(w, &req_limits);
                w.write_empty_label_header(None); // default queue descriptor
            })
            .map_err(|e| RequestDeviceError::from_message(e.to_string()))?;

            let reply = conn
                .wait_for_token(token)
                .map_err(|e| RequestDeviceError::from_message(e.to_string()))?;
            let (status, returned_dev, message) = match reply.body {
                CompletionBody::Device {
                    status,
                    device,
                    message,
                } => (status, device, message),
                _ => {
                    conn.release_handle(object_kind::DEVICE, device_handle);
                    return Err(RequestDeviceError::from_message(
                        "unexpected completion for adapter.request_device".to_string(),
                    ));
                }
            };
            if status != enums::REQUEST_DEVICE_STATUS_SUCCESS || returned_dev.is_null() {
                conn.release_handle(object_kind::DEVICE, device_handle);
                return Err(RequestDeviceError::from_message(if message.is_empty() {
                    format!("adapter.request_device failed (status {status})")
                } else {
                    message
                }));
            }

            let queue_handle = conn
                .alloc_handle()
                .map_err(|e| RequestDeviceError::from_message(e.to_string()))?;
            conn.write_command(op::DEVICE_GET_QUEUE, |w| {
                w.write_handle(queue_handle);
                w.write_handle(returned_dev);
            })
            .map_err(|e| RequestDeviceError::from_message(e.to_string()))?;

            let dev_features = query_bytes(&conn, op::DEVICE_GET_FEATURES, returned_dev)
                .and_then(|b| convert::decode_features_payload(&b).ok())
                .unwrap_or(self.features);
            let dev_limits = query_bytes(&conn, op::DEVICE_GET_LIMITS, returned_dev)
                .and_then(|b| convert::decode_limits_payload(&b).ok())
                .unwrap_or_else(|| req_limits.clone());

            let queue = Arc::new(WaffleQueue {
                inner: OwnedGpuHandle::new(conn.clone(), object_kind::QUEUE, queue_handle),
                submissions: Arc::default(),
                _driver: driver.clone(),
            });
            let device = WaffleDevice {
                inner: OwnedGpuHandle::new(conn, object_kind::DEVICE, returned_dev),
                queue: queue.clone(),
                adapter_info,
                features: dev_features,
                limits: dev_limits,
                error_scope_depth: AtomicU32::new(0),
                _driver: driver,
            };
            Ok((
                DispatchDevice::custom(device),
                DispatchQueue::custom(WaffleQueueRef { queue }),
            ))
        })();

        Box::pin(async move { result })
    }

    fn is_surface_supported(&self, _surface: &DispatchSurface) -> bool {
        true
    }

    fn features(&self) -> Features {
        self.features
    }

    fn limits(&self) -> Limits {
        self.limits.clone()
    }

    fn downlevel_capabilities(&self) -> DownlevelCapabilities {
        DownlevelCapabilities::default()
    }

    fn get_info(&self) -> AdapterInfo {
        self.info.clone()
    }

    fn get_texture_format_features(&self, format: TextureFormat) -> TextureFormatFeatures {
        let mut allowed_usages = TextureUsages::COPY_SRC
            | TextureUsages::COPY_DST
            | TextureUsages::TEXTURE_BINDING
            | TextureUsages::RENDER_ATTACHMENT;
        if format == TextureFormat::Rgba8Unorm || format == TextureFormat::Rgba32Float {
            allowed_usages |= TextureUsages::STORAGE_BINDING;
        }
        TextureFormatFeatures {
            allowed_usages,
            flags: TextureFormatFeatureFlags::FILTERABLE
                | TextureFormatFeatureFlags::MULTISAMPLE_X4
                | TextureFormatFeatureFlags::MULTISAMPLE_RESOLVE,
        }
    }

    fn get_presentation_timestamp(&self) -> PresentationTimestamp {
        PresentationTimestamp::INVALID_TIMESTAMP
    }

    fn cooperative_matrix_properties(&self) -> Vec<wgpu::wgt::CooperativeMatrixProperties> {
        Vec::new()
    }

    fn ray_tracing_invocation_reorder_mode(&self) -> wgpu::wgt::RayTracingInvocationReorderMode {
        wgpu::wgt::RayTracingInvocationReorderMode::None
    }
}

#[derive(Debug)]
pub struct WaffleDevice {
    pub(crate) inner: OwnedGpuHandle,
    queue: Arc<WaffleQueue>,
    adapter_info: AdapterInfo,
    features: Features,
    limits: Limits,
    error_scope_depth: AtomicU32,
    _driver: ConnectionDriver,
}

impl Drop for WaffleDevice {
    fn drop(&mut self) {
        self.inner.conn.clear_device_handlers(self.inner.handle);
    }
}

impl WaffleDevice {
    /// Pumps completions once, waiting up to `timeout`. A connection that can no longer deliver
    /// completions (closed, or its transport failed) cannot wait either.
    fn pump(&self, timeout: Duration) -> Result<(), PollError> {
        let timeout_ns = if timeout == Duration::MAX {
            -1
        } else {
            i64::try_from(timeout.as_nanos()).unwrap_or(i64::MAX)
        };
        self.inner
            .conn
            .poll(timeout_ns)
            .map(|_| ())
            .map_err(|_| PollError::CantWait)
    }

    pub(crate) fn handle(&self) -> WireHandle {
        self.inner.handle
    }

    fn emit_wgsl_shader_module(&self, label: Option<&str>, code: &str) -> DispatchShaderModule {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_SHADER_MODULE, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_u32(1);
                w.write_u32(enums::S_TYPE_SHADER_SOURCE_WGSL);
                w.write_string(code);
                w.write_string(label.unwrap_or(""));
            });
        DispatchShaderModule::custom(WaffleShaderModule::new(self.inner.conn.clone(), handle))
    }
}

fn pipeline_layout_handle(layout: Option<&wgpu::PipelineLayout>) -> WireHandle {
    layout
        .map(|l| {
            l.as_custom::<WafflePipelineLayout>()
                .expect("foreign pipeline layout")
                .handle()
        })
        .unwrap_or(WireHandle::NULL)
}

fn shader_module_handle(module: &wgpu::ShaderModule) -> WireHandle {
    module
        .as_custom::<WaffleShaderModule>()
        .expect("foreign shader module")
        .handle()
}

fn shader_source_to_wgsl(source: ShaderSource<'_>) -> String {
    match source {
        ShaderSource::Wgsl(code) => code.into_owned(),
        #[cfg(feature = "naga")]
        ShaderSource::Naga(module) => {
            let mut validator = naga::valid::Validator::new(
                naga::valid::ValidationFlags::all(),
                naga::valid::Capabilities::all(),
            );
            let info = validator
                .validate(&module)
                .expect("naga shader validation failed");
            naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty())
                .expect("naga WGSL emission failed")
        }
        _ => panic!(
            "unsupported ShaderSource variant on waffle-wgpu (enable `naga` feature for non-WGSL)"
        ),
    }
}

fn write_bind_group_layout_entry(w: &mut WireWriter, entry: &wgpu::BindGroupLayoutEntry) {
    w.write_empty_chain();
    w.write_u32(entry.binding);
    w.write_u64(convert::shader_stages(entry.visibility));
    w.write_u32(entry.count.map(core::num::NonZeroU32::get).unwrap_or(0));

    // buffer_binding_layout
    w.write_empty_chain();
    match entry.ty {
        BindingType::Buffer {
            ty,
            has_dynamic_offset,
            min_binding_size,
        } => {
            let btype = match ty {
                BufferBindingType::Uniform => enums::BUFFER_BINDING_TYPE_UNIFORM,
                BufferBindingType::Storage { read_only: false } => {
                    enums::BUFFER_BINDING_TYPE_STORAGE
                }
                BufferBindingType::Storage { read_only: true } => {
                    enums::BUFFER_BINDING_TYPE_READ_ONLY_STORAGE
                }
            };
            w.write_u32(btype);
            w.write_bool(has_dynamic_offset);
            w.write_u64(min_binding_size.map(u64::from).unwrap_or(0));
        }
        _ => {
            w.write_u32(enums::BUFFER_BINDING_TYPE_BINDING_NOT_USED);
            w.write_bool(false);
            w.write_u64(0);
        }
    }

    // sampler_binding_layout
    w.write_empty_chain();
    match entry.ty {
        BindingType::Sampler(st) => {
            let raw = match st {
                SamplerBindingType::Filtering => enums::SAMPLER_BINDING_TYPE_FILTERING,
                SamplerBindingType::NonFiltering => enums::SAMPLER_BINDING_TYPE_NON_FILTERING,
                SamplerBindingType::Comparison => enums::SAMPLER_BINDING_TYPE_COMPARISON,
            };
            w.write_u32(raw);
        }
        _ => w.write_u32(enums::SAMPLER_BINDING_TYPE_BINDING_NOT_USED),
    }

    // texture_binding_layout
    w.write_empty_chain();
    match entry.ty {
        BindingType::Texture {
            sample_type,
            view_dimension,
            multisampled,
        } => {
            let st = match sample_type {
                TextureSampleType::Float { filterable: true } => enums::TEXTURE_SAMPLE_TYPE_FLOAT,
                TextureSampleType::Float { filterable: false } => {
                    enums::TEXTURE_SAMPLE_TYPE_UNFILTERABLE_FLOAT
                }
                TextureSampleType::Depth => enums::TEXTURE_SAMPLE_TYPE_DEPTH,
                TextureSampleType::Sint => enums::TEXTURE_SAMPLE_TYPE_SINT,
                TextureSampleType::Uint => enums::TEXTURE_SAMPLE_TYPE_UINT,
            };
            w.write_u32(st);
            w.write_u32(convert::texture_view_dimension(Some(view_dimension)));
            w.write_bool(multisampled);
        }
        _ => {
            w.write_u32(enums::TEXTURE_SAMPLE_TYPE_BINDING_NOT_USED);
            w.write_u32(enums::TEXTURE_VIEW_DIMENSION_UNDEFINED);
            w.write_bool(false);
        }
    }

    // storage_texture_binding_layout
    w.write_empty_chain();
    match entry.ty {
        BindingType::StorageTexture {
            access,
            format,
            view_dimension,
        } => {
            let acc = match access {
                StorageTextureAccess::WriteOnly => enums::STORAGE_TEXTURE_ACCESS_WRITE_ONLY,
                StorageTextureAccess::ReadOnly => enums::STORAGE_TEXTURE_ACCESS_READ_ONLY,
                StorageTextureAccess::ReadWrite => enums::STORAGE_TEXTURE_ACCESS_READ_WRITE,
                _ => enums::STORAGE_TEXTURE_ACCESS_WRITE_ONLY,
            };
            w.write_u32(acc);
            w.write_u32(convert::texture_format(format));
            w.write_u32(convert::texture_view_dimension(Some(view_dimension)));
        }
        _ => {
            w.write_u32(enums::STORAGE_TEXTURE_ACCESS_BINDING_NOT_USED);
            w.write_u32(enums::TEXTURE_FORMAT_UNDEFINED);
            w.write_u32(enums::TEXTURE_VIEW_DIMENSION_UNDEFINED);
        }
    }
}

impl DeviceInterface for WaffleDevice {
    fn features(&self) -> Features {
        self.features
    }

    fn limits(&self) -> Limits {
        self.limits.clone()
    }

    fn is_surface_supported(&self, _surface: &DispatchSurface) -> bool {
        true
    }

    fn adapter_info(&self) -> AdapterInfo {
        self.adapter_info.clone()
    }

    fn queue(&self) -> DispatchQueue {
        DispatchQueue::custom(WaffleQueueRef {
            queue: self.queue.clone(),
        })
    }

    fn create_shader_module(
        &self,
        desc: ShaderModuleDescriptor<'_>,
        _shader_bound_checks: ShaderRuntimeChecks,
    ) -> DispatchShaderModule {
        let code = shader_source_to_wgsl(desc.source);
        self.emit_wgsl_shader_module(desc.label, &code)
    }

    unsafe fn create_shader_module_passthrough(
        &self,
        desc: &ShaderModuleDescriptorPassthrough<'_>,
    ) -> DispatchShaderModule {
        let code = desc
            .wgsl
            .as_deref()
            .expect("passthrough shader module requires WGSL source on WebGPU");
        self.emit_wgsl_shader_module(desc.label, code)
    }

    fn create_bind_group_layout(
        &self,
        desc: &BindGroupLayoutDescriptor<'_>,
    ) -> DispatchBindGroupLayout {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_BIND_GROUP_LAYOUT, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_u32(desc.entries.len() as u32);
                for entry in desc.entries {
                    write_bind_group_layout_entry(w, entry);
                }
            });
        DispatchBindGroupLayout::custom(WaffleBindGroupLayout::new(
            self.inner.conn.clone(),
            object_kind::BIND_GROUP_LAYOUT,
            handle,
        ))
    }

    fn create_bind_group(&self, desc: &BindGroupDescriptor<'_>) -> DispatchBindGroup {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let layout_handle = desc
            .layout
            .as_custom::<WaffleBindGroupLayout>()
            .expect("foreign bind group layout")
            .handle();
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_BIND_GROUP, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_handle(layout_handle);
                w.write_u32(desc.entries.len() as u32);
                for entry in desc.entries {
                    w.write_empty_chain();
                    w.write_u32(entry.binding);
                    match &entry.resource {
                        BindingResource::Buffer(binding) => {
                            let buf = binding
                                .buffer
                                .as_custom::<WaffleBuffer>()
                                .expect("foreign buffer")
                                .handle();
                            w.write_handle(buf);
                            w.write_u64(binding.offset);
                            w.write_u64(binding.size.map(u64::from).unwrap_or(u64::MAX));
                            w.write_handle(WireHandle::NULL);
                            w.write_handle(WireHandle::NULL);
                        }
                        BindingResource::Sampler(sampler) => {
                            let s = sampler
                                .as_custom::<WaffleSampler>()
                                .expect("foreign sampler")
                                .handle();
                            w.write_handle(WireHandle::NULL);
                            w.write_u64(0);
                            w.write_u64(u64::MAX);
                            w.write_handle(s);
                            w.write_handle(WireHandle::NULL);
                        }
                        BindingResource::TextureView(view) => {
                            let tv = view
                                .as_custom::<WaffleTextureView>()
                                .expect("foreign texture view")
                                .handle();
                            w.write_handle(WireHandle::NULL);
                            w.write_u64(0);
                            w.write_u64(u64::MAX);
                            w.write_handle(WireHandle::NULL);
                            w.write_handle(tv);
                        }
                        _ => panic!("unsupported BindingResource on WebGPU"),
                    }
                }
            });
        DispatchBindGroup::custom(WaffleBindGroup::new(
            self.inner.conn.clone(),
            object_kind::BIND_GROUP,
            handle,
        ))
    }

    fn create_pipeline_layout(
        &self,
        desc: &PipelineLayoutDescriptor<'_>,
    ) -> DispatchPipelineLayout {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_PIPELINE_LAYOUT, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_u32(desc.bind_group_layouts.len() as u32);
                for layout in desc.bind_group_layouts {
                    let h = layout
                        .map(|l| {
                            l.as_custom::<WaffleBindGroupLayout>()
                                .expect("foreign bind group layout")
                                .handle()
                        })
                        .unwrap_or(WireHandle::NULL);
                    w.write_handle(h);
                }
                w.write_u32(desc.immediate_size);
            });
        DispatchPipelineLayout::custom(WafflePipelineLayout::new(
            self.inner.conn.clone(),
            object_kind::PIPELINE_LAYOUT,
            handle,
        ))
    }

    fn create_render_pipeline(
        &self,
        desc: &RenderPipelineDescriptor<'_>,
    ) -> DispatchRenderPipeline {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let layout_handle = pipeline_layout_handle(desc.layout);
        let vert_module = shader_module_handle(desc.vertex.module);

        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_RENDER_PIPELINE, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_handle(layout_handle);

                // vertex_state
                w.write_empty_chain();
                w.write_handle(vert_module);
                w.write_nullable_string(desc.vertex.entry_point);
                convert::write_constants(w, &desc.vertex.compilation_options);
                w.write_u32(desc.vertex.buffers.len() as u32);
                for vbuf_opt in desc.vertex.buffers {
                    w.write_empty_chain();
                    match vbuf_opt {
                        Some(vbuf) => {
                            w.write_u32(convert::vertex_step_mode(vbuf.step_mode));
                            w.write_u64(vbuf.array_stride);
                            w.write_u32(vbuf.attributes.len() as u32);
                            for attr in vbuf.attributes {
                                w.write_empty_chain();
                                w.write_u32(convert::vertex_format(attr.format));
                                w.write_u64(attr.offset);
                                w.write_u32(attr.shader_location);
                            }
                        }
                        None => {
                            w.write_u32(enums::VERTEX_STEP_MODE_UNDEFINED);
                            w.write_u64(0);
                            w.write_u32(0);
                        }
                    }
                }

                // primitive_state
                convert::write_primitive_state(w, &desc.primitive);

                // depth_stencil?
                match &desc.depth_stencil {
                    Some(ds) => {
                        w.write_u32(1);
                        convert::write_depth_stencil_state(w, ds);
                    }
                    None => w.write_u32(0),
                }

                // multisample_state
                convert::write_multisample_state(w, &desc.multisample);

                // fragment?
                match &desc.fragment {
                    None => w.write_u32(0),
                    Some(frag) => {
                        let frag_module = frag
                            .module
                            .as_custom::<WaffleShaderModule>()
                            .expect("foreign fragment shader module")
                            .handle();
                        w.write_u32(1);
                        w.write_empty_chain();
                        w.write_handle(frag_module);
                        w.write_nullable_string(frag.entry_point);
                        convert::write_constants(w, &frag.compilation_options);
                        w.write_u32(frag.targets.len() as u32);
                        for target in frag.targets {
                            w.write_empty_chain();
                            match target {
                                Some(t) => {
                                    w.write_u32(convert::texture_format(t.format));
                                    match &t.blend {
                                        Some(blend) => {
                                            w.write_u32(1);
                                            convert::write_blend_state(w, blend);
                                        }
                                        None => w.write_u32(0),
                                    }
                                    w.write_u64(convert::color_write_mask(t.write_mask));
                                }
                                None => {
                                    w.write_u32(enums::TEXTURE_FORMAT_UNDEFINED);
                                    w.write_u32(0);
                                    w.write_u64(0);
                                }
                            }
                        }
                    }
                }
            });
        DispatchRenderPipeline::custom(WaffleRenderPipeline::new(self.inner.conn.clone(), handle))
    }

    fn create_mesh_pipeline(&self, _desc: &MeshPipelineDescriptor<'_>) -> DispatchRenderPipeline {
        unimplemented!("mesh pipelines are not supported on WebGPU")
    }

    fn create_compute_pipeline(
        &self,
        desc: &ComputePipelineDescriptor<'_>,
    ) -> DispatchComputePipeline {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let layout_handle = pipeline_layout_handle(desc.layout);
        let module = shader_module_handle(desc.module);
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_COMPUTE_PIPELINE, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_handle(layout_handle);
                w.write_empty_chain();
                w.write_handle(module);
                w.write_nullable_string(desc.entry_point);
                convert::write_constants(w, &desc.compilation_options);
            });
        DispatchComputePipeline::custom(WaffleComputePipeline::new(self.inner.conn.clone(), handle))
    }

    fn create_ray_tracing_pipeline(
        &self,
        _desc: &RayTracingPipelineDescriptor<'_>,
    ) -> DispatchRayTracingPipeline {
        DispatchRayTracingPipeline::custom(UnsupportedRayTracingPipeline)
    }

    unsafe fn create_pipeline_cache(
        &self,
        _desc: &PipelineCacheDescriptor<'_>,
    ) -> DispatchPipelineCache {
        DispatchPipelineCache::custom(UnsupportedPipelineCache)
    }

    fn create_buffer(&self, desc: &BufferDescriptor<'_>) -> DispatchBuffer {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_BUFFER, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_u64(convert::buffer_usage(desc.usage));
                w.write_u64(desc.size);
                w.write_bool(desc.mapped_at_creation);
            });
        DispatchBuffer::custom(WaffleBuffer::new(
            self.inner.conn.clone(),
            handle,
            desc.size,
            desc.usage,
            desc.mapped_at_creation,
        ))
    }

    fn create_texture(&self, desc: &TextureDescriptor<'_>) -> DispatchTexture {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_TEXTURE, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_u64(convert::texture_usage(desc.usage));
                w.write_u32(convert::texture_dimension(desc.dimension));
                convert::write_extent_3d(w, desc.size);
                w.write_u32(convert::texture_format(desc.format));
                w.write_u32(desc.mip_level_count);
                w.write_u32(desc.sample_count);
                w.write_u32(desc.view_formats.len() as u32);
                for &vf in desc.view_formats {
                    w.write_u32(convert::texture_format(vf));
                }
            });
        DispatchTexture::custom(WaffleTexture::new(
            self.inner.conn.clone(),
            handle,
            desc.size,
            desc.mip_level_count,
            desc.sample_count,
            desc.dimension,
            desc.format,
            desc.usage,
        ))
    }

    fn create_external_texture(
        &self,
        _desc: &ExternalTextureDescriptor<'_>,
        _planes: &[&wgpu::TextureView],
    ) -> DispatchExternalTexture {
        DispatchExternalTexture::custom(UnsupportedExternalTexture)
    }

    fn create_blas(
        &self,
        _desc: &CreateBlasDescriptor<'_>,
        _sizes: BlasGeometrySizeDescriptors,
    ) -> (Option<u64>, DispatchBlas) {
        (None, DispatchBlas::custom(UnsupportedBlas))
    }

    fn create_tlas(&self, _desc: &CreateTlasDescriptor<'_>) -> DispatchTlas {
        DispatchTlas::custom(UnsupportedTlas)
    }

    fn create_sampler(&self, desc: &SamplerDescriptor<'_>) -> DispatchSampler {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_SAMPLER, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_u32(1); // descriptor present
                w.write_empty_label_header(desc.label);
                w.write_u32(convert::address_mode(desc.address_mode_u));
                w.write_u32(convert::address_mode(desc.address_mode_v));
                w.write_u32(convert::address_mode(desc.address_mode_w));
                w.write_u32(convert::filter_mode(desc.mag_filter));
                w.write_u32(convert::filter_mode(desc.min_filter));
                w.write_u32(convert::mipmap_filter_mode(desc.mipmap_filter));
                w.write_f32(desc.lod_min_clamp);
                w.write_f32(desc.lod_max_clamp);
                w.write_u32(convert::compare_function(desc.compare));
                w.write_u16(desc.anisotropy_clamp);
            });
        DispatchSampler::custom(WaffleSampler::new(
            self.inner.conn.clone(),
            object_kind::SAMPLER,
            handle,
        ))
    }

    fn create_query_set(&self, desc: &QuerySetDescriptor<'_>) -> DispatchQuerySet {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let qt = match desc.ty {
            QueryType::Occlusion => enums::QUERY_TYPE_OCCLUSION,
            QueryType::Timestamp => enums::QUERY_TYPE_TIMESTAMP,
            _ => enums::QUERY_TYPE_OCCLUSION,
        };
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_QUERY_SET, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_u32(qt);
                w.write_u32(desc.count);
            });
        DispatchQuerySet::custom(WaffleQuerySet::new(
            self.inner.conn.clone(),
            handle,
            desc.ty,
            desc.count,
        ))
    }

    fn create_command_encoder(
        &self,
        desc: &CommandEncoderDescriptor<'_>,
    ) -> DispatchCommandEncoder {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_COMMAND_ENCODER, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                match desc.label {
                    Some(label) => {
                        w.write_u32(1);
                        w.write_empty_label_header(Some(label));
                    }
                    None => w.write_u32(0),
                }
            });
        DispatchCommandEncoder::custom(WaffleCommandEncoder::new(self.inner.conn.clone(), handle))
    }

    fn create_render_bundle_encoder(
        &self,
        desc: &RenderBundleEncoderDescriptor<'_>,
    ) -> DispatchRenderBundleEncoder {
        let handle = self
            .inner
            .conn
            .alloc_handle()
            .expect("GPU handle table exhausted");
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_CREATE_RENDER_BUNDLE_ENCODER, |w| {
                w.write_handle(handle);
                w.write_handle(self.inner.handle);
                w.write_empty_label_header(desc.label);
                w.write_u32(desc.color_formats.len() as u32);
                for cf in desc.color_formats {
                    w.write_u32(
                        cf.map(convert::texture_format)
                            .unwrap_or(enums::TEXTURE_FORMAT_UNDEFINED),
                    );
                }
                w.write_u32(
                    desc.depth_stencil
                        .map(|ds| convert::texture_format(ds.format))
                        .unwrap_or(enums::TEXTURE_FORMAT_UNDEFINED),
                );
                w.write_u32(desc.sample_count);
                w.write_bool(desc.depth_stencil.is_some_and(|ds| ds.depth_read_only));
                w.write_bool(desc.depth_stencil.is_some_and(|ds| ds.stencil_read_only));
            });
        DispatchRenderBundleEncoder::custom(WaffleRenderBundleEncoder::new(
            self.inner.conn.clone(),
            handle,
        ))
    }

    fn set_device_lost_callback(&self, device_lost_callback: BoxDeviceLostCallback) {
        self.inner.conn.set_device_lost_callback(
            self.inner.handle,
            Box::new(move |reason_raw, message| {
                let reason = match reason_raw {
                    enums::DEVICE_LOST_REASON_DESTROYED => DeviceLostReason::Destroyed,
                    _ => DeviceLostReason::Unknown,
                };
                device_lost_callback(reason, message);
            }),
        );
    }

    fn on_uncaptured_error(&self, handler: Arc<dyn UncapturedErrorHandler>) {
        self.inner.conn.set_uncaptured_error_handler(
            self.inner.handle,
            Arc::new(move |error_type, message| {
                let err = decode_gpu_error(error_type, message);
                handler(err);
            }),
        );
    }

    fn push_error_scope(&self, filter: ErrorFilter) -> u32 {
        let _ = self
            .inner
            .conn
            .write_command(op::DEVICE_PUSH_ERROR_SCOPE, |w| {
                w.write_handle(self.inner.handle);
                w.write_u32(convert::error_filter(filter));
            });
        self.error_scope_depth.fetch_add(1, Ordering::Relaxed)
    }

    fn pop_error_scope(&self, _index: u32) -> Pin<Box<dyn PopErrorScopeFuture>> {
        let conn = self.inner.conn.clone();
        let dev_handle = self.inner.handle;
        let err = (|| -> Option<Error> {
            let token = conn.alloc_token().ok()?;
            conn.write_command(op::DEVICE_POP_ERROR_SCOPE, |w| {
                w.write_token(token);
                w.write_handle(dev_handle);
            })
            .ok()?;
            let reply = conn.wait_for_token(token).ok()?;
            match reply.body {
                CompletionBody::ErrorScope {
                    error_type,
                    message,
                    ..
                } if error_type != enums::ERROR_TYPE_NO_ERROR => {
                    Some(decode_gpu_error(error_type, message))
                }
                _ => None,
            }
        })();
        Box::pin(async move { err })
    }

    unsafe fn start_graphics_debugger_capture(&self) {}
    unsafe fn stop_graphics_debugger_capture(&self) {}

    fn poll(&self, poll_type: wgpu::wgt::PollType<u64>) -> Result<PollStatus, PollError> {
        let wgpu::wgt::PollType::Wait {
            submission_index,
            timeout,
        } = poll_type
        else {
            self.pump(Duration::ZERO)?;
            let progress = self.queue.progress();
            let idle = progress.is_idle() && self.inner.conn.maps_in_flight() == 0;
            return Ok(if idle {
                PollStatus::QueueEmpty
            } else {
                PollStatus::Poll
            });
        };
        let submitted = self.queue.progress().submitted;
        let target = submission_index.unwrap_or(submitted);
        if target > submitted {
            return Err(PollError::WrongSubmissionIndex(target, submitted));
        }
        let deadline = timeout.map(|timeout| Instant::now() + timeout);
        // Deliver what has already arrived before deciding whether to wait.
        self.pump(Duration::ZERO)?;
        loop {
            let progress = self.queue.progress();
            if progress.failed_at(target) {
                return Err(PollError::CantWait);
            }
            let maps_in_flight = self.inner.conn.maps_in_flight();
            // A wait for the newest submission covers the maps too: no later work can hold them up.
            let target_done =
                progress.completed >= target && (target < submitted || maps_in_flight == 0);
            if target_done {
                let idle = progress.is_idle() && maps_in_flight == 0;
                return Ok(if idle {
                    PollStatus::QueueEmpty
                } else {
                    PollStatus::WaitSucceeded
                });
            }
            // Unrelated completions wake the pump early, so wait again for what remains.
            let remaining = deadline.map(|at| at.saturating_duration_since(Instant::now()));
            if remaining == Some(Duration::ZERO) {
                return Err(PollError::Timeout);
            }
            self.pump(remaining.unwrap_or(Duration::MAX))?;
        }
    }

    fn get_internal_counters(&self) -> InternalCounters {
        InternalCounters::default()
    }

    fn generate_allocator_report(&self) -> Option<AllocatorReport> {
        None
    }

    fn destroy(&self) {
        let _ = self.inner.conn.write_command(op::DEVICE_DESTROY, |w| {
            w.write_handle(self.inner.handle);
        });
        let _ = self.inner.conn.flush();
    }
}

fn decode_gpu_error(error_type: u32, message: String) -> Error {
    match error_type {
        enums::ERROR_TYPE_OUT_OF_MEMORY => Error::OutOfMemory {
            source: Box::new(std::io::Error::other(message)),
        },
        enums::ERROR_TYPE_INTERNAL => Error::Internal {
            source: Box::new(std::io::Error::other(message.clone())),
            description: message,
        },
        _ => Error::Validation {
            source: Box::new(std::io::Error::other(message.clone())),
            description: message,
        },
    }
}

/// Submission indices the queue handed out, the highest one the runtime finished, and the
/// earliest one that failed (if any).
#[derive(Debug, Default, Clone, Copy)]
struct Submissions {
    submitted: u64,
    completed: u64,
    failed_from: Option<u64>,
}

impl Submissions {
    fn is_idle(self) -> bool {
        self.completed >= self.submitted
    }

    fn record_failure(&mut self, index: u64) {
        self.failed_from = Some(match self.failed_from {
            Some(prev) => prev.min(index),
            None => index,
        });
    }

    fn failed_at(self, target: u64) -> bool {
        self.failed_from.is_some_and(|first| target >= first)
    }
}

fn is_work_done_success(record: &CompletionRecord) -> bool {
    if record.header.status != 0 {
        return false;
    }
    match record.body {
        CompletionBody::WorkDone => true,
        CompletionBody::QueueWorkResult { status, .. } => {
            status == enums::QUEUE_WORK_DONE_STATUS_SUCCESS
        }
        _ => false,
    }
}

#[derive(Debug)]
struct WaffleQueue {
    inner: OwnedGpuHandle,
    submissions: Arc<Mutex<Submissions>>,
    _driver: ConnectionDriver,
}

impl WaffleQueue {
    fn progress(&self) -> Submissions {
        *self.submissions.lock().unwrap()
    }

    fn fail_submission(&self, index: u64) {
        self.submissions.lock().unwrap().record_failure(index);
    }

    /// Asks the runtime to report when the submission finishes and records its index only if the
    /// tracking request was queued. The internal callback runs in Phase 1 before user callbacks.
    fn begin_submission(&self) -> Option<u64> {
        let conn = &self.inner.conn;
        let token = conn.alloc_token().ok()?;
        conn.write_command(op::QUEUE_ON_SUBMITTED_WORK_DONE, |w| {
            w.write_token(token);
            w.write_handle(self.inner.handle);
        })
        .ok()?;
        let index = {
            let mut submissions = self.submissions.lock().unwrap();
            submissions.submitted += 1;
            submissions.submitted
        };
        let submissions = self.submissions.clone();
        conn.register_internal_token_callback(
            token,
            Box::new(move |record| {
                let mut submissions = submissions.lock().unwrap();
                if record.as_ref().is_some_and(is_work_done_success) {
                    submissions.completed = submissions.completed.max(index);
                } else {
                    submissions.record_failure(index);
                }
            }),
        );
        Some(index)
    }
}

#[derive(Debug, Clone)]
pub struct WaffleQueueRef {
    queue: Arc<WaffleQueue>,
}

impl QueueInterface for WaffleQueueRef {
    fn write_buffer(&self, buffer: &DispatchBuffer, offset: BufferAddress, data: &[u8]) {
        let buf = buffer
            .as_custom::<WaffleBuffer>()
            .expect("foreign wgpu buffer")
            .handle();
        let _ = self
            .queue
            .inner
            .conn
            .write_command(op::QUEUE_WRITE_BUFFER, |w| {
                w.write_handle(self.queue.inner.handle);
                w.write_handle(buf);
                w.write_u64(offset);
                w.write_bytes(data);
            });
    }

    fn create_staging_buffer(&self, size: BufferSize) -> Option<DispatchQueueWriteBuffer> {
        Some(DispatchQueueWriteBuffer::custom(WaffleQueueWriteBuffer {
            data: vec![0u8; size.get() as usize],
        }))
    }

    fn validate_write_buffer(
        &self,
        _buffer: &DispatchBuffer,
        _offset: BufferAddress,
        _size: BufferSize,
    ) -> Option<()> {
        Some(())
    }

    fn write_staging_buffer(
        &self,
        buffer: &DispatchBuffer,
        offset: BufferAddress,
        staging_buffer: DispatchQueueWriteBuffer,
    ) {
        let staging = staging_buffer
            .as_custom::<WaffleQueueWriteBuffer>()
            .expect("foreign staging buffer");
        self.write_buffer(buffer, offset, &staging.data);
    }

    fn write_texture(
        &self,
        texture: TexelCopyTextureInfo<'_>,
        data: &[u8],
        data_layout: wgpu::TexelCopyBufferLayout,
        size: wgpu::Extent3d,
    ) {
        let tex_handle = texture
            .texture
            .as_custom::<WaffleTexture>()
            .expect("foreign wgpu texture")
            .handle();
        let _ = self
            .queue
            .inner
            .conn
            .write_command(op::QUEUE_WRITE_TEXTURE, |w| {
                w.write_handle(self.queue.inner.handle);
                convert::write_texel_copy_texture_info(
                    w,
                    tex_handle,
                    texture.mip_level,
                    texture.origin,
                    texture.aspect,
                );
                w.write_bytes(data);
                convert::write_texel_copy_buffer_layout(
                    w,
                    data_layout.offset,
                    data_layout.bytes_per_row,
                    data_layout.rows_per_image,
                );
                convert::write_extent_3d(w, size);
            });
    }

    fn submit(
        &self,
        command_buffers: &mut dyn Iterator<Item = DispatchCommandBuffer>,
    ) -> Option<u64> {
        // Keep DispatchCommandBuffer guards alive until after OP_QUEUE_SUBMIT is encoded
        // so OP_RELEASE never precedes OP_QUEUE_SUBMIT on the wire.
        let buffers: Vec<DispatchCommandBuffer> = command_buffers.collect();
        let handles: Vec<WireHandle> = buffers
            .iter()
            .map(|cb| {
                cb.as_custom::<WaffleCommandBuffer>()
                    .expect("foreign command buffer")
                    .handle()
            })
            .collect();
        let submit_res = self.queue.inner.conn.write_command(op::QUEUE_SUBMIT, |w| {
            w.write_handle(self.queue.inner.handle);
            w.write_u32(handles.len() as u32);
            for h in &handles {
                w.write_handle(*h);
            }
        });
        drop(buffers);
        if submit_res.is_err() {
            return None;
        }
        let Some(index) = self.queue.begin_submission() else {
            let _ = self.queue.inner.conn.flush();
            return None;
        };
        if self.queue.inner.conn.flush().is_err() {
            self.queue.fail_submission(index);
            return None;
        }
        Some(index)
    }

    fn get_timestamp_period(&self) -> f32 {
        1.0
    }

    fn on_submitted_work_done(&self, callback: BoxSubmittedWorkDoneCallback) {
        let conn = &self.queue.inner.conn;
        let Ok(token) = conn.alloc_token() else {
            conn.enqueue_user_callback(Box::new(move |_| callback()));
            return;
        };
        if conn
            .write_command(op::QUEUE_ON_SUBMITTED_WORK_DONE, |w| {
                w.write_token(token);
                w.write_handle(self.queue.inner.handle);
            })
            .is_err()
        {
            conn.enqueue_user_callback(Box::new(move |_| callback()));
            return;
        }
        conn.register_token_callback(token, conn.after_started_maps(callback));
        let _ = conn.flush();
    }

    fn compact_blas(&self, _blas: &DispatchBlas) -> (Option<u64>, DispatchBlas) {
        (None, DispatchBlas::custom(UnsupportedBlas))
    }

    fn present(&self, detail: &DispatchSurfaceOutputDetail) {
        if let Some(waffle_detail) = detail.as_custom::<WaffleSurfaceOutputDetail>() {
            waffle_detail.present();
        }
    }
}
