//! Glob matching with the results of Bun's `path.matchesGlob`, which Core's glob tool used.
//!
//! Like Bun, this matches in a loop until it comes to a group such as `{a,b}`. The loop does not try
//! every way to match, which shows in patterns like `*[!a]*`, where a class can also take a slash.
//!
//! For groups, a pattern becomes nodes that each go on with later ones. Matching fills a table of the
//! nodes that match the rest of the path, from its end to its start, so its time is bounded by the
//! length of the pattern times that of the path.

use std::collections::HashMap;

const HIDDEN_DOT: char = '\u{1}';
/// Building the nodes recurses into groups. Brackets that are nested deeper are literal.
const MAX_GROUP_DEPTH: usize = 200;

/// Matches like Bun, where wildcards also match names that start with a dot.
pub struct GlobMatcher {
    program: Program,
    /// The same pattern with each leading dot masked. It lets `[^.]` match a leading dot, and has
    /// other results only for patterns that exclude something.
    masked: Option<Program>,
}

impl GlobMatcher {
    pub fn new(pattern: &str) -> Self {
        Self {
            program: Program::new(pattern),
            masked: pattern
                .contains(['[', '!'])
                .then(|| Program::new(&mask_leading_dots(pattern))),
        }
    }

    pub fn matches(&self, path: &str) -> bool {
        self.program.matches(path)
            || self
                .masked
                .as_ref()
                .is_some_and(|masked| masked.matches(&mask_leading_dots(path)))
    }

    /// A pattern that ends with `/` or `/**` matches a path only with a slash after it.
    pub fn matches_entry(&self, path: &str) -> bool {
        self.matches(path) || self.matches(&format!("{path}/"))
    }
}

fn mask_leading_dots(text: &str) -> String {
    let mut previous = '/';
    text.chars()
        .map(|character| {
            let is_leading = previous == '/' && character == '.';
            previous = character;
            if is_leading { HIDDEN_DOT } else { character }
        })
        .collect()
}

type NodeId = usize;

enum Node {
    End,
    Literal(char, NodeId),
    /// `?`
    AnyCharacter(NodeId),
    Class(Class, NodeId),
    /// `*`
    Star(NodeId),
    /// Any text, with slashes.
    Anything(NodeId),
    /// Any text that ends with a slash.
    AnythingThenSlash(NodeId),
    NotAtEnd(NodeId),
    /// `{1..3}`
    Sequence(Sequence, NodeId),
    Choice(Vec<NodeId>),
    /// `!(a|b)`: `anything` matches, and none of the alternatives does.
    Not {
        anything: NodeId,
        alternatives: Vec<NodeId>,
    },
    /// The end of a repetition. Another one follows only if this one took something.
    RepeatEnd {
        next: NodeId,
        alternatives: Vec<NodeId>,
    },
}

struct Program {
    nodes: Vec<Node>,
    start: NodeId,
    tokens: Vec<Token>,
    required: String,
    is_negated: bool,
    is_empty: bool,
}

impl Program {
    fn new(pattern: &str) -> Self {
        let glob: Vec<char> = pattern.chars().collect();
        let bangs = glob
            .iter()
            .take_while(|character| **character == '!')
            .count();
        // The `!` of `!(a)` starts a group.
        let top = bangs - usize::from(bangs > 0 && glob.get(bangs) == Some(&'('));
        let mut builder = Builder {
            groups: find_groups(&glob, top),
            glob: &glob,
            nodes: vec![Node::End],
        };
        let part = Part {
            start: top,
            end: glob.len(),
            starts_segment: true,
            outside: Outside {
                index: glob.len(),
                after_slash: None,
            },
            is_top: true,
        };
        let tokens = builder.tokens(&part).into_iter().map(|(_, token)| token);
        let tokens: Vec<Token> = tokens.collect();
        let start = builder.add_part(&part, 0);
        Self {
            nodes: builder.nodes,
            start,
            required: required_text(&tokens),
            tokens,
            is_negated: top % 2 == 1,
            is_empty: glob.is_empty(),
        }
    }

