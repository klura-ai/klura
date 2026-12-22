/**
 * Reads an HTML document: parse it, select elements with CSS, walk to their
 * neighbours and read text and attributes.
 *
 * This is the small part of the jQuery-style interface that the runtime uses,
 * written directly on the HTML parser (parse5), the node tree (domhandler),
 * the tree helpers (domutils) and the selector engine (css-select). Each
 * method answers as the same method did in cheerio 1.2, which the runtime used
 * before; test/document-query.test.js holds the two side by side.
 */

import {
  _compileUnsafe as compileQuery,
  compile,
  prepareContext,
  type Options as SelectOptions,
} from 'css-select';
import {
  Document,
  cloneNode,
  hasChildren,
  isDocument,
  isTag,
  type AnyNode,
  type Element,
} from 'domhandler';
import * as treeHelpers from 'domutils';
import {
  getChildren,
  getSiblings,
  nextElementSibling,
  removeElement,
  textContent,
  uniqueSort,
} from 'domutils';
import { parse, serializeOuter } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

export type { AnyNode, Element } from 'domhandler';

export interface LoadOptions {
  /** Record where in the source each node starts and ends. */
  sourceCodeLocationInfo?: boolean;
}

/** What `load` returns: call it with a selector or with nodes. */
export interface DocumentQuery {
  (target: string): Selection;
  <T extends AnyNode>(target: T | readonly T[] | Selection<T>): Selection<T>;
  /** The document itself, as a selection of one. */
  root(): Selection<Document>;
  /** The markup of the document, or of the given nodes. */
  html(nodes?: Selection<AnyNode> | AnyNode | readonly AnyNode[]): string;
}

type Predicate = (element: Element) => boolean;

// A selector that starts at the selected elements themselves, not below them.
const STARTS_AT_CONTEXT = /^\s*(?:[+~]|:scope\b)/;
// For these attributes the presence is the value, as in jQuery.
const BOOLEAN_ATTRIBUTE =
  /^(?:autofocus|autoplay|async|checked|controls|defer|disabled|hidden|loop|multiple|open|readonly|required|scoped|selected)$/i;

/**
 * Every element under `nodes` that passes, in document order. The selector
 * engine's own search does not look inside a `template` element, whose content
 * hangs under a node that is not an element. cheerio did look there, and the
 * runtime relies on it: it selects `template` content in order to discard it.
 */
function findAllElements(passes: (element: Element) => boolean, nodes: AnyNode[]): Element[] {
  const found: Element[] = [];
  const pending: AnyNode[][] = [nodes];
  const position: number[] = [0];
  for (;;) {
    const level = pending[0] as AnyNode[];
    const index = position[0] as number;
    if (index >= level.length) {
      if (pending.length === 1) return found;
      pending.shift();
      position.shift();
      continue;
    }
    position[0] = index + 1;
    const node = level[index] as AnyNode;
    if (isTag(node) && passes(node)) found.push(node);
    if (hasChildren(node) && node.children.length > 0) {
      pending.unshift(node.children);
      position.unshift(0);
    }
  }
}

// The helper set the selector engine uses by default, named so it can be passed on.
const TREE = { ...treeHelpers, isTag } as unknown as NonNullable<
  SelectOptions<AnyNode, Element>['adapter']
>;

function matcher(selector: string, options: SelectOptions<AnyNode, Element> = {}): Predicate {
  return compile<AnyNode, Element>(selector, options) as Predicate;
}

function withoutDuplicates<T>(nodes: T[]): T[] {
  return nodes.length > 1 ? Array.from(new Set(nodes)) : nodes;
}

/** A list of nodes from one document, in the order the method that made it gives. */
export class Selection<T extends AnyNode = Element> implements Iterable<T> {
  readonly [index: number]: T;
  readonly length: number;

  constructor(
    nodes: readonly T[],
    private readonly origin: Selection<AnyNode> | null = null,
  ) {
    this.length = nodes.length;
    for (const [index, node] of nodes.entries()) {
      (this as unknown as Record<number, T>)[index] = node;
    }
  }

  [Symbol.iterator](): Iterator<T> {
    return this.toArray()[Symbol.iterator]();
  }

  toArray(): T[] {
    return Array.prototype.slice.call(this) as T[];
  }

