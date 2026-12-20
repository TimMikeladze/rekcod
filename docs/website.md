# Website

The site at rekcod.vercel.app is an Astro static build in `website/`. The landing page
uses examples from README.md. The reference page renders the whole README.

## Pages and files

| Path | What it is |
| --- | --- |
| `/` | Install rekcod on an Apple Silicon Mac, explore the VM, compare Docker Desktop with rekcod and check benchmark results |
| `/docs/` | README.md in full, with a sticky contents column and the Mermaid diagrams |
| `/blog/` | Every post in `docs/blog/`, newest first |
| `/blog/SLUG/` | `docs/blog/SLUG.md`, with its SVG figures inlined |
| `/llms.txt`, `/AGENTS.md`, `/index.md` | The landing page's model as Markdown, for agents |
| `/sitemap.xml`, `/robots.txt` | Generated from the same model |
| `/og.png` | 1200x630 card, rendered from `website/scripts/og-card.html` and committed |
| `/theme.js`, `/site.js` | Theme boot (blocking, in `<head>`) and the toggle, copy buttons and old-anchor redirect |

The old `/docs/NAME/` pages redirect to `/docs/#section` (astro.config.mjs). Links to a
`/#section` the landing page doesn't have are sent to `/docs/#section` by `site.js`.

## Rule

Copy (headings, the 1 to 3 sentences per section) lives in `website/src/lib/landing.ts`.
Examples don't: every command, file, table and figure on the page is a reference into a
README fenced block or table, resolved at build time by `website/src/lib/readme.ts`:

- `terminal("rekcod snap save seeded")`: the `console` block with that `$` line
- `snippet("dev.rekcod.local:")`: the block containing that line
- `table("Key")`: the table whose first header cell is that text
- figures: a regex over a captured block, never retyped
- `diagram("Local Docker architecture")`: node and edge labels of the README's Mermaid
  flowchart, used in the architecture drawing and its tooltips.
- `sequence("Shared files and change notifications")`: participants and messages of the
  README's sequence diagram. The page shows the messages from the FSEvents one onward.
- `list("limitations")`: the list under a README section, shown as it is with its `#anchor`
  links pointed at `/docs/`.

## Blog

Posts are Markdown files in `docs/blog/`, so GitHub renders them as they are, and
`docs/blog/README.md` lists them there. `website/src/lib/blog.ts` reads every other `.md`
in that directory and the site builds `/blog/SLUG/` from it. A post file starts with:

```md
# Title

December 6, 2026

The opening paragraph, which is also the meta description (160 characters at most).
```

The loader fails the build when the date line or the description doesn't fit that shape.

Figures are standalone SVG files beside the post (`docs/blog/SLUG/NAME.svg`), referenced
as images, each in its own paragraph, optionally followed by an italic paragraph that
becomes the caption. Each file carries a `<style>` with light and dark colors for GitHub.
The site inlines the file without that `<style>`, and `global.css` (layer `blog`) gives
the same class names the site's tokens, so figures follow the theme toggle. Any other image
in a post fails the build: the pages load nothing remote.

Posts can compare performance across engines. Every number in a
post names where it was measured; numbers from the design docs that were folded into the
README link to those docs at the commit before they were removed. Links from the README to
`docs/blog/*.md` go to `/blog/` on the site.

`.vercelignore` uploads `docs/blog/`; without it the Vercel build has no posts.

## Landing page sections

The page starts with links to Quick start and the full README. Install rekcod opens
the Terminal tab even if the visitor previously chose Agent docs. Copy uses the full
README block without the shell prompts or line wraps.

| Section | `landing.ts` key | Content |
| --- | --- | --- |
| Quick start | `start` | Install, start the VM and run hello-world, or copy the agent documentation command |
| What changes on your Mac? | `comparison` | Compare startup, contexts, Compose, VM settings, bind mounts, networking and storage. Docker Desktop links point to Docker’s documentation |
| How it works | `how`, `why` | Select a diagram label or open the notes on the Docker API, files, ports, CPU or memory |
| File events and design | `files`, `decisions` | Expand the event sequence or read why rekcod uses separate disks |
| Local development | `commands`, `capabilities` | Expand a task for its example, or follow its fragment link to open it directly |
| Switching engines | `switching` | Import images and volumes from Docker Desktop or OrbStack |
| Benchmarks | `figures`, `measured` | Four figures with the test machine and versions. Expand the output for the captured run and method |

The full list of limitations stays in `/docs/#limitations` and `/llms.txt`. The footer
links to the docs. The old `/#limitations` link redirects there on load or a fragment change.

A reference that matches no block, or more than one, throws and fails the build. Captured
output in the README comes from recorded runs. The benchmark section links to the commands and
records the Mac, software versions and VM size used to measure them.

## Regenerate the icons

The original upside-down whale and star paths live in `website/src/lib/whale.ts`.
From the repository root, run `node website/scripts/icons.mjs` after installing website
dependencies. It writes both favicons, the dashboard Apple touch icon and the macOS
menu bar template. The site and dashboard headers use the same artwork.

Render `website/scripts/og-card.html` at 1200 by 630 and save the screenshot as
`website/public/og.png` when the header or whale illustration changes.

## Pieces

- `readme.ts`: parses README.md into fenced blocks, tables and sections; the resolvers above.
- `landing.ts`: the page model. Section order, copy, references, links, version (the newest
  dated CHANGELOG.md release, which is what `install.sh` installs).
- `pages/index.astro`, `pages/docs/index.astro`, the endpoints: markup only.
- The shared layout uses `styles/global.css`. The landing page adds `styles/home.css` and
  locally served Space Grotesk. Its license ships at `/space-grotesk-license.txt`. The night sky uses `public/whale.webp` and `public/stars.svg`
  in both themes. The content below it follows the theme toggle. Theme preference is
  `localStorage["rekcod-theme"]` (system, dark, light). Scripts are files, not inline,
  because vercel.json's CSP is `script-src 'self'`.
- Tests: `bun test` checks references, figures, sections and the generated Markdown;
  `bun run check:site` checks the built `dist/` (self-contained pages, head metadata, files
  the sitemap names, og.png size, contrast in both themes, header and footer links).

`@emnapi/runtime` is pinned to the version of `@emnapi/core` used by Astro's type
checker. With the 2.0 beta runtime from Rolldown and the 1.11.3 core, `astro check`
exits with `this.bridge.deleteEnv is not a function`.
