/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import 'mocha';
import * as vscode from 'vscode';
import { InMemoryDocument } from '../client/inMemoryDocument';
import { createNewMarkdownEngine } from './engine';


const testFileName = vscode.Uri.file('test.md');

suite('markdown.engine', () => {
	suite('rendering', () => {
		const input = '# hello\n\nworld!';
		const output = '<h1 data-line="0" class="code-line" dir="auto" id="hello">hello</h1>\n'
			+ '<p data-line="2" class="code-line" dir="auto">world!</p>\n';

		test('Renders a document', async () => {
			const doc = new InMemoryDocument(testFileName, input);
			const engine = createNewMarkdownEngine();
			assert.strictEqual((await engine.render(doc)).html, output);
		});

		test('Renders a string', async () => {
			const engine = createNewMarkdownEngine();
			assert.strictEqual((await engine.render(input)).html, output);
		});
	});

	suite('raw-text-elements', () => {
		test('Renders content after a bare <title> in a paragraph', async () => {
			const input = '# Markdown preview truncation repro\n\nThis paragraph renders.\n\nAlt text is "<title>, foto N".\n\nThis paragraph and everything below it disappear from the preview.\n\n## A heading that should be visible\n\n- list item 1\n- list item 2';
			const engine = createNewMarkdownEngine();
			const html = (await engine.render(input)).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<title>'), `Expected no raw <title> tag. Got: ${html}`);
			assert.ok(html.includes('This paragraph and everything below it disappear from the preview.'), `Expected paragraph after <title> to render. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
			assert.ok(html.includes('list item 1'), `Expected list after <title> to render. Got: ${html}`);
			assert.ok(html.includes('list item 2'), `Expected list after <title> to render. Got: ${html}`);
		});

		test('Renders legitimate raw HTML', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('Line one<br>\nLine two\n\n<details open><summary>Summary</summary>\nContent\n</details>')).html;
			assert.ok(html.includes('<br>'), `Expected <br> to render. Got: ${html}`);
			assert.ok(html.includes('<details open>'), `Expected <details> to render. Got: ${html}`);
			assert.ok(html.includes('Content'), `Expected details content to render. Got: ${html}`);
		});

		for (const tag of ['textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'script', 'style']) {
			test(`Escapes bare <${tag}> so the following paragraph renders`, async () => {
				const engine = createNewMarkdownEngine();
				const html = (await engine.render(`Text with <${tag}> in it.\n\nFollowing paragraph.`)).html;
				assert.ok(!html.includes(`<${tag}`), `Expected no raw <${tag}> tag. Got: ${html}`);
				assert.ok(html.includes(`&lt;${tag}&gt;`), `Expected <${tag}> to be escaped. Got: ${html}`);
				assert.ok(html.includes('Following paragraph.'), `Expected paragraph after <${tag}> to render. Got: ${html}`);
			});
		}

		test('Renders <title> inside fenced code as code', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('```\n<title>\n```')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> in code to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<title>'), `Expected no raw <title> tag. Got: ${html}`);
			assert.ok(html.includes('<code'), `Expected code block to render. Got: ${html}`);
		});

		test('Renders a closed <title> as literal text', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('Before <title>foo</title> after.\n\nNext paragraph.')).html;
			assert.ok(html.includes('&lt;title&gt;foo&lt;/title&gt;'), `Expected closed <title> to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<title>'), `Expected no raw <title> tag. Got: ${html}`);
			assert.ok(html.includes('Next paragraph.'), `Expected paragraph after closed <title> to render. Got: ${html}`);
		});

		test('Preserves a properly closed <style> element', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<style>p { color: rgb(255, 0, 0); }</style>\n\nAfter.')).html;
			assert.ok(html.includes('<style>p { color: rgb(255, 0, 0); }</style>'), `Expected closed <style> to be preserved. Got: ${html}`);
			assert.ok(html.includes('After.'), `Expected paragraph after closed <style> to render. Got: ${html}`);
		});

		test('Escapes a raw-text tag with a quoted greater-than in an attribute', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('Before <title data-x=">">foo\n\n## Heading')).html;
			assert.ok(html.includes('&lt;title'), `Expected <title> with quoted attribute to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<title'), `Expected no raw <title> tag. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Preserves tag-like text inside an attribute value', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div title="<title foo">Visible</div>\n\n## Heading')).html;
			assert.ok(html.includes('<div title="<title foo">Visible</div>'), `Expected div with tag-like attribute to be unchanged. Got: ${html}`);
			assert.ok(html.includes('Visible'), `Expected div content to render. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after div to render. Got: ${html}`);
		});

		test('Renders HTML comments and comparison text', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<!-- ordinary comment -->\n\nAfter.\n\n<div>\na < b\n</div>')).html;
			assert.ok(html.includes('<!-- ordinary comment -->'), `Expected comment to be preserved. Got: ${html}`);
			assert.ok(html.includes('a < b'), `Expected comparison text to render. Got: ${html}`);
			assert.ok(html.includes('After.'), `Expected paragraph to render. Got: ${html}`);
		});

		test('Preserves tag-like text inside a closed <style> element', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<style>p::after { content: "<title>"; }</style>\n\nAfter.')).html;
			assert.ok(html.includes('<style>p::after { content: "<title>"; }</style>'), `Expected closed <style> content to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('After.'), `Expected paragraph after closed <style> to render. Got: ${html}`);
		});

		test('Escapes a <plaintext> opener even with an apparent closing tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><plaintext>foo</plaintext></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;plaintext&gt;'), `Expected <plaintext> to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<plaintext>'), `Expected no raw <plaintext> tag. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <plaintext> to render. Got: ${html}`);
		});

		test('Does not treat </title:bar> as a title closer', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title>foo</title:bar></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<title>'), `Expected no raw <title> tag. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let a comment hide a raw-text close tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<style><!--</style><title>bad<!-- --> </style>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Preserves a closed <style> element containing an apparent tag in a string', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render(`<style>p::after { content: '<a title="'; }</style>\n\nAfter.`)).html;
			assert.ok(html.includes(`<style>p::after { content: '<a title="'; }</style>`), `Expected closed <style> content to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('After.'), `Expected paragraph after closed <style> to render. Got: ${html}`);
		});

		test('Does not treat </title\u00A0> as a title closer', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title>foo</title\u00A0></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<title>'), `Expected no raw <title> tag. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let an abruptly closed empty comment hide a raw-text close tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><!--><title>bad<!-- --></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let --!> hide a raw-text close tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><!-- --!><title>bad</div>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let a quote in an unquoted attribute value hide a tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render(`<div data-x=abc'><title>bad</div>\n\n## After`)).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not treat the first </script> as closing a double-escaped script', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script></script>\n\n## After')).html;
			assert.ok(html.includes('&lt;script&gt;'), `Expected <script> opener to be escaped. Got: ${html}`);
			// The <!-- was script text, not a comment: it must be escaped too,
			// or it would start a comment that swallows the rest.
			assert.ok(html.includes('&lt;!--'), `Expected <!-- after the escaped opener to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <script> to render. Got: ${html}`);
		});

		test('Preserves a double-escaped script that does close', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script></script></script>\n\n## After')).html;
			assert.ok(html.includes('<script><!--<script></script></script>'), `Expected double-escaped <script> span to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <script> to render. Got: ${html}`);
		});

		test('Detects a <script> inside a tag in escaped script data', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<a x="<script>"></script>\n\n## After')).html;
			assert.ok(html.includes('&lt;script&gt;'), `Expected <script> opener to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <script> to render. Got: ${html}`);
		});

		test('Lets a </script> inside a tag in escaped script data close the script', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<a x="</script>"><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Leaves the escaped state on --> before a script opener', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!-- --> <script></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Leaves the double-escaped state on --> before a script closer', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script>--></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Preserves a script that closes after --> leaves the escaped state', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!-- --></script>\n\n## After')).html;
			assert.ok(html.includes('<script><!-- --></script>'), `Expected closed <script> span to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <script> to render. Got: ${html}`);
		});

		test('Preserves a script with a non-script tag in escaped data that closes', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<a x="y"></script>\n\n## After')).html;
			assert.ok(html.includes('<script><!--<a x="y"></script>'), `Expected closed <script> span to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <script> to render. Got: ${html}`);
		});

		test('Does not let an = at the start of an attribute name hide a tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div ="x><title>bad">\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Ends a processing instruction at the first > whatever quotes it holds', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><?x a="x><title>bad">\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Ends an unknown declaration at the first > whatever quotes it holds', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><!x a="x><title>bad">\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Detects a </script> inside an apparent script start tag in escaped data', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script><script x="</script>"></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Detects a --> inside an apparent script start tag in escaped data', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script x="-->"></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Detects a </script> inside a double-escaped end tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script></script x="</script>"></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Leaves both script states on --> in double-escaped data', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script>--> <script></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Ends a malformed doctype at the first > whatever quotes it holds', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<!DOCTYPE html x="x><title>bad">\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Preserves a real doctype with PUBLIC and SYSTEM identifiers', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">\n\n## After')).html;
			assert.ok(html.includes('<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">'), `Expected doctype to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the doctype to render. Got: ${html}`);
		});

		test('Ends an invalid end-tag opening at the first > whatever quotes it holds', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div></ x="x><title>bad">\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Ends an end-tag opening followed by a digit at the first >', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div></1 x="x><title>bad">\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let a / in an opener hide a quoted >', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title/x="> </title>">bad\n\n## After')).html;
			assert.ok(html.includes('&lt;title'), `Expected <title> opener to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<title'), `Expected no raw <title> tag. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let a / in a style opener hide a quoted >', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><style/x="> </style>">bad\n\n## After')).html;
			assert.ok(html.includes('&lt;style'), `Expected <style> opener to be escaped. Got: ${html}`);
			assert.ok(!html.includes('<style'), `Expected no raw <style> tag. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <style> to render. Got: ${html}`);
		});

		test('Preserves a title closed by a slash-delimited end tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title>foo</title/x=">">\n\n## After')).html;
			assert.ok(html.includes('<title>foo</title/x=">">'), `Expected closed <title> span to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Preserves a title opened by a slash-then-attribute opener', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title/x="a">foo</title></div>\n\n## After')).html;
			assert.ok(html.includes('<title/x="a">foo</title>'), `Expected closed <title> span to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let <!--> keep the script escaped', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--><script></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let <!---> keep the script escaped', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!---><script></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let <!--> keep a double-escaped script escaped', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script><!--></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Does not let <!---> keep a double-escaped script escaped', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--<script><!---></script><title>bad</script>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the closed script to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after <title> to render. Got: ${html}`);
		});

		test('Renders the heading after many unclosed raw-text openers', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<script>'.repeat(200) + '<title>'.repeat(200) + '\n\n## After';
			const html = (await engine.render(input)).html;
			assert.ok(html.includes('<h2'), `Expected heading after unclosed openers to render. Got: ${html.slice(0, 200)}`);
		});

		test('Does not rescan the whole suffix per opener after a trailing comment', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<script>'.repeat(2000) + '<!--' + '\n\n## After';
			const start = Date.now();
			const html = (await engine.render(input)).html;
			assert.ok(Date.now() - start < 5000, `Expected many script openers with a trailing comment to render within 5s. Took: ${Date.now() - start}ms`);
			assert.ok(html.includes('After'), `Expected content after unclosed openers to survive. Got: ${html.slice(0, 200)}`);
		});

		test('Does not rescan the whole suffix per opener after a trailing comment pair', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<script>'.repeat(2000) + '<!--' + '-->' + '\n\n## After';
			const start = Date.now();
			const html = (await engine.render(input)).html;
			assert.ok(Date.now() - start < 5000, `Expected many script openers with a trailing comment pair to render within 5s. Took: ${Date.now() - start}ms`);
			assert.ok(html.includes('After'), `Expected content after unclosed openers to survive. Got: ${html.slice(0, 200)}`);
		});

		test('Escapes a raw-text element inside an SVG title', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><style>bad</title></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an SVG title to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG title to render. Got: ${html}`);
		});

		test('Escapes a textarea inside an SVG title', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><textarea>bad</title></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;textarea&gt;'), `Expected <textarea> inside an SVG title to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG title to render. Got: ${html}`);
		});

		test('Preserves a plain SVG title', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title>My Title</title></svg></div>\n\n## After')).html;
			assert.ok(html.includes('<title>My Title</title>'), `Expected plain SVG title to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG title to render. Got: ${html}`);
		});

		test('Preserves a closed style inside an SVG title', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><style>bad</style></title></svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style>bad</style>'), `Expected closed <style> inside an SVG title to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG title to render. Got: ${html}`);
		});

		test('Escapes a raw-text element inside an SVG foreignObject', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><foreignObject><style>bad</foreignObject></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an SVG foreignObject to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the foreignObject to render. Got: ${html}`);
		});

		test('Preserves a style directly inside an SVG element', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><style>bad</style></svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style>bad</style>'), `Expected <style> directly inside <svg> to be preserved verbatim. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not rescan the whole suffix per opener for interleaved script openers and comments', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<script><!--'.repeat(2000) + '</script>' + '\n\n## After';
			const start = Date.now();
			const html = (await engine.render(input)).html;
			assert.ok(Date.now() - start < 5000, `Expected interleaved script openers and comments to render within 5s. Took: ${Date.now() - start}ms`);
			assert.ok(html.includes('<h2'), `Expected heading after interleaved openers to render. Got: ${html.slice(0, 200)}`);
		});

		test('Escapes a raw-text element after an HTML breakout tag inside SVG', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><p><style>bad</p></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a breakout <p> inside <svg> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not treat a slash inside an unquoted attribute value as self-closing', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title x=y/><style>bad</title></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an SVG title with an unquoted slash value to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG title to render. Got: ${html}`);
		});

		test('Reads an unquoted annotation-xml encoding', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><annotation-xml encoding=text/html><style>bad</annotation-xml></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an annotation-xml with an unquoted HTML encoding to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Decodes a character reference in an annotation-xml encoding', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><annotation-xml encoding="text&#47;html"><style>bad</annotation-xml></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an annotation-xml with an encoded HTML encoding to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Does not mistake a data-encoding attribute for an encoding', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><annotation-xml data-encoding="text/html"><style>bad</annotation-xml></math></div>\n\n## After')).html;
			assert.ok(html.includes('<style>bad'), `Expected <style> inside an annotation-xml without an HTML encoding to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Ignores an end tag for an ancestor while an HTML element is open inside it', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><div></title><style>bad</div></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an ignored </title> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not treat annotation-xml in SVG as an integration point', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><annotation-xml encoding="text/html"><title><style>bad</title></annotation-xml></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an SVG title within an SVG annotation-xml to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Keeps foreign context across a blank line', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg>\n\n<title><style>bad</title>\n\n</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an SVG title across a blank line to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Treats a self-closing solidus on a non-void HTML element as an open element', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><div/></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a <div/> inside an SVG title to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Enters the SVG namespace for an svg tag inside a MathML annotation-xml element', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><annotation-xml><svg><title><style>bad</title></svg></annotation-xml></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> inside an SVG title within a MathML annotation-xml element to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Treats a raw-text element inside a generated paragraph as HTML', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg>\n\nhello <title>bad\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> inside a generated paragraph to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the paragraph to render. Got: ${html}`);
		});

		test('Treats a self-closing foreign tag with attributes as closed', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title x="y"/><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style>bad'), `Expected <style> after a self-closing SVG title to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not let a void element block a foreign ancestor end tag', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><br></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style>bad'), `Expected <style> after a </title> that a void element does not block to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not rescan a long run of < characters inside escaped script data', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<script><!--' + '<'.repeat(2000) + '</script>' + '\n\n## After';
			const start = Date.now();
			const html = (await engine.render(input)).html;
			assert.ok(Date.now() - start < 5000, `Expected a long run of < inside escaped script data to render within 5s. Took: ${Date.now() - start}ms`);
			assert.ok(html.includes('<h2') || html.includes('&lt;script&gt;'), `Expected the document to render. Got: ${html.slice(0, 200)}`);
		});

		test('Keeps the escaped state after an ordinary character follows a dash state in script data', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--a><script></script>\n\n## After')).html;
			assert.ok(html.includes('&lt;script&gt;'), `Expected the unclosed <script> after a dash state to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the script element to render. Got: ${html}`);
		});

		test('Closes a script element with a genuine close tag after the double-escaped state ends', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<script><!--a><script></script></script>\n\n## After')).html;
			assert.ok(!html.includes('&lt;script&gt;'), `Expected the closed <script> to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the script element to render. Got: ${html}`);
		});

		test('Treats a raw-text element after a generated paragraph with no inline HTML as HTML', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg>\n\nhello\n\n<title>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after a plain-text paragraph to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Treats a raw-text element after a generated paragraph with inline HTML as HTML', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg>\n\nhello <em>x</em>\n\n<title>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after a paragraph with inline HTML to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Treats a raw-text element after a source-map marker as HTML', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg>\n\n<title>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;title&gt;'), `Expected <title> after the source-map marker to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Keeps mglyph in the MathML namespace inside a MathML text integration point', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><mi><mglyph><title><div><style>bad</title></mglyph></mi></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a breakout div inside mglyph to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Keeps malignmark in the MathML namespace inside a MathML text integration point', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><mi><malignmark><title><div><style>bad</title></malignmark></mi></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a breakout div inside malignmark to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Does not treat a whitespace-padded annotation-xml encoding as an HTML encoding', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><annotation-xml encoding=" text/html "><title><div><style>bad</title></annotation-xml></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a breakout div inside a non-integration annotation-xml element to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Does not rescan a deep stack for repeated unmatched closers', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<div>'.repeat(2000) + '</x>'.repeat(2000) + '\n\n## After';
			const start = Date.now();
			const html = (await engine.render(input)).html;
			assert.ok(Date.now() - start < 5000, `Expected repeated unmatched closers to render within 5s. Took: ${Date.now() - start}ms`);
			assert.ok(html.includes('<h2'), `Expected heading after the deep stack to render. Got: ${html.slice(0, 200)}`);
		});

		test('Does not rescan unterminated bogus comments', async () => {
			const engine = createNewMarkdownEngine();
			for (const opener of ['<?', '<!', '</1']) {
				const input = '<div>' + opener.repeat(2000);
				const start = Date.now();
				await engine.render(input);
				assert.ok(Date.now() - start < 5000, `Expected unterminated ${opener} to render within 5s. Took: ${Date.now() - start}ms`);
			}
		});

		test('Does not treat a non-breaking space as an attribute separator', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><annotation-xml x=1\u00a0encoding=text/html><title><div><style>bad</title></annotation-xml></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a breakout div inside a non-integration annotation-xml element to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Does not treat a vertical tab as an attribute separator', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><math><annotation-xml x=1\u000bencoding=text/html><title><div><style>bad</title></annotation-xml></math></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a breakout div inside a non-integration annotation-xml element to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the MathML element to render. Got: ${html}`);
		});

		test('Keeps a CDATA section in foreign content opaque', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><![CDATA[ > <div> ]]><title><div><style>bad</title></svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a breakout div inside an SVG title to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not rescan matching end tags blocked by a special HTML element', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<div><svg><title><div>' + '<span>'.repeat(2000) + '</title>'.repeat(2000) + '\n\n## After';
			const start = Date.now();
			const html = (await engine.render(input)).html;
			assert.ok(Date.now() - start < 5000, `Expected blocked end tags to render within 5s. Took: ${Date.now() - start}ms`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html.slice(0, 200)}`);
		});

		test('Does not rescan an unterminated closing-tag attribute per opener', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<div>' + '<title>'.repeat(2000) + '</title x="' + 'a'.repeat(2000);
			const start = Date.now();
			await engine.render(input);
			assert.ok(Date.now() - start < 5000, `Expected an unterminated closing-tag attribute to render within 5s. Took: ${Date.now() - start}ms`);
		});

		test('Does not rescan blocked end tags interleaved with openers', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<div><svg><title><div>' + '<span>'.repeat(2000) + '<i></title>'.repeat(2000) + '\n\n## After';
			const start = Date.now();
			const html = (await engine.render(input)).html;
			assert.ok(Date.now() - start < 5000, `Expected interleaved openers and blocked closers to render within 5s. Took: ${Date.now() - start}ms`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html.slice(0, 200)}`);
		});

		test('Does not close an ordinary HTML element across a special HTML element above it', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><span><div></span></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an ignored </span> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not close a custom element across a special HTML element above it', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><custom-el><div></custom-el></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an ignored </custom-el> to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not rescan the stack to end each inline block', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<div>'.repeat(5000) + '\n\n' + 'text <em>x</em>\n\n'.repeat(5000);
			const start = Date.now();
			await engine.render(input);
			assert.ok(Date.now() - start < 5000, `Expected many inline blocks over a deep stack to render within 5s. Took: ${Date.now() - start}ms`);
		});

		test('Escapes an unterminated tag after an escaped unclosed raw-text opener', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title><a href="bad\n\n## After')).html;
			assert.ok(html.includes('<h2'), `Expected heading after an escaped unterminated tag to render. Got: ${html}`);
		});

		test('Escapes an unterminated processing instruction after an escaped unclosed raw-text opener', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title><?bad\n\n## After')).html;
			assert.ok(html.includes('<h2'), `Expected heading after an escaped unterminated processing instruction to render. Got: ${html}`);
		});

		test('Escapes an unterminated declaration after an escaped unclosed raw-text opener', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><title><!bad\n\n## After')).html;
			assert.ok(html.includes('<h2'), `Expected heading after an escaped unterminated declaration to render. Got: ${html}`);
		});

		test('Does not close a special HTML element across a table boundary', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><div><table></div></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an ignored </div> across a table to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not rescan repeated unterminated tags after an escaped unclosed raw-text opener', async () => {
			const engine = createNewMarkdownEngine();
			const input = '<div><title>' + '<a href="'.repeat(2000);
			const start = Date.now();
			await engine.render(input);
			assert.ok(Date.now() - start < 5000, `Expected repeated unterminated tags to render within 5s. Took: ${Date.now() - start}ms`);
		});

		test('Does not close a paragraph across a button', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><p><button></p></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an ignored </p> across a button to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not close a list item across a nested list', async () => {
			const engine = createNewMarkdownEngine();
			for (const list of ['ul', 'ol']) {
				const html = (await engine.render('<div><svg><title><li><' + list + '></li></title><style>bad</svg></div>\n\n## After')).html;
				assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an ignored </li> across a ${list} to be escaped. Got: ${html}`);
				assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
			}
		});

		test('Closes a paragraph implicitly when a section starts', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><p><section></p></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an implicitly closed paragraph to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Closes a paragraph implicitly when a list item starts', async () => {
			const engine = createNewMarkdownEngine();
			for (const tag of ['li', 'dd', 'dt']) {
				const html = (await engine.render('<div><svg><title><p><' + tag + '></p></title><style>bad</svg></div>\n\n## After')).html;
				assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an implicitly closed paragraph to be escaped. Got: ${html}`);
				assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
			}
		});

		test('Does not close a paragraph for an escaped raw-text opener', async () => {
			const engine = createNewMarkdownEngine();
			for (const tag of ['xmp', 'plaintext']) {
				const html = (await engine.render('<div><svg><title><p><' + tag + '></title><style>bad</svg></div>\n\n## After')).html;
				assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after an escaped ${tag} opener to be escaped. Got: ${html}`);
				assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
			}
		});

		test('Does not apply list-item scope to definition list closers', async () => {
			const engine = createNewMarkdownEngine();
			for (const [tag, list] of [['dd', 'ul'], ['dt', 'ol']] as const) {
				const html = (await engine.render('<div><svg><title><' + tag + '><' + list + '></' + tag + '></title><style/></svg></div>\n\n## After')).html;
				assert.ok(html.includes('<style/>'), `Expected <style/> after a ${tag} closer to be preserved. Got: ${html}`);
				assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
			}
		});

		test('Closes a list item implicitly when a new list item starts', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><li><li></li></title><style/></svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style/>'), `Expected <style/> after an implicitly closed list item to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Closes a definition term implicitly when a definition description starts', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><dt><dd></dd></title><style/></svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style/>'), `Expected <style/> after an implicitly closed definition term to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not close a list item across an intervening section', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><li><section><li></li></title><style>bad</svg></div>\n\n## After')).html;
			assert.ok(html.includes('&lt;style&gt;'), `Expected <style> after a list item kept open across a section to be escaped. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Closes a list item across an intervening div', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><li><div><li></li></title><style/></svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style/>'), `Expected <style/> after a list item closed across a div to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Closes a button implicitly when a new button starts', async () => {
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('<div><svg><title><button><button></button></title><style/></svg></div>\n\n## After')).html;
			assert.ok(html.includes('<style/>'), `Expected <style/> after an implicitly closed button to be preserved. Got: ${html}`);
			assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
		});

		test('Does not track table rows outside a table', async () => {
			const engine = createNewMarkdownEngine();
			for (const tag of ['tr', 'td']) {
				const html = (await engine.render('<div><svg><title><' + tag + '></title><style/></svg></div>\n\n## After')).html;
				assert.ok(html.includes('<style/>'), `Expected <style/> after an ignored ${tag} outside a table to be preserved. Got: ${html}`);
				assert.ok(html.includes('<h2'), `Expected heading after the SVG element to render. Got: ${html}`);
			}
		});
	});

	suite('image-caching', () => {
		const input = '![](img.png) [](no-img.png) ![](http://example.org/img.png) ![](img.png) ![](./img2.png)';

		test('Extracts all images', async () => {
			const engine = createNewMarkdownEngine();
			const result = await engine.render(input);
			assert.deepStrictEqual(result.html,
				'<p data-line="0" class="code-line" dir="auto">'
				+ '<img src="img.png" alt="" data-src="img.png"> '
				+ '<a href="no-img.png" data-href="no-img.png"></a> '
				+ '<img src="http://example.org/img.png" alt="" data-src="http://example.org/img.png"> '
				+ '<img src="img.png" alt="" data-src="img.png"> '
				+ '<img src="./img2.png" alt="" data-src="./img2.png">'
				+ '</p>\n'
			);

			assert.deepStrictEqual([...result.containingImages], ['img.png', 'http://example.org/img.png', './img2.png']);
		});
	});

	suite('front-matter', () => {
		const settingName = 'preview.frontMatter';
		const input = '---\ntitle: Hello\n---\n\n# World';

		let originalValue: string | undefined;

		suiteSetup(() => {
			originalValue = vscode.workspace.getConfiguration('markdown').inspect<string>(settingName)?.globalValue;
		});

		suiteTeardown(async () => {
			await vscode.workspace.getConfiguration('markdown').update(settingName, originalValue, vscode.ConfigurationTarget.Global);
		});

		async function setStyle(style: string) {
			await vscode.workspace.getConfiguration('markdown').update(settingName, style, vscode.ConfigurationTarget.Global);
		}

		test('Hides frontmatter when style is "hide"', async () => {
			await setStyle('hide');
			const engine = createNewMarkdownEngine();
			assert.strictEqual(
				(await engine.render(input)).html,
				'<h1 data-line="4" class="code-line" dir="auto" id="world">World</h1>\n'
			);
		});

		test('Renders frontmatter as a code block when style is "codeBlock"', async () => {
			await setStyle('codeBlock');
			const engine = createNewMarkdownEngine();
			const html = (await engine.render(input)).html;
			assert.match(html, /<pre[^>]*class="[^"]*frontmatter[^"]*"[^>]*>[\s\S]*<\/pre>/);
			assert.ok(html.includes('title'), `Expected frontmatter content to be rendered. Got: ${html}`);
			assert.ok(html.includes('<h1 data-line="4"'), `Expected body to render after frontmatter. Got: ${html}`);
		});

		test('Renders frontmatter as a table when style is "table"', async () => {
			await setStyle('table');
			const engine = createNewMarkdownEngine();
			assert.strictEqual(
				(await engine.render(input)).html,
				'<table class="frontmatter" title="Frontmatter" data-vscode-context=\'{&quot;webviewSection&quot;:&quot;frontMatter&quot;}\'><tbody><tr><th>title</th><td>Hello</td></tr></tbody></table>\n'
				+ '<h1 data-line="4" class="code-line" dir="auto" id="world">World</h1>\n'
			);
		});

		test('Shows an error when frontmatter has invalid YAML', async () => {
			await setStyle('table');
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('---\nfoo: [unclosed\n---\n\n# Body')).html;
			assert.match(html, /<div class="frontmatter-error"[\s\S]*<\/div>/);
			assert.ok(html.includes('<h1 data-line="4"'), `Expected body to render after error. Got: ${html}`);
		});

		test('Ignores frontmatter that is not at the start of the document', async () => {
			await setStyle('table');
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('# World\n\n---\ntitle: Hello\n---')).html;
			assert.ok(!html.includes('<table class="frontmatter">'), `Expected no frontmatter table. Got: ${html}`);
		});

		test('Ignores frontmatter without a closing delimiter', async () => {
			await setStyle('table');
			const engine = createNewMarkdownEngine();
			const html = (await engine.render('---\ntitle: Hello\n\n# World')).html;
			assert.ok(!html.includes('<table class="frontmatter">'), `Expected no frontmatter table. Got: ${html}`);
		});
	});
});
