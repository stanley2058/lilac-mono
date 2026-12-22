//! Resolves the AI SDK provider option types named by the first argument and writes their JSON
//! schemas to standard output. `../../../../generate-provider-option-schema.ts` is the only caller.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::sync::Arc;

use serde::Serialize;
use tsrs_ast::{Diagnostic, Kind, SymbolFlags};
use tsrs_checker::{Checker, LiteralValue, SignatureKind, TypeFlags};
use tsrs_compiler::diagnosticwriter::{
    FormattingOptions, format_diagnostic_with_color_and_context,
};
use tsrs_compiler::{Context, Program, ProgramOptions};
use tsrs_core::tspath::ComparePathsOptions;
use tsrs_core::{CompilerOptions, ModuleKind, ModuleResolutionKind, P, ScriptTarget, Tristate};
use tsrs_vfs::{FS, bundled, osvfs};

type Type = P<tsrs_checker::Type>;
type Symbol = P<tsrs_ast::Symbol>;

const OPTION_TYPES: &str = "ModelProviderOptionTypes";
const MAX_SCHEMA_DEPTH: usize = 12;

/// The checker recurses through deeply nested types.
const STACK_BYTES: usize = 512 << 20;

#[derive(Clone, PartialEq, Serialize)]
#[serde(untagged)]
enum Schema {
    Typed(Typed),
    AnyOf {
        #[serde(rename = "anyOf")]
        any_of: Vec<Schema>,
    },
    Any {},
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Typed {
    String {
        #[serde(rename = "enum", skip_serializing_if = "Option::is_none")]
        values: Option<BTreeSet<String>>,
    },
    Number {
        #[serde(rename = "enum", skip_serializing_if = "Option::is_none")]
        values: Option<Vec<f64>>,
    },
    Boolean {
        #[serde(rename = "enum", skip_serializing_if = "Option::is_none")]
        values: Option<Vec<bool>>,
    },
    Null,
    Array {
        items: Box<Schema>,
    },
    Object {
        properties: BTreeMap<String, Schema>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        required: Vec<String>,
        #[serde(rename = "additionalProperties")]
        additional_properties: Box<AdditionalProperties>,
    },
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(untagged)]
enum AdditionalProperties {
    Forbidden(bool),
    Matching(Schema),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderOptions {
    schemas: BTreeMap<String, Schema>,
    dropped_paths: BTreeSet<String>,
}

const ANY_JSON: Schema = Schema::Any {};
const STRING: Schema = Schema::Typed(Typed::String { values: None });
const NUMBER: Schema = Schema::Typed(Typed::Number { values: None });
const BOOLEAN: Schema = Schema::Typed(Typed::Boolean { values: None });
const NULL: Schema = Schema::Typed(Typed::Null);

fn main() {
    let input = std::env::args().nth(1).expect("the type source is named");
    let result = std::thread::Builder::new()
        .stack_size(STACK_BYTES)
        .spawn(move || resolve(&input))
        .expect("the system can start a thread")
        .join()
        .unwrap_or_else(|_| Err("The provider option resolver panicked.".to_owned()));
    let options = match result {
        Ok(options) => options,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    let output = serde_json::to_vec(&options).expect("schemas are serializable");
    std::io::stdout()
        .write_all(&output)
        .expect("the generator reads the schemas");
}

fn resolve(input: &str) -> Result<ProviderOptions, String> {
    let region = tsrs_core::arena::Region::new_scratch(1 << 20);
    let _scope = region.enter();
    // The checker's memory lasts until the process exits.
    std::mem::forget(region.clone());
    let program = open(input)?;
    let source = program
        .get_source_file(input)
        .ok_or_else(|| format!("Type source was not loaded: {input}"))?;
    let alias = source
        .as_node()
        .statements()
        .iter()
        .copied()
        .find(|statement| {
            statement.kind() == Kind::TypeAliasDeclaration
                && statement
                    .name()
                    .is_some_and(|name| name.get().text() == OPTION_TYPES)
        })
        .ok_or_else(|| format!("{OPTION_TYPES} type alias was not found"))?;
    let mut checker = program.get_type_checker(&Context::default());
    let mut converter = Converter {
        checker: &mut checker,
        active: Vec::new(),
        dropped_paths: BTreeSet::new(),
    };
    let schemas = converter.namespaces(alias)?;
    Ok(ProviderOptions {
        schemas,
        dropped_paths: converter.dropped_paths,
    })
}

fn open(input: &str) -> Result<&'static Program, String> {
    let directory = std::env::current_dir()
        .map_err(|error| error.to_string())?
        .to_string_lossy()
        .into_owned();
    let paths = ComparePathsOptions {
        current_directory: directory.clone(),
        use_case_sensitive_file_names: true,
    };
    let options = P::new(CompilerOptions {
        module: ModuleKind::ES_NEXT,
        module_resolution: ModuleResolutionKind::BUNDLER,
        no_emit: Tristate::True,
        skip_lib_check: Tristate::True,
        strict: Tristate::True,
        target: ScriptTarget::ES_NEXT,
        ..CompilerOptions::default()
    });
    let config = tsrs_tsoptions::new_parsed_command_line(
        options,
        vec![input.to_owned()],
        Vec::new(),
        paths.clone(),
    );
    let fs: Arc<dyn FS> = Arc::new(bundled::wrap_fs(osvfs::fs()));
    let library = bundled::default_lib_path();
    let host = tsrs_compiler::new_compiler_host(&directory, fs, &library, None, None, None);
    let program = tsrs_compiler::new_program(
        &Context::default(),
        ProgramOptions::new(P::new(config), host),
    )
    .map_err(|_| format!("TypeScript stopped while opening {input}."))?;
    let diagnostics = tsrs_compiler::get_diagnostics_of_any_program(
        &Context::default(),
        program,
        None,
        false,
        &mut |context, file| program.get_bind_diagnostics(context, file),
        &mut |context, file| program.get_semantic_diagnostics(context, file),
    );
    if !diagnostics.is_empty() {
        return Err(describe(&diagnostics, paths));
    }
    Ok(program)
}

fn describe(diagnostics: &[P<Diagnostic>], compare_paths_options: ComparePathsOptions) -> String {
    let options = FormattingOptions {
        compare_paths_options,
        new_line: "\n".to_owned(),
    };
    let mut output = Vec::new();
    for diagnostic in diagnostics {
        format_diagnostic_with_color_and_context(&mut output, *diagnostic, &options);
        output.push(b'\n');
    }
    String::from_utf8_lossy(&output).trim_end().to_owned()
}

/// The branches of a union, sorted by what they accept.
#[derive(Default)]
struct Branches {
    strings: BTreeSet<String>,
    numbers: Vec<f64>,
    booleans: BTreeSet<bool>,
    any_string: bool,
    any_number: bool,
    null: bool,
    structured: Vec<Schema>,
}

impl Branches {
    fn add_literal(&mut self, value: LiteralValue) {
        match value {
            LiteralValue::String(text) => {
                self.strings.insert(text.to_owned());
            }
            LiteralValue::Number(number) => self.numbers.push(number.0),
            LiteralValue::Boolean(value) => {
                self.booleans.insert(value);
            }
            LiteralValue::BigInt(_) => {}
        }
    }

