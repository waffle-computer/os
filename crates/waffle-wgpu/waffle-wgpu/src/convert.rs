//! Wire conversions between `wgpu` types and `waffle-gpu-sys` `stream.json` constants.

use waffle_gpu_sys::{WireError, WireHandle, WireReader, WireWriter, bitflags, enums};
use wgpu::{
    AdapterInfo, AddressMode, Backend, BlendComponent, BlendFactor, BlendOperation, BlendState,
    BufferUsages, Color, ColorWrites, CompareFunction, CompositeAlphaMode, DepthStencilState,
    DeviceType, ErrorFilter, Extent3d, Face, Features, FilterMode, FrontFace, IndexFormat, Limits,
    LoadOp, MipmapFilterMode, MultisampleState, Origin3d, PipelineCompilationOptions,
    PowerPreference, PresentMode, PrimitiveState, PrimitiveTopology, ShaderStages,
    StencilFaceState, StencilOperation, StoreOp, TextureAspect, TextureDimension, TextureFormat,
    TextureUsages, TextureViewDimension, VertexFormat, VertexStepMode,
};

pub fn power_preference(pref: PowerPreference) -> u32 {
    match pref {
        PowerPreference::None => enums::POWER_PREFERENCE_UNDEFINED,
        PowerPreference::LowPower => enums::POWER_PREFERENCE_LOW_POWER,
        PowerPreference::HighPerformance => enums::POWER_PREFERENCE_HIGH_PERFORMANCE,
    }
}

pub fn error_filter(filter: ErrorFilter) -> u32 {
    match filter {
        ErrorFilter::Validation => enums::ERROR_FILTER_VALIDATION,
        ErrorFilter::OutOfMemory => enums::ERROR_FILTER_OUT_OF_MEMORY,
        ErrorFilter::Internal => enums::ERROR_FILTER_INTERNAL,
    }
}

pub fn present_mode(mode: PresentMode) -> u32 {
    match mode {
        PresentMode::Fifo | PresentMode::AutoVsync | PresentMode::AutoNoVsync => {
            enums::PRESENT_MODE_FIFO
        }
        PresentMode::FifoRelaxed => enums::PRESENT_MODE_FIFO_RELAXED,
        PresentMode::Immediate => enums::PRESENT_MODE_IMMEDIATE,
        PresentMode::Mailbox => enums::PRESENT_MODE_MAILBOX,
    }
}

pub fn alpha_mode(mode: CompositeAlphaMode) -> u32 {
    match mode {
        CompositeAlphaMode::Auto => enums::COMPOSITE_ALPHA_MODE_AUTO,
        CompositeAlphaMode::Opaque => enums::COMPOSITE_ALPHA_MODE_OPAQUE,
        CompositeAlphaMode::PreMultiplied => enums::COMPOSITE_ALPHA_MODE_PREMULTIPLIED,
        CompositeAlphaMode::PostMultiplied => enums::COMPOSITE_ALPHA_MODE_UNPREMULTIPLIED,
        CompositeAlphaMode::Inherit => enums::COMPOSITE_ALPHA_MODE_INHERIT,
    }
}

pub fn texture_usage(usage: TextureUsages) -> u64 {
    let mut bits = 0u64;
    if usage.contains(TextureUsages::COPY_SRC) {
        bits |= bitflags::TEXTURE_USAGE_COPY_SRC;
    }
    if usage.contains(TextureUsages::COPY_DST) {
        bits |= bitflags::TEXTURE_USAGE_COPY_DST;
    }
    if usage.contains(TextureUsages::TEXTURE_BINDING) {
        bits |= bitflags::TEXTURE_USAGE_TEXTURE_BINDING;
    }
    if usage.contains(TextureUsages::STORAGE_BINDING) {
        bits |= bitflags::TEXTURE_USAGE_STORAGE_BINDING;
    }
    if usage.contains(TextureUsages::RENDER_ATTACHMENT) {
        bits |= bitflags::TEXTURE_USAGE_RENDER_ATTACHMENT;
    }
    bits
}

pub fn buffer_usage(usage: BufferUsages) -> u64 {
    let mut bits = 0u64;
    if usage.contains(BufferUsages::MAP_READ) {
        bits |= bitflags::BUFFER_USAGE_MAP_READ;
    }
    if usage.contains(BufferUsages::MAP_WRITE) {
        bits |= bitflags::BUFFER_USAGE_MAP_WRITE;
    }
    if usage.contains(BufferUsages::COPY_SRC) {
        bits |= bitflags::BUFFER_USAGE_COPY_SRC;
    }
    if usage.contains(BufferUsages::COPY_DST) {
        bits |= bitflags::BUFFER_USAGE_COPY_DST;
    }
    if usage.contains(BufferUsages::INDEX) {
        bits |= bitflags::BUFFER_USAGE_INDEX;
    }
    if usage.contains(BufferUsages::VERTEX) {
        bits |= bitflags::BUFFER_USAGE_VERTEX;
    }
    if usage.contains(BufferUsages::UNIFORM) {
        bits |= bitflags::BUFFER_USAGE_UNIFORM;
    }
    if usage.contains(BufferUsages::STORAGE) {
        bits |= bitflags::BUFFER_USAGE_STORAGE;
    }
    if usage.contains(BufferUsages::INDIRECT) {
        bits |= bitflags::BUFFER_USAGE_INDIRECT;
    }
    if usage.contains(BufferUsages::QUERY_RESOLVE) {
        bits |= bitflags::BUFFER_USAGE_QUERY_RESOLVE;
    }
    bits
}

