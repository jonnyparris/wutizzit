// Browser check for the playtest feedback: bigger canvas, word count, typed guess in the letter
// slots, theme for custom words, look-up links, taunts and confetti.
// Usage: npm run dev, then BASE_URL=http://localhost:8787 node e2e/feedback.mjs
// WRITE_WORDS=1 also asks the AI for a themed list (needs a real AI binding).
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
const BASE = process.env.BASE_URL ?? 'http://localhost:8787';
const exe = process.env.CHROMIUM_PATH;
const browser = await chromium.launch({ executablePath: exe || undefined, headless: true });
const OUT = new URL('./out', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });
const errors = [];
const assert = (ok, msg) => {
	if (!ok) {
		console.error('ASSERT FAILED:', msg);
		process.exitCode = 1;
	} else console.log('ok:', msg);
};
async function player(name, viewport = { width: 1440, height: 900 }) {
	const ctx = await browser.newContext({ viewport });
	const page = await ctx.newPage();
	page.on('pageerror', (e) => errors.push(`${name} pageerror: ${e.message}`));
	page.on('console', (m) => m.type() === 'error' && errors.push(`${name}: ${m.text()}`));
	page.name = name;
	return page;
}
try {
	const a = await player('Alice');
	await a.goto(BASE);
	await a.fill('#username-input', 'Alice');
	await a.click('#create-room-btn');
	await a.waitForURL(/\/room\/[A-Z0-9]{6}$/);
	const b = await player('Bob');
	// Invite links go straight into the room with the saved name.
	await b.addInitScript(() => localStorage.setItem('wutizzit:name', 'Bob'));
	await b.goto(a.url());
	await b.waitForSelector('#game-screen:not(.hidden)');
	await a.waitForFunction(() => document.querySelectorAll('#players-list li').length === 2);

	// Theme + custom words.
	await a.click('#word-list-btn');
	await a.fill('#word-theme', 'Things in space');
	if (process.env.WRITE_WORDS) {
		await a.click('#generate-words-btn');
		await a.waitForFunction(() => document.querySelector('#custom-words').value.split('\n').length >= 5, null, { timeout: 45_000 });
		assert(true, `AI wrote words: ${(await a.inputValue('#custom-words')).split('\n').slice(0, 6).join(', ')}…`);
	}
	await a.fill('#custom-words', 'space cat, moon base, rocket ship, star dust, comet tail');
	await a.click('#save-words-btn');
	await b.waitForSelector('#canvas-overlay .theme-line');
	assert((await b.textContent('#canvas-overlay .theme-line')).includes('Things in space'), 'Bob sees the theme in the lobby');

	await a.selectOption('#duration-setting', '30');
	await a.click('#start-game-btn');
	let drawer;
	for (let i = 0; i < 50 && !drawer; i++) {
		for (const p of [a, b]) if (await p.$('#canvas-overlay .choice-btn')) drawer = p;
		if (!drawer) await a.waitForTimeout(100);
	}
	const guesser = drawer === a ? b : a;
	const links = await drawer.$$eval('#canvas-overlay .choice a', (as) => as.map((x) => x.href));
	assert(links.length >= 4 && links.some((h) => h.startsWith('https://en.wikipedia.org/')) && links.some((h) => h.startsWith('https://duckduckgo.com/')), 'drawer gets look-up links per choice');
	await drawer.screenshot({ path: `${OUT}/fb-choosing-drawer.jpg`, type: 'jpeg', quality: 70 });
	await drawer.click('#canvas-overlay .choice-btn >> nth=0');
	await drawer.waitForSelector('#word-display:not(.hidden)');
	const word = (await drawer.textContent('#current-word')).trim();
	assert((await drawer.$$('#word-lookup a')).length === 2, 'drawer gets look-up links for the chosen word');
	assert(await guesser.isVisible('#theme-chip'), 'theme chip shows in game');

	// Bigger canvas on a 1440x900 screen (was 800px wide).
	const width = await guesser.$eval('#game-canvas', (c) => c.getBoundingClientRect().width);
	const bottom = await guesser.$eval('#game-canvas', (c) => c.getBoundingClientRect().bottom);
	assert(width > 860, `canvas is wider: ${Math.round(width)}px`);
	assert(bottom <= 900, `canvas fits the screen: bottom at ${Math.round(bottom)}px`);

	// Word count + typed preview.
	await guesser.waitForSelector('#word-hint:not(.hidden)');
	const label = await guesser.textContent('#letter-count');
	assert(/2 words \(\d+, \d+\)/.test(label), `word count hint: "${label.replace(/\..*/, '')}"`);
	await guesser.click('#chat-input');
	await guesser.keyboard.type(word.replace(/\s/g, '').slice(0, 3));
	assert((await guesser.$$('.hint-slot.typed, .hint-slot.match')).length === 3, 'typed letters fill 3 slots');
	await guesser.screenshot({ path: `${OUT}/fb-typing.jpg`, type: 'jpeg', quality: 70 });
	await guesser.keyboard.type('zzzzzzzzzzzzzzzzzz');
	assert(await guesser.isVisible('.hint-overflow'), 'too-long guess shows the overflow badge');
	await guesser.fill('#chat-input', '');
	assert((await guesser.$$('.hint-slot.typed')).length === 0, 'clearing the input clears the slots');

	// Taunt at 20 seconds left.
	await guesser.waitForSelector('#taunt.show', { timeout: 15_000 });
	assert((await guesser.textContent('#taunt')).length > 5, `taunt: "${await guesser.textContent('#taunt')}"`);
	await guesser.screenshot({ path: `${OUT}/fb-taunt.jpg`, type: 'jpeg', quality: 70 });

	// Confetti on a correct guess.
	await guesser.fill('#chat-input', word);
	await guesser.press('#chat-input', 'Enter');
	await guesser.waitForSelector('.confetti', { timeout: 3000 });
	assert(true, 'confetti on a correct guess');
	await guesser.waitForSelector('#canvas-overlay .reveal-word', { timeout: 10_000 });
	assert((await guesser.$$('#canvas-overlay .lookup a')).length === 2, 'reveal shows look-up links');
	await guesser.screenshot({ path: `${OUT}/fb-reveal.jpg`, type: 'jpeg', quality: 70 });

	// Phone layout still fits.
	const phone = await player('Phone', { width: 390, height: 844 });
	await phone.goto(a.url());
	await phone.waitForSelector('#game-screen:not(.hidden)');
	const overflow = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
	assert(!overflow, 'no horizontal scroll on a phone');
	await phone.screenshot({ path: `${OUT}/fb-phone.jpg`, type: 'jpeg', quality: 70 });
} finally {
	if (errors.length) {
		console.error(errors.join('\n'));
		process.exitCode = 1;
	}
	await browser.close();
}
