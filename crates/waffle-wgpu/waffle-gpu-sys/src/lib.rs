//! Consumer-agnostic low-level `runtime_gpu` FFI, constants, and wire codec for Waffle.

pub mod ffi;
pub mod generated;
pub mod wire;

pub use ffi::{RuntimeGpuTransport, TransportError, WaffleRuntimeGpu, errno};
pub use generated::*;
#[doc(hidden)]
pub use wire::encode_completion;
pub use wire::{
    CompletionBody, CompletionHeader, CompletionRecord, NULL_STRING_LEN, WireError, WireHandle,
    WireReader, WireWriter, decode_completions,
};
