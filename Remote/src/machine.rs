//! Facts about the machine this runs on.

use std::net::{IpAddr, Ipv4Addr};
use std::process::Command;

/// The name a person gave this computer.
pub fn name() -> String {
    scutil("ComputerName").or_else(host_name).unwrap_or_else(|| "This computer".to_owned())
}

fn host_name() -> Option<String> {
    let output = Command::new("/bin/hostname").output().ok()?;
    let name = String::from_utf8(output.stdout).ok()?;
    let name = name.trim().split('.').next()?.to_owned();
    (!name.is_empty()).then_some(name)
}

/// One of macOS's names for this computer.
fn scutil(key: &str) -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let output = Command::new("/usr/sbin/scutil").args(["--get", key]).output().ok()?;
    let name = String::from_utf8(output.stdout).ok()?.trim().to_owned();
    (output.status.success() && !name.is_empty()).then_some(name)
}

/// Where other machines can find something that listens on `listen`, best
/// first: a tailnet address works from anywhere, a `.local` name survives a new
/// lease, a LAN address is last.
pub fn hosts(listen: IpAddr) -> Vec<String> {
    if !listen.is_unspecified() {
        return vec![if listen.is_ipv6() { format!("[{listen}]") } else { listen.to_string() }];
    }
    let interfaces = if_addrs::get_if_addrs().unwrap_or_else(|error| {
        tracing::warn!(%error, "cannot list network interfaces");
        Vec::new()
    });
    let (mut tailnet, mut lan) = (Vec::new(), Vec::new());
    for interface in interfaces {
        let IpAddr::V4(address) = interface.ip() else { continue };
        if address.is_loopback() || address.is_link_local() || address.is_unspecified() {
            continue;
        }
        if is_tailnet(address) { tailnet.push(address) } else { lan.push(address) }
    }
    // Bridges of local virtual machines end in .1 and lead back to this machine.
    lan.sort_by_key(|address| address.octets()[3] == 1);
    let local = scutil("LocalHostName").map(|name| format!("{name}.local"));
    let text = |address: Ipv4Addr| address.to_string();
    tailnet.into_iter().map(text).chain(local).chain(lan.into_iter().map(text)).collect()
}

/// The same with a port.
pub fn addresses(listen: IpAddr, port: u16) -> Vec<String> {
    hosts(listen).into_iter().map(|host| format!("{host}:{port}")).collect()
}

/// Tailscale's range, 100.64.0.0/10.
fn is_tailnet(address: Ipv4Addr) -> bool {
    let [first, second, ..] = address.octets();
    first == 100 && (64..128).contains(&second)
}

/// `macos`, `linux`: names DSH's UI also uses.
pub fn platform() -> &'static str {
    std::env::consts::OS
}

pub fn arch() -> &'static str {
    std::env::consts::ARCH
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_service_on_one_address_is_found_only_there() {
        assert_eq!(addresses(Ipv4Addr::LOCALHOST.into(), 5), ["127.0.0.1:5"]);
    }

    #[test]
    fn only_the_shared_range_counts_as_a_tailnet() {
        assert!(is_tailnet(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(is_tailnet(Ipv4Addr::new(100, 127, 255, 254)));
        assert!(!is_tailnet(Ipv4Addr::new(100, 128, 0, 1)));
        assert!(!is_tailnet(Ipv4Addr::new(100, 63, 0, 1)));
        assert!(!is_tailnet(Ipv4Addr::new(192, 168, 1, 2)));
    }

    #[test]
    fn a_machine_has_a_name() {
        assert!(!name().trim().is_empty());
    }
}
