//! Build identity.

use marsad_proto::agent::VersionInfo;

/// Environment variable that overrides the reported build id. For development and tests only
/// (it makes a daemon claim to be another build, e.g. to exercise re-provisioning).
pub const BUILD_OVERRIDE_ENV: &str = "MARSAD_BUILD_ID";

/// The exact build identifier: `<version>+<git commit>[.dirty]`.
pub fn build_id() -> String {
    std::env::var(BUILD_OVERRIDE_ENV)
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| env!("MARSAD_BUILD").to_string())
}

/// The Rust target triple this binary was built for.
pub fn target() -> &'static str {
    env!("MARSAD_TARGET")
}

pub fn info() -> VersionInfo {
    VersionInfo {
        build: build_id(),
        target: target().to_string(),
    }
}

/// This installation's client id (see [`marsad_proto::INSTALL_PART`]), created on first use.
pub fn install_id(layout: &wasl_daemon::Layout) -> std::io::Result<wasit_control::ClientId> {
    wasit_control::client_id::load_or_create(
        &layout
            .part_dir(marsad_proto::INSTALL_PART)
            .join(marsad_proto::INSTALL_ID_FILE),
    )
}

/// The hello every client connection of this binary to a daemon carries: this build, `host_id`
/// and `role`, and the Wasl daemon protocol feature a daemon admits clients by
/// (`wasl_proto::daemon::CLIENT_FEATURE`).
pub fn client_hello(host_id: &str, role: &str) -> wasit_control::Hello {
    wasit_control::Hello::new(build_id(), host_id, role)
        .with_features([wasl_proto::daemon::CLIENT_FEATURE])
}
