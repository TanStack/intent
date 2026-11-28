---
'@tanstack/intent': patch
---

Fix link rewriting in `intent load` and `intent meta`: a link after an unclosed bracket or a lone backtick, a link that runs over two lines, an image inside a link, and a reference definition are now rewritten, an example inside a longer fence or a two-line code span is left as written, and a rewritten path that holds a space or an unpaired parenthesis is wrapped in `<...>` so it stays a link. `intent validate` no longer reads inline code as a link, checks code fences inside list items and blockquotes, and reads links with brackets in the text, a single-quoted title, or a percent-encoded path.
