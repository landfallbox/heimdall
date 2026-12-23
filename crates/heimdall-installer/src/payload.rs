use crate::manifest::{self, Manifest};
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;

/// Payload container: a raw header (`HPAY` + version) followed by a
/// zstd-compressed stream whose first frame is `manifest.json` and whose
/// subsequent frames are `<size:u64-le><sha256:64 bytes><path-len:u32-le><path><content>`.
pub const PAYLOAD_MAGIC: &[u8; 4] = b"HPAY";
pub const PAYLOAD_VERSION: u16 = 1;

pub struct PayloadWriter<W: Write> {
    inner: W,
}

impl<W: Write> PayloadWriter<W> {
    pub fn new(mut inner: W) -> std::io::Result<Self> {
        write_header(&mut inner)?;
        Ok(Self { inner })
    }

    pub fn add_file(&mut self, path: &str, bytes: &[u8]) -> std::io::Result<()> {
        let digest = manifest::sha256_hex(bytes);
        self.inner.write_all(&(bytes.len() as u64).to_le_bytes())?;
        self.inner.write_all(digest.as_bytes())?;
        self.inner.write_all(&(path.len() as u32).to_le_bytes())?;
        self.inner.write_all(path.as_bytes())?;
        self.inner.write_all(bytes)?;
        Ok(())
    }

    pub fn finish(mut self) -> std::io::Result<W> {
        self.inner.flush()?;
        Ok(self.inner)
    }
}

pub fn write_header(writer: &mut impl Write) -> std::io::Result<()> {
    writer.write_all(PAYLOAD_MAGIC)?;
    writer.write_all(&PAYLOAD_VERSION.to_le_bytes())
}

/// Writes one framed record (`size`, `sha256`, `path-len`, `path`, `content`).
pub fn write_frame(writer: &mut impl Write, path: &str, content: &[u8]) -> std::io::Result<()> {
    let digest = manifest::sha256_hex(content);
    writer.write_all(&(content.len() as u64).to_le_bytes())?;
    writer.write_all(digest.as_bytes())?;
    writer.write_all(&(path.len() as u32).to_le_bytes())?;
    writer.write_all(path.as_bytes())?;
    writer.write_all(content)
}

pub fn read_header(reader: &mut impl Read) -> Result<(), String> {
    let mut magic = [0u8; 4];
    reader
        .read_exact(&mut magic)
        .map_err(|error| format!("payload truncated (magic): {error}"))?;
    if &magic != PAYLOAD_MAGIC {
        return Err("payload magic mismatch".into());
    }
    let mut version = [0u8; 2];
    reader
        .read_exact(&mut version)
        .map_err(|error| format!("payload truncated (version): {error}"))?;
    let version = u16::from_le_bytes(version);
    if version != PAYLOAD_VERSION {
        return Err(format!("payload version mismatch: {version}"));
    }
    Ok(())
}

pub struct Frame {
    pub path: String,
    pub sha256: String,
    pub content: Vec<u8>,
}

/// Decodes the next frame. Returns `Ok(None)` at end of stream.
pub fn read_frame(reader: &mut impl Read) -> Result<Option<Frame>, String> {
    let mut size_bytes = [0u8; 8];
    match reader.read_exact(&mut size_bytes) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(format!("payload truncated (size): {error}")),
    }
    let size = u64::from_le_bytes(size_bytes) as usize;
    let mut digest = [0u8; 64];
    reader
        .read_exact(&mut digest)
        .map_err(|error| format!("payload truncated (sha256): {error}"))?;
    let mut path_len = [0u8; 4];
    reader
        .read_exact(&mut path_len)
        .map_err(|error| format!("payload truncated (path len): {error}"))?;
    let path_len = u32::from_le_bytes(path_len) as usize;
    let mut path_bytes = vec![0u8; path_len];
    reader
        .read_exact(&mut path_bytes)
        .map_err(|error| format!("payload truncated (path): {error}"))?;
    let path =
        String::from_utf8(path_bytes).map_err(|error| format!("payload path invalid: {error}"))?;
    let mut content = vec![0u8; size];
    reader
        .read_exact(&mut content)
        .map_err(|error| format!("payload truncated (content of {path}): {error}"))?;
    let sha256 = String::from_utf8_lossy(&digest).into_owned();
    let actual = manifest::sha256_hex(&content);
    if !actual.eq_ignore_ascii_case(&sha256) {
        return Err(format!("payload frame sha256 mismatch for {path}"));
    }
    Ok(Some(Frame {
        path,
        sha256,
        content,
    }))
}

