//! A syntactic C# index, intentionally narrower than compiler binding. Resolve
//! only visible, unique top-level types. Never link by filenames or comments.
use super::{
    label, read_source, Relation, StructureSnapshot, StructureType, MAX_BYTES, MAX_LINKS,
    MAX_MEMBERS, MAX_TEST_VARIANTS, MAX_TYPES,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    rc::Rc,
    time::{Duration, Instant},
};
use tree_sitter::{Node, Parser};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key {
    name: String,
    arity: usize,
}

struct Reference {
    key: Key,
    kind: Relation,
    line: usize,
    caller: String,
    callee: String,
    access: Option<String>,
}

#[derive(Default)]
struct Pending {
    imports: Rc<Vec<String>>,
    references: Vec<Reference>,
}

fn text<'a>(node: Node<'_>, source: &'a [u8]) -> &'a str {
    if node.byte_range().len() > 196 {
        return "";
    }
    node.utf8_text(source)
        .unwrap_or_default()
        .trim_start_matches('@')
}
fn field<'a>(n: Node<'_>, key: &str, s: &'a [u8]) -> &'a str {
    n.child_by_field_name(key)
        .map(|n| text(n, s))
        .unwrap_or_default()
}
fn children(n: Node<'_>) -> Vec<Node<'_>> {
    n.named_children(&mut n.walk())
        .filter(|c| c.kind() != "comment")
        .collect()
}
fn type_kind(n: Node<'_>) -> Option<&'static str> {
    Some(match n.kind() {
        "class_declaration" => "class",
        "record_declaration" => "record",
        "interface_declaration" => "interface",
        "struct_declaration" => "struct",
        "enum_declaration" => "enum",
        "delegate_declaration" => "delegate",
        _ => return None,
    })
}

fn type_key(n: Node<'_>, source: &[u8]) -> Option<Key> {
    let (name, arity) = match n.kind() {
        "identifier" => (text(n, source), 0),
        "member_access_expression" => {
            let p = text(n, source);
            if !p
                .split('.')
                .all(|s| !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || c == '_'))
            {
                return None;
            }
            (p, 0)
        }
        "generic_name" => {
            let name = text(n.named_child(0)?, source);
            let args = n.named_child(1)?;
            (name, args.named_child_count())
        }
        "qualified_name" => {
            let prefix = field(n, "qualifier", source).trim_start_matches("global::");
            if !label(prefix) {
                return None;
            }
            let part = type_key(n.child_by_field_name("name")?, source)?;
            let name = format!("{prefix}.{}", part.name);
            return label(&name).then_some(Key {
                name,
                arity: part.arity,
            });
        }
        "alias_qualified_name" if text(n, source).starts_with("global::") => {
            return type_key(n.child_by_field_name("name")?, source);
        }
        _ => return None,
    };
    label(name).then(|| Key {
        name: name.to_owned(),
        arity,
    })
}

struct Collector<'a> {
    bytes: &'a [u8],
    pending: Pending,
    // A None binding also shadows a field or static type with this name.
    fields: HashMap<String, Option<Key>>,
    locals: Vec<(String, Option<Key>)>,
    member: String,
    remaining: &'a mut usize,
    truncated: bool,
}
impl Collector<'_> {
    fn push(&mut self, key: Key, kind: Relation, at: Node<'_>, callee: &str) {
        if *self.remaining == 0 {
            self.truncated = true;
            return;
        }
        *self.remaining -= 1;
        self.pending.references.push(Reference {
            key,
            kind,
            line: at.start_position().row + 1,
            caller: self.member.clone(),
            callee: callee.to_owned(),
            access: (at.kind() == "member_access_expression")
                .then(|| text(at, self.bytes).to_owned()),
        });
    }

    fn bind(&mut self, n: Node<'_>, is_field: bool) {
        let ty = n.child_by_field_name("type");
        let key = ty.and_then(|t| type_key(t, self.bytes));
        let mut register = |child: Node<'_>| {
            let name = field(child, "name", self.bytes);
            if !label(name) {
                return;
            }
            let inferred = if ty.is_some_and(|t| t.kind() == "implicit_type") {
                children(child)
                    .iter()
                    .find(|c| c.kind() == "object_creation_expression")
                    .and_then(|c| c.child_by_field_name("type"))
                    .and_then(|c| type_key(c, self.bytes))
            } else {
                None
            };
            let value = key.clone().or(inferred);
            if is_field {
                self.fields.insert(name.to_owned(), value);
            } else {
                self.locals.push((name.to_owned(), value));
            }
        };
        if n.kind() == "variable_declaration" {
            for child in children(n)
                .into_iter()
                .filter(|c| c.kind() == "variable_declarator")
            {
                register(child);
            }
        } else {
            register(n);
        }
    }

    fn receiver(&self, expr: Node<'_>) -> Option<Key> {
        // Only explicit type names or a directly typed receiver. No fluent
        // chains, reflection, dynamic dispatch or inference from a field name.
        if expr.kind() == "identifier" {
            let raw = text(expr, self.bytes);
            if let Some((_, k)) = self.locals.iter().rev().find(|(name, _)| name == raw) {
                return k.clone();
            }
            if let Some(k) = self.fields.get(raw) {
                return k.clone();
            }
        }
        if expr.kind() == "member_access_expression"
            && text(expr, self.bytes).starts_with("this.")
            && !text(expr, self.bytes)[5..].contains('.')
        {
            return self
                .fields
                .get(field(expr, "name", self.bytes))
                .cloned()
                .flatten();
        }
        type_key(expr, self.bytes)
    }

    fn invocation(&mut self, n: Node<'_>) {
        let Some(f) = n.child_by_field_name("function") else {
            return;
        };
        let (receiver, name) = match f.kind() {
            "member_access_expression" => (
                f.child_by_field_name("expression"),
                f.child_by_field_name("name"),
            ),
            "conditional_access_expression" => {
                let binding = children(f)
                    .into_iter()
                    .find(|c| c.kind() == "member_binding_expression");
                (
                    f.child_by_field_name("condition"),
                    binding.and_then(|c| c.child_by_field_name("name")),
                )
            }
            _ => return,
        };
        let Some(receiver) = receiver.and_then(|c| self.receiver(c)) else {
            return;
        };
        let Some(target) = name.and_then(|c| type_key(c, self.bytes)) else {
            return;
        };
        self.push(receiver, Relation::Calls, n, &target.name);
    }

    fn walk(&mut self, n: Node<'_>, depth: usize) {
        if depth > 120 || *self.remaining == 0 {
            self.truncated = true;
            return;
        }
        if type_kind(n).is_some()
            || matches!(
                n.kind(),
                "comment" | "string_literal" | "verbatim_string_literal" | "attribute_list"
            )
        {
            return;
        }
        let mark = self.locals.len();
        let is_scope = matches!(
            n.kind(),
            "method_declaration"
                | "constructor_declaration"
                | "block"
                | "if_statement"
                | "for_statement"
                | "foreach_statement"
                | "local_function_statement"
                | "lambda_expression"
                | "accessor_declaration"
                | "catch_clause"
                | "switch_section"
                | "using_statement"
        );
        match n.kind() {
            "variable_declaration"
                if n.parent().is_none_or(|p| p.kind() != "field_declaration") =>
            {
                self.bind(n, false)
            }
            "parameter" | "declaration_pattern" | "foreach_statement" => self.bind(n, false),
            "invocation_expression" => self.invocation(n),
            "member_access_expression"
                if n.parent()
                    .is_none_or(|p| p.kind() != "invocation_expression") =>
            {
                if let Some(expr) = n.child_by_field_name("expression") {
                    if let Some(key) = type_key(expr, self.bytes) {
                        if !self.fields.contains_key(&key.name)
                            && !self.locals.iter().any(|(name, _)| name == &key.name)
                        {
                            self.push(key, Relation::Uses, n, "");
                        }
                    }
                }
            }
            _ => {}
        }
        let mut cursor = n.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named() {
                    let field = cursor.field_name();
                    let relation = match (n.kind(), field) {
                        ("base_list", _) => Some(Relation::Inherits),
                        ("object_creation_expression", Some("type")) => Some(Relation::Creates),
                        (_, Some("type" | "returns"))
                        | (
                            "type_argument_list" | "nullable_type" | "array_type"
                            | "type_of_expression" | "type_constraint",
                            _,
                        )
                        | ("as_expression" | "is_expression", Some("right")) => {
                            Some(Relation::Uses)
                        }
                        _ => None,
                    };
                    if let Some(kind) = relation {
                        if let Some(key) = type_key(child, self.bytes) {
                            self.push(key, kind, child, "");
                        }
                    }
                    self.walk(child, depth + 1);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        if is_scope {
            self.locals.truncate(mark);
        }
    }
}

