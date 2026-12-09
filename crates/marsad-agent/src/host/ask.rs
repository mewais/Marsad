//! `ask.user`: raise a question gate on a session for its agent (the `ask_user` MCP tool) and
//! wait for the user's answer.
//!
//! The gate is an external gate of the runtime: journaled, shown and answered exactly like a
//! question the CLI asked itself, and replayed after a daemon restart. The answer arrives as
//! the session's `AnswerQuestion` input event.
//!
//! A gate outlives its caller. When the MCP server loses its connection it re-sends the call
//! with the same `request_id`, and the re-sent call joins the gate already raised. So each gate
//! has a keeper that follows the session for the gate's answer for as long as the gate is open,
//! whether or not a call is waiting: an answer that comes while the caller is gone is kept for
//! the re-sent call. Nothing withdraws a gate on a timer: it stays open until the user answers
//! it, or the session withdraws it (the turn ends or is interrupted, the session ends).
//!
//! The gate belongs to the turn that asked: it is raised bound to that turn, and the session
//! itself resolves it when the user interrupts the turn (at the interrupt, ahead of anything the
//! CLI says: a CLI may wait for this tool call to return before it ends the turn) or the turn
//! ends without an answer, with the runtime's `turn_interrupted` / `turn_ended` and the
//! sentences given here. This module does not watch the turn: it only observes the gate's
//! `GateResolved` and answers the tool call with what the reason says.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use marsad_proto::ask::{AskCancelRequest, AskUserReply, AskUserRequest};
use marsad_proto::runtime::SessionEventKind;
use marsad_proto::{AgentEvent, Command, MarsadError, SessionId};
use tokio::sync::{mpsc, watch};
use wasit_core::{GateOwner, GateReason, GateRequest, QuestionPrompt, TurnBinding};
use wasit_runtime::{SessionManager, StreamEnd};
use wasl_proto::{End, EndCode};

/// What the gate says when the agent cancels its call (`ask.cancel`).
const CALLER_CANCELLED: &str = "the caller cancelled the question";
/// What the tool call is told, and the gate says, when the asking turn is interrupted.
const INTERRUPTED: &str = "the user interrupted the turn";
/// The same when the asking turn ends without an answer.
const TURN_ENDED: &str = "the turn ended before an answer";

/// The gate lives as long as the turn that asked.
fn turn_binding() -> TurnBinding {
    TurnBinding::Turn {
        interrupted: Some(INTERRUPTED.into()),
        ended: Some(TURN_ENDED.into()),
    }
}

/// What the tool call is told about a gate the session resolved without an answer: the reason's
/// own sentence (this module worded the turn's endings when it raised the gate), else by code.
fn withdrawn_text(reason: Option<&GateReason>) -> String {
    match reason {
        Some(GateReason {
            detail: Some(detail),
            ..
        }) => detail.clone(),
        Some(r) if r.code == GateReason::PROCESS_ENDED || r.code == GateReason::SESSION_STOPPED => {
            "the session ended before an answer".into()
        }
        _ => "the question was withdrawn".into(),
    }
}

type Fut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What the session tells a gate's watcher, reduced to what this module needs.
#[derive(Debug, Clone)]
pub enum GateEvent {
    /// The subscription lagged or failed: the watcher resubscribes from the last cursor it saw.
    Lagged,
    Answered {
        cursor: u64,
        request_id: String,
        answers: Vec<String>,
    },
    Resolved {
        cursor: u64,
        request_id: String,
        detail: String,
    },
    SessionEnded {
        cursor: u64,
    },
    Other {
        cursor: u64,
    },
}

impl GateEvent {
    fn cursor(&self) -> Option<u64> {
        match self {
            GateEvent::Lagged => None,
            GateEvent::Answered { cursor, .. }
            | GateEvent::Resolved { cursor, .. }
            | GateEvent::SessionEnded { cursor }
            | GateEvent::Other { cursor } => Some(*cursor),
        }
    }
}

