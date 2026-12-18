fn main() {
    napi_build::setup();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // Keep the build machine's output path out of the Mach-O install name.
        println!("cargo::rustc-link-arg-cdylib=-Wl,-install_name,@rpath/anysearch_core.node");
    }
}
