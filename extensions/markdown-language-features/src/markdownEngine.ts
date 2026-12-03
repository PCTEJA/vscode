/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type MarkdownIt from 'markdown-it';
import * as vscode from 'vscode';
import { extendMarkdownIt as extendMarkdownItWithFrontMatter } from './extensions/yamlPreamble/yamlPreamble';
import { ILogger } from './logging';
import { MarkdownContributionProvider } from './markdownExtensions';
import { MarkdownPreviewConfiguration } from './preview/previewConfig';
import { ISlugifier, SlugBuilder } from './slugify';
import { ITextDocument } from './types/textDocument';
import { WebviewResourceProvider } from './util/resources';
import { isOfScheme, Schemes } from './util/schemes';

/**
 * Adds begin line index to the output via the 'data-line' data attribute.
 */
const pluginSourceMap: MarkdownIt.PluginSimple = (md): void => {
	// Set the attribute on every possible token.
	md.core.ruler.push('source_map_data_attribute', (state): void => {
		for (const token of state.tokens) {
			if (token.map && token.type !== 'inline') {
				token.attrSet('data-line', String(token.map[0]));
				token.attrJoin('class', 'code-line');
				token.attrJoin('dir', 'auto');
			}
		}
	});

	// The 'html_block' renderer doesn't respect `attrs`. We need to insert a marker.
	const originalHtmlBlockRenderer = md.renderer.rules.html_block;
	if (originalHtmlBlockRenderer) {
		md.renderer.rules.html_block = (tokens, idx, options, env, self) => (
			`<div ${self.renderAttrs(tokens[idx])} ></div>\n` +
			originalHtmlBlockRenderer(tokens, idx, options, env, self)
		);
	}
};

/**
 * The markdown-it options that we expose in the settings.
 */
type MarkdownItConfig = Readonly<Required<Pick<MarkdownIt.Options, 'breaks' | 'linkify' | 'typographer'>>>;

class TokenCache {
	#cachedDocument?: {
		readonly uri: vscode.Uri;
		readonly version: number;
		readonly config: MarkdownItConfig;
	};
	#tokens?: MarkdownIt.Token[];

	public tryGetCached(document: ITextDocument, config: MarkdownItConfig): MarkdownIt.Token[] | undefined {
		if (this.#cachedDocument
			&& this.#cachedDocument.uri.toString() === document.uri.toString()
			&& document.version >= 0 && this.#cachedDocument.version === document.version
			&& this.#cachedDocument.config.breaks === config.breaks
			&& this.#cachedDocument.config.linkify === config.linkify
		) {
			return this.#tokens;
		}
		return undefined;
	}

	public update(document: ITextDocument, config: MarkdownItConfig, tokens: MarkdownIt.Token[]) {
		this.#cachedDocument = {
			uri: document.uri,
			version: document.version,
			config,
		};
		this.#tokens = tokens;
	}

	public clean(): void {
		this.#cachedDocument = undefined;
		this.#tokens = undefined;
	}
}

export interface RenderOutput {
	html: string;
	containingImages: Set<string>;
}

interface RenderEnv {
	readonly containingImages: Set<string>;
	readonly currentDocument: vscode.Uri | undefined;
	readonly resourceProvider: WebviewResourceProvider | undefined;
	readonly slugifier: SlugBuilder;
}

export interface IMdParser {
	readonly slugifier: ISlugifier;

	tokenize(document: ITextDocument): Promise<MarkdownIt.Token[]>;
}

export class MarkdownItEngine implements IMdParser {

	#md?: Promise<MarkdownIt>;

	readonly #tokenCache = new TokenCache();

	public readonly slugifier: ISlugifier;

	readonly #contributionProvider: MarkdownContributionProvider;
	readonly #logger: ILogger;

	public constructor(
		contributionProvider: MarkdownContributionProvider,
		slugifier: ISlugifier,
		logger: ILogger,
	) {
		this.#contributionProvider = contributionProvider;
		this.slugifier = slugifier;
		this.#logger = logger;

		contributionProvider.onContributionsChanged(() => {
			// Markdown plugin contributions may have changed
			this.#md = undefined;
			this.#tokenCache.clean();
		});
	}


	public async getEngine(resource: vscode.Uri | undefined): Promise<MarkdownIt> {
		const config = this.#getConfig(resource);
		return this.#getEngine(config);
	}

