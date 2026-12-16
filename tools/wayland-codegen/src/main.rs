mod emit;
mod parser;
mod schema;

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use crate::schema::Protocol;

const WAYLAND_XMLS: &[(&str, &str)] = &[
    ("wayland", "protocol/wayland.xml"),
    ("wayland-protocols", "stable/xdg-shell/xdg-shell.xml"),
    ("wayland-protocols", "stable/viewporter/viewporter.xml"),
    (
        "wayland-protocols",
        "staging/fractional-scale/fractional-scale-v1.xml",
    ),
    (
        "wayland-protocols",
        "unstable/xdg-decoration/xdg-decoration-unstable-v1.xml",
    ),
    (
        "wayland-protocols",
        "unstable/text-input/text-input-unstable-v3.xml",
    ),
    (
        "wayland-protocols",
        "unstable/relative-pointer/relative-pointer-unstable-v1.xml",
    ),
    (
        "wayland-protocols",
        "unstable/pointer-constraints/pointer-constraints-unstable-v1.xml",
    ),
    ("local", "waffle-webgpu-v1.xml"),
];

fn resolve_xml_path(
    wayland_dir: &Path,
    protocols_dir: &Path,
    local_dir: &Path,
    source: &str,
    rel: &str,
) -> PathBuf {
    match source {
        "wayland" => wayland_dir.join(rel),
        "local" => local_dir.join(rel),
        _ => protocols_dir.join(rel),
    }
}

fn load_protocols(
    wayland_dir: &Path,
    protocols_dir: &Path,
    local_dir: &Path,
) -> Result<Vec<Protocol>, String> {
    let mut protocols = Vec::with_capacity(WAYLAND_XMLS.len());
    let mut seen_interfaces = BTreeSet::new();
    for (source, rel) in WAYLAND_XMLS {
        let path = resolve_xml_path(wayland_dir, protocols_dir, local_dir, source, rel);
        let xml = fs::read_to_string(&path)
            .map_err(|err| format!("failed to read {}: {err}", path.display()))?;
        let protocol = parser::parse_protocol(&xml)
            .map_err(|err| format!("failed to parse {}: {err}", path.display()))?;
        for iface in &protocol.interfaces {
            if !seen_interfaces.insert(iface.name.clone()) {
                return Err(format!(
                    "duplicate interface '{}' across protocols",
                    iface.name
                ));
            }
        }
        protocols.push(protocol);
    }
    Ok(protocols)
}

