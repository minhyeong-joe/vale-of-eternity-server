import test from "node:test";
import assert from "node:assert/strict";
import { registerSocketHandlers } from "../socket/index.js";
import { GameEvents, RoomEvents } from "../socket/contracts.js";
import { createRoom, addPlayer, removePlayer } from "../socket/store/rooms.js";
import { createGame, getGame, deleteGame } from "../socket/store/game.js";

test("finished results are delivered at game end, not replayed in the waiting room", () => {
	const events = [];
	let connect;
	const io = {
		use() {},
		on(event, handler) { if (event === "connection") connect = handler; },
		to(target) { return { emit: (event, payload) => events.push({ target, event, payload }) }; },
		sockets: { sockets: new Map() },
	};
	registerSocketHandlers(io);
	const makeSocket = (id, userId) => {
		const handlers = new Map();
		const socket = {
			id,
			data: { userId, username: userId },
			on: (event, handler) => handlers.set(event, handler),
			onAny() {},
			join() {},
			leave() {},
			emit: (event, payload) => events.push({ target: id, event, payload }),
			to: io.to,
			request: (event, ...args) => handlers.get(event)(...args),
		};
		io.sockets.sockets.set(id, socket);
		connect(socket);
		return socket;
	};
	const host = makeSocket("host-socket", "host");
	const guest = makeSocket("guest-socket", "guest");
	const room = createRoom(host.id, "host", "host", { name: "Results regression" });
	addPlayer(room.id, guest.id, "guest", "guest");
	try {
		room.status = "in-progress";
		const game = createGame(room.id, room.players);
		game.phase = "resolution";
		game.round = 10;
		game.activePlayerIndex = 0;
		game.firstPlayerIndex = 0;
		host.request(GameEvents.END_TURN);
		assert.equal(room.status, "waiting");
		assert.equal(getGame(room.id), null);
		const finalStates = events.filter(({ event }) => event === GameEvents.STATE);
		assert.equal(finalStates.length, 2);
		assert.ok(finalStates.every(({ payload }) => payload.phase === "finished"));
		const endTurnEvent = events.find(({ event }) => event === GameEvents.ACTION)?.payload;
		assert.equal(endTurnEvent?.userId, "host");
		assert.equal(endTurnEvent?.automatic, true);
		assert.deepEqual(endTurnEvent?.skippedPlayers, [{ userId: "guest", username: "guest" }]);

		const assertWaitingSnapshot = (socket) => {
			events.length = 0;
			socket.request(GameEvents.REQUEST_STATE, { roomId: room.id });
			assert.ok(events.some(({ event, payload }) =>
				event === RoomEvents.JOINED && payload.roomDetail.status === "waiting"));
			assert.ok(!events.some(({ event }) => event === GameEvents.STATE));
		};
		assertWaitingSnapshot(host);
		assertWaitingSnapshot(guest);

		// A new participant and a former participant both enter the waiting room.
		const newcomer = makeSocket("new-socket", "new");
		newcomer.request(RoomEvents.JOIN, { roomId: room.id }, (result) => assert.equal(result.ok, true));
		assertWaitingSnapshot(newcomer);
		guest.request(RoomEvents.LEAVE, { roomId: room.id }, (result) => assert.equal(result.ok, true));
		guest.request(RoomEvents.JOIN, { roomId: room.id }, (result) => assert.equal(result.ok, true));
		assertWaitingSnapshot(guest);
		assertWaitingSnapshot(host);

		// Taking over in another tab must not restore the old result either.
		const replacement = makeSocket("replacement-socket", "host");
		replacement.request(RoomEvents.RESUME, { roomId: room.id }, (result) => assert.equal(result.ok, true));
		assertWaitingSnapshot(replacement);

		// Active games still restore normally.
		room.status = "in-progress";
		createGame(room.id, room.players);
		events.length = 0;
		replacement.request(GameEvents.REQUEST_STATE, { roomId: room.id });
		assert.ok(events.some(({ event, payload }) => event === GameEvents.STATE && payload.phase !== "finished"));
	} finally {
		deleteGame(room.id);
		for (const player of [...room.players]) removePlayer(room.id, player.socketId);
	}
});
