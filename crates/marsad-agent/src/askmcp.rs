//! `marsad-agent ask-mcp --socket <daemon socket> --session <id>`: a one-tool MCP server,
//! `ask_user`, that Marsad injects into sessions of CLIs whose own question tool cannot reach
//! Marsad (their descriptor reports `questions: false`). The tool asks the user through the
//! daemon (`ask.user`): a question gate on the calling session, shown and answered like a
//! native question, whose answer is the tool's result.

use std::future::Future;
use std::path::PathBuf;
use std::time::Duration;

use marsad_proto::ask::{AskCancelRequest, AskUserReply, AskUserRequest};
use marsad_proto::methods;
use rmcp::handler::server::tool::ToolRouter;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, Content, Implementation, ServerCapabilities, ServerInfo};
use rmcp::schemars::{self, JsonSchema};
use rmcp::service::RequestContext;
use rmcp::{tool, tool_handler, tool_router, ErrorData as McpError, RoleServer, ServerHandler};
use serde::Deserialize;
use wasit_control::{
    connector, local_endpoint, CallError, ClientOptions, ControlClient, Hello, RequestOpts,
    Supervised, SupervisedOptions,
};
use wasit_core::{McpServerConfig, McpTransport, QuestionOption, QuestionPrompt};

/// Name of the MCP server as agents see it (the tool appears as `marsad_ask_user` in
/// OpenCode / Kilo).
pub const SERVER_NAME: &str = "marsad";

/// The link the `ask.user` calls go over: the supervised daemon link in production, a fake in
/// tests. Neither call has a deadline: a question waits for the user, however long that takes.
pub trait AskLink: Sync {
    /// Wait for a live connection. Returns as soon as one is up; fails only when the link is
    /// shut down for good.
    fn connected(&self) -> impl Future<Output = Result<(), CallError>> + Send;
    /// One `ask.user` call over the live connection. Fails when the connection drops, or when
    /// the daemon refuses the call.
    fn send(
        &self,
        req: &AskUserRequest,
    ) -> impl Future<Output = Result<AskUserReply, CallError>> + Send;
    /// Tell the daemon the call was cancelled (`ask.cancel`). Fails when the connection drops,
    /// or when the daemon refuses it.
    fn cancel(&self, req: &AskCancelRequest) -> impl Future<Output = Result<(), CallError>> + Send;
}

/// No deadline on a call or a wait: `tokio::time::timeout` never fires for a duration that
/// overflows the clock, so this is an unbounded wait.
const NO_DEADLINE: Duration = Duration::MAX;

impl AskLink for Supervised {
    async fn connected(&self) -> Result<(), CallError> {
        self.wait_connected(NO_DEADLINE).await.map(|_| ())
    }

    async fn send(&self, req: &AskUserRequest) -> Result<AskUserReply, CallError> {
        let client = self.current().ok_or(CallError::NotConnected)?;
        client
            .request_with(methods::ASK_USER, req, RequestOpts::new(NO_DEADLINE))
            .await
    }

    async fn cancel(&self, req: &AskCancelRequest) -> Result<(), CallError> {
        let client = self.current().ok_or(CallError::NotConnected)?;
        let _: marsad_proto::Ack = client
            .request_with(methods::ASK_CANCEL, req, RequestOpts::new(NO_DEADLINE))
            .await?;
        Ok(())
    }
}

