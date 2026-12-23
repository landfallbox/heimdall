use crate::atomic_fs::write_text_atomic;
use std::fs;
use std::io;
use std::path::Path;

pub const POINTER_FILE_NAME: &str = "data-location.ini";
const POINTER_SECTION: &str = "Heimdall";
const POINTER_KEY: &str = "DataDirectory";

/// Decodes the pointer file the same way the TS implementation does:
/// UTF-16LE with BOM, UTF-8 with optional BOM, then GBK fallback for legacy
/// NSIS writes in the system ANSI code page.
pub fn decode_pointer_bytes(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe {
        let data = &bytes[2..];
        let (pairs, _) = data.as_chunks::<2>();
        let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.len() >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => {
            let (decoded, _, _) = encoding_rs::GBK.decode(bytes);
            decoded.into_owned()
        }
    }
}

/// Parses `[Heimdall]\nDataDirectory=...`. An empty value or missing key means
/// "use the default data directory" and returns `None`.
pub fn parse_pointer_text(text: &str) -> Option<String> {
    let mut in_section = false;
    for raw_line in text.split(['\r', '\n']) {
        let line = raw_line.trim();
        if line.starts_with('[') {
            if let Some(end) = line.find(']') {
                in_section = line[1..end].eq_ignore_ascii_case(POINTER_SECTION);
            } else {
                in_section = false;
            }
            continue;
        }
        if !in_section {
            continue;
        }
        let Some((key, rest)) = line.split_once('=') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case(POINTER_KEY) {
            let value = rest.trim();
            return if value.is_empty() {
                None
            } else {
                Some(value.to_owned())
            };
        }
    }
    None
}

pub fn format_pointer(data_dir: Option<&str>) -> String {
    format!(
        "[{POINTER_SECTION}]\r\n{POINTER_KEY}={}\r\n",
        data_dir.unwrap_or("")
    )
}

pub fn read_pointer(path: &Path) -> io::Result<Option<String>> {
    let bytes = fs::read(path)?;
    Ok(parse_pointer_text(&decode_pointer_bytes(&bytes)))
}

pub fn write_pointer_atomic(path: &Path, data_dir: Option<&str>) -> io::Result<()> {
    write_text_atomic(path, &format_pointer(data_dir), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_section_and_key_case_insensitively() {
        let text = "  [heimdall]\r\n datadirectory = D:\\Heimdall Data \r\n";
        assert_eq!(
            parse_pointer_text(text).as_deref(),
            Some("D:\\Heimdall Data")
        );
    }

    #[test]
    fn empty_value_means_default() {
        let text = "[Heimdall]\r\nDataDirectory=\r\n";
        assert_eq!(parse_pointer_text(text), None);
    }

    #[test]
    fn decodes_gbk_fallback() {
        let (bytes, _, _) =
            encoding_rs::GBK.encode("[Heimdall]\r\nDataDirectory=D:\\数据\\Heimdall\r\n");
        assert_eq!(
            parse_pointer_text(&decode_pointer_bytes(&bytes)).as_deref(),
            Some("D:\\数据\\Heimdall")
        );
    }

    #[test]
    fn formats_crlf_and_empty_default() {
        assert_eq!(format_pointer(None), "[Heimdall]\r\nDataDirectory=\r\n");
        assert_eq!(
            format_pointer(Some("D:\\HeimdallData")),
            "[Heimdall]\r\nDataDirectory=D:\\HeimdallData\r\n"
        );
    }
}