pub fn shader_stages(stages: ShaderStages) -> u64 {
    let mut bits = 0u64;
    if stages.contains(ShaderStages::VERTEX) {
        bits |= bitflags::SHADER_STAGE_VERTEX;
    }
    if stages.contains(ShaderStages::FRAGMENT) {
        bits |= bitflags::SHADER_STAGE_FRAGMENT;
    }
    if stages.contains(ShaderStages::COMPUTE) {
        bits |= bitflags::SHADER_STAGE_COMPUTE;
    }
    bits
}

pub fn color_write_mask(mask: ColorWrites) -> u64 {
    let mut bits = 0u64;
    if mask.contains(ColorWrites::RED) {
        bits |= bitflags::COLOR_WRITE_MASK_RED;
    }
    if mask.contains(ColorWrites::GREEN) {
        bits |= bitflags::COLOR_WRITE_MASK_GREEN;
    }
    if mask.contains(ColorWrites::BLUE) {
        bits |= bitflags::COLOR_WRITE_MASK_BLUE;
    }
    if mask.contains(ColorWrites::ALPHA) {
        bits |= bitflags::COLOR_WRITE_MASK_ALPHA;
    }
    bits
}

pub fn texture_format(format: TextureFormat) -> u32 {
    match format {
        TextureFormat::R8Unorm => enums::TEXTURE_FORMAT_R8_UNORM,
        TextureFormat::R8Snorm => enums::TEXTURE_FORMAT_R8_SNORM,
        TextureFormat::R8Uint => enums::TEXTURE_FORMAT_R8_UINT,
        TextureFormat::R8Sint => enums::TEXTURE_FORMAT_R8_SINT,
        TextureFormat::R16Uint => enums::TEXTURE_FORMAT_R16_UINT,
        TextureFormat::R16Sint => enums::TEXTURE_FORMAT_R16_SINT,
        TextureFormat::R16Float => enums::TEXTURE_FORMAT_R16_FLOAT,
        TextureFormat::Rg8Unorm => enums::TEXTURE_FORMAT_RG8_UNORM,
        TextureFormat::Rg8Snorm => enums::TEXTURE_FORMAT_RG8_SNORM,
        TextureFormat::Rg8Uint => enums::TEXTURE_FORMAT_RG8_UINT,
        TextureFormat::Rg8Sint => enums::TEXTURE_FORMAT_RG8_SINT,
        TextureFormat::R32Float => enums::TEXTURE_FORMAT_R32_FLOAT,
        TextureFormat::R32Uint => enums::TEXTURE_FORMAT_R32_UINT,
        TextureFormat::R32Sint => enums::TEXTURE_FORMAT_R32_SINT,
        TextureFormat::Rg16Uint => enums::TEXTURE_FORMAT_RG16_UINT,
        TextureFormat::Rg16Sint => enums::TEXTURE_FORMAT_RG16_SINT,
        TextureFormat::Rg16Float => enums::TEXTURE_FORMAT_RG16_FLOAT,
        TextureFormat::Rgba8Unorm => enums::TEXTURE_FORMAT_RGBA8_UNORM,
        TextureFormat::Rgba8UnormSrgb => enums::TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
        TextureFormat::Rgba8Snorm => enums::TEXTURE_FORMAT_RGBA8_SNORM,
        TextureFormat::Rgba8Uint => enums::TEXTURE_FORMAT_RGBA8_UINT,
        TextureFormat::Rgba8Sint => enums::TEXTURE_FORMAT_RGBA8_SINT,
        TextureFormat::Bgra8Unorm => enums::TEXTURE_FORMAT_BGRA8_UNORM,
        TextureFormat::Bgra8UnormSrgb => enums::TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
        TextureFormat::Rgb10a2Uint => enums::TEXTURE_FORMAT_RGB10_A2_UINT,
        TextureFormat::Rgb10a2Unorm => enums::TEXTURE_FORMAT_RGB10_A2_UNORM,
        TextureFormat::Rg11b10Ufloat => enums::TEXTURE_FORMAT_RG11_B10_UFLOAT,
        TextureFormat::Rgb9e5Ufloat => enums::TEXTURE_FORMAT_RGB9_E5_UFLOAT,
        TextureFormat::Rg32Float => enums::TEXTURE_FORMAT_RG32_FLOAT,
        TextureFormat::Rg32Uint => enums::TEXTURE_FORMAT_RG32_UINT,
        TextureFormat::Rg32Sint => enums::TEXTURE_FORMAT_RG32_SINT,
        TextureFormat::Rgba16Uint => enums::TEXTURE_FORMAT_RGBA16_UINT,
        TextureFormat::Rgba16Sint => enums::TEXTURE_FORMAT_RGBA16_SINT,
        TextureFormat::Rgba16Float => enums::TEXTURE_FORMAT_RGBA16_FLOAT,
        TextureFormat::Rgba32Float => enums::TEXTURE_FORMAT_RGBA32_FLOAT,
        TextureFormat::Rgba32Uint => enums::TEXTURE_FORMAT_RGBA32_UINT,
        TextureFormat::Rgba32Sint => enums::TEXTURE_FORMAT_RGBA32_SINT,
        TextureFormat::Stencil8 => enums::TEXTURE_FORMAT_STENCIL8,
        TextureFormat::Depth16Unorm => enums::TEXTURE_FORMAT_DEPTH16_UNORM,
        TextureFormat::Depth24Plus => enums::TEXTURE_FORMAT_DEPTH24_PLUS,
        TextureFormat::Depth24PlusStencil8 => enums::TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
        TextureFormat::Depth32Float => enums::TEXTURE_FORMAT_DEPTH32_FLOAT,
        TextureFormat::Depth32FloatStencil8 => enums::TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8,
        _ => enums::TEXTURE_FORMAT_UNDEFINED,
    }
}

