import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createBrain, distractorsFor, extractJson, guessPrompt, responseText, responseTokens, wordsPrompt } from '../src/bots/brain';
import { fitsMask, maskWord } from '../src/game/logic';
import { encodePng, rasterize, visibleOps } from '../src/game/raster';
import { cleanShapes, fromCompact, seededRandom, shapesToOps, wobble } from '../src/game/shapes';

const BASE = 'https://wutizzit.test';
const worker = () => (exports as unknown as { default: Fetcher }).default;
const randomIp = () => `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const roomStub = (id: string): any => (env as any).GAME_ROOM.getByName(id);
const inRoom = (id: string, fn: (obj: any) => Promise<void> | void): Promise<void> => (runInDurableObject as any)(roomStub(id), fn);

async function post(path: string, body: unknown, ip = randomIp()) {
	const res = await worker().fetch(`${BASE}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as any };
}

class Client {
	messages: any[] = [];
	private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
	constructor(public ws: WebSocket) {
		ws.addEventListener('message', (e) => {
			const msg = JSON.parse(e.data as string);
			this.messages.push(msg);
			this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
		});
	}
	static async connect(roomId: string, token: string) {
		const res = await worker().fetch(`${BASE}/rooms/${roomId}/ws`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `wutizzit, ${token}` } });
		const ws = res.webSocket!;
		ws.accept();
		return new Client(ws);
	}
	next(pred: (m: any) => boolean, timeout = 3000): Promise<any> {
		const found = this.messages.find(pred);
		if (found) return Promise.resolve(found);
		return new Promise((resolve, reject) => {
			this.waiters.push({ pred, resolve });
			setTimeout(() => reject(new Error('timed out waiting for message')), timeout);
		});
	}
	state(pred: (s: any) => boolean = () => true, timeout?: number) {
		return this.next((m) => (m.type === 'state' || m.type === 'welcome') && pred(m.state), timeout).then((m) => m.state);
	}
	send(msg: unknown) {
		this.ws.send(JSON.stringify(msg));
	}
}

async function humanRoom(name = 'Alice') {
	const created = await post('/rooms', {});
	const roomId: string = created.body.roomId;
	const joined = await post(`/rooms/${roomId}/join`, { username: name });
	const client = await Client.connect(roomId, joined.body.token);
	await client.next((m) => m.type === 'welcome');
	return { roomId, client, playerId: joined.body.playerId as string };
}

interface FakeAnswers {
	/** What the vision model guesses (after a wrong "nope"). */
	word?: string;
	/** What Clef picks from the shortlist, and how sure it is. */
	clef?: { choice: string | null; p: number };
	/** Clef's verdict on each successive drawing attempt (rank 1 and p >= 0.75 = recognised). */
	verdicts?: { p: number; rank: number }[];
	/** Delays (ms) for the careful (thinking) plan and for revisions, to order the race. */
	carefulMs?: number;
	reviseMs?: number;
	/** Output tokens the fake vision model reports for each guess reply. */
	tokens?: number;
}

/** A fake brain with call counters, so tests never touch real models. */
function installFakeBrain(roomId: string, answer: FakeAnswers) {
	const calls = { guess: 0, plan: 0, revise: 0, judge: 0, pick: 0, easiest: 0, guessInputs: [] as any[], words: [] as string[] };
	// Each kind of attempt has its own fill colour, so tests can tell which one was shown.
	const draft = cleanShapes([['circle', 400, 250, 100, 'black', 'yellow'], ['rect', 100, 100, 50, 50, 'red', null]]);
	const careful = cleanShapes([['rect', 60, 60, 600, 300, 'black', 'green']]);
	const revised = cleanShapes([['rect', 50, 50, 700, 400, 'black', 'blue']]);
	return inRoom(roomId, (obj) => {
		obj.brain = {
			async guess(_model: unknown, input: any) {
				calls.guess++;
				calls.guessInputs.push({ hint: input.hint, letters: input.letters, theme: input.theme });
				return { guesses: answer.word ? ['nope', answer.word] : ['nope'], tokens: answer.tokens ?? 1 };
			},
			async plan(model: { thinking?: boolean }) {
				calls.plan++;
				if (model.thinking !== true) return draft;
				await sleep(answer.carefulMs ?? 300);
				return careful;
			},
			async revise() {
				calls.revise++;
				await sleep(answer.reviseMs ?? 0);
				return revised;
			},
			async judge() {
				return { top: ['sun (40%)'], ...(answer.verdicts?.[calls.judge++] ?? { p: 0.9, rank: 1 }) };
			},
			async pick() {
				calls.pick++;
				return answer.clef ?? { choice: null, p: 0.2 };
			},
			async easiest(words: string[]) {
				calls.easiest++;
				return words.length - 1;
			},
			async words(theme: string) {
				calls.words.push(theme);
				if (theme === 'slow') await sleep(200);
				return theme === 'nothing' ? null : ['fork', 'spoon', 'kettle', 'toaster', 'fridge'];
			},
		};
	}).then(() => calls);
}

/** Makes every bot due now and runs the alarm, so bot steps happen without waiting seconds. */
async function stepBots(roomId: string) {
	await inRoom(roomId, (obj) => {
		for (const b of Object.values(obj.state.bots) as any[]) if (b.nextAt !== null) b.nextAt = 0;
	});
	await runDurableObjectAlarm(roomStub(roomId));
	await sleep(50);
}

async function mcp(method: string, params: unknown, ip = randomIp()) {
	const res = await worker().fetch(`${BASE}/mcp`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'CF-Connecting-IP': ip },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	const text = await res.text();
	const line = text.split('\n').find((l) => l.startsWith('data: '));
	return JSON.parse(line ? line.slice(6) : text);
}
const tool = async (name: string, args: Record<string, unknown>) => {
	const out = await mcp('tools/call', { name, arguments: args });
	if (out.error) throw new Error(JSON.stringify(out.error));
	return out.result;
};
const toolJson = async (name: string, args: Record<string, unknown>) => JSON.parse((await tool(name, args)).content[0].text);