/// What a gate needs from its session: the [`SessionManager`] in production, a fake in tests.
pub trait Gateway: Send + Sync + 'static {
    /// The journal cursor now, and whether a gate for `request_id` is pending.
    fn snapshot_gate(&self, session: &SessionId, request_id: &str) -> Result<(u64, bool), String>;
    /// Raise the question gate, bound to the asking turn.
    fn raise<'a>(
        &'a self,
        session: &'a SessionId,
        request_id: &'a str,
        question: QuestionPrompt,
    ) -> Fut<'a, Result<(), String>>;
    /// The session's events after `from`. The channel closes when the subscription ends.
    fn events<'a>(
        &'a self,
        session: &'a SessionId,
        from: u64,
    ) -> Fut<'a, Result<mpsc::Receiver<GateEvent>, String>>;
    /// Take the gate down, with `detail` as its reason. A gate that is not pending is left alone.
    fn withdraw<'a>(
        &'a self,
        session: &'a SessionId,
        request_id: &'a str,
        detail: &'static str,
    ) -> Fut<'a, ()>;
}

impl Gateway for SessionManager {
    fn snapshot_gate(&self, session: &SessionId, request_id: &str) -> Result<(u64, bool), String> {
        let snap = self.snapshot(session).map_err(|e| e.to_string())?;
        let pending = snap
            .pending_gates
            .iter()
            .any(|g| g.gate.request_id() == request_id);
        Ok((snap.cursor, pending))
    }

    fn raise<'a>(
        &'a self,
        session: &'a SessionId,
        request_id: &'a str,
        question: QuestionPrompt,
    ) -> Fut<'a, Result<(), String>> {
        Box::pin(async move {
            let gate = GateRequest::Question {
                request_id: request_id.to_string(),
                questions: vec![question],
                owner: GateOwner::default(),
            };
            self.raise_gate_for_turn(session, gate, turn_binding())
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn events<'a>(
        &'a self,
        session: &'a SessionId,
        from: u64,
    ) -> Fut<'a, Result<mpsc::Receiver<GateEvent>, String>> {
        Box::pin(async move {
            let mut stream = self
                .subscribe(session, Some(from))
                .await
                .map_err(|e| e.to_string())?;
            let (tx, rx) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(item) = stream.next().await {
                    let ev = match item {
                        Ok(ev) => translate(ev.cursor, ev.kind),
                        // Lagged or failed: the stream ends here; the watcher resubscribes.
                        Err(StreamEnd::Lagged | StreamEnd::Error(_)) => GateEvent::Lagged,
                    };
                    let stop = matches!(ev, GateEvent::Lagged);
                    if tx.send(ev).await.is_err() || stop {
                        return;
                    }
                }
            });
            Ok(rx)
        })
    }

    fn withdraw<'a>(
        &'a self,
        session: &'a SessionId,
        request_id: &'a str,
        detail: &'static str,
    ) -> Fut<'a, ()> {
        Box::pin(async move {
            let why = End::new(EndCode::CallerGone).gate_reason(detail);
            let _ = self.resolve_gate(session, request_id, why).await;
        })
    }
}

fn translate(cursor: u64, kind: SessionEventKind) -> GateEvent {
    match kind {
        SessionEventKind::Input {
            command: Command::AnswerQuestion { request_id, answer },
            ..
        } => GateEvent::Answered {
            cursor,
            request_id,
            answers: answer.answers.into_values().flatten().collect(),
        },
        SessionEventKind::Agent {
            event: AgentEvent::GateResolved { request_id, reason },
        } => GateEvent::Resolved {
            cursor,
            request_id,
            detail: withdrawn_text(reason.as_ref()),
        },
        SessionEventKind::Exited { .. } | SessionEventKind::Lost { .. } => {
            GateEvent::SessionEnded { cursor }
        }
        _ => GateEvent::Other { cursor },
    }
}

