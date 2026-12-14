#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Protocol {
    pub name: String,
    pub interfaces: Vec<Interface>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Interface {
    pub name: String,
    pub version: u32,
    pub requests: Vec<Message>,
    pub events: Vec<Message>,
    pub enums: Vec<EnumDef>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub name: String,
    pub opcode: u16,
    pub since: u32,
    pub is_destructor: bool,
    pub args: Vec<Arg>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArgType {
    Int,
    Uint,
    Fixed,
    String,
    Object,
    NewId,
    Array,
    Fd,
}

impl ArgType {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "int" => Ok(Self::Int),
            "uint" => Ok(Self::Uint),
            "fixed" => Ok(Self::Fixed),
            "string" => Ok(Self::String),
            "object" => Ok(Self::Object),
            "new_id" => Ok(Self::NewId),
            "array" => Ok(Self::Array),
            "fd" => Ok(Self::Fd),
            other => Err(format!("unknown Wayland arg type '{other}'")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Arg {
    pub name: String,
    pub arg_type: ArgType,
    pub interface: Option<String>,
    pub allow_null: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnumDef {
    pub name: String,
    pub bitfield: bool,
    pub entries: Vec<EnumEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnumEntry {
    pub name: String,
    pub value: u32,
    pub since: u32,
}
