//! Deterministic little-endian 8-byte-aligned wire encoder and decoder for `runtime_gpu`.

use crate::generated::{
    COMMAND_HEADER_SIZE, COMPLETION_HEADER_SIZE, NO_PRESENT_TICKET, RECORD_ALIGN, ROOT_GENERATION,
    ROOT_ID, reply,
};
use core::fmt;

/// Guest-allocated generational object handle (`id: u32`, `generation: u32`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct WireHandle {
    pub id: u32,
    pub generation: u32,
}

impl WireHandle {
    pub const NULL: Self = Self {
        id: 0,
        generation: 0,
    };
    pub const ROOT_INSTANCE: Self = Self {
        id: ROOT_ID,
        generation: ROOT_GENERATION,
    };

    pub const fn new(id: u32, generation: u32) -> Self {
        Self { id, generation }
    }

    pub const fn is_null(self) -> bool {
        self.id == 0 && self.generation == 0
    }

    pub const fn to_le_bytes(self) -> [u8; 8] {
        let id = self.id.to_le_bytes();
        let generation = self.generation.to_le_bytes();
        [
            id[0],
            id[1],
            id[2],
            id[3],
            generation[0],
            generation[1],
            generation[2],
            generation[3],
        ]
    }
}

/// Sentinel for absent `nullable_string` fields on the wire.
pub const NULL_STRING_LEN: u32 = u32::MAX;

/// Wire codec error while reading completion records or payload blobs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireError {
    Truncated,
    InvalidLength(u32),
    NonZeroPadding,
    InvalidUtf8,
    InvalidBool(u32),
    InvalidHandle,
    TrailingBytes,
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "runtime_gpu wire error: {self:?}")
    }
}

impl std::error::Error for WireError {}

/// Appends 8-byte-aligned command records with strict zero padding.
#[derive(Debug, Default, Clone)]
pub struct WireWriter {
    buf: Vec<u8>,
}