pub fn texture_dimension(dim: TextureDimension) -> u32 {
    match dim {
        TextureDimension::D1 => enums::TEXTURE_DIMENSION_1D,
        TextureDimension::D2 => enums::TEXTURE_DIMENSION_2D,
        TextureDimension::D3 => enums::TEXTURE_DIMENSION_3D,
    }
}

pub fn texture_view_dimension(dim: Option<TextureViewDimension>) -> u32 {
    match dim {
        None => enums::TEXTURE_VIEW_DIMENSION_UNDEFINED,
        Some(TextureViewDimension::D1) => enums::TEXTURE_VIEW_DIMENSION_1D,
        Some(TextureViewDimension::D2) => enums::TEXTURE_VIEW_DIMENSION_2D,
        Some(TextureViewDimension::D2Array) => enums::TEXTURE_VIEW_DIMENSION_2D_ARRAY,
        Some(TextureViewDimension::Cube) => enums::TEXTURE_VIEW_DIMENSION_CUBE,
        Some(TextureViewDimension::CubeArray) => enums::TEXTURE_VIEW_DIMENSION_CUBE_ARRAY,
        Some(TextureViewDimension::D3) => enums::TEXTURE_VIEW_DIMENSION_3D,
    }
}

pub fn texture_aspect(aspect: TextureAspect) -> u32 {
    match aspect {
        TextureAspect::All => enums::TEXTURE_ASPECT_ALL,
        TextureAspect::StencilOnly => enums::TEXTURE_ASPECT_STENCIL_ONLY,
        TextureAspect::DepthOnly => enums::TEXTURE_ASPECT_DEPTH_ONLY,
        _ => enums::TEXTURE_ASPECT_ALL,
    }
}

pub fn primitive_topology(t: PrimitiveTopology) -> u32 {
    match t {
        PrimitiveTopology::PointList => enums::PRIMITIVE_TOPOLOGY_POINT_LIST,
        PrimitiveTopology::LineList => enums::PRIMITIVE_TOPOLOGY_LINE_LIST,
        PrimitiveTopology::LineStrip => enums::PRIMITIVE_TOPOLOGY_LINE_STRIP,
        PrimitiveTopology::TriangleList => enums::PRIMITIVE_TOPOLOGY_TRIANGLE_LIST,
        PrimitiveTopology::TriangleStrip => enums::PRIMITIVE_TOPOLOGY_TRIANGLE_STRIP,
    }
}

pub fn index_format(f: Option<IndexFormat>) -> u32 {
    match f {
        None => enums::INDEX_FORMAT_UNDEFINED,
        Some(IndexFormat::Uint16) => enums::INDEX_FORMAT_UINT16,
        Some(IndexFormat::Uint32) => enums::INDEX_FORMAT_UINT32,
    }
}

pub fn front_face(f: FrontFace) -> u32 {
    match f {
        FrontFace::Ccw => enums::FRONT_FACE_CCW,
        FrontFace::Cw => enums::FRONT_FACE_CW,
    }
}