    fn add_schema(&mut self, schema: Schema) {
        match schema {
            Schema::AnyOf { any_of } => self.structured.extend(any_of),
            Schema::Typed(Typed::String { values: None }) => self.any_string = true,
            Schema::Typed(Typed::Number { values: None }) => self.any_number = true,
            schema => self.structured.push(schema),
        }
    }

    fn schema(mut self) -> Option<Schema> {
        let mut variants = Vec::new();
        if self.any_string {
            variants.push(STRING);
        } else if !self.strings.is_empty() {
            variants.push(Schema::Typed(Typed::String {
                values: Some(self.strings),
            }));
        }
        if self.any_number {
            variants.push(NUMBER);
        } else if !self.numbers.is_empty() {
            self.numbers.sort_by(f64::total_cmp);
            self.numbers.dedup();
            variants.push(Schema::Typed(Typed::Number {
                values: Some(self.numbers),
            }));
        }
        if self.booleans.len() == 2 {
            variants.push(BOOLEAN);
        } else if !self.booleans.is_empty() {
            variants.push(Schema::Typed(Typed::Boolean {
                values: Some(self.booleans.into_iter().collect()),
            }));
        }
        variants.extend(self.structured);
        if self.null {
            variants.push(NULL);
        }
        let mut unique: Vec<Schema> = Vec::new();
        for variant in variants {
            if !unique.contains(&variant) {
                unique.push(variant);
            }
        }
        if unique.len() > 1 {
            return Some(Schema::AnyOf { any_of: unique });
        }
        unique.pop()
    }
}

/// Conversions answer `None` for types that JSON cannot represent.
struct Converter<'a> {
    checker: &'a mut Checker,
    active: Vec<Type>,
    dropped_paths: BTreeSet<String>,
}

impl Converter<'_> {
    fn namespaces(&mut self, alias: P<tsrs_ast::Node>) -> Result<BTreeMap<String, Schema>, String> {
        let mut schemas = BTreeMap::new();
        let namespaces = self.checker.get_type_at_location(alias);
        for &symbol in self.checker.get_properties_of_type_exported(namespaces) {
            let namespace = symbol.get().name();
            let option_type = self
                .property_type(symbol)
                .ok_or_else(|| format!("No declaration found for namespace '{namespace}'"))?;
            let option_type = self.checker.get_non_nullable_type(option_type);
            let schema = self.convert(option_type, namespace, 0);
            let Some(Schema::Typed(Typed::Object { properties, .. })) = &schema else {
                return Err(format!(
                    "Provider option namespace '{namespace}' is not a JSON object type"
                ));
            };
            if properties.is_empty() {
                return Err(format!(
                    "Provider option namespace '{namespace}' resolved to no JSON options"
                ));
            }
            schemas.insert(
                namespace.to_owned(),
                schema.expect("the schema is an object"),
            );
        }
        Ok(schemas)
    }

