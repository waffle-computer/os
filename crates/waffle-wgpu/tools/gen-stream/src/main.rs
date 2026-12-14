use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;
use std::process;

#[derive(Debug)]
struct Args {
    stream_json: PathBuf,
    webgpu_yml: PathBuf,
    out_rs: PathBuf,
    check: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut stream_json = None;
    let mut webgpu_yml = None;
    let mut out_rs = None;
    let mut check = false;
    let mut iter = env::args().skip(1);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--stream" => stream_json = iter.next().map(PathBuf::from),
            "--webgpu-yml" => webgpu_yml = iter.next().map(PathBuf::from),
            "--out" => out_rs = iter.next().map(PathBuf::from),
            "--check" => check = true,
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(Args {
        stream_json: stream_json.ok_or("missing --stream")?,
        webgpu_yml: webgpu_yml.ok_or("missing --webgpu-yml")?,
        out_rs: out_rs.ok_or("missing --out")?,
        check,
    })
}

fn shouty_ident(raw: &str) -> String {
    raw.chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() {
                ch.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect()
}

fn parse_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(stripped) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        return stripped.to_string();
    }
    if let Some(stripped) = trimmed
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
    {
        return stripped.to_string();
    }
    trimmed.to_string()
}

fn parse_inline_list(raw: &str) -> Vec<String> {
    let inner = raw.trim().trim_start_matches('[').trim_end_matches(']');
    inner
        .split(',')
        .map(parse_yaml_scalar)
        .filter(|s| !s.is_empty())
        .collect()
}

#[derive(Debug)]
struct YamlEntry {
    name: Option<String>,
    combination: Vec<String>,
}

#[derive(Debug)]
struct YamlEnumGroup {
    name: String,
    entries: Vec<YamlEntry>,
}

fn parse_yaml_section(yml: &str, section: &str) -> Vec<YamlEnumGroup> {
    let mut groups: Vec<YamlEnumGroup> = Vec::new();
    let mut in_section = false;
    let mut in_entries = false;
    let mut in_combo = false;
    for line in yml.lines() {
        if !line.starts_with(' ') && !line.starts_with('\t') && !line.trim().is_empty() {
            in_section = line.trim_end() == format!("{section}:");
            in_entries = false;
            in_combo = false;
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some(rest) = line.strip_prefix("  - name:") {
            groups.push(YamlEnumGroup {
                name: parse_yaml_scalar(rest),
                entries: Vec::new(),
            });
            in_entries = false;
            in_combo = false;
            continue;
        }
        if line.starts_with("    entries:") {
            in_entries = true;
            in_combo = false;
            continue;
        }
        if !in_entries {
            continue;
        }
        if line.starts_with("    ") && !line.starts_with("      ") && !line.trim().is_empty() {
            in_entries = false;
            in_combo = false;
            continue;
        }
        let Some(group) = groups.last_mut() else {
            continue;
        };
        if line.trim() == "- null" && line.starts_with("      -") {
            group.entries.push(YamlEntry {
                name: None,
                combination: Vec::new(),
            });
            in_combo = false;
            continue;
        }
        if let Some(rest) = line.strip_prefix("      - name:") {
            group.entries.push(YamlEntry {
                name: Some(parse_yaml_scalar(rest)),
                combination: Vec::new(),
            });
            in_combo = false;
            continue;
        }
        if let Some(rest) = line.strip_prefix("        value_combination:") {
            let trimmed = rest.trim();
            if trimmed.starts_with('[') {
                if let Some(entry) = group.entries.last_mut() {
                    entry.combination = parse_inline_list(trimmed);
                }
                in_combo = false;
            } else {
                in_combo = true;
            }
            continue;
        }
        if in_combo {
            if let Some(rest) = line.strip_prefix("          - ") {
                if let Some(entry) = group.entries.last_mut() {
                    entry.combination.push(parse_yaml_scalar(rest));
                }
                continue;
            }
            if !line.trim().is_empty() {
                in_combo = false;
            }
        }
    }
    groups
}

fn eval_entries(group: &YamlEnumGroup, bitflag: bool) -> Result<Vec<(String, u64)>, String> {
    let mut by_name: HashMap<String, u64> = HashMap::new();
    let mut result: Vec<(String, u64)> = Vec::new();
    for (index, entry) in group.entries.iter().enumerate() {
        let Some(name) = &entry.name else {
            continue;
        };
        let value = if entry.combination.is_empty() {
            if bitflag && index > 0 {
                1u64.checked_shl((index - 1) as u32)
                    .ok_or_else(|| format!("bitflag overflow in {}.{}", group.name, name))?
            } else {
                index as u64
            }
        } else {
            let mut acc = 0u64;
            for part in &entry.combination {
                let bits = by_name.get(part).ok_or_else(|| {
                    format!("unknown combo part {part} in {}.{}", group.name, name)
                })?;
                acc |= *bits;
            }
            acc
        };
        by_name.insert(name.clone(), value);
        result.push((name.clone(), value));
    }
    Ok(result)
}

fn req_u64(obj: &Value, key: &str) -> Result<u64, String> {
    obj.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("missing integer field `{key}`"))
}

