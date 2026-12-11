import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { LIMITS } from '../src/game/logic';

const BASE = 'https://wutizzit.test';
const worker = () => (exports as unknown as { default: Fetcher }).default;

// Each test client gets its own IP so the Rate Limiting binding doesn't trip across tests.
const randomIp = () => `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;

async function api(path: string, init: RequestInit = {}) {
	const headers = new Headers(init.headers);
	if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', randomIp());
	const res = await worker().fetch(`${BASE}${path}`, { ...init, headers });
	return { status: res.status, body: (await res.json()) as any };
}

const post = (path: string, body?: unknown, ip?: string) =>
	api(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(ip ? { 'CF-Connecting-IP': ip } : {}) },
		body: JSON.stringify(body ?? {}),
	});

// Untyped stub: the RPC type of the full class is too deep for runInDurableObject's generics.
const roomStub = (id: string): DurableObjectStub => (env as any).GAME_ROOM.getByName(id);
const inRoom = (room: DurableObjectStub, fn: (obj: any) => Promise<void>): Promise<void> => (runInDurableObject as any)(room, fn);

class Client {
	messages: any[] = [];
	closed: { code: number } | null = null;
	private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];

	constructor(public ws: WebSocket) {
		ws.addEventListener('message', (e) => {
			const msg = JSON.parse(e.data as string);
			this.messages.push(msg);
			this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
		});
		ws.addEventListener('close', (e) => {
			this.closed = { code: e.code };
			this.onClose?.();
		});
	}

	private onClose?: () => void;

	waitClosed(timeout = 2000): Promise<{ code: number }> {
		if (this.closed) return Promise.resolve(this.closed);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('timed out waiting for close')), timeout);
			this.onClose = () => {
				clearTimeout(timer);
				resolve(this.closed!);
			};
		});
	}

	static async connect(roomId: string, token: string) {
		const res = await worker().fetch(`${BASE}/rooms/${roomId}/ws`, {
			headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `wutizzit, ${token}` },
		});
		expect(res.status).toBe(101);
		expect(res.headers.get('Sec-WebSocket-Protocol')).toBe('wutizzit');
		const ws = res.webSocket!;
		ws.accept();
		return new Client(ws);
	}

	next(pred: (m: any) => boolean, timeout = 2000): Promise<any> {
		const found = this.messages.find(pred);
		if (found) return Promise.resolve(found);
		return new Promise((resolve, reject) => {
			this.waiters.push({ pred, resolve });
			setTimeout(() => reject(new Error('timed out waiting for message')), timeout);
		});
	}

	state(pred: (s: any) => boolean = () => true) {
		return this.next((m) => (m.type === 'state' || m.type === 'welcome') && pred(m.state)).then((m) => m.state);
	}

	send(msg: unknown) {
		this.ws.send(JSON.stringify(msg));
	}

	clear() {
		this.messages = [];
	}
}

async function setupRoom(names = ['Alice', 'Bob'], ips: Record<string, string> = {}) {
	const created = await post('/rooms');
	expect(created.status).toBe(201);
	const roomId: string = created.body.roomId;
	const players: { playerId: string; token: string; username: string; client: Client }[] = [];
	for (const username of names) {
		const joined = await post(`/rooms/${roomId}/join`, { username }, ips[username]);
		expect(joined.status).toBe(200);
		const client = await Client.connect(roomId, joined.body.token);
		await client.next((m) => m.type === 'welcome');
		players.push({ ...joined.body, username, client });
	}
	return { roomId, players };
}

async function startDrawing(players: Awaited<ReturnType<typeof setupRoom>>['players'], settings: object = {}) {
	players[0].client.send({ type: 'start', settings: { maxRounds: 4, roundDuration: 60, ...settings } });
	const choosing = await players[0].client.state((s) => s.phase === 'choosing');
	const drawer = players.find((p) => p.playerId === choosing.round.drawerId)!;
	const view = await drawer.client.state((s) => s.phase === 'choosing');
	drawer.client.send({ type: 'choose', index: 0 });
	await drawer.client.state((s) => s.phase === 'drawing');
	return { drawer, guessers: players.filter((p) => p !== drawer), word: view.round.choices[0] as string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('rooms API', () => {
	it('404s for unknown rooms and rejects bad codes', async () => {
		expect((await api('/rooms/ZZZZZZ')).status).toBe(404);
		expect((await post('/rooms/ZZZZZZ/join', { username: 'x' })).status).toBe(404);
		expect((await api('/rooms/nope!')).status).toBe(400);
	});

	it('rejects duplicate usernames case-insensitively', async () => {
		const { roomId } = await setupRoom(['Alice']);
		const dup = await post(`/rooms/${roomId}/join`, { username: 'alice' });
		expect(dup.status).toBe(409);
	});

	it('numbers a taken name for invite links instead of refusing it', async () => {
		const { roomId } = await setupRoom(['Alice']);
		const second = await post(`/rooms/${roomId}/join`, { username: 'alice', numberIfTaken: true });
		expect(second.status).toBe(200);
		expect(second.body.username).toBe('alice 2');
		const third = await post(`/rooms/${roomId}/join`, { username: 'Alice', numberIfTaken: true });
		expect(third.body.username).toBe('Alice 3');
		// Long names are cut to make room for the number.
		const long = 'Bartholomew Jenkins';
		await post(`/rooms/${roomId}/join`, { username: long });
		const fourth = await post(`/rooms/${roomId}/join`, { username: long, numberIfTaken: true });
		expect(fourth.body.username).toBe('Bartholomew Jenk 2');
		expect(fourth.body.username.length).toBeLessThanOrEqual(LIMITS.usernameMax);
		const plain = await post(`/rooms/${roomId}/join`, { username: 'Alice' });
		expect(plain.body.username).toBeUndefined();
	});

	it('caps a room at LIMITS.maxPlayers and still lets members rejoin', async () => {
		const created = await post('/rooms');
		const roomId: string = created.body.roomId;
		const tokens: string[] = [];
		for (let i = 0; i < LIMITS.maxPlayers; i++) {
			const joined = await post(`/rooms/${roomId}/join`, { username: `P${i}` }, randomIp());
			expect(joined.status).toBe(200);
			tokens.push(joined.body.token);
		}
		const full = await post(`/rooms/${roomId}/join`, { username: 'Late' }, randomIp());
		expect(full.status).toBe(409);
		const again = await post(`/rooms/${roomId}/join`, { username: 'P0', token: tokens[0] }, randomIp());
		expect(again.status).toBe(200);
		const client = await Client.connect(roomId, tokens[0]);
		const state = await client.state();
		expect(state.maxPlayers).toBe(LIMITS.maxPlayers);
		expect(state.players).toHaveLength(LIMITS.maxPlayers);
	});

	it('lets a player rejoin with their token and keep their identity', async () => {
		const { roomId, players } = await setupRoom(['Alice']);
		const again = await post(`/rooms/${roomId}/join`, { username: 'Alice', token: players[0].token });
		expect(again.status).toBe(200);
		expect(again.body.playerId).toBe(players[0].playerId);
	});

	it('never exposes session tokens to other players', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const raw = JSON.stringify(players[1].client.messages);
		expect(raw).not.toContain(players[0].token);
	});

	it('rejects sockets with bad tokens using a no-reconnect close code', async () => {
		const { roomId } = await setupRoom(['Alice']);
		const c = await Client.connect(roomId, 'bogus');
		await new Promise((r) => setTimeout(r, 50));
		expect(c.closed?.code).toBe(4001);
	});
});

describe('renaming', () => {
	it('renames in the lobby, announces it, and keeps names unique', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const [alice, bob] = players;
		bob.client.send({ type: 'rename', username: '  Robert   the  Bruce ' });
		const s = await alice.client.state((st) => st.players.some((p: any) => p.id === bob.playerId && p.username === 'Robert the Bruce'));
		expect(s.players.find((p: any) => p.id === bob.playerId).username).toBe('Robert the Bruce');
		await alice.client.next((m) => m.type === 'chat' && m.msg.kind === 'system' && m.msg.text === 'Bob is now Robert the Bruce');

		bob.client.send({ type: 'rename', username: 'alice' });
		await bob.client.next((m) => m.type === 'notice' && /taken/.test(m.text));
		bob.client.send({ type: 'rename', username: '   ' });
		await bob.client.next((m) => m.type === 'notice' && /pick a name/.test(m.text));
	});

	it('refuses renames mid-game, by message or by rejoining, so a name cannot carry the word', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const { drawer, guessers, word } = await startDrawing(players);
		guessers[0].client.send({ type: 'rename', username: word });
		await guessers[0].client.next((m) => m.type === 'notice' && /in the lobby/.test(m.text));
		const again = await post(`/rooms/${roomId}/join`, { username: word, token: drawer.token });
		expect(again.status).toBe(200);
		await inRoom(roomStub(roomId), async (obj) => {
			expect(Object.values(obj.state.players).map((p: any) => p.username).sort()).toEqual(['Alice', 'Bob']);
		});
	});

	it('refuses a new join mid-round whose name spells the word', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const { word } = await startDrawing(players);
		const sneaky = await post(`/rooms/${roomId}/join`, { username: `the ${word}!`, spectate: true });
		expect(sneaky.status).toBe(400);
		const numbered = await post(`/rooms/${roomId}/join`, { username: word.toUpperCase(), numberIfTaken: true });
		expect(numbered.status).toBe(400);
		const fine = await post(`/rooms/${roomId}/join`, { username: 'Cara' });
		expect(fine.status).toBe(200);
	});

	it('checks the numbered name against the word too', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		// Five choices from five words: "Level 2" is always one of them.
		players[0].client.send({ type: 'start', words: ['Level 2', 'apple', 'rocket', 'house', 'cactus'], settings: { wordChoiceCount: 5 } });
		const choosing = await players[0].client.state((st) => st.phase === 'choosing');
		const drawer = players.find((p) => p.playerId === choosing.round.drawerId)!;
		const view = await drawer.client.state((st) => st.phase === 'choosing');
		drawer.client.send({ type: 'choose', index: view.round.choices.indexOf('Level 2') });
		await drawer.client.state((st) => st.phase === 'drawing');
		expect((await post(`/rooms/${roomId}/join`, { username: 'Level' })).status).toBe(200);
		const numbered = await post(`/rooms/${roomId}/join`, { username: 'Level', numberIfTaken: true });
		expect(numbered.status).toBe(400);
	});

	it('announces a lobby rename that comes from rejoining with a token', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const again = await post(`/rooms/${roomId}/join`, { username: 'Bobby', token: players[1].token });
		expect(again.body.username).toBe('Bobby');
		await players[0].client.state((st) => st.players.some((p: any) => p.username === 'Bobby'));
		await players[0].client.next((m) => m.type === 'chat' && m.msg.text === 'Bob is now Bobby');
		// A taken name keeps the old one, with no announcement.
		players[0].client.clear();
		const taken = await post(`/rooms/${roomId}/join`, { username: 'alice', token: players[1].token });
		expect(taken.body.username).toBe('Bobby');
		await sleep(100);
		expect(players[0].client.messages.some((m) => m.type === 'chat' && /is now/.test(m.msg.text))).toBe(false);
	});

	it('shares the rename rate limit between the message and token rejoins', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const names: string[] = [];
		for (let i = 0; i < 5; i++) names.push((await post(`/rooms/${roomId}/join`, { username: `Bob${i}`, token: players[1].token })).body.username);
		expect(names).toEqual(['Bob0', 'Bob1', 'Bob2', 'Bob2', 'Bob2']);
		players[1].client.send({ type: 'rename', username: 'Robert' });
		await players[1].client.next((m) => m.type === 'notice' && /Slow down/.test(m.text));
	});

	it('rate-limits renames', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		for (let i = 0; i < 5; i++) players[1].client.send({ type: 'rename', username: `Bob${i}` });
		await players[1].client.next((m) => m.type === 'notice' && /Slow down/.test(m.text));
	});
});

describe('spectators', () => {
	it('lets people watch a full room without taking a seat', async () => {
		const created = await post('/rooms');
		const roomId: string = created.body.roomId;
		for (let i = 0; i < LIMITS.maxPlayers; i++) expect((await post(`/rooms/${roomId}/join`, { username: `P${i}` }, randomIp())).status).toBe(200);
		const full = await post(`/rooms/${roomId}/join`, { username: 'Late' }, randomIp());
		expect(full.status).toBe(409);
		expect(full.body.error).toMatch(/still watch/);
		const watcher = await post(`/rooms/${roomId}/join`, { username: 'Late', spectate: true }, randomIp());
		expect(watcher.status).toBe(200);
		const client = await Client.connect(roomId, watcher.body.token);
		const s = await client.state();
		expect(s.you.spectator).toBe(true);
		expect(s.players.filter((p: any) => !p.spectator)).toHaveLength(LIMITS.maxPlayers);
		expect(s.players.find((p: any) => p.id === watcher.body.playerId).spectator).toBe(true);
		// A watcher can't take a seat while the room is full.
		client.send({ type: 'spectate', on: false });
		await client.next((m) => m.type === 'notice' && /room is full/.test(m.text));
	});

	it('never draws, guesses or scores, sees the word, and chats only with people who know it', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const [alice, bob] = players;
		const joined = await post(`/rooms/${roomId}/join`, { username: 'Cara', spectate: true });
		const cara = await Client.connect(roomId, joined.body.token);
		await cara.next((m) => m.type === 'welcome');

		// Watchers don't count towards the two players needed to start.
		bob.client.send({ type: 'spectate', on: true });
		await alice.client.state((s) => s.players.filter((p: any) => p.spectator).length === 2);
		alice.client.send({ type: 'start' });
		await alice.client.next((m) => m.type === 'notice' && /at least 2 players/.test(m.text));
		bob.client.send({ type: 'spectate', on: false });
		await alice.client.state((s) => s.players.filter((p: any) => p.spectator).length === 1);

		const { drawer, guessers, word } = await startDrawing([alice, bob], { maxRounds: 2 });
		const view = await cara.state((s) => s.phase === 'drawing');
		expect(view.round.word).toBe(word);
		expect([drawer.playerId, ...guessers.map((g) => g.playerId)]).not.toContain(joined.body.playerId);

		// Switching sides is for the lobby only.
		cara.send({ type: 'spectate', on: false });
		await cara.next((m) => m.type === 'notice' && /in the lobby/.test(m.text));

		// Saying the word is chat, not a guess, and only people who know the word see it.
		cara.send({ type: 'chat', text: word });
		const seen = await drawer.client.next((m) => m.type === 'chat' && m.msg.username === 'Cara');
		expect(seen.msg.round).toBe(1);
		await sleep(50);
		expect(guessers[0].client.messages.some((m) => m.type === 'chat' && m.msg.username === 'Cara')).toBe(false);

		// The only real guesser ends the round: the watcher isn't waited on.
		guessers[0].client.send({ type: 'chat', text: word });
		const inter = await cara.state((s) => s.phase === 'intermission');
		expect(inter.lastRound.scoreUpdates.map((u: any) => u.username)).toEqual([guessers[0].username]);
		expect(inter.players.find((p: any) => p.username === 'Cara').score).toBe(0);

		// Round 2 goes to the other player, never the watcher; final scores leave the watcher out.
		await inRoom(roomStub(roomId), async (obj) => obj.nextRoundOrFinish());
		const r2 = await cara.state((s) => s.phase === 'choosing' && s.roundNumber === 2);
		expect(r2.round.drawerId).toBe(guessers[0].playerId);
		await inRoom(roomStub(roomId), async (obj) => {
			obj.endRound('test');
			obj.nextRoundOrFinish();
		});
		const done = await cara.state((s) => s.phase === 'lobby' && !!s.results);
		expect(done.results.finalScores.map((f: any) => f.username).sort()).toEqual(['Alice', 'Bob']);
	});

	it('caps watchers separately, and counts only seated players in the room summary', async () => {
		const { roomId, players } = await setupRoom(['Alice']);
		for (let i = 0; i < LIMITS.maxSpectators; i++) expect((await post(`/rooms/${roomId}/join`, { username: `W${i}`, spectate: true }, randomIp())).status).toBe(200);
		const over = await post(`/rooms/${roomId}/join`, { username: 'Extra', spectate: true }, randomIp());
		expect(over.status).toBe(409);
		expect(over.body.error).toMatch(/watching/);
		// The player can't become a watcher either while the watcher seats are full.
		players[0].client.send({ type: 'spectate', on: true });
		await players[0].client.next((m) => m.type === 'notice' && /Too many people are watching/.test(m.text));
		// Seats are still free, so the summary counts players only.
		const summary = await api(`/rooms/${roomId}`);
		expect(summary.body.playerCount).toBe(1);
		expect((await post(`/rooms/${roomId}/join`, { username: 'Bob' }, randomIp())).status).toBe(200);
	});

	it('keeps watchers out of teams and the drawing rotation', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob', 'Dan']);
		const joined = await post(`/rooms/${roomId}/join`, { username: 'Cara', spectate: true });
		const cara = await Client.connect(roomId, joined.body.token);
		await cara.next((m) => m.type === 'welcome');
		players[0].client.send({ type: 'start', settings: { maxRounds: 3, roundDuration: 60, mode: 'teams' } });
		const s = await cara.state((x) => x.phase === 'choosing');
		expect(s.players.find((p: any) => p.username === 'Cara').team).toBeNull();
		expect(s.players.filter((p: any) => p.team)).toHaveLength(3);
		// A watcher who arrives mid-game gets no team either.
		const late = await post(`/rooms/${roomId}/join`, { username: 'Eve', spectate: true });
		const eve = await Client.connect(roomId, late.body.token);
		await eve.next((m) => m.type === 'welcome');
		const drawers: string[] = [];
		for (let round = 1; round <= 3; round++) {
			const r = await cara.state((x) => x.phase === 'choosing' && x.roundNumber === round);
			drawers.push(r.round.drawerId);
			await inRoom(roomStub(roomId), async (obj) => {
				obj.endRound('test');
				obj.nextRoundOrFinish();
			});
		}
		expect(drawers).not.toContain(joined.body.playerId);
		expect(drawers).not.toContain(late.body.playerId);
		const after = await eve.state((x) => x.phase === 'lobby' && !!x.results);
		expect(after.players.find((p: any) => p.username === 'Eve').team).toBeNull();
	});

	it('hands the host to a seated player before a watcher, and rate-limits switching', async () => {
		const { roomId, players } = await setupRoom(['Alice']);
		const joined = await post(`/rooms/${roomId}/join`, { username: 'Cara', spectate: true });
		const cara = await Client.connect(roomId, joined.body.token);
		await cara.next((m) => m.type === 'welcome');
		const bob = await post(`/rooms/${roomId}/join`, { username: 'Bob' });
		const bobClient = await Client.connect(roomId, bob.body.token);
		await bobClient.next((m) => m.type === 'welcome');
		players[0].client.send({ type: 'leave' });
		const s = await cara.state((x) => !x.players.some((p: any) => p.username === 'Alice'));
		expect(s.ownerId).toBe(bob.body.playerId);

		for (let i = 0; i < 4; i++) cara.send({ type: 'spectate', on: i % 2 === 1 });
		await cara.next((m) => m.type === 'notice' && /Slow down/.test(m.text));
	});

	it('ends the game when a watcher is all that is left with one player', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const joined = await post(`/rooms/${roomId}/join`, { username: 'Cara', spectate: true });
		const cara = await Client.connect(roomId, joined.body.token);
		await cara.next((m) => m.type === 'welcome');
		await startDrawing(players);
		players[1].client.send({ type: 'leave' });
		const s = await cara.state((x) => x.phase === 'lobby' && !!x.results);
		expect(s.results.reason).toBe('Not enough players');
	});
});

describe('game flow', () => {
	it('plays a round end to end without leaking the word', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob', 'Cara']);
		const [alice] = players;

		alice.client.send({ type: 'start', settings: { maxRounds: 3, roundDuration: 60, wordChoiceCount: 3 } });
		const choosing = await alice.client.state((s) => s.phase === 'choosing');
		const drawer = players.find((p) => p.playerId === choosing.round.drawerId)!;
		const guessers = players.filter((p) => p !== drawer);

		const drawerView = await drawer.client.state((s) => s.phase === 'choosing');
		expect(drawerView.round.choices).toHaveLength(3);
		const guesserView = await guessers[0].client.state((s) => s.phase === 'choosing');
		expect(guesserView.round.choices).toBeNull();

		drawer.client.send({ type: 'choose', index: 1 });
		const word = drawerView.round.choices[1];
		const drawing = await guessers[0].client.state((s) => s.phase === 'drawing');
		expect(drawing.round.word).toBeNull();
		expect(drawing.round.hint).toMatch(/^[_\s'\-.]+$/u);

		// Drawing reaches the others and is stored for late joiners.
		drawer.client.send({ type: 'draw', op: { k: 'line', s: 1, c: '#ff0000', w: 4, p: [1, 1, 50, 50] } });
		await guessers[0].client.next((m) => m.type === 'draw' && m.op.k === 'line');

		// A correct guess is announced without the word.
		guessers[0].client.send({ type: 'chat', text: word.toUpperCase() });
		const correct = await guessers[1].client.next((m) => m.type === 'chat' && m.msg.kind === 'correct');
		expect(correct.msg.text.toLowerCase()).not.toContain(word.toLowerCase());

		// Post-guess chat is private to the drawer and other correct guessers.
		guessers[0].client.send({ type: 'chat', text: 'secret banter' });
		await drawer.client.next((m) => m.type === 'chat' && m.msg.text === 'secret banter');
		await new Promise((r) => setTimeout(r, 50));
		expect(guessers[1].client.messages.some((m) => m.type === 'chat' && m.msg.text === 'secret banter')).toBe(false);

		// Last guesser ends the round early.
		guessers[1].client.send({ type: 'chat', text: word });
		const inter = await alice.client.state((s) => s.phase === 'intermission');
		expect(inter.lastRound.word).toBe(word);
		expect(inter.lastRound.scoreUpdates).toHaveLength(2);

		// Intermission → next round via the alarm, with a new drawer.
		const room = roomStub(roomId);
		await inRoom(room, async (obj) => {
			obj.state.deadline = Date.now() - 1;
			await obj.commit();
		});
		expect(await runDurableObjectAlarm(room)).toBe(true);
		const next = await alice.client.state((s) => s.phase === 'choosing' && s.roundNumber === 2);
		expect(next.round.drawerId).not.toBe(drawer.playerId);
	});

	it('only lets the owner start, and requires two players', async () => {
		const { players } = await setupRoom(['Alice']);
		players[0].client.send({ type: 'start' });
		const notice = await players[0].client.next((m) => m.type === 'notice');
		expect(notice.text).toMatch(/at least 2/);
	});

	it('removes kicked players and bans their IP from rejoining', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob'], { Bob: '10.9.9.9' });
		const [alice, bob] = players;
		alice.client.send({ type: 'kick', playerId: bob.playerId });
		await alice.client.state((s) => s.players.length === 1);
		expect((await bob.client.waitClosed()).code).toBe(4003);
		const banned = await post(`/rooms/${roomId}/join`, { username: 'Bobby' }, '10.9.9.9');
		expect(banned.status).toBe(403);
		expect(banned.body.error).toMatch(/Try again in 10 minutes\./);
		expect((await post(`/rooms/${roomId}/join`, { username: 'Dana' }, '10.8.8.8')).status).toBe(200);
	});

	it('pauses and resumes the round timer', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const [alice] = players;
		alice.client.send({ type: 'start', settings: { maxRounds: 2, roundDuration: 30 } });
		await alice.client.state((s) => s.phase === 'choosing');
		alice.client.send({ type: 'pause' });
		const paused = await alice.client.state((s) => s.paused);
		await new Promise((r) => setTimeout(r, 120));
		alice.client.send({ type: 'pause' });
		const resumed = await alice.client.state((s) => !s.paused && s.phase === 'choosing');
		expect(resumed.remaining).toBeGreaterThanOrEqual(paused.remaining - 20);
	});

	it('keeps a dropped player seat during the grace period, then removes them', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const [alice, bob] = players;
		bob.client.ws.close(1000, 'bye');
		const s = await alice.client.state((st) => st.players.some((p: any) => p.id === bob.playerId && !p.connected));
		expect(s.players).toHaveLength(2);

		const room = roomStub(roomId);
		await inRoom(room, async (obj) => {
			obj.state.players[bob.playerId].leaveAt = Date.now() - 1;
			await obj.commit();
		});
		await runDurableObjectAlarm(room);
		await alice.client.state((st) => st.players.length === 1);
	});
});

describe('privacy and canvas', () => {
	it('keeps guesses that contain the word private', async () => {
		const { players } = await setupRoom(['Alice', 'Bob', 'Cara']);
		const { guessers, word } = await startDrawing(players);
		guessers[0].client.send({ type: 'chat', text: `is it ${word}???` });
		await guessers[0].client.next((m) => m.type === 'notice' && /very close/.test(m.text));
		await sleep(50);
		const leaked = guessers[1].client.messages.some((m) => JSON.stringify(m).toLowerCase().includes(`is it ${word.toLowerCase()}`));
		expect(leaked).toBe(false);
	});

	it('persists undo and clear, and replays the canvas to late joiners', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		const { drawer, guessers } = await startDrawing(players);
		const line = (s: number) => ({ k: 'line', s, c: '#000000', w: 3, p: [1, 1, 20, 20] });
		drawer.client.send({ type: 'draw', op: line(1) });
		drawer.client.send({ type: 'draw', op: line(2) });
		drawer.client.send({ type: 'draw', op: { k: 'fill', s: 3, c: '#ff0000', x: 100, y: 100 } });
		drawer.client.send({ type: 'draw', op: { k: 'undo' } });
		await guessers[0].client.next((m) => m.type === 'draw' && m.op.k === 'undo');

		const late = await post(`/rooms/${roomId}/join`, { username: 'Late' });
		const lateClient = await Client.connect(roomId, late.body.token);
		const welcome = await lateClient.next((m) => m.type === 'welcome');
		expect(welcome.ops.map((o: any) => o.s)).toEqual([1, 2]);
		expect(welcome.state.round.word).toBeNull();

		drawer.client.send({ type: 'draw', op: { k: 'clear' } });
		await guessers[0].client.next((m) => m.type === 'draw' && m.op.k === 'clear');
		const again = await Client.connect(roomId, late.body.token);
		expect((await again.next((m) => m.type === 'welcome')).ops).toEqual([]);
	});

	it('ignores draw ops from non-drawers', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const { drawer, guessers } = await startDrawing(players);
		guessers[0].client.send({ type: 'draw', op: { k: 'clear' } });
		await sleep(50);
		expect(drawer.client.messages.some((m) => m.type === 'draw')).toBe(false);
	});

	it('reveals a letter when the hint alarm fires', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		players[0].client.send({ type: 'start', words: ['elephant', 'giraffe', 'penguin', 'dolphin', 'octopus'] });
		const choosing = await players[0].client.state((s) => s.phase === 'choosing');
		const drawer = players.find((p) => p.playerId === choosing.round.drawerId)!;
		const guesser = players.find((p) => p !== drawer)!;
		drawer.client.send({ type: 'choose', index: 0 });
		const before = await guesser.client.state((s) => s.phase === 'drawing');
		expect(before.round.hint).toMatch(/^_+$/);
		await inRoom(roomStub(roomId), async (obj) => {
			obj.state.round.hintAt = [Date.now() - 1];
			await obj.commit();
		});
		await runDurableObjectAlarm(roomStub(roomId));
		const after = await guesser.client.state((s) => s.phase === 'drawing' && /[^_]/.test(s.round.hint));
		expect(after.round.hint.replace(/_/g, '')).toHaveLength(1);
	});

	it('shows the host theme to everyone, and drops it with the built-in list', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const [alice, bob] = players;
		bob.client.send({ type: 'theme', theme: 'sneaky' });
		await bob.client.next((m) => m.type === 'notice' && /Only the host/.test(m.text));

		alice.client.send({ type: 'theme', theme: '  Things\u0007 in space  ' });
		expect((await bob.client.state((s) => s.theme !== null)).theme).toBe('Things in space');
		await bob.client.next((m) => m.type === 'chat' && m.msg.text === 'Theme: Things in space');

		// No theme in the start message: the lobby's theme stays with the custom list.
		const words = ['rocket', 'planet', 'comet', 'astronaut', 'moon'];
		alice.client.send({ type: 'start', settings: { maxRounds: 2 }, words });
		const started = await bob.client.state((s) => s.phase === 'choosing');
		expect(started.theme).toBe('Things in space');
		await bob.client.next((m) => m.type === 'chat' && /Game started\. Theme: Things in space/.test(m.msg.text));
		alice.client.send({ type: 'theme', theme: 'changed' });
		await alice.client.next((m) => m.type === 'notice' && /in the lobby/.test(m.text));
	});

	it('clears the theme when the game uses the built-in words', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		players[0].client.send({ type: 'theme', theme: 'kitchen' });
		await players[1].client.state((s) => s.theme === 'kitchen');
		players[0].client.send({ type: 'start', settings: { maxRounds: 2 }, theme: 'kitchen' });
		expect((await players[1].client.state((s) => s.phase === 'choosing')).theme).toBeNull();
		await players[0].client.next((m) => m.type === 'notice' && /needs a custom word list/.test(m.text));
	});

	it('survives eviction: room state is rebuilt from storage', async () => {
		const { roomId, players } = await setupRoom(['Alice', 'Bob']);
		await startDrawing(players);
		await evictDurableObject(roomStub(roomId) as any);
		const summary = await api(`/rooms/${roomId}`);
		expect(summary.body).toMatchObject({ exists: true, phase: 'drawing', playerCount: 2 });
	});
});

describe('edge cases', () => {
	it('rejects guesses while paused', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const { guessers, word } = await startDrawing(players);
		players[0].client.send({ type: 'pause' });
		await guessers[0].client.state((s) => s.paused);
		guessers[0].client.send({ type: 'chat', text: word });
		await guessers[0].client.next((m) => m.type === 'notice' && /paused/.test(m.text));
		expect(guessers[0].client.messages.some((m) => m.type === 'chat' && m.msg.kind === 'correct')).toBe(false);
	});

	it('skips the turn without revealing a word when the drawer leaves while choosing', async () => {
		const { players } = await setupRoom(['Alice', 'Bob', 'Cara']);
		players[0].client.send({ type: 'start' });
		const choosing = await players[0].client.state((s) => s.phase === 'choosing');
		const drawer = players.find((p) => p.playerId === choosing.round.drawerId)!;
		const other = players.find((p) => p !== drawer)!;
		drawer.client.send({ type: 'leave' });
		const inter = await other.client.state((s) => s.phase === 'intermission');
		expect(inter.lastRound).toBeNull();
		await other.client.next((m) => m.type === 'chat' && /Skipping this turn/.test(m.msg.text));
	});

	it('announces players when their socket connects, and releases unused seats fast', async () => {
		const { roomId, players } = await setupRoom(['Alice']);
		const ghost = await post(`/rooms/${roomId}/join`, { username: 'Ghost' });
		await inRoom(roomStub(roomId), async (obj) => {
			const ttl = obj.state.players[ghost.body.playerId].leaveAt - Date.now();
			expect(ttl).toBeGreaterThan(8_000);
			expect(ttl).toBeLessThanOrEqual(10_000);
		});
		await sleep(50);
		expect(players[0].client.messages.some((m) => m.type === 'chat' && /Ghost joined/.test(m.msg.text))).toBe(false);
		await Client.connect(roomId, ghost.body.token);
		await players[0].client.next((m) => m.type === 'chat' && /Ghost joined/.test(m.msg.text));
		await inRoom(roomStub(roomId), async (obj) => {
			expect(obj.state.players[ghost.body.playerId].leaveAt).toBeNull();
		});
	});

	it('does not resync non-drawers who spam draw messages', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const { guessers } = await startDrawing(players);
		for (let i = 0; i < 260; i++) guessers[0].client.send({ type: 'draw', op: { k: 'clear' } });
		await sleep(100);
		expect(guessers[0].client.messages.some((m) => m.type === 'resync')).toBe(false);
	});

	it('resyncs a drawer who exceeds the draw rate', async () => {
		const { players } = await setupRoom(['Alice', 'Bob']);
		const { drawer } = await startDrawing(players);
		// Far past the 200-op burst so a slow runner can't refill the bucket in time.
		for (let i = 0; i < 1000; i++) drawer.client.send({ type: 'draw', op: { k: 'line', s: 1, c: '#000000', w: 3, p: [1, 1, 2, 2] } });
		await drawer.client.next((m) => m.type === 'resync', 5000);
	});
});

describe('lobby', () => {
	it('updates player counts as people join', async () => {
		const { roomId } = await setupRoom(['Alice', 'Bob', 'Cara']);
		await sleep(50);
		await caches.default.delete(`${BASE}/api/lobby`);
		const lobby = await api('/api/lobby');
		expect(lobby.body.games.find((g: any) => g.id === roomId)?.playerCount).toBe(3);
	});

	it('lists rooms with players', async () => {
		const { roomId } = await setupRoom(['Alice']);
		await sleep(50);
		await caches.default.delete(`${BASE}/api/lobby`);
		const lobby = await api('/api/lobby');
		expect(lobby.status).toBe(200);
		expect(lobby.body.games.map((g: any) => g.id)).toContain(roomId);
	});
});