pub fn cull_mode(c: Option<Face>) -> u32 {
    match c {
        None => enums::CULL_MODE_NONE,
        Some(Face::Front) => enums::CULL_MODE_FRONT,
        Some(Face::Back) => enums::CULL_MODE_BACK,
    }
}

pub fn compare_function(c: Option<CompareFunction>) -> u32 {
    match c {
        None => enums::COMPARE_FUNCTION_UNDEFINED,
        Some(CompareFunction::Never) => enums::COMPARE_FUNCTION_NEVER,
        Some(CompareFunction::Less) => enums::COMPARE_FUNCTION_LESS,
        Some(CompareFunction::Equal) => enums::COMPARE_FUNCTION_EQUAL,
        Some(CompareFunction::LessEqual) => enums::COMPARE_FUNCTION_LESS_EQUAL,
        Some(CompareFunction::Greater) => enums::COMPARE_FUNCTION_GREATER,
        Some(CompareFunction::NotEqual) => enums::COMPARE_FUNCTION_NOT_EQUAL,
        Some(CompareFunction::GreaterEqual) => enums::COMPARE_FUNCTION_GREATER_EQUAL,
        Some(CompareFunction::Always) => enums::COMPARE_FUNCTION_ALWAYS,
    }
}

pub fn stencil_operation(op: StencilOperation) -> u32 {
    match op {
        StencilOperation::Keep => enums::STENCIL_OPERATION_KEEP,
        StencilOperation::Zero => enums::STENCIL_OPERATION_ZERO,
        StencilOperation::Replace => enums::STENCIL_OPERATION_REPLACE,
        StencilOperation::Invert => enums::STENCIL_OPERATION_INVERT,
        StencilOperation::IncrementClamp => enums::STENCIL_OPERATION_INCREMENT_CLAMP,
        StencilOperation::DecrementClamp => enums::STENCIL_OPERATION_DECREMENT_CLAMP,
        StencilOperation::IncrementWrap => enums::STENCIL_OPERATION_INCREMENT_WRAP,
        StencilOperation::DecrementWrap => enums::STENCIL_OPERATION_DECREMENT_WRAP,
    }
}

pub fn blend_operation(op: BlendOperation) -> u32 {
    match op {
        BlendOperation::Add => enums::BLEND_OPERATION_ADD,
        BlendOperation::Subtract => enums::BLEND_OPERATION_SUBTRACT,
        BlendOperation::ReverseSubtract => enums::BLEND_OPERATION_REVERSE_SUBTRACT,
        BlendOperation::Min => enums::BLEND_OPERATION_MIN,
        BlendOperation::Max => enums::BLEND_OPERATION_MAX,
    }
}

pub fn blend_factor(f: BlendFactor) -> u32 {
    match f {
        BlendFactor::Zero => enums::BLEND_FACTOR_ZERO,
        BlendFactor::One => enums::BLEND_FACTOR_ONE,
        BlendFactor::Src => enums::BLEND_FACTOR_SRC,
        BlendFactor::OneMinusSrc => enums::BLEND_FACTOR_ONE_MINUS_SRC,
        BlendFactor::SrcAlpha => enums::BLEND_FACTOR_SRC_ALPHA,
        BlendFactor::OneMinusSrcAlpha => enums::BLEND_FACTOR_ONE_MINUS_SRC_ALPHA,
        BlendFactor::Dst => enums::BLEND_FACTOR_DST,
        BlendFactor::OneMinusDst => enums::BLEND_FACTOR_ONE_MINUS_DST,
        BlendFactor::DstAlpha => enums::BLEND_FACTOR_DST_ALPHA,
        BlendFactor::OneMinusDstAlpha => enums::BLEND_FACTOR_ONE_MINUS_DST_ALPHA,
        BlendFactor::SrcAlphaSaturated => enums::BLEND_FACTOR_SRC_ALPHA_SATURATED,
        BlendFactor::Constant => enums::BLEND_FACTOR_CONSTANT,
        BlendFactor::OneMinusConstant => enums::BLEND_FACTOR_ONE_MINUS_CONSTANT,
        BlendFactor::Src1 => enums::BLEND_FACTOR_SRC1,
        BlendFactor::OneMinusSrc1 => enums::BLEND_FACTOR_ONE_MINUS_SRC1,
        BlendFactor::Src1Alpha => enums::BLEND_FACTOR_SRC1_ALPHA,
        BlendFactor::OneMinusSrc1Alpha => enums::BLEND_FACTOR_ONE_MINUS_SRC1_ALPHA,
    }
}

pub fn vertex_step_mode(m: VertexStepMode) -> u32 {
    match m {
        VertexStepMode::Vertex => enums::VERTEX_STEP_MODE_VERTEX,
        VertexStepMode::Instance => enums::VERTEX_STEP_MODE_INSTANCE,
    }
}

