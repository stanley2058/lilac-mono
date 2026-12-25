//! The checks of a workspace's registrations, one for each, so that the checker that owns the file
//! of a registration judges it with types it already has.

use crate::cx::{Cx, Fallible};
use crate::model::{Finding, Workspace};
use crate::ts::Map;

pub struct RegistrationCheck {
    module: &'static str,
    /// Whether its failure is reported together with those of the other checks that say so.
    joins_failures: bool,
    judge: Box<dyn Fn(&mut Cx) -> Fallible + Send + Sync>,
}

pub type Outcome = Fallible<Vec<Finding>>;

impl RegistrationCheck {
    pub fn judge(&self, cx: &mut Cx) -> Outcome {
        (self.judge)(cx)?;
        Ok(std::mem::take(&mut cx.findings))
    }
}

/// Checks in the order in which their findings and failures are reported.
#[derive(Default)]
struct Checks(Vec<RegistrationCheck>);

impl Checks {
    fn add<R: Sync>(
        &mut self,
        registrations: &'static [R],
        module: fn(&R) -> &str,
        judge: fn(&mut Cx, &'static R) -> Fallible,
    ) {
        for registration in registrations {
            self.0.push(RegistrationCheck {
                module: module(registration),
                joins_failures: false,
                judge: Box::new(move |cx| judge(cx, registration)),
            });
        }
    }

    fn join_failures_since(&mut self, start: usize) {
        for check in &mut self.0[start..] {
            check.joins_failures = true;
        }
    }
}

pub fn registration_checks(ws: &'static Workspace) -> Vec<RegistrationCheck> {
    let mut checks = Checks::default();
    checks.add(
        &ws.open_protocol_adapters,
        |adapter| &adapter.identity.module,
        |cx, adapter| cx.assert_open_protocol_adapter_resolves(&adapter.identity),
    );
    checks.add(
        &ws.operational_result_apis,
        |api| &api.module,
        |cx, api| cx.assert_operational_result_api_resolves(api),
    );
    checks.add(
        &ws.compatibility_outputs,
        |output| output.sink.local().map_or("", |identity| &identity.module),
        |cx, output| cx.assert_compatibility_output_resolves(&output.sink),
    );
    let start = checks.0.len();
    checks.add(
        &ws.exception_adapters,
        |adapter| &adapter.identity.module,
        |cx, adapter| cx.assert_exception_adapter_resolves(adapter),
    );
    checks.join_failures_since(start);
    checks.add(
        std::slice::from_ref(ws),
        |_| "",
        |cx, _| cx.assert_final_exception_adapters_resolve(),
    );
    checks.add(
        &ws.event_delivery_consumers,
        |consumer| &consumer.identity.module,
        |cx, consumer| cx.assert_event_delivery_consumer_resolves(consumer),
    );
    add_infrastructure_checks(ws, &mut checks);
    add_unknown_owner_checks(ws, &mut checks);
    checks.0
}

/// These registrations only remove findings, so no rule notices when their symbol is gone.
fn add_unknown_owner_checks(ws: &'static Workspace, checks: &mut Checks) {
    let start = checks.0.len();
    checks.add(
        &ws.boundary_decoders,
        |decoder| &decoder.identity.module,
        |cx, decoder| cx.assert_unknown_owner_resolves("Boundary decoder", &decoder.identity),
    );
    checks.add(
        &ws.opaque_unknown,
        |opaque| &opaque.identity.module,
        |cx, opaque| cx.assert_unknown_owner_resolves("Opaque unknown", &opaque.identity),
    );
    checks.add(
        &ws.capability_predicates,
        |predicate| &predicate.identity.module,
        |cx, predicate| {
            cx.assert_unknown_owner_resolves("Capability predicate", &predicate.identity)
        },
    );
    checks.join_failures_since(start);
}

fn add_infrastructure_checks(ws: &'static Workspace, checks: &mut Checks) {
    checks.add(
        &ws.event_codec_registries,
        |registry| &registry.identity.module,
        |cx, registry| {
            cx.where_rule_covers(
                "complete-event-codec-registry",
                &registry.identity.module,
                |cx| cx.analyze_event_codec_registry(registry),
            )
        },
    );
    checks.add(
        &ws.tool_codec_registries,
        |registry| &registry.identity.module,
        |cx, registry| {
            cx.where_rule_covers(
                "complete-tool-codec-registry",
                &registry.identity.module,
                |cx| cx.analyze_tool_codec_registry(registry),
            )
        },
    );
    checks.add(
        &ws.result_decoders,
        |decoder| &decoder.identity.module,
        |cx, decoder| {
            cx.where_rule_covers("result-decoder-contract", &decoder.identity.module, |cx| {
                cx.analyze_result_decoder(decoder)
            })
        },
    );
    checks.add(
        &ws.unknown_free_modules,
        |registration| &registration.module,
        |cx, registration| {
            cx.where_rule_covers("unknown-free-module", &registration.module, |cx| {
                cx.analyze_unknown_free_module(registration)
            })
        },
    );
    checks.add(
        &ws.persisted_codecs,
        |codec| &codec.identity.module,
        |cx, codec| {
            let module = &codec.identity.module;
            let covered = cx.rule_applies("architecture/persisted-codec-contract", module)
                || cx.rule_applies("architecture/persisted-codec-fixture-catalog", module);
            if !covered {
                return Ok(());
            }
            cx.analyze_persisted_codec(codec)
        },
    );
    checks.add(
        &ws.persisted_store_consumers,
        |consumer| &consumer.identity.module,
        |cx, consumer| {
            cx.where_rule_covers(
                "persisted-codec-contract",
                &consumer.identity.module,
                |cx| cx.analyze_persisted_store_consumer(consumer),
            )
        },
    );
    checks.add(
        &ws.sqlite_transaction_adapters,
        |adapter| &adapter.identity.module,
        |cx, adapter| {
            cx.where_rule_covers(
                "sqlite-transaction-adapter-contract",
                &adapter.identity.module,
                |cx| cx.analyze_sqlite_transaction_adapter(adapter),
            )
        },
    );
    checks.add(
        &ws.sqlite_transaction_consumers,
        |consumer| &consumer.identity.module,
        |cx, consumer| {
            cx.where_rule_covers(
                "sqlite-transaction-consumer",
                &consumer.identity.module,
                |cx| cx.analyze_sqlite_transaction_consumer(consumer),
            )
        },
    );
    checks.add(
        &ws.raw_event_message_boundaries,
        |boundary| &boundary.identity.module,
        |cx, boundary| {
            cx.where_rule_covers(
                "raw-event-message-boundary",
                &boundary.identity.module,
                |cx| cx.analyze_raw_event_message_boundary(boundary),
            )
        },
    );
    checks.add(
        &ws.event_delivery_apis,
        |api| &api.identity.module,
        |cx, api| {
            cx.where_rule_covers("event-handler-result", &api.identity.module, |cx| {
                cx.analyze_event_delivery_handler(api)
            })?;
            cx.where_rule_covers(
                "event-delivery-policy-exhaustiveness",
                &api.delivery_policy.module,
                |cx| cx.analyze_event_delivery_policy(api),
            )
        },
    );
}

/// A check whose module is not in the program goes to the first file.
pub fn checks_by_file(checks: &[RegistrationCheck], modules: &[&str]) -> Vec<Vec<usize>> {
    let files: Map<&str, usize> = modules
        .iter()
        .enumerate()
        .map(|(index, module)| (*module, index))
        .collect();
    let mut assigned = vec![Vec::new(); modules.len()];
    for (position, check) in checks.iter().enumerate() {
        let file = files.get(check.module).copied().unwrap_or(0);
        assigned[file].push(position);
    }
    assigned
}

pub fn settle<'c>(outcomes: impl Iterator<Item = (&'c RegistrationCheck, Outcome)>) -> Outcome {
    let mut findings = Vec::new();
    let mut joined: Vec<String> = Vec::new();
    for (check, outcome) in outcomes {
        if !joined.is_empty() && !check.joins_failures {
            break;
        }
        match outcome {
            Ok(found) => findings.extend(found),
            Err(failure) if check.joins_failures => joined.push(failure),
            Err(failure) => return Err(failure),
        }
    }
    if joined.is_empty() {
        return Ok(findings);
    }
    Err(joined.join("\n"))
}
