//! Host aliases and daemon host ids: the one translation between them.
//!
//! A host's `id` in the hub ([`HostEntry::id`]) is the alias the user gave it; it names the host
//! in every Marsad request, route and document. The host's daemon knows itself by its own host
//! id (Wasl's `node.json`), which the hub learns from the link's hello
//! ([`HostEntry::daemon_host_id`]). Two aliases (or two hubs) may reach one daemon, so the alias
//! is the hub's word and the daemon's id is Wasl's: every Wasl boundary (a topology's agent ids,
//! spawn requests, the `wasl.tasks` / `wasl.edges` / `wasl.spawns` feeds) speaks daemon ids, and
//! crosses into or out of Marsad's documents through [`HostIds`] only. Routing a request that
//! names a host by its daemon host id is Wasit's (`Hub::route` matches a live link's hello).

use std::collections::BTreeMap;

use marsad_proto::hosts::HostEntry;
use marsad_proto::workstream::NodeSession;
use marsad_proto::{HostId, MarsadError};
use wasit_control::{codes, RpcError};
use wasl_proto::AgentId;

/// The aliases the hub knows and the daemon host id each has learned (`None`: not yet).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HostIds {
    by_alias: BTreeMap<HostId, Option<String>>,
}

impl HostIds {
    pub fn from_entries<'a>(entries: impl IntoIterator<Item = &'a HostEntry>) -> HostIds {
        let mut ids = HostIds::default();
        for e in entries {
            ids.set(e);
        }
        ids
    }

    /// `self` with `alias` known (its daemon host id `daemon`, `None`: not learned yet).
    pub fn with(mut self, alias: &str, daemon: Option<&str>) -> HostIds {
        self.by_alias
            .insert(HostId::new(alias), daemon.map(String::from));
        self
    }

    /// Record (or refresh) `entry`.
    pub fn set(&mut self, entry: &HostEntry) {
        self.by_alias
            .insert(entry.id.clone(), entry.daemon_host_id.clone());
    }

    pub fn remove(&mut self, alias: &HostId) {
        self.by_alias.remove(alias);
    }

    /// The daemon host id of `alias`. Refused for an unknown alias, and for one whose daemon has
    /// not been reached yet: nothing may name it to Wasl before its id is known.
    pub fn daemon_of(&self, alias: &HostId) -> Result<&str, MarsadError> {
        match self.by_alias.get(alias) {
            None => Err(MarsadError::NotFound {
                what: format!("host {alias}"),
            }),
            Some(None) => Err(MarsadError::invalid(format!(
                "host {alias} has not connected yet, so its host id is unknown: connect it before \
                 it joins a workstream"
            ))),
            Some(Some(id)) => Ok(id),
        }
    }

    /// The Wasl agent id of a node's session.
    pub fn agent(&self, s: &NodeSession) -> Result<AgentId, MarsadError> {
        Ok(AgentId::new(self.daemon_of(&s.host)?, s.session.as_str()))
    }

    /// Whether the Wasl agent `a` is the node session `s`.
    pub fn is_agent(&self, s: &NodeSession, a: &AgentId) -> bool {
        s.session.as_str() == a.session
            && self
                .by_alias
                .get(&s.host)
                .is_some_and(|d| d.as_deref() == Some(a.host.as_str()))
    }

    /// The aliases whose daemon host id is `daemon`.
    fn aliases_of(&self, daemon: &str) -> Vec<&HostId> {
        self.by_alias
            .iter()
            .filter(|(_, d)| d.as_deref() == Some(daemon))
            .map(|(a, _)| a)
            .collect()
    }

    /// The one alias of the daemon host id `daemon` (Wasl's word for a host, back into the
    /// hub's). Unknown, or reached under several aliases, is refused with `host_unknown`.
    pub fn alias_of(&self, daemon: &str) -> Result<HostId, RpcError> {
        match self.aliases_of(daemon).as_slice() {
            [one] => Ok((*one).clone()),
            [] => Err(RpcError::new(
                codes::HOST_UNKNOWN,
                format!("no host reports the host id {daemon}"),
            )),
            many => Err(ambiguous(daemon, many)),
        }
    }

    /// Refuses `aliases` (the hosts of one workstream's nodes) when two of them report the same
    /// daemon host id: Wasl would see their agents as one host's.
    pub fn check_distinct<'a>(
        &self,
        aliases: impl IntoIterator<Item = &'a HostId>,
    ) -> Result<(), MarsadError> {
        let mut seen: BTreeMap<&str, &HostId> = BTreeMap::new();
        for a in aliases {
            let Some(Some(d)) = self.by_alias.get(a) else {
                continue;
            };
            match seen.get(d.as_str()) {
                Some(other) if *other != a => {
                    return Err(MarsadError::invalid(format!(
                        "hosts {other} and {a} report the same host id {d}; restart one daemon \
                         with a fresh data directory"
                    )))
                }
                _ => {
                    seen.insert(d.as_str(), a);
                }
            }
        }
        Ok(())
    }
}

