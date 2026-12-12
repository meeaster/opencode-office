use ico::{IconDir, IconDirEntry, IconImage, ResourceType};
use resvg::{tiny_skia, usvg};
use std::{env, fs, path::PathBuf, process::Command};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo::rerun-if-changed=bookend.svg");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let tree = usvg::Tree::from_str(include_str!("bookend.svg"), &usvg::Options::default())?;
    let render = |size| {
        let mut image = tiny_skia::Pixmap::new(size, size).unwrap();
        let scale = size as f32 / tree.size().width();
        let transform = tiny_skia::Transform::from_scale(scale, scale);
        resvg::render(&tree, transform, &mut image.as_mut());
        image.take_demultiplied()
    };
    fs::write(out.join("bookend.rgba"), render(96))?;
    if env::var("CARGO_CFG_TARGET_OS")? != "windows" {
        return Ok(());
    }

    let mut icon = IconDir::new(ResourceType::Icon);
    for size in [16, 20, 24, 28, 32, 40, 48, 64, 96, 128, 256] {
        let image = IconImage::from_rgba_data(size, size, render(size));
        // Rune loads the 32 and 128 px bitmaps directly with LoadImageW.
        icon.add_entry(if size == 256 {
            IconDirEntry::encode_as_png(&image)?
        } else {
            IconDirEntry::encode_as_bmp(&image)?
        });
    }
    icon.write(fs::File::create(out.join("bookend.ico"))?)?;
    fs::write(out.join("bookend.rc"), "1 ICON \"bookend.ico\"\n")?;
    let status = Command::new("llvm-rc")
        .current_dir(&out)
        .args(["/no-preprocess", "/FO", "bookend.res", "bookend.rc"])
        .status()
        .expect("run llvm-rc to embed the Office Desktop icon");
    if !status.success() {
        return Err(format!("llvm-rc failed: {status}").into());
    }
    println!(
        "cargo::rustc-link-arg-bin=office-desktop={}",
        out.join("bookend.res").display()
    );
    Ok(())
}
