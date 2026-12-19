//! Finds the functions that receive a captured failure, before any rule judges a file.

use crate::calls::RESULT_CAPTURE_MEMBERS;
use crate::cx::{Cx, ResultBoundaries};
use crate::identity::expression_name;
use crate::infrastructure::has_export_modifier;
use crate::symbols::selected_property;
use crate::ts::*;
use crate::types::{BETTER_RESULT, is_unknown, signature_name};

impl Cx<'_> {
    pub fn survey_result_boundaries(
        &mut self,
        file: SourceFile,
        boundaries: &mut ResultBoundaries,
        classifier_calls: &mut Vec<Node>,
    ) {
        for &call in &self.source_index(file).calls {
            if let Some(mapper) = self.capture_mapper(call) {
                boundaries.catch_mappers.insert(mapper);
            }
            boundaries
                .match_handlers
                .extend(self.capture_handlers(call));
            if self.classifier_parameter(call).is_some() {
                classifier_calls.push(call);
            }
        }
    }

    pub fn capture_mapper(&mut self, call: Node) -> Option<Node> {
        if !self.is_direct_immutable_result_capture_call(call) {
            return None;
        }
        let signature = self.resolved_signature(call);
        if !self.signature_comes_from(signature, BETTER_RESULT)
            || !signature_name(signature).is_some_and(|name| RESULT_CAPTURE_MEMBERS.contains(&name))
        {
            return None;
        }
        self.result_capture_catch_mapper(call)
    }

    fn capture_handlers(&mut self, call: Node) -> Vec<Node> {
        let signature = self.resolved_signature(call);
        if !self.signature_comes_from(signature, BETTER_RESULT) {
            return Vec::new();
        }
        match signature_name(signature).or_else(|| expression_name(call.inner())) {
            Some("mapError") => self.error_mapper(call).into_iter().collect(),
            Some("match") => self.match_handlers(call, signature),
            _ => Vec::new(),
        }
    }

    fn error_mapper(&mut self, call: Node) -> Option<Node> {
        let selected =
            selected_property(call.inner()).filter(|property| property.name == "mapError")?;
        let handler = call.arguments().first().copied()?;
        if is_spread_element(handler)
            || !self.intrinsic_result_capture_owns_unknown(selected.receiver)
        {
            return None;
        }
        self.callable_expression_declaration(handler, &mut Set::default())
    }

    fn match_handlers(&mut self, call: Node, signature: Signature) -> Vec<Node> {
        let receiver = self.result_match_input_expression(call, signature);
        let handlers = self.result_match_handlers_argument(call, signature);
        let (Some(receiver), Some(handlers)) = (receiver, handlers) else {
            return Vec::new();
        };
        if is_spread_element(handlers) || !self.intrinsic_result_capture_owns_unknown(receiver) {
            return Vec::new();
        }
        ["ok", "err"]
            .into_iter()
            .filter_map(|branch| self.result_match_handler(handlers, branch, &mut Set::default()))
            .collect()
    }

    /// The unknown first parameter of the private function that a call passes its argument to.
    fn classifier_parameter(&mut self, call: Node) -> Option<Node> {
        let argument = call.arguments().first().copied()?;
        if is_spread_element(argument) {
            return None;
        }
        let called = self.callable_expression_declaration(call.inner(), &mut Set::default())?;
        if called.body().is_none()
            || !is_function_declaration(called)
            || has_export_modifier(called)
        {
            return None;
        }
        let parameter = called.parameters().first().copied()?;
        is_unknown(self.type_at(parameter)).then_some(parameter)
    }

    /// For each call, the classifier parameter and whether the argument is a captured failure.
    pub fn judge_classifier_calls(&mut self, calls: &[Node]) -> Vec<(Node, bool)> {
        let mut uses = Vec::new();
        for &call in calls {
            let Some(&argument) = call.arguments().first() else {
                continue;
            };
            let Some(parameter) = self.classifier_parameter(call) else {
                continue;
            };
            let owns_unknown = self.intrinsic_result_capture_owns_unknown(argument)
                || self.intrinsic_result_boundary_owns_unknown(argument);
            uses.push((parameter, owns_unknown));
        }
        uses
    }
}
