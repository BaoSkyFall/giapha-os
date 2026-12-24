//! The `SyntaxError` message `JSON.parse` (V8) gives for malformed JSON. API clients saw that
//! text in 400 responses for unparsable bodies, so the Rust port reproduces it.

const CONTEXT: usize = 10;

#[derive(Clone, Copy, PartialEq)]
enum Token {
    Str,
    Number,
    Eos,
    Other,
}

struct Scanner<'a> {
    src: &'a [u16],
    pos: usize,
}

type Scan = Result<(), String>;

fn is(c: Option<u16>, ch: char) -> bool {
    c == Some(ch as u16)
}

fn is_digit(c: Option<u16>) -> bool {
    c.is_some_and(|c| (b'0' as u16..=b'9' as u16).contains(&c))
}

impl Scanner<'_> {
    fn cur(&self) -> Option<u16> {
        self.src.get(self.pos).copied()
    }

    fn next(&mut self) -> Option<u16> {
        self.pos = (self.pos + 1).min(self.src.len());
        self.cur()
    }

    fn skip_whitespace(&mut self) {
        while self.cur().is_some_and(|c| matches!(c, 0x20 | 0x09 | 0x0a | 0x0d)) {
            self.pos += 1;
        }
    }

    fn token(&self) -> Token {
        match self.cur() {
            None => Token::Eos,
            Some(c) if c == b'"' as u16 => Token::Str,
            Some(c) if c == b'-' as u16 || is_digit(Some(c)) => Token::Number,
            Some(_) => Token::Other,
        }
    }

    fn located(&self, what: &str) -> String {
        let before = &self.src[..self.pos];
        let (mut line, mut line_start) = (1, 0);
        for (i, c) in before.iter().enumerate() {
            let crlf = *c == 0x0d && self.src.get(i + 1) == Some(&0x0a);
            if (*c == 0x0d && !crlf) || *c == 0x0a {
                line += 1;
                line_start = i + 1;
            }
        }
        format!("{what} in JSON at position {} (line {line} column {})", self.pos, self.pos - line_start + 1)
    }

    /// The message for an unexpected token at the cursor when no specific one applies.
    fn unexpected(&self) -> String {
        let text = |units: &[u16]| String::from_utf16_lossy(units);
        match self.token() {
            Token::Eos => "Unexpected end of JSON input".into(),
            Token::Number => self.located("Unexpected number"),
            Token::Str => self.located("Unexpected string"),
            Token::Other => {
                let source = text(self.src);
                if ["NaN", "Infinity", "undefined", "[object Object]"].contains(&source.as_str()) {
                    return format!("\"{source}\" is not valid JSON");
                }
                let (pos, len) = (self.pos, self.src.len());
                let token = text(&self.src[pos..pos + 1]);
                if len < CONTEXT * 2 + 1 {
                    format!("Unexpected token '{token}', \"{source}\" is not valid JSON")
                } else if pos < CONTEXT {
                    format!("Unexpected token '{token}', \"{}\"... is not valid JSON", text(&self.src[..pos + CONTEXT]))
                } else if pos < len - CONTEXT {
                    format!("Unexpected token '{token}', ...\"{}\"... is not valid JSON", text(&self.src[pos - CONTEXT..pos + CONTEXT]))
                } else {
                    format!("Unexpected token '{token}', ...\"{}\" is not valid JSON", text(&self.src[pos - CONTEXT..]))
                }
            }
        }
    }

    fn expect(&mut self, ch: char, message: &str) -> Scan {
        if is(self.cur(), ch) {
            self.pos += 1;
            Ok(())
        } else {
            Err(self.located(message))
        }
    }

    fn check(&mut self, ch: char) -> bool {
        self.skip_whitespace();
        let hit = is(self.cur(), ch);
        if hit {
            self.pos += 1;
        }
        hit
    }

    fn string(&mut self) -> Scan {
        self.pos += 1; // opening quote
        loop {
            match self.cur() {
                None => return Err(self.located("Unterminated string")),
                Some(0x22) => {
                    self.pos += 1;
                    return Ok(());
                }
                Some(0x5c) => match self.next() {
                    Some(c) if c == b'u' as u16 => {
                        for _ in 0..4 {
                            let hex = self.next().and_then(|c| char::from_u32(c as u32)).is_some_and(|c| c.is_ascii_hexdigit());
                            if !hex {
                                return Err(self.located("Bad Unicode escape"));
                            }
                        }
                        self.pos += 1;
                    }
                    Some(c) if "\"\\/bfnrt".encode_utf16().any(|e| e == c) => self.pos += 1,
                    None => return Err(self.unexpected()),
                    Some(_) => return Err(self.located("Bad escaped character")),
                },
                Some(c) if c < 0x20 => return Err(self.located("Bad control character in string literal")),
                Some(_) => self.pos += 1,
            }
        }
    }

    fn number(&mut self) -> Scan {
        let number_part = |c: Option<u16>| is_digit(c) || ['.', 'e', 'E', '-', '+'].iter().any(|ch| is(c, *ch));
        let mut c = self.cur();
        let negative = is(c, '-');
        if negative {
            c = self.next();
        }
        if is(c, '0') {
            c = self.next();
            if is_digit(c) {
                return Err(self.located("Unexpected number"));
            }
            if !number_part(c) {
                return Ok(());
            }
        } else {
            let start = self.pos;
            while is_digit(self.cur()) {
                self.pos += 1;
            }
            if start == self.pos {
                return Err(self.located("No number after minus sign"));
            }
        }
        if is(self.cur(), '.') {
            if !is_digit(self.next()) {
                return Err(self.located("Unterminated fractional number"));
            }
            while is_digit(self.cur()) {
                self.pos += 1;
            }
        }
        if is(self.cur(), 'e') || is(self.cur(), 'E') {
            let mut c = self.next();
            if is(c, '-') || is(c, '+') {
                c = self.next();
            }
            if !is_digit(c) {
                return Err(self.located("Exponent part is missing a number"));
            }
            while is_digit(self.cur()) {
                self.pos += 1;
            }
        }
        Ok(())
    }

    fn literal(&mut self, word: &str) -> Scan {
        let units: Vec<u16> = word.encode_utf16().collect();
        if self.src[self.pos..].starts_with(&units) {
            self.pos += units.len();
            return Ok(());
        }
        self.pos += 1;
        for expected in &units[1..] {
            match self.cur() {
                None => break,
                Some(c) if c != *expected => return Err(self.unexpected()),
                Some(_) => self.pos += 1,
            }
        }
        Err("Unexpected end of JSON input".into())
    }

    fn property_key(&mut self, message: &str) -> Scan {
        self.skip_whitespace();
        if self.token() != Token::Str {
            return Err(self.located(message));
        }
        self.string()?;
        self.skip_whitespace();
        self.expect(':', "Expected ':' after property name")
    }

    fn value(&mut self) -> Scan {
        // open containers: true = object, false = array
        let mut open: Vec<bool> = Vec::new();
        loop {
            self.skip_whitespace();
            let mut complete = true;
            match self.cur().and_then(|c| char::from_u32(c as u32)) {
                Some('"') => self.string()?,
                Some(c) if c == '-' || c.is_ascii_digit() => self.number()?,
                Some('{') => {
                    self.pos += 1;
                    if !self.check('}') {
                        open.push(true);
                        self.property_key("Expected property name or '}'")?;
                        complete = false;
                    }
                }
                Some('[') => {
                    self.pos += 1;
                    if !self.check(']') {
                        open.push(false);
                        complete = false;
                    }
                }
                Some('t') => self.literal("true")?,
                Some('f') => self.literal("false")?,
                Some('n') => self.literal("null")?,
                _ => return Err(self.unexpected()),
            }
            while complete {
                match open.last() {
                    None => return Ok(()),
                    Some(true) => {
                        if self.check(',') {
                            self.property_key("Expected double-quoted property name")?;
                            complete = false;
                        } else {
                            self.expect('}', "Expected ',' or '}' after property value")?;
                            open.pop();
                        }
                    }
                    Some(false) => {
                        if self.check(',') {
                            complete = false;
                        } else {
                            self.expect(']', "Expected ',' or ']' after array element")?;
                            open.pop();
                        }
                    }
                }
            }
        }
    }
}