/// One question gate, shared by every call that asks for its request id.
struct Gate {
    gateway: Arc<dyn Gateway>,
    session: SessionId,
    request_id: String,
    /// Set once, by the keeper: the answer, or why there is none. Calls wait on it.
    outcome: watch::Sender<Option<AskUserReply>>,
    /// Calls waiting on `outcome`. Only changed while holding the registry lock, so that "no call
    /// is waiting" and "forget the entry" are decided together.
    waiters: AtomicUsize,
}

/// A call's claim on a gate. Dropping it (the call returned, or its future was dropped with the
/// connection) releases the claim, and forgets the gate if it has an outcome nobody else needs.
struct Waiter {
    gate: Arc<Gate>,
    /// The call received the outcome: it was delivered, so the gate is done with.
    delivered: bool,
}

impl Drop for Waiter {
    fn drop(&mut self) {
        let mut registry = gates();
        if self.gate.waiters.fetch_sub(1, Ordering::Relaxed) == 1 {
            let done = self
                .gate
                .outcome
                .borrow()
                .as_ref()
                .is_some_and(|r| self.delivered || r.cancelled.is_some());
            if done {
                forget(&mut registry, &self.gate);
            }
        }
    }
}

type GateKey = (SessionId, String);

/// The gates of this daemon, by session and request id. An entry leaves here when its outcome has
/// been delivered to a call (see [`ask_through`]), when the agent cancelled the call (see
/// [`cancel_through`]), or when the session withdrew the gate with no call waiting (see [`keep`]).
/// Until then a call re-sent after a dropped connection finds the outcome and is not asked again.
///
/// Limits: an answer that no call collects (the caller went away and never re-sent, or its reply
/// was lost on the wire) keeps its entry until the daemon restarts; it is kept on purpose, so a
/// re-sent call still gets the owner's answer rather than a second question. A reply lost on the
/// wire after delivery is not recoverable: the re-sent call finds no entry and the question is
/// raised again. The turn binding still withdraws any gate whose turn ends.
static GATES: LazyLock<Mutex<HashMap<GateKey, Arc<Gate>>>> = LazyLock::new(Default::default);

fn gates() -> MutexGuard<'static, HashMap<GateKey, Arc<Gate>>> {
    GATES.lock().unwrap_or_else(|e| e.into_inner())
}

/// Follows the session for the gate's answer, for as long as the gate is open. Raises the
/// question first if the gate was not already pending (after the subscription, so the answer
/// cannot be missed).
async fn keep(gate: Arc<Gate>, from: u64, question: Option<QuestionPrompt>) {
    let outcome = watch_gate(&gate, from, question).await;
    let withdrawn = outcome.cancelled.is_some();
    let mut registry = gates();
    gate.outcome.send_if_modified(|s| {
        if s.is_none() {
            *s = Some(outcome);
            true
        } else {
            false
        }
    });
    // A withdrawn gate with no call waiting has nothing left to deliver, so it leaves now: nothing
    // would ever read it. An answer is kept for a re-sent call (see the module limits).
    if withdrawn && gate.waiters.load(Ordering::Relaxed) == 0 {
        forget(&mut registry, &gate);
    }
}

