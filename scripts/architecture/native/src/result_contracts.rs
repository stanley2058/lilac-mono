//! Rules about the signatures that declare fallible results.

use crate::cx::Cx;
use crate::driver::ActiveRules;
use crate::identity::identity_matches;
use crate::ts::*;

const EXCEPTION_CONTRACT: &str = "architecture/no-unhandled-exception-contract";
const FALLIBLE_API: &str = "architecture/fallible-api-result";

/// The name whose export makes a contract public.
fn contract_owner_name(node: Node) -> Option<Node> {
    match node.kind() {
        Kind::ArrowFunction | Kind::FunctionExpression => {
            let owner = node.parent()?;
            if is_variable_declaration(owner) {
                owner.name()
            } else {
                None
            }
        }
        Kind::MethodDeclaration | Kind::MethodSignature | Kind::CallSignature => {
            let owner = node.parent()?;
            if is_class_declaration(owner) || is_interface_declaration(owner) {
                owner.name()
            } else {
                None
            }
        }
        Kind::FunctionType => node
            .ancestors()
            .find(|owner| is_type_alias_declaration(*owner))?
            .name(),
        Kind::FunctionDeclaration
        | Kind::ClassDeclaration
        | Kind::InterfaceDeclaration
        | Kind::TypeAliasDeclaration => node.name(),
        _ => None,
    }
}

/// Whether the function types inside an alias are judged on their own.
fn aliases_callable(node: Node) -> bool {
    if !is_type_alias_declaration(node) {
        return false;
    }
    node.written_type().is_some_and(|aliased| {
        is_function_type_node(aliased)
            || (is_type_literal_node(aliased)
                && aliased
                    .members()
                    .iter()
                    .any(|member| is_call_signature_declaration(*member)))
    })
}

impl Cx<'_> {
    fn is_exported_contract(&mut self, node: Node, exports: &Set<Symbol>) -> bool {
        contract_owner_name(node)
            .and_then(|name| self.canonical_symbol_at(name))
            .is_some_and(|symbol| exports.contains(&symbol))
    }

    /// Reports once per contract and kind of finding.
    fn report_contract(
        &mut self,
        key: String,
        rule: &'static str,
        node: Node,
        message: String,
        suggestion: &str,
    ) {
        if self.facts.reported_contracts.insert(key) {
            self.report(rule, node, message, suggestion);
        }
    }

    pub fn analyze_result_contract(
        &mut self,
        node: Node,
        active_rules: &ActiveRules,
        exports: &Set<Symbol>,
    ) {
        let identity = self.identity(node);
        let operational = self
            .ws
            .operational_result_apis
            .iter()
            .any(|api| identity_matches(api, identity));
        if !operational && !self.is_exported_contract(node, exports) {
            return;
        }
        let signature = self.declared_signature(node);
        let return_type = self.return_type(signature);
        if active_rules.has(EXCEPTION_CONTRACT) {
            self.analyze_exception_contract(node, return_type);
        }
        if operational && active_rules.has(FALLIBLE_API) {
            self.analyze_fallible_api(node, return_type);
        }
    }

    fn analyze_exception_contract(&mut self, node: Node, return_type: Type) {
        let identity = self.identity(node);
        let (module, path) = (&identity.module, &identity.symbol_path);
        if self.type_contains_unhandled_exception(return_type, node) {
            self.report_contract(
                format!("unhandled:{module}#{path}"),
                EXCEPTION_CONTRACT,
                node,
                format!(
                    "API {path} exposes better-result UnhandledException in its return contract."
                ),
                "Use mapped Result.try/Result.tryPromise capture and return a specific domain-owned error.",
            );
        }
        let Some(error) = self.result_expected_error_type(return_type, node) else {
            return;
        };
        if error.has(TypeFlags::Any | TypeFlags::Unknown) || self.type_contains_panic(error, node) {
            self.report_contract(
                format!("invalid-error:{module}#{path}"),
                EXCEPTION_CONTRACT,
                node,
                format!("API {path} exposes Panic or unknown as an expected Result error."),
                "Return a closed domain-owned expected error union and keep Panic or unknown defects on the defect channel.",
            );
        }
    }

    fn analyze_fallible_api(&mut self, node: Node, return_type: Type) {
        if is_function_type_node(node) || self.is_fallible_result_contract(return_type) {
            return;
        }
        let identity = self.identity(node);
        let (module, path) = (&identity.module, &identity.symbol_path);
        self.report_contract(
            format!("fallible:{module}#{path}"),
            FALLIBLE_API,
            node,
            format!(
                "Registered fallible API {path} does not return Result, Promise<Result>, or AsyncIterable<Result>."
            ),
            "Return a typed Result value; asynchronous APIs should resolve Promise<Result<T, E>> rather than reject.",
        );
    }

    /// Judges an interface or a type alias as a whole.
    pub fn analyze_declared_result_contract(&mut self, node: Node) {
        if aliases_callable(node) {
            return;
        }
        let Some(name) = node.name() else {
            return;
        };
        let declared = self.type_at(name);
        if !self.type_contains_unhandled_exception(declared, node) {
            return;
        }
        let identity = self.identity(node);
        let (module, path) = (&identity.module, &identity.symbol_path);
        self.report_contract(
            format!("unhandled:{module}#{path}"),
            EXCEPTION_CONTRACT,
            node,
            format!("Declared contract {path} exposes better-result UnhandledException."),
            "Replace it with a specific domain-owned error type produced by mapped external capture.",
        );
    }
}