impl WireWriter {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            buf: Vec::with_capacity(capacity),
        }
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.buf
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn clear(&mut self) {
        self.buf.clear();
    }

    pub fn take(&mut self) -> Vec<u8> {
        core::mem::take(&mut self.buf)
    }

    pub fn align(&mut self, alignment: usize) {
        let rem = self.buf.len() % alignment;
        if rem == 0 {
            return;
        }
        let pad = alignment - rem;
        self.buf.resize(self.buf.len() + pad, 0);
    }

    /// Starts a command record and returns its start offset for [`Self::end_record`].
    pub fn begin_record(&mut self, opcode: u16) -> usize {
        self.align(RECORD_ALIGN);
        let start = self.buf.len();
        self.buf.extend_from_slice(&opcode.to_le_bytes());
        self.buf.extend_from_slice(&0u16.to_le_bytes());
        self.buf.extend_from_slice(&0u32.to_le_bytes());
        start
    }

    /// Pads the active record to an 8-byte boundary and patches its byte length.
    pub fn end_record(&mut self, start: usize) {
        self.align(RECORD_ALIGN);
        let len = (self.buf.len() - start) as u32;
        debug_assert!(len as usize >= COMMAND_HEADER_SIZE);
        debug_assert_eq!(len as usize % RECORD_ALIGN, 0);
        self.buf[start + 4..start + 8].copy_from_slice(&len.to_le_bytes());
    }

    pub fn write_u8(&mut self, value: u8) {
        self.buf.push(value);
    }

    pub fn write_u16(&mut self, value: u16) {
        self.align(2);
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub fn write_u32(&mut self, value: u32) {
        self.align(4);
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub fn write_i32(&mut self, value: i32) {
        self.align(4);
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub fn write_u64(&mut self, value: u64) {
        self.align(8);
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub fn write_f32(&mut self, value: f32) {
        self.align(4);
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub fn write_f64(&mut self, value: f64) {
        self.align(8);
        self.buf.extend_from_slice(&value.to_le_bytes());
    }

    pub fn write_bool(&mut self, value: bool) {
        self.write_u32(u32::from(value));
    }

    pub fn write_optional_bool(&mut self, value: Option<bool>) {
        let raw = match value {
            Some(false) => 0,
            Some(true) => 1,
            None => 2,
        };
        self.write_u32(raw);
    }

    pub fn write_handle(&mut self, handle: WireHandle) {
        self.write_u32(handle.id);
        self.write_u32(handle.generation);
    }

    pub fn write_token(&mut self, token: u32) {
        debug_assert!(token != 0);
        self.align(8);
        self.buf.extend_from_slice(&token.to_le_bytes());
        self.buf.extend_from_slice(&0u32.to_le_bytes());
    }

    pub fn write_string(&mut self, text: &str) {
        let bytes = text.as_bytes();
        self.write_u32(bytes.len() as u32);
        self.buf.extend_from_slice(bytes);
        self.align(4);
    }

    pub fn write_nullable_string(&mut self, text: Option<&str>) {
        match text {
            Some(s) => self.write_string(s),
            None => self.write_u32(NULL_STRING_LEN),
        }
    }

    pub fn write_bytes(&mut self, data: &[u8]) {
        self.write_u32(data.len() as u32);
        self.buf.extend_from_slice(data);
    }

    pub fn write_empty_chain(&mut self) {
        self.write_u32(0);
    }

    pub fn write_empty_label_header(&mut self, label: Option<&str>) {
        self.write_empty_chain();
        self.write_string(label.unwrap_or(""));
    }
}

/// Strict little-endian reader verifying alignment zero-padding.
#[derive(Debug, Clone)]
pub struct WireReader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> WireReader<'a> {
    pub const fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    pub const fn offset(&self) -> usize {
        self.offset
    }

    pub const fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.offset)
    }

    pub fn align(&mut self, alignment: usize) -> Result<(), WireError> {
        let rem = self.offset % alignment;
        if rem == 0 {
            return Ok(());
        }
        let end = self.offset + (alignment - rem);
        if end > self.bytes.len() {
            return Err(WireError::Truncated);
        }
        for &b in &self.bytes[self.offset..end] {
            if b != 0 {
                return Err(WireError::NonZeroPadding);
            }
        }
        self.offset = end;
        Ok(())
    }

    pub fn take(&mut self, len: usize) -> Result<&'a [u8], WireError> {
        let end = self.offset.checked_add(len).ok_or(WireError::Truncated)?;
        if end > self.bytes.len() {
            return Err(WireError::Truncated);
        }
        let slice = &self.bytes[self.offset..end];
        self.offset = end;
        Ok(slice)
    }

    pub fn read_u16(&mut self) -> Result<u16, WireError> {
        self.align(2)?;
        let raw: [u8; 2] = self.take(2)?.try_into().unwrap();
        Ok(u16::from_le_bytes(raw))
    }

    pub fn read_u32(&mut self) -> Result<u32, WireError> {
        self.align(4)?;
        let raw: [u8; 4] = self.take(4)?.try_into().unwrap();
        Ok(u32::from_le_bytes(raw))
    }

    pub fn read_i32(&mut self) -> Result<i32, WireError> {
        self.align(4)?;
        let raw: [u8; 4] = self.take(4)?.try_into().unwrap();
        Ok(i32::from_le_bytes(raw))
    }

    pub fn read_u64(&mut self) -> Result<u64, WireError> {
        self.align(8)?;
        let raw: [u8; 8] = self.take(8)?.try_into().unwrap();
        Ok(u64::from_le_bytes(raw))
    }

    pub fn read_bool(&mut self) -> Result<bool, WireError> {
        match self.read_u32()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(WireError::InvalidBool(other)),
        }
    }

    pub fn read_handle(&mut self, optional: bool) -> Result<WireHandle, WireError> {
        let id = self.read_u32()?;
        let generation = self.read_u32()?;
        if id == 0 && generation == 0 {
            if optional {
                return Ok(WireHandle::NULL);
            }
            return Err(WireError::InvalidHandle);
        }
        if id == 0 || generation == 0 {
            return Err(WireError::InvalidHandle);
        }
        Ok(WireHandle::new(id, generation))
    }

    pub fn read_string(&mut self) -> Result<String, WireError> {
        let len = self.read_u32()? as usize;
        let bytes = self.take(len)?;
        self.align(4)?;
        let text = core::str::from_utf8(bytes).map_err(|_| WireError::InvalidUtf8)?;
        Ok(text.to_string())
    }

    pub fn read_nullable_string(&mut self) -> Result<Option<String>, WireError> {
        let len = self.read_u32()?;
        if len == NULL_STRING_LEN {
            return Ok(None);
        }
        let bytes = self.take(len as usize)?;
        self.align(4)?;
        let text = core::str::from_utf8(bytes).map_err(|_| WireError::InvalidUtf8)?;
        Ok(Some(text.to_string()))
    }

    pub fn finish(&mut self) -> Result<(), WireError> {
        self.align(RECORD_ALIGN)?;
        if self.offset != self.bytes.len() {
            return Err(WireError::TrailingBytes);
        }
        Ok(())
    }
}

