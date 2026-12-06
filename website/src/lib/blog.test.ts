import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { inlineFigures, parsePost, posts, renderPost } from './blog';

const root = path.resolve(import.meta.dir, '../../..');

describe('blog posts', () => {
  test('docs/blog posts parse with a title, an ISO date and a short description', () => {
    const list = posts();
    expect(list.length).toBeGreaterThan(0);
    for (const p of list) {
      expect(p.title.length).toBeGreaterThan(0);
      expect(p.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(p.description.length).toBeLessThanOrEqual(160);
      expect(p.body).not.toContain(p.dateText);
    }
    expect(list.map((p) => p.slug)).toContain('how-rekcod-runs-docker-on-a-mac');
  });

  test('a post without a date line is refused', () => {
    expect(() => parsePost('docs/blog/x.md', '# Title\n\nSoon\n\nText.')).toThrow(/date/);
    expect(parsePost('docs/blog/x.md', '# Title\n\nMarch 2, 2027\n\nSee [`x`](y).').description).toBe('See x.');
  });

  test('every figure the Markdown names exists, so GitHub shows it too', () => {
    for (const p of posts()) {
      for (const [, src] of p.body.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
        expect(existsSync(path.join(root, path.dirname(p.file), src))).toBe(true);
      }
    }
  });

  test('renders with figures inlined, captions kept and README links on the site', async () => {
    for (const p of posts()) {
      const images = [...p.body.matchAll(/!\[/g)].length;
      const { html } = await renderPost(p);
      expect(html).not.toContain('<img');
      expect(html).not.toContain('src="https://raw.githubusercontent.com');
      expect(html).not.toContain('<style');
      expect((html.match(/<figure class="post-fig">/g) ?? []).length).toBe(images);
      expect((html.match(/<svg [^>]*role="img"/g) ?? []).length).toBe(images);
      expect(html).not.toContain('\u2014');
      if (p.body.includes('../../README.md#')) expect(html).toContain('href="/docs/#');
    }
  });

  test('an image that isn\'t a repository SVG fails the build', () => {
    expect(() => inlineFigures('<p><img src="https://example.com/a.png" alt="a"></p>')).toThrow();
  });
});
