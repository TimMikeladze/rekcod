// Run with node from the full checkout. The dashboard and CLI ship independently of Astro.
import { writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { whale, star } from '../src/lib/whale.ts';

const save = (path, data) => writeFileSync(new URL(path, import.meta.url), data);
const icon = (radius) => `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="${radius}" fill="#0d1432"/>
  <g transform="translate(4 14) scale(.875)">
    <path fill="#a5b4ff" fill-rule="evenodd" d="${whale}"/>
    <path fill="#ffdf8a" d="${star}"/>
  </g>
</svg>
`;
save('../public/logo.svg', icon(14));
save('../../dashboard/src/app/icon.svg', icon(14));
save('../../dashboard/src/app/apple-icon.png', await sharp(Buffer.from(icon(0)), { density: 288 }).resize(180).png().toBuffer());
save('../../crates/rekcod/assets/menubar-whale.svg', `<svg xmlns="http://www.w3.org/2000/svg" width="22" height="18" viewBox="0 0 22 18">
  <g transform="translate(1 2.5) scale(.3125)">
    <path fill="#000" fill-rule="evenodd" d="${whale} ${star}"/>
  </g>
</svg>
`);