async fn watch_gate(
    gate: &Gate,
    mut from: u64,
    mut question: Option<QuestionPrompt>,
) -> AskUserReply {
    loop {
        let mut events = match gate.gateway.events(&gate.session, from).await {
            Ok(events) => events,
            Err(e) => return AskUserReply::cancelled(format!("the session is gone: {e}")),
        };
        if let Some(q) = question.take() {
            if let Err(e) = gate.gateway.raise(&gate.session, &gate.request_id, q).await {
                return AskUserReply::cancelled(format!("cannot ask the user: {e}"));
            }
        }
        loop {
            match events.recv().await {
                None => return AskUserReply::cancelled("the session was deleted"),
                Some(GateEvent::Lagged) => break,
                Some(ev) => {
                    if let Some(c) = ev.cursor() {
                        from = c;
                    }
                    match ev {
                        GateEvent::Answered {
                            request_id,
                            answers,
                            ..
                        } if request_id == gate.request_id => {
                            return AskUserReply {
                                answers,
                                cancelled: None,
                            };
                        }
                        // The session took the gate down (its turn was interrupted or ended, or
                        // the process ended) or someone else did: the call is over either way.
                        GateEvent::Resolved {
                            request_id, detail, ..
                        } if request_id == gate.request_id => {
                            return AskUserReply::cancelled(detail);
                        }
                        GateEvent::SessionEnded { .. } => {
                            return AskUserReply::cancelled("the session ended before an answer");
                        }
                        _ => {}
                    }
                }
            }
        }
    }
}

/// `ask.user` in production: see [`ask_through`].
pub async fn ask_user(
    manager: &SessionManager,
    r: AskUserRequest,
) -> Result<AskUserReply, MarsadError> {
    ask_through(Arc::new(manager.clone()), r).await
}

/// `ask.user` against `gateway`: joins the gate for the request id, or raises it. Returns when
/// the gate has an answer, or with the reason it has none (a call returning late is told the
/// withdrawal). Only a call that cannot be started at all is an error.
pub async fn ask_through(
    gateway: Arc<dyn Gateway>,
    r: AskUserRequest,
) -> Result<AskUserReply, MarsadError> {
    let AskUserRequest {
        session: session_str,
        request_id,
        mut question,
    } = r;
    let session = SessionId::parse(&session_str)
        .ok_or_else(|| MarsadError::invalid(format!("{session_str:?} is not a session id")))?;
    if request_id.trim().is_empty() || question.question.trim().is_empty() {
        return Err(MarsadError::invalid(
            "a question and a request id are required",
        ));
    }
    if question.id.is_empty() {
        question.id = "answer".into();
    }
    let key = (session.clone(), request_id.clone());
    let gate = {
        let mut registry = gates();
        let gate = match registry.get(&key) {
            Some(gate) => gate.clone(),
            None => {
                let (from, pending) =
                    gateway.snapshot_gate(&session, &request_id).map_err(|_| {
                        MarsadError::NotFound {
                            what: format!("session {session}"),
                        }
                    })?;
                let gate = Arc::new(Gate {
                    gateway: gateway.clone(),
                    session: session.clone(),
                    request_id: request_id.clone(),
                    outcome: watch::channel(None).0,
                    waiters: AtomicUsize::new(0),
                });
                registry.insert(key.clone(), gate.clone());
                let raise = (!pending).then_some(question);
                tokio::spawn(keep(gate.clone(), from, raise));
                gate
            }
        };
        gate.waiters.fetch_add(1, Ordering::Relaxed);
        gate
    };
    let mut waiter = Waiter {
        gate: gate.clone(),
        delivered: false,
    };
    // The keeper sets the outcome when the owner answers or the session withdraws the gate, and
    // until then this call waits: a question has no deadline.
    let mut rx = gate.outcome.subscribe();
    let reply = rx
        .wait_for(Option::is_some)
        .await
        .ok()
        .and_then(|s| (*s).clone());
    waiter.delivered = reply.is_some();
    // Dropping the claim forgets the gate once it is delivered (a call re-sent after this raises
    // it again).
    drop(waiter);
    Ok(reply.unwrap_or_else(|| AskUserReply::cancelled("the question was lost")))
}

/// Drops `gate`'s registry entry, if it is still the entry for its key. The caller holds the
/// registry lock.
fn forget(registry: &mut HashMap<GateKey, Arc<Gate>>, gate: &Arc<Gate>) {
    let key = (gate.session.clone(), gate.request_id.clone());
    if registry.get(&key).is_some_and(|g| Arc::ptr_eq(g, gate)) {
        registry.remove(&key);
    }
}