pub fn vertex_format(f: VertexFormat) -> u32 {
    match f {
        VertexFormat::Uint8 => enums::VERTEX_FORMAT_UINT8,
        VertexFormat::Uint8x2 => enums::VERTEX_FORMAT_UINT8X2,
        VertexFormat::Uint8x4 => enums::VERTEX_FORMAT_UINT8X4,
        VertexFormat::Sint8 => enums::VERTEX_FORMAT_SINT8,
        VertexFormat::Sint8x2 => enums::VERTEX_FORMAT_SINT8X2,
        VertexFormat::Sint8x4 => enums::VERTEX_FORMAT_SINT8X4,
        VertexFormat::Unorm8 => enums::VERTEX_FORMAT_UNORM8,
        VertexFormat::Unorm8x2 => enums::VERTEX_FORMAT_UNORM8X2,
        VertexFormat::Unorm8x4 => enums::VERTEX_FORMAT_UNORM8X4,
        VertexFormat::Snorm8 => enums::VERTEX_FORMAT_SNORM8,
        VertexFormat::Snorm8x2 => enums::VERTEX_FORMAT_SNORM8X2,
        VertexFormat::Snorm8x4 => enums::VERTEX_FORMAT_SNORM8X4,
        VertexFormat::Uint16 => enums::VERTEX_FORMAT_UINT16,
        VertexFormat::Uint16x2 => enums::VERTEX_FORMAT_UINT16X2,
        VertexFormat::Uint16x4 => enums::VERTEX_FORMAT_UINT16X4,
        VertexFormat::Sint16 => enums::VERTEX_FORMAT_SINT16,
        VertexFormat::Sint16x2 => enums::VERTEX_FORMAT_SINT16X2,
        VertexFormat::Sint16x4 => enums::VERTEX_FORMAT_SINT16X4,
        VertexFormat::Unorm16 => enums::VERTEX_FORMAT_UNORM16,
        VertexFormat::Unorm16x2 => enums::VERTEX_FORMAT_UNORM16X2,
        VertexFormat::Unorm16x4 => enums::VERTEX_FORMAT_UNORM16X4,
        VertexFormat::Snorm16 => enums::VERTEX_FORMAT_SNORM16,
        VertexFormat::Snorm16x2 => enums::VERTEX_FORMAT_SNORM16X2,
        VertexFormat::Snorm16x4 => enums::VERTEX_FORMAT_SNORM16X4,
        VertexFormat::Float16 => enums::VERTEX_FORMAT_FLOAT16,
        VertexFormat::Float16x2 => enums::VERTEX_FORMAT_FLOAT16X2,
        VertexFormat::Float16x4 => enums::VERTEX_FORMAT_FLOAT16X4,
        VertexFormat::Float32 => enums::VERTEX_FORMAT_FLOAT32,
        VertexFormat::Float32x2 => enums::VERTEX_FORMAT_FLOAT32X2,
        VertexFormat::Float32x3 => enums::VERTEX_FORMAT_FLOAT32X3,
        VertexFormat::Float32x4 => enums::VERTEX_FORMAT_FLOAT32X4,
        VertexFormat::Uint32 => enums::VERTEX_FORMAT_UINT32,
        VertexFormat::Uint32x2 => enums::VERTEX_FORMAT_UINT32X2,
        VertexFormat::Uint32x3 => enums::VERTEX_FORMAT_UINT32X3,
        VertexFormat::Uint32x4 => enums::VERTEX_FORMAT_UINT32X4,
        VertexFormat::Sint32 => enums::VERTEX_FORMAT_SINT32,
        VertexFormat::Sint32x2 => enums::VERTEX_FORMAT_SINT32X2,
        VertexFormat::Sint32x3 => enums::VERTEX_FORMAT_SINT32X3,
        VertexFormat::Sint32x4 => enums::VERTEX_FORMAT_SINT32X4,
        VertexFormat::Unorm10_10_10_2 => enums::VERTEX_FORMAT_UNORM10__10__10__2,
        VertexFormat::Unorm8x4Bgra => enums::VERTEX_FORMAT_UNORM8X4_B_G_R_A,
        _ => enums::VERTEX_FORMAT_FLOAT32,
    }
}

pub fn address_mode(m: AddressMode) -> u32 {
    match m {
        AddressMode::ClampToEdge => enums::ADDRESS_MODE_CLAMP_TO_EDGE,
        AddressMode::Repeat => enums::ADDRESS_MODE_REPEAT,
        AddressMode::MirrorRepeat => enums::ADDRESS_MODE_MIRROR_REPEAT,
        _ => enums::ADDRESS_MODE_CLAMP_TO_EDGE,
    }
}

pub fn filter_mode(m: FilterMode) -> u32 {
    match m {
        FilterMode::Nearest => enums::FILTER_MODE_NEAREST,
        FilterMode::Linear => enums::FILTER_MODE_LINEAR,
    }
}

