#!/usr/bin/env node
/**
 * build-social-card.js -- render images/bitwrench-social-card.png, the
 * 1200 x 630 image that og:image on every page points at, so a shared link
 * shows a card on Slack, LinkedIn, Mastodon, Discord and Twitter.
 *
 * The card is a bitwrench page: a TACO rendered with bw.html, styled with
 * bw.css from the default palette, screenshotted by the Playwright chromium
 * the e2e suite already uses. Run it when the tagline or the logo changes:
 *
 *   npm run build:social-card
 *
 * Not part of `npm run build`: the PNG is committed, and a build must not
 * depend on a browser being installed.
 */
import bw from '../src/bitwrench.js';
import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { chromium } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'images/bitwrench-social-card.png');
const logo = readFileSync(resolve(root, 'images/bitwrench-thick-logo.svg'), 'utf8');

const styles = bw.makeStyles();
const p = styles.palette;
const css = bw.css({
  'html, body': { margin: 0, padding: 0, width: '1200px', height: '630px', overflow: 'hidden' },
  '.card': {
    width: '1200px', height: '630px', 'box-sizing': 'border-box', padding: '72px 88px',
    display: 'flex', 'flex-direction': 'column', 'justify-content': 'space-between',
    background: 'linear-gradient(135deg, ' + p.surface + ' 0%, ' + p.surfaceAlt + ' 100%)',
    'border-top': '14px solid ' + p.primary.base,
    color: p.dark.base, 'font-family': 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif'
  },
  '.card_logo svg': { height: '96px', width: 'auto' },
  '.card_tagline': { margin: '0', 'font-size': '64px', 'font-weight': '700', 'letter-spacing': '-1px', 'line-height': '1.1', 'max-width': '980px' },
  '.card_intro': { margin: '20px 0 0', 'font-size': '30px', color: p.textMuted, 'line-height': '1.35', 'max-width': '980px' },
  '.card_foot': { display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', 'font-size': '26px', color: p.textMuted },
  '.card_foot code': { 'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace', 'font-size': '26px', color: p.primary.text, background: p.primary.light, padding: '6px 14px', 'border-radius': '6px' }
});

const html = '<!DOCTYPE html><html><head><meta charset="UTF-8"><style>' + css + '</style></head><body>' +
  bw.html({ t: 'div', a: { class: 'card' }, c: [
    { t: 'div', a: { class: 'card_logo' }, c: bw.raw(logo) },
    { t: 'div', c: [
      { t: 'h1', a: { class: 'card_tagline' }, c: 'Build web UIs from plain JavaScript objects' },
      { t: 'p', a: { class: 'card_intro' }, c: 'Components, theming, state and server push in one script tag. Zero dependencies, no build step.' }
    ]},
    { t: 'div', a: { class: 'card_foot' }, c: [
      { t: 'span', c: 'deftio.github.io/bitwrench' },
      { t: 'code', c: 'npm install bitwrench' }
    ]}
  ]}) + '</body></html>';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.setContent(html, { waitUntil: 'load' });
await page.screenshot({ path: out, type: 'png' });
await browser.close();
writeFileSync(resolve(root, 'tmp/social-card.html'), html);
console.log('Generated images/bitwrench-social-card.png (1200x630)');
