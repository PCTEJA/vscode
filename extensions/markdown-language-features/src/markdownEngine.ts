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
			// or -1 if the tag is unterminated. Follows the HTML tokenizer's
			// tag states: the tag name, then attribute names and values. An
			// `=` starts a value only after an attribute name; an `=` at the
			// start of an attribute name (or in the tag name) is a name
			// character, and a quote is a value delimiter only after `=`.
			const scanTagEnd = (from: number): number => {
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
							return k;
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
							return k;
						} else if (!isWhitespace(c)) {
							state = 'unquoted';
						}
					} else if (state === 'tagName') {
						if (c === '>') {
							return k;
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
							return k;
						}
						// Anything else reconsumes in the attribute state:
						// a `/` followed by an attribute does not end the tag.
						state = 'beforeAttrName';
						continue;
					} else if (state === 'beforeAttrName') {
						if (c === '>') {
							return k;
						}
						if (!isWhitespace(c) && c !== '/') {
							state = 'attrName';
						}
					} else if (state === 'attrName') {
						if (c === '>') {
							return k;
						}
						if (isWhitespace(c)) {
							state = 'afterAttrName';
						} else if (c === '/') {
							state = 'beforeAttrName';
						} else if (c === '=') {
							state = 'beforeValue';
						}
					} else { // afterAttrName
						if (c === '>') {
							return k;
						}
						if (c === '=') {
							state = 'beforeValue';
						} else if (c === '/') {
							state = 'beforeAttrName';
						} else if (!isWhitespace(c)) {
							state = 'attrName';
						}
					}
					k++;
				}
				return -1;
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
			// Results of the character-level script scan, cached by the
			// position the scan started at. The scan's result depends only
			// on that start position (it always begins in plain script
			// data), so repeated openers before the same state change share
			// one scan instead of each rescanning the suffix.
			const scriptFallbackCache = new Map<number, number>();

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
				let state: 'data' | 'escaped' | 'double' | 'escDash' | 'escDashDash' | 'dblDash' | 'dblDashDash' = 'data';
				let j = start;
				while (j < html.length) {
					if (html.startsWith('<!--', j)) {
						state = (state === 'double' || state === 'dblDash' || state === 'dblDashDash') ? 'dblDashDash' : 'escDashDash';
						j += 4;
						continue;
					}
					const c = html[j];
					if (state === 'escDashDash') {
						if (c === '>') {
							state = 'data';
							j++;
							continue;
						}
						if (c === '-') {
							j++;
							continue;
						}
						state = 'escaped';
					} else if (state === 'dblDashDash') {
						if (c === '>') {
							state = 'data';
							j++;
							continue;
						}
						if (c === '-') {
							j++;
							continue;
						}
						state = 'double';
					} else if (state === 'escDash') {
						if (c === '-') {
							state = 'escDashDash';
							j++;
							continue;
						}
						state = 'escaped';
					} else if (state === 'dblDash') {
						if (c === '-') {
							state = 'dblDashDash';
							j++;
							continue;
						}
						state = 'double';
					}
					// state is now 'data', 'escaped', or 'double'.
					if (c === '-' && (state === 'escaped' || state === 'double')) {
						state = state === 'escaped' ? 'escDash' : 'dblDash';
						j++;
						continue;
					}
					if (c === '<') {
						const nameMatch = /^<\/?([^ \t\n\f\r\/>]+)/.exec(html.slice(j));
						if (nameMatch && nameMatch[1].toLowerCase() === 'script') {
							const isEnd = html[j + 1] === '/';
							if (isEnd) {
								if (state === 'double') {
									// Leaves the double-escaped state only.
									// Its apparent attributes are data, so
									// keep scanning them character by
									// character instead of skipping the tag.
									state = 'escaped';
									j += nameMatch[0].length;
									continue;
								}
								return j;
							}
							if (state === 'escaped') {
								state = 'double';
							}
							// A start tag is a state transition only; its
							// apparent attributes are data, so do not skip
							// them either.
							j += nameMatch[0].length;
							continue;
						}
						// Any other tag in script data is plain text: do not
						// skip it, so a <script> or </script> inside it is
						// still detected.
					}
					j++;
				}
				return -1;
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
				// region from the first state change to the close tag, and
				// the cached result is shared by every opener before the
				// same state change.
				let cached = scriptFallbackCache.get(changePos);
				if (cached === undefined) {
					cached = scanScriptFrom(changePos);
					scriptFallbackCache.set(changePos, cached);
				}
				return cached;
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
			// Foreign content (SVG/MathML) and HTML integration points. A
			// raw-text element name inside a foreign element is a foreign
			// element, not an HTML raw-text element: an SVG <title> is an
			// HTML integration point, so a raw-text element inside it is
			// HTML raw text and still truncates, while a <style> directly
			// inside <svg> is a foreign element and does not. Only the
			// foreign roots and the integration points are tracked: any
			// other element cannot change whether the content is foreign
			// or HTML. The stack is per token; a foreign element opened in
			// an earlier token (for example across a blank line) is not
			// seen here.
			const foreignElementNames = new Set(['svg', 'math']);
			const integrationPointNames = new Set(['foreignobject', 'desc', 'title', 'annotation-xml', 'mi', 'mo', 'mn', 'ms', 'mtext']);
			// Open foreign elements and integration points, innermost last.
			// The content is foreign exactly when the innermost entry is
			// a foreign element; inside an integration point it is HTML.
			const foreignStack: { name: string; kind: 'foreign' | 'integration' }[] = [];
			const isForeignContent = (): boolean => {
				const top = foreignStack[foreignStack.length - 1];
				return top !== undefined && top.kind === 'foreign';
			};
			// An <annotation-xml> is an integration point only when its
			// encoding is text/html or application/xhtml+xml.
			const isAnnotationXmlIntegrationPoint = (tag: string): boolean => {
				const m = /\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\/>]+))/i.exec(tag);
				const encoding = m ? (m[1] ?? m[2] ?? m[3] ?? '').trim().toLowerCase() : '';
				return encoding === 'text/html' || encoding === 'application/xhtml+xml';
			};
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
					const end1 = html.indexOf('-->', i + 4);
					const end2 = html.indexOf('--!>', i + 4);
					let end = -1;
					let endLength = 3;
					if (end1 !== -1 && (end2 === -1 || end1 < end2)) {
						end = end1;
						endLength = 3;
					} else if (end2 !== -1) {
						end = end2;
						endLength = 4;
					}
					if (end !== -1) {
						out += html.slice(i, end + endLength);
						i = end + endLength;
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
					out += '<';
					i++;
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
					out += '<';
					i++;
					continue;
				}
				// A `<` that does not start a tag (e.g. `a < b`): literal text.
				if (!/[A-Za-z\/]/.test(html[i + 1] ?? '')) {
					out += '<';
					i++;
					continue;
				}
				const tagEnd = scanTagEnd(i);
				if (tagEnd === -1) {
					// No complete tag: the rest is text.
					out += html.slice(i);
					break;
				}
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
				const isSelfClosing = tag.endsWith('/>');
				if (isEndTag) {
					// Pop a matching foreign or integration-point element,
					// and anything opened inside it.
					let matched = -1;
					for (let s = foreignStack.length - 1; s >= 0; s--) {
						if (foreignStack[s].name === tagName) {
							matched = s;
							break;
						}
					}
					if (matched !== -1) {
						foreignStack.length = matched;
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
				if (isForeignContent()) {
					// Inside a foreign element, a raw-text name is a
					// foreign element, not an HTML raw-text element. An
					// integration point re-enters HTML content; anything
					// else stays foreign. A self-closing tag has no
					// children, so it is not tracked.
					if (!isSelfClosing) {
						if (tagName === 'annotation-xml') {
							foreignStack.push({ name: tagName, kind: isAnnotationXmlIntegrationPoint(tag) ? 'integration' : 'foreign' });
						} else if (integrationPointNames.has(tagName)) {
							foreignStack.push({ name: tagName, kind: 'integration' });
						} else {
							foreignStack.push({ name: tagName, kind: 'foreign' });
						}
					}
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				// HTML content.
				if (!isSelfClosing && foreignElementNames.has(tagName)) {
					foreignStack.push({ name: tagName, kind: 'foreign' });
					out += tag;
					i = tagEnd + 1;
					continue;
				}
				if (!rawTextElementNames.includes(tagName)) {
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
				const closeEnd = scanTagEnd(closeStart);
				if (closeEnd === -1) {
					// Unterminated end tag: escape the opener instead.
					out += md.utils.escapeHtml(tag);
					escapedUnclosedOpener = true;
					i = tagEnd + 1;
					continue;
				}
				// Preserve the open tag, its contents and its close tag.
				out += html.slice(i, closeEnd + 1);
				i = closeEnd + 1;
			}
			return out;
		};

		const originalInline = md.renderer.rules.html_inline;
		md.renderer.rules.html_inline = (tokens, idx, options, env, self) => {
			const token = tokens[idx];
			// An `html_inline` token holds exactly one tag.
			token.content = escapeTruncatingRawTextTags(token.content);
			if (originalInline) {
				return originalInline(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};

		const originalBlock = md.renderer.rules.html_block;
		md.renderer.rules.html_block = (tokens, idx, options, env, self) => {
			const token = tokens[idx];
			token.content = escapeTruncatingRawTextTags(token.content);
			if (originalBlock) {
				return originalBlock(tokens, idx, options, env, self);
			} else {
				return self.renderToken(tokens, idx, options);
			}
		};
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