pub fn mipmap_filter_mode(m: MipmapFilterMode) -> u32 {
    match m {
        MipmapFilterMode::Nearest => enums::MIPMAP_FILTER_MODE_NEAREST,
        MipmapFilterMode::Linear => enums::MIPMAP_FILTER_MODE_LINEAR,
    }
}

pub fn load_op<T>(op: &LoadOp<T>) -> u32 {
    match op {
        LoadOp::Clear(_) => enums::LOAD_OP_CLEAR,
        LoadOp::Load => enums::LOAD_OP_LOAD,
        LoadOp::DontCare(_) => enums::LOAD_OP_LOAD,
    }
}

pub fn store_op(op: StoreOp) -> u32 {
    match op {
        StoreOp::Store => enums::STORE_OP_STORE,
        StoreOp::Discard => enums::STORE_OP_DISCARD,
    }
}

pub fn write_color(w: &mut WireWriter, c: Color) {
    w.write_f64(c.r);
    w.write_f64(c.g);
    w.write_f64(c.b);
    w.write_f64(c.a);
}

pub fn write_origin_3d(w: &mut WireWriter, o: Origin3d) {
    w.write_u32(o.x);
    w.write_u32(o.y);
    w.write_u32(o.z);
}

pub fn write_extent_3d(w: &mut WireWriter, e: Extent3d) {
    w.write_u32(e.width);
    w.write_u32(e.height);
    w.write_u32(e.depth_or_array_layers);
}

pub fn write_constants(w: &mut WireWriter, opts: &PipelineCompilationOptions<'_>) {
    w.write_u32(opts.constants.len() as u32);
    for &(key, value) in opts.constants {
        w.write_empty_chain();
        w.write_string(key);
        w.write_f64(value);
    }
}

pub fn write_primitive_state(w: &mut WireWriter, state: &PrimitiveState) {
    w.write_empty_chain();
    w.write_u32(primitive_topology(state.topology));
    w.write_u32(index_format(state.strip_index_format));
    w.write_u32(front_face(state.front_face));
    w.write_u32(cull_mode(state.cull_mode));
    w.write_bool(state.unclipped_depth);
}

fn write_stencil_face(w: &mut WireWriter, face: &StencilFaceState) {
    w.write_u32(compare_function(Some(face.compare)));
    w.write_u32(stencil_operation(face.fail_op));
    w.write_u32(stencil_operation(face.depth_fail_op));
    w.write_u32(stencil_operation(face.pass_op));
}

pub fn write_depth_stencil_state(w: &mut WireWriter, state: &DepthStencilState) {
    w.write_empty_chain();
    w.write_u32(texture_format(state.format));
    w.write_optional_bool(state.depth_write_enabled);
    w.write_u32(compare_function(state.depth_compare));
    write_stencil_face(w, &state.stencil.front);
    write_stencil_face(w, &state.stencil.back);
    w.write_u32(state.stencil.read_mask);
    w.write_u32(state.stencil.write_mask);
    w.write_i32(state.bias.constant);
    w.write_f32(state.bias.slope_scale);
    w.write_f32(state.bias.clamp);
}

pub fn write_multisample_state(w: &mut WireWriter, state: &MultisampleState) {
    w.write_empty_chain();
    w.write_u32(state.count);
    w.write_u32(state.mask as u32);
    w.write_bool(state.alpha_to_coverage_enabled);
}

fn write_blend_component(w: &mut WireWriter, c: &BlendComponent) {
    w.write_u32(blend_operation(c.operation));
    w.write_u32(blend_factor(c.src_factor));
    w.write_u32(blend_factor(c.dst_factor));
}

pub fn write_blend_state(w: &mut WireWriter, blend: &BlendState) {
    write_blend_component(w, &blend.color);
    write_blend_component(w, &blend.alpha);
}