    fn matches(&self, path: &str) -> bool {
        if self.is_empty {
            return path.is_empty();
        }
        if !path.contains(&self.required) {
            return self.is_negated;
        }
        let path: Vec<char> = path.chars().collect();
        let is_match = match run_loop(&self.tokens, &path) {
            LoopEnd::Matched => true,
            LoopEnd::Failed => false,
            LoopEnd::Group => {
                Table::new(self.nodes.len(), path.len()).fill(&self.nodes, &path, self.start)
            }
        };
        is_match != self.is_negated
    }
}

/// The longest text that every match contains.
fn required_text(tokens: &[Token]) -> String {
    let mut longest = String::new();
    let mut text = String::new();
    for token in tokens {
        match token {
            Token::Literal(character) if *character != '/' => text.push(*character),
            _ => text.clear(),
        }
        if text.len() > longest.len() {
            longest.clone_from(&text);
        }
    }
    longest
}

enum LoopEnd {
    Matched,
    Failed,
    /// It has come to a group, where the table takes over.
    Group,
}

/// A `*` or `**` to go back to, and the index of the path where it goes on.
#[derive(Clone, Copy)]
struct Wildcard {
    token: usize,
    index: usize,
}

/// Keeps one `*` and one `**` to go back to. A slash in the pattern or after a `*` drops the `*`.
fn run_loop(tokens: &[Token], path: &[char]) -> LoopEnd {
    let (mut at, mut index) = (0, 0);
    let mut wildcard: Option<Wildcard> = None;
    let mut globstar: Option<Wildcard> = None;
    while at < tokens.len() || index < path.len() {
        let character = path.get(index).copied();
        let takes_character = match (tokens.get(at), character) {
            (Some(Token::Anything), _) => return LoopEnd::Matched,
            (Some(Token::Star), _) => {
                wildcard = Some(Wildcard {
                    token: at,
                    index: index + 1,
                });
                if character == Some('/') {
                    wildcard = globstar;
                }
                at += 1;
                continue;
            }
            (
                Some(Token::Directories {
                    is_before_last_star,
                }),
                _,
            ) => {
                if *is_before_last_star && character.is_none() {
                    return LoopEnd::Failed;
                }
                let slash = path[index..].iter().position(|it| *it == '/');
                wildcard = Some(Wildcard {
                    token: at,
                    index: slash.map_or(path.len(), |slash| index + slash) + 1,
                });
                globstar = wildcard;
                at += 1;
                continue;
            }
            (Some(Token::Group { openings, .. }), _) => {
                let rest = &path[index..];
                if openings.is_empty() || openings.iter().any(|it| it.may_start(rest)) {
                    return LoopEnd::Group;
                }
                false
            }
            (Some(Token::Literal(wanted)), Some(character)) => *wanted == character,
            (Some(Token::AnyCharacter), Some(character)) => character != '/',
            (Some(Token::Class(class)), Some(character)) => class.has(character),
            _ => false,
        };
        if takes_character {
            if matches!(tokens[at], Token::Literal('/')) {
                wildcard = globstar;
            }
            at += 1;
            index += 1;
            continue;
        }
        let Some(last) = wildcard.filter(|last| last.index <= path.len()) else {
            return LoopEnd::Failed;
        };
        (at, index) = (last.token, last.index);
    }
    LoopEnd::Matched
}

/// Whether each node matches the rest of the path from each index. A second set of answers is for a
/// repetition that has not taken anything yet.
struct Table {
    width: usize,
    cells: Vec<bool>,
}

impl Table {
    fn new(nodes: usize, path_length: usize) -> Self {
        Self {
            width: nodes,
            cells: vec![false; nodes * 2 * (path_length + 1)],
        }
    }

    fn get(&self, node: NodeId, index: usize, is_idle: bool) -> bool {
        self.cells[(index * 2 + usize::from(is_idle)) * self.width + node]
    }

    fn fill(&mut self, nodes: &[Node], path: &[char], start: NodeId) -> bool {
        for index in (0..=path.len()).rev() {
            // Repetitions start idle, so those answers come first.
            for is_idle in [true, false] {
                for (id, node) in nodes.iter().enumerate() {
                    let answer = self.answer(node, id, path, index, is_idle);
                    self.cells[(index * 2 + usize::from(is_idle)) * self.width + id] = answer;
                }
            }
        }
        self.get(start, 0, false)
    }

