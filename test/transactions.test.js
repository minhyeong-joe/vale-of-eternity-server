import test from "node:test";
import assert from "node:assert/strict";
import { createRoom, addPlayer, removePlayer } from "../socket/store/rooms.js";
import { createGame, deleteGame, toClientState, updateGamePlayerSocketId } from "../socket/store/game.js";
import { getTransaction } from "../socket/store/transactions.js";
import { handleSummon, handleSell, handleActivate, handleRespond, handleEndTurn } from "../socket/handlers/game.js";
import { handleCancelAction } from "../socket/handlers/transactions.js";
import { GameEvents } from "../socket/contracts.js";

function setup(t, hand = [45, 14, 9], area = []) {
	const events = [];
	const room = createRoom("self-socket", "self", "Self", { name: "Transactions" });
	addPlayer(room.id, "other-socket", "other", "Other");
	room.status = "in-progress";
	const game = createGame(room.id, room.players);
	Object.assign(game, { phase: "action", round: 10, activePlayerIndex: 0 });
	Object.assign(game.players[0], { hand, area, stones: { red: 0, blue: 1, purple: 1 } });
	const io = { to: (target) => ({ emit: (event, payload) => events.push({ target, event, payload }) }) };
	const socket = { id: "self-socket", data: { userId: "self" }, emit: (event, payload) => events.push({ target: "self-socket", event, payload }) };
	const other = { id: "other-socket", data: { userId: "other" }, emit: (event, payload) => events.push({ target: "other-socket", event, payload }) };
	const pending = () => getTransaction(room.id)?.draft.pendingInteraction;
	const respond = (value, who = socket) => handleRespond(io, who, { value, interactionId: pending()?.interactionId });
	const cancel = (who = socket) => handleCancelAction(io, who, { interactionId: pending()?.interactionId });
	const summon = (cardId, payment = { red: 0, blue: 0, purple: 0 }) => handleSummon(io, socket, { cardId, payment });
	t.after(() => {
		deleteGame(room.id);
		for (const p of [...room.players]) removePlayer(room.id, p.socketId);
	});
	return { game, room, events, io, socket, other, pending, respond, cancel, summon };
}

function prepareSale(game, stones) {
	game.boardZones.fire = [9];
	game.boardMarkers = { 9: "self" };
	game.players[0].stones = stones;
}

test("Exalted copying Snail Maiden leaves Snail Maiden's own activation available", (t) => {
	const f = setup(t, [], [50, 24]);
	f.game.phase = "resolution";
	f.game.players[0].stones = { red: 0, blue: 1, purple: 0 };
	handleActivate(f.io, f.socket, { cardId: 50 });
	f.respond(24);
	f.respond(0); // Copied blue -> purple exchange.
	assert.deepEqual(f.game.players[0].activeEffectsUsed, [50]);
	assert.deepEqual(f.game.players[0].stones, { red: 0, blue: 0, purple: 1 });
	handleActivate(f.io, f.socket, { cardId: 24 });
	assert.equal(f.pending().cardId, 24);
	f.respond(1); // Snail Maiden's own purple -> three blue exchange.
	assert.deepEqual(f.game.players[0].activeEffectsUsed, [50, 24]);
	assert.deepEqual(f.game.players[0].stones, { red: 0, blue: 3, purple: 0 });
	assert.ok(!f.events.some((e) => e.event === GameEvents.ERROR));
});

test("Exalted copied discard effect does not consume the source card's activation", (t) => {
	const f = setup(t, [9, 14], [50, 38]);
	f.game.phase = "resolution";
	f.game.players[0].stones = { red: 0, blue: 0, purple: 0 };
	handleActivate(f.io, f.socket, { cardId: 50 });
	f.respond(38);
	f.respond(9);
	assert.deepEqual(f.game.players[0].activeEffectsUsed, [50]);
	handleActivate(f.io, f.socket, { cardId: 38 });
	assert.equal(f.pending().cardId, 38);
	f.respond(14);
	assert.deepEqual(f.game.players[0].activeEffectsUsed, [50, 38]);
	assert.deepEqual(f.game.players[0].hand, []);
});

test("cancelling Exalted's copied choice restores both activations", (t) => {
	const f = setup(t, [], [50, 24]);
	f.game.phase = "resolution";
	const before = structuredClone(f.game);
	handleActivate(f.io, f.socket, { cardId: 50 });
	f.respond(24);
	f.cancel();
	assert.deepEqual(f.game, before);
	assert.equal(getTransaction(f.room.id), undefined);
});

test("Genie can activate Exalted's copied Snail effect then Snail itself", (t) => {
	const f = setup(t, [49], [50, 24]);
	f.summon(49, { purple: 1 });
	f.respond(50);
	f.respond(24);
	f.respond(0);
	assert.equal(f.pending().type, "genieActivation");
	assert.deepEqual(f.pending().context.options, [24]);
	assert.deepEqual(getTransaction(f.room.id).draft.players[0].activeEffectsUsed, [50]);
	f.respond(24);
	f.respond(1);
	assert.equal(getTransaction(f.room.id), undefined);
	assert.deepEqual(f.game.players[0].activeEffectsUsed, [50, 24]);
	assert.deepEqual(f.game.players[0].stones, { red: 0, blue: 3, purple: 0 });
});