/// `None` when `text` is valid JSON, otherwise the message of V8's `SyntaxError`.
pub fn syntax_error(text: &str) -> Option<String> {
    let src: Vec<u16> = text.encode_utf16().collect();
    let mut scanner = Scanner { src: &src, pos: 0 };
    if let Err(message) = scanner.value() {
        return Some(message);
    }
    scanner.skip_whitespace();
    (scanner.pos < src.len()).then(|| scanner.located("Unexpected non-whitespace character after JSON").replacen(" in JSON", "", 1))
}

/// body-parser's strict mode: the message for a body whose first character is not `{` or `[`
/// (it parses the body with everything from that character on replaced by `#`, then puts the
/// original characters back into the engine's message).
pub fn strict_violation(text: &str) -> String {
    let src: Vec<u16> = text.encode_utf16().collect();
    let Some(index) = src.iter().position(|c| !matches!(c, 0x20 | 0x09 | 0x0a | 0x0d)) else {
        return "Unexpected end of JSON input".into();
    };
    let mut partial = src[..index].to_vec();
    partial.resize(src.len(), b'#' as u16);
    let message: Vec<u16> = syntax_error(&String::from_utf16_lossy(&partial)).unwrap_or_default().encode_utf16().collect();
    let mut out = Vec::with_capacity(message.len());
    let mut i = 0;
    while i < message.len() {
        if message[i] == b'#' as u16 {
            let run = message[i..].iter().take_while(|c| **c == b'#' as u16).count();
            out.extend_from_slice(&src[index..(index + run).min(src.len())]);
            i += run;
        } else {
            out.push(message[i]);
            i += 1;
        }
    }
    String::from_utf16_lossy(&out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_match_v8() {
        // expected texts captured from Node 22 (`JSON.parse`)
        let cases = [
            ("{\"a\":", "Unexpected end of JSON input"),
            ("{", "Expected property name or '}' in JSON at position 1 (line 1 column 2)"),
            ("{a:1}", "Expected property name or '}' in JSON at position 1 (line 1 column 2)"),
            ("{\"a\" 1}", "Expected ':' after property name in JSON at position 5 (line 1 column 6)"),
            ("{\"a\":1,}", "Expected double-quoted property name in JSON at position 7 (line 1 column 8)"),
            ("{\"a\":1 \"b\":2}", "Expected ',' or '}' after property value in JSON at position 7 (line 1 column 8)"),
            ("[1 2]", "Expected ',' or ']' after array element in JSON at position 3 (line 1 column 4)"),
            ("[1,]", "Unexpected token ']', \"[1,]\" is not valid JSON"),
            ("{\"a\":x}", "Unexpected token 'x', \"{\"a\":x}\" is not valid JSON"),
            ("{\"a\":\"b}", "Unterminated string in JSON at position 8 (line 1 column 9)"),
            ("{\"a\":\"\\x\"}", "Bad escaped character in JSON at position 7 (line 1 column 8)"),
            ("{\"a\":\"\\u12g4\"}", "Bad Unicode escape in JSON at position 10 (line 1 column 11)"),
            ("{\"a\":\"\n\"}", "Bad control character in string literal in JSON at position 6 (line 1 column 7)"),
            ("{\"a\":01}", "Unexpected number in JSON at position 6 (line 1 column 7)"),
            ("{\"a\":-}", "No number after minus sign in JSON at position 6 (line 1 column 7)"),
            ("{\"a\":1.}", "Unterminated fractional number in JSON at position 7 (line 1 column 8)"),
            ("{\"a\":1e}", "Exponent part is missing a number in JSON at position 7 (line 1 column 8)"),
            ("{\"a\":tru}", "Unexpected token '}', \"{\"a\":tru}\" is not valid JSON"),
            ("{\"a\":nul", "Unexpected end of JSON input"),
            ("{} x", "Unexpected non-whitespace character after JSON at position 3 (line 1 column 4)"),
            ("{\n\"a\":1,\n}", "Expected double-quoted property name in JSON at position 9 (line 3 column 1)"),
            ("{\"key\":\"value\",\"other\":oops,\"x\":1}", "Unexpected token 'o', ...\"\",\"other\":oops,\"x\":1\"... is not valid JSON"),
            ("{\"a\":oops,\"key\":\"value\",\"other\":1}", "Unexpected token 'o', \"{\"a\":oops,\"key\"\"... is not valid JSON"),
            ("{\"key\":\"value\",\"other\":oops,\"x\":1,\"yyyyyyyy\":2}", "Unexpected token 'o', ...\"\",\"other\":oops,\"x\":1\"... is not valid JSON"),
            ("{\"a\":\"\\", "Unexpected end of JSON input"),
            ("{\"a\":\"\\u12", "Bad Unicode escape in JSON at position 10 (line 1 column 11)"),
            ("[tx]", "Unexpected token 'x', \"[tx]\" is not valid JSON"),
            ("[t\"]", "Unexpected string in JSON at position 2 (line 1 column 3)"),
            ("[-x]", "No number after minus sign in JSON at position 2 (line 1 column 3)"),
            ("[0x]", "Expected ',' or ']' after array element in JSON at position 2 (line 1 column 3)"),
            ("[1.5.2]", "Expected ',' or ']' after array element in JSON at position 4 (line 1 column 5)"),
            ("{\"a\":1}}", "Unexpected non-whitespace character after JSON at position 7 (line 1 column 8)"),
            ("[\"\r\n\" x]", "Bad control character in string literal in JSON at position 2 (line 1 column 3)"),
            ("[\r\n\r\nx]", "Unexpected token 'x', \"[\r\n\r\nx]\" is not valid JSON"),
            ("{\"a\":1,\"a\"}", "Expected ':' after property name in JSON at position 10 (line 1 column 11)"),
            ("[nulx]", "Unexpected token 'x', \"[nulx]\" is not valid JSON"),
            ("{\"é\":é}", "Unexpected token 'é', \"{\"é\":é}\" is not valid JSON"),
            ("{\"a\":\"😀\",x}", "Expected double-quoted property name in JSON at position 10 (line 1 column 11)"),
        ];
        for (input, expected) in cases {
            assert_eq!(syntax_error(input).as_deref(), Some(expected), "{input}");
        }
        for valid in ["{}", " [1, 2.5e3, -0, \"\\u00e9\\n\", true, false, null, {\"a\": []}] ", "0", "\"x\""] {
            assert_eq!(syntax_error(valid), None, "{valid}");
        }
    }

    #[test]
    fn strict_mode_messages_match_body_parser() {
        assert_eq!(strict_violation("\"str\""), "Unexpected token '\"', \"\"str\"\" is not valid JSON");
        assert_eq!(strict_violation("123"), "Unexpected token '1', \"123\" is not valid JSON");
        assert_eq!(strict_violation("  "), "Unexpected end of JSON input");
        assert_eq!(strict_violation("phoneNumber=0900000001&x=1"), "Unexpected token 'p', \"phoneNumbe\"... is not valid JSON");
        assert_eq!(strict_violation(" true"), "Unexpected token 't', \" true\" is not valid JSON");
    }
}
