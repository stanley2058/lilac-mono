//! Judges one workspace: three passes over its production files, each with one thread per checker.

use std::sync::{Arc, Mutex, OnceLock};

use tsrs_compiler::Context;

use crate::cx::{Cx, Facts, Fallible, ResultBoundaries, Shared};
use crate::disk::WorkspaceDisk;
use crate::host::ParsedFiles;
use crate::load::{CriticalImports, blocking_diagnostics, fail_on_diagnostics, load_program};
use crate::model::{Analysis, Finding, Policy};
use crate::paths::ProductionFiles;
use crate::registrations;
use crate::registry::{fixture_modules, production_modules};
use crate::ts::*;
use crate::types::alias_expanded_names;

pub struct ActiveRules(Set<&'static str>);

impl ActiveRules {
    fn of(cx: &Cx, module: &str) -> Self {
        let rules: &'static [String] = &cx.shared.policy.architecture_rules;
        let active = rules
            .iter()
            .map(String::as_str)
            .filter(|rule| cx.rule_applies(rule, module));
        Self(active.collect())
    }

    pub fn has(&self, rule: &str) -> bool {
        debug_assert!(rule.starts_with("architecture/"));
        self.0.contains(rule)
    }
}

struct Passes {
    shared: &'static Shared,
    facts: Mutex<Map<usize, Facts>>,
}

impl Passes {
    /// Answers in program order. Facts follow their checker from pass to pass.
    fn run<T: Default + Send>(
        &self,
        work: impl Fn(&mut Cx, usize, SourceFile) -> T + Sync,
    ) -> Vec<T> {
        let files = &self.shared.files;
        let answers: Vec<Mutex<T>> = files.iter().map(|_| Mutex::default()).collect();
        self.shared.program.for_each_checker_group(
            &Context::default(),
            files,
            |checker, index, file| {
                let answer = self.with_checker(checker, |cx| work(cx, index, file));
                *answers[index].lock().expect("no pass panicked") = answer;
            },
        );
        answers
            .into_iter()
            .map(|answer| answer.into_inner().expect("no pass panicked"))
            .collect()
    }

    fn with_checker<T>(&self, checker: &mut Checker, work: impl FnOnce(&mut Cx) -> T) -> T {
        let shared = self.shared;
        let key = std::ptr::from_ref::<Checker>(checker) as usize;
        let facts = self
            .facts
            .lock()
            .expect("no pass panicked")
            .remove(&key)
            .unwrap_or_default();
        let mut cx = Cx {
            c: checker,
            shared,
            ws: &shared.analysis.workspace,
            root: shared.root,
            package_roots: &shared.analysis.package_roots,
            facts,
            findings: Vec::new(),
        };
        let answer = work(&mut cx);
        let facts = std::mem::take(&mut cx.facts);
        self.facts
            .lock()
            .expect("no pass panicked")
            .insert(key, facts);
        answer
    }
}

#[derive(Default)]
struct Survey {
    unresolved: Vec<tsrs_core::P<tsrs_ast::Diagnostic>>,
    boundaries: ResultBoundaries,
    classifier_calls: Vec<Node>,
}

/// Registrations fail before calls, and calls before rules.
#[derive(Default)]
struct Judgement {
    registrations: Vec<(usize, registrations::Outcome)>,
    persistence: Option<String>,
    event_delivery: Option<String>,
    findings: Vec<Finding>,
}

pub fn analyze_workspace(
    repository_root: &str,
    policy: &'static Policy,
    analysis: &'static Analysis,
    parsed_files: &'static ParsedFiles,
    disk: &Arc<WorkspaceDisk>,
    checkers: impl Fn(usize) -> usize,
) -> Fallible<Vec<Finding>> {
    let workspace = &analysis.workspace;
    let production = ProductionFiles::new(&policy.production_file_exclusions)?;
    let loaded = load_program(
        repository_root,
        workspace,
        &production,
        parsed_files,
        disk,
        checkers,
    )?;
    let modules = production_modules(loaded.program, &production, loaded.root);
    let mut diagnostics = blocking_diagnostics(&loaded, &production);
    let shared: &'static Shared = Box::leak(Box::new(Shared {
        policy,
        analysis,
        root: loaded.root,
        program: loaded.program,
        production,
        files: modules.iter().map(|(_, file)| *file).collect(),
        file_modules: modules.iter().map(|(module, _)| module.clone()).collect(),
        modules: modules.into_iter().collect(),
        fixture_modules: fixture_modules(loaded.program, workspace, loaded.root),
        callbacks: OnceLock::new(),
        classifiers: OnceLock::new(),
    }));
    let passes = Passes {
        shared,
        facts: Mutex::default(),
    };

    let imports = CriticalImports::new(workspace);
    let finds_boundaries = shared
        .modules
        .keys()
        .any(|module| reads_result_boundaries(shared, module));
    let surveys = passes.run(|cx, _, file| {
        let mut survey = Survey {
            unresolved: imports.unresolved(cx, file),
            ..Survey::default()
        };
        if finds_boundaries {
            cx.survey_result_boundaries(file, &mut survey.boundaries, &mut survey.classifier_calls);
        }
        survey
    });
    diagnostics.extend(
        surveys
            .iter()
            .flat_map(|survey| survey.unresolved.iter().copied()),
    );
    fail_on_diagnostics(workspace, shared.root, &diagnostics)?;

    install_result_boundaries(&passes, surveys);
    judge(&passes)
}