    fn answer(&self, node: &Node, id: NodeId, path: &[char], index: usize, is_idle: bool) -> bool {
        let character = path.get(index).copied();
        let here = |node: NodeId| self.get(node, index, is_idle);
        let after = |node: NodeId| self.get(node, index + 1, false);
        match node {
            Node::End => character.is_none(),
            Node::Literal(wanted, next) => character == Some(*wanted) && after(*next),
            Node::AnyCharacter(next) => {
                character.is_some_and(|character| character != '/') && after(*next)
            }
            Node::Class(class, next) => {
                character.is_some_and(|character| class.has(character)) && after(*next)
            }
            Node::Star(next) => {
                here(*next) || character.is_some_and(|character| character != '/') && after(id)
            }
            Node::Anything(next) => here(*next) || character.is_some() && after(id),
            Node::AnythingThenSlash(next) => {
                character.is_some() && after(id) || character == Some('/') && after(*next)
            }
            Node::NotAtEnd(next) => character.is_some() && here(*next),
            Node::Sequence(sequence, next) => {
                sequence.has_nothing() && here(*next)
                    || (1..=sequence.longest.min(path.len() - index)).any(|length| {
                        self.get(*next, index + length, false)
                            && sequence.has(&path[index..index + length])
                    })
            }
            Node::Choice(choices) => choices.iter().any(|choice| here(*choice)),
            Node::Not {
                anything,
                alternatives,
            } => here(*anything) && !alternatives.iter().any(|alternative| here(*alternative)),
            Node::RepeatEnd { next, alternatives } => {
                here(*next)
                    || !is_idle
                        && alternatives
                            .iter()
                            .any(|alternative| self.get(*alternative, index, true))
            }
        }
    }
}

/// `{a,b}`, `?(a|b)`, `*(a|b)`, `+(a|b)`, `@(a|b)` or `!(a|b)`.
struct Group {
    kind: char,
    /// The start and end of each alternative.
    alternatives: Vec<(usize, usize)>,
    close: usize,
}

struct OpenGroup {
    at: usize,
    kind: char,
    alternatives: Vec<(usize, usize)>,
    alternative_start: usize,
}

/// The closed groups by the index where they start. Brackets that are not closed are literal.
fn find_groups(glob: &[char], top: usize) -> HashMap<usize, Group> {
    let mut found = HashMap::new();
    let mut open: Vec<OpenGroup> = Vec::new();
    let mut escaped = None;
    let mut index = top;
    while let Some(&character) = glob.get(index) {
        let at = index;
        index += 1;
        match character {
            '\\' => {
                escaped = Some(index);
                index += 1;
            }
            '[' => index = read_class(glob, at).map_or(index, |(_, end)| end),
            '*' if glob.get(index) == Some(&'*') => index += 1,
            '{' if open.len() < MAX_GROUP_DEPTH => open.push(OpenGroup {
                at,
                kind: '{',
                alternatives: Vec::new(),
                alternative_start: index,
            }),
            '(' if open.len() < MAX_GROUP_DEPTH
                && at > 0
                && escaped != Some(at - 1)
                && matches!(glob[at - 1], '?' | '*' | '+' | '@' | '!') =>
            {
                open.push(OpenGroup {
                    at: at - 1,
                    kind: glob[at - 1],
                    alternatives: Vec::new(),
                    alternative_start: index,
                });
            }
            ',' | '|' => {
                if let Some(group) = open.last_mut()
                    && (group.kind == '{') == (character == ',')
                {
                    group.alternatives.push((group.alternative_start, at));
                    group.alternative_start = index;
                }
            }
            '}' | ')' => {
                let is_closed_by = |group: &OpenGroup| (group.kind == '{') == (character == '}');
                let Some(depth) = open.iter().rposition(is_closed_by) else {
                    continue;
                };
                // Groups of the other kind that are still open inside it stay unclosed.
                open.truncate(depth + 1);
                let Some(mut group) = open.pop() else {
                    continue;
                };
                group.alternatives.push((group.alternative_start, at));
                found.insert(
                    group.at,
                    Group {
                        kind: group.kind,
                        alternatives: group.alternatives,
                        close: at,
                    },
                );
            }
            _ => {}
        }
    }
    found
}