describe('shapes and raster', () => {
	it('expands compact shapes and drops junk', () => {
		expect(fromCompact(['circle', 1, 2, 3, 'red', null])).toMatchObject({ type: 'circle', cx: 1, cy: 2, r: 3 });
		const shapes = cleanShapes({ shapes: [['rect', 10, 10, 50, 50, 'blue', 'yellow'], ['nonsense'], { type: 'line', points: [[0, 0], [9999, 10]] }, 42] });
		expect(shapes).toHaveLength(2);
		expect(shapes[1]).toMatchObject({ type: 'line', points: [[0, 0], [800, 10]] });
	});

	it('turns shapes into chunked ops with one stroke id per shape', () => {
		const ops = shapesToOps(cleanShapes([['rect', 100, 100, 200, 100, 'black', 'red']]), 7);
		expect(ops.every((o) => 's' in o && o.s === 7)).toBe(true);
		expect(ops.filter((o) => o.k === 'line').length).toBeGreaterThan(5);
		expect(ops.at(-1)).toMatchObject({ k: 'fill', x: 200, y: 150, c: '#ef4444' });
	});

	it('rasterizes fills inside outlines and encodes a valid PNG', async () => {
		const ops = shapesToOps(cleanShapes([['rect', 100, 100, 200, 100, 'black', 'red']]), 1);
		const r = rasterize(ops, 0.5);
		const px = (x: number, y: number) => [...r.data.slice((y * r.width + x) * 4, (y * r.width + x) * 4 + 3)];
		expect(px(100, 75)).toEqual([0xef, 0x44, 0x44]); // inside the rect
		expect(px(10, 10)).toEqual([255, 255, 255]); // outside stays white
		const png = await encodePng(r);
		expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	});

	it('draws freehand: wobbly but closed, and the same for the same seed', () => {
		const square: [number, number][] = [];
		for (let i = 0; i <= 40; i++) square.push([100 + i * 5, 100]);
		const loop = wobble(square.concat(square.slice(1).map(([x]) => [300, x] as [number, number])), true, seededRandom(3));
		// Start and end sit on the true outline (the wobble fades out), so fills can't leak.
		expect(Math.hypot(loop[0][0] - loop.at(-1)![0], loop[0][1] - loop.at(-1)![1])).toBeLessThan(40);
		const straight = wobble(square, false, seededRandom(1));
		expect(straight.some(([, y]) => Math.abs(y - 100) > 0.3)).toBe(true);
		expect(straight.every(([, y]) => Math.abs(y - 100) < 4)).toBe(true);
		const shapes = cleanShapes([['circle', 400, 250, 100, 'black', 'yellow']]);
		const a = shapesToOps(shapes, 1, Infinity, { freehand: true, rand: seededRandom(9) });
		const b = shapesToOps(shapes, 1, Infinity, { freehand: true, rand: seededRandom(9) });
		expect(a).toEqual(b);
		expect(a).not.toEqual(shapesToOps(shapes, 1));
	});

	it('stops making ops at the budget, even for huge shapes', () => {
		const zigzag = Array.from({ length: 200 }, (_, i) => [i % 2 ? 0 : 800, i % 2 ? 0 : 500]);
		const shapes = cleanShapes(Array.from({ length: 80 }, () => ({ type: 'line', points: zigzag })));
		const ops = shapesToOps(shapes, 1, 500);
		expect(ops.length).toBe(500);
		// A filled outline cut short by the budget doesn't flood the canvas.
		const rect = cleanShapes([['rect', 100, 100, 600, 300, 'black', 'red']]);
		expect(shapesToOps(rect, 1, 3).some((o) => o.k === 'fill')).toBe(false);
		expect(shapesToOps(rect, 1).some((o) => o.k === 'fill')).toBe(true);
		// So does one cut short by the per-shape point cap.
		const zig = cleanShapes([{ type: 'polygon', points: Array.from({ length: 40 }, (_, i) => [i % 2 ? 750 : 50, 50 + i * 10]), fill: 'red' }]);
		expect(shapesToOps(zig, 1).some((o) => o.k === 'fill')).toBe(false);
		// Without a budget, densifying is still bounded per shape.
		expect(shapesToOps(shapes.slice(0, 1), 1).length).toBeLessThan(300);
	});

	it('applies undo and clear like clients do', () => {
		const ops: any[] = [{ k: 'line', s: 1, c: '#000000', w: 4, p: [1, 1, 2, 2] }, { k: 'line', s: 2, c: '#000000', w: 4, p: [1, 1, 2, 2] }, { k: 'undo' }];
		expect(visibleOps(ops).map((o: any) => o.s)).toEqual([1]);
		expect(visibleOps([...ops, { k: 'clear' }])).toEqual([]);
	});
});

