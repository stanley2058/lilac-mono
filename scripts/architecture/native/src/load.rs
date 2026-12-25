use std::sync::Arc;

use tsrs_ast::Diagnostic;
use tsrs_compiler::diagnosticwriter::{
    FormattingOptions, format_diagnostic_with_color_and_context,
};
use tsrs_compiler::{Context, Program, ProgramOptions};
use tsrs_core::tspath::ComparePathsOptions;
use tsrs_core::{CompilerOptions, P, Tristate};
use tsrs_tsoptions::ParseConfigHost;
use tsrs_vfs::{FS, bundled};

use crate::cx::{Cx, Fallible};
use crate::disk::WorkspaceDisk;
use crate::host::{ParsedFiles, SharedHost};
use crate::model::{CompatibilitySink, Workspace};
use crate::paths::{ProductionFiles, resolve};
use crate::ts::*;

const RULE_CRITICAL_PACKAGES: [&str; 2] = ["zod", "better-result"];

struct ConfigHost {
    fs: Arc<dyn FS>,
    directory: String,
}

impl ParseConfigHost for ConfigHost {
    fn fs(&self) -> &dyn FS {
        &*self.fs
    }

    fn get_current_directory(&self) -> &str {
        &self.directory
    }
}

pub struct LoadedProgram {
    pub root: &'static str,
    pub program: &'static Program,
    config_errors: Vec<P<Diagnostic>>,
}

pub fn load_program(
    repository_root: &str,
    workspace: &Workspace,
    production: &ProductionFiles,
    parsed_files: &'static ParsedFiles,
    disk: &Arc<WorkspaceDisk>,
    checkers: impl Fn(usize) -> usize,
) -> Fallible<LoadedProgram> {
    let root: &'static str = resolve(repository_root, &workspace.root).leak();
    let tsconfig = resolve(repository_root, &workspace.tsconfig);
    let fs: Arc<dyn FS> = Arc::new(bundled::wrap_fs(disk.clone()));
    let host = ConfigHost {
        fs: fs.clone(),
        directory: repository_root.to_owned(),
    };
    let (config, read_errors) =
        tsrs_tsoptions::get_parsed_command_line_of_config_file(&tsconfig, None, None, &host, None);
    let Some(mut config) = config else {
        return Err(describe(workspace, root, &read_errors));
    };
    let mut config_errors = read_errors;
    config_errors.extend(config.errors.iter().copied());
    let fixture_catalogs: Set<String> = workspace
        .persisted_codecs
        .iter()
        .map(|codec| resolve(root, &codec.fixture_catalog.module))
        .collect();
    config.parsed_config.file_names.retain(|file| {
        let declares = [".d.ts", ".d.cts", ".d.mts"]
            .iter()
            .any(|suffix| file.ends_with(suffix));
        declares || production.contains(file, root) || fixture_catalogs.contains(file)
    });
    let bytes = config
        .parsed_config
        .file_names
        .iter()
        .map(|file| source_size(file))
        .sum();
    let options = config
        .compiler_options()
        .map(|options| (*options).clone())
        .unwrap_or_default();
    let checkers = checkers(bytes);
    config.parsed_config.compiler_options = Some(P::new(CompilerOptions {
        checkers: Some(checkers as i64),
        no_emit: Tristate::True,
        ..options
    }));
    let library = bundled::default_lib_path();
    let host = tsrs_compiler::new_compiler_host(repository_root, fs, &library, None, None, None);
    let mut options = ProgramOptions::new(
        P::new(config),
        SharedHost::new(host, disk.clone(), parsed_files),
    );
    // The workspaces share one pool of threads, which small rounds of files are not worth.
    options.min_parallel_round_files = 128;
    if checkers == 1 {
        options.single_threaded = Tristate::True;
    }
    let program = tsrs_compiler::new_program(&Context::default(), options)
        .map_err(|_| format!("TypeScript stopped while opening {}.", workspace.name))?;
    program.bind_source_files();
    Ok(LoadedProgram {
        root,
        program,
        config_errors,
    })
}

fn source_size(file: &str) -> usize {
    std::fs::metadata(file).map_or(0, |metadata| metadata.len() as usize)
}

pub fn blocking_diagnostics(
    loaded: &LoadedProgram,
    production: &ProductionFiles,
) -> Vec<P<Diagnostic>> {
    let program = loaded.program;
    let mut diagnostics = loaded.config_errors.clone();
    diagnostics.extend(program.get_config_file_parsing_diagnostics());
    diagnostics.extend(program.get_program_diagnostics());
    for &file in program.get_source_files() {
        if production.contains(file.get().file_name(), loaded.root) {
            diagnostics.extend(program.get_syntactic_diagnostics(&Context::default(), Some(file)));
        }
    }
    diagnostics
}