/// What follows a group, for a `**` at the end of an alternative.
#[derive(Clone, Copy)]
struct Outside {
    index: usize,
    /// The node after the slash that follows the group.
    after_slash: Option<NodeId>,
}

/// The whole pattern, or an alternative of a group.
struct Part {
    start: usize,
    end: usize,
    starts_segment: bool,
    outside: Outside,
    is_top: bool,
}

enum Token {
    Literal(char),
    AnyCharacter,
    Class(Class),
    /// `*`, or a `**` that is not a whole segment.
    Star,
    /// `**/`
    Directories {
        is_before_last_star: bool,
    },
    /// `**` at the end
    Anything,
    /// `{**,a}/b`: the slash comes after the group.
    DirectoriesBeforeSlash,
    Group {
        starts_segment: bool,
        /// How each alternative starts. Empty when the group can match nothing.
        openings: Vec<Opening>,
    },
}

/// A quick check that lets Bun's loop pass by a group.
struct Opening {
    text: Vec<char>,
    class: Option<Class>,
}

impl Opening {
    fn may_start(&self, path: &[char]) -> bool {
        let class_fits = match (&self.class, path.first()) {
            (Some(class), Some(character)) => class.has(*character),
            _ => true,
        };
        class_fits && path.starts_with(&self.text)
    }
}

struct Builder<'a> {
    glob: &'a [char],
    groups: HashMap<usize, Group>,
    nodes: Vec<Node>,
}