describe('brain parsing', () => {
	it('pulls text out of every response shape', () => {
		expect(responseText({ response: 'a' })).toBe('a');
		expect(responseText({ choices: [{ message: { content: 'b' } }] })).toBe('b');
		expect(responseText({ content: [{ type: 'text', text: 'c' }] })).toBe('c');
	});

	it('reads output tokens from usage, and leaves the length out of a hintless prompt', () => {
		expect(responseTokens({ usage: { completion_tokens: 42 } })).toBe(42);
		expect(responseTokens({ usage: { output_tokens: 7 } })).toBe(7);
		expect(responseTokens({ response: 'hi' })).toBeNull();
		expect(guessPrompt({ hint: '_ _ t', letters: 3, tried: [] })).toMatch(/3 letters. Pattern: _ _ t/);
		const blind = guessPrompt({ hint: null, letters: null, tried: ['cat'] });
		expect(blind).not.toMatch(/letters|Pattern|fit the pattern/);
		expect(blind).toMatch(/Already guessed \(wrong\): cat/);
	});

	it('puts the theme in the guess prompt and parses a themed word list', async () => {
		expect(guessPrompt({ hint: '_ _ _', letters: 3, tried: [], theme: 'kitchen' })).toMatch(/fit the theme: "kitchen"/);
		expect(guessPrompt({ hint: '_ _ _', letters: 3, tried: [] })).not.toMatch(/theme/);
		// The theme is quoted, so a theme can't pose as the prompt's own instructions.
		expect(wordsPrompt('a"b')).toContain('"a\\"b"');
		const fakeEnv = (out: unknown) => ({ AI: { run: async () => out } as unknown as Ai });
		const list = await createBrain(fakeEnv({ response: '```json\n{"words":["Fork","fork","spoon","kettle","toaster","fridge"]}\n```' })).words('kitchen');
		expect(list).toEqual(['Fork', 'spoon', 'kettle', 'toaster', 'fridge']);
		expect(await createBrain(fakeEnv({ response: '{"words":["fork","spoon"]}' })).words('kitchen')).toBeNull();
	});

	it('returns the reply tokens from a real guess call, estimated when usage is missing', async () => {
		const model = { id: 'm', label: 'M', short: 'M', provider: 'workers-ai', paid: false, thinking: false, prompt: 'plain' } as const;
		const fakeEnv = (out: unknown) => ({ AI: { run: async () => out } as unknown as Ai });
		const input = { png: 'x', hint: '_ _ _', letters: 3, tried: [] };
		const reported = await createBrain(fakeEnv({ response: '{"guesses":["cat"]}', usage: { completion_tokens: 9 } })).guess(model, input);
		expect(reported).toEqual({ guesses: ['cat'], tokens: 9 });
		const estimated = await createBrain(fakeEnv({ response: '{"guesses":["cat","dog"]}' })).guess(model, input);
		expect(estimated).toEqual({ guesses: ['cat', 'dog'], tokens: 7 }); // 25 characters / 4
	});

	it('finds JSON in prose and tolerates trailing commas', () => {
		expect(extractJson('Sure! ```json\n{"guesses":["cat","dog",]}\n```')).toEqual({ guesses: ['cat', 'dog'] });
	});

	it('picks distractors that never include the word', () => {
		const d = distractorsFor('Cat', 10, ['cat', 'dog', 'CAT', 'sun', 'moon']);
		expect(d.sort()).toEqual(['dog', 'moon', 'sun']);
	});

	it('matches words against the hint mask', () => {
		expect(fitsMask('ice cream', maskWord('ice cream'))).toBe(true);
		expect(fitsMask('icecream', maskWord('ice cream'))).toBe(false);
		expect(fitsMask('house', maskWord('horse', [1]))).toBe(true);
		expect(fitsMask('mouse', maskWord('horse', [1]))).toBe(true);
		expect(fitsMask('mouse', maskWord('horse', [0]))).toBe(false);
	});
});

describe('themed word lists', () => {
	it('writes words for the host only, and tells the host when it fails', async () => {
		const { roomId, client } = await humanRoom();
		const calls = await installFakeBrain(roomId, {});
		const joined = await post(`/rooms/${roomId}/join`, { username: 'Bob' });
		const bob = await Client.connect(roomId, joined.body.token);
		await bob.next((m) => m.type === 'welcome');
		const failed = (c: Client, re: RegExp) => c.next((m) => m.type === 'generated-words' && re.test(m.error ?? ''));

		bob.send({ type: 'generate-words', theme: 'kitchen' });
		await failed(bob, /Only the host/);
		client.send({ type: 'generate-words', theme: '   ' });
		await failed(client, /Type a theme/);

		client.send({ type: 'generate-words', theme: '  things in a\nkitchen ' });
		const reply = await client.next((m) => m.type === 'generated-words' && m.words);
		expect(reply).toEqual({ type: 'generated-words', theme: 'things in a kitchen', words: ['fork', 'spoon', 'kettle', 'toaster', 'fridge'] });
		expect(calls.words).toEqual(['things in a kitchen']);
		await sleep(50);
		expect(bob.messages.some((m) => m.type === 'generated-words' && m.words)).toBe(false);
		await inRoom(roomId, (obj) => {
			expect(obj.state.aiSpend).toMatchObject({ free: 1, wordLists: 1 });
		});

		client.send({ type: 'generate-words', theme: 'nothing' });
		await failed(client, /Couldn't think of words/);
	});

	it('writes one list at a time, caps lists per day, and only in the lobby', async () => {
		const { roomId, client } = await humanRoom();
		const calls = await installFakeBrain(roomId, {});
		client.send({ type: 'generate-words', theme: 'slow' });
		client.send({ type: 'generate-words', theme: 'slow' });
		await client.next((m) => m.type === 'generated-words' && /Still writing/.test(m.error ?? ''));
		await client.next((m) => m.type === 'generated-words' && m.words);
		expect(calls.words).toHaveLength(1);

		await inRoom(roomId, (obj) => {
			obj.state.aiSpend.wordLists = 20;
		});
		client.send({ type: 'generate-words', theme: 'kitchen' });
		await client.next((m) => m.type === 'generated-words' && /20 word lists today/.test(m.error ?? ''));
		expect(calls.words).toHaveLength(1);

		// The game starts while the AI is still writing: the list is dropped, and the host is told.
		await inRoom(roomId, (obj) => {
			obj.state.aiSpend.wordLists = 0;
			obj.buckets.clear();
		});
		client.send({ type: 'generate-words', theme: 'slow' });
		for (let i = 0; i < 100 && calls.words.length < 2; i++) await sleep(5);
		await inRoom(roomId, (obj) => {
			obj.state.phase = 'drawing';
		});
		await client.next((m) => m.type === 'generated-words' && /game started/.test(m.error ?? ''));
		expect(client.messages.filter((m) => m.type === 'generated-words' && m.words)).toHaveLength(1);
		expect(calls.words).toHaveLength(2);

		await inRoom(roomId, (obj) => {
			obj.buckets.clear(); // A fourth request in a row would hit the rate limit instead.
		});
		client.send({ type: 'generate-words', theme: 'kitchen' });
		await client.next((m) => m.type === 'generated-words' && /in the lobby/.test(m.error ?? ''));
		expect(calls.words).toHaveLength(2);
	});

	it('tells bots the theme when they guess', async () => {
		const { roomId, client } = await humanRoom();
		const calls = await installFakeBrain(roomId, {});
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 }, words: ['fork', 'spoon', 'kettle', 'toaster', 'fridge'], theme: 'kitchen' });
		const s = await client.state((x) => x.phase === 'choosing');
		expect(s.theme).toBe('kitchen');
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		for (let i = 0; i < 4; i++) client.send({ type: 'draw', op: { k: 'line', s: i + 1, c: '#000000', w: 4, p: [10, 10, 200, 200] } });
		await sleep(50);
		await stepBots(roomId);
		await stepBots(roomId);
		expect(calls.guessInputs.length).toBeGreaterThan(0);
		expect(calls.guessInputs[0].theme).toBe('kitchen');
	});
});