/// Decoded 16-byte completion header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompletionHeader {
    pub kind: u16,
    pub flags: u16,
    pub length: u32,
    pub token: u32,
    pub status: i32,
}

/// Decoded completion record body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompletionBody {
    Adapter {
        status: u32,
        adapter: WireHandle,
        message: String,
    },
    Device {
        status: u32,
        device: WireHandle,
        message: String,
    },
    SurfaceTexture {
        texture: WireHandle,
        status: u32,
    },
    Present {
        status: u32,
        ticket: u32,
    },
    ErrorScope {
        status: u32,
        error_type: u32,
        message: String,
    },
    UncapturedError {
        device: WireHandle,
        error_type: u32,
        message: String,
    },
    DeviceLost {
        device: WireHandle,
        reason: u32,
        message: String,
    },
    CallException {
        opcode: u32,
        message: String,
    },
    FrameCredit {
        surface: WireHandle,
    },
    PresentFailed {
        surface: WireHandle,
        message: String,
    },
    SurfaceLost {
        surface: WireHandle,
    },
    Closed {
        reason: u32,
    },
    Mapped {
        payload: WireHandle,
        length: u32,
    },
    CompilationInfo {
        payload: WireHandle,
        length: u32,
    },
    WorkDone,
    MapResult {
        status: u32,
        message: String,
        payload: WireHandle,
        length: u32,
    },
    CompilationResult {
        status: u32,
        message: String,
        payload: WireHandle,
        length: u32,
    },
    QueueWorkResult {
        status: u32,
        message: String,
    },
    QueryResult {
        opcode: u32,
        payload: WireHandle,
        length: u32,
    },
    Unknown {
        kind: u16,
        raw: Vec<u8>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletionRecord {
    pub header: CompletionHeader,
    pub body: CompletionBody,
}

/// Encodes one completion record as the host writes it, with a body from `write_body` padded to
/// the record alignment. [`decode_completions`] reads it back.
#[doc(hidden)]
pub fn encode_completion(
    kind: u16,
    token: u32,
    status: i32,
    write_body: impl FnOnce(&mut WireWriter),
) -> Vec<u8> {
    let mut body = WireWriter::new();
    write_body(&mut body);
    body.align(RECORD_ALIGN);
    let length = COMPLETION_HEADER_SIZE + body.len();
    let mut out = Vec::with_capacity(length);
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(length as u32).to_le_bytes());
    out.extend_from_slice(&token.to_le_bytes());
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(body.as_bytes());
    out
}

/// Decodes a batch of concatenated completion records returned by `runtime_gpu.completions`.
pub fn decode_completions(mut slice: &[u8]) -> Result<Vec<CompletionRecord>, WireError> {
    let mut records = Vec::new();
    while !slice.is_empty() {
        if slice.len() < COMPLETION_HEADER_SIZE {
            return Err(WireError::Truncated);
        }
        let header = CompletionHeader {
            kind: u16::from_le_bytes(slice[0..2].try_into().unwrap()),
            flags: u16::from_le_bytes(slice[2..4].try_into().unwrap()),
            length: u32::from_le_bytes(slice[4..8].try_into().unwrap()),
            token: u32::from_le_bytes(slice[8..12].try_into().unwrap()),
            status: i32::from_le_bytes(slice[12..16].try_into().unwrap()),
        };
        let len = header.length as usize;
        if len < COMPLETION_HEADER_SIZE || !len.is_multiple_of(RECORD_ALIGN) || len > slice.len() {
            return Err(WireError::InvalidLength(header.length));
        }
        let payload = &slice[COMPLETION_HEADER_SIZE..len];
        let body = decode_completion_body(header.kind, payload)?;
        records.push(CompletionRecord { header, body });
        slice = &slice[len..];
    }
    Ok(records)
}