/// Reads the raw header, then returns a zstd decoder over the compressed body.
pub fn open_decoder(file: File) -> Result<impl Read, String> {
    let mut reader = BufReader::new(file);
    read_header(&mut reader)?;
    zstd::Decoder::new(reader).map_err(|error| format!("payload decompress init failed: {error}"))
}

/// Builds `payload.bin` (raw header + zstd frames) and `manifest.json` in
/// `out_dir` from the files under `source_dir` (sorted for determinism).
pub fn build_payload(
    source_dir: &Path,
    out_dir: &Path,
    app_id: &str,
    version: &str,
    installer_version: &str,
) -> Result<(std::path::PathBuf, std::path::PathBuf), String> {
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    collect_files(source_dir, &mut files)?;
    files.sort();

    let mut entries = Vec::new();
    for path in &files {
        let relative = path
            .strip_prefix(source_dir)
            .expect("path collected under source dir")
            .to_string_lossy()
            .replace('\\', "/");
        let bytes =
            std::fs::read(path).map_err(|error| format!("read {}: {error}", path.display()))?;
        entries.push(manifest::ManifestEntry {
            path: relative,
            size: bytes.len() as u64,
            sha256: manifest::sha256_hex(&bytes),
            executable: false,
        });
    }

    let manifest_doc = Manifest {
        app_id: app_id.to_owned(),
        version: version.to_owned(),
        installer_version: installer_version.to_owned(),
        files: entries,
    };
    let mut manifest_text =
        serde_json::to_string_pretty(&manifest_doc).map_err(|error| error.to_string())?;
    manifest_text.push('\n');

    std::fs::create_dir_all(out_dir).map_err(|error| format!("create out dir: {error}"))?;
    let payload_path = out_dir.join("payload.bin");
    let manifest_path = out_dir.join(manifest::MANIFEST_FILE);

    let file = File::create(&payload_path).map_err(|error| format!("create payload: {error}"))?;
    let mut writer = BufWriter::new(file);
    write_header(&mut writer).map_err(|error| format!("write payload header: {error}"))?;

    let mut encoder =
        zstd::Encoder::new(&mut writer, 19).map_err(|error| format!("zstd init: {error}"))?;
    encoder
        .include_checksum(true)
        .map_err(|error| format!("zstd checksum: {error}"))?;
    write_frame(
        &mut encoder,
        manifest::MANIFEST_FILE,
        manifest_text.as_bytes(),
    )
    .map_err(|error| format!("write inner manifest: {error}"))?;
    for entry in &manifest_doc.files {
        let bytes = std::fs::read(source_dir.join(&entry.path))
            .map_err(|error| format!("read {}: {error}", entry.path))?;
        write_frame(&mut encoder, &entry.path, &bytes)
            .map_err(|error| format!("write frame {}: {error}", entry.path))?;
    }
    let encoder = encoder
        .finish()
        .map_err(|error| format!("zstd finish: {error}"))?;
    encoder
        .flush()
        .map_err(|error| format!("flush payload: {error}"))?;
    writer
        .flush()
        .map_err(|error| format!("flush writer: {error}"))?;
    drop(writer);

    std::fs::write(&manifest_path, &manifest_text)
        .map_err(|error| format!("write manifest: {error}"))?;
    Ok((payload_path, manifest_path))
}

fn collect_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) -> Result<(), String> {
    let entries =
        std::fs::read_dir(dir).map_err(|error| format!("read {}: {error}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("entry in {}: {error}", dir.display()))?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        if file_type.is_dir() {
            collect_files(&path, out)?;
        } else if file_type.is_file() {
            out.push(path);
        }
    }
    Ok(())
}