pub fn fail_on_diagnostics(
    workspace: &Workspace,
    root: &str,
    diagnostics: &[P<Diagnostic>],
) -> Fallible {
    if diagnostics.is_empty() {
        return Ok(());
    }
    let mut positions: Map<(Option<SourceFile>, Option<u32>, i32), usize> = Map::default();
    let mut unique: Vec<P<Diagnostic>> = Vec::new();
    for &diagnostic in diagnostics {
        let key = (diagnostic.file(), diagnostic.pos(), diagnostic.code());
        match positions.get(&key) {
            Some(&index) => unique[index] = diagnostic,
            None => {
                positions.insert(key, unique.len());
                unique.push(diagnostic);
            }
        }
    }
    Err(describe(workspace, root, &unique))
}

fn describe(workspace: &Workspace, root: &str, diagnostics: &[P<Diagnostic>]) -> String {
    let options = FormattingOptions {
        compare_paths_options: ComparePathsOptions {
            current_directory: root.to_owned(),
            use_case_sensitive_file_names: true,
        },
        new_line: "\n".to_owned(),
    };
    let mut output = Vec::new();
    for (index, diagnostic) in diagnostics.iter().enumerate() {
        if index > 0 {
            output.push(b'\n');
        }
        format_diagnostic_with_color_and_context(&mut output, *diagnostic, &options);
    }
    let output = String::from_utf8_lossy(&output);
    format!(
        "TypeScript cannot safely analyze {}:\n{output}",
        workspace.name
    )
}

/// Imports whose types the rules read, so a missing one would hide violations.
pub struct CriticalImports {
    packages: Set<&'static str>,
    /// Modules that declare a registered sink, where every import matters.
    sink_modules: Set<&'static str>,
}

impl CriticalImports {
    pub fn new(workspace: &'static Workspace) -> Self {
        let mut packages: Set<&str> = RULE_CRITICAL_PACKAGES.into_iter().collect();
        let mut sink_modules: Set<&str> = Set::default();
        let outputs = workspace
            .compatibility_outputs
            .iter()
            .map(|output| &output.sink);
        let loggers = workspace
            .structured_loggers
            .iter()
            .map(|logger| &logger.sink);
        for sink in outputs
            .chain(loggers)
            .chain(&workspace.tagged_error_formatters)
        {
            match sink {
                CompatibilitySink::External(identity) => packages.insert(&identity.package),
                CompatibilitySink::Local(identity) => sink_modules.insert(&identity.module),
                CompatibilitySink::Workspace(sink) => packages.insert(&sink.package_name),
            };
        }
        for adapter in &workspace.open_protocol_adapters {
            packages.insert(&adapter.external_protocol.package);
        }
        Self {
            packages,
            sink_modules,
        }
    }

    fn includes(&self, specifier: &str) -> bool {
        self.packages.iter().any(|package| {
            specifier
                .strip_prefix(package)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
    }

    pub fn unresolved(&self, cx: &mut Cx, file: SourceFile) -> Vec<P<Diagnostic>> {
        let every_import = self.sink_modules.contains(cx.module_of(file).as_str());
        let mut diagnostics = Vec::new();
        each_node(file.node(), &mut |node| {
            let Some(specifier) = module_specifier(node) else {
                return;
            };
            if !every_import && !self.includes(specifier.txt()) {
                return;
            }
            if cx.symbol_at(specifier).is_none() {
                diagnostics.push(unresolved_module(file, specifier));
            }
        });
        diagnostics
    }
}

fn unresolved_module(file: SourceFile, specifier: Node) -> P<Diagnostic> {
    tsrs_ast::new_diagnostic(
        Some(file),
        tsrs_core::TextRange::new(specifier.start(), specifier.stop()),
        &tsrs_diagnostics::CANNOT_FIND_MODULE_0_OR_ITS_CORRESPONDING_TYPE_DECLARATIONS,
        &[&specifier.txt()],
    )
}

fn module_specifier(node: Node) -> Option<Node> {
    let specifier = match node.kind() {
        Kind::ImportDeclaration | Kind::ExportDeclaration => node.module_specifier(),
        Kind::ImportEqualsDeclaration => {
            let reference = node.as_import_equals_declaration().module_reference;
            is_external_module_reference(reference)
                .then(|| reference.expression())
                .flatten()
        }
        Kind::ImportType => {
            let argument = node.as_import_type_node().argument;
            is_literal_type_node(argument).then(|| argument.as_literal_type_node().literal)
        }
        Kind::CallExpression if node.inner().kind() == Kind::ImportKeyword => {
            let arguments = node.arguments();
            (arguments.len() == 1).then(|| arguments[0])
        }
        _ => None,
    };
    specifier.filter(|specifier| is_string_literal_like(*specifier))
}