fn decode_completion_body(kind: u16, payload: &[u8]) -> Result<CompletionBody, WireError> {
    let mut r = WireReader::new(payload);
    let body = match kind {
        reply::ADAPTER => CompletionBody::Adapter {
            status: r.read_u32()?,
            adapter: r.read_handle(true)?,
            message: r.read_string()?,
        },
        reply::DEVICE => CompletionBody::Device {
            status: r.read_u32()?,
            device: r.read_handle(true)?,
            message: r.read_string()?,
        },
        reply::SURFACE_TEXTURE => CompletionBody::SurfaceTexture {
            texture: r.read_handle(true)?,
            status: r.read_u32()?,
        },
        reply::PRESENT => {
            let status = r.read_u32()?;
            let ticket = if r.remaining() >= 4 {
                r.read_u32()?
            } else {
                NO_PRESENT_TICKET
            };
            CompletionBody::Present { status, ticket }
        }
        reply::ERROR_SCOPE => CompletionBody::ErrorScope {
            status: r.read_u32()?,
            error_type: r.read_u32()?,
            message: r.read_string()?,
        },
        reply::UNCAPTURED_ERROR => CompletionBody::UncapturedError {
            device: r.read_handle(true)?,
            error_type: r.read_u32()?,
            message: r.read_string()?,
        },
        reply::DEVICE_LOST => CompletionBody::DeviceLost {
            device: r.read_handle(true)?,
            reason: r.read_u32()?,
            message: r.read_string()?,
        },
        reply::CALL_EXCEPTION => CompletionBody::CallException {
            opcode: r.read_u32()?,
            message: r.read_string()?,
        },
        reply::FRAME_CREDIT => CompletionBody::FrameCredit {
            surface: r.read_handle(true)?,
        },
        reply::PRESENT_FAILED => CompletionBody::PresentFailed {
            surface: r.read_handle(true)?,
            message: r.read_string()?,
        },
        reply::SURFACE_LOST => CompletionBody::SurfaceLost {
            surface: r.read_handle(true)?,
        },
        reply::CLOSED => CompletionBody::Closed {
            reason: r.read_u32()?,
        },
        reply::MAPPED => CompletionBody::Mapped {
            payload: r.read_handle(true)?,
            length: r.read_u32()?,
        },
        reply::COMPILATION_INFO => CompletionBody::CompilationInfo {
            payload: r.read_handle(true)?,
            length: r.read_u32()?,
        },
        reply::WORK_DONE => CompletionBody::WorkDone,
        reply::MAP_RESULT => CompletionBody::MapResult {
            status: r.read_u32()?,
            message: r.read_string()?,
            payload: r.read_handle(true)?,
            length: r.read_u32()?,
        },
        reply::COMPILATION_RESULT => CompletionBody::CompilationResult {
            status: r.read_u32()?,
            message: r.read_string()?,
            payload: r.read_handle(true)?,
            length: r.read_u32()?,
        },
        reply::QUEUE_WORK_RESULT => CompletionBody::QueueWorkResult {
            status: r.read_u32()?,
            message: r.read_string()?,
        },
        reply::QUERY_RESULT => CompletionBody::QueryResult {
            opcode: r.read_u32()?,
            payload: r.read_handle(true)?,
            length: r.read_u32()?,
        },
        other => {
            return Ok(CompletionBody::Unknown {
                kind: other,
                raw: payload.to_vec(),
            });
        }
    };
    r.finish()?;
    Ok(body)
}