fn reads_result_boundaries(shared: &Shared, module: &str) -> bool {
    let zones = &shared.analysis.workspace.rule_zones;
    [
        "architecture/no-domain-unknown",
        "architecture/no-unknown-member-read",
    ]
    .into_iter()
    .filter_map(|rule| zones.get(rule))
    .flatten()
    .any(|zone| crate::paths::matches_pattern(module, &zone.include))
}

/// A classifier parameter owns its unknown input only when every call passes a captured failure.
fn install_result_boundaries(passes: &Passes, surveys: Vec<Survey>) {
    let mut callbacks = ResultBoundaries::default();
    let mut calls: Vec<Vec<Node>> = Vec::new();
    for survey in surveys {
        callbacks
            .catch_mappers
            .extend(survey.boundaries.catch_mappers);
        callbacks
            .match_handlers
            .extend(survey.boundaries.match_handlers);
        calls.push(survey.classifier_calls);
    }
    let _ = passes.shared.callbacks.set(callbacks);
    let uses = passes.run(|cx, index, _| cx.judge_classifier_calls(&calls[index]));
    let mut safe: Set<Node> = Set::default();
    let mut unsafe_uses: Set<Node> = Set::default();
    for (parameter, owns_unknown) in uses.into_iter().flatten() {
        let group = if owns_unknown {
            &mut safe
        } else {
            &mut unsafe_uses
        };
        group.insert(parameter);
    }
    safe.retain(|parameter| !unsafe_uses.contains(parameter));
    let _ = passes.shared.classifiers.set(safe);
}

fn judge(passes: &Passes) -> Fallible<Vec<Finding>> {
    let shared = passes.shared;
    let checks = registrations::registration_checks(&shared.analysis.workspace);
    if shared.files.is_empty() {
        let mut checker = shared.program.get_type_checker(&Context::default());
        return passes.with_checker(&mut checker, |cx| {
            let judged = checks.iter().map(|check| (check, check.judge(cx)));
            registrations::settle(judged)
        });
    }
    let modules: Vec<&str> = shared.file_modules.iter().map(String::as_str).collect();
    let assigned = registrations::checks_by_file(&checks, &modules);
    let mut judgements = passes.run(|cx, index, file| Judgement {
        registrations: assigned[index]
            .iter()
            .map(|&position| (position, checks[position].judge(cx)))
            .collect(),
        persistence: cx.assert_persistence_calls_registered(file).err(),
        event_delivery: cx.assert_event_delivery_calls_registered(file).err(),
        findings: judge_file(cx, file),
    });
    let mut judged: Vec<_> = judgements
        .iter_mut()
        .flat_map(|judgement| std::mem::take(&mut judgement.registrations))
        .collect();
    judged.sort_unstable_by_key(|(position, _)| *position);
    let mut findings = registrations::settle(
        judged
            .into_iter()
            .map(|(position, outcome)| (&checks[position], outcome)),
    )?;
    let persistence = judgements
        .iter_mut()
        .find_map(|judgement| judgement.persistence.take());
    let event_delivery = judgements
        .iter_mut()
        .find_map(|judgement| judgement.event_delivery.take());
    if let Some(error) = persistence.or(event_delivery) {
        return Err(error);
    }
    findings.extend(
        judgements
            .into_iter()
            .flat_map(|judgement| judgement.findings),
    );
    Ok(merge_findings(findings))
}

