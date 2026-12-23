//! The `SSH_ASKPASS` helper: ssh runs `$SSH_ASKPASS "<prompt>"`, i.e. this binary, recognised by
//! the environment the hub sets for its links (`hub::provision::ASKPASS_HOST_ENV`).

use std::process::ExitCode;
use std::time::{Duration, Instant};

use marsad_proto::diag::{AskpassOutcome, MarsadEvent};
use marsad_proto::{methods, HostId};
use wasit_control::{ClientOptions, ControlClient};
use wasit_diag::Ident;

use crate::diag::{self, emit};
use crate::hub::provision::{ASKPASS_ATTEMPT_ENV, ASKPASS_HOST_ENV, ASKPASS_SOCKET_ENV};
use crate::version;

/// Forwards `prompt` to the hub (which shows it to the user) and prints the answer. Exit 1 on
/// cancel or any failure (ssh then gives up that prompt); it waits for the user as long as the
/// user takes. Its record names the host's id and the outcome; never the prompt, never the
/// answer.
pub async fn askpass(prompt: String) -> ExitCode {
    let began = Instant::now();
    let (Ok(host), Some(socket), Some(attempt)) = (
        std::env::var(ASKPASS_HOST_ENV),
        std::env::var_os(ASKPASS_SOCKET_ENV),
        std::env::var(ASKPASS_ATTEMPT_ENV)
            .ok()
            .and_then(|a| a.parse::<u64>().ok()),
    ) else {
        emit(MarsadEvent::AskpassEnd {
            host: None,
            outcome: AskpassOutcome::NotAHubLink,
            ms: diag::ms(began),
            error: None,
        });
        return fail("askpass: not started by a Marsad hub link");
    };
    let host_ident = Ident::new(&host);
    let ep = wasit_control::local_endpoint(std::path::Path::new(&socket));
    let opts = ClientOptions::new(version::client_hello("marsad-askpass", "askpass"));
    let client = match ControlClient::connect_endpoint(&ep, opts).await {
        Ok(c) => c,
        Err(e) => {
            emit(MarsadEvent::AskpassEnd {
                host: Some(host_ident),
                outcome: AskpassOutcome::Unreachable,
                ms: diag::ms(began),
                error: Some(diag::foreign("connect", &e.to_string())),
            });
            return fail(format!("askpass: cannot reach the hub: {e}"));
        }
    };
    let r: Result<marsad_proto::hosts::AskpassReply, _> = client
        .request(
            methods::HOSTS_ASKPASS,
            marsad_proto::hosts::AskpassRequest {
                host: HostId::new(host),
                attempt,
                prompt,
            },
            // The user answers when they answer: the call has no deadline (see `hub::auth`).
            Duration::MAX,
        )
        .await;
    match r {
        Ok(a) => {
            emit(MarsadEvent::AskpassEnd {
                host: Some(host_ident),
                outcome: AskpassOutcome::Answered,
                ms: diag::ms(began),
                error: None,
            });
            println!("{}", a.answer);
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit(MarsadEvent::AskpassEnd {
                host: Some(host_ident),
                outcome: AskpassOutcome::Refused,
                ms: diag::ms(began),
                error: Some(diag::foreign(call_code(&e), &e.to_string())),
            });
            fail(format!("askpass: {e}"))
        }
    }
}

/// `msg` on stderr and exit status 1.
fn fail(msg: impl std::fmt::Display) -> ExitCode {
    eprintln!("marsad-agent: {msg}");
    ExitCode::from(1)
}

/// The machine word of a failed call (an RPC error's code, else the kind of failure).
fn call_code(e: &wasit_control::CallError) -> &str {
    use wasit_control::CallError;
    match e {
        CallError::Rpc(r) => &r.code,
        CallError::Timeout => "timeout",
        CallError::NotConnected => "not_connected",
        CallError::ConnectionLost(_) => "connection_lost",
        CallError::Encode(_) => "encode",
        CallError::Decode(_) => "decode",
    }
}