test("overflow sale can cancel, restoring coins, card, marker and discard pile before summoning", (t) => {
	const f = setup(t, [1]);
	prepareSale(f.game, { red: 2, blue: 1, purple: 1 });
	const before = structuredClone(f.game);
	handleSell(f.io, f.socket, { cardId: 9 });
	assert.equal(f.pending().type, "stoneOverflow");
	assert.equal(f.pending().canCancel, true);
	assert.deepEqual(f.game, before);
	assert.ok(f.events.every((e) => e.target === "self-socket"));
	f.cancel();
	assert.deepEqual(f.game, before);
	assert.equal(getTransaction(f.room.id), undefined);
	// Spend three coins on Agni, then sell Imp without exceeding the cap.
	f.summon(1, { red: 2, blue: 1 });
	assert.ok(f.game.players[0].area.includes(1));
	handleSell(f.io, f.socket, { cardId: 9 });
	assert.equal(getTransaction(f.room.id), undefined);
	assert.deepEqual(f.game.players[0].stones, { red: 3, blue: 0, purple: 1 });
});

test("confirming overflow commits the sale and broadcasts it once", (t) => {
	const f = setup(t);
	prepareSale(f.game, { red: 2, blue: 1, purple: 1 });
	handleSell(f.io, f.socket, { cardId: 9 });
	f.respond({ red: 2, blue: 1, purple: 1 });
	assert.equal(getTransaction(f.room.id), undefined);
	assert.deepEqual(f.game.boardZones.fire, []);
	assert.equal(f.game.boardMarkers[9], undefined);
	assert.equal(f.game.discardPile.at(-1), 9);
	assert.deepEqual(f.game.players[0].stones, { red: 2, blue: 1, purple: 1 });
	assert.equal(f.events.filter((e) => e.target === "other-socket" && e.event === GameEvents.STATE).length, 1);
	assert.equal(f.events.filter((e) => e.event === GameEvents.ACTION && e.payload.action === "sell").length, 1);
});

test("sale without overflow commits immediately without a cancel dialog", (t) => {
	const f = setup(t);
	prepareSale(f.game, { red: 0, blue: 0, purple: 0 });
	handleSell(f.io, f.socket, { cardId: 9 });
	assert.equal(getTransaction(f.room.id), undefined);
	assert.equal(f.game.pendingInteraction, null);
	assert.deepEqual(f.game.players[0].stones, { red: 3, blue: 0, purple: 0 });
	assert.deepEqual(f.game.boardZones.fire, []);
	assert.equal(f.game.boardMarkers[9], undefined);
	assert.ok(f.events.some((e) => e.target === "other-socket" && e.event === GameEvents.STATE));
});

for (const step of ["discard", "summon"]) {
	test(`cancel at forest spirit ${step} restores the entire summon without notifying opponents`, (t) => {
		const f = setup(t);
		const before = structuredClone(f.game);
		f.summon(45);
		assert.equal(f.pending().canCancel, true);
		if (step === "summon") f.respond(14);
		assert.deepEqual(f.game, before);
		assert.ok(!f.events.some((e) => e.target !== "self-socket"));
		f.cancel();
		assert.equal(getTransaction(f.room.id), undefined);
		assert.deepEqual(f.game, before);
		assert.equal(f.events.at(-1).payload.pendingInteraction, null);
		f.summon(45);
		assert.equal(f.pending().context.phase, undefined, "starts over at discard, not the last step");
	});
}

test("paid summon cancellation refunds stones and removes provisional triggered scores", (t) => {
	const f = setup(t, [34, 9], [35]);
	f.game.players[0].onSummonTriggers = [{ cardId: 35, condition: { check: "paymentUsedStone", stoneType: "purple" }, steps: [{ action: "earnScore", amount: 3 }] }];
	const before = structuredClone(f.game);
	f.summon(34, { purple: 1 });
	const draft = getTransaction(f.room.id).draft;
	assert.equal(draft.players[0].stones.purple, 0);
	assert.equal(draft.players[0].score, before.players[0].score + 3);
	f.cancel();
	assert.deepEqual(f.game, before);
});

test("complete multi-step summon commits once and only then notifies opponents", (t) => {
	const f = setup(t);
	f.summon(45);
	const firstId = f.pending().interactionId;
	f.respond(14);
	assert.notEqual(f.pending().interactionId, firstId);
	f.respond(9);
	assert.equal(getTransaction(f.room.id), undefined);
	assert.deepEqual(f.game.players[0].hand, []);
	assert.deepEqual(f.game.players[0].area, [45, 9]);
	assert.equal(f.game.players[0].stones.red, 2);
	assert.equal(f.events.filter((e) => e.target === "other-socket" && e.event === GameEvents.STATE).length, 1);
	assert.equal(f.events.filter((e) => e.event === GameEvents.ACTION && e.payload.action === "summon").length, 1);
});