/// Extracts every payload frame into `dest`, verifying each frame against the
/// outer manifest and finally re-verifying the extracted tree.
pub fn extract_payload(
    payload_path: &Path,
    manifest: &Manifest,
    dest: &Path,
) -> Result<(), Vec<String>> {
    let file = File::open(payload_path).map_err(|error| vec![format!("open payload: {error}")])?;
    let mut decoder = open_decoder(file).map_err(|error| vec![error])?;

    // The manifest itself is the first frame inside the compressed stream.
    let first = read_frame(&mut decoder).map_err(|error| vec![error])?;
    let inner_manifest = match &first {
        Some(frame) if frame.path == manifest::MANIFEST_FILE => {
            let text = std::str::from_utf8(&frame.content)
                .map_err(|error| vec![format!("inner manifest utf-8: {error}")])?;
            serde_json::from_str::<Manifest>(text)
                .map_err(|error| vec![format!("inner manifest parse failed: {error}")])?
        }
        _ => return Err(vec!["payload does not start with manifest.json".into()]),
    };
    if inner_manifest != *manifest {
        return Err(vec![
            "manifest mismatch between outer and inner payload".into(),
        ]);
    }

    let mut problems: Vec<String> = Vec::new();
    let index = manifest.index();
    let mut seen: Vec<String> = Vec::new();
    loop {
        match read_frame(&mut decoder) {
            Ok(Some(frame)) => {
                match index.get(&frame.path) {
                    Some(entry) => {
                        if !frame.sha256.eq_ignore_ascii_case(&entry.sha256)
                            || frame.content.len() as u64 != entry.size
                        {
                            problems.push(format!("frame mismatch for {}", frame.path));
                            continue;
                        }
                    }
                    None => {
                        problems.push(format!("unexpected payload frame: {}", frame.path));
                        continue;
                    }
                }
                let target = dest.join(&frame.path);
                if let Some(parent) = target.parent()
                    && let Err(error) = std::fs::create_dir_all(parent)
                {
                    problems.push(format!("mkdir {}: {error}", parent.display()));
                    continue;
                }
                if let Err(error) = std::fs::write(&target, &frame.content) {
                    problems.push(format!("write {}: {error}", target.display()));
                    continue;
                }
                seen.push(frame.path);
            }
            Ok(None) => break,
            Err(error) => {
                problems.push(error);
                break;
            }
        }
    }
    for entry in &manifest.files {
        if !seen.iter().any(|path| path == &entry.path) {
            problems.push(format!("payload missing file: {}", entry.path));
        }
    }
    if !problems.is_empty() {
        problems.sort();
        problems.dedup();
        return Err(problems);
    }
    manifest::verify_payload(dest, manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn payload_roundtrip_verifies_frames() {
        let source = tempfile::tempdir().unwrap();
        fs::write(source.path().join("Heimdall.exe"), b"MZ fake binary").unwrap();
        fs::create_dir_all(source.path().join("resources")).unwrap();
        fs::write(source.path().join("resources").join("app.asar"), b"asar").unwrap();

        let out = tempfile::tempdir().unwrap();
        let (payload_path, manifest_path) = build_payload(
            source.path(),
            out.path(),
            "local.heimdall",
            "1.0.0",
            "0.1.0",
        )
        .unwrap();
        let manifest = manifest::load(&manifest_path).unwrap();
        assert_eq!(manifest.files.len(), 2);

        let dest = tempfile::tempdir().unwrap();
        extract_payload(&payload_path, &manifest, dest.path()).unwrap();
        assert_eq!(
            fs::read(dest.path().join("Heimdall.exe")).unwrap(),
            b"MZ fake binary"
        );
        assert_eq!(
            fs::read(dest.path().join("resources").join("app.asar")).unwrap(),
            b"asar"
        );
        assert!(manifest::verify_payload(dest.path(), &manifest).is_ok());
    }

    #[test]
    fn corrupted_payload_is_rejected() {
        let source = tempfile::tempdir().unwrap();
        fs::write(source.path().join("a.txt"), b"aaaa").unwrap();
        let out = tempfile::tempdir().unwrap();
        let (payload_path, manifest_path) = build_payload(
            source.path(),
            out.path(),
            "local.heimdall",
            "1.0.0",
            "0.1.0",
        )
        .unwrap();
        let manifest = manifest::load(&manifest_path).unwrap();
        let mut bytes = fs::read(&payload_path).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        fs::write(&payload_path, &bytes).unwrap();
        let dest = tempfile::tempdir().unwrap();
        assert!(extract_payload(&payload_path, &manifest, dest.path()).is_err());
    }

    #[test]
    fn header_roundtrip() {
        let mut buffer = Vec::new();
        write_header(&mut buffer).unwrap();
        assert_eq!(&buffer[..4], PAYLOAD_MAGIC);
        let mut cursor = std::io::Cursor::new(buffer);
        read_header(&mut cursor).unwrap();
        let mut bad = std::io::Cursor::new(vec![b'X'; 6]);
        assert!(read_header(&mut bad).is_err());
    }
}