describe('bots', () => {
	it('only lets the host add bots, caps them, and lets one human play against a bot', async () => {
		const { roomId, client } = await humanRoom();
		client.send({ type: 'add-bot', model: 'google/gemini-2.5-flash' });
		const s = await client.state((x) => x.players.length === 2);
		const bot = s.players.find((p: any) => p.kind === 'bot');
		expect(bot).toMatchObject({ username: 'Gemini bot', connected: true });
		for (let i = 0; i < 5; i++) client.send({ type: 'add-bot' });
		await client.next((m) => m.type === 'notice' && /Up to 4 bots/.test(m.text));

		const other = await post(`/rooms/${roomId}/join`, { username: 'Bob' });
		const bob = await Client.connect(roomId, other.body.token);
		await bob.next((m) => m.type === 'welcome');
		bob.send({ type: 'add-bot' });
		await bob.next((m) => m.type === 'notice' && /Only the host/.test(m.text));
	});

	it('guesses from the canvas and scores', async () => {
		const { roomId, client } = await humanRoom();
		const answer: { word?: string } = {};
		await installFakeBrain(roomId, answer);
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		let s = await client.state((x) => x.phase === 'choosing');
		// Round 1: the human (first seat) draws.
		expect(s.round.drawerId).toBe(s.you.id);
		answer.word = s.round.choices[0];
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		for (let i = 0; i < 4; i++) client.send({ type: 'draw', op: { k: 'line', s: i + 1, c: '#000000', w: 4, p: [10, 10, 200, 200] } });
		await sleep(50);
		await stepBots(roomId);
		await client.next((m) => m.type === 'chat' && m.msg.text === 'nope');
		await stepBots(roomId);
		s = await client.state((x) => x.phase === 'intermission');
		expect(s.players.find((p: any) => p.kind === 'bot').score).toBeGreaterThan(0);
	});

	it('chooses a word and draws its own turn', async () => {
		const { roomId, client } = await humanRoom();
		await installFakeBrain(roomId, {});
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		await client.state((x) => x.phase === 'choosing');
		// Skip the human's turn by letting it time out into the bot's turn.
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		await inRoom(roomId, (obj) => obj.endRound('test'));
		await inRoom(roomId, (obj) => obj.nextRoundOrFinish());
		const s = await client.state((x) => x.phase === 'choosing' && x.round.drawerId !== x.you.id);
		expect(s.players.find((p: any) => p.id === s.round.drawerId).kind).toBe('bot');
		await stepBots(roomId); // choose
		await client.state((x) => x.phase === 'drawing');
		await stepBots(roomId); // plan + replay
		await client.next((m) => m.type === 'draw' && m.op.k === 'fill', 5000);
	});

	/** Starts a game where the bot draws round 2, with the human's round 1 skipped. */
	async function botTurn(answer: FakeAnswers) {
		const { roomId, client } = await humanRoom();
		const calls = await installFakeBrain(roomId, answer);
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60, wordChoiceCount: 3 } });
		await client.state((x) => x.phase === 'choosing');
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		await inRoom(roomId, (obj) => obj.endRound('test'));
		await inRoom(roomId, (obj) => obj.nextRoundOrFinish());
		await stepBots(roomId); // choose
		return { roomId, client, calls };
	}

	it('picks the easiest word with Clef', async () => {
		const { roomId, calls } = await botTurn({});
		await sleep(50);
		expect(calls.easiest).toBe(1);
		await inRoom(roomId, (obj) => {
			expect(obj.state.round.word).toBe(obj.state.round.choices.at(-1));
		});
	});

	it('still picks a word when Clef fails', async () => {
		const { roomId, client } = await humanRoom();
		await installFakeBrain(roomId, {});
		await inRoom(roomId, (obj) => {
			obj.brain.easiest = async () => {
				throw new Error('clef down');
			};
		});
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		await client.state((x) => x.phase === 'choosing');
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		await inRoom(roomId, (obj) => obj.endRound('test'));
		await inRoom(roomId, (obj) => obj.nextRoundOrFinish());
		await stepBots(roomId);
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId !== x.you.id);
	});

	it('redraws when Clef cannot recognise the drawing, and shows the better one', async () => {
		const { roomId, client, calls } = await botTurn({ verdicts: [{ p: 0.05, rank: 9 }, { p: 0.9, rank: 1 }] });
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId !== x.you.id);
		await stepBots(roomId);
		const fill = await client.next((m) => m.type === 'draw' && m.op.k === 'fill', 5000);
		expect(calls.revise).toBe(1);
		expect(fill.op.c).toBe('#3b82f6'); // the revised drawing (blue), not the first (yellow)
	});

	it('keeps the best attempt when every redraw is still unclear', async () => {
		// Draft, two revisions, then the careful plan: all unclear, the draft scores best.
		const { roomId, client, calls } = await botTurn({ verdicts: [{ p: 0.6, rank: 1 }, { p: 0.1, rank: 6 }, { p: 0.2, rank: 4 }, { p: 0.3, rank: 2 }] });
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId !== x.you.id);
		await stepBots(roomId);
		const fill = await client.next((m) => m.type === 'draw' && m.op.k === 'fill', 5000);
		expect(calls.revise).toBe(2);
		expect(calls.plan).toBe(2); // fast draft + careful plan
		expect(fill.op.c).toBe('#facc15');
	});

	it('uses the careful plan when it beats the revision to a clear drawing', async () => {
		const { roomId, client } = await botTurn({ verdicts: [{ p: 0.1, rank: 5 }, { p: 0.85, rank: 1 }], carefulMs: 0, reviseMs: 400 });
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId !== x.you.id);
		await stepBots(roomId);
		const fill = await client.next((m) => m.type === 'draw' && m.op.k === 'fill', 5000);
		expect(fill.op.c).toBe('#22c55e');
	});

	it('shows a clear first draft straight away', async () => {
		const { roomId, client, calls } = await botTurn({ verdicts: [{ p: 0.9, rank: 1 }] });
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId !== x.you.id);
		await stepBots(roomId);
		const fill = await client.next((m) => m.type === 'draw' && m.op.k === 'fill', 5000);
		expect(fill.op.c).toBe('#facc15');
		expect(calls.revise).toBe(0);
	});

	it('guesses with Clef alone when it is confident, skipping the vision model', async () => {
		const { roomId, client } = await humanRoom();
		const answer: FakeAnswers = {};
		const calls = await installFakeBrain(roomId, answer);
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		const s = await client.state((x) => x.phase === 'choosing');
		answer.clef = { choice: s.round.choices[0], p: 0.8 };
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		for (let i = 0; i < 4; i++) client.send({ type: 'draw', op: { k: 'line', s: i + 1, c: '#000000', w: 4, p: [10, 10, 200, 200] } });
		await sleep(50);
		await stepBots(roomId);
		await client.next((m) => m.type === 'chat' && m.msg.kind === 'correct');
		expect(calls.pick).toBe(1);
		expect(calls.guess).toBe(0);
	});

	/** One human drawing, one bot guessing, with the given bot skill. Returns once a few strokes are down. */
	async function botGuessing(botSkill: string, answer: FakeAnswers = {}) {
		const { roomId, client } = await humanRoom();
		const calls = await installFakeBrain(roomId, answer);
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60, botSkill } });
		const s = await client.state((x) => x.phase === 'choosing');
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		for (let i = 0; i < 4; i++) client.send({ type: 'draw', op: { k: 'line', s: i + 1, c: '#000000', w: 4, p: [10, 10, 200, 200] } });
		await sleep(50);
		return { roomId, client, calls, word: s.round.choices[0] as string };
	}

	const firstLookDelay = async (roomId: string) => {
		let delay = 0;
		await inRoom(roomId, (obj) => {
			const bot = Object.values(obj.state.bots)[0] as any;
			delay = bot.nextAt - obj.state.round.drawStartedAt;
		});
		return delay;
	};

	it('gives humans a 10 s head start on medium, and none on strong', async () => {
		const strong = await botGuessing('strong');
		const strongDelay = await firstLookDelay(strong.roomId);
		expect(strongDelay).toBeGreaterThanOrEqual(5_000);
		expect(strongDelay).toBeLessThanOrEqual(8_100);
		const medium = await botGuessing('medium');
		const mediumDelay = await firstLookDelay(medium.roomId);
		expect(mediumDelay).toBeGreaterThanOrEqual(15_000);
		expect(mediumDelay).toBeLessThanOrEqual(18_100);
		await medium.client.next((m) => m.type === 'chat' && /Bots are on medium: humans get a 10 s head start/.test(m.msg.text));
		expect(strong.client.messages.some((m) => m.type === 'chat' && /Bots are on/.test(m.msg.text))).toBe(false);
	});

	const botRec = async (roomId: string) => {
		let rec: any;
		await inRoom(roomId, (obj) => {
			rec = { ...(Object.values(obj.state.bots)[0] as any) };
		});
		return rec;
	};
	const saidNope = (client: Client) => client.messages.some((m) => m.type === 'chat' && m.msg.text === 'nope');

	it('holds a bot guess back to 5 tokens a second on medium, and posts it from the alarm', async () => {
		// 10 tokens at 5/s: the guess may appear no sooner than 2 s after the bot looked.
		const { roomId, client, calls } = await botGuessing('medium', { tokens: 10 });
		const started = Date.now();
		await stepBots(roomId);
		const held = await botRec(roomId);
		expect(held.pending).toBe('nope');
		expect(held.nextAt - started).toBeGreaterThanOrEqual(1_900);
		expect(held.nextAt - started).toBeLessThanOrEqual(2_100);
		expect(saidNope(client)).toBe(false);
		expect(calls.guessInputs[0].hint).toMatch(/_/);
		await stepBots(roomId);
		await client.next((m) => m.type === 'chat' && m.msg.text === 'nope');
		const after = await botRec(roomId);
		expect(after.pending).toBeNull();
		expect(after.nextAt).toBeGreaterThan(Date.now() + 6_000);
		expect(calls.guess).toBe(1);
	});

	it('drops a held-back guess when the round moves on', async () => {
		const { roomId, client } = await botGuessing('medium', { tokens: 50 });
		await stepBots(roomId);
		expect((await botRec(roomId)).pending).toBe('nope');
		await inRoom(roomId, (obj) => obj.endRound('test'));
		await inRoom(roomId, (obj) => obj.nextRoundOrFinish());
		await inRoom(roomId, (obj) => {
			expect(obj.state.phase).toBe('choosing');
			expect(obj.state.round.number).toBe(2);
		});
		expect((await botRec(roomId)).pending).toBeNull();
		expect(saidNope(client)).toBe(false);
	});

	it('caps the held-back time at the guess reply budget, and keeps it through a pause', async () => {
		// 5,000 reported tokens (hidden reasoning) count as 120: at most 24 s.
		const { roomId, client } = await botGuessing('medium', { tokens: 5_000 });
		const started = Date.now();
		await stepBots(roomId);
		const held = await botRec(roomId);
		expect(held.nextAt - started).toBeLessThanOrEqual(24_100);
		expect(held.nextAt - started).toBeGreaterThanOrEqual(23_000);
		client.send({ type: 'pause' });
		await client.state((x) => x.paused);
		await inRoom(roomId, (obj) => {
			obj.state.pausedAt -= 5_000; // pretend we were paused for 5s
		});
		client.send({ type: 'pause' });
		await client.next((m) => m.type === 'chat' && m.msg.text === 'Game resumed');
		const resumed = await botRec(roomId);
		expect(resumed.pending).toBe('nope');
		expect(resumed.nextAt).toBeGreaterThanOrEqual(held.nextAt + 5_000);
		await stepBots(roomId);
		await client.next((m) => m.type === 'chat' && m.msg.text === 'nope');
	});

	it('posts a strong bot guess without waiting', async () => {
		const { roomId, client } = await botGuessing('strong', { tokens: 50 });
		const started = Date.now();
		await stepBots(roomId);
		const nope = await client.next((m) => m.type === 'chat' && m.msg.text === 'nope', 3000);
		expect(nope.msg.ts - started).toBeLessThan(2_000);
	});

	it('hides the letter hint from bots on weak', async () => {
		const { roomId, client, calls } = await botGuessing('weak', { clef: { choice: 'x', p: 0.9 } });
		await stepBots(roomId);
		await client.next((m) => m.type === 'chat' && m.msg.text === 'nope', 3000);
		// No hint and no ideas yet: nothing for Clef to rank, so the vision model guesses blind.
		expect(calls.pick).toBe(0);
		expect(calls.guessInputs[0]).toEqual({ hint: null, letters: null, theme: null });
	});

	it('leaves with the last human', async () => {
		const { roomId, client } = await humanRoom();
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'leave' });
		await sleep(100);
		const summary = await roomStub(roomId).summary();
		expect(summary.playerCount).toBe(0);
	});

	it('plays a bots-only match while the host watches', async () => {
		const { roomId, client, playerId } = await humanRoom('Host');
		const answer: FakeAnswers = {};
		await installFakeBrain(roomId, answer);
		client.send({ type: 'spectate', on: true });
		await client.state((x) => x.you.spectator);
		// One bot isn't a match.
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		await client.next((m) => m.type === 'notice' && /at least 2 players/.test(m.text));
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 3);

		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		let s = await client.state((x) => x.phase === 'choosing');
		expect(s.round.drawerId).not.toBe(playerId);
		expect(s.round.choices).toBeNull();
		await stepBots(roomId); // the drawing bot picks a word
		s = await client.state((x) => x.phase === 'drawing');
		// The watcher sees the word; the guessing bot will get there.
		expect(s.round.word).toBeTruthy();
		answer.word = s.round.word;
		await stepBots(roomId); // the drawing bot plans and replays
		await client.next((m) => m.type === 'draw', 5000);
		await sleep(300);
		await stepBots(roomId); // the guessing bot's first idea is wrong ("nope")…
		await client.next((m) => m.type === 'chat' && m.msg.text === 'nope');
		await stepBots(roomId); // …then it gets the word
		await client.next((m) => m.type === 'chat' && m.msg.kind === 'correct');
		s = await client.state((x) => x.phase === 'intermission');
		expect(s.lastRound.scoreUpdates).toHaveLength(1);
		expect(s.players.find((p: any) => p.id === playerId)).toMatchObject({ spectator: true, score: 0 });
		expect(s.players.filter((p: any) => p.kind === 'bot' && p.score > 0)).toHaveLength(2);
	}, 15_000);
});

