//! Rules about calls: decoders, `better-result` members, wire outputs and logs.

use crate::cx::Cx;
use crate::driver::ActiveRules;
use crate::identity::{finding, identity_owns};
pub use crate::registry::function_return_expressions as handler_return_expressions;
use crate::ts::*;
use crate::types::{BETTER_RESULT, ERR, signature_is_default_library, signature_name};

pub static ZOD_PARSE_MEMBERS: [&str; 4] = ["parse", "parseAsync", "safeParse", "safeParseAsync"];
pub static UNSAFE_RESULT_MEMBERS: [&str; 3] = ["deserializeUnsafe", "serializeUnsafe", "unwrap"];
pub static RESULT_CAPTURE_MEMBERS: [&str; 2] = ["try", "tryPromise"];

const BRANCHING: &str = "architecture/no-manual-result-branching";
const WIRE_LEAK: &str = "architecture/no-result-wire-leak";
const ERROR_LOG: &str = "architecture/no-unredacted-tagged-error-log";

pub fn call_receiver(call: Node) -> Option<Node> {
    let called = call.inner();
    (is_property_access_expression(called) || is_element_access_expression(called))
        .then(|| called.inner())
}

/// A call and what it resolves to.
struct ResolvedCall {
    node: Node,
    signature: Signature,
    package: Option<&'static str>,
    member: Option<&'static str>,
}

impl ResolvedCall {
    /// The called member, when this package declares it.
    fn member_of(&self, package: &str) -> Option<&'static str> {
        self.member.filter(|_| self.package == Some(package))
    }

    fn is_stringify(&self) -> bool {
        self.member == Some("stringify") && signature_is_default_library(self.signature)
    }
}