impl Builder<'_> {
    fn add(&mut self, node: Node) -> NodeId {
        self.nodes.push(node);
        self.nodes.len() - 1
    }

    /// Adds the nodes for a part of the pattern that goes on with `next`, and returns the first one.
    fn add_part(&mut self, part: &Part, mut next: NodeId) -> NodeId {
        let mut after_slash = None;
        for (at, token) in self.tokens(part).into_iter().rev() {
            let following = next;
            let is_slash = matches!(token, Token::Literal('/'));
            next = match token {
                Token::Literal(character) => self.add(Node::Literal(character, next)),
                Token::AnyCharacter => self.add(Node::AnyCharacter(next)),
                Token::Class(class) => self.add(Node::Class(class, next)),
                Token::Star => self.add(Node::Star(next)),
                Token::Anything => self.add(Node::Anything(next)),
                Token::Directories {
                    is_before_last_star,
                } => {
                    if is_before_last_star {
                        next = self.add(Node::NotAtEnd(next));
                    }
                    let directories = self.add(Node::AnythingThenSlash(next));
                    self.add(Node::Choice(vec![next, directories]))
                }
                Token::DirectoriesBeforeSlash => {
                    let after = part.outside.after_slash.unwrap_or(next);
                    let directories = self.add(Node::AnythingThenSlash(after));
                    self.add(Node::Choice(vec![after, directories]))
                }
                Token::Group { starts_segment, .. } => {
                    self.add_group(at, starts_segment, part, after_slash, next)
                }
            };
            after_slash = is_slash.then_some(following);
        }
        next
    }

    fn add_group(
        &mut self,
        at: usize,
        starts_segment: bool,
        part: &Part,
        after_slash: Option<NodeId>,
        next: NodeId,
    ) -> NodeId {
        let Some(group) = self.groups.remove(&at) else {
            return next;
        };
        if let Some(sequence) = read_sequence(self.glob, &group) {
            return self.add(Node::Sequence(sequence, next));
        }
        let outside = if group.close + 1 == part.end && !part.is_top {
            part.outside
        } else {
            Outside {
                index: group.close + 1,
                after_slash,
            }
        };
        let is_repeat = matches!(group.kind, '*' | '+');
        let end = if is_repeat {
            self.add(Node::RepeatEnd {
                next,
                alternatives: Vec::new(),
            })
        } else {
            next
        };
        let starts: Vec<NodeId> = group
            .alternatives
            .iter()
            .map(|&(start, alternative_end)| {
                let alternative = Part {
                    start,
                    end: alternative_end,
                    starts_segment,
                    outside,
                    is_top: false,
                };
                self.add_part(&alternative, end)
            })
            .collect();
        if let Node::RepeatEnd { alternatives, .. } = &mut self.nodes[end] {
            alternatives.clone_from(&starts);
        }
        match group.kind {
            '!' => {
                let anything = self.add(Node::Star(next));
                self.add(Node::Not {
                    anything,
                    alternatives: starts,
                })
            }
            '?' | '*' => {
                let choices = std::iter::once(next).chain(starts).collect();
                self.add(Node::Choice(choices))
            }
            _ => self.add(Node::Choice(starts)),
        }
    }

    fn tokens(&self, part: &Part) -> Vec<(usize, Token)> {
        let glob = self.glob;
        let mut tokens = Vec::new();
        // The start of the part, or the end of the last group.
        let mut anchor = part.start;
        let mut index = part.start;
        while index < part.end {
            let at = index;
            let starts_segment = |index: usize| {
                if index == anchor && !part.is_top {
                    return part.starts_segment;
                }
                index <= anchor || glob[index - 1] == '/'
            };
            index += 1;
            if let Some(group) = self.groups.get(&at) {
                tokens.push((
                    at,
                    Token::Group {
                        starts_segment: starts_segment(at),
                        openings: self.openings(group),
                    },
                ));
                anchor = group.close;
                index = group.close + 1;
                continue;
            }
            let token = match glob[at] {
                '?' => Token::AnyCharacter,
                '[' => {
                    let Some((class, end)) = read_class(glob, at) else {
                        tokens.push((at, Token::Literal('[')));
                        continue;
                    };
                    index = end;
                    Token::Class(class)
                }
                '\\' if index < glob.len() => {
                    index += 1;
                    Token::Literal(unescape(glob[at + 1]))
                }
                // `**(a)` is `*` followed by `*(a)`.
                '*' if glob.get(index) == Some(&'*') && glob.get(index + 1) != Some(&'(') => {
                    let last = skip_globstars(glob, at);
                    index = last + 2;
                    let token =
                        self.globstar(part, last, anchor, !part.is_top && starts_segment(last));
                    if matches!(token, Token::Directories { .. }) {
                        index += 1;
                    }
                    token
                }
                '*' => Token::Star,
                character => Token::Literal(character),
            };
            tokens.push((at, token));
        }
        tokens
    }

    fn openings(&self, group: &Group) -> Vec<Opening> {
        if !matches!(group.kind, '{' | '@' | '+') || read_sequence(self.glob, group).is_some() {
            return Vec::new();
        }
        let is_plain =
            |character: &&char| character.is_ascii() && !"*?[{\\/!+@".contains(**character);
        group
            .alternatives
            .iter()
            .map(|&(start, end)| Opening {
                text: self.glob[start..end]
                    .iter()
                    .take_while(is_plain)
                    .copied()
                    .collect(),
                class: (self.glob[start] == '[')
                    .then(|| read_class(self.glob, start))
                    .flatten()
                    .map(|(class, _)| class),
            })
            .collect()
    }

    /// A `**` only matches slashes when it is a whole segment.
    fn globstar(&self, part: &Part, at: usize, anchor: usize, starts_segment: bool) -> Token {
        let glob = self.glob;
        let after = at + 2;
        let outside = if after == part.end && !part.is_top {
            part.outside
        } else {
            Outside {
                index: after,
                after_slash: None,
            }
        };
        if starts_segment && outside.index > after && glob.get(outside.index) == Some(&'/') {
            return Token::DirectoriesBeforeSlash;
        }
        let is_last = after == glob.len() || starts_segment && outside.index == glob.len();
        let is_segment = after.saturating_sub(anchor) < 3 || glob[after - 3] == '/';
        if is_segment && is_last {
            return Token::Anything;
        }
        if is_segment && glob[after] == '/' {
            return Token::Directories {
                is_before_last_star: glob[after..] == ['/', '*'],
            };
        }
        Token::Star
    }
}