    fn property_type(&mut self, property: Symbol) -> Option<Type> {
        let declaration = property
            .value_declaration()
            .or_else(|| property.declarations().first().copied())?;
        self.checker
            .get_type_of_symbol_at_location(property, Some(declaration))
    }

    fn convert(&mut self, source: Type, path: &str, depth: usize) -> Option<Schema> {
        if depth >= MAX_SCHEMA_DEPTH {
            return Some(ANY_JSON);
        }
        let flags = source.flags();
        let has = |wanted: TypeFlags| flags.intersects(wanted);
        if has(TypeFlags::Any | TypeFlags::Unknown | TypeFlags::TypeParameter) {
            return Some(ANY_JSON);
        }
        if has(TypeFlags::Union) {
            return self.convert_union(source.get().types(), path, depth);
        }
        if let Some(value) = json_literal(source) {
            let mut branches = Branches::default();
            branches.add_literal(value);
            return branches.schema();
        }
        if has(TypeFlags::String | TypeFlags::TemplateLiteral | TypeFlags::StringMapping) {
            return Some(STRING);
        }
        if has(TypeFlags::Number) {
            return Some(NUMBER);
        }
        if has(TypeFlags::Boolean) {
            return Some(BOOLEAN);
        }
        if has(TypeFlags::Null) {
            return Some(NULL);
        }
        // Branded strings such as `string & {}` keep autocomplete in AI SDK model ID unions.
        if has(TypeFlags::Intersection)
            && source
                .get()
                .types()
                .iter()
                .any(|part| part.flags().intersects(TypeFlags::StringLike))
        {
            return Some(STRING);
        }
        if !has(TypeFlags::Object | TypeFlags::Intersection) {
            return None;
        }
        // Recursive JSON value types refer back to themselves; accept any JSON at the cycle.
        if self.active.contains(&source) {
            return Some(ANY_JSON);
        }
        self.active.push(source);
        let schema = self.convert_object(source, path, depth);
        self.active.pop();
        schema
    }

