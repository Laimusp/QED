/** Matching is identical in a PDF page's text stream and its mounted text layer.
 * Keep offsets in the original UTF-16 string, including whitespace between runs. */
export function* matches(text: string, query: string) {
  const words = query.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words[0]) return;
  const re = new RegExp(words.join('\\s+'), 'giu');
  for (let m = re.exec(text); m; m = re.exec(text)) yield { start: m.index, end: re.lastIndex };
}

export function clearMarks(root: HTMLElement): void {
  const parents = new Set<Node>();
  for (const mark of root.querySelectorAll('mark[data-fv-hit]')) {
    if (mark.parentNode) parents.add(mark.parentNode);
    mark.replaceWith(document.createTextNode(mark.textContent ?? ''));
  }
  for (const parent of parents) parent.normalize();
}

/** One match may span several styled runs. Never replace a link, a PDF span or a paragraph. */
export function markText(root: HTMLElement, query: string): HTMLElement[][] {
  clearMarks(root);
  if (!query.trim()) return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node instanceof Element && node.matches('style, script, [hidden]')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes: { node: Text; start: number }[] = [];
  let text = '';
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n instanceof Text) {
      nodes.push({ node: n, start: text.length });
      text += n.data;
    } else if (/^(BR|P|H[1-6]|LI|TD|TH|SECTION)$/.test(n.nodeName)) text += '\n';
  }
  const hits: HTMLElement[][] = [];
  let pos = 0;
  for (const hit of matches(text, query)) {
    const group: HTMLElement[] = [];
    while (pos < nodes.length && nodes[pos].start < hit.end) {
      const part = nodes[pos];
      if (part.start + part.node.length <= hit.start) {
        pos++;
        continue;
      }
      const node = part.node;
      const end = hit.end - part.start;
      const from = Math.max(0, hit.start - part.start);
      if (end < node.length) {
        part.node = node.splitText(end);
        part.start = hit.end;
      } else pos++;
      const found = from ? node.splitText(from) : node;
      const mark = document.createElement('mark');
      mark.dataset.fvHit = String(hits.length);
      found.replaceWith(mark);
      mark.append(found);
      group.push(mark);
    }
    if (group.length) hits.push(group);
  }
  return hits;
}

export function selectMatch(hits: HTMLElement[][], index: number, scroll: boolean): void {
  for (const group of hits) {
    for (const mark of group) mark.classList.toggle('fv-current', group === hits[index]);
  }
  if (scroll) hits[index]?.[0].scrollIntoView({ block: 'center', inline: 'nearest' });
}
