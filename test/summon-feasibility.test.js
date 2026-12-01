import test from "node:test";
import assert from "node:assert/strict";
import { checkSummonFeasibility, freeSummonDiscardOptions, isInstantFeasible } from "../socket/effects/feasibility.js";
import { handleSummon } from "../socket/handlers/game.js";
import { resolveEffect } from "../socket/effects/index.js";
import { createGame, deleteGame, toClientState } from "../socket/store/game.js";
import { createRoom, removePlayer } from "../socket/store/rooms.js";
import { GameEvents } from "../socket/contracts.js";

function state(hand, area = [], opponentArea = []) {
	const player = { userId: "self", hand, area };
	return { player, gs: { players: [player, { userId: "other", area: opponentArea }] } };
}

const cases = [
	["egg cannot count itself as a dragon in hand", 63, [63], [], [], false],
	["egg needs a dragon, not just another card", 63, [63, 9], [], [], false],
	["egg needs a dragon whose own instant works", 63, [63, 64], [], [], false],
	["egg can summon Ember when a water target exists", 63, [63, 64], [], [19], true],
	["egg can summon Willow", 63, [63, 70], [], [], true],
	["egg is gone before Aeris needs another area card", 63, [63, 61], [], [], false],
	["Aeris can recover a different card after egg disappears", 63, [63, 61], [9], [], true],
	["Succubus requires every cost", 14, [14], [5, 7, 4], [], false],
	["Succubus accepts costs one through four", 14, [14], [5, 7, 4, 1], [], true],
	["discard-from-hand cannot discard the summoned card", 34, [34], [], [], false],
	["discard-from-hand accepts another card", 34, [34, 9], [], [], true],
	["Aeris requires another summoned card", 61, [61], [], [], false],
	["Aeris accepts another summoned card", 61, [61], [9], [], true],
	["forest spirit needs discard and summon cards", 45, [45, 9], [], [], false],
	["forest spirit needs a feasible remaining summon", 45, [45, 14, 64], [], [], false],
	["forest spirit can discard an invalid summon and summon a valid one", 45, [45, 14, 9], [], [], true],
	["Scorch cannot copy an unusable Succubus", 68, [68], [14], [], false],
	["Scorch can copy a usable instant", 68, [68], [9], [], true],
	["Scorch cannot recursively copy egg back into itself", 68, [68], [63], [], false],
	["optional discards remain legal with no other cards", 33, [33], [], [], true],
	["per-card score can legally be zero", 5, [5], [], [], true],
];
for (const [name, cardId, hand, area, opponents, expected] of cases) {
	test(name, () => {
		const { gs, player } = state(hand, area, opponents);
		const before = structuredClone(gs);
		assert.equal(checkSummonFeasibility(gs, player, cardId).ok, expected);
		assert.deepEqual(gs, before, "feasibility must not mutate game state");
	});
}

for (const [cardId, target] of [[20, 70], [62, 47], [64, 19], [66, 31], [67, 9]]) {
	test(`discard effect ${cardId} requires a matching field card`, () => {
		for (const [area, opponents, expected] of [[[], [], false], [[], [target], true], [[target], [], true]]) {
			const { gs, player } = state([cardId], area, opponents);
			assert.equal(checkSummonFeasibility(gs, player, cardId).ok, expected);
		}
	});
}

test("forest spirit only offers discards that leave a valid summon", () => {
	const { gs, player } = state([14, 9], [45]);
	assert.deepEqual(freeSummonDiscardOptions(gs, player), [14]);
	assert.equal(isInstantFeasible(gs, player, 45), true);
});

test("invalid summons are rejected before payment or any other mutation; UI gets private blocked IDs", () => {
	const room = createRoom("summon-socket", "summoner", "Summoner", { name: "Summon tests" });
	room.status = "in-progress";
	const gs = createGame(room.id, room.players);
	const player = gs.players[0];
	gs.phase = "action";
	gs.round = 10;
	gs.activePlayerIndex = 0;
	player.hand = [63, 14, 64, 9];
	player.stones = { red: 20, blue: 0, purple: 0 };
	const events = [];
	const socket = { id: "summon-socket", data: { userId: "summoner" }, emit: (event, payload) => events.push({ event, payload }) };
	try {
		for (const cardId of [63, 14, 64]) {
			const before = structuredClone(gs);
			handleSummon({}, socket, { cardId, payment: { red: 10, blue: 0, purple: 0 } });
			assert.equal(events.at(-1).event, GameEvents.ERROR);
			assert.deepEqual(gs, before);
		}
		assert.deepEqual(toClientState(gs, "summoner").players[0].blockedSummonCardIds, [63, 14, 64]);
		assert.deepEqual(toClientState(gs, "someone-else").players[0].blockedSummonCardIds, []);
		const io = { to: () => ({ emit() {} }) };
		player.stones = { red: 0, blue: 0, purple: 0 };
		handleSummon(io, socket, { cardId: 9, payment: { red: 0, blue: 0, purple: 0 } });
		assert.ok(player.area.includes(9));
		assert.ok(!player.hand.includes(9));
	} finally {
		deleteGame(room.id);
		removePlayer(room.id, "summon-socket");
	}
});

test("free summon responses cannot bypass feasibility or discard a needed card", () => {
	const { gs, player } = state([14, 9], [45]);
	let before = structuredClone(gs);
	assert.equal(resolveEffect(gs, "self", 45, 0, { value: 9 }).ok, false);
	assert.deepEqual(gs, before);
	assert.equal(resolveEffect(gs, "self", 45, 0, { phase: "pickSummon", value: 14 }).ok, false);
	assert.deepEqual(gs, before);
});
