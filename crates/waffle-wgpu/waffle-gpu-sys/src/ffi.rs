//! Low-level `runtime_gpu` Wasm imports and transport abstraction.

use core::fmt;

/// WASI/Waffle negative errno values returned by `runtime_gpu` host imports.
pub mod errno {
    pub const EBADF: i32 = -8;
    pub const EINVAL: i32 = -28;
    pub const EMFILE: i32 = -33;
    pub const ENOBUFS: i32 = -42;
    pub const ENOMEM: i32 = -48;
    pub const EPIPE: i32 = -64;
}

/// Transport error returned by `runtime_gpu` host imports or a custom test transport.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransportError {
    pub code: i32,
}

impl TransportError {
    pub const fn new(code: i32) -> Self {
        Self { code }
    }

    pub const fn is_no_bufs(self) -> bool {
        self.code == errno::ENOBUFS
    }

    pub const fn is_closed(self) -> bool {
        self.code == errno::EPIPE || self.code == errno::EBADF
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "runtime_gpu transport error ({})", self.code)
    }
}

impl std::error::Error for TransportError {}

/// Abstract transport over Waffle's 5 `runtime_gpu` syscalls.
///
/// Production builds on `target_os = "waffle"` use [`WaffleRuntimeGpu`].
/// Host unit tests inject an in-memory mock transport to test the full protocol stack.
pub trait RuntimeGpuTransport: fmt::Debug + Send + Sync + 'static {
    fn open(&self, flags: u32) -> Result<u32, TransportError>;
    fn append(&self, conn_id: u32, bytes: &[u8]) -> Result<(), TransportError>;
    fn completions(
        &self,
        conn_id: u32,
        out: &mut [u8],
        timeout_ns: i64,
    ) -> Result<usize, TransportError>;
    fn payload(
        &self,
        conn_id: u32,
        handle_bytes: &[u8; 8],
        out: &mut [u8],
    ) -> Result<(), TransportError>;
    fn close(&self, conn_id: u32) -> Result<(), TransportError>;
}

#[cfg(target_os = "waffle")]
#[link(wasm_import_module = "runtime_gpu")]
unsafe extern "C" {
    fn open(flags: u32, out_id: *mut u32) -> i32;
    fn append(id: u32, ptr: *const u8, len: u32) -> i32;
    fn completions(id: u32, ptr: *mut u8, len: u32, timeout_ns: i64, written: *mut u32) -> i32;
    fn payload(id: u32, handle: *const u8, ptr: *mut u8, len: u32) -> i32;
    fn close(id: u32) -> i32;
}

/// Real `runtime_gpu` Wasm import transport.
#[derive(Debug, Default, Clone, Copy)]
pub struct WaffleRuntimeGpu;

#[cfg(target_os = "waffle")]
impl RuntimeGpuTransport for WaffleRuntimeGpu {
    fn open(&self, flags: u32) -> Result<u32, TransportError> {
        let mut id = 0u32;
        // SAFETY: `id` is a valid aligned `u32` output pointer for the duration of the host call.
        let rc = unsafe { open(flags, &mut id) };
        if rc != 0 {
            return Err(TransportError::new(rc));
        }
        Ok(id)
    }

    fn append(&self, conn_id: u32, bytes: &[u8]) -> Result<(), TransportError> {
        let len = u32::try_from(bytes.len()).map_err(|_| TransportError::new(errno::EINVAL))?;
        // SAFETY: `bytes` points to `len` readable bytes in linear memory.
        let rc = unsafe { append(conn_id, bytes.as_ptr(), len) };
        if rc != 0 {
            return Err(TransportError::new(rc));
        }
        Ok(())
    }

    fn completions(
        &self,
        conn_id: u32,
        out: &mut [u8],
        timeout_ns: i64,
    ) -> Result<usize, TransportError> {
        let len = u32::try_from(out.len()).map_err(|_| TransportError::new(errno::EINVAL))?;
        let mut written = 0u32;
        // SAFETY: `out` points to `len` writable bytes and `written` is a valid `u32` pointer.
        let rc = unsafe { completions(conn_id, out.as_mut_ptr(), len, timeout_ns, &mut written) };
        if rc != 0 {
            return Err(TransportError::new(rc));
        }
        Ok(written as usize)
    }

    fn payload(
        &self,
        conn_id: u32,
        handle_bytes: &[u8; 8],
        out: &mut [u8],
    ) -> Result<(), TransportError> {
        let len = u32::try_from(out.len()).map_err(|_| TransportError::new(errno::EINVAL))?;
        // SAFETY: `handle_bytes` is 8 readable bytes and `out` is `len` writable bytes.
        let rc = unsafe { payload(conn_id, handle_bytes.as_ptr(), out.as_mut_ptr(), len) };
        if rc != 0 {
            return Err(TransportError::new(rc));
        }
        Ok(())
    }

    fn close(&self, conn_id: u32) -> Result<(), TransportError> {
        // SAFETY: `close` takes a scalar connection id.
        let rc = unsafe { close(conn_id) };
        if rc != 0 {
            return Err(TransportError::new(rc));
        }
        Ok(())
    }
}

#[cfg(not(target_os = "waffle"))]
impl RuntimeGpuTransport for WaffleRuntimeGpu {
    fn open(&self, _flags: u32) -> Result<u32, TransportError> {
        Err(TransportError::new(errno::EPIPE))
    }

    fn append(&self, _conn_id: u32, _bytes: &[u8]) -> Result<(), TransportError> {
        Err(TransportError::new(errno::EPIPE))
    }

    fn completions(
        &self,
        _conn_id: u32,
        _out: &mut [u8],
        _timeout_ns: i64,
    ) -> Result<usize, TransportError> {
        Err(TransportError::new(errno::EPIPE))
    }

    fn payload(
        &self,
        _conn_id: u32,
        _handle_bytes: &[u8; 8],
        _out: &mut [u8],
    ) -> Result<(), TransportError> {
        Err(TransportError::new(errno::EPIPE))
    }

    fn close(&self, _conn_id: u32) -> Result<(), TransportError> {
        Err(TransportError::new(errno::EPIPE))
    }
}