/// Keeps one finding per rule and node: the place of the first and the content of the last.
fn merge_findings(findings: Vec<Finding>) -> Vec<Finding> {
    let mut positions: Map<(String, String, (u32, u32)), usize> = Map::default();
    let mut merged: Vec<Finding> = Vec::new();
    for finding in findings {
        let site = (
            finding.rule.clone(),
            finding.location.file.clone(),
            finding.span,
        );
        if let Some(&index) = positions.get(&site) {
            merged[index] = finding;
            continue;
        }
        positions.insert(site, merged.len());
        merged.push(finding);
    }
    merged
}

fn judge_file(cx: &mut Cx, file: SourceFile) -> Vec<Finding> {
    let module = cx.module_of(file);
    let active = ActiveRules::of(cx, &module);
    if active.has("architecture/no-deprecated") {
        cx.analyze_deprecated_references(file);
    }
    if active.has("architecture/no-repeated-result-match") {
        cx.analyze_repeated_result_matches(file);
    }
    let visitor = FileVisitor::new(cx, file, active);
    each_written_node(file.node(), &mut |node| visitor.visit(cx, node));
    std::mem::take(&mut cx.findings)
}

struct FileVisitor {
    call_names: Set<&'static str>,
    exports: Set<Symbol>,
    every_call: bool,
    result_branching: bool,
    domain_unknown: bool,
    unknown_read: bool,
    custom_decoder: bool,
    unknown_assertion: bool,
    unknown_predicate: bool,
    union_switch: bool,
    union_map: bool,
    open_protocol: bool,
    exception_contract: bool,
    result_contract: bool,
    active: ActiveRules,
}

impl FileVisitor {
    fn new(cx: &mut Cx, file: SourceFile, active: ActiveRules) -> Self {
        let result_branching = active.has("architecture/no-manual-result-branching");
        let exception_contract = active.has("architecture/no-unhandled-exception-contract");
        Self {
            call_names: call_candidate_names(cx, file, &active),
            exports: if exception_contract {
                cx.exported_symbols(file)
            } else {
                Set::default()
            },
            every_call: result_branching
                || active.has("architecture/no-nested-result-continuation"),
            result_branching,
            domain_unknown: active.has("architecture/no-domain-unknown"),
            unknown_read: active.has("architecture/no-unknown-member-read"),
            custom_decoder: active.has("architecture/no-unregistered-custom-decoder"),
            unknown_assertion: active.has("architecture/no-unknown-assertion"),
            unknown_predicate: active.has("architecture/no-rich-unknown-predicate"),
            union_switch: active.has("architecture/closed-union-exhaustiveness"),
            union_map: active.has("architecture/closed-union-map-exhaustiveness"),
            open_protocol: active.has("architecture/open-protocol-normalization"),
            exception_contract,
            result_contract: exception_contract || active.has("architecture/fallible-api-result"),
            active,
        }
    }