/// `**/**` is the same as its last `**`.
fn skip_globstars(glob: &[char], mut at: usize) -> usize {
    while glob[at + 2..].starts_with(&['/', '*', '*', '/']) {
        at += 3;
    }
    if glob[at + 2..] == ['/', '*', '*'] {
        at += 3;
    }
    at
}

fn unescape(character: char) -> char {
    match character {
        'b' => '\u{8}',
        'n' => '\n',
        'r' => '\r',
        't' => '\t',
        other => other,
    }
}

struct Class {
    is_negated: bool,
    ranges: Vec<(char, char)>,
}

impl Class {
    fn has(&self, character: char) -> bool {
        let is_listed = self
            .ranges
            .iter()
            .any(|(low, high)| (*low..=*high).contains(&character));
        is_listed != self.is_negated
    }
}

/// The class that starts at `open` and the index after it, or `None` if it is not closed.
fn read_class(glob: &[char], open: usize) -> Option<(Class, usize)> {
    let mut index = open + 1;
    let is_negated = matches!(glob.get(index), Some('^' | '!'));
    index += usize::from(is_negated);
    let read = |index: &mut usize| {
        let mut character = *glob.get(*index)?;
        *index += 1;
        if character == '\\' {
            character = unescape(*glob.get(*index)?);
            *index += 1;
        }
        Some(character)
    };
    let mut ranges = Vec::new();
    while ranges.is_empty() || *glob.get(index)? != ']' {
        let low = read(&mut index)?;
        let is_range =
            glob.get(index) == Some(&'-') && glob.get(index + 1).is_some_and(|next| *next != ']');
        if !is_range {
            ranges.push((low, low));
            continue;
        }
        index += 1;
        ranges.push((low, read(&mut index)?));
    }
    Some((Class { is_negated, ranges }, index + 1))
}

/// `{1..3}`, `{a..e}`, `{1..9..2}` or `{01..10}`.
struct Sequence {
    from: i64,
    to: i64,
    step: u64,
    is_letters: bool,
    /// The length that zeros fill up to, or 0.
    width: usize,
    /// No number or letter of the sequence is longer.
    longest: usize,
}

fn read_sequence(glob: &[char], group: &Group) -> Option<Sequence> {
    let [(start, end)] = group.alternatives[..] else {
        return None;
    };
    if group.kind != '{' {
        return None;
    }
    let written: String = glob[start..end].iter().collect();
    let parts: Vec<&str> = written.split("..").collect();
    let (from, to, step) = match parts[..] {
        [from, to] => (from, to, 1),
        [from, to, step] => (from, to, read_number(step)?.checked_abs()?.max(1)),
        _ => return None,
    };
    let step = step.unsigned_abs();
    if let ([from], [to]) = (from.as_bytes(), to.as_bytes())
        && from.is_ascii_alphabetic()
        && to.is_ascii_alphabetic()
    {
        return Some(Sequence {
            from: i64::from(*from),
            to: i64::from(*to),
            step,
            is_letters: true,
            width: 0,
            longest: 1,
        });
    }
    let longest = from.len().max(to.len());
    Some(Sequence {
        from: read_number(from)?,
        to: read_number(to)?,
        step,
        is_letters: false,
        width: if is_padded(from) || is_padded(to) {
            longest
        } else {
            0
        },
        longest,
    })
}

fn digits_of(text: &str) -> &str {
    text.strip_prefix('-').unwrap_or(text)
}