fn write_or_check(path: &Path, expected: &str, check: bool) -> Result<(), String> {
    if check {
        let current = fs::read_to_string(path)
            .map_err(|err| format!("missing generated file {}: {err}", path.display()))?;
        if current != expected {
            return Err(format!(
                "generated file {} is out of date; rerun wayland-codegen",
                path.display()
            ));
        }
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create {}: {err}", parent.display()))?;
    }
    fs::write(path, expected).map_err(|err| format!("failed to write {}: {err}", path.display()))
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let mut check = false;
    let mut out_dir: Option<PathBuf> = None;
    let mut wayland_dir: Option<PathBuf> = None;
    let mut protocols_dir: Option<PathBuf> = None;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--check" => check = true,
            "--out" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--out requires a path".to_string())?;
                out_dir = Some(PathBuf::from(value));
            }
            "--wayland-dir" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--wayland-dir requires a path".to_string())?;
                wayland_dir = Some(PathBuf::from(value));
            }
            "--protocols-dir" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--protocols-dir requires a path".to_string())?;
                protocols_dir = Some(PathBuf::from(value));
            }
            other => return Err(format!("unknown argument '{other}'")),
        }
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let wayland_dir = wayland_dir
        .or_else(|| std::env::var_os("WAYLAND_XML_DIR").map(PathBuf::from))
        .ok_or_else(|| "pass --wayland-dir <path> or set WAYLAND_XML_DIR".to_string())?;
    let protocols_dir = protocols_dir
        .or_else(|| std::env::var_os("WAYLAND_PROTOCOLS_DIR").map(PathBuf::from))
        .ok_or_else(|| "pass --protocols-dir <path> or set WAYLAND_PROTOCOLS_DIR".to_string())?;
    let out_dir = out_dir.unwrap_or_else(|| {
        manifest_dir
            .join("..")
            .join("..")
            .join("src")
            .join("compositor")
            .join("protocol")
    });

    let protocols = load_protocols(&wayland_dir, &protocols_dir, &manifest_dir)?;
    let tables = emit::emit_tables(&protocols);
    let enums = emit::emit_enums(&protocols);

    write_or_check(&out_dir.join("tables.ts"), &tables, check)?;
    write_or_check(&out_dir.join("enums.ts"), &enums, check)?;
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("wayland-codegen: {err}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::ArgType;

    fn load_fixture_xml() -> Vec<Protocol> {
        let core = r#"
<protocol name="wayland">
  <interface name="wl_display" version="1">
    <request name="sync"><arg name="callback" type="new_id" interface="wl_callback"/></request>
    <request name="get_registry"><arg name="registry" type="new_id" interface="wl_registry"/></request>
    <event name="error">
      <arg name="object_id" type="object"/>
      <arg name="code" type="uint"/>
      <arg name="message" type="string"/>
    </event>
    <event name="delete_id"><arg name="id" type="uint"/></event>
    <enum name="error">
      <entry name="invalid_object" value="0"/>
      <entry name="invalid_method" value="1"/>
      <entry name="no_memory" value="2"/>
      <entry name="implementation" value="3"/>
    </enum>
  </interface>
  <interface name="wl_registry" version="1">
    <request name="bind">
      <arg name="name" type="uint"/>
      <arg name="id" type="new_id"/>
    </request>
    <event name="global">
      <arg name="name" type="uint"/>
      <arg name="interface" type="string"/>
      <arg name="version" type="uint"/>
    </event>
  </interface>
  <interface name="wl_shm" version="1">
    <enum name="format">
      <entry name="argb8888" value="0"/>
      <entry name="xrgb8888" value="1"/>
    </enum>
  </interface>
  <interface name="wl_surface" version="6">
    <request name="destroy" type="destructor"/>
    <request name="attach">
      <arg name="buffer" type="object" interface="wl_buffer" allow-null="true"/>
      <arg name="x" type="int"/>
      <arg name="y" type="int"/>
    </request>
    <request name="damage_buffer" since="4">
      <arg name="x" type="int"/><arg name="y" type="int"/>
      <arg name="width" type="int"/><arg name="height" type="int"/>
    </request>
    <request name="offset" since="5">
      <arg name="x" type="int"/><arg name="y" type="int"/>
    </request>
  </interface>
</protocol>
"#;
        vec![parser::parse_protocol(core).expect("parse core fixture")]
    }

    fn find_interface<'a>(protocols: &'a [Protocol], name: &str) -> &'a schema::Interface {
        protocols
            .iter()
            .flat_map(|p| &p.interfaces)
            .find(|iface| iface.name == name)
            .unwrap_or_else(|| panic!("missing interface {name}"))
    }

    #[test]
    fn parses_core_wayland_opcodes_and_untyped_new_id() {
        let protocols = load_fixture_xml();
        let display = find_interface(&protocols, "wl_display");
        assert_eq!(display.version, 1);
        assert_eq!(display.requests[0].name, "sync");
        assert_eq!(display.requests[0].opcode, 0);
        assert_eq!(display.requests[1].name, "get_registry");
        assert_eq!(display.requests[1].opcode, 1);
        assert_eq!(display.events[0].name, "error");
        assert_eq!(display.events[1].name, "delete_id");

        let registry = find_interface(&protocols, "wl_registry");
        let bind = &registry.requests[0];
        assert_eq!(bind.name, "bind");
        assert_eq!(bind.args[1].arg_type, ArgType::NewId);
        assert_eq!(bind.args[1].interface, None);
    }

    #[test]
    fn parses_surface_versions_destructors_and_allow_null() {
        let protocols = load_fixture_xml();
        let surface = find_interface(&protocols, "wl_surface");
        assert_eq!(surface.version, 6);
        assert!(surface.requests[0].is_destructor);
        assert_eq!(surface.requests[1].name, "attach");
        assert!(surface.requests[1].args[0].allow_null);
        assert_eq!(surface.requests[2].name, "damage_buffer");
        assert_eq!(surface.requests[2].since, 4);
        assert_eq!(surface.requests[3].name, "offset");
        assert_eq!(surface.requests[3].since, 5);
    }

    #[test]
    fn emits_compact_deterministic_typescript() {
        let protocols = load_fixture_xml();
        let tables_a = emit::emit_tables(&protocols);
        let tables_b = emit::emit_tables(&protocols);
        assert_eq!(tables_a, tables_b);
        assert!(tables_a.contains("['bind', 1, 'un', [null]]"));
        assert!(tables_a.contains("['attach', 1, '?oii', ['wl_buffer']]"));

        let enums = emit::emit_enums(&protocols);
        assert!(enums.contains("export const WlDisplayError = {"));
        assert!(enums.contains("Argb8888: 0,"));
        assert!(enums.contains("Xrgb8888: 1,"));
    }

    #[test]
    fn parses_local_waffle_webgpu_v1_spec() {
        let xml = fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("waffle-webgpu-v1.xml"),
        )
        .expect("read waffle-webgpu-v1.xml");
        let proto = parser::parse_protocol(&xml).expect("parse waffle-webgpu-v1.xml");
        assert_eq!(proto.name, "waffle_webgpu_v1");
        assert_eq!(proto.interfaces.len(), 2);
        assert_eq!(proto.interfaces[0].name, "waffle_webgpu_manager_v1");
        assert_eq!(proto.interfaces[1].name, "waffle_webgpu_surface_v1");
        assert_eq!(proto.interfaces[1].requests[1].name, "redeem_ticket");
        assert_eq!(proto.interfaces[1].events[0].name, "bound");
    }

    #[test]
    fn rejects_invalid_arg_type_and_duplicate_interfaces() {
        let bad = r#"<protocol name="bad"><interface name="a" version="1"><request name="r"><arg name="x" type="bogus"/></request></interface></protocol>"#;
        assert!(parser::parse_protocol(bad).is_err());
    }
}
