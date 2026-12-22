use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=src/launcher/launcher.rc");
    println!("cargo:rerun-if-changed=docs/brand/Chapbook-App.ico");
    if env::var_os("CARGO_FEATURE_LAUNCHER").is_none()
        && env::var_os("CARGO_FEATURE_WINDOWS_LAUNCHER").is_none()
    {
        return;
    }
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return;
    }

    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let rc = "src/launcher/launcher.rc";
    let resource = if env::var("CARGO_CFG_TARGET_ENV").unwrap() == "gnu" {
        println!("cargo:rerun-if-env-changed=WINDRES");
        let file = out.join("launcher.o");
        let status = Command::new(env::var_os("WINDRES").unwrap_or_else(|| "windres".into()))
            .args(["-O", "coff", "-i", rc, "-o"])
            .arg(&file)
            .status()
            .expect("MinGW windres is required for the Windows launcher");
        assert!(status.success(), "windres failed: {status}");
        file
    } else {
        let file = out.join("launcher.res");
        let status = Command::new("rc.exe")
            .args(["/nologo", "/fo"])
            .arg(&file)
            .arg(rc)
            .status()
            .expect("Windows SDK resource compiler is required");
        assert!(status.success(), "rc.exe failed: {status}");
        file
    };
    println!(
        "cargo:rustc-link-arg-bin=chapbook-launcher={}",
        resource.display()
    );
}
