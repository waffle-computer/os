use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

use crate::schema::{Arg, ArgType, EnumDef, EnumEntry, Interface, Message, Protocol};

#[derive(Debug)]
enum MessageKind {
    Request,
    Event,
}

struct ParseState {
    protocol: Option<Protocol>,
    interface: Option<Interface>,
    message: Option<(MessageKind, Message)>,
    enum_def: Option<EnumDef>,
}

impl ParseState {
    fn new() -> Self {
        Self {
            protocol: None,
            interface: None,
            message: None,
            enum_def: None,
        }
    }

    fn on_start(&mut self, tag: &BytesStart<'_>, empty: bool) -> Result<(), String> {
        let name_binding = tag.name();
        let name: &str = name_binding.as_ref();
        match name {
            "protocol" => self.start_protocol(tag),
            "interface" => self.start_interface(tag, empty),
            "request" => self.start_message(tag, MessageKind::Request, empty),
            "event" => self.start_message(tag, MessageKind::Event, empty),
            "arg" => self.push_arg(tag),
            "enum" => self.start_enum(tag, empty),
            "entry" => self.push_entry(tag),
            _ => Ok(()),
        }
    }

    fn on_end(&mut self, name: &str) -> Result<(), String> {
        match name {
            "request" | "event" => self.finish_message(),
            "enum" => self.finish_enum(),
            "interface" => self.finish_interface(),
            _ => Ok(()),
        }
    }

    fn start_protocol(&mut self, tag: &BytesStart<'_>) -> Result<(), String> {
        let name = required_attr(tag, "name")?;
        self.protocol = Some(Protocol {
            name,
            interfaces: Vec::new(),
        });
        Ok(())
    }

    fn start_interface(&mut self, tag: &BytesStart<'_>, empty: bool) -> Result<(), String> {
        let name = required_attr(tag, "name")?;
        let version = parse_u32(&required_attr(tag, "version")?, "interface version")?;
        self.interface = Some(Interface {
            name,
            version,
            requests: Vec::new(),
            events: Vec::new(),
            enums: Vec::new(),
        });
        if empty {
            return self.finish_interface();
        }
        Ok(())
    }

    fn finish_interface(&mut self) -> Result<(), String> {
        let iface = self
            .interface
            .take()
            .ok_or_else(|| "unexpected </interface>".to_string())?;
        let protocol = self
            .protocol
            .as_mut()
            .ok_or_else(|| "<interface> outside <protocol>".to_string())?;
        protocol.interfaces.push(iface);
        Ok(())
    }

    fn start_message(
        &mut self,
        tag: &BytesStart<'_>,
        kind: MessageKind,
        empty: bool,
    ) -> Result<(), String> {
        let iface = self
            .interface
            .as_ref()
            .ok_or_else(|| "message outside <interface>".to_string())?;
        let opcode = match kind {
            MessageKind::Request => iface.requests.len(),
            MessageKind::Event => iface.events.len(),
        };
        let opcode = u16::try_from(opcode).map_err(|_| "message opcode overflow".to_string())?;
        let name = required_attr(tag, "name")?;
        let since = optional_attr(tag, "since")?
            .map(|raw| parse_u32(&raw, "message since"))
            .transpose()?
            .unwrap_or(1);
        let is_destructor = optional_attr(tag, "type")?.as_deref() == Some("destructor");
        let msg = Message {
            name,
            opcode,
            since,
            is_destructor,
            args: Vec::new(),
        };
        self.message = Some((kind, msg));
        if empty {
            return self.finish_message();
        }
        Ok(())
    }

    fn finish_message(&mut self) -> Result<(), String> {
        let (kind, msg) = self
            .message
            .take()
            .ok_or_else(|| "unexpected </request> or </event>".to_string())?;
        let iface = self
            .interface
            .as_mut()
            .ok_or_else(|| "message outside <interface>".to_string())?;
        match kind {
            MessageKind::Request => iface.requests.push(msg),
            MessageKind::Event => iface.events.push(msg),
        }
        Ok(())
    }