pub fn write_limits(w: &mut WireWriter, limits: &Limits) {
    w.write_empty_chain();
    w.write_u32(limits.max_texture_dimension_1d);
    w.write_u32(limits.max_texture_dimension_2d);
    w.write_u32(limits.max_texture_dimension_3d);
    w.write_u32(limits.max_texture_array_layers);
    w.write_u32(limits.max_bind_groups);
    w.write_u32(limits.max_bind_groups_plus_vertex_buffers);
    w.write_u32(limits.max_bindings_per_bind_group);
    w.write_u32(limits.max_dynamic_uniform_buffers_per_pipeline_layout);
    w.write_u32(limits.max_dynamic_storage_buffers_per_pipeline_layout);
    w.write_u32(limits.max_sampled_textures_per_shader_stage);
    w.write_u32(limits.max_samplers_per_shader_stage);
    w.write_u32(limits.max_storage_buffers_per_shader_stage);
    w.write_u32(limits.max_storage_textures_per_shader_stage);
    w.write_u32(limits.max_uniform_buffers_per_shader_stage);
    w.write_u64(limits.max_uniform_buffer_binding_size);
    w.write_u64(limits.max_storage_buffer_binding_size);
    w.write_u32(limits.min_uniform_buffer_offset_alignment);
    w.write_u32(limits.min_storage_buffer_offset_alignment);
    w.write_u32(limits.max_vertex_buffers);
    w.write_u64(limits.max_buffer_size);
    w.write_u32(limits.max_vertex_attributes);
    w.write_u32(limits.max_vertex_buffer_array_stride);
    w.write_u32(limits.max_inter_stage_shader_variables);
    w.write_u32(limits.max_color_attachments);
    w.write_u32(limits.max_color_attachment_bytes_per_sample);
    w.write_u32(limits.max_compute_workgroup_storage_size);
    w.write_u32(limits.max_compute_invocations_per_workgroup);
    w.write_u32(limits.max_compute_workgroup_size_x);
    w.write_u32(limits.max_compute_workgroup_size_y);
    w.write_u32(limits.max_compute_workgroup_size_z);
    w.write_u32(limits.max_compute_workgroups_per_dimension);
    w.write_u32(limits.max_immediate_size);
}

pub fn decode_adapter_info_payload(bytes: &[u8]) -> Result<AdapterInfo, WireError> {
    let mut r = WireReader::new(bytes);
    let _returned = r.read_u32()?;
    let _chain = r.read_u32()?;
    let vendor_name = r.read_string()?;
    let architecture = r.read_string()?;
    let device_name = r.read_string()?;
    let description = r.read_string()?;
    let backend_raw = r.read_u32()?;
    let adapter_type_raw = r.read_u32()?;
    let vendor = r.read_u32()?;
    let device = r.read_u32()?;
    let subgroup_min_size = r.read_u32()?;
    let subgroup_max_size = r.read_u32()?;
    let device_type = match adapter_type_raw {
        enums::ADAPTER_TYPE_DISCRETE_GPU => DeviceType::DiscreteGpu,
        enums::ADAPTER_TYPE_INTEGRATED_GPU => DeviceType::IntegratedGpu,
        enums::ADAPTER_TYPE_CPU => DeviceType::Cpu,
        _ => DeviceType::Other,
    };
    let backend = match backend_raw {
        enums::BACKEND_TYPE_VULKAN => Backend::Vulkan,
        enums::BACKEND_TYPE_METAL => Backend::Metal,
        enums::BACKEND_TYPE_D3D12 => Backend::Dx12,
        enums::BACKEND_TYPE_OPENGL | enums::BACKEND_TYPE_OPENGLES => Backend::Gl,
        _ => Backend::BrowserWebGpu,
    };
    let name = if !device_name.is_empty() {
        device_name
    } else if !description.is_empty() {
        description.clone()
    } else {
        vendor_name
    };
    Ok(AdapterInfo {
        name,
        vendor,
        device,
        device_type,
        device_pci_bus_id: String::new(),
        driver: architecture,
        driver_info: description,
        backend,
        subgroup_min_size,
        subgroup_max_size,
        transient_saves_memory: Some(false),
        limit_bucket: None,
    })
}

pub fn decode_limits_payload(bytes: &[u8]) -> Result<Limits, WireError> {
    let mut r = WireReader::new(bytes);
    let _returned = r.read_u32()?;
    let _chain = r.read_u32()?;
    let mut limits = Limits::downlevel_webgl2_defaults();
    limits.max_texture_dimension_1d = r.read_u32()?;
    limits.max_texture_dimension_2d = r.read_u32()?;
    limits.max_texture_dimension_3d = r.read_u32()?;
    limits.max_texture_array_layers = r.read_u32()?;
    limits.max_bind_groups = r.read_u32()?;
    limits.max_bind_groups_plus_vertex_buffers = r.read_u32()?;
    limits.max_bindings_per_bind_group = r.read_u32()?;
    limits.max_dynamic_uniform_buffers_per_pipeline_layout = r.read_u32()?;
    limits.max_dynamic_storage_buffers_per_pipeline_layout = r.read_u32()?;
    limits.max_sampled_textures_per_shader_stage = r.read_u32()?;
    limits.max_samplers_per_shader_stage = r.read_u32()?;
    limits.max_storage_buffers_per_shader_stage = r.read_u32()?;
    limits.max_storage_textures_per_shader_stage = r.read_u32()?;
    limits.max_uniform_buffers_per_shader_stage = r.read_u32()?;
    limits.max_uniform_buffer_binding_size = r.read_u64()?;
    limits.max_storage_buffer_binding_size = r.read_u64()?;
    limits.min_uniform_buffer_offset_alignment = r.read_u32()?;
    limits.min_storage_buffer_offset_alignment = r.read_u32()?;
    limits.max_vertex_buffers = r.read_u32()?;
    limits.max_buffer_size = r.read_u64()?;
    limits.max_vertex_attributes = r.read_u32()?;
    limits.max_vertex_buffer_array_stride = r.read_u32()?;
    limits.max_inter_stage_shader_variables = r.read_u32()?;
    limits.max_color_attachments = r.read_u32()?;
    limits.max_color_attachment_bytes_per_sample = r.read_u32()?;
    limits.max_compute_workgroup_storage_size = r.read_u32()?;
    limits.max_compute_invocations_per_workgroup = r.read_u32()?;
    limits.max_compute_workgroup_size_x = r.read_u32()?;
    limits.max_compute_workgroup_size_y = r.read_u32()?;
    limits.max_compute_workgroup_size_z = r.read_u32()?;
    limits.max_compute_workgroups_per_dimension = r.read_u32()?;
    limits.max_immediate_size = r.read_u32()?;
    Ok(limits)
}