fn req_str<'a>(obj: &'a Value, key: &str) -> Result<&'a str, String> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string field `{key}`"))
}

fn generate(stream: &Value, yml: &str) -> Result<String, String> {
    let mut out = String::with_capacity(64 * 1024);
    let rev = req_str(
        stream.get("upstream").ok_or("missing upstream")?,
        "revision",
    )?;
    writeln!(
        out,
        "// Generated from Waffle packages/waffle/browser/gpu/stream.json and webgpu.yml ({rev})."
    )
    .unwrap();
    writeln!(
        out,
        "// Do not edit by hand; regenerate via waffle-gpu-gen-stream."
    )
    .unwrap();
    writeln!(out, "#![allow(dead_code)]\n").unwrap();

    let root = stream.get("root").ok_or("missing root")?;
    writeln!(out, "pub const ROOT_ID: u32 = {};", req_u64(root, "id")?).unwrap();
    writeln!(
        out,
        "pub const ROOT_GENERATION: u32 = {};",
        req_u64(root, "generation")?
    )
    .unwrap();
    writeln!(out, "pub const RECORD_ALIGN: usize = 8;").unwrap();
    writeln!(out, "pub const COMMAND_HEADER_SIZE: usize = 8;").unwrap();
    writeln!(out, "pub const COMPLETION_HEADER_SIZE: usize = 16;").unwrap();
    writeln!(out, "pub const TOKEN_SIZE: usize = 8;").unwrap();
    writeln!(out, "pub const MAX_HANDLES: u32 = 4096;").unwrap();
    writeln!(out, "pub const MAX_PENDING: usize = 64;").unwrap();
    writeln!(out, "pub const NO_PRESENT_TICKET: u32 = 0;").unwrap();

    let chains = stream
        .get("chains")
        .and_then(Value::as_object)
        .ok_or("missing chains")?;
    if let Some(surface_chains) = chains.get("surface_descriptor").and_then(Value::as_array) {
        for entry in surface_chains {
            if req_str(entry, "struct")? == "surface_source_waffle" {
                writeln!(
                    out,
                    "pub const SURFACE_SOURCE_WAFFLE: u32 = {};",
                    req_u64(entry, "sType")?
                )
                .unwrap();
            }
        }
    }
    writeln!(out).unwrap();

    writeln!(out, "pub mod op {{").unwrap();
    let calls = stream
        .get("calls")
        .and_then(Value::as_array)
        .ok_or("missing calls")?;
    for call in calls {
        let name = shouty_ident(req_str(call, "name")?);
        let opcode = req_u64(call, "opcode")?;
        writeln!(out, "    pub const {name}: u16 = {opcode};").unwrap();
    }
    let records = stream
        .get("records")
        .and_then(Value::as_array)
        .ok_or("missing records")?;
    for rec in records {
        let name = shouty_ident(req_str(rec, "name")?);
        let opcode = req_u64(rec, "opcode")?;
        writeln!(out, "    pub const {name}: u16 = {opcode};").unwrap();
    }
    writeln!(out, "}}\n").unwrap();

    writeln!(out, "pub mod reply {{").unwrap();
    let completions = stream
        .get("completions")
        .and_then(Value::as_array)
        .ok_or("missing completions")?;
    for comp in completions {
        let name = shouty_ident(req_str(comp, "name")?);
        let kind = req_u64(comp, "kind")?;
        writeln!(out, "    pub const {name}: u16 = {kind};").unwrap();
    }
    writeln!(out, "}}\n").unwrap();

    writeln!(out, "pub mod object_kind {{").unwrap();
    let object_kinds = stream
        .get("objectKinds")
        .and_then(Value::as_object)
        .ok_or("missing objectKinds")?;
    let mut sorted_objects: Vec<(&String, u64)> = object_kinds
        .iter()
        .map(|(k, v)| Ok((k, v.as_u64().ok_or("bad object kind")?)))
        .collect::<Result<_, String>>()?;
    sorted_objects.sort_by_key(|(_, id)| *id);
    for (name, id) in sorted_objects {
        writeln!(out, "    pub const {}: u32 = {id};", shouty_ident(name)).unwrap();
    }
    writeln!(out, "}}\n").unwrap();

    writeln!(out, "pub mod payload_arena {{").unwrap();
    let arena = stream
        .get("payloadArena")
        .and_then(Value::as_object)
        .ok_or("missing payloadArena")?;
    let sorted_arena: BTreeMap<&String, u64> = arena
        .iter()
        .map(|(k, v)| Ok((k, v.as_u64().ok_or("bad arena field")?)))
        .collect::<Result<_, String>>()?;
    for (name, val) in sorted_arena {
        writeln!(out, "    pub const {}: usize = {val};", shouty_ident(name)).unwrap();
    }
    writeln!(out, "}}\n").unwrap();

    let enum_groups = parse_yaml_section(yml, "enums");
    writeln!(out, "pub mod enums {{").unwrap();
    for group in &enum_groups {
        let gname = shouty_ident(&group.name);
        for (ename, val) in eval_entries(group, false)? {
            let const_name = format!("{gname}_{}", shouty_ident(&ename));
            writeln!(out, "    pub const {const_name}: u32 = {val};").unwrap();
        }
    }
    writeln!(out, "}}\n").unwrap();

    let flag_groups = parse_yaml_section(yml, "bitflags");
    writeln!(out, "pub mod bitflags {{").unwrap();
    for group in &flag_groups {
        let gname = shouty_ident(&group.name);
        for (ename, val) in eval_entries(group, true)? {
            let const_name = format!("{gname}_{}", shouty_ident(&ename));
            writeln!(out, "    pub const {const_name}: u64 = {val};").unwrap();
        }
    }
    writeln!(out, "}}").unwrap();

    Ok(out)
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("error: {msg}");
            process::exit(2);
        }
    };
    let stream_text = fs::read_to_string(&args.stream_json).unwrap_or_else(|e| {
        eprintln!("failed to read {}: {e}", args.stream_json.display());
        process::exit(1);
    });
    let yml_text = fs::read_to_string(&args.webgpu_yml).unwrap_or_else(|e| {
        eprintln!("failed to read {}: {e}", args.webgpu_yml.display());
        process::exit(1);
    });
    let stream_val: Value = serde_json::from_str(&stream_text).unwrap_or_else(|e| {
        eprintln!("invalid stream.json: {e}");
        process::exit(1);
    });
    let rendered = generate(&stream_val, &yml_text).unwrap_or_else(|e| {
        eprintln!("generation failed: {e}");
        process::exit(1);
    });
    if args.check {
        let existing = fs::read_to_string(&args.out_rs).unwrap_or_default();
        if existing != rendered {
            eprintln!("generated file {} is out of date", args.out_rs.display());
            process::exit(1);
        }
        return;
    }
    if let Some(parent) = args.out_rs.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&args.out_rs, rendered).unwrap_or_else(|e| {
        eprintln!("failed to write {}: {e}", args.out_rs.display());
        process::exit(1);
    });
}