    fn push_arg(&mut self, tag: &BytesStart<'_>) -> Result<(), String> {
        let (_, msg) = self
            .message
            .as_mut()
            .ok_or_else(|| "<arg> outside message".to_string())?;
        let name = required_attr(tag, "name")?;
        let arg_type = ArgType::parse(&required_attr(tag, "type")?)?;
        let interface = optional_attr(tag, "interface")?;
        let allow_null = optional_attr(tag, "allow-null")?.as_deref() == Some("true");
        msg.args.push(Arg {
            name,
            arg_type,
            interface,
            allow_null,
        });
        Ok(())
    }

    fn start_enum(&mut self, tag: &BytesStart<'_>, empty: bool) -> Result<(), String> {
        let name = required_attr(tag, "name")?;
        let bitfield = optional_attr(tag, "bitfield")?.as_deref() == Some("true");
        self.enum_def = Some(EnumDef {
            name,
            bitfield,
            entries: Vec::new(),
        });
        if empty {
            return self.finish_enum();
        }
        Ok(())
    }

    fn finish_enum(&mut self) -> Result<(), String> {
        let enum_def = self
            .enum_def
            .take()
            .ok_or_else(|| "unexpected </enum>".to_string())?;
        let iface = self
            .interface
            .as_mut()
            .ok_or_else(|| "<enum> outside <interface>".to_string())?;
        iface.enums.push(enum_def);
        Ok(())
    }

    fn push_entry(&mut self, tag: &BytesStart<'_>) -> Result<(), String> {
        let enum_def = self
            .enum_def
            .as_mut()
            .ok_or_else(|| "<entry> outside <enum>".to_string())?;
        let name = required_attr(tag, "name")?;
        let value = parse_enum_value(&required_attr(tag, "value")?)?;
        let since = optional_attr(tag, "since")?
            .map(|raw| parse_u32(&raw, "entry since"))
            .transpose()?
            .unwrap_or(1);
        enum_def.entries.push(EnumEntry { name, value, since });
        Ok(())
    }
}

pub fn parse_protocol(xml: &str) -> Result<Protocol, String> {
    let mut reader = Reader::from_str(xml);
    let mut state = ParseState::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(tag)) => state.on_start(&tag, false)?,
            Ok(Event::Empty(tag)) => state.on_start(&tag, true)?,
            Ok(Event::End(tag)) => state.on_end(tag.name().as_ref())?,
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(format!("XML parse error: {err}")),
        }
    }
    state
        .protocol
        .ok_or_else(|| "missing <protocol> root element".to_string())
}

fn optional_attr(tag: &BytesStart<'_>, wanted: &str) -> Result<Option<String>, String> {
    for attr in tag.attributes() {
        let attr = attr.map_err(|err| format!("invalid XML attribute: {err}"))?;
        if attr.key.as_ref() != wanted {
            continue;
        }
        let value = attr
            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
            .map_err(|err| format!("failed to decode attribute '{wanted}': {err}"))?;
        return Ok(Some(value.into_owned()));
    }
    Ok(None)
}

fn required_attr(tag: &BytesStart<'_>, wanted: &str) -> Result<String, String> {
    optional_attr(tag, wanted)?
        .ok_or_else(|| format!("missing required attribute '{wanted}'"))
}

fn parse_u32(raw: &str, label: &str) -> Result<u32, String> {
    raw.parse::<u32>()
        .map_err(|err| format!("invalid {label} '{raw}': {err}"))
}

fn parse_enum_value(raw: &str) -> Result<u32, String> {
    if let Some(hex) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        return u32::from_str_radix(hex, 16)
            .map_err(|err| format!("invalid hex enum value '{raw}': {err}"));
    }
    raw.parse::<u32>()
        .map_err(|err| format!("invalid decimal enum value '{raw}': {err}"))
}