pub fn decode_features_payload(bytes: &[u8]) -> Result<Features, WireError> {
    let mut r = WireReader::new(bytes);
    let count = r.read_u32()? as usize;
    let mut features = Features::empty();
    for _ in 0..count {
        let raw = r.read_u32()?;
        let mapped = match raw {
            enums::FEATURE_NAME_DEPTH_CLIP_CONTROL => Features::DEPTH_CLIP_CONTROL,
            enums::FEATURE_NAME_DEPTH32_FLOAT_STENCIL8 => Features::DEPTH32FLOAT_STENCIL8,
            enums::FEATURE_NAME_TEXTURE_COMPRESSION_BC => Features::TEXTURE_COMPRESSION_BC,
            enums::FEATURE_NAME_TEXTURE_COMPRESSION_BC_SLICED_3D => {
                Features::TEXTURE_COMPRESSION_BC_SLICED_3D
            }
            enums::FEATURE_NAME_TEXTURE_COMPRESSION_ETC2 => Features::TEXTURE_COMPRESSION_ETC2,
            enums::FEATURE_NAME_TEXTURE_COMPRESSION_ASTC => Features::TEXTURE_COMPRESSION_ASTC,
            enums::FEATURE_NAME_TEXTURE_COMPRESSION_ASTC_SLICED_3D => {
                Features::TEXTURE_COMPRESSION_ASTC_SLICED_3D
            }
            enums::FEATURE_NAME_TIMESTAMP_QUERY => Features::TIMESTAMP_QUERY,
            enums::FEATURE_NAME_INDIRECT_FIRST_INSTANCE => Features::INDIRECT_FIRST_INSTANCE,
            enums::FEATURE_NAME_SHADER_F16 => Features::SHADER_F16,
            enums::FEATURE_NAME_RG11B10_UFLOAT_RENDERABLE => Features::RG11B10UFLOAT_RENDERABLE,
            enums::FEATURE_NAME_BGRA8_UNORM_STORAGE => Features::BGRA8UNORM_STORAGE,
            enums::FEATURE_NAME_FLOAT32_FILTERABLE => Features::FLOAT32_FILTERABLE,
            enums::FEATURE_NAME_FLOAT32_BLENDABLE => Features::FLOAT32_BLENDABLE,
            enums::FEATURE_NAME_CLIP_DISTANCES => Features::CLIP_DISTANCES,
            enums::FEATURE_NAME_DUAL_SOURCE_BLENDING => Features::DUAL_SOURCE_BLENDING,
            enums::FEATURE_NAME_SUBGROUPS => Features::SUBGROUP,
            _ => Features::empty(),
        };
        features |= mapped;
    }
    Ok(features)
}

pub fn write_texel_copy_texture_info(
    w: &mut WireWriter,
    texture_handle: WireHandle,
    mip_level: u32,
    origin: Origin3d,
    aspect: TextureAspect,
) {
    w.write_handle(texture_handle);
    w.write_u32(mip_level);
    write_origin_3d(w, origin);
    w.write_u32(texture_aspect(aspect));
}

pub fn write_texel_copy_buffer_layout(
    w: &mut WireWriter,
    offset: u64,
    bytes_per_row: Option<u32>,
    rows_per_image: Option<u32>,
) {
    w.write_u64(offset);
    w.write_u32(bytes_per_row.unwrap_or(u32::MAX));
    w.write_u32(rows_per_image.unwrap_or(u32::MAX));
}

pub fn write_pass_timestamp_writes(
    w: &mut WireWriter,
    query_set: WireHandle,
    beginning: Option<u32>,
    end: Option<u32>,
) {
    w.write_empty_chain();
    w.write_handle(query_set);
    w.write_u32(beginning.unwrap_or(u32::MAX));
    w.write_u32(end.unwrap_or(u32::MAX));
}