  get(): T[];
  get(index: number): T | undefined;
  // eslint-disable-next-line sonarjs/function-return-type -- One node, or all, as in jQuery.
  get(index?: number): T | T[] | undefined {
    if (index === undefined) return this.toArray();
    return this[index < 0 ? this.length + index : index];
  }

  each(callback: (index: number, node: T) => unknown): this {
    for (let index = 0; index < this.length; index += 1) {
      const node = this[index] as T;
      if (callback.call(node, index, node) === false) break;
    }
    return this;
  }

  first(): Selection<T> {
    return this.length > 1 ? this.derive(this.toArray().slice(0, 1)) : this;
  }

  /** Descendants that match, or of the given nodes those inside this selection. */
  find(target: string | AnyNode | Selection<AnyNode>): Selection {
    if (!target) return this.derive<Element>([]);
    if (typeof target !== 'string') {
      const candidates = target instanceof Selection ? target.toArray() : [target];
      const context = this.toArray();
      return this.derive(
        candidates.filter((node) => context.some((ancestor) => contains(ancestor, node))),
      ) as Selection;
    }
    const context = this.toArray() as AnyNode[];
    const searched = STARTS_AT_CONTEXT.test(target) ? context : this.children().toArray();
    // The engine's own search stops at `template`; this one does not, see findAllElements.
    const query = compileQuery<AnyNode, Element>(target, { adapter: TREE, context }, searched);
    const start = prepareContext<AnyNode, Element>(searched, TREE, query.shouldTestNextSiblings);
    return this.derive(findAllElements(query, start));
  }

  children(selector?: string): Selection {
    return this.related((node) => getChildren(node).filter(isTag), selector, withoutDuplicates);
  }

  /** Every element ancestor, nearest first. */
  parents(selector?: string): Selection {
    return this.related(
      (node) => {
        const found: Element[] = [];
        let at: AnyNode = node;
        while (at.parent && !isDocument(at.parent)) {
          found.push(at.parent as Element);
          at = at.parent;
        }
        return found;
      },
      selector,
      uniqueSort,
      (nodes) => [...nodes].reverse(),
    );
  }

  siblings(selector?: string): Selection {
    return this.related(
      (node) =>
        getSiblings(node).filter((other): other is Element => isTag(other) && other !== node),
      selector,
      uniqueSort,
    );
  }

  /** The element right after each one. */
  next(selector?: string): Selection {
    return this.related((node) => {
      const following = nextElementSibling(node);
      return following === null ? [] : [following];
    }, selector);
  }

  /** The nearest element, starting with the node itself, that matches. */
  closest(selector: string): Selection {
    const found: Element[] = [];
    if (!selector) return this.derive(found);
    const matches = matcher(selector);
    for (const node of this) {
      let at: AnyNode | null = isDocument(node) || isTag(node) ? node : node.parent;
      while (at && isTag(at)) {
        if (matches(at)) {
          if (!found.includes(at)) found.push(at);
          break;
        }
        at = at.parent;
      }
    }
    return this.derive(found);
  }

  /** All child nodes, text and comments included. */
  contents(): Selection<AnyNode> {
    return this.derive(
      this.toArray().flatMap((node): AnyNode[] => (hasChildren(node) ? node.children : [])),
    );
  }

  filter(match: string | ((index: number, node: T) => boolean)): Selection<T> {
    if (typeof match !== 'string') {
      return this.derive(this.toArray().filter((node, index) => match.call(node, index, node)));
    }
    const matches = matcher(match);
    return this.derive(this.toArray().filter((node) => isTag(node) && matches(node)));
  }

  /** The elements that have a matching descendant. */
  has(selector: string): Selection<T> {
    return this.filter(`:has(${selector})`);
  }

  /** Whether any element in the selection matches. */
  is(selector: string): boolean {
    if (!selector) return false;
    const matches = matcher(selector);
    return this.toArray().some((node) => isTag(node) && matches(node));
  }

  /** This selection together with other nodes, in document order. */
  add(other: string | AnyNode | readonly AnyNode[] | Selection<AnyNode>): Selection<AnyNode> {
    let added: AnyNode[];
    if (typeof other === 'string') added = this.rootSelection().find(other).toArray();
    else if (other instanceof Selection) added = other.toArray();
    else added = Array.isArray(other) ? [...(other as readonly AnyNode[])] : [other as AnyNode];
    return this.derive(uniqueSort([...(this.toArray() as AnyNode[]), ...added]));
  }

