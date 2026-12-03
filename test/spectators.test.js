import test from "node:test";
import assert from "node:assert/strict";
import { registerSocketHandlers } from "../socket/index.js";
import { ChatEvents, GameEvents, RoomEvents } from "../socket/contracts.js";
import { getGame } from "../socket/store/game.js";
import { getRoom } from "../socket/store/rooms.js";
import { beginTransaction, clearTransaction } from "../socket/store/transactions.js";

function makeRoom() {
	let connect;
	const sockets = new Map();
	const io = {
		sockets: { sockets },
		use() {},
		on(_event, callback) { connect = callback; },
		to(target) {
			return { emit(event, payload) {
				for (const socket of sockets.values()) {
					if (socket.id === target || socket.rooms.has(target)) socket.emit(event, payload);
				}
			} };
		},
	};
	registerSocketHandlers(io);
	const connectUser = (userId, id = userId) => {
		const handlers = new Map();
		const events = [];
		const socket = {
			id, data: { userId, username: userId }, rooms: new Set(),
			on(event, callback) { handlers.set(event, callback); },
			onAny() {},
			join(target) { this.rooms.add(target); },
			leave(target) { this.rooms.delete(target); },
			to(target) { return io.to(target); },
			emit(event, payload) { events.push({ event, payload }); },
			request(event, payload) {
				let result;
				handlers.get(event)(payload, (response) => { result = response; });
				return result;
			},
			last(event) { return events.findLast((entry) => entry.event === event)?.payload; },
		};
		sockets.set(id, socket);
		connect(socket);
		return socket;
	};
	const host = connectUser("host");
	const { roomDetail } = host.request(RoomEvents.CREATE, {
		name: "Spectators", maxPlayers: 2, allowSpectators: true, isPrivate: true, password: "fixture",
	});
	return { host, roomId: roomDetail.id, connectUser };
}

test("players and spectators share chat from their current entrance onward", () => {
	const { host, roomId, connectUser } = makeRoom();
	const join = (socket) => socket.request(RoomEvents.JOIN, { roomId, password: "fixture" });
	const history = (socket) => socket.request(ChatEvents.HISTORY, { roomId });
	const send = (socket, text) => socket.request(ChatEvents.SEND, { roomId, text, requestId: text });
	assert.equal(send(host, "Before joining").ok, true);

	const player = connectUser("player");
	assert.deepEqual(history(player), { ok: false, code: "NOT_IN_ROOM" });
	assert.equal(send(player, "Outside the room").code, "NOT_IN_ROOM");
	assert.equal(join(player).ok, true);
	player.request(RoomEvents.READY);
	player.request(RoomEvents.READY);
	player.request(RoomEvents.SET_ROLE, { roomId, role: "spectator" });
	player.request(RoomEvents.SET_ROLE, { roomId, role: "player" });
	assert.deepEqual(history(player).entries.map(({ kind }) => kind), ["join", "ready", "ready", "role", "role"]);
	assert.deepEqual(history(player).entries.filter(({ kind }) => kind === "ready").map(({ isReady }) => isReady), [true, false]);

	const viewer = connectUser("viewer");
	assert.equal(join(viewer).roomDetail.currentSpectators, 1);
	assert.deepEqual(history(viewer).entries.map(({ kind, username }) => [kind, username]), [["join", "viewer"]]);
	assert.equal(send(viewer, "Hello from the stands").ok, true);
	assert.equal(player.last(ChatEvents.ENTRY).entry.text, "Hello from the stands");
	assert.equal(send(player, "Hello from the board").ok, true);
	assert.equal(viewer.last(ChatEvents.ENTRY).entry.text, "Hello from the board");

	viewer.leave(roomId);
	viewer.request("disconnect", "transport close");
	assert.equal(send(host, "While you were away").ok, true);
	const refreshed = connectUser("viewer", "viewer-refreshed");
	assert.deepEqual(history(refreshed).entries.map(({ text }) => text), [undefined, "Hello from the stands", "Hello from the board", "While you were away"]);
	assert.equal(history(viewer).code, "NOT_IN_ROOM");
	refreshed.request(RoomEvents.LEAVE, { roomId });
	assert.equal(host.last(ChatEvents.ENTRY).entry.kind, "leave");
	assert.equal(join(refreshed).ok, true);
	assert.deepEqual(history(refreshed).entries.map(({ kind }) => kind), ["join"]);

	host.request(RoomEvents.UPDATE, { roomId, allowSpectators: false, confirmRemoveSpectators: true });
	assert.equal(player.last(ChatEvents.ENTRY).entry.kind, "leave");
	assert.equal(history(refreshed).code, "NOT_IN_ROOM");
	player.request(RoomEvents.LEAVE, { roomId });
	host.request(RoomEvents.LEAVE, { roomId });
});

test("chat throttles bursts by account and acknowledges a retried send only once", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
	const { host, roomId, connectUser } = makeRoom();
	const send = (socket, requestId, text = requestId) => socket.request(ChatEvents.SEND, { roomId, text, requestId });
	assert.equal(send(host, "empty", "   ").code, "INVALID_MESSAGE");
	assert.equal(send(host, "too-long", "x".repeat(501)).code, "INVALID_MESSAGE");
	assert.deepEqual(send(host, "first"), { ok: true, retryAfterMs: 0 });
	assert.deepEqual(send(host, "first"), { ok: true, retryAfterMs: 0 });
	for (let index = 2; index < 10; index++) {
		assert.deepEqual(send(host, `message-${index}`), { ok: true, retryAfterMs: 0 });
	}
	assert.deepEqual(send(host, "tenth"), { ok: true, retryAfterMs: 10_000 });
	const refreshed = connectUser("host", "host-refreshed");
	assert.equal(refreshed.request(RoomEvents.RESUME, { roomId }).ok, true);
	refreshed.request(RoomEvents.SET_ROLE, { roomId, role: "spectator" });
	const history = refreshed.request(ChatEvents.HISTORY, { roomId });
	assert.equal(history.retryAfterMs, 10_000);
	assert.equal(history.entries.filter(({ kind }) => kind === "message").length, 10);
	assert.deepEqual(send(refreshed, "eleventh"), { ok: false, code: "RATE_LIMITED", retryAfterMs: 10_000 });
	t.mock.timers.tick(10_000);
	assert.deepEqual(send(refreshed, "eleventh"), { ok: true, retryAfterMs: 0 });
	refreshed.request(RoomEvents.LEAVE, { roomId });
});

