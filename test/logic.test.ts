import { describe, expect, it } from 'vitest';
import {
	botHandicap,
	estimateTokens,
	throttleDelayMs,
	containsWord,
	cleanCustomWords,
	cleanDrawOp,
	cleanSettings,
	cleanTheme,
	cleanUsername,
	guesserPoints,
	isCloseGuess,
	isWordMatch,
	maskWord,
	maxHints,
} from '../src/game/logic';

describe('guess matching', () => {
	it('ignores case, spacing, punctuation and accents', () => {
		expect(isWordMatch('Pac-Man', 'pac man')).toBe(true);
		expect(isWordMatch('  PACMAN ', 'pac man')).toBe(true);
		expect(isWordMatch('café', 'cafe')).toBe(true);
		expect(isWordMatch('', 'cat')).toBe(false);
		expect(isWordMatch('cats', 'cat')).toBe(false);
	});

	it('detects the word inside a sentence, as whole words only', () => {
		expect(containsWord('is it a cat?', 'cat')).toBe(true);
		expect(containsWord('PAC-MAN!!', 'pac man')).toBe(true);
		expect(containsWord('maybe pac man', 'pac man')).toBe(true);
		expect(containsWord('scarf', 'car')).toBe(false);
		expect(containsWord('start', 'star')).toBe(false);
		expect(containsWord('street', 'tree')).toBe(false);
		expect(containsWord('cathedral', 'cat')).toBe(false);
	});

	it('flags near misses only', () => {
		expect(isCloseGuess('elefant', 'elephant')).toBe(true);
		expect(isCloseGuess('girafe', 'giraffe')).toBe(true);
		expect(isCloseGuess('dog', 'cat')).toBe(false);
		expect(isCloseGuess('giraffe', 'giraffe')).toBe(false);
		expect(isCloseGuess('xyz', 'elephant')).toBe(false);
	});
});

describe('hints', () => {
	it('masks letters but keeps spaces and punctuation', () => {
		expect(maskWord('pac man')).toBe('___ ___');
		expect(maskWord("o'neil")).toBe("_'____");
		expect(maskWord('pac man', [0, 4])).toBe('p__ m__');
		expect(maskWord('ñandú')).toBe('_____');
	});

	it('never reveals much of short words', () => {
		expect(maxHints('cat')).toBe(0);
		expect(maxHints('frog')).toBe(1);
		expect(maxHints('elephant')).toBe(2);
	});
});

describe('scoring', () => {
	it('rewards speed and earlier guesses', () => {
		const fast = guesserPoints(60_000, 60_000, 0);
		const slow = guesserPoints(5_000, 60_000, 0);
		const second = guesserPoints(60_000, 60_000, 1);
		expect(fast).toBeGreaterThan(slow);
		expect(fast).toBeGreaterThan(second);
		expect(guesserPoints(0, 60_000, 9)).toBeGreaterThanOrEqual(25);
	});
});

describe('input cleaning', () => {
	it('cleans usernames', () => {
		expect(cleanUsername('  Bob \u0000 ')).toBe('Bob');
		expect(cleanUsername('x'.repeat(50))).toHaveLength(20);
		expect(cleanUsername('   ')).toBeNull();
		expect(cleanUsername(42)).toBeNull();
	});

	it('falls back to defaults for bad settings', () => {
		expect(cleanSettings({ maxRounds: 4, roundDuration: 90, wordChoiceCount: 5, mode: 'teams', teamSplit: 'humans-vs-ai' })).toEqual({
			maxRounds: 4,
			roundDuration: 90,
			wordChoiceCount: 5,
			mode: 'teams',
			teamSplit: 'humans-vs-ai',
			botSkill: 'strong',
		});
		expect(cleanSettings({ maxRounds: 999, roundDuration: 7, wordChoiceCount: 'x', mode: 'battle', botSkill: 'godlike' })).toEqual({
			maxRounds: 10,
			roundDuration: 60,
			wordChoiceCount: 3,
			mode: 'ffa',
			teamSplit: 'mixed',
			botSkill: 'strong',
		});
		expect(cleanSettings({ botSkill: 'weak' }).botSkill).toBe('weak');
		expect(cleanSettings({ botSkill: 'medium' }).botSkill).toBe('medium');
	});

	it('handicaps bots by skill', () => {
		expect(botHandicap('strong')).toEqual({ headStartMs: 0, tokensPerSecond: null, seesHint: true });
		expect(botHandicap('medium')).toEqual({ headStartMs: 10_000, tokensPerSecond: 5, seesHint: true });
		expect(botHandicap('weak')).toEqual({ headStartMs: 10_000, tokensPerSecond: 5, seesHint: false });
	});

	it('throttles bot replies to a token rate', () => {
		// 20 tokens at 5/s = 4 s after the bot started looking.
		expect(throttleDelayMs(1_000, 20, 5, 2_000)).toBe(3_000);
		expect(throttleDelayMs(1_000, 20, 5, 6_000)).toBe(0);
		expect(throttleDelayMs(1_000, 20, null, 1_000)).toBe(0);
		expect(estimateTokens('')).toBe(1);
		expect(estimateTokens('{"guesses":["cat"]}')).toBe(5);
	});

	it('dedupes custom words and enforces a minimum', () => {
		expect(cleanCustomWords(['a', 'A', 'b', 'c', 'd'])).toBeNull();
		expect(cleanCustomWords(['a', 'b', 'c', 'd', 'e', 'E'])).toEqual(['a', 'b', 'c', 'd', 'e']);
	});

	it('validates and clamps draw ops', () => {
		expect(cleanDrawOp({ k: 'line', s: 1, c: '#FF0000', w: 3, p: [10, 10, 900, -5] })).toEqual({
			k: 'line',
			s: 1,
			c: '#ff0000',
			w: 3,
			p: [10, 10, 800, 0],
		});
		expect(cleanDrawOp({ k: 'line', s: 1, c: 'red', w: 3, p: [1, 1] })).toBeNull();
		expect(cleanDrawOp({ k: 'line', s: 1, c: '#000000', w: 3, p: [1] })).toBeNull();
		expect(cleanDrawOp({ k: 'fill', s: 2, c: '#000000', x: 5, y: 5 })).toEqual({ k: 'fill', s: 2, c: '#000000', x: 5, y: 5 });
		expect(cleanDrawOp({ k: 'fill', s: 2, c: '#000000', x: 5000, y: 5 })).toBeNull();
		expect(cleanDrawOp({ k: 'nope' })).toBeNull();
	});
});

describe('themes', () => {
	it('collapses whitespace, drops control characters and keeps emoji whole at the limit', () => {
		expect(cleanTheme('  things in\na\u0007 kitchen ')).toBe('things in a kitchen');
		expect(cleanTheme('   ')).toBeNull();
		expect(cleanTheme(42)).toBeNull();
		const cut = cleanTheme(`${'a'.repeat(79)}😀😀`)!;
		expect([...cut]).toHaveLength(80);
		expect(cut.endsWith('😀')).toBe(true);
		expect(cleanTheme('a'.repeat(100_000))).toBe('a'.repeat(80));
		expect(cleanTheme(`${' '.repeat(1000)}kitchen`)).toBe('kitchen');
	});
});