struct Scan<'a> {
    snapshot: &'a mut StructureSnapshot,
    pending: Vec<Pending>,
    remaining: usize,
    methods: usize,
}

impl Scan<'_> {
    fn declaration(
        &mut self,
        node: Node<'_>,
        file: usize,
        bytes: &[u8],
        namespace: &str,
        imports: Rc<Vec<String>>,
    ) {
        if self.pending.len() >= MAX_TYPES {
            self.snapshot.truncated = true;
            return;
        }
        let Some(kind) = type_kind(node) else { return };
        let Some(id) = node.child_by_field_name("name") else {
            self.snapshot.skipped += 1;
            return;
        };
        let name = text(id, bytes);
        let arity = children(node)
            .iter()
            .find(|n| n.kind() == "type_parameter_list")
            .map_or(0, |n| n.named_child_count());
        if !label(name) || arity > 128 || (!namespace.is_empty() && !label(namespace)) {
            self.snapshot.skipped += 1;
            return;
        }
        let mut decl = StructureType {
            file,
            line: id.start_position().row + 1,
            namespace: namespace.to_owned(),
            name: name.to_owned(),
            arity,
            kind: kind.to_owned(),
            methods: vec![],
            method_hashes: vec![],
            tests: vec![],
            tags: vec![],
        };
        let edit_mode = self.snapshot.files[file].path.split('/').any(|part| {
            part.eq_ignore_ascii_case("EditMode") || part.eq_ignore_ascii_case("Editor")
        });
        let mut collector = Collector {
            bytes,
            pending: Pending {
                imports,
                ..Default::default()
            },
            fields: HashMap::new(),
            locals: vec![],
            member: String::new(),
            remaining: &mut self.remaining,
            truncated: false,
        };
        let body = node.child_by_field_name("body");
        let members = body.map(children).unwrap_or_default();
        for child in &members {
            match child.kind() {
                "property_declaration" => collector.bind(*child, true),
                "field_declaration" => {
                    for var in children(*child)
                        .iter()
                        .filter(|t| t.kind() == "variable_declaration")
                    {
                        collector.bind(*var, true);
                    }
                }
                _ => {}
            }
        }
        for child in children(node) {
            if Some(child) == body {
                continue;
            }
            if node.child_by_field_name("type") == Some(child) {
                if let Some(key) = type_key(child, bytes) {
                    collector.push(key, Relation::Uses, child, "");
                }
            }
            collector.walk(child, 0);
        }
        for child in members {
            if type_kind(child).is_some() {
                continue;
            }
            collector.locals.clear();
            collector.member.clear();
            if matches!(
                child.kind(),
                "method_declaration" | "constructor_declaration" | "property_declaration"
            ) {
                if let Some(name) = child
                    .child_by_field_name("name")
                    .filter(|id| label(text(*id, bytes)))
                {
                    collector.member = text(name, bytes).to_owned();
                    if child.kind() != "property_declaration" {
                        if self.methods < MAX_MEMBERS {
                            // Use the parsed declaration, including its body and attributes. Line
                            // shifts elsewhere in the file must not change this fingerprint.
                            decl.method_hashes
                                .push(format!("{:x}", Sha256::digest(&bytes[child.byte_range()])));
                            if child.kind() == "method_declaration" {
                                use crate::unity_editor::{test_declaration, TestDeclaration::*};
                                if let Some(attr) = test_declaration(child, bytes) {
                                    let eligible = edit_mode
                                        && arity == 0
                                        && kind == "class"
                                        && child.child_by_field_name("type_parameters").is_none();
                                    let variants = match attr {
                                        Plain
                                            if eligible
                                                && child
                                                    .child_by_field_name("parameters")
                                                    .is_some_and(|p| {
                                                        p.named_child_count() == 0
                                                    }) =>
                                        {
                                            Some(0)
                                        }
                                        Cases(n) if eligible && n <= MAX_TEST_VARIANTS => Some(n),
                                        _ => None,
                                    };
                                    decl.tests.push((decl.methods.len(), variants));
                                }
                            }
                            decl.methods
                                .push((collector.member.clone(), name.start_position().row + 1));
                            self.methods += 1;
                        } else {
                            collector.truncated = true;
                        }
                    }
                }
            }
            collector.walk(child, 0);
        }
        self.snapshot.truncated |= collector.truncated;
        self.pending.push(collector.pending);
        self.snapshot.types.push(decl);
    }

    fn scope(
        &mut self,
        scope: Node<'_>,
        file: usize,
        bytes: &[u8],
        prefix: &str,
        imports: &[String],
        depth: usize,
    ) {
        if depth > 40 {
            self.snapshot.truncated = true;
            return;
        }
        let mut ns = prefix.to_owned();
        let mut using = imports.to_vec();
        let items = children(scope);
        for n in &items {
            if n.kind() == "using_directive" && n.child_by_field_name("name").is_none() {
                if let Some(name) = n
                    .named_child(0)
                    .map(|s| text(s, bytes))
                    .filter(|s| label(s))
                {
                    if using.len() < 128 {
                        using.push(name.to_owned());
                    } else {
                        self.snapshot.truncated = true;
                    }
                }
            } else if n.kind() == "file_scoped_namespace_declaration" {
                ns = field(*n, "name", bytes).to_owned();
            }
        }
        let using = Rc::new(using);
        for n in items {
            if type_kind(n).is_some() {
                self.declaration(n, file, bytes, &ns, using.clone());
            } else if n.kind() == "namespace_declaration" {
                let name = field(n, "name", bytes);
                let child = if ns.is_empty() {
                    name.to_owned()
                } else {
                    format!("{ns}.{name}")
                };
                if let Some(body) = n.child_by_field_name("body") {
                    self.scope(body, file, bytes, &child, &using, depth + 1);
                }
            } else if n.kind().starts_with("preproc_") {
                self.scope(n, file, bytes, &ns, &using, depth + 1);
            }
        }
    }

    fn link(self) {
        let g = self.snapshot;
        let mut index: HashMap<(&str, usize), Vec<usize>> = HashMap::new();
        for (id, t) in g.types.iter().enumerate() {
            index.entry((&t.name, t.arity)).or_default().push(id);
        }
        let namespaces: HashSet<_> = g.types.iter().map(|t| t.namespace.as_str()).collect();
        for (from, pending) in self.pending.into_iter().enumerate() {
            let src = &g.types[from];
            let origin = g.files[src.file].assembly;
            let mut seen = HashSet::new();
            for r in pending.references {
                // A qualifier such as App.Core may name a namespace even if
                // a class called App is also visible through a using directive.
                if r.access.as_deref().is_some_and(|p| namespaces.contains(p)) {
                    continue;
                }
                let (prefix, name) = r
                    .key
                    .name
                    .rsplit_once('.')
                    .unwrap_or(("", r.key.name.as_str()));
                let Some(ids) = index.get(&(name, r.key.arity)) else {
                    continue;
                };
                // The nearest namespace wins. A tie (including partial types)
                // is not evidence for picking a particular file.
                let mut dest = None;
                let mut best = usize::MAX;
                let mut ambiguous = false;
                for &id in ids {
                    let target = &g.types[id];
                    let owner = g.files[target.file].assembly;
                    if let (Some(a), Some(b)) = (origin, owner) {
                        if a != b && !g.assemblies[a].references.contains(&b) {
                            continue;
                        }
                    }
                    let namespace = &target.namespace;
                    let priority = if !prefix.is_empty() {
                        if prefix != namespace {
                            continue;
                        }
                        0
                    } else if namespace == &src.namespace {
                        0
                    } else if !namespace.is_empty()
                        && src
                            .namespace
                            .strip_prefix(namespace)
                            .is_some_and(|s| s.starts_with('.'))
                    {
                        src.namespace.len() - namespace.len()
                    } else if pending.imports.contains(namespace) {
                        256
                    } else if namespace.is_empty() {
                        257
                    } else {
                        continue;
                    };
                    if priority < best {
                        best = priority;
                        dest = Some(id);
                        ambiguous = false;
                    } else if priority == best {
                        ambiguous = true;
                    }
                }
                if ambiguous {
                    g.ambiguous += 1;
                    continue;
                }
                let Some(to) = dest.filter(|&id| id != from) else {
                    continue;
                };
                let target = &g.types[to];
                let mut kind = r.kind;
                if kind == Relation::Inherits
                    && src.kind != "interface"
                    && target.kind == "interface"
                {
                    kind = Relation::Implements;
                }
                if kind == Relation::Calls && !target.methods.iter().any(|(m, _)| m == &r.callee) {
                    continue;
                }
                let caller = if matches!(kind, Relation::Calls | Relation::Creates) {
                    r.caller.clone()
                } else {
                    String::new()
                };
                if !seen.insert((to, kind, caller, r.callee.clone())) {
                    continue;
                }
                if g.links.len() >= MAX_LINKS {
                    g.truncated = true;
                    return;
                }
                g.links.push((from, to, kind, r.line, r.caller, r.callee));
            }
        }
    }
}