/// Asks `req` until the user answers. A lost connection is waited out, not counted: once the
/// link is back, the same request is re-sent with the same request id, and the daemon joins the
/// gate it already raised instead of asking the user a second time. This is a resume of the
/// wait, not a retry: the re-send only follows a live connection, never a timer.
///
/// Nothing here gives up on its own. The call ends with the user's answer, with the daemon's
/// reply that the question was withdrawn (see `host::ask`), with a refusal, or when the link is
/// shut down for good.
pub async fn ask_until_answered<L: AskLink>(
    link: &L,
    req: &AskUserRequest,
) -> Result<AskUserReply, String> {
    loop {
        link.connected()
            .await
            .map_err(|e| format!("the link to Marsad stopped ({e})"))?;
        match link.send(req).await {
            Ok(reply) => return Ok(reply),
            Err(CallError::ConnectionLost(_) | CallError::NotConnected) => continue,
            Err(CallError::Rpc(e)) => return Err(e.message),
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// Asks `req` until the user answers, or until `cancelled` resolves (the agent cancelled the MCP
/// call). A cancelled question is withdrawn on the daemon, so the user is not left answering a
/// question nobody waits for.
pub async fn ask_or_cancel<L: AskLink>(
    link: &L,
    req: &AskUserRequest,
    cancelled: impl Future<Output = ()>,
) -> Result<AskUserReply, String> {
    tokio::select! {
        reply = ask_until_answered(link, req) => reply,
        () = cancelled => {
            withdraw_until_sent(link, &AskCancelRequest {
                session: req.session.clone(),
                request_id: req.request_id.clone(),
            })
            .await;
            Err("the call was cancelled".into())
        }
    }
}

/// Sends the cancel of a call. Like a re-sent ask it waits for a live connection and is re-sent
/// after a drop (the same request id, so a repeat is harmless). It gives up only when the link is
/// shut down, or when the daemon refuses it (then there is nothing left to withdraw).
async fn withdraw_until_sent<L: AskLink>(link: &L, req: &AskCancelRequest) {
    loop {
        if link.connected().await.is_err() {
            return;
        }
        match link.cancel(req).await {
            Ok(()) => return,
            Err(CallError::ConnectionLost(_) | CallError::NotConnected) => continue,
            Err(_) => return,
        }
    }
}

/// The MCP server item for a session (`program` is the daemon binary).
pub fn mcp_server_config(program: &str, socket: &str, session: &str) -> McpServerConfig {
    McpServerConfig {
        name: SERVER_NAME.into(),
        transport: McpTransport::Stdio {
            command: program.into(),
            args: vec![
                "ask-mcp".into(),
                "--socket".into(),
                socket.into(),
                "--session".into(),
                session.into(),
            ],
            env: Default::default(),
        },
        // Asking the user is what the tool is for; a permission prompt first is redundant.
        trusted: true,
        // The call blocks until the human answers, which can take arbitrarily long.
        waits_for_user: true,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "snake_case")]
pub enum AskKind {
    /// Pick one of `options` (the default when options are given).
    #[default]
    Single,
    /// Pick any number of `options`.
    Multiple,
    /// A typed answer (the default without options).
    Text,
    /// Yes or no.
    YesNo,
}

#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct AskOption {
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct AskArgs {
    /// The question, complete and self-contained.
    pub question: String,
    /// A short title for it (a few words), e.g. "Database".
    #[serde(default)]
    pub header: Option<String>,
    /// single (one option), multiple (several options), text (typed answer) or yes_no.
    #[serde(default)]
    pub kind: Option<AskKind>,
    /// The choices for single / multiple.
    #[serde(default)]
    pub options: Vec<AskOption>,
    /// Also accept a typed answer besides the options.
    #[serde(default)]
    pub allow_other: Option<bool>,
}

impl AskArgs {
    /// The question gate's prompt.
    pub fn prompt(&self) -> Result<QuestionPrompt, String> {
        let kind = self.kind.unwrap_or(if self.options.is_empty() {
            AskKind::Text
        } else {
            AskKind::Single
        });
        let opt = |label: &str, description: &str| QuestionOption {
            label: label.into(),
            description: description.into(),
        };
        let options: Vec<QuestionOption> = match kind {
            AskKind::YesNo => vec![opt("Yes", ""), opt("No", "")],
            AskKind::Text => Vec::new(),
            AskKind::Single | AskKind::Multiple => {
                if self.options.is_empty() {
                    return Err("`options` are required for a single or multiple choice".into());
                }
                self.options
                    .iter()
                    .map(|o| opt(&o.label, o.description.as_deref().unwrap_or("")))
                    .collect()
            }
        };
        Ok(QuestionPrompt {
            id: "answer".into(),
            question: self.question.clone(),
            header: self.header.clone().unwrap_or_default(),
            multi_select: kind == AskKind::Multiple,
            allow_other: kind == AskKind::Text || self.allow_other.unwrap_or(false),
            options,
            secret: false,
        })
    }
}

/// The MCP handler.
#[derive(Clone)]
pub struct AskMcp {
    link: Supervised,
    session: String,
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl AskMcp {
    #[tool(
        description = "Ask the user a question and wait for the answer. Use it whenever you need a decision, a preference or information only the user has, instead of asking in your reply. kind: single (pick one of options), multiple (pick several), text (typed answer) or yes_no. Returns the chosen option label(s) or the typed text."
    )]
    async fn ask_user(
        &self,
        Parameters(a): Parameters<AskArgs>,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, McpError> {
        let question = match a.prompt() {
            Ok(q) => q,
            Err(e) => return Ok(CallToolResult::error(vec![Content::text(e)])),
        };
        let req = AskUserRequest {
            session: self.session.clone(),
            request_id: format!("ask-{:016x}", fastrand::u64(..)),
            question,
        };
        let reply = ask_or_cancel(&self.link, &req, context.ct.cancelled()).await;
        Ok(match reply {
            Ok(AskUserReply {
                cancelled: Some(why),
                ..
            }) => CallToolResult::error(vec![Content::text(format!(
                "The user did not answer: {why}."
            ))]),
            Ok(r) if r.answers.is_empty() => {
                CallToolResult::success(vec![Content::text("The user answered with nothing.")])
            }
            Ok(r) => CallToolResult::success(vec![Content::text(format!(
                "The user answered: {}",
                r.answers.join(", ")
            ))]),
            Err(e) => {
                CallToolResult::error(vec![Content::text(format!("Could not ask the user: {e}"))])
            }
        })
    }
}

#[tool_handler]
impl ServerHandler for AskMcp {
    fn get_info(&self) -> ServerInfo {
        ServerInfo {
            capabilities: ServerCapabilities::builder().enable_tools().build(),
            server_info: Implementation {
                name: SERVER_NAME.into(),
                version: env!("CARGO_PKG_VERSION").into(),
                ..Implementation::from_build_env()
            },
            instructions: Some(
                "ask_user asks the user a question in Marsad and returns the answer.".into(),
            ),
            ..ServerInfo::default()
        }
    }
}

/// `--socket <path> --session <id>`.
fn parse(args: &[String]) -> Result<(PathBuf, String), String> {
    let (mut socket, mut session) = (None, None);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = || it.next().cloned().ok_or(format!("{a} needs a value"));
        match a.as_str() {
            "--socket" => socket = Some(PathBuf::from(val()?)),
            "--session" => session = Some(val()?),
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok((
        socket.ok_or("--socket <path> is required")?,
        session.ok_or("--session <id> is required")?,
    ))
}

/// The `ask-mcp` subcommand (builds its own runtime).
pub fn run(args: &[String]) -> std::process::ExitCode {
    let (socket, session) = match parse(args) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("marsad-agent ask-mcp: {e}");
            return std::process::ExitCode::from(2);
        }
    };
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("marsad-agent ask-mcp: cannot start the runtime: {e}");
            return std::process::ExitCode::from(1);
        }
    };
    let r: Result<(), String> = rt.block_on(async move {
        use rmcp::ServiceExt;
        let endpoint = local_endpoint(&socket);
        let hello = Hello::new(
            concat!("marsad-ask-mcp/", env!("CARGO_PKG_VERSION")),
            "marsad-ask-mcp",
            "ask-mcp",
        )
        .with_features([wasl_proto::daemon::CLIENT_FEATURE]);
        let link = Supervised::spawn(
            connector(move || {
                let endpoint = endpoint.clone();
                let opts = ClientOptions::new(hello.clone());
                async move { ControlClient::connect_endpoint(&endpoint, opts).await }
            }),
            SupervisedOptions::default(),
        );
        let handler = AskMcp {
            link,
            session,
            tool_router: AskMcp::tool_router(),
        };
        let running = handler
            .serve(rmcp::transport::io::stdio())
            .await
            .map_err(|e| format!("cannot start the MCP server: {e}"))?;
        running
            .waiting()
            .await
            .map(|_| ())
            .map_err(|e| format!("MCP server ended with an error: {e}"))
    });
    match r {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("marsad-agent ask-mcp: {e}");
            std::process::ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(kind: Option<AskKind>, options: &[&str]) -> AskArgs {
        AskArgs {
            question: "Which?".into(),
            header: Some("Pick".into()),
            kind,
            options: options
                .iter()
                .map(|l| AskOption {
                    label: (*l).into(),
                    description: None,
                })
                .collect(),
            allow_other: None,
        }
    }

    #[test]
    fn every_kind_maps_to_a_native_question() {
        let q = args(None, &["a", "b"]).prompt().unwrap();
        assert!(!q.multi_select && !q.allow_other && q.options.len() == 2);
        let q = args(Some(AskKind::Multiple), &["a", "b"]).prompt().unwrap();
        assert!(q.multi_select);
        let q = args(None, &[]).prompt().unwrap();
        assert!(q.allow_other && q.options.is_empty(), "free text");
        let q = args(Some(AskKind::YesNo), &[]).prompt().unwrap();
        let labels: Vec<_> = q.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(labels, ["Yes", "No"]);
        assert!(args(Some(AskKind::Single), &[]).prompt().is_err());
        assert_eq!(q.header, "Pick");
    }

    #[test]
    fn args_and_config() {
        let a: Vec<String> = ["--socket", "/d/s.sock", "--session", "abc"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            parse(&a).unwrap(),
            (PathBuf::from("/d/s.sock"), "abc".to_string())
        );
        assert!(parse(&a[..2]).is_err());
        let c = mcp_server_config("/bin/marsad-agent", "/d/s.sock", "abc");
        assert!(c.trusted);
        assert!(c.waits_for_user);
        assert!(
            matches!(c.transport, McpTransport::Stdio { ref args, .. } if args[0] == "ask-mcp")
        );
    }

    /// A link that plays a script of `send` results on a virtual clock. It comes up after
    /// `connect_after`, and each `send` takes `send_after` to answer. `stopped` is a link that is
    /// shut down for good.
    struct FakeLink {
        connect_after: Duration,
        send_after: Duration,
        stopped: bool,
        script: std::sync::Mutex<std::collections::VecDeque<Result<AskUserReply, CallError>>>,
        /// Results of `cancel` calls, in order; once empty, a cancel is accepted.
        cancels: std::sync::Mutex<std::collections::VecDeque<Result<(), CallError>>>,
        log: std::sync::Mutex<Vec<String>>,
    }

    impl FakeLink {
        fn new(
            connect_after: Duration,
            send_after: Duration,
            script: Vec<Result<AskUserReply, CallError>>,
        ) -> FakeLink {
            FakeLink {
                connect_after,
                send_after,
                stopped: false,
                script: std::sync::Mutex::new(script.into()),
                cancels: Default::default(),
                log: Default::default(),
            }
        }
        fn log(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }

    const NOW: Duration = Duration::ZERO;

    impl AskLink for FakeLink {
        async fn connected(&self) -> Result<(), CallError> {
            self.log.lock().unwrap().push("connected".into());
            if self.stopped {
                return Err(CallError::NotConnected);
            }
            tokio::time::sleep(self.connect_after).await;
            Ok(())
        }

        async fn send(&self, req: &AskUserRequest) -> Result<AskUserReply, CallError> {
            self.log
                .lock()
                .unwrap()
                .push(format!("send {}", req.request_id));
            tokio::time::sleep(self.send_after).await;
            self.script
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(Err(CallError::Timeout))
        }

        async fn cancel(&self, req: &AskCancelRequest) -> Result<(), CallError> {
            self.log
                .lock()
                .unwrap()
                .push(format!("cancel {}", req.request_id));
            self.cancels.lock().unwrap().pop_front().unwrap_or(Ok(()))
        }
    }

    fn ask_request() -> AskUserRequest {
        AskUserRequest {
            session: "abcdefghijkl".into(),
            request_id: "ask-0123456789abcdef".into(),
            question: args(None, &["a", "b"]).prompt().unwrap(),
        }
    }

    fn answered(label: &str) -> AskUserReply {
        AskUserReply {
            answers: vec![label.into()],
            cancelled: None,
        }
    }

    fn dropped() -> CallError {
        CallError::ConnectionLost(wasit_control::ConnClose::Eof)
    }

    /// The owner answers 25 hours after the question: the link is down for 12 of them, and the
    /// answer takes 13 more. Nothing in the call may give up before the answer comes.
    #[tokio::test(start_paused = true)]
    async fn ask_waits_past_old_deadline() {
        let link = FakeLink::new(
            Duration::from_secs(12 * 3600),
            Duration::from_secs(13 * 3600),
            vec![Ok(answered("b"))],
        );
        let reply = ask_until_answered(&link, &ask_request())
            .await
            .expect("the owner's answer, however long it takes");
        assert_eq!(reply.answers, ["b"]);
    }

    #[tokio::test]
    async fn a_call_is_re_sent_with_its_request_id_after_the_connection_drops() {
        let link = FakeLink::new(NOW, NOW, vec![Err(dropped()), Ok(answered("b"))]);
        let reply = ask_until_answered(&link, &ask_request())
            .await
            .expect("the owner's answer");
        assert_eq!(reply.answers, ["b"]);
        // The retry waited for the link to be connected again before it was sent.
        assert_eq!(
            link.log(),
            [
                "connected",
                "send ask-0123456789abcdef",
                "connected",
                "send ask-0123456789abcdef",
            ]
        );
    }

    /// Every drop re-sends the same request id, which the daemon joins to the gate it already
    /// raised; no drop is counted against the call.
    #[tokio::test]
    async fn ask_survives_a_link_drop_without_reraising() {
        let mut script: Vec<_> = (0..7).map(|_| Err(dropped())).collect();
        script.push(Ok(answered("a")));
        let link = FakeLink::new(NOW, NOW, script);
        let reply = ask_until_answered(&link, &ask_request())
            .await
            .expect("the owner's answer after seven drops");
        assert_eq!(reply.answers, ["a"]);
        let sends: Vec<_> = link
            .log()
            .into_iter()
            .filter(|l| l.starts_with("send"))
            .collect();
        assert_eq!(sends, vec!["send ask-0123456789abcdef".to_string(); 8]);
    }

    /// A link that is shut down for good ends the call at once, with nothing sent.
    #[tokio::test]
    async fn a_stopped_link_ends_the_call_at_once() {
        let link = FakeLink {
            stopped: true,
            ..FakeLink::new(NOW, NOW, vec![])
        };
        let err = ask_until_answered(&link, &ask_request())
            .await
            .expect_err("no link, so no answer");
        assert!(err.starts_with("the link to Marsad stopped"), "{err}");
        assert_eq!(link.log(), ["connected"], "nothing was sent");
    }

    /// The agent cancels the call while the owner has not answered: the question is withdrawn on
    /// the daemon (`ask.cancel` with the same request id), and the call ends with the cancel.
    #[tokio::test(start_paused = true)]
    async fn a_cancelled_call_withdraws_its_question() {
        let link = FakeLink::new(NOW, Duration::from_secs(3600), vec![]);
        let cancelled = tokio::time::sleep(Duration::from_secs(10));
        let err = ask_or_cancel(&link, &ask_request(), cancelled)
            .await
            .expect_err("the call ends with the cancel");
        assert_eq!(err, "the call was cancelled");
        assert_eq!(
            link.log(),
            [
                "connected",
                "send ask-0123456789abcdef",
                "connected",
                "cancel ask-0123456789abcdef",
            ]
        );
    }

    /// The cancel is not lost when the link drops before the daemon has it: it waits for the
    /// link and is sent again with the same request id.
    #[tokio::test(start_paused = true)]
    async fn a_cancel_waits_for_the_link_and_is_sent_again_after_a_drop() {
        let link = FakeLink {
            cancels: std::sync::Mutex::new(vec![Err(dropped())].into()),
            ..FakeLink::new(NOW, Duration::from_secs(3600), vec![])
        };
        let cancelled = tokio::time::sleep(Duration::from_secs(10));
        let _ = ask_or_cancel(&link, &ask_request(), cancelled).await;
        assert_eq!(
            link.log()
                .iter()
                .filter(|l| l.starts_with("cancel"))
                .count(),
            2,
            "{:?}",
            link.log()
        );
        assert_eq!(link.log().last().unwrap(), "cancel ask-0123456789abcdef");
    }

    /// An answer that arrives first is the call's result; no cancel is sent.
    #[tokio::test]
    async fn an_answer_before_the_cancel_is_the_result_and_nothing_is_withdrawn() {
        let link = FakeLink::new(NOW, NOW, vec![Ok(answered("a"))]);
        let never = std::future::pending::<()>();
        let reply = ask_or_cancel(&link, &ask_request(), never)
            .await
            .expect("the answer");
        assert_eq!(reply.answers, ["a"]);
        assert!(link.log().iter().all(|l| !l.starts_with("cancel")));
    }
}