/// `ask.cancel` in production: see [`cancel_through`].
pub async fn ask_cancel(manager: &SessionManager, r: AskCancelRequest) -> Result<(), MarsadError> {
    cancel_through(Arc::new(manager.clone()), r).await
}

/// `ask.cancel` against `gateway`: the agent cancelled its call, so the gate for the request id
/// is withdrawn if it is still pending, and its registry entry is forgotten (nothing will take
/// the answer). Idempotent: a gate that was answered or is gone is left as it is.
///
/// Limit: a cancel that overtakes its own `ask.user` (both on one connection, handled
/// concurrently) finds no gate yet; the question is then raised and stays open until the turn
/// ends.
pub async fn cancel_through(
    gateway: Arc<dyn Gateway>,
    r: AskCancelRequest,
) -> Result<(), MarsadError> {
    let session = SessionId::parse(&r.session)
        .ok_or_else(|| MarsadError::invalid(format!("{:?} is not a session id", r.session)))?;
    if r.request_id.trim().is_empty() {
        return Err(MarsadError::invalid("a request id is required"));
    }
    gates().remove(&(session.clone(), r.request_id.clone()));
    gateway
        .withdraw(&session, &r.request_id, CALLER_CANCELLED)
        .await;
    Ok(())
}

trait Cancelled {
    fn cancelled(reason: impl Into<String>) -> Self;
}

impl Cancelled for AskUserReply {
    fn cancelled(reason: impl Into<String>) -> Self {
        AskUserReply {
            answers: Vec::new(),
            cancelled: Some(reason.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    const SESSION: &str = "abcdefghijkl";

    /// A session stand-in. The test plays the owner by sending events into the live
    /// subscription, and watches what the gate raised.
    struct Fake {
        pending_at_start: bool,
        feed: Mutex<Option<mpsc::Sender<GateEvent>>>,
        raised: mpsc::UnboundedSender<String>,
        withdrawn: mpsc::UnboundedSender<String>,
    }

    /// The gate requests raised, and the gate withdrawals (by reason), as the session saw them.
    type Seen = mpsc::UnboundedReceiver<String>;

    impl Fake {
        fn new(pending_at_start: bool) -> (Arc<Fake>, Seen, Seen) {
            let (raised, raised_rx) = mpsc::unbounded_channel();
            let (withdrawn, withdrawn_rx) = mpsc::unbounded_channel();
            let fake = Fake {
                pending_at_start,
                feed: Mutex::new(None),
                raised,
                withdrawn,
            };
            (Arc::new(fake), raised_rx, withdrawn_rx)
        }

        /// An event from the session, as the owner's answer or the session's resolution.
        async fn play(&self, ev: GateEvent) {
            let tx = self.feed.lock().unwrap().clone();
            tx.expect("the gate is watching the session")
                .send(ev)
                .await
                .unwrap();
        }
    }

    impl Gateway for Fake {
        fn withdraw<'a>(
            &'a self,
            _: &'a SessionId,
            request_id: &'a str,
            detail: &'static str,
        ) -> Fut<'a, ()> {
            Box::pin(async move {
                let _ = self.withdrawn.send(detail.to_string());
                // The session reports a withdrawal as a resolution, as the real one does.
                let tx = self.feed.lock().unwrap().clone();
                if let Some(tx) = tx {
                    let _ = tx
                        .send(GateEvent::Resolved {
                            cursor: 99,
                            request_id: request_id.to_string(),
                            detail: detail.to_string(),
                        })
                        .await;
                }
            })
        }

        fn snapshot_gate(&self, _: &SessionId, _: &str) -> Result<(u64, bool), String> {
            Ok((7, self.pending_at_start))
        }

        fn raise<'a>(
            &'a self,
            _: &'a SessionId,
            request_id: &'a str,
            _: QuestionPrompt,
        ) -> Fut<'a, Result<(), String>> {
            Box::pin(async move {
                let _ = self.raised.send(request_id.to_string());
                Ok(())
            })
        }

