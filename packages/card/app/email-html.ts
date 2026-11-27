import DOMPurify from 'dompurify';

const SPACING_LIMITS: Record<string, number> = {px: 64, pt: 48, em: 4, rem: 4, ex: 8};

// Rebuild only bounded indentation and whitespace from the parsed CSS values.
// Provider declarations themselves never enter the card.
function spacing(value: string): string {
  const match = value.match(/^(\d+(?:\.\d+)?|\.\d+)(px|pt|em|rem|ex)$/i);
  if (!match) return '';
  const [, amount = '', given = ''] = match;
  const unit = given.toLowerCase();
  const limit = SPACING_LIMITS[unit];
  if (limit === undefined) return '';
  return `${Math.min(Number(amount), limit)}${unit}`;
}

function bordered(cell: HTMLTableCellElement): boolean {
  return (['Top', 'Right', 'Bottom', 'Left'] as const).some(side => {
    const line = cell.style[`border${side}Style`];
    return !!line && line !== 'none' && line !== 'hidden'
      && parseFloat(cell.style[`border${side}Width`]) !== 0;
  });
}

// Most HTML email lays out the page with nested tables. Only a table with its
// own header cells, border attribute or bordered cells is drawn as a grid.
function grid(table: HTMLTableElement): boolean {
  if (Number(table.getAttribute('border')) > 0) return true;
  return Array.from(table.rows).some(row => Array.from(row.cells)
    .some(cell => cell.tagName === 'TH' || bordered(cell)));
}

// Resource-bearing elements, IDs and provider classes are removed. Links keep
// their words and an http(s) or mailto target only, are titled with that target,
// and are inert until a click is handled by the host's openLink API.
export function emailHtml(html: string): string {
  if (!DOMPurify.isSupported) return '';
  const purifier = DOMPurify(window);
  const layout = new WeakMap<Node, string>();
  const grids = new WeakSet<Node>();
  purifier.addHook('uponSanitizeElement', node => {
    if (!(node instanceof HTMLElement)) return;
    if (node instanceof HTMLTableElement && grid(node)) grids.add(node);
    const declarations: string[] = [];
    // Blockquotes already have an app-owned indent. Gmail's usual blockquote
    // padding must not add a second indent at every reply level.
    if (node.tagName !== 'BLOCKQUOTE') {
      const margin = spacing(node.style.marginInlineStart || node.style.marginLeft);
      const padding = spacing(node.style.paddingInlineStart || node.style.paddingLeft);
      const firstLine = spacing(node.style.textIndent);
      if (margin) declarations.push(`margin-inline-start:${margin}`);
      if (padding) declarations.push(`padding-inline-start:${padding}`);
      if (firstLine) declarations.push(`text-indent:${firstLine}`);
    }
    const whitespace = node.style.whiteSpace;
    if (['pre', 'pre-wrap', 'break-spaces'].includes(whitespace)) {
      declarations.push('white-space:pre-wrap');
    } else if (whitespace === 'pre-line') {
      declarations.push('white-space:pre-line');
    }
    if (declarations.length) layout.set(node, declarations.join(';'));
  });
  purifier.addHook('afterSanitizeAttributes', node => {
    const style = layout.get(node);
    if (style) (node as Element).setAttribute('style', style);
    if (grids.has(node)) (node as Element).setAttribute('data-grid', '');
    // A link shows where it leads on hover, whatever its words or the
    // provider's own title say, and never hands the page that opens it a referrer.
    if (node instanceof HTMLAnchorElement) {
      const href = node.getAttribute('href');
      if (href) {
        node.setAttribute('title', href);
        node.setAttribute('rel', 'noopener noreferrer');
        node.setAttribute('target', '_blank');
      } else node.removeAttribute('title');
    }
  });
  return purifier.sanitize(html, {
    ALLOWED_TAGS: ['p', 'div', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup', 'blockquote', 'pre', 'code',
      'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'thead', 'tbody', 'tfoot',
      'tr', 'th', 'td', 'a'],
    ALLOWED_ATTR: ['href', 'title', 'colspan', 'rowspan', 'scope'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:)/i,
    FORBID_CONTENTS: ['script', 'style', 'iframe', 'object', 'template', 'svg', 'math'],
  });
}