test("spectators can join a live match, change viewpoints and leave without changing gameplay", () => {
	const { host, roomId, connectUser } = makeRoom();
	host.request(RoomEvents.SET_ROLE, { roomId, role: "spectator" });
	assert.equal(getRoom(roomId).players.length, 0);
	assert.equal(getRoom(roomId).hostUserId, "host");

	const first = connectUser("first");
	const second = connectUser("second");
	for (const player of [first, second]) {
		assert.equal(player.request(RoomEvents.JOIN, { roomId, password: "fixture" }).ok, true);
		player.request(RoomEvents.READY);
	}
	host.request(GameEvents.START);
	const game = getGame(roomId);
	assert.deepEqual(game.players.map((p) => p.userId), ["first", "second"]);
	assert.equal(host.last(GameEvents.STATE).viewedPlayerId, "first");
	game.players[0].hand = [7];
	game.players[1].hand = [9];

	const viewer = connectUser("viewer");
	assert.equal(viewer.request(RoomEvents.JOIN, { roomId, password: "wrong" }).code, "WRONG_PASSWORD");
	const joined = viewer.request(RoomEvents.JOIN, { roomId, password: "fixture" }).roomDetail;
	assert.equal(joined.currentPlayers, 2);
	assert.equal(joined.currentSpectators, 2);
	viewer.request(GameEvents.REQUEST_STATE, { roomId });
	assert.equal(viewer.last(GameEvents.STATE).viewedPlayerId, "first");
	assert.deepEqual(viewer.last(GameEvents.STATE).players.map((p) => p.hand), [[7], []]);

	const transaction = beginTransaction(game, "second");
	transaction.draft.players[1].hand = [9, 17];
	transaction.draft.pendingInteraction = { type: "choice", forUserId: "second" };
	viewer.request(GameEvents.VIEW_PLAYER, { roomId, playerId: "second" });
	assert.deepEqual(viewer.last(GameEvents.STATE).players.map((p) => p.hand), [[], [9]]);
	assert.equal(viewer.last(GameEvents.STATE).pendingInteraction, null);
	clearTransaction(roomId);
	viewer.request(GameEvents.HUNT_PICK, { cardId: 7 });
	assert.match(viewer.last(GameEvents.ERROR).message, /Spectators/);
	assert.equal(game.huntPicksDone, 0);

	const matchCard = Object.values(game.boardZones).flat()[0];
	first.request(GameEvents.HUNT_PICK, { cardId: matchCard });
	assert.equal(viewer.last(GameEvents.ACTION).cardId, matchCard);
	assert.equal(viewer.last(GameEvents.STATE).huntPicksDone, 1);
	assert.equal(viewer.last(GameEvents.STATE).viewedPlayerId, "second");

	const replacement = connectUser("viewer", "viewer-reconnected");
	assert.equal(replacement.request(RoomEvents.RESUME, { roomId }).ok, true);
	replacement.request(GameEvents.REQUEST_STATE, { roomId });
	assert.equal(replacement.last(GameEvents.STATE).viewedPlayerId, "second");
	replacement.request(RoomEvents.LEAVE, { roomId });
	host.request(RoomEvents.LEAVE, { roomId });
	assert.equal(getRoom(roomId).hostUserId, "first");
	assert.equal(getGame(roomId), game);
	assert.equal(game.huntPicksDone, 1);
	first.request(RoomEvents.LEAVE, { roomId });
	second.request(RoomEvents.LEAVE, { roomId });
});

test("disabling spectating requires a seated host and confirmation with spectators present", () => {
	const { host, roomId, connectUser } = makeRoom();
	host.request(RoomEvents.SET_ROLE, { roomId, role: "spectator" });
	host.request(RoomEvents.UPDATE, { roomId, allowSpectators: false, confirmRemoveSpectators: true });
	assert.equal(host.last(RoomEvents.ERROR).code, "HOST_MUST_PLAY");
	host.request(RoomEvents.SET_ROLE, { roomId, role: "player" });
	const viewer = connectUser("viewer");
	viewer.request(RoomEvents.JOIN, { roomId, password: "fixture" });
	viewer.request(RoomEvents.SET_ROLE, { roomId, role: "spectator" });
	host.request(RoomEvents.UPDATE, { roomId, allowSpectators: false });
	assert.equal(host.last(RoomEvents.ERROR).code, "CONFIRM_REMOVE_SPECTATORS");
	assert.equal(getRoom(roomId).spectators.length, 1);
	host.request(RoomEvents.UPDATE, { roomId, allowSpectators: false, confirmRemoveSpectators: true });
	assert.deepEqual(viewer.last(RoomEvents.SPECTATING_DISABLED), { roomId });
	assert.equal(viewer.rooms.has(roomId), false);
	assert.equal(getRoom(roomId).spectators.length, 0);
	assert.equal(getRoom(roomId).allowSpectators, false);
	host.request(RoomEvents.LEAVE, { roomId });
});