    fn convert_union(&mut self, types: &[Type], path: &str, depth: usize) -> Option<Schema> {
        let mut branches = Branches::default();
        for &branch in types {
            if is_omittable(branch) {
                continue;
            }
            if branch.flags().intersects(TypeFlags::Null) {
                branches.null = true;
                continue;
            }
            if let Some(value) = json_literal(branch) {
                branches.add_literal(value);
                continue;
            }
            let Some(schema) = self.convert(branch, path, depth) else {
                continue;
            };
            if schema == ANY_JSON {
                return Some(ANY_JSON);
            }
            branches.add_schema(schema);
        }
        branches.schema()
    }

    fn convert_object(&mut self, source: Type, path: &str, depth: usize) -> Option<Schema> {
        if self.is_callable(source) {
            return None;
        }
        if self.checker.is_array_type_exported(source) || source.is_tuple_type() {
            let items = match self.checker.get_number_index_type(source) {
                Some(element) => self.convert(element, &format!("{path}[]"), depth + 1)?,
                None => ANY_JSON,
            };
            return Some(Schema::Typed(Typed::Array {
                items: Box::new(items),
            }));
        }
        let members = self.checker.get_properties_of_type_exported(source);
        // Class instances such as Date, Map, and Uint8Array declare methods; JSON data does not.
        if members
            .iter()
            .any(|member| member.flags().intersects(SymbolFlags::Method))
        {
            return None;
        }

        let index_type = match self.checker.get_string_index_type(source) {
            Some(index_type) => Some(index_type),
            None => self.checker.get_number_index_type(source),
        };
        let additional_properties = match index_type {
            Some(index_type) => AdditionalProperties::Matching(self.convert(
                index_type,
                &format!("{path}.*"),
                depth + 1,
            )?),
            None => AdditionalProperties::Forbidden(false),
        };

        let mut properties = BTreeMap::new();
        let mut required = Vec::new();
        for &member in members {
            let Some(member_type) = self.property_type(member) else {
                continue;
            };
            // `key?: never` forbids the key in a union branch; it has no JSON value to describe.
            if self
                .checker
                .get_non_nullable_type(member_type)
                .flags()
                .intersects(TypeFlags::Never)
            {
                continue;
            }
            let name = member.get().name();
            let member_path = format!("{path}.{name}");
            let Some(schema) = self.convert(member_type, &member_path, depth + 1) else {
                self.dropped_paths.insert(member_path);
                continue;
            };
            properties.insert(name.to_owned(), schema);
            if !is_optional(member, member_type) {
                required.push(name.to_owned());
            }
        }

        if properties.is_empty() && index_type.is_none() {
            // Every member was dropped, or the type has no members at all.
            return members.is_empty().then(|| {
                Schema::Typed(Typed::Object {
                    properties,
                    required,
                    additional_properties: Box::new(AdditionalProperties::Matching(ANY_JSON)),
                })
            });
        }
        Some(Schema::Typed(Typed::Object {
            properties,
            required,
            additional_properties: Box::new(additional_properties),
        }))
    }

    fn is_callable(&mut self, source: Type) -> bool {
        [SignatureKind::Call, SignatureKind::Construct]
            .into_iter()
            .any(|kind| {
                !self
                    .checker
                    .get_signatures_of_type_exported(source, kind)
                    .is_empty()
            })
    }
}

fn json_literal(source: Type) -> Option<LiteralValue> {
    let literals = TypeFlags::StringLiteral | TypeFlags::NumberLiteral | TypeFlags::BooleanLiteral;
    if !source.flags().intersects(literals) {
        return None;
    }
    source.as_literal_type().value()
}

fn is_omittable(source: Type) -> bool {
    source
        .flags()
        .intersects(TypeFlags::Undefined | TypeFlags::Void)
}

fn is_optional(property: Symbol, source: Type) -> bool {
    if property.flags().intersects(SymbolFlags::Optional) {
        return true;
    }
    if source.flags().intersects(TypeFlags::Union) {
        return source.get().types().iter().copied().any(is_omittable);
    }
    is_omittable(source)
        || source
            .flags()
            .intersects(TypeFlags::Any | TypeFlags::Unknown)
}
