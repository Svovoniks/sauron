//! Splits a SQL script into statements on top-level semicolons, like splitSqlRanges in src/lib/sql/splitStatements.ts.
//!
//! Semicolons inside strings, quoted identifiers, comments and (Postgres) dollar-quoted strings do not split.
//! Chunks with only whitespace and comments are dropped; an unterminated construct swallows the rest.

use crate::model::DbType;

fn is_ident_char(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || !c.is_ascii())
}

fn is_tag_start(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || !c.is_ascii())
}

fn is_tag_char(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || !c.is_ascii())
}

pub fn split(sql: &str, dialect: DbType) -> Vec<String> {
    let pg = dialect == DbType::Postgres;
    let ch = dialect == DbType::Clickhouse;
    let s: Vec<char> = sql.chars().collect();
    let n = s.len();
    let at = |i: usize| s.get(i).copied();
    let mut statements = Vec::new();
    let mut start = 0;
    let mut has_content = false;
    let mut flush = |start: &mut usize, end: usize, has_content: &mut bool| {
        if *has_content {
            let text: String = s[*start..end].iter().collect::<String>().trim().to_string();
            if !text.is_empty() {
                statements.push(text);
            }
        }
        *has_content = false;
        *start = end + 1;
    };

    // Index just past the closing quote, or n when unterminated.
    let skip_quoted = |from: usize, quote: char, backslash: bool| -> usize {
        let mut j = from;
        while j < n {
            if backslash && s[j] == '\\' {
                j += 2;
            } else if s[j] == quote {
                if at(j + 1) == Some(quote) {
                    j += 2;
                } else {
                    return j + 1;
                }
            } else {
                j += 1;
            }
        }
        n
    };
    let skip_line = |from: usize| -> usize { (from..n).find(|&j| s[j] == '\n').unwrap_or(n) };
    // from points just past the opening slash-star; Postgres block comments nest.
    let skip_block = |from: usize| -> usize {
        let mut depth = 1;
        let mut j = from;
        while j < n {
            if s[j] == '*' && at(j + 1) == Some('/') {
                j += 2;
                depth -= 1;
                if depth == 0 {
                    return j;
                }
            } else if pg && s[j] == '/' && at(j + 1) == Some('*') {
                j += 2;
                depth += 1;
            } else {
                j += 1;
            }
        }
        n
    };
    // The full tag of a dollar-quote opener at from, including both dollar signs.
    let dollar_tag = |from: usize| -> Option<Vec<char>> {
        if from > 0 && is_ident_char(at(from - 1)) {
            return None;
        }
        let mut j = from + 1;
        if at(j) == Some('$') {
            return Some(vec!['$', '$']);
        }
        if !is_tag_start(at(j)) {
            return None;
        }
        while is_tag_char(at(j)) {
            j += 1;
        }
        (at(j) == Some('$')).then(|| s[from..=j].to_vec())
    };

    let mut i = 0;
    while i < n {
        let c = s[i];
        if c == ';' {
            flush(&mut start, i, &mut has_content);
            i += 1;
        } else if c == '\'' {
            has_content = true;
            let backslash = if pg {
                i > 0 && matches!(s[i - 1], 'e' | 'E') && !(i > 1 && is_ident_char(at(i - 2)))
            } else {
                ch
            };
            i = skip_quoted(i + 1, '\'', backslash);
        } else if c == '"' || c == '`' {
            has_content = true;
            i = skip_quoted(i + 1, c, ch);
        } else if c == '-' && at(i + 1) == Some('-') {
            i = skip_line(i + 2);
        } else if ch && c == '#' {
            i = skip_line(i + 1);
        } else if c == '/' && at(i + 1) == Some('*') {
            i = skip_block(i + 2);
        } else if pg && c == '$' {
            has_content = true;
            match dollar_tag(i) {
                None => i += 1,
                Some(tag) => {
                    let body = i + tag.len();
                    i = (body..n).find(|&j| s[j..].starts_with(&tag)).map_or(n, |j| j + tag.len());
                }
            }
        } else {
            if !c.is_whitespace() {
                has_content = true;
            }
            i += 1;
        }
    }
    flush(&mut start, n, &mut has_content);
    statements
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_on_top_level_semicolons_only() {
        assert_eq!(split("select 1; select ';' ; -- x;\n", DbType::Postgres), ["select 1", "select ';'"]);
        assert_eq!(split("do $f$ begin; end $f$; select $$a;b$$", DbType::Postgres), ["do $f$ begin; end $f$", "select $$a;b$$"]);
        assert_eq!(split("select E'\\';'; select 2", DbType::Postgres), ["select E'\\';'", "select 2"]);
        assert_eq!(split("/* a; /* b; */ c; */ select 1", DbType::Postgres), ["/* a; /* b; */ c; */ select 1"]);
        assert_eq!(split("SET a = 1; # c;\nselect 'x\\';'", DbType::Clickhouse), ["SET a = 1", "# c;\nselect 'x\\';'"]);
        assert!(split(" ; -- only a comment", DbType::Postgres).is_empty());
    }
}
