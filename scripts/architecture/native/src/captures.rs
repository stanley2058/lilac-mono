//! `Result.try` and `Result.tryPromise` captures, and the functions that map what they catch.

use crate::calls::RESULT_CAPTURE_MEMBERS;
use crate::cx::Cx;
use crate::identity::{expression_name, identity_owns};
use crate::symbols::{is_const_variable, root_identifier, selected_property};
use crate::ts::*;
use crate::types::{BETTER_RESULT, ERR, is_default_library_declaration, signature_name};
use crate::unknown::declaration_owner_name;

const CALLABLE_DECLARATIONS: [Kind; 3] = [
    Kind::FunctionDeclaration,
    Kind::MethodDeclaration,
    Kind::VariableDeclaration,
];

/// How a capture treats the value it catches.
enum CatchMapper {
    /// The capture takes a bare callback and maps nothing.
    Absent,
    /// The mapper has no visible implementation. Holds the expression that should name it.
    Unresolved(Option<Node>),
    Resolved(Node),
}

/// Declarations of these kinds that can hold a body or an initializer worth following.
pub fn implemented_declarations(
    declarations: &[Node],
    kinds: &[Kind],
) -> impl Iterator<Item = Node> {
    declarations.iter().copied().filter(|declaration| {
        kinds.contains(&declaration.kind()) && !is_declaration_file_name(file_path(*declaration))
    })
}

fn is_imported_from_better_result(declaration: Node) -> bool {
    declaration
        .ancestors()
        .find(|node| is_import_declaration(*node))
        .and_then(|import| import.module_specifier())
        .is_some_and(|specifier| specifier.source_text().replace(['"', '\''], "") == BETTER_RESULT)
}

fn imports_result_name(declaration: Node) -> bool {
    is_import_specifier(declaration)
        && declaration
            .property_name_or_name()
            .is_some_and(|name| name.txt() == "Result")
}