  /** This selection together with the one it was made from. */
  addBack(): Selection<AnyNode> {
    return this.origin ? this.add(this.origin) : (this as unknown as Selection<AnyNode>);
  }

  /** The value of an attribute on the first element, or undefined. */
  attr(name: string): string | undefined {
    const element = this[0];
    if (!element || !isTag(element)) return undefined;
    if (Object.hasOwn(element.attribs, name)) {
      return BOOLEAN_ATTRIBUTE.test(name) ? name : element.attribs[name];
    }
    if (element.name === 'option' && name === 'value') return textContent(element.children);
    if (
      element.name === 'input' &&
      (element.attribs.type === 'radio' || element.attribs.type === 'checkbox') &&
      name === 'value'
    ) {
      return 'on';
    }
    return undefined;
  }

  /** The text of every node in the selection and below, script and style text included. */
  text(): string {
    let text = '';
    for (const node of this) text += textContent(node);
    return text;
  }

  /** Takes the nodes out of the document. */
  remove(): this {
    for (const node of this) {
      removeElement(node);
      node.prev = null;
      node.next = null;
      node.parent = null;
    }
    return this;
  }

  /** Deep copies, detached from the document. */
  clone(): Selection<T> {
    const copies = this.toArray().map((node) => cloneNode(node, true));
    const holder = new Document(copies);
    for (const copy of copies) copy.parent = holder;
    return this.derive(copies);
  }

  private derive<U extends AnyNode>(nodes: readonly U[]): Selection<U> {
    return new Selection(nodes, this as unknown as Selection<AnyNode>);
  }

  private rootSelection(): Selection<AnyNode> {
    let at: Selection<AnyNode> = this as unknown as Selection<AnyNode>;
    while (at.origin) at = at.origin;
    return at;
  }

  private related(
    step: (node: T) => Element[],
    selector: string | undefined,
    ...tidy: ((nodes: Element[]) => Element[])[]
  ): Selection {
    let found: Element[] = [];
    for (const node of this) {
      const reached = step(node);
      if (reached.length > 0) found = found.concat(reached);
    }
    if (selector) {
      const matches = matcher(selector);
      found = found.filter((node) => matches(node));
    }
    // With one element there is nothing to merge or put in order.
    if (this.length > 1 && found.length > 1) {
      for (const pass of tidy) found = pass(found);
    }
    return this.derive(found);
  }
}

function contains(container: AnyNode, contained: AnyNode): boolean {
  for (let at = contained.parent; at; at = at.parent) {
    if ((at as AnyNode) === container) return true;
  }
  return false;
}

function render(nodes: readonly AnyNode[]): string {
  const flat = nodes.flatMap((node) => (isDocument(node) ? node.children : [node]));
  let markup = '';
  for (const node of flat) markup += serializeOuter(node, { treeAdapter: adapter });
  return markup;
}

/**
 * Parses a whole HTML document the way a browser does, adding the `html`,
 * `head` and `body` elements a fragment leaves out.
 */
export function load(content: string | Buffer, options: LoadOptions = {}): DocumentQuery {
  const html = typeof content === 'string' ? content : content.toString();
  const document = parse(html, {
    treeAdapter: adapter,
    scriptingEnabled: true,
    sourceCodeLocationInfo: options.sourceCodeLocationInfo === true,
  });
  const root = new Selection<Document>([document]);

  const query = ((target: string | AnyNode | readonly AnyNode[] | Selection<AnyNode>) => {
    if (typeof target === 'string') return root.find(target);
    if (target instanceof Selection) return target;
    const nodes = Array.isArray(target) ? (target as readonly AnyNode[]) : [target as AnyNode];
    return new Selection<AnyNode>(nodes, root as unknown as Selection<AnyNode>);
  }) as DocumentQuery;
  query.root = () => root;
  query.html = (nodes) => {
    if (nodes === undefined) return render([document]);
    if (nodes instanceof Selection) return render(nodes.toArray());
    return render(Array.isArray(nodes) ? (nodes as readonly AnyNode[]) : [nodes as AnyNode]);
  };
  return query;
}
