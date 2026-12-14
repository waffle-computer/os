use waffle_gpu_sys::{
    COMMAND_HEADER_SIZE, COMPLETION_HEADER_SIZE, CompletionBody, NO_PRESENT_TICKET,
    SURFACE_SOURCE_WAFFLE, WireError, WireHandle, WireWriter, decode_completions, enums, op, reply,
};

fn build_completion(kind: u16, token: u32, status: i32, body_fn: impl FnOnce(&mut WireWriter)) -> Vec<u8> {
    let mut body = WireWriter::new();
    body_fn(&mut body);
    body.align(8);
    let total_len = (COMPLETION_HEADER_SIZE + body.len()) as u32;
    let mut out = Vec::with_capacity(total_len as usize);
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&total_len.to_le_bytes());
    out.extend_from_slice(&token.to_le_bytes());
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(body.as_bytes());
    out
}

#[test]
fn surface_create_matches_exact_waffle_wire_layout() {
    let mut w = WireWriter::new();
    let start = w.begin_record(op::INSTANCE_CREATE_SURFACE);
    w.write_handle(WireHandle::new(4, 1));
    w.write_handle(WireHandle::ROOT_INSTANCE);
    w.write_u32(1);
    w.write_u32(SURFACE_SOURCE_WAFFLE);
    w.write_u32(42);
    w.write_string("");
    w.end_record(start);

    let bytes = w.as_bytes();
    assert_eq!(bytes.len(), 40);
    assert_eq!(u16::from_le_bytes([bytes[0], bytes[1]]), op::INSTANCE_CREATE_SURFACE);
    assert_eq!(u16::from_le_bytes([bytes[2], bytes[3]]), 0);
    assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 40);
    assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 4);
    assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 1);
    assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
    assert_eq!(u32::from_le_bytes(bytes[20..24].try_into().unwrap()), 1);
    assert_eq!(u32::from_le_bytes(bytes[24..28].try_into().unwrap()), 1);
    assert_eq!(
        u32::from_le_bytes(bytes[28..32].try_into().unwrap()),
        SURFACE_SOURCE_WAFFLE
    );
    assert_eq!(u32::from_le_bytes(bytes[32..36].try_into().unwrap()), 42);
    assert_eq!(u32::from_le_bytes(bytes[36..40].try_into().unwrap()), 0);
}

#[test]
fn decodes_all_critical_completion_records_and_tickets() {
    let mut batch = Vec::new();
    batch.extend_from_slice(&build_completion(reply::SURFACE_TEXTURE, 5, 0, |w| {
        w.write_handle(WireHandle::new(8, 2));
        w.write_u32(enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL);
    }));
    batch.extend_from_slice(&build_completion(reply::PRESENT, 6, 0, |w| {
        w.write_u32(enums::STATUS_SUCCESS);
        w.write_u32(17);
    }));
    batch.extend_from_slice(&build_completion(reply::FRAME_CREDIT, 0, 0, |w| {
        w.write_handle(WireHandle::new(4, 1));
    }));
    batch.extend_from_slice(&build_completion(reply::QUERY_RESULT, 7, 0, |w| {
        w.write_u32(op::ADAPTER_GET_INFO as u32);
        w.write_handle(WireHandle::new(1, 3));
        w.write_u32(64);
    }));
    batch.extend_from_slice(&build_completion(reply::WORK_DONE, 8, 0, |_| {}));
    batch.extend_from_slice(&build_completion(reply::PRESENT, 9, 0, |w| {
        w.write_u32(enums::STATUS_ERROR);
        w.write_u32(NO_PRESENT_TICKET);
    }));

    let decoded = decode_completions(&batch).expect("valid completion batch");
    assert_eq!(decoded.len(), 6);
    assert_eq!(
        decoded[0].body,
        CompletionBody::SurfaceTexture {
            texture: WireHandle::new(8, 2),
            status: enums::SURFACE_GET_CURRENT_TEXTURE_STATUS_SUCCESS_OPTIMAL,
        }
    );
    assert_eq!(
        decoded[1].body,
        CompletionBody::Present {
            status: enums::STATUS_SUCCESS,
            ticket: 17,
        }
    );
    assert_eq!(
        decoded[2].body,
        CompletionBody::FrameCredit {
            surface: WireHandle::new(4, 1),
        }
    );
    assert_eq!(
        decoded[3].body,
        CompletionBody::QueryResult {
            opcode: op::ADAPTER_GET_INFO as u32,
            payload: WireHandle::new(1, 3),
            length: 64,
        }
    );
    assert_eq!(decoded[4].body, CompletionBody::WorkDone);
    assert_eq!(
        decoded[5].body,
        CompletionBody::Present {
            status: enums::STATUS_ERROR,
            ticket: NO_PRESENT_TICKET,
        }
    );
}

#[test]
fn rejects_nonzero_padding_and_truncated_completions() {
    let mut bad_pad = build_completion(reply::FRAME_CREDIT, 0, 0, |w| {
        w.write_handle(WireHandle::new(4, 1));
    });
    assert_eq!(bad_pad.len(), 24);
    let mut with_extra_nonzero = build_completion(reply::CLOSED, 0, 0, |w| {
        w.write_u32(1);
    });
    assert_eq!(with_extra_nonzero.len(), 24);
    with_extra_nonzero[23] = 0xAA;
    assert_eq!(
        decode_completions(&with_extra_nonzero),
        Err(WireError::NonZeroPadding)
    );

    bad_pad.pop();
    assert!(matches!(
        decode_completions(&bad_pad),
        Err(WireError::InvalidLength(_))
    ));

    let short = vec![0u8; COMMAND_HEADER_SIZE];
    assert_eq!(decode_completions(&short), Err(WireError::Truncated));
}