test("activation can cancel without consuming its once-per-round use", (t) => {
	const f = setup(t, [9], [38]);
	f.game.phase = "resolution";
	const before = structuredClone(f.game);
	handleActivate(f.io, f.socket, { cardId: 38 });
	f.cancel();
	assert.deepEqual(f.game, before);
	handleActivate(f.io, f.socket, { cardId: 38 });
	f.respond(9);
	assert.ok(f.game.players[0].activeEffectsUsed.includes(38));
	assert.deepEqual(f.game.players[0].hand, []);
});

test("discard-pile selection is non-cancellable and can still complete", (t) => {
	const f = setup(t, [], [39]);
	f.game.phase = "resolution";
	f.game.discardPile = [34];
	handleActivate(f.io, f.socket, { cardId: 39 });
	assert.equal(f.pending().context.source, "discardPile");
	assert.equal(f.pending().canCancel, false);
	f.cancel();
	assert.ok(getTransaction(f.room.id));
	assert.equal(f.events.at(-1).event, GameEvents.ERROR);
	f.respond(34);
	assert.ok(f.game.players[0].hand.includes(34));
	assert.ok(f.game.players[0].activeEffectsUsed.includes(39));
});

test("invalid or stale responses preserve the current choice; other actions and other users cannot cancel", (t) => {
	const f = setup(t);
	f.summon(45);
	const id = f.pending().interactionId;
	f.respond(999);
	assert.equal(f.pending().interactionId, id);
	f.cancel(f.other);
	assert.ok(f.pending());
	handleEndTurn(f.io, f.socket);
	assert.equal(f.game.activePlayerIndex, 0);
	f.respond(14);
	handleCancelAction(f.io, f.socket, { interactionId: id });
	handleRespond(f.io, f.socket, { interactionId: id, value: 9 });
	assert.ok(f.pending());
	f.cancel();
	assert.equal(getTransaction(f.room.id), undefined);
});

test("snapshots preserve private previews across reconnect and game deletion clears drafts", (t) => {
	const f = setup(t);
	f.summon(45);
	assert.equal(toClientState(f.game, "self").pendingInteraction.canCancel, true);
	assert.equal(toClientState(f.game, "other").pendingInteraction, null);
	assert.deepEqual(toClientState(f.game, "other").players[0].area, []);
	updateGamePlayerSocketId(f.room.id, "self", "new-socket");
	assert.equal(getTransaction(f.room.id).draft.players[0].socketId, "new-socket");
	deleteGame(f.room.id);
	assert.equal(getTransaction(f.room.id), undefined);
});

test("target selection is cancellable, but an opponent's discard choice is not", (t) => {
	const f = setup(t, [64]);
	f.game.players[0].stones = { red: 1, blue: 0, purple: 1 };
	f.game.players[1].area = [19];
	f.summon(64, { red: 1, purple: 1 });
	assert.equal(f.pending().canCancel, true);
	f.respond("other");
	assert.equal(f.pending().canCancel, false);
	assert.deepEqual(toClientState(f.game, "other").players[0].area, []);
	f.respond(19, f.other);
	assert.equal(getTransaction(f.room.id), undefined);
	assert.equal(f.game.players[0].score, 8);
	assert.deepEqual(f.game.players[1].area, []);
});

test("drawn cards lock cancellation before subsequent overflow choices", (t) => {
	const f = setup(t, [70]);
	f.game.players[0].stones = { red: 4, blue: 0, purple: 2 };
	f.summon(70, { purple: 2 });
	assert.equal(f.pending().type, "stoneOverflow");
	assert.equal(f.pending().canCancel, false);
	f.cancel();
	assert.ok(f.pending());
	f.respond({ red: 2, blue: 1, purple: 1 });
	assert.equal(getTransaction(f.room.id), undefined);
});

test("Genie keeps the transaction open across sub-effect and overflow choices", (t) => {
	const f = setup(t, [49, 9], [38, 13]);
	f.game.players[0].stones = { red: 3, blue: 1, purple: 1 };
	const before = structuredClone(f.game);
	f.summon(49, { purple: 1 });
	f.respond(38);
	f.respond(9);
	assert.equal(f.pending().type, "stoneOverflow");
	f.respond({ red: 2, blue: 1, purple: 1 });
	assert.equal(f.pending().type, "genieActivation");
	assert.deepEqual(f.game, before);
	assert.ok(!f.events.some((e) => e.target === "other-socket"));
	f.cancel();
	assert.deepEqual(f.game, before);
});

test("discard-pile lock remains in effect for later Genie choices", (t) => {
	const f = setup(t, [49], [39, 13]);
	f.game.discardPile = [34];
	f.summon(49, { purple: 1 });
	f.respond(39);
	assert.equal(f.pending().canCancel, false);
	f.respond(34);
	assert.equal(f.pending().type, "genieActivation");
	assert.equal(f.pending().canCancel, false);
	f.cancel();
	assert.ok(f.pending());
	f.respond(13);
	assert.equal(getTransaction(f.room.id), undefined);
	assert.ok(f.game.players[0].hand.includes(34));
});
