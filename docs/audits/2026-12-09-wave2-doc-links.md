# Wave 2 doc link check: 9 December 2026

**Branch:** agent/w2-19. **Scope:** relative Markdown links in `README.md`, `docs/**/*.md` and `deploy/**/*.md`.

**Check.** `tests/docs-links.test.mjs` reads each file, skips fenced and inline code, and checks that each relative link target exists. It ignores `http:`, `https:`, `mailto:` and other URL schemes, and pure `#anchor` links. Query strings and `#fragments` are stripped before the file check. Anchors inside a file are not checked.

**Result before fixes.** 56 relative links checked. 2 broken, both in `docs/APP-BUILDER-INTEGRATION.md`:
- `../PASS13_IMPLEMENTATION.md` (line 65). The file moved to `docs/records/pass/PASS13_IMPLEMENTATION.md` in commit 5bc895d.
- `../PASS14_IMPLEMENTATION.md` (line 65). The file moved to `docs/records/pass/PASS14_IMPLEMENTATION.md` in commit 5bc895d.

**Fix applied.** Both links now point at the `records/pass/` path. The target text is unchanged. No link was removed, and no document was created.

**Result after fixes.** 56 relative links checked. 0 broken.

**Links left as they are.** None.

**Decisions (2026-12-09).**
- The test checks file and directory existence only, not heading anchors. Anchor checks would need a slug rule for each renderer, so they were left out of this pass.
- Links inside code spans and fenced code blocks are not checked, because they are examples, not live links.

**Tests run.**
- `node --test tests/docs-links.test.mjs`: 2 of 2 pass (before the fix: 1 pass, 1 fail, reporting the 2 broken links).