describe('bot budget', () => {
	it('skips a bot drawing turn when the AI budget is spent, and fails closed', async () => {
		const { roomId, client } = await humanRoom();
		await installFakeBrain(roomId, {});
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		await inRoom(roomId, (obj) => {
			const real = obj.env.GLOBAL_STATS;
			const broken = (stub: any) => new Proxy(stub, { get: (t, k) => (k === 'spendAi' ? async () => Promise.reject(new Error('down')) : t[k]) });
			obj.env = { ...obj.env, GLOBAL_STATS: { getByName: (n: string) => broken(real.getByName(n)) } };
		});
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		await client.state((x) => x.phase === 'choosing');
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		await inRoom(roomId, (obj) => obj.endRound('test'));
		await inRoom(roomId, (obj) => obj.nextRoundOrFinish());
		await stepBots(roomId); // choose
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId !== x.you.id);
		await stepBots(roomId); // try to draw: no budget
		await client.next((m) => m.type === 'chat' && /out of energy/.test(m.msg.text));
		await client.next((m) => m.type === 'chat' && /couldn't draw this turn/.test(m.msg.text));
	});

	it('keeps a bot playing when only Clef is out of budget', async () => {
		const { roomId, client } = await humanRoom();
		const calls = await installFakeBrain(roomId, {});
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		await inRoom(roomId, (obj) => {
			obj.state.aiSpend = { day: new Date().toISOString().slice(0, 10), free: 0, paid: 0, clef: 5000 };
		});
		client.send({ type: 'start', settings: { maxRounds: 4, roundDuration: 60 } });
		await client.state((x) => x.phase === 'choosing');
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		await inRoom(roomId, (obj) => obj.endRound('test'));
		await inRoom(roomId, (obj) => obj.nextRoundOrFinish());
		await stepBots(roomId); // choose (Clef unavailable: random word)
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId !== x.you.id);
		await stepBots(roomId); // draw without Clef checks
		await client.next((m) => m.type === 'draw' && m.op.k === 'fill', 5000);
		expect(calls.easiest).toBe(0);
		expect(calls.judge).toBe(0);
		expect(client.messages.some((m) => m.type === 'chat' && /out of energy/.test(m.msg.text))).toBe(false);

		// Guessing falls back to the vision model.
		await inRoom(roomId, (obj) => obj.endRound('test'));
		await inRoom(roomId, (obj) => obj.nextRoundOrFinish());
		await client.state((x) => x.phase === 'choosing' && x.round.drawerId === x.you.id);
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing' && x.round.drawerId === x.you.id);
		for (let i = 0; i < 4; i++) client.send({ type: 'draw', op: { k: 'line', s: i + 1, c: '#000000', w: 4, p: [10, 10, 200, 200] } });
		await sleep(50);
		await stepBots(roomId);
		await client.next((m) => m.type === 'chat' && m.msg.text === 'nope');
		expect(calls.pick).toBe(0);
		expect(calls.guess).toBeGreaterThan(0);
	});

	it('never lets two concurrent spends take the last slot', async () => {
		const { roomId, client } = await humanRoom();
		client.send({ type: 'add-bot' });
		const s = await client.state((x) => x.players.length === 2);
		const botId = s.players.find((p: any) => p.kind === 'bot').id;
		await inRoom(roomId, async (obj) => {
			obj.state.aiSpend = { day: new Date().toISOString().slice(0, 10), free: 1499, paid: 0, clef: 0 };
			const results = await Promise.all([obj.spendAi(botId, 'free'), obj.spendAi(botId, 'free')]);
			expect(results.filter(Boolean)).toHaveLength(1);
			expect(obj.state.aiSpend.free).toBe(1500);
		});
	});

	it('does not run bots with nobody watching, and shifts their timers on pause', async () => {
		const { roomId, client, playerId } = await humanRoom();
		await installFakeBrain(roomId, {});
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 2);
		client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 60 } });
		await client.state((x) => x.phase === 'choosing');
		client.send({ type: 'choose', index: 0 });
		await client.state((x) => x.phase === 'drawing');
		for (let i = 0; i < 4; i++) client.send({ type: 'draw', op: { k: 'line', s: i + 1, c: '#000000', w: 4, p: [10, 10, 200, 200] } });
		await sleep(50);

		client.send({ type: 'pause' });
		await client.state((x) => x.paused);
		let nextAt = 0;
		await inRoom(roomId, (obj) => {
			nextAt = (Object.values(obj.state.bots)[0] as any).nextAt;
			obj.state.pausedAt -= 5_000; // pretend we were paused for 5s
		});
		client.send({ type: 'pause' });
		await client.next((m) => m.type === 'chat' && m.msg.text === 'Game resumed');
		await inRoom(roomId, (obj) => {
			expect((Object.values(obj.state.bots)[0] as any).nextAt).toBeGreaterThanOrEqual(nextAt + 5_000);
			// Nobody watching: the human drops to reconnect grace.
			obj.state.players[playerId].connected = false;
		});
		await stepBots(roomId);
		await inRoom(roomId, (obj) => {
			const b = Object.values(obj.state.bots)[0] as any;
			expect(b.guesses).toBe(0);
			expect(b.nextAt).toBeGreaterThan(Date.now());
		});
	});
});

