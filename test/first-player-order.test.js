import test from "node:test";
import assert from "node:assert/strict";
import { GameEvents, LobbyEvents, RoomEvents } from "../socket/contracts.js";
import { handleEndTurn, handleGameStart } from "../socket/handlers/game.js";
import { handleRoomUpdate } from "../socket/handlers/room.js";
import { deleteGame, getGame } from "../socket/store/game.js";
import { addPlayer, createRoom, removePlayer } from "../socket/store/rooms.js";

test("new games rotate by seat or shuffle the full order using the room setting", (t) => {
	const events = [];
	const emit = (event, payload) => events.push({ event, payload });
	const io = { to: () => ({ emit }) };
	const socketFor = (userId) => ({ id: userId, data: { userId }, emit });
	const host = socketFor("A");
	const room = createRoom(host.id, host.data.userId, "A", { name: "Starting order" });
	t.after(() => {
		deleteGame(room.id);
		for (const player of room.players) removePlayer(room.id, player.socketId);
	});
	for (const userId of ["B", "C", "D"]) {
		addPlayer(room.id, userId, userId, userId);
	}

	const huntingOrder = (game) => game.huntPickOrder.map((index) => game.players[index].userId);
	function start(expectedOrder) {
		for (const player of room.players) player.isReady = true;
		handleGameStart(io, host);
		const game = getGame(room.id);
		assert.equal(game.round, 1);
		assert.deepEqual(game.players.map(({ userId }) => userId), expectedOrder);
		assert.deepEqual(huntingOrder(game), [...expectedOrder, ...expectedOrder.toReversed()]);
		return game;
	}

	function advanceFromResolution(game) {
		game.phase = "resolution";
		game.activePlayerIndex = game.firstPlayerIndex;
		handleEndTurn(io, socketFor(game.players[game.activePlayerIndex].userId));
	}

	function finish(game) {
		game.round = 10;
		advanceFromResolution(game);
		assert.equal(getGame(room.id), null);
		assert.equal(room.status, "waiting");
	}

	const firstGame = start(["A", "B", "C", "D"]);
	assert.equal(events.find(({ event }) => event === LobbyEvents.ROOM_UPDATED).payload.firstPlayerMode, "rotating");
	advanceFromResolution(firstGame);
	assert.equal(firstGame.round, 2);
	assert.deepEqual(huntingOrder(firstGame), ["B", "C", "D", "A", "A", "D", "C", "B"]);
	finish(firstGame);
	finish(start(["B", "C", "D", "A"]));

	removePlayer(room.id, "B");
	finish(start(["D", "A", "C"]));

	events.length = 0;
	handleRoomUpdate(io, host, { roomId: room.id, firstPlayerMode: "randomized" });
	assert.equal(events.find(({ event }) => event === LobbyEvents.ROOM_UPDATED).payload.firstPlayerMode, "randomized");
	assert.equal(events.find(({ event }) => event === RoomEvents.UPDATED).payload.roomDetail.firstPlayerMode, "randomized");

	const random = t.mock.method(Math, "random", () => 0);
	finish(start(["C", "D", "A"]));
	random.mock.mockImplementation(() => 0.999);
	finish(start(["A", "C", "D"]));
	assert.deepEqual(room.players.map(({ userId }) => userId), ["A", "C", "D"]);

	handleRoomUpdate(io, host, { roomId: room.id, firstPlayerMode: "rotating" });
	finish(start(["A", "C", "D"]));
	finish(start(["C", "D", "A"]));
	assert.ok(!events.some(({ event }) => event === GameEvents.ERROR));
});