	async #getEngine(config: MarkdownItConfig): Promise<MarkdownIt> {
		if (!this.#md) {
			this.#md = (async () => {
				const markdownIt = await import('markdown-it');
				let md: MarkdownIt = markdownIt.default(await getMarkdownOptions(() => md));
				md.linkify.set({ fuzzyLink: false });

				for (const plugin of this.#contributionProvider.contributions.markdownItPlugins.values()) {
					try {
						md = (await plugin)(md);
					} catch (e) {
						console.error('Could not load markdown it plugin', e);
					}
				}

				md = extendMarkdownItWithFrontMatter(md);

				this.#addImageRenderer(md);
				this.#addFencedRenderer(md);
				this.#addLinkNormalizer(md);
				this.#addLinkValidator(md);
				this.#addNamedHeaders(md);
				this.#addLinkRenderer(md);
				this.#addRawTextElementRenderer(md);
				md.use(pluginSourceMap);
				return md;
			})();
		}

		const md = await this.#md!;
		md.set(config);
		return md;
	}

	public reloadPlugins() {
		this.#md = undefined;
	}

	#tokenizeDocument(
		document: ITextDocument,
		config: MarkdownItConfig,
		engine: MarkdownIt
	): MarkdownIt.Token[] {
		const cached = this.#tokenCache.tryGetCached(document, config);
		if (cached) {
			return cached;
		}

		this.#logger.trace('MarkdownItEngine', `tokenizeDocument - ${document.uri}`);
		const tokens = this.#tokenizeString(document.getText(), engine);
		this.#tokenCache.update(document, config, tokens);
		return tokens;
	}

	#tokenizeString(text: string, engine: MarkdownIt) {
		const env: RenderEnv = {
			currentDocument: undefined,
			containingImages: new Set<string>(),
			slugifier: this.slugifier.createBuilder(),
			resourceProvider: undefined,
		};
		return engine.parse(text, env);
	}

	public async render(input: ITextDocument | string, resourceProvider?: WebviewResourceProvider): Promise<RenderOutput> {
		const config = this.#getConfig(typeof input === 'string' ? undefined : input.uri);
		const engine = await this.#getEngine(config);

		const tokens = typeof input === 'string'
			? this.#tokenizeString(input, engine)
			: this.#tokenizeDocument(input, config, engine);

		const env: RenderEnv = {
			containingImages: new Set<string>(),
			currentDocument: typeof input === 'string' ? undefined : input.uri,
			resourceProvider,
			slugifier: this.slugifier.createBuilder(),
		};

		const html = engine.renderer.render(tokens, {
			...engine.options,
			...config
		}, env);

		return {
			html,
			containingImages: env.containingImages
		};
	}

	public async tokenize(document: ITextDocument): Promise<MarkdownIt.Token[]> {
		const config = this.#getConfig(document.uri);
		const engine = await this.#getEngine(config);
		return this.#tokenizeDocument(document, config, engine);
	}

	public cleanCache(): void {
		this.#tokenCache.clean();
	}

	#getConfig(resource?: vscode.Uri): MarkdownItConfig {
		const config = MarkdownPreviewConfiguration.getForResource(resource ?? null);
		return {
			breaks: config.previewLineBreaks,
			linkify: config.previewLinkify,
			typographer: config.previewTypographer,
		};
	}

	#addImageRenderer(md: MarkdownIt): void {
		const original = md.renderer.rules.image;
		md.renderer.rules.image = (tokens: MarkdownIt.Token[], idx: number, options, env: RenderEnv, self) => {
			const token = tokens[idx];
			const src = token.attrGet('src');
			if (src) {
				env.containingImages?.add(src);

				if (!token.attrGet('data-src')) {
					token.attrSet('src', this.#toResourceUri(src, env.currentDocument, env.resourceProvider));
					token.attrSet('data-src', src);
				}
			}

			if (original) {
				return original(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};
	}

	#addFencedRenderer(md: MarkdownIt): void {
		const original = md.renderer.rules.fenced;
		md.renderer.rules.fenced = (tokens: MarkdownIt.Token[], idx: number, options, env, self) => {
			const token = tokens[idx];
			if (token.map?.length) {
				token.attrJoin('class', 'hljs');
			}

			if (original) {
				return original(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};
	}

	#addLinkNormalizer(md: MarkdownIt): void {
		const normalizeLink = md.normalizeLink;
		md.normalizeLink = (link: string) => {
			try {
				// Normalize VS Code schemes to target the current version
				if (isOfScheme(Schemes.vscode, link) || isOfScheme(Schemes['vscode-insiders'], link)) {
					return normalizeLink(vscode.Uri.parse(link).with({ scheme: vscode.env.uriScheme }).toString());
				}

			} catch (e) {
				// noop
			}
			return normalizeLink(link);
		};
	}

	#addLinkValidator(md: MarkdownIt): void {
		const validateLink = md.validateLink;
		md.validateLink = (link: string) => {
			return validateLink(link)
				|| isOfScheme(Schemes.vscode, link)
				|| isOfScheme(Schemes['vscode-insiders'], link)
				|| /^data:image\/.*?;/.test(link);
		};
	}

	#addNamedHeaders(md: MarkdownIt): void {
		const original = md.renderer.rules.heading_open;
		md.renderer.rules.heading_open = (tokens: MarkdownIt.Token[], idx: number, options, env: unknown, self) => {
			const title = this.#tokenToPlainText(tokens[idx + 1]);
			const slug = (env as RenderEnv).slugifier ? (env as RenderEnv).slugifier.add(title) : this.slugifier.fromHeading(title);
			tokens[idx].attrSet('id', slug.value);

			if (original) {
				return original(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};
	}

	#tokenToPlainText(token: MarkdownIt.Token): string {
		if (token.children) {
			return token.children.map(x => this.#tokenToPlainText(x)).join('');
		}

		switch (token.type) {
			case 'text':
			case 'emoji':
			case 'code_inline':
				return token.content;
			default:
				return '';
		}
	}

	#addLinkRenderer(md: MarkdownIt): void {
		const original = md.renderer.rules.link_open;

		md.renderer.rules.link_open = (tokens: MarkdownIt.Token[], idx: number, options, env, self) => {
			const token = tokens[idx];
			const href = token.attrGet('href');
			// A string, including empty string, may be `href`.
			if (typeof href === 'string') {
				token.attrSet('data-href', href);
			}
			if (original) {
				return original(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};
	}

	#addRawTextElementRenderer(md: MarkdownIt): void {
		// Raw-text elements: a bare open tag is passed through verbatim by
		// markdown-it, and the preview's HTML parser then treats it as a
		// raw-text element, swallowing the rest of the document as its text.
		const rawTextElementNames = ['title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'script', 'style'];
		// `plaintext` has no end tag: once it starts, everything to the end
		// of the document is its text, so an apparent `</plaintext>` never
		// closes it. Its opener is always escaped.
		const unclosableRawTextElements = ['plaintext'];

		// --- Foreign content: the open-element stack ---
		// The preview's parser follows the HTML foreign-content rules, so
		// a raw-text element name is only an HTML raw-text element when it
		// is one in the parser's view. The scanner tracks the open elements
		// (all of them, with their namespace) to decide that, following the
		// parser: a raw-text name inside a foreign element is a foreign
		// element, not HTML raw text; an SVG <title> is an HTML integration
		// point, so a raw-text element inside it is HTML raw text and still
		// truncates, while a <style> directly inside <svg> is foreign and
		// does not. Certain start tags break out of foreign content
		// (the parser pops the foreign elements and handles the tag as
		// HTML), and an end tag for a foreign element or an integration
		// point is ignored while a special HTML element is open above it.
		// The stack is shared across the tokens of one render (a foreign
		// element opened in an earlier token, for example across a blank
		// line, is still open), and is reset whenever the render
		// environment changes, because the engine creates a fresh
		// environment per render.
		type ElementNamespace = 'html' | 'svg' | 'math';
		interface OpenElement {
			name: string;
			ns: ElementNamespace;
			// True when this element is an HTML integration point: its
			// children are parsed as HTML even though the element itself
			// is foreign.
			integration: boolean;
		}
		let renderEnv: unknown = null;
		let openStack: OpenElement[] = [];
		// For each element name, the indices where that name is open,
		// most recent last; and the indices of special HTML elements,
		// most recent last. Pushes only add to the top, so an existing
		// element's index never changes, and a pop or truncate removes
		// exactly the indices at or above the new length. An end-tag
		// lookup is therefore constant time even when unrelated elements
		// are pushed between repeated closers: the matching index is
		// the top of the name's stack, and the end tag is blocked when
		// the top special index is above the match.
		const namePositions = new Map<string, number[]>();
		const specialPositions: number[] = [];
		// Indices of elements that bound HTML element scope: an end tag
		// cannot close an element below one of these. (Empirically, a
		// `table`, `marquee`, `object` or `applet` above the match makes
		// the parser ignore the closer; a `p`, `section`, `td`, `caption`
		// or `template` above it does not.)
		const scopeBoundaryElementNames = new Set(['applet', 'html', 'table', 'marquee', 'object']);
		const scopePositions: number[] = [];
		// Indices of special HTML elements other than `address`, `div`
		// and `p`: the start-tag search for an element to close
		// implicitly (`li`, `dt`, `dd`) stops at one of these, so the
		// earlier element remains open. `address`, `div` and `p` do not
		// stop the search.
		const stoppingSpecialPositions: number[] = [];
		// Whether the element at `index` is in button scope (for `</p>`)
		// or in list-item scope (for `</li>`, `</dd>`, `</dt>`): no
		// scope boundary for that scope is open above it. Each scope is
		// the generic scope above plus its own extra boundaries, looked
		// up through the per-name position stacks (constant time).
		// `select` blocks `</p>` because the parser is in select mode
		// inside one, which has the same effect as a scope boundary.
		const buttonScopeExtraNames = ['button', 'select', 'caption', 'td', 'th', 'template'];
		const listItemScopeExtraNames = ['ol', 'ul', 'caption', 'td', 'th', 'template'];
		const isInScope = (index: number, extraNames: string[]): boolean => {
			if (scopePositions.length > 0 && scopePositions[scopePositions.length - 1] > index) {
				return false;
			}
			for (const name of extraNames) {
				const positions = namePositions.get(name);
				if (positions !== undefined && positions.length > 0 && positions[positions.length - 1] > index) {
					return false;
				}
			}
			return true;
		};
		const isInButtonScope = (index: number): boolean => isInScope(index, buttonScopeExtraNames);
		const isInListItemScope = (index: number): boolean => isInScope(index, listItemScopeExtraNames);
		const notePush = (entry: OpenElement, at: number): void => {
			let positions = namePositions.get(entry.name);
			if (positions === undefined) {
				positions = [];
				namePositions.set(entry.name, positions);
			}
			positions.push(at);
			if (entry.ns === 'html' && specialElementNames.has(entry.name)) {
				specialPositions.push(at);
				if (entry.name !== 'address' && entry.name !== 'div' && entry.name !== 'p') {
					stoppingSpecialPositions.push(at);
				}
			}
			if (scopeBoundaryElementNames.has(entry.name)) {
				scopePositions.push(at);
			}
		};
		const noteRemove = (entry: OpenElement): void => {
			const positions = namePositions.get(entry.name);
			if (positions !== undefined) {
				positions.pop();
				if (positions.length === 0) {
					namePositions.delete(entry.name);
				}
			}
			if (entry.ns === 'html' && specialElementNames.has(entry.name)) {
				specialPositions.pop();
				if (entry.name !== 'address' && entry.name !== 'div' && entry.name !== 'p') {
					stoppingSpecialPositions.pop();
				}
			}
			if (scopeBoundaryElementNames.has(entry.name)) {
				scopePositions.pop();
			}
		};
		const pushStack = (entry: OpenElement): void => {
			notePush(entry, openStack.length);
			openStack.push(entry);
		};
		const popStack = (): OpenElement | undefined => {
			const entry = openStack.pop();
			if (entry !== undefined) {
				noteRemove(entry);
			}
			return entry;
		};
		const truncateStack = (length: number): void => {
			if (length >= openStack.length) {
				return;
			}
			for (let s = openStack.length - 1; s >= length; s--) {
				noteRemove(openStack[s]);
			}
			openStack.length = length;
		};
		const resetStack = (stack: OpenElement[]): void => {
			openStack = stack;
			namePositions.clear();
			specialPositions.length = 0;
			scopePositions.length = 0;
			stoppingSpecialPositions.length = 0;
			for (let s = 0; s < stack.length; s++) {
				notePush(stack[s], s);
			}
		};
		// Pop foreign elements until the content is HTML again (the top
		// is an HTML element, an integration point, or the stack is
		// empty). A breakout tag — a generated block wrapper, a
		// source-map marker div, or a breakout tag in the content — does
		// this, and the pop is permanent: the parser really left foreign
		// content, so the elements stay popped for later tokens.
		const applyBreakout = (): void => {
			while (openStack.length > 0) {
				const top = openStack[openStack.length - 1];
				if (top.ns === 'html' || top.integration) {
					break;
				}
				popStack();
			}
		};
		// Inline tokens live inside a block markdown-it wraps in a
		// generated element (a paragraph, heading, list item, ...), which
		// is a breakout tag. The wrapper is tracked as a placeholder HTML
		// element on the shared stack: elements opened inside the block
		// are scoped to it, and when the block ends the stack is
		// truncated to just below the placeholder, so the breakout that
		// opened the block stays in effect for later blocks. (The
		// placeholder is named `p`, the commonest wrapper; every
		// generated wrapper is a special HTML element, so the blocking
		// behaviour is the same whichever wrapper it really is.)
		let inlineTokens: unknown = null;
		let inlinePlaceholder: OpenElement | null = null;
		// The index the placeholder was pushed at. It never changes
		// while the placeholder is on the stack: pushes only add above
		// it, and removing anything below it also removes it. So ending
		// a block is a constant-time identity check at that index,
		// not a search of the whole stack.
		let inlinePlaceholderIndex = -1;
		const endInlineBlock = (): void => {
			if (inlinePlaceholder !== null) {
				if (openStack[inlinePlaceholderIndex] === inlinePlaceholder) {
					truncateStack(inlinePlaceholderIndex);
				}
				inlinePlaceholder = null;
				inlinePlaceholderIndex = -1;
			}
			inlineTokens = null;
		};
		const ensureRenderStack = (env: unknown): void => {
			// No environment means no render to share across: use a fresh
			// stack per token.
			if (env === undefined || env === null || env !== renderEnv) {
				renderEnv = env;
				resetStack([]);
				inlineTokens = null;
				inlinePlaceholder = null;
				inlinePlaceholderIndex = -1;
			}
		};
		const isForeignContent = (): boolean => {
			const top = openStack[openStack.length - 1];
			return top !== undefined && top.ns !== 'html' && !top.integration;
		};
		// Decode character references in an attribute value (numeric
		// decimal and hexadecimal, plus the named references that can
		// appear in the values compared here).
		const decodeCharRefs = (value: string): string => {
			return value.replace(/&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|sol|frasl|amp|lt|gt|quot|apos);?/gi, (match, body: string) => {
				const lower = body.toLowerCase();
				if (lower === 'sol' || lower === 'frasl') {
					return '/';
				}
				if (lower === 'amp') {
					return '&';
				}
				if (lower === 'lt') {
					return '<';
				}
				if (lower === 'gt') {
					return '>';
				}
				if (lower === 'quot') {
					return '"';
				}
				if (lower === 'apos') {
					return "'";
				}
				if (body.startsWith('#')) {
					const num = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
					if (!isNaN(num) && num > 0 && num <= 0x10FFFF) {
						return String.fromCodePoint(num);
					}
				}
				return match;
			});
		};
		// Returns the decoded value of the named attribute of a tag, or
		// undefined when the tag has no such attribute. Parses attributes
		// properly (names, quoted and unquoted values), so a name inside
		// another attribute's value or inside a longer name such as
		// `data-encoding` is not mistaken for the attribute itself, and an
		// unquoted value may contain `/` (as in `encoding=text/html`).
		// HTML ASCII whitespace only: a non-ASCII space (for example a
		// non-breaking space) or a vertical tab is not an attribute
		// separator, so it stays inside an unquoted value.
		const isAsciiWhitespace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';
		const getAttributeValue = (tag: string, attrName: string): string | undefined => {
			const wanted = attrName.toLowerCase();
			// Skip `<`, an optional `/`, and the tag name.
			let k = tag.startsWith('</') ? 2 : 1;
			while (k < tag.length && !isAsciiWhitespace(tag[k]) && tag[k] !== '/' && tag[k] !== '>') {
				k++;
			}
			while (k < tag.length) {
				// Skip whitespace and `/` between attributes.
				while (k < tag.length && (isAsciiWhitespace(tag[k]) || tag[k] === '/')) {
					k++;
				}
				if (k >= tag.length || tag[k] === '>') {
					return undefined;
				}
				// Attribute name.
				const nameStart = k;
				while (k < tag.length && !isAsciiWhitespace(tag[k]) && tag[k] !== '=' && tag[k] !== '/' && tag[k] !== '>') {
					k++;
				}
				const name = tag.slice(nameStart, k).toLowerCase();
				// Skip whitespace before `=`.
				while (k < tag.length && isAsciiWhitespace(tag[k])) {
					k++;
				}
				let value: string | undefined;
				if (tag[k] === '=') {
					k++;
					while (k < tag.length && isAsciiWhitespace(tag[k])) {
						k++;
					}
					if (tag[k] === '"') {
						const end = tag.indexOf('"', k + 1);
						value = end === -1 ? tag.slice(k + 1) : tag.slice(k + 1, end);
						k = end === -1 ? tag.length : end + 1;
					} else if (tag[k] === "'") {
						const end = tag.indexOf("'", k + 1);
						value = end === -1 ? tag.slice(k + 1) : tag.slice(k + 1, end);
						k = end === -1 ? tag.length : end + 1;
					} else {
						const valueStart = k;
						while (k < tag.length && !isAsciiWhitespace(tag[k]) && tag[k] !== '>') {
							k++;
						}
						value = tag.slice(valueStart, k);
					}
				}
				if (name === wanted) {
					return value === undefined ? '' : decodeCharRefs(value);
				}
				// Otherwise keep scanning for the wanted attribute.
			}
			return undefined;
		};
		// Table-related elements that the parser ignores outside a table:
		// they only create elements when a `table` is open. Outside one
		// they are not tracked, so they cannot block an end tag.
		const tableContextElementNames = new Set(['tr', 'td', 'th', 'tbody', 'thead', 'tfoot', 'caption', 'colgroup', 'col']);
		// Start tags that implicitly close an open `p` element (when the
		// `p` is in button scope): block-level elements that cannot be
		// inside a paragraph.
		const closesParagraphElementNames = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hgroup', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'li', 'listing', 'main', 'menu', 'nav', 'ol', 'p', 'plaintext', 'pre', 'section', 'summary', 'table', 'ul', 'xmp']);
		// Start tags that break out of foreign content: the parser pops
		// foreign elements until the content is HTML again, then handles
		// the tag as HTML. `font` breaks out only with a color, face or
		// size attribute.
		const breakoutElementNames = new Set(['b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var']);
		const isBreakoutTag = (name: string, tag: string): boolean => {
			if (breakoutElementNames.has(name)) {
				return true;
			}
			if (name === 'font') {
				return getAttributeValue(tag, 'color') !== undefined || getAttributeValue(tag, 'face') !== undefined || getAttributeValue(tag, 'size') !== undefined;
			}
			return false;
		};
		// HTML elements that block an end tag for a foreign element or an
		// integration point: the parser ignores that end tag while one of
		// these is open above the match. (The spec's "special" elements;
		// inline and formatting elements such as span, b and em, and
		// foreign elements, do not block.)
		const specialElementNames = new Set(['address', 'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound', 'blockquote', 'body', 'br', 'button', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'dir', 'div', 'dl', 'dt', 'embed', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'iframe', 'img', 'input', 'li', 'link', 'listing', 'main', 'marquee', 'menu', 'meta', 'nav', 'noembed', 'noframes', 'noscript', 'object', 'ol', 'p', 'param', 'plaintext', 'pre', 'script', 'section', 'select', 'source', 'style', 'summary', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul', 'wbr', 'xmp']);
		// HTML void elements: the parser never pushes them, so they are
		// never on the stack and never block an end tag for an ancestor.
		const voidElementNames = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
		// Integration-point names, per namespace. `annotation-xml` is an
		// integration point only in MathML and only with an HTML encoding.
		const svgIntegrationPointNames = new Set(['foreignobject', 'desc', 'title']);
		const mathIntegrationPointNames = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);
		const isIntegrationPoint = (name: string, ns: 'svg' | 'math', tag: string): boolean => {
			if (ns === 'svg') {
				return svgIntegrationPointNames.has(name);
			}
			if (name === 'annotation-xml') {
				const encoding = getAttributeValue(tag, 'encoding');
				// The value must match exactly (ASCII case-insensitive);
				// leading or trailing whitespace makes it not match.
				return encoding !== undefined && (encoding.toLowerCase() === 'text/html' || encoding.toLowerCase() === 'application/xhtml+xml');
			}
			return mathIntegrationPointNames.has(name);
		};

		// Escape a raw-text element's open tag unless its close tag follows in
		// the same token (a properly closed element, e.g. a <style> block, is
		// legitimate content and is left alone, contents included). The scan
		// is raw-text aware: once an opener is found, its actual end tag is
		// located directly in the remaining raw text — intervening comments,
		// attributes and tags are not interpreted, because the parser treats
		// raw-text contents as plain text. Tag names must end at an HTML
		// tag-name delimiter (ASCII whitespace, `/` or `>`), so `</title:bar>`
		// is not a title closer and a non-ASCII space does not end a name.
		// A `/` after a tag name enters the self-closing state: a `>` ends
		// the tag, anything else reconsumes in the attribute state, so a `/`
		// followed by an attribute does not end the tag. Comments end at -->
		// or --!> and include the abrupt empty forms <!--> and <!--->. A
		// `<?...>` processing instruction, a `<!...>` that is not a comment
		// or a doctype, and an end-tag opening not followed by an ASCII
		// letter (other than a bare `</>`) are bogus comments ending at the
		// first `>`, whatever quotes they contain. A doctype follows its own
		// tokenizer states, including PUBLIC/SYSTEM identifiers and
		// bogus-doctype handling. For <script>, the parser's character-level
		// escaped and double-escaped states apply, including the dash
		// states: `<!--` enters the escaped dash-dash state, a `>` there
		// returns to ordinary script data, a `-` stays, and anything else
		// enters the escaped state; a <script> start tag in the escaped
		// state enters the double-escaped state, and a </script> there only
		// leaves the double-escaped state. Apparent tags in script data are
		// state transitions, not tag tokens: their apparent attributes are
		// data, so a <script>, </script> or --> inside one is still
		// detected. Only the actual closing </script> is scanned as a tag.
		// Close-tag positions are precomputed once per token and searched by
		// binary search, so repeated unclosed openers cost O(1) each instead
		// of rescanning the suffix every time. Comments and declarations are
		// opaque segments. Text outside tags is never modified. Every
		// scanner step consumes at least one character, so the scan always
		// terminates.
		const escapeTruncatingRawTextTags = (html: string): string => {
			// Returns the index of the `>` ending the tag starting at `from`,
			// or -1 if the tag is unterminated, plus whether the tag is
			// self-closing. The self-closing flag is the tokenizer's own:
			// a `/` only counts when it appears where a tag name or an
			// attribute name is expected, so a `/` inside an unquoted
			// attribute value (as in `<title x=y/>`) does not make the tag
			// self-closing. Follows the HTML tokenizer's
			// tag states: the tag name, then attribute names and values. An
			// `=` starts a value only after an attribute name; an `=` at the
			// start of an attribute name (or in the tag name) is a name
			// character, and a quote is a value delimiter only after `=`.
			// Results of `scanTagEnd` by starting position, including
				// failures (`end: -1`): a repeated opener that finds the
				// same closing tag must not rescan its unterminated quoted
				// suffix. This cache is per token, like `html` itself.
			const scanTagEndCache = new Map<number, { end: number; selfClosing: boolean }>();
			const scanTagEnd = (from: number): { end: number; selfClosing: boolean } => {
				const cached = scanTagEndCache.get(from);
				if (cached !== undefined) {
					return cached;
				}
				const result = scanTagEndUncached(from);
				scanTagEndCache.set(from, result);
				return result;
			};
			const scanTagEndUncached = (from: number): { end: number; selfClosing: boolean } => {
				type TagState = 'tagName' | 'selfClosing' | 'beforeAttrName' | 'attrName' | 'afterAttrName' | 'beforeValue' | 'doubleQuoted' | 'singleQuoted' | 'unquoted';
				const isWhitespace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';
				let state: TagState = 'tagName';
				let k = from;
				while (k < html.length) {
					const c = html[k];
					if (state === 'doubleQuoted') {
						if (c === '"') {
							state = 'beforeAttrName';
						}
					} else if (state === 'singleQuoted') {
						if (c === "'") {
							state = 'beforeAttrName';
						}
					} else if (state === 'unquoted') {
						if (c === '>') {
							return { end: k, selfClosing: false };
						}
						if (isWhitespace(c)) {
							state = 'beforeAttrName';
						}
					} else if (state === 'beforeValue') {
						if (c === '"') {
							state = 'doubleQuoted';
						} else if (c === "'") {
							state = 'singleQuoted';
						} else if (c === '>') {
							return { end: k, selfClosing: false };
						} else if (!isWhitespace(c)) {
							state = 'unquoted';
						}
					} else if (state === 'tagName') {
						if (c === '>') {
							return { end: k, selfClosing: false };
						}
						// A `/` immediately after `<` is the end-tag marker,
						// not a self-closing solidus; only a `/` after at
						// least one tag-name character enters the
						// self-closing state.
						if (c === '/' && k > from + 1) {
							state = 'selfClosing';
						} else if (isWhitespace(c)) {
							state = 'beforeAttrName';
						}
					} else if (state === 'selfClosing') {
						if (c === '>') {
							return { end: k, selfClosing: true };
						}
						// Anything else reconsumes in the attribute state:
						// a `/` followed by an attribute does not end the tag.
						state = 'beforeAttrName';
						continue;
					} else if (state === 'beforeAttrName') {
						if (c === '>') {
							return { end: k, selfClosing: false };
						}
						if (c === '/') {
							state = 'selfClosing';
						} else if (!isWhitespace(c)) {
							state = 'attrName';
						}
					} else if (state === 'attrName') {
						if (c === '>') {
							return { end: k, selfClosing: false };
						}
						if (isWhitespace(c)) {
							state = 'afterAttrName';
						} else if (c === '/') {
							state = 'selfClosing';
						} else if (c === '=') {
							state = 'beforeValue';
						}
					} else { // afterAttrName
						if (c === '>') {
							return { end: k, selfClosing: false };
						}
						if (c === '=') {
							state = 'beforeValue';
						} else if (c === '/') {
							state = 'selfClosing';
						} else if (!isWhitespace(c)) {
							state = 'attrName';
						}
					}
					k++;
				}
				return { end: -1, selfClosing: false };
			};

			// Close-tag positions per raw-text element name, and the positions
			// of script state changes (`<!--` and `-->`), precomputed once
			// per token. The main scan calls findEndTag once per opener, and
			// a fresh suffix search per opener is quadratic in the number of
			// unclosed openers; these lists are searched by binary search, so
			// repeated unclosed openers cost O(1) each.
			const closeTagCache = new Map<string, number[]>();
			let scriptStateChanges: number[] | undefined;
			const binarySearchFirst = (positions: number[], from: number): number => {
				let lo = 0;
				let hi = positions.length;
				while (lo < hi) {
					const mid = (lo + hi) >> 1;
					if (positions[mid] < from) {
						lo = mid + 1;
					} else {
						hi = mid;
					}
				}
				return lo < positions.length ? positions[lo] : -1;
			};
			const closeTagPositions = (name: string): number[] => {
				let positions = closeTagCache.get(name);
				if (!positions) {
					positions = [];
					const closeRe = new RegExp(`</${name}(?=[ \\t\\n\\f\\r/>])`, 'gi');
					let match: RegExpExecArray | null;
					while ((match = closeRe.exec(html)) !== null) {
						positions.push(match.index);
					}
					closeTagCache.set(name, positions);
				}
				return positions;
			};
			const getScriptStateChanges = (): number[] => {
				if (!scriptStateChanges) {
					scriptStateChanges = [];
					const stateRe = /<!--|-->/g;
					let match: RegExpExecArray | null;
					while ((match = stateRe.exec(html)) !== null) {
						scriptStateChanges.push(match.index);
					}
				}
				return scriptStateChanges;
			};
			// Comment terminators (`-->` and `--!>`) with their lengths,
			// precomputed once per token. Looking one up by scanning the
			// remaining suffix per comment is quadratic in the number of
			// comments; these are searched by binary search.
			let commentEnds: Array<{ pos: number; len: number }> | undefined;
			const getCommentEnds = (): Array<{ pos: number; len: number }> => {
				if (!commentEnds) {
					commentEnds = [];
					const endRe = /--!>|-->/g;
					let match: RegExpExecArray | null;
					while ((match = endRe.exec(html)) !== null) {
						commentEnds.push({ pos: match.index, len: match[0].length });
					}
				}
				return commentEnds;
			};
			const firstCommentEndAtOrAfter = (from: number): { pos: number; len: number } | undefined => {
				const ends = getCommentEnds();
				let lo = 0;
				let hi = ends.length;
				while (lo < hi) {
					const mid = (lo + hi) >> 1;
					if (ends[mid].pos < from) {
						lo = mid + 1;
					} else {
						hi = mid;
					}
				}
				return lo < ends.length ? ends[lo] : undefined;
			};
			// Results of the character-level script scan, shared across
			// starting positions. The scan is deterministic in (position,
			// state), so the result for every (position, state) visited is
			// recorded: repeated openers whose scans overlap do not rescan
			// the same suffix, which bounds the total work per token.
			const scriptMemo = new Map<string, number>();

			// Script data follows the HTML tokenizer's character-level
			// states, including the dash states. `<!--` enters the
			// escaped dash-dash state (or the double-escaped dash-dash
			// state when already double-escaped); a `>` there returns to
			// ordinary script data, a `-` stays, and anything else enters
			// the escaped (or double-escaped) state. A `-` in the escaped
			// or double-escaped state enters the corresponding dash
			// state. A <script> start tag in the escaped state enters the
			// double-escaped state, and a </script> there only leaves the
			// double-escaped state. Apparent tags are state transitions,
			// not tag tokens: their apparent attributes are data.
			// Returns the index of the </script> closing the element, or
			// -1 if there is none.
			const scanScriptFrom = (start: number): number => {
				type ScriptState = 'data' | 'escaped' | 'double' | 'escDash' | 'escDashDash' | 'dblDash' | 'dblDashDash';
				let state: ScriptState = 'data';
				let j = start;
				// Whether a character can end a tag name: ASCII whitespace,
				// `/` or `>`. A missing character (past the end) is not one.
				const isTagNameDelimiter = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r' || c === '/' || c === '>';
				// The (position, state) pairs visited by this scan. When the
				// scan returns, every pair on the path maps to that result:
				// a later scan starting from any of them follows the same
				// steps and returns the same result, so it stops at once.
				const path: Array<{ j: number; state: ScriptState }> = [];
				const finish = (result: number): number => {
					for (const p of path) {
						scriptMemo.set(p.j + ':' + p.state, result);
					}
					return result;
				};
				// Whether the scan is in double-escaped script data.
				// (A helper, so the loop-head narrowing of `state` does
				// not make the comparison look impossible to the type
				// checker.)
				const inDoubleEscaped = (s: ScriptState): boolean => s === 'double' || s === 'dblDash' || s === 'dblDashDash';
				while (j < html.length) {
					const key = j + ':' + state;
					const memoised = scriptMemo.get(key);
					if (memoised !== undefined) {
						return finish(memoised);
					}
					path.push({ j, state });
					if (html.startsWith('<!--', j)) {
						state = inDoubleEscaped(state) ? 'dblDashDash' : 'escDashDash';
						j += 4;
						continue;
					}
					const c = html[j];
					// Resolve the dash states for this character. `base` is
					// the state the character is processed in; the dash
					// states never process a character themselves.
					let base: 'data' | 'escaped' | 'double';
					if (state === 'escDashDash' || state === 'dblDashDash') {
						if (c === '>') {
							state = 'data';
							j++;
							continue;
						}
						if (c === '-') {
							j++;
							continue;
						}
						base = state === 'escDashDash' ? 'escaped' : 'double';
					} else if (state === 'escDash' || state === 'dblDash') {
						if (c === '-') {
							state = state === 'escDash' ? 'escDashDash' : 'dblDashDash';
							j++;
							continue;
						}
						base = state === 'escDash' ? 'escaped' : 'double';
					} else {
						base = state;
					}
					// Persist the resolved base state: the dash states never
					// process a character themselves, and leaving `state` as
					// a dash state would let the next character (for example
					// a `>`) be misread as ending the comment.
					state = base;
					if (c === '-' && (base === 'escaped' || base === 'double')) {
						state = base === 'escaped' ? 'escDash' : 'dblDash';
						j++;
						continue;
					}
					if (c === '<') {
						// A script tag is recognised by a bounded literal
						// check: `<script` or `</script` (any case) followed
						// by a tag-name delimiter. Matching an
						// arbitrary-length name with a regex scans a whole
						// run of `<` characters at every position, which is
						// quadratic for long `<` runs in escaped script data.
						const lower7 = html.slice(j, j + 7).toLowerCase();
						const lower8 = html.slice(j, j + 8).toLowerCase();
						let nameLen = 0;
						let isEnd = false;
						if (lower8 === '</script' && isTagNameDelimiter(html[j + 8])) {
							nameLen = 8;
							isEnd = true;
						} else if (lower7 === '<script' && isTagNameDelimiter(html[j + 7])) {
							nameLen = 7;
						}
						if (nameLen !== 0) {
							if (isEnd) {
								if (base === 'double') {
									// Leaves the double-escaped state only.
									// Its apparent attributes are data, so
									// keep scanning them character by
									// character instead of skipping the tag.
									state = 'escaped';
									j += nameLen;
									continue;
								}
								return finish(j);
							}
							if (base === 'escaped') {
								state = 'double';
							}
							// A start tag is a state transition only; its
							// apparent attributes are data, so do not skip
							// them either.
							j += nameLen;
							continue;
						}
						// Any other tag in script data is plain text: do not
						// skip it, so a <script> or </script> inside it is
						// still detected.
					}
					j++;
				}
				return finish(-1);
			};

			// Returns the index of the end tag closing `tagName`, searching
			// from `from`, or -1 if there is none.
			const findEndTag = (tagName: string, from: number): number => {
				if (tagName !== 'script') {
					return binarySearchFirst(closeTagPositions(tagName), from);
				}
				// If there is no `</script>` at or after `from`, the state
				// machine can never return one, so there is no closing tag.
				const closePos = binarySearchFirst(closeTagPositions('script'), from);
				if (closePos === -1) {
					return -1;
				}
				// Fast path: the first `</script>` is the closing tag when
				// it precedes the first `<!--` or `-->` at or after `from`,
				// because the state machine stays in plain script data up
				// to that point.
				const changePos = binarySearchFirst(getScriptStateChanges(), from);
				if (changePos === -1 || closePos < changePos) {
					return closePos;
				}
				// A state change precedes the first `</script>`, so the
				// character-level scan is needed. It starts at the first
				// state change, not at `from`: nothing before it can change
				// the state (no `</script>` and no `<!--`/`-->` precede it),
				// so starting there keeps the scan proportional to the
				// region from the first state change to the close tag. The
				// scan itself shares results across starting positions
				// through the memo, so interleaved openers and state
				// changes do not rescan the same suffix per opener.
				return scanScriptFrom(changePos);
			};

			// Returns the index of the `>` ending the doctype starting just
			// after the `<!DOCTYPE` keyword at `from`, or -1 if it is
			// unterminated. Follows the DOCTYPE tokenizer states: the name,
			// then the PUBLIC and SYSTEM identifiers (each quoted, and a `>`
			// inside one still ends the doctype), with anything unexpected
			// after the name falling into bogus-doctype handling, which ends
			// at the first `>` whatever quotes it contains.
			const scanDoctypeEnd = (from: number): number => {
				type DoctypeState = 'beforeName' | 'name' | 'afterName' | 'beforePublicId' | 'publicIdDq' | 'publicIdSq' | 'afterPublicId' | 'betweenIds' | 'beforeSystemId' | 'systemIdDq' | 'systemIdSq' | 'afterSystemId' | 'bogus';
				const isWhitespace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';
				let state: DoctypeState = 'beforeName';
				let k = from;
				while (k < html.length) {
					const c = html[k];
					if (state === 'beforeName') {
						if (c === '>') {
							return k;
						}
						if (!isWhitespace(c)) {
							state = 'name';
						}
					} else if (state === 'name') {
						if (c === '>') {
							return k;
						}
						if (isWhitespace(c)) {
							state = 'afterName';
						}
					} else if (state === 'afterName') {
						if (c === '>') {
							return k;
						}
						if (!isWhitespace(c)) {
							if (html.slice(k, k + 6).toUpperCase() === 'PUBLIC') {
								state = 'beforePublicId';
								k += 6;
								continue;
							}
							if (html.slice(k, k + 6).toUpperCase() === 'SYSTEM') {
								state = 'beforeSystemId';
								k += 6;
								continue;
							}
							state = 'bogus';
						}
					} else if (state === 'beforePublicId') {
						if (c === '>') {
							return k;
						}
						if (c === '"') {
							state = 'publicIdDq';
						} else if (c === "'") {
							state = 'publicIdSq';
						} else if (!isWhitespace(c)) {
							state = 'bogus';
						}
					} else if (state === 'publicIdDq') {
						if (c === '"') {
							state = 'afterPublicId';
						} else if (c === '>') {
							return k;
						}
					} else if (state === 'publicIdSq') {
						if (c === "'") {
							state = 'afterPublicId';
						} else if (c === '>') {
							return k;
						}
					} else if (state === 'afterPublicId') {
						if (c === '>') {
							return k;
						}
						if (c === '"') {
							state = 'systemIdDq';
						} else if (c === "'") {
							state = 'systemIdSq';
						} else if (isWhitespace(c)) {
							state = 'betweenIds';
						} else {
							state = 'bogus';
						}
					} else if (state === 'betweenIds') {
						if (c === '>') {
							return k;
						}
						if (c === '"') {
							state = 'systemIdDq';
						} else if (c === "'") {
							state = 'systemIdSq';
						} else if (!isWhitespace(c)) {
							state = 'bogus';
						}
					} else if (state === 'beforeSystemId') {
						if (c === '>') {
							return k;
						}
						if (c === '"') {
							state = 'systemIdDq';
						} else if (c === "'") {
							state = 'systemIdSq';
						} else if (!isWhitespace(c)) {
							state = 'bogus';
						}
					} else if (state === 'systemIdDq') {
						if (c === '"') {
							state = 'afterSystemId';
						} else if (c === '>') {
							return k;
						}
					} else if (state === 'systemIdSq') {
						if (c === "'") {
							state = 'afterSystemId';
						} else if (c === '>') {
							return k;
						}
					} else if (state === 'afterSystemId') {
						if (c === '>') {
							return k;
						}
						if (!isWhitespace(c)) {
							state = 'bogus';
						}
					} else { // bogus
						if (c === '>') {
							return k;
						}
					}
					k++;
				}
				return -1;
			};

			let out = '';
			let i = 0;
			// Set once an unclosed raw-text opener has been escaped: the
			// text after it was raw text, so a `<!--` there is not a comment.
			let escapedUnclosedOpener = false;
			while (i < html.length) {
				if (html[i] !== '<') {
					const next = html.indexOf('<', i);
					const end = next === -1 ? html.length : next;
					out += html.slice(i, end);
					i = end;
					continue;
				}
				// Comment: opaque segment.
				if (html.startsWith('<!--', i)) {
					// Abruptly closed empty comments: <!--> and <!--->.
					if (html[i + 4] === '>') {
						out += html.slice(i, i + 5);
						i += 5;
						continue;
					}
					if (html[i + 4] === '-' && html[i + 5] === '>') {
						out += html.slice(i, i + 6);
						i += 6;
						continue;
					}
					// Otherwise the comment ends at the first --> or --!>.
					// --!> is an incorrectly closed comment, but it still
					// ends the comment.
					const terminator = firstCommentEndAtOrAfter(i + 4);
					if (terminator !== undefined) {
						out += html.slice(i, terminator.pos + terminator.len);
						i = terminator.pos + terminator.len;
						continue;
					}
					// An unterminated `<!--` after an escaped raw-text
					// opener was raw text, not a comment: escape it so it
					// cannot start a comment that swallows the rest of the
					// document. Otherwise leave it literal, as the parser
					// would treat it as a comment start anyway.
					if (escapedUnclosedOpener) {
						out += '&lt;!--';
						i += 4;
						continue;
					}
					out += '<';
					i++;
					continue;
				}
				// CDATA section in foreign content: opaque through `]]>`.
				// In HTML content `<![CDATA[` is a bogus comment (handled
				// below), but inside a foreign element its contents are not
				// tags, so they must not be interpreted.
				if (html.startsWith('<![CDATA[', i) && isForeignContent()) {
					const end = html.indexOf(']]>', i + 9);
					if (end !== -1) {
						out += html.slice(i, end + 3);
						i = end + 3;
						continue;
					}
					// An unterminated CDATA section consumes the rest of
					// the token. But after an escaped unclosed raw-text
					// opener it was raw-text data, so escape every `<` in
					// the rest in one pass instead of rescanning from each
					// one.
					if (escapedUnclosedOpener) {
						out += html.slice(i).replace(/</g, '&lt;');
						break;
					}
					out += html.slice(i);
					i = html.length;
					continue;
				}
				// Declaration or processing instruction: opaque segment.
				if (html[i + 1] === '!' || html[i + 1] === '?') {
					// A `<?...>` processing instruction and a `<!...>` that
					// is not a comment or a doctype are bogus comments: they
					// end at the first `>`, whatever quotes they contain.
					// A doctype follows its own tokenizer states.
					const isDoctype = html[i + 1] === '!' && /^<!doctype(?=[ \t\n\f\r/>])/i.test(html.slice(i));
					const end = isDoctype ? scanDoctypeEnd(i + 9) : html.indexOf('>', i + 2);
					if (end !== -1) {
						out += html.slice(i, end + 1);
						i = end + 1;
						continue;
					}
					// No `>` in the rest of the token: the whole remainder
					// is this unterminated opaque comment. Consume it at
					// once so a long run of such openers does not rescan
					// the suffix on every one. But after an escaped
					// unclosed raw-text opener it was raw-text data, so
					// escape every `<` in the rest in one pass instead of
					// rescanning from each one.
					if (escapedUnclosedOpener) {
						out += html.slice(i).replace(/</g, '&lt;');
						break;
					}
					out += html.slice(i);
					i = html.length;
					continue;
				}
				// An end-tag opening not followed by an ASCII letter (other
				// than a bare `</>`) is a bogus comment ending at the first
				// `>`, whatever quotes it contains.
				if (html[i + 1] === '/' && html[i + 2] !== '>' && !/[A-Za-z]/.test(html[i + 2] ?? '')) {
					const end = html.indexOf('>', i + 2);
					if (end !== -1) {
						out += html.slice(i, end + 1);
						i = end + 1;
						continue;
					}
					// No `>` in the rest of the token: consume the whole
					// remainder as this unterminated bogus comment. But
					// after an escaped unclosed raw-text opener it was
					// raw-text data, so escape every `<` in the rest in
					// one pass instead of rescanning from each one.
					if (escapedUnclosedOpener) {
						out += html.slice(i).replace(/</g, '&lt;');
						break;
					}
					out += html.slice(i);
					i = html.length;
					continue;
				}
				// A `<` that does not start a tag (e.g. `a < b`): literal text.
				if (!/[A-Za-z\/]/.test(html[i + 1] ?? '')) {
					out += '<';
					i++;
					continue;
				}
				const tagScan = scanTagEnd(i);
				if (tagScan.end === -1) {
					// No complete tag: the rest is text. But after an
					// escaped unclosed raw-text opener, the rest was
					// raw-text data: an unterminated tag there would
					// become active HTML syntax spanning subsequent
					// tokens. Escape every `<` in the rest in one pass
					// instead of rescanning from each one: the tag is
					// unterminated, so no `>` in the rest can terminate
					// a tag, and every `<` in it is raw-text data.
					if (escapedUnclosedOpener) {
						out += html.slice(i).replace(/</g, '&lt;');
						break;
					}
					out += html.slice(i);
					break;
				}
				const tagEnd = tagScan.end;
				const isSelfClosing = tagScan.selfClosing;
				const tag = html.slice(i, tagEnd + 1);
				// The name runs to the next tag-name delimiter (ASCII
				// whitespace, `/` or `>`), so `title:bar` is a different
				// name than `title` and a non-ASCII space does not end a name.
				const nameMatch = /^<\/?([^ \t\n\f\r\/>]+)/.exec(tag);
				const tagName = nameMatch ? nameMatch[1].toLowerCase() : undefined;
				if (!tagName) {
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				const isEndTag = tag.startsWith('</');
				if (isEndTag) {
					// Find the matching open element, and whether an end
					// tag for a foreign element or an integration point is
					// blocked by a special HTML element above the match.
					// Both are constant time: the matching index is the top
					// of the name's position stack, and the end tag is
					// blocked when the top special index is above the
					// match. Pushes of unrelated elements change neither,
					// so repeated closers stay fast even when interleaved
					// with openers.
					let matched = -1;
					let blocked = false;
					const positions = namePositions.get(tagName);
					if (positions !== undefined && positions.length > 0) {
						matched = positions[positions.length - 1];
						const entry = openStack[matched];
						// An end tag is ignored while a special HTML element
						// is open above the match, unless the match itself
						// is a special HTML element (which closes normally).
						// This applies to foreign matches and to ordinary
						// HTML matches alike: a non-special element such as
						// `span` cannot close across an open `div`. Inline
						// and formatting elements, and foreign elements, do
						// not block.
						const entryIsSpecialHtml = entry.ns === 'html' && specialElementNames.has(entry.name);
						if (!entryIsSpecialHtml) {
							blocked = specialPositions.length > 0 && specialPositions[specialPositions.length - 1] > matched;
						}
						// A scope boundary above the match also blocks the
						// end tag, even when the match itself is special:
						// a `div` below an open `table` is out of scope, so
						// `</div>` is ignored. A `p` or `section` above the
						// match is not a boundary, so the tag still closes.
						if (!blocked) {
							blocked = scopePositions.length > 0 && scopePositions[scopePositions.length - 1] > matched;
						}
						// Tag-specific scopes: `</p>` uses button scope (a
						// `button` above the `p` makes it out of scope) and
						// `</li>`, `</dd>`, `</dt>` use list-item scope (a
						// `ul` or `ol` above the match makes it out of
						// scope). Other closers keep the generic scope above.
						if (!blocked) {
							if (tagName === 'p') {
								blocked = !isInButtonScope(matched);
							} else if (tagName === 'li') {
								// Only `</li>` uses list-item scope. `</dd>`
								// and `</dt>` use ordinary element scope, so
								// a `ul` or `ol` above them does not block the
								// closer.
								blocked = !isInListItemScope(matched);
							}
						}
					}
					if (matched !== -1) {
						if (!blocked) {
							truncateStack(matched);
							out += tag;
							i = tagEnd + 1;
							continue;
						}
						// Blocked: the parser ignores this end tag, so
						// leave it literal for the preview's parser to
						// ignore the same way.
						out += tag;
						i = tagEnd + 1;
						continue;
					}
					// A close tag for a raw-text element with no preserved
					// open tag before it in this token is stray: escape it.
					// In foreign content it is a stray foreign end tag, so
					// leave it literal.
					if (rawTextElementNames.includes(tagName) && !isForeignContent()) {
						out += md.utils.escapeHtml(tag);
						i = tagEnd + 1;
						continue;
					}
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				// Start tag.
				let inForeign = isForeignContent();
				if (inForeign && isBreakoutTag(tagName, tag)) {
					// A breakout tag exits foreign content, then the tag
					// is handled as HTML.
					applyBreakout();
					inForeign = false;
				}
				if (inForeign) {
					// Inside a foreign element, a raw-text name is a
					// foreign element, not an HTML raw-text element. The
					// element takes the namespace of the foreign element
					// it is inside; an integration point re-enters HTML
					// content. A self-closing tag has no children, so it
					// is not tracked.
					if (!isSelfClosing) {
						// The namespace comes from the foreign element the
						// tag is inside, except that an `svg` start tag
						// directly inside an `annotation-xml` element enters
						// the SVG namespace (the annotation-xml exception in
						// the HTML parser).
						let ns = openStack[openStack.length - 1].ns as 'svg' | 'math';
						if (openStack[openStack.length - 1].name === 'annotation-xml' && tagName === 'svg') {
							ns = 'svg';
						}
						pushStack({ name: tagName, ns, integration: isIntegrationPoint(tagName, ns, tag) });
					}
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				// Implicit closures, applied only when the start tag is
				// actually emitted as HTML. A start tag for an element
				// that cannot be inside a paragraph implicitly closes an
				// open `p` (when the `p` is in button scope); a new
				// `<li>` closes the previous `<li>`, and a `<dt>` or
				// `<dd>` closes the previous `<dt>` or `<dd>` (when in
				// list-item scope). An escaped raw-text opener is literal
				// text, not an element, so it closes nothing: these run
				// below, at the point where the tag is known to be
				// emitted, not here.
				const closeParagraphIfOpen = (): void => {
					const pPositions = namePositions.get('p');
					if (pPositions !== undefined && pPositions.length > 0) {
						const pIndex = pPositions[pPositions.length - 1];
						if (isInButtonScope(pIndex)) {
							truncateStack(pIndex);
						}
					}
				};
				const closeListItemIfOpen = (): void => {
					const liPositions = namePositions.get('li');
					if (liPositions !== undefined && liPositions.length > 0) {
						const liIndex = liPositions[liPositions.length - 1];
						// The search stops at an intervening special element
						// other than `address`, `div` or `p`: if one is open
						// above the earlier `li`, it remains open.
						if (isInListItemScope(liIndex) && !(stoppingSpecialPositions.length > 0 && stoppingSpecialPositions[stoppingSpecialPositions.length - 1] > liIndex)) {
							truncateStack(liIndex);
						}
					}
				};
				// A new `<button>` implicitly closes an earlier `<button>`
				// when it is in button scope.
				const closeButtonIfOpen = (): void => {
					const buttonPositions = namePositions.get('button');
					if (buttonPositions !== undefined && buttonPositions.length > 0) {
						const buttonIndex = buttonPositions[buttonPositions.length - 1];
						if (isInButtonScope(buttonIndex)) {
							truncateStack(buttonIndex);
						}
					}
				};
				const closeDefinitionIfOpen = (): void => {
					const dtPositions = namePositions.get('dt');
					const ddPositions = namePositions.get('dd');
					const dtIndex = dtPositions !== undefined && dtPositions.length > 0 ? dtPositions[dtPositions.length - 1] : -1;
					const ddIndex = ddPositions !== undefined && ddPositions.length > 0 ? ddPositions[ddPositions.length - 1] : -1;
					const index = Math.max(dtIndex, ddIndex);
					if (index !== -1 && isInListItemScope(index) && !(stoppingSpecialPositions.length > 0 && stoppingSpecialPositions[stoppingSpecialPositions.length - 1] > index)) {
						truncateStack(index);
					}
				};
				// HTML content. A `mglyph` or `malignmark` inside a
					// MathML text integration point stays in the MathML
					// namespace (the HTML parser's MathML text
					// integration-point exceptions): it is a foreign
				// element, not an HTML element.
				const top = openStack[openStack.length - 1];
				if (top !== undefined && top.ns === 'math' && top.integration && mathIntegrationPointNames.has(top.name)
					&& (tagName === 'mglyph' || tagName === 'malignmark')) {
					if (!isSelfClosing) {
						pushStack({ name: tagName, ns: 'math', integration: false });
					}
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				if (!isSelfClosing && (tagName === 'svg' || tagName === 'math')) {
					pushStack({ name: tagName, ns: tagName as 'svg' | 'math', integration: false });
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				if (!rawTextElementNames.includes(tagName)) {
					// An ordinary HTML element: track it, so an end tag
					// for an ancestor above it is handled correctly. The
					// self-closing solidus is ignored for non-void HTML
					// elements, so `<div/>` is an open div; void elements
					// are never pushed, so they never block an end tag.
					// Implicit closures run first: a block-level start tag
					// closes an open `p`, a new `<li>` closes the previous
					// `<li>`, and a `<dt>` or `<dd>` closes the previous
					// `<dt>` or `<dd>`. A void element such as `<hr>` is
					// still emitted as HTML, so it closes a `p` even
					// though it is never pushed.
					if (closesParagraphElementNames.has(tagName)) {
						closeParagraphIfOpen();
					}
					if (tagName === 'li') {
						closeListItemIfOpen();
					} else if (tagName === 'dt' || tagName === 'dd') {
						closeDefinitionIfOpen();
					} else if (tagName === 'button') {
						closeButtonIfOpen();
					}
					if (!voidElementNames.has(tagName)) {
						// A table-related start tag outside a table is
						// ignored by the parser, so it is not tracked.
						// (A `table` itself always creates the context.)
						const tablePositions = namePositions.get('table');
						const inTable = tablePositions !== undefined && tablePositions.length > 0;
						if (tableContextElementNames.has(tagName) && !inTable) {
							out += tag;
							i = tagEnd + 1;
							continue;
						}
						pushStack({ name: tagName, ns: 'html', integration: false });
					}
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				if (unclosableRawTextElements.includes(tagName)) {
					out += md.utils.escapeHtml(tag);
					escapedUnclosedOpener = true;
					i = tagEnd + 1;
					continue;
				}
				// Raw-text open tag: find its actual end tag directly in
				// the remaining raw text. The name must end at a delimiter,
				// so `</title:bar>` does not close a title. For <script>,
				// the escaped and double-escaped states decide which
				// </script> actually closes the element.
				const closeStart = findEndTag(tagName, tagEnd + 1);
				if (closeStart === -1) {
					out += md.utils.escapeHtml(tag);
					escapedUnclosedOpener = true;
					i = tagEnd + 1;
					continue;
				}
				const closeEnd = scanTagEnd(closeStart).end;
				if (closeEnd === -1) {
					// Unterminated end tag: escape the opener instead.
					out += md.utils.escapeHtml(tag);
					escapedUnclosedOpener = true;
					i = tagEnd + 1;
					continue;
				}
				// Preserve the open tag, its contents and its close tag.
				// A preserved raw-text element is emitted as HTML, so it
				// closes an open `p` when its name is a paragraph-closing
				// one (only `xmp` among the raw-text elements can be
				// preserved). An escaped opener is literal text and
				// closes nothing, so the closure runs only here.
				if (closesParagraphElementNames.has(tagName)) {
					closeParagraphIfOpen();
				}
				out += html.slice(i, closeEnd + 1);
				i = closeEnd + 1;
			}
			return out;
		};

		// A generated block wrapper (paragraph, heading, list item, ...)
		// is a breakout tag, so it exits foreign content before the
		// block's inline tokens run — including blocks with no inline
		// HTML at all, where no `html_inline` handler runs. Hook the
		// renderer's token dispatch for the block-opening tokens whose
		// tag is a breakout tag, and apply the breakout to the shared
		// stack. The hook is a no-op when there is no render environment
		// (the fallbacks below call `renderToken` without one).
		const blockBreakoutTokenTypes = new Set([
			'paragraph_open', 'heading_open', 'bullet_list_open',
			'ordered_list_open', 'list_item_open', 'blockquote_open',
			'table_open', 'dl_open', 'dt_open', 'dd_open',
			'hr', 'fence', 'code_block',
		]);
		const originalRenderToken = md.renderer.renderToken.bind(md.renderer);
		// `renderToken` is declared with three arguments; the renderer
		// passes the environment as a fourth at runtime (from `render`),
		// so it is an optional parameter here, and the original is called
		// with the three arguments its declaration supports (it renders
		// the tag from the token and the options, and does not use the
		// environment).
		md.renderer.renderToken = (tokens, idx, options, env?: unknown) => {
			if (env !== undefined && env !== null && blockBreakoutTokenTypes.has(tokens[idx].type)) {
				ensureRenderStack(env);
				applyBreakout();
			}
			return originalRenderToken(tokens, idx, options);
		};

		const originalInline = md.renderer.rules.html_inline;
		md.renderer.rules.html_inline = (tokens, idx, options, env, self) => {
			const token = tokens[idx];
			// An `html_inline` token holds exactly one tag.
			ensureRenderStack(env);
			if (inlineTokens !== tokens) {
				// A new block: end the previous block's inline scope,
				// then the generated wrapper breaks out of foreign
				// content and is tracked as a placeholder HTML element
				// on the shared stack.
				endInlineBlock();
				applyBreakout();
				inlinePlaceholder = { name: 'p', ns: 'html', integration: false };
				inlinePlaceholderIndex = openStack.length;
				pushStack(inlinePlaceholder);
				inlineTokens = tokens;
			}
			token.content = escapeTruncatingRawTextTags(token.content);
			if (originalInline) {
				return originalInline(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};

		const originalBlock = md.renderer.rules.html_block;
		const myHtmlBlock: MarkdownIt.Renderer.RenderRule = (tokens, idx, options, env, self) => {
			const token = tokens[idx];
			ensureRenderStack(env);
			// The previous block's inline scope (if any) is over.
			endInlineBlock();
			// `pluginSourceMap` wraps this rule (it is registered after
			// it) and emits a `<div ...></div>` marker before each
			// `html_block`. That marker is a breakout tag, so it exits
			// foreign content before this block's content is parsed. When
			// this rule has been wrapped, apply the same breakout here.
			if (md.renderer.rules.html_block !== myHtmlBlock) {
				applyBreakout();
			}
			token.content = escapeTruncatingRawTextTags(token.content);
			if (originalBlock) {
				return originalBlock(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};
		md.renderer.rules.html_block = myHtmlBlock;
	}

	#toResourceUri(href: string, currentDocument: vscode.Uri | undefined, resourceProvider: WebviewResourceProvider | undefined): string {
		try {
			// Support file:// links
			if (isOfScheme(Schemes.file, href)) {
				const uri = vscode.Uri.parse(href);
				if (resourceProvider) {
					return resourceProvider.asWebviewUri(uri).toString(true);
				}
				// Not sure how to resolve this
				return href;
			}

			// If original link doesn't look like a url with a scheme, assume it must be a link to a file in workspace
			if (!/^[a-z\-]+:/i.test(href)) {
				// Use a fake scheme for parsing
				let uri = vscode.Uri.parse('markdown-link:' + href);

				// Relative paths should be resolved correctly inside the preview but we need to
				// handle absolute paths specially to resolve them relative to the workspace root
				if (uri.path[0] === '/' && currentDocument) {
					const root = vscode.workspace.getWorkspaceFolder(currentDocument);
					if (root) {
						uri = vscode.Uri.joinPath(root.uri, uri.fsPath).with({
							fragment: uri.fragment,
							query: uri.query,
						});

						if (resourceProvider) {
							return resourceProvider.asWebviewUri(uri).toString(true);
						} else {
							uri = uri.with({ scheme: 'markdown-link' });
						}
					}
				}

				return uri.toString(true).replace(/^markdown-link:/, '');
			}

			return href;
		} catch {
			return href;
		}
	}
}

async function getMarkdownOptions(md: () => MarkdownIt): Promise<MarkdownIt.Options> {
	const hljs = (await import('highlight.js')).default;
	return {
		html: true,
		highlight: (str: string, lang?: string) => {
			lang = normalizeHighlightLang(lang);
			if (lang && hljs.getLanguage(lang)) {
				try {
					return hljs.highlight(str, {
						language: lang,
						ignoreIllegals: true,
					}).value;
				}
				catch (error) { }
			}
			return md().utils.escapeHtml(str);
		}
	};
}

function normalizeHighlightLang(lang: string | undefined) {
	switch (lang?.toLowerCase()) {
		case 'shell':
			return 'sh';

		case 'py3':
			return 'python';

		case 'tsx':
		case 'typescriptreact':
			// Workaround for highlight not supporting tsx: https://github.com/isagalaev/highlight.js/issues/1155
			return 'jsx';

		case 'json5':
		case 'jsonc':
			return 'json';

		case 'c#':
		case 'csharp':
			return 'cs';

		default:
			return lang;
	}
}