describe('teams', () => {
	it('alternates teams even when they are uneven, and keeps points of players who left', async () => {
		const { roomId, client } = await humanRoom();
		for (let i = 0; i < 3; i++) client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 4);
		client.send({ type: 'start', settings: { maxRounds: 8, roundDuration: 60, mode: 'teams', teamSplit: 'humans-vs-ai' } });
		await client.state((x) => x.phase === 'choosing');
		const teams: string[] = [];
		await inRoom(roomId, (obj) => {
			for (let r = 0; r < 6; r++) {
				teams.push(obj.state.players[obj.state.round.drawerId].team);
				obj.endRound('test');
				obj.nextRoundOrFinish();
			}
		});
		expect(teams).toEqual(['A', 'B', 'A', 'B', 'A', 'B']);
		await inRoom(roomId, (obj) => {
			const bot = obj.state.order.find((id: string) => obj.state.players[id].kind === 'bot');
			obj.addTeamPoints(bot, 120);
			obj.removePlayer(bot, 'kicked');
		});
		const s = await client.state((x) => x.players.length === 3 && x.phase !== 'lobby');
		expect(s.teams.find((t: any) => t.team === 'B').score).toBe(120);
	});

	it('puts humans against AI and reports team scores', async () => {
		const { roomId, client } = await humanRoom();
		client.send({ type: 'add-bot' });
		client.send({ type: 'add-bot' });
		await client.state((x) => x.players.length === 3);
		client.send({ type: 'start', settings: { maxRounds: 3, roundDuration: 60, mode: 'teams', teamSplit: 'humans-vs-ai' } });
		const s = await client.state((x) => x.phase === 'choosing' && !!x.teams);
		const me = s.players.find((p: any) => p.id === s.you.id);
		expect(me.team).toBe('A');
		expect(s.players.filter((p: any) => p.kind === 'bot').every((p: any) => p.team === 'B')).toBe(true);
		expect(s.teams.map((t: any) => t.name).sort()).toEqual(['Team Coral', 'Team Violet']);
		await inRoom(roomId, (obj) => obj.finishGame());
		const done = await client.state((x) => x.phase === 'lobby' && !!x.results);
		expect(done.results.teams).toHaveLength(2);
	});
});