fn read_number(text: &str) -> Option<i64> {
    let digits = digits_of(text);
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn is_padded(text: &str) -> bool {
    matches!(digits_of(text).as_bytes(), [b'0', next, ..] if next.is_ascii_digit())
}

impl Sequence {
    fn has_value(&self, value: i64) -> bool {
        (self.from.min(self.to)..=self.from.max(self.to)).contains(&value)
            && value.abs_diff(self.from).is_multiple_of(self.step)
    }

    /// bash expands the `\` in a range like `{A..z}` to nothing.
    fn has_nothing(&self) -> bool {
        self.is_letters && self.has_value(i64::from(b'\\'))
    }

    /// True when `text` is spelled exactly like one of the values.
    fn has(&self, text: &[char]) -> bool {
        if self.is_letters {
            return text[0] != '\\' && self.has_value(i64::from(u32::from(text[0])));
        }
        let text: String = text.iter().collect();
        let Some(value) = read_number(&text) else {
            return false;
        };
        let has_right_length = if is_padded(&text) {
            text.len() == self.width
        } else {
            text.len() >= self.width
        };
        let is_negative_zero = value == 0 && text.starts_with('-');
        self.has_value(value) && has_right_length && !is_negative_zero
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_matches(cases: &[(&str, &str, bool)]) {
        for (path, pattern, expected) in cases {
            assert_eq!(
                GlobMatcher::new(pattern).matches(path),
                *expected,
                "{path:?} with {pattern:?}"
            );
        }
    }

    #[test]
    fn matches_names_that_start_with_a_dot() {
        assert_matches(&[
            (".env", "**/*", true),
            (".env", "*", true),
            (".hidden/config.ts", "**/*.ts", true),
            ("src/.cache/x", "src/**", true),
            ("a/.env", "**/.*", true),
            (".github/ci.yml", ".github/**", true),
            ("src/a.ts", "**/*", true),
            ("src/a.ts", "*.ts", false),
            (".env", "*.ts", false),
            (".a", "[^.]a", true),
        ]);
    }

    #[test]
    fn matches_whole_segments_with_a_globstar() {
        assert_matches(&[
            ("a", "**", true),
            ("a", "a/**", false),
            ("a/", "a/**", true),
            ("a/b/c", "a/**/c", true),
            ("a/c", "a/**/c", true),
            ("a/b/c", "a/b**", false),
            ("a/", "**/*", false),
            ("b", "{**,a}/b", true),
            ("x/y/b", "{**,a}/b", true),
            ("x/y/b", "a**/b", false),
            ("x/ab", "**(a)/ab", true),
        ]);
    }

    #[test]
    fn matches_groups() {
        assert_matches(&[
            ("a.ts", "*.{ts,js}", true),
            ("ab", "{a,b{b,c}}*", true),
            ("aab", "+(a|b)", true),
            ("", "+(a|b)", false),
            ("", "*(a|b)", true),
            ("aa", "?(a)", false),
            ("b.ts", "!(a).ts", true),
            ("a.ts", "!(a).ts", false),
            ("a/b.ts", "!(a).ts", false),
            ("ab", "+(!(a))", false),
            ("{a", "{a", true),
            ("{a(b}", "{a(b}", false),
        ]);
    }

    #[test]
    fn matches_sequences() {
        assert_matches(&[
            ("2", "{1..3}", true),
            ("4", "{1..3}", false),
            ("07", "{01..10}", true),
            ("7", "{01..10}", false),
            ("3", "{1..9..2}", true),
            ("4", "{1..9..2}", false),
            ("-1", "{-1..2}", true),
            ("-0", "{-1..2}", false),
            ("c", "{a..e}", true),
        ]);
    }

    #[test]
    fn matches_classes_escapes_and_negations() {
        assert_matches(&[
            ("b", "[a-c]", true),
            ("b", "[!a-c]", false),
            ("]", "[]]", true),
            ("[a", "[a", true),
            ("*", "\\*", true),
            ("a", "\\*", false),
            ("\u{e9}", "?", true),
            ("a", "!a", false),
            ("b", "!a", true),
            ("a", "!!a", true),
            ("", "", true),
            ("a", "", false),
        ]);
    }

    /// Bun does not try every way to match when a class can take a slash.
    #[test]
    fn stops_where_the_loop_of_bun_stops() {
        assert_matches(&[
            ("a/b", "*[!a]*", true),
            ("ax/b", "*[!a]*", false),
            ("a/b.ts", "*[!a]*.ts", true),
            ("b/x y/q.ts", "*[!a]*/*.{ts,js}", false),
            ("aa", "****/**/", false),
        ]);
    }

    #[test]
    fn reads_deep_groups_without_using_up_the_stack() {
        let depth = 50_000;
        let pattern = format!("{}a{}", "{".repeat(depth), "}".repeat(depth));
        assert!(!GlobMatcher::new(&pattern).matches("b"));
    }
}
