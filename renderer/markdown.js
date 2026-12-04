'use strict';

function appendMarkdown(container, source, openLink) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const make = (tag, parent, value) => {
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    parent.append(node);
    return node;
  };
  const inline = (parent, line) => {
    const tokens = /\x60[^\x60]+\x60|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\)/gi;
    let end = 0;
    for (const match of line.matchAll(tokens)) {
      const [value] = match;
      parent.append(line.slice(end, match.index));
      end = match.index + value.length;
      if (value.startsWith('\x60')) {
        make('code', parent, value.slice(1, -1));
      } else if (value.startsWith('**')) {
        make('strong', parent, value.slice(2, -2));
      } else {
        const split = value.lastIndexOf('](');
        const href = value.slice(split + 2, -1);
        const link = make('a', parent, value.slice(1, split));
        link.href = href;
        link.addEventListener('click', event => {
          event.preventDefault();
          openLink(href);
        });
      }
    }
    parent.append(line.slice(end));
  };
  const heading = /^\s*(#{1,5})\s+(.+)$/;
  const bullet = /^\s*([-*+]|\d+[.)])\s+(.+)$/;
  const quote = /^\s*> ?/;
  const fence = /^\s*\x60{3}/;
  const rule = /^\s*(?:-{3,}|\*{3,})\s*$/;
  const row = /^\s*\|?(?:[^|]*\|)+[^|]*$/;
  const separator = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
  const tableAt = index => row.test(lines[index] ?? '') && separator.test(lines[index + 1] ?? '');
  const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const startsBlock = index => {
    const line = lines[index];
    return !line.trim() || heading.test(line) || bullet.test(line) || quote.test(line) ||
      fence.test(line) || rule.test(line) || tableAt(index);
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index++];
    const title = line.match(heading);
    const item = line.match(bullet);
    if (!line.trim()) continue;
    if (fence.test(line)) {
      const code = [];
      while (index < lines.length && !fence.test(lines[index])) code.push(lines[index++]);
      if (index < lines.length) index++;
      const view = make('code', make('pre', container));
      if (/^\s*\x60{3}diff\s*$/iu.test(line)) {
        for (const [offset, text] of code.entries()) {
          if (offset) view.append('\n');
          if (/^(?:[+-])(?![+-])/u.test(text)) {
            const span = make('span', view, text);
            span.className = 'diff-line ' + (text[0] === '+' ? 'diff-add' : 'diff-remove');
          } else view.append(text);
        }
      } else view.textContent = code.join('\n');
    } else if (title) {
      inline(make('h' + (title[1].length + 1), container), title[2]);
    } else if (item) {
      const ordered = /^\d/.test(item[1]);
      const list = make(ordered ? 'ol' : 'ul', container);
      if (ordered) list.start = parseInt(item[1], 10);
      inline(make('li', list), item[2]);
      while (index < lines.length) {
        const next = lines[index].match(bullet);
        if (!next || /^\d/.test(next[1]) !== ordered) break;
        inline(make('li', list), next[2]);
        index++;
      }
    } else if (quote.test(line)) {
      const block = make('blockquote', container);
      inline(block, line.replace(quote, ''));
      while (index < lines.length && quote.test(lines[index])) {
        make('br', block);
        inline(block, lines[index++].replace(quote, ''));
      }
    } else if (rule.test(line)) {
      make('hr', container);
    } else if (tableAt(index - 1)) {
      const frame = make('div', container);
      frame.className = 'table-scroll';
      const table = make('table', frame);
      const titles = cells(line);
      const header = make('tr', make('thead', table));
      for (const key of titles) inline(make('th', header), key);
      index++;
      const body = make('tbody', table);
      while (index < lines.length && row.test(lines[index]) && lines[index].trim()) {
        const values = cells(lines[index++]);
        const entry = make('tr', body);
        for (let column = 0; column < titles.length; column++) {
          inline(make('td', entry), values[column] ?? '');
        }
      }
    } else {
      const paragraph = make('p', container);
      inline(paragraph, line);
      while (index < lines.length && !startsBlock(index)) {
        make('br', paragraph);
        inline(paragraph, lines[index++]);
      }
    }
  }
}

function appendResearchSources(container, evidence, openLink) {
  const sources = evidence?.sources || [];
  if (!sources.length) return;
  const details = document.createElement('details');
  details.className = 'research-sources';
  const summary = document.createElement('summary');
  summary.textContent = '查看原文证据（' + sources.length + '）';
  details.append(summary);
  for (const source of sources) {
    const caption = document.createElement('div');
    const citation = document.createElement('a');
    citation.href = source.url;
    citation.textContent = source.title;
    citation.addEventListener('click', event => {
      event.preventDefault();
      openLink(source.url);
    });
    const meta = document.createElement('small');
    const date = Date.parse(source.fetchedAt);
    meta.textContent = [source.locator, source.official ? '官方来源' : '', Number.isFinite(date) ?
      '读取于 ' + new Date(date).toLocaleString() : ''].filter(Boolean).join(' · ');
    const quote = document.createElement('blockquote');
    quote.textContent = source.excerpt;
    caption.append(citation, meta);
    details.append(caption, quote);
  }
  container.append(details);
}