impl Cx<'_> {
    pub fn analyze_call(&mut self, node: Node, active_rules: &ActiveRules) {
        let signature = self.resolved_signature(node);
        let call = ResolvedCall {
            node,
            signature,
            package: self.package_for_signature(signature),
            member: signature_name(signature),
        };
        if active_rules.has("architecture/no-result-err-in-sqlite-callback")
            && call.member_of("bun:sqlite") == Some("transaction")
        {
            self.analyze_sqlite_transaction_callback(node);
        }
        if active_rules.has("architecture/no-unregistered-decoder") {
            self.analyze_decoder_call(&call);
        }
        if active_rules.has("architecture/no-production-unwrap") {
            self.analyze_unsafe_extraction(&call);
        }
        if active_rules.has(BRANCHING) {
            self.analyze_branch_test(node);
        }
        let handlers = self.result_match_handlers_argument(node, signature);
        if let Some(handlers) = handlers {
            self.analyze_match_handlers(node, handlers, active_rules);
        }
        if active_rules.has("architecture/no-unmapped-result-capture") {
            self.analyze_result_capture(&call);
        }
        if active_rules.has("architecture/registered-panic-site") {
            self.analyze_panic_call(&call);
        }
        if active_rules.has(WIRE_LEAK) {
            self.analyze_wire_output(&call);
        }
        if active_rules.has(ERROR_LOG) {
            self.analyze_error_log(&call);
        }
    }

    /// Reports a driver callback that can settle with an `Err`, which commits the transaction.
    fn analyze_sqlite_transaction_callback(&mut self, node: Node) {
        let Some(&expression) = node.arguments().first() else {
            return;
        };
        if is_spread_element(expression) {
            return;
        }
        let err_call = self
            .callable_expression_declaration(expression, &mut Set::default())
            .and_then(|callback| self.result_err_call(callback, callback));
        if err_call.is_none() && !self.callback_returns_err(expression) {
            return;
        }
        self.report(
            "architecture/no-result-err-in-sqlite-callback",
            err_call.unwrap_or(expression),
            "Raw bun:sqlite transaction callback can produce a better-result Err without forcing rollback.",
            "Return a plain value from the raw driver callback and throw only the registered private rollback sentinel inside the SQLite Result adapter.",
        );
    }

    fn callback_returns_err(&mut self, callback: Node) -> bool {
        let callback_type = self.type_at(callback);
        let Some(&signature) = self.call_signatures(callback_type).first() else {
            return false;
        };
        let returned = self.return_type(signature);
        self.type_contains_better_result_named(returned, ERR, callback)
    }

    /// The first `Result.err` call in a callback, outside the functions nested in it.
    fn result_err_call(&mut self, node: Node, callback: Node) -> Option<Node> {
        if node != callback && is_function_like(node) {
            return None;
        }
        if is_call_expression(node) {
            let signature = self.resolved_signature(node);
            if self.signature_comes_from(signature, BETTER_RESULT)
                && signature_name(signature) == Some("err")
            {
                return Some(node);
            }
        }
        let mut found = None;
        any_child(node, |child| {
            found = self.result_err_call(child, callback);
            found.is_some()
        });
        found
    }

    fn analyze_decoder_call(&mut self, call: &ResolvedCall) {
        let Some(member) = call
            .member_of("zod")
            .filter(|member| ZOD_PARSE_MEMBERS.contains(member))
        else {
            return;
        };
        let owner = self.identity(call.node);
        let workspace = self.ws;
        let boundaries = workspace
            .boundary_decoders
            .iter()
            .map(|item| &item.identity);
        let results = workspace.result_decoders.iter().map(|item| &item.identity);
        if boundaries
            .chain(results)
            .any(|decoder| identity_owns(decoder, owner))
        {
            return;
        }
        self.report(
            "architecture/no-unregistered-decoder",
            call.node,
            format!(
                "Zod {member} is owned by unregistered symbol {}.",
                owner.symbol_path
            ),
            "Move validation to a registered boundary decoder, projection, or persistence codec.",
        );
    }

    fn analyze_unsafe_extraction(&mut self, call: &ResolvedCall) {
        let Some(member) = call
            .member_of(BETTER_RESULT)
            .filter(|member| UNSAFE_RESULT_MEMBERS.contains(member))
        else {
            return;
        };
        self.report(
            "architecture/no-production-unwrap",
            call.node,
            format!("better-result {member} performs unsafe Result extraction."),
            "Compose with Result.match, Result.gen, unwrapOr, or map at the owning policy boundary.",
        );
    }

    fn analyze_branch_test(&mut self, node: Node) {
        let Some(member) = self.invoked_better_result_branch_member(node) else {
            return;
        };
        if member == "isErr" && self.is_immutable_local_result_err_guard(node) {
            return;
        }
        self.report(
            BRANCHING,
            node,
            format!("better-result {member} manually discriminates a Result branch."),
            "Compose with Result.match, Result.gen, map, mapError, andThen, or tryRecover instead.",
        );
    }

    fn analyze_match_handlers(&mut self, node: Node, handlers: Node, active_rules: &ActiveRules) {
        if active_rules.has("architecture/no-nested-result-continuation")
            && self.selects_result_continuation(handlers)
            && self.enclosing_result_continuation_match(node).is_some()
        {
            self.report(
                "architecture/no-nested-result-continuation",
                node,
                "better-result match selects a continuation inside another match continuation.",
                "Settle the outer Result first with Result.gen or an `if (result.isErr())` guard, then continue at the function's base indentation.",
            );
        }
        if active_rules.has(BRANCHING) && self.reconstructs_result_branch_envelopes(handlers) {
            self.report(
                BRANCHING,
                node,
                "better-result match reconstructs both Result branch envelopes.",
                "Return a domain projection, or use Result.codec when a serialized Result envelope is required.",
            );
        }
    }

    fn analyze_result_capture(&mut self, call: &ResolvedCall) {
        let Some(member) = call
            .member_of(BETTER_RESULT)
            .filter(|member| RESULT_CAPTURE_MEMBERS.contains(member))
        else {
            return;
        };
        self.analyze_mapped_result_capture(call.node, member);
        let result = self.type_at(call.node);
        if self.type_contains_unhandled_exception(result, call.node) {
            self.report(
                "architecture/no-unmapped-result-capture",
                call.node,
                format!("Result.{member} exposes UnhandledException."),
                "Use the object overload and map the caught cause to a specific domain-owned error.",
            );
        }
    }

    fn analyze_panic_call(&mut self, call: &ResolvedCall) {
        if call.member_of(BETTER_RESULT) != Some("panic") {
            return;
        }
        let finding = finding(
            self,
            "architecture/registered-panic-site",
            call.node,
            "Panic callsite is not registered as a hard invariant.".to_owned(),
            "Register this exact fingerprint with an invariant reason, or return a typed expected error.".to_owned(),
        );
        let sites = &self.ws.panic_sites;
        if !sites
            .iter()
            .any(|site| site.fingerprint == finding.fingerprint)
        {
            self.findings.push(finding);
        }
    }

    fn analyze_wire_output(&mut self, call: &ResolvedCall) {
        if call.is_stringify()
            && let Some(&serialized) = call.node.arguments().first()
        {
            let serialized_type = self.type_at(serialized);
            if self.type_contains_result(serialized_type, serialized) {
                self.report(
                    WIRE_LEAK,
                    serialized,
                    "JSON.stringify would serialize a Result object instead of an existing wire representation.",
                    "Use Result.match to serialize an explicit compatibility payload.",
                );
            }
        }
        let workspace = self.ws;
        let Some(output) = workspace
            .compatibility_outputs
            .iter()
            .find(|output| self.output_identity_matches(&output.sink, call.signature))
        else {
            return;
        };
        for &argument in call.node.arguments() {
            let argument_type = self.type_at(argument);
            if !self.type_contains_better_result(argument_type, argument) {
                continue;
            }
            self.report(
                WIRE_LEAK,
                argument,
                format!(
                    "better-result value is passed directly to registered {} output {}.",
                    output.category,
                    output.sink.export_name()
                ),
                "Map Result or TaggedError to the existing wire representation before crossing this boundary.",
            );
        }
    }

    fn analyze_error_log(&mut self, call: &ResolvedCall) {
        if call.is_stringify() {
            self.analyze_serialized_error(call.node);
        } else if call.member == Some("toJSON") {
            self.analyze_error_serializer(call.node);
        }
        let workspace = self.ws;
        let Some(logger) = workspace
            .structured_loggers
            .iter()
            .find(|logger| self.output_identity_matches(&logger.sink, call.signature))
        else {
            return;
        };
        for &argument in call.node.arguments() {
            if !self.contains_unformatted_tagged_error(argument) {
                continue;
            }
            self.report(
                ERROR_LOG,
                argument,
                format!(
                    "TaggedError is passed directly to structured logger {}.",
                    logger.sink.export_name()
                ),
                "Pass the redacting formatter formatTaggedErrorForLog(error) output and omit manual TaggedError fields.",
            );
        }
    }

    fn analyze_serialized_error(&mut self, node: Node) {
        let Some(&value) = node.arguments().first() else {
            return;
        };
        if self.contains_unformatted_tagged_error(value) {
            self.report(
                ERROR_LOG,
                value,
                "JSON.stringify receives data manually derived from a TaggedError and may expose its cause or message.",
                "Pass the redacting formatter formatTaggedErrorForLog(error) output to JSON.stringify instead.",
            );
        }
    }

    fn analyze_error_serializer(&mut self, node: Node) {
        let Some(receiver) = call_receiver(node) else {
            return;
        };
        let receiver_type = self.type_at(receiver);
        if self.type_contains_tagged_error(receiver_type, receiver) {
            self.report(
                ERROR_LOG,
                node,
                "Direct TaggedError.toJSON() exposes the external cause.",
                "Use the approved redacting TaggedError formatter and log only its safe fields.",
            );
        }
    }
}
