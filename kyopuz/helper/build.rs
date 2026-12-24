use std::path::PathBuf;

use prost::Message as _;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Kopuz's interface, straight from its source, so that it always fits the version we are built on.
    let out = PathBuf::from(std::env::var("OUT_DIR")?);
    let proto = "../../shared/proto/proto";
    let fds = protox::compile([format!("{proto}/kopuz.proto")], [proto])?;
    std::fs::write(out.join("kopuz_fds.bin"), fds.encode_to_vec())?;
    println!("cargo:rerun-if-changed={proto}/kopuz.proto");

    // The icon, which the shortcuts show, and the manifest, which gives us Windows' current dialogs.
    embed_resource::compile("assets/ky.rc", embed_resource::NONE)
        .manifest_required()
        .map_err(|e| format!("the icon and the manifest: {e:?}"))?;
    for file in ["assets/ky.rc", "assets/ky.ico", "assets/ky.manifest"] {
        println!("cargo:rerun-if-changed={file}");
    }
    Ok(())
}