describe('MCP agents', () => {
	it('lists tools', async () => {
		const out = await mcp('tools/list', {});
		const names = out.result.tools.map((t: any) => t.name);
		expect(names).toEqual(expect.arrayContaining(['create_room', 'join_room', 'get_state', 'view_canvas', 'guess', 'choose_word', 'draw', 'add_bot', 'start_game']));
	});

	it('hosts a game, draws its turn and lets a human guess', async () => {
		const created = await toolJson('create_room', { name: 'Claude' });
		const { session } = created;
		const roomId = session.split('.')[0];
		expect(created.link).toContain(`/room/${roomId}`);
		expect(created.state.you.isHost).toBe(true);

		const joined = await post(`/rooms/${roomId}/join`, { username: 'Alice' });
		const alice = await Client.connect(roomId, joined.body.token);
		await alice.next((m) => m.type === 'welcome');

		const started = await toolJson('start_game', { session, rounds: 2, draw_seconds: 60, bot_skill: 'weak' });
		expect(started.state.phase).toBe('choosing');
		await inRoom(roomId, (obj) => {
			expect(obj.state.settings.botSkill).toBe('weak');
		});
		expect(started.state.role).toBe('drawer'); // first seat draws first
		const word = started.state.choices[0];
		await toolJson('choose_word', { session, index: 0 });

		const drew = await toolJson('draw', { session, shapes: [{ type: 'circle', cx: 400, cy: 250, r: 80, fill: 'yellow' }] });
		expect(drew.ok).toBe(true);
		await alice.next((m) => m.type === 'draw' && m.op.k === 'fill', 5000);

		const img = await tool('view_canvas', { session });
		expect(img.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });

		alice.send({ type: 'chat', text: word });
		await alice.next((m) => m.type === 'chat' && m.msg.kind === 'correct');
		const after = await toolJson('get_state', { session });
		// Alice was the only guesser, so the round ends and the agent sees her points.
		expect(after.phase).toBe('intermission');
		expect(after.lastRound.word).toBe(word);
		expect(after.lastRound).toMatchObject({ drawer: 'Claude', drawerPoints: 50 });
		}, 15_000);

	it('keeps the lobby theme when start_game leaves it out, and cuts a long one', async () => {
		const words = ['fork', 'spoon', 'kettle', 'toaster', 'fridge'];
		for (const [theme, expected] of [
			[undefined, 'Lobby theme'],
			['k'.repeat(100), 'k'.repeat(80)],
		] as const) {
			const { session } = await toolJson('create_room', { name: 'Themer' });
			const roomId = session.split('.')[0];
			const joined = await post(`/rooms/${roomId}/join`, { username: 'Alice' });
			const alice = await Client.connect(roomId, joined.body.token);
			await alice.next((m) => m.type === 'welcome');
			await inRoom(roomId, (obj) => {
				obj.state.theme = 'Lobby theme';
			});
			const started = await toolJson('start_game', { session, rounds: 2, custom_words: words, ...(theme ? { theme } : {}) });
			expect(started.state.theme).toBe(expected);
		}
	});

	it('keeps private notices when waiting without a version', async () => {
		const { session } = await toolJson('create_room', { name: 'Noticer' });
		const roomId = session.split('.')[0];
		await inRoom(roomId, (obj) => obj.notify(obj.state.order[0], 'Psst'));
		const view = await toolJson('get_state', { session, wait_seconds: 2 });
		expect(view.notices).toContain('Psst');
	});

	it('takes back a queued shape on undo', async () => {
		const { session } = await toolJson('create_room', { name: 'Undoer' });
		const roomId = session.split('.')[0];
		const joined = await post(`/rooms/${roomId}/join`, { username: 'Alice' });
		const alice = await Client.connect(roomId, joined.body.token);
		await alice.next((m) => m.type === 'welcome');
		await toolJson('start_game', { session, rounds: 2, draw_seconds: 60 });
		await toolJson('choose_word', { session, index: 0 });
		const big = { type: 'rect', x: 50, y: 50, w: 700, h: 400 };
		await toolJson('draw', { session, shapes: [big, { ...big, x: 60 }, { ...big, x: 70 }] });
		await toolJson('undo', { session });
		for (let i = 0; i < 100; i++) {
			let done = false;
			await inRoom(roomId, (obj) => {
				done = obj.replay === null;
			});
			if (done) break;
			await sleep(100);
		}
		await inRoom(roomId, (obj) => {
			const strokes = new Set(obj.loadOps().map((o: any) => o.s));
			expect([...strokes].sort()).toEqual([1, 2]);
		});
	}, 20_000);

	it('long-polls until something changes, and reports private notices', async () => {
		const { session } = await toolJson('create_room', { name: 'Waiter' });
		const roomId = session.split('.')[0];
		const first = await toolJson('get_state', { session });
		const t0 = Date.now();
		const waiting = toolJson('get_state', { session, wait_seconds: 10, since_version: first.version });
		await sleep(200);
		await post(`/rooms/${roomId}/join`, { username: 'Late' });
		const changed = await waiting;
		expect(Date.now() - t0).toBeLessThan(5000);
		expect(changed.version).toBeGreaterThan(first.version);

		const notStarted = await toolJson('guess', { session, text: 'hello' });
		expect(notStarted.ok).toBe(true);
		const early = await toolJson('start_game', { session });
		expect(early.notices.join(' ')).toMatch(/at least 2 players/);
	});

	it('throttles agent actions', async () => {
		const { session } = await toolJson('create_room', { name: 'Spammer' });
		const results = [];
		for (let i = 0; i < 14; i++) results.push(await tool('choose_word', { session, index: 0 }));
		const errors = results.filter((r) => r.isError).map((r) => r.content[0].text);
		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toBe('Slow down a little.');
		await sleep(1000);
		expect((await tool('choose_word', { session, index: 0 })).isError).toBeFalsy();
	});

	it('rejects bad sessions', async () => {
		const out = await tool('get_state', { session: 'AAAAAA.nope' });
		expect(out.isError).toBe(true);
	});
});