        fn events<'a>(
            &'a self,
            _: &'a SessionId,
            _from: u64,
        ) -> Fut<'a, Result<mpsc::Receiver<GateEvent>, String>> {
            Box::pin(async move {
                let (tx, rx) = mpsc::channel(16);
                *self.feed.lock().unwrap() = Some(tx);
                Ok(rx)
            })
        }
    }

    fn request(request_id: &str) -> AskUserRequest {
        AskUserRequest {
            session: SESSION.into(),
            request_id: request_id.into(),
            question: QuestionPrompt {
                id: "answer".into(),
                question: "Which database?".into(),
                header: String::new(),
                multi_select: false,
                allow_other: false,
                options: Vec::new(),
                secret: false,
            },
        }
    }

    /// The owner answers while the MCP caller is gone (its connection dropped and it has not
    /// re-sent yet). The re-sent call, with the same request id, gets that answer, and the
    /// question is not raised a second time.
    #[tokio::test]
    async fn a_dropped_caller_re_attaches_to_its_gate_and_gets_the_owners_answer() {
        let (fake, mut raised, _) = Fake::new(false);
        let gw: Arc<dyn Gateway> = fake.clone();
        let first = tokio::spawn(ask_through(gw.clone(), request("ask-reattach")));
        assert_eq!(raised.recv().await.as_deref(), Some("ask-reattach"));
        first.abort();
        let _ = first.await;

        fake.play(GateEvent::Answered {
            cursor: 8,
            request_id: "ask-reattach".into(),
            answers: vec!["postgres".into()],
        })
        .await;
        let reply = ask_through(gw, request("ask-reattach"))
            .await
            .expect("the re-sent call is accepted");
        assert_eq!(reply.answers, ["postgres"]);
        assert!(reply.cancelled.is_none());
        assert!(
            raised.try_recv().is_err(),
            "the re-sent call must join the gate, not raise the question again"
        );
    }

    /// A gate outlives its caller, and has no deadline. With no call waiting, the gate stays
    /// open however long the owner takes: a call re-sent 25 hours later still waits on it, and
    /// is answered when the owner answers, without a second question.
    #[tokio::test(start_paused = true)]
    async fn an_unclaimed_gate_stays_open_until_answered() {
        let (fake, mut raised, _) = Fake::new(false);
        let gw: Arc<dyn Gateway> = fake.clone();
        let first = tokio::spawn(ask_through(gw.clone(), request("ask-unclaimed")));
        assert_eq!(raised.recv().await.as_deref(), Some("ask-unclaimed"));
        // The caller goes away, and the owner does not answer for 25 hours.
        first.abort();
        let _ = first.await;
        tokio::time::advance(Duration::from_secs(25 * 3600)).await;

        let resent = tokio::spawn(ask_through(gw.clone(), request("ask-unclaimed")));
        // Let every task that woke at the advance run before looking at the re-sent call.
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(
            !resent.is_finished(),
            "the gate was closed while nothing waited for it"
        );

        fake.play(GateEvent::Answered {
            cursor: 8,
            request_id: "ask-unclaimed".into(),
            answers: vec!["sqlite".into()],
        })
        .await;
        let reply = resent.await.unwrap().expect("the re-sent call is accepted");
        assert_eq!(reply.answers, ["sqlite"]);
        assert!(raised.try_recv().is_err(), "the question was raised again");
    }

    fn registered(session: &str, request_id: &str) -> bool {
        let key = (SessionId::parse(session).unwrap(), request_id.to_string());
        gates().contains_key(&key)
    }

    /// The agent cancels its call: the pending gate is withdrawn with the cancel's reason, and
    /// nothing is left in the registry for it.
    #[tokio::test]
    async fn a_cancelled_question_is_withdrawn_and_forgotten() {
        let (fake, mut raised, mut withdrawn) = Fake::new(false);
        let gw: Arc<dyn Gateway> = fake.clone();
        let call = tokio::spawn(ask_through(gw.clone(), request("ask-cancel")));
        assert_eq!(raised.recv().await.as_deref(), Some("ask-cancel"));
        assert!(registered(SESSION, "ask-cancel"));

        cancel_through(
            gw,
            AskCancelRequest {
                session: SESSION.into(),
                request_id: "ask-cancel".into(),
            },
        )
        .await
        .expect("the cancel is accepted");
        assert_eq!(withdrawn.recv().await.as_deref(), Some(CALLER_CANCELLED));
        assert!(
            !registered(SESSION, "ask-cancel"),
            "the entry outlived its gate"
        );
        // The caller is not waiting on a question that was withdrawn for its own cancel.
        call.abort();
    }

    /// Cancelling a question nobody holds is accepted and changes nothing else.
    #[tokio::test]
    async fn cancelling_an_unknown_question_is_harmless() {
        let (fake, _raised, mut withdrawn) = Fake::new(false);
        let gw: Arc<dyn Gateway> = fake.clone();
        cancel_through(
            gw,
            AskCancelRequest {
                session: SESSION.into(),
                request_id: "ask-never-raised".into(),
            },
        )
        .await
        .expect("accepted");
        // The session was still asked to withdraw it (a replayed gate may be pending).
        assert_eq!(withdrawn.recv().await.as_deref(), Some(CALLER_CANCELLED));
        assert!(!registered(SESSION, "ask-never-raised"));
    }

    /// The caller is gone and nothing waits on the gate when the session withdraws it: the entry
    /// is forgotten at the withdrawal, not kept for a call that may never come.
    #[tokio::test]
    async fn resolved_gate_without_waiters_is_forgotten() {
        let (fake, mut raised, _) = Fake::new(false);
        let gw: Arc<dyn Gateway> = fake.clone();
        let call = tokio::spawn(ask_through(gw.clone(), request("ask-resolved")));
        assert_eq!(raised.recv().await.as_deref(), Some("ask-resolved"));
        // The caller goes away before any answer.
        call.abort();
        let _ = call.await;
        assert!(
            registered(SESSION, "ask-resolved"),
            "an open gate must stay registered while its caller is gone"
        );

        // The session resolves the gate (for example the turn ended) with nobody waiting.
        fake.play(GateEvent::Resolved {
            cursor: 9,
            request_id: "ask-resolved".into(),
            detail: "the turn ended".into(),
        })
        .await;
        for _ in 0..200 {
            if !registered(SESSION, "ask-resolved") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            !registered(SESSION, "ask-resolved"),
            "a resolved gate with no waiting call is still registered"
        );
    }

    /// Once the answer is delivered to a call, the registry forgets the gate. A call re-sent
    /// after that is a new question: the documented limit of delivery-based removal.
    #[tokio::test]
    async fn a_delivered_answer_leaves_the_registry() {
        let (fake, mut raised, _) = Fake::new(false);
        let gw: Arc<dyn Gateway> = fake.clone();
        let call = tokio::spawn(ask_through(gw.clone(), request("ask-delivered")));
        assert_eq!(raised.recv().await.as_deref(), Some("ask-delivered"));
        fake.play(GateEvent::Answered {
            cursor: 8,
            request_id: "ask-delivered".into(),
            answers: vec!["yes".into()],
        })
        .await;
        let reply = call.await.unwrap().expect("accepted");
        assert_eq!(reply.answers, ["yes"]);
        assert!(
            !registered(SESSION, "ask-delivered"),
            "delivered, yet still registered"
        );

        let again = tokio::spawn(ask_through(gw, request("ask-delivered")));
        assert_eq!(
            raised.recv().await.as_deref(),
            Some("ask-delivered"),
            "a call after delivery raises the question again"
        );
        again.abort();
    }
}