    fn visit(&self, cx: &mut Cx, node: Node) {
        if is_function_like(node) {
            self.visit_function(cx, node);
            return;
        }
        match node.kind() {
            Kind::CallExpression => self.visit_call(cx, node),
            Kind::PropertyAccessExpression | Kind::ElementAccessExpression => {
                self.visit_access(cx, node);
            }
            Kind::BindingElement if is_binding_element(node) => self.visit_access(cx, node),
            Kind::PropertyAssignment | Kind::ShorthandPropertyAssignment => {
                if self.result_branching {
                    cx.analyze_manual_result_status_read(node);
                }
                self.visit_map_declaration(cx, node);
            }
            Kind::VariableDeclaration | Kind::PropertyDeclaration => {
                self.visit_map_declaration(cx, node);
            }
            Kind::Parameter if self.domain_unknown => cx.analyze_parameter(node),
            Kind::ForOfStatement | Kind::SpreadElement | Kind::SpreadAssignment
                if self.unknown_read =>
            {
                cx.analyze_unknown_extraction(node);
            }
            Kind::AsExpression | Kind::TypeAssertionExpression if self.unknown_assertion => {
                cx.analyze_assertion(node);
            }
            Kind::SwitchStatement => {
                if self.union_switch {
                    cx.analyze_closed_union_switch(node);
                }
                if self.open_protocol {
                    cx.analyze_open_protocol_switch(node);
                }
            }
            Kind::InterfaceDeclaration | Kind::TypeAliasDeclaration if self.exception_contract => {
                cx.analyze_declared_result_contract(node);
            }
            _ => {}
        }
    }

    fn visit_call(&self, cx: &mut Cx, node: Node) {
        let name = crate::identity::expression_name(node.inner()).unwrap_or("");
        if self.every_call || self.call_names.contains(name) {
            cx.analyze_call(node, &self.active);
        }
        if self.unknown_read {
            cx.analyze_unknown_extraction(node);
        }
    }

    fn visit_access(&self, cx: &mut Cx, node: Node) {
        if self.result_branching {
            cx.analyze_manual_result_status_read(node);
        }
        if self.unknown_read {
            cx.analyze_unknown_member_read(node);
        }
        if self.union_map && is_element_access_expression(node) {
            cx.analyze_indexed_closed_union_map(node);
        }
    }

    fn visit_map_declaration(&self, cx: &mut Cx, node: Node) {
        let declares = !is_shorthand_property_assignment(node) && node.initializer().is_some();
        if self.union_map && declares {
            cx.analyze_declared_closed_union_map(node);
        }
    }

    fn visit_function(&self, cx: &mut Cx, node: Node) {
        if self.custom_decoder {
            cx.analyze_custom_decoder(node);
        }
        if self.unknown_predicate {
            cx.analyze_predicate(node);
        }
        if self.open_protocol {
            cx.analyze_open_protocol_adapter(node);
        }
        if self.result_contract {
            cx.analyze_result_contract(node, &self.active, &self.exports);
        }
    }
}

fn call_candidate_names(cx: &mut Cx, file: SourceFile, active: &ActiveRules) -> Set<&'static str> {
    let workspace = cx.ws;
    let mut names: Set<&'static str> = Set::default();
    if active.has("architecture/no-unregistered-decoder") {
        names.extend(crate::calls::ZOD_PARSE_MEMBERS);
    }
    if active.has("architecture/no-production-unwrap") {
        names.extend(crate::calls::UNSAFE_RESULT_MEMBERS);
    }
    if active.has("architecture/no-unmapped-result-capture") {
        names.extend(crate::calls::RESULT_CAPTURE_MEMBERS);
    }
    if active.has("architecture/registered-panic-site") {
        names.insert("panic");
    }
    if active.has("architecture/no-result-wire-leak") {
        names.insert("stringify");
        names.extend(
            workspace
                .compatibility_outputs
                .iter()
                .map(|output| output.sink.export_name()),
        );
    }
    if active.has("architecture/no-unredacted-tagged-error-log") {
        names.extend(["stringify", "toJSON"]);
        names.extend(
            workspace
                .structured_loggers
                .iter()
                .map(|logger| logger.sink.export_name()),
        );
    }
    if active.has("architecture/no-result-err-in-sqlite-callback") {
        names.insert("transaction");
    }
    alias_expanded_names(cx.source_index(file), &mut names);
    names
}