pub(super) fn extract(
    root: &Path,
    entry: &str,
    view: &mut StructureSnapshot,
) -> Result<(), String> {
    let mut scan = Scan {
        snapshot: view,
        pending: Vec::new(),
        remaining: 100_000,
        methods: 0,
    };
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_c_sharp::LANGUAGE.into())
        .map_err(|_| "CANVAS_STRUCTURE_PARSER")?;
    let mut budget = MAX_BYTES;
    let start = Instant::now();
    let files = std::mem::take(&mut scan.snapshot.files);
    for mut f in files {
        let Some(bytes) = read_source(root, &f.path) else {
            if f.path == entry {
                return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
            }
            scan.snapshot.skipped += 1;
            continue;
        };
        if bytes.len() > budget
            || scan.pending.len() >= MAX_TYPES
            || scan.remaining == 0
            || start.elapsed() > Duration::from_secs(15)
        {
            scan.snapshot.truncated = true;
            break;
        }
        budget -= bytes.len();
        let deadline = Instant::now() + Duration::from_secs(2);
        let Some(tree) = parser.parse_with_options(
            &mut |i, _| bytes.get(i..).unwrap_or_default(),
            None,
            Some(tree_sitter::ParseOptions::new().progress_callback(
                &mut |_: &tree_sitter::ParseState| {
                    if Instant::now() > deadline {
                        std::ops::ControlFlow::Break(())
                    } else {
                        std::ops::ControlFlow::Continue(())
                    }
                },
            )),
        ) else {
            parser.reset();
            if f.path == entry {
                return Err("CANVAS_STRUCTURE_PARSER".into());
            }
            scan.snapshot.skipped += 1;
            continue;
        };
        if tree.root_node().has_error() {
            scan.snapshot.skipped += 1;
        }
        let file = scan.snapshot.files.len();
        f.digest = format!("{:x}", Sha256::digest(&bytes));
        scan.snapshot.files.push(f);
        scan.scope(tree.root_node(), file, &bytes, "", &[], 0);
    }
    scan.link();
    Ok(())
}
