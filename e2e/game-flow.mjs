// Browser end-to-end run: 3 players (one on a touch phone) play a round.
// Usage: npm run dev, then BASE_URL=http://localhost:8787 npm run test:e2e
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
const BASE = process.env.BASE_URL ?? 'http://localhost:8787';
const exe = process.env.CHROMIUM_PATH; // optional: defaults to Playwright's bundled Chromium
const browser = await chromium.launch({ executablePath: exe || undefined, headless: true });
try {
const OUT = new URL('./out', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const errors = [];
const assert = (ok, msg) => { if (!ok) { console.error('ASSERT FAILED:', msg); process.exitCode = 1; } };
async function player(name, mobile = false) {
  const ctx = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${name} pageerror: ${e.message}`));
  page.name = name;
  return page;
}
// An invite we can't use (here: a room that's gone) shows Join and Watch for that room, not Create.
const x = await player('Late');
await x.goto(`${BASE}/room/ZZZZZ9`);
await x.waitForSelector('#home-error:not(.hidden)');
assert(await x.isVisible('#invite-banner') && await x.isVisible('#watch-room-btn'), 'invite fallback offers Join and Watch');
assert(await x.isHidden('#create-room-btn'), 'invite fallback hides Create');
await x.context().close();
// The 404 for the gone room is expected; anything else from that page is not.
const unexpected = errors.splice(0).filter((e) => !/status of 404/.test(e));
assert(!unexpected.length, `invite fallback errors: ${unexpected.join('; ')}`);

const a = await player('Alice');
await a.goto(BASE);
await a.fill('#username-input', 'Alice');
await a.click('#create-room-btn');
await a.waitForURL(/\/room\/[A-Z0-9]{6}$/);
const roomUrl = a.url();
console.log('room', roomUrl);
await a.waitForSelector('#players-list li');

// Invite links go straight into the room, no home screen, under a saved or random name.
const b = await player('Bob');
await b.goto(roomUrl);
await b.waitForSelector('#game-screen:not(.hidden)');
assert(await b.isHidden('#home-screen'), 'invite link skips the home screen');
// The name is changed from the lobby.
await b.click('[data-rename]');
await b.fill('#rename-input', 'Bob');
await b.press('#rename-input', 'Enter'); // Enter saves (Cancel is not the default button)
await a.waitForFunction(() => window.wutizzit.state?.players.some((p) => p.username === 'Bob'));
await b.waitForFunction(() => localStorage.getItem('wutizzit:name') === 'Bob');
// Cancel keeps the name.
await b.click('[data-rename]');
await b.fill('#rename-input', 'Nope');
await b.click('#rename-cancel-btn');
assert(!(await b.evaluate(() => document.querySelector('#name-modal').open)), 'Cancel closes the rename dialog');
await b.waitForTimeout(300);
assert(!(await a.evaluate(() => window.wutizzit.state.players.some((p) => p.username === 'Nope'))), 'Cancel does not rename');
const c = await player('Cara', true);
await c.addInitScript(() => localStorage.setItem('wutizzit:name', 'Cara'));
await c.goto(roomUrl);
await c.waitForSelector('#game-screen:not(.hidden)');
// A saved name that's taken in the room gets a number instead of a question.
const d = await player('Bob again');
await d.addInitScript(() => localStorage.setItem('wutizzit:name', 'Bob'));
await d.goto(roomUrl);
await a.waitForFunction(() => window.wutizzit.state?.players.some((p) => p.username === 'Bob 2'));
assert((await d.evaluate(() => localStorage.getItem('wutizzit:name'))) === 'Bob', 'numbered name is not saved');
await d.click('#leave-room-btn');
await a.waitForFunction(() => document.querySelectorAll('#players-list li').length === 3);
await a.screenshot({ path: `${OUT}/lobby.jpg`, type: 'jpeg', quality: 60 });

// Start: 3 rounds, 30s
await a.waitForFunction(() => !document.querySelector('#start-game-btn').disabled);
await a.selectOption('#duration-setting', '30');
await a.click('#start-game-btn');
const pages = [a, b, c];
// Find drawer: the one with overlay buttons
let drawer;
for (let i = 0; i < 40 && !drawer; i++) {
  for (const p of pages) if (await p.$('#canvas-overlay button.choice-btn')) drawer = p;
  if (!drawer) await a.waitForTimeout(100);
}
console.log('drawer', drawer.name);
const guessers = pages.filter((p) => p !== drawer);
await guessers[0].screenshot({ path: `${OUT}/choosing-guesser.jpg`, type: 'jpeg', quality: 60 });
await drawer.screenshot({ path: `${OUT}/choosing-drawer.jpg`, type: 'jpeg', quality: 60 });
await drawer.click('#canvas-overlay button.choice-btn >> nth=0');
await drawer.waitForSelector('#word-display:not(.hidden)');
const word = await drawer.textContent('#current-word');
console.log('word', word);
await drawer.waitForSelector('#drawing-tools:not(.hidden)');
// Draw a circle-ish stroke
const box = await drawer.locator('#game-canvas').boundingBox();
await drawer.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
await drawer.mouse.down();
for (let t = 0; t <= 40; t++) {
  const ang = (t / 40) * Math.PI * 2;
  await drawer.mouse.move(box.x + box.width * (0.5 + 0.2 * Math.cos(ang)), box.y + box.height * (0.5 + 0.3 * Math.sin(ang)), { steps: 2 });
}
await drawer.mouse.up();
// fill inside
await drawer.click('#color-picker-grid button >> nth=3');
await drawer.click('#fill-tool');
await drawer.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
await drawer.waitForTimeout(400);
const hint = await guessers[0].evaluate(() => document.querySelectorAll('#hint-text .hint-slot').length);
assert(hint === word.replace(/[^\p{L}\p{N}]/gu, '').length, `hint slots (${hint}) match letters in "${word}"`);
await guessers[0].screenshot({ path: `${OUT}/drawing-guesser.jpg`, type: 'jpeg', quality: 60 });

// Compare pixels drawer vs guesser
const px = (p) => p.evaluate(() => { const cv = document.getElementById('game-canvas'); const d = cv.getContext('2d').getImageData(cv.width/2, cv.height/2, 1, 1).data; return [...d]; });
const drawerPx = await px(drawer);
assert(drawerPx[3] === 255 && drawerPx.join() !== '255,255,255,255', 'fill painted the centre on the drawer');
assert(drawerPx.join() === (await px(guessers[0])).join(), 'guesser canvas matches drawer');

// wrong guess then close guess then correct
await guessers[0].fill('#chat-input', 'definitely not it');
await guessers[0].press('#chat-input', 'Enter');
await guessers[0].fill('#chat-input', word.toUpperCase());
await guessers[0].press('#chat-input', 'Enter');
await guessers[1].waitForFunction(() => [...document.querySelectorAll('.msg-correct')].length > 0);
const g1chat = await guessers[1].textContent('#chat-messages');
assert(!g1chat.toLowerCase().includes(word.toLowerCase()), 'word leaked to a player who had not guessed');

// Refresh guesser 1 mid-round; should come back with same score
await guessers[0].waitForFunction(() => window.wutizzit.state.round?.guessed);
const scoreBefore = await guessers[0].evaluate(() => window.wutizzit.state.players.find(p => p.id === window.wutizzit.state.you.id).score);
await guessers[0].reload();
await guessers[0].waitForFunction(() => window.wutizzit?.state?.phase === 'drawing');
const after = await guessers[0].evaluate(() => ({ score: window.wutizzit.state.players.find(p => p.id === window.wutizzit.state.you.id).score, n: window.wutizzit.state.players.length, ops: window.wutizzit.board.ops.length, word: window.wutizzit.state.round.word }));
assert(after.score === scoreBefore && after.score > 0, `score kept across refresh (${scoreBefore} -> ${after.score})`);
assert(after.ops > 0, 'canvas replayed after refresh');
assert(after.word === word, 'guesser who got it still sees the word');
assert(drawerPx.join() === (await px(guessers[0])).join(), 'canvas matches drawer after refresh');

await guessers[1].fill('#chat-input', word);
await guessers[1].press('#chat-input', 'Enter');
await a.waitForFunction(() => window.wutizzit.state.phase === 'intermission');
await a.screenshot({ path: `${OUT}/intermission.jpg`, type: 'jpeg', quality: 60 });
await c.screenshot({ path: `${OUT}/intermission-mobile.jpg`, type: 'jpeg', quality: 60, fullPage: true });
await a.waitForFunction(() => window.wutizzit.state.phase === 'choosing' && window.wutizzit.state.roundNumber === 2, null, { timeout: 10000 });
console.log('round 2 started');
assert(errors.length === 0, `console errors: ${errors.join(' | ')}`);
console.log(process.exitCode ? 'FAILED' : 'game-flow OK');
} finally {
	await browser.close();
}
