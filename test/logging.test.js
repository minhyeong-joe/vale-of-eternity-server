import test from "node:test";
import assert from "node:assert/strict";
import { withGameEventLogging } from "../socket/logging.js";
import { GameEvents } from "../socket/contracts.js";
import { createRoom, addPlayer, removePlayer } from "../socket/store/rooms.js";
import { createGame, deleteGame } from "../socket/store/game.js";
import { beginTransaction, clearTransaction } from "../socket/store/transactions.js";

test("event logs preserve full post-action state, draft choices, errors and final state", () => {
	const room = createRoom("log-host", "log-host", "Host", { name: "Logging" });
	addPlayer(room.id, "log-guest", "log-guest", "Guest");
	const game = createGame(room.id, room.players);
	const socket = { id: "log-host", data: { userId: "log-host", username: "Host" }, emit() {} };
	const lines = [];
	const originalLog = console.log;
	console.log = (line) => lines.push(line);
	const run = (event, handler, payload) => {
		withGameEventLogging(event, socket, handler)(payload);
		return JSON.parse(lines.at(-1));
	};
	try {
		const picked = run(GameEvents.HUNT_PICK, () => {
			game.players[1].hand = [42];
			game.players[0].stones.red = 3;
		}, { cardId: 42 });
		assert.equal(picked.roomId, room.id);
		assert.equal(picked.actor.userId, "log-host");
		assert.deepEqual(picked.payload, { cardId: 42 });
		assert.deepEqual(picked.gameState.players[1].hand, [42]);
		assert.equal(picked.gameState.players[0].stones.red, 3);
		assert.deepEqual(picked.gameState.drawDeck, game.drawDeck);

		const preview = run(GameEvents.SUMMON, () => {
			const tx = beginTransaction(game, "log-host");
			tx.draft.players[0].stones.red = 0;
			tx.draft.pendingInteraction = { type: "choice", forUserId: "log-guest", context: { cardId: 42 } };
		});
		assert.equal(preview.gameState.players[0].stones.red, 3);
		assert.equal(preview.pendingTransaction.gameState.players[0].stones.red, 0);
		assert.equal(preview.pendingTransaction.gameState.pendingInteraction.forUserId, "log-guest");
		const rejected = run(GameEvents.RESPOND, (s) => s.emit(GameEvents.ERROR, { message: "Not your interaction" }));
		assert.equal(rejected.outcome, "rejected");
		assert.deepEqual(rejected.errors, [{ message: "Not your interaction" }]);
		const cancelled = run(GameEvents.CANCEL, () => clearTransaction(room.id));
		assert.equal(cancelled.pendingTransaction, null);
		assert.equal(cancelled.gameState.players[0].stones.red, 3);
		const finished = run(GameEvents.END_TURN, () => {
			game.phase = "finished";
			deleteGame(room.id);
		});
		assert.equal(finished.gameState.phase, "finished");
		assert.equal(picked.gameState.phase, "hunting");
		assert.throws(() => run(GameEvents.START, () => { throw new Error("broken effect"); }), /broken effect/);
		assert.equal(JSON.parse(lines.at(-1)).outcome, "failed");
	} finally {
		console.log = originalLog;
		deleteGame(room.id);
		for (const player of [...room.players]) removePlayer(room.id, player.socketId);
	}
});