fn ambiguous(daemon: &str, aliases: &[&HostId]) -> RpcError {
    let names: Vec<String> = aliases.iter().map(|a| a.to_string()).collect();
    RpcError::new(
        codes::HOST_UNKNOWN,
        format!(
            "the host id {daemon} is reported by several hosts ({}): name one of them",
            names.join(", ")
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use marsad_proto::hosts::HostKind;

    fn entry(alias: &str, daemon: Option<&str>) -> HostEntry {
        HostEntry {
            id: HostId::new(alias),
            name: alias.into(),
            kind: HostKind::Local,
            platform: None,
            created_at_ms: 0,
            interactive_auth: false,
            local_files: false,
            shared_connection: false,
            signed_out: false,
            disconnected: false,
            machine: None,
            ask_before_connecting: false,
            nodes: Vec::new(),
            daemon_host_id: daemon.map(String::from),
        }
    }

    #[test]
    fn a_daemon_id_reported_by_two_aliases_is_ambiguous() {
        let ids = HostIds::from_entries(&[entry("a", Some("d1")), entry("b", Some("d1"))]);
        let e = ids.alias_of("d1").unwrap_err();
        assert_eq!(e.code, codes::HOST_UNKNOWN);
        assert!(e.message.contains("a, b"), "{}", e.message);
        assert_eq!(ids.alias_of("zz").unwrap_err().code, codes::HOST_UNKNOWN);
    }

    #[test]
    fn unlearned_hosts_cannot_be_named_to_wasl() {
        let ids = HostIds::from_entries(&[entry("a", None), entry("b", Some("d"))]);
        let err = ids.daemon_of(&HostId::new("a")).unwrap_err();
        assert!(err.to_string().contains("has not connected yet"), "{err}");
        assert!(matches!(
            ids.daemon_of(&HostId::new("x")),
            Err(MarsadError::NotFound { .. })
        ));
        let s = NodeSession {
            host: HostId::new("b"),
            session: marsad_proto::SessionId::parse("aaaaaaaaaaaa").unwrap(),
        };
        let a = ids.agent(&s).unwrap();
        assert_eq!(a, AgentId::new("d", "aaaaaaaaaaaa"));
        assert!(ids.is_agent(&s, &a));
        assert!(!ids.is_agent(&s, &AgentId::new("b", "aaaaaaaaaaaa")));
        assert_eq!(ids.alias_of("d").unwrap(), HostId::new("b"));
    }

    #[test]
    fn two_aliases_of_one_daemon_cannot_share_a_workstream() {
        let ids = HostIds::from_entries(&[
            entry("a", Some("d")),
            entry("b", Some("d")),
            entry("c", Some("e")),
        ]);
        let (a, b, c) = (HostId::new("a"), HostId::new("b"), HostId::new("c"));
        ids.check_distinct([&a, &a, &c]).unwrap();
        let err = ids.check_distinct([&a, &c, &b]).unwrap_err().to_string();
        assert!(
            err.contains("hosts a and b report the same host id d"),
            "{err}"
        );
        assert!(err.contains("fresh data directory"), "{err}");
    }
}