impl Cx<'_> {
    fn is_direct_immutable_result_binding(&mut self, expression: Node) -> bool {
        let value = unwrap_expression(expression);
        if is_identifier(value) {
            return self.is_immutable_better_result_import(value, imports_result_name);
        }
        let Some(selected) = selected_property(value).filter(|property| property.name == "Result")
        else {
            return false;
        };
        let namespace = unwrap_expression(selected.receiver);
        is_identifier(namespace)
            && self.is_immutable_better_result_import(namespace, is_namespace_import)
    }

    fn is_immutable_better_result_import(&mut self, name: Node, accepts: fn(Node) -> bool) -> bool {
        let Some(symbol) = self.symbol_at(name) else {
            return false;
        };
        !self.symbol_is_mutated(symbol, name.source_file())
            && symbol.declarations().iter().any(|declaration| {
                accepts(*declaration) && is_imported_from_better_result(*declaration)
            })
    }

    pub fn is_direct_immutable_result_capture_call(&mut self, call: Node) -> bool {
        selected_property(call.inner()).is_some_and(|selected| {
            RESULT_CAPTURE_MEMBERS.contains(&selected.name)
                && self.is_direct_immutable_result_binding(selected.receiver)
        })
    }

    pub fn callable_expression_declaration(
        &mut self,
        expression: Node,
        seen_symbols: &mut Set<Symbol>,
    ) -> Option<Node> {
        let value = unwrap_expression(expression);
        if is_function_value(value) {
            return Some(value);
        }
        let symbol = self.canonical_symbol_at(value)?;
        if !seen_symbols.insert(symbol) {
            return None;
        }
        for declaration in implemented_declarations(symbol.declarations(), &CALLABLE_DECLARATIONS) {
            if !is_variable_declaration(declaration) {
                if declaration.body().is_some() {
                    return Some(declaration);
                }
                continue;
            }
            let callable = declaration.initializer().and_then(|initializer| {
                self.callable_expression_declaration(initializer, seen_symbols)
            });
            if callable.is_some() {
                return callable;
            }
        }
        None
    }

    /// The implementation an expression names through bindings that nothing reassigns.
    pub fn immutable_callable_expression_declaration(&mut self, expression: Node) -> Option<Node> {
        let value = unwrap_expression(expression);
        if is_function_value(value) {
            return Some(value);
        }
        if !is_identifier(value) {
            return self.immutable_member_implementation(value);
        }
        let symbol = self.symbol_at(value)?;
        if self.symbol_is_mutated(symbol, value.source_file()) {
            return None;
        }
        for &declaration in symbol.declarations() {
            if is_function_declaration(declaration) {
                return declaration.body().map(|_| declaration);
            }
            if is_const_variable(declaration)
                && let Some(initializer) = declaration.initializer()
            {
                return Some(unwrap_expression(initializer))
                    .filter(|value| is_function_value(*value));
            }
            if is_import_specifier(declaration) {
                return self.callable_expression_declaration(value, &mut Set::default());
            }
        }
        None
    }

    fn immutable_member_implementation(&mut self, member: Node) -> Option<Node> {
        let root = root_identifier(member)?;
        let symbol = self.symbol_at(root)?;
        let is_constant = symbol
            .declarations()
            .iter()
            .any(|declaration| is_const_variable(*declaration));
        if !is_constant || self.symbol_is_mutated(symbol, root.source_file()) {
            return None;
        }
        self.callable_expression_declaration(member, &mut Set::default())
    }

    fn resolve_catch_mapper(&mut self, capture: Node) -> CatchMapper {
        let Some(&options) = capture.arguments().first() else {
            return CatchMapper::Absent;
        };
        if is_spread_element(options) {
            return CatchMapper::Absent;
        }
        let Some(object) = self.returned_object_literal(options, &mut Set::default()) else {
            return if is_function_value(unwrap_expression(options)) {
                CatchMapper::Absent
            } else {
                CatchMapper::Unresolved(Some(options))
            };
        };
        let Some(mapper) = self.object_property_expression(object, "catch", &mut Set::default())
        else {
            return CatchMapper::Unresolved(None);
        };
        let expression = unwrap_expression(mapper);
        let is_direct = is_function_value(expression) || is_identifier(expression);
        let implementation = if is_direct {
            self.immutable_callable_expression_declaration(expression)
        } else {
            None
        };
        implementation.map_or(
            CatchMapper::Unresolved(Some(expression)),
            CatchMapper::Resolved,
        )
    }

    pub fn result_capture_catch_mapper(&mut self, capture: Node) -> Option<Node> {
        match self.resolve_catch_mapper(capture) {
            CatchMapper::Resolved(mapper) => Some(mapper),
            CatchMapper::Absent | CatchMapper::Unresolved(_) => None,
        }
    }

    /// Whether a mapper can throw, reject or signal the host, itself or through what it calls.
    fn mapper_has_explicit_exception_channel(&mut self, mapper: Node) -> bool {
        mapper.body().is_some_and(|body| {
            let mut visited = Set::from_iter([mapper]);
            self.raises(body, body, &mut visited)
        })
    }

    fn raises(&mut self, node: Node, mapper_body: Node, visited: &mut Set<Node>) -> bool {
        if node != mapper_body && is_function_like(node) {
            return false;
        }
        if is_throw_statement(node) {
            return true;
        }
        if is_call_expression(node)
            && let Some(raises) = self.call_raises(node, mapper_body, visited)
        {
            return raises;
        }
        any_child(node, |child| self.raises(child, mapper_body, visited))
    }

    /// The whole answer for a call, or nothing when its operands still have to be visited.
    fn call_raises(
        &mut self,
        call: Node,
        mapper_body: Node,
        visited: &mut Set<Node>,
    ) -> Option<bool> {
        let signature = self.resolved_signature(call);
        let declared_member = signature_name(signature);
        let member = declared_member.or_else(|| expression_name(call.inner()));
        let is_better_result = self.signature_comes_from(signature, BETTER_RESULT);
        if is_better_result
            && member.is_some_and(|name| RESULT_CAPTURE_MEMBERS.contains(&name))
            && self.is_direct_immutable_result_capture_call(call)
        {
            let mapper = self.result_capture_catch_mapper(call);
            return Some(self.unvisited_callable_raises(mapper, mapper_body, visited));
        }
        if is_better_result
            && member == Some("match")
            && let Some(handlers) = self.local_capture_handlers(call, signature)
        {
            return Some(self.handlers_raise(handlers, mapper_body, visited));
        }
        if self.signals_failure(signature, member) {
            return Some(true);
        }
        let Some(called) = self.immutable_callable_expression_declaration(call.inner()) else {
            let is_harmless =
                is_coercer(signature) || (is_better_result && declared_member == Some("is"));
            return if is_harmless { None } else { Some(true) };
        };
        let raises = visited.insert(called)
            && called
                .body()
                .is_some_and(|body| self.raises(body, mapper_body, visited));
        raises.then_some(true)
    }

    fn unvisited_callable_raises(
        &mut self,
        callable: Option<Node>,
        mapper_body: Node,
        visited: &mut Set<Node>,
    ) -> bool {
        let Some((callable, body)) = callable.and_then(|node| Some((node, node.body()?))) else {
            return true;
        };
        !visited.insert(callable) || self.raises(body, mapper_body, visited)
    }

    /// The handlers of a match on a capture that the same scope made.
    fn local_capture_handlers(&mut self, call: Node, signature: Signature) -> Option<Node> {
        let input = self.result_match_input_expression(call, signature)?;
        let handlers = self.result_match_handlers_argument(call, signature)?;
        self.resolves_to_direct_local_result_capture(input)
            .then_some(handlers)
    }

    fn handlers_raise(
        &mut self,
        handlers: Node,
        mapper_body: Node,
        visited: &mut Set<Node>,
    ) -> bool {
        let ok = self.result_match_handler(handlers, "ok", &mut Set::default());
        let err = self.result_match_handler(handlers, "err", &mut Set::default());
        if ok.is_none() || err.is_none() {
            return true;
        }
        self.unvisited_callable_raises(ok, mapper_body, visited)
            || (err != ok && self.unvisited_callable_raises(err, mapper_body, visited))
    }

    /// Whether the call rejects a promise or reaches a registered host signal.
    fn signals_failure(&mut self, signature: Signature, member: Option<&str>) -> bool {
        let Some(declaration) = signature.declaration() else {
            return false;
        };
        if member == Some("reject")
            && is_default_library_declaration(Some(declaration))
            && declaration_owner_name(Some(declaration)).as_deref() == Some("PromiseConstructor")
        {
            return true;
        }
        let workspace = self.ws;
        workspace.exception_adapters.iter().any(|adapter| {
            adapter.direction == "signal-host"
                && identity_owns(&adapter.identity, self.identity(declaration))
        })
    }

    pub fn analyze_mapped_result_capture(&mut self, node: Node, member: &str) {
        const RULE: &str = "architecture/no-unmapped-result-capture";
        if !self.is_direct_immutable_result_capture_call(node) {
            self.report(
                RULE,
                node,
                format!("Result.{member} is not invoked through a direct immutable better-result import binding."),
                "Call Result.try or Result.tryPromise directly through its immutable import binding.",
            );
            return;
        }
        let mapper = match self.resolve_catch_mapper(node) {
            CatchMapper::Absent => return,
            CatchMapper::Resolved(mapper) => mapper,
            CatchMapper::Unresolved(expression) => {
                self.report(
                    RULE,
                    expression.unwrap_or(node),
                    format!("Result.{member} catch mapper has no directly resolvable immutable implementation."),
                    "Use an inline mapper or a direct immutable function binding with a visible implementation.",
                );
                return;
            }
        };
        if self.mapper_has_explicit_exception_channel(mapper) {
            self.report(
                RULE,
                mapper,
                format!("Result.{member} catch mapper explicitly throws, rejects, or signals a registered host failure, or transitively calls an unresolved helper."),
                "Return a specific expected error value from the catch mapper; signal host failure only after Result policy is resolved.",
            );
        }
    }

    /// The error type of a `Result`, or of the one a promise settles with.
    pub fn result_expected_error_type(&mut self, node_type: Type, location: Node) -> Option<Type> {
        if !self.is_direct_result_type(node_type) {
            if node_type.display_name() != Some("Promise") {
                return None;
            }
            let value = self.type_arguments(node_type).first().copied()?;
            return self.result_expected_error_type(value, location);
        }
        let members = if node_type.has(TypeFlags::Union) {
            node_type.parts()
        } else {
            &[node_type]
        };
        let member = members
            .iter()
            .copied()
            .find(|member| self.type_is_package_type(*member, BETTER_RESULT, ERR))?;
        match self.property(member, "error") {
            Some(error) => Some(self.type_of_symbol_at(error, location)),
            None => self.type_arguments(member).last().copied(),
        }
    }

    /// A capture with a visible catch mapper, awaited or not.
    fn is_mapped_result_capture(&mut self, expression: Node) -> bool {
        let mut value = unwrap_expression(expression);
        if is_await_expression(value) {
            value = unwrap_expression(value.inner());
        }
        if !is_call_expression(value) {
            return false;
        }
        let signature = self.resolved_signature(value);
        self.signature_comes_from(signature, BETTER_RESULT)
            && signature_name(signature)
                .or_else(|| expression_name(value.inner()))
                .is_some_and(|member| RESULT_CAPTURE_MEMBERS.contains(&member))
            && self.is_direct_immutable_result_capture_call(value)
            && self.result_capture_catch_mapper(value).is_some()
    }

    fn resolves_to_direct_local_result_capture(&mut self, expression: Node) -> bool {
        if self.is_mapped_result_capture(expression) {
            return true;
        }
        let value = unwrap_expression(expression);
        if !is_identifier(value) {
            return false;
        }
        let Some(symbol) = self.symbol_at(value) else {
            return false;
        };
        if self.symbol_is_mutated(symbol, value.source_file()) {
            return false;
        }
        self.only_variable_declaration(symbol)
            .filter(|declaration| is_const_variable(*declaration))
            .and_then(|declaration| declaration.initializer())
            .is_some_and(|initializer| self.is_mapped_result_capture(initializer))
    }

    pub fn only_variable_declaration(&mut self, symbol: Symbol) -> Option<Node> {
        let declarations = self.canonical_symbol(symbol).declarations();
        let mut variables = declarations
            .iter()
            .copied()
            .filter(|declaration| is_variable_declaration(*declaration));
        let only = variables.next()?;
        variables.next().is_none().then_some(only)
    }
}

/// `Boolean()`, `Number()` or `String()`.
fn is_coercer(signature: Signature) -> bool {
    is_default_library_declaration(signature.declaration())
        && matches!(
            declaration_owner_name(signature.declaration()).as_deref(),
            Some("BooleanConstructor" | "NumberConstructor" | "StringConstructor")
        )
}
