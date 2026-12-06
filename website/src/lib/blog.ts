import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { compileMarkdown, type Heading } from './content';

// Blog posts are Markdown files in docs/blog/, so they read on GitHub as they are. The site
// renders the same files at /blog/SLUG/ and inlines their SVG figures, which then take the
// site's theme instead of the colors in each file's own <style>.

const root = path.resolve(process.cwd(), '..');
export const blogDir = 'docs/blog';
const raw = 'https://raw.githubusercontent.com/TimMikeladze/rekcod/main/';
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export interface Post {
  slug: string;
  file: string;
  title: string;
  /** YYYY-MM-DD */
  date: string;
  /** As written under the title: "December 6, 2026" */
  dateText: string;
  description: string;
  /** The post without its title and date lines. */
  body: string;
}

/** A post file: `# Title`, a date line, then the opening paragraph, which is the description. */
export function parsePost(file: string, markdown: string): Post {
  const [title, dateText, ...rest] = markdown.split(/\n\s*\n/);
  if (!/^# /.test(title)) throw new Error(`${file}: the first line must be "# Title"`);
  const m = dateText.trim().match(/^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/);
  if (!m || !months.includes(m[1])) throw new Error(`${file}: the line after the title must be a date like "December 6, 2026"`);
  const date = `${m[3]}-${String(months.indexOf(m[1]) + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  const description = rest[0].replace(/\s+/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/`/g, '').trim();
  if (description.length > 160) throw new Error(`${file}: the opening paragraph is the meta description and must be 160 characters or fewer`);
  return { slug: path.basename(file, '.md'), file, title: title.slice(2).trim(), date, dateText: dateText.trim(), description, body: rest.join('\n\n') };
}

/** Every post in docs/blog/, newest first. docs/blog/README.md is GitHub's index, not a post. */
export function posts(): Post[] {
  return readdirSync(path.join(root, blogDir))
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .map((f) => parsePost(`${blogDir}/${f}`, readFileSync(path.join(root, blogDir, f), 'utf8')))
    .sort((a, b) => b.date.localeCompare(a.date));
}

function svg(file: string): string {
  const source = readFileSync(path.join(root, file), 'utf8');
  if (!source.trimStart().startsWith('<svg')) throw new Error(`${file} isn't an SVG`);
  return source
    .replace(/<style>[\s\S]*?<\/style>\s*/, '')
    .replace(/^<svg ([^>]*)>/, (_, attrs: string) => `<svg ${attrs.replace(/ (?:xmlns|width|height)="[^"]*"/g, '')}>`)
    .trim();
}

/**
 * An image paragraph, optionally followed by an italic caption paragraph, becomes a figure
 * with the SVG inlined. Any other image fails the build: the pages load nothing remote.
 */
export function inlineFigures(html: string): string {
  const out = html.replace(
    /<p><img src="([^"]+)" alt="([^"]*)"[^>]*><\/p>(?:\s*<p><em>([\s\S]*?)<\/em><\/p>)?/g,
    (_, src: string, _alt: string, caption?: string) => {
      if (!src.startsWith(raw) || !src.endsWith('.svg')) throw new Error(`blog image ${src} isn't an SVG in this repository`);
      const figcaption = caption ? `<figcaption>${caption}</figcaption>` : '';
      return `<figure class="post-fig"><div class="post-fig-scroll">${svg(src.slice(raw.length))}</div>${figcaption}</figure>`;
    },
  );
  if (/<img /.test(out)) throw new Error('a blog image is inside other text; put each figure in its own paragraph');
  return out;
}

export async function renderPost(post: Post): Promise<{ html: string; headings: Heading[] }> {
  const { html, headings } = await compileMarkdown(post.body, post.file, new Set(['README.md']));
  return { html: inlineFigures(html), headings };
}
